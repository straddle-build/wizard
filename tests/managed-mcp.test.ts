import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import {
  API_MCP_URL,
  DOCS_MCP_URL,
  OMP_MANAGED_API_MCP_NAME,
  agentCommand,
  codexManagedMcp,
  launchCommand,
  managedMcpReadiness,
  managedMcpServer,
  supportsClientManagedMcp,
  writeManagedMcpPluginDir,
} from '../src/clients.ts';
import { launchSession, prepareClientMcp, usesManagedMcp, type JourneyOptions } from '../src/journey.ts';
import { cliSupportsManagedMcp } from '../src/readiness.ts';
import type { SessionRun } from '../src/receipt.ts';
import { Prompter } from '../src/ui.ts';
import { ROOT, SKILLS_SOURCE, tempDir, writeFiles } from './helpers.ts';

const SECRET = 'sk_test_never_leak_managed_mcp_secret';
const OMP_SERVERS = 'straddle-managed-mcp:straddle-api-managed,straddle-managed-mcp:straddle-docs';
const BASE_LAUNCH = {
  skill: 'straddle-setup',
  repo: '/repo',
  context: 'Straddle Wizard program: straddle-setup. Start at straddle-setup.',
  settingsPath: '/run/session-1.settings.json',
  pluginDir: '/bundle',
  resume: null,
} as const;

function capturePrompter() {
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => { text += String(chunk); });
  return { io: new Prompter(new PassThrough(), output, false), output: () => text };
}

function binaryAvailable(bin: string): boolean {
  const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false;
  assert.equal(version.status, 0, `${bin} --version failed: ${version.error?.message ?? version.stderr}`);
  return true;
}

test('Claude Code managed launch enforces --strict-mcp-config with straddle-api stdio and straddle-docs http, while non-managed omits strict flags', () => {
  const sandboxMcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const prodMcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'production');
  const env = { STRADDLE_API_KEY: SECRET };

  for (const mcp of [sandboxMcp, prodMcp]) {
    const cmd = launchCommand({ ...BASE_LAUNCH, client: 'claude', env, mcp });
    assert.equal(cmd.bin, 'claude');
    assert.equal(cmd.args.includes('--strict-mcp-config'), true);
    const strictIndex = cmd.args.indexOf('--strict-mcp-config');
    const configIndex = cmd.args.indexOf('--mcp-config');
    assert.equal(configIndex, strictIndex + 1);
    assert.deepEqual(JSON.parse(cmd.args[configIndex + 1]!), {
      mcpServers: {
        'straddle-api': { type: 'stdio', command: mcp.command, args: mcp.args },
        'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
      },
    });
    const pluginIndex = cmd.args.indexOf('--plugin-dir');
    assert.ok(pluginIndex >= 0);
    assert.equal(cmd.args[pluginIndex + 1], '/bundle');
    assert.equal(JSON.stringify(cmd).includes(SECRET), false);
  }

  const standalone = launchCommand({ ...BASE_LAUNCH, client: 'claude', env });
  assert.equal(standalone.args.includes('--strict-mcp-config'), false);
  assert.equal(standalone.args.includes('--mcp-config'), false);
  assert.equal(standalone.args.includes('--plugin-dir'), true);
});

