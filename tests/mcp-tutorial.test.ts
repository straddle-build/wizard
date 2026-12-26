import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { API_MCP_URL } from '../src/clients.ts';
import {
  MCP_PROTOCOL_VERSION,
  MCP_TUTORIAL_TOOL,
  runMcpTutorial,
  type McpTutorialOptions,
  type McpTutorialResult,
} from '../src/mcp-tutorial.ts';
import { WIZARD_VERSION } from '../src/version.ts';
import { CLI } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

interface HttpFixture {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

async function startFixtureServer(
  handler: (req: CapturedRequest, res: ServerResponse) => void | Promise<void>,
): Promise<HttpFixture> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      Promise.resolve(handler(captured, res)).catch((error) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function hostedFetchRouter(
  targetUrl: string,
  observed?: Array<{ url: string; redirect: RequestRedirect | undefined }>,
): typeof globalThis.fetch {
  return (input, init) => {
    const requestedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    observed?.push({ url: requestedUrl, redirect: init?.redirect });
    assert.equal(requestedUrl, API_MCP_URL, `expected request to ${API_MCP_URL}, got ${requestedUrl}`);
    return globalThis.fetch(targetUrl, init);
  };
}

async function runCaptured(options: Omit<McpTutorialOptions, 'stdout'>): Promise<{ code: number; output: string }> {
  let output = '';
  const code = await runMcpTutorial({
    ...options,
    stdout: {
      write(chunk: string | Uint8Array): boolean {
        output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
  });
  return { code, output };
}

async function runJson(options: Omit<McpTutorialOptions, 'stdout' | 'json'>): Promise<{ code: number; result: McpTutorialResult; raw: string }> {
  const { code, output } = await runCaptured({ ...options, json: true });
  return { code, result: JSON.parse(output) as McpTutorialResult, raw: output };
}

function snapshotTree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        files[`${key}/`] = 'dir';
        walk(full, key);
      } else {
        files[key] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root, '');
  return files;
}

const SANDBOX_CONTEXT = {
  environment: 'sandbox',
  policy: 'sandbox-read-write',
  writeToolsEnabled: true,
  availableReadOperations: 22,
  availableWriteOperations: 41,
  accounts: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      business_name: 'Acme Sandbox Private Corp',
      status: 'active',
      type: 'business',
      access_level: 'standard',
    },
  ],
  accountsPageSize: 20,
  hasMoreAccounts: false,
  totalAccounts: 1,
};

