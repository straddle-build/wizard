import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import {
  DEFAULT_AUDIT_AREA, DEFAULT_AUDIT_SKILL, actionableAuditFindings, auditFindingsScrollbackDocument, bundleAuditAreas, compareAuditReports,
  formatAuditError, parseAuditReport, parseFindingSelection, resolveAuditTarget,
} from '../src/audit.ts';
import { RUNTIME_PATHS, isAuditArea, loadLocalBundle, unpackRelease } from '../src/bundle.ts';
import { REVIEW_SKILL, skillRoute } from '../src/programs.ts';
import { WIZARD_DIR, newReceipt, saveReceipt } from '../src/receipt.ts';
import { renderScrollbackReport } from '../src/tui-scrollback.ts';
import { SKILLS_SOURCE, fakeClaude, fakeClients, nextRepo, readReceipt, releaseServer, runWizard, sha256, storedZip, tempDir } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';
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
    assert.match(formatted, /Run `straddle-wizard audit` for the default full audit/);
    const wrapped = formatAuditError(legacyUnknown, legacy.bundle, { STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
    assert.match(wrapped, /`straddle wizard audit`.*`straddle wizard skill list`/);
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
    assert.doesNotMatch(formatted, /for the default full audit/);
    assert.match(formatted, /`straddle-wizard skill list`/);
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

const handoff = (skill: string, status: string) => `STRADDLE_HANDOFF {"skill":"${skill}","status":"${status}","report":"${skill} ${status}"}`;

function claudeLaunches(claude: ReturnType<typeof fakeClaude>): string[][] {
  return claude.calls().filter((line) => line.startsWith('[')).map((line) => JSON.parse(line) as string[]).filter((args) => args.includes('--settings'));
}

function reviewReport(codeHash: string, status = 'clean'): string {
  return [
    'Review complete.',
    'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}',
    '# Straddle payment review',
    '',
    `Status: ${status}`,
    'Plan hash: none',
    `Code hash: ${codeHash}`,
    'Session files reviewed: 1',
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}',
    handoff('straddle-payment-review', status),
  ].join('\n');
}

function initReviewRepo(label: string): { repo: string; baseSha: string; env: Record<string, string> } {
  const repo = realpathSync(tempDir(label));
  const home = tempDir(`${label}-home`);
  const xdg = tempDir(`${label}-xdg`);
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: '1' };
  delete gitEnv.GIT_AUTHOR_NAME;
  delete gitEnv.GIT_AUTHOR_EMAIL;
  delete gitEnv.GIT_COMMITTER_NAME;
  delete gitEnv.GIT_COMMITTER_EMAIL;
  execFileSync('git', ['init', '-q'], { cwd: repo, env: gitEnv });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base'], { cwd: repo, env: gitEnv });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'src', 'checkout.ts'), 'export const checkout = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'add checkout'], { cwd: repo, env: gitEnv });
  return { repo, baseSha, env: { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: '1' } };
}

test('CLI: bare wizard audit preserves default straddle-audit journey on bundles with and without metadata.audit-area', async () => {
  const auditReport = '# Straddle audit\n\nStatus: findings\n\n## Findings\n| # | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | src/pay.ts:12 | idempotency | create without key | high | sdk | add key |\n\n## Checked and dismissed\n';

  for (const [label, auditAreaLine] of [['with metadata full', 'audit-area: full'], ['without metadata (legacy fallback)', null]] as const) {
    const bundleDir = copyBundle();
    setAuditArea(bundleDir, 'straddle-audit', auditAreaLine);
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': {
        steps: ['01-begin', '05-report'],
        writes: [{ path: 'straddle-audit-report.md', content: auditReport }],
        text: handoff('straddle-audit', 'findings'),
      },
    });

    const run = await runWizard(['audit', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude,
      env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
      input: ['1', '1'],
    });
    assert.equal(run.code, 0, `${label}: ${run.stdout}${run.stderr}`);
    assert.equal(readReceipt(repo).program, 'audit', label);
    assert.equal(readReceipt(repo).state, 'completed', label);
    assert.match(run.stdout, /Findings \(straddle-audit-report\.md\)/, label);
    const [launch] = claudeLaunches(claude);
    assert.equal(launch![launch!.indexOf('--plugin-dir') + 1], bundleDir, label);
    assert.ok(launch!.at(-1)!.startsWith('/straddle:straddle-audit\n'), label);
  }
});

