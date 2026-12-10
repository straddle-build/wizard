import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { followCodex } from '../src/codex.ts';
import { STEP_FILES, appendEvents, newRollout, parseMarkers, readObservedEvents, rolloutEvents, stepEntries, sweepTranscriptMarkers, transcriptAssistantMessages, transcriptCursorPath, transcriptMarkers, verifyChecklist, type ObservedEvent } from '../src/events.ts';
import { ROOT, tempDir } from './helpers.ts';

test('parses standalone model-reported markers and ignores malformed or fenced ones', () => {
  const text = [
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}',
    '```text',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"plan at straddle-integration-plan.md"}',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"quoted example"}',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"02-sources"}',
    '```',
    'STRADDLE_ABORT {not json}',
    'mention of STRADDLE_HANDOFF {"skill":"x"} mid-line is not a marker',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"real handoff"}',
  ].join('\n');

  assert.deepEqual(parseMarkers(text), [
    { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' },
    { kind: 'handoff', skill: 'straddle-plan', status: 'draft', report: 'real handoff' },
  ]);
});

test('parseMarkers respects indented fences, matching closers, info strings, unclosed fences, and CRLF', () => {
  // Tilde fences, 3-space indentation, longer/mismatched closers, trailing whitespace vs info string on close.
  const fenced = [
    '   ~~~markdown',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"in 3-space tilde"}',
    '```',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}',
    '~~~ not-a-close',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}',
    '   ~~~~  \t ',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"02-sources"}',
    '````ts',
    '```',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"3 backticks cannot close 4-backtick fence"}',
    '    ````',
    '```inline```',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"approved"}',
    '~~~`backtick-in-tilde-info',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"inside tilde fence whose info has backtick"}',
    '~~~',
    '```text',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"inside unclosed fence"}',
  ].join('\r\n');

  assert.deepEqual(parseMarkers(fenced), [
    { kind: 'progress', skill: 'straddle-plan', step: '02-sources' },
    { kind: 'handoff', skill: 'straddle-plan', status: 'approved' },
  ]);

  // Fences nested in lists suppress their contents, including indented markers.
  const fourSpacesAndLongerClose = [
    '    ```text',
    '    STRADDLE_PROGRESS {"skill":"straddle-setup","step":"01-begin"}',
    '\t````',
    'STRADDLE_ABORT {"skill":"straddle-setup","reason":"after longer close"}',
  ].join('\n');

  assert.deepEqual(parseMarkers(fourSpacesAndLongerClose), [
    { kind: 'abort', skill: 'straddle-setup', reason: 'after longer close' },
  ]);
});

test('observed step entry comes only from client events, never from markers', () => {
  const events: ObservedEvent[] = [
    { at: '2026-09-28T00:00:00Z', kind: 'session-start' },
    { at: '2026-09-28T00:00:01Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-decisions' },
    { at: '2026-09-28T00:00:02Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-decisions' },
    { at: '2026-09-28T00:00:03Z', kind: 'step-entered', skill: 'straddle-best-practices', step: '01-other' },
    { at: '2026-09-28T00:00:04Z', kind: 'step-entered', skill: 'straddle-plan', step: '02-sources' },
  ];

  assert.deepEqual(stepEntries(events, 'straddle-plan'), ['01-decisions', '02-sources']);
});

test('extracts the last verify-before-merging checklist the agent printed', () => {
  const text = [
    '## Verify before merging',
    '- [ ] old',
    'later turn',
    '## Verify before merging',
    '',
    '- [ ] Every SDK method in the plan exists in the installed SDK version.',
    '- [ ] No secret appears in the plan.',
    '',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"x"}',
  ].join('\n');

  assert.deepEqual(verifyChecklist(text), [
    '- [ ] Every SDK method in the plan exists in the installed SDK version.',
    '- [ ] No secret appears in the plan.',
  ]);
  assert.deepEqual(verifyChecklist('no checklist here'), []);
});

