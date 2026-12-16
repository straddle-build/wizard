import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  agentPreferencePath, detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference,
  supportsTask, type AgentReadiness,
} from '../src/agent-choice.ts';
import { CLIENT_LABEL, CLIENT_NAMES, HEADLESS_ASK_CLIENTS, REVIEW_CLIENTS, type ClientName } from '../src/clients.ts';
import { tempDir } from './helpers.ts';

function readinessFor(readyClients: readonly ClientName[], reasons: Partial<Record<ClientName, string>> = {}): AgentReadiness[] {
  return CLIENT_NAMES.map(name => ({
    name,
    label: CLIENT_LABEL[name],
    ready: readyClients.includes(name),
    reason: readyClients.includes(name) ? null : (reasons[name] ?? `${CLIENT_LABEL[name]} isn't installed or isn't on your PATH.`),
  }));
}

function writeExecutable(dir: string, name: string, script: string): string {
  const file = join(dir, name);
  writeFileSync(file, script, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('supportsTask matches task capabilities across all clients', () => {
  for (const name of CLIENT_NAMES) {
    assert.equal(supportsTask(name, 'handoff'), true);
    assert.equal(supportsTask(name, 'review'), REVIEW_CLIENTS.some(client => client === name));
    assert.equal(supportsTask(name, 'ask'), HEADLESS_ASK_CLIENTS.some(client => client === name));
  }
});

test('resolveAgent honors precedence: flag > supported launcher > saved > only-ready > choose/none/pending', () => {
  // Rule 1: --client wins immediately without waiting for readiness or checking supportsTask.
  assert.deepEqual(
    resolveAgent({ task: 'review', flag: 'omp', launcher: 'claude', saved: 'codex', readiness: null }),
    { kind: 'active', name: 'omp', source: 'flag' },
  );

  // Rule 2: launcher wins when it supports the task, even while readiness is pending.
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: 'omp', saved: 'codex', readiness: null }),
    { kind: 'active', name: 'omp', source: 'launcher' },
  );
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: 'codex', saved: 'claude', readiness: null }),
    { kind: 'active', name: 'codex', source: 'launcher' },
  );

  // Rule 2 boundary: launcher that cannot run the task does not become active; falls through.
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: 'omp', saved: 'codex', readiness: readinessFor(['claude', 'codex', 'omp']) }),
    { kind: 'active', name: 'codex', source: 'saved' },
  );
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: 'omp', saved: null, readiness: readinessFor(['claude', 'omp']) }),
    { kind: 'active', name: 'claude', source: 'only-ready' },
  );
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: 'omp', saved: null, readiness: null }),
    { kind: 'pending' },
  );

  // Rule 3: saved agent ready & supported becomes active even when multiple agents are ready.
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: null, saved: 'codex', readiness: readinessFor(['claude', 'codex']) }),
    { kind: 'active', name: 'codex', source: 'saved' },
  );

  // Rule 3 adversarial: saved signed out never silently switches to another ready agent.
  assert.deepEqual(
    resolveAgent({
      task: 'handoff',
      launcher: null,
      saved: 'codex',
      readiness: readinessFor(['claude'], { codex: 'Sign in with codex login' }),
    }),
    {
      kind: 'choose',
      options: ['claude'],
      blocked: { name: 'codex', reason: 'Sign in with codex login' },
    },
  );

  // Rule 3 adversarial: saved uninstalled and nothing else ready -> none with blocked.
  assert.deepEqual(
    resolveAgent({
      task: 'handoff',
      launcher: null,
      saved: 'codex',
      readiness: readinessFor([]),
    }),
    {
      kind: 'none',
      blocked: { name: 'codex', reason: "Codex isn't installed or isn't on your PATH." },
    },
  );

  // Rule 3 adversarial: saved missing from readiness array still produces blocked reason.
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: null, saved: 'codex', readiness: [] }),
    {
      kind: 'none',
      blocked: { name: 'codex', reason: "Codex isn't installed or isn't on your PATH." },
    },
  );

  // Rule 3 adversarial: saved agent that cannot run the task (OMP for review) -> choose with blocked, never active.
  const ompReview = resolveAgent({
    task: 'review',
    launcher: null,
    saved: 'omp',
    readiness: readinessFor(['omp', 'claude']),
  });
  assert.equal(ompReview.kind, 'choose');
  assert.deepEqual(ompReview.options, ['claude']);
  assert.equal(ompReview.blocked?.name, 'omp');
  assert.match(ompReview.blocked?.reason ?? '', /OMP.*payment review/i);

  // Rule 3 adversarial: saved agent cannot run task and no supported agent is ready -> none with blocked.
  const ompReviewNone = resolveAgent({
    task: 'review',
    launcher: null,
    saved: 'omp',
    readiness: readinessFor(['omp', 'cursor']),
  });
  assert.equal(ompReviewNone.kind, 'none');
  assert.equal(ompReviewNone.blocked?.name, 'omp');

  // Rule 4: no default -> only-ready, choose, or none filtered by task support.
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: null, saved: null, readiness: readinessFor(['cursor', 'omp', 'codex']) }),
    { kind: 'active', name: 'codex', source: 'only-ready' },
  );
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: null, saved: null, readiness: readinessFor(['claude', 'codex']) }),
    { kind: 'choose', options: ['claude', 'codex'], blocked: null },
  );
  assert.deepEqual(
    resolveAgent({ task: 'review', launcher: null, saved: null, readiness: readinessFor(['cursor', 'omp']) }),
    { kind: 'none', blocked: null },
  );

  // Rule 5: pending whenever readiness is null and needed.
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: null, saved: 'codex', readiness: null }),
    { kind: 'pending' },
  );
  assert.deepEqual(
    resolveAgent({ task: 'handoff', launcher: null, saved: null, readiness: null }),
    { kind: 'pending' },
  );
});

