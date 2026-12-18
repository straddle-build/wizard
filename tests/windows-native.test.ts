import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DOCS_MCP_URL, detectPickerAgents, displayCommand, inspectClient, launchCommand, managedMcpServer, manualHandoff, reviewCommand } from '../src/clients.ts';
import { prepareCommand, shellCommand, terminateProcessTree } from '../src/exec-path.ts';
import { claudeHook, claudeStatusLine } from '../src/journey.ts';
import { pidAlive } from '../src/receipt-store.ts';

const skip = process.platform !== 'win32';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const POWERSHELLS = [
  join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ...(spawnSync('pwsh.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? ['pwsh.exe'] : []),
];

const HOSTILE = [
  'two words', '"quotes"', 'C:\\trailing\\', 'C:\\trailing space\\', '& echo PWNED', '| echo PWNED', '%PATH%', '%WIZARD_PERCENT%',
  '!PATH!', '^', '^^^"', '(a)', '<', '>', ';', ',', '*', '?', 'a=b', '\t', 'a\\"b', 'a\\\\"b c', '`$x`', '', 'é 日本',
];

let processTmp: string | undefined;

function removeTestDir(dir: string): void {
  try {
    const cwd = realpathSync(process.cwd());
    const target = existsSync(dir) ? realpathSync(dir) : resolve(dir);
    if (cwd === target || cwd.startsWith(target + sep)) process.chdir(ROOT);
  } catch { }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch { }
}

function testTmp(): string {
  if (!processTmp) {
    processTmp = mkdtempSync(join(tmpdir(), 'wizard-win-test-'));
    const dir = processTmp;
    process.once('exit', () => removeTestDir(dir));
  }
  return processTmp;
}

function tempDir(label: string): string {
  return realpathSync(mkdtempSync(join(testTmp(), `wizard-${label}-`)));
}

// Prints its argv as JSON, or writes it to ARGV_FILE when stdout belongs to someone else, and exits with EXIT_CODE.
function argvStub(dir: string): string {
  const stub = join(dir, 'argv.cjs');
  writeFileSync(stub, `
    const out = JSON.stringify(process.argv.slice(2));
    if (process.env.ARGV_FILE) require('node:fs').writeFileSync(process.env.ARGV_FILE, out);
    else process.stdout.write(out);
    process.exit(Number(process.env.EXIT_CODE ?? 0));
  `);
  return stub;
}

function encoded(command: string): string {
  return Buffer.from(command, 'utf16le').toString('base64');
}

function runPowerShell(shell: string, command: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(command)], { env, encoding: 'utf8' });
}

test('a live Windows process only blocks receipts it could have written', { skip }, async t => {
  const prior = new Date(Date.now() - 60_000).toISOString();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);
  t.after(() => { child.kill(); });
  await once(child, 'spawn');
  assert.equal(pidAlive(child.pid!, prior), false);
  assert.equal(pidAlive(child.pid!, new Date().toISOString()), true);
});

test('non-Node .cmd and .bat wrappers pass hostile arguments to the program exactly, with nothing executed', { skip }, () => {
  const dir = join(tempDir('batch'), 'tools & (x) ^ %PATH%');
  mkdirSync(dir);
  const stub = argvStub(dir);
  for (const ext of ['cmd', 'bat']) {
    const bin = join(dir, `agent %PATH%!.${ext}`);
    writeFileSync(bin, `@echo off\r\n"${process.execPath}" "%~dp0${basename(stub)}" %*\r\n`);
    const command = prepareCommand(bin, HOSTILE, process.env);
    assert.notEqual(command.bin, process.execPath, 'a plain wrapper goes through cmd.exe');
    const out = execFileSync(command.bin, command.args, { ...command.options, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), HOSTILE, `${ext}: ${out}`);
  }
});

test('an npm .cmd Node shim gets a multiline prompt with metacharacters through Node directly', { skip }, () => {
  const dir = tempDir('npm shim');
  const entry = join(dir, 'node_modules', 'agent', 'cli.js');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, readFileSync(argvStub(dir)));
  const bin = join(dir, 'agent.cmd');
  writeFileSync(bin, [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent\\cli.js" %*', '',
  ].join('\r\n'));
  const args = ['/straddle:straddle-payment-review\nreview & echo PWNED | %PATH% "quotes"\r\nC:\\trailing\\', ...HOSTILE];
  const command = prepareCommand(bin, args, process.env);
  assert.equal(command.bin, process.execPath);
  assert.deepEqual(JSON.parse(execFileSync(command.bin, command.args, { ...command.options, encoding: 'utf8' })), args);
});

