import { drawBox, paint, text, truncate, widthOf, type Color, type Frame, type Rect, type StyleInput } from 'tui';
import {
  buildChain, canSplitDiff, parseUnifiedDiff, prepareDiffLayout,
  SPLIT_DIFF_MIN_PANE_COLUMNS, SPLIT_DIFF_MIN_TERMINAL_COLUMNS,
  tokenizeCode, toSplitRows,
  type ChainNode, type ChainNodeState, type CodeToken, type CodeTokenKind,
  type DiffLayout, type DiffRow, type IntegrationModel, type ProductSelection,
  type SplitDiffRow, type TopologyUsage,
} from './tui-models.ts';
import { isMonoFrame, PALETTE } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export {
  buildChain, canSplitDiff, parseUnifiedDiff, prepareDiffLayout,
  SPLIT_DIFF_MIN_PANE_COLUMNS, SPLIT_DIFF_MIN_TERMINAL_COLUMNS,
  tokenizeCode, toSplitRows,
  type ChainNode, type ChainNodeState, type CodeToken, type CodeTokenKind,
  type DiffLayout, type DiffRow, type IntegrationModel, type ProductSelection,
  type SplitDiffRow, type TopologyUsage,
};

function clampOffset(offset: number): number {
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  return Math.floor(offset);
}

// =========================================================================
// 1. 2D GREY DIAGRAM ENTITY TOPOLOGY (drawObjectChain)
// =========================================================================

function chainStateGlyph(state: ChainNodeState, active: boolean): string {
  if (active) return '●';
  if (state === 'detected') return '✓';
  if (state === 'proposed') return '+';
  if (state === 'neutral') return '·';
  return '○';
}

function drawChainNodeBox(
  frame: Frame,
  area: Rect,
  node: ChainNode,
  active: boolean,
  mono: boolean,
) {
  const bg: Color = active ? PALETTE.chosen : PALETTE.card;
  const borderStyle: StyleInput = mono
    ? (active ? { bold: true, inverse: true } : {})
    : active
      ? { fg: PALETTE.paper, bg, bold: true }
      : node.state === 'proposed'
        ? { fg: PALETTE.warning, bg }
        : node.state === 'detected'
          ? { fg: PALETTE.borderStrong, bg }
          : { fg: PALETTE.hairline, bg };

  if (!mono) paint(frame, area, { bg });
  const inner = drawBox(frame.cells, area, {
    border: active ? 'heavy' : 'rounded',
    style: frame.styles.style(borderStyle),
  });

  const glyph = chainStateGlyph(node.state, active);
  const titleStr = truncate(`${glyph} ${sanitizeOneLine(node.title)}`, inner.columns);
  const subStr = truncate(sanitizeOneLine(node.sub), inner.columns);
  const titleStyle: StyleInput = mono
    ? { bold: active }
    : {
      fg: active
        ? PALETTE.paper
        : node.state === 'proposed'
          ? PALETTE.warning
          : node.state === 'detected'
            ? PALETTE.paper
            : PALETTE.muted,
      bg,
      bold: active || node.state === 'detected' || node.state === 'proposed',
    };
  const subStyle: StyleInput = mono ? {} : { fg: active ? PALETTE.body : PALETTE.label, bg };

  text(frame, inner.x + Math.max(0, Math.floor((inner.columns - widthOf(titleStr)) / 2)), inner.y, titleStr, titleStyle, inner);
  if (inner.rows >= 2) {
    text(frame, inner.x + Math.max(0, Math.floor((inner.columns - widthOf(subStr)) / 2)), inner.y + 1, subStr, subStyle, inner);
  }
}

