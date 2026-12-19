import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import stripAnsi from 'strip-ansi';
import { RUNTIME_CONTENT_DIRS, matchesBundle, type Bundle } from './bundle.ts';
import { wizardCmd, wizardCommandPrefix } from './command.ts';
import { acceptsMultilineArgs, prepareCommand, resolveExecutable, runProbe, safeSubprocessEnv, shellCommand, type ProbeResult } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';

export type ClientName = 'claude' | 'codex' | 'cursor' | 'opencode' | 'pi' | 'omp' | 'antigravity';
export const CLIENT_NAMES: readonly ClientName[] = ['claude', 'codex', 'cursor', 'opencode', 'pi', 'omp', 'antigravity'];
export const PLUGIN_INSTALL_CLIENTS: readonly ClientName[] = ['claude', 'codex', 'cursor', 'antigravity'];
export const CLIENT_LABEL: Record<ClientName, string> = {
  claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode',
  pi: 'Pi', omp: 'OMP', antigravity: 'Google Antigravity CLI',
};

// Headless Ask runs Claude Code in a restricted Docs-only session or Codex in a read-only sandbox with public Docs MCP only.
export const HEADLESS_ASK_CLIENTS = ['claude', 'codex'] as const;
export type AskClientName = (typeof HEADLESS_ASK_CLIENTS)[number];
export const CODEX_ASK_PERMISSIONS = 'Read-only prevents edits. Wizard gives Codex no Straddle credentials or API tools. Codex can still read local files, including saved Straddle CLI credentials.';
export const REVIEW_CLIENTS = ['claude', 'codex'] as const;
export type ReviewClientName = (typeof REVIEW_CLIENTS)[number];

export function isReviewClientName(value: string | null | undefined): value is ReviewClientName {
  return REVIEW_CLIENTS.some(name => name === value);
}

interface CompanionCapability {
  support: 'verified' | 'unverified' | 'unsupported';
  wake: string;
  fallback: string;
}

const chatFallback = 'Continue Plan in chat or use Wizard handoff.';
export const COMPANION_CAPABILITY: Record<ClientName, CompanionCapability> = {
  claude: {
    support: 'verified', wake: 'Claude Code streams Companion events through Monitor.',
    fallback: 'Use a background Bash receiver or answer in chat.',
  },
  codex: {
    support: 'verified', wake: 'codex queue wakes the owning thread on macOS and Linux, not native Windows. Companion needs access outside the sandbox.',
    fallback: 'Tell Codex to check Companion or answer in chat.',
  },
  opencode: {
    support: 'unsupported', wake: 'OpenCode exposes a PID but no session ID. Its synchronous shell cannot wake an idle session.',
    fallback: chatFallback,
  },
  omp: {
    support: 'verified', wake: 'An async bash receiver with a notify regex wakes idle OMP without replacing a draft, on macOS and Linux, not native Windows. '
      + 'Job completion replays earlier lines. Handle disconnect or decline and ignore selections already processed for that revision.',
    fallback: 'Tell OMP to check Companion or answer in chat.',
  },
  pi: {
    support: 'unsupported', wake: 'Pi exposes a session ID but its synchronous tools cannot wake an idle session.',
    fallback: chatFallback,
  },
  cursor: {
    support: 'unverified', wake: 'Cursor session binding and idle wake remain unverified.',
    fallback: chatFallback,
  },
  antigravity: {
    support: 'unverified', wake: 'Google Antigravity CLI exposes a conversation ID but only notifies on command exit. Each event needs a new receiver.',
    fallback: chatFallback,
  },
};

export const COMPANION_CLIENTS = ['claude', 'codex', 'omp'] as const;
export type CompanionClientName = (typeof COMPANION_CLIENTS)[number];

export function isCompanionClient(value: string | null | undefined): value is CompanionClientName {
  return COMPANION_CLIENTS.some(name => name === value);
}

export type McpOnlyClientName = 'vscode' | 'copilot';
export type FileMcpClientName = McpOnlyClientName | 'opencode';
export type McpClientName = ClientName | McpOnlyClientName;
export const MCP_ONLY_CLIENT_NAMES: readonly McpOnlyClientName[] = ['vscode', 'copilot'];
export const MCP_CLIENT_NAMES: readonly McpClientName[] = [...CLIENT_NAMES, ...MCP_ONLY_CLIENT_NAMES];
export const MCP_CLIENT_LABEL: Record<McpClientName, string> = {
  ...CLIENT_LABEL,
  vscode: 'VS Code',
  copilot: 'GitHub Copilot CLI',
};

export function isClientName(value: string): value is ClientName {
  return (CLIENT_NAMES as readonly string[]).includes(value);
}

export function isMcpOnlyClientName(value: string): value is McpOnlyClientName {
  return (MCP_ONLY_CLIENT_NAMES as readonly string[]).includes(value);
}

export function isMcpClientName(value: string): value is McpClientName {
  return (MCP_CLIENT_NAMES as readonly string[]).includes(value);
}

export const API_MCP_URL = 'https://mcp.straddle.com/mcp';
export const DOCS_MCP_URL = 'https://mcp.straddle.com/docs';
export const CONNECT_MCP_GUIDE = 'https://straddle-build-straddle-openapi.apidocumentation.com/connect-mcp';
const PLUGIN_ID = 'straddle@straddle';
const SKILLS_REPOSITORY_URL = 'https://github.com/straddle-build/skills';
export const PORTABLE_SKILLS_URL = `${SKILLS_REPOSITORY_URL}#install-portable-skills`;
export const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/;
const NATIVE_TIMEOUT_MS = 60_000;
const INSPECT_TIMEOUT_MS = 5_000;

export const EVENT_SURFACE: Record<ClientName, 'observed' | 'unsupported'> = {
  claude: 'observed', codex: 'observed', cursor: 'unsupported', opencode: 'unsupported',
  pi: 'unsupported', omp: 'unsupported', antigravity: 'unsupported',
};
const FILE_PROGRESS = 'no live checklist: I read the files the skills write when it stops';
export const EVENT_SURFACE_NOTE: Record<ClientName, string> = {
  claude: 'live checklist in its status line, from Claude Code hooks',
  codex: 'live checklist on a local page, from its session log',
  cursor: FILE_PROGRESS, opencode: FILE_PROGRESS, pi: FILE_PROGRESS, antigravity: FILE_PROGRESS,
  omp: 'OMP has no live checklist. Wizard reads the files the skills write when the session ends.',
};

export const BINARY: Record<ClientName, string> = {
  claude: 'claude', codex: 'codex', cursor: 'cursor-agent', opencode: 'opencode', pi: 'pi', omp: 'omp', antigravity: 'agy',
};
export const MCP_BINARY: Record<McpClientName, string> = { ...BINARY, vscode: 'code', copilot: 'copilot' };
export const PLUGIN_LOAD_MODE: Record<ClientName, 'session' | 'installed'> = {
  claude: 'session', codex: 'installed', cursor: 'session', opencode: 'session',
  pi: 'session', omp: 'session', antigravity: 'installed',
};
export const LOGIN_COMMAND: Record<ClientName, string> = {
  claude: 'claude auth login', codex: 'codex login', cursor: 'cursor-agent login', opencode: 'opencode auth login',
  pi: 'pi (or configure a model provider API key)', omp: 'omp login', antigravity: 'agy login',
};
export const EXIT_HINT: Record<ClientName, string> = {
  claude: '/exit', codex: 'Ctrl-C twice', cursor: '/exit', opencode: 'Ctrl-C twice or /exit',
  pi: 'Ctrl-C twice or /quit', omp: 'Ctrl-C twice or /quit', antigravity: '/exit or Ctrl-C',
};

export interface Command {
  bin: string;
  args: string[];
  // Output that means the change is already in place, so the command is a no-op, not a failure.
  already?: RegExp;
  // A native OAuth flow needs to show its browser link before the command exits.
  showSignIn?: boolean;
  env?: Record<string, string>;
}

export interface CommandResult { command: Command; outcome: 'ok' | 'already' | 'failed'; output: string }

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function displayCommand(command: Command, platform: NodeJS.Platform = process.platform): string {
  const argv = [command.bin, ...command.args];
  return platform === 'win32' ? shellCommand(argv, platform) : argv.map(shellQuote).join(' ');
}

