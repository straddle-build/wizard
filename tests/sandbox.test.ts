import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DASHBOARD_API_KEYS_URL } from '../src/dashboard.ts';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { planChoice } from '../src/plan-decisions.ts';
import {
  cliStore, environmentEnv, modelMatches, parseCliRuntimeContext, parseCliWorkspace, sandboxEnv, verifySandbox,
  workspaceAccess, workspaceIntegrationType, writeSandboxEnv,
} from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { connectSandbox, connectionLabel } from '../src/workspace-sandbox.ts';
import { nextRepo, tempDir } from './helpers.ts';

for (const [responses, expected] of [
  [[200], 'Embed'], [[403, 200], 'Direct'], [[403, 403], null], [[403, 401], null], [[401], null], [[302], null], [[503], null],
] as const) {
  test(`Sandbox access after ${responses.join(', ')}: ${expected ?? 'not verified'}`, async (t) => {
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      paths.push(url);
      assert.equal(options.redirect, 'error');
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-only');
      return Response.json({ data: [], detail: 'private response' }, { status: responses[paths.length - 1] });
    });
    const result = await verifySandbox('test-only', new AbortController().signal);
    assert.deepEqual(paths, ['accounts', 'customers'].slice(0, responses.length).map((path) => `https://sandbox.straddle.com/v1/${path}?page_size=1`));
    assert.equal('access' in result ? result.access : null, expected);
    assert.doesNotMatch(JSON.stringify(result), /test-only|private response/);
  });
}

test('never sends a live or multiline key and never treats malformed success as Embed', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'not a list' }));
  for (const value of ['sk_live_not_a_real_key', 'SK_LIVE_fixture', 'two\nlines', ' padded ', '']) {
    assert.ok('reason' in await verifySandbox(value, new AbortController().signal));
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok('reason' in await verifySandbox('test-only', new AbortController().signal));
});

test('Embed supports both platform models, but not Direct or an unresolved saved decision', () => {
  assert.equal(modelMatches('Direct', 'marketplace'), false);
  assert.equal(modelMatches('Direct', planChoice('integrationType', '`account`')!), true);
  assert.equal(modelMatches('Embed', 'direct'), false);
  assert.equal(planChoice('integrationType', 'platform'), undefined);
  assert.equal(planChoice('integrationType', 'not decided'), undefined);
  assert.equal(modelMatches('Embed', 'not decided'), false);
  assert.equal(modelMatches('Embed', 'SaaS'), true);
  assert.equal(modelMatches('Embed', 'marketplace'), true);
});

test('Direct fills the draft and moves straight from Products to SDK', () => {
  const draft = new IntegrationDraft({});
  draft.setAccess('Direct');
  draft.choose('products', 0);
  assert.equal(draft.active, 'sdk');
  assert.equal(draft.answers.integrationType, 'direct');
  draft.jump('integrationType');
  draft.choose('integrationType', 2);
  draft.setAccess('Direct');
  assert.equal(draft.answers.integrationType, 'marketplace');
  assert.equal(draft.active, 'sdk');
});

test('changing a detected Direct key to Embed needs one platform choice, even mid-edit', () => {
  const draft = new IntegrationDraft({
    products: 'charges', sdk: 'TypeScript', notificationPath: 'FIFO endpoint', client: 'claude', mode: 'manual',
  });
  draft.setAccess('Direct');
  assert.equal(draft.active, 'review');
  draft.jump('products');
  draft.setAccess('Embed');
  draft.back();
  assert.equal(draft.active, 'integrationType');
  assert.equal(draft.answers.integrationType, undefined);
  draft.choose('integrationType', 1);
  draft.setAccess('Embed');
  assert.equal(draft.active, 'review');
  assert.equal(draft.complete()?.integrationType, 'SaaS');
});

test('agents receive the Sandbox target without shell credentials, including Windows aliases', () => {
  const env = { PATH: '/bin', STRADDLE_API_KEY: 'private', Straddle_Api_Key: 'other', STRADDLE_BASE_URL: 'https://production.straddle.com' };
  assert.deepEqual(sandboxEnv(env), { PATH: '/bin', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_BASE_URL: 'https://sandbox.straddle.com' });
  assert.equal(env.STRADDLE_API_KEY, 'private');
});

