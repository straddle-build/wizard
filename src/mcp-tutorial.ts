import { API_MCP_URL, CONNECT_MCP_GUIDE } from './clients.ts';
import { dashboardApiKeysGuidance } from './dashboard.ts';
import { wizardCommandPrefix } from './command.ts';
import { parseJson, text } from './json.ts';
import type { Output } from './terminal.ts';
import type { DisplayStreamOutput } from './tui-app.ts';
import { createInlinePrompter, shouldUseInlineTuiPrompt } from './tui-prompt.ts';
import { renderScrollbackReport, shouldUseTuiScrollback, type ScrollbackDocument } from './tui-scrollback.ts';
import type { BadgeTone } from './tui-theme.ts';
import { WIZARD_VERSION } from './version.ts';

export const MCP_TUTORIAL_TOOL = 'straddle_get_account_context' as const;
export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SANDBOX_API_BASE_URL = 'https://sandbox.straddle.com';

export type McpAuthMode = 'oauth' | 'bearer';

export type McpTutorialFailureCode =
  | 'auth_required'
  | 'auth_failed'
  | 'production_refused'
  | 'offline'
  | 'unverified';

export interface McpTutorialSuccess {
  ok: true;
  endpoint: typeof API_MCP_URL;
  authMode: McpAuthMode;
  tool: typeof MCP_TUTORIAL_TOOL;
  environment: 'sandbox';
}

export interface McpTutorialFailure {
  ok: false;
  code: McpTutorialFailureCode;
  endpoint: typeof API_MCP_URL;
  authMode: McpAuthMode;
  tool: typeof MCP_TUTORIAL_TOOL;
  summary: string;
  remediation: readonly string[];
  httpStatus?: number;
}

export type McpTutorialResult = McpTutorialSuccess | McpTutorialFailure;

