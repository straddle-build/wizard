import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { Workspace } from '../src/preview.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { cliStore } from '../src/sandbox.ts';
import { cells } from '../src/tui.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import { Numbered, type Action } from '../src/workspace-screen.ts';
import { nextRepo } from './helpers.ts';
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

test('numbered input isolates paste, returns on Esc and restores raw mode on Ctrl+C', (t) => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered();
  t.after(() => { screen.release(); Object.defineProperty(process, 'stdin', original); });
  const output = t.mock.method(process.stdout, 'write', () => true);
  const actions: Action[] = [];
  const page = { kind: 'menu' as const, title: 'Choose', project: '', stack: '', lines: [], index: 0, items: [{ label: 'Continue' }] };
  const send = (action: Action) => actions.push(action);
  screen.show(page, send);
  input.emit('data', '\x1b[200~1\r\x1b[201~');
  assert.deepEqual(actions, []);
  input.emit('data', '\x1b');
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
