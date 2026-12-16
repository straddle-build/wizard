import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { runInvestigation } from '../src/investigate.ts';
import type { Action, View } from '../src/workspace-screen.ts';
import { ROOT, tempDir, writeFiles } from './helpers.ts';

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
  assert.match(preview, /Sandbox \(STRADDLE_ENVIRONMENT=sandbox\)/);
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
  assert.doesNotMatch(preview + output, /sk_test_|secret|Do not display|123456789|--account/);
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
    'payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '25',
    '--external-id', 'order 7', '--customer-id', 'cust_xyz', '--payment-status', 'failed', '--payment-type', 'charge', '--account', 'tenantA',
  ]]);
  const preview = f.screens[0]!.lines!.join('\n');
  assert.match(preview, /--page-size 25 --external-id 'order 7'/);
  for (const value of ['order 7', 'cust_xyz', 'failed', 'charge', 'tenantA']) {
    assert.ok(preview.includes(value), preview);
    assert.ok(output.includes(value), output);
  }
  assert.match(output, /Showing 1 of 56 matching payments \(page 1 of 3, capped at 25\)/);
  assert.match(output, /partial page/i);
  assert.match(output, /chg_abc.*R01/s);
  assert.doesNotMatch(output, /--all|secret/);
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
    assert.deepEqual(f.calls()[0].args, ['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '10']);
    if (!Object.hasOwn(meta, 'total_items')) assert.doesNotMatch(output, /of 0 matching/);
    if (!stderr && meta.total_pages === 0) assert.doesNotMatch(output, /partial page/i);
  }
});

test('Cancel is the initial option. Declining or backing out makes no CLI call', async t => {
  for (const action of [{ kind: 'choose', index: 0 }, { kind: 'back' }] as const) {
    const f = fixture(t);
    const result = await runInvestigation({
      ...f.options, async show(view) {
        assert.equal(view.index, 0);
        assert.deepEqual(view.items?.map(item => item.label), ['Cancel', 'Read once in Sandbox']);
        return action;
      }
    });
    assert.equal(result.code, 0);
    assert.equal(existsSync(f.log), false);
  }
});

test('without a terminal, even a valid lookup cannot run or prompt for approval', async t => {
  for (const [positionals, command] of [[['charge', 'chg_abc'], 'straddle charges get'], [['payout', 'pay_abc'], 'straddle payouts get'], [['payments'], 'straddle payments']] as const) {
    const f = fixture(t);
    const result = await runInvestigation({ ...f.options, show: undefined, positionals: [...positionals] });
    assert.equal(result.code, 2);
    assert.match(result.lines.join('\n'), /interactive approval/i);
    assert.ok(result.lines.join('\n').includes(command));
    assert.equal(existsSync(f.log), false);
  }
});

