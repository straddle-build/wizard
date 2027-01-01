import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../src/add.ts';
import { buildAgentContext, inspectAgentBundle } from '../src/agent-context.ts';
import { loadLocalBundle, releaseDir } from '../src/bundle.ts';
import { PLAYBOOKS } from '../src/playbooks.ts';
import { PROGRAMS } from '../src/programs.ts';
import { WIZARD_VERSION } from '../src/version.ts';
import { fakeClients, runDiscovery, tempDir, writeFiles } from './helpers.ts';

const integrationClients = ['claude', 'codex', 'cursor', 'opencode', 'pi', 'omp', 'antigravity'];
const catalog = buildAgentContext();
const byId = new Map(catalog.actions.map(action => [action.id, action]));
const choices = (entry: { inputs: readonly { name: string; choices?: readonly string[] }[] }, flag: string) =>
  entry.inputs.find(input => input.name === flag)?.choices;

test('the versioned catalog covers the public programs, direct tools and command aliases', () => {
  assert.equal(catalog.schema_version, 1);
  assert.equal(catalog.wizard_version, WIZARD_VERSION);
  assert.equal(byId.size, catalog.actions.length, 'action IDs must be unique');
  for (const action of catalog.actions) {
    assert.equal(action.argv[0], 'straddle-wizard', action.id);
    assert.ok(action.argv.every(arg => arg && !/\s/.test(arg)), action.id);
    assert.equal(action.supported, true, action.id);
    assert.ok(['available', 'unknown', 'guide_only'].includes(action.availability), action.id);
    assert.equal(action.json_supported, action.flags.includes('--json'), action.id);
    assert.ok(action.output && action.approval && action.title && action.summary, action.id);
    for (const field of ['inputs', 'flags', 'effects', 'prerequisites', 'next'] as const) {
      assert.ok(Array.isArray(action[field]), `${action.id}.${field}`);
    }
    for (const id of action.next) assert.ok(byId.has(id), `${action.id} points to ${id}`);
    assert.ok(action.flags.includes('--plain'), action.id);
    for (const flag of ['--dir', '--bundle', '--exclude', '--client', '--mode', '--base']) {
      assert.equal(action.inputs.some(input => input.name === flag), action.flags.includes(flag), `${action.id} ${flag}`);
    }
    if (action.interactive_only) {
      assert.ok(action.handoff, action.id);
      assert.ok(!action.flags.includes('--ci'), action.id);
    }
  }
  for (const name of Object.keys(PROGRAMS)) {
    const program = byId.get(name)!;
    assert.deepEqual(program.argv, ['straddle-wizard', name]);
    assert.equal(program.interactive_only, true, name);
    assert.ok(program.effects.includes('project_read'), name);
    assert.notEqual(program.approval, 'none', name);
  }
  for (const cmd of ['resume', 'upgrade', 'log', 'summary', 'skill list', 'install', 'update', 'remove', 'mcp add', 'mcp remove', 'mcp tutorial', 'doctor', 'status', 'agent-context']) {
    assert.deepEqual(byId.get(cmd.replace(' ', '.'))?.argv, ['straddle-wizard', ...cmd.split(' ')]);
  }
  assert.deepEqual(byId.get('home')?.argv, ['straddle-wizard']);
  assert.deepEqual(byId.get('home')?.effects, ['release_lookup', 'plugin_download', 'cache_write']);
  assert.deepEqual(byId.get('home')?.prerequisites, ['Interactive terminal']);
  assert.ok(!byId.get('home')?.flags.includes('--dir'));
  assert.deepEqual(byId.get('help')?.argv, ['straddle-wizard', '--help']);
  assert.ok(byId.get('help')?.aliases.some(argv => argv.join(' ') === 'straddle-wizard help'));
  assert.deepEqual(byId.get('version')?.argv, ['straddle-wizard', '--version']);
  const which = byId.get('which')!;
  assert.deepEqual(which.argv, ['straddle-wizard', 'which', '<query>']);
  assert.ok(which.inputs.some(input => input.name === 'query' && input.required));
  assert.deepEqual(which.effects, []);
  assert.equal(which.approval, 'none');
  assert.deepEqual(byId.get('skill.run')?.argv, ['straddle-wizard', 'skill', '<name>']);
  assert.deepEqual(byId.get('skill.run')?.aliases, [['straddle-wizard', 'skill', 'run', '<name>']]);
  assert.ok(byId.get('skill.run')?.inputs.some(input => input.name === 'name' && input.required));
  assert.deepEqual(byId.get('audit.area')?.argv, ['straddle-wizard', 'audit', '<area>']);
  assert.ok(!byId.get('audit.area')?.flags.includes('--fix'));
  for (const id of ['skill.run', 'audit.area']) {
    const action = byId.get(id)!;
    assert.ok(action.inputs.some(input => input.name === '--base' && !input.required), id);
    assert.deepEqual(choices(action, '--client'), integrationClients, id);
    assert.deepEqual(choices(action, '--mode'), ['auto', 'manual'], id);
    assert.match(action.summary, /only .*review.*--base.*Claude Code or Codex in Auto mode/i);
  }
  assert.deepEqual(byId.get('audit.fix')?.argv, ['straddle-wizard', 'audit', '--fix']);
  assert.ok(byId.get('audit.fix')?.effects.includes('code_edit'));
  assert.ok(byId.get('audit.fix')?.effects.includes('sandbox_write'));
  assert.ok(!byId.get('audit.fix')?.effects.includes('plan_write'));
  assert.match(byId.get('audit.fix')!.approval, /approve.*sandbox write/i);
  assert.ok(!byId.get('audit')?.effects.includes('code_edit'));
});

