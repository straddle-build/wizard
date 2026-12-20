import assert from 'node:assert/strict';
import type { AppOptions, Frame, Key, TestCell } from 'tui';
import { hasTuiPackage, TUI_MIN_NODE_MAJOR } from '../src/tui-app.ts';
import { createStraddleTheme, type StraddleThemeOptions } from '../src/tui-theme.ts';

export const VIEWPORTS = {
  tiny: { columns: 40, rows: 12 },
  compact: { columns: 60, rows: 18 },
  standard: { columns: 80, rows: 24 },
  inspector: { columns: 96, rows: 30 },
  medium: { columns: 120, rows: 34 },
  splitDiff: { columns: 140, rows: 40 },
  wide: { columns: 160, rows: 46 },
} as const;

export type ViewportName = keyof typeof VIEWPORTS;
export interface ViewportSize {
  readonly columns: number;
  readonly rows: number;
}

export function canRunTuiTests(): boolean {
  return Number.parseInt(process.versions.node, 10) >= TUI_MIN_NODE_MAJOR && hasTuiPackage();
}

export function tuiTestOptions(timeout = 3000): { skip: boolean; timeout: number } {
  return { skip: !canRunTuiTests(), timeout };
}

export interface FrameHarnessOptions {
  readonly view: (frame: Frame) => void;
  readonly keys?: (key: Key, frame: Frame) => boolean;
  readonly columns?: number;
  readonly rows?: number;
  readonly mono?: boolean;
  readonly heldKeys?: boolean;
  readonly mouse?: AppOptions['mouse'];
  readonly theme?: AppOptions['theme'];
  readonly background?: string;
}

export interface FrameHarness {
  readonly frame: Frame;
  readonly columns: () => number;
  readonly rows: () => number;
  readonly screen: () => string[];
  readonly text: () => string;
  readonly line: (y: number) => string;
  readonly cell: (x: number, y: number) => TestCell;
  readonly rowCells: (y: number) => TestCell[];
  readonly find: (needle: string) => { x: number; y: number } | null;
  readonly contains: (needle: string) => boolean;
  readonly assertContains: (needle: string, message?: string) => void;
  readonly assertAbsent: (needle: string, message?: string) => void;
  readonly assertDimensions: (columns: number, rows: number) => void;
  readonly assertMonoClean: () => void;
  readonly assertCell: (x: number, y: number, expected: Partial<TestCell>) => void;
  readonly press: (shortcut: string) => void;
  readonly type: (value: string) => void;
  readonly paste: (value: string) => void;
  readonly input: (raw: string) => void;
  readonly click: (x: number, y: number) => void;
  readonly wheel: (x: number, y: number, direction: 'up' | 'down') => void;
  readonly focus: (id: string) => boolean;
  readonly focused: () => string;
  readonly advance: (ms: number) => void;
  readonly redraw: () => void;
  readonly settle: () => void;
  readonly resize: (columns: number, rows: number) => void;
  readonly resizeSweep: (sizes: readonly ViewportSize[], check: (size: ViewportSize, harness: FrameHarness) => void) => void;
}

export async function createFrameHarness(options: FrameHarnessOptions): Promise<FrameHarness> {
  const { createTestApp } = await import('tui');
  const mono = Boolean(options.mono);
  const themeOpts: StraddleThemeOptions = { mono };
  let currentCols = options.columns ?? VIEWPORTS.standard.columns;
  let currentRows = options.rows ?? VIEWPORTS.standard.rows;

  const app = createTestApp({
    view: options.view,
    keys: options.keys,
    columns: currentCols,
    rows: currentRows,
    heldKeys: options.heldKeys ?? true,
    mouse: options.mouse ?? { motion: false },
    colors: mono ? 'none' : 'truecolor',
    theme: options.theme ?? createStraddleTheme(themeOpts),
    background: options.background,
  });

  const harness: FrameHarness = {
    frame: app.frame,
    columns: () => currentCols,
    rows: () => currentRows,
    screen: () => app.screen(),
    text: () => app.screen().join('\n'),
    line: (y: number) => app.screen()[y] ?? '',
    cell: (x: number, y: number) => app.cell(x, y),
    rowCells(y: number) {
      const cells: TestCell[] = [];
      for (let x = 0; x < currentCols; x++) cells.push(app.cell(x, y));
      return cells;
    },
    find: (needle: string) => app.find(needle),
    contains: (needle: string) => app.screen().join('\n').includes(needle),
    assertContains(needle: string, message?: string) {
      const body = app.screen().join('\n');
      assert.ok(body.includes(needle), message ?? `Expected frame to contain ${JSON.stringify(needle)}, got:\n${body}`);
    },
    assertAbsent(needle: string, message?: string) {
      const body = app.screen().join('\n');
      assert.ok(!body.includes(needle), message ?? `Expected frame NOT to contain ${JSON.stringify(needle)}, got:\n${body}`);
    },
    assertDimensions(columns: number, rows: number) {
      const lines = app.screen();
      assert.equal(lines.length, rows, `Expected ${rows} screen rows, got ${lines.length}`);
      assert.equal(app.frame.rect.columns, columns, `Expected ${columns} columns, got ${app.frame.rect.columns}`);
      assert.equal(app.frame.rect.rows, rows, `Expected ${rows} rows, got ${app.frame.rect.rows}`);
    },
    assertMonoClean() {
      for (let y = 0; y < currentRows; y++) {
        for (let x = 0; x < currentCols; x++) {
          const c = app.cell(x, y);
          assert.equal(c.fg, 'default', `Expected mono cell (${x},${y}) fg to be 'default', got ${String(c.fg)}`);
          assert.equal(c.bg, 'default', `Expected mono cell (${x},${y}) bg to be 'default', got ${String(c.bg)}`);
        }
      }
    },
    assertCell(x: number, y: number, expected: Partial<TestCell>) {
      const actual = app.cell(x, y);
      for (const [k, v] of Object.entries(expected) as [keyof TestCell, TestCell[keyof TestCell]][]) {
        assert.equal(actual[k], v, `Cell (${x},${y}).${String(k)}: expected ${JSON.stringify(v)}, got ${JSON.stringify(actual[k])}`);
      }
    },
    press: (shortcut: string) => app.press(shortcut),
    type: (value: string) => app.type(value),
    paste: (value: string) => app.input(`\x1b[200~${value}\x1b[201~`),
    input: (raw: string) => app.input(raw),
    click: (x: number, y: number) => app.click(x, y),
    wheel: (x: number, y: number, direction: 'up' | 'down') => app.wheel(x, y, direction),
    focus: (id: string) => app.focus(id),
    focused: () => app.focused(),
    advance: (ms: number) => app.advance(ms),
    redraw() {
      app.frame.redraw();
      app.settle();
    },
    settle: () => app.settle(),
    resize(columns: number, rows: number) {
      currentCols = columns;
      currentRows = rows;
      app.resize(columns, rows);
    },
    resizeSweep(sizes, check) {
      for (const size of sizes) {
        harness.resize(size.columns, size.rows);
        harness.assertDimensions(size.columns, size.rows);
        check(size, harness);
      }
    },
  };

  return harness;
}
