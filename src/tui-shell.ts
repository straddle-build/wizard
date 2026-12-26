import {
  Button, CheckboxGroup, Dialog, Form, Input, Listbox, RadioGroup, ScrollArea, Select, Switch, Table, Tabs, Tree,
  align, center, createFilter, createMarkdown, drawHelp, drawLines, drawMatches, drawMeter, findMatch,
  flattenTree, inset, paint, runApp, split, text, treeFromPaths, truncate, widthOf,
  type AppOptions, type ButtonProps, type CheckboxGroupProps, type DialogProps, type FormField,
  type FormProps, type Frame, type InputProps, type Key, type KeyHelpEntry, type Keymap, type Line,
  type ListboxItem, type ListboxProps, type MarkdownOptions, type MeterOptions, type RadioGroupProps, type Rect,
  type ScrollAreaProps, type SelectProps, type StyleInput, type Styles, type SwitchProps, type TableProps,
  type TableRow, type TabsProps, type Theme, type TreeItem, type TreeProps,
} from 'tui';
import type { WizardEnvironment } from './programs.ts';
import { heldReturnBase, isEnter, TUI_MIN_COLUMNS, TUI_MIN_ROWS } from './tui-app.ts';
import { INSPECTOR_INLINE_MIN_COLUMNS, SECRET_MASK, SHELL_TABS, type ShellTab } from './tui-models.ts';
import { createStraddleStyles, createStraddleTheme, isMonoColor, isMonoFrame, PALETTE, type BadgeTone } from './tui-theme.ts';
import { sanitize, sanitizeOneLine } from './tui.ts';

export {
  createFilter, drawLines, findMatch, flattenTree, INSPECTOR_INLINE_MIN_COLUMNS, SECRET_MASK, SHELL_TABS,
  treeFromPaths, type ShellTab,
};

// Per-frame runtime coordination so Dialogs and focused controls share Ghostty held-Return suppression,
// Ctrl+C clean exit forwarding, and < 40x12 viewport focus preservation without caller boilerplate.
interface ShellRuntime {
  heldReturn?: string;
  onExit?: () => void;
  tooSmall: boolean;
  savedFocusBeforeTiny?: string;
  restoreAfterTiny?: string;
  enterActions: Map<string, (key: Key) => void>;
}

const shellRuntimes = new WeakMap<Frame, ShellRuntime>();

function isCtrlC(key: Key): boolean {
  return Boolean(key.ctrl && key.base === 'c');
}

function consumeHeldEnter(frame: Frame, key: Key | null | undefined): boolean {
  if (!key || !isEnter(key)) return false;
  const rt = shellRuntimes.get(frame);
  if (!rt) return false;
  if (rt.heldReturn) return true;
  rt.heldReturn = heldReturnBase(key);
  return false;
}

function registerEnterAction(frame: Frame, id: string | undefined, handler: (key: Key) => void): void {
  if (!id) return;
  shellRuntimes.get(frame)?.enterActions.set(id, handler);
}

function dispatchFallbackEnter(frame: Frame, key: Key): boolean {
  if (!isEnter(key) || (key.alone && key.name === 'enter')) return false;
  const rt = shellRuntimes.get(frame);
  const focused = frame.focused;
  const baseId = focused.includes('/') ? focused.slice(0, focused.indexOf('/')) : focused;
  const handler = rt?.enterActions.get(focused) ?? rt?.enterActions.get(baseId);
  if (!handler) return false;
  handler(key);
  return true;
}

export interface ShellFocusController {
  readonly request: (id: string) => void;
  readonly captureBeforeDialog: (currentFocused: string) => void;
  readonly restore: (fallback?: string) => void;
  readonly syncDialog: (frame: Frame, dialogOpen: boolean) => void;
  readonly currentPending: () => string | undefined;
}

// Tracks explicit view-transition focus and defers post-dialog focus requests past tui's closed-layer restore pass.
export function createShellFocus(initialTarget?: string): ShellFocusController {
  let pending: string | undefined = initialTarget;
  let deferredAfterClose: string | undefined;
  let beforeDialog: string | undefined;
  let fallbackCandidates: string[] = [];
  let wasDialogOpen = false;

  const tryFocus = (frame: Frame, targets: readonly (string | undefined)[]): boolean => {
    for (const id of targets) {
      if (id && frame.focus(id)) return true;
    }
    return false;
  };

  return {
    request(id: string) {
      pending = id;
    },
    captureBeforeDialog(currentFocused: string) {
      if (!wasDialogOpen && currentFocused) beforeDialog = currentFocused;
    },
    restore(fallback?: string) {
      fallbackCandidates = [beforeDialog, fallback, initialTarget].filter((v): v is string => Boolean(v));
      beforeDialog = undefined;
      if (fallbackCandidates[0]) pending = fallbackCandidates[0];
    },
    syncDialog(frame: Frame, dialogOpen: boolean) {
      if (dialogOpen) {
        if (!wasDialogOpen && !beforeDialog && frame.focused) {
          beforeDialog = frame.focused;
        }
        wasDialogOpen = true;
        return;
      }
      if (wasDialogOpen) {
        wasDialogOpen = false;
        // Defer explicit post-close focus requests by one frame so tui's own closed-layer restore runs first.
        if (pending) {
          deferredAfterClose = pending;
          pending = undefined;
          beforeDialog = undefined;
          frame.redraw();
          return;
        }
        const candidates = fallbackCandidates.length
          ? fallbackCandidates
          : [beforeDialog, initialTarget].filter((v): v is string => Boolean(v));
        beforeDialog = undefined;
        fallbackCandidates = [];
        if (candidates.length) {
          deferredAfterClose = candidates[0];
          fallbackCandidates = candidates;
          frame.redraw();
        }
        return;
      }
      if (deferredAfterClose) {
        const candidates = [deferredAfterClose, ...fallbackCandidates, initialTarget];
        deferredAfterClose = undefined;
        fallbackCandidates = [];
        tryFocus(frame, candidates);
        return;
      }
      if (pending) {
        const target = pending;
        pending = undefined;
        tryFocus(frame, [target, ...fallbackCandidates, initialTarget]);
        fallbackCandidates = [];
      }
    },
    currentPending: () => pending ?? deferredAfterClose,
  };
}

