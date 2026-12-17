import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  attachCompanionRun, declineCompanionRun, findPendingCompanionForHome, resolveCompanionRunForPane,
  runCompanionAgentCommand,
} from '../src/companion.ts';
import { runCompanionWorkbench } from '../src/companion-workbench.ts';
import { approvalHash } from '../src/progress.ts';
import { INTEGRATION_PLAN, PLAN_VISUAL } from '../src/programs.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { CLI, ROOT, guard, tempDir, writeFiles } from './helpers.ts';

const question = {
  id: 'question-2', number: 'Q2', title: 'Connect a bank', prompt: 'Which bank flow?', recommendedOptionId: 'bridge',
  options: [
    {
      id: 'bridge', label: 'Straddle Bridge', summary: 'Create a Paykey', tradeoffs: ['Hosted UI'],
      steps: [{ id: 'charge', title: 'POST /v1/charges', detail: 'Customer', object: 'Webhook' }]
    },
    { id: 'plaid', label: 'Plaid Link', steps: [{ id: 'link', title: 'Connect', detail: 'Collect a Paykey' }] },
  ],
};
const plan = `# Straddle integration plan
- Plan state: Draft
- Approval: none

## Decisions
| # | Decision | Answer | Source | Why |
| --- | --- | --- | --- | --- |
| 1 | SDK | TypeScript | developer | already installed |
| 2 | Bank connection | open (round 1) | open | awaiting answer |
`;

const codex = { CODEX_THREAD_ID: 'test-thread-1' };
const omp = { PI_SESSION_ID: 'omp-session', PI_TERMINAL_OWNER_PID: String(process.pid), OMP_BASH_SESSION: `omp-session@${process.pid}` };

function fixture(t: TestContext, session: NodeJS.ProcessEnv = { CLAUDE_CODE_SESSION_ID: 'test-session-1', CLAUDE_PID: String(process.pid) }) {
  const root = tempDir('companion');
  let closePane: (() => void) | undefined;
  t.after(() => {
    closePane?.();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, 'shop');
  mkdirSync(repo);
  const state = join(root, 'state');
  const dir = join(state, 'straddle-wizard', 'companion');
  const key = createHash('sha256').update(realpathSync(repo)).digest('hex').slice(0, 32);
  const file = join(dir, `${key}.json`);
  const env = { STRADDLE_WIZARD_STATE_DIR: state, ...session };
  const paneErr = new PassThrough();
  async function call(args: string[], payload?: unknown, override: NodeJS.ProcessEnv = {}, ancestor: number | null = process.pid) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = payload instanceof Readable ? payload : Readable.from(payload === undefined ? [] : [JSON.stringify(payload)]);
    const code = await runCompanionAgentCommand(args, {
      env: { ...env, ...override }, cwd: repo, stdin, stdout, stderr,
      resolveCodexPid: () => ancestor, resolveOmpPid: () => ancestor,
    });
    const out = stdout.read()?.toString() ?? '';
    const error = stderr.read()?.toString() ?? '';
    return { code, out, error, json: out && JSON.parse(out) };
  }
  async function open() {
    const result = await call(['open', '--no-launch'], { question });
    assert.equal(result.code, 0, result.error);
    assert.match(result.json.runId, /^[a-f0-9]{32}$/);
    assert.equal(result.json.revision, 1);
    return result.json.runId as string;
  }
  function attach(runId: string, exclude?: string[], wizardPid?: number) {
    const pane = attachCompanionRun(runId, { env, exclude, wizardPid, stderr: paneErr });
    assert.ok(pane.ok, pane.ok ? '' : pane.reason);
    closePane = pane.close;
    return pane.host;
  }
  return { root, repo, state, dir, file, env, open, call, attach, paneErr };
}

test('a manual attachment claims the pending run once, including through a canonical repo alias', async t => {
  const { root, repo, env, call, attach, dir, file } = fixture(t);
  const { code, json } = await call(['open', '--client', 'claude']);
  assert.equal(code, 0);
  assert.equal(json.status, 'fallback');
  assert.equal(json.fallbackCommand, 'straddle-wizard');
  const { runId } = json;
  assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    const alias = join(root, 'alias');
    symlinkSync(repo, alias);
    assert.equal((await call(['open', '--dir', alias, '--no-launch'])).json.runId, runId);
  }
  const disclosure = findPendingCompanionForHome(repo, env);
  assert.equal(disclosure?.runId, runId);
  assert.equal(disclosure?.clientLabel, 'Claude Code');
  assert.equal(disclosure?.repoName, 'shop');
  assert.deepEqual(resolveCompanionRunForPane({ env, repo }), { kind: 'attach', runId, needsDisclosure: true, disclosure });
  assert.deepEqual(resolveCompanionRunForPane({ env, runId }), { kind: 'attach', runId, needsDisclosure: false, disclosure });
  const host = attach(runId);
  assert.equal(host.initialSnapshot().question, null);
  assert.equal(findPendingCompanionForHome(repo, env), null);
  assert.equal(attachCompanionRun(runId, { env }).ok, false);
  assert.equal(declineCompanionRun(runId, env), false);
  const repeat = await call(['open', '--no-launch'], { question });
  assert.equal(repeat.json.status, 'connected');
  assert.equal(repeat.json.runId, runId);
  assert.equal(host.refresh().question, null);
  assert.equal((await call(['open', '--no-launch'], undefined, { CLAUDE_CODE_SESSION_ID: 'other-session' })).code, 1);
});

