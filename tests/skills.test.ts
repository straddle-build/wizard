import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import { CLIENT_NAMES, launchCommand, manualHandoff, reviewCommand } from '../src/clients.ts';
import { isKnownSkill, isSkillId, skillRoute } from '../src/programs.ts';
import { loadReceipt } from '../src/receipt.ts';
import { bundleSkillCatalog, formatSkillError, formatSkillList, oneLineDescription, resolveBundleSkill } from '../src/skills.ts';
import { ROOT, SKILLS_SOURCE, fakeClaude, fakeClients, nextRepo, readReceipt, releaseServer, runWizard, tempDir, writeFiles } from './helpers.ts';

const BUILT_CLI = join(ROOT, 'dist', 'cli.js');
const handoff = (skill: string, status: string) => `STRADDLE_HANDOFF {"skill":"${skill}","status":"${status}","report":"${skill} ${status}"}`;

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

function claudeLaunches(claude: ReturnType<typeof fakeClaude>): string[][] {
  return claude.calls().filter((line) => line.startsWith('[')).map((line) => JSON.parse(line) as string[]).filter((args) => args.includes('--settings'));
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

test('skill identity predicates and skillRoute preserve known safeguards, read-only review constraints, and conservative generic gates', () => {
  assert.equal(isKnownSkill('straddle-plan'), true);
  assert.equal(isKnownSkill('straddle-payment-review'), false);
  assert.equal(isKnownSkill('straddle-webhooks'), false);

  assert.equal(isSkillId('straddle-plan'), true);
  assert.equal(isSkillId('straddle-best-practices'), true);
  assert.equal(isSkillId('straddle-payment-review'), true);
  assert.equal(isSkillId('straddle-webhooks'), true);
  assert.equal(isSkillId('straddle-ach-v2'), true);
  assert.equal(isSkillId('../escape'), false);
  assert.equal(isSkillId('--flag'), false);
  assert.equal(isSkillId('constructor'), false);
  assert.equal(isSkillId('a'.repeat(65)), false);

  assert.deepEqual(skillRoute('straddle-plan').editGate, ['straddle-integration-plan.md']);
  assert.deepEqual(skillRoute('straddle-integrate').requiresAnyOf, ['straddle-integration-plan.md']);
  assert.equal(skillRoute('straddle-integrate').sendsStraddleRequests, true);

  const review = skillRoute('straddle-payment-review');
  assert.equal(review.title, 'Payment Review');
  assert.equal(review.readOnly, true);
  assert.deepEqual(review.editGate, []);
  assert.deepEqual(review.advanceOn, ['clean', 'findings']);
  assert.equal(review.sendsStraddleRequests, false);

  const generic = skillRoute('straddle-webhooks');
  assert.equal(generic.title, 'straddle-webhooks');
  assert.equal(generic.readOnly, undefined);
  assert.deepEqual(generic.requiresAnyOf, []);
  assert.deepEqual(generic.editGate, ['straddle-integration-plan.md', 'straddle-migration-plan.md']);
  assert.equal(generic.sendsStraddleRequests, false);
  assert.ok(generic.advanceOn.includes('complete'));
  assert.equal(generic.advanceOn.includes('incomplete'), false);
  assert.equal(generic.advanceOn.includes('blocked'), false);
});

test('bundleSkillCatalog and resolveBundleSkill expose every published bundle skill including straddle-best-practices, straddle-payment-review, and future names', () => {
  const bundleDir = bundleWithExtraSkill('straddle-webhooks', 'Verify webhook signing and retry handling. Use when setting up webhooks.');
  const loaded = loadLocalBundle(bundleDir);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);

  const catalog = bundleSkillCatalog(loaded.bundle);
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  for (const name of ['straddle-plan', 'straddle-best-practices', 'straddle-payment-review', 'straddle-webhooks']) {
    assert.equal(byName.get(name)?.runnable, true, name);
    assert.equal(byName.get(name)?.command, `wizard skill ${name}`, name);
    assert.deepEqual(resolveBundleSkill(loaded.bundle, name), { ok: true, skill: name });
  }
  assert.equal(byName.get('straddle-webhooks')?.summary, 'Verify webhook signing and retry handling.');

  const unknown = resolveBundleSkill(loaded.bundle, 'straddle-missing');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.match(unknown.reason, /Unknown skill "straddle-missing"\./);
    assert.ok(unknown.available.includes('straddle-webhooks'));
    assert.ok(unknown.available.includes('straddle-payment-review'));
    assert.ok(unknown.available.includes('straddle-best-practices'));
    const formatted = formatSkillError(unknown, loaded.bundle);
    assert.match(formatted, /Available skills in the local bundle/);
    assert.match(formatted, /straddle-webhooks/);
  }

  const plain = formatSkillList(loaded.bundle, catalog);
  assert.match(plain, /straddle-webhooks\s+0\.2\.0\s+wizard skill straddle-webhooks/);
  assert.match(plain, /straddle-best-practices\s+0\.1\.0\s+wizard skill straddle-best-practices/);
  assert.match(plain, /Verify webhook signing and retry handling\./);
});

