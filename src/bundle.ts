import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { wizardCommandPrefix } from './command.ts';
import { withFileLock } from './file-lock.ts';
import { field, parseJson, text } from './json.ts';
import { isSkillId, type SkillName } from './programs.ts';
import { WIZARD_VERSION } from './version.ts';

// The plugin releases this Wizard runs: GitHub releases of straddle-build/skills tagged v<plugin version>, each with
// the assets straddle-plugin-<version>.zip and SHA256SUMS from the skills repository's scripts/kit-release. Any 0.1.x
// release works, so a skills fix ships as a plugin release without a new Wizard; 0.2.0 needs a Wizard that accepts it.
export const PLUGIN_RELEASES = {
  repository: 'straddle-build/skills',
  url: 'https://api.github.com/repos/straddle-build/skills/releases?per_page=100',
  webUrl: 'https://github.com/straddle-build/skills/releases',
  range: '0.1.x',
} as const;

export interface ReleaseEndpoints {
  webUrl?: string;
  apiUrl?: string;
  timeoutMs?: number;
}

// What the clients load. Everything else in the repository (evals, tests, scripts) is not part of the plugin.
export const RUNTIME_CONTENT_DIRS = ['assets', 'skills', 'references', 'third_party'] as const;
export const RUNTIME_PATHS = ['plugin.json', 'mcp.json', '.claude-plugin', '.codex-plugin', '.cursor-plugin', ...RUNTIME_CONTENT_DIRS, 'LICENSE', 'README.md'];
// A skills checkout's other top-level entries, the kit release manifest directory (kit/, metadata no client loads),
// Claude Code's own bookkeeping in its installed cache copy (.in_use/ session pid files, .orphaned_at), plus Git
// metadata. Any other top-level entry (hooks/, commands/, agents/, .mcp.json, settings.json, ...) could be
// discovered and run by a client, so a bundle holding one is rejected rather than trusted.
const INERT_PATHS: Record<string, true> = {
  '.git': true, '.github': true, '.gitignore': true, '.markdownlint-cli2.jsonc': true, docs: true, evals: true, fixtures: true, kit: true, scripts: true, tests: true,
  '.in_use': true, '.orphaned_at': true,
};
const CACHE_BOOKKEEPING: Record<string, true> = { '.in_use': true, '.orphaned_at': true };

export interface SkillInfo { version: string; description: string }

// `release`: a plugin release this Wizard downloaded and verified. `local`: a directory the developer passed with --bundle.
export interface Bundle {
  kind: 'release' | 'local';
  path: string;
  pluginVersion: string;
  contentSha256: string;
  skills: Record<string, SkillInfo>;
  auditAreas: ReadonlyMap<string, SkillName>;
}

export type BundleCheck = { ok: true; bundle: Bundle } | { ok: false; reason: string };

// `notes`: the release's description on GitHub, its changelog.
export interface Release { tag: string; version: string; page: string; archiveUrl: string; sumsUrl: string; notes: string }

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function inRange(version: string): boolean {
  const [major, minor] = PLUGIN_RELEASES.range.split('.');
  const parts = SEMVER.exec(version);
  return parts !== null && parts[1] === major && parts[2] === minor;
}

function newestFirst(a: { version: string }, b: { version: string }): number {
  const [x, y] = [a.version, b.version].map((v) => v.split('.').map(Number)) as [number[], number[]];
  return (y[0]! - x[0]!) || (y[1]! - x[1]!) || (y[2]! - x[2]!);
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
  }
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

export const AUDIT_AREA_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_AUDIT_AREA_LENGTH = 64;
const YAML_NULL_AND_BOOL_WORDS = new Set(['null', 'true', 'false', 'y', 'n', 'yes', 'no', 'on', 'off']);

export function isAuditArea(value: string): boolean {
  return value.length >= 1 && value.length <= MAX_AUDIT_AREA_LENGTH && AUDIT_AREA_SLUG.test(value);
}

function parseAuditAreaScalar(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const quoted = /^"(?:[^"\\]|\\.)*"$/.test(raw) || /^'(?:[^']|'')*'$/.test(raw);
    if (!quoted) return { ok: false, reason: `has malformed quoted metadata.audit-area ${raw}.` };
    const value = unquoteYamlScalar(raw);
    if (!isAuditArea(value)) {
      return { ok: false, reason: `has invalid metadata.audit-area "${value}" (expected 1-64 lowercase ASCII letters, digits, and single hyphens).` };
    }
    return { ok: true, value };
  }
  if (/^\d/.test(raw) || YAML_NULL_AND_BOOL_WORDS.has(raw)) {
    return { ok: false, reason: `metadata.audit-area: quote "${raw}" to declare a string.` };
  }
  if (!isAuditArea(raw)) {
    return { ok: false, reason: `has invalid metadata.audit-area "${raw}" (expected 1-64 lowercase ASCII letters, digits, and single hyphens).` };
  }
  return { ok: true, value: raw };
}

