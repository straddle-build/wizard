import { text, truncate, type Frame, type KeyHelpEntry, type Rect } from 'tui';
import { DASHBOARD_PAYMENTS_URL, safeDashboardResourceId } from './dashboard.ts';
import {
  choiceField, createApproval, drawButtons, drawFields, focusIn, idField, problemField, type ApprovalPrompt, type Field, type InteractiveView,
} from './interactive-host.ts';
import { LOOKUP_SCOPES, type LiveLookupIntegration, type LiveLookupScopeInfo } from './interactive-models.ts';
import type { Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { createRecordBrowser, type RecordBrowser } from './reconcile-browser.ts';
import type { ReconcileMode } from './reconcile-records.ts';
import { drawReconcileInspector, drawReport, environmentLabel, issueNotes, STATUS_TITLES, type Report, type ReportAction } from './reconcile-report-tui.ts';
import type {
  ReconcilePreview, ReconcileRunResult, ReconcileSubmitPayload, ReconcileSyncPayload, ReconcileSyncResult,
} from './reconcile.ts';
import { hint } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';

export interface ReconcileViewContext {
  readonly mono: boolean;
  readonly environment: WizardEnvironment;
  readonly scope?: LiveLookupScopeInfo;
  readonly preview: (payload: ReconcileSubmitPayload) => ReconcilePreview;
  readonly execute: (payload: ReconcileSubmitPayload, signal: AbortSignal) => Promise<ReconcileRunResult>;
  readonly previewSync: (payload: ReconcileSyncPayload) => ReconcilePreview;
  readonly executeSync: (payload: ReconcileSyncPayload, signal: AbortSignal) => Promise<ReconcileSyncResult>;
  readonly openDashboard: (url: string, selection: string) => void;
}

export interface ReconcileView extends InteractiveView<ReconcileViewContext> {
  readonly footerEntries: () => readonly KeyHelpEntry[];
  readonly escapeLabel: () => string;
  // Keep a running operation visible. Only Esc asks it to stop.
  readonly leave: (reason: 'escape' | 'navigate') => boolean;
}

const MODE = 'reconcile-mode';
const EVENT = 'reconcile-event';
const SCOPE = 'reconcile-scope';
const ACCOUNT = 'reconcile-account';
const PREVIEW = 'reconcile-preview';

const MODES: readonly { readonly value: ReconcileMode; readonly label: string }[] = [
  { value: 'all', label: 'All funding events' },
  { value: 'outstanding', label: 'Outstanding payments' },
  { value: 'funding-event', label: 'One funding event' },
];

// ---------- What the view is doing ----------

// The request stays with its report, so a refresh and the run after it keep the approved target.
interface ResultPhase {
  readonly kind: 'result';
  readonly request: ReconcileSubmitPayload;
  readonly result: ReconcileRunResult;
  // There is none when the result has nothing to show.
  readonly records?: RecordBrowser;
  // The refresh that came before this read.
  readonly sync?: ReconcileSyncResult;
}
interface SyncPhase { readonly kind: 'sync'; readonly request: ReconcileSubmitPayload; readonly sync: ReconcileSyncResult }
type ReportPhase = ResultPhase | SyncPhase;
type Phase = { readonly kind: 'form' } | { readonly kind: 'busy'; readonly label: string; readonly stop: () => void } | ReportPhase;

interface ReconcileState {
  mode: ReconcileMode;
  eventId: string;
  picked?: LiveLookupIntegration;
  account: string;
  problem?: string;
  phase: Phase;
  // What the keys act on, and whether it still has to take the focus from what was there before.
  target: string;
  moved: boolean;
  at?: Frame;
  readonly approval: ApprovalPrompt;
}

const failed = (error: unknown) => ({ code: 1, lines: [error instanceof Error ? error.message : String(error)] });

function startBusy(state: ReconcileState, label: string): AbortSignal {
  const abort = new AbortController();
  state.phase = { kind: 'busy', label, stop: () => abort.abort() };
  return abort.signal;
}

function showReport(state: ReconcileState, phase: ReportPhase) {
  state.phase = phase;
  state.moved = true;
  state.at?.redraw();
}

function browse(state: ReconcileState, { mode }: ReconcileSubmitPayload, { groups = [], definitive = false }: ReconcileRunResult): RecordBrowser | undefined {
  // A lone empty list of outstanding payments is nothing to browse.
  if (!groups.some(({ kind, paymentCount }) => kind === 'funding-event' || paymentCount > 0)) return undefined;
  return createRecordBrowser(groups, definitive, mode !== 'all', () => { state.moved = true; });
}

async function reconcile(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload, sync?: ReconcileSyncResult) {
  const signal = startBusy(state, `Reconciling ${environmentLabel(request.environment)} payments…`);
  const read = sync?.code || sync?.partialFailure ? { ...request, partialRefresh: true } : request;
  const result = await ctx.execute(read, signal).catch(failed);
  showReport(state, { kind: 'result', request, result, records: browse(state, request, result), sync });
}

const syncPayload = ({ environment, integrationType, accountId }: ReconcileSubmitPayload): ReconcileSyncPayload => ({ environment, integrationType, accountId });

// A refresh that left something out is shown before anything is reconciled against it.
async function refresh(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload) {
  const signal = startBusy(state, `Refreshing ${environmentLabel(request.environment)} records…`);
  const sync: ReconcileSyncResult = await ctx.executeSync(syncPayload(request), signal).catch(failed);
  if (sync.code !== 0 || sync.partialFailure) showReport(state, { kind: 'sync', request, sync });
  else await reconcile(state, ctx, request, sync);
}

// ---------- Two approvals, and neither starts the other ----------

type Target = Extract<ReconcilePreview, { ok: true }>;

// The CLI separates a store by environment only, so nothing stops two Direct accounts from sharing one.
const sharedStore = ({ scope }: Target) => scope.integrationType === 'direct' ? ["May hold another Direct account's records"] : [];

// The account and the host show only when they are not the usual ones.
const targetNotes = ({ scope, loopback, command }: Target): Note[] => [
  ...(scope.accountId ? [{ label: 'Account', text: scope.accountId }] : []),
  ...(loopback ? [{ label: 'Host', text: loopback, tone: 'warning' } as const] : []),
  { label: 'Runs', text: command },
];

const readNotes = (target: Target): Note[] =>
  [{ label: 'Reads', text: [target.store, 'May create, upgrade or make this file owner-only (0600)', ...sharedStore(target)] }, ...targetNotes(target)];

const refreshNotes = (target: Target): Note[] =>
  [{ label: 'Downloads', text: 'Every payment and funding event' }, { label: 'Saves to', text: [target.store, ...sharedStore(target)] }, ...targetNotes(target)];

function askToReconcile(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload) {
  const checked = ctx.preview(request);
  if (!checked.ok) {
    state.problem = checked.message;
    return;
  }
  state.approval.ask({
    id: 'reconcile-approval', title: `Reconcile ${environmentLabel(request.environment)} payments`, body: readNotes(checked),
    options: ['Cancel', 'Reconcile'],
    onPick(index) {
      state.approval.close();
      if (index === 1) void reconcile(state, ctx, request);
    },
  });
}

function askToRefresh(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload) {
  const checked = ctx.previewSync(syncPayload(request));
  if (!checked.ok) {
    showReport(state, { kind: 'sync', request, sync: { code: 2, lines: [checked.message] } });
    return;
  }
  state.approval.ask({
    id: 'reconcile-sync-approval', title: `Refresh ${environmentLabel(request.environment)} records`, body: refreshNotes(checked),
    options: ['Cancel', 'Refresh'],
    onPick(index) {
      state.approval.close();
      if (index === 1) void refresh(state, ctx, request);
    },
  });
}

// ---------- The form asks only what `straddle setup` has not settled ----------

const scopeOf = ({ picked }: ReconcileState, { scope }: ReconcileViewContext) => scope?.integrationType ?? picked ?? 'direct';

function askedFields(state: ReconcileState, ctx: ReconcileViewContext): readonly string[] {
  const settled = ctx.scope?.integrationType ?? ctx.scope?.error;
  return [
    MODE,
    ...(state.mode === 'funding-event' ? [EVENT] : []),
    ...(settled ? [] : [SCOPE]),
    ...(scopeOf(state, ctx) === 'direct' ? [] : [ACCOUNT]),
  ];
}

// The first ID that is still missing, which takes the focus.
function missingId(state: ReconcileState, asked: readonly string[]): string | undefined {
  if (asked.includes(EVENT) && !state.eventId.trim()) {
    state.at?.focus(EVENT);
    return 'Enter the funding event ID.';
  }
  if (asked.includes(ACCOUNT) && !state.account.trim()) {
    state.at?.focus(ACCOUNT);
    return 'Enter the embedded account ID.';
  }
  return undefined;
}

function previewForm(state: ReconcileState, ctx: ReconcileViewContext) {
  const asked = askedFields(state, ctx);
  state.problem = ctx.scope?.error ?? missingId(state, asked);
  if (state.problem) return;
  askToReconcile(state, ctx, {
    environment: ctx.environment, mode: state.mode, integrationType: scopeOf(state, ctx),
    fundingEventId: asked.includes(EVENT) ? state.eventId.trim() : undefined,
    accountId: asked.includes(ACCOUNT) ? state.account.trim() : undefined,
  });
}

function advance(state: ReconcileState, ctx: ReconcileViewContext, from: string) {
  const asked = askedFields(state, ctx);
  const next = asked[asked.indexOf(from) + 1];
  if (next) state.at?.focus(next);
  else previewForm(state, ctx);
}

function formFields(frame: Frame, styles: StraddleStyles, state: ReconcileState, ctx: ReconcileViewContext): Field[] {
  const next = (from: string) => () => advance(state, ctx, from);
  const drawn: Readonly<Record<string, () => Field>> = {
    [MODE]: () => choiceField(frame, state, {
      id: MODE, label: 'Show', value: state.mode, items: MODES, yields: 2, autoFocus: true, gapAfter: state.mode !== 'funding-event',
      choose: value => { state.mode = value; }, next: next(MODE),
    }),
    [EVENT]: () => idField(frame, state, styles.mono, {
      id: EVENT, label: 'Event ID', name: 'Funding event ID', value: state.eventId, type: value => { state.eventId = value; }, submit: next(EVENT),
    }),
    [SCOPE]: () => choiceField(frame, state, {
      id: SCOPE, label: 'Scope', value: scopeOf(state, ctx), items: LOOKUP_SCOPES, yields: 1, gapAfter: scopeOf(state, ctx) === 'direct',
      choose: value => { state.picked = value; }, next: next(SCOPE),
    }),
    [ACCOUNT]: () => idField(frame, state, styles.mono, {
      id: ACCOUNT, label: 'Account ID', name: 'Embedded account ID', value: state.account, type: value => { state.account = value; }, submit: next(ACCOUNT),
    }),
  };
  return askedFields(state, ctx).map(id => drawn[id]!());
}

function drawForm(frame: Frame, rect: Rect, styles: StraddleStyles, state: ReconcileState, ctx: ReconcileViewContext) {
  drawFields(frame, rect, [
    ...formFields(frame, styles, state, ctx),
    ...problemField(frame, rect.columns, state.problem ?? ctx.scope?.error, styles),
    {
      label: '', rows: 1,
      draw(area) { drawButtons(frame, area, styles.mono, [{ id: PREVIEW, label: 'L Preview', primary: true, onPress: () => previewForm(state, ctx) }]); },
    },
  ], styles);
}

// ---------- Reports ----------

const refreshAction = (state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload): ReportAction => ({
  key: 'y', label: 'Y Refresh', run: () => askToRefresh(state, ctx, request),
});

const NOTHING: Readonly<Record<ReconcileMode, string>> = {
  all: 'No payments or funding events', outstanding: 'No outstanding payments', 'funding-event': 'No payments',
};

// The highlighted payment's own page, or the payments list.
const dashboardUrl = ({ records }: ResultPhase) => records?.payment()?.dashboardUrl ?? DASHBOARD_PAYMENTS_URL;

function resultReport(state: ReconcileState, ctx: ReconcileViewContext, phase: ResultPhase): Report {
  const { request, result, records } = phase;
  const { summary, lines, definitive } = result;
  const { environment } = request;
  const resync = refreshAction(state, ctx, request);
  const again: ReportAction = { key: 'n', label: 'N New', run: () => { state.phase = { kind: 'form' }; } };
  if (!summary) {
    return { environment, title: 'Reconcile did not finish', tone: 'danger', notes: lines.map(line => ({ text: line })), actions: [again, resync] };
  }
  const open: ReportAction = {
    key: 'o', label: 'O Dashboard', short: 'O Open',
    run: () => {
      const account = safeDashboardResourceId(summary.scope.accountId) ?? 'matching account';
      ctx.openDashboard(dashboardUrl(phase), `Select ${environmentLabel(environment)} · ${account}`);
    },
  };
  const neverSynced = summary.status === 'never-synced';
  // The status already says that nothing is synced, and the funding events have named the problems before one of them opens.
  const issues = records?.canClose() ? [] : summary.issues.filter(issue => !(neverSynced && issue.kind === 'sync' && issue.status === 'never_synced'));
  return {
    environment, title: STATUS_TITLES[summary.status], tone: definitive ? 'success' : 'warning', records,
    notes: [...issueNotes(issues), ...(records || neverSynced ? [] : [{ text: NOTHING[request.mode] }])],
    actions: definitive ? [open, again, resync] : [resync, open, again],
  };
}

function syncReport(state: ReconcileState, ctx: ReconcileViewContext, { request, sync }: SyncPhase): Report {
  return {
    environment: request.environment,
    ...(sync.code === 0 ? { title: 'Partial refresh', tone: 'warning' } : { title: 'Refresh did not finish', tone: 'danger' }),
    notes: [
      ...issueNotes(sync.issues), ...[...sync.lines, ...(sync.messages ?? [])].map((line): Note => ({ text: line })),
      ...(sync.accessCheck ? [{ label: 'Check access', text: sync.accessCheck.command }] : []),
    ],
    actions: [{ key: 'r', label: 'R Reconcile', run: () => { void reconcile(state, ctx, request, sync); } }, refreshAction(state, ctx, request)],
  };
}

const reportOf = (state: ReconcileState, ctx: ReconcileViewContext, phase: ReportPhase): Report =>
  phase.kind === 'result' ? resultReport(state, ctx, phase) : syncReport(state, ctx, phase);

// ---------- The view ----------

const MORE_KEYS = [hint('F7', 'Inspector'), hint('?', 'Keys')];
const GROUP_KEYS = [hint('enter', 'Payments'), ...MORE_KEYS];
const FORM_KEYS = [hint('enter', 'Next'), hint('F10', 'Environment'), ...MORE_KEYS];
const TYPING_KEYS = [hint('enter', 'Next'), hint('F10', 'Environment'), hint('F7', 'Inspector'), hint('F1', 'Keys')];

export function createReconcileView(): ReconcileView {
  const state: ReconcileState = { mode: 'all', eventId: '', account: '', phase: { kind: 'form' }, target: MODE, moved: false, approval: createApproval() };
  const typing = () => focusIn(state.at, [EVENT, ACCOUNT]);
  const records = () => state.phase.kind === 'result' ? state.phase.records : undefined;
  return {
    focusTarget: () => state.phase.kind === 'form' ? MODE : state.target,
    typing,
    dialogOpen: state.approval.isOpen,
    dialog: (frame, ctx) => state.approval.dialog(frame, ctx.mono),
    escapeLabel() {
      if (state.phase.kind === 'busy') return 'Stop';
      return records()?.canClose() ? 'Funding events' : 'Playbooks';
    },
    leave(reason) {
      if (state.phase.kind === 'busy') {
        if (reason === 'escape') state.phase.stop();
        return true;
      }
      const open = records();
      if (reason === 'escape' && open?.canClose()) {
        open.close();
        return true;
      }
      state.phase = { kind: 'form' };
      state.problem = undefined;
      return false;
    },
    footerEntries() {
      if (state.phase.kind !== 'form') return records()?.canOpen() ? GROUP_KEYS : MORE_KEYS;
      return typing() ? TYPING_KEYS : FORM_KEYS;
    },
    actions(ctx) {
      const { phase } = state;
      if (phase.kind === 'form') return [{ key: 'l', run: () => previewForm(state, ctx) }];
      return phase.kind === 'busy' ? [] : reportOf(state, ctx, phase).actions;
    },

    renderInspector(frame, rect, { environment, mono }) {
      const { phase } = state;
      drawReconcileInspector(frame, rect, {
        environment,
        ...(phase.kind === 'result' ? { summary: phase.result.summary, url: dashboardUrl(phase), record: phase.records?.cutFacts(), sync: phase.sync } : {}),
        ...(phase.kind === 'sync' ? { sync: phase.sync } : {}),
      }, mono);
    },

    render(frame, rect, ctx) {
      state.at = frame;
      const styles = createStraddleStyles(ctx.mono);
      const { phase } = state;
      if (phase.kind === 'result' || phase.kind === 'sync') {
        state.target = drawReport(frame, rect, reportOf(state, ctx, phase), ctx.mono);
        if (state.moved) frame.focus(state.target);
        state.moved = false;
        return;
      }
      const top = rect.rows >= 12 ? 2 : 0;
      if (top) text(frame, rect.x, rect.y, 'Reconcile payments', styles.heading, rect);
      const area = { ...rect, y: rect.y + top, rows: rect.rows - top };
      if (phase.kind === 'form') drawForm(frame, area, styles, state, ctx);
      else text(frame, area.x, area.y, truncate(phase.label, area.columns), styles.badge('wizard', PALETTE.canvas), area);
    },
  };
}