test('launchingAgent detects single launching agent and returns null when absent, disabled, config-only, or ambiguous', () => {
  assert.equal(launchingAgent({}), null);
  assert.equal(launchingAgent({ CLAUDE_CODE_SESSION_ID: 'session-1' }), 'claude');
  assert.equal(launchingAgent({ CLAUDE_PID: '4242' }), 'claude');
  assert.equal(launchingAgent({ CLAUDE_CODE_ENTRYPOINT: 'cli' }), 'claude');
  assert.equal(launchingAgent({ CLAUDECODE: '1' }), 'claude');
  assert.equal(launchingAgent({ CODEX_THREAD_ID: 'thread-1' }), 'codex');
  assert.equal(launchingAgent({ CODEX_SESSION_ID: 'session-1' }), 'codex');
  assert.equal(launchingAgent({ CODEX_SANDBOX: 'seatbelt' }), 'codex');
  assert.equal(launchingAgent({ CURSOR_AGENT: '1' }), 'cursor');
  assert.equal(launchingAgent({ OPENCODE: '1' }), 'opencode');
  assert.equal(launchingAgent({ OPENCODE_PID: '555' }), 'opencode');
  assert.equal(launchingAgent({ PI_SESSION_ID: 'pi-session-1' }), 'pi');
  assert.equal(launchingAgent({ OMP_BASH_SESSION: 'sess@123', PI_SESSION_ID: 'sess', PI_TERMINAL_OWNER_PID: '123', CLAUDECODE: '1', OMPCODE: '1' }), 'omp');
  assert.equal(launchingAgent({ ANTIGRAVITY_CONVERSATION_ID: 'conv-1' }), 'antigravity');
  assert.equal(launchingAgent({ ANTIGRAVITY_AGENT: '1' }), 'antigravity');

  // Config-override variables and disabled/blank flags do not claim a launcher.
  assert.equal(launchingAgent({ CODEX_HOME: '/tmp/codex', CLAUDE_CONFIG_DIR: '/tmp/claude', OPENCODE_CONFIG: '/tmp/oc.json', OPENCODE_CONFIG_CONTENT: '{}', ANTIGRAVITY_APP_PATH: '/Applications/Antigravity.app' }), null);
  assert.equal(launchingAgent({ CLAUDECODE: '0', CURSOR_AGENT: 'false', OPENCODE: '0', CODEX_THREAD_ID: '   ' }), null);

  // Multiple agents present -> null (ambiguous).
  assert.equal(launchingAgent({ CLAUDE_CODE_SESSION_ID: 's1', CODEX_THREAD_ID: 't1' }), null);
  assert.equal(launchingAgent({ CLAUDE_CODE_SESSION_ID: 's1', OMP_BASH_SESSION: 's@1' }), null);
  assert.equal(launchingAgent({ CODEX_THREAD_ID: 't1', PI_SESSION_ID: 'p1' }), null);
  assert.equal(launchingAgent({ CURSOR_AGENT: '1', OPENCODE: '1' }), null);
});

