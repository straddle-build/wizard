import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { DASHBOARD_API_KEYS_URL } from '../src/dashboard.ts';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { Workspace } from '../src/preview.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { cliStore } from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { cells } from '../src/tui.ts';
import { Prompter } from '../src/ui.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import { Numbered, type Action, type View } from '../src/workspace-screen.ts';
import { nextRepo, tempDir } from './helpers.ts';
test('a product detour keeps the SDK and previews FIFO without selecting it', () => {
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript', integrationType: 'direct' });
  draft.highlights.notificationPath = 1;
  draft.jump('products');
  draft.choose('products', 1);
  assert.equal(draft.active, 'notificationPath');
  assert.equal(draft.answers.sdk, 'TypeScript');
  const editor = draft.editor('notificationPath', 'TypeScript', 'TypeScript');
  const item = editor.items[editor.index]!;
  assert.equal(item.label, 'FIFO endpoint');
  assert.match(item.help!, /First in, first out/);
  assert.match(JSON.stringify(item), /payout.event.v1/);
  assert.equal(draft.answers.notificationPath, undefined);
});

test('the workspace result uses the current launch command to continue a saved run', async t => {
  const repo = nextRepo();
  saveReceipt(newReceipt({ repo, program: 'plan', pid: process.pid }));
  const workspace = new Workspace({
    show(page, send) {
      assert.match(page.lines.join('\n'), /Run straddle wizard to continue from the saved files/);
      send({ kind: 'choose', index: 0 });
    },
    release() { },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  await workspace.result(0, { STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
});

test('Sandbox verification needs consent and does not authorize a save', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  for (const verify of [false, true]) {
    const result = await connectSandbox(async page => {
      if (page.keyIndex !== undefined) return { kind: 'input', value: 'fixture-key' };
      if (page.title === 'Check Sandbox access?') {
        assert.equal(request.mock.callCount(), 0);
        assert.equal(page.items?.[1]?.label, 'Skip verification');
        return { kind: 'choose', index: verify ? 0 : 1 };
      }
      if (page.kind === 'busy') return new Promise<never>(() => { });
      assert.equal(page.title, 'Sandbox verified · Embed');
      return { kind: 'choose', index: 0 };
    }, homedir(), {}, { setup: true, plan: true });
    assert.equal(request.mock.callCount(), Number(verify));
    assert.equal(result?.session.access, verify ? 'Embed' : undefined);
    assert.equal(result?.save, undefined);
  }
});

test('CLI credentials cannot be saved inside the project or to an override', () => {
  assert.equal(cliStore(homedir(), {}).save, undefined);
  assert.equal(cliStore(process.cwd(), { STRADDLE_CONFIG: 'local.toml' }).save, undefined);
});

test('numbered input isolates paste, returns on Esc and restores raw mode on Ctrl+C', async (t) => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered();
  t.after(() => { screen.release(); Object.defineProperty(process, 'stdin', original); });
  const output = t.mock.method(process.stdout, 'write', () => true);
  const actions: Action[] = [];
  let onAction: (() => void) | undefined;
  const nextAction = () => new Promise<void>(resolve => { onAction = resolve; });
  const page = { kind: 'menu' as const, title: 'Choose', project: '', stack: '', lines: [], index: 0, items: [{ label: 'Continue' }] };
  const send = (action: Action) => {
    actions.push(action);
    onAction?.();
    onAction = undefined;
  };
  screen.show(page, send);
  input.emit('data', '\x1b[200~1\r\x1b[201~');
  assert.deepEqual(actions, []);
  const escaped = nextAction();
  input.emit('data', '\x1b');
  await escaped;
  screen.show({ ...page, keyIndex: 0 }, send);
  input.emit('data', '\x1b[200~fixture-');
  input.emit('data', 'secret\x1b[201~');
  assert.deepEqual(actions, [{ kind: 'back' }, { kind: 'input', value: 'fixture-secret' }]);
  assert.ok(!output.mock.calls.some(call => String(call.arguments[0]).includes('fixture-secret')));
  let interrupted = false;
  process.once('SIGINT', () => { interrupted = true; });
  input.emit('data', '\x03');
  assert.equal(interrupted, true);
  assert.equal(input.isRaw, false);
});

test('a split paste cannot approve a new confirmation across the readiness drain', async t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });
  const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const screen = new Numbered({ stdin, stdout: new PassThrough() });
  t.after(() => screen.release());
  const actions: Action[] = [];
  const page = { title: 'Download?', project: '', stack: '', lines: [], index: 0, items: [{ label: 'Download' }] };
  screen.show({ ...page, kind: 'busy' }, action => actions.push(action));
  stdin.write('\x1b[20');
  const draining = screen.discardInput();
  stdin.write('0~');
  await draining;
  screen.show({ ...page, kind: 'menu' }, action => actions.push(action));
  stdin.write('\r');
  stdin.write('\x1b[201~');
  stdin.write(Buffer.from([13, 0xe2]));
  stdin.write(Buffer.from([0x82, 0xac]));
  assert.deepEqual(actions, []);
  stdin.write('\x15');
  stdin.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);

  const next = screen.discardInput();
  stdin.write('\x1b');
  await next;
  screen.show({ ...page, kind: 'menu', items: [...page.items, { label: 'Cancel' }] }, action => actions.push(action));
  stdin.write('2');
  stdin.write('\r');
  assert.deepEqual(actions.at(-1), { kind: 'choose', index: 1 });
});

