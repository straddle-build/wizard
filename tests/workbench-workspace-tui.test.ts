import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { ClientName } from '../src/clients.ts';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';
import { Workspace } from '../src/preview.ts';
import { INTEGRATION_PLAN, type WizardEnvironment } from '../src/programs.ts';
import { newReceipt } from '../src/receipt.ts';
import { computeRevisionImpact } from '../src/revision.ts';
import { createShellFocus, createShellOptions, renderShellLayout } from '../src/tui-shell.ts';
import type { BadgeTone } from '../src/tui-theme.ts';
import type {
  DraftViewState, WorkbenchLaunchRequest, WorkbenchRepoSnapshot, WorkspaceSubTab, WorkspaceTabHost,
} from '../src/workbench-contract.ts';
import { createWorkspaceTabController, inspectWorkbenchRepo } from '../src/workbench-workspace.ts';
import type { Action, Page } from '../src/workspace-screen.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS } from './tui-frame.ts';

const rich = tuiTestOptions(5000);

function makeTempRepo(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface WorkspaceRigOptions {
  readonly cwd: string;
  readonly snapshot?: WorkbenchRepoSnapshot | null;
  readonly environment?: WizardEnvironment;
  readonly activeClient?: ClientName | null;
  readonly columns?: number;
  readonly rows?: number;
  readonly mono?: boolean;
  readonly subTab?: WorkspaceSubTab;
}

async function createWorkspaceRig(opts: WorkspaceRigOptions) {
  const controller = createWorkspaceTabController();
  if (opts.subTab) controller.setSubTab(opts.subTab);
  const mono = Boolean(opts.mono);
  let snapshot: WorkbenchRepoSnapshot | null = opts.snapshot ?? null;
  let environment: WizardEnvironment = opts.environment ?? 'sandbox';
  let activeClient: ClientName | null = opts.activeClient === undefined ? 'claude' : opts.activeClient;
  let showInspector = true;
  let lastToast: { text: string; tone?: BadgeTone } | undefined;
  const inspectCalls: WorkspaceSubTab[] = [];
  const launches: WorkbenchLaunchRequest[] = [];
  const sandboxSwitches: { actionLabel: string; onConfirm: () => void }[] = [];
  let privacyCount = 0;
  let addCapabilityCount = 0;
  const diffModeEvents: boolean[] = [];
  const focus = createShellFocus(controller.getDefaultFocusId(Boolean(snapshot)));

  const buildHost = (): WorkspaceTabHost => ({
    env: {},
    cwd: opts.cwd,
    environment,
    activeClient,
    activeClientLabel: activeClient === 'claude' ? 'Claude Code' : activeClient ?? 'Manual handoff',
    inspectedRepo: snapshot,
    mono,
    requestFocus: id => focus.request(id),
    requestInspect: dest => inspectCalls.push(dest),
    requestLaunch: req => launches.push(req),
    requestPrivacy: () => { privacyCount += 1; },
    requestAddCapability: () => { addCapabilityCount += 1; },
    requestSandboxSwitch: (actionLabel, onConfirm) => sandboxSwitches.push({ actionLabel, onConfirm }),
    showToast: (text, tone) => { lastToast = { text, tone }; },
    setDiffModeActive: active => diffModeEvents.push(active),
  });

  if (snapshot) controller.syncInspectedRepo(snapshot, activeClient);

  const unhandledEscapes: number[] = [];
  const shellOpts = createShellOptions({
    mono,
    onToggleInspector: () => { showInspector = !showInspector; },
    view(frame) {
      const host = buildHost();
      const rightHint = controller.getFooterRightHint();
      renderShellLayout(frame, {
        activeTab: 'Workspace',
        environment,
        mono,
        contextLeft: snapshot ? `F2 ./${snapshot.name}${snapshot.stack ? ` · ${snapshot.stack}` : ''}` : 'F2 Select folder (not inspected)',
        contextRight: `F5 ${host.activeClientLabel}`,
        footerEntries: controller.getFooterEntries(host),
        rightHint: rightHint.text,
        rightHintTone: rightHint.tone,
        toast: lastToast,
        focus,
        inspector: {
          open: showInspector && !controller.isDiffMode(),
          title: controller.getInspectorTitle(host),
          onClose: () => { showInspector = false; },
          render: rect => controller.renderInspector(frame, rect, host),
        },
        renderBody: bodyRect => controller.renderBody(frame, bodyRect, host),
      });
    },
    keys(key, frame) {
      const host = buildHost();
      const handled = controller.handleKey(key, frame, host);
      if (!handled && key.event === 'press' && key.name === 'escape') {
        unhandledEscapes.push(1);
        return true;
      }
      return handled;
    },
  });

  const harness = await createFrameHarness({
    view: shellOpts.view,
    keys: shellOpts.keys,
    columns: opts.columns ?? VIEWPORTS.wide.columns,
    rows: opts.rows ?? VIEWPORTS.wide.rows,
    mono,
  });

  return {
    controller,
    harness,
    inspectCalls,
    launches,
    sandboxSwitches,
    diffModeEvents,
    unhandledEscapes,
    getPrivacyCount: () => privacyCount,
    getAddCapabilityCount: () => addCapabilityCount,
    getToast: () => lastToast,
    setEnvironment: (next: WizardEnvironment) => { environment = next; harness.redraw(); },
    setSnapshot: (next: WorkbenchRepoSnapshot | null) => {
      snapshot = next;
      controller.syncInspectedRepo(next, activeClient);
      focus.request(controller.getDefaultFocusId(Boolean(next)));
      harness.redraw();
    },
    setActiveClient: (next: ClientName | null) => {
      activeClient = next;
      controller.syncInspectedRepo(snapshot, activeClient);
      harness.redraw();
    },
  };
}

test('uninspected Workspace prompts for consent without scanning cwd and still opens Quickstart', rich, async t => {
  const dir = makeTempRepo(t, 'ws-uninspected-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'unscanned', dependencies: { '@straddlecom/straddle': '^1.0.0' } }));

  const rig = await createWorkspaceRig({ cwd: dir, snapshot: null });
  rig.harness.assertContains('No folder inspected yet');
  rig.harness.assertContains('F2 Inspect folder');
  rig.harness.assertContains('Not inspected');
  rig.harness.assertAbsent('@straddlecom/straddle');

  rig.harness.press('enter');
  assert.deepEqual(rig.inspectCalls, ['draft']);

  rig.harness.type('s');
  assert.equal(rig.controller.getSubTab(), 'files');
  rig.harness.assertContains('No folder inspected yet');

  rig.harness.type('s');
  assert.equal(rig.controller.getSubTab(), 'quickstart');
  rig.harness.assertContains('Quickstart · Isolated Sandbox app');
  rig.harness.assertContains('Untouched (not scanned)');
});

test('Draft 2D entity topology avoids overclaiming on empty vs Straddle repos and steps nodes with arrows', rich, async t => {
  const emptyDir = makeTempRepo(t, 'ws-empty-');
  writeFileSync(join(emptyDir, 'package.json'), JSON.stringify({ name: 'empty-app', dependencies: { express: '^4.19.0' } }));
  const emptySnap = inspectWorkbenchRepo(emptyDir, {});

  const emptyRig = await createWorkspaceRig({ cwd: emptyDir, snapshot: emptySnap, columns: 160, rows: 46 });
  emptyRig.harness.assertContains('Customer');
  emptyRig.harness.assertContains('Paykey');
  emptyRig.harness.assertContains('Charge');
  emptyRig.harness.assertContains('Funding');
  emptyRig.harness.assertContains('Webhooks');
  assert.doesNotMatch(emptyRig.harness.text(), /✓\s+(?:Customer|Paykey|Charge|Funding|Webhooks)/);

  const straddleDir = makeTempRepo(t, 'ws-straddle-');
  mkdirSync(join(straddleDir, 'src'), { recursive: true });
  writeFileSync(join(straddleDir, 'package.json'), JSON.stringify({
    name: 'straddle-app',
    dependencies: { '@straddlecom/straddle': '^1.2.0', express: '^4.19.0' },
  }));
  writeFileSync(join(straddleDir, 'src/charges.ts'), [
    "import Straddle from '@straddlecom/straddle';",
    'const client = new Straddle();',
    'export async function pay() { return client.charges.create({} as never); }',
  ].join('\n'));
  writeFileSync(join(straddleDir, 'src/webhooks.ts'), [
    "import Straddle from '@straddlecom/straddle';",
    'const client = new Straddle();',
    'export function handle(raw: string) { return client.webhooks.unwrap(raw); }',
  ].join('\n'));

  const straddleSnap = inspectWorkbenchRepo(straddleDir, {});
  const straddleRig = await createWorkspaceRig({ cwd: straddleDir, snapshot: straddleSnap, columns: 160, rows: 46 });

  straddleRig.harness.assertContains('✓ Charge');
  straddleRig.harness.assertContains('✓ Webhooks');
  straddleRig.harness.assertContains('· Funding');
  straddleRig.harness.assertAbsent('✓ Customer');
  straddleRig.harness.assertAbsent('✓ Funding');

  straddleRig.harness.type('1');
  straddleRig.harness.type('1');
  straddleRig.harness.assertContains('+ Payout');

  straddleRig.harness.press('right');
  straddleRig.harness.assertContains('● Paykey');
});

test('Draft edits update computeRevisionImpact() live in Inspector, Esc Revert restores baseline, and clean Esc exits', rich, async t => {
  const dir = makeTempRepo(t, 'ws-impact-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'shop-app',
    dependencies: { next: '^15.0.0', typescript: '^5.0.0' },
  }));
  const snap = inspectWorkbenchRepo(dir, {});
  const rig = await createWorkspaceRig({ cwd: dir, snapshot: snap, columns: 160, rows: 46 });

  assert.equal(rig.controller.isDraftDirty(), false);
  rig.harness.assertContains('Esc Home');
  rig.harness.assertAbsent('Esc Revert');

  rig.harness.press('escape');
  assert.equal(rig.unhandledEscapes.length, 1);

  rig.harness.type('1');
  assert.equal(rig.controller.isDraftDirty(), true);
  rig.harness.assertContains('Esc Revert');
  rig.harness.assertContains('REVISION IMPACT');
  rig.harness.assertContains('Products: Charges → Payouts only');
  rig.harness.assertContains('payout.created.v1');
  rig.harness.assertContains('FOLLOW-UP');

  rig.harness.press('escape');
  assert.equal(rig.controller.isDraftDirty(), false);
  assert.equal(rig.unhandledEscapes.length, 1);
  rig.harness.assertContains('Esc Home');
  rig.harness.assertContains('Draft edits reverted');
  rig.harness.assertAbsent('REVISION IMPACT');

  rig.harness.press('escape');
  assert.equal(rig.unhandledEscapes.length, 2);

  rig.harness.type('p');
  assert.equal(rig.getPrivacyCount(), 1);

  rig.harness.type('l');
  assert.equal(rig.launches.length, 1);
  assert.equal(rig.launches[0]!.skill, 'straddle-plan');
  assert.equal(rig.launches[0]!.homeId, 'integration');
  assert.match(rig.launches[0]!.commandPreview ?? '', /^claude\b/);
});

