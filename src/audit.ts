import { bundleLabel, type Bundle } from './bundle.ts';
import { REVIEW_SKILL, isSkillId, type ProgramName, type SkillName } from './programs.ts';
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

export function formatAuditError(error: Extract<AuditTarget, { ok: false }>, bundle: Bundle): string {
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
  lines.push(
    error.hasDefault
      ? 'Run `wizard audit` for the default full audit, or `wizard skill list` for all skills.'
      : 'Run `wizard skill list` for all skills.',
  );
  return lines.join('\n');
}