test('numbered catalog search selects the original row, protects empty results and clears with /', t => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered();
  t.after(() => { screen.release(); Object.defineProperty(process, 'stdin', original); });
  let out = '';
  t.mock.method(process.stdout, 'write', (s: string | Uint8Array) => { out += String(s); return true; });
  const actions: Action[] = [];
  const show = () => screen.show({
    kind: 'menu', title: 'Install or configure an agent', project: '', stack: '', lines: [], index: 0,
    items: [{ label: 'Pi' }, { label: 'Google Antigravity CLI', hint: 'Start with agy' }],
  }, action => actions.push(action));
  const line = (s: string) => { input.emit('data', s); input.emit('data', '\r'); };
  show();
  line('/other');
  line('1');
  assert.match(out, /No matches/);
  assert.deepEqual(actions, []);
  out = '';
  line('/AGY');
  assert.match(out, /1\) Google Antigravity CLI/);
  assert.doesNotMatch(out, /1\) Pi/);
  line('1');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
  show();
  line('/agy');
  line('/');
  line('1');
  assert.deepEqual(actions.at(-1), { kind: 'choose', index: 0 });
});

test('Numbered report screens and section workspaces lay out Markdown tables within terminal width and sanitize escapes', (t) => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const origIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const origCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const origTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 50 });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  const screen = new Numbered();
  t.after(() => {
    screen.release();
    Object.defineProperty(process, 'stdin', origIn);
    if (origCols) Object.defineProperty(process.stdout, 'columns', origCols);
    else delete (process.stdout as { columns?: number }).columns;
    if (origTty) Object.defineProperty(process.stdout, 'isTTY', origTty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });
  let out = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => { out += String(chunk); return true; });
  const reportMd = [
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Sandbox key | Missing \x1b]0;unsafe\x07\x1b[31mSTRADDLE_API_KEY\x1b[0m | Checked shell environment |',
    '',
    '- [ ] Configure Sandbox credentials',
  ].join('\n');

  screen.show({
    kind: 'info', title: 'Run report', project: 'shop', stack: '', lines: [],
    blocks: ['Setup report (straddle-setup.md)', { markdown: reportMd }],
    items: [], index: 0,
  }, () => { });
  screen.release();
  for (const row of out.split('\n')) {
    if (row.includes('┌') || row.includes('┐')) assert.match(row, /┌[─┬]+┐/);
    if (row.includes('└') || row.includes('┘')) assert.match(row, /└[─┴]+┘/);
    if (/[┌├└│]/.test(row)) assert.ok(cells(row) <= 50, `table exceeded 50 columns: ${row}`);
  }
  assert.match(out, /☐ Configure Sandbox credentials/);
  assert.doesNotMatch(out, /unsafe|\x1b\]0;/);

  out = '';
  const sectionWorkspace = new Workspace({ show() { }, release() { } }, 'Audit');
  sectionWorkspace.say('Audit report (straddle-audit-report.md)');
  sectionWorkspace.sayMarkdown(reportMd);
  sectionWorkspace.release();
  for (const row of out.split('\n')) {
    if (row.includes('┌') || row.includes('┐')) assert.match(row, /┌[─┬]+┐/);
    if (row.includes('└') || row.includes('┘')) assert.match(row, /└[─┴]+┘/);
    if (/[┌├└│]/.test(row)) assert.ok(cells(row) <= 50, `section table exceeded 50 columns: ${row}`);
  }
  assert.match(out, /Audit report \(straddle-audit-report\.md\)/);
  assert.match(out, /☐ Configure Sandbox credentials/);
  assert.doesNotMatch(out, /unsafe|\x1b\]0;/);
});

