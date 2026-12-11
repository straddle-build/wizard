import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadCachedRelease, loadLocalBundle, type Bundle } from './bundle.ts';
import { discover, globPattern, isStraddleSdkVersion, openRegular, type RepoFacts, type StraddleNotification } from './discovery.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import { sanitize } from './tui.ts';
import { WIZARD_VERSION } from './version.ts';

export const UPGRADE_REPORT_FILE = 'straddle-upgrade-report.md';

export const UPGRADE_ADD_CAPABILITIES = [
  'charges', 'payouts', 'bridge', 'paykeys', 'embed', 'webhooks', 'returns',
] as const;

// Type-compatible with AddCapability in src/add.ts (replaced with an import in Wave 2).
export type UpgradeAddCapability = (typeof UPGRADE_ADD_CAPABILITIES)[number];
export type UpgradeDataSource = 'live' | 'cache' | 'bundle' | 'bundled-fallback';
export type UpgradeSdkStatus =
  | 'up-to-date' | 'patch-available' | 'minor-available' | 'major-available' | 'unknown-installed' | 'no-sdk';
export type UpgradeSdkId = 'typescript' | 'python' | 'ruby' | 'dotnet' | 'go';

export interface UpgradeGapItem {
  id: string;
  kind: 'breaking-change' | 'deprecation';
  severity: 'required' | 'recommended';
  title: string;
  summary: string;
  action: string;
  version?: string;
  source: UpgradeDataSource;
  url?: string;
  affectedCount?: number;
  affectedResources?: string[];
  examples?: string[];
}

export interface UpgradeFeatureItem {
  id: string;
  title: string;
  summary: string;
  relevance: string;
  addCapability: UpgradeAddCapability | null;
  command: string | null;
  date?: string;
  source: UpgradeDataSource;
  url?: string;
}

export interface UpgradeSourceInfo {
  source: UpgradeDataSource;
  url?: string;
  cachedAt?: string;
  bundleVersion?: string;
  detail?: string;
}

export interface UpgradeSourcesReport {
  registry: UpgradeSourceInfo;
  releases: UpgradeSourceInfo;
  changelog: UpgradeSourceInfo;
}

export interface UpgradeSdkReleaseNote {
  version: string;
  tag: string;
  publishedAt: string | null;
  url: string | null;
  breakingCount: number;
  breakingResources: string[];
  breakingHighlights: string[];
  deprecations: string[];
  features: string[];
}

export interface UpgradeChangelogItem {
  date: string;
  isoDate: string | null;
  title: string;
  summary: string;
  kind: 'breaking-change' | 'deprecation' | 'feature';
  capabilities: UpgradeAddCapability[];
  url: string | null;
}

export interface UpgradeSdkReport {
  id: UpgradeSdkId | null;
  language: string;
  packageName: string | null;
  recommendedPackage: string | null;
  legacyPackage: boolean;
  manifest: string | null;
  registry: string | null;
  installedVersion: string | null;
  declaredVersion: string | null;
  installedPrecision: 'exact' | 'declared' | 'unknown' | 'none';
  installedSource: string | null;
  latestVersion: string | null;
  status: UpgradeSdkStatus;
  upgradeCommand: string | null;
  releasesUrl: string | null;
  releasesBetween: UpgradeSdkReleaseNote[];
}

export interface UpgradeReport {
  repo: string;
  checkedAt: string;
  sdk: UpgradeSdkReport;
  directApi: boolean;
  detectedCapabilities: UpgradeAddCapability[];
  detectedNotifications: StraddleNotification[];
  requiredChanges: UpgradeGapItem[];
  optionalFeatures: UpgradeFeatureItem[];
  sources: UpgradeSourcesReport;
  warnings: string[];
  canApplyUpgrade: boolean;
  recommendedTargetVersion: string | null;
}

export interface UpgradeAuditOptions {
  repo: string;
  exclude?: readonly string[];
  facts?: RepoFacts;
  env?: NodeJS.ProcessEnv;
  bundle?: Bundle | null;
  bundlePath?: string;
  offline?: boolean;
  timeoutMs?: number;
  registryUrl?: string;
  releasesUrl?: string;
  changelogUrl?: string;
  now?: Date;
}

export interface UpgradeSdkCatalogEntry {
  readonly id: UpgradeSdkId;
  readonly language: string;
  readonly packageName: string;
  readonly registry: string;
  readonly registryUrl: string;
  readonly registryEndpointPath: string;
  readonly releasesAtomUrl: string;
  readonly releasesPageUrl: string;
  readonly bundledVersion: string;
  readonly upgradeCommand: (targetVersion: string | null) => string;
}

export const STRADDLE_CHANGELOG_URL = 'https://docs.straddle.com/changelog.md';
export const STRADDLE_CHANGELOG_PAGE_URL = 'https://docs.straddle.com/changelog';

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_REGISTRY_BYTES = 512 * 1024;
const MAX_RELEASES_BYTES = 2 * 1024 * 1024;
const MAX_CHANGELOG_BYTES = 1024 * 1024;
const MAX_LOCAL_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_BYTES = 512 * 1024;
const MAX_ATOM_ENTRIES = 60;
const MAX_CHANGELOG_ENTRIES = 50;
const MAX_BREAK_HIGHLIGHTS = 5;
const MAX_NOTE_HIGHLIGHTS = 4;
const CACHE_SCHEMA_VERSION = 1;

export const SDK_CATALOG: Readonly<Record<UpgradeSdkId, UpgradeSdkCatalogEntry>> = {
  typescript: {
    id: 'typescript',
    language: 'TypeScript',
    packageName: '@straddlecom/straddle',
    registry: 'npm',
    registryUrl: 'https://registry.npmjs.org/@straddlecom/straddle/latest',
    registryEndpointPath: '/@straddlecom/straddle/latest',
    releasesAtomUrl: 'https://github.com/straddle-build/straddle-typescript/releases.atom',
    releasesPageUrl: 'https://github.com/straddle-build/straddle-typescript/releases',
    bundledVersion: '1.0.4',
    upgradeCommand: (v) => (v ? `npm install @straddlecom/straddle@^${v}` : 'npm install @straddlecom/straddle@latest'),
  },
  python: {
    id: 'python',
    language: 'Python',
    packageName: 'straddle',
    registry: 'PyPI',
    registryUrl: 'https://pypi.org/pypi/straddle/json',
    registryEndpointPath: '/pypi/straddle/json',
    releasesAtomUrl: 'https://github.com/straddle-build/straddle-python/releases.atom',
    releasesPageUrl: 'https://github.com/straddle-build/straddle-python/releases',
    bundledVersion: '1.0.5',
    upgradeCommand: (v) => (v ? `pip install --upgrade "straddle>=${v}"` : 'pip install --upgrade straddle'),
  },
  ruby: {
    id: 'ruby',
    language: 'Ruby',
    packageName: 'straddle',
    registry: 'RubyGems',
    registryUrl: 'https://rubygems.org/api/v1/gems/straddle.json',
    registryEndpointPath: '/api/v1/gems/straddle.json',
    releasesAtomUrl: 'https://github.com/straddle-build/straddle-ruby/releases.atom',
    releasesPageUrl: 'https://github.com/straddle-build/straddle-ruby/releases',
    bundledVersion: '1.0.4',
    upgradeCommand: (v) => (v ? `bundle update straddle # target >= ${v}` : 'bundle update straddle'),
  },
  dotnet: {
    id: 'dotnet',
    language: 'C#',
    packageName: 'Straddle',
    registry: 'NuGet',
    registryUrl: 'https://api.nuget.org/v3-flatcontainer/straddle/index.json',
    registryEndpointPath: '/v3-flatcontainer/straddle/index.json',
    releasesAtomUrl: 'https://github.com/straddle-build/straddle-dotnet/releases.atom',
    releasesPageUrl: 'https://github.com/straddle-build/straddle-dotnet/releases',
    bundledVersion: '1.0.4',
    upgradeCommand: (v) => (v ? `dotnet add package Straddle --version ${v}` : 'dotnet add package Straddle'),
  },
  go: {
    id: 'go',
    language: 'Go',
    packageName: 'github.com/straddle-build/straddle-go',
    registry: 'Go module proxy',
    registryUrl: 'https://proxy.golang.org/github.com/straddle-build/straddle-go/@latest',
    registryEndpointPath: '/github.com/straddle-build/straddle-go/@latest',
    releasesAtomUrl: 'https://github.com/straddle-build/straddle-go/releases.atom',
    releasesPageUrl: 'https://github.com/straddle-build/straddle-go/releases',
    bundledVersion: '1.0.4',
    upgradeCommand: (v) => (v ? `go get github.com/straddle-build/straddle-go@v${v} && go mod tidy` : 'go get github.com/straddle-build/straddle-go@latest && go mod tidy'),
  },
};

