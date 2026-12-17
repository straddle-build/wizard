import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { AddCapability } from './add.ts';
import { EVENT_SURFACE } from './clients.ts';
import { migrationNotificationPath, repoDelivery } from './delivery.ts';
import { globPattern, readRepoFile, type RepoFile } from './discovery.ts';
import { readObservedEvents, type ObservedEvent } from './events.ts';
import { redact } from './log.ts';
import { header, section, tableRows } from './markdown.ts';
import { PLAN_LABELS, decisionKind, displayLabel, planDecisionLog, type PlanDecisionKey, type PlanDecisionRow } from './plan-decisions.ts';
import {
  ADD_CONTRACT_FILES, ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, CONTRACT_FILES, INTEGRATION_PLAN, MIGRATION_PLAN, MIGRATION_REPORT,
  programSkills, skillRecordFor, skillReportFor, skillRoute, type ProgramName, type SkillName,
} from './programs.ts';
import {
  ADD_RECORDED_IDS, RECORDED_IDS, extractRecordedSandboxIds, planApprovalFromText, progress,
  type PlanApprovalState, type SandboxIdRecord,
} from './progress.ts';
import { CHOICE_KEYS, WIZARD_DIR, isAdoptedReceipt, loadReceipt, type Receipt, type RunState } from './receipt.ts';
import { REVIEW_REPORT, parseReviewFindings, type FindingCounts, type ReviewFinding } from './review.ts';
import { sanitize } from './tui.ts';
import { wizardCmd, wizardCommandPrefix } from './command.ts';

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
    recommendations: DecisionSummary[];
    openDecisions: DecisionSummary[];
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

