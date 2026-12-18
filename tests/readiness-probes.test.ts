import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { straddleConfiguration } from '../src/configuration.ts';
import {
  cliStore,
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

  // Real bundled CLI matches observed Cobra help behavior without throwing.
  const cli = bundledCli();
  if (cli.kind === 'bundled') {
    const realCaps = probeCliCapabilities(cli.path, { PATH: process.env.PATH }, cli.version);
    assert.equal(realCaps.version, cli.version);
    assert.equal(realCaps.doctor, true);
    assert.equal(realCaps.error, undefined);
  }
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

test('verifyCliSandbox distinguishes reachable-but-revoked, wrong_environment, skipped, unreachable, valid, and fallback probes', async () => {
  const dir = tempDir('verify-cli-modes');
  const repo = nextRepo();
  const configPath = join(dir, 'config.toml');
  const fakeCli = writeExecutableScript(dir, 'straddle-doctor-stub', `#!/bin/sh
if [ -n "$STRADDLE_API_KEY" ]; then
  echo "LEAKED_SHELL_KEY" >&2
  exit 9
fi
if [ "$1" = "doctor" ] && [ "$2" = "--verify-auth" ]; then
  case "$FAKE_MODE" in
    valid-embed)
      echo '{"api":"reachable (HTTP 404 at /)","auth":"configured","auth_verification":{"status":"valid","origin":"https://sandbox.straddle.com","detail":"authenticated GET /v1/accounts"},"capabilities":{"embed":true,"account_id":"acct_emb_1"}}'
      exit 0
      ;;
    valid-direct)
      echo '{"api":"reachable","auth":"configured","auth_verification":{"status":"valid","origin":"https://sandbox.straddle.com","detail":"authenticated GET /v1/customers"},"capabilities":{"embed":false,"account_id":null}}'
      exit 0
      ;;
    revoked)
      echo '{"api":"reachable (HTTP 404 at /)","auth":"configured","auth_verification":{"status":"invalid","origin":"https://sandbox.straddle.com","detail":"GET /v1/accounts returned HTTP 401 (sk_test_secret_leak_999)"}}'
      exit 0
      ;;
    wrong-env)
      echo '{"api":"reachable","auth":"configured","auth_verification":{"status":"wrong_environment","origin":"https://sandbox.straddle.com","key_origin":"https://production.straddle.com","detail":"key authenticates against https://production.straddle.com"}}'
      exit 0
      ;;
    skipped)
      echo '{"api":"reachable","auth":"configured","auth_verification":{"status":"skipped","origin":"https://sandbox.straddle.com","detail":"--dry-run sends no requests"}}'
      exit 0
      ;;
    unreachable)
      echo '{"api":"unreachable: dial tcp: lookup sandbox.straddle.com: no such host","auth":"configured","credentials":"skipped (API unreachable)"}'
      exit 0
      ;;
  esac
fi
if [ "$1" = "doctor" ] && [ "$2" = "--json" ]; then
  if [ "$FAKE_MODE" = "fb-unreachable" ]; then
    echo '{"api":"unreachable: connection refused","auth":"configured"}'
    exit 0
  fi
  echo '{"api":"reachable","auth":"configured"}'
  exit 0
fi
if [ "$1" = "accounts" ] && [ "$2" = "list" ]; then
  case "$FAKE_MODE" in
    fb-embed) echo '{"data":[{"id":"acct_fb_1"}]}'; exit 0 ;;
    fb-direct) echo 'Error: HTTP 403 Forbidden' >&2; exit 4 ;;
    fb-revoked) echo 'Error: HTTP 401 Unauthorized sk_test_secret_fb_777' >&2; exit 4 ;;
  esac
fi
if [ "$1" = "customers" ] && [ "$2" = "list" ]; then
  echo '{"data":[]}'
  exit 0
fi
exit 1
`);

  const baseEnv = { PATH: process.env.PATH, STRADDLE_ENVIRONMENT: 'sandbox' };

  const embed = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'valid-embed', STRADDLE_API_KEY: 'sk_test_shell_isolated' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(embed.reachability, 'passed');
  assert.equal(embed.authenticated, 'passed');
  assert.equal(embed.access, 'Embed');
  assert.equal(embed.accountId, 'acct_emb_1');
  assert.equal(embed.conflict, undefined);

  const modelMismatch = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'valid-embed' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS, expectedModel: 'direct',
  });
  assert.equal(modelMismatch.conflict?.kind, 'account-conflict');
  assert.equal(modelMismatch.conflict?.retryable, true);

  const direct = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'valid-direct' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(direct.reachability, 'passed');
  assert.equal(direct.authenticated, 'passed');
  assert.equal(direct.access, 'Direct');

  const revoked = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'revoked' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(revoked.reachability, 'passed');
  assert.equal(revoked.authenticated, 'failed');
  assert.equal(revoked.conflict?.kind, 'revoked-key');
  assert.equal(revoked.conflict?.retryable, true);
  assert.doesNotMatch(JSON.stringify(revoked), /sk_test_secret_leak_999/);

  const wrongEnv = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'wrong-env' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(wrongEnv.reachability, 'passed');
  assert.equal(wrongEnv.authenticated, 'failed');
  assert.equal(wrongEnv.conflict?.kind, 'env-conflict');

  const skipped = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'skipped' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(skipped.reachability, 'passed');
  assert.equal(skipped.authenticated, 'not-run');

  const unreachable = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'unreachable' }, {
    cliPath: fakeCli, configPath, capabilities: FULL_CAPS,
  });
  assert.equal(unreachable.reachability, 'failed');
  assert.equal(unreachable.authenticated, 'not-run');
  assert.equal(unreachable.conflict, undefined);

  const fbEmbed = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'fb-embed' }, {
    cliPath: fakeCli, configPath, capabilities: NO_VERIFY_CAPS,
  });
  assert.equal(fbEmbed.reachability, 'passed');
  assert.equal(fbEmbed.authenticated, 'passed');
  assert.equal(fbEmbed.access, 'Embed');
  assert.equal(fbEmbed.accountId, 'acct_fb_1');

  const fbDirect = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'fb-direct' }, {
    cliPath: fakeCli, configPath, capabilities: NO_VERIFY_CAPS,
  });
  assert.equal(fbDirect.reachability, 'passed');
  assert.equal(fbDirect.authenticated, 'passed');
  assert.equal(fbDirect.access, 'Direct');

  const fbRevoked = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'fb-revoked' }, {
    cliPath: fakeCli, configPath, capabilities: NO_VERIFY_CAPS,
  });
  assert.equal(fbRevoked.reachability, 'passed');
  assert.equal(fbRevoked.authenticated, 'failed');
  assert.equal(fbRevoked.conflict?.kind, 'revoked-key');
  assert.doesNotMatch(JSON.stringify(fbRevoked), /sk_test_secret_fb_777/);

  const fbUnreachable = await verifyCliSandbox(repo, { ...baseEnv, FAKE_MODE: 'fb-unreachable' }, {
    cliPath: fakeCli, configPath, capabilities: NO_VERIFY_CAPS,
  });
  assert.equal(fbUnreachable.reachability, 'failed');
  assert.equal(fbUnreachable.authenticated, 'not-run');
});

