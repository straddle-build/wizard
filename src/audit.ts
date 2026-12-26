import { bundleLabel, type Bundle } from './bundle.ts';
import { wizardCommandPrefix } from './command.ts';
import { outsideFence } from './events.ts';
import { REVIEW_SKILL, isSkillId, type ProgramName, type SkillName } from './programs.ts';
import { header, section, tableRows } from './markdown.ts';
import type { ScrollbackDocument, ScrollbackSection } from './tui-scrollback.ts';
import type { BadgeTone } from './tui-theme.ts';
import { sanitize } from './tui.ts';

export const DEFAULT_AUDIT_AREA = 'full';
export const DEFAULT_AUDIT_SKILL = 'straddle-audit';

export interface AuditAreaEntry {
  area: string;
  skill: SkillName;
  description: string;
}

export type AuditTarget =
  | { ok: true; kind: 'journey'; area: string; skill: SkillName; program: ProgramName; fallback: boolean }
  | { ok: true; kind: 'review'; area: string; skill: typeof REVIEW_SKILL; fallback: false }
  | { ok: false; kind: 'unknown' | 'missing-default'; reason: string; available: AuditAreaEntry[]; hasDefault: boolean };

function resolvedTarget(area: string, skill: SkillName, fallback: boolean): Extract<AuditTarget, { ok: true }> {
  if (skill === REVIEW_SKILL) {
    return { ok: true, kind: 'review', area, skill: REVIEW_SKILL, fallback: false };
  }
  const program: ProgramName = skill === DEFAULT_AUDIT_SKILL ? 'audit' : `skill:${skill}`;
  return { ok: true, kind: 'journey', area, skill, program, fallback };
}

export function bundleAuditAreas(bundle: Bundle): AuditAreaEntry[] {
  return [...bundle.auditAreas.entries()].map(([area, skill]) => ({
    area,
    skill,
    description: bundle.skills[skill]?.description ?? '',
  }));
}

export function resolveAuditTarget(bundle: Bundle, area?: string): AuditTarget {
  const hasLegacyDefault = Object.hasOwn(bundle.skills, DEFAULT_AUDIT_SKILL) && isSkillId(DEFAULT_AUDIT_SKILL);
  const hasDefault = bundle.auditAreas.has(DEFAULT_AUDIT_AREA) || hasLegacyDefault;
  const targeted = bundleAuditAreas(bundle).filter((entry) => entry.area !== DEFAULT_AUDIT_AREA);

  if (area === undefined) {
    const declaredFull = bundle.auditAreas.get(DEFAULT_AUDIT_AREA);
    if (declaredFull !== undefined) return resolvedTarget(DEFAULT_AUDIT_AREA, declaredFull, false);
    if (hasLegacyDefault) return resolvedTarget(DEFAULT_AUDIT_AREA, DEFAULT_AUDIT_SKILL, true);
    return {
      ok: false,
      kind: 'missing-default',
      reason: `No default audit skill is available in the ${sanitize(bundleLabel(bundle))} (no skill declares metadata.audit-area: ${DEFAULT_AUDIT_AREA} and ${DEFAULT_AUDIT_SKILL} is not present).`,
      available: targeted,
      hasDefault: false,
    };
  }

  const matched = bundle.auditAreas.get(area);
  if (matched !== undefined) return resolvedTarget(area, matched, false);

  return {
    ok: false,
    kind: 'unknown',
    reason: `Unknown audit area "${sanitize(area)}".`,
    available: targeted,
    hasDefault,
  };
}

export function formatAuditError(error: Extract<AuditTarget, { ok: false }>, bundle: Bundle, env?: NodeJS.ProcessEnv): string {
  const lines = [error.reason];
  if (error.available.length) {
    lines.push(`Available audit areas in the ${sanitize(bundleLabel(bundle))}:`);
    const width = Math.max(16, ...error.available.map((entry) => sanitize(entry.area).length + 2));
    for (const entry of error.available) {
      lines.push(`  ${sanitize(entry.area).padEnd(width)}${sanitize(entry.skill)}`);
    }
  } else {
    lines.push(`No targeted audit areas are declared in the ${sanitize(bundleLabel(bundle))}.`);
  }
  const prefix = wizardCommandPrefix({ env });
  lines.push(
    error.hasDefault
      ? `Run \`${prefix} audit\` for the default full audit, or \`${prefix} skill list\` for all skills.`
      : `Run \`${prefix} skill list\` for all skills.`,
  );
  return lines.join('\n');
}

