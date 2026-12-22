import { basename, extname } from 'node:path';
import { paint, split, text, truncate, widthOf, type Frame, type Rect, type StyleInput, type TreeItem } from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../add.ts';
import { isEnter } from '../tui-app.ts';
import { canSplitDiff, prepareDiffLayout, type DiffLayout, type DiffRow } from '../tui-models.ts';
import { drawCodeLines, drawDiffView } from '../tui-renderers.ts';
import { flattenTree, StraddleButton, StraddleScrollArea, StraddleTree, treeFromPaths } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import {
  inspectWorkbenchRepo, readSafeFilePreview, readSafeGitDiff,
  type FilePreviewResult, type GitDiffResult,
} from './repo-files.ts';
import type { AddCapabilitySlug, FilesViewContext, FilesViewController, WorkbenchRepoSnapshot } from './types.ts';

export { inspectWorkbenchRepo };

const FILES_TREE_ID = 'workbench-files-tree';
const FILES_VIEWER_ID = 'workbench-files-viewer';
const FILES_INSPECT_BTN_ID = 'workbench-files-inspect';
const NARROW_SPLIT_MIN_COLUMNS = 72;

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

function cachedGet<V>(cache: Map<string, V>, key: string, compute: () => V): V {
  let value = cache.get(key);
  if (value === undefined) {
    value = compute();
    cache.set(key, value);
  }
  return value;
}

function nextAddCapability(capabilities: ReadonlySet<AddCapabilitySlug>): AddCapabilitySlug {
  return ADD_CAPABILITIES.find(slug => !capabilities.has(slug)) ?? ADD_CAPABILITIES[0];
}

function drawHeaderBar(frame: Frame, rect: Rect, left: string, right: string, mono: boolean): void {
  const styles = createStraddleStyles(mono);
  if (!mono) paint(frame, rect, styles.panel);
  const cleanRight = sanitizeOneLine(right);
  const rightCols = Math.min(rect.columns, widthOf(cleanRight));
  const leftCols = Math.max(0, rect.columns - rightCols - (rightCols > 0 ? 2 : 0));
  if (leftCols > 0) {
    const titleStyle: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.card, bold: true };
    text(frame, rect.x, rect.y, truncate(sanitizeOneLine(left), leftCols), titleStyle, rect);
  }
  if (rightCols > 0) {
    text(frame, rect.x + rect.columns - rightCols, rect.y, truncate(cleanRight, rightCols), styles.panelMuted, rect);
  }
}