export const SDK_IDS: readonly UpgradeSdkId[] = ['typescript', 'python', 'ruby', 'dotnet', 'go'];

export interface Semver { readonly major: number; readonly minor: number; readonly patch: number; readonly raw: string }

const STRICT_SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;
const SEMVER_IN_CONSTRAINT = /(?:^|[\s^~<>=!,(\[])v?(\d+)\.(\d+)(?:\.(\d+))?(?![A-Za-z0-9.-]*-[A-Za-z0-9])/;
const PRERELEASE_MARKER = /\d+\.\d+\.\d+-[A-Za-z0-9]/;

export function parseSemver(raw: string): Semver | null {
  const match = STRICT_SEMVER.exec(sanitize(raw).trim());
  if (!match) return null;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

export function compareSemver(a: Semver, b: Semver): number {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

export function extractConstraintSemver(raw: string): { version: string; exact: boolean } | null {
  const cleaned = sanitize(raw).trim();
  if (!cleaned || !isStraddleSdkVersion(cleaned) || PRERELEASE_MARKER.test(cleaned)) return null;
  const exact = parseSemver(cleaned);
  if (exact) return { version: exact.raw, exact: true };
  const pinned = /^={1,2}\s*v?(\d+\.\d+\.\d+)$/.exec(cleaned);
  if (pinned) {
    const parsed = parseSemver(pinned[1]!);
    if (parsed) return { version: parsed.raw, exact: true };
  }
  const match = SEMVER_IN_CONSTRAINT.exec(cleaned);
  if (!match) return null;
  const sv = parseSemver(`${match[1]}.${match[2]}.${match[3] ?? '0'}`);
  return sv ? { version: sv.raw, exact: false } : null;
}

export function classifySdkStatus(hasSdk: boolean, installed: string | null, latest: string | null): UpgradeSdkStatus {
  if (!hasSdk) return 'no-sdk';
  const inst = installed ? parseSemver(installed) : null;
  if (!inst) return 'unknown-installed';
  const lat = latest ? parseSemver(latest) : null;
  if (!lat || compareSemver(inst, lat) >= 0) return 'up-to-date';
  if (lat.major > inst.major) return 'major-available';
  if (lat.minor > inst.minor) return 'minor-available';
  return 'patch-available';
}

function cleanText(raw: string, maxLen = 400): string {
  const value = redact(sanitize(raw)).replace(/\s+/g, ' ').trim();
  return value.length <= maxLen ? value : `${value.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch { return false; }
}

function isUpgradeAddCapability(value: unknown): value is UpgradeAddCapability {
  return typeof value === 'string' && (UPGRADE_ADD_CAPABILITIES as readonly string[]).includes(value);
}

export function upgradeCachePath(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), '.cache'), 'straddle-wizard', 'upgrade-cache.json');
}

export function resolveSdkForFacts(facts: RepoFacts): { entry: UpgradeSdkCatalogEntry | null; legacyPackage: boolean } {
  const sdk = facts.straddleSdk;
  if (sdk) {
    const pkg = sdk.package.trim();
    const pkgLower = pkg.toLowerCase();
    const manifestLower = sdk.manifest.toLowerCase();
    if (pkg === '@straddlecom/straddle') return { entry: SDK_CATALOG.typescript, legacyPackage: false };
    if (pkg === 'Straddle' || (pkgLower === 'straddle' && manifestLower.endsWith('.csproj'))) return { entry: SDK_CATALOG.dotnet, legacyPackage: false };
    if (pkg === 'github.com/straddle-build/straddle-go' || pkg.startsWith('github.com/straddle-build/straddle-go/')) return { entry: SDK_CATALOG.go, legacyPackage: false };
    if (pkg === 'github.com/straddleio/straddle-go' || pkg.startsWith('github.com/straddleio/straddle-go/')) return { entry: SDK_CATALOG.go, legacyPackage: true };
    if (pkgLower === 'straddle') {
      if (manifestLower.endsWith('gemfile') || facts.language.value === 'Ruby') return { entry: SDK_CATALOG.ruby, legacyPackage: false };
      if (facts.language.value === 'C#') return { entry: SDK_CATALOG.dotnet, legacyPackage: false };
      return { entry: SDK_CATALOG.python, legacyPackage: false };
    }
  }
  const byLanguage: Partial<Record<string, UpgradeSdkId>> = {
    TypeScript: 'typescript', JavaScript: 'typescript', Python: 'python', Ruby: 'ruby', 'C#': 'dotnet', Go: 'go',
  };
  const id = byLanguage[facts.language.value];
  return { entry: id ? SDK_CATALOG[id] : null, legacyPackage: false };
}

function readRegularFileBounded(root: string, relPath: string, exclude: readonly string[], maxBytes: number): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  if (exclude.some((g) => new RegExp(globPattern(g)).test(normalized))) return null;

  let current = root;
  const segments = normalized.split('/');
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!);
    let info;
    try { info = lstatSync(current); } catch { return null; }
    if (info.isSymbolicLink()) return null;
    if (i < segments.length - 1 && !info.isDirectory()) return null;
  }

  const opened = openRegular(current);
  if (!opened) return null;
  try {
    if (opened.size > maxBytes) return null;
    return readFileSync(opened.fd, 'utf8');
  } catch { return null; } finally { closeSync(opened.fd); }
}

function resolveInstalledSdkVersion(
  repo: string,
  sdk: RepoFacts['straddleSdk'],
  entry: UpgradeSdkCatalogEntry | null,
  exclude: readonly string[],
): { installedVersion: string | null; declaredVersion: string | null; precision: UpgradeSdkReport['installedPrecision']; source: string | null } {
  if (!sdk || !entry) return { installedVersion: null, declaredVersion: null, precision: 'none', source: null };

  const declaredRaw = sanitize(sdk.version).trim();
  const declaredVersion = declaredRaw && isStraddleSdkVersion(declaredRaw) ? declaredRaw : null;
  const manifestDir = dirname(sdk.manifest) === '.' ? '' : dirname(sdk.manifest);
  const rel = (name: string) => (manifestDir ? `${manifestDir}/${name}` : name);

  if (entry.id === 'typescript') {
    const nmRel = rel('node_modules/@straddlecom/straddle/package.json');
    const nmText = readRegularFileBounded(repo, nmRel, exclude, 128 * 1024);
    const nmVer = nmText ? parseSemver(text(field(parseJson(nmText), 'version')) ?? '') : null;
    if (nmVer) return { installedVersion: nmVer.raw, declaredVersion, precision: 'exact', source: nmRel };

    for (const lockRel of [rel('package-lock.json'), ...(manifestDir ? ['package-lock.json'] : [])]) {
      const lockText = readRegularFileBounded(repo, lockRel, exclude, MAX_LOCAL_METADATA_BYTES);
      if (!lockText) continue;
      const parsed = parseJson(lockText);
      const lockVer =
        parseSemver(text(field(field(field(parsed, 'packages'), 'node_modules/@straddlecom/straddle'), 'version')) ?? '')
        ?? parseSemver(text(field(field(field(parsed, 'dependencies'), '@straddlecom/straddle'), 'version')) ?? '');
      if (lockVer) return { installedVersion: lockVer.raw, declaredVersion, precision: 'exact', source: lockRel };
    }
  } else if (entry.id === 'ruby') {
    const lockRel = rel('Gemfile.lock');
    const lockText = readRegularFileBounded(repo, lockRel, exclude, MAX_LOCAL_METADATA_BYTES);
    const ver = lockText ? parseSemver(/^\s{4}straddle\s+\((\d+\.\d+\.\d+)\)\s*$/m.exec(lockText)?.[1] ?? '') : null;
    if (ver) return { installedVersion: ver.raw, declaredVersion, precision: 'exact', source: lockRel };
  } else if (entry.id === 'python') {
    for (const lockName of ['uv.lock', 'poetry.lock']) {
      const lockRel = rel(lockName);
      const lockText = readRegularFileBounded(repo, lockRel, exclude, MAX_LOCAL_METADATA_BYTES);
      const ver = lockText ? parseSemver(/\[\[package\]\][\s\S]{0,300}?name\s*=\s*"straddle"[\s\S]{0,200}?version\s*=\s*"(\d+\.\d+\.\d+)"/.exec(lockText)?.[1] ?? '') : null;
      if (ver) return { installedVersion: ver.raw, declaredVersion, precision: 'exact', source: lockRel };
    }
  }

  const parsed = declaredVersion ? extractConstraintSemver(declaredVersion) : null;
  if (parsed) {
    return { installedVersion: parsed.version, declaredVersion, precision: parsed.exact ? 'exact' : 'declared', source: sdk.manifest };
  }
  return { installedVersion: null, declaredVersion, precision: 'unknown', source: sdk.manifest };
}

async function fetchBoundedText(url: string, opts: { timeoutMs: number; maxBytes: number; accept?: string }): Promise<string> {
  if (!isValidHttpUrl(url)) throw new Error(`Invalid URL scheme for ${cleanText(url, 120)}`);
  const headers: Record<string, string> = { 'user-agent': `straddle-wizard/${WIZARD_VERSION}` };
  if (opts.accept) headers.accept = opts.accept;

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status} from ${cleanText(url, 120)}`);
  }

  const declaredSize = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declaredSize) && declaredSize > opts.maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Response exceeded ${opts.maxBytes} byte limit from ${cleanText(url, 120)}`);
  }

  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${opts.maxBytes} byte limit from ${cleanText(url, 120)}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function resolveRegistryUrl(entry: UpgradeSdkCatalogEntry, override?: string): string {
  const raw = override?.trim();
  if (!raw) return entry.registryUrl;
  try {
    const parsed = new URL(raw);
    return parsed.pathname === '/' || parsed.pathname === '' ? `${parsed.origin}${entry.registryEndpointPath}` : raw;
  } catch { return raw; }
}

function highestStableSemver(candidates: Iterable<string>): string | null {
  let highest: Semver | null = null;
  for (const raw of candidates) {
    const sv = parseSemver(raw);
    if (sv && (!highest || compareSemver(sv, highest) > 0)) highest = sv;
  }
  return highest?.raw ?? null;
}

export function parseRegistryLatestVersion(sdkId: UpgradeSdkId, body: string): string | null {
  const parsed = parseJson(body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  switch (sdkId) {
    case 'typescript':
    case 'ruby':
      return parseSemver(text(field(parsed, 'version')) ?? '')?.raw ?? null;
    case 'python': {
      const direct = parseSemver(text(field(field(parsed, 'info'), 'version')) ?? '');
      if (direct) return direct.raw;
      const releases = field(parsed, 'releases');
      if (!releases || typeof releases !== 'object' || Array.isArray(releases)) return null;
      const stableKeys = Object.entries(releases)
        .filter(([, files]) => !(Array.isArray(files) && files.length > 0 && files.every((f) => field(f, 'yanked') === true)))
        .map(([key]) => key);
      return highestStableSemver(stableKeys);
    }
    case 'dotnet': {
      const versions = field(parsed, 'versions');
      return Array.isArray(versions) ? highestStableSemver(versions.filter((v): v is string => typeof v === 'string')) : null;
    }
    case 'go': {
      const version = text(field(parsed, 'Version')) ?? text(field(parsed, 'version'));
      return version ? (parseSemver(version.replace(/^v/, ''))?.raw ?? null) : null;
    }
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-fA-F]+);/g, (full, entity: string) => {
    if (entity[0] !== '#') return XML_ENTITIES[entity]!;
    const code = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
  });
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

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]!] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function extractElement(xml: string, tagName: string): { attrs: Record<string, string>; content: string } | null {
  const open = `<${tagName}`;
  const close = `</${tagName}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(open, cursor);
    if (start < 0) return null;
    const next = xml[start + open.length];
    if (next && !/[\s/>]/.test(next)) { cursor = start + open.length; continue; }
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) return null;
    const attrs = parseXmlAttributes(xml.slice(start + open.length, openEnd));
    if (xml[openEnd - 1] === '/') return { attrs, content: '' };
    const closeStart = xml.indexOf(close, openEnd + 1);
    if (closeStart < 0) return null;
    return { attrs, content: xml.slice(openEnd + 1, closeStart) };
  }
  return null;
}

