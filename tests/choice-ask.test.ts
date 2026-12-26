import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, on, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { askPermissionNotice, runAsk } from '../src/ask.ts';
import stripAnsi from 'strip-ansi';
import { askAboutChoice, inlineAnswer } from '../src/choice-ask.ts';
import { start } from '../src/journey.ts';
import { Workspace } from '../src/preview.ts';
import { newReceipt } from '../src/receipt.ts';
import { Prompter } from '../src/ui.ts';
import { Numbered, type Page } from '../src/workspace-screen.ts';
import type { Terminal } from '../src/workspace-tui.ts';
import { ASK_STREAM, CODEX_ASK_STREAM, SKILLS_SOURCE, readReceipt, releaseServer, tempDir, writeFiles } from './helpers.ts';
function fixture(t: TestContext) {
  const root = tempDir('choice-ask');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'private-shop');
  const bundle = join(root, 'plugin');
  const log = join(root, 'questions');
  const calls = join(root, 'calls');
  const pid = join(root, 'pid');
  mkdirSync(repo);
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  const env: NodeJS.ProcessEnv = { HOME: root, XDG_CONFIG_HOME: join(root, '.config'), PATH: root, STRADDLE_WIZARD_BUNDLE: bundle, STRADDLE_API_KEY: 'private-key', STRADDLE_ENVIRONMENT: 'sandbox' };
  const agent = (reply = `docs('webhooks/overview', 'An ordered batch of events.'); answer('An ordered batch of events.');`, name = 'claude', opts: { loggedIn?: boolean } = {}) => {
    const loggedIn = opts.loggedIn ?? true;
    const file = join(root, name);
    if (name === 'codex') {
      writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('codex-cli 0.140.0'); process.exit(0); }
if (process.argv[2] === 'login') { console.log(${JSON.stringify(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in')}); process.exit(${loggedIn ? 0 : 1}); }
if (process.argv[2] === 'plugin') { console.log('[]'); process.exit(0); }
if (process.argv[2] === 'exec' && process.argv[3] === '--help') { console.log('--sandbox --config --disable --cd --skip-git-repo-check --ephemeral --json'); process.exit(0); }
if (process.argv.includes('mcp') && process.argv.includes('list')) {
  console.log(process.argv.includes('-c') ? JSON.stringify([{ name: 'straddle-docs', enabled: true, transport: { type: 'streamable_http', url: 'https://mcp.straddle.com/docs' } }]) : '[]');
  process.exit(0);
}
if (process.argv[2] === 'exec') {
  const prompt = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(${JSON.stringify(calls)}, 'codex\\n');
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(prompt) + '\\n');
  ${CODEX_ASK_STREAM}
  ${reply}
  finish();
}
`);
      chmodSync(file, 0o755);
      return;
    }
    writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--help') {
  console.log('--no-session-persistence --restricted --setting-sources --strict-mcp-config --mcp-config --tools --disable-slash-commands --permission-mode --permission-prompts --allowedTools --settings --output-format --include-partial-messages --append-system-prompt[-file]');
  process.exit(0);
}
if (process.argv[2] === 'status') {
  console.log(${JSON.stringify(loggedIn ? 'Logged in as dev@example.com' : 'Not logged in')});
  process.exit(${loggedIn ? 0 : 1});
}
if (['--version', 'plugin', 'login', 'mcp'].includes(process.argv[2])) {
  console.log('1.0.0');
  process.exit(0);
}
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({ loggedIn: ${loggedIn} }));
  process.exit(${loggedIn ? 0 : 1});
} else {
  fs.appendFileSync(${JSON.stringify(calls)}, '${name}\\n');
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.at(-1)) + '\\n');
  ${ASK_STREAM}
  ${reply}
}
`);
    chmodSync(file, 0o755);
  };
  const questions = (): string[] => existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
  const called = (): string[] => existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [];
  const launched = () => existsSync(calls);
  const stall = `fs.writeFileSync(${JSON.stringify(`${pid}.tmp`)}, String(process.pid));
  fs.renameSync(${JSON.stringify(`${pid}.tmp`)}, ${JSON.stringify(pid)});
  setTimeout(() => {}, 15000);`;
  const hang = () => agent(stall);
  const hangProbe = () => writeFileSync(join(root, 'claude'), `#!${process.execPath}\nconst fs = require('node:fs');\n${stall}`, { mode: 0o755 });
  const running = async () => {
    while (!existsSync(pid)) await sleep(10, undefined, { signal: t.signal });
    const id = Number(readFileSync(pid, 'utf8'));
    rmSync(pid);
    return id;
  };
  const stopped = (id: number) => assert.throws(() => process.kill(id, 0), { code: 'ESRCH' });
  return { repo, env, agent, questions, called, launched, hang, hangProbe, running, stopped };
}

test('a fresh Workbench Ask offers download consent before any release request', async t => {
  const { repo, env, agent, launched } = fixture(t);
  agent();
  delete env.STRADDLE_WIZARD_BUNDLE;
  let requested = false;
  t.mock.method(globalThis, 'fetch', async () => { requested = true; throw new Error('Unexpected request'); });
  const workspace = new Workspace({
    show() { assert.fail('Expected the Workbench host'); },
    release() { },
    async runWorkbench(host) {
      let prompts = 0;
      const result = await host.ask('What is FIFO?', 'claude', t.signal, () => { }, async () => {
        prompts++;
        return false;
      });
      assert.equal(prompts, 1);
      assert.equal(result?.answered, false);
      assert.match(result!.text, /No verified plugin/);
      return 0;
    },
  });
  t.after(() => workspace.release());
  await workspace.home({ repo, env, bundlePath: undefined }, async () => { assert.fail('Unexpected command'); });
  assert.equal(requested, false);
  assert.equal(launched(), false);
});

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
  nested.on('spawn', () => {
    fs.writeFileSync(require('node:path').join(process.env.HOME, 'cwd'), process.cwd());
    guideAnswer('Ready for review.');
  });`);
  const controller = new AbortController();
  let output = '';
  const code = await runAsk({
    env, question: 'What is FIFO?', signal: controller.signal,
    write(chunk) {
      output += chunk;
      if (output.includes('Checking sources')) controller.abort();
    },
  });
  assert.equal(code, 130);
  assert.doesNotMatch(output, /Open in your agent/);
  const cwd = readFileSync(join(env.HOME!, 'cwd'), 'utf8');
  assert.equal(existsSync(cwd), false);
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});

test('a follow-up carries public FIFO context but another decision starts fresh', async t => {
  const { agent, questions, env } = fixture(t);
  agent();
  const input = ['How does it work?', 'How do I retry?', '', 'Which should I choose?', ''];
  const prompt = async () => input.shift() ?? null;
  const ask = (question: string) => inlineAnswer(question, { env, bundlePath: undefined, client: undefined }, t.signal, async () => false);
  await askAboutChoice('notificationPath', 1, env, prompt, ask);
  await askAboutChoice('sdk', undefined, env, prompt, ask);
  const [initial, followUp, next] = questions();
  assert.match(initial!, /Payment updates: FIFO endpoint\nHow does it work\?/);
  assert.match(followUp!, /How does it work\?[\s\S]+An ordered batch[\s\S]+How do I retry\?/);
  assert.doesNotMatch(followUp!, /Asking Claude|private-key/);
  assert.match(next!, /SDK: TypeScript, Python, Ruby, C#, Go/);
  assert.doesNotMatch(next!, /FIFO|ordered batch|suggested/);
});

test('a follow-up keeps an answer that names a payment field, but private text in the follow-up itself is not sent', async t => {
  const { agent, questions, env } = fixture(t);
  agent(`docs('guides/payments', 'Set payment_date on each charge.'); answer('Set payment_date on each charge.');`);
  const input = ['How does it work?', 'Can I change it later?', 'What about chg_12345?', ''];
  const answers: (string | undefined)[] = [];
  await askAboutChoice('products', 0, env, async (_placeholder, answer) => {
    answers.push(answer);
    return input.shift() ?? null;
  }, (question, asked) => inlineAnswer(question, { env, bundlePath: undefined, client: undefined, asked }, t.signal, async () => false));
  const sent = questions();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /Set payment_date on each charge[\s\S]+Can I change it later\?/);
  assert.match(answers.at(-1)!, /Remove the credential, paykey, payment ID or personal detail before asking/);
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
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: '1' };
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

function interrupts(t: TestContext) {
  let count = 0;
  const listener = () => { count++; };
  process.on('SIGINT', listener);
  t.after(() => { process.off('SIGINT', listener); });
  return () => count;
}

async function rig(t: TestContext, numbered: boolean, section?: string) {
  const f = fixture(t);
  const { input, output, line, see } = streams(t);
  const events = new EventEmitter();
  const pages = on(events, 'page', { signal: t.signal });
  const ui = numbered ? new Numbered() : new (await import('../src/workspace-tui.ts')).Terminal(input, output);
  if (numbered || section) {
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => typeof chunk === 'string' ? output.write(chunk) : write(chunk));
  }
  if (numbered) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    t.after(() => { Object.defineProperty(process, 'stdin', descriptor); });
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
    async discardInput() {
      if (ui instanceof Numbered) await ui.discardInput();
    },
  }, section);
  workspace.project(f.repo);
  t.after(() => workspace.release());
  const next = async (kind: Page['kind']): Promise<Page> => {
    const [page] = (await pages.next()).value;
    assert.equal(page.kind, kind, page.title);
    await setImmediate();
    await setImmediate();
    return page;
  };
  return { ...f, workspace, input, line, see, next, events, screen: () => app!.screen().join('\n'), press: (key: string) => app!.press(key) };
}

async function interview(t: TestContext, numbered: boolean) {
  const ui = await rig(t, numbered);
  const context = newReceipt({ repo: ui.repo, program: 'integration', pid: process.pid }).context;
  context.language.value = 'private-language';
  context.framework.value = 'private-framework';
  const done = ui.workspace.configure(context, {
    repo: ui.repo, env: ui.env, io: ui.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, { 'private-language': 'Go' });
  const setup = await ui.next('menu');
  if (numbered) ui.line(String(setup.items.length));
  else { ui.press('end'); ui.press('enter'); }
  return { ...ui, done };
}

const privateData = /private-shop|wizard-choice-ask|private-framework|private-language|private-key|suggested|charge\.event|payout\.event/;

for (const numbered of [false, true]) {
  test(`${numbered ? 'Numbered' : 'Terminal'} keeps upfront choices and Advanced payment updates intact across Ask and follow-ups`, {
    skip: !numbered && !rich, timeout: 30000,
  }, async t => {
    const ui = await interview(t, numbered);
    ui.agent();
    for (const [field, label] of ['Payouts only', 'SaaS platform', 'Python'].entries()) {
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
      if (!numbered) assert.match(ui.screen(), /Public docs\. Your question goes to your chosen agent\./);
      ui.line('What does it mean?');
      await ui.next('busy');
      const answer = await ui.next('input');
      assert.match(answer.lines.join('\n'), /An ordered batch.*docs.straddle.com/);
      assert.ok(ui.questions().at(-1)!.includes(label));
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
    const clientPage = await ui.next('edit');
    assert.equal(clientPage.field, 4);
    assert.deepEqual(clientPage.summary!.slice(0, 4).map(item => item.tag), ['Payouts only', 'SaaS platform', 'Python', 'Webhook (default)']);
    if (numbered) {
      await ui.see('Choose [');
      ui.line('g4');
    } else {
      ui.input.write('4');
    }
    const deliveryPage = await ui.next('edit');
    assert.equal(deliveryPage.field, 3);
    assert.equal(deliveryPage.title, 'Payment updates (Advanced)');
    const beforeDelivery = structuredClone(deliveryPage.summary);
    if (numbered) {
      await ui.see('Choose [');
      ui.line('?2');
    } else {
      ui.press('home');
      ui.press('down');
      assert.ok(ui.screen().includes('> FIFO endpoint'), ui.screen());
      ui.input.write('?');
    }
    const deliveryQuestion = await ui.next('input');
    assert.ok(deliveryQuestion.title.includes('Return to: FIFO endpoint'));
    assert.match(deliveryQuestion.lines.join('\n'), /First in, first out/);
    ui.line('What does it mean?');
    await ui.next('busy');
    await ui.next('input');
    ui.line('And retries?');
    await ui.next('busy');
    await ui.next('input');
    assert.match(ui.questions().at(-1)!, /ordered batch[\s\S]*And retries\?/);
    assert.doesNotMatch(ui.questions().at(-1)!, /Payouts|SaaS|Python/);
    ui.line('');
    const restoredDelivery = await ui.next('edit');
    assert.equal(restoredDelivery.field, 3);
    assert.deepEqual(restoredDelivery.summary, beforeDelivery);
    if (numbered) ui.line('2');
    else { assert.ok(ui.screen().includes('> FIFO endpoint')); ui.press('enter'); }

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

test('plain integration skips auto-detected SDK, asks two upfront choices plus Advanced payment updates, and requires a new number', { timeout: 30000 }, async t => {
  const { repo, env, agent, questions } = fixture(t);
  agent();
  const releases = await releaseServer([{ tag: 'v0.1.2' }]);
  t.after(() => releases.close());
  env.STRADDLE_WIZARD_RELEASES = releases.url;
  writeFiles(repo, { 'package.json': '{"name":"private-shop","dependencies":{"next":"15.0.0"}}', 'tsconfig.json': '{}' });
  const { input, output, line, see } = streams(t);
  const io = new Prompter(input, output, true);
  const done = start('integration', { repo, env, io, bundlePath: undefined, client: undefined, mode: undefined, exclude: [], offerLog: false });
  const ready = await see('Choose [1]:');
  assert.doesNotMatch(ready, /\? Ask/);
  assert.match(ready, /SDK\s+TypeScript \(detected from TypeScript\)/);
  assert.match(ready, /Advanced: payment updates/);
  line('4');
  const advBefore = await see('Choose [1]:');
  assert.match(advBefore, /FIFO endpoint/);
  assert.match(advBefore, /\? Ask about these options/);
  line('?');
  await see('Ask about these options');
  line('What are the differences?');
  assert.match(await see('Ask a follow-up'), /An ordered batch/);
  line('');
  await see('Choose [1]:');
  line('2');
  const readyAfter = await see('Choose [1]:');
  assert.match(readyAfter, /FIFO endpoint \(Advanced, your choice\)/);
  line('1');
  for (const label of ['Pay by Bank charges', 'Direct:']) {
    const before = await see('Choose:');
    assert.ok(before.includes(label), before);
    assert.match(before, /\? Ask about these options/);
    line('?');
    await see('Ask about these options');
    line('What are the differences?');
    assert.match(await see('Ask a follow-up'), /An ordered batch/);
    line('');
    const after = await see('Choose:');
    assert.ok(after.includes(label));
    line('2');
  }
  await see('Choose');
  input.write('\x1b');
  assert.equal(await done, 130);
  const receipt = readReceipt(repo);
  assert.deepEqual(receipt.context.choices, { products: 'payouts', integrationType: 'SaaS', sdk: 'TypeScript', notificationPath: 'FIFO endpoint' });
  assert.equal(receipt.context.sdkSource, 'detected');
  assert.equal(receipt.context.notificationSource, 'developer');
  assert.equal(questions().length, 3);
  assert.match(questions()[0]!, /FIFO endpoint/);
  assert.doesNotMatch(questions().join('\n'), privateData);
});

test('Esc stops a streaming answer and Ctrl+C only closes the detour', { skip: !rich, timeout: 5000 }, async t => {
  const ui = await interview(t, false);
  const interrupted = interrupts(t);
  ui.agent(`guideAnswer('Partial answer from Docs.'); setTimeout(() => {}, 7000);`);
  await ui.next('edit');
  ui.press('down');
  ui.input.write('?');
  await ui.next('input');
  const chunks = on(ui.events, 'update', { signal: t.signal });
  ui.line('Can I send money?');
  await ui.next('busy');
  for await (const [text] of chunks) if (text.includes('Checking sources')) break;
  await setImmediate();
  assert.doesNotMatch(ui.screen(), /Partial answer/);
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
  // A terminal with the kitty keyboard protocol reports the held key again, then its release.
  ui.input.write('\x1b[99;5:2u');
  ui.input.write('\x1b[99;5:3u');
  await setImmediate();
  assert.equal(interrupted(), 0);
  ui.input.write('?');
  await ui.next('input');
  ui.press('escape');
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
    if (outcome === 'empty') {
      ui.line('');
      // A second Enter that arrives while the choice returns must not accept its default.
      await setImmediate();
      ui.input.write('\r');
    } else {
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

for (const numbered of [false, true]) {
  test(`${numbered ? 'Numbered' : 'Terminal'} section workspace asks about a guided choice and returns to it`, {
    skip: !numbered && !rich, timeout: 30000,
  }, async t => {
    const ui = await rig(t, numbered, 'Plan');
    ui.agent();
    // A release host that never answers, so the download is still running when Esc cancels it.
    const releases = createServer(() => { });
    await new Promise<void>(resolve => releases.listen(0, '127.0.0.1', resolve));
    t.after(() => { releases.closeAllConnections(); releases.close(); });
    ui.env.STRADDLE_WIZARD_RELEASES = `http://127.0.0.1:${(releases.address() as AddressInfo).port}/releases`;
    const choose = (option: number) => {
      if (numbered) ui.line(String(option));
      else {
        ui.press('home');
        for (let i = 1; i < option; i++) ui.press('down');
        ui.press('enter');
      }
    };
    const done = start('integration', {
      repo: ui.repo, env: ui.env, io: ui.workspace, workspace: ui.workspace, bundlePath: undefined, client: undefined, mode: undefined, exclude: [], offerLog: false,
    });
    await ui.next('menu');
    choose(1);
    const products = await ui.next('menu');
    assert.equal(products.title, 'What do you want to build?');
    if (numbered) {
      assert.match(await ui.see('Choose ['), /\? Ask about these options\n/);
      ui.line('?');
    } else {
      assert.match(ui.screen(), /\? Ask/);
      ui.press('down');
      ui.input.write('?');
    }
    assert.equal((await ui.next('input')).title, 'Return to: Products');
    ui.line('Which one sends money?');
    await ui.next('busy');
    assert.match((await ui.next('input')).lines.join('\n'), /An ordered batch/);
    ui.line('');
    const restored = await ui.next('menu');
    assert.equal(restored.title, products.title);
    assert.equal(restored.index, numbered ? 0 : 1);
    if (!numbered) {
      ui.input.write('f');
      ui.input.write('?');
      assert.match(ui.screen(), /Filter: +f\?/);
      ui.press('escape');
    }
    choose(2);
    for (const title of ['How does your business use Straddle?', 'Which Straddle SDK?']) {
      const page = await ui.next('menu');
      assert.equal(page.title, title);
      assert.equal(page.askable, true);
      choose(2);
    }
    assert.equal((await ui.next('busy')).title, 'Downloading and verifying Straddle skills…');
    ui.input.write('\x1b');
    assert.equal(await done, 130);
    const receipt = readReceipt(ui.repo);
    assert.deepEqual(receipt.context.choices, { products: 'payouts', integrationType: 'SaaS', sdk: 'Python', notificationPath: 'webhook endpoint' });
    assert.equal(receipt.context.sdkSource, 'developer');
    assert.equal(receipt.context.notificationSource, 'default');
    assert.equal(ui.questions().length, 1);
    assert.match(ui.questions()[0]!, /\nProducts: Charges, Payouts only, Charges and payouts, Decide with my agent\nWhich one sends money\?$/);
    assert.doesNotMatch(ui.questions()[0]!, privateData);
  });
}

