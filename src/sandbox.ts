import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DASHBOARD_API_KEYS_URL, dashboardSelectionNote } from './dashboard.ts';
import { prepareCommand, resolveExecutable, runProbe, safeSubprocessEnv, terminateProcessTree } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import type { Choices } from './receipt.ts';
import { bundledCli } from './straddle-cli.ts';
import { WIZARD_VERSION } from './version.ts';

const ORIGIN = 'https://sandbox.straddle.com';
const PRODUCTION_ORIGIN = 'https://production.straddle.com';
export const UPGRADE_CLI_HINT = 'Upgrade @straddlecom/wizard so the bundled @straddlecom/cli is 1.4.0 or later.';

export function supportsManagedMcp(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/.exec(version);
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 4));
}

const LOCAL_BASE_URL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/;
const PROBE_TIMEOUT_MS = 4000;
const PROBE_MAX_BUFFER = 32_768;

export type SandboxCheckStatus = 'passed' | 'failed' | 'not-run';

export type SandboxConflictKind =
  | 'host-conflict'
  | 'env-conflict'
  | 'live-key-in-sandbox'
  | 'sandbox-key-in-production'
  | 'malformed-key'
  | 'shell-cli-conflict'
  | 'account-conflict'
  | 'access-denied'
  | 'revoked-key';

export interface SandboxConflict {
  readonly kind: SandboxConflictKind;
  readonly detail: string;
  readonly retryable: boolean;
}

export interface CliCapabilities {
  readonly version: string | null;
  readonly mcpStdio: boolean;
  readonly authLogin: boolean;
  readonly authWriteEnv: boolean;
  readonly doctor: boolean;
  readonly doctorVerifyAuth: boolean;
  readonly error?: string;
}

export interface ProbeCliCapabilitiesOptions {
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

export interface DetectSandboxConflictsOptions {
  readonly environment?: 'sandbox' | 'production';
  readonly savedLogin?: boolean;
  readonly allowLocalBaseUrl?: boolean;
  readonly rejectAmbiguousShellKey?: boolean;
  readonly expectedModel?: Choices['integrationType'];
  readonly access?: Access;
  readonly workspace?: CliWorkspace;
  readonly expectedAccountId?: string;
  readonly runtimeContext?: CliRuntimeContext;
}

function cleanRedactedText(raw: string): string {
  return redact(raw.replace(/[\x00-\x1f\x7f]+/g, ' ')).replace(/\s+/g, ' ').trim();
}

function probeHelpCommand(
  cliPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs: number,
  cwd?: string,
): { ok: boolean; out: string; error?: string; fatal?: boolean } {
  try {
    const cmd = prepareCommand(cliPath, [...args, '--help'], env, platform);
    const run = spawnSync(cmd.bin, cmd.args, {
      ...cmd.options,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: PROBE_MAX_BUFFER,
      windowsHide: true,
    });
    if (run.error) {
      const code = (run.error as NodeJS.ErrnoException).code;
      const fatal = code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR';
      return { ok: false, out: '', error: cleanRedactedText(run.error.message), fatal };
    }
    const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
    if (run.status !== 0 || /unknown (?:command|flag)/i.test(out)) {
      return { ok: false, out };
    }
    return { ok: true, out };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, out: '', error: cleanRedactedText(msg), fatal: true };
  }
}

export function probeCliCapabilities(
  cliPath: string,
  env: NodeJS.ProcessEnv,
  version?: string,
  opts: ProbeCliCapabilitiesOptions = {},
): CliCapabilities {
  const normalizedVersion = version?.trim() || null;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const childEnv = safeSubprocessEnv(sandboxEnv(env), { cwd: opts.cwd, platform });

  const none = (error?: string): CliCapabilities => ({
    version: normalizedVersion,
    mcpStdio: false,
    authLogin: false,
    authWriteEnv: false,
    doctor: false,
    doctorVerifyAuth: false,
    ...(error ? { error } : {}),
  });

  if (!cliPath.trim()) return none('Missing Straddle CLI path.');

  // Cobra exits 0 with parent help when a subcommand is unknown, so require the full subcommand phrase in usage output.
  const mcp = probeHelpCommand(cliPath, ['mcp', 'stdio'], childEnv, platform, timeoutMs, opts.cwd);
  if (mcp.fatal) return none(mcp.error);

  const login = probeHelpCommand(cliPath, ['auth', 'login'], childEnv, platform, timeoutMs, opts.cwd);
  if (login.fatal) return none(login.error);

  const writeEnv = probeHelpCommand(cliPath, ['auth', 'write-env'], childEnv, platform, timeoutMs, opts.cwd);
  if (writeEnv.fatal) return none(writeEnv.error);

  const doc = probeHelpCommand(cliPath, ['doctor'], childEnv, platform, timeoutMs, opts.cwd);
  if (doc.fatal) return none(doc.error);

  const doctor = doc.ok && /\bUsage:\s+straddle doctor\b/i.test(doc.out);
  const error = mcp.error ?? login.error ?? writeEnv.error ?? doc.error;

  return {
    version: normalizedVersion,
    mcpStdio: mcp.ok && /\bmcp stdio\b/i.test(mcp.out),
    authLogin: login.ok && /\bauth login\b/i.test(login.out),
    authWriteEnv: writeEnv.ok && /\bauth write-env\b/i.test(writeEnv.out),
    doctor,
    doctorVerifyAuth: doctor && /--verify-auth\b/.test(doc.out),
    ...(error ? { error } : {}),
  };
}
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRET_PREFIX = /^(?:sk|pk|rk)_(?:test|live)_/i;
const ENV_KEY_NAME = /^[A-Z0-9_]{1,64}$/;
const BROWSER_EXPOSED_ENV_PREFIX = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_)/i;
const BROWSER_EXPOSED_PATH_SEGMENT = /^(?:public|static|\.git)$/i;
const BROWSER_EXPOSED_FILENAME_TOKEN = /(?:^|[._-])(?:next_public|vite|public|react_app)(?:$|[._-])/i;
const DISALLOWED_ENV_FILENAME = /^\.env\.(?:production(?:\..+)?|example|sample|template)$/i;
const ALLOWED_ENV_FILENAME = /^\.env(?:\.[A-Za-z0-9_-]+)?$/;
const ALLOWED_SANDBOX_ENV_KEYS = new Set(['STRADDLE_ENVIRONMENT', 'STRADDLE_API_KEY']);
const GIT_REDIRECT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;
const MCP_MAX_STDOUT_BYTES = 512 * 1024;
const MCP_MAX_STDERR_BYTES = 64 * 1024;
const MCP_PROTOCOL_VERSION = '2025-03-26';

export type Access = 'Direct' | 'Embed';
export type WorkspaceType = 'direct' | 'saas' | 'marketplace';

export interface CliWorkspace {
  business_name: string;
  workspace_type: WorkspaceType;
  organization_id: string | null;
  account_id: string | null;
  platform_id: string | null;
}

export interface CliRuntimeContext {
  readonly environment?: string;
  readonly integrationType?: 'account' | 'saas' | 'marketplace';
  readonly actingAccount?: string;
  readonly error?: string;
}

export type SandboxSession =
  | { kind: 'plan'; access?: never; workspace?: never }
  | { kind: 'saved'; access?: Access; workspace?: CliWorkspace }
  | { kind: 'setup'; access?: Access; workspace?: never }
  | { kind: 'connected'; access: Access; workspace?: CliWorkspace };

export type CliLoginResult =
  | { kind: 'authenticated'; workspace?: CliWorkspace }
  | { kind: 'cancelled' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'failed'; reason: string };

export type WriteEnvResult =
  | { kind: 'written'; path: string; keys: string[] }
  | { kind: 'already_set'; path: string; keys: string[] }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'failed'; reason: string };

