import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { detectedAddCapabilities } from '../add.ts';
import { repoDelivery } from '../delivery.ts';
import { discover, globPattern, isPythonVenvDir, readRepoFile, sensitiveReason, SKIPPED_DIRS } from '../discovery.ts';
import { resolveExecutable, safeSubprocessEnv } from '../exec-path.ts';
import { redact } from '../log.ts';
import { planDecisionLog } from '../plan-decisions.ts';
import { INTEGRATION_PLAN } from '../programs.ts';
import { planApprovalFromText } from '../progress.ts';
import { isAdoptedReceipt, loadReceipt } from '../receipt.ts';
import { parseUnifiedDiff, type DiffRow } from '../tui-models.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { AddCapabilitySlug, WorkbenchRepoSnapshot } from './types.ts';

const MAX_TREE_FILES = 500;
const MAX_VISITED_ENTRIES = 10_000;
const MAX_TREE_DEPTH = 12;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_PREVIEW_LINES = 2000;
const DIFF_MAX_BUFFER = 2 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 10_000;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const HUNK_HEADER_RE = /^(@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)(.*)$/;
const SYMLINK_MODE_RE = /^(?:(?:new|deleted) file |(?:old|new) )mode 120000$/;
const GIT_SAFE_ARGS = [
  '--no-pager',
  '--literal-pathspecs',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.quotePath=false',
] as const;
const DIFF_FLAGS = [
  'diff',
  '--relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-renames',
  '--no-textconv',
  '--no-ext-diff',
  '--no-color',
  '--unified=3',
] as const;

export type FilePreviewResult =
  | { readonly kind: 'ok'; readonly lines: readonly string[] }
  | { readonly kind: 'message'; readonly text: string };

export type GitDiffResult =
  | {
    readonly kind: 'ready';
    readonly scope: 'file' | 'workspace';
    readonly target: string;
    readonly ext: string;
    readonly rows: readonly DiffRow[];
    readonly added: number;
    readonly removed: number;
  }
  | { readonly kind: 'clean' | 'too-large' | 'not-git' | 'error'; readonly message: string };

export type GitRunResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly kind: 'too-large' | 'not-git' | 'unborn' | 'error'; readonly message: string };

export function isSafeRepoPath(
  relPath: string,
  excludePatterns: readonly RegExp[],
  excludedPaths: ReadonlySet<string>,
): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.endsWith('/') || relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  if (CONTROL_CHARS.test(relPath)) return false;
  const parts = relPath.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (!seg || seg === '.' || seg === '..') return false;
    if (sensitiveReason(seg) !== null || Object.hasOwn(SKIPPED_DIRS, seg)) return false;
    prefix = i === 0 ? seg : `${prefix}/${seg}`;
    if (excludedPaths.has(prefix) || excludePatterns.some(re => re.test(prefix))) return false;
  }
  return true;
}

