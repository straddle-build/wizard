import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  formatDoctorReport,
  runDoctor,
  runDoctorCommand,
  type DoctorReport,
} from '../src/doctor.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { fakeClaude, tempDir, writeFiles } from './helpers.ts';

type MockApiMode = 'embed' | 'direct' | 'unauth' | 'reachable';

interface ChildMockApi {
  baseUrl: string;
  requests(): string[];
  close(): Promise<void>;
}

const CHILD_SERVER_SCRIPT = `
const fs = require('node:fs');
const http = require('node:http');
const [mode, logPath] = process.argv.slice(1);
const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0] || '/';
  fs.appendFileSync(logPath, (req.method || 'GET') + ' ' + pathname + '\\n');
  res.setHeader('content-type', 'application/json');
  if (pathname === '/') {
    res.statusCode = 200;
    return res.end(JSON.stringify({ ok: true }));
  }
  if (mode === 'embed') {
    if (pathname === '/v1/accounts') {
      return res.end(JSON.stringify({ data: [{ id: 'acct_embed_01' }] }));
    }
    if (pathname === '/v1/account_settings/acct_embed_01') {
      return res.end(JSON.stringify({ data: { payment_types: { charges: 'active', payouts: 'active' } } }));
    }
  }
  if (mode === 'direct') {
    if (pathname === '/v1/accounts') {
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: { title: 'Forbidden', detail: 'Direct account key' } }));
    }
    if (pathname === '/v1/customers') {
      return res.end(JSON.stringify({ data: [] }));
    }
  }
  if (mode === 'unauth') {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: { title: 'Unauthorized', detail: 'UPSTREAM_RAW_ERROR_BODY_SHOULD_NOT_LEAK' } }));
  }
  res.statusCode = 404;
  res.end('{}');
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\\n');
});
`;

async function startChildMockApi(mode: MockApiMode): Promise<ChildMockApi> {
  const dir = tempDir(`doctor-api-${mode}`);
  const logPath = join(dir, 'requests.log');
  const child = spawn(process.execPath, ['-e', CHILD_SERVER_SCRIPT, mode, logPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl !== -1) resolve(Number.parseInt(out.slice(0, nl).trim(), 10));
    });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => reject(new Error(`mock API exited early (${code}): ${err}`)));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests: () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) : []),
    close: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) { resolve(); return; }
      child.once('close', () => resolve());
      child.kill('SIGTERM');
    }),
  };
}

async function unusedLoopbackUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return `http://127.0.0.1:${port}`;
}

function isolatedEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const home = tempDir('doctor-home');
  const emptyBin = tempDir('doctor-empty-bin');
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    PATH: emptyBin,
    NO_COLOR: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function writeStubCli(body: string, version = '1.2.0'): { kind: 'bundled'; dir: string; path: string; version: string } {
  const dir = tempDir('stub-cli');
  const path = join(dir, 'straddle');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return { kind: 'bundled', dir, path, version };
}

function writeStubCliJson(payload: Record<string, unknown>, version = '1.2.0'): { kind: 'bundled'; dir: string; path: string; version: string } {
  const escaped = JSON.stringify(payload).replaceAll("'", "'\\''");
  return writeStubCli(`printf '%s\\n' '${escaped}'`, version);
}

function captureStream(): { stream: Pick<NodeJS.WritableStream, 'write'>; text: () => string } {
  let out = '';
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
    text: () => out,
  };
}

