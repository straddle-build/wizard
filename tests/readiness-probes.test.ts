import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { straddleConfiguration } from '../src/configuration.ts';
import { offlineManagedMcpServer, upfrontSetupPlan } from '../src/readiness.ts';
import {
  cliStore,
  classifyAuthFailureText,
  detectSandboxConflicts,
  probeCliCapabilities,
  verifyCliSandbox,
  verifyManagedMcpRead,
  writeSandboxEnv,
  type CliCapabilities,
} from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { ROOT, nextRepo, tempDir, writeFiles } from './helpers.ts';

function writeExecutableScript(dir: string, name: string, script: string): string {
  const file = join(dir, name);
  writeFileSync(file, script, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('probeCliCapabilities defeats Cobra parent-help exit-0 trap and detects subcommands without relying on version regex', () => {
  const dir = tempDir('cli-cap-probes');

  // Mimics straddle 1.2.0: auth login/write-env print parent auth help with exit 0; mcp stdio exits 2 with unknown command; doctor has --verify-auth.
  const olderCli = writeExecutableScript(dir, 'straddle-old', `#!/bin/sh
if [ "$1" = "mcp" ] && [ "$2" = "stdio" ] && [ "$3" = "--help" ]; then
  echo 'Error: unknown command "mcp" for "straddle"' >&2
  exit 2
fi
if [ "$1" = "auth" ] && [ "$3" = "--help" ]; then
  cat <<'EOF'
Manage authentication for Straddle

Usage:
  straddle auth [flags]
  straddle auth [command]

Available Commands:
  logout      Clear stored credentials
  set-token   Save an API token to the config file
  setup       Print steps for obtaining a credential
  status      Show authentication status
EOF
  exit 0
fi
if [ "$1" = "doctor" ] && [ "$2" = "--help" ]; then
  cat <<'EOF'
Check CLI health

Usage:
  straddle doctor [flags]

Flags:
      --verify-auth   Verify the credentials with live read-only API requests
EOF
  exit 0
fi
exit 1
`);

  const olderCaps = probeCliCapabilities(olderCli, { PATH: process.env.PATH, STRADDLE_API_KEY: 'sk_test_should_not_leak' }, '1.2.0');
  assert.deepEqual(olderCaps, {
    version: '1.2.0',
    mcpStdio: false,
    authLogin: false,
    authWriteEnv: false,
    doctor: true,
    doctorVerifyAuth: true,
  });

  const parentHelp = writeExecutableScript(dir, 'straddle-parent', `#!/bin/sh
echo 'Usage: straddle [command]'
echo '  doctor  Check health'
echo '  stdio   Forward messages over stdio'
`);
  const parentCaps = probeCliCapabilities(parentHelp, { PATH: process.env.PATH });
  assert.equal(parentCaps.mcpStdio, false);
  assert.equal(parentCaps.doctor, false);

  // Dev/unversioned binary supporting all commands (version string does not match >= 1.4.0 semver).
  const devCli = writeExecutableScript(dir, 'straddle-dev', `#!/bin/sh
if [ -n "$STRADDLE_API_KEY" ]; then
  echo "LEAKED_ENV_SECRET" >&2
  exit 9
fi
if [ "$1" = "mcp" ] && [ "$2" = "stdio" ] && [ "$3" = "--help" ]; then
  echo "Usage: straddle mcp stdio [flags]"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ] && [ "$3" = "--help" ]; then
  echo "Usage: straddle auth login [flags]"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "write-env" ] && [ "$3" = "--help" ]; then
  echo "Usage: straddle auth write-env [flags]"
  exit 0
fi
if [ "$1" = "doctor" ] && [ "$2" = "--help" ]; then
  echo "Usage: straddle doctor [flags]"
  echo "  --verify-auth  Verify credentials"
  exit 0
fi
exit 1
`);

  const devCaps = probeCliCapabilities(devCli, { PATH: process.env.PATH, STRADDLE_API_KEY: 'sk_test_secret_env_999' }, '0.0.0-dev');
  assert.deepEqual(devCaps, {
    version: '0.0.0-dev',
    mcpStdio: true,
    authLogin: true,
    authWriteEnv: true,
    doctor: true,
    doctorVerifyAuth: true,
  });

  // Doctor present without --verify-auth flag.
  const noVerifyDoctor = writeExecutableScript(dir, 'straddle-no-verify', `#!/bin/sh
if [ "$1" = "doctor" ] && [ "$2" = "--help" ]; then
  echo "Usage: straddle doctor [flags]"
  exit 0
fi
echo "unknown command" >&2
exit 2
`);
  const noVerifyCaps = probeCliCapabilities(noVerifyDoctor, { PATH: process.env.PATH });
  assert.equal(noVerifyCaps.version, null);
  assert.equal(noVerifyCaps.doctor, true);
  assert.equal(noVerifyCaps.doctorVerifyAuth, false);
  assert.equal(noVerifyCaps.mcpStdio, false);

  const hangingMcp = writeExecutableScript(dir, 'straddle-hang', `#!/bin/sh
if [ "$1" = "mcp" ]; then
  sleep 5
  exit 0
fi
if [ "$1" = "doctor" ] && [ "$2" = "--help" ]; then
  echo "Usage: straddle doctor [flags]"
  echo "  --verify-auth"
  exit 0
fi
echo "unknown command" >&2
exit 2
`);
  const start = Date.now();
  const hungCaps = probeCliCapabilities(hangingMcp, { PATH: process.env.PATH }, '1.4.0', { timeoutMs: 150 });
  assert.ok(Date.now() - start < 3000, 'probeCliCapabilities must respect bounded timeout');
  assert.equal(hungCaps.mcpStdio, false);
  assert.equal(hungCaps.doctor, true);
  assert.equal(hungCaps.doctorVerifyAuth, true);
  assert.ok(hungCaps.error && hungCaps.error.length > 0);
  // Missing binary never throws and redacts secret-bearing paths/errors.
  const missingPath = join(dir, 'sk_test_secret_binary_1234567890');
  const missingCaps = probeCliCapabilities(missingPath, { PATH: process.env.PATH }, '1.4.0');
  assert.equal(missingCaps.mcpStdio, false);
  assert.equal(missingCaps.doctor, false);
  assert.ok(missingCaps.error && missingCaps.error.length > 0);
  assert.doesNotMatch(missingCaps.error, /sk_test_secret_binary_1234567890/);
});

test('the bundled CLI exposes doctor', t => {
  const cli = bundledCli();
  if (cli.kind !== 'bundled') return t.skip(cli.reason);
  const realCaps = probeCliCapabilities(cli.path, { PATH: process.env.PATH }, cli.version);
  assert.equal(realCaps.version, cli.version);
  assert.equal(realCaps.doctor, true);
  assert.equal(realCaps.error, undefined);
});

test('detectSandboxConflicts classifies host, env, live-key, malformed-key, shell-cli, and account conflicts without leaking secrets', () => {
  const liveSecret = 'sk_live_never_echo_this_secret_987654';
  const liveWithSaved = detectSandboxConflicts(
    { STRADDLE_API_KEY: liveSecret, STRADDLE_ENVIRONMENT: 'sandbox' },
    { savedLogin: true },
  );
  assert.ok(liveWithSaved.some((c) => c.kind === 'live-key-in-sandbox' && !c.retryable));
  assert.doesNotMatch(JSON.stringify(liveWithSaved), new RegExp(liveSecret));

  const hostAndEnv = detectSandboxConflicts({
    STRADDLE_BASE_URL: 'https://production.straddle.com',
    STRADDLE_ENVIRONMENT: 'sandbox',
  });
  assert.deepEqual(hostAndEnv.map((c) => c.kind), ['host-conflict', 'env-conflict']);
  assert.ok(hostAndEnv.every((c) => c.retryable === false));

  const envMismatch = detectSandboxConflicts({ STRADDLE_ENVIRONMENT: 'production' });
  assert.deepEqual(envMismatch.map((c) => c.kind), ['env-conflict']);

  const malformed = detectSandboxConflicts({ STRADDLE_API_KEY: 'sk_test_bad key\nline2', STRADDLE_ENVIRONMENT: 'sandbox' });
  assert.deepEqual(malformed.map((c) => c.kind), ['malformed-key']);
  assert.doesNotMatch(JSON.stringify(malformed), /sk_test_bad/);

  const shellCliAmbiguous = detectSandboxConflicts(
    { STRADDLE_API_KEY: 'sk_test_shell_key_123456' },
    { savedLogin: true },
  );
  assert.ok(shellCliAmbiguous.some((c) => c.kind === 'shell-cli-conflict' && !c.retryable));
  assert.doesNotMatch(JSON.stringify(shellCliAmbiguous), /sk_test_shell_key_123456/);

  const accountModelConflict = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    {
      expectedModel: 'direct',
      workspace: {
        business_name: 'Embed Co',
        workspace_type: 'saas',
        organization_id: null,
        account_id: null,
        platform_id: 'plat_123',
      },
    },
  );
  assert.deepEqual(accountModelConflict.map((c) => c.kind), ['account-conflict']);
  assert.equal(accountModelConflict[0]?.retryable, true);

  const saasVsMarketplace = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    {
      expectedModel: 'marketplace',
      workspace: {
        business_name: 'SaaS Co',
        workspace_type: 'saas',
        organization_id: null,
        account_id: null,
        platform_id: 'plat_456',
      },
    },
  );
  assert.deepEqual(saasVsMarketplace.map((c) => c.kind), ['account-conflict']);

  const accountScopeConflict = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    {
      expectedAccountId: 'acct_expected',
      workspace: {
        business_name: 'Direct Co',
        workspace_type: 'direct',
        organization_id: null,
        account_id: 'acct_other',
        platform_id: null,
      },
    },
  );
  assert.deepEqual(accountScopeConflict.map((c) => c.kind), ['account-conflict']);

  const prodHostConflict = detectSandboxConflicts(
    { STRADDLE_API_KEY: 'sk_test_wrong_env', STRADDLE_BASE_URL: 'https://sandbox.straddle.com' },
    { environment: 'production' },
  );
  assert.deepEqual(prodHostConflict.map((c) => c.kind), ['sandbox-key-in-production', 'host-conflict']);

  assert.deepEqual(
    detectSandboxConflicts({ STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_BASE_URL: 'https://sandbox.straddle.com' }),
    [],
  );
});