// `stdout` is what callers parse; `out` adds stderr, which clients use for warnings, and is only for showing or matching messages.
function native(bin: string, args: string[], env: NodeJS.ProcessEnv, opts: { showSignIn?: boolean; cwd?: string } = {}): { status: number | null; stdout: string; out: string } {
  const { showSignIn, cwd } = opts;
  const safe = safeSubprocessEnv(env, { cwd });
  if (cwd) delete safe.PWD;
  const resolved = resolveExecutable(bin, safe, { cwd });
  if (!resolved) return { status: null, stdout: '', out: `spawnSync ${bin} ENOENT` };
  let command;
  try {
    command = prepareCommand(resolved, args, safe);
  } catch (error) {
    return { status: null, stdout: '', out: error instanceof Error ? error.message : String(error) };
  }
  const r = spawnSync(command.bin, command.args, {
    ...command.options, cwd, encoding: 'utf8', timeout: showSignIn ? 10 * 60_000 : NATIVE_TIMEOUT_MS,
    stdio: showSignIn ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) return { status: null, stdout: '', out: r.error.message };
  return { status: r.status, stdout: r.stdout?.trim() ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

export function runCommands(commands: readonly Command[], env: NodeJS.ProcessEnv): CommandResult[] {
  const results: CommandResult[] = [];
  for (const command of commands) {
    const r = native(command.bin, command.args, command.env ? { ...env, ...command.env } : env, { showSignIn: command.showSignIn });
    const outcome = command.already?.test(r.out) ? 'already' : r.status === 0 ? 'ok' : 'failed';
    results.push({ command, outcome, output: outcome === 'failed' ? redact(r.out) : r.out });
    if (outcome === 'failed') break;
  }
  return results;
}

// `verified`: every copy the client reports loading the plugin from has exactly the content of the Wizard's bundle.
export interface PluginState { state: 'installed' | 'disabled' | 'missing' | 'unverified'; version: string | null; verified: boolean }

export type MarketplaceState =
  | { state: 'missing' }
  | { state: 'present'; path: string | null }
  | { state: 'unverified' };

export type StraddleMcpName = 'straddle-api' | 'straddle-docs';

export type McpServerOwnership =
  | { state: 'missing' }
  | { state: 'owned'; url: string }
  | { state: 'foreign'; url: string | null };

export type McpServersState =
  | { state: 'known'; servers: Record<StraddleMcpName, McpServerOwnership> }
  | { state: 'unverified'; reason: string };

const STRADDLE_MCP_URLS: Record<StraddleMcpName, string> = {
  'straddle-api': API_MCP_URL,
  'straddle-docs': DOCS_MCP_URL,
};
const STRADDLE_MCP_NAMES: readonly StraddleMcpName[] = ['straddle-api', 'straddle-docs'];

export type ClientState = {
  label: string;
  version: string | null;
  timedOut?: true;
  loggedIn: boolean | null;
  plugin: PluginState;
  marketplacePath: string | null;
  marketplace: MarketplaceState;
  mcpServers: McpServersState;
  apiMcp: string;
} & ({ name: Exclude<ClientName, 'opencode'> } | { name: 'opencode'; configPath: string; docsMcp: string });

export interface ExtraMcpClientState<Name extends FileMcpClientName = McpOnlyClientName> {
  name: Name;
  label: string;
  version: string | null;
  timedOut?: true;
  configPath: string;
  mcpServers: McpServersState;
  apiMcp: string;
  docsMcp: string;
}

export type McpClientState = ClientState | ExtraMcpClientState;

function samePath(a: string, b: string): boolean {
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  return canonical(a) === canonical(b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function matchesStraddleMcpUrl(candidate: string, expected: string): boolean {
  let actual: URL;
  let target: URL;
  try {
    actual = new URL(candidate);
    target = new URL(expected);
  } catch {
    return false;
  }
  const stripSlash = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
  return actual.protocol === target.protocol
    && actual.hostname === target.hostname
    && actual.port === target.port
    && actual.username === ''
    && actual.password === ''
    && !actual.href.includes('?')
    && !actual.href.includes('#')
    && stripSlash(actual.pathname) === stripSlash(target.pathname);
}

function classifyMcpEntry(name: StraddleMcpName, config: unknown): McpServerOwnership {
  if (!isPlainObject(config)) return { state: 'foreign', url: null };
  const rawCommand = field(config, 'command');
  const hasCommand = rawCommand !== undefined && rawCommand !== null && rawCommand !== '';
  const rawType = field(config, 'type');
  const type = typeof rawType === 'string' ? rawType.toLowerCase() : undefined;
  const invalidType = rawType !== undefined && typeof rawType !== 'string';
  const url = text(field(config, 'url')) ?? null;
  if (!hasCommand && !invalidType && type !== 'stdio' && type !== 'local' && url !== null && matchesStraddleMcpUrl(url, STRADDLE_MCP_URLS[name])) {
    return { state: 'owned', url };
  }
  if (url) {
    try {
      const target = new URL(url);
      if ((target.protocol === 'https:' || target.protocol === 'http:') && !target.username && !target.password && !target.search && !target.hash) {
        return { state: 'foreign', url: target.href };
      }
    } catch { /* Not a printable HTTP endpoint. */ }
  }
  return { state: 'foreign', url: null };
}

function joinForPlatform(platform: NodeJS.Platform, base: string, ...segments: string[]): string {
  const paths = platform === 'win32' && !base.startsWith('/') ? win32 : posix;
  return paths.join(base, ...segments);
}

export function mcpConfigPath(name: FileMcpClientName, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  if (name === 'vscode') {
    if (env.VSCODE_USER_DATA_DIR) return joinForPlatform(platform, env.VSCODE_USER_DATA_DIR, 'User', 'mcp.json');
    if (platform === 'darwin') return joinForPlatform(platform, home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
    if (platform === 'win32') {
      const appData = env.APPDATA || joinForPlatform(platform, home, 'AppData', 'Roaming');
      return joinForPlatform(platform, appData, 'Code', 'User', 'mcp.json');
    }
    const configRoot = env.XDG_CONFIG_HOME || joinForPlatform(platform, home, '.config');
    return joinForPlatform(platform, configRoot, 'Code', 'User', 'mcp.json');
  }
  if (name === 'copilot') {
    const copilotHome = env.COPILOT_HOME || joinForPlatform(platform, home, '.copilot');
    return joinForPlatform(platform, copilotHome, 'mcp-config.json');
  }
  if (env.OPENCODE_CONFIG) return env.OPENCODE_CONFIG;
  const configRoot = env.XDG_CONFIG_HOME || joinForPlatform(platform, home, '.config');
  return joinForPlatform(platform, configRoot, 'opencode', 'opencode.json');
}

type McpConfigLayout = 'vscode' | 'copilot' | 'opencode-v2' | 'opencode-v1';

type McpConfigRead =
  | { kind: 'missing'; path: string }
  | { kind: 'unverified'; path: string; reason: string }
  | {
    kind: 'ok';
    path: string;
    raw: string;
    layout: McpConfigLayout;
    root: Record<string, unknown>;
    serversMap: Record<string, unknown>;
    servers: Record<StraddleMcpName, McpServerOwnership>;
  };

function readRegularUtf8NoFollow(path: string): { kind: 'missing' } | { kind: 'ok'; raw: string } | { kind: 'error'; reason: string } {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { kind: 'error', reason: `${path} is a symlink` };
    if (!stat.isFile()) return { kind: 'error', reason: `${path} is not a regular file` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', reason: `could not inspect ${path}` };
  }
  let fd: number | null = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(path, flags);
    if (!fstatSync(fd).isFile()) return { kind: 'error', reason: `${path} is not a regular file` };
    return { kind: 'ok', raw: readFileSync(fd, 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { kind: 'error', reason: `${path} is a symlink` };
    return { kind: 'error', reason: `could not read ${path}` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function readMcpJson(path: string, missing?: unknown): unknown {
  try {
    return statSync(path).isFile() ? parseJson(readFileSync(path, 'utf8')) : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? missing : undefined;
  }
}

function apiAuthDescription(server: unknown): string {
  if (classifyMcpEntry('straddle-api', server).state !== 'owned') return 'authentication unverified';
  const bearer = text(field(server, 'bearer_token_env_var'));
  if (bearer) return `reads ${bearer}`;
  for (const key of ['headers', 'http_headers', 'env_http_headers']) {
    const headers = field(server, key);
    if (!isPlainObject(headers)) continue;
    const authorization = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
    if (authorization) return headers[authorization] === 'Bearer ${STRADDLE_API_KEY}'
      ? 'reads STRADDLE_API_KEY' : 'uses a configured Authorization header';
  }
  if (field(server, 'http_headers_helper')) return 'uses configured HTTP headers';
  return 'uses OAuth';
}

export function pluginApiAuth(dir: string | null, client: ClientName): string {
  const path = client === 'codex' ? '.codex-plugin/plugin.json' : 'mcp.json';
  const servers = dir ? field(readMcpJson(join(dir, path)), 'mcpServers') : null;
  return apiAuthDescription(field(servers, 'straddle-api'));
}

function extractMcpServersMap(
  name: FileMcpClientName,
  root: Record<string, unknown>,
  path: string,
): { ok: true; layout: McpConfigLayout; serversMap: Record<string, unknown> } | { ok: false; reason: string } {
  if (name === 'vscode') {
    const raw = root.servers;
    if (raw === undefined) return { ok: true, layout: 'vscode', serversMap: {} };
    if (!isPlainObject(raw)) return { ok: false, reason: `unexpected servers format in ${path}` };
    return { ok: true, layout: 'vscode', serversMap: raw };
  }
  if (name === 'copilot') {
    const raw = root.mcpServers;
    if (raw === undefined) return { ok: true, layout: 'copilot', serversMap: {} };
    if (!isPlainObject(raw)) return { ok: false, reason: `unexpected mcpServers format in ${path}` };
    return { ok: true, layout: 'copilot', serversMap: raw };
  }
  const mcp = root.mcp;
  if (mcp === undefined) return { ok: true, layout: 'opencode-v2', serversMap: {} };
  if (!isPlainObject(mcp)) return { ok: false, reason: `unexpected mcp format in ${path}` };
  if (Object.hasOwn(mcp, 'servers')) {
    if (!isPlainObject(mcp.servers)) return { ok: false, reason: `unexpected mcp.servers format in ${path}` };
    if (Object.hasOwn(mcp, 'straddle-api') || Object.hasOwn(mcp, 'straddle-docs')) {
      return { ok: false, reason: `ambiguous mcp layout in ${path}` };
    }
    return { ok: true, layout: 'opencode-v2', serversMap: mcp.servers };
  }
  if (Object.keys(mcp).every((key) => key === 'timeout')) return { ok: true, layout: 'opencode-v2', serversMap: {} };
  return { ok: true, layout: 'opencode-v1', serversMap: mcp };
}

function readMcpConfigFile(name: FileMcpClientName, path: string): McpConfigRead {
  const read = readRegularUtf8NoFollow(path);
  if (read.kind === 'missing') return { kind: 'missing', path };
  if (read.kind === 'error') return { kind: 'unverified', path, reason: read.reason };
  const parsed = parseJson(read.raw);
  if (!isPlainObject(parsed)) return { kind: 'unverified', path, reason: `could not parse ${path} as a JSON object` };
  const extracted = extractMcpServersMap(name, parsed, path);
  if (!extracted.ok) return { kind: 'unverified', path, reason: extracted.reason };
  const servers: Record<StraddleMcpName, McpServerOwnership> = {
    'straddle-api': Object.hasOwn(extracted.serversMap, 'straddle-api')
      ? classifyMcpEntry('straddle-api', extracted.serversMap['straddle-api'])
      : { state: 'missing' },
    'straddle-docs': Object.hasOwn(extracted.serversMap, 'straddle-docs')
      ? classifyMcpEntry('straddle-docs', extracted.serversMap['straddle-docs'])
      : { state: 'missing' },
  };
  return { kind: 'ok', path, raw: read.raw, layout: extracted.layout, root: parsed, serversMap: extracted.serversMap, servers };
}

function formatFileMcpStatus(name: StraddleMcpName, state: McpServersState, configPath: string): string {
  if (state.state === 'unverified') return `unverified (${state.reason})`;
  const entry = state.servers[name];
  if (entry.state === 'owned') return `${name} in ${configPath}`;
  if (entry.state === 'foreign') return `${name} points to ${entry.url ?? 'a non-Straddle target'} in ${configPath}`;
  return 'not registered';
}

function readClaudeMcpServers(env: NodeJS.ProcessEnv): McpServersState {
  const path = join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json');
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'known', servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } } };
    }
    return { state: 'unverified', reason: `could not read ${path}` };
  }
  const parsed = parseJson(raw);
  if (!isPlainObject(parsed)) return { state: 'unverified', reason: `could not parse ${path}` };
  const mcpServers = parsed.mcpServers;
  if (mcpServers === undefined) {
    return { state: 'known', servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } } };
  }
  if (!isPlainObject(mcpServers)) return { state: 'unverified', reason: `unexpected mcpServers format in ${path}` };
  return {
    state: 'known',
    servers: {
      'straddle-api': Object.hasOwn(mcpServers, 'straddle-api') ? classifyMcpEntry('straddle-api', mcpServers['straddle-api']) : { state: 'missing' },
      'straddle-docs': Object.hasOwn(mcpServers, 'straddle-docs') ? classifyMcpEntry('straddle-docs', mcpServers['straddle-docs']) : { state: 'missing' },
    },
  };
}

function inspectCodexMcpServers(listed: unknown): McpServersState {
  if (!Array.isArray(listed)) return { state: 'unverified', reason: '`codex mcp list --json` failed' };
  const classify = (name: StraddleMcpName): McpServerOwnership => {
    const matches = listed.filter((s) => field(s, 'name') === name);
    if (!matches.length) return { state: 'missing' };
    if (matches.length > 1) return { state: 'foreign', url: null };
    return classifyMcpEntry(name, field(matches[0], 'transport'));
  };
  return {
    state: 'known',
    servers: {
      'straddle-api': classify('straddle-api'),
      'straddle-docs': classify('straddle-docs'),
    },
  };
}

// Where Claude Code keeps the "straddle" marketplace: the directory it was added from, or its own copy of a Git source.
function claudeMarketplace(res: ProbeResult): MarketplaceState {
  const markets = res.status === 0 ? parseJson(res.stdout) : undefined;
  if (!Array.isArray(markets)) return { state: 'unverified' };
  const market = markets.find((m) => field(m, 'name') === 'straddle');
  if (!market) return { state: 'missing' };
  return { state: 'present', path: text(field(market, 'installLocation')) ?? text(field(market, 'path')) ?? null };
}

function pluginState(listed: boolean, entry: unknown, loadedFrom: ReadonlyArray<string | null>, bundle: Bundle | null): PluginState {
  if (!listed) return { state: 'unverified', version: null, verified: false };
  if (!entry) return { state: 'missing', version: null, verified: false };
  const version = text(field(entry, 'version')) ?? null;
  if (field(entry, 'enabled') === false) return { state: 'disabled', version, verified: false };
  const paths = loadedFrom.filter((p) => p !== null);
  return { state: 'installed', version, verified: bundle !== null && paths.length > 0 && paths.every((p) => matchesBundle(p, bundle)) };
}

export const LOGIN_ARGS: Record<Exclude<ClientName, 'omp'>, string[]> = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
  cursor: ['status', '--format', 'json'],
  opencode: ['models'],
  pi: ['--list-models'],
  antigravity: ['login', '--status'],
};

export function clientLogin(client: Exclude<ClientName, 'omp'>, status: number | null, stdout: string): boolean | null {
  if (status === null) return null;
  if (client === 'antigravity') return status === 0 ? true : status === 1 ? false : null;
  if (client === 'opencode') return status === 0 ? /^\s*[\w.-]+\/\S+\s*$/m.test(stripAnsi(stdout)) : null;
  if (client === 'pi') {
    if (status !== 0) return null;
    return stripAnsi(stdout).split(/\r?\n/).some(line =>
      /^(?!provider\s|no\s|available\s)[\w.-]+(?:\s+|\/)[\w.-]+/i.test(line.trim()));
  }
  if (client === 'cursor') return parseCursorLogin(stdout);
  if (client === 'codex') return status === 0;
  const loggedIn = field(parseJson(stdout), 'loggedIn');
  return typeof loggedIn === 'boolean' ? loggedIn : null;
}

async function inspectClaude(env: NodeJS.ProcessEnv, version: string, bundle: Bundle | null, probe: ClientProbe): Promise<ClientState> {
  const [auth, pluginList, marketList] = await Promise.all([
    probe(LOGIN_ARGS.claude), probe(['plugin', 'list', '--json']), probe(['plugin', 'marketplace', 'list', '--json']),
  ]);
  const listed = pluginList.status === 0 ? parseJson(pluginList.stdout) : undefined;
  const entry = Array.isArray(listed) ? listed.find((p) => field(p, 'id') === PLUGIN_ID) : undefined;
  const marketplace = claudeMarketplace(marketList);
  const marketplacePath = marketplace.state === 'present' ? marketplace.path : null;
  // Claude Code loads a directory marketplace's plugin in place, and reports its cached copy as installPath.
  const installPath = text(field(entry, 'installPath')) ?? null;
  const plugin = pluginState(Array.isArray(listed), entry, [marketplacePath, installPath], marketplace.state === 'unverified' ? null : bundle);
  const prefix = wizardCommandPrefix({ env });
  return {
    name: 'claude',
    label: CLIENT_LABEL.claude,
    version,
    loggedIn: clientLogin('claude', auth.status, auth.stdout),
    plugin,
    marketplacePath,
    marketplace,
    mcpServers: readClaudeMcpServers(env),
    apiMcp: plugin.state === 'installed'
      ? `declared by the Straddle plugin; ${field(entry, 'mcpServers') !== undefined
        ? apiAuthDescription(field(field(entry, 'mcpServers'), 'straddle-api'))
        : pluginApiAuth(text(field(entry, 'readFromFolder')) ?? installPath ?? marketplacePath, 'claude')}`
      : plugin.state === 'disabled'
        ? `Straddle plugin is installed but disabled (enable it, or run \`${prefix} install --client claude\` or \`${prefix} mcp add --client claude\`)`
        : `not declared (install the plugin, or \`${prefix} mcp add --client claude\`)`,
  };
}

function codexPlugin(listed: unknown, env: NodeJS.ProcessEnv, bundle: Bundle | null): PluginState {
  const installed = field(listed, 'installed');
  const entry = Array.isArray(installed) ? installed.find((p) => field(p, 'pluginId') === PLUGIN_ID) : undefined;
  const version = text(field(entry, 'version'));
  const cached = version ? join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'plugins', 'cache', 'straddle', 'straddle', version) : null;
  return pluginState(Array.isArray(installed), entry, [cached], bundle);
}

async function inspectCodex(env: NodeJS.ProcessEnv, version: string, bundle: Bundle | null, probe: ClientProbe): Promise<ClientState> {
  const [login, pluginList, marketList, mcpList] = await Promise.all([
    probe(LOGIN_ARGS.codex), probe(['plugin', 'list', '--json']),
    probe(['plugin', 'marketplace', 'list', '--json']), probe(['mcp', 'list', '--json']),
  ]);
  const listed = pluginList.status === 0 ? parseJson(pluginList.stdout) : undefined;
  const markets = marketList.status === 0 ? field(parseJson(marketList.stdout), 'marketplaces') : undefined;
  const market = Array.isArray(markets) ? markets.find((m) => field(m, 'name') === 'straddle') : undefined;
  const marketplace: MarketplaceState = !Array.isArray(markets)
    ? { state: 'unverified' }
    : market
      ? { state: 'present', path: text(field(market, 'root')) ?? null }
      : { state: 'missing' };
  const marketplacePath = marketplace.state === 'present' ? marketplace.path : null;
  const servers = mcpList.status === 0 ? parseJson(mcpList.stdout) : undefined;
  const api = Array.isArray(servers) ? servers.find((s) => field(s, 'name') === 'straddle-api') : undefined;
  const mcpServers = inspectCodexMcpServers(servers);
  const apiMcp = mcpServers.state !== 'known' || mcpServers.servers['straddle-api'].state !== 'owned'
    ? formatFileMcpStatus('straddle-api', mcpServers, 'codex mcp')
    : field(api, 'enabled') === false ? 'straddle-api is disabled (codex mcp)'
      : `straddle-api ${apiAuthDescription(field(api, 'transport'))} (codex mcp)`;
  return {
    name: 'codex',
    label: CLIENT_LABEL.codex,
    version,
    loggedIn: clientLogin('codex', login.status, login.stdout),
    plugin: codexPlugin(listed, env, bundle),
    marketplacePath,
    marketplace,
    mcpServers,
    apiMcp,
  };
}

// Cursor names a plugin's MCP servers `plugin-<plugin dir>-<server>`, so a Straddle server counts by its name's suffix.
export const isStraddleServer = (name: string, server: 'straddle-api' | 'straddle-docs') => name === server || name.endsWith(`-${server}`);

// cursor-agent has no plugin list, and `cursor-agent mcp list` doesn't show plugin servers, so the Wizard reads the
// files Cursor loads: local plugin copies in ~/.cursor/plugins/local and servers in ~/.cursor/mcp.json.
// It reads user-level files only; a project's .cursor/mcp.json isn't read.
function parseCursorJson(parsed: unknown): boolean | null {
  if (!parsed || typeof parsed !== 'object') return null;
  if (/unable to fetch user details/i.test(text(field(parsed, 'message')) ?? '')) return null;
  const isAuth = field(parsed, 'isAuthenticated');
  if (typeof isAuth === 'boolean') return isAuth;
  const status = text(field(parsed, 'status'));
  if (status === 'authenticated') return true;
  if (status === 'unauthenticated') return false;
  return null;
}

function parseCursorLogin(stdout: string): boolean | null {
  const parsed = parseJson(stdout);
  if (parsed && typeof parsed === 'object') return parseCursorJson(parsed);
  if (/Logged in as /.test(stdout)) return true;
  if (/\bnot logged in\b|\bunauthenticated\b/i.test(stdout)) return false;
  return null;
}

async function cursorLoggedIn(probe: ClientProbe): Promise<boolean | null> {
  const structured = await probe(LOGIN_ARGS.cursor);
  if (structured.status === null) return null;
  if (structured.status === 0) return parseCursorLogin(structured.stdout);
  const parsed = parseJson(structured.stdout);
  if (parsed && typeof parsed === 'object') return parseCursorJson(parsed) === false ? false : null;
  if (!/(?:unknown|unrecognized|unsupported|invalid) (?:option|flag|argument)[^\n]*--format/i.test(structured.stderr + '\n' + structured.stdout)) return null;
  const plain = await probe(['status']);
  return plain.status === 0 ? parseCursorLogin(plain.stdout) : null;
}

async function inspectCursor(env: NodeJS.ProcessEnv, version: string | null, bundle: Bundle | null, probe: ClientProbe): Promise<ClientState> {
  const loggedIn = version === null ? null : await cursorLoggedIn(probe);
  const home = join(env.HOME || homedir(), '.cursor');
  const manifest = (dir: string) => readMcpJson(join(dir, '.cursor-plugin', 'plugin.json'));
  const servers: Record<StraddleMcpName, McpServerOwnership> = {
    'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' },
  };
  const config = readMcpJson(join(home, 'mcp.json'), {});
  let unreadable = !isPlainObject(config);
  let apiMcp: string | undefined;
  const inspectServers = (entries: unknown, pluginDir?: string) => {
    if (entries === undefined) return;
    const map = typeof entries === 'string'
      ? field(readMcpJson(join(pluginDir ?? home, entries)), 'mcpServers')
      : entries;
    if (!isPlainObject(map)) {
      unreadable = true;
      return;
    }
    for (const [name, entry] of Object.entries(map)) {
      const server = STRADDLE_MCP_NAMES.find((candidate) => isStraddleServer(name, candidate));
      if (!server || servers[server].state === 'foreign') continue;
      const ownership = classifyMcpEntry(server, entry);
      servers[server] = ownership;
      if (server !== 'straddle-api') continue;
      if (ownership.state === 'foreign') apiMcp = 'straddle-api is not configured with the Straddle URL';
      else apiMcp ??= pluginDir
        ? `declared by the Straddle plugin in ${pluginDir}, which Cursor names plugin-${basename(pluginDir)}-${name}; ${apiAuthDescription(entry)}`
        : `${name} in ~/.cursor/mcp.json`;
    }
  };
  inspectServers(field(config, 'mcpServers'));
  const local = join(home, 'plugins', 'local');
  const copies = (existsSync(local) ? readdirSync(local) : []).map((d) => join(local, d)).filter((d) => field(manifest(d), 'name') === 'straddle');
  for (const dir of copies) inspectServers(field(manifest(dir), 'mcpServers'), dir);
  return {
    name: 'cursor',
    label: CLIENT_LABEL.cursor,
    version,
    loggedIn,
    plugin: copies.length
      ? { state: 'installed', version: text(field(manifest(copies[0]!), 'version')) ?? null, verified: bundle !== null && copies.every((d) => matchesBundle(d, bundle)) }
      : { state: 'unverified', version: null, verified: false },
    marketplacePath: null,
    marketplace: { state: 'unverified' },
    mcpServers: unreadable ? { state: 'unverified', reason: 'could not read Cursor MCP configuration' } : { state: 'known', servers },
    apiMcp: unreadable ? 'unverified: could not read Cursor MCP configuration'
      : apiMcp ?? 'not detected: no straddle-api in ~/.cursor/mcp.json or a local Straddle plugin (I can\'t see team-marketplace installs)',
  };
}

