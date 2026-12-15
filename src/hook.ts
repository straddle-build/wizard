#!/usr/bin/env node
// Claude Code hook command installed per session through `claude --settings`. It records only event kind, the
// session id, skill step names, repository-relative edit paths, and the STRADDLE_* markers the agent printed: never
// prompts, file contents or tool output.
// Step entries and edits come from PostToolUse, which runs only after a tool call was allowed and completed;
// an attempted call the client or developer denies is never recorded as progress or a change.
// Stop (each turn end), SessionEnd and every PostToolUse sweep the transcript for markers, recording each one once.
// PreToolUse enforces "no code edit before the durable plan exists" for Claude Code's file-edit tools.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { wizardCmd } from './command.ts';
import { STEP_FILES, appendEvents, sweepTranscriptMarkers, type ObservedEvent } from './events.ts';
import { field, parseJson, text } from './json.ts';
import { ADD_CONTRACT_FILES, SKILL_ARTIFACTS, UPGRADE_REPORT } from './programs.ts';

const STEP_FILE = /[\\/]skills[\\/]([a-z0-9][a-z0-9-]*)[\\/]steps[\\/](\d{2}-[a-z0-9-]+)\.md$/;
const EDIT_TOOLS: Record<string, true> = { Edit: true, Write: true, MultiEdit: true, NotebookEdit: true };

const { values } = parseArgs({ options: { events: { type: 'string' }, repo: { type: 'string' }, gate: { type: 'string' }, protect: { type: 'string' } } });
const eventsFile = values.events ?? '';
const repo = values.repo ?? '';
const gate = (values.gate ?? '').split(',').filter(Boolean);
const protectedFiles = (values.protect ?? '').split(',').filter(Boolean);

const payload = parseJson(readFileSync(0, 'utf8'));
const hookEvent = text(field(payload, 'hook_event_name'));
const tool = text(field(payload, 'tool_name')) ?? '';
const input = field(payload, 'tool_input');
const at = new Date().toISOString();

function record(event: ObservedEvent): void {
  appendEvents(eventsFile, [event]);
}

type TargetPath =
  | { kind: 'inside'; rel: string; lexicalRel: string | null }
  | { kind: 'outside' }
  | { kind: 'symlink-escape'; rel: string };

function relativeInside(root: string, candidate: string): string | null {
  const rel = relative(root, candidate);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join('/') : null;
}

function resolveWithSymlinks(target: string): string | null {
  // Preserve the order in which the OS follows links and processes "..".
  // For a new file, resolve its nearest existing ancestor instead.
  const tail: string[] = [];
  for (let cur = target; ; cur = dirname(cur)) {
    try { return join(realpathSync.native(cur), ...tail.reverse()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || lstatSync(cur, { throwIfNoEntry: false })) return null;
      if (dirname(cur) === cur || basename(cur) === '..') return null;
      tail.push(basename(cur));
    }
  }
}

function classifyTarget(inputPath: string): TargetPath {
  const repoLex = resolve(repo);
  const repoReal = realpathSync(repoLex);
  const abs = resolve(repoLex, inputPath);
  const lexicalRel = relativeInside(repoLex, abs) ?? relativeInside(repoReal, abs);
  const raw = isAbsolute(inputPath) ? inputPath : `${repoLex}${sep}${inputPath}`;
  const resolved = resolveWithSymlinks(raw);
  if (lexicalRel === null && raw.split(sep).includes('..') && resolved !== resolveWithSymlinks(abs)) {
    return { kind: 'symlink-escape', rel: relative(repoLex, abs) };
  }
  const realRel = resolved ? relativeInside(repoReal, resolved) : null;
  if (realRel !== null) return { kind: 'inside', rel: realRel, lexicalRel };
  if (lexicalRel !== null) return { kind: 'symlink-escape', rel: lexicalRel };
  return { kind: 'outside' };
}

function deny(reason: string, path?: string): void {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n');
  if (path) {
    try { record({ at, kind: 'edit-denied', path }); }
    catch { process.stderr.write('The edit was denied, but its event could not be recorded.\n'); }
  }
}

