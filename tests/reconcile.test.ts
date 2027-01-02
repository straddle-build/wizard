import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { formatPlaybook, resolvePlaybook } from '../src/playbooks.ts';
import {
  executeReconcileForWorkbench, executeReconcileSyncForWorkbench, previewReconcileForWorkbench, previewReconcileSyncForWorkbench,
  reconcileResultLines, runReconcile, runReconcileCommand, type ReconcileSubmitPayload, type ReconcileValues,
} from '../src/reconcile.ts';
import { reportDocument, type ReconcileReport } from '../src/reconcile-report.ts';
import type { Input, Output } from '../src/terminal.ts';
import { renderScrollbackReport } from '../src/tui-scrollback.ts';
import type { Action, View } from '../src/workspace-screen.ts';
import { CLI, tempDir } from './helpers.ts';
import { bucket, charge, CHARGE, deposit, fixture, full, payout, PAYOUT, provenance, SANDBOX, synced, SYNCED_AT, unsynced } from './reconcile-cli.ts';
import { tuiTestOptions } from './tui-frame.ts';

test('a complete sync for the approved scope is definitive, with its scope, date basis, freshness and Dashboard links', async t => {
  const f = fixture(t);
  const result = await f.read();
  const output = reconcileResultLines(result).join('\n');
  assert.equal(result.code, 0, output);
  assert.equal(result.definitive, true);
  assert.equal(result.summary?.status, 'complete');
  assert.deepEqual([result.summary?.warnings, result.summary?.issues], [[], []]);
  assert.match(output, /Scope: Sandbox \(https:\/\/sandbox\.straddle\.com\) · Direct · Acting account: none · Profile: none/);
  assert.match(output, /Matched by funding event ID at sync time, not payment creation date/);
  assert.ok(output.includes(`payments: complete · last synced ${SYNCED_AT}`));
  assert.match(output, /separate --db for each Direct merchant/);
  assert.match(output, /not a live balance/);
  assert.match(output, /Funding event fe_a · Status: paid · Direction: deposit\nFunding amount: 1000 \(minor units\)\nMatched: 1 payment, total 1000/);
  assert.match(output, /Outstanding[^\n]*: 1 payment, total 500/);
  assert.ok(output.includes(`https://dashboard.straddle.com/charges/${CHARGE}`), output);
  assert.ok(output.includes(`https://dashboard.straddle.com/payouts/${PAYOUT}`), output);
  assert.doesNotMatch(output, /partial|unverified|Refresh command/i);
  assert.deepEqual(f.calls(), [{ args: ['reconcile', '--json', '--no-input'], environment: 'sandbox', base: SANDBOX }]);
});

test('a complete checkpoint is current through 24 hours, but not beyond it', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(SYNCED_AT) + 24 * 60 * 60 * 1000 });
  assert.equal((await f.read()).definitive, true);
  t.mock.timers.tick(1);
  const resources = [synced('payments'), { ...synced('funding_events'), last_synced_at: new Date().toISOString() }];
  f.respond({ reconcile: [{ stdout: full({ provenance: provenance({ resources }) }) }] });
  const result = await f.read();
  assert.equal(result.definitive, false);
  assert.deepEqual(result.summary!.issues, [{ kind: 'stale', resources: ['payments'] }]);
  assert.match(result.summary!.warnings.join('\n'), /payments: last synced more than 24 hours ago/);
  assert.match(reconcileResultLines(result).join('\n'), /Matched \(partial, unverified\)[\s\S]*Refresh command/);
});

test('every unfinished or warned sync keeps totals partial, says why, and gives a refresh command for the same scope', async t => {
  const f = fixture(t);
  const cases: [string, unknown, RegExp][] = [
    ['incomplete', unsynced('incomplete', 'interrupted'), /funding_events: interrupted/],
    ['capped', unsynced('capped', 'max_pages_cap_hit'), /max_pages_cap_hit/],
    ['denied', unsynced('denied', 'forbidden', 'HTTP 403 access policy'), /denied \(forbidden\): HTTP 403 access policy/],
    ['error', unsynced('error', 'fetch_error', 'returned HTTP 500'), /error \(fetch_error\): returned HTTP 500/],
    ['unknown', unsynced('unknown', 'no_state'), /no_state/],
    ['legacy', provenance({ hidden_legacy_records: 4 }), /Hidden legacy records: 4/],
    ['dependent', provenance({ dependent_errors: [{ resource: 'payment_events', status: 'error', last_synced_at: null, reason: 'fetch_error' }] }),
      /Dependent payment_events: error \(fetch_error\)/],
    ['warning', provenance({ warnings: ['Store schema is newer than this CLI.'] }), /Store schema is newer/],
    ['reason only', provenance({ incomplete_reasons: ['payments: interrupted'] }), /payments: interrupted/],
    ['not complete', provenance({ complete: false }), /Partial/],
    ['capped status', provenance({ resources: [synced('payments'), { ...synced('funding_events'), status: 'capped' }] }), /funding_events: capped/],
    ...[null, 'not a date', '9999-12-31T23:59:59Z'].map((last_synced_at): [string, unknown, RegExp] => [
      `time ${last_synced_at}`, provenance({ resources: [synced('payments'), { ...synced('funding_events'), last_synced_at }] }),
      /funding_events: missing or invalid last sync time/,
    ]),
    ['missing resource', provenance({ resources: [synced('payments')] }), /Partial/],
  ];
  for (const [name, source, reason] of cases) {
    f.respond({ reconcile: [{ stdout: full({ provenance: source }) }] });
    const result = await f.read();
    const output = reconcileResultLines(result).join('\n');
    assert.equal(result.code, 0, name);
    assert.equal(result.definitive, false, name);
    assert.equal(result.summary?.status, 'partial', name);
    assert.equal(result.summary?.issues.length, 1, `${name} names its one problem once`);
    assert.match(output, reason, name);
    assert.match(output, /Funding amount \(unverified\): 1000[^\n]*\nMatched \(partial, unverified\): 1 payment, total 1000/, name);
    assert.match(output, /Outstanding[^\n]* \(partial, unverified\): 1 payment, total 500/, name);
    assert.ok(output.includes(`Refresh command: STRADDLE_BASE_URL=${SANDBOX} STRADDLE_ENVIRONMENT=sandbox straddle sync --resources payments,funding-events --full --max-pages 0`), name);
  }
});

