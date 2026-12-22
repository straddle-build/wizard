import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildAgentContext } from '../src/agent-context.ts';
import type { AgentReadiness } from '../src/agent-choice.ts';
import { wizardCommandTokens } from '../src/command.ts';
import {
  agentCapabilitiesHint, AUDIT_FLOWS, buildHomeCommandArgs, mcpMethodForClient, resolveDirectoryPath,
} from '../src/home.ts';
import { INTEGRATION_PLAN, REVIEW_SKILL } from '../src/programs.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { REVIEW_REPORT } from '../src/review.ts';
import type { WorkbenchHostOptions, WorkbenchRepoSnapshot } from '../src/workbench/types.ts';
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
    usage: { files: ['src/payments.ts'], capabilities: ['charges', 'paykeys'], notifications: ['webhook'], accounts: [] },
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

async function mountWorkbench(
  opts: Partial<WorkbenchHostOptions> & { cwd: string },
  cfg: { columns?: number; rows?: number; mono?: boolean } = {},
) {
  const { createShellOptions } = await import('../src/tui-shell.ts');
  const { createWorkbenchController } = await import('../src/workbench/shell.ts');
  const runs: { args: string[]; project?: string }[] = [];
  let exited = false;
  const hostOpts: WorkbenchHostOptions = {
    cwd: opts.cwd,
    env: opts.env ?? { HOME: opts.cwd, XDG_CONFIG_HOME: join(opts.cwd, '.config') },
    environment: opts.environment ?? 'sandbox',
    ask: opts.ask ?? (async () => ({ text: 'Default answer.', answered: true })),
    run: opts.run ?? (async () => { }),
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
    onExit: () => { exited = true; },
  });
  const shellOpts = createShellOptions({
    mono: cfg.mono,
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
    mono: cfg.mono,
    view: shellOpts.view,
    keys: shellOpts.keys,
  });
  return { harness, ctrl, runs, exited: () => exited };
}

// ---------- 1. Pure Node-22-safe Home router tests ----------

test('shared Home helpers map all 9 MCP clients, preserve untrimmed cwd, avoid false Signed-in hints, and build canonical argv', () => {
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

  const notReadyHint = agentCapabilitiesHint('cursor', false, 'Not installed');
  assert.doesNotMatch(notReadyHint, /Signed in/i);
  assert.match(notReadyHint, /Not installed/);

  const reviewFlow = AUDIT_FLOWS.find(f => f.id === 'review');
  assert.ok(reviewFlow);
  assert.equal(reviewFlow.skillName, REVIEW_SKILL);
  assert.equal(reviewFlow.reportFile, REVIEW_REPORT);
  assert.match(reviewFlow.hint, new RegExp(REVIEW_SKILL));
  assert.match(reviewFlow.hint, new RegExp(REVIEW_REPORT.replace('.', '\\.')));
  assert.doesNotMatch(reviewFlow.hint, /straddle-review\b|no edits/i);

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

  const card1 = harness.find('1 BUILD INTEGRATION');
  const card2 = harness.find('2 QUICKSTART');
  assert.ok(card1 && card2, 'Expected both Command Stage cards at 120x34');
  assert.ok(card2.x - card1.x >= 58, `Expected asymmetric 58/42 card1 span >= 58 cols, got ${card2.x - card1.x}`);

  for (const size of [VIEWPORTS.tiny, VIEWPORTS.compact] as const) {
    harness.resize(size.columns, size.rows);
    harness.assertDimensions(size.columns, size.rows);
    const screenText = harness.text();
    assert.match(screenText, /1 Build/i, `Missing 1 Build at ${size.columns}x${size.rows}`);
    assert.match(screenText, /2 Quickstart/i, `Missing 2 Quickstart at ${size.columns}x${size.rows}`);
    for (const pattern of [/M\s+Migrate/, /A\s+Add a feature/, /C\s+Audit & review/, /I\s+Investigate/, /O\s+Test outcomes/, /U\s+Setup & MCP/]) {
      assert.match(screenText, pattern, `Missing ${pattern} at ${size.columns}x${size.rows}`);
    }
  }

  const monoRig = await mountWorkbench({
    cwd,
    env: { HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), NO_COLOR: '1' },
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
  }, { columns: 80, rows: 24, mono: true });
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
    inspectRepo: dir => makeSnapshot(dir, {
      planLog: {
        rows: [{ number: '1', topic: 'Products', answer: 'open', source: 'open', why: 'TBD', kind: 'open', key: 'products', adoptionPending: false }],
        settled: {},
        byKey: {},
        adoptionPending: [],
      },
    }),
  });
  t.after(() => rig2.ctrl.dispose());
  rig2.harness.press('f2');
  rig2.harness.press('enter');
  rig2.harness.assertContains('Open plan decisions');
  rig2.harness.press('r');
  assert.equal(rig2.ctrl.getActiveTab(), 'Workspace');
  rig2.harness.assertContains('What-if draft preview');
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
  harness.assertContains('Inspect this project?');
  assert.deepEqual(inspectedDirs, []);

  // Choose another directory…
  harness.press('down');
  harness.press('enter');
  harness.assertContains('Choose project directory');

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
  harness.assertContains('Inspect this project?');
  harness.assertContains(altProject);
  assert.deepEqual(inspectedDirs, [], 'Choosing another directory must still require explicit Inspect confirmation');

  harness.press('enter'); // Confirm Inspect -> chains straight into Launch approval
  assert.deepEqual(inspectedDirs, [altProject]);
  harness.assertContains('Full integration');
  harness.assertContains(altProject);

  // Default index 0 is Cancel; move down to Launch
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs, [{ args: ['integration'], project: altProject }]);
});