export interface CliStore {
  reason?: string;
  present?: boolean;
  configPath?: string;
  workspace?: CliWorkspace;
  readonly runtimeContext?: CliRuntimeContext;
  environmentsConfigured?: Array<'sandbox' | 'production'>;
  save?: (key: string) => boolean;
  login?: (opts?: { release?: () => void }) => CliLoginResult;
  writeEnv?: (targetFile: string) => WriteEnvResult;
}

export function workspaceAccess(workspace: CliWorkspace): Access {
  return workspace.workspace_type === 'direct' ? 'Direct' : 'Embed';
}

export function workspaceIntegrationType(workspace: CliWorkspace): 'direct' | 'SaaS' | 'marketplace' {
  if (workspace.workspace_type === 'direct') return 'direct';
  return workspace.workspace_type === 'saas' ? 'SaaS' : 'marketplace';
}

export function workspaceTypeLabel(type: WorkspaceType): 'Direct' | 'SaaS' | 'Marketplace' {
  if (type === 'direct') return 'Direct';
  return type === 'saas' ? 'SaaS' : 'Marketplace';
}

function allowlistedId(value: unknown): string | null {
  const raw = text(value)?.trim();
  return raw && WORKSPACE_ID.test(raw) && !SECRET_PREFIX.test(raw) ? raw : null;
}

export function parseCliWorkspace(raw: unknown): CliWorkspace | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawName = text(field(raw, 'business_name'));
  const business_name = rawName?.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!business_name || business_name.length > 200) return undefined;
  const rawType = text(field(raw, 'workspace_type'))?.trim().toLowerCase();
  if (rawType !== 'direct' && rawType !== 'saas' && rawType !== 'marketplace') return undefined;
  return {
    business_name,
    workspace_type: rawType,
    organization_id: allowlistedId(field(raw, 'organization_id')),
    account_id: allowlistedId(field(raw, 'account_id')),
    platform_id: allowlistedId(field(raw, 'platform_id')),
  };
}

export function parseCliRuntimeContext(raw: unknown): CliRuntimeContext | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const environment = text(field(raw, 'environment'))?.trim().replace(/\/+$/, '') || undefined;
  const rawType = text(field(raw, 'integration_type'))?.trim().toLowerCase();
  const integrationType = rawType === 'account' || rawType === 'saas' || rawType === 'marketplace' ? rawType : undefined;
  const rawAccount = field(raw, 'acting_account');
  const actingAccount = allowlistedId(rawAccount) ?? undefined;
  const rawError = text(field(raw, 'error'))?.trim();
  const error = rawError || (rawAccount != null && !actingAccount) ? 'Straddle CLI runtime context is invalid.' : undefined;
  if (!environment && !integrationType && !actingAccount && !error) return undefined;
  return {
    ...(environment ? { environment } : {}),
    ...(integrationType ? { integrationType } : {}),
    ...(actingAccount ? { actingAccount } : {}),
    ...(error ? { error } : {}),
  };
}

function parseEnvironmentsConfigured(raw: unknown): Array<'sandbox' | 'production'> {
  if (!Array.isArray(raw)) return [];
  const out: Array<'sandbox' | 'production'> = [];
  for (const item of raw) {
    if ((item === 'sandbox' || item === 'production') && !out.includes(item)) out.push(item);
  }
  return out;
}

export function environmentEnv(env: NodeJS.ProcessEnv, environment: 'sandbox' | 'production'): NodeJS.ProcessEnv {
  if (environment === 'sandbox') return sandboxEnv(env);
  const safe = { ...env };
  for (const name of Object.keys(safe)) {
    if (/^STRADDLE_(API_KEY|ENVIRONMENT|BASE_URL)$/i.test(name)) delete safe[name];
  }
  safe.STRADDLE_ENVIRONMENT = 'production';
  safe.STRADDLE_BASE_URL = PRODUCTION_ORIGIN;
  return safe;
}
export function sandboxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe = { ...env };
  for (const name of Object.keys(safe)) {
    if (/^STRADDLE_(API_KEY|ENVIRONMENT|BASE_URL)$/i.test(name)) delete safe[name];
  }
  safe.STRADDLE_ENVIRONMENT = 'sandbox';
  safe.STRADDLE_BASE_URL = ORIGIN;
  return safe;
}

export function sandboxConflict(env: NodeJS.ProcessEnv) {
  const base = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '');
  const name = env.STRADDLE_ENVIRONMENT?.trim();
  return (base && base !== ORIGIN) || (name && name !== 'sandbox');
}

export function modelMatches(access: Access, model: Choices['integrationType']) {
  return model !== 'not decided' && (model === 'direct') === (access === 'Direct');
}

export function validSandboxKey(key: string) {
  return key.length <= 4096 && !/^sk_live_/i.test(key) && /^[\x21-\x7e]+$/.test(key);
}

function validProductionKey(key: string): boolean {
  return key.length <= 4096 && !/^sk_test_/i.test(key) && /^[\x21-\x7e]+$/.test(key);
}

export function accountScope(
  expectedId: string,
  access: Access | undefined,
  workspace: CliWorkspace | undefined,
): 'workspace' | 'live-account' | 'conflict' {
  if (!WORKSPACE_ID.test(expectedId) || SECRET_PREFIX.test(expectedId)) return 'conflict';
  if (workspace && workspaceAccess(workspace) !== access) return 'conflict';
  if (access === 'Direct') return expectedId === workspace?.account_id ? 'workspace' : 'conflict';
  if (expectedId === workspace?.platform_id || expectedId === workspace?.organization_id) return 'workspace';
  // An embedded account can belong to this platform without being named in the saved workspace.
  return 'live-account';
}

