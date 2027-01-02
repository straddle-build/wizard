import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { askPermissionNotice } from '../src/ask.ts';
import { runHome } from '../src/home.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { Numbered, type Action, type View } from '../src/workspace-screen.ts';
import { ASK_STREAM, CLI, CODEX_ASK_STREAM, ROOT, SKILLS_SOURCE, guard, writeFiles } from './helpers.ts';
function directory(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'wizard-home-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function homeGuard(allowedBin: string) {
  return `data:text/javascript,${encodeURIComponent(`
    import childProcess from 'node:child_process';
    import { subscribe } from 'node:diagnostics_channel';
    import fs from 'node:fs';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import { Socket } from 'node:net';
    import { basename, dirname, resolve, sep } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const project = process.cwd();
    const allowedBin = ${JSON.stringify(allowedBin)};
    const allowedArgs = new Set(['--version', 'auth status --json', 'login status', 'status', 'auth list']);
    const forbidden = operation => {
      console.error('Unexpected Home side effect:', operation);
      process.exit(91);
    };
    subscribe('node:permission-model:fs', ({ permission, resource }) => forbidden(permission + ' ' + resource));
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'node:sqlite') forbidden(specifier);
        return next(specifier, context);
      },
    });
    globalThis.fetch = () => forbidden('fetch');
    Socket.prototype.connect = () => forbidden('network');
    const origSpawn = childProcess.ChildProcess.prototype.spawn;
    childProcess.ChildProcess.prototype.spawn = function (options) {
      const shim = process.platform === 'win32' && options.file === process.execPath;
      const file = resolve(String(shim ? options.args[1] : options.file));
      const args = options.args.slice(shim ? 2 : 1).join(' ');
      const cwd = resolve(String(options?.cwd ?? project));
      const envPairs = Array.isArray(options?.envPairs) ? options.envPairs : [];
      if (dirname(file) !== allowedBin) forbidden('spawn ' + file);
      if (!allowedArgs.has(args)) forbidden('spawn args ' + args);
      if (cwd === project || cwd.startsWith(project + sep)) forbidden('spawn cwd ' + cwd);
      if (envPairs.some(pair => /^STRADDLE_API_KEY=/i.test(pair))) forbidden('spawn STRADDLE_API_KEY');
      console.error('HOME_PROBE:' + basename(file, '.cjs') + ':' + args);
      return origSpawn.call(this, options);
    };
    childProcess.spawnSync = () => forbidden('spawnSync');
    for (const name of ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'accessSync', 'realpathSync']) {
      const original = fs[name];
      fs[name] = (file, ...rest) => {
        if (typeof file !== 'number') {
          const path = resolve(file instanceof URL ? fileURLToPath(file) : String(file));
          if (path === project || path.startsWith(project + sep) || path.endsWith('.sqlite')) forbidden(name + ' ' + path);
        }
        return original(file, ...rest);
      };
    }
    for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'rmSync']) {
      fs[name] = () => forbidden(name);
    }
    syncBuiltinESMExports();
  `)}`;
}

function writeFakeAgent(bin: string, name: 'claude' | 'codex' | 'cursor-agent', opts: {
  loggedIn?: boolean; delayMs?: number; pidFile?: string; extra?: string;
} = {}) {
  const loggedIn = opts.loggedIn ?? true;
  const delayMs = opts.delayMs ?? 0;
  const version = name === 'claude' ? '2.1.100 (Claude Code)' : name === 'codex' ? 'codex-cli 0.140.0' : '2026.09.28-64d2043';
  const loginReply = name === 'claude'
    ? `console.log(JSON.stringify({ loggedIn: ${loggedIn} })); process.exit(${loggedIn ? 0 : 1});`
    : name === 'codex'
      ? `console.log(${JSON.stringify(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in')}); process.exit(${loggedIn ? 0 : 1});`
      : `console.log(${JSON.stringify(loggedIn ? 'Logged in as dev@example.com' : 'Not logged in')}); process.exit(${loggedIn ? 0 : 1});`;
  const isLogin = name === 'claude'
    ? `process.argv[2] === 'auth' && process.argv[3] === 'status'`
    : name === 'codex'
      ? `process.argv[2] === 'login' && process.argv[3] === 'status'`
      : `process.argv[2] === 'status'`;
  const windows = process.platform === 'win32';
  if (windows) writeFileSync(join(bin, `${name}.cmd`), `node "%~dp0${name}.cjs" %*`);
  writeFileSync(join(bin, windows ? `${name}.cjs` : name), `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
if (${isLogin}) {
  ${opts.pidFile ? `fs.writeFileSync(${JSON.stringify(opts.pidFile + '.tmp')}, String(process.pid)); fs.renameSync(${JSON.stringify(opts.pidFile + '.tmp')}, ${JSON.stringify(opts.pidFile)});` : ''}
  const finish = () => { ${loginReply} };
  if (${delayMs} > 0) setTimeout(finish, ${delayMs});
  else finish();
  return;
}
${opts.extra ?? 'process.exit(1);'}
`, { mode: 0o755 });
}

async function interactive(cwd: string, args: string[], steps: [RegExp, string | (() => string | Promise<string>)][], options: {
  columns?: number; isolated?: boolean | string; env?: NodeJS.ProcessEnv; exitCode?: number; homeDir?: string;
} = {}) {
  const homeDir = options.homeDir ?? mkdtempSync(join(tmpdir(), 'wizard-home-cfg-'));
  const ownHome = !options.homeDir;
  const tty = `data:text/javascript,${encodeURIComponent(`
    Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
    Object.assign(process.stdout, { isTTY: true, columns: ${options.columns ?? 80}, rows: 24 });
  `)}`;
  const isolate = options.isolated === true
    ? ['--permission', `--allow-fs-read=${ROOT}`, `--allow-fs-read=${homeDir}`, '--import', guard]
    : typeof options.isolated === 'string'
      ? ['--permission', `--allow-fs-read=${ROOT}`, `--allow-fs-read=${homeDir}`, `--allow-fs-read=${options.isolated}`, '--allow-child-process', '--import', homeGuard(options.isolated)]
      : [];
  const child = spawn(process.execPath, [...isolate, CLI, ...args], {
    cwd, timeout: 8000,
    env: { PATH: '', HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), TERM: 'xterm-256color', NODE_OPTIONS: `--import=${tty}`, NO_COLOR: '1', STRADDLE_WIZARD_OFFLINE: '1', ...options.env },
  });
  let output = '';
  let current = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    current += chunk;
    if (steps[0]?.[0].test(stripAnsi(current))) {
      const input = steps.shift()![1];
      current = '';
      if (typeof input === 'string') child.stdin.write(input);
      else void Promise.resolve(input()).then(value => child.stdin.write(value));
    }
  });
  try {
    const [code] = await once(child, 'close');
    assert.equal(code, options.exitCode ?? 0, output);
    assert.deepEqual(steps, [], output);
    return stripAnsi(output);
  } finally {
    if (ownHome) rmSync(homeDir, { recursive: true, force: true });
  }
}