function versionFrom(stdout: string): string | null {
  const clean = stripAnsi(stdout);
  const version = /\d+\.\d+\.\d+(?:[-+][\w.-]+)?/.exec(clean)?.[0];
  if (version) return version;
  for (const line of clean.split('\n')) {
    const label = line.trim();
    if (label && !label.startsWith('[')) return redact(label);
  }
  return null;
}

type ClientProbe = (args: string[]) => Promise<ProbeResult>;

type InspectionOptions = { diagnostic?: boolean; signal?: AbortSignal };

function clientProbe(name: string, env: NodeJS.ProcessEnv, options: InspectionOptions) {
  const safe = safeSubprocessEnv(env);
  const bin = resolveExecutable(name, safe);
  const timeout = options.diagnostic ? INSPECT_TIMEOUT_MS : NATIVE_TIMEOUT_MS;
  const probe = async (args: string[]): Promise<ProbeResult> => {
    if (!bin) return { status: null, stdout: '', stderr: '', timedOut: false };
    const result = await runProbe(bin, args, safe, timeout, undefined, process.platform, options.signal);
    if (result.timedOut) probe.timedOut = true;
    return result;
  };
  probe.timedOut = false;
  return probe;
}

async function probeVersion(probe: ClientProbe): Promise<string | null> {
  const result = await probe(['--version']);
  return result.status === 0 ? versionFrom(result.stdout) : null;
}

function listedPlugin(listed: unknown, bundle: Bundle | null): PluginState {
  const entries = Array.isArray(listed) ? listed : field(listed, 'plugins');
  const matches = Array.isArray(entries) ? entries.filter(p => field(p, 'name') === 'straddle') : [];
  const entry = matches[0];
  const path = text(field(entry, 'path'));
  const enabled = field(entry, 'enabled');
  return pluginState(Array.isArray(entries) && matches.length <= 1, entry, [path ?? null],
    enabled === true && path && field(entry, 'version') === bundle?.pluginVersion ? bundle : null);
}

async function antigravityMcp(probe: ClientProbe): Promise<McpServersState> {
  const list = await probe(['mcp', 'list']);
  if (list.status !== 0) return { state: 'unverified', reason: '`agy mcp list` failed' };
  const servers: Record<StraddleMcpName, McpServerOwnership> = {
    'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' },
  };
  for (const line of stripAnsi(list.stdout).split(/\r?\n/)) {
    const [name, type, status, url] = line.trim().split(/\s+/);
    if (name !== 'straddle-api' && name !== 'straddle-docs') continue;
    servers[name] = servers[name].state === 'missing' && type === 'http' && (status === 'enabled' || status === 'disabled')
      ? classifyMcpEntry(name, { type, url })
      : { state: 'foreign', url: null };
  }
  return { state: 'known', servers };
}

// `bundle`: the bundle the Wizard is using, which an installed plugin must match to count as verified.
export async function inspectClient(
  name: ClientName, env: NodeJS.ProcessEnv, bundle: Bundle | null = null,
  platform: NodeJS.Platform = process.platform, options: InspectionOptions = {},
): Promise<ClientState> {
  const probe = clientProbe(BINARY[name], env, options);
  const state = await inspectAgent(name, env, bundle, platform, probe);
  if (probe.timedOut) state.timedOut = true;
  return state;
}

async function inspectAgent(name: ClientName, env: NodeJS.ProcessEnv, bundle: Bundle | null, platform: NodeJS.Platform, probe: ClientProbe): Promise<ClientState> {
  const version = await probeVersion(probe);
  if (name === 'opencode') {
    const state = fileMcpState('opencode', env, platform, version);
    const models = version ? await probe(LOGIN_ARGS.opencode) : null;
    return {
      ...state,
      loggedIn: models ? clientLogin(name, models.status, models.stdout) : null,
      plugin: { state: 'missing', version: null, verified: false },
      marketplace: { state: 'missing' }, marketplacePath: null,
    };
  }
  if (name === 'cursor') return inspectCursor(env, version, bundle, probe);
  if (version === null) {
    return {
      name,
      label: CLIENT_LABEL[name],
      version,
      loggedIn: null,
      plugin: { state: 'missing', version: null, verified: false },
      marketplacePath: null,
      marketplace: { state: 'unverified' },
      mcpServers: { state: 'unverified', reason: `${CLIENT_LABEL[name]} is not installed` },
      apiMcp: 'unverified',
    };
  }
  if (name === 'claude') return inspectClaude(env, version, bundle, probe);
  if (name === 'codex') return inspectCodex(env, version, bundle, probe);
  const [login, list, agyMcp] = await Promise.all([
    name === 'omp' ? null : probe(LOGIN_ARGS[name]),
    name === 'pi' ? null : probe(['plugin', 'list', '--json']),
    name === 'antigravity' ? antigravityMcp(probe) : null,
  ]);
  const plugin = listedPlugin(list?.status === 0 ? parseJson(list.stdout) : undefined, bundle);
  const mcpServers: McpServersState = agyMcp
    ?? { state: 'known', servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } } };
  return {
    name, label: CLIENT_LABEL[name], version,
    loggedIn: name !== 'omp' && login ? clientLogin(name, login.status, login.stdout) : null,
    marketplace: { state: 'missing' }, marketplacePath: null, plugin, mcpServers,
    apiMcp: name === 'pi' ? 'no native MCP support; use the Straddle CLI or a Pi MCP extension'
      : plugin.state === 'installed' ? 'declared by the Straddle plugin'
        : name === 'omp' ? 'loaded per session with --plugin-dir' : formatFileMcpStatus('straddle-api', mcpServers, 'agy mcp'),
  };
}

export async function inspectExtraMcpClient<Name extends FileMcpClientName>(
  name: Name,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options: InspectionOptions = {},
): Promise<ExtraMcpClientState<Name>> {
  const probe = clientProbe(MCP_BINARY[name], env, options);
  const state = fileMcpState(name, env, platform, await probeVersion(probe));
  if (probe.timedOut) state.timedOut = true;
  return state;
}

function fileMcpState<Name extends FileMcpClientName>(
  name: Name, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, version: string | null,
): ExtraMcpClientState<Name> {
  const configPath = mcpConfigPath(name, env, platform);
  const read = readMcpConfigFile(name, configPath);
  const mcpServers: McpServersState = read.kind === 'missing'
    ? { state: 'known', servers: { 'straddle-api': { state: 'missing' }, 'straddle-docs': { state: 'missing' } } }
    : read.kind === 'unverified'
      ? { state: 'unverified', reason: read.reason }
      : { state: 'known', servers: read.servers };
  return {
    name,
    label: MCP_CLIENT_LABEL[name],
    version,
    configPath,
    mcpServers,
    apiMcp: formatFileMcpStatus('straddle-api', mcpServers, configPath),
    docsMcp: formatFileMcpStatus('straddle-docs', mcpServers, configPath),
  };
}

export function inspectMcpClient(name: ClientName, env: NodeJS.ProcessEnv, bundle?: Bundle | null): Promise<ClientState>;
export function inspectMcpClient(name: McpOnlyClientName, env: NodeJS.ProcessEnv, bundle?: Bundle | null, platform?: NodeJS.Platform): Promise<ExtraMcpClientState>;
export function inspectMcpClient(name: McpClientName, env: NodeJS.ProcessEnv, bundle?: Bundle | null, platform?: NodeJS.Platform): Promise<McpClientState>;
export function inspectMcpClient(
  name: McpClientName,
  env: NodeJS.ProcessEnv,
  bundle: Bundle | null = null,
  platform: NodeJS.Platform = process.platform,
): Promise<McpClientState> {
  if (isMcpOnlyClientName(name)) return inspectExtraMcpClient(name, env, platform);
  return inspectClient(name, env, bundle, platform);
}

export type ConfigPlan = { kind: 'commands'; commands: Command[]; note: string } | { kind: 'manual'; steps: string[] } | { kind: 'nothing'; note: string };

export interface FileConfigPlan {
  kind: 'file';
  original: string | null;
  path: string;
  actions: string[];
  preview: string;
  content: string;
  note: string;
}

export type McpConfigPlan = ConfigPlan | FileConfigPlan;

const CURSOR_PLUGIN_STEPS = [
  "I can't drive Cursor from here, so do this in Cursor:",
  `Import ${SKILLS_REPOSITORY_URL} as a team marketplace and install the "straddle" plugin.`,
  'Sign in if Cursor prompts for OAuth. If the marketplace supplies an older header-auth plugin, set STRADDLE_API_KEY in the client environment instead. Never paste a key into agent chat.',
];

const SESSION_SETUP = {
  opencode: 'Wizard loads the skills and both MCP servers for this session with OPENCODE_CONFIG_CONTENT. It leaves opencode.json unchanged.',
  pi: 'Wizard loads the skills for this session with `pi --skill <bundle>/skills`.',
  omp: 'Wizard runs `omp --plugin-dir <bundle> --skill <bundle>/skills`. OMP loads the Agent Plugins 1.0.0 bundle with skills and both MCP servers for this session. Sign in with OAuth when prompted.',
};