test('Claude hooks run through PowerShell with exact paths, the empty gate and the hook exit code', { skip }, () => {
  const dir = join(tempDir('hook'), "O'Neil $repo %PATH% & (files)");
  mkdirSync(dir);
  const stub = argvStub(dir);
  const events = join(dir, 'events.jsonl');
  const hookScript = join(ROOT, 'src', 'hook.ts');
  for (const [gate, protect] of [['', []], ['straddle-audit-report.md', ['--protect', 'a.ts,b c.ts']]] as const) {
    const [hook] = claudeHook(events, dir, gate, [...protect]);
    assert.equal(hook?.shell, 'powershell');
    const command = hook!.command.replace(`"${hookScript}"`, `"${stub.replace(/[`"$]/g, '`$&')}"`);
    assert.notEqual(command, hook!.command, 'the stub replaces the hook script');
    for (const shell of POWERSHELLS) {
      const argvFile = join(dir, 'argv.json');
      rmSync(argvFile, { force: true });
      const result = runPowerShell(shell, command, { ...process.env, ARGV_FILE: argvFile, EXIT_CODE: '2' });
      assert.equal(result.status, 2, `${shell}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(readFileSync(argvFile, 'utf8')), ['--events', events, '--repo', dir, '--gate', gate, ...protect], shell);
    }
  }
});

test('the Claude status line passes exact arguments from cmd.exe, PowerShell and Git Bash', { skip }, () => {
  const dir = join(tempDir('status'), "O'Neil $repo %PATH% & (files)");
  mkdirSync(dir);
  const args = ['--repo', dir, '--steps', 'straddle-plan:5,straddle-test:3', '--exclude', '"$x" `y` %PATH%', '--exclude', 'C:\\dir with space\\'];
  const { command } = claudeStatusLine([process.execPath, argvStub(dir), ...args]);
  const bash = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  const runs = [
    ['cmd.exe', spawnSync(join(SYSTEM32, 'cmd.exe'), ['/d', '/s', '/c', `"${command}"`], { encoding: 'utf8', windowsVerbatimArguments: true })],
    ...POWERSHELLS.map(shell => [shell, runPowerShell(shell, command)] as const),
    ...existsSync(bash) ? [['Git Bash', spawnSync(bash, ['-c', command], { encoding: 'utf8' })] as const] : [],
  ] as const;
  for (const [shell, result] of runs) {
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), args, shell);
  }
});

test('PowerShell commands pass hostile and multiline arguments exactly in Windows PowerShell and pwsh', { skip }, () => {
  const dir = tempDir('powershell');
  const args = [...HOSTILE.filter(arg => arg !== 'a\\\\"b c'), 'line one\n"two" three\r\n`$four` %PATH%', '"', '" "', ' '];
  const command = shellCommand([process.execPath, argvStub(dir), ...args]);
  for (const shell of POWERSHELLS) {
    const result = runPowerShell(shell, command);
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), args, shell);
  }
});

test('the Manual review command runs in PowerShell with the multiline prompt and Codex overrides intact', { skip }, () => {
  const dir = join(tempDir('manual'), "my repo & O'Neil");
  mkdirSync(dir);
  const stub = argvStub(dir);
  const line = 'Straddle Wizard review: print the report; don\'t write files.\nStraddle Wizard review scope: "src\\a b.ts" `$HOME` %PATH%';
  const codexConfig = ['-c', 'mcp_servers={"local"={command="local tool",enabled=false}}'];
  for (const client of ['claude', 'codex'] as const) {
    const review = reviewCommand({ client, repo: dir, settingsPath: join(dir, 'settings.json'), pluginDir: join(dir, 'plugin & tools'), line, codexConfig })!;
    const shown = displayCommand({ bin: process.execPath, args: [stub, ...review.args] });
    assert.doesNotMatch(shown, /[\r\n]/);
    for (const shell of POWERSHELLS) {
      const result = runPowerShell(shell, shown);
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), review.args, `${client} in ${shell}`);
    }
  }
});

