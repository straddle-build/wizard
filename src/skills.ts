import { bundleLabel, type Bundle } from './bundle.ts';
import { wizardCmd } from './command.ts';
import { isSkillId, type SkillName } from './programs.ts';
import { sanitize } from './tui.ts';

export interface SkillCatalogEntry {
  name: string;
  version: string;
  runnable: boolean;
  command: string | null;
  summary: string;
  description: string;
}

export type SkillResolution =
  | { ok: true; skill: SkillName }
  | { ok: false; reason: string; available: string[] };

export function oneLineDescription(description: string): string {
  const singleLine = sanitize(description).replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  const sentenceEnd = singleLine.search(/\.\s+/);
  return sentenceEnd >= 0 ? singleLine.slice(0, sentenceEnd + 1) : singleLine;
}

export function bundleSkillCatalog(bundle: Bundle, env?: NodeJS.ProcessEnv): SkillCatalogEntry[] {
  const command = wizardCmd('skill', { env });
  return Object.entries(bundle.skills).map(([name, info]) => {
    const runnable = isSkillId(name);
    return {
      name,
      version: info.version,
      runnable,
      command: runnable ? `${command} ${name === 'list' || name === 'run' ? 'run ' : ''}${name}` : null,
      summary: oneLineDescription(info.description),
      description: info.description,
    };
  });
}

export function formatSkillList(bundle: Bundle, entries: readonly SkillCatalogEntry[]): string {
  const lines = [`Skills in the ${sanitize(bundleLabel(bundle))}:`];
  if (!entries.length) {
    lines.push('  No skills found in this bundle.');
    return lines.join('\n');
  }
  const nameWidth = Math.max(26, ...entries.map((entry) => sanitize(entry.name).length + 2));
  const versionWidth = Math.max(8, ...entries.map((entry) => sanitize(entry.version).length + 2));
  const indent = ' '.repeat(nameWidth + versionWidth);
  for (const entry of entries) {
    const name = sanitize(entry.name);
    const version = sanitize(entry.version);
    const note = entry.command ? sanitize(entry.command) : 'not directly runnable';
    lines.push(`  ${name.padEnd(nameWidth)}${version.padEnd(versionWidth)}${note}`);
    if (entry.summary) lines.push(`  ${indent}${entry.summary}`);
  }
  return lines.join('\n');
}

export function resolveBundleSkill(bundle: Bundle, name: string): SkillResolution {
  const available = Object.keys(bundle.skills).filter(isSkillId);
  if (!isSkillId(name) || !Object.hasOwn(bundle.skills, name)) {
    return {
      ok: false,
      reason: `Unknown skill "${sanitize(name)}".`,
      available,
    };
  }
  return { ok: true, skill: name };
}

export function formatSkillError(error: Extract<SkillResolution, { ok: false }>, bundle: Bundle, env?: NodeJS.ProcessEnv): string {
  const lines = [error.reason];
  if (error.available.length) {
    lines.push(`Available skills in the ${sanitize(bundleLabel(bundle))}:`);
    for (const skill of error.available) lines.push(`  ${sanitize(skill)}`);
  } else {
    lines.push(`No runnable skills are available in the ${sanitize(bundleLabel(bundle))}.`);
  }
  lines.push(`Run \`${wizardCmd('skill list', { env })}\` for descriptions.`);
  return lines.join('\n');
}
