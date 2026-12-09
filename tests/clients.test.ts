import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import { CLIENT_NAMES, codexMcpOff, inspectClient, installPlan, launchCommand, manualHandoff, reviewCommand, runCommands } from '../src/clients.ts';
import { checklistPage, findRollout, followCodex } from '../src/codex.ts';
import { readObservedEvents } from '../src/events.ts';
import { ROOT, SKILLS_SOURCE, fakeClients, tempDir } from './helpers.ts';

const PROGRAM_LINE = 'Straddle Wizard program: straddle-plan → straddle-integrate. Start at straddle-plan.';
const CONTEXT = `${PROGRAM_LINE}\nRepository context confirmed in the Straddle Wizard: language TypeScript (detected); framework Next.js (detected).`;
// Flags that would replace the developer's own Cursor approval mode, sandbox, MCP approvals or workspace trust.
const PERMISSION_FLAGS = /^(-f|--force|--yolo|--sandbox|--approve-mcps|--trust|--auto-review)(=|$)/;

const LAUNCH = { client: 'cursor', skill: 'straddle-plan', repo: '/repo', context: CONTEXT, settingsPath: '/run/session.settings.json', pluginDir: '/bundle' } as const;
for (const [name, resume, expected] of [
  ['new', null, ['--workspace', '/repo', '--plugin-dir', '/bundle', `Use the straddle-plan skill.\n${CONTEXT}`]],
  ['resumed', 'abc', ['--workspace', '/repo', '--plugin-dir', '/bundle', '--resume=abc', `Use the straddle-plan skill.\n${CONTEXT}`]],
] as const) {
  test(`Cursor, ${name}: cursor-agent starts with the developer's own approval mode, no permission, sandbox, MCP-approval or trust flag`, () => {
    const command = launchCommand({ ...LAUNCH, resume });
    assert.deepEqual(command, { bin: 'cursor-agent', args: expected });
    assert.deepEqual(command.args.filter((a) => PERMISSION_FLAGS.test(a)), []);
  });
}

test('Manual: the paste text is what Auto sends, and its program line begins a line exactly as wizard-program.md expects', () => {
  const contract = readFileSync(join(SKILLS_SOURCE, 'skills', 'straddle-best-practices', 'references', 'wizard-program.md'), 'utf8');
  assert.match(contract, /a line beginning `Straddle Wizard program:`/);
  for (const client of CLIENT_NAMES) {
    const { prompt, steps } = manualHandoff({ client, skill: 'straddle-plan', repo: '/repo', context: CONTEXT, cliDir: '/opt/wizard cli/vendor', platform: 'darwin' });
    assert.equal(prompt, launchCommand({ ...LAUNCH, client, resume: null }).args.at(-1), client);
    const lines = prompt.split('\n');
    assert.equal(lines[0], client === 'claude' ? '/straddle:straddle-plan' : 'Use the straddle-plan skill.');
    assert.equal(lines[1], PROGRAM_LINE);
    assert.equal(lines.filter((l) => l.includes('Straddle Wizard program:')).length, 1);
    assert.match(steps.join('\n'), /Open \/repo in .+ with the Straddle plugin installed/);
    assert.match(steps[0]!, / Start it from a shell where you ran `export PATH='\/opt\/wizard cli\/vendor':\$PATH`, so the skills' `straddle` commands use the Wizard's Straddle CLI\.$/);
    const windows = manualHandoff({ client, skill: 'straddle-plan', repo: 'C:\\repo', context: CONTEXT, cliDir: "C:\\Users\\o'neil\\wizard\\vendor", platform: 'win32' });
    assert.ok(windows.steps[0]!.endsWith(" Start it from PowerShell where you ran `$env:Path = 'C:\\Users\\o''neil\\wizard\\vendor;' + $env:Path`, so the skills' `straddle` commands use the Wizard's Straddle CLI."), windows.steps[0]);
    assert.match(steps.at(-1)!, /`wizard resume`/);
  }
});

test('Manual never starts a client process', () => {
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const saved = process.env.PATH;
  process.env.PATH = fake.env.PATH;
  try {
    for (const client of CLIENT_NAMES) manualHandoff({ client, skill: 'straddle-setup', repo: '/repo', context: CONTEXT, cliDir: null, platform: 'darwin' });
  } finally {
    process.env.PATH = saved;
  }
  assert.deepEqual(fake.calls(), []);
  // The fakes do record a real call, so the empty log above means no client ran.
  inspectClient('cursor', fake.env);
  assert.deepEqual(fake.calls(), ['cursor-agent --version', 'cursor-agent status --format json']);
});

