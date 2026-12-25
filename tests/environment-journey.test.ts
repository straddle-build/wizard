import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { straddleConfiguration } from '../src/configuration.ts';
import { resume, runTestCommand } from '../src/journey.ts';
import {
  PRODUCTION_WARNING_COPY,
  isProductionAllowedProgram,
  isProductionAllowedSkill,
  resolveEnvironment,
  type ProgramName,
} from '../src/programs.ts';
import { approvalHash } from '../src/progress.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { runQuickstart } from '../src/quickstart.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { Prompter } from '../src/ui.ts';
import { SKILLS_SOURCE, nextRepo, runWizard, tempDir, writeFiles } from './helpers.ts';

test('resolveEnvironment defaults to sandbox, prefers --env over STRADDLE_ENVIRONMENT, and rejects invalid values', () => {
  assert.deepEqual(resolveEnvironment(undefined, undefined), { ok: true, environment: 'sandbox' });
  assert.deepEqual(resolveEnvironment(undefined, 'sandbox'), { ok: true, environment: 'sandbox' });
  assert.deepEqual(resolveEnvironment(undefined, 'production'), { ok: true, environment: 'production' });
  assert.deepEqual(resolveEnvironment('sandbox', 'production'), { ok: true, environment: 'sandbox' });
  assert.deepEqual(resolveEnvironment('production', 'sandbox'), { ok: true, environment: 'production' });
  assert.deepEqual(resolveEnvironment('sandbox', 'staging'), { ok: true, environment: 'sandbox' });

  for (const [flag, envValue] of [
    ['staging', undefined],
    ['', undefined],
    ['prod', undefined],
    ['SANDBOX', undefined],
    [undefined, 'staging'],
    [undefined, ''],
    [undefined, 'Production'],
  ] as const) {
    assert.deepEqual(resolveEnvironment(flag, envValue), {
      ok: false,
      message: 'Use --env sandbox or --env production.',
    });
  }
});

test('Production skill and program allowlists fail closed on write/build and unknown targets', () => {
  for (const skill of [
    'straddle-go-live',
    'straddle-audit',
    'straddle-upgrade',
    'straddle-ask',
    'straddle-payment-review',
    'straddle-investigate',
  ]) {
    assert.equal(isProductionAllowedSkill(skill), true, `expected ${skill} allowed in Production`);
  }

  for (const skill of [
    'straddle-setup',
    'straddle-plan',
    'straddle-integrate',
    'straddle-test',
    'straddle-migrate',
    'straddle-adopt',
    'straddle-get-started',
    'straddle-quickstart',
    'straddle-audit-unknown',
    'straddle-webhooks',
    'unknown-skill',
    'constructor',
    '__proto__',
    '',
  ]) {
    assert.equal(isProductionAllowedSkill(skill), false, `expected ${skill} blocked in Production`);
  }

  for (const program of [
    'go-live',
    'audit',
    'skill:straddle-go-live',
    'skill:straddle-audit',
    'skill:straddle-upgrade',
    'skill:straddle-ask',
    'skill:straddle-payment-review',
    'skill:straddle-investigate',
  ] as const) {
    assert.equal(isProductionAllowedProgram(program), true, `expected ${program} allowed in Production`);
  }

  for (const program of [
    'integration',
    'setup',
    'plan',
    'adopt',
    'add',
    'integrate',
    'test',
    'migrate',
    'get-started',
    'skill:straddle-setup',
    'skill:straddle-integrate',
    'skill:straddle-test',
    'skill:straddle-quickstart',
    'skill:unknown',
    'toString' as ProgramName,
  ]) {
    assert.equal(isProductionAllowedProgram(program), false, `expected ${program} blocked in Production`);
  }
});

