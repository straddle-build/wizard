import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAsk } from '../src/ask.ts';
import { tempDir, writeFiles } from './helpers.ts';
import { askAboutChoice, inlineAnswer } from '../src/choice-ask.ts';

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