test('choosing a default during a draft question fills Coding agent and skips the second picker', { timeout: 10000 }, async t => {
  const ui = await interview(t, true);
  ui.agent();
  ui.agent(undefined, 'codex');
  await ui.next('edit');
  ui.line('?');
  await ui.next('input');
  ui.line('How do charges work?');
  await ui.next('busy');
  await ui.next('menu');
  ui.line('2');
  await ui.next('busy');
  await ui.next('input');
  ui.line('');
  for (const field of [0, 1, 2]) {
    const page = await ui.next('edit');
    assert.equal(page.field, field);
    assert.equal(page.summary![4]!.tag, 'Codex');
    ui.line('1');
  }
  assert.equal((await ui.next('edit')).field, 5);
  assert.deepEqual(ui.called(), ['codex']);
  assert.equal(loadAgentPreference(ui.env), 'codex');
  ui.line('0');
  await ui.next('menu');
  ui.line('2');
  assert.equal(await ui.done, null);
});

test('a draft that chose Codex answers inline choices directly with Codex and its permission notice', { timeout: 5000 }, async t => {
  const ui = await interview(t, true);
  ui.agent();
  ui.agent(`docs('webhooks/overview/polling', 'Codex answered FIFO details.'); answer('Codex answered FIFO details.');`, 'codex');
  for (const field of [0, 1, 2]) {
    assert.equal((await ui.next('edit')).field, field);
    ui.line('1');
  }
  const client = await ui.next('edit');
  ui.line(String(client.items.findIndex(item => item.label === 'Codex') + 1));
  await ui.next('edit');
  ui.line('g4');
  const updates = await ui.next('edit');
  ui.line('?2');
  await ui.next('input');
  ui.line('How does FIFO work?');
  await ui.next('busy');
  const body = (await ui.next('input')).lines.join('\n');
  assert.match(body, /Codex answered FIFO details\./);
  assert.ok(body.includes(askPermissionNotice('codex')));
  assert.deepEqual(ui.called(), ['codex']);
  ui.input.write('\x1b');
  const restored = await ui.next('edit');
  assert.equal(restored.field, 3);
  assert.deepEqual(restored.summary, updates.summary);
  ui.line('0');
  assert.equal((await ui.next('edit')).field, 5);
  ui.line('0');
  await ui.next('menu');
  ui.line('2');
  assert.equal(await ui.done, null);
});

