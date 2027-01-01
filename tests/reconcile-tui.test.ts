import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readPlatformScope } from '../src/investigate.ts';
import type { ReconcileViewContext } from '../src/reconcile-tui.ts';
import { previewReconcileForWorkbench, previewReconcileSyncForWorkbench } from '../src/reconcile.ts';
import type { WorkbenchHostOptions } from '../src/workbench/types.ts';
import { bucket, CHARGE, fixture, full, provenance, synced, SYNC_OK, unsynced, type Reply } from './reconcile-cli.ts';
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
    const { h, arrive, ran } = await mount(t, { platform: platform && `integration_type = '${platform}'\n` });
    press(h, ...OPEN);
    for (const step of form) step.startsWith('type ') ? h.type(step.slice(5)) : h.press(step);
    for (const fact of [join('~', '.local', 'share', 'straddle', 'data.db'), 'May create or upgrade this file', `straddle reconcile --json --no-input${args}`]) h.assertContains(fact);
    assert.equal(h.contains("another Direct account's records"), platform === 'account');
    press(h, 'enter');
    h.assertAbsent('May create or upgrade');
    assert.deepEqual(ran(), [], 'Cancel is preselected');
    if (h.focused().endsWith('/field')) press(h, 'enter');
    else press(h, 'l');
    press(h, 'down', 'enter');
    await arrive();
    assert.deepEqual(ran(), [`reconcile${args}`]);
  }
});

test('an approval against a loopback host names it', rich, async t => {
  const { h, f } = await mount(t);
  f.env.STRADDLE_BASE_URL = 'http://127.0.0.1:8080';
  press(h, ...OPEN, 'l');
  h.assertContains('http://127.0.0.1:8080');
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
    h.assertAbsent('May create or upgrade');
    assert.deepEqual(ran(), []);
  }
});

test('only a definitive result reads as complete', rich, async t => {
  const complete = await reconciled(t);
  complete.h.assertContains('✓ Complete');
  complete.h.assertContains(CHARGE);
  for (const doubt of ['nverified', '!']) complete.h.assertAbsent(doubt);

  const stale = full({ provenance: provenance({ resources: [synced('payments'), { ...synced('funding_events'), last_synced_at: '2026-01-01T00:00:00Z' }] }) });
  for (const [store, problem] of [
    [CAPPED, 'Funding events did not finish syncing'],
    [full({ provenance: unsynced('denied', 'forbidden') }), 'Straddle denied access to funding events'],
    [stale, 'Funding events last synced more than 24 hours ago'],
    [full({ provenance: provenance({ hidden_legacy_records: 4 }) }), '4 older records'],
  ] as const) {
    const { h } = await reconciled(t, { stores: [store] });
    for (const part of ['! Partial', 'nverified', problem, CHARGE]) h.assertContains(part);
    assert.equal(h.focused(), 'reconcile-action-y/content', 'the refresh comes first');
    h.assertAbsent('✓');
  }

  const never = await reconciled(t, { stores: [NEVER] });
  never.h.assertContains('! Nothing synced yet');
  never.h.assertAbsent('$0');

  const mismatch = await reconciled(t, { stores: [full({ provenance: provenance({}, { environment: 'https://production.straddle.com' }) })] });
  const changed = await reconciled(t, { stores: [{ totals: 1000 }] });
  const thrown = await reconciled(t, { executeReconcile: async () => { throw new Error('spawn failed'); } });
  for (const [{ h }, reason] of [[mismatch, 'different environment or account'], [changed, 'no valid `provenance`'], [thrown, 'spawn failed']] as const) {
    h.assertContains('× Reconcile did not finish');
    h.assertContains(reason);
    h.assertAbsent(CHARGE);
  }
  for (const { h } of [never, mismatch, changed, thrown]) h.assertAbsent('✓');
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
});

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
  const seen = h.screen().map(line => line.split('│')[1] ?? '').join(' ').replace(/\s+/g, ' ');
  for (const fact of [
    'Dec 31, 2026, 13:04', 'max_pages_cap_hit', 'https://sandbox.straddle.com', 'Direct', 'work', join('~', '.local', 'share', 'straddle', 'data.db'),
    "can hold another Direct account's records", 'Matched by funding event ID at sync time', 'not a live balance', 'straddle reconcile --json --no-input',
    'funding_events sync: capped (max_pages_cap_hit).',
  ]) assert.ok(seen.includes(fact), `${fact}\n${h.text()}`);
});

test('refreshing needs its own approval, then reconciles the same target again', rich, async t => {
  const { h, arrive, ran } = await reconciled(t, { stores: [CAPPED, full()] });
  assert.deepEqual(ran(), ['reconcile'], 'approving the read never starts a sync');
  press(h, 'y');
  assert.match(flat(h), /Every payment and funding event.*~\S+data\.db.*another Direct account's records.*straddle sync --resources payments,funding-events --full --max-pages 0/);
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
  const store = (complete: boolean) => full({ provenance: provenance({ complete }, { acting_account: 'acct_a' }) });
  const { h, arrive, ran } = await mount(t, { platform: "integration_type = 'saas'\ncurrent_account = 'acct_saved'\n", stores: [store(false), store(true)] });
  press(h, ...OPEN, 'enter');
  h.type('acct_a');
  press(h, 'enter');
  assert.match(flat(h), /Account acct_a/);
  press(h, 'down', 'enter');
  await arrive();
  press(h, 'y');
  assert.match(flat(h), /Account acct_a/);
  press(h, 'down', 'enter');
  await arrive();
  assert.deepEqual(ran(), ['reconcile --account acct_a', 'sync --resources payments,funding-events --full --max-pages 0 --account acct_a', 'reconcile --account acct_a']);
  h.assertContains('✓ Complete');
});

test('a refresh that fails or leaves something out is shown before anything is reconciled again', rich, async t => {
  for (const [sync, title, problem] of [
    [{ stdout: DENIED_SYNC }, '! Refresh is partial', 'Straddle denied access to funding events'],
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
  h.assertContains('Opened in Dashboard');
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
    { keys: [...OPEN, 'down', 'down', 'tab', 'tab', 'down', 'l'], mount: { platform: '' }, shows: ['Funding event ID', 'Event ID', 'Platform (SaaS)', 'Account ID', '× Enter the funding', 'L Preview'] },
    { keys: [...OPEN, 'l'], shows: ['Reads', 'data.db', 'Cancel', 'Reconcile'] },
    { keys: [...OPEN, ...APPROVE], mount: { stores: [CAPPED] }, shows: ['Sandbox', '! Partial', 'did not finish', 'Y Refresh', 'O ', 'N New', 'Esc Playbooks'] },
    { keys: [...OPEN, ...APPROVE, 'y'], mount: { stores: [CAPPED] }, shows: ['Downloads', 'Saves to', 'data.db', 'Cancel', 'Refresh'] },
    { keys: [...OPEN, ...APPROVE, 'y', 'down', 'enter'], mount: { stores: [CAPPED], syncs: [{ stdout: DENIED_SYNC }] }, shows: ['! Refresh is partial', 'Straddle denied access', 'R Reconcile', 'Y Refresh'] },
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
