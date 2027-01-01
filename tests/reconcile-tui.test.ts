import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  previewReconcileForWorkbench, previewReconcileSyncForWorkbench,
  type ReconcileRunResult, type ReconcileSubmitPayload, type ReconcileSyncPayload, type ReconcileSyncResult,
} from '../src/reconcile.ts';
import type { WorkbenchHostOptions } from '../src/workbench/types.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS, type FrameHarness, type ViewportSize } from './tui-frame.ts';

const ROOT = join(import.meta.dirname, '..');
const rich = tuiTestOptions(20_000);
const SIZES: readonly ViewportSize[] = [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium];
const DASHBOARD = 'https://dashboard.straddle.com/payments';
const SYNCED = '2026-12-31T18:04:11Z';
const PREVIEW_ENV = { HOME: '/home/dev', STRADDLE_PLATFORM_CONFIG: join(ROOT, 'no-such-home', 'platform.toml') };

type Summary = NonNullable<ReconcileRunResult['summary']>;

const summary = (statusLabel: string, status: string, warnings: readonly string[] = []): Summary => ({
  statusLabel, warnings, scopeLabel: 'Sandbox (https://sandbox.straddle.com) · Direct', fundingEventCount: 1, outstandingCount: 2,
  dateBasis: 'Matched by funding event ID at sync time, not payment creation date',
  resources: [
    { resource: 'payments', status: 'complete', lastSyncedAt: SYNCED },
    { resource: 'funding_events', status, lastSyncedAt: status === 'never_synced' ? null : SYNCED },
  ],
});
const LINES = ['Funding event fe_1 · Status: paid · Direction: credit', 'Matched: 1 payment, total 12500 (minor units)', '  charge ch_1 · paid · 12500', ''];
const COMPLETE: ReconcileRunResult = {
  code: 0, definitive: true, partial: false, needsSync: false, dashboardUrl: DASHBOARD, lines: LINES, summary: summary('Complete', 'complete'),
};
const PARTIAL: ReconcileRunResult = {
  code: 0, definitive: false, partial: true, needsSync: true, dashboardUrl: DASHBOARD, lines: LINES,
  summary: summary('Partial / Unverified', 'capped', ['Incomplete: funding_events: capped', 'Hidden legacy records: 3']),
};
const SYNC_OK: ReconcileSyncResult = { code: 0, lines: ['Synced 2 of 2 resources'] };

interface Calls {
  readonly runs: { readonly payload: ReconcileSubmitPayload; readonly signal: AbortSignal }[];
  readonly syncs: { readonly payload: ReconcileSyncPayload; readonly signal: AbortSignal }[];
  readonly opened: string[];
}

interface Mount extends Partial<WorkbenchHostOptions> {
  readonly results?: readonly ReconcileRunResult[];
  readonly synced?: ReconcileSyncResult;
}

async function mount({ results = [COMPLETE], synced = SYNC_OK, ...host }: Mount = {}, size: ViewportSize = VIEWPORTS.medium, mono = false) {
  const { createShellOptions } = await import('../src/tui-shell.ts');
  const { createWorkbenchController } = await import('../src/workbench/shell.ts');
  const calls: Calls = { runs: [], syncs: [], opened: [] };
  const ctrl = createWorkbenchController({
    cwd: ROOT, env: { HOME: join(ROOT, 'no-such-home') }, ask: async () => null, run: async () => { }, detectAgents: async () => [],
    platformScope: () => ({ integrationType: 'direct' }),
    previewReconcile: request => previewReconcileForWorkbench(request, PREVIEW_ENV),
    async executeReconcile(payload, signal) {
      calls.runs.push({ payload, signal });
      return results[Math.min(calls.runs.length, results.length) - 1]!;
    },
    previewReconcileSync: request => previewReconcileSyncForWorkbench(request, PREVIEW_ENV),
    async executeReconcileSync(payload, signal) {
      calls.syncs.push({ payload, signal });
      return synced;
    },
    openUrl: url => { calls.opened.push(url); },
    ...host,
  }, { mono });
  const h = await createFrameHarness({
    ...createShellOptions({
      mono, view: frame => ctrl.view(frame), keys: (key, frame) => ctrl.keys(key, frame),
      getActiveTab: () => ctrl.getActiveTab(), setActiveTab: next => ctrl.setActiveTab(next), onToggleInspector: frame => ctrl.toggleInspector(frame),
    }),
    ...size, mono,
  });
  return { h, ctrl, calls };
}