// ---------- 5. Keys (? and F1), Ask (F4) private blocking + wipe on Esc + streaming abort preserving safe draft ----------

test('both ? and F1 open Keys, F4 blocks private input and wipes it on Esc while preserving safe interrupted drafts', rich, async t => {
  const cwd = makeTempDir(t);
  let askCalls = 0;
  let aborted = false;
  const { harness, ctrl } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    ask: (_q, _client, signal) => {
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
  harness.type('How do payment holds work?');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  assert.equal(askCalls, 1);
  harness.assertContains('Checking sources');
  harness.press('escape');
  assert.equal(aborted, true, 'Esc during Ask streaming must abort the AbortController');

  harness.press('f4');
  harness.assertContains('How do payment holds work?');
});

// ---------- 6. Setup 9-client table, lazy key check, failed save keeps keyConnected=false, K fixed-mask ----------

test('Setup renders exact 9-client MCP methods, checks Sandbox key lazily, enforces fixed 8-bullet mask, and marks connected only after successful save', rich, async t => {
  const cwd = makeTempDir(t);
  let keyChecks = 0;
  let saveShouldSucceed = false;
  let savedKeyReceived = '';
  const { harness, ctrl } = await mountWorkbench({
    cwd,
    detectAgents: async () => [{ name: 'claude', label: 'Claude Code', ready: true, reason: null }],
    checkSandboxKeyStatus: async () => { keyChecks += 1; return 'not-set'; },
    verifySandboxKey: async () => ({ ok: true, access: 'Direct' }),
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
  harness.assertContains('Sandbox key: Not set');

  // Verify exact row-to-method pairing for all 9 clients on rendered screen lines
  const lines = harness.screen().slice(4);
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
    assert.match(matching, new RegExp(`\\b${method}\\b`), `Expected ${label} row to pair with MCP method ${method}, got: ${matching}`);
  }

  // Open K Sandbox key dialog: fixed 8-bullet mask with zero length/plaintext leak
  const longSecret = 'sk_test_super_secret_value_1234567890';
  harness.press('k');
  harness.assertContains('Sandbox API key');
  harness.paste(`${longSecret}\n`);
  harness.assertContains('••••••••');
  harness.assertAbsent('•••••••••');
  harness.assertAbsent('sk_test_super');

  // Submit -> Cancel-default Verify -> choose Verify -> verify-only must NOT flip connected
  harness.press('enter');
  harness.assertContains('Verify Sandbox access');
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setTimeout(resolve, 15));
  harness.redraw();
  harness.assertContains('Sandbox verified · Direct');
  assert.equal(ctrl.getSandboxKeyStatus(), 'not-set', 'Verify-only must not mark keyConnected');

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
  harness.assertContains('Sandbox key: Connected');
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
  harness.assertContains('Review payment changes (--base)');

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
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs.at(-1), { args: ['review', '--base', 'main'], project: cwd });

  // Palette mcp.add prompts --client and dispatches exact argv
  harness.press('ctrl+p');
  harness.assertContains('Command Palette');
  harness.type('mcp.add');
  harness.press('enter');
  harness.assertContains('Choose a client for Register MCP servers');
  harness.press('down'); // codex
  harness.press('enter');
  harness.assertContains('mcp add --client codex');
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(runs.at(-1), { args: ['mcp', 'add', '--client', 'codex'], project: undefined });

  // Palette playbook routes straight to Investigate -> Playbooks without launching
  const runsBefore = runs.length;
  harness.press('ctrl+p');
  harness.type('Reconcile payments');
  harness.press('enter');
  assert.equal(ctrl.getActiveTab(), 'Investigate');
  harness.assertContains('Playbooks (7)');
  harness.assertContains('Reconcile payments');
  assert.equal(runs.length, runsBefore);
});