const RESOURCE_DOMAIN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['charges', /\bcharges?\b/i],
  ['payouts', /\bpayouts?\b/i],
  ['paykeys', /\bpaykeys?\b/i],
  ['bridge', /\bbridge\b/i],
  ['customers', /\bcustomers?\b/i],
  ['embed', /\bembed\b|\baccounts?\b|\bonboarding\b/i],
  ['webhooks', /\bwebhooks?\b|\bevents?\b/i],
  ['funding-events', /\bfunding[_ -]?events?\b/i],
  ['reports', /\breports?\b/i],
  ['errors', /\berror(?:s|response)?\b|\bstatus_details\b/i],
];

function htmlToStructuredLines(escapedHtml: string): string[] {
  const html = stripXmlComments(decodeEntities(escapedHtml));
  const marked = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _lvl: string, inner: string) => `\n## ${inner}\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:br|hr|\/(?:p|li|div|blockquote|pre|tr))\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(marked).split(/\r?\n/).map((l) => cleanText(l, 300)).filter(Boolean);
}

function summarizeReleaseLines(lines: readonly string[]): Pick<
  UpgradeSdkReleaseNote,
  'breakingCount' | 'breakingResources' | 'breakingHighlights' | 'deprecations' | 'features'
> {
  let section: 'none' | 'breaking' | 'deprecation' | 'features' | 'other' = 'none';
  const breaking: string[] = [];
  const deprecations: string[] = [];
  const features: string[] = [];
  const resources = new Set<string>();
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const headingMatch = /^#{1,6}\s*(.+)$/.exec(rawLine);
    if (headingMatch) {
      const heading = headingMatch[1]!.toLowerCase();
      section = /breaking\s+change|⚠/i.test(heading) ? 'breaking'
        : /deprecat/i.test(heading) ? 'deprecation'
        : /feature|added|enhancement|new\b/i.test(heading) ? 'features'
        : 'other';
      continue;
    }
    const bullet = rawLine.replace(/^[-*•]\s+/, '').trim();
    if (!bullet || /^(?:full changelog|what'?s changed|commits?:?)/i.test(bullet)) continue;
    const key = bullet.toLowerCase();

    if (section === 'breaking' || /\bbreaking(?:\s+change)?:/i.test(bullet)) {
      for (const [domain, pattern] of RESOURCE_DOMAIN_PATTERNS) {
        if (pattern.test(bullet)) resources.add(domain);
      }
      if (!seen.has(`b:${key}`)) { seen.add(`b:${key}`); breaking.push(bullet); }
    } else if (section === 'deprecation' || /\bdeprecated\b/i.test(bullet)) {
      if (!seen.has(`d:${key}`)) { seen.add(`d:${key}`); deprecations.push(bullet); }
    } else if (section === 'features' && !seen.has(`f:${key}`)) {
      seen.add(`f:${key}`);
      features.push(bullet);
    }
  }

  return {
    breakingCount: breaking.length,
    breakingResources: [...resources].slice(0, 8),
    breakingHighlights: breaking.slice(0, MAX_BREAK_HIGHLIGHTS),
    deprecations: deprecations.slice(0, MAX_NOTE_HIGHLIGHTS),
    features: features.slice(0, MAX_NOTE_HIGHLIGHTS),
  };
}

function extractVersionTagFromAtomEntry(entryXml: string): { tag: string; version: string; url: string | null } | null {
  let linkHref: string | null = null;
  for (const match of entryXml.matchAll(/<link\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttributes(match[1] ?? '');
    if ((attrs.rel && attrs.rel !== 'alternate') || !attrs.href || !isValidHttpUrl(attrs.href)) continue;
    linkHref = attrs.href;
    const tagMatch = /\/releases\/tag\/(v?\d+\.\d+\.\d+)(?:$|[/?#])/.exec(attrs.href);
    const sv = tagMatch ? parseSemver(tagMatch[1]!) : null;
    if (sv) return { tag: tagMatch![1]!, version: sv.raw, url: attrs.href };
  }

  const titleEl = extractElement(entryXml, 'title');
  if (titleEl) {
    const titleMatch = /(?:^|\s)(v?\d+\.\d+\.\d+)(?![A-Za-z0-9.-]*-[A-Za-z0-9])(?:$|\s|:)/.exec(cleanText(decodeEntities(titleEl.content), 120));
    const sv = titleMatch ? parseSemver(titleMatch[1]!) : null;
    if (sv) return { tag: titleMatch![1]!, version: sv.raw, url: linkHref };
  }

  const idEl = extractElement(entryXml, 'id');
  const idMatch = idEl ? /(?:\/|:)(v?\d+\.\d+\.\d+)$/.exec(decodeEntities(idEl.content).trim()) : null;
  const idSv = idMatch ? parseSemver(idMatch[1]!) : null;
  return idSv ? { tag: idMatch![1]!, version: idSv.raw, url: linkHref } : null;
}

export function parseSdkReleasesAtom(xml: string): UpgradeSdkReleaseNote[] {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) throw new Error('Releases Atom feed contains disallowed XML DTD or entity declarations');
  const cleaned = stripXmlComments(xml);
  const feedMatch = /<feed(?:\s|>)/.exec(cleaned);
  const feedEnd = cleaned.lastIndexOf('</feed>');
  if (!feedMatch || feedEnd < feedMatch.index) throw new Error('Releases Atom feed is malformed');

  const body = cleaned.slice(feedMatch.index, feedEnd);
  const notes: UpgradeSdkReleaseNote[] = [];
  const seen = new Set<string>();
  let cursor = 0;

  while (cursor < body.length && notes.length < MAX_ATOM_ENTRIES) {
    const start = body.indexOf('<entry', cursor);
    if (start < 0) break;
    const next = body[start + '<entry'.length];
    if (next && !/[\s/>]/.test(next)) { cursor = start + '<entry'.length; continue; }
    const openEnd = body.indexOf('>', start);
    if (openEnd < 0) throw new Error('Releases Atom feed has an unclosed entry');
    if (body[openEnd - 1] === '/') { cursor = openEnd + 1; continue; }
    const closeStart = body.indexOf('</entry>', openEnd + 1);
    if (closeStart < 0) throw new Error('Releases Atom feed has an unclosed entry');

    const entryXml = body.slice(openEnd + 1, closeStart);
    cursor = closeStart + '</entry>'.length;

    const extracted = extractVersionTagFromAtomEntry(entryXml);
    if (!extracted || seen.has(extracted.version)) continue;
    seen.add(extracted.version);

    const updatedEl = extractElement(entryXml, 'updated') ?? extractElement(entryXml, 'published');
    const contentEl = extractElement(entryXml, 'content') ?? extractElement(entryXml, 'summary');
    const isHtml = contentEl !== null && (contentEl.attrs.type === 'html' || contentEl.attrs.type === 'xhtml' || /&lt;\/?[a-z]/i.test(contentEl.content));
    const lines = !contentEl ? []
      : isHtml ? htmlToStructuredLines(contentEl.content)
      : decodeEntities(contentEl.content).split(/\r?\n/).map((l) => cleanText(l, 300)).filter(Boolean);

    notes.push({
      version: extracted.version,
      tag: extracted.tag,
      publishedAt: updatedEl ? cleanText(decodeEntities(updatedEl.content), 64) || null : null,
      url: extracted.url,
      ...summarizeReleaseLines(lines),
    });
  }

  return notes.sort((a, b) => compareSemver(parseSemver(b.version)!, parseSemver(a.version)!));
}

export function filterReleasesBetween(
  releases: readonly UpgradeSdkReleaseNote[],
  installedVersion: string | null,
  latestVersion: string | null,
): UpgradeSdkReleaseNote[] {
  const inst = installedVersion ? parseSemver(installedVersion) : null;
  const lat = latestVersion ? parseSemver(latestVersion) : null;
  return releases.filter((entry) => {
    const sv = parseSemver(entry.version);
    if (!sv) return false;
    if (lat && compareSemver(sv, lat) > 0) return false;
    return inst ? compareSemver(sv, inst) > 0 : true;
  });
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'] as const;
const DATE_HEADING = /^(?:#{1,6}\s*)?(?:\*\*)?((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4})(?:\*\*)?\s*$/;

function parseHumanDateToIso(raw: string): string | null {
  const match = /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!.toLowerCase() as (typeof MONTHS)[number]) + 1;
  const day = Number(match[2]);
  const year = Number(match[3]);
  if (!month || day < 1 || day > 31 || year < 2000 || year > 2100) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const CHANGELOG_CAPABILITY_RULES: ReadonlyArray<readonly [UpgradeAddCapability, RegExp]> = [
  ['charges', /\bcharges?\b|\bbalance_check\b|\bauthorization\b|\bpay by bank\b/i],
  ['payouts', /\bpayouts?\b|\bdisbursements?\b/i],
  ['bridge', /\bbridge\b|\bstraddle-bridge\b|\bbalance preview\b|\blink(?:ing)? widget\b/i],
  ['paykeys', /\bpaykeys?\b|\bunblock\b|\bpaykey review\b/i],
  ['embed', /\bembed\b|\bonboarding\b|\bself-service capabilities\b|\baccounts?\b|\bplatforms?\b/i],
  ['webhooks', /\bwebhooks?\b|\bevents?\b|\bnotifications?\b/i],
  ['returns', /\breturns?\b|\br29\b|\br01\b|\breversals?\b|\brefunds?\b|\bresubmits?\b|\bdisputes?\b/i],
];

function stripMarkdownNoise(raw: string): string {
  const preserved: string[] = [];
  const tokenized = decodeEntities(raw).replace(/`([^`]+)`/g, (_m, code: string) => `\uE000C${preserved.push(code) - 1}\uE001`);
  return tokenized
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<\/?(?:a|b|br|blockquote|code|details|div|em|h[1-6]|hr|i|li|ol|p|pre|section|span|strong|summary|table|tbody|td|th|thead|tr|ul)\b[^>]*>/gi, ' ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/[*~]/g, '')
    .replace(/(?<!\w)_+([^_\n]+?)_+(?!\w)/g, '$1')
    .replace(/\uE000C(\d+)\uE001/g, (_m, idx: string) => preserved[Number(idx)] ?? '');
}

