// Client inspection reads a client's stdout only: a harmless warning on stderr (Codex prints one when CODEX_HOME is
// under a temporary directory) must not change what the Wizard reports.
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { inspectClient, installPlan, mcpAddPlan } from '../src/clients.ts';
import { loadLocalBundle } from '../src/bundle.ts';
import { SKILLS_SOURCE, tempDir } from './helpers.ts';

const WARNING = 'WARNING: Refusing to create helper binaries under temporary dir "/tmp/x" (codex_home: /tmp/x/codex-home)';

// A fake client that answers each subcommand with `outputs[args]` on stdout and always prints WARNING on stderr.
function fakeClient(bin: string, outputs: Record<string, string>) {
  const dir = tempDir(`fake-${bin}`);
  const cases = Object.entries(outputs).map(([args, out]) => `  ${JSON.stringify(args)}) printf '%s\\n' '${out}' ;;`).join('\n');
  writeFileSync(join(dir, bin), `#!/bin/sh\necho '${WARNING}' >&2\ncase "$*" in\n${cases}\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(dir, bin), 0o755);
  return { HOME: dir, CODEX_HOME: join(dir, 'codex-home'), PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
}

test('Codex: a stderr warning does not hide the installed plugin or the API MCP', () => {
  const env = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: '/m' }] }),
    'mcp list --json': JSON.stringify([{ name: 'straddle-api', transport: { bearer_token_env_var: 'STRADDLE_API_KEY' } }]),
  });
  const state = inspectClient('codex', env);
  assert.equal(state.version, '0.156.1');
  assert.deepEqual(state.plugin, { state: 'installed', version: '0.1.0', verified: false });
  assert.equal(state.marketplacePath, '/m');
  assert.equal(state.apiMcp, 'straddle-api reads STRADDLE_API_KEY (codex mcp)');
});

test('Codex: keyless OAuth registration is recognized without requiring bearer_token_env_var, and plans omit bearer flags', () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  const envWithPlugin = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [{ name: 'straddle', root: '/m' }] }),
    'mcp list --json': JSON.stringify([{ name: 'straddle-api', transport: { url: 'https://mcp.straddle.com/mcp', bearer_token_env_var: null } }]),
  });
  const withPlugin = inspectClient('codex', envWithPlugin);
  assert.equal(withPlugin.apiMcp, 'straddle-api uses OAuth (codex mcp)');
  assert.equal(mcpAddPlan(withPlugin).kind, 'nothing');

  const envNoPlugin = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'login status': 'Logged in using ChatGPT',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  const noPlugin = inspectClient('codex', envNoPlugin);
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

test('Claude Code: a stderr warning does not hide login, the installed plugin or its marketplace', () => {
  const env = fakeClient('claude', {
    '--version': '2.1.0 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: '0.1.0', installPath: '/c' }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: '/m' }]),
  });
  const state = inspectClient('claude', env);
  assert.equal(state.loggedIn, true);
  assert.deepEqual(state.plugin, { state: 'installed', version: '0.1.0', verified: false });
  assert.equal(state.marketplacePath, '/m');
});

test('Cursor: a stderr warning does not become part of the reported version', () => {
  const state = inspectClient('cursor', fakeClient('cursor-agent', { '--version': 'nightly' }));
  assert.equal(state.version, 'nightly');
});

test('Claude Code and Codex report disabled straddle@straddle plugins as disabled instead of verified', () => {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);

  const claudeEnv = fakeClient('claude', {
    '--version': '2.1.0 (Claude Code)',
    'auth status --json': JSON.stringify({ loggedIn: true }),
    'plugin list --json': JSON.stringify([{ id: 'straddle@straddle', version: check.bundle.pluginVersion, enabled: false, installPath: check.bundle.path }]),
    'plugin marketplace list --json': JSON.stringify([{ name: 'straddle', installLocation: check.bundle.path }]),
  });
  const claude = inspectClient('claude', claudeEnv, check.bundle);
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
  const codex = inspectClient('codex', codexEnv, check.bundle);
  assert.deepEqual(codex.plugin, { state: 'disabled', version: check.bundle.pluginVersion, verified: false });
  const codexMcp = mcpAddPlan(codex);
  assert.equal(codexMcp.kind, 'commands');
  if (codexMcp.kind === 'commands') assert.equal(codexMcp.commands.length, 2);
});

test('Codex login distinguishes logged out (non-zero exit) from unknown login state (timeout or signal)', () => {
  const loggedOut = fakeClient('codex', {
    '--version': 'codex-cli 0.156.1',
    'plugin list --json': JSON.stringify({ installed: [] }),
    'plugin marketplace list --json': JSON.stringify({ marketplaces: [] }),
    'mcp list --json': JSON.stringify([]),
  });
  assert.equal(inspectClient('codex', loggedOut).loggedIn, false);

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
  assert.equal(inspectClient('codex', unknown).loggedIn, null);
});