test('preference path respects HOME, XDG_CONFIG_HOME, and Windows APPDATA without writing inside a project', () => {
  assert.equal(
    agentPreferencePath({ HOME: '/home/dev', XDG_CONFIG_HOME: '/home/dev/.xdg' }, 'linux'),
    '/home/dev/.xdg/straddle-wizard/preferences.json',
  );
  assert.equal(
    agentPreferencePath({ HOME: '/home/dev', XDG_CONFIG_HOME: 'relative/path' }, 'linux'),
    '/home/dev/.config/straddle-wizard/preferences.json',
  );
  assert.equal(
    agentPreferencePath({ HOME: '/Users/dev' }, 'darwin'),
    '/Users/dev/.config/straddle-wizard/preferences.json',
  );
  assert.equal(
    agentPreferencePath({ USERPROFILE: 'C:\\Users\\dev', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' }, 'win32'),
    'C:\\Users\\dev\\AppData\\Roaming\\straddle-wizard\\preferences.json',
  );
  assert.equal(
    agentPreferencePath({ USERPROFILE: 'C:\\Users\\dev' }, 'win32'),
    'C:\\Users\\dev\\AppData\\Roaming\\straddle-wizard\\preferences.json',
  );
  assert.equal(agentPreferencePath({ USERPROFILE: 'C:\\Users\\dev', APPDATA: 'relative' }, 'win32'),
    'C:\\Users\\dev\\AppData\\Roaming\\straddle-wizard\\preferences.json');
  assert.ok(agentPreferencePath({ HOME: '.' }, 'linux').startsWith('/'));
});

test('loadAgentPreference and saveAgentPreference roundtrip and handle invalid, unreadable, and unwritable states safely', () => {
  const home = tempDir('pref-home');
  const xdg = tempDir('pref-xdg');
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg };
  const prefPath = agentPreferencePath(env);

  // Missing file -> null and creates nothing.
  assert.equal(loadAgentPreference(env), null);
  assert.equal(existsSync(prefPath), false);

  // Save and overwrite roundtrip.
  saveAgentPreference(env, 'codex');
  assert.equal(loadAgentPreference(env), 'codex');
  saveAgentPreference(env, 'claude');
  assert.equal(loadAgentPreference(env), 'claude');

  // Corrupt, empty, wrong-type, unknown, or wrong-version files return null and are left untouched.
  for (const raw of [
    '',
    '{not valid json',
    '[]',
    '"codex"',
    JSON.stringify({ version: 2, client: 'codex' }),
    JSON.stringify({ client: 'codex' }),
    JSON.stringify({ version: 1, client: 42 }),
    JSON.stringify({ version: 1, client: null }),
    JSON.stringify({ version: 1, client: 'vscode' }),
    JSON.stringify({ version: 1, client: 'unknown-agent' }),
  ]) {
    writeFileSync(prefPath, raw, 'utf8');
    assert.equal(loadAgentPreference(env), null, `expected null for: ${raw}`);
    assert.equal(readFileSync(prefPath, 'utf8'), raw, `file must remain untouched for: ${raw}`);
  }

  // Directory at preference file path -> null, no crash.
  const dirEnv: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: tempDir('pref-dir-collision') };
  const dirPath = agentPreferencePath(dirEnv);
  mkdirSync(dirPath, { recursive: true });
  assert.equal(loadAgentPreference(dirEnv), null);

  // Unreadable preference file -> null, left unchanged, no crash (skip when running as root).
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const unreadableEnv: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: tempDir('pref-unreadable') };
    saveAgentPreference(unreadableEnv, 'codex');
    const unreadablePath = agentPreferencePath(unreadableEnv);
    chmodSync(unreadablePath, 0o000);
    try {
      assert.equal(loadAgentPreference(unreadableEnv), null);
    } finally {
      chmodSync(unreadablePath, 0o600);
    }
    assert.equal(loadAgentPreference(unreadableEnv), 'codex');
  }

  // Unwritable config dir -> clear user-facing error and no stray temp files.
  const blockedBase = tempDir('pref-blocked');
  const blockingFile = join(blockedBase, 'not-a-dir');
  writeFileSync(blockingFile, 'blocker');
  assert.throws(
    () => saveAgentPreference({ HOME: home, XDG_CONFIG_HOME: blockingFile }, 'codex'),
    /Could not save your agent preference.*Continuing with this session only\./,
  );
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const roRoot = tempDir('pref-ro');
    const roDir = join(roRoot, 'straddle-wizard');
    mkdirSync(roDir, { recursive: true, mode: 0o500 });
    chmodSync(roDir, 0o500);
    try {
      assert.throws(
        () => saveAgentPreference({ HOME: home, XDG_CONFIG_HOME: roRoot }, 'codex'),
        /Could not save your agent preference.*permission denied.*Continuing with this session only\./,
      );
      assert.deepEqual(readdirSync(roDir), []);
    } finally {
      chmodSync(roDir, 0o700);
    }
  }
});