export interface McpTutorialOptions {
  env?: NodeJS.ProcessEnv;
  json?: boolean;
  plain?: boolean;
  stdout?: Pick<NodeJS.WritableStream, 'write'> & DisplayStreamOutput;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

interface RequestContext {
  prefix: string;
  fetchImpl: typeof globalThis.fetch;
  authMode: McpAuthMode;
  bearerToken: string | null;
  timeoutMs: number;
  protocolVersion?: string;
  sessionId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(
  code: McpTutorialFailureCode,
  authMode: McpAuthMode,
  summary: string,
  remediation: readonly string[],
  httpStatus?: number,
): McpTutorialFailure {
  return {
    ok: false,
    code,
    endpoint: API_MCP_URL,
    authMode,
    tool: MCP_TUTORIAL_TOOL,
    summary,
    remediation,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

function retryHosted(prefix: string): string {
  return `Retry \`${prefix} mcp tutorial\` against hosted \`${API_MCP_URL}\`.`;
}

function authFailure({ authMode, prefix }: RequestContext, httpStatus: number, wwwAuthenticate: string): McpTutorialFailure {
  if (authMode === 'oauth') {
    const challenged = /\bbearer\b/i.test(wwwAuthenticate) || /resource_metadata\s*=/i.test(wwwAuthenticate);
    return fail(
      'auth_required',
      'oauth',
      `Hosted Straddle API MCP (${API_MCP_URL}) requires authentication${challenged ? ' (OAuth challenge received)' : ''}. Wizard does not extract client OAuth tokens or read .env/credential stores.`,
      [
        `Keyless OAuth (coding client): run \`${prefix} mcp add --client <client>\` or install the Straddle plugin, sign in via Clerk OAuth choosing Sandbox, and run \`straddle_get_account_context\` in your client.`,
        `Direct Bearer (terminal check): \`export STRADDLE_API_KEY=<your-sandbox-key>\` and \`export STRADDLE_ENVIRONMENT=sandbox\`, then re-run \`${prefix} mcp tutorial\`. Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
        `MCP auth guide: ${CONNECT_MCP_GUIDE}`,
      ],
      httpStatus,
    );
  }
  return fail(
    'auth_failed',
    'bearer',
    `Hosted Straddle API MCP rejected the bearer credential in STRADDLE_API_KEY (HTTP ${httpStatus}).`,
    [
      `Run \`straddle auth status --agent\` to check key presence without printing its value, or unset STRADDLE_API_KEY to use keyless OAuth in your coding client (\`${prefix} mcp add --client <client>\`).`,
      `Or verify your active Sandbox API key in the Dashboard: ${dashboardApiKeysGuidance('sandbox')}`,
      `MCP auth guide: ${CONNECT_MCP_GUIDE}`,
    ],
    httpStatus,
  );
}

function prepareContext(options: McpTutorialOptions): { ok: true; ctx: RequestContext } | { ok: false; failure: McpTutorialFailure } {
  const env = options.env ?? process.env;
  const prefix = wizardCommandPrefix({ env });
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      ok: false,
      failure: fail('unverified', 'oauth', 'Invalid timeoutMs for MCP tutorial.', ['Provide a positive finite timeout in milliseconds.']),
    };
  }

  const rawKey = env.STRADDLE_API_KEY ?? '';
  const trimmedKey = rawKey.trim();
  const authMode: McpAuthMode = trimmedKey.length > 0 ? 'bearer' : 'oauth';

  if (/[^\x21-\x7E]/.test(rawKey)) {
    return {
      ok: false,
      failure: fail(
        'unverified',
        authMode,
        'STRADDLE_API_KEY contains whitespace, a control character, or a non-ASCII character.',
        ['Re-export a clean Sandbox STRADDLE_API_KEY, or unset it for keyless OAuth.'],
      ),
    };
  }

  if (trimmedKey.startsWith('sk_live_')) {
    return {
      ok: false,
      failure: fail(
        'production_refused',
        'bearer',
        'Refusing to run MCP tutorial: STRADDLE_API_KEY looks like a Production key (sk_live_).',
        [
          `Unset STRADDLE_API_KEY to connect with keyless OAuth in your coding client (\`${prefix} mcp add --client <client>\`), or export a Sandbox API key (\`export STRADDLE_API_KEY=<sandbox-key>\` and \`export STRADDLE_ENVIRONMENT=sandbox\`) and retry \`${prefix} mcp tutorial\`.`,
          `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
        ],
      ),
    };
  }

  const declaredEnv = env.STRADDLE_ENVIRONMENT?.trim() ?? '';
  if (declaredEnv.length > 0 && declaredEnv.toLowerCase() !== 'sandbox') {
    return {
      ok: false,
      failure: fail(
        'production_refused',
        authMode,
        'Refusing to run MCP tutorial: STRADDLE_ENVIRONMENT is not set to sandbox.',
        [
          `Switch your shell to Sandbox (\`export STRADDLE_ENVIRONMENT=sandbox\` or unset it) or connect with keyless OAuth (\`${prefix} mcp add --client <client>\`) before running \`${prefix} mcp tutorial\`.`,
          `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
        ],
      ),
    };
  }

  const baseUrl = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
  if (baseUrl.length > 0 && baseUrl !== SANDBOX_API_BASE_URL) {
    return {
      ok: false,
      failure: fail(
        'production_refused',
        authMode,
        `Refusing to run MCP tutorial: STRADDLE_BASE_URL does not target ${SANDBOX_API_BASE_URL}.`,
        [
          `Unset STRADDLE_BASE_URL or set it to ${SANDBOX_API_BASE_URL} before running \`${prefix} mcp tutorial\`.`,
          `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
        ],
      ),
    };
  }

  return {
    ok: true,
    ctx: {
      prefix,
      fetchImpl: options.fetch ?? globalThis.fetch,
      authMode,
      bearerToken: authMode === 'bearer' ? trimmedKey : null,
      timeoutMs,
    },
  };
}

async function readBoundedUtf8(response: Response): Promise<string | null> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESPONSE_BYTES) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      return null;
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => { });
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } catch {
    return null;
  }
}

function parseSseDataBlocks(raw: string): string[] {
  const blocks: string[] = [];
  let data: string[] = [];
  for (const line of raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    if (line === '') {
      if (data.length > 0) {
        blocks.push(data.join('\n'));
        data = [];
      }
      continue;
    }
    if (line.startsWith(':')) continue;
    const sep = line.indexOf(':');
    const name = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? '' : line.slice(sep + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') data.push(value);
  }
  if (data.length > 0) blocks.push(data.join('\n'));
  return blocks;
}

function parseRpcEnvelope(raw: string, contentType: string, expectedId: number): Record<string, unknown> | null {
  const body = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const mediaType = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();

  if (mediaType === 'text/event-stream') {
    for (const block of parseSseDataBlocks(body)) {
      if (!block.trim()) continue;
      const parsed = parseJson(block);
      if (!isPlainObject(parsed)) return null;
      if (parsed.jsonrpc !== '2.0') continue;
      if ('method' in parsed && !('id' in parsed)) continue;
      if (parsed.error !== undefined && (parsed.id === expectedId || parsed.id === null)) return parsed;
      if ('result' in parsed && parsed.id === expectedId) return parsed;
    }
    return null;
  }

  if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) return null;
  const parsed = parseJson(body);
  if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0') return null;
  if (parsed.error !== undefined && (parsed.id === expectedId || parsed.id === null || parsed.id === undefined)) return parsed;
  return parsed.id === expectedId ? parsed : null;
}

async function postMcp(
  ctx: RequestContext,
  payload: Record<string, unknown>,
  expectedId: number | null,
): Promise<{ ok: true; message: Record<string, unknown> | null; response: Response } | { ok: false; failure: McpTutorialFailure }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': `straddle-wizard/${WIZARD_VERSION}`,
  };
  if (ctx.authMode === 'bearer' && ctx.bearerToken !== null) {
    headers.Authorization = `Bearer ${ctx.bearerToken}`;
  }
  if (ctx.protocolVersion) headers['MCP-Protocol-Version'] = ctx.protocolVersion;
  if (ctx.sessionId) headers['Mcp-Session-Id'] = ctx.sessionId;

  let response: Response;
  try {
    response = await ctx.fetchImpl(API_MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      failure: fail(
        'offline',
        ctx.authMode,
        timedOut
          ? `Timed out reaching hosted Straddle API MCP (${API_MCP_URL}).`
          : `Could not reach hosted Straddle API MCP (${API_MCP_URL}).`,
        [
          `Check network, VPN, or firewall access to ${API_MCP_URL} and retry \`${ctx.prefix} mcp tutorial\`.`,
          `Run \`${ctx.prefix} doctor\` to inspect local client and CLI setup while offline.`,
        ],
      ),
    };
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => { });
    return {
      ok: false,
      failure: fail(
        'unverified',
        ctx.authMode,
        `Hosted MCP endpoint returned HTTP ${response.status} redirect; refusing to follow redirects or forward credentials.`,
        [`Confirm direct access to ${API_MCP_URL} without HTTP redirects or intercepting proxies.`],
        response.status,
      ),
    };
  }

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => { });
    return {
      ok: false,
      failure: authFailure(ctx, response.status, response.headers.get('www-authenticate') ?? ''),
    };
  }

