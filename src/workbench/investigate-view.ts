import { inset, text, truncate, type Frame, type Key, type KeyHelpEntry, type Rect, type TableColumn } from 'tui';
import { launchDashboardUrl } from '../home.ts';
import { drawViewDialog, pressViewKey } from '../interactive-host.ts';
import { playbookMarkdown, type LiveLookupScopeInfo } from '../interactive-models.ts';
import { PLAYBOOKS, RECONCILE_PLAYBOOK, type PlaybookGuide } from '../playbooks.ts';
import type { WizardEnvironment } from '../programs.ts';
import { createReconcileView, type ReconcileViewContext } from '../reconcile-tui.ts';
import { hint, StraddleMarkdown, StraddleTable, type ShellToast } from '../tui-shell.ts';
import { createStraddleStyles } from '../tui-theme.ts';
import type { ReconcileHost } from './types.ts';

export interface InvestigateViewContext extends ReconcileHost {
  readonly env: NodeJS.ProcessEnv;
  readonly environment: WizardEnvironment;
  readonly mono: boolean;
  readonly platformScope?: LiveLookupScopeInfo;
  readonly openUrl?: (url: string) => boolean | void;
  readonly onToast: (toast: ShellToast) => void;
}

export interface InvestigateViewController {
  // Does what Enter does on the playbook's row.
  openPlaybook(id: PlaybookGuide['id']): void;
  showPlaybooks(): void;
  // The guide fills the tab, so the Inspector would only repeat it.
  guideOpen(): boolean;
  focusTarget(): string;
  footerEntries(): readonly KeyHelpEntry[];
  inspectorTitle(): string;
  // Where Esc goes inside the tab, when it does not leave it.
  escapeLabel(): string | undefined;
  render(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  dialogOpen(): boolean;
  // Drawn by the shell after its own layers, so the dialog keeps every key.
  renderDialog(frame: Frame, bounds: Rect, ctx: InvestigateViewContext): void;
  handleKey(key: Key, ctx: InvestigateViewContext): boolean;
}

const TABLE = 'investigate-playbooks';
const GUIDE = 'investigate-guide';
const TABLE_KEYS = [hint('enter', 'Open'), hint('F4', 'Ask'), hint('F7', 'Inspector'), hint('?', 'Keys')];
const GUIDE_KEYS = [hint('F4', 'Ask'), hint('?', 'Keys')];

interface PlaybookColumn {
  readonly column: TableColumn & { readonly width: number };
  readonly minColumns: number;
  readonly cell: (guide: PlaybookGuide) => string;
}

const PLAYBOOK_COLUMNS: readonly PlaybookColumn[] = [
  { column: { label: 'Playbook', width: 41 }, minColumns: 0, cell: ({ title }) => title },
  { column: { label: 'Covers', width: 25 }, minColumns: 74, cell: ({ covers }) => covers },
  { column: { label: 'Action', width: 6 }, minColumns: 48, cell: ({ id }) => id === RECONCILE_PLAYBOOK ? 'Run' : 'Guide' },
];

function reconcileContext({ env, environment, mono, platformScope, openUrl, onToast, ...host }: InvestigateViewContext): ReconcileViewContext {
  return {
    mono, environment, scope: platformScope,
    preview: host.previewReconcile, execute: host.executeReconcile, previewSync: host.previewReconcileSync, executeSync: host.executeReconcileSync,
    openDashboard(url, selection) {
      const opened = launchDashboardUrl({ env, openUrl }, url);
      onToast(opened
        ? { text: selection, short: 'Opened. F7 account', tone: 'success' }
        : { text: 'No browser opened. F7 shows the link.', short: 'No browser. F7 URL', tone: 'warning' });
    },
  };
}

// The last column belongs to the scrollbar.
const guideSource = (guide: PlaybookGuide, { columns }: Rect) => playbookMarkdown(guide, columns - 1);

function drawGuide(frame: Frame, rect: Rect, guide: PlaybookGuide, mono: boolean) {
  const top = rect.rows >= 12 ? 2 : 0;
  if (top) text(frame, rect.x, rect.y, truncate(guide.title, rect.columns), createStraddleStyles(mono).heading, rect);
  StraddleMarkdown(frame, { ...rect, y: rect.y + top, rows: rect.rows - top }, {
    id: GUIDE, label: guide.title, source: guideSource(guide, rect), autoFocus: true, mono,
  });
}

export function createInvestigateViewController(): InvestigateViewController {
  let selected = PLAYBOOKS[0]!;
  let screen: 'playbooks' | 'guide' | 'reconcile' = 'playbooks';
  const reconcile = createReconcileView();

  const select = (id: string) => { selected = PLAYBOOKS.find(guide => guide.id === id) ?? selected; };
  // A reconcile that is still running stays in view until Esc stops it.
  const stays = (next: typeof screen) => screen === 'reconcile' && next !== screen && reconcile.leave('navigate');
  const openPlaybook = (id: string) => {
    const next = id === RECONCILE_PLAYBOOK ? 'reconcile' : 'guide';
    if (stays(next)) return;
    select(id);
    screen = next;
  };

  const drawPlaybooks = (frame: Frame, rect: Rect) => {
    const columns = PLAYBOOK_COLUMNS.filter(({ minColumns }) => rect.columns >= minColumns);
    StraddleTable(frame, { ...rect, rows: Math.min(rect.rows, PLAYBOOKS.length + 1) }, {
      id: TABLE, label: 'Playbooks', value: '', highlighted: selected.id, autoFocus: true,
      columns: columns.map(({ column }) => ({ ...column, width: Math.min(column.width, rect.columns) })),
      rows: PLAYBOOKS.map(guide => ({ value: guide.id, cells: columns.map(({ cell }) => cell(guide)) })),
      onHighlight: select,
      // A click only selects, so the guide can be read in the Inspector first.
      onValueChange: (id, { key }) => key && !key.mouse ? openPlaybook(id) : select(id),
    });
  };

  const handleReconcileKey = (key: Key, ctx: InvestigateViewContext): boolean => {
    if (key.name !== 'escape') return pressViewKey(reconcile, key, reconcileContext(ctx));
    if (!reconcile.leave('escape')) screen = 'playbooks';
    return true;
  };

  return {
    openPlaybook,
    showPlaybooks() { if (!stays('playbooks')) screen = 'playbooks'; },
    guideOpen: () => screen === 'guide',
    focusTarget: () => screen === 'reconcile' ? reconcile.focusTarget() : screen === 'guide' ? GUIDE : TABLE,
    footerEntries: () => screen === 'reconcile' ? reconcile.footerEntries() : screen === 'guide' ? GUIDE_KEYS : TABLE_KEYS,
    inspectorTitle: () => `Inspector · ${screen === 'reconcile' ? selected.title : 'Guide'}`,
    escapeLabel: () => screen === 'reconcile' ? reconcile.escapeLabel() : screen === 'guide' ? 'Playbooks' : undefined,

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const pad = rect.rows >= 14 ? 1 : 0;
      const inner = inset({ ...rect, y: rect.y + pad, rows: rect.rows - pad }, [0, rect.columns >= 60 ? 2 : 1]);
      if (screen === 'reconcile') reconcile.render(frame, inner, reconcileContext(ctx));
      else if (screen === 'guide') drawGuide(frame, inner, selected, ctx.mono);
      else drawPlaybooks(frame, inner);
    },

    renderInspector(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 1) return;
      if (screen === 'reconcile') reconcile.renderInspector?.(frame, rect, reconcileContext(ctx));
      else StraddleMarkdown(frame, rect, { id: 'investigate-inspector', label: 'Inspector', source: guideSource(selected, rect), surface: 'card', mono: ctx.mono });
    },

    dialogOpen: () => screen === 'reconcile' && reconcile.dialogOpen(),
    renderDialog(frame, bounds, ctx) {
      if (screen === 'reconcile') drawViewDialog(frame, bounds, reconcile, reconcileContext(ctx), ctx.mono);
    },

    handleKey(key, ctx) {
      if (key.event !== 'press') return false;
      if (screen === 'reconcile') return handleReconcileKey(key, ctx);
      if (screen !== 'guide' || key.name !== 'escape') return false;
      screen = 'playbooks';
      return true;
    },
  };
}
