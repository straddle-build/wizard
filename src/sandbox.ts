import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DASHBOARD_API_KEYS_URL, dashboardSelectionNote } from './dashboard.ts';
import { field, parseJson } from './json.ts';
import type { Choices } from './receipt.ts';
import { bundledCli } from './straddle-cli.ts';

const ORIGIN = 'https://sandbox.straddle.com';
export type Access = 'Direct' | 'Embed';
export type SandboxSession =
  | { kind: 'plan'; access?: never }
  | { kind: 'saved'; access?: never }
  | { kind: 'setup'; access?: Access }
  | { kind: 'connected'; access: Access };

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
export function cliStore(repo: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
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
  const options = { env: sandboxEnv(env), timeout: 4000, windowsHide: true };
  try {
    if (!safe()) return { reason: unsafe };
    const cli = bundledCli();
    if (cli.kind !== 'bundled') return { reason: 'Install Wizard with optional packages to save a key for the CLI.' };
    const check = spawnSync(cli.path, ['auth', 'status', '--json', '--config', config], {
      ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_384,
    });
    const present = field(parseJson(check.stdout ?? ''), 'authenticated');
    // An empty CLI store reports authenticated: false with exit code 4.
    if (typeof present !== 'boolean' || (check.status !== 0 && !(check.status === 4 && !present))) {
      return { reason: 'Check your CLI configuration with straddle auth status and try again.' };
    }
    return {
      present,
      save(key: string) {
        try {
          return validSandboxKey(key) && safe() && spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], {
            ...options, input: key, stdio: ['pipe', 'ignore', 'ignore'],
          }).status === 0;
        } catch { return false; }
      },
    };
  } catch { return { reason: unsafe }; }
}
