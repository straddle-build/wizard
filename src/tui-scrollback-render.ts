import { extname } from 'node:path';
import {
  clear, colorDepthOf, createCells, createMarkdown, createRenderer, createStyles, rowText, widthOf, wrap, wrapTextRows, write,
  type Cells, type Color, type ColorDepth, type Frame, type Line, type StyleInput, type Styles,
} from 'tui';
import { canSplitDiff, parseUnifiedDiff, prepareDiffLayout, type DiffLayout, type DiffRow } from './tui-models.ts';
import { drawDiffView } from './tui-renderers.ts';
import type { ScrollbackDocument, ScrollbackSection, ScrollbackTarget } from './tui-scrollback.ts';
import { createStraddleStyles, createStraddleTheme, PALETTE, TONE_MARKS, type BadgeTone, type StraddleStyles } from './tui-theme.ts';
import { sanitize, sanitizeOneLine } from './tui.ts';

const MIN_COLUMNS = 40;
const MAX_COLUMNS = 140;
const PROSE_COLUMNS = 88;
const INDENT = 2;
const MARK_COLUMNS = 2;
const COLUMN_GAP = 2;
const MAX_LABEL_COLUMNS = 28;
const MIN_TABLE_CELL_COLUMNS = 12;

// ---------- Color ----------

// Scrollback prints on the terminal's own background, which may be white. Palette colors are only readable on palette
// surfaces, so text on these two takes the terminal's colors instead, and quiet text is dimmed.
const TERMINAL_SURFACES = new Set<Color | undefined>([PALETTE.canvas, PALETTE.well]);
const QUIET = new Set<Color | undefined>([PALETTE.muted, PALETTE.label, PALETTE.hairline]);

// The nearest of 16 colors to these is a grey or teal. Windows terminals set neither TERM nor COLORTERM, so they get 16.
const ANSI_STATES = new Map<Color | undefined, Color>([
  [PALETTE.success, 10], [PALETTE.string, 10], [PALETTE.warning, 11], [PALETTE.danger, 9], [PALETTE.diffDelFg, 9],
]);

function forTerminal({ fg, bg, link: _link, ...attributes }: StyleInput, depth: ColorDepth): StyleInput {
  if (TERMINAL_SURFACES.has(bg)) return QUIET.has(fg) ? { ...attributes, dim: true } : attributes;
  if (depth !== '16') return { ...attributes, fg, bg };
  return { ...attributes, fg: ANSI_STATES.get(fg) ?? fg, bg: ANSI_STATES.get(bg) ?? bg };
}

function scrollbackStyles(depth: ColorDepth): Styles {
  const styles = createStyles();
  return { ...styles, style: input => styles.style(forTerminal(input, depth)) };
}

// ---------- Text output ----------

const RESET = '\x1b[0m';

