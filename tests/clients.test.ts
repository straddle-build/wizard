import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import {
  API_MCP_URL, CLIENT_NAMES, DOCS_MCP_URL, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, MCP_ONLY_CLIENT_NAMES,
  codexMcpOff, inspectClient, inspectExtraMcpClient, inspectMcpClient, installPlan, isClientName, isMcpClientName, isMcpOnlyClientName,
  launchCommand, manualHandoff, mcpConfigPath, mcpRemovePlan, removePlan, reviewCommand, runCommands,
} from '../src/clients.ts';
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

function stubClientEnv(bin: 'claude' | 'codex', outputs: Record<string, string | { stdout?: string; status: number }>) {
  const dir = tempDir(`stub-${bin}`);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const cases = Object.entries(outputs).map(([args, res]) => {
    const stdout = typeof res === 'string' ? res : (res.stdout ?? '');
    const status = typeof res === 'string' ? 0 : res.status;
    return `  ${JSON.stringify(args)}) printf '%s\\n' '${stdout.replace(/'/g, `'\\''`)}'; exit ${status} ;;`;
  }).join('\n');
  writeFileSync(join(dir, bin), `#!/bin/sh\ncase "$*" in\n${cases}\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(dir, bin), 0o755);
  return {
    home,
    env: { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
  };
}

test('removePlan verifies marketplace and plugin ownership for Claude Code, Codex, and Cursor', () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const bundle = check.bundle;
  const symlinkedBundle = join(tempDir('bundle-link'), 'straddle-link');
  symlinkSync(bundle.path, symlinkedBundle);
  const foreignDir = tempDir('foreign-marketplace');

  // Claude Code: owned marketplace (even through a symlink) removes plugin and marketplace automatically.
  const claudeOwned = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: bundle.pluginVersion, enabled: true, installPath: bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: symlinkedBundle }]),
  });
  const claudeOwnedPlan = removePlan(inspectClient('claude', claudeOwned.env, bundle), bundle);
  assert.equal(claudeOwnedPlan.kind, 'commands');
  if (claudeOwnedPlan.kind === 'commands') {
    assert.deepEqual(claudeOwnedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['claude', 'plugin', 'uninstall', 'straddle@straddle'],
      ['claude', 'plugin', 'marketplace', 'remove', 'straddle'],
    ]);
  }

  // Claude Code: owned marketplace with disabled plugin removes both; with missing plugin removes only the marketplace.
  const claudeDisabled = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: bundle.pluginVersion, enabled: false, installPath: bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: bundle.path }]),
  });
  const claudeDisabledPlan = removePlan(inspectClient('claude', claudeDisabled.env, bundle), bundle);
  assert.equal(claudeDisabledPlan.kind, 'commands');
  if (claudeDisabledPlan.kind === 'commands') assert.equal(claudeDisabledPlan.commands.length, 2);

  const claudeMarketOnly = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: bundle.path }]),
  });
  const claudeMarketOnlyPlan = removePlan(inspectClient('claude', claudeMarketOnly.env, bundle), bundle);
  assert.equal(claudeMarketOnlyPlan.kind, 'commands');
  if (claudeMarketOnlyPlan.kind === 'commands') {
    assert.deepEqual(claudeMarketOnlyPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['claude', 'plugin', 'marketplace', 'remove', 'straddle'],
    ]);
  }

  // Claude Code: foreign marketplace preserves both marketplace and plugin and prints manual removal steps.
  const claudeForeign = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: '0.1.0', enabled: true, installPath: foreignDir }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: foreignDir }]),
  });
  const claudeForeignPlan = removePlan(inspectClient('claude', claudeForeign.env, bundle), bundle);
  assert.equal(claudeForeignPlan.kind, 'manual');
  if (claudeForeignPlan.kind === 'manual') {
    const text = claudeForeignPlan.steps.join('\n');
    assert.ok(text.includes(foreignDir), text);
    assert.ok(text.includes(bundle.path), text);
    assert.match(text, /claude plugin uninstall straddle@straddle/);
    assert.match(text, /claude plugin marketplace remove straddle/);
  }

  // Claude Code: marketplace with no reported path (e.g. remote/git) or missing verified bundle fails closed to manual.
  const claudeRemote = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', source: 'github' }]),
  });
  const claudeRemotePlan = removePlan(inspectClient('claude', claudeRemote.env, bundle), bundle);
  assert.equal(claudeRemotePlan.kind, 'manual');
  const claudeNoBundlePlan = removePlan(inspectClient('claude', claudeOwned.env, null), null);
  assert.equal(claudeNoBundlePlan.kind, 'manual');
  if (claudeNoBundlePlan.kind === 'manual') {
    const text = claudeNoBundlePlan.steps.join('\n');
    assert.match(text, /no verified Wizard bundle/);
    assert.match(text, /--bundle <path>/);
    assert.match(text, /claude plugin marketplace remove straddle/);
  }

  // Claude Code: failed marketplace or plugin inspection fails closed to manual.
  const claudeMarketFail = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': { stdout: 'error', status: 1 },
  });
  assert.equal(removePlan(inspectClient('claude', claudeMarketFail.env, bundle), bundle).kind, 'manual');

  const claudePluginFail = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': { stdout: 'error', status: 1 },
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: bundle.path }]),
  });
  assert.equal(removePlan(inspectClient('claude', claudePluginFail.env, bundle), bundle).kind, 'manual');

  // Claude Code: nothing registered returns nothing; orphaned verified plugin removes plugin only; orphaned unverified plugin is manual.
  const claudeEmpty = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(inspectClient('claude', claudeEmpty.env, null), null).kind, 'nothing');

  const claudeOrphanVerified = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: bundle.pluginVersion, enabled: true, installPath: bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([]),
  });
  const orphanVerifiedPlan = removePlan(inspectClient('claude', claudeOrphanVerified.env, bundle), bundle);
  assert.equal(orphanVerifiedPlan.kind, 'commands');
  if (orphanVerifiedPlan.kind === 'commands') {
    assert.deepEqual(orphanVerifiedPlan.commands.map((c) => [c.bin, ...c.args]), [['claude', 'plugin', 'uninstall', 'straddle@straddle']]);
  }

  const claudeOrphanUnverified = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: '0.1.0', enabled: true, installPath: foreignDir }]),
    'plugin marketplace list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(inspectClient('claude', claudeOrphanUnverified.env, bundle), bundle).kind, 'manual');

  // Codex: owned marketplace removes automatically; foreign or unverified marketplace stays manual; missing returns nothing.
  const codexOwned = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: bundle.pluginVersion }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: bundle.path }] }),
    'mcp list --json': JSON.stringify([]),
  });
  const codexOwnedPlan = removePlan(inspectClient('codex', codexOwned.env, bundle), bundle);
  assert.equal(codexOwnedPlan.kind, 'commands');
  if (codexOwnedPlan.kind === 'commands') {
    assert.deepEqual(codexOwnedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['codex', 'plugin', 'remove', 'straddle@straddle'],
      ['codex', 'plugin', 'marketplace', 'remove', 'straddle'],
    ]);
  }

  const codexForeign = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: foreignDir }] }),
    'mcp list --json': JSON.stringify([]),
  });
  const codexForeignPlan = removePlan(inspectClient('codex', codexForeign.env, bundle), bundle);
  assert.equal(codexForeignPlan.kind, 'manual');
  if (codexForeignPlan.kind === 'manual') {
    const text = codexForeignPlan.steps.join('\n');
    assert.ok(text.includes(foreignDir), text);
    assert.match(text, /codex plugin remove straddle@straddle/);
    assert.match(text, /codex plugin marketplace remove straddle/);
  }

  const codexMarketFail = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': { stdout: 'error', status: 1 },
    'mcp list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(inspectClient('codex', codexMarketFail.env, bundle), bundle).kind, 'manual');

  const codexEmpty = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(inspectClient('codex', codexEmpty.env, bundle), bundle).kind, 'nothing');

  // Cursor remains manual.
  const cursorState = inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env, bundle);
  assert.equal(removePlan(cursorState, bundle).kind, 'manual');
});