test('a draft that chose Cursor offers supported Ask choices before sending anything and preserves Cursor on Open in your agent', { timeout: 5000 }, async t => {
  const ui = await interview(t, true);
  ui.agent();
  ui.agent(undefined, 'codex');
  ui.agent(undefined, 'cursor-agent');
  for (const field of [0, 1, 2]) {
    assert.equal((await ui.next('edit')).field, field);
    ui.line('1');
  }
  const client = await ui.next('edit');
  ui.line(String(client.items.findIndex(item => item.label === 'Cursor') + 1));
  await ui.next('edit');
  ui.line('g4');
  const updates = await ui.next('edit');
  ui.line('?2');
  await ui.next('input');
  for (const question of ['Is private-key safe to send?', 'Why did pay_12345 fail?']) {
    ui.line(question);
    const refusal = (await ui.next('input')).lines.join('\n');
    assert.match(refusal, /Your question was not sent/);
    assert.doesNotMatch(refusal, /private-key|pay_12345|Open in your agent/);
    assert.equal(ui.launched(), false);
  }
  ui.line('How do FIFO retries work?');
  await ui.next('busy');
  const choice = await ui.next('menu');
  assert.match(choice.lines.join('\n'), /Cursor can't run Ask[\s\S]*not sent to another agent/);
  assert.deepEqual(choice.items.map(i => i.label), ['Claude Code', 'Codex', 'Open in your agent']);
  assert.equal(ui.launched(), false);
  ui.line('3');
  const body = (await ui.next('input')).lines.join('\n');
  assert.match(body, /Cursor does not support headless Ask in Wizard/);
  assert.match(body, /was not sent to another agent/);
  assert.match(body, /Open in your agent \(no automatic send\):[\s\S]*Use the straddle-ask skill\./);
  assert.match(body, /https:\/\/docs\.straddle\.com\/webhooks\/overview\/polling/);
  assert.match(body, /How do FIFO retries work\?/);
  assert.doesNotMatch(body, /private-key|pay_12345/);
  assert.equal(ui.launched(), false);
  ui.input.write('\x1b');
  const restored = await ui.next('edit');
  assert.equal(restored.field, 3);
  assert.deepEqual(restored.summary, updates.summary);
  ui.line('0');
  assert.equal((await ui.next('edit')).field, 5);
  ui.line('0');
  await ui.next('menu');
  ui.line('2');
  assert.equal(await ui.done, null);
});

test('a choice question warns when its default cannot be saved and uses the pick for this detour', { timeout: 10000 }, async t => {
  const { env, agent, called } = fixture(t);
  agent();
  agent(undefined, 'codex');
  env.XDG_CONFIG_HOME = join(env.PATH!, 'claude');
  const { input, output, line, see } = streams(t);
  const done = new Prompter(input, output, true).askChoice('products', { env, client: undefined, bundlePath: undefined });
  await see('Ask about these options');
  line('What about pay_12345?');
  const refused = await see('Ask a follow-up');
  assert.match(refused, /Your question was not sent/);
  assert.doesNotMatch(refused, /Choose:|Open in your agent/);
  assert.deepEqual(called(), []);
  line('How do charges work?');
  await see('Choose:');
  line('2');
  assert.match(await see('Ask a follow-up'), /Could not save your agent preference.*Continuing with this session only/);
  assert.deepEqual(called(), ['codex']);
  line('');
  await done;
});

test('plain integration choice Ask uses saved Codex directly and offers a choice when the saved agent is signed out', { timeout: 10000 }, async t => {
  const { repo, env, agent, called } = fixture(t);
  agent(`docs('guides/payments/overview', 'Claude answered plain choice.'); answer('Claude answered plain choice.');`, 'claude', { loggedIn: true });
  agent(`docs('guides/payments/overview', 'Codex answered plain choice.'); answer('Codex answered plain choice.');`, 'codex', { loggedIn: true });
  saveAgentPreference(env, 'codex');
  writeFiles(repo, { 'package.json': '{"name":"private-shop","dependencies":{"next":"15.0.0"}}', 'tsconfig.json': '{}' });
  const { input, output, line, see } = streams(t);
  const io = new Prompter(input, output, true);
  const done = start('integration', { repo, env, io, bundlePath: undefined, client: undefined, mode: undefined, exclude: [], offerLog: false });
  await see('Choose [1]:');
  line('1');
  await see('Choose:');
  line('?');
  await see('Ask about these options');
  line('What are charges?');
  const codexAnswer = await see('Ask a follow-up');
  assert.match(codexAnswer, /Codex answered plain choice\./);
  assert.ok(codexAnswer.includes(askPermissionNotice('codex')));
  assert.deepEqual(called(), ['codex']);
  agent(undefined, 'codex', { loggedIn: false });
  line('How does that affect a refund?');
  const expired = await see('Choose:');
  assert.match(expired, /Codex is not signed in[\s\S]*not sent to another agent[\s\S]*1\) Claude Code/);
  assert.deepEqual(called(), ['codex']);
  line('1');
  assert.match(await see('Ask a follow-up'), /Claude answered plain choice\./);
  assert.deepEqual(called(), ['codex', 'claude']);
  assert.equal(loadAgentPreference(env), 'codex');
  line('');
  await see('Choose:');
  line('1');
  await see('Choose:');
  line('?');
  await see('Ask about these options');
  line('What is Direct?');
  const blocked = await see('Choose:');
  assert.match(blocked, /Codex: Sign in with codex login[\s\S]*not sent to another agent[\s\S]*1\) Claude Code/);
  line('1');
  const claudeAnswer = await see('Ask a follow-up');
  assert.match(claudeAnswer, /Claude answered plain choice\./);
  assert.ok(claudeAnswer.includes(askPermissionNotice('claude')));
  assert.deepEqual(called(), ['codex', 'claude', 'claude']);
  assert.equal(loadAgentPreference(env), 'codex');
  line('');
  await see('Choose:');
  input.write('\x1b');
  assert.equal(await done, 130);
});

