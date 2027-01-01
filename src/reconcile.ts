import { join, resolve, sep } from 'node:path';
import { displayCommand } from './clients.ts';
import { dashboardPaymentDestination, dashboardPaymentGuidance, isAllowedDashboardUrl } from './dashboard.ts';
import { safeSubprocessEnv } from './exec-path.ts';
import {
  InvalidInput, account, argument, checkAuth, childEnvironment, chooseScope, cliHome, completeScope, detail, environmentFor, environments,
  inlineShow, integrationFor, integrations, loopbackUrl, missingCli, pickEnvironment, platformContext, recoveryCommand, retryNotice, runCli,
  scopeFor, scopePreview, type CliRun, type IntegrationType, type PlatformScope, type RecoveryTarget, type Show,
} from './investigate.ts';
import { field, parseJson, text } from './json.ts';
import type { WizardEnvironment } from './programs.ts';
import { bundledCliBinary } from './straddle-cli.ts';
import type { Input, Output } from './terminal.ts';
import { createInlinePrompter } from './tui-prompt.ts';
import { renderScrollbackReport, type ScrollbackDocument } from './tui-scrollback.ts';
import { sanitize } from './tui.ts';

export const reconcileOptions = {
  account: { type: 'string' }, 'integration-type': { type: 'string' },
  'funding-event': { type: 'string' }, outstanding: { type: 'boolean' }, db: { type: 'string' },
} as const;

export const DATE_BASIS = 'Matched by funding event ID at sync time, not payment creation date. Local snapshot, not a live balance.';
const MAX_SYNC_AGE = 24 * 60 * 60 * 1000;
const DIRECT_SCOPE = 'Use a separate --db for each Direct merchant. The CLI separates environments only.';
const REQUIRED_RESOURCES = ['payments', 'funding_events'];
const SYNC_ARGS = ['sync', '--resources', 'payments,funding-events', '--full', '--max-pages', '0', '--json', '--no-input'];
// The store can hold every payment the account ever made, and a full sync pages through all of them.
const READ_LIMITS = { timeout: 60_000, maxBuffer: 64 * 1_048_576 };
const SYNC_LIMITS = { timeout: 30 * 60_000, maxBuffer: 16 * 1_048_576 };
const MAX_GROUPS = 50;
const MAX_PAYMENTS = 20;
const MAX_NOTES = 20;
const STOPPED = 130;

export type ReconcileMode = 'all' | 'outstanding' | 'funding-event';

export interface ReconcileSubmitPayload {
  readonly environment: WizardEnvironment;
  readonly mode: ReconcileMode;
  readonly fundingEventId?: string;
  readonly partialRefresh?: boolean;
  readonly integrationType?: IntegrationType;
  readonly accountId?: string;
  readonly dbPath?: string;
  readonly dryRun?: boolean;
}

export interface ReconcileSyncPayload {
  readonly environment: WizardEnvironment;
  readonly integrationType?: IntegrationType;
  readonly accountId?: string;
  readonly dbPath?: string;
  readonly dryRun?: boolean;
}

// What an approval has to name. `store` is the local file, with the home directory shown as ~.
export type ReconcilePreview =
  | { readonly ok: true; readonly store: string; readonly command: string; readonly scope: PlatformScope; readonly loopback?: string }
  | { readonly ok: false; readonly message: string };

// What holds the totals back, or changes how to read them. The CLI can report one problem in three places, and it is listed once.
export type ReconcileIssue =
  | { readonly kind: 'sync'; readonly status: string; readonly resources: readonly string[] }
  | { readonly kind: 'stale' | 'sync-time'; readonly resources: readonly string[] }
  | { readonly kind: 'hidden-records' | 'missing-events' | 'shared-payments'; readonly count: number }
  | { readonly kind: 'partial-refresh' | 'incomplete' }
  | { readonly kind: 'cli'; readonly message: string };

export type ReconcileStatus = 'complete' | 'partial' | 'never-synced';

export interface ReconcileSummary {
  readonly status: ReconcileStatus;
  readonly issues: readonly ReconcileIssue[];
  readonly environment: WizardEnvironment;
  readonly host: string;
  readonly scope: PlatformScope;
  readonly profile?: string;
  readonly resources: readonly ResourceSync[];
  // Every problem as the CLI and --json word it.
  readonly warnings: readonly string[];
  readonly store: string;
  readonly command: string;
}

// With a summary, `lines` holds only what the summary lacks. Without one, `lines` is the whole message.
export interface ReconcileRunResult {
  readonly code: number;
  readonly lines: readonly string[];
  readonly dashboardUrl?: string;
  readonly definitive?: boolean;
  readonly summary?: ReconcileSummary;
}

export interface ReconcileSyncResult {
  readonly code: number;
  // Why it stopped.
  readonly lines: readonly string[];
  readonly issues?: readonly ReconcileIssue[];
  readonly advice?: readonly string[];
  // What the CLI reported along the way.
  readonly progress?: readonly string[];
  readonly warnings?: readonly string[];
  readonly partialFailure?: boolean;
}

type Cli = ReturnType<typeof bundledCliBinary>;

interface Payment { readonly id: string; readonly type: string; readonly status: string; readonly amount: number }
interface Bucket { readonly count: number; readonly total: number; readonly payments: readonly Payment[] }
interface FundingEvent extends Bucket { readonly id: string; readonly status?: string; readonly direction?: string; readonly amount: number }
export interface ResourceSync {
  readonly resource: string; readonly status: string; readonly lastSyncedAt: string | null; readonly reason?: string; readonly detail?: string;
}
interface Provenance {
  readonly scope: { readonly profile: string | null; readonly environment: string | null; readonly account: string | null };
  readonly complete: boolean;
  readonly incompleteReasons: readonly string[];
  readonly resources: readonly ResourceSync[];
  readonly dependentErrors: readonly ResourceSync[];
  readonly hiddenLegacyRecords: number;
  readonly warnings: readonly string[];
}
interface Reconciliation { readonly events: readonly FundingEvent[]; readonly outstanding?: Bucket; readonly provenance: Provenance }

