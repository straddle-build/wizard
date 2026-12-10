import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_AUDIT_AREA, DEFAULT_AUDIT_SKILL, bundleAuditAreas, formatAuditError, resolveAuditTarget } from '../src/audit.ts';
import { RUNTIME_PATHS, isAuditArea, loadLocalBundle, unpackRelease } from '../src/bundle.ts';
import { REVIEW_SKILL } from '../src/programs.ts';
import { SKILLS_SOURCE, sha256, storedZip, tempDir } from './helpers.ts';

function copyBundle(source = SKILLS_SOURCE): string {
  const dir = tempDir('audit-bundle');
  cpSync(source, dir, { recursive: true, filter: (src) => !src.includes('/.git') && !src.includes('/node_modules') });
  return dir;
}

function addSkill(bundleDir: string, name: string, frontmatter: string): void {
  const skillDir = join(bundleDir, 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `${frontmatter}\n# ${name}\n`);
}

function setAuditArea(bundleDir: string, skillName: string, line: string | null): void {
  const file = join(bundleDir, 'skills', skillName, 'SKILL.md');
  const text = readFileSync(file, 'utf8');
  const cleaned = text.replace(/^[ \t]+audit-area:.*\r?\n/gm, '');
  const updated = line === null
    ? cleaned
    : cleaned.replace(/^([ \t]+version:.*\r?\n)/m, `$1  ${line}\n`);
  writeFileSync(file, updated);
}

function packPluginZip(root: string, version: string): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const visit = (rel: string): void => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs).sort()) visit(`${rel}/${name}`);
      return;
    }
    const data = readFileSync(abs);
    entries.push({
      name: rel,
      data: rel === 'plugin.json' ? Buffer.from(JSON.stringify({ ...JSON.parse(data.toString('utf8')), version })) : data,
    });
  };
  for (const path of [...RUNTIME_PATHS].sort()) visit(path);
  return storedZip(entries);
}

test('isAuditArea matches the producer slug grammar including constructor and prototype', () => {
  for (const valid of ['full', 'webhooks', '401', '3ds', '2026-10-05', 'nacha-returns-v2', 'constructor', 'prototype', 'a'.repeat(64)]) {
    assert.equal(isAuditArea(valid), true, valid);
  }
  for (const invalid of ['', 'Webhooks', 'web_hooks', '-webhooks', 'webhooks-', 'web--hooks', '../escape', '__proto__', 'a'.repeat(65)]) {
    assert.equal(isAuditArea(invalid), false, invalid);
  }
});

