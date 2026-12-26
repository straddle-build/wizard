import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, readlinkSync, renameSync, rmSync, writeFileSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Bundle } from './bundle.ts';
import { CLIENT_LABEL, claudeCommandHook, codexMcpOff, reviewCommand, reviewSettings, type Command } from './clients.ts';
import { followCodex } from './codex.ts';
import { SKIPPED_DIRS, globPattern, isPythonVenvDir, openRegular, sensitiveReason } from './discovery.ts';
import { outsideFence, readObservedEvents, transcriptAssistantMessages, type Rollout } from './events.ts';
import { prepareCommand, resolveExecutable, safeSubprocessEnv, terminateProcessTree } from './exec-path.ts';
import { setImmediate as immediate } from 'node:timers/promises';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import { REVIEW_SKILL } from './programs.ts';
import { WIZARD_DIR } from './receipt.ts';
import { prepareInteractive } from './terminal.ts';
import { sanitize, sanitizeOneLine } from './tui.ts';
import type { ScrollbackDocument, ScrollbackSection } from './tui-scrollback.ts';
import type { BadgeTone } from './tui-theme.ts';
export const REVIEW_REPORT = 'straddle-payment-review.md';
export const REVIEW_LINE = "Straddle Wizard review: print the report; don't write files.";
export const REVIEW_SCOPE_LINE = 'Straddle Wizard review scope: ';
const BASELINE = 'session-baseline.json';
const REPORT_LIMIT = 64 * 1024;
const SUBPROCESS_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
export const hasReview = (bundle: Bundle | null): boolean => bundle !== null && Object.hasOwn(bundle.skills, REVIEW_SKILL);

const EXCLUDE_FILE = 'payment-review-exclude';
function gitBin(repo: string, safeEnv: NodeJS.ProcessEnv): string {
  const resolved = resolveExecutable('git', safeEnv, { cwd: repo });
  if (!resolved) throw new Error('git not found on PATH');
  return resolved;
}
// Raw Git: no fsmonitor, untracked cache, pager or hook runs (`update-ref` runs the reference-transaction hook otherwise).
function gitRaw(repo: string, args: string[], env: NodeJS.ProcessEnv = process.env, input?: string | Buffer, maxBuffer = SUBPROCESS_MAX_BUFFER): Buffer {
  const safe = safeSubprocessEnv(env, { cwd: repo });
  return execFileSync(gitBin(repo, safe), ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env: safe, input, stdio: 'pipe', maxBuffer, timeout: GIT_TIMEOUT_MS });
}
function git(repo: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return gitRaw(repo, args, env).toString('utf8').trim();
}
// A new repository may not have a Git identity yet.
const IDENTITY = { GIT_AUTHOR_NAME: 'Straddle Wizard', GIT_AUTHOR_EMAIL: 'wizard@straddle.invalid', GIT_COMMITTER_NAME: 'Straddle Wizard', GIT_COMMITTER_EMAIL: 'wizard@straddle.invalid' };

const failure = (error: unknown): string => {
  const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim().split('\n')[0] : '';
  const message = error instanceof Error ? error.message : String(error);
  return stderr || message;
};

// Go Live also reads these patterns when it checks the review's code hash. A stale file is replaced, never read, so
// one an older Wizard left behind can't block a retry.
function writeExcludes(repo: string, exclude: readonly string[]): RegExp[] {
  if (exclude.some((g) => /[\r\n]/.test(g))) throw new Error('an --exclude path holds a line break');
  const problem = ensureRealDir(repo, [WIZARD_DIR]);
  if (problem) throw new Error(problem);
  const dest = join(repo, WIZARD_DIR, EXCLUDE_FILE);
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`${WIZARD_DIR}/${EXCLUDE_FILE} isn't a regular file`);
  const patterns = exclude.map(globPattern);
  writeFileAtomicNoFollow(dest, patterns.map((pattern) => `${pattern}\n`).join(''));
  return patterns.map((pattern) => new RegExp(pattern));
}

// Which paths a code hash leaves out. Go Live recomputes the session's hash with the bundle's own session-state
// script: `session-state.mjs` skips discovery's generated and dependency directories (`skipDirs`), while the Bash
// script of a 0.1.x release keeps them, so the Wizard hashes the same files as the bundle that checks it.
interface PathRules { matchers: readonly RegExp[]; skipDirs: boolean }

const hasNodeSessionState = (bundle: Bundle): boolean => existsSync(join(bundle.path, 'skills', REVIEW_SKILL, 'scripts', 'session-state.mjs'));

function sessionRules(repo: string, bundle: Bundle, exclude: readonly string[]): PathRules {
  return { matchers: writeExcludes(repo, exclude), skipDirs: hasNodeSessionState(bundle) };
}

const diffRules = (exclude: readonly string[]): PathRules => ({ matchers: exclude.map((g) => new RegExp(globPattern(g))), skipDirs: true });

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function gitPrefix(repo: string, env: NodeJS.ProcessEnv): string {
  return utf8.decode(gitRaw(repo, ['rev-parse', '--show-prefix'], env)).replace(/\n$/, '');
}

function checkPath(rel: string, fullPath: string): void {
  if (/[\r\n\0]|^"/.test(fullPath) || rel.startsWith('"') || rel.split('/').some((p) => !p || p === '.' || p === '..')
    || (process.platform === 'win32' && /[\\:]/.test(rel))) {
    throw new Error(`unsupported path: ${rel}`);
  }
}

function workingTree(repo: string, env: NodeJS.ProcessEnv, rules: PathRules, write: boolean): KeptTreeEntry[] {
  const prefix = gitPrefix(repo, env);
  const raw = gitRaw(repo, ['ls-files', '-z', '-t', '--stage', '--cached', '--others', '--exclude-standard'], env);
  const files = new Map<string, KeptTreeEntry>();
  for (const record of utf8.decode(raw).split('\0')) {
    if (!record) continue;
    const rel = record.startsWith('? ') ? record.slice(2) : record.slice(record.indexOf('\t') + 1);
    const gitlink = !record.startsWith('? ') && record.startsWith('160000 ', 2);
    if (isExcludedDiffPath(repo, rel, rules, gitlink) || hasSymlinkParent(repo, rel)) continue;
    if (gitlink || rel.endsWith('/')) throw new Error(`submodule or nested repository at ${rel} isn't supported`);
    if (files.has(rel)) continue;
    const fullPath = prefix + rel;
    checkPath(rel, fullPath);
    const abs = join(repo, rel);
    let info;
    try {
      info = lstatSync(abs);
      if (info.isFile()) accessSync(abs, constants.R_OK);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(String(field(error, 'code')))) continue;
      throw new Error(`cannot read ${rel}`);
    }
    if (info.isDirectory()) {
      // A tracked file replaced by a generated directory, such as `vendor` or a Python `env`.
      if (rules.skipDirs && isExcludedDiffPath(repo, rel, rules, true)) continue;
      throw new Error(`submodule or nested repository at ${rel} isn't supported`);
    }
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`cannot read ${rel}`);
    const mode = info.isSymbolicLink() ? '120000' : process.platform !== 'win32' && (info.mode & 0o100) ? '100755' : '100644';
    files.set(rel, { mode, rel, fullPath, sha: '' });
  }

  // Validate every path before writing any object. Git reads --stdin-paths from the repository root.
  const args = ['hash-object', ...(write ? ['-w'] : []), '--no-filters'];
  const regular: KeptTreeEntry[] = [];
  for (const entry of files.values()) {
    if (entry.mode === '120000') {
      const target = readlinkSync(join(repo, entry.rel), { encoding: 'buffer' });
      entry.sha = gitRaw(repo, [...args, '--stdin'], env, target).toString().trim();
    } else {
      regular.push(entry);
    }
  }
  if (regular.length) {
    const paths = regular.map((entry) => `${entry.fullPath}\n`).join('');
    const hashes = gitRaw(repo, [...args, '--stdin-paths'], env, paths).toString().trimEnd().split('\n');
    if (hashes.length !== regular.length) throw new Error('git hash-object did not hash every file');
    for (const [i, entry] of regular.entries()) entry.sha = hashes[i]!;
  }
  return [...files.values()];
}

