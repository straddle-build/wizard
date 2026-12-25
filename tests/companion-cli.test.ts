import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { CLI, runDiscovery, runWizard, sha256, tempDir, writeFiles } from './helpers.ts';

const question = {
  id: 'bank', number: 'Q2', title: 'Connect a bank', prompt: 'Which flow fits checkout?',
  options: [
    { id: 'bridge', label: 'Straddle Bridge', steps: [{ id: 'token', title: 'Create a token', detail: 'Open Bridge' }] },
    { id: 'plaid', label: 'Plaid Link', steps: [{ id: 'link', title: 'Keep Link', detail: 'Exchange a token' }] },
  ],
};
const heading = '# Straddle integration plan\n';
const decisions = `
## Decisions
| # | Decision | Answer | Source |
| --- | --- | --- | --- |
| 1 | SDK | TypeScript | developer |
| 2 | Bank connection | open | open |
`;
const draft = `${heading}- Plan state: Draft\n- Approval: none\n${decisions}`;
const tty = `data:text/javascript,${encodeURIComponent(`
  Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
  Object.assign(process.stdout, { isTTY: true, columns: 140, rows: 40 });
`)}`;

function terminal(t: TestContext, cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, ['--import', tty, CLI, ...args], { cwd, env, timeout: 12_000 });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
    child.stdout.destroy();
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const stdout = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]();
  let pending = '';
  async function see(text: string) {
    while (!pending.includes(text)) {
      const chunk = await stdout.next();
      if (chunk.done) assert.fail(`Expected ${JSON.stringify(text)} in:\n${pending}\n${stderr}`);
      pending = stripAnsi(pending + chunk.value);
    }
    const end = pending.indexOf(text) + text.length;
    const output = pending.slice(0, end);
    pending = pending.slice(end);
    return output;
  }
  const key = (text: string) => child.stdin.write(text);
  async function enter(text: string) {
    key(text);
    await see(text);
    key('\r');
  }
  async function closed() {
    const [code] = await exit;
    assert.equal(code, 0, pending + stderr);
    return stderr;
  }
  return { see, key, enter, closed };
}

function project(t: TestContext) {
  const root = realpathSync(tempDir('companion-cli'));
  const repo = join(root, 'shop');
  mkdirSync(repo);
  t.after(() => {
    const wroteReceipt = existsSync(join(repo, '.straddle-wizard'));
    rmSync(root, { recursive: true, force: true });
    assert.equal(wroteReceipt, false);
  });
  const state = join(root, 'state');
  const env = {
    HOME: root, PATH: '', NO_COLOR: '1', TERM: 'xterm-256color', STRADDLE_WIZARD_OFFLINE: '1',
    STRADDLE_WIZARD_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: 'plan-session-1', CLAUDE_PID: String(process.pid),
  };
  function agent(args: string[], payload?: unknown, expected = 0) {
    const result = spawnSync(process.execPath, [CLI, 'companion', ...args], {
      cwd: repo, env, encoding: 'utf8', timeout: 10_000, input: JSON.stringify(payload),
    });
    assert.equal(result.status, expected, `${args.join(' ')}: ${result.error ?? result.stderr} ${result.stdout}`);
    assert.ok(result.stdout, `No response to ${args.join(' ')}. ${result.stderr}`);
    return JSON.parse(result.stdout);
  }
  function open() {
    const run = agent(['open', '--no-launch'], { question });
    assert.equal(run.status, 'fallback');
    assert.equal(run.fallbackCommand, 'straddle-wizard');
    assert.equal(run.revision, 1);
    assert.equal(typeof run.runId, 'string');
    return run.runId;
  }
  function savePlan(text: string) {
    const tmp = join(repo, 'new-plan');
    writeFileSync(tmp, text);
    renameSync(tmp, join(repo, 'straddle-integration-plan.md'));
  }
  return { root, repo, env, state, agent, open, savePlan };
}

