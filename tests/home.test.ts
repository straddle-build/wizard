import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { runHome } from '../src/home.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { Numbered, type Action, type View } from '../src/workspace-screen.ts';
import { ASK_STREAM, CLI, ROOT, guard, writeFiles } from './helpers.ts';

function directory(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'wizard-home-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

async function interactive(cwd: string, args: string[], steps: [RegExp, string | (() => string)][], options: {
  columns?: number; isolated?: boolean; env?: NodeJS.ProcessEnv; exitCode?: number;
} = {}) {
  const tty = `data:text/javascript,${encodeURIComponent(`
    Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
    Object.assign(process.stdout, { isTTY: true, columns: ${options.columns ?? 80}, rows: 24 });
  `)}`;
  const isolate = options.isolated ? ['--permission', `--allow-fs-read=${ROOT}`, '--import', guard] : [];
  const child = spawn(process.execPath, [...isolate, CLI, ...args], {
    cwd, timeout: 8000,
    env: { PATH: '', HOME: cwd, TERM: 'xterm-256color', NODE_OPTIONS: `--import=${tty}`, NO_COLOR: '1', STRADDLE_WIZARD_OFFLINE: '1', ...options.env },
  });
  let output = '';
  let current = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    current += chunk;
    if (steps[0]?.[0].test(stripAnsi(current))) {
      const input = steps.shift()![1];
      child.stdin.write(typeof input === 'string' ? input : input());
      current = '';
    }
  });
  const [code] = await once(child, 'close');
  assert.equal(code, options.exitCode ?? 0, output);
  assert.deepEqual(steps, [], output);
  return stripAnsi(output);
}

test('opening Home and typing do not read the directory, start a process, check credentials or access the network', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  for (const client of ['claude', 'codex']) {
    writeFileSync(join(bin, client), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(bin, 'started'))}, '');\n`, { mode: 0o755 });
  }
  writeFiles(cwd, { 'package.json': 'poisoned', '.straddle-wizard/receipt.json': 'broken' });
  for (const args of [[], ['--plain'], ['--preview']]) {
    const text = await interactive(cwd, args, [
      [/No account access[\s\S]*(?:Ctrl\+K|0 Exit:)/, 'webhook'],
      [/webhook/i, '\x1b'],
      [/(?:Try "How|0 Exit:)/, '\x1b'],
    ], { isolated: true, env: { PATH: bin, STRADDLE_API_KEY: 'sk_test_secret_12345' } });
    assert.match(text, /No project selected/);
    assert.match(text, /Build an integration[\s\S]*Manage an integration[\s\S]*Investigate payments[\s\S]*Developer tools/);
    assert.doesNotMatch(text, /sk_test_|broken|poisoned|Review your project|connected/i);
    assert.equal(readFileSync(receiptPath(cwd), 'utf8'), 'broken');
    assert.deepEqual(readdirSync(bin).sort(), ['claude', 'codex']);
  }
});

test('plain and small terminals accept questions and open offline playbooks by number without a project', async t => {
  for (const args of [[], ['--plain']]) {
    const cwd = directory(t);
    const output = await interactive(cwd, args, [
      [/0 Exit:/, '1'], [/1/, '\r'], [/Ask about public docs[\s\S]*> /, '\x03'],
      [/0 Exit:/, '4'], [/4/, '\r'], [/Choose \[1\]/, '\r'],
      [/Enter to return:/, '\r'], [/Choose \[1\]/, '\x1b'],
      [/0 Exit:/, 'How do holds work?'], [/holds work\?/, '\r'],
      [/Choose \[1\]/, '\r'], [/No local agent is ready[\s\S]*Enter to return:/, '\r'],
      [/0 Exit:[\s\S]*holds work\?/, '\x1b'], [/0 Exit:/, '\x1b'],
    ], { columns: args.length ? 80 : 32 });
    assert.match(output, /1\) Ask about public docs/);
    assert.match(output, /docs\.straddle\.com\/playbooks\/reconcile-payments/);
    assert.match(output, /Choose an agent[\s\S]*No local agent is ready[\s\S]*docs\.straddle\.com/);
    assert.doesNotMatch(output, /Ask a follow-up/);
    assert.deepEqual(readdirSync(cwd), []);
  }
});

test('Home lets Esc or Ctrl+C cancel verification without showing a partial answer or exiting', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
if (process.argv[2] === 'auth') console.log('{"loggedIn":true}');
else if (process.argv[2] === '--help') console.log('--no-session-persistence --restricted --setting-sources --strict-mcp-config --mcp-config --tools --disable-slash-commands --permission-mode --permission-prompts --allowedTools --settings --output-format --include-partial-messages --append-system-prompt[-file]');
else { ${ASK_STREAM} guideAnswer('Partial answer from Docs.'); setTimeout(() => {}, 5000); }
`, { mode: 0o755 });
  let rich = Number.parseInt(process.versions.node) >= 24;
  try { import.meta.resolve('tui'); } catch { rich = false; }
  for (const [args, key] of [[[], '\x1b'], [['--plain'], '\x03']] as const) {
    const tui = rich && !args.length;
    const output = await interactive(cwd, [...args], [
      [/Ctrl\+K|0 Exit:/, 'What is FIFO?'], [/FIFO\?/, '\r'],
      [/Open in your agent[\s\S]*(?:Esc Back|Choose \[1\])/, '\r'],
      [tui ? /Checking sources/ : /Esc Back/, key],
      [/Ctrl\+K|0 Exit:/, '\x1b'], [/Try "How|0 Exit:/, '\x1b'],
    ], { env: { PATH: bin, STRADDLE_WIZARD_BUNDLE: bundle } });
    if (tui) assert.match(output, /… Ask about public docs/);
    assert.doesNotMatch(output, /Partial answer|Ask a follow-up|docs\.straddle\.com\/webhooks|guides\/overview/);
  }
});