function drawCompactInlineChain(
  frame: Frame,
  rect: Rect,
  mainNodes: readonly ChainNode[],
  webhook: ChainNode | undefined,
  selectedId: ChainNode['id'] | undefined,
  mono: boolean,
) {
  const segments: { text: string; active: boolean; proposed: boolean }[] = [];
  for (let i = 0; i < mainNodes.length; i++) {
    const node = mainNodes[i]!;
    const next = mainNodes[i + 1];
    if (node.id === 'charge' && next?.id === 'payout') {
      const chActive = node.id === selectedId;
      const poActive = next.id === selectedId;
      segments.push({
        text: `${chainStateGlyph(node.state, chActive)} ${sanitizeOneLine(node.title)} │ ${chainStateGlyph(next.state, poActive)} ${sanitizeOneLine(next.title)}`,
        active: chActive || poActive,
        proposed: node.state === 'proposed' || next.state === 'proposed',
      });
      i += 1;
      continue;
    }
    const active = node.id === selectedId;
    segments.push({
      text: `${chainStateGlyph(node.state, active)} ${sanitizeOneLine(node.title)}`,
      active,
      proposed: node.state === 'proposed',
    });
  }

  const webhookText = webhook
    ? `async ${chainStateGlyph(webhook.state, webhook.id === selectedId)} ${sanitizeOneLine(webhook.title)}`
    : '';

  if (rect.rows === 1) {
    const lineText = [segments.map(s => s.text).join(' → '), webhookText ? `· ${webhookText}` : ''].filter(Boolean).join(' ');
    const style: StyleInput = mono ? {} : { fg: PALETTE.body, bg: PALETTE.well };
    text(frame, rect.x, rect.y, truncate(lineText, rect.columns), style, rect);
    return;
  }

  const mainBudget = webhook ? rect.rows - 1 : rect.rows;
  const wrappedLines: { text: string; active: boolean; proposed: boolean }[] = [];
  for (const seg of segments) {
    const current = wrappedLines.at(-1);
    if (!current) {
      wrappedLines.push({ ...seg });
      continue;
    }
    const candidate = `${current.text} → ${seg.text}`;
    if (widthOf(candidate) <= rect.columns || wrappedLines.length >= mainBudget) {
      current.text = candidate;
      current.active ||= seg.active;
      current.proposed ||= seg.proposed;
    } else {
      wrappedLines.push({ text: `→ ${seg.text}`, active: seg.active, proposed: seg.proposed });
    }
  }

  let row = 0;
  for (const item of wrappedLines.slice(0, mainBudget)) {
    const style: StyleInput = mono
      ? (item.active ? { inverse: true, bold: true } : {})
      : item.active
        ? { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true }
        : { fg: item.proposed ? PALETTE.warning : PALETTE.body, bg: PALETTE.well };
    text(frame, rect.x, rect.y + row, truncate(item.text, rect.columns), style, rect);
    row += 1;
  }

  if (webhook && row < rect.rows) {
    const active = webhook.id === selectedId;
    const style: StyleInput = mono
      ? (active ? { inverse: true, bold: true } : { dim: true })
      : active
        ? { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true }
        : { fg: PALETTE.label, bg: PALETTE.well };
    text(frame, rect.x, rect.y + row, truncate(webhookText, rect.columns), style, rect);
  }
}