test('straddleConfiguration checks Sandbox and Production keys and hosts without conflating environments', () => {
  const prodValid = straddleConfiguration(
    { STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_ENVIRONMENT: 'production' },
    undefined,
    'production',
  );
  assert.equal(prodValid.key, 'present');
  assert.equal(prodValid.liveKey, true);
  assert.equal(prodValid.savedLogin, false);
  assert.equal(prodValid.environment, 'production (STRADDLE_ENVIRONMENT)');
  assert.deepEqual(prodValid.errors, []);

  const prodWithSandboxKey = straddleConfiguration(
    { STRADDLE_API_KEY: 'sk_test_synthetic', STRADDLE_ENVIRONMENT: 'production' },
    undefined,
    'production',
  );
  assert.ok(prodWithSandboxKey.errors.some(e => e.includes('Sandbox key')));

  const prodWithSandboxBase = straddleConfiguration(
    { STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_BASE_URL: 'https://sandbox.straddle.com' },
    undefined,
    'production',
  );
  assert.ok(prodWithSandboxBase.errors.some(e => e.includes('not the Production host')));

  const prodWithSessionOnly = straddleConfiguration(
    { STRADDLE_API_KEY: 'sk_live_synthetic' },
    undefined,
    'production',
  );
  assert.equal(prodWithSessionOnly.environment, 'production (session, read-only)');
  assert.deepEqual(prodWithSessionOnly.errors, []);

  const sandboxWithLiveKey = straddleConfiguration(
    { STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_ENVIRONMENT: 'sandbox' },
    undefined,
    'sandbox',
  );
  assert.ok(sandboxWithLiveKey.errors.some(e => e.includes('live key')));
});

test('status --env production hands off the requested destination for an existing session', async () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'audit', pid: process.pid });
  receipt.client = 'claude';
  receipt.mode = 'manual';
  saveReceipt(receipt);
  const status = await runWizard(['status', '--env', 'production', '--json'], {
    cwd: repo, env: { STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_ENVIRONMENT: 'production' },
  });
  assert.equal(status.code, 0, status.stderr);
  const prompt = JSON.parse(status.stdout).run.paste;
  assert.match(prompt, /session=existing-session; environment=production; destination=https:\/\/production\.straddle\.com; credentials=env-var/);
  assert.doesNotMatch(prompt, /environment=sandbox|selected Sandbox|sk_live_synthetic/);
});

test('CLI rejects invalid --env with exit 2 across commands and respects --env sandbox over STRADDLE_ENVIRONMENT=production', async () => {
  const repo = nextRepo();
  const home = tempDir('env-cli-home');
  const xdg = join(home, '.config');
  const baseEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, PATH: '' };

  for (const args of [
    ['status', '--env', 'staging'],
    ['status', '--env', ''],
    ['doctor', '--env', 'prod'],
    ['ask', 'What is a charge?', '--env', 'staging'],
    ['upgrade', '--json', '--env', 'staging'],
    ['plan', '--env', 'staging'],
    ['quickstart', '--env', 'staging'],
    ['skill', 'straddle-quickstart', '--env', 'staging'],
  ]) {
    const res = await runWizard(args, { cwd: repo, env: baseEnv });
    assert.equal(res.code, 2, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /Use --env sandbox or --env production\./);
  }

  const reviewJson = await runWizard(['review', '--base', 'HEAD', '--json', '--env', 'staging'], { cwd: repo, env: baseEnv });
  assert.equal(reviewJson.code, 2);
  const parsedReview = JSON.parse(reviewJson.stdout) as { exitCode?: number };
  assert.equal(parsedReview.exitCode, 2);
  assert.match(reviewJson.stdout, /Use --env sandbox or --env production\./);
  // --env production applies to one run only and never writes preferences.json.
  const prodStatus = await runWizard(['status', '--env', 'production'], {
    cwd: repo,
    env: { ...baseEnv, STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_ENVIRONMENT: 'production' },
  });
  assert.equal(prodStatus.code, 0, prodStatus.stderr);
  assert.match(prodStatus.stdout, /PRODUCTION · live account, read-only/);
  assert.doesNotMatch(prodStatus.stdout, /Use a Sandbox key/);
  assert.equal(existsSync(join(xdg, 'straddle-wizard', 'preferences.json')), false);

  // Fresh launch with no --env defaults back to sandbox.
  const freshStatus = await runWizard(['status'], { cwd: repo, env: baseEnv });
  assert.equal(freshStatus.code, 0, freshStatus.stderr);
  assert.doesNotMatch(freshStatus.stdout, /PRODUCTION/);

  // Explicit --env sandbox overrides STRADDLE_ENVIRONMENT=production.
  const overrideStatus = await runWizard(['status', '--env', 'sandbox'], {
    cwd: repo,
    env: { ...baseEnv, STRADDLE_ENVIRONMENT: 'production' },
  });
  assert.equal(overrideStatus.code, 0, overrideStatus.stderr);
  assert.doesNotMatch(overrideStatus.stdout, /PRODUCTION · live account|STRADDLE_ENVIRONMENT is production/);
});