export function parseChangelogMarkdown(markdown: string, defaultUrl = STRADDLE_CHANGELOG_PAGE_URL): UpgradeChangelogItem[] {
  const entries: UpgradeChangelogItem[] = [];
  let date: string | null = null;
  let isoDate: string | null = null;
  let title: string | null = null;
  let body: string[] = [];

  const flush = () => {
    if (!date || !title) { body = []; return; }
    const cleanTitle = cleanText(stripMarkdownNoise(title), 160);
    if (cleanTitle) {
      const summary = cleanText(body.join(' '), 320) || cleanTitle;
      const combined = `${cleanTitle} ${summary}`;
      const kind: UpgradeChangelogItem['kind'] = /\bbreaking(?:\s+change)?\b|\bremoved\b/i.test(combined)
        ? 'breaking-change'
        : /\bdeprecat|\bretiring\b|\blegacy\b/i.test(combined) ? 'deprecation' : 'feature';
      entries.push({
        date,
        isoDate,
        title: cleanTitle,
        summary,
        kind,
        capabilities: CHANGELOG_CAPABILITY_RULES.filter(([, re]) => re.test(combined)).map(([cap]) => cap),
        url: defaultUrl,
      });
    }
    title = null;
    body = [];
  };

  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (entries.length >= MAX_CHANGELOG_ENTRIES) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const decoded = decodeEntities(trimmed).trim();

    const dateMatch = DATE_HEADING.exec(decoded);
    if (dateMatch) {
      flush();
      date = dateMatch[1]!;
      isoDate = parseHumanDateToIso(date);
      continue;
    }
    if (!date) continue;

    const headingTitle =
      /^#{2,6}\s+(.+)$/.exec(decoded)?.[1]
      ?? /^(?:&#x20;|\u00a0|\s)*\*\*([^*\n]{3,160})\*\*\s*$/.exec(trimmed)?.[1]
      ?? /^\*\*([^*\n]{3,160})\*\*\s*$/.exec(decoded)?.[1];
    if (headingTitle && !DATE_HEADING.test(headingTitle)) {
      flush();
      title = headingTitle;
      continue;
    }
    if (/^!\[.*\]\(.*\)$/.test(trimmed) || /^<img\b/i.test(trimmed) || /^---+$/.test(trimmed)) continue;

    const cleaned = cleanText(stripMarkdownNoise(trimmed.replace(/^[-*•]\s+/, '')), 260);
    if (!cleaned) continue;
    if (!title) title = cleaned.slice(0, 120);
    else if (body.length < 4) body.push(cleaned);
  }
  flush();
  return entries;
}

