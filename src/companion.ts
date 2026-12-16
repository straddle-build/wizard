import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
  renameSync, unlinkSync, watch, writeFileSync, type FSWatcher, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { bundleSupportsCompanion, loadLocalBundle } from './bundle.ts';
import { CLIENT_LABEL, COMPANION_CAPABILITY, SESSION_ID, isClientName, isCompanionClient, type CompanionClientName } from './clients.ts';
import { wizardCommandPrefix } from './command.ts';
import { COMPANION_RUN_ID, launchTerminalPane } from './companion-launcher.ts';
import type {
  CompanionConnectionState, CompanionDecisionRow, CompanionDisclosureRequest, CompanionOption, CompanionPendingSelectionView,
  CompanionPlanSnapshot, CompanionPlanViewState, CompanionQuestion, CompanionViewSnapshot, CompanionWorkbenchHost,
} from './companion-view.ts';
import { readRepoFile, type RepoFile } from './discovery.ts';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';
import { withFileLock } from './file-lock.ts';
import { field, parseJson } from './json.ts';
import { redact } from './log.ts';
import { INTEGRATION_PLAN, PLAN_VISUAL } from './programs.ts';
import { planApprovalFromText, section, tableRows } from './progress.ts';
import { sanitize } from './tui.ts';

interface Owner { client: CompanionClientName; sessionId: string; agentPid: number }
interface Run extends Owner {
  runId: string;
  repoPath: string;
  connection: CompanionConnectionState;
  wizardPid: number | null;
  disconnectedBy?: CompanionViewSnapshot['disconnectedBy'];
  disconnectReason?: string;
  revision: number;
  publishedPlanSha256: string | null;
  question: CompanionQuestion | null;
  previewSeq: number;
  previewOptionId: string | null;
  pendingSelection: string | null;
  notice: string | null;
}

const MAX_BYTES = 64 * 1024;
const TOO_LARGE = 'Companion messages cannot exceed 64 KiB.';
const INVALID = 'Invalid Companion message.';
const PRIVATE = 'Companion needs a private state directory outside the project and owner-only regular files.';
const NOT_FOUND = 'No matching Companion run is available.';
const NOT_PENDING = 'This run is no longer waiting for a pane.';
const STALE = 'The question changed. Review the current options.';
const display = (value: string) => redact(sanitize(value), { prose: true });

class CompanionError extends Error { }

function requireValid(condition: unknown, reason = INVALID): asserts condition {
  if (!condition) throw new CompanionError(reason);
}

function reason(error: unknown): string {
  return error instanceof CompanionError ? error.message : 'Wizard could not access Companion state. Check the file permissions.';
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)));
  return value as Record<string, unknown>;
}

function slug(value: unknown): string {
  requireValid(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value));
  return value;
}

function prose(value: unknown): string {
  requireValid(typeof value === 'string' && value.length <= 4096);
  const text = display(value).trim();
  requireValid(text.length > 0 && text.length <= 4096);
  return text;
}

function items<T extends { id: string }>(value: unknown, parse: (entry: unknown) => T): T[] {
  requireValid(Array.isArray(value) && value.length > 0 && value.length <= 64);
  const list = value.map(parse);
  requireValid(new Set(list.map(item => item.id)).size === list.length);
  return list;
}