function parseAuditArea(block: string): { auditArea?: string; auditAreaError?: string } {
  const lines = block.split('\n');
  let inMetadata = false;
  let metadataIndent: number | null = null;
  let auditArea: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = /^[ \t]*/.exec(line)![0].length;
    if (indent === 0) {
      if (/^audit-area[ \t]*:/.test(line)) {
        return { auditAreaError: 'must declare audit-area under metadata, not at top level.' };
      }
      inMetadata = /^metadata:[ \t]*(?:#.*)?$/.test(line);
      metadataIndent = null;
      continue;
    }
    if (!inMetadata) continue;
    if (metadataIndent === null) metadataIndent = indent;
    else if (indent > metadataIndent) continue;
    else if (indent < metadataIndent) { inMetadata = false; continue; }

    const keyMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed);
    if (!keyMatch || keyMatch[1] !== 'audit-area') continue;
    if (auditArea !== undefined) return { auditAreaError: 'declares metadata.audit-area more than once.' };
    const raw = keyMatch[2]!.trim();
    if (!raw) return { auditAreaError: 'declares an empty or non-scalar metadata.audit-area.' };
    for (let j = i + 1; j < lines.length; j++) {
      const nextTrimmed = lines[j]!.trim();
      if (!nextTrimmed || nextTrimmed.startsWith('#')) continue;
      const nextIndent = /^[ \t]*/.exec(lines[j]!)![0].length;
      if (nextIndent > metadataIndent) return { auditAreaError: 'declares a non-scalar metadata.audit-area.' };
      break;
    }
    const parsed = parseAuditAreaScalar(raw);
    if (!parsed.ok) return { auditAreaError: parsed.reason };
    auditArea = parsed.value;
  }
  return { auditArea };
}

// Reads the frontmatter subset the skills use: top-level scalars and nested `metadata.version` / `metadata.audit-area`.
function frontmatter(text: string): { name?: string; description?: string; version?: string; auditArea?: string; auditAreaError?: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const block = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized)?.[1] ?? '';
  const scalar = (key: string) => {
    const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(block)?.[1];
    return match ? unquoteYamlScalar(match) : undefined;
  };
  const rawVersion = /^\s+version:\s*(.+)$/m.exec(block)?.[1];
  return {
    name: scalar('name'),
    description: scalar('description'),
    version: rawVersion ? unquoteYamlScalar(rawVersion) : undefined,
    ...parseAuditArea(block),
  };
}

// The sha256 of every regular file under the top-level entries `tops` of root, by path; a symlink or anything but
// regular files and directories maps to SPECIAL.
const SPECIAL = 'special';
function fileDigests(root: string, tops: readonly string[]): Record<string, string> {
  const digests: Record<string, string> = {};
  const visit = (rel: string): void => {
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    const info = lstatSync(abs);
    if (info.isFile()) digests[rel] = createHash('sha256').update(readFileSync(abs)).digest('hex');
    else if (info.isDirectory()) for (const name of readdirSync(abs)) visit(`${rel}/${name}`);
    else digests[rel] = SPECIAL;
  };
  for (const top of tops) visit(top);
  return digests;
}

function cacheEntries(root: string): string[] {
  const entries: string[] = [];
  const visit = (rel: string): void => {
    const info = lstatSync(join(root, rel));
    entries.push(rel);
    if (info.isDirectory()) for (const name of readdirSync(join(root, rel))) visit(`${rel}/${name}`);
  };
  for (const top of readdirSync(root).filter((name) => !Object.hasOwn(CACHE_BOOKKEEPING, name))) visit(top);
  return entries.sort();
}

function cachedPaths(root: string): string[] {
  return readdirSync(root).filter((name) => !Object.hasOwn(CACHE_BOOKKEEPING, name));
}

