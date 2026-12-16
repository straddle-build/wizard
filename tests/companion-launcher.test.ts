import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleSupportsCompanion, loadLocalBundle } from '../src/bundle.ts';
import { CLIENT_NAMES, COMPANION_CAPABILITY, isCompanionClient } from '../src/clients.ts';
import { launchTerminalPane, planTerminalLaunch } from '../src/companion-launcher.ts';
import { tempDir, writeFiles } from './helpers.ts';

const runId = 'abcdef0123456789abcdef0123456789';
const repo = `/tmp/a repo'; $(touch bad) & "x"`;
const nodeExec = `/path with 'quotes'/node`;
const cliEntry = `/path/"wizard"; $(false)/cli.js`;
const request = { runId, repo, nodeExec, cliEntry, platform: 'linux' as const };
const command = [nodeExec, cliEntry, 'companion', '--run', runId];

test('only clients with verified Companion support can drive a pane', () => {
  assert.deepEqual(CLIENT_NAMES.filter(isCompanionClient), ['claude', 'codex', 'omp']);
  for (const client of CLIENT_NAMES) assert.equal(isCompanionClient(client), COMPANION_CAPABILITY[client].support === 'verified');
  for (const client of ['unknown', undefined]) assert.equal(isCompanionClient(client), false);
});

test('old 0.1.x bundles remain usable without Companion', () => {
  const root = tempDir('old-bundle');
  writeFiles(root, { 'plugin.json': '{"version":"0.1.3"}', 'skills/straddle-plan/SKILL.md': '# Plan' });
  const result = loadLocalBundle(root);
  assert.ok(result.ok);
  assert.equal(bundleSupportsCompanion(result.bundle), false);
  const marker = join(root, 'skills/straddle-plan/references/companion.md');
  mkdirSync(marker, { recursive: true });
  assert.equal(bundleSupportsCompanion(result.bundle), false);
  rmSync(marker, { recursive: true });
  if (process.platform !== 'win32') {
    symlinkSync('../SKILL.md', marker);
    assert.equal(bundleSupportsCompanion(result.bundle), false);
    rmSync(marker);
  }
  writeFileSync(marker, '# Companion');
  assert.equal(bundleSupportsCompanion(result.bundle), true);
});

test('multiplexers and terminal CLIs pass the Node command as argv without a shell', () => {
  const cases: [NodeJS.ProcessEnv, string, string[]][] = [
    [{ TMUX: 'socket', ZELLIJ: '1', TERM: 'xterm-kitty' }, 'tmux', ['split-window', '-h', '-c', repo, '--']],
    [{ ZELLIJ: '0' }, 'zellij', ['action', 'new-pane', '--direction', 'right', '--cwd', repo, '--']],
    [{ ZELLIJ_SESSION_NAME: 'dev', TERN_PANE: '7' }, 'zellij', ['action', 'new-pane', '--direction', 'right', '--cwd', repo, '--']],
    [{ TERN_PANE: '7', WEZTERM_PANE: '4' }, 'tern', ['split', '7', 'right', '--cwd', repo, '--']],
    [{ KITTY_WINDOW_ID: '5' }, 'kitty', ['@', 'launch', '--type=window', '--location=vsplit', '--cwd', repo, '--']],
    [{ TERM: 'xterm-kitty' }, 'kitty', ['@', 'launch', '--type=window', '--location=vsplit', '--cwd', repo, '--']],
    [{ WEZTERM_PANE: '4' }, 'wezterm', ['cli', 'split-pane', '--right', '--cwd', repo, '--']],
  ];
  for (const [env, bin, args] of cases) {
    assert.deepEqual(planTerminalLaunch({ ...request, env }), { terminal: bin, bin, args: [...args, ...command] });
  }
  const tmux = planTerminalLaunch({ ...request, env: { TMUX: 'socket' }, repo: '/tmp/app;' });
  assert.deepEqual(tmux?.args, ['split-window', '-h', '-c', '/tmp/app\\;', '--', ...command]);
});