interface UpgradeCacheData {
  schemaVersion: 1;
  updatedAt: string;
  registries: Partial<Record<UpgradeSdkId, { version: string; fetchedAt: string; url?: string }>>;
  releases: Partial<Record<UpgradeSdkId, { fetchedAt: string; url?: string; entries: UpgradeSdkReleaseNote[] }>>;
  changelog?: { fetchedAt: string; url?: string; entries: UpgradeChangelogItem[] };
}

const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));

function cleanStringList(raw: unknown, max: number): string[] {
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string').map((x) => cleanText(x, 260)).filter(Boolean).slice(0, max)
    : [];
}

function validateReleaseNote(raw: unknown): UpgradeSdkReleaseNote | null {
  const sv = parseSemver(text(field(raw, 'version')) ?? '');
  if (!sv) return null;
  const url = text(field(raw, 'url'));
  const pub = text(field(raw, 'publishedAt'));
  const count = field(raw, 'breakingCount');
  return {
    version: sv.raw,
    tag: cleanText(text(field(raw, 'tag')) ?? `v${sv.raw}`, 32),
    publishedAt: pub ? cleanText(pub, 64) : null,
    url: url && isValidHttpUrl(url) ? url : null,
    breakingCount: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : 0,
    breakingResources: cleanStringList(field(raw, 'breakingResources'), 8),
    breakingHighlights: cleanStringList(field(raw, 'breakingHighlights'), MAX_BREAK_HIGHLIGHTS),
    deprecations: cleanStringList(field(raw, 'deprecations'), MAX_NOTE_HIGHLIGHTS),
    features: cleanStringList(field(raw, 'features'), MAX_NOTE_HIGHLIGHTS),
  };
}

function validateChangelogItem(raw: unknown): UpgradeChangelogItem | null {
  const date = text(field(raw, 'date'));
  const title = text(field(raw, 'title'));
  const summary = text(field(raw, 'summary'));
  const kind = text(field(raw, 'kind'));
  if (!date || !title || !summary || (kind !== 'breaking-change' && kind !== 'deprecation' && kind !== 'feature')) return null;
  const iso = text(field(raw, 'isoDate'));
  const url = text(field(raw, 'url'));
  const caps = field(raw, 'capabilities');
  return {
    date: cleanText(date, 40),
    isoDate: iso && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null,
    title: cleanText(title, 160),
    summary: cleanText(summary, 320),
    kind,
    capabilities: Array.isArray(caps) ? caps.filter(isUpgradeAddCapability) : [],
    url: url && isValidHttpUrl(url) ? url : null,
  };
}