test('straddleConfiguration never hides shell sk_live_ or shell-cli conflict behind a saved CLI Sandbox login', () => {
  const repo = nextRepo();
  const home = tempDir('config-saved-conflict');
  const baseEnv: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: process.env.PATH };
  assert.equal(cliStore(repo, baseEnv).save?.('sk_test_saved_fixture_123'), true);

  const cleanSaved = straddleConfiguration(baseEnv, repo, 'sandbox');
  assert.equal(cleanSaved.savedLogin, true);
  assert.deepEqual(cleanSaved.errors, []);

  const liveSecret = 'sk_live_hidden_behind_cli_999';
  const liveWithSaved = straddleConfiguration({ ...baseEnv, STRADDLE_API_KEY: liveSecret }, repo, 'sandbox');
  assert.equal(liveWithSaved.savedLogin, false);
  assert.equal(liveWithSaved.liveKey, true);
  assert.ok(liveWithSaved.errors.some((e) => /live key/i.test(e)));
  assert.ok(liveWithSaved.conflicts?.some((c) => c.kind === 'live-key-in-sandbox'));
  assert.doesNotMatch(JSON.stringify(liveWithSaved), new RegExp(liveSecret));

  const shellWithoutEnv = straddleConfiguration({ ...baseEnv, STRADDLE_API_KEY: 'sk_test_shell_without_env' }, repo, 'sandbox');
  assert.equal(shellWithoutEnv.savedLogin, false);
  assert.ok(shellWithoutEnv.errors.length > 0);
  assert.ok(shellWithoutEnv.conflicts?.some((c) => c.kind === 'shell-cli-conflict'));
  assert.match(shellWithoutEnv.errors.join(' '), /Unset STRADDLE_API_KEY/);
  assert.doesNotMatch(shellWithoutEnv.errors.join(' '), /STRADDLE_ENVIRONMENT=sandbox/);

  const baseOnly = straddleConfiguration({
    ...baseEnv, STRADDLE_API_KEY: 'sk_test_shell_key', STRADDLE_BASE_URL: 'https://sandbox.straddle.com',
  }, repo);
  assert.ok(baseOnly.conflicts?.some(c => c.kind === 'shell-cli-conflict'));
  assert.match(baseOnly.errors.join(' '), /Unset STRADDLE_API_KEY/);
  assert.ok(straddleConfiguration({ STRADDLE_BASE_URL: 'http://localhost:8080' }).conflicts?.some(c => c.kind === 'host-conflict'));
});

