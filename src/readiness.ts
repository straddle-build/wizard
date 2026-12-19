import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { bundleLabel, isOffline, loadCachedRelease, loadLocalBundle, type Bundle, type BundleCheck } from './bundle.ts';
import { CLIENT_NAMES, managedMcpServer, supportsClientManagedMcp, type ClientName, type ManagedMcpServer } from './clients.ts';
import type { EnvFile } from './discovery.ts';
import { safeSubprocessEnv } from './exec-path.ts';
import { field } from './json.ts';
import { skillRoute, type SkillName } from './programs.ts';
import type { Choices, Mode } from './receipt.ts';
import {
  UPGRADE_CLI_HINT,
  accountScope,
  classifyAuthFailureText,
  cliStore,
  detectSandboxConflicts,
  environmentEnv,
  sandboxEnv,
  supportsManagedMcp,
  verifyCliSandbox,
  verifyManagedMcpRead,
  workspaceAccess,
  workspaceTypeLabel,
  type Access,
  type CliAuthReadResult,
  type CliCapabilities,
  type CliStore,
  type CliWorkspace,
  type ManagedMcpVerifyResult,
  type SandboxConflict,
  type SandboxSession,
} from './sandbox.ts';
import { bundledCli, type StraddleCli } from './straddle-cli.ts';

export const READINESS_HANDOFF_PREFIX = 'Straddle Wizard readiness:';
export const SANDBOX_ORIGIN = 'https://sandbox.straddle.com';
export const PRODUCTION_ORIGIN = 'https://production.straddle.com';
export const API_MCP_ENDPOINT = 'https://mcp.straddle.com/mcp';

export const READINESS_SESSIONS = ['wizard-managed', 'existing-session'] as const;
export type ReadinessSession = (typeof READINESS_SESSIONS)[number];

export const READINESS_ENVIRONMENTS = ['sandbox', 'production'] as const;
export type ReadinessEnvironment = (typeof READINESS_ENVIRONMENTS)[number];

export const READINESS_DESTINATIONS = [SANDBOX_ORIGIN, PRODUCTION_ORIGIN] as const;
export type ReadinessDestination = (typeof READINESS_DESTINATIONS)[number];

export const READINESS_CREDENTIALS = [
  'saved-cli-sandbox',
  'saved-cli-production',
  'env-var',
  'none',
] as const;
export type ReadinessCredentials = (typeof READINESS_CREDENTIALS)[number];

export const READINESS_ACCESS = ['direct', 'embed', 'unknown'] as const;
export type ReadinessAccess = (typeof READINESS_ACCESS)[number];

export const READINESS_CHECK_STATUSES = ['passed', 'failed', 'not-run'] as const;
export type ReadinessCheckStatus = (typeof READINESS_CHECK_STATUSES)[number];

export const READINESS_API_MCP_STATUSES = [
  'managed-stdio-verified',
  'managed-stdio-configured',
  'oauth-default',
  'unavailable',
  'not-run',
] as const;
export type ReadinessApiMcpStatus = (typeof READINESS_API_MCP_STATUSES)[number];

export const READINESS_APP_ENV_STATUSES = [
  'written',
  'already-set',
  'skipped',
  'not-needed',
] as const;
export type ReadinessAppEnvStatus = (typeof READINESS_APP_ENV_STATUSES)[number];

export const ENV_WRITE_DECISIONS = ['written', 'already_set', 'skipped'] as const;
export type EnvWriteDecision = (typeof ENV_WRITE_DECISIONS)[number];

export const SEPARATE_APPROVALS_NOTE = 'Separate approvals still apply before saving or replacing a CLI key, writing a project env file, changing agent settings or plugins, editing project files, or writing to Sandbox.';

const ACCOUNT_SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRET_PREFIX = /^(?:sk|pk|rk)_(?:test|live)_/i;
const CONFIG_MTIME_RE = /^\d{1,24}$/;
const ALLOWED_SNAPSHOT_KEYS = new Set([
  'session',
  'environment',
  'destination',
  'credentials',
  'accountScope',
  'access',
  'cliReachability',
  'cliAuth',
  'apiMcp',
  'appEnv',
  'checkedAt',
  'client',
  'configMtime',
  'appEnvFile',
]);

export interface ReadinessSnapshot {
  readonly session: ReadinessSession;
  readonly environment: ReadinessEnvironment;
  readonly destination: ReadinessDestination;
  readonly credentials: ReadinessCredentials;
  readonly accountScope: string;
  readonly access: ReadinessAccess;
  readonly cliReachability: ReadinessCheckStatus;
  readonly cliAuth: ReadinessCheckStatus;
  readonly apiMcp: ReadinessApiMcpStatus;
  readonly appEnv: ReadinessAppEnvStatus;
  readonly checkedAt?: string;
  readonly client?: ClientName | null;
  readonly configMtime?: string | null;
  readonly appEnvFile?: EnvFile;
}

export interface AccountScopeInput {
  readonly access?: Access | ReadinessAccess;
  readonly workspace?: CliWorkspace;
  readonly actingAccountId?: string | null;
  readonly liveAccountId?: string | null;
}