test('client launch argument construction covers claude, codex, and cursor for future skills and read-only payment review', () => {
  const context = 'Straddle Wizard program: straddle-webhooks. Start at straddle-webhooks.';
  const base = { skill: 'straddle-webhooks', repo: '/repo', context, settingsPath: '/run/s.json', pluginDir: '/bundle' } as const;

  assert.deepEqual(launchCommand({ ...base, client: 'claude', resume: null }), {
    bin: 'claude',
    args: ['--settings', '/run/s.json', '--plugin-dir', '/bundle', `/straddle:straddle-webhooks\n${context}`],
  });
  assert.deepEqual(launchCommand({ ...base, client: 'claude', resume: 'sess-1234' }), {
    bin: 'claude',
    args: ['--settings', '/run/s.json', '--plugin-dir', '/bundle', '--resume', 'sess-1234', `/straddle:straddle-webhooks\n${context}`],
  });

  assert.deepEqual(launchCommand({ ...base, client: 'codex', resume: null }), {
    bin: 'codex',
    args: ['-C', '/repo', `Use the straddle-webhooks skill.\n${context}`],
  });
  assert.deepEqual(launchCommand({ ...base, client: 'codex', resume: 'sess-1234' }), {
    bin: 'codex',
    args: ['resume', '-C', '/repo', 'sess-1234', `Use the straddle-webhooks skill.\n${context}`],
  });

  assert.deepEqual(launchCommand({ ...base, client: 'cursor', resume: null }), {
    bin: 'cursor-agent',
    args: ['--workspace', '/repo', '--plugin-dir', '/bundle', `Use the straddle-webhooks skill.\n${context}`],
  });
  assert.deepEqual(launchCommand({ ...base, client: 'cursor', resume: 'sess-1234' }), {
    bin: 'cursor-agent',
    args: ['--workspace', '/repo', '--plugin-dir', '/bundle', '--resume=sess-1234', `Use the straddle-webhooks skill.\n${context}`],
  });

  for (const client of CLIENT_NAMES) {
    const handoffResult = manualHandoff({ client, skill: 'straddle-webhooks', repo: '/repo', context, cliDir: null, platform: 'linux' });
    assert.equal(handoffResult.prompt, launchCommand({ ...base, client, resume: null }).args.at(-1));
  }

  // Read-only payment review command isolation on claude and codex, and null on cursor.
  const reviewLine = 'Straddle Wizard program: straddle-payment-review. Start at straddle-payment-review.';
  assert.deepEqual(
    reviewCommand({ client: 'claude', repo: '/repo', settingsPath: '/run/r.json', pluginDir: '/bundle', line: reviewLine, codexConfig: [] }),
    {
      bin: 'claude',
      args: [
        '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill',
        '--add-dir', '/bundle', '--settings', '/run/r.json', '--plugin-dir', '/bundle',
        `/straddle:straddle-payment-review\n${reviewLine}`,
      ],
    },
  );
  assert.deepEqual(
    reviewCommand({ client: 'codex', repo: '/repo', settingsPath: '/run/r.json', pluginDir: '/bundle', line: reviewLine, codexConfig: ['-c', 'mcp_servers={}'] }),
    {
      bin: 'codex',
      args: [
        '--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'web_search="disabled"',
        '--disable', 'apps', '--disable', 'hooks', '-c', 'mcp_servers={}', '-C', '/repo',
        `Use the straddle-payment-review skill.\n${reviewLine}`,
      ],
    },
  );
  assert.equal(
    reviewCommand({ client: 'cursor', repo: '/repo', settingsPath: '/run/r.json', pluginDir: '/bundle', line: reviewLine, codexConfig: [] }),
    null,
  );
});

