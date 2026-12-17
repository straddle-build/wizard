import { outsideFence } from './events.ts';

// The first `Label: value` line, plain or as a list item, as the skills write their status headers.
export function header(textContent: string, label: string): string | undefined {
  return new RegExp(`^[ \\t]*(?:- )?${label}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(textContent)?.[1];
}

const TABLE_SEPARATOR_CELL = /^:?-{1,}:?$/;

// The first section whose heading starts with `heading`, at any level from `##`, ending at the next heading
// of the same or a higher level outside fenced code blocks.
export function section(textContent: string, heading: string): string[] {
  const lines = textContent.split(/\r?\n/);
  const name = heading.toLowerCase();
  const outside = outsideFence();
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!outside(line)) continue;
    const match = /^(#{2,6}) +(.*)$/.exec(line.trim());
    if (match && match[2]!.toLowerCase().startsWith(name)) {
      start = i;
      level = match[1]!.length;
      break;
    }
  }
  if (start < 0) return [];
  const closes = new RegExp(`^#{1,${level}} `);
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (outside(line) && closes.test(line.trim())) break;
    body.push(line);
  }
  return body;
}

// Splits one Markdown pipe-table row without breaking on pipes inside inline backtick code spans or escaped `\|`.
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (s[i + ticks] === '`') ticks++;
      let close = -1;
      for (let j = i + ticks; j < s.length;) {
        if (s[j] === '`') {
          let run = 1;
          while (s[j + run] === '`') run++;
          if (run === ticks) { close = j; break; }
          j += run;
        } else {
          j++;
        }
      }
      if (close >= 0) {
        current += s.slice(i, close + ticks);
        i = close + ticks - 1;
      } else {
        current += s.slice(i, i + ticks);
        i += ticks - 1;
      }
      continue;
    }
    if (ch === '\\' && s[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      if (i === s.length - 1) break;
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function tableRows(lines: readonly string[]): Record<string, string>[] {
  const outside = outsideFence();
  const table: string[] = [];
  let inTable = false;
  for (const line of lines) {
    if (!outside(line)) {
      if (inTable) break;
      continue;
    }
    if (line.trim().startsWith('|')) {
      inTable = true;
      table.push(line);
    } else if (inTable) {
      break;
    }
  }
  if (table.length < 2) return [];
  const head = splitTableRow(table[0]!);
  const sep = splitTableRow(table[1]!);
  const startRow = sep.length > 0 && sep.every((c) => TABLE_SEPARATOR_CELL.test(c)) ? 2 : 1;
  return table.slice(startRow).map((l) => {
    const row = splitTableRow(l);
    return Object.fromEntries(head.map((h, i) => [h, row[i] ?? '']));
  });
}