export function sessionPluginPlan(name: ClientName): ConfigPlan | null {
  if (name !== 'opencode' && name !== 'pi' && name !== 'omp') return null;
  return { kind: 'manual', steps: [SESSION_SETUP[name], `For other sessions, install or remove the portable Straddle skills yourself. See ${PORTABLE_SKILLS_URL}.`] };
}

export function installPlan(state: ClientState, bundle: Bundle, env?: NodeJS.ProcessEnv): ConfigPlan {
  if (state.name === 'cursor') return { kind: 'manual', steps: [...CURSOR_PLUGIN_STEPS] };
  const manual = sessionPluginPlan(state.name);
  if (manual) return manual;
  if (state.name === 'antigravity') {
    return {
      kind: 'commands', commands: [{ bin: 'agy', args: ['plugin', 'install', bundle.path] }],
      note: 'Installs the Straddle plugin in Google Antigravity CLI, not the desktop app. Restart the CLI to load it.',
    };
  }
  // A "straddle" marketplace registered from another place is the developer's; the Wizard never replaces it.
  if (state.marketplacePath && !samePath(state.marketplacePath, bundle.path)) {
    return { kind: 'manual', steps: [`${state.label} already has a marketplace named "straddle" at ${state.marketplacePath}, not the verified ${bundle.path}. I won't replace it. If it's stale, remove it with \`${state.name} plugin marketplace remove straddle\`, then run \`${wizardCmd('install', { env })}\` again.`] };
  }
  const commands: Command[] = [];
  if (!state.marketplacePath) commands.push({ bin: state.name, args: ['plugin', 'marketplace', 'add', bundle.path] });
  if (state.name === 'claude') {
    commands.push({ bin: 'claude', args: ['plugin', 'install', PLUGIN_ID] });
    return { kind: 'commands', commands, note: 'User scope. Other plugins, marketplaces and MCP servers stay as they are.' };
  }
  commands.push({ bin: 'codex', args: ['plugin', 'add', PLUGIN_ID] });
  return {
    kind: 'commands',
    commands,
    note: `The Straddle plugin declares both servers. straddle-api ${pluginApiAuth(bundle.path, 'codex')}. Other plugins and MCP servers stay as they are.`,
  };
}

// Claude Code keeps an installed same-version copy as it is, so its update reinstalls; `codex plugin add` copies again.
export function updatePlan(state: ClientState, bundle: Bundle, env?: NodeJS.ProcessEnv): ConfigPlan {
  if (state.name === 'cursor') return { kind: 'manual', steps: ['Update the "straddle" plugin from its team marketplace in Cursor.'] };
  const install = installPlan(state, bundle, env);
  if (install.kind !== 'commands' || state.name === 'antigravity') return install;
  if (state.name === 'codex') return { ...install, note: `Adding the plugin again copies the verified ${bundle.path} into Codex's plugin cache. ${install.note}` };
  if (state.marketplace.state === 'unverified' || (state.marketplace.state === 'present' && !state.marketplacePath)) {
    return { kind: 'manual', steps: ['Wizard couldn’t verify the Claude Code marketplace. The installed plugin is unchanged. Check `claude plugin marketplace list --json` before updating.'] };
  }
  return {
    kind: 'commands',
    commands: [{ bin: 'claude', args: ['plugin', 'uninstall', PLUGIN_ID], already: /not_installed|not found in installed plugins/ }, ...install.commands],
    note: `Reinstalls from the verified ${bundle.path}. Restart Claude Code sessions to load it. ${install.note}`,
  };
}

export function removePlan(state: ClientState, bundle: Bundle | null = null, env?: NodeJS.ProcessEnv): ConfigPlan {
  if (state.name === 'cursor') return { kind: 'manual', steps: ['Uninstall the "straddle" plugin in Cursor and remove its team marketplace if you added it only for Straddle.'] };
  const manual = sessionPluginPlan(state.name);
  if (manual) return manual;
  if (state.name === 'antigravity') {
    if (state.plugin.state === 'missing') return { kind: 'nothing', note: 'No Straddle plugin is installed in Google Antigravity CLI.' };
    if (!state.plugin.verified) return { kind: 'manual', steps: ['I could not verify the installed plugin against the Wizard bundle. Check `agy plugin list --json` before removing it manually.'] };
    return { kind: 'commands', commands: [{ bin: 'agy', args: ['plugin', 'uninstall', 'straddle'] }], note: 'Removes only the verified Straddle plugin from Google Antigravity CLI.' };
  }
  const client = state.name;
  const uninstallCmd: Command = client === 'claude'
    ? { bin: 'claude', args: ['plugin', 'uninstall', PLUGIN_ID], already: /not_installed|not found in installed plugins/ }
    : { bin: 'codex', args: ['plugin', 'remove', PLUGIN_ID] };
  const marketplaceCmd: Command = client === 'claude'
    ? { bin: 'claude', args: ['plugin', 'marketplace', 'remove', 'straddle'], already: /not found/i }
    : { bin: 'codex', args: ['plugin', 'marketplace', 'remove', 'straddle'], already: /not (found|configured)|No marketplace/i };
  const prefix = wizardCommandPrefix({ env });
  const removeNote = `Only the Straddle plugin and its "straddle" marketplace are removed. Client-level MCP servers added with \`${prefix} mcp add\` stay until \`${prefix} mcp remove\`.`;

  if (state.marketplace.state === 'unverified') {
    return {
      kind: 'manual',
      steps: [
        `I couldn't inspect ${state.label}'s "straddle" marketplace to confirm it belongs to the Wizard. I won't remove it automatically.`,
        'If you want to remove the plugin and marketplace manually, run:',
        `  ${displayCommand(uninstallCmd)}`,
        `  ${displayCommand(marketplaceCmd)}`,
      ],
    };
  }

  if (state.marketplace.state === 'present') {
    const owned = bundle !== null && state.marketplace.path !== null && samePath(state.marketplace.path, bundle.path);
    if (!owned) {
      const why = bundle === null
        ? `${state.label} has a "straddle" marketplace${state.marketplace.path ? ` at ${state.marketplace.path}` : ''}, and there is no verified Wizard bundle on this machine to confirm ownership. I won't remove it automatically.`
        : state.marketplace.path
          ? `${state.label}'s "straddle" marketplace points to ${state.marketplace.path}, not the Wizard's verified bundle (${bundle.path}). I won't remove it or any plugin installed from it.`
          : `${state.label} has a "straddle" marketplace whose location doesn't match the Wizard's verified bundle (${bundle.path}). I won't remove it or any plugin installed from it.`;
      const steps = [why];
      if (bundle === null) steps.push('Pass `--bundle <path>` if you installed from a local bundle, or remove it manually:');
      else steps.push('If you want to remove it manually, run:');
      if (state.plugin.state !== 'missing') steps.push(`  ${displayCommand(uninstallCmd)}`);
      steps.push(`  ${displayCommand(marketplaceCmd)}`);
      return { kind: 'manual', steps };
    }
    if (state.plugin.state === 'unverified') {
      return {
        kind: 'manual',
        steps: [
          `I couldn't inspect ${state.label}'s installed plugins to confirm whether ${PLUGIN_ID} is installed. I won't remove it automatically.`,
          'If you want to remove the plugin and marketplace manually, run:',
          `  ${displayCommand(uninstallCmd)}`,
          `  ${displayCommand(marketplaceCmd)}`,
        ],
      };
    }
    const commands: Command[] = [];
    if (state.plugin.state !== 'missing') commands.push(uninstallCmd);
    commands.push(marketplaceCmd);
    return { kind: 'commands', commands, note: removeNote };
  }

  if (state.plugin.state === 'missing') {
    return { kind: 'nothing', note: `No Straddle plugin or "straddle" marketplace is registered in ${state.label}. Nothing to remove.` };
  }
  if (state.plugin.state === 'installed' && state.plugin.verified) {
    return { kind: 'commands', commands: [uninstallCmd], note: removeNote };
  }
  const reason = state.plugin.state === 'unverified'
    ? `I couldn't inspect ${state.label}'s installed plugins to confirm ownership of ${PLUGIN_ID}. I won't remove it automatically.`
    : `${state.label} has ${PLUGIN_ID} installed without a Wizard-owned "straddle" marketplace or a copy matching the verified bundle. I won't remove it automatically.`;
  return {
    kind: 'manual',
    steps: [reason, 'If you want to remove it manually, run:', `  ${displayCommand(uninstallCmd)}`],
  };
}

const MCP_SERVER_TEMPLATES: Record<FileMcpClientName, Record<StraddleMcpName, Record<string, unknown>>> = {
  vscode: {
    'straddle-api': {
      type: 'http',
      url: API_MCP_URL,
    },
    'straddle-docs': {
      type: 'http',
      url: DOCS_MCP_URL,
    },
  },
  copilot: {
    'straddle-api': {
      type: 'http',
      url: API_MCP_URL,
      tools: ['*'],
    },
    'straddle-docs': {
      type: 'http',
      url: DOCS_MCP_URL,
      tools: ['*'],
    },
  },
  opencode: {
    'straddle-api': {
      type: 'remote',
      url: API_MCP_URL,
    },
    'straddle-docs': {
      type: 'remote',
      url: DOCS_MCP_URL,
    },
  },
};

const DEFAULT_MCP_LAYOUT: Record<FileMcpClientName, McpConfigLayout> = {
  vscode: 'vscode',
  copilot: 'copilot',
  opencode: 'opencode-v2',
};

const MCP_CONTAINER_PATH: Record<McpConfigLayout, string> = {
  vscode: 'servers',
  copilot: 'mcpServers',
  'opencode-v1': 'mcp',
  'opencode-v2': 'mcp.servers',
};

