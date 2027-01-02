import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readPlatformScope } from '../src/investigate.ts';
import type { ReconcileViewContext } from '../src/reconcile-tui.ts';
import { previewReconcileForWorkbench, previewReconcileSyncForWorkbench } from '../src/reconcile.ts';
import type { WorkbenchHostOptions } from '../src/workbench/types.ts';
import { bucket, charge, CHARGE, deposit, fixture, full, payout, PAYOUT, provenance, synced, SYNC_OK, unsynced, type Reply } from './reconcile-cli.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS, type FrameHarness, type ViewportSize } from './tui-frame.ts';

const ROOT = join(import.meta.dirname, '..');
const rich = tuiTestOptions(60_000);
const SIZES: readonly ViewportSize[] = [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium];
const PAYMENTS_PAGE = 'https://dashboard.straddle.com/payments';

// ---------- What the CLI reads, and what a sync prints ----------

const CAPPED = full({ provenance: unsynced('capped', 'max_pages_cap_hit') });
const NEVER = {
  funding_events: [], outstanding: bucket(), provenance: provenance({
    complete: false, incomplete_reasons: ['payments: never_synced', 'funding_events: never_synced'],
    warnings: ['No sync recorded for payments.', 'No sync recorded for funding_events.'],
    resources: ['payments', 'funding_events'].map(resource =>
      ({ resource, last_synced_at: null, status: 'never_synced', complete: false, total_count: 0, reason: 'never_synced' })),
  }),
};
const DENIED_SYNC = [
  { event: 'sync_complete', resource: 'payments', total: 3 },
  { event: 'sync_warning', resource: 'funding-events', status: 403, reason: 'forbidden', message: 'no access' },
  { event: 'sync_summary', total_records: 3, resources: 2, success: 1, warned: 1, errored: 0 },
].map(event => JSON.stringify(event)).join('\n');

// ---------- The Workbench, over the real core and a stand-in CLI ----------

interface Mount extends Partial<WorkbenchHostOptions> {
  // What each read and each sync prints, in order.
  readonly stores?: readonly unknown[];
  readonly syncs?: readonly Reply[];
  readonly platform?: string;
}

async function mount(t: TestContext, { stores = [full()], syncs = [{ stdout: SYNC_OK }], platform, ...host }: Mount = {}, size: ViewportSize = VIEWPORTS.medium, mono = false) {
  const { createShellOptions } = await import('../src/tui-shell.ts');
  const { createWorkbenchController } = await import('../src/workbench/shell.ts');
  const f = fixture(t, platform);
  f.respond({ reconcile: stores.map(stdout => ({ stdout })), sync: [...syncs] });
  const opened: string[] = [];
  const running = new Set<Promise<unknown>>();
  const track = <T>(run: Promise<T>) => {
    running.add(run);
    void run.finally(() => running.delete(run)).catch(() => { });
    return run;
  };
  const opts: WorkbenchHostOptions = {
    cwd: ROOT, env: f.env, ask: async () => null, run: async () => { }, detectAgents: async () => [],
    platformScope: () => readPlatformScope(f.env),
    previewReconcile: request => previewReconcileForWorkbench(request, f.env),
    executeReconcile: (payload, signal) => f.read(payload, signal),
    previewReconcileSync: request => previewReconcileSyncForWorkbench(request, f.env),
    executeReconcileSync: (payload, signal) => f.sync(payload, signal),
    openUrl: url => { opened.push(url); },
    ...host,
  };
  const ctrl = createWorkbenchController({
    ...opts, executeReconcile: (...args) => track(opts.executeReconcile(...args)), executeReconcileSync: (...args) => track(opts.executeReconcileSync(...args)),
  }, { mono });
  const h = await createFrameHarness({
    ...createShellOptions({
      mono, view: frame => ctrl.view(frame), keys: (key, frame) => ctrl.keys(key, frame),
      getActiveTab: () => ctrl.getActiveTab(), setActiveTab: next => ctrl.setActiveTab(next), onToggleInspector: frame => ctrl.toggleInspector(frame),
    }),
    ...size, mono,
  });
  // Lets an answered read or sync, and the read after a sync, reach the screen.
  const arrive = async () => {
    while (running.size) {
      await Promise.allSettled(running);
      await new Promise(setImmediate);
    }
    h.redraw();
  };
  return { h, ctrl, f, opened, arrive, ran: () => f.calls().map(({ args }) => args.filter(arg => arg !== '--json' && arg !== '--no-input').join(' ')) };
}

