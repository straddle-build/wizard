import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { text, type Frame, type Key, type KeyHelpEntry, type Rect } from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../src/add.ts';
import { MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, type ClientName } from '../src/clients.ts';
import { DASHBOARD_API_KEYS_URL } from '../src/dashboard.ts';
import type { RepoFacts } from '../src/discovery.ts';
import { HOME_PRIVATE_WARNING, mcpMethodForClient } from '../src/home.ts';
import { PLAYBOOKS } from '../src/playbooks.ts';
import { PRODUCTION_WARNING_COPY, type WizardEnvironment } from '../src/programs.ts';
import { newReceipt } from '../src/receipt.ts';
import { DOT_MATRIX_PRODUCTS, PALETTE } from '../src/tui-theme.ts';
import type {
  WorkbenchRepoSnapshot, WorkbenchRunOptions, WorkspaceSubTab, WorkspaceTabController, WorkspaceTabHost,
} from '../src/workbench-contract.ts';
import { createWorkbenchController, type WorkbenchControllerHooks, type WorkbenchPendingRun } from '../src/workbench-tui.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS } from './tui-frame.ts';

const rich = tuiTestOptions(5000);
const SKILLS_BUNDLE = process.env.STRADDLE_SKILLS_SOURCE ?? '/home/exedev/crew-vm/evidence/wizard-build1423-tui-spec/ci-skills';

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-wb-home-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeFacts(root: string): RepoFacts {
  return {
    root,
    language: { value: 'TypeScript', source: 'detected' },
    framework: { value: 'Express', source: 'detected' },
    straddleSdk: { package: '@straddlecom/straddle', version: '0.14.0', manifest: 'package.json' },
    straddleUsage: { files: ['src/charges.ts'], capabilities: ['charges'], notifications: ['webhook'] },
    providers: ['Stripe'],
    excluded: ['.env'],
    monorepoApps: [],
  };
}

function makeSnapshot(root: string, opts: {
  hasReceipt?: boolean;
  invalidReceipt?: boolean;
  openDecision?: boolean;
  program?: 'integration' | 'go-live';
} = {}): WorkbenchRepoSnapshot {
  const facts = makeFakeFacts(root);
  const receipt = opts.invalidReceipt
    ? { kind: 'invalid' as const, path: join(root, '.straddle-wizard', 'receipt.json'), error: 'bad json' }
    : opts.hasReceipt
      ? {
        kind: 'found' as const,
        path: join(root, '.straddle-wizard', 'receipt.json'),
        receipt: {
          ...newReceipt({ repo: root, program: opts.program ?? 'integration', pid: process.pid }),
          state: 'in_progress' as const,
        },
      }
      : { kind: 'none' as const };
  const planLog = opts.openDecision
    ? {
      rows: [{ kind: 'open' as const, number: 'Q8', topic: 'Webhook endpoint path', answer: '' }],
      openCount: 1,
    }
    : undefined;
  return {
    root,
    name: 'demo-app',
    stack: 'TypeScript · Express',
    facts,
    receipt,
    planLog: planLog as WorkbenchRepoSnapshot['planLog'],
    hasResumeWork: Boolean(opts.hasReceipt || opts.invalidReceipt || opts.openDecision),
    files: ['package.json', 'src/charges.ts'],
    exclude: [],
  };
}

function makeStubWorkspaceTab(state: {
  subTab?: WorkspaceSubTab;
  diffMode?: boolean;
  dirty?: boolean;
} = {}): WorkspaceTabController & { synced: Array<WorkbenchRepoSnapshot | null> } {
  let subTab: WorkspaceSubTab = state.subTab ?? 'draft';
  let diffMode = Boolean(state.diffMode);
  let dirty = Boolean(state.dirty);
  const synced: Array<WorkbenchRepoSnapshot | null> = [];
  return {
    synced,
    getSubTab: () => subTab,
    setSubTab: sub => { subTab = sub; },
    isDraftDirty: () => dirty,
    revertDraft: () => {
      if (!dirty) return false;
      dirty = false;
      return true;
    },
    isDiffMode: () => diffMode,
    syncInspectedRepo: snapshot => { synced.push(snapshot); },
    getDefaultFocusId: inspected => (inspected ? 'ws-stub-body' : 'ws-stub-empty'),
    getFooterEntries: (): readonly KeyHelpEntry[] => [{ keys: ['enter'], description: 'Edit' }],
    getFooterRightHint: () => (dirty ? { text: 'Esc Revert', tone: 'warning' } : { text: 'Esc Home' }),
    handleKey(key: Key, _frame: Frame, host: WorkspaceTabHost) {
      if (key.event === 'press' && key.name === 'char' && key.text === 'x') {
        diffMode = !diffMode;
        host.setDiffModeActive(diffMode);
        return true;
      }
      return false;
    },
    renderBody(frame: Frame, rect: Rect) {
      text(frame, rect.x + 1, rect.y + 1, `Workspace:${subTab}${diffMode ? ':diff' : ''}`, undefined, rect);
    },
    renderInspector(frame: Frame, rect: Rect) {
      text(frame, rect.x, rect.y, `WS-Inspector:${subTab}`, undefined, rect);
    },
    getInspectorTitle: () => `WS ${subTab.toUpperCase()}`,
  };
}

