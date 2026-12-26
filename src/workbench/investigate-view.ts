import { inset, type Frame, type Key, type KeyHelpEntry, type Rect, type TableColumn } from 'tui';
import { launchDashboardUrl } from '../home.ts';
import { drawViewDialog, pressViewKey } from '../interactive-host.ts';
import {
  playbookMarkdown,
  type LiveLookupPreview, type LiveLookupResult, type LiveLookupScopeInfo, type LiveLookupSubmitPayload, type OutcomeSubmitPayload,
} from '../interactive-models.ts';
import { createLiveLookupView, type LiveLookupViewContext } from '../investigate-tui.ts';
import { createOutcomesView, type OutcomesViewContext } from '../outcomes-tui.ts';
import { PLAYBOOKS, type PlaybookGuide } from '../playbooks.ts';
import type { WizardEnvironment } from '../programs.ts';
import type { ApprovedPlans, OutcomeCatalog } from '../test-scenarios.ts';
import { hint, StraddleMarkdown, StraddleTable, StraddleTabs, type ShellToast } from '../tui-shell.ts';
import type { InvestigateSubTab, WorkbenchRepoSnapshot } from './types.ts';

export interface InvestigateViewContext {
  readonly snapshot?: WorkbenchRepoSnapshot | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly environment: WizardEnvironment;
  readonly mono: boolean;
  // The inline Inspector is showing, so the body leaves the details to it.
  readonly inspectorOpen?: boolean;
  readonly platformScope?: LiveLookupScopeInfo;
  readonly outcomeCatalog?: OutcomeCatalog;
  readonly approvedPlans?: ApprovedPlans;
  readonly previewLiveLookup?: (payload: LiveLookupSubmitPayload) => LiveLookupPreview;
  readonly executeLiveLookup?: (payload: LiveLookupSubmitPayload) => Promise<LiveLookupResult>;
  readonly openUrl?: (url: string) => boolean | void;
  // An approved read, when `executeLiveLookup` is not there to show it in place.
  readonly onLaunchLiveLookup: (payload?: LiveLookupSubmitPayload) => void;
  // Already approved in the view. Without a payload, the guided Test asks for everything.
  readonly onLaunchOutcomes: (payload?: OutcomeSubmitPayload) => void;
  readonly onRequireSandbox?: (taskLabel: string, proceed: () => void) => void;
  readonly onToast?: (toast: ShellToast) => void;
}