test('mcpRemovePlan verifies MCP URL ownership across owned, mixed, foreign, spoofed, missing, and unverified states', () => {
  const baseClaude = () => stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([]),
  });

  // Claude: absent .claude.json means nothing to remove.
  const claudeNone = baseClaude();
  assert.equal(mcpRemovePlan(inspectClient('claude', claudeNone.env)).kind, 'nothing');

  // Claude: both owned (with normalized trailing slash, uppercase host, default port) under CLAUDE_CONFIG_DIR.
  const claudeOwned = baseClaude();
  const cfgDir = join(claudeOwned.home, 'custom-claude-cfg');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, '.claude.json'), JSON.stringify({
    mcpServers: {
      'straddle-api': { type: 'http', url: 'HTTPS://MCP.STRADDLE.COM:443/mcp/' },
      'straddle-docs': { type: 'http', url: `${DOCS_MCP_URL}/` },
      unrelated: { type: 'http', url: 'https://example.invalid/mcp' },
    },
  }));
  const claudeOwnedPlan = mcpRemovePlan(inspectClient('claude', { ...claudeOwned.env, CLAUDE_CONFIG_DIR: cfgDir }));
  assert.equal(claudeOwnedPlan.kind, 'commands');
  if (claudeOwnedPlan.kind === 'commands') {
    assert.deepEqual(claudeOwnedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['claude', 'mcp', 'remove', '-s', 'user', 'straddle-api'],
      ['claude', 'mcp', 'remove', '-s', 'user', 'straddle-docs'],
    ]);
  }

  // Claude: mixed state removes only owned server and prints manual removal steps for the foreign server.
  const claudeMixed = baseClaude();
  writeFileSync(join(claudeMixed.home, '.claude.json'), JSON.stringify({
    mcpServers: {
      'straddle-api': { type: 'http', url: API_MCP_URL },
      'straddle-docs': { type: 'http', url: 'https://docs.custom.example/docs' },
    },
  }));
  const claudeMixedPlan = mcpRemovePlan(inspectClient('claude', claudeMixed.env));
  assert.equal(claudeMixedPlan.kind, 'commands');
  if (claudeMixedPlan.kind === 'commands') {
    assert.deepEqual(claudeMixedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['claude', 'mcp', 'remove', '-s', 'user', 'straddle-api'],
    ]);
    assert.match(claudeMixedPlan.note, /straddle-docs points to https:\/\/docs\.custom\.example\/docs/);
    assert.match(claudeMixedPlan.note, /claude mcp remove -s user straddle-docs/);
  }

  // Claude: spoofed hosts, wrong ports/protocols/paths/queries/credentials, swapped URLs, and stdio servers are rejected.
  for (const badEntry of [
    { type: 'http', url: 'https://mcp.straddle.com.evil.test/mcp' },
    { type: 'http', url: 'http://mcp.straddle.com/mcp' },
    { type: 'http', url: 'https://mcp.straddle.com:8443/mcp' },
    { type: 'http', url: 'https://mcp.straddle.com/mcp/extra' },
    { type: 'http', url: 'https://mcp.straddle.com/mcp?env=custom' },
    { type: 'http', url: 'https://mcp.straddle.com/mcp?' },
    { type: 'http', url: 'https://mcp.straddle.com/mcp#frag' },
    { type: 'http', url: 'https://mcp.straddle.com/mcp#' },
    { type: 'http', url: 'https://user:pass@mcp.straddle.com/mcp' },
    { type: 'http', url: DOCS_MCP_URL },
    { type: 'stdio', command: 'node', args: ['proxy.js'], url: API_MCP_URL },
  ]) {
    const claudeBad = baseClaude();
    writeFileSync(join(claudeBad.home, '.claude.json'), JSON.stringify({ mcpServers: { 'straddle-api': badEntry } }));
    const plan = mcpRemovePlan(inspectClient('claude', claudeBad.env));
    assert.equal(plan.kind, 'manual', JSON.stringify(badEntry));
    if (plan.kind === 'manual') {
      assert.match(plan.steps.join('\n'), /claude mcp remove -s user straddle-api/);
    }
  }

  // Claude: unreadable or corrupt .claude.json fails closed to manual.
  const claudeCorrupt = baseClaude();
  writeFileSync(join(claudeCorrupt.home, '.claude.json'), '{not-json');
  assert.equal(mcpRemovePlan(inspectClient('claude', claudeCorrupt.env)).kind, 'manual');

  const claudeBadShape = baseClaude();
  writeFileSync(join(claudeBadShape.home, '.claude.json'), JSON.stringify({ mcpServers: ['bad'] }));
  assert.equal(mcpRemovePlan(inspectClient('claude', claudeBadShape.env)).kind, 'manual');

  // Codex: owned, mixed, foreign, missing, and failed inspection.
  const codexStub = (mcpResult: string | { stdout?: string; status: number }) => stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': mcpResult,
  });

  assert.equal(mcpRemovePlan(inspectClient('codex', codexStub('[]').env)).kind, 'nothing');

  const codexOwnedPlan = mcpRemovePlan(inspectClient('codex', codexStub(JSON.stringify([
    { name: 'straddle-api', transport: { type: 'streamable_http', url: API_MCP_URL } },
    { name: 'straddle-docs', transport: { type: 'streamable_http', url: DOCS_MCP_URL } },
  ])).env));
  assert.equal(codexOwnedPlan.kind, 'commands');
  if (codexOwnedPlan.kind === 'commands') {
    assert.deepEqual(codexOwnedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['codex', 'mcp', 'remove', 'straddle-api'],
      ['codex', 'mcp', 'remove', 'straddle-docs'],
    ]);
  }

  const codexMixedPlan = mcpRemovePlan(inspectClient('codex', codexStub(JSON.stringify([
    { name: 'straddle-api', transport: { type: 'streamable_http', url: 'https://proxy.example.com/mcp' } },
    { name: 'straddle-docs', transport: { type: 'streamable_http', url: DOCS_MCP_URL } },
  ])).env));
  assert.equal(codexMixedPlan.kind, 'commands');
  if (codexMixedPlan.kind === 'commands') {
    assert.deepEqual(codexMixedPlan.commands.map((c) => [c.bin, ...c.args]), [
      ['codex', 'mcp', 'remove', 'straddle-docs'],
    ]);
    assert.match(codexMixedPlan.note, /straddle-api points to https:\/\/proxy\.example\.com\/mcp/);
    assert.match(codexMixedPlan.note, /codex mcp remove straddle-api/);
  }

  const codexForeignPlan = mcpRemovePlan(inspectClient('codex', codexStub(JSON.stringify([
    { name: 'straddle-api', transport: { type: 'stdio', command: '/usr/local/bin/my-mcp' } },
  ])).env));
  assert.equal(codexForeignPlan.kind, 'manual');
  if (codexForeignPlan.kind === 'manual') {
    assert.match(codexForeignPlan.steps.join('\n'), /codex mcp remove straddle-api/);
  }

  const codexFailPlan = mcpRemovePlan(inspectClient('codex', codexStub({ stdout: 'error', status: 1 }).env));
  assert.equal(codexFailPlan.kind, 'manual');
  if (codexFailPlan.kind === 'manual') {
    const text = codexFailPlan.steps.join('\n');
    assert.match(text, /codex mcp remove straddle-api/);
    assert.match(text, /codex mcp remove straddle-docs/);
  }

  // Cursor remains manual.
  assert.equal(mcpRemovePlan(inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env)).kind, 'manual');
});