// sha256 of the `<sha256>  <path>` listing (sorted by path) of RUNTIME_PATHS: the digest kit-release records as
// plugin.content_sha256. Null when a runtime path holds a symlink or anything but regular files and directories.
function contentSha256(root: string): string | null {
  const digests = Object.entries(fileDigests(root, RUNTIME_PATHS));
  if (digests.some(([, sha]) => sha === SPECIAL)) return null;
  const lines = digests.sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, sha]) => `${sha}  ${path}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}

// What a client would load from root, or why it is not a Straddle plugin this Wizard runs.
function readPlugin(root: string, kind: Bundle['kind']): BundleCheck {
  if (!existsSync(join(root, 'plugin.json'))) return { ok: false, reason: `${root} is not a Straddle skills bundle (no plugin.json).` };
  const unexpected = readdirSync(root).filter((name) => !RUNTIME_PATHS.includes(name) && !Object.hasOwn(INERT_PATHS, name)).sort();
  if (unexpected.length) return { ok: false, reason: `${root} has files outside the Straddle plugin that a client could load: ${unexpected.join(', ')}.` };
  const digest = contentSha256(root);
  if (digest === null) return { ok: false, reason: `${root} has a symlink or special file among the plugin files.` };
  const pluginVersion = text(field(parseJson(readFileSync(join(root, 'plugin.json'), 'utf8')), 'version')) ?? 'unknown';
  if (!inRange(pluginVersion)) return { ok: false, reason: `${root} is plugin ${pluginVersion}; this Wizard runs plugin ${PLUGIN_RELEASES.range} only.` };
  const skills: Record<string, SkillInfo> = {};
  const seenAuditAreas = new Map<string, SkillName>();
  for (const dir of existsSync(join(root, 'skills')) ? readdirSync(join(root, 'skills')).sort() : []) {
    const file = join(root, 'skills', dir, 'SKILL.md');
    if (!existsSync(file)) continue;
    const fm = frontmatter(readFileSync(file, 'utf8'));
    if (fm.auditAreaError) return { ok: false, reason: `${root}: skills/${dir}/SKILL.md ${fm.auditAreaError}` };
    if (fm.auditArea !== undefined) {
      if (!isSkillId(dir)) {
        return { ok: false, reason: `${root}: skills/${dir}/SKILL.md declares metadata.audit-area "${fm.auditArea}" on a skill directory with an invalid skill id.` };
      }
      const existing = seenAuditAreas.get(fm.auditArea);
      if (existing) {
        return { ok: false, reason: `${root}: duplicate metadata.audit-area "${fm.auditArea}" declared by skills/${existing}/SKILL.md and skills/${dir}/SKILL.md.` };
      }
      seenAuditAreas.set(fm.auditArea, dir);
    }
    skills[dir] = { version: fm.version ?? 'unknown', description: fm.description ?? '' };
  }
  const auditAreas = new Map([...seenAuditAreas.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { ok: true, bundle: { kind, path: root, pluginVersion, contentSha256: digest, skills, auditAreas } };
}

// A directory the developer chose with --bundle, for local testing. Checked for shape and range, not against a release.
export function loadLocalBundle(path: string): BundleCheck {
  return readPlugin(resolve(path), 'local');
}

export function bundleSupportsCompanion(bundle: Bundle): boolean {
  const reference = join(bundle.path, 'skills', 'straddle-plan', 'references', 'companion.md');
  return lstatSync(reference, { throwIfNoEntry: false })?.isFile() ?? false;
}

// True when path holds exactly the bundle's plugin: nothing else a client could load, and the same content.
export function matchesBundle(path: string, bundle: Bundle): boolean {
  const check = readPlugin(resolve(path), bundle.kind);
  return check.ok && check.bundle.contentSha256 === bundle.contentSha256;
}

export function bundleLabel(bundle: Bundle): string {
  const skills = `${Object.keys(bundle.skills).length} skills`;
  return bundle.kind === 'release'
    ? `plugin release v${bundle.pluginVersion} of ${PLUGIN_RELEASES.repository} (${skills}, verified against its published SHA256SUMS)`
    : `local bundle ${bundle.path} (plugin ${bundle.pluginVersion}, ${skills}, not a release)`;
}

// ---------- Releases ----------

// One cached release at a stable path, so a client marketplace registered from it survives plugin updates.
export function releaseDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), '.cache'), 'straddle-wizard', 'plugin');
}

const recordPath = (env: NodeJS.ProcessEnv) => join(dirname(releaseDir(env)), 'release.json');
const readRecord = (env: NodeJS.ProcessEnv) => parseJson(existsSync(recordPath(env)) ? readFileSync(recordPath(env), 'utf8') : '');

// Cache inspection never creates files. An empty or legacy cache has no lock yet;
// if the first publisher arrived during that read, take a fresh snapshot under it.
function readCache<T>(env: NodeJS.ProcessEnv, inspect: () => T): T {
  const path = recordPath(env);
  if (!existsSync(`${path}.sqlite`)) {
    try {
      const result = inspect();
      if (!existsSync(`${path}.sqlite`)) return result;
    } catch (error) {
      if (!existsSync(`${path}.sqlite`)) throw error;
    }
  }
  return withFileLock(path, inspect, 'read');
}

// The plugin version of the release the Wizard last downloaded, whether or not its copy is still intact.
export function cachedVersion(env: NodeJS.ProcessEnv): string | null {
  return readCache(env, () => existsSync(releaseDir(env)) ? text(field(readRecord(env), 'version')) ?? null : null);
}

// Where the Wizard keeps an edited copy of a release when it installs a clean one in its place.
export function editedDir(env: NodeJS.ProcessEnv): string {
  return join(dirname(releaseDir(env)), 'edited');
}

// The cached release when it no longer matches the release the Wizard verified: edited by hand, or damaged.
// `changed`: each file that differs from the release, or null when the record predates per-file digests.
export interface EditedCopy { path: string; version: string | null; changed: string[] | null }

export function editedCopy(env: NodeJS.ProcessEnv): EditedCopy | null {
  return readCache(env, () => inspectEdits(env));
}

function inspectEdits(env: NodeJS.ProcessEnv): EditedCopy | null {
  const dir = releaseDir(env);
  const record = readRecord(env);
  const version = text(field(record, 'version')) ?? null;
  let info;
  try { info = lstatSync(dir); } catch { return null; }
  if (!info.isDirectory()) return { path: dir, version, changed: null };
  const files = field(record, 'files');
  const entries = field(record, 'entries');
  if (!files || typeof files !== 'object' || !Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) {
    const check = readPlugin(dir, 'release');
    if (version && check.ok && check.bundle.pluginVersion === version && check.bundle.contentSha256 === text(field(record, 'contentSha256')) && cachedPaths(dir).every((path) => RUNTIME_PATHS.includes(path))) return null;
    return { path: dir, version, changed: null };
  }
  const recorded = files as Record<string, unknown>;
  const now = fileDigests(dir, cachedPaths(dir));
  const changed = [...new Set([...Object.keys(recorded), ...Object.keys(now)])].sort().flatMap((path) => {
    if (!Object.hasOwn(now, path)) return [`${path} (removed)`];
    if (!Object.hasOwn(recorded, path)) return [`${path} (added)`];
    return recorded[path] === now[path] ? [] : [`${path} (changed)`];
  });
  const before = new Set(entries);
  const after = new Set(cacheEntries(dir));
  for (const path of [...new Set([...before, ...after])].sort()) {
    if (!before.has(path) && !Object.hasOwn(now, path)) changed.push(`${path} (added)`);
    if (!after.has(path) && !Object.hasOwn(recorded, path)) changed.push(`${path} (removed)`);
  }
  if (!changed.length) {
    const check = readPlugin(dir, 'release');
    if (version && check.ok && check.bundle.pluginVersion === version && check.bundle.contentSha256 === text(field(record, 'contentSha256'))) return null;
  }
  return { path: dir, version, changed };
}

// An edited copy moved aside so a clean release can take its place: nothing the developer changed is deleted.
export interface KeptEdits extends EditedCopy { backup: string }

function setAside(edited: EditedCopy, env: NodeJS.ProcessEnv): KeptEdits {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const label = edited.version && SEMVER.test(edited.version) ? `v${edited.version}` : 'unknown';
  const backup = join(editedDir(env), `plugin-${label}-${stamp}`);
  mkdirSync(editedDir(env), { recursive: true });
  renameSync(edited.path, backup);
  return { ...edited, backup };
}

// The release this Wizard downloaded and verified earlier, re-hashed against the content digest it recorded then.
// Never fetches.
export function loadCachedRelease(env: NodeJS.ProcessEnv): BundleCheck {
  return readCache(env, () => inspectCachedRelease(env));
}

// Without readCache's SQLite lock, this snapshot is suitable for discovery only.
export function inspectCachedRelease(env: NodeJS.ProcessEnv): BundleCheck {
  const dir = releaseDir(env);
  const record = readRecord(env);
  const version = text(field(record, 'version'));
  if (!version || !existsSync(dir)) {
    const prefix = wizardCommandPrefix({ env });
    return { ok: false, reason: `No Straddle plugin release is on this machine yet. \`${prefix}\` or \`${prefix} install\` downloads the newest ${PLUGIN_RELEASES.range} release.` };
  }
  const check = readPlugin(dir, 'release');
  if (!check.ok) return check;
  if (check.bundle.pluginVersion !== version || check.bundle.contentSha256 !== text(field(record, 'contentSha256')) || inspectEdits(env)) {
    const prefix = wizardCommandPrefix({ env });
    return { ok: false, reason: `${dir} no longer matches plugin release v${version} as the Wizard verified it. \`${prefix}\` or \`${prefix} install\` downloads it again.` };
  }
  return check;
}