test('the saved-login check reads the home directory the Straddle CLI resolves on each platform', () => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const signedIn = tempDir('cli-signed-in');
  const empty = tempDir('cli-empty');
  const config = join(signedIn, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: {}, input: 'sk_test_saved_fixture' }).status, 0);
  const repo = nextRepo();
  assert.equal(cliStore(repo, { HOME: empty, USERPROFILE: signedIn }, 'win32').present, true);
  assert.equal(cliStore(repo, { HOME: signedIn, USERPROFILE: empty }, 'win32').present, false);
  assert.equal(cliStore(repo, { HOME: signedIn, USERPROFILE: empty }, 'linux').present, true);
  assert.equal(cliStore(repo, { HOME: empty, USERPROFILE: signedIn }, 'linux').present, false);
});

test('verifySandbox errors link directly to Dashboard API keys with Sandbox and account selection', async t => {
  const invalid = await verifySandbox('sk_live_not_a_real_key', new AbortController().signal);
  assert.ok('reason' in invalid);
  assert.ok(invalid.reason.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(invalid.reason, /Sandbox/);
  assert.match(invalid.reason, /account/i);
  assert.doesNotMatch(invalid.reason, /Production/i);

  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'unauthorized' }, { status: 401 }));
  const rejected = await verifySandbox('test-only', new AbortController().signal);
  assert.ok('reason' in rejected);
  assert.ok(rejected.reason.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(rejected.reason, /Sandbox/);
  assert.match(rejected.reason, /account/i);
  assert.doesNotMatch(rejected.reason, /Production/i);
});

test('parseCliWorkspace allowlists non-secret fields and maps workspace types to access and integration type', () => {
  const saas = parseCliWorkspace({
    business_name: '  Acme\tPayments\nInc ',
    workspace_type: 'saas',
    organization_id: null,
    account_id: 'not valid secret value with spaces',
    platform_id: 'plat_12345',
    api_key: 'sk_test_must_not_be_copied',
  });
  assert.deepEqual(saas, {
    business_name: 'Acme Payments Inc',
    workspace_type: 'saas',
    organization_id: null,
    account_id: null,
    platform_id: 'plat_12345',
  });
  assert.equal(workspaceAccess(saas!), 'Embed');
  assert.equal(workspaceIntegrationType(saas!), 'SaaS');
  assert.equal(connectionLabel({ kind: 'saved', workspace: saas }), 'Acme Payments Inc · SaaS');
  assert.doesNotMatch(JSON.stringify(saas), /sk_test_must_not_be_copied/);

  const direct = parseCliWorkspace({ business_name: 'Direct Co', workspace_type: 'direct', account_id: 'acct_01' });
  assert.equal(workspaceAccess(direct!), 'Direct');
  assert.equal(workspaceIntegrationType(direct!), 'direct');
  assert.equal(connectionLabel({ kind: 'saved', workspace: direct }), 'Direct Co · Direct');

  const marketplace = parseCliWorkspace({ business_name: 'Market Co', workspace_type: 'marketplace', platform_id: 'plat_02' });
  assert.equal(workspaceAccess(marketplace!), 'Embed');
  assert.equal(workspaceIntegrationType(marketplace!), 'marketplace');

  assert.equal(parseCliWorkspace({ business_name: '', workspace_type: 'direct' }), undefined);
  assert.equal(parseCliWorkspace({ business_name: 'Bad', workspace_type: 'unknown' }), undefined);
  assert.equal(parseCliWorkspace(null), undefined);
});

test('environmentEnv isolates production environment without leaking shell keys', () => {
  const env = { PATH: '/bin', STRADDLE_API_KEY: 'sk_test_private', straddle_environment: 'sandbox', STRADDLE_BASE_URL: 'https://sandbox.straddle.com' };
  assert.deepEqual(environmentEnv(env, 'production'), {
    PATH: '/bin',
    STRADDLE_ENVIRONMENT: 'production',
    STRADDLE_BASE_URL: 'https://production.straddle.com',
  });
});

test('writeSandboxEnv refuses Production even when invoked directly', () => {
  const repo = nextRepo();
  const result = writeSandboxEnv(repo, '.env.local', { HOME: tempDir('prod-env') }, process.platform, 'production');
  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /Sandbox/i);
});

test('workspace changes update detected platform models without another question', () => {
  const draft = new IntegrationDraft({ products: 'charges' });
  for (const [workspace_type, expected] of [['saas', 'SaaS'], ['marketplace', 'marketplace']] as const) {
    draft.setAccess('Embed', { business_name: 'Shop', workspace_type, organization_id: null, platform_id: 'plat_fixture', account_id: null });
    assert.equal(draft.answers.integrationType, expected);
    assert.equal(draft.active, 'sdk');
  }
});