export function hasSymlinkInPath(root: string, relPath: string): boolean {
  let cur = root;
  for (const seg of relPath.split('/')) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function collectSafeRepoFiles(
  root: string,
  excludePatterns: readonly RegExp[],
  excludedPaths: ReadonlySet<string>,
): string[] {
  const files: string[] = [];
  let visited = 0;
  const visit = (dir: string, relPrefix: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    const subdirs: Array<{ abs: string; rel: string }> = [];
    for (const name of names) {
      if (visited >= MAX_VISITED_ENTRIES || files.length >= MAX_TREE_FILES) return;
      visited += 1;
      const abs = join(dir, name);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (!isSafeRepoPath(rel, excludePatterns, excludedPaths)) continue;
      if (stat.isDirectory()) {
        if (name === 'env' && isPythonVenvDir(abs)) continue;
        if (depth < MAX_TREE_DEPTH) subdirs.push({ abs, rel });
      } else if (stat.isFile()) {
        files.push(rel);
      }
    }
    for (const sub of subdirs) {
      if (visited >= MAX_VISITED_ENTRIES || files.length >= MAX_TREE_FILES) return;
      visit(sub.abs, sub.rel, depth + 1);
    }
  };
  visit(root, '', 0);
  return files;
}

export function inspectWorkbenchRepo(repo: string, _env: NodeJS.ProcessEnv = process.env): WorkbenchRepoSnapshot {
  const root = resolve(repo);
  const loaded = loadReceipt(root);
  const receipt = loaded.kind === 'found' ? loaded.receipt : null;
  const rawExcludes = receipt?.exclude ?? [];
  const excludePatterns = rawExcludes.map(g => new RegExp(globPattern(g)));
  const facts = discover(root, rawExcludes);
  const excludedPaths = new Set(
    facts.excluded
      .map(entry => entry.path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''))
      .filter(path => path.length > 0 && path !== '.'),
  );
  const usage = facts.straddleUsage;
  const plan = readRepoFile(root, INTEGRATION_PLAN, rawExcludes);
  const planLog = planDecisionLog(plan.kind === 'read' ? plan.text : '');
  const approvedPlanHash = plan.kind === 'read'
    ? planApprovalFromText(INTEGRATION_PLAN, plan.text, undefined, isAdoptedReceipt(receipt)).hash : null;
  const { delivery } = repoDelivery(root, rawExcludes, receipt?.context, { planLog, usage });
  const files = collectSafeRepoFiles(root, excludePatterns, excludedPaths);
  const capabilities = new Set<AddCapabilitySlug>(detectedAddCapabilities(usage));
  return { root, facts, usage, receipt, receiptKind: loaded.kind, planLog, approvedPlanHash, delivery, excludePatterns, excludedPaths, files, capabilities };
}

