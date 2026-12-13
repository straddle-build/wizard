import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADD_CAPABILITIES } from '../src/add.ts';
import { buildAgentContext } from '../src/agent-context.ts';
import { PROGRAMS } from '../src/programs.ts';
import { WIZARD_VERSION } from '../src/version.ts';

const catalog = buildAgentContext();
const byId = new Map(catalog.actions.map(action => [action.id, action]));

test('the versioned catalog covers the public programs, direct tools and command aliases', () => {
  assert.equal(catalog.schema_version, 1);
  assert.equal(catalog.wizard_version, WIZARD_VERSION);
  assert.equal(byId.size, catalog.actions.length, 'action IDs must be unique');
  for (const action of catalog.actions) {
    assert.equal(action.argv[0], 'wizard', action.id);
    assert.ok(action.argv.every(arg => arg && !/\s/.test(arg)), action.id);
    assert.equal(action.supported, true, action.id);
    assert.ok(['available', 'unknown', 'guide_only'].includes(action.availability), action.id);
    assert.equal(action.json_supported, action.flags.includes('--json'), action.id);
    assert.ok(action.output && action.approval && action.title && action.summary, action.id);
    for (const field of ['inputs', 'flags', 'effects', 'prerequisites', 'next'] as const) {
      assert.ok(Array.isArray(action[field]), `${action.id}.${field}`);
    }
    for (const id of action.next) assert.ok(byId.has(id), `${action.id} points to ${id}`);
    if (action.interactive_only) {
      assert.ok(action.handoff, action.id);
      assert.equal(action.json_supported, false, action.id);
      assert.ok(!action.flags.includes('--ci'), action.id);
    }
  }
  for (const name of Object.keys(PROGRAMS)) {
    const program = byId.get(name)!;
    assert.deepEqual(program.argv, ['wizard', name]);
    assert.equal(program.interactive_only, true, name);
    assert.ok(program.effects.includes('project_read'), name);
    assert.notEqual(program.approval, 'none', name);
  }
  for (const cmd of ['resume', 'upgrade', 'log', 'summary', 'skill list', 'install', 'update', 'remove', 'mcp add', 'mcp remove', 'mcp tutorial', 'doctor', 'status', 'agent-context']) {
    assert.deepEqual(byId.get(cmd.replace(' ', '.'))?.argv, ['wizard', ...cmd.split(' ')]);
  }
  assert.deepEqual(byId.get('home')?.argv, ['wizard']);
  assert.deepEqual(byId.get('help')?.argv, ['wizard', '--help']);
  assert.ok(byId.get('help')?.aliases.some(argv => argv.join(' ') === 'wizard help'));
  assert.deepEqual(byId.get('version')?.argv, ['wizard', '--version']);
  assert.deepEqual(byId.get('skill.run')?.argv, ['wizard', 'skill', '<name>']);
  assert.deepEqual(byId.get('skill.run')?.aliases, [['wizard', 'skill', 'run', '<name>']]);
  assert.ok(byId.get('skill.run')?.inputs.some(input => input.name === 'name' && input.required));
  assert.deepEqual(byId.get('audit.area')?.argv, ['wizard', 'audit', '<area>']);
  assert.ok(!byId.get('audit.area')?.flags.includes('--fix'));
  assert.deepEqual(byId.get('audit.fix')?.argv, ['wizard', 'audit', '--fix']);
  assert.ok(byId.get('audit.fix')?.effects.includes('code_edit'));
  assert.ok(!byId.get('audit')?.effects.includes('code_edit'));
});

test('full integration, implementation and additive changes expose different prerequisites and approvals', () => {
  const integration = byId.get('integration')!;
  const integrate = byId.get('integrate')!;
  assert.match(integration.title, /full integration/i);
  assert.match(integration.summary, /plan.*build.*test.*Go Live/i);
  assert.doesNotMatch(integration.prerequisites.join(' '), /straddle-integration-plan/);
  assert.match(integrate.title, /implementation.*only/i);
  assert.match(integrate.prerequisites.join(' '), /approved straddle-integration-plan\.md/i);
  assert.deepEqual(integrate.recovery?.argv, ['wizard', 'plan']);
  assert.ok(!byId.get('plan')?.effects.includes('code_edit'));
  assert.ok(!byId.get('adopt')?.effects.includes('sandbox_write'));
  for (const capability of ADD_CAPABILITIES) {
    const action = byId.get(`add.${capability}`)!;
    assert.deepEqual(action.argv, ['wizard', 'add', capability]);
    assert.match(action.prerequisites.join(' '), /existing Straddle integration/i);
    assert.ok(action.effects.includes('sandbox_write'));
    assert.match(action.approval, /plan.*each Sandbox write/i);
  }
});

test('JSON support does not imply read-only, noninteractive approval or a headless journey', () => {
  for (const id of ['status', 'doctor', 'mcp.tutorial', 'skill.list', 'review', 'summary', 'upgrade.json', 'agent-context']) {
    assert.equal(byId.get(id)?.json_supported, true, id);
  }
  const review = byId.get('review')!;
  assert.deepEqual(review.argv, ['wizard', 'review', '--base', '<ref>']);
  assert.ok(review.flags.includes('--ci'));
  assert.ok(review.inputs.some(input => input.name === '--base' && input.required));
  assert.ok(review.effects.includes('report_write'));
  assert.ok(byId.get('summary')?.effects.includes('report_write'));
  assert.ok(byId.get('skill.list')?.effects.includes('plugin_download'));
  assert.ok(byId.get('doctor')?.effects.includes('account_read'));
  assert.ok(byId.get('mcp.tutorial')?.effects.includes('account_read'));
  assert.ok(byId.get('mcp.remove')?.flags.includes('--dry-run'));
  assert.equal(byId.get('upgrade')?.interactive_only, true);
  const check = byId.get('upgrade.json')!;
  assert.deepEqual(check.argv, ['wizard', 'upgrade', '--json']);
  assert.ok(check.effects.includes('project_read') && !check.effects.includes('code_edit'));
  assert.ok(!check.flags.includes('--client') && !check.flags.includes('--yes'));
  assert.deepEqual(byId.get('agent-context')?.effects, []);
});