test('direct bearer runs the exact read-only MCP Streamable HTTP handshake against hosted mcp.straddle.com and proves Sandbox without printing account details', async () => {
  const bearerKey = 'sk_test_sandbox_secret_token_987654321';
  const server = await startFixtureServer((req, res) => {
    const rpc = JSON.parse(req.body) as { id?: number; method: string };
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-sandbox-001' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'straddle-mcp' } },
      }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify(SANDBOX_CONTEXT) }] },
      }));
      return;
    }
    res.writeHead(400);
    res.end('unexpected method');
  });

  try {
    const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const { code, result, raw } = await runJson({
      env: { STRADDLE_API_KEY: bearerKey, STRADDLE_ENVIRONMENT: 'sandbox' },
      fetch: hostedFetchRouter(server.url, calls),
    });

    assert.equal(code, 0);
    assert.deepEqual(result, {
      ok: true,
      endpoint: API_MCP_URL,
      authMode: 'bearer',
      tool: MCP_TUTORIAL_TOOL,
      environment: 'sandbox',
    });
    assert.ok(!raw.includes(bearerKey), 'secret must never appear in JSON output');
    assert.ok(!raw.includes('Acme Sandbox Private Corp'), 'account details must not be printed');
    assert.ok(!raw.includes('11111111-1111-4111-8111-111111111111'), 'account id must not be printed');

    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.url === API_MCP_URL && call.redirect === 'manual'));

    assert.equal(server.requests.length, 3);
    const [initReq, notifyReq, callReq] = server.requests as [CapturedRequest, CapturedRequest, CapturedRequest];
    for (const req of server.requests) {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, `Bearer ${bearerKey}`);
      assert.equal(req.headers['x-straddle-environment'], undefined);
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.headers.accept, 'application/json, text/event-stream');
      assert.equal(req.headers['user-agent'], `straddle-wizard/${WIZARD_VERSION}`);
    }

    assert.deepEqual(JSON.parse(initReq.body), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: '@straddlecom/wizard', version: WIZARD_VERSION },
      },
    });
    assert.deepEqual(JSON.parse(notifyReq.body), { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifyReq.headers['mcp-session-id'], 'sess-sandbox-001');
    assert.equal(notifyReq.headers['mcp-protocol-version'], '2025-06-18');

    assert.deepEqual(JSON.parse(callReq.body), {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'straddle_get_account_context', arguments: {} },
    });
    assert.equal(callReq.headers['mcp-session-id'], 'sess-sandbox-001');
    assert.equal(callReq.headers['mcp-protocol-version'], '2025-06-18');

    const human = await runCaptured({
      env: { STRADDLE_API_KEY: bearerKey },
      fetch: hostedFetchRouter(server.url),
    });
    assert.equal(human.code, 0);
    assert.match(human.output, /Environment\s+sandbox \(verified\)/);
    assert.match(human.output, /Tool\s+straddle_get_account_context \(read-only\)/);
    assert.match(human.output, /Repo changes\s+none/);
    assert.ok(!human.output.includes(bearerKey));
    assert.ok(!human.output.includes('Acme Sandbox Private Corp'));
  } finally {
    await server.close();
  }
});

test('parses text/event-stream SSE responses with keepalives, server notifications, and structuredContent', async () => {
  const server = await startFixtureServer((req, res) => {
    const rpc = JSON.parse(req.body) as { id?: number; method: string };
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end([
        ': keepalive',
        'event: message',
        'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}',
        '',
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } })}`,
        '',
      ].join('\r\n'));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end([
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
      '',
      `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: SANDBOX_CONTEXT, content: [{ type: 'text', text: JSON.stringify(SANDBOX_CONTEXT) }] } })}`,
      '',
    ].join('\n'));
  });

  try {
    const { code, result } = await runJson({
      env: {},
      fetch: hostedFetchRouter(server.url),
    });
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.authMode, 'oauth');
    assert.equal(result.environment, 'sandbox');
    assert.ok(server.requests.every((req) => req.headers.authorization === undefined));
  } finally {
    await server.close();
  }
});

test('keyless OAuth sends no Authorization header and fails with auth_required (never OAuth success) on 401 RFC 9728 challenge', async () => {
  const server = await startFixtureServer((_req, res) => {
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.straddle.com/.well-known/oauth-protected-resource"',
    });
    res.end(JSON.stringify({ error: 'unauthorized', detail: 'remote body should never be printed' }));
  });

  try {
    const { code, result, raw } = await runJson({
      env: {},
      fetch: hostedFetchRouter(server.url),
    });

    assert.equal(code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'auth_required');
    assert.equal(result.authMode, 'oauth');
    assert.equal(result.httpStatus, 401);
    assert.match(result.summary, /OAuth challenge received/);
    assert.match(result.remediation.join('\n'), /`straddle-wizard mcp add --client <client>`/);
    assert.match(result.remediation.join('\n'), /STRADDLE_API_KEY/);
    assert.ok(!raw.includes('remote body should never be printed'));
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]?.headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test('direct bearer 401/403 returns auth_failed remediation and never echoes remote body or secrets', async () => {
  const secret = 'sk_test_should_never_echo_424242';
  const server = await startFixtureServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Invalid Authorization: Bearer ${secret} \x1b]0;pwn\x07` }));
  });

  try {
    const { code, result, raw } = await runJson({
      env: { STRADDLE_API_KEY: secret },
      fetch: hostedFetchRouter(server.url),
    });

    assert.equal(code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'auth_failed');
    assert.equal(result.httpStatus, 401);
    assert.match(result.remediation.join('\n'), /straddle auth status --agent/);
    assert.ok(!raw.includes(secret));
    assert.ok(!raw.includes('\x1b'));
  } finally {
    await server.close();
  }
});

