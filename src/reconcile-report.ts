import { dashboardPaymentDestination, dashboardPaymentGuidance } from './dashboard.ts';
import { detail, environments, integrations, type PlatformScope } from './investigate.ts';
import type { WizardEnvironment } from './programs.ts';
import type { Bucket, FundingEvent, Payment, Provenance, Reconciliation, ReconcileMode, ResourceSync } from './reconcile-records.ts';
import type { ScrollbackDocument, ScrollbackSection } from './tui-scrollback.ts';

export const DATE_BASIS = 'Matched by funding event ID at sync time, not payment creation date. Local snapshot, not a live balance.';
const MAX_SYNC_AGE = 24 * 60 * 60 * 1000;
const REQUIRED_RESOURCES = ['payments', 'funding_events'];
const MAX_GROUPS = 50;
const MAX_PAYMENTS = 20;
const MAX_NOTES = 20;

// ---------- The report: every record, and what it is safe to conclude from them ----------

// Text in a report is ready to show: cleaned of control characters and credentials.
export interface ReconcilePayment {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  // Cents, exactly as the CLI sent it.
  readonly amount: number;
  // Only when it opens this exact payment.
  readonly dashboardUrl?: string;
  // Also counted in another funding event in this result.
  readonly shared?: boolean;
}

export interface ReconcileGroup {
  readonly kind: 'funding-event' | 'outstanding';
  // Funding events only.
  readonly id?: string;
  readonly direction?: string;
  readonly status?: string;
  // Cents. Left out when the store has no record of the event: unknown, never 0.
  readonly amount?: number;
  readonly paymentCount: number;
  readonly paymentTotal: number;
  readonly payments: readonly ReconcilePayment[];
}

// What holds the totals back, or changes how to read them. The CLI can report one problem in three places, and it is listed once.
export type ReconcileIssue =
  | { readonly kind: 'sync'; readonly status: string; readonly resources: readonly string[] }
  | { readonly kind: 'stale' | 'sync-time'; readonly resources: readonly string[] }
  | { readonly kind: 'hidden-records' | 'missing-events'; readonly count: number }
  | { readonly kind: 'shared-payments'; readonly ids: readonly string[] }
  | { readonly kind: 'partial-refresh' | 'incomplete' }
  | { readonly kind: 'cli'; readonly message: string };

export type ReconcileStatus = 'complete' | 'partial' | 'never-synced';

// What was approved, and how to run it again.
interface ReportSource {
  readonly environment: WizardEnvironment;
  readonly scope: PlatformScope;
  readonly mode: ReconcileMode;
  // The local file, with the home directory shown as ~.
  readonly store: string;
  readonly command: string;
  readonly refreshCommand: string;
}

export interface ReconcileSummary extends ReportSource {
  readonly status: ReconcileStatus;
  readonly issues: readonly ReconcileIssue[];
  readonly host: string;
  readonly profile?: string;
  readonly resources: readonly ResourceSync[];
  // Every problem as the CLI and --json word it.
  readonly warnings: readonly string[];
  readonly dashboard: string;
}

export interface ReconcileReport {
  readonly definitive: boolean;
  readonly groups: readonly ReconcileGroup[];
  readonly summary: ReconcileSummary;
  readonly dashboardUrl: string;
}

const isMissingEvent = ({ status, amount }: FundingEvent) => amount === 0 && !status;
const paymentKind = (type: string) => type === 'charge' || type === 'payout' ? type : undefined;