test('Draft Inspector surfaces planDecisionLog() rows on an existing integration plan', rich, async t => {
  const dir = makeTempRepo(t, 'ws-planlog-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'planned-app', dependencies: { express: '^4.19.0' } }));
  writeFileSync(join(dir, INTEGRATION_PLAN), [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | developer | Pay by Bank checkout |',
    '| 8 | Bank connection | open | open | Decide Bridge vs Plaid |',
  ].join('\n'));

  const snap = inspectWorkbenchRepo(dir, {});
  assert.equal(snap.hasResumeWork, true);
  assert.match(snap.resumeSummary ?? '', /8 · Bank connection/);

  const rig = await createWorkspaceRig({ cwd: dir, snapshot: snap, columns: 160, rows: 46 });
  rig.harness.assertContains('PLAN DECISIONS');
  rig.harness.assertContains('✓ 1 Products: Charges');
  rig.harness.assertContains('● 8 Bank connection: open');
});

test('Files excludes sensitive paths, redacts secrets, highlights 5 languages, and keeps git diff ScrollArea synced across resizeSweep', rich, async t => {
  const dir = makeTempRepo(t, 'ws-files-git-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'certs'), { recursive: true });

  const secretToken = 'sk_' + 'test_1234567890abcdef';
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'files-app', dependencies: { '@straddlecom/straddle': '^1.0.0' } }));
  writeFileSync(join(dir, '.env'), `STRADDLE_API_KEY=${secretToken}\n`);
  writeFileSync(join(dir, 'certs/private.pem'), '-----BEGIN PRIVATE KEY-----\nsecret\n');
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({ token: secretToken }));
  writeFileSync(join(dir, 'src/webhooks.ts'), [
    "import Straddle from '@straddlecom/straddle';",
    `const leaked = '${secretToken}';`,
    'export function unwrap(raw: string) {',
    '  const client = new Straddle();',
    '  return client.webhooks.unwrap(raw);',
    '}',
  ].join('\n'));
  writeFileSync(join(dir, 'src/worker.py'), 'def process_charge(amount: int) -> str:\n    return "paid"\n');
  writeFileSync(join(dir, 'src/client.rb'), 'def create_paykey(id)\n  straddle.paykeys.create(id)\nend\n');
  writeFileSync(join(dir, 'src/handler.go'), 'package main\nfunc handle() int { return 200 }\n');
  writeFileSync(join(dir, 'src/Service.cs'), 'public class Billing { public int Status() => 200; }\n');

  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@straddle.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['add', 'package.json', 'src'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  const modifiedLines = [
    "import Straddle from '@straddlecom/straddle';",
    `const rotated = '${secretToken}';`,
    'export function unwrap(raw: string, signature: string) {',
    '  if (!signature) throw new Error("missing signature");',
    '  const client = new Straddle();',
    '  return client.webhooks.unwrap(raw);',
    '}',
    ...Array.from({ length: 16 }, (_, i) => `export const step_${i} = ${i};`),
  ];
  writeFileSync(join(dir, 'src/webhooks.ts'), modifiedLines.join('\n') + '\n');

  const snap = inspectWorkbenchRepo(dir, {});
  assert.ok(snap.files.includes('src/webhooks.ts'));
  assert.ok(snap.files.includes('src/worker.py'));
  assert.ok(snap.files.includes('src/client.rb'));
  assert.ok(snap.files.includes('src/handler.go'));
  assert.ok(snap.files.includes('src/Service.cs'));
  assert.equal(snap.files.includes('.env'), false);
  assert.equal(snap.files.includes('certs/private.pem'), false);
  assert.equal(snap.files.includes('secrets.json'), false);

  const rig = await createWorkspaceRig({ cwd: dir, snapshot: snap, subTab: 'files', columns: 160, rows: 46 });

  rig.harness.assertContains('webhooks.ts');
  rig.harness.assertContains('CAPABILITIES (A Add)');
  rig.harness.assertContains('✓ Webhooks');
  rig.harness.assertAbsent('.env');
  rig.harness.assertAbsent('private.pem');
  rig.harness.assertAbsent('secrets.json');
  rig.harness.assertAbsent(secretToken);

  rig.harness.assertContains('def create_paykey');
  rig.harness.press('down');
  rig.harness.assertContains('package main');
  rig.harness.press('down');
  rig.harness.assertContains('public class Billing');
  rig.harness.press('down');
  rig.harness.assertContains('src/webhooks.ts');
  rig.harness.assertAbsent(secretToken);
  rig.harness.assertContains('[redacted]');
  rig.harness.press('down');
  rig.harness.assertContains('def process_charge');
  rig.harness.press('up');
  rig.harness.assertContains('src/webhooks.ts');

  rig.harness.type('d');
  assert.equal(rig.controller.isDiffMode(), true);
  assert.equal(rig.diffModeEvents.at(-1), true);
  rig.harness.assertContains('git diff · src/webhooks.ts');
  rig.harness.assertContains('X Split');
  rig.harness.assertContains('│');
  rig.harness.assertAbsent(secretToken);
  rig.harness.assertAbsent('DISCOVERY');

  rig.harness.resizeSweep([VIEWPORTS.wide, VIEWPORTS.medium, VIEWPORTS.standard], (size, h) => {
    h.assertContains('git diff · src/webhooks.ts');
    h.assertAbsent(secretToken);
    if (size.columns >= 140) {
      h.assertContains('X Split');
    } else {
      h.assertContains('X Unified');
    }
  });

  rig.harness.resize(VIEWPORTS.wide.columns, VIEWPORTS.wide.rows);
  rig.harness.assertContains('X Split');
  rig.harness.type('x');
  rig.harness.assertContains('X Unified');
  rig.harness.type('x');
  rig.harness.assertContains('X Split');

  rig.harness.type('a');
  assert.equal(rig.getAddCapabilityCount(), 1);
  rig.setEnvironment('production');
  rig.harness.type('a');
  assert.equal(rig.sandboxSwitches.at(-1)?.actionLabel, 'Add a feature');
});