export const AUDIT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];
export type AuditFindingStatus = 'open' | 'resolved';

export interface AuditFinding {
  number: number;
  severity: AuditSeverity | null;
  fileLine: string;
  category: string;
  finding: string;
  confidence: string;
  status: AuditFindingStatus;
}

export interface ParsedAuditReport {
  status: string | null;
  hasFindingsSection: boolean;
  findings: AuditFinding[];
}

export type FindingSelectionResult =
  | { ok: true; numbers: number[] }
  | { ok: false; reason: string };

export interface AuditRemediationDiff {
  resolved: AuditFinding[];
  previouslyResolved: AuditFinding[];
  remaining: AuditFinding[];
  selectedStillOpen: AuditFinding[];
  reportStatus: string | null;
  reportChanged: boolean;
}

const SEVERITY_LABEL: Record<AuditSeverity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export function formatSeverityLabel(severity: AuditSeverity | null): string {
  return severity ? SEVERITY_LABEL[severity] : 'Unspecified';
}

function stripCellFormatting(raw: string): string {
  return raw.replace(/[*_`~]/g, '').trim();
}

function normalizeColumnHeader(raw: string): string {
  return stripCellFormatting(raw).toLowerCase().replace(/\s+/g, ' ');
}

function hasHeading(reportText: string, heading: string): boolean {
  const name = heading.toLowerCase();
  const outside = outsideFence();
  for (const line of reportText.split(/\r?\n/)) {
    if (!outside(line)) continue;
    const match = /^#{2,6} +(.*)$/.exec(line.trim());
    if (match && match[1]!.toLowerCase().startsWith(name)) return true;
  }
  return false;
}

function parseSeverityCell(raw: string | undefined): AuditSeverity | null {
  if (!raw) return null;
  const cleaned = stripCellFormatting(raw).toLowerCase();
  const match = /^(critical|high|medium|low)(?:$|\s|\()/.exec(cleaned);
  return match ? (match[1] as AuditSeverity) : null;
}

function parseFindingStatus(statusCell: string | undefined, findingCell: string, recoveryCell: string): AuditFindingStatus {
  if (statusCell !== undefined && statusCell.trim() !== '') {
    const cleaned = stripCellFormatting(statusCell).toLowerCase();
    if (/^(?:✓\s*|✅\s*)?(?:resolved|fixed|closed|verified)\b/.test(cleaned)) return 'resolved';
    if (/^(?:remaining|open|unresolved|not\s+resolved|pending|deferred|failed)\b/.test(cleaned)) return 'open';
  }
  const findingTrimmed = findingCell.trim();
  if (/^~~.+~~$/.test(findingTrimmed)) return 'resolved';
  for (const cell of [findingTrimmed, recoveryCell.trim()]) {
    if (/^(?:\[resolved\]|\(resolved\)|resolved\s*:)/i.test(cell) || /\[resolved\]$/i.test(cell)) {
      return 'resolved';
    }
  }
  return 'open';
}

function findCell(normalizedRow: Map<string, string>, candidates: readonly string[]): string | undefined {
  for (const key of candidates) {
    if (normalizedRow.has(key)) return normalizedRow.get(key);
  }
  return undefined;
}

export function parseAuditReport(reportText: string): ParsedAuditReport {
  const rawStatus = header(reportText, 'Status');
  const status = rawStatus ? rawStatus.trim() : null;
  const clean = status?.toLowerCase() === 'clean';
  const hasFindingsSection = hasHeading(reportText, 'Findings');
  const rows = tableRows(section(reportText, 'Findings'));
  const findings: AuditFinding[] = [];
  const seenNumbers = new Set<number>();

  for (let index = 0; index < rows.length; index++) {
    const rawRow = rows[index]!;
    const normalized = new Map<string, string>();
    for (const [col, val] of Object.entries(rawRow)) {
      const key = normalizeColumnHeader(col);
      if (!normalized.has(key)) normalized.set(key, val.trim());
    }

    const numberCell = findCell(normalized, ['#', 'no', 'no.', 'number', 'id']);
    let findingNumber: number;
    if (numberCell !== undefined) {
      const match = /^#?([1-9]\d*)$/.exec(stripCellFormatting(numberCell));
      if (!match) continue;
      findingNumber = Number(match[1]);
    } else {
      const hasContent = [...normalized.values()].some((v) => {
        const clean = stripCellFormatting(v);
        return clean.length > 0 && !/^[-—–]+$/.test(clean);
      });
      if (!hasContent) continue;
      findingNumber = index + 1;
    }
    if (seenNumbers.has(findingNumber)) continue;
    seenNumbers.add(findingNumber);

    // Read severity exclusively from a dedicated Severity column so legacy reports with Confidence: high are never misclassified.
    const severity = parseSeverityCell(normalized.get('severity'));
    const fileLine = findCell(normalized, ['file:line', 'file', 'location']) ?? '';
    const category = normalized.get('category') ?? '';
    const finding = findCell(normalized, ['finding', 'issue', 'description']) ?? '';
    const confidence = normalized.get('confidence') ?? '';
    const recovery = findCell(normalized, ['recovery', 'fix', 'remediation steps']) ?? '';
    const statusCell = findCell(normalized, ['status', 'state', 'remediation', 'remediation status']);
    const findingStatus = clean ? 'resolved' : parseFindingStatus(statusCell, finding, recovery);

    findings.push({
      number: findingNumber,
      severity,
      fileLine,
      category,
      finding,
      confidence,
      status: findingStatus,
    });
  }

  return { status, hasFindingsSection, findings };
}

const SEVERITY_TONE: Record<AuditSeverity, BadgeTone> = { critical: 'danger', high: 'danger', medium: 'warning', low: 'muted' };

function severityRows(findings: readonly AuditFinding[]): (readonly [string, string, BadgeTone])[] {
  return [...AUDIT_SEVERITIES, null].flatMap((severity) => {
    const count = findings.filter((finding) => finding.severity === severity).length;
    return count ? [[formatSeverityLabel(severity), String(count), severity ? SEVERITY_TONE[severity] : 'warning'] as const] : [];
  });
}

function findingsTable(heading: string, findings: readonly AuditFinding[]): ScrollbackSection {
  return {
    kind: 'table',
    heading: `${heading} (${findings.length})`,
    headers: ['#', 'Severity', 'Location', 'Category', 'Finding'],
    rows: findings.map(({ number, severity, fileLine, category, finding }) => [String(number), formatSeverityLabel(severity), fileLine, category, finding]),
  };
}

// Only a report that says so, or whose findings are all resolved, is shown as clean.
function auditBadge({ status, findings }: ParsedAuditReport, open: readonly AuditFinding[]): NonNullable<ScrollbackDocument['status']> {
  const state = status?.toLowerCase();
  if (state === 'blocked') return { tone: 'danger', label: open.length ? `blocked, ${open.length} open` : state };
  if (open.length) {
    const urgent = open.some(({ severity }) => severity === 'critical' || severity === 'high');
    return { tone: urgent ? 'danger' : 'warning', label: `${open.length} open` };
  }
  if (state === 'clean') return { tone: 'success', label: state };
  return findings.length ? { tone: 'success', label: 'all resolved' } : { tone: 'warning', label: 'no findings listed' };
}

// The full report keeps the skill's prose, evidence and recovery columns. Remediation shows only the selected rows.
export function auditFindingsScrollbackDocument(report: string | ParsedAuditReport, title = 'Straddle audit findings'): ScrollbackDocument {
  const parsed = typeof report === 'string' ? parseAuditReport(report) : report;
  const open = parsed.findings.filter(({ status }) => status === 'open');
  const sections: ScrollbackSection[] = [];
  if (open.length) sections.push({ kind: 'key-values', heading: 'Open by severity', rows: severityRows(open) });
  if (typeof report === 'string') {
    sections.push({ kind: 'markdown', source: report });
  } else {
    sections.push(findingsTable('Open findings', open));
    sections.push(findingsTable('Resolved findings', parsed.findings.filter(({ status }) => status === 'resolved')));
  }
  return { title, status: auditBadge(parsed, open), sections };
}

export function actionableAuditFindings(findings: readonly AuditFinding[]): AuditFinding[] {
  return findings.filter((f) => f.status === 'open' && (f.severity === 'critical' || f.severity === 'high'));
}

export function parseFindingSelection(input: string, availableNumbers: readonly number[]): FindingSelectionResult {
  const available = [...new Set(availableNumbers)].filter((n) => Number.isInteger(n) && n > 0);
  if (!available.length) {
    return { ok: false, reason: 'No selectable findings are available.' };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, reason: `Enter finding numbers from ${available.join(', ')} (for example: ${available.slice(0, 2).join(', ')}) or "all".` };
  }
  if (trimmed.toLowerCase() === 'all') {
    return { ok: true, numbers: available };
  }
  const availableSet = new Set(available);
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  const selected = new Set<number>();
  const invalid: string[] = [];
  const unknown: number[] = [];
  for (const token of tokens) {
    const match = /^#?([1-9]\d*)$/.exec(token);
    if (!match) {
      invalid.push(token);
      continue;
    }
    const num = Number(match[1]);
    if (!availableSet.has(num)) {
      if (!unknown.includes(num)) unknown.push(num);
      continue;
    }
    selected.add(num);
  }
  if (invalid.length) {
    return { ok: false, reason: `Invalid finding selection "${sanitize(invalid.join(', '))}". Enter numbers from ${available.join(', ')} or "all".` };
  }
  if (unknown.length) {
    return { ok: false, reason: `Unknown finding number${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. Available: ${available.join(', ')}.` };
  }
  const ordered = available.filter((n) => selected.has(n));
  if (!ordered.length) {
    return { ok: false, reason: `Enter finding numbers from ${available.join(', ')} or "all".` };
  }
  return { ok: true, numbers: ordered };
}

export function compareAuditReports(
  before: ParsedAuditReport,
  after: ParsedAuditReport | null,
  selectedNumbers: readonly number[],
  reportChanged = true,
): AuditRemediationDiff {
  const selectedSet = new Set(selectedNumbers);
  const previouslyResolved: AuditFinding[] = [];
  const resolved: AuditFinding[] = [];
  const remaining: AuditFinding[] = [];

  const afterClean = after?.status?.toLowerCase() === 'clean';
  const afterValid = after !== null && (after.hasFindingsSection || afterClean);
  const afterByNumber = new Map((after?.findings ?? []).map((f) => [f.number, f]));
  const beforeNumbers = new Set(before.findings.map((f) => f.number));

  for (const prior of before.findings) {
    const updated = afterValid && reportChanged ? afterByNumber.get(prior.number) : undefined;
    const current = updated ? { ...updated, severity: updated.severity ?? prior.severity } : prior;
    if (prior.status === 'resolved' && current.status === 'resolved') {
      previouslyResolved.push(current);
    } else if (current.status === 'resolved' || (afterClean && reportChanged)) {
      resolved.push({ ...current, status: 'resolved' });
    } else {
      remaining.push(current);
    }
  }

  if (afterValid && reportChanged && !afterClean) {
    for (const current of after.findings) {
      if (!beforeNumbers.has(current.number) && current.status === 'open') {
        remaining.push(current);
      }
    }
  }

  const selectedStillOpen = remaining.filter((f) => selectedSet.has(f.number));
  return {
    resolved,
    previouslyResolved,
    remaining,
    selectedStillOpen,
    reportStatus: after?.status ?? null,
    reportChanged,
  };
}