async function mountWorkbench(opts: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  environment?: WizardEnvironment;
  bundlePath?: string;
  columns?: number;
  rows?: number;
  mono?: boolean;
  workspaceTab?: WorkspaceTabController;
  inspectRepo?: WorkbenchRunOptions['inspectRepo'];
  ask?: WorkbenchRunOptions['ask'];
  run?: WorkbenchRunOptions['run'];
  openUrl?: WorkbenchRunOptions['openUrl'];
  hooks?: WorkbenchControllerHooks;
}) {
  const inspectedCalls: string[] = [];
  const runCalls: WorkbenchPendingRun[] = [];
  const openedUrls: string[] = [];
  let exitCount = 0;

  const workspaceTab = opts.workspaceTab ?? makeStubWorkspaceTab();
  const controller = createWorkbenchController({
    cwd: opts.cwd,
    env: {
      HOME: opts.cwd,
      XDG_CONFIG_HOME: join(opts.cwd, '.config'),
      ...(opts.mono ? { NO_COLOR: '1' } : {}),
      ...opts.env,
    },
    environment: opts.environment,
    bundlePath: opts.bundlePath ?? SKILLS_BUNDLE,
    workspaceTab,
    inspectRepo: opts.inspectRepo ?? (repo => {
      inspectedCalls.push(repo);
      return makeSnapshot(repo);
    }),
    ask: opts.ask ?? (async () => ({ text: 'Public docs answer.', answered: true })),
    run: opts.run ?? (async (args, project) => { runCalls.push({ args, project }); }),
    openUrl: opts.openUrl ?? (url => { openedUrls.push(url); return true; }),
  }, {
    startDetection: false,
    onExit: () => { exitCount += 1; },
    onRequestRun: req => { runCalls.push(req); },
    ...opts.hooks,
  });

  const shell = controller.shellOptions();
  const harness = await createFrameHarness({
    view: shell.view,
    keys: shell.keys,
    theme: shell.theme,
    columns: opts.columns ?? VIEWPORTS.medium.columns,
    rows: opts.rows ?? VIEWPORTS.medium.rows,
    mono: Boolean(opts.mono),
  });

  return {
    controller,
    harness,
    workspaceTab,
    inspectedCalls,
    runCalls,
    openedUrls,
    getExitCount: () => exitCount,
  };
}

// ---------- 1. Day-0 Uninspected Home, Zero-Scan Invariant, 58/42 Stage, Resize Sweep ----------