test('opening Home allows only neutral version and sign-in probes and never reads the directory, checks credentials or accesses the network', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: false });
  writeFiles(cwd, { 'package.json': 'poisoned', '.straddle-wizard/receipt.json': 'broken' });
  for (const args of [[], ['--plain'], ['--preview']]) {
    const workbench = richHome && !args.includes('--plain');
    const steps: [RegExp, string][] = workbench
      ? [[/Claude Code/, '\x1b']]
      : [
        [/SANDBOX[\s\S]*(?:Ctrl\+K|0 Exit:)/, 'webhook'],
        [/webhook/i, '\x1b'],
        [/(?:Try "How|0 Exit:)/, '\x1b'],
      ];
    const text = await interactive(cwd, args, steps, { isolated: bin, env: { PATH: bin, TMPDIR: cwd, STRADDLE_API_KEY: 'sk_test_secret_12345' } });
    if (workbench) {
      assert.match(text, /F2\s*Project[\s\S]*1\s*Build[\s\S]*2\s*Quickstart/);
      assert.match(text, /HOME_PROBE:claude:--version/);
      assert.match(text, /HOME_PROBE:claude:auth status --json/);
      assert.match(text, /HOME_PROBE:codex:--version/);
      assert.match(text, /HOME_PROBE:codex:login status/);
    } else {
      assert.match(text, /No\s*project\s*selected/);
      assert.match(text, /Build an integration[\s\S]*Manage an integration[\s\S]*Investigate payments[\s\S]*Developer tools/);
    }
    assert.doesNotMatch(text, /sk_test_|broken|poisoned|Review your project|connected/i);
    assert.equal(readFileSync(receiptPath(cwd), 'utf8'), 'broken');
  }
});

test('plain and small terminals accept questions and open offline playbooks by number without a project', async t => {
  for (const args of [[], ['--plain']]) {
    const cwd = directory(t);
    const output = await interactive(cwd, args, [
      [/0 Exit:/, '1'], [/1/, '\r'], [/Ask about public docs[\s\S]*> /, '\x03'],
      [/0 Exit:/, '4'], [/4/, '\r'], [/Choose \[1\]/, '\r'],
      [/2\) Reconcile[\s\S]*Choose \[1\]/, '\r'], [/Investigate payments[\s\S]*Choose \[1\]/, '\x1b'],
      [/0 Exit:/, 'How do holds work?'], [/holds work\?/, '\r'],
      [/No agent ready for Ask[\s\S]*docs\.straddle\.com\/guides\/payments\/statuses[\s\S]*Choose \[1\]/, '\r'],
      [/0 Exit:[\s\S]*holds work\?/, '\x1b'], [/0 Exit:/, '\x1b'],
    ], { columns: args.length ? 80 : 32 });
    assert.match(output, /1\) Ask about public docs/);
    assert.match(output, /docs\.straddle\.com\/playbooks\/reconcile-payments/);
    assert.match(output, /No agent ready for Ask[\s\S]*docs\.straddle\.com\/guides\/payments\/statuses/);
    assert.doesNotMatch(output, /Ask a follow-up/);
    assert.deepEqual(readdirSync(cwd), []);
  }
});

test('Home lets Esc or Ctrl+C cancel verification without showing a partial answer or exiting', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeFakeAgent(bin, 'claude', {
    loggedIn: true,
    extra: `if (process.argv[2] === '--help') console.log('--no-session-persistence --restricted --setting-sources --strict-mcp-config --mcp-config --tools --disable-slash-commands --permission-mode --permission-prompts --allowedTools --settings --output-format --include-partial-messages --append-system-prompt[-file]');
else { ${ASK_STREAM} guideAnswer('Partial answer from Docs.'); setTimeout(() => {}, 5000); }`,
  });
  let rich = Number.parseInt(process.versions.node) >= 24;
  try { import.meta.resolve('tui'); } catch { rich = false; }
  for (const [args, key] of [[[], '\x1b'], [['--plain'], '\x03']] as const) {
    const tui = rich && !args.length;
    const steps: [RegExp, string][] = tui
      ? [
        [/Claude Code/, '\x1bOS'],
        [/Ask Public Docs/, 'What is FIFO?\r'],
        [/Checking sources/, key],
        [/Esc Exit/, '\x1b'],
      ]
      : [
        [/0 Exit:/, 'What is FIFO?'], [/FIFO\?/, '\r'],
        [/Esc Back/, key],
        [/0 Exit:/, '\x1b'], [/0 Exit:/, '\x1b'],
      ];
    const output = await interactive(cwd, [...args], steps, { env: { PATH: bin, STRADDLE_WIZARD_BUNDLE: bundle } });
    assert.doesNotMatch(output, /Choose an agent|Partial answer|Ask a follow-up|docs\.straddle\.com\/webhooks|guides\/overview/);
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
    [/Switch or clear project[\s\S]*0 Exit:/, () => { rmdirSync(cwd); return '2'; }], [/2/, '\r'], [/Choose \[1\]/, '2'], [/2/, '\r'],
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
    [/0 Exit:/, '2'], [/2/, '\r'], [/Choose \[1\]/, '2'], [/2/, '\r'], [/Inspect this project\?[\s\S]*Choose \[1\]/, '\r'],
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
    [/0 Exit:/, '2'], [/2/, '\r'], [/Choose \[1\]/, '2'], [/2/, '\r'],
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
  for (const env of [{ CI: '1', STRADDLE_API_KEY: 'sk_test_scripted', STRADDLE_ENVIRONMENT: 'sandbox' }, { TERM: 'dumb' }]) {
    const output = await interactive(directory(t), [], [[/1\) Continue[\s\S]*Choose/, '\x03']], { env, exitCode: 130 });
    assert.doesNotMatch(output, /No project selected|Type a question/);
  }
});

type Step = string | { type: string } | ((view: View) => Step);