test('Companion offers a manual connection with the current launcher and ignores unsafe overrides', async t => {
  const { call } = fixture(t);
  const open = (env: NodeJS.ProcessEnv) => call(['open', '--no-launch'], { question }, env);
  const wrapped = await open({ STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
  assert.equal(wrapped.json.fallbackCommand, 'straddle wizard');
  const retry = await open({ STRADDLE_WIZARD_COMMAND: 'sk_test_secret; bad', npm_command: 'exec', npm_execpath: '/bin/npm' });
  assert.equal(retry.json.runId, wrapped.json.runId);
  assert.equal(retry.json.fallbackCommand, 'npx @straddlecom/wizard@latest');
  assert.doesNotMatch(retry.out + retry.error, /sk_test_secret/);
});

test('all agent verbs require the actual owner session, live PID, repo and run ID', async t => {
  const { env, open, call, root } = fixture(t);
  const id = await open();
  for (const args of [['open', '--no-launch'], ['sync', id, '1'], ['receive', id, '--timeout-ms', '10'], ['check', id, '1']]) {
    for (const override of [{ CLAUDE_CODE_SESSION_ID: '' }, { CLAUDE_PID: '2147483647' }, { CLAUDE_PID: '0' },
    { CLAUDE_PID: String(process.ppid) }, { CLAUDE_CODE_SESSION_ID: 'other-session' }]) {
      assert.notEqual((await call(args, { question }, override)).code, 0);
    }
  }
  for (const args of [['open', '--pid', env.CLAUDE_PID], ['open', '--session', env.CLAUDE_CODE_SESSION_ID],
  ['open', '--client', 'codex'], ['sync', '../traversal', '1'], ['check', id, '1e0'], ['sync', id, '0'],
  ['sync', id, '1', '--dir', root], ['receive', id, '--timeout-ms', '-1']]) {
    assert.notEqual((await call(args, { question })).code, 0);
  }
});

test('Codex requires an unambiguous session and explains unavailable clients', async t => {
  const { call, state } = fixture(t, {});
  const open = (env: NodeJS.ProcessEnv, ...args: string[]) => call(['open', '--no-launch', ...args], { question }, env);
  assert.match((await open({})).error, /live Claude Code, Codex, or OMP/);
  assert.match((await open({ ...codex, CODEX_SESSION_ID: 'another-thread' })).error, /do not match/);
  assert.match((await open({ CODEX_SESSION_ID: 'bad id!' })).error, /Codex session/);
  const both = { ...codex, CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: 'claude-session' };
  assert.match((await open(both)).error, /--client/);
  assert.match((await open(both, '--client', 'opencode')).error, /Claude Code, Codex, and OMP.*OpenCode.*session ID/);
  assert.equal(existsSync(state), false);
  const { json } = await open(both, '--client', 'codex');
  assert.ok(json.runId);
  assert.equal((await open({ ...codex, CLAUDE_CODE_SESSION_ID: '' })).json.runId, json.runId);
  assert.equal((await open({ CODEX_SESSION_ID: codex.CODEX_THREAD_ID })).json.runId, json.runId);
  assert.match((await open(both, '--client', 'claude')).error, /different session/);
});

test('all Companion verbs bind Codex to the original thread and live ancestor', async t => {
  const { open, call, file } = fixture(t, codex);
  const id = await open();
  const before = readFileSync(file, 'utf8');
  for (const args of [['open', '--no-launch'], ['sync', id, '1'], ['receive', id, '--once', '--timeout-ms', '100'], ['check', id, '1']]) {
    assert.match((await call(args, { question }, { CODEX_PID: String(process.pid) }, null)).error, /outside the sandbox/);
    assert.match((await call(args, { question }, { CODEX_THREAD_ID: 'foreign-thread' })).error, /different session/);
    assert.match((await call(args, { question }, {}, process.ppid)).error, /different session/);
    assert.match((await call(args, { question }, { CLAUDE_PID: '1' })).error, /--client/);
  }
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('a Pi session ID alone neither identifies OMP nor conflicts with another agent', async t => {
  const { call } = fixture(t, { PI_SESSION_ID: 'pi-session' });
  const args = ['open', '--no-launch'];
  assert.match((await call(args)).error, /live Claude Code, Codex, or OMP/);
  assert.match((await call([...args, '--client', 'omp'])).error, /live OMP session/);
  assert.match((await call([...args, '--client', 'pi'])).error, /Pi exposes a session ID/);
  assert.ok((await call(args, { question }, codex)).json.runId);
});

test('OMP requires a valid session and a matching live terminal owner before opening a run', async t => {
  const { call, state } = fixture(t, omp);
  const args = ['open', '--no-launch'];
  for (const override of [
    { PI_SESSION_ID: undefined, OMP_BASH_SESSION: undefined }, { PI_SESSION_ID: 'bad id', OMP_BASH_SESSION: undefined },
    { PI_TERMINAL_OWNER_PID: undefined }, { PI_TERMINAL_OWNER_PID: `0${process.pid}`, OMP_BASH_SESSION: undefined },
    { OMP_BASH_SESSION: undefined }, { OMP_BASH_SESSION: '' }, { OMP_BASH_SESSION: `other-session@${process.pid}` },
    { OMP_BASH_SESSION: `omp-session@${process.ppid}` },
  ]) {
    assert.match((await call(args, undefined, override)).error, /live OMP session/);
  }
  const dead = 2147483647;
  assert.match((await call(args, undefined, { PI_TERMINAL_OWNER_PID: String(dead), OMP_BASH_SESSION: `omp-session@${dead}` }, dead)).error,
    /live OMP session/);
  for (const ancestor of [null, process.ppid]) {
    assert.match((await call(args, undefined, {}, ancestor)).error, /live OMP session/);
  }
  const claude = { CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: 'claude-session' };
  assert.match((await call(args, undefined, claude)).error, /Multiple agent sessions.*--client omp/);
  assert.equal(existsSync(state), false);
  const { json } = await call([...args, '--client', 'omp'], { question }, claude);
  assert.ok(json.runId);
  assert.equal((await call(args)).json.runId, json.runId);
});

test('only the owning OMP session can receive, check and sync a selection', async t => {
  const { open, call, attach, env } = fixture(t, omp);
  const id = await open();
  const host = attach(id);
  assert.equal((await call(['receive', id, '--timeout-ms', '20'])).out, '');
  const receive = ['receive', id, '--once', '--timeout-ms', '1000'];
  const check = ['check', id, '1'];
  const sync = ['sync', id, '1'];
  assert.equal(host.select(1, 'bridge').accepted, true);
  for (const args of [receive, check, sync]) {
    const foreign = { PI_SESSION_ID: 'other-session', OMP_BASH_SESSION: `other-session@${process.pid}` };
    assert.match((await call(args, { question: null }, foreign)).error, /different session/);
  }
  assert.equal((await call(receive)).json.optionId, 'bridge');
  const choice = (await call(check)).json;
  assert.equal(choice.valid, true);
  assert.equal(choice.optionId, 'bridge');
  assert.equal((await call(sync, { question: null })).json.revision, 2);
  assert.equal((await call(check)).json.valid, false);
  host.disconnect();
  assert.equal((await call(receive)).json.event, 'disconnected');
  const next = await open();
  assert.equal(declineCompanionRun(next, env), true);
  assert.equal((await call(['receive', next, '--timeout-ms', '1000'])).json.event, 'declined');
});

test('the CLI finds the Codex ancestor through a shell with a closing parenthesis in its name', { skip: process.platform !== 'linux' }, t => {
  const { root, env, repo, file } = fixture(t, { ...codex, CODEX_SESSION_ID: codex.CODEX_THREAD_ID });
  const binary = join(root, 'codex');
  symlinkSync(process.execPath, binary);
  const shell = `process.title = 'shell) child';
    require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'companion', 'open', '--no-launch'], { stdio: 'inherit' });`;
  const result = spawnSync(binary, ['-e', `
    console.log(process.pid);
    require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(shell)}], { stdio: 'inherit' });`],
    { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ question }) });
  assert.equal(result.status, 0, result.stderr);
  const run = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(run.agentPid, Number(result.stdout.split('\n')[0]));
  assert.equal(run.client, 'codex');
  assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
});

test('the CLI binds OMP to the terminal owner only when it is a live omp ancestor', { skip: process.platform !== 'linux' }, t => {
  const { root, env, repo, file, state } = fixture(t, { PI_SESSION_ID: 'omp-session' });
  const binary = join(root, 'omp');
  symlinkSync(process.execPath, binary);
  const runAs = (owner: string) => spawnSync(binary, ['-e', `
    const owner = ${owner};
    const shell = 'require("node:child_process").execFileSync(process.execPath, '
      + ${JSON.stringify(JSON.stringify([CLI, 'companion', 'open', '--no-launch']))} + ', { stdio: "inherit" })';
    require('node:child_process').execFileSync(process.execPath, ['-e', shell], { stdio: 'inherit', env: {
      ...process.env, PI_TERMINAL_OWNER_PID: String(owner), OMP_BASH_SESSION: 'omp-session@' + owner,
    } });
    console.log(owner);`], { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ question }) });
  const foreign = runAs('process.ppid');
  assert.equal(foreign.status, 1, foreign.stderr);
  assert.match(foreign.stderr, /live OMP session/);
  assert.equal(existsSync(state), false);
  const result = runAs('process.pid');
  assert.equal(result.status, 0, result.stderr);
  const run = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(run.client, 'omp');
  assert.equal(run.agentPid, Number(result.stdout.trim().split('\n').at(-1)));
});