function inspectPlanApproval(
  file: string,
  entry: RepoFile,
  capability?: AddCapability,
  adoptedOverride?: boolean,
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
  const status = planApprovalFromText(file, entry.text, capability, adoptedOverride);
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

function extractDecisions(
  repo: string,
  exclude: readonly string[],
  files: ReadonlyMap<string, RepoFile>,
  receipt: Receipt | null,
): { decisions: DecisionSummary[]; recommendations: DecisionSummary[]; openDecisions: DecisionSummary[] } {
  const decisions: DecisionSummary[] = [];
  const recommendations: DecisionSummary[] = [];
  const openDecisions: DecisionSummary[] = [];
  const reserved = new Set<string>();
  const addConfirmed = (rawLabel: string, rawValue: string, rawSource: string) => {
    const label = cleanOneLine(rawLabel);
    const value = cleanOneLine(rawValue);
    const key = label.toLowerCase();
    if (!label || !value || isPlaceholderValue(value) || reserved.has(key)) return;
    reserved.add(key);
    decisions.push({ label, value, source: cleanOneLine(rawSource) });
  };
  const addRecommended = (rawLabel: string, rawValue: string, rawSource: string) => {
    const label = cleanOneLine(rawLabel);
    const value = cleanOneLine(rawValue);
    const key = label.toLowerCase();
    if (!label || !value || isPlaceholderValue(value) || reserved.has(key)) return;
    reserved.add(key);
    recommendations.push({ label, value, source: cleanOneLine(rawSource) });
  };
  const addOpen = (rawLabel: string, rawValue: string, rawSource: string) => {
    const label = cleanOneLine(rawLabel);
    const key = label.toLowerCase();
    if (!label || reserved.has(key)) return;
    reserved.add(key);
    const value = cleanOneLine(rawValue) || 'open';
    openDecisions.push({ label, value, source: cleanOneLine(rawSource) });
  };

  const planFile = files.has(ADD_PLAN) ? ADD_PLAN : INTEGRATION_PLAN;
  const plan = files.get(planFile);
  const planLog = plan?.kind === 'read' ? planDecisionLog(plan.text) : null;
  const migrationPlan = files.get(MIGRATION_PLAN);
  const migrationPath = migrationPlan?.kind === 'read' ? migrationNotificationPath(migrationPlan.text) : null;
  const delivery = receipt?.context.choices
    ? repoDelivery(repo, exclude, receipt.context, {
      planLog: planLog ?? { rows: [], settled: {}, byKey: {}, adoptionPending: [] },
      migrationPath,
    }).delivery
    : null;
  const developerDelivery = Boolean(delivery && delivery.source === 'developer' && delivery.value);

  if (planLog) {
    const addPlanRow = (label: string, row: PlanDecisionRow) => {
      const cleanedAnswer = cleanOneLine(row.answer);
      if ((row.kind === 'answer' || row.kind === 'evidence') && !isPlaceholderValue(cleanedAnswer)) {
        addConfirmed(label, row.answer, planFile);
      } else if (row.kind === 'recommendation' && !isPlaceholderValue(cleanedAnswer)) {
        addRecommended(label, row.answer, row.source ? `${planFile} (${row.source})` : `${planFile} (recommendation)`);
      } else {
        addOpen(label, row.answer || 'open', row.source ? `${planFile} (${row.source})` : `${planFile} (open)`);
      }
    };
    for (const key of Object.keys(PLAN_LABELS) as PlanDecisionKey[]) {
      const row = planLog.byKey[key];
      if (key === 'notificationPath' && row?.kind === 'recommendation' && developerDelivery) continue;
      if (row) addPlanRow(displayLabel(key), row);
    }
    const nonKeyed = new Map<string, PlanDecisionRow>();
    for (const row of planLog.rows) {
      if (row.key) continue;
      const topicKey = cleanOneLine(row.topic).toLowerCase();
      if (!topicKey) continue;
      nonKeyed.set(topicKey, row);
    }
    for (const row of nonKeyed.values()) {
      addPlanRow(row.topic, row);
    }
  }

  if (migrationPlan?.kind === 'read') {
    const migrationHeaders: ReadonlyArray<[string, string]> = [
      ['Provider', 'Migration provider'],
      ['Integration model', 'Integration type'],
      ['SDK', 'SDK'],
      ['Notification path', 'Notification path'],
      ['Switch', 'Migration switch'],
    ];
    for (const [hdr, label] of migrationHeaders) {
      const raw = header(migrationPlan.text, hdr);
      if (!raw) continue;
      const cleaned = stripWrappingCode(raw);
      const kind = decisionKind(cleaned, '');
      if (hdr === 'Notification path' && kind === 'recommendation' && developerDelivery) continue;
      if (kind === 'open') addOpen(label, cleaned || 'open', MIGRATION_PLAN);
      else if (kind === 'recommendation') addRecommended(label, cleaned, `${MIGRATION_PLAN} (recommended)`);
      else addConfirmed(label, cleaned, MIGRATION_PLAN);
    }
  }

  if (receipt?.context.choices && delivery) {
    for (const key of CHOICE_KEYS) {
      if (key === 'sdk') {
        const raw = receipt.context.choices.sdk;
        if (raw === 'not decided') continue;
        if (receipt.context.sdkSource === 'detected') addRecommended(displayLabel(key), raw, 'Wizard detected');
        else addConfirmed(displayLabel(key), raw, 'saved run');
        continue;
      }
      if (key === 'notificationPath') {
        const raw = receipt.context.choices.notificationPath;
        if (raw === 'not decided') continue;
        if (delivery.source === 'developer' && delivery.value) addConfirmed(displayLabel(key), delivery.value, 'saved run');
        else if (delivery.source === 'detected' && delivery.value) addRecommended(displayLabel(key), delivery.value, 'detected in repo');
        else if (delivery.source === 'default' && delivery.value) addRecommended(displayLabel(key), delivery.value, 'Wizard default');
        continue;
      }
      addConfirmed(displayLabel(key), receipt.context.choices[key], 'saved run');
    }
  }

  return { decisions, recommendations, openDecisions };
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

  const reportFile = files.has(ADD_PLAN) ? ADD_INTEGRATION_REPORT : 'straddle-integration-report.md';
  const report = files.get(reportFile);
  if (report?.kind === 'read') {
    for (const row of tableRows(section(report.text, 'Changed files'))) {
      addFileEntry(changedFiles, seenChanged, row.File ?? '', row['Change, in one line'] ?? row.Change, reportFile);
    }
  }
  const migrationReport = files.get(MIGRATION_REPORT);
  if (migrationReport?.kind === 'read') {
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
    const planFile = files.has(ADD_PLAN) ? ADD_PLAN : INTEGRATION_PLAN;
    const plan = files.get(planFile);
    if (plan?.kind === 'read') {
      for (const row of tableRows(section(plan.text, 'File changes'))) {
        addFileEntry(plannedFiles, seenPlanned, row.File ?? '', row.Change, planFile);
      }
    }
    const migrationPlan = files.get(MIGRATION_PLAN);
    if (migrationPlan?.kind === 'read') {
      for (const row of tableRows(section(migrationPlan.text, 'Authorized modifications'))) {
        addFileEntry(plannedFiles, seenPlanned, row.Path ?? '', row['What is added'] || row.Change, MIGRATION_PLAN);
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
  env?: NodeJS.ProcessEnv,
): GoLiveSummary {
  if (entry.kind === 'absent') {
    return goLiveSkipped
      ? { state: 'skipped', detail: `Go Live was skipped after Test; run \`${wizardCmd('go-live', { env })}\` before Production.` }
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
    for (const file of files.has(ADD_PLAN) ? ADD_CHECKLIST_FILES : CHECKLIST_FILES) {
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
    const declared = posix.normalize(header(entry.text, 'Plan') ?? '');
    const planFile = program === 'add' ? ADD_PLAN : declared === MIGRATION_PLAN ? MIGRATION_PLAN : INTEGRATION_PLAN;
    const approvedHash = approvedFullHashes.get(planFile) ?? null;
    const reportHash = parseHex64(header(entry.text, 'Plan hash'));
    if (!approvedHash || reportHash !== approvedHash || (program === 'add' && declared !== ADD_PLAN)) stale.push(file);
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
  if (summary.scope.recommendations.length) {
    lines.push('');
    lines.push('### Recommendations and assumptions');
    lines.push('');
    for (const r of summary.scope.recommendations) {
      lines.push(`- ${r.label}: ${r.value} (${r.source})`);
    }
  }
  if (summary.scope.openDecisions.length) {
    lines.push('');
    lines.push('### Open decisions');
    lines.push('');
    for (const o of summary.scope.openDecisions) {
      lines.push(`- ${o.label}: ${o.value} (${o.source})`);
    }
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

function buildPrSummaryWithExcludes(
  repo: string,
  exclude: readonly string[],
  env?: NodeJS.ProcessEnv,
): { ok: true; summary: PrSummary; effectiveExclude: string[] } | { ok: false; reason: string } {
  const loaded = loadReceipt(repo);
  const receipt = loaded.kind === 'found' ? loaded.receipt : null;
  const effectiveExclude = [...new Set([...(receipt?.exclude ?? []), ...exclude])];

  const program = receipt?.program ?? (ADD_CONTRACT_FILES.some((name) => existsSync(join(repo, name))) ? 'add' : 'integration');
  const allFiles = [...(program === 'add' ? ADD_CONTRACT_FILES : CONTRACT_FILES), REVIEW_REPORT];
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
    return { ok: false, reason: `No Straddle receipt or contract files found in ${clean(repo)}. Run \`${wizardCommandPrefix({ env })}\` first.` };
  }

  const hasMigrationFile = program !== 'add' && (files.get(MIGRATION_PLAN)?.kind !== 'absent' || files.get(MIGRATION_REPORT)?.kind !== 'absent');
  const providers = receipt?.context.providers ?? (hasMigrationFile ? ['migration'] : []);
  const skills = programSkills(program, providers);
  const observed = receipt !== null && receipt.client !== null && receipt.mode !== 'manual' && EVENT_SURFACE[receipt.client] === 'observed';
  const legacyAdopted = isAdoptedReceipt(receipt);
  const events = readObservedEvents(join(repo, WIZARD_DIR, 'events.jsonl')).events;
  const items = progress(repo, effectiveExclude, skills.map((skill) => ({ skill, total: 0 })), events, observed, program, receipt?.context.addCapability, legacyAdopted);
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
  const includeIntegrationPlan = program !== 'add' && (program !== 'migrate' || files.get(INTEGRATION_PLAN)?.kind !== 'absent');
  const includeMigrationPlan = hasMigrationFile || skills.includes('straddle-migrate');

  if (program === 'add') {
    const inspected = inspectPlanApproval(ADD_PLAN, files.get(ADD_PLAN)!, receipt?.context.addCapability);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(ADD_PLAN, inspected.approvedFullHash);
  }
  if (includeIntegrationPlan) {
    const inspected = inspectPlanApproval(INTEGRATION_PLAN, files.get(INTEGRATION_PLAN)!, undefined, legacyAdopted);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(INTEGRATION_PLAN, inspected.approvedFullHash);
  }
  if (includeMigrationPlan) {
    const inspected = inspectPlanApproval(MIGRATION_PLAN, files.get(MIGRATION_PLAN)!);
    plans.push(inspected.summary);
    if (inspected.approvedFullHash) approvedFullHashes.set(MIGRATION_PLAN, inspected.approvedFullHash);
  }

  const scope = {
    ...extractDecisions(repo, effectiveExclude, files, receipt),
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
  const goLive: GoLiveSummary = program === 'add'
    ? { state: 'not-run', detail: 'Go Live is not part of an additive run.' }
    : extractGoLive(files.get('straddle-go-live-report.md')!, goLiveSkipped, approvedFullHashes, env);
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

export function buildPrSummary(repo: string, exclude: readonly string[] = [], env?: NodeJS.ProcessEnv): SummaryResult {
  const built = buildPrSummaryWithExcludes(repo, exclude, env);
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
  env?: NodeJS.ProcessEnv,
): { ok: true; summary: PrSummary; write: WriteSummaryResult } | { ok: false; reason: string } {
  const built = buildPrSummaryWithExcludes(repo, exclude, env);
  if (!built.ok) return built;
  const write = writePrSummary(repo, built.summary.markdown, built.effectiveExclude);
  return { ok: true, summary: built.summary, write };
}