function drawCompactObjectChain(
  frame: Frame,
  rect: Rect,
  nodes: readonly ChainNode[],
  selectedId: ChainNode['id'] | undefined,
  mono: boolean,
) {
  if (rect.rows < 1 || rect.columns < 12) return;
  if (!mono) paint(frame, rect, { bg: PALETTE.well, fg: PALETTE.body });

  const mainNodes = nodes.filter(n => n.id !== 'webhook');
  const webhook = nodes.find(n => n.id === 'webhook');
  const hasBranch = mainNodes.some((n, i) => n.id === 'charge' && mainNodes[i + 1]?.id === 'payout');
  const collapsedMainRows = hasBranch ? mainNodes.length - 1 : mainNodes.length;
  const minVerticalRows = collapsedMainRows + (webhook ? 1 : 0);

  if (rect.rows < minVerticalRows) {
    drawCompactInlineChain(frame, rect, mainNodes, webhook, selectedId, mono);
    return;
  }

  // Omit the outer border when it would push any node off screen; reclaim 2 rows before falling back to inline.
  const bordered = rect.columns >= 20 && rect.rows - 2 >= minVerticalRows;
  const inner = bordered
    ? drawBox(frame.cells, rect, {
      border: 'rounded',
      style: frame.styles.style(mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.well }),
    })
    : rect;

  const mainBudget = webhook && inner.rows >= 2 ? inner.rows - 1 : inner.rows;
  const rowsToDraw: { label: string; active: boolean; proposed: boolean }[] = [];
  for (let i = 0; i < mainNodes.length; i++) {
    const node = mainNodes[i]!;
    const next = mainNodes[i + 1];
    if (mainNodes.length > mainBudget && node.id === 'charge' && next?.id === 'payout') {
      const chActive = node.id === selectedId;
      const poActive = next.id === selectedId;
      rowsToDraw.push({
        label: `↳ ${chainStateGlyph(node.state, chActive)} ${sanitizeOneLine(node.title)} │ ${chainStateGlyph(next.state, poActive)} ${sanitizeOneLine(next.title)}`,
        active: chActive || poActive,
        proposed: node.state === 'proposed' || next.state === 'proposed',
      });
      i += 1;
      continue;
    }
    const active = node.id === selectedId;
    const prefix = i === 0 ? '' : '↳ ';
    rowsToDraw.push({
      label: `${prefix}${chainStateGlyph(node.state, active)} ${sanitizeOneLine(node.title)} (${sanitizeOneLine(node.sub)})`,
      active,
      proposed: node.state === 'proposed',
    });
  }

  let row = 0;
  for (let i = 0; i < rowsToDraw.length && row < mainBudget; i++) {
    const item = rowsToDraw[i]!;
    const style: StyleInput = mono
      ? (item.active ? { inverse: true, bold: true } : {})
      : item.active
        ? { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true }
        : { fg: item.proposed ? PALETTE.warning : PALETTE.body, bg: PALETTE.well };
    text(frame, inner.x, inner.y + row, truncate(item.label, inner.columns), style, inner);
    row += 1;
  }

  if (webhook && row < inner.rows) {
    const active = webhook.id === selectedId;
    const label = `async ${chainStateGlyph(webhook.state, active)} ${sanitizeOneLine(webhook.title)}`;
    const style: StyleInput = mono
      ? (active ? { inverse: true, bold: true } : { dim: true })
      : active
        ? { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true }
        : { fg: PALETTE.label, bg: PALETTE.well };
    text(frame, inner.x, inner.y + row, truncate(label, inner.columns), style, inner);
  }
}