if (hookEvent === 'SessionStart') {
  const session = text(field(payload, 'session_id'));
  const transcript = text(field(payload, 'transcript_path'));
  record({ at, kind: 'session-start', ...(session ? { session } : {}), ...(transcript ? { transcript } : {}) });
} else if (hookEvent === 'SessionEnd' || hookEvent === 'Stop') {
  const reason = text(field(payload, 'reason'));
  record(hookEvent === 'Stop' ? { at, kind: 'turn-end' } : reason ? { at, kind: 'session-end', reason } : { at, kind: 'session-end' });
  sweepTranscriptMarkers(eventsFile, text(field(payload, 'transcript_path')) ?? '', at, { flushTrailing: hookEvent === 'SessionEnd' });
} else if (hookEvent === 'PostToolUse' && tool === 'Read') {
  const step = STEP_FILE.exec(text(field(input, 'file_path')) ?? '');
  if (step) record({ at, kind: 'step-entered', skill: step[1]!, step: step[2]! });
} else if (hookEvent === 'PostToolUse' && tool === 'Bash') {
  // A completed command that names a step file counts as opening it; the skills name one only to read it.
  for (const step of (text(field(input, 'command')) ?? '').matchAll(STEP_FILES)) record({ at, kind: 'step-entered', skill: step[1]!, step: step[2]! });
} else if (hookEvent === 'PostToolUse' && EDIT_TOOLS[tool]) {
  const path = text(field(input, 'file_path')) ?? text(field(input, 'notebook_path'));
  const target = path ? classifyTarget(path) : null;
  if (target?.kind === 'inside') record({ at, kind: 'edit', path: target.rel });
} else if (hookEvent === 'PreToolUse' && EDIT_TOOLS[tool]) {
  const path = text(field(input, 'file_path')) ?? text(field(input, 'notebook_path'));
  if (!path) {
    deny('Straddle Wizard could not read the edit target, so it cannot confirm the durable plan exists.');
  } else {
    const target = classifyTarget(path);
    const protectedFile = target.kind !== 'outside' && protectedFiles.find((file) =>
      relative(file, target.rel) === '' || (target.kind === 'inside' && target.lexicalRel !== null && relative(file, target.lexicalRel) === ''));
    if (protectedFile) {
      const protectsAdditive = ADD_CONTRACT_FILES.some((file) => protectedFiles.includes(file));
      const reason = protectsAdditive || gate.includes(UPGRADE_REPORT)
        ? `Keep ${protectedFile} unchanged during ${wizardCmd('upgrade')}. Write upgrade notes to ${UPGRADE_REPORT} instead.`
        : `Keep ${protectedFile} unchanged during ${wizardCmd('add')}. Write additive work to ${ADD_CONTRACT_FILES.join(', ')} instead.`;
      deny(reason, protectedFile);
    } else if (target.kind === 'symlink-escape') {
      deny(`Refused to edit ${target.rel}: symlink target escapes the repository.`, target.rel);
    } else if (target.kind === 'outside' || (SKILL_ARTIFACTS as readonly string[]).includes(target.rel) || gate.some((file) => lstatSync(join(repo, file), { throwIfNoEntry: false })?.isFile())) {
      // Allowed by the gate. Outside the repository, or once the plan exists, the client's own permission settings or managed policy decide.
    } else {
      const reason = gate.length
        ? `No code edit before the durable plan exists: ${gate.join(' or ')} is not in the repository yet. Run the plan step first.`
        : 'No code edit is allowed in this session: no plan gate file is configured.';
      deny(reason, target.rel);
    }
  }
}
// A turn can run several steps between two turn ends, so every completed tool call also sweeps the transcript for the
// markers printed so far, and the checklist ticks without waiting for the turn to end.
if (hookEvent === 'PostToolUse') sweepTranscriptMarkers(eventsFile, text(field(payload, 'transcript_path')) ?? '', at);