test('the CLI refuses a Codex thread without a Codex ancestor', { skip: process.platform === 'win32' || 'CODEX_THREAD_ID' in process.env }, t => {
  const { env, repo, state } = fixture(t, codex);
  const result = spawnSync(process.execPath, [CLI, 'companion', 'open', '--no-launch'],
    { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ question }) });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /outside the sandbox/);
  assert.equal(existsSync(state), false);
});

test('Codex Companion refuses native Windows with a platform message', async t => {
  const { env, repo, state } = fixture(t, codex);
  const stderr = new PassThrough();
  const code = await runCompanionAgentCommand(['open', '--no-launch'], {
    env, cwd: repo, stdin: Readable.from([JSON.stringify({ question })]), stdout: new PassThrough(), stderr,
    platform: 'win32', resolveCodexPid: () => process.pid,
  });
  assert.equal(code, 1);
  const error = stderr.read().toString();
  assert.match(error, /not available on native Windows\. Answer in chat\./);
  assert.doesNotMatch(error, /sandbox/);
  assert.equal(existsSync(state), false);
});

test('OMP Companion refuses native Windows with a platform message', async t => {
  const { env, repo, state } = fixture(t, omp);
  const stderr = new PassThrough();
  const code = await runCompanionAgentCommand(['open', '--no-launch'], {
    env, cwd: repo, stdin: Readable.from([JSON.stringify({ question })]), stdout: new PassThrough(), stderr,
    platform: 'win32', resolveOmpPid: () => process.pid,
  });
  assert.equal(code, 1);
  assert.match(stderr.read().toString(), /OMP Companion is not available on native Windows\. Answer in chat\./);
  assert.equal(existsSync(state), false);
});