export interface ShellToast {
  readonly text: string;
  readonly tone?: BadgeTone;
}

export interface ShellInspectorOptions {
  readonly open: boolean;
  readonly title?: string;
  readonly onClose: () => void;
  readonly render: (rect: Rect) => void;
}

export interface ShellLayoutOptions {
  readonly activeTab: ShellTab;
  readonly tabs?: readonly ShellTab[];
  readonly onTabChange?: (next: ShellTab) => void;
  readonly brand?: string;
  readonly topRightHint?: string;
  readonly contextLeft?: string;
  readonly contextRight?: string;
  readonly environment?: WizardEnvironment;
  readonly mono?: boolean;
  readonly keymap?: Keymap;
  readonly scope?: string | readonly string[];
  readonly footerEntries?: readonly KeyHelpEntry[];
  readonly rightHint?: string;
  readonly rightHintTone?: BadgeTone;
  readonly toast?: ShellToast;
  readonly inspector?: ShellInspectorOptions;
  readonly dialogOpen?: boolean;
  readonly focus?: ShellFocusController;
  readonly globalKeysFirst?: (key: Key) => boolean;
  readonly renderBody: (bodyRect: Rect) => void;
  readonly renderDialog?: (screenRect: Rect) => void;
}

function drawAlignedRight(frame: Frame, rect: Rect, row: number, value: string, style: StyleInput) {
  if (row < 0 || row >= rect.rows || rect.columns <= 0) return;
  const clean = truncate(sanitizeOneLine(value), rect.columns);
  const x = rect.x + Math.max(0, rect.columns - widthOf(clean));
  text(frame, x, rect.y + row, clean, style, rect);
}

export function drawShellTopBar(
  frame: Frame,
  rect: Rect,
  options: {
    readonly activeTab: ShellTab;
    readonly tabs?: readonly ShellTab[];
    readonly onTabChange?: (next: ShellTab) => void;
    readonly brand?: string;
    readonly rightHint?: string;
    readonly mono?: boolean;
  },
) {
  const mono = options.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const top: Rect = { x: rect.x, y: rect.y, columns: rect.columns, rows: 1 };
  const rule: Rect = { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: 1 };

  if (!mono) {
    paint(frame, top, styles.chrome);
    paint(frame, rule, styles.hairline);
  }
  if (rect.rows >= 2) {
    text(frame, rule.x, rule.y, '─'.repeat(rule.columns), styles.hairline, rule);
  }

  const brandName = sanitizeOneLine(options.brand ?? 'Straddle Wizard');
  const showBrand = rect.columns >= 96;
  if (showBrand) {
    text(frame, top.x + 2, top.y, '◆', mono ? { bold: true } : { fg: PALETTE.wizard, bg: PALETTE.well, bold: true }, top);
    text(frame, top.x + 4, top.y, brandName, styles.chromeStrong, top);
  }

  const right = rect.columns >= 72 ? sanitizeOneLine(options.rightHint ?? 'Ctrl+P') : '';
  const tabStart = showBrand ? top.x + widthOf(brandName) + 8 : top.x + (rect.columns >= 44 ? 1 : 0);
  const tabEnd = right ? top.x + top.columns - widthOf(right) - 3 : top.x + top.columns;
  const tabArea: Rect = { x: tabStart, y: top.y, columns: Math.max(12, tabEnd - tabStart), rows: 1 };
  const tabs = options.tabs ?? SHELL_TABS;
  const items: ListboxItem[] = tabs.map(t => ({ value: t, label: sanitizeOneLine(t) }));

  // Switch to tight 1-space layout below 44 columns so all 4 tabs remain visible even at 40x12.
  const tight = tabArea.columns < 42;
  const padX = tight ? 0 : 1;
  const gap = 1;

  Tabs.Root(frame, {
    id: 'shell-nav-tabs',
    items,
    value: options.activeTab,
    onValueChange: v => options.onTabChange?.(v as ShellTab),
  }, root => {
    Tabs.List(root, tabArea, list => {
      const listFocused = list.focused;
      let cx = tabArea.x;
      for (const item of items) {
        const active = item.value === options.activeTab;
        const w = widthOf(item.label) + padX * 2;
        if (cx + w > tabArea.x + tabArea.columns) break;
        const itemRect: Rect = { x: cx, y: tabArea.y, columns: w, rows: 1 };
        Tabs.Item(list, itemRect, () => {
          const labelStyle: StyleInput = active
            ? (listFocused ? styles.focusPill : (mono ? { bold: true, underline: true } : styles.chromeStrong))
            : styles.chromeMuted;
          if (!mono && active && listFocused) paint(frame, itemRect, styles.focusPill);
          text(frame, itemRect.x + padX, itemRect.y, item.label, labelStyle, itemRect);
          if (active && rect.rows >= 2) {
            text(frame, itemRect.x, rule.y, '━'.repeat(w), mono ? { bold: true } : styles.chromeStrong, rule);
          }
        }, { value: item.value, label: item.label });
        cx += w + gap;
      }
    });
  });

  if (right) {
    drawAlignedRight(frame, inset(top, [0, 2]), 0, right, styles.chromeMuted);
  }
}

