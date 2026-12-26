import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  playbookMarkdown, validateOwnWordsOutcome, validateQuickstartIdea,
  type LiveLookupPreview, type LiveLookupResult, type LiveLookupSubmitPayload, type OutcomeSubmitPayload, type QuickstartSubmitPayload,
} from '../src/interactive-models.ts';
import { PLAYBOOKS } from '../src/playbooks.ts';
import { INTEGRATION_PLAN, MIGRATION_PLAN } from '../src/programs.ts';
import type { QuickstartViewContext } from '../src/quickstart-tui.ts';
import { inspectStart, type DiscardCheck } from '../src/quickstart.ts';
import { loadOutcomeCatalog, type ApprovedPlans, type OutcomeCatalog } from '../src/test-scenarios.ts';
import { isEnter } from '../src/tui-app.ts';
import type { InvestigateViewContext } from '../src/workbench/investigate-view.ts';
import { createFrameHarness, fullTerminal, tuiTestOptions, VIEWPORTS, type FrameHarness, type FrameHarnessOptions, type ViewportSize } from './tui-frame.ts';

const ROOT = join(import.meta.dirname, '..');
const rich = tuiTestOptions(20_000);
const IDEA = 'A tutoring marketplace that pays tutors';
const SECRET = 'sk_live_abcdef123456';
const SIZES: readonly ViewportSize[] = [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium];

// Read when a test needs it: the Node 22 job has no skills checkout, and skips every test that draws.
const catalog = () => loadOutcomeCatalog({ path: process.env.STRADDLE_SKILLS_SOURCE ?? join(ROOT, '.straddle-skills') } as Parameters<typeof loadOutcomeCatalog>[0]);

const prose = (h: FrameHarness) => h.text().replace(/[│┃─╭╮╰╯\n]/g, ' ').replace(/\s+/g, ' ');

function clear(h: FrameHarness) {
  h.press('end');
  h.press('ctrl+u');
}

function tempDir(t: TestContext, prefix = 'wizard-interactive-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitProject(t: TestContext) {
  const home = tempDir(t);
  const parent = join(home, 'work');
  const repo = join(parent, 'shop');
  mkdirSync(repo, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH };
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first']]) {
    assert.equal(spawnSync('git', args, { cwd: repo, env }).status, 0);
  }
  return { home, parent, repo, env };
}