async function visit(
  cwd: string,
  steps: Step[],
  unanswered = 0,
  env: NodeJS.ProcessEnv = {},
  extra: { openUrl?: (url: string) => boolean | void; cli?: Parameters<typeof runHome>[0]['cli'] } = {},
) {
  const commands: string[][] = [];
  const projects: (string | undefined)[] = [];
  const questions: string[] = [];
  const screens: string[] = [];
  const opened: string[] = [];
  const code = await runHome({
    cwd, env,
    cli: extra.cli,
    openUrl: extra.openUrl ?? (url => { opened.push(url); return true; }),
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
  return { screens, commands, projects, questions, opened };
}

test('Home asks a sentence as public text with a resolved agent, keeps follow-ups in context and does not start a command', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  const { questions, commands, screens } = await visit(cwd, [
    { type: 'wizard add webhooks; how do holds work?' }, { type: 'How long?' }, { type: '' }, 'Exit',
  ], 0, { PATH: bin, HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') });
  assert.equal(questions[0], 'claude: wizard add webhooks; how do holds work?');
  assert.match(questions[1]!, /how do holds work\?[\s\S]+How long\?/);
  assert.deepEqual(commands, []);
  assert.doesNotMatch(screens.join('\n'), /Choose an agent|Choose your coding agent/);
  assert.match(screens[1]!, /Payment holds delay funding/);
  assert.deepEqual(readdirSync(cwd), []);
});

test('Home offers docs links and explicit Open in your agent handoff when no agent is ready and keeps the draft', async t => {
  const cwd = directory(t);
  const question = 'How do payment holds work?';
  const { questions, commands, screens } = await visit(cwd, [
    { type: question }, 'Open in your agent', 'Back', view => {
      assert.equal(view.home?.draft, question);
      return 'Exit';
    },
  ], 0, { PATH: '', HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') });
  assert.deepEqual(questions, []);
  assert.deepEqual(commands, []);
  assert.match(screens[1]!, /No agent ready for Ask[\s\S]*https:\/\/docs\.straddle\.com\/guides\/payments\/statuses/);
  assert.match(screens[2]!, /Open in your agent[\s\S]*Nothing was sent automatically[\s\S]*Use the straddle-ask skill\.[\s\S]*How do payment holds work\?/);
  assert.match(screens[2]!, /https:\/\/docs\.straddle\.com\/guides\/payments\/statuses/);
});

test('an unanswered question stays in the draft and is not kept as an answer', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  const question = 'How do holds work?';
  const { questions, screens } = await visit(cwd, [
    { type: question }, 'Back', view => {
      assert.equal(view.home?.draft, question);
      return { type: question };
    }, { type: '' }, 'Exit',
  ], 1, { PATH: bin, HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') });
  assert.match(screens[1]!, /^Ask about public docs\n[\s\S]*No local agent is ready/);
  assert.deepEqual(questions, [`claude: ${question}`, `claude: ${question}`]);
});

test('apparent keys and payment IDs require a new question before asking an agent', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  const env = { PATH: bin, HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
  for (const value of ['sk_abc', 'pk_abc', 'rk_abc', 'whsec_abc', 'STRADDLE_API_KEY=test', 'chg_abc', 'pay_123', 'payout_123', '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e']) {
    const { questions, screens } = await visit(cwd, [{ type: `Check ${value}` }, { type: 'What are holds?' }, { type: '' }, 'Exit'], 0, env);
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
    [['Manage', 'Try payment outcomes in Sandbox'], ['test']],
    [['Manage', 'Add a capability', 'Add webhooks'], ['add', 'webhooks']],
    [['Manage', 'Upgrade'], ['upgrade']],
    [['Manage', 'Audit an integration'], ['audit']],
    [['Manage', 'Review payment', { type: '' }], ['review', '--base', 'HEAD^']],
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

test('Quickstart is the first Build task and runs from Home without inspecting a project', async t => {
  const cwd = directory(t);
  const { commands, projects, screens } = await visit(cwd, ['Build', view => {
    assert.equal(view.items?.[0]?.label, 'Try a Quickstart example');
    assert.equal(view.items?.[1]?.label, 'Start a new integration');
    return 'Try a Quickstart';
  }, 'Exit']);
  assert.deepEqual(commands, [['quickstart']]);
  assert.deepEqual(projects, [undefined]);
  assert.match(screens[1]!, /quickstart · Builds a small Sandbox app from your idea in a new folder or branch[\s\S]*integration · Adds Straddle to this project/);
  assert.doesNotMatch(screens.join('\n'), /Inspect this project\?/);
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
  for (let i = 1; i <= 7; i++) {
    steps.push([/Investigate payments[\s\S]*Choose \[1\]/, String(i)], [new RegExp(String(i)), '\r'],
      [i === 1 ? /2\) Reconcile[\s\S]*Choose \[1\]/ : /Enter to return:/, '\r']);
  }
  steps.push([/Choose \[1\]/, '\x1b'], [/0 Exit:/, '\x1b']);
  const output = await interactive(directory(t), ['--plain'], steps, { isolated: true });
  assert.equal(output.match(/Evidence for the investigation:/g)?.length, 7);
  assert.doesNotMatch(output, /Which environment|Preview \w+ payment read/);
});

test('the reconcile guide and Find both open a local read that starts on Cancel in the current environment', async t => {
  const cwd = directory(t);
  const declineRead = (view: Parameters<Extract<Step, Function>>[0]) => {
    assert.match(view.lines!.join('\n'), /Environment: PRODUCTION[\s\S]*Local store: [\s\S]*straddle reconcile --json --no-input --outstanding/);
    assert.equal(view.items?.[view.index!]?.label, 'Cancel');
    return 'Cancel';
  };
  const { commands, projects } = await visit(cwd, [
    'Switch environment', 'Production', 'Investigate', 'Which payments made up a deposit', view => {
      assert.equal(view.items?.[view.index!]?.label, 'Back');
      return 'Reconcile';
    }, 'Outstanding', 'Your account', declineRead, 'Back',
    'Ctrl+K', { type: 'reconcile a deposit' }, 'Reconcile a deposit', 'Outstanding', 'Your account', declineRead, 'Exit',
  ], 0, { HOME: cwd, USERPROFILE: cwd });
  assert.deepEqual({ commands, projects }, { commands: [], projects: [] });
});

test('Find opens the Production preview without sharing a payment ID with Ask or inspecting a project', async t => {
  const cwd = directory(t);
  const { questions, commands, projects } = await visit(cwd, [
    'Switch environment', 'Production', 'Ctrl+K', { type: 'check payment status' }, 'Check payment status', 'Payout by ID',
    { type: 'pay_123' }, 'Your account', view => {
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
    }, 'Charge by ID', { type: '--not-an-id' },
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
  ] as const) {
    const { commands, projects } = await visit(cwd, [
      ...path, 'Back', ...path, view => {
        assert.deepEqual(view.items?.map(item => item.label), clients);
        return pick;
      }, 'Exit',
    ]);
    assert.deepEqual(commands, [args]);
    assert.deepEqual(projects, [undefined]);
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

test('Numbered Home reviews open plan topics only after inspection, without launching or writing', async t => {
  const cwd = directory(t);
  const file = join(cwd, 'straddle-integration-plan.md');
  const plan = '# Plan\n\n## Decisions\n| # | Decision | Answer | Source | Why |\n| --- | --- | --- | --- | --- |\n| 1 | Products | open | open | TBD |\n| 2 | SDK | Ruby | developer | Rails |\n';
  writeFileSync(file, plan);
  const { screens, commands } = await visit(cwd, [
    'Select project', 'Inspect', 'Open plan decisions (1)',
    view => {
      assert.equal(view.kind, 'info');
      assert.deepEqual(view.lines, ['Products']);
      return 'Back';
    }, 'Exit',
  ]);
  assert.doesNotMatch(screens[0]!, /Open plan decisions/);
  assert.deepEqual(commands, []);
  assert.equal(readFileSync(file, 'utf8'), plan);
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
    assert.match(screens[0]!, /No project selected[\s\S]*SANDBOX/);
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

let richHome = Number.parseInt(process.versions.node) >= 24;
try { import.meta.resolve('tui'); } catch { richHome = false; }

test('numbered Home offers the idle picker once and refreshes the agent without another keystroke', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude');
  writeFakeAgent(bin, 'codex');
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  await interactive(cwd, ['--plain'], [
    [/Choose your coding agent[\s\S]*2\) Codex[\s\S]*Choose \[1\]/, '2'], [/2/, '\r'],
    [/Agent: Codex[\s\S]*0 Exit:/, '\x1b'],
  ], { homeDir, env });
  assert.equal(loadAgentPreference(env), 'codex');
  const again = await interactive(cwd, ['--plain'], [[/Agent: Codex\s+Type a question/, '\x1b']], { homeDir, env });
  assert.doesNotMatch(again, /Choose your coding agent/);
});

test('a saved Home pick leaves project tasks free to check readiness and honor an existing agent', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  const config = directory(t);
  writeFakeAgent(bin, 'codex');
  const env = { PATH: bin, HOME: directory(t), XDG_CONFIG_HOME: config, APPDATA: config };
  const { commands } = await visit(cwd, [
    'Change agent', 'Codex', 'Build', 'Plan', 'Inspect', 'Build', 'Implement', 'Build', 'Test',
    'Manage', 'Resume', 'Manage', 'Review payment', { type: '' }, 'Exit',
  ], 0, env);
  assert.equal(loadAgentPreference(env), 'codex');
  assert.deepEqual(commands, [['plan'], ['integrate'], ['test'], ['resume'], ['review', '--base', 'HEAD^']]);
});

test('Home forwards a pick to project tasks when overriding a launcher or when saving fails', async t => {
  const cwd = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude');
  writeFakeAgent(bin, 'codex');
  for (const [launcher, writable] of [['session', true], ['session', false], [undefined, false]] as const) {
    const config = writable ? directory(t) : join(bin, process.platform === 'win32' ? 'codex.cjs' : 'codex');
    const env = { PATH: bin, HOME: directory(t), XDG_CONFIG_HOME: config, APPDATA: config, CLAUDE_CODE_SESSION_ID: launcher };
    const result = await visit(cwd, [
      'Change agent', 'Codex', ...(writable ? [] : ['Back']),
      'Build', 'Plan', 'Inspect', 'Build', 'Implement', 'Build', 'Test', 'Manage', 'Review payment', { type: '' },
      { type: 'What are holds?' }, { type: '' }, 'Exit',
    ], 0, env);
    assert.deepEqual(result.commands, [
      ['plan', '--client', 'codex'], ['integrate', '--client', 'codex'], ['test', '--client', 'codex'],
      ['review', '--base', 'HEAD^', '--client', 'codex'],
    ]);
    assert.deepEqual(result.questions, ['codex: What are holds?']);
  }
});

test('Home shows one-time picker when both Codex and Claude Code are ready, saves the pick, and skips the picker on second launch', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: true });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const first = await interactive(cwd, [], [
    [/Coding agent[\s\S]*Claude Code[\s\S]*Codex/, '\x1b[B\r'],
    [/Using Codex/, '\x1b'],
  ], { homeDir, env });
  assert.match(first, /Coding agent/);
  assert.equal(loadAgentPreference(env), 'codex');

  const second = await interactive(cwd, [], [
    [/Codex/, '\x1b'],
  ], { homeDir, env });
  assert.doesNotMatch(second, /Coding agent/);
  assert.match(second, /Codex/);
});

test('Esc during the one-time Home picker saves nothing and does not reopen the picker', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: true });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const output = await interactive(cwd, [], [
    [/Coding agent[\s\S]*Claude Code[\s\S]*Codex/, '\x1b'],
    [/Esc Exit/, '\x1b'],
  ], { homeDir, env });
  assert.equal(loadAgentPreference(env), null);
  assert.match(output, /Choose an agent/);
});

test('Home runs Quickstart with the saved Sandbox login after a Production switch and reopens the Workbench', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const config = join(homeDir, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], {
    env: { HOME: homeDir }, input: 'sk_test_saved_env_fixture',
  }).status, 0);
  const text = await interactive(cwd, [], [
    [/2\s*Quickstart/, '2'],
    [/Quickstart requires Sandbox/, '\x1b[B\r'],
    [/Idea[\s\S]*L Start/, 'a bakery\r'],
    [/L Start.*W Recipient/, 'l'],
    [/Use an existing agent/, '\r'],
    [/When your agent finishes/, '\x1b[B\r'],
    [/Press Enter to return to Home/, '\r'],
    [/Idea[\s\S]*L Start/, '\x1b'],
    [/2\s*Quickstart/, '\x1b'],
  ], {
    columns: 120, homeDir,
    env: { STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, STRADDLE_ENVIRONMENT: 'production', STRADDLE_API_KEY: 'sk_live_home_fixture' },
  });
  assert.match(text, /Using your saved Straddle CLI login for Sandbox/);
  assert.ok(text.includes(`Quickstart will write only in this folder: ${cwd}`), text);
  assert.match(text, /Kept for later/);
  assert.doesNotMatch(text, /sk_live_home_fixture|What do you want to build\?|Start Quickstart\?/);
});

test('one ready agent selects automatically on Home without a picker and without saving a preference', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'codex', { loggedIn: true });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const output = await interactive(cwd, [], [
    [/Codex/, '\x1b'],
  ], { homeDir, env });
  assert.doesNotMatch(output, /Coding agent/);
  assert.equal(loadAgentPreference(env), null);
});