test('full integration, implementation and additive changes expose different prerequisites and approvals', () => {
  const integration = byId.get('integration')!;
  const integrate = byId.get('integrate')!;
  assert.deepEqual(choices(integration, '--client'), integrationClients);
  assert.match(integration.handoff!, /--mode manual without --client/);
  for (const id of ['install', 'update', 'remove']) {
    assert.deepEqual(choices(byId.get(id)!, '--client'), ['claude', 'codex', 'cursor', 'antigravity']);
  }
  assert.match(integration.title, /full integration/i);
  assert.match(integration.summary, /plan.*build.*test.*Go Live/i);
  assert.doesNotMatch(integration.prerequisites.join(' '), /straddle-integration-plan/);
  assert.match(integrate.title, /implementation.*only/i);
  assert.match(integrate.prerequisites.join(' '), /approved straddle-integration-plan\.md/i);
  assert.deepEqual(integrate.recovery?.argv, ['straddle-wizard', 'plan']);
  assert.ok(!byId.get('plan')?.effects.includes('code_edit'));
  assert.ok(!byId.get('adopt')?.effects.includes('sandbox_write'));
  for (const capability of ADD_CAPABILITIES) {
    const action = byId.get(`add.${capability}`)!;
    assert.deepEqual(action.argv, ['straddle-wizard', 'add', capability]);
    assert.deepEqual(action.aliases, ADD_CAPABILITY_SPECS[capability].aliases.map(alias => ['straddle-wizard', 'add', alias]));
    assert.match(action.prerequisites.join(' '), /existing Straddle integration/i);
    assert.ok(action.effects.includes('sandbox_write'));
    assert.match(action.approval, /plan.*each Sandbox write/i);
  }
});

test('Quickstart runs from the current folder with its own approval and writes no run record', () => {
  const quickstart = byId.get('quickstart')!;
  assert.deepEqual(quickstart.argv, ['straddle-wizard', 'quickstart']);
  assert.deepEqual(quickstart.aliases, [['straddle-wizard', 'skill', 'straddle-quickstart'], ['straddle-wizard', 'skill', 'run', 'straddle-quickstart']]);
  assert.equal(quickstart.interactive_only, true);
  for (const flag of ['--dir', '--exclude', '--json']) assert.ok(!quickstart.flags.includes(flag), flag);
  for (const effect of ['client_check', 'client_configuration', 'folder_create', 'optional_git_branch', 'credential_save', 'sandbox_write', 'optional_folder_delete']) assert.ok(quickstart.effects.includes(effect), effect);
  for (const effect of ['run_record_write', 'project_read', 'optional_transcript_read', 'optional_browser_open', 'code_edit']) assert.ok(!quickstart.effects.includes(effect), effect);
  assert.match(quickstart.approval, /before anything is created.*each Sandbox write.*never changes Sandbox data/);
  assert.doesNotMatch([quickstart.title, quickstart.summary, quickstart.approval, quickstart.handoff].join(' '), /\b(destination|isolated|disposable|worktree)\b/i);
});

