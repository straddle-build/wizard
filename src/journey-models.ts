import type { ClientName } from './clients.ts';
import { redact } from './log.ts';
import type { PlanDecisionLog } from './plan-decisions.ts';
import { skillRecordFor, skillRoute, type ProgramName, type SkillName, type WizardEnvironment } from './programs.ts';
import { oneLine, type StepProgress } from './progress.ts';
import type { ReadinessSnapshot, UpfrontSetupAction } from './readiness.ts';
import type { RevisionImpact } from './revision.ts';
import { sanitize } from './tui.ts';

// View models for the guided run. Node 22 loads this module, so it must never import 'tui' or a module that does.

export type StatusGlyph = '✓' | '▶' | '○' | '×' | '·';
export type RowTone = 'success' | 'warning' | 'danger' | 'paper' | 'muted' | 'wizard';

export interface JourneyActionOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
  readonly primary?: boolean;
}

// Control characters go first, so they cannot split a secret across the redaction rules.
const cleanUntrusted = (value: string) => oneLine(redact(sanitize(value), { prose: true }));
const cleanLines = (values: readonly string[] = []) => values.map(cleanUntrusted).filter(Boolean);

// An explicit index wins, then the primary action, then the first one.
function defaultActionIndex(actions: readonly JourneyActionOption[], index: number | undefined): number {
  const wanted = index ?? actions.findIndex(action => action.primary);
  return Math.max(0, Math.min(wanted, actions.length - 1));
}

const meter = (completed: number, total: number) => total > 0 ? Math.min(1, completed / total) : 0;

// ---------- Readiness ----------

export interface ReadinessRow {
  readonly id: string;
  readonly label: string;
  readonly glyph: StatusGlyph;
  readonly status: string;
  readonly detail?: string;
  readonly tone: RowTone;
}

export interface ReadinessViewModel<T extends string = string> {
  readonly title: string;
  readonly subtitle?: string;
  readonly environment: WizardEnvironment;
  readonly completed: number;
  readonly total: number;
  readonly meterValue: number;
  readonly meterLabel: string;
  readonly rows: readonly ReadinessRow[];
  readonly notices: readonly string[];
  readonly separateApprovalsNote?: string;
  readonly actions: readonly JourneyActionOption<T>[];
  readonly defaultIndex: number;
}

export interface BuildReadinessViewOptions<T extends string = string> {
  readonly title: string;
  readonly subtitle?: string;
  readonly environment: WizardEnvironment;
  readonly completed?: readonly string[];
  readonly current?: string;
  readonly totalChecks?: number;
  readonly detailRows?: readonly (readonly [string, string])[];
  readonly planActions?: readonly { readonly id: string; readonly summary: string; readonly target: string }[];
  readonly snapshot?: ReadinessSnapshot;
  readonly failureReason?: string;
  readonly notices?: readonly string[];
  readonly separateApprovalsNote?: string;
  readonly actions?: readonly JourneyActionOption<T>[];
  readonly defaultIndex?: number;
}

// How runUpfrontSetupChecks announces each approved action, so a check keeps one row from planned to verified.
const CHECKS: readonly { readonly id: UpfrontSetupAction['id']; readonly label: string; readonly running: string; readonly done: string }[] = [
  { id: 'download-skills', label: 'Straddle skills', running: 'Downloading and verifying Straddle skills', done: 'Bundle ' },
  { id: 'check-cli-sandbox', label: 'Sandbox CLI', running: 'Checking Straddle CLI', done: 'Sandbox CLI ' },
  { id: 'check-managed-mcp', label: 'Managed API MCP', running: 'Checking managed API MCP', done: 'Managed API MCP ' },
];