test('OMP managed launch isolates via omp-mcp plugin dir, straddle-api-managed, straddle-docs type http, and --only-mcp', () => {
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const runDir = tempDir('omp-managed-run');
  const ompDir = writeManagedMcpPluginDir(runDir, 'omp', mcp, SKILLS_SOURCE);

  assert.equal(ompDir, join(runDir, 'omp-mcp'));
  assert.equal(realpathSync(join(ompDir, 'skills')), realpathSync(join(SKILLS_SOURCE, 'skills')));
  assert.equal(existsSync(join(ompDir, 'kit')), false);
  assert.equal(existsSync(join(ompDir, 'scripts')), false);

  const mcpJson = JSON.parse(readFileSync(join(ompDir, 'mcp.json'), 'utf8'));
  assert.deepEqual(mcpJson, {
    mcpServers: {
      [OMP_MANAGED_API_MCP_NAME]: { command: mcp.command, args: mcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  assert.equal('straddle-api' in mcpJson.mcpServers, false);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(ompDir, 'mcp.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(ompDir, '.claude-plugin', 'plugin.json')).mode & 0o777, 0o600);
  }

  const managed = launchCommand({
    ...BASE_LAUNCH,
    client: 'omp',
    env: { STRADDLE_API_KEY: SECRET },
    mcp,
    mcpPluginDir: ompDir,
    sessionId: '10000000-1234-4000-8888-000000000001',
  });
  assert.equal(managed.bin, 'omp');
  const pluginIndex = managed.args.indexOf('--plugin-dir');
  assert.ok(pluginIndex >= 0);
  assert.equal(managed.args[pluginIndex + 1], ompDir);
  const onlyMcpIndex = managed.args.indexOf('--only-mcp');
  assert.ok(onlyMcpIndex >= 0);
  assert.equal(managed.args[onlyMcpIndex + 1], OMP_SERVERS);
  assert.equal(JSON.stringify(managed).includes(SECRET), false);

  const standalone = launchCommand({
    ...BASE_LAUNCH,
    client: 'omp',
    sessionId: '10000000-1234-4000-8888-000000000001',
  });
  assert.equal(standalone.args.includes('--only-mcp'), false);
  assert.equal(standalone.args[standalone.args.indexOf('--plugin-dir') + 1], '/bundle');
});

test('Cursor never advertises or prepares managed MCP and always launches with the normal bundle plugin dir', () => {
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const { io } = capturePrompter();
  let mcpRootCalled = false;

  assert.equal(supportsClientManagedMcp('cursor'), false);
  assert.equal(supportsClientManagedMcp('antigravity'), false);
  assert.equal(supportsClientManagedMcp('pi'), false);
  for (const supported of ['claude', 'codex', 'opencode', 'omp'] as const) {
    assert.equal(supportsClientManagedMcp(supported), true);
  }

  const readiness = managedMcpReadiness('cursor', mcp);
  assert.equal(readiness, 'Hosted OAuth / CLI on PATH (Cursor cannot override stdio MCP per session)');
  assert.doesNotMatch(readiness, /Managed by Wizard/);

  const prepared = prepareClientMcp('cursor', '/repo', {}, SKILLS_SOURCE, mcp, io, () => {
    mcpRootCalled = true;
    return tempDir('should-not-exist');
  });
  assert.deepEqual(prepared, {});
  assert.equal(mcpRootCalled, false);
  assert.equal(usesManagedMcp('cursor', prepared), false);
  assert.equal(usesManagedMcp('cursor', { mcp, mcpPluginDir: '/tmp/fake-cursor-mcp' }), false);

  const cmd = launchCommand({
    ...BASE_LAUNCH,
    client: 'cursor',
    mcp,
    mcpPluginDir: '/tmp/fake-cursor-mcp',
  });
  assert.equal(cmd.bin, 'cursor-agent');
  assert.equal(cmd.args[cmd.args.indexOf('--plugin-dir') + 1], '/bundle');
});

test('OpenCode replaces straddle-api in memory via OPENCODE_CONFIG_CONTENT without mutating disk config or leaking secrets', () => {
  const dir = tempDir('opencode-managed');
  const configPath = join(dir, 'opencode.json');
  const diskConfig = {
    model: 'anthropic/claude-sonnet',
    mcp: {
      'straddle-api': { type: 'remote', url: API_MCP_URL },
      sibling: { type: 'remote', url: 'https://sibling.example/mcp' },
    },
  };
  const rawDisk = `${JSON.stringify(diskConfig, null, 2)}\n`;
  writeFileSync(configPath, rawDisk);

  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const cmd = agentCommand({
    client: 'opencode',
    repo: '/repo',
    pluginDir: '/bundle',
    resume: null,
    env: {
      OPENCODE_CONFIG: configPath,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(diskConfig),
      STRADDLE_API_KEY: SECRET,
    },
    mcp,
  }, 'Use the straddle-setup skill.');

  const parsed = JSON.parse(cmd.env!.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(parsed.mcp['straddle-api'], {
    type: 'local',
    command: [mcp.command, ...mcp.args],
    enabled: true,
  });
  assert.deepEqual(parsed.mcp['straddle-docs'], { type: 'remote', url: DOCS_MCP_URL });
  assert.deepEqual(parsed.mcp.sibling, diskConfig.mcp.sibling);
  assert.equal(readFileSync(configPath, 'utf8'), rawDisk);
  assert.equal(JSON.stringify(cmd).includes(SECRET), false);
});

test('Codex codexManagedMcp and prepareClientMcp fail closed when verification fails', () => {
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const repo = tempDir('codex-fail-repo');

  const missing = codexManagedMcp(repo, { PATH: '' }, mcp);
  assert.equal(missing.ok, false);

  const scenarios: ReadonlyArray<{ name: string; script: string; pattern: RegExp }> = [
    {
      name: 'initial list exits non-zero',
      script: 'process.exit(1);',
      pattern: /couldn't list its MCP servers/,
    },
    {
      name: 'verification list exits non-zero',
      script: `
        const args = process.argv.slice(2);
        if (!args.includes('-c')) { console.log('[]'); process.exit(0); }
        process.exit(1);
      `,
      pattern: /couldn't verify its managed MCP server override/,
    },
    {
      name: 'conflicting hosted straddle-api remains enabled',
      script: `
        const args = process.argv.slice(2);
        const hosted = { name: 'straddle-api', enabled: true, transport: { type: 'streamable_http', url: 'https://mcp.straddle.com/mcp' } };
        if (!args.includes('-c')) { console.log(JSON.stringify([hosted])); process.exit(0); }
        console.log(JSON.stringify([
          hosted,
          { name: 'straddle-api-managed', enabled: true, transport: { type: 'stdio', command: ${JSON.stringify(mcp.command)}, args: ${JSON.stringify(mcp.args)} } },
        ]));
      `,
      pattern: /kept the conflicting hosted straddle-api/,
    },
    {
      name: 'registered stdio args do not match expected server',
      script: `
        const args = process.argv.slice(2);
        if (!args.includes('-c')) { console.log('[]'); process.exit(0); }
        console.log(JSON.stringify([
          { name: 'straddle-api', enabled: true, transport: { type: 'stdio', command: ${JSON.stringify(mcp.command)}, args: ['mcp', 'stdio', '--wrong'] } },
        ]));
      `,
      pattern: /did not register the Wizard-managed straddle-api stdio server cleanly/,
    },
  ];

  for (const scenario of scenarios) {
    const binDir = tempDir('fake-codex-fail');
    const fakeCodex = join(binDir, 'codex');
    writeFileSync(fakeCodex, `#!${process.execPath}\n${scenario.script}\n`);
    chmodSync(fakeCodex, 0o755);

    const direct = codexManagedMcp(repo, { PATH: binDir }, mcp, fakeCodex);
    assert.equal(direct.ok, false, scenario.name);
    if (!direct.ok) assert.match(direct.reason, scenario.pattern, scenario.name);

    const { io, output } = capturePrompter();
    const prepared = prepareClientMcp('codex', repo, { PATH: binDir }, SKILLS_SOURCE, mcp, io, () => tempDir('unused'));
    assert.deepEqual(prepared, {}, scenario.name);
    assert.equal(usesManagedMcp('codex', prepared), false, scenario.name);
    assert.match(output(), /Continuing with your own Codex MCP configuration/, scenario.name);
  }
});

test('live smoke: real opencode mcp list applies agentCommand OPENCODE_CONFIG_CONTENT override without modifying disk config', { skip: !binaryAvailable('opencode') && 'opencode is not installed' }, () => {
  const home = tempDir('live-opencode-home');
  const xdg = join(home, 'xdg');
  const ocConfigDir = join(xdg, 'opencode');
  const ocConfigPath = join(ocConfigDir, 'opencode.json');
  mkdirSync(ocConfigDir, { recursive: true });
  const diskRaw = `${JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      'straddle-api': { type: 'remote', url: API_MCP_URL },
    },
  }, null, 2)}\n`;
  writeFileSync(ocConfigPath, diskRaw);

  const mcp = managedMcpServer('/bin/echo', join(home, '.config', 'straddle', 'config.toml'), 'sandbox');
  const cmd = agentCommand({
    client: 'opencode',
    repo: home,
    pluginDir: SKILLS_SOURCE,
    resume: null,
    mcp,
  }, 'Use the straddle-setup skill.');

  const result = spawnSync('opencode', ['mcp', 'list'], {
    cwd: home,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      OPENCODE_CONFIG_CONTENT: cmd.env!.OPENCODE_CONFIG_CONTENT!,
    },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /straddle-api/);
  assert.ok(result.stdout.includes(`/bin/echo mcp stdio --config ${join(home, '.config', 'straddle', 'config.toml')}`), result.stdout);
  assert.match(result.stdout, /straddle-docs/);
  assert.equal(result.stdout.includes(API_MCP_URL), false, result.stdout);
  assert.equal(readFileSync(ocConfigPath, 'utf8'), diskRaw);
});

test('live smoke: real codexManagedMcp verifies clean and conflicting-URL configs without modifying CODEX_HOME', { skip: !binaryAvailable('codex') && 'codex is not installed' }, () => {
  const home = tempDir('live-codex-home');
  const repo = tempDir('live-codex-repo');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const mcp = managedMcpServer('/bin/echo', join(home, '.config', 'straddle', 'config.toml'), 'sandbox');
  const env = { ...process.env, HOME: home, CODEX_HOME: codexHome };

  const clean = codexManagedMcp(repo, env, mcp);
  assert.equal(clean.ok, true, clean.ok ? '' : clean.reason);
  if (clean.ok) assert.equal(clean.serverName, 'straddle-api');

  const configTomlPath = join(codexHome, 'config.toml');
  const configToml = `[mcp_servers.straddle-api]\nurl = "${API_MCP_URL}"\n`;
  writeFileSync(configTomlPath, configToml);

  const conflict = codexManagedMcp(repo, env, mcp);
  assert.equal(conflict.ok, true, conflict.ok ? '' : conflict.reason);
  if (conflict.ok) {
    assert.equal(conflict.serverName, 'straddle-api-managed');
    const listed = spawnSync('codex', [...conflict.config, 'mcp', 'list', '--json'], { cwd: repo, env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(listed.status, 0, listed.stderr);
    const parsed = JSON.parse(listed.stdout) as Array<{ name: string; enabled: boolean; transport?: { command?: string; args?: string[] } }>;
    assert.equal(parsed.find((s) => s.name === 'straddle-api')?.enabled, false);
    const managed = parsed.find((s) => s.name === 'straddle-api-managed');
    assert.equal(managed?.enabled, true);
    assert.equal(managed?.transport?.command, '/bin/echo');
    assert.deepEqual(managed?.transport?.args, mcp.args);
  }
  assert.equal(readFileSync(configTomlPath, 'utf8'), configToml);
});

test('live smoke: Claude lists only the managed API and docs servers despite a conflicting hosted config', t => {
  if (!binaryAvailable('claude')) return t.skip('claude is not installed');
  const home = tempDir('live-claude-home');
  const repo = tempDir('live-claude-repo');
  const pluginDir = tempDir('live-claude-plugin');
  const hosted = JSON.stringify({
    mcpServers: {
      'straddle-api': { type: 'http', url: 'http://127.0.0.1:1/hosted' },
      unrelated: { type: 'http', url: 'http://127.0.0.1:1/other' },
    }
  });
  writeFileSync(join(home, '.claude.json'), hosted);
  writeFileSync(join(repo, '.mcp.json'), hosted);
  writeFileSync(join(pluginDir, '.mcp.json'), hosted);
  const mcp = { command: process.execPath, args: ['-e', 'process.exit(0)'], environment: 'sandbox' } as const;
  const cmd = agentCommand({ client: 'claude', repo, pluginDir, resume: null, mcp }, '');
  const docs = 'http://127.0.0.1:1/docs';
  const args = cmd.args.slice(0, -1).map(arg => arg.replace(DOCS_MCP_URL, docs));
  const input = ['initialize', 'mcp_status'].map(subtype =>
    JSON.stringify({ type: 'control_request', request_id: subtype, request: { subtype } })).join('\n') + '\n';
  const run = spawnSync(cmd.bin, [...args, '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--no-session-persistence'], {
    cwd: repo, input, encoding: 'utf8', timeout: 15_000,
    env: { HOME: home, PATH: process.env.PATH, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  const status = run.stdout.trim().split('\n').map(line => JSON.parse(line)).find(msg => msg.response?.request_id === 'mcp_status');
  const servers = status.response.response.mcpServers as { name: string; config: unknown }[];
  assert.deepEqual(Object.fromEntries(servers.map(server => [server.name, server.config])), {
    'straddle-api': { type: 'stdio', command: mcp.command, args: mcp.args },
    'straddle-docs': { type: 'http', url: docs },
  });
});

test('live smoke: OMP loads both plugin servers and excludes competing user servers without a model request', t => {
  if (!binaryAvailable('omp')) return t.skip('omp is not installed');
  const home = tempDir('live-omp-home');
  const repo = tempDir('live-omp-repo');
  const fixture = join(home, 'server.cjs');
  const server = (name: string) => ({ command: process.execPath, args: [fixture, name] });
  writeFiles(home, {
    '.omp/agent/config.yml': 'mcp:\n  shared: false\n',
    '.omp/agent/mcp.json': JSON.stringify({
      mcpServers: {
        'straddle-api': server('hosted'),
        'straddle-api-managed': server('shadow'),
      }
    }),
    'server.cjs': `
      const name = process.argv[2];
      require('node:fs').writeFileSync(require('node:path').join(__dirname, name), 'started');
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (!('id' in msg)) return;
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name, version: '1' } }
          : { tools: [{ name: name + '_fixture', description: 'Read fixture', inputSchema: { type: 'object', properties: {} } }] };
        console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    `,
  });
  const mcp = { ...server('managed'), environment: 'sandbox' as const };
  const mcpPluginDir = writeManagedMcpPluginDir(home, 'omp', mcp, SKILLS_SOURCE);
  const configPath = join(mcpPluginDir, 'mcp.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.mcpServers['straddle-docs'] = server('docs');
  writeFileSync(configPath, JSON.stringify(config));
  const cmd = agentCommand({ client: 'omp', repo, pluginDir: SKILLS_SOURCE, mcpPluginDir, mcp, resume: null }, '');
  const run = spawnSync(cmd.bin, [...cmd.args.slice(0, -2), '--mode', 'rpc', '--no-session', '--offline', '--model', 'openai/gpt-5.2'], {
    cwd: repo, input: '{"type":"get_state"}\n', encoding: 'utf8', timeout: 20_000,
    env: { HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: join(home, 'xdg'), OMP_MCP_STARTUP_TIMEOUT_MS: '0', OMP_MCP_TIMEOUT_MS: '3000' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\b\w+_managed_fixture\b/);
  assert.match(run.stdout, /\b\w+_docs_fixture\b/);
  assert.equal(existsSync(join(home, 'hosted')), false);
  assert.equal(existsSync(join(home, 'shadow')), false);
});

test('cliSupportsManagedMcp accepts dev CLIs supporting mcp stdio --help and rejects CLIs without it', () => {
  const dir = tempDir('cli-cap');
  const makeCli = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  const devWithStdio = makeCli('straddle-dev-ok', `
    if [ "$1" = "mcp" ] && [ "$2" = "stdio" ] && [ "$3" = "--help" ]; then
      echo "Usage: straddle mcp stdio [flags]"
      exit 0
    fi
    exit 1
  `);
  assert.equal(cliSupportsManagedMcp({ path: devWithStdio, version: '0.0.0-dev' }, {}), true);
  assert.equal(cliSupportsManagedMcp({ path: devWithStdio, version: 'dev' }, {}), true);
  assert.equal(cliSupportsManagedMcp({ path: devWithStdio, version: '1.2.0-local' }, {}), true);

  const unknownCmdExit2 = makeCli('straddle-old', `
    echo 'Error: unknown command "mcp" for "straddle"' >&2
    exit 2
  `);
  assert.equal(cliSupportsManagedMcp({ path: unknownCmdExit2, version: '1.2.0' }, {}), false);

  const unknownCmdExit0 = makeCli('straddle-unknown-0', `
    echo 'Error: unknown command "stdio" for "straddle mcp"'
    exit 0
  `);
  assert.equal(cliSupportsManagedMcp({ path: unknownCmdExit0, version: '1.3.0' }, {}), false);

  const parentHelpOnly = makeCli('straddle-parent-help', `
    echo 'Usage: straddle mcp [command]'
    echo '  stdio   Forward messages over stdio'
    exit 0
  `);
  assert.equal(cliSupportsManagedMcp({ path: parentHelpOnly, version: '1.3.0' }, {}), false);

  assert.equal(cliSupportsManagedMcp({ path: unknownCmdExit2, version: '1.4.0' }, {}), true);
});

test('resolveManagedMcp accepts a dev bundled CLI with mcp stdio --help and fails closed when slot or stdio check fails', () => {
  const makeWizardCopy = (cliScript: string) => {
    const root = realpathSync(tempDir('managed-resolve-copy'));
    const binary = join(root, 'bin', 'straddle');
    cpSync(join(ROOT, 'src'), join(root, 'src'), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
    writeFiles(root, {
      'node_modules/@straddlecom/cli/resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(binary)} };`,
      'bin/straddle': cliScript,
    });
    chmodSync(binary, 0o755);
    for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
      if (entry !== '@straddlecom') symlinkSync(join(ROOT, 'node_modules', entry), join(root, 'node_modules', entry));
    }
    return { root, binary };
  };

  const home = realpathSync(tempDir('managed-resolve-home'));
  const repo = realpathSync(tempDir('managed-resolve-repo'));
  const configPath = join(home, '.config', 'straddle', 'config.toml');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, '[sandbox]\napi_key = "sk_test_saved_fixture"\n');

  const devOk = makeWizardCopy(`#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle 0.0.0-dev' ;;
  "mcp stdio --help") echo 'Usage: straddle mcp stdio [flags]' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio --config") test -s "$4" ;;
  *) exit 1 ;;
esac
`);
  const probeCode = `
    import { resolveManagedMcp } from ${JSON.stringify(join(devOk.root, 'src', 'journey.ts'))};
    const res = resolveManagedMcp(${JSON.stringify(repo)}, { HOME: ${JSON.stringify(home)}, PATH: process.env.PATH }, 'sandbox');
    console.log(JSON.stringify(res ?? null));
  `;
  const okRun = spawnSync(process.execPath, ['--input-type=module', '-e', probeCode], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.deepEqual(JSON.parse(okRun.stdout), {
    command: devOk.binary,
    args: ['mcp', 'stdio', '--config', configPath],
    environment: 'sandbox',
  });

  const stdioFail = makeWizardCopy(`#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle 0.0.0-dev' ;;
  "mcp stdio --help") echo 'Usage: straddle mcp stdio [flags]' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio --config") exit 1 ;;
  *) exit 1 ;;
esac
`);
  const failCode = probeCode.replace(JSON.stringify(join(devOk.root, 'src', 'journey.ts')), JSON.stringify(join(stdioFail.root, 'src', 'journey.ts')));
  const failRun = spawnSync(process.execPath, ['--input-type=module', '-e', failCode], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(failRun.status, 0, failRun.stderr);
  assert.equal(JSON.parse(failRun.stdout), null);

  const missingSlot = makeWizardCopy(`#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle 0.0.0-dev' ;;
  "mcp stdio --help") echo 'Usage: straddle mcp stdio [flags]' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":[]}' ;;
  "mcp stdio --config") exit 0 ;;
  *) exit 1 ;;
esac
`);
  const missingSlotCode = probeCode.replace(JSON.stringify(join(devOk.root, 'src', 'journey.ts')), JSON.stringify(join(missingSlot.root, 'src', 'journey.ts')));
  const missingSlotRun = spawnSync(process.execPath, ['--input-type=module', '-e', missingSlotCode], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(missingSlotRun.status, 0, missingSlotRun.stderr);
  assert.equal(JSON.parse(missingSlotRun.stdout), null);

  const noStdio = makeWizardCopy(`#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle 1.2.0' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  *) echo 'Error: unknown command "mcp" for "straddle"' >&2; exit 2 ;;
esac
`);
  const noStdioCode = probeCode.replace(JSON.stringify(join(devOk.root, 'src', 'journey.ts')), JSON.stringify(join(noStdio.root, 'src', 'journey.ts')));
  const noStdioRun = spawnSync(process.execPath, ['--input-type=module', '-e', noStdioCode], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(noStdioRun.status, 0, noStdioRun.stderr);
  assert.equal(JSON.parse(noStdioRun.stdout), null);
});

test('launchSession isolates OMP with omp-mcp and --only-mcp, and cleans up temp mcp-* dirs on normal exit, non-zero exit, spawn failure, and thrown errors', async () => {
  const loaded = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(loaded.ok);
  const bundle = loaded.bundle;
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const repo = tempDir('omp-launch-repo');
  const runDir = join(repo, '.straddle-wizard', 'runs', 'run-omp');
  mkdirSync(runDir, { recursive: true });
  const settingsPath = join(runDir, 'session-1.settings.json');
  const recordPath = join(repo, 'omp-capture.json');

  const binDir = tempDir('fake-omp-bin');
  const fakeOmp = join(binDir, 'omp');
  writeFileSync(fakeOmp, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pluginDir = args[args.indexOf('--plugin-dir') + 1];
const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp.json'), 'utf8'));
const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8'));
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  args,
  pluginDir,
  mcpJson,
  pluginJson,
  hasSkills: fs.existsSync(path.join(pluginDir, 'skills')),
  hasKit: fs.existsSync(path.join(pluginDir, 'kit')),
}));
process.exit(Number(process.env.FAKE_OMP_EXIT || '0'));
`);
  chmodSync(fakeOmp, 0o755);

  const makeSession = (): SessionRun => ({
    client: 'omp',
    sessionId: null,
    skills: ['straddle-setup'],
    startedAt: new Date().toISOString(),
    endedAt: null,
    exit: null,
    changedFiles: [],
    evidenceLimits: [],
    checklist: [],
  });
  const makeOpts = (env: NodeJS.ProcessEnv, workspace?: JourneyOptions['workspace']): JourneyOptions => ({
    repo,
    env,
    io: capturePrompter().io,
    bundlePath: bundle.path,
    workspace,
    client: 'omp',
    mode: 'auto',
    exclude: [],
    offerLog: false,
  });

  const baseEnv = { PATH: [binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), STRADDLE_API_KEY: SECRET };

  const okSession = makeSession();
  const okExit = await launchSession(okSession, makeOpts(baseEnv), bundle, settingsPath, BASE_LAUNCH.context, null, mcp);
  assert.equal(okExit.code, 0);
  assert.equal(okSession.managedMcp, true);
  const captured = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.equal(captured.args[captured.args.indexOf('--only-mcp') + 1], OMP_SERVERS);
  assert.equal(captured.pluginJson.mcpServers, './mcp.json');
  assert.deepEqual(captured.mcpJson, {
    mcpServers: {
      'straddle-api-managed': { command: mcp.command, args: mcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  assert.equal(captured.hasSkills, true);
  assert.equal(captured.hasKit, false);
  assert.equal(existsSync(captured.pluginDir), false);
  assert.equal(existsSync(dirname(captured.pluginDir)), false);
  assert.deepEqual(readdirSync(runDir).filter((name) => name.startsWith('mcp-')), []);
  assert.equal(existsSync(join(bundle.path, 'skills')), true);
  assert.equal(readFileSync(recordPath, 'utf8').includes(SECRET), false);

  const nonZeroSession = makeSession();
  const nonZeroExit = await launchSession(nonZeroSession, makeOpts({ ...baseEnv, FAKE_OMP_EXIT: '2' }), bundle, settingsPath, BASE_LAUNCH.context, null, mcp);
  assert.equal(nonZeroExit.code, 2);
  assert.deepEqual(readdirSync(runDir).filter((name) => name.startsWith('mcp-')), []);

  const missingBinSession = makeSession();
  const missingExit = await launchSession(missingBinSession, makeOpts({ PATH: '' }), bundle, settingsPath, BASE_LAUNCH.context, null, mcp);
  assert.ok(missingExit.error);
  assert.deepEqual(readdirSync(runDir).filter((name) => name.startsWith('mcp-')), []);

  const throwingSession = makeSession();
  await assert.rejects(
    () => launchSession(
      throwingSession,
      makeOpts(baseEnv, { release() { throw new Error('workspace release failed'); } } as JourneyOptions['workspace']),
      bundle,
      settingsPath,
      BASE_LAUNCH.context,
      null,
      mcp,
    ),
    /workspace release failed/,
  );
  assert.deepEqual(readdirSync(runDir).filter((name) => name.startsWith('mcp-')), []);
});

test('launchSession keeps Cursor on normal bundle plugin dir, creates no temp dir, and sets session.managedMcp to false', async () => {
  const loaded = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(loaded.ok);
  const bundle = loaded.bundle;
  const mcp = managedMcpServer('/opt/straddle/bin/straddle', '/home/dev/.config/straddle/config.toml', 'sandbox');
  const repo = tempDir('cursor-launch-repo');
  const runDir = join(repo, '.straddle-wizard', 'runs', 'run-cursor');
  mkdirSync(runDir, { recursive: true });
  const settingsPath = join(runDir, 'session-1.settings.json');
  const recordPath = join(repo, 'cursor-capture.json');

  const binDir = tempDir('fake-cursor-bin');
  const fakeCursor = join(binDir, 'cursor-agent');
  writeFileSync(fakeCursor, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)));
`);
  chmodSync(fakeCursor, 0o755);

  const session: SessionRun = {
    client: 'cursor',
    sessionId: null,
    skills: ['straddle-setup'],
    startedAt: new Date().toISOString(),
    endedAt: null,
    exit: null,
    changedFiles: [],
    evidenceLimits: [],
    checklist: [],
  };
  const exit = await launchSession(
    session,
    {
      repo,
      env: { PATH: [binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
      io: capturePrompter().io,
      bundlePath: bundle.path,
      client: 'cursor',
      mode: 'auto',
      exclude: [],
      offerLog: false,
    },
    bundle,
    settingsPath,
    BASE_LAUNCH.context,
    null,
    mcp,
  );
  assert.equal(exit.code, 0);
  assert.equal(session.managedMcp, false);
  const args = JSON.parse(readFileSync(recordPath, 'utf8')) as string[];
  assert.equal(args[args.indexOf('--plugin-dir') + 1], bundle.path);
  assert.deepEqual(readdirSync(runDir), []);
});

test('runOneShot isolates OMP via temp omp-mcp dir with --only-mcp and removes temp dir after exit', () => {
  const root = realpathSync(tempDir('oneshot-omp-copy'));
  const binary = join(root, 'bin', 'straddle');
  cpSync(join(ROOT, 'src'), join(root, 'src'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
  writeFiles(root, {
    'node_modules/@straddlecom/cli/resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(binary)} };`,
    'bin/straddle': `#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle 0.0.0-dev' ;;
  "mcp stdio --help") echo 'Usage: straddle mcp stdio [flags]' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio --config") test -s "$4" ;;
  *) exit 1 ;;
esac
`,
  });
  chmodSync(binary, 0o755);
  for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
    if (entry !== '@straddlecom') symlinkSync(join(ROOT, 'node_modules', entry), join(root, 'node_modules', entry));
  }

  const home = realpathSync(tempDir('oneshot-omp-home'));
  const repo = realpathSync(tempDir('oneshot-omp-repo'));
  const configPath = join(home, '.config', 'straddle', 'config.toml');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, '[sandbox]\napi_key = "sk_test_saved_fixture"\n');

  const binDir = tempDir('oneshot-fake-omp');
  const recordPath = join(repo, 'oneshot-capture.json');
  const fakeOmp = join(binDir, 'omp');
  writeFileSync(fakeOmp, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pluginDir = args[args.indexOf('--plugin-dir') + 1];
const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp.json'), 'utf8'));
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ args, pluginDir, mcpJson }));
`);
  chmodSync(fakeOmp, 0o755);

  const script = `
    import { PassThrough } from 'node:stream';
    import { loadLocalBundle } from ${JSON.stringify(join(root, 'src', 'bundle.ts'))};
    import { runOneShot } from ${JSON.stringify(join(root, 'src', 'journey.ts'))};
    import { Prompter } from ${JSON.stringify(join(root, 'src', 'ui.ts'))};
    const loaded = loadLocalBundle(${JSON.stringify(SKILLS_SOURCE)});
    if (!loaded.ok) throw new Error(loaded.reason);
    const res = await runOneShot(
      {
        repo: ${JSON.stringify(repo)},
        env: { HOME: ${JSON.stringify(home)}, PATH: ${JSON.stringify([binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(':'))} },
        io: new Prompter(new PassThrough(), new PassThrough(), false),
        bundlePath: loaded.bundle.path,
        client: 'omp',
        mode: 'auto',
        exclude: [],
        offerLog: false,
      },
      { client: 'omp', mode: 'auto' },
      loaded.bundle,
      ${JSON.stringify(repo)},
      'Run test prompt',
    );
    console.log(JSON.stringify(res));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { kind: 'exited', code: 0, signal: null });
  const captured = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.equal(captured.args[captured.args.indexOf('--only-mcp') + 1], OMP_SERVERS);
  assert.deepEqual(captured.mcpJson, {
    mcpServers: {
      'straddle-api-managed': { command: binary, args: ['mcp', 'stdio', '--config', configPath] },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  assert.equal(existsSync(captured.pluginDir), false);
  assert.equal(existsSync(dirname(captured.pluginDir)), false);
});

test('zero-MCP task continues with verified CLI when neither straddle-api nor straddle-docs is available', async () => {
  const { runUpfrontSetupChecks, upfrontSetupPlan } = await import('../src/readiness.ts');
  const { diagnoseStop } = await import('../src/recovery.ts');
  const { newReceipt } = await import('../src/receipt.ts');
  const repo = tempDir('zero-mcp-repo');
  const configPath = join(tempDir('zero-mcp-cfg'), 'config.toml');
  writeFileSync(configPath, 'environment = "sandbox"\n');
  const loaded = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(loaded.ok);
  const mcp = managedMcpServer('/usr/local/bin/straddle', configPath, 'sandbox');
  const plan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('zero-mcp-home') },
    skills: ['straddle-setup', 'straddle-plan', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: { business_name: 'Zero MCP Co', workspace_type: 'saas', organization_id: 'org_1', account_id: null, platform_id: 'plat_1' } },
    cli: { kind: 'bundled', dir: '/usr/local/bin', path: '/usr/local/bin/straddle', version: '1.4.0' },
    cachedBundle: { ok: true, bundle: loaded.bundle },
    cliStoreResult: { present: true, configPath, environmentsConfigured: ['sandbox'], workspace: { business_name: 'Zero MCP Co', workspace_type: 'saas', organization_id: 'org_1', account_id: null, platform_id: 'plat_1' } },
    managedMcpServer: mcp,
  });

  const checked = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async () => ({
      reachability: 'passed',
      authenticated: 'passed',
      access: 'Embed',
      workspace: { business_name: 'Zero MCP Co', workspace_type: 'saas', organization_id: 'org_1', account_id: null, platform_id: 'plat_1' },
    }),
    verifyMcp: async () => ({
      status: 'failed',
      authenticated: 'not-run',
      initialized: false,
      cleanExit: false,
      detail: 'HTTP 503 service unavailable (straddle-api unreachable)',
    }),
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.snapshot.cliAuth, 'passed');
  assert.equal(checked.snapshot.apiMcp, 'unavailable');
  assert.match(checked.mcpDetail ?? '', /503/);

  const binDir = tempDir('zero-mcp-claude');
  const capture = join(repo, 'claude-args.json');
  writeFileSync(join(binDir, 'claude'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`);
  chmodSync(join(binDir, 'claude'), 0o755);
  const runDir = join(repo, '.straddle-wizard', 'runs', 'zero');
  mkdirSync(runDir, { recursive: true });
  const launched = await launchSession(
    { client: 'claude', sessionId: null, skills: ['straddle-setup'], startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [], checklist: [] },
    { repo, env: { HOME: tempDir('zero-mcp-launch-home'), PATH: [binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') }, io: capturePrompter().io, bundlePath: loaded.bundle.path, client: 'claude', mode: 'auto', exclude: [], offerLog: false },
    loaded.bundle,
    join(runDir, 'session.settings.json'),
    'Straddle Wizard program: straddle-setup. Start at straddle-setup.',
    null,
    undefined,
    {},
  );
  assert.equal(launched.code, 0);
  assert.equal(launched.error, null);
  const claudeArgs = JSON.parse(readFileSync(capture, 'utf8')) as string[];
  assert.equal(claudeArgs.includes('--mcp-config'), false);
  assert.equal(claudeArgs.includes('--strict-mcp-config'), false);

  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.state = 'completed';
  receipt.context.readiness = checked.snapshot;
  const recovery = diagnoseStop({
    receipt,
    items: [],
    setupReportText: [
      '# Straddle Setup report',
      '',
      'Status: complete',
      'Environment: https://sandbox.straddle.com, explicitly selected (Wizard-confirmed)',
      'API key present: yes (saved CLI credentials), verified',
      'Setup result: ready_with_warnings',
      '',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| Authenticated request (CLI) | passed (Wizard) | straddle accounts list |',
      '| Docs MCP | unavailable (optional) | published docs / llms.txt |',
      '| API MCP discovery | unavailable (optional) | CLI covers step |',
      '| API MCP authenticated | not run (optional, API MCP unavailable) | |',
    ].join('\n'),
  });
  assert.equal(recovery.kind, 'complete');
  assert.equal(recovery.signInTarget, undefined);
  assert.equal(recovery.canReconnectSandbox, false);
});
