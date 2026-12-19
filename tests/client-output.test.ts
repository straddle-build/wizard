// Client inspection reads a client's stdout only: a harmless warning on stderr (Codex prints one when CODEX_HOME is
// under a temporary directory) must not change what the Wizard reports.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { API_MCP_URL, inspectClient, installPlan, mcpAddPlan } from '../src/clients.ts';
import { loadLocalBundle } from '../src/bundle.ts';
import { SKILLS_SOURCE, nextRepo, runWizard, tempDir, writeFiles } from './helpers.ts';

const WARNING = 'WARNING: Refusing to create helper binaries under temporary dir "/tmp/x" (codex_home: /tmp/x/codex-home)';

// A fake client that answers each subcommand with `outputs[args]` on stdout and always prints WARNING on stderr.
function fakeClient(bin: string, outputs: Record<string, string>) {
  const dir = tempDir(`fake-${bin}`);
  const cases = Object.entries(outputs).map(([args, out]) => `  ${JSON.stringify(args)}) printf '%s\\n' '${out}' ;;`).join('\n');
  writeFileSync(join(dir, bin), `#!/bin/sh\necho '${WARNING}' >&2\ncase "$*" in\n${cases}\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(dir, bin), 0o755);
  return { HOME: dir, CODEX_HOME: join(dir, 'codex-home'), PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
}

test('Codex: a stderr warning does not hide the installed plugin or the API MCP', async () => {
  const env = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: '/m' }] }),
    'mcp list --json': JSON.stringify([{ name: 'straddle-api', transport: { url: API_MCP_URL, bearer_token_env_var: 'STRADDLE_API_KEY' } }]),
  });
  const state = await inspectClient('codex', env);
  assert.equal(state.version, '0.156.1');
  assert.deepEqual(state.plugin, { state: 'installed', version: '0.1.0', verified: false });
  assert.equal(state.marketplacePath, '/m');
  assert.equal(state.apiMcp, 'straddle-api reads STRADDLE_API_KEY (codex mcp)');
});

for (const legacy of [false, true]) {
  const mode = legacy ? 'STRADDLE_API_KEY' : 'OAuth';
  test(`Claude and Cursor report ${mode} from the installed copy, not the selected bundle`, async () => {
    const dir = tempDir('installed-plugin');
    writeFiles(dir, {
      'mcp.json': JSON.stringify({ mcpServers: { 'straddle-api': { url: API_MCP_URL, ...(legacy ? { headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' } } : {}) } } }),
      '.cursor-plugin/plugin.json': JSON.stringify({ name: 'straddle', mcpServers: './mcp.json' }),
    });
    const selected = loadLocalBundle(SKILLS_SOURCE);
    assert.ok(selected.ok);
    const claude = fakeClient('claude', {
      '--version': '2.1.0',
      'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', installPath: dir }]),
    });
    const cursor = fakeClient('cursor-agent', { '--version': '1.0.0' });
    const plugins = join(cursor.HOME, '.cursor', 'plugins', 'local');
    mkdirSync(plugins, { recursive: true });
    symlinkSync(dir, join(plugins, 'straddle'));
    for (const [name, env] of [['claude', claude], ['cursor', cursor]] as const) {
      const status = (await inspectClient(name, env, selected.bundle)).apiMcp;
      assert.ok(status.includes(mode), status);
      assert.ok(!status.includes(legacy ? 'OAuth' : 'STRADDLE_API_KEY'), status);
    }
  });
}

test('Codex does not report OAuth for a foreign target, disabled server, or Authorization header', async () => {
  for (const [transport, enabled, expected] of [
    [{ url: 'https://example.invalid/mcp' }, true, /non-Straddle|example\.invalid/],
    [{ url: API_MCP_URL }, false, /disabled/],
    [{ url: API_MCP_URL, http_headers: { authorization: 'private-header-value' } }, true, /header/i],
  ] as const) {
    const env = fakeClient('codex', {
      '--version': '0.156.1',
      'mcp list --json': JSON.stringify([{ name: 'straddle-api', enabled, transport }]),
    });
    const status = (await inspectClient('codex', env)).apiMcp;
    assert.match(status, expected);
    assert.doesNotMatch(status, /OAuth|private-header-value/);
  }
});

test('standalone Codex registration shows the native OAuth sign-in prompt', async () => {
  const env = fakeClient('codex', {
    '--version': '0.156.1',
    'mcp list --json': '[]',
    'mcp add straddle-api --url https://mcp.straddle.com/mcp': 'Open the authorization URL printed by Codex',
    'mcp add straddle-docs --url https://mcp.straddle.com/docs': 'Registered docs',
  });
  const result = await runWizard(['mcp', 'add', '--client', 'codex', '--yes'], { cwd: nextRepo(), env });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Open the authorization URL printed by Codex/);
});

test('Codex: keyless OAuth registration is recognized without requiring bearer_token_env_var, and plans omit bearer flags', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const envWithPlugin = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: '/m' }] }),
    'mcp list --json': JSON.stringify([{ name: 'straddle-api', transport: { url: 'https://mcp.straddle.com/mcp', bearer_token_env_var: null } }]),
  });
  const withPlugin = await inspectClient('codex', envWithPlugin);
  assert.equal(withPlugin.apiMcp, 'straddle-api uses OAuth (codex mcp)');
  assert.equal(mcpAddPlan(withPlugin).kind, 'nothing');

  const envNoPlugin = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  const noPlugin = await inspectClient('codex', envNoPlugin);
  const install = installPlan(noPlugin, check.bundle);
  assert.equal(install.kind, 'commands');
  if (install.kind === 'commands') {
    assert.deepEqual(install.commands.map((c) => [c.bin, ...c.args]), [
      ['codex', 'plugin', 'marketplace', 'add', check.bundle.path],
      ['codex', 'plugin', 'add', 'straddle@straddle'],
    ]);
  }
  const add = mcpAddPlan(noPlugin);
  assert.equal(add.kind, 'commands');
  if (add.kind === 'commands') {
    assert.deepEqual(add.commands.map((c) => [c.bin, ...c.args]), [
      ['codex', 'mcp', 'add', 'straddle-api', '--url', 'https://mcp.straddle.com/mcp'],
      ['codex', 'mcp', 'add', 'straddle-docs', '--url', 'https://mcp.straddle.com/docs'],
    ]);
  }
});

test('Claude Code: a stderr warning does not hide login, the installed plugin or its marketplace', async () => {
  const env = fakeClient('claude', {
    '--version': '2.1.0 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: '0.1.0', installPath: '/c' }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: '/m' }]),
  });
  const state = await inspectClient('claude', env);
  assert.equal(state.loggedIn, true);
  assert.deepEqual(state.plugin, { state: 'installed', version: '0.1.0', verified: false });
  assert.equal(state.marketplacePath, '/m');
});

test('Cursor: a stderr warning does not become part of the reported version', async () => {
  const state = await inspectClient('cursor', fakeClient('cursor-agent', { '--version': 'nightly' }));
  assert.equal(state.version, 'nightly');
});

test('Claude Code and Codex report disabled straddle@straddle plugins as disabled instead of verified', async () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);

  const claudeEnv = fakeClient('claude', {
    '--version': '2.1.0 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: check.bundle.pluginVersion, enabled: false, installPath: check.bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: check.bundle.path }]),
  });
  const claude = await inspectClient('claude', claudeEnv, check.bundle);
  assert.deepEqual(claude.plugin, { state: 'disabled', version: check.bundle.pluginVersion, verified: false });
  assert.match(claude.apiMcp, /disabled/i);
  assert.equal(mcpAddPlan(claude).kind, 'commands');

  const codexEnv = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: check.bundle.pluginVersion, enabled: false }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: check.bundle.path }] }),
    'mcp list --json': JSON.stringify([]),
  });
  const codex = await inspectClient('codex', codexEnv, check.bundle);
  assert.deepEqual(codex.plugin, { state: 'disabled', version: check.bundle.pluginVersion, verified: false });
  const codexMcp = mcpAddPlan(codex);
  assert.equal(codexMcp.kind, 'commands');
  if (codexMcp.kind === 'commands') assert.equal(codexMcp.commands.length, 2);
});

test('Codex login distinguishes logged out (non-zero exit) from unknown login state (timeout or signal)', async () => {
  const loggedOut = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  assert.equal((await inspectClient('codex', loggedOut)).loggedIn, false);

  const dir = tempDir('fake-codex-killed');
  writeFileSync(join(dir, 'codex'), `#!/bin/sh
case "$*" in
  --version) echo 'codex-cli 0.156.1' ;;
  "login status") kill -TERM $$ ;;
  "plugin list --json") printf '%s\\n' '{"installed":[]}' ;;
  "plugin marketplace list --json") printf '%s\\n' '{"marketplaces":[]}' ;;
  "mcp list --json") printf '%s\\n' '[]' ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(dir, 'codex'), 0o755);
  const unknown = { HOME: dir, CODEX_HOME: join(dir, 'codex-home'), PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  assert.equal((await inspectClient('codex', unknown)).loggedIn, null);
});