test('Numbered preserves multilingual UTF-8 paste split at arbitrary bytes and bracket markers without auto-submitting', async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  const question = 'How do I reconcile €50 Cafe\u0301 naïve 支払 платёж?';
  const payload = Buffer.concat([Buffer.from('\x1b[200~'), Buffer.from(question, 'utf8'), Buffer.from('\x1b[201~')]);
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 152, rows: 24 });
  const screen = new Numbered({ stdin: input, stdout: output });
  let sigints = 0;
  const onSigint = () => { sigints++; };
  process.on('SIGINT', onSigint);
  t.after(() => { screen.release(); process.off('SIGINT', onSigint); process.env = env; });
  const homePage = () => ({
    kind: 'home' as const, title: 'Straddle Wizard', project: 'No project selected', stack: '', lines: [], index: 0,
    items: [{ label: 'Ask' }, { label: 'Build an integration' }],
    home: { draft: '', placeholder: '', suggest: () => ({}) },
  });

  for (const chunkSize of [7, 1]) {
    const actions: Action[] = [];
    screen.show(homePage(), action => actions.push(action));
    for (let i = 0; i < payload.length; i += chunkSize) {
      input.write(payload.subarray(i, i + chunkSize));
      if (chunkSize === 1) await sleep(1);
    }
    await sleep(50);
    assert.deepEqual(actions, [], `chunkSize=${chunkSize} auto-submitted`);
    input.write(Buffer.from('\r'));
    assert.deepEqual(actions, [{ kind: 'input', value: question }]);
  }

  const menuActions: Action[] = [];
  screen.show({
    kind: 'menu', title: 'Approve?', project: '', stack: '', lines: [], index: 0,
    items: [{ label: 'Apply' }, { label: 'Cancel' }],
  }, action => menuActions.push(action));
  for (const part of [Buffer.from('\x1b'), Buffer.from('[20'), Buffer.from('0~1'), Buffer.from('\r'), Buffer.from('\x03'), Buffer.from('\x1b'), Buffer.from('[201~\r')]) {
    input.write(part);
    await sleep(5);
  }
  await sleep(50);
  assert.deepEqual(menuActions, []);
  assert.equal(sigints, 0);

  const homeActions: Action[] = [];
  screen.show(homePage(), action => homeActions.push(action));
  input.write(Buffer.from('\n'));
  input.write(Buffer.from('\r'));
  input.write(Buffer.from('2\n'));
  assert.deepEqual(homeActions, []);
  input.write(Buffer.from('\x7f'));
  input.write(Buffer.from('a\x1b[200~bc\x1b'));
  await sleep(50);
  input.write(Buffer.from('[201~d'));
  await sleep(20);
  assert.deepEqual(homeActions, []);
  input.write(Buffer.from('\r'));
  assert.deepEqual(homeActions, [{ kind: 'input', value: 'abcd' }]);

  const secretActions: Action[] = [];
  screen.show({
    kind: 'secret', title: 'Sandbox API key', project: '', stack: '', lines: [], index: 0, items: [],
  }, action => secretActions.push(action));
  input.write(Buffer.from('\x1b[200~' + 'k'.repeat(5000) + '\x1b[20'));
  await sleep(10);
  input.write(Buffer.from('1~\r'));
  await sleep(20);
  assert.deepEqual(secretActions, []);
  input.write(Buffer.from('\r'));
  assert.equal(secretActions.length, 1);
  assert.equal(secretActions[0]!.kind, 'input');
  assert.ok(secretActions[0]!.kind === 'input' && secretActions[0]!.value.length > 4096);

  const eofActions: Action[] = [];
  screen.show(homePage(), action => eofActions.push(action));
  input.write(Buffer.from('\x04'));
  assert.deepEqual(eofActions, [{ kind: 'back' }]);
  screen.release();
  assert.equal(input.isRaw, false);
});

