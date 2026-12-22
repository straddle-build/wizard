import { Button, drawBox, inset, paint, text, truncate, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import type { SavedWorkSummary } from '../home.ts';
import type { WizardEnvironment } from '../programs.ts';
import { StraddleButton, StraddleListbox } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import { drawNoirHero } from '../workspace-art.ts';
import type { WorkbenchRepoSnapshot } from './types.ts';

export type HomeActionId = 'build' | 'quickstart' | 'resume' | 'migrate' | 'add' | 'audit' | 'investigate' | 'outcomes' | 'setup' | 'draft' | 'sandbox-key';

export interface HomeViewContext {
  readonly snapshot: WorkbenchRepoSnapshot | null;
  readonly savedWork: SavedWorkSummary;
  readonly environment: WizardEnvironment;
  readonly agentSummary: string;
  readonly mono: boolean;
  readonly onAction: (action: HomeActionId) => void;
}

interface LedgerRow { readonly id: HomeActionId; readonly key: string; readonly shortLabel: string; readonly wideLabel: string; readonly hint: string }

const BASE_LEDGER: readonly LedgerRow[] = [
  { id: 'migrate', key: 'M', shortLabel: 'Migrate', wideLabel: 'Migrate or adopt', hint: 'Add Straddle alongside a provider or adopt existing code' },
  { id: 'add', key: 'A', shortLabel: 'Add a feature', wideLabel: 'Add a feature', hint: 'Charges, payouts, Bridge, paykeys, Embed, webhooks, returns' },
  { id: 'audit', key: 'C', shortLabel: 'Audit & review', wideLabel: 'Audit & review', hint: 'Audit, payment review, SDK upgrade, or Go Live' },
  { id: 'investigate', key: 'I', shortLabel: 'Investigate', wideLabel: 'Investigate', hint: '7 offline playbooks and guided live payment lookup' },
  { id: 'outcomes', key: 'O', shortLabel: 'Test outcomes', wideLabel: 'Test outcomes', hint: 'Verify approved plan or try optional Sandbox outcomes' },
  { id: 'setup', key: 'U', shortLabel: 'Setup & MCP', wideLabel: 'Setup & MCP', hint: '9 clients, MCP config, plugin install, and Sandbox key' },
];

export interface HomeViewController {
  render(frame: Frame, rect: Rect, ctx: HomeViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: HomeViewContext): void;
  handleKey(key: Key, ctx: HomeViewContext): boolean;
  focusTarget(): string;
}

function ledgerRowsFor(ctx: HomeViewContext): LedgerRow[] {
  const rows: LedgerRow[] = [];
  if (ctx.snapshot && ctx.savedWork.kind !== 'none') {
    const resumeHint = ctx.savedWork.kind === 'receipt'
      ? ctx.savedWork.label
      : ctx.savedWork.kind === 'open-plan'
        ? `${ctx.savedWork.label} · opens Draft`
        : `${ctx.savedWork.label} · read-only notice`;
    rows.push({ id: 'resume', key: 'R', shortLabel: 'Resume', wideLabel: 'Resume', hint: resumeHint });
  }
  rows.push(...BASE_LEDGER);
  return rows;
}

function formatLedgerLabel(row: LedgerRow, columns: number): string {
  const compact = columns < 54;
  const lead = compact ? `${row.key} ${row.shortLabel}` : `${row.key}  ${row.wideLabel}`;
  if (columns < 70) return truncate(lead, Math.max(1, columns - 2));
  const padded = lead.padEnd(21);
  return truncate(`${padded} ${row.hint}`, Math.max(1, columns - 2));
}

interface StageCardOptions {
  readonly id: string; readonly title: string; readonly subtitle: string; readonly cta: string;
  readonly primary: boolean; readonly mono: boolean; readonly onPress: () => void;
}

function drawStageCard(frame: Frame, rect: Rect, opts: StageCardOptions) {
  const styles = createStraddleStyles(opts.mono);
  Button.Root(frame, { id: opts.id, label: opts.title, onPress: opts.onPress }, root => {
    Button.Content(root, rect, part => {
      const focused = part.focused;
      const bg = focused ? PALETTE.chosen : PALETTE.card;
      if (!opts.mono) paint(frame, rect, { bg });
      const inner = drawBox(frame.cells, rect, {
        border: focused ? 'heavy' : 'rounded',
        style: frame.styles.style(focused ? styles.cardFocusBorder : styles.cardBorder),
      });
      const content = inset(inner, [0, inner.columns >= 20 ? 1 : 0]);
      const titleStyle: StyleInput = opts.mono ? (focused ? { inverse: true, bold: true } : { bold: true }) : { fg: PALETTE.paper, bg, bold: true };
      const subStyle: StyleInput = opts.mono ? { dim: true } : { fg: PALETTE.muted, bg };
      const ctaStyle: StyleInput = opts.mono
        ? (focused ? { inverse: true, bold: true } : { bold: opts.primary })
        : focused ? styles.focusPill : opts.primary ? { fg: PALETTE.wizard, bg, bold: true } : { fg: PALETTE.label, bg };
      text(frame, content.x, content.y, truncate(opts.title, content.columns), titleStyle, content);
      if (content.rows >= 2) text(frame, content.x, content.y + 1, truncate(opts.subtitle, content.columns), subStyle, content);
      if (content.rows >= 3) text(frame, content.x, content.y + 2, truncate(opts.cta, content.columns), ctaStyle, content);
    });
  });
}

export function createHomeViewController(): HomeViewController {
  let highlighted: HomeActionId = 'migrate';

  return {
    focusTarget: () => 'home-ledger',

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const styles = createStraddleStyles(ctx.mono);
      const padX = rect.columns >= 60 ? 2 : 1;
      const inner = inset(rect, [0, padX]);
      const rows = ledgerRowsFor(ctx);
      if (!rows.some(row => row.id === highlighted)) highlighted = rows[0]!.id;

      const gap = inner.columns >= 50 ? 2 : 1;
      const card1W = Math.floor((inner.columns - gap) * 0.58);
      const card2W = Math.max(10, inner.columns - gap - card1W);
      const card1X = inner.x;
      const card2X = inner.x + card1W + gap;

      // Below or at 14 body rows (40x12 = 8 rows, 60x18 = 14 rows), use a single compact button row so all 6 operational rows fit.
      if (rect.rows <= 14) {
        let y = inner.y;
        const headerRows = rect.rows >= 12 ? 2 : 0;
        if (headerRows > 0) {
          drawNoirHero(frame, { x: inner.x, y, columns: inner.columns, rows: headerRows }, { bg: PALETTE.canvas, mono: ctx.mono });
          y += headerRows + 1;
        }
        const buildLabel = card1W >= 24 ? '1 BUILD INTEGRATION' : '1 Build integration';
        const qsLabel = card2W >= 16 ? '2 QUICKSTART' : '2 Quickstart';
        StraddleButton(frame, { x: card1X, y, columns: card1W, rows: 1 }, { id: 'home-card-build', label: buildLabel, primary: true, mono: ctx.mono, onPress: () => ctx.onAction('build') });
        StraddleButton(frame, { x: card2X, y, columns: card2W, rows: 1 }, { id: 'home-card-quickstart', label: qsLabel, mono: ctx.mono, onPress: () => ctx.onAction('quickstart') });
        y += rect.rows >= 11 ? 2 : 1;
        const listRows = Math.max(1, inner.y + inner.rows - y);
        const items = rows.map(row => ({ value: row.id, label: formatLedgerLabel(row, inner.columns) }));
        StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: listRows }, {
          id: 'home-ledger',
          label: 'Operations',
          items,
          value: '',
          highlighted,
          autoFocus: true,
          onHighlight: value => { highlighted = value as HomeActionId; },
          onValueChange: value => ctx.onAction(value as HomeActionId),
        });
        return;
      }

      const ledgerBudget = rows.length + 1;
      const cardRows = rect.rows >= 26 ? 5 : 4;
      const spacerCount = rect.rows >= 24 ? 2 : 1;
      const heroRows = Math.min(12, Math.max(0, rect.rows - cardRows - ledgerBudget - spacerCount));
      let y = inner.y;

      if (heroRows >= 3) {
        drawNoirHero(frame, { x: inner.x, y, columns: inner.columns, rows: heroRows }, {
          bg: PALETTE.canvas,
          mono: ctx.mono,
        });
        y += heroRows + (rect.rows >= 24 ? 1 : 0);
      }

      const projectNote = ctx.snapshot
        ? `Inspected: ${sanitizeOneLine(ctx.snapshot.facts.language.value)} · ${sanitizeOneLine(ctx.snapshot.facts.framework.value)}`
        : 'Plan, build, test, and go-live in this project';
      drawStageCard(frame, { x: card1X, y, columns: card1W, rows: cardRows }, {
        id: 'home-card-build',
        title: '1 BUILD INTEGRATION',
        subtitle: projectNote,
        cta: ctx.environment === 'production' ? 'Sandbox only · asks before switching' : 'Enter / 1 · Inspects after consent',
        primary: true,
        mono: ctx.mono,
        onPress: () => ctx.onAction('build'),
      });
      drawStageCard(frame, { x: card2X, y, columns: card2W, rows: cardRows }, {
        id: 'home-card-quickstart',
        title: '2 QUICKSTART',
        subtitle: 'Isolated Sandbox example app',
        cta: 'No repo scan · separate folder',
        primary: false,
        mono: ctx.mono,
        onPress: () => ctx.onAction('quickstart'),
      });
      y += cardRows + 1;

      if (y < inner.y + inner.rows) {
        text(frame, inner.x, y, 'OPERATIONS', styles.label, inner);
        y += 1;
      }
      const listRows = Math.max(1, inner.y + inner.rows - y);
      const items = rows.map(row => ({ value: row.id, label: formatLedgerLabel(row, inner.columns) }));
      StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: listRows }, {
        id: 'home-ledger',
        label: 'Operations',
        items,
        value: '',
        highlighted,
        autoFocus: true,
        onHighlight: value => { highlighted = value as HomeActionId; },
        onValueChange: value => ctx.onAction(value as HomeActionId),
      });
    },

    renderInspector(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 1) return;
      const styles = createStraddleStyles(ctx.mono);
      const lines: { text: string; style: StyleInput }[] = [
        { text: 'PROJECT', style: styles.heading },
        ...(ctx.snapshot
          ? [
            { text: ctx.snapshot.root, style: styles.panel },
            { text: `${ctx.snapshot.facts.language.value} · ${ctx.snapshot.facts.framework.value}`, style: styles.panelMuted },
            { text: ctx.snapshot.facts.straddleSdk ? `SDK: ${ctx.snapshot.facts.straddleSdk.package}` : 'SDK: none declared', style: styles.panelMuted },
          ]
          : [
            { text: 'No project inspected yet', style: styles.panel },
            { text: 'Day-0 Home never scans files automatically.', style: styles.panelMuted },
            { text: 'Press F2 to inspect a directory.', style: styles.panelMuted },
          ]),
        { text: '', style: styles.panel },
        { text: 'CODING AGENT', style: styles.heading },
        { text: ctx.agentSummary, style: styles.panel },
        { text: 'Press F5 to switch coding agent.', style: styles.panelMuted },
        { text: '', style: styles.panel },
        { text: 'ENVIRONMENT', style: styles.heading },
        { text: ctx.environment === 'production' ? 'PRODUCTION · live account, read-only' : 'SANDBOX · test data', style: ctx.environment === 'production' ? styles.badge('warning', PALETTE.card) : styles.panel },
        { text: 'Press F10 to switch for this session.', style: styles.panelMuted },
      ];
      if (ctx.snapshot && ctx.savedWork.kind !== 'none') {
        lines.push(
          { text: '', style: styles.panel },
          { text: 'SAVED WORK', style: styles.heading },
          { text: ctx.savedWork.label, style: styles.panel },
        );
      }
      for (let i = 0; i < Math.min(rect.rows, lines.length); i++) {
        const entry = lines[i]!;
        if (!entry.text) continue;
        text(frame, rect.x, rect.y + i, truncate(sanitizeOneLine(entry.text), rect.columns), entry.style, rect);
      }
    },

    handleKey(key, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
      const ch = key.text.toLowerCase();
      if (ch === '1') { ctx.onAction('build'); return true; }
      if (ch === '2') { ctx.onAction('quickstart'); return true; }
      if (ch === 'r' && ctx.snapshot && ctx.savedWork.kind !== 'none') { ctx.onAction('resume'); return true; }
      if (ch === 'm') { ctx.onAction('migrate'); return true; }
      if (ch === 'a') { ctx.onAction('add'); return true; }
      if (ch === 'c') { ctx.onAction('audit'); return true; }
      if (ch === 'i') { ctx.onAction('investigate'); return true; }
      if (ch === 'o') { ctx.onAction('outcomes'); return true; }
      if (ch === 'u') { ctx.onAction('setup'); return true; }
      if (ch === 'd') { ctx.onAction('draft'); return true; }
      if (ch === 'k') { ctx.onAction('sandbox-key'); return true; }
      return false;
    },
  };
}
