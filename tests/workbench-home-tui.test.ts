import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildAgentContext } from '../src/agent-context.ts';
import { loadAgentPreference, saveAgentPreference, type AgentReadiness } from '../src/agent-choice.ts';
import { wizardCommandTokens } from '../src/command.ts';
import { buildHomeCommandArgs, mcpMethodForClient, resolveDirectoryPath } from '../src/home.ts';
import { PLAYBOOKS } from '../src/playbooks.ts';
import { INTEGRATION_PLAN, REVIEW_SKILL } from '../src/programs.ts';
import { approvalHash } from '../src/progress.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { previewReconcileForWorkbench } from '../src/reconcile.ts';
import { REVIEW_REPORT } from '../src/review.ts';
import { loadOutcomeCatalog, type OutcomeCatalog } from '../src/test-scenarios.ts';
import { isMonoColor } from '../src/tui-theme.ts';
import type { WorkbenchHostOptions, WorkbenchRepoSnapshot, WorkbenchTask } from '../src/workbench/types.ts';
import { SKILLS_SOURCE, writeFiles } from './helpers.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS } from './tui-frame.ts';

const rich = tuiTestOptions(5000);

function makeTempDir(t: TestContext, prefix = 'wizard-wb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSnapshot(root: string, overrides: Partial<WorkbenchRepoSnapshot> = {}): WorkbenchRepoSnapshot {
  return {
    root,
    facts: {
      root,
      language: { value: 'TypeScript', source: 'package.json', confidence: 'high' },
      framework: { value: 'Next.js', source: 'package.json', confidence: 'high' },
      providers: [],
      bankLink: null,
      straddleSdk: null,
      straddleUsage: null,
      excluded: [],
      truncated: false,
      errors: [],
    },
    usage: { files: ['src/payments.ts'], capabilities: ['charges', 'paykeys'], notifications: ['webhook'], directApi: false },
    approvedPlanHash: null,
    delivery: { value: 'webhook endpoint', source: 'detected', conflicts: [], files: ['src/payments.ts'] },
    receipt: null,
    receiptKind: 'none',
    planLog: { rows: [], settled: {}, byKey: {}, adoptionPending: [] },
    excludePatterns: [],
    excludedPaths: new Set(),
    files: ['package.json', 'src/payments.ts'],
    capabilities: new Set(['charges', 'paykeys']),
    ...overrides,
  };
}

const READY_AGENTS: readonly AgentReadiness[] = [
  { name: 'claude', label: 'Claude Code', ready: true, reason: null },
  { name: 'codex', label: 'Codex', ready: true, reason: null },
  { name: 'cursor', label: 'Cursor', ready: false, reason: 'Not installed' },
  { name: 'opencode', label: 'OpenCode', ready: false, reason: 'Not installed' },
  { name: 'pi', label: 'Pi', ready: false, reason: 'Not installed' },
  { name: 'omp', label: 'OMP', ready: false, reason: 'Not installed' },
  { name: 'antigravity', label: 'Google Antigravity CLI', ready: false, reason: 'Not installed' },
];

// Text that wraps in a column reads the same without its spaces.
const unwrapped = (value: string) => value.replace(/[┃\s]/g, '');

// A Draft answer nobody changed ends its row, or runs up to the Inspector beside it.
const unedited = (answer: string) => new RegExp(`${answer} *(?:│|$)`, 'm');

async function mountWorkbench(
  opts: Partial<WorkbenchHostOptions> & { cwd: string },
  cfg: { columns?: number; rows?: number; mono?: boolean } = {},
) {
  const { createShellOptions } = await import('../src/tui-shell.ts');
  const { createWorkbenchController } = await import('../src/workbench/shell.ts');
  const runs: { args: string[]; project?: string }[] = [];
  const tasks: WorkbenchTask[] = [];
  let exited = false;
  const hostOpts: WorkbenchHostOptions = {
    cwd: opts.cwd,
    env: opts.env ?? { HOME: opts.cwd, XDG_CONFIG_HOME: join(opts.cwd, '.config') },
    environment: opts.environment ?? 'sandbox',
    ask: opts.ask ?? (async () => ({ text: 'Default answer.', answered: true })),
    run: opts.run ?? (async () => { }),
    platformScope: opts.platformScope,
    loadOutcomeCatalog: opts.loadOutcomeCatalog,
    previewReconcile: opts.previewReconcile ?? (() => ({ ok: true, lines: [] })),
    executeReconcile: opts.executeReconcile ?? (async () => ({ code: 0, lines: [] })),
    previewReconcileSync: opts.previewReconcileSync ?? (() => ({ ok: true, lines: [] })),
    executeReconcileSync: opts.executeReconcileSync ?? (async () => ({ code: 0, lines: [] })),
    bootstrapSkills: opts.bootstrapSkills,
    openUrl: opts.openUrl,
    inspectRepo: opts.inspectRepo,
    detectAgents: opts.detectAgents ?? (async () => READY_AGENTS),
    verifySandboxKey: opts.verifySandboxKey,
    saveSandboxKey: opts.saveSandboxKey,
    checkSandboxKeyStatus: opts.checkSandboxKeyStatus,
  };
  const ctrl = createWorkbenchController(hostOpts, {
    mono: cfg.mono,
    onRequestRun: (args, project) => runs.push({ args, project }),
    onRequestTask: task => tasks.push(task),
    onExit: () => { exited = true; },
  });
  const shellOpts = createShellOptions({
    mono: cfg.mono ?? isMonoColor(hostOpts.env),
    view: frame => ctrl.view(frame),
    keys: (key, frame) => ctrl.keys(key, frame),
    getActiveTab: () => ctrl.getActiveTab(),
    setActiveTab: next => ctrl.setActiveTab(next),
    onToggleInspector: frame => ctrl.toggleInspector(frame),
    onExit: () => { exited = true; },
  });
  const harness = await createFrameHarness({
    columns: cfg.columns ?? VIEWPORTS.medium.columns,
    rows: cfg.rows ?? VIEWPORTS.medium.rows,
    theme: shellOpts.theme,
    view: shellOpts.view,
    keys: shellOpts.keys,
  });
  return { harness, ctrl, runs, tasks, exited: () => exited };
}

// ---------- 1. Pure Node-22-safe Home router tests ----------

test('shared Home helpers map all 9 MCP clients, preserve untrimmed cwd, and build canonical argv', () => {
  assert.deepEqual(
    {
      claude: mcpMethodForClient('claude'),
      codex: mcpMethodForClient('codex'),
      antigravity: mcpMethodForClient('antigravity'),
      opencode: mcpMethodForClient('opencode'),
      vscode: mcpMethodForClient('vscode'),
      copilot: mcpMethodForClient('copilot'),
      omp: mcpMethodForClient('omp'),
      cursor: mcpMethodForClient('cursor'),
      pi: mcpMethodForClient('pi'),
    },
    {
      claude: 'CLI', codex: 'CLI', antigravity: 'CLI',
      opencode: 'JSON', vscode: 'JSON', copilot: 'JSON',
      omp: 'session', cursor: 'manual', pi: 'none',
    },
  );

  const spacedCwd = '/tmp/project with space ';
  assert.equal(resolveDirectoryPath(spacedCwd, spacedCwd), spacedCwd);
  assert.equal(resolveDirectoryPath('/tmp/base', '  sub/app  '), '/tmp/base/sub/app');

  const tokens = wizardCommandTokens({ env: {} });
  const catalog = buildAgentContext(undefined, tokens);
  const mcpArgs = buildHomeCommandArgs({
    id: 'mcp.add', catalog, tokens, environment: 'sandbox', env: {}, clientOverride: 'codex',
  });
  assert.deepEqual(mcpArgs, { ok: true, args: ['mcp', 'add', '--client', 'codex'], scoped: false });

  const reviewNeedClient = buildHomeCommandArgs({
    id: 'review', catalog, tokens, environment: 'production', env: {},
    saved: 'cursor', sessionOnly: true, baseRef: 'main',
  });
  assert.deepEqual(reviewNeedClient, { ok: false, reason: 'needs-review-client', scoped: true });

  const reviewOk = buildHomeCommandArgs({
    id: 'review', catalog, tokens, environment: 'production', env: {},
    baseRef: 'main', clientOverride: 'claude',
  });
  assert.deepEqual(reviewOk, {
    ok: true,
    args: ['review', '--base', 'main', '--client', 'claude', '--env', 'production'],
    scoped: true,
  });

  const excludedEnv = buildHomeCommandArgs({
    id: 'mcp.tutorial', catalog, tokens, environment: 'production', env: {},
  });
  assert.deepEqual(excludedEnv, { ok: true, args: ['mcp', 'tutorial'], scoped: false });
});

