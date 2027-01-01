import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { executeInvestigation, prepareInvestigation, readPlatformScope, recoveryCommand, runInvestigation, runInvestigationCommand } from '../src/investigate.ts';
import type { Action, View } from '../src/workspace-screen.ts';
import { ROOT, tempDir, writeFiles } from './helpers.ts';
import { fullTerminal, tuiTestOptions } from './tui-frame.ts';

const request = { api_request_id: 'req_sandbox', api_request_timestamp: '2026-09-02T12:30:00Z' };
const charge = {
  id: 'chg_abc', status: 'failed', amount: 1234, currency: 'USD', payment_date: '2026-09-01',
  created_at: '2026-08-31T12:30:00Z', external_id: 'order-7', paykey: 'pk1.secret.bank.account',
  status_details: { code: 'R01', reason: 'insufficient_funds', source: 'bank', message: 'Not enough funds', changed_at: '2026-09-02T10:00:00Z' },
  customer: { name: 'Do not display' }, routing_number: '123456789',
};
function live(data: unknown, meta = {}) {
  return JSON.stringify({
    meta: { source: 'live' }, results: {
      data, meta: { ...request, ...meta }, response_type: Array.isArray(data) ? 'array' : 'object',
    }
  });
}

function fixture(t: TestContext, platform = "integration_type = 'account'\n") {
  const home = tempDir('investigation');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const log = join(home, 'calls.jsonl');
  const path = join(home, 'straddle.cjs');
  if (platform) writeFiles(home, { '.config/straddle/platform.toml': platform });
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '', STRADDLE_API_KEY: 'sk_test_synthetic' };
  const respond = (stdout: string, stderr = '', code = 0) => {
    writeFileSync(path, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2),
  environment: process.env.STRADDLE_ENVIRONMENT, base: process.env.STRADDLE_BASE_URL }) + '\\n');
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${code};
`, { mode: 0o755 });
  };
  respond(live(charge));
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const screens: View[] = [];
  const options = {
    env, cli: { kind: 'bundled' as const, path }, positionals: ['charge', 'chg_abc'],
    async show(view: View): Promise<Action> {
      assert.equal(existsSync(log), false, 'no command before approval');
      screens.push(view);
      return { kind: 'choose', index: 1 };
    },
  };
  return { home, log, env, respond, calls, screens, options };
}

test('a direct charge preview runs only the displayed masked command and prints the evidence in the terminal', async t => {
  const f = fixture(t);
  const result = await runInvestigation(f.options);
  const preview = f.screens[0]!.lines!.join('\n');
  assert.equal(f.screens[0]!.lines![0], 'Environment: Sandbox (STRADDLE_ENVIRONMENT=sandbox)');
  assert.match(preview, /may repeat this read up to 3 times after HTTP 429 or 5xx/);
  assert.match(preview, /Direct account \(no Straddle-Account-Id header\)/);
  assert.match(preview, /straddle charges get chg_abc --data-source live --json --no-cache --no-input/);
  assert.match(preview, /Terminal only.*no LLM context.*no local sync/);
  assert.match(preview, /masked paykey.*status_details/);
  assert.deepEqual(f.calls(), [{
    args: ['charges', 'get', 'chg_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input'],
    environment: 'sandbox', base: 'https://sandbox.straddle.com',
  }]);
  const output = result.lines.join('\n');
  assert.equal(result.code, 0, output);
  for (const fact of ['Sandbox', 'Direct', 'live', 'masked read', 'no local sync', 'chg_abc', 'failed', '1234', 'USD',
    '2026-09-01', '2026-08-31T12:30:00Z', 'order-7', 'R01', 'insufficient_funds', 'bank', 'Not enough funds',
    '2026-09-02T10:00:00Z', 'req_sandbox', '2026-09-02T12:30:00Z']) assert.ok(output.includes(fact), output);
  assert.equal(result.dashboardUrl, 'https://dashboard.straddle.com/payments');
  assert.ok(output.includes('Dashboard: https://dashboard.straddle.com/payments · Select Sandbox and the matching account in the Dashboard. Filter or open the payment from the Payments list.'), output);
  assert.doesNotMatch(preview + output, /sk_test_|secret|Do not display|123456789|--account|retried|Production/i);
});

test('SaaS and marketplace payouts use the explicit tenant, never the other sticky account', async t => {
  for (const [type, account, sticky] of [['saas', 'tenantA', 'tenantB'], ['marketplace', 'tenantA', 'tenantB'], ['marketplace', 'tenantB', 'tenantA']]) {
    const f = fixture(t, `integration_type = "${type}" # CLI scope\ncurrent_account = '${sticky}'`);
    f.respond(live({ ...charge, id: 'payout_abc', status: 'paid', paykey: '********6543' }));
    const result = await runInvestigation({ ...f.options, positionals: ['payout', 'payout_abc'], values: { account } });
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.deepEqual(f.calls().map(c => c.args), [
      ['payouts', 'get', 'payout_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--account', account],
    ]);
    for (const lines of [f.screens[0]!.lines!, result.lines]) {
      const text = lines.join('\n');
      assert.match(text, new RegExp(`${type}.*account ${account}`, 'i'));
      assert.ok(!text.includes(sticky));
    }
    assert.match(result.lines.join('\n'), /payout_abc.*paid/s);
    assert.match(result.lines.join('\n'), /\*+6543/);
    assert.equal(result.dashboardUrl, 'https://dashboard.straddle.com/payments');
    assert.ok(result.lines.join('\n').includes(`Dashboard: https://dashboard.straddle.com/payments · Select Sandbox and account ${account} in the Dashboard. Filter or open the payment from the Payments list.`));
  }
});

test('payments previews and runs one bounded page, keeping the stderr notice out of stdout JSON', async t => {
  const f = fixture(t, "integration_type = 'marketplace'");
  f.respond(live([{ ...charge, payment_type: 'charge' }], { page_number: 1, page_size: 25, total_pages: 3, total_items: 56 }),
    '{"event":"truncated","hint":"pass --all to fetch every page"}\n');
  const result = await runInvestigation({
    ...f.options, positionals: ['payments'], values: {
      'external-id': 'order 7', 'customer-id': 'cust_xyz', 'payment-status': 'failed', 'payment-type': 'charge', limit: '25', account: 'tenantA',
    }
  });
  const output = result.lines.join('\n');
  assert.equal(result.code, 0, output);
  assert.deepEqual(f.calls().map(c => c.args), [[
    'payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '25', '--sort-by', 'created_at', '--sort-order', 'desc',
    '--external-id', 'order 7', '--customer-id', 'cust_xyz', '--payment-status', 'failed', '--payment-type', 'charge', '--account', 'tenantA',
  ]]);
  const preview = f.screens[0]!.lines!.join('\n');
  assert.match(preview, /--page-size 25 --sort-by created_at --sort-order desc --external-id 'order 7'/);
  for (const value of ['order 7', 'cust_xyz', 'failed', 'charge', 'tenantA']) {
    assert.ok(preview.includes(value), preview);
    assert.ok(output.includes(value), output);
  }
  assert.match(output, /Showing 1 of 56 matching payments, newest first \(page 1 of 3, capped at 25\)/);
  assert.match(output, /partial page/i);
  assert.match(output, /chg_abc.*R01/s);
  assert.doesNotMatch(output, /--all|secret/);
  assert.equal(result.dashboardUrl, 'https://dashboard.straddle.com/payments');
  assert.ok(output.includes('Dashboard: https://dashboard.straddle.com/payments · Select Sandbox and account tenantA in the Dashboard. Filter or open the payment from the Payments list.'), output);
});