test('Codex queues only fixed notices after saving the answer, disconnect and decline', { skip: process.platform === 'win32' }, async t => {
  const { env, root, repo, file, open, call, attach, paneErr } = fixture(t, codex);
  const bin = join(root, 'bin');
  const log = join(root, 'calls');
  const local = join(repo, 'node_modules', '.bin');
  mkdirSync(local, { recursive: true });
  mkdirSync(bin);
  for (const dir of [repo, local]) {
    writeFileSync(join(dir, 'codex'), `#!/bin/sh\necho unsafe >> "${log}"\n`, { mode: 0o700 });
  }
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}
    const fs = require('node:fs');
    const run = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8'));
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([run.connection, run.pendingSelection, ...process.argv.slice(2)]) + '\\n');
  `, { mode: 0o700 });
  Object.assign(env, { PATH: [repo, local, bin].join(':') });
  const id = await open();
  const host = attach(id);
  assert.equal((await call(['sync', id, '1'], { question })).json.revision, 2);
  assert.equal(host.select(2, 'plaid').accepted, true);
  assert.equal(host.refresh().notice, null);
  host.disconnect('Do not queue this text');
  const next = await open();
  const declineErr = new PassThrough();
  assert.equal(declineCompanionRun(next, env, declineErr), true);
  assert.equal(paneErr.read(), null);
  assert.equal(declineErr.read(), null);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(row => row.slice(0, -1)), [
    ['connected', 'plaid', 'queue', '--thread', 'test-thread-1', '--message'],
    ['disconnected', 'plaid', 'queue', '--thread', 'test-thread-1', '--message'],
    ['declined', null, 'queue', '--thread', 'test-thread-1', '--message'],
  ]);
  const [selection, disconnected, declined] = calls.map(row => row.at(-1));
  assert.ok(selection.includes(`With the Wizard command that opened Companion, run companion check ${id} 2 --json`));
  assert.doesNotMatch(selection, /straddle-wizard/);
  assert.match(selection, /before editing straddle-integration-plan\.md.*does not approve the plan or any Sandbox write/i);
  assert.match(disconnected, new RegExp(`disconnected.*${id}`));
  assert.match(declined, new RegExp(`declined.*${next}`));
  for (const end of [disconnected, declined]) assert.match(end, /keep confirmed decisions.*in chat without reopening Companion/i);
  assert.doesNotMatch(JSON.stringify(calls), /Plaid Link|Do not queue|Which bank flow|Connect a bank/);
});

test('a failed queue leaves a checkable answer and tells the developer how to continue', { skip: process.platform === 'win32' }, async t => {
  const { root, env, file, open, attach, call, paneErr } = fixture(t, codex);
  writeFileSync(join(root, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  Object.assign(env, { PATH: root });
  const id = await open();
  const host = attach(id);
  assert.equal(host.select(1, 'plaid').accepted, true);
  assert.equal((await call(['check', id, '1'])).json.valid, true);
  assert.equal((await call(['receive', id, '--once', '--timeout-ms', '500'])).json.optionId, 'plaid');
  const output = new PassThrough();
  await runCompanionWorkbench(host, { plain: true, input: Readable.from(['q\n']), output });
  assert.match(output.read().toString().replace(/\s+/g, ' '), /Sent: Plaid Link\. Could not wake Codex.*check Companion or answer in chat/i);
  assert.equal((await call(['receive', id, '--once'])).json.disconnectedBy, 'wizard');
  assert.match(paneErr.read().toString(), /Could not wake Codex automatically\. Tell Codex to check Companion or answer in chat\./);
  const next = await open();
  const declineErr = new PassThrough();
  assert.equal(declineCompanionRun(next, env, declineErr), true);
  assert.match(declineErr.read().toString(), /Could not wake Codex automatically/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).connection, 'declined');
});

test('a failed disconnect wake reaches the open Workbench instead of its terminal', { skip: process.platform === 'win32' }, async t => {
  const { root, env, open, attach, paneErr } = fixture(t, codex);
  writeFileSync(join(root, 'codex'), `#!/bin/sh\n[ -f "${join(root, 'ok')}" ]\n`, { mode: 0o700 });
  Object.assign(env, { PATH: root });
  const host = attach(await open());
  assert.equal(host.select(1, 'plaid').accepted, true);
  assert.match(host.refresh().notice ?? '', /Could not wake Codex/);
  writeFileSync(join(root, 'ok'), '');
  const seen: (string | null)[] = [];
  const stop = host.subscribe(next => seen.push(next.notice));
  host.disconnect();
  stop();
  assert.equal(host.refresh().connection, 'disconnected');
  assert.equal(seen.at(-1), null);

  rmSync(join(root, 'ok'));
  const failed = attach(await open());
  const unsubscribe = failed.subscribe(() => { });
  failed.disconnect();
  unsubscribe();
  assert.equal(paneErr.read(), null);
  const after = failed.refresh();
  assert.equal(after.disconnectedBy, 'wizard');
  assert.equal(after.notice, 'Could not wake Codex automatically. Tell Codex to check Companion or answer in chat.');
});

test('Codex rejects late answers after a plan edit or chat correction even without a queue binary', async t => {
  const { repo, open, call, attach } = fixture(t, codex);
  const id = await open();
  const host = attach(id);
  assert.equal(host.select(1, 'bridge').accepted, true);
  assert.match(host.refresh().notice ?? '', /Could not wake Codex/);
  writeFiles(repo, { [INTEGRATION_PLAN]: plan });
  assert.equal((await call(['check', id, '1'])).json.valid, false);
  assert.equal((await call(['sync', id, '1'], { question })).json.revision, 2);
  assert.equal(host.select(1, 'bridge').accepted, false);
  assert.equal(host.refresh().pendingSelection, null);
  writeFileSync(join(repo, INTEGRATION_PLAN), plan.replace('Draft', 'Blocked'));
  assert.equal(host.select(2, 'bridge').accepted, false);
});

test('check and sync refuse a valid foreign session and a valid foreign run ID', async t => {
  const { open, attach, call, file } = fixture(t);
  const id = await open();
  assert.equal(attach(id).select(1, 'bridge').accepted, true);
  assert.equal((await call(['check', id, '1'])).json.valid, true);
  const saved = readFileSync(file, 'utf8');
  const session = await call(['check', id, '1'], undefined, { CLAUDE_CODE_SESSION_ID: 'other-session' });
  assert.deepEqual([session.code, session.out], [1, '']);
  assert.match(session.error, /different session/);
  const foreign = 'f'.repeat(32);
  for (const verb of ['sync', 'check']) {
    const result = await call([verb, foreign, '1'], { question });
    assert.deepEqual([result.code, result.out], [1, '']);
    assert.match(result.error, /No matching Companion run/);
  }
  assert.equal(readFileSync(file, 'utf8'), saved);
});