// tui doesn't export how it writes a style, so draw one cell and read the code back. Colors then reduce to 256 and 16
// exactly as they do full screen.
function sgrOf(styles: Styles, colors: ColorDepth): (style: number) => string {
  const renderer = createRenderer(styles, { colors });
  const probe = createCells(1, 1);
  const decoder = new TextDecoder();
  const known = new Map([[0, RESET]]);
  return style => {
    let code = known.get(style);
    if (code === undefined) {
      write(probe, 0, 0, 'x', style);
      renderer.invalidate();
      code = /(\x1b\[[\d;]*m)x/.exec(decoder.decode(renderer.render(probe)))![1]!;
      known.set(style, code);
    }
    return code;
  };
}

function trimEnd(line: Line): Line {
  const end = line.findLastIndex(span => span.text.trimEnd());
  return line.slice(0, end + 1).map((span, i) => (i === end ? { ...span, text: span.text.trimEnd() } : span));
}

function printLine(line: Line, sgr: (style: number) => string): string {
  let out = '';
  let active = RESET;
  for (const { text, style } of trimEnd(line)) {
    const code = sgr(style);
    if (code !== active) out += code;
    out += text;
    active = code;
  }
  return active === RESET ? out : out + RESET;
}

// ---------- Page ----------

type Layout = (source: string, columns: number) => Line[];

interface Page {
  readonly columns: number;
  readonly terminalColumns: number;
  readonly mono: boolean;
  readonly styles: Styles;
  readonly look: StraddleStyles;
  readonly markdown: Layout;
  readonly openTable: Layout;
  readonly print: (lines: readonly Line[]) => string;
}

function createPage({ env, columns }: ScrollbackTarget): Page {
  const depth = colorDepthOf(env);
  const mono = depth === 'none';
  const styles = scrollbackStyles(depth);
  const theme = createStraddleTheme({ mono });
  const sgr = sgrOf(styles, depth);
  const terminalColumns = Math.max(MIN_COLUMNS, columns);
  return {
    columns: Math.min(terminalColumns, MAX_COLUMNS),
    terminalColumns,
    mono,
    styles,
    look: createStraddleStyles(mono),
    markdown: createMarkdown(styles, theme).lines,
    openTable: createMarkdown(styles, theme, { tables: { border: 'open' } }).lines,
    print: lines => lines.map(line => `${printLine(line, sgr)}\n`).join(''),
  };
}

const lineWidth = (line: Line): number => line.reduce((sum, span) => sum + widthOf(span.text), 0);

// Puts `right` at column `width`, with `left` in the space before it.
function beside(left: readonly Line[], width: number, right: readonly Line[]): Line[] {
  return Array.from({ length: Math.max(left.length, right.length) }, (_, row) => {
    const start = left[row] ?? [];
    return [...start, { text: ' '.repeat(width - lineWidth(start)), style: 0 }, ...(right[row] ?? [])];
  });
}

function styledLines(page: Page, text: string, columns: number, style: StyleInput): Line[] {
  const id = page.styles.style(style);
  return wrap(sanitizeOneLine(text), columns).map(row => [{ text: row, style: id }]);
}

// Markdown source that shows `text` as it is, with only its `code` spans styled: `src/__init__.py` keeps its underscores.
function literal(text: string, inTable = false): string {
  return sanitizeOneLine(text).replace(/`[^`]+`|[!-/:-@[-`{-~]/g, match => {
    if (match.length === 1) return `\\${match}`;
    return inTable ? match.replaceAll('|', '\\|') : match;
  });
}

// ---------- Sections ----------

function markLine(page: Page, tone: BadgeTone): Line {
  const neutral = tone === 'paper' || tone === 'muted';
  const style = page.look.badge(tone, neutral ? PALETTE.canvas : 'default');
  return [{ text: TONE_MARKS[tone], style: page.styles.style(style) }];
}

type KeyValueRows = Extract<ScrollbackSection, { kind: 'key-values' }>['rows'];

function keyValueLines(page: Page, rows: KeyValueRows, columns: number): Line[] {
  const markColumns = rows.some(([, , tone]) => tone) ? MARK_COLUMNS : 0;
  const widest = Math.max(...rows.map(([label]) => widthOf(sanitizeOneLine(label))));
  const labelColumns = Math.min(widest, MAX_LABEL_COLUMNS, Math.floor(columns * 0.4));
  const valueColumn = markColumns + labelColumns + COLUMN_GAP;
  return rows.flatMap(([label, value, tone]) => {
    const mark = tone ? [markLine(page, tone)] : [];
    const name = styledLines(page, label, labelColumns, page.look.muted);
    return beside(beside(mark, markColumns, name), valueColumn, page.markdown(literal(value), columns - valueColumn));
  });
}

// A row too narrow for its columns becomes a block of header and value pairs.
function stackedRows(page: Page, headers: readonly string[], rows: readonly (readonly string[])[], columns: number): Line[] {
  return rows.flatMap((row, i) => {
    const block = keyValueLines(page, headers.map((header, column) => [header, row[column] ?? ''] as const), columns);
    return i ? [[], ...block] : block;
  });
}

const longestWord = (cells: readonly string[]) => Math.max(...cells.flatMap(cell => sanitizeOneLine(cell).split(' ')).map(word => widthOf(word)));