test('refuses production credentials and invalid config before sending any network request', async () => {
  let fetchCalls = 0;
  const countingFetch: typeof globalThis.fetch = () => {
    fetchCalls++;
    throw new Error('fetch should not be called');
  };

  const liveKey = 'sk_live_never_send_this_key_12345';
  const cases: Array<{ name: string; env: NodeJS.ProcessEnv; expectedCode: string }> = [
    { name: 'live key prefix', env: { STRADDLE_API_KEY: liveKey }, expectedCode: 'production_refused' },
    { name: 'production env with bearer', env: { STRADDLE_API_KEY: 'sk_test_ok_1234', STRADDLE_ENVIRONMENT: 'production' }, expectedCode: 'production_refused' },
    { name: 'production env keyless', env: { STRADDLE_ENVIRONMENT: 'Production' }, expectedCode: 'production_refused' },
    { name: 'production base url', env: { STRADDLE_BASE_URL: 'https://production.straddle.com' }, expectedCode: 'production_refused' },
    { name: 'whitespace-padded key', env: { STRADDLE_API_KEY: ' sk_test_padded_1234 ' }, expectedCode: 'unverified' },
    { name: 'newline key', env: { STRADDLE_API_KEY: 'sk_test_newline_1234\n' }, expectedCode: 'unverified' },
    { name: 'whitespace-only key', env: { STRADDLE_API_KEY: '   ' }, expectedCode: 'unverified' },
    { name: 'internal control character', env: { STRADDLE_API_KEY: 'sk_test_part\tpart' }, expectedCode: 'unverified' },
    { name: 'non-ASCII character', env: { STRADDLE_API_KEY: 'sk_test_part\u2603' }, expectedCode: 'unverified' },
  ];

  for (const tc of cases) {
    const { code, result, raw } = await runJson({ env: tc.env, fetch: countingFetch });
    assert.equal(code, 1, tc.name);
    assert.equal(result.ok, false, tc.name);
    assert.equal(result.code, tc.expectedCode, tc.name);
    assert.ok(!raw.includes(liveKey), `live key leaked in ${tc.name}`);
    assert.ok(!raw.includes('sk_test_'), `test key leaked in ${tc.name}`);
  }
  assert.equal(fetchCalls, 0);
});