test('JSON support does not imply read-only, noninteractive approval or a headless journey', () => {
  const jsonActions = catalog.actions.filter(action => action.json_supported).map(action => action.id);
  assert.deepEqual(new Set(jsonActions), new Set([
    'status', 'doctor', 'mcp.tutorial', 'skill.list', 'review', 'summary', 'upgrade.json', 'agent-context', 'which',
    'playbook.list', ...PLAYBOOKS.map(guide => guide.id), 'reconcile',
  ]));
  const review = byId.get('review')!;
  assert.deepEqual(review.argv, ['straddle-wizard', 'review', '--base', '<ref>']);
  assert.ok(review.flags.includes('--ci'));
  assert.ok(review.inputs.some(input => input.name === '--base' && input.required));
  assert.deepEqual(choices(review, '--client'), ['claude', 'codex']);
  assert.deepEqual(choices(review, '--mode'), ['auto']);
  for (const effect of ['review_scope_write', 'agent_session', 'transcript_read', 'report_write']) assert.ok(review.effects.includes(effect), effect);
  assert.ok(byId.get('summary')?.effects.includes('report_write'));
  assert.ok(byId.get('skill.list')?.effects.includes('plugin_download'));
  for (const id of ['install', 'update']) {
    assert.ok(byId.get(id)?.effects.includes('plugin_download'), id);
    assert.match(byId.get(id)!.approval, /plugin download.*client changes/i, id);
  }
  assert.ok(!byId.get('remove')?.effects.includes('plugin_download'));
  assert.doesNotMatch(byId.get('remove')!.approval, /download/i);
  assert.ok(byId.get('doctor')?.effects.includes('account_read'));
  assert.ok(byId.get('mcp.tutorial')?.effects.includes('account_read'));
  assert.ok(byId.get('mcp.remove')?.flags.includes('--dry-run'));
  assert.equal(byId.get('upgrade')?.interactive_only, true);
  const check = byId.get('upgrade.json')!;
  assert.deepEqual(check.argv, ['straddle-wizard', 'upgrade', '--json']);
  assert.ok(check.effects.includes('project_read') && !check.effects.includes('code_edit'));
  assert.ok(!check.flags.includes('--client') && !check.flags.includes('--yes'));
  assert.deepEqual(byId.get('agent-context')?.effects, []);
});

test('Ask discloses a local agent session but needs no project, account or interactive handoff', () => {
  const ask = byId.get('ask')!;
  assert.deepEqual(ask.argv, ['straddle-wizard', 'ask', '<question>']);
  assert.deepEqual(ask.aliases, [['straddle-wizard', 'skill', 'straddle-ask'], ['straddle-wizard', 'skill', 'run', 'straddle-ask']]);
  assert.deepEqual(ask.flags, ['--client', '--bundle', '--plain', '--yes']);
  assert.deepEqual(choices(ask, '--client'), ['claude', 'codex']);
  assert.ok(ask.inputs.some(input => input.name === 'question' && input.required));
  assert.deepEqual(ask.effects, ['client_check', 'preference_write', 'release_lookup', 'plugin_download', 'cache_write', 'agent_session']);
  assert.match(ask.approval, /prevents edits.*no Straddle credentials or API tools.*read local files.*saved Straddle CLI credentials/);
  assert.equal(ask.handoff, null);
  assert.equal(ask.output, 'text');
  assert.match(ask.approval, /download.*--yes/);
  assert.deepEqual(ask.recovery?.argv, ['straddle-wizard', 'doctor']);
});