function validateUpgradeCache(raw: unknown): UpgradeCacheData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const updatedAt = field(raw, 'updatedAt');
  if (field(raw, 'schemaVersion') !== CACHE_SCHEMA_VERSION || !isIso(updatedAt)) return null;

  const registries: UpgradeCacheData['registries'] = {};
  const rawRegs = field(raw, 'registries');
  for (const id of SDK_IDS) {
    const entry = field(rawRegs, id);
    const sv = parseSemver(text(field(entry, 'version')) ?? '');
    const fetchedAt = field(entry, 'fetchedAt');
    if (!sv || !isIso(fetchedAt)) continue;
    const url = text(field(entry, 'url'));
    registries[id] = { version: sv.raw, fetchedAt, ...(url && isValidHttpUrl(url) ? { url } : {}) };
  }

  const releases: UpgradeCacheData['releases'] = {};
  const rawRels = field(raw, 'releases');
  for (const id of SDK_IDS) {
    const entry = field(rawRels, id);
    const fetchedAt = field(entry, 'fetchedAt');
    const items = field(entry, 'entries');
    if (!isIso(fetchedAt) || !Array.isArray(items)) continue;
    const url = text(field(entry, 'url'));
    releases[id] = {
      fetchedAt,
      ...(url && isValidHttpUrl(url) ? { url } : {}),
      entries: items.map(validateReleaseNote).filter((x): x is UpgradeSdkReleaseNote => x !== null).slice(0, MAX_ATOM_ENTRIES),
    };
  }

  let changelog: UpgradeCacheData['changelog'];
  const rawCl = field(raw, 'changelog');
  const clAt = field(rawCl, 'fetchedAt');
  const clItems = field(rawCl, 'entries');
  if (isIso(clAt) && Array.isArray(clItems)) {
    const url = text(field(rawCl, 'url'));
    changelog = {
      fetchedAt: clAt,
      ...(url && isValidHttpUrl(url) ? { url } : {}),
      entries: clItems.map(validateChangelogItem).filter((x): x is UpgradeChangelogItem => x !== null).slice(0, MAX_CHANGELOG_ENTRIES),
    };
  }

  return { schemaVersion: 1, updatedAt, registries, releases, changelog };
}

function checkNoSymlinkCachePath(cacheFile: string): string | null {
  for (const [target, label, expectDir] of [[dirname(cacheFile), 'cache directory', true], [cacheFile, 'cache file', false]] as const) {
    try {
      const info = lstatSync(target);
      if (info.isSymbolicLink()) return `${label} is a symlink`;
      if (expectDir ? !info.isDirectory() : !info.isFile()) return `${label} is not a ${expectDir ? 'directory' : 'regular file'}`;
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
        return cleanText(error instanceof Error ? error.message : String(error), 160);
      }
    }
  }
  return null;
}

