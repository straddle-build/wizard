import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { diffHeadTreeHash } from '../src/review.ts';
import { BUNDLE_WITHOUT_REVIEW, CLI, SKILLS_PLUGIN_VERSION, SKILLS_SOURCE, fakeClaude, pluginZip, releaseServer, runWizard, sha256, tempDir } from './helpers.ts';

const BEGIN = 'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}';
const END = 'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}';
const handoff = (status: string) => `STRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"${status}","report":"straddle-payment-review.md: summary"}`;

function reviewGitRepo(label: string): { repo: string; baseSha: string; env: Record<string, string> } {
  const repo = realpathSync(tempDir(label));
  const home = tempDir(`${label}-home`);
  const xdg = tempDir(`${label}-xdg`);
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: '1' };
  delete gitEnv.GIT_AUTHOR_NAME;
  delete gitEnv.GIT_AUTHOR_EMAIL;
  delete gitEnv.GIT_COMMITTER_NAME;
  delete gitEnv.GIT_COMMITTER_EMAIL;
  execFileSync('git', ['init', '-q'], { cwd: repo, env: gitEnv });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base'], { cwd: repo, env: gitEnv });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  return {
    repo,
    baseSha,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      GIT_CONFIG_NOSYSTEM: '1',
      STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    },
  };
}

function commitChange(repo: string, env: NodeJS.ProcessEnv, rel: string, content: string, msg: string): string {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
  execFileSync('git', ['add', '-A'], { cwd: repo, env });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', msg], { cwd: repo, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env, encoding: 'utf8' }).trim();
}

function makeReportText(codeHash: string | null, statusLine: string, rows: string[]): string {
  const statusWord = statusLine.startsWith('incomplete') ? 'incomplete' : statusLine;
  return [
    'Review complete.',
    BEGIN,
    '# Straddle payment review',
    '',
    `Status: ${statusLine}`,
    'Plan hash: none',
    `Code hash: ${codeHash ?? 'none'}`,
    `Session files reviewed: ${rows.length ? 1 : 1}`,
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    ...rows,
    END,
    handoff(statusWord),
  ].join('\n');
}

test('direct payment review uses the latest commit by default and reads the selected release only once', async (t) => {
  const { repo, baseSha, env } = reviewGitRepo('direct-review');
  commitChange(repo, env, 'src/checkout.ts', 'export const checkout = 1;\n', 'add checkout');
  const claude = fakeClaude();
  const report = makeReportText('{{SCOPE_HASH}}', 'clean', []).replace(BEGIN, `${BEGIN}\n`);
  claude.sessions({ 'straddle-payment-review': { text: report } });
  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  t.after(() => server.close());
  const cache = tempDir('direct-review-cache');
  const result = await runWizard(['skill', 'straddle-payment-review', '--yes'], {
    cwd: repo, claude, env: { ...env, STRADDLE_WIZARD_BUNDLE: '', STRADDLE_WIZARD_RELEASES: server.url, XDG_CACHE_HOME: cache },
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`HEAD\\^ \\(${baseSha.slice(0, 12)}\\)`));
  assert.match(result.stdout, /Files reviewed\s+1/);
  assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /^# Straddle payment review\n\nStatus: clean/);
  assert.equal(server.requests.filter(p => p === '/releases').length, 1);
  const launch = claude.calls().map(s => JSON.parse(s) as string[]).find(a => a.includes('--restricted'))!;
  assert.ok(launch.includes('--strict-mcp-config'));
  assert.equal(launch[launch.indexOf('--tools') + 1], 'Read,Glob,Grep,Skill');
  assert.equal(launch[launch.indexOf('--plugin-dir') + 1], join(cache, 'straddle-wizard', 'plugin'));
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'receipt.json')), false);
});