// Whether every column can hold its longest word, so no path, slug or word is cut in two.
function holdsWords(headers: readonly string[], rows: readonly (readonly string[])[], columns: number): boolean {
  const needed = headers.reduce((sum, header, i) => sum + longestWord([header, ...rows.map(row => row[i] ?? '')]) + 3, 0);
  return needed <= columns && columns >= headers.length * MIN_TABLE_CELL_COLUMNS;
}

function tableLines(page: Page, headers: readonly string[], rows: readonly (readonly string[])[], columns: number): Line[] {
  if (!rows.length) return [];
  if (!holdsWords(headers, rows, columns)) return stackedRows(page, headers, rows, columns);
  const sourceRow = (cells: readonly string[]) => `| ${cells.map(cell => literal(cell, true)).join(' | ')} |`;
  const table = (body: readonly (readonly string[])[]) =>
    page.openTable([sourceRow(headers), `|${' --- |'.repeat(headers.length)}`, ...body.map(sourceRow)].join('\n'), columns);
  const open = table(rows);
  // Once a cell wraps, a blank row between the others shows where each one ends.
  const wrapped = open.length > rows.length + 2;
  return wrapped ? table(rows.flatMap((row, i) => i ? [headers.map(() => ''), row] : [row])) : open;
}

function bulletLines(page: Page, items: readonly string[], tone: BadgeTone | undefined, columns: number): Line[] {
  const mark = tone ? markLine(page, tone) : [{ text: '•', style: page.styles.style(page.look.muted) }];
  return items.flatMap(item => beside([mark], MARK_COLUMNS, page.markdown(literal(item), columns - MARK_COLUMNS)));
}

// ---------- Diff ----------

function readLine(cells: Cells): Line {
  // One column wide, so each cell is a row that rowText can read.
  const single = { ...cells, columns: 1 };
  const line: Line = [];
  for (let at = 0; at < cells.columns; at++) {
    const text = rowText(single, at);
    const style = cells.styles[at]!;
    const last = line.at(-1);
    if (last?.style === style) last.text += text;
    else line.push({ text, style });
  }
  return line;
}

// Draws one row at a time, so a long diff needs no more cells than a short one.
function diffRowDrawer(page: Page, layout: DiffLayout): (row: number, ext: string) => Line {
  const rect = { x: 0, y: 0, columns: page.terminalColumns, rows: 1 };
  const cells = createCells(rect.columns, rect.rows);
  // All that drawDiffView reads of a frame. tui makes a whole one only inside an app.
  const frame = { cells, styles: page.styles, rect } as Frame;
  return (row, ext) => {
    clear(cells);
    drawDiffView(frame, rect, layout, ext, page.mono, true, row, page.terminalColumns);
    return readLine(cells);
  };
}

function fileHeader(layout: DiffLayout, row: number): string | undefined {
  if (layout.mode === 'split') {
    const split = layout.splitRows[row]!;
    return split.kind === 'file' ? split.header : undefined;
  }
  const unified = layout.unifiedRows[row]!;
  return unified.kind === 'file' ? unified.text : undefined;
}

// "a/pay.ts b/pay.ts" starts a file. These follow it.
const FILE_DETAIL = /^(?:Binary files |rename (?:from|to) |(?:old|new|new file|deleted file) mode )/;

// Scrollback can't pan. Account for drawDiffView's number and sign gutters, then wrap only code that
// doesn't even fit in unified mode. Each continuation keeps its source line number and counts toward maxLines.
function scrollbackDiffLayout(rows: DiffRow[], columns: number): DiffLayout {
  const unified = prepareDiffLayout(rows, columns, false, columns);
  const half = Math.floor((columns - 3) / 2) - unified.numberWidth - 3;
  const full = columns - unified.numberWidth * 2 - 4;
  let split = canSplitDiff(columns, columns);
  let wrapped: DiffRow[] | undefined;
  for (const [i, row] of rows.entries()) {
    if (row.kind === 'file' || row.kind === 'hunk') {
      wrapped?.push(row);
      continue;
    }
    const width = widthOf(row.text);
    if (width > half) split = false;
    if (width <= full) {
      wrapped?.push(row);
      continue;
    }
    wrapped ??= rows.slice(0, i);
    for (const { start, end } of wrapTextRows(row.text, full)) {
      // wrapTextRows keeps the breaking space past the edge. Don't let it displace the last code cell.
      wrapped.push({ ...row, text: row.text.slice(start, end).trimEnd() });
    }
  }
  if (wrapped) return { ...unified, unifiedRows: wrapped, totalRows: wrapped.length };
  return split ? prepareDiffLayout(rows, columns, true, columns) : unified;
}