  if (expectedId === null && (response.status === 202 || response.status === 204)) {
    await response.body?.cancel().catch(() => { });
    return { ok: true, message: null, response };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => { });
    return {
      ok: false,
      failure: fail(
        'unverified',
        ctx.authMode,
        `Hosted Straddle API MCP returned HTTP ${response.status}.`,
        [
          `Retry \`${ctx.prefix} mcp tutorial\` in a moment.`,
          `Run \`${ctx.prefix} doctor\` to inspect local Straddle setup.`,
        ],
        response.status,
      ),
    };
  }

  const rawBody = await readBoundedUtf8(response);
  if (rawBody === null) {
    return {
      ok: false,
      failure: fail(
        'unverified',
        ctx.authMode,
        'Hosted Straddle API MCP returned an unreadable or oversized response.',
        [`Retry \`${ctx.prefix} mcp tutorial\` and confirm no proxy is rewriting MCP responses.`],
      ),
    };
  }

  if (expectedId === null) {
    if (rawBody.trim()) {
      const parsed = parseJson(rawBody.startsWith('\uFEFF') ? rawBody.slice(1) : rawBody);
      if (isPlainObject(parsed) && parsed.error !== undefined) {
        return {
          ok: false,
          failure: fail(
            'unverified',
            ctx.authMode,
            'Hosted Straddle API MCP rejected the initialized notification.',
            [retryHosted(ctx.prefix)],
          ),
        };
      }
    }
    return { ok: true, message: null, response };
  }