test('a slow sign-in probe still lets the developer type and select tasks, and exiting aborts the probe', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  const pidFile = join(directory(t), 'probe.pid');
  writeFakeAgent(bin, 'codex', { loggedIn: true, delayMs: 10_000, pidFile });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const output = await interactive(cwd, [], [
    [/Checking agents…[\s\S]*1\s*Build/, 'i'],
    [/Check payment progress/, async () => {
      while (!existsSync(pidFile) && !t.signal.aborted) await new Promise(resolve => setTimeout(resolve, 10));
      return '\x1b';
    }],
    [/2\s*Quickstart/, '\x1b'],
  ], { homeDir, env });
  assert.match(output, /Checking agents…/);
  assert.match(output, /Check payment progress/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('Change agent on Home keeps an existing draft and updates the saved preference in both TUI and numbered modes', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: true });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  saveAgentPreference(env, 'codex');

  if (richHome) {
    const tuiOut = await interactive(cwd, [], [
      [/Codex/, '\x1bOS'],
      [/Ask Public Docs/, 'How do payment holds work?'],
      [/How do payment holds work\?/, '\x1b'],
      [/Esc Exit/, '\x1b[15~'],
      [/Coding agent[\s\S]*Claude Code/, '\r'],
      [/Using Claude Code/, '\x1bOS'],
      [/How do payment holds work\?/, '\x1b'],
      [/Esc Exit/, '\x1b'],
    ], { homeDir, env });
    assert.match(tuiOut, /Using Claude Code/);
    assert.equal(loadAgentPreference(env), 'claude');
  }

  saveAgentPreference(env, 'codex');
  const plainOut = await interactive(cwd, ['--plain'], [
    [/Agent: Codex \(checking…\)[\s\S]*8\) Change agent[\s\S]*0 Exit:/, '8'],
    [/8/, '\r'],
    [/Choose your coding agent[\s\S]*1\) Claude Code[\s\S]*2\) Codex/, '1'],
    [/1/, '\r'],
    [/Agent: Claude Code[\s\S]*0 Exit:/, '\x1b'],
  ], { homeDir, env });
  assert.match(plainOut, /Agent: Codex \(checking…\)/);
  assert.match(plainOut, /Agent: Claude Code/);
  assert.equal(loadAgentPreference(env), 'claude');
});

