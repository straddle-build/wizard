import { resolveDisplayMode, TUI_MIN_COLUMNS, TUI_MIN_ROWS, type DisplayStreamOutput } from './tui-app.ts';
import type { BadgeTone } from './tui-theme.ts';

// Styled reports for one-shot commands. They print into scrollback, so they can be scrolled, selected and copied like
// any other output. Safe on Node 22: 'tui' loads only once a report is going to be drawn.

export interface ScrollbackOptions {
  readonly output?: DisplayStreamOutput;
  readonly env?: NodeJS.ProcessEnv;
  readonly plain?: boolean;
  readonly columns?: number;
  readonly hasTui?: boolean;
  readonly nodeMajor?: number;
}

// Text is literal, except that `backticks` mark code. Only a 'markdown' source is read as Markdown.
export type ScrollbackSection =
  | { readonly kind: 'key-values'; readonly heading?: string; readonly rows: readonly (readonly [string, string, BadgeTone?])[] }
  | { readonly kind: 'table'; readonly heading?: string; readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: 'markdown'; readonly heading?: string; readonly source: string }
  | { readonly kind: 'bullets'; readonly heading?: string; readonly items: readonly string[]; readonly tone?: BadgeTone }
  | { readonly kind: 'diff'; readonly heading?: string; readonly unifiedDiff: string; readonly maxLines?: number };

export interface ScrollbackDocument {
  readonly title: string;
  readonly subtitle?: string;
  readonly status?: { readonly tone: BadgeTone; readonly label: string };
  readonly sections: readonly ScrollbackSection[];
}

export interface ScrollbackTarget {
  readonly env: NodeJS.ProcessEnv;
  readonly columns: number;
}

// A report reads no keys, so a piped stdin doesn't matter to it.
const NO_KEYS_NEEDED = { isTTY: true, setRawMode: () => undefined };
const DEFAULT_COLUMNS = 100;

export function shouldUseTuiScrollback(opts: ScrollbackOptions = {}): boolean {
  if (opts.columns && opts.columns < TUI_MIN_COLUMNS) return false;
  const { isTTY, columns, rows } = opts.output ?? process.stdout;
  return resolveDisplayMode({
    ...opts, input: NO_KEYS_NEEDED,
    output: { isTTY, columns: columns || DEFAULT_COLUMNS, rows: rows || TUI_MIN_ROWS },
  }) === 'tui';
}

type Renderer = typeof import('./tui-scrollback-render.ts');

async function renderWith(
  opts: ScrollbackOptions, render: (renderer: Renderer, target: ScrollbackTarget) => string,
): Promise<string | null> {
  if (!shouldUseTuiScrollback(opts)) return null;
  const renderer = await import('./tui-scrollback-render.ts').catch(() => null);
  if (!renderer) return null;
  const output = opts.output ?? process.stdout;
  // A terminal that doesn't know its size reports 0 columns.
  return render(renderer, { env: opts.env ?? process.env, columns: opts.columns || output.columns || DEFAULT_COLUMNS });
}

// Each resolves to text ready to write, ending in one newline ('' when there is nothing to show), or to null when the
// caller should print its plain output instead.
export function renderScrollbackReport(doc: ScrollbackDocument, opts: ScrollbackOptions = {}): Promise<string | null> {
  return renderWith(opts, (renderer, target) => renderer.drawReport(doc, target));
}

export function renderScrollbackMarkdown(source: string, opts: ScrollbackOptions = {}): Promise<string | null> {
  return renderWith(opts, (renderer, target) => renderer.drawMarkdown(source, target));
}

export function renderScrollbackDiff(
  unifiedDiff: string, opts: ScrollbackOptions & { readonly maxLines?: number } = {},
): Promise<string | null> {
  return renderWith(opts, (renderer, target) => renderer.drawDiff(unifiedDiff, target, opts.maxLines));
}
