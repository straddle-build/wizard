import { basename, extname } from 'node:path';
import { paint, split, text, truncate, type Frame, type Rect, type StyleInput, type TreeItem } from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../add.ts';
import { drawInspectorNotes } from '../interactive-host.ts';
import type { Note } from '../journey-tui.ts';
import { isEnter } from '../tui-app.ts';
import { canSplitDiff, prepareDiffLayout, type DiffLayout, type DiffRow } from '../tui-models.ts';
import { drawCodeLines, drawDiffView } from '../tui-renderers.ts';
import { flattenTree, hint, StraddleScrollArea, StraddleTree, treeFromPaths } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import {
  inspectWorkbenchRepo, readSafeFilePreview, readSafeGitDiff,
  type FilePreviewResult, type GitDiffResult,
} from './repo-files.ts';
import type { FilesViewContext, FilesViewController, WorkbenchRepoSnapshot } from './types.ts';

export { inspectWorkbenchRepo };

const FILES_TREE_ID = 'workbench-files-tree';
const FILES_VIEWER_ID = 'workbench-files-viewer';
const NARROW_SPLIT_MIN_COLUMNS = 72;

const DIFF_KEYS = [hint('D', 'Close diff'), hint('X', 'Split or unified'), hint('?', 'Keys')];
const CODE_KEYS = [hint('D', 'Diff'), hint('A', 'Add a capability'), hint('F7', 'Inspector'), hint('?', 'Keys')];
const TREE_KEYS = [hint('enter', 'Open'), hint('D', 'Diff'), hint('A', 'Add'), hint('S', 'Sub-tab'), hint('F7', 'Inspector'), hint('?', 'Keys')];

function collectInitialExpanded(items: readonly TreeItem[], maxDepth: number): string[] {
  const out: string[] = [];
  const walk = (nodes: readonly TreeItem[], depth: number) => {
    for (const node of nodes) {
      if (node.children?.length && depth <= maxDepth) {
        out.push(node.value);
        walk(node.children, depth + 1);
      }
    }
  };
  walk(items, 0);
  return out;
}

function computeDiffLayout(
  rows: readonly DiffRow[],
  pane: Rect,
  splitMode: boolean,
  terminalColumns: number,
): DiffLayout {
  const initial = prepareDiffLayout(rows, pane.columns, splitMode, terminalColumns);
  // Reserve 1 column for ScrollArea's scrollbar when content overflows so split/unified mode matches viewport.rect.
  return initial.totalRows > pane.rows && pane.columns >= 2
    ? prepareDiffLayout(rows, pane.columns - 1, splitMode, terminalColumns)
    : initial;
}

function drawHeaderBar(frame: Frame, rect: Rect, title: string, mono: boolean): void {
  const styles = createStraddleStyles(mono);
  if (!mono) paint(frame, rect, styles.panel);
  text(frame, rect.x, rect.y, truncate(sanitizeOneLine(title), rect.columns), styles.badge('paper', PALETTE.card), rect);
}

function drawMessagePane(frame: Frame, rect: Rect, message: string, style: StyleInput, mono: boolean): void {
  if (!mono) paint(frame, rect, createStraddleStyles(mono).base);
  if (rect.columns > 2 && rect.rows > 0) {
    const y = rect.y + (rect.rows > 1 ? 1 : 0);
    text(frame, rect.x + 1, y, truncate(sanitizeOneLine(message), rect.columns - 2), style, rect);
  }
}