test('a numbered setup detour preserves the draft, detects an agent installed meanwhile, and an unlisted agent skips the mode question', { timeout: 5000 }, async t => {
  const ui = await interview(t, true);
  for (const field of [0, 1, 2]) {
    assert.equal((await ui.next('edit')).field, field);
    ui.line('1');
  }
  const picker = await ui.next('edit');
  assert.equal(picker.title, 'Where do you want to work?');
  assert.deepEqual(picker.items.map(i => i.label), ['Use an existing agent', 'Install or configure an agent']);
  ui.line('2');
  await ui.next('menu');
  ui.line('/opencode');
  ui.line('1');
  const entry = await ui.next('info');
  assert.match(entry.title, /OpenCode/);
  assert.match(entry.lines.join('\n'), /opencode auth login/);
  ui.line('0');
  await ui.next('menu');
  ui.agent();
  ui.line('0');
  const restored = await ui.next('edit');
  assert.deepEqual(restored.summary, picker.summary);
  assert.deepEqual(restored.items.map(i => i.label), ['Claude Code', 'Use an existing agent', 'Install or configure an agent']);
  ui.line('2');
  const review = await ui.next('review');
  assert.match(review.summary![5]!.tag!, /Use existing session/);
  assert.match(review.lines.join('\n'), /straddle-plan-visual\.html/);
  assert.doesNotMatch(review.lines.join('\n'), /private-key|undefined/);
  ui.line('3');
  assert.equal(await ui.done, null);
  assert.equal(ui.launched(), false);
});