test('output that cannot be verified is refused without showing any of its totals', async t => {
  const f = fixture(t);
  const cases: [string, unknown][] = [
    ['no provenance', { funding_events: [deposit('fe_a', charge)], outstanding: bucket(payout) }],
    ['live source', full({ provenance: provenance({ source: 'live' }) })],
    ['no scope', full({ provenance: { ...provenance(), scope: undefined } })],
    ['no completeness', full({ provenance: provenance({ complete: 'yes' }) })],
    ['no resources', full({ provenance: provenance({ resources: null }) })],
    ['no outstanding', full({ outstanding: undefined })],
    ['text total', full({ outstanding: { ...bucket(payout), payment_total: '500' } })],
    ['not JSON', 'funding events: 1'],
    ['empty', ''],
    ['other environment', full({ provenance: provenance({}, { environment: 'https://production.straddle.com' }) })],
    ['other account', full({ provenance: provenance({}, { acting_account: 'acct_other' }) })],
  ];
  for (const [name, stdout] of cases) {
    f.respond({ reconcile: [{ stdout }] });
    const result = await f.read();
    assert.equal(result.code, 1, name);
    assert.equal(result.summary, undefined, name);
    assert.match(result.lines.join('\n'), /totals/, name);
    assert.doesNotMatch(result.lines.join('\n'), /1000|500|fe_a/, name);
  }
  f.respond({ reconcile: [{ stdout: { ...deposit('fe_b', charge), provenance: provenance() } }] });
  assert.equal((await f.read({ mode: 'funding-event', fundingEventId: 'fe_a' })).code, 1, 'another funding event');
});

test('one funding event and outstanding payments are read with their own flag and JSON shape', async t => {
  const f = fixture(t);
  f.respond({ reconcile: [{ stdout: { ...deposit('fe_a', charge), provenance: provenance() } }] });
  const event = await f.read({ mode: 'funding-event', fundingEventId: 'fe_a' });
  const paid = { id: CHARGE, type: 'charge', status: 'paid', amount: 1000, dashboardUrl: `https://dashboard.straddle.com/charges/${CHARGE}` };
  assert.deepEqual(event.groups, [
    { kind: 'funding-event', id: 'fe_a', direction: 'deposit', status: 'paid', amount: 1000, paymentCount: 1, paymentTotal: 1000, payments: [paid] },
  ]);
  assert.doesNotMatch(reconcileResultLines(event).join('\n'), /Outstanding/);
  assert.equal(event.dashboardUrl, `https://dashboard.straddle.com/charges/${CHARGE}`);
  f.respond({ reconcile: [{ stdout: { ...bucket(charge, payout), provenance: provenance() } }] });
  const outstanding = await f.read({ mode: 'outstanding' });
  assert.deepEqual(outstanding.groups?.map(({ kind, paymentCount, paymentTotal }) => [kind, paymentCount, paymentTotal]), [['outstanding', 2, 1500]]);
  assert.doesNotMatch(reconcileResultLines(outstanding).join('\n'), /funding events in this result/i);
  assert.equal(outstanding.dashboardUrl, 'https://dashboard.straddle.com/payments');
  assert.deepEqual(f.calls().map(call => call.args.slice(3)), [['--funding-event', 'fe_a'], ['--outstanding']]);
});