export function detectSandboxConflicts(
  env: NodeJS.ProcessEnv,
  opts: DetectSandboxConflictsOptions = {},
): SandboxConflict[] {
  const conflicts: SandboxConflict[] = [];
  const environment = opts.environment ?? 'sandbox';
  const expectedOrigin = environment === 'production' ? PRODUCTION_ORIGIN : ORIGIN;
  const envLabel = environment === 'production' ? 'Production' : 'Sandbox';

  const rawKey = env.STRADDLE_API_KEY;
  const trimmedKey = rawKey?.trim() ?? '';
  const hasShellKey = trimmedKey.length > 0;

  if (hasShellKey) {
    if (environment === 'sandbox') {
      if (/^sk_live_/i.test(trimmedKey)) {
        conflicts.push({
          kind: 'live-key-in-sandbox',
          detail: 'STRADDLE_API_KEY is a Production (sk_live_) key, which is blocked in a Sandbox run. Unset STRADDLE_API_KEY and use a Sandbox key or saved Straddle CLI Sandbox login.',
          retryable: false,
        });
      } else if (!validSandboxKey(rawKey!)) {
        conflicts.push({
          kind: 'malformed-key',
          detail: 'STRADDLE_API_KEY is malformed (contains spaces, line breaks, or invalid characters). Use one Sandbox key without whitespace.',
          retryable: false,
        });
      }
    } else if (/^sk_test_/i.test(trimmedKey)) {
      conflicts.push({
        kind: 'sandbox-key-in-production',
        detail: 'STRADDLE_API_KEY is a Sandbox (sk_test_) key, which cannot be used in a Production run. Unset STRADDLE_API_KEY and use a Production key.',
        retryable: false,
      });
    } else if (!validProductionKey(rawKey!)) {
      conflicts.push({
        kind: 'malformed-key',
        detail: 'STRADDLE_API_KEY is malformed (contains spaces, line breaks, or invalid characters). Use one Production key without whitespace.',
        retryable: false,
      });
    }
  }

  const baseUrl = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '') || undefined;
  const declared = env.STRADDLE_ENVIRONMENT?.trim() || undefined;
  const isLocal = baseUrl ? LOCAL_BASE_URL.test(baseUrl) : false;
  const hostMatches = !baseUrl || baseUrl === expectedOrigin || (Boolean(opts.allowLocalBaseUrl) && isLocal);

  if (baseUrl && !hostMatches) {
    conflicts.push({
      kind: 'host-conflict',
      detail: `STRADDLE_BASE_URL (${cleanRedactedText(baseUrl)}) does not target the ${envLabel} host (${expectedOrigin}).`,
      retryable: false,
    });
  }

  if (declared && declared !== environment) {
    conflicts.push({
      kind: 'env-conflict',
      detail: `STRADDLE_ENVIRONMENT (${cleanRedactedText(declared)}) disagrees with the target ${envLabel} environment (${environment}).`,
      retryable: false,
    });
  } else if (declared && baseUrl && !hostMatches) {
    conflicts.push({
      kind: 'env-conflict',
      detail: `STRADDLE_ENVIRONMENT (${cleanRedactedText(declared)}) disagrees with STRADDLE_BASE_URL (${cleanRedactedText(baseUrl)}).`,
      retryable: false,
    });
  }

  if (environment === 'sandbox' && hasShellKey && opts.savedLogin) {
    const shellDiffersAmbiguously =
      declared !== 'sandbox'
      || (baseUrl !== undefined && !hostMatches)
      || Boolean(opts.rejectAmbiguousShellKey)
      || Boolean(opts.workspace);
    if (shellDiffersAmbiguously) {
      conflicts.push({
        kind: 'shell-cli-conflict',
        detail: 'Both a shell STRADDLE_API_KEY and a saved Straddle CLI Sandbox login are present. Unset STRADDLE_API_KEY to use the saved login.',
        retryable: false,
      });
    }
  }

  const actualAccess = opts.access ?? (opts.workspace ? workspaceAccess(opts.workspace) : undefined);
  if (opts.expectedModel && opts.expectedModel !== 'not decided') {
    if (actualAccess && !modelMatches(actualAccess, opts.expectedModel)) {
      conflicts.push({
        kind: 'account-conflict',
        detail: `Selected business model (${opts.expectedModel}) conflicts with the resolved Sandbox account access (${actualAccess}). Switch to a matching Sandbox account or update the business model.`,
        retryable: true,
      });
    } else if (opts.workspace) {
      const resolvedModel = workspaceIntegrationType(opts.workspace);
      if (resolvedModel !== opts.expectedModel) {
        conflicts.push({
          kind: 'account-conflict',
          detail: `Selected business model (${opts.expectedModel}) conflicts with the saved Sandbox workspace (${workspaceTypeLabel(opts.workspace.workspace_type)}). Switch to a matching Sandbox account or update the business model.`,
          retryable: true,
        });
      }
    }
  }

  const expectedAccountId = opts.expectedAccountId?.trim();
  if (expectedAccountId && accountScope(expectedAccountId, actualAccess, opts.workspace) === 'conflict') {
    conflicts.push({
      kind: 'account-conflict',
      detail: `Expected ${envLabel} account scope (${cleanRedactedText(expectedAccountId)}) does not match the active workspace.`,
      retryable: true,
    });
  }

  if (opts.runtimeContext) {
    const rc = opts.runtimeContext;
    if (rc.error) {
      conflicts.push({
        kind: 'account-conflict',
        detail: 'Wizard could not verify the Straddle CLI runtime context. Check `straddle agent-context` and your CLI configuration.',
        retryable: true,
      });
    }
    const rcOrigin = rc.environment?.trim().replace(/\/+$/, '');
    if (rcOrigin && rcOrigin !== expectedOrigin) {
      conflicts.push({
        kind: 'env-conflict',
        detail: `The saved Straddle CLI host does not match the ${envLabel} host (${expectedOrigin}). Check the base URL in your CLI configuration.`,
        retryable: true,
      });
    }
    if (rc.integrationType === 'account' && rc.actingAccount) {
      conflicts.push({
        kind: 'account-conflict',
        detail: 'Direct integration cannot use an embedded acting account. Run `straddle use-account --clear` or select a platform integration with `straddle setup --type`.',
        retryable: true,
      });
    }
    if (rc.integrationType) {
      const runtimeModel = rc.integrationType === 'account' ? 'direct' : rc.integrationType === 'saas' ? 'SaaS' : 'marketplace';
      if (opts.workspace && workspaceIntegrationType(opts.workspace) !== runtimeModel) {
        conflicts.push({
          kind: 'account-conflict',
          detail: `Straddle CLI runtime context (${runtimeModel}) conflicts with the saved ${envLabel} workspace (${workspaceTypeLabel(opts.workspace.workspace_type)}). Check \`straddle setup\` or sign in again.`,
          retryable: true,
        });
      } else if (!opts.workspace && opts.expectedModel && opts.expectedModel !== 'not decided'
        && opts.expectedModel !== runtimeModel && (!actualAccess || modelMatches(actualAccess, opts.expectedModel))) {
        conflicts.push({
          kind: 'account-conflict',
          detail: `Selected business model (${opts.expectedModel}) conflicts with the Straddle CLI runtime context (${runtimeModel}). Check \`straddle setup\` or update the business model.`,
          retryable: true,
        });
      }
    }
  }

  return conflicts;
}

export interface CliAuthReadResult {
  readonly reachability: SandboxCheckStatus;
  readonly authenticated: SandboxCheckStatus;
  readonly access?: Access;
  readonly accountId?: string | null;
  readonly workspace?: CliWorkspace;
  readonly conflict?: SandboxConflict;
  readonly detail?: string;
}

