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

  const headingStyle: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg, bold: true };
  const labelStyle: StyleInput = mono ? { dim: true } : { fg: PALETTE.label, bg };
  const bodyStyle: StyleInput = mono ? {} : { fg: PALETTE.body, bg };
  const warnStyle: StyleInput = mono ? { bold: true } : { fg: PALETTE.warning, bg, bold: true };
  const accentStyle: StyleInput = mono ? { bold: true } : { fg: PALETTE.wizard, bg, bold: true };

  let row = 0;
  const remaining = () => rect.rows - row;
  const drawRow = (value: string, style: StyleInput) => {
    if (row >= rect.rows) return;
    text(frame, rect.x, rect.y + row, truncate(sanitizeOneLine(value), rect.columns), style, rect);
    row += 1;
  };
  const drawSpacer = (neededAfter: number) => {
    if (row > 0 && remaining() > neededAfter + 1) row += 1;
  };

  const { impact, planLog } = draftView;
  const selectedNode = opts?.selectedNode;
  const tight = rect.rows <= 13;
  const hasChanged = impact.changed.length > 0;
  const hasFollowUp = impact.needsDecision.length > 0;
  const hasNode = Boolean(selectedNode);
  const hasPlan = planLog.rows.length > 0;

  const eventsSummary = sanitizeOneLine(impact.eventsSummary);
  const followUpReserve = hasFollowUp ? 1 + Math.min(2, impact.needsDecision.length) : 0;
  const eventsReserve = 1;

  if (hasChanged && remaining() >= 2) {
    drawRow('CHANGED', accentStyle);
    const maxItems = Math.max(1, remaining() - followUpReserve - eventsReserve);
    const overflow = impact.changed.length > maxItems;
    const visibleCount = overflow ? Math.max(1, maxItems - 1) : impact.changed.length;
    for (const change of impact.changed.slice(0, visibleCount)) {
      drawRow(`${change.label}: ${change.from} → ${change.to}`, bodyStyle);
    }
    if (overflow) {
      drawRow(`+${impact.changed.length - visibleCount} more changed`, labelStyle);
    }
  } else if (!hasChanged && !hasFollowUp && !hasNode && !hasPlan && remaining() >= 2) {
    drawRow('STATUS', headingStyle);
    drawRow(draftView.dirty ? 'Draft edited' : 'Draft matches baseline', labelStyle);
  }

  // FOLLOW-UP stays independent of CHANGED so stale SDKs or plan conflicts still surface without an edit.
  if (hasFollowUp && remaining() >= 2) {
    if (!tight) drawSpacer(Math.min(3, 1 + impact.needsDecision.length) + eventsReserve);
    drawRow('FOLLOW-UP', warnStyle);
    const canWrap = !tight && remaining() >= impact.needsDecision.length * 2 + eventsReserve + (hasPlan ? 3 : 0);
    const maxFollowUps = Math.max(1, remaining() - eventsReserve);
    const overflow = impact.needsDecision.length > maxFollowUps;
    const visible = overflow ? Math.max(1, maxFollowUps - 1) : impact.needsDecision.length;
    for (const item of impact.needsDecision.slice(0, visible)) {
      const lineText = item.field === 'plan'
        ? `Revise and re-approve: ${sanitizeOneLine(item.label)}`
        : `${sanitizeOneLine(item.label)}: ${sanitizeOneLine(item.reason)}`;
      if (canWrap) {
        for (const wrapped of wrap(lineText, rect.columns).slice(0, 2)) {
          if (remaining() <= eventsReserve) break;
          drawRow(wrapped, warnStyle);
        }
      } else {
        drawRow(lineText, warnStyle);
      }
    }
    if (overflow) drawRow(`+${impact.needsDecision.length - visible} more follow-up`, labelStyle);
  }

  if (eventsSummary && remaining() >= 1) {
    if (tight || remaining() <= 2) {
      const prefix = 'EVENTS ';
      const value = truncate(eventsSummary, Math.max(0, rect.columns - widthOf(prefix)));
      text(frame, rect.x, rect.y + row, prefix, headingStyle, rect);
      text(frame, rect.x + widthOf(prefix), rect.y + row, value, bodyStyle, rect);
      row += 1;
    } else {
      drawSpacer(2);
      drawRow('EVENTS', headingStyle);
      for (const wrapped of wrap(eventsSummary, rect.columns).slice(0, 2)) {
        if (remaining() <= 0) break;
        drawRow(wrapped, bodyStyle);
      }
    }
  }

  if (selectedNode && remaining() >= 2) {
    if (!tight) drawSpacer(3);
    drawRow(`SELECTED NODE · ${sanitizeOneLine(selectedNode.title)}`, headingStyle);
    drawRow(`${sanitizeOneLine(selectedNode.stateNote)} · ${sanitizeOneLine(selectedNode.api)}`, bodyStyle);
    if (remaining() >= 1) drawRow(sanitizeOneLine(selectedNode.keyRule), labelStyle);
  }

  // Reserve ✓ strictly for developer-confirmed 'answer' rows; recommendations/assumptions stay neutral '·'.
  if (hasPlan && remaining() >= 2) {
    if (!tight) drawSpacer(Math.min(4, 1 + planLog.rows.length));
    drawRow('PLAN DECISIONS', headingStyle);
    const maxPlan = remaining();
    const overflow = planLog.rows.length > maxPlan;
    const visible = overflow ? Math.max(1, maxPlan - 1) : planLog.rows.length;
    for (const planRow of planLog.rows.slice(0, visible)) {
      drawRow(formatPlanRow(planRow), planRowTone(planRow.kind, bg, mono));
    }
    if (overflow) drawRow(`+${planLog.rows.length - visible} more decisions`, labelStyle);
  }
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
