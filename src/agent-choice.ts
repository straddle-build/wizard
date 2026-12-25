import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, parse, posix, win32 } from 'node:path';
import {
  CLIENT_LABEL, CLIENT_NAMES, HEADLESS_ASK_CLIENTS, REVIEW_CLIENTS, isClientName, isReviewClientName, probeBasicAgent,
  type ClientName,
} from './clients.ts';
import { safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson } from './json.ts';

// Home-level readiness: installed and signed in. No plugin, project, Straddle credential, or network check.
export interface AgentReadiness {
  name: ClientName;
  label: string;
  ready: boolean;
  reason: string | null;
}

// What the agent will be used for. 'handoff' covers Plan, Integrate, Test and every other journey program.
export type AgentTask = 'ask' | 'review' | 'handoff';

export type AgentSource = 'flag' | 'launcher' | 'saved' | 'only-ready' | 'picked';

export interface Blocked {
  name: ClientName;
  reason: string;
}

export type AgentResolution =
  | { kind: 'pending' }
  | { kind: 'active'; name: ClientName; source: AgentSource }
  | { kind: 'choose'; options: ClientName[]; blocked: Blocked | null }
  | { kind: 'none'; blocked: Blocked | null };

const MAX_PREFERENCE_BYTES = 64 * 1024;
const PREFERENCE_VERSION = 1;

export function supportsTask(name: ClientName, task: AgentTask): boolean {
  if (task === 'ask') return HEADLESS_ASK_CLIENTS.some(client => client === name);
  if (task === 'review') return isReviewClientName(name);
  return true;
}

function listLabels(names: readonly ClientName[]): string {
  const labels = names.map(name => CLIENT_LABEL[name]);
  if (labels.length <= 1) return labels[0] ?? 'no supported agent';
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)}`;
}

function unsupportedTaskReason(name: ClientName, task: AgentTask): string {
  if (task === 'ask') return `${CLIENT_LABEL[name]} can't run Ask in Wizard (requires ${listLabels(HEADLESS_ASK_CLIENTS)}).`;
  if (task === 'review') return `${CLIENT_LABEL[name]} can't run read-only payment review (requires ${listLabels(REVIEW_CLIENTS)}).`;
  return `${CLIENT_LABEL[name]} can't run this task.`;
}

export function resolveAgent(input: {
  task: AgentTask;
  flag?: ClientName;
  launcher: ClientName | null;
  saved: ClientName | null;
  readiness: readonly AgentReadiness[] | null;
}): AgentResolution {
  if (input.flag) return { kind: 'active', name: input.flag, source: 'flag' };
  if (input.launcher && supportsTask(input.launcher, input.task)) {
    return { kind: 'active', name: input.launcher, source: 'launcher' };
  }
  if (input.readiness === null) return { kind: 'pending' };

  const readyOptions: ClientName[] = [];
  for (const entry of input.readiness) {
    if (entry.ready && supportsTask(entry.name, input.task) && !readyOptions.includes(entry.name)) {
      readyOptions.push(entry.name);
    }
  }

  if (input.saved) {
    let blockedReason: string | null = null;
    if (!supportsTask(input.saved, input.task)) {
      blockedReason = unsupportedTaskReason(input.saved, input.task);
    } else {
      const entry = input.readiness.find(candidate => candidate.name === input.saved);
      if (entry?.ready) return { kind: 'active', name: input.saved, source: 'saved' };
      blockedReason = entry?.reason ?? `${CLIENT_LABEL[input.saved]} isn't installed or isn't on your PATH.`;
    }
    const blocked: Blocked = { name: input.saved, reason: blockedReason };
    return readyOptions.length > 0
      ? { kind: 'choose', options: readyOptions, blocked }
      : { kind: 'none', blocked };
  }

  if (readyOptions.length === 1) return { kind: 'active', name: readyOptions[0]!, source: 'only-ready' };
  if (readyOptions.length > 1) return { kind: 'choose', options: readyOptions, blocked: null };
  return { kind: 'none', blocked: null };
}

function hasValue(value: string | undefined): boolean {
  return Boolean(value && value.trim().length > 0);
}

function flagSet(value: string | undefined): boolean {
  const trimmed = value?.trim().toLowerCase();
  return Boolean(trimmed && trimmed !== '0' && trimmed !== 'false');
}