test('Workspace preserves startup typing on initial Home while discarding typeahead before decisions and after release', { timeout: 10000 }, async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const origIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered({ stdin: input, stdout: output });
  const workspace = new Workspace(screen, 'Home');
  t.after(() => {
    workspace.release();
    Object.defineProperty(process, 'stdin', origIn);
    process.env = env;
  });

  let out = '';
  output.on('data', chunk => { out += String(chunk); });
  input.write(Buffer.from('How do holds work?\n'));
  const homeDone = workspace.home({ repo: process.cwd(), env: { PATH: '', HOME: process.cwd() }, bundlePath: undefined }, async () => { });
  const waitFor = async (text: string) => {
    while (!out.includes(text)) await sleep(10, undefined, { signal: t.signal });
  };
  await waitFor('How do holds work?');
  assert.doesNotMatch(out, /No agent ready for Ask/);
  input.write(Buffer.from('\r'));
  await setImmediate();
  input.write(Buffer.from('1'));
  input.write(Buffer.from('\r'));
  await waitFor('No agent ready for Ask');
  await sleep(30);
  assert.doesNotMatch(out.slice(out.indexOf('No agent ready for Ask')), /0 Exit:/);
  out = '';
  input.write(Buffer.from('\x03'));
  await waitFor('0 Exit:');
  input.write(Buffer.from('\x1b'));
  await sleep(50);
  input.write(Buffer.from('\x1b'));
  assert.equal(await homeDone, 0);

  workspace.release();
  out = '';
  input.write(Buffer.from('stale'));
  const reopened = workspace.home({ repo: process.cwd(), env: { PATH: '', HOME: process.cwd() }, bundlePath: undefined }, async () => { });
  await waitFor('0 Exit:');
  await sleep(20);
  assert.doesNotMatch(out, /stale/);
  input.write(Buffer.from('\x1b'));
  assert.equal(await reopened, 0);

  const decisionScreen = new Numbered({ stdin: input, stdout: output });
  const decisionWorkspace = new Workspace(decisionScreen, 'Build');
  t.after(() => decisionWorkspace.release());
  out = '';
  input.write(Buffer.from('1\r'));
  let picked: boolean | null | undefined;
  const choice = decisionWorkspace.choose('Apply?', [{ label: 'Apply', value: true }, { label: 'Cancel', value: false }], 0)
    .then(value => { picked = value; return value; });
  await waitFor('Choose [1]');
  await sleep(30);
  assert.equal(picked, undefined, 'startup typeahead submitted an initial decision');
  input.write(Buffer.from('2'));
  input.write(Buffer.from('\r'));
  assert.equal(await choice, false);
});

test('connectSandbox orders saved Straddle CLI login before Enter a Sandbox key and never auto-opens a browser', async () => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const home = tempDir('cli-first-order');
  const config = join(home, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: {}, input: 'sk_test_saved_fixture' }).status, 0);
  const repo = nextRepo();
  const opened: string[] = [];
  let seen!: View;
  const result = await connectSandbox(async page => {
    seen = page;
    const savedIndex = page.items!.findIndex(item => item.label === 'Use saved Straddle CLI login');
    return { kind: 'choose', index: savedIndex };
  }, repo, { HOME: home, USERPROFILE: home }, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  const labels = seen.items!.map(item => item.label);
  assert.deepEqual(labels, [
    'Use saved Straddle CLI login',
    'Enter a Sandbox key',
    'Open Dashboard API keys',
    'Run Setup without a key',
    'Plan without credentials',
  ]);
  assert.equal(seen.keyIndex, 1);
  assert.deepEqual(opened, []);
  assert.deepEqual(result, { session: { kind: 'saved' } });
});

