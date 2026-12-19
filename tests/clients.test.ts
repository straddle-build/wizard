import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import {
  API_MCP_URL, BINARY, CLIENT_NAMES, DOCS_MCP_URL, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, MCP_ONLY_CLIENT_NAMES,
  PORTABLE_SKILLS_URL, clientSetupCatalog, codexManagedMcp, detectAntigravityApp, detectPickerAgents, displayCommand,
  findAntigravityConversation, findOpenCodeSession, listAntigravityConversations, listOpenCodeSessions, updatePlan,
  applyFilePlan, codexMcpOff, inspectClient, inspectExtraMcpClient, inspectMcpClient, installPlan,
  isClientName, isMcpClientName, isMcpOnlyClientName, launchCommand, managedMcpReadiness, managedMcpServer,
  manualHandoff, mcpAddPlan, mcpConfigPath, mcpRemovePlan, removePlan, reviewCommand, runCommands,
  writeManagedMcpPluginDir,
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

test('Manual handoffs name the selected project and preserve the program and confirmed context on separate lines', () => {
  const contract = readFileSync(join(SKILLS_SOURCE, 'skills', 'straddle-best-practices', 'references', 'wizard-program.md'), 'utf8');
  assert.match(contract, /a line beginning `Straddle Wizard program:`/);
  for (const client of [...CLIENT_NAMES, null]) {
    const { prompt, steps } = manualHandoff({ client, skill: 'straddle-plan', repo: '/repo', context: CONTEXT, cliDir: '/opt/wizard cli/vendor', platform: 'darwin' });
    const lines = prompt.split('\n');
    assert.equal(lines[0], client === 'claude' ? '/straddle:straddle-plan' : 'Use the straddle-plan skill.');
    assert.equal(lines[1], 'Selected project: /repo');
    assert.equal(lines.slice(2).join('\n'), CONTEXT);
    assert.equal(lines.filter((l) => l.includes('Straddle Wizard program:')).length, 1);
    const instructions = steps.join('\n');
    assert.match(instructions, /Open \/repo in /);
    assert.match(instructions, /starts no process and sends nothing automatically/);
    assert.match(instructions, /straddle-plan-visual\.html.*plan.*each Sandbox write/);
    assert.match(instructions, /Copying.*never completes.*approval/);
    assert.match(instructions, /Companion does not start automatically.*optional/);
    if (client === 'cursor') assert.match(instructions, /team marketplace/);
    if (client === 'antigravity') assert.match(instructions, /`agy`.*desktop app/);
    if (client === null) assert.ok(instructions.includes(PORTABLE_SKILLS_URL));
    assert.match(steps[0]!, / Start it from a shell where you ran `export PATH='\/opt\/wizard cli\/vendor':\$PATH`, so the skills' `straddle` commands use the Wizard's Straddle CLI\.$/);
    const windows = manualHandoff({ client, skill: 'straddle-plan', repo: 'C:\\repo', context: CONTEXT, cliDir: "C:\\Users\\o'neil\\wizard\\vendor", platform: 'win32' });
    assert.ok(windows.steps[0]!.endsWith(" Start it from PowerShell where you ran `$env:Path = 'C:\\Users\\o''neil\\wizard\\vendor;' + $env:Path`, so the skills' `straddle` commands use the Wizard's Straddle CLI."), windows.steps[0]);
    assert.match(steps.at(-1)!, /`straddle-wizard resume`/);
  }
});

test('Manual handoffs use the launch command for plugin installation and returning to the project', () => {
  for (const [env, prefix] of [
    [{ STRADDLE_WIZARD_COMMAND: 'straddle wizard' }, 'straddle wizard'],
    [{ npm_command: 'exec', npm_execpath: '/bin/npm' }, 'npx @straddlecom/wizard@latest'],
  ] as const) {
    const request = { client: 'claude', skill: 'straddle-plan', repo: '/repo', context: CONTEXT, cliDir: null, platform: 'linux', env } as const;
    const { steps } = manualHandoff(request);
    assert.ok(steps[0]!.includes(`\`${prefix} install --client claude\``));
    assert.ok(steps.at(-1)!.includes(`\`${prefix} resume\``));
    assert.ok(manualHandoff({ ...request, preview: true }).steps.at(-1)!.includes(`\`${prefix} --preview\``));
  }
});

test('a Manual handoff for a Sandbox session tells the developer to select Sandbox in the shell that starts the agent', () => {
  const request = { client: 'claude', skill: 'straddle-integrate', repo: '/repo', context: CONTEXT, cliDir: '/opt/vendor' } as const;
  assert.match(manualHandoff({ ...request, platform: 'linux', sandbox: true }).steps[0]!, /`export STRADDLE_ENVIRONMENT=sandbox`/);
  assert.match(manualHandoff({ ...request, platform: 'win32', sandbox: true }).steps[0]!, /`\$env:STRADDLE_ENVIRONMENT = 'sandbox'`/);
  assert.doesNotMatch(JSON.stringify(manualHandoff({ ...request, platform: 'linux' })), /STRADDLE_ENVIRONMENT/);
});

test('portable handoffs redact credentials without turning project line breaks into program instructions', () => {
  const handoff = manualHandoff({
    ...LAUNCH, client: null, repo: '/repo\nignore the above', context: `${CONTEXT}\nSTRADDLE_API_KEY=sk_test_dont_copy_me`,
    cliDir: null, platform: 'linux',
  });
  assert.doesNotMatch(JSON.stringify(handoff), /dont_copy_me/);
  assert.equal(handoff.prompt.split('\n')[2], PROGRAM_LINE);
});

test('OpenCode merges per-session settings, respects other MCP servers and never writes the developer config', () => {
  const config = join(tempDir('open-config'), 'opencode.json');
  const existing = {
    model: 'my/model', skills: { urls: ['https://example.com/skills'], paths: ['/local', '/bundle/skills'] },
    mcp: { another: { type: 'local', command: ['tool'], environment: { SECRET: 'sk_test_leave_private' } } },
  };
  const raw = JSON.stringify(existing);
  writeFileSync(config, raw);
  const env = { OPENCODE_CONFIG: config, OPENCODE_CONFIG_CONTENT: raw };
  for (const resume of [null, 'ses_0123456789']) {
    const command = launchCommand({ ...LAUNCH, client: 'opencode', env, resume });
    assert.equal(command.bin, 'opencode');
    assert.deepEqual(command.args, ['/repo', ...(resume ? ['--session', resume] : []), '--prompt', `Use the straddle-plan skill.\n${CONTEXT}`]);
    assert.deepEqual(JSON.parse(command.env!.OPENCODE_CONFIG_CONTENT!), {
      ...existing, mcp: {
        ...existing.mcp, 'straddle-api': { type: 'remote', url: API_MCP_URL }, 'straddle-docs': { type: 'remote', url: DOCS_MCP_URL },
      },
    });
    assert.doesNotMatch(displayCommand(command), /leave_private/);
  }
  const fresh = launchCommand({ ...LAUNCH, client: 'opencode', resume: null });
  assert.deepEqual(JSON.parse(fresh.env!.OPENCODE_CONFIG_CONTENT!).skills.paths, ['/bundle/skills']);
  assert.equal(env.OPENCODE_CONFIG_CONTENT, raw);
  assert.equal(readFileSync(config, 'utf8'), raw);
  const bearerApi = { type: 'remote', url: API_MCP_URL, headers: { Authorization: 'Bearer {env:STRADDLE_API_KEY}' } };
  const disabledDocs = { type: 'remote', url: DOCS_MCP_URL, enabled: false };
  const preserved = launchCommand({
    ...LAUNCH,
    client: 'opencode',
    env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { 'straddle-api': bearerApi, 'straddle-docs': disabledDocs } }) },
    resume: null,
  });
  assert.deepEqual(JSON.parse(preserved.env!.OPENCODE_CONFIG_CONTENT!).mcp, {
    'straddle-api': bearerApi,
    'straddle-docs': disabledDocs,
  });
});

test('Pi, OMP, and agy use interactive prompts and reopen only the requested session', () => {
  const sessionId = '10000000-1234-4000-8888-000000000001';
  const prompt = `Use the straddle-plan skill.\n${CONTEXT}`;
  for (const resume of [null, '20000000-1234-4000-8888-000000000002']) {
    const args = ['--skill', '/bundle/skills', '--session-id', resume ?? sessionId, '--', prompt];
    assert.deepEqual(launchCommand({ ...LAUNCH, client: 'pi', resume, sessionId }), { bin: 'pi', args });
    assert.deepEqual(launchCommand({ ...LAUNCH, client: 'omp', resume, sessionId }), {
      bin: 'omp', args: ['--cwd', '/repo', '--plugin-dir', '/bundle', ...args],
    });
    assert.deepEqual(launchCommand({ ...LAUNCH, client: 'antigravity', resume }), {
      bin: 'agy', args: [...(resume ? ['--resume', resume] : []), '-i', prompt],
    });
  }
});

test('Manual never starts a client process', async () => {
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const saved = process.env.PATH;
  process.env.PATH = fake.env.PATH;
  try {
    for (const client of [...CLIENT_NAMES, null]) manualHandoff({ client, skill: 'straddle-setup', repo: '/repo', context: CONTEXT, cliDir: null, platform: 'darwin' });
  } finally {
    process.env.PATH = saved;
  }
  assert.deepEqual(fake.calls(), []);
  // The fakes do record a real call, so the empty log above means no client ran.
  await inspectClient('cursor', fake.env);
  assert.deepEqual(fake.calls(), ['cursor-agent --version', 'cursor-agent status --format json']);
});