test('unattended Sandbox journeys stop before the first prompt when credentials are missing', async () => {
  for (const args of [['integration', '--no-input'], ['test', '--yes'], ['integrate', '--ci']]) {
    const result = await runWizard(args, { cwd: nextRepo() });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /STRADDLE_API_KEY/);
    assert.match(result.stdout, /STRADDLE_ENVIRONMENT=sandbox/);
    assert.doesNotMatch(result.stdout, /Ready\?|Choose|Sign in with Straddle/);
  }
});

test('non-interactive mcp add/remove and audit --fix are blocked in Production with honest copy', async () => {
  const repo = nextRepo();
  const home = tempDir('env-block-home');
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), PATH: '' };

  for (const args of [
    ['install', '--client', 'claude', '--env', 'production', '--no-input'],
    ['update', '--env', 'production', '--no-input'],
    ['remove', '--client', 'claude', '--env', 'production', '--no-input'],
    ['mcp', 'add', '--client', 'codex', '--env', 'production', '--no-input'],
    ['mcp', 'remove', '--client', 'codex', '--env', 'production', '--yes'],
    ['audit', '--fix', '--env', 'production', '--no-input'],
  ]) {
    const res = await runWizard(args, { cwd: repo, env });
    assert.equal(res.code, 1, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
    assert.ok(res.stdout.includes(PRODUCTION_WARNING_COPY), res.stdout);
    assert.match(res.stdout, /--env sandbox/);
  }
});

function makeTerminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 200, rows: 40 });
  let raw = '';
  let consumed = 0;
  output.on('data', chunk => { raw += String(chunk); });
  const answer = async (prompt: string, value: string) => {
    while (!stripAnsi(raw.slice(consumed)).includes(prompt)) {
      await once(output, 'data', { signal: AbortSignal.timeout(4000) }).catch(() => assert.fail(`Waiting for ${prompt}: ${stripAnsi(raw.slice(consumed))}`));
    }
    consumed = raw.length;
    if (value) input.write(value);
    input.write(input.isRaw ? '\r' : '\n');
  };
  return { io: new Prompter(input, output, true), answer, text: () => stripAnsi(raw) };
}

function savedSandboxHome(): string {
  const home = realpathSync(tempDir('env-saved-home'));
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const config = join(home, '.config', 'straddle', 'config.toml');
  assert.equal(
    spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: { HOME: home }, input: 'sk_test_saved_env_fixture' }).status,
    0,
  );
  return home;
}