test('truncation in either stream warns independently, missing totals stay unknown, and a complete empty result is clear', async t => {
  for (const [meta, stderr, expected] of [
    [{ total_pages: 2, total_items: 0 }, '', /partial page/i],
    [{ total_pages: 1, total_items: 3 }, '', /partial page/i],
    [{ total_pages: 1, total_items: 0 }, '{"event":"truncated"}', /partial page/i],
    [{}, '', /unknown|cannot confirm/i],
    [{ total_pages: 0, total_items: 0 }, '', /no matching payments/i],
  ] as const) {
    const f = fixture(t);
    f.respond(live([], { ...meta, page_number: 1, page_size: 10 }), stderr);
    const result = await runInvestigation({ ...f.options, positionals: ['payments'] });
    const output = result.lines.join('\n');
    assert.equal(result.code, 0, output);
    assert.match(output, expected);
    assert.deepEqual(f.calls()[0].args, ['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '10', '--sort-by', 'created_at', '--sort-order', 'desc']);
    if (!Object.hasOwn(meta, 'total_items')) assert.doesNotMatch(output, /of 0 matching/);
    if (!stderr && meta.total_pages === 0) assert.doesNotMatch(output, /partial page/i);
  }
});

test('Cancel is the initial option in both environments. Declining or backing out makes no CLI call', async t => {
  for (const [env, key, label] of [['sandbox', 'sk_test_synthetic', 'Sandbox'], ['production', 'sk_live_synthetic', 'Production']] as const) {
    for (const action of [{ kind: 'choose', index: 0 }, { kind: 'back' }] as const) {
      const f = fixture(t);
      f.env.STRADDLE_API_KEY = key;
      const result = await runInvestigation({
        ...f.options, values: { env }, async show(view) {
          assert.equal(view.index, 0);
          assert.deepEqual(view.items?.map(item => item.label), ['Cancel', `Read once in ${label}`]);
          return action;
        }
      });
      assert.deepEqual(result, { code: 0, lines: [] });
      assert.equal(existsSync(f.log), false);
    }
  }
});

test('without a terminal, even a valid lookup cannot run or prompt for approval', async t => {
  for (const [positionals, command] of [[['charge', 'chg_abc'], 'straddle charges get'], [['payout', 'pay_abc'], 'straddle payouts get'], [['payments'], 'straddle payments']] as const) {
    for (const [env, origin] of [['sandbox', 'https://sandbox.straddle.com'], ['production', 'https://production.straddle.com']] as const) {
      const f = fixture(t);
      const result = await runInvestigation({ ...f.options, show: undefined, positionals: [...positionals], values: { env } });
      const output = result.lines.join('\n');
      assert.equal(result.code, 2);
      assert.match(output, /interactive approval/i);
      assert.ok(output.includes(`STRADDLE_ENVIRONMENT=${env} STRADDLE_BASE_URL=${origin} ${command}`));
      assert.ok(output.includes('https://dashboard.straddle.com/payments'));
      assert.doesNotMatch(output, /dashboard\.straddle\.com\/(?:charges|payouts)\//);
      if (env === 'sandbox') assert.doesNotMatch(output, /Production/i);
      assert.equal(existsSync(f.log), false);
    }
  }
  for (const [kind, id, env, label] of [
    ['charge', '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a11', 'sandbox', 'Sandbox'],
    ['payout', '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a22', 'production', 'Production'],
  ] as const) {
    const f = fixture(t);
    const result = await runInvestigation({ ...f.options, show: undefined, positionals: [kind, id], values: { env, account: 'tenantA' } });
    const output = result.lines.join('\n');
    assert.equal(result.code, 2);
    assert.ok(output.includes(`https://dashboard.straddle.com/${kind}s/${id} · Select ${label} and account tenantA in the Dashboard.`), output);
    assert.doesNotMatch(output, env === 'sandbox' ? /Production/i : /Sandbox/i);
    assert.equal(existsSync(f.log), false);
  }
});

test('the picker asks for the environment first, then the integration and an explicit embedded account', async t => {
  for (const [index, environment, key, shell] of [[0, 'sandbox', 'sk_test_synthetic', 'production'], [1, 'production', 'sk_live_synthetic', 'sandbox']] as const) {
    const f = fixture(t, '');
    Object.assign(f.env, { STRADDLE_API_KEY: key, STRADDLE_ENVIRONMENT: shell });
    const answers: Action[] = [
      { kind: 'choose', index }, { kind: 'choose', index: 2 }, { kind: 'choose', index: 1 }, { kind: 'input', value: 'tenantA' }, { kind: 'choose', index: 1 },
    ];
    f.respond(live([], { page_number: 1, total_items: 0, total_pages: 0 }));
    const result = await runInvestigation({
      ...f.options, positionals: [], async show(view) {
        f.screens.push(view);
        return answers.shift()!;
      }
    });
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.deepEqual(f.screens[0]!.items?.map(item => item.label), ['Sandbox', 'Production']);
    assert.equal(f.screens[0]!.index, 0);
    assert.deepEqual(f.screens[1]!.items?.map(item => item.label), ['Charge by ID', 'Payout by ID', 'Search recent payments']);
    assert.match(f.screens[2]!.items!.map(item => item.label).join(' '), /Direct.*SaaS.*Marketplace/);
    assert.match(f.screens[3]!.title, /account/i);
    assert.match(f.screens[4]!.lines!.join('\n'), /SaaS.*tenantA/);
    assert.equal(f.calls()[0].environment, environment);
    assert.deepEqual(f.calls()[0].args.slice(-2), ['--account', 'tenantA']);
  }
});

test('backing out of the environment question reads nothing', async t => {
  const f = fixture(t);
  const result = await runInvestigation({ ...f.options, positionals: [], show: async () => ({ kind: 'back' }) });
  assert.deepEqual(result, { code: 0, lines: [] });
  assert.equal(existsSync(f.log), false);
});

test('empty or conflicting account scope never uses the sticky tenant or falls back to platform-wide reads', async t => {
  for (const [context, values] of [
    ["integration_type = 'account'", { account: 'tenantA' }],
    ["integration_type = 'account'", { 'integration-type': 'saas', account: 'tenantA' }],
    ["integration_type = 'saas'", { 'integration-type': 'direct' }],
    ["current_account = 'tenantB'", { 'integration-type': 'direct' }],
    ["integration_type = 'direct'\ncurrent_account = 'tenantB'", {}],
    ["integration_type = 'saas'\ncurrent_account = 'tenantB'", {}],
    ["integration_type = 'marketplace'\ncurrent_account = 'tenantB'", {}],
    ["integration_type = 'broken", {}],
  ] as const) {
    const f = fixture(t, context);
    const result = await runInvestigation({
      ...f.options, values, async show(view) {
        assert.equal(view.kind, 'input');
        return { kind: 'input', value: '' };
      }
    });
    assert.equal(result.code, 2);
    assert.match(result.lines.join('\n'), /account|integration|platform\.toml/i);
    assert.equal(existsSync(f.log), false);
  }
});

test('login workspace metadata cannot replace the top-level integration or approved account', async t => {
  const f = fixture(t, `integration_type = 'marketplace'
current_account = 'tenantB'

[workspace]
business_name = "A merchant"
workspace_type = 'marketplace'
account_id = 'workspace_account'
`);
  assert.deepEqual(readPlatformScope(f.env), { integrationType: 'marketplace', currentAccount: 'tenantB' });
  const result = await runInvestigation({ ...f.options, values: { account: 'tenantA' } });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.deepEqual(f.calls()[0].args.slice(-2), ['--account', 'tenantA']);
});

test('platform overrides take precedence and a sticky account change cannot replace the approved account', async t => {
  for (const override of [false, true]) {
    const f = fixture(t);
    f.env.STRADDLE_CONFIG = join(f.home, 'cli', 'config.toml');
    writeFiles(f.home, { 'cli/platform.toml': "integration_type = 'saas'", 'other.toml': "integration_type = 'marketplace'" });
    if (override) f.env.STRADDLE_PLATFORM_CONFIG = join(f.home, 'other.toml');
    const result = await runInvestigation({
      ...f.options, values: { account: 'tenantA' }, async show(view) {
        assert.match(view.lines!.join('\n'), override ? /Marketplace.*tenantA/ : /SaaS.*tenantA/);
        const file = f.env.STRADDLE_PLATFORM_CONFIG ?? join(f.home, 'cli', 'platform.toml');
        writeFileSync(file, "\ncurrent_account = 'tenantB'", { flag: 'a' });
        return { kind: 'choose', index: 1 };
      }
    });
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.deepEqual(f.calls()[0].args.slice(-2), ['--account', 'tenantA']);
  }
});

test('keys and hosts for the other environment, malformed keys, and unknown environments fail before the approval prompt', async t => {
  const liveKey = { STRADDLE_API_KEY: 'sk_live_synthetic' };
  for (const [values, extra, expected] of [
    [{}, { STRADDLE_API_KEY: 'SK_LIVE_do_not_print' }, /Sandbox key/],
    [{}, { STRADDLE_API_KEY: 'key\nwith-space' }, /Sandbox key/],
    [{}, { STRADDLE_BASE_URL: 'https://production.straddle.com' }, /Sandbox host/],
    [{}, { STRADDLE_BASE_URL: 'https://sandbox.straddle.com.evil.invalid' }, /Sandbox host/],
    [{}, { STRADDLE_BASE_URL: 'http://127.0.0.1.evil.invalid' }, /Sandbox host/],
    [{}, { STRADDLE_BASE_URL: 'http://localhost:99@other.invalid' }, /Sandbox host/],
    [{}, { STRADDLE_ENVIRONMENT: 'staging' }, /STRADDLE_ENVIRONMENT must be sandbox or production/],
    [{}, { STRADDLE_ENVIRONMENT: '' }, /STRADDLE_ENVIRONMENT must be sandbox or production/],
    [{ env: 'prod' }, {}, /--env sandbox or --env production/],
    [{}, { STRADDLE_ENVIRONMENT: 'production' }, /Production key/],
    [{ env: 'production' }, {}, /Production key/],
    [{ env: 'production' }, { STRADDLE_API_KEY: 'sk_live_do not_print' }, /Production key/],
    [{ env: 'production' }, { ...liveKey, STRADDLE_BASE_URL: 'https://sandbox.straddle.com' }, /Production host/],
    [{ env: 'production' }, { ...liveKey, STRADDLE_BASE_URL: 'https://production.straddle.com.evil.invalid' }, /Production host/],
  ] as const) {
    const f = fixture(t);
    Object.assign(f.env, extra);
    const result = await runInvestigation({ ...f.options, values });
    assert.equal(result.code, 2, JSON.stringify({ values, extra }));
    assert.match(result.lines.join('\n'), expected);
    assert.doesNotMatch(result.lines.join('\n'), /do_not_print|evil|with-space|not_print/);
    assert.deepEqual(f.screens, []);
    assert.equal(existsSync(f.log), false);
  }
});

test('--env chooses the environment before the shell does, and each preview names the one the child is pinned to', async t => {
  const facts = {
    sandbox: {
      key: 'sk_test_synthetic', origin: 'https://sandbox.straddle.com', label: 'Sandbox',
      preview: 'Environment: Sandbox (STRADDLE_ENVIRONMENT=sandbox)',
    },
    production: {
      key: 'sk_live_synthetic', origin: 'https://production.straddle.com', label: 'Production',
      preview: 'Environment: PRODUCTION (STRADDLE_ENVIRONMENT=production — live account, read-only)',
    },
  };
  for (const [values, shell, environment] of [
    [{ env: 'production' }, { STRADDLE_ENVIRONMENT: 'sandbox' }, 'production'],
    [{}, { STRADDLE_ENVIRONMENT: 'production', STRADDLE_BASE_URL: 'https://production.straddle.com/' }, 'production'],
    [{ env: 'sandbox' }, { STRADDLE_ENVIRONMENT: 'production' }, 'sandbox'],
    [{}, {}, 'sandbox'],
  ] as const) {
    const { key, origin, label, preview } = facts[environment];
    const f = fixture(t);
    Object.assign(f.env, shell, { STRADDLE_API_KEY: key });
    const result = await runInvestigation({ ...f.options, values });
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.equal(f.screens.length, 1);
    const [review] = f.screens;
    assert.equal(review!.title, `Preview ${label} payment read`);
    assert.equal(review!.lines![0], preview);
    assert.equal(review!.index, 0);
    assert.deepEqual(review!.items?.map(item => item.label), ['Cancel', `Read once in ${label}`]);
    assert.deepEqual(f.calls(), [{
      args: ['charges', 'get', 'chg_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input'], environment, base: origin,
    }]);
    assert.match(result.lines[0]!, new RegExp(`^${label} · Direct account`));
    assert.doesNotMatch(review!.lines!.join('\n') + result.lines.join('\n'), environment === 'production' ? /Sandbox|sk_live_/ : /Production|sk_test_/i);
  }
});

test('Production keeps the account scoping: platforms read only the explicit --account and Direct forbids it', async t => {
  const sticky = "integration_type = 'marketplace'\ncurrent_account = 'tenantB'";
  const platform = fixture(t, sticky);
  platform.env.STRADDLE_API_KEY = 'sk_live_synthetic';
  platform.respond(live({ ...charge, id: 'payout_abc', status: 'paid' }));
  const scoped = await runInvestigation({ ...platform.options, positionals: ['payout', 'payout_abc'], values: { env: 'production', account: 'tenantA' } });
  assert.equal(scoped.code, 0, scoped.lines.join('\n'));
  assert.deepEqual(platform.calls(), [{
    args: ['payouts', 'get', 'payout_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--account', 'tenantA'],
    environment: 'production', base: 'https://production.straddle.com',
  }]);
  for (const lines of [platform.screens[0]!.lines!, scoped.lines]) {
    assert.match(lines.join('\n'), /Production[\s\S]*Marketplace.*account tenantA/i);
    assert.ok(!lines.join('\n').includes('tenantB'));
  }
  assert.equal(scoped.dashboardUrl, 'https://dashboard.straddle.com/payments');
  assert.ok(scoped.lines.join('\n').includes('Dashboard: https://dashboard.straddle.com/payments · Select Production and account tenantA in the Dashboard. Filter or open the payment from the Payments list.'));
  for (const [context, values] of [[sticky, {}], ["integration_type = 'account'", { account: 'tenantA' }]] as const) {
    const f = fixture(t, context);
    f.env.STRADDLE_API_KEY = 'sk_live_synthetic';
    const result = await runInvestigation({
      ...f.options, values: { env: 'production', ...values }, async show(view) {
        assert.equal(view.kind, 'input');
        return { kind: 'input', value: '' };
      }
    });
    assert.equal(result.code, 2);
    assert.match(result.lines.join('\n'), /account/i);
    assert.equal(existsSync(f.log), false);
  }
});

test('explicit loopback targets stay pinned to the same target and the chosen environment', async t => {
  for (const [env, key] of [['sandbox', 'sk_test_synthetic'], ['production', 'sk_live_synthetic']] as const) {
    for (const base of ['http://127.0.0.1:7777', 'http://localhost:9000', 'http://[::1]:8080']) {
      const f = fixture(t);
      Object.assign(f.env, { STRADDLE_API_KEY: key, STRADDLE_BASE_URL: base });
      const result = await runInvestigation({ ...f.options, values: { env } });
      assert.equal(result.code, 0, result.lines.join('\n'));
      assert.ok(f.screens[0]!.lines!.join('\n').includes(`Loopback target: ${base}`));
      assert.equal(f.calls()[0].base, base);
      assert.equal(f.calls()[0].environment, env);
    }
  }
});

test('invalid IDs, filter values, and page limits fail before the preview or any subprocess', async t => {
  const f = fixture(t);
  for (const [positionals, values] of [
    [['charge', '--evil'], {}], [['payout', 'x/unmask'], {}], [['charge', ''], {}], [['payout'], {}], [['payments', 'extra'], {}],
    [['charge', 'chg_abc'], { limit: '1' }], [['charge', 'chg_abc'], { 'integration-type': 'unknown' }],
    [['payments'], { account: '--evil' }], [['payments'], { account: 'a b' }], [['payments'], { account: '' }],
    [['payments'], { 'external-id': 'ord\ner' }], [['payments'], { 'external-id': '' }], [['payments'], { 'customer-id': '--all' }],
    [['payments'], { 'external-id': 'sk_test_abc' }], [['payments'], { 'external-id': '--all' }], [['charge', 'chg_abc'], { env: 'staging' }],
    [['payments'], { 'payment-type': 'refund' }], [['payments'], { 'payment-status': 'unknown' }],
    ...['0', '26', '-1', 'abc', '1.5', '', '1e1'].map(limit => [['payments'], { limit }] as const),
  ] as const) {
    const result = await runInvestigation({ ...f.options, positionals: [...positionals], values });
    assert.equal(result.code, 2, JSON.stringify({ positionals, values }));
  }
  assert.deepEqual(f.screens, []);
  assert.equal(existsSync(f.log), false);
});

test('a missing bundle and CLI failures explain recovery without exposing raw diagnostics or retrying', async t => {
  const missing = fixture(t);
  const fix = 'delete /cache/_npx/abc (npx\'s cached install of the Wizard) and run it with npx again with `--include=optional`';
  const unavailable = await runInvestigation({ ...missing.options, cli: { kind: 'missing', reason: 'raw private diagnostic', fix } });
  assert.deepEqual(unavailable, { code: 1, lines: [`The bundled Straddle CLI is missing. To fix it, ${fix}.`] });
  assert.equal(existsSync(missing.log), false);
  for (const [stdout, stderr, code, expected] of [
    ['', 'Credentials not found', 4, /Pipe your Sandbox key to `straddle auth set-token --stdin`[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys[\s\S]*Select Sandbox/],
    ['', 'not authenticated', 4, /auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys/],
    ['', 'Error: GET /v1/charges/404 returned HTTP 401: {"detail":"403 or 404"}\nhint: check your token.', 4, /Sandbox returned 401.*credentials.*STRADDLE_BASE_URL=https:\/\/sandbox\.straddle\.com STRADDLE_ENVIRONMENT=sandbox straddle doctor --verify-auth[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys/],
    ['', 'Error: GET /v1/charges/401 returned HTTP 403: {"detail":"404"}\nhint: export STRADDLE_API_KEY=<your-key>', 4, /Sandbox returned 403.*permissions[\s\S]*doctor --verify-auth[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys/],
    ['', 'Error: GET /v1/charges/401 returned HTTP 404: {"detail":"403"}\nhint: resource not found.', 3, /Sandbox returned 404.*ID[\s\S]*straddle payments --data-source live[\s\S]*https:\/\/dashboard\.straddle\.com\/payments/],
    ['', 'Error: GET /v1/charges/chg_abc returned HTTP 429: {}', 7, /Sandbox returned 429/],
    ['', 'context deadline exceeded', 1, /timed out/i],
    ['', 'dial tcp: connection refused', 1, /reach|network/i],
    ['', 'other failure', 1, /doctor --verify-auth/],
    ['not JSON', '', 0, /invalid|unexpected/i],
    ['{"meta":{"source":"local"},"results":{"data":{"id":"cached"}}}', '', 0, /live/i],
    [live([]), '', 0, /unexpected|invalid/i],
  ] as const) {
    const f = fixture(t);
    delete f.env.STRADDLE_API_KEY;
    f.respond(stdout, stderr + '\nraw-error sk_test_private_12345', code);
    const result = await runInvestigation(f.options);
    assert.equal(result.code, 1, stdout + stderr);
    assert.match(result.lines.join('\n'), expected);
    assert.doesNotMatch(result.lines.join('\n'), /cached|raw-error|sk_test_|Error:|\n\s+at /);
    assert.doesNotMatch(result.lines.join('\n'), /Production/i);
    assert.equal(result.dashboardUrl, undefined);
    assert.equal(f.calls().length, 1);
  }
});

test('404 recovery keeps the approved environment, host and acting account, not shell or CLI defaults', async t => {
  for (const env of ['sandbox', 'production']) {
    for (const account of [undefined, 'acc_embed_42']) {
      const f = fixture(t, account ? "integration_type = 'saas'\ncurrent_account = 'acc_other'" : undefined);
      delete f.env.STRADDLE_API_KEY;
      f.env.STRADDLE_ENVIRONMENT = env === 'sandbox' ? 'production' : 'sandbox';
      f.respond('', 'GET /v1/charges/chg_abc returned HTTP 404: {}', 3);
      const result = await runInvestigation({ ...f.options, values: { env, account } });
      const output = result.lines.join('\n');
      assert.equal(result.code, 1, output);
      const flag = account ? ` --account ${account}` : '';
      assert.ok(output.includes(`\`STRADDLE_BASE_URL=https://${env}.straddle.com STRADDLE_ENVIRONMENT=${env} straddle payments --data-source live${flag}\``), output);
      assert.ok(output.includes(`Select ${env === 'sandbox' ? 'Sandbox' : 'Production'} and ${account ? `account ${account}` : 'the matching account'} in the Dashboard.`), output);
      assert.doesNotMatch(output, env === 'sandbox' ? /Production|acc_other/i : /Sandbox|acc_other/i);
    }
  }
});

test('Windows refresh commands pin and restore the PowerShell environment and quote store paths', () => {
  const sync = recoveryCommand({ environment: 'sandbox', loopback: false }, ['sync', '--db', 'C:\\My $Store.db'], 'win32');
  assert.ok(sync.includes(`$env:STRADDLE_BASE_URL='https://sandbox.straddle.com'; $env:STRADDLE_ENVIRONMENT='sandbox'; & "straddle" "sync" "--db" "C:\\My \`$Store.db"`), sync);
  assert.match(sync, /finally \{ \$env:STRADDLE_BASE_URL=\$\w+; \$env:STRADDLE_ENVIRONMENT=\$\w+/);
  const local = recoveryCommand({ environment: 'production', loopback: true }, ['sync'], 'win32');
  assert.match(local, /\$env:STRADDLE_ENVIRONMENT='production'; & "straddle" "sync"/);
  assert.doesNotMatch(local, /STRADDLE_BASE_URL|straddle\.com/);
});

test('404 recovery never copies shell syntax or sends a loopback retry to the public API', async t => {
  const unsafe = fixture(t, "integration_type = 'saas'");
  unsafe.respond('', 'GET /v1/charges/chg_abc returned HTTP 404: {}', 3);
  const rejected = await runInvestigation({ ...unsafe.options, values: { account: 'acc;echo' } });
  assert.match(rejected.lines.join('\n'), /404.*valid embedded account ID/);
  assert.doesNotMatch(rejected.lines.join('\n'), /acc;echo|straddle payments/);

  const local = fixture(t);
  local.env.STRADDLE_BASE_URL = 'http://127.0.0.1:4010/private';
  local.respond('', 'GET /v1/charges/chg_abc returned HTTP 404: {}', 3);
  const result = await runInvestigation(local.options);
  assert.match(result.lines.join('\n'), /`STRADDLE_ENVIRONMENT=sandbox straddle payments --data-source live`/);
  assert.doesNotMatch(result.lines.join('\n'), /STRADDLE_BASE_URL|private/);
});

test('retries by the CLI after HTTP 429 or 5xx are reported with the payment and with a failure', async t => {
  const retries = 'rate limited, waiting 1s (attempt 1/3, rate adjusted to 0.5 req/s)\nserver error 503, retrying in 2s (attempt 2/3)\n';
  const recovered = fixture(t);
  recovered.respond(live(charge), retries);
  const read = await runInvestigation(recovered.options);
  assert.equal(read.code, 0, read.lines.join('\n'));
  assert.equal(read.lines[0], 'The Straddle CLI retried this read 2 times after HTTP 429 or 5xx.');
  assert.match(read.lines.join('\n'), /chg_abc · Status: failed/);

  const exhausted = fixture(t);
  exhausted.respond('', `${retries.split('\n')[1]}\nError: GET /v1/charges/chg_abc returned HTTP 503: {}`, 5);
  const failed = await runInvestigation(exhausted.options);
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.lines, ['The Straddle CLI retried this read 1 time after HTTP 429 or 5xx.', 'Sandbox returned 503. Wait before trying again.']);
  assert.equal(exhausted.calls().length, 1);
});

test('a numeric order ID is searchable and shown, and an API-masked paykey keeps only its trailing digits', async t => {
  const f = fixture(t);
  f.respond(live([{ ...charge, payment_type: 'charge', external_id: '100012345', paykey: 'af7***.02.******863' }], { page_number: 1, total_pages: 1, total_items: 1 }));
  const result = await runInvestigation({ ...f.options, positionals: ['payments'], values: { 'external-id': '100012345' } });
  const output = result.lines.join('\n');
  assert.equal(result.code, 0, output);
  assert.deepEqual(f.calls()[0].args.slice(-2), ['--external-id', '100012345']);
  assert.match(f.screens[0]!.lines!.join('\n'), /--external-id 100012345/);
  assert.match(output, /External ID: 100012345/);
  assert.match(output, /^Paykey: \*{4}863$/m);
  assert.doesNotMatch(output, /af7|\.02\./);
});

test('incomplete live data names missing evidence and strips control sequences and secrets', async t => {
  const f = fixture(t);
  f.respond(live({ id: 'chg_abc', status_details: { message: '\x1b[31mDeclined\x1b[0m\nBearer private-value' } }, { api_request_id: null }));
  const result = await runInvestigation(f.options);
  const output = result.lines.join('\n');
  assert.equal(result.code, 0, output);
  assert.match(output, /status.*(?:not reported|unknown)/i);
  assert.match(output, /request.*(?:not reported|unknown)/i);
  assert.match(output, /Declined/);
  assert.doesNotMatch(output, /private-value|\x1b|undefined|null/);
});

test('the saved platform scope reads as Direct or platform with its acting account, and an unreadable scope names the fix', t => {
  assert.deepEqual(readPlatformScope(fixture(t).env), { integrationType: 'direct' });
  assert.deepEqual(readPlatformScope(fixture(t, '').env), {});
  assert.deepEqual(readPlatformScope(fixture(t, "integration_type = 'saas'\ncurrent_account = 'tenantB'").env), { integrationType: 'saas', currentAccount: 'tenantB' });
  for (const broken of ["integration_type = 'direct'", "integration_type = 'broken"]) {
    const scope = readPlatformScope(fixture(t, broken).env);
    assert.match(scope.error!, /platform\.toml.*`straddle setup`/);
    assert.equal(scope.integrationType, undefined);
  }
});

test('a prepared lookup previews the exact command it then runs, inheriting a saved Direct scope', async t => {
  const f = fixture(t);
  const prepared = prepareInvestigation({ environment: 'sandbox', target: { kind: 'charge', id: 'chg_abc' } }, f.env);
  assert.ok(prepared.ok);
  assert.match(prepared.previewLines.join('\n'), /Scope: Direct account[\s\S]*straddle charges get chg_abc --data-source live --json --no-cache --no-input/);
  assert.equal(existsSync(f.log), false, 'preparing sends nothing');
  const result = await executeInvestigation(prepared.plan, f.env, f.options.cli);
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.match(result.lines.join('\n'), /chg_abc · Status: failed/);
  assert.deepEqual(f.calls(), [{
    args: ['charges', 'get', 'chg_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input'],
    environment: 'sandbox', base: 'https://sandbox.straddle.com',
  }]);
});

test('a prepared payments lookup carries its limit, filters and explicit embedded account', async t => {
  const f = fixture(t, "integration_type = 'marketplace'\ncurrent_account = 'tenantB'");
  f.env.STRADDLE_API_KEY = 'sk_live_synthetic';
  f.respond(live([], { page_number: 1, total_pages: 0, total_items: 0 }));
  const prepared = prepareInvestigation({
    environment: 'production', accountId: 'tenantA',
    target: { kind: 'payments', limit: 5, externalId: 'order 7', paymentStatus: 'failed' },
  }, f.env);
  assert.ok(prepared.ok);
  assert.match(prepared.previewLines.join('\n'), /PRODUCTION[\s\S]*Marketplace.*account tenantA/);
  assert.equal((await executeInvestigation(prepared.plan, f.env, f.options.cli)).code, 0);
  assert.deepEqual(f.calls(), [{
    args: ['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '5', '--sort-by', 'created_at', '--sort-order', 'desc',
      '--external-id', 'order 7', '--payment-status', 'failed', '--account', 'tenantA'],
    environment: 'production', base: 'https://production.straddle.com',
  }]);
});

test('a lookup with an unsafe target, scope, key or host is never prepared, and an approved plan is checked again before it runs', async t => {
  const payment = { kind: 'charge', id: 'chg_abc' } as const;
  for (const [platform, input, extra, expected] of [
    ["integration_type = 'saas'", { target: payment }, {}, /SaaS embedded account ID.*explicit --account/],
    ["integration_type = 'saas'", { target: payment, accountId: '' }, {}, /--account requires/],
    ["integration_type = 'saas'", { target: payment, integrationType: 'direct' }, {}, /conflicts with platform\.toml/],
    ["integration_type = 'account'", { target: payment, accountId: 'tenantA' }, {}, /Direct accounts cannot use --account/],
    ["current_account = 'tenantB'", { target: payment, integrationType: 'direct' }, {}, /saved acting account/],
    ['', { target: payment }, {}, /Choose a Direct account, or a SaaS or Marketplace platform/],
    [undefined, { target: { kind: 'charge', id: '--evil' } }, {}, /Use investigate charge <id>|leading dash/],
    [undefined, { target: { kind: 'charge', id: 'sk_test_abc' } }, {}, /Remove credentials/],
    [undefined, { target: { kind: 'payments', limit: 26 } }, {}, /1 to 25/],
    [undefined, { target: { kind: 'payments', limit: 1.5 } }, {}, /1 to 25/],
    [undefined, { target: payment }, { STRADDLE_API_KEY: 'sk_live_synthetic' }, /Sandbox key/],
    [undefined, { target: payment }, { STRADDLE_BASE_URL: 'https://sandbox.straddle.com.evil.invalid' }, /Sandbox host/],
  ] as const) {
    const f = fixture(t, platform);
    Object.assign(f.env, extra);
    const prepared = prepareInvestigation({ environment: 'sandbox', ...input }, f.env);
    assert.ok(!prepared.ok, JSON.stringify(input));
    assert.match(prepared.message, expected);
  }
  const f = fixture(t);
  const prepared = prepareInvestigation({ environment: 'sandbox', target: payment }, f.env);
  assert.ok(prepared.ok);
  const swapped = await executeInvestigation(prepared.plan, { ...f.env, STRADDLE_API_KEY: 'sk_live_synthetic' }, f.options.cli);
  assert.equal(swapped.code, 2);
  assert.match(swapped.lines.join('\n'), /Sandbox key/);
  assert.equal(existsSync(f.log), false);
});

test('in a full terminal the form asks only for the missing scope, keeps the command filters, and reads once after approval', tuiTestOptions(30_000), async t => {
  for (const approve of [false, true]) {
    const f = fixture(t, '');
    f.respond(live([], { page_number: 1, total_pages: 0, total_items: 0 }));
    const terminal = fullTerminal(t);
    const done = runInvestigationCommand({
      env: f.env, cli: f.options.cli, positionals: ['payments'], input: terminal.input, output: terminal.output,
      values: { account: 'tenantA', 'payment-status': 'failed', limit: '5' },
    });
    await terminal.play([
      [/Recent 5 payments[\s\S]*Platform \(SaaS\)[\s\S]*L Preview/, 'l'],
      [/Preview Sandbox payment read[\s\S]*--payment-status failed[\s\S]*Cancel[\s\S]*Read once in Sandbox/, approve ? '\x1b[B\r' : '\r'],
    ]);
    const result = await done;
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.equal(existsSync(f.log), approve);
    if (!approve) { assert.deepEqual(result.lines, []); continue; }
    assert.match(result.lines.join('\n'), /SaaS.*account tenantA[\s\S]*No matching payments\./);
    assert.deepEqual(f.calls().map(call => call.args), [['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '5',
      '--sort-by', 'created_at', '--sort-order', 'desc', '--payment-status', 'failed', '--account', 'tenantA']]);
    assert.equal(terminal.input.isRaw, false);
    assert.equal(terminal.modes.at(-1)!.altScreen, false);
  }
});

test('conflicting saved and explicit scopes fail before either picker opens, even without a target', tuiTestOptions(), async t => {
  const f = fixture(t);
  for (const plain of [false, true]) {
    const { input, output, written } = fullTerminal(t);
    const refused = await runInvestigationCommand({
      env: f.env, cli: f.options.cli, positionals: [], values: { 'integration-type': 'saas' }, input, output, plain,
    });
    assert.equal(refused.code, 2);
    assert.match(refused.lines.join('\n'), /integration type conflicts with platform\.toml/);
    assert.equal(written(), '');
    assert.equal(existsSync(f.log), false);
  }
});

test('in a full terminal a complete command goes straight to its preview, and a broken scope stops with exit code 2', tuiTestOptions(30_000), async t => {
  const f = fixture(t);
  const terminal = fullTerminal(t);
  const done = runInvestigationCommand({ env: f.env, cli: f.options.cli, positionals: ['charge', 'chg_abc'], values: {}, input: terminal.input, output: terminal.output });
  await terminal.play([[/straddle charges get chg_abc[\s\S]*Read once in Sandbox\?/, 'y']]);
  assert.match((await done).lines.join('\n'), /chg_abc · Status: failed/);
  assert.doesNotMatch(terminal.written(), /Live payment lookup/);
  assert.equal(f.calls().length, 1);

  const broken = fixture(t, "integration_type = 'broken");
  const refused = await runInvestigationCommand({ env: broken.env, cli: broken.options.cli, positionals: [], values: {}, input: terminal.input, output: terminal.output });
  assert.equal(refused.code, 2);
  assert.match(refused.lines.join('\n'), /platform\.toml/);
  assert.equal(existsSync(broken.log), false);
});

function installedWizard(t: TestContext, platform?: string, env: NodeJS.ProcessEnv = {}) {
  const f = fixture(t, platform);
  Object.assign(f.env, env);
  const cli = join(f.home, 'src', 'cli.ts');
  cpSync(join(ROOT, 'src'), join(f.home, 'src'), { recursive: true });
  writeFiles(f.home, {
    'package.json': '{"type":"module"}',
    'node_modules/@straddlecom/cli/resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(f.options.cli.path)} };`,
  });
  symlinkSync(join(ROOT, 'node_modules', 'strip-ansi'), join(f.home, 'node_modules', 'strip-ansi'));
  const options = { cwd: f.home, env: { ...f.env, TERM: 'xterm-256color', STRADDLE_WIZARD_OFFLINE: '1' }, timeout: 8000 };
  const tty = `data:text/javascript,${encodeURIComponent(`
    Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; } });
    Object.assign(process.stdout, { isTTY: true, columns: 80, rows: 24 });
  `)}`;
  const interactive = async (args: string[], steps: [RegExp, string][], flags = ['--plain']) => {
    const child = spawn(process.execPath, ['--import', tty, cli, ...args, ...flags], options);
    let output = '';
    let screen = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      screen += chunk;
      if (steps[0]?.[0].test(stripAnsi(screen))) {
        child.stdin.write(steps.shift()![1]);
        screen = '';
      }
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
    assert.deepEqual(steps, [], output);
    return output;
  };
  return { ...f, interactive, run: (args: string[]) => spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8', input: '2\n' }) };
}

test('investigate rejects unattended approval, unsupported options, and flag-shaped values without starting the bundled CLI', t => {
  const f = installedWizard(t);
  for (const args of [
    ['--yes'], ['--ci'], ['--json'], ['--fix'], ['--dry-run'], ['--base', 'main'], ['--client', 'codex'], ['--mode', 'auto'],
    ['--dir', '.'], ['--bundle', '.'], ['--exclude', '*'], ['--account', '--evil'], ['--account=--evil'],
  ]) {
    const result = f.run(['investigate', 'charge', 'chg_abc', ...args]);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /investigate|--account/i);
    if (args[0] === '--yes') assert.match(result.stderr, /--yes.*not supported/);
  }
  const piped = f.run(['investigate', 'payout', 'pay_123', '--plain']);
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /interactive approval.*straddle payouts get/i);
  assert.doesNotMatch(piped.stderr, /pay_123/);
  const production = f.run(['investigate', 'payout', 'pay_123', '--env', 'production', '--plain']);
  assert.equal(production.status, 2);
  assert.match(production.stderr, /interactive approval.*STRADDLE_ENVIRONMENT=production.*straddle payouts get/i);
  for (const args of [['--env', 'production', '--yes'], ['--env', 'staging'], ['--env']]) {
    assert.equal(f.run(['investigate', 'charge', 'chg_abc', ...args]).status, 2, args.join(' '));
  }
  const misplaced = f.run(['--account', 'tenantA', 'investigate', 'charge', 'chg_abc', '--unknown']);
  assert.equal(misplaced.status, 2);
  assert.match(misplaced.stderr, /^Invalid investigate arguments/);
  assert.equal(existsSync(f.log), false);
});

test('Enter, n, Escape, and Ctrl+C at the actual preview never spawn a version check or payment command in either environment', async t => {
  const f = installedWizard(t, undefined, { STRADDLE_API_KEY: '' });
  for (const [args, label] of [[[], 'Sandbox'], [['--env', 'production'], 'Production']] as const) {
    // This install has no `tui` package, so a run without --plain takes the numbered prompts, as on Node 22.
    for (const [key, flags] of [['\n', ['--plain']], ['n\n', ['--plain']], ['\r', []], ['\x1b', []], ['\x03', []]] as const) {
      const output = await f.interactive(['investigate', 'charge', 'chg_abc', ...args], [[/\(y\/N\)[\s\S]*> /, key]], [...flags]);
      assert.match(output, new RegExp(`straddle charges get chg_abc[\\s\\S]*Read once in ${label}\\? \\(y/N\\)`));
      assert.equal(existsSync(f.log), false);
    }
  }
});

test('plain investigate asks for the environment, payment and scope, reads after y, and prints no escape codes', async t => {
  const f = installedWizard(t, '');
  const output = await f.interactive(['investigate'], [
    [/Which environment[\s\S]*1\) Sandbox[\s\S]*2\) Production[\s\S]*> /, '\n'],
    [/Charge by ID[\s\S]*Payout by ID[\s\S]*Search recent payments[\s\S]*> /, '1\n'],
    [/Enter the Sandbox charge ID[\s\S]*> /, 'chg_abc\n'],
    [/Direct account[\s\S]*Platform \(SaaS\)[\s\S]*> /, '2\n'],
    [/requires an explicit --account[\s\S]*embedded account ID[\s\S]*> /, 'tenantA\n'],
    [/account tenantA[\s\S]*Read once in Sandbox\? \(y\/N\)[\s\S]*> /, 'y\n'],
  ]);
  assert.match(output, /Sandbox · Platform \(SaaS\) · account tenantA[\s\S]*chg_abc · Status: failed/);
  assert.doesNotMatch(output, /\x1b|sk_test_/);
  assert.deepEqual(f.calls().map(call => call.args.slice(-2)), [['--account', 'tenantA']]);
});