test('a plain batch wrapper is installed but needs setup for Auto, and its probes run through cmd.exe', { skip }, async () => {
  const repo = tempDir('repo');
  const dir = tempDir('wrapped');
  writeFileSync(join(dir, 'pi.cjs'), `console.log(process.argv[2] === '--version' ? 'pi 1.2.3' : 'model-a')`);
  writeFileSync(join(dir, 'pi.cmd'), `@"${process.execPath}" "%~dp0pi.cjs" %*\r\n`);
  const env = { PATH: dir, SystemRoot: process.env.SystemRoot };
  assert.equal((await inspectClient('pi', env)).version, '1.2.3');
  const pi = (await detectPickerAgents(env, repo)).agents.find(a => a.name === 'pi')!;
  assert.equal(pi.version, '1.2.3');
  assert.equal(pi.status, 'needs-setup');
  assert.match(pi.setupReason!, /multiline prompt through pi\.cmd/);
});

test('terminateProcessTree stops the process and its descendants with taskkill', { skip }, async () => {
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await once(parent.stdout!, 'data');
  const grandchild = Number(String(chunk).trim());
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(parent.pid!) && alive(grandchild));
  const exited = once(parent, 'exit');
  terminateProcessTree(parent.pid!, 'SIGTERM');
  await exited;
  for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(100);
  assert.equal(alive(grandchild), false, 'the grandchild stopped too');
});