export function drawObjectChain(
  frame: Frame,
  rect: Rect,
  nodes: readonly ChainNode[],
  selectedId: ChainNode['id'] | undefined,
  mono: boolean = isMonoFrame(frame),
): void {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const account = byId.get('account');
  const customer = byId.get('customer');
  const paykey = byId.get('paykey');
  const charge = byId.get('charge');
  const payout = byId.get('payout');
  const primaryPay = charge ?? payout;
  const funding = byId.get('funding');
  const webhook = byId.get('webhook');

  if (!customer || !paykey || !primaryPay || !funding || !webhook) {
    drawCompactObjectChain(frame, rect, nodes, selectedId, mono);
    return;
  }

  const cols = account ? 5 : 4;
  const wantsBranch = Boolean(charge && payout);
  // Exact minimum outer box dimensions so every node (including Funding, Payout, and Webhooks) fits without clipping.
  const minCanvasCols = cols * 12 + 3 * (cols - 1);
  const minOuterCols = minCanvasCols + 4;
  const minOuterRows = wantsBranch ? 14 : 10;

  if (rect.columns < minOuterCols || rect.rows < minOuterRows) {
    drawCompactObjectChain(frame, rect, nodes, selectedId, mono);
    return;
  }

  const surfaceBg: Color = PALETTE.well;
  if (!mono) paint(frame, rect, { bg: surfaceBg });
  const outer = drawBox(frame.cells, rect, {
    border: 'rounded',
    style: frame.styles.style(mono ? {} : { fg: PALETTE.hairline, bg: surfaceBg }),
  });
  const canvas: Rect = { x: outer.x + 1, y: outer.y, columns: Math.max(0, outer.columns - 2), rows: outer.rows };

  const wire: StyleInput = mono ? {} : { fg: PALETTE.wire, bg: surfaceBg };
  const litWire: StyleInput = mono ? { bold: true } : { fg: PALETTE.paper, bg: surfaceBg, bold: true };
  const warnWire: StyleInput = mono ? {} : { fg: PALETTE.warning, bg: surfaceBg };
  const wireFor = (lit: boolean, warn = false): StyleInput => (lit ? litWire : warn ? warnWire : wire);

  const gap = canvas.columns >= cols * 14 + 4 * (cols - 1) ? 4 : 3;
  const boxW = Math.max(12, Math.min(18, Math.floor((canvas.columns - gap * (cols - 1)) / cols)));
  const totalW = boxW * cols + gap * (cols - 1);
  const startX = canvas.x + Math.max(0, Math.floor((canvas.columns - totalW) / 2));

  const colX = (idx: number) => startX + idx * (boxW + gap);
  const off = account ? 1 : 0;
  const xAcc = colX(0);
  const xCus = colX(off);
  const xPk = colX(off + 1);
  const xPay = colX(off + 2);
  const xFnd = colX(off + 3);

  const boxH = 4;
  const topY = canvas.y;
  const payoutY = topY + boxH;
  const stemY = topY + (wantsBranch ? 1 : 0);

  if (account) {
    drawChainNodeBox(frame, { x: xAcc, y: stemY, columns: boxW, rows: boxH }, account, selectedId === 'account', mono);
    text(frame, xAcc + boxW, stemY + 1, '─'.repeat(gap - 1) + '▶', wireFor(selectedId === 'account'), canvas);
  }

  drawChainNodeBox(frame, { x: xCus, y: stemY, columns: boxW, rows: boxH }, customer, selectedId === 'customer', mono);
  text(frame, xCus + boxW, stemY + 1, '─'.repeat(gap - 1) + '▶', wireFor(selectedId === 'customer'), canvas);
  drawChainNodeBox(frame, { x: xPk, y: stemY, columns: boxW, rows: boxH }, paykey, selectedId === 'paykey', mono);

  if (wantsBranch && charge && payout) {
    drawChainNodeBox(frame, { x: xPay, y: topY, columns: boxW, rows: boxH }, charge, selectedId === 'charge', mono);
    drawChainNodeBox(frame, { x: xPay, y: payoutY, columns: boxW, rows: boxH }, payout, selectedId === 'payout', mono);

    const pkLit = selectedId === 'paykey';
    const fx = xPk + boxW;
    const splitX = fx + Math.floor(gap / 2);
    text(frame, fx, stemY + 1, '─'.repeat(Math.max(1, splitX - fx)), wireFor(pkLit), canvas);
    text(frame, splitX, topY + 1, '╭' + '─'.repeat(Math.max(0, xPay - splitX - 2)) + '▶', wireFor(pkLit || selectedId === 'charge'), canvas);
    text(frame, splitX, stemY + 1, '┤', wireFor(pkLit), canvas);
    for (let ry = topY + 2; ry < payoutY + 1; ry++) {
      if (ry !== stemY + 1) text(frame, splitX, ry, '│', wireFor(pkLit || selectedId === 'payout', true), canvas);
    }
    text(frame, splitX, payoutY + 1, '╰' + '─'.repeat(Math.max(0, xPay - splitX - 2)) + '▶', wireFor(pkLit || selectedId === 'payout', true), canvas);

    const chLit = selectedId === 'charge' || selectedId === 'funding';
    const poLit = selectedId === 'payout' || selectedId === 'funding';
    const mx = xPay + boxW;
    const mergeX = mx + Math.floor(gap / 2);
    drawChainNodeBox(frame, { x: xFnd, y: stemY, columns: boxW, rows: boxH }, funding, selectedId === 'funding', mono);
    text(frame, mx, topY + 1, '─'.repeat(Math.max(1, mergeX - mx)) + '╮', wireFor(chLit), canvas);
    for (let ry = topY + 2; ry < payoutY + 1; ry++) {
      text(frame, mergeX, ry, ry === stemY + 1 ? '├' : '│', wireFor(chLit || poLit), canvas);
    }
    text(frame, mx, payoutY + 1, '─'.repeat(Math.max(1, mergeX - mx)) + '╯', wireFor(poLit, true), canvas);
    text(frame, mergeX + 1, stemY + 1, '─'.repeat(Math.max(0, xFnd - mergeX - 2)) + '▶', wireFor(chLit || poLit), canvas);
  } else {
    drawChainNodeBox(frame, { x: xPay, y: topY, columns: boxW, rows: boxH }, primaryPay, selectedId === primaryPay.id, mono);
    text(frame, xPk + boxW, topY + 1, '─'.repeat(gap - 1) + '▶', wireFor(selectedId === 'paykey' || selectedId === primaryPay.id), canvas);
    drawChainNodeBox(frame, { x: xFnd, y: topY, columns: boxW, rows: boxH }, funding, selectedId === 'funding', mono);
    text(frame, xPay + boxW, topY + 1, '─'.repeat(gap - 1) + '▶', wireFor(selectedId === primaryPay.id || selectedId === 'funding'), canvas);
  }

  const whkTopY = wantsBranch ? payoutY + boxH + 1 : topY + boxH + 1;
  const cusMid = xCus + Math.floor(boxW / 2);
  const pkMid = xPk + Math.floor(boxW / 2);
  const payMid = xPay + Math.floor(boxW / 2);
  const busY = whkTopY - 1;
  const whkActive = selectedId === 'webhook';

  const cusWire = wireFor(selectedId === 'customer' || whkActive);
  const pkWire = wireFor(selectedId === 'paykey' || whkActive);
  const payWire = wireFor(selectedId === 'charge' || selectedId === 'payout' || whkActive);

  for (let ry = stemY + boxH; ry < busY; ry++) {
    text(frame, cusMid, ry, '│', cusWire, canvas);
    text(frame, pkMid, ry, '│', pkWire, canvas);
  }
  text(frame, cusMid, busY, '▼', cusWire, canvas);
  text(frame, pkMid, busY, '▼', pkWire, canvas);
  text(frame, payMid, busY, '▼', payWire, canvas);
  text(frame, payMid + 2, busY, 'async', mono ? {} : { fg: whkActive ? PALETTE.paper : PALETTE.label, bg: surfaceBg }, canvas);

  const whkW = xFnd + boxW - xCus;
  const whkRect: Rect = { x: xCus, y: whkTopY, columns: whkW, rows: 3 };
  const bg: Color = whkActive ? PALETTE.chosen : PALETTE.card;
  if (!mono) paint(frame, whkRect, { bg });
  const wi = drawBox(frame.cells, whkRect, {
    border: whkActive ? 'heavy' : 'rounded',
    style: frame.styles.style(mono ? (whkActive ? { bold: true, inverse: true } : {}) : whkActive ? { fg: PALETTE.paper, bg, bold: true } : { fg: PALETTE.borderStrong, bg }),
  });
  const wGlyph = chainStateGlyph(webhook.state, whkActive);
  const wLabel = `${wGlyph} ${sanitizeOneLine(webhook.title)}  ·  ${sanitizeOneLine(webhook.events)}`;
  text(frame, wi.x + 1, wi.y, truncate(wLabel, Math.max(0, wi.columns - 1)), mono ? { bold: whkActive } : { fg: PALETTE.paper, bg, bold: true }, wi);
}