const press = (h: FrameHarness, ...keys: readonly string[]) => { for (const key of keys) h.press(key); };
const flat = (h: FrameHarness) => h.text().replace(/[│┃─╭╮╰╯\n]/g, ' ').replace(/\s+/g, ' ');

// Lets an answered read or sync reach the screen.
async function arrive(h: FrameHarness) {
  await new Promise(setImmediate);
  h.redraw();
}

// From Home to the report of one approved reconcile.
async function reconciled(opts: Mount = {}, size?: ViewportSize, mono?: boolean) {
  const mounted = await mount(opts, size, mono);
  press(mounted.h, 'i', 'r', 'l', 'down', 'enter');
  await arrive(mounted.h);
  return mounted;
}

test('only the Reconcile playbook opens Reconcile, and Esc returns to the seven playbooks', rich, async () => {
  let scopeReads = 0;
  const { h, ctrl, calls } = await mount({ platformScope: () => { scopeReads += 1; return { integrationType: 'direct' }; } });
  assert.equal(scopeReads, 0, 'Home reads no account scope');
  press(h, 'i');
  assert.ok(scopeReads > 0);
  h.assertContains('R Reconcile');
  press(h, 'down');
  h.assertAbsent('R Reconcile');
  press(h, 'r', 'enter');
  h.assertAbsent('L Preview');
  press(h, 'up');
  for (const open of ['r', 'enter']) {
    press(h, open);
    h.assertContains('L Preview');
    h.assertContains('Esc Playbooks');
    h.assertAbsent('Account ID');
    press(h, 'escape');
    h.assertContains('Check payment progress');
    h.assertContains('Esc Home');
  }
  press(h, 'escape');
  assert.equal(ctrl.getActiveTab(), 'Home');
  assert.deepEqual(calls.runs, []);
});

test('the palette opens Reconcile over its playbook, in Production too', rich, async () => {
  const { h, ctrl, calls } = await mount();
  press(h, 'f10', 'down', 'enter', 'ctrl+p');
  h.type('reconcile');
  h.assertContains('▎Reconcile a deposit');
  press(h, 'enter', 'l');
  h.assertContains('Reconcile Production payments');
  press(h, 'escape', 'escape');
  assert.equal(ctrl.getActiveTab(), 'Investigate');
  h.assertContains('R Reconcile');
  assert.deepEqual(calls.runs, []);
});

test('the reconcile preview starts on Cancel and runs exactly the approved target', rich, async () => {
  const direct = { environment: 'sandbox', integrationType: 'direct', fundingEventId: undefined, accountId: undefined } as const;
  for (const [form, scope, expected] of [
    [['l'], { integrationType: 'direct' }, { ...direct, mode: 'all' }],
    [['down', 'l'], { integrationType: 'direct' }, { ...direct, mode: 'outstanding' }],
    [['down', 'down', 'enter', 'type fe_1', 'enter'], { integrationType: 'direct' }, { ...direct, mode: 'funding-event', fundingEventId: 'fe_1' }],
    [['enter', 'type acct_9', 'enter'], { integrationType: 'saas' }, { ...direct, mode: 'all', integrationType: 'saas', accountId: 'acct_9' }],
    [['enter', 'down', 'down', 'enter', 'type acct_7', 'enter'], {}, { ...direct, mode: 'all', integrationType: 'marketplace', accountId: 'acct_7' }],
  ] as const) {
    const { h, calls } = await mount({ platformScope: () => scope });
    press(h, 'i', 'r');
    for (const step of form) step.startsWith('type ') ? h.type(step.slice(5)) : h.press(step);
    for (const line of ['straddle reconcile --json', '/home/dev/.local/share/straddle/data.db', '0600']) h.assertContains(line);
    press(h, 'enter');
    h.assertAbsent('Reconcile local store');
    assert.deepEqual(calls.runs, [], 'Cancel is preselected');
    if (h.focused().endsWith('/field')) press(h, 'enter');
    else press(h, 'l');
    press(h, 'down', 'enter');
    await arrive(h);
    assert.deepEqual(calls.runs.map(({ payload }) => payload), [expected]);
    assert.deepEqual(calls.syncs, []);
  }
});