test('a payment in two funding events and an event with no record are called out instead of adding up or showing zero', async t => {
  const f = fixture(t);
  const missing = { funding_event_id: 'fe_missing', funding_amount: 0, ...bucket(payout) };
  f.respond({ reconcile: [{ stdout: full({ funding_events: [deposit('fe_a', charge), deposit('fe_b', charge), missing] }) }] });
  const result = await f.read();
  const output = reconcileResultLines(result).join('\n');
  assert.equal(result.definitive, false);
  assert.deepEqual(result.summary?.issues, [{ kind: 'missing-events', count: 1 }, { kind: 'shared-payments', ids: [CHARGE] }]);
  assert.deepEqual(result.groups?.map(({ amount, payments }) => [amount, payments[0]!.shared]), [[1000, true], [1000, true], [undefined, undefined], [undefined, undefined]]);
  assert.match(output, new RegExp(`1 payment in more than one funding event[^\\n]*don't add[^\\n]*\\n  ${CHARGE}`));
  assert.match(output, /Funding event fe_missing[^\n]*\nFunding amount: unknown/);
  assert.match(output, /fe_missing has no record in the local store, so its amount is unknown, not zero/);
  assert.doesNotMatch(output, /Funding amount: 0/);
});

test('a missing event is not a verified zero, but a recorded zero with a status is', async t => {
  const f = fixture(t);
  const event = { funding_event_id: 'fe_missing', funding_amount: 0, ...bucket(), provenance: provenance() };
  f.respond({ reconcile: [{ stdout: event }, { stdout: { ...event, status: 'paid' } }] });
  const values = { 'funding-event': 'fe_missing', env: 'sandbox' };
  const missing = JSON.parse((await command(f, values, ['y'], true)).out);
  assert.deepEqual([missing.status, missing.definitive], ['Partial / Unverified', false]);
  assert.match(missing.warnings.join('\n'), /fe_missing has no record/);
  const zero = JSON.parse((await command(f, values, ['y'], true)).out);
  assert.deepEqual([zero.status, zero.definitive, zero.result.funding_amount], ['Complete', true, 0]);
});

test('a report holds every record, and plain text names how many it left out', async t => {
  const f = fixture(t);
  const payments = Array.from({ length: 23 }, (_, i) => ({ ...charge, id: `chg_${i}` }));
  const events = Array.from({ length: 52 }, (_, i) => deposit(`fe_${i}`, ...(i ? [] : payments)));
  f.respond({ reconcile: [{ stdout: full({ funding_events: events }) }] });
  const result = await f.read();
  assert.equal(result.groups?.length, 53);
  assert.equal(result.groups[0]!.payments.length, 23);
  const lines = reconcileResultLines(result);
  assert.equal(lines.filter(line => line.startsWith('  charge chg_')).length, 20);
  assert.equal(lines.filter(line => line.startsWith('Funding event')).length, 50);
  assert.deepEqual(lines.filter(line => line.includes('not shown')), [
    '3 more payments not shown. Run with --json for the full list.', '2 more funding events not shown. Run with --json for the full list.',
  ]);
});

test('text from the store is cleaned before any screen can show it', async t => {
  const f = fixture(t);
  const hostile = { ...charge, id: 'pay_\u001b[31mred\u202e', status: 'paid\nTotal: $0', type: 'sk_live_synthetic' };
  const event = { ...deposit('fe_\u0007a', hostile), status: 'pa\u200bid', direction: '\u001b]0;x\u0007deposit' };
  f.respond({ reconcile: [{ stdout: full({ funding_events: [event], provenance: provenance({ warnings: ['\u001b[2Jcleared'] }) }) }] });
  const { groups, summary } = await f.read();
  const shown = JSON.stringify([groups, summary]);
  assert.doesNotMatch(shown, /\\u00|\\n|[\p{Cc}\p{Cf}]|sk_live/u);
  assert.equal(groups![0]!.payments[0]!.status, 'paid Total: $0');
});

test('the account scope is explicit: platforms name an account, Direct forbids one, and a refresh keeps the same scope and store', async t => {
  for (const type of ['saas', 'marketplace'] as const) {
    const f = fixture(t, `integration_type = '${type}'\ncurrent_account = 'acct_sticky'\n`);
    f.respond({ reconcile: [{ stdout: full({ provenance: provenance({ complete: false }, { integration_type: type, acting_account: 'acct_a' }) }) }] });
    const dbPath = join(f.home, 'other.db');
    const result = await f.read({ accountId: 'acct_a', dbPath });
    const output = reconcileResultLines(result).join('\n');
    assert.match(output, /Acting account: acct_a/);
    assert.match(output, /Refresh command: .*--account acct_a --db .*other\.db/);
    assert.doesNotMatch(output, /acct_sticky/);
    assert.deepEqual(f.calls().map(call => call.args.slice(3)), [['--account', 'acct_a', '--db', dbPath]]);
    const missing = previewReconcileForWorkbench({ environment: 'sandbox', mode: 'all' }, f.env);
    assert.ok(!missing.ok && /embedded account ID/.test(missing.message));
  }
  const direct = fixture(t);
  const refused = await direct.read({ accountId: 'acct_a' });
  assert.equal(refused.code, 2);
  assert.match(refused.lines.join('\n'), /Direct accounts cannot use --account/);
  assert.deepEqual(direct.calls(), []);
});