const FULL_CAPS: CliCapabilities = {
  version: '1.4.0',
  mcpStdio: true,
  authLogin: true,
  authWriteEnv: true,
  doctor: true,
  doctorVerifyAuth: true,
};

const NO_VERIFY_CAPS: CliCapabilities = {
  version: '1.2.0',
  mcpStdio: false,
  authLogin: false,
  authWriteEnv: false,
  doctor: true,
  doctorVerifyAuth: false,
};

test('verifyCliSandbox stops before network on pre-network conflicts and sends zero CLI calls', async () => {
  const dir = tempDir('verify-cli-conflicts');
  const repo = nextRepo();
  const sentinel = join(dir, 'cli-was-invoked');
  const configPath = join(dir, 'config.toml');
  const cli = writeExecutableScript(dir, 'straddle-never-called', `#!/bin/sh
touch "${sentinel}"
exit 99
`);

  const conflictCases: Array<{
    name: string;
    env: NodeJS.ProcessEnv;
    expectedKind: string;
    opts?: Parameters<typeof verifyCliSandbox>[2];
  }> = [
      {
        name: 'host-conflict',
        env: { PATH: process.env.PATH, STRADDLE_BASE_URL: 'https://production.straddle.com' },
        expectedKind: 'host-conflict',
      },
      {
        name: 'env-conflict',
        env: { PATH: process.env.PATH, STRADDLE_ENVIRONMENT: 'production' },
        expectedKind: 'env-conflict',
      },
      {
        name: 'live-key-in-sandbox even with saved CLI login',
        env: { PATH: process.env.PATH, STRADDLE_API_KEY: 'sk_live_must_stop_before_network_123', STRADDLE_ENVIRONMENT: 'sandbox' },
        expectedKind: 'live-key-in-sandbox',
        opts: { savedLogin: true },
      },
      {
        name: 'explicit config path with competing shell key, even in declared Sandbox',
        env: { PATH: process.env.PATH, STRADDLE_API_KEY: 'sk_test_competing_shell', STRADDLE_ENVIRONMENT: 'sandbox' },
        expectedKind: 'shell-cli-conflict',
      },
      {
        name: 'account-conflict',
        env: { PATH: process.env.PATH, STRADDLE_ENVIRONMENT: 'sandbox' },
        expectedKind: 'account-conflict',
        opts: {
          expectedModel: 'direct',
          workspace: {
            business_name: 'Embed Platform',
            workspace_type: 'saas',
            organization_id: null,
            account_id: null,
            platform_id: 'plat_embed_1',
          },
        },
      },
    ];

  for (const tc of conflictCases) {
    const res = await verifyCliSandbox(repo, tc.env, {
      cliPath: cli,
      configPath,
      capabilities: FULL_CAPS,
      ...tc.opts,
    });
    assert.equal(res.reachability, 'not-run', tc.name);
    assert.equal(res.authenticated, 'not-run', tc.name);
    assert.equal(res.conflict?.kind, tc.expectedKind, tc.name);
    assert.equal(existsSync(sentinel), false, `${tc.name} must not invoke CLI or network`);
    assert.doesNotMatch(JSON.stringify(res), /sk_live_must_stop_before_network_123/);
  }
});