test('Files handles non-git directories, binary files, and empty repos gracefully without crashing', rich, async t => {
  const nonGitDir = makeTempRepo(t, 'ws-nongit-');
  mkdirSync(join(nonGitDir, 'assets'), { recursive: true });
  writeFileSync(join(nonGitDir, 'assets/logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  const snap = inspectWorkbenchRepo(nonGitDir, {});

  const rig = await createWorkspaceRig({ cwd: nonGitDir, snapshot: snap, subTab: 'files', columns: 120, rows: 34 });
  rig.harness.assertContains('Binary file');

  rig.harness.type('d');
  rig.harness.assertContains('Not a git repository');

  const emptyDir = makeTempRepo(t, 'ws-zero-');
  const emptySnap = inspectWorkbenchRepo(emptyDir, {});
  rig.setSnapshot(emptySnap);
  rig.harness.type('d');
  rig.harness.assertContains('(no files found)');
  rig.harness.assertContains('No readable non-sensitive files found');
});

test('Quickstart gates Production through requestSandboxSwitch and launches without scanning cwd', rich, async t => {
  const dir = makeTempRepo(t, 'ws-qs-');
  const rig = await createWorkspaceRig({ cwd: dir, snapshot: null, subTab: 'quickstart', environment: 'production' });
  rig.harness.assertContains('PRODUCTION · Sandbox only');

  rig.harness.type('l');
  assert.equal(rig.launches.length, 0);
  assert.equal(rig.sandboxSwitches.length, 1);
  assert.equal(rig.sandboxSwitches[0]!.actionLabel, 'Quickstart');

  rig.sandboxSwitches[0]!.onConfirm();
  assert.equal(rig.launches.length, 1);
  assert.equal(rig.launches[0]!.skill, 'straddle-quickstart');
  assert.equal(rig.launches[0]!.projectScoped, false);
  assert.equal(rig.inspectCalls.length, 0);
});

test('Workspace renders NO_COLOR=1 monochrome frames cleanly across Draft, Files, Diff, and Quickstart', rich, async t => {
  const dir = makeTempRepo(t, 'ws-mono-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mono-app', dependencies: { express: '^4.19.0' } }));
  writeFileSync(join(dir, 'src/app.ts'), 'export const ok = true;\n');
  const snap = inspectWorkbenchRepo(dir, {});

  const rig = await createWorkspaceRig({ cwd: dir, snapshot: snap, mono: true, columns: 140, rows: 40 });
  rig.harness.assertMonoClean();
  rig.harness.type('s');
  rig.harness.assertMonoClean();
  rig.harness.type('d');
  rig.harness.assertMonoClean();
  rig.harness.type('s');
  rig.harness.assertMonoClean();
});