export function readSafeFilePreview(snapshot: WorkbenchRepoSnapshot, relPath: string): FilePreviewResult {
  if (!isSafeRepoPath(relPath, snapshot.excludePatterns, snapshot.excludedPaths)) {
    return { kind: 'message', text: 'File is excluded from preview.' };
  }
  if (hasSymlinkInPath(snapshot.root, relPath)) {
    return { kind: 'message', text: 'Symlinks are not opened in preview.' };
  }
  let stat;
  try {
    stat = lstatSync(join(snapshot.root, ...relPath.split('/')));
  } catch {
    return { kind: 'message', text: 'File is no longer readable on disk.' };
  }
  if (!stat.isFile()) return { kind: 'message', text: 'Selected path is not a regular file.' };
  if (stat.size > MAX_PREVIEW_BYTES) {
    return { kind: 'message', text: `File exceeds ${Math.round(MAX_PREVIEW_BYTES / 1024)} KiB preview limit.` };
  }
  const read = readRepoFile(snapshot.root, relPath, snapshot.receipt?.exclude ?? []);
  if (read.kind !== 'read') {
    return { kind: 'message', text: read.kind === 'absent' ? 'File not found.' : `Skipped: ${read.reason}.` };
  }
  if (read.text.includes('\0')) return { kind: 'message', text: 'Binary file cannot be previewed.' };
  const normalized = redact(read.text, { prose: true }).replace(/\r\n?/g, '\n');
  const lines = (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n');
  if (lines.length > MAX_PREVIEW_LINES) {
    return { kind: 'ok', lines: [...lines.slice(0, MAX_PREVIEW_LINES), `… truncated after ${MAX_PREVIEW_LINES} lines`] };
  }
  return { kind: 'ok', lines };
}

function parseDiffPairPath(pair: string): string | null {
  if (!pair.startsWith('a/') || pair.startsWith('"')) return null;
  const half = (pair.length - 1) / 2;
  if (!Number.isInteger(half) || pair[half] !== ' ' || !pair.slice(half + 1).startsWith('b/')) return null;
  const aPath = pair.slice(2, half);
  return aPath && aPath === pair.slice(half + 3) ? aPath : null;
}

export function redactDiffOutput(raw: string, snapshot: WorkbenchRepoSnapshot): { text: string; droppedSections: number } {
  const out: string[] = [];
  let headerBuffer: string[] | null = null;
  let dropping = false;
  let droppedSections = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const flushHeader = () => {
    if (headerBuffer && !dropping) out.push(...headerBuffer);
    headerBuffer = null;
  };

  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const inHunk = oldRemaining > 0 || newRemaining > 0;
    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        flushHeader();
        const pair = line.slice('diff --git '.length);
        const rel = parseDiffPairPath(pair);
        if (!rel || !isSafeRepoPath(rel, snapshot.excludePatterns, snapshot.excludedPaths) || hasSymlinkInPath(snapshot.root, rel)) {
          dropping = true;
          droppedSections += 1;
          headerBuffer = null;
        } else {
          dropping = false;
          headerBuffer = [`diff --git ${redact(pair, { prose: true })}`];
        }
        continue;
      }
      const hunk = HUNK_HEADER_RE.exec(line);
      if (hunk) {
        oldRemaining = hunk[3] === undefined ? 1 : Number(hunk[3]);
        newRemaining = hunk[5] === undefined ? 1 : Number(hunk[5]);
        if (!dropping) {
          flushHeader();
          out.push(`${hunk[1]!}${redact(hunk[6] ?? '', { prose: true })}`);
        }
        continue;
      }
      if (dropping) continue;
      if (SYMLINK_MODE_RE.test(line)) {
        dropping = true;
        droppedSections += 1;
        headerBuffer = null;
        continue;
      }
      const safe = line.startsWith('--- ')
        ? `--- ${redact(line.slice(4), { prose: true })}`
        : line.startsWith('+++ ')
          ? `+++ ${redact(line.slice(4), { prose: true })}`
          : redact(line, { prose: true });
      if (headerBuffer) headerBuffer.push(safe);
      else if (safe) out.push(safe);
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) {
      if (!dropping) out.push(line);
      continue;
    }
    if (line.startsWith('+') && newRemaining > 0) {
      newRemaining -= 1;
      if (!dropping) out.push(`+${redact(line.slice(1), { prose: true })}`);
    } else if (line.startsWith('-') && oldRemaining > 0) {
      oldRemaining -= 1;
      if (!dropping) out.push(`-${redact(line.slice(1), { prose: true })}`);
    } else if (line.startsWith(' ') && oldRemaining > 0 && newRemaining > 0) {
      oldRemaining -= 1;
      newRemaining -= 1;
      if (!dropping) out.push(` ${redact(line.slice(1), { prose: true })}`);
    } else if (!dropping) {
      out.push(redact(line, { prose: true }));
    }
  }
  flushHeader();
  return { text: out.join('\n'), droppedSections };
}

function runGitDiff(repo: string, gitPath: string, safeEnv: NodeJS.ProcessEnv, args: readonly string[]): GitRunResult {
  try {
    const stdout = execFileSync(gitPath, [...GIT_SAFE_ARGS, ...args], {
      cwd: repo,
      env: safeEnv,
      encoding: 'utf8',
      stdio: 'pipe',
      input: '',
      maxBuffer: DIFF_MAX_BUFFER,
      timeout: DIFF_TIMEOUT_MS,
    });
    return { ok: true, stdout };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr ?? '') : '';
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(message)) {
      return { ok: false, kind: 'too-large', message: 'Diff exceeds 2 MiB preview limit. Run `git diff` in your terminal.' };
    }
    if (code === 'ETIMEDOUT' || (err && typeof err === 'object' && 'killed' in err && err.killed === true)) {
      return { ok: false, kind: 'error', message: 'git diff timed out.' };
    }
    if (/not a git repository/i.test(stderr)) {
      return { ok: false, kind: 'not-git', message: 'Not a Git repository.' };
    }
    if (/unknown revision|bad revision|ambiguous argument ['`"]?HEAD/i.test(stderr)) {
      return { ok: false, kind: 'unborn', message: stderr };
    }
    return { ok: false, kind: 'error', message: `git diff failed: ${sanitizeOneLine(stderr.trim().split('\n')[0] || message)}` };
  }
}