test('verifyManagedMcpRead validates JSON-RPC 2.0 handshake, tool fallback, 401 revoked key, malformed/timeout, clean exit, and secret redaction', async () => {
  const dir = tempDir('managed-mcp-stdio');
  const fakeMcp = join(dir, 'fake-mcp.mjs');
  writeFileSync(fakeMcp, `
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
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake-straddle', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') {
    sawInitialized = true;
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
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
    if (mode === 'fallback' && name === 'straddle_get_account_context') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Tool not found: straddle_get_account_context' },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: sawInitialized, tool: name }) }] },
    }) + '\\n');
    if (mode === 'hang-exit') {
      setInterval(() => {}, 1000);
    }
  }
});
rl.on('close', () => {
  if (mode !== 'hang-exit' && mode !== 'timeout') process.exit(0);
});
}
`, 'utf8');

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    STRADDLE_API_KEY: 'sk_test_must_be_stripped_by_environmentEnv',
  };

  const passed = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'pass' });
  assert.equal(passed.status, 'passed');
  assert.equal(passed.authenticated, 'passed');
  assert.equal(passed.initialized, true);
  assert.equal(passed.cleanExit, true);
  assert.equal(passed.tool, 'straddle_get_account_context');
  assert.equal(passed.conflict, undefined);

  const fallback = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'fallback' });
  assert.equal(fallback.status, 'passed');
  assert.equal(fallback.authenticated, 'passed');
  assert.equal(fallback.tool, 'straddle_api_read');
  assert.equal(fallback.cleanExit, true);

  const revokedRpc = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'revoked-rpc' });
  assert.equal(revokedRpc.status, 'failed');
  assert.equal(revokedRpc.authenticated, 'failed');
  assert.equal(revokedRpc.initialized, true);
  assert.equal(revokedRpc.cleanExit, true);
  assert.equal(revokedRpc.conflict?.kind, 'revoked-key');
  assert.doesNotMatch(JSON.stringify(revokedRpc), /sk_test_secret_mcp_111/);

  const revokedTool = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'revoked-tool-error' });
  assert.equal(revokedTool.status, 'failed');
  assert.equal(revokedTool.authenticated, 'failed');
  assert.equal(revokedTool.conflict?.kind, 'revoked-key');
  assert.doesNotMatch(JSON.stringify(revokedTool), /sk_test_secret_mcp_222/);

  const malformed = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'malformed' });
  assert.equal(malformed.status, 'failed');
  assert.equal(malformed.authenticated, 'not-run');
  assert.match(malformed.detail ?? '', /malformed/i);

  const timedOut = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'timeout' }, { timeoutMs: 150, exitTimeoutMs: 100 });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.authenticated, 'not-run');
  assert.equal(timedOut.cleanExit, false);

  const hungExit = await verifyManagedMcpRead(process.execPath, [fakeMcp], { ...baseEnv, FAKE_MCP_MODE: 'hang-exit' }, { timeoutMs: 2000, exitTimeoutMs: 120 });
  assert.equal(hungExit.status, 'failed');
  assert.equal(hungExit.cleanExit, false);
  assert.match(hungExit.detail ?? '', /exit cleanly/i);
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

  // Write-only .env.local (mode 0o200) proves Wizard never opens or reads .env* file contents.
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