test('a key or host for the other environment, and unsafe values, stop before the preview and the CLI', async t => {
  const f = fixture(t);
  const cases: [Partial<ReconcileSubmitPayload>, NodeJS.ProcessEnv][] = [
    [{}, { STRADDLE_API_KEY: 'sk_live_synthetic' }],
    [{ environment: 'production' }, { STRADDLE_API_KEY: 'sk_test_synthetic' }],
    [{}, { STRADDLE_BASE_URL: 'https://production.straddle.com' }],
    [{ mode: 'funding-event' }, {}],
    [{ mode: 'funding-event', fundingEventId: '--yes' }, {}],
    [{ mode: 'funding-event', fundingEventId: 'fe a' }, {}],
    [{ dbPath: '--config=x' }, {}],
    [{ dbPath: '' }, {}],
  ];
  for (const [changes, extra] of cases) {
    const payload = { environment: 'sandbox' as const, mode: 'all' as const, ...changes };
    const env = { ...f.env, ...extra };
    assert.equal(previewReconcileForWorkbench(payload, env).ok, false, JSON.stringify([changes, extra]));
    assert.equal((await executeReconcileForWorkbench(payload, env, undefined, f.cli)).code, 2);
  }
  assert.deepEqual(f.calls(), []);
});

test('each approval names the store, the account and the exact command, and a loopback host when there is one', t => {
  const f = fixture(t, "integration_type = 'saas'\n");
  const payload = { environment: 'sandbox', mode: 'all', accountId: 'acct_a' } as const;
  const scope = { integrationType: 'saas', accountId: 'acct_a' };
  const store = join('~', '.local', 'share', 'straddle', 'data.db');
  assert.deepEqual(previewReconcileForWorkbench(payload, f.env), {
    ok: true, scope, store, command: 'straddle reconcile --json --no-input --account acct_a',
  });
  const loopback = previewReconcileSyncForWorkbench(payload, { ...f.env, STRADDLE_BASE_URL: 'http://localhost:8080' });
  assert.deepEqual(loopback, {
    ok: true, scope, store, loopback: 'http://localhost:8080',
    command: 'straddle sync --resources payments,funding-events --full --max-pages 0 --json --no-input --account acct_a',
  });
  const custom = previewReconcileForWorkbench({ ...payload, dbPath: join(f.home, '..', 'other.db') }, f.env);
  assert.equal(custom.ok && custom.store, join(f.home, '..', 'other.db'));
});