export interface ReadinessReconcileInput {
  readonly session: ReadinessSession;
  readonly environment: ReadinessEnvironment;
  readonly credentials: ReadinessCredentials;
  readonly accountScope: string;
  readonly access: ReadinessAccess;
  readonly client?: ClientName | null;
  readonly configMtime?: string | null;
  readonly envWriteDecision?: EnvWriteDecision;
  readonly keyReplaced?: boolean;
  readonly unconfirmedLogin?: boolean;
  readonly hasConflict?: boolean;
  readonly managedMcpAvailable?: boolean;
  readonly managedMcpConfigured?: boolean;
}

export interface ReconciledReadiness {
  readonly snapshot: ReadinessSnapshot;
  readonly invalidated: boolean;
  readonly invalidatedReasons: readonly string[];
  readonly invalidateEnvWriteDecision: boolean;
  readonly needsCliReachability: boolean;
  readonly needsCliAuth: boolean;
  readonly needsApiMcp: boolean;
}

export interface UpfrontSetupAction {
  readonly id: 'download-skills' | 'check-cli-sandbox' | 'check-managed-mcp';
  readonly summary: string;
  readonly target: string;
}

export interface UpfrontSetupPlanInput {
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
  readonly skills: readonly SkillName[];
  readonly environment?: ReadinessEnvironment;
  readonly bundlePath?: string;
  readonly resolvedBundle?: Bundle;
  readonly client: ClientName | null;
  readonly mode: Mode | null;
  readonly sandbox?: SandboxSession;
  readonly previousReadiness?: ReadinessSnapshot;
  readonly expectedModel?: Choices['integrationType'];
  readonly expectedAccountId?: string;
  readonly envWriteDecision?: EnvWriteDecision;
  readonly keyReplaced?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly cli?: StraddleCli;
  readonly cachedBundle?: BundleCheck;
  readonly cliStoreResult?: CliStore;
  readonly cliCapabilities?: CliCapabilities;
  readonly managedMcpServer?: ManagedMcpServer | null;
}

export interface UpfrontSetupPlan {
  readonly session: ReadinessSession;
  readonly environment: ReadinessEnvironment;
  readonly destination: ReadinessDestination;
  readonly credentials: ReadinessCredentials;
  readonly access: ReadinessAccess;
  readonly accountScope: string;
  readonly configMtime: string | null;
  readonly conflicts: readonly SandboxConflict[];
  readonly skillsSource: 'resolved' | 'local' | 'cached' | 'download' | 'offline-missing';
  readonly bundle?: Bundle;
  readonly bundleError?: string;
  readonly cli: StraddleCli;
  readonly cliConfigPath?: string;
  readonly workspace?: CliWorkspace;
  readonly managedMcp?: ManagedMcpServer;
  readonly managedMcpUnsupportedReason?: string;
  readonly reconciled: ReconciledReadiness;
  readonly actions: readonly UpfrontSetupAction[];
  readonly needsConsent: boolean;
  readonly planOnlyAvailable: boolean;
  readonly taskNeedsSandboxChecks: boolean;
  readonly offlineSummary: readonly string[];
  readonly actionSummary: readonly string[];
  readonly separateApprovalsNote: string;
}

export interface RunUpfrontSetupChecksOptions {
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
  readonly expectedModel?: Choices['integrationType'];
  readonly expectedAccountId?: string;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly onProgress?: (step: { readonly title: string; readonly completed: readonly string[] }) => void;
  readonly downloadSkills?: () => Promise<BundleCheck | null>;
  readonly verifyCli?: typeof verifyCliSandbox;
  readonly verifyMcp?: typeof verifyManagedMcpRead;
}

export interface UpfrontSetupCheckResult {
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly bundle?: Bundle;
  readonly cliResult?: CliAuthReadResult;
  readonly mcpResult?: ManagedMcpVerifyResult;
  readonly mcpDetail?: string;
  readonly conflict?: SandboxConflict;
  readonly failureReason?: string;
  readonly snapshot: ReadinessSnapshot;
  readonly invalidateEnvWriteDecision: boolean;
  readonly completed: readonly string[];
}

export function destinationForEnvironment(environment: ReadinessEnvironment): ReadinessDestination {
  return environment === 'production' ? PRODUCTION_ORIGIN : SANDBOX_ORIGIN;
}

export function isSafeAccountScope(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_SCOPE_ID.test(value) && !SECRET_PREFIX.test(value);
}

export function normalizeAccess(access?: Access | ReadinessAccess, workspace?: CliWorkspace): ReadinessAccess {
  if (access === 'Direct' || access === 'direct') return 'direct';
  if (access === 'Embed' || access === 'embed') return 'embed';
  if (workspace) return workspace.workspace_type === 'direct' ? 'direct' : 'embed';
  return 'unknown';
}

export function resolveAccountScope(input: AccountScopeInput): string {
  const access = normalizeAccess(input.access, input.workspace);
  if (access === 'direct') {
    return isSafeAccountScope(input.workspace?.account_id) ? input.workspace.account_id : 'unknown';
  }
  if (access === 'embed') {
    if (isSafeAccountScope(input.actingAccountId)) return input.actingAccountId;
    if (isSafeAccountScope(input.workspace?.platform_id)) return input.workspace.platform_id;
    if (isSafeAccountScope(input.workspace?.organization_id)) return input.workspace.organization_id;
    if (isSafeAccountScope(input.liveAccountId)) return input.liveAccountId;
    return 'unknown';
  }
  return 'unknown';
}