function writeBundle(root: string) {
  writeFiles(root, {
    'plugin.json': '{"version":"0.1.7"}',
    'skills/straddle-integrate/SKILL.md': '---\ndescription: Implement an approved plan.\nmetadata:\n  version: 0.1.0\n---\n',
    'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n',
    'skills/straddle-payment-review/SKILL.md': '---\nmetadata:\n  audit-area: payments\n---\n',
    'skills/future-skill/SKILL.md': '---\nname: future-skill\n---\nNever emit this private prompt.\n',
    'skills/list/SKILL.md': '---\nname: list\n---\n',
    'skills/123e4567-e89b-12d3-a456-426614174000/SKILL.md': '---\nmetadata:\n  audit-area: private-account\n---\n',
    'skills/custom/SKILL.md': '---\nmetadata:\n  audit-area: "123e4567-e89b-12d3-a456-426614174000"\n---\n',
    'skills/another-skill/SKILL.md': '---\ndescription: "sk_test_hidden_12345 /private/local-path acct_12345678"\nmetadata:\n  version: "/private/local-path"\n  audit-area: signing\n---\n',
  });
}

test('unverified bundles do not invent skills or audit areas and disclose the download in recovery', () => {
  for (const group of [catalog.skills, catalog.audit_areas]) {
    assert.equal(group.status, 'unknown');
    assert.deepEqual(group.items, []);
    assert.deepEqual(group.recovery.argv, ['straddle-wizard', 'skill', 'list']);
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
  const ask = skills.get('straddle-ask')!;
  assert.equal(ask.route, 'ask');
  assert.deepEqual(ask.flags, byId.get('ask')!.flags);
  assert.deepEqual(ask.inputs, byId.get('ask')!.inputs);
  assert.equal(skills.get('future-skill')?.description, 'unknown');
  assert.equal(skills.get('future-skill')?.version, 'unknown');
  assert.equal(skills.get('future-skill')?.route, 'unknown');
  assert.equal(skills.get('future-skill')?.audit_area, 'unknown');
  assert.deepEqual(skills.get('list')?.argv, ['straddle-wizard', 'skill', 'run', 'list']);
  assert.equal(result.audit_areas.status, 'available');
  assert.deepEqual(result.audit_areas.items.map(item => item.area), ['payments', 'signing']);
  const payments = result.audit_areas.items.find(item => item.area === 'payments')!;
  const signing = result.audit_areas.items.find(item => item.area === 'signing')!;
  assert.deepEqual(payments.argv, ['straddle-wizard', 'audit', 'payments']);
  assert.ok(payments.flags.includes('--base') && !payments.flags.includes('--fix'));
  assert.ok(!signing.flags.includes('--base'));
  for (const entry of [payments, skills.get('straddle-payment-review')!]) {
    assert.deepEqual(choices(entry, '--client'), ['claude', 'codex'], entry.argv.join(' '));
    assert.deepEqual(choices(entry, '--mode'), ['auto'], entry.argv.join(' '));
    assert.ok(entry.inputs.some(input => input.name === '--base' && !input.required), entry.argv.join(' '));
  }
  for (const entry of [signing, skills.get('straddle-integrate')!]) {
    assert.deepEqual(choices(entry, '--client'), integrationClients, entry.argv.join(' '));
    assert.deepEqual(choices(entry, '--mode'), ['auto', 'manual'], entry.argv.join(' '));
  }
  for (const entry of [...result.skills.items, ...result.audit_areas.items]) {
    for (const flag of ['--dir', '--bundle', '--exclude', '--client', '--mode', '--base']) {
      assert.equal(entry.inputs.some(input => input.name === flag), entry.flags.includes(flag), `${entry.argv.join(' ')} ${flag}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(result), /sensitive-bundle-path|sk_test_hidden|private prompt|local-path|acct_12345678|123e4567-e89b/);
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

test('discovery works offline in an empty directory and never inspects even a poisoned project or starts a client', () => {
  const cwd = tempDir('private-project-token');
  const home = tempDir('private-home-token');
  const empty = runDiscovery(['agent-context', '--json'], cwd, { HOME: home });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stderr, '');
  assert.deepEqual(JSON.parse(empty.stdout), catalog);
  assert.match(empty.stdout, /^\{\n  "schema_version": 1,/);
  assert.deepEqual(readdirSync(cwd), []);
  assert.deepEqual(readdirSync(home), []);
  assert.doesNotMatch(empty.stdout, /private-project-token|private-home-token|sk_test_secret|private-account|\x1b|\\u001b/i);

  const clients = fakeClients('ready');
  const cache = dirname(releaseDir(clients.env));
  writeFiles(cache, { 'release.json.sqlite': 'not a SQLite database' });
  writeFiles(cwd, {
    'package.json': 'poisoned package',
    '.straddle-wizard/receipt.json': '{"account":"acct_private","prompt":"private prompt"}',
  });
  const result = runDiscovery(['--json', 'agent-context', '--plain'], cwd, clients.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, empty.stdout);
  assert.deepEqual(clients.calls(), []);
  assert.deepEqual(readdirSync(cache), ['release.json.sqlite']);
});

test('offline discovery preserves the wrapper on actions, aliases, recoveries and bundle routes', () => {
  const cwd = tempDir('wrapped-discovery');
  const bundle = tempDir('wrapped-bundle');
  writeBundle(bundle);
  const env = { HOME: tempDir('wrapped-home'), STRADDLE_WIZARD_COMMAND: 'straddle wizard' };
  const json = runDiscovery(['agent-context', '--json', '--bundle', bundle], cwd, env, [bundle]);
  assert.equal(json.status, 0, json.stderr);
  const { actions, skills, audit_areas }: typeof catalog = JSON.parse(json.stdout);
  const check = (argv: readonly string[]) => {
    assert.deepEqual(argv.slice(0, 2), ['straddle', 'wizard']);
    assert.ok(argv.every(arg => arg && !/\s/.test(arg)));
  };
  for (const action of actions) {
    check(action.argv);
    action.aliases.forEach(check);
    if (action.recovery) check(action.recovery.argv);
  }
  for (const group of [skills, audit_areas]) {
    check(group.recovery.argv);
    for (const item of group.items) check(item.argv);
  }
  assert.deepEqual(actions.find(a => a.id === 'playbook.returns')?.argv, ['straddle', 'wizard', 'playbook', 'returns']);
  assert.match(actions.find(a => a.id === 'companion')!.handoff!, /Run straddle wizard /);
  const plain = runDiscovery(['agent-context'], cwd, env);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /straddle wizard integration.*straddle wizard integrate/);
  assert.match(plain.stdout, /straddle wizard agent-context --json/);
});

test('a local bundle takes precedence over the cache without exposing the path or opening SQLite', () => {
  const cwd = tempDir('private-project-token');
  const env = { HOME: tempDir('private-home-token') };
  const plugin = releaseDir(env);
  writeBundle(plugin);
  const check = loadLocalBundle(plugin);
  assert.ok(check.ok);
  const record = join(dirname(plugin), 'release.json');
  writeFileSync(record, JSON.stringify({ version: '0.1.7', contentSha256: check.bundle.contentSha256 }));
  writeFileSync(`${record}.sqlite`, 'poisoned lock');
  const cached = runDiscovery(['agent-context', '--json'], cwd, env);
  assert.equal(cached.status, 0, cached.stderr);
  assert.equal(JSON.parse(cached.stdout).skills.status, 'available');
  assert.equal(cached.stderr, '');
  assert.doesNotMatch(cached.stdout, /private-home-token|private-project-token|private prompt|sk_test_|local-path|acct_123|\x1b|\\u001b/i);
  assert.deepEqual(readdirSync(cwd), []);
  writeFileSync(record, 'corrupted');
  const damaged = runDiscovery(['agent-context', '--json'], cwd, env);
  assert.equal(damaged.status, 0, damaged.stderr);
  assert.deepEqual(JSON.parse(damaged.stdout), catalog);

  const bundle = tempDir('explicit-bundle-token');
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.1"}', 'skills/other/SKILL.md': '# Another skill' });
  const local = runDiscovery(['agent-context', '--bundle', bundle, '--json'], cwd, { ...env, STRADDLE_WIZARD_BUNDLE: plugin }, [bundle]);
  assert.equal(local.status, 0, local.stderr);
  const context = JSON.parse(local.stdout);
  assert.deepEqual(context.skills.items.map(item => item.name), ['other']);
  assert.equal(context.audit_areas.status, 'unknown');
  assert.doesNotMatch(local.stdout, /explicit-bundle-token|private-home-token/);
});

test('discovery rejects bad arguments as one sanitized JSON error on stdout', () => {
  const cwd = tempDir('sensitive-project');
  const env = { HOME: tempDir('sensitive-home') };
  const secret = 'sk_test_private_input_123';
  for (const args of [
    ['--unknown-' + secret], [secret, '\x1b[31m'], ['--dir', cwd], ['--bundle', join(env.HOME, secret)], ['--bundle', ' '],
    ['--client', secret], ['--mode', secret], ['--exclude', secret], ['--base', secret],
    ['--ci'], ['--fix'], ['--dry-run'], ['--preview'], ['--yes'], ['--bundle'],
  ]) {
    const result = runDiscovery(['agent-context', '--json', ...args], cwd, env, [env.HOME]);
    assert.equal(result.status, 2, `${args[0]}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /sk_test_|sensitive-project|sensitive-home|\x1b|\\u001b/i);
    const error = JSON.parse(result.stdout);
    assert.equal(error.schema_version, 1);
    assert.equal(error.ok, false);
    assert.ok(['invalid_arguments', 'unsupported_option'].includes(error.error.code));
    assert.ok(error.error.message);
    if (error.error.code === 'unsupported_option') assert.match(error.error.message, /straddle-wizard agent-context/);
  }
});

test('--help and --version take precedence over --json on discovery and playbook routes', () => {
  const cwd = tempDir('help-precedence');
  const env = { HOME: tempDir('help-precedence-home') };
  for (const args of [
    ['agent-context', '--json', '--help'],
    ['agent-context', '--json', '-h'],
    ['which', '--json', '--help'],
    ['playbook', '--json', '--help'],
  ]) {
    const result = runDiscovery(args, cwd, env);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Straddle Wizard /);
  }
  for (const args of [
    ['agent-context', '--json', '--version'],
    ['which', '--json', '--version'],
    ['playbook', '--json', '--version'],
  ]) {
    const result = runDiscovery(args, cwd, env);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
  }
});

test('an unexpected discovery failure returns a path-free execution error', () => {
  const env = { HOME: tempDir('private-home-token') };
  const result = runDiscovery(['agent-context', '--json'], tempDir('fault'), { ...env, FAULT_PATH: releaseDir(env) });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).error.code, 'execution_error');
  assert.doesNotMatch(result.stdout, /sk_test_|private-home-token/);
  const plain = runDiscovery(['agent-context'], tempDir('fault'), { ...env, FAULT_PATH: releaseDir(env) });
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, '');
  assert.match(plain.stderr, /could not describe/i);
  assert.doesNotMatch(plain.stderr, /sk_test_|private-home-token/);
});

