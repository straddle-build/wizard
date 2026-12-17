import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildAgentContext, inspectAgentBundle } from '../src/agent-context.ts';
import { loadLocalBundle, releaseDir } from '../src/bundle.ts';
import { findActions, isWhichQuery } from '../src/which.ts';
import { runDiscovery, tempDir, writeFiles } from './helpers.ts';

const catalog = buildAgentContext();
const questions = [
  'ask about webhooks', 'how do webhooks work?', 'what webhooks do you send?', 'explain webhooks',
  'are webhooks signed', 'do you support webhooks', 'tell me about webhooks', 'webhook documentation', 'which webhooks are signed?',
  'what webhook events does Straddle send?',
];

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
  assert.deepEqual(guide.argv, ['straddle-wizard', 'playbook', 'returns']);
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

function questionCatalogs() {
  const root = tempDir('private-bundle');
  writeBundle(root, true);
  const local = buildAgentContext(inspectAgentBundle({}, root));
  const withoutAsk = { ...local, actions: local.actions.filter(action => action.id !== 'ask') };
  const withAsk = {
    ...local, actions: [...withoutAsk.actions, {
      ...catalog.actions.find(action => action.id === 'doctor')!, id: 'ask', title: 'Ask Straddle',
      argv: ['straddle-wizard', 'ask', '<question>'] as const, effects: ['agent_session'],
    }]
  };
  const offline = { ...catalog, actions: catalog.actions.filter(action => action.id !== 'ask') };
  return { offline, withoutAsk, withAsk };
}

test('a specific guide answers a payment question even when an Ask command or skill is available', () => {
  for (const context of Object.values(questionCatalogs())) {
    for (const query of ['how to investigate failed payments', 'which payments failed?']) {
      const result = findActions(query, context);
      assert.equal(result.matches[0]?.id, 'playbook.returns', query);
      assert.equal(result.ambiguous, false);
      assert.equal(result.recovery, null);
    }
  }
});

test('a question about making a change shows the approval and any available Ask alternative', () => {
  const { offline, withoutAsk, withAsk } = questionCatalogs();
  for (const [context, ask] of [[offline, undefined], [withoutAsk, 'straddle-ask'], [withAsk, 'ask']] as const) {
    for (const query of ['how do I add webhooks?', 'can you add webhooks?']) {
      const result = findActions(query, context);
      const change = result.matches.find(match => match.id === 'add.webhooks');
      assert.ok(change, query);
      assert.match(change.approval, /plan.*each Sandbox write/i);
      assert.equal(result.ambiguous, Boolean(ask));
      if (ask) {
        assert.ok(result.matches.some(match => match.id === ask));
        assert.doesNotMatch(result.recovery!.note, /No Ask/);
      } else {
        assert.equal(result.recovery, null);
      }
    }
  }
});