class ContractError extends Error { }

// The CLI's JSON is checked in full before any total is shown, so a changed or older CLI never yields a made-up number.
function contract<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new ContractError(name);
  return value;
}
const requiredText = (value: unknown, key: string) => contract(text(field(value, key)), key);
const optionalText = (value: unknown, key: string) => text(field(value, key)) || undefined;

function requiredNumber(value: unknown, key: string): number {
  const number = field(value, key);
  return contract(typeof number === 'number' && Number.isFinite(number) ? number : undefined, key);
}

function requiredList(value: unknown, key: string): readonly unknown[] {
  const list = field(value, key);
  return contract(Array.isArray(list) ? list as unknown[] : undefined, key);
}

function optionalList(value: unknown, key: string): readonly unknown[] {
  return (field(value, key) ?? null) === null ? [] : requiredList(value, key);
}

function parseResource(value: unknown): ResourceSync {
  return {
    resource: requiredText(value, 'resource'), status: requiredText(value, 'status'), lastSyncedAt: optionalText(value, 'last_synced_at') ?? null,
    reason: optionalText(value, 'reason'), detail: optionalText(value, 'detail'),
  };
}

function parseProvenance(value: unknown): Provenance {
  const provenance = contract(field(value, 'provenance'), 'provenance');
  const scope = field(provenance, 'scope');
  const complete = field(provenance, 'complete');
  if (field(provenance, 'source') !== 'local') throw new ContractError('provenance.source');
  if (!scope || typeof scope !== 'object') throw new ContractError('provenance.scope');
  const messages = (key: string) => optionalList(provenance, key).map(message => contract(text(message), key));
  return {
    scope: {
      profile: optionalText(scope, 'profile') ?? null, environment: optionalText(scope, 'environment') ?? null,
      account: optionalText(scope, 'acting_account') ?? null,
    },
    complete: contract(typeof complete === 'boolean' ? complete : undefined, 'provenance.complete'),
    incompleteReasons: messages('incomplete_reasons'),
    resources: requiredList(provenance, 'resources').map(parseResource),
    dependentErrors: optionalList(provenance, 'dependent_errors').map(parseResource),
    hiddenLegacyRecords: (field(provenance, 'hidden_legacy_records') ?? null) === null ? 0 : requiredNumber(provenance, 'hidden_legacy_records'),
    warnings: messages('warnings'),
  };
}

function parseBucket(value: unknown): Bucket {
  return {
    count: requiredNumber(value, 'payment_count'), total: requiredNumber(value, 'payment_total'),
    payments: requiredList(value, 'payments').map(payment => ({
      id: requiredText(payment, 'id'), type: requiredText(payment, 'type'), status: requiredText(payment, 'status'), amount: requiredNumber(payment, 'amount'),
    })),
  };
}

function parseFundingEvent(value: unknown): FundingEvent {
  return {
    ...parseBucket(value), id: requiredText(value, 'funding_event_id'), amount: requiredNumber(value, 'funding_amount'),
    status: optionalText(value, 'status'), direction: optionalText(value, 'direction'),
  };
}

function parseReconciliation(output: unknown, { mode, fundingEventId }: Plan): Reconciliation {
  const provenance = parseProvenance(output);
  if (mode === 'outstanding') return { events: [], outstanding: parseBucket(output), provenance };
  if (mode === 'all') {
    return { events: requiredList(output, 'funding_events').map(parseFundingEvent), outstanding: parseBucket(field(output, 'outstanding')), provenance };
  }
  const event = parseFundingEvent(output);
  if (event.id !== fundingEventId) throw new ContractError('funding_event_id');
  return { events: [event], provenance };
}

interface StoreTarget extends RecoveryTarget {
  readonly label: string;
  readonly scope: PlatformScope;
  readonly child: NodeJS.ProcessEnv;
  readonly storePath: string;
  // The same file, with the home directory shown as ~.
  readonly store: string;
  // Shared by the read and its refresh, so both always act on the same account and file.
  readonly storeArgs: readonly string[];
}
interface Plan extends StoreTarget {
  readonly mode: ReconcileMode;
  readonly fundingEventId?: string;
  readonly args: readonly string[];
}

const command = (args: readonly string[]) => displayCommand({ bin: 'straddle', args: [...args] });

function storePath(value: string, env: NodeJS.ProcessEnv): string {
  return resolve(argument(value, '--db', true).replace(/^~(?=$|[\\/])/, () => cliHome(env)));
}

function storeTarget(payload: ReconcileSyncPayload, env: NodeJS.ProcessEnv): StoreTarget {
  const { environment } = payload;
  const child = childEnvironment(environment, env);
  const context = platformContext(child);
  const fallback = payload.dryRun && !context.type && payload.accountId === undefined ? 'direct' : undefined;
  const scope = completeScope(context, payload.integrationType ?? fallback, payload.accountId);
  const custom = payload.dbPath === undefined ? undefined : storePath(payload.dbPath, env);
  const path = custom ?? join(cliHome(env), '.local', 'share', 'straddle', 'data.db');
  return {
    environment, scope, child, accountId: scope.accountId, label: environments[environment].label, loopback: loopbackUrl(child) !== undefined,
    storePath: path, store: path.startsWith(`${cliHome(env)}${sep}`) ? `~${path.slice(cliHome(env).length)}` : path,
    storeArgs: [...(scope.accountId ? ['--account', scope.accountId] : []), ...(custom ? ['--db', custom] : [])],
  };
}