function readUpgradeCache(env: NodeJS.ProcessEnv): { data: UpgradeCacheData | null; warning: string | null } {
  const cacheFile = upgradeCachePath(env);
  const problem = checkNoSymlinkCachePath(cacheFile);
  if (problem) return { data: null, warning: `Ignored upgrade cache (${problem}).` };

  let fd: number;
  try { fd = openSync(cacheFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    return error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
      ? { data: null, warning: null }
      : { data: null, warning: 'Ignored unreadable upgrade cache.' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { data: null, warning: 'Ignored upgrade cache (not a regular file).' };
    if (stat.size > MAX_CACHE_BYTES) return { data: null, warning: 'Ignored oversized upgrade cache.' };
    const validated = validateUpgradeCache(parseJson(readFileSync(fd, 'utf8')));
    return validated ? { data: validated, warning: null } : { data: null, warning: 'Ignored corrupt or invalid upgrade cache.' };
  } catch { return { data: null, warning: 'Ignored unreadable upgrade cache.' }; } finally { closeSync(fd); }
}

function writeUpgradeCache(env: NodeJS.ProcessEnv, data: UpgradeCacheData): string | null {
  const cacheFile = upgradeCachePath(env);
  const initialProblem = checkNoSymlinkCachePath(cacheFile);
  if (initialProblem) return `Did not update upgrade cache (${initialProblem}).`;

  const cacheDir = dirname(cacheFile);
  try { mkdirSync(cacheDir, { recursive: true, mode: 0o700 }); } catch (error) {
    return `Did not update upgrade cache (${cleanText(error instanceof Error ? error.message : String(error), 140)}).`;
  }
  const tmp = join(cacheDir, `.upgrade-cache.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8'); } finally { closeSync(fd); }
    const raceProblem = checkNoSymlinkCachePath(cacheFile);
    if (raceProblem) { rmSync(tmp, { force: true }); return `Did not update upgrade cache (${raceProblem}).`; }
    renameSync(tmp, cacheFile);
    return null;
  } catch (error) {
    rmSync(tmp, { force: true });
    return `Did not update upgrade cache (${cleanText(error instanceof Error ? error.message : String(error), 140)}).`;
  }
}

interface BundleUpgradeMetadata {
  bundleVersion: string;
  sdkVersions: Partial<Record<UpgradeSdkId, string>>;
  deprecatedPaths: string[];
}

function readBundleMetadata(bundle: Bundle | null): BundleUpgradeMetadata | null {
  if (!bundle) return null;
  const sdkVersions: Partial<Record<UpgradeSdkId, string>> = {};
  const deprecatedPaths: string[] = [];

  const skillText = readRegularFileBounded(bundle.path, 'skills/straddle-best-practices/SKILL.md', [], 256 * 1024);
  if (skillText) {
    let section: 'none' | 'versions' | 'deprecated' = 'none';
    for (const rawLine of skillText.replace(/\r\n?/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (/^##\s+Current versions\b/i.test(line)) { section = 'versions'; continue; }
      if (/^##\s+Deprecated paths\b/i.test(line)) { section = 'deprecated'; continue; }
      if (/^##\s+/.test(line)) { section = 'none'; continue; }
      if (section === 'versions' && line.startsWith('|')) {
        const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
        const sv = cells.length >= 2 ? parseSemver(/\bv?(\d+\.\d+\.\d+)\b/.exec(cells[1]!)?.[1] ?? '') : null;
        if (!sv) continue;
        const surface = cells[0]!.toLowerCase();
        if (surface.includes('typescript')) sdkVersions.typescript = sv.raw;
        else if (surface.includes('python')) sdkVersions.python = sv.raw;
        else if (surface.includes('ruby')) sdkVersions.ruby = sv.raw;
        else if (surface.includes('c#') || surface.includes('.net') || surface.includes('dotnet')) sdkVersions.dotnet = sv.raw;
        else if (surface.includes('go')) sdkVersions.go = sv.raw;
      } else if (section === 'deprecated' && /^[-*]\s+/.test(line)) {
        const item = cleanText(stripMarkdownNoise(line.replace(/^[-*]\s+/, '')), 260);
        if (item) deprecatedPaths.push(item);
      }
    }
  }

  const releaseInputsText = readRegularFileBounded(bundle.path, 'kit/release-inputs.json', [], 256 * 1024);
  const sdks = releaseInputsText ? field(parseJson(releaseInputsText), 'sdks') : undefined;
  for (const id of SDK_IDS) {
    const sv = parseSemver(text(field(field(sdks, id), 'version')) ?? '');
    if (sv && !sdkVersions[id]) sdkVersions[id] = sv.raw;
  }

  return Object.keys(sdkVersions).length || deprecatedPaths.length
    ? { bundleVersion: bundle.pluginVersion, sdkVersions, deprecatedPaths }
    : null;
}

function resolveAvailableBundle(opts: UpgradeAuditOptions, env: NodeJS.ProcessEnv): Bundle | null {
  if (opts.bundle !== undefined) return opts.bundle;
  const explicit = opts.bundlePath ?? env.STRADDLE_WIZARD_BUNDLE;
  if (explicit) {
    const local = loadLocalBundle(explicit);
    if (local.ok) return local.bundle;
  }
  const cached = loadCachedRelease(env);
  return cached.ok ? cached.bundle : null;
}

const BUNDLED_FALLBACK_CHANGELOG: readonly UpgradeChangelogItem[] = [
  {
    date: 'Bundled highlights',
    isoDate: null,
    title: 'Bridge v2 (<straddle-bridge>) widget, balance_check, and onSuccess review handling',
    summary: 'Bridge v2 uses <straddle-bridge>, supports config.balance_check on charges, and fires onSuccess for paykeys in both active and review statuses.',
    kind: 'feature',
    capabilities: ['bridge', 'charges', 'paykeys'],
    url: STRADDLE_CHANGELOG_PAGE_URL,
  },
  {
    date: 'Bundled highlights',
    isoDate: null,
    title: 'Return recovery, R29 one-time unblock, and charge/payout resubmit endpoints',
    summary: 'Recover failed or reversed payments with resubmit endpoints, unblock eligible R29 paykeys once with unblockPaykey, and refund paid charges with refundCharge.',
    kind: 'feature',
    capabilities: ['returns', 'charges', 'payouts', 'paykeys'],
    url: STRADDLE_CHANGELOG_PAGE_URL,
  },
  {
    date: 'Bundled highlights',
    isoDate: null,
    title: 'Proof-of-authorization upload for ACH charges',
    summary: 'Upload customer payment authorization evidence on charges to support compliance and dispute recovery.',
    kind: 'feature',
    capabilities: ['charges', 'returns'],
    url: STRADDLE_CHANGELOG_PAGE_URL,
  },
  {
    date: 'Bundled highlights',
    isoDate: null,
    title: 'Embed self-service capabilities API and hosted iframe onboarding',
    summary: 'Manage Embed account capabilities programmatically and migrate from the deprecated React embed wrapper to hosted iframe onboarding.',
    kind: 'deprecation',
    capabilities: ['embed'],
    url: STRADDLE_CHANGELOG_PAGE_URL,
  },
  {
    date: 'Bundled highlights',
    isoDate: null,
    title: 'Signed webhook notifications replace charge and payout status polling',
    summary: 'Consume signed webhook events (charge.event.v1, payout.event.v1, paykey.event.v1) instead of polling resource endpoints.',
    kind: 'deprecation',
    capabilities: ['webhooks', 'charges', 'payouts'],
    url: STRADDLE_CHANGELOG_PAGE_URL,
  },
];

const BUNDLED_SDK_RELEASE_FALLBACK: UpgradeSdkReleaseNote = {
  version: '1.1.0',
  tag: 'v1.1.0',
  publishedAt: null,
  url: null,
  breakingCount: 1,
  breakingResources: ['errors'],
  breakingHighlights: ['SDK v1.1.0 error-response surface changes: verify typed error handling and error.items / status_details access.'],
  deprecations: [],
  features: [],
};

function detectCapabilities(facts: RepoFacts): UpgradeAddCapability[] {
  const detected = new Set<UpgradeAddCapability>();
  for (const cap of (facts.straddleUsage?.capabilities ?? []) as readonly string[]) {
    if (isUpgradeAddCapability(cap)) detected.add(cap);
  }
  if (facts.straddleUsage?.notifications.includes('webhook')) detected.add('webhooks');
  return UPGRADE_ADD_CAPABILITIES.filter((cap) => detected.has(cap));
}

export async function runUpgradeAudit(opts: UpgradeAuditOptions): Promise<UpgradeReport> {
  const repo = resolve(opts.repo);
  const exclude = opts.exclude ?? [];
  const env = opts.env ?? process.env;
  const checkedAt = (opts.now ?? new Date()).toISOString();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const offline = opts.offline ?? ['1', 'true', 'yes'].includes((env.STRADDLE_WIZARD_OFFLINE ?? '').trim().toLowerCase());

  const facts = opts.facts ?? discover(repo, exclude);
  const { entry: sdkEntry, legacyPackage } = resolveSdkForFacts(facts);
  const hasSdk = facts.straddleSdk !== null;
  const installed = resolveInstalledSdkVersion(repo, facts.straddleSdk, sdkEntry, exclude);
  const detectedCapabilities = detectCapabilities(facts);
  const detectedNotifications = [...(facts.straddleUsage?.notifications ?? [])];
  const directApi = facts.straddleUsage?.directApi ?? false;

  const warnings: string[] = [];
  const { data: existingCache, warning: cacheReadWarning } = readUpgradeCache(env);
  if (cacheReadWarning) warnings.push(cacheReadWarning);
  const bundleMeta = readBundleMetadata(resolveAvailableBundle(opts, env));

  const registryUrl = sdkEntry ? resolveRegistryUrl(sdkEntry, opts.registryUrl ?? env.STRADDLE_WIZARD_UPGRADE_REGISTRY_URL) : undefined;
  const releasesUrl = sdkEntry ? ((opts.releasesUrl ?? env.STRADDLE_WIZARD_UPGRADE_RELEASES_URL)?.trim() || sdkEntry.releasesAtomUrl) : undefined;
  const changelogUrl = (opts.changelogUrl ?? env.STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL)?.trim() || STRADDLE_CHANGELOG_URL;

  const nextCache: UpgradeCacheData = {
    schemaVersion: 1,
    updatedAt: checkedAt,
    registries: { ...existingCache?.registries },
    releases: { ...existingCache?.releases },
    ...(existingCache?.changelog ? { changelog: existingCache.changelog } : {}),
  };
  let cacheDirty = false;

  const tryFetch = <T>(enabled: boolean, run: () => Promise<T>) =>
    enabled
      ? run().then((value) => ({ ok: true as const, value })).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }))
      : Promise.resolve(null);

  const [liveRegistry, liveReleases, liveChangelog] = await Promise.all([
    tryFetch(!offline && !!sdkEntry && !!registryUrl, async () => {
      const body = await fetchBoundedText(registryUrl!, { timeoutMs, maxBytes: MAX_REGISTRY_BYTES, accept: 'application/json' });
      const latest = parseRegistryLatestVersion(sdkEntry!.id, body);
      if (!latest) throw new Error(`No stable semver found in ${sdkEntry!.registry} response`);
      return latest;
    }),
    tryFetch(!offline && !!sdkEntry && !!releasesUrl, async () =>
      parseSdkReleasesAtom(await fetchBoundedText(releasesUrl!, { timeoutMs, maxBytes: MAX_RELEASES_BYTES, accept: 'application/atom+xml, application/xml, text/xml' })),
    ),
    tryFetch(!offline, async () => {
      const parsed = parseChangelogMarkdown(await fetchBoundedText(changelogUrl, { timeoutMs, maxBytes: MAX_CHANGELOG_BYTES, accept: 'text/markdown, text/plain' }));
      if (!parsed.length) throw new Error('No dated changelog entries found in response');
      return parsed;
    }),
  ]);

  const reasonFor = (res: { ok: false; error: string } | null) =>
    cleanText(offline ? 'offline mode enabled' : (res?.error ?? 'live lookup skipped'), 140);

  let latestVersion: string | null = null;
  let registrySource: UpgradeSourceInfo;
  if (!sdkEntry) {
    registrySource = { source: 'bundled-fallback', detail: 'No official Straddle SDK matches this repository language.' };
  } else if (liveRegistry?.ok) {
    latestVersion = liveRegistry.value;
    registrySource = { source: 'live', url: registryUrl };
    nextCache.registries[sdkEntry.id] = { version: latestVersion, fetchedAt: checkedAt, url: registryUrl };
    cacheDirty = true;
  } else {
    const why = reasonFor(liveRegistry);
    const cachedReg = existingCache?.registries[sdkEntry.id];
    const bundleVer = bundleMeta?.sdkVersions[sdkEntry.id];
    if (cachedReg) {
      latestVersion = cachedReg.version;
      registrySource = { source: 'cache', url: cachedReg.url ?? registryUrl, cachedAt: cachedReg.fetchedAt, detail: `Cached ${sdkEntry.registry} version (${why}).` };
      warnings.push(`Registry lookup unavailable (${why}); using cached ${sdkEntry.packageName} ${cachedReg.version} from ${cachedReg.fetchedAt}.`);
    } else if (bundleVer) {
      latestVersion = bundleVer;
      registrySource = { source: 'bundle', bundleVersion: bundleMeta!.bundleVersion, detail: `Plugin bundle v${bundleMeta!.bundleVersion} baseline (${why}).` };
      warnings.push(`Registry lookup unavailable (${why}); using plugin bundle v${bundleMeta!.bundleVersion} baseline (${sdkEntry.packageName} ${bundleVer}).`);
    } else {
      latestVersion = sdkEntry.bundledVersion;
      registrySource = { source: 'bundled-fallback', detail: `Built-in offline SDK baseline (${why}).` };
      warnings.push(`Registry lookup unavailable (${why}); using built-in offline baseline (${sdkEntry.packageName} ${sdkEntry.bundledVersion}).`);
    }
  }

  let allReleases: UpgradeSdkReleaseNote[] = [];
  let releasesSource: UpgradeSourceInfo;
  if (!sdkEntry) {
    releasesSource = { source: 'bundled-fallback', detail: 'No official Straddle SDK release feed applies to this repository.' };
  } else if (liveReleases?.ok) {
    allReleases = liveReleases.value;
    releasesSource = { source: 'live', url: releasesUrl };
    nextCache.releases[sdkEntry.id] = { fetchedAt: checkedAt, url: releasesUrl, entries: allReleases };
    cacheDirty = true;
  } else {
    const why = reasonFor(liveReleases);
    const cachedRel = existingCache?.releases[sdkEntry.id];
    if (cachedRel) {
      allReleases = cachedRel.entries;
      releasesSource = { source: 'cache', url: cachedRel.url ?? releasesUrl, cachedAt: cachedRel.fetchedAt, detail: `Cached SDK release feed (${why}).` };
      warnings.push(`SDK release feed unavailable (${why}); using cached release notes from ${cachedRel.fetchedAt}.`);
    } else {
      allReleases = [BUNDLED_SDK_RELEASE_FALLBACK];
      releasesSource = bundleMeta
        ? { source: 'bundle', bundleVersion: bundleMeta.bundleVersion, detail: `Plugin bundle v${bundleMeta.bundleVersion} + built-in SDK release highlights (${why}).` }
        : { source: 'bundled-fallback', detail: `Built-in SDK release highlights (${why}).` };
      warnings.push(`SDK release feed unavailable (${why}); using offline SDK release highlights.`);
    }
  }

  let changelogEntries: UpgradeChangelogItem[] = [];
  let changelogSource: UpgradeSourceInfo;
  if (liveChangelog?.ok) {
    changelogEntries = liveChangelog.value;
    changelogSource = { source: 'live', url: changelogUrl };
    nextCache.changelog = { fetchedAt: checkedAt, url: changelogUrl, entries: changelogEntries };
    cacheDirty = true;
  } else {
    const why = reasonFor(liveChangelog);
    if (existingCache?.changelog) {
      changelogEntries = existingCache.changelog.entries;
      changelogSource = { source: 'cache', url: existingCache.changelog.url ?? changelogUrl, cachedAt: existingCache.changelog.fetchedAt, detail: `Cached Straddle changelog (${why}).` };
      warnings.push(`Changelog lookup unavailable (${why}); using cached changelog from ${existingCache.changelog.fetchedAt}.`);
    } else {
      changelogEntries = [...BUNDLED_FALLBACK_CHANGELOG];
      changelogSource = bundleMeta
        ? { source: 'bundle', bundleVersion: bundleMeta.bundleVersion, detail: `Plugin bundle v${bundleMeta.bundleVersion} + built-in product highlights (${why}).` }
        : { source: 'bundled-fallback', detail: `Built-in product highlights (${why}).` };
      warnings.push(`Changelog lookup unavailable (${why}); using offline Straddle changelog highlights.`);
    }
  }

  if (cacheDirty) {
    const writeWarn = writeUpgradeCache(env, nextCache);
    if (writeWarn) warnings.push(writeWarn);
  }

  const status = classifySdkStatus(hasSdk, installed.installedVersion, latestVersion);
  const releasesBetween = hasSdk
    ? filterReleasesBetween(allReleases, installed.installedVersion, latestVersion)
    : allReleases.slice(0, 3);

  // Slice 2 consumes changelogEntries and bundleMeta.deprecatedPaths for gap/feature classification.
  void changelogEntries;

  const canApplyUpgrade =
    (hasSdk && (status === 'patch-available' || status === 'minor-available' || status === 'major-available' || legacyPackage))
    || (!hasSdk && directApi && sdkEntry !== null);

  return {
    repo,
    checkedAt,
    sdk: {
      id: sdkEntry?.id ?? null,
      language: sdkEntry?.language ?? facts.language.value,
      packageName: facts.straddleSdk?.package ?? null,
      recommendedPackage: sdkEntry?.packageName ?? null,
      legacyPackage,
      manifest: facts.straddleSdk?.manifest ?? null,
      registry: sdkEntry?.registry ?? null,
      installedVersion: installed.installedVersion,
      declaredVersion: installed.declaredVersion,
      installedPrecision: installed.precision,
      installedSource: installed.source,
      latestVersion,
      status,
      upgradeCommand: sdkEntry ? sdkEntry.upgradeCommand(latestVersion) : null,
      releasesUrl: sdkEntry?.releasesPageUrl ?? null,
      releasesBetween,
    },
    directApi,
    detectedCapabilities,
    detectedNotifications,
    requiredChanges: [],
    optionalFeatures: [],
    sources: { registry: registrySource, releases: releasesSource, changelog: changelogSource },
    warnings,
    canApplyUpgrade,
    recommendedTargetVersion: latestVersion,
  };
}