function ghostty(t: TestContext) {
  const program = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = 'ghostty';
  t.after(() => {
    if (program === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = program;
  });
}

// With color, the terminal's own background never shows through.
function assertPainted(h: FrameHarness) {
  for (let y = 0; y < h.rows(); y++) for (let x = 0; x < h.columns(); x++) assert.notEqual(h.cell(x, y).bg, 'default', `(${x},${y}) at ${h.columns()}x${h.rows()}\n${h.text()}`);
}

// Every size keeps its layout, and NO_COLOR sets no colors at all.
async function sweep(build: (mono: boolean) => Pick<FrameHarnessOptions, 'view' | 'keys'>, reach: (h: FrameHarness) => void, check: (h: FrameHarness) => void) {
  for (const mono of [false, true]) {
    const h = await createFrameHarness({ ...build(mono), ...VIEWPORTS.medium, mono });
    reach(h);
    h.resizeSweep([...SIZES, VIEWPORTS.compact], () => {
      h.advance(200);
      check(h);
      if (mono) h.assertMonoClean();
      else assertPainted(h);
    });
  }
}

// ---------- Models ----------

test('the interactive models load without tui, whichever module comes first', () => {
  for (const first of ['interactive-models', 'test-scenarios', 'quickstart']) {
    const script = `import { registerHooks } from 'node:module';
      registerHooks({ resolve(name, context, next) {
        if (name === 'tui' || name.startsWith('tui/')) throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
        return next(name, context);
      } });
      await import('./src/${first}.ts');
      const { validateQuickstartIdea } = await import('./src/interactive-models.ts');
      console.log(validateQuickstartIdea('Pay tutors').slug);`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(stdout.trim(), 'pay-tutors', stderr);
  }
});

test('ideas and outcomes are one line of 280 characters with nothing private in them', () => {
  assert.deepEqual(validateQuickstartIdea('  Pay\n tutors\tweekly '), { ok: true, idea: 'Pay tutors weekly', slug: 'pay-tutors-weekly' });
  for (const validate of [validateQuickstartIdea, validateOwnWordsOutcome]) {
    const reason = (raw: string) => {
      const check = validate(raw);
      return check.ok ? '' : check.reason;
    };
    assert.equal(reason('ab '.repeat(93) + 'c'), '');
    assert.match(reason('ab '.repeat(93) + 'cd'), /280 characters or fewer/);
    assert.match(reason(' \n '), /in a few words/);
    for (const secret of [SECRET, 'refund charge_123', 'jane@example.com', '123-45-6789']) assert.match(reason(`Refund ${secret}`), /Remove the credential/);
  }
});

// ---------- Quickstart ----------

async function quickstart(t: TestContext, size: ViewportSize = VIEWPORTS.medium) {
  const { createQuickstartScreen } = await import('../src/quickstart-tui.ts');
  const { home, parent, repo, env } = gitProject(t);
  const answers: (QuickstartSubmitPayload | null)[] = [];
  const h = await createFrameHarness({
    ...createQuickstartScreen({
      start: inspectStart(repo, env), home, environment: 'sandbox', activeAgentLabel: 'Claude Code',
    }, env, false, answer => answers.push(answer)),
    ...size,
  });
  return { h, answers, parent, repo };
}

test('Quickstart shows the folder it will create while you type, then starts exactly that', rich, async t => {
  const { h, answers, parent, repo } = await quickstart(t, VIEWPORTS.standard);
  h.type(IDEA);
  h.advance(200);
  const path = join(parent, 'straddle-quickstart-a-tutoring-marketplace-that-pays');
  assert.match(h.text(), /→ …?\S*straddle-quickstart-a-tutoring-marketplace-that-pays$/m);
  h.assertContains('W Let your agent ask');
  h.press('f7');
  const inspector = h.text().replace(/[│\s]/g, '');
  for (const fact of [`WRITES${path}`, `UNCHANGED${repo}`, 'AGENTClaudeCode']) assert.ok(inspector.includes(fact), h.text());
  h.press('escape');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(answers, []);
    h.press('enter');
  }
  assert.deepEqual(answers, [{ idea: IDEA, destination: { mode: 'new-folder', path } }]);
});

test('Quickstart takes a recipient, a new branch or a typed folder, and says what is wrong with one', rich, async t => {
  const { h, answers, parent } = await quickstart(t);
  h.type('w pays');
  h.press('enter');
  h.press('w');
  h.assertContains('W My business');
  h.press('w');
  h.assertContains('W Platform merchants');
  h.press('down');
  h.press('down');
  h.press('enter');
  h.type('./inside');
  h.press('enter');
  assert.match(prose(h), /× That folder is inside your project/);
  assert.equal(h.focused(), 'quickstart-folder/field');
  clear(h);
  h.type('../mine');
  h.press('enter');
  h.press('enter');
  assert.deepEqual(answers, [{ idea: 'w pays', whoGetsPaid: 'platform-merchants', destination: { mode: 'new-folder', path: join(parent, 'mine') } }]);

  const branch = await quickstart(t);
  branch.h.type('Pay tutors');
  for (const key of ['enter', 'down']) branch.h.press(key);
  branch.h.assertContains('Branch straddle-quickstart/pay-tutors · ');
  branch.h.press('l');
  assert.deepEqual(branch.answers.map(answer => answer?.destination), [
    { mode: 'new-branch', branchDir: join(branch.parent, 'shop-quickstart-pay-tutors'), branch: 'straddle-quickstart/pay-tutors' },
  ]);
});