function parseQuestion(value: unknown): CompanionQuestion | null {
  if (value === null) return null;
  const q = record(value, ['id', 'number', 'title', 'prompt', 'recommendedOptionId', 'options']);
  const options = items(q.options, entry => {
    const o = record(entry, ['id', 'label', 'summary', 'tradeoffs', 'steps']);
    const steps = items(o.steps, item => {
      const s = record(item, ['id', 'title', 'detail', 'object']);
      return { id: slug(s.id), title: prose(s.title), detail: prose(s.detail), object: s.object === undefined ? undefined : prose(s.object) };
    });
    const option: CompanionOption = { id: slug(o.id), label: prose(o.label), steps };
    if (o.summary !== undefined) option.summary = prose(o.summary);
    if (o.tradeoffs !== undefined) {
      requireValid(Array.isArray(o.tradeoffs) && o.tradeoffs.length <= 64);
      option.tradeoffs = o.tradeoffs.map(prose);
    }
    return option;
  });
  const question: CompanionQuestion = { id: slug(q.id), title: prose(q.title), prompt: prose(q.prompt), options };
  if (q.number !== undefined) question.number = slug(q.number);
  if (q.recommendedOptionId !== undefined) {
    requireValid(options.some(o => o.id === q.recommendedOptionId));
    question.recommendedOptionId = slug(q.recommendedOptionId);
  }
  return question;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validPid(value: unknown): value is number {
  return positive(value) && value <= 0x7fffffff;
}

function alive(pid: number): boolean {
  try { return process.kill(pid, 0); } catch { return false; }
}

const codexBinary = (name: string) => name === 'codex' || name === 'codex.exe';
const ompBinary = (name: string) => name === 'omp' || name === 'omp.exe';

function ancestorPid(matches: (name: string) => boolean): number | null {
  const seen = new Set<number>();
  let pid = process.ppid;
  while (pid > 1 && seen.size < 32 && !seen.has(pid)) {
    seen.add(pid);
    let parent: number;
    if (process.platform === 'linux') {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ', 2)[1]);
        if (matches(readFileSync(`/proc/${pid}/comm`, 'utf8').replace(/\n$/, ''))) return pid;
        const executable = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0', 1)[0]!;
        if (isAbsolute(executable) && matches(basename(executable))) {
          try {
            if (realpathSync(executable) === realpathSync(`/proc/${pid}/exe`)) return pid;
          } catch { /* An ancestor's original executable path may no longer exist. */ }
        }
      } catch { return null; }
    } else {
      const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=', '-o', 'comm='], {
        encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL',
      });
      const match = ps.status === 0 && /^\s*(\d+)\s+(.+)$/.exec(ps.stdout.trim());
      if (!match) return null;
      parent = Number(match[1]);
      if (matches(basename(match[2]!))) return pid;
    }
    pid = parent;
  }
  return null;
}

function owner({
  env, resolveCodexPid = () => ancestorPid(codexBinary), resolveOmpPid = () => ancestorPid(ompBinary), platform = process.platform,
}: AgentOptions, client?: string): Owner {
  if (client === undefined) {
    const detected: CompanionClientName[] = [];
    if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_PID) detected.push('claude');
    if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) detected.push('codex');
    if (env.OMP_BASH_SESSION || env.PI_TERMINAL_OWNER_PID) detected.push('omp');
    requireValid(detected.length, 'Run Companion from a live Claude Code, Codex, or OMP session.');
    requireValid(detected.length === 1, 'Multiple agent sessions are present. Specify --client claude, --client codex, or --client omp.');
    client = detected[0]!;
  }
  if (!isCompanionClient(client)) {
    const limit = isClientName(client) ? COMPANION_CAPABILITY[client] : null;
    throw new CompanionError('Companion supports Claude Code, Codex, and OMP.' + (limit ? ` ${limit.wake} ${limit.fallback}` : ''));
  }
  if (client === 'codex') {
    const { CODEX_THREAD_ID: thread, CODEX_SESSION_ID: session } = env;
    requireValid(thread === undefined || session === undefined || thread === session, 'Codex thread and session IDs do not match.');
    const sessionId = thread ?? session;
    requireValid(sessionId && SESSION_ID.test(sessionId), 'Run Companion from a live Codex session.');
    requireValid(platform !== 'win32', 'Codex Companion is not available on native Windows. Answer in chat.');
    const agentPid = resolveCodexPid();
    requireValid(validPid(agentPid) && alive(agentPid),
      'Run Companion from a live Codex session outside the sandbox. Approve access when Codex prompts.');
    return { client, sessionId, agentPid };
  }
  const sessionId = client === 'omp' ? env.PI_SESSION_ID : env.CLAUDE_CODE_SESSION_ID;
  const pid = client === 'omp' ? env.PI_TERMINAL_OWNER_PID : env.CLAUDE_PID;
  const agentPid = Number(pid);
  const message = `Run Companion from a live ${CLIENT_LABEL[client]} session.`;
  requireValid(sessionId && SESSION_ID.test(sessionId) && pid && /^[1-9]\d*$/.test(pid) && validPid(agentPid) && alive(agentPid), message);
  if (client === 'omp') {
    requireValid(env.OMP_BASH_SESSION === `${sessionId}@${agentPid}`, message);
    requireValid(platform !== 'win32', 'OMP Companion is not available on native Windows. Answer in chat.');
    requireValid(resolveOmpPid() === agentPid, message);
  }
  return { client, sessionId, agentPid };
}

function verifyOwner(run: Run, agent: Owner): void {
  requireValid(run.client === agent.client && run.sessionId === agent.sessionId && run.agentPid === agent.agentPid,
    'A different session owns this Companion run.');
}

