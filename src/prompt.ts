import { Input, runApp, text, truncate, wrap } from 'tui';
import type { Input as InputStream, Output } from './terminal.ts';
import { sanitize } from './tui.ts';
import type { Option } from './ui.ts';

const clean = (s: string) => sanitize(s).replaceAll('\n', ' ');

export function prompt(input: InputStream, output: Output): Promise<string | null>;
export function prompt<T>(input: InputStream, output: Output, options: readonly Option<T>[], defaultIndex?: number): Promise<T | null>;
export async function prompt<T>(input: InputStream, output: Output, options?: readonly Option<T>[], defaultIndex = 0): Promise<string | T | null> {
  const wasRaw = input.isRaw;
  const items = options?.map(({ label, hint = '', value }) => ({ label: clean(label), hint: clean(hint), value }));
  let matches = items;
  let index = defaultIndex;
  let query = '';
  let page = 0;
  let last = 0;
  let answer: string | T | null = null;
  let summary: string | undefined;

  // Keep the question above a short menu in view. Allow one row per other choice
  // and enough room for the longest focused choice, up to seven rows in total.
  let menuRows = items ? Math.max(1, items.length) : 0;
  if (items && menuRows < 7) {
    const width = Math.max(1, (output.columns ?? 0) - 2);
    for (const item of items) {
      menuRows = Math.max(menuRows, items.length - 1 + wrap(item.label, width).length + wrap(item.hint, width).length);
      if (menuRows >= 7) break;
    }
  }

  const app = runApp({
    input, output, rows: 2 + Math.min(menuRows, 7), heldKeys: true, surfaces: false,
    colors: process.env.NO_COLOR ? 'none' : undefined,
    view(frame) {
      const { columns, rows } = frame.rect;
      if (summary !== undefined) return;
      const label = items ? 'Filter' : 'Answer';
      text(frame, 0, 0, `${label}: `, frame.theme.heading);
      Input.Root(frame, {
        id: 'answer', label, value: query, placeholder: items ? 'Type to filter' : '',
        onValueChange(next) {
          query = clean(next);
          if (!items) return;
          const term = query.trim().toLowerCase();
          matches = term ? items.filter(item => item.label.toLowerCase().includes(term) || item.hint.toLowerCase().includes(term)) : items;
          index = term ? 0 : defaultIndex;
          page = 0;
        },
      }, root => Input.Field(root, { x: 8, y: 0, columns: Math.max(1, columns - 8), rows: 1 }));

      let footer = '←→ Edit   Enter Submit   Esc Cancel';
      if (matches) {
        const current = matches[index];
        footer = '↑↓ Move   Enter Select   Esc Cancel';
        if (!current) {
          text(frame, 2, 1, 'No matches', frame.theme.muted);
          footer = 'Backspace Edit   Esc Cancel';
        } else {
          const width = Math.max(1, columns - 2);
          const lines = wrap(current.label, width);
          const hints = wrap(current.hint, width);
          const height = Math.max(1, rows - 2);
          last = Math.max(0, Math.ceil((lines.length + hints.length) / height) - 1);
          page = Math.min(page, last);
          if (last) footer = page < last ? '↑↓ Move   PgDn More   Esc Cancel' : 'PgUp Back   Enter Select   Esc Cancel';
          const count = Math.max(1, height - lines.length - hints.length + 1);
          const start = Math.max(0, Math.min(index - Math.floor(count / 2), matches.length - count));
          let y = 1;
          for (let i = start; i < Math.min(matches.length, start + count); i++) {
            if (i !== index) {
              text(frame, 2, y++, truncate(matches[i]!.label, width));
              continue;
            }
            text(frame, 0, y, '>', frame.theme.primary);
            for (let j = page * height; j < lines.length + hints.length && y <= height; j++) {
              if (j < lines.length) text(frame, 2, y++, lines[j]!, frame.theme.primary);
              else text(frame, 2, y++, hints[j - lines.length]!, frame.theme.muted);
            }
          }
        }
      }
      text(frame, 0, rows - 1, footer, frame.theme.muted);
    },
    keys(key) {
      if (key.ctrl && key.base === 'c') {
        process.off('SIGINT', app.stop);
        app.stop();
        if (!process.emit('SIGINT', 'SIGINT')) process.exit(130);
        return true;
      }
      if (matches && (key.name === 'up' || key.name === 'down')) {
        index = Math.max(0, Math.min(matches.length - 1, index + (key.name === 'up' ? -1 : 1)));
        page = 0;
        return true;
      }
      if (matches && (key.name === 'pageup' || key.name === 'pagedown')) {
        page = Math.max(0, page + (key.name === 'pageup' ? -1 : 1));
        return true;
      }
      if (!key.alone || key.event !== 'press' || key.alt || key.shift) return false;
      if (key.name === 'escape' || (key.ctrl && key.base === 'd' && !query)) {
        summary = 'Cancelled';
      } else if (key.name === 'enter' && !key.ctrl) {
        if (matches) {
          const current = matches[index];
          if (!current || page < last) return true;
          answer = current.value;
          summary = `> ${current.label}${current.hint ? `  ${current.hint}` : ''}`;
        } else {
          answer = query.trim();
          summary = query;
        }
      } else return false;
      app.stop();
      return true;
    },
  });
  input.on('end', app.stop);
  process.prependOnceListener('SIGINT', app.stop);
  try {
    await app.done();
    if (summary !== undefined) output.write(`${summary}\n`);
    return answer;
  } finally {
    input.off('end', app.stop);
    process.off('SIGINT', app.stop);
    if (wasRaw) input.setRawMode?.(true);
  }
}
