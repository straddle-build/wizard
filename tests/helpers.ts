import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { RUNTIME_PATHS, releaseDir } from '../src/bundle.ts';
import { loadReceipt, type Receipt } from '../src/receipt.ts';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(ROOT, 'src', 'cli.ts');

export const ASK_STREAM = `
console.log(JSON.stringify({
  type: 'system', subtype: 'init', permissionMode: 'dontAsk', skills: [], slash_commands: [],
  tools: ['mcp__straddle-docs__search-documentation'], mcp_servers: [{ name: 'straddle-docs', status: 'connected' }],
}));
function docs(page, excerpt) {
  const text = '[Guide: docs.straddle.com]\\nTitle: Docs\\nLink: https://docs.straddle.com/' + page + '\\nPage: ' + page + '\\nContent: ' + excerpt;
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text }] }] } }));
}
function answer(text) { console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '[[' + text + ']]\\n' }] } })); }
function guideAnswer(text) { docs('guides/payments/statuses', text); answer(text); }
`;

export const CODEX_ASK_STREAM = `
let codexItemId = 0;
console.log(JSON.stringify({ type: 'thread.started', thread_id: '019a0000-0000-7000-8000-000000000001' }));
console.log(JSON.stringify({ type: 'turn.started' }));
function docs(page, excerpt, server = 'straddle-docs', tool = 'search-documentation') {
  const id = 'item_' + (codexItemId++);
  const text = '[Guide: docs.straddle.com]\\nTitle: Docs\\nLink: https://docs.straddle.com/' + page + '\\nPage: ' + page + '\\nContent: ' + excerpt;
  console.log(JSON.stringify({ type: 'item.started', item: { id, type: 'mcp_tool_call', server, tool, arguments: { question: 'docs' }, result: null, error: null, status: 'in_progress' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id, type: 'mcp_tool_call', server, tool, arguments: { question: 'docs' }, result: { content: [{ type: 'text', text }], structured_content: null }, error: null, status: 'completed' } }));
}
function answer(text) {
  const id = 'item_' + (codexItemId++);
  console.log(JSON.stringify({ type: 'item.completed', item: { id, type: 'agent_message', text: '[[' + text + ']]' } }));
}
function guideAnswer(text, server = 'straddle-docs') { docs('guides/payments/statuses', text, server); answer(text); }
function finish() { console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } })); }
`;

// A straddle-build/skills checkout: the local --bundle most tests use, and the content of the fixture plugin releases.
export const SKILLS_SOURCE = process.env.STRADDLE_SKILLS_SOURCE ?? join(ROOT, '.straddle-skills');
if (!existsSync(join(SKILLS_SOURCE, 'plugin.json'))) {
  throw new Error('Set STRADDLE_SKILLS_SOURCE to a straddle-build/skills checkout with plugin 0.1.x');
}
export const SKILLS_PLUGIN_VERSION = JSON.parse(readFileSync(join(SKILLS_SOURCE, 'plugin.json'), 'utf8')).version as string;

let processTmp: string | undefined;

function unlockTree(root: string): void {
  let stat;
  try {
    stat = lstatSync(root);
  } catch {
    return;
  }
  if (stat.isFile()) {
    try {
      chmodSync(root, 0o600);
    } catch { }
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    chmodSync(root, 0o700);
  } catch {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    unlockTree(join(root, entry));
  }
}

function removeTestDir(dir: string): void {
  try {
    const cwd = realpathSync(process.cwd());
    const target = existsSync(dir) ? realpathSync(dir) : resolve(dir);
    if (cwd === target || cwd.startsWith(target + sep)) process.chdir(ROOT);
  } catch { }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    return;
  } catch { }
  unlockTree(dir);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch { }
}

function testTmp(): string {
  if (!processTmp) {
    processTmp = mkdtempSync(join(tmpdir(), 'wizard-test-'));
    const dir = processTmp;
    process.once('exit', () => removeTestDir(dir));
  }
  return processTmp;
}