export function drawShellContextStrip(
  frame: Frame,
  rect: Rect,
  options: {
    readonly left?: string;
    readonly right?: string;
    readonly environment?: WizardEnvironment;
    readonly mono?: boolean;
  },
) {
  const mono = options.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  if (!mono) paint(frame, rect, styles.panel);

  const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
  const env = options.environment ?? 'sandbox';
  const cue = styles.environmentCue(env, PALETTE.card);
  const envText = inner.columns >= 80 ? `F10 ${cue.label}` : cue.shortLabel;
  const envWidth = Math.min(inner.columns, widthOf(envText));

  // Reserve the environment cue's width first so long contextRight never truncates Production warnings.
  const sep = '  ·  ';
  const sepW = widthOf(sep);
  const cleanRight = options.right ? sanitizeOneLine(options.right) : '';
  const rightMetaMax = inner.columns >= 72 ? Math.max(0, Math.floor(inner.columns * 0.45) - envWidth - sepW) : 0;
  const rightMeta = cleanRight && rightMetaMax >= 6 ? truncate(cleanRight, rightMetaMax) : '';
  const rightTotalW = rightMeta ? widthOf(rightMeta) + sepW + envWidth : envWidth;

  const leftMax = Math.max(0, inner.columns - rightTotalW - 2);
  if (options.left && leftMax > 0) {
    text(frame, inner.x, inner.y, truncate(sanitizeOneLine(options.left), leftMax), styles.panel, inner);
  }

  const envX = inner.x + Math.max(0, inner.columns - envWidth);
  if (rightMeta) {
    const metaX = envX - sepW - widthOf(rightMeta);
    if (metaX >= inner.x) {
      text(frame, metaX, inner.y, `${rightMeta}${sep}`, styles.panelMuted, inner);
    }
  }
  text(frame, envX, inner.y, truncate(envText, inner.columns), cue.style, inner);
}

export function drawShellFooter(
  frame: Frame,
  rect: Rect,
  options: {
    readonly keymap?: Keymap;
    readonly scope?: string | readonly string[];
    readonly entries?: readonly KeyHelpEntry[];
    readonly rightHint?: string;
    readonly rightHintTone?: BadgeTone;
    readonly toast?: ShellToast;
    readonly mono?: boolean;
  },
) {
  const mono = options.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  if (!mono) paint(frame, rect, styles.chrome);

  const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
  const right = sanitizeOneLine(options.rightHint ?? 'Esc Back');
  const rightStyle: StyleInput = options.rightHintTone
    ? styles.badge(options.rightHintTone, PALETTE.well)
    : styles.chromeStrong;
  drawAlignedRight(frame, inner, 0, right, rightStyle);

  const leftBudget = Math.max(0, inner.columns - widthOf(right) - 2);
  if (options.toast) {
    const tone = options.toast.tone ?? 'paper';
    text(frame, inner.x, inner.y, truncate(sanitizeOneLine(options.toast.text), leftBudget), styles.badge(tone, PALETTE.well), inner);
    return;
  }

  const rawEntries = options.entries ?? (options.keymap ? options.keymap.help(options.scope) : []);
  const entries: KeyHelpEntry[] = rawEntries.map(entry => ({
    ...entry,
    keys: entry.keys.map(k => sanitizeOneLine(k)),
    description: sanitizeOneLine(entry.description),
  }));
  const first = entries[0];
  let offset = 0;
  if (first && leftBudget > 0) {
    const keyLabel = first.keys[0] === 'enter' ? 'Enter' : (first.keys[0] ?? '').toUpperCase();
    const lead = truncate(`${keyLabel} ${first.description}`, leftBudget);
    text(frame, inner.x, inner.y, lead, styles.chromeMuted, inner);
    offset = widthOf(lead) + 3;
  }

  const helpCols = Math.max(0, leftBudget - offset);
  if (helpCols > 6 && entries.length > 1) {
    const helpRect: Rect = { x: inner.x + offset, y: inner.y, columns: helpCols, rows: 1 };
    drawHelp(frame, helpRect, entries.slice(1), { separator: '   ', style: styles.chromeMuted });
  }
}