test('Day-0 Home runs 0 inspectRepo calls, hides R Resume, renders 58/42 Command Stage and 6 operational rows across viewports', rich, async t => {
  const cwd = makeTempDir(t);
  const { controller, harness, inspectedCalls, workspaceTab } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
  });
  t.after(() => controller.dispose());

  assert.equal(inspectedCalls.length, 0, 'Day-0 Home must not call inspectRepo');
  harness.assertContains('F2 Select folder (not inspected)');
  harness.assertContains('SANDBOX');
  harness.assertContains('1  BUILD INTEGRATION');
  harness.assertContains('2  QUICKSTART');
  harness.assertAbsent('Resume');

  // Verify asymmetric 58/42 split: Card 1 right edge sits past the horizontal midpoint of the cards.
  const buildTitle = harness.find('1  BUILD INTEGRATION');
  const qsTitle = harness.find('2  QUICKSTART');
  assert.ok(buildTitle && qsTitle, 'Both Command Stage cards must render side by side at 120x34');
  assert.equal(buildTitle.y, qsTitle.y);
  const card1Span = qsTitle.x - buildTitle.x;
  assert.ok(card1Span > 52, `Expected Card 1 to own ~58% width (> 52 cols before Card 2), got ${card1Span}`);

  // All 6 zero-slash operational rows visible.
  for (const label of [
    'Migrate to Straddle',
    'Add a feature',
    'Audit & review',
    'Investigate',
    'Test outcomes',
    'Setup & MCP',
  ]) {
    harness.assertContains(label);
  }

  // Pressing 2 enters Quickstart with zero repo inspection.
  harness.press('2');
  assert.equal(controller.getActiveTab(), 'Workspace');
  assert.equal(workspaceTab.getSubTab(), 'quickstart');
  assert.equal(inspectedCalls.length, 0, 'Quickstart must never inspect cwd');

  // Return to Home via Esc; pressing 1 opens Cancel-default Inspect consent without scanning yet.
  harness.press('escape');
  assert.equal(controller.getActiveTab(), 'Home');
  harness.press('1');
  assert.equal(controller.getModalKind(), 'inspect-confirm');
  assert.equal(inspectedCalls.length, 0);
  // Enter hits Cancel (index 0) — still 0 inspectRepo calls.
  harness.press('enter');
  assert.equal(controller.isModalOpen(), false);
  assert.equal(inspectedCalls.length, 0);

  // Reopen with D (Draft hotkey), move Down to Inspect, Enter scans once and opens Workspace -> Draft.
  harness.press('d');
  assert.equal(controller.getModalKind(), 'inspect-confirm');
  harness.press('down');
  harness.press('enter');
  assert.equal(inspectedCalls.length, 1);
  assert.equal(controller.getActiveTab(), 'Workspace');
  assert.equal(workspaceTab.getSubTab(), 'draft');

  // Return Home and sweep across all target viewports (40x12 through 160x46).
  harness.press('escape');
  harness.resizeSweep([
    VIEWPORTS.tiny,
    VIEWPORTS.compact,
    VIEWPORTS.standard,
    VIEWPORTS.inspector,
    VIEWPORTS.medium,
    VIEWPORTS.wide,
  ], (_size, h) => {
    h.assertContains('Home');
    h.assertContains('Setup');
  });
});

// ---------- 2. Conditional R Resume ----------

test('R Resume appears only after inspecting a repo with saved work and disappears on project clear', rich, async t => {
  const cwd = makeTempDir(t);
  let nextHasReceipt = false;
  const { controller, harness, workspaceTab } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.standard.columns,
    rows: VIEWPORTS.standard.rows,
    inspectRepo: repo => makeSnapshot(repo, { hasReceipt: nextHasReceipt }),
  });
  t.after(() => controller.dispose());

  // Day-0: no Resume.
  harness.assertAbsent('Resume');

  // Inspect repo WITHOUT saved receipt or open decision -> Resume still absent.
  controller.inspectDirectory(cwd);
  harness.redraw();
  harness.assertAbsent('Resume');

  // Inspect repo WITH saved receipt -> Resume appears at Row 1 and R opens Workspace -> Draft.
  nextHasReceipt = true;
  controller.inspectDirectory(cwd);
  harness.redraw();
  harness.assertContains('Resume');
  harness.press('r');
  assert.equal(controller.getActiveTab(), 'Workspace');
  assert.equal(workspaceTab.getSubTab(), 'draft');

  // Clear project via F2 -> Clear selected project removes Resume again.
  harness.press('escape');
  harness.press('f2');
  assert.equal(controller.getModalKind(), 'project-picker');
  harness.press('down');
  harness.press('down');
  harness.press('down');
  harness.press('enter');
  assert.equal(controller.getInspectedRepo(), null);
  harness.assertAbsent('Resume');
});

// ---------- 3. Noir Obsidian Wizard Hero Art + DotMatrix Strip + NO_COLOR Parity ----------