test('Cursor: login from `cursor-agent status`, a local plugin copy checked against the bundle, and straddle-api claimed only from a file that declares it, matched by name suffix', () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const cursor = join(fake.env.HOME!, '.cursor');
  mkdirSync(join(cursor, 'plugins', 'local'), { recursive: true });
  symlinkSync(SKILLS_SOURCE, join(cursor, 'plugins', 'local', 'straddle'));
  writeFileSync(join(cursor, 'mcp.json'), JSON.stringify({ mcpServers: { 'straddle-api-old': {}, 'plugin-straddle-straddle-api': {} } }));
  const state = inspectClient('cursor', fake.env, check.bundle);
  assert.equal(state.version, '2026.09.28-64d2043');
  assert.equal(state.loggedIn, true);
  assert.deepEqual(state.plugin, { state: 'installed', version: check.bundle.pluginVersion, verified: true });
  assert.equal(state.apiMcp, 'plugin-straddle-straddle-api in ~/.cursor/mcp.json');
  // Without a configured server, the local plugin's own mcp.json declares it, under Cursor's prefixed name.
  writeFileSync(join(cursor, 'mcp.json'), JSON.stringify({ mcpServers: { 'straddle-api-old': {} } }));
  assert.match(inspectClient('cursor', fake.env, check.bundle).apiMcp, /^declared by the Straddle plugin in .+\/plugins\/local\/straddle, which Cursor names plugin-straddle-straddle-api;/);

  const out = fakeClients('Not logged in');
  const bare = inspectClient('cursor', out.env, check.bundle);
  assert.equal(bare.loggedIn, false);
  assert.deepEqual(bare.plugin, { state: 'unverified', version: null, verified: false });
  // An empty Cursor home: cursor-agent being installed is no evidence of a Straddle server.
  assert.match(bare.apiMcp, /^not detected: no straddle-api/);
});

test('Cursor manual install instructs importing the GitHub skills repo as a team marketplace, never the local bundle path', () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const state = inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env, check.bundle);
  const plan = installPlan(state, check.bundle);
  assert.equal(plan.kind, 'manual');
  if (plan.kind !== 'manual') return;
  assert.ok(plan.steps.some((step) => step.includes('https://github.com/straddle-build/skills')), plan.steps.join('\n'));
  assert.equal(plan.steps.some((step) => step.includes(check.bundle.path)), false, plan.steps.join('\n'));
});