const press = (h: FrameHarness, ...keys: readonly string[]) => { for (const key of keys) h.press(key); };
const flat = (h: FrameHarness) => h.text().replace(/[│┃─╭╮╰╯\n]/g, ' ').replace(/\s+/g, ' ');

const OPEN = ['i', 'enter'];
const APPROVE = ['l', 'down', 'enter'];

// From Home to the report of one approved reconcile.
async function reconciled(t: TestContext, opts: Mount = {}, size?: ViewportSize, mono?: boolean) {
  const mounted = await mount(t, opts, size, mono);
  press(mounted.h, ...OPEN, ...APPROVE);
  await mounted.arrive();
  return mounted;
}

test('Reconcile opens from its playbook, and Esc returns to the playbooks', rich, async t => {
  let scopeReads = 0;
  const { h, ctrl, ran } = await mount(t, { platformScope: () => { scopeReads += 1; return { integrationType: 'direct' }; } });
  assert.equal(scopeReads, 0, 'Home reads no account scope');
  press(h, ...OPEN);
  assert.ok(scopeReads > 0);
  h.assertContains('L Preview');
  h.assertContains('Esc Playbooks');
  h.assertAbsent('Account ID');
  press(h, 'escape');
  h.assertContains('Check payment progress');
  h.assertContains('Esc Home');
  press(h, 'escape');
  assert.equal(ctrl.getActiveTab(), 'Home');
  assert.deepEqual(ran(), []);
});

test('the palette opens Reconcile over its playbook, in Production too', rich, async t => {
  const { h, ctrl, f, ran } = await mount(t);
  delete f.env.STRADDLE_API_KEY;
  press(h, 'f10', 'down', 'enter', 'ctrl+p');
  h.type('reconcile');
  h.assertContains('▎Reconcile a deposit');
  press(h, 'enter', 'l');
  h.assertContains('Reconcile Production payments');
  press(h, 'escape', 'escape');
  assert.equal(ctrl.getActiveTab(), 'Investigate');
  h.assertContains('Check payment progress');
  assert.deepEqual(ran(), []);
});

test('the reconcile approval names what it reads and may write, starts on Cancel, and runs exactly that command', rich, async t => {
  for (const [form, platform, args] of [
    [['l'], 'account', ''],
    [['down', 'l'], 'account', ' --outstanding'],
    [['down', 'down', 'enter', 'type fe_1', 'enter'], 'account', ' --funding-event fe_1'],
    [['enter', 'type acct_9', 'enter'], 'saas', ' --account acct_9'],
    [['enter', 'down', 'down', 'enter', 'type acct_7', 'enter'], '', ' --account acct_7'],
  ] as const) {
    const account = args.split('--account ')[1];
    const { h, arrive, ran } = await mount(t, {
      platform: platform && `integration_type = '${platform}'\n`, stores: [full({ provenance: provenance({}, { acting_account: account ?? null }) })],
    });
    const namesAccount = () => {
      if (account) assert.match(flat(h), new RegExp(`Account:? ${account}`));
      else assert.doesNotMatch(flat(h), /\bDirect\b|another|Account:? /);
    };
    press(h, ...OPEN);
    for (const step of form) step.startsWith('type ') ? h.type(step.slice(5)) : h.press(step);
    for (const fact of [join('~', '.local', 'share', 'straddle', 'data.db'), 'May create, upgrade', 'owner-only (0600)', `straddle reconcile --json --no-input${args}`]) h.assertContains(fact);
    namesAccount();
    press(h, 'enter');
    h.assertAbsent('owner-only (0600)');
    assert.deepEqual(ran(), [], 'Cancel is preselected');
    if (h.focused().endsWith('/field')) press(h, 'enter');
    else press(h, 'l');
    press(h, 'down', 'enter');
    await arrive();
    assert.deepEqual(ran(), [`reconcile${args}`]);
    h.press('f7');
    h.assertContains('Inspector');
    namesAccount();
  }
});

test('an approval against a loopback host names it, and so does the Inspector of its result', rich, async t => {
  const host = 'http://127.0.0.1:8080';
  const { h, f, arrive } = await mount(t, { stores: [full({ provenance: provenance({}, { environment: host }) })] });
  f.env.STRADDLE_BASE_URL = host;
  press(h, ...OPEN, 'l');
  h.assertContains(host);
  press(h, 'down', 'enter');
  await arrive();
  press(h, 'f7');
  h.assertContains(`Host: ${host}`);
});