async function readiness(t: TestContext) {
  const ui = await rig(t, true);
  const context = newReceipt({ repo: ui.repo, program: 'integration', pid: process.pid }).context;
  const done = ui.workspace.configure(context, {
    repo: ui.repo, env: ui.env, io: ui.workspace, exclude: [], offerLog: false,
    client: 'claude', mode: 'auto', bundlePath: SKILLS_SOURCE,
  }, {});
  const setup = await ui.next('menu');
  ui.line(String(setup.items.length));
  for (const field of [0, 1, 2]) {
    assert.equal((await ui.next('edit')).field, field);
    ui.line('1');
  }
  assert.equal((await ui.next('review')).items[0]!.label, 'Check skills and agent');
  return { ...ui, done };
}

test('Esc stops the agent probe before returning to the draft', { timeout: 10000 }, async t => {
  const ui = await readiness(t);
  ui.hangProbe();
  ui.line('1');
  await ui.next('busy');
  await ui.next('busy');
  const pid = await ui.running();
  ui.input.write('\x1b');
  await ui.next('review');
  ui.stopped(pid);
  ui.line('3');
  assert.equal(await ui.done, null);
});

test('a missing CLI at the readiness check switches the draft to an existing agent instead of keeping that CLI', { timeout: 10000 }, async t => {
  const ui = await readiness(t);
  ui.line('1');
  await ui.next('busy');
  await ui.next('busy');
  const failed = await ui.next('menu');
  assert.match(failed.lines.join('\n'), /couldn’t run Claude Code/);
  ui.line('4');
  const review = await ui.next('review');
  assert.deepEqual(review.summary!.slice(4).map(item => item.tag), ['Existing agent', 'Use existing session']);
  assert.equal(review.items[0]!.label, 'Check skills');
  ui.line('3');
  assert.equal(await ui.done, null);
});

