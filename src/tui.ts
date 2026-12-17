// Terminal screens in the Straddle CLI's human-mode look (straddle-cli internal/cli/detail_card_render.go): hand-drawn
// boxes, bold labels and headers. Color goes on after the plain width is measured, so a box is the same width with or
// without it. Only a TTY gets these; a pipe gets the plain lines.
import stripAnsi from 'strip-ansi';

export interface Look { width: number; color: boolean }

// The CLI defines no brand color, so the Kit accent is cyan.
const SGR = { bold: '1', dim: '2', accent: '36', heading: '1;36', green: '32', yellow: '33', red: '31' } as const;
export type Style = keyof typeof SGR;

export const paint = (look: Look, style: Style, s: string): string => {
  if (!look.color || !s) return s;
  const open = `\x1b[${SGR[style]}m`;
  const inner = s.replace(/\x1b\[0m(?=.)/gs, `\x1b[0m${open}`);
  return `${open}${inner}${inner.endsWith('\x1b[0m') ? '' : '\x1b[0m'}`;
};

// Text from a repo file, safe to draw: line endings normalized, tabs as spaces, and escape sequences and every other
// control character dropped, so a report can't retitle the terminal, write the clipboard or move the cursor.
export function sanitize(text: string): string {
  return stripAnsi(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ')).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

export function sanitizeOneLine(value: string): string {
  return sanitize(value).replace(/\n+/g, ' ');
}

// Width is measured per grapheme cluster, so a ZWJ family, a skin-toned emoji or a flag is one glyph. A cluster takes
// two cells when it's an emoji shown as emoji (Unicode's Emoji_Presentation, an Extended_Pictographic character
// followed by U+FE0F, or a regional-indicator flag) or an East Asian Wide/Fullwidth character (the CJK, Hangul, kana
// and fullwidth blocks, which JavaScript has no property for); none when it's only marks or format characters.
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\p{Regional_Indicator}/u;
const EAST_ASIAN_WIDE = /^[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18cff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const graphemeCells = (g: string): number => /^[\p{Mn}\p{Me}\p{Cf}]+$/u.test(g) ? 0 : EMOJI.test(g) || EAST_ASIAN_WIDE.test(g) ? 2 : 1;

// Printable ASCII is one cell a character, with no clusters to find: the common case, measured without segmenting.
const ASCII = /^[ -~]*$/;

// The visible width of s in terminal cells, ignoring SGR codes.
export function cells(s: string): number {
  const plain = stripAnsi(s);
  if (ASCII.test(plain)) return plain.length;
  let n = 0;
  for (const { segment } of GRAPHEMES.segment(plain)) n += graphemeCells(segment);
  return n;
}

const pad = (s: string, w: number): string => s + ' '.repeat(Math.max(0, w - cells(s)));

// The largest of values and `least`. A loop, because spreading a long report's per-row widths into Math.max passes
// more arguments than V8 allows.
function maxOf(values: Iterable<number>, least: number): number {
  let max = least;
  for (const v of values) if (v > max) max = v;
  return max;
}

// Keep a wide first glyph intact for callers that can reflow the layout. Only a glyph wider than
// the entire terminal needs a one-cell replacement.
function cut(s: string, w: number, screenWidth: number): [string, string] {
  if (ASCII.test(s)) return [s.slice(0, Math.max(1, w)), s.slice(Math.max(1, w))];
  let used = 0;
  let i = 0;
  for (const { segment } of GRAPHEMES.segment(s)) {
    const c = graphemeCells(segment);
    if (i && used + c > w) break;
    if (c > screenWidth) return ['�', s.slice(segment.length)];
    used += c;
    i += segment.length;
  }
  return [s.slice(0, i), s.slice(i)];
}

// Breaks a plain word wider than w into pieces, after the last punctuation in each piece when that keeps at least
// half of it (paths, IDs and keys split at / - _ . : =), else at w.
function breakWord(word: string, w: number, screenWidth: number): string[] {
  const pieces: string[] = [];
  while (cells(word) > w) {
    let [head, rest] = cut(word, w, screenWidth);
    const at = /^.*[/\-_.,:;=&?]/s.exec(head)?.[0].length ?? 0;
    if (at >= head.length / 2) [head, rest] = [head.slice(0, at), head.slice(at) + rest];
    pieces.push(head);
    word = rest;
  }
  if (word) pieces.push(word);
  return pieces;
}

interface Word { s: string; w: number }

// Inline Markdown as styled words: **bold**, `code`, [text](url). Each word carries its own style, so a line can break
// between any two words. Without color, code keeps its backticks so it still reads as code.
function words(text: string, look: Look): Word[] {
  text = text.replace(/\s/g, ' ');
  const out: Word[] = [];
  let cur: Word = { s: '', w: 0 };
  const push = (piece: string, style?: Style) => piece.split(/( +)/).forEach((part, i) => {
    if (i % 2) {
      if (cur.w) out.push(cur);
      cur = { s: '', w: 0 };
    } else if (part) {
      cur.s += style ? paint(look, style, part) : part;
      cur.w += cells(part);
    }
  });
  let last = 0;
  for (const m of text.matchAll(/\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g)) {
    push(text.slice(last, m.index));
    if (m[1] !== undefined) push(m[1], 'bold');
    else if (m[2] !== undefined) push(look.color ? m[2] : `\`${m[2]}\``, 'accent');
    else {
      push(m[3]!);
      if (/^https?:/.test(m[4]!)) push(` (${m[4]})`, 'dim');
    }
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  if (cur.w) out.push(cur);
  return out;
}

// Word-wraps to lines no wider than w cells, hard-breaking (and unstyling) a word longer than w. Always at least one line.
export function wrap(text: string, w: number, look: Look): string[] {
  w = Math.max(1, w);
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (let { s, w: ww } of words(text, look)) {
    if (ww > w) {
      const pieces = breakWord(stripAnsi(s), w, look.width);
      if (used) lines.push(line);
      for (const piece of pieces.slice(0, -1)) lines.push(piece);
      [line, used, s, ww] = ['', 0, pieces.at(-1)!, cells(pieces.at(-1)!)];
    }
    if (used && used + 1 + ww > w) {
      lines.push(line);
      [line, used] = ['', 0];
    }
    line += (used ? ' ' : '') + s;
    used += (used ? 1 : 0) + ww;
  }
  lines.push(line);
  return lines;
}

// A titled card, "┌─ Title ───┐" (a plain top rule without a title): [label, value] rows with a bold label column, both
// wrapped, and a bare string as a full-width paragraph, '' a blank line. The label column takes at most 28 cells and
// 40% of the body, so the value column always has room.
export function card(look: Look, title: string, rows: readonly (string | readonly [string, string])[]): string {
  const outer = Math.max(1, look.width);
  const plain = { ...look, color: false };
  if (outer < 7) {
    const lines: string[] = [];
    if (title) for (const l of wrap(title, outer, plain)) lines.push(paint(look, 'bold', l));
    for (const r of rows) {
      if (typeof r === 'string') for (const l of wrap(r, outer, look)) lines.push(l);
      else {
        if (r[0]) for (const l of wrap(r[0], outer, plain)) lines.push(paint(look, 'bold', l));
        for (const l of wrap(r[1], outer, look)) lines.push(l);
      }
    }
    return lines.join('\n');
  }
  const body = outer - 4;
  const labelW = Math.min(28, Math.floor(body * 0.4), maxOf(rows.map((r) => typeof r === 'string' ? 0 : cells(r[0])), 0));
  const valueW = body - labelW - 2;
  const t = cut(title, outer - 5, outer)[0];
  const lines = [t ? `┌─ ${paint(look, 'bold', t)} ${'─'.repeat(outer - 5 - cells(t))}┐` : `┌${'─'.repeat(outer - 2)}┐`];
  for (const r of rows) {
    if (typeof r === 'string') {
      for (const l of wrap(r, body, look)) lines.push(`│ ${pad(l, body)} │`);
      continue;
    }
    const labels = labelW >= 1 ? wrap(r[0], labelW, plain) : [];
    const values = valueW >= 1 ? wrap(r[1], valueW, look) : [];
    const fitsColumns = valueW >= 1 && (!r[0] || labelW >= 1)
      && labels.every((l) => cells(l) <= labelW)
      && values.every((l) => cells(l) <= valueW);
    if (!fitsColumns) {
      if (r[0]) for (const l of wrap(r[0], body, plain)) lines.push(`│ ${paint(look, 'bold', pad(l, body))} │`);
      for (const l of wrap(r[1], body, look)) lines.push(`│ ${pad(l, body)} │`);
      continue;
    }
    for (let k = 0; k < Math.max(labels.length, values.length); k++) {
      lines.push(`│ ${paint(look, 'bold', pad(labels[k] ?? '', labelW))}  ${pad(values[k] ?? '', valueW)} │`);
    }
  }
  lines.push(`└${'─'.repeat(outer - 2)}┘`);
  return lines.join('\n');
}

// A boxed table no wider than look.width: bold header, each cell wrapped in its column, a rule between rows when any
// wraps. When the natural layout is too wide, a column gives up a cell at a time: first the one with the most room
// above its longest word, so text breaks between words; then one with room above its longest cell word, so only a
// header word splits, not an ID or file:line; then the widest. No column goes below its widest single glyph or 4 cells
// (its natural width when narrower), as the CLI's layoutColumns floors at 4. When even that is too wide, each row
// becomes its own card of column: value lines.
export function table(look: Look, headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const longestWord = (texts: readonly string[]) => maxOf(texts.flatMap((s) => words(s, look).map((w) => w.w)), 1);
  const widestGlyph = (texts: readonly string[]) => maxOf(texts.map((s) => {
    const plain = stripAnsi(s);
    return ASCII.test(plain) ? 1 : maxOf([...GRAPHEMES.segment(plain)].map((g) => graphemeCells(g.segment)), 0);
  }), 1);
  const column = (i: number) => [headers[i]!, ...rows.map((r) => r[i] ?? '')];
  const colW = headers.map((_, i) => maxOf(column(i).map((s) => cells(wrap(s, Infinity, look)[0]!)), 1));
  const hard = colW.map((w, i) => Math.max(widestGlyph(column(i)), Math.min(4, w)));
  const floors = [
    colW.map((_, i) => Math.max(hard[i]!, longestWord(column(i)))),
    colW.map((_, i) => Math.max(hard[i]!, longestWord(column(i).slice(1)))),
    hard,
  ];
  let total = colW.reduce((a, b) => a + b, 0) + 3 * colW.length + 1;
  shrink: while (total > look.width) {
    for (const [tier, floor] of floors.entries()) {
      // The last tier shrinks the widest column that's still above its floor; the others the one with the most room.
      const room = colW.map((w, i) => w - floor[i]!);
      const i = tier < floors.length - 1 ? room.indexOf(Math.max(...room))
        : colW.reduce((best, w, k) => room[k]! > 0 && (best < 0 || w > colW[best]!) ? k : best, -1);
      if (i >= 0 && room[i]! > 0) {
        colW[i]!--;
        total--;
        continue shrink;
      }
    }
    break;
  }
  if (total > look.width) {
    if (!rows.length) return card(look, '', [headers.join(' · ')]);
    return rows.map((r) => card(look, '', headers.map((h, i) => [h, r[i] ?? ''] as const))).join('\n');
  }
  const rule = (l: string, m: string, r: string) => l + colW.map((w) => '─'.repeat(w + 2)).join(m) + r;
  const block = (row: readonly string[], style?: Style) => {
    const wrapped = colW.map((w, i) => wrap(row[i] ?? '', w, look));
    const height = Math.max(...wrapped.map((c) => c.length));
    return Array.from({ length: height }, (_, k) => `│ ${wrapped.map((c, i) => {
      const s = pad(c[k] ?? '', colW[i]!);
      return style ? paint(look, style, s) : s;
    }).join(' │ ')} │`);
  };
  const body = rows.map((r) => block(r));
  const sep = body.some((b) => b.length > 1) ? [rule('├', '┼', '┤')] : [];
  return [
    rule('┌', '┬', '┐'), ...block(headers, 'bold'), ...rows.length ? [rule('├', '┼', '┤')] : [],
    ...body.flatMap((b, i) => i ? [...sep, ...b] : b), rule('└', '┴', '┘'),
  ].join('\n');
}

// One pipe-table line as its cells, or null for the `| --- |` line under the header.
export function tableCells(line: string): string[] | null {
  if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) return null;
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

// The Markdown the skills' report files use: headings, pipe tables, bullet, numbered and checkbox lists, fenced code,
// paragraphs, and inline bold, code and links. HTML comments are dropped, and the text is sanitized first.
export function markdown(look: Look, text: string): string {
  const lines = sanitize(text).replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const out: string[] = [];
  const blank = () => { if (out.length && out.at(-1) !== '') out.push(''); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if (/^\s*\|/.test(line)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]!); i++) {
        const cells = tableCells(lines[i]!);
        if (cells) rows.push(cells);
      }
      i--;
      if (rows.length) out.push(table(look, rows[0]!, rows.slice(1)));
    } else if (line.trimStart().startsWith('```')) {
      // Code keeps its spacing and is hard-wrapped at the width, never cut; a continuation keeps the block's indent.
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith('```'); i++) {
        let rest = `  ${lines[i]}`;
        do {
          const [head, tail] = cut(rest, look.width, look.width);
          out.push(paint(look, 'dim', head));
          rest = tail && look.width > 4 ? `  ${tail}` : tail;
        } while (rest);
      }
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      blank();
      // The heading's own style replaces inline code's, so in color its backticks go.
      const title = look.color ? m[2]!.replace(/`([^`]+)`/g, '$1') : m[2]!;
      for (const l of wrap(title, look.width, { ...look, color: false })) out.push(paint(look, m[1]!.length === 1 ? 'heading' : 'bold', l));
    } else if ((m = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/.exec(line))) {
      // A checkbox item shows its box in place of the bullet.
      const marker = m[3] ? (m[3].trim() === '[ ]' ? '☐ ' : '☑ ') : /\d/.test(m[2]!) ? `${m[2]} ` : '• ';
      const width = Math.max(1, look.width);
      if (marker.length + 2 > width) {
        for (const l of wrap(marker.trimEnd(), width, { ...look, color: false })) out.push(paint(look, 'accent', l));
        for (const l of wrap(m[4]!, width, look)) out.push(l);
      } else {
        const indent = Math.min(m[1]!.length, 8, Math.max(0, width - marker.length - 2));
        const hang = indent + marker.length;
        wrap(m[4]!, width - hang, look).forEach((l, k) => out.push(k ? ' '.repeat(hang) + l : ' '.repeat(indent) + paint(look, 'accent', marker.trimEnd()) + ' ' + l));
      }
    } else if (!line.trim()) {
      blank();
    } else {
      for (const l of wrap(line.trim(), look.width, look)) out.push(l);
    }
  }
  while (out.at(-1) === '') out.pop();
  return out.join('\n');
}

// ---------- Start splash ----------

const FIGURE = [
  '          *         ',
  '    ✦    /\\    \\ | /',
  '        /  \\  -- ✦ --',
  '       / ✦  \\  / | \\',
  '      /  .   \\   |  ',
  '     /________\\  |  ',
  '      ( o  o )   |  ',
  '      (  __  )   |  ',
  '       \\~~~~/ ___/  ',
  '      /\\~~~~/\\   |  ',
  '     /  \\~~/  \\  |  ',
  '    /____\\/____\\ |  ',
];

const GLYPHS: Record<string, readonly [string, string, string]> = {
  S: ['▄▀▀▀', '▀▀▀▄', '▄▄▄▀'], T: ['▀█▀', ' █ ', ' █ '], R: ['█▀▀▄', '█▄▄▀', '█ ▀▄'], A: ['▄▀▀▄', '█▄▄█', '█  █'],
  D: ['█▀▀▄', '█  █', '█▄▄▀'], L: ['█   ', '█   ', '█▄▄▄'], E: ['█▀▀▀', '█▀▀ ', '█▄▄▄'], W: ['█   █', '█ █ █', '▀▄▀▄▀'],
  I: ['▀█▀', ' █ ', '▄█▄'], Z: ['▀▀▀█', ' ▄▀ ', '█▄▄▄'],
};
const wordmark = (look: Look, word: string) => [0, 1, 2].map((row) => paint(look, 'heading', [...word].map((ch) => GLYPHS[ch]![row]).join('  ').trimEnd()));

// Under 80 columns the splash uses just its name and star.
export function splash(look: Look): string[] {
  if (look.width < 80) return wrap('✦ Straddle Wizard', look.width, look)
    .map((line) => line.replace(/✦|[^\s✦].*/g, (run) => paint(look, run === '✦' ? 'yellow' : 'heading', run)));
  const right = ['', '', ...wordmark(look, 'STRADDLE'), '', ...wordmark(look, 'WIZARD'), '', paint(look, 'dim', 'Straddle, set up by your coding agent')];
  return FIGURE.map((f, i) => (f.padEnd(21).replace(/[✦*.]+|[^\s✦*.]+/g, (run) => paint(look, /[✦*.]/.test(run) ? 'yellow' : 'accent', run)) + '  ' + (right[i] ?? '')).trimEnd());
}
