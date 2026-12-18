// The Straddle CLI the Wizard installs with itself, seen from inside a launched session (the scripted Claude Code in
// tests/fixtures/fake-claude.mjs) and from the status command.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { sessionEnv } from '../src/straddle-cli.ts';
import { Prompter } from '../src/ui.ts';
import { ROOT, SKILLS_SOURCE, fakeClaude, nextRepo, readReceipt, runWizard, tempDir, writeFiles } from './helpers.ts';

const CONFIGURED = { STRADDLE_API_KEY: 'sk_test_value_in_test_env', STRADDLE_ENVIRONMENT: 'sandbox' };
const AUTO_START = ['1', '1', '3', '1', '1'];
const SETUP_SESSION = { 'straddle-setup': { steps: ['01-begin'], text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready","report":"ready"}' } };

const TARGET = `${process.platform}-${process.arch}`;

// A copy of this Wizard installed in `root` with a fixture @straddlecom/cli whose resolver answers the path of a stub
// `straddle` in this platform's package, or null as when npm skipped that optional package; or with no @straddlecom/cli.
function wizardInstall(layout: 'platform package' | 'no platform package' | 'no package', root: string): { cli: string; binary: string } {
  mkdirSync(join(root, 'node_modules', '@straddlecom'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
  cpSync(join(ROOT, 'src'), join(root, 'src'), { recursive: true });
  for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
    if (entry !== '@straddlecom') symlinkSync(join(ROOT, 'node_modules', entry), join(root, 'node_modules', entry));
  }
  const binary = join(root, 'node_modules', '@straddlecom', `cli-${TARGET}`, 'bin', 'straddle');
  if (layout !== 'no package') {
    writeFiles(join(root, 'node_modules', '@straddlecom', 'cli'), {
      'package.json': JSON.stringify({ name: '@straddlecom/cli', version: '1.0.4', exports: { '.': './resolve.js', './resolve': './resolve.js', './package.json': './package.json' } }),
      'resolve.js': `module.exports = { binaryPath: () => ${layout === 'platform package' ? JSON.stringify(binary) : 'null'} };\n`,
    });
  }
  if (layout === 'platform package') {
    writeFiles(root, { [binary.slice(root.length + 1)]: '#!/bin/sh\necho "straddle 1.0.4"\n' });
    chmodSync(binary, 0o755);
  }
  return { cli: join(root, 'src', 'cli.ts'), binary };
}

test('a launched Claude Code session runs `straddle` from the Wizard\'s platform package, and status names that binary and version', async () => {
  const { cli, binary } = wizardInstall('platform package', realpathSync(tempDir('install')));
  const repo = nextRepo();
  const claude = fakeClaude();
  claude.sessions(SETUP_SESSION);

  const r = await runWizard(['setup', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: AUTO_START, cli });
  const status = await runWizard(['status'], { cwd: repo, env: CONFIGURED, cli });

  assert.match(r.stdout, /Session ended \(Claude Code exited with code 0\)/, r.stdout + r.stderr);
  assert.equal(readFileSync(join(claude.state, 'straddle.txt'), 'utf8'), `${binary}\nstraddle 1.0.4\n`);
  assert.ok(r.stdout.includes(`Straddle CLI      straddle 1.0.4 at ${binary}, first on PATH in the agent session\n`), r.stdout);
  assert.ok(status.stdout.includes(`  Straddle CLI   straddle 1.0.4 at ${binary}, first on PATH in the agent session\n`), status.stdout);
});

test('the session PATH change touches only the variable the platform reads: `PATH` on macOS and Linux, Windows\' own `Path`', () => {
  const posix = { kind: 'bundled', dir: '/w/cli-darwin-arm64/bin', path: '/w/cli-darwin-arm64/bin/straddle', version: '1.0.4' } as const;
  const windows = { kind: 'bundled', dir: 'C:\\w\\cli-win32-x64\\bin', path: 'C:\\w\\cli-win32-x64\\bin\\straddle.exe', version: '1.0.4' } as const;

  assert.deepEqual(sessionEnv({ Path: '/custom', PATH: '/usr/bin' }, posix, 'darwin'), { Path: '/custom', PATH: '/w/cli-darwin-arm64/bin:/usr/bin' });
  assert.deepEqual(sessionEnv({ Path: '/custom', PATH: '/usr/bin' }, posix, 'linux'), { Path: '/custom', PATH: '/w/cli-darwin-arm64/bin:/usr/bin' });
  assert.deepEqual(sessionEnv({ Path: 'C:\\Windows', HOME: 'C:\\h' }, windows, 'win32'), { Path: 'C:\\w\\cli-win32-x64\\bin;C:\\Windows', HOME: 'C:\\h' });
});

// npx keeps its install in <npm cache>/_npx/<hash>, so the fix there names that directory to delete.
for (const layout of ['no platform package', 'no package'] as const) {
  test(`${layout}: readiness and status say the CLI is missing with the fix, and the session still runs, with no \`straddle\` added to its PATH`, async () => {
    const root = layout === 'no platform package' ? join(realpathSync(tempDir('npm-cache')), '_npx', '0a1b2c3d4e5f6789') : realpathSync(tempDir('install'));
    const { cli } = wizardInstall(layout, root);
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(SETUP_SESSION);
    const missing = layout === 'no platform package'
      ? `not available: the Straddle CLI binary for ${TARGET} isn't installed (npm skipped the optional platform package @straddlecom/cli-${TARGET}). To fix it, delete ${root} (npx's cached install of the Wizard) and run it with npx again with \`--include=optional\` (and without \`--omit=optional\`). To check the standalone CLI separately, run \`npx @straddlecom/cli --version\`. Until then the skills use a \`straddle\` on your PATH, or the Straddle SDK\n`
      : "not available: @straddlecom/cli 1.0.4 or later isn't installed with the Wizard. To fix it, reinstall the Wizard with `--include=optional` (and without `--omit=optional`). To check the standalone CLI separately, run `npx @straddlecom/cli --version`. Until then the skills use a `straddle` on your PATH, or the Straddle SDK\n";
    const r = await runWizard(['setup', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: AUTO_START, cli });
    const status = await runWizard(['status'], { cwd: repo, env: CONFIGURED, cli });

    assert.ok(r.stdout.includes(`Straddle CLI      ${missing}`), r.stdout + r.stderr);
    assert.match(r.stdout, /Session ended \(Claude Code exited with code 0\)/);
    assert.equal(readFileSync(join(claude.state, 'straddle.txt'), 'utf8'), '');
    assert.equal(status.code, 0);
    assert.ok(status.stdout.includes(`  Straddle CLI   ${missing}`), status.stdout);
  });
}

test('managed Claude launch needs a working saved slot and respects shell overrides', async () => {
  const root = realpathSync(tempDir('managed-cli'));
  const { cli, binary } = wizardInstall('platform package', root);
  writeFiles(root, {
    [binary.slice(root.length + 1)]: `#!/bin/sh
case "$1 $2" in
  "--version ") echo 'straddle 1.4.0' ;;
  "auth status") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio") [ "$LEGACY_LOGIN" != 1 ] || exit 4 ;;
  *) exit 1 ;;
esac
` });
  chmodSync(binary, 0o755);
  for (const env of [{}, { LEGACY_LOGIN: '1' }, CONFIGURED, { ...CONFIGURED, STRADDLE_BASE_URL: 'http://localhost:8000' }]) {
    const cwd = nextRepo();
    const home = tempDir('managed-home');
    const claude = fakeClaude();
    claude.sessions(SETUP_SESSION);
    const result = await runWizard(['setup', '--client', 'claude'], {
      cli, cwd, claude, env: { HOME: home, ...env }, input: AUTO_START,
    });
    const launch = claude.calls().find(call => call.includes('--settings'));
    assert.ok(launch, result.stdout + result.stderr);
    const args: string[] = JSON.parse(launch);
    if ('LEGACY_LOGIN' in env || 'STRADDLE_API_KEY' in env) {
      assert.ok(!args.includes('--mcp-config'));
    } else {
      assert.ok(args.includes('--mcp-config'));
      assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers['straddle-api'], {
        type: 'stdio', command: binary, args: ['mcp', 'stdio', '--config', join(home, '.config', 'straddle', 'config.toml')],
      });
    }
    assert.equal(JSON.parse(readFileSync(join(claude.state, 'sandbox.json'), 'utf8')).keyPresent, 'STRADDLE_API_KEY' in env);
    assert.doesNotMatch(launch, /sk_test_value_in_test_env/);
  }
});

test('one readiness screen never reports managed MCP as both available and unavailable', async () => {
  const root = realpathSync(tempDir('managed-cli-capability'));
  const { cli, binary } = wizardInstall('platform package', root);
  writeFiles(root, {
    [binary.slice(root.length + 1)]: `#!/bin/sh
case "$1 $2 $3" in
  "--version  ") echo 'straddle dev' ;;
  "auth status --json") echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio --help") [ ! -f "$HOME/probed" ] || exit 2; touch "$HOME/probed"; echo 'Usage: straddle mcp stdio [flags]' ;;
  "mcp stdio --config") exit 0 ;;
  *) exit 1 ;;
esac
`,
  });
  chmodSync(binary, 0o755);
  const claude = fakeClaude();
  claude.sessions(SETUP_SESSION);
  const result = await runWizard(['setup', '--client', 'claude'], {
    cli, cwd: nextRepo(), claude, env: { HOME: tempDir('managed-home') }, input: AUTO_START,
  });
  assert.match(result.stdout, /API MCP\s+Managed by Wizard/);
  assert.doesNotMatch(result.stdout, /Managed MCP\s+Unavailable/);
});

test('cliStore parses workspace metadata, runs interactive auth login, and maps auth write-env with secret redaction via bundled stub CLI', () => {
  const root = realpathSync(tempDir('cli-store-stub'));
  const { binary } = wizardInstall('platform package', root);
  const stateDir = tempDir('cli-stub-state');
  const stubScript = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "straddle 1.4.0"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
    `  if [ -f "${stateDir}/authed" ]; then`,
    '    echo \'{"authenticated":true,"verified":false,"source":"config","environment":"sandbox","environments_configured":["sandbox"],"workspace":{"business_name":"Stub Corp","workspace_type":"marketplace","organization_id":null,"account_id":null,"platform_id":"plat_stub_1"}}\'',
    '    exit 0',
    '  fi',
    '  echo \'{"authenticated":false,"verified":false,"source":"","environment":"sandbox","environments_configured":[]}\'',
    '  exit 4',
    'fi',
    'if [ "$1" = "auth" ] && [ "$2" = "login" ]; then',
    '  if [ "$3" = "--help" ]; then echo "Usage: straddle auth login [flags]"; exit 0; fi',
    `  if [ "$STUB_LOGIN_MODE" = "cancel" ]; then exit 130; fi`,
    `  if [ "$STUB_LOGIN_MODE" = "fail" ]; then exit 4; fi`,
    `  touch "${stateDir}/authed"`,
    '  exit 0',
    'fi',
    'if [ "$1" = "auth" ] && [ "$2" = "write-env" ]; then',
    '  if [ "$STUB_WRITE_MODE" = "already" ]; then echo \'{"written":false,"path":"/tmp/.env.local","keys":["STRADDLE_ENVIRONMENT","STRADDLE_API_KEY"],"reason":"already_set"}\'; exit 0; fi',
    '  if [ "$STUB_WRITE_MODE" = "err" ]; then echo "Error: refused sk_test_secret_1234567890abcdef" >&2; exit 10; fi',
    '  echo \'{"written":true,"path":"/tmp/.env.local","keys":["STRADDLE_ENVIRONMENT","STRADDLE_API_KEY"]}\'',
    '  exit 0',
    'fi',
    'exit 1',
  ].join('\n');
  writeFiles(root, { [binary.slice(root.length + 1)]: `${stubScript}\n` });
  chmodSync(binary, 0o755);

  const repo = nextRepo();
  const home = tempDir('cli-stub-home');
  const probe = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { cliStore } from ${JSON.stringify(join(root, 'src', 'sandbox.ts'))};
    const repo = ${JSON.stringify(repo)};
    const home = ${JSON.stringify(home)};
    const initial = cliStore(repo, { HOME: home });
    assert.equal(initial.present, false);
    assert.deepEqual(initial.environmentsConfigured, []);
    assert.equal(initial.login?.().kind, 'authenticated');
    const after = cliStore(repo, { HOME: home });
    assert.equal(after.present, true);
    assert.deepEqual(after.workspace, {
      business_name: 'Stub Corp',
      workspace_type: 'marketplace',
      organization_id: null,
      account_id: null,
      platform_id: 'plat_stub_1',
    });
    assert.deepEqual(after.environmentsConfigured, ['sandbox']);
    assert.equal(after.writeEnv?.('.env.local').kind, 'written');
    const already = cliStore(repo, { HOME: home, STUB_WRITE_MODE: 'already' }).writeEnv?.('.env.local');
    assert.equal(already?.kind, 'already_set');
    const failed = cliStore(repo, { HOME: home, STUB_WRITE_MODE: 'err' }).writeEnv?.('.env.local');
    assert.equal(failed?.kind, 'failed');
    assert.doesNotMatch(failed.reason, /sk_test_secret_1234567890abcdef/);
    const cancelled = cliStore(repo, { HOME: home, STUB_LOGIN_MODE: 'cancel' }).login?.();
    assert.equal(cancelled?.kind, 'cancelled');
    `,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
});

test('a combined Setup through Test journey writes only on consent and retries a failed write on resume', {
  skip: !process.env.STRADDLE_REAL_CLI_BINARY,
}, async () => {
  const root = realpathSync(tempDir('env-write-install'));
  wizardInstall('no package', root);
  const binary = process.env.STRADDLE_REAL_CLI_BINARY!;
  writeFiles(join(root, 'node_modules', '@straddlecom', 'cli'), {
    'resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(binary)} };`,
  });
  const { start, resume } = await import(join(root, 'src', 'journey.ts'));
  const env = { HOME: tempDir('env-write-home'), PATH: '/usr/bin:/bin', STRADDLE_WIZARD_OFFLINE: '1' };
  const key = 'sk_test_env_write_fixture';
  assert.equal(spawnSync(binary, ['auth', 'set-token', '--stdin'], { env, input: key }).status, 0);
  for (const choice of ['skip', 'write', 'retry']) {
    const repo = nextRepo();
    const file = join(repo, '.env.local');
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    writeFiles(repo, { '.gitignore': choice === 'retry' ? '' : '.env.local\n' });
    const run = async (again: boolean) => {
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
      let text = '';
      output.on('data', chunk => { text += chunk; });
      input.end(again ? '1\n1\n2\n' : `1\n1\n3\n${choice === 'skip' ? '2' : '1'}\n2\n`);
      const opts = { repo, env, io: new Prompter(input, output, true), client: 'claude', mode: 'manual', exclude: [], bundlePath: SKILLS_SOURCE, offerLog: false };
      const code = await (again ? resume(opts) : start('integration', opts));
      assert.equal(code, 0, text);
      assert.match(text, /Write Sandbox credentials to \.env\.local/);
      assert.ok(!(text + JSON.stringify(readReceipt(repo))).includes(key));
    };
    await run(false);
    if (choice === 'retry') {
      assert.equal(existsSync(file), false);
      writeFiles(repo, { '.gitignore': '.env.local\n' });
      await run(true);
    }
    if (choice === 'skip') assert.equal(existsSync(file), false);
    else {
      const content = readFileSync(file, 'utf8');
      assert.match(content, /STRADDLE_ENVIRONMENT=sandbox/);
      assert.ok(content.includes(`STRADDLE_API_KEY=${key}`));
    }
  }
});