test('direct Codex review refuses a mismatched bundle or enabled MCP server and completes a scoped review when isolated', async () => {
  const { repo, baseSha, env } = reviewGitRepo('direct-review-codex');
  commitChange(repo, env, 'src/checkout.ts', 'export const checkout = 1;\n', 'add checkout');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'no changes'], { cwd: repo, env });
  const bin = tempDir('codex-bin');
  const codexHome = tempDir('codex-home');
  const launchPath = join(codexHome, 'launch.json');
  mkdirSync(join(codexHome, 'sessions'));
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), cmd = args.join(' '), home = process.env.CODEX_HOME;
if (cmd === '--version') console.log('codex-cli 0.130.0');
else if (cmd === 'plugin list --json') console.log(JSON.stringify({installed:[{pluginId:'straddle@straddle',version:${JSON.stringify(SKILLS_PLUGIN_VERSION)},enabled:true}]}));
else if (cmd.endsWith('mcp list --json')) console.log(JSON.stringify([{name:'sentinel',transport:{command:'false'},enabled:!(cmd.includes('enabled=false') && !process.env.KEEP_ENABLED)}]));
else if (args[0] === '--sandbox') {
  fs.writeFileSync(path.join(home, 'launch.json'), JSON.stringify(args));
  const scope = args.at(-1).split('\\n').find(s => s.startsWith('Straddle Wizard review scope: ')).slice('Straddle Wizard review scope: '.length);
  const changes = fs.readFileSync(path.join(scope, 'changes.txt'), 'utf8');
  if (!changes.includes('added src/checkout.ts') || fs.readFileSync(path.join(scope, 'plan-hash.txt'), 'utf8').trim() !== 'none') process.exit(3);
  const text = ${JSON.stringify(makeReportText('{{SCOPE_HASH}}', 'clean', []))}.replace('{{SCOPE_HASH}}', changes.split('\\n')[0].split(' ')[1]);
  const timestamp = new Date().toISOString();
  const meta = {type:'session_meta',timestamp,payload:{id:'fixture',cwd:process.cwd(),timestamp}};
  const reply = {type:'response_item',timestamp,payload:{type:'message',role:'assistant',content:[{type:'output_text',text}]}};
  fs.writeFileSync(path.join(home, 'sessions', 'rollout-fixture.jsonl'), [meta, reply].map(x => JSON.stringify(x)).join('\\n')+'\\n');
}`);
  chmodSync(join(bin, 'codex'), 0o755);
  const args = ['skill', 'run', 'straddle-payment-review', '--client', 'codex', '--mode', 'auto', '--base', baseSha];
  const opts = { cwd: repo, env: { ...env, CODEX_HOME: codexHome, PATH: `${bin}:/usr/bin:/bin` } };
  const mismatch = await runWizard(args, opts);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stdout, /selected Straddle bundle/);
  assert.equal(existsSync(launchPath), false);
  cpSync(SKILLS_SOURCE, join(codexHome, 'plugins/cache/straddle/straddle', SKILLS_PLUGIN_VERSION), { recursive: true, filter: p => !p.includes('/.git') });
  const blocked = await runWizard(args, { ...opts, env: { ...opts.env, KEEP_ENABLED: '1' } });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /would still start MCP server sentinel/);
  assert.equal(existsSync(launchPath), false);
  const result = await runWizard(args, opts);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Status\s+clean/);
  assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /Status: clean/);
  const argsUsed: string[] = JSON.parse(readFileSync(launchPath, 'utf8'));
  assert.deepEqual(argsUsed.slice(0, -1), ['--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'hooks', '-c', 'mcp_servers={"sentinel"={command="false",enabled=false}}', '-C', repo]);
});

test('wizard review --base <ref> runs isolated MCP-disabled review with clean, advisory, and blocking findings outcomes', async () => {
  const { repo, baseSha, env } = reviewGitRepo('cli-review-flow');
  const claude = fakeClaude();

  // 1) Empty diff short-circuit: writes clean report, exits 0, never launches Claude.
  const emptyRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, claude, env });
  assert.equal(emptyRes.code, 0, emptyRes.stderr);
  const emptyJson = JSON.parse(emptyRes.stdout);
  assert.equal(emptyJson.ok, true);
  assert.equal(emptyJson.status, 'clean');
  assert.equal(emptyJson.blocking, false);
  assert.equal(emptyJson.filesReviewed, 0);
  assert.equal(claude.calls().length, 0);
  assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);

  // Add a payment file change.
  commitChange(repo, { ...process.env, ...env }, 'src/checkout.ts', 'export const amount = req.body.amount;\n', 'add checkout');
  const excluded = await runWizard(['review', '--base', baseSha, '--json', '--exclude', 'src/checkout.ts'], { cwd: repo, claude, env });
  assert.equal(excluded.code, 0);
  assert.deepEqual(JSON.parse(excluded.stdout).changedFiles, []);
  assert.equal(claude.calls().length, 0);
  const tree = diffHeadTreeHash(repo, [], { ...process.env, ...env });
  assert.ok(tree.ok);

  // JSON alone also needs a headless agent: its stdin is closed.
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      text: makeReportText(tree.hash, 'clean', []),
    },
  });
  const cleanRes = await runWizard(['review', '--base', baseSha, '--json'], { cwd: repo, claude, env });
  assert.equal(cleanRes.code, 0, cleanRes.stderr);
  const cleanJson = JSON.parse(cleanRes.stdout);
  assert.equal(cleanJson.ok, true);
  assert.equal(cleanJson.status, 'clean');
  assert.equal(cleanJson.blocking, false);
  assert.equal(cleanJson.filesReviewed, 1);
  assert.equal(cleanJson.client, 'claude');
  assert.equal(cleanJson.ci, false);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).trim(), '');

  const launchArgs = claude.calls().map((line) => JSON.parse(line) as string[]).find((a) => a.includes('--restricted'));
  assert.ok(launchArgs, `expected restricted claude launch, got: ${claude.calls().join('\n')}`);
  assert.equal(launchArgs[0], '-p');
  assert.ok(launchArgs.includes('--restricted'));
  assert.ok(launchArgs.includes('--strict-mcp-config'));
  assert.equal(launchArgs[launchArgs.indexOf('--tools') + 1], 'Read,Glob,Grep,Skill');

  // 3) Medium/Low only findings (interactive non-CI) -> exits 0, does not pass -p, structured summary.
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      text: makeReportText(tree.hash, 'findings', [
        '| Medium | src/checkout.ts:1 | missing idempotency key | send Idempotency-Key |',
        '| Low | src/checkout.ts:1 | verbose error log | log request id |',
      ]),
    },
  });
  const advisoryRes = await runWizard(['review', '--base', baseSha], { cwd: repo, claude, env });
  assert.equal(advisoryRes.code, 0, advisoryRes.stderr);
  assert.match(advisoryRes.stdout, /Straddle payment review/);
  assert.match(advisoryRes.stdout, /findings \(Medium\/Low only\)/);
  assert.match(advisoryRes.stdout, /Critical 0, High 0, Medium 1, Low 1 \(total 2\)/);
  const nonCiCalls = claude.calls().map((line) => JSON.parse(line) as string[]).filter((a) => a.includes('--restricted'));
  assert.equal(nonCiCalls.at(-1)?.includes('-p'), false);

  // 4) Critical / High findings -> exits 1, blocking: true in JSON, report written.
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      text: makeReportText(tree.hash, 'findings', [
        '| **Critical** | `src/checkout.ts:1` | client controls charge amount | compute amount server-side |',
        '| High | src/checkout.ts:1 | missing webhook verification | verify signature |',
      ]),
    },
  });
  const blockingRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, claude, env });
  assert.equal(blockingRes.code, 1, blockingRes.stderr);
  const blockingJson = JSON.parse(blockingRes.stdout);
  assert.equal(blockingJson.ok, false);
  assert.equal(blockingJson.blocking, true);
  assert.equal(blockingJson.status, 'findings');
  assert.deepEqual(blockingJson.counts, { critical: 1, high: 1, medium: 0, low: 0, total: 2 });
  assert.equal(blockingJson.findings[0].severity, 'critical');
  assert.equal(blockingJson.findings[0].location, 'src/checkout.ts:1');
  assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /client controls charge amount/);
});

test('wizard review handles incomplete review, hash mismatch, usage errors, non-git dirs, unsupported clients, and non-review flag rejection', async () => {
  const { repo, baseSha, env } = reviewGitRepo('cli-review-errors');
  commitChange(repo, { ...process.env, ...env }, 'src/pay.ts', 'export const pay = 1;\n', 'pay');
  const claude = fakeClaude();

  // Missing --base (JSON and human).
  const missingJson = await runWizard(['review', '--json'], { cwd: repo, claude, env });
  assert.equal(missingJson.code, 2);
  assert.equal(JSON.parse(missingJson.stdout).exitCode, 2);
  const missingPlain = await runWizard(['review'], { cwd: repo, claude, env });
  assert.equal(missingPlain.code, 2);
  assert.match(missingPlain.stderr, /--base/);

  // Flag-like --base (both space-separated and equals form) with --json.
  for (const args of [['review', 'extra', '--json'], ['review', '--base', '--exec=id', '--json'], ['review', '--base=--exec=id', '--json'], ['review', '--base', '', '--json']]) {
    const r = await runWizard(args, { cwd: repo, claude, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.exitCode, 2);
  }

  // Unsupported client cursor.
  const cursorRes = await runWizard(['review', '--base', baseSha, '--client', 'cursor', '--json'], { cwd: repo, claude, env });
  assert.equal(cursorRes.code, 2);
  assert.match(JSON.parse(cursorRes.stdout).reason, /Cursor/);

  // Non-review commands reject --base and --ci.
  const statusBase = await runWizard(['status', '--base', 'HEAD'], { cwd: repo, claude, env });
  assert.equal(statusBase.code, 2);
  assert.match(statusBase.stderr, /--base/);
  const statusCi = await runWizard(['status', '--ci'], { cwd: repo, claude, env });
  assert.equal(statusCi.code, 2);
  assert.match(statusCi.stderr, /--ci/);

  // Non-git repo -> exit 1 + valid JSON.
  const nonGit = tempDir('cli-nongit');
  const nonGitRes = await runWizard(['review', '--base', 'HEAD', '--ci', '--json'], { cwd: nonGit, claude, env });
  assert.equal(nonGitRes.code, 1);
  assert.match(JSON.parse(nonGitRes.stdout).reason, /not inside a Git repository/i);

  // Bundle without straddle-payment-review -> exit 1 + valid JSON.
  const noSkillRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], {
    cwd: repo,
    claude,
    env: { ...env, STRADDLE_WIZARD_BUNDLE: BUNDLE_WITHOUT_REVIEW },
  });
  assert.equal(noSkillRes.code, 1);
  assert.match(JSON.parse(noSkillRes.stdout).reason, /straddle-payment-review/);

  // Incomplete review -> exit 1 + valid JSON.
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '03-report'],
      text: makeReportText(null, 'incomplete (missing scope)', []),
    },
  });
  const incompleteRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, claude, env });
  assert.equal(incompleteRes.code, 1);
  const incompleteJson = JSON.parse(incompleteRes.stdout);
  assert.equal(incompleteJson.status, 'incomplete');
  assert.equal(incompleteJson.blocking, true);

  // Hash mismatch -> exit 1 + valid JSON.
  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      text: makeReportText('0'.repeat(64), 'clean', []),
    },
  });
  const mismatchRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, claude, env });
  assert.equal(mismatchRes.code, 1);
  assert.match(JSON.parse(mismatchRes.stdout).reason, /Code hash/);

  // Neither claude nor codex installed -> exit 1 + valid JSON.
  const emptyBin = tempDir('empty-bin');
  const noClientRes = await runWizard(['review', '--base', baseSha, '--ci', '--json'], {
    cwd: repo,
    env: { ...env, PATH: [emptyBin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
  });
  assert.equal(noClientRes.code, 1);
  assert.match(JSON.parse(noClientRes.stdout).reason, /Neither Claude Code nor Codex/);
});

test('wizard review --ci --json keeps stdout strictly valid JSON during plugin release download and picks first installed client in --ci', async () => {
  const { repo, baseSha, env } = reviewGitRepo('cli-review-download');
  commitChange(repo, { ...process.env, ...env }, 'src/pay.ts', 'export const pay = 2;\n', 'pay');
  const tree = diffHeadTreeHash(repo, [], { ...process.env, ...env });
  assert.ok(tree.ok);

  const claude = fakeClaude();
  // Also place a fake codex alongside claude so both are installed; --ci picks claude first without prompting.
  writeFileSync(join(claude.bin, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.130.0"; exit 0; fi\nexit 1\n');
  chmodSync(join(claude.bin, 'codex'), 0o755);

  claude.sessions({
    'straddle-payment-review': {
      steps: ['01-scope', '02-review', '03-report'],
      text: makeReportText(tree.hash, 'clean', []),
    },
  });

  const zip = pluginZip(SKILLS_PLUGIN_VERSION);
  const server = await releaseServer([{
    tag: `v${SKILLS_PLUGIN_VERSION}`,
    zip,
    sums: `${sha256(zip)}  straddle-plugin-${SKILLS_PLUGIN_VERSION}.zip\n`,
  }]);
  try {
    const cacheHome = tempDir('cli-review-cache');
    const dlEnv: Record<string, string> = {
      ...env,
      STRADDLE_WIZARD_BUNDLE: '',
      STRADDLE_WIZARD_RELEASES: server.url,
      XDG_CACHE_HOME: cacheHome,
    };
    const res = await runWizard(['review', '--base', baseSha, '--ci', '--json'], { cwd: repo, claude, env: dlEnv });
    assert.equal(res.code, 0, res.stderr);
    // Strict JSON on stdout even though release download logged progress to stderr.
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'clean');
    assert.equal(parsed.client, 'claude');
    assert.ok(server.requests.some((r) => r.includes('straddle-plugin-')));
  } finally {
    await server.close();
  }
});

test('wizard review returns exit code 130 on SIGINT cancellation without saving a report', async () => {
  const { repo, baseSha, env } = reviewGitRepo('cli-review-sigint');
  commitChange(repo, { ...process.env, ...env }, 'src/pay.ts', 'export const pay = 3;\n', 'pay');
  const claude = fakeClaude();
  claude.sessions({
    'straddle-payment-review': { hang: 'review-sigint-marker' },
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...env,
    PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    NO_COLOR: '1',
    FAKE_CLAUDE_STATE: claude.state,
  };
  const child = spawn(process.execPath, [CLI, 'review', '--base', baseSha, '--client', 'claude'], {
    cwd: repo,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let sentSigint = false;
  child.stdout.on('data', (d) => {
    stdout += d.toString('utf8');
    if (!sentSigint && stdout.includes('fake agent working')) {
      sentSigint = true;
      child.kill('SIGINT');
    }
  });
  const closed = Promise.withResolvers<number | null>();
  child.on('close', (c) => closed.resolve(c));
  const code = await closed.promise;
  assert.equal(sentSigint, true);
  assert.equal(code, 130);
  assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
  const psOut = spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).stdout ?? '';
  assert.equal(psOut.includes('review-sigint-marker'), false, 'SIGINT should terminate review grandchildren');
});