// =========================================================================
// 2. CODE SYNTAX RENDERER (drawHighlightedText / drawCodeLines)
// =========================================================================

function tokenStyle(kind: CodeTokenKind, bg: Color, mono: boolean): StyleInput {
  if (mono) return kind === 'keyword' || kind === 'symbol' ? { bold: true } : kind === 'comment' ? { dim: true } : {};
  const map: Record<CodeTokenKind, Color> = {
    plain: PALETTE.body,
    keyword: PALETTE.violetSoft,
    string: PALETTE.string,
    number: PALETTE.warning,
    comment: PALETTE.label,
    symbol: PALETTE.paper,
  };
  return { fg: map[kind], bg, bold: kind === 'symbol' };
}

export function drawHighlightedText(
  frame: Frame,
  x: number,
  y: number,
  maxCols: number,
  line: string,
  ext: string,
  bg: Color,
  mono: boolean,
  clip: Rect,
): void {
  if (maxCols <= 0) return;
  const clean = truncate(sanitizeOneLine(line), maxCols);
  const toks = tokenizeCode(clean, ext);
  let cx = x;
  for (const tok of toks) {
    const rem = x + maxCols - cx;
    if (rem <= 0) break;
    const piece = truncate(tok.text, rem);
    text(frame, cx, y, piece, tokenStyle(tok.kind, bg, mono), clip);
    cx += widthOf(piece);
  }
}