test('markers swept from a Claude Code transcript at every turn end are recorded once, and only from the agent\'s replies', () => {
  const dir = tempDir('transcript');
  const transcript = join(dir, 't.jsonl');
  const events = join(dir, 'events.jsonl');
  const assistant = (uuid: string, text: string) => JSON.stringify({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' } }),
    assistant('a1', 'Setup is done.\nSTRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready"}'),
  ];
  writeFileSync(transcript, lines.join('\n') + '\n');
  appendEvents(events, transcriptMarkers(transcript, 't1'));
  writeFileSync(transcript, [...lines, assistant('a2', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}')].join('\n') + '\n');
  appendEvents(events, transcriptMarkers(transcript, 't2'));

  assert.deepEqual(readObservedEvents(events).events.map((e) => (e.kind === 'marker' ? [e.at, e.marker.skill, e.marker.kind] : e.kind)), [
    ['t1', 'straddle-setup', 'handoff'],
    ['t2', 'straddle-plan', 'progress'],
  ]);
});

test('a Codex rollout yields its session id, step files a tool call opened once its output is logged, and the agent\'s markers', () => {
  const state = newRollout();
  const at = '2026-09-30T20:00:00.000Z';
  const lines = [
    { timestamp: at, type: 'session_meta', payload: { id: '01a0edf0-145f-7253-a347-af992a03ab61', cwd: '/repo' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: "sed -n '1,200p' /p/skills/straddle-plan/steps/01-decisions.md" }) } },
    // A call with no logged output (refused or still running) is not an entry yet.
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c2', arguments: JSON.stringify({ cmd: 'cat /p/skills/straddle-plan/steps/02-sources.md' }) } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'step text' } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' }] } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Plan drafted.\nSTRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' }] } },
  ];
  const events: ObservedEvent[] = lines.flatMap((line) => rolloutEvents(state, JSON.stringify(line)));

  assert.equal(state.session, '01a0edf0-145f-7253-a347-af992a03ab61');
  assert.deepEqual(stepEntries(events, 'straddle-plan'), ['01-decisions']);
  assert.deepEqual(events.flatMap((e) => (e.kind === 'marker' ? [[e.marker.kind, e.marker.status, e.key]] : [])), [['handoff', 'draft', 'codex:01a0edf0-145f-7253-a347-af992a03ab61:5:0']]);
  assert.match(state.text.join('\n'), /Plan drafted\./);
});

test('followCodex follows rollout log and survives transient filesystem errors or rotations without unhandled exceptions', () => {
  const dir = tempDir('codex');
  const sessions = join(dir, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const repo = tempDir('repo');
  const events = join(dir, 'events.jsonl');
  const rollout = join(sessions, 'rollout-test.jsonl');
  const at = '2026-09-30T20:00:00.000Z';
  const line1 = JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 's1', cwd: repo } });
  writeFileSync(rollout, line1 + '\n');

  const follower = followCodex({ CODEX_HOME: dir }, repo, events, 0, null);
  const line2 = JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready"}' }] } });
  appendFileSync(rollout, line2 + '\n');
  const state = follower.stop();
  assert.equal(state.session, 's1');
  assert.equal(readObservedEvents(events).events.length, 2);

  unlinkSync(rollout);
  const follower2 = followCodex({ CODEX_HOME: dir }, repo, events, 0, null);
  assert.doesNotThrow(() => follower2.stop());
});

