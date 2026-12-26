import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { straddleConfiguration } from '../src/configuration.ts';
import {
  buildLiveStatusViewModel, buildReadinessViewModel, type BuildReadinessViewOptions, type JourneyPickerViewModel,
  type RevisionFieldKey, type RevisionViewModel,
} from '../src/journey-models.ts';
import type { SkillName } from '../src/programs.ts';
import { formatProgramRunStatus, statusLine, type StepProgress } from '../src/progress.ts';
import { newReceipt, type Receipt } from '../src/receipt.ts';
import { buildStopRecoveryView, diagnoseStop, type StopRecoveryActionId, type StopRecoveryViewModel } from '../src/recovery.ts';
import { computeRevisionImpact, type DraftSnapshot } from '../src/revision.ts';
import { PALETTE } from '../src/tui-theme.ts';
import { createFrameHarness, fullTerminal, tuiTestOptions, VIEWPORTS, type FrameHarness, type ViewportSize } from './tui-frame.ts';

const rich = tuiTestOptions(10_000);
const ROOT = join(import.meta.dirname, '..');
const EVERY_SIZE = [
  VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, { columns: 95, rows: 30 }, VIEWPORTS.inspector, VIEWPORTS.medium, VIEWPORTS.wide,
];
const BANNED_COLORS = ['#0ded62', '#7af3df', '#8bffed', '#3bbebe', '#081320', '#102036', '#164353'];
const tui = () => import('../src/journey-tui.ts');

interface Controller {
  view: Parameters<typeof createFrameHarness>[0]['view'];
  keys: NonNullable<Parameters<typeof createFrameHarness>[0]['keys']>;
}

const draw = ({ view, keys }: Controller, size: ViewportSize = VIEWPORTS.standard, mono = false) =>
  createFrameHarness({ view, keys, mono, columns: size.columns, rows: size.rows });

// The words on screen in reading order, without the borders, bars and line breaks between them.
const prose = (h: FrameHarness) => h.text().replace(/[│┃╭╮╰╯─▎]/g, ' ').replace(/\s+/g, ' ');

// Reads scrolling text to its end and returns everything that was shown.
function readAll(h: FrameHarness): string {
  let seen = prose(h);
  for (let last = ''; last !== h.text();) {
    last = h.text();
    h.press('pagedown');
    seen += ` ${prose(h)}`;
  }
  return seen;
}