function fundingEvent(value: string | undefined): string {
  if (!value || !/^[\w-]+$/.test(value)) throw new InvalidInput('Enter one funding event ID for --funding-event.');
  return argument(value, '--funding-event');
}

const dryRunArgs = ({ dryRun }: ReconcileSyncPayload) => dryRun ? ['--dry-run'] : [];

function planFor(payload: ReconcileSubmitPayload, env: NodeJS.ProcessEnv): Plan {
  const target = storeTarget(payload, env);
  const { mode } = payload;
  const fundingEventId = mode === 'funding-event' ? fundingEvent(payload.fundingEventId) : undefined;
  const select = fundingEventId ? ['--funding-event', fundingEventId] : mode === 'outstanding' ? ['--outstanding'] : [];
  return {
    ...target, mode, fundingEventId, args: ['reconcile', '--json', '--no-input', ...select, ...target.storeArgs, ...dryRunArgs(payload)],
  };
}

const syncArgs = (payload: ReconcileSyncPayload, { storeArgs }: StoreTarget) => [...SYNC_ARGS, ...storeArgs, ...dryRunArgs(payload)];

function preview(build: () => { readonly target: StoreTarget; readonly args: readonly string[] }): ReconcilePreview {
  try {
    const { target: { store, scope, child }, args } = build();
    const loopback = loopbackUrl(child);
    return { ok: true, store, scope, command: command(args), ...(loopback ? { loopback: detail(loopback) } : {}) };
  } catch (error) {
    if (error instanceof InvalidInput) return { ok: false, message: error.message };
    throw error;
  }
}

export const previewReconcileForWorkbench = (payload: ReconcileSubmitPayload, env: NodeJS.ProcessEnv): ReconcilePreview => preview(() => {
  const target = planFor(payload, env);
  return { target, args: target.args };
});

export const previewReconcileSyncForWorkbench = (payload: ReconcileSyncPayload, env: NodeJS.ProcessEnv): ReconcilePreview => preview(() => {
  const target = storeTarget(payload, env);
  return { target, args: syncArgs(payload, target) };
});

type Freshness = 'unreported' | 'sync-time' | 'stale';

// A required resource that looks synced, but was never reported, has no usable time, or is too old.
function freshnessOf(resources: readonly ResourceSync[]): { readonly resource: string; readonly problem: Freshness }[] {
  const now = Date.now();
  return REQUIRED_RESOURCES.flatMap((resource): { resource: string; problem: Freshness }[] => {
    const sync = resources.find(entry => entry.resource === resource);
    if (!sync) return [{ resource, problem: 'unreported' }];
    if (sync.status !== 'complete') return [];
    const stamp = sync.lastSyncedAt ?? '';
    const age = now - Date.parse(stamp);
    if (!Number.isFinite(age) || age < 0 || !stamp.endsWith('Z')) return [{ resource, problem: 'sync-time' }];
    return age > MAX_SYNC_AGE ? [{ resource, problem: 'stale' }] : [];
  });
}

const FRESHNESS_WARNINGS: Readonly<Record<Freshness, string>> = {
  unreported: 'the CLI did not report a sync status.', 'sync-time': 'missing or invalid last sync time.', stale: 'last synced more than 24 hours ago.',
};

function resourceNote({ resource, status, reason, detail: cause }: ResourceSync): string {
  return `${detail(resource)}: ${detail(status)}${reason ? ` (${detail(reason)})` : ''}${cause ? `: ${detail(cause)}` : ''}`;
}

function provenanceWarnings({ incompleteReasons, resources, dependentErrors, hiddenLegacyRecords, warnings }: Provenance): string[] {
  // The CLI lists a resource's reason as `<resource>: <reason>`, so the resource needs its own line only when it says more.
  const unexplained = resources.filter(({ resource, status, reason, detail: cause }) =>
    status !== 'complete' && (cause || !incompleteReasons.includes(`${resource}: ${reason}`)));
  return [
    ...incompleteReasons.map(reason => `Incomplete: ${detail(reason)}`),
    ...unexplained.map(resourceNote),
    ...(hiddenLegacyRecords ? [`Hidden legacy records: ${hiddenLegacyRecords}`] : []),
    ...dependentErrors.map(error => `Dependent ${resourceNote(error)}`),
    ...warnings.map(detail),
  ];
}

const isUnfinished = ({ status }: ResourceSync) => status !== 'complete';

function syncIssues(syncs: readonly { readonly resource: string; readonly status: string }[]): ReconcileIssue[] {
  const byStatus = Map.groupBy(syncs, ({ status }) => status);
  return [...byStatus].map(([status, group]) => ({ kind: 'sync', status, resources: [...new Set(group.map(({ resource }) => detail(resource)))] }));
}

// The CLI words an unfinished resource again as a reason and as a warning.
const repeats = (message: string, { resource, status, reason }: ResourceSync) =>
  message === `${resource}: ${reason}` || message === `No sync recorded for ${resource}.` || message.startsWith(`${resource} sync: ${status}`);

