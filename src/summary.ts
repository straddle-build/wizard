import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { EVENT_SURFACE } from './clients.ts';
import { globPattern, openRegular, readRepoFile, type RepoFile } from './discovery.ts';
import { readObservedEvents, type ObservedEvent } from './events.ts';
import { redact } from './log.ts';
import {
  ADD_CONTRACT_FILES, ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, CONTRACT_FILES, INTEGRATION_PLAN, MIGRATION_PLAN, MIGRATION_REPORT,
  programSkills, skillRecordFor, skillReportFor, skillRoute, type ProgramName, type SkillName,
} from './programs.ts';
import {
  ADD_RECORDED_IDS, PLAN_LABELS, RECORDED_IDS, extractPlanDecisions, extractRecordedSandboxIds,
  header, planApprovalFromText, progress, section, tableRows,
  type PlanApprovalState, type PlanDecisionKey, type SandboxIdRecord,
} from './progress.ts';
import { WIZARD_DIR, loadReceipt, type Choices, type Receipt, type RunState } from './receipt.ts';
import { REVIEW_REPORT, parseReviewFindings, type FindingCounts, type ReviewFinding } from './review.ts';
import { sanitize } from './tui.ts';

export const PR_SUMMARY_FILE = 'straddle-pr-summary.md';

export type { PlanApprovalState };

export interface PlanApprovalSummary {
  file: string;
  state: PlanApprovalState;
  hash: string | null;
  detail: string;
}

export type StepSummaryStatus = 'passed' | 'skipped' | 'open';

export interface StepSummary {
  skill: SkillName;
  title: string;
  status: StepSummaryStatus;
  detail: string;
}

export interface DecisionSummary {
  label: string;
  value: string;
  source: string;
}

export interface ChangedFileSummary {
  file: string;
  change: string | null;
  source: string;
}

export type PaymentReviewSummary =
  | { state: 'not-run'; detail: string }
  | { state: 'skipped'; detail: string }
  | {
    state: 'present';
    status: string;
    verdict: 'clean' | 'findings' | 'incomplete' | 'unknown';
    planHashAlignment: 'matches' | 'mismatch' | 'unverified';
    planHash: string | null;
    codeHash: string | null;
    filesReviewed: number | null;
    counts: FindingCounts;
    blocking: boolean;
    malformed: boolean;
    findings: ReviewFinding[];
  };

export interface GoLiveGap {
  item: string;
  result: string | null;
  evidence: string | null;
  fix: string | null;
}

export interface GoLiveChecklistItem {
  section: string | null;
  item: string;
  result: string;
  evidence: string | null;
}

export type GoLiveSummary =
  | { state: 'not-run'; detail: string }
  | { state: 'skipped'; detail: string }
  | { state: 'excluded'; detail: string }
  | {
    state: 'present';
    status: string;
    result: string | null;
    planHashAlignment: 'matches' | 'mismatch' | 'unverified';
    blockingGaps: GoLiveGap[];
    remainingChecklist: GoLiveChecklistItem[];
    paymentReviewWarnings: string[];
  };

export interface ArtifactSummary {
  file: string;
  state: 'read' | 'skipped';
  detail?: string;
}

export interface PrSummary {
  summaryFile: typeof PR_SUMMARY_FILE;
  repository: string;
  program: ProgramName;
  receiptState: RunState | null;
  receiptReason: string | null;
  complete: boolean;
  goLiveSkipped: boolean;
  steps: StepSummary[];
  passedSteps: string[];
  skippedSteps: string[];
  openSteps: string[];
  scope: {
    decisions: DecisionSummary[];
    changedFiles: ChangedFileSummary[];
    plannedFiles: ChangedFileSummary[];
    evidenceLimits: string[];
  };
  plans: PlanApprovalSummary[];
  sandboxIds: {
    records: SandboxIdRecord[];
    excludedCount: number;
    synthetic: string[];
    staleFiles: string[];
  };
  paymentReview: PaymentReviewSummary;
  goLive: GoLiveSummary;
  verifyChecklist: string[];
  artifacts: ArtifactSummary[];
  markdown: string;
}

export type SummaryResult = { ok: true; summary: PrSummary } | { ok: false; reason: string };
export type WriteSummaryResult = { ok: true; path: string } | { ok: false; reason: string };

const DECISION_DISPLAY_LABELS: Record<PlanDecisionKey, string> = {
  products: 'Products',
  integrationType: 'Integration type',
  sdk: 'SDK',
  notificationPath: 'Notification path',
  bankConnection: 'Bank connection',
};

const CHOICE_KEYS: readonly (keyof Choices)[] = ['products', 'integrationType', 'sdk', 'notificationPath'];
const CHECKLIST_FILES = [
  'straddle-go-live-report.md',
  'straddle-test-evidence.md',
  'straddle-integration-report.md',
  MIGRATION_REPORT,
  'straddle-setup.md',
] as const;
const ADD_CHECKLIST_FILES = [ADD_TEST_EVIDENCE, ADD_INTEGRATION_REPORT] as const;