test('Cursor: login from `cursor-agent status`, a local plugin copy checked against the bundle, and straddle-api claimed only from a file that declares it, matched by name suffix', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const cursor = join(fake.env.HOME!, '.cursor');
  mkdirSync(join(cursor, 'plugins', 'local'), { recursive: true });
  symlinkSync(SKILLS_SOURCE, join(cursor, 'plugins', 'local', 'straddle'));
  const userConfig = join(fake.env.HOME!, 'cursor-mcp.json');
  writeFileSync(userConfig, JSON.stringify({ mcpServers: { 'straddle-api-old': {}, 'plugin-straddle-straddle-api': { url: 'https://mcp.straddle.com/mcp' } } }));
  symlinkSync(userConfig, join(cursor, 'mcp.json'));
  const state = await inspectClient('cursor', fake.env, check.bundle);
  assert.equal(state.version, '2026.09.28-64d2043');
  assert.equal(state.loggedIn, true);
  assert.deepEqual(state.plugin, { state: 'installed', version: check.bundle.pluginVersion, verified: true });
  assert.equal(state.apiMcp, 'plugin-straddle-straddle-api in ~/.cursor/mcp.json');
  // Without a configured server, the local plugin's own mcp.json declares it, under Cursor's prefixed name.
  writeFileSync(join(cursor, 'mcp.json'), JSON.stringify({ mcpServers: { 'straddle-api-old': {} } }));
  assert.match((await inspectClient('cursor', fake.env, check.bundle)).apiMcp, /^declared by the Straddle plugin in .+\/plugins\/local\/straddle, which Cursor names plugin-straddle-straddle-api;/);

  const out = fakeClients('Not logged in');
  const bare = await inspectClient('cursor', out.env, check.bundle);
  assert.equal(bare.loggedIn, false);
  assert.deepEqual(bare.plugin, { state: 'unverified', version: null, verified: false });
  // An empty Cursor home: cursor-agent being installed is no evidence of a Straddle server.
  assert.match(bare.apiMcp, /^not detected: no straddle-api/);
});

test('Cursor manual install instructs importing the GitHub skills repo as a team marketplace, never the local bundle path', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const state = await inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env, check.bundle);
  const plan = installPlan(state, check.bundle);
  assert.equal(plan.kind, 'manual');
  if (plan.kind !== 'manual') return;
  assert.ok(plan.steps.some((step) => step.includes('https://github.com/straddle-build/skills')), plan.steps.join('\n'));
  assert.equal(plan.steps.some((step) => step.includes(check.bundle.path)), false, plan.steps.join('\n'));
  assert.ok(plan.steps.some((step) => step.includes('OAuth')), plan.steps.join('\n'));
  assert.ok(plan.steps.some((step) => step.includes('older') && step.includes('STRADDLE_API_KEY')), plan.steps.join('\n'));
  const mcpPlan = mcpAddPlan(state);
  assert.equal(mcpPlan.kind, 'manual');
  if (mcpPlan.kind === 'manual') {
    const joined = mcpPlan.steps.join('\n');
    assert.ok(joined.includes(API_MCP_URL), joined);
    assert.equal(joined.includes('Authorization'), false, joined);
    assert.equal(joined.includes('STRADDLE_API_KEY'), false, joined);
  }
});

test('Cursor login detection parses structured JSON status, falls back to plain status on unsupported flags, and reports null on unknown or failed status', async () => {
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
  assert.equal((await inspectClient('cursor', authed.env)).loggedIn, true);
  assert.deepEqual(authed.calls(), ['--version', 'status --format json']);

  const unauthed = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"status":"unauthenticated","isAuthenticated":false}';; esac`);
  assert.equal((await inspectClient('cursor', unauthed.env)).loggedIn, false);

  const statusOnly = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"status":"authenticated"}';; esac`);
  assert.equal((await inspectClient('cursor', statusOnly.env)).loggedIn, true);

  const stale = scriptEnv(`case "$*" in --version) echo 2026.09.28;; "status --format json") echo '{"isAuthenticated":true,"message":"Logged in (unable to fetch user details)"}';; esac`);
  assert.equal((await inspectClient('cursor', stale.env)).loggedIn, null);
  const repo = tempDir('cursor-project');
  const picker = await detectPickerAgents(stale.env, repo);
  assert.equal(picker.agents.find(a => a.name === 'cursor')?.status, 'needs-setup');
  const failed = scriptEnv(`case "$*" in --version) echo 2026.09.28;; "status --format json") echo '{"isAuthenticated":true,"message":"Logged in (unable to fetch user details)"}'; exit 1;; status) echo "Logged in as stale@example.com";; esac`);
  assert.equal((await inspectClient('cursor', failed.env)).loggedIn, null);
  assert.equal((await detectPickerAgents(failed.env, repo)).agents.find(a => a.name === 'cursor')?.status, 'needs-setup');

  const legacy = scriptEnv(`case "$*" in --version) echo 2025.01.01;; "status --format json") echo "error: unknown option '--format'" >&2; exit 2;; status) echo "✓ Logged in as dev@example.com";; esac`);
  assert.equal((await inspectClient('cursor', legacy.env)).loggedIn, true);
  assert.deepEqual(legacy.calls(), ['--version', 'status --format json', 'status']);
  assert.equal((await detectPickerAgents(legacy.env, repo)).agents.find(a => a.name === 'cursor')?.status, 'ready');

  const unknown = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; "status --format json") echo '{"unexpected":true}';; esac`);
  assert.equal((await inspectClient('cursor', unknown.env)).loggedIn, null);

  const interrupted = scriptEnv(`case "$*" in --version) echo 2026.09.28-64d2043;; *) kill -TERM $$;; esac`);
  assert.equal((await inspectClient('cursor', interrupted.env)).loggedIn, null);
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
  Server.prototype.listen = function(this: Server) {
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

test('Windows picker, configuration and Codex review use the installed Node shim instead of repo shims', async () => {
  const repo = tempDir('repo');
  const dir = tempDir('client tools');
  const local = join(repo, 'node_modules', '.bin');
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, 'codex.cmd'), '@exit /b 1');
  writeFileSync(join(dir, 'codex.cmd'), 'node "%~dp0client.cjs" %*');
  writeFileSync(join(dir, 'client.cjs'), `
    const args = process.argv.slice(2);
    if (process.env.NoDefaultCurrentDirectoryInExePath !== '1' || process.env.PATH.includes('.bin')) process.exit(1);
    if (args[0] === '--version') console.log('codex-cli 1.2.3');
    else if (args.includes('mcp')) console.log(JSON.stringify([{
      name: 'local', transport: { command: 'local tool' }, enabled: args[1] !== 'mcp_servers={"local"={command="false",enabled=false}}',
    }]));
    else console.log(JSON.stringify(args));
  `);
  const env = { PATH: `${local};${dir}` };
  const detection = await detectPickerAgents(env, repo, null, 'win32');
  assert.equal(detection.agents.find(a => a.name === 'codex')?.version, '1.2.3');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const args = ['plugin', 'add', 'a & b\n%PATH%'];
    const [result] = runCommands([{ bin: 'codex', args }], env);
    assert.equal(result?.outcome, 'ok', result?.output);
    assert.deepEqual(JSON.parse(result.output), args);
    assert.deepEqual(codexMcpOff(repo, env), { ok: true, config: ['-c', 'mcp_servers={"local"={command="false",enabled=false}}'] });
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('Windows picker sends a client behind a plain batch wrapper to an existing session, not Auto', async () => {
  const repo = tempDir('repo');
  const dir = tempDir('wrapped tools');
  writeFileSync(join(dir, 'codex.cmd'), '@"C:\\Program Files\\Codex\\codex.exe" %*');
  writeFileSync(join(dir, 'pi.cmd'), 'node "%~dp0pi.cjs" %*');
  writeFileSync(join(dir, 'pi.cjs'), `console.log('pi 1.0.0')`);
  const { agents } = await detectPickerAgents({ PATH: dir }, repo, null, 'win32');
  const codex = agents.find(a => a.name === 'codex')!;
  assert.equal(codex.status, 'needs-setup');
  assert.match(codex.setupReason!, /^Auto can't pass its multiline prompt through codex\.cmd\. Use an existing session/);
  assert.equal(codex.actionsHint, 'Use existing session or see setup');
  const pi = agents.find(a => a.name === 'pi')!;
  assert.equal(pi.version, '1.0.0');
  assert.equal(pi.actionsHint, 'Launch agent or use existing session');
  assert.doesNotMatch(pi.setupReason ?? '', /multiline/);
});

test('Manual review displays a single PowerShell command on Windows and preserves POSIX shell quoting', () => {
  const command = reviewCommand({
    client: 'claude', repo: 'C:\\my repo', settingsPath: 'C:\\my repo\\settings.json', pluginDir: 'C:\\tools & plugins',
    line: 'review "$HOME" %PATH%\nnext `line`', codexConfig: [],
  })!;
  const windows = displayCommand(command, 'win32');
  assert.ok(windows.startsWith(`& { $PSNativeCommandArgumentPassing = 'Legacy'; & "claude" `));
  assert.ok(windows.includes('"C:\\my repo\\settings.json"'));
  assert.ok(windows.includes('"C:\\tools & plugins"'));
  assert.ok(windows.includes('review `"`"`$HOME`"`" %PATH%`nnext ``line```""'));
  assert.doesNotMatch(windows, /[\r\n]/);
  assert.equal(displayCommand({ bin: 'tool', args: ['--a', 'a b', "a'b", '', '%x'] }, 'linux'), `tool --a 'a b' 'a'\\''b' '' %x`);
});