test('built CLI: wizard skill list prints all bundle skill names and one-line descriptions in plain and JSON modes', async () => {
  assert.equal(existsSync(BUILT_CLI), true, 'run `npm run build` before testing built CLI');
  const bundleDir = bundleWithExtraSkill('straddle-webhooks', 'Configure and verify Straddle webhooks. Second sentence omitted from one-line summary.');
  const repo = nextRepo();

  const plain = await runWizard(['skill', 'list'], { cwd: repo, cli: BUILT_CLI, env: { STRADDLE_WIZARD_BUNDLE: bundleDir } });
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /Skills in the local bundle /);
  assert.match(plain.stdout, /straddle-payment-review\s+0\.1\.0\s+wizard skill straddle-payment-review/);
  assert.match(plain.stdout, /straddle-best-practices\s+0\.1\.0\s+wizard skill straddle-best-practices/);
  assert.match(plain.stdout, /straddle-webhooks\s+0\.2\.0\s+wizard skill straddle-webhooks/);
  assert.match(plain.stdout, /Configure and verify Straddle webhooks\./);
  assert.doesNotMatch(plain.stdout, /Second sentence omitted from one-line summary/);

  const json = await runWizard(['skill', 'list', '--json'], { cwd: repo, cli: BUILT_CLI, env: { STRADDLE_WIZARD_BUNDLE: bundleDir } });
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const parsed = JSON.parse(json.stdout) as {
    bundle: string;
    path: string;
    skills: Array<{ name: string; version: string; runnable: boolean; command: string | null; summary: string; description: string }>;
  };
  assert.equal(parsed.path, bundleDir);
  assert.deepEqual(parsed.skills.find((s) => s.name === 'straddle-webhooks'), {
    name: 'straddle-webhooks',
    version: '0.2.0',
    runnable: true,
    command: 'wizard skill straddle-webhooks',
    summary: 'Configure and verify Straddle webhooks.',
    description: 'Configure and verify Straddle webhooks. Second sentence omitted from one-line summary.',
  });
  assert.equal(parsed.skills.find((s) => s.name === 'straddle-payment-review')?.runnable, true);
  assert.equal(parsed.skills.find((s) => s.name === 'straddle-best-practices')?.runnable, true);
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

test('built CLI: unknown skill and bare skill exit non-zero and list available names without launching', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();

  for (const args of [['skill', 'straddle-nope'], ['skill', 'run', 'straddle-nope'], ['skill', '../escape']]) {
    const r = await runWizard(args, { cwd: repo, cli: BUILT_CLI, claude, env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE } });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /Unknown skill /);
    assert.match(r.stderr, /Available skills in the local bundle/);
    assert.match(r.stderr, /straddle-plan/);
    assert.match(r.stderr, /straddle-payment-review/);
    assert.match(r.stderr, /straddle-best-practices/);
    assert.equal(r.stdout, '');
  }

  const bare = await runWizard(['skill'], { cwd: repo, cli: BUILT_CLI, claude, env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE } });
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /wizard skill <name>/);

  assert.deepEqual(claude.calls(), []);
  assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
});

test('built CLI: wizard skill straddle-payment-review enforces read-only isolation even when a plan exists and refuses Cursor Auto', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': '# Straddle integration plan\n' });
  const claude = fakeClaude();
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      writes: [{ path: 'src/app/page.tsx', content: 'mutated' }],
      text: handoff('straddle-payment-review', 'findings'),
    },
  });

  const r = await runWizard(['skill', 'straddle-payment-review', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo,
    cli: BUILT_CLI,
    claude,
    env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE },
    input: ['1', '1'],
  });

  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(readReceipt(repo).program, 'skill:straddle-payment-review');
  const [launch] = claudeLaunches(claude);
  assert.ok(launch, 'expected claude launch');
  assert.ok(launch.includes('--restricted'));
  assert.ok(launch.includes('--strict-mcp-config'));
  assert.equal(launch[launch.indexOf('--tools') + 1], 'Read,Glob,Grep,Skill');
  assert.equal(launch[launch.indexOf('--plugin-dir') + 1], SKILLS_SOURCE);
  assert.ok(launch.at(-1)!.startsWith('/straddle:straddle-payment-review\nStraddle Wizard program: straddle-payment-review. Start at straddle-payment-review.\n'));

  // Session settings apply read-only reviewSettings deny rules and fail-closed hook denied the attempted write.
  const settings = JSON.parse(readFileSync(launch[launch.indexOf('--settings') + 1]!, 'utf8')) as {
    permissions?: { deny?: string[]; disableBypassPermissionsMode?: string };
  };
  assert.deepEqual(settings.permissions?.deny, ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*', 'Agent']);
  assert.equal(settings.permissions?.disableBypassPermissionsMode, 'disable');
  assert.ok(claude.calls().includes('write src/app/page.tsx deny'), claude.calls().join('\n'));
  assert.equal(readFileSync(join(repo, 'src/app/page.tsx'), 'utf8'), 'export default function Page() { return null }\n');

  // Cursor Auto has no read-only sandbox and must refuse before starting cursor-agent.
  const cursorRepo = nextRepo();
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const cursorRun = await runWizard(['skill', 'straddle-payment-review', '--client', 'cursor', '--mode', 'auto'], {
    cwd: cursorRepo,
    cli: BUILT_CLI,
    env: { ...fake.env, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE },
    input: ['1'],
  });
  assert.equal(cursorRun.code, 1, cursorRun.stdout + cursorRun.stderr);
  assert.match(cursorRun.stdout, /Payment Review requires a read-only session, which Cursor does not support/);
  assert.equal(fake.calls().some((line) => line.includes('--workspace')), false, fake.calls().join('\n'));
});