test('Quickstart is blocked in Production non-interactively and offers Switch to Sandbox interactively', { timeout: 30000 }, async () => {
  const parent = realpathSync(tempDir('qs-prod-parent'));
  const repo = join(parent, 'app');
  mkdirSync(repo);
  writeFiles(repo, { 'package.json': '{"name":"app"}\n' });
  const home = savedSandboxHome();
  const prodEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    STRADDLE_API_KEY: 'sk_live_prod_quickstart_secret',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    STRADDLE_WIZARD_OFFLINE: '1',
    PATH: '',
  };

  for (const [args, extraEnv] of [
    [['quickstart', '--env', 'production', '--no-input'], {}],
    [['skill', 'straddle-quickstart', '--env', 'production', '--no-input'], {}],
    [['quickstart', '--yes'], { STRADDLE_ENVIRONMENT: 'production' }],
  ] as const) {
    const res = await runWizard(args, { cwd: repo, env: { ...prodEnv, ...extraEnv } });
    assert.equal(res.code, 1, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /Quickstart is blocked in Production/);
    assert.match(res.stdout, /zero Straddle requests/);
    assert.doesNotMatch(res.stdout, /What do you want to build\?|Try a Quickstart example/);
    assert.deepEqual(readdirSync(parent), ['app']);
  }

  const noCredsHome = realpathSync(tempDir('qs-nocreds-home'));
  const unattended = await runWizard(['quickstart', '--no-input'], {
    cwd: repo,
    env: { HOME: noCredsHome, USERPROFILE: noCredsHome, XDG_CONFIG_HOME: join(noCredsHome, '.config'), STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, PATH: '' },
  });
  assert.equal(unattended.code, 1, unattended.stdout + unattended.stderr);
  assert.match(unattended.stdout, /Quickstart needs Sandbox credentials first/);
  assert.match(unattended.stdout, /STRADDLE_API_KEY/);
  assert.match(unattended.stdout, /STRADDLE_ENVIRONMENT=sandbox/);
  assert.deepEqual(readdirSync(parent), ['app']);

  {
    const term = makeTerminal();
    const done = runQuickstart({
      repo,
      env: { ...prodEnv, STRADDLE_ENVIRONMENT: 'production' },
      io: term.io,
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'manual',
      exclude: [],
      environment: 'production',
      offerLog: false,
    });
    await term.answer('Choose [1]:', '2');
    assert.equal(await done, 130, term.text());
    assert.match(term.text(), /Quickstart is blocked in Production/);
    assert.match(term.text(), /Switch to Sandbox and continue/);
    assert.doesNotMatch(term.text(), /What do you want to build\?/);
    assert.deepEqual(readdirSync(parent), ['app']);
  }

  {
    const term = makeTerminal();
    const done = runQuickstart({
      repo,
      env: { ...prodEnv, STRADDLE_ENVIRONMENT: 'production' },
      io: term.io,
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'manual',
      exclude: [],
      environment: 'production',
      offerLog: false,
    });
    await term.answer('Choose [1]:', '1');
    await term.answer('What do you want to build?', 'a tutoring marketplace');
    await term.answer('Who receives the money', '');
    await term.answer('Where should Quickstart write', '');
    await term.answer('Start Quickstart?', '3');
    assert.equal(await done, 130, term.text());
    assert.match(term.text(), /Using your saved Straddle CLI login for Sandbox/);
    assert.match(term.text(), /Start Quickstart\?/);
    assert.ok(!term.text().includes('sk_live_prod_quickstart_secret'));
    assert.deepEqual(readdirSync(parent), ['app']);
  }
});

test('straddle-wizard test gates Production before the outcome experiment menu and runs experiments in Sandbox after switching', { timeout: 30000 }, async () => {
  const draft = `# Straddle integration plan

## Status

- Plan state: Draft
- Approval: none

## Verification

| Scenario | Create with | Must observe through the notification path | Proves |
| --- | --- | --- | --- |
| Happy path | customer \`verified\`, paykey \`active\`, charge \`paid\` | \`paid\` | Fulfillment |
`;
  const hash = approvalHash(draft);
  const approvedPlan = draft
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${hash}`);
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': approvedPlan });
  const home = savedSandboxHome();
  const liveKey = 'sk_live_prod_test_secret';
  const bin = tempDir('test-prod-claude');
  const sessionLog = join(bin, 'session.json');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.1.283 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (a[0] === 'plugin' || a[0] === 'mcp') { console.log('[]'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(sessionLog)}, JSON.stringify({
  args: a,
  apiKey: process.env.STRADDLE_API_KEY ?? null,
  environment: process.env.STRADDLE_ENVIRONMENT ?? null,
  baseUrl: process.env.STRADDLE_BASE_URL ?? null,
  gitDir: process.env.GIT_DIR ?? null,
}));
`, { mode: 0o755 });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    STRADDLE_API_KEY: liveKey,
    STRADDLE_ENVIRONMENT: 'production',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    STRADDLE_WIZARD_OFFLINE: '1',
    GIT_DIR: join(repo, '.git'),
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };

  const nonInteractive = await runWizard(['test', '--env', 'production', '--no-input'], { cwd: repo, env });
  assert.equal(nonInteractive.code, 1, nonInteractive.stdout + nonInteractive.stderr);
  assert.match(nonInteractive.stdout, /Test is blocked in Production/);
  assert.doesNotMatch(nonInteractive.stdout, /Required checks from|Try a payment outcome/);

  {
    const term = makeTerminal();
    const done = runTestCommand({
      repo,
      env,
      io: term.io,
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      environment: 'production',
      offerLog: false,
    });
    await term.answer('Choose [1]:', '2');
    assert.equal(await done, 130, term.text());
    assert.match(term.text(), /Test is blocked in Production/);
    assert.match(term.text(), /Switch to Sandbox and continue/);
    assert.doesNotMatch(term.text(), /Required checks from|Try a payment outcome/);
    assert.equal(existsSync(sessionLog), false);
  }

  {
    const term = makeTerminal();
    const done = runTestCommand({
      repo,
      env,
      io: term.io,
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      environment: 'production',
      offerLog: false,
    });
    await term.answer('Choose [1]:', '1');
    await term.answer('Choose [1]:', '2');
    await term.answer('Choose [1]:', '1');
    await term.answer('Choose [1]:', '1');
    assert.equal(await done, 0, term.text());
    assert.equal(existsSync(sessionLog), true);
    const launched = JSON.parse(readFileSync(sessionLog, 'utf8')) as {
      args: string[];
      apiKey: string | null;
      environment: string | null;
      baseUrl: string | null;
      gitDir: string | null;
    };
    assert.equal(launched.apiKey, null);
    assert.equal(launched.environment, 'sandbox');
    assert.equal(launched.baseUrl, 'https://sandbox.straddle.com');
    assert.equal(launched.gitDir, null);
    assert.ok(!launched.args.includes('--settings'));
    const cli = bundledCli();
    assert.equal(cli.kind, 'bundled');
    if (spawnSync(cli.path, ['mcp', '--help'], { env }).status === 0) {
      assert.ok(launched.args.includes('--mcp-config'));
    }
    assert.ok(!term.text().includes(liveKey));
    assert.ok(!term.text().includes('sk_test_saved_env_fixture'));
    assert.match(term.text(), /Verified: straddle-test-evidence\.md and your saved Wizard receipt are unchanged\./);
  }
});