test('Windows Terminal cannot interpret semicolons in paths as more commands', () => {
  const env = { WT_SESSION: 'wt' };
  assert.equal(planTerminalLaunch({ ...request, env }), null);
  const plan = planTerminalLaunch({
    ...request, platform: 'win32', env, repo: 'C:\\repo;split-pane',
    nodeExec: 'C:\\Program Files;bin\\node.exe', cliEntry: 'C:\\my;app;v1\\cli.js'
  });
  assert.deepEqual(plan, {
    terminal: 'windows-terminal', bin: 'wt.exe', args: ['-w', '0', 'split-pane', '-V', '-d',
      'C:\\repo\\;split-pane', '--', 'C:\\Program Files\\;bin\\node.exe', 'C:\\my\\;app\\;v1\\cli.js', 'companion', '--run', runId]
  });
});

test('macOS scripts quote each argv item and never type into an existing session', () => {
  const cases: [NodeJS.ProcessEnv, string, RegExp][] = [
    [{ TERM_PROGRAM: 'ghostty' }, 'ghostty', /new surface configuration[\s\S]+set command of cfg to [\s\S]+split \(focused terminal of selected tab of front window\) direction right with configuration cfg/],
    [{ GHOSTTY_RESOURCES_DIR: '/resources' }, 'ghostty', /new surface configuration/],
    [{ TERM_PROGRAM: 'iTerm.app' }, 'iterm2', /split vertically with default profile command/],
    [{ TERM_PROGRAM: 'Apple_Terminal' }, 'terminal-app', /do script/],
  ];
  for (const [env, terminal, action] of cases) {
    assert.equal(planTerminalLaunch({ ...request, env }), null);
    const plan = planTerminalLaunch({ ...request, env, platform: 'darwin' });
    assert.ok(plan);
    assert.equal(plan.terminal, terminal);
    assert.equal(plan.bin, 'osascript');
    const [flag, script, ...argv] = plan.args;
    assert.equal(flag, '-e');
    assert.deepEqual(argv, command);
    assert.match(script, /on run argv[\s\S]+repeat with \w+ in argv[\s\S]+quoted form of/);
    assert.match(script, action);
    assert.doesNotMatch(script, /keystroke|send key|input text|write text|touch bad|path with|wizard|abcdef/i);
  }
});

test('malformed run IDs, unsupported terminals, missing or failed launchers fall back', () => {
  const env = { TMUX: 'socket', PATH: '' };
  for (const id of ['../run', 'a'.repeat(31), 'z'.repeat(32), `${runId};`]) {
    assert.equal(planTerminalLaunch({ ...request, env, runId: id }), null);
  }
  assert.equal(planTerminalLaunch({ ...request, env: {} }), null);
  assert.equal(launchTerminalPane({ ...request, env }), false);
  assert.equal(launchTerminalPane({ ...request, env: {} }), false);
});

test('the runner ignores repo-local launchers and never forwards a Kitty remote address', { skip: process.platform === 'win32' }, () => {
  const root = tempDir('kitty');
  const repo = join(root, 'app');
  const out = join(root, 'argv');
  writeFiles(root, {
    'app/kitty': '#!/bin/sh\nexit 0\n',
    kitty: '#!/bin/sh\n[ -z "$KITTY_LISTEN_ON" ] || exit 1\nprintf "%s\\n" "$@" > "$OUT"\nexit "$STATUS"\n',
  });
  for (const file of [join(root, 'kitty'), join(repo, 'kitty')]) chmodSync(file, 0o755);
  const env = { PATH: repo, OUT: out, STATUS: '0', KITTY_WINDOW_ID: '1', KITTY_LISTEN_ON: 'tcp:remote:9000' };
  assert.equal(launchTerminalPane({ ...request, env, repo }), false);
  env.PATH = root;
  assert.equal(launchTerminalPane({ ...request, env, repo }), true);
  assert.deepEqual(readFileSync(out, 'utf8').trimEnd().split('\n'), ['@', 'launch', '--type=window', '--location=vsplit', '--cwd', repo, '--', ...command]);
  assert.equal(launchTerminalPane({ ...request, repo, env: { ...env, STATUS: '1' } }), false);
});