function ghostty(t: TestContext) {
  const program = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = 'ghostty';
  t.after(() => {
    if (program === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = program;
  });
  return {
    hold(h: FrameHarness, repeats = 4) { for (let i = 0; i < repeats; i++) h.input('\x1b[13u'); },
    release(h: FrameHarness) {
      h.input('\x1b[13;1:3u');
      h.advance(50);
    },
  };
}

// ---------- Fixtures ----------

const DOWNLOAD = { id: 'download-skills', summary: 'Download the newest Straddle skills release', target: 'GitHub releases (straddle-build/skills)' };
const CLI = { id: 'check-cli-sandbox', summary: 'Run read-only Straddle CLI Sandbox checks', target: 'https://sandbox.straddle.com' };
const MCP = { id: 'check-managed-mcp', summary: 'Check managed API MCP with straddle mcp stdio', target: 'https://mcp.straddle.com/mcp' };
const UNCONFIRMED = 'The CLI cannot confirm a saved Sandbox key.';

type ConsentChoice = 'all' | 'download';
const readiness = (patch: Partial<BuildReadinessViewOptions<ConsentChoice>> = {}) => buildReadinessViewModel<ConsentChoice>({
  title: 'Run setup checks?', environment: 'sandbox', planActions: [DOWNLOAD, CLI, MCP], ...patch,
});
const consent = () => readiness({
  notices: [UNCONFIRMED],
  actions: [{ value: 'all', label: 'Download skills and run Sandbox checks', primary: true }, { value: 'download', label: 'Download skills only' }],
});

const STEPS: SkillName[] = ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
const steps = (finished: number, overrides: Partial<Record<SkillName, Partial<StepProgress>>> = {}): StepProgress[] => STEPS.map((skill, i) => ({
  skill, record: { done: i < finished, detail: i < finished ? 'Status: complete' : 'not written yet' },
  entered: i < finished ? 6 : 0, total: 6, reported: undefined, done: i < finished, finished: i < finished, skipped: false, ...overrides[skill],
}));

type LaunchChoice = 'start' | 'stop';
const launch = (items = steps(1, { 'straddle-plan': { entered: 2 } })) => buildLiveStatusViewModel<LaunchChoice>({
  title: 'Start Plan', environment: 'sandbox', items, observed: true, start: 'straddle-plan',
  currentAction: 'Ready to start Plan in Claude Code', waitingForUser: true, waitingDetail: 'choose Start to hand over the terminal',
  notes: ['Starting does not approve anything.'], shortcuts: [{ key: 'e', label: 'Change an answer' }],
  actions: [{ value: 'start', label: 'Start', primary: true }, { value: 'stop', label: 'Stop here' }],
});

const receipt = (overrides: Partial<Receipt> = {}): Receipt => ({
  ...newReceipt({ repo: '/tmp/example-app', program: 'integration', pid: process.pid }),
  client: 'claude', mode: 'auto', state: 'blocked', stateReason: 'setup blocked',
  context: {
    language: { value: 'TypeScript', source: 'detected' }, framework: { value: 'Next.js', source: 'detected' },
    choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' },
  },
  ...overrides,
});
const setupReport = (result: string) => [
  'Status: blocked (Authenticated request failed)', 'Setup result: blocked', '', '| Check | Result | Evidence |', '| --- | --- | --- |',
  `| Authenticated request (CLI) | ${result} | straddle accounts list |`,
].join('\n');

const stopView = (input: Partial<Parameters<typeof diagnoseStop>[0]>, opts: Parameters<typeof buildStopRecoveryView>[1] = {}) => {
  const items = input.items ?? steps(0);
  return buildStopRecoveryView(
    diagnoseStop({ receipt: receipt(), items, env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' }, ...input }),
    { items, continueCommand: 'straddle wizard resume', ...opts },
  );
};
const expiredAuth = () => stopView({ setupReportText: setupReport('failed (401 expired token)') }, { changedFiles: ['src/pay.ts'], canOpenLog: true, canEditAnswers: true });

// ---------- Models ----------

test('the view models load where the optional tui package is missing', () => {
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name === 'tui' || name.startsWith('tui/')) throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
      return next(name, context);
    } });
    const { buildReadinessViewModel } = await import('./src/journey-models.ts');
    const { buildStopRecoveryView } = await import('./src/recovery.ts');
    console.log(buildReadinessViewModel({ title: 'Checks', environment: 'sandbox' }).title, typeof buildStopRecoveryView);`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(stdout.trim(), 'Checks function', stderr);
});

test('without tui, guided readiness and stop recovery stay numbered; --yes never retries', async t => {
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === 'tui' || name.startsWith('tui/')) throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
      return next(name, context);
    }
  });
  t.after(() => hook.deregister());
  const { start } = await import('../src/journey.ts');
  const { Prompter } = await import('../src/ui.ts');
  const root = mkdtempSync(join(tmpdir(), 'wizard-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundlePath = join(root, 'bundle');
  mkdirSync(join(bundlePath, 'skills', 'straddle-plan'), { recursive: true });
  writeFileSync(join(bundlePath, 'plugin.json'), '{"version":"0.1.2"}');
  writeFileSync(join(bundlePath, 'skills', 'straddle-plan', 'SKILL.md'), '# Plan');
  for (const flag of ['numbered', 'plain', 'yes']) {
    const terminal = fullTerminal(t);
    const io = new Prompter(terminal.input, terminal.output, flag === 'plain');
    const repo = join(root, flag);
    mkdirSync(repo);
    const run = start('plan', {
      repo, io, bundlePath, yes: flag === 'yes', client: 'claude', mode: 'auto', exclude: [], offerLog: false,
      env: { HOME: root, PATH: '', STRADDLE_WIZARD_OFFLINE: '1' },
    });
    await terminal.play([
      [/Ready\?[^]*Choose \[1\]/, '\r'],
      [/What do you want to build\?[^]*Choose:/, '1\r'],
      [/How does your business use Straddle\?[^]*Choose:/, '1\r'],
      [/Which Straddle SDK\?[^]*Choose:/, '1\r'],
      [/1\) Switch to Use existing session[^]*2\) Stop here[^]*Choose:/, '2\r'],
    ]);
    if (flag !== 'yes') {
      await terminal.play([[/Action to unblock:[^]*1\) Retry Plan[^]*2\) View full report[^]*3\) Stop here[^]*Choose \[1\]/, '3\r']]);
    }
    assert.equal(await run, 1, terminal.written());
    if (flag === 'yes') assert.doesNotMatch(terminal.written(), /1\) Retry Plan/);
    assert.ok(terminal.modes.every(mode => !mode.altScreen));
  }
});

test('a setup check keeps one row from planned to running to verified', () => {
  const row = (model: ReturnType<typeof readiness>, id: string) => {
    const found = model.rows.filter(item => item.id === id);
    assert.equal(found.length, 1, `${id} should have one row`);
    return `${found[0]!.glyph} ${found[0]!.status}`;
  };
  const planned = readiness();
  assert.deepEqual(planned.rows.map(item => item.glyph), ['○', '○', '○']);
  assert.match(planned.rows[1]!.detail!, /read-only.*https:\/\/sandbox\.straddle\.com/);
  assert.equal(planned.meterValue, 0);

  const running = readiness({ completed: ['Bundle verified'], current: 'Checking Straddle CLI Sandbox access…' });
  assert.equal(row(running, 'download-skills'), '✓ Verified');
  assert.equal(row(running, 'check-cli-sandbox'), '▶ Checking');
  assert.equal(row(running, 'check-managed-mcp'), '○ Will run');
  assert.deepEqual([running.completed, running.total, running.meterLabel], [1, 3, '1 of 3 checks']);

  const failed = readiness({
    completed: ['Bundle verified'], current: 'Checking Straddle CLI Sandbox access…', failureReason: 'HTTP 401 for \x1b[31msk_test_\x1b[0msecret123',
  });
  assert.equal(row(failed, 'check-cli-sandbox'), '× Failed');
  assert.equal(row(failed, 'check-managed-mcp'), '○ Not run');
  assert.doesNotMatch(JSON.stringify(failed), /secret123|\\u001b/);
  assert.equal(failed.completed, 1);
});

test('an optional check that could not finish is never shown as verified', () => {
  const model = readiness({ completed: ['Bundle verified', 'Sandbox CLI verified', 'Managed API MCP unavailable (continuing with verified CLI)'] });
  const mcp = model.rows.find(item => item.id === 'check-managed-mcp')!;
  assert.deepEqual([mcp.glyph, mcp.status, mcp.detail, mcp.tone], ['·', 'Unavailable', 'continuing with verified CLI', 'warning']);
  assert.equal(model.meterValue, 1);
});

test('a saved readiness snapshot drives the meter only when no checks run', () => {
  const snapshot = {
    session: 'wizard-managed', environment: 'sandbox', destination: 'https://sandbox.straddle.com', credentials: 'saved-cli-sandbox',
    accountScope: 'acct_1', access: 'direct', cliReachability: 'passed', cliAuth: 'failed', apiMcp: 'not-run', appEnv: 'not-needed',
  } as const;
  const saved = readiness({ planActions: [], snapshot });
  assert.deepEqual([saved.completed, saved.total], [1, 3]);
  assert.equal(saved.rows.find(item => item.id === 'cli-auth')?.glyph, '×');
  assert.equal(saved.rows.find(item => item.id === 'account')?.status, 'Direct · acct_1');
  assert.deepEqual([readiness({ snapshot }).completed, readiness({ snapshot }).total], [0, 3]);
  assert.equal(readiness({ planActions: [] }).meterValue, 0);
});

test('live status marks the same current step and completed steps as plain output', () => {
  for (const items of [
    steps(1, { 'straddle-plan': { entered: 2 } }),
    steps(0),
    steps(4, { 'straddle-go-live': { finished: true, skipped: true } }),
    // The file says Setup is done, but the agent never reported it.
    steps(1, { 'straddle-setup': { done: false } }),
  ]) {
    const model = launch(items);
    const plain = statusLine(items, 'straddle-plan').split(' · ');
    model.steps.forEach((row, i) => assert.equal(row.mark, plain[i]!.includes('✓') ? '✓' : plain[i]!.includes('▶') ? '▶' : '○', plain[i]));
    const complete = formatProgramRunStatus({ items, currentAction: '', waitingForUser: true, waitingDetail: '' })[0]!.replace('Complete: ', '');
    assert.equal(model.completed, complete === 'None yet' ? 0 : complete.split(', ').length);
  }
});

test('a short live table scrolls to the resumed step, not the first step with opened files', rich, async () => {
  const model = buildLiveStatusViewModel({
    title: 'Resume', environment: 'sandbox', observed: true, currentAction: '', waitingForUser: true, waitingDetail: '',
    items: steps(0, { 'straddle-setup': { entered: 2 } }), start: 'straddle-go-live', actions: launch().actions,
  });
  const { h } = await launchScreen(VIEWPORTS.tiny, false, model);
  assert.match(h.text(), /▶ Go Live/);
});

test('a problem reading progress is a warning on the screen, and the notes about the session wait under Details', rich, async () => {
  const model = { ...launch(), eventNote: 'Skipped 2 unreadable lines.', readinessSummary: [['Environment', 'Sandbox · saved login']] as const };
  const { h } = await launchScreen(VIEWPORTS.wide, false, model);
  const warning = h.find('Skipped 2')!;
  h.assertCell(warning.x, warning.y, { fg: PALETTE.warning });
  const later = ['Starting does not approve anything.', 'Environment: Sandbox · saved login'];
  for (const text of later) h.assertAbsent(text);
  h.press('d');
  for (const text of later) h.assertContains(text);
});

test('live status redacts secrets and control characters from agent and file text', () => {
  const model = launch(steps(0, {
    'straddle-setup': {
      entered: 1, record: { done: false, detail: 'Status: \x1b]0;pwn\x07blocked (sk_test_secret123)' },
      reported: { skill: 'straddle-setup', kind: 'abort', reason: 'key sk_test_\x1b[1msecret123\nfailed' } as StepProgress['reported'],
    },
  }));
  assert.doesNotMatch(JSON.stringify(model), /secret123|pwn|\\u001b|\\n/);
  assert.match(model.steps[0]!.handoff, /^reported STRADDLE_ABORT \(key .* failed\)$/);
  assert.equal(model.steps[0]!.tone, 'danger');
});

// ---------- Readiness ----------

async function readinessScreen(model = consent(), size?: ViewportSize, mono = false) {
  const { createReadinessController } = await tui();
  const answers: (ConsentChoice | null)[] = [];
  const controller = createReadinessController(model, { mono, onSelect: value => answers.push(value) });
  return { h: await draw(controller, size, mono), answers, controller };
}

test('the consent screen spells out every check, where it goes, and any warning at every size', rich, async () => {
  for (const size of EVERY_SIZE) {
    const { h } = await readinessScreen(consent(), size);
    h.assertContains('0 of 3 checks');
    h.assertContains('Download skills and run Sandbox checks'.slice(0, 32));
    h.assertContains('Esc Cancel');
    const seen = readAll(h);
    for (const { summary, target } of [DOWNLOAD, CLI, MCP]) {
      for (const word of `${summary} ${target}`.split(' ')) assert.ok(seen.includes(word), `${size.columns}×${size.rows} should show ${word}`);
    }
    for (const word of UNCONFIRMED.split(' ')) assert.ok(seen.includes(word), `${size.columns}×${size.rows} should show ${word}`);
  }
});

for (const [keys, answer] of [
  [['enter'], 'all'], [['down', 'enter'], 'download'], [['up', 'enter'], 'download'], [['space'], 'all'], [['escape'], null], [['ctrl+c'], null],
] as const) {
  test(`readiness ${keys.join(' then ')} answers ${answer} once`, rich, async () => {
    const { h, answers } = await readinessScreen();
    for (const key of [...keys, 'enter', 'escape']) h.press(key);
    assert.deepEqual(answers, [answer]);
  });
}

test('live checks move the table and meter as they finish, then take an answer', rich, async () => {
  const { h, answers, controller } = await readinessScreen(readiness({ current: 'Downloading and verifying Straddle skills…' }));
  assert.match(h.text(), /▶ Straddle skills +Checking/);
  h.assertAbsent('Enter Select');
  const filled = () => h.text().match(/█/g)?.length ?? 0;
  assert.equal(filled(), 0);
  controller.update(readiness({ completed: ['Bundle verified'], current: 'Checking Straddle CLI Sandbox access…' }));
  h.redraw();
  assert.match(h.text(), /✓ Straddle skills +Verified/);
  assert.match(h.text(), /▶ Sandbox CLI +Checking/);
  h.assertContains('1 of 3 checks');
  const third = filled();
  assert.ok(third > 0);
  controller.update(readiness({
    completed: ['Bundle verified', 'Sandbox CLI verified'], current: 'Checking managed API MCP…', failureReason: 'The account changed.',
    actions: [{ value: 'all', label: 'Retry' }, { value: 'download', label: 'Continue without it', primary: true }],
  }));
  h.redraw();
  assert.match(h.text(), /× Managed API MCP +Failed · The account changed\./);
  assert.ok(filled() > third);
  assert.match(h.text(), /▎ Continue without it/);
  h.press('enter');
  assert.deepEqual(answers, ['download']);
});

test('the check in progress stays in sight when the table is taller than the screen', rich, async () => {
  const detailRows = Array.from({ length: 12 }, (_, i) => [`Detail ${i}`, 'value'] as const);
  const { h } = await readinessScreen(readiness({
    completed: Array.from({ length: 9 }, (_, i) => `Check ${i} done`), current: 'Checking managed API MCP…', detailRows,
  }), VIEWPORTS.tiny);
  assert.match(h.text(), /▶ Managed API MCP/);
  h.assertAbsent('Detail 11');
  h.press('end');
  h.assertContains('Detail 11');
});

// ---------- Live status ----------

async function launchScreen(size?: ViewportSize, mono = false, model = launch()) {
  const { createLiveStatusController } = await tui();
  const outcomes: string[] = [];
  const controller = createLiveStatusController(model, {
    mono, detailsLines: ['Agent: Claude Code 2.1'], privacyLines: ['Nothing leaves this machine.'],
    onSelect: value => outcomes.push(`select ${value}`), onShortcut: key => outcomes.push(`shortcut ${key}`),
  });
  return { h: await draw(controller, size, mono), outcomes };
}

test('live status keeps the current step, meter, Start and Stop on screen at every size', rich, async () => {
  const reported = { skill: 'straddle-setup', kind: 'handoff', status: 'complete' } as unknown as StepProgress['reported'];
  const { h } = await launchScreen(undefined, false, launch(steps(1, { 'straddle-setup': { reported }, 'straddle-plan': { entered: 2 } })));
  h.resizeSweep(EVERY_SIZE, ({ columns, rows }) => {
    assert.match(h.text(), /█+.*1 of 5 steps/);
    assert.match(prose(h), /NOW Ready to start Plan in Claude Code WAITING ON YOU choose Start to hand over the terminal/);
    assert.match(h.text(), /▶ Plan/);
    assert.match(h.text(), /▎ Start\b/);
    assert.match(h.line(rows - 1), /Enter Select.*Esc Stop$/);
    assert.equal(prose(h).includes('2 of 6 step files opened'), columns >= 60);
    assert.equal(/Step +Handoff/.test(h.text()), columns >= 95);
  });
});

test('live status leaves out a column that has nothing to say, and Stop leaves the resume command to plain output', rich, async () => {
  const model = buildLiveStatusViewModel({
    title: 'Start Plan', environment: 'sandbox', observed: false, items: steps(1), currentAction: 'Ready', waitingForUser: false, waitingDetail: 'none',
    actions: [{ value: 'start', label: 'Start' }, { value: 'stop', label: 'Stop here (resume later with `straddle wizard resume`)' }],
  });
  const { h } = await launchScreen(VIEWPORTS.wide, false, model);
  assert.match(h.text(), /Step +File/);
  assert.match(h.text(), / Stop here$/m);
  for (const text of ['Handoff', 'Progress', 'not observable', 'WAITING ON YOU']) h.assertAbsent(text);
});

for (const [keys, outcome] of [
  [['enter'], 'select start'], [['down', 'enter'], 'select stop'], [['escape'], 'select null'], [['e'], 'shortcut e'], [['shift+e'], 'shortcut e'],
] as const) {
  test(`live status ${keys.join(' then ')} gives ${outcome} once`, rich, async () => {
    const { h, outcomes } = await launchScreen();
    for (const key of [...keys, 'enter']) h.press(key);
    assert.deepEqual(outcomes, [outcome]);
  });
}

for (const [key, title, text] of [['d', 'Details', 'Claude Code 2.1'], ['p', 'Privacy and data', 'Nothing leaves this machine.']] as const) {
  test(`${key.toUpperCase()} opens ${title} over live status and closes back to Start`, rich, async () => {
    const { h, outcomes } = await launchScreen(VIEWPORTS.compact);
    for (const close of [key, 'escape', 'enter']) {
      h.press(key);
      h.assertContains(title);
      h.assertContains(text);
      h.press('tab');
      h.press('e');
      h.press(close);
      h.assertAbsent(text);
    }
    assert.deepEqual(outcomes, []);
    h.press('enter');
    assert.deepEqual(outcomes, ['select start']);
  });
}

test('pasted text and modified letters never trigger a shortcut', rich, async () => {
  const { h, outcomes } = await launchScreen();
  h.paste('e');
  h.input('ed');
  h.press('ctrl+e');
  h.press('alt+e');
  assert.deepEqual(outcomes, []);
});

// ---------- Stop recovery ----------

async function stopScreen(model: StopRecoveryViewModel, size?: ViewportSize, mono = false, reportLines?: string[]) {
  const { createStopRecoveryController } = await tui();
  const picked: StopRecoveryActionId[] = [];
  const controller = createStopRecoveryController(model, { mono, reportLines, onSelect: action => picked.push(action) });
  return { h: await draw(controller, size, mono), picked };
}

const planChanged = steps(1, { 'straddle-plan': { record: { done: false, detail: 'the plan changed after you approved it' } } });
const accountMismatch = { kind: 'account-conflict', detail: 'Verified account access (Embed) differs from Direct.', retryable: true } as const;
const liveKey = straddleConfiguration({ STRADDLE_API_KEY: 'sk_live_fixture_key', STRADDLE_ENVIRONMENT: 'sandbox' });
const STOPS: Record<string, { readonly view: () => StopRecoveryViewModel; readonly headline: RegExp; readonly fix?: RegExp; readonly first: string }> = {
  'expired auth (401)': {
    view: expiredAuth, headline: /connection expired or unauthorized/, fix: /Sign in to Straddle Sandbox again/, first: 'Reconnect Sandbox and retry Setup',
  },
  'denied access (403)': {
    view: () => stopView({ setupReportText: setupReport('failed (403 forbidden)') }),
    headline: /rejected \(HTTP 403\)/, fix: /Check Sandbox account permissions/, first: 'Reconnect Sandbox and retry Setup',
  },
  'missing capability': {
    view: () => stopView({ setupReportText: 'Status: blocked (no permitted route (Straddle CLI))\nSetup result: blocked' }),
    headline: /No permitted route for Setup/, fix: /install the Straddle CLI/, first: 'Retry Setup',
  },
  'mismatched account': {
    view: () => stopView({ conflict: accountMismatch }), headline: /account conflict/i, fix: /straddle auth login/, first: 'Reconnect Sandbox and retry Setup',
  },
  'unsafe environment': {
    view: () => stopView({ items: steps(2), config: liveKey }), headline: /Live API key/i, fix: /Unset/, first: 'View full report',
  },
  'plan approval': {
    view: () => stopView({ receipt: receipt({ stateReason: 'plan modified' }), items: planChanged }),
    headline: /changed after approval/i, fix: /Review the plan/, first: 'Retry Plan',
  },
  complete: {
    view: () => stopView({ receipt: receipt({ state: 'completed', stateReason: 'done' }), items: steps(5) }),
    headline: /All steps complete/, first: 'View full report',
  },
};

for (const [name, { view, headline, fix, first }] of Object.entries(STOPS)) {
  for (const size of [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium]) {
    test(`${name} at ${size.columns}×${size.rows} shows what happened and what to press, and the report leads with the fix`, rich, async () => {
      const model = view();
      const { h, picked } = await stopScreen(model, size, false, ['Report line']);
      const shows = (seen: string, text: string) => {
        for (const word of text.split(' ')) assert.ok(seen.includes(word), `${size.columns}×${size.rows} should show ${word} of ${text}`);
      };
      assert.match(prose(h), headline);
      assert.ok(h.contains(`▎ ${first.slice(0, 24)}`), h.text());
      assert.match(h.line(size.rows - 1), fix ? /Esc Stop$/ : /Esc Exit$/);
      if (size.rows >= 24) assert.match(h.text(), fix ? /Stop here +Esc$/m : /Exit +Esc$/m);

      const seen = readAll(h);
      if (fix) shows(seen, model.summary);
      if (model.signInTarget) shows(seen, model.signInTarget);
      assert.equal(/SIGN IN/.test(seen), model.signInTarget !== undefined);
      assert.doesNotMatch(seen, /ACTION|RESULT|KEPT|APPROVALS|STEPS|TERMINAL|RECHECK/);

      h.press('v');
      const report = readAll(h);
      assert.match(report, /Report line/);
      if (fix) {
        assert.match(report.slice(0, report.indexOf('Report line')), fix);
        for (const item of model.recheckItems) shows(report, item);
      } else assert.doesNotMatch(report, /FIX/);
      assert.deepEqual(picked, []);
    });
  }
}

test('a stop offers Reconnect and Retry only when they can work', rich, async () => {
  const unsafe = await stopScreen(STOPS['unsafe environment']!.view());
  unsafe.h.assertAbsent('Reconnect');
  unsafe.h.press('r');
  unsafe.h.press('t');
  assert.deepEqual(unsafe.picked, []);
  const plan = await stopScreen(STOPS['plan approval']!.view());
  plan.h.assertAbsent('Reconnect');
  plan.h.press('enter');
  assert.deepEqual(plan.picked, ['retry']);
});

for (const [key, action] of [
  ['r', 'reconnect'], ['t', 'retry'], ['v', 'report'], ['l', 'log'], ['e', 'edit'], ['escape', 'stop'], ['ctrl+c', 'stop'], ['enter', 'reconnect'],
] as const) {
  test(`stop recovery ${key} picks ${action} once`, rich, async () => {
    const { h, picked } = await stopScreen(expiredAuth(), VIEWPORTS.compact);
    h.press(key);
    h.press('t');
    assert.deepEqual(picked, [action]);
  });
}

test('the report opens in place, scrolls to its end, and returns to the same choice', rich, async () => {
  const report = Array.from({ length: 60 }, (_, i) => `Report line ${i}`);
  const { h, picked } = await stopScreen(expiredAuth(), VIEWPORTS.compact, false, report);
  h.press('down');
  h.press('down');
  h.press('enter');
  h.assertContains('Run report');
  h.assertContains('Report line 0');
  h.press('t');
  h.press('end');
  h.assertContains('Report line 59');
  h.press('v');
  h.assertAbsent('Report line');
  assert.match(h.text(), /▎ View full report/);
  h.press('v');
  h.press('ctrl+c');
  assert.deepEqual(picked, ['stop']);
});

test('holding Ghostty Return opens the report without closing it, and answers only after it is let go', rich, async t => {
  const { hold, release } = ghostty(t);
  const { h, picked } = await stopScreen(expiredAuth(), VIEWPORTS.standard, false, ['Report body']);
  h.press('down');
  h.press('down');
  hold(h);
  h.assertContains('Report body');
  release(h);
  hold(h);
  h.assertAbsent('Report body');
  release(h);
  h.press('up');
  hold(h);
  assert.deepEqual(picked, []);
  release(h);
  await Promise.resolve();
  assert.deepEqual(picked, ['retry']);
});

test('a terminal too small to show the stop can only stop, and gives the choice back when it grows', rich, async () => {
  const { h, picked } = await stopScreen(expiredAuth());
  h.press('down');
  h.resize(36, 8);
  h.assertContains('Resize to 40×12');
  h.assertContains('Esc Stop');
  for (const key of ['enter', 'r', 'down']) h.press(key);
  assert.deepEqual(picked, []);
  h.resize(80, 24);
  assert.match(h.text(), /▎ Retry Setup/);
  h.resize(36, 8);
  h.press('escape');
  assert.deepEqual(picked, ['stop']);
});

test('hostile text cannot break the layout, and the last character before the scrollbar is never lost', rich, async () => {
  const path = `/work/${'x'.repeat(44)}/${'漢'.repeat(12)}/end.ts`;
  const model = { ...expiredAuth(), summary: `\x1b[2J\x1b]0;pwn\x07Stopped\r\nin ${'word '.repeat(30)}LASTWORD`, changedFiles: [path] };
  const { h } = await stopScreen(model, VIEWPORTS.compact);
  const seen = readAll(h);
  assert.doesNotMatch(seen, /pwn|\x1b/);
  assert.match(seen, /LASTWORD/);
  const joined = seen.replace(/\s/g, '');
  assert.ok(joined.includes('x'.repeat(40)) && joined.includes('/end.ts'), seen);
  for (let i = 0; i < 40; i++) h.press('pageup');
  // Every row of a paragraph ends before the scrollbar, one column in from the margin.
  for (let y = 0; y < h.rows(); y++) {
    if (h.cell(57, y).text !== '┃') continue;
    assert.match(h.line(y).slice(0, 57), /\S/);
  }
});

// ---------- Answer revision ----------

const START: DraftSnapshot = {
  language: 'TypeScript', framework: 'Next.js', sdkSource: 'detected',
  answers: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint', client: 'claude', mode: 'auto' },
};

function draft() {
  let current = START;
  const calls: string[] = [];
  const field = (key: Exclude<RevisionFieldKey, 'context'>, index: number, label: string, values?: readonly string[]) => ({
    key, index, label, valueLabel: String(current.answers[key]), currentValue: current.answers[key], changed: current.answers[key] !== START.answers[key],
    ...(values ? { options: values.map(value => ({ value, label: `Use ${value}` })) } : {}),
  });
  const getModel = (): RevisionViewModel => ({
    title: 'Change answers', environment: 'sandbox', dirty: current !== START, privacyLines: ['Nothing leaves this machine.'],
    rows: [
      field('products', 1, 'Products', ['charges', 'payouts', 'charges and payouts']),
      field('integrationType', 2, 'Business model', ['direct', 'SaaS', 'marketplace']),
      field('sdk', 3, 'SDK', ['TypeScript', 'Python']),
      field('notificationPath', 4, 'Payment updates', ['webhook endpoint', 'FIFO endpoint']),
      {
        key: 'context', index: 5, label: 'Language or framework', valueLabel: `${current.language} · ${current.framework}`,
        changed: current.language !== START.language || current.framework !== START.framework,
      },
      field('client', 6, 'Coding agent'),
      field('mode', 7, 'Handoff', ['auto', 'manual']),
    ],
    impact: computeRevisionImpact({ initial: START, current, context: { language: { value: 'TypeScript', source: 'detected' } } }),
    contextEditor: { language: current.language, framework: current.framework, languages: ['TypeScript', 'Python', 'Go'] },
  });
  return {
    calls, getModel,
    onApplyChoice(key: RevisionFieldKey, value: string) {
      calls.push(`${key}=${value}`);
      current = { ...current, answers: { ...current.answers, [key]: value } };
    },
    onApplyContext(language: string, framework: string) {
      calls.push(`context=${language}/${framework}`);
      current = { ...current, language, framework };
    },
    onDelegate(key: RevisionFieldKey) { calls.push(`delegate ${key}`); },
    onRevert() {
      calls.push('revert');
      current = START;
    },
    onDone() { calls.push('done'); },
  };
}

async function revision(size?: ViewportSize, mono = false) {
  const { createAnswerRevisionController } = await tui();
  const state = draft();
  return { h: await draw(createAnswerRevisionController({ ...state, mono }), size, mono), calls: state.calls };
}

test('choosing an answer updates the table and the inspector beside it', rich, async () => {
  const { h, calls } = await revision(VIEWPORTS.medium);
  h.assertContains('Inspector · No changes');
  h.assertContains('Esc Done');
  h.press('enter');
  h.assertContains('Use charges and payouts');
  h.press('down');
  h.press('down');
  h.press('enter');
  assert.deepEqual(calls, ['products=charges and payouts']);
  assert.match(h.text(), /1 +Products +charges and payouts +Edited/);
  h.assertContains('Inspector · 1 changed · 1 follow-up');
  assert.match(h.text(), /CHANGED/);
  assert.match(prose(h), /Products: Charges → Charges/);
  assert.match(h.text(), /FOLLOW-UP/);
});

test('Esc leaves a field alone, reverts edits while there are any, then finishes', rich, async () => {
  const { h, calls } = await revision();
  h.press('2');
  h.press('down');
  h.press('escape');
  assert.deepEqual(calls, []);
  h.press('2');
  h.press('down');
  h.press('enter');
  h.assertContains('Edited');
  const revert = h.find('Esc Revert')!;
  h.assertCell(revert.x, revert.y, { fg: PALETTE.warning });
  h.press('escape');
  h.assertAbsent('Edited');
  h.assertContains('Esc Done');
  h.press('escape');
  h.press('escape');
  assert.deepEqual(calls, ['integrationType=SaaS', 'revert', 'done']);
});

test('Ctrl+C drops edits that were never confirmed, and D keeps them', rich, async () => {
  for (const [key, expected] of [['ctrl+c', ['mode=manual', 'revert', 'done']], ['d', ['mode=manual', 'done']]] as const) {
    const { h, calls } = await revision();
    for (const press of ['7', 'down', 'enter', key]) h.press(press);
    assert.deepEqual(calls, expected);
  }
});

test('Done editing can be reached with Tab, and keeps the focus through a terminal that was too small', rich, async () => {
  const { h, calls } = await revision(VIEWPORTS.tiny);
  h.press('tab');
  h.resize(36, 8);
  h.resize(40, 12);
  h.press('enter');
  assert.deepEqual(calls, ['done']);
});

test('a framework-only edit keeps an unknown language', rich, async () => {
  const { createAnswerRevisionController } = await tui();
  const state = draft();
  const model = state.getModel();
  const h = await draw(createAnswerRevisionController({
    ...state, getModel: () => ({ ...model, contextEditor: { ...model.contextEditor!, language: 'unknown' } }),
  }));
  h.press('5');
  h.press('tab');
  h.press('ctrl+u');
  h.type('Custom');
  h.press('enter');
  assert.deepEqual(state.calls, ['context=unknown/Custom']);
});

test('language and framework are edited together, and a blank framework keeps the current one', rich, async () => {
  const { h, calls } = await revision(VIEWPORTS.tiny);
  h.press('5');
  h.press('down');
  h.press('enter');
  assert.deepEqual(calls, []);
  h.press('ctrl+u');
  h.type('Djan');
  h.paste('go\x1b[31m');
  h.press('enter');
  h.press('5');
  h.press('tab');
  h.press('ctrl+u');
  h.press('enter');
  assert.deepEqual(calls, ['context=Python/Django', 'context=Python/Django']);
  assert.match(h.text(), /5 +Language or fr.*Python/);
});

test('an answer without choices of its own is handed back to the caller', rich, async () => {
  const { h, calls } = await revision();
  h.press('6');
  h.press('enter');
  assert.deepEqual(calls, ['delegate client']);
});

test('F7 opens the inspector below 96 columns, and growing the terminal swaps it for the pane', rich, async () => {
  const { h, calls } = await revision(VIEWPORTS.compact);
  for (const key of ['1', 'down', 'enter']) h.press(key);
  h.assertContains('1 changed');
  h.assertAbsent('CHANGED');
  h.press('f7');
  h.assertContains('CHANGED');
  h.press('3');
  h.press('d');
  h.assertAbsent('Use Python');
  h.press('f7');
  h.assertAbsent('CHANGED');
  assert.deepEqual(calls, ['products=payouts']);

  h.press('f7');
  for (let i = 0; i < 6; i++) {
    h.resize(160, 46);
    h.assertContains('Inspector · 1 changed');
    h.assertAbsent('Esc Close');
    h.resize(40, 12);
    h.assertAbsent('Esc Close');
    h.press('f7');
    h.assertContains('Esc Close');
  }
  h.press('escape');
  h.press('3');
  h.resize(160, 46);
  h.assertContains('Use Python');
  h.press('enter');
  assert.deepEqual(calls, ['products=payouts', 'sdk=TypeScript']);
});

test('an open field survives resizing below the minimum and back', rich, async () => {
  const { h, calls } = await revision();
  h.press('1');
  h.press('down');
  h.resizeSweep([{ columns: 36, rows: 8 }, VIEWPORTS.wide, { columns: 36, rows: 8 }, VIEWPORTS.tiny], ({ columns }) => {
    if (columns >= 40) h.assertContains('Use payouts');
  });
  h.press('enter');
  assert.deepEqual(calls, ['products=payouts']);
  h.press('2');
  h.assertContains('Use SaaS');
});

test('holding Ghostty Return opens a field but does not apply or reopen it', rich, async t => {
  const { hold, release } = ghostty(t);
  const { h, calls } = await revision();
  hold(h);
  h.assertContains('Use payouts');
  release(h);
  h.press('down');
  hold(h);
  assert.deepEqual(calls, ['products=payouts']);
  h.assertAbsent('Use payouts');
});

test('clicking a choice applies it', rich, async () => {
  const { h, calls } = await revision();
  h.press('3');
  const at = h.find('Use Python')!;
  h.click(at.x, at.y);
  assert.deepEqual(calls, ['sdk=Python']);
  h.assertAbsent('Use Python');
});

// ---------- Pickers ----------

type HandoffMode = 'auto' | 'manual';
const modes: JourneyPickerViewModel<HandoffMode | null> = {
  title: 'How do you want to run the setup?', environment: 'sandbox', nestedAgent: 'claude', defaultIndex: 1,
  options: [
    { value: 'auto', label: 'Launch agent' },
    { value: 'manual', label: 'Use existing session' },
    { value: null, label: 'Cancel' },
  ],
  shortcuts: [{ key: 'b', label: 'Back to draft' }], privacyLines: ['Nothing leaves this machine.'],
};
const agents: JourneyPickerViewModel<string> = {
  title: 'Choose your coding agent', environment: 'production', defaultIndex: 0,
  options: Array.from({ length: 9 }, (_, i) => ({ value: `agent-${i}`, label: `Agent ${i}`, tag: i ? 'Set up' : 'Ready', detail: `Detail of agent ${i}.` })),
};

async function picker<T>(model: JourneyPickerViewModel<T>, size?: ViewportSize, mono = false) {
  const { createPickerController } = await tui();
  const outcomes: unknown[] = [];
  const controller = createPickerController(model, { mono, onSelect: value => outcomes.push(value), onShortcut: key => outcomes.push(`shortcut ${key}`) });
  return { h: await draw(controller, size, mono), outcomes };
}

test('a nested run explains itself and starts on handing off to the current session at every size', rich, async () => {
  for (const size of EVERY_SIZE) {
    const { h, outcomes } = await picker(modes, size);
    assert.match(prose(h), /How do you want to run the setup\?/);
    assert.match(prose(h), /Wizard is running inside Claude Code\./);
    assert.match(h.text(), /▎ Use existing session/);
    h.press('enter');
    assert.deepEqual(outcomes, ['manual']);
  }
});

test('the mode picker takes the other choices, B for back and P for privacy', rich, async () => {
  for (const [keys, outcome] of [[['up', 'enter'], 'auto'], [['down', 'enter'], null], [['escape'], null], [['b'], 'shortcut b']] as const) {
    const { h, outcomes } = await picker(modes);
    h.press('p');
    h.assertContains('Nothing leaves this machine.');
    h.press('escape');
    for (const key of keys) h.press(key);
    assert.deepEqual(outcomes, [outcome]);
  }
});

test('a long agent list keeps the highlighted agent and its detail in sight', rich, async () => {
  for (const size of [VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard]) {
    const { h, outcomes } = await picker(agents, size);
    for (let i = 0; i < 9; i++) {
      h.assertContains(`▎ Agent ${i} (${i ? 'Set up' : 'Ready'})`);
      h.assertContains(`Detail of agent ${i}.`);
      h.press('down');
    }
    h.assertContains('▎ Agent 0');
    h.press('up');
    h.press('enter');
    assert.deepEqual(outcomes, ['agent-8']);
    assert.match(h.line(0), /PROD.*read-only/);
  }
});

// ---------- Theme ----------

const EVERY_SCREEN: readonly [string, (mono: boolean) => Promise<{ readonly h: FrameHarness }>][] = [
  ['readiness', mono => readinessScreen(consent(), undefined, mono)],
  ['live status', mono => launchScreen(undefined, mono)],
  ['stop recovery', mono => stopScreen(expiredAuth(), undefined, mono, ['Report'])],
  ['answer revision', mono => revision(undefined, mono)],
  ['picker', mono => picker(modes, undefined, mono)],
];

for (const [name, open] of EVERY_SCREEN) {
  test(`${name} uses the obsidian surfaces, and no color at all under NO_COLOR`, rich, async () => {
    const { h } = await open(false);
    const seen = new Set<unknown>();
    for (let y = 0; y < h.rows(); y++) for (const { fg, bg } of h.rowCells(y)) seen.add(fg).add(bg);
    for (const color of BANNED_COLORS) assert.ok(!seen.has(color), `${color} is banned`);
    for (const color of [PALETTE.well, PALETTE.canvas, PALETTE.chosen]) assert.ok(seen.has(color), `${color} should be used`);

    const mono = (await open(true)).h;
    mono.resizeSweep([{ columns: 36, rows: 8 }, ...EVERY_SIZE], () => mono.assertMonoClean());
    for (const key of ['d', 'v', 'p', '1', 'f7']) {
      mono.press(key);
      mono.assertMonoClean();
    }
  });
}

// ---------- Real streams ----------

function streams(t: TestContext) {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: '' };
  t.after(() => { process.env = env; });
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, setRawMode(raw: boolean) {
      modes.push(raw);
      this.isRaw = raw;
    },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let bytes = '';
  output.on('data', chunk => { bytes += chunk; });
  const listeners = input.listenerCount('data');
  return {
    input, output,
    async see(text: string) { while (!bytes.includes(text)) await once(output, 'data', { signal: t.signal }); },
    assertReleased() {
      assert.ok(modes.includes(true), 'raw mode should have been on');
      assert.equal(input.isRaw, false);
      assert.equal(input.listenerCount('data'), listeners);
      assert.equal(output.listenerCount('resize'), 0);
      assert.ok(bytes.includes('\x1b[?1049l'), 'the alternate screen should be left');
    },
  };
}

test('live status owns raw mode while it asks and gives it back, without the keys typed ahead', rich, async t => {
  const { runLiveStatusTui } = await tui();
  const io = streams(t);
  const answer = runLiveStatusTui(launch(), io);
  await io.see('Ready to start Plan');
  assert.equal(io.input.isRaw, true);
  io.input.write('\r');
  io.input.write('rm -rf\r');
  assert.deepEqual(await answer, { kind: 'select', value: 'start' });
  io.assertReleased();
  assert.equal(io.input.read(), null);
});

test('live checks redraw, report one cancel, and give the terminal back when stopped', rich, async t => {
  const { startLiveReadinessTui } = await tui();
  const io = streams(t);
  let cancels = 0;
  const live = startLiveReadinessTui(readiness({ current: 'Downloading and verifying Straddle skills…' }), { ...io, onCancel: () => { cancels++; } });
  await io.see('0 of 3 checks');
  live.update(readiness({ completed: ['Bundle verified'], current: 'Checking Straddle CLI Sandbox access…' }));
  await io.see('Verified');
  assert.equal(cancels, 0);
  io.input.write('\x1b');
  await io.see('Cancelling…');
  io.input.write('\x1b');
  assert.equal(io.input.isRaw, true);
  await live.stop();
  await live.stop();
  assert.equal(cancels, 1);
  io.assertReleased();
});

test('an aborted signal cancels each prompt and gives the terminal back', rich, async t => {
  const { runReadinessPromptTui, runStopRecoveryTui, runAnswerRevisionTui, runPickerTui } = await tui();
  const io = streams(t);
  const run = async <T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const abort = new AbortController();
    const answer = start(abort.signal);
    assert.equal(io.input.isRaw, true);
    abort.abort();
    const value = await answer;
    io.assertReleased();
    return value;
  };
  assert.equal(await run(signal => runReadinessPromptTui(consent(), { ...io, signal })), null);
  assert.equal(await run(signal => runStopRecoveryTui(expiredAuth(), { ...io, signal })), 'stop');
  assert.deepEqual(await run(signal => runAnswerRevisionTui({ ...draft(), ...io, signal })), { kind: 'done' });
  assert.deepEqual(await run(signal => runPickerTui(modes, { ...io, signal })), { kind: 'select', value: null });
  assert.equal(await runReadinessPromptTui(consent(), { ...io, signal: AbortSignal.abort() }), null);
});

test('Ctrl+C with key releases cancels without marking the process as interrupted', rich, async t => {
  const { startLiveReadinessTui, runStopRecoveryTui } = await tui();
  const { exitCode } = process;
  const io = streams(t);
  let cancels = 0;
  const live = startLiveReadinessTui(readiness(), { ...io, onCancel: () => { cancels++; } });
  await io.see('0 of 3 checks');
  io.input.write('\x1b[99;5u');
  io.input.write('\x1b[99;5:3u');
  await live.stop();
  assert.equal(cancels, 1);
  assert.equal(process.exitCode, exitCode);
  io.assertReleased();
  const answer = runStopRecoveryTui(expiredAuth(), io);
  io.input.write('\x1b[99;5u');
  assert.equal(await answer, 'stop');
  io.assertReleased();
});