test('a missing ID, a broken setup and a refused preview are named in the form, and nothing runs', rich, async t => {
  const platform = await mount(t, { platform: "integration_type = 'saas'\ncurrent_account = 'acct_saved'\n" });
  press(platform.h, ...OPEN, 'down', 'down', 'l');
  platform.h.assertContains('× Enter the funding event ID.');
  platform.h.assertAbsent('acct_saved');
  platform.h.type('fe_1');
  platform.h.assertAbsent('×');
  press(platform.h, 'tab', 'enter');
  platform.h.assertContains('× Enter the embedded account ID.');
  assert.equal(platform.h.focused(), 'reconcile-account/field');

  const broken = await mount(t, { platform: 'nonsense\n' });
  press(broken.h, ...OPEN, 'l');
  broken.h.assertContains('× Cannot determine account scope from platform.toml.');

  const refused = await mount(t);
  refused.f.env.STRADDLE_API_KEY = 'sk_live_synthetic';
  press(refused.h, ...OPEN, 'l');
  refused.h.assertContains('× STRADDLE_API_KEY must be a Sandbox key');

  for (const { h, ran } of [platform, broken, refused]) {
    h.assertAbsent('owner-only (0600)');
    assert.deepEqual(ran(), []);
  }
});

test('only a definitive result reads as complete, and any other table heads its totals as matched so far', rich, async t => {
  const complete = await reconciled(t);
  complete.h.assertContains('✓ Complete');
  assert.match(complete.h.text(), /fe_a +deposit +paid +1 +\$10\.00 +\$10\.00 *\n +Outstanding +— +— +1 +— +\$5\.00 *\n/);
  assert.match(complete.h.text(), / Matched +Amount/);
  for (const doubt of ['nverified', '!', 'so far']) complete.h.assertAbsent(doubt);

  const stale = full({ provenance: provenance({ resources: [synced('payments'), { ...synced('funding_events'), last_synced_at: '2026-01-01T00:00:00Z' }] }) });
  for (const [store, problem] of [
    [CAPPED, 'Funding events did not finish syncing'],
    [full({ provenance: unsynced('denied', 'forbidden') }), 'Straddle denied access to funding events'],
    [stale, 'Funding events last synced more than 24 hours ago'],
    [full({ provenance: provenance({ hidden_legacy_records: 4 }) }), '4 older records'],
  ] as const) {
    const { h } = await reconciled(t, { stores: [store] });
    for (const part of ['! Partial', 'nverified', problem]) h.assertContains(part);
    assert.match(h.text(), /fe_a +deposit +paid +1 +\$10\.00 +\$10\.00 *\n +Outstanding +— +— +1 +— +\$5\.00 *\n/);
    h.assertAbsent('✓');
    for (const key of ['end', 'enter']) {
      press(h, key);
      h.assertContains('! Partial, unverified');
      assert.match(h.text(), / Matched so far +Amount/);
      assert.doesNotMatch(h.text(), /Matched(?! so far)/, 'the plain header is for a definitive result');
    }
  }

  const never = await reconciled(t, { stores: [NEVER] });
  never.h.assertContains('! Nothing synced yet');
  never.h.assertAbsent('$');
  never.h.assertAbsent('never synced');
  const hidden = await reconciled(t, { stores: [{ ...NEVER, provenance: { ...NEVER.provenance, hidden_legacy_records: 4 } }] });
  hidden.h.assertContains('! Nothing synced yet');
  hidden.h.assertContains('4 older records are hidden and not counted');

  const mismatch = await reconciled(t, { stores: [full({ provenance: provenance({}, { environment: 'https://production.straddle.com' }) })] });
  const changed = await reconciled(t, { stores: [{ totals: 1000 }] });
  const thrown = await reconciled(t, { executeReconcile: async () => { throw new Error('spawn failed'); } });
  for (const [{ h }, reason] of [[mismatch, 'different environment or account'], [changed, 'no valid `provenance`'], [thrown, 'spawn failed']] as const) {
    h.assertContains('× Reconcile did not finish');
    h.assertContains(reason);
    h.assertAbsent('$');
  }
  for (const { h } of [never, mismatch, changed, thrown]) h.assertAbsent('✓');
});

// ---------- The records ----------

const uuid = (n: number) => `0195f2a8-7c31-7d42-9b1e-${String(n).padStart(12, '0')}`;
const payments = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ ...charge, id: uuid(from + i), status: i % 2 ? 'watchtower_review' : 'paid', amount: 1_234_500 + i }));

