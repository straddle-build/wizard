import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADD_CONTRACT_FILES, ADD_PLAN, CONTRACT_FILES, INTEGRATION_PLAN, UPGRADE_REPORT } from '../src/programs.ts';
import { ROOT, nextRepo, tempDir, writeFiles } from './helpers.ts';

const HOOK = join(ROOT, 'src', 'hook.ts');

function runHook(repo: string, events: string, gate: string, payload: object, cwd?: string, protect: readonly string[] = []) {
  const r = spawnSync(process.execPath, [HOOK, '--events', events, '--repo', repo, '--gate', gate, ...protect.length ? ['--protect', protect.join(',')] : []], { input: JSON.stringify(payload), encoding: 'utf8', ...(cwd ? { cwd } : {}) });
  const output = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : undefined;
  return { status: r.status, decision: output?.permissionDecision, reason: output?.permissionDecisionReason };
}

function recorded(events: string) {
  return readFileSync(events, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

test('records step entry only after a completed read of a skill step file, without file contents or prompts', () => {
  const repo = nextRepo();
  const events = join(tempDir('events'), 'e.jsonl');
  const read = (hook_event_name: string, file_path: string) => ({ hook_event_name, tool_name: 'Read', tool_input: { file_path } });

  runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'SessionStart', session_id: 'c0ffee00-1111-2222-3333-444455556666', transcript_path: '/t/s.jsonl', source: 'startup' });
  // An attempted read the developer then denies never reaches PostToolUse, so it is not a step entry.
  runHook(repo, events, 'straddle-integration-plan.md', read('PreToolUse', '/b/skills/straddle-plan/steps/02-sources.md'));
  runHook(repo, events, 'straddle-integration-plan.md', read('PostToolUse', '/b/skills/straddle-plan/steps/03-write-plan.md'));
  runHook(repo, events, 'straddle-integration-plan.md', read('PostToolUse', join(repo, 'src/app/page.tsx')));
  runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'UserPromptSubmit', prompt: 'my key is sk_test_secret' });

  const lines = recorded(events).map(({ at, ...rest }) => rest);
  assert.deepEqual(lines, [
    { kind: 'session-start', session: 'c0ffee00-1111-2222-3333-444455556666', transcript: '/t/s.jsonl' },
    { kind: 'step-entered', skill: 'straddle-plan', step: '03-write-plan' },
  ]);
  assert.ok(!readFileSync(events, 'utf8').includes('sk_test_secret'));
});

test('denies code edits in the repository until the durable plan exists, and records only edits that completed', () => {
  const repo = nextRepo();
  const events = join(tempDir('events'), 'e.jsonl');
  const write = (hook_event_name: string, path: string) => ({ hook_event_name, tool_name: 'Write', tool_input: { file_path: join(repo, path), content: 'x' } });

  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', write('PreToolUse', 'src/straddle.ts')).decision, 'deny');
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', write('PreToolUse', 'straddle-integration-plan.md')).decision, undefined);
  // Setup writes its state file before any plan exists.
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', write('PreToolUse', 'straddle-setup.md')).decision, undefined);
  runHook(repo, events, 'straddle-integration-plan.md', write('PostToolUse', 'straddle-integration-plan.md'));

  writeFiles(repo, { 'straddle-integration-plan.md': '# Straddle integration plan\n' });
  // Allowed by the gate but then denied by the developer in the client: no PostToolUse, so no edit is recorded.
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', write('PreToolUse', 'src/straddle.ts')).decision, undefined);

  assert.deepEqual(recorded(events).map((e) => [e.kind, e.path]), [
    ['edit-denied', 'src/straddle.ts'],
    ['edit', 'straddle-integration-plan.md'],
  ]);
});

test('a directory does not satisfy the plan gate, and an unavailable event store cannot suppress its decision', () => {
  const repo = nextRepo();
  mkdirSync(join(repo, 'straddle-integration-plan.md'));
  const denied = runHook(repo, join(repo, 'missing', 'events.jsonl'), 'straddle-integration-plan.md', {
    hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/main.ts' },
  });
  assert.equal(denied.status, 0);
  assert.equal(denied.decision, 'deny');
});