test('the payments command takes one explicit approval and starts only the bundled executable with the displayed filters', async t => {
  const f = installedWizard(t, '');
  f.respond(live([{ ...charge, payment_type: 'charge' }], { page_number: 1, total_pages: 2, total_items: 2 }));
  const output = await f.interactive(['investigate', 'payments', '--integration-type', 'marketplace', '--account', 'tenantA',
    '--external-id', 'order-7', '--limit', '1', '--payment-type', 'charge', '--payment-status', 'failed'],
    [[/\(y\/N\)[\s\S]*> /, 'y\n']]);
  assert.match(output, /Marketplace.*tenantA[\s\S]*--page-size 1[\s\S]*Showing 1 of 2 matching payments, newest first[\s\S]*Partial page/);
  assert.deepEqual(f.calls(), [{
    args: ['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '1', '--sort-by', 'created_at', '--sort-order', 'desc',
      '--external-id', 'order-7', '--payment-status', 'failed', '--payment-type', 'charge', '--account', 'tenantA'],
    environment: 'sandbox', base: 'https://sandbox.straddle.com',
  }]);
});

test('investigate --env production takes one explicit approval and starts the bundled CLI pinned to Production', async t => {
  const f = installedWizard(t, "integration_type = 'saas'", { STRADDLE_API_KEY: 'sk_live_synthetic', STRADDLE_ENVIRONMENT: 'sandbox' });
  f.respond(live({ ...charge, id: 'payout_abc', status: 'paid' }));
  const output = await f.interactive(['investigate', 'payout', 'payout_abc', '--env', 'production', '--account', 'tenantA'],
    [[/Read once in Production\? \(y\/N\)[\s\S]*> /, 'y\n']]);
  assert.match(output, /Environment: PRODUCTION \(STRADDLE_ENVIRONMENT=production/);
  assert.match(output, /Production · Platform \(SaaS\) · account tenantA[\s\S]*payout payout_abc · Status: paid/);
  assert.doesNotMatch(output, /sk_live_/);
  assert.deepEqual(f.calls(), [{
    args: ['payouts', 'get', 'payout_abc', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--account', 'tenantA'],
    environment: 'production', base: 'https://production.straddle.com',
  }]);
});

test('the eighth Home investigation uses the current environment, defaults to Cancel, and returns without starting the CLI', async t => {
  const f = installedWizard(t);
  const output = stripAnsi(await f.interactive([], [
    [/0 Exit:/, '4'], [/4/, '\r'], [/8\) Check a payment \(live read\)[\s\S]*Choose/, '8'], [/8/, '\r'],
    [/Charge by ID[\s\S]*Choose \[1\]/, '\r'], [/charge ID[\s\S]*> /, 'chg_abc'], [/chg_abc/, '\r'],
    [/Read once in Sandbox[\s\S]*Choose \[1\]/, '\r'],
    [/Investigate payments[\s\S]*8\) Check a payment \(live read\)[\s\S]*Choose/, '\x1b'], [/0 Exit:/, '\x1b'],
  ]));
  assert.doesNotMatch(output, /Which environment/);
  assert.match(output, /Check a Sandbox payment[\s\S]*straddle charges get chg_abc[\s\S]*1\) Cancel/);
  assert.equal(existsSync(f.log), false);
});

