import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import stripAnsi from 'strip-ansi';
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

const terminalTests = new WeakSet<TestContext>();

// A full terminal for runs that open native screens. `play` waits for each cue in what was drawn since the last one, then
// types. `modes` records raw mode and the alternate screen as they change, with the time.
export function fullTerminal(t: TestContext) {
  const modes: { readonly at: number; readonly raw: boolean; readonly altScreen: boolean }[] = [];
  let altScreen = false;
  let unread = '';
  let written = '';
  const note = () => { modes.push({ at: Date.now(), raw: input.isRaw, altScreen }); };
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; note(); },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 });
  output.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    written += text;
    unread += stripAnsi(text);
    for (const [, on] of text.matchAll(/\x1b\[\?1049([hl])/g)) { altScreen = on === 'h'; note(); }
  });
  if (!terminalTests.has(t)) {
    terminalTests.add(t);
    const env = process.env;
    process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: '1' };
    t.after(() => { process.env = env; });
  }
  return {
    input, output, modes,
    written: () => stripAnsi(written),
    async play(cues: readonly (readonly [RegExp, string])[]) {
      for (const [cue, keys] of cues) {
        const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20_000)]);
        while (!cue.test(unread)) {
          try {
            await once(output, 'data', { signal });
          } catch (error) {
            throw new Error(`Waiting for ${cue}, got:\n${unread}`, { cause: error });
          }
        }
        unread = '';
        // Wizard drops keys that arrive while a screen opens, and takes an Enter only as a read of its own.
        for (const key of keys.split(/(?=\r)/)) {
          await sleep(20);
          input.write(key);
        }
      }
    },
  };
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