export interface VerifyCliSandboxOptions {
  readonly environment?: 'sandbox' | 'production';
  readonly cliPath?: string;
  readonly configPath?: string;
  readonly capabilities?: CliCapabilities;
  readonly expectedModel?: Choices['integrationType'];
  readonly expectedAccountId?: string;
  readonly workspace?: CliWorkspace;
  readonly savedLogin?: boolean;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

export interface ManagedMcpVerifyResult {
  readonly status: SandboxCheckStatus;
  readonly authenticated: SandboxCheckStatus;
  readonly initialized: boolean;
  readonly cleanExit: boolean;
  readonly tool?: string;
  readonly conflict?: SandboxConflict;
  readonly detail?: string;
}

export interface VerifyManagedMcpReadOptions {
  readonly environment?: 'sandbox' | 'production';
  readonly expectedAccountId?: string;
  readonly timeoutMs?: number;
  readonly exitTimeoutMs?: number;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

function isNetworkFailureText(raw: string): boolean {
  return /\b(?:unreachable|econnrefused|enotfound|etimedout|econnreset|enetunreach|ehostunreach|timed out|timeout|dial tcp|no such host|tls|socket hang up|network|offline|502|503|504)\b/i.test(raw);
}

export function classifyAuthFailureText(raw: string): SandboxConflict | undefined {
  const detail = cleanRedactedText(raw);
  if (!detail) return undefined;
  const httpStatus = /\bHTTP\s+(\d{3})\b/i.exec(detail)?.[1];
  if (httpStatus === '401') return { kind: 'revoked-key', detail, retryable: true };
  if (httpStatus === '403' || (!httpStatus && /\b403\b/.test(detail))) return { kind: 'access-denied', detail, retryable: false };
  if (!httpStatus && /\b(?:401|unauthorized|revoked|invalid (?:api )?key|invalid token|invalid credentials?|rejected the saved api key|expired)\b/i.test(detail)) {
    return { kind: 'revoked-key', detail, retryable: true };
  }
  if (/\b(?:wrong[_ ]environment|belongs to (?:sandbox|production)|authenticates against)\b/i.test(detail)) {
    return { kind: 'env-conflict', detail, retryable: true };
  }
  if (!httpStatus && !isNetworkFailureText(detail) && /\b(?:forbidden|insufficient permissions?|permission denied|access denied)\b/i.test(detail)) {
    return { kind: 'access-denied', detail, retryable: false };
  }
  return undefined;
}

function checkAccountConflict(
  access: Access,
  workspace: CliWorkspace | undefined,
  liveAccountId: string | null,
  opts: Pick<VerifyCliSandboxOptions, 'expectedModel' | 'expectedAccountId'>,
): SandboxConflict | undefined {
  if (opts.expectedModel && opts.expectedModel !== 'not decided' && !modelMatches(access, opts.expectedModel)) {
    return {
      kind: 'account-conflict',
      detail: `Selected business model (${opts.expectedModel}) conflicts with verified account access (${access}).`,
      retryable: true,
    };
  }
  const expectedId = opts.expectedAccountId?.trim();
  if (!expectedId) return;
  const scope = accountScope(expectedId, access, workspace);
  if (scope === 'conflict' || (scope === 'live-account' && expectedId !== liveAccountId)) {
    return {
      kind: 'account-conflict',
      detail: `Could not verify account scope (${cleanRedactedText(expectedId)}) for the active login.`,
      retryable: true,
    };
  }
  return undefined;
}

function liveData(stdout: string): unknown {
  const parsed = parseJson(stdout);
  if (field(field(parsed, 'meta'), 'source') !== 'live') return;
  return field(field(parsed, 'results'), 'data');
}

export async function verifyCliSandbox(
  repo: string,
  env: NodeJS.ProcessEnv,
  opts: VerifyCliSandboxOptions = {},
): Promise<CliAuthReadResult> {
  const environment = opts.environment ?? 'sandbox';
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? 8000;

  const preConflicts = detectSandboxConflicts(env, {
    environment,
    savedLogin: Boolean(opts.configPath || opts.savedLogin),
    rejectAmbiguousShellKey: true,
    expectedModel: opts.expectedModel,
    expectedAccountId: opts.expectedAccountId,
    workspace: opts.workspace,
  });
  if (preConflicts.length > 0) {
    const primary = preConflicts[0]!;
    return {
      reachability: 'not-run',
      authenticated: 'not-run',
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      conflict: primary,
      detail: primary.detail,
    };
  }

  let cliPath = opts.cliPath;
  if (!cliPath) {
    const cli = bundledCli();
    if (cli.kind !== 'bundled') {
      return { reachability: 'not-run', authenticated: 'not-run', detail: cli.reason };
    }
    cliPath = cli.path;
  }

  let configPath = opts.configPath;
  let workspace = opts.workspace;

  if (!configPath) {
    const store = cliStore(repo, env, platform, environment);
    if (!store.configPath) {
      return {
        reachability: 'not-run',
        authenticated: 'not-run',
        detail: store.reason ?? 'Straddle CLI credentials store is unavailable.',
      };
    }
    configPath = store.configPath;
    workspace ??= store.workspace;

    const storeConflicts = detectSandboxConflicts(env, {
      environment,
      savedLogin: store.present,
      rejectAmbiguousShellKey: true,
      expectedModel: opts.expectedModel,
      expectedAccountId: opts.expectedAccountId,
      workspace,
      runtimeContext: store.runtimeContext,
    });
    if (storeConflicts.length > 0) {
      const primary = storeConflicts[0]!;
      return {
        reachability: 'not-run',
        authenticated: 'not-run',
        ...(workspace ? { workspace } : {}),
        conflict: primary,
        detail: primary.detail,
      };
    }

    if (!store.present) {
      return {
        reachability: 'not-run',
        authenticated: 'not-run',
        detail: 'No saved Straddle CLI credentials configured.',
      };
    }
  }

  const childEnv = safeSubprocessEnv(environmentEnv(env, environment), { cwd: repo, platform });
  const saved = workspace ? { workspace } : {};
  const probe = (args: string[]) => runProbe(cliPath, [...args, '--config', configPath], childEnv, timeoutMs, repo, platform, opts.signal);
  let reachability: SandboxCheckStatus = 'not-run';

  // doctor --verify-auth retries rejected credentials on the other origin. Only probe reachability here.
  if (opts.capabilities?.doctor ?? true) {
    const doc = await probe(['doctor', '--json']);
    const report = parseJson(doc.stdout);
    const origin = text(field(report, 'base_url'))?.replace(/\/+$/, '');
    if (field(report, 'environment_conflict') || (origin && origin !== childEnv.STRADDLE_BASE_URL)) {
      const detail = 'The Straddle CLI destination conflicts with the selected environment.';
      return {
        ...saved, reachability, authenticated: 'not-run', detail,
        conflict: { kind: 'env-conflict', detail, retryable: false },
      };
    }
    const api = text(field(report, 'api')) ?? '';
    if (doc.status !== 0 || !origin || !/^reachable\b/i.test(api)) {
      return {
        ...saved, reachability: 'failed', authenticated: 'not-run',
        detail: doc.timedOut ? 'Straddle CLI doctor timed out.' : 'Straddle CLI doctor could not confirm API reachability.',
      };
    }
    reachability = 'passed';
    if (field(report, 'auth') !== 'configured') {
      return { ...saved, reachability, authenticated: 'not-run', detail: 'Straddle CLI doctor could not confirm a configured credential.' };
    }
  }

  const list = (resource: 'accounts' | 'customers') =>
    probe([resource, 'list', '--json', '--data-source', 'live', '--no-cache', '--page-size', '1']);
  let result = await list('accounts');
  let access: Access = 'Embed';
  const httpStatus = /\bHTTP\s+(\d{3})\b/i.exec(result.stderr)?.[1];
  const denied = httpStatus ? httpStatus === '403' : /\b(?:403|forbidden)\b/i.test(result.stderr);
  if (result.status !== null && result.status !== 0 && denied) {
    reachability = 'passed';
    access = 'Direct';
    result = await list('customers');
  }
  if (result.status === 0) {
    const data = liveData(result.stdout);
    if (!Array.isArray(data)) {
      return { ...saved, reachability, authenticated: 'failed', detail: 'The Straddle CLI did not return a live list.' };
    }
    const expectedId = opts.expectedAccountId?.trim();
    let accountId: string | null = null;
    if (access === 'Embed' && expectedId && accountScope(expectedId, access, workspace) === 'live-account') {
      if (data.some(account => allowlistedId(field(account, 'id')) === expectedId)) {
        accountId = expectedId;
      } else {
        const lookup = await probe(['accounts', 'get', expectedId, '--json', '--data-source', 'live', '--no-cache']);
        if (lookup.status === 0) {
          if (allowlistedId(field(liveData(lookup.stdout), 'id')) === expectedId) accountId = expectedId;
        } else {
          const conflict = classifyAuthFailureText(lookup.stderr);
          if (conflict) return { ...saved, reachability: 'passed', authenticated: 'failed', conflict, detail: conflict.detail };
          if (lookup.status === null || isNetworkFailureText(lookup.stderr)) {
            return { ...saved, reachability: 'passed', authenticated: 'not-run', detail: 'Could not complete the live account lookup.' };
          }
        }
      }
    } else if (access === 'Embed' && !expectedId) {
      accountId = allowlistedId(field(data[0], 'id'));
    }
    const conflict = checkAccountConflict(access, workspace, accountId, opts);
    return {
      ...saved, reachability: 'passed', authenticated: conflict ? 'failed' : 'passed', access,
      ...(accountId ? { accountId } : {}),
      ...(conflict ? { conflict, detail: conflict.detail } : {}),
    };
  }
  if (result.status === null || isNetworkFailureText(result.stderr)) {
    return {
      ...saved, reachability: reachability === 'passed' ? 'passed' : 'failed', authenticated: 'not-run',
      detail: result.timedOut ? 'Authenticated Straddle CLI read timed out.' : 'Could not complete the Straddle CLI read.',
    };
  }
  const conflict = classifyAuthFailureText(result.stderr);
  return {
    ...saved, reachability: conflict || /\b403\b/.test(result.stderr) ? 'passed' : reachability,
    authenticated: 'failed',
    ...(conflict ? { conflict } : {}),
    detail: conflict?.detail ?? 'Authenticated Straddle CLI read failed.',
  };
}

function extractMcpToolErrorText(result: unknown): string {
  const content = field(result, 'content');
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => text(field(item, 'text')))
      .filter((item): item is string => Boolean(item));
    if (texts.length > 0) return cleanRedactedText(texts.join(' '));
  }
  return cleanRedactedText(text(field(result, 'message')) ?? 'MCP tool returned an error.');
}

