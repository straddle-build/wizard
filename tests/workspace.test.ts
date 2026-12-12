import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { cliStore } from '../src/sandbox.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import { Numbered, type Action } from '../src/workspace-screen.ts';

test('a product detour keeps the SDK and previews FIFO without selecting it', () => {
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript', integrationType: 'direct' });
  draft.highlights.notificationPath = 1;
  draft.jump('products');
  draft.choose('products', 1);
  assert.equal(draft.active, 'notificationPath');
  assert.equal(draft.answers.sdk, 'TypeScript');
  const editor = draft.editor('notificationPath', 'TypeScript', 'TypeScript', new Set());
  const item = editor.items[editor.index]!;
  assert.equal(item.label, 'FIFO endpoint');
  assert.match(item.help!, /First in, first out/);
  assert.match(JSON.stringify(item), /payout.event.v1/);
  assert.equal(draft.answers.notificationPath, undefined);
});

test('Sandbox verification needs consent and does not authorize a save', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  for (const verify of [false, true]) {
    const result = await connectSandbox(async page => {
      if (page.keyIndex !== undefined) return { kind: 'input', value: 'fixture-key' };
      if (page.title === 'Check Sandbox access?') {
        assert.equal(request.mock.callCount(), 0);
        return { kind: 'choose', index: verify ? 0 : 1 };
      }
      if (page.kind === 'busy') return new Promise<never>(() => { });
      assert.equal(page.title, 'Sandbox verified · Embed');
      return { kind: 'choose', index: 0 };
    }, homedir(), {}, false, false);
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