const HEX64 = /^[0-9a-f]{64}$/i;
const PLACEHOLDER_CELL = /^(?:none|-|n\/a|\.+)$/i;

// Strip terminal escape/control sequences first so ANSI codes cannot split a secret across redaction boundaries.
function clean(value: string): string {
  return redact(sanitize(value));
}

function cleanOneLine(value: string): string {
  return clean(value).replace(/\n+/g, ' ').trim();
}

function tableCell(value: string): string {
  return cleanOneLine(value).replace(/\|/g, '\\|');
}

function stripWrappingCode(value: string): string {
  const trimmed = value.trim();
  return /^`[^`]+`$/.test(trimmed) ? trimmed.slice(1, -1).trim() : trimmed;
}

function parseHex64(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return HEX64.test(trimmed) ? trimmed.toLowerCase() : null;
}

// Short 64-bit digest prefix survives `redact()` without triggering its 32+ char token rule while still identifying the
// full 256-bit hash verified in memory against the plan file.
function shortHash(hex: string): string {
  return `sha256:${hex.slice(0, 16)}`;
}

function statusWord(value: string | undefined): string {
  return value?.split(' (')[0]!.trim().toLowerCase() ?? '';
}

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed
    || trimmed.startsWith('<')
    || trimmed.includes(' / ')
    || trimmed.startsWith('open (')
    || /^(?:unresolved|not decided)$/i.test(trimmed)
    || PLACEHOLDER_CELL.test(trimmed);
}

function readSafeObservedEvents(repo: string): ObservedEvent[] {
  const path = join(repo, WIZARD_DIR, 'events.jsonl');
  const reg = openRegular(path);
  if (!reg) return [];
  closeSync(reg.fd);
  return readObservedEvents(path).events;
}

function inspectPlanApproval(
  file: string,
  entry: RepoFile,
): { summary: PlanApprovalSummary; approvedFullHash: string | null } {
  if (entry.kind === 'absent') {
    return {
      summary: { file, state: 'missing', hash: null, detail: 'not written yet' },
      approvedFullHash: null,
    };
  }
  if (entry.kind === 'skipped') {
    return {
      summary: { file, state: 'skipped', hash: null, detail: cleanOneLine(`not opened: ${entry.reason}`) },
      approvedFullHash: null,
    };
  }
  const status = planApprovalFromText(file, entry.text);
  if (status.state === 'unapproved') {
    const detail = status.adopted
      ? `${status.detail} (adopted baseline; requires review and approval)`
      : status.detail;
    return {
      summary: { file, state: 'unapproved', hash: null, detail: cleanOneLine(detail) },
      approvedFullHash: null,
    };
  }
  if (status.state === 'missing-hash') {
    return {
      summary: { file, state: 'missing-hash', hash: null, detail: status.detail },
      approvedFullHash: null,
    };
  }
  if (status.state === 'modified-after-approval') {
    return {
      summary: {
        file,
        state: 'modified-after-approval',
        hash: null,
        detail: 'Plan was edited after approval; recorded hash does not match current content',
      },
      approvedFullHash: null,
    };
  }
  return {
    summary: {
      file,
      state: 'approved',
      hash: shortHash(status.hash!),
      detail: status.adopted ? 'Approved and unchanged since approval (adopted baseline)' : 'Approved and unchanged since approval',
    },
    approvedFullHash: status.hash!,
  };
}

function extractDecisions(files: ReadonlyMap<string, RepoFile>, receipt: Receipt | null): DecisionSummary[] {
  const decisions: DecisionSummary[] = [];
  const seenLabels = new Set<string>();
  const add = (label: string, value: string, source: string) => {
    const cleaned = cleanOneLine(value);
    const key = label.toLowerCase();
    if (!cleaned || isPlaceholderValue(cleaned) || seenLabels.has(key)) return;
    seenLabels.add(key);
    decisions.push({ label, value: cleaned, source });
  };

  const integrationPlan = files.get(INTEGRATION_PLAN);
  if (integrationPlan?.kind === 'read') {
    const settled = extractPlanDecisions(integrationPlan.text);
    for (const key of Object.keys(PLAN_LABELS) as PlanDecisionKey[]) {
      if (settled[key]) add(DECISION_DISPLAY_LABELS[key], settled[key]!, INTEGRATION_PLAN);
    }
  }

  const migrationPlan = files.get(MIGRATION_PLAN);
  if (migrationPlan?.kind === 'read') {
    const migrationHeaders: ReadonlyArray<[string, string]> = [
      ['Provider', 'Migration provider'],
      ['Integration model', 'Integration type'],
      ['SDK', 'SDK'],
      ['Notification path', 'Notification path'],
      ['Switch', 'Migration switch'],
    ];
    for (const [hdr, label] of migrationHeaders) {
      const value = header(migrationPlan.text, hdr);
      if (value) add(label, stripWrappingCode(value), MIGRATION_PLAN);
    }
  }

  if (receipt?.context.choices) {
    for (const key of CHOICE_KEYS) {
      add(DECISION_DISPLAY_LABELS[key], receipt.context.choices[key], 'saved run');
    }
  }

  return decisions;
}

function addFileEntry(
  target: ChangedFileSummary[],
  seen: Set<string>,
  rawFile: string,
  rawChange: string | undefined,
  source: string,
): void {
  const file = cleanOneLine(stripWrappingCode(rawFile));
  if (!file || PLACEHOLDER_CELL.test(file) || file === 'path:line' || seen.has(file)) return;
  seen.add(file);
  const change = rawChange ? cleanOneLine(rawChange) : '';
  target.push({ file, change: change && !PLACEHOLDER_CELL.test(change) ? change : null, source });
}

function extractFileChanges(
  files: ReadonlyMap<string, RepoFile>,
  receipt: Receipt | null,
): { changedFiles: ChangedFileSummary[]; plannedFiles: ChangedFileSummary[]; evidenceLimits: string[] } {
  const changedFiles: ChangedFileSummary[] = [];
  const seenChanged = new Set<string>();

  const addReport = files.get(ADD_INTEGRATION_REPORT);
  if (receipt?.program === 'add' && addReport?.kind === 'read') {
    for (const row of tableRows(section(addReport.text, 'Changed files'))) {
      addFileEntry(changedFiles, seenChanged, row.File ?? '', row['Change, in one line'] ?? row.Change, ADD_INTEGRATION_REPORT);
    }
  }

  const integrationReport = files.get('straddle-integration-report.md');
  if (receipt?.program !== 'add' && integrationReport?.kind === 'read') {
    for (const row of tableRows(section(integrationReport.text, 'Changed files'))) {
      addFileEntry(changedFiles, seenChanged, row.File ?? '', row['Change, in one line'] ?? row.Change, 'straddle-integration-report.md');
    }
  }

  const migrationReport = files.get(MIGRATION_REPORT);
  if (receipt?.program !== 'add' && migrationReport?.kind === 'read') {
    for (const row of tableRows(section(migrationReport.text, 'Changes'))) {
      addFileEntry(changedFiles, seenChanged, row.File ?? '', row.Change, MIGRATION_REPORT);
    }
  }

  const evidenceLimits = receipt
    ? [...new Set(receipt.sessions.flatMap((s) => s.evidenceLimits).map(cleanOneLine).filter(Boolean))]
    : [];

  if (receipt) {
    for (const file of [...new Set(receipt.sessions.flatMap((s) => s.changedFiles))].sort()) {
      addFileEntry(changedFiles, seenChanged, file, undefined, 'session snapshot');
    }
  }

  const plannedFiles: ChangedFileSummary[] = [];
  if (changedFiles.length === 0) {
    const seenPlanned = new Set<string>();
    if (receipt?.program === 'add') {
      const addPlan = files.get(ADD_PLAN);
      if (addPlan?.kind === 'read') {
        for (const row of tableRows(section(addPlan.text, 'File changes'))) {
          addFileEntry(plannedFiles, seenPlanned, row.File ?? '', row.Change, ADD_PLAN);
        }
      }
    } else {
      const integrationPlan = files.get(INTEGRATION_PLAN);
      if (integrationPlan?.kind === 'read') {
        for (const row of tableRows(section(integrationPlan.text, 'File changes'))) {
          addFileEntry(plannedFiles, seenPlanned, row.File ?? '', row.Change, INTEGRATION_PLAN);
        }
      }

      const migrationPlan = files.get(MIGRATION_PLAN);
      if (migrationPlan?.kind === 'read') {
        for (const row of tableRows(section(migrationPlan.text, 'Authorized modifications'))) {
          addFileEntry(plannedFiles, seenPlanned, row.Path ?? '', row['What is added'] || row.Change, MIGRATION_PLAN);
        }
      }
    }
  }

  return { changedFiles, plannedFiles, evidenceLimits };
}

function extractPaymentReview(
  entry: RepoFile,
  activeApprovedHash: string | null,
): PaymentReviewSummary {
  if (entry.kind === 'absent') {
    return { state: 'not-run', detail: `${REVIEW_REPORT} not found` };
  }
  if (entry.kind === 'skipped') {
    return { state: 'skipped', detail: cleanOneLine(`not opened: ${entry.reason}`) };
  }
  const rawStatus = header(entry.text, 'Status') ?? 'not recorded';
  const word = statusWord(rawStatus);
  const verdict = word === 'clean' || word === 'findings' || word === 'incomplete' ? word : 'unknown';
  const parsed = parseReviewFindings(entry.text, verdict === 'unknown' ? undefined : verdict);
  const reviewPlanHash = parseHex64(header(entry.text, 'Plan hash'));
  const reviewCodeHash = parseHex64(header(entry.text, 'Code hash'));
  const rawFiles = header(entry.text, 'Session files reviewed')?.trim() ?? '';
  const filesReviewed = /^\d+$/.test(rawFiles) ? Number(rawFiles) : null;

  const planHashAlignment = activeApprovedHash
    ? (reviewPlanHash === activeApprovedHash ? 'matches' : 'mismatch')
    : 'unverified';

  return {
    state: 'present',
    status: cleanOneLine(rawStatus),
    verdict,
    planHashAlignment,
    planHash: reviewPlanHash ? shortHash(reviewPlanHash) : null,
    codeHash: reviewCodeHash ? shortHash(reviewCodeHash) : null,
    filesReviewed,
    counts: parsed.counts,
    blocking: parsed.blocking,
    malformed: parsed.malformed,
    findings: parsed.findings.map((f) => ({
      severity: f.severity,
      location: cleanOneLine(f.location),
      impact: cleanOneLine(f.impact),
      fix: cleanOneLine(f.fix),
    })),
  };
}

function extractGoLive(
  entry: RepoFile,
  goLiveSkipped: boolean,
  approvedFullHashes: ReadonlyMap<string, string>,
): GoLiveSummary {
  if (entry.kind === 'absent') {
    return goLiveSkipped
      ? { state: 'skipped', detail: 'Go Live was skipped after Test; run `wizard go-live` before Production.' }
      : { state: 'not-run', detail: 'straddle-go-live-report.md not found' };
  }
  if (entry.kind === 'skipped') {
    return { state: 'excluded', detail: cleanOneLine(`not opened: ${entry.reason}`) };
  }
  const rawStatus = header(entry.text, 'Status') ?? 'not recorded';
  const rawResult = header(entry.text, 'Result');
  const planFile = posix.normalize(header(entry.text, 'Plan') ?? '') === MIGRATION_PLAN ? MIGRATION_PLAN : INTEGRATION_PLAN;
  const approvedHash = approvedFullHashes.get(planFile) ?? null;
  const reportHash = parseHex64(header(entry.text, 'Plan hash'));
  const planHashAlignment = approvedHash
    ? (reportHash === approvedHash ? 'matches' : 'mismatch')
    : 'unverified';

  const blockingGaps: GoLiveGap[] = [];
  for (const row of tableRows(section(entry.text, 'Blocking gaps'))) {
    const item = cleanOneLine(row.Row || row.Gap || Object.values(row).find(Boolean) || '');
    if (!item || PLACEHOLDER_CELL.test(item)) continue;
    const result = row.Result ? cleanOneLine(row.Result) : null;
    const evidence = row.Evidence ? cleanOneLine(row.Evidence) : null;
    const fix = row.Fix ? cleanOneLine(row.Fix) : null;
    blockingGaps.push({ item, result: result || null, evidence: evidence || null, fix: fix || null });
  }

  const remainingChecklist: GoLiveChecklistItem[] = [];
  for (const row of tableRows(section(entry.text, 'Checklist'))) {
    const result = cleanOneLine(row.Result ?? '');
    if (!result || /^(?:pass|passed|n\/a|not applicable)$/i.test(result)) continue;
    const item = cleanOneLine(row.Row || row.Check || '');
    if (!item || PLACEHOLDER_CELL.test(item)) continue;
    const sectionName = row.Section ? cleanOneLine(row.Section) : null;
    const evidence = row.Evidence ? cleanOneLine(row.Evidence) : null;
    remainingChecklist.push({ section: sectionName || null, item, result, evidence: evidence || null });
  }

  const paymentReviewWarnings: string[] = [];
  for (const line of section(entry.text, 'Payment review warnings')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    const text = cleanOneLine(trimmed.slice(2));
    if (text && !/^none\.?$/i.test(text)) paymentReviewWarnings.push(text);
  }

  return {
    state: 'present',
    status: cleanOneLine(rawStatus),
    result: rawResult ? cleanOneLine(rawResult) : null,
    planHashAlignment,
    blockingGaps,
    remainingChecklist,
    paymentReviewWarnings,
  };
}

function extractVerifyChecklist(files: ReadonlyMap<string, RepoFile>, receipt: Receipt | null): string[] {
  const fromReceipt = receipt?.sessions.findLast((s) => s.checklist.length)?.checklist ?? [];
  const rawItems: string[] = [...fromReceipt];
  if (rawItems.length === 0) {
    for (const file of receipt?.program === 'add' ? ADD_CHECKLIST_FILES : CHECKLIST_FILES) {
      const entry = files.get(file);
      if (entry?.kind !== 'read') continue;
      const items = section(entry.text, 'Verify before merging')
        .map((l) => l.trim())
        .filter((l) => /^- \[[ xX]\] /.test(l));
      if (items.length) {
        rawItems.push(...items);
        break;
      }
    }
  }
  const seen = new Set<string>();
  const checklist: string[] = [];
  for (const item of rawItems) {
    const cleaned = cleanOneLine(item);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      checklist.push(cleaned);
    }
  }
  return checklist;
}

function staleSandboxFiles(
  files: ReadonlyMap<string, RepoFile>,
  approvedFullHashes: ReadonlyMap<string, string>,
  records: readonly SandboxIdRecord[],
  program: ProgramName,
): string[] {
  const stale: string[] = [];
  const sources = program === 'add' ? ADD_RECORDED_IDS : RECORDED_IDS;
  for (const [file] of sources) {
    if (!records.some((r) => r.file === file)) continue;
    const entry = files.get(file);
    if (entry?.kind !== 'read') continue;
    const planFile = program === 'add'
      ? ADD_PLAN
      : posix.normalize(header(entry.text, 'Plan') ?? '') === MIGRATION_PLAN ? MIGRATION_PLAN : INTEGRATION_PLAN;
    const approvedHash = approvedFullHashes.get(planFile) ?? null;
    const reportHash = parseHex64(header(entry.text, 'Plan hash'));
    if (!approvedHash || reportHash !== approvedHash) stale.push(file);
  }
  return stale;
}

function renderMarkdown(summary: Omit<PrSummary, 'markdown'>): string {
  const lines: string[] = [];
  lines.push('# Straddle PR & Compliance Summary');
  lines.push('');

  const statusHeadline = summary.complete
    ? (summary.goLiveSkipped ? 'Complete (Go Live skipped)' : 'Complete')
    : `Incomplete (${summary.openSteps.length} of ${summary.steps.length} steps open)`;
  lines.push(`- Status: ${statusHeadline}`);
  if (summary.receiptState) {
    const reason = summary.receiptReason ? `: ${summary.receiptReason}` : '';
    lines.push(`- Program: \`${summary.program}\` (${summary.receiptState}${reason})`);
  } else {
    lines.push(`- Program: \`${summary.program}\` (derived from repository contract files; no saved Wizard receipt)`);
  }

  lines.push('');
  lines.push('## Step status');
  lines.push('');
  lines.push(`- Passed: ${summary.passedSteps.length ? summary.passedSteps.join(', ') : 'none'}`);
  if (summary.skippedSteps.length) lines.push(`- Skipped: ${summary.skippedSteps.join(', ')}`);
  lines.push(`- Open: ${summary.openSteps.length ? summary.openSteps.join(', ') : 'none'}`);
  lines.push('');
  lines.push('| Step | Status | Evidence |');
  lines.push('| --- | --- | --- |');
  for (const step of summary.steps) {
    lines.push(`| ${tableCell(step.title)} | ${step.status} | ${tableCell(step.detail)} |`);
  }

  lines.push('');
  lines.push('## Scope of payment changes');
  lines.push('');
  lines.push('### Decisions');
  lines.push('');
  if (summary.scope.decisions.length) {
    for (const d of summary.scope.decisions) {
      lines.push(`- ${d.label}: ${d.value} (${d.source})`);
    }
  } else {
    lines.push('- No settled payment decisions recorded.');
  }

  lines.push('');
  lines.push('### Changed files');
  lines.push('');
  if (summary.scope.changedFiles.length) {
    for (const f of summary.scope.changedFiles) {
      lines.push(`- \`${f.file}\`${f.change ? `: ${f.change}` : ''} (${f.source})`);
    }
  } else if (summary.scope.plannedFiles.length) {
    lines.push('No changed files recorded yet. Planned file changes:');
    lines.push('');
    for (const f of summary.scope.plannedFiles) {
      lines.push(`- \`${f.file}\`${f.change ? `: ${f.change}` : ''} (${f.source})`);
    }
  } else {
    lines.push('- No changed files recorded.');
  }
  for (const limit of summary.scope.evidenceLimits) {
    lines.push(`- Note: changed file snapshot not exhaustive (${limit})`);
  }

  lines.push('');
  lines.push('## Approved plan hash');
  lines.push('');
  for (const plan of summary.plans) {
    if (plan.state === 'approved' && plan.hash) {
      lines.push(`- \`${plan.file}\`: Approved (\`${plan.hash}\`)`);
    } else if (plan.state === 'modified-after-approval') {
      lines.push(`- \`${plan.file}\`: NOT APPROVED (edited after approval) - ${plan.detail}`);
    } else if (plan.state === 'unapproved' || plan.state === 'missing-hash') {
      lines.push(`- \`${plan.file}\`: NOT APPROVED - ${plan.detail}`);
    } else {
      lines.push(`- \`${plan.file}\`: ${plan.state} - ${plan.detail}`);
    }
  }

  lines.push('');
  lines.push('## Verified Sandbox test IDs');
  lines.push('');
  if (summary.sandboxIds.records.length) {
    for (const rec of summary.sandboxIds.records) {
      lines.push(`- \`${rec.file}\`: ${rec.label} \`${rec.id}\`${rec.origin ? ` (${rec.origin})` : ''}`);
    }
  } else {
    lines.push('- None recorded.');
  }
  if (summary.sandboxIds.excludedCount > 0) {
    const n = summary.sandboxIds.excludedCount;
    lines.push(`- Excluded ${n} non-UUID or malformed ${n === 1 ? 'row' : 'rows'}.`);
  }
  for (const file of summary.sandboxIds.synthetic) {
    lines.push(`- \`${file}\` targeted an offline synthetic upstream; none of its records are listed as Sandbox IDs.`);
  }
  for (const file of summary.sandboxIds.staleFiles) {
    lines.push(`- Warning: \`${file}\` does not match a current approved plan hash.`);
  }

  lines.push('');
  lines.push('## Payment review');
  lines.push('');
  const pr = summary.paymentReview;
  if (pr.state === 'not-run') {
    lines.push(`- Verdict: Not run (${pr.detail})`);
  } else if (pr.state === 'skipped') {
    lines.push(`- Verdict: Not opened (${pr.detail})`);
  } else {
    const countText = pr.counts.total > 0
      ? ` (${pr.counts.critical} critical, ${pr.counts.high} high, ${pr.counts.medium} medium, ${pr.counts.low} low)`
      : '';
    lines.push(`- Verdict: ${pr.status}${countText}`);
    const planAlignText = pr.planHashAlignment === 'matches'
      ? `matches approved plan (${pr.planHash ? `\`${pr.planHash}\`` : 'verified'})`
      : pr.planHashAlignment === 'mismatch'
        ? `STALE: does not match approved plan${pr.planHash ? ` (report: \`${pr.planHash}\`)` : ''}`
        : pr.planHash ? `\`${pr.planHash}\` (no approved integration plan to compare)` : 'unverified';
    lines.push(`- Plan hash alignment: ${planAlignText}`);
    lines.push(`- Code hash: ${pr.codeHash ? `\`${pr.codeHash}\`` : 'none'}`);
    if (pr.filesReviewed !== null) lines.push(`- Session files reviewed: ${pr.filesReviewed}`);
    if (pr.malformed) lines.push('- Warning: payment review findings table was malformed or incomplete.');
    lines.push('- Advisory: automated payment review is advisory and not a security audit.');
    if (pr.findings.length) {
      lines.push('');
      for (const f of pr.findings.slice(0, 20)) {
        lines.push(`- [${f.severity.toUpperCase()}] \`${f.location}\`: ${f.impact}`);
      }
      if (pr.findings.length > 20) {
        lines.push(`- ... and ${pr.findings.length - 20} more findings in \`${REVIEW_REPORT}\`.`);
      }
    }
  }

  lines.push('');
  lines.push('## Production readiness & remaining checklist');
  lines.push('');
  const gl = summary.goLive;
  if (gl.state === 'not-run' || gl.state === 'skipped' || gl.state === 'excluded') {
    lines.push(`- Go Live: ${gl.detail}`);
  } else {
    const alignNote = gl.planHashAlignment === 'matches'
      ? 'matches approved plan'
      : gl.planHashAlignment === 'mismatch'
        ? 'STALE: does not match approved plan'
        : 'plan hash unverified';
    lines.push(`- Go Live status: ${gl.status} (${alignNote})`);
    if (gl.blockingGaps.length) {
      lines.push('');
      lines.push('### Blocking gaps');
      lines.push('');
      for (const gap of gl.blockingGaps) {
        const meta = [gap.result, gap.fix].filter(Boolean).join(': ');
        lines.push(`- ${gap.item}${meta ? ` - ${meta}` : ''}`);
      }
    }
    if (gl.remainingChecklist.length) {
      lines.push('');
      lines.push('### Remaining Go Live checklist items');
      lines.push('');
      for (const item of gl.remainingChecklist) {
        const prefix = item.section ? `${item.section} / ` : '';
        lines.push(`- ${prefix}${item.item}: ${item.result}${item.evidence ? ` (${item.evidence})` : ''}`);
      }
    }
    if (gl.paymentReviewWarnings.length) {
      lines.push('');
      lines.push('### Go Live payment review warnings');
      lines.push('');
      for (const w of gl.paymentReviewWarnings) lines.push(`- ${w}`);
    }
  }

  if (summary.verifyChecklist.length) {
    lines.push('');
    lines.push('### Verify before merging');
    lines.push('');
    for (const item of summary.verifyChecklist) lines.push(item);
  }

  if (summary.artifacts.length) {
    lines.push('');
    lines.push('## Artifacts inspected');
    lines.push('');
    for (const a of summary.artifacts) {
      lines.push(`- \`${a.file}\` (${a.state}${a.detail ? `: ${a.detail}` : ''})`);
    }
  }

  return `${redact(sanitize(lines.join('\n')))}\n`;
}

