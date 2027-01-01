import { inset, type Frame, type Key, type KeyHelpEntry, type Rect } from 'tui';
import { launchDashboardUrl } from '../home.ts';
import { drawViewDialog, pressViewKey } from '../interactive-host.ts';
import { playbookMarkdown, type LiveLookupScopeInfo } from '../interactive-models.ts';
import { PLAYBOOKS, type PlaybookGuide } from '../playbooks.ts';
import type { WizardEnvironment } from '../programs.ts';
import { createReconcileView, type ReconcileViewContext } from '../reconcile-tui.ts';
import { hint, StraddleListbox, StraddleMarkdown, type ShellToast } from '../tui-shell.ts';
import type { ReconcileHost } from './types.ts';

export interface InvestigateViewContext extends ReconcileHost {
  readonly env: NodeJS.ProcessEnv;
  readonly environment: WizardEnvironment;
  readonly mono: boolean;
  // The inline Inspector is showing, so the body leaves the details to it.
  readonly inspectorOpen?: boolean;
  readonly platformScope?: LiveLookupScopeInfo;
  readonly openUrl?: (url: string) => boolean | void;
  readonly onToast: (toast: ShellToast) => void;
}

export interface InvestigateViewController {
  selectPlaybook(id?: string): void;
  openReconcile(): void;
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

const LIST = 'investigate-playbooks';
const RECONCILE: PlaybookGuide['id'] = 'playbook.reconcile-payments';
const PLAYBOOK_KEYS = [hint('F4', 'Ask'), hint('F7', 'Inspector'), hint('?', 'Keys')];
const RECONCILE_KEYS = [hint('R', 'Reconcile'), ...PLAYBOOK_KEYS];

function reconcileContext({ env, environment, mono, platformScope, openUrl, onToast, ...host }: InvestigateViewContext): ReconcileViewContext {
  return {
    mono, environment, scope: platformScope,
    preview: host.previewReconcile, execute: host.executeReconcile, previewSync: host.previewReconcileSync, executeSync: host.executeReconcileSync,
    openDashboard(url) {
      const opened = launchDashboardUrl({ env, openUrl }, url);
      onToast(opened ? { text: 'Opened in Dashboard', tone: 'success' } : { text: 'Open the Dashboard link above in your browser', tone: 'warning' });
    },
  };
}

export function createInvestigateViewController(): InvestigateViewController {
  let selectedId: string = PLAYBOOKS[0]!.id;
  // Reconcile is open in place of the playbooks.
  let reconciling = false;
  const reconcile = createReconcileView();

  const currentGuide = (): PlaybookGuide => PLAYBOOKS.find(guide => guide.id === selectedId) ?? PLAYBOOKS[0]!;
  const openReconcile = () => {
    selectedId = RECONCILE;
    reconciling = true;
  };

  const drawPlaybooks = (frame: Frame, rect: Rect, { mono, inspectorOpen }: InvestigateViewContext) => {
    const showInlineGuide = rect.rows >= 12 && !inspectorOpen;
    const listRows = showInlineGuide ? Math.min(PLAYBOOKS.length, Math.floor(rect.rows * 0.48)) : rect.rows;
    StraddleListbox(frame, { ...rect, rows: listRows }, {
      id: LIST, label: 'Playbooks', value: '', highlighted: selectedId, autoFocus: true,
      items: PLAYBOOKS.map(({ id, title }) => ({ value: id, label: title })),
      onHighlight: value => { selectedId = value; },
      // A click only selects, so the guide can be read first.
      onValueChange: (value, { key }) => {
        selectedId = value;
        if (key && value === RECONCILE) openReconcile();
      },
    });
    if (!showInlineGuide) return;
    const guide = currentGuide();
    const y = rect.y + listRows + 1;
    StraddleMarkdown(frame, { ...rect, y, rows: Math.max(1, rect.y + rect.rows - y) }, {
      id: 'investigate-playbook-viewer', label: guide.title, source: playbookMarkdown(guide), mono,
    });
  };

  const handleReconcileKey = (key: Key, ctx: InvestigateViewContext): boolean => {
    if (key.name !== 'escape') return pressViewKey(reconcile, key, reconcileContext(ctx));
    reconciling = reconcile.leave('escape');
    return true;
  };

  return {
    selectPlaybook(id = selectedId) {
      if (!PLAYBOOKS.some(guide => guide.id === id)) return;
      if (reconciling && reconcile.leave('navigate')) return;
      selectedId = id;
      reconciling = false;
    },
    openReconcile,
    focusTarget: () => reconciling ? reconcile.focusTarget() : LIST,
    footerEntries() {
      if (reconciling) return reconcile.footerEntries();
      return selectedId === RECONCILE ? RECONCILE_KEYS : PLAYBOOK_KEYS;
    },
    inspectorTitle: () => `Inspector · ${currentGuide().title}`,
    escapeLabel: () => reconciling ? reconcile.escapeLabel() : undefined,

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const pad = rect.rows >= 14 ? 1 : 0;
      const inner = inset({ ...rect, y: rect.y + pad, rows: rect.rows - pad }, [0, rect.columns >= 60 ? 2 : 1]);
      if (reconciling) reconcile.render(frame, inner, reconcileContext(ctx));
      else drawPlaybooks(frame, inner, ctx);
    },

    renderInspector(frame, rect, { mono }) {
      if (rect.columns < 8 || rect.rows < 1) return;
      StraddleMarkdown(frame, rect, { id: 'investigate-inspector', label: 'Inspector', source: playbookMarkdown(currentGuide()), surface: 'card', mono });
    },

    dialogOpen: () => reconciling && reconcile.dialogOpen(),
    renderDialog(frame, bounds, ctx) {
      if (reconciling) drawViewDialog(frame, bounds, reconcile, reconcileContext(ctx), ctx.mono);
    },

    handleKey(key, ctx) {
      if (key.event !== 'press') return false;
      if (reconciling) return handleReconcileKey(key, ctx);
      if (selectedId !== RECONCILE || key.ctrl || key.alt || key.name !== 'char' || key.text.toLowerCase() !== 'r') return false;
      openReconcile();
      return true;
    },
  };
}