test('Terminal renders 2D topology, F7 Inspector (inline and narrow modal), and emits Esc Revert only when draftView is dirty', rich, async t => {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 140, rows: 38 });
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  const ui = new Terminal(input, output);
  t.after(() => { ui.release(); process.env = env; });

  const draft = new IntegrationDraft({
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
    client: 'claude',
    mode: 'auto',
  });
  const impact = computeRevisionImpact({
    initial: {
      language: 'TypeScript',
      framework: 'Express',
      answers: { ...draft.answers, products: 'charges' },
      sdkSource: 'detected',
    },
    current: draft.snapshot('TypeScript', 'Express'),
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  const dirtyView: DraftViewState = {
    model: 'direct',
    products: 'charges and payouts',
    usage: { capabilities: ['charges'], notifications: ['webhook'], directApi: false, files: ['src/charges.ts'] },
    impact,
    dirty: true,
  };

  const actions: Action[] = [];
  const app = ui.show({
    kind: 'edit',
    field: 0,
    project: 'shop',
    stack: 'TypeScript · Express',
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    lines: [],
    draftView: dirtyView,
    ...draft.editor('products'),
  }, action => actions.push(action));

  const screen = () => app.screen().join('\n');
  assert.match(screen(), /✓ Charge/);
  assert.match(screen(), /\+ Payout/);
  assert.match(screen(), /REVISION IMPACT/);
  assert.match(screen(), /Products: Charges → Charges and[\s\S]*payouts/);
  assert.match(screen(), /Esc Revert/);

  app.press('f7');
  assert.doesNotMatch(screen(), /REVISION IMPACT/);
  app.press('f7');
  assert.match(screen(), /REVISION IMPACT/);

  Object.assign(output, { columns: 80, rows: 24 });
  output.emit('resize');
  app.settle();
  assert.doesNotMatch(screen(), /REVISION IMPACT/);
  app.press('f7');
  assert.match(screen(), /REVISION IMPACT/);
  app.press('escape');
  assert.deepEqual(actions, []);
  assert.doesNotMatch(screen(), /REVISION IMPACT/);

  app.press('escape');
  assert.deepEqual(actions, [{ kind: 'revert' }]);

  const planLog = planDecisionLog([
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | developer | Initial scope |',
  ].join('\n'));
  const cleanActions: Action[] = [];
  ui.release();
  const cleanUi = new Terminal(input, output);
  t.after(() => cleanUi.release());
  Object.assign(output, { columns: 140, rows: 38 });
  const cleanApp = cleanUi.show({
    kind: 'review',
    title: 'Review your integration',
    project: 'shop',
    stack: 'TypeScript · Express',
    editable: true,
    summary: draft.summary(),
    lines: ['Start with straddle-plan.'],
    items: [{ label: 'Check skills' }, { label: 'Edit decisions' }],
    index: 0,
    draftView: { model: 'direct', products: 'charges', usage: null, planLog, planState: 'draft', dirty: false },
  }, action => cleanActions.push(action));

  assert.match(cleanApp.screen().join('\n'), /PLAN DECISIONS/);
  assert.match(cleanApp.screen().join('\n'), /1 Products: Charges/);
  assert.doesNotMatch(cleanApp.screen().join('\n'), /Esc Revert/);
  cleanApp.press('escape');
  assert.deepEqual(cleanActions, [{ kind: 'back' }]);
});