test('persisted events of the wrong shape are skipped and counted at the read boundary, never handed to a consumer', () => {
  const file = join(tempDir('events'), 'events.jsonl');
  const valid = [
    { at: 't1', kind: 'session-start', session: 'c0ffee00-1111-2222-3333-444455556666' },
    { at: 't2', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
    { at: 't3', kind: 'marker', key: 'a1:0', marker: { kind: 'handoff', skill: 'straddle-setup', status: 'ready' } },
  ];
  const malformed = [
    '{"at":"t4","kind":"marker"}',
    '{"at":"t5","kind":"marker","key":"k","marker":{"kind":"handoff"}}',
    '{"at":"t6","kind":"marker","key":"k","marker":{"kind":"shout","skill":"straddle-setup"}}',
    '{"at":"t7","kind":"step-entered","skill":"straddle-setup"}',
    '{"kind":"turn-end"}',
    '{"at":"t8","kind":"edit","path":7}',
    '{"at":"t9","kind":"reboot"}',
    'not json',
  ];
  writeFileSync(file, [...valid.map((e) => JSON.stringify(e)), ...malformed].join('\n') + '\n');

  const read = readObservedEvents(file);
  assert.deepEqual(read.events, valid);
  assert.equal(read.skipped, malformed.length);
});

test('a new Codex session is found by when its session started, not by which rollout was written last', () => {
  const dir = tempDir('codex');
  const sessions = join(dir, 'sessions', '2026', '09', '30');
  mkdirSync(sessions, { recursive: true });
  const repo = tempDir('repo');
  const events = join(dir, 'events.jsonl');
  const since = Date.now() - 60_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const meta = (id: string, started: number) => JSON.stringify({ timestamp: iso(started), type: 'session_meta', payload: { id, cwd: repo, timestamp: iso(started) } }) + '\n';
  const fresh = join(sessions, 'rollout-new.jsonl');
  const other = join(sessions, 'rollout-other.jsonl');
  writeFileSync(fresh, meta('new-session-0001', since + 5_000));
  // Another Codex session in the same repo, started before this one and still writing: its file is the newest on disk.
  writeFileSync(other, meta('other-session-01', since - 30 * 60_000));
  utimesSync(fresh, (since + 5_000) / 1000, (since + 5_000) / 1000);
  utimesSync(other, (since + 50_000) / 1000, (since + 50_000) / 1000);

  const state = followCodex({ CODEX_HOME: dir }, repo, events, since, null).stop();
  assert.equal(state.session, 'new-session-0001');
});

test('concurrent multi-process appendEvents never duplicates keyed events or interleaves JSONL lines', async () => {
  const dir = tempDir('events-concurrent');
  const file = join(dir, 'events.jsonl');
  const eventsModule = pathToFileURL(join(ROOT, 'src', 'events.ts')).href;
  const workers = 12;
  const workerScript = `
    import { appendEvents } from ${JSON.stringify(eventsModule)};
    const [file, id] = process.argv.slice(1);
    const batch = [
      { at: '2026-10-03T10:00:00.000Z', kind: 'marker', key: 'shared:0', marker: { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' } },
      { at: '2026-10-03T10:00:01.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-decisions', key: 'shared-step:1' },
      { at: '2026-10-03T10:00:02.000Z', kind: 'edit', path: 'src/worker-' + id + '.ts' },
      { at: '2026-10-03T10:00:03.000Z', kind: 'marker', key: 'worker:' + id, marker: { kind: 'handoff', skill: 'straddle-plan', status: 'draft' } },
    ];
    appendEvents(file, batch);
  `;
  const exits = await Promise.all(
    Array.from({ length: workers }, (_, i) => {
      const { promise, resolve, reject } = Promise.withResolvers<number | null>();
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, file, String(i)], { stdio: 'inherit' });
      child.on('error', reject);
      child.on('exit', resolve);
      return promise;
    }),
  );
  assert.deepEqual(exits, Array(workers).fill(0));

  const rawLines = readFileSync(file, 'utf8').trim().split('\n');
  const parsed = rawLines.map((line) => JSON.parse(line) as ObservedEvent);
  assert.equal(parsed.filter((e) => e.kind === 'marker' && e.key === 'shared:0').length, 1);
  assert.equal(parsed.filter((e) => e.kind === 'step-entered' && e.key === 'shared-step:1').length, 1);
  assert.equal(parsed.filter((e) => e.kind === 'edit').length, workers);
  assert.equal(parsed.filter((e) => e.kind === 'marker' && e.key.startsWith('worker:')).length, workers);
  const read = readObservedEvents(file);
  assert.equal(read.skipped, 0);
  assert.equal(read.events.length, 2 + workers * 2);
});

