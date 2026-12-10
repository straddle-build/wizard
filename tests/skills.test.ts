import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import { isDirectSkill, isKnownSkill, isSkillId, skillRoute } from '../src/programs.ts';
import { bundleSkillCatalog, formatSkillError, formatSkillList, oneLineDescription, resolveBundleSkill } from '../src/skills.ts';
import { ROOT, SKILLS_SOURCE, fakeClaude, nextRepo, releaseServer, runWizard, tempDir } from './helpers.ts';

const BUILT_CLI = join(ROOT, 'dist', 'cli.js');

function bundleWithExtraSkill(name: string, description: string, opts: { withSteps?: boolean; version?: string } = {}): string {
  const dir = tempDir('bundle-extra');
  cpSync(SKILLS_SOURCE, dir, { recursive: true, filter: (src) => !src.includes('/.git') && !src.includes('/node_modules') });
  const skillDir = join(dir, 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nmetadata:\n  version: ${opts.version ?? '0.2.0'}\n---\n\n# ${name}\n`,
  );
  if (opts.withSteps) {
    mkdirSync(join(skillDir, 'steps'), { recursive: true });
    writeFileSync(join(skillDir, 'steps', '01-begin.md'), '# Step 1\n');
  }
  return dir;
}

test('oneLineDescription collapses whitespace, keeps filenames intact, and strips terminal control sequences', () => {
  assert.equal(
    oneLineDescription('Implement straddle-integration-plan.md in the repo.\nUse when building Straddle.'),
    'Implement straddle-integration-plan.md in the repo.',
  );
  assert.equal(oneLineDescription('Check webhook signatures without trailing period'), 'Check webhook signatures without trailing period');
  assert.equal(oneLineDescription('\x1b[31mInspect\x1b[0m\t\nwebhooks. Second sentence.'), 'Inspect webhooks.');
  assert.equal(oneLineDescription('   '), '');
});

test('skill identity predicates and skillRoute distinguish known routes, future skills, shared rules, and unsafe names', () => {
  assert.equal(isKnownSkill('straddle-plan'), true);
  assert.equal(isKnownSkill('straddle-payment-review'), false);
  assert.equal(isKnownSkill('straddle-webhooks'), false);

  assert.equal(isSkillId('straddle-webhooks'), true);
  assert.equal(isSkillId('straddle-ach-v2'), true);
  assert.equal(isSkillId('../escape'), false);
  assert.equal(isSkillId('--flag'), false);
  assert.equal(isSkillId('constructor'), false);
  assert.equal(isSkillId('a'.repeat(65)), false);

  assert.equal(isDirectSkill('straddle-plan'), true);
  assert.equal(isDirectSkill('straddle-payment-review'), true);
  assert.equal(isDirectSkill('straddle-webhooks'), true);
  assert.equal(isDirectSkill('straddle-best-practices'), false);

  assert.deepEqual(skillRoute('straddle-plan').editGate, ['straddle-integration-plan.md']);
  assert.deepEqual(skillRoute('straddle-integrate').requiresAnyOf, ['straddle-integration-plan.md']);
  assert.equal(skillRoute('straddle-integrate').sendsStraddleRequests, true);

  const generic = skillRoute('straddle-webhooks');
  assert.equal(generic.title, 'straddle-webhooks');
  assert.deepEqual(generic.requiresAnyOf, []);
  assert.deepEqual(generic.editGate, []);
  assert.equal(generic.sendsStraddleRequests, false);
  assert.ok(generic.advanceOn.includes('complete'));
  assert.ok(generic.advanceOn.includes('clean'));
  assert.ok(generic.advanceOn.includes('findings'));
  assert.equal(generic.advanceOn.includes('incomplete'), false);
  assert.equal(generic.advanceOn.includes('blocked'), false);
});

test('bundleSkillCatalog and resolveBundleSkill expose every bundle skill including future published names', () => {
  const bundleDir = bundleWithExtraSkill('straddle-webhooks', 'Verify webhook signing and retry handling. Use when setting up webhooks.');
  const loaded = loadLocalBundle(bundleDir);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);

  const catalog = bundleSkillCatalog(loaded.bundle);
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('straddle-webhooks')?.runnable, true);
  assert.equal(byName.get('straddle-webhooks')?.command, 'wizard skill straddle-webhooks');
  assert.equal(byName.get('straddle-webhooks')?.summary, 'Verify webhook signing and retry handling.');
  assert.equal(byName.get('straddle-payment-review')?.runnable, true);
  assert.equal(byName.get('straddle-payment-review')?.command, 'wizard skill straddle-payment-review');
  assert.equal(byName.get('straddle-best-practices')?.runnable, false);
  assert.equal(byName.get('straddle-best-practices')?.command, null);

  assert.deepEqual(resolveBundleSkill(loaded.bundle, 'straddle-webhooks'), { ok: true, skill: 'straddle-webhooks' });
  assert.deepEqual(resolveBundleSkill(loaded.bundle, 'straddle-payment-review'), { ok: true, skill: 'straddle-payment-review' });

  const unknown = resolveBundleSkill(loaded.bundle, 'straddle-missing');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.match(unknown.reason, /Unknown skill "straddle-missing"\./);
    assert.ok(unknown.available.includes('straddle-webhooks'));
    assert.ok(unknown.available.includes('straddle-payment-review'));
    assert.equal(unknown.available.includes('straddle-best-practices'), false);
    const formatted = formatSkillError(unknown, loaded.bundle);
    assert.match(formatted, /Available skills in the local bundle/);
    assert.match(formatted, /straddle-webhooks/);
  }

  const shared = resolveBundleSkill(loaded.bundle, 'straddle-best-practices');
  assert.equal(shared.ok, false);
  if (!shared.ok) {
    assert.match(shared.reason, /holds the shared rules every other skill reads/);
    assert.ok(shared.available.includes('straddle-plan'));
  }

  const plain = formatSkillList(loaded.bundle, catalog);
  assert.match(plain, /straddle-webhooks\s+0\.2\.0\s+wizard skill straddle-webhooks/);
  assert.match(plain, /Verify webhook signing and retry handling\./);
});

