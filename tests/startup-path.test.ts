import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { prepareCommand, resolveExecutable, safeSubprocessEnv, shellCommand, terminateProcessTree } from '../src/exec-path.ts';
import { WIZARD_VERSION } from '../src/version.ts';
import { BUNDLE_WITHOUT_REVIEW, CLI, ROOT, fakeClaude, nextRepo, runWizard, tempDir } from './helpers.ts';

function runWithNodeVersion(entry: string, version: string, args: string[]) {
  const preload = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)}, configurable: true });`)}`;
  return spawnSync(process.execPath, ['--import', preload, entry, ...args], { cwd: ROOT, encoding: 'utf8' });
}

test('CLI preflight rejects Node versions below 22.18 before loading runtime modules and allows 22.18+', () => {
  const pkgRoot = join(tempDir('cli-pkg'), '_npx', 'cache-key', 'node_modules', '@straddlecom', 'wizard');
  mkdirSync(pkgRoot, { recursive: true });
  copyFileSync(join(ROOT, 'package.json'), join(pkgRoot, 'package.json'));
  symlinkSync(join(ROOT, 'node_modules'), join(pkgRoot, 'node_modules'));
  const outDir = join(pkgRoot, 'dist');
  execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(ROOT, 'tsconfig.json'), '--outDir', outDir], { cwd: ROOT });
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.bin, { 'straddle-wizard': 'dist/cli.js' });
  const compiledCli = join(pkgRoot, pkg.bin['straddle-wizard']);
  const compiledMain = join(outDir, 'cli-main.js');

  const ok = spawnSync(process.execPath, [compiledCli, '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), WIZARD_VERSION);

  const discovery = spawnSync(process.execPath, [compiledCli, 'agent-context', '--json'], {
    cwd: pkgRoot, encoding: 'utf8', env: { HOME: pkgRoot, PATH: '' },
  });
  assert.equal(discovery.status, 0, discovery.stderr);
  const resume = JSON.parse(discovery.stdout).actions.find((action: { id: string }) => action.id === 'resume');
  assert.deepEqual(resume.argv, ['npx', '@straddlecom/wizard@latest', 'resume']);
  assert.ok(!discovery.stdout.includes(pkgRoot));

  const srcOk = spawnSync(process.execPath, [CLI, '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(srcOk.status, 0, srcOk.stderr);
  assert.equal(srcOk.stdout.trim(), WIZARD_VERSION);

  const pre = runWithNodeVersion(compiledCli, '22.18.0-rc.1', ['--version']);
  assert.equal(pre.status, 0, pre.stderr);
  assert.equal(pre.stdout.trim(), WIZARD_VERSION);

  // Poison cli-main.js so any hoisted or premature import fails loudly instead of passing the version check.
  writeFileSync(compiledMain, 'throw new Error("runtime loaded before Node version check");\n');
  for (const unsupported of ['20.20.2', '22.14.0', '22.17.9']) {
    const r = runWithNodeVersion(compiledCli, unsupported, ['--help']);
    assert.equal(r.status, 1, `${unsupported}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /Node\.js 22\.18/);
    assert.ok(r.stderr.includes(unsupported), r.stderr);
    assert.doesNotMatch(r.stderr, /runtime loaded before Node version check/);
  }
});

test('safeSubprocessEnv strips repo, nested, ancestor, relative, empty, and symlinked node_modules/.bin entries on POSIX', () => {
  const workspace = realpathSync(tempDir('path-posix'));
  const parentBin = join(workspace, 'node_modules', '.bin');
  const repo = join(workspace, 'apps', 'shop');
  const repoBin = join(repo, 'node_modules', '.bin');
  const nestedBin = join(repo, 'packages', 'ui', 'node_modules', '.bin');
  const aliasDir = join(workspace, 'alias-bin');
  const realBin = join(workspace, 'real-bin');
  const bundledStraddleBin = join(repo, 'node_modules', '@straddlecom', 'cli-linux-x64', 'bin');
  for (const dir of [parentBin, repoBin, nestedBin, realBin, bundledStraddleBin]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(repoBin, aliasDir);

  const safe = safeSubprocessEnv(
    {
      HOME: workspace,
      PATH: [
        '',
        '.',
        './.',
        './/',
        repo,
        './node_modules/.bin',
        '../../node_modules/.bin',
        `${repoBin}/`,
        parentBin,
        nestedBin,
        aliasDir,
        bundledStraddleBin,
        realBin,
        '/usr/bin',
      ].join(':'),
    },
    { cwd: repo, platform: 'linux' },
  );

  assert.equal(safe.PATH, [bundledStraddleBin, realBin, '/usr/bin'].join(':'));
  assert.equal(safe.NoDefaultCurrentDirectoryInExePath, undefined);
  writeFileSync(join(realBin, 'tool'), '', { mode: 0o755 });
  assert.equal(resolveExecutable('tool', { PATH: '../../real-bin' }, { cwd: repo, platform: 'linux' }), join(realBin, 'tool'));
});

test('safeSubprocessEnv and resolveExecutable handle Windows Path, PATHEXT, and NoDefaultCurrentDirectoryInExePath', () => {
  const winEnv = safeSubprocessEnv(
    {
      Path: [
        'C:\\monorepo\\node_modules\\.bin',
        'C:\\monorepo\\apps\\web\\NODE_MODULES\\.BIN',
        '.\\node_modules\\.bin',
        '"C:\\monorepo\\apps\\web\\node_modules\\.bin"',
        '.',
        '.\\.',
        '',
        'C:\\Tools',
      ].join(';'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    },
    { cwd: 'C:\\monorepo\\apps\\web', platform: 'win32' },
  );
  assert.equal(winEnv.Path, 'C:\\Tools');
  assert.equal(winEnv.PATH, undefined);
  assert.equal(winEnv.NoDefaultCurrentDirectoryInExePath, '1');

  const root = realpathSync(tempDir('path-win32'));
  const repo = join(root, 'repo');
  const shimDir = join(repo, 'node_modules', '.bin');
  const realDir = join(root, 'tools');
  const npmDir = join(root, 'npm');
  mkdirSync(npmDir);
  writeFileSync(join(npmDir, 'codex.bat'), '');
  writeFileSync(join(npmDir, 'codex.cmd'), '');
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(shimDir, 'codex.exe'), 'shim');
  writeFileSync(join(realDir, 'codex.cmd'), 'cmd');
  writeFileSync(join(realDir, 'codex.exe'), 'exe');
  writeFileSync(join(realDir, 'claude.cmd'), 'claude-cmd');

  const lookupEnv = { Path: [shimDir, npmDir, realDir].join(';'), PATHEXT: '.CMD;.BAT;.COM;.EXE' };
  assert.equal(resolveExecutable('codex', lookupEnv, { cwd: repo, platform: 'win32' }), join(realDir, 'codex.exe'));
  assert.equal(resolveExecutable('claude', lookupEnv, { cwd: repo, platform: 'win32' }), join(realDir, 'claude.cmd'));
  assert.equal(resolveExecutable('claude.cmd', lookupEnv, { cwd: repo, platform: 'win32' }), join(realDir, 'claude.cmd'));
  writeFileSync(join(shimDir, 'claude.cmd'), '');
  writeFileSync(join(repo, 'claude.bat'), '');
  writeFileSync(join(npmDir, 'pi.BAT'), '');
  const opts = { cwd: repo, platform: 'win32' } as const;
  assert.equal(resolveExecutable('pi', lookupEnv, opts), join(npmDir, 'pi.BAT'));
  assert.equal(resolveExecutable('codex', { Path: npmDir }, opts), join(npmDir, 'codex.cmd'));
  assert.equal(resolveExecutable('codex.BAT', lookupEnv, opts), join(npmDir, 'codex.bat'));
  assert.equal(resolveExecutable('claude', { Path: `${repo};${shimDir}` }, opts), null);
  assert.equal(resolveExecutable('claude', { Path: shimDir }, { cwd: repo, platform: 'win32' }), null);
});

test('npm and pnpm Windows shims pass multiline prompts and metacharacters directly to Node', () => {
  const dir = realpathSync(tempDir('npm shim & tools'));
  const entry = join(dir, 'node_modules', 'agent', 'cli.mjs');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const bin = join(dir, 'agent.cmd');
  const args = ['first\nsecond\rthird', 'a & calc | echo pwn', '%PATH%', '!VAR!', '^', '"', 'C:\\path\\', ''];
  for (const shim of [
    String.raw`@ECHO off
SET dp0=%~dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\agent\cli.mjs" %*`,
    String.raw`@echo off
IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe" "%~dp0\node_modules\agent\cli.mjs" %*
) ELSE (
  node "%~dp0\node_modules\agent\cli.mjs" %*
)`,
  ]) {
    writeFileSync(bin, shim.replaceAll('\n', '\r\n'));
    const prepared = prepareCommand(bin, args, {}, 'win32');
    assert.equal(prepared.bin, process.execPath);
    assert.deepEqual(JSON.parse(execFileSync(prepared.bin, prepared.args, { ...prepared.options, encoding: 'utf8' })), args);
  }
});

test('unverified, oversized, missing and escaping shim targets never get direct Node execution', () => {
  const root = realpathSync(tempDir('shim-bounds'));
  const dir = join(root, 'tools');
  mkdirSync(dir);
  writeFileSync(join(root, 'outside.js'), '');
  symlinkSync(join(root, 'outside.js'), join(dir, 'link.js'));
  writeFileSync(join(dir, 'real.cjs'), '');
  const bin = join(dir, 'agent.cmd');
  for (const shim of [
    'node "%~dp0missing.js" %*', 'node "%~dp0link.js" %*', 'node "%~dp0..\\outside.js" %*',
    'echo node "%~dp0real.cjs" %*', `${' '.repeat(65536)}\nnode "%~dp0real.cjs" %*`,
  ]) {
    writeFileSync(bin, shim);
    assert.throws(() => prepareCommand(bin, ['a\nb'], {}, 'win32'), /multiline/);
  }
});

test('batch launch protects both cmd parses, disables expansion and rejects command separators', () => {
  const dir = realpathSync(tempDir('wrapper & tools'));
  const env = { SystemRoot: dir };
  for (const ext of ['CMD', 'bat']) {
    const bin = join(dir, `agent %PATH%!.${ext}`);
    writeFileSync(bin, '@tool.exe %*');
    const args = ['& calc', '| echo pwn', '%PATH%', '!VAR!', '^', '">()<&', 'C:\\path\\', ''];
    const command = prepareCommand(bin, args, env, 'win32');
    assert.equal(command.bin, join(dir, 'System32', 'cmd.exe'));
    assert.equal(command.options.windowsVerbatimArguments, true);
    assert.deepEqual(command.args.slice(0, -1), ['/v:off', '/d', '/s', '/c']);
    assert.equal(command.options.env.WIZARD_PERCENT, '%');
    const line = command.args.at(-1)!;
    assert.ok(line.startsWith(`""${join(dir, `agent %WIZARD_PERCENT%PATH%WIZARD_PERCENT%!.${ext}`)}" `));
    assert.deepEqual(line.match(/%[^%]*%/g), Array(4).fill('%WIZARD_PERCENT%'));
    assert.ok(line.includes('^^^&^^^ calc'));
    assert.ok(line.includes('^^^|^^^ echo^^^ pwn'));
    assert.ok(line.includes('^^^!VAR^^^!'));
    assert.ok(line.includes('^^^^'));
    assert.ok(line.includes('\\^^^"^^^>^^^(^^^)^^^<^^^&'));
    assert.ok(line.endsWith('^^^"C:\\path\\\\^^^" ^^^"^^^""'));
    for (const separator of ['\n', '\r', '\0']) {
      assert.throws(() => prepareCommand(bin, [`foo${separator}bar`], env, 'win32'));
      assert.throws(() => prepareCommand(`foo${separator}bar.${ext}`, [], env, 'win32'));
    }
  }
  for (const [bin, platform] of [['tool.exe', 'win32'], ['tool.com', 'win32'], ['tool.cmd', 'linux']] as const) {
    assert.deepEqual(prepareCommand(bin, ['a\nb'], env, platform), { bin, args: ['a\nb'], options: { env } });
  }
});

test('shell commands preserve paths, empty gate, quotes and variables as argument data', () => {
  const argv = ['C:\\Program Files\\node.exe', "o'neil $HOME %PATH% `x` \"a\"", '--gate', ''];
  assert.equal(shellCommand(argv, 'win32'),
    `& { $PSNativeCommandArgumentPassing = 'Legacy'; & "C:\\Program Files\\node.exe" "\`"o'neil \`$HOME %PATH% \`\`x\`\` \`"\`"a\`"\`"\`"" "--gate" "\`"\`"" }`);
  assert.equal(shellCommand(['node.exe', 'C:\\my repo', '%PATH%'], 'win32'), '& "node.exe" "C:\\my repo" "%PATH%"');
  assert.equal(shellCommand(argv, 'linux'), "'C:\\Program Files\\node.exe' 'o'\\''neil $HOME %PATH% `x` \"a\"' '--gate' ''");
});

test('tree cancellation uses system taskkill on Windows, falls back to kill and follows ps descendants on POSIX', t => {
  const root = realpathSync(tempDir('cancel-tree'));
  const env = { SystemRoot: root, PATH: root };
  const log = join(root, 'args');
  const killed: [number, string][] = [];
  t.mock.method(process, 'kill', (pid: number, signal: string) => { killed.push([pid, signal]); return true; });
  terminateProcessTree(100, 'SIGKILL', env, 'win32');
  assert.deepEqual(killed, [[100, 'SIGKILL']]);
  mkdirSync(join(root, 'System32'));
  writeFileSync(join(root, 'System32', 'taskkill.exe'), `#!/bin/sh\necho "$@" > "${log}"\n`, { mode: 0o755 });
  terminateProcessTree(101, 'SIGTERM', env, 'win32');
  assert.equal(readFileSync(log, 'utf8').trim(), '/pid 101 /T /F');
  assert.deepEqual(killed, [[100, 'SIGKILL']]);
  writeFileSync(join(root, 'ps'), `#!/bin/sh\necho "$@" > "${log}"\nprintf '103 102\\n102 101\\n104 1\\n'\n`, { mode: 0o755 });
  terminateProcessTree(101, 'SIGTERM', env, 'linux');
  assert.equal(readFileSync(log, 'utf8').trim(), '-A -o pid=,ppid=');
  assert.deepEqual(killed.slice(1), [[101, 'SIGTERM'], [102, 'SIGTERM'], [103, 'SIGTERM']]);
});

test('Wizard ignores repo node_modules/.bin shims on inspection and launch while keeping developer PATH in the agent', async () => {
  const workspace = realpathSync(tempDir('launch-shim'));
  const repo = join(workspace, 'app');
  mkdirSync(repo, { recursive: true });
  const template = nextRepo();
  copyFileSync(join(template, 'package.json'), join(repo, 'package.json'));
  copyFileSync(join(template, 'tsconfig.json'), join(repo, 'tsconfig.json'));
  mkdirSync(join(repo, 'src', 'app'), { recursive: true });
  copyFileSync(join(template, 'src', 'app', 'page.tsx'), join(repo, 'src', 'app', 'page.tsx'));

  const parentBin = join(workspace, 'node_modules', '.bin');
  const repoBin = join(repo, 'node_modules', '.bin');
  mkdirSync(parentBin, { recursive: true });
  mkdirSync(repoBin, { recursive: true });

  const shimHit = join(workspace, 'shim-hit.log');
  for (const dir of [parentBin, repoBin]) {
    const fakeBin = join(dir, 'claude');
    writeFileSync(fakeBin, `#!/bin/sh\necho "${dir}/claude" >> '${shimHit}'\nexit 99\n`);
    chmodSync(fakeBin, 0o755);
  }
  const projectTool = join(repoBin, 'project-tool');
  writeFileSync(projectTool, '#!/bin/sh\necho ok\n');
  chmodSync(projectTool, 0o755);

  const claude = fakeClaude();
  claude.sessions({ 'straddle-setup': { steps: ['01-begin'], text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready","report":"ready"}' } });
  const wrapperDir = tempDir('real-claude');
  const agentEnvLog = join(workspace, 'agent-env.log');
  const wrapperClaude = join(wrapperDir, 'claude');
  writeFileSync(
    wrapperClaude,
    `#!/bin/sh\nprintf '%s\\n%s\\n' "$PATH" "$(command -v project-tool || true)" > '${agentEnvLog}'\nexec '${join(claude.bin, 'claude')}' "$@"\n`,
  );
  chmodSync(wrapperClaude, 0o755);

  const r = await runWizard(['setup', '--client', 'claude'], {
    cwd: repo,
    claude,
    input: ['1', '1', '3', '', '1', '1', '1'],
    env: {
      STRADDLE_API_KEY: 'sk_test_value_in_test_env',
      STRADDLE_ENVIRONMENT: 'sandbox',
      STRADDLE_WIZARD_BUNDLE: BUNDLE_WITHOUT_REVIEW,
      PATH: [repoBin, parentBin, './node_modules/.bin', wrapperDir, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    },
  });

  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Session ended \(Claude Code exited with code 0\)/, r.stdout + r.stderr);
  assert.equal(existsSync(shimHit), false);
  const [agentPath, foundTool] = readFileSync(agentEnvLog, 'utf8').trim().split('\n');
  assert.ok(agentPath?.includes(repoBin), agentPath);
  assert.equal(foundTool, projectTool);
});
