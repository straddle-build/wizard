import { text, truncate, widthOf, type Frame, type Rect } from 'tui';
import { dashboardSelectionNote } from './dashboard.ts';
import { drawButtons, drawInspectorFacts, type Fact, type ViewAction } from './interactive-host.ts';
import { linkLines } from './interactive-models.ts';
import { environments } from './investigate.ts';
import { drawNotes, layoutNotes, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import type { RecordBrowser } from './reconcile-browser.ts';
import type { ResourceSync } from './reconcile-records.ts';
import type { ReconcileIssue, ReconcileStatus, ReconcileSummary } from './reconcile-report.ts';
import type { ReconcileSyncResult } from './reconcile.ts';
import { createStraddleStyles, PALETTE, TONE_MARKS, type BadgeTone } from './tui-theme.ts';

export const environmentLabel = (environment: WizardEnvironment) => environment === 'production' ? 'Production' : 'Sandbox';

// ---------- One sentence for each problem ----------

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const sentenceCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const words = (value: string) => value.replaceAll(/[_-]/g, ' ');
const listed = (resources: readonly string[]) => resources.map(words).join(' and ');

// Every resource name is plural: payments, funding events.
const SYNC_PROBLEMS: Readonly<Record<string, (resources: string) => string>> = {
  denied: resources => `Straddle denied access to ${resources}`,
  error: resources => `${sentenceCase(resources)} failed to sync`,
  never_synced: resources => `${sentenceCase(resources)} have never synced`,
  unreported: resources => `${sentenceCase(resources)} have no sync status`,
};
const unfinishedSync = (resources: string) => `${sentenceCase(resources)} did not finish syncing`;

function issueText(issue: ReconcileIssue): string {
  switch (issue.kind) {
    case 'sync': return (SYNC_PROBLEMS[issue.status] ?? unfinishedSync)(listed(issue.resources));
    case 'sync-time': return `${sentenceCase(listed(issue.resources))} have no valid sync time`;
    case 'stale': return `${sentenceCase(listed(issue.resources))} last synced more than 24 hours ago`;
    case 'hidden-records': return counted(issue.count, 'older record is hidden and not counted', 'older records are hidden and not counted');
    case 'missing-events':
      return counted(issue.count, 'funding event has no local record, so its amount is unknown', 'funding events have no local record, so their amounts are unknown');
    case 'shared-payments':
      return `${counted(issue.ids.length, 'payment is', 'payments are')} in several events, so don't add up totals`;
    case 'partial-refresh': return 'The refresh did not finish, so some records may be old';
    case 'incomplete': return 'The CLI reports these records as incomplete';
    case 'cli': return issue.message;
  }
}

export const issueNotes = (issues: readonly ReconcileIssue[] = []): Note[] => issues.map(issue => ({ text: issueText(issue) }));

export const STATUS_TITLES: Readonly<Record<ReconcileStatus, string>> = {
  complete: 'Complete', partial: 'Partial, unverified', 'never-synced': 'Nothing synced yet',
};

// ---------- How it ended, what limits it, the records, and what to do next ----------

export interface ReportAction extends ViewAction {
  readonly label: string;
  // Used when the full labels do not fit side by side.
  readonly short?: string;
}

export interface Report {
  readonly environment: WizardEnvironment;
  readonly title: string;
  readonly tone: BadgeTone;
  readonly notes: readonly Note[];
  readonly records?: RecordBrowser;
  // The first one matters most.
  readonly actions: readonly ReportAction[];
}

const NOTES = 'reconcile-notes';
const actionId = ({ key }: ReportAction) => `reconcile-action-${key}`;

function drawStatus(frame: Frame, rect: Rect, { environment, title, tone, records }: Report, scrolls: boolean, mono: boolean) {
  const styles = createStraddleStyles(mono);
  const after = text(frame, rect.x, rect.y, environmentLabel(environment), styles.heading, rect) + 2;
  const end = text(frame, after, rect.y, truncate(`${TONE_MARKS[tone]} ${title}`, rect.x + rect.columns - after), styles.badge(tone, PALETTE.canvas), rect);
  if (!records || !scrolls) return;
  const { index, count } = records.position();
  const position = `${index + 1} of ${count}`;
  const x = rect.x + rect.columns - widthOf(position);
  if (x > end + 1) text(frame, x, rect.y, position, styles.muted, rect);
}

function drawActions(frame: Frame, rect: Rect, actions: readonly ReportAction[], mono: boolean) {
  const fits = actions.reduce((sum, { label }) => sum + widthOf(label) + 5, -1) <= rect.columns;
  drawButtons(frame, rect, mono, actions.map((action, i) => ({
    id: actionId(action), label: fits ? action.label : action.short ?? action.label, primary: i === 0, onPress: action.run,
  })));
}

// Every problem stays in sight, so the table gives up its rows first. Returns what takes the keys.
export function drawReport(frame: Frame, rect: Rect, report: Report, mono: boolean): string {
  const { notes, records, actions } = report;
  const lines = layoutNotes(notes, rect.columns);
  const { least, all } = records?.rows() ?? { least: 0, all: 0 };
  const gaps = records ? 2 : 1;
  // A short screen keeps the blank rows only when everything fits beside them.
  const gap = rect.rows >= 12 || rect.rows - 2 - gaps >= lines.length + all ? 1 : 0;
  const room = rect.rows - 2 - gap * gaps;
  const noteRows = Math.min(lines.length, Math.max(0, room - least));
  const recordRows = Math.min(all, room - noteRows);
  drawStatus(frame, rect, report, recordRows < all, mono);
  const styles = createStraddleStyles(mono);
  if (noteRows) drawNotes(frame, { ...rect, y: rect.y + 1, rows: noteRows }, { id: NOTES, lines, styles, bg: PALETTE.canvas });
  const top = rect.y + 1 + noteRows + gap;
  records?.draw(frame, { ...rect, y: top, rows: recordRows });
  drawActions(frame, { ...rect, y: records ? top + recordRows + gap : top, rows: 1 }, actions, mono);
  return records?.focusTarget() ?? (lines.length > noteRows ? NOTES : actionId(actions[0]!));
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
    label: `${sentenceCase(words(resource))} sync`, tone: status === 'complete' ? 'body' : 'warning',
    text: `${sentenceCase(words(status))}${cause ? ` (${cause})` : ''}${lastSyncedAt ? `, ${localTime(lastSyncedAt)}` : ''}`,
  };
}