test('a partial store shows every funding event and amount at 80x24, and an event without a record is unknown, not zero', rich, async t => {
  const missing = { funding_event_id: uuid(3), funding_amount: 0, ...bucket(...payments(30, 1)) };
  const events = [deposit(uuid(1), ...payments(10, 2)), deposit(uuid(2), ...payments(20, 1)), missing];
  const { h } = await reconciled(t, { stores: [full({ funding_events: events, provenance: unsynced('capped', 'max_pages_cap_hit') })] }, VIEWPORTS.standard);
  assert.deepEqual([uuid(1), uuid(2), uuid(3), 'Outstanding'].map(id => h.screen().find(line => line.includes(id))?.trim().split(/ {2,}/).slice(-3)), [
    ['2', '$24,690.01', '$10.00'], ['1', '$12,345.00', '$10.00'], ['1', '$12,345.00', 'Unknown'], ['1', '—', '$5.00'],
  ]);
  h.assertAbsent('$0.00');
});

test('Enter opens the payments of a funding event, O opens the payment, and Esc goes back to the same row', rich, async t => {
  const plain = { ...charge, id: 'ch_plain', status: 'on_hold' };
  const store = full({ funding_events: [deposit('fe_a', charge), deposit('fe_b', charge, plain)] });
  const { h, opened } = await reconciled(t, { stores: [store] });
  h.assertContains("1 payment is in several events, so don't add up totals");
  const second = h.find('fe_b')!;
  h.click(second.x, second.y);
  h.assertContains('▎fe_b');
  h.assertContains('fe_a');
  press(h, 'enter');
  h.assertContains('Esc Funding events');
  assert.match(h.text(), / fe_b +deposit +paid +2 +\$20\.00 +\$10\.00/, 'both totals stay above the payments');
  h.assertAbsent('fe_a');
  assert.match(h.text(), new RegExp(`▎${CHARGE} +charge +paid +Yes +\\$10\\.00`), 'a payment two events count is flagged');
  assert.match(h.text(), /ch_plain +charge +on_hold +\$10\.00/);
  press(h, 'o', 'down', 'o');
  assert.deepEqual(opened, [`https://dashboard.straddle.com/charges/${CHARGE}`, PAYMENTS_PAGE], 'a payment without a page of its own opens the list');
  press(h, 'escape');
  h.assertContains('▎fe_b');
  h.assertContains('fe_a');
  h.assertContains('Esc Playbooks');
  press(h, 'down', 'enter');
  assert.match(h.text(), new RegExp(`Outstanding[\\s\\S]*${PAYOUT} +payout +pending +\\$5\\.00`));
  press(h, 'escape', 'escape');
  h.assertContains('Check payment progress');
});

test('a 50-event store and a 200-payment event scroll to their last record', rich, async t => {
  const events = Array.from({ length: 50 }, (_, i) => deposit(uuid(i), ...payments(1000 + i, 1)));
  for (const size of SIZES) {
    const { h } = await reconciled(t, { stores: [full({ funding_events: events })] }, size);
    h.assertContains('1 of 51');
    press(h, 'end');
    h.assertContains('▎Outstanding');
    h.assertContains('51 of 51');
    press(h, 'up');
    h.assertContains(uuid(49).slice(-8));
    h.assertContains('$12,345.00');

    const one = await mount(t, { stores: [{ ...deposit(uuid(7), ...payments(0, 200)), provenance: provenance() }] }, size);
    press(one.h, ...OPEN, 'down', 'down', 'enter');
    one.h.type(uuid(7));
    press(one.h, 'enter', 'down', 'enter');
    await one.arrive();
    one.h.assertContains('1 of 200');
    one.h.assertContains('Esc Playbooks');
    press(one.h, 'end');
    one.h.assertContains(uuid(199).slice(-8));
    one.h.assertContains('$12,346.99');
    press(one.h, 'escape');
    one.h.assertContains('Check payment progress');
  }
});

test('outstanding payments open as payments, and a result with no records says so', rich, async t => {
  const { h, arrive } = await mount(t, { stores: [{ ...bucket(charge, payout), provenance: provenance() }] });
  press(h, ...OPEN, 'down', ...APPROVE);
  await arrive();
  assert.match(h.text(), new RegExp(`Outstanding[^\\n]*2 +— +\\$15\\.00[\\s\\S]*${CHARGE}[\\s\\S]*${PAYOUT}`));

  const empty = await reconciled(t, { stores: [full({ funding_events: [], outstanding: bucket() })] });
  empty.h.assertContains('✓ Complete');
  empty.h.assertContains('No payments or funding events');
  empty.h.assertAbsent('$');
});