function issuesOf({ events, provenance }: Reconciliation, freshness: ReturnType<typeof freshnessOf>, partialRefresh: boolean): ReconcileIssue[] {
  const { resources, dependentErrors, hiddenLegacyRecords: hidden, incompleteReasons, warnings } = provenance;
  const unfinished = [...resources.filter(isUnfinished), ...dependentErrors];
  const withProblem = (wanted: Freshness) => freshness.filter(({ problem }) => problem === wanted).map(({ resource }) => resource);
  const times = (['sync-time', 'stale'] as const).map(kind => ({ kind, resources: withProblem(kind) }));
  // Without funding events, every event is missing its record. That is one problem, and it is named above.
  const missing = unfinished.some(({ resource }) => resource === 'funding_events') ? 0 : events.filter(isMissingEvent).length;
  const said = [...incompleteReasons, ...warnings].filter(message =>
    !unfinished.some(sync => repeats(message, sync)) && !(hidden && message.startsWith(`Excluded ${hidden} hidden legacy records`)));
  const issues: ReconcileIssue[] = [
    ...syncIssues([...unfinished, ...withProblem('unreported').map(resource => ({ resource, status: 'unreported' }))]),
    ...times.filter(issue => issue.resources.length),
    ...(hidden ? [{ kind: 'hidden-records', count: hidden } as const] : []),
    ...(missing ? [{ kind: 'missing-events', count: missing } as const] : []),
    ...(partialRefresh ? [{ kind: 'partial-refresh' } as const] : []),
    ...said.map(message => ({ kind: 'cli', message: detail(message) } as const)),
  ];
  if (!issues.length && !provenance.complete) issues.push({ kind: 'incomplete' });
  const shared = sharedPayments(events).length;
  return shared ? [...issues, { kind: 'shared-payments', count: shared }] : issues;
}

function statusOf({ complete, resources }: Provenance, warnings: readonly string[]): ReconcileStatus {
  const all = (status: string) => REQUIRED_RESOURCES.every(name => resources.some(sync => sync.resource === name && sync.status === status));
  if (complete && !warnings.length && all('complete')) return 'complete';
  return all('never_synced') ? 'never-synced' : 'partial';
}

function summarize(plan: Plan, reconciliation: Reconciliation, partialRefresh: boolean): ReconcileSummary {
  const { events, provenance } = reconciliation;
  const { scope, resources } = provenance;
  const freshness = freshnessOf(resources);
  const warnings = [
    ...provenanceWarnings(provenance),
    ...freshness.map(({ resource, problem }) => `${resource}: ${FRESHNESS_WARNINGS[problem]}`),
    ...(partialRefresh ? ['The refresh did not complete. These records may be from an earlier sync.'] : []),
    ...limited(events.filter(isMissingEvent), MAX_NOTES, 'missing funding events', ({ id }) =>
      [`Funding event ${detail(id)} has no record in the local store, so its amount is unknown, not zero.`]),
  ];
  return {
    status: statusOf(provenance, warnings), warnings, issues: issuesOf(reconciliation, freshness, partialRefresh),
    environment: plan.environment, host: detail(scope.environment), scope: plan.scope, ...(scope.profile ? { profile: detail(scope.profile) } : {}),
    resources: resources.map(({ resource, status, lastSyncedAt, reason, detail: cause }) => ({
      resource: detail(resource), status: detail(status), lastSyncedAt: lastSyncedAt && detail(lastSyncedAt),
      ...(reason ? { reason: detail(reason) } : {}), ...(cause ? { detail: detail(cause) } : {}),
    })),
    store: plan.store, command: command(plan.args),
  };
}