function checkRows(opts: BuildReadinessViewOptions, completed: readonly string[]): ReadinessRow[] {
  const rows: ReadinessRow[] = [];
  const started = new Set<string>();
  completed.forEach((text, i) => {
    const check = CHECKS.find(item => text.startsWith(item.done));
    if (!check) {
      rows.push({ id: `done:${i}`, label: text, glyph: '✓', status: 'Done', tone: 'success' });
      return;
    }
    started.add(check.id);
    // An optional check that could not finish is reported as complete, but nothing was verified.
    const unavailable = /^unavailable\b\s*(?:\((.*)\))?/.exec(text.slice(check.done.length));
    rows.push(unavailable
      ? { id: check.id, label: check.label, glyph: '·', status: 'Unavailable', ...(unavailable[1] ? { detail: unavailable[1] } : {}), tone: 'warning' }
      : { id: check.id, label: check.label, glyph: '✓', status: 'Verified', tone: 'success' });
  });

  const current = opts.current ? cleanUntrusted(opts.current).replace(/(?:…|\.\.\.)$/, '') : '';
  const failure = opts.failureReason ? cleanUntrusted(opts.failureReason) : '';
  if (current || failure) {
    const check = CHECKS.find(item => current.startsWith(item.running));
    if (check) started.add(check.id);
    const row = { id: check?.id ?? 'current', label: check?.label ?? (current || 'Setup check') };
    rows.push(failure
      ? { ...row, glyph: '×', status: 'Failed', detail: failure, tone: 'danger' }
      : { ...row, glyph: '▶', status: 'Checking', tone: 'wizard' });
  }

  for (const { id, summary, target } of opts.planActions ?? []) {
    if (started.has(id)) continue;
    rows.push({
      id, label: CHECKS.find(item => item.id === id)?.label ?? oneLine(id), glyph: '○', status: failure ? 'Not run' : 'Will run', tone: 'muted',
      // What a check sends and where matters while it is still a question. Once the checks run, it is noise.
      ...(current || failure ? {} : { detail: `${oneLine(summary)} (${oneLine(target)})` }),
    });
  }
  return rows;
}

const CREDENTIALS: Record<ReadinessSnapshot['credentials'], string> = {
  'saved-cli-sandbox': 'Saved Straddle CLI login (Sandbox)',
  'saved-cli-production': 'Saved Straddle CLI login (Production)',
  'env-var': 'STRADDLE_API_KEY in your shell',
  none: 'None selected',
};
const ACCESS: Record<ReadinessSnapshot['access'], string> = { direct: 'Direct', embed: 'Embed', unknown: 'Access unknown' };
const CHECK_STATUS: Record<ReadinessSnapshot['cliAuth'], Pick<ReadinessRow, 'glyph' | 'status' | 'tone'>> = {
  passed: { glyph: '✓', status: 'Passed', tone: 'success' },
  failed: { glyph: '×', status: 'Failed', tone: 'danger' },
  'not-run': { glyph: '○', status: 'Not run', tone: 'muted' },
};
const API_MCP: Record<ReadinessSnapshot['apiMcp'], Pick<ReadinessRow, 'glyph' | 'status' | 'tone'>> = {
  'managed-stdio-verified': { glyph: '✓', status: 'Managed by the Straddle CLI, verified', tone: 'success' },
  'managed-stdio-configured': { glyph: '·', status: 'Managed by the Straddle CLI, not checked', tone: 'paper' },
  'oauth-default': { glyph: '·', status: 'Sign in from your coding agent', tone: 'paper' },
  unavailable: { glyph: '·', status: 'Unavailable', tone: 'warning' },
  'not-run': { glyph: '○', status: 'Not run', tone: 'muted' },
};
const APP_ENV: Record<Exclude<ReadinessSnapshot['appEnv'], 'not-needed'>, string> = {
  written: 'Written', 'already-set': 'Already set', skipped: 'Skipped',
};

function snapshotRows(snapshot: ReadinessSnapshot): ReadinessRow[] {
  const scope = snapshot.accountScope === 'unknown' ? 'account not confirmed' : oneLine(snapshot.accountScope);
  return [
    { id: 'credentials', label: 'Credentials', glyph: '·', status: CREDENTIALS[snapshot.credentials], tone: snapshot.credentials === 'none' ? 'muted' : 'paper' },
    ...(snapshot.credentials === 'none' ? [] : [{ id: 'account', label: 'Account', glyph: '·', status: `${ACCESS[snapshot.access]} · ${scope}`, tone: 'paper' } as const]),
    { id: 'cli-reachability', label: 'CLI connection', ...CHECK_STATUS[snapshot.cliReachability] },
    { id: 'cli-auth', label: 'CLI sign-in', ...CHECK_STATUS[snapshot.cliAuth] },
    { id: 'api-mcp', label: 'API MCP', ...API_MCP[snapshot.apiMcp] },
    ...(snapshot.appEnv === 'not-needed' ? [] : [{
      id: 'app-env', label: 'App env file', glyph: '·', status: APP_ENV[snapshot.appEnv], ...(snapshot.appEnvFile ? { detail: snapshot.appEnvFile } : {}), tone: 'paper',
    } as const]),
  ];
}