test('refuses production and unverified straddle_get_account_context responses even on HTTP 200', async () => {
  const contexts: Array<{ name: string; toolResult: Record<string, unknown>; expectedCode: string }> = [
    {
      name: 'production environment',
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify({ environment: 'production', policy: 'production-read-only', accounts: [] }) }],
      },
      expectedCode: 'production_refused',
    },
    {
      name: 'sandbox env with contradictory production policy',
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify({ environment: 'sandbox', policy: 'production-read-only', accounts: [] }) }],
      },
      expectedCode: 'production_refused',
    },
    {
      name: 'missing environment field',
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify({ policy: 'sandbox-read-write', accounts: [] }) }],
      },
      expectedCode: 'unverified',
    },
    {
      name: 'unknown environment value',
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify({ environment: 'staging', policy: 'sandbox-read-write', accounts: [] }) }],
      },
      expectedCode: 'unverified',
    },
    {
      name: 'bare environment without account context metadata',
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify({ environment: 'sandbox' }) }],
      },
      expectedCode: 'unverified',
    },
    {
      name: 'conflicting structuredContent and text content',
      toolResult: {
        structuredContent: { environment: 'sandbox', policy: 'sandbox-read-write', accounts: [] },
        content: [{ type: 'text', text: JSON.stringify({ environment: 'production', policy: 'production-read-only', accounts: [] }) }],
      },
      expectedCode: 'unverified',
    },
    ...['text', 'structured'].map((source) => ({
      name: `Production policy only in ${source} content`,
      toolResult: {
        structuredContent: { ...SANDBOX_CONTEXT, policy: source === 'structured' ? 'production-read-only' : 'sandbox-read-write' },
        content: [{ type: 'text', text: JSON.stringify({ ...SANDBOX_CONTEXT, policy: source === 'text' ? 'production-read-only' : 'sandbox-read-write' }) }],
      },
      expectedCode: 'unverified',
    })),
    {
      name: 'tool isError true even with sandbox JSON in text',
      toolResult: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(SANDBOX_CONTEXT) }],
      },
      expectedCode: 'unverified',
    },
    {
      name: 'plain prose instead of structured JSON',
      toolResult: {
        content: [{ type: 'text', text: 'Connected to sandbox environment.' }],
      },
      expectedCode: 'unverified',
    },
  ];

  for (const tc of contexts) {
    const server = await startFixtureServer((req, res) => {
      const rpc = JSON.parse(req.body) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: tc.toolResult }));
    });
    try {
      const { code, result } = await runJson({ env: {}, fetch: hostedFetchRouter(server.url) });
      assert.equal(code, 1, tc.name);
      assert.equal(result.ok, false, tc.name);
      assert.equal(result.code, tc.expectedCode, tc.name);
    } finally {
      await server.close();
    }
  }
});

test('never follows HTTP redirects and ignores override env vars so keys only target fixed hosted mcp.straddle.com', async () => {
  const sink = await startFixtureServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const redirector = await startFixtureServer((_req, res) => {
    res.writeHead(307, { Location: sink.url });
    res.end();
  });

  try {
    const bearerKey = 'sk_test_never_forward_secret_999';
    const redirected = await runJson({
      env: {
        STRADDLE_API_KEY: bearerKey,
        STRADDLE_MCP_URL: sink.url,
        STRADDLE_WIZARD_MCP_URL: sink.url,
      },
      fetch: hostedFetchRouter(redirector.url),
    });
    assert.equal(redirected.code, 1);
    assert.equal(redirected.result.ok, false);
    assert.equal(redirected.result.code, 'unverified');
    assert.equal(redirected.result.httpStatus, 307);
    assert.equal(sink.requests.length, 0, 'redirect and override target must receive zero requests');
  } finally {
    await redirector.close();
    await sink.close();
  }
});

test('rejects unexpected Content-Type, JSON-RPC id mismatch, incomplete SSE, and oversized bodies', async () => {
  const htmlServer = await startFixtureServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Captive portal</body></html>');
  });
  const mismatchServer = await startFixtureServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 999, result: { protocolVersion: '2025-03-26' } }));
  });
  const emptySseServer = await startFixtureServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n');
  });
  const hugeServer = await startFixtureServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('x'.repeat(1024 * 1024 + 64));
  });

  try {
    for (const [label, fixture] of [
      ['html content type', htmlServer],
      ['json-rpc id mismatch', mismatchServer],
      ['sse missing response', emptySseServer],
      ['oversized response', hugeServer],
    ] as const) {
      const { code, result } = await runJson({ env: {}, fetch: hostedFetchRouter(fixture.url) });
      assert.equal(code, 1, label);
      assert.equal(result.ok, false, label);
      assert.equal(result.code, 'unverified', label);
    }
  } finally {
    await Promise.all([htmlServer.close(), mismatchServer.close(), emptySseServer.close(), hugeServer.close()]);
  }
});