test('Ghostty batches the first Return with navigation without selecting through the next dialog', rich, async t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-ghostty' };
  t.after(() => { process.env = env; });
  const { harness, ctrl, runs } = await mountWorkbench({ cwd: makeTempDir(t), detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.input('\x1b[B\r\r');
  harness.assertContains('Returns and reversals');
  harness.assertAbsent('Inspect project');
  assert.deepEqual(runs, []);
});

test('Draft honors settled choices, current detected SDK, approval and the displayed receipt client', rich, async t => {
  const cwd = makeTempDir(t);
  const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
  saveAgentPreference(env, 'codex');
  const receipt = newReceipt({ repo: cwd, program: 'integration', pid: process.pid });
  receipt.client = 'claude';
  receipt.mode = 'manual';
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'Python', notificationPath: 'webhook endpoint' };
  receipt.context.sdkSource = 'detected';
  receipt.context.notificationSource = 'default';
  saveReceipt(receipt);
  writeFileSync(join(cwd, 'package.json'), '{"dependencies":{"@straddlecom/straddle":"1.0.0"}}');
  const plan = [
    '# Plan', '', '## Decisions', '| # | Decision | Answer | Source | Why |', '| --- | --- | --- | --- | --- |',
    '| 1 | Products | payouts | developer | Payroll |',
    '| 2 | Notification path | FIFO endpoint | developer | Order |', '',
  ].join('\n');
  const hash = approvalHash(plan);
  writeFileSync(join(cwd, INTEGRATION_PLAN), `- Plan state: Approved\n- Approval: sha256 ${hash}\n${plan}`);
  const { harness, ctrl, runs } = await mountWorkbench({ cwd, env });
  t.after(() => ctrl.dispose());
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  harness.press('f7');
  assert.match(harness.text(), unedited('1 Products +Payouts only'));
  assert.match(harness.text(), unedited('3 SDK +TypeScript'));
  assert.match(harness.text(), /4 Payment updates\s+FIFO endpoint/);
  harness.assertAbsent('Revise and re-approve');
  harness.press('1');
  harness.assertContains('Revise and re-approve');
  harness.press('escape');
  harness.assertAbsent('Revise and re-approve');

  receipt.context.planRevisionFor = hash;
  saveReceipt(receipt);
  ctrl.refreshAfterRun();
  harness.redraw();
  assert.match(harness.text(), unedited('1 Products +Charges'));
  harness.assertContains('Revise and re-approve');
  harness.press('f7');
  harness.assertContains('L Prepare handoff');
  harness.press('l');
  harness.assertContains('integration --client claude --mode manual');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration', '--client', 'claude', '--mode', 'manual'], project: cwd }]);
});

test('an empty Draft keeps unknown SDK and agent unset, including after the first edits are reverted', rich, async t => {
  const cwd = makeTempDir(t);
  const { harness, ctrl, runs } = await mountWorkbench({ cwd, detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  assert.match(harness.text(), unedited('3 SDK +Choose'));
  assert.match(harness.text(), unedited('5 Coding agent +Choose'));
  harness.press('3');
  harness.press('5');
  assert.match(harness.text(), /3 SDK\s+TypeScript\s+Edited/);
  assert.match(harness.text(), /5 Coding agent\s+Claude Code\s+Edited/);
  harness.press('escape');
  assert.match(harness.text(), unedited('3 SDK +Choose'));
  assert.match(harness.text(), unedited('5 Coding agent +Choose'));
  harness.press('l');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration'], project: cwd }]);
});

for (const edit of ['none', 'products', 'agent']) {
  test(`F5 changes the inspected Draft default without replacing edits (edit: ${edit})`, rich, async t => {
    const cwd = makeTempDir(t);
    const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
    saveAgentPreference(env, 'claude');
    const { harness, ctrl, runs } = await mountWorkbench({
      cwd, env, detectAgents: async () => READY_AGENTS.map(agent => ({ ...agent, ready: true, reason: null })),
    });
    t.after(() => ctrl.dispose());
    harness.press('f2');
    harness.press('enter');
    harness.press('d');
    harness.assertContains('L Launch Claude Code');
    if (edit === 'products') harness.press('1');
    if (edit === 'agent') { harness.press('5'); harness.press('5'); }
    harness.press('f5');
    harness.press('down');
    harness.press('enter');
    assert.equal(loadAgentPreference(env), 'codex');
    if (edit === 'products') assert.match(harness.text(), /1 Products\s+Payouts only\s+Edited/);
    assert.equal(harness.contains('agent + handoff only'), edit !== 'none');
    assert.match(harness.text(), edit === 'agent' ? /5 Coding agent\s+Cursor\s+Edited/ : unedited('5 Coding agent +Codex'));
    harness.assertContains(edit === 'agent' ? 'L Launch Cursor' : 'L Launch Codex');
    harness.press('l');
    const args = edit === 'agent' ? ['integration', '--client', 'cursor', '--mode', 'auto'] : ['integration', '--client', 'codex'];
    harness.assertContains(args.join(' '));
    harness.press('down');
    harness.press('enter');
    assert.deepEqual(runs, [{ args, project: cwd }]);
  });
}

test('Draft follows late detection and keeps the only ready agent while refreshing', rich, async t => {
  const cwd = makeTempDir(t);
  let check = Promise.withResolvers<readonly AgentReadiness[]>();
  const { harness, ctrl, runs } = await mountWorkbench({ cwd, detectAgents: () => check.promise });
  t.after(() => ctrl.dispose());
  const resolveReady = async (name: string) => {
    check.resolve(READY_AGENTS.filter(agent => agent.name === name));
    await new Promise(resolve => setImmediate(resolve));
    harness.redraw();
  };
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  harness.press('1');
  await resolveReady('claude');
  harness.assertContains('L Launch Claude Code');
  check = Promise.withResolvers();
  ctrl.refreshAfterRun();
  harness.redraw();
  harness.assertContains('L Launch Claude Code');
  await resolveReady('claude');
  assert.match(harness.text(), unedited('5 Coding agent +Claude Code'));
  check = Promise.withResolvers();
  ctrl.refreshAfterRun();
  await resolveReady('codex');
  assert.match(harness.text(), /1 Products\s+Payouts only\s+Edited/);
  assert.match(harness.text(), unedited('5 Coding agent +Codex'));
  harness.press('escape');
  harness.assertContains('L Launch Codex');
  harness.press('l');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration', '--client', 'codex'], project: cwd }]);
});

test('a portable Draft stays manual even after F5 changes the launcher preference', rich, async t => {
  const cwd = makeTempDir(t);
  const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), CLAUDECODE: '1' };
  const receipt = newReceipt({ repo: cwd, program: 'integration', pid: process.pid });
  receipt.mode = 'manual';
  saveReceipt(receipt);
  const { harness, ctrl, runs } = await mountWorkbench({ cwd, env });
  t.after(() => ctrl.dispose());
  harness.press('f5');
  harness.press('down');
  harness.press('enter');
  assert.equal(loadAgentPreference(env), 'codex');
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  assert.match(harness.text(), /5 Coding agent\s+Existing agent/);
  harness.press('l');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration', '--mode', 'manual'], project: cwd }]);
});

test('a Draft inside a coding agent prepares a handoff until the developer switches to Launch agent', rich, async t => {
  const cwd = makeTempDir(t);
  const { harness, ctrl, runs } = await mountWorkbench({
    cwd, env: { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), CODEX_THREAD_ID: 'thread-1' },
  });
  t.after(() => ctrl.dispose());
  const launch = () => { for (const key of ['l', 'down', 'enter']) harness.press(key); };
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  assert.match(harness.text(), unedited('6 Handoff +Use existing session'));
  harness.assertContains('L Prepare handoff');
  launch();
  harness.press('6');
  harness.assertContains('L Launch Codex');
  launch();
  assert.deepEqual(runs.map(run => run.args), [
    ['integration', '--client', 'codex', '--mode', 'manual'],
    ['integration', '--client', 'codex', '--mode', 'auto'],
  ]);
});