test('Home still runs discovery when the startup directory disappears', { skip: process.platform === 'win32' }, async t => {
  const cwd = directory(t);
  const output = await interactive(cwd, ['--plain'], [
    [/0 Exit:/, () => { rmdirSync(cwd); return '\x0b'; }],
    [/Find an action[\s\S]*> /, 'agent-context'], [/agent-context/, '\r'],
    [/Discover Wizard actions[\s\S]*Choose \[1\]/, '\r'], [/0 Exit:/, '\x1b'],
  ]);
  assert.match(output, /supports \d+ actions/);
  assert.doesNotMatch(output, /Could not start Wizard|ENOENT/);
});

test('a project task does not start elsewhere after the selected directory disappears', { skip: process.platform === 'win32' }, async t => {
  const cwd = directory(t);
  await interactive(cwd, ['--plain'], [
    [/0 Exit:/, '7'], [/7/, '\r'], [/Inspect this project\?[\s\S]*Choose \[1\]/, '\r'],
    [/Switch or clear project[\s\S]*0 Exit:/, () => { rmdirSync(cwd); return '2'; }], [/2/, '\r'], [/Choose \[1\]/, '\r'],
    [/Could not start Wizard: \S+ is not a directory\.[\s\S]*0 Exit:/, '\x1b'],
  ]);
});

test('starting an integration at a monorepo root asks which workspace app to use', async t => {
  const cwd = directory(t);
  writeFiles(cwd, {
    'package.json': '{"private":true,"workspaces":["apps/*"]}',
    'apps/api/package.json': '{"dependencies":{"express":"5.0.0"}}',
    'apps/web/package.json': '{"dependencies":{"next":"15.0.0"}}',
  });
  const output = await interactive(cwd, ['--plain'], [
    [/0 Exit:/, '2'], [/2/, '\r'], [/Choose \[1\]/, '\r'], [/Inspect this project\?[\s\S]*Choose \[1\]/, '\r'],
    [/Which workspace app should I work in\?[\s\S]*Cancel[\s\S]*Choose/, '\x1b'],
    [/Switch or clear project[\s\S]*0 Exit:/, '\x1b'],
  ]);
  assert.match(output, /1\) apps\/api[\s\S]*2\) apps\/web/);
  assert.deepEqual(readdirSync(cwd).sort(), ['apps', 'package.json']);
});

