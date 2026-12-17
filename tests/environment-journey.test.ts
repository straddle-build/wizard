import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { straddleConfiguration } from '../src/configuration.ts';
import {
  PRODUCTION_WARNING_COPY,
  isProductionAllowedProgram,
  isProductionAllowedSkill,
  resolveEnvironment,
  type ProgramName,
} from '../src/programs.ts';
import { nextRepo, runWizard, tempDir } from './helpers.ts';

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