function verifiedMcpRead(
  result: unknown,
  environment: string,
  expectedAccountId?: string,
  operationId?: 'listAccounts' | 'listCustomers' | 'getAccount',
): 'verified' | 'lookup' | 'denied' | 'revoked' | 'wrong-environment' | 'mismatch' | 'invalid' {
  if (field(result, 'isError') === true) return 'invalid';
  const content = field(result, 'content');
  if (!Array.isArray(content) || field(content[0], 'type') !== 'text') return 'invalid';
  const body = parseJson(text(field(content[0], 'text')) ?? '');
  const actualEnvironment = field(body, 'environment');
  if (actualEnvironment !== environment) return actualEnvironment ? 'wrong-environment' : 'invalid';
  if (operationId) {
    if (field(body, 'operationId') !== operationId) return 'invalid';
    const status = field(body, 'status');
    if (status === 401) return 'revoked';
    if (status === 403) return 'denied';
    if (status !== 200) return 'invalid';
    if (operationId === 'getAccount' && field(field(field(body, 'data'), 'data'), 'id') !== expectedAccountId) return 'mismatch';
    return 'verified';
  }
  const accounts = field(body, 'accounts');
  if (!Array.isArray(accounts)) return 'invalid';
  const pageSize = field(body, 'accountsPageSize');
  if (typeof pageSize === 'number') {
    if (expectedAccountId && !accounts.some(account => field(account, 'id') === expectedAccountId)) return 'lookup';
    return 'verified';
  }
  return pageSize === undefined && accounts.length === 0 && /\b403\b/.test(text(field(body, 'note')) ?? '')
    ? 'denied' : 'invalid';
}

