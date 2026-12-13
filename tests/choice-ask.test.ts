import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, on, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { runAsk } from '../src/ask.ts';
import stripAnsi from 'strip-ansi';
import { askAboutChoice, inlineAnswer } from '../src/choice-ask.ts';
import { start } from '../src/journey.ts';
import { Workspace } from '../src/preview.ts';
import { newReceipt } from '../src/receipt.ts';
import { Prompter } from '../src/ui.ts';
import { Numbered, type Page } from '../src/workspace-screen.ts';
import type { Terminal } from '../src/workspace-tui.ts';
import { readReceipt, tempDir, writeFiles } from './helpers.ts';

function fixture(t: TestContext) {
  const root = tempDir('choice-ask');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'private-shop');
  const bundle = join(root, 'plugin');
  const log = join(root, 'questions');
  mkdirSync(repo);
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  const env: NodeJS.ProcessEnv = { HOME: root, PATH: root, STRADDLE_WIZARD_BUNDLE: bundle, STRADDLE_API_KEY: 'private-key' };
  const agent = (reply = `console.log('An ordered batch. https://docs.straddle.com/webhooks/overview');`) => {
    const file = join(root, 'claude');
    writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'auth') console.log('{"loggedIn":true}');
else {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.at(-1)) + '\\n');
  ${reply}
}
`);
    chmodSync(file, 0o755);
  };
  const questions = (): string[] => existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
  return { repo, env, agent, questions };
}

test('cancelling Ask before selection or at download consent never launches the agent or writes fallback links', async t => {
  const { env, agent, questions } = fixture(t);
  agent();
  const output: string[] = [];
  const options = { env, question: 'What is FIFO?', write: (chunk: string) => output.push(chunk) };
  assert.equal(await runAsk({ ...options, signal: AbortSignal.abort() }), 130);
  delete env.STRADDLE_WIZARD_BUNDLE;
  const controller = new AbortController();
  const code = await runAsk({ ...options, signal: controller.signal, confirmDownload: async () => { controller.abort(); return false; } });
  assert.equal(code, 130);
  assert.deepEqual(questions(), []);
  assert.deepEqual(output, []);
});

test('abort stops the agent process group, releases listeners and removes the temporary working directory', { timeout: 5000 }, async t => {
  const { env, agent } = fixture(t);
  agent(`
  const nested = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 7000)'], { stdio: 'inherit' });
  nested.on('spawn', () => console.log('Ready ' + process.cwd()));`);
  const controller = new AbortController();
  let output = '';
  const code = await runAsk({
    env, question: 'What is FIFO?', signal: controller.signal,
    write(chunk) {
      output += chunk;
      if (output.includes('Ready ')) controller.abort();
    },
  });
  assert.equal(code, 130);
  assert.doesNotMatch(output, /docs.straddle.com/);
  const cwd = output.match(/Ready (.+)/)?.[1];
  assert.ok(cwd);
  assert.equal(existsSync(cwd), false);
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});

test('a follow-up carries public FIFO context but another decision starts fresh', async t => {
  const { agent, questions, env } = fixture(t);
  agent();
  const input = ['How does it work?', 'How do I retry?', '', 'Which should I choose?', ''];
  const prompt = async () => input.shift() ?? null;
  const ask = (question: string) => inlineAnswer(question, { env, bundlePath: undefined, client: undefined }, t.signal, async () => false);
  await askAboutChoice('notificationPath', 1, prompt, ask);
  await askAboutChoice('sdk', undefined, prompt, ask);
  const [initial, followUp, next] = questions();
  assert.match(initial!, /Payment updates: FIFO endpoint\nHow does it work\?/);
  assert.match(followUp!, /How does it work\?[\s\S]+An ordered batch[\s\S]+How do I retry\?/);
  assert.doesNotMatch(followUp!, /Asking Claude|private-key/);
  assert.match(next!, /SDK: TypeScript, Python, Ruby, C#, Go/);
  assert.doesNotMatch(next!, /FIFO|ordered batch|suggested/);
});

test('aborting pending release lookup stops the request without starting an agent or writing fallback links', async t => {
  const { agent, env, questions } = fixture(t);
  agent();
  delete env.STRADDLE_WIZARD_BUNDLE;
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    requestSignal = options.signal;
    controller.abort();
    throw new Error('connection closed');
  });
  const answer = await inlineAnswer('What is FIFO?', { env, bundlePath: undefined, client: undefined }, controller.signal, async () => true);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(answer, null);
  assert.deepEqual(questions(), []);
});

function streams(t: TestContext) {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 36 });
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  t.after(() => { process.env = env; });
  let text = '';
  output.on('data', chunk => { text += chunk; });
  const see = async (needle: string) => {
    while (!stripAnsi(text).includes(needle)) await once(output, 'data', { signal: t.signal });
    const result = stripAnsi(text);
    text = '';
    return result;
  };
  const line = (value: string) => {
    if (value) input.write(value);
    input.write('\r');
  };
  return { input, output, line, see };
}

let rich = Number.parseInt(process.versions.node) >= 24;
try { import.meta.resolve('tui'); } catch { rich = false; }

async function interview(t: TestContext, numbered: boolean) {
  const f = fixture(t);
  const { input, output, line, see } = streams(t);
  const events = new EventEmitter();
  const pages = on(events, 'page', { signal: t.signal });
  const ui = numbered ? new Numbered() : new (await import('../src/workspace-tui.ts')).Terminal(input, output);
  if (numbered) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    t.after(() => { Object.defineProperty(process, 'stdin', descriptor); });
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => typeof chunk === 'string' ? output.write(chunk) : write(chunk));
  }
  let app: ReturnType<Terminal['show']> | undefined;
  const workspace = new Workspace({
    show(page, send) {
      app = ui.show(page, send) || undefined;
      events.emit('page', page);
    },
    release: () => ui.release(),
    update(patch) {
      if (!(ui instanceof Numbered)) ui.update(patch);
      events.emit('update', patch.lines?.join('\n'));
    },
  });
  workspace.project(f.repo);
  t.after(() => workspace.release());
  const next = async (kind: Page['kind']): Promise<Page> => {
    const [page] = (await pages.next()).value;
    assert.equal(page.kind, kind, page.title);
    await setImmediate();
    await setImmediate();
    return page;
  };
  const context = newReceipt({ repo: f.repo, program: 'integration', pid: process.pid }).context;
  context.language.value = 'private-language';
  context.framework.value = 'private-framework';
  const done = workspace.configure(context, {
    repo: f.repo, env: f.env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, { 'private-language': 'Go' });
  const setup = await next('menu');
  if (numbered) line(String(setup.items.length));
  else { app!.press('end'); app!.press('enter'); }
  return { ...f, input, line, see, done, next, events, screen: () => app!.screen().join('\n'), press: (key: string) => app!.press(key) };
}

const privateData = /private-shop|wizard-choice-ask|private-framework|private-language|private-key|suggested|charge\.event|payout\.event/;

for (const numbered of [false, true]) {
  test(`${numbered ? 'Numbered' : 'Terminal'} keeps all four choices and prior answers intact across Ask and follow-ups`, {
    skip: !numbered && !rich, timeout: 10000,
  }, async t => {
    const ui = await interview(t, numbered);
    ui.agent();
    for (const [field, label] of ['Payouts only', 'SaaS platform', 'Python', 'FIFO endpoint'].entries()) {
      const original = await ui.next('edit');
      const previous = structuredClone(original.summary);
      const initialIndex = original.index;
      assert.equal(original.field, field);
      if (numbered) {
        const output = await ui.see('Choose [');
        assert.match(output, /\? Ask about these options/);
        ui.line('?2');
      } else {
        assert.match(ui.screen(), /\? Ask about this choice/);
        ui.press('home');
        ui.press('down');
        assert.ok(ui.screen().includes(`> ${label}`), ui.screen());
        ui.input.write('?');
      }
      const question = await ui.next('input');
      assert.ok(question.title.includes(`Return to: ${label}`));
      if (field === 3) assert.match(question.lines.join('\n'), /First in, first out/);
      ui.line('What does it mean?');
      await ui.next('busy');
      const answer = await ui.next('input');
      assert.match(answer.lines.join('\n'), /An ordered batch.*docs.straddle.com/);
      assert.ok(ui.questions().at(-1)!.includes(label));
      if (field === 3) {
        ui.line('And retries?');
        await ui.next('busy');
        await ui.next('input');
        assert.match(ui.questions().at(-1)!, /ordered batch[\s\S]*And retries\?/);
        assert.doesNotMatch(ui.questions().at(-1)!, /Payouts|SaaS|Python/);
      }
      ui.line('');
      const restored = await ui.next('edit');
      assert.equal(restored.field, field);
      assert.equal(restored.index, numbered ? initialIndex : 1);
      assert.equal(restored.selected, -1);
      assert.deepEqual(restored.summary, previous);
      assert.equal(existsSync(join(ui.repo, '.straddle-wizard')), false);
      if (numbered) ui.line('2');
      else { assert.ok(ui.screen().includes(`> ${label}`)); ui.press('enter'); }
    }
    assert.doesNotMatch(ui.questions().join('\n'), privateData);
    for (const field of [4, 5]) {
      const page = await ui.next('edit');
      assert.equal(page.field, field);
      assert.deepEqual(page.summary!.slice(0, 4).map(item => item.tag), ['Payouts only', 'SaaS platform', 'Python', 'FIFO endpoint']);
      if (numbered) {
        ui.line('?');
        ui.line('1');
      } else {
        assert.doesNotMatch(ui.screen(), /\? Ask/);
        ui.input.write('?');
        ui.press('enter');
      }
    }
    await ui.next('review');
    if (numbered) ui.line('3');
    else { ui.press('end'); ui.press('enter'); }
    assert.equal(await ui.done, null);
  });
}

test('plain integration asks separately, preserves SDK suggestion and requires a new number', { timeout: 10000 }, async t => {
  const { repo, env, agent, questions } = fixture(t);
  agent();
  writeFiles(repo, { 'package.json': '{"name":"private-shop","dependencies":{"next":"15.0.0"}}', 'tsconfig.json': '{}' });
  const { input, output, line, see } = streams(t);
  const io = new Prompter(input, output, true);
  const done = start('integration', { repo, env, io, bundlePath: undefined, client: undefined, mode: undefined, exclude: [], offerLog: false });
  assert.doesNotMatch(await see('Choose [1]:'), /\? Ask/);
  line('1');
  for (const [field, label] of ['Pay by Bank charges', 'Direct:', 'TypeScript', 'FIFO endpoint'].entries()) {
    const prompt = field === 2 ? 'Choose [1]:' : 'Choose:';
    const before = await see(prompt);
    assert.ok(before.includes(label), before);
    assert.match(before, /\? Ask about these options/);
    line('?');
    await see('Ask about these options');
    line('What are the differences?');
    assert.match(await see('Ask a follow-up'), /An ordered batch/);
    line('');
    const after = await see(prompt);
    assert.ok(after.includes(label));
    if (field === 2) assert.match(after, /suggested: TypeScript/);
    line('2');
  }
  await see('Choose');
  input.write('\x1b');
  assert.equal(await done, 130);
  assert.deepEqual(readReceipt(repo).context.choices, { products: 'payouts', integrationType: 'SaaS', sdk: 'Python', notificationPath: 'FIFO endpoint' });
  assert.equal(questions().length, 4);
  assert.match(questions()[3]!, /FIFO endpoint/);
  assert.doesNotMatch(questions().join('\n'), privateData);
});

test('Esc stops a streaming answer and Ctrl+C only closes the detour', { skip: !rich, timeout: 5000 }, async t => {
  const ui = await interview(t, false);
  ui.agent(`console.log('Partial answer'); setTimeout(() => {}, 7000);`);
  await ui.next('edit');
  ui.press('down');
  ui.input.write('?');
  await ui.next('input');
  const chunks = on(ui.events, 'update', { signal: t.signal });
  ui.line('Can I send money?');
  await ui.next('busy');
  for await (const [text] of chunks) if (text.includes('Partial answer')) break;
  await setImmediate();
  assert.match(ui.screen(), /Partial answer/);
  assert.match(ui.screen(), /… Return to: Payouts only/);
  ui.press('escape');
  const restored = await ui.next('edit');
  assert.equal(restored.index, 1);
  assert.equal(restored.selected, -1);
  assert.doesNotMatch(ui.screen(), /docs.straddle.com/);
  ui.input.write('?');
  await ui.next('input');
  ui.input.write('\x03');
  assert.equal((await ui.next('edit')).index, 1);
  assert.equal(ui.questions().length, 1);
  ui.press('escape');
  await ui.next('menu');
  ui.press('down');
  ui.press('enter');
  assert.equal(await ui.done, null);
});

test('Numbered keeps its default after an empty question, unavailable client, failure and declined download', { timeout: 5000 }, async t => {
  const ui = await interview(t, true);
  await ui.next('edit');
  ui.line('2');
  await ui.next('edit');
  ui.line('3');
  const sdk = await ui.next('edit');
  assert.equal(sdk.index, 4);
  const previous = structuredClone(sdk.summary);
  for (const outcome of ['empty', 'unavailable', 'failure', 'declined', 'offline', 'missing']) {
    ui.line('?');
    const question = await ui.next('input');
    assert.match(question.title, /Return to: SDK/);
    if (outcome === 'empty') ui.line('');
    else {
      if (outcome === 'failure') ui.agent('process.exit(7);');
      if (outcome === 'declined') delete ui.env.STRADDLE_WIZARD_BUNDLE;
      if (outcome === 'offline') ui.env.STRADDLE_WIZARD_OFFLINE = '1';
      if (outcome === 'missing') {
        const old = join(ui.env.HOME!, 'older');
        writeFiles(old, { 'plugin.json': '{"version":"0.1.6"}' });
        ui.env.STRADDLE_WIZARD_BUNDLE = old;
      }
      ui.line('Which SDK?');
      await ui.next('busy');
      if (outcome === 'declined') {
        const consent = await ui.next('menu');
        assert.equal(consent.items[consent.index]!.label, 'Skip download');
        ui.line('?');
        ui.line('');
      }
      const answer = await ui.next('input');
      const body = answer.lines.join('\n');
      assert.match(body, /https:\/\/docs.straddle.com/);
      assert.match(body, outcome === 'unavailable' ? /No local agent/ : outcome === 'failure' ? /could not answer/
        : outcome === 'declined' ? /No verified plugin/ : outcome === 'offline' ? /offline/ : /does not include straddle-ask/);
      ui.input.write('\x1b');
    }
    const restored = await ui.next('edit');
    assert.equal(restored.index, 4);
    assert.equal(restored.selected, -1);
    assert.deepEqual(restored.summary, previous);
  }
  assert.equal(ui.questions().length, 1);
  ui.line('0');
  await ui.next('menu');
  ui.line('2');
  assert.equal(await ui.done, null);
});

test('question marks edit text and filters without opening Ask from the draft navigation or approvals', { skip: !rich, timeout: 5000 }, async t => {
  const ui = await interview(t, false);
  await ui.next('edit');
  ui.input.write('/');
  ui.input.write('foo?');
  assert.match(ui.screen(), /Filter: +foo\?/);
  assert.doesNotMatch(ui.screen(), /\? Ask/);
  ui.press('escape');
  ui.press('tab');
  ui.input.write('?');
  assert.doesNotMatch(ui.screen(), /\? Ask/);
  ui.press('escape');
  ui.input.write('?');
  await ui.next('input');
  ui.input.write('?');
  assert.match(ui.screen(), / +\?$/m);
  ui.press('escape');
  await ui.next('edit');
  ui.press('escape');
  await ui.next('menu');
  ui.input.write('?');
  assert.match(ui.screen(), /Filter: +\?/);
  ui.press('escape');
  ui.press('down');
  ui.press('enter');
  assert.equal(await ui.done, null);
  assert.deepEqual(ui.questions(), []);
});

test('plain text accepts punctuation, approvals retry and a pipe never enters Ask', { timeout: 3000 }, async t => {
  const { input, output, see, line } = streams(t);
  const io = new Prompter(input, output, true);
  const answer = io.ask('Framework? ');
  await see('Framework?');
  line('?');
  assert.equal(await answer, '?');
  const options = [{ label: 'Approve', value: true }, { label: 'Cancel', value: false }];
  const approval = io.choose('Save?', options);
  assert.doesNotMatch(await see('Choose:'), /\? Ask/);
  line('?');
  assert.match(await see('Choose:'), /Enter a number/);
  line('2');
  assert.equal(await approval, false);
  const pipe = new PassThrough();
  pipe.end('?\n2\n');
  const piped = new Prompter(pipe, output);
  const result = await piped.choose('Product', options, undefined, undefined, async () => assert.fail('Ask ran in a pipe'));
  assert.equal(result, false);
  assert.doesNotMatch(await see('Enter a number'), /\? Ask/);
});