function writeAskReadyAgents(bin: string, opts: {
  claudeReply?: string; codexReply?: string; codexDelayMs?: number; codexLoggedIn?: boolean; claudeLoggedIn?: boolean;
} = {}) {
  writeFakeAgent(bin, 'claude', {
    loggedIn: opts.claudeLoggedIn ?? true,
    extra: `if (process.argv[2] === '--help') { console.log('--no-session-persistence --restricted --setting-sources --strict-mcp-config --mcp-config --tools --disable-slash-commands --permission-mode --permission-prompts --allowedTools --settings --output-format --include-partial-messages --append-system-prompt[-file]'); process.exit(0); }
${ASK_STREAM}
${opts.claudeReply ?? `guideAnswer('Claude answered payment holds.');`}`,
  });
  writeFakeAgent(bin, 'codex', {
    loggedIn: opts.codexLoggedIn ?? true,
    delayMs: opts.codexDelayMs ?? 0,
    extra: `if (process.argv[2] === 'exec' && process.argv[3] === '--help') { console.log('--sandbox --config --disable --cd --skip-git-repo-check --ephemeral --json'); process.exit(0); }
if (process.argv.includes('mcp') && process.argv.includes('list')) {
  console.log(process.argv.includes('-c') ? JSON.stringify([{ name: 'straddle-docs', enabled: true, transport: { type: 'streamable_http', url: 'https://mcp.straddle.com/docs' } }]) : '[]');
  process.exit(0);
}
if (process.argv[2] === 'exec') {
  ${CODEX_ASK_STREAM}
  ${opts.codexReply ?? `guideAnswer('Codex answered payment holds.'); finish();`}
}`,
  });
}

test('Home sends questions straight to the saved Codex agent with Codex permission wording, and switching to Claude Code updates the next question', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeAskReadyAgents(bin);
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), STRADDLE_WIZARD_BUNDLE: bundle };
  saveAgentPreference(env, 'codex');

  const output = await interactive(cwd, [], [
    [/Codex/, '\x1bOS'],
    [/Ask Public Docs/, 'How do payment holds work?\r'],
    [/Codex answered payment holds\./, '\x1b'],
    [/Esc Exit/, '\x1b[15~'],
    [/Coding agent[\s\S]*Claude Code/, '\r'],
    [/Using Claude Code/, '\x1bOS'],
    [/Ask Public Docs/, 'How do payment holds work?\r'],
    [/Claude answered payment holds\./, '\x1b'],
    [/Esc Exit/, '\x1b'],
  ], { homeDir, env });
  const matchesWrapped = (text: string, phrase: string) =>
    new RegExp(phrase.split(' ').map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')).test(text);
  assert.ok(matchesWrapped(output, askPermissionNotice('codex')));
  assert.ok(matchesWrapped(output, askPermissionNotice('claude')));
  assert.equal(loadAgentPreference(env), 'claude');
});

test('detection finishing after submitting a question still asks the resolved agent without losing the question', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeAskReadyAgents(bin, { claudeLoggedIn: false, codexLoggedIn: true, codexDelayMs: 300 });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), STRADDLE_WIZARD_BUNDLE: bundle };

  const output = await interactive(cwd, ['--plain'], [
    [/Checking agents…[\s\S]*0 Exit:/, 'How do holds work?'],
    [/How do holds work\?/, '\r'],
    [/Codex answered payment holds\.[\s\S]*> /, '\r'],
    [/Agent: Codex[\s\S]*0 Exit:/, '\x1b'],
  ], { homeDir, env });
  assert.match(output, /Codex answered payment holds\./);
  assert.ok(output.includes(askPermissionNotice('codex')));
  assert.doesNotMatch(output, /Choose your coding agent/);
});

