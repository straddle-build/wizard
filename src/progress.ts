// Where a run stands, from two sources the Wizard keeps apart: the contract files the skills write, which the Wizard
// reads itself, and the events the client exposes (observed step entries, and the markers the agent printed), with
// the Wizard's own record of a choice to finish without Go Live.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { resolveAddCapability, type AddCapability } from './add.ts';
import { readRepoFile } from './discovery.ts';
import { outsideFence, stepEntries, type ObservedEvent, type ReportedMarker } from './events.ts';
import { ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, INTEGRATION_PLAN, MIGRATION_PLAN, isKnownSkill, skillRecordFor, skillReportFor, skillRoute, type ProgramName, type SkillName } from './programs.ts';
import { sanitize } from './tui.ts';

// The first `Label: value` line, plain or as a list item, as the skills write their status headers.
export function header(textContent: string, label: string): string | undefined {
  return new RegExp(`^[ \\t]*(?:- )?${label}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(textContent)?.[1];
}

export const oneLine = (value: string) => sanitize(value).replace(/\s+/g, ' ').trim();

const TABLE_SEPARATOR_CELL = /^:?-{1,}:?$/;

// The first section whose heading starts with `heading`, at any level from `##`, so a revised plan's
// `## Future Sandbox writes (revised)` or a run's `### Server-side resources` still matches. It ends at the next heading
// of the same or a higher level outside fenced code blocks.
export function section(textContent: string, heading: string): string[] {
  const lines = textContent.split(/\r?\n/);
  const name = heading.toLowerCase();
  const outside = outsideFence();
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!outside(line)) continue;
    const match = /^(#{2,6}) +(.*)$/.exec(line.trim());
    if (match && match[2]!.toLowerCase().startsWith(name)) {
      start = i;
      level = match[1]!.length;
      break;
    }
  }
  if (start < 0) return [];
  const closes = new RegExp(`^#{1,${level}} `);
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (outside(line) && closes.test(line.trim())) break;
    body.push(line);
  }
  return body;
}