  const message = parseRpcEnvelope(rawBody, response.headers.get('content-type') ?? '', expectedId);
  if (!message) {
    return {
      ok: false,
      failure: fail(
        'unverified',
        ctx.authMode,
        'Hosted Straddle API MCP returned an unverified or malformed JSON-RPC response.',
        ['Confirm no proxy or captive portal intercepted `https://mcp.straddle.com/mcp` and retry.'],
      ),
    };
  }

  if (message.error !== undefined) {
    const errCode = isPlainObject(message.error) ? message.error.code : undefined;
    const errText = isPlainObject(message.error) ? text(message.error.message) ?? '' : '';
    if (errCode === 401 || errCode === 403 || /\b(unauthori[sz]ed|unauthenticated|authentication required|forbidden)\b/i.test(errText)) {
      return { ok: false, failure: authFailure(ctx, errCode === 403 ? 403 : 401, '') };
    }
    return {
      ok: false,
      failure: fail(
        'unverified',
        ctx.authMode,
        'Hosted Straddle API MCP returned a JSON-RPC error.',
        [`Confirm your Straddle MCP authentication is connected to Sandbox and retry \`${ctx.prefix} mcp tutorial\`.`],
      ),
    };
  }

  return { ok: true, message, response };
}

function verifySandboxResult(callResult: Record<string, unknown>, { authMode, prefix }: RequestContext): McpTutorialResult {
  if (callResult.isError === true) {
    return fail(
      'unverified',
      authMode,
      'straddle_get_account_context returned an MCP tool error.',
      [`Confirm your Straddle MCP authentication is connected to Sandbox and retry \`${prefix} mcp tutorial\`.`],
    );
  }

  const structured = isPlainObject(callResult.structuredContent) ? callResult.structuredContent : null;
  let fromContent: Record<string, unknown> | null = null;
  if (Array.isArray(callResult.content)) {
    for (const item of callResult.content) {
      if (!isPlainObject(item) || item.type !== 'text' || typeof item.text !== 'string') continue;
      const trimmed = item.text.trim();
      if (!trimmed.startsWith('{')) continue;
      const parsed = parseJson(trimmed);
      if (!isPlainObject(parsed)) continue;
      if (fromContent !== null) {
        return fail(
          'unverified',
          authMode,
          'straddle_get_account_context returned multiple JSON objects; refusing ambiguous context.',
          [retryHosted(prefix)],
        );
      }
      fromContent = parsed;
    }
  }

  if (structured && fromContent) {
    const sEnv = text(structured.environment)?.trim().toLowerCase() ?? '';
    const cEnv = text(fromContent.environment)?.trim().toLowerCase() ?? '';
    const sPolicy = text(structured.policy)?.trim().toLowerCase();
    const cPolicy = text(fromContent.policy)?.trim().toLowerCase();
    if (sEnv !== cEnv || sPolicy !== cPolicy) {
      return fail(
        'unverified',
        authMode,
        'straddle_get_account_context returned conflicting environment or policy values.',
        [`Refusing unverified MCP response; retry \`${prefix} mcp tutorial\`.`],
      );
    }
  }

  const contextObj = structured ?? fromContent;
  if (!contextObj) {
    return fail(
      'unverified',
      authMode,
      'straddle_get_account_context did not return a structured JSON context object.',
      ['Ensure you are authenticated to hosted `https://mcp.straddle.com/mcp` in Sandbox and retry.'],
    );
  }

  const environment = text(contextObj.environment)?.trim().toLowerCase();
  if (!environment) {
    return fail(
      'unverified',
      authMode,
      'straddle_get_account_context response did not declare an environment.',
      ['Refusing unverified MCP response; reconnect to Sandbox MCP and retry.'],
    );
  }

  if (environment === 'production' || environment === 'prod' || environment === 'live') {
    return fail(
      'production_refused',
      authMode,
      'Refusing Production MCP session: straddle_get_account_context reported a Production environment.',
      [
        `Reconnect Straddle MCP in Sandbox (\`${prefix} mcp add --client <client>\` and select Sandbox on the Clerk OAuth consent screen, or export a Sandbox STRADDLE_API_KEY) and retry \`${prefix} mcp tutorial\`.`,
        `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
      ],
    );
  }

  if (environment !== 'sandbox') {
    return fail(
      'unverified',
      authMode,
      'Could not verify Sandbox environment from straddle_get_account_context.',
      [`Connect to Straddle Sandbox MCP and retry \`${prefix} mcp tutorial\`.`],
    );
  }

  const policy = text(contextObj.policy)?.trim();
  if (policy && /\bprod(uction)?\b/i.test(policy)) {
    return fail(
      'production_refused',
      authMode,
      'Refusing Production MCP session: straddle_get_account_context reported a Production policy.',
      [
        `Reconnect Straddle MCP in Sandbox (\`${prefix} mcp add --client <client>\`) or export a Sandbox STRADDLE_API_KEY and retry \`${prefix} mcp tutorial\`.`,
        `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
      ],
    );
  }

  const hasContextShape = Boolean(policy)
    || Array.isArray(contextObj.accounts)
    || (typeof contextObj.availableReadOperations === 'number' && Number.isInteger(contextObj.availableReadOperations) && contextObj.availableReadOperations >= 0);
  if (!hasContextShape) {
    return fail(
      'unverified',
      authMode,
      'straddle_get_account_context response lacked expected Straddle context fields.',
      ['Refusing unverified MCP response; retry against hosted `https://mcp.straddle.com/mcp`.'],
    );
  }

  return {
    ok: true,
    endpoint: API_MCP_URL,
    authMode,
    tool: MCP_TUTORIAL_TOOL,
    environment: 'sandbox',
  };
}

async function executeMcpTutorial(options: McpTutorialOptions): Promise<McpTutorialResult> {
  const prepared = prepareContext(options);
  if (!prepared.ok) return prepared.failure;
  const { ctx } = prepared;

  const init = await postMcp(
    ctx,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: '@straddlecom/wizard', version: WIZARD_VERSION },
      },
    },
    1,
  );
  if (!init.ok) return init.failure;

  const initResult = init.message?.result;
  const negotiatedVersion = isPlainObject(initResult) ? text(initResult.protocolVersion)?.trim() : undefined;
  if (!negotiatedVersion || /[\r\n\0]/.test(negotiatedVersion)) {
    return fail(
      'unverified',
      ctx.authMode,
      'Hosted Straddle API MCP did not negotiate a valid protocolVersion.',
      [retryHosted(ctx.prefix)],
    );
  }

  const sessionId = init.response.headers.get('mcp-session-id')?.trim();
  if (sessionId && /[\r\n\0]/.test(sessionId)) {
    return fail(
      'unverified',
      ctx.authMode,
      'Hosted Straddle API MCP returned an invalid Mcp-Session-Id header.',
      [retryHosted(ctx.prefix)],
    );
  }

  ctx.protocolVersion = negotiatedVersion;
  if (sessionId) ctx.sessionId = sessionId;

  const notified = await postMcp(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' }, null);
  if (!notified.ok) return notified.failure;

  const call = await postMcp(
    ctx,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: MCP_TUTORIAL_TOOL, arguments: {} },
    },
    2,
  );
  if (!call.ok) return call.failure;

  const callResult = call.message?.result;
  if (!isPlainObject(callResult)) {
    return fail(
      'unverified',
      ctx.authMode,
      'straddle_get_account_context did not return a valid MCP tool result.',
      [retryHosted(ctx.prefix)],
    );
  }

  return verifySandboxResult(callResult, ctx);
}