test('managed MCP inline --mcp-config JSON and Codex -c TOML preserve Windows paths with spaces', () => {
  const mcp = managedMcpServer(
    'C:\\Program Files\\Straddle CLI\\straddle.exe',
    'C:\\Users\\Jane Doe\\.config\\straddle\\config.toml',
    'production',
  );
  const base = {
    skill: 'straddle-go-live',
    repo: 'C:\\Users\\Jane Doe\\my repo',
    context: 'Straddle Wizard program: straddle-go-live. Start at straddle-go-live.',
    settingsPath: 'C:\\Users\\Jane Doe\\my repo\\.straddle-wizard\\settings.json',
    pluginDir: 'C:\\Users\\Jane Doe\\bundle dir',
    resume: null,
    mcp,
  } as const;
  const claude = launchCommand({ ...base, client: 'claude' });
  assert.deepEqual(claude.args.slice(0, 2), ['--strict-mcp-config', '--mcp-config']);
  assert.deepEqual(JSON.parse(claude.args[2]!), {
    mcpServers: {
      'straddle-api': {
        type: 'stdio',
        command: 'C:\\Program Files\\Straddle CLI\\straddle.exe',
        args: ['mcp', 'stdio', '--config', 'C:\\Users\\Jane Doe\\.config\\straddle\\config.toml', '--env', 'production'],
      },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
  const codex = launchCommand({ ...base, client: 'codex' });
  assert.equal(codex.args[0], '-c');
  assert.equal(
    codex.args[1],
    'mcp_servers={"straddle-api"={command="C:\\\\Program Files\\\\Straddle CLI\\\\straddle.exe",args=["mcp","stdio","--config","C:\\\\Users\\\\Jane Doe\\\\.config\\\\straddle\\\\config.toml","--env","production"],enabled=true}}',
  );
});

test('managed MCP --mcp-config JSON and Codex -c TOML survive Windows .cmd shims and paths with spaces', { skip }, () => {
  const dir = join(tempDir('mcp-cmd'), 'Program Files & Tools');
  mkdirSync(dir);
  const stub = argvStub(dir);
  const plainBin = join(dir, 'agent-plain.cmd');
  writeFileSync(plainBin, `@echo off\r\n"${process.execPath}" "%~dp0${basename(stub)}" %*\r\n`);
  const entry = join(dir, 'node_modules', 'agent', 'cli.js');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, readFileSync(stub));
  const shimBin = join(dir, 'agent.cmd');
  writeFileSync(shimBin, [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent\\cli.js" %*', '',
  ].join('\r\n'));
  const mcp = managedMcpServer(
    'C:\\Program Files\\Straddle CLI\\straddle.exe',
    'C:\\Users\\Jane Doe\\.config\\straddle\\config.toml',
    'production',
  );
  const expectedClaudeMcp = {
    mcpServers: {
      'straddle-api': {
        type: 'stdio',
        command: 'C:\\Program Files\\Straddle CLI\\straddle.exe',
        args: ['mcp', 'stdio', '--config', 'C:\\Users\\Jane Doe\\.config\\straddle\\config.toml', '--env', 'production'],
      },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  };
  const expectedCodexToml =
    'mcp_servers={"straddle-api"={command="C:\\\\Program Files\\\\Straddle CLI\\\\straddle.exe",args=["mcp","stdio","--config","C:\\\\Users\\\\Jane Doe\\\\.config\\\\straddle\\\\config.toml","--env","production"],enabled=true}}';
  const base = {
    skill: 'straddle-go-live',
    repo: dir,
    context: 'Straddle Wizard program: straddle-go-live. Start at straddle-go-live.',
    settingsPath: join(dir, 'settings.json'),
    pluginDir: join(dir, 'bundle dir'),
    resume: null,
    mcp,
  } as const;
  for (const client of ['claude', 'codex'] as const) {
    const cmd = launchCommand({ ...base, client });
    assert.match(cmd.args.at(-1)!, /\n/, `${client} prompt is multiline`);

    const flags = cmd.args.slice(0, -1);
    const plainPrepared = prepareCommand(plainBin, flags, process.env);
    assert.notEqual(plainPrepared.bin, process.execPath, `${client}: plain .cmd wrapper goes through cmd.exe`);
    const plainReceived = JSON.parse(execFileSync(plainPrepared.bin, plainPrepared.args, { ...plainPrepared.options, encoding: 'utf8' })) as string[];
    assert.deepEqual(plainReceived, flags, `${client} plain .cmd`);

    const shimPrepared = prepareCommand(shimBin, cmd.args, process.env);
    assert.equal(shimPrepared.bin, process.execPath, `${client}: npm .cmd shim runs through Node directly`);
    const shimReceived = JSON.parse(execFileSync(shimPrepared.bin, shimPrepared.args, { ...shimPrepared.options, encoding: 'utf8' })) as string[];
    assert.deepEqual(shimReceived, cmd.args, `${client} npm .cmd shim`);

    for (const [label, received] of [['plain .cmd', plainReceived], ['npm .cmd shim', shimReceived]] as const) {
      if (client === 'claude') {
        assert.deepEqual(received.slice(0, 2), ['--strict-mcp-config', '--mcp-config'], `${client} ${label}`);
        assert.deepEqual(JSON.parse(received[2]!), expectedClaudeMcp, `${client} ${label}`);
      } else {
        assert.equal(received[0], '-c', `${client} ${label}`);
        assert.equal(received[1], expectedCodexToml, `${client} ${label}`);
      }
    }
  }
});

test('Windows manualHandoff preserves PowerShell PATH quoting, readiness handoff line, and existing-session safety copy without leaking secrets', () => {
  const readiness = 'Straddle Wizard readiness: session=existing-session; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=acct_win_01; access=direct; cli_reachability=not-run; cli_auth=not-run; api_mcp=not-run; app_env=not-needed';
  const handoff = manualHandoff({
    client: 'claude',
    skill: 'straddle-setup',
    repo: "C:\\Users\\O'Neil\\my app",
    context: `Straddle Wizard program: straddle-setup. Start at straddle-setup.\n${readiness}\nSTRADDLE_API_KEY=sk_test_win_secret_999`,
    cliDir: "C:\\Program Files\\O'Neil\\straddle",
    platform: 'win32',
    sandbox: true,
  });
  assert.ok(handoff.prompt.includes(readiness));
  assert.doesNotMatch(handoff.prompt, /sk_test_win_secret_999/);
  assert.match(handoff.steps[0]!, /\$env:Path = 'C:\\Program Files\\O''Neil\\straddle;' \+ \$env:Path/);
  assert.match(handoff.steps[0]!, /\$env:STRADDLE_ENVIRONMENT = 'sandbox'/);
  assert.match(handoff.steps.join('\n'), /does not inherit Wizard's environment, PATH, or managed MCP/);
});
