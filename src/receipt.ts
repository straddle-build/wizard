import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pidAlive, publishReceipt, type Handover } from './receipt-store.ts';
import { readStateFile } from './state-files.ts';
import type { Bundle } from './bundle.ts';
import { readObservedEvents } from './events.ts';
import { CLIENT_NAMES, type ClientName } from './clients.ts';
import { MAX_PROVIDER_FILES, MAX_PROVIDER_MANIFESTS, MAX_PROVIDER_PACKAGES, PROVIDER_NAMES, isProviderName, isProviderPackage, isProviderPath, type BankLink, type ProviderDetection } from './discovery.ts';
import { field } from './json.ts';
import { redact } from './log.ts';
import { PROGRAMS, isRunnableSkill, type ProgramName, type SkillName } from './programs.ts';

export const RECEIPT_SCHEMA = 'straddle-wizard/receipt@2';
export const WIZARD_DIR = '.straddle-wizard';

export type RunState = 'ready' | 'running' | 'blocked' | 'aborted' | 'completed';
// Auto: the Wizard starts the developer's agent here. Manual: it says what to paste into their own agent.
export type Mode = 'auto' | 'manual';

export interface Answer<T extends string = string> { value: T; source: 'detected' | 'developer' }

export const CHOICE_VALUES = {
  products: ['charges', 'payouts', 'charges and payouts', 'not decided'],
  integrationType: ['direct', 'SaaS', 'marketplace', 'not decided'],
  sdk: ['TypeScript', 'Python', 'Ruby', 'C#', 'Go', 'not decided'],
  notificationPath: ['webhook endpoint', 'FIFO endpoint', 'polling endpoint', 'not decided'],
} as const;

export type Choices = { [K in keyof typeof CHOICE_VALUES]: (typeof CHOICE_VALUES)[K][number] };

// One agent session the Wizard opened. Progress lives in the contract files and events.jsonl, not here.
export interface SessionRun {
  client: ClientName;
  // The client's own session id, so `wizard resume` can reopen it. Null when the client exposed none.
  sessionId: string | null;
  // The program steps this session was asked to run, in order.
  skills: SkillName[];
  // `review`: the fresh, read-only payment review session (no program steps). Absent for a program session.
  role?: 'review';
  startedAt: string;
  endedAt: string | null;
  exit: { code: number | null; signal: string | null } | null;
  changedFiles: string[];
  // What the before-and-after comparison could not cover (file limit, unreadable paths). Empty means it covered
  // every file discovery may open.
  evidenceLimits: string[];
  // The skill's "Verify before merging" list as the agent last printed it in this session.
  checklist: string[];
}

// Deliberately no approval field: approvals live in the native client session that asked for them, and a plan
// approval lives in the plan file.
export interface Receipt {
  schema: typeof RECEIPT_SCHEMA;
  runId: string;
  writerRevision?: string | null;
  createdAt: string;
  updatedAt: string;
  wizardPid: number;
  program: ProgramName;
  client: ClientName | null;
  mode: Mode | null;
  pluginLoad: 'installed' | 'session' | 'manual' | null;
  repo: string;
  exclude: string[];
  // The run's providers (Migrate) and bank connection, decided when the run starts so Migrate's own edits can't change
  // the program. Optional: receipts saved before them load, and resume records them.
  context: { language: Answer; framework: Answer; choices: Choices | null; providers?: string[]; providerDetails?: ProviderDetection[]; bankLink?: BankLink | null };
  bundle: Pick<Bundle, 'kind' | 'pluginVersion' | 'contentSha256' | 'path'> | null;
  state: RunState;
  stateReason: string;
  sessions: SessionRun[];
  priorSessions?: (Omit<SessionRun, 'client'> & { client: ClientName | 'pi' | 'omp' | 'opencode' | 'antigravity' | null })[];
}

export function recordedSessions(receipt: Receipt) {
  return receipt.priorSessions?.concat(receipt.sessions) ?? receipt.sessions;
}

export function newReceipt(opts: { repo: string; program: ProgramName; pid: number }): Receipt {
  const now = new Date().toISOString();
  return {
    schema: RECEIPT_SCHEMA,
    runId: randomUUID(),
    createdAt: now,
    updatedAt: now,
    wizardPid: opts.pid,
    program: opts.program,
    client: null,
    mode: null,
    pluginLoad: null,
    repo: opts.repo,
    exclude: [],
    context: { language: { value: 'unknown', source: 'detected' }, framework: { value: 'unknown', source: 'detected' }, choices: null },
    bundle: null,
    state: 'ready',
    stateReason: 'context confirmed',
    sessions: [],
  };
}

export function receiptPath(repo: string): string {
  return join(repo, WIZARD_DIR, 'receipt.json');
}