export function isOffline(env: NodeJS.ProcessEnv): boolean {
  return /^(1|true|yes)$/i.test((env.STRADDLE_WIZARD_OFFLINE ?? '').trim());
}

const DEFAULT_TIMEOUT_MS = 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;
const ATOM_MAX_ENTRIES = 10;

async function httpError(url: string, response: Response, mode: 'releases' | 'compare'): Promise<Error> {
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const retryAfter = response.headers.get('retry-after');
    const body = await response.text().catch(() => '');
    const rateLimited = response.status === 429 || remaining === '0' || retryAfter !== null || /rate limit/i.test(body);
    if (mode === 'compare') {
      const detail = rateLimited ? 'GitHub API rate limit exceeded' : 'forbidden';
      return new Error(`GET ${url}: HTTP ${response.status} (${detail})`);
    }
    const detail = rateLimited
      ? 'GitHub API rate limit: 60 unauthenticated requests/hour per IP. Wait and retry, use a cached release, or pass --bundle / STRADDLE_WIZARD_BUNDLE or a releases mirror with STRADDLE_WIZARD_RELEASES'
      : 'forbidden; if GitHub API rate-limited you at 60 unauthenticated requests/hour per IP, wait and retry, use a cached release, or pass --bundle / STRADDLE_WIZARD_BUNDLE or a releases mirror with STRADDLE_WIZARD_RELEASES';
    return new Error(`GET ${url}: HTTP ${response.status} (${detail}).`);
  }
  await response.body?.cancel().catch(() => { });
  return new Error(`GET ${url}: HTTP ${response.status}`);
}

function requestSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function get(url: string, opts: { timeoutMs?: number; mode?: 'releases' | 'compare'; accept?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
  const headers: Record<string, string> = { 'user-agent': `straddle-wizard/${WIZARD_VERSION}` };
  if (opts.accept) headers.accept = opts.accept;
  const response = await fetch(url, { headers, signal: requestSignal(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal) });
  if (!response.ok) throw await httpError(url, response, opts.mode ?? 'releases');
  return Buffer.from(await response.arrayBuffer());
}

const webPath = (webBase: URL) => webBase.pathname.replace(/\/+$/, '');
const webRoot = (webBase: URL) => `${webBase.origin}${webPath(webBase)}`;

// Extracts a strict vX.Y.Z release tag only when rawUrl stays on webBase's origin and `<webBase>/tag/<tag>` path.
function extractReleaseTag(rawUrl: string, requestUrl: string, webBase: URL): string | null {
  let target: URL;
  try { target = new URL(rawUrl, requestUrl); } catch { return null; }
  if (target.origin !== webBase.origin || target.username || target.password || target.search || target.hash) return null;
  const prefix = `${webPath(webBase)}/tag/`;
  if (!target.pathname.startsWith(prefix)) return null;
  const tag = target.pathname.slice(prefix.length);
  return RELEASE_TAG.test(tag) ? tag : null;
}

function releaseRecord(webBase: URL, tag: string, notes = ''): Record<string, unknown> {
  const version = tag.slice(1);
  const base = webRoot(webBase);
  const archive = `straddle-plugin-${version}.zip`;
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `${base}/tag/${tag}`,
    body: notes,
    assets: [
      { name: archive, browser_download_url: `${base}/download/${tag}/${archive}` },
      { name: 'SHA256SUMS', browser_download_url: `${base}/download/${tag}/SHA256SUMS` },
    ],
  };
}

async function resolveLatestTag(webBase: URL, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const url = `${webRoot(webBase)}/latest`;
  const response = await fetch(url, {
    headers: { 'user-agent': `straddle-wizard/${WIZARD_VERSION}` },
    redirect: 'manual',
    signal: requestSignal(timeoutMs, signal),
  });
  await response.body?.cancel().catch(() => { });
  if (!REDIRECT_STATUSES.has(response.status)) throw new Error(`GET ${url}: expected redirect, got HTTP ${response.status}`);
  const location = response.headers.get('location');
  if (!location) throw new Error(`GET ${url}: redirect missing Location header`);
  const tag = extractReleaseTag(location, url, webBase);
  if (!tag) throw new Error(`GET ${url}: unexpected redirect target ${location}`);
  return tag;
}

function stripXmlComments(xml: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<!--', cursor);
    if (start < 0) { out += xml.slice(cursor); break; }
    out += xml.slice(cursor, start);
    const end = xml.indexOf('-->', start + 4);
    if (end < 0) break;
    cursor = end + 3;
  }
  return out;
}

function stripElementBlocks(xml: string, name: string, onBlock?: (attributes: string, content: string) => void): string {
  const open = `<${name}`;
  const close = `</${name}>`;
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(open, cursor);
    if (start < 0) { out += xml.slice(cursor); break; }
    const next = xml[start + open.length];
    if (next && !/[\s/>]/.test(next)) { out += xml.slice(cursor, start + open.length); cursor = start + open.length; continue; }
    out += xml.slice(cursor, start);
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === '/') { cursor = openEnd + 1; continue; }
    const end = xml.indexOf(close, openEnd + 1);
    if (end < 0) break;
    onBlock?.(xml.slice(start + open.length, openEnd), xml.slice(openEnd + 1, end));
    cursor = end + close.length;
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-fA-F]+);/g, (raw, entity: string) => {
    if (entity[0] !== '#') return ENTITIES[entity]!;
    const code = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}