function parseRun(raw: string): Run {
  const r = record(parseJson(raw), ['runId', 'client', 'sessionId', 'agentPid', 'repoPath', 'connection', 'wizardPid',
    'disconnectedBy', 'disconnectReason', 'revision', 'publishedPlanSha256', 'question', 'previewSeq', 'previewOptionId', 'pendingSelection', 'notice']);
  requireValid(typeof r.runId === 'string' && COMPANION_RUN_ID.test(r.runId) && typeof r.client === 'string' && isCompanionClient(r.client)
    && typeof r.sessionId === 'string' && SESSION_ID.test(r.sessionId) && validPid(r.agentPid)
    && typeof r.repoPath === 'string' && isAbsolute(r.repoPath) && positive(r.revision)
    && (r.publishedPlanSha256 === null || (typeof r.publishedPlanSha256 === 'string' && /^[a-f0-9]{64}$/.test(r.publishedPlanSha256)))
    && (r.previewSeq === 0 || positive(r.previewSeq)));
  requireValid(r.connection === 'connected' ? validPid(r.wizardPid) :
    (r.connection === 'pending' || r.connection === 'declined' || r.connection === 'disconnected') && r.wizardPid === null);
  requireValid(r.connection === 'disconnected'
    ? r.disconnectedBy === 'agent' || r.disconnectedBy === 'wizard' || r.disconnectedBy === 'process-exited'
    : r.disconnectedBy === undefined && r.disconnectReason === undefined);
  const question = parseQuestion(r.question);
  for (const id of [r.previewOptionId, r.pendingSelection]) requireValid(id === null || question?.options.some(o => o.id === id));
  if (r.pendingSelection !== null) requireValid(r.connection === 'connected' || r.connection === 'disconnected');
  if (r.disconnectReason !== undefined) r.disconnectReason = prose(r.disconnectReason);
  if (r.notice !== null) r.notice = prose(r.notice);
  return { ...r, question } as Run;
}

function disconnected(run: Run, by: NonNullable<Run['disconnectedBy']>, message?: string): Run {
  return { ...run, connection: 'disconnected', wizardPid: null, disconnectedBy: by, disconnectReason: message, notice: null };
}

function live(run: Run): boolean {
  return (run.connection === 'pending' || run.connection === 'connected') && alive(run.agentPid) && (run.wizardPid === null || alive(run.wizardPid));
}

function outside(repo: string, path: string): boolean {
  const rel = relative(repo, path);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
}

function privateEntry(info: Stats, directory: boolean): void {
  requireValid(directory ? info.isDirectory() : info.isFile() && info.nlink === 1, PRIVATE);
  if (process.platform !== 'win32') requireValid((info.mode & 0o077) === 0 && info.uid === process.getuid!(), PRIVATE);
}

function statePaths(env: NodeJS.ProcessEnv) {
  const home = env.HOME || homedir();
  const base = env.STRADDLE_WIZARD_STATE_DIR || (process.platform === 'win32'
    ? env.LOCALAPPDATA || join(home, 'AppData', 'Local') : env.XDG_STATE_HOME || join(home, '.local', 'state'));
  requireValid(isAbsolute(base), PRIVATE);
  const root = join(base, 'straddle-wizard');
  return { base, root, dir: join(root, 'companion') };
}

function stateDirectory(env: NodeJS.ProcessEnv, repo?: string, create = false): string {
  const { base, root, dir } = statePaths(env);
  if (repo) requireValid(outside(repo, dir), PRIVATE);
  if (create) {
    // Resolve the existing prefix before mkdir so even a redirected parent cannot create project files.
    let parent = dir;
    while (!lstatSync(parent, { throwIfNoEntry: false })) {
      requireValid(parent !== dirname(parent), PRIVATE);
      parent = dirname(parent);
    }
    requireValid(repo && outside(repo, resolve(realpathSync(parent), relative(parent, dir))), PRIVATE);
  }
  for (const path of [base, root, dir]) {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) throw new CompanionError(NOT_FOUND);
    requireValid(info.isDirectory(), PRIVATE);
    if (path === dir || (path === base && env.STRADDLE_WIZARD_STATE_DIR)) privateEntry(info, true);
  }
  const canonical = realpathSync(dir);
  if (repo) requireValid(outside(repo, canonical), PRIVATE);
  return canonical;
}

const repoKey = (repo: string) => createHash('sha256').update(repo).digest('hex').slice(0, 32);
const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;