test('verifyCliSandbox uses reachability-only doctor and live lists on the selected origin', async () => {
  const dir = tempDir('verify-cli-modes');
  const repo = nextRepo();
  const configPath = join(dir, 'config.toml');
  const fakeCli = writeExecutableScript(dir, 'straddle-doctor-stub', `#!/bin/sh
if [ -n "$STRADDLE_API_KEY" ] || [ "$STRADDLE_BASE_URL" != "https://sandbox.straddle.com" ]; then exit 9; fi
if [ "$1" = "doctor" ]; then
  [ "$2" = "--json" ] && [ "$3" = "--config" ] || exit 9
  case "$FAKE_MODE" in
    unreachable) echo '{"api":"unreachable: connection refused"}'; exit 0 ;;
    failed-doctor) echo '{"api":"reachable"}'; exit 4 ;;
    incomplete) echo '{"api":"reachable"}'; exit 0 ;;
    wrong-env) echo '{"api":"reachable","base_url":"https://production.straddle.com"}'; exit 0 ;;
    missing) echo '{"api":"reachable","auth":"not configured","base_url":"https://sandbox.straddle.com"}'; exit 0 ;;
  esac
  echo '{"api":"reachable (HTTP 404 at /)","auth":"configured","base_url":"https://sandbox.straddle.com"}'
  exit 0
fi
if [ "$1 $2" = "accounts get" ]; then
  [ "$4 $5 $6 $7" = "--json --data-source live --no-cache" ] || exit 9
  case "$3" in
    acct_emb_2) echo '{"meta":{"source":"live"},"results":{"data":{"id":"acct_emb_2"}}}' ;;
    acct_local) echo '{"meta":{"source":"local"},"results":{"data":{"id":"acct_local"}}}' ;;
    acct_wrong) echo '{"meta":{"source":"live"},"results":{"data":{"id":"acct_emb_1"}}}' ;;
    acct_revoked) echo 'HTTP 401 Unauthorized' >&2; exit 4 ;;
    *) echo 'HTTP 404' >&2; exit 4 ;;
  esac
  exit 0
fi
[ "$2 $3 $4 $5 $6 $7 $8" = "list --json --data-source live --no-cache --page-size 1" ] || exit 9
if [ "$1" = "accounts" ]; then
  case "$FAKE_MODE" in
    direct|bad-customers|direct-revoked) echo 'Error: HTTP 403 Forbidden' >&2; exit 4 ;;
    revoked) echo 'Error: HTTP 401 Unauthorized sk_test_secret_fb_777' >&2; exit 4 ;;
    revoked-with-body) echo 'Error: HTTP 401 Unauthorized: previously forbidden (403)' >&2; exit 4 ;;
    invalid) echo '{"error":"failed"}'; exit 0 ;;
    local) echo '{"meta":{"source":"local"},"results":{"data":[]}}'; exit 0 ;;
    empty) echo '{"meta":{"source":"live"},"results":{"data":[]}}'; exit 0 ;;
  esac
  echo '{"meta":{"source":"live"},"results":{"data":[{"id":"acct_emb_1"}]}}'
  exit 0
fi
[ "$1" = "customers" ] || exit 9
case "$FAKE_MODE" in
  bad-customers) echo 'null' ;;
  direct-revoked) echo 'HTTP 401' >&2; exit 4 ;;
  *) echo '{"meta":{"source":"live"},"results":{"data":[]}}' ;;
esac
`);

  const probe = (mode: string, opts: Parameters<typeof verifyCliSandbox>[2] = {}) =>
    verifyCliSandbox(repo, { PATH: process.env.PATH, FAKE_MODE: mode }, { cliPath: fakeCli, configPath, capabilities: FULL_CAPS, ...opts });
  const embed = await probe('embed', { expectedAccountId: 'acct_emb_1' });
  assert.equal(embed.reachability, 'passed');
  assert.equal(embed.authenticated, 'passed');
  assert.equal(embed.access, 'Embed');
  assert.equal(embed.accountId, 'acct_emb_1');
  assert.equal(embed.conflict, undefined);

  const modelMismatch = await probe('embed', { expectedModel: 'direct' });
  assert.equal(modelMismatch.conflict?.kind, 'account-conflict');
  assert.equal(modelMismatch.conflict?.retryable, true);

  const direct = await probe('direct');
  assert.equal(direct.reachability, 'passed');
  assert.equal(direct.authenticated, 'passed');
  assert.equal(direct.access, 'Direct');

  const workspace = { account_id: 'acct_old', organization_id: null, platform_id: null, workspace_type: 'saas' as const, business_name: 'Example' };
  const single = { ...workspace, workspace_type: 'direct' as const, organization_id: 'org_1' };
  assert.equal((await probe('direct', { expectedAccountId: 'acct_old', workspace: single })).authenticated, 'passed');
  for (const expectedAccountId of ['org_1', 'acct_other']) {
    const mismatch = await probe('direct', { expectedAccountId, workspace: single });
    assert.equal(mismatch.reachability, 'not-run');
    assert.equal(mismatch.conflict?.kind, 'account-conflict');
  }
  const platform = { ...workspace, platform_id: 'plat_1', organization_id: 'org_1' };
  for (const expectedAccountId of ['plat_1', 'org_1']) {
    const scoped = await probe('embed', { expectedAccountId, workspace: platform });
    assert.equal(scoped.authenticated, 'passed');
    assert.equal(scoped.accountId, undefined);
  }
  const second = await probe('embed', { expectedAccountId: 'acct_emb_2', workspace: platform });
  assert.equal(second.authenticated, 'passed');
  assert.equal(second.accountId, 'acct_emb_2');
  assert.equal((await probe('embed', { expectedAccountId: 'acct_revoked' })).conflict?.kind, 'revoked-key');
  for (const mismatch of [
    await probe('embed', { expectedAccountId: 'plat_other', workspace: platform }),
    await probe('embed', { expectedAccountId: 'acct_local', workspace: platform }),
    await probe('embed', { expectedAccountId: 'acct_wrong', workspace: platform }),
    await probe('embed', { expectedAccountId: 'acct_old', workspace }),
    await probe('empty', { expectedAccountId: 'acct_old', workspace }),
    await probe('direct', { expectedAccountId: 'acct_old', workspace }),
    await probe('direct', { expectedAccountId: 'acct_missing' }),
    await probe('empty', { expectedAccountId: 'acct_missing' }),
  ]) {
    assert.equal(mismatch.authenticated, 'failed');
    assert.equal(mismatch.conflict?.kind, 'account-conflict');
  }
  for (const mode of ['revoked', 'direct-revoked', 'revoked-with-body']) {
    const revoked = await probe(mode);
    assert.equal(revoked.reachability, 'passed');
    assert.equal(revoked.authenticated, 'failed');
    assert.equal(revoked.conflict?.kind, 'revoked-key');
    assert.equal(revoked.conflict?.retryable, true);
    assert.doesNotMatch(JSON.stringify(revoked), /sk_test_secret_fb_777/);
  }
  for (const mode of ['local', 'invalid', 'bad-customers']) {
    assert.equal((await probe(mode)).authenticated, 'failed', mode);
  }
  for (const mode of ['unreachable', 'failed-doctor', 'incomplete']) {
    const result = await probe(mode);
    assert.equal(result.reachability, 'failed');
    assert.equal(result.authenticated, 'not-run');
  }
  const wrongEnv = await probe('wrong-env');
  assert.equal(wrongEnv.conflict?.kind, 'env-conflict');
  assert.equal(wrongEnv.authenticated, 'not-run');
  const missing = await probe('missing');
  assert.equal(missing.reachability, 'passed');
  assert.equal(missing.authenticated, 'not-run');
  assert.equal((await probe('direct', { capabilities: NO_VERIFY_CAPS })).access, 'Direct');
});