export async function verifyManagedMcpRead(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: VerifyManagedMcpReadOptions = {},
): Promise<ManagedMcpVerifyResult> {
  const environment = opts.environment ?? 'sandbox';
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const exitTimeoutMs = opts.exitTimeoutMs ?? Math.min(timeoutMs, 3000);
  const [conflict] = detectSandboxConflicts(env, { environment, savedLogin: true, rejectAmbiguousShellKey: true });
  if (conflict) {
    return { status: 'not-run', authenticated: 'not-run', initialized: false, cleanExit: false, conflict, detail: conflict.detail };
  }
  const selected = args.length === 4 ? 'sandbox' : args.length === 6 && args[4] === '--env' ? args[5] : undefined;
  if (args[0] !== 'mcp' || args[1] !== 'stdio' || args[2] !== '--config' || !isAbsolute(args[3] ?? '') || selected !== environment) {
    return { status: 'not-run', authenticated: 'not-run', initialized: false, cleanExit: false, detail: 'Expected a managed Straddle MCP command for the selected environment.' };
  }
  const childEnv = safeSubprocessEnv(environmentEnv(env, environment), { cwd: opts.cwd, platform });

  if (opts.signal?.aborted) {
    return { status: 'failed', authenticated: 'not-run', initialized: false, cleanExit: false, detail: 'Managed MCP verification was cancelled.' };
  }

  let prepared;
  try {
    prepared = prepareCommand(command, [...args], childEnv, platform);
  } catch (err) {
    const detail = cleanRedactedText(err instanceof Error ? err.message : String(err));
    return { status: 'failed', authenticated: 'not-run', initialized: false, cleanExit: false, detail };
  }

  const child = spawn(prepared.bin, prepared.args, {
    ...prepared.options,
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdin?.on('error', () => { /* child may close stdin early on auth/config error */ });

  let stderrText = '';
  let stdoutBytes = 0;
  let stdoutLineBuf = '';
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: string | null = null;
  let protocolError: string | null = null;
  let pending: {
    id: number;
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  } | null = null;

  const failPending = (reason: string) => {
    if (!pending) return;
    const waiter = pending;
    pending = null;
    waiter.reject(new Error(reason));
  };

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
    child.once('error', (err) => {
      spawnError = cleanRedactedText(err.message);
      exited = true;
      failPending(spawnError || 'Failed to spawn managed MCP process.');
      resolveClose({ code: null, signal: null });
    });
    child.once('close', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      failPending(cleanRedactedText(stderrText) || `Managed MCP process exited unexpectedly (code ${code ?? 'null'}).`);
      resolveClose({ code, signal });
    });
  });

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const parsed = parseJson(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      protocolError = 'Managed MCP server returned malformed JSON-RPC output.';
      failPending(protocolError);
      return;
    }
    const record = parsed as Record<string, unknown>;
    if (record.jsonrpc !== '2.0') {
      protocolError = 'Managed MCP server returned a non-JSON-RPC 2.0 message.';
      failPending(protocolError);
      return;
    }
    if (!('id' in record) && typeof record.method === 'string') return;
    if (pending && pending.id === record.id && ('result' in record) !== ('error' in record)) {
      const waiter = pending;
      pending = null;
      waiter.resolve(record);
    } else {
      protocolError = 'Managed MCP server returned an unexpected JSON-RPC response.';
      failPending(protocolError);
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBytes += Buffer.byteLength(chunk, 'utf8');
    if (stdoutBytes > MCP_MAX_STDOUT_BYTES) {
      protocolError = 'Managed MCP server response exceeded size limit.';
      failPending(protocolError);
      return;
    }
    stdoutLineBuf += chunk;
    for (let nl = stdoutLineBuf.indexOf('\n'); nl >= 0; nl = stdoutLineBuf.indexOf('\n')) {
      const line = stdoutLineBuf.slice(0, nl);
      stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
      handleLine(line);
    }
  });
  child.stdout?.on('end', () => {
    if (stdoutLineBuf.trim()) {
      const rest = stdoutLineBuf;
      stdoutLineBuf = '';
      handleLine(rest);
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrText.length < MCP_MAX_STDERR_BYTES) {
      stderrText += chunk.slice(0, MCP_MAX_STDERR_BYTES - stderrText.length);
    }
  });

  let timedOut = false;
  const killChild = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) terminateProcessTree(child.pid, 'SIGKILL', childEnv, platform);
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const onAbort = () => {
    failPending('Managed MCP verification was cancelled.');
    killChild();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const deadline = setTimeout(() => {
    timedOut = true;
    failPending('Managed MCP verification timed out.');
    killChild();
  }, timeoutMs);

  const sendMessage = (payload: Record<string, unknown>) => {
    child.stdin?.write(`${JSON.stringify(payload)}\n`);
  };

  const request = (id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (protocolError) return Promise.reject(new Error(protocolError));
    if (spawnError) return Promise.reject(new Error(spawnError));
    if (exited) return Promise.reject(new Error(cleanRedactedText(stderrText) || 'Managed MCP process exited before answering.'));
    return new Promise((resolveReq, rejectReq) => {
      pending = { id, resolve: resolveReq, reject: rejectReq };
      sendMessage({ jsonrpc: '2.0', id, method, params });
    });
  };

  let initialized = false;
  let authenticated: SandboxCheckStatus = 'not-run';
  let readConflict: SandboxConflict | undefined;
  let detail: string | undefined;
  let toolUsed: string | undefined;

  try {
    const initResp = await request(1, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: '@straddlecom/wizard', version: WIZARD_VERSION },
    });
    const initError = field(initResp, 'error');
    if (initError && typeof initError === 'object') {
      const msg = cleanRedactedText(text(field(initError, 'message')) ?? 'Managed MCP initialize failed.');
      readConflict = classifyAuthFailureText(msg);
      authenticated = readConflict ? 'failed' : isNetworkFailureText(msg) ? 'not-run' : 'failed';
      detail = readConflict?.detail ?? msg;
    } else if (field(field(initResp, 'result'), 'protocolVersion') !== MCP_PROTOCOL_VERSION) {
      detail = 'Managed MCP did not negotiate the requested protocol version.';
    } else {
      initialized = true;
      sendMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

      const runTool = async (id: number, name: string, toolArgs: Record<string, unknown>) => {
        toolUsed = name;
        return request(id, 'tools/call', { name, arguments: toolArgs });
      };

      let callResp = await runTool(2, 'straddle_get_account_context', {});

      const isUnknownTool = (resp: Record<string, unknown>): boolean => {
        const errObj = field(resp, 'error');
        if (errObj && typeof errObj === 'object') {
          const code = field(errObj, 'code');
          const msg = text(field(errObj, 'message')) ?? '';
          return code === -32601 || /unknown tool|tool not found|method not found/i.test(msg);
        }
        const resObj = field(resp, 'result');
        if (resObj && typeof resObj === 'object' && field(resObj, 'isError') === true) {
          return /unknown tool|tool not found/i.test(extractMcpToolErrorText(resObj));
        }
        return false;
      };

      const { expectedAccountId } = opts;
      let read = verifiedMcpRead(field(callResp, 'result'), environment, expectedAccountId);
      if (read === 'lookup' || read === 'denied' || isUnknownTool(callResp)) {
        const operationId = expectedAccountId ? 'getAccount' : read === 'denied' ? 'listCustomers' : 'listAccounts';
        callResp = await runTool(3, 'straddle_api_read', {
          operationId,
          ...(expectedAccountId ? { pathParams: { account_id: expectedAccountId } } : {}),
        });
        read = verifiedMcpRead(field(callResp, 'result'), environment, expectedAccountId, operationId);
      }

      const callError = field(callResp, 'error');
      const callResult = field(callResp, 'result');
      if (callError && typeof callError === 'object') {
        const msg = cleanRedactedText(text(field(callError, 'message')) ?? 'Managed MCP read failed.');
        readConflict = classifyAuthFailureText(msg);
        authenticated = readConflict ? 'failed' : isNetworkFailureText(msg) ? 'not-run' : 'failed';
        detail = readConflict?.detail ?? msg;
      } else if (!callResult || typeof callResult !== 'object' || Array.isArray(callResult)) {
        authenticated = 'failed';
        detail = 'Managed MCP tools/call response was missing a valid result object.';
      } else if (field(callResult, 'isError') === true) {
        const msg = extractMcpToolErrorText(callResult);
        readConflict = classifyAuthFailureText(msg);
        authenticated = 'failed';
        detail = readConflict?.detail ?? msg;
      } else if (read === 'wrong-environment') {
        authenticated = 'failed';
        detail = `Managed MCP returned a response for the wrong environment. Check the saved ${environment} login.`;
        readConflict = { kind: 'env-conflict', detail, retryable: true };
      } else if (read === 'revoked') {
        authenticated = 'failed';
        detail = 'Managed MCP rejected the saved API key (HTTP 401).';
        readConflict = { kind: 'revoked-key', detail, retryable: true };
      } else if (read === 'mismatch') {
        authenticated = 'failed';
        detail = 'Managed MCP could not verify the selected acting account. Check `straddle use-account` and your saved login.';
        readConflict = { kind: 'account-conflict', detail, retryable: true };
      } else if (read === 'denied') {
        authenticated = 'failed';
        detail = 'Managed MCP request was denied (HTTP 403). Check account permissions and selection; Wizard will not route around denied access.';
        readConflict = { kind: 'access-denied', detail, retryable: false };
      } else if (read !== 'verified') {
        authenticated = 'failed';
        detail = 'Managed MCP did not confirm an authenticated read for the selected environment.';
      } else {
        authenticated = 'passed';
      }
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleaned = cleanRedactedText(rawMsg || stderrText);
    readConflict = classifyAuthFailureText(cleaned) ?? classifyAuthFailureText(stderrText);
    authenticated = readConflict ? 'failed' : 'not-run';
    detail = readConflict?.detail ?? (timedOut ? 'Managed MCP verification timed out.' : cleaned || 'Managed MCP verification failed.');
  } finally {
    clearTimeout(deadline);
    try {
      child.stdin?.end();
    } catch { /* ignore */ }
  }

  let exitedInTime = exited;
  if (!exited) {
    exitedInTime = await Promise.race([
      closePromise.then(() => true),
      new Promise<boolean>((resolveWait) => {
        const exitTimer = setTimeout(() => resolveWait(false), exitTimeoutMs);
        closePromise.then(() => clearTimeout(exitTimer));
      }),
    ]);
    if (!exitedInTime) killChild();
  }
  opts.signal?.removeEventListener('abort', onAbort);
  const cleanExit = exitedInTime && !timedOut && !spawnError && exitCode === 0 && exitSignal === null;

  if (opts.signal?.aborted || protocolError) {
    authenticated = 'not-run';
    detail = protocolError ?? 'Managed MCP verification was cancelled.';
  } else if (authenticated === 'passed' && !cleanExit) {
    authenticated = 'not-run';
    detail = 'Managed MCP process did not exit cleanly after closing stdin.';
  }

  const status: SandboxCheckStatus = initialized && authenticated === 'passed' && cleanExit && !readConflict
    ? 'passed'
    : 'failed';

  return {
    status,
    authenticated,
    initialized,
    cleanExit,
    ...(toolUsed ? { tool: toolUsed } : {}),
    ...(readConflict ? { conflict: readConflict } : {}),
    ...(detail ? { detail: cleanRedactedText(detail) } : {}),
  };
}

// Match the CLI's capability probe, not its cross-environment retry on a 401.
// A denied accounts read alone says nothing about the validity of the key.
export async function verifySandbox(key: string, cancel: AbortSignal): Promise<{ access: Access } | { reason: string }> {
  if (!validSandboxKey(key)) {
    return { reason: `Use one Sandbox key from ${DASHBOARD_API_KEYS_URL}. ${dashboardSelectionNote('sandbox')} Wizard sent no request.` };
  }
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(8000)]);
  const read = async (collection: 'accounts' | 'customers') => {
    const response = await fetch(`${ORIGIN}/v1/${collection}?page_size=1`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error', signal, cache: 'no-store',
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status;
    }
    return Array.isArray(field(await response.json(), 'data')) ? 200 : null;
  };
  try {
    let status = await read('accounts');
    if (status === 200) return { access: 'Embed' };
    if (status === 403) {
      status = await read('customers');
      if (status === 200) return { access: 'Direct' };
    }
    if (status === 401) {
      return { reason: `Sandbox rejected this key. Check your key at ${DASHBOARD_API_KEYS_URL}. ${dashboardSelectionNote('sandbox')}` };
    }
    return { reason: `Sandbox couldn’t confirm account access. Try again, change the key, or check ${DASHBOARD_API_KEYS_URL}. ${dashboardSelectionNote('sandbox')}` };
  } catch {
    return { reason: signal.aborted ? 'The Sandbox check timed out.' : 'Wizard couldn’t read the Sandbox response. Check your connection and try again.' };
  }
}