test('MCP client metadata keeps guided ClientName unchanged and exposes vscode, copilot, and opencode', () => {
  assert.deepEqual(CLIENT_NAMES, ['claude', 'codex', 'cursor']);
  assert.deepEqual(MCP_ONLY_CLIENT_NAMES, ['vscode', 'copilot', 'opencode']);
  assert.deepEqual(MCP_CLIENT_NAMES, ['claude', 'codex', 'cursor', 'vscode', 'copilot', 'opencode']);
  assert.equal(MCP_CLIENT_LABEL.vscode, 'VS Code');
  assert.equal(MCP_CLIENT_LABEL.copilot, 'GitHub Copilot CLI');
  assert.equal(MCP_CLIENT_LABEL.opencode, 'OpenCode');
  assert.equal(isClientName('claude'), true);
  assert.equal(isClientName('vscode'), false);
  assert.equal(isMcpOnlyClientName('vscode'), true);
  assert.equal(isMcpOnlyClientName('claude'), false);
  assert.equal(isMcpClientName('opencode'), true);
  assert.equal(isMcpClientName('unknown'), false);
});

test('mcpConfigPath resolves platform defaults and environment overrides for vscode, copilot, and opencode', () => {
  assert.equal(
    mcpConfigPath('vscode', { HOME: '/home/dev', VSCODE_USER_DATA_DIR: '/custom/code-data' }, 'linux'),
    '/custom/code-data/User/mcp.json',
  );
  assert.equal(
    mcpConfigPath('vscode', { HOME: '/Users/dev' }, 'darwin'),
    '/Users/dev/Library/Application Support/Code/User/mcp.json',
  );
  assert.equal(
    mcpConfigPath('vscode', { USERPROFILE: 'C:\\Users\\dev', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' }, 'win32'),
    'C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json',
  );
  assert.equal(
    mcpConfigPath('vscode', { USERPROFILE: 'C:\\Users\\dev' }, 'win32'),
    'C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json',
  );
  assert.equal(
    mcpConfigPath('vscode', { HOME: '/home/dev', XDG_CONFIG_HOME: '/home/dev/.xdg' }, 'linux'),
    '/home/dev/.xdg/Code/User/mcp.json',
  );
  assert.equal(
    mcpConfigPath('vscode', { HOME: '/home/dev' }, 'linux'),
    '/home/dev/.config/Code/User/mcp.json',
  );

  assert.equal(
    mcpConfigPath('copilot', { HOME: '/home/dev', COPILOT_HOME: '/custom/copilot' }, 'linux'),
    '/custom/copilot/mcp-config.json',
  );
  assert.equal(
    mcpConfigPath('copilot', { HOME: '/home/dev' }, 'linux'),
    '/home/dev/.copilot/mcp-config.json',
  );

  assert.equal(
    mcpConfigPath('opencode', { HOME: '/home/dev', OPENCODE_CONFIG: '/custom/opencode.json' }, 'linux'),
    '/custom/opencode.json',
  );
  assert.equal(
    mcpConfigPath('opencode', { HOME: '/home/dev', XDG_CONFIG_HOME: '/home/dev/.xdg' }, 'linux'),
    '/home/dev/.xdg/opencode/opencode.json',
  );
  assert.equal(
    mcpConfigPath('opencode', { HOME: '/home/dev' }, 'linux'),
    '/home/dev/.config/opencode/opencode.json',
  );
});

test('inspectMcpClient detects versions, owned/mixed/foreign entries, OpenCode V1 & V2, corrupt/JSONC files, and symlinks without leaking secrets', () => {
  const secret = 'sk_sandbox_secret_must_not_leak';
  const dir = tempDir('mcp-extra-inspect');
  const binDir = join(dir, 'bin');
  const home = join(dir, 'home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(binDir, 'code'), '#!/bin/sh\nprintf "1.99.3\\n17baf841131aa23349f217ca7c570c76ee87b957\\nx64\\n"\n');
  writeFileSync(join(binDir, 'copilot'), '#!/bin/sh\necho "GitHub Copilot CLI 0.0.412"\n');
  writeFileSync(join(binDir, 'opencode'), '#!/bin/sh\necho "opencode 0.2.15"\n');
  chmodSync(join(binDir, 'code'), 0o755);
  chmodSync(join(binDir, 'copilot'), 0o755);
  chmodSync(join(binDir, 'opencode'), 0o755);

  const envWithBins: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    COPILOT_HOME: join(home, '.copilot'),
    PATH: [binDir, '/usr/bin', '/bin'].join(':'),
    STRADDLE_API_KEY: secret,
  };
  const envNoBins: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    COPILOT_HOME: join(home, '.copilot'),
    PATH: '',
    STRADDLE_API_KEY: secret,
  };

  // Absent files report missing servers cleanly and parse optional CLI version.
  const vscodeAbsent = inspectMcpClient('vscode', envWithBins, null, 'linux');
  assert.equal(vscodeAbsent.version, '1.99.3');
  assert.equal(vscodeAbsent.apiMcp, 'not registered');
  assert.equal(vscodeAbsent.docsMcp, 'not registered');
  assert.deepEqual(vscodeAbsent.mcpServers, {
    state: 'known',
    servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } },
  });
  assert.equal(JSON.stringify(vscodeAbsent).includes(secret), false);

  const copilotAbsent = inspectMcpClient('copilot', envWithBins, null, 'linux');
  assert.equal(copilotAbsent.version, '0.0.412');
  const opencodeAbsent = inspectMcpClient('opencode', envWithBins, null, 'linux');
  assert.equal(opencodeAbsent.version, '0.2.15');

  // VS Code owned servers work even without `code` on PATH.
  const vscodePath = mcpConfigPath('vscode', envNoBins, 'linux');
  mkdirSync(dirname(vscodePath), { recursive: true });
  writeFileSync(vscodePath, JSON.stringify({
    servers: {
      'straddle-api': { type: 'http', url: 'HTTPS://MCP.STRADDLE.COM:443/mcp/', headers: { Authorization: 'Bearer ${env:STRADDLE_API_KEY}' } },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  }));
  const vscodeOwned = inspectExtraMcpClient('vscode', envNoBins, 'linux');
  assert.equal(vscodeOwned.version, null);
  assert.deepEqual(vscodeOwned.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'owned', url: 'HTTPS://MCP.STRADDLE.COM:443/mcp/' },
      'straddle-docs': { state: 'owned', url: DOCS_MCP_URL },
    },
  });
  assert.equal(vscodeOwned.apiMcp, `straddle-api in ${vscodePath}`);
  assert.equal(vscodeOwned.docsMcp, `straddle-docs in ${vscodePath}`);
  assert.equal(JSON.stringify(vscodeOwned).includes(secret), false);

  // Copilot mixed owned + foreign.
  const copilotPath = mcpConfigPath('copilot', envNoBins, 'linux');
  mkdirSync(dirname(copilotPath), { recursive: true });
  writeFileSync(copilotPath, JSON.stringify({
    mcpServers: {
      'straddle-api': { type: 'http', url: 'https://proxy.example.com/mcp', headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' }, tools: ['*'] },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL, tools: ['*'] },
    },
  }));
  const copilotMixed = inspectExtraMcpClient('copilot', envNoBins, 'linux');
  assert.deepEqual(copilotMixed.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'foreign', url: 'https://proxy.example.com/mcp' },
      'straddle-docs': { state: 'owned', url: DOCS_MCP_URL },
    },
  });
  assert.equal(copilotMixed.apiMcp, `straddle-api points to https://proxy.example.com/mcp in ${copilotPath}`);
  assert.equal(copilotMixed.docsMcp, `straddle-docs in ${copilotPath}`);

  // OpenCode V2 (`mcp.servers`) and V1 (`mcp`) layouts.
  const opencodePath = mcpConfigPath('opencode', envNoBins, 'linux');
  mkdirSync(dirname(opencodePath), { recursive: true });
  writeFileSync(opencodePath, JSON.stringify({
    mcp: {
      servers: {
        'straddle-api': { type: 'remote', url: API_MCP_URL, oauth: false, headers: { Authorization: 'Bearer {env:STRADDLE_API_KEY}' } },
        'straddle-docs': { type: 'remote', url: DOCS_MCP_URL },
      },
    },
  }));
  const ocV2 = inspectExtraMcpClient('opencode', envNoBins, 'linux');
  assert.deepEqual(ocV2.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'owned', url: API_MCP_URL },
      'straddle-docs': { state: 'owned', url: DOCS_MCP_URL },
    },
  });

  writeFileSync(opencodePath, JSON.stringify({
    mcp: {
      'straddle-api': { type: 'remote', url: API_MCP_URL, oauth: false },
      'other-tool': { type: 'local', command: ['npx', 'other-mcp'] },
    },
  }));
  const ocV1 = inspectExtraMcpClient('opencode', envNoBins, 'linux');
  assert.deepEqual(ocV1.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'owned', url: API_MCP_URL },
      'straddle-docs': { state: 'missing' },
    },
  });

  // Foreign entries: spoofed hosts, wrong port/scheme/path/query/fragment/userinfo, swapped URLs, stdio & OpenCode local array command.
  for (const badEntry of [
    { type: 'remote', url: 'https://mcp.straddle.com.evil.test/mcp' },
    { type: 'remote', url: 'http://mcp.straddle.com/mcp' },
    { type: 'remote', url: 'https://mcp.straddle.com:8443/mcp' },
    { type: 'remote', url: 'https://mcp.straddle.com/mcp/extra' },
    { type: 'remote', url: 'https://mcp.straddle.com/mcp?env=custom' },
    { type: 'remote', url: 'https://mcp.straddle.com/mcp#frag' },
    { type: 'remote', url: 'https://user:pass@mcp.straddle.com/mcp' },
    { type: 'remote', url: DOCS_MCP_URL },
    { type: 'stdio', command: 'node', args: ['proxy.js'], url: API_MCP_URL },
    { type: 'local', command: ['node', 'x.js'], url: API_MCP_URL },
    { command: ['node', 'x.js'], url: API_MCP_URL },
    { type: 'local', url: API_MCP_URL },
    'not-an-object',
  ]) {
    writeFileSync(opencodePath, JSON.stringify({ mcp: { servers: { 'straddle-api': badEntry } } }));
    const inspected = inspectExtraMcpClient('opencode', envNoBins, 'linux');
    assert.equal(inspected.mcpServers.state, 'known', JSON.stringify(badEntry));
    if (inspected.mcpServers.state === 'known') {
      assert.equal(inspected.mcpServers.servers['straddle-api'].state, 'foreign', JSON.stringify(badEntry));
    }
  }

  // Corrupt JSON, JSONC comments, non-object JSON roots, bad container shapes, and ambiguous OpenCode layouts fail closed to unverified.
  for (const raw of [
    '{broken',
    '{\n  // JSONC comment\n  "mcp": { "servers": {} }\n}\n',
    '[]',
    'null',
    '"str"',
    JSON.stringify({ mcp: ['bad'] }),
    JSON.stringify({ mcp: { servers: ['bad'] } }),
    JSON.stringify({ mcp: { servers: {}, 'straddle-api': { type: 'remote', url: API_MCP_URL } } }),
  ]) {
    writeFileSync(opencodePath, raw);
    const inspected = inspectExtraMcpClient('opencode', envNoBins, 'linux');
    assert.equal(inspected.mcpServers.state, 'unverified', raw);
    assert.match(inspected.apiMcp, /^unverified \(/);
  }

  // Symlinked config file fails closed to unverified.
  const realTarget = join(dir, 'real-mcp.json');
  writeFileSync(realTarget, JSON.stringify({ servers: { 'straddle-api': { type: 'http', url: API_MCP_URL } } }));
  const linkPath = join(dir, 'link-dir', 'User', 'mcp.json');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(realTarget, linkPath);
  const linkState = inspectExtraMcpClient('vscode', { ...envNoBins, VSCODE_USER_DATA_DIR: join(dir, 'link-dir') }, 'linux');
  assert.equal(linkState.mcpServers.state, 'unverified');
  assert.match(linkState.apiMcp, /symlink/);
});