test('Quickstart keeps the form usable when a custom folder cannot be checked', {
  ...rich, skip: rich.skip || process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { h, answers, parent } = await quickstart(t);
  const locked = join(parent, 'locked');
  mkdirSync(locked, { mode: 0 });
  try {
    h.type('Pay tutors');
    for (const key of ['enter', 'down', 'down', 'enter']) h.press(key);
    for (const path of ['../locked', '../locked/child']) {
      h.type(path);
      h.press('enter');
      assert.match(prose(h), /can't check that folder/);
      assert.deepEqual(answers, []);
      clear(h);
    }
    h.type('../mine');
    h.press('enter');
    h.press('enter');
    assert.deepEqual(answers, [{ idea: 'Pay tutors', destination: { mode: 'new-folder', path: join(parent, 'mine') } }]);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('Quickstart keeps an empty, long or private idea in the form', rich, async t => {
  const { h, answers } = await quickstart(t);
  const refuses = (reason: RegExp) => {
    h.press('tab');
    h.press('l');
    assert.match(prose(h), reason);
    assert.equal(h.focused(), 'quickstart-idea/field');
    clear(h);
  };
  refuses(/× Describe your app/);
  h.paste('ab '.repeat(100));
  refuses(/× Keep it to one line of 280 characters or fewer/);
  h.type(`Shop ${SECRET}`);
  refuses(/× Remove the credential, payment ID or personal detail/);
  h.press('escape');
  assert.deepEqual(answers, [null]);
});

test('Quickstart stops when the folder it showed is taken before it starts', rich, async t => {
  const { h, answers, parent } = await quickstart(t);
  h.type('Pay tutors');
  h.press('enter');
  mkdirSync(join(parent, 'straddle-quickstart-pay-tutors'));
  h.press('l');
  assert.deepEqual(answers, []);
  assert.match(prose(h), /The target changed while this form was open/);
  h.press('l');
  assert.deepEqual(answers, [{ idea: 'Pay tutors', destination: { mode: 'new-folder', path: join(parent, 'straddle-quickstart-pay-tutors-2') } }]);
});

const DELETES: DiscardCheck = {
  ok: true, plan: { lines: ['Delete these 2 items inside /work/example:', '  package.json', '  src', 'The folder itself stays.'] } as unknown as Extract<DiscardCheck, { ok: true }>['plan'],
};

async function discardScreen(check: DiscardCheck = DELETES, size: ViewportSize = VIEWPORTS.standard) {
  const { createQuickstartDiscardScreen } = await import('../src/quickstart-tui.ts');
  const answers: string[] = [];
  const h = await createFrameHarness({
    ...createQuickstartDiscardScreen({ workspacePath: '/work/example', reportStatus: 'complete', reportApp: 'npm start', planDiscard: () => check }, false, answer => answers.push(answer)),
    ...size,
  });
  return { h, answers };
}

test('Discard keeps the example unless both questions are answered, and names every file first', rich, async () => {
  for (const [keys, answer] of [
    [['enter'], 'keep'], [['down', 'enter', 'enter'], 'keep'], [['down', 'enter', 'escape', 'escape'], 'keep'], [['down', 'enter', 'down', 'enter'], 'discard'],
  ] as const) {
    const { h, answers } = await discardScreen();
    for (const key of keys) {
      assert.deepEqual(answers, []);
      h.press(key);
      if (h.contains('Delete them')) for (const line of ['package.json', 'src', 'The folder itself stays.']) h.assertContains(line);
    }
    assert.deepEqual(answers, [answer], keys.join(' '));
  }
  const { h, answers } = await discardScreen({ ok: false, reason: 'The branch has new commits.', kept: ['Nothing was removed.'] });
  h.press('down');
  h.press('enter');
  h.assertContains('Nothing was removed');
  h.assertContains('The branch has new commits.');
  h.assertAbsent('Delete them');
  h.press('enter');
  assert.deepEqual(answers, ['keep']);
});

test('the Discard command answers from a real terminal and leaves it in line mode', rich, async t => {
  const { runQuickstartDiscardTui } = await import('../src/quickstart-tui.ts');
  const { input, output, play, modes } = fullTerminal(t);
  const run = runQuickstartDiscardTui({ input, output, workspacePath: '/work/example', planDiscard: () => DELETES });
  await play([[/Keep the example/, '\x1b[B\r'], [/Delete these now/, '\x1b[B\r']]);
  assert.equal(await run, 'discard');
  assert.deepEqual([modes.at(-1)?.raw, modes.at(-1)?.altScreen], [false, false]);
});

// ---------- Live Lookup ----------

const COMMAND = 'Command: straddle payments --data-source live --json';
const showCommand = (): LiveLookupPreview => ({ ok: true, lines: ['Environment: Sandbox', COMMAND, 'Terminal only (masked live read)'] });

async function lookup(
  opts: Partial<Parameters<typeof import('../src/investigate-tui.ts')['createLiveLookupScreen']>[0]> = {}, size: ViewportSize = VIEWPORTS.standard,
) {
  const { createLiveLookupScreen } = await import('../src/investigate-tui.ts');
  const answers: (LiveLookupSubmitPayload | null)[] = [];
  const h = await createFrameHarness({
    ...createLiveLookupScreen({ environment: 'sandbox', scopeInfo: { integrationType: 'direct' }, preview: showCommand, ...opts }, false, answer => answers.push(answer)),
    ...size,
  });
  return { h, answers };
}

test('Live Lookup asks only what setup has not settled, and reads nothing until Cancel is left behind', rich, async () => {
  const { h, answers } = await lookup();
  for (const settled of ['Environment', 'Direct account', 'Platform (SaaS)', 'Account ID']) h.assertAbsent(settled);
  h.press('l');
  h.assertContains(COMMAND);
  h.press('enter');
  h.assertAbsent(COMMAND);
  assert.deepEqual(answers, []);
  h.press('enter');
  h.press('down');
  h.press('enter');
  assert.deepEqual(answers, [{ environment: 'sandbox', integrationType: 'direct', target: { kind: 'payments', limit: 10 } }]);
});

test('Live Lookup needs an ID for one payment and an account for a platform', rich, async () => {
  for (const integrationType of ['saas', 'marketplace'] as const) {
    const { h, answers } = await lookup({ environment: 'production', scopeInfo: { integrationType, currentAccount: 'tenantB' } });
    h.assertAbsent('tenantB');
    h.press('down');
    h.press('l');
    h.assertContains('× Enter the charge ID.');
    h.type('ch_123');
    h.press('enter');
    h.assertContains('× Enter the embedded account ID to read.');
    h.type('acct_9');
    h.press('enter');
    h.press('down');
    h.press('enter');
    assert.deepEqual(answers, [{ environment: 'production', integrationType, target: { kind: 'charge', id: 'ch_123' }, accountId: 'acct_9' }]);
  }
});

test('Live Lookup asks for the environment and scope when nothing sets them, and starts at the preview when everything does', rich, async () => {
  const asked = await lookup({ environment: undefined, scopeInfo: {} }, VIEWPORTS.tiny);
  for (const field of ['Environment', 'Production (read-only)', 'Recent 10 payments', 'Direct account']) asked.h.assertContains(field);
  asked.h.press('shift+tab');
  asked.h.press('down');
  asked.h.press('l');
  asked.h.press('down');
  asked.h.press('enter');
  assert.deepEqual(asked.answers, [{ environment: 'production', integrationType: 'direct', target: { kind: 'payments', limit: 10 } }]);

  const target = { kind: 'payout', id: 'po_7' } as const;
  const settled = await lookup({ presetTarget: target, presetAccountId: 'acct_1', scopeInfo: { integrationType: 'saas' } });
  settled.h.assertContains(COMMAND);
  settled.h.press('enter');
  assert.deepEqual(settled.answers, [null]);
});

test('the read preview keeps the command and an unusual target, and leaves out what the title already says', rich, async () => {
  const { h } = await lookup({
    preview: () => ({ ok: true, lines: ['Environment: Sandbox', 'Loopback target: http://127.0.0.1:4010', COMMAND, 'Fields: id, type, status'] }),
  });
  h.press('l');
  h.assertContains(COMMAND);
  h.assertContains('Loopback target: http://127.0.0.1:4010');
  h.assertContains('Masked, read-only');
  for (const repeated of ['Environment: Sandbox', 'Fields:']) h.assertAbsent(repeated);
});

test('Live Lookup shows a broken setup or a refused read instead of a preview', rich, async () => {
  const broken = await lookup({ scopeInfo: { error: 'Cannot read platform.toml.' } });
  broken.h.assertContains('× Cannot read platform.toml.');
  broken.h.press('l');
  const refused = await lookup({ preview: () => ({ ok: false, message: 'STRADDLE_API_KEY must be a Sandbox key.' }) });
  refused.h.press('l');
  refused.h.assertContains('× STRADDLE_API_KEY must be a Sandbox key.');
  assert.deepEqual([...broken.answers, ...refused.answers], []);
  for (const { h } of [broken, refused]) h.assertAbsent('Read once');
});

// ---------- Outcomes ----------

const INTEGRATION = {
  file: INTEGRATION_PLAN, hash: 'a1',
  text: ['# Plan', '', '## Verification', '| Scenario | Create with | Must observe | Proves |', '| --- | --- | --- | --- |', '| Paid charge | charge `paid` | `paid` | fulfillment |'].join('\n'),
} as const;
const ONE: ApprovedPlans = { kind: 'one', scope: INTEGRATION };
const BOTH: ApprovedPlans = { kind: 'both', scopes: [INTEGRATION, { file: MIGRATION_PLAN, hash: 'b2', text: '# Migration' }] };

async function outcomes(plans: ApprovedPlans = ONE, size: ViewportSize = VIEWPORTS.standard, from: OutcomeCatalog = catalog()) {
  const { createOutcomesScreen } = await import('../src/outcomes-tui.ts');
  assert.ok(from.kind === 'available');
  const answers: (OutcomeSubmitPayload | null)[] = [];
  const h = await createFrameHarness({ ...createOutcomesScreen({ environment: 'sandbox', plans, catalog: from }, false, answer => answers.push(answer)), ...size });
  return { h, answers, entries: from.entries };
}

test('Outcomes lists all six catalog rows at every size and explains the one selected', rich, async () => {
  for (const size of SIZES) {
    const { h, entries } = await outcomes(ONE, size);
    assert.equal(entries.length, 6);
    for (const { inYourWords } of entries) h.assertContains(inYourWords.slice(0, 30));
    h.press('down');
    if (size.columns < 96) h.press('f7');
    for (const part of ['RECIPE', 'NEEDS', 'CHANGES', 'EXPECT', 'straddle-test-experiments.md']) {
      for (let i = 0; i < 20 && !prose(h).includes(part); i++) h.press('down');
      assert.ok(prose(h).includes(part), `${part} at ${size.columns}x${size.rows}\n${h.text()}`);
    }
  }
});

test('Outcomes starts a row or the required checks only after the second answer', rich, async () => {
  const { h, answers, entries } = await outcomes();
  h.assertContains(`${INTEGRATION_PLAN} · 1 check`);
  h.press('down');
  h.press('enter');
  h.assertContains('Start experiment');
  h.press('enter');
  h.assertAbsent('Start experiment');
  assert.deepEqual(answers, []);
  h.press('enter');
  h.press('down');
  h.press('enter');
  assert.deepEqual(answers, [{ kind: 'experiment', planFile: INTEGRATION_PLAN, choice: { kind: 'catalog', entry: entries[1] } }]);

  const required = await outcomes();
  required.h.press('r');
  required.h.assertContains('Paid charge: charge paid → paid');
  required.h.press('down');
  required.h.press('enter');
  assert.deepEqual(required.answers, [{ kind: 'required', planFile: INTEGRATION_PLAN }]);
});

test('an outcome in your own words is checked before it starts, against the plan you chose', rich, async () => {
  const { h, answers } = await outcomes(BOTH);
  h.press('t');
  h.assertContains(`T ${MIGRATION_PLAN}`);
  h.press('w');
  h.press('enter');
  h.assertContains('× Describe the payment outcome in a few words.');
  h.type(`Refund ${SECRET}`);
  h.press('enter');
  assert.match(prose(h), /× Remove the credential, payment ID or personal detail/);
  clear(h);
  h.paste('ab '.repeat(100));
  h.press('enter');
  assert.match(prose(h), /× Keep it to one line of 280 characters or fewer/);
  clear(h);
  assert.deepEqual(answers, []);
  h.type('It fails after I ship');
  h.assertContains('Sandbox check: no match → stop');
  h.assertContains('Preview + approval per write');
  h.assertContains('Writes straddle-test-experiments.md');
  h.press('enter');
  assert.deepEqual(answers, [{ kind: 'experiment', planFile: MIGRATION_PLAN, choice: { kind: 'own-words', text: 'It fails after I ship' } }]);
});

test('without an approved plan, Outcomes says so and starts nothing', rich, async () => {
  const { h, answers } = await outcomes({ kind: 'none' });
  h.assertContains('No approved plan');
  for (const key of ['enter', 'r', 'w']) h.press(key);
  for (const started of ['Start experiment', 'Run the required checks?', 'Describe another outcome']) h.assertAbsent(started);
  assert.deepEqual(answers, []);
});

// ---------- The Investigate tab ----------

async function investigateTab(overrides: Partial<InvestigateViewContext> = {}, size: ViewportSize = VIEWPORTS.medium, inspectorOpen = false) {
  const { createShellFocus, createShellOptions, renderShellLayout } = await import('../src/tui-shell.ts');
  const { createInvestigateViewController } = await import('../src/workbench/investigate-view.ts');
  const view = createInvestigateViewController();
  const launched: unknown[] = [];
  const toasts: string[] = [];
  const focus = createShellFocus(view.focusTarget());
  const ctx: InvestigateViewContext = {
    environment: 'sandbox', mono: false, inspectorOpen, platformScope: { integrationType: 'direct' },
    onLaunchLiveLookup: payload => launched.push(payload), onLaunchOutcomes: payload => launched.push(payload), onToast: ({ text }) => toasts.push(text),
    ...overrides,
  };
  const h = await createFrameHarness({
    ...createShellOptions({
      mono: false,
      keys: key => view.handleKey(key, ctx),
      view: frame => renderShellLayout(frame, {
        activeTab: 'Investigate', focus, dialogOpen: view.dialogOpen(), footerEntries: view.footerEntries(),
        inspector: { open: inspectorOpen, onClose() { }, render: rect => view.renderInspector(frame, rect, ctx) },
        renderBody: rect => view.render(frame, rect, ctx),
        renderDialog: bounds => view.renderDialog(frame, bounds, ctx),
      }),
    }),
    ...size,
  });
  return { h, launched, toasts };
}

test('an approved read stays in the tab: masked result, Dashboard link, and a way to start over', rich, async () => {
  const opened: string[] = [];
  const reads: LiveLookupSubmitPayload[] = [];
  const answer = Promise.withResolvers<LiveLookupResult>();
  const { h, launched, toasts } = await investigateTab({
    previewLiveLookup: showCommand, openUrl: url => { opened.push(url); },
    executeLiveLookup: payload => {
      reads.push(payload);
      return answer.promise;
    },
  });
  h.press('s');
  h.press('l');
  h.press('enter');
  assert.deepEqual(reads, []);
  h.press('l');
  h.press('down');
  h.press('enter');
  h.assertContains('Reading once in Sandbox…');
  const dashboardUrl = 'https://dashboard.straddle.com/payments';
  answer.resolve({ code: 0, lines: ['charge ch_1 · Status: paid', 'Paykey: ****4821'], dashboardUrl });
  await answer.promise;
  await new Promise(setImmediate);
  h.settle();
  h.assertContains('✓ Masked result');
  h.assertContains('Paykey: ****4821');
  assert.equal(h.focused(), 'lookup-open/content');
  h.press('o');
  assert.deepEqual(opened, [dashboardUrl]);
  assert.deepEqual(toasts, ['Opened in Dashboard']);
  h.press('n');
  h.assertContains('Recent 10 payments');
  assert.equal(h.focused(), 'lookup-target/content');
  assert.equal(reads.length, 1);
  assert.deepEqual(launched, []);
});

test('a read that fails says why and offers another', rich, async () => {
  const { h } = await investigateTab({ previewLiveLookup: showCommand, executeLiveLookup: async () => ({ code: 1, lines: ['Sandbox returned 401.'] }) });
  for (const key of ['s', 'l', 'down', 'enter']) h.press(key);
  await new Promise(setImmediate);
  h.settle();
  h.assertContains('× The read did not finish');
  h.assertContains('Sandbox returned 401.');
  h.assertAbsent('O Open in Dashboard');
  h.assertContains('N New lookup');
});

test('Outcomes in the tab leaves Production first, and offers the guided Test before the skills arrive', rich, async () => {
  const asked: string[] = [];
  const production = await investigateTab({
    environment: 'production', approvedPlans: ONE, outcomeCatalog: catalog(), onRequireSandbox: label => { asked.push(label); },
  });
  for (const key of ['s', 's', 'enter']) production.h.press(key);
  production.h.assertAbsent('Start experiment');
  assert.equal(asked.length, 1);

  const early = await investigateTab({ approvedPlans: ONE });
  for (const key of ['s', 's']) early.h.press(key);
  early.h.assertContains('Skills required');
  early.h.press('l');
  assert.deepEqual(early.launched, [{ kind: 'required', planFile: INTEGRATION_PLAN }]);

  const uninspected = await investigateTab({ outcomeCatalog: catalog() });
  for (const key of ['s', 's', 'enter']) uninspected.h.press(key);
  uninspected.h.assertContains('No project');
  assert.deepEqual(uninspected.toasts, ['Inspect a project first (F2)']);
});

test('Playbooks lists all seven guides and reads the selected one, in the viewer and the Inspector', rich, async () => {
  const guide = PLAYBOOKS[1]!;
  for (const inspectorOpen of [false, true]) {
    const { h } = await investigateTab({}, { columns: 140, rows: 46 }, inspectorOpen);
    for (const { title } of PLAYBOOKS) h.assertContains(title);
    h.press('down');
    const shown = (inspectorOpen ? h.screen().map(line => line.split('│')[1] ?? '').join(' ') : prose(h)).replace(/\s+/g, ' ');
    for (const part of [guide.answers, 'TIME BASIS', 'EVIDENCE', 'CAVEATS', guide.argv.join(' ')]) assert.ok(shown.includes(part), `${part}\n${h.text()}`);
    h.assertAbsent('**');
    assertPainted(h);
  }
  for (const item of PLAYBOOKS) assert.ok(playbookMarkdown(item).includes(item.caveats[0]!));
});

// ---------- Ghostty, NO_COLOR and small terminals ----------

test('radios, selects, checkbox groups and forms take the Enter that arrives with other keys', rich, async () => {
  const { createShellOptions, StraddleCheckboxGroup, StraddleForm, StraddleRadioGroup, StraddleSelect } = await import('../src/tui-shell.ts');
  const items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
  const done: string[] = [];
  let radio = 'a';
  const h = await createFrameHarness({
    ...createShellOptions({
      view(frame) {
        const at = (y: number, rows = 3) => ({ x: 0, y, columns: 30, rows });
        StraddleRadioGroup(frame, at(0), {
          id: 'radio', items, value: radio, onValueChange: (value, { reason }) => {
            radio = value;
            if (reason === 'item-press') done.push(`radio ${value}`);
          }
        });
        StraddleSelect(frame, at(4), { id: 'select', items, onValueChange: value => done.push(`select ${value}`) });
        StraddleCheckboxGroup(frame, at(8), { id: 'checks', items, defaultValue: ['a'], onSubmit: values => done.push(`checks ${values.join()}`) });
        StraddleForm(frame, at(12), { id: 'form', fields: [{ name: 'idea', label: 'Idea' }], onSubmit: ({ idea }) => done.push(`form ${idea}`) });
      },
    }),
    ...VIEWPORTS.standard,
  });
  for (const [id, keys] of [['radio', '\x1b[B\r'], ['select', '\x1b[B\r'], ['checks', '\x1b[B\r'], ['form', 'Pay\r']] as const) {
    assert.equal(h.focus(id === 'form' ? 'form:idea' : id), true);
    if (id === 'select') h.press('space');
    h.input(keys);
  }
  assert.deepEqual(done, ['radio b', 'select b', 'checks a', 'form Pay']);
});

test('a dialog that applies its radio on Enter still does when Enter arrives with other keys', rich, async () => {
  const { createShellOptions, StraddleDialog, StraddleRadioGroup } = await import('../src/tui-shell.ts');
  let value = 'a';
  const applied: string[] = [];
  const h = await createFrameHarness({
    ...createShellOptions({
      view: frame => StraddleDialog(frame, frame.rect, {
        id: 'pick', title: 'Pick', open: true,
        keys(key) {
          if (!isEnter(key)) return false;
          applied.push(value);
          return true;
        },
        renderContent: inner => StraddleRadioGroup(frame, inner, {
          id: 'options', items: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }], value, onValueChange: next => { value = next; },
        }),
      }),
    }),
    ...VIEWPORTS.standard,
  });
  h.input('\x1b[B\r');
  assert.deepEqual(applied, ['b']);
});

test('holding Ghostty Return moves one step and never confirms a dialog', rich, async t => {
  ghostty(t);
  const hold = (h: FrameHarness) => { for (let i = 0; i < 4; i++) h.input('\x1b[13u'); };
  const form = await quickstart(t);
  form.h.type('Pay tutors');
  hold(form.h);
  assert.equal(form.h.focused(), 'quickstart-target/content');
  assert.deepEqual(form.answers, []);
  const read = await lookup();
  hold(read.h);
  read.h.assertContains(COMMAND);
  assert.deepEqual(read.answers, []);
});

test('every view fits from 40x12 to 120x34, in color and without it', rich, async t => {
  const { createLiveLookupScreen } = await import('../src/investigate-tui.ts');
  const { createOutcomesScreen } = await import('../src/outcomes-tui.ts');
  const { createQuickstartDiscardScreen, createQuickstartScreen } = await import('../src/quickstart-tui.ts');
  const { home, repo, env } = gitProject(t);
  const start = inspectStart(repo, env);
  const ignore = () => { };
  await sweep(mono => createQuickstartScreen({ start, home, environment: 'sandbox' }, env, mono, ignore),
    h => { h.type(`Shop ${SECRET}`); },
    h => { for (const part of ['Idea', '× Remove the credential', 'Recipient', 'Target', 'L Start']) h.assertContains(part); });
  await sweep(mono => createLiveLookupScreen({ scopeInfo: {}, preview: showCommand }, mono, ignore),
    h => { for (const key of ['down', 'tab', 'tab', 'down']) h.press(key); },
    h => { for (const part of ['Environment', 'Charge ID', 'Platform (SaaS)', 'Account ID', 'L Preview']) h.assertContains(part); });
  await sweep(mono => createLiveLookupScreen({ environment: 'sandbox', scopeInfo: { integrationType: 'direct' }, preview: showCommand }, mono, ignore),
    h => { h.press('l'); }, h => { for (const part of ['Command: straddle', 'Cancel', 'Read once in Sandbox']) h.assertContains(part); });
  await sweep(mono => createOutcomesScreen({ environment: 'sandbox', plans: BOTH, catalog: catalog() }, mono, ignore),
    ignore, h => { for (const part of ['My customer pays', 'A bank connection is held', 'Enter Try']) h.assertContains(part); });
  await sweep(mono => createOutcomesScreen({ environment: 'sandbox', plans: ONE, catalog: catalog() }, mono, ignore),
    h => { h.press('w'); }, h => { for (const part of ['straddle-test-experiments.md', 'Enter Start experiment']) h.assertContains(part); });
  await sweep(mono => createQuickstartDiscardScreen({ workspacePath: '/work/example', planDiscard: () => DELETES }, mono, ignore),
    h => { for (const key of ['down', 'enter']) h.press(key); }, h => { for (const part of ['package.json', 'Keep the example', 'Delete them']) h.assertContains(part); });
});

test('a Quickstart folder that cannot be read is reported, not thrown', rich, async t => {
  const { createViewScreen } = await import('../src/interactive-host.ts');
  const { createQuickstartView } = await import('../src/quickstart-tui.ts');
  const root = tempDir(t);
  const answers: unknown[] = [];
  const h = await createFrameHarness({
    ...createViewScreen<QuickstartViewContext>({
      view: createQuickstartView(), title: 'Quickstart', mono: false, enter: 'Next', keys: { l: 'Start' }, cancel() { },
      context: () => ({ mono: false, dir: join(root, 'gone'), env: { HOME: root, PATH: process.env.PATH }, environment: 'sandbox', onStart: payload => answers.push(payload) }),
    }),
    ...VIEWPORTS.standard,
  });
  h.type('Pay tutors');
  h.press('tab');
  h.press('l');
  assert.match(prose(h), /× Cannot check/);
  assert.deepEqual(answers, []);
});