function drawMessagePane(frame: Frame, rect: Rect, message: string, style: StyleInput, mono: boolean): void {
  if (!mono) paint(frame, rect, createStraddleStyles(mono).base);
  if (rect.columns > 2 && rect.rows > 0) {
    const y = rect.y + (rect.rows > 1 ? 1 : 0);
    text(frame, rect.x + 1, y, truncate(sanitizeOneLine(message), rect.columns - 2), style, rect);
  }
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

  const fileCache = new Map<string, FilePreviewResult>();
  const diffCache = new Map<string, GitDiffResult>();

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
    fileCache.clear();
    diffCache.clear();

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

  const activateNode = (value: string, frame: Frame, ctx: FilesViewContext) => {
    if (!value) return;
    if (fileSet.has(value)) {
      if (selectedFile !== value) {
        selectedFile = value;
        codeOffset = 0;
        diffOffset = 0;
      }
      highlighted = value;
      if (lastBodyColumns < NARROW_SPLIT_MIN_COLUMNS) {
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

  const renderCodePane = (
    frame: Frame,
    rect: Rect,
    snapshot: WorkbenchRepoSnapshot,
    mono: boolean,
    narrow: boolean,
  ) => {
    const styles = createStraddleStyles(mono);
    const [headRect, bodyRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }]);
    if (!selectedFile) {
      drawHeaderBar(frame, headRect!, 'No file selected', 'D diff', mono);
      drawMessagePane(frame, bodyRect!, 'Select a file in the tree.', styles.muted, mono);
      return;
    }
    const cached = cachedGet(fileCache, selectedFile, () => readSafeFilePreview(snapshot, selectedFile!));
    const title = cached.kind === 'ok' ? `${selectedFile} · ${cached.lines.length}L` : selectedFile;
    drawHeaderBar(frame, headRect!, title, narrow ? 'D diff · Esc files' : 'D diff · A add', mono);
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

  const renderTreePane = (
    frame: Frame,
    rect: Rect,
    snapshot: WorkbenchRepoSnapshot,
    ctx: FilesViewContext,
    narrow: boolean,
  ) => {
    const styles = createStraddleStyles(ctx.mono);
    const capRows = rect.rows >= 9 ? 2 : rect.rows >= 5 ? 1 : 0;
    const [headRect, treeRect, capRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }, { cells: capRows }]);
    drawHeaderBar(frame, headRect!, `Files (${snapshot.files.length})`, narrow ? 'Enter code · D diff' : 'D diff', ctx.mono);

    if (snapshot.files.length === 0) {
      drawMessagePane(frame, treeRect!, 'No previewable files found.', styles.muted, ctx.mono);
    } else {
      StraddleTree(frame, treeRect!, {
        id: FILES_TREE_ID,
        items: treeItems,
        expanded,
        value: selectedFile ?? '',
        highlighted,
        onExpandedChange: next => { expanded = [...next]; },
        onHighlight: val => {
          highlighted = val;
          if (fileSet.has(val) && selectedFile !== val) {
            selectedFile = val;
            codeOffset = 0;
            diffOffset = 0;
          }
        },
        onValueChange: val => activateNode(val, frame, ctx),
      });
      applyFocus(frame, FILES_TREE_ID);
    }

    if (capRows > 0 && capRect) {
      if (!ctx.mono) paint(frame, capRect, styles.panel);
      const summary = ADD_CAPABILITIES
        .map(slug => `${snapshot.capabilities.has(slug) ? '✓' : '+'} ${ADD_CAPABILITY_SPECS[slug].label}`)
        .join('  ');
      text(frame, capRect.x, capRect.y, truncate(summary, capRect.columns), styles.panelMuted, capRect);
      if (capRows >= 2) {
        const prompt = `A Add ${ADD_CAPABILITY_SPECS[nextAddCapability(snapshot.capabilities)].label}`;
        const promptStyle: StyleInput = ctx.mono ? { bold: true } : { fg: PALETTE.wizard, bg: PALETTE.card, bold: true };
        text(frame, capRect.x, capRect.y + 1, truncate(prompt, capRect.columns), promptStyle, capRect);
      }
    }
  };

  return {
    resetForSnapshot,
    isDiffMode: () => diffMode,
    isNarrowCodeView: () => !diffMode && narrowCodeOpen && lastBodyColumns < NARROW_SPLIT_MIN_COLUMNS,
    selectedPath: () => selectedFile,
    inspectorTitle(snapshot) {
      if (!snapshot) return 'Files Inspector';
      return `Files · ${sanitizeOneLine(selectedFile ?? basename(snapshot.root))}`;
    },
    render(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 2) return;
      if (ctx.snapshot !== currentSnapshot) resetForSnapshot(ctx.snapshot);
      lastBodyColumns = rect.columns;
      if (rect.columns >= NARROW_SPLIT_MIN_COLUMNS) narrowCodeOpen = false;
      const styles = createStraddleStyles(ctx.mono);

      if (!currentSnapshot) {
        drawMessagePane(frame, rect, 'No repository inspected yet.', styles.heading, ctx.mono);
        if (rect.rows >= 4) {
          StraddleButton(frame, { x: rect.x + 1, y: rect.y + 3, columns: Math.min(24, rect.columns - 2), rows: 1 }, {
            id: FILES_INSPECT_BTN_ID,
            label: 'Inspect repository',
            primary: true,
            mono: ctx.mono,
            onPress: () => ctx.onRequestInspect(),
          });
        }
        return;
      }

      if (diffMode) {
        const [headRect, paneRect] = split(rect, 'rows', [{ cells: 1 }, { grow: 1 }]);
        const diff = cachedGet(diffCache, selectedFile ?? '.', () => readSafeGitDiff(currentSnapshot!, selectedFile));
        if (diff.kind !== 'ready') {
          drawHeaderBar(frame, headRect!, 'Diff', 'Esc code', ctx.mono);
          const tone = diff.kind === 'too-large' || diff.kind === 'error' ? styles.badge('warning') : styles.muted;
          drawMessagePane(frame, paneRect!, diff.message, tone, ctx.mono);
          return;
        }
        const layout = computeDiffLayout(diff.rows, paneRect!, splitMode, frame.rect.columns);
        const modeLabel = layout.mode === 'split' ? 'Split' : 'Unified';
        drawHeaderBar(frame, headRect!, `Diff · ${diff.target} · +${diff.added} -${diff.removed} · ${modeLabel}`, 'X split/unified · Esc code', ctx.mono);
        StraddleScrollArea(frame, paneRect!, {
          id: FILES_VIEWER_ID,
          total: Math.max(1, layout.totalRows),
          offset: diffOffset,
          onOffsetChange: next => { diffOffset = next; },
          renderViewport: (viewRect, offset) => drawDiffView(frame, viewRect, layout, diff.ext, ctx.mono, splitMode, offset, frame.rect.columns),
        });
        applyFocus(frame, FILES_VIEWER_ID);
        return;
      }

      if (rect.columns < NARROW_SPLIT_MIN_COLUMNS) {
        if (narrowCodeOpen && selectedFile) renderCodePane(frame, rect, currentSnapshot, ctx.mono, true);
        else renderTreePane(frame, rect, currentSnapshot, ctx, true);
        return;
      }

      const [leftRect, divRect, rightRect] = split(rect, 'columns', [
        { cells: Math.max(24, Math.min(34, Math.floor(rect.columns * 0.34))) },
        { cells: 1 },
        { grow: 1 },
      ]);
      renderTreePane(frame, leftRect!, currentSnapshot, ctx, false);
      for (let y = divRect!.y; y < divRect!.y + divRect!.rows; y++) {
        text(frame, divRect!.x, y, '│', ctx.mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.canvas }, divRect!);
      }
      renderCodePane(frame, rightRect!, currentSnapshot, ctx.mono, false);
    },
    renderInspector(frame, rect, snapshot, mono) {
      if (rect.columns < 8 || rect.rows < 1) return;
      const bg = PALETTE.card;
      if (!mono) paint(frame, rect, { fg: PALETTE.body, bg });
      const head: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg, bold: true };
      const body: StyleInput = mono ? {} : { fg: PALETTE.body, bg };
      const label: StyleInput = mono ? { dim: true } : { fg: PALETTE.label, bg };
      const ok: StyleInput = mono ? { bold: true } : { fg: PALETTE.success, bg, bold: true };

      let row = 0;
      const draw = (line: string, style: StyleInput) => {
        if (row >= rect.rows) return;
        text(frame, rect.x, rect.y + row, truncate(sanitizeOneLine(line), rect.columns), style, rect);
        row += 1;
      };
      if (!snapshot) {
        draw('No repository snapshot loaded.', label);
        return;
      }
      draw('REPOSITORY', head);
      draw(`${basename(snapshot.root)} · ${snapshot.facts.language.value} / ${snapshot.facts.framework.value}`, body);
      draw(`${snapshot.files.length} files · ${snapshot.excludedPaths.size} protected`, label);
      if (row < rect.rows) row += 1;

      draw('CAPABILITIES (A to add)', head);
      for (const slug of ADD_CAPABILITIES) {
        if (row >= rect.rows) break;
        const detected = snapshot.capabilities.has(slug);
        draw(`${detected ? '✓' : '+'} ${ADD_CAPABILITY_SPECS[slug].label}`, detected ? ok : label);
      }
      if (selectedFile && row + 2 <= rect.rows) {
        row += 1;
        draw('SELECTED', head);
        draw(selectedFile, body);
      }
    },
    handleKey(key, frame, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt) return false;
      if (key.name === 'escape') {
        if (diffMode) {
          diffMode = false;
          ctx.onDiffModeChange(false);
          requestFocus(ctx, FILES_TREE_ID);
          frame.redraw();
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
        diffMode = !diffMode;
        diffOffset = 0;
        ctx.onDiffModeChange(diffMode);
        requestFocus(ctx, diffMode ? FILES_VIEWER_ID : FILES_TREE_ID);
        frame.redraw();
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
        ctx.onRequestAddCapability(nextAddCapability(ctx.snapshot.capabilities));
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