test('fails closed on an edit payload it cannot read', () => {
  const repo = nextRepo();
  const events = join(tempDir('events'), 'e.jsonl');

  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} }).decision, 'deny');
});

test('every completed tool call, Stop and SessionEnd record the markers the agent printed, each once however often they sweep', () => {
  const repo = nextRepo();
  const dir = tempDir('events');
  const events = join(dir, 'e.jsonl');
  const transcript = join(dir, 't.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready","report":"ready"}' }] } }) + '\n');

  // A turn can finish Setup and start Plan before it ends, so a completed tool call already records Setup's handoff.
  runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'PostToolUse', tool_name: 'mcp__plugin_straddle_straddle-docs__search', tool_input: {}, transcript_path: transcript });
  runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'Stop', transcript_path: transcript });
  runHook(repo, events, 'straddle-integration-plan.md', { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', transcript_path: transcript });

  assert.deepEqual(recorded(events).map((e) => e.kind === 'marker' ? [e.kind, e.marker.skill, e.marker.status] : [e.kind]), [
    ['marker', 'straddle-setup', 'ready'],
    ['turn-end'],
    ['session-end'],
  ]);
});

test('accepts backslash paths in Read and Bash PostToolUse hooks for step detection', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-win-steps'), 'e.jsonl');
  runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: 'C:\\Users\\dev\\.straddle\\skills\\straddle-plan\\steps\\01-decisions.md' },
  });
  runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'type C:\\bundle\\skills\\straddle-integrate\\steps\\06-review.md' },
  });
  assert.deepEqual(recorded(events).map((e) => [e.kind, e.skill, e.step]), [
    ['step-entered', 'straddle-plan', '01-decisions'],
    ['step-entered', 'straddle-integrate', '06-review'],
  ]);
});

test('resolves relative tool-input paths against repo instead of process.cwd()', () => {
  const repo = nextRepo();
  const elsewhere = tempDir('hook-other-cwd');
  const events = join(tempDir('hook-rel'), 'e.jsonl');

  // Relative path before plan exists must be denied even when hook cwd differs from --repo.
  const pre = runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: 'src/straddle.ts' },
  }, elsewhere);
  assert.equal(pre.decision, 'deny');

  writeFiles(repo, { 'straddle-integration-plan.md': '# Plan\n' });
  const post = runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: './src/straddle.ts' },
  }, elsewhere);
  assert.equal(post.status, 0);
  assert.deepEqual(recorded(events).map((e) => [e.kind, e.path]), [
    ['edit-denied', 'src/straddle.ts'],
    ['edit', 'src/straddle.ts'],
  ]);
});

test('rejects symlinks escaping the repository, including non-existent targets and skill-artifact aliases', () => {
  const repo = nextRepo();
  const outside = tempDir('hook-outside');
  writeFileSync(join(outside, 'secret.txt'), 'keep');
  const events = join(tempDir('hook-symlink'), 'e.jsonl');

  // 1. Existing symlink pointing outside repo.
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'escape.txt'));
  // 2. Symlinked directory pointing outside repo with a non-existent child target.
  symlinkSync(outside, join(repo, 'escape-dir'));
  // 3. Dangling symlink named after a skill artifact pointing outside repo.
  symlinkSync(join(outside, 'nonexistent.md'), join(repo, 'straddle-setup.md'));
  // 4. Symlink named after a skill artifact pointing to app code inside repo (must not bypass plan gate).
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const x = 1;\n');
  symlinkSync(join(repo, 'src', 'app.ts'), join(repo, 'straddle-audit-report.md'));

  const pre = (file_path: string) => runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path, content: 'pwn' },
  });

  assert.equal(pre(join(repo, 'escape.txt')).decision, 'deny');
  assert.equal(pre('escape-dir/sub/new-file.ts').decision, 'deny');
  assert.equal(pre('straddle-setup.md').decision, 'deny');
  assert.equal(pre('straddle-audit-report.md').decision, 'deny');
  assert.equal(pre('..notes').decision, 'deny');

  // Even after the durable plan exists, escaping symlinks remain denied.
  writeFiles(repo, { 'straddle-integration-plan.md': '# Plan\n' });
  assert.equal(pre(join(repo, 'escape.txt')).decision, 'deny');
  assert.equal(pre('escape-dir/another.ts').decision, 'deny');
  assert.equal(pre('straddle-setup.md').decision, 'deny');
  assert.equal(pre('escape-dir/../new-file.ts').decision, 'deny');
  // A direct file outside the repo (not via a repo symlink) is still deferred to the client.
  assert.equal(pre(join(outside, 'secret.txt')).decision, undefined);
});