test('Production resume allows Go Live when only Go Live is pending, but blocks when a payment-updates revision re-opens Plan', async () => {
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | collect payments |',
    '| 2 | Integration type | direct | developer | own business |',
    '| 3 | SDK | TypeScript | developer | app stack |',
    '| 4 | Notification path | webhook endpoint | developer | default |',
    '',
  ].join('\n');
  const hash = approvalHash(draftPlan);
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${hash}`);
  const makeGoLivePendingRepo = () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'straddle-setup.md': '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n',
      'straddle-integration-plan.md': approvedPlan,
      'straddle-integration-report.md': `# Straddle integration report\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${hash}\n`,
      'straddle-test-evidence.md': [
        '# Straddle test evidence',
        '',
        'Status: complete',
        'Plan: straddle-integration-plan.md',
        `Plan hash: ${hash}`,
        'Latest run: r1',
        '',
        '## Run r1, 2026-12-17',
        '',
        '- Status: passed',
        '',
      ].join('\n'),
    });
    const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
    receipt.client = 'claude';
    receipt.mode = 'manual';
    receipt.context.providers = [];
    receipt.context.choices = {
      products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
    };
    receipt.context.notificationSource = 'default';
    saveReceipt(receipt);
    return repo;
  };

  const baseEnv = { HOME: tempDir('prod-rev-home'), STRADDLE_WIZARD_OFFLINE: '1' };
  const goLiveRepo = makeGoLivePendingRepo();
  {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    input.end('1\n2\n');
    const code = await resume({
      repo: goLiveRepo,
      env: baseEnv,
      io: new Prompter(input, output, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'manual',
      exclude: [],
      environment: 'production',
      offerLog: false,
    });
    assert.equal(code, 0, out);
    assert.ok(out.includes(PRODUCTION_WARNING_COPY), out);
    assert.match(out, /Start at straddle-go-live\./);
  }

  const revisedRepo = makeGoLivePendingRepo();
  {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    input.end('3\n2\n1\n');
    const code = await resume({
      repo: revisedRepo,
      env: baseEnv,
      io: new Prompter(input, output, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'manual',
      exclude: [],
      environment: 'production',
      noInput: true,
      offerLog: false,
    });
    assert.equal(code, 1, out);
    assert.match(out, /Resume \(Plan → Integrate → Test → Go Live\) is blocked in Production/);
    assert.doesNotMatch(out, /Start at straddle-plan\./);
  }
});