test('verifyManagedMcpRead validates JSON-RPC 2.0 handshake, tool fallback, 401 revoked key, malformed/timeout, clean exit, and secret redaction', async () => {
  const dir = tempDir('managed-mcp-stdio');
  const fakeMcp = writeExecutableScript(dir, 'fake-mcp.mjs', `#!${process.execPath}
import readline from 'node:readline';
const mode = process.env.FAKE_MCP_MODE || 'pass';
if (process.env.STRADDLE_API_KEY) {
  process.stderr.write('LEAKED_SHELL_API_KEY\\n');
  process.exit(9);
}
if (mode === 'malformed') {
  process.stdout.write('not-json-at-all\\n');
  process.exit(0);
}
if (mode === 'timeout') {
  setInterval(() => {}, 1000);
} else {
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sawInitialized = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: mode === 'no-version' ? undefined : '2025-03-26', capabilities: {}, serverInfo: { name: 'fake-straddle', version: '1.0.0' } },
    }) + '\\n');
    if (mode === 'early') console.log(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }));
    return;
  }
  if (msg.method === 'notifications/initialized') {
    sawInitialized = true;
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (!sawInitialized) process.exit(10);
    if (name === 'straddle_api_read') {
      if (mode.startsWith('account-')) {
        const args = msg.params.arguments;
        if (args.operationId !== 'getAccount' || args.pathParams?.account_id !== 'acct_target') process.exit(11);
      } else {
        const operationId = mode === 'fallback' ? 'listAccounts' : 'listCustomers';
        if (JSON.stringify(msg.params.arguments) !== JSON.stringify({ operationId })) process.exit(11);
      }
    } else if (name !== 'straddle_get_account_context') process.exit(12);
    if (mode === 'revoked-rpc') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message: "Straddle Sandbox rejected the saved API key (revoked or wrong environment): sk_test_secret_mcp_111. Run 'straddle auth login --env sandbox'.",
        },
      }) + '\\n');
      return;
    }
    if (mode === 'revoked-tool-error') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { isError: true, content: [{ type: 'text', text: 'HTTP 401 Unauthorized (token=' + 'sk_test_secret_mcp_222)' }] },
      }) + '\\n');
      return;
    }
    if ((mode === 'fallback' || mode === 'account-fallback') && name === 'straddle_get_account_context') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Tool not found: straddle_get_account_context' },
      }) + '\\n');
      return;
    }
    const body = name === 'straddle_api_read'
      ? {
          environment: mode.endsWith('-wrong-env') ? 'production' : 'sandbox',
          operationId: mode.endsWith('-wrong-op') ? 'listAccounts' : msg.params.arguments.operationId,
          status: mode.endsWith('denied') ? 403 : mode.endsWith('revoked') ? 401 : 200,
          data: { data: { id: mode.endsWith('mismatch') ? 'acct_other' : 'acct_target' } },
        }
      : mode === 'direct' || mode === 'denied' || mode.startsWith('customer-') || mode.startsWith('account-restricted-')
        ? {
            environment: mode === 'customer-wrong-context' ? 'production' : 'sandbox',
            accounts: [],
            note: mode === 'customer-no-denial' ? undefined : 'This API key is not permitted to list accounts (403 on GET /v1/accounts).',
          }
        : {
            environment: mode === 'wrong-env' ? 'production' : 'sandbox',
            accounts: [{ id: 'acct_other' }, { id: mode === 'account-first-page' ? 'acct_target' : 'acct_second' }],
            accountsPageSize: 20,
          };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(body) }] },
    }) + '\\n');
    if (mode === 'trailing') process.stdout.write('invalid json\\n');
    if (mode === 'hang-exit') {
      setInterval(() => {}, 1000);
    }
  }
});
rl.on('close', () => {
  if (mode !== 'hang-exit' && mode !== 'timeout') process.exit(0);
});
}
`);

  const args = ['mcp', 'stdio', '--config', join(dir, 'fixture.toml')];
  const probe = (mode: string, opts: Parameters<typeof verifyManagedMcpRead>[3] = {}) =>
    verifyManagedMcpRead(fakeMcp, args, { PATH: process.env.PATH, FAKE_MCP_MODE: mode }, opts);
  const passed = await probe('pass');
  assert.equal(passed.status, 'passed');
  assert.equal(passed.authenticated, 'passed');
  assert.equal(passed.initialized, true);
  assert.equal(passed.cleanExit, true);
  assert.equal(passed.tool, 'straddle_get_account_context');
  assert.equal(passed.conflict, undefined);

  const scoped = { expectedAccountId: 'acct_target' };
  const onPage = await probe('account-first-page', scoped);
  assert.equal(onPage.status, 'passed');
  assert.equal(onPage.tool, 'straddle_get_account_context');
  for (const mode of ['account-later-page', 'account-fallback']) {
    const lookup = await probe(mode, scoped);
    assert.equal(lookup.status, 'passed', mode);
    assert.equal(lookup.tool, 'straddle_api_read', mode);
  }
  for (const [mode, conflict] of [
    ['pass', undefined], ['denied', 'access-denied'], ['mismatch', 'account-conflict'],
    ['wrong-env', 'env-conflict'], ['revoked', 'revoked-key'],
  ] as const) {
    const read = await probe(`account-restricted-${mode}`, scoped);
    assert.equal(read.tool, 'straddle_api_read', mode);
    assert.equal(read.status, conflict ? 'failed' : 'passed', mode);
    assert.equal(read.conflict?.kind, conflict, mode);
  }
  for (const mode of ['account-mismatch', 'account-wrong-env', 'account-wrong-op', 'account-denied']) {
    const mismatch = await probe(mode, scoped);
    assert.equal(mismatch.status, 'failed', mode);
    assert.equal(mismatch.authenticated, 'failed', mode);
    assert.equal(mismatch.cleanExit, true, mode);
  }

  const fallback = await probe('fallback');
  assert.equal(fallback.status, 'passed');
  assert.equal(fallback.authenticated, 'passed');
  assert.equal(fallback.tool, 'straddle_api_read');
  assert.equal(fallback.cleanExit, true);

  const direct = await probe('direct');
  assert.equal(direct.status, 'passed');
  assert.equal(direct.tool, 'straddle_api_read');
  for (const mode of ['customer-wrong-env', 'customer-wrong-op', 'customer-wrong-context', 'customer-no-denial']) {
    assert.equal((await probe(mode)).status, 'failed', mode);
  }

  const revokedRpc = await probe('revoked-rpc');
  assert.equal(revokedRpc.status, 'failed');
  assert.equal(revokedRpc.authenticated, 'failed');
  assert.equal(revokedRpc.initialized, true);
  assert.equal(revokedRpc.cleanExit, true);
  assert.equal(revokedRpc.conflict?.kind, 'revoked-key');
  assert.doesNotMatch(JSON.stringify(revokedRpc), /sk_test_secret_mcp_111/);

  const revokedTool = await probe('revoked-tool-error');
  assert.equal(revokedTool.status, 'failed');
  assert.equal(revokedTool.authenticated, 'failed');
  assert.equal(revokedTool.conflict?.kind, 'revoked-key');
  assert.doesNotMatch(JSON.stringify(revokedTool), /sk_test_secret_mcp_222/);

  for (const mode of ['no-version', 'early', 'trailing', 'wrong-env', 'denied']) {
    assert.equal((await probe(mode)).status, 'failed', mode);
  }
  const cancelled = await probe('pass', { signal: AbortSignal.abort() });
  assert.equal(cancelled.authenticated, 'not-run');
  assert.equal(cancelled.initialized, false);
  const wrongEnv = await verifyManagedMcpRead(fakeMcp, [...args, '--env', 'production'], {});
  assert.equal(wrongEnv.status, 'not-run');
  const shellConflict = await verifyManagedMcpRead(fakeMcp, args, { STRADDLE_API_KEY: 'sk_test_shell' });
  assert.equal(shellConflict.conflict?.kind, 'shell-cli-conflict');
  assert.equal(shellConflict.status, 'not-run');

  const malformed = await probe('malformed');
  assert.equal(malformed.status, 'failed');
  assert.equal(malformed.authenticated, 'not-run');
  assert.match(malformed.detail ?? '', /malformed/i);

  const timedOut = await probe('timeout', { timeoutMs: 150, exitTimeoutMs: 100 });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.authenticated, 'not-run');
  assert.equal(timedOut.cleanExit, false);

  const hungExit = await probe('hang-exit', { timeoutMs: 2000, exitTimeoutMs: 120 });
  assert.equal(hungExit.status, 'failed');
  assert.equal(hungExit.cleanExit, false);
  assert.equal(hungExit.authenticated, 'not-run');
  assert.match(hungExit.detail ?? '', /exit cleanly/i);
});