export function tempDir(label: string): string {
  return mkdtempSync(join(testTmp(), `wizard-${label}-`));
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export const guard = `data:text/javascript,${encodeURIComponent(`
  import childProcess from 'node:child_process';
  import { subscribe } from 'node:diagnostics_channel';
  import fs from 'node:fs';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  import { Socket } from 'node:net';
  import { resolve, sep } from 'node:path';
  import { fileURLToPath } from 'node:url';
  const project = process.cwd();
  const forbidden = operation => {
    console.error('Unexpected discovery side effect:', operation);
    process.exit(91);
  };
  subscribe('node:permission-model:fs', ({ permission, resource }) => forbidden(permission + ' ' + resource));
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:sqlite') forbidden(specifier);
      return next(specifier, context);
    },
  });
  globalThis.fetch = () => forbidden('fetch');
  Socket.prototype.connect = () => forbidden('network');
  childProcess.ChildProcess.prototype.spawn = () => forbidden('spawn');
  childProcess.spawnSync = () => forbidden('spawnSync');
  for (const name of ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'accessSync', 'realpathSync']) {
    const original = fs[name];
    fs[name] = (file, ...rest) => {
      if (typeof file !== 'number') {
        const path = resolve(file instanceof URL ? fileURLToPath(file) : String(file));
        if (path === process.env.FAULT_PATH) throw new Error('sk_test_hidden_12345: ' + path);
        if (path === project || path.startsWith(project + sep) || path.endsWith('.sqlite')) forbidden(name);
      }
      return original(file, ...rest);
    };
  }
  for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'rmSync']) {
    fs[name] = () => forbidden(name);
  }
  syncBuiltinESMExports();
`)}`;

export function runDiscovery(args: string[], cwd: string, env: NodeJS.ProcessEnv, reads: readonly string[] = []) {
  const allowed = [ROOT, join(dirname(releaseDir(env)), '*'), ...reads].map(path => `--allow-fs-read=${path}`);
  return spawnSync(process.execPath, ['--permission', ...allowed, '--import', guard, CLI, ...args], {
    cwd, encoding: 'utf8', timeout: 10_000,
    env: {
      PATH: '', STRADDLE_WIZARD_OFFLINE: '1', STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      STRADDLE_API_KEY: 'sk_test_secret_12345', STRADDLE_BASE_URL: 'https://private-account.invalid', ...env,
    },
  });
}

// A Next.js app with no payment provider, so the integration program has no Migrate step.
export function nextRepo(): string {
  const repo = tempDir('repo');
  writeFiles(repo, {
    'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '15.0.0', react: '19.0.0' }, devDependencies: { typescript: '5.6.0' } }),
    'tsconfig.json': '{}',
    'src/app/page.tsx': 'export default function Page() { return null }\n',
  });
  return repo;
}

export interface FakeClaude {
  bin: string;
  state: string;
  setState(patch: Record<string, unknown>): void;
  sessions(scripts: Record<string, unknown>): void;
  calls(): string[];
  // Every status line the session rendered, in order.
  statusLines(): string[];
}