test('two processes saving agent preferences concurrently never leave a torn file or leftover temp files', async () => {
  const xdg = tempDir('pref-race');
  const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: xdg, APPDATA: xdg, SystemRoot: process.env.SystemRoot };
  const moduleUrl = new URL('../src/agent-choice.ts', import.meta.url).href;
  const worker = (client: ClientName) => `
    import { saveAgentPreference } from ${JSON.stringify(moduleUrl)};
    for (let i = 0; i < 40; i++) saveAgentPreference(process.env, ${JSON.stringify(client)});
  `;
  const runWorker = (client: ClientName) => new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker(client)], { env, stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(`worker ${client} failed (${code}): ${stderr}`));
      else resolve(code ?? 0);
    });
  });

  await Promise.all([runWorker('claude'), runWorker('codex')]);
  const loaded = loadAgentPreference(env);
  assert.ok(loaded === 'claude' || loaded === 'codex', `unexpected preference: ${loaded}`);
  const dir = join(xdg, 'straddle-wizard');
  assert.deepEqual(readdirSync(dir), ['preferences.json']);
  const raw = readFileSync(join(dir, 'preferences.json'), 'utf8');
  assert.equal(statSync(join(dir, 'preferences.json')).isFile(), true);
  assert.deepEqual(JSON.parse(raw), { version: 1, client: loaded });
});

test('detectAgentReadiness probes only version and sign-in in a neutral directory without touching the project or plugins', async () => {
  const bin = tempDir('readiness-bin');
  const logFile = join(tempDir('readiness-log'), 'probes.jsonl');
  const projectDir = process.cwd();

  const probeScript = (client: string, body: string) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  client: ${JSON.stringify(client)},
  args,
  cwd: process.cwd(),
  pwd: process.env.PWD ?? null,
  hasKey: 'STRADDLE_API_KEY' in process.env,
}) + '\\n');
const cmd = args.join(' ');
${body}
`;

  writeExecutable(bin, 'claude', probeScript('claude', `
if (cmd === '--version') console.log('2.1.347 (Claude Code)');
else if (cmd === 'auth status --json') console.log('{"loggedIn":true}');
else process.exit(99);
`));
  writeExecutable(bin, 'codex', probeScript('codex', `
if (cmd === '--version') console.log('codex-cli 0.156.1');
else if (cmd === 'login status') { console.log('Not logged in'); process.exit(1); }
else process.exit(99);
`));
  writeExecutable(bin, 'cursor-agent', probeScript('cursor', `
if (cmd === '--version') console.log('2026.09.28-64d2043');
else if (cmd === 'status --format json') console.log('{"status":"authenticated","isAuthenticated":true}');
else process.exit(99);
`));
  writeExecutable(bin, 'omp', probeScript('omp', `
