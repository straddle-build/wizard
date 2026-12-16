import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { openRegular } from './discovery.ts';
import { field, parseJson, text } from './json.ts';
import { readStateFile, StateFileError, withStateLock } from './state-files.ts';

// Recorded from native client events: the Claude Code hook, or the Codex session log the Wizard follows.
// Step entry is not completion or approval. A `marker` event records what the agent printed, which is reported,
// not observed. `key` marks events swept from a transcript, so a later sweep never records them twice.
// `go-live-skipped` is the Wizard's record of your choice to finish without Go Live, for the plan hash Test was
// complete at.
export type ObservedEvent =
  | { at: string; kind: 'session-start'; session?: string; transcript?: string }
  | { at: string; kind: 'session-end'; reason?: string }
  | { at: string; kind: 'turn-end' }
  | { at: string; kind: 'step-entered'; skill: string; step: string; key?: string }
  | { at: string; kind: 'edit'; path: string }
  | { at: string; kind: 'edit-denied'; path: string }
  | { at: string; kind: 'marker'; marker: ReportedMarker; key: string }
  | { at: string; kind: 'go-live-skipped'; planHash: string };

// Printed by the model in its visible output. Best-effort: they can be missing, repeated or wrong.
export interface ReportedMarker {
  kind: 'progress' | 'abort' | 'handoff';
  skill: string;
  step?: string;
  status?: string;
  reason?: string;
  report?: string;
}

const MARKER = /^STRADDLE_(PROGRESS|ABORT|HANDOFF) (\{.*\})\s*$/;
// A skill step file named in a tool call, such as `cat <bundle>/skills/straddle-integrate/steps/06-review.md`.
export const STEP_FILES = /[\\/]+skills[\\/]+([a-z0-9][a-z0-9-]*)[\\/]+steps[\\/]+(\d{2}-[a-z0-9-]+)\.md\b/g;

