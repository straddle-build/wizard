import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import type { Choices } from './receipt.ts';
import { bundledCli } from './straddle-cli.ts';

const ORIGIN = 'https://sandbox.straddle.com';
const PRODUCTION_ORIGIN = 'https://production.straddle.com';
export const UPGRADE_CLI_HINT = 'Upgrade @straddlecom/wizard so the bundled @straddlecom/cli is 1.4.0 or later.';

export function supportsManagedMcp(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/.exec(version);
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 4));
}
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_NAME = /^[A-Z0-9_]{1,64}$/;

export type Access = 'Direct' | 'Embed';
export type WorkspaceType = 'direct' | 'saas' | 'marketplace';

export interface CliWorkspace {
  business_name: string;
  workspace_type: WorkspaceType;
  organization_id: string | null;
  account_id: string | null;
  platform_id: string | null;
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
  return raw && WORKSPACE_ID.test(raw) ? raw : null;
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

export function planModel(value?: string): Choices['integrationType'] | undefined {
  if (!value) return undefined;
  switch (value.replaceAll('`', '').trim().toLowerCase()) {
    case 'account': case 'direct': return 'direct';
    case 'saas': return 'SaaS';
    case 'marketplace': return 'marketplace';
    default: return undefined;
  }
}

export function validSandboxKey(key: string) {
  return key.length <= 4096 && !/^sk_live_/i.test(key) && /^[\x21-\x7e]+$/.test(key);
}

// Match the CLI's capability probe, not its cross-environment retry on a 401.
// A denied accounts read alone says nothing about the validity of the key.
export async function verifySandbox(key: string, cancel: AbortSignal): Promise<{ access: Access } | { reason: string }> {
  if (!validSandboxKey(key)) {
    return { reason: 'Use one Sandbox key from the dashboard. Wizard sent no request.' };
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
    if (status === 401) return { reason: 'Sandbox rejected this key. Check the key and environment in the dashboard.' };
    return { reason: 'Sandbox couldn’t confirm account access. Try again or change the key.' };
  } catch {
    return { reason: signal.aborted ? 'The Sandbox check timed out.' : 'Wizard couldn’t read the Sandbox response. Check your connection and try again.' };
  }
}

// Use the CLI's normal per-user store, never a project path or a redirected config.
// Only the bundled CLI sees the file contents. Its output never reaches the terminal.
// The CLI resolves the store with Go's os.UserHomeDir: USERPROFILE on Windows, HOME elsewhere.
export function cliStore(
  repo: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  environment: 'sandbox' | 'production' = 'sandbox',
): CliStore {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
  const config = join(home, '.config', 'straddle', 'config.toml');
  const unsafe = 'Use the default CLI config outside your project, without symlinks or a STRADDLE_CONFIG override.';
  if (env.STRADDLE_CONFIG || !isAbsolute(home)) return { reason: unsafe };
  const safe = () => {
    const path = relative(realpathSync(repo), join(realpathSync(home), '.config', 'straddle', 'config.toml'));
    if (!isAbsolute(path) && !path.startsWith(`..${sep}`)) return false;
    for (const entry of [join(home, '.config'), join(home, '.config', 'straddle'), config]) {
      const stat = lstatSync(entry, { throwIfNoEntry: false });
      if (stat && !(entry === config ? stat.isFile() : stat.isDirectory())) return false;
    }
    return true;
  };
  const childEnv = environmentEnv(env, environment);
  const options = { env: childEnv, timeout: 4000, windowsHide: true };
  try {
    if (!safe()) return { reason: unsafe };
    const cli = bundledCli();
    if (cli.kind !== 'bundled') return { reason: 'Install Wizard with optional packages to save a key for the CLI.' };
    const readStatus = () => {
      const check = spawnSync(cli.path, ['auth', 'status', '--json', '--config', config], {
        ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_384,
      });
      const parsed = parseJson(check.stdout ?? '');
      const present = field(parsed, 'authenticated');
      // An empty CLI store reports authenticated: false with exit code 4.
      if (typeof present !== 'boolean' || (check.status !== 0 && !(check.status === 4 && !present))) return null;
      if (environment === 'production' && field(parsed, 'environment') !== environment) return null;
      return {
        present,
        workspace: parseCliWorkspace(field(parsed, 'workspace')),
        environmentsConfigured: parseEnvironmentsConfigured(field(parsed, 'environments_configured')),
      };
    };
    const status = readStatus();
    if (!status) {
      return { reason: 'Check your CLI configuration with straddle auth status and try again.' };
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
        try {
          if (!safe()) return { kind: 'failed', reason: unsafe };
          const absFile = isAbsolute(targetFile) ? targetFile : resolve(repo, targetFile);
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
            const written = field(parsed, 'written') === true;
            const reason = text(field(parsed, 'reason'));
            const path = text(field(parsed, 'path')) ?? absFile;
            const rawKeys = field(parsed, 'keys');
            const keys = Array.isArray(rawKeys)
              ? rawKeys.filter((k): k is string => typeof k === 'string' && ENV_KEY_NAME.test(k))
              : ['STRADDLE_ENVIRONMENT', 'STRADDLE_API_KEY'];
            if (!written && reason === 'already_set') return { kind: 'already_set', path, keys };
            if (written) return { kind: 'written', path, keys };
            return { kind: 'failed', reason: 'Unexpected response from `straddle auth write-env`.' };
          }
          const detail = redact(`${run.stderr ?? ''}\n${run.stdout ?? ''}`).trim();
          if (/unknown (?:command|flag)/i.test(detail)) return { kind: 'unsupported', reason: UPGRADE_CLI_HINT };
          const firstLine = detail.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
          return { kind: 'failed', reason: firstLine || 'Could not write Sandbox credentials to the env file.' };
        } catch {
          return { kind: 'failed', reason: 'Could not run `straddle auth write-env`.' };
        }
      },
    } : {};
    return {
      present: status.present,
      configPath: config,
      workspace: status.workspace,
      environmentsConfigured: status.environmentsConfigured,
      ...sandboxActions,
    };
  } catch { return { reason: unsafe }; }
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
  const store = cliStore(repo, env, platform, 'sandbox');
  if (!store.writeEnv) {
    return { kind: 'failed', reason: store.reason ?? 'Straddle CLI credentials store is unavailable.' };
  }
  return store.writeEnv(targetFile);
}