if (cmd === '--version') console.log('omp 19.4.9');
else process.exit(99);
`));
  const results = await detectAgentReadiness({
    PATH: bin,
    PWD: projectDir,
    STRADDLE_API_KEY: 'sk_test_never_pass_to_probes',
  });

  const byName = new Map(results.map(r => [r.name, r]));
  assert.equal(results.length, CLIENT_NAMES.length);
  assert.deepEqual(byName.get('claude'), { name: 'claude', label: 'Claude Code', ready: true, reason: null });
  assert.deepEqual(byName.get('codex'), { name: 'codex', label: 'Codex', ready: false, reason: 'Sign in with codex login' });
  assert.deepEqual(byName.get('cursor'), { name: 'cursor', label: 'Cursor', ready: true, reason: null });
  assert.deepEqual(byName.get('omp'), { name: 'omp', label: 'OMP', ready: true, reason: null });
  assert.equal(byName.get('opencode')?.ready, false);
  assert.match(byName.get('opencode')?.reason ?? '', /isn't installed or isn't on your PATH/);

  const probes = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as {
    client: string; args: string[]; cwd: string; pwd: string | null; hasKey: boolean;
  });
  for (const probe of probes) {
    assert.ok(!realpathSync(probe.cwd).startsWith(realpathSync(projectDir) + '/'));
    assert.notEqual(realpathSync(probe.cwd), realpathSync(projectDir));
    assert.equal(probe.pwd, null);
    assert.equal(probe.hasKey, false);
    assert.doesNotMatch(probe.args.join(' '), /plugin|mcp|install/i);
  }
});

test('an unreadable Claude sign-in response is not a ready agent', async () => {
  const bin = tempDir('bad-login');
  writeExecutable(bin, 'claude', `#!${process.execPath}\nconsole.log(process.argv[2] === '--version' ? '2.1.347' : 'not JSON');`);
  const [claude] = await detectAgentReadiness({ PATH: bin });
  assert.equal(claude?.ready, false);
  assert.match(claude?.reason ?? '', /Check claude/);
});

test('detectAgentReadiness matches detectPickerAgents on Windows .cmd shim launchability', async () => {
  const dir = tempDir('win-readiness');
  writeFileSync(join(dir, 'codex.cmd'), '@"C:\\Program Files\\Codex\\codex.exe" %*');
  writeFileSync(join(dir, 'pi.cmd'), 'node "%~dp0pi.cjs" %*');
  writeFileSync(join(dir, 'pi.cjs'), `console.log('pi 1.0.0');`);

  const results = await detectAgentReadiness({ PATH: dir }, undefined, 'win32');
  const codex = results.find(r => r.name === 'codex')!;
  assert.equal(codex.ready, false);
  assert.match(codex.reason ?? '', /^Auto can't pass its multiline prompt through codex\.cmd\./);

  const pi = results.find(r => r.name === 'pi')!;
  assert.equal(pi.ready, true);
  assert.equal(pi.reason, null);
});

test('detectAgentReadiness aborts promptly and terminates hung sign-in probes', async () => {
  const bin = tempDir('abort-bin');
  const pidFile = join(tempDir('abort-pid'), 'child.pid');
  writeExecutable(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo 'codex-cli 0.156.1'
  exit 0
fi
echo $$ > ${JSON.stringify(pidFile)}
exec ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 60000)"
`);

  const controller = new AbortController();
  const started = Date.now();
  const pending = detectAgentReadiness({ PATH: bin }, controller.signal);

  const deadline = Date.now() + 2000;
  while (!existsSync(pidFile) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(pidFile), true, 'hung probe should have started');
  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);

  controller.abort();
  const results = await pending;
  assert.ok(Date.now() - started < 3000, 'abort must resolve quickly without waiting for probe timeout');
  assert.equal(results.find(r => r.name === 'codex')?.ready, false);

  const killDeadline = Date.now() + 1000;
  while (pidAlive(childPid) && Date.now() < killDeadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(pidAlive(childPid), false, `aborted probe child ${childPid} must be terminated`);
});

test('detectAgentReadiness times out a hung sign-in probe and still reports healthy agents as ready', { timeout: 15_000 }, async () => {
  const bin = tempDir('timeout-bin');
  const pidFile = join(tempDir('timeout-pid'), 'hung.pid');
  writeExecutable(bin, 'claude', `#!/bin/sh
case "$*" in
  --version) echo '2.1.347 (Claude Code)' ;;
  'auth status --json') echo '{"loggedIn":true}' ;;
esac
`);
  writeExecutable(bin, 'codex', `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo 'codex-cli 0.156.1'
  exit 0
fi
echo $$ > ${JSON.stringify(pidFile)}
exec ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 60000)"
`);

  const results = await detectAgentReadiness({ PATH: bin });
  const claude = results.find(r => r.name === 'claude')!;
  const codex = results.find(r => r.name === 'codex')!;
  assert.deepEqual(claude, { name: 'claude', label: 'Claude Code', ready: true, reason: null });
  assert.equal(codex.ready, false);
  assert.match(codex.reason ?? '', /timed out.*codex login/i);

  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  const killDeadline = Date.now() + 1000;
  while (pidAlive(childPid) && Date.now() < killDeadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(pidAlive(childPid), false, `timed-out probe child ${childPid} must be terminated`);
});