export function buildReadinessViewModel<T extends string = string>(
  opts: BuildReadinessViewOptions<T>,
): ReadinessViewModel<T> {
  const done = cleanLines(opts.completed);
  const checks = checkRows(opts, done);
  const snapshot = opts.snapshot ? snapshotRows(opts.snapshot) : [];
  const details = (opts.detailRows ?? []).map(([label, value], i): ReadinessRow => (
    { id: `detail:${i}`, label: oneLine(label), glyph: '·', status: oneLine(value), tone: 'paper' }));
  // The meter counts this run's checks. Without any, it counts the checks a saved snapshot records.
  const counted = checks.length ? checks : snapshot.filter(row => row.id === 'cli-reachability' || row.id === 'cli-auth' || row.id === 'api-mcp');
  const completed = checks.length ? done.length : counted.filter(row => row.glyph === '✓').length;
  const total = Math.max(completed, opts.totalChecks ?? counted.length);
  const actions = opts.actions ?? [];
  return {
    title: oneLine(opts.title),
    ...(opts.subtitle ? { subtitle: oneLine(opts.subtitle) } : {}),
    environment: opts.environment,
    completed,
    total,
    meterValue: meter(completed, total),
    meterLabel: total ? `${completed} of ${total} checks` : 'No checks to run',
    rows: [...checks, ...snapshot, ...details],
    notices: cleanLines(opts.notices),
    ...(opts.separateApprovalsNote ? { separateApprovalsNote: oneLine(opts.separateApprovalsNote) } : {}),
    actions,
    defaultIndex: defaultActionIndex(actions, opts.defaultIndex),
  };
}

// ---------- Live status ----------

export const HANDOFF_LEGEND = "✓ means the file and your agent's handoff agree. I read each file myself; a handoff is what your agent reported.";
export const FILE_LEGEND = "✓ means the file says the step is done. I read each file myself; I can't see your agent's handoffs here.";

export interface LiveStepRow {
  readonly skill: SkillName;
  readonly mark: '✓' | '▶' | '○';
  readonly title: string;
  readonly fileStatus: string;
  readonly handoff: string;
  readonly progress: string;
  readonly tone: RowTone;
}

export interface LiveStatusViewModel<T extends string = string> {
  readonly title: string;
  readonly subtitle?: string;
  readonly environment: WizardEnvironment;
  readonly agentLabel?: string;
  readonly currentAction: string;
  readonly waitingForUser: boolean | 'unknown';
  readonly waitingDetail: string;
  readonly completed: number;
  readonly total: number;
  readonly meterValue: number;
  readonly activeStep?: SkillName;
  readonly steps: readonly LiveStepRow[];
  readonly readinessSummary: readonly (readonly [string, string])[];
  readonly notes: readonly string[];
  readonly eventNote?: string;
  readonly legend: string;
  readonly actions: readonly JourneyActionOption<T>[];
  readonly defaultIndex: number;
  readonly shortcuts: readonly { readonly key: string; readonly label: string }[];
}

export interface BuildLiveStatusViewOptions<T extends string = string> {
  readonly title: string;
  readonly subtitle?: string;
  readonly environment: WizardEnvironment;
  readonly agentLabel?: string;
  readonly items: readonly StepProgress[];
  readonly observed: boolean;
  readonly program?: ProgramName;
  readonly start?: SkillName;
  readonly currentAction: string;
  readonly waitingForUser: boolean | 'unknown';
  readonly waitingDetail: string;
  readonly readinessSummary?: readonly (readonly [string, string])[];
  readonly notes?: readonly string[];
  readonly eventNote?: string | null;
  readonly actions?: readonly JourneyActionOption<T>[];
  readonly defaultIndex?: number;
  readonly shortcuts?: readonly { readonly key: string; readonly label: string }[];
}

