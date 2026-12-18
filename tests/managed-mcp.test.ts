import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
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
import { prepareClientMcp, usesManagedMcp } from '../src/journey.ts';
import { Prompter } from '../src/ui.ts';
import { SKILLS_SOURCE, tempDir } from './helpers.ts';

const SECRET = 'sk_test_never_leak_managed_mcp_secret';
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
  return spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 }).status === 0;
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
    assert.equal(statSync(join(ompDir, 'plugin.json')).mode & 0o777, 0o600);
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
  assert.equal(managed.args[onlyMcpIndex + 1], 'straddle-api-managed,straddle-docs');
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

test('live smoke: installed claude and omp expose the exact isolation flags Wizard passes', () => {
  if (binaryAvailable('claude')) {
    const help = spawnSync('claude', ['--help'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--strict-mcp-config\b/);
    assert.match(help.stdout, /--mcp-config\b/);
    assert.match(help.stdout, /--plugin-dir\b/);
  }
  if (binaryAvailable('omp')) {
    const home = tempDir('live-omp-home');
    const xdg = join(home, 'xdg');
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg };
    const help = spawnSync('omp', ['--help'], { encoding: 'utf8', timeout: 10_000, env });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--only-mcp\b/);
    assert.match(help.stdout, /--plugin-dir\b/);
    const parseCheck = spawnSync('omp', ['--only-mcp', 'straddle-api-managed,straddle-docs', '--version'], { encoding: 'utf8', timeout: 10_000, env });
    assert.equal(parseCheck.status, 0, parseCheck.stderr + parseCheck.stdout);
  }
});