test('a preview cannot answer, a preexisting selection is delivered, and a chat correction supersedes it', async t => {
  const { open, attach, call, file, repo } = fixture(t);
  writeFiles(repo, { [INTEGRATION_PLAN]: plan });
  const id = await open();
  const host = attach(id);
  assert.equal((await call(['sync', id, '1'], { kind: 'preview', optionId: 'plaid' })).code, 0);
  const preview = host.refresh();
  assert.equal(preview.previewSeq, 1);
  assert.equal(preview.previewOptionId, 'plaid');
  assert.equal(preview.pendingSelection, null);
  assert.equal(preview.revision, 1);
  assert.equal((await call(['check', id, '1'])).json.valid, false);
  let selected = '';
  const stop = host.subscribe(snapshot => { selected = snapshot.pendingSelection?.optionId ?? ''; });
  assert.equal(host.select(1, 'nonexistent').accepted, false);
  assert.deepEqual(host.select(1, 'plaid'), { accepted: true, revision: 1, optionId: 'plaid' });
  assert.equal(selected, 'plaid');
  stop();
  assert.equal(host.select(1, 'bridge').accepted, false);
  const received = await call(['receive', id, '--once', '--timeout-ms', '1000']);
  assert.deepEqual(received.json, { event: 'selection', runId: id, revision: 1, questionId: 'question-2', optionId: 'plaid', optionLabel: 'Plaid Link' });
  const before = readFileSync(file, 'utf8');
  assert.deepEqual((await call(['check', id, '1'])).json, {
    valid: true, revision: 1, questionId: 'question-2', optionId: 'plaid', optionLabel: 'Plaid Link',
  });
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(join(repo, INTEGRATION_PLAN), plan.replace('TypeScript', 'Java'));
  assert.equal((await call(['check', id, '1'])).json.valid, false);
  const update = await call(['sync', id, '1'], { question });
  assert.equal(update.json.revision, 2);
  assert.equal((await call(['sync', id, '1'], { question: null })).code, 1);
  const stale = host.select(1, 'bridge');
  assert.equal(stale.accepted, false);
  assert.equal(stale.snapshot.revision, 2);
  assert.equal(stale.snapshot.pendingSelection, null);
  assert.equal(stale.snapshot.previewOptionId, null);
  assert.equal(stale.snapshot.decisions[0]?.choice, 'Java');
  assert.equal((await call(['check', id, '1'])).json.valid, false);
  assert.equal((await call(['check', id, '2'])).json.valid, false);
  assert.equal(host.select(2, 'bridge').accepted, true);
  assert.equal((await call(['check', id, '2'])).json.valid, true);
  assert.equal((await call(['sync', id, '2'], { question: null })).json.revision, 3);
  assert.equal(host.refresh().question, null);
});

test('Enter compares publication bytes, including state lines ignored by the approval hash', async t => {
  const { repo, open, call, attach } = fixture(t);
  writeFiles(repo, { [INTEGRATION_PLAN]: plan });
  const id = await open();
  const host = attach(id);
  writeFileSync(join(repo, INTEGRATION_PLAN), plan.replace('Draft', 'Blocked'));
  const stale = host.select(1, 'plaid');
  assert.equal(stale.accepted, false);
  assert.equal(stale.snapshot.plan.state, 'blocked');
  assert.equal(stale.snapshot.pendingSelection, null);
  await call(['sync', id, '1'], { question });
  writeFileSync(join(repo, INTEGRATION_PLAN), plan.replace('| 2 |', '| 2. |').replace('open (round 1) | open', 'Bridge | developer'));
  assert.equal(host.select(2, 'bridge').accepted, false);
  await call(['sync', id, '2'], { question });
  assert.equal(host.select(3, 'bridge').accepted, false);
  assert.equal((await call(['check', id, '3'])).json.valid, false);
});

test('the disk plan and visual drive the view, never a self-reported approval or a symlink', async t => {
  const { root, repo, open, attach } = fixture(t);
  const host = attach(await open());
  assert.equal(host.initialSnapshot().plan.state, 'missing');
  writeFiles(repo, { [INTEGRATION_PLAN]: plan, [PLAN_VISUAL]: '<html>' });
  const draft = host.refresh();
  assert.equal(draft.plan.state, 'draft');
  assert.equal(draft.plan.visualExists, true);
  assert.deepEqual(draft.decisions[1], { number: '2', topic: 'Bank connection', choice: 'open (round 1)', source: 'open', kind: 'open' });
  const claimed = plan.replace('Draft', 'Approved');
  writeFileSync(join(repo, INTEGRATION_PLAN), claimed);
  assert.equal(host.refresh().plan.state, 'missing-hash');
  const hash = approvalHash(plan);
  const approved = claimed.replace('none', `sha256 ${hash}`);
  writeFileSync(join(repo, INTEGRATION_PLAN), approved);
  assert.equal(host.refresh().plan.state, 'approved');
  assert.equal(host.refresh().plan.approvalHash, hash);
  writeFileSync(join(repo, INTEGRATION_PLAN), approved + 'Changed');
  assert.equal(host.refresh().plan.state, 'modified-after-approval');
  if (process.platform !== 'win32') {
    for (const name of [INTEGRATION_PLAN, PLAN_VISUAL]) {
      renameSync(join(repo, name), join(root, name));
      symlinkSync(join(root, name), join(repo, name));
    }
    const linked = host.refresh();
    assert.equal(linked.plan.visualExists, false);
    assert.equal(linked.plan.state, 'skipped');
    assert.deepEqual(linked.decisions, []);
    assert.equal(host.select(1, 'bridge').accepted, false);
  }
});

