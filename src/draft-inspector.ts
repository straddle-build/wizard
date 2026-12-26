import { paint, text, truncate, widthOf, wrap, type Color, type Frame, type Rect, type StyleInput } from 'tui';
import type { PlanDecisionRow } from './plan-decisions.ts';
import { buildChain, type ChainNode } from './tui-models.ts';
import { drawObjectChain } from './tui-renderers.ts';
import { StraddleDialog } from './tui-shell.ts';
import { isMonoFrame, PALETTE } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';
import type { DraftViewState } from './workspace-screen.ts';

export interface DraftInspectorOptions {
  readonly mono?: boolean;
  readonly selectedNode?: ChainNode;
  readonly bg?: Color;
}

function planRowGlyph(kind: string): string {
  if (kind === 'answer') return '✓';
  if (kind === 'open') return '?';
  return '·';
}

function planRowTone(kind: string, bg: Color, mono: boolean): StyleInput {
  if (mono) return kind === 'answer' || kind === 'open' ? { bold: true } : { dim: true };
  if (kind === 'answer') return { fg: PALETTE.success, bg, bold: true };
  if (kind === 'open') return { fg: PALETTE.warning, bg, bold: true };
  return { fg: PALETTE.muted, bg };
}

function formatPlanRow(row: PlanDecisionRow): string {
  const topic = sanitizeOneLine(row.topic);
  const answer = sanitizeOneLine(row.answer);
  const suffix = row.kind === 'recommendation' ? ' (rec)' : '';
  return `${planRowGlyph(row.kind)} ${topic}: ${answer || 'open'}${suffix}`;
}

export function draftInspectorTitle(draftView: DraftViewState, selectedNode?: ChainNode): string {
  const changed = draftView.impact.changed.length;
  const followUps = draftView.impact.needsDecision.length;
  if (changed > 0 && followUps > 0) return `Inspector · ${changed} changed · ${followUps} follow-up`;
  if (changed > 0) return `Inspector · ${changed} changed`;
  if (followUps > 0) return `Inspector · ${followUps} follow-up`;
  if (selectedNode) return `Inspector · ${sanitizeOneLine(selectedNode.title)}`;
  return 'Draft Inspector';
}

interface InspectorRow { readonly text: string; readonly style: StyleInput }

interface InspectorSection extends InspectorRow {
  readonly rows: readonly InspectorRow[];
  // The rows the sections above leave free for it.
  readonly reserve?: number;
}

// Draws the title and the rows that fit, and returns how many it used. One row alone joins its title where space is short.
function drawInspectorSection(frame: Frame, rect: Rect, { text: title, style, rows }: InspectorSection, tight: boolean, more: StyleInput): number {
  const draw = (row: number, value: string, tone: StyleInput, indent = 0) =>
    text(frame, rect.x + indent, rect.y + row, truncate(value, rect.columns - indent), tone, rect);
  const beside = widthOf(title) + 1;
  draw(0, title, style);
  if (rect.rows < 2 || (tight && rows.length === 1 && beside + widthOf(rows[0]!.text) <= rect.columns)) {
    const first = rows[0]!;
    if (beside < rect.columns) draw(0, rows.length > 1 ? `${first.text} …` : first.text, first.style, beside);
    return 1;
  }
  const shown = Math.min(rows.length, rect.rows - 1);
  if (shown < rows.length) draw(0, `+${rows.length - shown} more`, more, beside);
  for (let i = 0; i < shown; i++) draw(i + 1, rows[i]!.text, rows[i]!.style);
  return 1 + shown;
}

function inspectorSections({ impact, planLog, dirty }: DraftViewState, columns: number, mono: boolean, bg: Color, node?: ChainNode): readonly InspectorSection[] {
  const heading: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg, bold: true };
  const body: StyleInput = mono ? {} : { fg: PALETTE.body, bg };
  const warn: StyleInput = mono ? { bold: true } : { fg: PALETTE.warning, bg, bold: true };
  const accent: StyleInput = mono ? { bold: true } : { fg: PALETTE.wizard, bg, bold: true };
  const row = (value: string, style: StyleInput): InspectorRow => ({ text: sanitizeOneLine(value), style });
  const { changed, needsDecision, eventsSummary } = impact;
  const sections: readonly InspectorSection[] = [
    { ...row('CHANGED', accent), rows: changed.map(({ label, from, to }) => row(`${label}: ${from} → ${to}`, body)) },
    {
      ...row('FOLLOW-UP', warn), reserve: 1 + Math.min(2, needsDecision.length),
      rows: needsDecision.map(({ field, label }) => row(field === 'plan' ? `Revise and re-approve: ${label}` : label, warn)),
    },
    { ...row('EVENTS', heading), reserve: 1, rows: wrap(sanitizeOneLine(eventsSummary), columns).map(line => row(line, body)) },
    { ...row(`SELECTED NODE · ${node?.title}`, heading), rows: node ? [row(`${node.stateNote} · ${node.api}`, body)] : [] },
    { ...row('PLAN DECISIONS', heading), rows: planLog.rows.map(entry => row(formatPlanRow(entry), planRowTone(entry.kind, bg, mono))) },
  ];
  const filled = sections.filter(({ rows }) => rows.length);
  return filled.some(({ text: title }) => title !== 'EVENTS') ? filled : [{ ...row('STATUS', heading), rows: [row(dirty ? 'Edited' : 'No changes', body)] }, ...filled];
}

