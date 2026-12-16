import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { downloadRelease, listReleases } from '../src/bundle.ts';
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

  // Unsupported client cursor and invalid --mode values.
  const cursorRes = await runWizard(['review', '--base', baseSha, '--client', 'cursor', '--json'], { cwd: repo, claude, env });
  assert.equal(cursorRes.code, 2);
  assert.match(JSON.parse(cursorRes.stdout).reason, /Cursor/);
  const bogusModeJson = await runWizard(['review', '--base', 'HEAD', '--mode', 'bogus', '--json'], { cwd: repo, claude, env });
  assert.equal(bogusModeJson.code, 2);
  const bogusParsed = JSON.parse(bogusModeJson.stdout);
  assert.equal(bogusParsed.ok, false);
  assert.equal(bogusParsed.exitCode, 2);
  assert.match(bogusParsed.reason, /Unknown mode/i);
  const bogusModePlain = await runWizard(['review', '--base', 'HEAD', '--mode', 'bogus'], { cwd: repo, claude, env });
  assert.equal(bogusModePlain.code, 2);
  assert.match(bogusModePlain.stderr, /Unknown mode/i);
  const manualModeJson = await runWizard(['review', '--base', 'HEAD', '--mode', 'manual', '--json'], { cwd: repo, claude, env });
  assert.equal(manualModeJson.code, 2);
  assert.equal(JSON.parse(manualModeJson.stdout).exitCode, 2);
  const autoModeJson = await runWizard(['review', '--base', 'HEAD', '--mode', 'auto', '--json'], { cwd: repo, claude, env });
  assert.equal(autoModeJson.code, 0);
  assert.equal(JSON.parse(autoModeJson.stdout).status, 'clean');

  // Non-review commands reject --base and --ci.
  const statusBase = await runWizard(['status', '--base', 'HEAD'], { cwd: repo, claude, env });
  assert.equal(statusBase.code, 2);
  assert.match(statusBase.stderr, /--base/);
  const statusCi = await runWizard(['status', '--ci'], { cwd: repo, claude, env });
  assert.equal(statusCi.code, 2);
  assert.match(statusCi.stderr, /--ci/);

  // Non-git repo -> exit 1 + valid JSON, and leaves no .straddle-wizard directory behind.
  const nonGit = tempDir('cli-nongit');
  const nonGitRes = await runWizard(['review', '--base', 'HEAD', '--ci', '--json'], { cwd: nonGit, claude, env });
  assert.equal(nonGitRes.code, 1);
  assert.match(JSON.parse(nonGitRes.stdout).reason, /not inside a Git repository/i);
  assert.equal(existsSync(join(nonGit, '.straddle-wizard')), false);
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
  let stderr = '';
  let sentSigint = false;
  child.stdout.on('data', (d) => {
    stdout += d.toString('utf8');
    if (!sentSigint && stdout.includes('fake agent working')) {
      sentSigint = true;
      child.kill('SIGINT');
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const closed = Promise.withResolvers<number | null>();
  child.on('close', (c) => closed.resolve(c));
  try {
    const code = await waitForClose(child, closed.promise, () => `stdout=${stdout} stderr=${stderr}`);
    assert.equal(sentSigint, true);
    assert.equal(code, 130);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    const psOut = spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).stdout ?? '';
    assert.equal(psOut.includes('review-sigint-marker'), false, 'SIGINT should terminate review grandchildren');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

async function waitForFile(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

async function waitForClose(
  child: ReturnType<typeof spawn>,
  closed: Promise<number | null>,
  context: () => string,
  timeoutMs = 10_000,
): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          reject(new Error(`child did not close within ${timeoutMs}ms: ${context()}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('wizard review pre-launch SIGINT, SIGTERM, and SIGHUP during prepare emit valid CI JSON, clean source copies, prevent launch, and preserve prior reports', async () => {
  const priorReport = '# Straddle payment review\n\nStatus: clean\nPlan hash: none\nCode hash: 0\n<!-- PRIOR_SAVED -->\n';
  for (const [sig, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    const { repo, env } = reviewGitRepo(`cli-review-pre-${sig.toLowerCase()}`);
    commitChange(repo, { ...process.env, ...env }, 'src/legacy.ts', 'export const legacy = 1;\n', 'add legacy');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
    rmSync(join(repo, 'src', 'legacy.ts'));
    commitChange(repo, { ...process.env, ...env }, 'src/app.ts', 'export const app = 2;\n', 'modify app and delete legacy');
    writeFileSync(join(repo, 'straddle-payment-review.md'), priorReport);

    const bin = tempDir(`pre-claude-${sig.toLowerCase()}`);
    const launchMarker = join(bin, 'launched');
    writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { setTimeout(() => console.log('2.1.348 (Claude Code)'), 2000); return; }
if (args[0] === 'auth') { setTimeout(() => console.log(JSON.stringify({ loggedIn: true })), 2000); return; }
if (args[0] === 'plugin') { setTimeout(() => console.log('[]'), 2000); return; }
fs.writeFileSync(${JSON.stringify(launchMarker)}, JSON.stringify(args));
`, { mode: 0o755 });

    const child = spawn(process.execPath, [CLI, 'review', '--base', baseSha, '--client', 'claude', '--ci', '--json'], {
      cwd: repo,
      env: { ...process.env, ...env, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (c) => closed.resolve(c));

    try {
      const reviewsDir = join(repo, '.straddle-wizard', 'reviews');
      const hitWindow = await waitForFile(() => {
        if (!existsSync(reviewsDir)) return false;
        for (const name of readdirSync(reviewsDir)) {
          if (name === '.gitignore') continue;
          const sub = join(reviewsDir, name);
          if (existsSync(join(sub, 'review-scope', 'start', 'src', 'legacy.ts')) && !existsSync(join(sub, 'settings.json'))) {
            return true;
          }
        }
        return false;
      });
      assert.equal(hitWindow, true, `failed to catch prepare window for ${sig}`);
      child.kill(sig);

      const code = await waitForClose(child, closed.promise, () => `${sig}: stdout=${stdout} stderr=${stderr}`);
      assert.equal(code, expectedCode, `${sig}: stdout=${stdout} stderr=${stderr}`);
      assert.equal(stderr, '');
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, 'cancelled');
      assert.equal(parsed.blocking, true);
      assert.equal(parsed.exitCode, expectedCode);
      assert.equal(parsed.reportPath, null);
      assert.equal(existsSync(launchMarker), false, `${sig} must prevent agent launch`);
      assert.deepEqual(readdirSync(reviewsDir), ['.gitignore']);
      assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
});

test('wizard review pre-launch SIGTERM aborts stalled release download promptly with valid CI JSON and cleans source copies', async (t) => {
  const { repo, baseSha, env } = reviewGitRepo('cli-review-pre-fetch');
  commitChange(repo, { ...process.env, ...env }, 'src/pay.ts', 'export const pay = 4;\n', 'pay');
  const priorReport = '# Straddle payment review\n\nStatus: clean\nPlan hash: none\nCode hash: 0\n';
  writeFileSync(join(repo, 'straddle-payment-review.md'), priorReport);

  let requestReceived = false;
  const server = createServer((_req, _res) => { requestReceived = true; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  const claude = fakeClaude();
  const cacheHome = tempDir('cli-review-stalled-cache');

  const child = spawn(process.execPath, [CLI, 'review', '--base', baseSha, '--client', 'claude', '--ci', '--json'], {
    cwd: repo,
    env: {
      ...process.env,
      ...env,
      STRADDLE_WIZARD_OFFLINE: '0',
      STRADDLE_WIZARD_BUNDLE: '',
      STRADDLE_WIZARD_RELEASES: `http://127.0.0.1:${port}/releases`,
      XDG_CACHE_HOME: cacheHome,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      NO_COLOR: '1',
      FAKE_CLAUDE_STATE: claude.state,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const closed = Promise.withResolvers<number | null>();
  child.on('close', (c) => closed.resolve(c));

  try {
    assert.equal(await waitForFile(() => requestReceived), true);
    const started = Date.now();
    child.kill('SIGTERM');
    const code = await waitForClose(child, closed.promise, () => `stdout=${stdout} stderr=${stderr}`);
    assert.ok(Date.now() - started < 5000, 'SIGTERM during release fetch should not wait for network timeout');
    assert.equal(code, 143);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'cancelled');
    assert.equal(parsed.exitCode, 143);
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'reviews')), ['.gitignore']);
    assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('listReleases and downloadRelease abort stalled HTTP requests promptly on AbortSignal', async (t) => {
  const listAbort = new AbortController();
  const dlAbort = new AbortController();
  const downloads = new Set<string>();
  let closedSockets = 0;
  const server = createServer((req, _res) => {
    req.on('close', () => { closedSockets++; });
    if (req.url === '/a.zip' || req.url === '/SHA256SUMS') {
      downloads.add(req.url);
      if (downloads.size === 2) dlAbort.abort('SIGTERM');
    } else {
      listAbort.abort('SIGTERM');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  const netEnv: NodeJS.ProcessEnv = { STRADDLE_WIZARD_OFFLINE: '0', STRADDLE_WIZARD_RELEASES: `http://127.0.0.1:${port}/releases` };

  const listStarted = Date.now();
  await assert.rejects(() => listReleases(netEnv, {}, listAbort.signal));
  assert.ok(Date.now() - listStarted < 2000, 'listReleases must abort promptly when signal fires');

  const dlStarted = Date.now();
  const dl = await downloadRelease(
    { tag: 'v0.1.99', version: '0.1.99', page: 'http://127.0.0.1/tag/v0.1.99', archiveUrl: `http://127.0.0.1:${port}/a.zip`, sumsUrl: `http://127.0.0.1:${port}/SHA256SUMS`, notes: '' },
    netEnv,
    dlAbort.signal,
  );
  assert.ok(Date.now() - dlStarted < 2000, 'downloadRelease must abort promptly when signal fires');
  assert.equal(dl.ok, false);
  assert.equal(await waitForFile(() => closedSockets >= 3, 2000), true);
});

test('wizard review live-child SIGTERM and SIGHUP emit cancelled CI JSON, clean grandchildren (including reparented) and copies, and escalate repeated signals', async () => {
  const priorReport = '# Straddle payment review\n\nStatus: clean\nPlan hash: none\nCode hash: 0\n<!-- LIVE_PRIOR -->\n';
  for (const [sig, expectedCode, trapFirst, reparentGrandchild] of [
    ['SIGTERM', 143, false, false],
    ['SIGHUP', 129, false, false],
    ['SIGTERM', 143, true, false],
    ['SIGTERM', 143, false, true],
  ] as const) {
    const tag = `${sig.toLowerCase()}-${reparentGrandchild ? 'reparent' : trapFirst ? 'escalate' : 'clean'}`;
    const { repo, baseSha, env } = reviewGitRepo(`cli-review-live-${tag}`);
    commitChange(repo, { ...process.env, ...env }, 'src/pay.ts', 'export const pay = 5;\n', 'pay');
    writeFileSync(join(repo, 'straddle-payment-review.md'), priorReport);
    const marker = `review-live-${tag}-${process.pid}`;
    const bin = tempDir(`live-claude-${tag}`);
    const readyFile = join(bin, 'ready');
    const readyTmp = join(bin, 'ready.tmp');
    const trappedFile = join(bin, 'trapped');
    const gcScript = reparentGrandchild
      ? `const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(trappedFile)}, 'gc-trapped'); }); fs.writeFileSync(${JSON.stringify(readyTmp)}, String(process.pid)); fs.renameSync(${JSON.stringify(readyTmp)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`
      : `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(readyTmp)}, String(process.pid)); fs.renameSync(${JSON.stringify(readyTmp)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`;
    writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.348 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (args[0] === 'plugin') { console.log('[]'); process.exit(0); }
${trapFirst ? `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(trappedFile)}, 'trapped'); });` : ''}
spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}, '--', ${JSON.stringify(marker)}], { stdio: ${reparentGrandchild ? "['ignore', 'inherit', 'inherit']" : "'ignore'"} });
setInterval(() => {}, 1000);
`, { mode: 0o755 });

    const child = spawn(process.execPath, [CLI, 'review', '--base', baseSha, '--client', 'claude', '--ci', '--json'], {
      cwd: repo,
      env: { ...process.env, ...env, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (c) => closed.resolve(c));

    let gcPid = 0;
    try {
      const ready = await waitForFile(() => existsSync(readyFile));
      assert.equal(ready, true, `${tag}: live child and grandchild did not signal readiness`);
      gcPid = Number(readFileSync(readyFile, 'utf8').trim());
      child.kill(sig);
      if (trapFirst || reparentGrandchild) {
        assert.equal(await waitForFile(() => existsSync(trappedFile)), true, `${tag}: first ${sig} was not trapped`);
        child.kill(sig);
      }

      const code = await waitForClose(child, closed.promise, () => `${tag}: stdout=${stdout} stderr=${stderr}`);
      assert.equal(code, expectedCode, `${tag}: stdout=${stdout} stderr=${stderr}`);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, 'cancelled');
      assert.equal(parsed.blocking, true);
      assert.equal(parsed.exitCode, expectedCode);
      assert.equal(parsed.reportPath, null);
      const reviewsDir = join(repo, '.straddle-wizard', 'reviews');
      assert.deepEqual(readdirSync(reviewsDir), ['.gitignore']);
      assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
      const psOut = spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).stdout ?? '';
      assert.equal(psOut.includes(marker), false, `${tag}: ${sig} should terminate review grandchildren`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (Number.isInteger(gcPid) && gcPid > 0) {
        try { process.kill(gcPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  }
});