test('discovery lists every playbook and alias as an offline guide, not an executable investigation', () => {
  const result = runDiscovery(['agent-context', '--json'], tempDir('guides'), { HOME: tempDir('guides-home') });
  assert.equal(result.status, 0, result.stderr);
  const { actions }: typeof catalog = JSON.parse(result.stdout);
  const routes = new Map(actions.map(action => [action.id, action]));
  for (const id of ['home', 'agent-context']) assert.ok(routes.get(id)?.next.includes('playbook.list'), id);
  const list = routes.get('playbook.list')!;
  assert.deepEqual(list.argv, ['straddle-wizard', 'playbook', 'list']);
  assert.deepEqual(list.next, PLAYBOOKS.map(guide => guide.id));
  for (const guide of PLAYBOOKS) {
    const action = routes.get(guide.id)!;
    assert.equal(action.title, guide.title);
    assert.equal(action.summary, guide.summary);
    assert.deepEqual(action.argv, guide.argv);
    assert.deepEqual(action.aliases, guide.aliases.map(alias => ['straddle-wizard', 'playbook', alias]));
    assert.deepEqual(action.next, ['playbook.list']);
  }
  for (const id of [list.id, ...list.next]) {
    const action = routes.get(id)!;
    assert.equal(action.availability, 'guide_only', id);
    assert.equal(action.output, 'guide', id);
    assert.deepEqual(action.flags, ['--json', '--plain'], id);
    assert.deepEqual(action.effects, [], id);
    assert.deepEqual(action.prerequisites, [], id);
    assert.equal(action.approval, 'none', id);
    assert.equal(action.interactive_only, false, id);
  }
});