test('parallel PostToolUse hook invocations sweeping the same transcript never duplicate markers', async () => {
  const repo = nextRepo();
  const dir = tempDir('hook-concurrent');
  const events = join(dir, 'e.jsonl');
  const transcript = join(dir, 't.jsonl');
  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'text', text: 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'u2', message: { content: [{ type: 'text', text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' }] } }),
    ].join('\n') + '\n',
  );
  const payload = JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'mcp__plugin_straddle_straddle-docs__search',
    tool_input: {},
    transcript_path: transcript,
  });
  const exits = await Promise.all(
    Array.from({ length: 10 }, () => {
      const { promise, resolve, reject } = Promise.withResolvers<number | null>();
      const child = spawn(process.execPath, [HOOK, '--events', events, '--repo', repo, '--gate', 'straddle-integration-plan.md'], { stdio: ['pipe', 'ignore', 'inherit'] });
      child.on('error', reject);
      child.on('exit', resolve);
      child.stdin.end(payload);
      return promise;
    }),
  );
  assert.deepEqual(exits, Array(10).fill(0));
  const lines = recorded(events);
  assert.equal(lines.length, 2, `expected exactly 2 unique marker lines, got ${lines.length}`);
  assert.deepEqual(lines.map((e) => [e.key, e.marker.kind]), [
    ['u1:0', 'progress'],
    ['u2:0', 'handoff'],
  ]);
});

test('hook tails Claude transcripts incrementally across PostToolUse, Stop, and SessionEnd without re-parsing earlier bytes, and refuses symlinked transcripts', () => {
  const repo = nextRepo();
  const dir = tempDir('hook-incremental');
  const events = join(dir, 'e.jsonl');
  const transcript = join(dir, 't.jsonl');
  const line = (uuid: string, text: string) =>
    JSON.stringify({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] } }) + '\n';

  const first = line('m1', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}');
  writeFileSync(transcript, first);
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: join(repo, 'README.md') },
    transcript_path: transcript,
  }).status, 0);

  // Overwrite bytes 0..first.length in place (same size, same inode) and append a partial line.
  const mutated = line('m9', 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"99-reparsed0"}');
  assert.equal(Buffer.byteLength(mutated), Buffer.byteLength(first));
  const fd = openSync(transcript, 'r+');
  try {
    writeSync(fd, Buffer.from(mutated, 'utf8'), 0, Buffer.byteLength(mutated), 0);
  } finally {
    closeSync(fd);
  }
  const second = line('m2', 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}');
  const partialWithoutNl = second.slice(0, -1);
  appendFileSync(transcript, partialWithoutNl.slice(0, 40));

  // Stop sees neither the mutated prefix nor the incomplete trailing line.
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'Stop',
    transcript_path: transcript,
  }).status, 0);

  // Finish the JSON object without trailing newline; SessionEnd flushes valid trailing JSON.
  appendFileSync(transcript, partialWithoutNl.slice(40));
  assert.equal(runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'SessionEnd',
    reason: 'prompt_input_exit',
    transcript_path: transcript,
  }).status, 0);

  assert.deepEqual(
    recorded(events).map((e) => (e.kind === 'marker' ? [e.kind, e.key, e.marker.step ?? e.marker.status] : [e.kind])),
    [
      ['marker', 'm1:0', '01-decisions'],
      ['turn-end'],
      ['session-end'],
      ['marker', 'm2:0', 'draft'],
    ],
  );
  assert.equal(statSync(`${events}.cursors.json`).mode & 0o777, 0o600);

  // Symlinked transcript is refused cleanly without failing the hook or recording markers.
  const outside = tempDir('hook-symlink-t');
  const target = join(outside, 'secret.jsonl');
  writeFileSync(target, line('s1', 'STRADDLE_HANDOFF {"skill":"straddle-setup","status":"ready"}'));
  const link = join(dir, 'linked.jsonl');
  symlinkSync(target, link);
  const events2 = join(dir, 'e2.jsonl');
  assert.equal(runHook(repo, events2, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: join(repo, 'README.md') },
    transcript_path: link,
  }).status, 0);
  assert.equal(existsSync(events2), false);
});