function readRun(path: string, runId?: string): Run {
  const dirInfo = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!dirInfo) throw new CompanionError(NOT_FOUND);
  privateEntry(dirInfo, true);
  const fileInfo = lstatSync(path, { throwIfNoEntry: false });
  if (!fileInfo) throw new CompanionError(NOT_FOUND);
  privateEntry(fileInfo, false);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    privateEntry(info, false);
    requireValid(info.size <= MAX_BYTES, TOO_LARGE);
    const bytes = Buffer.allocUnsafe(info.size);
    requireValid(readSync(fd, bytes, 0, info.size, 0) === info.size);
    const run = parseRun(bytes.toString('utf8'));
    requireValid(!runId || run.runId === runId, NOT_FOUND);
    requireValid(basename(path) === `${repoKey(run.repoPath)}.json` && outside(run.repoPath, path)
      && realpathSync(run.repoPath) === run.repoPath, PRIVATE);
    return (run.connection === 'connected' || run.connection === 'pending') && !live(run) ? disconnected(run, 'process-exited') : run;
  } finally { closeSync(fd); }
}

function saveRun(path: string, run: Run): Run {
  const text = JSON.stringify(run);
  requireValid(Buffer.byteLength(text) <= MAX_BYTES, TOO_LARGE);
  // Redaction is not idempotent, so prove the next read accepts these bytes before they replace the mailbox.
  parseRun(text);
  const temp = `${path}.${randomBytes(8).toString('hex')}`;
  const fd = openSync(temp, exclusive, 0o600);
  try {
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  return run;
}

function locked<T>(path: string, action: () => T, mode: 'publish' | 'read' = 'publish'): T {
  privateEntry(lstatSync(dirname(path)), true);
  const lock = path.slice(0, -'.json'.length);
  const db = `${lock}.sqlite`;
  if (mode === 'publish') {
    try { closeSync(openSync(db, exclusive, 0o600)); } catch (error) { if (field(error, 'code') !== 'EEXIST') throw error; }
  }
  privateEntry(lstatSync(db), false);
  return withFileLock(lock, action, mode);
}

function locate(runId: string, env: NodeJS.ProcessEnv): string {
  requireValid(COMPANION_RUN_ID.test(runId), NOT_FOUND);
  const dir = stateDirectory(env);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (field(error, 'code') === 'ENOENT') throw new CompanionError(NOT_FOUND);
    throw error;
  }
  for (const name of entries) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const path = join(dir, name);
    try { if (readRun(path).runId === runId) return path; } catch { /* Unrelated projects may have inaccessible state. */ }
  }
  throw new CompanionError(NOT_FOUND);
}

function disclosure(run: Run): CompanionDisclosureRequest {
  return {
    runId: run.runId, client: run.client, clientLabel: CLIENT_LABEL[run.client], sessionShort: run.sessionId.slice(0, 8),
    repoPath: display(run.repoPath), repoName: display(basename(run.repoPath))
  };
}

export function findPendingCompanionForHome(repo: string, env: NodeJS.ProcessEnv): CompanionDisclosureRequest | null {
  try {
    // Home must not touch the project, so its path is resolved only once Wizard's own state holds a mailbox directory.
    const { dir } = statePaths(env);
    if (!outside(resolve(repo), dir)) return null;
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return null;
    privateEntry(info, true);
    const project = realpathSync(repo);
    const run = readRun(join(stateDirectory(env, project), `${repoKey(project)}.json`));
    return run.connection === 'pending' && run.repoPath === project ? disclosure(run) : null;
  } catch { return null; }
}

export function resolveCompanionRunForPane(opts: { runId?: string; repo?: string; env: NodeJS.ProcessEnv }):
  | { kind: 'attach'; runId: string; needsDisclosure: boolean; disclosure: CompanionDisclosureRequest }
  | { kind: 'none'; reason: string } {
  try {
    if (opts.runId !== undefined) {
      const run = readRun(locate(opts.runId, opts.env), opts.runId);
      requireValid(run.connection === 'pending', NOT_PENDING);
      return { kind: 'attach', runId: run.runId, needsDisclosure: false, disclosure: disclosure(run) };
    }
    const pending = opts.repo && findPendingCompanionForHome(opts.repo, opts.env);
    requireValid(pending, NOT_FOUND);
    return { kind: 'attach', runId: pending.runId, needsDisclosure: true, disclosure: pending };
  } catch (error) { return { kind: 'none', reason: reason(error) }; }
}

const CODEX_WAKE_FAILED = `Could not wake Codex automatically. ${COMPANION_CAPABILITY.codex.fallback}`;

