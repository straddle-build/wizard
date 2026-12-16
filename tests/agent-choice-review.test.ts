import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { diffHeadTreeHash } from '../src/review.ts';
import { CLI, SKILLS_PLUGIN_VERSION, SKILLS_SOURCE, runWizard, tempDir, writeFiles } from './helpers.ts';

const BEGIN = 'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}';
const END = 'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}';
const handoff = (status: string) => `STRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"${status}","report":"straddle-payment-review.md: summary"}`;

function makeCleanReport(codeHash: string): string {
  return [
    'Review complete.',
    BEGIN,
    '# Straddle payment review',
    '',
    'Status: clean',
    'Plan hash: none',
    `Code hash: ${codeHash}`,
    'Session files reviewed: 1',
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    END,
    handoff('clean'),
  ].join('\n');
}

function reviewRepo(label: string, extraFiles: Record<string, string> = {}) {
  const repo = realpathSync(tempDir(label));
  const home = tempDir(`${label}-home`);
  const xdg = tempDir(`${label}-xdg`);
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '-q'], { cwd: repo, env: gitEnv });
  writeFiles(repo, {
    'src/app.ts': 'export const app = 1;\n',
    ...extraFiles,
  });
  execFileSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base'], { cwd: repo, env: gitEnv });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  writeFiles(repo, { 'src/checkout.ts': 'export const amount = 100;\n' });
  execFileSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'checkout'], { cwd: repo, env: gitEnv });
  const tree = diffHeadTreeHash(repo, [], gitEnv);
  assert.ok(tree.ok);
  return {
    repo,
    baseSha,
    treeHash: tree.hash,
    home,
    xdg,
  };
}

function fakeReviewAgents(treeHash: string, opts: { claudeLoggedIn?: boolean; codexLoggedIn?: boolean; omp?: boolean } = {}) {
  const { claudeLoggedIn = true, codexLoggedIn = true, omp = false } = opts;
  const bin = tempDir('review-agents');
  const codexHome = tempDir('review-codex-home');
  const launchLog = join(tempDir('review-launch-log'), 'launches.jsonl');
  mkdirSync(join(codexHome, 'sessions'), { recursive: true });
  cpSync(SKILLS_SOURCE, join(codexHome, 'plugins/cache/straddle/straddle', SKILLS_PLUGIN_VERSION), {
    recursive: true,
    filter: path => !path.includes('/.git'),
  });
  const reportText = makeCleanReport(treeHash);

  const claudeFile = join(bin, 'claude');
  writeFileSync(claudeFile, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args.join(' ');
if (cmd === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }
if (cmd === 'auth status --json') { console.log(JSON.stringify({ loggedIn: ${claudeLoggedIn} })); process.exit(${claudeLoggedIn ? 0 : 1}); }
if (cmd === 'plugin list --json' || cmd === 'plugin marketplace list --json') { console.log('[]'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ client: 'claude', args }) + '\\n');
const settingsIdx = args.indexOf('--settings');
if (settingsIdx >= 0) {
  const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8'));
  const sessionFile = require('node:path').join(require('node:path').dirname(args[settingsIdx + 1]), 'transcript.jsonl');
  fs.writeFileSync(sessionFile, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: ${JSON.stringify(reportText)} }] } }) + '\\n');
  const hook = settings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
  if (hook) {
    const { execSync } = require('node:child_process');
    try { execSync(hook, { input: JSON.stringify({ session_id: 'claude-review-1', transcript_path: sessionFile, cwd: process.cwd() }) }); } catch {}
  }
}
console.log(${JSON.stringify(reportText)});
`, { mode: 0o755 });
  chmodSync(claudeFile, 0o755);

  const codexFile = join(bin, 'codex');
  writeFileSync(codexFile, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cmd = args.join(' ');
const home = process.env.CODEX_HOME;
if (cmd === '--version') { console.log('codex-cli 0.156.1'); process.exit(0); }
if (cmd === 'login status') { console.log(${codexLoggedIn ? "'Logged in'" : "'Not logged in'"}); process.exit(${codexLoggedIn ? 0 : 1}); }
if (cmd === 'plugin list --json') {
  console.log(JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: ${JSON.stringify(SKILLS_PLUGIN_VERSION)}, enabled: true }] }));
  process.exit(0);
}
if (cmd === 'plugin marketplace list --json') { console.log('{"marketplaces":[]}'); process.exit(0); }
if (cmd.endsWith('mcp list --json')) { console.log('[]'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ client: 'codex', args }) + '\\n');
const timestamp = new Date().toISOString();
const meta = { type: 'session_meta', timestamp, payload: { id: 'codex-review-1', cwd: process.cwd(), timestamp } };
const reply = { type: 'response_item', timestamp, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ${JSON.stringify(reportText)} }] } };
fs.writeFileSync(path.join(home, 'sessions', 'rollout-review.jsonl'), [meta, reply].map(x => JSON.stringify(x)).join('\\n') + '\\n');
`, { mode: 0o755 });
  chmodSync(codexFile, 0o755);

  if (omp) {
    const ompFile = join(bin, 'omp');
    writeFileSync(ompFile, `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('omp 19.4.9'); process.exit(0); }
process.exit(0);
`, { mode: 0o755 });
    chmodSync(ompFile, 0o755);
  }

  return {
    bin,
    codexHome,
    launches: () => existsSync(launchLog)
      ? readFileSync(launchLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { client: string; args: string[] })
      : [],
  };
}