test('a missing ID, a broken setup and a refused preview are named in the form, and nothing runs', rich, async () => {
  const platform = await mount({ platformScope: () => ({ integrationType: 'saas', currentAccount: 'acct_saved' }) });
  press(platform.h, 'i', 'r', 'down', 'down', 'l');
  platform.h.assertContains('× Enter the funding event ID.');
  platform.h.assertAbsent('acct_saved');
  platform.h.type('fe_1');
  platform.h.assertAbsent('×');
  press(platform.h, 'tab', 'enter');
  platform.h.assertContains('× Enter the embedded account ID.');
  assert.equal(platform.h.focused(), 'reconcile-account/field');

  const broken = await mount({ platformScope: () => ({ error: 'Cannot read platform.toml.' }) });
  press(broken.h, 'i', 'r', 'l');
  broken.h.assertContains('× Cannot read platform.toml.');

  const refused = await mount({ previewReconcile: () => ({ ok: false, message: 'STRADDLE_API_KEY must be a Sandbox key.' }) });
  press(refused.h, 'i', 'r', 'l');
  refused.h.assertContains('× STRADDLE_API_KEY must be a Sandbox key.');

  for (const { h, calls } of [platform, broken, refused]) {
    h.assertAbsent('Reconcile local store');
    assert.deepEqual(calls.runs, []);
  }
});

test('only a definitive result reads as complete', rich, async () => {
  const complete = await reconciled();
  for (const part of ['✓ Complete', `complete · synced ${SYNCED}`, '1 funding event · 2 payments outstanding', 'Matched by funding event ID at sync time', 'charge ch_1']) {
    complete.h.assertContains(part);
  }
  for (const doubt of ['(unverified)', '!']) complete.h.assertAbsent(doubt);

  const partial = await reconciled({ results: [PARTIAL] });
  for (const part of ['! Partial / Unverified', '· Incomplete: funding_events: capped', '· Hidden legacy records: 3', `capped · synced ${SYNCED}`, '(unverified)', 'charge ch_1']) {
    partial.h.assertContains(part);
  }

  const never = await reconciled({
    results: [{ ...PARTIAL, lines: ['No payments or funding events are synced.'], summary: { ...summary('Never synced', 'never_synced'), fundingEventCount: 0, outstandingCount: 0 } }],
  });
  assert.match(never.h.text(), /! Never synced[\s\S]*Funding events +never synced$/m);
  never.h.assertAbsent('Found');

  // A result that leaves `definitive` out has not been verified.
  const { definitive: _, needsSync: __, ...unsaid } = COMPLETE;
  const unlabelled = await reconciled({ results: [unsaid] });
  const failed = await reconciled({ results: [{ code: 1, definitive: true, lines: ['The CLI output has no valid `provenance`.'] }] });
  failed.h.assertContains('× Reconcile did not finish');
  failed.h.assertContains('The CLI output has no valid `provenance`.');
  const thrown = await reconciled({ executeReconcile: async () => { throw new Error('spawn failed'); } });
  thrown.h.assertContains('spawn failed');
  for (const { h } of [partial, never, unlabelled, failed, thrown]) h.assertAbsent('✓');
});