test('built CLI: wizard skill list prints all bundle skill names and one-line descriptions in plain and JSON modes', async () => {
  assert.equal(existsSync(BUILT_CLI), true, 'run `npm run build` before testing built CLI');
  const bundleDir = bundleWithExtraSkill('straddle-webhooks', 'Configure and verify Straddle webhooks. Second sentence omitted from one-line summary.');
  const repo = nextRepo();

  const plain = await runWizard(['skill', 'list'], { cwd: repo, cli: BUILT_CLI, env: { STRADDLE_WIZARD_BUNDLE: bundleDir } });
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /Skills in the local bundle /);
  assert.match(plain.stdout, /straddle-payment-review\s+0\.1\.0\s+wizard skill straddle-payment-review/);
  assert.match(plain.stdout, /straddle-webhooks\s+0\.2\.0\s+wizard skill straddle-webhooks/);
  assert.match(plain.stdout, /Configure and verify Straddle webhooks\./);
  assert.doesNotMatch(plain.stdout, /Second sentence omitted from one-line summary/);
  assert.match(plain.stdout, /straddle-best-practices\s+0\.1\.0\s+shared rules the other skills read/);

  const json = await runWizard(['skill', 'list', '--json'], { cwd: repo, cli: BUILT_CLI, env: { STRADDLE_WIZARD_BUNDLE: bundleDir } });
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const parsed = JSON.parse(json.stdout) as {
    bundle: string;
    path: string;
    skills: Array<{ name: string; version: string; runnable: boolean; command: string | null; summary: string; description: string }>;
  };
  assert.equal(parsed.path, bundleDir);
  const webhooks = parsed.skills.find((s) => s.name === 'straddle-webhooks');
  assert.deepEqual(webhooks, {
    name: 'straddle-webhooks',
    version: '0.2.0',
    runnable: true,
    command: 'wizard skill straddle-webhooks',
    summary: 'Configure and verify Straddle webhooks.',
    description: 'Configure and verify Straddle webhooks. Second sentence omitted from one-line summary.',
  });
  assert.equal(parsed.skills.find((s) => s.name === 'straddle-payment-review')?.runnable, true);
  assert.equal(parsed.skills.find((s) => s.name === 'straddle-best-practices')?.runnable, false);
});

test('built CLI: wizard skill list --json keeps stdout valid JSON when falling back to a cached release offline', async () => {
  const cache = tempDir('cache');
  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  const env = { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };
  const seed = await runWizard(['skill', 'list', '--yes'], { cwd: nextRepo(), cli: BUILT_CLI, env });
  await server.close();
  assert.equal(seed.code, 0, seed.stdout + seed.stderr);

  const offline = await runWizard(['skill', 'list', '--json'], {
    cwd: nextRepo(),
    cli: BUILT_CLI,
    env: { ...env, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' },
  });
  assert.equal(offline.code, 0, offline.stdout + offline.stderr);
  assert.match(offline.stderr, /I couldn't check for a newer Straddle plugin release/);
  const parsed = JSON.parse(offline.stdout) as { bundle: string; skills: Array<{ name: string; runnable: boolean }> };
  assert.match(parsed.bundle, /plugin release v0\.1\.2/);
  assert.ok(parsed.skills.some((s) => s.name === 'straddle-payment-review' && s.runnable));
});

test('built CLI: unknown skill, shared rules skill, and bare skill exit non-zero and list available names without launching', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();

  for (const args of [['skill', 'straddle-nope'], ['skill', 'run', 'straddle-nope'], ['skill', '../escape']]) {
    const r = await runWizard(args, { cwd: repo, cli: BUILT_CLI, claude, env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /Unknown skill /);
    assert.match(r.stderr, /Available skills in the local bundle/);
    assert.match(r.stderr, /straddle-plan/);
    assert.match(r.stderr, /straddle-payment-review/);
    assert.doesNotMatch(r.stderr, /straddle-best-practices/);
    assert.equal(r.stdout, '');
  }

  const shared = await runWizard(['skill', 'straddle-best-practices'], { cwd: repo, cli: BUILT_CLI, claude, env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE } });
  assert.equal(shared.code, 2, shared.stdout + shared.stderr);
  assert.match(shared.stderr, /straddle-best-practices holds the shared rules every other skill reads/);
  assert.match(shared.stderr, /Available skills in the local bundle/);

  const bare = await runWizard(['skill'], { cwd: repo, cli: BUILT_CLI, claude, env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE } });
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /wizard skill <name>/);

  assert.deepEqual(claude.calls(), []);
  assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
});