const MAX_STATE_REASON = 200;
const MAX_ABORT_DETAIL = 100;
const ABORT_PREFIX = /^(your agent reported STRADDLE_ABORT for [^:\r\n]+:\s*)([\s\S]*)$/;

function compactSingleLine(value: string, max: number): string {
  const lines = value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  const first = lines[0] ?? '';
  const clipped = lines.length > 1;
  if (first.length > max) return `${first.slice(0, max - 1).trimEnd()}…`;
  if (clipped) return first.length >= max ? `${first.slice(0, max - 1).trimEnd()}…` : `${first}…`;
  return first;
}

function persistStateReason(raw: string): string {
  const redacted = redact(raw);
  const abort = ABORT_PREFIX.exec(redacted);
  if (abort) {
    const detail = compactSingleLine(abort[2]!, MAX_ABORT_DETAIL) || 'no reason given';
    return compactSingleLine(`${abort[1]!}${detail}`, MAX_STATE_REASON);
  }
  return compactSingleLine(redacted, MAX_STATE_REASON);
}

export function saveReceipt(receipt: Receipt, handover?: Handover): void {
  const next = { ...receipt, stateReason: persistStateReason(receipt.stateReason), updatedAt: new Date().toISOString(), writerRevision: `${receipt.wizardPid}:${randomUUID()}` };
  publishReceipt(receiptPath(receipt.repo), receipt, next, handover);
}

export type LoadedReceipt = { kind: 'none' } | { kind: 'invalid'; reason: string } | { kind: 'found'; receipt: Receipt };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Claude Code, Codex and Cursor session ids. The id becomes a command argument and part of a file name lookup.
export const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;
const RUN_STATES: Record<string, true> = { ready: true, running: true, blocked: true, aborted: true, completed: true };
const PLUGIN_LOADS: Record<string, true> = { installed: true, session: true, manual: true };
const UNSUPPORTED_CLIENTS = new Set<unknown>([null, 'pi', 'omp', 'opencode', 'antigravity']);
function isBoundedUniqueList(value: unknown, max: number, valid: (item: unknown) => item is string): boolean {
  if (!Array.isArray(value) || value.length > max) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!valid(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function validProviderDetails(value: unknown, providers: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(providers) || !Array.isArray(value) || value.length > PROVIDER_NAMES.length) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const name = field(entry, 'name');
    if (!isProviderName(name) || seen.has(name) || !providers.includes(name)) return false;
    seen.add(name);
    if (!isBoundedUniqueList(field(entry, 'manifests'), MAX_PROVIDER_MANIFESTS, isProviderPath)) return false;
    if (!isBoundedUniqueList(field(entry, 'packages'), MAX_PROVIDER_PACKAGES, isProviderPackage)) return false;
    if (!isBoundedUniqueList(field(entry, 'files'), MAX_PROVIDER_FILES, isProviderPath)) return false;
  }
  return true;
}