test('Companion classifies recommendations separately from confirmed choices and refuses Ready on adoption-pending plans', async t => {
  const { repo, open, attach } = fixture(t);
  const host = attach(await open());
  const adopted = [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '- Plan origin: adopted',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | SDK | TypeScript | developer | confirmed |',
    '| | Notification path | webhook endpoint | assumption (default) | default |',
    '| 2 | Bank connection | Bridge widget | inferred from src/bridge.ts:12 | widget call |',
    '',
  ].join('\n');
  const hash = approvalHash(adopted);
  const claimed = adopted
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-10, "approved", recorded by straddle-plan, sha256 ${hash}`);
  writeFiles(repo, { [INTEGRATION_PLAN]: claimed });
  const view = host.refresh();
  assert.equal(view.plan.state, 'draft');
  assert.equal(view.plan.approvalHash, null);
  assert.deepEqual(
    view.decisions.map(d => [d.topic, d.kind]),
    [['SDK', 'answer'], ['Notification path', 'recommendation'], ['Bank connection', 'recommendation']],
  );
});

test('Companion applies the legacy adoption veto from receipt.json when Plan origin is omitted', async t => {
  const { repo, open, attach } = fixture(t);
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.existingGoal = 'adopt';
  saveReceipt(receipt);
  const legacyAdopted = [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | SDK | TypeScript | developer | confirmed |',
    '| 2 | Bank connection | Bridge widget | inferred from src/bridge.ts:12 | widget call |',
    '',
  ].join('\n');
  const hash = approvalHash(legacyAdopted);
  const claimed = legacyAdopted
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-10, "approved", recorded by straddle-plan, sha256 ${hash}`);
  writeFiles(repo, { [INTEGRATION_PLAN]: claimed });
  const host = attach(await open());
  const view = host.refresh();
  assert.equal(view.plan.state, 'draft');
  assert.equal(view.plan.approvalHash, null);
});

test('Companion allows selecting an option for a numbered recommendation row and refuses once confirmed', async t => {
  const { repo, open, attach, call } = fixture(t);
  const recPlan = [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | checkout |',
    '| 2 | Bank connection | Bridge widget | assumption | default recommendation |',
    '',
  ].join('\n');
  writeFiles(repo, { [INTEGRATION_PLAN]: recPlan });
  const id = await open();
  const host = attach(id);
  const selected = host.select(1, 'plaid');
  assert.equal(selected.accepted, true);
  assert.equal((await call(['check', id, '1'])).json.valid, true);

  writeFiles(repo, { [INTEGRATION_PLAN]: recPlan.replace('| assumption |', '| developer |') });
  const q2Again = { ...question, id: 'question-2', number: 'Q2' };
  assert.equal((await call(['sync', id, '1'], { question: q2Again })).json.revision, 2);
  const settled = host.select(2, 'bridge');
  assert.equal(settled.accepted, false);
  assert.match(settled.reason ?? '', /no longer open/i);
});

test('a pane exclusion hides plan data and refuses to bind a selection', async t => {
  const { repo, open, attach } = fixture(t);
  writeFiles(repo, { [INTEGRATION_PLAN]: plan });
  const host = attach(await open(), [INTEGRATION_PLAN]);
  assert.equal(host.initialSnapshot().plan.state, 'skipped');
  assert.equal(host.select(1, 'bridge').accepted, false);
});

test('receive --once waits through attach, times out cleanly and emits a later selection', async t => {
  const { open, call, attach } = fixture(t);
  const id = await open();
  const waiting = call(['receive', id, '--once', '--timeout-ms', '20']);
  const host = attach(id);
  assert.deepEqual(await waiting, { code: 0, out: '', error: '', json: '' });
  assert.equal(host.refresh().connection, 'connected');
  const next = call(['receive', id, '--once', '--timeout-ms', '2000']);
  assert.equal(host.select(1, 'bridge').accepted, true);
  assert.equal((await next).json.optionId, 'bridge');
  host.disconnect('Back to chat');
  const closed = await call(['receive', id, '--once', '--timeout-ms', '1000']);
  assert.equal(closed.code, 0);
  assert.equal(closed.json.event, 'disconnected');
  assert.equal(closed.json.disconnectedBy, 'wizard');
  assert.equal((await call(['check', id, '1'])).json.valid, false);
});

test('decline wins over a delayed pane and is actionable even before receive starts', async t => {
  const { env, open, call } = fixture(t);
  const id = await open();
  assert.equal(declineCompanionRun(id, env), true);
  assert.equal(attachCompanionRun(id, { env }).ok, false);
  const declined = await call(['receive', id, '--once', '--timeout-ms', '1000']);
  assert.equal(declined.code, 0);
  assert.equal(declined.json.event, 'declined');
});

test('live subscribers see atomic plan and visual replacements, previews, and an agent disconnect', { timeout: 5000 }, async t => {
  const { repo, call, attach, open } = fixture(t);
  const id = await open();
  const host = attach(id);
  const waitFor = (match: (view: ReturnType<typeof host.refresh>) => boolean) => new Promise<void>(resolve => {
    const stop = host.subscribe(view => { if (match(view)) { stop(); resolve(); } });
  });
  const draft = waitFor(view => view.plan.state === 'draft');
  writeFiles(repo, { temp: plan });
  renameSync(join(repo, 'temp'), join(repo, INTEGRATION_PLAN));
  await draft;
  const visual = waitFor(view => view.plan.visualExists);
  writeFileSync(join(repo, PLAN_VISUAL), '<html>');
  await visual;
  const preview = waitFor(view => view.previewOptionId === 'bridge');
  await call(['sync', id, '1'], { kind: 'preview', optionId: 'bridge' });
  await preview;
  const detached = waitFor(view => view.disconnectedBy === 'agent' && view.disconnectReason === 'Continue in chat');
  await call(['sync', id, '1'], { kind: 'detach', reason: 'Continue in chat' });
  await detached;
  const last = host.refresh();
  assert.equal(last.connection, 'disconnected');
  assert.equal(last.question?.id, 'question-2');
  assert.equal(last.decisions[0]?.choice, 'TypeScript');
  assert.equal(host.select(1, 'bridge').accepted, false);
});

test('receive deduplicates pending selections and terminates when the Wizard process exits', { timeout: 5000 }, async t => {
  const { open, env, repo, call, attach } = fixture(t);
  const id = await open();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const host = attach(id, undefined, child.pid);
  assert.equal(host.select(1, 'plaid').accepted, true);
  const stdout = new PassThrough();
  const lines: string[] = [];
  stdout.on('data', chunk => lines.push(chunk.toString()));
  const stream = runCompanionAgentCommand(['receive', id, '--timeout-ms', '3000'], { env, cwd: repo, stdout });
  await call(['sync', id, '1'], { kind: 'preview', optionId: 'bridge' });
  child.stdin.end();
  await once(child, 'exit');
  assert.equal(await stream, 0);
  assert.deepEqual(lines.map(line => JSON.parse(line).event), ['selection', 'disconnected']);
  assert.equal(JSON.parse(lines[1]!).disconnectedBy, 'process-exited');
});