export function renderShellLayout(frame: Frame, options: ShellLayoutOptions): void {
  const mono = options.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const rt = shellRuntimes.get(frame);

  if (!mono) paint(frame, frame.rect, styles.base);

  if (frame.rect.columns < TUI_MIN_COLUMNS || frame.rect.rows < TUI_MIN_ROWS) {
    if (rt && !rt.tooSmall) {
      rt.tooSmall = true;
      rt.savedFocusBeforeTiny = frame.focused || undefined;
    }
    const box = align(frame.rect, { width: 22, height: 2, horizontal: 'center', vertical: 'center' });
    text(frame, box.x, box.y, 'Resize to 40×12+', styles.heading, frame.rect);
    text(frame, box.x, box.y + 1, 'Esc / Ctrl+C exit', styles.muted, frame.rect);
    return;
  }

  if (rt?.tooSmall) {
    rt.tooSmall = false;
    rt.restoreAfterTiny = rt.savedFocusBeforeTiny;
    rt.savedFocusBeforeTiny = undefined;
  }

  const [topRect, ctxRect, mainRect, footRect] = split(frame.rect, 'rows', [
    { cells: 2 },
    { cells: 1 },
    { grow: 1 },
    { cells: 1 },
  ]);

  const inspector = options.inspector;
  const inlineInspector = Boolean(inspector?.open && mainRect!.columns >= INSPECTOR_INLINE_MIN_COLUMNS);
  // Never mount narrow Inspector modal underneath an active app Dialog (prevents focus theft on resize).
  const narrowInspectorModal = Boolean(
    inspector?.open &&
    !options.dialogOpen &&
    mainRect!.columns < INSPECTOR_INLINE_MIN_COLUMNS,
  );

  let bodyRect = mainRect!;
  let inspectorInner: Rect | undefined;

  if (inlineInspector && inspector) {
    const inspectorWidth = Math.max(30, Math.min(48, Math.floor(mainRect!.columns * 0.34)));
    const [left, divider, right] = split(mainRect!, 'columns', [
      { grow: 1 },
      { cells: 1 },
      { cells: inspectorWidth },
    ]);
    bodyRect = left!;
    if (!mono) paint(frame, right!, styles.panel);
    for (let y = divider!.y; y < divider!.y + divider!.rows; y++) {
      text(frame, divider!.x, y, '│', mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.canvas }, divider!);
    }
    const headerTitle = sanitizeOneLine(inspector.title ?? 'Inspector');
    if (right!.rows >= 2) {
      text(frame, right!.x + 1, right!.y, truncate(headerTitle, Math.max(0, right!.columns - 2)), mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.card, bold: true }, right!);
      inspectorInner = { x: right!.x + 1, y: right!.y + 1, columns: Math.max(0, right!.columns - 2), rows: Math.max(0, right!.rows - 1) };
    } else {
      inspectorInner = right!;
    }
  }

  // Rule 1: Render screen body BEFORE top Tabs so primary body controls own initial focus.
  options.renderBody(bodyRect);
  if (inlineInspector && inspectorInner && inspector) {
    inspector.render(inspectorInner);
  }

  drawShellTopBar(frame, topRect!, {
    activeTab: options.activeTab,
    tabs: options.tabs,
    onTabChange: options.onTabChange,
    brand: options.brand,
    rightHint: options.topRightHint,
    mono,
  });

  drawShellContextStrip(frame, ctxRect!, {
    left: options.contextLeft,
    right: options.contextRight,
    environment: options.environment,
    mono,
  });

  drawShellFooter(frame, footRect!, {
    keymap: options.keymap,
    scope: options.scope,
    entries: options.footerEntries,
    rightHint: options.rightHint,
    rightHintTone: options.rightHintTone,
    toast: options.toast,
    mono,
  });

  if (options.globalKeysFirst) {
    // Non-modal base layer lets Ctrl+P / global F-keys fire ahead of Listbox/Table Emacs Ctrl+P while still yielding to open Dialogs.
    frame.layers.push({
      id: 'shell-global-keys', owner: '', rect: frame.rect, modal: false, contains: null,
      keysFirst: options.globalKeysFirst, keysFirstOwner: '', keys: null, keysOwner: '',
      onEscape: null, onEscapeOwner: '', onOutsidePress: null, onOutsidePressOwner: '',
      initialFocus: '', finalFocus: '', restoreFocus: false,
    });
  }

  const anyDialogOpen = Boolean(options.dialogOpen || narrowInspectorModal);
  options.focus?.syncDialog(frame, anyDialogOpen);

  if (narrowInspectorModal && inspector) {
    // Keep the top bar and Sandbox/Production context strip visible above the narrow Inspector modal.
    const modalBounds = mainRect!.rows >= 6 ? mainRect! : frame.rect;
    paint(frame, modalBounds, styles.base);
    StraddleDialog(frame, modalBounds, {
      id: 'shell-inspector-dialog',
      title: inspector.title ?? 'Inspector',
      open: true,
      width: modalBounds.columns <= 48 ? modalBounds.columns : Math.min(72, modalBounds.columns - 2),
      height: Math.min(18, modalBounds.rows),
      mono,
      keys: key => {
        if (key.event === 'press' && key.name === 'f7') {
          inspector.onClose();
          return true;
        }
        return false;
      },
      onOpenChange: open => {
        if (!open) inspector.onClose();
      },
      renderContent: inner => inspector.render(inner),
    });
  }

  options.renderDialog?.(frame.rect);

  if (rt?.restoreAfterTiny) {
    const target = rt.restoreAfterTiny;
    rt.restoreAfterTiny = undefined;
    frame.focus(target);
  }
}

export interface ShellAppConfig {
  readonly view: (frame: Frame) => void;
  readonly keys?: (key: Key, frame: Frame) => boolean;
  readonly tabs?: readonly ShellTab[];
  readonly getActiveTab?: () => ShellTab;
  readonly setActiveTab?: (next: ShellTab) => void;
  readonly onToggleInspector?: (frame: Frame) => void;
  readonly onExit?: () => void;
  readonly mono?: boolean;
  readonly input?: AppOptions['input'];
  readonly output?: AppOptions['output'];
  readonly mouse?: AppOptions['mouse'];
  readonly onSignal?: AppOptions['onSignal'];
}