test('questions prefer the Ask command, then the local skill, but explicit changes still find Add', () => {
  const { offline, withoutAsk, withAsk } = questionCatalogs();
  for (const query of [...questions, 'how do payment holds work?']) {
    const skill = findActions(query, withoutAsk).matches[0]!;
    assert.deepEqual(skill.argv, ['straddle-wizard', 'skill', 'straddle-ask'], query);
    const result = findActions(query, withAsk);
    assert.equal(result.matches[0]?.id, 'ask', query);
    assert.deepEqual(result.matches[0]?.argv, ['straddle-wizard', 'ask', '<question>']);
    assert.ok(!result.matches.some(item => item.id === 'add.webhooks'));
  }
  for (const context of [offline, withoutAsk, withAsk]) {
    for (const query of ['add webhooks', 'add webhooks to this project', 'set up webhook notifications', 'implement webhooks', 'configure webhooks']) {
      const result = findActions(query, context);
      assert.equal(result.ambiguous, false, query);
      const change = result.matches[0]!;
      assert.equal(change.id, 'add.webhooks', query);
      assert.deepEqual(change.argv, ['straddle-wizard', 'add', 'webhooks']);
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

test('a capability named without a change verb never returns Add as the only choice', () => {
  const { offline, withoutAsk, withAsk } = questionCatalogs();
  for (const [context, alternative] of [[offline, 'agent-context'], [withoutAsk, 'straddle-ask'], [withAsk, 'ask']] as const) {
    for (const query of ['webhooks are signed', 'signed webhook notifications']) {
      const result = findActions(query, context);
      assert.deepEqual(result.matches.map(match => match.id), ['add.webhooks', alternative], query);
      assert.equal(result.ambiguous, true, query);
      assert.deepEqual(result.recovery?.argv, ['straddle-wizard', 'agent-context', '--json']);
    }
  }
});

test('search uses catalog aliases, titles and summaries, including skills and audit areas without their private prose', () => {
  const root = tempDir('private-bundle');
  writeBundle(root, false);
  const local = buildAgentContext(inspectAgentBundle({}, root));
  for (const [query, expected] of [
    ['reconciliation', ['straddle-wizard', 'playbook', 'reconcile-payments']],
    ['register MCP servers', ['straddle-wizard', 'mcp', 'add']],
    ['send money to bank accounts', ['straddle-wizard', 'add', 'payouts']],
    ['skill verify signatures', ['straddle-wizard', 'skill', 'verify-signatures']],
    ['audit signing', ['straddle-wizard', 'audit', 'signing']],
  ] as const) {
    const result = findActions(query, local);
    assert.deepEqual(result.matches[0]?.argv, expected, query);
    assert.doesNotMatch(JSON.stringify(result), /private-bundle|sk_test_|private\/path|Private instructions/);
  }
  const selected = findActions('audit', local, true);
  const argv = (id: string) => selected.matches.find(match => match.id === id)?.argv;
  assert.deepEqual(argv('audit:signing'), ['straddle-wizard', 'audit', 'signing', '--bundle', '<path>']);
  assert.deepEqual(argv('audit'), ['straddle-wizard', 'audit']);
  assert.deepEqual(selected.recovery?.argv, ['straddle-wizard', 'agent-context', '--json', '--bundle', '<path>']);
  assert.deepEqual(findActions('skill verify signatures', local, true).matches[0]?.argv, ['straddle-wizard', 'skill', 'verify-signatures', '--bundle', '<path>']);
  const review = findActions('audit payments', local).matches[0]!;
  assert.deepEqual(review.argv, ['straddle-wizard', 'audit', 'payments']);
  assert.ok(review.flags.includes('--base') && !review.flags.includes('--fix'));
  assert.deepEqual(review.inputs.find(input => input.name === '--client')?.choices, ['claude', 'codex']);
  assert.equal(review.json_supported, false);
  assert.ok(review.effects.includes('review_scope_write'));
});

test('trying Straddle with an example finds Quickstart once, and adding Straddle still finds the integration', () => {
  const root = tempDir('quickstart-bundle');
  writeFiles(root, { 'plugin.json': '{"version":"0.1.7"}', 'skills/straddle-quickstart/SKILL.md': '---\ndescription: Build an example.\n---\n' });
  const local = buildAgentContext(inspectAgentBundle({}, root));
  assert.deepEqual(local.skills.items.map(skill => skill.route), ['quickstart']);
  for (const query of ['try straddle with an example app', 'build a quickstart demo', 'quickstart']) {
    const result = findActions(query, local);
    assert.equal(result.matches[0]?.id, 'quickstart', query);
    assert.deepEqual(result.matches[0]?.argv, ['straddle-wizard', 'quickstart']);
    assert.ok(!result.matches.some(match => match.id === 'straddle-quickstart'), query);
  }
  assert.equal(findActions('integrate straddle into my app', catalog).matches[0]?.id, 'integrate');
});

test('unmatched queries include a usable offline recovery and never include the query', () => {
  for (const query of ['deploy kubernetes cluster', 'xyzzy gibberish', '__proto__', 'constructor', 'toString', 'sk_test_123456789']) {
    const result = findActions(query, catalog);
    assert.equal(result.ok, true);
    assert.deepEqual(result.matches, [], query);
    assert.equal(result.ambiguous, false);
    assert.deepEqual(result.recovery?.argv, ['straddle-wizard', 'agent-context', '--json']);
    assert.ok(!JSON.stringify(result).includes(query));
  }
});

test('which uses the launch command for matches and recovery but not for ranking', () => {
  const env = { HOME: tempDir('which-home'), npm_command: 'dlx', npm_config_user_agent: 'pnpm/10' };
  const result = runDiscovery(['which', 'returns', '--json'], tempDir('which-wrapped'), env);
  assert.equal(result.status, 0, result.stderr);
  const { matches, recovery }: ReturnType<typeof findActions> = JSON.parse(result.stdout);
  assert.deepEqual(matches.find(m => m.id === 'playbook.returns')?.argv, ['pnpm', 'dlx', '@straddlecom/wizard@latest', 'playbook', 'returns']);
  assert.deepEqual(recovery?.argv, ['pnpm', 'dlx', '@straddlecom/wizard@latest', 'agent-context', '--json']);
  const wrapped = buildAgentContext(undefined, ['custom', 'wrapper']);
  const miss = findActions('wrapper', wrapped);
  assert.deepEqual(miss.matches, []);
  assert.deepEqual(miss.recovery?.argv, ['custom', 'wrapper', 'agent-context', '--json']);
});

test('queries must be a single nonblank line of at most 256 characters without control codes', () => {
  for (const query of [
    undefined, '', '  ', '\x1b[31madd webhooks', 'hi\0', '\nreturns', 'audit\x7f', 'a\x9bb', 'add\u200ewebhooks', 'returns\u202e',
    'x'.repeat(257), 'x'.repeat(4096),
  ]) {
    assert.equal(isWhichQuery(query), false);
  }
  assert.equal(isWhichQuery('x'.repeat(256)), true);
});

test('which prints catalog actions without touching an empty or poisoned project, network, agent, or database', () => {
  const cwd = tempDir('secret-project');
  const env = { HOME: tempDir('secret-home') };
  const result = runDiscovery(['which', 'investigate failed payments', '--json'], cwd, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const guide = JSON.parse(result.stdout);
  assert.equal(guide.schema_version, 1);
  assert.equal(guide.ok, true);
  assert.deepEqual(guide.matches[0], catalog.actions.find(action => action.id === 'playbook.returns'));
  assert.deepEqual(readdirSync(cwd), []);
  assert.deepEqual(readdirSync(env.HOME), []);

  writeFiles(cwd, { 'package.json': 'poison', '.straddle-wizard/receipt.json': 'sk_test_poison' });
  const cache = dirname(releaseDir(env));
  writeFiles(cache, { 'release.json.sqlite': 'not a SQLite database' });
  const change = runDiscovery(['--json', 'which', 'add webhooks to this project sk_test_private_123', '--plain'], cwd, env);
  assert.equal(change.status, 0, change.stderr);
  assert.equal(change.stderr, '');
  assert.doesNotMatch(change.stdout, /secret-project|secret-home|sk_test_|private-account|this project|\x1b|\\u001b/i);
  assert.deepEqual(JSON.parse(change.stdout).matches[0], catalog.actions.find(action => action.id === 'add.webhooks'));
  assert.deepEqual(readdirSync(cache), ['release.json.sqlite']);
  const question = runDiscovery(['which', 'what webhooks do you send?', '--json'], cwd, env);
  assert.equal(question.status, 0, question.stderr);
  const answer = JSON.parse(question.stdout);
  if (catalog.actions.some(action => action.id === 'ask')) assert.equal(answer.matches[0].id, 'ask');
  else assert.match(answer.recovery.note, /docs\.straddle\.com/);
  assert.doesNotMatch(question.stdout, /code_edit|sandbox_write/);
});

test('which searches a verified cache or explicit bundle without copying private skill text', () => {
  const cwd = tempDir('project');
  const env = { HOME: tempDir('private-home') };
  const plugin = releaseDir(env);
  writeBundle(plugin, true);
  const check = loadLocalBundle(plugin);
  assert.ok(check.ok);
  writeFiles(dirname(plugin), {
    'release.json': JSON.stringify({ version: '0.1.7', contentSha256: check.bundle.contentSha256 }),
    'release.json.sqlite': 'poisoned lock',
  });
  const local = tempDir('private-bundle');
  writeBundle(local, false);
  for (const [args, target] of [
    [['ask about webhooks'], catalog.actions.some(action => action.id === 'ask') ? 'ask' : 'straddle-ask'],
    [['add webhooks'], 'add.webhooks'],
    [['audit signing', '--bundle', local], 'audit:signing'],
  ] as const) {
    const result = runDiscovery(['which', '--json', ...args], cwd, env, [local]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).matches[0].id, target);
    assert.doesNotMatch(result.stdout, /private-bundle|private-home|sk_test_|private\/path|Private instructions|Do not print/);
  }
  const override = runDiscovery(['which', '--json', 'ask about webhooks', '--bundle', local], cwd, env, [local]);
  assert.equal(override.status, 0, override.stderr);
  assert.ok(!JSON.parse(override.stdout).matches.some((match: { id: string }) => match.id === 'straddle-ask'));
  const selected = runDiscovery(['which', 'audit signing', '--bundle', local], cwd, env, [local]);
  assert.match(selected.stdout, /^1\. straddle-wizard audit signing --bundle <path> /m);
  assert.doesNotMatch(selected.stdout, /private-bundle/);
});

test('which reports ambiguous tasks, successful misses, and readable next steps without executing a choice', () => {
  const cwd = tempDir('which');
  const env = { HOME: tempDir('home') };
  const plain = runDiscovery(['which', 'returns', '--plain'], cwd, env);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Several actions could fit\./);
  assert.match(plain.stdout, /\nstraddle-wizard agent-context --json\n$/);
  assert.match(plain.stdout, /straddle-wizard playbook returns/);
  assert.match(plain.stdout, /straddle-wizard add returns/);
  assert.match(plain.stdout, /guide only/i);
  assert.match(plain.stdout, /existing Straddle integration/i);
  assert.match(plain.stdout, /plan.*Sandbox write/i);
  assert.match(plain.stdout, /nothing ran/i);
  assert.doesNotMatch(plain.stdout, /\x1b|\{"schema_version"/);
  const missing = runDiscovery(['which', 'deploy kubernetes cluster', '--json'], cwd, env);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stderr, '');
  const result = JSON.parse(missing.stdout);
  assert.equal(result.ok, true);
  assert.deepEqual(result.matches, []);
  assert.deepEqual(result.recovery.argv, ['straddle-wizard', 'agent-context', '--json']);
  assert.doesNotMatch(missing.stdout, /kubernetes/);
  const plainMiss = runDiscovery(['which', 'deploy kubernetes cluster'], cwd, env);
  assert.equal(plainMiss.status, 0, plainMiss.stderr);
  assert.match(plainMiss.stdout, /^No matching Wizard actions\./);
  assert.match(plainMiss.stdout, /\nstraddle-wizard agent-context --json\n$/);
  assert.doesNotMatch(plainMiss.stdout, /kubernetes/);
  const single = runDiscovery(['which', 'add webhooks'], cwd, env);
  assert.match(single.stdout, /^Matching Wizard actions\./);
  assert.doesNotMatch(single.stdout, /agent-context/);
});

test('invalid input and unsupported options return a single sanitized argument error', () => {
  const cwd = tempDir('secret-project');
  const env = { HOME: tempDir('secret-home') };
  const secret = 'sk_test_private_12345';
  for (const args of [
    [], [''], ['  '], [secret, 'extra'], [secret + '\n'], ['\x1b[31m' + secret], ['x'.repeat(4096)],
    ['test', '--dir', cwd], ['test', '--client', secret], ['test', '--mode', secret], ['test', '--yes'],
    ['test', '--unknown-' + secret], ['test', '--bundle'], ['test', '--bundle', ''], ['test', '--bundle', join(env.HOME, secret)],
  ]) {
    const result = runDiscovery(['which', '--json', ...args], cwd, env, [env.HOME]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /sk_test_|secret-project|secret-home|xxxxx|\x1b|\\u001b/i);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.ok(['invalid_arguments', 'unsupported_option'].includes(body.error.code));
    assert.ok(body.error.message);
  }
  const plain = runDiscovery(['which', '--unknown-' + secret], cwd, env);
  assert.equal(plain.status, 2);
  assert.equal(plain.stdout, '');
  assert.match(plain.stderr, /straddle-wizard which/);
  assert.doesNotMatch(plain.stderr, /sk_test_/);
});

test('unexpected inspection failures return a path-free execution error', () => {
  const env = { HOME: tempDir('secret-home') };
  const result = runDiscovery(['which', 'webhooks', '--json'], tempDir('which'), { ...env, FAULT_PATH: releaseDir(env) });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).error.code, 'execution_error');
  assert.doesNotMatch(result.stdout, /sk_test_|secret-home/);
});