export function renderDraftInspector(
  frame: Frame,
  rect: Rect,
  draftView: DraftViewState,
  opts?: DraftInspectorOptions,
): void {
  if (rect.columns < 8 || rect.rows < 1) return;
  const mono = opts?.mono ?? isMonoFrame(frame);
  const bg: Color = opts?.bg ?? PALETTE.card;
  if (!mono) paint(frame, rect, { fg: PALETTE.body, bg });

  const more: StyleInput = mono ? { dim: true } : { fg: PALETTE.label, bg };
  const sections = inspectorSections(draftView, rect.columns, mono, bg, opts?.selectedNode);
  const tight = sections.reduce((sum, { rows }) => sum + rows.length + 2, -1) > rect.rows;
  let used = 0;
  sections.forEach((section, i) => {
    const below = sections.slice(i + 1).reduce((sum, { reserve = 0 }) => sum + reserve, 0);
    const room = rect.rows - used - below;
    const gap = used && !tight && room > 2 ? 1 : 0;
    if (room > gap) used += gap + drawInspectorSection(frame, { ...rect, y: rect.y + used + gap, rows: room - gap }, section, tight, more);
  });
}

export function drawDraftInspectorPane(
  frame: Frame,
  pane: Rect,
  draftView: DraftViewState,
  opts?: DraftInspectorOptions,
): void {
  const mono = opts?.mono ?? isMonoFrame(frame);
  const bg: Color = opts?.bg ?? PALETTE.card;
  if (!mono) paint(frame, pane, { fg: PALETTE.body, bg });
  const title = truncate(draftInspectorTitle(draftView, opts?.selectedNode), Math.max(0, pane.columns - 2));
  const titleStyle: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg, bold: true };
  text(frame, pane.x + 1, pane.y, title, titleStyle, pane);
  renderDraftInspector(
    frame,
    { x: pane.x + 1, y: pane.y + 1, columns: Math.max(0, pane.columns - 2), rows: Math.max(0, pane.rows - 1) },
    draftView,
    { ...opts, mono, bg },
  );
}

export function drawDraftInspectorModal(
  frame: Frame,
  bounds: Rect,
  id: string,
  draftView: DraftViewState,
  onClose: () => void,
  opts?: DraftInspectorOptions,
): void {
  const mono = opts?.mono ?? isMonoFrame(frame);
  StraddleDialog(frame, bounds, {
    id,
    title: draftInspectorTitle(draftView, opts?.selectedNode),
    open: true,
    width: bounds.columns <= 48 ? bounds.columns : Math.min(72, bounds.columns - 2),
    height: bounds.rows,
    mono,
    keys: key => {
      if (key.event === 'press' && key.name === 'f7') {
        onClose();
        return true;
      }
      return false;
    },
    onOpenChange: open => {
      if (!open) onClose();
    },
    renderContent: inner => renderDraftInspector(frame, inner, draftView, { ...opts, mono, bg: opts?.bg ?? PALETTE.card }),
  });
}

export function drawDraftTopology(
  frame: Frame,
  rect: Rect,
  draftView: DraftViewState,
  minBelow: number,
  mono: boolean,
): Rect {
  const nodes = buildChain(draftView.model, draftView.products, draftView.usage);
  const hasAccount = nodes.some(n => n.id === 'account');
  const wantsBranch = nodes.some(n => n.id === 'charge') && nodes.some(n => n.id === 'payout');
  const cols = hasAccount ? 5 : 4;
  const minFullCols = cols * 12 + 3 * (cols - 1) + 4;
  const minFullRows = wantsBranch ? 14 : 10;
  const maxTopo = rect.rows - minBelow - 1;
  const topoRows = rect.columns >= minFullCols && maxTopo >= minFullRows ? minFullRows
    : maxTopo >= 7 ? Math.min(maxTopo, hasAccount ? 8 : 7)
      : maxTopo >= 3 ? Math.min(maxTopo, 5)
        : rect.rows >= 9 ? 3 : 0;
  if (topoRows < 3) return rect;
  drawObjectChain(frame, { ...rect, rows: topoRows }, nodes, undefined, mono);
  const step = rect.rows - topoRows > minBelow ? topoRows + 1 : topoRows;
  return { ...rect, y: rect.y + step, rows: rect.rows - step };
}