test('Home keeps the draft after a live Ask refusal and waits for consent before switching', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeAskReadyAgents(bin);
  writeFakeAgent(bin, 'codex', { extra: `console.log('--json');` });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), STRADDLE_WIZARD_BUNDLE: bundle };
  saveAgentPreference(env, 'codex');
  const output = await interactive(cwd, ['--plain'], [
    [/0 Exit:/, 'How do holds work?'], [/holds work\?/, '\r'],
    [/required headless Ask read-only flags[\s\S]*Claude Code[\s\S]*Choose \[1\]/, '\x1b'],
    [/0 Exit:[\s\S]*How do holds work\?/, '\r'],
    [/Choose an agent for Ask[\s\S]*Choose \[1\]/, '\r'],
    [/Claude answered payment holds[\s\S]*> /, '\r'], [/0 Exit:/, '\x1b'],
  ], { homeDir, env });
  assert.equal(output.match(/Claude answered payment holds/g)?.length, 1);
  assert.equal(loadAgentPreference(env), 'codex');
});

test('a signed-out saved agent names the blocker, offers a supported choice, and preserves the draft', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'claude', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: false });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  saveAgentPreference(env, 'codex');

  const question = 'How do holds work?';
  const { questions, screens } = await visit(cwd, [
    { type: question }, 'Back',
    view => {
      assert.equal(view.home?.draft, question);
      return { type: question };
    }, 'Claude Code', { type: '' }, 'Exit',
  ], 0, env);
  assert.match(screens[1]!, /Codex: Sign in with codex login[\s\S]*not sent to another agent[\s\S]*Claude Code/);
  assert.deepEqual(questions, [`claude: ${question}`]);
  assert.equal(loadAgentPreference(env), 'codex');
});

test('an Ask-unsupported saved agent names why it cannot run Ask, offers a supported agent, and keeps the saved preference', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  writeFakeAgent(bin, 'cursor-agent', { loggedIn: true });
  writeFakeAgent(bin, 'codex', { loggedIn: true });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  saveAgentPreference(env, 'cursor');

  const question = 'How do holds work?';
  const { questions, screens } = await visit(cwd, [
    { type: question }, 'Codex', { type: '' }, 'Exit',
  ], 0, env);
  assert.match(screens[1]!, /Cursor.*can't run Ask[\s\S]*not sent to another agent[\s\S]*Codex/);
  assert.deepEqual(questions, [`codex: ${question}`]);
  assert.equal(loadAgentPreference(env), 'cursor');
});

test('no agent ready keeps the question, shows docs links, and shows setup only when requested', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const env = { PATH: '', HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const question = 'How do payment holds work?';
  const { questions, screens } = await visit(cwd, [
    { type: question }, 'Return to Home',
    view => {
      assert.equal(view.home?.draft, question);
      return { type: question };
    }, 'Install or configure an agent', 'Codex', 'Back', 'Back',
    view => {
      assert.equal(view.home?.draft, question);
      return 'Exit';
    },
  ], 0, env);
  assert.deepEqual(questions, []);
  assert.match(screens[1]!, /No agent ready for Ask[\s\S]*https:\/\/docs\.straddle\.com\/guides\/payments\/statuses[\s\S]*https:\/\/docs\.straddle\.com\/guides\/overview/);
  assert.doesNotMatch(screens[1]!, /npm install -g @openai\/codex/);
  assert.match(screens[5]!, /npm install -g @openai\/codex/);
});