export function drawCodeLines(
  frame: Frame,
  rect: Rect,
  lines: readonly string[],
  ext: string,
  mono: boolean = isMonoFrame(frame),
  offset = 0,
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  const start = clampOffset(offset);
  if (!mono) paint(frame, rect, { bg: PALETTE.canvas, fg: PALETTE.body });
  const gutterW = Math.max(3, String(Math.max(1, lines.length)).length + 1);
  for (let row = 0; row < rect.rows && start + row < lines.length; row++) {
    const ln = lines[start + row]!;
    const y = rect.y + row;
    const num = String(start + row + 1).padStart(gutterW - 1) + ' ';
    text(frame, rect.x, y, num, mono ? { dim: true } : { fg: PALETTE.label, bg: PALETTE.canvas }, rect);
    text(frame, rect.x + gutterW, y, '│ ', mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.canvas }, rect);
    drawHighlightedText(frame, rect.x + gutterW + 2, y, rect.columns - gutterW - 2, ln, ext, PALETTE.canvas, mono, rect);
  }
}

// =========================================================================
// 3. UNIFIED & SIDE-BY-SIDE SPLIT GIT DIFF RENDERER (drawDiffView)
// =========================================================================

export function drawDiffView(
  frame: Frame,
  rect: Rect,
  source: readonly DiffRow[] | DiffLayout,
  ext: string,
  mono: boolean = isMonoFrame(frame),
  splitMode = false,
  offset = 0,
  terminalColumns?: number,
): number {
  if (rect.rows <= 0 || rect.columns <= 0) return 0;
  const start = clampOffset(offset);
  if (!mono) paint(frame, rect, { bg: PALETTE.canvas, fg: PALETTE.body });

  const columnsForSplit = terminalColumns ?? frame.rect.columns;
  const prepared = Array.isArray(source) ? undefined : (source as DiffLayout);
  const layout = prepared && (prepared.mode === 'unified' || canSplitDiff(rect.columns, columnsForSplit))
    ? prepared
    : prepareDiffLayout(
      prepared ? prepared.unifiedRows : (source as readonly DiffRow[]),
      rect.columns,
      prepared ? prepared.mode === 'split' : splitMode,
      columnsForSplit,
    );
  const numWidth = layout.numberWidth;

  if (layout.mode === 'unified') {
    const rows = layout.unifiedRows;
    const signX = rect.x + numWidth * 2 + 2;
    const codeX = signX + 2;
    const codeCols = Math.max(0, rect.columns - (numWidth * 2 + 4));

    for (let i = 0; i < rect.rows && start + i < rows.length; i++) {
      const r = rows[start + i]!;
      const y = rect.y + i;
      const lineRect: Rect = { x: rect.x, y, columns: rect.columns, rows: 1 };
      if (r.kind === 'file' || r.kind === 'hunk') {
        if (!mono) paint(frame, lineRect, { bg: PALETTE.diffHunkBg });
        text(frame, rect.x, y, truncate(r.text, rect.columns), mono ? { bold: true } : { fg: PALETTE.violetSoft, bg: PALETTE.diffHunkBg, bold: true }, lineRect);
        continue;
      }
      const bg: Color = r.kind === 'add' ? PALETTE.diffAddBg : r.kind === 'del' ? PALETTE.diffDelBg : PALETTE.canvas;
      if (!mono) paint(frame, lineRect, { bg });
      const oNum = r.kind === 'add' ? ' '.repeat(numWidth) : String(r.oldNo).padStart(numWidth);
      const nNum = r.kind === 'del' ? ' '.repeat(numWidth) : String(r.newNo).padStart(numWidth);
      const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ';
      const signStyle: StyleInput = mono
        ? (r.kind !== 'context' ? { bold: true } : {})
        : { fg: r.kind === 'add' ? PALETTE.string : r.kind === 'del' ? PALETTE.diffDelFg : PALETTE.label, bg, bold: r.kind !== 'context' };
      text(frame, rect.x, y, `${oNum} ${nNum} `, mono ? { dim: true } : { fg: PALETTE.label, bg }, lineRect);
      text(frame, signX, y, `${sign} `, signStyle, lineRect);
      drawHighlightedText(frame, codeX, y, codeCols, r.text, ext, bg, mono, lineRect);
    }
    return rows.length;
  }

  const splitRows = layout.splitRows;
  const halfW = Math.floor((rect.columns - 3) / 2);
  const rightX = rect.x + halfW + 3;
  const rightW = rect.columns - halfW - 3;
  const prefixW = numWidth + 3;

  for (let i = 0; i < rect.rows && start + i < splitRows.length; i++) {
    const sr = splitRows[start + i]!;
    const y = rect.y + i;
    const rowRect: Rect = { x: rect.x, y, columns: rect.columns, rows: 1 };
    if (sr.kind === 'file' || sr.kind === 'hunk') {
      if (!mono) paint(frame, rowRect, { bg: PALETTE.diffHunkBg });
      text(frame, rect.x, y, truncate(sr.header ?? '', rect.columns), mono ? { bold: true } : { fg: PALETTE.violetSoft, bg: PALETTE.diffHunkBg, bold: true }, rowRect);
      continue;
    }

    const leftRect: Rect = { x: rect.x, y, columns: halfW, rows: 1 };
    const lBg: Color = !sr.left ? PALETTE.well : sr.left.kind === 'del' ? PALETTE.diffDelBg : PALETTE.canvas;
    if (!mono) paint(frame, leftRect, { bg: lBg });
    if (sr.left) {
      const sign = sr.left.kind === 'del' ? '-' : ' ';
      text(frame, leftRect.x, y, `${String(sr.left.no).padStart(numWidth)} `, mono ? { dim: true } : { fg: PALETTE.label, bg: lBg }, leftRect);
      text(frame, leftRect.x + numWidth + 1, y, `${sign} `, mono ? { bold: sr.left.kind === 'del' } : { fg: sr.left.kind === 'del' ? PALETTE.diffDelFg : PALETTE.label, bg: lBg, bold: sr.left.kind === 'del' }, leftRect);
      drawHighlightedText(frame, leftRect.x + prefixW, y, halfW - prefixW, sr.left.text, ext, lBg, mono, leftRect);
    }

    text(frame, rect.x + halfW + 1, y, '│', mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.canvas }, rowRect);

    const rightRect: Rect = { x: rightX, y, columns: rightW, rows: 1 };
    const rBg: Color = !sr.right ? PALETTE.well : sr.right.kind === 'add' ? PALETTE.diffAddBg : PALETTE.canvas;
    if (!mono) paint(frame, rightRect, { bg: rBg });
    if (sr.right) {
      const sign = sr.right.kind === 'add' ? '+' : ' ';
      text(frame, rightRect.x, y, `${String(sr.right.no).padStart(numWidth)} `, mono ? { dim: true } : { fg: PALETTE.label, bg: rBg }, rightRect);
      text(frame, rightRect.x + numWidth + 1, y, `${sign} `, mono ? { bold: sr.right.kind === 'add' } : { fg: sr.right.kind === 'add' ? PALETTE.string : PALETTE.label, bg: rBg, bold: sr.right.kind === 'add' }, rightRect);
      drawHighlightedText(frame, rightRect.x + prefixW, y, rightW - prefixW, sr.right.text, ext, rBg, mono, rightRect);
    }
  }
  return splitRows.length;
}