test('Cursor login detection parses structured JSON status, falls back to plain status on unsupported flags, and reports null on unknown or failed status', () => {
  const scriptEnv = (body: string) => {
    const dir = tempDir('cursor-status');
    const log = join(dir, 'calls.log');
    writeFileSync(join(dir, 'cursor-agent'), `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`);
    chmodSync(join(dir, 'cursor-agent'), 0o755);
    return {
      env: { HOME: dir, PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
      calls: () => readFileSync(log, 'utf8').trim().split('\n'),
    };
  };

  const authed = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"status":"authenticated","isAuthenticated":true}';; esac`);
  assert.equal(inspectClient('cursor', authed.env).loggedIn, true);
  assert.deepEqual(authed.calls(), ['--version', 'status --format json']);

  const unauthed = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"status":"unauthenticated","isAuthenticated":false}';; esac`);
  assert.equal(inspectClient('cursor', unauthed.env).loggedIn, false);

  const statusOnly = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"status":"authenticated"}';; esac`);
  assert.equal(inspectClient('cursor', statusOnly.env).loggedIn, true);

  const legacy = scriptEnv(`case "$*" in --version) echo 2025.01.01;; "status --format json") echo "error: unknown option '--format'" >&2; exit 2;; status) echo "✓ Logged in as dev@example.com";; esac`);
  assert.equal(inspectClient('cursor', legacy.env).loggedIn, true);
  assert.deepEqual(legacy.calls(), ['--version', 'status --format json', 'status']);

  const unknown = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"unexpected":true}';; esac`);
  assert.equal(inspectClient('cursor', unknown.env).loggedIn, null);

  const interrupted = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; *) kill -TERM $$;; esac`);
  assert.equal(inspectClient('cursor', interrupted.env).loggedIn, null);
});

// Codex's own config reader decides which MCP servers a session starts, so this runs the installed Codex against a
// throwaway CODEX_HOME. Without Codex here there is nothing native to check.
const codexHere = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0;
// Each MCP server Codex would start in `repo` with `args`, and whether it is enabled.
const codexServers = (repo: string, env: NodeJS.ProcessEnv, args: string[]) => (JSON.parse(spawnSync('codex', [...args, 'mcp', 'list', '--json'], { cwd: repo, env, encoding: 'utf8' }).stdout) as Array<{ name: string; enabled: boolean }>).map((s) => [s.name, s.enabled]);
test('the Codex review turns off every configured MCP server for its process only, as Codex itself reports, and leaves the config file as it was', { skip: !codexHere && 'codex is not installed' }, () => {
  const home = tempDir('codex-home');
  const repo = tempDir('codex-repo');
  const config = '[mcp_servers.review_sentinel]\ncommand = "/usr/bin/false"\nenabled = true\n\n[mcp_servers."dotted.name"]\nurl = "https://example.invalid/mcp"\n';
  writeFileSync(join(home, 'config.toml'), config);
  const env = { ...process.env, CODEX_HOME: home };
  // The negative control: an empty override is merged and turns nothing off.
  assert.deepEqual(codexServers(repo, env, ['-c', 'mcp_servers={}']), [['dotted.name', true], ['review_sentinel', true]]);
  const off = codexMcpOff(repo, env);
  assert.ok(off.ok, off.ok ? '' : off.reason);
  assert.deepEqual(codexServers(repo, env, off.config), [['dotted.name', false], ['review_sentinel', false]]);
  const launch = reviewCommand({ client: 'codex', repo, settingsPath: '', pluginDir: '', line: 'x', codexConfig: off.config });
  assert.deepEqual(launch?.args.slice(0, -3), ['--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'hooks', ...off.config]);
  assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), config);
  // A config Codex can't read means no review rather than a review with servers on.
  writeFileSync(join(home, 'config.toml'), '[mcp_servers.broken]\nenabled = true\n');
  assert.deepEqual(codexMcpOff(repo, env), { ok: false, reason: "Codex couldn't list its MCP servers, so I can't turn them off for the review" });
});

test('the Codex review also turns off the MCP servers the installed Straddle plugin provides, which have no config entry to merge into', { skip: !codexHere && 'codex is not installed' }, () => {
  const home = tempDir('codex-plugin-home');
  const repo = tempDir('codex-plugin-repo');
  const env = { ...process.env, CODEX_HOME: home };
  for (const args of [['plugin', 'marketplace', 'add', SKILLS_SOURCE], ['plugin', 'add', 'straddle@straddle']]) {
    const r = spawnSync('codex', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(codexServers(repo, env, []), [['straddle-api', true], ['straddle-docs', true]]);
  const off = codexMcpOff(repo, env);
  assert.ok(off.ok, off.ok ? '' : off.reason);
  assert.deepEqual(codexServers(repo, env, off.config), [['straddle-api', false], ['straddle-docs', false]]);
});

test('checklistPage returns 500 text/plain when render throws and recovers on subsequent requests', async () => {
  let fail = true;
  const page = await checklistPage(() => {
    if (fail) throw new Error('transient read error');
    return 'Step 1 <ok>';
  });
  assert.ok(page);
  try {
    const failed = await fetch(page.url);
    assert.equal(failed.status, 500);
    assert.match(failed.headers.get('content-type') ?? '', /^text\/plain/);

    fail = false;
    const ok = await fetch(page.url);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(await ok.text(), /Step 1 &lt;ok&gt;/);
  } finally {
    page.close();
  }
});

test('checklistPage resolves null on bind failure instead of crashing the process', async () => {
  const originalListen = Server.prototype.listen;
  Server.prototype.listen = function (this: Server) {
    queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EPERM 127.0.0.1'), { code: 'EPERM' })));
    return this;
  };
  try {
    const page = await checklistPage(() => 'ok');
    assert.equal(page, null);
  } finally {
    Server.prototype.listen = originalListen;
  }
});

test('findRollout normalizes backslash separators and reads only the first line of large rollouts', () => {
  const codexHome = tempDir('codex-rollouts');
  const repo = tempDir('codex-repo');
  const sessions = join(codexHome, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const since = Date.now() - 10_000;
  const meta = JSON.stringify({
    type: 'session_meta',
    timestamp: new Date(since + 1000).toISOString(),
    payload: { id: 'sess-large', cwd: repo, timestamp: new Date(since + 1000).toISOString(), base_instructions: { text: 'x'.repeat(270_000) } },
  });
  const largeFile = join(sessions, 'rollout-large-sess-large.jsonl');
  const fd = openSync(largeFile, 'w');
  try {
    writeSync(fd, `${meta}\r\n`);
    // Exceeds V8's max string length so reading the full file as UTF-8 would throw.
    ftruncateSync(fd, 600 * 1024 * 1024);
  } finally {
    closeSync(fd);
  }
  assert.equal(findRollout({ CODEX_HOME: codexHome }, repo, since, null), largeFile);

  const winHome = tempDir('codex-win-rollouts');
  const winSessions = join(winHome, 'sessions');
  mkdirSync(winSessions, { recursive: true });
  const winFile = join(winSessions, '2026\\12\\08\\rollout-2026-12-08-win123.jsonl');
  writeFileSync(winFile, `${JSON.stringify({ type: 'session_meta', payload: { id: 'win123', cwd: repo, timestamp: new Date(since + 2000).toISOString() } })}\n`);
  assert.equal(findRollout({ CODEX_HOME: winHome }, repo, since, 'win123'), winFile);
  assert.equal(findRollout({ CODEX_HOME: winHome }, repo, since, null), winFile);
});

test('followCodex flushes trailing partial line on stop and unrefs its polling timer', () => {
  const codexHome = tempDir('codex-follow');
  const repo = tempDir('codex-follow-repo');
  const sessions = join(codexHome, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const eventsFile = join(tempDir('codex-events'), 'events.jsonl');
  const since = Date.now() - 10_000;
  const rolloutFile = join(sessions, 'rollout-2026-12-08-partial1.jsonl');
  const meta = JSON.stringify({ type: 'session_meta', timestamp: new Date(since + 1000).toISOString(), payload: { id: 'partial1', cwd: repo, timestamp: new Date(since + 1000).toISOString() } });
  const trailing = JSON.stringify({
    type: 'response_item',
    timestamp: new Date(since + 2000).toISOString(),
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready"}' }] },
  });
  writeFileSync(rolloutFile, `${meta}\n${trailing}`);

  const state = followCodex({ CODEX_HOME: codexHome }, repo, eventsFile, since, null).stop();
  assert.equal(state.session, 'partial1');
  assert.equal(state.text.length, 1);
  const events = readObservedEvents(eventsFile).events;
  assert.ok(events.some((e) => e.kind === 'marker' && e.marker.kind === 'handoff' && e.marker.skill === 'straddle-setup'), JSON.stringify(events));

  const child = spawnSync(
    process.execPath,
    ['-e', `import { followCodex } from ${JSON.stringify(join(ROOT, 'src', 'codex.ts'))}; followCodex({ CODEX_HOME: ${JSON.stringify(codexHome)} }, ${JSON.stringify(repo)}, ${JSON.stringify(eventsFile)}, ${since}, null);`],
    { encoding: 'utf8', timeout: 5_000 },
  );
  assert.equal(child.status, 0, child.stderr || String(child.error));
});

test('inspectClient, runCommands, and codexMcpOff ignore shims in repo node_modules/.bin', () => {
  const repo = tempDir('client-shims');
  const repoBin = join(repo, 'node_modules', '.bin');
  const nestedBin = join(repo, 'apps', 'web', 'node_modules', '.bin');
  mkdirSync(repoBin, { recursive: true });
  mkdirSync(nestedBin, { recursive: true });
  const shimHit = join(repo, 'shim-ran');
  for (const bin of ['claude', 'codex', 'cursor-agent']) {
    for (const dir of [repoBin, nestedBin]) {
      const target = join(dir, bin);
      writeFileSync(target, `#!/bin/sh\necho "${dir}/${bin}" >> '${shimHit}'\nexit 0\n`);
      chmodSync(target, 0o755);
    }
  }

  const real = fakeClients('✓ Logged in as dev@example.com');
  const poisonedEnv = {
    ...real.env,
    PATH: [repoBin, nestedBin, './node_modules/.bin', real.env.PATH].join(':'),
  };
  for (const client of CLIENT_NAMES) {
    const state = inspectClient(client, poisonedEnv);
    assert.ok(state.version !== null, client);
  }
  const ran = runCommands(
    [
      { bin: 'claude', args: ['--version'] },
      { bin: 'codex', args: ['--version'] },
    ],
    poisonedEnv,
  );
  assert.deepEqual(ran.map((r) => r.outcome), ['ok', 'ok']);
  assert.equal(existsSync(shimHit), false);

  // When only shims exist (no real client outside node_modules/.bin), inspection and codexMcpOff fail closed.
  const shimOnlyEnv = { HOME: real.env.HOME, PATH: [repoBin, nestedBin, './node_modules/.bin'].join(':') };
  const saved = process.cwd();
  process.chdir(repo);
  try {
    assert.equal(inspectClient('claude', shimOnlyEnv).version, null);
    assert.equal(inspectClient('codex', shimOnlyEnv).version, null);
    assert.equal(inspectClient('cursor', shimOnlyEnv).version, null);
    const mcpOff = codexMcpOff(repo, shimOnlyEnv);
    assert.equal(mcpOff.ok, false);
  } finally {
    process.chdir(saved);
  }
  assert.equal(existsSync(shimHit), false);
});