test('the live payment read advertises its environments, target and filters separately from offline playbooks', () => {
  const action = byId.get('investigate.live')!;
  assert.deepEqual(action.argv, ['straddle-wizard', 'investigate']);
  assert.equal(action.interactive_only, true);
  assert.deepEqual(action.flags, ['--plain', '--env', '--account', '--integration-type', '--limit', '--external-id', '--customer-id', '--payment-status', '--payment-type']);
  for (const flag of action.flags.slice(1)) assert.ok(action.inputs.some(input => input.name === flag && !input.required), flag);
  assert.deepEqual(choices(action, 'target'), ['charge', 'payout', 'payments']);
  assert.deepEqual(choices(action, '--env'), ['sandbox', 'production']);
  assert.deepEqual(choices(action, '--integration-type'), ['direct', 'saas', 'marketplace']);
  assert.deepEqual(choices(action, '--payment-type'), ['charge', 'payout']);
  assert.ok(choices(action, '--payment-status')?.includes('failed'));
  assert.deepEqual(action.effects, ['cli_check', 'account_read']);
  assert.match(action.approval, /preview.*Sandbox or Production.*account.*Cancel.*default.*--yes is not accepted/i);
  assert.match(action.handoff!, /terminal/i);
  assert.ok(!byId.get('playbook.list')!.next.includes(action.id));
});

