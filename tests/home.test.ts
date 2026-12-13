import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { runHome } from '../src/home.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { Numbered, type Action, type View } from '../src/workspace-screen.ts';

function directory(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'wizard-home-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

type Step = string | { type: string } | ((view: View) => Step);

async function visit(cwd: string, steps: Step[], env: NodeJS.ProcessEnv = {}) {
  const commands: string[][] = [];
  const questions: string[] = [];
  const screens: string[] = [];
  const code = await runHome({
    cwd, env,
    async show(view) {
      const items = view.items ?? [];
      screens.push([view.title, view.project, view.notice, ...view.lines ?? [], ...items.flatMap(i => [i.label, i.hint])].join('\n'));
      let step = steps.shift();
      while (typeof step === 'function') step = step(view);
      assert.ok(step, `Unexpected screen: ${screens.at(-1)}`);
      if (step === 'Back') return { kind: 'back' };
      if (step === 'Ctrl+K') return { kind: 'find' };
      if (typeof step !== 'string') return { kind: 'input', value: step.type };
      const index = items.findIndex(item => item.label.startsWith(step));
      assert.notEqual(index, -1, `Missing ${step} on ${screens.at(-1)}`);
      return { kind: 'choose', index };
    },
    async ask(question, client) {
      questions.push(`${client}: ${question}`);
      return 'Payment holds delay funding.\nhttps://docs.straddle.com/guides/payments/statuses';
    },
    async run(args) { commands.push(args); },
  });
  assert.equal(code, 0);
  assert.deepEqual(steps, []);
  return { screens, commands, questions };
}

test('Home asks a sentence as public text, keeps follow-ups in context and does not start a command', async t => {
  const cwd = directory(t);
  const { questions, commands, screens } = await visit(cwd, [
    { type: 'wizard add webhooks; how do holds work?' }, 'Codex', { type: 'How long?' }, { type: '' }, 'Exit',
  ]);
  assert.equal(questions[0], 'codex: wizard add webhooks; how do holds work?');
  assert.match(questions[1]!, /how do holds work\?[\s\S]+How long\?/);
  assert.deepEqual(commands, []);
  assert.match(screens[1]!, /Public docs[\s\S]*No project or account access/);
  assert.match(screens[2]!, /Payment holds delay funding/);
  assert.deepEqual(readdirSync(cwd), []);
});

test('apparent keys and payment IDs require a new question before choosing an agent', async t => {
  const cwd = directory(t);
  for (const value of ['sk_abc', 'pk_abc', 'rk_abc', 'whsec_abc', 'STRADDLE_API_KEY=test', 'chg_abc', 'pay_123', 'payout_123', '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e']) {
    const { questions, screens } = await visit(cwd, [{ type: `Check ${value}` }, { type: 'What are holds?' }, 'Codex', { type: '' }, 'Exit']);
    assert.match(screens[1]!, /credential or payment ID/);
    assert.deepEqual(questions, ['codex: What are holds?']);
    assert.ok(!screens.join('').includes(value));
  }
});

test('Build and Manage dispatch direct commands only after approving the directory', async t => {
  const cwd = directory(t);
  for (const [path, command] of [
    [['Build', 'Start a new integration'], ['integration']],
    [['Build', 'Migrate'], ['migrate']],
    [['Build', 'Adopt'], ['adopt']],
    [['Build', 'Implement an approved plan'], ['integrate']],
    [['Manage', 'Resume'], ['resume']],
    [['Manage', 'Add a capability', 'Add webhooks'], ['add', 'webhooks']],
    [['Manage', 'Upgrade'], ['upgrade']],
    [['Manage', 'Audit an integration'], ['audit']],
    [['Manage', 'Review payment'], ['review', '--base', 'HEAD^']],
    [['Manage', 'PR summary'], ['summary']],
    [['Manage', 'Session log'], ['log']],
  ] as const) {
    const { commands, screens } = await visit(cwd, [...path, ...(command[0] === 'review' ? [{ type: '' }] : []), 'Inspect', 'Exit']);
    assert.deepEqual(commands, [[...command, '--dir', cwd]]);
    assert.match(screens.at(-2)!, /Inspect this project\?[\s\S]*review the plan before any code changes/);
    assert.ok(screens.at(-2)!.includes(cwd));
  }
});

test('seven offline guides show evidence and source links without selecting a project', async t => {
  const cwd = directory(t);
  for (const [index, slug] of ['reconcile-payments', 'payment-progress', 'returns', 'identity-review', 'expiring-paykeys', 'account-cash-flow', 'investigate-data'].entries()) {
    const { screens, commands } = await visit(cwd, ['Investigate', view => view.items![index]!.label, 'Back', 'Back', 'Exit']);
    assert.ok(screens[2]!.includes(`https://docs.straddle.com/playbooks/${slug}`));
    assert.match(screens[2]!, /evidence/i);
    assert.deepEqual(commands, []);
  }
});

test('Developer tools distinguish account checks from local setup and project skills', async t => {
  const cwd = directory(t);
  const { commands, screens } = await visit(cwd, [
    'Developer tools', 'Diagnostics', 'Back', 'Developer tools', 'Add MCP', 'Developer tools', 'List skills',
    'Developer tools', 'Run a skill', 'Enter a skill name', { type: 'straddle-setup' }, 'Inspect', 'Exit',
  ]);
  assert.match(screens[2]!, /verifies configured Straddle credentials with Straddle/);
  assert.deepEqual(commands, [['mcp', 'add'], ['skill', 'list'], ['skill', 'straddle-setup', '--dir', cwd]]);
});

test('Find explains matches and offers Ask or Browse without running a guess', async t => {
  const cwd = directory(t);
  const { commands, screens } = await visit(cwd, [
    'Ctrl+K', { type: 'webhook' }, 'Add webhooks', 'Inspect', 'Find an action', { type: 'zzzzqqzz' }, 'Browse', 'Exit',
  ]);
  assert.match(screens[2]!, /Understand webhook events/);
  assert.match(screens[2]!, /docs.straddle.com\/webhooks/);
  assert.match(screens[2]!, /wizard add webhooks[\s\S]*Requires:[\s\S]*Effects:[\s\S]*Approval:/);
  assert.match(screens.at(-2)!, /zzzzqqzz[\s\S]*Ask[\s\S]*Browse/);
  assert.deepEqual(commands, [['add', 'webhooks', '--dir', cwd]]);
});

test('only a selected project shows progress, including finished and unreadable receipts, without repair', async t => {
  const cwd = directory(t);
  const project = directory(t);
  const saved = newReceipt({ repo: project, program: 'setup', pid: process.pid });
  saved.context.providers = [];
  saveReceipt(saved);
  for (const state of ['ready', 'completed', 'invalid']) {
    if (state === 'completed') {
      saved.state = 'completed';
      saveReceipt(saved);
      writeFileSync(join(project, 'straddle-setup.md'), '# Setup\n\nStatus: complete\nEnvironment: sandbox\n');
    } else if (state === 'invalid') writeFileSync(receiptPath(project), 'broken');
    const before = readFileSync(receiptPath(project));
    const { screens, commands } = await visit(cwd, [
      'Select project', 'Choose another directory', { type: project }, 'Inspect',
      ...(state === 'invalid' ? [] : [state === 'ready' ? 'Continue' : 'Finished']), 'Switch', 'Clear', 'Exit',
    ]);
    assert.match(screens[0]!, /No project selected[\s\S]*No account access/);
    assert.ok(screens[4]!.includes(basename(project)));
    assert.match(screens[4]!, state === 'invalid' ? /receipt.*unreadable/i : state === 'ready' ? /Setup ▶/ : /Setup ✓/);
    assert.match(screens.at(-1)!, /No project selected/);
    assert.deepEqual(commands, state === 'invalid' ? [] : [['resume', '--dir', project]]);
    assert.deepEqual(readFileSync(receiptPath(project)), before);
  }
});

test('numbered Home accepts a number or a question, but a paste cannot submit it', async t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const numbered = new Numbered();
  t.after(() => { numbered.release(); Object.defineProperty(process, 'stdin', original); });
  const output = t.mock.method(process.stdout, 'write', () => true);
  const actions: Action[] = [];
  const page = {
    kind: 'home' as const, title: 'Straddle Wizard', project: 'No project selected', stack: '', lines: [], index: 0,
    items: [{ label: 'Ask' }, { label: 'Build an integration' }],
    home: { draft: '', placeholder: '', suggest: () => ({}) },
  };
  const open = () => numbered.show(page, action => actions.push(action));
  open();
  assert.match(output.mock.calls.map(c => c.arguments[0]).join(''), /1\) Ask[\s\S]*2\) Build an integration/);
  input.write('2');
  input.write('\r');
  open();
  input.write('\x1b[200~How do holds work?\r\x1b[201~');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
  input.write('\r');
  assert.deepEqual(actions.at(-1), { kind: 'input', value: 'How do holds work?' });
  open();
  input.write('draft');
  input.write('\x1b');
  assert.equal(actions.length, 2);
  input.write('\x1b');
  assert.deepEqual(actions.at(-1), { kind: 'back' });
});