export function fakeClaude(): FakeClaude {
  const bin = tempDir('bin');
  const state = tempDir('claude-state');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const claudeBin = join(bin, 'claude');
  writeFileSync(
    claudeBin,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(ROOT, 'tests', 'fixtures', 'fake-claude.mjs'))} "$@"\n`,
  );
  chmodSync(claudeBin, 0o755);
  writeFileSync(join(state, 'sessions.json'), '{}');
  const lines = (name: string) => {
    const path = join(state, name);
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  };
  return {
    bin,
    state,
    setState(patch) {
      const path = join(state, 'state.json');
      const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { loggedIn: true, marketplace: null, installed: false, mcp: {} };
      writeFileSync(path, JSON.stringify({ ...current, ...patch }));
    },
    sessions(scripts) {
      writeFileSync(join(state, 'sessions.json'), JSON.stringify(scripts));
    },
    calls: () => lines('calls.log'),
    statusLines: () => lines('statusline.log'),
  };
}

// The chat id a fake cursor-agent session writes its transcript under.
export const CURSOR_CHAT = 'c0ffee00-1111-2222-3333-444455556666';

// Fake claude, codex and cursor-agent that record every call. `cursor-agent status` prints `status`; a cursor-agent
// started with --workspace writes its chat transcript where Cursor does.
export function fakeClients(status: string): { env: { HOME: string; PATH: string }; calls: () => string[] } {
  const dir = tempDir('fake-clients');
  const log = join(dir, 'calls.log');
  const chat = `if [ "$1" = --workspace ]; then d="$HOME/.cursor/projects/$(cd "$2" && pwd -P | tr '/.' '--' | sed 's/^-*//')/agent-transcripts/${CURSOR_CHAT}"; mkdir -p "$d"; echo '{}' >> "$d/${CURSOR_CHAT}.jsonl"; fi\n`;
  for (const [bin, version] of [['claude', '2.1.283 (Claude Code)'], ['codex', 'codex-cli 0.130.0'], ['cursor-agent', '2026.09.28-64d2043']]) {
    writeFileSync(join(dir, bin), `#!/bin/sh\necho "${bin} $*" >> '${log}'\ncase "$1" in --version) echo '${version}';; status) echo '${status}';; esac\n${bin === 'cursor-agent' ? chat : ''}`);
    chmodSync(join(dir, bin), 0o755);
  }
  const home = join(dir, 'home');
  mkdirSync(home);
  return { env: { HOME: home, PATH: [dir, '/usr/bin', '/bin'].join(':') }, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

export interface RunResult { code: number | null; stdout: string; stderr: string }

// The program's journeys as they run without the payment review: the skills source minus straddle-payment-review,
// so they test the same flow whatever skills release the source is. Review journeys pass
// STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, which must carry the review.
let cachedBundleWithoutReview: string | undefined;

export function bundleWithoutReview(): string {
  if (!cachedBundleWithoutReview) {
    const dir = tempDir('bundle-no-review');
    cpSync(SKILLS_SOURCE, dir, { recursive: true, filter: (src) => !src.includes('/.git') && !src.includes('/node_modules') });
    rmSync(join(dir, 'skills', 'straddle-payment-review'), { recursive: true, force: true });
    cachedBundleWithoutReview = realpathSync(dir);
  }
  return cachedBundleWithoutReview;
}

const FAKE_TERMINAL = `data:text/javascript,${encodeURIComponent(`
  Object.assign(process.stdin, { isTTY: true, setRawMode: undefined });
  Object.assign(process.stdout, { isTTY: true, columns: 120, rows: 40 });
`)}`;

// `cli`: the Wizard to run, by default this checkout's. `tty`: stdin and stdout report a terminal, while the input stays scripted.
export function runWizard(args: string[], opts: { cwd: string; input?: string[]; env?: Record<string, string>; claude?: FakeClaude; cli?: string; tty?: boolean }): Promise<RunResult> {
  const path = [opts.claude?.bin, dirname(process.execPath), '/usr/bin', '/bin'].filter(Boolean).join(':');
  const env: Record<string, string> = {
    PATH: path,
    HOME: opts.cwd,
    NO_COLOR: '1',
    STRADDLE_WIZARD_BUNDLE: opts.env?.STRADDLE_WIZARD_BUNDLE ?? bundleWithoutReview(),
    // Nothing listens here, so a test that forgets its fixture release server never reaches GitHub.
    STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
    // Never reach npm/PyPI/GitHub/docs.straddle.com unless a test explicitly points to local fixture servers.
    STRADDLE_WIZARD_OFFLINE: opts.env?.STRADDLE_WIZARD_RELEASES ? '0' : '1',
    ...(opts.claude ? { FAKE_CLAUDE_STATE: opts.claude.state } : {}),
    ...opts.env,
  };
  const { promise, resolve } = Promise.withResolvers<RunResult>();
  const child = spawn(process.execPath, [...(opts.tty ? ['--import', FAKE_TERMINAL] : []), opts.cli ?? CLI, ...args], { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
  child.stdin.end(opts.input ? opts.input.join('\n') + '\n' : '');
  return promise;
}

export function readReceipt(repo: string): Receipt {
  const loaded = loadReceipt(repo);
  if (loaded.kind !== 'found') throw new Error(loaded.kind === 'invalid' ? loaded.reason : 'No receipt');
  return loaded.receipt;
}

// A zip in kit-release's plugin archive layout: stored entries with Unix file modes, in the order given.
export function storedZip(entries: Array<{ name: string; data: Buffer; mode?: number }>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data, mode = 0o100644 } of entries) {
    const path = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    parts.push(local, path, data);
    directory.push(central, path);
    offset += 30 + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((n, b) => n + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

// The plugin files of SKILLS_SOURCE as a release archive whose plugin.json says `version`.
export function pluginZip(version: string): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const visit = (rel: string): void => {
    const abs = join(SKILLS_SOURCE, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) { for (const name of readdirSync(abs).sort()) visit(`${rel}/${name}`); return; }
    const data = readFileSync(abs);
    entries.push({ name: rel, data: rel === 'plugin.json' ? Buffer.from(JSON.stringify({ ...JSON.parse(data.toString('utf8')), version })) : data });
  };
  for (const path of [...RUNTIME_PATHS].sort()) visit(path);
  return storedZip(entries);
}

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export interface FixtureRelease { tag: string; zip?: Buffer; sums?: string; prerelease?: boolean; notes?: string }
// A commit as the GitHub compare API lists it: its message and how many parents it has (2 for a merge).
export interface FixtureCommit { message: string; parents?: number }
export interface ReleaseServer { url: string; requests: string[]; close(): Promise<void> }

// Serves plugin releases the way the GitHub releases API and its asset downloads do, for STRADDLE_WIZARD_RELEASES,
// and `compare`, keyed by `<from tag>...<to tag>`, the way the GitHub compare API does beside it.
export async function releaseServer(releases: FixtureRelease[], compare: Record<string, FixtureCommit[]> = {}): Promise<ReleaseServer> {
  const files = new Map<string, Buffer>();
  for (const [range, commits] of Object.entries(compare)) {
    const listed = commits.map((c) => ({ commit: { message: c.message }, parents: Array.from({ length: c.parents ?? 1 }, () => ({})) }));
    files.set(`/compare/${range}`, Buffer.from(JSON.stringify({ commits: listed })));
  }
  const requests: string[] = [];
  let list = '';
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const path = (req.url ?? '').replace(/\?.*$/, '');
    const body = path === '/releases' || path === '/releases/' ? Buffer.from(list) : files.get(req.url ?? '');
    res.writeHead(body ? 200 : 404).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  list = JSON.stringify(releases.map((release) => {
    const version = release.tag.slice(1);
    const archive = `straddle-plugin-${version}.zip`;
    const zip = release.zip ?? pluginZip(version);
    files.set(`/${release.tag}/${archive}`, zip);
    files.set(`/${release.tag}/SHA256SUMS`, Buffer.from(release.sums ?? `${sha256(zip)}  ${archive}\n`));
    return {
      tag_name: release.tag, draft: false, prerelease: release.prerelease ?? false, html_url: `${base}/${release.tag}`, body: release.notes ?? '',
      assets: [archive, 'SHA256SUMS'].map((name) => ({ name, browser_download_url: `${base}/${release.tag}/${name}` })),
    };
  }));
  return { url: `${base}/releases`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