test('a refresh reports denied, capped and failed resources even when the CLI exits 0', async t => {
  const f = fixture(t);
  const summary = (changes = {}) => ({ event: 'sync_summary', total_records: 3, resources: 2, success: 2, warned: 0, errored: 0, ...changes });
  const cases: [string, object[], RegExp, number][] = [
    ['403', [{ event: 'sync_warning', resource: 'funding-events', status: 403, reason: 'forbidden', message: 'no access' }, summary({ success: 1, warned: 1 })],
      /funding-events: access denied \(HTTP 403, forbidden\): no access/, 0],
    ['400', [{ event: 'sync_warning', resource: 'payments', status: 400, reason: 'insufficient_access', message: 'policy' }, summary({ success: 0, warned: 2 })],
      /payments: access denied \(HTTP 400, insufficient_access\)/, 1],
    ['cap', [{ event: 'sync_warning', resource: 'payments', reason: 'max_pages_cap_hit', message: 'data may be truncated' }, summary()],
      /payments: warning \(max_pages_cap_hit\): data may be truncated/, 0],
    ['error', [{ event: 'sync_error', resource: 'funding-events', status: 500, error: 'returned HTTP 500' }, summary({ success: 1, errored: 1 })],
      /funding-events: failed \(HTTP 500\): returned HTTP 500/, 0],
    ['anomaly', [{ event: 'sync_anomaly', resource: 'payments', consumed: 9, stored: 0, reason: 'primary_key_unresolved' }, summary()],
      /payments: warning \(primary_key_unresolved\)/, 0],
  ];
  for (const [name, events, warning, code] of cases) {
    f.respond({ sync: [{ stdout: events.map(event => JSON.stringify(event)).join('\n'), code }] });
    const result = await f.sync();
    assert.equal(result.code, code, name);
    assert.equal(result.partialFailure, true, name);
    assert.match(result.warnings!.join('\n'), warning, name);
    assert.equal(result.issues!.length, 1, name);
  }
  f.respond({ sync: [{ stdout: '{"event":"sync_start","resource":"payments"}' }] });
  const silent = await f.sync();
  assert.equal(silent.code, 1);
  assert.match(silent.lines.join('\n'), /can't be confirmed/);
});

test('a missing CLI, a failed read and a cancelled run each say what happened', async t => {
  const f = fixture(t);
  const payload = { environment: 'sandbox' as const, mode: 'all' as const };
  const missing = { kind: 'missing' as const, reason: 'gone', fix: 'reinstall it' };
  assert.match((await executeReconcileForWorkbench(payload, f.env, undefined, missing)).lines.join('\n'), /reinstall it/);
  f.respond({ reconcile: [{ stderr: 'Error: opening local database: permission denied', code: 1 }] });
  const failed = await f.read();
  assert.equal(failed.code, 1);
  assert.match(failed.lines.join('\n'), /could not read the local store: .*permission denied/);
  const before = f.calls().length;
  const stopped = AbortSignal.abort();
  const read = await executeReconcileForWorkbench(payload, f.env, stopped, f.cli);
  const sync = await executeReconcileSyncForWorkbench(payload, f.env, stopped, f.cli);
  assert.deepEqual([read.code, sync.code], [130, 130]);
  assert.match(sync.lines.join('\n'), /already written stay/);
  assert.equal(f.calls().length, before);
});

// Answers each screen in order and records what was shown.
function screens(answers: ((view: View) => Action)[]) {
  const seen: View[] = [];
  return {
    seen,
    async show(view: View): Promise<Action> {
      seen.push(view);
      const answer = answers.shift();
      assert.ok(answer, `Unexpected screen: ${view.title}`);
      return answer(view);
    },
  };
}
const pick = (index: number) => (): Action => ({ kind: 'choose', index });
const shown = (view: View) => view.items![view.index!]!.label;

test('the read and the refresh are approved separately, both start on Cancel, and the refresh repeats only the approved read', async t => {
  const f = fixture(t);
  f.respond({ reconcile: [{ stdout: full({ provenance: unsynced('capped', 'max_pages_cap_hit') }) }, { stdout: full() }] });
  const flow = async (answers: ((view: View) => Action)[]) => {
    const ui = screens(answers);
    const said: string[] = [];
    const code = await runReconcile({
      env: f.env, cli: f.cli, values: { env: 'sandbox', outstanding: false }, show: ui.show,
      async say(title, result) { said.push(`${title}\n${reconcileResultLines(result).join('\n')}`); },
    });
    return { code, said, seen: ui.seen };
  };
  const declined = await flow([pick(0), pick(0)]);
  assert.equal(shown(declined.seen[1]!), 'Cancel');
  assert.deepEqual([declined.code, declined.said, f.calls()], [0, [], []]);

  const readOnly = await flow([pick(0), pick(1), pick(0)]);
  assert.equal(shown(readOnly.seen[2]!), 'Cancel');
  assert.match(readOnly.seen[1]!.lines!.join('\n'), /separate --db for each Direct merchant[\s\S]*create the local store.*upgrade its schema.*0600/);
  assert.match(readOnly.seen[2]!.lines!.join('\n'), /separate --db for each Direct merchant[\s\S]*Writes: .*local SQLite file .*data\.db, scoped to Sandbox/);
  assert.deepEqual(f.calls().map(call => call.args[0]), ['reconcile']);
  rmSync(f.log);

  const refreshed = await flow([pick(0), pick(1), pick(1)]);
  assert.equal(refreshed.code, 0);
  assert.deepEqual(f.calls().map(call => call.args[0]), ['reconcile', 'sync', 'reconcile']);
  assert.match(refreshed.said[0]!, /Partial \/ Unverified/);
  assert.match(refreshed.said[1]!, /5 records/);
  assert.match(refreshed.said[2]!, /Status: Complete/);
});

test('an approved SaaS refresh and reread keep the chosen account and custom store after CLI login', async t => {
  const f = fixture(t, "integration_type = 'saas'\ncurrent_account = 'acct_other'\n[workspace]\nworkspace_type = 'saas'\nplatform_id = 'plat_a'\n");
  const db = join(f.home, 'my store.db');
  const scoped = (complete: boolean) => ({ stdout: full({ provenance: provenance({ complete }, { acting_account: 'acct_a' }) }) });
  f.respond({ reconcile: [scoped(false), scoped(true)] });
  const code = await runReconcile({
    env: f.env, cli: f.cli, values: { env: 'sandbox', account: 'acct_a', db }, show: screens([pick(0), pick(1), pick(1)]).show,
    async say(_title, result) { assert.equal(result.code, 0, result.lines.join('\n')); },
  });
  assert.equal(code, 0);
  const scope = ['--account', 'acct_a', '--db', db];
  assert.deepEqual(f.calls().map(({ args }) => [args[0], ...args.slice(-4)]),
    [['reconcile', ...scope], ['sync', ...scope], ['reconcile', ...scope]]);
});

test('a refresh that only partly succeeds exits 1 and never turns into a complete result', async t => {
  const f = fixture(t);
  f.respond({
    reconcile: [{ stdout: full({ provenance: unsynced('denied', 'forbidden') }) }, { stdout: full() }],
    sync: [{
      stdout: [
        { event: 'sync_warning', resource: 'funding-events', status: 403, reason: 'forbidden', message: 'no access' },
        { event: 'sync_summary', total_records: 3, resources: 2, success: 1, warned: 1, errored: 0 },
      ].map(event => JSON.stringify(event)).join('\n'),
    }],
  });
  const said: string[] = [];
  const code = await runReconcile({
    env: f.env, cli: f.cli, values: { env: 'sandbox', outstanding: false }, show: screens([pick(0), pick(1), pick(1)]).show,
    async say(_title, result) { said.push(reconcileResultLines(result).join('\n')); },
  });
  assert.equal(code, 1);
  assert.match(said[1]!, /access denied \(HTTP 403, forbidden\)/);
  assert.match(said[2]!, /Status: Partial \/ Unverified/);
  assert.match(said[2]!, /refresh did not complete[\s\S]*Matched \(partial, unverified\)[\s\S]*Refresh command/);
});

function terminal(answers: string[]) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { } }) as unknown as Input & PassThrough;
  const stream = () => {
    const chunks: string[] = [];
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 40 }) as unknown as Output & PassThrough;
    output.on('data', chunk => { chunks.push(String(chunk)); });
    return { output, text: () => stripAnsi(chunks.join('')) };
  };
  for (const answer of answers) input.write(`${answer}\n`);
  return { input, out: stream(), err: stream() };
}