test('bundle boundary parses valid metadata.audit-area including quoted numeric slugs, constructor/prototype, and custom skill names', () => {
  const dir = copyBundle();
  setAuditArea(dir, 'straddle-audit', 'audit-area: full');
  addSkill(dir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Audit webhook signature verification and retries.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  addSkill(dir, 'auth-401-check', '---\r\nname: auth-401-check\r\ndescription: Diagnose 401 auth errors.\r\nmetadata:\r\n  version: "0.2.0"\r\n  audit-area: "401"\r\n---');
  addSkill(dir, 'three-ds-review', "---\nname: three-ds-review\ndescription: Check 3ds handling.\nmetadata:\n  version: '0.2.0'\n  audit-area: '3ds'\n---");
  addSkill(dir, 'boolean-slug-check', '---\nname: boolean-slug-check\ndescription: Check quoted bool slug.\nmetadata:\n  version: 0.2.0\n  audit-area: "true"\n---');
  addSkill(dir, 'ctor-check', '---\nname: ctor-check\ndescription: Check constructor area name.\nmetadata:\n  version: 0.2.0\n  audit-area: constructor\n---');
  addSkill(dir, 'proto-check', '---\nname: proto-check\ndescription: Check prototype area name.\nmetadata:\n  version: 0.2.0\n  audit-area: prototype\n---');
  addSkill(dir, 'multiline-desc-note', '---\nname: multiline-desc-note\ndescription: >-\n  Mentions audit-area: fake inside description text.\nmetadata:\n  version: 0.2.0\n---\n');

  const loaded = loadLocalBundle(dir);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.equal(loaded.bundle.auditAreas.get('full'), 'straddle-audit');
  assert.equal(loaded.bundle.auditAreas.get('webhooks'), 'webhook-verifier');
  assert.equal(loaded.bundle.auditAreas.get('401'), 'auth-401-check');
  assert.equal(loaded.bundle.auditAreas.get('3ds'), 'three-ds-review');
  assert.equal(loaded.bundle.auditAreas.get('true'), 'boolean-slug-check');
  assert.equal(loaded.bundle.auditAreas.get('constructor'), 'ctor-check');
  assert.equal(loaded.bundle.auditAreas.get('prototype'), 'proto-check');
  assert.equal(loaded.bundle.auditAreas.has('fake'), false);

  assert.deepEqual(bundleAuditAreas(loaded.bundle).map((a) => [a.area, a.skill]), [
    ['3ds', 'three-ds-review'],
    ['401', 'auth-401-check'],
    ['constructor', 'ctor-check'],
    ['full', 'straddle-audit'],
    ['prototype', 'proto-check'],
    ['true', 'boolean-slug-check'],
    ['webhooks', 'webhook-verifier'],
  ]);
});

test('bundle boundary rejects malformed, unquoted numeric/bool, top-level, duplicate-key, invalid-skill-id, and duplicate-area metadata.audit-area', () => {
  const invalidFrontmatters: Array<[string, string, RegExp]> = [
    ['top-level audit-area', '---\nname: bad-top\ndescription: Bad.\naudit-area: webhooks\nmetadata:\n  version: 0.1.0\n---', /under metadata, not at top level/],
    ['unquoted numeric slug', '---\nname: bad-num\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: 401\n---', /quote "401"/],
    ['unquoted digit-leading slug', '---\nname: bad-3ds\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: 3ds\n---', /quote "3ds"/],
    ['unquoted bool word', '---\nname: bad-bool\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: true\n---', /quote "true"/],
    ['unquoted null word', '---\nname: bad-null\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: null\n---', /quote "null"/],
    ['empty value', '---\nname: bad-empty\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area:\n---', /empty or non-scalar/],
    ['YAML list', '---\nname: bad-list\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area:\n    - webhooks\n---', /empty or non-scalar/],
    ['YAML flow list', '---\nname: bad-flow\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: [webhooks]\n---', /invalid metadata\.audit-area/],
    ['uppercase slug', '---\nname: bad-upper\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: Webhooks\n---', /invalid metadata\.audit-area/],
    ['duplicate key in one file', '---\nname: bad-dup-key\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n  audit-area: payouts\n---', /more than once/],
    ['malformed quotes', '---\nname: bad-quote\ndescription: Bad.\nmetadata:\n  version: 0.1.0\n  audit-area: "webhooks\n---', /malformed quoted/],
  ];

  for (const [label, fm, expected] of invalidFrontmatters) {
    const dir = copyBundle();
    addSkill(dir, 'custom-check', fm);
    const loaded = loadLocalBundle(dir);
    assert.equal(loaded.ok, false, label);
    assert.match(loaded.ok ? '' : loaded.reason, expected, label);
  }

  // Skill ID safeguard stays independent of area slug rules (e.g. a skill directory named constructor is rejected).
  const badSkillDir = copyBundle();
  addSkill(badSkillDir, 'constructor', '---\nname: constructor\ndescription: Bad skill id.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  const badSkillResult = loadLocalBundle(badSkillDir);
  assert.equal(badSkillResult.ok, false);
  assert.match(badSkillResult.ok ? '' : badSkillResult.reason, /invalid skill id/);

  // Duplicate targeted area across two skills.
  const dupTarget = copyBundle();
  addSkill(dupTarget, 'first-webhooks', '---\nname: first-webhooks\ndescription: First.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  addSkill(dupTarget, 'second-webhooks', '---\nname: second-webhooks\ndescription: Second.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  const dupTargetResult = loadLocalBundle(dupTarget);
  assert.equal(dupTargetResult.ok, false);
  assert.match(dupTargetResult.ok ? '' : dupTargetResult.reason, /duplicate metadata\.audit-area "webhooks".*first-webhooks.*second-webhooks/);

  // Duplicate full area across two skills.
  const dupFull = copyBundle();
  setAuditArea(dupFull, 'straddle-audit', 'audit-area: full');
  addSkill(dupFull, 'alt-full', '---\nname: alt-full\ndescription: Alt.\nmetadata:\n  version: 0.1.0\n  audit-area: full\n---');
  const dupFullResult = loadLocalBundle(dupFull);
  assert.equal(dupFullResult.ok, false);
  assert.match(dupFullResult.ok ? '' : dupFullResult.reason, /duplicate metadata\.audit-area "full"/);
});

test('resolveAuditTarget routes bare audit, legacy fallback, alternative full skill, targeted areas, payment review, and unknown areas', () => {
  // 1. Legacy bundle without metadata falls back on bare audit and rejects targeted areas.
  const legacyDir = copyBundle();
  setAuditArea(legacyDir, 'straddle-audit', null);
  const legacy = loadLocalBundle(legacyDir);
  assert.ok(legacy.ok);
  assert.deepEqual(resolveAuditTarget(legacy.bundle), {
    ok: true,
    kind: 'journey',
    area: DEFAULT_AUDIT_AREA,
    skill: DEFAULT_AUDIT_SKILL,
    program: 'audit',
    fallback: true,
  });
  const legacyUnknown = resolveAuditTarget(legacy.bundle, 'webhooks');
  assert.equal(legacyUnknown.ok, false);
  if (!legacyUnknown.ok) {
    assert.equal(legacyUnknown.kind, 'unknown');
    assert.equal(legacyUnknown.hasDefault, true);
    assert.deepEqual(legacyUnknown.available, []);
    const formatted = formatAuditError(legacyUnknown, legacy.bundle);
    assert.match(formatted, /Unknown audit area "webhooks"\./);
    assert.match(formatted, /No targeted audit areas are declared/);
    assert.match(formatted, /Run `wizard audit` for the default full audit/);
  }
  assert.equal(resolveAuditTarget(legacy.bundle, 'full').ok, false);
  assert.equal(resolveAuditTarget(legacy.bundle, 'constructor').ok, false);

  // 2. Metadata bundle with full on straddle-audit, targeted skills (no straddle-/audit- prefix), and review area.
  const metaDir = copyBundle();
  setAuditArea(metaDir, 'straddle-audit', 'audit-area: full');
  setAuditArea(metaDir, REVIEW_SKILL, 'audit-area: payment-review');
  addSkill(metaDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify webhooks.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  addSkill(metaDir, 'auth-401', '---\nname: auth-401\ndescription: Check 401.\nmetadata:\n  version: 0.2.0\n  audit-area: "401"\n---');
  addSkill(metaDir, 'ctor-audit', '---\nname: ctor-audit\ndescription: Check constructor.\nmetadata:\n  version: 0.2.0\n  audit-area: constructor\n---');
  const meta = loadLocalBundle(metaDir);
  assert.ok(meta.ok);
  assert.deepEqual(resolveAuditTarget(meta.bundle), {
    ok: true,
    kind: 'journey',
    area: 'full',
    skill: 'straddle-audit',
    program: 'audit',
    fallback: false,
  });
  assert.deepEqual(resolveAuditTarget(meta.bundle, 'webhooks'), {
    ok: true,
    kind: 'journey',
    area: 'webhooks',
    skill: 'webhook-verifier',
    program: 'skill:webhook-verifier',
    fallback: false,
  });
  assert.deepEqual(resolveAuditTarget(meta.bundle, '401'), {
    ok: true,
    kind: 'journey',
    area: '401',
    skill: 'auth-401',
    program: 'skill:auth-401',
    fallback: false,
  });
  assert.deepEqual(resolveAuditTarget(meta.bundle, 'constructor'), {
    ok: true,
    kind: 'journey',
    area: 'constructor',
    skill: 'ctor-audit',
    program: 'skill:ctor-audit',
    fallback: false,
  });
  assert.deepEqual(resolveAuditTarget(meta.bundle, 'payment-review'), {
    ok: true,
    kind: 'review',
    area: 'payment-review',
    skill: REVIEW_SKILL,
    fallback: false,
  });
  const unknownMeta = resolveAuditTarget(meta.bundle, 'idempotency');
  assert.equal(unknownMeta.ok, false);
  if (!unknownMeta.ok) {
    assert.equal(unknownMeta.kind, 'unknown');
    assert.deepEqual(unknownMeta.available.map((e) => [e.area, e.skill]), [
      ['401', 'auth-401'],
      ['constructor', 'ctor-audit'],
      ['payment-review', REVIEW_SKILL],
      ['webhooks', 'webhook-verifier'],
    ]);
    const formatted = formatAuditError(unknownMeta, meta.bundle);
    assert.match(formatted, /401\s+auth-401/);
    assert.match(formatted, /webhooks\s+webhook-verifier/);
  }

  // 3. Alternative full skill replaces default bare wizard audit target.
  const altDir = copyBundle();
  setAuditArea(altDir, 'straddle-audit', null);
  addSkill(altDir, 'payment-health-check', '---\nname: payment-health-check\ndescription: Full check.\nmetadata:\n  version: 0.3.0\n  audit-area: full\n---');
  const alt = loadLocalBundle(altDir);
  assert.ok(alt.ok);
  assert.deepEqual(resolveAuditTarget(alt.bundle), {
    ok: true,
    kind: 'journey',
    area: 'full',
    skill: 'payment-health-check',
    program: 'skill:payment-health-check',
    fallback: false,
  });

  // 4. Bundle with neither full metadata nor straddle-audit fails bare audit cleanly.
  const noDefaultDir = copyBundle();
  rmSync(join(noDefaultDir, 'skills', 'straddle-audit'), { recursive: true, force: true });
  addSkill(noDefaultDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify webhooks.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  const noDefault = loadLocalBundle(noDefaultDir);
  assert.ok(noDefault.ok);
  const missingDefault = resolveAuditTarget(noDefault.bundle);
  assert.equal(missingDefault.ok, false);
  if (!missingDefault.ok) {
    assert.equal(missingDefault.kind, 'missing-default');
    assert.equal(missingDefault.hasDefault, false);
    const formatted = formatAuditError(missingDefault, noDefault.bundle);
    assert.match(formatted, /webhooks\s+webhook-verifier/);
    assert.doesNotMatch(formatted, /Run `wizard audit` for the default/);
  }
});

test('unpackRelease parses production-format plugin archives with and without metadata.audit-area and rejects invalid archives', () => {
  const legacyDir = copyBundle();
  setAuditArea(legacyDir, 'straddle-audit', null);
  const legacyZip = packPluginZip(legacyDir, '0.1.5');
  const legacySums = `${sha256(legacyZip)}  straddle-plugin-0.1.5.zip\n`;
  const unpackedLegacy = unpackRelease({ version: '0.1.5', archive: legacyZip, sums: legacySums }, join(tempDir('unpack-legacy'), 'plugin'));
  assert.ok(unpackedLegacy.ok, unpackedLegacy.ok ? '' : unpackedLegacy.reason);
  assert.equal(unpackedLegacy.bundle.auditAreas.size, 0);
  assert.deepEqual(resolveAuditTarget(unpackedLegacy.bundle), {
    ok: true,
    kind: 'journey',
    area: 'full',
    skill: 'straddle-audit',
    program: 'audit',
    fallback: true,
  });

  const metaDir = copyBundle();
  setAuditArea(metaDir, 'straddle-audit', 'audit-area: full');
  addSkill(metaDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Audit webhooks.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  addSkill(metaDir, 'auth-401', '---\nname: auth-401\ndescription: Audit 401 responses.\nmetadata:\n  version: 0.1.0\n  audit-area: "401"\n---');
  const metaZip = packPluginZip(metaDir, '0.1.6');
  const metaSums = `${sha256(metaZip)}  straddle-plugin-0.1.6.zip\n`;
  const unpackedMeta = unpackRelease({ version: '0.1.6', archive: metaZip, sums: metaSums }, join(tempDir('unpack-meta'), 'plugin'));
  assert.ok(unpackedMeta.ok, unpackedMeta.ok ? '' : unpackedMeta.reason);
  assert.equal(unpackedMeta.bundle.auditAreas.get('full'), 'straddle-audit');
  assert.equal(unpackedMeta.bundle.auditAreas.get('webhooks'), 'webhook-verifier');
  assert.equal(unpackedMeta.bundle.auditAreas.get('401'), 'auth-401');
  assert.deepEqual(resolveAuditTarget(unpackedMeta.bundle), {
    ok: true,
    kind: 'journey',
    area: 'full',
    skill: 'straddle-audit',
    program: 'audit',
    fallback: false,
  });

  const dupDir = copyBundle();
  setAuditArea(dupDir, 'straddle-audit', 'audit-area: full');
  addSkill(dupDir, 'alt-full', '---\nname: alt-full\ndescription: Alt.\nmetadata:\n  version: 0.1.0\n  audit-area: full\n---');
  const dupZip = packPluginZip(dupDir, '0.1.7');
  const dupSums = `${sha256(dupZip)}  straddle-plugin-0.1.7.zip\n`;
  const unpackedDup = unpackRelease({ version: '0.1.7', archive: dupZip, sums: dupSums }, join(tempDir('unpack-dup'), 'plugin'));
  assert.equal(unpackedDup.ok, false);
  assert.match(unpackedDup.ok ? '' : unpackedDup.reason, /duplicate metadata\.audit-area "full"/);
});
