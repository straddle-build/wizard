import { Button, drawBox, inset, paint, text, truncate, widthOf, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import type { SavedWorkSummary } from '../home.ts';
import { drawInspectorFacts, type Fact } from '../interactive-host.ts';
import type { WizardEnvironment } from '../programs.ts';
import { fitParts, StraddleButton, StraddleListbox } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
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

interface LedgerRow { readonly id: HomeActionId; readonly key: string; readonly label: string }

const BASE_LEDGER: readonly LedgerRow[] = [
  { id: 'migrate', key: 'M', label: 'Migrate' },
  { id: 'add', key: 'A', label: 'Add feature' },
  { id: 'audit', key: 'C', label: 'Audit & review' },
  { id: 'investigate', key: 'I', label: 'Investigate' },
  { id: 'outcomes', key: 'O', label: 'Outcomes' },
  { id: 'setup', key: 'U', label: 'Setup' },
];
const CARD_KEYS: Readonly<Record<string, HomeActionId>> = { 1: 'build', 2: 'quickstart', d: 'draft', k: 'sandbox-key' };
const CARD_ROWS = 3;

export interface HomeViewController {
  render(frame: Frame, rect: Rect, ctx: HomeViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: HomeViewContext): void;
  handleKey(key: Key, ctx: HomeViewContext): boolean;
  focusTarget(): string;
}

const savedLabel = (saved: Exclude<SavedWorkSummary, { kind: 'none' }>) => saved.kind === 'receipt' ? saved.progress : saved.label;

function ledgerRowsFor({ snapshot, savedWork }: HomeViewContext): readonly LedgerRow[] {
  if (!snapshot || savedWork.kind === 'none') return BASE_LEDGER;
  return [{ id: 'resume', key: 'R', label: `Resume  ${savedLabel(savedWork)}` }, ...BASE_LEDGER];
}

interface StageCard {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly onPress: () => void;
}

function drawStageCard(frame: Frame, rect: Rect, { id, title, detail = '', onPress }: StageCard, mono: boolean) {
  const styles = createStraddleStyles(mono);
  Button.Root(frame, { id, label: title, onPress }, root => {
    Button.Content(root, rect, ({ focused }) => {
      const bg = focused ? PALETTE.chosen : PALETTE.card;
      if (!mono) paint(frame, rect, { bg });
      const inner = inset(drawBox(frame.cells, rect, {
        border: focused ? 'heavy' : 'rounded',
        style: frame.styles.style(focused ? styles.cardFocusBorder : styles.cardBorder),
      }), [0, 1]);
      const titleStyle: StyleInput = mono ? { inverse: focused, bold: true } : { fg: PALETTE.paper, bg, bold: true };
      text(frame, inner.x, inner.y, title, titleStyle, inner);
      const value = fitParts(detail, inner.columns - widthOf(title) - 2);
      text(frame, inner.x + inner.columns - widthOf(value), inner.y, value, mono ? { dim: true } : { fg: PALETTE.muted, bg }, inner);
    });
  });
}

// A Workbench too short for cards gets one row of buttons, so all of its operations stay in sight.
function drawStageButtons(frame: Frame, rects: readonly [Rect, Rect], cards: readonly [StageCard, StageCard], mono: boolean) {
  cards.forEach(({ id, title, onPress }, i) => StraddleButton(frame, { ...rects[i]!, rows: 1 }, { id, label: title, primary: i === 0, mono, onPress }));
}

function buildDetail({ environment, snapshot }: HomeViewContext): string | undefined {
  if (environment === 'production') return 'Sandbox only';
  return snapshot ? `${snapshot.facts.language.value} · ${snapshot.facts.framework.value}` : undefined;
}

// Draws the title and the two ways to start, and returns the room left for the operations.
function drawStage(frame: Frame, area: Rect, operations: number, ctx: HomeViewContext): Rect {
  const cards: readonly [StageCard, StageCard] = [
    { id: 'home-card-build', title: '1 Build', detail: buildDetail(ctx), onPress: () => ctx.onAction('build') },
    { id: 'home-card-quickstart', title: '2 Quickstart', onPress: () => ctx.onAction('quickstart') },
  ];
  const gap = area.columns >= 50 ? 2 : 1;
  const columns = Math.floor((area.columns - gap) * 0.58);
  const rects = (y: number, rows: number): [Rect, Rect] => [
    { x: area.x, y, columns, rows }, { x: area.x + columns + gap, y, columns: area.columns - gap - columns, rows },
  ];
  const below = (y: number): Rect => ({ ...area, y, rows: Math.max(1, area.y + area.rows - y) });

  if (area.rows <= 14) {
    const titleRows = area.rows >= 12 ? 2 : 0;
    if (titleRows) text(frame, area.x, area.y, 'STRADDLE WIZARD', createStraddleStyles(ctx.mono).heading, area);
    drawStageButtons(frame, rects(area.y + titleRows, 1), cards, ctx.mono);
    return below(area.y + titleRows + (area.rows >= 11 ? 2 : 1));
  }

  const heroGap = area.rows >= 24 ? 1 : 0;
  const heroRows = Math.min(14, area.rows - CARD_ROWS - operations - 2 - heroGap);
  drawNoirHero(frame, { ...area, rows: heroRows }, { bg: PALETTE.canvas, mono: ctx.mono });
  const y = area.y + heroRows + heroGap;
  rects(y, CARD_ROWS).forEach((rect, i) => drawStageCard(frame, rect, cards[i]!, ctx.mono));
  return below(y + CARD_ROWS + 1);
}

function homeFacts({ snapshot, savedWork, agentSummary, environment }: HomeViewContext): readonly Fact[] {
  const production = environment === 'production';
  return [
    { label: 'Project', text: snapshot?.root ?? 'None' },
    ...(snapshot ? [{ label: 'SDK', text: snapshot.facts.straddleSdk?.package ?? 'None' }] : []),
    { label: 'Agent', text: agentSummary },
    { label: 'Environment', text: production ? 'Production (read-only)' : 'Sandbox', tone: production ? 'warning' : 'body' },
    ...(snapshot && savedWork.kind !== 'none' ? [{ label: 'Saved', text: savedLabel(savedWork) }] : []),
  ];
}

export function createHomeViewController(): HomeViewController {
  let highlighted: HomeActionId = 'migrate';

  return {
    focusTarget: () => 'home-ledger',

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const area = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      const rows = ledgerRowsFor(ctx);
      if (!rows.some(row => row.id === highlighted)) highlighted = rows[0]!.id;
      const list = drawStage(frame, area, rows.length, ctx);
      StraddleListbox(frame, list, {
        id: 'home-ledger', label: 'Operations', value: '', highlighted, autoFocus: true,
        items: rows.map(row => ({ value: row.id, label: truncate(`${row.key}  ${row.label}`, list.columns - 2) })),
        onHighlight: value => { highlighted = value as HomeActionId; },
        onValueChange: value => ctx.onAction(value as HomeActionId),
      });
    },

    renderInspector: (frame, rect, ctx) => drawInspectorFacts(frame, rect, 'home', homeFacts(ctx), ctx.mono),

    handleKey(key, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
      const pressed = key.text.toLowerCase();
      const action = CARD_KEYS[pressed] ?? ledgerRowsFor(ctx).find(row => row.key.toLowerCase() === pressed)?.id;
      if (action) ctx.onAction(action);
      return action !== undefined;
    },
  };
}