test('real merged straddle-cli binary: auth status/set-token/login --no-input/write-env/mcp stdio end-to-end', {
  skip: !process.env.STRADDLE_REAL_CLI_BINARY,
}, () => {
  const realBinary = process.env.STRADDLE_REAL_CLI_BINARY!;
  const root = realpathSync(tempDir('real-cli-e2e'));
  wizardInstall('no package', root);
  mkdirSync(join(root, 'node_modules', '@straddlecom', 'cli'), { recursive: true });
  writeFiles(join(root, 'node_modules', '@straddlecom', 'cli'), {
    'package.json': JSON.stringify({ name: '@straddlecom/cli', version: '1.4.0', exports: { '.': './resolve.js', './resolve': './resolve.js', './package.json': './package.json' } }),
    'resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(realBinary)} };\n`,
  });

  const repo = realpathSync(tempDir('real-cli-repo'));
  writeFiles(repo, {
    'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    '.gitignore': '.env.local\n',
  });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const home = realpathSync(tempDir('real-cli-home'));
  const configPath = join(home, '.config', 'straddle', 'config.toml');
  const platformPath = join(home, '.config', 'straddle', 'platform.toml');
  const secret = 'sk_test_real_binary_e2e_fixture_secret_98765';

  // 1. auth login --no-input exits 4 immediately with STRADDLE_API_KEY hint.
  const loginNi = spawnSync(realBinary, ['auth', 'login', '--no-input', '--config', configPath], {
    env: { HOME: home, STRADDLE_ENVIRONMENT: 'sandbox' },
    encoding: 'utf8',
  });
  assert.equal(loginNi.status, 4, loginNi.stdout + loginNi.stderr);
  assert.match(loginNi.stdout + loginNi.stderr, /STRADDLE_API_KEY/);

  // 2. mcp stdio with empty config exits 4 immediately before reading stdin.
  const mcpEmpty = spawnSync(realBinary, ['mcp', 'stdio', '--config', configPath], {
    env: { HOME: home },
    input: '',
    encoding: 'utf8',
  });
  assert.equal(mcpEmpty.status, 4, mcpEmpty.stdout + mcpEmpty.stderr);

  // 3. Drive Wizard's real cliStore() and writeSandboxEnv() against the real binary.
  const probe = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { cliStore, writeSandboxEnv } from ${JSON.stringify(join(root, 'src', 'sandbox.ts'))};
    const repo = ${JSON.stringify(repo)};
    const home = ${JSON.stringify(home)};
    const secret = ${JSON.stringify(secret)};

    const before = cliStore(repo, { HOME: home });
    assert.equal(before.present, false);
    assert.equal(before.save?.(secret), true);

    // Write non-secret workspace metadata into platform.toml as auth login does.
    mkdirSync(join(home, '.config', 'straddle'), { recursive: true });
    writeFileSync(${JSON.stringify(platformPath)}, [
      'integration_type = "saas"',
      '[workspace]',
      'business_name = "Real Binary Co"',
      'workspace_type = "saas"',
      'platform_id = "plat_real_01"',
      '',
    ].join('\\n'));

    const after = cliStore(repo, { HOME: home });
    assert.equal(after.present, true);
    assert.deepEqual(after.environmentsConfigured, ['sandbox']);
    assert.deepEqual(after.workspace, {
      business_name: 'Real Binary Co',
      workspace_type: 'saas',
      organization_id: null,
      account_id: null,
      platform_id: 'plat_real_01',
    });

    // First write-env writes .env.local; second write-env is idempotent already_set.
    const envWithPath = { HOME: home, PATH: process.env.PATH };
    const first = writeSandboxEnv(repo, '.env.local', envWithPath, process.platform, 'sandbox');
    assert.equal(first.kind, 'written', JSON.stringify(first));
    const writtenContent = readFileSync(join(repo, '.env.local'), 'utf8');
    assert.match(writtenContent, /STRADDLE_ENVIRONMENT=sandbox/);
    assert.match(writtenContent, new RegExp(secret));

    const second = writeSandboxEnv(repo, '.env.local', envWithPath, process.platform, 'sandbox');
    assert.equal(second.kind, 'already_set', JSON.stringify(second));

    // Unignored file fails closed; Production refuses before invoking CLI.
    const unignored = writeSandboxEnv(repo, '.env.unignored', envWithPath, process.platform, 'sandbox');
    assert.equal(unignored.kind, 'failed');
    assert.doesNotMatch(unignored.reason, new RegExp(secret));

    const prod = writeSandboxEnv(repo, '.env.local', envWithPath, process.platform, 'production');
    assert.equal(prod.kind, 'failed');
    `,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);

  // 4. mcp stdio with saved sandbox slot starts cleanly and exits 0 on stdin EOF!
  const mcpSaved = spawnSync(realBinary, ['mcp', 'stdio', '--config', configPath], {
    env: { HOME: home },
    input: '',
    encoding: 'utf8',
  });
  assert.equal(mcpSaved.status, 0, mcpSaved.stdout + mcpSaved.stderr);
  assert.doesNotMatch(mcpSaved.stdout + mcpSaved.stderr, new RegExp(secret));

  // 5. mcp stdio --env production with ONLY sandbox slot saved fails closed with exit 4!
  const mcpProdMissing = spawnSync(realBinary, ['mcp', 'stdio', '--env', 'production', '--config', configPath], {
    env: { HOME: home },
    input: '',
    encoding: 'utf8',
  });
  assert.equal(mcpProdMissing.status, 4, mcpProdMissing.stdout + mcpProdMissing.stderr);
  assert.doesNotMatch(mcpProdMissing.stdout + mcpProdMissing.stderr, new RegExp(secret));
});