// The printed list follows the first appearance of each payment, not the order in which IDs repeat.
function sharedPayments(events: readonly FundingEvent[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const event of events) {
    for (const id of new Set(event.payments.map(payment => payment.id))) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const shared = new Set<string>();
  for (const [id, count] of counts) if (count > 1) shared.add(id);
  return shared;
}

function groupsOf({ events, outstanding }: Reconciliation, shared: ReadonlySet<string>): ReconcileGroup[] {
  // A store repeats a few types and statuses across every payment, so each is cleaned once.
  const cleaned = new Map<string, string>();
  const clean = (value: string) => {
    const known = cleaned.get(value) ?? detail(value);
    cleaned.set(value, known);
    return known;
  };
  const paymentOf = ({ id, type, status, amount }: Payment): ReconcilePayment => {
    const { url, direct } = dashboardPaymentDestination(paymentKind(type), id);
    return {
      id: detail(id), type: clean(type), status: clean(status), amount, ...(direct ? { dashboardUrl: url } : {}), ...(shared.has(id) ? { shared: true } : {}),
    };
  };
  const totals = ({ count, total, payments }: Bucket) => ({ paymentCount: count, paymentTotal: total, payments: payments.map(paymentOf) });
  return [
    ...events.map((event): ReconcileGroup => ({
      kind: 'funding-event', id: detail(event.id), ...(event.direction ? { direction: clean(event.direction) } : {}), ...(event.status ? { status: clean(event.status) } : {}),
      ...(isMissingEvent(event) ? {} : { amount: event.amount }), ...totals(event),
    })),
    ...(outstanding ? [{ kind: 'outstanding', ...totals(outstanding) } as const] : []),
  ];
}

type Freshness = 'unreported' | 'sync-time' | 'stale';
interface StaleSync { readonly resource: string; readonly problem: Freshness }

// A required resource that looks synced, but was never reported, has no usable time, or is too old.
function staleSyncs(resources: readonly ResourceSync[]): StaleSync[] {
  const now = Date.now();
  return REQUIRED_RESOURCES.flatMap((resource): StaleSync[] => {
    const sync = resources.find(entry => entry.resource === resource);
    if (!sync) return [{ resource, problem: 'unreported' }];
    if (sync.status !== 'complete') return [];
    const stamp = sync.lastSyncedAt ?? '';
    const age = now - Date.parse(stamp);
    if (!Number.isFinite(age) || age < 0 || !stamp.endsWith('Z')) return [{ resource, problem: 'sync-time' }];
    return age > MAX_SYNC_AGE ? [{ resource, problem: 'stale' }] : [];
  });
}

const isUnfinished = ({ status }: ResourceSync) => status !== 'complete';

export function syncIssues(syncs: readonly { readonly resource: string; readonly status: string }[]): ReconcileIssue[] {
  const byStatus = Map.groupBy(syncs, ({ status }) => status);
  return [...byStatus].map(([status, group]) => ({ kind: 'sync', status, resources: [...new Set(group.map(({ resource }) => detail(resource)))] }));
}

// The CLI words an unfinished resource again as a reason and as a warning.
const repeats = (message: string, { resource, status, reason }: ResourceSync) =>
  message === `${resource}: ${reason ?? status}` || message === `No sync recorded for ${resource}.` || message.startsWith(`${resource} sync: ${status}`);

interface Findings {
  readonly reconciliation: Reconciliation;
  readonly stale: readonly StaleSync[];
  readonly shared: ReadonlySet<string>;
  readonly partialRefresh: boolean;
}

function issuesOf({ reconciliation: { events, provenance }, stale, shared, partialRefresh }: Findings): ReconcileIssue[] {
  const { resources, dependentErrors, hiddenLegacyRecords: hidden, incompleteReasons, warnings } = provenance;
  const unfinished = [...resources.filter(isUnfinished), ...dependentErrors];
  const withProblem = (wanted: Freshness) => stale.filter(({ problem }) => problem === wanted).map(({ resource }) => resource);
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
  return shared.size ? [...issues, { kind: 'shared-payments', ids: [...shared].map(detail) }] : issues;
}

function statusOf({ complete, resources }: Provenance, warnings: readonly string[]): ReconcileStatus {
  const all = (status: string) => REQUIRED_RESOURCES.every(name => resources.some(sync => sync.resource === name && sync.status === status));
  if (complete && !warnings.length && all('complete')) return 'complete';
  return all('never_synced') ? 'never-synced' : 'partial';
}

const shownSync = ({ resource, status, lastSyncedAt, reason, detail: cause }: ResourceSync): ResourceSync => ({
  resource: detail(resource), status: detail(status), lastSyncedAt: lastSyncedAt && detail(lastSyncedAt),
  ...(reason ? { reason: detail(reason) } : {}), ...(cause ? { detail: detail(cause) } : {}),
});

export function buildReport(source: ReportSource, reconciliation: Reconciliation, partialRefresh: boolean): ReconcileReport {
  const { events, outstanding, provenance } = reconciliation;
  const shared = sharedPayments(events);
  const stale = staleSyncs(provenance.resources);
  const findings: Findings = { reconciliation, stale, shared, partialRefresh };
  const warnings = warningsOf(findings);
  const status = statusOf(provenance, warnings);
  const payments = [...events, ...(outstanding ? [outstanding] : [])].flatMap(bucket => bucket.payments);
  const only = payments.length === 1 ? payments[0] : undefined;
  const { url, line } = dashboardPaymentGuidance({
    environment: source.environment, accountId: source.scope.accountId, kind: only && paymentKind(only.type), id: only?.id,
  });
  const { environment: host, profile } = provenance.scope;
  return {
    definitive: status === 'complete', groups: status === 'never-synced' ? [] : groupsOf(reconciliation, shared), dashboardUrl: url,
    summary: {
      ...source, status, warnings, issues: issuesOf(findings), host: detail(host), ...(profile ? { profile: detail(profile) } : {}),
      resources: provenance.resources.map(shownSync), dashboard: line,
    },
  };
}

// ---------- Columns, for every screen that shows the records as a table ----------

export interface RecordColumn<T> {
  readonly label: string;
  // For a column too narrow for its label.
  readonly short?: string;
  // The Inspector can show an event and a payment together.
  readonly factLabel?: string;
  readonly cell: (record: T) => string;
  readonly align?: 'right';
  // Columns with a number leave a narrow screen, lowest first. The others always stay.
  readonly leaves?: number;
}

const NOT_APPLICABLE = '—';
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// Straddle amounts are USD cents.
const amountText = (cents: number) => USD.format(cents / 100);

function groupAmount({ kind, amount, paymentTotal }: ReconcileGroup): string {
  if (kind === 'outstanding') return amountText(paymentTotal);
  return amount === undefined ? 'Unknown' : amountText(amount);
}

// Until a full, recent sync confirms the totals, the header says so. It stays in sight while the rows scroll.
export const groupColumns = (definitive: boolean): readonly RecordColumn<ReconcileGroup>[] => [
  { label: 'Funding event', short: 'Event', cell: ({ id }) => id ?? 'Outstanding' },
  { label: 'Direction', cell: ({ direction }) => direction ?? NOT_APPLICABLE, leaves: 1 },
  { label: 'Status', factLabel: 'Event status', cell: ({ status }) => status ?? NOT_APPLICABLE, leaves: 2 },
  { label: 'Payments', cell: ({ paymentCount }) => String(paymentCount), align: 'right', leaves: 3 },
  { label: definitive ? 'Matched' : 'Matched so far', cell: ({ kind, paymentTotal }) => kind === 'outstanding' ? NOT_APPLICABLE : amountText(paymentTotal), align: 'right' },
  { label: 'Amount', cell: groupAmount, align: 'right' },
];

// A payment that other funding events count too says so only where there is one.
export const paymentColumns = (payments: readonly ReconcilePayment[]): readonly RecordColumn<ReconcilePayment>[] => [
  { label: 'Payment', cell: ({ id }) => id },
  { label: 'Type', cell: ({ type }) => type, leaves: 1 },
  { label: 'Status', factLabel: 'Payment status', cell: ({ status }) => status, leaves: 2 },
  ...(payments.some(({ shared }) => shared) ? [{ label: 'Shared', cell: ({ shared }: ReconcilePayment) => shared ? 'Yes' : '' }] : []),
  { label: 'Amount', cell: ({ amount }) => amountText(amount), align: 'right' },
];

// ---------- Plain text, which scripts read: a change here breaks them ----------

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

export const STATUS_LABELS: Readonly<Record<ReconcileStatus, string>> = { complete: 'Complete', partial: 'Partial / Unverified', 'never-synced': 'Never synced' };

const moreText = (count: number, max: number, kind: string) =>
  count > max ? [`${count - max} more ${kind} not shown. Run with --json for the full list.`] : [];

export function limited<T>(items: readonly T[], max: number, kind: string, lines: (item: T) => readonly string[]): string[] {
  return [...items.slice(0, max).flatMap(lines), ...moreText(items.length, max, kind)];
}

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

const STALE_WARNINGS: Readonly<Record<Freshness, string>> = {
  unreported: 'the CLI did not report a sync status.', 'sync-time': 'missing or invalid last sync time.', stale: 'last synced more than 24 hours ago.',
};

const warningsOf = ({ reconciliation: { events, provenance }, stale, partialRefresh }: Findings): string[] => [
  ...provenanceWarnings(provenance),
  ...stale.map(({ resource, problem }) => `${resource}: ${STALE_WARNINGS[problem]}`),
  ...(partialRefresh ? ['The refresh did not complete. These records may be from an earlier sync.'] : []),
  ...limited(events.filter(isMissingEvent), MAX_NOTES, 'missing funding events', ({ id }) =>
    [`Funding event ${detail(id)} has no record in the local store, so its amount is unknown, not zero.`]),
];

const scopeLabel = ({ environment, host, scope, profile }: ReconcileSummary) => [
  `${environments[environment].label} (${host})`,
  ...(scope.accountId ? [integrations[scope.integrationType], `Acting account: ${detail(scope.accountId)}`] : []),
  ...(profile ? [`Profile: ${profile}`] : []),
].join(' · ');

// The `scope` value of --json, which scripts read: it names every part, even one that is not set.
export const jsonScope = ({ environment, host, scope, profile }: ReconcileSummary) => [
  `${environments[environment].label} (${host})`, scope.accountId ? integrations[scope.integrationType] : 'Direct',
  `Acting account: ${scope.accountId ? detail(scope.accountId) : 'none'}`, `Profile: ${profile ?? 'none'}`,
].join(' · ');

const paymentLine = ({ type, id, status, amount, dashboardUrl }: ReconcilePayment) =>
  `  ${type} ${id} · ${status} · ${amount}${dashboardUrl ? ` · ${dashboardUrl}` : ''}`;

function matchedLines(title: string, { paymentCount, paymentTotal, payments }: ReconcileGroup, definitive: boolean): string[] {
  return [
    `${title}${definitive ? '' : ' (partial, unverified)'}: ${plural(paymentCount, 'payment')}, total ${paymentTotal} (minor units)`,
    ...limited(payments, MAX_PAYMENTS, 'payments', payment => [paymentLine(payment)]),
    '',
  ];
}

const eventLines = (event: ReconcileGroup, definitive: boolean) => [
  `Funding event ${event.id} · Status: ${event.status ?? detail(undefined)} · Direction: ${event.direction ?? detail(undefined)}`,
  event.amount === undefined ? 'Funding amount: unknown' : `Funding amount${definitive ? '' : ' (unverified)'}: ${event.amount} (minor units)`,
  ...matchedLines('Matched', event, definitive),
];

function sharedLines(issues: readonly ReconcileIssue[]): string[] {
  const shared = issues.find(issue => issue.kind === 'shared-payments');
  if (!shared) return [];
  return [
    `${plural(shared.ids.length, 'payment')} in more than one funding event. Each event counts the full payment amount, so don't add the matched totals together.`,
    ...limited(shared.ids, MAX_NOTES, 'shared payments', id => [`  ${id}`]),
  ];
}

const NEVER_SYNCED = 'No payments or funding events are synced for this environment and account, so there are no totals to show.';

function totalLines({ groups, definitive, summary: { mode, status, issues } }: ReconcileReport): string[] {
  if (status === 'never-synced') return [NEVER_SYNCED];
  const events = groups.filter(({ kind }) => kind === 'funding-event');
  return [
    ...limited(events, MAX_GROUPS, 'funding events', event => eventLines(event, definitive)),
    ...(mode === 'all' && !events.length ? ['No funding events in this result.'] : []),
    ...groups.filter(({ kind }) => kind === 'outstanding').flatMap(group => matchedLines('Outstanding, not tied to a funding event', group, definitive)),
    ...sharedLines(issues),
  ];
}

const nextLines = ({ definitive, summary: { dashboard, refreshCommand } }: ReconcileReport) =>
  [`Dashboard: ${dashboard}`, ...(definitive ? [] : [`Refresh command: ${refreshCommand}`])];

export function reportLines(report: ReconcileReport): string[] {
  const { status, resources, warnings } = report.summary;
  return [
    `Status: ${STATUS_LABELS[status]}`, `Scope: ${scopeLabel(report.summary)}`, `Date basis: ${DATE_BASIS}`,
    ...resources.map(({ resource, status: state, lastSyncedAt }) => `${resource}: ${state} · last synced ${lastSyncedAt ?? 'never'}`),
    ...(warnings.length ? ['', 'Warnings:', ...warnings.map(warning => `  ${warning}`)] : []),
    '',
    ...totalLines(report), ...nextLines(report),
  ];
}

// ---------- The styled report a terminal prints ----------

const recordTable = <T>(heading: string, columns: readonly RecordColumn<T>[], records: readonly T[]): ScrollbackSection =>
  ({ kind: 'table', heading, headers: columns.map(({ label }) => label), rows: records.map(record => columns.map(({ cell }) => cell(record))) });

function paymentSections({ id, payments }: ReconcileGroup): ScrollbackSection[] {
  const shown = payments.slice(0, MAX_PAYMENTS);
  return [
    recordTable(id ? `Payments in ${id}` : 'Outstanding payments', paymentColumns(shown), shown),
    { kind: 'bullets', items: moreText(payments.length, MAX_PAYMENTS, 'payments') },
  ];
}

export function reportDocument(report: ReconcileReport): ScrollbackDocument {
  const { groups, definitive, summary } = report;
  const shown = [...groups.slice(0, MAX_GROUPS), ...groups.slice(MAX_GROUPS).filter(({ kind }) => kind === 'outstanding')];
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
      recordTable(definitive ? 'Results' : 'Results (partial, unverified)', groupColumns(definitive), shown),
      { kind: 'bullets', items: [...moreText(groups.length, shown.length, 'funding events'), ...(summary.status === 'never-synced' ? [NEVER_SYNCED] : []), ...sharedLines(summary.issues).map(line => line.trim())] },
      ...shown.flatMap(paymentSections),
      { kind: 'bullets', items: nextLines(report) },
    ],
  };
}