test('absent or empty --gate fails closed on repository edits and records step entries for future skill slugs', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-empty-gate'), 'e.jsonl');
  writeFiles(repo, { 'straddle-integration-plan.md': '# Plan\n' });
  const edit = { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(repo, 'src/pay.ts') } };

  // Empty --gate must deny repository code edits even when a plan file exists on disk.
  assert.equal(runHook(repo, events, '', edit).decision, 'deny');

  // Absent --gate must also fail closed.
  const absent = spawnSync(process.execPath, [HOOK, '--events', events, '--repo', repo], { input: JSON.stringify(edit), encoding: 'utf8' });
  assert.equal(absent.status, 0);
  assert.equal(JSON.parse(absent.stdout).hookSpecificOutput?.permissionDecision, 'deny');

  // Future published skill slugs with digits or non-straddle prefixes record step-entered events.
  runHook(repo, events, 'straddle-integration-plan.md', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: '/bundle/skills/webhooks-v2/steps/01-verify.md' },
  });
  assert.deepEqual(
    recorded(events).filter((e) => e.kind === 'step-entered').map((e) => [e.skill, e.step]),
    [['webhooks-v2', '01-verify']],
  );
});

test('empty --gate denies repo source edits even after straddle-audit-report.md exists while allowing straddle-audit-report.md', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-audit-gate'), 'e.jsonl');
  const pre = (file: string) => runHook(repo, events, '', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(repo, file) } });

  assert.equal(pre('straddle-audit-report.md').decision, undefined);
  assert.equal(pre('src/app/page.tsx').decision, 'deny');

  // Writing straddle-audit-report.md must NOT unlock source edits when --gate is empty.
  writeFiles(repo, { 'straddle-audit-report.md': '# Straddle audit\n\nStatus: findings\n' });
  assert.equal(pre('straddle-audit-report.md').decision, undefined);
  assert.equal(pre('src/app/page.tsx').decision, 'deny');
  assert.deepEqual(
    recorded(events).filter((e) => e.kind === 'edit-denied').map((e) => e.path),
    ['src/app/page.tsx', 'src/app/page.tsx'],
  );

  // When remediation explicitly gates on straddle-audit-report.md, source edits are allowed once the report exists.
  const remediationEdit = runHook(repo, events, 'straddle-audit-report.md', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(repo, 'src/app/page.tsx') },
  });
  assert.equal(remediationEdit.decision, undefined);
});

test('additive artifacts are writable with empty --gate while pre-existing straddle-integration-plan.md never unlocks app edits', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-add-gate'), 'e.jsonl');
  writeFiles(repo, { 'straddle-integration-plan.md': '# Approved prior plan\n' });

  const pre = (gate: string, file: string) =>
    runHook(repo, events, gate, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(repo, file), content: 'x' } });

  // Phase 1 (--gate ''): straddle-add-plan.md is allowed, app source is denied even with prior straddle-integration-plan.md.
  assert.equal(pre('', 'straddle-add-plan.md').decision, undefined);
  assert.equal(pre('', 'straddle-add-report.md').decision, undefined);
  assert.equal(pre('', 'straddle-add-test-evidence.md').decision, undefined);
  assert.equal(pre('', 'src/payouts.ts').decision, 'deny');

  // Phase 2 (--gate straddle-add-plan.md): denied until straddle-add-plan.md is a regular file (symlink does not unlock).
  const outside = join(tempDir('hook-add-outside'), 'plan.md');
  writeFileSync(outside, '# Fake\n');
  symlinkSync(outside, join(repo, 'straddle-add-plan.md'));
  assert.equal(pre('straddle-add-plan.md', 'src/payouts.ts').decision, 'deny');

  const repo2 = nextRepo();
  writeFiles(repo2, { 'straddle-add-plan.md': '# Additive plan\n' });
  assert.equal(
    runHook(repo2, events, 'straddle-add-plan.md', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(repo2, 'src/payouts.ts'), content: 'x' } }).decision,
    undefined,
  );
});