function command(f: ReturnType<typeof fixture>, values: ReconcileValues, answers: string[], json = false) {
  const ui = terminal(answers);
  return runReconcileCommand({ env: f.env, cli: f.cli, values, json, plain: true, input: ui.input, output: ui.out.output, errorOutput: ui.err.output })
    .then(code => ({ code, out: ui.out.text(), err: ui.err.text() }));
}

test('plain reconcile asks, reads after y, and Enter declines the refresh', async t => {
  const f = fixture(t, '');
  f.respond({ reconcile: [{ stdout: full({ provenance: unsynced('incomplete', 'interrupted') }) }] });
  const { code, out } = await command(f, {}, ['1', '1', '1', 'y', '']);
  assert.equal(code, 0, out);
  assert.match(out, /Which environment[\s\S]*What do you want to reconcile[\s\S]*Which Sandbox integration[\s\S]*Read local records once\? \(y\/N\)/);
  assert.match(out, /Status: Partial \/ Unverified[\s\S]*Writes: [\s\S]*Refresh local records\? \(y\/N\)/);
  assert.deepEqual(f.calls().map(call => call.args[0]), ['reconcile']);
});

test('--json keeps questions off stdout, prints one document, and never offers a refresh', async t => {
  const f = fixture(t);
  f.respond({ reconcile: [{ stdout: full({ provenance: unsynced('incomplete', 'interrupted') }) }] });
  const { code, out, err } = await command(f, { outstanding: false, 'funding-event': undefined, env: 'sandbox' }, ['1', 'y'], true);
  assert.equal(code, 0, err);
  const document = JSON.parse(out);
  assert.equal(document.definitive, false);
  assert.equal(document.status, 'Partial / Unverified');
  assert.equal(document.result.outstanding.payment_total, 500);
  assert.ok(document.warnings.length);
  assert.match(err, /Read local records once\?/);
  assert.doesNotMatch(err, /Refresh local records/);

  const declined = await command(f, { outstanding: true, env: 'sandbox' }, [''], true);
  assert.equal(declined.code, 130);
  assert.deepEqual(JSON.parse(declined.out), { schema_version: 1, ok: false, cancelled: true });
  assert.equal(f.calls().length, 1);
});

// Scripts read this text and this JSON, so they stay the same to the byte whatever the screens do.
test('plain and --json results keep their exact text', async t => {
  const f = fixture(t);
  const synced = '2026-12-31T18:04:11Z';
  const resources = [
    { resource: 'payments', last_synced_at: synced, status: 'incomplete', complete: false, reason: 'interrupted' },
    { resource: 'funding_events', last_synced_at: null, status: 'denied', complete: false, reason: 'forbidden', detail: 'HTTP 403' },
  ];
  const reasons = { complete: false, incomplete_reasons: ['payments: interrupted', 'funding_events: forbidden'], warnings: ['payments sync: incomplete (interrupted).'] };
  // The second shared charge repeats first. The printed warning still lists the first charge first.
  const second = { ...charge, id: 'ch_other' };
  const store = full({
    funding_events: [deposit('fe_a', charge, second), { funding_event_id: 'fe_b', funding_amount: 0, ...bucket(second) }, deposit('fe_c', charge)],
    provenance: provenance({ ...reasons, resources }),
  });
  f.respond({ reconcile: [{ stdout: store }] });
  const dashboard = 'https://dashboard.straddle.com/payments';
  const scope = 'Sandbox (https://sandbox.straddle.com) · Direct · Acting account: none · Profile: none · Use a separate --db for each Direct merchant. The CLI separates environments only.';
  const basis = 'Matched by funding event ID at sync time, not payment creation date. Local snapshot, not a live balance.';
  const warnings = [
    'Incomplete: payments: interrupted', 'Incomplete: funding_events: forbidden', 'funding_events: denied (forbidden): HTTP 403',
    'payments sync: incomplete (interrupted).', 'Funding event fe_b has no record in the local store, so its amount is unknown, not zero.',
  ];
  assert.deepEqual(reconcileResultLines(await f.read()), [
    'Status: Partial / Unverified', `Scope: ${scope}`, `Date basis: ${basis}`, `payments: incomplete · last synced ${synced}`, 'funding_events: denied · last synced never',
    '', 'Warnings:', ...warnings.map(warning => `  ${warning}`), '',
    'Funding event fe_a · Status: paid · Direction: deposit', 'Funding amount (unverified): 1000 (minor units)', 'Matched (partial, unverified): 2 payments, total 2000 (minor units)',
    `  charge ${CHARGE} · paid · 1000 · https://dashboard.straddle.com/charges/${CHARGE}`, '  charge ch_other · paid · 1000', '',
    'Funding event fe_b · Status: not reported · Direction: not reported', 'Funding amount: unknown', 'Matched (partial, unverified): 1 payment, total 1000 (minor units)',
    '  charge ch_other · paid · 1000', '',
    'Funding event fe_c · Status: paid · Direction: deposit', 'Funding amount (unverified): 1000 (minor units)', 'Matched (partial, unverified): 1 payment, total 1000 (minor units)',
    `  charge ${CHARGE} · paid · 1000 · https://dashboard.straddle.com/charges/${CHARGE}`, '',
    'Outstanding, not tied to a funding event (partial, unverified): 1 payment, total 500 (minor units)',
    `  payout ${PAYOUT} · pending · 500 · https://dashboard.straddle.com/payouts/${PAYOUT}`, '',
    "2 payments in more than one funding event. Each event counts the full payment amount, so don't add the matched totals together.", `  ${CHARGE}`, '  ch_other',
    `Dashboard: ${dashboard} · Select Sandbox and the matching account in the Dashboard. Filter or open the payment from the Payments list.`,
    `Refresh command: STRADDLE_BASE_URL=${SANDBOX} STRADDLE_ENVIRONMENT=sandbox straddle sync --resources payments,funding-events --full --max-pages 0 --json --no-input`,
  ]);
  const { out } = await command(f, { env: 'sandbox', outstanding: false }, ['1', 'y'], true);
  assert.equal(out, `${JSON.stringify({
    schema_version: 1, ok: true, dry_run: false, definitive: false, status: 'Partial / Unverified', scope, date_basis: basis, warnings, dashboard_url: dashboard, result: store,
  }, null, 2)}\n`);
});