test('one problem the CLI reports three times is one sentence on the screen', rich, async t => {
  const both = ['payments', 'funding_events'];
  const capped = provenance({
    complete: false, incomplete_reasons: both.map(name => `${name}: max_pages_cap_hit`), warnings: both.map(name => `${name} sync: capped (max_pages_cap_hit).`),
    resources: both.map(name => ({ ...synced(name), status: 'capped', complete: false, reason: 'max_pages_cap_hit' })),
  });
  const { h } = await reconciled(t, { stores: [full({ provenance: capped })] });
  h.assertContains('Payments and funding events did not finish syncing');
  assert.equal(h.text().match(/syncing/g)?.length, 1);
  h.assertAbsent('max_pages_cap_hit');

  const other = await reconciled(t, { stores: [full({ provenance: { ...capped, warnings: [...capped.warnings as string[], 'Store schema is newer than this CLI.'] } })] });
  other.h.assertContains('Store schema is newer than this CLI.');

  const noReason = provenance({
    complete: false, incomplete_reasons: ['payments: error'], warnings: ['payments sync: error (error).'],
    resources: [{ resource: 'payments', status: 'error' }, synced('funding_events')],
  });
  const failed = await reconciled(t, { stores: [full({ provenance: noReason })] });
  failed.h.assertContains('Payments failed to sync');
  failed.h.assertAbsent('payments: error');
});

// The Inspector beside the report, as one line of text.
const beside = (h: FrameHarness) => h.screen().map(line => line.split('│')[1] ?? '').join(' ').replace(/[┃\s]+/g, ' ');

// The view in a full-screen host, which draws its Inspector beside it.
async function inspected(t: TestContext, stores: readonly unknown[], size: ViewportSize = { columns: 140, rows: 46 }) {
  const { createViewScreen } = await import('../src/interactive-host.ts');
  const { createReconcileView } = await import('../src/reconcile-tui.ts');
  const f = fixture(t);
  f.respond({ reconcile: stores.map(stdout => ({ stdout })) });
  let reading: Promise<unknown> | undefined;
  const ctx: ReconcileViewContext = {
    mono: false, environment: 'sandbox', scope: { integrationType: 'direct' }, openDashboard() { },
    preview: request => previewReconcileForWorkbench(request, f.env), execute: (request, signal) => { const run = f.read(request, signal); reading = run; return run; },
    previewSync: request => previewReconcileSyncForWorkbench(request, f.env), executeSync: (request, signal) => f.sync(request, signal),
  };
  const h = await createFrameHarness({
    ...createViewScreen({ view: createReconcileView(), title: 'Reconcile', mono: false, enter: 'Next', keys: { l: 'Preview' }, context: () => ctx, cancel() { } }), ...size,
  });
  press(h, ...APPROVE);
  await reading;
  await new Promise(setImmediate);
  h.redraw();
  return { h, f };
}

test('the Inspector names the scope, the sync times, the store, the command and every CLI warning', rich, async t => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const resources = [{ ...synced('payments'), last_synced_at: '2026-12-31T18:04:11Z' }, { ...synced('funding_events'), status: 'capped', reason: 'max_pages_cap_hit' }];
  const store = full({ provenance: provenance({ complete: false, resources, warnings: ['funding_events sync: capped (max_pages_cap_hit).'] }, { profile: 'work' }) });
  const { h } = await inspected(t, [store]);
  const seen = beside(h);
  for (const fact of [
    'Dec 31, 2026, 13:04', 'max_pages_cap_hit', 'Profile: work', join('~', '.local', 'share', 'straddle', 'data.db'),
    'Event ID at the last sync, not live', 'straddle reconcile --json --no-input',
    'funding_events sync: capped (max_pages_cap_hit).', PAYMENTS_PAGE,
  ]) assert.ok(seen.includes(fact), `${fact}\n${h.text()}`);
});