test('Workspace.configure attaches draftView and handles revert action by restoring baseline answers', async t => {
  const repo = makeTempRepo(t, 'ws-revert-');
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.client = null;
  receipt.mode = 'manual';
  receipt.context.choices = {
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
  };

  let step = 0;
  const seenDirty: boolean[] = [];
  const workspace = new Workspace({
    show(page: Page, send: (action: Action) => void) {
      if (page.kind === 'busy') return;
      if (page.draftView) seenDirty.push(page.draftView.dirty);
      const actions: Action[] = [
        { kind: 'choose', index: page.items.length - 1 },
        { kind: 'jump', index: 0 },
        { kind: 'choose', index: 2 },
        { kind: 'revert' },
        { kind: 'choose', index: 2 },
      ];
      const next = actions[step++];
      assert.ok(next, `unexpected page #${step}: ${page.kind} "${page.title}"`);
      queueMicrotask(() => send(next));
    },
    release() { },
  });

  workspace.project(repo);
  const result = await workspace.configure(receipt.context, {
    repo,
    env: { HOME: repo, PATH: '/usr/bin:/bin' },
    io: workspace,
    exclude: [],
    offerLog: false,
    client: undefined,
    mode: 'manual',
  }, {}, receipt);

  assert.equal(result, null);
  assert.deepEqual(seenDirty, [false, false, true, false]);
});

