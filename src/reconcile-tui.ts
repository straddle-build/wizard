import { text, truncate, widthOf, type Frame, type KeyHelpEntry, type Rect } from 'tui';
import {
  choiceField, createApproval, drawButtons, drawFields, drawInspectorFacts, focusIn, idField, problemField,
  type ApprovalPrompt, type Fact, type Field, type InteractiveView, type ViewAction,
} from './interactive-host.ts';
import { LOOKUP_SCOPES, type LiveLookupIntegration, type LiveLookupScopeInfo } from './interactive-models.ts';
import { drawNotes, layoutNotes, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import {
  DATE_BASIS,
  type ReconcileIssue, type ReconcileMode, type ReconcilePreview, type ReconcileRunResult, type ReconcileStatus, type ReconcileSubmitPayload,
  type ReconcileSummary, type ReconcileSyncPayload, type ReconcileSyncResult, type ResourceSync,
} from './reconcile.ts';
import { hint } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, TONE_MARKS, type BadgeTone, type StraddleStyles } from './tui-theme.ts';

export interface ReconcileViewContext {
  readonly mono: boolean;
  readonly environment: WizardEnvironment;
  readonly scope?: LiveLookupScopeInfo;
  readonly preview: (payload: ReconcileSubmitPayload) => ReconcilePreview;
  readonly execute: (payload: ReconcileSubmitPayload, signal: AbortSignal) => Promise<ReconcileRunResult>;
  readonly previewSync: (payload: ReconcileSyncPayload) => ReconcilePreview;
  readonly executeSync: (payload: ReconcileSyncPayload, signal: AbortSignal) => Promise<ReconcileSyncResult>;
  readonly openDashboard: (url: string) => void;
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
const REPORT = 'reconcile-report';

const MODES: readonly { readonly value: ReconcileMode; readonly label: string }[] = [
  { value: 'all', label: 'All funding events' },
  { value: 'outstanding', label: 'Outstanding only' },
  { value: 'funding-event', label: 'Funding event ID' },
];

// ---------- What the view is doing ----------

// The request stays with its report, so a refresh and the run after it keep the approved target.
type ReportPhase =
  | { readonly kind: 'result'; readonly request: ReconcileSubmitPayload; readonly result: ReconcileRunResult; readonly syncWarnings: readonly string[] }
  | { readonly kind: 'sync'; readonly request: ReconcileSubmitPayload; readonly sync: ReconcileSyncResult };
type Phase = { readonly kind: 'form' } | { readonly kind: 'busy'; readonly label: string; readonly stop: () => void } | ReportPhase;

interface ReconcileState {
  mode: ReconcileMode;
  eventId: string;
  picked?: LiveLookupIntegration;
  account: string;
  problem?: string;
  phase: Phase;
  // The report has not been drawn yet.
  arrived: boolean;
  at?: Frame;
  readonly approval: ApprovalPrompt;
}

const environmentLabel = (environment: WizardEnvironment) => environment === 'production' ? 'Production' : 'Sandbox';
const failed = (error: unknown) => ({ code: 1, lines: [error instanceof Error ? error.message : String(error)] });

function startBusy(state: ReconcileState, label: string): AbortSignal {
  const abort = new AbortController();
  state.phase = { kind: 'busy', label, stop: () => abort.abort() };
  return abort.signal;
}

function showReport(state: ReconcileState, phase: ReportPhase) {
  state.phase = phase;
  state.arrived = true;
  state.at?.redraw();
}

async function reconcile(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload, sync?: ReconcileSyncResult) {
  const signal = startBusy(state, `Reconciling ${environmentLabel(request.environment)} payments…`);
  const read = sync?.code || sync?.partialFailure ? { ...request, partialRefresh: true } : request;
  const result = await ctx.execute(read, signal).catch(failed);
  showReport(state, { kind: 'result', request, result, syncWarnings: sync?.warnings ?? [] });
}

const syncPayload = ({ environment, integrationType, accountId }: ReconcileSubmitPayload): ReconcileSyncPayload => ({ environment, integrationType, accountId });

// A refresh that left something out is shown before anything is reconciled against it.
async function refresh(state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload) {
  const signal = startBusy(state, `Refreshing ${environmentLabel(request.environment)} local sync…`);
  const sync: ReconcileSyncResult = await ctx.executeSync(syncPayload(request), signal).catch(failed);
  if (sync.code !== 0 || sync.partialFailure) showReport(state, { kind: 'sync', request, sync });
  else await reconcile(state, ctx, request, sync);
}

// ---------- Two approvals, and neither starts the other ----------

type Target = Extract<ReconcilePreview, { ok: true }>;

// The CLI separates a store by environment only, so nothing stops two Direct accounts from sharing one.
const sharedStore = ({ scope }: Target) => scope.integrationType === 'direct' ? ["Can hold another Direct account's records"] : [];

// The account and the host show only when they are not the usual ones.
const targetNotes = ({ scope, loopback, command }: Target): Note[] => [
  ...(scope.accountId ? [{ label: 'Account', text: scope.accountId }] : []),
  ...(loopback ? [{ label: 'Host', text: loopback, tone: 'warning' } as const] : []),
  { label: 'Runs', text: command },
];

const readNotes = (target: Target): Note[] =>
  [{ label: 'Reads', text: [target.store, 'May create or upgrade this file', ...sharedStore(target)] }, ...targetNotes(target)];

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
      id: MODE, label: 'Mode', value: state.mode, items: MODES, yields: 2, autoFocus: true, gapAfter: state.mode !== 'funding-event',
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

// ---------- A report: how it ended, what limits it, and what to do next ----------

interface ReportAction extends ViewAction {
  readonly label: string;
  // Used when the full labels do not fit side by side.
  readonly short: string;
}

interface Report {
  readonly title: string;
  readonly tone: BadgeTone;
  readonly notes: readonly Note[];
  // The first one matters most, and takes the focus.
  readonly actions: readonly ReportAction[];
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const sentenceCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const words = (value: string) => value.replaceAll(/[_-]/g, ' ');
const listed = (resources: readonly string[]) => resources.map(words).join(' and ');

const SYNC_PROBLEMS: Readonly<Record<string, (resources: string) => string>> = {
  denied: resources => `Straddle denied access to ${resources}`,
  error: resources => `${sentenceCase(resources)} failed to sync`,
  never_synced: resources => `${sentenceCase(resources)} never synced`,
  unreported: resources => `The CLI reported no sync status for ${resources}`,
};
const unfinishedSync = (resources: string) => `${sentenceCase(resources)} did not finish syncing`;

function issueText(issue: ReconcileIssue): string {
  switch (issue.kind) {
    case 'sync': return (SYNC_PROBLEMS[issue.status] ?? unfinishedSync)(listed(issue.resources));
    case 'sync-time': return `${sentenceCase(listed(issue.resources))} have no valid sync time`;
    case 'stale': return `${sentenceCase(listed(issue.resources))} last synced more than 24 hours ago`;
    case 'hidden-records': return `${plural(issue.count, 'older record')} hidden and not counted`;
    case 'missing-events': return `${plural(issue.count, 'funding event')} with no local record, so the deposit is unknown`;
    case 'shared-payments': return `${plural(issue.count, 'payment')} in more than one funding event, so don't add the matched totals`;
    case 'partial-refresh': return 'The refresh did not finish, so some records may be older';
    case 'incomplete': return 'The CLI reports these records as incomplete';
    case 'cli': return issue.message;
  }
}

const issueNotes = (issues: readonly ReconcileIssue[] = []): Note[] => issues.map(issue => ({ text: issueText(issue), tone: 'warning' }));

// The line after a blank one names a funding event or a list, and an indented line is one of its payments.
const lineNotes = (lines: readonly string[]) => lines.map((line, i): Note =>
  line.startsWith('  ') ? { text: line.trim(), bullet: true } : { text: line, tone: lines[i - 1] ? 'body' : 'paper' });

const STATUS_TITLES: Readonly<Record<ReconcileStatus, string>> = {
  complete: 'Complete', partial: 'Partial, unverified', 'never-synced': 'Nothing synced yet',
};

const refreshAction = (state: ReconcileState, ctx: ReconcileViewContext, request: ReconcileSubmitPayload): ReportAction => ({
  key: 'y', label: 'Y Refresh', short: 'Y Refresh', run: () => askToRefresh(state, ctx, request),
});

function resultReport(state: ReconcileState, ctx: ReconcileViewContext, { request, result }: Extract<ReportPhase, { kind: 'result' }>): Report {
  const { summary, dashboardUrl, lines } = result;
  const finished = result.code === 0;
  const definitive = finished && result.definitive === true;
  const again: ReportAction = { key: 'n', label: 'N New', short: 'N New', run: () => { state.phase = { kind: 'form' }; } };
  const open: ReportAction[] = dashboardUrl ? [{ key: 'o', label: 'O Dashboard', short: 'O Open', run: () => ctx.openDashboard(dashboardUrl) }] : [];
  const resync = refreshAction(state, ctx, request);
  return {
    title: finished ? STATUS_TITLES[summary?.status ?? 'partial'] : 'Reconcile did not finish',
    tone: definitive ? 'success' : finished ? 'warning' : 'danger',
    notes: [...issueNotes(summary?.status === 'never-synced' ? [] : summary?.issues), ...lineNotes(lines)],
    actions: finished && !definitive ? [resync, ...open, again] : [...open, again, resync],
  };
}

function syncReport(state: ReconcileState, ctx: ReconcileViewContext, { request, sync }: Extract<ReportPhase, { kind: 'sync' }>): Report {
  return {
    ...(sync.code === 0 ? { title: 'Refresh is partial', tone: 'warning' } : { title: 'Refresh did not finish', tone: 'danger' }),
    notes: [...issueNotes(sync.issues), ...[...sync.lines, ...(sync.advice ?? [])].map((line): Note => ({ text: line }))],
    actions: [
      { key: 'r', label: 'R Reconcile', short: 'R Reconcile', run: () => { void reconcile(state, ctx, request, sync); } },
      refreshAction(state, ctx, request),
    ],
  };
}

const reportOf = (state: ReconcileState, ctx: ReconcileViewContext, phase: ReportPhase): Report =>
  phase.kind === 'result' ? resultReport(state, ctx, phase) : syncReport(state, ctx, phase);

const actionId = ({ key }: ReportAction) => `reconcile-action-${key}`;

function drawReport(frame: Frame, rect: Rect, styles: StraddleStyles, state: ReconcileState, ctx: ReconcileViewContext, phase: ReportPhase) {
  const { title, tone, notes, actions } = reportOf(state, ctx, phase);
  const heading = `${environmentLabel(phase.request.environment)} · ${TONE_MARKS[tone]} ${title}`;
  text(frame, rect.x, rect.y, truncate(heading, rect.columns), styles.badge(tone, PALETTE.canvas), rect);
  const gap = rect.rows >= 10 ? 1 : 0;
  const lines = layoutNotes(notes, rect.columns);
  const area = { ...rect, y: rect.y + 1 + gap, rows: Math.max(1, Math.min(lines.length, rect.rows - 2 - gap * 2)) };
  drawNotes(frame, area, { id: REPORT, lines, styles, bg: PALETTE.canvas });
  const fits = actions.reduce((sum, { label }) => sum + widthOf(label) + 5, -1) <= rect.columns;
  drawButtons(frame, { ...rect, y: area.y + area.rows + gap, rows: 1 }, styles.mono, actions.map((action, i) => ({
    id: actionId(action), label: fits ? action.label : action.short, primary: i === 0, onPress: action.run,
  })));
  // What had the focus is gone.
  if (state.arrived) frame.focus(lines.length > area.rows ? REPORT : actionId(actions[0]!));
  state.arrived = false;
}

// ---------- Inspector: where the records came from ----------

const LOCAL_TIME = { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' } as const;

function localTime(stamp: string): string {
  const date = new Date(stamp);
  return Number.isNaN(date.valueOf()) ? stamp : date.toLocaleString('en-US', LOCAL_TIME);
}

function resourceFact({ resource, status, lastSyncedAt, reason, detail }: ResourceSync): Fact {
  const cause = [reason, detail].filter(Boolean).join(', ');
  return {
    label: sentenceCase(words(resource)), tone: status === 'complete' ? 'body' : 'warning',
    text: `${sentenceCase(words(status))}${cause ? ` (${cause})` : ''}${lastSyncedAt ? `, synced ${localTime(lastSyncedAt)}` : ''}`,
  };
}

const BASIS: Fact = { label: 'Basis', text: DATE_BASIS };

const sourceFacts = ({ environment, host, scope, profile, resources, store, command }: ReconcileSummary): Fact[] => [
  ...resources.map(resourceFact),
  { label: 'Environment', text: `${environmentLabel(environment)} (${host})` },
  { label: 'Account', text: scope.accountId ?? "Direct. This store can hold another Direct account's records, so use a separate --db for each." },
  { label: 'Profile', text: profile ?? 'None' },
  { label: 'Store', text: store },
  BASIS,
  { label: 'Ran', text: command },
];

const messageNotes = (title: string, messages: readonly string[] = []): Note[] =>
  messages.length ? [{ text: '' }, { text: title, tone: 'paper' }, ...messages.map((message): Note => ({ text: message, bullet: true }))] : [];

function inspectorOf(phase: Phase): { readonly facts: readonly Fact[]; readonly notes: readonly Note[] } {
  if (phase.kind === 'sync') return { facts: [BASIS], notes: [...messageNotes('CLI warnings', phase.sync.warnings), ...messageNotes('CLI output', phase.sync.progress)] };
  if (phase.kind !== 'result' || !phase.result.summary) return { facts: [BASIS], notes: [] };
  const { summary } = phase.result;
  return { facts: sourceFacts(summary), notes: [...messageNotes('CLI warnings', summary.warnings), ...messageNotes('Refresh', phase.syncWarnings)] };
}

// ---------- The view ----------

const MORE_KEYS = [hint('F7', 'Inspector'), hint('?', 'Keys')];
const FORM_KEYS = [hint('enter', 'Next'), hint('F10', 'Environment'), ...MORE_KEYS];
const TYPING_KEYS = [hint('enter', 'Next'), hint('F10', 'Environment'), hint('F7', 'Inspector'), hint('F1', 'Keys')];

export function createReconcileView(): ReconcileView {
  const state: ReconcileState = { mode: 'all', eventId: '', account: '', phase: { kind: 'form' }, arrived: false, approval: createApproval() };
  const typing = () => focusIn(state.at, [EVENT, ACCOUNT]);
  return {
    focusTarget: () => state.phase.kind === 'form' ? MODE : REPORT,
    typing,
    dialogOpen: state.approval.isOpen,
    dialog: (frame, ctx) => state.approval.dialog(frame, ctx.mono),
    escapeLabel: () => state.phase.kind === 'busy' ? 'Stop' : 'Playbooks',
    leave(reason) {
      if (state.phase.kind === 'busy') {
        if (reason === 'escape') state.phase.stop();
        return true;
      }
      state.phase = { kind: 'form' };
      state.problem = undefined;
      return false;
    },
    footerEntries() {
      if (state.phase.kind !== 'form') return MORE_KEYS;
      return typing() ? TYPING_KEYS : FORM_KEYS;
    },
    actions(ctx) {
      const { phase } = state;
      if (phase.kind === 'form') return [{ key: 'l', run: () => previewForm(state, ctx) }];
      return phase.kind === 'busy' ? [] : reportOf(state, ctx, phase).actions;
    },

    renderInspector(frame, rect, { mono }) {
      const { facts, notes } = inspectorOf(state.phase);
      drawInspectorFacts(frame, rect, 'reconcile', facts, mono, notes);
    },

    render(frame, rect, ctx) {
      state.at = frame;
      const styles = createStraddleStyles(ctx.mono);
      const top = rect.rows >= 12 ? 2 : 0;
      if (top) text(frame, rect.x, rect.y, 'Reconcile payments', styles.heading, rect);
      const area = { ...rect, y: rect.y + top, rows: rect.rows - top };
      const { phase } = state;
      if (phase.kind === 'form') drawForm(frame, area, styles, state, ctx);
      else if (phase.kind === 'busy') text(frame, area.x, area.y, truncate(phase.label, area.columns), styles.badge('wizard', PALETTE.canvas), area);
      else drawReport(frame, area, styles, state, ctx, phase);
    },
  };
}