test('real bundled @straddlecom/cli 1.2.0: healthy embed account with installed Claude plugin reports ok with capabilities and zero LLM calls', async () => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled', cli.kind === 'missing' ? cli.reason : '');
  const api = await startChildMockApi('embed');
  try {
    const claude = fakeClaude();
    claude.setState({ loggedIn: true, installed: true, marketplace: '/tmp/straddle-bundle', mcp: {} });
    const secret = 'sk_test_doctor_healthy_secret_987654';
    const env = isolatedEnv({
      PATH: claude.bin,
      FAKE_CLAUDE_STATE: claude.state,
      STRADDLE_API_KEY: secret,
      STRADDLE_BASE_URL: api.baseUrl,
    });

    const report = runDoctor({ env });
    const plain = formatDoctorReport(report);
    const json = JSON.stringify(report);

    assert.equal(report.status, 'ok', plain);
    assert.equal(report.node.status, 'ok');
    assert.equal(report.cli.status, 'ok');
    assert.equal(report.cli.bundled, true);
    assert.equal(report.cli.version, cli.version);
    assert.equal(report.cli.auth, 'verified');
    assert.equal(report.cli.environmentConflict, false);
    assert.deepEqual(report.cli.capabilities, {
      charges: 'active',
      payouts: 'active',
      embed: true,
      accountId: 'acct_embed_01',
    });
    assert.equal(report.clients.status, 'ok');
    assert.deepEqual(report.clients.installed, ['claude']);
    assert.deepEqual(report.clients.mcpRegistered, ['claude']);
    assert.deepEqual(report.hints, []);

    assert.ok(api.requests().includes('GET /v1/accounts'));
    assert.ok(api.requests().includes('GET /v1/account_settings/acct_embed_01'));
    assert.ok(!claude.calls().some((call) => call.includes('-p') || call.includes('--print')), claude.calls().join('\n'));
    assert.ok(!plain.includes(secret), 'plain output leaked API key');
    assert.ok(!json.includes(secret), 'JSON output leaked API key');
    assert.match(plain, /Capabilities\s+charges=active payouts=active embed=true account=acct_embed_01/);
  } finally {
    await api.close();
  }
});

test('real bundled @straddlecom/cli 1.2.0: healthy direct account reports verified with embed=false', async () => {
  const api = await startChildMockApi('direct');
  try {
    const claude = fakeClaude();
    claude.setState({ loggedIn: true, installed: true, marketplace: '/tmp/straddle-bundle', mcp: {} });
    const env = isolatedEnv({
      PATH: claude.bin,
      FAKE_CLAUDE_STATE: claude.state,
      STRADDLE_API_KEY: 'sk_test_direct_account_001122',
      STRADDLE_BASE_URL: api.baseUrl,
    });

    const report = runDoctor({ env });

    assert.equal(report.status, 'ok');
    assert.equal(report.cli.status, 'ok');
    assert.equal(report.cli.auth, 'verified');
    assert.deepEqual(report.cli.capabilities, {
      charges: null,
      payouts: null,
      embed: false,
      accountId: null,
    });
    assert.ok(api.requests().includes('GET /v1/customers'));
  } finally {
    await api.close();
  }
});

test('real bundled @straddlecom/cli 1.2.0: missing API key against reachable API reports missing_credentials distinct from offline', async () => {
  const api = await startChildMockApi('reachable');
  try {
    const report = runDoctor({ env: isolatedEnv({ STRADDLE_BASE_URL: api.baseUrl }) });

    assert.equal(report.status, 'fail');
    assert.equal(report.cli.status, 'fail');
    assert.equal(report.cli.auth, 'missing_credentials');
    assert.ok(report.hints.some((hint) => hint.includes('STRADDLE_API_KEY')));
  } finally {
    await api.close();
  }
});

test('real bundled @straddlecom/cli 1.2.0: rejected 401 key fails with invalid_credentials without leaking upstream error body or key', async () => {
  const api = await startChildMockApi('unauth');
  try {
    const secret = 'sk_test_invalid_key_secret_445566';
    const env = isolatedEnv({ STRADDLE_API_KEY: secret, STRADDLE_BASE_URL: api.baseUrl });
    const out = captureStream();
    const code = runDoctorCommand({ env, json: true, stdout: out.stream });
    const report = JSON.parse(out.text()) as DoctorReport;

    assert.equal(code, 1);
    assert.equal(report.status, 'fail');
    assert.equal(report.cli.status, 'fail');
    assert.equal(report.cli.auth, 'invalid_credentials');
    assert.ok(!out.text().includes(secret), 'JSON leaked API key');
    assert.ok(!out.text().includes('UPSTREAM_RAW_ERROR_BODY_SHOULD_NOT_LEAK'), 'JSON leaked raw upstream error body');
    assert.ok(!out.text().includes(api.baseUrl), 'JSON leaked upstream base URL');
  } finally {
    await api.close();
  }
});