test('managed Production reads use only the production slot, reject discovery alone and fail closed on conflicts', async () => {
  const dir = tempDir('mcp-prod-denied');
  const configPath = join(dir, 'config.toml');
  writeFileSync(configPath, 'environment = "production"\n');

  assert.equal(classifyAuthFailureText('Error: HTTP 401 Unauthorized: previously forbidden (403)')?.kind, 'revoked-key');
  assert.equal(classifyAuthFailureText('Error: HTTP 403 Forbidden')?.kind, 'access-denied');
  assert.equal(classifyAuthFailureText('403 Forbidden; network operation failed')?.kind, 'access-denied');
  assert.equal(classifyAuthFailureText('insufficient permissions for this account')?.kind, 'access-denied');
  assert.equal(classifyAuthFailureText('access denied')?.kind, 'access-denied');
  assert.equal(classifyAuthFailureText('wrong_environment: expected sandbox')?.kind, 'env-conflict');
  assert.equal(classifyAuthFailureText('HTTP 429 rate limit exceeded (forbidden temporarily)'), undefined);
  assert.equal(classifyAuthFailureText('HTTP 503 service unavailable'), undefined);
  assert.equal(classifyAuthFailureText('timed out waiting for response'), undefined);

  const fakeMcp = writeExecutableScript(dir, 'fake-prod-mcp.mjs', `#!${process.execPath}
import readline from 'node:readline';
const mode = process.env.FAKE_MODE || 'prod-pass';
if (process.argv.slice(2).join(' ') !== ${JSON.stringify(`mcp stdio --config ${configPath} --env production`)}) {
  process.stderr.write('unexpected args: ' + process.argv.slice(2).join(' ') + '\\n');
  process.exit(8);
}
if (process.env.STRADDLE_API_KEY || process.env.STRADDLE_ENVIRONMENT !== 'production' || process.env.STRADDLE_BASE_URL !== 'https://production.straddle.com') {
  process.stderr.write('unexpected env\\n');
  process.exit(9);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake-prod', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'straddle_get_account_context' }] },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    if (mode === 'rpc-403') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        error: { code: -32003, message: 'HTTP 403 Forbidden: insufficient permissions' },
      }) + '\\n');
      return;
    }
    if (mode === 'tool-403') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { isError: true, content: [{ type: 'text', text: 'permission denied' }] },
      }) + '\\n');
      return;
    }
    if (mode === 'body-403') {
      if (msg.params.name === 'straddle_get_account_context') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ environment: 'production', accounts: [], note: '403 on GET /v1/accounts' }) }] },
        }) + '\\n');
        return;
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ environment: 'production', operationId: 'listCustomers', status: 403 }) }] },
      }) + '\\n');
      return;
    }
    if (mode === 'tools-list-only') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { tools: [{ name: 'straddle_get_account_context' }] },
      }) + '\\n');
      return;
    }
    const body = {
      environment: mode === 'wrong-env' ? 'sandbox' : 'production',
      accounts: [{ id: 'acct_prod_1' }],
      accountsPageSize: 20,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(body) }] },
    }) + '\\n');
  }
});
rl.on('close', () => process.exit(0));
`);

  const prodArgs = ['mcp', 'stdio', '--config', configPath, '--env', 'production'];
  const probe = (mode: string) => verifyManagedMcpRead(fakeMcp, prodArgs, { PATH: process.env.PATH, FAKE_MODE: mode }, { environment: 'production' });

  const prodPass = await probe('prod-pass');
  assert.equal(prodPass.status, 'passed');
  assert.equal(prodPass.authenticated, 'passed');
  assert.equal(prodPass.cleanExit, true);

  assert.equal((await probe('wrong-env')).conflict?.kind, 'env-conflict');
  assert.equal((await probe('tools-list-only')).status, 'failed');

  for (const deniedMode of ['rpc-403', 'tool-403', 'body-403']) {
    const res = await probe(deniedMode);
    assert.equal(res.status, 'failed', deniedMode);
    assert.equal(res.authenticated, 'failed', deniedMode);
    assert.equal(res.conflict?.kind, 'access-denied', deniedMode);
    assert.equal(res.conflict?.retryable, false, deniedMode);
  }

  const repo = nextRepo();
  const cli = { kind: 'bundled' as const, dir, path: fakeMcp, version: '1.4.0' };
  const store = { present: true, configPath, environmentsConfigured: ['production' as const] };
  const env = { STRADDLE_API_KEY: 'sk_live_shell_override', STRADDLE_BASE_URL: 'https://custom.straddle.example' };
  const expected = { command: fakeMcp, args: prodArgs, environment: 'production' };
  assert.deepEqual(offlineManagedMcpServer(repo, env, 'production', undefined, cli, store, FULL_CAPS).server, expected);
  const plan = upfrontSetupPlan({
    repo, env, environment: 'production', client: 'claude', mode: 'auto', skills: ['straddle-audit'],
    cli, cliStoreResult: store, cliCapabilities: FULL_CAPS,
  });
  assert.deepEqual(plan.managedMcp, expected);
  assert.equal(plan.reconciled.snapshot.credentials, 'saved-cli-production');
});