function snapshotTree(repo: string, env: NodeJS.ProcessEnv, head: string | null, rules: PathRules): string {
  const entries = workingTree(repo, env, rules, true);
  const dir = mkdtempSync(join(tmpdir(), 'straddle-snapshot-'));
  try {
    const isolated = { ...env, GIT_INDEX_FILE: join(dir, 'index'), ...IDENTITY };
    const input = entries.map((e) => `${e.mode} ${e.sha}\t${e.rel}\0`).join('');
    gitRaw(repo, ['update-index', '-z', '--index-info'], isolated, input);
    const tree = git(repo, ['write-tree'], isolated);
    return git(repo, ['commit-tree', '--no-gpg-sign', tree, ...(head ? ['-p', head] : []), '-m', 'straddle wizard session start'], isolated);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Baseline { head: string | null; snapshot: string; startedAt: string }
export type BaselineResult = { ok: true; baseline: Baseline; created: boolean } | { ok: false; reason: string };

const RUN_REF_PREFIX = 'refs/straddle-wizard/';
export const runRef = (runId: string) => `${RUN_REF_PREFIX}${runId}`;

function readBaseline(repo: string): Baseline | null {
  const path = join(repo, WIZARD_DIR, BASELINE);
  if (!isRealDirectory(join(repo, WIZARD_DIR)) || !isRealFile(path)) return null;
  const raw = parseJson(readFileSync(path, 'utf8'));
  const snapshot = text(field(raw, 'snapshot'));
  const head = field(raw, 'head');
  const startedAt = text(field(raw, 'startedAt'));
  if (!snapshot || !/^[0-9a-f]{40,64}$/.test(snapshot) || !startedAt) return null;
  if (head === null) return { head: null, snapshot, startedAt };
  return typeof head === 'string' && /^[0-9a-f]{40,64}$/.test(head) ? { head, snapshot, startedAt } : null;
}

// Once per Wizard run: the start state of every file on disk, kept under the run's own ref so it outlives garbage
// collection, and `.straddle-wizard/session-baseline.json`. A resume, a client switch or a cancelled review finds the
// run's ref and keeps the baseline as it is; when that check fails it fails closed and changes nothing. Only the run's
// first session (`fresh`) may remove another run's baseline, when its own snapshot can't be taken, so no review scopes
// a new run against an earlier run's start.
export function ensureBaseline(repo: string, runId: string, bundle: Bundle, env: NodeJS.ProcessEnv, exclude: readonly string[], fresh: boolean): BaselineResult {
  const path = join(repo, WIZARD_DIR, BASELINE);
  const ref = runRef(runId);
  let kept: string | null = null;
  try { kept = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], env); } catch { kept = null; }
  const existing = readBaseline(repo);
  if (kept && existing?.snapshot === kept) return { ok: true, baseline: existing, created: false };
  if (kept) return { ok: false, reason: `the baseline file no longer matches ${ref}` };
  if (!fresh) return { ok: false, reason: 'this run has no baseline from its first session' };
  try {
    const problem = ensureRealDir(repo, [WIZARD_DIR]);
    if (problem) return { ok: false, reason: problem };
    rmSync(path, { force: true });
    const head = (() => { try { return git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env); } catch { return null; } })();
    const startedAt = new Date().toISOString();
    const out = snapshotTree(repo, env, head, sessionRules(repo, bundle, exclude));
    // An empty old value: the ref must not exist yet, so a run's baseline is never moved.
    git(repo, ['update-ref', '-m', 'straddle wizard session baseline', ref, out, ''], env);
    const baseline: Baseline = { head, snapshot: out, startedAt };
    writeFileAtomicNoFollow(path, JSON.stringify(baseline, null, 2) + '\n');
    return { ok: true, baseline, created: true };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

export function currentBaseline(repo: string, runId: string, env: NodeJS.ProcessEnv = process.env): Baseline | null {
  const existing = readBaseline(repo);
  if (!existing) return null;
  try { return git(repo, ['rev-parse', '--verify', '--quiet', `${runRef(runId)}^{commit}`], env) === existing.snapshot ? existing : null; } catch { return null; }
}

export interface PruneReviewArtifactsResult {
  removedRefs: string[];
  removedScopes: string[];
  removedBaseline: boolean;
}

function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

function isRealFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

function directoryNames(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

const MAX_ARCHIVED_RECEIPT_BYTES = 1024 * 1024;
function archivedRunId(path: string): string | undefined {
  const file = openRegular(path);
  if (!file) return undefined;
  try {
    if (file.size > MAX_ARCHIVED_RECEIPT_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(file.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(file.fd, buf, offset, buf.length - offset, offset);
      if (!n) return undefined;
      offset += n;
    }
    return text(field(parseJson(buf.toString('utf8')), 'runId'));
  } catch {
    return undefined;
  } finally {
    closeSync(file.fd);
  }
}

// Best-effort cleanup of obsolete payment-review git snapshot refs, per-run review-scope directories, and stale
// session-baseline.json. Never deletes refs outside `refs/straddle-wizard/`, never follows symlinks, and never fails
// run completion or Start fresh if the directory is not a Git repository or an artifact is already absent.
export function pruneReviewArtifacts(
  repo: string,
  options: { pruneRunIds?: readonly string[]; keepRunId?: string | null; env?: NodeJS.ProcessEnv } = {},
): PruneReviewArtifactsResult {
  const env = options.env ?? process.env;
  const keepRunId = options.keepRunId ?? null;
  const ownedRuns = new Set(options.pruneRunIds);
  const removedRefs: string[] = [];
  const removedScopes: string[] = [];
  let removedBaseline = false;

  const wizardDir = join(repo, WIZARD_DIR);
  if (!isRealDirectory(wizardDir)) return { removedRefs, removedScopes, removedBaseline };

  for (const name of directoryNames(wizardDir)) {
    if (!name.startsWith('receipt.json.')) continue;
    const id = archivedRunId(join(wizardDir, name));
    if (id) ownedRuns.add(id);
  }
  const runsDir = join(wizardDir, 'runs');
  if (isRealDirectory(runsDir)) {
    for (const name of directoryNames(runsDir)) {
      if (name === keepRunId) continue;
      const runDir = join(runsDir, name);
      if (!isRealDirectory(runDir)) continue;
      ownedRuns.add(name);
      const scopeDir = join(runDir, 'review-scope');
      if (!isRealDirectory(scopeDir)) continue;
      try {
        rmSync(scopeDir, { recursive: true, force: true });
        removedScopes.push(name);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  // Refs are shared by all workspace apps; only local run records establish ownership.
  for (const runId of ownedRuns) {
    if (runId === keepRunId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId)) continue;
    const ref = runRef(runId);
    try {
      const old = git(repo, ['show-ref', '--verify', '--hash', ref], env);
      git(repo, ['update-ref', '--no-deref', '-d', ref, old], env);
      removedRefs.push(ref);
    } catch {
      // Not a Git repository, or this ref is absent or changed.
    }
  }

  const baselinePath = join(wizardDir, BASELINE);
  if (isRealFile(baselinePath)) {
    const keepBaseline = keepRunId !== null && currentBaseline(repo, keepRunId, env) !== null;
    if (!keepBaseline) {
      try {
        rmSync(baselinePath, { force: true });
        removedBaseline = true;
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  return { removedRefs, removedScopes, removedBaseline };
}

function compareSession(repo: string, bundle: Bundle, snapshot: string, env: NodeJS.ProcessEnv, exclude: readonly string[]) {
  const rules = sessionRules(repo, bundle, exclude);
  const commit = git(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot}^{commit}`], env);
  const base = readKeptTree(repo, commit, '', rules, env);
  const current = workingTree(repo, env, rules, false);
  return { base, current, hash: treeHash(current) };
}

export function codeHash(repo: string, bundle: Bundle, snapshot: string, env: NodeJS.ProcessEnv, exclude: readonly string[]): { ok: true; hash: string } | { ok: false; reason: string } {
  try {
    return { ok: true, hash: compareSession(repo, bundle, snapshot, env, exclude).hash };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

export function writeReviewScope(repo: string, bundle: Bundle, snapshot: string, planHash: string, env: NodeJS.ProcessEnv, exclude: readonly string[], dir: string): { ok: true; hash: string } | { ok: false; reason: string } {
  try {
    const { base, current, hash } = compareSession(repo, bundle, snapshot, env, exclude);
    const scope = writeScope(repo, env, dir, compareTrees(base, current), hash, planHash);
    return scope.ok ? { ok: true, hash } : scope;
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

export type ReviewStatus = 'clean' | 'findings' | 'incomplete';
export type ParsedReport =
  | { ok: true; payload: string; status: ReviewStatus; statusLine: string; planHash: string; codeHash: string | null }
  | { ok: false; reason: string };

const BEGIN = /^STRADDLE_REPORT_BEGIN (\{.*\})\s*$/;
const END = /^STRADDLE_REPORT_END (\{.*\})\s*$/;
const HANDOFF = /^STRADDLE_HANDOFF (\{.*\})\s*$/;
const delimiter = (re: RegExp, line: string, file: boolean) => {
  const m = re.exec(line);
  if (!m) return false;
  const body = parseJson(m[1]!);
  return text(field(body, 'skill')) === REVIEW_SKILL && (!file || text(field(body, 'file')) === REVIEW_REPORT);
};

// The review's printed report, by the contract's Report transport rule: the last complete BEGIN and END pair in the
// review session's assistant text that a later STRADDLE_HANDOFF for the skill matches by status. Anything else is
// rejected, and a rejected or missing block is an incomplete review.
export function parseReport(assistantText: string | readonly string[]): ParsedReport {
  const lines: string[] = [];
  let start = -1;
  let endAt = -1;
  let nested = false;
  let handoff: string | undefined;
  for (const message of typeof assistantText === 'string' ? [assistantText] : assistantText) {
    const outside = outsideFence();
    for (const line of message.split(/\r?\n/)) {
      const i = lines.push(line) - 1;
      if (!outside(line)) continue;
      if (delimiter(BEGIN, line, true)) {
        nested = start >= 0 && endAt < 0;
        start = i;
        endAt = -1;
        handoff = undefined;
      } else if (start >= 0 && endAt < 0 && delimiter(END, line, false)) {
        endAt = i;
      } else if (endAt >= 0) {
        const match = HANDOFF.exec(line.trim());
        if (!match) continue;
        const marker = parseJson(match[1]!);
        if (text(field(marker, 'skill')) === REVIEW_SKILL) handoff = text(field(marker, 'status'));
      }
    }
  }
  if (start < 0) return { ok: false, reason: 'the review printed no report' };
  if (endAt < 0) return { ok: false, reason: 'the report has no end line' };
  if (nested) return { ok: false, reason: 'a second report begins inside the report' };
  if (lines[start + 1]?.trim() === '') start++;
  const body = lines.slice(start + 1, endAt);
  if (body.some((line) => /^\s*STRADDLE_/.test(line))) return { ok: false, reason: 'the report contains an unexpected STRADDLE_ control line' };
  const payload = body.join('\n') + '\n';
  if (Buffer.byteLength(payload) > REPORT_LIMIT) return { ok: false, reason: 'the report is over 64 KiB' };
  if (body[0] !== '# Straddle payment review') return { ok: false, reason: 'the report has no "# Straddle payment review" heading' };
  const statusLine = body.find((l) => l.startsWith('Status: '));
  const status = /^Status: (clean|findings|incomplete \(.+\))$/.exec(statusLine ?? '');
  const plan = body.map((l) => /^Plan hash: ([0-9a-f]{64}|none|unknown)$/.exec(l)).find(Boolean);
  const code = body.map((l) => /^Code hash: ([0-9a-f]{64}|none)$/.exec(l)).find(Boolean);
  if (!status || !plan || !code) return { ok: false, reason: 'the report lacks its Status, Plan hash or Code hash line' };
  const word: ReviewStatus = status[1]!.startsWith('incomplete') ? 'incomplete' : status[1] === 'clean' ? 'clean' : 'findings';
  if (handoff !== word) return { ok: false, reason: `no handoff with status ${word} follows the report` };
  return { ok: true, payload, status: word, statusLine: status[1]!, planHash: plan[1]!, codeHash: code[1] === 'none' ? null : code[1]! };
}

// Atomically replaces the repository's review report with `payload`. Refuses a destination that isn't a regular file,
// so a symlink planted at the report's name is never followed or replaced.
export function saveReport(repo: string, payload: string): { ok: true } | { ok: false; reason: string } {
  const dest = join(repo, REVIEW_REPORT);
  try {
    const info = lstatSync(dest);
    if (!info.isFile()) return { ok: false, reason: `${REVIEW_REPORT} in the repository isn't a regular file, so I didn't replace it` };
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) return { ok: false, reason: failure(error) };
  }
  const wizardDirProblem = ensureRealDir(repo, [WIZARD_DIR]);
  if (wizardDirProblem) return { ok: false, reason: wizardDirProblem };
  const tmp = join(repo, WIZARD_DIR, `${REVIEW_REPORT}.${process.pid}.tmp`);
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { writeFileSync(fd, payload); } finally { closeSync(fd); }
    renameSync(tmp, dest);
    return { ok: true };
  } catch (error) {
    rmSync(tmp, { force: true });
    return { ok: false, reason: failure(error) };
  }
}

const SHA256_EMPTY_LINE = createHash('sha256').update('\n').digest('hex');

function isExcludedDiffPath(repo: string, rel: string, rules: PathRules, directory = false, venvs?: ReadonlySet<string>): boolean {
  if (rel === REVIEW_REPORT || rel === 'straddle-go-live-report.md') return true;
  if (!rules.skipDirs && rel.startsWith(`${WIZARD_DIR}/`)) return true;
  const parts = rel.split('/');
  let prefix = '';
  for (const [i, part] of parts.entries()) {
    if (sensitiveReason(part)) return true;
    prefix = i === 0 ? part : `${prefix}/${part}`;
    if (rules.skipDirs && (directory || i < parts.length - 1)) {
      if (Object.hasOwn(SKIPPED_DIRS, part)) return true;
      if (part === 'env' && (venvs?.has(prefix) || (!hasSymlinkParent(repo, `${prefix}/pyvenv.cfg`) && isPythonVenvDir(join(repo, prefix))))) return true;
    }
    if (rules.matchers.some((re) => re.test(prefix))) return true;
  }
  return false;
}

function ensureRealDir(base: string, segments: readonly string[], mode = 0o700): string | null {
  let cur = base;
  const walked: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return `invalid directory segment "${seg}"`;
    cur = join(cur, seg);
    walked.push(seg);
    try {
      const info = lstatSync(cur);
      if (!info.isDirectory()) return `${walked.join('/')} isn't a directory`;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        mkdirSync(cur, { mode });
      } else {
        return failure(error);
      }
    }
  }
  return null;
}

function writeFileAtomicNoFollow(dest: string, data: Buffer | string, mode = 0o600): void {
  const tmp = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    renameSync(tmp, dest);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function validateBaseRef(ref: string): string | null {
  if (!ref || !ref.trim()) return '--base requires a non-empty git ref.';
  if (ref.startsWith('-')) return `--base ref "${ref}" must not start with "-".`;
  if (/[\0\r\n]/.test(ref)) return '--base ref contains invalid control characters.';
  return null;
}

export type DiffChangeKind = 'added' | 'modified' | 'deleted';
export interface DiffChange {
  kind: DiffChangeKind;
  path: string;
}

interface KeptTreeEntry {
  mode: string;
  sha: string;
  rel: string;
  fullPath: string;
}

function readKeptTree(
  repo: string,
  commit: string,
  prefix: string,
  rules: PathRules,
  env: NodeJS.ProcessEnv,
): KeptTreeEntry[] {
  const raw = gitRaw(repo, ['ls-tree', '-r', '-z', '--full-tree', commit], env);
  const want = Buffer.from(prefix, 'utf8');
  const entries: KeptTreeEntry[] = [];
  const venvs = new Set<string>();
  // Only the records under `prefix` are decoded, so a path elsewhere in the repository can't fail this review.
  for (let start = 0, end = 0; start < raw.length; start = end + 1) {
    end = raw.indexOf(0, start);
    if (end < 0) end = raw.length;
    if (end === start) continue;
    const bytes = raw.subarray(start, end);
    const tab = bytes.indexOf(9);
    if (tab < 0) throw new Error('malformed git ls-tree record');
    if (!bytes.subarray(tab + 1, tab + 1 + want.length).equals(want)) continue;
    const record = utf8.decode(bytes);
    const fullPath = record.slice(tab + 1);
    const rel = fullPath.slice(prefix.length);
    const [mode, , sha] = record.slice(0, tab).split(' ');
    if (!mode || !sha) throw new Error('malformed git ls-tree record');
    if (/(^|\/)env\/pyvenv\.cfg$/.test(rel) && mode.startsWith('100')) venvs.add(rel.slice(0, -'/pyvenv.cfg'.length));
    entries.push({ mode, sha, rel, fullPath });
  }
  return entries.filter(({ rel, mode, fullPath }) => {
    const gitlink = mode === '160000';
    if (isExcludedDiffPath(repo, rel, rules, gitlink, venvs)) return false;
    checkPath(rel, fullPath);
    if (gitlink) throw new Error(`submodule or nested repository at ${rel} isn't supported`);
    return true;
  });
}

function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function treeHash(entries: KeptTreeEntry[]): string {
  if (!entries.length) return SHA256_EMPTY_LINE;
  entries.sort((a, b) => comparePaths(a.rel, b.rel));
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${entry.mode} ${entry.sha} ${entry.rel}\n`);
  return hash.digest('hex');
}

export interface DiffReviewScope {
  baseRef: string;
  baseCommit: string;
  effectiveBaseCommit: string;
  headCommit: string;
  hash: string;
  changes: DiffChange[];
  headEntries: KeptTreeEntry[];
  scopeDir: string;
}

export type DiffReviewScopeResult =
  | { ok: true; scope: DiffReviewScope }
  | { ok: false; reason: string };

export function diffHeadTreeHash(
  repo: string,
  exclude: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; headCommit: string; hash: string; keptPaths: string[] } | { ok: false; reason: string } {
  if (exclude.some((g) => /[\r\n]/.test(g))) return { ok: false, reason: 'an --exclude path holds a line break' };
  try {
    const prefix = gitPrefix(repo, env);
    const headCommit = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env);
    if (!/^[0-9a-f]{40,64}$/.test(headCommit)) return { ok: false, reason: 'HEAD does not resolve to a commit' };
    const tree = readKeptTree(repo, headCommit, prefix, diffRules(exclude), env);
    return { ok: true, headCommit, hash: treeHash(tree), keptPaths: tree.map((e) => e.rel) };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

type PlannedDiffReviewScope = Omit<DiffReviewScope, 'scopeDir'> & { baseMap: Map<string, KeptTreeEntry> };

type PlannedDiffReviewScopeResult =
  | { ok: true; plan: PlannedDiffReviewScope }
  | { ok: false; reason: string };

function planDiffReviewScope(
  repo: string,
  baseRef: string,
  env: NodeJS.ProcessEnv,
  exclude: readonly string[],
): PlannedDiffReviewScopeResult {
  const refError = validateBaseRef(baseRef);
  if (refError) return { ok: false, reason: refError };
  if (exclude.some((g) => /[\r\n]/.test(g))) return { ok: false, reason: 'an --exclude path holds a line break' };
  try {
    try {
      git(repo, ['rev-parse', '--show-toplevel'], env);
    } catch {
      return { ok: false, reason: 'not inside a Git repository' };
    }
    const prefix = gitPrefix(repo, env);
    let baseCommit: string;
    try {
      baseCommit = git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`], env);
    } catch {
      return { ok: false, reason: `base ref "${baseRef}" does not resolve to a commit` };
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
      return { ok: false, reason: `base ref "${baseRef}" does not resolve to a commit` };
    }
    let headCommit: string;
    try {
      headCommit = git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env);
    } catch {
      return { ok: false, reason: 'HEAD does not resolve to a commit' };
    }
    if (!/^[0-9a-f]{40,64}$/.test(headCommit)) {
      return { ok: false, reason: 'HEAD does not resolve to a commit' };
    }
    let effectiveBaseCommit = baseCommit;
    if (baseCommit !== headCommit) {
      try {
        const mergeBase = git(repo, ['merge-base', '--', baseCommit, headCommit], env);
        if (/^[0-9a-f]{40,64}$/.test(mergeBase) && mergeBase !== headCommit) {
          effectiveBaseCommit = mergeBase;
        }
      } catch {
        // Unrelated histories have no merge-base; compare directly against baseCommit.
      }
    }
    const rules = diffRules(exclude);
    const baseTree = readKeptTree(repo, effectiveBaseCommit, prefix, rules, env);
    const headTree = readKeptTree(repo, headCommit, prefix, rules, env);
    const hash = treeHash(headTree);
    return {
      ok: true,
      plan: { baseRef, baseCommit, effectiveBaseCommit, headCommit, hash, headEntries: headTree, ...compareTrees(baseTree, headTree) },
    };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

export function writeDiffReviewScope(
  repo: string,
  baseRef: string,
  env: NodeJS.ProcessEnv,
  exclude: readonly string[],
  dir: string,
): DiffReviewScopeResult {
  const planned = planDiffReviewScope(repo, baseRef, env, exclude);
  if (!planned.ok) return planned;
  return materializeDiffReviewScope(repo, planned.plan, dir, env);
}

function materializeDiffReviewScope(repo: string, plan: PlannedDiffReviewScope, dir: string, env: NodeJS.ProcessEnv): DiffReviewScopeResult {
  try {
    const result = writeScope(repo, env, dir, plan, plan.hash, 'none');
    if (!result.ok) return result;
    const { baseMap, ...scope } = plan;
    return { ok: true, scope: { ...scope, scopeDir: dir } };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

function compareTrees(base: KeptTreeEntry[], current: KeptTreeEntry[]) {
  const baseMap = new Map(base.map((entry) => [entry.rel, entry]));
  const headMap = new Map(current.map((entry) => [entry.rel, entry]));
  const changes: DiffChange[] = [];
  for (const entry of current) {
    const prev = baseMap.get(entry.rel);
    if (!prev) changes.push({ kind: 'added', path: entry.rel });
    else if (prev.mode !== entry.mode || prev.sha !== entry.sha) changes.push({ kind: 'modified', path: entry.rel });
  }
  for (const entry of base) {
    if (!headMap.has(entry.rel)) changes.push({ kind: 'deleted', path: entry.rel });
  }
  changes.sort((a, b) => comparePaths(a.path, b.path));
  return { baseMap, changes };
}

function writeScope(
  repo: string, env: NodeJS.ProcessEnv, dir: string, { baseMap, changes }: ReturnType<typeof compareTrees>, hash: string, planHash: string,
): { ok: true; changes: DiffChange[] } | { ok: false; reason: string } {
  const relDir = relative(repo, dir);
  if (!relDir || relDir === '..' || relDir.startsWith(`..${sep}`) || isAbsolute(relDir)) {
    return { ok: false, reason: 'review scope directory must be inside the repository' };
  }
  const scopeSegments = relDir.split(sep);
  const parentProblem = ensureRealDir(repo, scopeSegments.slice(0, -1));
  if (parentProblem) return { ok: false, reason: parentProblem };
  try {
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink()) return { ok: false, reason: `${scopeSegments.join('/')} isn't a directory` };
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) return { ok: false, reason: failure(error) };
  }
  rmSync(dir, { recursive: true, force: true });
  const scopeDirProblem = ensureRealDir(repo, [...scopeSegments, 'start']);
  if (scopeDirProblem) return { ok: false, reason: scopeDirProblem };

  const changesText = `code-hash ${hash}\n${changes.map((c) => `${c.kind} ${c.path}\n`).join('')}`;
  writeFileAtomicNoFollow(join(dir, 'changes.txt'), changesText);
  writeFileAtomicNoFollow(join(dir, 'plan-hash.txt'), `${planHash}\n`);

  for (const change of changes) {
    if (change.kind === 'added') continue;
    const prev = baseMap.get(change.path);
    if (!prev) continue;
    const blob = gitRaw(repo, ['cat-file', 'blob', prev.sha], env);
    const pathSegments = change.path.split('/');
    const startParentProblem = ensureRealDir(join(dir, 'start'), pathSegments.slice(0, -1));
    if (startParentProblem) return { ok: false, reason: startParentProblem };
    writeFileAtomicNoFollow(join(dir, 'start', ...pathSegments), blob);
  }

  return { ok: true, changes };
}

export function cleanReviewReport(hash: string): string {
  return [
    '# Straddle payment review',
    '',
    'Status: clean',
    'Plan hash: none',
    `Code hash: ${hash}`,
    'Session files reviewed: 0',
    '',
    'This review is advisory. It is not a security audit, and a clean report does not mean the code is safe.',
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    '',
    '## What this review did not do',
    '',
    '- No code was changed and no command wrote to the working tree.',
    '- No network request was made and no app code ran.',
    '- Code the session didn\'t change was read only to judge session changes.',
    '- It checked the fixed payment-path list in this skill, nothing else. It doesn\'t block Go Live.',
    '',
  ].join('\n');
}

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface ReviewFinding {
  severity: FindingSeverity;
  location: string;
  impact: string;
  fix: string;
}

export interface FindingCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
}

export interface ParsedFindings {
  findings: ReviewFinding[];
  counts: FindingCounts;
  blocking: boolean;
  malformed: boolean;
}

function splitMarkdownRow(line: string): string[] {
  let inner = line.trim();
  if (inner.startsWith('|')) inner = inner.slice(1);
  if (inner.endsWith('|') && !inner.endsWith('\\|')) inner = inner.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && inner[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function stripMarkdownWrappers(value: string): string {
  let s = value.trim();
  for (let prev = ''; prev !== s;) {
    prev = s;
    if ((s.startsWith('**') && s.endsWith('**')) || (s.startsWith('__') && s.endsWith('__'))) {
      s = s.slice(2, -2).trim();
    } else if ((s.startsWith('*') && s.endsWith('*')) || (s.startsWith('_') && s.endsWith('_')) || (s.startsWith('`') && s.endsWith('`'))) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function parseSeverityCell(cell: string): FindingSeverity | null {
  const normalized = stripMarkdownWrappers(cell).toLowerCase();
  if (normalized === 'critical' || normalized === 'high' || normalized === 'medium' || normalized === 'low') return normalized;
  return null;
}

function isFindingsHeaderRow(cells: readonly string[]): boolean {
  if (cells.length < 4) return false;
  const c0 = stripMarkdownWrappers(cells[0]!).toLowerCase();
  const c1 = stripMarkdownWrappers(cells[1]!).toLowerCase();
  const c2 = stripMarkdownWrappers(cells[2]!).toLowerCase();
  const c3 = stripMarkdownWrappers(cells[3]!).toLowerCase();
  return c0 === 'severity' && (c1 === 'file:line' || c1 === 'file' || c1 === 'location') && (c2 === 'impact' || c2 === 'risk') && c3 === 'fix';
}

export function parseReviewFindings(markdown: string, status?: ReviewStatus): ParsedFindings {
  const counts: FindingCounts = { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
  const findings: ReviewFinding[] = [];
  const lines = markdown.split(/\r?\n/);
  const outside = outsideFence();
  let inFindingsSection = false;
  let tableState: 'searching' | 'need-separator' | 'rows' | 'done' = 'searching';
  let foundTable = false;
  let malformed = false;

  for (const line of lines) {
    if (!outside(line)) continue;
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      if (inFindingsSection) break;
      if (/^##\s+Findings\s*$/i.test(trimmed)) inFindingsSection = true;
      continue;
    }
    if (!inFindingsSection || tableState === 'done') continue;
    if (tableState === 'searching') {
      if (!trimmed.startsWith('|')) continue;
      const cells = splitMarkdownRow(trimmed);
      if (isFindingsHeaderRow(cells)) {
        tableState = 'need-separator';
      }
      continue;
    }
    if (tableState === 'need-separator') {
      const sepCells = splitMarkdownRow(trimmed);
      if (trimmed.startsWith('|') && sepCells.length >= 4 && sepCells.every((c) => /^:?-{3,}:?$/.test(c.trim()))) {
        foundTable = true;
        tableState = 'rows';
      } else {
        malformed = true;
        tableState = 'done';
      }
      continue;
    }
    if (!trimmed) {
      tableState = 'done';
      continue;
    }
    if (!trimmed.startsWith('|')) {
      tableState = 'done';
      continue;
    }
    const cells = splitMarkdownRow(trimmed);
    if (cells.length < 4) {
      malformed = true;
      continue;
    }
    const severity = parseSeverityCell(cells[0]!);
    if (!severity) {
      malformed = true;
      continue;
    }
    counts[severity]++;
    counts.total++;
    findings.push({
      severity,
      location: stripMarkdownWrappers(cells[1]!),
      impact: cells[2]!.trim(),
      fix: cells[3]!.trim(),
    });
  }

  if (status === 'findings' && (!foundTable || findings.length === 0)) {
    malformed = true;
  }
  const blocking = counts.critical > 0
    || counts.high > 0
    || status === 'incomplete'
    || (status === 'findings' && (findings.length === 0 || malformed));

  return { findings, counts, blocking, malformed };
}

const REVIEW_HERE = fileURLToPath(import.meta.url);
const REVIEW_HOOK_SCRIPT = join(dirname(REVIEW_HERE), `hook${extname(REVIEW_HERE)}`);
const MAX_CAPTURE_STDOUT = 16 * 1024 * 1024;
const MAX_CAPTURE_STDERR = 2 * 1024 * 1024;

export type ReviewClientName = 'claude' | 'codex';

export interface StandaloneReviewResult {
  ok: boolean;
  exitCode: number;
  status: ReviewStatus | 'error' | 'cancelled';
  blocking: boolean;
  repository: string;
  baseRef: string;
  baseCommit: string | null;
  effectiveBaseCommit: string | null;
  headCommit: string | null;
  codeHash: string | null;
  client: ReviewClientName | null;
  ci: boolean;
  filesReviewed: number;
  changedFiles: DiffChange[];
  reportPath: string | null;
  counts: FindingCounts;
  findings: ReviewFinding[];
  reason?: string;
}

export type ReviewPreparation =
  | { ok: true; client: ReviewClientName; bundle: Bundle }
  | { ok: false; reason: string; exitCode?: number };

export interface StandaloneReviewOptions {
  repo: string;
  baseRef: string;
  exclude: readonly string[];
  env: NodeJS.ProcessEnv;
  ci: boolean;
  json: boolean;
  client?: ReviewClientName;
  bundle?: Bundle;
  prepare?: (signal?: AbortSignal) => Promise<ReviewPreparation>;
  // Runs just before the agent starts, which takes over the terminal unless `ci` or `json` captures its output.
  beforeLaunch?: () => void;
}

function emptyCounts(): FindingCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
}

function hasSymlinkParent(repo: string, rel: string): boolean {
  const parts = rel.split('/');
  let cur = repo;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

// Only built-in representations we can verify ourselves are accepted. Asking Git to
// clean a working file (including via `status`) can execute repository programs.
function matchesCheckoutBlob(repo: string, entry: KeptTreeEntry, fd: number, size: number, chunk: Buffer, env: NodeJS.ProcessEnv): boolean {
  const [, , filter, , , text, , , eol] = gitRaw(repo, ['check-attr', '--cached', '-z', 'filter', 'text', 'eol', '--', entry.rel], env).toString().split('\0');
  const blobSize = Number(git(repo, ['cat-file', '-s', entry.sha], env));
  if (filter === 'lfs' && blobSize < 1024) {
    const pointer = gitRaw(repo, ['cat-file', 'blob', entry.sha], env).toString('latin1');
    const match = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9]\d*)\n$/.exec(pointer);
    if (match && match[2] === String(size)) {
      const oid = createHash('sha256');
      for (let pos = 0; pos < size;) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
        if (!n) return false;
        oid.update(chunk.subarray(0, n));
        pos += n;
      }
      return oid.digest('hex') === match[1];
    }
  }
  if (size <= blobSize || text === 'unset') return false;
  const explicitText = text === 'set' || (text !== 'auto' && (eol === 'crlf' || eol === 'lf'));
  if (!explicitText && text !== 'auto') {
    const autocrlf = git(repo, ['config', '--default', 'false', '--get', 'core.autocrlf'], env);
    if (!/^(true|yes|on|1|input)$/i.test(autocrlf)) return false;
  }
  if (!explicitText) {
    // Git's auto mode leaves binary data and existing CRLF blobs alone.
    const classification = gitRaw(repo, ['--literal-pathspecs', 'ls-files', '--eol', '-z', '--', entry.rel], env).toString();
    if (!/^i\/lf\s+w\/(?:crlf|mixed)\s/.test(classification)) return false;
  }
  const normalized = createHash(entry.sha.length === 40 ? 'sha1' : 'sha256').update(`blob ${blobSize}\0`);
  for (let pos = 0; pos < size;) {
    let n = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
    if (!n) return false;
    // Re-read a trailing CR with the next chunk so a split CRLF remains one newline.
    if (n > 1 && pos + n < size && chunk[n - 1] === 13) n--;
    normalized.update(chunk.toString('latin1', 0, n).replaceAll('\r\n', '\n'), 'latin1');
    pos += n;
  }
  return normalized.digest('hex') === entry.sha;
}

function worktreeDigest(
  repo: string,
  headEntries: ReadonlyMap<string, KeptTreeEntry>,
  deleted: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  rules: PathRules,
  env: NodeJS.ProcessEnv,
): { ok: true; digest: string } | { ok: false; reason: string } {
  try {
    const paths = new Set([...headEntries.keys(), ...deleted]);
    const staged = gitRaw(repo, ['diff-index', '--cached', '--no-renames', '--no-textconv', '--no-ext-diff', '--relative', '--name-only', '-z', 'HEAD', '--', '.'], env);
    for (const rel of staged.toString().split('\0')) {
      if (rel && !isExcludedDiffPath(repo, rel, rules)) return { ok: false, reason: `${rel} differs from HEAD; commit or stash changes before reviewing` };
    }
    const sparse = new Set<string>();
    const restoredDeletions = new Set<string>();
    const indexed = gitRaw(repo, ['ls-files', '-t', '-z', '--cached', '--others', '--exclude-standard'], env);
    for (const record of indexed.toString().split('\0')) {
      if (record.startsWith('S ')) sparse.add(record.slice(2));
      if (!record.startsWith('? ')) continue;
      const rel = record.slice(2);
      if (!isExcludedDiffPath(repo, rel, rules)) {
        paths.add(rel);
        if (deleted.has(rel)) restoredDeletions.add(rel);
      }
    }
    const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const hasher = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (const rel of sorted) {
      const entry = headEntries.get(rel);
      const mismatch = { ok: false as const, reason: `${rel} differs from HEAD; commit or stash changes before reviewing` };
      if (hasSymlinkParent(repo, rel)) {
        if (entry) return mismatch;
        hasher.update(`symlink-parent\0${rel}\0`);
        continue;
      }
      const abs = join(repo, ...rel.split('/'));
      let info;
      try {
        info = lstatSync(abs);
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(String(field(error, 'code')))) {
          if (entry && !sparse.has(rel)) return mismatch;
          if (entry && changed.has(rel)) return { ok: false, reason: `${rel} is missing from the sparse checkout; include it before reviewing` };
          hasher.update(`absent\0${rel}\0`);
          continue;
        }
        return { ok: false, reason: failure(error) };
      }
      if (restoredDeletions.has(rel) && !info.isDirectory()) return mismatch;
      if (info.isSymbolicLink()) {
        const target = readlinkSync(abs, { encoding: 'buffer' });
        const hash = createHash(entry?.sha.length === 40 ? 'sha1' : 'sha256').update(`blob ${target.length}\0`).update(target).digest('hex');
        if (entry && (entry.mode !== '120000' || entry.sha !== hash)) return mismatch;
        hasher.update(`link\0${rel}\0${hash}\0`);
      } else if (info.isFile()) {
        const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile()) {
            if (entry) return mismatch;
            hasher.update(`other\0${fdStat.mode}\0${rel}\0`);
            continue;
          }
          const fileHash = createHash(entry?.sha.length === 40 ? 'sha1' : 'sha256').update(`blob ${fdStat.size}\0`);
          for (; ;) {
            const n = readSync(fd, chunk, 0, chunk.length, null);
            if (n === 0) break;
            fileHash.update(chunk.subarray(0, n));
          }
          const hash = fileHash.digest('hex');
          // Git on Windows checks out with core.fileMode and core.symlinks off: only the bytes can differ there.
          const mode = process.platform === 'win32' ? entry?.mode : (fdStat.mode & 0o100) ? '100755' : '100644';
          if (entry && (entry.mode !== mode
            || (entry.sha !== hash && !matchesCheckoutBlob(repo, entry, fd, fdStat.size, chunk, env)))) return mismatch;
          hasher.update(`file\0${fdStat.mode}\0${rel}\0${hash}\0`);
        } finally {
          closeSync(fd);
        }
      } else {
        if (entry) return mismatch;
        hasher.update(`other\0${info.mode}\0${rel}\0`);
      }
    }
    return { ok: true, digest: hasher.digest('hex') };
  } catch (error) {
    return { ok: false, reason: failure(error) };
  }
}

type ReviewCancelSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

const CANCEL_SIGNALS: readonly ReviewCancelSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const CANCEL_ESCALATION_MS = 5000;

const CANCEL_EXIT_CODE: Record<ReviewCancelSignal, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

function createReviewCancellation() {
  const abort = new AbortController();
  const cancelled = Promise.withResolvers<ReviewCancelSignal>();
  let received: ReviewCancelSignal | null = null;
  let forward: ((signal: NodeJS.Signals) => void) | undefined;
  function onSignal(signal: ReviewCancelSignal) {
    if (received) {
      forward?.('SIGKILL');
      return;
    }
    received = signal;
    abort.abort(signal);
    cancelled.resolve(signal);
    forward?.(signal === 'SIGINT' ? 'SIGTERM' : signal);
  }
  const listeners = CANCEL_SIGNALS.map(sig => {
    const listener = () => onSignal(sig);
    process.on(sig, listener);
    return () => process.off(sig, listener);
  });
  return {
    signal: abort.signal,
    cancelled: cancelled.promise,
    cancelledBy: () => received,
    attachChild(signalTree: (signal: NodeJS.Signals) => void) {
      forward = signalTree;
      return () => { forward = undefined; };
    },
    async flush() {
      // Signals received during synchronous Git or client calls need a poll turn before launch.
      if (!received) await immediate();
      if (!received) await immediate();
      return received;
    },
    dispose() {
      for (const remove of listeners) remove();
    },
  };
}

type ReviewCancellation = ReturnType<typeof createReviewCancellation>;

interface ReviewProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
  cancelSignal: ReviewCancelSignal | null;
  stdout: string;
  stderr: string;
}