test('the Inspector groups its facts, leaves out what goes without saying, and breaks a link only after a slash', rich, async t => {
  const store = full({ funding_events: [deposit(uuid(1), ...payments(10, 1))], provenance: unsynced('capped', 'max_pages_cap_hit') });
  const { h } = await reconciled(t, { stores: [store] });
  press(h, 'f7', 'enter');
  const rows = () => h.screen().slice(5, -1).map(line => line.split('│')[1]!.replace('┃', '').trim());
  const [record, sync, source, warnings] = rows().join('\n').trim().split(/\n{2,}/).map(group => group.split('\n'));
  assert.deepEqual(record!.slice(-3), ['https://dashboard.straddle.com/', 'charges/', uuid(10)]);
  assert.match(sync!.join(' '), /^Payments sync: .*Funding events sync: Capped.*Matched by: /);
  assert.match(source!.join(' '), /^Store: .*Ran: straddle reconcile/);
  assert.equal(warnings![0], 'CLI warnings');
  for (const silent of ['None', 'Environment', 'Host', 'Account:']) h.assertAbsent(silent);

  press(h, 'f10', 'down', 'enter');
  assert.match(rows().join(' '), /Environment: Sandbox/, 'a shell set to Production does not rename the approved environment');
});

test('the Inspector gives the whole ID and the columns a narrow table leaves out', rich, async t => {
  const { h } = await inspected(t, [full({ funding_events: [deposit(uuid(1), ...payments(10, 1))] })], { columns: 48, rows: 24 });
  h.assertAbsent(uuid(1));
  press(h, 'f7');
  const seen = flat(h);
  for (const fact of [uuid(1), 'deposit', 'paid']) assert.ok(seen.includes(fact), `${fact}\n${h.text()}`);
  press(h, 'f7', 'enter');
  h.assertAbsent(uuid(10));
  press(h, 'f7');
  h.assertContains(uuid(10));
});

test('the Inspector keeps both records when a single funding event opens directly on its payments', rich, async t => {
  const event = { ...deposit(uuid(1), ...payments(10, 2)), status: 'pending', provenance: provenance() };
  const { h, arrive } = await mount(t, { stores: [event] }, { columns: 48, rows: 24 });
  press(h, ...OPEN, 'down', 'down', 'enter');
  h.type(uuid(1));
  press(h, 'enter', 'down', 'enter');
  await arrive();
  press(h, 'down', 'f7');
  const seen = flat(h);
  for (const fact of [uuid(1), 'Direction: deposit', 'Event status: pending', 'Payments: 2', uuid(11), 'Type: charge', 'Payment status: watchtower_review']) {
    assert.ok(seen.includes(fact), `${fact}\n${h.text()}`);
  }
});

test('F7 during Reconcile shows its Inspector in the Workbench, and the keys go back to the table after', rich, async t => {
  const store = { ...CAPPED, provenance: provenance({ complete: false, resources: [synced('payments'), { ...synced('funding_events'), status: 'capped', reason: 'max_pages_cap_hit' }] }) };
  for (const size of [VIEWPORTS.standard, VIEWPORTS.medium]) {
    const { h } = await reconciled(t, { stores: [store] }, size);
    press(h, 'f7');
    // It is beside the table at 120 columns, and over it at 80.
    const seen = size === VIEWPORTS.medium ? beside(h) : flat(h);
    for (const fact of [
      /Inspector · Reconcile payments/, /Payments sync:? Complete, \w+ \d+, \d{4}, \d\d:\d\d/, /Funding events sync:? Capped \(max_pages_cap_hit\), \w+ \d+, \d{4}, \d\d:\d\d/,
      /Store:? ~\S+data\.db/, /Ran:? straddle reconcile --json --no-input/,
    ]) assert.match(seen, fact);
    press(h, 'f7', 'down', 'enter');
    h.assertContains('Esc Funding events');
    h.assertContains('Outstanding');
  }
});

test('when no browser opens, the footer points to the whole payment link in F7', rich, async t => {
  const { h } = await reconciled(t, { openUrl: () => false }, VIEWPORTS.standard);
  press(h, 'enter', 'o');
  h.assertContains('No browser opened. F7 shows the link.');
  press(h, 'f7');
  assert.ok(flat(h).includes(`https://dashboard.straddle.com/charges/ ${CHARGE}`));
  press(h, 'f7');
  h.resizeSweep([VIEWPORTS.tiny], () => {
    press(h, 'o');
    h.assertContains('No browser. F7 URL');
  });
});

test('a single charge is not the Dashboard target for an empty outstanding group', rich, async t => {
  const { h, opened } = await reconciled(t, { stores: [full({ outstanding: bucket() })] });
  press(h, 'o', 'enter', 'o', 'escape', 'down', 'enter', 'o', 'f7');
  assert.deepEqual(opened, [PAYMENTS_PAGE, `https://dashboard.straddle.com/charges/${CHARGE}`, PAYMENTS_PAGE]);
  assert.ok(beside(h).replaceAll(' ', '').includes(PAYMENTS_PAGE));
});