function expectedMcpEntry(client: FileMcpClientName, name: StraddleMcpName): Record<string, unknown> {
  return structuredClone(MCP_SERVER_TEMPLATES[client][name]);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return aKeys.length === bKeys.length && aKeys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

function buildMcpContainerDoc(
  layout: McpConfigLayout,
  root: Record<string, unknown>,
  nextServers: Record<string, unknown>,
): Record<string, unknown> {
  if (layout === 'vscode') return { ...root, servers: nextServers };
  if (layout === 'copilot') return { ...root, mcpServers: nextServers };
  if (layout === 'opencode-v1') return { ...root, mcp: nextServers };
  const existingMcp = isPlainObject(root.mcp) ? root.mcp : {};
  return { ...root, mcp: { ...existingMcp, servers: nextServers } };
}

function foreignFileMcpLine(configPath: string, name: StraddleMcpName, url: string | null, verb: 'overwrite' | 'remove'): string {
  const target = url ? `points to ${url}` : "is not configured with Straddle's URL";
  const action = verb === 'overwrite' ? "I won't overwrite it; update" : 'I left it untouched; remove it from';
  return `${name} ${target} (expected ${STRADDLE_MCP_URLS[name]}). ${action} ${configPath} manually if desired.`;
}

function fileMcpAddPlan(state: ExtraMcpClientState<FileMcpClientName>): McpConfigPlan {
  const read = readMcpConfigFile(state.name, state.configPath);
  if (read.kind === 'unverified') {
    const snippet = JSON.stringify(buildMcpContainerDoc(DEFAULT_MCP_LAYOUT[state.name], {}, {
      'straddle-api': expectedMcpEntry(state.name, 'straddle-api'),
      'straddle-docs': expectedMcpEntry(state.name, 'straddle-docs'),
    }), null, 2);
    return {
      kind: 'manual',
      steps: [
        `I couldn't inspect ${state.label}'s MCP configuration at ${state.configPath} (${read.reason}). I won't modify it automatically.`,
        `Merge these entries into ${state.configPath}:`,
        snippet,
        `Guide: ${CONNECT_MCP_GUIDE}`,
      ],
    };
  }

  if (read.kind === 'missing') {
    const layout = DEFAULT_MCP_LAYOUT[state.name];
    const entries: Record<string, unknown> = {
      'straddle-api': expectedMcpEntry(state.name, 'straddle-api'),
      'straddle-docs': expectedMcpEntry(state.name, 'straddle-docs'),
    };
    const nextDoc = buildMcpContainerDoc(layout, {}, entries);
    return {
      kind: 'file',
      original: null,
      path: state.configPath,
      actions: [`Create ${state.configPath}`, 'Add straddle-api', 'Add straddle-docs'],
      preview: JSON.stringify(nextDoc, null, 2),
      content: `${JSON.stringify(nextDoc, null, 2)}\n`,
      note: `straddle-api uses OAuth; ${state.label} prompts you to sign in when it connects.`,
    };
  }

  const nextServers: Record<string, unknown> = { ...read.serversMap };
  const previewEntries: Record<string, unknown> = {};
  const actions: string[] = [];
  const foreign: Array<{ name: StraddleMcpName; url: string | null }> = [];
  const preservedBearer: StraddleMcpName[] = [];

  for (const name of STRADDLE_MCP_NAMES) {
    const ownership = read.servers[name];
    if (ownership.state === 'foreign') {
      foreign.push({ name, url: ownership.url });
      continue;
    }
    if (ownership.state === 'owned' && name === 'straddle-api' && apiAuthDescription(read.serversMap[name]) !== 'uses OAuth') {
      preservedBearer.push(name);
      continue;
    }
    const expected = expectedMcpEntry(state.name, name);
    if (ownership.state === 'missing') {
      nextServers[name] = expected;
      previewEntries[name] = expected;
      actions.push(`Add ${name}`);
      continue;
    }
    if (!jsonEqual(read.serversMap[name], expected)) {
      nextServers[name] = expected;
      previewEntries[name] = expected;
      actions.push(`Update ${name}`);
    }
  }

  const bearerNote = preservedBearer.length
    ? `Wizard honored the existing Bearer configuration for ${preservedBearer.join(' and ')} and left it untouched.`
    : '';

  if (!actions.length) {
    if (!foreign.length) {
      return {
        kind: 'nothing',
        note: bearerNote
          ? `${state.label} already has straddle-api and straddle-docs configured in ${state.configPath}. ${bearerNote} Nothing to change.`
          : `${state.label} already has straddle-api and straddle-docs configured in ${state.configPath}. Nothing to change.`,
      };
    }
    const manualEntries: Record<string, unknown> = {};
    for (const { name } of foreign) manualEntries[name] = expectedMcpEntry(state.name, name);
    return {
      kind: 'manual',
      steps: [
        ...foreign.map(({ name, url }) => foreignFileMcpLine(state.configPath, name, url, 'overwrite')),
        ...(bearerNote ? [bearerNote] : []),
        JSON.stringify(buildMcpContainerDoc(read.layout, {}, manualEntries), null, 2),
        `Guide: ${CONNECT_MCP_GUIDE}`,
      ],
    };
  }

  const nextDoc = buildMcpContainerDoc(read.layout, read.root, nextServers);
  const notes: string[] = [];
  if (Object.hasOwn(previewEntries, 'straddle-api')) {
    notes.push(`straddle-api uses OAuth; ${state.label} prompts you to sign in when it connects.`);
  }
  if (bearerNote) notes.push(bearerNote);
  notes.push('Other MCP servers and config keys stay as they are.');
  for (const { name, url } of foreign) notes.push(foreignFileMcpLine(state.configPath, name, url, 'overwrite'));

  return {
    kind: 'file',
    original: read.raw,
    path: state.configPath,
    actions,
    preview: JSON.stringify(buildMcpContainerDoc(read.layout, {}, previewEntries), null, 2),
    content: `${JSON.stringify(nextDoc, null, 2)}\n`,
    note: notes.join(' '),
  };
}

function fileMcpRemovePlan(state: ExtraMcpClientState<FileMcpClientName>): McpConfigPlan {
  const read = readMcpConfigFile(state.name, state.configPath);
  if (read.kind === 'missing') {
    return { kind: 'nothing', note: `No Straddle MCP servers are registered in ${state.label} (${state.configPath} does not exist). Nothing to remove.` };
  }
  if (read.kind === 'unverified') {
    return {
      kind: 'manual',
      steps: [
        `I couldn't inspect ${state.label}'s MCP configuration at ${state.configPath} (${read.reason}), so I can't confirm which entries point to Straddle. I won't modify it automatically.`,
        `Check ${state.configPath} and remove any Straddle-owned straddle-api or straddle-docs entries manually.`,
      ],
    };
  }

  const owned: StraddleMcpName[] = [];
  const foreign: Array<{ name: StraddleMcpName; url: string | null }> = [];
  for (const name of STRADDLE_MCP_NAMES) {
    const entry = read.servers[name];
    if (entry.state === 'owned') owned.push(name);
    else if (entry.state === 'foreign') foreign.push({ name, url: entry.url });
  }
  if (!owned.length && !foreign.length) {
    return { kind: 'nothing', note: `No Straddle MCP servers are registered in ${state.label} (${state.configPath}). Nothing to remove.` };
  }
  if (!owned.length) {
    return {
      kind: 'manual',
      steps: foreign.map(({ name, url }) => foreignFileMcpLine(state.configPath, name, url, 'remove')),
    };
  }

  const nextServers: Record<string, unknown> = { ...read.serversMap };
  for (const name of owned) delete nextServers[name];
  const nextDoc = buildMcpContainerDoc(read.layout, read.root, nextServers);
  const prefix = MCP_CONTAINER_PATH[read.layout];
  const baseNote = `Removes only the verified Straddle MCP server${owned.length === 1 ? '' : 's'} from ${state.configPath}. Other MCP servers and config keys stay as they are.`;
  const preservedNote = foreign.map(({ name, url }) => foreignFileMcpLine(state.configPath, name, url, 'remove')).join(' ');

  return {
    kind: 'file',
    original: read.raw,
    path: state.configPath,
    actions: owned.map((name) => `Remove ${name}`),
    preview: owned.map((name) => `- ${prefix}.${name}`).join('\n'),
    content: `${JSON.stringify(nextDoc, null, 2)}\n`,
    note: preservedNote ? `${baseNote} ${preservedNote}` : baseNote,
  };
}

function inspectTargetForWrite(path: string): { ok: true; mode: number } | { ok: false; reason: string } {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { ok: false, reason: `Refused to write ${path}: target is a symlink` };
    if (!st.isFile()) return { ok: false, reason: `Refused to write ${path}: target is not a regular file` };
    return { ok: true, mode: st.mode & 0o777 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { ok: true, mode: 0o600 };
    return { ok: false, reason: `Could not inspect ${path}: ${err.message}` };
  }
}

export function applyFilePlan(plan: FileConfigPlan): { ok: true } | { ok: false; reason: string } {
  const initial = inspectTargetForWrite(plan.path);
  if (!initial.ok) return initial;
  const dir = dirname(plan.path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { ok: false, reason: `Could not create directory ${dir}: ${(error as Error).message}` };
  }
  const tmpPath = join(dir, `.${basename(plan.path)}.wizard-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  let created = false;
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, initial.mode);
    created = true;
    writeFileSync(fd, plan.content, 'utf8');
    if (process.platform !== 'win32') fchmodSync(fd, initial.mode);
    try {
      fsyncSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EROFS') throw error;
    }
    closeSync(fd);
    fd = null;
    const current = readRegularUtf8NoFollow(plan.path);
    if (current.kind === 'error') return { ok: false, reason: current.reason };
    if ((current.kind === 'missing' ? null : current.raw) !== plan.original) {
      return { ok: false, reason: `${plan.path} changed after the preview. Run the command again to use the current configuration.` };
    }
    renameSync(tmpPath, plan.path);
    created = false;
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `Could not write ${plan.path}: ${(error as Error).message}` };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* Best-effort descriptor close. */ }
    }
    if (created) {
      try { unlinkSync(tmpPath); } catch { /* Best-effort temp cleanup. */ }
    }
  }
}
export function isExtraMcpClientState(state: McpClientState): state is ExtraMcpClientState {
  return isMcpOnlyClientName(state.name);
}

function sessionMcpPlan(name: 'pi' | 'omp'): ConfigPlan {
  return {
    kind: 'manual', steps: [name === 'omp' ? SESSION_SETUP.omp
      : 'Pi has no native MCP configuration. Use the bundled `straddle` CLI or manage servers with a Pi MCP extension.']
  };
}

function antigravityMcpAddPlan(state: ClientState, env?: NodeJS.ProcessEnv): ConfigPlan {
  // An older plugin copy may declare servers agy can't load, so only a copy that matches the bundle makes registration redundant.
  if (state.plugin.verified) return { kind: 'nothing', note: 'The Straddle plugin already declares both MCP servers in Google Antigravity CLI.' };
  if (state.mcpServers.state !== 'known') return { kind: 'manual', steps: [`I could not verify the current entries. Check \`agy mcp list\` before retrying \`${wizardCmd('mcp add --client antigravity', { env })}\`.`] };
  const { servers } = state.mcpServers;
  const foreign = STRADDLE_MCP_NAMES.filter(name => servers[name].state === 'foreign');
  if (foreign.length) return { kind: 'manual', steps: [`Check ${foreign.join(' and ')} in \`agy mcp list\`. I won't overwrite unverified entries.`] };
  const commands = STRADDLE_MCP_NAMES.filter(name => servers[name].state === 'missing')
    .map(name => ({ bin: 'agy', args: ['mcp', 'add', name, STRADDLE_MCP_URLS[name]] }));
  return commands.length ? { kind: 'commands', commands, note: 'Adds only missing Straddle servers to Google Antigravity CLI.' }
    : { kind: 'nothing', note: 'Google Antigravity CLI already has both Straddle servers.' };
}

export function mcpAddPlan(state: McpClientState, env?: NodeJS.ProcessEnv): McpConfigPlan {
  if (isExtraMcpClientState(state) || state.name === 'opencode') return fileMcpAddPlan(state);
  if (state.name === 'pi' || state.name === 'omp') return sessionMcpPlan(state.name);
  if (state.name === 'antigravity') return antigravityMcpAddPlan(state, env);
  if (state.name === 'cursor') {
    return {
      kind: 'manual',
      steps: [
        "I don't configure Cursor's MCP servers. Add these in Cursor (Settings > MCP), or merge them into ~/.cursor/mcp.json (Cursor prompts for OAuth sign-in when straddle-api connects):",
        JSON.stringify({ mcpServers: { 'straddle-api': { url: API_MCP_URL }, 'straddle-docs': { url: DOCS_MCP_URL } } }, null, 2),
        `Guide: ${CONNECT_MCP_GUIDE}`,
      ],
    };
  }
  if (state.plugin.state === 'installed') {
    return { kind: 'nothing', note: `The Straddle plugin already declares straddle-api and straddle-docs in ${state.label}. Nothing to add.` };
  }
  if (state.mcpServers.state !== 'known') {
    const source = state.name === 'claude' ? '~/.claude.json' : '`codex mcp list`';
    return {
      kind: 'manual',
      steps: [`I could not verify the current entries (${state.mcpServers.reason}). Check ${source} before retrying \`${wizardCmd(`mcp add --client ${state.name}`, { env })}\`.`],
    };
  }
  const client = state.name;
  const { servers } = state.mcpServers;
  const missing = STRADDLE_MCP_NAMES.filter((name) => servers[name].state === 'missing');
  const owned = STRADDLE_MCP_NAMES.filter((name) => servers[name].state === 'owned');
  const foreign = STRADDLE_MCP_NAMES.filter((name) => servers[name].state === 'foreign');
  if (!missing.length) {
    if (foreign.length) {
      return {
        kind: 'manual',
        steps: [
          ...foreign.map((name) => foreignMcpLine(client, name, servers[name].state === 'foreign' ? servers[name].url : null)),
          ...(owned.length ? [`Left existing ${owned.join(' and ')} untouched.`] : []),
        ],
      };
    }
    return { kind: 'nothing', note: `${state.label} already has straddle-api and straddle-docs configured. Left existing entries untouched.` };
  }
  const commands: Command[] = missing.map((name) => client === 'claude'
    ? { bin: 'claude', args: ['mcp', 'add', '--transport', 'http', '-s', 'user', name, STRADDLE_MCP_URLS[name]], already: /already exists/ }
    : { bin: 'codex', args: ['mcp', 'add', name, '--url', STRADDLE_MCP_URLS[name]], showSignIn: true });
  const notes: string[] = [];
  if (client === 'claude') notes.push('User scope.');
  if (missing.includes('straddle-api')) notes.push(`straddle-api uses OAuth; ${state.label} prompts you to sign in when it connects.`);
  if (owned.length) notes.push(`Left existing ${owned.join(' and ')} untouched.`);
  notes.push('Other MCP servers stay as they are.');
  for (const name of foreign) {
    notes.push(foreignMcpLine(client, name, servers[name].state === 'foreign' ? servers[name].url : null));
  }
  return { kind: 'commands', commands, note: notes.join(' ') };
}

function mcpRemoveCommand(client: 'claude' | 'codex' | 'antigravity', name: StraddleMcpName): Command {
  return client === 'claude'
    ? { bin: 'claude', args: ['mcp', 'remove', '-s', 'user', name], already: /No MCP server named/ }
    : { bin: BINARY[client], args: ['mcp', 'remove', name], already: /No MCP server named/ };
}

function foreignMcpLine(client: 'claude' | 'codex' | 'antigravity', name: StraddleMcpName, url: string | null): string {
  const target = url ? `points to ${url}` : 'is not configured with Straddle\'s URL';
  return `${name} ${target} (expected ${STRADDLE_MCP_URLS[name]}). I left it untouched; remove it manually with \`${displayCommand(mcpRemoveCommand(client, name))}\` if desired.`;
}

export function mcpRemovePlan(state: McpClientState, env?: NodeJS.ProcessEnv): McpConfigPlan {
  if (isExtraMcpClientState(state) || state.name === 'opencode') return fileMcpRemovePlan(state);
  if (state.name === 'pi' || state.name === 'omp') return sessionMcpPlan(state.name);
  if (state.name === 'antigravity' && state.plugin.verified) {
    return { kind: 'nothing', note: `The Straddle plugin manages these servers. Use \`${wizardCommandPrefix({ env })} remove --client antigravity\` to remove the plugin.` };
  }
  if (state.name === 'cursor') return { kind: 'manual', steps: ['Remove straddle-api and straddle-docs in Cursor (Settings > MCP) or from ~/.cursor/mcp.json.'] };
  const client = state.name;
  if (state.mcpServers.state === 'unverified') {
    return {
      kind: 'manual',
      steps: [
        `I couldn't inspect ${state.label}'s configured MCP servers (${state.mcpServers.reason}), so I can't confirm which entries point to Straddle. I won't remove them automatically.`,
        'Check your MCP configuration and remove any Straddle-owned entries manually:',
        ...STRADDLE_MCP_NAMES.map((name) => `  ${displayCommand(mcpRemoveCommand(client, name))}`),
      ],
    };
  }
  const owned: StraddleMcpName[] = [];
  const foreign: Array<{ name: StraddleMcpName; url: string | null }> = [];
  for (const name of STRADDLE_MCP_NAMES) {
    const entry = state.mcpServers.servers[name];
    if (entry.state === 'owned') owned.push(name);
    else if (entry.state === 'foreign') foreign.push({ name, url: entry.url });
  }
  if (!owned.length && !foreign.length) {
    return { kind: 'nothing', note: `No client-level Straddle MCP servers are registered in ${state.label}. Nothing to remove.` };
  }
  if (!owned.length) {
    return {
      kind: 'manual',
      steps: foreign.map(({ name, url }) => foreignMcpLine(client, name, url)),
    };
  }
  const baseNote = client === 'claude'
    ? `Removes only the client-level Straddle servers. Servers the Straddle plugin declares go with \`${wizardCommandPrefix({ env })} remove\`.`
    : 'Removes only the client-level Straddle servers.';
  const preservedNote = foreign.map(({ name, url }) => foreignMcpLine(client, name, url)).join(' ');
  return {
    kind: 'commands',
    commands: owned.map((name) => mcpRemoveCommand(client, name)),
    note: preservedNote ? `${baseNote} ${preservedNote}` : baseNote,
  };
}