function wakeCodex(run: Run, env: NodeJS.ProcessEnv): boolean {
  if (run.client !== 'codex') return true;
  const { runId, sessionId, revision, repoPath: cwd } = run;
  const notice = run.connection === 'connected'
    ? `With the Wizard command that opened Companion, run companion check ${runId} ${revision} --json before editing ${INTEGRATION_PLAN}. `
    + 'Use only a valid selection. Selecting an option does not approve the plan or any Sandbox write.'
    : `Companion ${run.connection === 'declined' ? 'was declined' : 'disconnected'} for ${runId}. `
    + `Keep confirmed decisions in ${INTEGRATION_PLAN} and continue the current open question in chat without reopening Companion.`;
  const safe = safeSubprocessEnv(env, { cwd });
  const binary = resolveExecutable('codex', safe, { cwd });
  if (!binary) return false;
  return spawnSync(binary, ['queue', '--thread', sessionId, '--message', notice], {
    cwd, env: safe, stdio: 'ignore', windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
  }).status === 0;
}

export function declineCompanionRun(runId: string, env: NodeJS.ProcessEnv, stderr: NodeJS.WritableStream = process.stderr): boolean {
  try {
    const path = locate(runId, env);
    const declined = locked(path, () => {
      const run = readRun(path, runId);
      if (run.connection !== 'pending') return null;
      return saveRun(path, { ...run, connection: 'declined' });
    });
    if (!declined) return false;
    if (!wakeCodex(declined, env)) stderr.write(`${CODEX_WAKE_FAILED}\n`);
    return true;
  } catch { return false; }
}

const labels: Record<CompanionPlanViewState, string> = {
  missing: 'Not written yet', draft: 'Draft', blocked: 'Blocked', approved: 'Approved',
  'modified-after-approval': 'Modified after approval', 'missing-hash': 'Missing approval hash', skipped: 'Not checked',
};

function decisions(file: RepoFile): CompanionDecisionRow[] {
  if (file.kind !== 'read') return [];
  return tableRows(section(file.text, 'Decisions')).map(row => {
    const choice = display(row.Answer ?? row.Choice ?? '');
    const source = display(row.Source ?? '');
    const open = [choice, source].some(value => /^`?open`?(?:\s*\(.*\))?$/i.test(value));
    return {
      number: display(row['#'] ?? ''), topic: display(row.Decision ?? row.Topic ?? ''), choice, source,
      status: row.Status ? display(row.Status).toLowerCase() : open ? 'open' : 'settled'
    };
  });
}

function planSnapshot(repo: string, file: RepoFile): CompanionPlanSnapshot {
  const approval = file.kind === 'read' ? planApprovalFromText(INTEGRATION_PLAN, file.text) : null;
  const state = approval?.state === 'unapproved' ? (/^blocked\b/i.test(approval.planState ?? '') ? 'blocked' : 'draft')
    : approval?.state ?? (file.kind === 'skipped' ? 'skipped' : 'missing');
  const detail = file.kind === 'skipped' ? file.reason : approval?.detail ?? labels[state];
  const visualPath = join(repo, PLAN_VISUAL);
  return {
    state, label: labels[state], approvalHash: approval?.hash ?? null, detail: display(detail),
    planPath: display(join(repo, INTEGRATION_PLAN)), visualPath: display(visualPath),
    visualExists: lstatSync(visualPath, { throwIfNoEntry: false })?.isFile() ?? false
  };
}

function selection(run: Run): CompanionPendingSelectionView | null {
  const option = run.question?.options.find(o => o.id === run.pendingSelection);
  return option && run.question ? { revision: run.revision, questionId: run.question.id, optionId: option.id, optionLabel: option.label } : null;
}

function snapshot(run: Run, exclude: readonly string[]): CompanionViewSnapshot {
  const file = readRepoFile(run.repoPath, INTEGRATION_PLAN, exclude);
  return {
    ...disclosure(run), connection: run.connection, disconnectedBy: run.disconnectedBy, disconnectReason: run.disconnectReason,
    revision: run.revision, question: run.question, previewOptionId: run.previewOptionId, previewSeq: run.previewSeq,
    pendingSelection: selection(run), notice: run.notice, plan: planSnapshot(run.repoPath, file), decisions: decisions(file)
  };
}

function fingerprint(file: RepoFile): string | null {
  return file.kind === 'read' ? file.sha256 : null;
}

const decisionNumber = (value: string) => value.replace(/^q(?=\d)/i, '').replace(/\.$/, '').toLowerCase();

function isQuestionSettled(question: CompanionQuestion | null, file: RepoFile): boolean {
  if (!question) return false;
  const target = decisionNumber(question.number ?? question.id);
  return target.length > 0 && decisions(file).some(row => row.number.length > 0 && decisionNumber(row.number) === target && row.status !== 'open');
}