function buildPrSummaryWithExcludes(repo: string, exclude: readonly string[]): { ok: true; summary: PrSummary; effectiveExclude: string[] } | { ok: false; reason: string } {
  const loaded = loadReceipt(repo);
  const receipt = loaded.kind === 'found' ? loaded.receipt : null;
  const effectiveExclude = [...new Set([...(receipt?.exclude ?? []), ...exclude])];

  const allFiles = [...CONTRACT_FILES, ...ADD_CONTRACT_FILES, REVIEW_REPORT] as const;
  const files = new Map<string, RepoFile>();
  for (const name of allFiles) {
    files.set(name, readRepoFile(repo, name, effectiveExclude));
  }

  const artifacts: ArtifactSummary[] = [];
  let readableCount = 0;
  for (const name of allFiles) {
    const entry = files.get(name)!;
    if (entry.kind === 'read') {
      readableCount++;
      artifacts.push({ file: name, state: 'read' });
    } else if (entry.kind === 'skipped') {
      artifacts.push({ file: name, state: 'skipped', detail: cleanOneLine(entry.reason) });
    }
  }

  if (!receipt && readableCount === 0) {
    if (loaded.kind === 'invalid') {
      return { ok: false, reason: `Unreadable receipt (${cleanOneLine(loaded.reason)}) and no Straddle contract files found in ${clean(repo)}.` };
    }
    if (artifacts.length > 0) {
      const skipped = artifacts.map((a) => `${a.file}: ${a.detail}`).join('; ');
      return { ok: false, reason: `No readable Straddle receipt or contract files found in ${clean(repo)} (${skipped}).` };
    }
    return { ok: false, reason: `No Straddle receipt or contract files found in ${clean(repo)}. Run \`wizard\` first.` };
  }

  const hasMigrationFile = files.get(MIGRATION_PLAN)?.kind !== 'absent' || files.get(MIGRATION_REPORT)?.kind !== 'absent';
  const program: ProgramName = receipt?.program ?? 'integration';
  const providers = receipt?.context.providers ?? (hasMigrationFile ? ['migration'] : []);
  const skills = programSkills(program, providers);
  const observed = receipt !== null && receipt.client !== null && receipt.mode !== 'manual' && EVENT_SURFACE[receipt.client] === 'observed';
  const events = readSafeObservedEvents(repo);
  const items = progress(repo, effectiveExclude, skills.map((skill) => ({ skill, total: 0 })), events, observed, program);
  if (!observed && receipt?.state === 'completed') {
    for (const item of items) {
      if (!item.finished && !skillRecordFor(item.skill, program) && !skillReportFor(item.skill, program)) {
        Object.assign(item, { done: true, finished: true });
      }
    }
  }

  const steps: StepSummary[] = items.map((p) => {
    const status: StepSummaryStatus = p.skipped ? 'skipped' : p.finished ? 'passed' : 'open';
    let detail: string;
    if (p.skipped) {
      detail = 'skipped after Test';
    } else if (p.finished && !p.done && p.reported) {
      const reported = p.reported.kind === 'abort' ? 'STRADDLE_ABORT' : (p.reported.status ?? 'no status');
      detail = cleanOneLine(`${p.record?.detail ?? 'done'} (agent reported ${reported})`);
    } else if (p.record) {
      detail = cleanOneLine(p.record.detail);
    } else {
      detail = p.finished ? 'completed' : 'not recorded';
    }
    return { skill: p.skill, title: skillRoute(p.skill).title, status, detail };
  });

  const passedSteps = steps.filter((s) => s.status === 'passed').map((s) => s.title);
  const skippedSteps = steps.filter((s) => s.status === 'skipped').map((s) => s.title);
  const openSteps = steps.filter((s) => s.status === 'open').map((s) => s.title);
  const goLiveSkipped = steps.some((s) => s.skill === 'straddle-go-live' && s.status === 'skipped');
  const complete = openSteps.length === 0;

  const plans: PlanApprovalSummary[] = [];
  const approvedFullHashes = new Map<string, string>();
  const includeAddPlan = program === 'add' || files.get(ADD_PLAN)?.kind !== 'absent';
  const includeIntegrationPlan = (program !== 'migrate' && program !== 'add') || files.get(INTEGRATION_PLAN)?.kind !== 'absent';
  const includeMigrationPlan = hasMigrationFile || skills.includes('straddle-migrate');

  if (includeAddPlan) {
    const inspected = inspectPlanApproval(ADD_PLAN, files.get(ADD_PLAN)!);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(ADD_PLAN, inspected.approvedFullHash);
  }
  if (includeIntegrationPlan) {
    const inspected = inspectPlanApproval(INTEGRATION_PLAN, files.get(INTEGRATION_PLAN)!);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(INTEGRATION_PLAN, inspected.approvedFullHash);
  }
  if (includeMigrationPlan) {
    const inspected = inspectPlanApproval(MIGRATION_PLAN, files.get(MIGRATION_PLAN)!);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(MIGRATION_PLAN, inspected.approvedFullHash);
  }

  const scope = {
    decisions: extractDecisions(files, receipt),
    ...extractFileChanges(files, receipt),
  };

  const sandbox = extractRecordedSandboxIds(repo, effectiveExclude, program);
  const sandboxIds = {
    records: sandbox.records.map((r) => ({
      file: r.file,
      label: cleanOneLine(r.label),
      id: cleanOneLine(r.id),
      origin: r.origin ? cleanOneLine(r.origin) : null,
    })),
    excludedCount: sandbox.leftOut,
    synthetic: sandbox.synthetic.map(cleanOneLine),
    staleFiles: staleSandboxFiles(files, approvedFullHashes, sandbox.records, program),
  };

  const reviewPlanKey = program === 'add' ? ADD_PLAN : INTEGRATION_PLAN;
  const paymentReview = extractPaymentReview(files.get(REVIEW_REPORT)!, approvedFullHashes.get(reviewPlanKey) ?? null);
  const goLive = extractGoLive(files.get('straddle-go-live-report.md')!, goLiveSkipped, approvedFullHashes);
  const verifyChecklist = extractVerifyChecklist(files, receipt);

  const base: Omit<PrSummary, 'markdown'> = {
    summaryFile: PR_SUMMARY_FILE,
    repository: clean(repo),
    program,
    receiptState: receipt?.state ?? null,
    receiptReason: receipt?.stateReason ? cleanOneLine(receipt.stateReason) : null,
    complete,
    goLiveSkipped,
    steps,
    passedSteps,
    skippedSteps,
    openSteps,
    scope,
    plans,
    sandboxIds,
    paymentReview,
    goLive,
    verifyChecklist,
    artifacts,
  };

  return { ok: true, summary: { ...base, markdown: renderMarkdown(base) }, effectiveExclude };
}