function diffLines(page: Page, unifiedDiff: string, maxLines = Infinity): Line[] {
  const layout = scrollbackDiffLayout(parseUnifiedDiff(unifiedDiff).rows, page.terminalColumns);
  const drawRow = diffRowDrawer(page, layout);
  const shown = Math.min(layout.totalRows, maxLines);
  const out: Line[] = [];
  let ext = '';
  for (let row = 0; row < shown; row++) {
    const header = fileHeader(layout, row);
    if (header !== undefined && !FILE_DETAIL.test(header)) {
      ext = extname(header.replace(/"$/, ''));
      if (row) out.push([]);
    }
    out.push(drawRow(row, ext));
  }
  const hidden = layout.totalRows - shown;
  if (hidden) out.push(...styledLines(page, `… ${hidden} more diff ${hidden === 1 ? 'line' : 'lines'} not shown`, page.columns, page.look.muted));
  return out;
}

// ---------- Documents ----------

function markdownLines(page: Page, source: string, columns: number): Line[] {
  return page.markdown(sanitize(source), Math.min(columns, PROSE_COLUMNS));
}

function sectionLines(page: Page, section: ScrollbackSection, columns: number): Line[] {
  switch (section.kind) {
    case 'key-values': return keyValueLines(page, section.rows, columns);
    case 'table': return tableLines(page, section.headers, section.rows, columns);
    case 'markdown': return markdownLines(page, section.source, columns);
    case 'bullets': return bulletLines(page, section.items, section.tone, Math.min(columns, PROSE_COLUMNS));
    case 'diff': return diffLines(page, section.unifiedDiff, section.maxLines);
  }
}

function statusPill(page: Page, { tone, label }: NonNullable<ScrollbackDocument['status']>): Line {
  const style = page.mono ? page.look.focusPill : { fg: PALETTE.canvas, bg: page.look.badge(tone).fg };
  const words = sanitizeOneLine(label);
  return [{ text: ` ${words.charAt(0).toUpperCase()}${words.slice(1)} `, style: page.styles.style(style) }];
}

function titleLines(page: Page, { title, subtitle = '', status }: ScrollbackDocument): Line[] {
  const heading = styledLines(page, title, page.columns, page.look.heading);
  const note = styledLines(page, subtitle, Math.min(page.columns, PROSE_COLUMNS), page.look.muted);
  if (!status) return [...heading, ...note];
  const pill = statusPill(page, status);
  const titleColumn = lineWidth(pill) + 1;
  const fits = heading.length === 1 && titleColumn + lineWidth(heading[0]!) <= page.columns;
  return [...(fits ? beside([pill], titleColumn, heading) : [pill, ...heading]), ...note];
}

export function drawReport(doc: ScrollbackDocument, target: ScrollbackTarget): string {
  const page = createPage(target);
  const blocks = [titleLines(page, doc)];
  for (const section of doc.sections) {
    // A diff needs the whole width: it goes side by side at 140 columns.
    const indent = section.kind === 'diff' ? 0 : INDENT;
    const body = sectionLines(page, section, page.columns - indent);
    if (!body.length) continue;
    const heading = styledLines(page, section.heading ?? '', page.columns, page.look.heading);
    blocks.push([[]], heading, beside([], indent, body));
  }
  return page.print(blocks.flat());
}

export function drawMarkdown(source: string, target: ScrollbackTarget): string {
  const page = createPage(target);
  return page.print(markdownLines(page, source, page.columns));
}

export function drawDiff(unifiedDiff: string, target: ScrollbackTarget, maxLines?: number): string {
  const page = createPage(target);
  return page.print(diffLines(page, unifiedDiff, maxLines));
}