test('Noir Obsidian Wizard hero art renders 6-product DotMatrix strip without Spark Green and degrades cleanly under NO_COLOR=1', rich, async t => {
  const cwd = makeTempDir(t);
  const colorRun = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
    mono: false,
  });
  t.after(() => colorRun.controller.dispose());

  colorRun.harness.assertContains('W I Z A R D');
  const wizardSubPos = colorRun.harness.find('W I Z A R D');
  assert.ok(wizardSubPos, 'Expected W I Z A R D sub-row under wordmark');

  // Verify exact 6-product DotMatrix strip colors in exact order on the W I Z A R D row.
  const dotRowCells = colorRun.harness.rowCells(wizardSubPos.y).filter(c => c.text === '●');
  assert.equal(dotRowCells.length, DOT_MATRIX_PRODUCTS.length);
  DOT_MATRIX_PRODUCTS.forEach((product, idx) => {
    assert.equal(dotRowCells[idx]?.fg, product.color, `Dot ${idx} (${product.slug}) color mismatch`);
  });

  // Verify Noir Wizard hatband (#a191f1) and eyes (#799cff) exist and Spark Green (#0ded62) never appears.
  let foundViolet = false;
  let foundEyes = false;
  for (let y = 0; y < VIEWPORTS.medium.rows; y++) {
    for (let x = 0; x < VIEWPORTS.medium.columns; x++) {
      const c = colorRun.harness.cell(x, y);
      assert.notEqual(String(c.fg).toLowerCase(), '#0ded62', 'Spark Green fg is banned');
      assert.notEqual(String(c.bg).toLowerCase(), '#0ded62', 'Spark Green bg is banned');
      if (c.fg === PALETTE.wizard || c.bg === PALETTE.wizard) foundViolet = true;
      if (c.fg === PALETTE.aiWizard || c.bg === PALETTE.aiWizard) foundEyes = true;
    }
  }
  assert.ok(foundViolet, 'Expected #a191f1 violet hatband/staff in Noir Obsidian Wizard hero');
  assert.ok(foundEyes, 'Expected #799cff eye glint in Noir Obsidian Wizard hero');

  // NO_COLOR=1 clean monochrome parity across Home, Investigate, Setup, and modals.
  const monoRun = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
    mono: true,
  });
  t.after(() => monoRun.controller.dispose());
  monoRun.harness.assertContains('W I Z A R D');
  monoRun.harness.assertMonoClean();
  monoRun.harness.press(']');
  monoRun.harness.press(']');
  monoRun.harness.assertMonoClean();
  monoRun.harness.press(']');
  monoRun.harness.assertMonoClean();
  monoRun.harness.press('f10');
  monoRun.harness.assertMonoClean();
});

// ---------- 4. 80x24 F7 Inspector Modal vs >= 96 Inline Pane & Diff Auto-Collapse ----------

test('F7 opens focus-trapped Inspector modal at 80x24, inline pane at >= 96 cols, and auto-collapses in Workspace Diff mode', rich, async t => {
  const cwd = makeTempDir(t);
  const wsTab = makeStubWorkspaceTab({ subTab: 'files', diffMode: false });
  const { controller, harness } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.standard.columns,
    rows: VIEWPORTS.standard.rows,
    workspaceTab: wsTab,
  });
  t.after(() => controller.dispose());

  // At 80x24 Home boot, Inspector is closed so Home is unobstructed.
  harness.assertContains('1  BUILD INTEGRATION');
  harness.assertAbsent('READINESS');

  // Press F7 at 80x24 -> narrow Inspector modal opens and traps background hotkeys.
  harness.press('f7');
  harness.assertContains('BOOTSTRAP');
  harness.assertContains('READINESS');
  harness.press('1');
  assert.equal(controller.getActiveTab(), 'Home', 'Narrow Inspector modal must trap background hotkeys');

  // Press F7 again -> closes narrow Inspector modal and restores Home.
  harness.press('f7');
  harness.assertContains('1  BUILD INTEGRATION');
  harness.assertAbsent('READINESS');

  // Widen to 96x30 and switch to Setup -> inline Inspector pane appears automatically alongside table.
  harness.resize(VIEWPORTS.inspector.columns, VIEWPORTS.inspector.rows);
  harness.press('u');
  assert.equal(controller.getActiveTab(), 'Setup');
  harness.assertContains('Claude Code');
  harness.assertContains('BOOTSTRAP');

  // In Workspace Diff mode at 140x40, Inspector auto-collapses so Split Diff gets full width.
  harness.resize(VIEWPORTS.splitDiff.columns, VIEWPORTS.splitDiff.rows);
  controller.setActiveTab('Workspace');
  harness.redraw();
  harness.assertContains('WS-Inspector:files');
  harness.press('x'); // stub toggles diffMode = true
  harness.assertAbsent('WS-Inspector:files', 'Inspector must auto-collapse while Workspace Diff mode is active');
});

// ---------- 5. Investigate (Playbooks, Live Lookup, Outcomes) & Setup 9-Client Table + Meter ----------