const BASIS: Fact = { label: 'Matched by', text: 'Event ID at the last sync, not live' };

// The host shows only when it is not the environment's own, such as a loopback server.
function sourceFacts({ environment, host, scope, profile, store, command }: ReconcileSummary, shell: WizardEnvironment): Fact[] {
  return [
    // The status line names it too, but not under a dialog, where the shell names another.
    ...(environment === shell ? [] : [{ label: 'Environment', text: environmentLabel(environment) }]),
    ...(host === environments[environment].origin ? [] : [{ label: 'Host', text: host, tone: 'warning' } as const]),
    { label: 'Account', text: scope.accountId ?? "Direct. The store can hold another Direct account's records, so give each account its own --db file." },
    ...(profile ? [{ label: 'Profile', text: profile }] : []),
    { label: 'Store', text: store },
    { label: 'Ran', text: command },
  ];
}

// A blank row sets each group apart.
const grouped = (groups: readonly (readonly Fact[])[]): Fact[] =>
  groups.filter(group => group.length).flatMap((group, i) => i ? [{ label: '', text: '' }, ...group] : group);

const messageNotes = (title: string, messages: readonly string[] = []): Note[] =>
  messages.length ? [{ text: '' }, { text: title, tone: 'paper' }, ...messages.map((message): Note => ({ text: message, bullet: true }))] : [];

interface Inspected {
  // What the shell is set to now.
  readonly environment: WizardEnvironment;
  readonly summary?: ReconcileSummary;
  // What O opens. A toast is too short for it when no browser opens.
  readonly url?: string;
  // What the tables leave out of the selected event and payment.
  readonly record?: readonly Fact[];
  readonly sync?: Pick<ReconcileSyncResult, 'warnings' | 'progress'>;
}

export function drawReconcileInspector(frame: Frame, rect: Rect, { environment, summary, url, record = [], sync }: Inspected, mono: boolean) {
  // The last column belongs to the scrollbar.
  const link = summary && url ? [
    { label: '', text: dashboardSelectionNote(summary.environment, summary.scope.accountId) },
    ...linkLines(url, rect.columns - 1).map(line => ({ label: '', text: line })),
  ] : [];
  const facts = summary ? grouped([[...record, ...link], [...summary.resources.map(resourceFact), BASIS], sourceFacts(summary, environment)]) : [BASIS];
  drawInspectorFacts(frame, rect, 'reconcile', facts, mono, [
    ...messageNotes('CLI warnings', summary?.warnings), ...messageNotes('Last refresh', [...(sync?.warnings ?? []), ...(sync?.progress ?? [])]),
  ]);
}