test('connectSandbox offers browser login, Dashboard API keys and a route back after sign-in fails', async () => {
  const repo = nextRepo();
  const home = tempDir('connect-menu');
  const opened: string[] = [];
  const titles: string[] = [];
  let step = 0;
  const connection = await connectSandbox(async (page) => {
    titles.push(page.title);
    if (page.kind === 'info') return { kind: 'choose', index: 0 };
    if (page.title === 'Dashboard API keys') {
      assert.equal(page.kind, 'menu');
      assert.deepEqual(page.items?.map(item => item.label), ['Enter a Sandbox key', 'Back to Sandbox menu']);
      assert.ok(page.lines?.includes(`Open ${DASHBOARD_API_KEYS_URL} in your browser.`));
      assert.match(page.lines!.join('\n'), /Select Sandbox and the matching account/);
      return { kind: 'choose', index: 1 };
    }
    if (step === 0) {
      step++;
      const labels = (page.items ?? []).map((item) => item.label);
      assert.ok(labels.includes('Sign in with Straddle (opens browser)'), labels.join(', '));
      assert.ok(labels.includes('Open Dashboard API keys'), labels.join(', '));
      assert.ok(labels.includes('Enter a Sandbox key'), labels.join(', '));
      return { kind: 'choose', index: labels.indexOf('Open Dashboard API keys') };
    }
    if (step === 1) {
      step++;
      const labels = (page.items ?? []).map((item) => item.label);
      return { kind: 'choose', index: labels.indexOf('Sign in with Straddle (opens browser)') };
    }
    const labels = (page.items ?? []).map((item) => item.label);
    return { kind: 'choose', index: labels.indexOf('Plan without credentials') };
  }, repo, { HOME: home, CI: '1' }, { setup: false, plan: true }, { openUrl: url => { opened.push(url); return false; } });

  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
  assert.equal(new URL(opened[0]!).pathname, '/api-keys');
  assert.ok(titles.includes('Dashboard API keys'), titles.join(', '));
  assert.ok(titles.some(title => title === 'Browser sign-in needs a newer Straddle CLI' || title === 'Sign-in did not complete'), titles.join(', '));
  assert.deepEqual(connection, { session: { kind: 'plan' } });
});

test('parseCliRuntimeContext allowlists fields, rejects secret-like acting accounts, and never leaks raw paths on error', () => {
  assert.deepEqual(
    parseCliRuntimeContext({
      environment: ' https://sandbox.straddle.com/ ',
      integration_type: 'SAAS',
      acting_account: 'acct_embed_42',
      api_key: 'sk_test_must_not_leak',
    }),
    {
      environment: 'https://sandbox.straddle.com',
      integrationType: 'saas',
      actingAccount: 'acct_embed_42',
    },
  );
  for (const acting_account of ['sk_test_secret_123456', 'sk_live_secret_123456', '~/.config/straddle/config.toml', '-bad-flag', 'bad/id']) {
    const invalid = parseCliRuntimeContext({ integration_type: 'saas', acting_account });
    assert.ok(invalid?.error);
    assert.ok(!JSON.stringify(invalid).includes(acting_account));
  }
  assert.deepEqual(parseCliRuntimeContext({ integration_type: 'saas', acting_account: null }), { integrationType: 'saas' });
  assert.equal(parseCliRuntimeContext(null), undefined);

  const errored = parseCliRuntimeContext({
    error: 'parsing /Users/alice/.config/straddle/platform.toml failed with sk_test_secret_leak',
  });
  assert.ok(errored?.error);
  assert.doesNotMatch(errored.error, /\/Users\/alice|platform\.toml|sk_test_secret_leak/);
});

test('cliStore rejects STRADDLE_PLATFORM_CONFIG overrides and symlinked platform.toml', () => {
  const repo = nextRepo();
  const home = tempDir('platform-boundary');
  const configDir = join(home, '.config', 'straddle');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.toml'), 'environment = "sandbox"\n');

  const overridden = cliStore(repo, {
    HOME: home,
    USERPROFILE: home,
    STRADDLE_PLATFORM_CONFIG: join(tempDir('other-platform'), 'platform.toml'),
  });
  assert.equal(overridden.present, undefined);
  assert.match(overridden.reason ?? '', /STRADDLE_PLATFORM_CONFIG/);

  const target = join(tempDir('symlink-target'), 'platform.toml');
  writeFileSync(target, 'integration_type = "saas"\n');
  symlinkSync(target, join(configDir, 'platform.toml'));
  const symlinked = cliStore(repo, { HOME: home, USERPROFILE: home });
  assert.equal(symlinked.present, undefined);
  assert.match(symlinked.reason ?? '', /symlinks/i);
});
