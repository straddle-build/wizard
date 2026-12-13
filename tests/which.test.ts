import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAgentContext, inspectAgentBundle } from '../src/agent-context.ts';
import { findActions, isWhichQuery } from '../src/which.ts';
import { tempDir, writeFiles } from './helpers.ts';

const catalog = buildAgentContext();
const questions = ['ask about webhooks', 'how do webhooks work?', 'what webhooks do you send?', 'explain webhooks'];

function writeBundle(root: string, withAsk: boolean) {
  writeFiles(root, {
    'plugin.json': '{"version":"0.1.7"}',
    'skills/verify-signatures/SKILL.md': '---\ndescription: sk_test_hidden_12345 /private/path\nmetadata:\n  audit-area: signing\n---\nPrivate instructions.',
    'skills/straddle-payment-review/SKILL.md': '---\nmetadata:\n  audit-area: payments\n---\n',
    ...(withAsk ? { 'skills/straddle-ask/SKILL.md': '---\ndescription: Do not print this.\n---\n' } : {}),
  });
}

test('investigating failed payments finds the offline guide rather than a code change', () => {
  const result = findActions('investigate failed payments', catalog);
  assert.equal(result.ambiguous, false);
  const guide = result.matches[0]!;
  assert.equal(guide.id, 'playbook.returns');
  assert.deepEqual(guide.argv, ['wizard', 'playbook', 'returns']);
  assert.equal(guide.availability, 'guide_only');
  assert.deepEqual(guide.effects, []);
  assert.equal(guide.approval, 'none');
});

test('a question never recommends editing code when there is no Ask action or skill', () => {
  const offline = { ...catalog, actions: catalog.actions.filter(action => action.id !== 'ask') };
  for (const query of questions) {
    const result = findActions(query, offline);
    assert.ok(result.matches.every(match => !match.effects.length), query);
    assert.match(result.recovery!.note, /docs\.straddle\.com/);
  }
});

test('questions prefer the Ask command, then the local skill, but explicit changes still find Add', () => {
  const root = tempDir('private-bundle');
  writeBundle(root, true);
  const local = buildAgentContext(inspectAgentBundle({}, root));
  const withoutAsk = { ...local, actions: local.actions.filter(action => action.id !== 'ask') };
  const withAsk = {
    ...local, actions: [...withoutAsk.actions, {
      ...catalog.actions.find(action => action.id === 'doctor')!, id: 'ask', title: 'Ask Straddle',
      argv: ['wizard', 'ask', '<question>'] as const, effects: ['agent_session'],
    }]
  };
  for (const query of [...questions, 'how do payment holds work?']) {
    const skill = findActions(query, withoutAsk).matches[0]!;
    assert.deepEqual(skill.argv, ['wizard', 'skill', 'straddle-ask'], query);
    const result = findActions(query, withAsk);
    assert.equal(result.matches[0]?.id, 'ask', query);
    assert.deepEqual(result.matches[0]?.argv, ['wizard', 'ask', '<question>']);
    assert.ok(!result.matches.some(item => item.id === 'add.webhooks'));
  }
  for (const context of [catalog, withoutAsk, withAsk]) {
    for (const query of ['add webhooks', 'add webhooks to this project', 'set up webhook notifications', 'implement webhooks']) {
      const result = findActions(query, context);
      assert.equal(result.ambiguous, false, query);
      const change = result.matches[0]!;
      assert.equal(change.id, 'add.webhooks', query);
      assert.deepEqual(change.argv, ['wizard', 'add', 'webhooks']);
      assert.ok(change.effects.includes('code_edit') && change.effects.includes('sandbox_write'));
      assert.match(change.approval, /plan.*each Sandbox write/i);
      assert.match(change.prerequisites.join(' '), /existing Straddle integration/i);
    }
  }
});

test('broad topics show distinct alternatives with different consequences', () => {
  for (const query of ['webhooks', 'returns', 'payments', 'audit']) {
    const { ambiguous, matches } = findActions(query, catalog);
    assert.equal(ambiguous, true, query);
    assert.ok(matches.length >= 2 && matches.length <= 5, query);
    assert.equal(new Set(matches.map(match => match.id)).size, matches.length);
    assert.ok(new Set(matches.map(match => match.effects.join())).size > 1, query);
  }
  const returns = findActions('returns', catalog).matches.map(match => match.id);
  assert.ok(returns.includes('playbook.returns') && returns.includes('add.returns'));
});

test('search uses catalog aliases, titles and summaries, including skills and audit areas without their private prose', () => {
  const root = tempDir('private-bundle');
  writeBundle(root, false);
  const local = buildAgentContext(inspectAgentBundle({}, root));
  for (const [query, expected] of [
    ['reconciliation', ['wizard', 'playbook', 'reconcile-payments']],
    ['register MCP servers', ['wizard', 'mcp', 'add']],
    ['send money to bank accounts', ['wizard', 'add', 'payouts']],
    ['skill verify signatures', ['wizard', 'skill', 'verify-signatures']],
    ['audit signing', ['wizard', 'audit', 'signing']],
  ] as const) {
    const result = findActions(query, local);
    assert.deepEqual(result.matches[0]?.argv, expected, query);
    assert.doesNotMatch(JSON.stringify(result), /private-bundle|sk_test_|private\/path|Private instructions/);
  }
  const review = findActions('audit payments', local).matches[0]!;
  assert.deepEqual(review.argv, ['wizard', 'audit', 'payments']);
  assert.ok(review.flags.includes('--base') && !review.flags.includes('--fix'));
  assert.deepEqual(review.inputs.find(input => input.name === '--client')?.choices, ['claude', 'codex']);
  assert.equal(review.json_supported, false);
  assert.ok(review.effects.includes('review_scope_write'));
});

test('unmatched queries include a usable offline recovery and never include the query', () => {
  for (const query of ['deploy kubernetes cluster', 'xyzzy gibberish', '__proto__', 'constructor', 'toString', 'sk_test_123456789']) {
    const result = findActions(query, catalog);
    assert.equal(result.ok, true);
    assert.deepEqual(result.matches, [], query);
    assert.equal(result.ambiguous, false);
    assert.deepEqual(result.recovery?.argv, ['wizard', 'agent-context', '--json']);
    assert.ok(!JSON.stringify(result).includes(query));
  }
});

test('queries must be a single nonblank line of at most 256 characters without control codes', () => {
  for (const query of [undefined, '', '  ', '\x1b[31madd webhooks', 'hi\0', '\nreturns', 'audit\x7f', 'a\x9bb', 'x'.repeat(257), 'x'.repeat(4096)]) {
    assert.equal(isWhichQuery(query), false);
  }
  assert.equal(isWhichQuery('x'.repeat(256)), true);
});