test('Setup renders all 9 MCP clients with accurate MCP methods and BOOTSTRAP readiness meter; Investigate covers Playbooks, Live Lookup, and Outcomes', rich, async t => {
  const cwd = makeTempDir(t);
  const { controller, harness, runCalls } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.wide.columns,
    rows: VIEWPORTS.wide.rows,
  });
  t.after(() => controller.dispose());

  // Switch to Setup via U hotkey.
  harness.press('u');
  assert.equal(controller.getActiveTab(), 'Setup');
  for (const id of MCP_CLIENT_NAMES) {
    harness.assertContains(MCP_CLIENT_LABEL[id], `Setup table missing client ${id}`);
  }
  // Verify accurate MCP method mapping directly and visibly on screen.
  assert.equal(mcpMethodForClient('claude'), 'stdio');
  assert.equal(mcpMethodForClient('codex'), 'stdio');
  assert.equal(mcpMethodForClient('opencode'), 'stdio');
  assert.equal(mcpMethodForClient('omp'), 'stdio');
  assert.equal(mcpMethodForClient('antigravity'), 'CLI');
  assert.equal(mcpMethodForClient('vscode'), 'JSON');
  assert.equal(mcpMethodForClient('copilot'), 'JSON');
  assert.equal(mcpMethodForClient('cursor'), 'manual');
  assert.equal(mcpMethodForClient('pi'), 'session');
  for (const method of ['stdio', 'CLI', 'JSON', 'manual', 'session']) {
    harness.assertContains(method);
  }
  harness.assertContains('BOOTSTRAP');
  harness.assertContains('READINESS');
  assert.ok(harness.text().includes('█') || harness.text().includes('░'), 'BOOTSTRAP readiness meter must render bar glyphs');

  // Switch to Investigate via '[' from Setup.
  harness.press('[');
  assert.equal(controller.getActiveTab(), 'Investigate');
  for (const pb of PLAYBOOKS) {
    harness.assertContains(pb.title);
  }
  harness.assertContains('Guide only');
  harness.assertContains('TIME BASIS');

  // S cycles to Live Lookup -> cycle filters and verify Cancel-default confirmation.
  harness.press('s');
  harness.assertContains('Recent payments');
  harness.press('t'); // charge
  harness.assertContains('--payment-type charge');
  harness.press('l'); // 25
  harness.assertContains('--page-size 25');
  harness.press('r');
  assert.equal(controller.getModalKind(), 'live-read');
  // Enter hits Cancel (index 0) -> 0 runCalls.
  harness.press('enter');
  assert.equal(runCalls.length, 0);
  // Reopen, move Down -> Confirm runs investigate command.
  harness.press('r');
  harness.press('down');
  harness.press('enter');
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0]?.args[0], 'investigate');
  assert.equal(runCalls[0]?.args[1], 'payments');

  // S cycles to Outcomes -> loads real outcome-catalog.md and guards W own-words with looksPrivate.
  harness.press('s');
  harness.assertContains('Outcomes (6)');
  harness.press('w');
  assert.equal(controller.getModalKind(), 'own-words');
  harness.type('fail chg_12345');
  harness.press('enter');
  harness.assertContains(HOME_PRIVATE_WARNING);
  assert.equal(controller.getModalKind(), 'own-words');
});

// ---------- 6. Sandbox vs Production Gate & Cancel-Default Switch to Sandbox Modal ----------

test('Production mode displays warning copy, blocks Sandbox-only flows with Cancel-default Switch to Sandbox modal, and never persists env', rich, async t => {
  const cwd = makeTempDir(t);
  const { controller, harness } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
  });
  t.after(() => controller.dispose());

  assert.equal(controller.getEnvironment(), 'sandbox');
  harness.press('f10');
  assert.equal(controller.getModalKind(), 'env-picker');
  harness.assertContains('Wizard does not sandbox it from');
  harness.assertContains('the CLI.');
  harness.press('down');
  harness.press('enter');
  assert.equal(controller.getEnvironment(), 'production');
  harness.assertContains('PRODUCTION · read-only');
  harness.assertContains('Sandbox only');
  assert.equal(existsSync(join(cwd, '.config', 'straddle-wizard', 'preferences.json')), false, 'Environment switch must be session-only');

  // Pressing K in Production opens Cancel-default Switch to Sandbox modal.
  harness.press('k');
  assert.equal(controller.getModalKind(), 'sandbox-switch');
  harness.press('enter'); // Cancel (default)
  assert.equal(controller.getEnvironment(), 'production');
  assert.equal(controller.isModalOpen(), false);

  // Pressing 2 (Quickstart) in Production -> Down + Enter switches to Sandbox and opens Quickstart.
  harness.press('2');
  assert.equal(controller.getModalKind(), 'sandbox-switch');
  harness.press('down');
  harness.press('enter');
  assert.equal(controller.getEnvironment(), 'sandbox');
  assert.equal(controller.getActiveTab(), 'Workspace');
});

// ---------- 7. K Fixed-Mask Secret Input & Opt-In Dashboard Link ----------