test('connectSandbox opens Dashboard API keys only on explicit choice and returns to key entry or menu without restarting', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const repo = nextRepo();
  const env = { HOME: tempDir('sandbox-open-keys') };
  const opened: string[] = [];
  const titles: string[] = [];
  let openVisits = 0;
  const result = await connectSandbox(async page => {
    titles.push(page.title);
    if (page.keyIndex !== undefined) {
      const openIndex = page.items!.findIndex(item => item.label === 'Open Dashboard API keys');
      assert.ok(openIndex > page.keyIndex);
      return { kind: 'choose', index: openIndex };
    }
    if (page.title === 'Dashboard API keys') {
      openVisits++;
      const body = page.lines!.join('\n');
      assert.ok(body.includes(DASHBOARD_API_KEYS_URL));
      assert.match(body, /Sandbox/);
      assert.match(body, /account/i);
      assert.doesNotMatch(body, /Production/i);
      return { kind: 'choose', index: openVisits === 1 ? 1 : 0 };
    }
    if (page.kind === 'secret') {
      const body = page.lines!.join('\n');
      assert.ok(body.includes(DASHBOARD_API_KEYS_URL));
      assert.match(body, /Sandbox/);
      assert.match(body, /account/i);
      return { kind: 'input', value: 'fixture-key' };
    }
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    assert.equal(page.title, 'Sandbox verified · Embed');
    return { kind: 'choose', index: 0 };
  }, repo, env, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL, DASHBOARD_API_KEYS_URL]);
  assert.deepEqual(titles, [
    'Set up Sandbox first',
    'Dashboard API keys',
    'Set up Sandbox first',
    'Dashboard API keys',
    'Sandbox API key',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox verified · Embed',
  ]);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result?.session.access, 'Embed');
});

test('verify failure recovery offers opt-in Dashboard API keys and returns directly to key entry without starting over', async t => {
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempt++;
    if (attempt === 1) return Response.json({ error: 'unauthorized' }, { status: 401 });
    return Response.json({ data: [] }, { status: 200 });
  });
  const repo = nextRepo();
  const env = { HOME: tempDir('sandbox-verify-recover') };
  const opened: string[] = [];
  const titles: string[] = [];
  const result = await connectSandbox(async page => {
    titles.push(page.title);
    if (page.keyIndex !== undefined) return { kind: 'input', value: 'bad-key' };
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    if (page.title === 'Sandbox · Not verified') {
      assert.deepEqual(opened, []);
      assert.ok(page.lines!.join('\n').includes(DASHBOARD_API_KEYS_URL));
      const openIndex = page.items!.findIndex(item => item.label === 'Open Dashboard API keys');
      assert.ok(openIndex >= 0);
      return { kind: 'choose', index: openIndex };
    }
    if (page.title === 'Dashboard API keys') {
      assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
      return { kind: 'choose', index: 0 };
    }
    if (page.kind === 'secret') return { kind: 'input', value: 'good-key' };
    assert.equal(page.title, 'Sandbox verified · Embed');
    return { kind: 'choose', index: 0 };
  }, repo, env, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
  assert.deepEqual(titles, [
    'Set up Sandbox first',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox · Not verified',
    'Dashboard API keys',
    'Sandbox API key',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox verified · Embed',
  ]);
  assert.equal(result?.session.access, 'Embed');
});

test('Prompter.connectSandbox supports opt-in Open Dashboard API keys in --plain numbered mode', { timeout: 10000 }, async t => {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let out = '';
  output.on('data', chunk => { out += String(chunk); });
  const prompter = new Prompter(input, output, true);
  const opened: string[] = [];
  const waitFor = async (text: string) => {
    while (!out.includes(text)) await sleep(10, undefined, { signal: t.signal });
  };
  const typeLine = (value: string) => {
    if (value) input.write(value);
    input.write('\r');
  };
  const pending = prompter.connectSandbox(
    nextRepo(),
    { HOME: tempDir('plain-connect-sandbox') },
    { setup: true, plan: true },
    { openUrl: url => { opened.push(url); } },
  );
  await waitFor('0 Back:');
  assert.ok(out.includes('2) Open Dashboard API keys'));
  assert.ok(out.includes('4) Plan without credentials'));
  assert.deepEqual(opened, []);
  out = '';
  typeLine('2');
  await waitFor('0 Back:');
  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
  assert.ok(out.includes(`Opened ${DASHBOARD_API_KEYS_URL}.`));
  assert.match(out, /Select Sandbox and the matching account in the Dashboard\./);
  out = '';
  typeLine('1');
  await waitFor('Key (hidden)');
  out = '';
  typeLine('fixture-plain-key');
  await waitFor('0 Back:');
  assert.ok(out.includes('Check Sandbox access?'));
  typeLine('2');
  const connection = await pending;
  assert.deepEqual(connection, { session: { kind: 'setup' } });
});