async function runReviewProcess(
  command: Command,
  cwd: string,
  env: NodeJS.ProcessEnv,
  capture: boolean,
  cancellation: ReviewCancellation,
): Promise<ReviewProcessExit> {
  const bin = resolveExecutable(command.bin, env, { cwd });
  if (!bin) return Promise.resolve({ code: null, signal: null, error: `spawn ${command.bin} ENOENT`, cancelSignal: null, stdout: '', stderr: '' });
  const { promise, resolve } = Promise.withResolvers<ReviewProcessExit>();
  let child: ChildProcess;
  const detached = capture && process.platform !== 'win32';
  try {
    const launch = capture ? prepareCommand(bin, command.args, env) : prepareInteractive(bin, command.args, cwd, env);
    const signal = await cancellation.flush();
    if (signal) return { code: null, signal, error: null, cancelSignal: signal, stdout: '', stderr: '' };
    child = typeof launch === 'function' ? launch()
      : spawn(launch.bin, launch.args, { ...launch.options, cwd, detached, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return Promise.resolve({ code: null, signal: null, error: error instanceof Error ? error.message : String(error), cancelSignal: null, stdout: '', stderr: '' });
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  if (capture && child.stdout) {
    child.stdout.on('data', (buf: Buffer) => {
      const remaining = MAX_CAPTURE_STDOUT - stdoutBytes;
      if (remaining <= 0) return;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stdoutBytes += slice.length;
      stdout.push(slice);
    });
  }
  if (capture && child.stderr) {
    child.stderr.on('data', (buf: Buffer) => {
      const remaining = MAX_CAPTURE_STDERR - stderrBytes;
      if (remaining <= 0) return;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrBytes += slice.length;
      stderr.push(slice);
    });
  }
  let settled = false;
  let escalateTimer: NodeJS.Timeout | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  const finish = (result: ReviewProcessExit) => {
    if (settled) return;
    settled = true;
    clearTimeout(escalateTimer);
    clearTimeout(closeTimer);
    detachChild();
    resolve(result);
  };
  const killTree = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    if (child.exitCode === null && child.signalCode === null) terminateProcessTree(child.pid, signal);
    if (detached) {
      try { process.kill(-child.pid, signal); } catch { /* process group already gone */ }
    }
    if (signal === 'SIGKILL') {
      clearTimeout(escalateTimer);
      if (capture && !closeTimer) {
        closeTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({
            code: child.exitCode,
            signal: child.signalCode,
            error: null,
            cancelSignal: cancellation.cancelledBy(),
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
          });
        }, 250);
        closeTimer.unref();
      }
    } else if (process.platform !== 'win32' && !escalateTimer) {
      escalateTimer = setTimeout(() => killTree('SIGKILL'), CANCEL_ESCALATION_MS);
      escalateTimer.unref();
    }
  };
  const detachChild = cancellation.attachChild(killTree);
  child.on('error', (error) => {
    finish({ code: null, signal: null, error: error.message, cancelSignal: cancellation.cancelledBy(), stdout: '', stderr: '' });
  });
  child.on('close', (code, signal) => {
    const cancelSignal = cancellation.cancelledBy() ?? (signal === 'SIGINT' ? 'SIGINT' : null);
    finish({ code, signal, error: null, cancelSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
  });
  return promise;
}

export function reviewErrorResult(
  opts: { repo: string; baseRef: string; ci: boolean; client?: ReviewClientName | null; exitCode?: number; status?: 'error' | 'incomplete' | 'cancelled' },
  reason: string,
  scope?: Partial<Pick<DiffReviewScope, 'baseCommit' | 'effectiveBaseCommit' | 'headCommit' | 'hash' | 'changes'>>,
  reportPath: string | null = null,
): StandaloneReviewResult {
  return {
    ok: false,
    exitCode: opts.exitCode ?? 1,
    status: opts.status ?? 'error',
    blocking: true,
    repository: opts.repo,
    baseRef: opts.baseRef,
    baseCommit: scope?.baseCommit ?? null,
    effectiveBaseCommit: scope?.effectiveBaseCommit ?? null,
    headCommit: scope?.headCommit ?? null,
    codeHash: scope?.hash ?? null,
    client: opts.client ?? null,
    ci: opts.ci,
    filesReviewed: scope?.changes?.length ?? 0,
    changedFiles: scope?.changes ?? [],
    reportPath,
    counts: emptyCounts(),
    findings: [],
    reason,
  };
}

function cancelledReviewResult(
  opts: { repo: string; baseRef: string; ci: boolean; client?: ReviewClientName | null },
  signal: ReviewCancelSignal,
  scope?: Partial<Pick<DiffReviewScope, 'baseCommit' | 'effectiveBaseCommit' | 'headCommit' | 'hash' | 'changes'>>,
): StandaloneReviewResult {
  return reviewErrorResult(
    { ...opts, exitCode: CANCEL_EXIT_CODE[signal], status: 'cancelled' },
    'payment review cancelled',
    scope,
  );
}

export async function runStandaloneReview(opts: StandaloneReviewOptions): Promise<StandaloneReviewResult> {
  const { repo, baseRef, exclude, env, ci } = opts;
  const reviewId = randomUUID();
  const relativeScope = `${WIZARD_DIR}/reviews/${reviewId}/review-scope`;
  const reviewDir = join(repo, WIZARD_DIR, 'reviews', reviewId);
  const errorResult = (reason: string) => reviewErrorResult({ repo, baseRef, ci, client: opts.client }, reason);
  const cancellation = createReviewCancellation();
  let removeScope: (() => void) | null = null;
  try {
    const earlySig = await cancellation.flush();
    if (earlySig) {
      return cancelledReviewResult({ repo, baseRef, ci, client: opts.client ?? null }, earlySig);
    }
    const planned = planDiffReviewScope(repo, baseRef, env, exclude);
    const afterPlanSig = await cancellation.flush();
    if (afterPlanSig) {
      return cancelledReviewResult({ repo, baseRef, ci, client: opts.client ?? null }, afterPlanSig, planned.ok ? planned.plan : undefined);
    }
    if (!planned.ok) {
      return reviewErrorResult({ repo, baseRef, ci, client: opts.client ?? null }, planned.reason);
    }
    const { plan } = planned;
    if (plan.changes.length === 0) {
      const saved = saveReport(repo, cleanReviewReport(plan.hash));
      if (!saved.ok) {
        return reviewErrorResult({ repo, baseRef, ci, client: opts.client ?? null }, saved.reason, plan);
      }
      return {
        ok: true,
        exitCode: 0,
        status: 'clean',
        blocking: false,
        repository: repo,
        baseRef,
        baseCommit: plan.baseCommit,
        effectiveBaseCommit: plan.effectiveBaseCommit,
        headCommit: plan.headCommit,
        codeHash: plan.hash,
        client: opts.client ?? null,
        ci,
        filesReviewed: 0,
        changedFiles: [],
        reportPath: join(repo, REVIEW_REPORT),
        counts: emptyCounts(),
        findings: [],
      };
    }
    const problem = ensureRealDir(repo, [WIZARD_DIR, 'reviews']);
    if (problem) {
      const sig = await cancellation.flush();
      if (sig) return cancelledReviewResult({ repo, baseRef, ci, client: opts.client ?? null }, sig, plan);
      return errorResult(problem);
    }
    try {
      writeFileSync(join(repo, WIZARD_DIR, 'reviews', '.gitignore'), '*\n', { flag: 'wx' });
    } catch (error) {
      if (field(error, 'code') !== 'EEXIST') throw error;
    }
    // A journey or prompt handler can exit synchronously before async cleanup resumes.
    removeScope = () => {
      try { rmSync(reviewDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    };
    process.once('exit', removeScope);
    mkdirSync(reviewDir, { mode: 0o700 });
    return await runScopedReview(opts, plan, reviewDir, relativeScope, cancellation);
  } catch (error) {
    const sig = await cancellation.flush();
    if (sig) return cancelledReviewResult({ repo, baseRef, ci, client: opts.client ?? null }, sig);
    return errorResult(failure(error));
  } finally {
    try {
      if (removeScope) {
        process.off('exit', removeScope);
        removeScope();
        if (lstatSync(reviewDir, { throwIfNoEntry: false })) {
          return errorResult(`Could not remove private review copies at ${reviewDir}. Check directory permissions.`);
        }
      }
    } finally {
      cancellation.dispose();
    }
  }
}

async function runScopedReview(
  opts: StandaloneReviewOptions,
  plan: PlannedDiffReviewScope,
  reviewDir: string,
  relativeScope: string,
  cancellation: ReviewCancellation,
): Promise<StandaloneReviewResult> {
  const { repo, baseRef, exclude, env, ci, json } = opts;
  const scopeDir = join(repo, relativeScope);

  const scoped = materializeDiffReviewScope(repo, plan, scopeDir, env);
  const afterScopeSig = await cancellation.flush();
  if (afterScopeSig) {
    return cancelledReviewResult({ repo, baseRef, ci, client: opts.client ?? null }, afterScopeSig, scoped.ok ? scoped.scope : plan);
  }
  if (!scoped.ok) {
    return reviewErrorResult({ repo, baseRef, ci, client: opts.client ?? null }, scoped.reason, plan);
  }
  const { scope } = scoped;
  let client: ReviewClientName;
  let bundle: Bundle;
  if (opts.client && opts.bundle) {
    client = opts.client;
    bundle = opts.bundle;
  } else if (opts.prepare) {
    const ready = await Promise.race([opts.prepare(cancellation.signal), cancellation.cancelled]);
    if (typeof ready === 'string') return cancelledReviewResult(opts, ready, scope);
    const interrupted = await cancellation.flush();
    if (interrupted) return cancelledReviewResult(opts, interrupted, scope);
    if (!ready.ok) {
      return reviewErrorResult(
        { repo, baseRef, ci, client: opts.client ?? null, exitCode: ready.exitCode ?? 1, status: ready.exitCode === 130 ? 'cancelled' : 'error' },
        ready.reason,
        scope,
      );
    }
    client = ready.client;
    bundle = ready.bundle;
  } else {
    return reviewErrorResult({ repo, baseRef, ci, client: opts.client ?? null }, 'review client and bundle are required', scope);
  }

  if (!hasReview(bundle)) {
    return reviewErrorResult({ repo, baseRef, ci, client }, `the selected Straddle skills bundle does not include ${REVIEW_SKILL}`, scope);
  }

  const label = CLIENT_LABEL[client];
  const mcp = client === 'codex' ? codexMcpOff(repo, env) : { ok: true as const, config: [] };
  if (client === 'codex') {
    const afterMcpSig = await cancellation.flush();
    if (afterMcpSig) return cancelledReviewResult({ repo, baseRef, ci, client }, afterMcpSig, scope);
  }
  if (!mcp.ok) {
    return reviewErrorResult({ repo, baseRef, ci, client }, mcp.reason, scope);
  }

  const rules = diffRules(exclude);
  const headEntries = new Map(scope.headEntries.map((entry) => [entry.rel, entry]));
  const deleted = new Set<string>();
  const changed = new Set<string>();
  for (const change of scope.changes) (change.kind === 'deleted' ? deleted : changed).add(change.path);
  const beforeWorktree = worktreeDigest(repo, headEntries, deleted, changed, rules, env);
  const afterWorktreeSig = await cancellation.flush();
  if (afterWorktreeSig) {
    return cancelledReviewResult({ repo, baseRef, ci, client }, afterWorktreeSig, scope);
  }
  if (!beforeWorktree.ok) {
    return reviewErrorResult({ repo, baseRef, ci, client }, beforeWorktree.reason, scope);
  }

  const eventsFile = join(reviewDir, 'events.jsonl');
  const settingsPath = join(reviewDir, 'settings.json');
  const command = reviewCommand({
    client,
    repo,
    settingsPath,
    pluginDir: bundle.path,
    line: `${REVIEW_LINE}\n${REVIEW_SCOPE_LINE}${relativeScope}`,
    codexConfig: mcp.config,
    nonInteractive: ci || json,
  });
  if (!command) {
    return reviewErrorResult({ repo, baseRef, ci, client }, `the payment review runs in Claude Code or Codex, not ${label}`, scope);
  }

  if (client === 'claude') {
    const hook = claudeCommandHook([process.execPath, REVIEW_HOOK_SCRIPT, '--events', eventsFile, '--repo', repo, '--gate', '']);
    writeFileAtomicNoFollow(
      settingsPath,
      JSON.stringify(reviewSettings({ SessionStart: [{ hooks: hook }], SessionEnd: [{ hooks: hook }], Stop: [{ hooks: hook }], PostToolUse: [{ hooks: hook }] }), null, 2),
    );
  }

  const beforeLaunchSig = await cancellation.flush();
  if (beforeLaunchSig) {
    return cancelledReviewResult({ repo, baseRef, ci, client }, beforeLaunchSig, scope);
  }

  opts.beforeLaunch?.();
  const startedAt = new Date().toISOString();
  const follower = client === 'codex' ? followCodex(env, repo, eventsFile, Date.now() - 1000, null) : null;
  const exit = await runReviewProcess(command, repo, env, ci || json, cancellation);
  const rollout: Rollout | undefined = follower?.stop();

  const afterChildSig = cancellation.cancelledBy() ?? exit.cancelSignal ?? await cancellation.flush();
  if (afterChildSig) {
    return cancelledReviewResult({ repo, baseRef, ci, client }, afterChildSig, scope);
  }
  if (exit.error) {
    return reviewErrorResult({ repo, baseRef, ci, client }, `${label} couldn't start: ${exit.error}`, scope);
  }
  if (exit.code !== 0) {
    const detail = redact(sanitize(exit.stderr)).trim().split('\n').slice(-5).join('\n').slice(-1000);
    return reviewErrorResult({ repo, baseRef, ci, client, status: 'incomplete' }, `${label} exited ${exit.signal ?? exit.code}${detail ? `: ${detail}` : ''}`, scope);
  }

  const events = readObservedEvents(eventsFile).events.filter((e) => e.at >= startedAt);
  const transcripts = [...new Set(events.flatMap((e) => (e.kind === 'session-start' && e.transcript ? [e.transcript] : [])))];
  const primaryMessages = client === 'codex' ? (rollout?.text ?? []) : transcripts.flatMap((path) => transcriptAssistantMessages(path));
  let report = parseReport(primaryMessages);
  if (!report.ok && (ci || json) && exit.stdout.trim()) {
    const fallback = parseReport(exit.stdout);
    if (fallback.ok) report = fallback;
  }
  if (!report.ok) {
    return reviewErrorResult({ repo, baseRef, ci, client, status: 'incomplete' }, report.reason, scope);
  }

  const afterTree = diffHeadTreeHash(repo, exclude, env);
  const afterWorktree = worktreeDigest(repo, headEntries, deleted, changed, rules, env);
  const beforeSaveSig = await cancellation.flush();
  if (beforeSaveSig) {
    return cancelledReviewResult({ repo, baseRef, ci, client }, beforeSaveSig, scope);
  }
  if (
    !afterTree.ok
    || afterTree.headCommit !== scope.headCommit
    || afterTree.hash !== scope.hash
    || !afterWorktree.ok
    || afterWorktree.digest !== beforeWorktree.digest
  ) {
    return reviewErrorResult({ repo, baseRef, ci, client }, 'the code changed while the payment review ran', scope);
  }

  if (report.codeHash !== null ? report.codeHash !== scope.hash : report.status !== 'incomplete') {
    return reviewErrorResult({ repo, baseRef, ci, client }, "the report's Code hash isn't the code's", scope);
  }

  const saved = saveReport(repo, report.payload);
  if (!saved.ok) {
    return reviewErrorResult({ repo, baseRef, ci, client }, saved.reason, scope);
  }
  const reportPath = join(repo, REVIEW_REPORT);
  const parsed = parseReviewFindings(report.payload, report.status);

  if (report.status === 'incomplete') {
    return {
      ok: false,
      exitCode: 1,
      status: 'incomplete',
      blocking: true,
      repository: repo,
      baseRef,
      baseCommit: scope.baseCommit,
      effectiveBaseCommit: scope.effectiveBaseCommit,
      headCommit: scope.headCommit,
      codeHash: scope.hash,
      client,
      ci,
      filesReviewed: scope.changes.length,
      changedFiles: scope.changes,
      reportPath,
      counts: parsed.counts,
      findings: parsed.findings,
      reason: `the review reported ${report.statusLine}`,
    };
  }

  if (report.status === 'findings' && parsed.malformed) {
    return {
      ok: false,
      exitCode: 1,
      status: 'incomplete',
      blocking: true,
      repository: repo,
      baseRef,
      baseCommit: scope.baseCommit,
      effectiveBaseCommit: scope.effectiveBaseCommit,
      headCommit: scope.headCommit,
      codeHash: scope.hash,
      client,
      ci,
      filesReviewed: scope.changes.length,
      changedFiles: scope.changes,
      reportPath,
      counts: parsed.counts,
      findings: parsed.findings,
      reason: 'the review reported findings, but the findings table could not be parsed',
    };
  }

  const blocking = parsed.blocking;
  return {
    ok: !blocking,
    exitCode: blocking ? 1 : 0,
    status: report.status,
    blocking,
    repository: repo,
    baseRef,
    baseCommit: scope.baseCommit,
    effectiveBaseCommit: scope.effectiveBaseCommit,
    headCommit: scope.headCommit,
    codeHash: scope.hash,
    client,
    ci,
    filesReviewed: scope.changes.length,
    changedFiles: scope.changes,
    reportPath,
    counts: parsed.counts,
    findings: parsed.findings,
  };
}

const shortSha = (sha: string) => sha.slice(0, 12);

function baseText({ baseRef, baseCommit, effectiveBaseCommit }: StandaloneReviewResult): string {
  if (!effectiveBaseCommit) return baseRef;
  return baseCommit && baseCommit !== effectiveBaseCommit
    ? `${baseRef} (merge-base ${shortSha(effectiveBaseCommit)}, ref ${shortSha(baseCommit)})`
    : `${baseRef} (${shortSha(effectiveBaseCommit)})`;
}

function statusText({ status, blocking }: StandaloneReviewResult): string {
  if (status !== 'findings') return status;
  return blocking ? 'findings (blocking Critical/High)' : 'findings (Medium/Low only)';
}

// What the review ran on and how it ended, as label and value.
function reviewFacts(result: StandaloneReviewResult): Array<[string, string]> {
  const { counts, status } = result;
  const facts: Array<[string, string]> = [];
  if (result.baseRef) facts.push(['Base', sanitize(baseText(result))]);
  if (result.headCommit) facts.push(['Head', shortSha(result.headCommit)]);
  if (result.client) facts.push(['Client', CLIENT_LABEL[result.client]]);
  facts.push(['Files reviewed', String(result.filesReviewed)]);
  if (result.reportPath) facts.push(['Report', sanitize(result.reportPath)]);
  facts.push(['Status', statusText(result)]);
  if (counts.total > 0 || status === 'clean' || status === 'findings') {
    facts.push(['Findings', `Critical ${counts.critical}, High ${counts.high}, Medium ${counts.medium}, Low ${counts.low} (total ${counts.total})`]);
  }
  return facts;
}

export function formatReviewSummary(result: StandaloneReviewResult): string {
  const lines = ['Straddle payment review', ...reviewFacts(result).map(([label, value]) => `  ${label.padEnd(16)}${value}`)];
  for (const finding of result.findings) {
    lines.push(`    [${finding.severity.toUpperCase()}] ${sanitize(finding.location)} - ${sanitize(finding.impact)}`);
    lines.push(`      Fix: ${sanitize(finding.fix)}`);
  }
  if (result.reason) lines.push(`  Detail          ${sanitize(result.reason)}`);
  return lines.join('\n');
}

const DIFF_MAX_FILES = 200;
const DIFF_MAX_BYTES = 256 * 1024;
const DIFF_MAX_LINES = 200;

export interface ReviewedDiff { readonly text: string; readonly note?: string }

// With --no-renames, both names in the header must be the same reviewed path. Git uses C quoting even with
// core.quotePath=false for controls, quotes and backslashes. Spaces alone don't cause quoting.
function patchHeader(path: string): string {
  if (!/[\x00-\x1f"\\\x7f]/.test(path)) return `diff --git a/${path} b/${path}`;
  const escaped = path.replace(/[\x00-\x1f"\\\x7f]/g, char => {
    const code = char.charCodeAt(0);
    if (char === '"' || char === '\\') return `\\${char}`;
    if (code >= 7 && code <= 13) return `\\${'abtnvfr'[code - 7]}`;
    return `\\${code.toString(8).padStart(3, '0')}`;
  });
  return `diff --git "a/${escaped}" "b/${escaped}"`;
}

// Git can repeat a key fragment of any length after the hunk's second `@@`, even outside the key's own hunk.
const KEY_ROW = /^(@@ [-+,\d ]+ @@ )?[^\S\n]*["'`]?([A-Za-z0-9+/]+)={0,2}(?:\\n)?["'`]?[^\S\n]*[,;+]?$/;
const INLINE_KEY = /(?<=-----BEGIN [A-Z ]*PRIVATE KEY-----)(?!["'`][ \t]*(?:[),;\]}]|$)).+/gm;

// A PEM body can end in just four characters. If the hunk starts inside a key, the END line still tells us
// which rows belong to it. Never let an unfinished key mask another hunk or file.
function redactKeyBodies(side: readonly { mark: string; text: string }[]): string {
  const lines = side.map(row => row.text);
  let start = 0;
  let inKey = false;
  for (const [i, { mark, text }] of side.entries()) {
    const row = KEY_ROW.exec(text);
    if (row?.[1]) lines[i] = `${row[1]}[redacted]`;
    // Shared context rows may already be masked from the other side of the diff.
    if (mark && (row || text === '[redacted]')) {
      if (inKey || (row?.[2]?.length ?? 0) >= 40) lines[i] = '[redacted]';
      continue;
    }
    if (mark && /-----END [A-Z ]*PRIVATE KEY-----/.test(text)) lines.fill('[redacted]', start, i);
    start = i + 1;
    inKey = Boolean(mark) && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text);
  }
  return lines.join('\n').replace(INLINE_KEY, '[redacted]');
}

// Literal pathspecs still match children when a file becomes a directory. Filter raw Git headers before
// sanitizing. Redact each side as a whole, because a label can sit on the line above its value.
function redactDiff(diff: string, paths: readonly string[]): string {
  const headers = new Set(paths.map(patchHeader));
  let keep = false;
  const rows = diff.split('\n').filter(line => {
    if (line.startsWith('diff --git ')) keep = headers.has(line);
    return keep;
  }).map((raw) => {
    const line = sanitizeOneLine(raw.replace(/\r$/, ''));
    const mark = /^[ +-]/.test(line) ? 1 : 0;
    return { mark: line.slice(0, mark), text: line.slice(mark) };
  });
  for (const otherSide of ['+', '-']) {
    const side = rows.filter((row) => row.mark !== otherSide);
    const safe = redact(redactKeyBodies(side), { prose: true }).split('\n');
    for (const [i, row] of side.entries()) row.text = safe[i]!;
  }
  return rows.map(({ mark, text }) => mark + text).join('\n');
}

// Git's output, cut after the last whole line that fits `limit` bytes.
function gitUpTo(repo: string, args: string[], env: NodeJS.ProcessEnv, limit: number): { text: string; cut: boolean } {
  try {
    return { text: gitRaw(repo, args, env, undefined, limit).toString('utf8'), cut: false };
  } catch (error) {
    const partial = field(error, 'stdout');
    if (field(error, 'code') !== 'ENOBUFS' || !Buffer.isBuffer(partial)) throw error;
    const end = partial.lastIndexOf('\n', limit - 1) + 1;
    return { text: partial.subarray(0, end).toString('utf8'), cut: true };
  }
}

// The diff behind a saved report. It names only the files the review kept, so --exclude and sensitive paths stay out.
export function readReviewedUnifiedDiff(result: StandaloneReviewResult, env: NodeJS.ProcessEnv = process.env): ReviewedDiff | null {
  const { repository, effectiveBaseCommit: base, headCommit: head, changedFiles, reportPath } = result;
  if (!reportPath || !base || !head || !changedFiles.length) return null;
  const paths = changedFiles.slice(0, DIFF_MAX_FILES).map((change) => change.path);
  try {
    const { text, cut } = gitUpTo(repository, [
      '--literal-pathspecs', '-c', 'core.quotePath=false',
      'diff-tree', '-p', '--relative', '--src-prefix=a/', '--dst-prefix=b/', '--no-color',
      '--no-renames', '--no-textconv', '--no-ext-diff', base, head, '--', ...paths,
    ], env, DIFF_MAX_BYTES);
    const shortened = cut || paths.length < changedFiles.length;
    return { text: redactDiff(text, paths), note: shortened ? `This diff is shortened. Run \`git diff ${shortSha(base)} ${shortSha(head)}\` to see all of it.` : undefined };
  } catch (error) {
    return { text: '', note: `Couldn't read the reviewed diff: ${failure(error)}` };
  }
}

const REVIEW_TONE: Record<StandaloneReviewResult['status'], BadgeTone> = {
  clean: 'success', findings: 'warning', incomplete: 'danger', error: 'danger', cancelled: 'muted',
};
const SEVERITY_TONE: Record<FindingSeverity, BadgeTone> = { critical: 'danger', high: 'danger', medium: 'warning', low: 'muted' };

function diffSections({ text, note }: ReviewedDiff): ScrollbackSection[] {
  return [
    { kind: 'diff', heading: 'Reviewed diff', unifiedDiff: text, maxLines: DIFF_MAX_LINES },
    { kind: 'bullets', items: note ? [note] : [], tone: 'muted' },
  ];
}

function findingSection({ severity, location, impact, fix }: ReviewFinding, index: number): ScrollbackSection {
  return {
    kind: 'key-values',
    heading: index === 0 ? 'Findings' : undefined,
    rows: [[severity.toUpperCase(), location, SEVERITY_TONE[severity]], ['Impact', impact], ['Fix', fix]],
  };
}

// The diff comes first, so a long one never scrolls the result and its findings away from the prompt.
export function reviewScrollbackDocument(result: StandaloneReviewResult, diff: ReviewedDiff | null): ScrollbackDocument {
  const tone = result.status === 'findings' && result.blocking ? 'danger' : REVIEW_TONE[result.status];
  // The title already carries the status, and every finding is listed below with its severity.
  const facts = reviewFacts(result).filter(([label]) => label !== 'Status' && label !== 'Findings');
  return {
    title: 'Straddle payment review',
    status: { tone, label: statusText(result) },
    sections: [
      ...(diff ? diffSections(diff) : []),
      { kind: 'key-values', heading: 'Result', rows: result.reason ? [...facts, ['Detail', result.reason]] : facts },
      ...result.findings.map(findingSection),
    ],
  };
}