test('refreshing needs its own approval, then reconciles the same target again', rich, async t => {
  const { h, arrive, ran } = await reconciled(t, { stores: [CAPPED, full()] });
  assert.deepEqual(ran(), ['reconcile'], 'approving the read never starts a sync');
  press(h, 'y');
  assert.match(flat(h), /Every payment and funding event.*~\S+data\.db Runs:? straddle sync --resources payments,funding-events --full --max-pages 0/);
  press(h, 'enter');
  assert.deepEqual(ran(), ['reconcile'], 'Cancel is preselected');
  h.assertContains('! Partial');

  press(h, 'f10', 'down', 'enter');
  assert.match(h.text(), /Sandbox.*! Partial/, 'the approved environment stays on its result');
  press(h, 'y');
  h.assertContains('Refresh Sandbox records');
  press(h, 'down', 'enter');
  await arrive();
  assert.deepEqual(ran(), ['reconcile', 'sync --resources payments,funding-events --full --max-pages 0', 'reconcile']);
  assert.match(h.text(), /Sandbox.*✓ Complete/);
});

test('a platform refresh keeps the approved embedded account, not the saved one', rich, async t => {
  const account = uuid(7);
  const store = (complete: boolean) => full({ provenance: provenance({ complete }, { acting_account: account }) });
  const { h, arrive, ran } = await mount(t, { platform: "integration_type = 'saas'\ncurrent_account = 'acct_saved'\n", stores: [store(false), store(true)] }, VIEWPORTS.standard);
  press(h, ...OPEN, 'enter');
  h.type(account);
  press(h, 'enter');
  assert.ok(flat(h).includes(`Account ${account}`), h.text());
  press(h, 'down', 'enter');
  await arrive();
  press(h, 'y');
  assert.ok(flat(h).includes(`Account ${account}`), h.text());
  press(h, 'down', 'enter');
  await arrive();
  assert.deepEqual(ran(), [`reconcile --account ${account}`, `sync --resources payments,funding-events --full --max-pages 0 --account ${account}`, `reconcile --account ${account}`]);
  h.assertContains('✓ Complete');
  press(h, 'f10', 'down', 'enter', 'enter', 'o');
  h.assertContains(`Select Sandbox · ${account}`);
  press(h, 'f7');
  assert.ok(flat(h).includes(`Select Sandbox and account ${account} in the Dashboard.`), h.text());
});

test('a refresh that fails or leaves something out is shown before anything is reconciled again', rich, async t => {
  for (const [sync, title, problem] of [
    [{ stdout: DENIED_SYNC }, '! Partial refresh', 'Straddle denied access to funding events'],
    [{ stderr: 'Error: disk is full', code: 1 }, '× Refresh did not finish', 'disk is full'],
  ] as const) {
    const { h, arrive, ran } = await reconciled(t, { stores: [CAPPED, full()], syncs: [sync] });
    press(h, 'y', 'down', 'enter');
    await arrive();
    for (const part of ['Sandbox', title, problem]) h.assertContains(part);
    assert.equal(ran().length, 2);
    press(h, 'r');
    await arrive();
    assert.equal(ran()[2], 'reconcile');
    h.assertContains('! Partial');
    h.assertContains('The refresh did not finish');
  }

  const refused = await reconciled(t, { stores: [CAPPED] });
  refused.f.env.STRADDLE_API_KEY = 'sk_live_synthetic';
  press(refused.h, 'y');
  refused.h.assertContains('× Refresh did not finish');
  refused.h.assertContains('STRADDLE_API_KEY must be a Sandbox key');
  assert.deepEqual(refused.ran(), ['reconcile']);
});

test('Esc stops a running sync and says so, and leaving Wizard stops a running read', rich, async t => {
  const { h, f, arrive, ran } = await reconciled(t, { stores: [CAPPED] });
  writeFileSync(f.cli.path, `#!${process.execPath}\nsetTimeout(() => { }, 60_000);\n`);
  press(h, 'y', 'down', 'enter');
  h.assertContains('Sandbox');
  h.assertContains('Esc Stop');
  press(h, 'escape');
  await arrive();
  h.assertContains('Records already written stay in the local store.');
  assert.deepEqual(ran(), ['reconcile']);

  let reading: AbortSignal | undefined;
  const leaving = await mount(t, { executeReconcile: (_, signal) => { reading = signal; return new Promise(() => { }); } });
  press(leaving.h, ...OPEN, ...APPROVE);
  leaving.ctrl.setActiveTab('Home');
  leaving.h.press('i');
  leaving.h.assertContains('Reconciling Sandbox payments…');
  assert.equal(reading?.aborted, false);
  leaving.ctrl.dispose();
  assert.equal(reading?.aborted, true);
});