const AUTH_LABEL: Record<McpAuthMode, string> = { bearer: 'direct bearer (STRADDLE_API_KEY)', oauth: 'keyless OAuth' };

function formatHuman(result: McpTutorialResult): string {
  const lines = [
    'Straddle MCP tutorial (read-only Sandbox check)',
    `  Endpoint       ${result.endpoint}`,
    `  Auth mode      ${AUTH_LABEL[result.authMode]}`,
  ];

  if (result.ok) {
    lines.push(`  Tool           ${result.tool} (read-only)`);
    lines.push('  Environment    sandbox (verified)');
    lines.push('  Repo changes   none');
    lines.push('');
    lines.push('Sandbox MCP verified. No repository files or client settings were modified.');
    return `${lines.join('\n')}\n`;
  }

  lines.push(`  Result         ${result.summary}`);
  lines.push('');
  lines.push('Next steps:');
  for (const step of result.remediation) lines.push(`  - ${step}`);
  return `${lines.join('\n')}\n`;
}

const FAILURE_STATUS: Record<McpTutorialFailureCode, { readonly tone: BadgeTone; readonly label: string }> = {
  auth_required: { tone: 'warning', label: 'Sign-in required' },
  auth_failed: { tone: 'danger', label: 'Key rejected' },
  production_refused: { tone: 'danger', label: 'Production refused' },
  offline: { tone: 'danger', label: 'Offline' },
  unverified: { tone: 'danger', label: 'Not verified' },
};