test('selecting a project runs integration and returns to the selected project after cancellation', async t => {
  const cwd = directory(t);
  const project = directory(t);
  writeFileSync(join(project, 'package.json'), '{"dependencies":{"next":"15.0.0"}}');
  const output = await interactive(cwd, ['--plain'], [
    [/0 Exit:/, '2'], [/2/, '\r'], [/Choose \[1\]/, '\r'],
    [/Choose \[1\]/, '2'], [/2/, '\r'], [/Current directory:[\s\S]*> /, project], [new RegExp(`${basename(project)}$`), '\r'],
    [/Choose \[1\]/, '\r'], [/1\) Continue[\s\S]*Choose/, '\x1b'],
    [/Switch or clear project[\s\S]*0 Exit:/, '\x1b'],
  ]);
  assert.ok(output.includes(project));
  assert.match(output, /Inspect this project\?[\s\S]*Next.js[\s\S]*Switch or clear project/);
  assert.deepEqual(readdirSync(cwd), []);
  assert.deepEqual(readdirSync(project), ['package.json']);
});

test('the return row checks current files instead of resuming from the rendered snapshot', async t => {
  const cwd = directory(t);
  const saved = newReceipt({ repo: cwd, program: 'setup', pid: process.pid });
  saved.context.providers = [];
  saveReceipt(saved);
  const output = await interactive(cwd, ['--plain'], [
    [/0 Exit:/, '7'], [/7/, '\r'], [/Choose \[1\]/, '\r'],
    [/6\) Continue[\s\S]*0 Exit:/, () => {
      writeFileSync(receiptPath(cwd), 'now unreadable');
      return '6';
    }],
    [/6/, '\r'], [/Saved receipt is unreadable[\s\S]*0 Exit:/, '\x1b'],
  ]);
  assert.match(output, /I can't read the saved Wizard receipt/);
  assert.equal(readFileSync(receiptPath(cwd), 'utf8'), 'now unreadable');
});

test('CI and dumb interactive terminals retain scripted journey prompts', async t => {
  for (const env of [{ CI: '1' }, { TERM: 'dumb' }]) {
    const output = await interactive(directory(t), [], [[/1\) Continue[\s\S]*Choose/, '\x03']], { env, exitCode: 130 });
    assert.doesNotMatch(output, /No project selected|Type a question/);
  }
});

type Step = string | { type: string } | ((view: View) => Step);

async function visit(cwd: string, steps: Step[], unanswered = 0, env: NodeJS.ProcessEnv = {}) {
  const commands: string[][] = [];
  const projects: (string | undefined)[] = [];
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
      if (questions.length <= unanswered) return { text: 'No local agent is ready.\nhttps://docs.straddle.com/guides/overview', answered: false };
      return { text: 'Payment holds delay funding.\nhttps://docs.straddle.com/guides/payments/statuses', answered: true };
    },
    async run(args, project) {
      commands.push(args);
      projects.push(project);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(steps, []);
  return { screens, commands, projects, questions };
}

test('Home asks a sentence as public text, keeps follow-ups in context and does not start a command', async t => {
  const cwd = directory(t);
  const { questions, commands, screens } = await visit(cwd, [
    { type: 'wizard add webhooks; how do holds work?' }, 'Claude Code', { type: 'How long?' }, { type: '' }, 'Exit',
  ]);
  assert.equal(questions[0], 'claude: wizard add webhooks; how do holds work?');
  assert.match(questions[1]!, /how do holds work\?[\s\S]+How long\?/);
  assert.deepEqual(commands, []);
  assert.match(screens[1]!, /Public docs[\s\S]*No project or account access/);
  assert.match(screens[2]!, /Payment holds delay funding/);
  assert.deepEqual(readdirSync(cwd), []);
});

test('Home offers explicit Open in your agent handoff for Codex and other agents with no automatic send and keeps the draft', async t => {
  const question = 'How do payment holds work?';
  const { questions, commands, screens } = await visit(directory(t), [
    { type: question }, 'Open in your agent', 'Back', view => {
      assert.equal(view.home?.draft, question);
      return 'Exit';
    },
  ]);
  assert.deepEqual(questions, []);
  assert.deepEqual(commands, []);
  assert.match(screens[2]!, /Open in your agent[\s\S]*Nothing was sent automatically[\s\S]*Use the straddle-ask skill\.[\s\S]*How do payment holds work\?/);
  assert.match(screens[2]!, /https:\/\/docs\.straddle\.com\/guides\/payments\/statuses/);
});