test('Home I reopens the playbooks after a report, and Enter starts a new reconcile', rich, async t => {
  const { h, ctrl, ran } = await reconciled(t);
  h.assertContains('✓ Complete');
  ctrl.setActiveTab('Home');
  press(h, 'i');
  h.assertContains('Check payment progress');
  press(h, 'enter');
  h.assertContains('L Preview');
  assert.equal(ran().length, 1);
});

test('the report opens its Dashboard link and starts over with the same form', rich, async t => {
  const { h, opened, ran } = await reconciled(t);
  press(h, 'o');
  assert.deepEqual(opened, [PAYMENTS_PAGE]);
  h.assertContains('Select Sandbox · matching account');
  press(h, 'n');
  h.assertContains('L Preview');
  assert.equal(h.focused(), 'reconcile-mode/content');
  assert.equal(ran().length, 1);

  const failed = await reconciled(t, { stores: ['not JSON'] });
  failed.h.assertAbsent('O Dashboard');
  press(failed.h, 'o');
  assert.deepEqual(failed.opened, []);
});

test('every Reconcile state fits from 40x12 to 120x34, in color and without it', rich, async t => {
  const states: readonly { readonly keys: readonly string[]; readonly mount?: Mount; readonly shows: readonly string[] }[] = [
    { keys: [...OPEN, 'down', 'down', 'tab', 'tab', 'down', 'l'], mount: { platform: '' }, shows: ['One funding event', 'Event ID', 'Platform (SaaS)', 'Account ID', '× Enter the funding', 'L Preview'] },
    { keys: [...OPEN, 'l'], shows: ['Reads', 'data.db', 'owner-only (0600)', 'Cancel', 'Reconcile'] },
    { keys: [...OPEN, ...APPROVE], mount: { stores: [CAPPED] }, shows: ['Sandbox', '! Partial', 'did not finish', 'fe_a', 'Matched so far', '$10.00', 'Y Refresh', 'O ', 'N New', 'Esc Playbooks'] },
    { keys: [...OPEN, ...APPROVE, 'enter'], mount: { stores: [CAPPED] }, shows: ['Sandbox', '! Partial', 'Matched so far', 'Payment', CHARGE.slice(-12), '$10.00', 'Y Refresh', 'Esc Funding events'] },
    { keys: [...OPEN, ...APPROVE, 'y'], mount: { stores: [CAPPED] }, shows: ['Downloads', 'Saves to', 'data.db', 'Cancel', 'Refresh'] },
    { keys: [...OPEN, ...APPROVE, 'y', 'down', 'enter'], mount: { stores: [CAPPED], syncs: [{ stdout: DENIED_SYNC }] }, shows: ['! Partial refresh', 'Straddle denied access', 'R Reconcile', 'Y Refresh'] },
  ];
  for (const mono of [false, true]) {
    for (const { keys, mount: opts, shows } of states) {
      const { h, arrive } = await mount(t, opts, VIEWPORTS.medium, mono);
      for (const key of keys) {
        h.press(key);
        await arrive();
      }
      h.resizeSweep(SIZES, ({ columns, rows }) => {
        h.advance(200);
        for (const part of shows) h.assertContains(part);
        if (mono) {
          h.assertMonoClean();
          return;
        }
        for (let y = 0; y < rows; y++) assert.ok(h.rowCells(y).every(({ bg }) => bg !== 'default'), `row ${y} at ${columns}x${rows}\n${h.text()}`);
      });
    }
  }
});

test('the reconcile core and its host load where tui is missing', () => {
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name === 'tui' || name.startsWith('tui/')) throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
      return next(name, context);
    } });
    const { Workspace } = await import('./src/preview.ts');
    await import('./src/workbench/types.ts');
    const workspace = new Workspace({ show() { }, release() { }, async runWorkbench(host) {
      const preview = host.previewReconcile({ environment: 'sandbox', mode: 'all', integrationType: 'direct' });
      console.log(preview.ok && preview.command.startsWith('straddle reconcile'));
      return 0;
    } });
    await workspace.home({ repo: '.', env: { HOME: '/no-such-home', USERPROFILE: '/no-such-home' } }, async () => { });`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(stdout.trim(), 'true', stderr);
});