function diffForPathspec(
  snapshot: WorkbenchRepoSnapshot,
  gitPath: string,
  safeEnv: NodeJS.ProcessEnv,
  pathspec: string,
): { ok: true; text: string; droppedSections: number } | { ok: false; kind: 'too-large' | 'not-git' | 'error'; message: string } {
  let run = runGitDiff(snapshot.root, gitPath, safeEnv, [...DIFF_FLAGS, 'HEAD', '--', pathspec]);
  if (!run.ok && run.kind === 'unborn') {
    // Git computes the empty tree in this repo's object format without writing it.
    const empty = runGitDiff(snapshot.root, gitPath, safeEnv, ['hash-object', '-t', 'tree', '--stdin']);
    run = empty.ok ? runGitDiff(snapshot.root, gitPath, safeEnv, [...DIFF_FLAGS, empty.stdout.trim(), '--', pathspec]) : empty;
  }
  if (!run.ok) return { ok: false, kind: run.kind === 'unborn' ? 'error' : run.kind, message: run.message };
  return { ok: true, ...redactDiffOutput(run.stdout, snapshot) };
}

function isInsideGitWorkTree(repo: string, gitPath: string, safeEnv: NodeJS.ProcessEnv): boolean {
  try {
    const out = execFileSync(
      gitPath,
      ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--is-inside-work-tree'],
      { cwd: repo, env: safeEnv, encoding: 'utf8', stdio: 'pipe', timeout: DIFF_TIMEOUT_MS },
    );
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

export function readSafeGitDiff(snapshot: WorkbenchRepoSnapshot, selectedFile: string | undefined): GitDiffResult {
  const safeEnv = safeSubprocessEnv(process.env, { cwd: snapshot.root });
  const gitPath = resolveExecutable('git', safeEnv, { cwd: snapshot.root });
  if (!gitPath) return { kind: 'error', message: 'git executable not found on PATH.' };
  if (!isInsideGitWorkTree(snapshot.root, gitPath, safeEnv)) {
    return { kind: 'not-git', message: 'Not a Git repository.' };
  }

  const safeSelected = selectedFile && isSafeRepoPath(selectedFile, snapshot.excludePatterns, snapshot.excludedPaths)
    ? selectedFile
    : undefined;
  const targets = safeSelected ? [safeSelected, '.'] : ['.'];
  let droppedTotal = 0;

  for (const pathspec of targets) {
    const res = diffForPathspec(snapshot, gitPath, safeEnv, pathspec);
    if (!res.ok) return { kind: res.kind, message: res.message };
    droppedTotal += res.droppedSections;
    if (!res.text.trim()) continue;
    const parsed = parseUnifiedDiff(res.text);
    if (parsed.rows.length === 0) continue;
    const firstFile = parsed.rows.find(row => row.kind === 'file');
    const inferredPath = firstFile ? parseDiffPairPath(firstFile.text) : null;
    const ext = pathspec === '.' ? extname(inferredPath ?? safeSelected ?? '') : extname(pathspec);
    const scope = pathspec === '.' ? 'workspace' : 'file';
    const target = scope === 'workspace'
      ? (safeSelected ? `workspace (${safeSelected} clean)` : 'workspace')
      : pathspec;
    return { kind: 'ready', scope, target, ext, rows: parsed.rows, added: parsed.added, removed: parsed.removed };
  }
  return {
    kind: 'clean',
    message: droppedTotal > 0 ? 'No previewable diff (excluded files hidden).' : 'No changes in this workspace.',
  };
}