// Create one scanner per assistant message: a fence never continues into a later reply.
export function outsideFence(): (line: string) => boolean {
  let fence = '';
  return (line) => {
    const match = /^(`{3,}|~{3,})(.*)$/.exec(line.trimStart());
    if (!match) return !fence;
    const mark = match[1]!;
    const info = match[2]!;
    if (fence) {
      if (mark[0] === fence[0] && mark.length >= fence.length && /^[ \t]*$/.test(info)) fence = '';
    } else {
      // Backticks in the info string distinguish inline code like ```x``` from an opening fence.
      if (mark[0] === '`' && info.includes('`')) return true;
      fence = mark;
    }
    return false;
  };
}

export function parseMarkers(output: string): ReportedMarker[] {
  const markers: ReportedMarker[] = [];
  const outside = outsideFence();
  for (const line of output.split(/\r?\n/)) {
    if (!outside(line)) continue;
    const match = MARKER.exec(line.trim());
    if (!match) continue;
    const body = parseJson(match[2]!);
    const skill = text(field(body, 'skill'));
    if (!skill) continue;
    const marker: ReportedMarker = { kind: match[1]!.toLowerCase() as ReportedMarker['kind'], skill };
    for (const key of ['step', 'status', 'reason', 'report'] as const) {
      const value = text(field(body, key));
      if (value !== undefined) marker[key] = value;
    }
    markers.push(marker);
  }
  return markers;
}

// The string fields each persisted event must carry, and the ones it may carry.
const EVENT_FIELDS: Record<ObservedEvent['kind'], { required: string[]; optional: string[] }> = {
  'session-start': { required: [], optional: ['session', 'transcript'] },
  'session-end': { required: [], optional: ['reason'] },
  'turn-end': { required: [], optional: [] },
  'step-entered': { required: ['skill', 'step'], optional: ['key'] },
  edit: { required: ['path'], optional: [] },
  'edit-denied': { required: ['path'], optional: [] },
  marker: { required: ['key'], optional: [] },
  'go-live-skipped': { required: ['planHash'], optional: [] },
};
const MARKER_KINDS: Record<ReportedMarker['kind'], true> = { progress: true, abort: true, handoff: true };

const strings = (value: unknown, required: readonly string[], optional: readonly string[]) =>
  required.every((k) => typeof field(value, k) === 'string') && optional.every((k) => field(value, k) === undefined || typeof field(value, k) === 'string');

// events.jsonl sits in the repository and is appended by separate processes, so a line is used only when it has
// exactly the shape its kind promises.
function isObservedEvent(value: unknown): value is ObservedEvent {
  const kind = text(field(value, 'kind'));
  if (!kind || !Object.hasOwn(EVENT_FIELDS, kind) || typeof field(value, 'at') !== 'string') return false;
  const shape = EVENT_FIELDS[kind as ObservedEvent['kind']];
  if (!strings(value, shape.required, shape.optional)) return false;
  if (kind !== 'marker') return true;
  const marker = field(value, 'marker');
  const markerKind = text(field(marker, 'kind'));
  return markerKind !== undefined && Object.hasOwn(MARKER_KINDS, markerKind) && strings(marker, ['skill'], ['step', 'status', 'reason', 'report']);
}

function parseEvents(content: string): { events: ObservedEvent[]; skipped: number } {
  const events: ObservedEvent[] = [];
  const seenKeys = new Set<string>();
  let skipped = 0;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const value = parseJson(line);
    if (!isObservedEvent(value)) { skipped++; continue; }
    const key = text(field(value, 'key'));
    if (key !== undefined) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    events.push(value);
  }
  return { events, skipped };
}

// The recorded events, and how many lines were skipped because they aren't one.
export function readObservedEvents(path: string): { events: ObservedEvent[]; skipped: number; problem?: string } {
  try {
    const raw = readStateFile(path);
    return raw === undefined ? { events: [], skipped: 0 } : parseEvents(raw);
  } catch (error) {
    if (!(error instanceof StateFileError)) throw error;
    return { events: [], skipped: 0, problem: error.message };
  }
}

// Appends the events not recorded yet under a cross-process lock: a keyed event already in the file is skipped.
// A writer cut off mid-line leaves no final newline, so one goes first and the new events aren't glued onto the broken
// line and dropped with it.
function appendEventsLocked(path: string, events: readonly ObservedEvent[]): void {
  if (!events.length) return;
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`Refusing to write events to non-regular file: ${path}`);
    if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    const recorded = readFileSync(fd, 'utf8');
    const seen = new Set(parseEvents(recorded).events.flatMap((e) => { const k = text(field(e, 'key')); return k !== undefined ? [k] : []; }));
    const fresh: ObservedEvent[] = [];
    for (const e of events) {
      const key = text(field(e, 'key'));
      if (key !== undefined) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      fresh.push(e);
    }
    if (fresh.length) {
      const buf = Buffer.from((recorded && !recorded.endsWith('\n') ? '\n' : '') + fresh.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8');
      for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
    }
  } finally {
    closeSync(fd);
  }
}

export function appendEvents(path: string, events: readonly ObservedEvent[]): void {
  if (!events.length) return;
  withStateLock(path, path, () => appendEventsLocked(path, events));
}

export function stepEntries(events: readonly ObservedEvent[], skill: string): string[] {
  const steps: string[] = [];
  for (const e of events) {
    if (e.kind === 'step-entered' && e.skill === skill && !steps.includes(e.step)) steps.push(e.step);
  }
  return steps;
}

function assistantText(entry: unknown): string {
  const content = field(field(entry, 'message'), 'content');
  if (!Array.isArray(content)) return '';
  return content.flatMap((block) => (field(block, 'type') === 'text' ? [text(field(block, 'text')) ?? ''] : [])).join('\n');
}

const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_SWEEP_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 4 * 1024 * 1024;
const MAX_CURSOR_FILE_BYTES = 64 * 1024;
const MAX_CURSOR_ENTRIES = 64;

interface TranscriptCursor {
  offset: number;
  dev: string;
  ino: string;
}

interface CursorStore {
  version: 1;
  transcripts: Record<string, TranscriptCursor>;
}

export interface SweepOptions {
  flushTrailing?: boolean;
  maxSweepBytes?: number;
  maxLineBytes?: number;
  chunkBytes?: number;
}

export const transcriptCursorPath = (eventsFile: string): string => `${eventsFile}.cursors.json`;

function assertCursorTargetSafe(cursorPath: string): void {
  const info = lstatSync(cursorPath, { throwIfNoEntry: false });
  if (info && !info.isFile()) {
    throw new Error(`Refusing to use non-regular transcript cursor file: ${cursorPath}`);
  }
}

function readCursorStore(cursorPath: string): { store: CursorStore; needsPermissionFix: boolean } {
  assertCursorTargetSafe(cursorPath);
  if (!lstatSync(cursorPath, { throwIfNoEntry: false })) {
    return { store: { version: 1, transcripts: {} }, needsPermissionFix: false };
  }
  const file = openRegular(cursorPath);
  if (!file) {
    throw new Error(`Refusing to read non-regular transcript cursor file: ${cursorPath}`);
  }
  try {
    const info = fstatSync(file.fd);
    const needsPermissionFix = process.platform !== 'win32' && (info.mode & 0o777) !== 0o600;
    if (file.size === 0 || file.size > MAX_CURSOR_FILE_BYTES) {
      return { store: { version: 1, transcripts: {} }, needsPermissionFix };
    }
    const buf = Buffer.allocUnsafe(file.size);
    let readTotal = 0;
    while (readTotal < file.size) {
      const n = readSync(file.fd, buf, readTotal, file.size - readTotal, readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    const parsed = parseJson(buf.toString('utf8', 0, readTotal));
    if (field(parsed, 'version') !== 1) return { store: { version: 1, transcripts: {} }, needsPermissionFix };
    const rawMap = field(parsed, 'transcripts');
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
      return { store: { version: 1, transcripts: {} }, needsPermissionFix };
    }
    const transcripts: Record<string, TranscriptCursor> = {};
    for (const [key, value] of Object.entries(rawMap as Record<string, unknown>)) {
      const offset = field(value, 'offset');
      const dev = field(value, 'dev');
      const ino = field(value, 'ino');
      if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && typeof dev === 'string' && typeof ino === 'string') {
        transcripts[key] = { offset, dev, ino };
      }
    }
    return { store: { version: 1, transcripts }, needsPermissionFix };
  } finally {
    closeSync(file.fd);
  }
}

function writeCursorStore(cursorPath: string, store: CursorStore): void {
  assertCursorTargetSafe(cursorPath);
  const entries = Object.entries(store.transcripts);
  const bounded: Record<string, TranscriptCursor> = Object.fromEntries(
    entries.length > MAX_CURSOR_ENTRIES ? entries.slice(-MAX_CURSOR_ENTRIES) : entries,
  );
  const payload = JSON.stringify({ version: 1, transcripts: bounded }) + '\n';
  const tmp = `${cursorPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      if (process.platform !== 'win32') fchmodSync(fd, 0o600);
      writeFileSync(fd, payload);
    } finally {
      closeSync(fd);
    }
    assertCursorTargetSafe(cursorPath);
    renameSync(tmp, cursorPath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// Reads JSONL lines from `startOffset` in raw-byte chunks so multi-byte UTF-8 sequences are never split at chunk
// boundaries, incomplete trailing lines are held back until terminated by `\n` (unless `flushTrailing` sees valid
// JSON at EOF), and both per-sweep I/O and single-line memory stay strictly bounded.
function readTranscriptChunked(
  fd: number,
  startOffset: number,
  fileSize: number,
  opts: { maxReadBytes: number; maxLineBytes: number; chunkBytes: number; flushTrailing: boolean; skipFirstLine?: boolean },
): { entries: unknown[]; nextOffset: number } {
  const maxReadBytes = Math.min(fileSize - startOffset, Math.max(1, opts.maxReadBytes));
  const chunkBytes = Math.max(1, Math.min(opts.chunkBytes, maxReadBytes));
  const maxLineBytes = Math.max(1, Math.min(opts.maxLineBytes, maxReadBytes));
  const readBuf = Buffer.allocUnsafe(chunkBytes);
  const entries: unknown[] = [];
  let pos = startOffset;
  let totalRead = 0;
  let consumedOffset = startOffset;
  let lineChunks: Buffer[] = [];
  let lineLen = 0;
  let lineOversize = opts.skipFirstLine ?? false;

  const parseLine = (raw: string): boolean => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return true;
    const entry = parseJson(line);
    if (entry === undefined) return false;
    if (field(entry, 'type') === 'assistant') entries.push(entry);
    return true;
  };

  while (totalRead < maxReadBytes) {
    const toRead = Math.min(chunkBytes, maxReadBytes - totalRead);
    const n = readSync(fd, readBuf, 0, toRead, pos);
    if (n === 0) break;
    const chunkStart = pos;
    pos += n;
    totalRead += n;
    const slice = readBuf.subarray(0, n);
    let scan = 0;
    while (scan < n) {
      const nl = slice.indexOf(0x0a, scan);
      if (nl === -1) {
        const rem = slice.subarray(scan);
        if (!lineOversize) {
          if (lineLen + rem.length > maxLineBytes) {
            lineOversize = true;
            lineChunks = [];
          } else {
            lineChunks.push(Buffer.from(rem));
          }
        }
        lineLen += rem.length;
        break;
      }
      const seg = slice.subarray(scan, nl);
      if (!lineOversize && lineLen + seg.length <= maxLineBytes) {
        const raw = lineChunks.length === 0 ? seg.toString('utf8') : Buffer.concat([...lineChunks, seg]).toString('utf8');
        parseLine(raw);
      }
      lineChunks = [];
      lineLen = 0;
      lineOversize = false;
      consumedOffset = chunkStart + nl + 1;
      scan = nl + 1;
    }
  }

  const reachedEof = pos === fileSize || totalRead < maxReadBytes;
  if (reachedEof && opts.flushTrailing && !lineOversize && lineLen > 0) {
    const raw = (lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks)).toString('utf8');
    if (parseLine(raw)) consumedOffset = pos;
  } else if (consumedOffset === startOffset && (lineOversize || (totalRead === maxReadBytes && !reachedEof))) {
    // Guarantee forward progress across an oversize newline-free line without stalling subsequent sweeps.
    consumedOffset = pos;
  }

  return { entries, nextOffset: consumedOffset };
}

function markersFromEntries(entries: readonly unknown[], at: string): ObservedEvent[] {
  return entries.flatMap((entry) => {
    const id = text(field(entry, 'uuid'));
    return id ? parseMarkers(assistantText(entry)).map((marker, i): ObservedEvent => ({ at, kind: 'marker', marker, key: `${id}:${i}` })) : [];
  });
}

function transcriptEntries(path: string, { maxBytes = MAX_TRANSCRIPT_BYTES, startOffset = 0 }: { maxBytes?: number; startOffset?: number } = {}): unknown[] {
  if (!path) return [];
  const file = openRegular(path);
  if (!file) return [];
  try {
    const limit = Math.min(MAX_TRANSCRIPT_BYTES, maxBytes);
    if (limit <= 0) return [];
    const windowStart = file.size - limit;
    const sessionStart = startOffset <= file.size ? startOffset : 0;
    return readTranscriptChunked(file.fd, Math.max(sessionStart, windowStart), file.size, {
      maxReadBytes: limit,
      skipFirstLine: windowStart > sessionStart,
      maxLineBytes: MAX_TRANSCRIPT_LINE_BYTES,
      chunkBytes: TRANSCRIPT_CHUNK_BYTES,
      flushTrailing: true,
    }).entries;
  } finally {
    closeSync(file.fd);
  }
}

export function transcriptAssistantMessages(path: string, options?: { maxBytes?: number; startOffset?: number }): string[] {
  return transcriptEntries(path, options).map(assistantText);
}

// The markers in a Claude Code transcript, keyed by transcript entry.
export function transcriptMarkers(path: string, at: string): ObservedEvent[] {
  return markersFromEntries(transcriptEntries(path), at);
}

// Incrementally tails a Claude Code transcript from the last parsed byte offset stored in the locked 0o600 sidecar
// next to `eventsFile`, appends newly discovered markers, and advances the cursor only after events are persisted.
export function sweepTranscriptMarkers(
  eventsFile: string,
  transcriptPath: string,
  at: string,
  options: SweepOptions = {},
): ObservedEvent[] {
  if (!eventsFile || !transcriptPath) return [];
  const cursorPath = transcriptCursorPath(eventsFile);
  const transcriptKey = resolve(transcriptPath);
  return withStateLock(eventsFile, eventsFile, () => {
    const { store, needsPermissionFix } = readCursorStore(cursorPath);
    const file = openRegular(transcriptPath);
    if (!file) {
      if (needsPermissionFix) writeCursorStore(cursorPath, store);
      return [];
    }
    let markers: ObservedEvent[] = [];
    let nextOffset = 0;
    let dev = '';
    let ino = '';
    let changed = false;
    try {
      const stat = fstatSync(file.fd, { bigint: true });
      const fileSize = Number(stat.size);
      dev = String(stat.dev);
      ino = String(stat.ino);
      const prev = store.transcripts[transcriptKey];
      const validCursor = prev !== undefined && prev.dev === dev && prev.ino === ino && prev.offset <= fileSize;
      const startOffset = validCursor ? prev.offset : 0;
      if (startOffset === fileSize) {
        nextOffset = startOffset;
        changed = !validCursor || needsPermissionFix;
      } else {
        const slice = readTranscriptChunked(file.fd, startOffset, fileSize, {
          maxReadBytes: options.maxSweepBytes ?? MAX_TRANSCRIPT_SWEEP_BYTES,
          maxLineBytes: options.maxLineBytes ?? MAX_TRANSCRIPT_LINE_BYTES,
          chunkBytes: options.chunkBytes ?? TRANSCRIPT_CHUNK_BYTES,
          flushTrailing: Boolean(options.flushTrailing),
        });
        markers = markersFromEntries(slice.entries, at);
        nextOffset = slice.nextOffset;
        changed = !validCursor || nextOffset !== prev.offset || needsPermissionFix;
      }
    } finally {
      closeSync(file.fd);
    }
    if (markers.length) appendEventsLocked(eventsFile, markers);
    if (changed) {
      delete store.transcripts[transcriptKey];
      store.transcripts[transcriptKey] = { offset: nextOffset, dev, ino };
      writeCursorStore(cursorPath, store);
    }
    return markers;
  });
}

// Reading state for one Codex session rollout log (~/.codex/sessions/.../rollout-*.jsonl), line by line.
export interface Rollout { session: string | null; line: number; calls: Map<string, string>; text: string[] }

export function newRollout(): Rollout {
  return { session: null, line: 0, calls: new Map(), text: [] };
}

// One rollout line as events: the session id, the step files a tool call names once its output is logged (a call the
// developer refuses has none), and the markers in the agent's replies. Keys are line numbers in the log.
export function rolloutEvents(state: Rollout, raw: string): ObservedEvent[] {
  const n = state.line++;
  const entry = parseJson(raw);
  const payload = field(entry, 'payload');
  const at = text(field(entry, 'timestamp')) ?? new Date().toISOString();
  if (field(entry, 'type') === 'session_meta') {
    state.session = text(field(payload, 'id')) ?? null;
    return state.session ? [{ at, kind: 'session-start', session: state.session }] : [];
  }
  if (field(entry, 'type') !== 'response_item') return [];
  const type = text(field(payload, 'type')) ?? '';
  const call = text(field(payload, 'call_id'));
  const key = `codex:${state.session}:${n}`;
  if (call && type.endsWith('_call')) { state.calls.set(call, JSON.stringify(payload)); return []; }
  if (call && type.endsWith('_call_output')) {
    const named = state.calls.get(call) ?? '';
    state.calls.delete(call);
    return [...named.matchAll(STEP_FILES)].map((m, i): ObservedEvent => ({ at, kind: 'step-entered', skill: m[1]!, step: m[2]!, key: `${key}:${i}` }));
  }
  if (type !== 'message' || field(payload, 'role') !== 'assistant') return [];
  const content = field(payload, 'content');
  const said = (Array.isArray(content) ? content : []).flatMap((c) => (field(c, 'type') === 'output_text' ? [text(field(c, 'text')) ?? ''] : [])).join('\n');
  state.text.push(said);
  return parseMarkers(said).map((marker, i): ObservedEvent => ({ at, kind: 'marker', marker, key: `${key}:${i}` }));
}

// The skill's own "Verify before merging" checklist, as the agent last printed it. The Wizard never authors it.
export function verifyChecklist(output: string): string[] {
  const lines = output.split('\n');
  const start = lines.findLastIndex((l) => /^#+\s*Verify before merging\s*$/.test(l.trim()));
  if (start < 0) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (/^- \[[ x]\]/.test(trimmed)) { items.push(trimmed); continue; }
    if (trimmed === '' && items.length === 0) continue;
    break;
  }
  return items;
}