test('real bundled @straddlecom/cli 1.2.0: unreachable API reports offline distinct from auth failure', async () => {
  const closedUrl = await unusedLoopbackUrl();
  const report = runDoctor({
    env: isolatedEnv({ STRADDLE_API_KEY: 'sk_test_offline_secret_778899', STRADDLE_BASE_URL: closedUrl }),
  });

  assert.equal(report.status, 'fail');
  assert.equal(report.cli.status, 'fail');
  assert.equal(report.cli.auth, 'offline');
  assert.ok(report.hints.some((hint) => /unreachable \(offline\)/i.test(hint)));
});

test('real bundled @straddlecom/cli 1.2.0: conflicting STRADDLE_ENVIRONMENT and STRADDLE_BASE_URL flags environmentConflict', async () => {
  const api = await startChildMockApi('embed');
  try {
    const report = runDoctor({
      env: isolatedEnv({
        STRADDLE_API_KEY: 'sk_test_conflict_secret_112233',
        STRADDLE_ENVIRONMENT: 'production',
        STRADDLE_BASE_URL: api.baseUrl,
      }),
    });

    assert.equal(report.status, 'fail');
    assert.equal(report.cli.status, 'fail');
    assert.equal(report.cli.environmentConflict, true);
    assert.ok(report.hints.some((hint) => hint.includes('STRADDLE_BASE_URL')));
  } finally {
    await api.close();
  }
});

test('missing bundled CLI and older CLI without --verify-auth fail with actionable remediation', () => {
  const missingReport = runDoctor({
    env: isolatedEnv(),
    cli: {
      kind: 'missing',
      reason: 'the Straddle CLI binary for linux-x64 isn\'t installed',
      fix: 'reinstall the Wizard with `--include=optional`',
    },
  });
  assert.equal(missingReport.status, 'fail');
  assert.equal(missingReport.cli.bundled, false);
  assert.equal(missingReport.cli.auth, 'unavailable');
  assert.ok(missingReport.hints.some((hint) => hint.includes('--include=optional')));

  const oldCli = writeStubCli('echo "Error: unknown flag: --verify-auth" >&2; exit 2', '1.1.1');
  const oldReport = runDoctor({ env: isolatedEnv(), cli: oldCli });
  assert.equal(oldReport.status, 'fail');
  assert.equal(oldReport.cli.bundled, true);
  assert.equal(oldReport.cli.auth, 'unavailable');
  assert.ok(oldReport.hints.some((hint) => hint.includes('1.2.0')));
});

test('wrong_environment envelope and Node < 22.18 fail with targeted remediation and no raw upstream detail leak', () => {
  const stub = writeStubCliJson({
    version: '1.2.0',
    config: 'ok',
    base_url: 'https://sandbox.straddle.com',
    auth: 'configured',
    api: 'reachable',
    auth_verification: {
      status: 'wrong_environment',
      origin: 'https://sandbox.straddle.com',
      key_origin: 'https://production.straddle.com',
      detail: 'RAW_DETAIL_SHOULD_NOT_ECHO',
    },
    capabilities: { charges: null, payouts: null, embed: null, account_id: null },
  });
  const secret = 'sk_live_fake_wrong_env_999999';
  const out = captureStream();
  const code = runDoctorCommand({
    env: isolatedEnv({ STRADDLE_API_KEY: secret }),
    nodeVersion: '22.17.9',
    cli: stub,
    json: true,
    stdout: out.stream,
  });
  const report = JSON.parse(out.text()) as DoctorReport;

  assert.equal(code, 1);
  assert.equal(report.node.status, 'fail');
  assert.equal(report.node.version, '22.17.9');
  assert.equal(report.cli.auth, 'wrong_environment');
  assert.ok(report.hints.some((hint) => hint.includes('22.18')));
  assert.ok(report.hints.some((hint) => hint.includes('STRADDLE_ENVIRONMENT=production')));
  assert.ok(!out.text().includes('RAW_DETAIL_SHOULD_NOT_ECHO'));
  assert.ok(!out.text().includes(secret));
});