export function appEnvFromDecision(decision: EnvWriteDecision | undefined): ReadinessAppEnvStatus {
  if (decision === 'written') return 'written';
  if (decision === 'already_set') return 'already-set';
  if (decision === 'skipped') return 'skipped';
  return 'not-needed';
}

export function readConfigMtime(configPath: string | undefined): string | null {
  if (!configPath) return null;
  const stat = lstatSync(configPath, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? String(stat.mtimeNs) : null;
}

export function validReadinessSnapshot(value: unknown): value is ReadinessSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SNAPSHOT_KEYS.has(key)) return false;
  }
  const session = field(value, 'session');
  if (!(READINESS_SESSIONS as readonly unknown[]).includes(session)) return false;
  const environment = field(value, 'environment');
  if (!(READINESS_ENVIRONMENTS as readonly unknown[]).includes(environment)) return false;
  const destination = field(value, 'destination');
  if (destination !== destinationForEnvironment(environment as ReadinessEnvironment)) return false;
  const credentials = field(value, 'credentials');
  if (!(READINESS_CREDENTIALS as readonly unknown[]).includes(credentials)) return false;
  const accountScope = field(value, 'accountScope');
  if (!isSafeAccountScope(accountScope)) return false;
  const access = field(value, 'access');
  if (!(READINESS_ACCESS as readonly unknown[]).includes(access)) return false;
  const cliReachability = field(value, 'cliReachability');
  if (!(READINESS_CHECK_STATUSES as readonly unknown[]).includes(cliReachability)) return false;
  const cliAuth = field(value, 'cliAuth');
  if (!(READINESS_CHECK_STATUSES as readonly unknown[]).includes(cliAuth)) return false;
  const apiMcp = field(value, 'apiMcp');
  if (!(READINESS_API_MCP_STATUSES as readonly unknown[]).includes(apiMcp)) return false;
  const appEnv = field(value, 'appEnv');
  if (!(READINESS_APP_ENV_STATUSES as readonly unknown[]).includes(appEnv)) return false;
  const appEnvFile = field(value, 'appEnvFile');
  if (appEnvFile !== undefined && appEnvFile !== '.env' && appEnvFile !== '.env.local') return false;

  if (session === 'existing-session' && (apiMcp === 'managed-stdio-verified' || apiMcp === 'managed-stdio-configured')) {
    return false;
  }
  if (credentials === 'none' && (cliAuth === 'passed' || apiMcp === 'managed-stdio-verified')) {
    return false;
  }

  const checkedAt = field(value, 'checkedAt');
  if (checkedAt !== undefined && (typeof checkedAt !== 'string' || checkedAt.length === 0 || checkedAt.length > 64 || /[\r\n]/.test(checkedAt))) {
    return false;
  }
  const client = field(value, 'client');
  if (client !== undefined && client !== null && !(CLIENT_NAMES as readonly unknown[]).includes(client)) {
    return false;
  }
  const configMtime = field(value, 'configMtime');
  if (configMtime !== undefined && configMtime !== null && (typeof configMtime !== 'string' || !CONFIG_MTIME_RE.test(configMtime))) {
    return false;
  }
  return true;
}

export function formatReadinessHandoff(snapshot: ReadinessSnapshot): string {
  const scope = isSafeAccountScope(snapshot.accountScope) ? snapshot.accountScope : 'unknown';
  return [
    `${READINESS_HANDOFF_PREFIX} session=${snapshot.session}`,
    `environment=${snapshot.environment}`,
    `destination=${snapshot.destination}`,
    `credentials=${snapshot.credentials}`,
    `account_scope=${scope}`,
    `access=${snapshot.access}`,
    `cli_reachability=${snapshot.cliReachability}`,
    `cli_auth=${snapshot.cliAuth}`,
    `api_mcp=${snapshot.apiMcp}`,
    `app_env=${snapshot.appEnv}`,
  ].join('; ');
}

function defaultApiMcpStatus(input: Pick<ReadinessReconcileInput, 'session' | 'client' | 'hasConflict' | 'managedMcpAvailable' | 'managedMcpConfigured' | 'credentials'>): ReadinessApiMcpStatus {
  if (input.session === 'existing-session' || input.hasConflict) return 'not-run';
  if (input.managedMcpConfigured) return 'managed-stdio-configured';
  if (input.client === 'pi') return 'unavailable';
  if (input.client && input.managedMcpAvailable === false) {
    return input.client === 'cursor' || input.client === 'antigravity' ? 'oauth-default' : 'not-run';
  }
  if (input.client && !supportsClientManagedMcp(input.client)) return 'oauth-default';
  if (input.credentials === 'env-var') return 'oauth-default';
  return 'not-run';
}