function selectionProblem(run: Run, revision: number, exclude: readonly string[]): string | null {
  if (run.connection !== 'connected') return 'Companion is not connected.';
  if (!run.question || run.revision !== revision) return STALE;
  const file = readRepoFile(run.repoPath, INTEGRATION_PLAN, exclude);
  if (file.kind === 'skipped' || fingerprint(file) !== run.publishedPlanSha256) return 'The plan changed. Ask for an updated question.';
  if (isQuestionSettled(run.question, file)) return 'This decision is no longer open.';
  return null;
}

function observe(files: string[], changed: () => void, reconcile: () => void): () => void {
  const watchers: FSWatcher[] = [];
  let fallback = false;
  for (const dir of new Set(files.map(file => dirname(file)))) {
    const names = files.filter(file => dirname(file) === dir).map(file => basename(file));
    try {
      const watcher = watch(dir, (_, name) => { if (!name || names.includes(name)) changed(); });
      watcher.on('error', () => { watcher.close(); fallback = true; });
      watchers.push(watcher);
    } catch { fallback = true; }
  }
  const interval = setInterval(() => fallback ? changed() : reconcile(), 500);
  return () => { clearInterval(interval); for (const watcher of watchers) watcher.close(); };
}

interface PaneOptions {
  env: NodeJS.ProcessEnv;
  exclude?: readonly string[];
  wizardPid?: number;
  stderr?: NodeJS.WritableStream;
}

function createCompanionHost(path: string, initial: Run, { env, exclude = [], stderr = process.stderr }: PaneOptions): CompanionWorkbenchHost {
  let view = snapshot(initial, exclude);
  const listeners = new Set<(snapshot: CompanionViewSnapshot) => void>();
  let stop: (() => void) | undefined;
  function publish(next: CompanionViewSnapshot) {
    if (next.connection !== 'connected') stop?.();
    if (!isDeepStrictEqual(view, next)) {
      view = next;
      for (const listener of listeners) listener(view);
    }
    return view;
  }
  function refresh() {
    let next: CompanionViewSnapshot;
    try { next = snapshot(readRun(path, initial.runId), exclude); } catch (error) {
      next = { ...view, connection: 'disconnected', disconnectedBy: 'process-exited', disconnectReason: reason(error), notice: null };
    }
    return publish(next);
  }
  return {
    initialSnapshot: () => view,
    refresh,
    subscribe(listener) {
      listeners.add(listener);
      if (!stop && view.connection === 'connected') {
        stop = observe([path, join(initial.repoPath, INTEGRATION_PLAN), join(initial.repoPath, PLAN_VISUAL)], refresh,
          () => { if (!live(initial)) refresh(); });
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { stop?.(); stop = undefined; }
      };
    },
    select(renderedRevision, optionId) {
      let result: Run | string;
      try {
        result = locked(path, () => {
          const run = readRun(path, initial.runId);
          if (run.wizardPid !== initial.wizardPid) return 'This pane is no longer connected.';
          if (run.pendingSelection) return 'An answer is already waiting for the agent.';
          if (!run.question?.options.some(o => o.id === optionId)) return STALE;
          const conflict = selectionProblem(run, renderedRevision, exclude);
          if (conflict) return conflict;
          return saveRun(path, { ...run, pendingSelection: optionId, notice: null });
        });
      } catch (error) { result = reason(error); }
      if (typeof result === 'string') return { accepted: false, reason: result, snapshot: refresh() };
      if (!wakeCodex(result, env)) {
        try {
          locked(path, () => {
            const run = readRun(path, initial.runId);
            if (run.revision === renderedRevision && run.pendingSelection === optionId) saveRun(path, { ...run, notice: CODEX_WAKE_FAILED });
          });
        } catch {
          const current = refresh();
          if (current.revision === renderedRevision && current.pendingSelection?.optionId === optionId) {
            publish({ ...current, notice: CODEX_WAKE_FAILED });
          }
          return { accepted: true, revision: renderedRevision, optionId };
        }
      }
      refresh();
      return { accepted: true, revision: renderedRevision, optionId };
    },
    disconnect(message) {
      stop?.();
      if (view.connection !== 'connected') return;
      try {
        const ended = locked(path, () => {
          const run = readRun(path, initial.runId);
          if (run.connection === 'connected' && run.wizardPid === initial.wizardPid) {
            return saveRun(path, disconnected(run, 'wizard', message ? prose(message) : undefined));
          }
        });
        if (ended && !wakeCodex(ended, env)) {
          // Raw terminal text would corrupt a full-screen view, so a live view shows the notice in its own frame.
          if (listeners.size) {
            locked(path, () => {
              const run = readRun(path, initial.runId);
              if (run.revision === ended.revision && run.disconnectedBy === 'wizard') saveRun(path, { ...run, notice: CODEX_WAKE_FAILED });
            });
          } else stderr.write(`${CODEX_WAKE_FAILED}\n`);
        }
      } catch (error) {
        if (refresh().connection === 'connected') throw error;
        return;
      }
      refresh();
    },
  };
}