function inspectorNotes(snapshot: WorkbenchRepoSnapshot | null, selected: string | undefined): Note[] {
  if (!snapshot) return [{ text: 'No project inspected yet' }, { text: 'F2 inspects a folder.', tone: 'muted' }];
  const { root, facts, files, excludedPaths, capabilities } = snapshot;
  return [
    { text: 'REPOSITORY', tone: 'paper' },
    { text: `${basename(root)} · ${facts.language.value} / ${facts.framework.value}` },
    { text: `${files.length} files · ${excludedPaths.size} protected`, tone: 'muted' },
    { text: '' },
    { text: 'CAPABILITIES (A to add)', tone: 'paper' },
    ...ADD_CAPABILITIES.map((slug): Note => {
      const detected = capabilities.has(slug);
      return { text: `${detected ? '✓' : '+'} ${ADD_CAPABILITY_SPECS[slug].label}`, tone: detected ? 'success' : 'muted' };
    }),
    ...(selected ? [{ text: '' }, { text: 'SELECTED', tone: 'paper' as const }, { text: selected }] : []),
  ];
}

export function createFilesViewController(): FilesViewController {
  let currentSnapshot: WorkbenchRepoSnapshot | null = null;
  let treeItems: readonly TreeItem[] = [];
  let fileSet = new Set<string>();
  let expanded: string[] = [];
  let selectedFile: string | undefined;
  let highlighted = '';
  let diffMode = false;
  let splitMode = false;
  let narrowCodeOpen = false;
  let codeOffset = 0;
  let diffOffset = 0;
  let lastBodyColumns = 80;
  let pendingFocus: string | undefined;

  let preview: FilePreviewResult | undefined;
  let activeDiff: GitDiffResult | undefined;

  const requestFocus = (ctx: FilesViewContext, id: string) => {
    pendingFocus = id;
    ctx.focus.request(id);
  };

  const applyFocus = (frame: Frame, id: string) => {
    if (pendingFocus === id && frame.focus(id)) {
      pendingFocus = undefined;
    }
  };

  const resetForSnapshot = (snapshot: WorkbenchRepoSnapshot | null) => {
    const sameRoot = snapshot !== null && currentSnapshot !== null && snapshot.root === currentSnapshot.root;
    currentSnapshot = snapshot;
    preview = undefined;
    activeDiff = undefined;

    if (!snapshot) {
      treeItems = [];
      fileSet = new Set();
      expanded = [];
      selectedFile = undefined;
      highlighted = '';
      diffMode = false;
      narrowCodeOpen = false;
      codeOffset = 0;
      diffOffset = 0;
      return;
    }

    treeItems = treeFromPaths(snapshot.files);
    fileSet = new Set(snapshot.files);
    const defaultExpanded = collectInitialExpanded(treeItems, snapshot.files.length <= 200 ? 6 : 2);
    expanded = sameRoot ? [...new Set([...expanded, ...defaultExpanded])] : defaultExpanded;
    const firstLeaf = flattenTree(treeItems, expanded).find(row => !row.hasChildren)?.value ?? snapshot.files[0];

    if (sameRoot && selectedFile && fileSet.has(selectedFile)) {
      highlighted = highlighted && (fileSet.has(highlighted) || expanded.includes(highlighted))
        ? highlighted
        : selectedFile;
    } else {
      selectedFile = firstLeaf;
      highlighted = firstLeaf ?? '';
      codeOffset = 0;
      diffOffset = 0;
    }
    if (!sameRoot) {
      diffMode = false;
      narrowCodeOpen = false;
    }
  };

  const selectFile = (value: string) => {
    if (selectedFile === value) return;
    selectedFile = value;
    preview = undefined;
    codeOffset = 0;
    diffOffset = 0;
  };

  const setDiffMode = (active: boolean, frame: Frame, ctx: FilesViewContext) => {
    diffMode = active;
    activeDiff = undefined;
    preview = undefined;
    diffOffset = 0;
    ctx.onDiffModeChange(active);
    requestFocus(ctx, active || narrowCodeOpen ? FILES_VIEWER_ID : FILES_TREE_ID);
    frame.redraw();
  };

  const activateNode = (value: string, frame: Frame, ctx: FilesViewContext) => {
    if (!value) return;
    if (fileSet.has(value)) {
      selectFile(value);
      highlighted = value;
      if (lastBodyColumns < NARROW_SPLIT_MIN_COLUMNS) {
        preview = undefined;
        narrowCodeOpen = true;
        requestFocus(ctx, FILES_VIEWER_ID);
      }
    } else {
      expanded = expanded.includes(value)
        ? expanded.filter(entry => entry !== value)
        : [...expanded, value];
      highlighted = value;
    }
    frame.redraw();
  };

  const renderCodePane = (frame: Frame, rect: Rect, snapshot: WorkbenchRepoSnapshot, mono: boolean) => {
    const styles = createStraddleStyles(mono);
    const [headRect, bodyRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }]);
    if (!selectedFile) {
      drawHeaderBar(frame, headRect!, 'No file selected', mono);
      drawMessagePane(frame, bodyRect!, 'Select a file in the tree.', styles.muted, mono);
      return;
    }
    const cached = preview ??= readSafeFilePreview(snapshot, selectedFile);
    drawHeaderBar(frame, headRect!, cached.kind === 'ok' ? `${selectedFile} · ${cached.lines.length} lines` : selectedFile, mono);
    if (cached.kind === 'message') {
      drawMessagePane(frame, bodyRect!, cached.text, styles.muted, mono);
      return;
    }
    const ext = extname(selectedFile);
    StraddleScrollArea(frame, bodyRect!, {
      id: FILES_VIEWER_ID,
      total: Math.max(1, cached.lines.length),
      offset: codeOffset,
      onOffsetChange: next => { codeOffset = next; },
      renderViewport: (viewRect, offset) => drawCodeLines(frame, viewRect, cached.lines, ext, mono, offset),
    });
    applyFocus(frame, FILES_VIEWER_ID);
  };

  const renderTreePane = (frame: Frame, rect: Rect, snapshot: WorkbenchRepoSnapshot, ctx: FilesViewContext) => {
    const [headRect, treeRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }]);
    drawHeaderBar(frame, headRect!, `Files (${snapshot.files.length})`, ctx.mono);

    if (snapshot.files.length === 0) {
      drawMessagePane(frame, treeRect!, 'No previewable files found.', createStraddleStyles(ctx.mono).muted, ctx.mono);
    } else {
      StraddleTree(frame, treeRect!, {
        id: FILES_TREE_ID,
        items: treeItems,
        autoFocus: true,
        expanded,
        value: selectedFile ?? '',
        highlighted,
        onExpandedChange: next => { expanded = [...next]; },
        onHighlight: val => {
          highlighted = val;
          if (fileSet.has(val)) selectFile(val);
        },
        onValueChange: val => activateNode(val, frame, ctx),
      });
      applyFocus(frame, FILES_TREE_ID);
    }
  };

  const renderDiffPane = (frame: Frame, rect: Rect, snapshot: WorkbenchRepoSnapshot, mono: boolean) => {
    const styles = createStraddleStyles(mono);
    const [headRect, paneRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }]);
    const diff = activeDiff ??= readSafeGitDiff(snapshot, selectedFile);
    if (diff.kind !== 'ready') {
      drawHeaderBar(frame, headRect!, 'Diff', mono);
      const tone = diff.kind === 'too-large' || diff.kind === 'error' ? styles.badge('warning') : styles.muted;
      drawMessagePane(frame, paneRect!, diff.message, tone, mono);
      return;
    }
    const layout = computeDiffLayout(diff.rows, paneRect!, splitMode, frame.rect.columns);
    const modeLabel = layout.mode === 'split' ? 'Split' : 'Unified';
    drawHeaderBar(frame, headRect!, `Diff · ${diff.target} · +${diff.added} -${diff.removed} · ${modeLabel}`, mono);
    StraddleScrollArea(frame, paneRect!, {
      id: FILES_VIEWER_ID,
      total: Math.max(1, layout.totalRows),
      offset: diffOffset,
      onOffsetChange: next => { diffOffset = next; },
      renderViewport: (viewRect, offset) => drawDiffView(frame, viewRect, layout, diff.ext, mono, splitMode, offset, frame.rect.columns),
    });
    applyFocus(frame, FILES_VIEWER_ID);
  };

  const isNarrowCodeView = () => !diffMode && narrowCodeOpen;

  return {
    resetForSnapshot,
    isDiffMode: () => diffMode,
    isNarrowCodeView,
    footerEntries: () => diffMode ? DIFF_KEYS : isNarrowCodeView() ? CODE_KEYS : TREE_KEYS,
    escapeLabel() {
      if (!diffMode) return narrowCodeOpen ? 'Files' : undefined;
      return lastBodyColumns < NARROW_SPLIT_MIN_COLUMNS && !narrowCodeOpen ? 'Files' : 'Code';
    },
    selectedPath: () => selectedFile,
    inspectorTitle(snapshot) {
      return `Inspector · ${snapshot ? sanitizeOneLine(basename(selectedFile ?? snapshot.root)) : 'Files'}`;
    },
    render(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 2) return;
      if (ctx.snapshot !== currentSnapshot) resetForSnapshot(ctx.snapshot);
      lastBodyColumns = rect.columns;
      if (rect.columns >= NARROW_SPLIT_MIN_COLUMNS || !selectedFile) narrowCodeOpen = false;
      if (!currentSnapshot) return;

      if (diffMode) {
        renderDiffPane(frame, rect, currentSnapshot, ctx.mono);
        return;
      }
      if (rect.columns < NARROW_SPLIT_MIN_COLUMNS) {
        if (narrowCodeOpen) renderCodePane(frame, rect, currentSnapshot, ctx.mono);
        else renderTreePane(frame, rect, currentSnapshot, ctx);
        return;
      }

      const [leftRect, divRect, rightRect] = split(rect, 'columns', [
        { cells: Math.max(24, Math.min(34, Math.floor(rect.columns * 0.34))) },
        { cells: 1 },
        { grow: 1 },
      ]);
      renderTreePane(frame, leftRect!, currentSnapshot, ctx);
      for (let y = divRect!.y; y < divRect!.y + divRect!.rows; y++) text(frame, divRect!.x, y, '│', frame.theme.border, divRect!);
      renderCodePane(frame, rightRect!, currentSnapshot, ctx.mono);
    },
    renderInspector: (frame, rect, snapshot, mono) =>
      drawInspectorNotes(frame, rect, 'files', inspectorNotes(snapshot, selectedFile), createStraddleStyles(mono)),
    handleKey(key, frame, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt) return false;
      if (key.name === 'escape') {
        if (diffMode) {
          setDiffMode(false, frame, ctx);
          return true;
        }
        if (narrowCodeOpen) {
          narrowCodeOpen = false;
          requestFocus(ctx, FILES_TREE_ID);
          frame.redraw();
          return true;
        }
        return false;
      }
      if (isEnter(key) && !diffMode && !narrowCodeOpen && frame.focused.startsWith(FILES_TREE_ID) && highlighted) {
        activateNode(highlighted, frame, ctx);
        return true;
      }
      if (key.name !== 'char') return false;
      const ch = key.text.toLowerCase();
      if (ch === 'd' && ctx.snapshot) {
        setDiffMode(!diffMode, frame, ctx);
        return true;
      }
      if (ch === 'x' && diffMode) {
        splitMode = !splitMode;
        diffOffset = 0;
        if (splitMode && !canSplitDiff(lastBodyColumns, frame.rect.columns)) {
          ctx.onToast({ text: 'Split diff needs >= 140-col terminal and >= 82-col pane (showing unified)', tone: 'warning' });
        }
        frame.redraw();
        return true;
      }
      if (ch === 'a' && ctx.snapshot) {
        ctx.onRequestAddCapability();
        return true;
      }
      if (ch === 'r') {
        ctx.onRequestInspect();
        return true;
      }
      return false;
    },
  };
}