test('prior contracts stay read-only in both additive phases; only denied edits are recorded', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-add-protect'), 'events.jsonl');
  writeFiles(repo, { [ADD_PLAN]: '# Additive plan', [INTEGRATION_PLAN]: '# Prior plan', 'original-evidence.md': '# Earlier evidence' });
  symlinkSync(INTEGRATION_PLAN, join(repo, 'plan-shortcut.md'));
  symlinkSync('original-evidence.md', join(repo, 'straddle-test-evidence.md'));
  for (const gate of ['', ADD_PLAN]) {
    const pre = (file: string) => runHook(repo, events, gate, {
      hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file, content: 'updated report' },
    }, undefined, CONTRACT_FILES);
    for (const file of [...CONTRACT_FILES, 'plan-shortcut.md']) {
      const denied = pre(file);
      assert.equal(denied.decision, 'deny', file);
      for (const target of ADD_CONTRACT_FILES) assert.ok(denied.reason.includes(target));
    }
    for (const file of ADD_CONTRACT_FILES) {
      const allowed = pre(file);
      assert.equal(allowed.status, 0, file);
      assert.equal(allowed.decision, undefined, file);
    }
  }
  assert.deepEqual(recorded(events).map((e) => [e.kind, e.path]), ['', ADD_PLAN].flatMap(() =>
    [...CONTRACT_FILES, INTEGRATION_PLAN].map((file) => ['edit-denied', file])));
});

test('straddle-wizard upgrade gate unlocks code edits only with a regular upgrade report while protecting prior and additive contracts', () => {
  const repo = nextRepo();
  const events = join(tempDir('hook-upgrade-protect'), 'events.jsonl');
  const protectedAll = [...CONTRACT_FILES, ...ADD_CONTRACT_FILES];
  writeFiles(repo, { [INTEGRATION_PLAN]: '# Prior plan', [ADD_PLAN]: '# Additive plan' });
  symlinkSync(ADD_PLAN, join(repo, 'add-shortcut.md'));

  const pre = (file: string) => runHook(repo, events, UPGRADE_REPORT, {
    hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file, content: 'updated' },
  }, undefined, protectedAll);

  // Before straddle-upgrade-report.md exists: app edits denied, straddle-upgrade-report.md allowed.
  assert.equal(pre('package.json').decision, 'deny');
  assert.equal(pre(UPGRADE_REPORT).decision, undefined);

  // Symlinked upgrade report must NOT satisfy --gate.
  const outside = join(tempDir('hook-upgrade-outside'), 'report.md');
  writeFileSync(outside, '# Fake\n');
  symlinkSync(outside, join(repo, UPGRADE_REPORT));
  assert.equal(pre('package.json').decision, 'deny');

  // Regular upgrade report unlocks app edits while every prior and additive contract stays protected.
  const repo2 = nextRepo();
  writeFiles(repo2, { [UPGRADE_REPORT]: '# Straddle Upgrade Audit Report\n', [INTEGRATION_PLAN]: '# Prior plan', [ADD_PLAN]: '# Additive plan' });
  symlinkSync(ADD_PLAN, join(repo2, 'add-shortcut.md'));
  const pre2 = (file: string) => runHook(repo2, events, UPGRADE_REPORT, {
    hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file, content: 'updated' },
  }, undefined, protectedAll);
  assert.equal(pre2('package.json').decision, undefined);
  assert.equal(pre2(UPGRADE_REPORT).decision, undefined);
  for (const file of [...protectedAll, 'add-shortcut.md']) {
    const denied = pre2(file);
    assert.equal(denied.decision, 'deny', file);
    assert.ok(denied.reason.includes('straddle-wizard upgrade'), denied.reason);
    assert.ok(denied.reason.includes(UPGRADE_REPORT), denied.reason);
  }
});