export interface InvestigateViewController {
  subTab(): InvestigateSubTab;
  setSubTab(next: InvestigateSubTab): void;
  selectPlaybook(id: string): void;
  focusTarget(): string;
  // The keys of the open sub-tab, for the footer.
  footerEntries(): readonly KeyHelpEntry[];
  inspectorTitle(): string;
  render(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  dialogOpen(): boolean;
  // Drawn by the shell after its own layers, so the dialog keeps every key.
  renderDialog(frame: Frame, bounds: Rect, ctx: InvestigateViewContext): void;
  handleKey(key: Key, ctx: InvestigateViewContext): boolean;
}

const SUB_TABS: readonly { readonly value: InvestigateSubTab; readonly label: string }[] = [
  { value: 'playbooks', label: `Playbooks (${PLAYBOOKS.length})` },
  { value: 'live', label: 'Live Lookup' },
  { value: 'outcomes', label: 'Outcomes' },
];

const FOOTERS = {
  playbooks: [hint('S', 'Sub-tab'), hint('F4', 'Ask'), hint('F7', 'Inspector'), hint('?', 'Keys')],
  live: [hint('enter', 'Next'), hint('L', 'Preview'), hint('S', 'Sub-tab'), hint('F10', 'Environment'), hint('?', 'Keys')],
  liveTyping: [hint('enter', 'Preview'), hint('Tab', 'Next field'), hint('F10', 'Environment'), hint('F1', 'Keys')],
  liveResult: [hint('N', 'New lookup'), hint('S', 'Sub-tab'), hint('F7', 'Inspector'), hint('?', 'Keys')],
  outcomes: [hint('enter', 'Try'), hint('R', 'Required'), hint('W', 'Own words'), hint('S', 'Sub-tab'), hint('F7', 'Inspector')],
};

// The guide below the table leads with the question, so the table asks it only where the words have room.
const TITLE_COLUMNS = 41;
const QUESTION_MIN_COLUMNS = 60;

export function createInvestigateViewController(): InvestigateViewController {
  let sub: InvestigateSubTab = 'playbooks';
  let selectedPlaybookId: string = PLAYBOOKS[0]!.id;
  const live = createLiveLookupView();
  const outcomes = createOutcomesView();

  const liveContext = (ctx: InvestigateViewContext): LiveLookupViewContext => ({
    mono: ctx.mono, environment: ctx.environment, scope: ctx.platformScope, preview: ctx.previewLiveLookup, execute: ctx.executeLiveLookup,
    onSubmit: ctx.onLaunchLiveLookup,
    openDashboard(url) {
      const opened = launchDashboardUrl({ env: ctx.env ?? process.env, openUrl: ctx.openUrl }, url);
      ctx.onToast?.(opened ? { text: 'Opened in Dashboard', tone: 'success' } : { text: 'Open the Dashboard link above in your browser', tone: 'warning' });
    },
  });
  const outcomesContext = (ctx: InvestigateViewContext): OutcomesViewContext => ({
    mono: ctx.mono, environment: ctx.environment, plans: ctx.approvedPlans, catalog: ctx.outcomeCatalog, inspectorOpen: ctx.inspectorOpen,
    onSubmit: ctx.onLaunchOutcomes,
    onBlocked: reason => ctx.onToast?.({ text: reason, tone: 'warning' }),
    ...(ctx.onRequireSandbox ? { requireSandbox: proceed => ctx.onRequireSandbox!('Test outcomes', proceed) } : {}),
  });

  const currentGuide = (): PlaybookGuide =>
    PLAYBOOKS.find(guide => guide.id === selectedPlaybookId) ?? PLAYBOOKS[0]!;

  const cycleSubTab = () => {
    const idx = SUB_TABS.findIndex(item => item.value === sub);
    sub = SUB_TABS[(idx + 1) % SUB_TABS.length]!.value;
  };

  return {
    subTab: () => sub,
    setSubTab(next) { sub = next; },
    selectPlaybook(id) {
      if (PLAYBOOKS.some(guide => guide.id === id)) {
        selectedPlaybookId = id;
        sub = 'playbooks';
      }
    },
    focusTarget: () => sub === 'playbooks' ? 'investigate-playbooks-table' : sub === 'live' ? live.focusTarget() : outcomes.focusTarget(),
    footerEntries: () => sub !== 'live' ? FOOTERS[sub] : live.typing() ? FOOTERS.liveTyping
      : live.focusTarget() === 'lookup-result' ? FOOTERS.liveResult : FOOTERS.live,
    inspectorTitle: () => `Inspector · ${sub === 'playbooks' ? currentGuide().title : sub === 'live' ? 'Live Lookup' : 'Outcomes'}`,

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      let y = inner.y;

      StraddleTabs(frame, { x: inner.x, y, columns: inner.columns, rows: 1 }, {
        id: 'investigate-sub-tabs',
        items: SUB_TABS,
        value: sub,
        onValueChange: value => { sub = value as InvestigateSubTab; },
      });
      y += inner.rows >= 10 ? 2 : 1;

      const bodyRect: Rect = { x: inner.x, y, columns: inner.columns, rows: Math.max(1, inner.y + inner.rows - y) };
      if (sub === 'live') { live.render(frame, bodyRect, liveContext(ctx)); return; }
      if (sub === 'outcomes') { outcomes.render(frame, bodyRect, outcomesContext(ctx)); return; }

      const showInlineGuide = bodyRect.rows >= 12 && !ctx.inspectorOpen;
      const tableRows = showInlineGuide ? Math.min(PLAYBOOKS.length + 1, Math.floor(bodyRect.rows * 0.48)) : bodyRect.rows;
      const wide = bodyRect.columns >= TITLE_COLUMNS + QUESTION_MIN_COLUMNS;
      const columns: TableColumn[] = wide ? [{ label: 'Playbook', width: TITLE_COLUMNS }, { label: 'Question answered' }] : [{ label: 'Playbook' }];
      StraddleTable(frame, { ...bodyRect, rows: tableRows }, {
        id: 'investigate-playbooks-table',
        label: 'Offline payment playbooks',
        columns,
        rows: PLAYBOOKS.map(({ id, title, answers }) => ({ value: id, cells: wide ? [title, answers] : [title] })),
        value: '',
        highlighted: selectedPlaybookId,
        autoFocus: true,
        onHighlight: value => { selectedPlaybookId = value; },
        onValueChange: value => { selectedPlaybookId = value; },
      });

      if (showInlineGuide) {
        const viewerY = bodyRect.y + tableRows + 1;
        StraddleMarkdown(frame, { ...bodyRect, y: viewerY, rows: Math.max(1, bodyRect.y + bodyRect.rows - viewerY) }, {
          id: 'investigate-playbook-viewer', label: currentGuide().title, source: playbookMarkdown(currentGuide()), mono: ctx.mono,
        });
      }
    },

    renderInspector(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 1) return;
      if (sub === 'outcomes') { outcomes.renderInspector?.(frame, rect, outcomesContext(ctx)); return; }
      const source = sub === 'playbooks' ? playbookMarkdown(currentGuide()) : [
        '## One read, once',
        'Nothing is read until you confirm the exact `straddle` command. Cancel is selected first.',
        '', '## What you see',
        'Statuses, amounts and dates. Paykeys stay masked. Nothing goes to an agent or a local sync.',
        '', '## Scope',
        'Comes from `straddle setup`. Platform reads name one embedded account.',
      ].join('\n');
      StraddleMarkdown(frame, rect, { id: `investigate-inspector-${sub}`, label: 'Inspector', source, surface: 'card', mono: ctx.mono });
    },

    dialogOpen: () => (sub === 'live' && live.dialogOpen()) || (sub === 'outcomes' && outcomes.dialogOpen()),
    renderDialog(frame, bounds, ctx) {
      if (sub === 'live') drawViewDialog(frame, bounds, live, liveContext(ctx), ctx.mono);
      if (sub === 'outcomes') drawViewDialog(frame, bounds, outcomes, outcomesContext(ctx), ctx.mono);
    },

    handleKey(key, ctx) {
      if (sub === 'live' && pressViewKey(live, key, liveContext(ctx))) return true;
      if (sub === 'outcomes' && pressViewKey(outcomes, key, outcomesContext(ctx))) return true;
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char' || key.text.toLowerCase() !== 's') return false;
      cycleSubTab();
      return true;
    },
  };
}