export function createShellOptions(config: ShellAppConfig): AppOptions {
  const mono = config.mono ?? isMonoColor();
  const tabs = config.tabs ?? SHELL_TABS;
  const runtime: ShellRuntime = { onExit: config.onExit, tooSmall: false, enterActions: new Map() };

  return {
    input: config.input,
    output: config.output,
    heldKeys: true,
    colors: mono ? 'none' : undefined,
    mouse: config.mouse ?? { motion: false },
    theme: createStraddleTheme({ mono }),
    onSignal: config.onSignal,
    view(frame) {
      runtime.enterActions.clear();
      shellRuntimes.set(frame, runtime);
      if (runtime.heldReturn) {
        if (frame.held(runtime.heldReturn)) frame.animate();
        else runtime.heldReturn = undefined;
      }
      config.view(frame);
    },
    keys(key, frame) {
      // Handle Ctrl+C before event filtering so Kitty repeat Ctrl+C never falls through to process exit 130.
      if (isCtrlC(key)) {
        if (key.event === 'press') runtime.onExit?.();
        return Boolean(runtime.onExit) || key.event !== 'press';
      }

      if (key.event !== 'press' && key.event !== 'repeat') return false;

      if (runtime.tooSmall) {
        if (key.event === 'press' && key.name === 'escape' && runtime.onExit) {
          runtime.onExit();
        }
        return true;
      }

      if (dispatchFallbackEnter(frame, key)) return true;
      if (isEnter(key)) {
        if (runtime.heldReturn) return true;
        runtime.heldReturn = heldReturnBase(key);
      } else if (key.event === 'repeat' && (key.name === 'enter' || key.newline === 'cr')) {
        return true;
      }

      if (config.keys?.(key, frame)) return true;

      if (key.event === 'press' && key.name === 'f7' && config.onToggleInspector) {
        config.onToggleInspector(frame);
        return true;
      }

      if (
        key.event === 'press' &&
        tabs.length > 0 &&
        config.getActiveTab &&
        config.setActiveTab &&
        !key.ctrl && !key.alt &&
        key.name === 'char' &&
        (key.text === '[' || key.text === ']')
      ) {
        const current = config.getActiveTab();
        const idx = tabs.indexOf(current);
        const step = key.text === ']' ? 1 : tabs.length - 1;
        const next = tabs[(Math.max(0, idx) + step) % tabs.length]!;
        config.setActiveTab(next);
        return true;
      }
      return false;
    },
  };
}

export function createShellApp(config: ShellAppConfig): ReturnType<typeof runApp> {
  let appRef: ReturnType<typeof runApp> | undefined;
  const app = runApp(createShellOptions({
    ...config,
    onExit: config.onExit ?? (() => appRef?.stop()),
  }));
  appRef = app;
  return app;
}

// ---------- Reusable Straddle-styled tui@0.5.2 control wrappers ----------

const sanitizeItems = (items?: readonly ListboxItem[]): readonly ListboxItem[] | undefined =>
  items?.map(item => ({ value: item.value, label: sanitizeOneLine(item.label) }));
const sanitizeTreeItems = (items?: readonly TreeItem[]): readonly TreeItem[] | undefined =>
  items?.map(item => ({ ...item, label: sanitizeOneLine(item.label), children: item.children ? sanitizeTreeItems(item.children) : undefined }));
const sanitizeTableRows = (rows?: readonly TableRow[]): readonly TableRow[] | undefined =>
  rows?.map(row => ({ value: row.value, cells: row.cells.map(cell => sanitizeOneLine(cell)) }));
const sanitizeFormFields = (fields?: readonly FormField[]): readonly FormField[] | undefined =>
  fields?.map(f => ({ ...f, label: f.label !== undefined ? sanitizeOneLine(f.label) : undefined, placeholder: f.placeholder !== undefined ? sanitizeOneLine(f.placeholder) : undefined, description: f.description !== undefined ? sanitizeOneLine(f.description) : undefined }));

export interface StraddleDialogOptions extends Omit<DialogProps, 'children'> {
  readonly width?: number;
  readonly height?: number;
  readonly mono?: boolean;
  readonly renderContent: (inner: Rect) => void;
}

export function StraddleDialog(frame: Frame, bounds: Rect, options: StraddleDialogOptions): void {
  if (!options.open && options.defaultOpen !== true) return;
  const mono = options.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const rt = shellRuntimes.get(frame);
  const maxWidth = bounds.columns <= 48 ? Math.max(16, bounds.columns) : Math.max(16, bounds.columns - 2);
  const maxHeight = Math.max(5, bounds.rows);
  const width = Math.max(16, Math.min(options.width ?? 60, maxWidth));
  const height = Math.max(5, Math.min(options.height ?? 14, maxHeight));
  const rect = center(bounds, width, height);

  Dialog.Root(frame, {
    id: options.id,
    open: options.open,
    defaultOpen: options.defaultOpen,
    onOpenChange: options.onOpenChange,
    title: options.title ? sanitizeOneLine(options.title) : undefined,
    dismissible: options.dismissible,
    keys: key => {
      if (isCtrlC(key)) {
        if (key.event === 'press') rt?.onExit?.();
        return Boolean(rt?.onExit) || key.event !== 'press';
      }
      if (key.event === 'press' && isEnter(key) && rt?.heldReturn) return true;
      if (key.event === 'repeat' && (key.name === 'enter' || key.newline === 'cr')) return true;
      // The dialog's own Enter comes before the focused control's, whichever way the terminal reports the key.
      return options.keys?.(key) || dispatchFallbackEnter(frame, key);
    },
    style: options.style ?? (mono ? {} : { fg: PALETTE.paper, bg: PALETTE.card }),
  }, root => {
    Dialog.Content(root, rect, content => {
      const inner = content.rect;
      if (!mono) paint(frame, inner, styles.panel);
      options.renderContent(inset(inner, [0, inner.columns >= 24 ? 1 : 0]));
    });
  });
}

