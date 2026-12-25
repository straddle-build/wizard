import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { agentPreferencePath, loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { CLIENT_NAMES, PLUGIN_LOAD_MODE, type ClientName } from '../src/clients.ts';
import { start } from '../src/journey.ts';
import { approvalHash } from '../src/progress.ts';
import { Prompter } from '../src/ui.ts';
import { SKILLS_PLUGIN_VERSION, bundleWithoutReview, fakeClaude, nextRepo, readReceipt, runWizard, tempDir } from './helpers.ts';

const CONFIGURED = { STRADDLE_API_KEY: 'sk_test_value_in_test_env', STRADDLE_ENVIRONMENT: 'sandbox' };
const PLAN_CHOICES = ['1', '1', '3'];

function installCodexPlugin(home: string) {
  cpSync(bundleWithoutReview(), join(home, '.codex/plugins/cache/straddle/straddle', SKILLS_PLUGIN_VERSION), { recursive: true });
}

function fakePair(opts: { claudeLoggedIn?: boolean; codexLoggedIn?: boolean } = {}) {
  const { claudeLoggedIn = true, codexLoggedIn = true } = opts;
  const bin = tempDir('pair-bin');
  const log = join(tempDir('pair-log'), 'launches.jsonl');

  const claudeScript = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args.join(' ');
if (cmd === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }
if (cmd === 'auth status --json') { console.log(JSON.stringify({ loggedIn: ${claudeLoggedIn} })); process.exit(${claudeLoggedIn ? 0 : 1}); }
if (cmd === 'plugin list --json') {
  console.log(JSON.stringify([{ id: 'straddle@straddle', version: ${JSON.stringify(SKILLS_PLUGIN_VERSION)}, enabled: true, installPath: process.env.STRADDLE_WIZARD_BUNDLE }]));
  process.exit(0);
}
if (cmd === 'plugin marketplace list --json') {
  console.log(JSON.stringify([{ name: 'straddle', installLocation: process.env.STRADDLE_WIZARD_BUNDLE }]));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ client: 'claude', args }) + '\\n');
process.exit(0);
`;

  const codexScript = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args.join(' ');
if (cmd === '--version') { console.log('codex-cli 0.156.1'); process.exit(0); }
if (cmd === 'login status') { console.log(${codexLoggedIn ? "'Logged in'" : "'Not logged in'"}); process.exit(${codexLoggedIn ? 0 : 1}); }
if (cmd === 'plugin list --json') {
  console.log(JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', enabled: true, version: ${JSON.stringify(SKILLS_PLUGIN_VERSION)} }] }));
  process.exit(0);
}
if (cmd === 'plugin marketplace list --json') { console.log('{"marketplaces":[]}'); process.exit(0); }
if (cmd === 'mcp list --json') { console.log('[]'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ client: 'codex', args }) + '\\n');
process.exit(0);
`;

  const claudeFile = join(bin, 'claude');
  const codexFile = join(bin, 'codex');
  writeFileSync(claudeFile, claudeScript, { mode: 0o755 });
  chmodSync(claudeFile, 0o755);
  writeFileSync(codexFile, codexScript, { mode: 0o755 });
  chmodSync(codexFile, 0o755);

  return {
    bin,
    launches: () => existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { client: string; args: string[] })
      : [],
  };
}