export function attachCompanionRun(runId: string, opts: PaneOptions):
  | { ok: true; host: CompanionWorkbenchHost; close: () => void }
  | { ok: false; reason: string } {
  try {
    const path = locate(runId, opts.env);
    const host = locked(path, () => {
      const run = readRun(path, runId);
      requireValid(run.connection === 'pending', NOT_PENDING);
      const wizardPid = opts.wizardPid ?? process.pid;
      requireValid(validPid(wizardPid) && alive(wizardPid), 'Wizard is not running.');
      const attached: Run = { ...run, wizardPid, connection: 'connected' };
      const host = createCompanionHost(path, attached, opts);
      saveRun(path, attached);
      return host;
    });
    return { ok: true, host, close: () => host.disconnect() };
  } catch (error) { return { ok: false, reason: reason(error) }; }
}

async function input(stream: NodeJS.ReadableStream, optional: boolean): Promise<unknown> {
  if (optional && field(stream, 'isTTY')) return { question: null };
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk);
    requireValid(bytes <= MAX_BYTES, TOO_LARGE);
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (!bytes && optional) return { question: null };
  return parseJson(Buffer.concat(chunks, bytes).toString('utf8'));
}

function publishQuestion(file: RepoFile, payload: unknown) {
  const question = parseQuestion(record(payload, ['question']).question);
  const publishedPlanSha256 = fingerprint(file);
  return { question, publishedPlanSha256, previewOptionId: null, pendingSelection: null };
}

function sync(run: Run, revision: number, payload: unknown): Run {
  requireValid(run.revision === revision, STALE);
  requireValid(run.connection === 'connected' || run.connection === 'pending', 'Companion is no longer active.');
  switch (field(payload, 'kind')) {
    case 'preview': {
      const optionId = slug(record(payload, ['kind', 'optionId']).optionId);
      requireValid(run.question?.options.some(o => o.id === optionId), 'That option is not in the current question.');
      return { ...run, previewOptionId: optionId, previewSeq: run.previewSeq + 1 };
    }
    case 'detach': {
      const message = record(payload, ['kind', 'reason']).reason;
      return disconnected(run, 'agent', message === undefined ? undefined : prose(message));
    }
    default: {
      const file = readRepoFile(run.repoPath, INTEGRATION_PLAN, []);
      const cleared = !!run.pendingSelection && !isQuestionSettled(run.question, file);
      return {
        ...run, ...publishQuestion(file, payload), revision: revision + 1,
        notice: cleared ? 'The conversation changed. The previous selection was cleared.' : null
      };
    }
  }
}

function receive(path: string, runId: string, agent: Owner, emit: (data: unknown) => void, once: boolean, timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let last = 0;
    let finished = false;
    const stop = observe([path], reconcile, reconcile);
    const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
    function finish(error?: unknown) {
      finished = true;
      stop();
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    }
    function reconcile() {
      if (finished) return;
      try {
        const run = readRun(path, runId);
        verifyOwner(run, agent);
        if (run.connection === 'declined' || run.connection === 'disconnected') {
          emit({ event: run.connection, runId, revision: run.revision, disconnectedBy: run.disconnectedBy, reason: run.disconnectReason });
          finish();
        } else if (run.pendingSelection && run.revision !== last) {
          emit({ event: 'selection', runId, ...selection(run) });
          last = run.revision;
          if (once) finish();
        }
      } catch (error) { finish(error); }
    }
    reconcile();
  });
}

interface AgentOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  cliEntrypoint?: string;
  resolveCodexPid?: () => number | null;
  resolveOmpPid?: () => number | null;
  platform?: NodeJS.Platform;
}