test('built CLI: wizard skill <name> launches straddle-best-practices and future bundle skills across clients with conservative edit gates', async () => {
  const bundleDir = bundleWithExtraSkill('straddle-webhooks', 'Configure and verify Straddle webhooks.');

  // 1. Direct launch of straddle-best-practices in Claude Code; code edits denied before plan exists.
  const bpRepo = nextRepo();
  const bpClaude = fakeClaude();
  bpClaude.sessions({
    'straddle-best-practices': {
      writes: [{ path: 'src/app/page.tsx', content: 'mutated' }],
      text: handoff('straddle-best-practices', 'complete'),
    },
  });
  const bp = await runWizard(['skill', 'straddle-best-practices', '--client', 'claude', '--mode', 'auto'], {
    cwd: bpRepo,
    cli: BUILT_CLI,
    claude: bpClaude,
    env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(bp.code, 0, bp.stdout + bp.stderr);
  assert.equal(readReceipt(bpRepo).program, 'skill:straddle-best-practices');
  assert.ok(bpClaude.calls().includes('write src/app/page.tsx deny'), bpClaude.calls().join('\n'));
  assert.equal(loadReceipt(bpRepo).kind, 'found');

  // 2. Direct launch of future bundle-only skill without steps/ in Claude Code.
  const whRepo = nextRepo();
  const whClaude = fakeClaude();
  whClaude.sessions({
    'straddle-webhooks': {
      writes: [{ path: 'src/app/page.tsx', content: 'mutated' }],
      text: handoff('straddle-webhooks', 'complete'),
    },
  });
  const wh = await runWizard(['skill', 'straddle-webhooks', '--client', 'claude', '--mode', 'auto'], {
    cwd: whRepo,
    cli: BUILT_CLI,
    claude: whClaude,
    env: { STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(wh.code, 0, wh.stdout + wh.stderr);
  assert.equal(readReceipt(whRepo).program, 'skill:straddle-webhooks');
  assert.equal(readReceipt(whRepo).state, 'completed');
  assert.ok(whClaude.calls().includes('write src/app/page.tsx deny'), whClaude.calls().join('\n'));
  const [whLaunch] = claudeLaunches(whClaude);
  assert.equal(whLaunch![whLaunch!.indexOf('--plugin-dir') + 1], bundleDir);
  assert.ok(whLaunch!.at(-1)!.startsWith('/straddle:straddle-webhooks\nStraddle Wizard program: straddle-webhooks. Start at straddle-webhooks.\n'));

  const statusAfter = await runWizard(['status', '--json'], { cwd: whRepo, cli: BUILT_CLI, claude: whClaude, env: { STRADDLE_WIZARD_BUNDLE: bundleDir } });
  assert.equal(statusAfter.code, 0, statusAfter.stdout + statusAfter.stderr);
  assert.equal(JSON.parse(statusAfter.stdout).run.program, 'skill:straddle-webhooks');

  // 3. Direct launch of future bundle skill in Cursor Auto.
  const cursorRepo = nextRepo();
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const cursorRes = await runWizard(['skill', 'straddle-webhooks', '--client', 'cursor', '--mode', 'auto'], {
    cwd: cursorRepo,
    cli: BUILT_CLI,
    env: { ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '1'],
  });
  assert.equal(cursorRes.code, 0, cursorRes.stdout + cursorRes.stderr);
  assert.ok(
    fake.calls().some((line) => line.startsWith(`cursor-agent --workspace ${cursorRepo} --plugin-dir ${bundleDir} Use the straddle-webhooks skill.`)),
    fake.calls().join('\n'),
  );

  // 4. Direct launch of future bundle skill in Codex Manual prints exact handoff prompt.
  const codexRepo = nextRepo();
  const codexRes = await runWizard(['skill', 'straddle-webhooks', '--client', 'codex', '--mode', 'manual'], {
    cwd: codexRepo,
    cli: BUILT_CLI,
    env: { ...fake.env, STRADDLE_WIZARD_BUNDLE: bundleDir },
    input: ['1', '2'],
  });
  assert.equal(codexRes.code, 0, codexRes.stdout + codexRes.stderr);
  assert.match(codexRes.stdout, /Use the straddle-webhooks skill\./);
  assert.match(codexRes.stdout, /Straddle Wizard program: straddle-webhooks\. Start at straddle-webhooks\./);
});

test('built CLI: known sensitive skills preserve plan gates and configuration checks under direct wizard skill <name>', async () => {
  // Integrate requires straddle-integration-plan.md before launching.
  const noPlanRepo = nextRepo();
  const claude = fakeClaude();
  const noPlan = await runWizard(['skill', 'straddle-integrate', '--client', 'claude', '--mode', 'auto'], {
    cwd: noPlanRepo,
    cli: BUILT_CLI,
    claude,
    env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, STRADDLE_API_KEY: 'sk_test_123', STRADDLE_ENVIRONMENT: 'sandbox' },
    input: ['1'],
  });
  assert.equal(noPlan.code, 1, noPlan.stdout + noPlan.stderr);
  assert.match(noPlan.stdout, /Integrate needs straddle-integration-plan\.md/);
  assert.deepEqual(claudeLaunches(claude), []);

  // Integrate with a plan file still blocks when STRADDLE_API_KEY is missing.
  const noKeyRepo = nextRepo();
  writeFiles(noKeyRepo, { 'straddle-integration-plan.md': '# Straddle integration plan\n' });
  const noKey = await runWizard(['skill', 'straddle-integrate', '--client', 'claude', '--mode', 'auto'], {
    cwd: noKeyRepo,
    cli: BUILT_CLI,
    claude,
    env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE },
    input: ['1'],
  });
  assert.equal(noKey.code, 1, noKey.stdout + noKey.stderr);
  assert.match(noKey.stdout, /Configuration error:/);
  assert.deepEqual(claudeLaunches(claude), []);
});

test('built CLI: validation and launch reuse the exact same resolved bundle for cached releases (online and offline)', async () => {
  const cache = tempDir('cache');
  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  const baseEnv = { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };

  // Seed cache once.
  const seed = await runWizard(['skill', 'list', '--yes'], { cwd: nextRepo(), cli: BUILT_CLI, env: baseEnv });
  assert.equal(seed.code, 0, seed.stdout + seed.stderr);
  const requestsBefore = server.requests.length;

  // Online launch of real bundle-only skill must check /releases only ONCE across validation + launch.
  const repo = nextRepo();
  const claude = fakeClaude();
  claude.sessions({ 'straddle-payment-review': { steps: ['01-scope'], text: handoff('straddle-payment-review', 'clean') } });
  const online = await runWizard(['skill', 'straddle-payment-review', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: repo,
    cli: BUILT_CLI,
    claude,
    env: baseEnv,
    input: ['1', '1'],
  });
  await server.close();

  assert.equal(online.code, 0, online.stdout + online.stderr);
  const releaseRequests = server.requests.slice(requestsBefore).filter((path) => path === '/releases');
  assert.equal(releaseRequests.length, 1, `expected 1 /releases request, got ${releaseRequests.length}`);
  const expectedPluginDir = join(cache, 'straddle-wizard', 'plugin');
  const [onlineLaunch] = claudeLaunches(claude);
  assert.equal(onlineLaunch![onlineLaunch!.indexOf('--plugin-dir') + 1], expectedPluginDir);
  assert.equal(readReceipt(repo).bundle?.path, expectedPluginDir);

  // Offline launch with cached release prints fallback notice once and launches with the cached bundle.
  const offlineRepo = nextRepo();
  const offlineClaude = fakeClaude();
  offlineClaude.sessions({ 'straddle-payment-review': { steps: ['01-scope'], text: handoff('straddle-payment-review', 'clean') } });
  const offline = await runWizard(['skill', 'straddle-payment-review', '--client', 'claude', '--mode', 'auto'], {
    cwd: offlineRepo,
    cli: BUILT_CLI,
    claude: offlineClaude,
    env: { ...baseEnv, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' },
    input: ['1', '1'],
  });
  assert.equal(offline.code, 0, offline.stdout + offline.stderr);
  const notices = offline.stdout.match(/I couldn't check for a newer Straddle plugin release/g) ?? [];
  assert.equal(notices.length, 1, `expected offline notice once, got ${notices.length}`);
  const [offlineLaunch] = claudeLaunches(offlineClaude);
  assert.equal(offlineLaunch![offlineLaunch!.indexOf('--plugin-dir') + 1], expectedPluginDir);
});