test('reconcile advertises its local reads and the refresh that writes them, apart from the guide of the same name', () => {
  const action = byId.get('reconcile')!;
  assert.deepEqual(action.argv, ['straddle-wizard', 'reconcile']);
  for (const flag of ['--funding-event', '--outstanding', '--db', '--dry-run', '--env', '--account', '--integration-type', '--json']) {
    assert.ok(action.flags.includes(flag), flag);
  }
  assert.deepEqual(action.effects, ['cli_check', 'local_store_read', 'optional_account_read', 'optional_local_store_write']);
  assert.equal(action.interactive_only, true);
  assert.equal(action.json_supported, true);
  assert.match(action.handoff!, /reconcile in a terminal.*--dry-run/);
  assert.match(action.approval, /writes the local store and needs its own preview and approval.*Cancel.*default.*--yes is not accepted/);
  assert.equal(byId.get('playbook.reconcile-payments')!.availability, 'guide_only');
});

test('the plain summary explains scope and the JSON catalog covers every public route', () => {
  const cwd = tempDir('plain');
  const env = { HOME: tempDir('plain-home') };
  const plain = runDiscovery(['agent-context'], cwd, env);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /integration.*integrate/s);
  assert.match(plain.stdout, /agent-context --json/);
  assert.doesNotMatch(plain.stdout, /\x1b|\{\"schema_version\"/);
  const help = runDiscovery(['--help'], cwd, env);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /straddle-wizard agent-context \[--json\]/);
  const json = runDiscovery(['agent-context', '--json'], cwd, env);
  assert.equal(json.status, 0, json.stderr);
  const { actions }: typeof catalog = JSON.parse(json.stdout);
  const commands = new Set(actions.map(action => action.argv.slice(1).join(' ')));
  for (const name of Object.keys(PROGRAMS)) assert.ok(commands.has(name), name);
  for (const slug of ADD_CAPABILITIES) assert.ok(commands.has(`add ${slug}`), slug);
  const prefix = help.stdout.match(/^  (\S+) agent-context \[--json\]/m)![1];
  for (const line of help.stdout.split('\n').filter(line => line.startsWith(`  ${prefix}`))) {
    const usage = line.trim().split(/ {2,}/)[0]!.slice(prefix.length).trim();
    for (const form of usage.split(' | ')) {
      const route = form.replace(/ \[.*/, '');
      const routes = route === 'playbook <name>' ? PLAYBOOKS.map(guide => `playbook ${guide.slug}`) : [route];
      for (const concrete of routes) assert.ok(commands.has(concrete), `Missing catalog route for ${concrete}`);
    }
  }
});