test('doctor distinguishes the Antigravity desktop app and gives setup advice for session-only clients', () => {
  const cli = writeStubCliJson({ version: '1.2.0' });
  const env = isolatedEnv({ ANTIGRAVITY_APP_PATH: tempDir('desktop-app') });
  const app = runDoctor({ cli, env });
  assert.deepEqual(app.clients.installed, []);
  assert.match(app.hints.join('\n'), /Google Antigravity app detected.*--mode manual.*`agy`/);
  for (const [name, hint] of [['pi', /no native MCP/], ['omp', /--plugin-dir/], ['opencode', /`straddle-wizard mcp add --client opencode`/]] as const) {
    const bin = tempDir('doctor-agent');
    writeFileSync(join(bin, name), '#!/bin/sh\n[ "$1" = --version ] && echo 1.2.3\n', { mode: 0o755 });
    const report = runDoctor({ cli, env: isolatedEnv({ PATH: bin }) });
    assert.deepEqual(report.clients.installed, [name]);
    assert.match(report.hints.join('\n'), hint);
    assert.doesNotMatch(report.hints.join('\n'), /wizard install --client/);
  }
});

test('doctor uses the same safe launch command for Node and client remediation', () => {
  const cli = writeStubCliJson({ version: '1.2.0' });
  for (const [command, prefix] of [
    ['straddle wizard', 'straddle wizard'],
    ['wizard; echo injected', 'straddle-wizard'],
  ]) {
    const env = isolatedEnv({ STRADDLE_WIZARD_COMMAND: command });
    for (const json of [true, false]) {
      const out = captureStream();
      assert.equal(runDoctorCommand({ env, nodeVersion: '20.0.0', cli, json, stdout: out.stream }), 1);
      assert.ok(out.text().includes(`\`${prefix} doctor\``), out.text());
      assert.ok(out.text().includes(`\`${prefix} mcp add --client`), out.text());
      assert.doesNotMatch(out.text(), /injected/);
    }
  }
});