test('Workspace.home delegates to Terminal.runWorkbench, switches Home -> Workspace -> Quickstart, and exits cleanly on Esc', rich, async t => {
  const dir = makeTempRepo(t, 'ws-workbench-e2e-');
  const { Terminal } = await import('../src/workspace-tui.ts');
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 34 });
  let written = '';
  output.on('data', chunk => { written += String(chunk); });

  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  const screen = new Terminal(input, output);
  const workspace = new Workspace(screen, 'Home', 'sandbox');
  t.after(() => { workspace.release(); process.env = env; });

  const runCalls: string[][] = [];
  const homeDone = workspace.home(
    { repo: dir, env: { HOME: dir, PATH: '/usr/bin:/bin', NO_COLOR: '1' }, environment: 'sandbox' },
    async args => { runCalls.push(args); },
  );

  await new Promise(resolve => setTimeout(resolve, 60));
  input.write(']');
  await new Promise(resolve => setTimeout(resolve, 40));
  input.write('s');
  await new Promise(resolve => setTimeout(resolve, 20));
  input.write('s');
  await new Promise(resolve => setTimeout(resolve, 40));
  input.write('\x1b');
  await new Promise(resolve => setTimeout(resolve, 40));
  input.write('\x1b');

  const code = await homeDone;
  assert.equal(code, 0);
  assert.deepEqual(runCalls, []);
  assert.match(written, /BUILD INTEGRATION/);
  assert.match(written, /Quickstart · Isolated Sandbox app/);
  assert.doesNotMatch(written, /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
});
