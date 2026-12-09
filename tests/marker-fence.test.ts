import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { readObservedEvents } from '../src/events.ts';
import { approvalHash } from '../src/progress.ts';
import { fakeClaude, nextRepo, readReceipt, runWizard } from './helpers.ts';

const CONFIGURED = { STRADDLE_API_KEY: 'sk_test_value_in_test_env', STRADDLE_ENVIRONMENT: 'sandbox' };
const PLAN = '# Straddle integration plan\n\n## Status\n\n- Plan state: Draft\n- Approval: none\n\n## File changes\n\n| File | Change |\n| --- | --- |\n| src/straddle.ts | add client |\n\n## Future Sandbox writes\n\n| Write | Tool |\n| --- | --- |\n| create customer | SDK |\n\n## Verification\n';
const APPROVED_PLAN = PLAN.replace('- Plan state: Draft', '- Plan state: Approved')
  .replace('- Approval: none', `- Approval: 2026-09-30, "approved", recorded by straddle-plan, sha256 ${approvalHash(PLAN)}`);
const PLAN_INPUT = ['1', '1', '3', '', '1', '1', '1'];

test('completed run ignores fenced abort/handoff/progress markers while recording genuine standalone markers in events.jsonl and receipt.json', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  const text = [
    'Example abort marker:',
    '```text',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"quoted abort in backticks"}',
    '```',
    '   ~~~markdown',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"blocked","report":"quoted blocked handoff"}',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"99-quoted"}',
    '   ~~~',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"approved","report":"plan approved"}',
    '```text',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"quoted abort in unclosed fence"}',
  ].join('\n');
  claude.sessions({
    'straddle-plan': {
      steps: ['01-decisions', '05-handoff'],
      writes: [{ path: 'straddle-integration-plan.md', content: APPROVED_PLAN }],
      text,
    },
  });

  const result = await runWizard(['plan', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: PLAN_INPUT });
  assert.equal(result.code, 0, result.stdout + result.stderr);

  const receipt = readReceipt(repo);
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.stateReason, 'every step is done and on file');

  const markers = readObservedEvents(join(repo, '.straddle-wizard', 'events.jsonl')).events
    .flatMap((e) => (e.kind === 'marker' ? [e.marker] : []));
  assert.deepEqual(markers, [
    { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' },
    { kind: 'handoff', skill: 'straddle-plan', status: 'approved', report: 'plan approved' },
  ]);
});

test('genuine standalone STRADDLE_ABORT still aborts and records in events.jsonl and receipt.json alongside fenced markers', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  const text = [
    '```text',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"approved","report":"fenced before"}',
    '```',
    'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}',
    'STRADDLE_ABORT {"skill":"straddle-plan","reason":"real developer stop"}',
    '~~~text',
    'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"approved","report":"fenced after"}',
    '~~~',
  ].join('\n');
  claude.sessions({
    'straddle-plan': {
      steps: ['01-decisions'],
      writes: [{ path: 'straddle-integration-plan.md', content: PLAN }],
      text,
    },
  });

  const result = await runWizard(['plan', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: PLAN_INPUT });
  assert.equal(result.code, 130, result.stdout + result.stderr);

  const receipt = readReceipt(repo);
  assert.equal(receipt.state, 'aborted');
  assert.match(receipt.stateReason, /STRADDLE_ABORT for Plan: real developer stop/);

  const markers = readObservedEvents(join(repo, '.straddle-wizard', 'events.jsonl')).events
    .flatMap((e) => (e.kind === 'marker' ? [e.marker] : []));
  assert.deepEqual(markers, [
    { kind: 'progress', skill: 'straddle-plan', step: '01-decisions' },
    { kind: 'abort', skill: 'straddle-plan', reason: 'real developer stop' },
  ]);
});