test('OMP environment variables cannot turn the Node test process into an OMP owner', t => {
  const { repo, state } = project(t);
  const result = spawnSync(process.execPath, [CLI, 'companion', 'open', '--client', 'omp', '--no-launch'], {
    cwd: repo, encoding: 'utf8', input: JSON.stringify({ question }), timeout: 10_000,
    env: {
      STRADDLE_WIZARD_STATE_DIR: state, PI_SESSION_ID: 'test-session', PI_TERMINAL_OWNER_PID: String(process.pid),
      OMP_BASH_SESSION: `test-session@${process.pid}`,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /live OMP session/);
  assert.equal(existsSync(state), false);
});

test('bare Wizard connects with permission, sends a verified choice, clears it on sync and disconnects on exit', async t => {
  const { repo, env, agent, open } = project(t);
  const id = open();
  const pane = terminal(t, repo, env, '--plain');
  const disclosure = await pane.see('2) Decline\n> ');
  assert.match(disclosure, /Claude Code.*plan-ses/);
  assert.ok(disclosure.includes(repo));
  assert.doesNotMatch(disclosure, /Connect a bank/);
  await pane.enter('Allow');
  const connected = await pane.see('q Exit\n> ');
  assert.match(connected, /Connected · Claude Code/);
  assert.match(connected, /Which flow fits checkout\?/);
  await pane.enter('2');
  await pane.see('Sent: Plaid Link');
  const selection = { revision: 1, questionId: 'bank', optionId: 'plaid', optionLabel: 'Plaid Link' };
  assert.deepEqual(agent(['receive', id, '--once', '--timeout-ms', '2000']), { event: 'selection', runId: id, ...selection });
  assert.deepEqual(agent(['check', id, '1']), { valid: true, ...selection });
  const next = { ...question, id: 'returning', number: 'Q3', title: 'Returning buyers', prompt: 'Which flow should returning buyers use?' };
  assert.equal(agent(['sync', id, '1'], { question: next }).revision, 2);
  const updated = await pane.see('The previous selection was cleared.');
  assert.match(updated, /Which flow should returning buyers use\?/);
  assert.match(agent(['check', id, '1'], undefined, 1).reason, /question changed/i);
  assert.match(agent(['check', id, '2'], undefined, 1).reason, /no pending selection/i);
  await pane.see('q Exit');
  await pane.enter('q');
  await pane.closed();
  const disconnected = agent(['receive', id, '--once', '--timeout-ms', '2000']);
  assert.equal(disconnected.event, 'disconnected');
  assert.equal(disconnected.disconnectedBy, 'wizard');
});

test('declining in bare Wizard notifies the agent and opens Home', async t => {
  const { repo, env, agent, open } = project(t);
  const id = open();
  const pane = terminal(t, repo, env, '--plain');
  await pane.see('2) Decline\n> ');
  await pane.enter('Decline');
  const home = await pane.see('0 Exit:');
  assert.match(home, /No project selected/);
  assert.doesNotMatch(home, /Connect a bank/);
  assert.equal(agent(['receive', id, '--once', '--timeout-ms', '2000']).event, 'declined');
  await pane.enter('0');
  await pane.closed();
});

test('bare Wizard returns to Home if the agent disconnects while the disclosure is open', async t => {
  const { repo, env, agent, open } = project(t);
  const id = open();
  const pane = terminal(t, repo, env, '--plain');
  await pane.see('2) Decline\n> ');
  agent(['sync', id, '1'], { kind: 'detach' });
  await pane.enter('Allow');
  assert.match(await pane.see('0 Exit:'), /No project selected/);
  await pane.enter('0');
  assert.match(await pane.closed(), /no longer waiting/i);
});

test('open waits for a real child pane launched through tmux to claim the run', { skip: process.platform === 'win32' }, t => {
  const { root, repo, env, agent } = project(t);
  const input = join(root, 'input');
  execFileSync('mkfifo', [input]);
  const writer = openSync(input, 'r+');
  t.after(() => closeSync(writer));
  writeFileSync(join(root, 'tmux'), `#!/bin/sh
[ "$1" = split-window ] && [ "$3" = -c ] && [ "$4" = "$PWD" ] && [ "$5" = -- ] || exit 2
shift 5
"$@" --plain < "$HOME/input" > "$HOME/pane" 2>&1 &
`, { mode: 0o755 });
  Object.assign(env, { TMUX: 'local', PATH: root });
  const run = agent(['open', '--dir', repo], { question });
  assert.equal(run.status, 'connected');
  assert.equal(run.fallbackCommand, undefined);
  writeSync(writer, 'q\n');
  assert.equal(agent(['receive', run.runId, '--once', '--timeout-ms', '2000']).disconnectedBy, 'wizard');
  const pane = readFileSync(join(root, 'pane'), 'utf8');
  assert.match(pane, /Connected · Claude Code/);
  assert.doesNotMatch(pane, /Allow|Decline/);
});

test('correcting an earlier decision invalidates both Enter and a previously sent answer', async t => {
  const { repo, env, open, agent, savePlan } = project(t);
  savePlan(draft);
  const id = open();
  const pane = terminal(t, repo, env, 'companion', '--run', id);
  const initial = await pane.see('q Exit');
  const rich = initial.includes('Enter Select');
  if (!rich) await pane.see('> ');
  savePlan(draft.replace('TypeScript', 'Ruby'));
  await pane.see('Ruby');
  if (rich) pane.key('\r');
  else {
    await pane.see('q Exit');
    await pane.enter('1');
  }
  await pane.see('The plan changed');
  assert.equal(agent(['sync', id, '1'], { question: { ...question, title: 'Updated choices' } }).revision, 2);
  await pane.see('Updated choices');
  if (rich) pane.key('\r');
  else {
    await pane.see('q Exit');
    await pane.enter('2');
  }
  await pane.see('Sent:');
  assert.equal(agent(['check', id, '2']).valid, true);
  savePlan(draft.replace('TypeScript', 'Go'));
  const stale = agent(['check', id, '2'], undefined, 1);
  assert.equal(stale.valid, false);
  assert.match(stale.reason, /plan changed/i);
  assert.equal(stale.optionId, undefined);
  pane.key('\x03');
  await pane.closed();
});

test('manual Companion follows the saved approval hash and visual, then retains decisions after agent detach', async t => {
  const { root, repo, env, open, agent, savePlan } = project(t);
  savePlan(draft);
  const id = open();
  const pane = terminal(t, root, env, 'companion', '--dir', repo, '--plain');
  await pane.see('2) Decline\n> ');
  await pane.enter('1');
  assert.match(await pane.see('q Exit\n> '), /Plan: Draft/);
  const settled = decisions.replace('| 1 |', '| |').replace('open | open', 'Straddle Bridge | developer');
  const hash = sha256(heading + settled);
  const approved = `${heading}- Plan state: Approved\n- Approval: sha256 ${hash}\n${settled}`;
  const visual = join(repo, 'straddle-plan-visual.html');
  writeFileSync(visual, '<html></html>');
  await pane.see(`Visual: ${visual}`);
  savePlan(approved);
  const ready = await pane.see('Ready for Integrate or Test');
  assert.ok(ready.includes(`Plan: Approved ${hash.slice(0, 8)}`), ready);
  assert.match(ready, /• SDK: TypeScript/);
  savePlan(approved.replace('TypeScript', 'Ruby'));
  await pane.see('Plan: Modified after approval');
  assert.doesNotMatch(await pane.see('q Exit'), /Ready for Integrate or Test/);
  agent(['sync', id, '1'], { kind: 'detach', reason: 'Continue in chat' });
  const detached = await pane.see('Disconnected by agent: Continue in chat');
  assert.match(detached, /Confirmed choices[\s\S]*SDK: Ruby/);
  assert.doesNotMatch(await pane.see('q Exit'), /Select/);
  await pane.enter('q');
  await pane.closed();
});

test('an earlier skills bundle reports unsupported without creating Companion state', t => {
  const { root, state, agent } = project(t);
  const bundle = join(root, 'plugin');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.3"}', 'skills/straddle-plan/SKILL.md': '# Plan' });
  const result = agent(['open', '--bundle', bundle]);
  assert.equal(result.status, 'unsupported');
  assert.equal(result.bundleSupportsCompanion, false);
  assert.equal(existsSync(state), false);
});

test('piped Wizard bypasses a pending disclosure and Home still works with HOME set to the project', async t => {
  const { repo, env, open } = project(t);
  const id = open();
  const result = await runWizard([], { cwd: repo, input: ['5'], env });
  assert.equal(result.code, 130, result.stdout + result.stderr);
  assert.match(result.stdout, /Cancelled\. I haven't saved or changed anything/);
  assert.doesNotMatch(result.stdout, /Companion|Connect to Claude Code|No project selected/);
  assert.equal(open(), id);
  const home = terminal(t, repo, { HOME: repo, PATH: '', TERM: 'xterm-256color', NO_COLOR: '1', STRADDLE_WIZARD_OFFLINE: '1' }, '--plain');
  assert.match(await home.see('No agent ready'), /No project selected/);
  await home.see('0 Exit:');
  await home.enter('0');
  await home.closed();
  assert.equal(existsSync(join(repo, '.local')), false);
});

test('Companion options stay local and discovery describes the interactive command without loading it', t => {
  const { repo, env, state } = project(t);
  for (const args of [
    ['companion', '--once'], ['companion', '--run', 'bad'], ['companion', 'other'],
    ['companion', 'open', '--plain'], ['--no-launch'],
  ]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^(Use straddle-wizard companion|Invalid Companion arguments|Unknown option)/);
    assert.doesNotMatch(result.stderr, /--run/);
  }
  const block = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name === 'node:sqlite' || name.endsWith('/companion.ts')) process.exit(42);
      return next(name, context);
    } });
  `)}`;
  for (const args of [['agent-context', '--json'], ['which', 'companion', '--json']]) {
    const result = runDiscovery(args, repo, { ...env, NODE_OPTIONS: `--import=${block}` });
    assert.equal(result.status, 0, result.stderr);
    const catalog = JSON.parse(result.stdout);
    const action = (catalog.actions ?? catalog.matches).find((item: { id: string }) => item.id === 'companion');
    assert.equal(action.interactive_only, true);
    assert.match(action.prerequisites.join(' '), /Claude Code, Codex, or OMP/);
    assert.deepEqual(action.argv, ['straddle-wizard', 'companion']);
  }
  assert.equal(existsSync(state), false);
});

test('companion supports --help, -h, --version, -v without loading Companion state and reports missing state cleanly', t => {
  const { repo, env, state } = project(t);
  const block = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name === 'node:sqlite' || name.endsWith('/companion.ts')) process.exit(42);
      return next(name, context);
    } });
  `)}`;
  for (const flag of ['--help', '-h']) {
    const res = spawnSync(process.execPath, [CLI, 'companion', flag], {
      cwd: repo, env: { ...env, NODE_OPTIONS: `--import=${block}` }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Straddle Wizard /);
    assert.doesNotMatch(res.stdout, /--run/);
  }
  for (const flag of ['--version', '-v']) {
    const res = spawnSync(process.execPath, [CLI, 'companion', flag], {
      cwd: repo, env: { ...env, NODE_OPTIONS: `--import=${block}` }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
  }
  const missing = spawnSync(process.execPath, [CLI, 'companion', '--run', '0123456789abcdef0123456789abcdef', '--dir', repo], {
    cwd: repo, env, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr.trim(), 'No matching Companion run is available.');
  assert.equal(existsSync(state), false);
});