test('Files chooses a capability before approval, and Sub-tab moves on to Quickstart and Outcomes', rich, async t => {
  const cwd = makeTempDir(t);
  const { harness, ctrl, runs } = await mountWorkbench({ cwd, detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  harness.press('s');
  harness.press('a');
  harness.assertContains('Returns and reversals');
  harness.press('down');
  harness.press('enter');
  harness.assertContains('add payouts');
  harness.press('enter');
  assert.deepEqual(runs, []);
  harness.press('s');
  harness.assertContains('L Start');
  harness.press('s');
  harness.assertContains('L Launch Sandbox Test');
  harness.press('s');
  harness.assertContains('1 Products');
});

type Harness = Awaited<ReturnType<typeof mountWorkbench>>['harness'];

// Fills in the open Quickstart form: the idea, then Enter through the first target to Start.
function startQuickstart(harness: Harness, idea = 'a bakery') {
  harness.type(idea);
  harness.press('enter');
  harness.press('enter');
  harness.press('enter');
}

const recipes = (): OutcomeCatalog =>
  loadOutcomeCatalog({ kind: 'local', path: SKILLS_SOURCE, pluginVersion: '0.1.8', contentSha256: '', skills: {}, auditAreas: new Map() });

const APPROVED_PLAN = (() => {
  const body = [
    '# Plan', '', '## Verification', '| Scenario | Create with | Must observe | Proves |', '| --- | --- | --- | --- |',
    '| Happy path | charge `paid` | `paid` | Fulfillment |', '',
  ].join('\n');
  return `- Plan state: Approved\n- Approval: sha256 ${approvalHash(body)}\n${body}`;
})();

test('a Quickstart form starts one typed task for the open folder, and never puts the idea on a command line', rich, async t => {
  const cwd = makeTempDir(t);
  const { harness, ctrl, runs, tasks } = await mountWorkbench({ cwd, detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.press('2');
  harness.type('refund chg_123');
  harness.press('enter');
  harness.assertContains('Remove the credential, payment ID or personal detail');
  assert.equal(tasks.length, 0);
  for (let i = 0; i < 'refund chg_123'.length; i++) harness.press('backspace');
  startQuickstart(harness);
  assert.equal(tasks.length, 1);
  const task = tasks[0]!;
  assert.ok(task.kind === 'quickstart');
  assert.equal(task.repo, cwd);
  assert.equal(task.client, undefined);
  assert.equal(task.payload.idea, 'a bakery');
  assert.equal(task.payload.whoGetsPaid, undefined);
  assert.ok(task.payload.destination.mode === 'new-folder' || task.payload.destination.mode === 'this-folder');
  assert.deepEqual(runs, []);
});

test('starting Quickstart from Production switches to Sandbox only after consent, and an unsaved agent choice goes with it', rich, async t => {
  const cwd = makeTempDir(t);
  const blocked = join(cwd, 'not-a-dir');
  writeFileSync(blocked, '');
  const { harness, ctrl, tasks } = await mountWorkbench({ cwd, env: { HOME: blocked, XDG_CONFIG_HOME: blocked }, detectAgents: async () => READY_AGENTS });
  t.after(() => ctrl.dispose());
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  harness.press('enter'); // Claude Code, which cannot be saved here.
  harness.press('2');
  harness.type('a bakery');
  harness.press('f10');
  harness.press('down');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'production');
  harness.focus('quickstart-start');
  harness.press('enter');
  harness.assertContains('requires Sandbox');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'production');
  assert.equal(tasks.length, 0);
  harness.focus('quickstart-start');
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'sandbox');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.client, 'claude');
});

test('a live payment read leaves the Workbench for the investigate command, and only after approval', rich, async t => {
  const { harness, ctrl, runs } = await mountWorkbench({ cwd: makeTempDir(t), detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.press('ctrl+p');
  harness.type('investigate live');
  harness.press('enter');
  harness.assertContains('straddle-wizard investigate');
  harness.press('enter');
  assert.deepEqual(runs, []);
  harness.press('ctrl+p');
  harness.type('investigate live');
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['investigate'], project: undefined }]);
});

test('Outcomes lists the whole catalog once the skills arrive and starts one typed task after Cancel is passed over', rich, async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { [INTEGRATION_PLAN]: APPROVED_PLAN });
  const fetched = Promise.withResolvers<void>();
  let ready = false;
  let catalogReads = 0;
  const { harness, ctrl, runs, tasks } = await mountWorkbench({
    cwd, detectAgents: async () => [],
    bootstrapSkills: () => fetched.promise,
    loadOutcomeCatalog: () => {
      catalogReads += 1;
      return ready
        ? recipes()
        : { kind: 'unavailable', reason: 'No verified plugin yet.' };
    },
  });
  t.after(() => ctrl.dispose());
  harness.press('f2');
  harness.press('enter');
  harness.press('escape');
  assert.equal(catalogReads, 0, 'Home reads no outcome catalog');
  harness.press('d');
  harness.press('s');
  harness.press('s');
  harness.assertContains('L Start');
  assert.equal(catalogReads, 0, 'Draft, Files and Quickstart do not need the outcome catalog');
  harness.press('escape');
  harness.press('o');
  assert.equal(ctrl.getActiveTab(), 'Workspace');
  harness.assertContains('No verified plugin yet.');
  ready = true;
  fetched.resolve();
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  for (const words of [
    'My customer pays successfully', 'The bank declines the payment', 'The bank returns a payment after I ship', 'My customer is under review',
    'The customer disputes the payment as unauthorized', 'A bank connection is held for review',
  ]) harness.assertContains(words);
  harness.assertAbsent('more');
  harness.press('enter');
  harness.assertContains('Try this outcome?');
  harness.press(']');
  assert.equal(ctrl.getActiveTab(), 'Workspace', 'the approval keeps every key');
  harness.press('enter');
  assert.equal(tasks.length, 0);
  harness.press('down');
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.ok(task!.kind === 'test' && task.payload.kind === 'experiment' && task.payload.choice.kind === 'catalog');
  assert.equal(task.repo, cwd);
  assert.equal(task.payload.planFile, INTEGRATION_PLAN);
  assert.equal(task.payload.choice.entry.id, 'failed-before-funding');

  harness.press('w');
  harness.type('why does sk_test_abc123 fail');
  harness.press('enter');
  assert.equal(tasks.length, 1);
  harness.assertContains('Remove the credential');
  harness.press('escape');

  harness.press('f10');
  harness.press('down');
  harness.press('enter');
  for (const key of ['r', 'enter']) {
    harness.press(key);
    harness.assertContains('requires Sandbox');
    harness.assertAbsent('Try this outcome?');
    harness.press('enter');
    assert.equal(ctrl.getEnvironment(), 'production');
  }
  assert.equal(tasks.length, 1);
  assert.deepEqual(runs, []);
});

test('Outcomes asks for a project before it reads plans or recipes, and comes back once one is inspected', rich, async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { [INTEGRATION_PLAN]: APPROVED_PLAN });
  let catalogReads = 0;
  const { harness, ctrl } = await mountWorkbench({
    cwd, detectAgents: async () => [], loadOutcomeCatalog: () => { catalogReads += 1; return recipes(); },
  });
  t.after(() => ctrl.dispose());
  harness.press('o');
  harness.assertContains('F2 Inspect project');
  harness.assertAbsent('My customer pays');
  for (const key of ['l', 'r', 'w']) harness.press(key);
  harness.assertContains('F2 Inspect project');
  assert.equal(catalogReads, 0);
  assert.equal(ctrl.getSnapshot(), null);
  harness.press('enter');
  harness.assertContains('Inspect project (read-only)');
  harness.press('enter');
  harness.assertContains('My customer pays successfully');
});