export function StraddleTable(
  frame: Frame,
  rect: Rect,
  props: TableProps,
  body?: Parameters<typeof Table.Content>[2],
): void {
  const safeProps: TableProps = {
    typeahead: false,
    ...props,
    columns: props.columns?.map(c => ({ ...c, label: sanitizeOneLine(c.label) })),
    rows: sanitizeTableRows(props.rows),
    onValueChange: props.onValueChange
      ? (value, details) => {
        if (consumeHeldEnter(frame, details.key)) return;
        props.onValueChange?.(value, details);
      }
      : undefined,
  };
  Table.Root(frame, safeProps, root => {
    if (props.onValueChange) {
      registerEnterAction(frame, props.id, key => {
        const cur = root.api.current();
        if (cur) root.api.select(cur, key);
      });
    }
    Table.Content(root, rect, body);
  });
}

export function StraddleTabs(
  frame: Frame,
  rect: Rect,
  props: TabsProps,
  body?: Parameters<typeof Tabs.List>[2],
): void {
  Tabs.Root(frame, { ...props, items: sanitizeItems(props.items) }, root => {
    Tabs.List(root, rect, body);
  });
}

export function StraddleTree(
  frame: Frame,
  rect: Rect,
  props: TreeProps,
  body?: Parameters<typeof Tree.Content>[2],
): void {
  const safeProps: TreeProps = {
    typeahead: false,
    ...props,
    items: sanitizeTreeItems(props.items),
    onValueChange: props.onValueChange
      ? (value, details) => {
        if (consumeHeldEnter(frame, details.key)) return;
        props.onValueChange?.(value, details);
      }
      : undefined,
  };
  Tree.Root(frame, safeProps, root => {
    Tree.Content(root, rect, body);
  });
}

export function StraddleListbox(
  frame: Frame,
  rect: Rect,
  props: ListboxProps,
  body?: Parameters<typeof Listbox.Content>[2],
): void {
  const safeProps: ListboxProps = {
    typeahead: false,
    ...props,
    items: sanitizeItems(props.items),
    onValueChange: props.onValueChange
      ? (value, details) => {
        if (consumeHeldEnter(frame, details.key)) return;
        props.onValueChange?.(value, details);
      }
      : undefined,
  };
  Listbox.Root(frame, safeProps, root => {
    if (props.onValueChange) {
      registerEnterAction(frame, props.id, key => {
        const cur = root.api.current();
        if (cur) root.api.select(cur, key);
      });
    }
    Listbox.Content(root, rect, body);
  });
}

export interface StraddleInputOptions extends InputProps {
  readonly secret?: boolean;
  readonly mono?: boolean;
}

// Secret inputs stay out of agent metadata ('hidden'), pin the internal caret at the end so hidden edits never
// corrupt the middle of the key, strip whitespace from pasted tokens, and render a fixed-width mask.
export function StraddleInput(frame: Frame, rect: Rect, options: StraddleInputOptions): void {
  const { secret, mono: monoOpt, ...inputProps } = options;
  const mono = monoOpt ?? isMonoFrame(frame);
  const fieldRect: Rect = { x: rect.x, y: rect.y, columns: rect.columns, rows: Math.min(1, Math.max(0, rect.rows)) };

  const safePlaceholder = inputProps.placeholder !== undefined ? sanitizeOneLine(inputProps.placeholder) : undefined;
  const safeError = inputProps.error !== undefined ? sanitizeOneLine(inputProps.error) : undefined;
  const safeDescription = inputProps.description !== undefined ? sanitizeOneLine(inputProps.description) : undefined;

  const sanitizeSecretValue = (raw: string) => raw.replace(/[\r\n\t\s]+/g, '');

  let liveValue = inputProps.value ?? '';
  Input.Root(frame, {
    ...inputProps,
    placeholder: safePlaceholder,
    error: safeError,
    description: safeDescription,
    agent: secret ? 'hidden' : inputProps.agent,
    onValueChange: inputProps.onValueChange
      ? (value, details) => {
        liveValue = secret ? sanitizeSecretValue(value) : value;
        inputProps.onValueChange?.(liveValue, details);
      }
      : undefined,
    onSubmit: inputProps.onSubmit
      ? (value, key) => {
        if (consumeHeldEnter(frame, key)) return;
        inputProps.onSubmit?.(secret ? sanitizeSecretValue(value) : value, key);
      }
      : undefined,
    onKey: key => {
      if (secret && (key.name === 'left' || key.name === 'right' || key.name === 'home' || key.name === 'end')) return true;
      if (inputProps.onKey?.(key)) return true;
      if (inputProps.onSubmit && isEnter(key) && (!key.alone || key.newline === 'cr')) {
        if (consumeHeldEnter(frame, key)) return true;
        inputProps.onSubmit(secret ? sanitizeSecretValue(liveValue) : liveValue, key);
        return true;
      }
      return false;
    },
  }, root => {
    if (secret) {
      Input.Field(root, fieldRect, field => {
        const raw = field.state.value.get();
        const cleaned = sanitizeSecretValue(raw);
        if (cleaned !== raw) field.state.value.set(cleaned, 'imperative', null);
        // Pin internal caret at the end every frame so clicks, Home, or prefilled controlled values never insert mid-key.
        field.state.cursor = cleaned.length;

        const focused = field.focused;
        const bgStyle = mono
          ? (focused ? { inverse: true } : {})
          : { fg: PALETTE.paper, bg: focused ? PALETTE.chosen : PALETTE.card };
        if (!mono) paint(frame, fieldRect, bgStyle);
        const shown = cleaned.length > 0 ? SECRET_MASK : (safePlaceholder ?? '');
        const style = cleaned.length > 0
          ? bgStyle
          : (mono ? { dim: true } : { fg: PALETTE.label, bg: focused ? PALETTE.chosen : PALETTE.card });
        text(frame, fieldRect.x, fieldRect.y, truncate(shown, fieldRect.columns), style, fieldRect);
        if (focused) {
          const cursorOffset = cleaned.length > 0 ? Math.min(SECRET_MASK.length, Math.max(0, fieldRect.columns - 1)) : 0;
          frame.cursor = { x: fieldRect.x + cursorOffset, y: fieldRect.y };
        }
      });
    } else {
      Input.Field(root, fieldRect);
    }

    if ((safeError || safeDescription) && rect.rows >= 2) {
      Input.Message(root, { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: 1 });
    }
  });
}