function fakeCodexOnly() {
  const bin = tempDir('codex-only-bin');
  const log = join(tempDir('codex-only-log'), 'launches.jsonl');
  const codexFile = join(bin, 'codex');
  writeFileSync(codexFile, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args.join(' ');
if (cmd === '--version') { console.log('codex-cli 0.156.1'); process.exit(0); }
if (cmd === 'login status') { console.log('Logged in'); process.exit(0); }
if (cmd === 'plugin list --json') {
  console.log(JSON.stringify({
    marketplaces: [{
      name: 'straddle',
      plugins: [{ id: 'straddle@straddle', name: 'straddle', installed: true, enabled: true, version: ${JSON.stringify(SKILLS_PLUGIN_VERSION)}, path: process.env.STRADDLE_WIZARD_BUNDLE }],
    }],
  }));
  process.exit(0);
}
if (cmd === 'mcp list --json') { console.log('[]'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ client: 'codex', args }) + '\\n');
process.exit(0);
`, { mode: 0o755 });
  chmodSync(codexFile, 0o755);
  return {
    bin,
    launches: () => existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { client: string; args: string[] })
      : [],
  };
}

function interactiveIo(answers: string[]) {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  let printed = '';
  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 100,
    rows: 30,
    write: (chunk: string | Uint8Array) => {
      printed += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    },
  });
  input.end(`${answers.join('\n')}\n`);
  return { io: new Prompter(input, output, true), output: () => printed };
}

test('saved Codex preference launches Plan with Codex without an agent prompt when both agents are ready', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-pref-home');
  const xdg = tempDir('journey-pref-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  saveAgentPreference(env, 'codex');

  installCodexPlugin(home);
  const first = await runWizard(['plan', '--mode', 'auto'], { cwd: repo, env, input: [...PLAN_CHOICES, '1', '2'] });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.doesNotMatch(first.stdout, /Where do you want to work\?/);
  assert.equal(readReceipt(repo).client, 'codex');
  assert.deepEqual(pair.launches().map(call => call.client), ['codex']);
  assert.equal(loadAgentPreference(env), 'codex');

  // Resume in manual mode so the preference change updates the handoff without starting a second session.
  saveAgentPreference(env, 'claude');
  const resumed = await runWizard(['resume', '--mode', 'manual'], { cwd: repo, env, input: ['1', '2'] });
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.doesNotMatch(resumed.stdout, /Where do you want to work\?/);
  assert.equal(readReceipt(repo).client, 'claude');
  assert.equal(loadAgentPreference(env), 'claude');
  assert.deepEqual(pair.launches().map(call => call.client), ['codex']);
});

test('--client overrides saved preference for that run only without changing preferences.json', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-flag-home');
  const xdg = tempDir('journey-flag-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  saveAgentPreference(env, 'codex');

  const r = await runWizard(['plan', '--client', 'claude', '--mode', 'manual'], {
    cwd: repo, env, input: [...PLAN_CHOICES, '2'],
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /Where do you want to work\?/);
  assert.equal(readReceipt(repo).client, 'claude');
  assert.equal(loadAgentPreference(env), 'codex');
});

test('launching agent wins for that session without saving, and clean env falls back to saved preference', async () => {
  const home = tempDir('journey-launcher-home');
  const xdg = tempDir('journey-launcher-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  const baseEnv: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  saveAgentPreference(baseEnv, 'claude');
  installCodexPlugin(home);

  // With CODEX_THREAD_ID set: Codex wins for this run and saved preference remains Claude Code.
  const repoWithLauncher = nextRepo();
  const launched = await runWizard(['plan', '--mode', 'manual'], {
    cwd: repoWithLauncher,
    env: { ...baseEnv, CODEX_THREAD_ID: 'thread-from-codex' },
    input: [...PLAN_CHOICES, '2'],
  });
  assert.equal(launched.code, 0, launched.stdout + launched.stderr);
  assert.doesNotMatch(launched.stdout, /Where do you want to work\?/);
  assert.equal(readReceipt(repoWithLauncher).client, 'codex');
  assert.equal(loadAgentPreference(baseEnv), 'claude');

  // With launcher unset: saved preference Claude Code is used.
  const repoWithoutLauncher = nextRepo();
  const clean = await runWizard(['plan', '--mode', 'manual'], {
    cwd: repoWithoutLauncher,
    env: baseEnv,
    input: [...PLAN_CHOICES, '2'],
  });
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assert.doesNotMatch(clean.stdout, /Where do you want to work\?/);
  assert.equal(readReceipt(repoWithoutLauncher).client, 'claude');
});

// Every supported agent, installed and signed in, recording each session it is asked to start.
function readyAgents() {
  const bin = tempDir('ready-agents-bin');
  const log = join(tempDir('ready-agents-log'), 'launches.log');
  for (const name of ['claude', 'codex', 'cursor-agent', 'opencode', 'pi', 'omp', 'agy']) {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh
case "$*" in
  --version) echo '2.1.347';;
  'auth status --json') echo '{"loggedIn":true}';;
  'status --format json') echo 'Logged in as dev@example.com';;
  models|--list-models) echo 'anthropic/claude-opus';;
  'login status'|'login --status') ;;
  *straddle-plan*) echo '${name}' >> '${log}';;
  *) echo '[]';;
esac
`);
    chmodSync(file, 0o755);
  }
  return { bin, launches: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

const LAUNCHERS: Record<ClientName, Record<string, string>> = {
  claude: { CLAUDE_CODE_SESSION_ID: 'session-1' },
  codex: { CODEX_THREAD_ID: 'thread-1' },
  cursor: { CURSOR_AGENT: '1' },
  opencode: { OPENCODE: '1' },
  pi: { PI_SESSION_ID: 'pi-1' },
  omp: { OMP_BASH_SESSION: 'omp@1', PI_SESSION_ID: 'pi-1', CLAUDECODE: '1' },
  antigravity: { ANTIGRAVITY_CONVERSATION_ID: 'conv-1' },
};

for (const client of CLIENT_NAMES) {
  test(`inside ${client}, the handoff defaults to the current session and --mode auto still launches`, async () => {
    const agents = readyAgents();
    const env = { ...CONFIGURED, HOME: tempDir('nested-home'), PATH: `${agents.bin}:/usr/bin:/bin`, ...LAUNCHERS[client] };
    const run = async (mode: 'auto' | undefined, answers: string[]) => {
      const repo = nextRepo();
      const { io, output } = interactiveIo([...PLAN_CHOICES, ...answers]);
      await start('plan', {
        repo, env, io, bundlePath: bundleWithoutReview(), client: undefined, mode, exclude: [], offerLog: false,
      });
      return { receipt: readReceipt(repo), output: output() };
    };

    const nested = await run(undefined, ['']);
    assert.match(nested.output, /How do you want to run the setup\?[^]*You're already in [^]*Choose \[2\]/);
    assert.equal(nested.receipt.client, client);
    assert.equal(nested.receipt.mode, 'manual');
    assert.deepEqual(agents.launches(), []);

    const override = await run('auto', ['1']);
    assert.doesNotMatch(override.output, /How do you want to run the setup\?/);
    assert.equal(override.receipt.client, client);
    assert.equal(override.receipt.mode, 'auto');
    if (PLUGIN_LOAD_MODE[client] === 'session') assert.equal(agents.launches().length, 1, override.output);
  });
}

test('conflicting launcher variables do not count as a nested agent', async () => {
  const repo = nextRepo();
  const { io, output } = interactiveIo([...PLAN_CHOICES, '']);
  await start('plan', {
    repo, env: { ...CONFIGURED, HOME: tempDir('ambiguous-home'), PATH: `${readyAgents().bin}:/usr/bin:/bin`, ...LAUNCHERS.claude, ...LAUNCHERS.codex },
    io, bundlePath: bundleWithoutReview(), client: 'claude', mode: undefined, exclude: [], offerLog: false,
  });
  assert.match(output(), /How do you want to run the setup\?[^]*Choose \[1\]/);
  assert.equal(readReceipt(repo).mode, 'auto');
});

test('script run with a signed-out saved agent stops with the reason and never starts another ready agent', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-blocked-home');
  const xdg = tempDir('journey-blocked-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: false });
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  saveAgentPreference(env, 'codex');

  const r = await runWizard(['plan', '--mode', 'auto'], { cwd: repo, env, input: [...PLAN_CHOICES, '1'] });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Codex isn't ready: Sign in with codex login/);
  assert.doesNotMatch(r.stdout, /Where do you want to work\?/);
  assert.deepEqual(pair.launches(), []);
  assert.equal(loadAgentPreference(env), 'codex');

  const launcher = await runWizard(['plan', '--mode', 'auto'], {
    cwd: nextRepo(), env: { ...env, CODEX_THREAD_ID: 'signed-out' }, input: [...PLAN_CHOICES, '1'],
  });
  assert.equal(launcher.code, 1, launcher.stdout + launcher.stderr);
  assert.match(launcher.stdout, /Codex isn't ready: Sign in with codex login/);
  assert.doesNotMatch(launcher.stdout, /Recheck/);
  assert.deepEqual(pair.launches(), []);
});

test('interactive journey auto-selects the only ready agent without saving, and saves an explicit pick when multiple are ready', async () => {
  // Single ready agent: selected automatically without prompt and never written to preferences.json.
  const singleRepo = nextRepo();
  const singleHome = tempDir('journey-only-home');
  const singleXdg = tempDir('journey-only-xdg');
  const codexOnly = fakeCodexOnly();
  const singleEnv: NodeJS.ProcessEnv = {
    ...CONFIGURED,
    HOME: singleHome,
    XDG_CONFIG_HOME: singleXdg,
    PATH: `${codexOnly.bin}:/usr/bin:/bin`,
  };
  const singleIo = interactiveIo([...PLAN_CHOICES, '2', '2']);
  const singleCode = await start('plan', {
    repo: singleRepo, env: singleEnv, io: singleIo.io, bundlePath: bundleWithoutReview(),
    client: undefined, mode: undefined, exclude: [], offerLog: false,
  });
  assert.equal(singleCode, 0, singleIo.output());
  assert.doesNotMatch(singleIo.output(), /Where do you want to work\?/);
  assert.equal(readReceipt(singleRepo).client, 'codex');
  assert.equal(existsSync(agentPreferencePath(singleEnv)), false);

  // Two ready agents: prompts once, saves explicit pick (2 = Codex), and reuses it on next run without prompting.
  const multiRepo = nextRepo();
  const multiHome = tempDir('journey-multi-home');
  const multiXdg = tempDir('journey-multi-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  const multiEnv: NodeJS.ProcessEnv = {
    ...CONFIGURED,
    HOME: multiHome,
    XDG_CONFIG_HOME: multiXdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  installCodexPlugin(multiHome);
  const multiIo = interactiveIo([...PLAN_CHOICES, '2', '2', '2']);
  const multiCode = await start('plan', {
    repo: multiRepo, env: multiEnv, io: multiIo.io, bundlePath: bundleWithoutReview(),
    client: undefined, mode: undefined, exclude: [], offerLog: false,
  });
  assert.equal(multiCode, 0, multiIo.output());
  assert.match(multiIo.output(), /Where do you want to work\?/);
  assert.equal(readReceipt(multiRepo).client, 'codex');
  assert.equal(loadAgentPreference(multiEnv), 'codex');

  // Unwritable config dir: shows clear message and continues the run with the picked agent.
  const roRepo = nextRepo();
  const blockedRoot = tempDir('journey-unwritable');
  const blockerFile = join(blockedRoot, 'file-not-dir');
  writeFileSync(blockerFile, 'x');
  const roEnv: NodeJS.ProcessEnv = {
    ...CONFIGURED,
    HOME: multiHome,
    XDG_CONFIG_HOME: blockerFile,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  const roIo = interactiveIo([...PLAN_CHOICES, '2', '2', '2']);
  const roCode = await start('plan', {
    repo: roRepo, env: roEnv, io: roIo.io, bundlePath: bundleWithoutReview(),
    client: undefined, mode: undefined, exclude: [], offerLog: false,
  });
  assert.equal(roCode, 0, roIo.output());
  assert.match(roIo.output(), /Could not save your agent preference.*Continuing with this session only\./);
  assert.equal(readReceipt(roRepo).client, 'codex');
});

test('portable manual handoff keeps working on resume even when a user-level preference is saved', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-manual-home');
  const xdg = tempDir('journey-manual-xdg');
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: '/usr/bin:/bin',
  };
  // First run: no agents on PATH, choose 1) Use an existing agent, then 2) exit.
  const first = await runWizard(['plan', '--plain'], { cwd: repo, env, input: [...PLAN_CHOICES, '1', '2'] });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(readReceipt(repo).client, null);
  assert.equal(readReceipt(repo).mode, 'manual');

  // Save a preference afterwards and resume the portable manual run: keeps existing manual handoff.
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  const resumeEnv = { ...env, PATH: `${pair.bin}:/usr/bin:/bin` };
  saveAgentPreference(resumeEnv, 'codex');
  const resumed = await runWizard(['resume', '--plain'], { cwd: repo, env: resumeEnv, input: ['1', '2'] });
  assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
  assert.equal(readReceipt(repo).client, null);
  assert.equal(readReceipt(repo).mode, 'manual');
});

test('plain resume keeps Plan in the session when Setup is still pending and an Advanced edit conflicts with an approved plan', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-setup-pending-home');
  const xdg = tempDir('journey-setup-pending-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  installCodexPlugin(home);
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  const seed = await runWizard(['--client', 'codex', '--mode', 'manual', '--plain'], {
    cwd: repo, env, input: ['1', '1', '1', '2'],
  });
  assert.equal(seed.code, 0, seed.stdout + seed.stderr);
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | checkout |',
    '| 2 | Integration type | direct | developer | own business |',
    '| 3 | Notification path | webhook endpoint | developer | public HTTPS |',
    '',
  ].join('\n');
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
  writeFileSync(join(repo, 'straddle-integration-plan.md'), approvedPlan);

  const revised = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['2', '2', '1', '2'],
  });
  assert.equal(revised.code, 0, revised.stdout + revised.stderr);
  assert.match(revised.stdout, /Payment updates now differ from the approved plan\. Resuming at Setup and revising Plan before Integrate\./);
  assert.match(revised.stdout, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test → straddle-go-live\. Start at straddle-setup\./);
  assert.doesNotMatch(revised.stdout, /Plan is done; I'll start at Setup\./);
  assert.equal(readReceipt(repo).context.choices?.notificationPath, 'FIFO endpoint');
  assert.equal(readReceipt(repo).context.notificationSource, 'developer');
});

test('pending Plan revision persists across Stop here and clears once the plan is re-approved', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-plan-rev-home');
  const xdg = tempDir('journey-plan-rev-xdg');
  const pair = fakePair({ claudeLoggedIn: true, codexLoggedIn: true });
  installCodexPlugin(home);
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${pair.bin}:/usr/bin:/bin`,
  };
  const seed = await runWizard(['--client', 'codex', '--mode', 'manual', '--plain'], {
    cwd: repo, env, input: ['1', '1', '1', '2'],
  });
  assert.equal(seed.code, 0, seed.stdout + seed.stderr);
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | checkout |',
    '| 2 | Integration type | direct | developer | own business |',
    '| 3 | Notification path | webhook endpoint | developer | public HTTPS |',
    '',
  ].join('\n');
  const firstHash = approvalHash(draftPlan);
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${firstHash}`);
  writeFileSync(join(repo, 'straddle-setup.md'), '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n');
  writeFileSync(join(repo, 'straddle-integration-plan.md'), approvedPlan);

  const firstResume = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['2', '2', '1', '2'],
  });
  assert.equal(firstResume.code, 0, firstResume.stdout + firstResume.stderr);
  assert.equal(readReceipt(repo).context.planRevisionFor, firstHash);

  const secondResume = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['1', '2'],
  });
  assert.equal(secondResume.code, 0, secondResume.stdout + secondResume.stderr);
  assert.match(secondResume.stdout, /1\) Resume at Plan/);
  assert.match(secondResume.stdout, /Payment updates now differ from the approved plan\. Resuming at Plan to revise it\./);
  assert.match(secondResume.stdout, /Start at straddle-plan\./);
  assert.equal(readReceipt(repo).context.planRevisionFor, firstHash);

  const revisedDraft = draftPlan.replace('webhook endpoint', 'FIFO endpoint');
  const revisedApproved = revisedDraft
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(revisedDraft)}`);
  writeFileSync(join(repo, 'straddle-integration-plan.md'), revisedApproved);

  const thirdResume = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['1', '2'],
  });
  assert.equal(thirdResume.code, 0, thirdResume.stdout + thirdResume.stderr);
  assert.match(thirdResume.stdout, /1\) Resume at Integrate/);
  assert.match(thirdResume.stdout, /Start at straddle-integrate\./);
  assert.equal(readReceipt(repo).context.planRevisionFor, undefined);
});

test('auto-mode revision keeps planRevisionFor on early quit and clears it after an observed Plan handoff even when plan text stays unchanged', async () => {
  const repo = nextRepo();
  const home = tempDir('journey-plan-rev-auto-home');
  const xdg = tempDir('journey-plan-rev-auto-xdg');
  const claude = fakeClaude();
  const env: Record<string, string> = {
    ...CONFIGURED,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    FAKE_CLAUDE_STATE: claude.state,
    PATH: `${claude.bin}:/usr/bin:/bin`,
  };
  const seed = await runWizard(['--client', 'claude', '--mode', 'auto', '--plain'], {
    cwd: repo, env, input: ['1', '1', '1', '2'],
  });
  assert.equal(seed.code, 0, seed.stdout + seed.stderr);
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | checkout |',
    '| 2 | Integration type | direct | developer | own business |',
    '| 3 | Notification path | webhook endpoint | developer | public HTTPS |',
    '',
  ].join('\n');
  const firstHash = approvalHash(draftPlan);
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${firstHash}`);
  writeFileSync(join(repo, 'straddle-setup.md'), '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n');
  writeFileSync(join(repo, 'straddle-integration-plan.md'), approvedPlan);

  const stopped = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['2', '2', '1', '2'],
  });
  assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
  assert.equal(readReceipt(repo).context.planRevisionFor, firstHash);

  claude.sessions({});
  const quitEarly = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['1', '1'],
  });
  assert.equal(quitEarly.code, 0, quitEarly.stdout + quitEarly.stderr);
  assert.match(quitEarly.stdout, /1\) Resume at Plan/);
  assert.equal(readReceipt(repo).context.planRevisionFor, firstHash);

  claude.sessions({
    'straddle-plan': {
      steps: ['01-decisions'],
      text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft","report":"straddle-plan draft"}',
    },
  });
  const ran = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['1', '1'],
  });
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /1\) Resume at Plan/);
  assert.equal(readReceipt(repo).context.planRevisionFor, undefined);

  const after = await runWizard(['resume', '--plain'], {
    cwd: repo, env, input: ['1', '2'],
  });
  assert.equal(after.code, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /1\) Resume at Integrate/);
  assert.doesNotMatch(after.stdout, /1\) Resume at Plan/);
});