test('with no saved integration the picker asks for the integration and an explicit embedded account', async t => {
  const f = fixture(t, '');
  const answers: Action[] = [{ kind: 'choose', index: 2 }, { kind: 'choose', index: 1 }, { kind: 'input', value: 'tenantA' }, { kind: 'choose', index: 1 }];
  f.respond(live([], { page_number: 1, total_items: 0, total_pages: 0 }));
  const result = await runInvestigation({
    ...f.options, positionals: [], async show(view) {
      f.screens.push(view);
      return answers.shift()!;
    }
  });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.deepEqual(f.screens[0]!.items?.map(item => item.label), ['Charge by ID', 'Payout by ID', 'Search recent payments']);
  assert.match(f.screens[1]!.items!.map(item => item.label).join(' '), /Direct.*SaaS.*Marketplace/);
  assert.match(f.screens[2]!.title, /account/i);
  assert.match(f.screens[3]!.lines!.join('\n'), /SaaS.*tenantA/);
  assert.deepEqual(f.calls()[0].args.slice(-2), ['--account', 'tenantA']);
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

test('wrong environments, malformed keys, and non-Sandbox targets fail before the approval prompt', async t => {
  for (const extra of [
    { STRADDLE_ENVIRONMENT: 'production' }, { STRADDLE_API_KEY: 'SK_LIVE_do_not_print' }, { STRADDLE_API_KEY: 'key\nwith-space' },
    { STRADDLE_BASE_URL: 'https://production.straddle.com' }, { STRADDLE_BASE_URL: 'https://sandbox.straddle.com.evil.invalid' },
    { STRADDLE_BASE_URL: 'http://127.0.0.1.evil.invalid' }, { STRADDLE_BASE_URL: 'http://localhost:99@other.invalid' },
  ]) {
    const f = fixture(t);
    Object.assign(f.env, extra);
    const result = await runInvestigation(f.options);
    assert.equal(result.code, 2);
    assert.match(result.lines.join('\n'), /Sandbox/i);
    assert.doesNotMatch(result.lines.join('\n'), /do_not_print|evil|with-space/);
    assert.deepEqual(f.screens, []);
    assert.equal(existsSync(f.log), false);
  }
});

test('explicit loopback targets stay pinned to the same target and Sandbox environment', async t => {
  for (const base of ['http://127.0.0.1:7777', 'http://localhost:9000', 'http://[::1]:8080']) {
    const f = fixture(t);
    f.env.STRADDLE_BASE_URL = base;
    const result = await runInvestigation(f.options);
    assert.equal(result.code, 0, result.lines.join('\n'));
    assert.ok(f.screens[0]!.lines!.join('\n').includes(base));
    assert.equal(f.calls()[0].base, base);
    assert.equal(f.calls()[0].environment, 'sandbox');
  }
});

test('invalid IDs, filter values, and page limits fail before the preview or any subprocess', async t => {
  const f = fixture(t);
  for (const [positionals, values] of [
    [['charge', '--evil'], {}], [['payout', 'x/unmask'], {}], [['charge', ''], {}], [['payout'], {}], [['payments', 'extra'], {}],
    [['charge', 'chg_abc'], { limit: '1' }], [['charge', 'chg_abc'], { 'integration-type': 'unknown' }],
    [['payments'], { account: '--evil' }], [['payments'], { account: 'a b' }], [['payments'], { account: '' }],
    [['payments'], { 'external-id': 'ord\ner' }], [['payments'], { 'external-id': '' }], [['payments'], { 'customer-id': '--all' }],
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
  const unavailable = await runInvestigation({ ...missing.options, cli: { kind: 'missing', reason: 'raw private diagnostic', fix: 'private' } });
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.lines.join('\n'), /--include=optional/);
  assert.doesNotMatch(unavailable.lines.join('\n'), /private/);
  assert.equal(existsSync(missing.log), false);
  for (const [stdout, stderr, code, expected] of [
    ['', 'Credentials not found', 4, /auth set-token/],
    ['', 'not authenticated', 4, /auth set-token/i],
    ['{"error":{"status":401}}', '', 1, /401.*auth/i],
    ['', '403 forbidden', 1, /403.*account/i],
    ['', '404 Not Found', 1, /404.*ID/i],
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
    assert.equal(f.calls().length, 1);
  }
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

function installedWizard(t: TestContext, platform?: string) {
  const f = fixture(t, platform);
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
  const interactive = async (args: string[], steps: [RegExp, string][]) => {
    const child = spawn(process.execPath, ['--import', tty, cli, ...args, '--plain'], options);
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
    return stripAnsi(output);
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
  assert.equal(existsSync(f.log), false);
});

test('Enter, Escape, and Ctrl+C at the actual preview never spawn a version check or payment command', async t => {
  const f = installedWizard(t);
  for (const key of ['\r', '\x1b', '\x03']) {
    const output = await f.interactive(['investigate', 'charge', 'chg_abc'], [[/Choose \[1\]/, key]]);
    assert.match(output, /straddle charges get chg_abc[\s\S]*1\) Cancel[\s\S]*2\) Read once in Sandbox/);
    assert.equal(existsSync(f.log), false);
  }
});

test('the payments command takes one explicit approval and starts only the bundled executable with the displayed filters', async t => {
  const f = installedWizard(t, '');
  f.respond(live([{ ...charge, payment_type: 'charge' }], { page_number: 1, total_pages: 2, total_items: 2 }));
  const output = await f.interactive(['investigate', 'payments', '--integration-type', 'marketplace', '--account', 'tenantA',
    '--external-id', 'order-7', '--limit', '1', '--payment-type', 'charge', '--payment-status', 'failed'],
    [[/Choose \[1\]/, '2'], [/2/, '\r']]);
  assert.match(output, /Marketplace.*tenantA[\s\S]*--page-size 1[\s\S]*Showing 1 of 2 matching payments[\s\S]*Partial page/);
  assert.deepEqual(f.calls(), [{
    args: ['payments', '--data-source', 'live', '--json', '--no-cache', '--no-input', '--page-size', '1',
      '--external-id', 'order-7', '--payment-status', 'failed', '--payment-type', 'charge', '--account', 'tenantA'],
    environment: 'sandbox', base: 'https://sandbox.straddle.com',
  }]);
});

test('the eighth Home investigation opens the Sandbox picker and defaults to Cancel without starting the CLI', async t => {
  const f = installedWizard(t);
  const output = await f.interactive([], [
    [/0 Exit:/, '4'], [/4/, '\r'], [/8\) Check a Sandbox payment \(live read\)[\s\S]*Choose/, '8'], [/8/, '\r'],
    [/Charge by ID[\s\S]*Choose \[1\]/, '\r'], [/charge ID[\s\S]*> /, 'chg_abc'], [/chg_abc/, '\r'],
    [/Read once in Sandbox[\s\S]*Choose \[1\]/, '\r'], [/0 Exit:/, '\x1b'],
  ]);
  assert.match(output, /straddle charges get chg_abc[\s\S]*1\) Cancel/);
  assert.equal(existsSync(f.log), false);
});