function stepRow(item: StepProgress, current: boolean, observed: boolean, program?: ProgramName): LiveStepRow {
  const { skill, record, reported, entered, total, done, skipped } = item;
  const file = skillRecordFor(skill, program)?.file;
  return {
    skill,
    mark: done ? '✓' : !skipped && (current || entered) ? '▶' : '○',
    title: oneLine(skillRoute(skill).title),
    fileStatus: skipped ? 'skipped: you finished after Test' : record && file ? `${file}: ${cleanUntrusted(record.detail)}` : 'writes no status file',
    handoff: !reported ? 'no handoff reported'
      : reported.kind === 'abort' ? `reported STRADDLE_ABORT${reported.reason ? ` (${cleanUntrusted(reported.reason)})` : ''}`
        : `reported ${reported.status ? cleanUntrusted(reported.status) : 'a handoff with no status'}`,
    progress: observed ? `${total ? `${entered} of ${total}` : entered} step file${(total || entered) === 1 ? '' : 's'} opened` : 'progress not observable',
    tone: done ? 'success' : skipped ? 'muted' : reported?.kind === 'abort' ? 'danger' : current || entered ? 'wizard' : 'muted',
  };
}

export function buildLiveStatusViewModel<T extends string = string>(
  opts: BuildLiveStatusViewOptions<T>,
): LiveStatusViewModel<T> {
  const { items, observed, program } = opts;
  // The same current step and completed count as statusLine and formatProgramRunStatus print in plain output.
  const from = Math.max(0, items.findIndex(item => item.skill === opts.start));
  const active = items.findIndex((item, i) => i >= from && !item.finished);
  const completed = items.filter(item => item.done || item.skipped).length;
  const allFinished = items.length > 0 && items.every(item => item.finished);
  const actions = opts.actions ?? [];
  const eventNote = opts.eventNote ? cleanUntrusted(opts.eventNote) : '';
  return {
    title: oneLine(opts.title),
    ...(opts.subtitle ? { subtitle: oneLine(opts.subtitle) } : {}),
    environment: opts.environment,
    ...(opts.agentLabel ? { agentLabel: oneLine(opts.agentLabel) } : {}),
    currentAction: cleanUntrusted(opts.currentAction)
      || (active >= 0 ? oneLine(skillRoute(items[active]!.skill).title) : allFinished ? 'All steps complete' : 'Idle'),
    waitingForUser: opts.waitingForUser,
    waitingDetail: cleanUntrusted(opts.waitingDetail) || (opts.waitingForUser === 'unknown' ? 'Check your agent for prompts or approvals' : ''),
    completed,
    total: items.length,
    meterValue: meter(completed, items.length),
    activeStep: items[active]?.skill,
    steps: items.map((item, i) => stepRow(item, i === active, observed, program)),
    readinessSummary: (opts.readinessSummary ?? []).map(([label, value]) => [oneLine(label), oneLine(value)] as const),
    notes: cleanLines(opts.notes),
    ...(eventNote ? { eventNote } : {}),
    legend: observed ? HANDOFF_LEGEND : FILE_LEGEND,
    actions,
    defaultIndex: defaultActionIndex(actions, opts.defaultIndex),
    shortcuts: opts.shortcuts ?? [],
  };
}

// ---------- Answer revision ----------

export type RevisionFieldKey =
  | 'products'
  | 'integrationType'
  | 'sdk'
  | 'notificationPath'
  | 'context'
  | 'client'
  | 'mode';

export interface RevisionFieldOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
  readonly tag?: string;
}

export interface RevisionFieldRow {
  readonly key: RevisionFieldKey;
  readonly index: number;
  readonly label: string;
  readonly valueLabel: string;
  readonly changed: boolean;
  readonly options?: readonly RevisionFieldOption[];
  readonly currentValue?: string;
}

export interface RevisionContextEditorModel {
  readonly language: string;
  readonly framework: string;
  readonly languages: readonly string[];
}

export interface RevisionViewModel {
  readonly title: string;
  readonly environment: WizardEnvironment;
  readonly rows: readonly RevisionFieldRow[];
  readonly impact: RevisionImpact;
  readonly planLog?: PlanDecisionLog;
  readonly dirty: boolean;
  readonly contextEditor?: RevisionContextEditorModel;
  readonly privacyLines?: readonly string[];
}

// ---------- Agent and mode pickers ----------

export interface PickerOption<T = string> {
  readonly value: T;
  readonly label: string;
  readonly tag?: string;
  readonly hint?: string;
  readonly detail?: string;
}

export interface JourneyPickerViewModel<T = string> {
  readonly title: string;
  readonly subtitle?: string;
  readonly environment: WizardEnvironment;
  readonly options: readonly PickerOption<T>[];
  readonly defaultIndex: number;
  readonly nestedAgent?: ClientName | null;
  readonly notice?: string;
  readonly shortcuts?: readonly { readonly key: string; readonly label: string }[];
  readonly privacyLines?: readonly string[];
}