export function buildPrSummary(repo: string, exclude: readonly string[] = []): SummaryResult {
  const built = buildPrSummaryWithExcludes(repo, exclude);
  return built.ok ? { ok: true, summary: built.summary } : built;
}

function checkDestinationRegular(dest: string): string | null {
  try {
    const info = lstatSync(dest);
    if (!info.isFile()) return `${PR_SUMMARY_FILE} in the repository isn't a regular file, so I didn't replace it`;
    return null;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    return cleanOneLine(error instanceof Error ? error.message : String(error));
  }
}

export function writePrSummary(repo: string, markdown: string, exclude: readonly string[] = []): WriteSummaryResult {
  if (exclude.map((g) => new RegExp(globPattern(g))).some((re) => re.test(PR_SUMMARY_FILE))) {
    return { ok: false, reason: `${PR_SUMMARY_FILE} matches --exclude, so I didn't write it` };
  }
  const dest = join(repo, PR_SUMMARY_FILE);
  const destProblem = checkDestinationRegular(dest);
  if (destProblem) return { ok: false, reason: destProblem };

  const safeContent = redact(sanitize(markdown));
  const tmp = join(repo, `.${PR_SUMMARY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { writeFileSync(fd, safeContent, 'utf8'); } finally { closeSync(fd); }
    const raceProblem = checkDestinationRegular(dest);
    if (raceProblem) {
      rmSync(tmp, { force: true });
      return { ok: false, reason: raceProblem };
    }
    renameSync(tmp, dest);
    return { ok: true, path: dest };
  } catch (error) {
    rmSync(tmp, { force: true });
    return { ok: false, reason: cleanOneLine(error instanceof Error ? error.message : String(error)) };
  }
}

export function generatePrSummary(
  repo: string,
  exclude: readonly string[] = [],
): { ok: true; summary: PrSummary; write: WriteSummaryResult } | { ok: false; reason: string } {
  const built = buildPrSummaryWithExcludes(repo, exclude);
  if (!built.ok) return built;
  const write = writePrSummary(repo, built.summary.markdown, built.effectiveExclude);
  return { ok: true, summary: built.summary, write };
}