test('standalone review uses saved preference without --client, switches when preference changes, and honors --client and launcher without saving', async () => {
  const { repo, baseSha, treeHash, home, xdg } = reviewRepo('review-pref');
  const agents = fakeReviewAgents(treeHash);
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CODEX_HOME: agents.codexHome,
    GIT_CONFIG_NOSYSTEM: '1',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    PATH: [agents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };

  // Saved Codex preference + both Claude & Codex ready -> runs Codex without --client.
  saveAgentPreference(env, 'codex');
  const codexRun = await runWizard(['review', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(codexRun.code, 0, codexRun.stdout + codexRun.stderr);
  assert.equal(JSON.parse(codexRun.stdout).client, 'codex');
  assert.equal(agents.launches().at(-1)?.client, 'codex');

  // --client claude overrides saved codex without changing preferences.json.
  const flagRun = await runWizard(['review', '--base', baseSha, '--client', 'claude', '--json'], { cwd: repo, env });
  assert.equal(flagRun.code, 0, flagRun.stdout + flagRun.stderr);
  assert.equal(JSON.parse(flagRun.stdout).client, 'claude');
  assert.equal(loadAgentPreference(env), 'codex');

  // Launcher (CLAUDE_CODE_SESSION_ID) overrides saved codex without saving; OMP launcher falls through to saved codex.
  const launcherRun = await runWizard(['review', '--base', baseSha, '--json'], {
    cwd: repo, env: { ...env, CLAUDE_CODE_SESSION_ID: 'claude-live-1' },
  });
  assert.equal(launcherRun.code, 0, launcherRun.stdout + launcherRun.stderr);
  assert.equal(JSON.parse(launcherRun.stdout).client, 'claude');
  assert.equal(loadAgentPreference(env), 'codex');

  const ompLauncherRun = await runWizard(['review', '--base', baseSha, '--json'], {
    cwd: repo, env: { ...env, OMP_BASH_SESSION: 'omp-sess@99', PI_TERMINAL_OWNER_PID: '99', CLAUDECODE: '1', OMPCODE: '1' },
  });
  assert.equal(ompLauncherRun.code, 0, ompLauncherRun.stdout + ompLauncherRun.stderr);
  assert.equal(JSON.parse(ompLauncherRun.stdout).client, 'codex');

  // Changing saved preference to Claude Code updates the next review run.
  saveAgentPreference(env, 'claude');
  const claudeRun = await runWizard(['review', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(claudeRun.code, 0, claudeRun.stdout + claudeRun.stderr);
  assert.equal(JSON.parse(claudeRun.stdout).client, 'claude');
  assert.deepEqual(agents.launches().map(call => call.client), ['codex', 'claude', 'claude', 'codex', 'claude']);
});

test('non-interactive standalone review stops with reason and launches nothing when saved agent is signed out or unsupported', async () => {
  const { repo, baseSha, treeHash, home, xdg } = reviewRepo('review-blocked');
  const signedOutAgents = fakeReviewAgents(treeHash, { claudeLoggedIn: true, codexLoggedIn: false, omp: true });
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CODEX_HOME: signedOutAgents.codexHome,
    GIT_CONFIG_NOSYSTEM: '1',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    PATH: [signedOutAgents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };

  // Saved codex is signed out while claude IS signed in: stops with exit 1 and never runs claude.
  saveAgentPreference(env, 'codex');
  const signedOut = await runWizard(['review', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(signedOut.code, 1, signedOut.stdout + signedOut.stderr);
  const signedOutJson = JSON.parse(signedOut.stdout);
  assert.equal(signedOutJson.ok, false);
  assert.match(signedOutJson.reason, /Codex isn't ready: Sign in with codex login/);
  assert.deepEqual(signedOutAgents.launches(), []);

  for (const explicit of [true, false]) {
    const result = await runWizard(['review', '--base', baseSha, '--json', ...(explicit ? ['--client', 'codex'] : [])], {
      cwd: repo, env: explicit ? env : { ...env, CODEX_THREAD_ID: 'signed-out' },
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(JSON.parse(result.stdout).reason, /Sign in with codex login/);
    assert.deepEqual(signedOutAgents.launches(), []);
  }

  // Saved omp cannot run review while claude IS signed in: stops with exit 1 and never runs claude.
  saveAgentPreference(env, 'omp');
  const unsupported = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, env });
  assert.equal(unsupported.code, 1, unsupported.stdout + unsupported.stderr);
  const unsupportedJson = JSON.parse(unsupported.stdout);
  assert.equal(unsupportedJson.ok, false);
  assert.match(unsupportedJson.reason, /OMP can't run read-only payment review/);
  assert.deepEqual(signedOutAgents.launches(), []);
});

test('interactive standalone review prompts when saved OMP cannot run review and preserves the OMP preference', async () => {
  const { repo, baseSha, treeHash, home, xdg } = reviewRepo('review-interactive-omp');
  const agents = fakeReviewAgents(treeHash, { claudeLoggedIn: true, codexLoggedIn: true, omp: true });
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CODEX_HOME: agents.codexHome,
    GIT_CONFIG_NOSYSTEM: '1',
    NO_COLOR: '1',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    PATH: [agents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  saveAgentPreference(env, 'omp');

  const ttyImport = `data:text/javascript,${encodeURIComponent(`
    Object.assign(process.stdin, { isTTY: true });
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });
  `)}`;
  const child = spawn(process.execPath, ['--import', ttyImport, CLI, 'review', '--plain', '--base', baseSha], {
    cwd: repo,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  // Choose 2 (Codex) from Claude Code / Codex / Cancel.
  child.stdin.end('2\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stdout + stderr);
  assert.match(stdout, /OMP can't run read-only payment review/);
  assert.match(stdout, /Which agent should run the read-only payment review\?/);
  assert.equal(agents.launches().at(-1)?.client, 'codex');
  assert.equal(loadAgentPreference(env), 'omp');
});

test('in-journey existing diff review uses saved preference without prompting and stops when saved agent is blocked in script mode', async () => {
  const existingFiles = {
    'package.json': JSON.stringify({
      name: 'shop',
      dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4' },
      devDependencies: { typescript: '5.6.0' },
    }),
    'tsconfig.json': '{}',
    'src/straddle.ts': "import Straddle from '@straddlecom/straddle';\nexport const straddle = new Straddle({ apiKey: process.env.STRADDLE_API_KEY });\n",
  };
  const { repo, baseSha, treeHash, home, xdg } = reviewRepo('journey-diff-review', existingFiles);
  const agents = fakeReviewAgents(treeHash, { claudeLoggedIn: true, codexLoggedIn: true });
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CODEX_HOME: agents.codexHome,
    GIT_CONFIG_NOSYSTEM: '1',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    PATH: [agents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  saveAgentPreference(env, 'codex');

  // Menu item 5 in Existing Integration menu is "Review local changes" (review-diff), followed by baseSha.
  const okRun = await runWizard(['--plain'], { cwd: repo, env, input: ['5', baseSha] });
  assert.equal(okRun.code, 0, okRun.stdout + okRun.stderr);
  assert.doesNotMatch(okRun.stdout, /Which agent should run the read-only payment review\?/);
  assert.equal(agents.launches().at(-1)?.client, 'codex');

  // Now with saved codex signed out in script mode: stops with exit 1 and blocked reason, launches nothing.
  const blockedAgents = fakeReviewAgents(treeHash, { claudeLoggedIn: true, codexLoggedIn: false });
  const blockedEnv: Record<string, string> = {
    ...env,
    CODEX_HOME: blockedAgents.codexHome,
    PATH: [blockedAgents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  const blockedRun = await runWizard(['--plain'], { cwd: repo, env: blockedEnv, input: ['5', baseSha] });
  assert.equal(blockedRun.code, 1, blockedRun.stdout + blockedRun.stderr);
  assert.match(blockedRun.stdout, /Codex isn't ready: Sign in with codex login/);
  assert.deepEqual(blockedAgents.launches(), []);
});


test('interactive standalone review saves an explicit pick when no preference exists and continues when config dir is unwritable', async () => {
  const { repo, baseSha, treeHash, home, xdg } = reviewRepo('review-interactive-save');
  const agents = fakeReviewAgents(treeHash, { claudeLoggedIn: true, codexLoggedIn: true });
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    CODEX_HOME: agents.codexHome,
    GIT_CONFIG_NOSYSTEM: '1',
    NO_COLOR: '1',
    STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    PATH: [agents.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  const ttyImport = `data:text/javascript,${encodeURIComponent(`
    Object.assign(process.stdin, { isTTY: true });
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });
  `)}`;

  const runInteractive = async (runEnv: Record<string, string>, answer: string) => {
    const child = spawn(process.execPath, ['--import', ttyImport, CLI, 'review', '--plain', '--base', baseSha], {
      cwd: repo,
      env: runEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.stdin.end(`${answer}\n`);
    const [code] = await once(child, 'close');
    return { code, stdout, stderr };
  };

  // No saved preference: interactive pick 2 (Codex) saves preference.
  const first = await runInteractive(env, '2');
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(loadAgentPreference(env), 'codex');

  // Unwritable config dir: warns clearly and still completes the review with the picked agent.
  const blocker = join(tempDir('review-ro-xdg'), 'not-a-dir');
  writeFileSync(blocker, 'x');
  const roRun = await runInteractive({ ...env, XDG_CONFIG_HOME: blocker }, '2');
  assert.equal(roRun.code, 0, roRun.stdout + roRun.stderr);
  assert.match(roRun.stdout, /Could not save your agent preference.*Continuing with this session only\./);
  assert.deepEqual(agents.launches().map(call => call.client), ['codex', 'codex']);
});