test('a dead agent releases ownership and leaves the old pane disconnected with its last question', { timeout: 5000 }, async t => {
  const { env, repo, open, attach } = fixture(t);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  env.CLAUDE_PID = String(child.pid);
  const id = await open();
  const host = attach(id);
  const disconnected = new Promise<void>(resolve => host.subscribe(view => {
    if (view.disconnectedBy === 'process-exited') resolve();
  }));
  child.stdin.end();
  await disconnected;
  assert.equal(host.refresh().question?.id, 'question-2');
  assert.equal(findPendingCompanionForHome(repo, env), null);
  env.CLAUDE_PID = String(process.pid);
  const replacement = await open();
  assert.notEqual(replacement, id);
  host.disconnect();
  assert.equal(findPendingCompanionForHome(repo, env)?.runId, replacement);
});

test('only sanitized prose persists, and payment labels and opaque IDs survive unchanged', async t => {
  const { call, file, attach } = fixture(t);
  const id = 'choice1234567890abcdef1234567890abcdef';
  const secret = 'sk_test_abcdef whsec_12345678 Bearer secret123 test@example.com 123-45-6789 routing: 021000021 account: 12345678';
  const highlighted = {
    ...question, id, prompt: `\x1b[31mPick\x1b[0m\x1b]0;retitle\x07 ${secret}`,
    options: [{ ...question.options[0], tradeoffs: [secret] }, question.options[1]]
  };
  const result = await call(['open', '--no-launch'], { question: highlighted });
  const host = attach(result.json.runId);
  const stored = readFileSync(file, 'utf8');
  assert.doesNotMatch(stored, /sk_test_|whsec_|secret123|test@example|123-45-6789|021000021|12345678"|retitle|\\u001b/);
  const view = host.initialSnapshot();
  assert.equal(view.question?.id, id);
  assert.match(view.question!.prompt, /^Pick \[redacted\]/);
  for (const label of ['Paykey', 'Plaid Link', 'Straddle Bridge', 'POST /v1/charges', 'Customer', 'Webhook']) {
    assert.ok(stored.includes(label), label);
  }
  host.disconnect(secret);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /secret123|test@example|021000021/);
});

test('closed input schemas reject untrusted fields, unknown choices, duplicates and invalid IDs', async t => {
  const { open, call, file } = fixture(t);
  const id = await open();
  const old = readFileSync(file, 'utf8');
  const option = question.options[0]!;
  for (const payload of [null, {}, { kind: 'preview', optionId: 'absent' }, { kind: 'detach', reason: 1 },
    { question, plan: 'approved' }, { question: { ...question, id: '../traversal' } },
    { question: { ...question, recommendedOptionId: 'absent' } }, { question: { ...question, options: [] } },
    { question: { ...question, options: [option, option] } },
    { question: { ...question, options: [{ ...option, steps: [{ ...option.steps[0], command: 'sh' }] }] } },
    { question: { ...question, options: [{ ...option, id: 'x'.repeat(65) }] } }]) {
    assert.notEqual((await call(['sync', id, '1'], payload)).code, 0);
  }
  assert.equal(readFileSync(file, 'utf8'), old);
});

test('prose that redaction grows past the field limit is refused and leaves the mailbox usable', async t => {
  const { open, call, file } = fixture(t);
  // The first prompt grows on the write. The second fits when written and grows when the saved text is redacted again on read.
  const grown = ['12345678 '.repeat(455), 'Basic C:\\Users\\u*"a@b.co '.repeat(163)];
  const refuse = async (args: string[], prompt: string) => {
    assert.ok(prompt.length <= 4096);
    const result = await call(args, { question: { ...question, prompt } });
    assert.deepEqual([result.code, result.out], [1, '']);
    assert.match(result.error, /Invalid Companion message/);
  };
  for (const prompt of grown) await refuse(['open', '--no-launch'], prompt);
  assert.equal(existsSync(file), false);
  const id = await open();
  const saved = readFileSync(file, 'utf8');
  for (const prompt of grown) await refuse(['sync', id, '1'], prompt);
  assert.equal(readFileSync(file, 'utf8'), saved);
  assert.equal((await call(['open', '--no-launch'])).json.runId, id);
  assert.equal((await call(['sync', id, '1'], { question })).json.revision, 2);
});

test('stdin stops at the byte cap and an oversized mailbox is never loaded or replaced', async t => {
  const { call, file, open, repo, env } = fixture(t);
  const input = new PassThrough();
  input.write('é'.repeat(32769));
  const result = await call(['open', '--no-launch'], input);
  assert.notEqual(result.code, 0);
  assert.match(result.error, /64 KiB/);
  assert.equal(existsSync(file), false);
  const runId = await open();
  writeFileSync(file, readFileSync(file, 'utf8').padEnd(65537, ' '));
  assert.equal(findPendingCompanionForHome(repo, env), null);
  assert.equal(attachCompanionRun(runId, { env }).ok, false);
  assert.notEqual((await call(['open', '--no-launch'])).code, 0);
  assert.equal(lstatSync(file).size, 65537);
});