export function mcpTutorialScrollbackDocument(result: McpTutorialResult): ScrollbackDocument {
  const connection = [['Endpoint', result.endpoint], ['Auth mode', AUTH_LABEL[result.authMode]]] as const;
  const heading = { title: 'Straddle MCP tutorial', subtitle: 'Read-only Sandbox check' };
  if (!result.ok) {
    const status = FAILURE_STATUS[result.code];
    return {
      ...heading,
      status,
      sections: [
        { kind: 'key-values', rows: [...connection, ['Result', result.summary, status.tone]] },
        { kind: 'bullets', heading: 'Next steps', items: result.remediation, tone: status.tone },
      ],
    };
  }
  return {
    ...heading,
    status: { tone: 'success', label: 'Verified' },
    sections: [{
      kind: 'key-values',
      rows: [
        ...connection,
        ['Tool', `${result.tool} (read-only)`],
        ['Environment', 'sandbox (verified)', 'success'],
        ['Changes', 'No repository files or client settings were modified.'],
      ],
    }],
  };
}

// The status line ends without a message: the report that follows it says how the check went.
async function executeWithStatus(options: McpTutorialOptions, output: NonNullable<McpTutorialOptions['stdout']>): Promise<McpTutorialResult> {
  const display = { output, env: options.env, plain: options.plain };
  const status = !options.json && shouldUseTuiScrollback(display) && shouldUseInlineTuiPrompt(display)
    ? createInlinePrompter({ output: output as Output, env: options.env }).spinner({ message: 'Verifying read-only Sandbox MCP…' })
    : undefined;
  try {
    return await executeMcpTutorial(options);
  } finally {
    status?.stop();
  }
}

export async function runMcpTutorial(options: McpTutorialOptions = {}): Promise<number> {
  const output = options.stdout ?? process.stdout;
  const result = await executeWithStatus(options, output);
  output.write(options.json ? `${JSON.stringify(result, null, 2)}\n`
    : await renderScrollbackReport(mcpTutorialScrollbackDocument(result), { output, env: options.env, plain: options.plain }) ?? formatHuman(result));
  return result.ok ? 0 : 1;
}