export const MANAGED_MCP_CLIENTS = ['claude', 'codex', 'opencode', 'omp'] as const;
export type ManagedMcpClientName = (typeof MANAGED_MCP_CLIENTS)[number];
export const OMP_MANAGED_API_MCP_NAME = 'straddle-api-managed';
const OMP_PLUGIN_NAME = 'straddle-managed-mcp';
const OMP_MANAGED_MCP_SERVERS = `${OMP_PLUGIN_NAME}:${OMP_MANAGED_API_MCP_NAME},${OMP_PLUGIN_NAME}:straddle-docs`;

export function supportsClientManagedMcp(client: ClientName): client is ManagedMcpClientName {
  return (MANAGED_MCP_CLIENTS as readonly string[]).includes(client);
}

export interface ManagedMcpServer {
  command: string;
  args: string[];
  environment: 'sandbox' | 'production';
}

export function managedMcpServer(
  command: string,
  configPath: string,
  environment: 'sandbox' | 'production',
): ManagedMcpServer {
  return {
    command,
    args: ['mcp', 'stdio', '--config', configPath, ...(environment === 'production' ? ['--env', 'production'] : [])],
    environment,
  };
}

export function managedMcpReadiness(client: ClientName, mcp?: ManagedMcpServer): string {
  if (client === 'cursor') return 'Hosted OAuth / CLI on PATH (Cursor cannot override stdio MCP per session)';
  if (client === 'antigravity') return 'Hosted OAuth (this client has no per-session MCP)';
  if (client === 'pi') return 'CLI on PATH (this client has no native MCP)';
  if (mcp) {
    const envLabel = mcp.environment === 'production' ? 'Production, read-only' : 'Sandbox';
    return `Managed by Wizard (straddle mcp stdio, ${envLabel})`;
  }
  return 'Hosted OAuth';
}

export interface LaunchRequest {
  client: ClientName;
  skill: string;
  repo: string;
  context: string;
  settingsPath: string;
  // The verified bundle directory.
  pluginDir: string;
  // The native session to reopen, or null for a new one.
  resume: string | null;
  sessionId?: string | null;
  env?: NodeJS.ProcessEnv;
  mcp?: ManagedMcpServer;
  // Precomputed per-session Codex `-c mcp_servers=...` args from `codexManagedMcp()`.
  codexMcpConfig?: readonly string[];
  // Per-run private temp plugin dir for OMP stdio MCP (`writeManagedMcpPluginDir`).
  mcpPluginDir?: string;
}

