import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { straddleConfiguration } from '../src/configuration.ts';
import {
  cliStore,
  detectSandboxConflicts,
  probeCliCapabilities,
} from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { nextRepo, tempDir } from './helpers.ts';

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