test('canonical UUID payment IDs link directly to /charges/<uuid> and /payouts/<uuid> with environment and acting account', async t => {
  const chargeId = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a11';
  const payoutId = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a22';
  const directCharge = fixture(t);
  directCharge.respond(live({ ...charge, id: chargeId }));
  const chargeResult = await runInvestigation({ ...directCharge.options, positionals: ['charge', chargeId] });
  assert.equal(chargeResult.code, 0, chargeResult.lines.join('\n'));
  assert.equal(chargeResult.dashboardUrl, `https://dashboard.straddle.com/charges/${chargeId}`);
  assert.ok(chargeResult.lines.join('\n').includes(`Dashboard: https://dashboard.straddle.com/charges/${chargeId} · Select Sandbox and the matching account in the Dashboard.`));
  assert.doesNotMatch(chargeResult.lines.join('\n'), /Production/i);

  const prodPayout = fixture(t, "integration_type = 'marketplace'");
  prodPayout.env.STRADDLE_API_KEY = 'sk_live_synthetic';
  prodPayout.respond(live({ ...charge, id: payoutId, status: 'paid' }, { api_request_id: 'req_prod' }));
  const payoutResult = await runInvestigation({
    ...prodPayout.options,
    positionals: ['payout', payoutId],
    values: { env: 'production', account: 'tenantA' },
  });
  assert.equal(payoutResult.code, 0, payoutResult.lines.join('\n'));
  assert.equal(payoutResult.dashboardUrl, `https://dashboard.straddle.com/payouts/${payoutId}`);
  assert.ok(payoutResult.lines.join('\n').includes(`Dashboard: https://dashboard.straddle.com/payouts/${payoutId} · Select Production and account tenantA in the Dashboard.`));
  assert.doesNotMatch(payoutResult.lines.join('\n'), /Sandbox/i);
});