// Use the CLI's normal per-user store, never a project path or a redirected config.
// Only the bundled CLI sees the file contents. Its output never reaches the terminal.
// The CLI resolves the store with Go's os.UserHomeDir: USERPROFILE on Windows, HOME elsewhere.
function openCliStore(
  repo: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  environment: 'sandbox' | 'production' = 'sandbox',
): { store: CliStore; writeValidatedEnv?: (absFile: string) => WriteEnvResult } {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
  const config = join(home, '.config', 'straddle', 'config.toml');
  const platformConfig = join(home, '.config', 'straddle', 'platform.toml');
  const unsafe = 'Use the default CLI config outside your project, without symlinks or a STRADDLE_CONFIG or STRADDLE_PLATFORM_CONFIG override.';
  if (env.STRADDLE_CONFIG || env.STRADDLE_PLATFORM_CONFIG || !isAbsolute(home)) return { store: { reason: unsafe } };
  const safe = () => {
    const path = relative(realpathSync(repo), join(realpathSync(home), '.config', 'straddle', 'config.toml'));
    if (!isAbsolute(path) && !path.startsWith(`..${sep}`)) return false;
    for (const entry of [join(home, '.config'), join(home, '.config', 'straddle'), config, platformConfig]) {
      const stat = lstatSync(entry, { throwIfNoEntry: false });
      if (stat && !(entry === config || entry === platformConfig ? stat.isFile() : stat.isDirectory())) return false;
    }
    return true;
  };
  const childEnv = environmentEnv(env, environment);
  const options = { env: childEnv, timeout: 4000, windowsHide: true };
  try {
    if (!safe()) return { store: { reason: unsafe } };
    const cli = bundledCli();
    if (cli.kind !== 'bundled') return { store: { reason: 'Install Wizard with optional packages to save a key for the CLI.' } };
    const readStatus = () => {
      const check = spawnSync(cli.path, ['auth', 'status', '--json', '--config', config], {
        ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_384,
      });
      const parsed = parseJson(check.stdout ?? '');
      const present = field(parsed, 'authenticated');
      // An empty CLI store reports authenticated: false with exit code 4.
      if (typeof present !== 'boolean' || (check.status !== 0 && !(check.status === 4 && !present))) return null;
      if (environment === 'production' && field(parsed, 'environment') !== environment) return null;
      const contextCheck = spawnSync(cli.path, ['agent-context', '--config', config], {
        ...options, env: { ...childEnv, STRADDLE_BASE_URL: undefined },
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 512 * 1024,
      });
      const runtimeContext = contextCheck.error || contextCheck.signal
        ? { error: 'Straddle CLI runtime context could not be read.' }
        : contextCheck.status === 0
          ? parseCliRuntimeContext(field(parseJson(contextCheck.stdout ?? ''), 'runtime_context'))
          : undefined;
      return {
        present,
        workspace: parseCliWorkspace(field(parsed, 'workspace')),
        runtimeContext,
        environmentsConfigured: parseEnvironmentsConfigured(field(parsed, 'environments_configured')),
      };
    };
    const status = readStatus();
    if (!status) {
      return { store: { reason: 'Check your CLI configuration with straddle auth status and try again.' } };
    }
    const isLoginUnsupported = () => {
      const help = spawnSync(cli.path, ['auth', 'login', '--help'], {
        ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16_384,
      });
      const out = `${help.stdout ?? ''}\n${help.stderr ?? ''}`;
      return /unknown command\s+"?login"?/i.test(out) || !/\bauth login\b/i.test(out);
    };
    const sandboxActions = environment === 'sandbox' ? {
      save(key: string) {
        try {
          return validSandboxKey(key) && safe() && spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], {
            ...options, input: key, stdio: ['pipe', 'ignore', 'ignore'],
          }).status === 0;
        } catch { return false; }
      },
      login(loginOpts?: { release?: () => void }): CliLoginResult {
        try {
          if (!safe()) return { kind: 'failed', reason: unsafe };
          loginOpts?.release?.();
          const run = spawnSync(cli.path, ['auth', 'login', '--config', config], {
            env: safeSubprocessEnv(sandboxEnv(env), { cwd: repo, platform }),
            stdio: 'inherit',
            windowsHide: true,
          });
          if (run.signal || run.status === 130) return { kind: 'cancelled' };
          if (run.status === 0) {
            const next = readStatus();
            if (next?.present) return { kind: 'authenticated', workspace: next.workspace };
            if (isLoginUnsupported()) return { kind: 'unsupported', reason: UPGRADE_CLI_HINT };
            return { kind: 'failed', reason: 'Sign-in did not complete. Try again or enter a Sandbox key.' };
          }
          if (isLoginUnsupported()) return { kind: 'unsupported', reason: UPGRADE_CLI_HINT };
          if (run.status === 4) return { kind: 'failed', reason: 'Sign-in was cancelled or expired. Try again or enter a Sandbox key.' };
          return { kind: 'failed', reason: 'Sign-in failed. Try again or enter a Sandbox key.' };
        } catch {
          return { kind: 'failed', reason: 'Could not launch browser sign-in. Try again or enter a Sandbox key.' };
        }
      },
      writeEnv(targetFile: string): WriteEnvResult {
        const validated = validateWriteEnvTarget(repo, targetFile, env, platform);
        if ('reason' in validated) return { kind: 'failed', reason: validated.reason };
        return writeValidatedEnv(validated.absFile);
      },
    } : {};
    const writeValidatedEnv = (absFile: string): WriteEnvResult => {
      try {
        if (!safe()) return { kind: 'failed', reason: unsafe };
        const run = spawnSync(cli.path, ['auth', 'write-env', '--file', absFile, '--json', '--config', config], {
          env: safeSubprocessEnv(sandboxEnv(env), { cwd: repo, platform }),
          cwd: repo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 8000,
          maxBuffer: 16_384,
          windowsHide: true,
        });
        if (run.status === 0) {
          const parsed = parseJson(run.stdout ?? '');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
            if (/Usage:\s+straddle auth\b/i.test(out) && !/\bauth write-env\b/i.test(out)) {
              return { kind: 'unsupported', reason: UPGRADE_CLI_HINT };
            }
            return { kind: 'failed', reason: 'Unexpected response from `straddle auth write-env`.' };
          }
          const written = field(parsed, 'written') === true;
          const reason = text(field(parsed, 'reason'));
          const path = text(field(parsed, 'path')) ?? absFile;
          const rawKeys = field(parsed, 'keys');
          const keys = validateSandboxEnvKeys(rawKeys);
          if ('reason' in keys) return { kind: 'failed', reason: keys.reason };
          if (!written && reason === 'already_set') return { kind: 'already_set', path, keys: keys.keys };
          if (written) return { kind: 'written', path, keys: keys.keys };
          return { kind: 'failed', reason: 'Unexpected response from `straddle auth write-env`.' };
        }
        const detail = redact(`${run.stderr ?? ''}\n${run.stdout ?? ''}`).trim();
        if (/unknown (?:command|flag)/i.test(detail)) return { kind: 'unsupported', reason: UPGRADE_CLI_HINT };
        const firstLine = detail.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        return { kind: 'failed', reason: firstLine || 'Could not write Sandbox credentials to the env file.' };
      } catch {
        return { kind: 'failed', reason: 'Could not run `straddle auth write-env`.' };
      }
    };
    return {
      store: {
        present: status.present,
        configPath: config,
        workspace: status.workspace,
        ...(status.runtimeContext ? { runtimeContext: status.runtimeContext } : {}),
        environmentsConfigured: status.environmentsConfigured,
        ...sandboxActions,
      },
      ...(environment === 'sandbox' ? { writeValidatedEnv } : {}),
    };
  } catch { return { store: { reason: unsafe } }; }
}