// Each key the footer offers, and what it brings up. Three more sub-tabs on from Outcomes is Quickstart.
const SUB_TAB = { keys: ['s', 's', 's'], shows: 'L Start' } as const;
const INSPECTOR = { keys: ['f7'], shows: 'Inspector · Outcomes' } as const;
const KEYS = { keys: ['?'], shows: 'Keyboard Shortcuts' } as const;
const OUTCOMES_STATES = [
  {
    state: 'no project', inspect: false, files: {}, recipes: true,
    shows: ['F2 Inspect project'], hides: ['My customer pays successfully', 'No approved plan'],
    footer: { 'S Sub-tab': SUB_TAB, '? Keys': KEYS },
  },
  {
    state: 'recipes missing', inspect: true, files: {}, recipes: false,
    shows: ['No verified plugin yet.', 'L Launch Sandbox Test'], hides: ['My customer pays successfully'],
    footer: { 'L Launch': { keys: ['l'], shows: 'straddle-wizard test' }, 'S Sub-tab': SUB_TAB, '? Keys': KEYS },
  },
  {
    state: 'no approved plan', inspect: true, files: {}, recipes: true,
    shows: ['No approved plan', 'Outcome', 'Recipe', 'My customer pays successfully', 'charge paid'], hides: ['L Launch'],
    footer: { 'S Sub-tab': SUB_TAB, 'F7 Inspector': INSPECTOR, '? Keys': KEYS },
  },
  {
    state: 'an approved plan', inspect: true, files: { [INTEGRATION_PLAN]: APPROVED_PLAN }, recipes: true,
    shows: ['Outcome', 'Recipe', 'A bank connection is held for review', 'charge reversed_insufficient_funds'], hides: ['No approved plan', 'Needs', 'L Launch'],
    footer: {
      'Enter Try': { keys: ['enter'], shows: 'Try this outcome?' }, 'R Required': { keys: ['r'], shows: 'Run the required checks?' },
      'W Own words': { keys: ['w'], shows: 'Describe another outcome' }, 'S Sub-tab': SUB_TAB, 'F7 Inspector': INSPECTOR,
    },
  },
] as const;

for (const { state, inspect, files, recipes: arrived, shows, hides, footer } of OUTCOMES_STATES) {
  test(`Outcomes with ${state} draws that state, and every key in its footer does something`, rich, async t => {
    const cwd = makeTempDir(t);
    writeFiles(cwd, { 'package.json': '{}', ...files });
    const open = async () => {
      const { harness, ctrl } = await mountWorkbench({
        cwd, detectAgents: async () => [], loadOutcomeCatalog: () => arrived ? recipes() : { kind: 'unavailable', reason: 'No verified plugin yet.' },
      });
      t.after(() => ctrl.dispose());
      for (const key of [...(inspect ? ['f2', 'enter'] : []), 'o']) harness.press(key);
      return harness;
    };
    const harness = await open();
    for (const part of shows) harness.assertContains(part);
    for (const part of hides) harness.assertAbsent(part);
    assert.deepEqual(harness.line(33).trim().split(/ {2,}/), [...Object.keys(footer), 'Esc Home']);
    for (const [name, { keys, shows: reached }] of Object.entries(footer)) {
      const pressed = await open();
      pressed.assertAbsent(reached);
      for (const key of keys) pressed.press(key);
      assert.ok(pressed.contains(reached), `${name} did nothing\n${pressed.text()}`);
    }
  });
}

test('the guided Test that stands in for missing recipes keeps the approved plan', rich, async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { [INTEGRATION_PLAN]: APPROVED_PLAN });
  const { harness, ctrl, tasks } = await mountWorkbench({
    cwd, detectAgents: async () => [], loadOutcomeCatalog: () => ({ kind: 'unavailable', reason: 'No verified plugin yet.' }),
  });
  t.after(() => ctrl.dispose());
  for (const key of ['f2', 'enter', 'o', 'l']) harness.press(key);
  assert.deepEqual(tasks.map(task => task.payload), [{ kind: 'required', planFile: INTEGRATION_PLAN }]);
});

test('a corrupt cache lock leaves Workspace usable and reports catalog failure in Outcomes', rich, async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { '.cache/straddle-wizard/release.json.sqlite': 'corrupt', [INTEGRATION_PLAN]: APPROVED_PLAN });
  const { Workspace } = await import('../src/preview.ts');
  const workspace = new Workspace({
    show() { assert.fail('Expected the Workbench host'); }, release() { },
    async runWorkbench(opts) {
      const { harness, ctrl } = await mountWorkbench({ ...opts, detectAgents: async () => [] });
      t.after(() => ctrl.dispose());
      harness.press('f2');
      harness.press('enter');
      harness.press('d');
      harness.assertContains('1 Products');
      harness.press('s');
      harness.press('s');
      harness.assertContains('L Start');
      harness.press('escape');
      harness.press('o');
      harness.assertContains('Cannot read the outcome catalog');
      return 0;
    },
  });
  await workspace.home({ repo: cwd, env: { HOME: cwd, STRADDLE_WIZARD_OFFLINE: '1' } }, async () => { });
});

test('the real host reconciles the local store after a preview, and names why a target or the catalog is unavailable', async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { '.config/straddle/platform.toml': "integration_type = 'saas'\ncurrent_account = 'tenantB'\n" });
  const env = { HOME: cwd, USERPROFILE: cwd, STRADDLE_API_KEY: 'sk_test_synthetic', STRADDLE_WIZARD_OFFLINE: '1' };
  let host: WorkbenchHostOptions | undefined;
  const { Workspace } = await import('../src/preview.ts');
  for (const bundlePath of [SKILLS_SOURCE, undefined]) {
    const workspace = new Workspace({ show() { assert.fail('Expected the Workbench host'); }, release() { }, async runWorkbench(opts) { host = opts; return 0; } });
    await workspace.home({ repo: cwd, env, bundlePath }, async () => { });
    const catalog = host!.loadOutcomeCatalog!();
    if (bundlePath) assert.equal(catalog.kind === 'available' && catalog.entries.length, 6);
    else assert.equal(catalog.kind, 'unavailable');
  }
  assert.deepEqual(host!.platformScope!(), { integrationType: 'saas', currentAccount: 'tenantB' });
  const target = { environment: 'sandbox', mode: 'all', integrationType: 'saas', accountId: 'tenantA' } as const;
  for (const preview of [host!.previewReconcile(target), host!.previewReconcileSync(target)]) {
    assert.ok(preview.ok);
    assert.equal(preview.scope.accountId, 'tenantA');
    assert.match(preview.command, /--account tenantA/);
  }
  const unsynced = await host!.executeReconcile(target, t.signal);
  assert.equal(unsynced.code, 0, unsynced.lines.join('\n'));
  assert.equal(unsynced.definitive, false);
  assert.deepEqual(unsynced.summary?.resources.map(({ status }) => status), ['never_synced', 'never_synced']);
  for (const [payload, expected] of [
    [{ ...target, accountId: undefined }, /--account/],
    [{ ...target, integrationType: 'direct', accountId: undefined }, /conflicts with platform\.toml/],
    [{ ...target, environment: 'production' }, /Production key/],
  ] as const) {
    for (const refused of [host!.previewReconcile(payload), host!.previewReconcileSync(payload)]) {
      assert.ok(!refused.ok);
      assert.match(refused.message, expected);
    }
    assert.equal((await host!.executeReconcile(payload, t.signal)).code, 2);
    assert.equal((await host!.executeReconcileSync(payload, t.signal)).code, 2);
  }
});

test('Home fetches skills in the background, stops for a launch, resumes an interrupted fetch, and aborts on exit', rich, async t => {
  const fetches: { signal: AbortSignal; fetch: PromiseWithResolvers<void> }[] = [];
  const { harness, ctrl, tasks } = await mountWorkbench({
    cwd: makeTempDir(t), detectAgents: async () => [],
    bootstrapSkills: signal => {
      const fetch = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => fetch.resolve());
      fetches.push({ signal, fetch });
      return fetch.promise;
    },
  });
  t.after(() => ctrl.dispose());
  assert.equal(fetches.length, 1);
  harness.assertContains('1 Build');
  harness.press('f4');
  harness.assertContains('Ask');
  harness.press('escape');

  harness.press('2');
  startQuickstart(harness);
  assert.equal(tasks.length, 1);
  assert.equal(fetches[0]!.signal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  ctrl.refreshAfterRun();
  assert.equal(fetches.length, 2);

  fetches[1]!.fetch.reject(new Error('GitHub is unreachable'));
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.assertAbsent('unreachable');
  ctrl.refreshAfterRun();
  assert.equal(fetches.length, 2, 'a finished fetch is not repeated');

  const exiting = await mountWorkbench({
    cwd: makeTempDir(t), detectAgents: async () => [],
    bootstrapSkills: async signal => { fetches.push({ signal, fetch: Promise.withResolvers<void>() }); },
  });
  exiting.ctrl.dispose();
  assert.equal(fetches[2]!.signal.aborted, true);
});