// The receipt sits in the repository, so it is untrusted input: every value that names a path, a program, a skill, a
// client or a session is checked before the Wizard uses it. The first problem found, or null.
function receiptProblem(r: unknown): string | null {
  if (field(r, 'schema') !== RECEIPT_SCHEMA) return `unknown schema ${JSON.stringify(field(r, 'schema'))}`;
  const runId = field(r, 'runId');
  if (typeof runId !== 'string' || !UUID.test(runId)) return 'runId is not a Wizard run id';
  const revision = field(r, 'writerRevision');
  if (revision !== undefined && (typeof revision !== 'string' || !/^\d+:/.test(revision) || !UUID.test(revision.slice(revision.indexOf(':') + 1)))) return 'invalid writer revision';
  const program = field(r, 'program');
  if (typeof program !== 'string' || !(Object.hasOwn(PROGRAMS, program) || (program.startsWith('skill:') && isRunnableSkill(program.slice(6))))) return 'unknown program';
  const client = field(r, 'client');
  if (client !== null && !(CLIENT_NAMES as readonly unknown[]).includes(client)) return 'unknown client';
  const pluginLoad = field(r, 'pluginLoad');
  if (pluginLoad !== null && !(typeof pluginLoad === 'string' && Object.hasOwn(PLUGIN_LOADS, pluginLoad))) return 'unknown plugin load';
  const mode = field(r, 'mode');
  // A run saved before the Wizard asked has no mode; resume asks for it.
  if (mode !== undefined && mode !== null && mode !== 'auto' && mode !== 'manual') return 'unknown mode';
  const state = field(r, 'state');
  if (typeof state !== 'string' || !Object.hasOwn(RUN_STATES, state) || typeof field(r, 'stateReason') !== 'string') return 'missing state';
  const pid = field(r, 'wizardPid');
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || typeof field(r, 'updatedAt') !== 'string') return 'missing run details';
  const exclude = field(r, 'exclude');
  if (!Array.isArray(exclude) || !exclude.every((s) => typeof s === 'string')) return 'exclusions are not a list of paths';
  const context = field(r, 'context');
  for (const key of ['language', 'framework']) {
    const answer = field(context, key);
    if (typeof field(answer, 'value') !== 'string' || !['detected', 'developer'].includes(field(answer, 'source') as string)) return `invalid ${key}`;
  }
  const choices = field(context, 'choices');
  if (choices !== null && !Object.entries(CHOICE_VALUES).every(([key, values]) => (values as readonly unknown[]).includes(field(choices, key)))) return 'invalid choices';
  const providers = field(context, 'providers');
  if (providers !== undefined && !(Array.isArray(providers) && providers.every((p) => isProviderName(p)) && new Set(providers).size === providers.length)) return 'invalid providers';
  if (!validProviderDetails(field(context, 'providerDetails'), providers)) return 'invalid provider details';
  const bankLink = field(context, 'bankLink');
  if (bankLink !== undefined && bankLink !== null && !(field(bankLink, 'source') === 'plaid' && typeof field(bankLink, 'processorTokens') === 'boolean')) return 'invalid bank link';
  const bundlePath = field(field(r, 'bundle'), 'path');
  if (field(r, 'bundle') !== null && typeof bundlePath !== 'string') return 'invalid bundle';
  const sessions = field(r, 'sessions');
  if (!Array.isArray(sessions)) return 'missing sessions';
  const selected = field(r, 'selectedClient');
  if (selected !== undefined && (selected === null || !UNSUPPORTED_CLIENTS.has(selected))) return 'unknown selected client';
  const history = field(r, 'priorSessions');
  if (history !== undefined && !Array.isArray(history)) return 'invalid session history';
  for (const session of history ? history.concat(sessions) : sessions) {
    const client = field(session, 'client');
    if (!UNSUPPORTED_CLIENTS.has(client) && !(CLIENT_NAMES as readonly unknown[]).includes(client)) return 'unknown session client';
    const id = field(session, 'sessionId');
    if (id !== null && !(typeof id === 'string' && /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/.test(id))) return 'invalid session id';
    const skills = field(session, 'skills');
    if (!Array.isArray(skills) || !skills.every((s) => typeof s === 'string' && isRunnableSkill(s))) return 'unknown session skill';
    const role = field(session, 'role');
    if (role !== undefined && role !== 'review') return 'unknown session role';
    for (const key of ['changedFiles', 'evidenceLimits', 'checklist']) {
      const list = field(session, key);
      if (!Array.isArray(list) || !list.every((s) => typeof s === 'string')) return `invalid session ${key}`;
    }
  }
  return null;
}

export function loadReceipt(repo: string): LoadedReceipt {
  const path = receiptPath(repo);
  let parsed;
  try {
    const raw = readStateFile(path);
    if (raw === undefined) return { kind: 'none' };
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof Error && !(error instanceof SyntaxError)) return { kind: 'invalid', reason: error.message };
    return { kind: 'invalid', reason: 'not valid JSON' };
  }
  if (parsed && Array.isArray(parsed.sessions)) {
    if (parsed.client !== null && UNSUPPORTED_CLIENTS.has(parsed.client)
      && (parsed.selectedClient === undefined || (parsed.selectedClient !== null && UNSUPPORTED_CLIENTS.has(parsed.selectedClient)))) {
      parsed.selectedClient = parsed.client;
      parsed.client = null;
    }
    const archiveThrough = parsed.sessions.findLastIndex((s: unknown) => UNSUPPORTED_CLIENTS.has(field(s, 'client')));
    if (archiveThrough >= 0 && (parsed.priorSessions === undefined || Array.isArray(parsed.priorSessions))) {
      parsed.priorSessions = (parsed.priorSessions ?? []).concat(parsed.sessions.splice(0, archiveThrough + 1));
    }
  }
  const problem = receiptProblem(parsed);
  if (problem) return { kind: 'invalid', reason: problem };
  const receipt = parsed as Receipt;
  receipt.repo = repo;
  receipt.writerRevision ??= null;
  receipt.mode ??= null;
  if (receipt.state === 'running' && !pidAlive(receipt.wizardPid, receipt.updatedAt)) {
    receipt.state = 'aborted';
    receipt.stateReason = 'the Wizard stopped while your agent was running; the work already done stays';
    const last = receipt.sessions.at(-1);
    if (last && last.endedAt === null) {
      if (last.sessionId === null && last.role !== 'review' && last.client !== 'cursor') {
        const started = readObservedEvents(join(repo, WIZARD_DIR, 'events.jsonl')).events.findLast((e) =>
          e.kind === 'session-start' && e.at >= last.startedAt && typeof e.session === 'string' && SESSION_ID.test(e.session));
        if (started?.kind === 'session-start' && started.session) last.sessionId = started.session;
      }
      last.endedAt = receipt.updatedAt;
    }
  }
  return { kind: 'found', receipt };
}