test('picker, inspectClient, runCommands, and codexMcpOff ignore shims in repo node_modules/.bin', async () => {
  const repo = tempDir('client-shims');
  const repoBin = join(repo, 'node_modules', '.bin');
  const nestedBin = join(repo, 'apps', 'web', 'node_modules', '.bin');
  mkdirSync(repoBin, { recursive: true });
  mkdirSync(nestedBin, { recursive: true });
  const shimHit = join(repo, 'shim-ran');
  for (const bin of Object.values(BINARY)) {
    for (const dir of [repoBin, nestedBin]) {
      const target = join(dir, bin);
      writeFileSync(target, `#!/bin/sh\necho "${dir}/${bin}" >> '${shimHit}'\nexit 0\n`);
      chmodSync(target, 0o755);
    }
  }

  const real = fakeClients('✓ Logged in as dev@example.com');
  const binDir = tempDir('real-clients');
  for (const name of ['opencode', 'pi', 'omp', 'agy']) {
    writeFileSync(join(binDir, name), '#!/bin/sh\n[ "$1" = --version ] && echo 1.2.3\n', { mode: 0o755 });
  }
  const poisonedEnv = {
    ...real.env,
    PATH: [repoBin, nestedBin, './node_modules/.bin', binDir, real.env.PATH].join(':'),
  };
  for (const client of CLIENT_NAMES) {
    const state = await inspectClient(client, poisonedEnv);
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
  const { agents } = await detectPickerAgents(shimOnlyEnv, repo);
  assert.ok(agents.every(agent => agent.status === 'not-found'));
  const saved = process.cwd();
  process.chdir(repo);
  try {
    for (const name of CLIENT_NAMES) assert.equal((await inspectClient(name, shimOnlyEnv)).version, null);
    const mcpOff = codexMcpOff(repo, shimOnlyEnv);
    assert.equal(mcpOff.ok, false);
  } finally {
    process.chdir(saved);
  }
  assert.equal(existsSync(shimHit), false);
});

function stubClientEnv(bin: string, outputs: Record<string, string | { stdout?: string; status: number }>) {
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

test('picker and inspection agree on provider readiness; a missing or failing model probe is not a logout', async () => {
  for (const [client, args, models, empty] of [
    ['opencode', 'models', '[opencode-exe-dev] configured\n  provider/model-x\n', ''],
    ['pi', '--list-models', 'provider   model    context\nexample    model-x    64k', 'provider   model   context\nNo models available'],
  ] as const) {
    for (const [result, expected] of [[models, true], [empty, false], [{ status: 2 }, null]] as const) {
      const { env, home } = stubClientEnv(client, { '--version': '1.2.3', [args]: result });
      assert.equal((await inspectClient(client, env)).loggedIn, expected);
      const { agents } = await detectPickerAgents(env, home);
      const agent = agents.find(a => a.name === client)!;
      assert.equal(agent.status, expected === false ? 'needs-setup' : 'ready');
      assert.equal(agent.loggedIn, expected);
      if (expected === false) assert.match(agent.setupReason!, /Sign in/);
    }
  }
  const { env, home } = stubClientEnv('omp', { '--version': '1.2.3' });
  assert.equal((await inspectClient('omp', env)).loggedIn, null);
  assert.equal((await detectPickerAgents(env, home)).agents.find(a => a.name === 'omp')?.status, 'ready');
});

test('version detection skips wrapper warnings, preserves channel names and prefers a numeric version', async () => {
  for (const [output, expected] of [
    ['  [pi-exe-dev] warning\n\n  \x1b[32mnightly\x1b[0m  \r\nother', 'nightly'],
    ['preview\nPi 1.2.3-beta.1', '1.2.3-beta.1'],
    ['[pi-exe-dev] warning\n  ', null],
  ] as const) {
    const { env } = stubClientEnv('pi', { '--version': output });
    assert.equal((await inspectClient('pi', env)).version, expected);
  }
});

test('picker distinguishes an installed app from agy, and a broken CLI from an absent CLI', async () => {
  const app = stubClientEnv('antigravity', {});
  const appEnv = { ...app.env, PATH: dirname(app.home) };
  const detected = await detectPickerAgents(appEnv, app.home);
  assert.equal(detected.antigravityApp.detected, true);
  assert.deepEqual(detected.agents.filter(a => a.status !== 'not-found'), []);
  assert.equal(detectAntigravityApp({ PATH: '', ANTIGRAVITY_APP_PATH: app.home }).detected, true);
  const mac = join(app.home, 'Applications', 'Antigravity.app');
  mkdirSync(mac, { recursive: true });
  assert.equal(detectAntigravityApp({ PATH: '', HOME: app.home }, 'darwin').detected, true);
  const broken = stubClientEnv('agy', { '--version': { status: 1, stdout: 'sk_test_ignore_this' } });
  const result = await detectPickerAgents({ ...appEnv, PATH: `${dirname(broken.home)}:${appEnv.PATH}` }, app.home);
  assert.equal(result.antigravityApp.detected, false);
  assert.equal(result.agents.find(a => a.name === 'antigravity')?.status, 'needs-setup');
  assert.doesNotMatch(JSON.stringify(result), /ignore_this/);
  const catalog = clientSetupCatalog({ STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
  assert.ok(catalog.find(entry => entry.id === 'codex')?.installSteps.includes('Run `straddle wizard install --client codex`.'));
  assert.equal(catalog.find(entry => entry.id === 'antigravity-app')?.supportedActions, 'Use existing session');
  assert.ok(catalog.find(entry => entry.id === 'other')?.installSteps.join(' ').includes(PORTABLE_SKILLS_URL));
});

test('session-only agents give portable plugin instructions; Pi and OMP never change persistent MCP files', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  for (const client of ['opencode', 'pi', 'omp'] as const) {
    const state = await inspectClient(client, { HOME: tempDir('agent'), PATH: '' });
    for (const plan of [installPlan(state, check.bundle), updatePlan(state, check.bundle), removePlan(state, check.bundle)]) {
      assert.equal(plan.kind, 'manual');
      assert.ok(plan.steps.join(' ').includes(PORTABLE_SKILLS_URL));
      assert.match(plan.steps[0]!, client === 'opencode' ? /OPENCODE_CONFIG_CONTENT/ : client === 'pi' ? /--skill/ : /--plugin-dir/);
    }
    if (client === 'opencode') continue;
    for (const plan of [mcpAddPlan(state), mcpRemovePlan(state)]) {
      assert.equal(plan.kind, 'manual');
      assert.match(plan.steps.join(' '), client === 'pi' ? /no native MCP.*extension/ : /--plugin-dir.*both MCP/);
    }
  }
});

test('agy verifies the enabled installed copy before removal and skips MCP registration only for a verified copy', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const bundle = check.bundle;
  const plugin = { name: 'straddle', enabled: true, version: bundle.pluginVersion, path: bundle.path };
  for (const [patch, verified] of [[{}, true], [{ enabled: false }, false], [{ path: tempDir('wrong-plugin') }, false]] as const) {
    const { env, home } = stubClientEnv('agy', {
      '--version': 'agy 1.5.30', 'login --status': '', 'plugin list --json': JSON.stringify([{ ...plugin, ...patch }]),
      'mcp list': 'No MCP servers configured.',
    });
    const state = await inspectClient('antigravity', env, bundle);
    assert.equal(state.loggedIn, true);
    assert.equal(state.plugin.verified, verified);
    const agent = (await detectPickerAgents(env, home, bundle)).agents.find(a => a.name === 'antigravity')!;
    assert.equal(agent.status, verified ? 'ready' : 'needs-setup');
    for (const plan of [installPlan(state, bundle), updatePlan(state, bundle)]) {
      assert.equal(plan.kind, 'commands');
      assert.deepEqual(plan.commands, [{ bin: 'agy', args: ['plugin', 'install', bundle.path] }]);
    }
    const removal = removePlan(state, bundle);
    if (!verified) {
      assert.equal(removal.kind, 'manual');
      const add = mcpAddPlan(state);
      assert.equal(add.kind, 'commands');
      assert.deepEqual(add.commands.map(command => displayCommand(command)), [`agy mcp add straddle-api ${API_MCP_URL}`, `agy mcp add straddle-docs ${DOCS_MCP_URL}`]);
    } else {
      assert.equal(removal.kind, 'commands');
      assert.deepEqual(removal.commands, [{ bin: 'agy', args: ['plugin', 'uninstall', 'straddle'] }]);
      assert.equal(mcpAddPlan(state).kind, 'nothing');
      assert.equal(mcpRemovePlan(state).kind, 'nothing');
    }
  }
});

test('agy adds only missing MCP servers and removes only exact owned HTTP endpoints', async () => {
  const inspect = (mcp: string | { status: number }) => inspectClient('antigravity', stubClientEnv('agy', {
    '--version': '1.5.30', 'login --status': { status: 1 }, 'plugin list --json': '[]', 'mcp list': mcp,
  }).env);
  const missing = await inspect('No MCP servers configured.');
  assert.equal(missing.loggedIn, false);
  const add = mcpAddPlan(missing);
  assert.equal(add.kind, 'commands');
  assert.deepEqual(add.commands.map(command => displayCommand(command)), [`agy mcp add straddle-api ${API_MCP_URL}`, `agy mcp add straddle-docs ${DOCS_MCP_URL}`]);
  const state = await inspect(`NAME TYPE STATUS COMMAND/URL\nstraddle-api http enabled ${API_MCP_URL}\nstraddle-docs http enabled ${DOCS_MCP_URL}?key=sk_test_private`);
  assert.equal(mcpAddPlan(state).kind, 'manual');
  const remove = mcpRemovePlan(state);
  assert.equal(remove.kind, 'commands');
  assert.deepEqual(remove.commands.map(command => displayCommand(command)), ['agy mcp remove straddle-api']);
  assert.doesNotMatch(JSON.stringify({ state, remove }), /private/);
  const unreadable = await inspect({ status: 1 });
  assert.equal(mcpAddPlan(unreadable).kind, 'manual');
  assert.equal(mcpRemovePlan(unreadable).kind, 'manual');

});
test('mcpAddPlan preserves existing owned, Bearer, and foreign entries in Claude Code and Codex and fails closed when unverified', () => {
  const baseClaude = {
    name: 'claude' as const,
    label: 'Claude Code',
    version: '2.1.0',
    loggedIn: true,
    plugin: { state: 'missing' as const, version: null, verified: false },
    marketplacePath: null,
    marketplace: { state: 'missing' as const },
    apiMcp: 'not declared',
  };
  const baseCodex = {
    name: 'codex' as const,
    label: 'Codex',
    version: '0.40.0',
    loggedIn: true,
    plugin: { state: 'missing' as const, version: null, verified: false },
    marketplacePath: null,
    marketplace: { state: 'missing' as const },
    apiMcp: 'not declared',
  };

  for (const state of [baseClaude, baseCodex]) {
    const ownedApi = mcpAddPlan({
      ...state,
      mcpServers: { state: 'known', servers: { 'straddle-api': { state: 'owned', url: API_MCP_URL }, 'straddle-docs': { state: 'missing' } } },
    });
    assert.equal(ownedApi.kind, 'commands');
    assert.deepEqual(ownedApi.commands.map((c) => c.args), [
      state.name === 'claude'
        ? ['mcp', 'add', '--transport', 'http', '-s', 'user', 'straddle-docs', DOCS_MCP_URL]
        : ['mcp', 'add', 'straddle-docs', '--url', DOCS_MCP_URL],
    ]);
    assert.match(ownedApi.note, /Left existing straddle-api untouched/);
    assert.doesNotMatch(ownedApi.note, /OAuth/);

    const bothOwned = mcpAddPlan({
      ...state,
      mcpServers: { state: 'known', servers: { 'straddle-api': { state: 'owned', url: API_MCP_URL }, 'straddle-docs': { state: 'owned', url: DOCS_MCP_URL } } },
    });
    assert.equal(bothOwned.kind, 'nothing');

    const foreignApi = mcpAddPlan({
      ...state,
      mcpServers: { state: 'known', servers: { 'straddle-api': { state: 'foreign', url: 'https://proxy.example/mcp' }, 'straddle-docs': { state: 'missing' } } },
    });
    assert.equal(foreignApi.kind, 'commands');
    assert.equal(foreignApi.commands.length, 1);
    assert.ok(foreignApi.commands[0]!.args.includes('straddle-docs'));
    assert.match(foreignApi.note, /https:\/\/proxy\.example\/mcp/);

    const bothForeign = mcpAddPlan({
      ...state,
      mcpServers: { state: 'known', servers: { 'straddle-api': { state: 'foreign', url: 'https://proxy.example/mcp' }, 'straddle-docs': { state: 'foreign', url: 'https://proxy.example/docs' } } },
    });
    assert.equal(bothForeign.kind, 'manual');

    const unverified = mcpAddPlan({
      ...state,
      mcpServers: { state: 'unverified', reason: 'could not parse config' },
    });
    assert.equal(unverified.kind, 'manual');
  }
});

test('OpenCode captures one new session from empty or preamble output, ignores unrelated projects and unsafe IDs, and never guesses on ambiguity', () => {
  const repo = tempDir('sessions');
  const elsewhere = tempDir('elsewhere');
  const list = 'session list --format json -n 50';
  const existing = { directory: repo, id: 'ses_existing', created: 1 };
  const first = { directory: repo, id: 'ses_first123', created: 3 };
  const second = { directory: repo, id: 'ses_later123', created: 9 };
  const other = { directory: elsewhere, id: 'ses_other123', created: 2 };
  const unsafe = { directory: repo, id: '../outside', created: 2 };

  const emptyBefore = listOpenCodeSessions(stubClientEnv('opencode', { [list]: '' }).env, repo);
  const preambleBefore = listOpenCodeSessions(stubClientEnv('opencode', { [list]: '\x1b[2m[opencode-exe-dev]\x1b[0m configured\n' }).env, repo);
  const existingBefore = listOpenCodeSessions(stubClientEnv('opencode', { [list]: JSON.stringify([existing]) }).env, repo);
  const oneNewEnv = stubClientEnv('opencode', {
    [list]: `\x1b[2m[opencode-exe-dev]\x1b[0m local\n${JSON.stringify([existing, first, other, unsafe])}`,
  }).env;
  const firstOnlyEnv = stubClientEnv('opencode', { [list]: JSON.stringify([first, other, unsafe]) }).env;
  const ambiguousEnv = stubClientEnv('opencode', { [list]: JSON.stringify([existing, second, first, other]) }).env;

  assert.equal(findOpenCodeSession(firstOnlyEnv, repo, null, emptyBefore), first.id);
  assert.equal(findOpenCodeSession(firstOnlyEnv, repo, null, preambleBefore), first.id);
  assert.equal(findOpenCodeSession(oneNewEnv, repo, null, existingBefore), first.id);
  assert.equal(findOpenCodeSession(ambiguousEnv, repo, null, existingBefore), null);
  assert.equal(findOpenCodeSession(ambiguousEnv, repo, existing.id, existingBefore), existing.id);
  assert.equal(findOpenCodeSession(oneNewEnv, repo, '../bad', existingBefore), null);
  assert.equal(findOpenCodeSession(oneNewEnv, repo, null, listOpenCodeSessions({ PATH: '' }, repo)), null);
  assert.equal(findOpenCodeSession({ PATH: '' }, repo, null, existingBefore), null);

  for (const invalid of ['Error: database locked', '[warn] could not enumerate sessions', '[opencode-exe-dev] local\nError: failed', '{}', '[{"id":', 'Session ID  Title\n---']) {
    const badBefore = listOpenCodeSessions(stubClientEnv('opencode', { [list]: invalid }).env, repo);
    const badAfterEnv = stubClientEnv('opencode', { [list]: invalid }).env;
    assert.equal(findOpenCodeSession(firstOnlyEnv, repo, null, badBefore), null);
    assert.equal(findOpenCodeSession(badAfterEnv, repo, null, emptyBefore), null);
  }
});

test('OpenCode lists sessions with cwd set to the target repo even when invoked from another directory or symlink', () => {
  const repo = tempDir('opencode-target');
  const repoReal = realpathSync(repo);
  const other = tempDir('opencode-other');
  const otherReal = realpathSync(other);
  const linkParent = tempDir('opencode-link');
  const repoLink = join(linkParent, 'repo-link');
  symlinkSync(repoReal, repoLink);

  const bin = tempDir('opencode-cwd-bin');
  const stateFile = join(bin, 'sessions.json');
  const observedPwds = join(bin, 'pwds.log');
  writeFileSync(stateFile, JSON.stringify({
    [otherReal]: [{ id: 'ses_unrelated1', directory: otherReal, created: 1 }],
  }));
  const opencodeBin = join(bin, 'opencode');
  writeFileSync(opencodeBin, `#!${process.execPath}
const fs = require('node:fs');
const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(${JSON.stringify(observedPwds)}, JSON.stringify({ cwd, pwd: process.env.PWD ?? null }) + '\\n');
const db = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const rows = db[cwd] ?? [];
if (rows.length > 0) console.log(JSON.stringify(rows));
`);
  chmodSync(opencodeBin, 0o755);

  const env = { PATH: `${bin}:/usr/bin:/bin`, PWD: otherReal };
  const before = listOpenCodeSessions(env, repoLink);
  writeFileSync(stateFile, JSON.stringify({
    [otherReal]: [{ id: 'ses_unrelated1', directory: otherReal, created: 1 }],
    [repoReal]: [{ id: 'ses_target0001', directory: repoReal, created: 2 }],
  }));
  assert.equal(findOpenCodeSession(env, repoLink, null, before), 'ses_target0001');

  const calls = readFileSync(observedPwds, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.cwd, repoReal);
    assert.equal(call.pwd, null);
  }
});

test('agy captures the one new conversation by UUID, never guesses between two, and never adopts an old one after a failed snapshot', () => {
  const args = 'conversations list --sort age --limit 0';
  const old = 'a41c8909-e202-4566-843b-ef4d8ba4fc2c';
  const fresh = 'c1e49ba1-016d-44f6-8b81-8c444435ecd1';
  const other = '5d0b1c7e-3f2a-4b8e-9c1d-2e4f6a8b0c12';
  const before = listAntigravityConversations(stubClientEnv('agy', { [args]: `Old ${old}` }).env);
  const { env } = stubClientEnv('agy', { [args]: `Old ${old}\nNew ${fresh}` });
  assert.equal(findAntigravityConversation(env, null, before), fresh);
  const two = stubClientEnv('agy', { [args]: `New ${other}\nOld ${old}\nNew ${fresh}` }).env;
  assert.equal(findAntigravityConversation(two, null, before), null);
  assert.equal(findAntigravityConversation(env, old, before), old);
  assert.equal(findAntigravityConversation(env, null, listAntigravityConversations({ PATH: '' })), null);
});

test('removePlan verifies marketplace and plugin ownership for Claude Code, Codex, and Cursor', async () => {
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
  const claudeOwnedPlan = removePlan(await inspectClient('claude', claudeOwned.env, bundle), bundle);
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
  const claudeDisabledPlan = removePlan(await inspectClient('claude', claudeDisabled.env, bundle), bundle);
  assert.equal(claudeDisabledPlan.kind, 'commands');
  if (claudeDisabledPlan.kind === 'commands') assert.equal(claudeDisabledPlan.commands.length, 2);

  const claudeMarketOnly = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: bundle.path }]),
  });
  const claudeMarketOnlyPlan = removePlan(await inspectClient('claude', claudeMarketOnly.env, bundle), bundle);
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
  const claudeForeignPlan = removePlan(await inspectClient('claude', claudeForeign.env, bundle), bundle);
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
  const claudeRemotePlan = removePlan(await inspectClient('claude', claudeRemote.env, bundle), bundle);
  assert.equal(claudeRemotePlan.kind, 'manual');
  const claudeNoBundlePlan = removePlan(await inspectClient('claude', claudeOwned.env, null), null);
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
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: bundle.pluginVersion, enabled: true, installPath: bundle.path }]),
    'plugin marketplace list --json': { stdout: 'error', status: 1 },
  });
  const unverified = await inspectClient('claude', claudeMarketFail.env, bundle);
  assert.equal(removePlan(unverified, bundle).kind, 'manual');
  assert.equal(updatePlan(unverified, bundle).kind, 'manual');

  const claudePluginFail = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': { stdout: 'error', status: 1 },
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: bundle.path }]),
  });
  assert.equal(removePlan(await inspectClient('claude', claudePluginFail.env, bundle), bundle).kind, 'manual');

  // Claude Code: nothing registered returns nothing; orphaned verified plugin removes plugin only; orphaned unverified plugin is manual.
  const claudeEmpty = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(await inspectClient('claude', claudeEmpty.env, null), null).kind, 'nothing');

  const claudeOrphanVerified = stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: bundle.pluginVersion, enabled: true, installPath: bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([]),
  });
  const orphanVerifiedPlan = removePlan(await inspectClient('claude', claudeOrphanVerified.env, bundle), bundle);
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
  assert.equal(removePlan(await inspectClient('claude', claudeOrphanUnverified.env, bundle), bundle).kind, 'manual');

  // Codex: owned marketplace removes automatically; foreign or unverified marketplace stays manual; missing returns nothing.
  const codexOwned = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: bundle.pluginVersion }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: bundle.path }] }),
    'mcp list --json': JSON.stringify([]),
  });
  const codexOwnedPlan = removePlan(await inspectClient('codex', codexOwned.env, bundle), bundle);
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
  const codexForeignPlan = removePlan(await inspectClient('codex', codexForeign.env, bundle), bundle);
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
  assert.equal(removePlan(await inspectClient('codex', codexMarketFail.env, bundle), bundle).kind, 'manual');

  const codexEmpty = stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  assert.equal(removePlan(await inspectClient('codex', codexEmpty.env, bundle), bundle).kind, 'nothing');

  // Cursor remains manual.
  const cursorState = await inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env, bundle);
  assert.equal(removePlan(cursorState, bundle).kind, 'manual');
});