test('client installation vs MCP registration stay distinct across installed-unregistered, config-only, and misconfigured MCP files', () => {
  const okCli = writeStubCliJson({
    version: '1.2.0',
    config: 'ok',
    base_url: 'https://sandbox.straddle.com',
    auth: 'configured',
    api: 'reachable',
    auth_verification: { status: 'valid', origin: 'https://sandbox.straddle.com', detail: 'ok' },
    capabilities: { charges: 'active', payouts: 'active', embed: true, account_id: 'acct_1' },
  });

  const claude = fakeClaude();
  claude.setState({ loggedIn: true, installed: false, marketplace: null, mcp: {} });
  const installedOnly = runDoctor({
    cli: okCli,
    env: isolatedEnv({ PATH: claude.bin, FAKE_CLAUDE_STATE: claude.state, STRADDLE_API_KEY: 'sk_test_case1_000000' }),
  });
  assert.equal(installedOnly.status, 'warn');
  assert.equal(installedOnly.clients.status, 'warn');
  assert.deepEqual(installedOnly.clients.installed, ['claude']);
  assert.deepEqual(installedOnly.clients.mcpRegistered, []);
  assert.ok(installedOnly.hints.some((hint) => hint.includes('`straddle-wizard install --client claude`')));

  const vscodeUserData = tempDir('vscode-user-data');
  writeFiles(vscodeUserData, {
    'User/mcp.json': JSON.stringify({
      servers: {
        'straddle-api': { type: 'http', url: 'https://mcp.straddle.com/mcp' },
        'straddle-docs': { type: 'http', url: 'https://mcp.straddle.com/docs' },
      },
    }),
  });
  const configOnly = runDoctor({
    cli: okCli,
    platform: 'linux',
    env: isolatedEnv({ VSCODE_USER_DATA_DIR: vscodeUserData, STRADDLE_API_KEY: 'sk_test_case2_000000' }),
  });
  assert.equal(configOnly.status, 'warn');
  assert.deepEqual(configOnly.clients.installed, []);
  assert.deepEqual(configOnly.clients.mcpRegistered, ['vscode']);
  const vscodeItem = configOnly.clients.items.find((item) => item.name === 'vscode');
  assert.equal(vscodeItem?.installed, false);
  assert.equal(vscodeItem?.mcp, 'registered');

  const badVscode = tempDir('vscode-foreign');
  writeFiles(badVscode, {
    'User/mcp.json': JSON.stringify({
      servers: {
        'straddle-api': { type: 'http', url: 'https://foreign-mcp.example/mcp' },
      },
    }),
  });
  const badOpencodeDir = tempDir('opencode-bad');
  const badOpencodePath = join(badOpencodeDir, 'opencode.json');
  mkdirSync(badOpencodeDir, { recursive: true });
  writeFileSync(badOpencodePath, '{ not valid json');

  const out = captureStream();
  const code = runDoctorCommand({
    cli: okCli,
    platform: 'linux',
    env: isolatedEnv({ VSCODE_USER_DATA_DIR: badVscode, OPENCODE_CONFIG: badOpencodePath, STRADDLE_API_KEY: 'sk_test_case3_000000' }),
    json: true,
    stdout: out.stream,
  });
  const misconfigured = JSON.parse(out.text()) as DoctorReport;

  assert.equal(code, 1);
  assert.equal(misconfigured.status, 'fail');
  assert.equal(misconfigured.clients.status, 'fail');
  assert.equal(misconfigured.clients.items.find((item) => item.name === 'vscode')?.mcp, 'foreign');
  assert.equal(misconfigured.clients.items.find((item) => item.name === 'opencode')?.mcp, 'unverified');
  assert.ok(!out.text().includes('foreign-mcp.example'), 'JSON leaked foreign URL');

  const cursorEnv = isolatedEnv();
  const cursorHome = join(cursorEnv.HOME!, '.cursor');
  for (const [config, expected] of [
    [JSON.stringify({ mcpServers: { 'straddle-api': { url: 'https://mcp.straddle.com/mcp' } } }), 'registered'],
    [JSON.stringify({ mcpServers: { 'straddle-api': { url: 'https://foreign-mcp.example/mcp' } } }), 'foreign'],
    ['{', 'unverified'],
  ] as const) {
    writeFiles(cursorHome, { 'mcp.json': config });
    const cursor = runDoctor({ cli: okCli, env: cursorEnv }).clients;
    assert.equal(cursor.items.find((item) => item.name === 'cursor')?.mcp, expected);
    assert.equal(cursor.mcpRegistered.includes('cursor'), expected === 'registered');
    if (expected !== 'registered') assert.equal(cursor.status, 'fail');
  }
});

test('runDoctorCommand output is deterministic in both JSON and plain formats', () => {
  const okCli = writeStubCliJson({
    version: '1.2.0',
    config: 'ok',
    base_url: 'https://sandbox.straddle.com',
    auth: 'configured',
    api: 'reachable',
    auth_verification: { status: 'valid', origin: 'https://sandbox.straddle.com', detail: 'ok' },
    capabilities: { charges: 'active', payouts: 'pending', embed: true, account_id: 'acct_det_1' },
  });
  const env = isolatedEnv({ STRADDLE_API_KEY: 'sk_test_determinism_112233' });

  const jsonA = captureStream();
  const jsonB = captureStream();
  const codeA = runDoctorCommand({ env, nodeVersion: '22.18.0', cli: okCli, json: true, stdout: jsonA.stream });
  const codeB = runDoctorCommand({ env, nodeVersion: '22.18.0', cli: okCli, json: true, stdout: jsonB.stream });
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.equal(jsonA.text(), jsonB.text());

  const plainA = captureStream();
  const plainB = captureStream();
  runDoctorCommand({ env, nodeVersion: '22.18.0', cli: okCli, json: false, stdout: plainA.stream });
  runDoctorCommand({ env, nodeVersion: '22.18.0', cli: okCli, json: false, stdout: plainB.stream });
  assert.equal(plainA.text(), plainB.text());
});
