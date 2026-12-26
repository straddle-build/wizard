import { widthOf, wrap, type Frame, type Rect } from 'tui';
import { drawNotes, layoutNotes, type Note } from '../journey-tui.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';

export interface Fact {
  readonly label: string;
  readonly value: string;
  readonly tone?: Note['tone'];
}

// What an inspector knows, one value to a row. The values share a column however narrow the pane is.
export function drawFacts(frame: Frame, rect: Rect, id: string, facts: readonly Fact[], mono: boolean, more: readonly Note[] = []): void {
  const indent = Math.max(...facts.map(({ label }) => widthOf(label))) + 2;
  // The last column belongs to the scrollbar.
  const room = Math.max(1, rect.columns - indent - 1);
  const lines = facts.flatMap(({ label, value, tone = 'body' }) =>
    wrap(sanitizeOneLine(value), room).map((line, i) => ({ label: i ? '' : label, indent, text: line, tone })));
  drawNotes(frame, rect, {
    id: `${id}-inspector`, lines: [...lines, ...layoutNotes(more, rect.columns)], styles: createStraddleStyles(mono), bg: PALETTE.card,
  });
}