test('refreshing the local sync needs its own approval, then reconciles the same target again', rich, async () => {
  const { h, calls } = await reconciled({ results: [PARTIAL, COMPLETE], synced: { ...SYNC_OK, warnings: ['The CLI retried 2 times.'] } });
  assert.equal(calls.syncs.length, 0, 'approving the read never starts a sync');
  press(h, 'y');
  assert.match(flat(h), /Writes synced payments and funding-events to the local SQLite file \/home\/dev\S+ .*Command straddle sync --resources payments,funding-events --full --max-pages 0/);
  press(h, 'enter');
  assert.equal(calls.syncs.length, 0, 'Cancel is preselected');
  h.assertContains('! Partial / Unverified');

  press(h, 'f10', 'down', 'enter');
  h.assertContains('Sandbox · ! Partial / Unverified');
  press(h, 'y');
  h.assertContains('Refresh Sandbox local sync');
  press(h, 'down', 'enter');
  await arrive(h);
  assert.deepEqual(calls.syncs.map(({ payload }) => payload), [{ environment: 'sandbox', integrationType: 'direct', accountId: undefined }]);
  assert.equal(calls.runs.length, 2);
  assert.deepEqual(calls.runs[1]!.payload, calls.runs[0]!.payload);
  h.assertContains('Sandbox · ✓ Complete');
  h.assertContains('· The CLI retried 2 times.');
});

test('a platform refresh keeps the approved embedded account, not the saved one', rich, async () => {
  const { h, calls } = await mount({ platformScope: () => ({ integrationType: 'saas', currentAccount: 'acct_saved' }), results: [PARTIAL, COMPLETE] });
  press(h, 'i', 'r', 'enter');
  h.type('acct_a');
  press(h, 'enter', 'down', 'enter');
  await arrive(h);
  press(h, 'y', 'down', 'enter');
  await arrive(h);
  assert.deepEqual(calls.syncs.map(({ payload }) => payload), [{ environment: 'sandbox', integrationType: 'saas', accountId: 'acct_a' }]);
  assert.deepEqual(calls.runs.map(({ payload }) => payload.accountId), ['acct_a', 'acct_a']);
});

test('a sync that fails or leaves something out is shown before anything is reconciled again', rich, async () => {
  for (const [synced, title] of [
    [{ code: 0, partialFailure: true, lines: ['payments: 120 records synced'], warnings: ['funding_events: access denied (HTTP 403)'] }, '! Local sync is partial'],
    [{ code: 1, lines: ['The sync failed.'], warnings: ['payments: failed'] }, '× Local sync did not finish'],
  ] as const) {
    const { h, calls } = await reconciled({ results: [PARTIAL], synced });
    press(h, 'y', 'down', 'enter');
    await arrive(h);
    for (const line of [`Sandbox · ${title}`, ...synced.lines, ...synced.warnings]) h.assertContains(line);
    assert.equal(calls.runs.length, 1);
    press(h, 'r');
    await arrive(h);
    assert.equal(calls.runs.length, 2);
    assert.equal(calls.runs[1]!.payload.partialRefresh, true);
    h.assertContains('! Partial / Unverified');
    h.assertContains(synced.warnings[0]);
  }

  const refused = await reconciled({ results: [PARTIAL], previewReconcileSync: () => ({ ok: false, message: 'STRADDLE_API_KEY must be a Sandbox key.' }) });
  press(refused.h, 'y');
  refused.h.assertContains('× Local sync did not finish');
  refused.h.assertContains('STRADDLE_API_KEY must be a Sandbox key.');
  assert.deepEqual(refused.calls.syncs, []);
});