function argumentsFor(args: readonly string[]) {
  const [verb, ...rest] = args;
  requireValid(verb === 'open' || verb === 'sync' || verb === 'receive' || verb === 'check', 'Expected open, sync, receive or check.');
  const string = { type: 'string' } as const;
  const boolean = { type: 'boolean' } as const;
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true, options: {
      dir: string, client: string, json: boolean, 'no-launch': boolean, bundle: string, once: boolean, 'timeout-ms': string,
    }
  });
  const [runId = '', revision = ''] = positionals;
  const timeout = values['timeout-ms'];
  requireValid(positionals.length === (verb === 'open' ? 0 : verb === 'receive' ? 1 : 2)
    && (verb === 'open' || (values.bundle === undefined && !values['no-launch']))
    && (verb === 'receive' || (timeout === undefined && !values.once))
    && (verb === 'open' || COMPANION_RUN_ID.test(runId))
    && (positionals.length < 2 || (/^[1-9]\d*$/.test(revision) && positive(Number(revision))))
    && (timeout === undefined || (/^[1-9]\d*$/.test(timeout) && Number(timeout) <= 0x7fffffff)), 'Invalid Companion arguments.');
  return { verb, runId, revision: Number(revision), values, timeoutMs: timeout === undefined ? undefined : Number(timeout) };
}

export async function runCompanionAgentCommand(args: readonly string[], opts: AgentOptions): Promise<number> {
  const { env, cwd, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = opts;
  const emit = (data: unknown) => stdout.write(`${JSON.stringify(data)}\n`);
  let command;
  try { command = argumentsFor(args); } catch {
    stderr.write('Invalid Companion arguments. Use open, sync <runId> <revision>, receive <runId> or check <runId> <revision>.\n');
    return 2;
  }
  const { verb, runId, revision, values, timeoutMs } = command;
  try {
    const agent = owner(opts, values.client);
    const repo = realpathSync(resolve(cwd, values.dir ?? '.'));
    requireValid(lstatSync(repo).isDirectory(), 'Select a project directory.');
    if (verb === 'open') {
      const bundle = values.bundle ?? env.STRADDLE_WIZARD_BUNDLE;
      if (bundle !== undefined) {
        const checked = loadLocalBundle(resolve(cwd, bundle));
        requireValid(checked.ok, 'Select a valid Straddle skills bundle.');
        if (!bundleSupportsCompanion(checked.bundle)) {
          emit({ status: 'unsupported', bundleSupportsCompanion: false, reason: 'Update the skills bundle to use Companion.' });
          return 0;
        }
      }
      const payload = await input(stdin, true);
      const path = join(stateDirectory(env, repo, true), `${repoKey(repo)}.json`);
      const { run, created } = locked(path, () => {
        if (lstatSync(path, { throwIfNoEntry: false })) {
          const current = readRun(path);
          if (current.connection === 'pending' || current.connection === 'connected') {
            verifyOwner(current, agent);
            return { run: current, created: false };
          }
        }
        const run = saveRun(path, {
          ...agent, runId: randomBytes(16).toString('hex'), repoPath: repo, connection: 'pending',
          wizardPid: null, revision: 1, previewSeq: 0, notice: null, ...publishQuestion(readRepoFile(repo, INTEGRATION_PLAN, []), payload)
        });
        return { run, created: true };
      });
      let current = run;
      if (created && !values['no-launch'] && launchTerminalPane({
        env, platform: process.platform, repo, nodeExec: process.execPath,
        cliEntry: opts.cliEntrypoint ?? process.argv[1] ?? '', runId: run.runId
      })) {
        for (let i = 0; i < 60 && current.connection === 'pending'; i++) {
          await delay(50);
          current = readRun(path, run.runId);
        }
      }
      const connected = current.connection === 'connected';
      emit({
        status: connected ? 'connected' : 'fallback', runId: current.runId, revision: current.revision,
        fallbackCommand: connected ? undefined : wizardCommandPrefix({ env }), bundleSupportsCompanion: bundle ? true : undefined
      });
      return 0;
    }
    const path = join(stateDirectory(env, repo), `${repoKey(repo)}.json`);
    if (verb === 'receive') {
      await receive(path, runId, agent, emit, !!values.once, timeoutMs);
      return 0;
    }
    const payload = verb === 'sync' ? await input(stdin, false) : null;
    return locked(path, () => {
      const run = readRun(path, runId);
      verifyOwner(run, agent);
      if (verb === 'check') {
        const problem = selectionProblem(run, revision, []);
        const selected = !problem && selection(run);
        if (!selected) {
          emit({ valid: false, revision: run.revision, reason: problem ?? 'There is no pending selection.' });
          return 1;
        }
        emit({ valid: true, ...selected });
        return 0;
      }
      const next = saveRun(path, sync(run, revision, payload));
      emit({ ok: true, runId, revision: next.revision, previewSeq: next.previewSeq, connection: next.connection });
      return 0;
    }, verb === 'check' ? 'read' : 'publish');
  } catch (error) {
    stderr.write(`${reason(error)}\n`);
    return 1;
  }
}