test('Ask defaults to Cancel, retains unanswered drafts and clears completed questions', rich, async t => {
  const decisions: boolean[] = [];
  const { harness, ctrl } = await mountWorkbench({
    cwd: makeTempDir(t), detectAgents: async () => READY_AGENTS.slice(0, 1),
    ask: async (_question, _client, _signal, _update, confirm) => {
      const accepted = await confirm();
      decisions.push(accepted);
      return { text: accepted ? 'Docs answer' : 'No plugin available', answered: accepted };
    },
  });
  t.after(() => ctrl.dispose());
  harness.press('f4');
  harness.type('How do holds work?');
  harness.press('enter');
  harness.assertContains('Download the Straddle skills?');
  assert.deepEqual(decisions, []);
  harness.press('enter');
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  assert.deepEqual(decisions, [false]);
  harness.assertContains('No answer returned');
  harness.press('escape');
  harness.press('f4');
  harness.assertContains('How do holds work?');
  harness.press('enter');
  harness.press('escape');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(decisions, [false, false], 'Esc settles the pending decision');
  harness.press('f4');
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  assert.deepEqual(decisions, [false, false, true]);
  harness.assertContains('Docs answer');
  harness.press('escape');
  harness.press('f4');
  harness.assertAbsent('How do holds work?');
});

test('Setup refreshes the key store after a child and gates key entry from Production', rich, async t => {
  let checks = 0;
  const { harness, ctrl } = await mountWorkbench({
    cwd: makeTempDir(t), environment: 'production', detectAgents: async () => [],
    checkSandboxKeyStatus: async () => ++checks === 1 ? 'not-set' : 'connected',
  });
  t.after(() => ctrl.dispose());
  ctrl.refreshAfterRun();
  assert.equal(checks, 0);
  harness.press('u');
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.assertContains('○ K Sandbox key');
  ctrl.refreshAfterRun();
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.assertContains('✓ K Sandbox key');
  harness.press('k');
  harness.assertContains('requires Sandbox');
  harness.press('down');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'sandbox');
  harness.assertContains('Paste or type a Sandbox key');
});

test('F5 keeps the selected agent when readiness arrives during navigation', rich, async t => {
  const cwd = makeTempDir(t);
  const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
  const pending = Promise.withResolvers<readonly AgentReadiness[]>();
  const { harness, ctrl } = await mountWorkbench({ cwd, env, detectAgents: () => pending.promise });
  t.after(() => ctrl.dispose());
  harness.press('f5');
  harness.press('down');
  pending.resolve(READY_AGENTS.filter(agent => agent.name === 'codex'));
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.press('enter');
  assert.equal(loadAgentPreference(env), 'codex');
});

test('palette closes for unavailable Resume and opens Dashboard webhooks only after explicit consent', rich, async t => {
  const opened: string[] = [];
  const { harness, ctrl, runs } = await mountWorkbench({
    cwd: makeTempDir(t), detectAgents: async () => [],
    openUrl: url => { opened.push(url); return true; },
  });
  t.after(() => ctrl.dispose());
  harness.press('ctrl+p');
  harness.type('resume');
  harness.press('enter');
  harness.assertAbsent('Command Palette');
  harness.assertContains('Inspect a project first');
  for (const approve of [false, true]) {
    harness.press('ctrl+p');
    harness.type('dashboard.webhooks');
    harness.assertContains('Dashboard webhooks');
    harness.press('enter');
    harness.assertContains('https://dashboard.straddle.com/webhooks');
    harness.assertContains('Select Sandbox + matching account');
    harness.assertContains('Open in Dashboard');
    assert.deepEqual(opened, []);
    if (approve) harness.press('down');
    harness.press('enter');
  }
  assert.deepEqual(opened, ['https://dashboard.straddle.com/webhooks']);
  assert.deepEqual(runs, []);
});

// ---------- 2. Day-0 Home zero-scan, 58/42 geometry, compact 40x12 & 60x18 visibility, NO_COLOR ----------

test('Day-0 uninspected Home runs zero repo/key checks, hides Resume, keeps 58/42 span at 120 cols, shows all 6 rows at 40x12 & 60x18, and passes NO_COLOR', rich, async t => {
  const cwd = makeTempDir(t);
  let inspectCalls = 0;
  let keyChecks = 0;
  const { harness, ctrl } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    inspectRepo: dir => { inspectCalls += 1; return makeSnapshot(dir); },
    checkSandboxKeyStatus: async () => { keyChecks += 1; return 'not-set'; },
  }, { columns: 120, rows: 34 });
  t.after(() => ctrl.dispose());

  assert.equal(inspectCalls, 0, 'Day-0 Home must not inspect repo on startup');
  assert.equal(keyChecks, 0, 'Day-0 Home must not probe Sandbox key status on startup');
  harness.assertAbsent('R Resume');
  harness.assertAbsent('R  Resume');

  const card1 = harness.find('1 Build');
  const card2 = harness.find('2 Quickstart');
  assert.ok(card1 && card2, 'Expected both Command Stage cards at 120x34');
  const gap = 2;
  const usable = harness.columns() - 2 * 2 - gap;
  assert.equal(card2.x - card1.x - gap, Math.floor(usable * 0.58));

  for (const size of [VIEWPORTS.tiny, VIEWPORTS.compact] as const) {
    harness.resize(size.columns, size.rows);
    harness.assertDimensions(size.columns, size.rows);
    const screenText = harness.text();
    assert.match(screenText, /1 Build/i, `Missing 1 Build at ${size.columns}x${size.rows}`);
    assert.match(screenText, /2 Quickstart/i, `Missing 2 Quickstart at ${size.columns}x${size.rows}`);
    for (const pattern of [/M\s+Migrate/, /A\s+Add feature/, /C\s+Audit & review/, /I\s+Investigate/, /O\s+Outcomes/, /U\s+Setup/]) {
      assert.match(screenText, pattern, `Missing ${pattern} at ${size.columns}x${size.rows}`);
    }
  }

  const monoRig = await mountWorkbench({
    cwd,
    env: { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), NO_COLOR: '1' },
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
  }, { columns: 80, rows: 24 });
  t.after(() => monoRig.ctrl.dispose());
  monoRig.harness.assertMonoClean();
  monoRig.harness.press(']');
  monoRig.harness.assertMonoClean();
  monoRig.harness.press(']');
  monoRig.harness.assertMonoClean();
  monoRig.harness.press(']');
  monoRig.harness.assertMonoClean();
});

// ---------- 3. Conditional R Resume for found receipt, open-plan-only, and invalid receipt ----------

test('Home R Resume dispatches real resume for found receipt, opens Draft for open-plan-only, and shows non-destructive notice for invalid receipt', rich, async t => {
  // Case 1: found receipt -> dispatches ['resume']
  const foundDir = makeTempDir(t);
  const receipt = newReceipt({ repo: foundDir, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  saveReceipt(receipt);
  const rig1 = await mountWorkbench({
    cwd: foundDir,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    inspectRepo: dir => makeSnapshot(dir, { receipt, receiptKind: 'found' }),
  });
  t.after(() => rig1.ctrl.dispose());
  rig1.harness.press('f2');
  rig1.harness.press('enter'); // Inspect this directory
  rig1.harness.assertContains('Resume');
  rig1.harness.press('r');
  rig1.harness.assertContains('Resume saved work');
  // Cancel is default (index 0); pressing down + enter approves launch.
  rig1.harness.press('down');
  rig1.harness.press('enter');
  assert.deepEqual(rig1.runs, [{ args: ['resume'], project: foundDir }]);

  // Case 2: open-plan-only (no receipt) -> opens Workspace -> Draft
  const openPlanDir = makeTempDir(t);
  writeFileSync(join(openPlanDir, INTEGRATION_PLAN), '# Plan\n\n## Decisions\n| # | Decision | Answer | Source | Why |\n| --- | --- | --- | --- | --- |\n| 1 | Products | open | open | TBD |\n');
  const rig2 = await mountWorkbench({
    cwd: openPlanDir,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
  });
  t.after(() => rig2.ctrl.dispose());
  rig2.harness.press('f2');
  rig2.harness.press('enter');
  rig2.harness.assertContains('Open plan decisions');
  rig2.harness.press('r');
  assert.equal(rig2.ctrl.getActiveTab(), 'Workspace');
  rig2.harness.assertContains('L Launch Claude Code');
  assert.deepEqual(rig2.runs, []);

  // Case 3: invalid receipt -> non-destructive notice leaving file untouched
  const badDir = makeTempDir(t);
  mkdirSync(join(badDir, '.straddle-wizard'), { recursive: true });
  writeFileSync(receiptPath(badDir), '{broken json');
  const rig3 = await mountWorkbench({
    cwd: badDir,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    inspectRepo: dir => makeSnapshot(dir, { receipt: null, receiptKind: 'invalid' }),
  });
  t.after(() => rig3.ctrl.dispose());
  rig3.harness.press('f2');
  rig3.harness.press('enter');
  rig3.harness.press('r');
  rig3.harness.assertContains('Saved receipt is unreadable');
  rig3.harness.assertContains('Wizard left the file unchanged.');
  assert.equal(readFileSync(receiptPath(badDir), 'utf8'), '{broken json');
  assert.deepEqual(rig3.runs, []);
});

// ---------- 4. Day-0 launch chaining through Inspect + Choose another directory + invalid path rejection ----------

test('Day-0 project-scoped launch validates directory input, requires re-consent for changed directory, and chains into launch approval', rich, async t => {
  const cwd = makeTempDir(t);
  const altProject = makeTempDir(t);
  const inspectedDirs: string[] = [];
  const { harness, ctrl, runs } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    inspectRepo: dir => { inspectedDirs.push(dir); return makeSnapshot(dir); },
  });
  t.after(() => ctrl.dispose());

  harness.press('1'); // Build integration on Day-0 uninspected Home
  harness.assertContains('Inspect project (read-only)');
  harness.assertContains('Read local manifests and source');
  assert.deepEqual(inspectedDirs, []);

  // Choose another directory…
  harness.press('down');
  harness.press('enter');
  harness.assertContains('Project directory');

  // Invalid path shows inline error without calling inspectRepo
  for (let i = 0; i < cwd.length + 4; i++) harness.press('backspace');
  harness.type(join(cwd, 'does-not-exist-xyz'));
  harness.press('enter');
  harness.assertContains('Not an accessible directory');
  assert.deepEqual(inspectedDirs, []);

  // Valid alternate directory returns to Inspect consent (never auto-inspects) and chains into Launch approval
  for (let i = 0; i < 80; i++) harness.press('backspace');
  harness.type(altProject);
  harness.press('enter');
  harness.assertContains('Inspect project');
  harness.assertContains(altProject);
  assert.deepEqual(inspectedDirs, [], 'Choosing another directory must still require explicit Inspect confirmation');

  harness.press('enter'); // Confirm Inspect -> chains straight into Launch approval
  assert.deepEqual(inspectedDirs, [altProject]);
  harness.assertContains('Full integration');
  harness.assertContains(altProject);

  harness.press('enter');
  assert.deepEqual(runs, []);
  harness.assertAbsent('Full integration');
  harness.press('1');
  harness.assertContains('Full integration');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration'], project: altProject }]);
});