test('an unanswered question stays in the draft and is not kept as an answer', async t => {
  const question = 'How do holds work?';
  const { questions, screens } = await visit(directory(t), [
    { type: question }, 'Claude Code', 'Back', view => {
      assert.equal(view.home?.draft, question);
      return { type: question };
    }, 'Claude Code', { type: '' }, 'Exit',
  ], 1);
  assert.match(screens[2]!, /^Ask about public docs\n[\s\S]*No local agent is ready/);
  assert.deepEqual(questions, [`claude: ${question}`, `claude: ${question}`]);
});

test('apparent keys and payment IDs require a new question before choosing an agent', async t => {
  const cwd = directory(t);
  for (const value of ['sk_abc', 'pk_abc', 'rk_abc', 'whsec_abc', 'STRADDLE_API_KEY=test', 'chg_abc', 'pay_123', 'payout_123', '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e']) {
    const { questions, screens } = await visit(cwd, [{ type: `Check ${value}` }, { type: 'What are holds?' }, 'Claude Code', { type: '' }, 'Exit']);
    assert.match(screens[1]!, /credential or payment ID/);
    assert.deepEqual(questions, ['claude: What are holds?']);
    assert.ok(!screens.join('').includes(value));
  }
});

test('Build and Manage dispatch direct commands only after approving the directory', async t => {
  const cwd = directory(t);
  for (const [path, command] of [
    [['Build', 'Start a new integration'], ['integration']],
    [['Build', 'Migrate'], ['migrate']],
    [['Build', 'Adopt'], ['adopt']],
    [['Build', 'Check project setup'], ['setup']],
    [['Build', 'Plan an integration'], ['plan']],
    [['Build', 'Implement an approved plan'], ['integrate']],
    [['Build', 'Test in Sandbox'], ['test']],
    [['Build', 'Check production readiness'], ['go-live']],
    [['Manage', 'Resume'], ['resume']],
    [['Manage', 'Add a capability', 'Add webhooks'], ['add', 'webhooks']],
    [['Manage', 'Upgrade'], ['upgrade']],
    [['Manage', 'Audit an integration'], ['audit']],
    [['Manage', 'Review payment', { type: '' }, 'Codex'], ['review', '--base', 'HEAD^', '--client', 'codex']],
    [['Manage', 'PR summary'], ['summary']],
    [['Manage', 'Session log'], ['log']],
  ] as const) {
    const { commands, projects, screens } = await visit(cwd, [...path, 'Inspect', 'Exit']);
    assert.deepEqual(commands, [command]);
    assert.deepEqual(projects, [cwd]);
    assert.match(screens.at(-2)!, /Inspect this project\?[\s\S]*review the plan before any code changes/);
    assert.ok(screens.at(-2)!.includes(cwd));
  }
});