// ---------- 8. 80x24 Inspector modal vs >=96 inline, Production Switch-to-Sandbox Cancel default, Draft, Investigate, Agent save warning ----------

test('Inspector adapts across 80x24 modal and >=96 inline, Production gates default to Cancel, Draft preserves dirty edits across refresh, and Live Lookup avoids double approval or fake data', rich, async t => {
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
  if (harness.contains('Choose your coding agent')) harness.press('escape');

  // 80x24 F7 opens narrow Inspector modal; resize to 120x34 renders inline beside body
  harness.press('f7');
  harness.assertContains('Overview');
  harness.assertContains('No project inspected yet');
  harness.resize(120, 34);
  harness.assertContains('1 BUILD INTEGRATION');
  harness.assertContains('No project inspected yet');
  harness.press('f7'); // Close inline inspector

  // F10 Production switch + Cancel-default Switch to Sandbox?
  harness.press('f10');
  harness.press('down');
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'production');
  harness.assertContains('PRODUCTION · read-only');

  harness.press('2'); // Quickstart requires Sandbox
  harness.assertContains('requires Sandbox');
  harness.press('enter'); // Index 0 = Cancel!
  assert.equal(ctrl.getEnvironment(), 'production');
  assert.equal(runs.length, 0);

  harness.press('2');
  harness.press('down'); // Switch to Sandbox and continue
  harness.press('enter');
  assert.equal(ctrl.getEnvironment(), 'sandbox');
  harness.assertContains('Try a Quickstart example');
  harness.press('escape');

  // Workspace -> Draft: node stepping, dirty edit, refreshAfterRun preserves dirty edit, Esc Revert restores baseline
  harness.press('f2');
  harness.press('enter');
  harness.press('d');
  assert.equal(ctrl.getActiveTab(), 'Workspace');
  harness.press('f7'); // Inline Inspector at 120x34
  harness.press('right');
  harness.assertContains('SELECTED NODE');
  harness.press('1'); // Edit Products
  harness.assertContains('Esc Revert');
  harness.assertContains('CHANGED');
  ctrl.refreshAfterRun();
  assert.equal(inspectCount, 2);
  harness.redraw();
  harness.assertContains('Esc Revert', 'refreshAfterRun for same root must preserve unsaved dirty edits');
  harness.press('escape'); // Revert dirty draft
  harness.assertContains('Reverted draft edits to baseline');
  harness.press('f7'); // Close inspector

  // Investigate -> Live Lookup: zero fake ****4821/Direct account data and zero double approval
  harness.press(']'); // Investigate
  assert.equal(ctrl.getActiveTab(), 'Investigate');
  harness.press('s'); // Live Lookup
  harness.assertContains('Guided live payment lookup');
  harness.assertAbsent('****4821');
  harness.press('l');
  assert.deepEqual(runs.at(-1), { args: ['investigate'], project: undefined });

  // Agent Picker save failure preserves warning toast (not overwritten by success toast)
  harness.press('f5');
  harness.assertContains('Choose your coding agent');
  harness.press('enter'); // Tries to write under file readOnlyConfig -> saveAgentPreference throws
  harness.assertAbsent('Using Claude Code');
  harness.assertAbsent('Choose your coding agent');
});