// ---------- 5. Keys (? and F1), Ask (F4) private blocking + wipe on Esc + streaming abort preserving safe draft ----------

test('Ask shows the handoff to paste without sending the question to either agent', rich, async t => {
  const agents = Promise.withResolvers<readonly AgentReadiness[]>();
  const { harness, ctrl } = await mountWorkbench({
    cwd: makeTempDir(t), detectAgents: () => agents.promise, ask: async () => assert.fail('a handoff must not start an agent'),
  });
  t.after(() => ctrl.dispose());
  harness.press('f4');
  harness.type('What is a paykey?');
  harness.press('enter');
  agents.resolve(READY_AGENTS);
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.press('down');
  harness.press('down');
  harness.assertContains('Show handoff text');
  harness.press('enter');
  harness.assertContains('Your agent’s permissions apply: project, account, tools');
  harness.assertContains('Use the straddle-ask skill.');
  harness.assertContains('What is a paykey?');
});

test('both ? and F1 open Keys, F4 blocks private input and wipes it on Esc while preserving safe interrupted drafts', rich, async t => {
  const cwd = makeTempDir(t);
  let askCalls = 0;
  let submitted = '';
  let aborted = false;
  const { harness, ctrl } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    ask: (question, _client, signal) => {
      submitted = question;
      askCalls += 1;
      return new Promise(resolve => {
        signal?.addEventListener('abort', () => { aborted = true; resolve(null); });
      });
    },
  });
  t.after(() => ctrl.dispose());

  // ? opens Keys
  harness.press('?');
  harness.assertContains('Keyboard Shortcuts');
  harness.press('escape');
  harness.assertAbsent('Keyboard Shortcuts');

  // F1 also opens Keys
  harness.press('f1');
  harness.assertContains('Keyboard Shortcuts');
  harness.press('escape');
  harness.assertAbsent('Keyboard Shortcuts');

  // F4 blocks credentials & payment IDs and clears private draft on Esc
  harness.press('f4');
  harness.assertContains('Ask Public Docs');
  harness.type('Check sk_test_secret_999 and chg_123456');
  harness.press('enter');
  assert.equal(askCalls, 0);
  harness.assertContains('Remove the credential or payment ID before asking.');
  harness.press('escape');
  harness.assertAbsent('Ask Public Docs');

  // Reopen F4: rejected private input must NOT reappear!
  harness.press('f4');
  harness.assertAbsent('sk_test_secret_999');
  harness.assertAbsent('chg_123456');

  // Safe question streams; Esc aborts AbortController and preserves safe draft
  harness.type('p0 payouts?');
  harness.assertContains('p0 payouts?');
  harness.assertAbsent('Privacy and data');
  assert.equal(askCalls, 0);
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  assert.equal(askCalls, 1);
  assert.equal(submitted, 'p0 payouts?');
  harness.assertContains('Checking sources');
  harness.press('escape');
  assert.equal(aborted, true, 'Esc during Ask streaming must abort the AbortController');

  harness.press('f4');
  harness.assertContains('p0 payouts?');
});

// ---------- 6. Setup 9-client table, lazy key check, failed save keeps keyConnected=false, K fixed-mask ----------

test('Setup renders exact 9-client MCP methods, checks Sandbox key lazily, enforces fixed 8-bullet mask, and marks connected only after successful save', rich, async t => {
  const cwd = makeTempDir(t);
  let keyChecks = 0;
  let verifyCalls = 0;
  let saveShouldSucceed = false;
  let savedKeyReceived = '';
  const { harness, ctrl } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    checkSandboxKeyStatus: async () => { keyChecks += 1; return 'not-set'; },
    verifySandboxKey: async () => { verifyCalls++; return { ok: true, access: 'Direct' }; },
    saveSandboxKey: async key => {
      savedKeyReceived = key;
      return saveShouldSucceed ? { ok: true } : { ok: false, reason: 'Keychain locked' };
    },
  }, { columns: 100, rows: 30 });
  t.after(() => ctrl.dispose());

  assert.equal(keyChecks, 0);
  harness.press('u'); // Open Setup tab
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  assert.equal(keyChecks, 1, 'Setup must lazily probe Sandbox key status once when opened');
  harness.assertContains('○ K Sandbox key');

  // Verify exact row-to-method pairing for all 9 clients on rendered screen lines
  const lines = harness.screen().slice(harness.find('Headless')!.y);
  const expectedRows: readonly [string, string][] = [
    ['Claude Code', 'CLI'],
    ['Codex', 'CLI'],
    ['Cursor', 'manual'],
    ['OpenCode', 'JSON'],
    ['Pi', 'none'],
    ['OMP', 'session'],
    ['Google Antigravity CLI', 'CLI'],
    ['VS Code', 'JSON'],
    ['GitHub Copilot CLI', 'JSON'],
  ];
  for (const [label, method] of expectedRows) {
    const matching = lines.find(l => l.includes(label));
    assert.ok(matching, `Expected Setup table row for ${label}`);
    const afterLabel = matching.slice(matching.indexOf(label) + label.length);
    assert.match(afterLabel, new RegExp(`^\\s+${method}\\b`), `Expected ${label} MCP method ${method}, got: ${matching}`);
  }

  // Open K Sandbox key dialog: fixed 8-bullet mask with zero length/plaintext leak
  const longSecret = 'sk_test_super_secret_value_1234567890';
  harness.press('k');
  harness.assertContains('Sandbox API key');
  harness.press('enter');
  harness.assertContains('Enter a Sandbox key');
  harness.assertAbsent('Verify');
  assert.equal(verifyCalls, 0);
  harness.type('z');
  assert.deepEqual(harness.text().match(/•+/g), ['••••••••']);
  harness.press('enter');
  harness.assertContains('Verify');
  harness.press('enter');
  harness.assertAbsent('Verify');
  assert.equal(verifyCalls, 0, 'Verify defaults to Cancel');

  harness.press('k');
  harness.paste(`${longSecret}\n`);
  harness.assertContains('••••••••');
  harness.assertAbsent('•••••••••');
  harness.assertAbsent('sk_test_super');

  // Submit -> Cancel-default Verify -> choose Verify -> verify-only must NOT flip connected
  harness.press('enter');
  harness.assertContains('Verify');
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  harness.assertContains('✓ Verified · Direct');
  harness.assertContains('Save for Straddle CLI');
  assert.equal(ctrl.getSandboxKeyStatus(), 'not-set', 'Verify-only must not mark keyConnected');

  harness.press('enter');
  harness.assertAbsent('✓ Verified');
  assert.equal(savedKeyReceived, '', 'Save defaults to Cancel');
  assert.equal(ctrl.getSandboxKeyStatus(), 'not-set');
  harness.press('k');
  harness.paste(longSecret);
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.assertContains('✓ Verified · Direct');

  // Save fails -> keyConnected stays false and error is shown
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  assert.equal(savedKeyReceived, longSecret);
  harness.assertContains('Keychain locked');
  assert.equal(ctrl.getSandboxKeyStatus(), 'not-set', 'Failed saveSandboxKey must keep keyConnected false');
  harness.press('escape');

  // Now retry with save succeeding -> flips status to connected
  saveShouldSucceed = true;
  harness.press('k');
  harness.paste(longSecret);
  harness.press('enter');
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  assert.equal(ctrl.getSandboxKeyStatus(), 'connected');
  harness.press('escape');
  harness.assertContains('✓ K Sandbox key');
});