function limited<T>(items: readonly T[], max: number, kind: string, lines: (item: T) => readonly string[]): string[] {
  const more = items.length - max;
  return [...items.slice(0, max).flatMap(lines), ...(more > 0 ? [`${more} more ${kind} not shown. Run with --json for the full list.`] : [])];
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const isMissingEvent = ({ status, amount }: FundingEvent) => amount === 0 && !status;

function paymentLine({ id, type, status, amount }: Payment): string {
  const kind = type === 'charge' || type === 'payout' ? type : undefined;
  const { url, direct } = dashboardPaymentDestination(kind, id);
  return `  ${detail(type)} ${detail(id)} · ${detail(status)} · ${amount}${direct ? ` · ${url}` : ''}`;
}

function bucketLines(title: string, bucket: Bucket, definitive: boolean): string[] {
  return [
    `${title}${definitive ? '' : ' (partial, unverified)'}: ${plural(bucket.count, 'payment')}, total ${bucket.total} (minor units)`,
    ...limited(bucket.payments, MAX_PAYMENTS, 'payments', payment => [paymentLine(payment)]),
  ];
}

function fundingAmount(event: FundingEvent, definitive: boolean): string {
  if (isMissingEvent(event)) return 'Funding amount: unknown';
  return `Funding amount${definitive ? '' : ' (unverified)'}: ${event.amount} (minor units)`;
}

function eventLines(event: FundingEvent, definitive: boolean): string[] {
  return [
    `Funding event ${detail(event.id)} · Status: ${detail(event.status)} · Direction: ${detail(event.direction)}`,
    fundingAmount(event, definitive),
    ...bucketLines('Matched', event, definitive),
    '',
  ];
}

function sharedPayments(events: readonly FundingEvent[]): string[] {
  const eventsByPayment = new Map<string, number>();
  for (const event of events) {
    for (const id of new Set(event.payments.map(payment => payment.id))) eventsByPayment.set(id, (eventsByPayment.get(id) ?? 0) + 1);
  }
  return [...eventsByPayment].filter(([, count]) => count > 1).map(([id]) => id);
}

function caveats(events: readonly FundingEvent[]): string[] {
  const shared = sharedPayments(events);
  if (!shared.length) return [];
  return [
    `${plural(shared.length, 'payment')} in more than one funding event. Each event counts the full payment amount, so don't add the matched totals together.`,
    ...limited(shared, MAX_NOTES, 'shared payments', id => [`  ${detail(id)}`]),
  ];
}

function dashboard(plan: Plan, { events, outstanding }: Reconciliation) {
  const payments = [...events, ...(outstanding ? [outstanding] : [])].flatMap(bucket => bucket.payments);
  const only = payments.length === 1 ? payments[0] : undefined;
  const kind = only?.type === 'charge' || only?.type === 'payout' ? only.type : undefined;
  return dashboardPaymentGuidance({ environment: plan.environment, accountId: plan.accountId, kind, id: only?.id });
}

function totals(mode: ReconcileMode, { events, outstanding }: Reconciliation, definitive: boolean): string[] {
  return [
    ...limited(events, MAX_GROUPS, 'funding events', event => eventLines(event, definitive)),
    ...(mode === 'all' && !events.length ? ['No funding events in this result.'] : []),
    ...(outstanding ? [...bucketLines('Outstanding, not tied to a funding event', outstanding, definitive), ''] : []),
    ...caveats(events),
  ];
}

interface Report { readonly result: ReconcileRunResult; readonly reconciliation?: Reconciliation; readonly output?: unknown }

function formatReport(plan: Plan, output: unknown, partialRefresh: boolean): Report {
  const reconciliation = parseReconciliation(output, plan);
  const { provenance } = reconciliation;
  const origin = new URL(plan.child.STRADDLE_BASE_URL!).origin;
  if (provenance.scope.environment !== origin || provenance.scope.account !== (plan.accountId ?? null)) {
    return { result: { code: 1, lines: ['The Straddle CLI read a different environment or account than the one you approved, so no totals are shown. Check `straddle setup`.'] } };
  }
  const summary = summarize(plan, reconciliation, partialRefresh);
  const definitive = summary.status === 'complete';
  const { url, line } = dashboard(plan, reconciliation);
  const lines = [
    ...(summary.status === 'never-synced' ? ['No payments or funding events are synced for this environment and account, so there are no totals to show.'] : totals(plan.mode, reconciliation, definitive)),
    `Dashboard: ${line}`,
    ...(definitive ? [] : [`Refresh command: ${recoveryCommand(plan, [...SYNC_ARGS, ...plan.storeArgs])}`]),
  ];
  return {
    output, reconciliation,
    result: { code: 0, lines, summary, definitive, ...(isAllowedDashboardUrl(url) ? { dashboardUrl: url } : {}) },
  };
}

function readProblem({ status, problem, stderr }: CliRun, signal?: AbortSignal): ReconcileRunResult | undefined {
  if (signal?.aborted) return { code: STOPPED, lines: ['Stopped before the local read finished. No totals are shown.'] };
  if (status === 0) return;
  if (problem === 'ETIMEDOUT') return { code: 1, lines: ['Reading the local store took more than 60 seconds, so Wizard stopped it. No totals are shown.'] };
  if (problem === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { code: 1, lines: ['The result is too large to check. Use --funding-event <id> to read one funding event.'] };
  if (problem) return { code: 1, lines: [missingCli] };
  return { code: 1, lines: [`The bundled Straddle CLI could not read the local store: ${detail(stderr)}`] };
}

const noCli = ({ fix }: Extract<Cli, { kind: 'missing' }>) => ({ code: 1, lines: [`The bundled Straddle CLI is missing. To fix it, ${fix}.`] });

const stoppedRun: CliRun = { status: null, problem: '', stdout: '', stderr: '' };

// A signal that fired before the start must not spawn a process that could write.
function runStore(path: string, args: readonly string[], target: StoreTarget, limits: typeof READ_LIMITS, signal?: AbortSignal): Promise<CliRun> {
  return signal?.aborted ? Promise.resolve(stoppedRun) : runCli(path, args, safeSubprocessEnv(target.child), signal, limits);
}

async function readStore(payload: ReconcileSubmitPayload, env: NodeJS.ProcessEnv, signal?: AbortSignal, cli: Cli = bundledCliBinary()): Promise<Report> {
  if (cli.kind === 'missing') return { result: noCli(cli) };
  try {
    const plan = planFor(payload, env);
    const run = await runStore(cli.path, plan.args, plan, READ_LIMITS, signal);
    const problem = readProblem(run, signal);
    if (problem) return { result: problem };
    // The CLI prints nothing for a dry run.
    if (payload.dryRun) return { result: { code: 0, lines: ['Dry run: no local records were read, so there are no totals.', `Command: ${command(plan.args)}`] } };
    return formatReport(plan, parseJson(run.stdout), Boolean(payload.partialRefresh));
  } catch (error) {
    if (error instanceof InvalidInput) return { result: { code: 2, lines: [error.message] } };
    if (!(error instanceof ContractError)) throw error;
    return { result: { code: 1, lines: [`The Straddle CLI's reconcile output has no valid \`${error.message}\`, so Wizard can't verify the totals and doesn't show them. Reconcile needs Straddle CLI 1.4.0 or later. ${missingCli}`] } };
  }
}

export async function executeReconcileForWorkbench(
  payload: ReconcileSubmitPayload, env: NodeJS.ProcessEnv, signal?: AbortSignal, cli?: Cli,
): Promise<ReconcileRunResult> {
  return (await readStore(payload, env, signal, cli)).result;
}

const SYNC_PROBLEMS = new Set(['sync_warning', 'sync_anomaly', 'sync_error']);
interface SyncLog { readonly events: readonly unknown[]; readonly notes: readonly string[] }

// A dry run mixes plain HTTP text with the JSON events.
function parseSyncLog({ stdout, stderr }: CliRun): SyncLog {
  const events: unknown[] = [];
  const notes: string[] = [];
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const value = parseJson(line);
    if (text(field(value, 'event'))) events.push(value);
    else if (line.trim()) notes.push(detail(line));
  }
  return { events, notes };
}

function syncProblem(event: unknown): string {
  const status = field(event, 'status');
  const failed = field(event, 'event') === 'sync_error';
  const facts = [typeof status === 'number' ? `HTTP ${status}` : '', optionalText(event, 'reason') ?? ''].filter(Boolean).map(detail);
  const message = optionalText(event, 'message') ?? optionalText(event, 'error');
  const outcome = failed ? 'failed' : status === 403 || status === 400 ? 'access denied' : 'warning';
  return `${detail(field(event, 'resource') ?? 'sync')}: ${outcome}${facts.length ? ` (${facts.join(', ')})` : ''}${message ? `: ${detail(message)}` : ''}`;
}

function syncProgress(event: unknown): string[] {
  const resource = detail(field(event, 'resource'));
  const count = (key: string) => detail(field(event, key));
  switch (field(event, 'event')) {
    case 'sync_complete': return [`${resource}: ${count('total')} records synced`];
    case 'sync_dryrun': return [`${resource}: dry run, nothing requested or written`];
    case 'sync_summary': return [
      `Synced ${count('success')} of ${count('resources')} resources · ${count('total_records')} records · ${count('warned')} warned · ${count('errored')} failed`,
    ];
    default: return [];
  }
}

// Why the sync stopped. Without a cause of its own, a failure has only what the CLI printed.
function syncStop({ status, problem }: CliRun, summarized: boolean, signal?: AbortSignal): { code: number; lines: string[] } | undefined {
  const kept = 'Records already written stay in the local store.';
  if (signal?.aborted) return { code: STOPPED, lines: [`Stopped before the sync finished. ${kept}`] };
  if (problem === 'ETIMEDOUT') return { code: 1, lines: [`The sync took more than 30 minutes, so Wizard stopped it. ${kept}`] };
  if (problem === 'ENOENT' || problem === 'EACCES') return { code: 1, lines: [missingCli] };
  if (status !== 0) return { code: 1, lines: [] };
  return summarized ? undefined : { code: 1, lines: [`The Straddle CLI didn't report a sync summary, so the refresh can't be confirmed. ${kept}`] };
}

const isSyncProblem = (event: unknown) => SYNC_PROBLEMS.has(String(field(event, 'event')));

function authAdvice(target: StoreTarget, { events, notes }: SyncLog): string[] {
  const denied = events.some(event => [400, 401, 403].includes(Number(field(event, 'status'))) && isSyncProblem(event));
  return denied || notes.some(note => /unauthenticated|not authenticated|credentials|api[_ -]?key/i.test(note)) ? [checkAuth(target)] : [];
}

// The status the store records for the same problem, so a refresh and a reconcile name it the same way.
function syncStatus(event: unknown): string | undefined {
  if (field(event, 'event') === 'sync_error') return 'error';
  if ([400, 403].includes(Number(field(event, 'status')))) return 'denied';
  return field(event, 'reason') === 'max_pages_cap_hit' ? 'capped' : undefined;
}

function refreshIssues(problems: readonly unknown[]): ReconcileIssue[] {
  const known = problems.flatMap(event => {
    const status = syncStatus(event);
    return status ? [{ resource: optionalText(event, 'resource') ?? 'sync', status }] : [];
  });
  return [...syncIssues(known), ...problems.filter(event => !syncStatus(event)).map((event): ReconcileIssue => ({ kind: 'cli', message: syncProblem(event) }))];
}

function formatSync(target: StoreTarget, run: CliRun, dryRun: boolean, signal?: AbortSignal): ReconcileSyncResult {
  const log = parseSyncLog(run);
  const summary = log.events.find(event => field(event, 'event') === 'sync_summary');
  const problems = log.events.filter(isSyncProblem);
  const warnings = [...problems.map(syncProblem), ...retryNotice(run.stderr)];
  const incomplete = problems.length > 0 || Number(field(summary, 'warned') ?? 0) > 0 || Number(field(summary, 'errored') ?? 0) > 0
    || field(summary, 'success') !== field(summary, 'resources');
  const stop = syncStop(run, summary !== undefined, signal);
  return {
    code: stop?.code ?? 0,
    lines: stop?.lines ?? [],
    issues: refreshIssues(problems),
    progress: log.events.flatMap(syncProgress),
    advice: [
      ...(dryRun || stop?.code === 1 ? limited(log.notes, MAX_NOTES, 'messages', note => [note]) : []),
      ...authAdvice(target, log),
    ],
    ...(incomplete ? { partialFailure: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// Writes the local store, so it runs only after its own approval, never as part of an approved read.
export async function executeReconcileSyncForWorkbench(
  payload: ReconcileSyncPayload, env: NodeJS.ProcessEnv, signal?: AbortSignal, cli: Cli = bundledCliBinary(),
): Promise<ReconcileSyncResult> {
  if (cli.kind === 'missing') return noCli(cli);
  try {
    const target = storeTarget(payload, env);
    return formatSync(target, await runStore(cli.path, syncArgs(payload, target), target, SYNC_LIMITS, signal), Boolean(payload.dryRun), signal);
  } catch (error) {
    if (error instanceof InvalidInput) return { code: 2, lines: [error.message] };
    throw error;
  }
}

export interface ReconcileValues {
  readonly env?: string;
  readonly account?: string;
  readonly 'integration-type'?: string;
  readonly 'funding-event'?: string;
  readonly outstanding?: boolean;
  readonly db?: string;
  readonly 'dry-run'?: boolean;
}

function modeFor(values: ReconcileValues): ReconcileMode | undefined {
  if (values['funding-event'] !== undefined && values.outstanding) throw new InvalidInput('Choose either --funding-event <id> or --outstanding.');
  if (values['funding-event'] !== undefined) return 'funding-event';
  return values.outstanding ? 'outstanding' : undefined;
}

async function pickMode(show: Show): Promise<Pick<ReconcileSubmitPayload, 'mode' | 'fundingEventId'> | undefined> {
  const pick = await show({
    kind: 'menu', title: 'What do you want to reconcile?', index: 0,
    items: [{ label: 'All funding events and outstanding payments' }, { label: 'One funding event' }, { label: 'Outstanding payments only' }],
  });
  if (pick.kind !== 'choose') return;
  if (pick.index !== 1) return { mode: pick.index === 2 ? 'outstanding' : 'all' };
  const input = await show({ kind: 'input', title: 'Enter the funding event ID' });
  return input.kind === 'input' ? { mode: 'funding-event', fundingEventId: fundingEvent(input.value.trim()) } : undefined;
}

// A dry run reads nothing, so it asks nothing and uses the defaults for whatever the command left out.
function dryRunPayload(values: ReconcileValues, env: NodeJS.ProcessEnv): ReconcileSubmitPayload {
  return {
    environment: environmentFor({ env: values.env }, env, true)!, mode: modeFor(values) ?? 'all', fundingEventId: values['funding-event'],
    integrationType: integrationFor(values['integration-type']), accountId: values.account, dbPath: values.db, dryRun: true,
  };
}

async function askPayload(values: ReconcileValues, env: NodeJS.ProcessEnv, show: Show): Promise<ReconcileSubmitPayload | undefined> {
  const preset = modeFor(values);
  if (values.account !== undefined) account(values.account);
  const requested = integrationFor(values['integration-type']);
  const context = platformContext(env);
  const initialScope = scopeFor(context, requested, values.account);
  const environment = environmentFor({ env: values.env }, env, preset !== undefined) ?? await pickEnvironment(show);
  if (!environment) return;
  childEnvironment(environment, env);
  const selection = preset ? { mode: preset, fundingEventId: values['funding-event'] } : await pickMode(show);
  if (!selection) return;
  const scope = await chooseScope(show, context, initialScope, values.account, environments[environment].label);
  return scope && { environment, ...selection, ...scope, dbPath: values.db };
}

function scopeLines({ environment, scope, child }: StoreTarget): string[] {
  const lines = scopePreview(environment, scope, child);
  return scope.integrationType === 'direct' ? [...lines, `Direct: ${DIRECT_SCOPE}`] : lines;
}

const readLines = (plan: Plan) => [
  ...scopeLines(plan),
  `Local store: ${plan.storePath}`,
  'Writes: the CLI can create the local store, upgrade its schema and set owner-only permissions (0600).',
  `Command: ${command(plan.args)}`,
];

const refreshLines = (target: StoreTarget, args: readonly string[]) => [
  ...scopeLines(target),
  'Reads: every page of payments and funding events from Straddle. No payment is created or changed',
  `Writes: synced payments and funding-events to the local SQLite file ${target.storePath}, scoped to ${target.label} · ${target.accountId ? `account ${target.accountId}` : 'Direct (environment only)'}`,
  `Command: ${command(args)}`,
  'Then: repeats the reconcile read you approved',
];

async function approve(show: Show, title: string, action: string, lines: string[]): Promise<boolean> {
  const pick = await show({ kind: 'review', title, lines, index: 0, detour: true, items: [{ label: 'Cancel' }, { label: action }] });
  return pick.kind === 'choose' && pick.index === 1;
}

export interface ReconcileFlow {
  readonly env: NodeJS.ProcessEnv;
  readonly values?: ReconcileValues;
  // Without a screen to ask on, only a dry run is allowed.
  readonly show?: Show;
  readonly cli?: Cli;
  readonly say: (title: string, result: ReconcileRunResult | ReconcileSyncResult, report?: Report) => Promise<void>;
  readonly working?: (message: string) => () => void;
  // Off when the caller needs exactly one result, such as --json.
  readonly offerSync?: boolean;
}

async function whileWorking<T>({ working }: ReconcileFlow, message: string, run: () => Promise<T>): Promise<T> {
  const done = working?.(message);
  try {
    return await run();
  } finally {
    done?.();
  }
}

async function readAndReport(flow: ReconcileFlow, payload: ReconcileSubmitPayload): Promise<ReconcileRunResult> {
  const report = await whileWorking(flow, 'Reading local records…', () => readStore(payload, flow.env, undefined, flow.cli));
  await flow.say(report.result.code ? 'Check the reconcile request' : 'Reconcile results', report.result, report);
  return report.result;
}

async function refreshAndRead(flow: ReconcileFlow, show: Show, payload: ReconcileSubmitPayload): Promise<number | undefined> {
  const { env, cli } = flow;
  const { environment, integrationType, accountId, dbPath } = payload;
  const sync = { environment, integrationType, accountId, dbPath };
  const target = storeTarget(sync, env);
  const title = `Preview local refresh from ${target.label}`;
  if (!await approve(show, title, 'Refresh local records', refreshLines(target, syncArgs(sync, target)))) return;
  const result = await whileWorking(flow, 'Refreshing local records…', () => executeReconcileSyncForWorkbench(sync, env, undefined, cli));
  await flow.say(result.code ? 'Local refresh failed' : 'Local refresh', result);
  if (result.code) return result.code;
  const { code } = await readAndReport(flow, result.partialFailure ? { ...payload, partialRefresh: true } : payload);
  return code || (result.partialFailure ? 1 : 0);
}

// The reconcile conversation: fill in what the command left out, approve the read, show it, then offer a refresh that
// needs its own approval. Both approvals start on Cancel.
export async function runReconcile(flow: ReconcileFlow): Promise<number> {
  const { env, values = {}, show } = flow;
  try {
    if (values['dry-run']) return (await readAndReport(flow, dryRunPayload(values, env))).code;
    modeFor(values);
    if (!show) {
      throw new InvalidInput(`Reconcile requires interactive approval in a terminal. For scripts, pass --dry-run to check the command, or run \`straddle reconcile --json --no-input\` yourself and check \`provenance\` before using a total.`);
    }
    const payload = await askPayload(values, env, show);
    if (!payload) return 0;
    const title = `Preview local reconcile for ${environments[payload.environment].label}`;
    if (!await approve(show, title, 'Read local records once', readLines(planFor(payload, env)))) return 0;
    const result = await readAndReport(flow, payload);
    if (result.code || result.definitive || flow.offerSync === false) return result.code;
    return await refreshAndRead(flow, show, payload) ?? result.code;
  } catch (error) {
    if (!(error instanceof InvalidInput)) throw error;
    await flow.say('Check the reconcile request', { code: 2, lines: [error.message] });
    return 2;
  }
}

const STATUS_LABELS: Readonly<Record<ReconcileStatus, string>> = { complete: 'Complete', partial: 'Partial / Unverified', 'never-synced': 'Never synced' };

const scopeLabel = ({ environment, host, scope, profile }: ReconcileSummary) => [
  `${environments[environment].label} (${host})`, integrations[scope.integrationType],
  `Acting account: ${scope.accountId ? detail(scope.accountId) : 'none'}`, `Profile: ${profile ?? 'none'}`,
  ...(scope.integrationType === 'direct' ? [DIRECT_SCOPE] : []),
].join(' · ');

function summaryLines(summary: ReconcileSummary): string[] {
  const { status, resources, warnings } = summary;
  return [
    `Status: ${STATUS_LABELS[status]}`, `Scope: ${scopeLabel(summary)}`, `Date basis: ${DATE_BASIS}`,
    ...resources.map(({ resource, status: state, lastSyncedAt }) => `${resource}: ${state} · last synced ${lastSyncedAt ?? 'never'}`),
    ...(warnings.length ? ['', 'Warnings:', ...warnings.map(warning => `  ${warning}`)] : []),
    '',
  ];
}

const syncLines = ({ code, lines, progress = [], advice = [], warnings = [] }: ReconcileSyncResult) =>
  [...(code === 1 && !lines.length ? ['The sync failed.'] : lines), ...progress, ...advice, ...warnings];

// Every line of a result, for a screen that has no separate place for the summary or warnings.
export function reconcileResultLines(result: ReconcileRunResult | ReconcileSyncResult): string[] {
  return 'summary' in result && result.summary ? [...summaryLines(result.summary), ...result.lines] : syncLines(result);
}

function reconcileScrollbackDocument(summary: ReconcileSummary, lines: readonly string[], definitive: boolean): ScrollbackDocument {
  return {
    title: 'Straddle Reconcile',
    status: { tone: definitive ? 'success' : 'warning', label: STATUS_LABELS[summary.status] },
    sections: [
      { kind: 'key-values', rows: [['Scope', scopeLabel(summary)], ['Date basis', DATE_BASIS]] },
      {
        kind: 'table', heading: 'Local records', headers: ['Resource', 'Status', 'Last synced'],
        rows: summary.resources.map(({ resource, status, lastSyncedAt }) => [resource, status, lastSyncedAt ?? 'never']),
      },
      { kind: 'bullets', heading: 'Warnings', items: summary.warnings, tone: 'warning' },
      { kind: 'bullets', heading: definitive ? 'Results' : 'Results (partial, unverified)', items: lines.filter(Boolean).map(line => line.trim()) },
    ],
  };
}

export interface ReconcileCommand {
  readonly env: NodeJS.ProcessEnv;
  readonly values: ReconcileValues;
  readonly json?: boolean;
  readonly plain?: boolean;
  readonly cli?: Cli;
  readonly input?: Input;
  readonly output?: Output;
  readonly errorOutput?: Output;
}

function reconcileJson({ result, output }: Report, dryRun: boolean) {
  const { code, lines, summary, definitive = false, dashboardUrl } = result;
  const base = { schema_version: 1, ok: code === 0, dry_run: dryRun };
  if (code) return { ...base, error: { message: lines.join('\n') } };
  if (!summary) return { ...base, definitive, message: lines.join('\n') };
  return {
    ...base, definitive, status: STATUS_LABELS[summary.status], scope: scopeLabel(summary), date_basis: DATE_BASIS, warnings: summary.warnings,
    dashboard_url: dashboardUrl ?? null, result: output,
  };
}

// `straddle-wizard reconcile`. With --json the questions go to stderr, so stdout holds one JSON document.
export async function runReconcileCommand({
  env, values, json = false, plain, cli, input = process.stdin, output = process.stdout, errorOutput = process.stderr,
}: ReconcileCommand): Promise<number> {
  const asks = json ? errorOutput : output;
  const interactive = input.isTTY && asks.isTTY && input.setRawMode;
  const prompts = interactive ? createInlinePrompter({ input, output: asks, plain, env }) : undefined;
  let reported = false;
  const code = await runReconcile({
    env, values, cli, offerSync: !json,
    show: prompts && inlineShow(prompts, line => { asks.write(`${sanitize(line)}\n`); }),
    working: prompts && (message => {
      const spinner = prompts.spinner({ message });
      return () => spinner.stop();
    }),
    async say(_title, result, report) {
      reported = true;
      if (json) {
        output.write(`${JSON.stringify(reconcileJson(report ?? { result }, Boolean(values['dry-run'])), null, 2)}\n`);
        return;
      }
      const styled = 'summary' in result && result.summary
        ? await renderScrollbackReport(reconcileScrollbackDocument(result.summary, result.lines, Boolean(result.definitive)), { output, env, plain }) : null;
      (result.code ? errorOutput : output).write(styled ?? `${reconcileResultLines(result).join('\n')}\n`);
    },
  });
  if (!json || reported) return code;
  output.write(`${JSON.stringify({ schema_version: 1, ok: false, cancelled: true }, null, 2)}\n`);
  return STOPPED;
}