function atomReleaseNotes(content: string): string {
  // Atom escapes the HTML; the HTML in turn escapes literal changelog text such as `<id>`.
  const html = stripXmlComments(decodeEntities(content));
  const notes = html.replace(/<(\/?[\w:-]+)(?:[^>'"]|"[^"]*"|'[^']*')*>/g, (_tag, name: string) => {
    if (name === 'li') return '\n- ';
    return /^(?:br|hr|\/(?:p|li|h[1-6]|pre|div|blockquote|tr))$/.test(name) ? '\n' : '';
  });
  return decodeEntities(notes).trim();
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[match[1]!] = decodeEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function parseReleasesAtom(xml: string, atomUrl: string, webBase: URL): { notesByTag: Map<string, string>; entries: number } {
  const clean = stripXmlComments(xml);
  const feedMatch = /<feed(?:\s|>)/.exec(clean);
  const feedEnd = clean.lastIndexOf('</feed>');
  if (!feedMatch || feedEnd < feedMatch.index) throw new Error('releases Atom feed is malformed');
  const body = clean.slice(feedMatch.index, feedEnd);
  const notesByTag = new Map<string, string>();
  let entries = 0;
  let cursor = 0;
  while (cursor < body.length) {
    const entryStart = body.indexOf('<entry', cursor);
    if (entryStart < 0) break;
    const next = body[entryStart + '<entry'.length];
    if (next && !/[\s/>]/.test(next)) { cursor = entryStart + '<entry'.length; continue; }
    const entryOpenEnd = body.indexOf('>', entryStart);
    if (entryOpenEnd < 0) throw new Error('releases Atom feed has an unclosed entry');
    entries++;
    if (body[entryOpenEnd - 1] === '/') { cursor = entryOpenEnd + 1; continue; }
    const entryEnd = body.indexOf('</entry>', entryOpenEnd + 1);
    if (entryEnd < 0) throw new Error('releases Atom feed has an unclosed entry');
    let notes = '';
    const entry = stripElementBlocks(stripElementBlocks(body.slice(entryOpenEnd + 1, entryEnd), 'summary'), 'content', (attributes, content) => {
      if (parseXmlAttributes(attributes).type === 'html') notes = atomReleaseNotes(content);
    });
    for (const match of entry.matchAll(/<link\b([^>]*)\/?>/g)) {
      const attrs = parseXmlAttributes(match[1] ?? '');
      if (attrs.rel && attrs.rel !== 'alternate') continue;
      if (!attrs.href) continue;
      const tag = extractReleaseTag(attrs.href, atomUrl, webBase);
      if (tag && !notesByTag.has(tag)) notesByTag.set(tag, notes);
    }
    cursor = entryEnd + '</entry>'.length;
  }
  return { notesByTag, entries };
}

async function listReleasesFromApi(url: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown[]> {
  const list = parseJson((await get(url, { timeoutMs, signal })).toString('utf8'));
  if (!Array.isArray(list)) throw new Error(`${url} did not return a list of releases`);
  return list;
}

// Throws when the list cannot be read, so the caller can fall back to the release already on this machine.
// STRADDLE_WIZARD_RELEASES points at another URL serving the same JSON as the GitHub releases API (mirrors, tests).
// On the default GitHub path, resolve via github.com redirects/Atom first to avoid the 60 req/hr api.github.com limit.
export async function listReleases(env: NodeJS.ProcessEnv, endpoints: ReleaseEndpoints = {}, signal?: AbortSignal): Promise<unknown> {
  if (isOffline(env)) throw new Error('STRADDLE_WIZARD_OFFLINE is set');
  const timeoutMs = endpoints.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (env.STRADDLE_WIZARD_RELEASES) return listReleasesFromApi(env.STRADDLE_WIZARD_RELEASES, timeoutMs, signal);

  const webBase = new URL(endpoints.webUrl ?? PLUGIN_RELEASES.webUrl);
  const apiUrl = endpoints.apiUrl ?? PLUGIN_RELEASES.url;
  let latestTag: string | undefined;

  try {
    latestTag = await resolveLatestTag(webBase, timeoutMs, signal);
    const atomUrl = `${webRoot(webBase)}.atom`;
    const xml = (await get(atomUrl, { timeoutMs, signal, accept: 'application/atom+xml, application/xml, text/xml' })).toString('utf8');
    const { notesByTag, entries } = parseReleasesAtom(xml, atomUrl, webBase);
    const latest = { version: latestTag.slice(1) };
    const records = [releaseRecord(webBase, latestTag, notesByTag.get(latestTag))];
    // Atom includes previews. Only use compatible history below the authoritative latest redirect.
    for (const [tag, notes] of notesByTag) {
      const version = tag.slice(1);
      if (inRange(version) && newestFirst({ version }, latest) > 0) records.push(releaseRecord(webBase, tag, notes));
    }
    if (inRange(latest.version) || records.length > 1 || (entries < ATOM_MAX_ENTRIES && notesByTag.has(latestTag))) return records;
    throw new Error(`no ${PLUGIN_RELEASES.range} release found in ${atomUrl}`);
  } catch (webError) {
    signal?.throwIfAborted();
    if (latestTag && inRange(latestTag.slice(1))) return [releaseRecord(webBase, latestTag)];
    try {
      return await listReleasesFromApi(apiUrl, timeoutMs, signal);
    } catch (apiError) {
      const why = (e: unknown) => e instanceof Error ? e.message : String(e);
      throw new Error(`${why(apiError)} (web release lookup also failed: ${why(webError)})`);
    }
  }
}

// Every published vX.Y.Z release, newest first. Drafts and prereleases never count.
function publishedReleases(list: unknown): Release[] {
  return (Array.isArray(list) ? list : []).flatMap((entry): Release[] => {
    const tag = text(field(entry, 'tag_name')) ?? '';
    const version = RELEASE_TAG.exec(tag)?.[1];
    if (!version || field(entry, 'draft') === true || field(entry, 'prerelease') === true) return [];
    const assets = field(entry, 'assets');
    const asset = (name: string) => text(field((Array.isArray(assets) ? assets : []).find((a) => field(a, 'name') === name), 'browser_download_url')) ?? '';
    return [{ tag, version, page: text(field(entry, 'html_url')) ?? tag, archiveUrl: asset(`straddle-plugin-${version}.zip`), sumsUrl: asset('SHA256SUMS'), notes: text(field(entry, 'body')) ?? '' }];
  }).sort(newestFirst);
}

// The newest published release in range, or why there is none.
export function pickRelease(list: unknown): Release | string {
  const releases = publishedReleases(list);
  const newest = releases.find((r) => inRange(r.version));
  if (!newest) {
    return releases[0]
      ? `The newest Straddle plugin release, ${releases[0].tag}, is outside this Wizard's ${PLUGIN_RELEASES.range} range. Update the Wizard, or pass --bundle <dir>.`
      : `No Straddle plugin release is published yet. Pass --bundle <dir> to use a local skills checkout.`;
  }
  if (!newest.archiveUrl || !newest.sumsUrl) return `Plugin release ${newest.tag} has no straddle-plugin-${newest.version}.zip and SHA256SUMS assets, so the Wizard cannot verify it.`;
  return newest;
}

// A published release newer than every one in range: it needs a newer Wizard.
export function newerOutsideRange(list: unknown): Release | null {
  const releases = publishedReleases(list);
  const newest = releases.find((r) => inRange(r.version));
  return releases[0] && !inRange(releases[0].version) && (!newest || newestFirst(releases[0], newest) < 0) ? releases[0] : null;
}

// The releases after version `from` up to and including `to`, newest first.
export function releasesSince(list: unknown, from: string, to: Release): Release[] {
  return publishedReleases(list).filter((r) => newestFirst(r, { version: from }) < 0 && newestFirst(r, to) >= 0);
}

// A changelog line kit-release writes into every release, which says nothing about what changed.
const BUILD_STAMP = /^(Built by scripts\/kit-release\b|Verify straddle-plugin-)/;

// What a release's notes say changed, without kit-release's build stamp.
export function releaseNotes(release: Release): string[] {
  return release.notes.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() && !BUILD_STAMP.test(line.trim()));
}

const INTERNAL_COMMIT = /^(merge\b|(tests?|evals?|kit|ci|chore|docs?|no-mistakes)(\([^)]*\))?!?:)/i;

// A commit subject without the internal ticket and pull request references developers can't open.
export function tidySubject(subject: string): string {
  return subject
    .replace(/^ME-\d+(?:\/\d+)*:\s*/i, '')
    .replace(/\(\s*ME-\d+(?:\s*,\s*ME-\d+)*\s*\)/gi, '')
    .replace(/\[\s*ME-\d+(?:\s*,\s*ME-\d+)*\s*\]/gi, '')
    .replace(/\bME-\d+\b/gi, '')
    .replace(/\(\s*#\d+\s*\)/g, '')
    .replace(/#\d+\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([:;,!.?])/g, '$1')
    .trim();
}

export const compareUrl = (from: string, to: string) => `https://github.com/${PLUGIN_RELEASES.repository}/compare/${from}...${to}`;

// The subjects of the commits between two release tags that change the plugin for developers, oldest first.
// Reads the GitHub compare API beside the releases list (STRADDLE_WIZARD_RELEASES included). Throws when it can't.
export async function releaseCommits(env: NodeJS.ProcessEnv, from: string, to: string, endpoints: ReleaseEndpoints = {}, signal?: AbortSignal): Promise<string[]> {
  if (isOffline(env)) throw new Error('STRADDLE_WIZARD_OFFLINE is set');
  const base = (env.STRADDLE_WIZARD_RELEASES || endpoints.apiUrl || PLUGIN_RELEASES.url).replace(/\/releases\/?(?:\?.*)?$/, '');
  const commits = field(parseJson((await get(`${base}/compare/${from}...${to}`, { mode: 'compare', timeoutMs: endpoints.timeoutMs, signal })).toString('utf8')), 'commits');
  if (!Array.isArray(commits)) throw new Error(`${base}/compare/${from}...${to} did not return a list of commits`);
  return commits.flatMap((commit) => {
    const parents = field(commit, 'parents');
    const subject = (text(field(field(commit, 'commit'), 'message')) ?? '').split('\n')[0]!.trim();
    const tidy = tidySubject(subject);
    return (Array.isArray(parents) && parents.length > 1) || !tidy || INTERNAL_COMMIT.test(tidy) ? [] : [tidy];
  });
}

// The plugin archive kit-release builds: a zip of stored (uncompressed) regular files. Returns why it cannot be
// unpacked, or null once every entry is written under dest.
function unzipStored(zip: Buffer, dest: string): string | null {
  try {
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) return 'not a zip archive';
    let at = zip.readUInt32LE(end + 16);
    for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
      if (zip.readUInt32LE(at) !== 0x02014b50) return 'corrupt zip directory';
      const method = zip.readUInt16LE(at + 10);
      const size = zip.readUInt32LE(at + 20);
      const nameLength = zip.readUInt16LE(at + 28);
      const mode = zip.readUInt32LE(at + 38) >>> 16;
      const local = zip.readUInt32LE(at + 42);
      const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
      if (name.startsWith('/') || name.includes('\\') || name.split('/').some((part) => ['', '.', '..'].includes(part))) return `${name}: unsafe path`;
      if (method !== 0 || (mode & 0o170000) !== 0o100000) return `${name}: not a stored regular file`;
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      if (start + size > zip.length) return `${name}: truncated`;
      mkdirSync(dirname(join(dest, name)), { recursive: true });
      writeFileSync(join(dest, name), zip.subarray(start, start + size), { mode: mode & 0o755 });
    }
    return null;
  } catch (error) {
    return `corrupt zip archive (${error instanceof Error ? error.message : String(error)})`;
  }
}

// Verifies a release archive against the release's SHA256SUMS and this Wizard's range, then unpacks it into dest,
// which must not exist yet. kit-release check --wizard-tarball runs this on a plugin release before it is published.
export function unpackRelease(release: { version: string; archive: Uint8Array; sums: string }, dest: string): BundleCheck {
  const name = `straddle-plugin-${release.version}.zip`;
  if (!inRange(release.version)) return { ok: false, reason: `Plugin release ${release.version} is outside this Wizard's ${PLUGIN_RELEASES.range} range.` };
  const listed = release.sums.split('\n').map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim())).find((m) => m?.[2] === name)?.[1];
  const actual = createHash('sha256').update(release.archive).digest('hex');
  if (listed !== actual) return { ok: false, reason: `${name} (sha256 ${actual}) does not match the release's SHA256SUMS (${listed ?? 'not listed'}); the Wizard refuses it.` };
  if (existsSync(dest)) return { ok: false, reason: `${dest} already exists.` };
  const problem = unzipStored(Buffer.from(release.archive), dest);
  if (problem) return { ok: false, reason: `${name}: ${problem}` };
  const check = readPlugin(dest, 'release');
  if (check.ok && check.bundle.pluginVersion !== release.version) return { ok: false, reason: `${name} holds plugin ${check.bundle.pluginVersion}, not ${release.version}.` };
  return check;
}

// `keptEdits`: where the cached release went when it had been edited, so the clean release could take its place.
export type Downloaded = BundleCheck & { keptEdits: KeptEdits | null };

// Downloads a release and its SHA256SUMS, verifies them, and only then replaces the cached release. A cached copy that
// no longer matches what the Wizard verified is moved into editedDir, never deleted.
export async function downloadRelease(release: Release, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Downloaded> {
  if (isOffline(env)) return { ok: false, reason: 'Downloading plugin release is disabled while STRADDLE_WIZARD_OFFLINE is set.', keptEdits: null };
  let archive: Buffer;
  let sums: string;
  try {
    [archive, sums] = await Promise.all([get(release.archiveUrl, { signal }), get(release.sumsUrl, { signal }).then((b) => b.toString('utf8'))]);
    signal?.throwIfAborted();
  } catch (error) {
    return { ok: false, reason: `Downloading plugin release ${release.tag} failed: ${error instanceof Error ? error.message : String(error)}`, keptEdits: null };
  }
  const dir = releaseDir(env);
  const cacheRoot = dirname(dir);
  const unique = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const staging = join(cacheRoot, `plugin.partial.${unique}`);
  const recordTmp = join(cacheRoot, `release.json.tmp.${unique}`);
  try {
    const check = unpackRelease({ version: release.version, archive, sums }, staging);
    if (!check.ok) return { ...check, keptEdits: null };
    const archiveSha256 = createHash('sha256').update(archive).digest('hex');
    const files = fileDigests(staging, cachedPaths(staging));
    const entries = cacheEntries(staging);
    writeFileSync(recordTmp, `${JSON.stringify({ version: release.version, release: release.page, archiveSha256, contentSha256: check.bundle.contentSha256, files, entries }, null, 2)}\n`);
    // Only publication touches the shared paths. Never inspect or move another
    // writer's newly installed directory before it has published its record.
    return withFileLock(recordPath(env), () => {
      const edited = inspectEdits(env);
      const keptEdits = edited ? setAside(edited, env) : null;
      rmSync(dir, { recursive: true, force: true });
      renameSync(staging, dir);
      renameSync(recordTmp, recordPath(env));
      return { ...inspectCachedRelease(env), keptEdits };
    }, 'publish');
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(recordTmp, { force: true });
  }
}