test('MCP tutorial rejects unsafe command overrides before printing Sandbox remediation', async () => {
  const env = { STRADDLE_ENVIRONMENT: 'production', STRADDLE_WIZARD_COMMAND: 'wizard; echo injected' };
  for (const json of [true, false]) {
    const { code, output } = await runCaptured({ env, json });
    assert.equal(code, 1);
    assert.match(output, /`straddle-wizard mcp tutorial`/);
    assert.doesNotMatch(output, /injected/);
  }
});

test('reports actionable offline remediation when endpoint is unreachable or times out', async () => {
  const unreachable = await runJson({
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
    fetch: hostedFetchRouter('http://127.0.0.1:9/mcp'),
    timeoutMs: 1_000,
  });
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.result.ok, false);
  assert.equal(unreachable.result.code, 'offline');
  assert.match(unreachable.result.remediation.join('\n'), /`straddle wizard doctor`/);
  assert.match(unreachable.result.remediation.join('\n'), /`straddle wizard mcp tutorial`/);

  const slowServer = await startFixtureServer((_req, _res) => {
    // Never responds so the request timeout triggers.
  });
  try {
    const timedOut = await runJson({
      env: {},
      fetch: hostedFetchRouter(slowServer.url),
      timeoutMs: 80,
    });
    assert.equal(timedOut.code, 1);
    assert.equal(timedOut.result.ok, false);
    assert.equal(timedOut.result.code, 'offline');
    assert.match(timedOut.result.summary, /Timed out/);
  } finally {
    await slowServer.close();
  }
});