export function cliStore(
  repo: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  environment: 'sandbox' | 'production' = 'sandbox',
): CliStore {
  return openCliStore(repo, env, platform, environment).store;
}

function isWithinDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function findEnclosingGitDir(startDir: string): string | null {
  let current = startDir;
  for (; ;) {
    if (lstatSync(join(current, '.git'), { throwIfNoEntry: false })) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function validateSandboxEnvKeys(rawKeys: unknown): { keys: string[] } | { reason: string } {
  if (rawKeys === undefined) return { keys: ['STRADDLE_ENVIRONMENT', 'STRADDLE_API_KEY'] };
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    return { reason: 'Unexpected empty env key list from `straddle auth write-env`.' };
  }
  const keys: string[] = [];
  for (const item of rawKeys) {
    if (typeof item !== 'string' || !ENV_KEY_NAME.test(item)) {
      return { reason: 'Refused invalid env key name from `straddle auth write-env`.' };
    }
    if (BROWSER_EXPOSED_ENV_PREFIX.test(item)) {
      return { reason: `Refused browser-exposed env key ${item}. Only server-only STRADDLE_ENVIRONMENT and STRADDLE_API_KEY are allowed.` };
    }
    if (!ALLOWED_SANDBOX_ENV_KEYS.has(item)) {
      return { reason: `Refused unexpected env key ${item}. Only server-only STRADDLE_ENVIRONMENT and STRADDLE_API_KEY are allowed.` };
    }
    if (!keys.includes(item)) keys.push(item);
  }
  return { keys };
}

function validateWriteEnvTarget(
  repo: string,
  targetFile: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { absFile: string } | { reason: string } {
  try {
    return resolveWriteEnvTarget(repo, targetFile, env, platform);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    return { reason: 'Could not verify the env file path. Check directory permissions and try again.' };
  }
}

function resolveWriteEnvTarget(
  repo: string,
  targetFile: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { absFile: string } | { reason: string } {
  const rawTarget = targetFile.trim();
  if (!rawTarget || /[\0\r\n]/.test(targetFile)) {
    return { reason: 'Env file path must be a non-empty path without line breaks.' };
  }

  let repoReal: string;
  try {
    repoReal = realpathSync(repo);
  } catch {
    return { reason: 'Could not resolve the project repository path.' };
  }

  const candidate = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(repoReal, rawTarget);
  const relToRepo = relative(repoReal, candidate);
  if (!relToRepo || relToRepo === '.' || relToRepo === '..' || relToRepo.startsWith(`..${sep}`) || isAbsolute(relToRepo)) {
    return { reason: 'Refusing to write credentials outside the project repository.' };
  }

  const segments = relToRepo.split(/[\\/]+/).filter(Boolean);
  const fileName = basename(candidate);
  if (BROWSER_EXPOSED_ENV_PREFIX.test(fileName) || BROWSER_EXPOSED_FILENAME_TOKEN.test(fileName)) {
    return { reason: `Refusing browser-exposed env filename ${fileName}. Use a server-only gitignored .env file such as .env.local.` };
  }
  if (segments.slice(0, -1).some((segment) => BROWSER_EXPOSED_PATH_SEGMENT.test(segment))) {
    return { reason: `Refusing to write credentials inside a browser-exposed or metadata directory (${relToRepo}).` };
  }
  if (!ALLOWED_ENV_FILENAME.test(fileName) || DISALLOWED_ENV_FILENAME.test(fileName)) {
    return { reason: `Refusing env filename ${fileName}. Use a gitignored Sandbox .env file such as .env.local or .env.` };
  }

  let walked = repoReal;
  for (const dirSegment of segments.slice(0, -1)) {
    walked = join(walked, dirSegment);
    const stat = lstatSync(walked, { throwIfNoEntry: false });
    if (!stat) return { reason: `Target directory for ${relToRepo} does not exist.` };
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { reason: `Refusing to write credentials through symlink or non-directory path (${relToRepo}).` };
    }
  }

  const parentReal = realpathSync(dirname(candidate));
  if (!isWithinDir(repoReal, parentReal)) {
    return { reason: 'Refusing to write credentials outside the project repository.' };
  }

  const absFile = join(parentReal, fileName);
  const fileStat = lstatSync(absFile, { throwIfNoEntry: false });
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      return { reason: `Refusing to write credentials to symlink ${relToRepo}.` };
    }
    if (!fileStat.isFile()) {
      return { reason: `Target env path ${relToRepo} must be a regular file.` };
    }
  }

  if (findEnclosingGitDir(parentReal)) {
    for (const redirectVar of GIT_REDIRECT_VARS) {
      if (env[redirectVar]) {
        return { reason: `Unset ${redirectVar} before writing credentials so Git can verify ${relToRepo}.` };
      }
    }
    const safeGitEnv = safeSubprocessEnv(env, { cwd: parentReal, platform });
    for (const key of Object.keys(safeGitEnv)) {
      if (/^(?:GIT|STRADDLE)_/i.test(key)) delete safeGitEnv[key];
    }
    const gitBin = resolveExecutable('git', safeGitEnv, { cwd: parentReal, platform });
    if (!gitBin) {
      return { reason: 'git is required to verify .gitignore before writing credentials.' };
    }
    const tracked = spawnSync(gitBin, ['--no-optional-locks', '-C', parentReal, '--literal-pathspecs', 'ls-files', '--', fileName], {
      cwd: parentReal,
      env: safeGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
      maxBuffer: 16_384,
      windowsHide: true,
    });
    if (tracked.status !== 0) {
      return { reason: `Could not verify whether Git tracks ${relToRepo}.` };
    }
    if ((tracked.stdout ?? '').trim().length > 0) {
      return { reason: `${relToRepo} is tracked by Git; remove it from the index and add it to .gitignore before writing Sandbox credentials.` };
    }
    const ignored = spawnSync(gitBin, ['--no-optional-locks', '-C', parentReal, 'check-ignore', '-q', '--', fileName], {
      cwd: parentReal,
      env: safeGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
      maxBuffer: 16_384,
      windowsHide: true,
    });
    if (ignored.status === 1) {
      return { reason: `${relToRepo} is not ignored by .gitignore; add ${fileName} to .gitignore before writing Sandbox credentials.` };
    }
    if (ignored.status !== 0) {
      return { reason: `Could not verify .gitignore for ${relToRepo}.` };
    }
  }

  return { absFile };
}

export function writeSandboxEnv(
  repo: string,
  targetFile: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  environment: 'sandbox' | 'production' = 'sandbox',
): WriteEnvResult {
  if (environment !== 'sandbox') {
    return { kind: 'failed', reason: 'Writing credentials to an env file is only allowed in Sandbox.' };
  }
  const validated = validateWriteEnvTarget(repo, targetFile, env, platform);
  if ('reason' in validated) {
    return { kind: 'failed', reason: validated.reason };
  }
  const { store, writeValidatedEnv } = openCliStore(repo, env, platform, 'sandbox');
  if (!writeValidatedEnv) {
    return { kind: 'failed', reason: store.reason ?? 'Straddle CLI credentials store is unavailable.' };
  }
  return writeValidatedEnv(validated.absFile);
}