test('Esc stops a running sync and says so, and leaving Wizard stops a running read', rich, async () => {
  const { h, calls } = await reconciled({
    results: [PARTIAL],
    executeReconcileSync: (_, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ code: 130, lines: ['Stopped before the sync finished. Records already written stay in the local store.'] }));
    }),
  });
  press(h, 'y', 'down', 'enter');
  h.assertContains('Refreshing Sandbox local sync…');
  h.assertContains('Esc Stop');
  press(h, 'escape');
  await arrive(h);
  h.assertContains('Records already written stay in the local store.');
  assert.equal(calls.runs.length, 1);

  let reading: AbortSignal | undefined;
  const leaving = await mount({ executeReconcile: (_, signal) => { reading = signal; return new Promise(() => { }); } });
  press(leaving.h, 'i', 'r', 'l', 'down', 'enter');
  leaving.ctrl.setActiveTab('Home');
  leaving.h.press('i');
  leaving.h.assertContains('Reconciling Sandbox payments…');
  assert.equal(reading?.aborted, false);
  leaving.ctrl.dispose();
  assert.equal(reading?.aborted, true);
});

test('Home I reopens the playbooks after a report and R starts a new reconcile', rich, async () => {
  const { h, ctrl, calls } = await reconciled();
  h.assertContains('✓ Complete');
  ctrl.setActiveTab('Home');
  press(h, 'i');
  h.assertContains('Check payment progress');
  h.assertContains('R Reconcile');
  press(h, 'r');
  h.assertContains('L Preview');
  assert.equal(calls.runs.length, 1);
});

test('the report opens its Dashboard link and starts over with the same form', rich, async () => {
  const { h, calls } = await reconciled();
  press(h, 'o');
  assert.deepEqual(calls.opened, [DASHBOARD]);
  h.assertContains('Opened in Dashboard');
  press(h, 'n');
  h.assertContains('L Preview');
  assert.equal(h.focused(), 'reconcile-mode/content');
  assert.equal(calls.runs.length, 1);

  const { dashboardUrl: _, ...unlinked } = COMPLETE;
  const plain = await reconciled({ results: [unlinked] });
  plain.h.assertAbsent('O Dashboard');
  press(plain.h, 'o');
  assert.deepEqual(plain.calls.opened, []);
});

test('every Reconcile state fits from 40x12 to 120x34, in color and without it', rich, async () => {
  const states: readonly { readonly keys: readonly string[]; readonly mount?: Mount; readonly shows: readonly string[] }[] = [
    { keys: ['i'], shows: ['Reconcile payments', 'R Reconcile'] },
    { keys: ['i', 'r', 'down', 'down', 'tab', 'tab', 'down', 'l'], mount: { platformScope: () => ({}) }, shows: ['Funding event ID', 'Event ID', 'Platform (SaaS)', 'Account ID', '× Enter the funding', 'L Preview'] },
    { keys: ['i', 'r', 'l'], shows: ['Direct', 'Writes', '0600', 'Cancel', 'Reconcile local store'] },
    { keys: ['i', 'r', 'l', 'down', 'enter'], mount: { results: [PARTIAL] }, shows: ['! Partial / Unverified', '· Incomplete: funding_events: capped', 'Y Refresh', 'O ', 'N New', 'Esc Playbooks'] },
    { keys: ['i', 'r', 'l', 'down', 'enter', 'y'], mount: { results: [PARTIAL] }, shows: ['Writes', 'SQLite', 'Cancel', 'Refresh local sync'] },
    {
      keys: ['i', 'r', 'l', 'down', 'enter', 'y', 'down', 'enter'],
      mount: { results: [PARTIAL], synced: { code: 0, partialFailure: true, lines: ['payments: 120 records synced'], warnings: ['funding_events: access denied'] } },
      shows: ['! Local sync is partial', '· funding_events: access denied', 'R Reconcile', 'Y Refresh'],
    },
  ];
  for (const mono of [false, true]) {
    for (const { keys, mount: opts, shows } of states) {
      const { h } = await mount(opts, VIEWPORTS.medium, mono);
      for (const key of keys) {
        h.press(key);
        await arrive(h);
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
      console.log(preview.ok && preview.lines.some(line => line.startsWith('Command: straddle reconcile')));
      return 0;
    } });
    await workspace.home({ repo: '.', env: { HOME: '/no-such-home', USERPROFILE: '/no-such-home' } }, async () => { });`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(stdout.trim(), 'true', stderr);
});