test('never reads .env or client credential stores and preserves repo and HOME byte-for-byte', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'wizard-mcp-tutorial-inv-'));
  const repo = join(sandbox, 'repo');
  const home = join(sandbox, 'home');
  const dotenvKey = 'sk_test_dotenv_secret_must_never_be_read';
  const clientToken = 'oauth_client_store_token_must_never_be_read';

  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.cursor'), { recursive: true });
  mkdirSync(join(home, '.config', 'straddle'), { recursive: true });

  writeFileSync(join(repo, '.env'), `STRADDLE_API_KEY=${dotenvKey}\nSTRADDLE_ENVIRONMENT=sandbox\n`);
  writeFileSync(join(repo, 'src', 'index.ts'), 'export const value = 1;\n');
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ accessToken: clientToken }));
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ token: clientToken }));
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'straddle-api': { headers: { Authorization: `Bearer ${clientToken}` } } } }));
  writeFileSync(join(home, '.config', 'straddle', 'credentials.json'), JSON.stringify({ api_key: dotenvKey }));

  const beforeRepo = snapshotTree(repo);
  const beforeHome = snapshotTree(home);
  const prevCwd = process.cwd();

  const server = await startFixtureServer((req, res) => {
    const rpc = JSON.parse(req.body) as { id?: number; method: string };
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: rpc.id,
      result: { content: [{ type: 'text', text: JSON.stringify(SANDBOX_CONTEXT) }] },
    }));
  });

  try {
    process.chdir(repo);
    const { code, result, raw } = await runJson({
      env: { HOME: home },
      fetch: hostedFetchRouter(server.url),
    });
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.ok(server.requests.every((req) => req.headers.authorization === undefined), 'must not extract credentials from .env or client stores');
    assert.ok(!raw.includes(dotenvKey));
    assert.ok(!raw.includes(clientToken));

    assert.deepEqual(snapshotTree(repo), beforeRepo, 'repo tree must remain byte-for-byte unchanged');
    assert.deepEqual(snapshotTree(home), beforeHome, 'HOME tree must remain byte-for-byte unchanged');
  } finally {
    process.chdir(prevCwd);
    await server.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('the tutorial prints a styled result in a capable terminal and the same plain result as before with --plain, CI or a pipe', tuiTestOptions(10_000), async () => {
  const secret = 'sk_test_scrollback_secret_424242';
  const replies: Array<[number, object]> = [
    [200, { protocolVersion: MCP_PROTOCOL_VERSION }], [202, {}], [200, { structuredContent: SANDBOX_CONTEXT }],
  ];
  const run = async (status: number, options: { plain?: boolean; isTTY?: boolean; env?: NodeJS.ProcessEnv } = {}) => {
    let output = '';
    let call = 0;
    const code = await runMcpTutorial({
      plain: options.plain,
      env: { STRADDLE_API_KEY: secret, TERM: 'xterm-256color', ...options.env },
      stdout: { isTTY: options.isTTY ?? true, columns: 100, write: (chunk: string | Uint8Array) => { output += String(chunk); return true; } },
      fetch: async () => {
        if (status !== 200) return new Response('remote body', { status });
        const [replyStatus, result] = replies[call++]!;
        return replyStatus === 202 ? new Response(null, { status: 202 })
          : new Response(JSON.stringify({ jsonrpc: '2.0', id: call === 1 ? 1 : 2, result }), { headers: { 'Content-Type': 'application/json' } });
      },
    });
    return { code, output };
  };

  for (const [status, exitCode, expected] of [
    [200, 0, [/Verified +Straddle MCP tutorial/, /✓ Environment +sandbox \(verified\)/, /No repository files or client settings were modified\./]],
    [401, 1, [/Key rejected +Straddle MCP tutorial/, /× Result +Hosted Straddle API MCP rejected the bearer credential/, /Next steps/, /straddle auth status --agent/]],
  ] as const) {
    const styled = await run(status);
    assert.equal(styled.code, exitCode);
    assert.match(styled.output, /\x1b\[[0-9;]*38;5;/);
    assert.doesNotMatch(styled.output, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
    const text = stripAnsi(styled.output);
    for (const pattern of [/https:\/\/mcp\.straddle\.com\/mcp/, ...expected]) assert.match(text, pattern);
    assert.ok(!text.includes(secret) && !text.includes('Acme Sandbox Private Corp') && !text.includes('remote body'));

    const piped = await run(status, { isTTY: false });
    assert.match(piped.output, /^Straddle MCP tutorial \(read-only Sandbox check\)\n  Endpoint       https:\/\/mcp\.straddle\.com\/mcp\n  Auth mode      direct bearer \(STRADDLE_API_KEY\)\n/);
    assert.doesNotMatch(piped.output, /\x1b/);
    for (const options of [{ plain: true }, { env: { CI: '1' } }]) assert.deepEqual(await run(status, options), piped);
  }
});

test('the live status line ends before the result prints, and never appears with --plain or --json', tuiTestOptions(20_000), async () => {
  const run = async (columns: number, ...flags: string[]) => {
    const terminal = `data:text/javascript,${encodeURIComponent(`
      Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
      Object.assign(process.stdout, { isTTY: true, columns: ${columns}, rows: 30 });
      globalThis.fetch = () => new Promise(done => setTimeout(done, 600, new Response(null, { status: 401 })));
    `)}`;
    const child = spawn(process.execPath, ['--import', terminal, CLI, 'mcp', 'tutorial', ...flags], {
      env: { PATH: process.env.PATH, HOME: tmpdir(), TERM: 'xterm-256color', STRADDLE_WIZARD_BUNDLE: '' }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    return output;
  };
  const live = await run(100);
  const result = live.indexOf('Straddle MCP tutorial');
  assert.match(live.slice(0, result), /Verifying/);
  assert.doesNotMatch(live, /\x1b\[\?1049h/);
  assert.doesNotMatch(live.slice(result), /Verifying|\x1b\[(?![0-9;]*m)/);
  assert.match(stripAnsi(live.slice(result)), /requires authentication[^]*Next steps/);
  const plain = await run(100, '--plain');
  assert.doesNotMatch(plain, /Verifying|\x1b/);
  assert.doesNotMatch(await run(100, '--json'), /Verifying|\x1b/);
  assert.equal(await run(39), plain);
});
