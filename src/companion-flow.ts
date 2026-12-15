import type { CompanionOption } from './companion-view.ts';
import { cells, sanitize, wrap } from './tui.ts';

function pad(line: string, width: number) {
  return line + ' '.repeat(Math.max(0, width - cells(line)));
}

export function renderFlow(
  option: CompanionOption, width: number, { plain = false, compare }: { plain?: boolean; compare?: CompanionOption } = {},
): string[] {
  if (width < 1) return [];
  const column = compare ? Math.floor((width - 3) / 2) : width;
  const boxed = column >= 6;
  const inner = boxed ? column - 4 : column;
  const rule = (plain ? '-' : '─').repeat(Math.max(0, column - 2));
  const side = plain ? '|' : '│';
  const center = ' '.repeat(Math.max(0, Math.floor(column / 2)));
  const lines = (value: string, room = column) => wrap(sanitize(value), room, { width: room, color: false });

  function heading(flow: CompanionOption) {
    const title = lines(flow.label);
    if (flow.summary) title.push(...lines(flow.summary));
    return title;
  }

  function steps(flow: CompanionOption) {
    const out: string[] = [];
    if (!flow.steps.length) out.push(...lines('No steps to preview.'));
    for (const [index, step] of flow.steps.entries()) {
      if (index) out.push(center + side, center + (plain ? 'v' : '▼'));
      if (boxed) out.push(plain ? `+${rule}+` : `┌${rule}┐`);
      for (const field of [step.title, step.detail, step.object]) {
        if (!field) continue;
        for (const row of lines(field, inner)) out.push(boxed ? `${side} ${pad(row, inner)} ${side}` : row);
      }
      if (boxed) out.push(plain ? `+${rule}+` : `└${rule}┘`);
    }
    for (const tradeoff of flow.tradeoffs ?? []) out.push(...lines(`- ${tradeoff}`));
    return out;
  }

  if (!compare) return [...heading(option), ...steps(option)];
  if (!boxed) return [...renderFlow(option, width, { plain }), ...renderFlow(compare, width, { plain })];
  function columns(left: string[], right: string[]) {
    return Array.from({ length: Math.max(left.length, right.length) }, (_, i) =>
      right[i] ? `${pad(left[i] ?? '', column)}   ${right[i]}` : left[i] ?? '');
  }
  return [...columns(heading(option), heading(compare)), ...columns(steps(option), steps(compare))];
}
