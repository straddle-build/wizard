import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { cliStore, modelMatches, planModel, sandboxEnv, verifySandbox } from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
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
  assert.equal(modelMatches('Direct', planModel('`account`')!), true);
  assert.equal(modelMatches('Embed', 'direct'), false);
  assert.equal(planModel('platform'), undefined);
  assert.equal(planModel('not decided'), undefined);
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