test('plain Esc and Ctrl+C stop a running answer and return to the same choice', { timeout: 10000 }, async t => {
  const { repo, env, hang, running, stopped } = fixture(t);
  hang();
  const interrupted = interrupts(t);
  const { input, output, line, see } = streams(t);
  const io = new Prompter(input, output, true);
  const done = start('integration', { repo, env, io, bundlePath: undefined, client: undefined, mode: undefined, exclude: [], offerLog: false });
  await see('Choose [1]:');
  line('1');
  await see('Choose:');
  for (const key of ['\x1b', '\x03']) {
    line('?');
    await see('Ask about these options');
    line('Can I send money?');
    const agent = await running();
    input.write(key);
    assert.match(await see('Choose:'), /Pay by Bank charges[\s\S]+\? Ask about these options/);
    stopped(agent);
  }
  assert.equal(interrupted(), 0);
  input.write('\x1b');
  assert.equal(await done, 130);
  assert.equal(readReceipt(repo).context.choices, null);
});

test('Numbered Esc and Ctrl+C stop a running answer and return to the same choice', { timeout: 10000 }, async t => {
  const ui = await interview(t, true);
  ui.hang();
  const interrupted = interrupts(t);
  const original = await ui.next('edit');
  for (const key of ['\x1b', '\x03']) {
    ui.line('?');
    await ui.next('input');
    ui.line('Can I send money?');
    await ui.next('busy');
    const agent = await ui.running();
    ui.input.write(key);
    const restored = await ui.next('edit');
    assert.equal(restored.field, 0);
    assert.equal(restored.index, original.index);
    assert.equal(restored.selected, -1);
    ui.stopped(agent);
  }
  assert.equal(interrupted(), 0);
  ui.line('0');
  await ui.next('menu');
  ui.line('2');
  assert.equal(await ui.done, null);
});