export function launchingAgent(env: NodeJS.ProcessEnv): ClientName | null {
  const detected: ClientName[] = [];
  const omp = hasValue(env.OMP_BASH_SESSION) || hasValue(env.PI_TERMINAL_OWNER_PID) || flagSet(env.OMPCODE);
  // OMP sets CLAUDECODE=1 and PI_SESSION_ID alongside its own variables; only explicit Claude markers conflict with OMP.
  const claude = hasValue(env.CLAUDE_CODE_SESSION_ID)
    || hasValue(env.CLAUDE_PID)
    || hasValue(env.CLAUDE_CODE_ENTRYPOINT)
    || (!omp && flagSet(env.CLAUDECODE));
  const codex = hasValue(env.CODEX_THREAD_ID) || hasValue(env.CODEX_SESSION_ID) || hasValue(env.CODEX_SANDBOX);
  const cursor = flagSet(env.CURSOR_AGENT);
  const opencode = flagSet(env.OPENCODE) || hasValue(env.OPENCODE_PID);
  const pi = !omp && hasValue(env.PI_SESSION_ID);
  const antigravity = hasValue(env.ANTIGRAVITY_CONVERSATION_ID)
    || hasValue(env.ANTIGRAVITY_SESSION_ID)
    || flagSet(env.ANTIGRAVITY_AGENT);

  if (claude) detected.push('claude');
  if (codex) detected.push('codex');
  if (cursor) detected.push('cursor');
  if (opencode) detected.push('opencode');
  if (pi) detected.push('pi');
  if (omp) detected.push('omp');
  if (antigravity) detected.push('antigravity');

  return detected.length === 1 ? detected[0]! : null;
}

export const nestedAgentHint = (launcher: ClientName): string =>
  `You're already in ${CLIENT_LABEL[launcher]}. Copy the handoff there instead of nesting a session`;

export async function detectAgentReadiness(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<AgentReadiness[]> {
  if (signal?.aborted) {
    return CLIENT_NAMES.map(name => ({
      name,
      label: CLIENT_LABEL[name],
      ready: false,
      reason: 'Detection cancelled',
    }));
  }
  // TMPDIR and the shell's working directory can both point inside the project.
  const neutralDir = parse(process.execPath).root;
  const safe = safeSubprocessEnv(env, { cwd: neutralDir, platform });
  for (const key of Object.keys(safe)) {
    if (/^STRADDLE_|^(?:PWD|INIT_CWD|OLDPWD)$/i.test(key)) delete safe[key];
  }
  return Promise.all(CLIENT_NAMES.map(async (name): Promise<AgentReadiness> => {
    const result = await probeBasicAgent(name, safe, neutralDir, platform, signal);
    return {
      name: result.name,
      label: result.label,
      ready: result.reason === null,
      reason: result.reason,
    };
  }));
}

function joinForPlatform(platform: NodeJS.Platform, base: string, ...segments: string[]): string {
  const paths = platform === 'win32' && !base.startsWith('/') ? win32 : posix;
  return paths.join(base, ...segments);
}

function isAbsoluteForPlatform(platform: NodeJS.Platform, value: string): boolean {
  return platform === 'win32' && !value.startsWith('/') ? win32.isAbsolute(value) : posix.isAbsolute(value);
}

export function agentPreferencePath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const configured = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const home = isAbsoluteForPlatform(platform, configured) ? configured : userInfo().homedir;
  if (platform === 'win32') {
    const appData = env.APPDATA && isAbsoluteForPlatform(platform, env.APPDATA)
      ? env.APPDATA
      : joinForPlatform(platform, home, 'AppData', 'Roaming');
    return joinForPlatform(platform, appData, 'straddle-wizard', 'preferences.json');
  }
  const configRoot = env.XDG_CONFIG_HOME && isAbsoluteForPlatform(platform, env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : joinForPlatform(platform, home, '.config');
  return joinForPlatform(platform, configRoot, 'straddle-wizard', 'preferences.json');
}

export function loadAgentPreference(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ClientName | null {
  const path = agentPreferencePath(env, platform);
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_PREFERENCE_BYTES) return null;
    const parsed = parseJson(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (field(parsed, 'version') !== PREFERENCE_VERSION) return null;
    const client = field(parsed, 'client');
    return typeof client === 'string' && isClientName(client) ? client : null;
  } catch {
    return null;
  }
}

function renameWithRetry(source: string, destination: string, platform: NodeJS.Platform): void {
  const attempts = platform === 'win32' ? 6 : 1;
  for (let i = 0; ; i++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const code = field(error, 'code');
      if (i + 1 >= attempts || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (i + 1));
    }
  }
}

function preferenceWriteError(path: string, error: unknown): Error {
  const code = field(error, 'code');
  const detail = code === 'EACCES' || code === 'EPERM' ? 'permission denied'
    : code === 'EROFS' ? 'read-only filesystem'
      : code === 'ENOSPC' ? 'no space left on device'
        : code === 'ENOTDIR' || code === 'EISDIR' ? 'path is not a writable directory'
          : error instanceof Error ? error.message : String(error);
  return new Error(`Could not save your agent preference to ${path} (${detail}). Continuing with this session only.`, { cause: error });
}

export function saveAgentPreference(
  env: NodeJS.ProcessEnv,
  name: ClientName,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!isClientName(name)) throw new Error(`Unknown client: ${String(name)}`);
  const path = agentPreferencePath(env, platform);
  const dir = dirname(path);
  const tmp = join(dir, `.preferences.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const payload = `${JSON.stringify({ version: PREFERENCE_VERSION, client: name }, null, 2)}\n`;
  let tmpCreated = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    tmpCreated = true;
    try {
      writeFileSync(fd, payload, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(tmp, path, platform);
    tmpCreated = false;
  } catch (error) {
    throw preferenceWriteError(path, error);
  } finally {
    if (tmpCreated) rmSync(tmp, { force: true });
  }
}