test('K Credentials masks secret input with fixed ••••••••, strips pasted whitespace, rejects empty input, defaults verify/save to Cancel, and keeps Dashboard link opt-in', rich, async t => {
  const cwd = makeTempDir(t);
  const verifiedKeys: string[] = [];
  let savedCount = 0;

  const { controller, harness, openedUrls } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
    hooks: {
      startDetection: false,
      verifySandboxKey: async key => {
        verifiedKeys.push(key);
        return { access: 'Direct' };
      },
      cliStoreFor: () => ({
        present: false,
        save: () => { savedCount += 1; return true; },
      }),
    },
  });
  t.after(() => controller.dispose());

  harness.press('k');
  assert.equal(controller.getModalKind(), 'api-key');
  assert.deepEqual(openedUrls, [], 'Dashboard API keys link must never auto-open');

  // Opt-in Dashboard link opens only when explicitly selected.
  harness.press('down');
  harness.press('enter');
  assert.deepEqual(openedUrls, [DASHBOARD_API_KEYS_URL]);

  // Select Paste Sandbox API key.
  harness.press('up');
  harness.press('enter');

  // Empty submit rejected cleanly.
  harness.press('enter');
  harness.assertContains('Paste or enter a Sandbox API key first');
  assert.equal(verifiedKeys.length, 0);

  // Type + bracketed paste secret with trailing newline -> ZERO chars or length leaked on screen or frame.agents.
  harness.type('sk_test_');
  harness.paste('SECRET_TOKEN_987654321\n');
  harness.assertAbsent('sk_test');
  harness.assertAbsent('SECRET_TOKEN');
  harness.assertAbsent('987654321');
  harness.assertContains('••••••••');
  assert.equal(harness.frame.agents.find(a => a.ref === 'secret-api-key'), undefined);

  // Ctrl+U clears the input -> empty submit rejected again.
  harness.press('ctrl+u');
  harness.press('enter');
  harness.assertContains('Paste or enter a Sandbox API key first');

  // Paste valid key, Enter moves to Cancel-default verification consent.
  harness.paste('sk_test_VALID_KEY_42\n');
  harness.press('enter');
  harness.assertContains('Cancel (default)');
  assert.equal(verifiedKeys.length, 0, 'Must not verify before explicit user confirmation');

  // Confirm verification -> receives stripped key without newline, lands on Cancel-default save consent.
  harness.press('down');
  harness.press('enter');
  await new Promise(resolve => setImmediate(resolve));
  harness.redraw();
  assert.deepEqual(verifiedKeys, ['sk_test_VALID_KEY_42']);
  harness.assertContains('Sandbox verified · Direct');
  harness.assertContains('Return without saving (default)');

  // Enter hits default Return without saving -> savedCount stays 0, key shown masked in context bar.
  harness.press('enter');
  assert.equal(savedCount, 0);
  harness.assertContains('K ••••••••');
});

// ---------- 8. Adversarial & Boundary Checks (Ask looksPrivate, Esc Abort, Invalid F2 Path, Ghostty, <40x12, Ctrl+C) ----------