test('readObservedEvents deduplicates keyed events while preserving unkeyed session-start events, and appendEvents recovers stale locks', () => {
  const dir = tempDir('events-dedupe');
  const file = join(dir, 'events.jsonl');
  const lines: ObservedEvent[] = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: 'sess-1' },
    { at: '2026-10-03T10:00:01.000Z', kind: 'marker', key: 'm:1', marker: { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' } },
    { at: '2026-10-03T10:00:02.000Z', kind: 'marker', key: 'm:1', marker: { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' } },
    { at: '2026-10-03T10:00:03.000Z', kind: 'session-start', session: 'sess-2' },
    { at: '2026-10-03T10:00:04.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '02-sources', key: 's:1' },
    { at: '2026-10-03T10:00:05.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '02-sources', key: 's:1' },
  ];
  writeFileSync(file, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const read = readObservedEvents(file);
  assert.equal(read.skipped, 0);
  assert.deepEqual(read.events.map((e) => e.kind === 'session-start' ? `start:${e.session}` : e.at), [
    'start:sess-1',
    '2026-10-03T10:00:01.000Z',
    'start:sess-2',
    '2026-10-03T10:00:04.000Z',
  ]);

  // A writer that crashes while holding the reservation cannot block the next hook.
  const crashed = spawnSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.exit(42);
  `, `${file}.sqlite`]);
  assert.equal(crashed.status, 42);
  appendEvents(file, [{ at: '2026-10-03T10:00:06.000Z', kind: 'turn-end' }]);
  assert.equal(readObservedEvents(file).events.at(-1)?.kind, 'turn-end');
});

test('STEP_FILES and Codex rollouts match both forward-slash and backslash skill step paths', () => {
  const matches = [...'type C:\\bundle\\skills\\straddle-setup\\steps\\01-begin.md && cat /b/skills/straddle-plan/steps/02-sources.md'.matchAll(STEP_FILES)];
  assert.deepEqual(matches.map((m) => [m[1], m[2]]), [
    ['straddle-setup', '01-begin'],
    ['straddle-plan', '02-sources'],
  ]);

  const state = newRollout();
  const at = '2026-10-03T10:00:00.000Z';
  rolloutEvents(state, JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 'win-1', cwd: 'C:\\repo' } }));
  rolloutEvents(state, JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'w1', arguments: JSON.stringify({ cmd: 'type C:\\bundle\\skills\\straddle-integrate\\steps\\06-review.md' }) } }));
  const out = rolloutEvents(state, JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'w1', output: 'ok' } }));
  assert.deepEqual(stepEntries(out, 'straddle-integrate'), ['06-review']);
});

test('appendEvents enforces 0o600 permissions on new and existing files and refuses to follow symlinks', () => {
  const dir = tempDir('events-perms');
  const file = join(dir, 'events.jsonl');

  appendEvents(file, [{ at: '2026-10-03T10:00:00.000Z', kind: 'turn-end' }]);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  chmodSync(file, 0o644);
  assert.equal(statSync(file).mode & 0o777, 0o644);
  appendEvents(file, [{ at: '2026-10-03T10:00:01.000Z', kind: 'turn-end' }]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readObservedEvents(file).events.length, 2);

  const outside = join(tempDir('events-outside'), 'target.txt');
  writeFileSync(outside, 'untouched');
  const link = join(dir, 'linked-events.jsonl');
  symlinkSync(outside, link);
  assert.throws(() => appendEvents(link, [{ at: '2026-10-03T10:00:02.000Z', kind: 'turn-end' }]));
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
});

test('sweepTranscriptMarkers tails incrementally from byte offset without re-parsing earlier lines, enforces 0o600 cursor, and resets on truncation or replacement', () => {
  const dir = tempDir('events-tail');
  const events = join(dir, 'events.jsonl');
  const transcript = join(dir, 't.jsonl');
  const cursor = transcriptCursorPath(events);
  const line = (uuid: string, text: string) =>
    JSON.stringify({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';

  const first = line('u1', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}');
  writeFileSync(transcript, first);
  const m1 = sweepTranscriptMarkers(events, transcript, 't1');
  assert.equal(m1.length, 1);
  assert.equal(statSync(cursor).mode & 0o777, 0o600);

  // Mutate bytes before the saved offset in place (same byte length, same inode) and append a new line.
  // Incremental tailing must NOT re-parse the mutated prefix; only the newly appended line is read.
  const mutatedFirst = line('u9', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"99-mutated00"}');
  assert.equal(Buffer.byteLength(mutatedFirst), Buffer.byteLength(first));
  const fd = openSync(transcript, 'r+');
  try {
    writeSync(fd, Buffer.from(mutatedFirst, 'utf8'), 0, Buffer.byteLength(mutatedFirst), 0);
  } finally {
    closeSync(fd);
  }
  const second = line('u2', 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}');
  appendFileSync(transcript, second);
  // Also verify permissive cursor mode gets tightened back to 0o600.
  chmodSync(cursor, 0o644);
  const m2 = sweepTranscriptMarkers(events, transcript, 't2');
  assert.equal(statSync(cursor).mode & 0o777, 0o600);
  assert.deepEqual(m2.map((e) => (e.kind === 'marker' ? e.key : '')), ['u2:0']);
  assert.deepEqual(
    readObservedEvents(events).events.map((e) => (e.kind === 'marker' ? [e.key, e.marker.step ?? e.marker.status] : e.kind)),
    [['u1:0', '01-decisions'], ['u2:0', 'draft']],
  );

  // Truncation (file smaller than saved offset) resets cursor to byte 0.
  const afterTrunc = line('u3', 'STRADDLE_PROGRESS {"skill":"straddle-integrate","step":"01-begin"}');
  truncateSync(transcript, 0);
  writeFileSync(transcript, afterTrunc);
  const m3 = sweepTranscriptMarkers(events, transcript, 't3');
  assert.deepEqual(m3.map((e) => (e.kind === 'marker' ? e.key : '')), ['u3:0']);

  // Replacement with a larger file on a new inode also resets cursor to byte 0.
  const replacement = join(dir, 't-new.jsonl');
  writeFileSync(replacement, first + second + line('u4', 'STRADDLE_HANDOFF {"skill":"straddle-integrate","status":"complete"}'));
  renameSync(replacement, transcript);
  const m4 = sweepTranscriptMarkers(events, transcript, 't4');
  assert.deepEqual(m4.map((e) => (e.kind === 'marker' ? e.key : '')), ['u1:0', 'u2:0', 'u4:0']);
  // Deduplication keeps u1:0 and u2:0 recorded once while adding u4:0.
  assert.deepEqual(
    readObservedEvents(events).events.map((e) => (e.kind === 'marker' ? e.key : '')),
    ['u1:0', 'u2:0', 'u3:0', 'u4:0'],
  );
});

test('sweepTranscriptMarkers holds partial trailing lines, preserves multibyte UTF-8 across chunk boundaries, skips malformed lines, and bounds oversize sweeps', () => {
  const dir = tempDir('events-boundaries');
  const events = join(dir, 'events.jsonl');
  const transcript = join(dir, 't.jsonl');
  const line = (uuid: string, text: string) =>
    JSON.stringify({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });

  // Multi-byte UTF-8 emojis and CJK characters placed across tiny 17-byte chunk boundaries.
  const utf8Line = line('utf1', '猫😀🎉\nSTRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"猫😀🎉 verified"}');
  const partialLine = line('part1', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"02-sources"}');
  const splitAt = Math.floor(partialLine.length / 2);
  writeFileSync(transcript, `${utf8Line}\n{malformed json\n${partialLine.slice(0, splitAt)}`);

  const first = sweepTranscriptMarkers(events, transcript, 't1', { chunkBytes: 17 });
  assert.deepEqual(first.map((e) => (e.kind === 'marker' ? [e.key, e.marker.report] : [])), [['utf1:0', '猫😀🎉 verified']]);

  // Complete the trailing line without newline first: still held back during non-flushing sweep.
  appendFileSync(transcript, partialLine.slice(splitAt));
  assert.deepEqual(sweepTranscriptMarkers(events, transcript, 't2', { chunkBytes: 17 }), []);

  // Terminating newline flushes the previously partial line cleanly.
  appendFileSync(transcript, '\n');
  const flushed = sweepTranscriptMarkers(events, transcript, 't3', { chunkBytes: 17 });
  assert.deepEqual(flushed.map((e) => (e.kind === 'marker' ? e.key : '')), ['part1:0']);

  // Oversize sweep bound: reads in bounded slices and catches up on subsequent sweeps without losing markers.
  const bigTranscript = join(dir, 'big.jsonl');
  const bigEvents = join(dir, 'big-events.jsonl');
  const rows = [
    line('b1', 'STRADDLE_PROGRESS {"skill":"straddle-setup","step":"01-begin"}') + '\n',
    JSON.stringify({ type: 'user', uuid: 'pad', message: { role: 'user', content: 'x'.repeat(2000) } }) + '\n',
    line('b2', 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready"}') + '\n',
  ];
  writeFileSync(bigTranscript, rows.join(''));
  // First bounded sweep stops before the giant line finishes; subsequent sweeps make forward progress and catch b2.
  const s1 = sweepTranscriptMarkers(bigEvents, bigTranscript, 't1', { maxSweepBytes: 512, maxLineBytes: 512, chunkBytes: 64 });
  assert.deepEqual(s1.map((e) => (e.kind === 'marker' ? e.key : '')), ['b1:0']);
  for (let i = 0; i < 8; i++) {
    sweepTranscriptMarkers(bigEvents, bigTranscript, `t${i + 2}`, { maxSweepBytes: 512, maxLineBytes: 512, chunkBytes: 64 });
  }
  assert.deepEqual(
    readObservedEvents(bigEvents).events.map((e) => (e.kind === 'marker' ? e.key : '')),
    ['b1:0', 'b2:0'],
  );
});

test('one sweep skips an oversized assistant marker but records the markers on either side', () => {
  const dir = tempDir('events-line-cap');
  const transcript = join(dir, 't.jsonl');
  const line = (uuid: string, padding = '') => JSON.stringify({
    type: 'assistant', uuid, message: { content: [{ type: 'text', text: `${padding}\nSTRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}` }] },
  });
  writeFileSync(transcript, [line('before'), line('oversize', 'x'.repeat(2048)), line('after'), ''].join('\n'));
  const markers = sweepTranscriptMarkers(join(dir, 'events.jsonl'), transcript, 't', { maxSweepBytes: 8192, maxLineBytes: 512, chunkBytes: 64 });
  assert.deepEqual(markers.map((e) => e.kind === 'marker' && e.key), ['before:0', 'after:0']);
});

test('bounded transcript reads return recent assistant messages, not the prefix or a partial first line', () => {
  const transcript = join(tempDir('events-tail-window'), 't.jsonl');
  const line = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const earlier = `${line('earlier')}\n`;
  const tail = `${line('truncated')}\n${line('latest')}`;
  writeFileSync(transcript, `${earlier}  ${tail}`);
  // The window starts in leading whitespace: its first fragment would parse as a complete entry.
  assert.deepEqual(transcriptAssistantMessages(transcript, { maxBytes: Buffer.byteLength(tail) + 1 }), ['latest']);
  assert.deepEqual(transcriptAssistantMessages(transcript, { startOffset: Buffer.byteLength(earlier) }), ['truncated', 'latest']);
});

test('a flushing sweep reads an unterminated final marker exactly at the byte limit', () => {
  const dir = tempDir('events-eof-limit');
  const transcript = join(dir, 't.jsonl');
  const entry = JSON.stringify({ type: 'assistant', uuid: 'last', message: { content: [{ type: 'text', text: 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}' }] } });
  writeFileSync(transcript, entry);
  const markers = sweepTranscriptMarkers(join(dir, 'events.jsonl'), transcript, 't', { maxSweepBytes: Buffer.byteLength(entry), flushTrailing: true });
  assert.deepEqual(markers.map((e) => e.kind === 'marker' && e.key), ['last:0']);
});

test('transcript readers and sweepTranscriptMarkers refuse symlinked transcripts, FIFOs, and symlinked cursor files', () => {
  const dir = tempDir('events-hostile');
  const outside = tempDir('events-hostile-out');
  const events = join(dir, 'events.jsonl');
  const secret = join(outside, 'secret.jsonl');
  writeFileSync(
    secret,
    JSON.stringify({ type: 'assistant', uuid: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' }] } }) + '\n',
  );
  const linkedTranscript = join(dir, 'linked-t.jsonl');
  symlinkSync(secret, linkedTranscript);

  assert.deepEqual(transcriptMarkers(linkedTranscript, 't1'), []);
  assert.deepEqual(transcriptAssistantMessages(linkedTranscript), []);
  assert.deepEqual(sweepTranscriptMarkers(events, linkedTranscript, 't1'), []);
  assert.equal(existsSync(events), false);

  // FIFO transcript must not block or record events.
  const fifo = join(dir, 'transcript.fifo');
  if (spawnSync('mkfifo', [fifo]).status === 0) {
    assert.deepEqual(transcriptMarkers(fifo, 't1'), []);
    assert.deepEqual(transcriptAssistantMessages(fifo), []);
    assert.deepEqual(sweepTranscriptMarkers(events, fifo, 't1'), []);
  }

  // Symlinked cursor file must be refused without touching its target.
  const target = join(outside, 'cursor-target.json');
  writeFileSync(target, 'precious-target');
  const realTranscript = join(dir, 'real.jsonl');
  writeFileSync(
    realTranscript,
    JSON.stringify({ type: 'assistant', uuid: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}' }] } }) + '\n',
  );
  symlinkSync(target, transcriptCursorPath(events));
  assert.throws(() => sweepTranscriptMarkers(events, realTranscript, 't1'));
  assert.equal(readFileSync(target, 'utf8'), 'precious-target');
});