test('writeSandboxEnv rejects Production, unignored/tracked git files, symlinks, outside-repo paths, browser-exposed hazards, and preserves already_set without reading .env contents', () => {
  const repo = realpathSync(nextRepo());
  const home = tempDir('write-env-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: process.env.PATH };
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.email', 'test@straddle.invalid'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo }).status, 0);

  const prod = writeSandboxEnv(repo, '.env.local', env, process.platform, 'production');
  assert.equal(prod.kind, 'failed');
  assert.match(prod.reason, /Sandbox/i);

  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
  const unignored = writeSandboxEnv(repo, '.env.local', env, process.platform, 'sandbox');
  assert.equal(unignored.kind, 'failed');
  assert.match(unignored.reason, /not ignored by \.gitignore/i);

  writeFileSync(join(repo, '.env.tracked'), 'FOO=1\n', 'utf8');
  assert.equal(spawnSync('git', ['add', '-f', '.env.tracked'], { cwd: repo }).status, 0);
  writeFileSync(join(repo, '.gitignore'), '.env.local\n.env.tracked\n', 'utf8');
  const tracked = writeSandboxEnv(repo, '.env.tracked', env, process.platform, 'sandbox');
  assert.equal(tracked.kind, 'failed');
  assert.match(tracked.reason, /tracked by Git/i);

  const outsideFile = join(tempDir('outside-target'), '.env.local');
  writeFileSync(outsideFile, 'EXISTING=1\n', 'utf8');
  symlinkSync(outsideFile, join(repo, '.env.symlink'));
  const sym = writeSandboxEnv(repo, '.env.symlink', env, process.platform, 'sandbox');
  assert.equal(sym.kind, 'failed');
  assert.match(sym.reason, /symlink/i);
  symlinkSync(join(repo, '.env.does-not-exist'), join(repo, '.env.dangling'));
  const dangling = writeSandboxEnv(repo, '.env.dangling', env, process.platform, 'sandbox');
  assert.equal(dangling.kind, 'failed');
  assert.match(dangling.reason, /symlink/i);
  symlinkSync(home, join(repo, 'linked-parent'), 'dir');
  const linked = writeSandboxEnv(repo, 'linked-parent/.env.local', env);
  assert.equal(linked.kind, 'failed');
  assert.match(linked.reason, /symlink/i);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = join(repo, 'locked');
    mkdirSync(locked, { mode: 0o000 });
    try {
      const denied = writeSandboxEnv(repo, 'locked/.env.local', env);
      assert.equal(denied.kind, 'failed');
      assert.match(denied.reason, /permissions/i);
    } finally {
      chmodSync(locked, 0o700);
    }
  }

  const outsideRel = writeSandboxEnv(repo, '../.env.local', env, process.platform, 'sandbox');
  assert.equal(outsideRel.kind, 'failed');
  assert.match(outsideRel.reason, /outside the project repository/i);

  const outsideAbs = writeSandboxEnv(repo, outsideFile, env, process.platform, 'sandbox');
  assert.equal(outsideAbs.kind, 'failed');
  assert.match(outsideAbs.reason, /outside the project repository/i);

  mkdirSync(join(repo, 'public'), { recursive: true });
  for (const badPath of ['NEXT_PUBLIC_.env', 'VITE_.env', 'public/.env.local', '.env.public', '.env.production']) {
    const res = writeSandboxEnv(repo, badPath, env, process.platform, 'sandbox');
    assert.equal(res.kind, 'failed', badPath);
    assert.match(res.reason, /browser-exposed|Refusing/i, badPath);
  }

  const gitRedirect = writeSandboxEnv(repo, '.env.local', { ...env, GIT_DIR: '/tmp/other' }, process.platform, 'sandbox');
  assert.equal(gitRedirect.kind, 'failed');
  assert.match(gitRedirect.reason, /GIT_DIR/);

  const stubRoot = realpathSync(tempDir('write-env-stub-root'));
  mkdirSync(join(stubRoot, 'node_modules', '@straddlecom'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(stubRoot, 'package.json'));
  cpSync(join(ROOT, 'src'), join(stubRoot, 'src'), { recursive: true });
  for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
    if (entry !== '@straddlecom') symlinkSync(join(ROOT, 'node_modules', entry), join(stubRoot, 'node_modules', entry));
  }
  const stubBin = join(stubRoot, 'stub-straddle');
  writeExecutableScript(stubRoot, 'stub-straddle', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "straddle 1.4.0"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "write-env" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--force" ]; then
      echo "Error: --force must never be passed" >&2
      exit 9
    fi
  done
  case "$STUB_WRITE_MODE" in
    browser-key)
      echo '{"written":true,"path":".env.local","keys":["NEXT_PUBLIC_STRADDLE_API_KEY"]}'
      exit 0
      ;;
    vite-key)
      echo '{"written":true,"path":".env.local","keys":["VITE_STRADDLE_API_KEY"]}'
      exit 0
      ;;
    cobra-parent)
      echo 'Usage: straddle auth [command]'
      exit 0
      ;;
    already)
      echo '{"written":false,"reason":"already_set","path":".env.local","keys":["STRADDLE_ENVIRONMENT","STRADDLE_API_KEY"]}'
      exit 0
      ;;
    *)
      echo '{"written":true,"path":".env.local","keys":["STRADDLE_ENVIRONMENT","STRADDLE_API_KEY"]}'
      exit 0
      ;;
  esac