// Splits one Markdown pipe-table row without breaking on pipes inside inline backtick code spans (single or
// multi-backtick) or escaped `\|`.
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (s[i + ticks] === '`') ticks++;
      let close = -1;
      for (let j = i + ticks; j < s.length;) {
        if (s[j] === '`') {
          let run = 1;
          while (s[j + run] === '`') run++;
          if (run === ticks) { close = j; break; }
          j += run;
        } else {
          j++;
        }
      }
      if (close >= 0) {
        current += s.slice(i, close + ticks);
        i = close + ticks - 1;
      } else {
        current += s.slice(i, i + ticks);
        i += ticks - 1;
      }
      continue;
    }
    if (ch === '\\' && s[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      if (i === s.length - 1) break;
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function tableRows(lines: readonly string[]): Record<string, string>[] {
  const outside = outsideFence();
  const table: string[] = [];
  let inTable = false;
  for (const line of lines) {
    if (!outside(line)) {
      if (inTable) break;
      continue;
    }
    if (line.trim().startsWith('|')) {
      inTable = true;
      table.push(line);
    } else if (inTable) {
      break;
    }
  }
  if (table.length < 2) return [];
  const head = splitTableRow(table[0]!);
  const sep = splitTableRow(table[1]!);
  const startRow = sep.length > 0 && sep.every((c) => TABLE_SEPARATOR_CELL.test(c)) ? 2 : 1;
  return table.slice(startRow).map((l) => {
    const row = splitTableRow(l);
    return Object.fromEntries(head.map((h, i) => [h, row[i] ?? '']));
  });
}

// `not ready (2 gaps)` → `not ready`.
const statusWord = (value: string | undefined) => value?.split(' (')[0]!.trim().toLowerCase();

// The plan approval hash the skills record (straddle-integrate step 1, Recorded approval): SHA-256 of the plan without
// its `- Plan state:` and `- Approval:` lines, byte for byte what
// `grep -v -e '^- Plan state:' -e '^- Approval:' <plan> | sha256sum` hashes.
export function approvalHash(plan: string): string {
  const lines = plan.split('\n');
  if (plan.endsWith('\n')) lines.pop();
  const kept = lines.filter((l) => !l.startsWith('- Plan state:') && !l.startsWith('- Approval:'));
  return createHash('sha256').update(kept.map((l) => `${l}\n`).join('')).digest('hex');
}

export type PlanApprovalState =
  | 'approved'
  | 'unapproved'
  | 'modified-after-approval'
  | 'missing-hash'
  | 'skipped'
  | 'missing';

export interface PlanApprovalStatus {
  file: string;
  state: PlanApprovalState;
  adopted: boolean;
  planState: string | null;
  hash: string | null;
  detail: string;
}

export function isAdoptedBaseline(planText: string): boolean {
  return statusWord(header(planText, 'Plan origin')) === 'adopted';
}

export function planApprovalFromText(file: string, text: string, capability?: AddCapability): PlanApprovalStatus {
  const adopted = isAdoptedBaseline(text);
  const planState = header(text, 'Plan state') ?? 'not recorded';
  if (statusWord(planState) !== 'approved') {
    return { file, state: 'unapproved', adopted, planState, hash: null, detail: `Plan state: ${planState}` };
  }
  if (file === ADD_PLAN) {
    const rawTarget = header(text, 'Target capability');
    const target = rawTarget ? resolveAddCapability(rawTarget) : null;
    if (statusWord(header(text, 'Plan origin')) !== 'additive' || !target?.ok || (capability && target.capability !== capability)) {
      return { file, state: 'unapproved', adopted, planState, hash: null, detail: `Expected an additive plan for ${capability ?? 'a supported target capability'}` };
    }
  }
  const recorded = /sha256 ([0-9a-f]{64})\b/i.exec(header(text, 'Approval') ?? '')?.[1]?.toLowerCase() ?? null;
  const hash = approvalHash(text);
  if (!recorded) {
    return { file, state: 'missing-hash', adopted, planState, hash: null, detail: 'Approved, but no approval hash is recorded' };
  }
  if (recorded !== hash) {
    return { file, state: 'modified-after-approval', adopted, planState, hash: null, detail: 'the plan changed after you approved it' };
  }
  return { file, state: 'approved', adopted, planState, hash, detail: 'Plan state: Approved. The plan is unchanged.' };
}

export function planApprovalStatus(repo: string, exclude: readonly string[], file: string = INTEGRATION_PLAN, capability?: AddCapability): PlanApprovalStatus {
  const plan = readRepoFile(repo, file, exclude);
  if (plan.kind === 'absent') return { file, state: 'missing', adopted: false, planState: null, hash: null, detail: 'not written yet' };
  if (plan.kind === 'skipped') return { file, state: 'skipped', adopted: false, planState: null, hash: null, detail: `not opened: ${plan.reason}` };
  return planApprovalFromText(file, plan.text, capability);
}

// `hash`: the plan hash the file is for: a finished plan's approved hash, or the `Plan hash:` a report names.
export interface StepRecord { done: boolean; detail: string; hash?: string }
type Read = (name: string) => { text: string } | { missing: string };

// A plan is done when it says Approved and its recorded hash is the current content's: an edit after approval voids it.
function planRecord(read: Read, file: string, capability?: AddCapability): StepRecord {
  const plan = read(file);
  if ('missing' in plan) return { done: false, detail: plan.missing };
  const status = planApprovalFromText(file, plan.text, capability);
  return status.state === 'approved'
    ? { done: true, detail: status.detail, hash: status.hash! }
    : { done: false, detail: status.detail };
}

// A report is done when its Status says so and, where it names a plan, it was made for the current approved plan: the
// plan its `Plan:` line names.
function reportRecord(read: Read, file: string, complete: string, forPlan: boolean, requiredPlanFile?: string, capability?: AddCapability): StepRecord {
  const report = read(file);
  if ('missing' in report) return { done: false, detail: report.missing };
  const status = header(report.text, 'Status') ?? 'not recorded';
  const hash = header(report.text, 'Plan hash');
  if (statusWord(status) !== complete) return { done: false, detail: `Status: ${status}`, hash };
  if (!forPlan) return { done: true, detail: `Status: ${status}` };
  const declaredPlan = header(report.text, 'Plan')?.trim();
  const normalizedPlan = declaredPlan ? posix.normalize(declaredPlan) : '';
  if (requiredPlanFile && normalizedPlan !== requiredPlanFile) {
    return { done: false, detail: `Status: ${status}, but expected Plan: ${requiredPlanFile}`, hash };
  }
  // `./straddle-migration-plan.md` names the same file.
  const planFile = requiredPlanFile ?? (normalizedPlan === MIGRATION_PLAN ? MIGRATION_PLAN : INTEGRATION_PLAN);
  const plan = planRecord(read, planFile, capability);
  if (!plan.done) return { done: false, detail: `Status: ${status}, but ${planFile} is not approved as it stands`, hash };
  if (hash !== plan.hash) return { done: false, detail: `Status: ${status}, but for an earlier version of ${planFile}`, hash };
  const gap = file === 'straddle-test-evidence.md' || file === ADD_TEST_EVIDENCE ? testEvidenceIncompleteReason(report.text) : null;
  if (gap) return { done: false, detail: `Status: ${status}, but ${gap}`, hash };
  return { done: true, detail: `Status: ${status}, for the current approved plan`, hash };
}

// What the step's contract file says, read under discovery's boundary: never a symlink or an excluded path.
export function stepRecord(repo: string, exclude: readonly string[], skill: SkillName, program?: ProgramName, capability?: AddCapability): StepRecord | null {
  const record = skillRecordFor(skill, program);
  if (!record) return null;
  const read: Read = (name) => {
    const f = readRepoFile(repo, name, exclude);
    return f.kind === 'read' ? { text: f.text } : { missing: f.kind === 'absent' ? 'not written yet' : `not opened: ${f.reason}` };
  };
  if (!record.finished) return planRecord(read, record.file, capability);
  // Setup comes before any plan; every later report counts only for the current approved plan.
  return reportRecord(read, record.file, record.finished, skill !== 'straddle-setup', record.planFile, capability);
}

export interface StepProgress {
  skill: SkillName;
  record: StepRecord | null;
  // Distinct step files the client showed the agent opening, out of the skill's step files.
  entered: number;
  total: number;
  // The agent's last handoff or abort for this skill.
  reported: ReportedMarker | undefined;
  // Ticked: the Wizard's own evidence (the file, or observed step entries for a skill without one) and the agent's
  // report agree. Where the Wizard sees no report (Cursor, Manual), the file alone.
  done: boolean;
  // Finished for the resume rule: the file says so. A skill without a file is finished when it is ticked.
  finished: boolean;
  // Finished without running: you chose to finish the program after Test, for the plan Test is complete at.
  skipped: boolean;
}

// `observed`: the client shows the Wizard the agent's handoffs (Claude Code and Codex in Auto).
export function progress(repo: string, exclude: readonly string[], steps: ReadonlyArray<{ skill: SkillName; total: number }>, events: readonly ObservedEvent[], observed: boolean, program?: ProgramName, capability?: AddCapability): StepProgress[] {
  const items = steps.map(({ skill, total }) => {
    const record = stepRecord(repo, exclude, skill, program, capability);
    const entered = stepEntries(events, skill).length;
    const reported = events.findLast((e) => e.kind === 'marker' && e.marker.skill === skill && e.marker.kind !== 'progress');
    const marker = reported?.kind === 'marker' ? reported.marker : undefined;
    const route = skillRoute(skill);
    const agrees = marker?.kind === 'handoff' && route.advanceOn.includes(marker.status ?? '');
    const reportFile = !observed && !record ? skillReportFor(skill, program) : undefined;
    const reportPresent = reportFile ? readRepoFile(repo, reportFile, exclude).kind === 'read' : false;
    const done = observed ? agrees && (record ? record.done : entered > 0 || !isKnownSkill(skill)) : record ? record.done : reportPresent;
    const finished = record ? record.done : done;
    return { skill, record, entered, total, reported: marker, done, finished, skipped: false };
  });
  // A skip counts only for the plan Test is complete at now, so a changed plan brings Go Live back.
  const skippable = goLiveSkippable(items);
  const goLive = items.find((p) => p.skill === 'straddle-go-live');
  if (goLive && skippable && events.some((e) => e.kind === 'go-live-skipped' && e.planHash === skippable)) Object.assign(goLive, { finished: true, skipped: true });
  return items;
}

// When Go Live is the only step left, the plan hash Test is complete at, so you can finish without Go Live; else null.
// A Go Live report for that plan (not ready, say) is a real result, so it's never hidden behind a skip.
export function goLiveSkippable(items: readonly StepProgress[]): string | null {
  const tested = nextStep(items) === 'straddle-go-live' ? items.find((p) => p.skill === 'straddle-test')?.record?.hash : undefined;
  return tested && items.find((p) => p.skill === 'straddle-go-live')?.record?.hash !== tested ? tested : null;
}

// Resume rule: the first step in program order that is not finished.
export function nextStep(items: readonly StepProgress[]): SkillName | null {
  return items.find((p) => !p.finished)?.skill ?? null;
}

// `Setup ✓ · Plan ▶ 2/6 · Integrate · Test · Go Live`: ticked steps, then the current step and any later step the
// agent has entered with their observed step counts, then the steps still to come. The current step is the first
// unfinished one from `start`, where the session began: a session that leaves Setup for later starts past it.
export function statusLine(items: readonly StepProgress[], start?: SkillName): string {
  const from = Math.max(0, items.findIndex((p) => p.skill === start));
  const current = items.findIndex((p, i) => i >= from && !p.finished);
  return items.map((p, i) => `${skillRoute(p.skill).title}${p.done ? ' ✓' : p.skipped ? ' skipped' : i === current || p.entered ? ` ▶ ${p.total ? `${p.entered}/${p.total}` : p.entered}` : ''}`).join(' · ');
}

export const PLAN_LABELS = {
  products: 'products',
  integrationType: 'integration type',
  sdk: 'SDK',
  notificationPath: 'notification path',
  bankConnection: 'bank connection',
} as const;

export type PlanDecisionKey = keyof typeof PLAN_LABELS;
export type PlanDecisions = Partial<Record<PlanDecisionKey, string>>;

const UNSETTLED_ANSWER = /^(?:open(?:\s|\(|$)|unresolved\b|unverified\b|inferred\b|assumption\b|not decided\b|unknown\b|tbd\b|none$|n\/a$|-+$)/i;
const UNSETTLED_QUALIFIER = /\((?:inferred|unverified|assumption|open|unresolved)\b/i;
const UNSETTLED_SOURCE = /^(?:inferred\b|assumption\b|unverified\b|open(?:\s|\(|$)|unresolved\b)/i;

// What the integration plan's Decisions table settles, in any plan state. Template placeholders (`a / b`),
// `open (round N)`, `Unresolved`, and unverified/inferred/assumed entries settle nothing (plan-template.md, Decisions).
export function extractPlanDecisions(planText: string): PlanDecisions {
  const settled: PlanDecisions = {};
  for (const row of tableRows(section(planText, 'Decisions'))) {
    const key = (Object.keys(PLAN_LABELS) as PlanDecisionKey[]).find((k) => PLAN_LABELS[k].toLowerCase() === row.Decision?.toLowerCase());
    const answer = sanitize(row.Answer ?? '').trim();
    const bareAnswer = answer.replace(/`/g, '').trim();
    if (!key || !bareAnswer || bareAnswer.includes(' / ') || bareAnswer.startsWith('<') || UNSETTLED_ANSWER.test(bareAnswer) || UNSETTLED_QUALIFIER.test(bareAnswer)) continue;
    if (UNSETTLED_SOURCE.test(sanitize(row.Source ?? '').replace(/`/g, '').trim())) continue;
    settled[key] = answer;
  }
  return settled;
}

// Where the skills record the Sandbox resources the agent created: the file, its section, and the column naming each
// row (skills straddle-integrate step 07-handoff and straddle-test step 06-evidence).
export const RECORDED_IDS = [
  ['straddle-integration-report.md', 'Sandbox writes run', 'Operation', 'Created or reused'],
  ['straddle-test-evidence.md', 'Server-side resources', 'Resource', 'Created, reused, or observed'],
] as const;

export const ADD_RECORDED_IDS = [
  [ADD_INTEGRATION_REPORT, 'Sandbox writes run', 'Operation', 'Created or reused'],
  [ADD_TEST_EVIDENCE, 'Server-side resources', 'Resource', 'Created, reused, or observed'],
] as const;

export type RecordedIdFile = (typeof RECORDED_IDS)[number][0] | (typeof ADD_RECORDED_IDS)[number][0];

export interface SandboxIdRecord {
  file: RecordedIdFile;
  label: string;
  id: string;
  origin: string | null;
}

export interface RecordedSandboxIds {
  records: SandboxIdRecord[];
  leftOut: number;
  synthetic: string[];
}

// Straddle resource IDs are UUIDs. A row with any other ID cell (a key, a token, free text), or whose label isn't plain
// words, is counted and never printed. Only a known origin is shown.
const SANDBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROW_LABEL = /^[a-z][a-z ]{0,40}$/i;
const ORIGIN = /^(created|reused|observed)$/i;

// The test evidence keeps every run, latest first. Only the run `Latest run:` names counts (else the first run
// section; a file with no run sections is one run). When that run is missing, nothing counts: an older run's
// resources are never shown as the latest.
export function latestTestRun(text: string): string {
  const lines = text.split(/\r?\n/);
  const runs = lines.flatMap((l, i) => (l.startsWith('## Run ') ? [i] : []));
  if (!runs.length) return text;
  const latest = header(text, 'Latest run');
  const start = latest ? runs.find((i) => lines[i]!.slice('## Run '.length).split(',')[0]!.trim() === latest) : runs[0];
  if (start === undefined) return '';
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

export interface RunningAppRow { readonly flow: string; readonly entry: string; readonly verdict: 'passed' | 'failed' | "couldn't verify" }

function verdict(result: string): RunningAppRow['verdict'] {
  const word = result.replace(/[`*_]/g, '').trim().toLowerCase();
  return /^passed\b/.test(word) ? 'passed' : /^failed\b/.test(word) ? 'failed' : "couldn't verify";
}

const runningAppTable = (run: string): RunningAppRow[] => tableRows(section(run, 'Running-app checks')).map((row) => ({
  flow: oneLine(row.Flow ?? ''), entry: oneLine(row.Entry ?? ''), verdict: verdict(row.Result ?? ''),
}));

export function runningAppRows(evidenceText: string): RunningAppRow[] {
  return runningAppTable(latestTestRun(evidenceText));
}

export function testEvidenceIncompleteReason(evidenceText: string): string | null {
  const run = latestTestRun(evidenceText);
  const latest = header(evidenceText, 'Latest run');
  if (latest !== undefined && (!run || !/^## Run /m.test(evidenceText))) return `the latest run ${oneLine(latest) || '(unnamed)'} has no section in the file`;
  const required = header(run, 'Required flow');
  if (required !== undefined || /^#{2,6} +running-app checks/im.test(run)) {
    if (statusWord(required) !== 'passed') return `the latest run's required flow is ${oneLine(required ?? '') || 'not recorded'}`;
    const rows = runningAppTable(run);
    if (!rows.length) return 'the latest run lists no running-app checks';
    const gap = rows.find((row) => row.verdict !== 'passed');
    if (gap) return `the running-app check ${gap.flow || 'for a required flow'} is ${gap.verdict}`;
  }
  if (/not run: needs the widget completed in a browser/i.test(run)) return 'a required bank connection was not completed in a browser';
  return null;
}

// `synthetic`: the files whose run targeted an offline synthetic upstream (`Target: offline synthetic localhost ...`),
// whose records are nothing Straddle holds, so none of them is listed as a Sandbox ID.
export function extractRecordedSandboxIds(repo: string, exclude: readonly string[], program?: ProgramName): RecordedSandboxIds {
  const records: SandboxIdRecord[] = [];
  const synthetic: string[] = [];
  let leftOut = 0;
  const sources = program === 'add' ? ADD_RECORDED_IDS : RECORDED_IDS;
  for (const [file, heading, name, originCol] of sources) {
    const recorded = readRepoFile(repo, file, exclude);
    if (recorded.kind !== 'read') continue;
    const run = file === 'straddle-test-evidence.md' || file === ADD_TEST_EVIDENCE ? latestTestRun(recorded.text) : recorded.text;
    if (/offline synthetic/i.test(header(run, 'Target') ?? '')) { synthetic.push(file); continue; }
    for (const row of tableRows(section(run, heading))) {
      const rawId = row.ID ?? '';
      const id = /^`[^`]+`$/.test(rawId) ? rawId.slice(1, -1).trim() : rawId;
      if (!id || /^(none|-|n\/a)$/i.test(id)) continue;
      const label = row[name] ?? '';
      if (!SANDBOX_ID.test(id) || !ROW_LABEL.test(label)) { leftOut++; continue; }
      const rawOrigin = row[originCol] ?? '';
      records.push({ file, label, id, origin: ORIGIN.test(rawOrigin) ? rawOrigin.toLowerCase() : null });
    }
  }
  return { records, leftOut, synthetic };
}
