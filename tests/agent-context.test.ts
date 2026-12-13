import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ADD_CAPABILITIES } from '../src/add.ts';
import { buildAgentContext, inspectAgentBundle } from '../src/agent-context.ts';
import { loadLocalBundle, releaseDir } from '../src/bundle.ts';
import { PROGRAMS } from '../src/programs.ts';
import { WIZARD_VERSION } from '../src/version.ts';
import { tempDir, writeFiles } from './helpers.ts';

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

function writeBundle(root: string) {
  writeFiles(root, {
    'plugin.json': '{"version":"0.1.7"}',
    'skills/straddle-integrate/SKILL.md': '---\ndescription: Implement an approved plan.\nmetadata:\n  version: 0.1.0\n---\n',
    'skills/straddle-payment-review/SKILL.md': '---\nmetadata:\n  audit-area: payments\n---\n',
    'skills/future-skill/SKILL.md': '---\nname: future-skill\n---\nNever emit this private prompt.\n',
    'skills/list/SKILL.md': '---\nname: list\n---\n',
    'skills/another-skill/SKILL.md': '---\ndescription: "sk_test_hidden_12345 /private/local-path acct_12345678"\nmetadata:\n  version: "/private/local-path"\n  audit-area: signing\n---\n',
  });
}

test('unverified bundles do not invent skills or audit areas and disclose the download in recovery', () => {
  for (const group of [catalog.skills, catalog.audit_areas]) {
    assert.equal(group.status, 'unknown');
    assert.deepEqual(group.items, []);
    assert.deepEqual(group.recovery.argv, ['wizard', 'skill', 'list']);
    assert.match(group.recovery.note, /download.*release/i);
  }
});

test('the catalog uses declared audit areas, keeps missing fields unknown and does not copy skill prose or paths', () => {
  const bundle = tempDir('sensitive-bundle-path');
  writeBundle(bundle);
  const result = buildAgentContext(inspectAgentBundle({ STRADDLE_WIZARD_BUNDLE: bundle }));
  assert.equal(result.skills.status, 'available');
  const skills = new Map(result.skills.items.map(item => [item.name, item]));
  assert.equal(skills.get('straddle-integrate')?.version, '0.1.0');
  assert.equal(skills.get('straddle-integrate')?.route, 'integrate');
  assert.equal(skills.get('future-skill')?.description, 'unknown');
  assert.equal(skills.get('future-skill')?.version, 'unknown');
  assert.equal(skills.get('future-skill')?.route, 'unknown');
  assert.equal(skills.get('future-skill')?.audit_area, 'unknown');
  assert.deepEqual(skills.get('list')?.argv, ['wizard', 'skill', 'run', 'list']);
  assert.equal(result.audit_areas.status, 'available');
  assert.deepEqual(result.audit_areas.items.map(item => item.area), ['payments', 'signing']);
  const payments = result.audit_areas.items.find(item => item.area === 'payments')!;
  assert.deepEqual(payments.argv, ['wizard', 'audit', 'payments']);
  assert.ok(payments.flags.includes('--base') && !payments.flags.includes('--fix'));
  assert.ok(!result.audit_areas.items.find(item => item.area === 'signing')?.flags.includes('--base'));
  assert.doesNotMatch(JSON.stringify(result), /sensitive-bundle-path|sk_test_hidden|private prompt|local-path|acct_12345678/);
});

test('cache inspection tolerates absent, malformed, symlinked and modified releases without using the SQLite lock', () => {
  const env = { HOME: tempDir('cache-home') };
  const plugin = releaseDir(env);
  const record = join(dirname(plugin), 'release.json');
  const status = () => buildAgentContext(inspectAgentBundle(env)).skills.status;
  assert.equal(status(), 'unknown');
  mkdirSync(plugin, { recursive: true });
  writeBundle(plugin);
  writeFileSync(`${record}.sqlite`, 'not a SQLite database');
  writeFileSync(record, 'malformed{');
  assert.equal(status(), 'unknown');
  const check = loadLocalBundle(plugin);
  assert.ok(check.ok);
  writeFileSync(record, JSON.stringify({ version: '0.1.7', contentSha256: check.bundle.contentSha256 }));
  assert.equal(status(), 'available');
  writeFileSync(join(plugin, 'skills/future-skill/SKILL.md'), 'changed');
  assert.equal(status(), 'unknown');
  const other = { HOME: tempDir('symlinked-record') };
  writeBundle(releaseDir(other));
  symlinkSync(record, join(dirname(releaseDir(other)), 'release.json'));
  assert.equal(buildAgentContext(inspectAgentBundle(other)).skills.status, 'unknown');
});