function claudeMcpConfig(mcp: ManagedMcpServer): string {
  return JSON.stringify({
    mcpServers: {
      'straddle-api': { type: 'stdio', command: mcp.command, args: mcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  });
}

function codexStdioServer(mcp: ManagedMcpServer): string {
  return `{command=${JSON.stringify(mcp.command)},args=[${mcp.args.map((arg) => JSON.stringify(arg)).join(',')}],enabled=true}`;
}

export function writeManagedMcpPluginDir(runDir: string, client: 'omp', mcp: ManagedMcpServer, bundle: string): string {
  const dir = join(runDir, `${client}-mcp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Load one plugin: a second one would leave the bundle's hosted API active alongside stdio.
  for (const entry of RUNTIME_CONTENT_DIRS) {
    const source = resolve(bundle, entry);
    if (existsSync(source)) symlinkSync(source, join(dir, entry), 'junction');
  }
  const mcpConfig = JSON.stringify({
    mcpServers: {
      [OMP_MANAGED_API_MCP_NAME]: { command: mcp.command, args: mcp.args },
      'straddle-docs': { type: 'http', url: DOCS_MCP_URL },
    },
  }, null, 2);
  writeFileSync(join(dir, 'mcp.json'), `${mcpConfig}\n`, { mode: 0o600, flag: 'wx' });
  // OMP discovers --plugin-dir servers through the manifest and qualifies each name with the plugin name.
  const manifestDir = join(dir, '.claude-plugin');
  mkdirSync(manifestDir, { mode: 0o700 });
  writeFileSync(join(manifestDir, 'plugin.json'), `${JSON.stringify({
    name: OMP_PLUGIN_NAME,
    mcpServers: './mcp.json',
    version: '0.1.0',
    description: 'Wizard-managed Straddle API stdio MCP',
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return dir;
}

// The first message for the agent: the skill's start on the first line, then the context on its own lines, so its
// `Straddle Wizard program:` line begins a line, as wizard-program.md says. Everything the skill does comes from the
// versioned bundle. Auto passes it on the command line; Manual prints it to paste.
function startPrompt(client: ClientName | null, skill: string, context: string): string {
  return [client === 'claude' ? `/straddle:${skill}` : `Use the ${skill} skill.`, context].filter(Boolean).join('\n');
}

function openCodeConfig(req: Pick<LaunchRequest, 'pluginDir' | 'env' | 'mcp'>): string {
  const parsed = parseJson(req.env?.OPENCODE_CONFIG_CONTENT ?? '');
  const config = isPlainObject(parsed) ? parsed : {};
  const skills = isPlainObject(config.skills) ? config.skills : {};
  const paths = Array.isArray(skills.paths) ? skills.paths : [];
  const mcp = isPlainObject(config.mcp) ? config.mcp : {};
  const apiServer = req.mcp
    ? { type: 'local', command: [req.mcp.command, ...req.mcp.args], enabled: true }
    : Object.hasOwn(mcp, 'straddle-api')
      ? mcp['straddle-api']
      : MCP_SERVER_TEMPLATES.opencode['straddle-api'];
  return JSON.stringify({
    ...config,
    skills: { ...skills, paths: [...new Set([...paths, join(req.pluginDir, 'skills')])] },
    mcp: { ...mcp, 'straddle-api': apiServer, 'straddle-docs': MCP_SERVER_TEMPLATES.opencode['straddle-docs'] },
  });
}

// The agent runs with the developer's own settings, permission mode, sandbox and approval policy; the Wizard never
// changes them. Claude Code merges `--settings` with them and adds its hooks to theirs. cursor-agent gets no --force,
// --sandbox, --approve-mcps or --trust, so its own approval mode and workspace trust apply.
export function launchCommand(req: LaunchRequest): Command {
  return agentCommand(req, startPrompt(req.client, req.skill, req.context));
}

export type AgentRequest = Omit<LaunchRequest, 'skill' | 'context' | 'settingsPath'> & { settingsPath?: string };

export function agentCommand(req: AgentRequest, prompt: string): Command {
  if (req.client === 'claude') {
    return {
      bin: 'claude',
      args: [
        ...(req.mcp ? ['--strict-mcp-config', '--mcp-config', claudeMcpConfig(req.mcp)] : []),
        ...(req.settingsPath ? ['--settings', req.settingsPath] : []),
        '--plugin-dir', req.pluginDir,
        ...(req.resume ? ['--resume', req.resume] : []),
        prompt,
      ],
    };
  }
  if (req.client === 'cursor') {
    return {
      bin: 'cursor-agent',
      args: [
        '--workspace', req.repo,
        '--plugin-dir', req.pluginDir,
        ...(req.resume ? [`--resume=${req.resume}`] : []),
        prompt,
      ],
    };
  }
  if (req.client === 'opencode') {
    return {
      bin: 'opencode', args: [req.repo, ...(req.resume ? ['--session', req.resume] : []), '--prompt', prompt],
      env: { OPENCODE_CONFIG_CONTENT: openCodeConfig(req) },
    };
  }
  if (req.client === 'pi' || req.client === 'omp') {
    const id = req.resume ?? req.sessionId;
    const plugin = req.client === 'omp'
      ? [
        '--cwd', req.repo,
        '--plugin-dir', req.mcpPluginDir ?? req.pluginDir,
        ...(req.mcpPluginDir ? ['--only-mcp', OMP_MANAGED_MCP_SERVERS] : []),
      ]
      : [];
    return { bin: req.client, args: [...plugin, '--skill', join(req.pluginDir, 'skills'), ...(id ? ['--session-id', id] : []), '--', prompt] };
  }
  if (req.client === 'antigravity') return { bin: 'agy', args: [...(req.resume ? ['--resume', req.resume] : []), '-i', prompt] };
  const codexConfig = req.codexMcpConfig ?? (req.mcp ? ['-c', `mcp_servers={"straddle-api"=${codexStdioServer(req.mcp)}}`] : []);
  return { bin: 'codex', args: [...codexConfig, ...(req.resume ? ['resume'] : []), '-C', req.repo, ...(req.resume ? [req.resume] : []), prompt] };
}

const OPENCODE_PREAMBLE_LINE = /^\[opencode-exe-dev\]\s+(?:configured|local)$/;

export type OpenCodeSessionSnapshot =
  | { available: true; ids: ReadonlySet<string> }
  | { available: false };

function parseOpenCodeSessions(stdout: string, repo: string): OpenCodeSessionSnapshot {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return { available: true, ids: new Set() };
  const start = clean.search(/^\s*\[\s*(?:\{|\])/m);
  if (start < 0) {
    const lines = clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines.every((line) => OPENCODE_PREAMBLE_LINE.test(line))
      ? { available: true, ids: new Set() }
      : { available: false };
  }
  const entries = parseJson(clean.slice(start));
  if (!Array.isArray(entries)) return { available: false };
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = text(field(entry, 'id'));
    const dir = text(field(entry, 'directory'));
    if (!id || !SESSION_ID.test(id) || !dir || !samePath(dir, repo)) continue;
    ids.add(id);
  }
  return { available: true, ids };
}

export function listOpenCodeSessions(env: NodeJS.ProcessEnv, repo: string): OpenCodeSessionSnapshot {
  const dir = resolve(repo);
  const list = native('opencode', ['session', 'list', '--format', 'json', '-n', '50'], env, { cwd: dir });
  if (list.status !== 0) return { available: false };
  return parseOpenCodeSessions(list.stdout, dir);
}

export function findOpenCodeSession(
  env: NodeJS.ProcessEnv,
  repo: string,
  resumed: string | null,
  before: OpenCodeSessionSnapshot,
): string | null {
  if (resumed !== null) return SESSION_ID.test(resumed) ? resumed : null;
  if (!before.available) return null;
  const after = listOpenCodeSessions(env, repo);
  if (!after.available) return null;
  let fresh: string | null = null;
  for (const id of after.ids) {
    if (before.ids.has(id)) continue;
    if (fresh) return null;
    fresh = id;
  }
  return fresh;
}

export function listAntigravityConversations(env: NodeJS.ProcessEnv): Set<string> {
  const list = native('agy', ['conversations', 'list', '--sort', 'age', '--limit', '0'], env);
  const ids = new Set<string>();
  if (list.status !== 0) return Object.assign(ids, { unavailable: true });
  for (const line of stripAnsi(list.stdout).split(/\r?\n/)) {
    const id = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i.exec(line)?.[0];
    if (id) ids.add(id);
  }
  return ids;
}

// `agy conversations list` spans every project, so with two new conversations the launched one is unknown.
export function findAntigravityConversation(env: NodeJS.ProcessEnv, resumed: string | null, before: ReadonlySet<string>): string | null {
  if (resumed && SESSION_ID.test(resumed)) return resumed;
  if ('unavailable' in before) return null;
  let fresh: string | null = null;
  for (const id of listAntigravityConversations(env)) {
    if (before.has(id)) continue;
    if (fresh) return null;
    fresh = id;
  }
  return fresh;
}

export const ASK_DOCS_TOOL = 'mcp__straddle-docs__search-documentation';

export const CLAUDE_ASK_REQUIRED_FLAGS = [
  '--no-session-persistence',
  '--restricted',
  '--setting-sources',
  '--strict-mcp-config',
  '--mcp-config',
  '--tools',
  '--disable-slash-commands',
  '--permission-mode',
  '--permission-prompts',
  '--allowedTools',
  '--settings',
  '--output-format',
  '--include-partial-messages',
] as const;

export const CODEX_ASK_REQUIRED_FLAGS = [
  '--sandbox',
  '--config',
  '--disable',
  '--cd',
  '--skip-git-repo-check',
  '--ephemeral',
  '--json',
] as const;

export const ASK_HELP_ARGS: Record<AskClientName, readonly string[]> = {
  claude: ['--help'],
  codex: ['exec', '--help'],
};

const CLAUDE_ASK_DENY = [
  'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
  'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Skill', 'mcp__straddle-api__*',
] as const;

export function hasRequiredAskFlags(client: AskClientName, helpText: string): boolean {
  const hasFlag = (flag: string) => new RegExp(`(?:^|[\\s,])${flag}(?=$|[\\s,=<>\\[])`, 'm').test(helpText);
  if (client === 'claude') {
    return CLAUDE_ASK_REQUIRED_FLAGS.every(hasFlag)
      && /(?:^|[\s,])--append-system-prompt(?:-file|\[-file\])(?=$|[\s,=<>])/m.test(helpText);
  }
  if (client === 'codex') {
    return CODEX_ASK_REQUIRED_FLAGS.every(hasFlag);
  }
  return false;
}

export interface AskCommand extends Command {
  stdin?: string;
}

export type AskCommandRequest =
  | { client: 'claude'; question: string; instructions: string; configDir: string }
  | { client: 'codex'; question: string; instructions: string; workDir: string; codexConfig: readonly string[]; docsServer?: string };

export function askCommand(req: AskCommandRequest): AskCommand {
  if (req.client === 'codex') {
    const server = req.docsServer ?? 'straddle-docs';
    const stdin = [
      req.instructions,
      '',
      `Before answering, call the public ${server} MCP search-documentation tool using the narrow terms from topic-routing.md to verify public docs passages alongside any supplied Best Practices excerpts. Return only Wizard [[verbatim passage]] lines or the listed handoff markers, with no prose or preamble outside the brackets. When quoting a list, include its lead-in and all preceding items inside one [[...]] block. Do not run shell commands, read files, or access a project or account.`,
      req.question,
    ].join('\n');
    return {
      bin: BINARY.codex,
      args: [
        'exec',
        '--sandbox', 'read-only',
        '-c', 'approval_policy="never"',
        '-c', 'web_search="disabled"',
        '--disable', 'apps',
        '--disable', 'hooks',
        ...req.codexConfig,
        '--skip-git-repo-check',
        '--ephemeral',
        '--json',
        '-C', req.workDir,
        '-',
      ],
      stdin,
    };
  }
  const { client, question, instructions, configDir } = req;
  const mcp = join(configDir, 'mcp.json');
  const settings = join(configDir, 'settings.json');
  const instructionsFile = join(configDir, 'ask-instructions.md');
  const allow = [ASK_DOCS_TOOL];
  writeFileSync(mcp, JSON.stringify({ mcpServers: { 'straddle-docs': { type: 'http', url: DOCS_MCP_URL } } }), { mode: 0o600, flag: 'wx' });
  writeFileSync(settings, JSON.stringify({
    disableAllHooks: true,
    permissions: { allow, deny: [...CLAUDE_ASK_DENY], disableBypassPermissionsMode: 'disable' },
  }), { mode: 0o600, flag: 'wx' });
  writeFileSync(instructionsFile, instructions, { mode: 0o600, flag: 'wx' });
  const prompt = [
    'Return only Wizard [[verbatim passage]] lines or the listed handoff markers. No prose outside the brackets. Use only the supplied skill instructions, supplied Best Practices excerpts, and public straddle-docs MCP. Do not access a project, local files, or an account.',
    question,
  ].join('\n');
  return {
    bin: BINARY[client],
    args: [
      '-p', '--no-session-persistence', '--restricted', '--setting-sources', '',
      '--strict-mcp-config', '--mcp-config', mcp,
      '--tools', '', '--disable-slash-commands',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--allowedTools', allow.join(','), '--settings', settings,
      '--append-system-prompt-file', instructionsFile,
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      prompt,
    ],
  };
}

// The payment review uses a fresh review process only: a new session (no
// resume) with the review skill alone, read-only through that process's own flags or settings file. The developer's
// settings files and the original integration session are never touched (skills wizard-program.md, Payment review).
// Claude Code: `--restricted` ignores the developer's user, project and local settings files (so none of their hooks,
// allow rules or tools apply) and `--strict-mcp-config` every MCP server; `--tools` leaves only Read, Glob, Grep and
// Skill, so there is no shell to write or reach the network with (its sandbox still left a temp directory writable);
// `--add-dir` lets those read tools open the skill's own files in the bundle.
// The Wizard computes the scope and hashes beforehand (`writeReviewScope`). The model's own provider connection is the
// client's, not a tool, so it still works. Codex: the read-only sandbox (no writes, no network for commands), which a
// `--sandbox` flag applies over any profile in the developer's config, with no approval prompt, web search, apps and
// hooks off, and every MCP server the developer configured disabled for this process only (`codexMcpOff`).
export function reviewCommand(req: { client: ClientName; repo: string; settingsPath: string; pluginDir: string; line: string; codexConfig: readonly string[]; nonInteractive?: boolean }): Command | null {
  const prompt = startPrompt(req.client, 'straddle-payment-review', req.line);
  if (req.client === 'claude') {
    return {
      bin: 'claude',
      args: [
        ...(req.nonInteractive ? ['-p'] : []),
        '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill',
        '--add-dir', req.pluginDir, '--settings', req.settingsPath, '--plugin-dir', req.pluginDir, prompt,
      ],
    };
  }
  if (req.client === 'codex') {
    if (req.nonInteractive) {
      return {
        bin: 'codex',
        args: ['exec', '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'hooks', ...req.codexConfig, '-C', req.repo, prompt],
      };
    }
    return { bin: 'codex', args: ['--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'hooks', ...req.codexConfig, '-C', req.repo, prompt] };
  }
  return null;
}

// Codex merges a `-c mcp_servers=...` override into the configured servers, so an empty table disables nothing. This
// asks Codex itself which servers it would start here, sets each one `enabled = false` in one process-only override
// (an inline table, since a dotted `-c` path can't name a server whose name holds a dot), and asks again with it: any
// server still enabled, or a listing that fails, means no review. A server a plugin provides (the Straddle plugin's
// straddle-api and straddle-docs) has no config entry to merge into, and Codex rejects an override without a transport,
// so supply an inert transport of the same kind. Never copy credentials from a URL or command into argv.
interface CodexMcpEntry {
  name: string | undefined;
  enabled: unknown;
  url: string | undefined;
  command: string | undefined;
  args: string[] | undefined;
  hasExtraTransportConfig: boolean;
}

function disabledCodexServer(server: CodexMcpEntry): string {
  const transport = server.url ? 'url="https://disabled.invalid"' : 'command="false"';
  return `${JSON.stringify(server.name)}={${transport},enabled=false}`;
}

function hasNonEmptyConfig(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function parseCodexMcpList(stdout: string): CodexMcpEntry[] | null {
  const servers = parseJson(stdout);
  if (!Array.isArray(servers)) return null;
  return servers.map((s) => {
    const transport = field(s, 'transport');
    const url = text(field(transport, 'url'));
    const command = text(field(transport, 'command'));
    const rawArgs = field(transport, 'args');
    const args = Array.isArray(rawArgs) && rawArgs.every((item) => typeof item === 'string') ? rawArgs : undefined;
    const hasExtraTransportConfig = typeof transport === 'object' && transport !== null
      && Object.entries(transport as Record<string, unknown>).some(([key, value]) => key !== 'type' && key !== 'url' && hasNonEmptyConfig(value));
    return {
      name: text(field(s, 'name')),
      enabled: field(s, 'enabled'),
      url,
      command,
      args,
      hasExtraTransportConfig,
    };
  });
}

export function codexMcpOff(repo: string, env: NodeJS.ProcessEnv): { ok: true; config: string[] } | { ok: false; reason: string } {
  const safe = safeSubprocessEnv(env, { cwd: repo });
  const codex = resolveExecutable('codex', safe, { cwd: repo });
  if (!codex) return { ok: false, reason: "Codex couldn't list its MCP servers, so I can't turn them off for the review" };
  const list = (config: string[]) => {
    let command;
    try {
      command = prepareCommand(codex, [...config, 'mcp', 'list', '--json'], safe);
    } catch {
      return null;
    }
    const r = spawnSync(command.bin, command.args, { ...command.options, cwd: repo, encoding: 'utf8', timeout: 30_000 });
    return r.status === 0 ? parseCodexMcpList(r.stdout) : null;
  };
  const servers = list([]);
  if (!servers || servers.some((s) => !s.name || (!s.url && !s.command))) return { ok: false, reason: "Codex couldn't list its MCP servers, so I can't turn them off for the review" };
  if (!servers.length) return { ok: true, config: [] };
  const config = ['-c', `mcp_servers={${servers.map(disabledCodexServer).join(',')}}`];
  const after = list(config);
  const left = after ? after.filter((s) => s.enabled !== false).map((s) => s.name) : null;
  if (!left || left.length) return { ok: false, reason: `Codex would still start MCP server${left?.length === 1 ? '' : 's'} ${left?.join(', ') ?? '(unlisted)'} in the review` };
  return { ok: true, config };
}

export type CodexAskMcpResult =
  | { ok: true; config: string[]; docsServer: string }
  | { ok: false; reason: string }
  | { ok: false; interrupted: true };

function pickCodexDocsServer(servers: readonly CodexMcpEntry[]): string {
  const existing = servers.find((s) => s.name === 'straddle-docs');
  if (!existing || (existing.url !== undefined && existing.command === undefined && !existing.hasExtraTransportConfig)) {
    return 'straddle-docs';
  }
  const names = new Set(servers.map((s) => s.name));
  if (!names.has('straddle-ask-docs')) return 'straddle-ask-docs';
  for (let i = 1; ; i++) {
    const candidate = `straddle-ask-docs-${i}`;
    if (!names.has(candidate)) return candidate;
  }
}

export async function codexAskMcp(
  dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, bin?: string,
): Promise<CodexAskMcpResult> {
  if (signal?.aborted) return { ok: false, interrupted: true };
  const safe = safeSubprocessEnv(env, { cwd: dir });
  const codex = bin ?? resolveExecutable('codex', safe, { cwd: dir });
  if (!codex) return { ok: false, reason: "Codex couldn't list its MCP servers, so Wizard could not isolate Ask to the public Docs MCP." };
  const list = async (config: string[]) => {
    const r = await runProbe(codex, [...config, 'mcp', 'list', '--json'], safe, 30_000, dir, process.platform, signal);
    if (signal?.aborted) return 'interrupted' as const;
    return r.status === 0 ? parseCodexMcpList(r.stdout) : null;
  };
  const servers = await list([]);
  if (servers === 'interrupted') return { ok: false, interrupted: true };
  if (!servers || servers.some((s) => !s.name || (!s.url && !s.command))) {
    return { ok: false, reason: "Codex couldn't list its MCP servers, so Wizard could not isolate Ask to the public Docs MCP." };
  }
  const docsServer = pickCodexDocsServer(servers);
  const entries = [
    ...servers.filter((s) => s.name !== docsServer).map(disabledCodexServer),
    `${JSON.stringify(docsServer)}={url=${JSON.stringify(DOCS_MCP_URL)},enabled=true}`,
  ];
  const config = ['-c', 'features.plugins=false', '-c', `mcp_servers={${entries.join(',')}}`];
  const after = await list(config);
  if (after === 'interrupted') return { ok: false, interrupted: true };
  if (!after) return { ok: false, reason: "Codex couldn't verify its MCP server overrides, so Wizard did not start Ask." };
  const enabled = after.filter((s) => s.enabled !== false);
  const active = enabled.length === 1 ? enabled[0] : undefined;
  if (!active || active.name !== docsServer || active.url !== DOCS_MCP_URL || active.command !== undefined || active.hasExtraTransportConfig) {
    const unexpected = enabled.filter((s) => s.name !== docsServer).map((s) => s.name ?? '(unlisted)');
    if (unexpected.length) {
      return { ok: false, reason: `Codex would still start MCP server${unexpected.length === 1 ? '' : 's'} ${unexpected.join(', ')} during Ask.` };
    }
    return { ok: false, reason: 'Codex did not apply the public Docs MCP override cleanly, so Wizard did not start Ask.' };
  }
  return { ok: true, config, docsServer };
}

function pickCodexManagedApiServer(servers: readonly CodexMcpEntry[]): { serverName: string; conflictingUrl?: CodexMcpEntry } {
  const existing = servers.find((s) => s.name === 'straddle-api');
  if (!existing || existing.url === undefined) {
    return { serverName: 'straddle-api' };
  }
  const names = new Set(servers.map((s) => s.name));
  if (!names.has('straddle-api-managed')) return { serverName: 'straddle-api-managed', conflictingUrl: existing };
  for (let i = 1; ; i++) {
    const candidate = `straddle-api-managed-${i}`;
    if (!names.has(candidate)) return { serverName: candidate, conflictingUrl: existing };
  }
}

export type CodexManagedMcpResult =
  | { ok: true; config: string[]; serverName: string }
  | { ok: false; reason: string };

// Codex merges `-c mcp_servers=...` into user config and rejects switching an existing `url` server to `command`
// ("url is not supported for stdio"). Disable the URL entry and give stdio a separate name.
export function codexManagedMcp(
  repo: string,
  env: NodeJS.ProcessEnv,
  mcp: ManagedMcpServer,
  bin?: string,
): CodexManagedMcpResult {
  const safe = safeSubprocessEnv(env, { cwd: repo });
  const codex = bin ?? resolveExecutable('codex', safe, { cwd: repo });
  if (!codex) return { ok: false, reason: "Codex couldn't list its MCP servers for Wizard-managed MCP." };
  const list = (config: string[]) => {
    let command;
    try {
      command = prepareCommand(codex, [...config, 'mcp', 'list', '--json'], safe);
    } catch {
      return null;
    }
    const r = spawnSync(command.bin, command.args, { ...command.options, cwd: repo, encoding: 'utf8', timeout: 30_000 });
    return r.status === 0 ? parseCodexMcpList(r.stdout) : null;
  };
  const servers = list([]);
  if (!servers || servers.some((s) => !s.name || (!s.url && !s.command))) {
    return { ok: false, reason: "Codex couldn't list its MCP servers for Wizard-managed MCP." };
  }
  const { serverName, conflictingUrl } = pickCodexManagedApiServer(servers);
  const entries = [
    ...(conflictingUrl ? [disabledCodexServer(conflictingUrl)] : []),
    `${JSON.stringify(serverName)}=${codexStdioServer(mcp)}`,
  ];
  const config = ['-c', `mcp_servers={${entries.join(',')}}`];
  const after = list(config);
  if (!after) return { ok: false, reason: "Codex couldn't verify its managed MCP server override." };
  if (conflictingUrl) {
    const disabled = after.find((s) => s.name === conflictingUrl.name);
    if (!disabled || disabled.enabled !== false) {
      return { ok: false, reason: 'Codex kept the conflicting hosted straddle-api MCP server enabled.' };
    }
  }
  const active = after.find((s) => s.name === serverName);
  const argsMatch = active?.args !== undefined
    && active.args.length === mcp.args.length
    && active.args.every((arg, i) => arg === mcp.args[i]);
  if (!active || active.enabled === false || active.command !== mcp.command || active.url !== undefined || !argsMatch) {
    return { ok: false, reason: 'Codex did not register the Wizard-managed straddle-api stdio server cleanly.' };
  }
  return { ok: true, config, serverName };
}

export function reviewSettings(hooks: Record<string, unknown>): Record<string, unknown> {
  return {
    permissions: {
      deny: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'mcp__*', 'Agent'],
      disableBypassPermissionsMode: 'disable',
    },
    hooks,
  };
}

export function claudeCommandHook(argv: string[], platform: NodeJS.Platform = process.platform) {
  const command = shellCommand(argv, platform);
  // PowerShell exits 1 for any failed native command; the hook's own code (2 blocks the tool call) must reach Claude.
  return [platform === 'win32' ? { type: 'command', shell: 'powershell', command: `${command}\nexit $LASTEXITCODE` } : { type: 'command', command }];
}

// Manual mode: what the developer pastes into their own agent and the few steps around it. The Wizard starts no process.
export interface Handoff {
  prompt: string;
  steps: string[];
}

// The command that puts a directory first on PATH, in the shell the developer has: PowerShell on Windows (a
// single-quoted literal, so nothing in the path expands), a POSIX shell elsewhere.
function prependPath(dir: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `$env:Path = '${dir.replace(/'/g, "''")};' + $env:Path` : `export PATH=${shellQuote(dir)}:$PATH`;
}

// `cliDir`: the bundled Straddle CLI's directory, which the developer puts first on PATH themselves, since I start nothing.
// `sandbox`: the session relies on a Sandbox selection made in Wizard. The skills count only an explicit selection in
// the agent's own environment, and Wizard's process environment never reaches a session it doesn't start.
type HandoffSetup = { client: ClientName | null; cliDir: string | null; platform: NodeJS.Platform; sandbox?: boolean; env?: NodeJS.ProcessEnv };

function agentSetup(req: HandoffSetup): string {
  const prefix = wizardCommandPrefix({ env: req.env });
  const install = req.client === 'cursor' ? `Import ${SKILLS_REPOSITORY_URL} as a team marketplace and install the Straddle plugin.`
    : req.client === 'claude' || req.client === 'codex' ? `Install the Straddle plugin with \`${prefix} install --client ${req.client}\` if needed.`
      : req.client === 'antigravity' ? `Use \`${prefix} install --client antigravity\` for \`agy\`. For the desktop app, use the portable skills from ${PORTABLE_SKILLS_URL}.`
        : `If needed, install the portable Straddle skills from ${PORTABLE_SKILLS_URL}.`;
  const shell = req.platform === 'win32' ? 'PowerShell' : 'a shell';
  const path = req.cliDir ? ` Start it from ${shell} where you ran \`${prependPath(req.cliDir, req.platform)}\`, so the skills' \`straddle\` commands use the Wizard's Straddle CLI.` : '';
  const select = req.sandbox ? ` Run \`${req.platform === 'win32' ? "$env:STRADDLE_ENVIRONMENT = 'sandbox'" : 'export STRADDLE_ENVIRONMENT=sandbox'}\` in the shell that starts it. The skills refuse Straddle requests until their environment selects Sandbox.` : '';
  return `${install}${path}${select}`;
}

export function oneShotHandoff(req: HandoffSetup & { dir: string; prompt: string }): Handoff {
  const label = req.client ? CLIENT_LABEL[req.client] : 'your coding agent';
  const cd = req.platform === 'win32' ? `cd '${req.dir.replace(/'/g, "''")}'` : `cd ${shellQuote(req.dir)}`;
  return {
    prompt: req.prompt,
    steps: [
      `Run \`${cd}\`, then start ${label} there. ${agentSetup(req)}`,
      'Wizard starts no process and sends nothing automatically. Paste this message in that new session:',
      'Approve or deny each Sandbox write in your agent. Copying this message never counts as approval.',
    ],
  };
}

export function manualHandoff(req: Pick<LaunchRequest, 'skill' | 'repo' | 'context'> & HandoffSetup & { preview?: boolean }): Handoff {
  const prefix = wizardCommandPrefix({ env: req.env });
  const label = req.client ? CLIENT_LABEL[req.client] : 'your coding agent';
  const oauthNote = 'An OAuth-connected agent can complete supported account reads without a local key (never report OAuth as SDK access or re-ask MCP auth when already connected). Offer gitignored Sandbox env file setup only when the next step runs the app.';
  const sessionSafety = req.client && supportsClientManagedMcp(req.client)
    ? `Your existing session does not inherit Wizard's environment, PATH, or managed MCP. Check only the access this task needs (don't require CLI, local app env file, and hosted API MCP together for unrelated tasks), and never paste or ask for an API key in chat. ${oauthNote} If this session cannot safely use hosted API MCP, use a supported Straddle CLI command or start a new Wizard-managed session with \`${prefix} resume --mode auto\`.`
    : `Your existing session does not inherit Wizard's environment, PATH, or managed MCP. Check only the access this task needs (don't require CLI, local app env file, and hosted API MCP together for unrelated tasks), and never paste or ask for an API key in chat. ${oauthNote} Use standalone OAuth, a supported Straddle CLI command, or start a new Wizard-managed session in Claude Code, Codex, OpenCode, or OMP (for example, \`${prefix} resume --client claude --mode auto\`).`;
  return {
    prompt: startPrompt(req.client, req.skill, `Selected project: ${req.repo.replace(/[\r\n]/g, ' ')}\n${redact(req.context, { prose: true })}`),
    steps: [
      `Open ${req.repo} in ${label}. ${agentSetup(req)}`,
      'Wizard starts no process and sends nothing automatically. Paste this message in your existing session:',
      'Review the visual plan in `straddle-plan-visual.html`. Approve or deny the plan, changes and each Sandbox write in your agent. Copying this message never completes a step or counts as approval.',
      sessionSafety,
      'Companion does not start automatically. Returning to Wizard is optional.',
      req.preview
        ? `To check progress, choose “I’m back: read the files”. If you printed this handoff, run \`${prefix} --preview\` in the same project and resume the saved run.`
        : `To check progress, run \`${prefix} resume\` in the same project. Wizard reads the files the skills wrote.`,
    ],
  };
}

export interface AntigravityAppDetection {
  detected: boolean;
  detail: string | null;
}

export function detectAntigravityApp(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): AntigravityAppDetection {
  const paths = [env.ANTIGRAVITY_APP_PATH];
  if (platform === 'darwin') paths.push('/Applications/Antigravity.app', join(env.HOME || homedir(), 'Applications', 'Antigravity.app'));
  const detail = paths.find(path => path && existsSync(path))
    ?? (resolveExecutable('agy', env, { platform }) ? null : resolveExecutable('antigravity', env, { platform }));
  return { detected: detail !== null, detail };
}

export type PickerClientStatus = 'ready' | 'needs-setup' | 'not-found';
export interface DetectedAgent {
  name: ClientName;
  label: string;
  status: PickerClientStatus;
  version: string | null;
  loggedIn: boolean | null;
  setupReason: string | null;
  actionsHint: string;
}
export interface PickerDetection {
  agents: DetectedAgent[];
  antigravityApp: AntigravityAppDetection;
}

const LAUNCH_ACTIONS = 'Launch agent or use existing session';

export interface BasicAgentProbe {
  name: ClientName;
  label: string;
  bin: string | null;
  launchable: boolean;
  version: string | null;
  loggedIn: boolean | null;
  timedOut: boolean;
  reason: string | null;
}

async function probeClientLogin(
  name: ClientName,
  probe: ClientProbe,
): Promise<{ loggedIn: boolean | null; timedOut: boolean }> {
  if (name === 'omp') return { loggedIn: null, timedOut: false };
  let timedOut = false;
  const tracked: ClientProbe = async (args) => {
    const result = await probe(args);
    if (result.timedOut) timedOut = true;
    return result;
  };
  const loggedIn = name === 'cursor'
    ? await cursorLoggedIn(tracked)
    : await tracked(LOGIN_ARGS[name]).then(result => clientLogin(name, result.status, result.stdout));
  return { loggedIn, timedOut };
}

function basicAgentReason(
  name: ClientName,
  bin: string,
  launchable: boolean,
  version: string | null,
  versionTimedOut: boolean,
  loggedIn: boolean | null,
  loginTimedOut: boolean,
  aborted: boolean,
): string | null {
  if (!launchable) return `Auto can't pass its multiline prompt through ${win32.basename(bin)}. Use an existing session, or install the native or npm ${CLIENT_LABEL[name]} CLI`;
  if (aborted) return 'Detection cancelled';
  if (versionTimedOut) return `${CLIENT_LABEL[name]} took too long to respond. Check ${BINARY[name]} --version`;
  if (!version) return `Check ${BINARY[name]} --version`;
  if (loginTimedOut) return `${CLIENT_LABEL[name]} sign-in check timed out. Check ${LOGIN_COMMAND[name]}`;
  if (loggedIn === false) return `Sign in with ${LOGIN_COMMAND[name]}`;
  if (loggedIn === null && (name === 'cursor' || name === 'claude' || name === 'codex')) return `Check ${LOGIN_COMMAND[name]}`;
  return null;
}

export async function probeBasicAgent(
  name: ClientName,
  safeEnv: NodeJS.ProcessEnv,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<BasicAgentProbe> {
  const label = CLIENT_LABEL[name];
  if (signal?.aborted) {
    return { name, label, bin: null, launchable: false, version: null, loggedIn: null, timedOut: false, reason: 'Detection cancelled' };
  }
  const bin = resolveExecutable(BINARY[name], safeEnv, { cwd, platform });
  if (!bin) {
    return {
      name, label, bin: null, launchable: false, version: null, loggedIn: null, timedOut: false,
      reason: `${label} isn't installed or isn't on your PATH.`,
    };
  }
  const launchable = acceptsMultilineArgs(bin, platform);
  if (!launchable) {
    return {
      name, label, bin, launchable: false, version: null, loggedIn: null, timedOut: false,
      reason: `Auto can't pass its multiline prompt through ${win32.basename(bin)}. Use an existing session, or install the native or npm ${label} CLI`,
    };
  }
  const probe = (args: string[]) => runProbe(bin, args, safeEnv, INSPECT_TIMEOUT_MS, cwd, platform, signal);
  const [versionResult, login] = await Promise.all([
    probe(['--version']),
    probeClientLogin(name, probe),
  ]);
  const version = versionResult.status === 0 ? versionFrom(versionResult.stdout) : null;
  const timedOut = versionResult.timedOut || login.timedOut;
  const reason = basicAgentReason(name, bin, launchable, version, versionResult.timedOut, login.loggedIn, login.timedOut, Boolean(signal?.aborted));
  return { name, label, bin, launchable, version, loggedIn: login.loggedIn, timedOut, reason };
}

export async function detectPickerAgents(
  env: NodeJS.ProcessEnv, repo: string, bundle: Bundle | null = null, platform: NodeJS.Platform = process.platform,
): Promise<PickerDetection> {
  const safe = safeSubprocessEnv(env, { cwd: repo, platform });
  const agents = await Promise.all(CLIENT_NAMES.map(async (name): Promise<DetectedAgent> => {
    const bin = resolveExecutable(BINARY[name], safe, { cwd: repo, platform });
    if (!bin) return {
      name, label: CLIENT_LABEL[name], status: 'not-found', version: null, loggedIn: null,
      setupReason: `${BINARY[name]} not found on PATH`, actionsHint: 'Use existing session or see setup',
    };
    const launchable = acceptsMultilineArgs(bin, platform);
    const probe = (args: string[]) => runProbe(bin, args, safe, INSPECT_TIMEOUT_MS, repo, platform);
    const [versionResult, login, list] = await Promise.all([
      probe(['--version']),
      probeClientLogin(name, probe),
      launchable && PLUGIN_LOAD_MODE[name] === 'installed' ? probe(['plugin', 'list', '--json']) : null,
    ]);
    const version = versionResult.status === 0 ? versionFrom(versionResult.stdout) : null;
    let setupReason = basicAgentReason(name, bin, launchable, version, versionResult.timedOut, login.loggedIn, login.timedOut, false);
    if (!setupReason && list) {
      const entries = list.status === 0 ? parseJson(list.stdout) : undefined;
      const plugin = name === 'codex' ? codexPlugin(entries, env, bundle) : listedPlugin(entries, bundle);
      if (bundle ? !plugin.verified : plugin.state !== 'installed') setupReason = `Install the Straddle plugin with ${wizardCmd('install', { env })} --client ${name}`;
    }
    return {
      name, label: CLIENT_LABEL[name], version, loggedIn: login.loggedIn, setupReason,
      status: setupReason ? 'needs-setup' : 'ready', actionsHint: launchable ? LAUNCH_ACTIONS : 'Use existing session or see setup',
    };
  }));
  return { agents, antigravityApp: detectAntigravityApp(safe, platform) };
}

export interface SetupCatalogEntry {
  id: ClientName | 'antigravity-app' | 'other';
  label: string;
  kind: 'cli' | 'app' | 'portable';
  summary: string;
  supportedActions: string;
  installSteps: string[];
  notes: string[];
}

const CLI_SETUP: Record<ClientName, string> = {
  claude: 'Install Claude Code from https://code.claude.com/docs/en/setup.',
  codex: 'Install Codex with `npm install -g @openai/codex`.',
  cursor: 'Install Cursor CLI from https://cursor.com/cli.',
  opencode: 'Install OpenCode with `npm install -g opencode-ai`.',
  pi: 'Install Pi with `npm install -g @mariozechner/pi-coding-agent`.',
  omp: 'Install OMP from https://github.com/can1357/oh-my-pi.',
  antigravity: 'Install Google Antigravity CLI (`agy`) from https://antigravity.google/. The desktop app is separate.',
};

export function clientSetupCatalog(env?: NodeJS.ProcessEnv): readonly SetupCatalogEntry[] {
  const install = wizardCmd('install', { env });
  return [
    ...CLIENT_NAMES.map((id): SetupCatalogEntry => ({
      id, label: CLIENT_LABEL[id], kind: 'cli', supportedActions: LAUNCH_ACTIONS,
      summary: id === 'opencode' || id === 'pi' || id === 'omp' ? SESSION_SETUP[id]
        : PLUGIN_LOAD_MODE[id] === 'installed' ? 'Wizard checks the installed Straddle plugin before launching.'
          : 'Wizard loads the Straddle plugin for this session only.',
      installSteps: [
        CLI_SETUP[id], `Sign in using ${LOGIN_COMMAND[id]}.`,
        ...(PLUGIN_LOAD_MODE[id] === 'installed' ? [`Run \`${install} --client ${id}\`.`] : []),
      ],
      notes: [EVENT_SURFACE_NOTE[id], ...(id === 'cursor' ? [CURSOR_PLUGIN_STEPS[1]!] : [])],
    })),
    {
      id: 'antigravity-app', label: 'Google Antigravity app', kind: 'app',
      summary: 'The desktop app is separate from Google Antigravity CLI (`agy`).',
      supportedActions: 'Use existing session',
      installSteps: [`Install the portable Straddle skills from ${PORTABLE_SKILLS_URL}.`, 'Open the project in the app and paste the handoff.'],
      notes: ['Wizard cannot launch the desktop app. Install `agy` to launch from Wizard.'],
    },
    {
      id: 'other', label: 'Any other coding agent', kind: 'portable',
      summary: 'Use an existing session with an agent that can read portable skills and work in your project.',
      supportedActions: 'Use existing session',
      installSteps: [`Install the portable Straddle skills from ${PORTABLE_SKILLS_URL}.`, 'Open the project in your agent and paste the handoff.'],
      notes: ['Wizard starts no process and sends nothing automatically.'],
    },
  ];
}