test('the styled report puts the same records in tables, in dollars', tuiTestOptions(10_000), async t => {
  const f = fixture(t);
  const missing = { funding_event_id: 'fe_missing', funding_amount: 0, ...bucket(payout) };
  f.respond({ reconcile: [{ stdout: full({ funding_events: [deposit('fe_a', charge), missing] }) }] });
  const styled = await renderScrollbackReport(reportDocument(await f.read() as ReconcileReport), { output: { isTTY: true, columns: 120 }, env: { NO_COLOR: '1' } });
  const rows = stripAnsi(styled!).split('\n').map(line => line.trim().split(/[\s│]{2,}/));
  for (const row of [
    ['Funding event', 'Direction', 'Status', 'Payments', 'Matched so far', 'Amount'],
    ['fe_a', 'deposit', 'paid', '1', '$10.00', '$10.00'], ['fe_missing', '—', '—', '1', '$5.00', 'Unknown'], ['Outstanding', '—', '—', '1', '—', '$5.00'],
    [CHARGE, 'charge', 'paid', '$10.00'],
  ]) assert.ok(rows.some(cells => cells.join('|') === row.join('|')), `${row.join(' | ')}\n${stripAnsi(styled!)}`);
});

// The bundled CLI itself, run as a user runs it, with no terminal.
function wizard(t: TestContext, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const home = tempDir('reconcile-cli');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, STRADDLE_API_KEY: 'sk_test_synthetic', ...extra };
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8', input: 'y\ny\n' });
  return { home, status, stdout, stderr };
}

test('without a terminal only a dry run works, and it claims no records', t => {
  const dry = wizard(t, ['reconcile', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const document = JSON.parse(dry.stdout);
  assert.deepEqual([document.ok, document.dry_run, document.definitive, document.result], [true, true, false, undefined]);
  assert.match(document.message, /no local records were read[\s\S]*straddle reconcile --json --no-input --dry-run/);
  assert.equal(existsSync(join(dry.home, '.local')), false);

  const refused = wizard(t, ['reconcile', '--outstanding', '--integration-type', 'direct']);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /interactive approval/);
  const refusedJson = wizard(t, ['reconcile', '--outstanding', '--json']);
  assert.equal(refusedJson.status, 2);
  assert.match(JSON.parse(refusedJson.stdout).error.message, /interactive approval/);
  assert.equal(existsSync(join(refused.home, '.local')), false);
});

test('reconcile rejects options it cannot honor, and its options stay out of other commands', t => {
  for (const args of [
    ['--yes'], ['--ci'], ['--limit', '5'], ['--bundle', '.'], ['fe_123'], ['--funding-event'], ['--nope'],
    ['--dry-run', '--outstanding', '--funding-event', 'fe_1'], ['--dry-run', '--env', 'staging'],
  ]) {
    const plain = wizard(t, ['reconcile', ...args]);
    assert.equal(plain.status, 2, args.join(' '));
    assert.ok(plain.stderr, args.join(' '));
    const json = wizard(t, ['reconcile', '--json', ...args]);
    assert.equal(json.status, 2, args.join(' '));
    assert.equal(JSON.parse(json.stdout).ok, false, args.join(' '));
  }
  assert.match(wizard(t, ['status', '--outstanding']).stderr, /--outstanding is only supported with straddle-wizard reconcile/);
  assert.match(wizard(t, ['status', '--account', 'a']).stderr, /straddle-wizard investigate and straddle-wizard reconcile/);
  assert.equal(wizard(t, ['investigate', 'payments', '--db', 'x']).status, 2);
});

test('the reconcile guide stays a guide that cannot run anything', t => {
  const guide = JSON.parse(formatPlaybook(resolvePlaybook('reconcile-payments')!, true)).playbook;
  assert.deepEqual([guide.availability, guide.can_run], ['guide_only', false]);
  const { status, home } = wizard(t, ['playbook', 'reconcile-payments', '--json']);
  assert.equal(status, 0);
  assert.equal(existsSync(join(home, '.local')), false);
});

// A loopback API, so the bundled CLI writes and reads a real local store.
async function api(t: TestContext, respond: (path: string) => { status: number; body: unknown }) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost');
    requests.push(`${request.method} ${pathname} ${request.headers['straddle-account-id'] ?? ''}`.trim());
    const { status, body } = respond(pathname);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const home = tempDir('reconcile-real');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, PATH: '', STRADDLE_API_KEY: 'sk_test_synthetic', STRADDLE_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
  const payload = { environment: 'sandbox' as const, mode: 'all' as const, integrationType: 'saas' as const, accountId: 'acct_a', dbPath: join(home, 'store.db') };
  return { env, payload, requests };
}
const page = (data: unknown[]) => ({
  status: 200, body: { meta: { total_items: data.length, total_pages: 1, page_number: 1, page_size: 100, api_request_id: 'req' }, response_type: 'array', data },
});
const livePayments = [
  { id: CHARGE, payment_type: 'charge', status: 'paid', amount: 1000, currency: 'USD', funding_ids: ['fe_a'], created_at: '2026-12-01T00:00:00Z' },
  { id: PAYOUT, payment_type: 'payout', status: 'pending', amount: 500, currency: 'USD', created_at: '2026-12-01T00:00:00Z' },
];