export function reconcileReadiness(
  previous: ReadinessSnapshot | undefined,
  current: ReadinessReconcileInput,
): ReconciledReadiness {
  const destination = destinationForEnvironment(current.environment);
  const accountScope = isSafeAccountScope(current.accountScope) ? current.accountScope : 'unknown';
  const invalidatedReasons: string[] = [];

  if (current.hasConflict) invalidatedReasons.push('conflict');
  if (current.keyReplaced) invalidatedReasons.push('key-replaced');

  const isSavedCli = current.credentials === 'saved-cli-sandbox' || current.credentials === 'saved-cli-production';
  if (previous) {
    if (current.unconfirmedLogin) invalidatedReasons.push('unconfirmed-login');
    if (previous.environment !== current.environment) invalidatedReasons.push('environment-changed');
    if (previous.destination !== destination) invalidatedReasons.push('destination-changed');
    if (previous.credentials !== current.credentials) invalidatedReasons.push('credentials-changed');
    if (previous.access !== current.access) {
      invalidatedReasons.push(previous.access !== 'unknown' && current.access !== 'unknown' ? 'access-changed' : 'access-unknown');
    }
    if (previous.accountScope !== accountScope) {
      invalidatedReasons.push(previous.accountScope !== 'unknown' && accountScope !== 'unknown' ? 'account-scope-changed' : 'account-scope-unknown');
    } else if (accountScope === 'unknown') {
      invalidatedReasons.push('account-scope-unknown');
    }
    if (previous.session !== 'wizard-managed') invalidatedReasons.push('previous-session-not-managed');
    if (current.credentials === 'none') invalidatedReasons.push('no-credentials');
    if (isSavedCli && (!previous.configMtime || !current.configMtime || previous.configMtime !== current.configMtime)) {
      invalidatedReasons.push('config-changed');
    }
  }

  const invalidated = invalidatedReasons.length > 0;
  const invalidateEnvWriteDecision = Boolean(
    current.hasConflict
    || current.keyReplaced
    || (previous && invalidatedReasons.some((r) =>
      r === 'environment-changed'
      || r === 'destination-changed'
      || r === 'credentials-changed'
      || r === 'access-changed'
      || r === 'account-scope-changed'
      || (r === 'account-scope-unknown' && previous.accountScope !== accountScope)
      || r === 'config-changed'
      || r === 'no-credentials',
    )),
  );

  let cliReachability: ReadinessCheckStatus = 'not-run';
  let cliAuth: ReadinessCheckStatus = 'not-run';
  let apiMcp: ReadinessApiMcpStatus = defaultApiMcpStatus(current);
  const appEnv = invalidateEnvWriteDecision ? 'not-needed' : appEnvFromDecision(current.envWriteDecision);
  let checkedAt: string | undefined;

  if (previous && !invalidated && current.session === 'wizard-managed') {
    cliReachability = previous.cliReachability;
    cliAuth = previous.cliAuth;
    checkedAt = previous.checkedAt;
    const sameClient = previous.client === undefined || current.client === undefined || previous.client === current.client;
    if (sameClient) {
      if (previous.apiMcp === 'managed-stdio-verified') {
        apiMcp = current.managedMcpAvailable === false ? defaultApiMcpStatus(current) : 'managed-stdio-verified';
      } else if (previous.apiMcp === 'managed-stdio-configured') {
        apiMcp = current.managedMcpAvailable === false ? defaultApiMcpStatus(current) : 'managed-stdio-configured';
      } else if (previous.apiMcp === 'unavailable') {
        apiMcp = 'unavailable';
      } else if (current.managedMcpConfigured) {
        apiMcp = 'managed-stdio-configured';
      } else {
        apiMcp = previous.apiMcp;
      }
    }
  }

  const snapshot: ReadinessSnapshot = {
    session: current.session,
    environment: current.environment,
    destination,
    credentials: current.credentials,
    accountScope,
    access: current.access,
    cliReachability,
    cliAuth,
    apiMcp,
    appEnv,
    ...(checkedAt ? { checkedAt } : {}),
    ...(current.client !== undefined ? { client: current.client } : {}),
    ...(current.configMtime !== undefined ? { configMtime: current.configMtime } : {}),
    ...(appEnv !== 'not-needed' && previous?.appEnvFile ? { appEnvFile: previous.appEnvFile } : {}),
  };

  const canCheckCli = current.session === 'wizard-managed' && current.credentials === 'saved-cli-sandbox'
    && !current.unconfirmedLogin && accountScope !== 'unknown' && !current.hasConflict;
  return {
    snapshot,
    invalidated,
    invalidatedReasons,
    invalidateEnvWriteDecision,
    needsCliReachability: canCheckCli && snapshot.cliReachability !== 'passed',
    needsCliAuth: canCheckCli && snapshot.cliAuth !== 'passed',
    needsApiMcp: canCheckCli && Boolean(current.managedMcpAvailable) && snapshot.apiMcp !== 'managed-stdio-verified',
  };
}