test('Home does not create state, read the project, import SQLite, follow a repo override or fail on permission denial', async t => {
  const { root, repo, state, call, env, open } = fixture(t);
  assert.equal(findPendingCompanionForHome(repo, env), null);
  assert.equal(existsSync(state), false);
  const local = join(repo, '.straddle-wizard', 'nested');
  const override = { STRADDLE_WIZARD_STATE_DIR: local };
  assert.equal(findPendingCompanionForHome(repo, override), null);
  assert.notEqual((await call(['open', '--no-launch'], undefined, override)).code, 0);
  assert.deepEqual(readdirSync(repo), []);
  const id = await open();
  const script = `import { registerHooks } from 'node:module';
    registerHooks({resolve(name, ctx, next) { if (name === 'node:sqlite') process.exit(42); return next(name, ctx); }});
    const { findPendingCompanionForHome } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'companion.ts')).href)});
    console.log(findPendingCompanionForHome(process.argv[1], process.env)?.runId ?? 'none');`;
  const home = (reads: string[], override: NodeJS.ProcessEnv = {}, sandbox: string[] = []) => {
    const result = spawnSync(process.execPath, ['--permission', ...[ROOT, ...reads].map(path => `--allow-fs-read=${path}`),
      ...sandbox, '--input-type=module', '-e', script, repo], { env: { ...env, ...override }, cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // The sandbox of tests/home.test.ts ends the process on any denied read, before a catch can turn it into "none".
  const isolated = ['--import', guard];
  assert.equal(home([], { HOME: repo, STRADDLE_WIZARD_STATE_DIR: '' }, isolated), 'none');
  const unused = join(root, 'unused');
  mkdirSync(unused);
  assert.equal(home([unused], { STRADDLE_WIZARD_STATE_DIR: unused }, isolated), 'none');
  assert.equal(home([repo]), 'none');
  assert.equal(home([repo, state]), id);
});

test('private state rejects insecure modes, symlinks and non-regular files', { skip: process.platform === 'win32' }, async t => {
  const { repo, env, state, dir, file, root, open, call } = fixture(t);
  symlinkSync(repo, state);
  assert.notEqual((await call(['open', '--no-launch'])).code, 0);
  assert.deepEqual(readdirSync(repo), []);
  rmSync(state);
  const id = await open();
  for (const [path, insecure, restored] of [[dir, 0o755, 0o700], [file, 0o644, 0o600]] as const) {
    chmodSync(path, insecure);
    assert.equal(findPendingCompanionForHome(repo, env), null);
    assert.equal(attachCompanionRun(id, { env }).ok, false);
    chmodSync(path, restored);
  }
  const other = join(root, 'other');
  renameSync(file, other);
  symlinkSync(other, file);
  assert.equal(findPendingCompanionForHome(repo, env), null);
  assert.notEqual((await call(['sync', id, '1'], { question: null })).code, 0);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  rmSync(file);
  mkdirSync(file, { mode: 0o700 });
  assert.notEqual((await call(['open', '--no-launch'])).code, 0);
});

test('an explicit older bundle reports no Companion support without creating a pending run', async t => {
  const { root, call, state } = fixture(t);
  const bundle = join(root, 'skills');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.3"}' });
  const old = await call(['open', '--bundle', bundle]);
  assert.equal(old.json.status, 'unsupported');
  assert.equal(old.json.bundleSupportsCompanion, false);
  assert.equal(existsSync(state), false);
  writeFiles(bundle, { 'skills/straddle-plan/references/companion.md': '# Companion' });
  const supported = await call(['open', '--no-launch'], undefined, { STRADDLE_WIZARD_BUNDLE: bundle });
  assert.equal(supported.json.bundleSupportsCompanion, true);
  assert.equal(supported.json.status, 'fallback');
});

test('sync omits the cleared-selection notice once the answered question is recorded on disk, and keeps it when superseded', async t => {
  const { repo, open, attach, call } = fixture(t);
  writeFiles(repo, { [INTEGRATION_PLAN]: plan });
  const id = await open();
  const host = attach(id);
  assert.equal(host.select(1, 'plaid').accepted, true);
  assert.equal((await call(['check', id, '1'])).json.valid, true);
  const withQ2Settled = plan.replace('open (round 1) | open | awaiting answer', 'Plaid Link | developer | existing Link')
    + '| 3 | Notifications | open | open | awaiting answer |\n';
  writeFileSync(join(repo, INTEGRATION_PLAN), withQ2Settled);
  const q3 = { ...question, id: 'question-3', number: 'Q3', title: 'Notifications', prompt: 'Webhooks or polling?' };
  assert.equal((await call(['sync', id, '1'], { question: q3 })).json.revision, 2);
  const afterQ2 = host.refresh();
  assert.equal(afterQ2.pendingSelection, null);
  assert.equal(afterQ2.notice, null);

  assert.equal(host.select(2, 'bridge').accepted, true);
  assert.equal((await call(['check', id, '2'])).json.valid, true);
  writeFileSync(join(repo, INTEGRATION_PLAN), withQ2Settled.replace('| 3 | Notifications | open | open | awaiting answer |', '| 3 | Notifications | Webhooks | developer | public URL |'));
  assert.equal((await call(['sync', id, '2'], { question: null })).json.revision, 3);
  const afterQ3 = host.refresh();
  assert.equal(afterQ3.question, null);
  assert.equal(afterQ3.notice, null);

  const withQ4Open = readFileSync(join(repo, INTEGRATION_PLAN), 'utf8') + '| 4 | Payouts | open | open | awaiting answer |\n';
  writeFileSync(join(repo, INTEGRATION_PLAN), withQ4Open);
  const q4 = { ...question, id: 'question-4', number: 'Q4', title: 'Payouts', prompt: 'Include payouts?' };
  assert.equal((await call(['sync', id, '3'], { question: q4 })).json.revision, 4);
  assert.equal(host.select(4, 'plaid').accepted, true);
  assert.equal((await call(['sync', id, '4'], { question: null })).json.revision, 5);
  assert.equal(host.refresh().notice, 'The conversation changed. The previous selection was cleared.');
});

test('missing Companion state directory reports no matching run instead of a permissions error', t => {
  const { repo, env, state } = fixture(t);
  assert.equal(existsSync(state), false);
  assert.deepEqual(
    resolveCompanionRunForPane({ runId: '0123456789abcdef0123456789abcdef', repo, env }),
    { kind: 'none', reason: 'No matching Companion run is available.' },
  );
  assert.equal(existsSync(state), false);
});