test('the bundled CLI reports an empty store as never synced, a dry run changes nothing, and a refresh makes it complete', async t => {
  const { env, payload, requests } = await api(t, path => page(path.includes('funding')
    ? [{ id: 'fe_a', status: 'paid', direction: 'deposit', amount: 1000, created_at: '2026-12-01T00:00:00Z' }] : livePayments));
  const empty = await executeReconcileForWorkbench(payload, env);
  assert.equal(empty.code, 0, empty.lines.join('\n'));
  assert.deepEqual([empty.definitive, empty.summary?.status], [false, 'never-synced']);
  assert.deepEqual(empty.groups, []);
  assert.doesNotMatch(reconcileResultLines(empty).join('\n'), /total 0/);

  const dry = await executeReconcileSyncForWorkbench({ ...payload, dryRun: true }, env);
  assert.equal(dry.code, 0);
  assert.equal(dry.partialFailure, undefined);
  const dryRun = reconcileResultLines(dry).join('\n');
  assert.match(dryRun, /payments: dry run[\s\S]*GET http:\/\/127\.0\.0\.1/);
  assert.doesNotMatch(dryRun, /sk_test|st_synthetic/);
  assert.deepEqual(requests, []);

  const sync = await executeReconcileSyncForWorkbench(payload, env);
  assert.deepEqual([sync.code, sync.partialFailure], [0, undefined], sync.lines.join('\n'));
  assert.deepEqual(requests.sort(), ['GET /v1/funding_events acct_a', 'GET /v1/payments acct_a']);
  const complete = await executeReconcileForWorkbench(payload, env);
  assert.equal(complete.definitive, true, reconcileResultLines(complete).join('\n'));
  assert.match(reconcileResultLines(complete).join('\n'), /Funding event fe_a[\s\S]*Matched: 1 payment, total 1000[\s\S]*Outstanding[^\n]*: 1 payment, total 500/);

  const missing = await executeReconcileForWorkbench({ ...payload, mode: 'funding-event', fundingEventId: 'fe_missing' }, env);
  assert.deepEqual([missing.summary?.status, missing.definitive], ['partial', false]);
  assert.match(reconcileResultLines(missing).join('\n'), /Funding amount: unknown[\s\S]*Matched \(partial, unverified\): 0 payments/);

  const other = await executeReconcileForWorkbench({ ...payload, accountId: 'acct_b' }, env);
  assert.equal(other.summary?.status, 'never-synced', 'another account never sees these records');
});

test('the bundled CLI keeps totals partial when Straddle denies funding events', async t => {
  const { env, payload } = await api(t, path => path.includes('funding') ? { status: 403, body: { error: { detail: 'forbidden' } } } : page(livePayments));
  const sync = await executeReconcileSyncForWorkbench(payload, env);
  assert.deepEqual([sync.code, sync.partialFailure], [0, true]);
  assert.match(sync.warnings!.join('\n'), /funding-events: access denied \(HTTP 403/);
  const result = await executeReconcileForWorkbench(payload, env);
  assert.equal(result.definitive, false);
  assert.ok(result.summary?.resources.some(({ resource, status }) => resource === 'funding_events' && status === 'denied'));
  assert.match(reconcileResultLines(result).join('\n'), /Funding amount: unknown[\s\S]*Refresh command: /);
  assert.ok(result.groups!.some(({ amount }) => amount === undefined), 'an event without a record has no amount, not zero');
});
