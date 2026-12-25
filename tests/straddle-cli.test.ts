// The Straddle CLI the Wizard installs with itself, seen from inside a launched session (the scripted Claude Code in
// tests/fixtures/fake-claude.mjs) and from the status command.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { saveAgentPreference } from '../src/agent-choice.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { sessionEnv } from '../src/straddle-cli.ts';
import { Prompter } from '../src/ui.ts';
import { ROOT, SKILLS_PLUGIN_VERSION, SKILLS_SOURCE, fakeClaude, nextRepo, readReceipt, releaseServer, runWizard, tempDir, writeFiles } from './helpers.ts';
import { canRunTuiTests, fullTerminal } from './tui-frame.ts';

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

test('cliStore reads agent-context from the saved config and falls back only for older CLI commands', async () => {
  const root = realpathSync(tempDir('cli-context'));
  const { binary } = wizardInstall('platform package', root);
  writeFiles(root, {
    [binary.slice(root.length + 1)]: `#!${process.execPath}
import { readFileSync } from 'node:fs';
const [cmd, flag, config] = process.argv.slice(2);
if (cmd === '--version') console.log('straddle 1.4.0');
else if (cmd === 'auth' && flag === 'status') {
  console.log(JSON.stringify({ authenticated: true, environment: 'sandbox', environments_configured: ['sandbox'],
    workspace: { business_name: 'Example', workspace_type: 'saas', platform_id: 'plat_saved' } }));
} else if (cmd === 'agent-context' && flag === '--config') {
  if (process.env.STRADDLE_API_KEY || process.env.STRADDLE_ENVIRONMENT !== 'sandbox') process.exit(2);
  const saved = /base_url = "([^"]+)"/.exec(readFileSync(config, 'utf8'))[1];
  const runtime_context = { environment: process.env.STRADDLE_BASE_URL || saved, integration_type: 'saas', acting_account: 'acct_saved' };
  console.log(JSON.stringify({ catalog: 'x'.repeat(process.env.OVERSIZED ? 600000 : 120000), runtime_context }));
  if (process.env.OLDER_CLI) process.exitCode = 1;
} else process.exit(1);
` });
  const { cliStore } = await import(join(root, 'src', 'sandbox.ts')) as typeof import('../src/sandbox.ts');
  const repo = nextRepo();
  const home = realpathSync(tempDir('cli-context-home'));
  writeFiles(home, { '.config/straddle/config.toml': 'base_url = "https://production.straddle.com"\n' });
  const env = {
    HOME: home, USERPROFILE: home, STRADDLE_ENVIRONMENT: 'production',
    STRADDLE_API_KEY: 'sk_test_shell', STRADDLE_BASE_URL: 'https://sandbox.straddle.com',
  };
  const saved = cliStore(repo, env);
  assert.deepEqual(saved.runtimeContext, {
    environment: 'https://production.straddle.com', integrationType: 'saas', actingAccount: 'acct_saved',
  });
  const older = cliStore(repo, { ...env, OLDER_CLI: '1' });
  assert.equal(older.present, true);
  assert.equal(older.workspace?.platform_id, 'plat_saved');
  assert.equal(older.runtimeContext, undefined);
  const oversized = cliStore(repo, { ...env, OVERSIZED: '1' });
  assert.ok(oversized.runtimeContext?.error);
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
      if (choice === 'write') {
        renameSync(file, join(repo, '.env.moved'));
        await run(true);
        assert.ok(readFileSync(file, 'utf8').includes(`STRADDLE_API_KEY=${key}`));
      }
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

function readinessInstall() {
  const root = realpathSync(tempDir('e2e-readiness-cli'));
  const { cli, binary } = wizardInstall('platform package', root);
  const stateDir = tempDir('e2e-readiness-state');
  const probeLog = join(stateDir, 'probes.log');
  const stubScript = `#!/bin/sh
echo "$*" >> "${probeLog}"
if [ "$1" = "--version" ]; then echo "straddle 1.4.0"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo 'environment = "sandbox"' > "$HOME/.config/straddle/config.toml"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  SCOPE_ID="\${STUB_PLATFORM_ID:-plat_e2e_01}"
  echo "{\\"authenticated\\":true,\\"verified\\":false,\\"source\\":\\"config\\",\\"environment\\":\\"sandbox\\",\\"environments_configured\\":[\\"sandbox\\"],\\"workspace\\":{\\"business_name\\":\\"E2E Co\\",\\"workspace_type\\":\\"saas\\",\\"organization_id\\":null,\\"account_id\\":null,\\"platform_id\\":\\"\${SCOPE_ID}\\"}}"
  exit 0
fi
if [ "$1" = "agent-context" ] && [ -s "$HOME/.config/straddle/platform.toml" ]; then
  echo '{"runtime_context":{"integration_type":"saas","acting_account":"acct_embed_e2e_1"}}'
  exit 0
fi
if [ "$1" = "agent-context" ] && [ -n "$STUB_MCP_FAILURE" ]; then
  echo '{"runtime_context":{"integration_type":"saas"}}'
  exit 0
fi
if [ "$1" = "doctor" ]; then
  if [ "$2" = "--help" ]; then echo "Usage: straddle doctor [flags]"; exit 0; fi
  echo '{"base_url":"https://sandbox.straddle.com","api":"reachable (12ms)","auth":"configured","environment_conflict":false}'
  exit 0
fi
if [ "$1" = "accounts" ] && [ "$2" = "list" ]; then
  if [ "\${STUB_REVOKED:-0}" = "1" ]; then
    echo "Error: HTTP 401 unauthorized: API key revoked" >&2
    exit 4
  fi
  echo '{"meta":{"source":"live"},"results":{"data":[{"id":"acct_embed_e2e_1"}]}}'
  exit 0
fi
if [ "$1" = "mcp" ] && [ "$2" = "stdio" ]; then
  if [ "$3" = "--help" ]; then echo "Usage: straddle mcp stdio [flags]"; exit 0; fi
  exec "${process.execPath}" -e '
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }));
      } else if (req.method === "tools/list") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "straddle_get_account_context" }] } }));
      } else if (req.method === "tools/call") {
        require("node:fs").appendFileSync("${probeLog}", "MCP read\\n");
        if (process.env.STUB_MCP_FAILURE === "hang") return;
        if (process.env.STUB_MCP_FAILURE) {
          if (process.env.STUB_MCP_FAILURE === "rotate") {
            require("node:fs").utimesSync(process.env.HOME + "/.config/straddle/config.toml", 1, 1);
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "HTTP 503 service unavailable" } }));
          return;
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: JSON.stringify({ environment: "sandbox", accountsPageSize: 1, accounts: [{ id: "acct_embed_e2e_1" }] }) }] } }));
      }
    });
  '
fi
exit 1
`;
  writeFiles(root, { [binary.slice(root.length + 1)]: stubScript });
  chmodSync(binary, 0o755);

  const home = tempDir('e2e-readiness-home');
  writeFiles(home, { '.config/straddle/config.toml': 'environment = "sandbox"\n' });
  const cwd = nextRepo();
  const claude = fakeClaude();
  claude.sessions(SETUP_SESSION);

  const baseEnv = {
    HOME: home,
    USERPROFILE: home,
    STRADDLE_WIZARD_OFFLINE: '0',
  };
  const reads = () => readFileSync(probeLog, 'utf8').split('\n').filter(line =>
    line.startsWith('doctor --json') || line.startsWith('accounts list ') || line === 'MCP read');
  return { root, cli, home, cwd, claude, baseEnv, reads };
}

test('zero-MCP Setup completes with verified CLI and no managed servers or sign-in prompt', async () => {
  const { cli, cwd, claude, baseEnv, reads } = readinessInstall();
  claude.sessions({
    'straddle-setup': {
      writes: [{ path: 'straddle-setup.md', content: '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\nSetup result: ready_with_warnings\n' }],
      text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready_with_warnings","report":"straddle-setup.md"}',
    },
  });
  const result = await runWizard(['setup', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cli, cwd, claude, env: { ...baseEnv, STUB_MCP_FAILURE: 'unavailable' }, input: ['1', '1', '1'],
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Managed API MCP unavailable \(HTTP 503 service unavailable\)\. Continuing with verified CLI/);
  assert.match(result.stdout, /Managed MCP\s+Unavailable \(HTTP 503/);
  assert.match(result.stdout, /API MCP\s+Unavailable \(optional; continuing with verified CLI\)/);
  assert.doesNotMatch(result.stdout, /sign in|auth login|reconnect Sandbox/i);
  assert.equal(reads().filter(line => line === 'MCP read').length, 1);
  const launch = claude.calls().find(call => call.includes('--settings'));
  assert.ok(launch);
  assert.doesNotMatch(launch, /--(?:strict-)?mcp-config|mcpServers|"stdio"/);
  assert.match(launch, /Straddle Wizard readiness: .*cli_auth=passed; api_mcp=unavailable/);
  const saved = readReceipt(cwd);
  assert.equal(saved.sessions[0]?.managedMcp, false);
  assert.equal(saved.state, 'completed');
});

test('Workspace carries an optional MCP failure through launch without repeating consent', async () => {
  const { root, cwd, claude, baseEnv, reads } = readinessInstall();
  const { Workspace } = await import(join(root, 'src', 'preview.ts')) as typeof import('../src/preview.ts');
  const { start } = await import(join(root, 'src', 'journey.ts')) as typeof import('../src/journey.ts');
  const env = { ...baseEnv, STUB_MCP_FAILURE: 'unavailable', FAKE_CLAUDE_STATE: claude.state, PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  let prompts = 0;
  const workspace = new Workspace({
    release() { },
    show(page, send) {
      if (page.kind === 'busy') return;
      if (page.title === 'Check Sandbox access before starting?') assert.equal(++prompts, 1);
      if (page.title === 'Continue with Claude Code?') assert.match(page.lines.join('\n'), /HTTP 503.*Continuing with verified CLI/);
      const index = page.keyIndex !== undefined ? page.items.findIndex(item => item.label === 'Use saved Straddle CLI login') : 0;
      send({ kind: 'choose', index });
    },
  });
  try {
    await start('integration', {
      repo: cwd, env, io: workspace, workspace, bundlePath: SKILLS_SOURCE, offerLog: false, exclude: [], client: 'claude', mode: 'auto',
    });
    assert.equal(prompts, 1);
    assert.equal(reads().filter(line => line === 'MCP read').length, 1);
    const launch = claude.calls().find(call => call.includes('--settings'));
    assert.ok(launch);
    assert.doesNotMatch(launch, /--mcp-config/);
    assert.match(launch, /cli_auth=passed; api_mcp=unavailable/);
  } finally {
    workspace.release();
  }
});

test('native readiness screens send no requests on Cancel and stop live checks on Esc', { skip: !canRunTuiTests() }, async t => {
  const server = await releaseServer([{ tag: `v${SKILLS_PLUGIN_VERSION}` }]);
  t.after(() => server.close());
  for (const action of ['decline', 'approve', 'cancel']) {
    const cancel = action === 'cancel';
    const decline = action === 'decline';
    const { root, cwd, claude, baseEnv, reads } = readinessInstall();
    const { start } = await import(join(root, 'src', 'journey.ts')) as typeof import('../src/journey.ts');
    const { Prompter } = await import(join(root, 'src', 'ui.ts')) as typeof import('../src/ui.ts');
    const env = {
      ...baseEnv, FAKE_CLAUDE_STATE: claude.state, PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      STRADDLE_WIZARD_RELEASES: server.url, XDG_CACHE_HOME: tempDir('native-readiness-cache'),
      ...(cancel ? { STUB_MCP_FAILURE: 'hang' } : {}),
    };
    const terminal = fullTerminal(t);
    const run = start('setup', {
      repo: cwd, env, io: new Prompter(terminal.input, terminal.output), bundlePath: decline ? undefined : SKILLS_SOURCE,
      client: 'claude', mode: 'auto', exclude: [], offerLog: false,
    });
    await terminal.play([
      [/Ready\?[^]*Choose \[1\]/, '\r'],
      [/What do you want to build\?[^]*Choose:/, '1\r'],
    ]);
    if (decline) {
      await terminal.play([[/Run setup checks\?[^]*Download skills and run Sandbox checks[^]*Cancel/, '\x1b[B\x1b[B\r']]);
    } else {
      await terminal.play([
        [/Check Sandbox access before starting\?[^]*Run Sandbox checks/, '\r'],
        [cancel ? /Checking your setup[^]*Managed API MCP/ : /Start Claude Code here\?/, '\x1b'],
      ]);
    }
    assert.equal(await run, cancel || decline ? 130 : 0, terminal.written());
    const readiness = readReceipt(cwd).context.readiness;
    if (decline) {
      assert.deepEqual(server.requests, []);
      assert.deepEqual(reads(), []);
    }
    if (cancel || decline) assert.equal(readReceipt(cwd).state, 'aborted');
    else {
      assert.equal(readiness?.cliAuth, 'passed');
      assert.equal(reads().length, 3);
    }
    assert.deepEqual(claude.calls().filter(call => call.includes('--settings')), []);
    assert.deepEqual([terminal.modes.at(-1)?.raw, terminal.modes.at(-1)?.altScreen], [false, false]);
    assert.equal(terminal.input.listenerCount('data'), 0);
  }
});

test('Workspace asks once through launch, respects declines, and reuses a new browser login', async () => {
  for (const choice of ['Continue without checking', 'Plan without credentials', 'Run Sandbox checks', 'Rotate during consent', 'Switch account during consent', 'Run Setup without a key']) {
    const { root, cwd, claude, baseEnv, reads } = readinessInstall();
    const { Workspace } = await import(join(root, 'src', 'preview.ts')) as typeof import('../src/preview.ts');
    const { start } = await import(join(root, 'src', 'journey.ts')) as typeof import('../src/journey.ts');
    const env = { ...baseEnv, FAKE_CLAUDE_STATE: claude.state, PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
    let prompts = 0;
    let confirmed = false;
    let launch = false;
    const verify = choice === 'Run Sandbox checks';
    const switchAccount = choice === 'Switch account during consent';
    const rotate = choice === 'Rotate during consent' || switchAccount;
    const keyless = choice === 'Run Setup without a key';
    const planOnly = rotate || choice === 'Plan without credentials';
    const workspace = new Workspace({
      release() { },
      show(page, send) {
        if (page.kind === 'busy') return;
        const choose = (label: string) => {
          const index = page.items.findIndex(item => item.label === label);
          assert.ok(index >= 0, `${page.title}: ${label}`);
          send({ kind: 'choose', index });
        };
        if (page.keyIndex !== undefined && keyless) return choose(choice);
        if (page.keyIndex !== undefined) return choose(verify ? 'Sign in with Straddle (opens browser)' : 'Use saved Straddle CLI login');
        if (page.title === 'Check Sandbox access before starting?') {
          assert.equal(++prompts, 1);
          assert.match(page.lines.join('\n'), /https:\/\/sandbox\.straddle\.com/);
          assert.match(page.lines.join('\n'), /Declining sends zero network requests/);
          assert.match(page.lines.join('\n'), /Separate approvals still apply/);
          assert.deepEqual(reads(), []);
          if (rotate) {
            if (switchAccount) writeFiles(baseEnv.HOME, { '.config/straddle/platform.toml': 'current_account = "acct_embed_e2e_1"\n' });
            else utimesSync(join(baseEnv.HOME, '.config', 'straddle', 'config.toml'), 1, 1);
            return choose('Run Sandbox checks');
          }
          return choose(choice);
        }
        if (rotate && page.title === 'Sandbox verification stopped') {
          assert.match(page.lines.join('\n'), /login changed/);
          return choose('Plan without credentials');
        }
        if (page.title === 'Continue with Claude Code?') {
          confirmed = true;
          if (planOnly) {
            assert.match(page.lines.join('\n'), /First: straddle-plan\./);
            assert.match(page.lines.join('\n'), /Plan only/);
          }
        }
        if (page.title === 'Start Claude Code here?') {
          launch = true;
          return choose('Stop and resume later');
        }
        if (page.title === 'Readiness check failed' || page.title === 'Sandbox verification stopped') assert.fail(page.lines.join('\n'));
        send({ kind: 'choose', index: 0 });
      },
    });
    try {
      const code = await start('integration', {
        repo: cwd, env, io: workspace, workspace, bundlePath: SKILLS_SOURCE, offerLog: false, exclude: [], client: 'claude', mode: 'auto',
      });
      assert.equal(code, 0);
      assert.ok(confirmed && launch);
      assert.equal(prompts, keyless ? 0 : 1);
      const readiness = readReceipt(cwd).context.readiness!;
      assert.equal(readiness.cliAuth, verify ? 'passed' : 'not-run');
      assert.equal(readiness.cliReachability, verify ? 'passed' : 'not-run');
      assert.equal(readiness.apiMcp === 'managed-stdio-verified', verify);
      if (planOnly || keyless) assert.equal(readiness.credentials, 'none');
      assert.equal(reads().length, verify ? 3 : 0);
    } finally {
      workspace.release();
    }
  }
});

for (const { choice, args, input, expectedReads } of [
  { choice: 'all', args: ['setup'], input: ['1', '1', '1', '1', 'n'], expectedReads: 3 },
  { choice: 'rotate after MCP failure', args: ['setup'], input: ['1', '1', '1', '1', '1', 'n'], expectedReads: 6 },
  { choice: 'download', args: ['setup'], input: ['1', '1', '2', '1', 'n'], expectedReads: 0 },
  { choice: 'plan', args: [], input: ['1', '1', '3', '1', 'n'], expectedReads: 0 },
  { choice: 'cancel', args: [], input: ['1', '1', '4'], expectedReads: 0 },
  { choice: 'plan after 401', args: [], input: ['2', '1', '1', '1', '1', '1', 'n'], expectedReads: 2 },
]) {
  test(`a saved agent gets a single cold-cache download and Sandbox prompt: ${choice}`, async t => {
    const { cli, cwd, claude, baseEnv, reads } = readinessInstall();
    const server = await releaseServer([{ tag: `v${SKILLS_PLUGIN_VERSION}` }]);
    t.after(() => server.close());
    const revoked = choice === 'plan after 401';
    const rotating = choice === 'rotate after MCP failure';
    const planOnly = choice === 'plan' || revoked;
    const env = {
      ...baseEnv, STRADDLE_WIZARD_BUNDLE: '', STRADDLE_WIZARD_RELEASES: server.url,
      XDG_CACHE_HOME: tempDir('cold-release'), STUB_REVOKED: revoked ? '1' : '0',
      ...(rotating ? { STUB_MCP_FAILURE: 'rotate' } : {}),
    };
    saveAgentPreference(env, 'claude');
    if (revoked) {
      const prior = newReceipt({ repo: cwd, program: 'integration', pid: process.pid });
      prior.state = 'ready';
      saveReceipt(prior);
    }
    if (planOnly) {
      claude.sessions({ 'straddle-plan': { text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"plan"}' } });
    }
    const result = await runWizard([...args, '--plain', '--mode', 'auto'], { cli, cwd, claude, env, tty: true, input });
    assert.equal(result.code, choice === 'cancel' ? 130 : 0, result.stdout + result.stderr);
    assert.equal(result.stdout.match(/Run setup checks\?/g)?.length, 1);
    assert.match(result.stdout, /Download skills and run Sandbox checks/);
    assert.match(result.stdout, /Download skills only/);
    assert.equal(result.stdout.includes('Download skills and plan without credentials'), !args.includes('setup'));
    assert.equal(result.stdout.includes('Check Sandbox access before starting?'), rotating);
    assert.equal(reads().length, expectedReads);
    if (choice === 'cancel') {
      assert.deepEqual(server.requests, []);
      assert.equal(readReceipt(cwd).state, 'aborted');
      return;
    }
    assert.equal(server.requests.filter(path => path.endsWith('.zip')).length, 1);
    const saved = readReceipt(cwd);
    assert.deepEqual(saved.sessions.map(session => session.skills), [[planOnly ? 'straddle-plan' : 'straddle-setup']]);
    assert.equal(saved.context.readiness?.cliAuth, choice === 'all' || rotating ? 'passed' : 'not-run');
    if (rotating) assert.equal(saved.sessions[0]?.managedMcp, false);
    if (choice === 'all') assert.equal(saved.context.readiness?.apiMcp, 'managed-stdio-verified');
    if (revoked) {
      assert.match(result.stdout, /Sandbox verification stopped: .*401/);
      assert.match(result.stdout, /Continue without Sandbox access\?/);
      assert.ok(reads().at(-1)?.startsWith('accounts list '));
    }
    if (planOnly) {
      assert.equal(saved.context.readiness?.credentials, 'none');
      assert.equal(saved.sessions[0]?.managedMcp, false);
      const launch = claude.calls().find(call => call.includes('--settings'));
      assert.ok(launch);
      assert.match(launch, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
    }
  });
}

test('upfront Sandbox verification persists readiness, emits exact verbatim handoff without contradictory prose, reuses on unchanged resume, invalidates on config change, and stops on 401', async () => {
  const { cli, cwd, claude, baseEnv, home, reads } = readinessInstall();
  const first = await runWizard(['setup', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cli, cwd, claude, env: baseEnv, input: ['1', '1', '1'],
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const saved = readReceipt(cwd);
  assert.equal(saved.context.readiness?.session, 'wizard-managed');
  assert.equal(saved.context.readiness?.environment, 'sandbox');
  assert.equal(saved.context.readiness?.destination, 'https://sandbox.straddle.com');
  assert.equal(saved.context.readiness?.credentials, 'saved-cli-sandbox');
  assert.equal(saved.context.readiness?.accountScope, 'plat_e2e_01');
  assert.equal(saved.context.readiness?.access, 'embed');
  assert.equal(saved.context.readiness?.cliReachability, 'passed');
  assert.equal(saved.context.readiness?.cliAuth, 'passed');
  assert.equal(saved.context.readiness?.apiMcp, 'managed-stdio-verified');
  assert.equal(saved.context.readiness?.appEnv, 'not-needed');
  assert.doesNotMatch(JSON.stringify(saved), /config\.toml|sk_test_|sk_live_/);

  const firstLaunch = claude.calls().find((c) => c.includes('--settings'));
  assert.ok(firstLaunch, first.stdout + first.stderr);
  const firstPrompt = (JSON.parse(firstLaunch) as string[]).at(-1)!;
  const expectedHandoff = 'Straddle Wizard readiness: session=wizard-managed; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=plat_e2e_01; access=embed; cli_reachability=passed; cli_auth=passed; api_mcp=managed-stdio-verified; app_env=not-needed';
  assert.ok(firstPrompt.includes(expectedHandoff), firstPrompt);
  assert.doesNotMatch(firstPrompt, /did not verify it|App and MCP credentials are separate/);

  const probesAfterFirst = reads();
  assert.equal(probesAfterFirst.length, 3);
  assert.equal(probesAfterFirst.at(-1), 'MCP read');

  // Resuming with unchanged scope reuses verified checks without re-running doctor or accounts list.
  claude.sessions(SETUP_SESSION);
  const second = await runWizard(['resume', '--yes'], {
    cli, cwd, claude, env: baseEnv, input: ['1', '1'],
  });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.deepEqual(reads(), probesAfterFirst, 'unchanged scope must reuse CLI and MCP checks');

  utimesSync(join(home, '.config', 'straddle', 'config.toml'), 1, 1);
  claude.sessions(SETUP_SESSION);
  const rotated = await runWizard(['resume', '--yes'], { cli, cwd, claude, env: baseEnv, input: ['1', '1'] });
  assert.equal(rotated.code, 0, rotated.stdout + rotated.stderr);
  assert.equal(readReceipt(cwd).context.readiness?.accountScope, 'plat_e2e_01');
  assert.deepEqual(reads(), [...probesAfterFirst, ...probesAfterFirst], 'rotation must re-verify the same platform');

  // Changing account scope invalidates cached readiness and triggers fresh verification + clears envWriteDecision.
  const receiptWithEnv = readReceipt(cwd);
  receiptWithEnv.context.envWriteDecision = 'written';
  writeFiles(cwd, { '.straddle-wizard/receipt.json': JSON.stringify(receiptWithEnv) });
  claude.sessions(SETUP_SESSION);
  const third = await runWizard(['resume', '--yes'], {
    cli, cwd, claude, env: { ...baseEnv, STUB_PLATFORM_ID: 'plat_e2e_02' }, input: ['1', '1'],
  });
  assert.equal(third.code, 0, third.stdout + third.stderr);
  const afterInvalidate = readReceipt(cwd);
  assert.equal(afterInvalidate.context.readiness?.accountScope, 'plat_e2e_02');
  assert.equal(afterInvalidate.context.readiness?.cliAuth, 'passed');
  assert.equal(afterInvalidate.context.envWriteDecision, undefined, 'account change must invalidate envWriteDecision');
  assert.deepEqual(reads(), [...probesAfterFirst, ...probesAfterFirst, ...probesAfterFirst], 'changed account scope must re-verify');

  // Revoked key (401) stops immediately without running MCP read and invalidates cached checks.
  const revokedRepo = nextRepo();
  const revokedClaude = fakeClaude();
  const revoked = await runWizard(['setup', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cli, cwd: revokedRepo, claude: revokedClaude, env: { ...baseEnv, STUB_REVOKED: '1' }, input: ['1', '1'],
  });
  assert.equal(revoked.code, 1, revoked.stdout + revoked.stderr);
  assert.match(revoked.stdout, /Sandbox verification stopped/);
  const revokedReceipt = readReceipt(revokedRepo);
  assert.equal(revokedReceipt.state, 'blocked');
  assert.equal(revokedReceipt.context.readiness?.cliReachability, 'passed');
  assert.equal(revokedReceipt.context.readiness?.cliAuth, 'failed');
  assert.equal(revokedReceipt.context.readiness?.apiMcp, 'not-run');
  assert.equal(revokedClaude.calls().filter((c) => c.includes('--settings')).length, 0);
  assert.equal(reads().at(-1)?.startsWith('accounts list '), true, 'no MCP read after a revoked key');
});

test('real CLI setup --type saas and use-account drive receipt handoff, reuse, and invalidation with stubbed CLI and MCP reads', {
  skip: !process.env.STRADDLE_REAL_CLI_BINARY,
}, async () => {
  const realBinary = process.env.STRADDLE_REAL_CLI_BINARY!;
  const root = realpathSync(tempDir('real-cli-agent-ctx'));
  wizardInstall('no package', root);
  mkdirSync(join(root, 'node_modules', '@straddlecom', 'cli'), { recursive: true });
  writeFiles(join(root, 'node_modules', '@straddlecom', 'cli'), {
    'package.json': JSON.stringify({ name: '@straddlecom/cli', version: '1.4.0', exports: { '.': './resolve.js', './resolve': './resolve.js', './package.json': './package.json' } }),
    'resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(realBinary)} };\n`,
  });

  const repo = nextRepo();
  const home = realpathSync(tempDir('real-cli-ctx-home'));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const secret1 = 'sk_test_real_agent_context_fixture_one_12345';
  const secret2 = 'sk_test_real_agent_context_fixture_two_67890';

  assert.equal(spawnSync(realBinary, ['auth', 'set-token', '--env', 'sandbox', '--stdin'], { env, input: secret1 }).status, 0);
  assert.equal(spawnSync(realBinary, ['setup', '--type', 'saas'], { env }).status, 0);
  assert.equal(spawnSync(realBinary, ['use-account', 'acct_real_ctx_01'], { env }).status, 0);

  const probe = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { utimesSync } from 'node:fs';
    import { createServer } from 'node:http';
    import { loadLocalBundle } from ${JSON.stringify(join(root, 'src', 'bundle.ts'))};
    import { loadReceipt, newReceipt, saveReceipt } from ${JSON.stringify(join(root, 'src', 'receipt.ts'))};
    import { formatReadinessHandoff, runUpfrontSetupChecks, upfrontSetupPlan } from ${JSON.stringify(join(root, 'src', 'readiness.ts'))};
    import { cliStore } from ${JSON.stringify(join(root, 'src', 'sandbox.ts'))};

    const repo = ${JSON.stringify(repo)};
    const home = ${JSON.stringify(home)};
    const realBinary = ${JSON.stringify(realBinary)};
    const skillsSource = ${JSON.stringify(SKILLS_SOURCE)};
    const secret1 = ${JSON.stringify(secret1)};
    const secret2 = ${JSON.stringify(secret2)};
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH };

    const store1 = cliStore(repo, env);
    utimesSync(store1.configPath, 3, 3);
    assert.equal(store1.present, true);
    assert.equal(store1.workspace, undefined);
    assert.deepEqual(store1.runtimeContext, {
      environment: 'https://sandbox.straddle.com',
      integrationType: 'saas',
      actingAccount: 'acct_real_ctx_01',
    });

    const bundleCheck = loadLocalBundle(skillsSource);
    assert.ok(bundleCheck.ok);
    const bundle = bundleCheck.bundle;

    let activeAccount = 'acct_real_ctx_01';
    const server = createServer((req, res) => {
      if (req.url === '/v1/accounts') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: activeAccount }] }));
        return;
      }
      if (req.url === '/mcp') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ environment: 'sandbox', accountsPageSize: 1, accounts: [{ id: activeAccount }] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const stubBase = 'http://127.0.0.1:' + port;

    try {
      const verifyCli = async (_repo, _env, opts) => {
        const resp = await fetch(stubBase + '/v1/accounts');
        const body = await resp.json();
        const matched = body.data.find((a) => a.id === opts?.expectedAccountId);
        return matched
          ? { reachability: 'passed', authenticated: 'passed', access: 'Embed', accountId: matched.id }
          : { reachability: 'passed', authenticated: 'failed', access: 'Embed', conflict: { kind: 'account-conflict', detail: 'Account not found', retryable: true } };
      };
      const verifyMcp = async (_command, _args, _env, opts) => {
        const resp = await fetch(stubBase + '/mcp');
        const body = await resp.json();
        assert.ok(body.accounts.some(a => a.id === opts.expectedAccountId));
        return { status: body.environment === 'sandbox' ? 'passed' : 'failed', authenticated: 'passed', initialized: true, cleanExit: true };
      };

      const plan1 = upfrontSetupPlan({
        repo, env, skills: ['straddle-setup', 'straddle-integrate'], client: 'claude', mode: 'auto', resolvedBundle: bundle,
      });
      assert.equal(plan1.conflicts.length, 0);
      assert.equal(plan1.access, 'embed');
      assert.equal(plan1.accountScope, 'acct_real_ctx_01');
      assert.ok(plan1.managedMcp);
      assert.deepEqual(plan1.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);

      const res1 = await runUpfrontSetupChecks(plan1, { repo, env, verifyCli, verifyMcp });
      assert.equal(res1.ok, true);
      assert.equal(res1.snapshot.cliReachability, 'passed');
      assert.equal(res1.snapshot.cliAuth, 'passed');
      assert.equal(res1.snapshot.apiMcp, 'managed-stdio-verified');
      assert.equal(res1.snapshot.accountScope, 'acct_real_ctx_01');

      const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
      receipt.context.readiness = res1.snapshot;
      saveReceipt(receipt);
      const loaded = loadReceipt(repo);
      assert.equal(loaded.kind, 'found');
      assert.equal(
        formatReadinessHandoff(loaded.receipt.context.readiness),
        'Straddle Wizard readiness: session=wizard-managed; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=acct_real_ctx_01; access=embed; cli_reachability=passed; cli_auth=passed; api_mcp=managed-stdio-verified; app_env=not-needed',
      );
      assert.doesNotMatch(JSON.stringify(loaded.receipt), new RegExp(secret1));

      const reused = upfrontSetupPlan({
        repo, env, skills: ['straddle-setup', 'straddle-integrate'], client: 'claude', mode: 'auto', resolvedBundle: bundle, previousReadiness: res1.snapshot,
      });
      assert.deepEqual(reused.actions, []);
      assert.equal(reused.reconciled.invalidated, false);

      assert.equal(spawnSync(realBinary, ['use-account', 'acct_real_ctx_02'], { env }).status, 0);
      activeAccount = 'acct_real_ctx_02';
      const switched = upfrontSetupPlan({
        repo, env, skills: ['straddle-setup', 'straddle-integrate'], client: 'claude', mode: 'auto', resolvedBundle: bundle, previousReadiness: res1.snapshot,
      });
      assert.equal(switched.accountScope, 'acct_real_ctx_02');
      assert.equal(switched.reconciled.invalidated, true);
      assert.ok(switched.reconciled.invalidatedReasons.includes('account-scope-changed'));
      assert.deepEqual(switched.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);

      const res2 = await runUpfrontSetupChecks(switched, { repo, env, verifyCli, verifyMcp });
      assert.equal(res2.ok, true);
      assert.equal(res2.snapshot.accountScope, 'acct_real_ctx_02');

      assert.equal(spawnSync(realBinary, ['auth', 'set-token', '--env', 'sandbox', '--stdin'], { env, input: secret2 }).status, 0);
      const rotated = upfrontSetupPlan({
        repo, env, skills: ['straddle-setup', 'straddle-integrate'], client: 'claude', mode: 'auto', resolvedBundle: bundle, previousReadiness: res2.snapshot,
      });
      assert.equal(rotated.accountScope, 'acct_real_ctx_02');
      assert.equal(rotated.reconciled.invalidated, true);
      assert.ok(rotated.reconciled.invalidatedReasons.includes('config-changed'));
      assert.deepEqual(rotated.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);
    } finally {
      server.close();
    }
    `,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
});