test('cancelling a streaming answer and changing the agent on Home keeps the draft and runs the new agent cleanly', { skip: !richHome }, async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const bin = directory(t);
  const bundle = join(bin, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  writeAskReadyAgents(bin, {
    codexReply: `guideAnswer('Partial Codex answer.'); setTimeout(() => {}, 5000);`,
    claudeReply: `guideAnswer('Fresh Claude answer.');`,
  });
  const env = { PATH: bin, HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config'), STRADDLE_WIZARD_BUNDLE: bundle };
  saveAgentPreference(env, 'codex');

  const output = await interactive(cwd, [], [
    [/Codex/, '\x1bOS'],
    [/Ask Public Docs/, 'How do holds work?\r'],
    [/Checking sources/, '\x1b'],
    [/Esc Exit/, '\x1b[15~'],
    [/Coding agent[\s\S]*Claude Code/, '\r'],
    [/Using Claude Code/, '\x1bOS'],
    [/How do holds work\?/, '\r'],
    [/Fresh Claude answer\./, '\x1b'],
    [/Esc Exit/, '\x1b'],
  ], { homeDir, env });
  assert.doesNotMatch(output, /Partial Codex answer/);
  assert.match(output, /Fresh Claude answer\./);
  assert.ok(new RegExp(askPermissionNotice('claude').split(' ').map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')).test(output));
});

test('Home payment live read offers opt-in Open in Dashboard without auto-opening and returns to Investigate without starting over', async t => {
  const chargeId = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a11';
  const cwd = directory(t);
  const cliPath = join(cwd, 'fake-straddle.cjs');
  writeFiles(cwd, { '.config/straddle/platform.toml': "integration_type = 'account'\n" });
  writeFileSync(cliPath, `#!${process.execPath}
process.stdout.write(${JSON.stringify(JSON.stringify({
    meta: { source: 'live' },
    results: {
      response_type: 'object',
      meta: { api_request_id: 'req_home', api_request_timestamp: '2026-12-17T10:00:00Z' },
      data: {
        id: chargeId, status: 'paid', amount: 2500, currency: 'USD',
        payment_date: '2026-12-17', created_at: '2026-12-17T09:00:00Z',
        external_id: 'ord-1', paykey: '********1234',
        status_details: { code: 'paid', reason: 'settled', source: 'bank', message: 'Paid', changed_at: '2026-12-17T09:30:00Z' },
      },
    },
  }))});
`, { mode: 0o755 });
  const opened: string[] = [];
  const { screens, commands } = await visit(cwd, [
    'Investigate',
    'Check a payment',
    'Charge by ID',
    { type: chargeId },
    'Read once in Sandbox',
    view => {
      assert.equal(view.kind, 'menu');
      assert.equal(view.title, 'Payment results');
      assert.equal(view.index, 0);
      assert.deepEqual(view.items?.map(item => item.label), ['Back', 'Open in Dashboard']);
      assert.deepEqual(opened, [], 'must never auto-open a browser');
      return 'Open in Dashboard';
    },
    view => {
      assert.equal(view.title, 'Payment results');
      assert.deepEqual(opened, [`https://dashboard.straddle.com/charges/${chargeId}`]);
      assert.match(view.notice ?? '', new RegExp(`Opened https://dashboard\\.straddle\\.com/charges/${chargeId}`));
      return 'Back';
    },
    view => {
      assert.equal(view.title, 'Investigate payments');
      return 'Back';
    },
    'Exit',
  ], 0, { HOME: cwd, USERPROFILE: cwd, PATH: '', STRADDLE_API_KEY: 'sk_test_home' }, {
    cli: { kind: 'bundled', path: cliPath },
    openUrl: url => { opened.push(url); return true; },
  });
  assert.deepEqual(commands, []);
  assert.match(screens.join('\n'), new RegExp(`Dashboard: https://dashboard\\.straddle\\.com/charges/${chargeId} · Select Sandbox and the matching account in the Dashboard\\.`));
});

test('Find for webhooks offers opt-in Dashboard webhooks with remaining navigation, preserves the Home draft, and reference lists verified Dashboard pages', async t => {
  const cwd = directory(t);
  const opened: string[] = [];
  const { screens, commands } = await visit(cwd, [
    'Ctrl+K',
    { type: 'webhook setup' },
    view => {
      const labels = view.items?.map(item => item.label) ?? [];
      assert.ok(labels.includes('Add webhooks to this project'), labels.join(', '));
      assert.ok(labels.includes('Open Dashboard webhooks'), labels.join(', '));
      assert.ok(labels.includes('Webhook docs'), labels.join(', '));
      assert.deepEqual(opened, []);
      return 'Open Dashboard webhooks';
    },
    view => {
      assert.equal(view.title, 'Dashboard webhooks');
      assert.equal(view.index, 0);
      assert.deepEqual(view.items?.map(item => item.label), ['Back', 'Open in Dashboard']);
      assert.deepEqual(opened, [], 'selecting from Find must not auto-open before explicit consent');
      const body = view.lines?.join('\n') ?? '';
      assert.match(body, /https:\/\/dashboard\.straddle\.com\/webhooks/);
      assert.match(body, /Select the matching environment \(Sandbox or Production\) and the matching account in the Dashboard\./);
      assert.match(body, /Inside Webhooks, create or open the endpoint/);
      return 'Open in Dashboard';
    },
    view => {
      assert.equal(view.title, 'Dashboard webhooks');
      assert.deepEqual(opened, ['https://dashboard.straddle.com/webhooks']);
      assert.match(view.notice ?? '', /Could not open a browser automatically\. Open https:\/\/dashboard\.straddle\.com\/webhooks manually\./);
      return 'Back';
    },
    view => {
      assert.equal(view.kind, 'home');
      assert.equal(view.home?.draft, 'webhook setup');
      return 'Developer tools';
    },
    'Docs, CLI and SDK reference',
    view => {
      const body = view.lines?.join('\n') ?? '';
      assert.match(body, /API keys: https:\/\/dashboard\.straddle\.com\/api-keys/);
      assert.match(body, /Webhooks: https:\/\/dashboard\.straddle\.com\/webhooks/);
      assert.match(body, /Payments: https:\/\/dashboard\.straddle\.com\/payments/);
      assert.match(body, /Select the matching environment \(Sandbox or Production\) and the matching account in the Dashboard\./);
      return 'Back';
    },
    'Exit',
  ], 0, { HOME: cwd, USERPROFILE: cwd, PATH: '' }, {
    openUrl: url => { opened.push(url); return false; },
  });
  assert.deepEqual(commands, []);
  assert.ok(screens.length > 0);
});

test('Switch environment on Home and via Ctrl+K Find toggles session environment without persisting to preferences.json', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const env = { PATH: '', HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, '.config') };
  const { screens, commands } = await visit(cwd, [
    'Switch environment',
    'Production',
    view => {
      assert.equal(view.home?.environment, 'production');
      assert.match(view.lines?.join('\n') ?? '', /Wizard does not sandbox it from the CLI/);
      return 'Developer tools';
    },
    'Project status',
    'Inspect',
    view => {
      view.home!.draft = 'How do payment holds work?';
      return 'Ctrl+K';
    },
    'Edit search',
    { type: 'sandbox' },
    'Switch environment',
    'Sandbox',
    view => {
      assert.equal(view.home?.environment, 'sandbox');
      assert.equal(view.home?.draft, 'How do payment holds work?');
      return 'Developer tools';
    },
    'Project status',
    'Exit',
  ], 0, env);
  assert.deepEqual(commands, [['status', '--env', 'production'], ['status']]);
  assert.ok(screens.some(s => s.includes('Switch environment (this session only)')));
  assert.equal(existsSync(join(homeDir, '.config', 'straddle-wizard', 'preferences.json')), false);
});

test('Production blocks write/build Home tasks with a one-step Switch to Sandbox offer and allows read-only tasks', async t => {
  const cwd = directory(t);
  const env = { PATH: '', HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') };
  const blockedCases: Array<{ steps: Step[]; expectedCmd: string[]; scoped?: boolean }> = [
    { steps: ['Build an integration', 'Try a Quickstart example'], expectedCmd: ['quickstart'] },
    { steps: ['Build an integration', 'Start a new integration'], expectedCmd: ['integration'], scoped: true },
    { steps: ['Build an integration', 'Migrate from another provider'], expectedCmd: ['migrate'], scoped: true },
    { steps: ['Build an integration', 'Adopt an existing Straddle integration'], expectedCmd: ['adopt'], scoped: true },
    { steps: ['Build an integration', 'Check project setup'], expectedCmd: ['setup'], scoped: true },
    { steps: ['Build an integration', 'Plan an integration'], expectedCmd: ['plan'], scoped: true },
    { steps: ['Build an integration', 'Implement an approved plan'], expectedCmd: ['integrate'], scoped: true },
    { steps: ['Build an integration', 'Test in Sandbox'], expectedCmd: ['test'], scoped: true },
    { steps: ['Manage an integration', 'Try payment outcomes in Sandbox'], expectedCmd: ['test'], scoped: true },
    { steps: ['Manage an integration', 'Add a capability'], expectedCmd: ['add', 'charges'], scoped: true },
    { steps: ['Developer tools', 'Add MCP servers'], expectedCmd: ['mcp', 'add', '--client', 'claude'] },
  ];
  // First verify Cancel stays in Production and runs nothing across blocked tasks.
  for (const tc of blockedCases) {
    const { commands, screens } = await visit(cwd, [
      'Switch environment', 'Production',
      ...tc.steps,
      'Cancel',
      view => {
        assert.equal(view.home?.environment, 'production');
        return 'Exit';
      },
    ], 0, env);
    assert.deepEqual(commands, []);
    assert.ok(screens.some(s => s.includes('Switch to Sandbox and continue') && s.includes('Wizard does not sandbox it from the CLI')));
  }

  // Verify one-step Switch to Sandbox and continue runs the task in Sandbox without --env production.
  const switched = await visit(cwd, [
    'Switch environment', 'Production',
    'Build an integration', 'Plan an integration',
    'Switch to Sandbox and continue',
    'Inspect',
    view => {
      assert.equal(view.home?.environment, 'sandbox');
      return 'Exit';
    },
  ], 0, env);
  assert.deepEqual(switched.commands, [['plan']]);

  const quickstartFromFind = await visit(cwd, [
    'Switch environment', 'Production',
    'Ctrl+K', { type: 'quickstart' }, 'Try a Quickstart example',
    'Cancel',
    view => {
      assert.equal(view.home?.environment, 'production');
      return 'Ctrl+K';
    },
    'Try a Quickstart example',
    'Switch to Sandbox and continue',
    view => {
      assert.equal(view.home?.environment, 'sandbox');
      return 'Exit';
    },
  ], 0, { ...env, STRADDLE_ENVIRONMENT: 'production' });
  assert.deepEqual(quickstartFromFind.commands, [['quickstart', '--env', 'sandbox']]);
  assert.deepEqual(quickstartFromFind.projects, [undefined]);

  // Verify Production allows go-live, audit, upgrade, and review with --env production.
  const allowed = await visit(cwd, [
    'Switch environment', 'Production',
    'Build an integration', 'Check production readiness', 'Inspect',
    'Manage an integration', 'Audit an integration',
    'Manage an integration', 'Upgrade the Straddle SDK',
    'Manage an integration', 'Review payment changes', { type: '' },
    'Exit',
  ], 0, env);
  assert.deepEqual(allowed.commands, [
    ['go-live', '--env', 'production'],
    ['audit', '--env', 'production'],
    ['upgrade', '--env', 'production'],
    ['review', '--base', 'HEAD^', '--env', 'production'],
  ]);
});

test('Production gates Resume based on the next unfinished step and forwards --env sandbox when overriding STRADDLE_ENVIRONMENT=production', async t => {
  const cwd = directory(t);
  const blockedProject = directory(t);
  const setupReceipt = newReceipt({ repo: blockedProject, program: 'integration', pid: process.pid });
  setupReceipt.context.providers = [];
  saveReceipt(setupReceipt);

  // Unfinished Setup step -> blocked in Production, Cancel runs nothing, Switch to Sandbox runs with --env sandbox.
  const blocked = await visit(cwd, [
    'Switch environment', 'Production',
    'Select project', 'Choose another directory', { type: blockedProject }, 'Inspect',
    'Continue', 'Cancel',
    'Continue', 'Switch to Sandbox and continue',
    'Exit',
  ], 0, { PATH: '', HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), STRADDLE_ENVIRONMENT: 'production' });
  assert.deepEqual(blocked.commands, [['resume', '--env', 'sandbox']]);

  const finished = directory(t);
  const completed = newReceipt({ repo: finished, program: 'setup', pid: process.pid });
  completed.state = 'completed';
  saveReceipt(completed);
  writeFileSync(join(finished, 'straddle-setup.md'), '# Setup\n\nStatus: complete\nEnvironment: sandbox\n');
  const result = await visit(cwd, [
    'Switch environment', 'Production',
    'Select project', 'Choose another directory', { type: finished }, 'Inspect', 'Finished', 'Exit',
  ], 0, { PATH: '', HOME: cwd });
  assert.deepEqual(result.commands, [['resume', '--env', 'production']]);

  // Receipt whose only unfinished step is Go Live -> allowed in Production.
  const goLiveProject = directory(t);
  const goLiveReceipt = newReceipt({ repo: goLiveProject, program: 'go-live', pid: process.pid });
  goLiveReceipt.context.providers = [];
  saveReceipt(goLiveReceipt);
  const allowed = await visit(cwd, [
    'Switch environment', 'Production',
    'Select project', 'Choose another directory', { type: goLiveProject }, 'Inspect',
    'Continue',
    'Exit',
  ], 0, { PATH: '', HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config') });
  assert.deepEqual(allowed.commands, [['resume', '--env', 'production']]);
});

test('plain Home prints explicit Environment labels, Switch environment updates it, and bare e still types a question', async t => {
  const cwd = directory(t);
  const homeDir = directory(t);
  const prodOut = await interactive(cwd, ['--env', 'production', '--plain'], [
    [/Environment: PRODUCTION \(live account, read-only\)[\s\S]*Wizard does not sandbox it from the CLI[\s\S]*9\) Switch environment[\s\S]*No agent ready[\s\S]*0 Exit:/, 'e'],
    [/e/, '\r'],
    [/No agent ready for Ask[\s\S]*Choose \[1\]/, '\r'],
    [/0 Exit:[\s\S]*e/, '\x7f9'],
    [/9/, '\r'],
    [/Switch environment \(this session only\)[\s\S]*1\) Sandbox[\s\S]*2\) Production/, '1'],
    [/1/, '\r'],
    [/Environment: SANDBOX[\s\S]*0 Exit: e/, '\x1b'],
    [/0 Exit:/, '\x1b'],
  ], { homeDir });
  assert.match(prodOut, /Environment: PRODUCTION \(live account, read-only\)/);
  assert.match(prodOut, /Environment: SANDBOX/);

  // Fresh launch with no --env always starts back in SANDBOX.
  const freshOut = await interactive(cwd, ['--plain'], [
    [/Environment: SANDBOX[\s\S]*0 Exit:/, '\x1b'],
  ], { homeDir });
  assert.match(freshOut, /Environment: SANDBOX/);
  assert.doesNotMatch(freshOut, /Environment: PRODUCTION/);
});