fi
exit 1
`);
  writeFiles(join(stubRoot, 'node_modules', '@straddlecom', 'cli'), {
    'package.json': JSON.stringify({ name: '@straddlecom/cli', version: '1.4.0', exports: { '.': './resolve.js', './resolve': './resolve.js' } }),
    'resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(stubBin)} };\n`,
  });

  // Exercise the CLI response handling with a write-only target.
  const envFile = join(repo, '.env.local');
  writeFileSync(envFile, 'STRADDLE_API_KEY=sk_test_never_read_by_wizard\n', 'utf8');
  chmodSync(envFile, 0o200);

  const sub = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import assert from 'node:assert/strict';
    import { writeSandboxEnv } from ${JSON.stringify(join(stubRoot, 'src', 'sandbox.ts'))};
    const repo = ${JSON.stringify(repo)};
    const base = { HOME: ${JSON.stringify(home)}, USERPROFILE: ${JSON.stringify(home)}, PATH: process.env.PATH };

    const browserKey = writeSandboxEnv(repo, '.env.local', { ...base, STUB_WRITE_MODE: 'browser-key' });
    assert.equal(browserKey.kind, 'failed');
    assert.match(browserKey.reason, /NEXT_PUBLIC_STRADDLE_API_KEY/);

    const viteKey = writeSandboxEnv(repo, '.env.local', { ...base, STUB_WRITE_MODE: 'vite-key' });
    assert.equal(viteKey.kind, 'failed');
    assert.match(viteKey.reason, /VITE_STRADDLE_API_KEY/);

    const cobraParent = writeSandboxEnv(repo, '.env.local', { ...base, STUB_WRITE_MODE: 'cobra-parent' });
    assert.equal(cobraParent.kind, 'unsupported');

    const already = writeSandboxEnv(repo, '.env.local', { ...base, STUB_WRITE_MODE: 'already' });
    assert.equal(already.kind, 'already_set');
    assert.deepEqual(already.keys, ['STRADDLE_ENVIRONMENT', 'STRADDLE_API_KEY']);
    assert.doesNotMatch(JSON.stringify(already), /sk_test_never_read_by_wizard/);

    const ok = writeSandboxEnv(repo, '.env.local', { ...base, STUB_WRITE_MODE: 'ok' });
    assert.equal(ok.kind, 'written');
    assert.deepEqual(ok.keys, ['STRADDLE_ENVIRONMENT', 'STRADDLE_API_KEY']);
    `,
  ], { encoding: 'utf8' });
  chmodSync(envFile, 0o600);
  assert.equal(sub.status, 0, sub.stdout + sub.stderr);
});

test('detectSandboxConflicts catches offline runtimeContext conflicts without leaking raw paths', () => {
  const errored = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    { runtimeContext: { error: 'Straddle CLI runtime context is invalid.' } },
  );
  assert.deepEqual(errored.map((c) => c.kind), ['account-conflict']);
  assert.equal(errored[0]?.retryable, true);
  assert.doesNotMatch(errored[0]?.detail ?? '', /\/home\/|\/Users\/|platform\.toml/);

  const envMismatch = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    { runtimeContext: { environment: 'https://production.straddle.com' } },
  );
  assert.deepEqual(envMismatch.map((c) => c.kind), ['env-conflict']);

  const directWithActing = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    { runtimeContext: { environment: 'https://sandbox.straddle.com', integrationType: 'account', actingAccount: 'acct_emb_1' } },
  );
  assert.deepEqual(directWithActing.map((c) => c.kind), ['account-conflict']);
  assert.match(directWithActing[0]?.detail ?? '', /Direct integration cannot use an embedded acting account/);

  const directVsEmbedWorkspace = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    {
      workspace: {
        business_name: 'Embed Co',
        workspace_type: 'saas',
        organization_id: null,
        account_id: null,
        platform_id: 'plat_123',
      },
      runtimeContext: { environment: 'https://sandbox.straddle.com', integrationType: 'account' },
    },
  );
  assert.deepEqual(directVsEmbedWorkspace.map((c) => c.kind), ['account-conflict']);

  const marketplace = { integrationType: 'marketplace' } as const;
  const workspace = { business_name: 'SaaS Co', workspace_type: 'saas' as const, organization_id: null, account_id: null, platform_id: 'plat_1' };
  const workspaceMismatch = detectSandboxConflicts({}, { workspace, runtimeContext: marketplace });
  assert.deepEqual(workspaceMismatch.map(c => c.kind), ['account-conflict']);
  const modelMismatch = detectSandboxConflicts({}, { expectedModel: 'marketplace', access: 'Embed', runtimeContext: { integrationType: 'saas' } });
  assert.deepEqual(modelMismatch.map(c => c.kind), ['account-conflict']);
  const sharedMismatch = detectSandboxConflicts({}, { expectedModel: 'SaaS', workspace, runtimeContext: marketplace });
  assert.deepEqual(sharedMismatch.map(c => c.kind), ['account-conflict']);
  assert.deepEqual(detectSandboxConflicts({}, { expectedModel: 'marketplace', runtimeContext: marketplace }), []);

  const saasVsDirectModel = detectSandboxConflicts(
    { STRADDLE_ENVIRONMENT: 'sandbox' },
    {
      expectedModel: 'direct',
      runtimeContext: { environment: 'https://sandbox.straddle.com', integrationType: 'saas', actingAccount: 'acct_emb_1' },
    },
  );
  assert.deepEqual(saasVsDirectModel.map((c) => c.kind), ['account-conflict']);

  assert.deepEqual(
    detectSandboxConflicts(
      { STRADDLE_ENVIRONMENT: 'sandbox' },
      {
        expectedModel: 'SaaS',
        runtimeContext: { environment: 'https://sandbox.straddle.com', integrationType: 'saas', actingAccount: 'acct_emb_1' },
      },
    ),
    [],
  );
});