// ---------- 7. Review --base prompt, Palette mcp.add --client, Playbook routing ----------

test('C -> Review validates --base and names REVIEW_SKILL + REVIEW_REPORT, and Ctrl+P routes mcp.add --client and playbooks', rich, async t => {
  const cwd = makeTempDir(t);
  const { harness, ctrl, runs } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    inspectRepo: dir => makeSnapshot(dir),
  });
  t.after(() => ctrl.dispose());

  // Inspect first so Review launches cleanly
  harness.press('f2');
  harness.press('enter');

  // C -> Audit & review -> down to Review payment changes
  harness.press('c');
  harness.assertContains('Audit & review');
  harness.press('down');
  harness.press('enter');
  harness.assertContains('Review base ref');

  // Reject invalid flag-like ref
  for (let i = 0; i < 10; i++) harness.press('backspace');
  harness.type('--evil');
  harness.press('enter');
  harness.assertContains('Git base ref cannot start with "-"');

  // Enter valid base ref 'main'
  for (let i = 0; i < 10; i++) harness.press('backspace');
  harness.type('main');
  harness.press('enter');
  harness.assertContains(REVIEW_SKILL);
  harness.assertContains(REVIEW_REPORT);
  harness.assertContains('No prompt before a plugin download.');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs.at(-1), { args: ['review', '--base', 'main'], project: cwd });

  // Palette mcp.add prompts --client and dispatches exact argv
  harness.press('ctrl+p');
  harness.assertContains('Command Palette');
  harness.type('mcp.add');
  harness.press('enter');
  harness.assertContains('╭ Register MCP servers');
  harness.press('down'); // codex
  harness.press('enter');
  harness.assertContains('mcp add --client codex');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs.at(-1), { args: ['mcp', 'add', '--client', 'codex'], project: undefined });

  // Palette playbook routes straight to Investigate without launching
  const runsBefore = runs.length;
  harness.press('ctrl+p');
  harness.type('Reconcile payments');
  harness.press('enter');
  assert.equal(ctrl.getActiveTab(), 'Investigate');
  harness.assertContains('L Preview');
  harness.press('ctrl+p');
  harness.type('Review identity queue');
  harness.press('enter');
  harness.assertContains('Which customers and paykeys need identity review?');
  assert.equal(runs.length, runsBefore);
});

test('Playbooks lists all seven guides, and the Inspector reads the one selected', rich, async t => {
  const { harness, ctrl } = await mountWorkbench({ cwd: makeTempDir(t), detectAgents: async () => [] }, VIEWPORTS.wide);
  t.after(() => ctrl.dispose());
  harness.press('i');
  for (const { title } of PLAYBOOKS) harness.assertContains(title);
  harness.press('f7');
  for (const { answers, caveats, slug, sourceUrl } of PLAYBOOKS) {
    const shown = unwrapped(harness.screen().map(line => line.split('│')[1] ?? '').join(''));
    for (const part of [answers, ...caveats, sourceUrl]) assert.ok(shown.includes(unwrapped(part)), `${part}\n${harness.text()}`);
    harness.assertContains(slug, 'a long link breaks at a slash');
    for (const noise of ['**', 'acting account', 'straddle-wizard playbook']) harness.assertAbsent(noise);
    harness.press('down');
  }
});

test('Enter opens the guide in place of the table, and Esc returns to the same playbook', rich, async t => {
  const { harness, ctrl } = await mountWorkbench({ cwd: makeTempDir(t), detectAgents: async () => [] });
  t.after(() => ctrl.dispose());
  harness.press('i');
  for (const label of ['Playbook', 'Covers', 'Action', 'Payments, funding events']) harness.assertContains(label);
  for (const [index, { title, answers }] of PLAYBOOKS.entries()) {
    if (index === 0) continue;
    harness.press('down');
    harness.press('enter');
    harness.assertContains(title);
    harness.assertContains(answers);
    harness.assertAbsent('Covers');
    harness.assertContains('Esc Playbooks');
    assert.doesNotMatch(harness.focused(), /tabs/, 'the keys stay on the guide');
    harness.press('f7');
    harness.assertAbsent('Inspector ·');
    harness.press('escape');
    harness.assertContains('Covers');
    assert.ok(harness.contains(`▎${title}`), harness.text());
  }
  harness.press('escape');
  assert.equal(ctrl.getActiveTab(), 'Home');
});

test('a click only selects a playbook, and Enter on Reconcile payments opens Reconcile instead of its guide', rich, async t => {
  const { harness, ctrl } = await mountWorkbench({ cwd: makeTempDir(t), detectAgents: async () => [], platformScope: () => ({ integrationType: 'direct' }) });
  t.after(() => ctrl.dispose());
  harness.press('i');
  for (const title of ['Check payment progress', 'Reconcile payments']) {
    const at = harness.find(title)!;
    harness.click(at.x, at.y);
    assert.ok(harness.contains(`▎${title}`), harness.text());
    harness.assertContains('Covers');
  }
  harness.press('enter');
  harness.assertContains('L Preview');
  harness.press('f7');
  harness.assertContains('Inspector · Reconcile payments');
  harness.assertAbsent(PLAYBOOKS[0]!.answers);
  harness.press('f7');
  harness.press('escape');
  harness.assertContains('▎Reconcile payments');
  harness.assertContains('Esc Home');
});

test('when no browser opens, Reconcile names the Dashboard address to open', rich, async t => {
  const dashboardUrl = 'https://dashboard.straddle.com/payments';
  const cwd = makeTempDir(t);
  const { harness, ctrl } = await mountWorkbench({
    cwd, previewReconcile: payload => previewReconcileForWorkbench(payload, { HOME: cwd }), detectAgents: async () => [], platformScope: () => ({ integrationType: 'direct' }),
    executeReconcile: async () => ({ code: 0, lines: [], dashboardUrl }), openUrl: () => false,
  }, VIEWPORTS.standard);
  t.after(() => ctrl.dispose());
  for (const key of ['i', 'enter', 'l', 'down', 'enter']) harness.press(key);
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  harness.press('o');
  harness.assertContains(`Open ${dashboardUrl} in your browser`);
});

// ---------- 8. 80x24 Inspector modal vs >=96 inline, Production Switch-to-Sandbox Cancel default, Draft, Investigate, Agent save warning ----------