export interface StraddleButtonOptions extends ButtonProps {
  readonly label: string;
  readonly primary?: boolean;
  readonly mono?: boolean;
}

export function StraddleButton(frame: Frame, rect: Rect, options: StraddleButtonOptions): void {
  const { label, primary, mono: monoOpt, onPress, ...buttonProps } = options;
  const mono = monoOpt ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const cleanLabel = sanitizeOneLine(label);

  Button.Root(frame, {
    ...buttonProps,
    label: cleanLabel,
    onPress: onPress
      ? key => {
        if (consumeHeldEnter(frame, key)) return;
        onPress(key);
      }
      : undefined,
  }, root => {
    Button.Content(root, rect, part => {
      const focused = part.focused;
      const pillText = mono
        ? (focused ? `▸ [${cleanLabel}]` : primary ? `• [${cleanLabel}]` : `[${cleanLabel}]`)
        : (focused ? `▸ ${cleanLabel} ` : ` ${cleanLabel} `);
      const style: StyleInput = options.disabled
        ? styles.disabledPill
        : focused
          ? styles.focusPill
          : primary
            ? styles.primaryRestPill
            : styles.secondaryPill;
      if (!mono) paint(frame, rect, style);
      text(frame, rect.x, rect.y, truncate(pillText, rect.columns), style, rect);
    });
  });
}

export interface StraddleScrollAreaOptions extends ScrollAreaProps {
  readonly renderViewport?: (
    rect: Rect,
    offset: number,
    api: Parameters<NonNullable<Parameters<typeof ScrollArea.Viewport>[2]>>[0]['api'],
  ) => void;
}

export function StraddleScrollArea(frame: Frame, rect: Rect, options: StraddleScrollAreaOptions): void {
  const { renderViewport, lines, ...scrollProps } = options;
  const safeLines = lines?.map(line => sanitizeOneLine(line));
  ScrollArea.Root(frame, { ...scrollProps, lines: safeLines }, root => {
    if (renderViewport) {
      ScrollArea.Viewport(root, rect, viewport => {
        renderViewport(viewport.rect, root.api.offset(), root.api);
      });
    } else {
      ScrollArea.Viewport(root, rect);
    }
  });
}

export function StraddleForm(frame: Frame, rect: Rect, props: FormProps): void {
  Form.Root(frame, {
    ...props, fields: sanitizeFormFields(props.fields),
    onSubmit: props.onSubmit ? (values, key) => { if (!consumeHeldEnter(frame, key)) props.onSubmit?.(values, key); } : undefined,
  }, root => {
    // Enter belongs to the text in a textarea, so only one-line fields submit.
    for (const field of props.fields ?? []) {
      if (field.type !== 'textarea') registerEnterAction(frame, `${root.core.id}:${field.name}`, key => { root.api.submit(key); });
    }
    Form.Content(root, rect);
  });
}

export function StraddleSelect(frame: Frame, rect: Rect, props: SelectProps, body?: Parameters<typeof Select.Content>[2]): void {
  Select.Root(frame, {
    typeahead: false, ...props,
    placeholder: props.placeholder !== undefined ? sanitizeOneLine(props.placeholder) : undefined,
    items: sanitizeItems(props.items),
    onValueChange: props.onValueChange ? (value, details) => { if (!consumeHeldEnter(frame, details.key)) props.onValueChange?.(value, details); } : undefined,
  }, root => {
    registerEnterAction(frame, root.core.id, key => {
      if (root.state.open.get()) root.api.select(root.api.current(), key);
      else if (!consumeHeldEnter(frame, key)) root.api.open(key);
    });
    Select.Content(root, rect, body);
  });
}