test('F4 Ask blocks private inputs, Esc aborts streaming while preserving draft without exiting, and F2 rejects invalid/file paths without inspecting', rich, async t => {
  const cwd = makeTempDir(t);
  const notADir = join(cwd, 'plain-file.txt');
  writeFileSync(notADir, 'hello');

  let askCalls = 0;
  let capturedSignal: AbortSignal | undefined;

  const { controller, harness, inspectedCalls, getExitCount } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
    env: { CLAUDE_CODE_SESSION_ID: 'session-test' },
    ask: async (_question, _client, signal, onChunk) => {
      askCalls += 1;
      capturedSignal = signal;
      onChunk?.('Partial streamed chunk…');
      await new Promise<void>(resolve => {
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return null;
    },
  });
  t.after(() => controller.dispose());

  // 1. looksPrivate blocks API keys, payment IDs, and UUIDs without calling opts.ask.
  for (const secretInput of [
    'Why did sk_test_abc123 fail?',
    'Check chg_123456 status',
    'Inspect 0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e',
  ]) {
    harness.press('f4');
    assert.equal(controller.getModalKind(), 'ask');
    harness.type(secretInput);
    harness.press('enter');
    harness.assertContains(HOME_PRIVATE_WARNING);
    assert.equal(askCalls, 0, `opts.ask must never be called for private input: ${secretInput}`);
    harness.press('escape');
    // Clear draft by re-opening and selecting clean state? Wait: Esc preserved draft, so clear via backspace or fresh mount next.
    break;
  }

  // Verify remaining private patterns also blocked on clean Ask mount.
  for (const secretInput of ['Check chg_123456 status', 'Inspect 0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e']) {
    const sub = await mountWorkbench({
      cwd,
      env: { CLAUDE_CODE_SESSION_ID: 'session-test' },
      ask: async () => { askCalls += 1; return { text: 'should not happen', answered: true }; },
    });
    t.after(() => sub.controller.dispose());
    sub.harness.press('f4');
    sub.harness.type(secretInput);
    sub.harness.press('enter');
    sub.harness.assertContains(HOME_PRIVATE_WARNING);
    assert.equal(askCalls, 0);
  }

  // 2. Streaming Ask + Esc aborts AbortController, preserves draft, and does NOT exit Workbench.
  const streamRun = await mountWorkbench({
    cwd,
    env: { CLAUDE_CODE_SESSION_ID: 'session-test' },
    ask: async (_question, _client, signal, onChunk) => {
      askCalls += 1;
      capturedSignal = signal;
      onChunk?.('Streaming docs…');
      await new Promise<void>(resolve => {
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return null;
    },
  });
  t.after(() => streamRun.controller.dispose());
  streamRun.harness.press('f4');
  streamRun.harness.type('How do payment holds work?');
  streamRun.harness.press('enter');
  await new Promise(resolve => setImmediate(resolve));
  streamRun.harness.redraw();
  assert.equal(askCalls, 1);
  assert.equal(capturedSignal?.aborted, false);
  streamRun.harness.press('escape');
  assert.equal(capturedSignal?.aborted, true, 'Esc during streaming F4 Ask must abort the AbortController');
  assert.equal(streamRun.controller.getAskDraft(), 'How do payment holds work?');
  assert.equal(streamRun.getExitCount(), 0, 'Esc during streaming F4 Ask must NOT exit the Workbench');
  assert.equal(streamRun.controller.isModalOpen(), false);

  // 3. F2 Folder Picker rejects non-existent path and regular file without calling inspectRepo or crashing.
  harness.press('f2');
  assert.equal(controller.getModalKind(), 'project-picker');
  harness.press('down'); // Inspect current directory
  harness.press('down'); // Enter another directory path…
  harness.press('enter');
  const dialogText = (lines: readonly string[]) => {
    const topIdx = lines.findIndex(l => l.includes('╭') && l.includes('╮'));
    if (topIdx < 0) return '';
    const start = lines[topIdx]!.indexOf('╭') + 1;
    const end = lines[topIdx]!.indexOf('╮');
    const out: string[] = [];
    for (let i = topIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line[start - 1] === '╰') break;
      out.push(line.slice(start, end).trim());
    }
    return out.join(' ').replace(/\s+/g, ' ');
  };

  // Append non-existent path suffix to prefilled cwd.
  harness.type('/definitely-missing-folder');
  harness.press('enter');
  assert.ok(dialogText(harness.screen()).includes('is not an accessible directory.'), 'Expected unwrapped missing-dir error');
  assert.equal(inspectedCalls.length, 0);

  // Test regular file path on fresh mount so input starts with clean path.
  const fileCheck = await mountWorkbench({ cwd });
  t.after(() => fileCheck.controller.dispose());
  fileCheck.harness.press('f2');
  fileCheck.harness.press('down');
  fileCheck.harness.press('down');
  fileCheck.harness.press('enter');
  fileCheck.harness.type('/plain-file.txt');
  fileCheck.harness.press('enter');
  assert.ok(dialogText(fileCheck.harness.screen()).includes('is not an accessible directory.'), 'Expected unwrapped non-dir error');
  assert.equal(fileCheck.inspectedCalls.length, 0);

  // 4. Ctrl+P fuzzy command palette + A 7-capability picker + Ctrl+C clean exit inside modal.
  harness.press('escape');
  harness.press('escape');
  harness.press('ctrl+p');
  assert.equal(controller.getModalKind(), 'commands');
  harness.type('webhook');
  harness.assertContains('Dashboard webhooks');
  harness.press('escape');

  harness.press('a');
  assert.equal(controller.getModalKind(), 'add-menu');
  assert.equal(ADD_CAPABILITIES.length, 7);
  harness.assertContains(ADD_CAPABILITY_SPECS.charges.label);
  harness.press('ctrl+c');
  assert.equal(getExitCount(), 1, 'Ctrl+C inside a modal must exit cleanly');

  // 5. Shrink below 40x12 and restore preserves state/focus and blocks blind submission.
  harness.press('escape');
  harness.resize(30, 10);
  harness.assertContains('Resize to 40×12+');
  harness.press('m');
  assert.equal(controller.isModalOpen(), false, 'Hotkeys below 40x12 must not open modals');
  harness.resize(VIEWPORTS.standard.columns, VIEWPORTS.standard.rows);
  harness.assertContains('1  BUILD INTEGRATION');

  // 6. Ghostty held-Return must not double-submit across modal transition.
  const prevTerm = process.env.TERM;
  try {
    process.env.TERM = 'xterm-ghostty';
    const ghosttyRun = await mountWorkbench({ cwd });
    t.after(() => ghosttyRun.controller.dispose());
    ghosttyRun.harness.press('1');
    assert.equal(ghosttyRun.controller.getModalKind(), 'inspect-confirm');
    ghosttyRun.harness.press('enter'); // closes inspect-confirm (Cancel)
    assert.equal(ghosttyRun.controller.isModalOpen(), false);
    // Immediate held Return while focused on Home hero button must be suppressed.
    ghosttyRun.harness.press('enter');
    assert.equal(ghosttyRun.controller.isModalOpen(), false, 'Ghostty held Return must not double-submit after modal closes');
  } finally {
    if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm;
  }
});

test('Home keyboard navigation, M/C pickers, Cancel-default Launch approval, F1 Keys, P Privacy, and Esc exit work end to end', rich, async t => {
  const cwd = makeTempDir(t);
  const { controller, harness, runCalls, getExitCount } = await mountWorkbench({
    cwd,
    columns: VIEWPORTS.wide.columns,
    rows: VIEWPORTS.wide.rows,
    env: { CLAUDE_CODE_SESSION_ID: 'session-test' },
  });
  t.after(() => controller.dispose());

  // Inspect repo first so project-scoped Launch approvals can run cleanly.
  controller.inspectDirectory(cwd);
  harness.redraw();

  // Left/Right toggles hero cards; Down enters Home ledger; Down/Up navigates rows; Shift+Tab returns to hero cards.
  harness.press('right');
  assert.equal(harness.focused(), 'home-hero-quickstart/content');
  harness.press('left');
  assert.equal(harness.focused(), 'home-hero-build/content');
  harness.press('down');
  assert.equal(harness.focused(), 'home-list/content');
  harness.press('down');
  harness.press('up');
  harness.press('shift+tab');
  assert.equal(harness.focused(), 'home-hero-quickstart/content');
  harness.press('left');
  assert.equal(harness.focused(), 'home-hero-build/content');

  // F1 Keys & P Privacy modals open and close cleanly.
  harness.press('f1');
  assert.equal(controller.getModalKind(), 'keys');
  harness.assertContains('Keyboard Shortcuts');
  harness.press('escape');
  assert.equal(controller.isModalOpen(), false);

  harness.press('p');
  assert.equal(controller.getModalKind(), 'privacy');
  harness.assertContains('Privacy & Local Files');
  harness.press('escape');
  assert.equal(controller.isModalOpen(), false);

  // M Migrate picker -> Cancel-default Launch approval shows real launchCommand() shape.
  harness.press('m');
  assert.equal(controller.getModalKind(), 'migrate-menu');
  harness.press('enter'); // Migrate from another provider
  assert.equal(controller.getModalKind(), 'launch');
  harness.assertContains('Cancel (default)');
  harness.assertContains('claude');
  harness.press('enter'); // Cancel (default)
  assert.equal(runCalls.length, 0);

  // C Audit & review picker -> confirm launches audit with inspected project.
  harness.press('c');
  assert.equal(controller.getModalKind(), 'check-menu');
  harness.assertContains('Audit integration');
  harness.assertContains('Review payment PR diff');
  harness.assertContains('Check SDK upgrade');
  harness.assertContains('Check production readiness');
  harness.press('enter'); // Audit integration
  assert.equal(controller.getModalKind(), 'launch');
  harness.press('down');
  harness.press('enter');
  assert.equal(runCalls.length, 1);
  assert.deepEqual(runCalls[0], { args: ['audit'], project: cwd });

  // F10 shows PRODUCTION_WARNING_COPY verbatim.
  harness.press('f10');
  const flat = harness.text().replace(/\s+/g, ' ');
  assert.ok(flat.includes(PRODUCTION_WARNING_COPY.slice(0, 48)), 'Expected PRODUCTION_WARNING_COPY in F10 modal');
  harness.press('escape');

  // Esc on Home triggers clean exit.
  harness.press('escape');
  assert.equal(getExitCount(), 1);
});
