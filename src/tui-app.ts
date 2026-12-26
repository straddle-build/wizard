import type { Key } from 'tui';

export type DisplayMode = 'tui' | 'numbered' | 'lines';

export const TUI_MIN_COLUMNS = 40;
export const TUI_MIN_ROWS = 12;
export const TUI_MIN_NODE_MAJOR = 24;

export interface DisplayStreamInput {
  readonly isTTY?: boolean;
  readonly setRawMode?: (raw: boolean) => unknown;
}

export interface DisplayStreamOutput {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
}

export interface DisplayModeInput {
  readonly input?: DisplayStreamInput;
  readonly output?: DisplayStreamOutput;
  readonly plain?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly nodeMajor?: number;
  readonly hasTui?: boolean;
  readonly allowUnknownSize?: boolean;
}

export function isCIEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['', 'false', '0'].includes(env.CI ?? '');
}

export function hasTuiPackage(): boolean {
  try {
    import.meta.resolve('tui');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return false;
    throw error;
  }
}

export function resolveDisplayMode(options: DisplayModeInput = {}): DisplayMode {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const env = options.env ?? process.env;
  const nodeMajor = options.nodeMajor ?? Number.parseInt(process.versions.node, 10);

  if (options.plain || !input.isTTY || !output.isTTY || !input.setRawMode || isCIEnv(env) || env.TERM === 'dumb') {
    return 'lines';
  }
  // Inline output can use a default for an unreported dimension, but never for a known small viewport.
  const columns = output.columns || (options.allowUnknownSize ? TUI_MIN_COLUMNS : 0);
  const rows = output.rows || (options.allowUnknownSize ? TUI_MIN_ROWS : 0);
  if (columns < TUI_MIN_COLUMNS || rows < TUI_MIN_ROWS || nodeMajor < TUI_MIN_NODE_MAJOR) {
    return 'numbered';
  }
  const available = options.hasTui ?? hasTuiPackage();
  return available ? 'tui' : 'numbered';
}

export function isEnter(key: Key | null) {
  return key?.event === 'press' && (key.name === 'enter' || key.newline === 'cr') &&
    !key.ctrl && !key.alt && !key.shift;
}

// Ghostty reports a held Return as repeated presses even with both locks off.
export function heldReturnBase(key?: Key) {
  if (key?.newline === 'cr' || (key?.name === 'enter' &&
    (process.env.TERM === 'xterm-ghostty' || process.env.TERM_PROGRAM === 'ghostty'))) return key.base;
}