test('declining project inspection starts no project command', async t => {
  const { commands } = await visit(directory(t), ['Manage', 'Add a capability', 'Add webhooks', 'Back', 'Exit']);
  assert.deepEqual(commands, []);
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

test('all seven numbered payment guides stay offline with account and process access blocked', async t => {
  const steps: [RegExp, string][] = [[/0 Exit:/, '4'], [/4/, '\r']];
  for (let i = 1; i <= 7; i++) steps.push([/Choose \[1\]/, String(i)], [new RegExp(String(i)), '\r'], [/Enter to return:/, '\r']);
  steps.push([/Choose \[1\]/, '\x1b'], [/0 Exit:/, '\x1b']);
  const output = await interactive(directory(t), ['--plain'], steps, { isolated: true });
  assert.equal(output.match(/Evidence for the investigation:/g)?.length, 7);
  assert.doesNotMatch(output, /Which environment|Preview \w+ payment read/);
});

test('Find opens the Production preview without sharing a payment ID with Ask or inspecting a project', async t => {
  const cwd = directory(t);
  const { questions, commands, projects } = await visit(cwd, [
    'Ctrl+K', { type: 'check payment status' }, 'Check payment status', 'Production', 'Payout by ID',
    { type: 'pay_123' }, 'Direct', view => {
      assert.match(view.lines!.join('\n'), /Environment: PRODUCTION[\s\S]*straddle payouts get pay_123/);
      assert.equal(view.items?.[view.index!]?.label, 'Cancel');
      return 'Cancel';
    }, 'Exit',
  ], 0, { HOME: cwd, USERPROFILE: cwd });
  assert.deepEqual({ questions, commands, projects }, { questions: [], commands: [], projects: [] });
});

test('the live read is the eighth investigation, and leaving it returns to Investigate payments', async t => {
  const cwd = directory(t);
  const { commands } = await visit(cwd, [
    'Investigate', view => {
      assert.equal(view.items!.length, 8);
      assert.equal(view.items![7]!.label, 'Check a payment (live read)');
      return 'Check a payment';
    }, 'Back',
    view => {
      assert.equal(view.title, 'Investigate payments');
      return 'Check a payment';
    }, 'Sandbox', 'Charge by ID', { type: '--not-an-id' },
    view => {
      assert.equal(view.title, 'Check the payment lookup');
      return 'Back';
    },
    view => {
      assert.equal(view.title, 'Investigate payments');
      return 'Back';
    }, 'Exit',
  ], 0, { HOME: cwd, USERPROFILE: cwd });
  assert.deepEqual(commands, []);
});

test('Developer tools distinguish account checks from local setup and project skills', async t => {
  const cwd = directory(t);
  const { commands, projects, screens } = await visit(cwd, [
    'Developer tools', 'Diagnostics', 'Back', 'Developer tools', 'Add MCP', 'VS Code', 'Developer tools', 'List skills',
    'Developer tools', 'Run a skill', 'Enter a skill name', { type: 'straddle-setup' }, 'Inspect', 'Exit',
  ]);
  assert.match(screens[2]!, /verifies configured Straddle credentials with Straddle/);
  assert.deepEqual(commands, [['mcp', 'add', '--client', 'vscode'], ['skill', 'list'], ['skill', 'straddle-setup']]);
  assert.deepEqual(projects, [undefined, undefined, cwd]);
});

test('Home prompts only for supported clients and never starts a cancelled action', async t => {
  const cwd = directory(t);
  const plugin = ['Claude Code', 'Codex', 'Cursor', 'Google Antigravity CLI'];
  const mcp = ['Claude Code', 'Codex', 'Cursor', 'OpenCode', 'Pi', 'OMP', 'Google Antigravity CLI', 'VS Code', 'GitHub Copilot CLI'];
  for (const [path, clients, pick, args] of [
    [['Developer tools', 'Install'], plugin, 'Cursor', ['install', '--client', 'cursor']],
    [['Developer tools', 'Install'], plugin, 'Google Antigravity CLI', ['install', '--client', 'antigravity']],
    [['Developer tools', 'Remove the Straddle plugin'], plugin, 'Claude Code', ['remove', '--client', 'claude']],
    [['Developer tools', 'Add MCP'], mcp, 'OpenCode', ['mcp', 'add', '--client', 'opencode']],
    [['Developer tools', 'Remove MCP'], mcp, 'GitHub Copilot CLI', ['mcp', 'remove', '--client', 'copilot']],
    [['Manage', 'Review payment', { type: 'main' }], ['Claude Code', 'Codex'], 'Codex', ['review', '--base', 'main', '--client', 'codex']],
  ] as const) {
    const { commands, projects } = await visit(cwd, [
      ...path, 'Back', ...path, view => {
        assert.deepEqual(view.items?.map(item => item.label), clients);
        return pick;
      }, ...(args[0] === 'review' ? ['Inspect'] : []), 'Exit',
    ]);
    assert.deepEqual(commands, [args]);
    assert.deepEqual(projects, [args[0] === 'review' ? cwd : undefined]);
  }
});

test('Find explains matches and offers Ask or Browse without running a guess', async t => {
  const cwd = directory(t);
  const { commands, projects, screens } = await visit(cwd, [
    'Ctrl+K', { type: 'webhook' }, 'Add webhooks', 'Inspect', 'Find an action', { type: 'zzzzqqzz' }, 'Browse', 'Exit',
  ]);
  assert.match(screens[2]!, /Understand webhook events/);
  assert.match(screens[2]!, /docs.straddle.com\/webhooks/);
  assert.match(screens[2]!, /straddle-wizard add webhooks[\s\S]*Requires:[\s\S]*Effects:[\s\S]*Approval:/);
  assert.match(screens.at(-2)!, /zzzzqqzz[\s\S]*Ask[\s\S]*Browse/);
  assert.deepEqual(commands, [['add', 'webhooks']]);
  assert.deepEqual(projects, [cwd]);
});

test('Home shows the launch prefix but dispatches only the selected subcommand', async t => {
  const cwd = directory(t);
  const saved = newReceipt({ repo: cwd, program: 'setup', pid: process.pid });
  saveReceipt(saved);
  const { commands, screens } = await visit(cwd, [
    'Build', 'Start a new integration', 'Inspect', 'Continue',
    'Ctrl+K', { type: 'webhook' }, 'Add webhooks', 'Developer tools', 'Docs', 'Back', 'Exit',
  ], 0, { STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
  assert.deepEqual(commands, [['integration'], ['resume'], ['add', 'webhooks']]);
  const text = screens.join('\n');
  assert.match(text, /straddle wizard integration /);
  assert.match(text, /straddle wizard integrate /);
  assert.match(text, /straddle wizard resume/);
  assert.match(text, /straddle wizard add webhooks/);
  assert.match(text, /straddle wizard ask <question>/);
  assert.match(text, /Wizard: straddle wizard --help/);
});

test('Find keeps Home and search local and dispatches the selected discovery command', async t => {
  const cwd = directory(t);
  const home = await visit(cwd, ['Ctrl+K', { type: 'home' }, 'Open Wizard Home', 'Exit']);
  assert.deepEqual(home.commands, []);
  const { commands } = await visit(cwd, [
    'Ctrl+K', { type: 'which' }, 'Find Wizard actions', { type: 'agent-context' }, 'Discover Wizard actions',
    'Ctrl+K', { type: 'help' }, 'Show help', 'Ctrl+K', { type: 'version' }, 'Show version', 'Exit',
  ]);
  assert.deepEqual(commands, [['agent-context'], ['--help'], ['--version']]);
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
    const { screens, commands, projects } = await visit(cwd, [
      'Select project', 'Choose another directory', { type: project }, 'Inspect',
      ...(state === 'invalid' ? [] : [state === 'ready' ? 'Continue' : 'Finished']), 'Switch', 'Clear', 'Exit',
    ]);
    assert.match(screens[0]!, /No project selected[\s\S]*No account access/);
    assert.ok(screens[4]!.includes(basename(project)));
    assert.match(screens[4]!, state === 'invalid' ? /receipt.*unreadable/i : state === 'ready' ? /Setup ▶/ : /Setup ✓/);
    assert.match(screens.at(-1)!, /No project selected/);
    assert.deepEqual(commands, state === 'invalid' ? [] : [['resume']]);
    assert.deepEqual(projects, state === 'invalid' ? [] : [project]);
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
  let onAction: (() => void) | undefined;
  const nextAction = () => new Promise<void>(resolve => { onAction = resolve; });
  const page = {
    kind: 'home' as const, title: 'Straddle Wizard', project: 'No project selected', stack: '', lines: [], index: 0,
    items: [{ label: 'Ask' }, { label: 'Build an integration' }],
    home: { draft: '', placeholder: '', suggest: () => ({}) },
  };
  const open = () => numbered.show(page, action => {
    actions.push(action);
    onAction?.();
    onAction = undefined;
  });
  open();
  assert.match(output.mock.calls.map(c => c.arguments[0]).join(''), /1\) Ask[\s\S]*2\) Build an integration/);
  input.write('\r');
  assert.deepEqual(actions, []);
  input.write('2');
  input.write('\r');
  open();
  input.write('\x1b[200~How\u2028do holds\u2029work?\r\x1b[201~');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
  input.write('\r');
  assert.deepEqual(actions.at(-1), { kind: 'input', value: 'How do holds work?' });
  open();
  input.write('draft');
  input.write('\x1b');
  assert.equal(actions.length, 2);
  let backed = nextAction();
  input.write('\x1b');
  await backed;
  assert.deepEqual(actions.at(-1), { kind: 'back' });
  page.home.draft = 'old question';
  open();
  input.write('\x1b');
  input.write('2');
  input.write('\r');
  assert.deepEqual(actions.at(-1), { kind: 'choose', index: 1 });
  open();
  backed = nextAction();
  input.write('\x1b');
  await backed;
  assert.deepEqual(actions.at(-1), { kind: 'back' });
});