export function cliSupportsManagedMcp(
  cli: { path: string; version: string },
  env: NodeJS.ProcessEnv,
): boolean {
  if (supportsManagedMcp(cli.version)) return true;
  const help = spawnSync(cli.path, ['mcp', 'stdio', '--help'], {
    env: safeSubprocessEnv(sandboxEnv(env)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 4000,
    maxBuffer: 16_384,
    windowsHide: true,
  });
  if (help.status !== 0) return false;
  const out = `${help.stdout ?? ''}\n${help.stderr ?? ''}`;
  return !/unknown (?:command|flag)/i.test(out) && /\bmcp stdio\b/i.test(out);
}

export function offlineManagedMcpServer(
  repo: string,
  env: NodeJS.ProcessEnv,
  environment: ReadinessEnvironment,
  sandbox?: SandboxSession,
  cli: StraddleCli = bundledCli(),
  store?: CliStore,
  capabilities?: CliCapabilities,
): { server?: ManagedMcpServer; unsupportedReason?: string } {
  if (sandbox?.kind === 'plan' || sandbox?.kind === 'setup') return {};
  if (environment === 'sandbox' && !sandbox && (env.STRADDLE_API_KEY?.trim() || env.STRADDLE_BASE_URL?.trim())) return {};
  if (cli.kind !== 'bundled') return { unsupportedReason: cli.reason };
  const supported = capabilities?.mcpStdio ?? cliSupportsManagedMcp(cli, env);
  if (!supported) return { unsupportedReason: UPGRADE_CLI_HINT };
  store ??= cliStore(repo, env, process.platform, environment);
  if (!store?.configPath || !store.present || !store.environmentsConfigured?.includes(environment)) return {};
  const server = managedMcpServer(cli.path, store.configPath, environment);
  // EOF validates the target slot offline without sending any network request.
  const check = spawnSync(server.command, server.args, {
    env: environmentEnv(env, environment),
    stdio: 'ignore',
    timeout: 4000,
    windowsHide: true,
  });
  return check.status === 0 ? { server } : {};
}

export function readinessSource(
  repo: string,
  env: NodeJS.ProcessEnv,
  environment: ReadinessEnvironment,
  sandbox?: SandboxSession,
  platform = process.platform,
  store?: CliStore,
) {
  const unselected = sandbox?.kind === 'plan' || sandbox?.kind === 'setup';
  if (!unselected) store ??= cliStore(repo, env, platform, environment);
  const shell = Boolean(env.STRADDLE_API_KEY?.trim());
  const saved = !unselected && store?.present && (!shell || sandbox?.kind === 'saved' || sandbox?.kind === 'connected');
  const credentials: ReadinessCredentials = saved
    ? environment === 'production' ? 'saved-cli-production' : 'saved-cli-sandbox'
    : shell && !unselected ? 'env-var' : 'none';
  const workspace = saved && sandbox?.kind !== 'connected' ? store?.workspace : undefined;
  const runtimeContext = saved && sandbox?.kind !== 'connected' ? store?.runtimeContext : undefined;
  const access = sandbox?.kind !== 'saved' && sandbox?.access
    ? normalizeAccess(sandbox.access, workspace)
    : workspace
      ? normalizeAccess(undefined, workspace)
      : runtimeContext?.integrationType
        ? runtimeContext.integrationType === 'account' ? 'direct' : 'embed'
        : 'unknown';
  const actingAccountId = access === 'embed' && isSafeAccountScope(runtimeContext?.actingAccount)
    ? runtimeContext.actingAccount
    : undefined;
  const accountScope = resolveAccountScope({ access, workspace, actingAccountId });
  const configMtime = saved ? readConfigMtime(store?.configPath) : null;
  const unconfirmedLogin = Boolean(saved && !store?.environmentsConfigured?.includes(environment));
  return { store, credentials, workspace, runtimeContext, actingAccountId, access, accountScope, configMtime, unconfirmedLogin };
}

export function skillsDownloadTarget(env: NodeJS.ProcessEnv): string {
  const mirror = env.STRADDLE_WIZARD_RELEASES;
  if (!mirror) return 'GitHub releases (straddle-build/skills)';
  return URL.canParse(mirror) ? `release mirror: ${new URL(mirror).origin}` : 'configured release mirror';
}

export function upfrontSetupPlan(input: UpfrontSetupPlanInput): UpfrontSetupPlan {
  const environment = input.environment ?? 'sandbox';
  const destination = destinationForEnvironment(environment);
  const platform = input.platform ?? process.platform;
  const session: ReadinessSession = input.mode === 'manual' || input.client === null ? 'existing-session' : 'wizard-managed';
  const planOnlyAvailable = input.skills.includes('straddle-plan');
  const taskNeedsSandboxChecks = environment === 'sandbox'
    && input.sandbox?.kind !== 'plan'
    && input.skills.some((skill) => skill === 'straddle-setup' || skillRoute(skill).sendsStraddleRequests);

  let skillsSource: UpfrontSetupPlan['skillsSource'];
  let bundle: Bundle | undefined;
  let bundleError: string | undefined;
  if (input.resolvedBundle) {
    skillsSource = 'resolved';
    bundle = input.resolvedBundle;
  } else if (input.bundlePath) {
    const local = input.cachedBundle ?? loadLocalBundle(input.bundlePath);
    skillsSource = 'local';
    if (local.ok) bundle = local.bundle;
    else bundleError = local.reason;
  } else {
    const cached = input.cachedBundle ?? loadCachedRelease(input.env);
    if (cached.ok) {
      skillsSource = 'cached';
      bundle = cached.bundle;
    } else if (isOffline(input.env)) {
      skillsSource = 'offline-missing';
      bundleError = `Wizard is offline (STRADDLE_WIZARD_OFFLINE is set). ${cached.reason}`;
    } else {
      skillsSource = 'download';
    }
  }

  const cli = input.cli ?? bundledCli();
  const hasShellKey = Boolean(input.env.STRADDLE_API_KEY?.trim());
  const sourceEnv = session === 'wizard-managed' && environment === 'production' ? environmentEnv(input.env, environment) : input.env;
  const { store, credentials, workspace, runtimeContext, access, accountScope, configMtime, unconfirmedLogin } = readinessSource(
    input.repo, sourceEnv, environment, input.sandbox, platform, input.cliStoreResult,
  );

  const conflicts = taskNeedsSandboxChecks
    ? detectSandboxConflicts(input.env, {
      environment,
      savedLogin: Boolean(store?.present),
      allowLocalBaseUrl: hasShellKey && credentials === 'env-var',
      rejectAmbiguousShellKey: input.sandbox?.kind === 'saved' || input.sandbox?.kind === 'connected',
      expectedModel: input.expectedModel,
      access: input.sandbox?.access ?? (workspace ? workspaceAccess(workspace) : access === 'direct' ? 'Direct' : access === 'embed' ? 'Embed' : undefined),
      workspace,
      runtimeContext,
      expectedAccountId: input.expectedAccountId,
    })
    : [];
  if (taskNeedsSandboxChecks && input.sandbox?.kind === 'saved' && input.sandbox.workspace
    && resolveAccountScope({ workspace: input.sandbox.workspace }) !== resolveAccountScope({ workspace })) {
    conflicts.push({ kind: 'account-conflict', detail: 'The saved Sandbox workspace changed. Choose the connection again.', retryable: true });
  }

  let managedMcp: ManagedMcpServer | undefined;
  let managedMcpUnsupportedReason: string | undefined;
  const clientSupportsManaged = input.client !== null && supportsClientManagedMcp(input.client);
  const savedSlotSelected = credentials === 'saved-cli-sandbox' || credentials === 'saved-cli-production';
  if (session === 'wizard-managed' && clientSupportsManaged && savedSlotSelected && !unconfirmedLogin && conflicts.length === 0) {
    if (input.managedMcpServer !== undefined) {
      managedMcp = input.managedMcpServer ?? undefined;
    } else {
      const resolved = offlineManagedMcpServer(input.repo, input.env, environment, input.sandbox, cli, store, input.cliCapabilities);
      managedMcp = resolved.server;
      managedMcpUnsupportedReason = resolved.unsupportedReason;
    }
  }

  const reconciled = reconcileReadiness(input.previousReadiness, {
    session,
    environment,
    credentials,
    accountScope,
    access,
    client: input.client,
    configMtime,
    envWriteDecision: input.envWriteDecision,
    keyReplaced: input.keyReplaced,
    unconfirmedLogin,
    hasConflict: conflicts.length > 0,
    managedMcpAvailable: Boolean(managedMcp),
    managedMcpConfigured: Boolean(managedMcp),
  });

  const actions: UpfrontSetupAction[] = [];
  if (conflicts.length === 0) {
    if (skillsSource === 'download') {
      actions.push({
        id: 'download-skills',
        summary: 'Download and verify the newest compatible Straddle skills release (SHA256SUMS)',
        target: skillsDownloadTarget(input.env),
      });
    }
    if (!bundleError && !isOffline(input.env) && taskNeedsSandboxChecks && accountScope !== 'unknown' && credentials === 'saved-cli-sandbox') {
      if (reconciled.needsCliReachability || reconciled.needsCliAuth) {
        actions.push({
          id: 'check-cli-sandbox',
          summary: 'Run read-only Straddle CLI Sandbox checks (reachability, live account or customer list, and account lookup if needed)',
          target: SANDBOX_ORIGIN,
        });
      }
      if (managedMcp && reconciled.needsApiMcp) {
        actions.push({
          id: 'check-managed-mcp',
          summary: 'Check managed API MCP with straddle mcp stdio (read account context and look up the account if needed)',
          target: API_MCP_ENDPOINT,
        });
      }
    }
  }

  const offlineSummary: string[] = [];
  if (bundle) {
    offlineSummary.push(
      skillsSource === 'cached'
        ? `Straddle skills: reusing verified cached ${bundleLabel(bundle)}`
        : `Straddle skills: ${bundleLabel(bundle)}`,
    );
  }
  offlineSummary.push(cli.kind === 'bundled' ? `Straddle CLI: straddle ${cli.version} (bundled)` : 'Straddle CLI: not bundled');
  if (credentials === 'saved-cli-sandbox') {
    const account = workspace && accountScope !== resolveAccountScope({ workspace }) ? ` · account ${accountScope}` : '';
    offlineSummary.push(
      workspace
        ? `Sandbox login: saved Straddle CLI login (${workspace.business_name} · ${workspaceTypeLabel(workspace.workspace_type)}${account})`
        : accountScope !== 'unknown'
          ? `Sandbox login: saved Straddle CLI login (account ${accountScope} · Embed)`
          : 'Sandbox login: saved Straddle CLI login (account scope not set locally; sign in with `straddle auth login` or run `straddle setup --type saas` or `straddle setup --type marketplace`, then `straddle use-account <id>` for upfront checks, or verify in Setup)',
    );
    if (unconfirmedLogin) offlineSummary.push('The CLI cannot confirm a saved Sandbox key. Verify the connection in Setup.');
  } else if (credentials === 'env-var') {
    offlineSummary.push('Sandbox login: STRADDLE_API_KEY in shell');
  } else if (input.sandbox?.kind === 'plan') {
    offlineSummary.push('Sandbox login: Plan only (no API requests)');
  }
  if (reconciled.snapshot.cliAuth === 'passed') {
    offlineSummary.push('Sandbox CLI check: verified for current scope (reused)');
  }
  if (reconciled.snapshot.apiMcp === 'managed-stdio-verified') {
    offlineSummary.push('Managed API MCP: verified for current scope (reused)');
  }

  const actionSummary = actions.map((action) => `${action.summary} (${action.target})`);

  return {
    session,
    environment,
    destination,
    credentials,
    access,
    accountScope,
    configMtime,
    conflicts,
    skillsSource,
    ...(bundle ? { bundle } : {}),
    ...(bundleError ? { bundleError } : {}),
    cli,
    ...(store?.configPath ? { cliConfigPath: store.configPath } : {}),
    ...(workspace ? { workspace } : {}),
    ...(managedMcp ? { managedMcp } : {}),
    ...(managedMcpUnsupportedReason ? { managedMcpUnsupportedReason } : {}),
    reconciled,
    actions,
    needsConsent: actions.length > 0 && conflicts.length === 0,
    planOnlyAvailable,
    taskNeedsSandboxChecks,
    offlineSummary,
    actionSummary,
    separateApprovalsNote: SEPARATE_APPROVALS_NOTE,
  };
}

export async function runUpfrontSetupChecks(
  plan: UpfrontSetupPlan,
  opts: RunUpfrontSetupChecksOptions,
): Promise<UpfrontSetupCheckResult> {
  const completed: string[] = [];
  let snapshot: ReadinessSnapshot = { ...plan.reconciled.snapshot };
  let invalidateEnvWriteDecision = plan.reconciled.invalidateEnvWriteDecision;

  if (plan.conflicts.length > 0) {
    const primary = plan.conflicts[0]!;
    return {
      ok: false,
      conflict: primary,
      failureReason: primary.detail,
      snapshot: {
        ...snapshot,
        cliReachability: 'not-run',
        cliAuth: 'not-run',
        apiMcp: 'not-run',
        appEnv: 'not-needed',
      },
      invalidateEnvWriteDecision: true,
      completed,
    };
  }

  let bundle = plan.bundle;
  const actionIds = new Set(plan.actions.map((action) => action.id));

  if (actionIds.has('download-skills')) {
    if (!opts.downloadSkills) {
      return {
        ok: false,
        failureReason: 'Straddle skills download handler is not configured.',
        snapshot,
        invalidateEnvWriteDecision,
        completed,
      };
    }
    opts.onProgress?.({ title: 'Downloading and verifying Straddle skills…', completed: [...completed] });
    const downloaded = await opts.downloadSkills();
    if (!downloaded || opts.signal?.aborted) {
      return { ok: false, cancelled: true, snapshot, invalidateEnvWriteDecision, completed };
    }
    if (!downloaded.ok) {
      return { ok: false, failureReason: downloaded.reason, snapshot, invalidateEnvWriteDecision, completed };
    }
    bundle = downloaded.bundle;
    completed.push('Bundle verified');
  } else if (bundle) {
    completed.push('Bundle verified');
  }

  const changedLogin = (): UpfrontSetupCheckResult | undefined => {
    if (plan.configMtime && readConfigMtime(plan.cliConfigPath) === plan.configMtime) return;
    const detail = 'The saved Sandbox login changed or is unavailable. Confirm the connection again.';
    return {
      ok: false, bundle, completed, failureReason: detail, invalidateEnvWriteDecision: true,
      conflict: { kind: 'account-conflict', detail, retryable: true },
      snapshot: { ...snapshot, cliReachability: 'not-run', cliAuth: 'not-run', apiMcp: 'not-run', appEnv: 'not-needed' },
    };
  };
  let cliResult: CliAuthReadResult | undefined;
  const expectedScope = opts.expectedAccountId ?? (plan.accountScope !== 'unknown' ? plan.accountScope : undefined);
  if (actionIds.has('check-cli-sandbox')) {
    const changed = changedLogin();
    if (changed) return changed;
    if (opts.signal?.aborted) {
      return { ok: false, cancelled: true, ...(bundle ? { bundle } : {}), snapshot, invalidateEnvWriteDecision, completed };
    }
    opts.onProgress?.({ title: 'Checking Straddle CLI Sandbox access…', completed: [...completed] });
    const verifyCli = opts.verifyCli ?? verifyCliSandbox;
    cliResult = await verifyCli(opts.repo, opts.env, {
      environment: 'sandbox',
      cliPath: plan.cli.kind === 'bundled' ? plan.cli.path : undefined,
      configPath: plan.cliConfigPath,
      workspace: plan.workspace,
      savedLogin: plan.credentials === 'saved-cli-sandbox',
      expectedModel: opts.expectedModel,
      expectedAccountId: expectedScope,
      platform: opts.platform,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) {
      return { ok: false, cancelled: true, ...(bundle ? { bundle } : {}), cliResult, snapshot, invalidateEnvWriteDecision, completed };
    }
    const resolvedWorkspace = cliResult.workspace ?? plan.workspace;
    const nextAccess = cliResult.access ? normalizeAccess(cliResult.access, resolvedWorkspace) : snapshot.access;
    const nextScope = resolveAccountScope({
      access: nextAccess,
      workspace: resolvedWorkspace,
      actingAccountId: expectedScope && nextAccess === 'embed' && cliResult.accountId === expectedScope ? expectedScope : undefined,
      liveAccountId: cliResult.accountId,
    });
    const scopeChanged = cliResult.authenticated === 'passed' && nextScope !== (expectedScope ?? plan.accountScope);
    const conflict = cliResult.conflict ?? (scopeChanged
      ? { kind: 'account-conflict' as const, detail: 'The verified Sandbox scope differs from the selected workspace.', retryable: true }
      : undefined);
    snapshot = {
      ...snapshot,
      access: nextAccess,
      accountScope: scopeChanged || nextScope === 'unknown' ? snapshot.accountScope : nextScope,
      cliReachability: cliResult.reachability,
      cliAuth: scopeChanged ? 'failed' : cliResult.authenticated,
      checkedAt: new Date().toISOString(),
    };
    if (conflict) {
      snapshot = {
        ...snapshot,
        apiMcp: 'not-run',
        appEnv: 'not-needed',
      };
      return {
        ok: false,
        ...(bundle ? { bundle } : {}),
        cliResult,
        conflict,
        failureReason: cliResult.detail ?? conflict.detail,
        snapshot,
        invalidateEnvWriteDecision: true,
        completed,
      };
    }
    if (cliResult.authenticated !== 'passed') {
      snapshot = {
        ...snapshot,
        apiMcp: plan.managedMcp ? 'not-run' : snapshot.apiMcp,
      };
      return {
        ok: false,
        ...(bundle ? { bundle } : {}),
        cliResult,
        failureReason: cliResult.detail ?? 'Authenticated Straddle CLI Sandbox check failed.',
        snapshot,
        invalidateEnvWriteDecision,
        completed,
      };
    }
    completed.push('Sandbox CLI verified');
  }

  let mcpResult: ManagedMcpVerifyResult | undefined;
  if (actionIds.has('check-managed-mcp') && plan.managedMcp) {
    const changed = changedLogin();
    if (changed) return changed;
    if (opts.signal?.aborted) {
      return { ok: false, cancelled: true, ...(bundle ? { bundle } : {}), ...(cliResult ? { cliResult } : {}), snapshot, invalidateEnvWriteDecision, completed };
    }
    opts.onProgress?.({ title: 'Checking managed API MCP…', completed: [...completed] });
    const verifyMcp = opts.verifyMcp ?? verifyManagedMcpRead;
    const expectedAccountId = snapshot.access === 'embed' && expectedScope && expectedScope !== plan.workspace?.account_id
      && accountScope(expectedScope, 'Embed', plan.workspace) === 'live-account' ? expectedScope : undefined;
    mcpResult = await verifyMcp(plan.managedMcp.command, plan.managedMcp.args, opts.env, {
      environment: plan.environment,
      ...(expectedAccountId ? { expectedAccountId } : {}),
      cwd: opts.repo,
      platform: opts.platform,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) {
      return { ok: false, cancelled: true, ...(bundle ? { bundle } : {}), ...(cliResult ? { cliResult } : {}), mcpResult, snapshot, invalidateEnvWriteDecision, completed };
    }
    const mcpConflict = mcpResult.conflict ?? (mcpResult.detail ? classifyAuthFailureText(mcpResult.detail) : undefined);
    if (mcpConflict) {
      snapshot = {
        ...snapshot,
        cliReachability: 'not-run',
        cliAuth: 'not-run',
        apiMcp: 'unavailable',
        appEnv: 'not-needed',
        checkedAt: new Date().toISOString(),
      };
      return {
        ok: false,
        ...(bundle ? { bundle } : {}),
        ...(cliResult ? { cliResult } : {}),
        mcpResult,
        conflict: mcpConflict,
        failureReason: mcpResult.detail ?? mcpConflict.detail,
        snapshot,
        invalidateEnvWriteDecision: true,
        completed,
      };
    }
    if (mcpResult.status === 'passed' && mcpResult.authenticated === 'passed' && mcpResult.cleanExit) {
      snapshot = {
        ...snapshot,
        apiMcp: 'managed-stdio-verified',
        checkedAt: new Date().toISOString(),
      };
      completed.push('Managed API MCP verified');
    } else {
      const mcpDetail = mcpResult.detail ?? 'Managed API MCP verification failed.';
      snapshot = {
        ...snapshot,
        apiMcp: 'unavailable',
        checkedAt: new Date().toISOString(),
      };
      if (snapshot.cliAuth === 'passed') {
        completed.push('Managed API MCP unavailable (continuing with verified CLI)');
        return {
          ok: true,
          ...(bundle ? { bundle } : {}),
          ...(cliResult ? { cliResult } : {}),
          mcpResult,
          mcpDetail,
          snapshot,
          invalidateEnvWriteDecision,
          completed,
        };
      }
      return {
        ok: false,
        ...(bundle ? { bundle } : {}),
        ...(cliResult ? { cliResult } : {}),
        mcpResult,
        failureReason: mcpDetail,
        snapshot,
        invalidateEnvWriteDecision,
        completed,
      };
    }
  }

  return {
    ok: true,
    ...(bundle ? { bundle } : {}),
    ...(cliResult ? { cliResult } : {}),
    ...(mcpResult ? { mcpResult } : {}),
    snapshot,
    invalidateEnvWriteDecision,
    completed,
  };
}