test('CLI: wizard audit <area> dispatches custom skills, quoted numeric slugs, and constructor area across clients without prefix assumptions', async () => {
  const bundleDir = copyBundle();
  setAuditArea(bundleDir, 'straddle-audit', 'audit-area: full');
  addSkill(bundleDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify Straddle webhook signatures and retries.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  addSkill(bundleDir, 'auth-401-check', '---\nname: auth-401-check\ndescription: Diagnose 401 responses.\nmetadata:\n  version: 0.2.0\n  audit-area: "401"\n---');
  addSkill(bundleDir, 'ctor-audit', '---\nname: ctor-audit\ndescription: Audit constructor patterns.\nmetadata:\n  version: 0.2.0\n  audit-area: constructor\n---');

  const whRepo = nextRepo();
  const whClaude = fakeClaude();
  whClaude.sessions({ 'webhook-verifier': { text: handoff('webhook-verifier', 'findings') } });
  const wh = await runWizard(['audit', 'webhooks', '--client', 'claude', '--mode', 'auto'], {
    cwd: whRepo,
    claude: whClaude,
    env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(wh.code, 0, wh.stdout + wh.stderr);
  assert.equal(readReceipt(whRepo).program, 'skill:webhook-verifier');
  assert.equal(readReceipt(whRepo).state, 'completed');
  const [whLaunch] = claudeLaunches(whClaude);
  assert.equal(whLaunch![whLaunch!.indexOf('--plugin-dir') + 1], bundleDir);
  assert.ok(whLaunch!.at(-1)!.startsWith('/straddle:webhook-verifier\nStraddle Wizard program: webhook-verifier. Start at webhook-verifier.\n'));

  const numRepo = nextRepo();
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const numRes = await runWizard(['audit', '401', '--client', 'cursor', '--mode', 'auto'], {
    cwd: numRepo,
    env: { ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(numRes.code, 0, numRes.stdout + numRes.stderr);
  assert.equal(readReceipt(numRepo).program, 'skill:auth-401-check');
  assert.ok(
    fake.calls().some((line) => line.startsWith(`cursor-agent --workspace ${numRepo} --plugin-dir ${bundleDir} Use the auth-401-check skill.`)),
    fake.calls().join('\n'),
  );

  const ctorRepo = nextRepo();
  const ctorRes = await runWizard(['audit', 'constructor', '--client', 'codex', '--mode', 'manual'], {
    cwd: ctorRepo,
    env: { ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '2'],
  });
  assert.equal(ctorRes.code, 0, ctorRes.stdout + ctorRes.stderr);
  assert.equal(readReceipt(ctorRepo).program, 'skill:ctor-audit');
  assert.match(ctorRes.stdout, /Use the ctor-audit skill\./);
});

test('CLI: alternative full skill routes bare wizard audit and supports wizard resume', async () => {
  const bundleDir = copyBundle();
  setAuditArea(bundleDir, 'straddle-audit', null);
  addSkill(bundleDir, 'payment-health-check', '---\nname: payment-health-check\ndescription: Custom full payment audit.\nmetadata:\n  version: 0.3.0\n  audit-area: full\n---');

  const repo = nextRepo();
  const claude = fakeClaude();
  claude.sessions({ 'payment-health-check': { exit: 1, text: 'transient failure' } });

  const first = await runWizard(['audit', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo,
    claude,
    env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(first.code, 1, first.stdout + first.stderr);
  assert.equal(readReceipt(repo).program, 'skill:payment-health-check');
  assert.equal(readReceipt(repo).state, 'blocked');
  const [firstLaunch] = claudeLaunches(claude);
  assert.ok(firstLaunch!.at(-1)!.startsWith('/straddle:payment-health-check\n'));
  assert.doesNotMatch(firstLaunch!.at(-1)!, /straddle-audit/);

  // Resume runs the same alternative full skill.
  claude.sessions({ 'payment-health-check': { text: handoff('payment-health-check', 'clean') } });
  const resumed = await runWizard(['resume', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo,
    claude,
    env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.equal(readReceipt(repo).program, 'skill:payment-health-check');
  assert.equal(readReceipt(repo).state, 'completed');
  const launches = claudeLaunches(claude);
  assert.equal(launches.length, 2);
  assert.ok(launches[1]!.at(-1)!.startsWith('/straddle:payment-health-check\n'));
});

test('CLI: unknown areas on old and new bundles and duplicate-area bundles exit non-zero without launching', async () => {
  const legacyDir = copyBundle();
  setAuditArea(legacyDir, 'straddle-audit', null);
  const repo = nextRepo();
  const claude = fakeClaude();

  for (const area of ['webhooks', 'full', '', '../escape']) {
    const res = await runWizard(['audit', area], { cwd: repo, claude, env: { STRADDLE_WIZARD_BUNDLE: legacyDir } });
    assert.equal(res.code, 2, `${area}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /Unknown audit area /);
    assert.match(res.stderr, /No targeted audit areas are declared/);
    assert.equal(res.stdout, '');
  }

  // Duplicate area bundle is rejected at bundle load without picking a skill.
  const dupDir = copyBundle();
  addSkill(dupDir, 'first-wh', '---\nname: first-wh\ndescription: First.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  addSkill(dupDir, 'second-wh', '---\nname: second-wh\ndescription: Second.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');
  const dupRes = await runWizard(['audit', 'webhooks'], { cwd: repo, claude, env: { STRADDLE_WIZARD_BUNDLE: dupDir } });
  assert.equal(dupRes.code, 1, dupRes.stdout + dupRes.stderr);
  assert.match(dupRes.stdout + dupRes.stderr, /duplicate metadata\.audit-area "webhooks"/);

  assert.deepEqual(claude.calls(), []);
  assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
});

test('CLI: audit area resolving to straddle-payment-review uses scoped read-only review dispatch and never starts a journey', async () => {
  const bundleDir = copyBundle();
  setAuditArea(bundleDir, 'straddle-audit', 'audit-area: full');
  setAuditArea(bundleDir, REVIEW_SKILL, 'audit-area: payment-review');
  addSkill(bundleDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Webhooks.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');

  const { repo, baseSha, env } = initReviewRepo('audit-review-dispatch');
  const fake = fakeClients('not logged in');

  // Cursor and Manual mode must be refused without launching.
  for (const args of [['--client', 'cursor', '--mode', 'auto'], ['--client', 'claude', '--mode', 'manual'], ['--client', 'codex', '--mode', 'manual']]) {
    const refused = await runWizard(['audit', 'payment-review', ...args], {
      cwd: repo,
      env: { ...env, ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
    });
    assert.equal(refused.code, 2, `${args.join(' ')}: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /read-only/);
  }
  assert.deepEqual(fake.calls(), []);

  // Non-review audit areas still reject --base cleanly without launching.
  const badBase = await runWizard(['audit', 'webhooks', '--base', baseSha], {
    cwd: repo,
    env: { ...env, ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
  });
  assert.equal(badBase.code, 2, badBase.stdout + badBase.stderr);
  assert.match(badBase.stderr, /`--base` is only supported with payment review/);

  // Claude Auto dispatches through scoped read-only review with --base and creates no journey receipt.
  const claude = fakeClaude();
  claude.sessions({ 'straddle-payment-review': { text: reviewReport('{{SCOPE_HASH}}', 'clean') } });
  const reviewed = await runWizard(['audit', 'payment-review', '--client', 'claude', '--mode', 'auto', '--base', baseSha], {
    cwd: repo,
    claude,
    env: { ...env, STRADDLE_WIZARD_BUNDLE: bundleDir },
  });
  assert.equal(reviewed.code, 0, reviewed.stdout + reviewed.stderr);
  assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /Status: clean/);
  const restricted = claude.calls().filter((line) => line.startsWith('[')).map((line) => JSON.parse(line) as string[]).find((a) => a.includes('--restricted'));
  assert.ok(restricted, 'expected isolated read-only --restricted Claude invocation');
  assert.ok(restricted.includes('--strict-mcp-config'));
  assert.equal(restricted[restricted.indexOf('--tools') + 1], 'Read,Glob,Grep,Skill');
  assert.equal(restricted[restricted.indexOf('--plugin-dir') + 1], bundleDir);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'receipt.json')), false);
});

test('CLI: audit resolves release once across dispatch and resume (online/offline) and non-bundle commands never fetch', async (t) => {
  const bundleDir = copyBundle();
  setAuditArea(bundleDir, 'straddle-audit', 'audit-area: full');
  addSkill(bundleDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify webhooks.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  const zip = packPluginZip(bundleDir, '0.1.6');
  const server = await releaseServer([{ tag: 'v0.1.6', zip, sums: `${sha256(zip)}  straddle-plugin-0.1.6.zip\n` }]);
  t.after(() => server.close());

  const cache = tempDir('audit-cache');
  const baseEnv = { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };
  const expectedPluginDir = join(cache, 'straddle-wizard', 'plugin');

  // Non-bundle commands and invalid audit options must not trigger any release fetch.
  const noFetchRepo = nextRepo();
  for (const args of [['--version'], ['--help'], ['audit', '--client', 'bogus'], ['audit', 'webhooks', '--mode', 'bogus'], ['audit', 'a', 'b'], ['audit', '--json']]) {
    const r = await runWizard(args, { cwd: noFetchRepo, env: baseEnv });
    assert.notEqual(r.code, null, args.join(' '));
  }
  assert.deepEqual(server.requests, []);

  // Online dispatch + interrupted session -> /releases fetched only once.
  const repo = nextRepo();
  const claude = fakeClaude();
  claude.sessions({ 'webhook-verifier': { exit: 1, text: 'interrupted' } });
  const first = await runWizard(['audit', 'webhooks', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: repo,
    claude,
    env: baseEnv,
    input: ['1', '1'],
  });
  assert.equal(first.code, 1, first.stdout + first.stderr);
  assert.equal(server.requests.filter((p) => p === '/releases').length, 1);
  assert.equal(readReceipt(repo).program, 'skill:webhook-verifier');
  assert.equal(readReceipt(repo).bundle?.path, expectedPluginDir);

  // Re-running wizard audit webhooks and choosing 1) Resume reuses the same single resolved bundle.
  const reqsBeforeResume = server.requests.length;
  claude.sessions({ 'webhook-verifier': { text: handoff('webhook-verifier', 'clean') } });
  const resumed = await runWizard(['audit', 'webhooks', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: repo,
    claude,
    env: baseEnv,
    input: ['1', '1'],
  });
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.equal(server.requests.slice(reqsBeforeResume).filter((p) => p === '/releases').length, 1);
  assert.equal(readReceipt(repo).state, 'completed');
  const launches = claudeLaunches(claude);
  assert.equal(launches.length, 2);
  assert.equal(launches[1]![launches[1]!.indexOf('--plugin-dir') + 1], expectedPluginDir);

  // Offline dispatch uses cached release and prints offline notice only once.
  const offlineRepo = nextRepo();
  const offlineClaude = fakeClaude();
  offlineClaude.sessions({ 'webhook-verifier': { text: handoff('webhook-verifier', 'clean') } });
  const offline = await runWizard(['audit', 'webhooks', '--client', 'claude', '--mode', 'auto'], {
    cwd: offlineRepo,
    claude: offlineClaude,
    env: { ...baseEnv, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' },
    input: ['1', '1'],
  });
  assert.equal(offline.code, 0, offline.stdout + offline.stderr);
  assert.equal((offline.stdout.match(/I couldn't check for a newer Straddle plugin release/g) ?? []).length, 1);
  const [offlineLaunch] = claudeLaunches(offlineClaude);
  assert.equal(offlineLaunch![offlineLaunch!.indexOf('--plugin-dir') + 1], expectedPluginDir);
  assert.ok(offlineLaunch!.at(-1)!.startsWith('/straddle:webhook-verifier\n'));
});

test('CLI: old fetched release without metadata falls back on bare audit, rejects targeted areas, and yields to --bundle override', async (t) => {
  const legacyDir = copyBundle();
  setAuditArea(legacyDir, 'straddle-audit', null);
  const legacyZip = packPluginZip(legacyDir, '0.1.5');
  const server = await releaseServer([{ tag: 'v0.1.5', zip: legacyZip, sums: `${sha256(legacyZip)}  straddle-plugin-0.1.5.zip\n` }]);
  t.after(() => server.close());

  const cache = tempDir('audit-legacy-cache');
  const baseEnv = { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };
  const expectedPluginDir = join(cache, 'straddle-wizard', 'plugin');

  const bareRepo = nextRepo();
  const claude = fakeClaude();
  claude.sessions({ 'straddle-audit': { steps: ['01-begin'], text: handoff('straddle-audit', 'clean') } });
  const bare = await runWizard(['audit', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: bareRepo,
    claude,
    env: baseEnv,
    input: ['1', '1'],
  });
  assert.equal(bare.code, 0, bare.stdout + bare.stderr);
  assert.equal(server.requests.filter((p) => p === '/releases').length, 1);
  assert.equal(readReceipt(bareRepo).program, 'audit');
  assert.equal(readReceipt(bareRepo).bundle?.path, expectedPluginDir);
  const [bareLaunch] = claudeLaunches(claude);
  assert.equal(bareLaunch![bareLaunch!.indexOf('--plugin-dir') + 1], expectedPluginDir);
  assert.ok(bareLaunch!.at(-1)!.startsWith('/straddle:straddle-audit\n'));

  const unknownRepo = nextRepo();
  const unknownClaude = fakeClaude();
  const unknown = await runWizard(['audit', 'webhooks', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: unknownRepo,
    claude: unknownClaude,
    env: baseEnv,
  });
  assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /Unknown audit area "webhooks"\./);
  assert.deepEqual(unknownClaude.calls(), []);

  const overrideDir = copyBundle();
  addSkill(overrideDir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify webhooks.\nmetadata:\n  version: 0.2.0\n  audit-area: webhooks\n---');
  const reqsBeforeOverride = server.requests.length;
  const overrideRepo = nextRepo();
  const overrideClaude = fakeClaude();
  overrideClaude.sessions({ 'webhook-verifier': { text: handoff('webhook-verifier', 'clean') } });
  const overridden = await runWizard(['audit', 'webhooks', '--bundle', overrideDir, '--client', 'claude', '--mode', 'auto'], {
    cwd: overrideRepo,
    claude: overrideClaude,
    env: baseEnv,
    input: ['1', '1'],
  });
  assert.equal(overridden.code, 0, overridden.stdout + overridden.stderr);
  assert.equal(server.requests.length, reqsBeforeOverride);
  assert.equal(readReceipt(overrideRepo).program, 'skill:webhook-verifier');
  assert.equal(readReceipt(overrideRepo).bundle?.path, overrideDir);
});

test('straddle-audit route enforces an empty editGate so read-only audit sessions cannot unlock source edits', () => {
  assert.deepEqual(skillRoute('straddle-audit').editGate, []);
});

test('parseAuditReport normalizes Severity values and never misclassifies Confidence: high in legacy reports', () => {
  const withSeverity = [
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | **Critical** | src/webhooks.ts:12 | notifications | Missing signature check | high | sdk | verify signature |',
    '| 2 | high | src/charges.ts:44 | idempotency | Missing idempotency key | medium | contract | add key |',
    '| 3 | `Medium` | src/client.ts:8 | sdk | Deprecated helper | high | sdk | update call |',
    '| 4 | Low | src/util.ts:3 | config | Minor drift | low | sdk | tighten |',
    '',
  ].join('\n');

  const parsed = parseAuditReport(withSeverity);
  assert.equal(parsed.status, 'findings');
  assert.equal(parsed.hasFindingsSection, true);
  assert.deepEqual(
    parsed.findings.map((f) => ({ number: f.number, severity: f.severity, fileLine: f.fileLine, status: f.status })),
    [
      { number: 1, severity: 'critical', fileLine: 'src/webhooks.ts:12', status: 'open' },
      { number: 2, severity: 'high', fileLine: 'src/charges.ts:44', status: 'open' },
      { number: 3, severity: 'medium', fileLine: 'src/client.ts:8', status: 'open' },
      { number: 4, severity: 'low', fileLine: 'src/util.ts:3', status: 'open' },
    ],
  );
  assert.deepEqual(actionableAuditFindings(parsed.findings).map((f) => f.number), [1, 2]);

  // Legacy report without Severity column: Confidence: high must remain severity === null.
  const legacy = [
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | src/pay.ts:12 | idempotency | create without key | high | sdk | add key |',
    '| 2 | src/webhooks.ts:5 | notifications | unverified webhook | high | contract | verify |',
    '',
  ].join('\n');

  const parsedLegacy = parseAuditReport(legacy);
  assert.equal(parsedLegacy.findings.length, 2);
  assert.deepEqual(parsedLegacy.findings.map((f) => f.severity), [null, null]);
  assert.deepEqual(actionableAuditFindings(parsedLegacy.findings), []);
});

test('a blocked audit keeps its danger badge and the count of open findings', () => {
  const parsed = parseAuditReport([
    'Status: blocked', '', '## Findings',
    '| # | Severity | Finding | Status |',
    '| --- | --- | --- | --- |',
    '| 1 | Medium | SDK drift | open |',
    '| 2 | High | Missing key | resolved |',
  ].join('\n'));
  assert.deepEqual(auditFindingsScrollbackDocument(parsed).status, { tone: 'danger', label: 'blocked, 1 open' });
});

test('audit findings print as severity counts, then open and resolved tables', tuiTestOptions(5000), async () => {
  const draw = async (text: string, title?: string) => {
    const out = await renderScrollbackReport(auditFindingsScrollbackDocument(parseAuditReport(text), title), { output: { isTTY: true, columns: 120, rows: 40 }, env: {} });
    assert.ok(out !== null);
    assert.doesNotMatch(out, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
    return stripAnsi(out);
  };
  assert.equal(await draw([
    'Status: findings', '', '## Findings',
    '| # | Severity | File:line | Category | Finding | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | Critical | app/__init__.py:12 | webhooks | No `signature` check | open |',
    '| 2 | High | src/pay.ts:44 | idempotency | Missing key | resolved |',
    '| 3 | Low | src/util.ts:3 | config | Minor drift | open |',
    '| 4 | | src/sdk.ts:8 | sdk | Old helper | open |',
  ].join('\n'), 'Findings (straddle-audit-report.md)'), ` 3 open  Findings (straddle-audit-report.md)

Open by severity
  × Critical     1
  ○ Low          1
  ! Unspecified  1

Open findings (3)
  # │ Severity    │ Location           │ Category │ Finding
  ──┼─────────────┼────────────────────┼──────────┼───────────────────
  1 │ Critical    │ app/__init__.py:12 │ webhooks │ No signature check
  3 │ Low         │ src/util.ts:3      │ config   │ Minor drift
  4 │ Unspecified │ src/sdk.ts:8       │ sdk      │ Old helper

Resolved findings (1)
  # │ Severity │ Location      │ Category    │ Finding
  ──┼──────────┼───────────────┼─────────────┼────────────
  2 │ High     │ src/pay.ts:44 │ idempotency │ Missing key
`);
  // A report without readable findings must not look clean.
  for (const [report, label] of [
    ['Status: clean\n\n## Findings\n', 'clean'], ['Status: blocked\n', 'blocked'], ['Status: findings\n\n## Findings\n', 'no findings listed'], ['', 'no findings listed'],
  ] as const) assert.equal(await draw(report), ` ${label}  Straddle audit findings\n`);
});

test('parseFindingSelection validates explicit finding numbers, "all", duplicates, and invalid inputs', () => {
  assert.deepEqual(parseFindingSelection('1, 3', [1, 2, 3]), { ok: true, numbers: [1, 3] });
  assert.deepEqual(parseFindingSelection('#3 #1 3', [1, 2, 3]), { ok: true, numbers: [1, 3] });
  assert.deepEqual(parseFindingSelection('ALL', [1, 2, 3]), { ok: true, numbers: [1, 2, 3] });

  const unknown = parseFindingSelection('1, 9', [1, 2, 3]);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.reason, /Unknown finding number: 9/);

  const malformed = parseFindingSelection('1, two', [1, 2, 3]);
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.reason, /Invalid finding selection/);

  const empty = parseFindingSelection('   ', [1, 2]);
  assert.equal(empty.ok, false);

  const noneAvailable = parseFindingSelection('all', []);
  assert.equal(noneAvailable.ok, false);
});

test('compareAuditReports distinguishes resolved, remaining, untouched, and clean-status updates', () => {
  const beforeText = [
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Critical | src/webhooks.ts:12 | notifications | Missing signature check | high | sdk | verify signature |',
    '| 2 | High | src/charges.ts:44 | idempotency | Missing key | high | sdk | add key |',
    '| 3 | Medium | src/client.ts:8 | sdk | Deprecated helper | medium | sdk | update call |',
    '',
  ].join('\n');
  const before = parseAuditReport(beforeText);

  // Status column marks #1 resolved and #2/#3 remaining.
  const afterStatusCol = parseAuditReport([
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery | Status |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Critical | src/webhooks.ts:12 | notifications | Missing signature check | high | sdk | verify signature | resolved |',
    '| 2 | High | src/charges.ts:44 | idempotency | Missing key | high | sdk | add key | remaining |',
    '| 3 | Medium | src/client.ts:8 | sdk | Deprecated helper | medium | sdk | update call | remaining |',
    '',
  ].join('\n'));
  const partial = compareAuditReports(before, afterStatusCol, [1, 2], true);
  assert.deepEqual(partial.resolved.map((f) => f.number), [1]);
  assert.deepEqual(partial.remaining.map((f) => f.number), [2, 3]);
  assert.deepEqual(partial.selectedStillOpen.map((f) => f.number), [2]);

  // Removing a row from a report that still says "findings" is not evidence of a fix.
  const truncated = compareAuditReports(before, parseAuditReport('Status: findings\n\n## Findings\n'), [1], true);
  assert.deepEqual(truncated.resolved, []);
  assert.deepEqual(truncated.remaining.map((f) => f.number), [1, 2, 3]);

  // Top-level Status: clean resolves remaining rows when rows stay intact.
  const afterClean = parseAuditReport(beforeText.replace('Status: findings', 'Status: clean'));
  const allClean = compareAuditReports(before, afterClean, [1, 2], true);
  assert.deepEqual(allClean.resolved.map((f) => f.number), [1, 2, 3]);
  assert.deepEqual(allClean.remaining, []);
  assert.deepEqual(actionableAuditFindings(afterClean.findings), []);

  const reopened = compareAuditReports(afterStatusCol, before, [2], true);
  assert.deepEqual(reopened.previouslyResolved, []);
  assert.deepEqual(reopened.remaining.map((f) => f.number), [1, 2, 3]);

  // Unchanged report never falsely reports findings as resolved.
  const unchanged = compareAuditReports(before, before, [1], false);
  assert.deepEqual(unchanged.resolved, []);
  assert.deepEqual(unchanged.remaining.map((f) => f.number), [1, 2, 3]);
  assert.deepEqual(unchanged.selectedStillOpen.map((f) => f.number), [1]);

  // Unreadable post-remediation report conservatively keeps all findings open.
  const unreadable = compareAuditReports(before, null, [1], true);
  assert.deepEqual(unreadable.resolved, []);
  assert.deepEqual(unreadable.remaining.map((f) => f.number), [1, 2, 3]);
});

test('CLI: --fix is accepted only for full wizard audit and rejected on other commands or review areas', async () => {
  const repo = nextRepo();
  const planFix = await runWizard(['plan', '--fix'], { cwd: repo, claude: fakeClaude() });
  assert.equal(planFix.code, 2, planFix.stdout + planFix.stderr);
  assert.match(planFix.stderr, /`--fix` is only supported with `straddle-wizard audit`/);

  const reviewFix = await runWizard(['review', '--base', 'HEAD^', '--fix'], { cwd: repo, claude: fakeClaude() });
  assert.equal(reviewFix.code, 2, reviewFix.stdout + reviewFix.stderr);
  assert.match(reviewFix.stderr, /`--fix` is only supported with `straddle-wizard audit`/);

  const dir = copyBundle();
  setAuditArea(dir, 'straddle-payment-review', 'audit-area: review');
  addSkill(dir, 'webhook-verifier', '---\nname: webhook-verifier\ndescription: Verify webhooks.\nmetadata:\n  version: 0.1.0\n  audit-area: webhooks\n---');

  const auditReviewFix = await runWizard(['audit', 'review', '--fix', '--bundle', dir, '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude: fakeClaude() });
  assert.equal(auditReviewFix.code, 2, auditReviewFix.stdout + auditReviewFix.stderr);
  assert.match(auditReviewFix.stderr, /`--fix` is only supported with `straddle-wizard audit`/);

  const auditAreaFix = await runWizard(['audit', 'webhooks', '--fix', '--bundle', dir, '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude: fakeClaude() });
  assert.equal(auditAreaFix.code, 2, auditAreaFix.stdout + auditAreaFix.stderr);
  assert.match(auditAreaFix.stderr, /`--fix` is only supported with the full `straddle-audit` workflow/);
});

test('CLI: audit --fix with closed stdin writes no receipt and mutates nothing without a viable automated client', async () => {
  const emptyBin = tempDir('audit-empty-bin');

  const bareRepo = nextRepo();
  const bare = await runWizard(['audit', '--fix'], { cwd: bareRepo, env: { PATH: emptyBin } });
  assert.equal(bare.code, 130, bare.stdout + bare.stderr);
  assert.match(bare.stdout, /No signed-in agent/);
  assert.equal(existsSync(join(bareRepo, WIZARD_DIR)), false, 'no .straddle-wizard dir or aborted receipt should be written');

  const priorRepo = nextRepo();
  const prior = newReceipt({ repo: priorRepo, program: 'audit', pid: process.pid });
  prior.state = 'completed';
  prior.stateReason = 'done';
  saveReceipt(prior);
  const priorPath = join(priorRepo, WIZARD_DIR, 'receipt.json');
  const priorRaw = readFileSync(priorPath, 'utf8');
  const withPrior = await runWizard(['audit', '--fix'], { cwd: priorRepo, env: { PATH: emptyBin } });
  assert.equal(withPrior.code, 130, withPrior.stdout + withPrior.stderr);
  assert.equal(readFileSync(priorPath, 'utf8'), priorRaw, 'prior audit receipt must remain unchanged');

  const loggedOutRepo = nextRepo();
  const loggedOutClaude = fakeClaude();
  loggedOutClaude.setState({ loggedIn: false });
  const loggedOutAuto = await runWizard(['audit', '--fix'], { cwd: loggedOutRepo, claude: loggedOutClaude });
  assert.equal(loggedOutAuto.code, 130, loggedOutAuto.stdout + loggedOutAuto.stderr);
  assert.equal(existsSync(join(loggedOutRepo, WIZARD_DIR)), false);

  const loggedOutExplicit = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], { cwd: loggedOutRepo, claude: loggedOutClaude });
  assert.equal(loggedOutExplicit.code, 130, loggedOutExplicit.stdout + loggedOutExplicit.stderr);
  assert.match(loggedOutExplicit.stdout, /claude auth login/);
  assert.equal(existsSync(join(loggedOutRepo, WIZARD_DIR)), false);

  const missingExplicitRepo = nextRepo();
  const missingExplicit = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], { cwd: missingExplicitRepo, env: { PATH: emptyBin } });
  assert.equal(missingExplicit.code, 130, missingExplicit.stdout + missingExplicit.stderr);
  assert.equal(existsSync(join(missingExplicitRepo, WIZARD_DIR)), false);

  const manualRepo = nextRepo();
  const manual = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'manual'], { cwd: manualRepo, claude: fakeClaude() });
  assert.equal(manual.code, 130, manual.stdout + manual.stderr);
  assert.equal(existsSync(join(manualRepo, WIZARD_DIR)), false);
});

test('an expired sign-in between automatic choice and audit preflight leaves the project untouched', async () => {
  const repo = nextRepo();
  const bin = tempDir('expiring-auth');
  const cli = join(bin, 'claude');
  writeFileSync(cli, `#!/bin/sh
case "$*" in
  --version) echo '2.1.347 (Claude Code)' ;;
  'auth status --json')
    if [ -e '${bin}/seen' ]; then echo '{"loggedIn":false}'; exit 1; fi
    : > '${bin}/seen'
    echo '{"loggedIn":true}' ;;
  *) echo '[]' ;;
esac
`);
  chmodSync(cli, 0o755);
  const result = await runWizard(['audit', '--fix'], { cwd: repo, env: { PATH: bin } });
  assert.equal(result.code, 130, result.stdout + result.stderr);
  assert.match(result.stdout, /claude auth login/);
  assert.equal(existsSync(join(repo, WIZARD_DIR)), false);
});

test('CLI: audit --fix with closed input inside an agent does not implicitly launch a second agent', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  const result = await runWizard(['audit', '--fix'], { cwd: repo, claude, env: { CLAUDE_CODE_SESSION_ID: 'host' } });
  assert.equal(result.code, 130, result.stdout + result.stderr);
  assert.match(result.stdout, /Manual remediation needs input/);
  assert.equal(existsSync(join(repo, WIZARD_DIR)), false);
  assert.deepEqual(claude.calls().filter(call => call.includes('--settings')), []);
});

test('CLI: audit --fix with closed stdin runs automated remediation for an explicit working client', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  const reportBefore = [
    '# Straddle Audit Report',
    '',
    '## Findings',
    '',
    '| # | Severity | Location | Finding | Recovery | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | High | src/webhooks.ts:1 | Missing signature check | Verify webhook signatures | open |',
    '',
  ].join('\n');
  const reportAfter = [
    '# Straddle Audit Report',
    '',
    'Status: clean',
    '',
    '## Findings',
    '',
    '| # | Severity | Location | Finding | Recovery | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | High | src/webhooks.ts:1 | Missing signature check | Verify webhook signatures | resolved |',
    '',
  ].join('\n');
  claude.sessions({
    'straddle-audit': [
      { steps: ['05-report'], writes: [{ path: 'straddle-audit-report.md', content: reportBefore }], text: 'STRADDLE_HANDOFF {"skill":"straddle-audit","status":"findings","next":"done"}' },
      { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: '// fixed\n' }, { path: 'straddle-audit-report.md', content: reportAfter }], text: 'STRADDLE_HANDOFF {"skill":"straddle-audit","status":"findings","next":"done"}' },
    ],
  });
  const r = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo, claude, env: { CLAUDE_CODE_SESSION_ID: 'host' },
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(repo, 'src/webhooks.ts'), 'utf8'), '// fixed\n');
  assert.equal(readReceipt(repo).state, 'completed');
});

test('CLI: audit --fix checks agent sign-in before saving even when piped input is still queued or resuming an audit', async () => {
  const unknownAuthBin = tempDir('audit-unknown-auth');
  const unknownClaude = join(unknownAuthBin, 'claude');
  writeFileSync(unknownClaude, `#!/bin/sh
case "$*" in
  --version) echo '2.1.347 (Claude Code)' ;;
  'auth status --json') echo 'not-json'; exit 1 ;;
  *--plugin-dir*) echo 'unexpected-launch' >> '${unknownAuthBin}/launched'; exit 0 ;;
  *) echo '[]' ;;
esac
`);
  chmodSync(unknownClaude, 0o755);

  const priorRepo = nextRepo();
  writeFileSync(join(priorRepo, 'package.json'), JSON.stringify({ dependencies: { '@straddlecom/straddle': '0.1.0' } }));
  const prior = newReceipt({ repo: priorRepo, program: 'plan', pid: process.pid });
  prior.state = 'completed';
  prior.stateReason = 'saved plan';
  saveReceipt(prior);
  const priorPath = join(priorRepo, WIZARD_DIR, 'receipt.json');
  const priorRaw = readFileSync(priorPath, 'utf8');

  // Queued piped input keeps io.pipedEof false at preflight; unknown sign-in must still stop before saveReceipt.
  const unknownRes = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
    cwd: priorRepo,
    env: { PATH: unknownAuthBin },
    input: ['2', '1', '1'],
  });
  assert.equal(unknownRes.code, 130, unknownRes.stdout + unknownRes.stderr);
  assert.match(unknownRes.stdout, /claude auth login/);
  assert.equal(readFileSync(priorPath, 'utf8'), priorRaw);
  assert.equal(existsSync(join(unknownAuthBin, 'launched')), false);

  // Logged-out client with queued piped input also stops before replacing the prior receipt.
  const loggedOutClaude = fakeClaude();
  loggedOutClaude.setState({ loggedIn: false });
  const loggedOutRes = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
    cwd: priorRepo,
    claude: loggedOutClaude,
    input: ['2', '1', '2'],
  });
  assert.equal(loggedOutRes.code, 130, loggedOutRes.stdout + loggedOutRes.stderr);
  assert.match(loggedOutRes.stdout, /claude auth login/);
  assert.equal(readFileSync(priorPath, 'utf8'), priorRaw);

  // Choosing Resume on an existing unfinished audit with --fix also checks sign-in before saving.
  const resumeRepo = nextRepo();
  writeFileSync(join(resumeRepo, 'package.json'), JSON.stringify({ dependencies: { '@straddlecom/straddle': '0.1.0' } }));
  const savedAudit = newReceipt({ repo: resumeRepo, program: 'audit', pid: process.pid });
  savedAudit.state = 'ready';
  savedAudit.stateReason = 'next: Audit';
  saveReceipt(savedAudit);
  const resumePath = join(resumeRepo, WIZARD_DIR, 'receipt.json');
  const resumeRaw = readFileSync(resumePath, 'utf8');
  const resumeRes = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
    cwd: resumeRepo,
    env: { PATH: unknownAuthBin },
    input: ['1', '1'],
  });
  assert.equal(resumeRes.code, 130, resumeRes.stdout + resumeRes.stderr);
  assert.match(resumeRes.stdout, /claude auth login/);
  assert.equal(readFileSync(resumePath, 'utf8'), resumeRaw);
  assert.equal(existsSync(join(unknownAuthBin, 'launched')), false);
});