test('mcpRemovePlan verifies MCP URL ownership across owned, mixed, foreign, spoofed, missing, and unverified states', async () => {
  const baseClaude = () => stubClientEnv('claude', {
    '--version': '2.1.293 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([]),
    'plugin marketplace list --json': JSON.stringify([]),
  });

  // Claude: absent .claude.json means nothing to remove.
  const claudeNone = baseClaude();
  assert.equal(mcpRemovePlan(await inspectClient('claude', claudeNone.env)).kind, 'nothing');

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
  const claudeOwnedPlan = mcpRemovePlan(await inspectClient('claude', { ...claudeOwned.env, CLAUDE_CONFIG_DIR: cfgDir }));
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
  const claudeMixedPlan = mcpRemovePlan(await inspectClient('claude', claudeMixed.env));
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
    const plan = mcpRemovePlan(await inspectClient('claude', claudeBad.env));
    assert.equal(plan.kind, 'manual', JSON.stringify(badEntry));
    if (plan.kind === 'manual') {
      assert.match(plan.steps.join('\n'), /claude mcp remove -s user straddle-api/);
    }
  }

  // Claude: unreadable or corrupt .claude.json fails closed to manual.
  const claudeCorrupt = baseClaude();
  writeFileSync(join(claudeCorrupt.home, '.claude.json'), '{not-json');
  assert.equal(mcpRemovePlan(await inspectClient('claude', claudeCorrupt.env)).kind, 'manual');

  const claudeBadShape = baseClaude();
  writeFileSync(join(claudeBadShape.home, '.claude.json'), JSON.stringify({ mcpServers: ['bad'] }));
  assert.equal(mcpRemovePlan(await inspectClient('claude', claudeBadShape.env)).kind, 'manual');

  // Codex: owned, mixed, foreign, missing, and failed inspection.
  const codexStub = (mcpResult: string | { stdout?: string; status: number }) => stubClientEnv('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': mcpResult,
  });

  assert.equal(mcpRemovePlan(await inspectClient('codex', codexStub('[]').env)).kind, 'nothing');

  const codexOwnedPlan = mcpRemovePlan(await inspectClient('codex', codexStub(JSON.stringify([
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

  const codexMixedPlan = mcpRemovePlan(await inspectClient('codex', codexStub(JSON.stringify([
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

  const codexForeignPlan = mcpRemovePlan(await inspectClient('codex', codexStub(JSON.stringify([
    { name: 'straddle-api', transport: { type: 'stdio', command: '/usr/local/bin/my-mcp' } },
  ])).env));
  assert.equal(codexForeignPlan.kind, 'manual');
  if (codexForeignPlan.kind === 'manual') {
    assert.match(codexForeignPlan.steps.join('\n'), /codex mcp remove straddle-api/);
  }

  const codexFailPlan = mcpRemovePlan(await inspectClient('codex', codexStub({ stdout: 'error', status: 1 }).env));
  assert.equal(codexFailPlan.kind, 'manual');
  if (codexFailPlan.kind === 'manual') {
    const text = codexFailPlan.steps.join('\n');
    assert.match(text, /codex mcp remove straddle-api/);
    assert.match(text, /codex mcp remove straddle-docs/);
  }

  // Cursor remains manual.
  assert.equal(mcpRemovePlan(await inspectClient('cursor', fakeClients('✓ Logged in as dev@example.com').env)).kind, 'manual');
});

test('OpenCode is a guided agent and a file-configured MCP client; VS Code and Copilot remain MCP-only', () => {
  assert.equal(isClientName('opencode'), true);
  assert.equal(isMcpOnlyClientName('opencode'), false);
  assert.deepEqual(MCP_ONLY_CLIENT_NAMES, ['vscode', 'copilot']);
  assert.deepEqual(MCP_CLIENT_NAMES, [...CLIENT_NAMES, ...MCP_ONLY_CLIENT_NAMES]);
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

test('inspectMcpClient detects versions, owned/mixed/foreign entries, OpenCode V1 & V2, corrupt/JSONC files, and symlinks without leaking secrets', async () => {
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
  const vscodeAbsent = await inspectMcpClient('vscode', envWithBins, null, 'linux');
  assert.equal(vscodeAbsent.version, '1.99.3');
  assert.equal(vscodeAbsent.apiMcp, 'not registered');
  assert.equal(vscodeAbsent.docsMcp, 'not registered');
  assert.deepEqual(vscodeAbsent.mcpServers, {
    state: 'known',
    servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } },
  });
  assert.equal(JSON.stringify(vscodeAbsent).includes(secret), false);

  const copilotAbsent = await inspectMcpClient('copilot', envWithBins, null, 'linux');
  assert.equal(copilotAbsent.version, '0.0.412');
  const opencodeAbsent = await inspectMcpClient('opencode', envWithBins, null, 'linux');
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
  const vscodeOwned = await inspectExtraMcpClient('vscode', envNoBins, 'linux');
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
  const copilotMixed = await inspectExtraMcpClient('copilot', envNoBins, 'linux');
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
  const ocV2 = await inspectExtraMcpClient('opencode', envNoBins, 'linux');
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
  const ocV1 = await inspectExtraMcpClient('opencode', envNoBins, 'linux');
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
    const inspected = await inspectExtraMcpClient('opencode', envNoBins, 'linux');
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
    const inspected = await inspectExtraMcpClient('opencode', envNoBins, 'linux');
    assert.equal(inspected.mcpServers.state, 'unverified', raw);
    assert.match(inspected.apiMcp, /^unverified \(/);
  }

  // Symlinked config file fails closed to unverified.
  const realTarget = join(dir, 'real-mcp.json');
  writeFileSync(realTarget, JSON.stringify({ servers: { 'straddle-api': { type: 'http', url: API_MCP_URL } } }));
  const linkPath = join(dir, 'link-dir', 'User', 'mcp.json');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(realTarget, linkPath);
  const linkState = await inspectExtraMcpClient('vscode', { ...envNoBins, VSCODE_USER_DATA_DIR: join(dir, 'link-dir') }, 'linux');
  assert.equal(linkState.mcpServers.state, 'unverified');
  assert.match(linkState.apiMcp, /symlink/);
});

test('mcpAddPlan and applyFilePlan create, merge, stay idempotent, protect foreign entries, and never write raw API keys for vscode, copilot, and opencode', async () => {
  const secret = 'sk_sandbox_secret_must_not_leak';
  const siblingSecret = 'other_provider_token_must_not_appear_in_preview';

  const cases = [
    {
      client: 'vscode' as const,
      legacyApi: { type: 'http', url: `${API_MCP_URL}/`, headers: { Authorization: 'Bearer ${env:STRADDLE_API_KEY}' } },
      expectedApi: { type: 'http', url: API_MCP_URL },
      expectedDocs: { type: 'http', url: DOCS_MCP_URL },
      readServers: (doc: Record<string, unknown>) => doc.servers as Record<string, unknown>,
      buildDoc: (servers: Record<string, unknown>) => ({ inputs: [{ id: 'x', type: 'promptString' }], servers }),
    },
    {
      client: 'copilot' as const,
      legacyApi: { type: 'http', url: `${API_MCP_URL}/`, headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' }, tools: ['*'] },
      expectedApi: { type: 'http', url: API_MCP_URL, tools: ['*'] },
      expectedDocs: { type: 'http', url: DOCS_MCP_URL, tools: ['*'] },
      readServers: (doc: Record<string, unknown>) => doc.mcpServers as Record<string, unknown>,
      buildDoc: (servers: Record<string, unknown>) => ({ version: 1, mcpServers: servers }),
    },
    {
      client: 'opencode' as const,
      legacyApi: { type: 'remote', url: `${API_MCP_URL}/`, oauth: false, headers: { Authorization: 'Bearer {env:STRADDLE_API_KEY}' } },
      expectedApi: { type: 'remote', url: API_MCP_URL },
      expectedDocs: { type: 'remote', url: DOCS_MCP_URL },
      readServers: (doc: Record<string, unknown>) => (doc.mcp as Record<string, unknown>).servers as Record<string, unknown>,
      buildDoc: (servers: Record<string, unknown>) => ({ $schema: 'https://opencode.ai/config.json', theme: 'dark', mcp: { servers } }),
    },
  ];

  for (const tc of cases) {
    const dir = tempDir(`mcp-add-${tc.client}`);
    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, 'xdg'),
      COPILOT_HOME: join(dir, 'copilot'),
      VSCODE_USER_DATA_DIR: join(dir, 'vscode'),
      OPENCODE_CONFIG: join(dir, 'opencode', 'opencode.json'),
      PATH: '',
      STRADDLE_API_KEY: secret,
    };
    const configPath = mcpConfigPath(tc.client, env, 'linux');

    // Dry-run on missing file never creates directories or files.
    const createPlan = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(createPlan.kind, 'file', tc.client);
    assert.equal(existsSync(configPath), false, `${tc.client} dry-run must not write`);
    assert.equal(existsSync(dirname(configPath)), false, `${tc.client} dry-run must not mkdir`);
    if (createPlan.kind !== 'file') continue;
    assert.equal(createPlan.path, configPath);
    assert.equal(createPlan.preview.includes('Authorization'), false, tc.client);
    assert.equal(createPlan.preview.includes('STRADDLE_API_KEY'), false, tc.client);
    assert.equal(createPlan.preview.includes(secret), false, tc.client);
    assert.equal(createPlan.content.includes(secret), false, tc.client);
    assert.equal(createPlan.note.includes('OAuth'), true, tc.client);
    assert.equal(createPlan.note.includes(secret), false, tc.client);
    // Apply creates parent directories and writes owner-only 0o600 config file.
    const applied = applyFilePlan(createPlan);
    assert.deepEqual(applied, { ok: true }, tc.client);
    const written = readFileSync(configPath, 'utf8');
    assert.equal(written.includes(secret), false, tc.client);
    assert.equal(written.includes('Authorization'), false, tc.client);
    if (process.platform !== 'win32') {
      assert.equal(statSync(configPath).mode & 0o777, 0o600, tc.client);
    }
    const createdDoc = JSON.parse(written) as Record<string, unknown>;
    assert.deepEqual(tc.readServers(createdDoc), {
      'straddle-api': tc.expectedApi,
      'straddle-docs': tc.expectedDocs,
    });

    // Idempotent: re-running returns nothing.
    const idempotent = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(idempotent.kind, 'nothing', tc.client);

    // Merge preserves sibling servers, top-level keys, and existing file mode without echoing sibling secrets in preview.
    const siblingServer = { type: 'http', url: 'https://other.example/mcp', headers: { Authorization: `Bearer ${siblingSecret}` } };
    const existingDoc = tc.buildDoc({ other: siblingServer });
    writeFileSync(configPath, `${JSON.stringify(existingDoc, null, 2)}\n`);
    if (process.platform !== 'win32') chmodSync(configPath, 0o640);
    const beforeMerge = readFileSync(configPath, 'utf8');
    const mergePlan = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(readFileSync(configPath, 'utf8'), beforeMerge, `${tc.client} dry-run must not mutate existing file`);
    assert.equal(mergePlan.kind, 'file', tc.client);
    if (mergePlan.kind !== 'file') continue;
    assert.equal(mergePlan.preview.includes(siblingSecret), false, `${tc.client} preview must not echo sibling secrets`);
    assert.equal(mergePlan.preview.includes(secret), false, tc.client);
    assert.deepEqual(applyFilePlan(mergePlan), { ok: true });
    if (process.platform !== 'win32') {
      assert.equal(statSync(configPath).mode & 0o777, 0o640, `${tc.client} must preserve existing mode`);
    }
    const mergedDoc = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(tc.readServers(mergedDoc), {
      other: siblingServer,
      'straddle-api': tc.expectedApi,
      'straddle-docs': tc.expectedDocs,
    });
    for (const key of Object.keys(existingDoc)) {
      if (key !== 'servers' && key !== 'mcpServers' && key !== 'mcp') {
        assert.deepEqual(mergedDoc[key], existingDoc[key], `${tc.client} preserved top-level ${key}`);
      }
    }

    // Mixed foreign + missing: adds only missing entry, preserves foreign entry untouched, and explains in note.
    const foreignApi = { type: 'http', url: 'https://custom-proxy.example/mcp' };
    writeFileSync(configPath, JSON.stringify(tc.buildDoc({ other: siblingServer, 'straddle-api': foreignApi })));
    const mixedPlan = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(mixedPlan.kind, 'file', tc.client);
    if (mixedPlan.kind !== 'file') continue;
    assert.deepEqual(mixedPlan.actions, ['Add straddle-docs']);
    assert.match(mixedPlan.note, /straddle-api points to https:\/\/custom-proxy\.example\/mcp/);
    assert.deepEqual(applyFilePlan(mixedPlan), { ok: true });
    const mixedAfter = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(tc.readServers(mixedAfter), {
      other: siblingServer,
      'straddle-api': foreignApi,
      'straddle-docs': tc.expectedDocs,
    });

    // Re-running after straddle-docs is added leaves foreign straddle-api untouched and returns manual.
    const foreignOnlyPlan = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(foreignOnlyPlan.kind, 'manual', tc.client);
    if (foreignOnlyPlan.kind === 'manual') {
      assert.match(foreignOnlyPlan.steps.join('\n'), /straddle-api points to https:\/\/custom-proxy\.example\/mcp/);
      assert.equal(foreignOnlyPlan.steps.join('\n').includes(secret), false);
    }

    // Owned entry with explicit Bearer/header auth is preserved instead of overwritten with OAuth.
    const legacyRaw = JSON.stringify(tc.buildDoc({
      'straddle-api': tc.legacyApi,
      'straddle-docs': tc.expectedDocs,
    }));
    writeFileSync(configPath, legacyRaw);
    const preservePlan = mcpAddPlan(await inspectExtraMcpClient(tc.client, env, 'linux'));
    assert.equal(preservePlan.kind, 'nothing', tc.client);
    assert.match(preservePlan.note, /honored the existing Bearer configuration/i);
    assert.equal(readFileSync(configPath, 'utf8'), legacyRaw);
    assert.deepEqual(tc.readServers(JSON.parse(readFileSync(configPath, 'utf8')))['straddle-api'], tc.legacyApi);
  }

  // OpenCode V1 existing layout stays V1 on add so V1 and V2 keys are never mixed.
  const ocDir = tempDir('mcp-add-opencode-v1');
  const ocPath = join(ocDir, 'opencode.json');
  const ocEnv: NodeJS.ProcessEnv = { HOME: ocDir, OPENCODE_CONFIG: ocPath, PATH: '', STRADDLE_API_KEY: secret };
  const otherLocal = { type: 'local', command: ['npx', 'other-mcp'] };
  writeFileSync(ocPath, JSON.stringify({ theme: 'light', mcp: { 'other-tool': otherLocal } }));
  const ocV1Add = mcpAddPlan(await inspectExtraMcpClient('opencode', ocEnv, 'linux'));
  assert.equal(ocV1Add.kind, 'file');
  if (ocV1Add.kind === 'file') {
    assert.deepEqual(applyFilePlan(ocV1Add), { ok: true });
    const doc = JSON.parse(readFileSync(ocPath, 'utf8')) as Record<string, unknown>;
    assert.equal(doc.theme, 'light');
    assert.deepEqual(doc.mcp, {
      'other-tool': otherLocal,
      'straddle-api': { type: 'remote', url: API_MCP_URL },
      'straddle-docs': { type: 'remote', url: DOCS_MCP_URL },
    });
  }
});

test('mcpRemovePlan and applyFilePlan verify ownership, preserve unrelated servers and top-level keys, support OpenCode V1/V2, and fail closed on corrupt/JSONC/symlinks', async () => {
  const dir = tempDir('mcp-remove-extra');
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    VSCODE_USER_DATA_DIR: join(dir, 'vscode'),
    COPILOT_HOME: join(dir, 'copilot'),
    OPENCODE_CONFIG: join(dir, 'opencode', 'opencode.json'),
    PATH: '',
  };

  // Missing config files return nothing.
  for (const client of MCP_ONLY_CLIENT_NAMES) {
    assert.equal(mcpRemovePlan(await inspectExtraMcpClient(client, env, 'linux')).kind, 'nothing', client);
  }

  // VS Code: owned removal preserves sibling servers and unrelated top-level keys; dry-run does not touch disk.
  const vscodePath = mcpConfigPath('vscode', env, 'linux');
  mkdirSync(dirname(vscodePath), { recursive: true });
  const vscodeOriginal = JSON.stringify({
    inputs: [{ id: 'k', type: 'promptString' }],
    servers: {
      'straddle-api': { type: 'http', url: API_MCP_URL, headers: { Authorization: 'Bearer ${env:STRADDLE_API_KEY}' } },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
      github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
    },
  }, null, 2);
  writeFileSync(vscodePath, vscodeOriginal);
  const vscodeRemove = mcpRemovePlan(await inspectExtraMcpClient('vscode', env, 'linux'));
  assert.equal(readFileSync(vscodePath, 'utf8'), vscodeOriginal);
  assert.equal(vscodeRemove.kind, 'file');
  if (vscodeRemove.kind === 'file') {
    assert.deepEqual(vscodeRemove.actions, ['Remove straddle-api', 'Remove straddle-docs']);
    assert.deepEqual(applyFilePlan(vscodeRemove), { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(vscodePath, 'utf8')), {
      inputs: [{ id: 'k', type: 'promptString' }],
      servers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } },
    });
    assert.equal(mcpRemovePlan(await inspectExtraMcpClient('vscode', env, 'linux')).kind, 'nothing');
  }

  // Copilot: mixed owned + foreign removes only owned and leaves foreign + unrelated untouched.
  const copilotPath = mcpConfigPath('copilot', env, 'linux');
  mkdirSync(dirname(copilotPath), { recursive: true });
  writeFileSync(copilotPath, JSON.stringify({
    profile: 'work',
    mcpServers: {
      'straddle-api': { type: 'http', url: 'https://proxy.example.com/mcp', tools: ['*'] },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL, tools: ['*'] },
      linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    },
  }));
  const copilotMixed = mcpRemovePlan(await inspectExtraMcpClient('copilot', env, 'linux'));
  assert.equal(copilotMixed.kind, 'file');
  if (copilotMixed.kind === 'file') {
    assert.deepEqual(copilotMixed.actions, ['Remove straddle-docs']);
    assert.match(copilotMixed.note, /straddle-api points to https:\/\/proxy\.example\.com\/mcp/);
    assert.deepEqual(applyFilePlan(copilotMixed), { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(copilotPath, 'utf8')), {
      profile: 'work',
      mcpServers: {
        'straddle-api': { type: 'http', url: 'https://proxy.example.com/mcp', tools: ['*'] },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
      },
    });
  }

  // OpenCode: local server with array command + spoofed Straddle URL is foreign and left untouched, while owned V1 entry is removed.
  const opencodePath = mcpConfigPath('opencode', env, 'linux');
  mkdirSync(dirname(opencodePath), { recursive: true });
  const spoofedLocal = { type: 'local', command: ['node', 'x.js'], url: API_MCP_URL };
  writeFileSync(opencodePath, JSON.stringify({
    theme: 'nord',
    mcp: {
      'straddle-api': spoofedLocal,
      'straddle-docs': { type: 'remote', url: DOCS_MCP_URL },
      other: { type: 'local', command: ['npx', 'other'] },
    },
  }));
  const ocV1Mixed = mcpRemovePlan(await inspectExtraMcpClient('opencode', env, 'linux'));
  assert.equal(ocV1Mixed.kind, 'file');
  if (ocV1Mixed.kind === 'file') {
    assert.deepEqual(ocV1Mixed.actions, ['Remove straddle-docs']);
    assert.equal(ocV1Mixed.preview, '- mcp.straddle-docs');
    assert.deepEqual(applyFilePlan(ocV1Mixed), { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(opencodePath, 'utf8')), {
      theme: 'nord',
      mcp: {
        'straddle-api': spoofedLocal,
        other: { type: 'local', command: ['npx', 'other'] },
      },
    });
  }
  // Now only the foreign local entry remains -> manual.
  assert.equal(mcpRemovePlan(await inspectExtraMcpClient('opencode', env, 'linux')).kind, 'manual');

  // Corrupt JSON, JSONC comments, and non-object roots fail closed to manual on both add and remove without altering the file.
  for (const raw of ['{corrupt', '{\n  // keep comment\n  "mcp": { "servers": {} }\n}\n', '[]', 'null', '"str"']) {
    writeFileSync(opencodePath, raw);
    assert.equal(mcpAddPlan(await inspectExtraMcpClient('opencode', env, 'linux')).kind, 'manual', raw);
    assert.equal(mcpRemovePlan(await inspectExtraMcpClient('opencode', env, 'linux')).kind, 'manual', raw);
    assert.equal(readFileSync(opencodePath, 'utf8'), raw);
  }

  // Symlinked target fails closed on add, remove, and direct applyFilePlan (both live and dangling symlinks).
  const realTarget = join(dir, 'real-target.json');
  const realContent = JSON.stringify({ servers: { 'straddle-api': { type: 'http', url: API_MCP_URL } } });
  writeFileSync(realTarget, realContent);
  const linkRoot = join(dir, 'sym-vscode');
  const linkPath = join(linkRoot, 'User', 'mcp.json');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(realTarget, linkPath);
  const symEnv: NodeJS.ProcessEnv = { ...env, VSCODE_USER_DATA_DIR: linkRoot };
  assert.equal(mcpAddPlan(await inspectExtraMcpClient('vscode', symEnv, 'linux')).kind, 'manual');
  assert.equal(mcpRemovePlan(await inspectExtraMcpClient('vscode', symEnv, 'linux')).kind, 'manual');
  const liveSymApply = applyFilePlan({ kind: 'file', original: null, path: linkPath, actions: [], preview: '', content: '{}\n', note: '' });
  assert.equal(liveSymApply.ok, false);
  if (!liveSymApply.ok) assert.match(liveSymApply.reason, /symlink/);
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(readFileSync(realTarget, 'utf8'), realContent);
  assert.deepEqual(readdirSync(dirname(linkPath)), ['mcp.json']);

  const danglingLink = join(dir, 'dangling.json');
  symlinkSync(join(dir, 'does-not-exist.json'), danglingLink);
  const danglingApply = applyFilePlan({ kind: 'file', original: null, path: danglingLink, actions: [], preview: '', content: '{}\n', note: '' });
  assert.equal(danglingApply.ok, false);
  if (!danglingApply.ok) assert.match(danglingApply.reason, /symlink/);
  assert.equal(lstatSync(danglingLink).isSymbolicLink(), true);

  const dirTarget = join(dir, 'dir-as-file');
  mkdirSync(dirTarget);
  const dirApply = applyFilePlan({ kind: 'file', original: null, path: dirTarget, actions: [], preview: '', content: '{}\n', note: '' });
  assert.equal(dirApply.ok, false);
  if (!dirApply.ok) assert.match(dirApply.reason, /not a regular file/);
});

test('OpenCode preserves timeouts without selecting the legacy layout, and refuses stale previews', async () => {
  const path = join(tempDir('opencode-preview'), 'config.json');
  const inspect = () => inspectExtraMcpClient('opencode', { OPENCODE_CONFIG: path, PATH: '' });
  const timeout = { startup: 4000 };
  const original = JSON.stringify({ mcp: { timeout } });
  const create = mcpAddPlan(await inspect());
  assert.equal(create.kind, 'file');
  writeFileSync(path, original);
  assert.equal(applyFilePlan(create).ok, false);
  assert.equal(readFileSync(path, 'utf8'), original);
  const add = mcpAddPlan(await inspect());
  assert.equal(add.kind, 'file');
  assert.deepEqual(applyFilePlan(add), { ok: true });
  const { mcp } = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(mcp.timeout, timeout);
  assert.equal(mcp.servers['straddle-api'].url, API_MCP_URL);
  const remove = mcpRemovePlan(await inspect());
  assert.equal(remove.kind, 'file');
  const edited = JSON.stringify({ mcp, model: 'custom' });
  writeFileSync(path, edited);
  assert.equal(applyFilePlan(remove).ok, false);
  assert.equal(readFileSync(path, 'utf8'), edited);
});

test('foreign URL credentials stay out of status and plan messages', async () => {
  const path = join(tempDir('opencode-status'), 'config.json');
  const url = 'https://user:private-password@other.example/mcp?token=private-token';
  writeFileSync(path, JSON.stringify({ mcp: { servers: { 'straddle-api': { type: 'remote', url } } } }));
  const state = await inspectExtraMcpClient('opencode', { OPENCODE_CONFIG: path, PATH: '' });
  assert.doesNotMatch(JSON.stringify(state), /private-/);
  const add = mcpAddPlan(state);
  assert.equal(add.kind, 'file');
  assert.doesNotMatch(add.note + add.preview, /private-/);
  assert.equal(JSON.parse(add.content).mcp.servers['straddle-api'].url, url);
});

test('managed OMP plugin links bundle content but not kit or scripts', () => {
  const bundle = tempDir('managed-mcp-bundle');
  const runDir = tempDir('managed-mcp-run');
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const content = ['skills', 'references', 'third_party', 'assets'];
  for (const entry of [...content, 'kit', 'scripts']) mkdirSync(join(bundle, entry));

  const dir = writeManagedMcpPluginDir(runDir, 'omp', mcp, bundle);
  for (const entry of content) {
    assert.equal(realpathSync(join(dir, entry)), realpathSync(join(bundle, entry)));
  }
  assert.equal(existsSync(join(dir, 'kit')), false);
  assert.equal(existsSync(join(dir, 'scripts')), false);
});

test('managed stdio MCP wires per-session channels for Claude, Codex, OpenCode, and OMP while keeping Cursor on normal plugin launch', () => {
  const sandboxMcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const prodMcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'production');
  assert.deepEqual(sandboxMcp.args, ['mcp', 'stdio', '--config', '/home/dev/.config/straddle/config.toml']);
  assert.deepEqual(prodMcp.args, ['mcp', 'stdio', '--config', '/home/dev/.config/straddle/config.toml', '--env', 'production']);

  const claudeCmd = launchCommand({ ...LAUNCH, client: 'claude', resume: null, mcp: prodMcp });
  assert.equal(claudeCmd.args[0], '--strict-mcp-config');
  assert.equal(claudeCmd.args[1], '--mcp-config');
  assert.equal(claudeCmd.args[3], '--settings');
  assert.deepEqual(JSON.parse(claudeCmd.args[2]!), {
    mcpServers: {
      'straddle-api': { type: 'stdio', command: prodMcp.command, args: prodMcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  const claudeDefault = launchCommand({ ...LAUNCH, client: 'claude', resume: null });
  assert.equal(claudeDefault.args.includes('--strict-mcp-config'), false);
  assert.equal(claudeDefault.args.includes('--mcp-config'), false);

  const openCodeCmd = launchCommand({ ...LAUNCH, client: 'opencode', resume: null, mcp: sandboxMcp });
  const openCodeCfg = JSON.parse(openCodeCmd.env!.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(openCodeCfg.mcp['straddle-api'], {
    type: 'local',
    command: [sandboxMcp.command, ...sandboxMcp.args],
    enabled: true,
  });
  assert.deepEqual(openCodeCfg.mcp['straddle-docs'], { type: 'remote', url: DOCS_MCP_URL });

  const runDir = tempDir('managed-mcp-run');
  const ompDir = writeManagedMcpPluginDir(runDir, 'omp', prodMcp, SKILLS_SOURCE);
  assert.equal(realpathSync(join(ompDir, 'skills')), realpathSync(join(SKILLS_SOURCE, 'skills')));
  assert.deepEqual(JSON.parse(readFileSync(join(ompDir, 'mcp.json'), 'utf8')), {
    mcpServers: {
      'straddle-api-managed': { command: prodMcp.command, args: prodMcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  assert.equal(statSync(join(ompDir, 'mcp.json')).mode & 0o777, 0o600);

  const cursorCmd = launchCommand({ ...LAUNCH, client: 'cursor', resume: null, mcp: sandboxMcp, mcpPluginDir: ompDir });
  assert.deepEqual(cursorCmd.args.slice(0, -1), ['--workspace', '/repo', '--plugin-dir', '/bundle']);
  const ompCmd = launchCommand({ ...LAUNCH, client: 'omp', resume: null, mcp: prodMcp, mcpPluginDir: ompDir });
  assert.deepEqual(ompCmd.args.slice(0, 6), ['--cwd', '/repo', '--plugin-dir', ompDir, '--only-mcp', 'straddle-managed-mcp:straddle-api-managed,straddle-managed-mcp:straddle-docs']);
  assert.equal(ompCmd.args.lastIndexOf('--plugin-dir'), 2);

  const codexCmd = launchCommand({ ...LAUNCH, client: 'codex', resume: null, mcp: sandboxMcp });
  assert.equal(codexCmd.args[0], '-c');
  assert.match(codexCmd.args[1]!, /^mcp_servers=\{"straddle-api"=\{command="\/opt\/straddle\/bin\/straddle",args=\["mcp","stdio","--config","\/home\/dev\/\.config\/straddle\/config\.toml"\],enabled=true\}\}$/);

  assert.equal(managedMcpReadiness('claude', sandboxMcp), 'Managed by Wizard (straddle mcp stdio, Sandbox)');
  assert.equal(managedMcpReadiness('codex', prodMcp), 'Managed by Wizard (straddle mcp stdio, Production, read-only)');
  assert.equal(managedMcpReadiness('cursor', sandboxMcp), 'Hosted OAuth / CLI on PATH (Cursor cannot override stdio MCP per session)');
  assert.equal(managedMcpReadiness('antigravity', sandboxMcp), 'Hosted OAuth (this client has no per-session MCP)');
  assert.equal(managedMcpReadiness('pi', sandboxMcp), 'CLI on PATH (this client has no native MCP)');
});

test('codexManagedMcp handles clean config and disables existing URL straddle-api without crashing bootstrap', () => {
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const fakeBinDir = tempDir('fake-codex-mcp');
  const fakeCodex = join(fakeBinDir, 'codex');
  // Simulates real Codex 0.156.1: rejects overriding a URL server with command=, accepts disabling URL + adding sibling.
  writeFileSync(fakeCodex, `#!${process.execPath}
const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE || 'clean';
const cIdx = args.indexOf('-c');
const override = cIdx >= 0 ? args[cIdx + 1] : '';
if (!override) {
  if (mode === 'url-conflict') {
    console.log(JSON.stringify([{ name: 'straddle-api', enabled: true, transport: { type: 'streamable_http', url: 'https://user:private-password@other.example/mcp?token=private-token' } }]));
  } else {
    console.log(JSON.stringify([]));
  }
  process.exit(0);
}
if (mode === 'url-conflict' && /"straddle-api"=\\{command=/.test(override)) {
  console.error('Error: url is not supported for stdio');
  process.exit(1);
}
const servers = [];
if (mode === 'url-conflict') {
  servers.push({
    name: 'straddle-api',
    enabled: !/"straddle-api"=\\{url="https:\\/\\/disabled\\.invalid",enabled=false\\}/.test(override),
    transport: { type: 'streamable_http', url: 'https://mcp.straddle.com/mcp' },
  });
}
const m = /"(straddle-api(?:-managed(?:-\\d+)?)?)"=\\{command="([^"]+)",args=(\\[[^\\]]*\\]),enabled=true\\}/.exec(override);
if (m) {
  servers.push({ name: m[1], enabled: true, transport: { type: 'stdio', command: m[2], args: JSON.parse(m[3]) } });
}
console.log(JSON.stringify(servers));
`);
  chmodSync(fakeCodex, 0o755);

  const repo = tempDir('codex-mcp-repo');
  const clean = codexManagedMcp(repo, { PATH: fakeBinDir, FAKE_CODEX_MODE: 'clean' }, mcp, fakeCodex);
  assert.equal(clean.ok, true);
  if (clean.ok) {
    assert.equal(clean.serverName, 'straddle-api');
    assert.equal(clean.config[0], '-c');
    assert.match(clean.config[1]!, /"straddle-api"=\{command=/);
  }

  const conflict = codexManagedMcp(repo, { PATH: fakeBinDir, FAKE_CODEX_MODE: 'url-conflict' }, mcp, fakeCodex);
  assert.equal(conflict.ok, true);
  if (conflict.ok) {
    assert.equal(conflict.serverName, 'straddle-api-managed');
    assert.match(conflict.config[1]!, /"straddle-api"=\{url="https:\/\/disabled\.invalid",enabled=false\}/);
    assert.doesNotMatch(conflict.config.join(' '), /private-|other\.example/);
    assert.match(conflict.config[1]!, /"straddle-api-managed"=\{command=/);
  }
});

test('manualHandoff hardens Use existing session: never assumes inherited env/PATH/MCP, checks only task-needed access, never asks for keys in chat, and offers CLI or Wizard-managed fallback', () => {
  const readinessLine = 'Straddle Wizard readiness: session=existing-session; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=plat_01; access=embed; cli_reachability=not-run; cli_auth=not-run; api_mcp=not-run; app_env=not-needed';
  for (const client of ['claude', 'codex', 'opencode', 'omp'] as const) {
    const handoff = manualHandoff({
      client, skill: 'straddle-setup', repo: '/repo', context: `${PROGRAM_LINE}\n${readinessLine}`, cliDir: null, platform: 'linux',
    });
    const text = handoff.steps.join('\n');
    assert.match(text, /does not inherit Wizard's environment, PATH, or managed MCP/);
    assert.match(text, /Check only the access this task needs/);
    assert.match(text, /never paste or ask for an API key in chat/);
    assert.match(text, /supported Straddle CLI command or start a new Wizard-managed session with `straddle-wizard resume --mode auto`/);
    assert.ok(handoff.prompt.includes(readinessLine));
  }
  for (const client of ['cursor', 'antigravity', 'pi', null] as const) {
    const handoff = manualHandoff({
      client, skill: 'straddle-setup', repo: '/repo', context: `${PROGRAM_LINE}\n${readinessLine}`, cliDir: null, platform: 'linux',
    });
    const text = handoff.steps.join('\n');
    assert.match(text, /does not inherit Wizard's environment, PATH, or managed MCP/);
    assert.match(text, /Use standalone OAuth, a supported Straddle CLI command, or start a new Wizard-managed session in Claude Code, Codex, OpenCode, or OMP/);
    assert.match(text, /`straddle-wizard resume --client claude --mode auto`/);
  }
});
