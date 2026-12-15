import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { modelMatches, planModel, sandboxEnv, verifySandbox } from '../src/sandbox.ts';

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