test('non-UUID, unsafe, or credential-like payment IDs in live responses fall back to /payments without interpolating them', async t => {
  for (const [kind, unsafeId] of [
    ['charge', 'chg_abc'],
    ['payout', 'payout_abc'],
    ['charge', 'Alice-Smith'],
    ['charge', 'eyJhbGciOiJIUzI1NiJ9'],
    ['payout', 'ghp_secret123'],
    ['charge', 'sk_test_leaked_123'],
    ['charge', 'whsec_secret_99'],
    ['charge', '123456789'],
    ['charge', '../admin'],
    ['charge', 'none'],
  ] as const) {
    const f = fixture(t);
    f.respond(live({ ...charge, id: unsafeId }));
    const result = await runInvestigation({ ...f.options, positionals: [kind, 'chg_abc'] });
    const output = result.lines.join('\n');
    const dashboardLine = result.lines.at(-1) ?? '';
    assert.equal(result.code, 0, output);
    assert.equal(result.dashboardUrl, 'https://dashboard.straddle.com/payments');
    assert.equal(dashboardLine, 'Dashboard: https://dashboard.straddle.com/payments · Select Sandbox and the matching account in the Dashboard. Filter or open the payment from the Payments list.');
    assert.doesNotMatch(dashboardLine, /chg_abc|payout_abc|Alice-Smith|eyJhbGciOiJIUzI1NiJ9|ghp_secret123|sk_test_leaked|whsec_secret|123456789|\.\.\/admin|none/i);
    assert.doesNotMatch(output, /dashboard\.straddle\.com\/(?:charges|payouts)\//);
    assert.doesNotMatch(output, /sk_test_leaked|whsec_secret|123456789|Production/i);
  }
});

test('Production auth failures recommend the supported CLI command first with verified /api-keys and acting account', async t => {
  const f = fixture(t, "integration_type = 'saas'");
  delete f.env.STRADDLE_API_KEY;
  f.respond('', 'not authenticated', 4);
  const result = await runInvestigation({
    ...f.options,
    positionals: ['payout', 'payout_abc'],
    values: { env: 'production', account: 'tenantA' },
  });
  assert.equal(result.code, 1);
  assert.equal(result.dashboardUrl, undefined);
  const output = result.lines.join('\n');
  assert.match(output, /Pipe your Production key to `straddle auth set-token --stdin`[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Production and account tenantA in the Dashboard\./);
  assert.doesNotMatch(output, /Sandbox/i);
});