test('Inspector adapts across 80x24 modal and >=96 inline, Production gates default to Cancel, and Draft preserves dirty edits across refresh', rich, async t => {
  const cwd = makeTempDir(t);
  const readOnlyConfig = join(cwd, 'not-a-dir');
  writeFileSync(readOnlyConfig, 'block mkdir');
  let inspectCount = 0;
  const { harness, ctrl, runs } = await mountWorkbench({
    cwd,
    env: { HOME: readOnlyConfig, XDG_CONFIG_HOME: readOnlyConfig },
    detectAgents: async () => READY_AGENTS,
    inspectRepo: dir => {
      inspectCount += 1;
      return makeSnapshot(dir);
    },
  }, { columns: 80, rows: 24 });
  t.after(() => ctrl.dispose());
  // Wait for async detection, then dismiss auto-picker if it opened
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  if (harness.contains('╭ Coding agent')) harness.press('escape');

  // 80x24 F7 opens narrow Inspector modal; resize to 120x34 renders inline beside body
  harness.press('f7');
  harness.assertContains('╭ Inspector');
  assert.match(harness.text(), /Project +None/);
  assert.doesNotMatch(harness.line(0), /Ctrl\+P/);
  assert.doesNotMatch(harness.line(2), /F2 Project/);
  harness.resize(120, 34);
  assert.match(harness.line(0), /Ctrl\+P/);
  harness.assertContains('1 Build');
  harness.assertContains('Project: None');
  harness.press('f7'); // Close inline inspector

  // F10 Production switch + Cancel-default Switch to Sandbox?
  harness.press('f10');
  harness.press('down');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'production');
  harness.assertContains('PRODUCTION · read-only');

  harness.press('k');
  harness.assertContains('requires Sandbox');
  harness.assertAbsent('Paste or type a Sandbox key');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'production');
  harness.assertAbsent('Paste or type a Sandbox key');

  harness.press('2'); // Quickstart requires Sandbox
  harness.assertContains('requires Sandbox');
  harness.press('enter'); // Index 0 = Cancel!
  assert.equal(ctrl.getEnvironment(), 'production');
  assert.equal(runs.length, 0);

  harness.press('2');
  harness.press('down'); // Switch to Sandbox and continue
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'sandbox');
  harness.assertContains('L Start');
  assert.equal(ctrl.getActiveTab(), 'Workspace');
  harness.press('escape');

  // Workspace -> Draft: node stepping, dirty edit, refreshAfterRun preserves dirty edit, Esc Revert restores baseline
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  assert.equal(ctrl.getActiveTab(), 'Workspace');
  harness.press('f7'); // Inline Inspector at 120x34
  harness.press('right');
  harness.assertContains('SELECTED NODE · Paykey');
  assert.match(harness.text(), unedited('1 Products +Charges'));
  harness.press('1'); // Edit Products
  harness.assertContains('Esc Revert');
  harness.assertContains('CHANGED');
  harness.assertContains('Products: Charges → Payouts only');
  ctrl.refreshAfterRun();
  assert.equal(inspectCount, 2);
  harness.redraw();
  harness.assertContains('Esc Revert', 'refreshAfterRun for same root must preserve unsaved dirty edits');
  assert.match(harness.text(), /1 Products\s+Payouts only\s+Edited/);
  harness.press('escape'); // Revert dirty draft
  harness.assertContains('Reverted draft edits to baseline');
  assert.match(harness.text(), unedited('1 Products +Charges'));
  harness.assertAbsent('Products: Charges → Payouts only');
  harness.press('f7'); // Close inspector

  // Agent Picker save failure preserves warning toast (not overwritten by success toast)
  harness.press('f5');
  harness.assertContains('╭ Coding agent');
  harness.press('enter'); // Tries to write under file readOnlyConfig -> saveAgentPreference throws
  harness.assertAbsent('Using Claude Code');
  harness.assertAbsent('╭ Coding agent');
});

// ---------- 9. One surface, whole hints, and the next step in Setup ----------

test('every tab and dialog covers the terminal background, and the footer never cuts a hint', rich, async t => {
  const { harness } = await mountWorkbench({ cwd: makeTempDir(t), inspectRepo: dir => makeSnapshot(dir) }, VIEWPORTS.standard);
  const check = (place: string) => harness.resizeSweep(
    [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium],
    ({ columns, rows }) => {
      const at = `${place} at ${columns}×${rows}\n${harness.text()}`;
      for (let y = 0; y < rows; y++) assert.ok(harness.rowCells(y).every(({ bg }) => bg !== 'default'), `row ${y}, ${at}`);
      assert.doesNotMatch(harness.line(rows - 1), /…/, at);
    },
  );
  for (const tab of ['Home', 'Workspace', 'Investigate', 'Setup']) {
    check(tab);
    if (tab === 'Investigate') {
      harness.press('f7');
      check('a playbook in the Inspector');
      harness.press('f7');
      for (const key of ['down', 'enter']) harness.press(key);
      check('a playbook guide');
    }
    harness.press(']');
  }
  for (const key of ['ctrl+p', 'f1', 'f2', 'f4', 'f5', 'f10']) {
    harness.press(key);
    check(key);
    harness.resize(120, 34);
    assert.equal(harness.line(33).trim(), 'Esc Close', `${key} is the only thing the keys reach`);
    assert.doesNotMatch(harness.line(0), /Ctrl\+P/);
    assert.doesNotMatch(harness.line(2), /F2 Project/);
    harness.press('escape');
    assert.notEqual(harness.line(33).trim(), 'Esc Close');
    assert.match(harness.line(0), /Ctrl\+P/);
    assert.match(harness.line(2), /F2 Project.*SANDBOX/);
  }
});

test('Setup shows what is ready, and the key for what is not', rich, async t => {
  let key: 'not-set' | 'connected' = 'not-set';
  const mount = async (environment: WorkbenchHostOptions['environment'] = 'sandbox', found: readonly AgentReadiness[] = READY_AGENTS) => {
    const cwd = makeTempDir(t);
    const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
    saveAgentPreference(env, 'claude');
    const agents = Promise.withResolvers<readonly AgentReadiness[]>();
    const { harness, ctrl } = await mountWorkbench({
      cwd, env, environment, detectAgents: () => agents.promise, inspectRepo: dir => makeSnapshot(dir), checkSandboxKeyStatus: async () => key,
    }, VIEWPORTS.standard);
    t.after(() => ctrl.dispose());
    ctrl.setActiveTab('Setup');
    harness.redraw();
    harness.assertContains('… Agent');
    agents.resolve(found);
    await new Promise(resolve => setImmediate(resolve));
    harness.redraw();
    return { harness, cwd };
  };
  const signedOut = await mount('sandbox', READY_AGENTS.map(agent => ({ ...agent, ready: false })));
  signedOut.harness.assertContains('○ F5 Agent   ○ F2 Project   ○ K Sandbox key');

  key = 'connected';
  const ready = await mount();
  ready.harness.assertContains('✓ Claude Code   ○ F2 Project   ✓ K Sandbox key');
  ready.harness.press('f2');
  ready.harness.press('enter');
  ready.harness.assertContains(`✓ Claude Code   ✓ ${basename(ready.cwd)}   ✓ K Sandbox key`);
  ready.harness.press('escape');
  ready.harness.press('1');
  ready.harness.assertContains('straddle-wizard integration');
  ready.harness.assertContains('Launch');

  const { harness: production } = await mount('production');
  production.press('f2');
  production.press('enter');
  production.press('escape');
  production.press('1');
  production.assertContains('requires Sandbox');
  production.assertContains('▎Cancel');
});

test('Files names the pane that returns when Diff closes, including after a resize', rich, async t => {
  const cwd = makeTempDir(t);
  writeFiles(cwd, { 'src/payments.ts': 'export const payment = 1;' });
  const { harness, ctrl } = await mountWorkbench({
    cwd, detectAgents: async () => [READY_AGENTS[0]!], inspectRepo: dir => makeSnapshot(dir),
  }, VIEWPORTS.compact);
  t.after(() => ctrl.dispose());
  for (const key of ['f2', 'enter', ']', 's', 'd']) harness.press(key);
  assert.match(harness.line(17), /D Close diff.*Esc Files/);
  harness.press('escape');
  harness.assertContains('package.json');
  harness.assertAbsent('export const payment');
  harness.press('enter');
  harness.press('d');
  harness.assertContains('Esc Code');
  harness.press('d');
  harness.assertContains('export const payment');
  harness.press('d');
  harness.resize(120, 34);
  harness.assertContains('Esc Code');
  harness.resize(60, 18);
  harness.assertContains('Esc Files');
  harness.press('escape');
  harness.assertContains('package.json');
});

test('arrow keys reach the file tree on arrival, and a bar marks the highlighted file without color', rich, async t => {
  const cwd = makeTempDir(t);
  const env = { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
  saveAgentPreference(env, 'claude');
  const { harness, ctrl } = await mountWorkbench({ cwd, env, inspectRepo: dir => makeSnapshot(dir) }, { ...VIEWPORTS.standard, mono: true });
  for (const key of ['f2', 'enter']) harness.press(key);
  ctrl.setActiveTab('Workspace');
  harness.redraw();
  harness.press('s');
  assert.match(harness.text(), /▎ +payments\.ts/);
  harness.press('down');
  assert.match(harness.text(), /▎ +package\.json/);
  assert.doesNotMatch(harness.text(), /▎ +payments\.ts/);
});