export function StraddleRadioGroup(frame: Frame, rect: Rect, props: RadioGroupProps, body?: Parameters<typeof RadioGroup.Content>[2]): void {
  RadioGroup.Root(frame, {
    typeahead: false, ...props, items: sanitizeItems(props.items),
    onValueChange: props.onValueChange ? (value, details) => { if (!consumeHeldEnter(frame, details.key)) props.onValueChange?.(value, details); } : undefined,
  }, root => {
    registerEnterAction(frame, root.core.id, key => { root.api.select(root.api.current(), key); });
    RadioGroup.Content(root, rect, body);
  });
}

export function StraddleCheckboxGroup(frame: Frame, rect: Rect, props: CheckboxGroupProps, body?: Parameters<typeof CheckboxGroup.Content>[2]): void {
  CheckboxGroup.Root(frame, {
    typeahead: false, ...props, items: sanitizeItems(props.items),
    onSubmit: props.onSubmit ? (values, key) => { if (!consumeHeldEnter(frame, key)) props.onSubmit?.(values, key); } : undefined,
  }, root => {
    registerEnterAction(frame, root.core.id, key => {
      if (consumeHeldEnter(frame, key)) return;
      if (props.onSubmit) props.onSubmit(root.state.value.get(), key);
      else root.api.toggle(root.api.current(), key);
    });
    CheckboxGroup.Content(root, rect, body);
  });
}

export function StraddleSwitch(frame: Frame, rect: Rect, props: SwitchProps): void {
  Switch.Root(frame, { ...props, label: props.label !== undefined ? sanitizeOneLine(props.label) : undefined }, root => Switch.Content(root, rect));
}

export function createStraddleMarkdown(styles: Styles, theme?: Theme, options?: MarkdownOptions) {
  const md = createMarkdown(styles, theme ?? createStraddleTheme(), options);
  return {
    lines: (source: string, columns: number): Line[] => md.lines(sanitize(source), Math.max(1, columns)),
  };
}

// Markdown leaves plain text and list indents unstyled, which would punch the terminal's own background into a painted
// panel. Everything it lays out takes the panel's colors instead.
function markdownOn(styles: Styles, theme: Theme, panel: StyleInput) {
  const md = createStraddleMarkdown({
    ...styles, style: input => styles.style({ ...input, fg: input.fg ?? panel.fg, bg: panel.bg }),
  }, theme);
  let source: string | undefined;
  let columns = 0;
  let generation = -1;
  let lines: Line[] = [];
  return (nextSource: string, nextColumns: number): Line[] => {
    // A full style table starts over, and the ids in lines laid out before that name other styles.
    if (nextSource === source && nextColumns === columns && generation === styles.generation()) return lines;
    source = nextSource;
    columns = nextColumns;
    const base = styles.style(panel);
    lines = md.lines(source, columns).map(line => line.map(span => (span.style === 0 ? { ...span, style: base } : span)));
    generation = styles.generation();
    return lines;
  };
}

const MARKDOWN_COLUMNS = 88;
const markdownPanes = new WeakMap<Styles, Map<string, ReturnType<typeof markdownOn>>>();

export interface StraddleMarkdownOptions extends Omit<ScrollAreaProps, 'lines' | 'total' | 'id'> {
  readonly id: string;
  readonly source: string;
  readonly surface?: 'canvas' | 'card';
  readonly mono?: boolean;
}

// A markdown reading pane that scrolls, and takes focus only when there is more to scroll to. Returns the rows it needs.
export function StraddleMarkdown(frame: Frame, rect: Rect, options: StraddleMarkdownOptions): number {
  const { source, surface = 'canvas', mono: monoOpt, ...scrollProps } = options;
  const styles = createStraddleStyles(monoOpt ?? isMonoFrame(frame));
  const panel = surface === 'card' ? styles.panel : styles.base;
  let panes = markdownPanes.get(frame.styles);
  if (!panes) markdownPanes.set(frame.styles, panes = new Map());
  let layout = panes.get(options.id);
  if (!layout) panes.set(options.id, layout = markdownOn(frame.styles, frame.theme, panel));
  // The last column belongs to the scrollbar.
  const lines = layout(source, Math.max(1, Math.min(rect.columns - 1, MARKDOWN_COLUMNS)));
  if (rect.rows < 1) return lines.length;
  StraddleScrollArea(frame, rect, {
    style: panel, ...scrollProps, total: lines.length, focusable: lines.length > rect.rows,
    renderViewport: (view, offset) => drawStraddleMarkdown(frame, view, lines, offset),
  });
  return lines.length;
}

export function drawStraddleMarkdown(frame: Frame, rect: Rect, lines: readonly Line[], offset = 0): void {
  drawLines(frame, rect, lines, Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)));
}

export function drawStraddleMeter(frame: Frame, rect: Rect, value: number, options?: MeterOptions & { mono?: boolean }): void {
  const mono = options?.mono ?? isMonoFrame(frame);
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  drawMeter(frame, rect, clamped, {
    style: options?.style ?? (mono ? { bold: true } : { fg: PALETTE.wizard, bg: PALETTE.canvas }),
    track: options?.track ?? (mono ? { dim: true } : { fg: PALETTE.hairline, bg: PALETTE.canvas }),
  });
}

// Parameter order matches tui's drawMatches(frame, x, y, value, query, style?, clip?, match?) while sanitizing value.
export function drawStraddleMatches(
  frame: Frame,
  x: number,
  y: number,
  value: string,
  query: string,
  style?: StyleInput,
  clip?: Rect,
  match?: StyleInput,
): number {
  return drawMatches(frame, x, y, sanitizeOneLine(value), query, style, clip, match);
}
