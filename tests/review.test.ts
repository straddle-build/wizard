import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import type { Bundle } from '../src/bundle.ts';
import { reviewCommand } from '../src/clients.ts';
import { discover } from '../src/discovery.ts';
import { resolveExecutable } from '../src/exec-path.ts';
import { findBundle } from '../src/journey.ts';
import { approvalHash } from '../src/progress.ts';
import { cleanReviewReport, codeHash, currentBaseline, diffHeadTreeHash, ensureBaseline, formatReviewSummary, parseReport, parseReviewFindings, pruneReviewArtifacts, readReviewedUnifiedDiff, reviewErrorResult, runRef, runStandaloneReview, saveReport, validateBaseRef, writeDiffReviewScope, writeReviewScope } from '../src/review.ts';
import { followCodex } from '../src/codex.ts';
import { CLI, SKILLS_SOURCE, fakeClaude, nextRepo, readReceipt, runWizard, tempDir } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';

const HASH = 'a'.repeat(64);
const REPORT = ['# Straddle payment review', '', 'Status: findings', `Plan hash: ${HASH}`, `Code hash: ${'b'.repeat(64)}`, '', '| Severity | File:line | Risk | Fix |', '| --- | --- | --- | --- |', '| High | src/refund.ts:9 | any user can refund any order | check the order owner |'];
const BEGIN = 'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}';
const END = 'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}';
const handoff = (status: string) => `STRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"${status}","report":"straddle-payment-review.md: summary"}`;
const printed = (report: string[], status = 'findings') => ['Here is the review.', BEGIN, ...report, END, handoff(status)].join('\n');
const posixOnly = { skip: process.platform === 'win32' && 'needs POSIX symlinks or shell shims' };

test('a printed report is accepted only as the contract says: the last complete block, its handoff, its header lines', () => {
  assert.deepEqual(parseReport(printed(REPORT)), { ok: true, payload: `${REPORT.join('\n')}\n`, status: 'findings', statusLine: 'findings', planHash: HASH, codeHash: 'b'.repeat(64) });
  // Carriage returns go; the last of two complete blocks counts.
  const older = REPORT.map((l) => l.replace('findings', 'clean'));
  const both = [BEGIN, ...older, END, handoff('clean'), BEGIN, ...REPORT.map((l) => `${l}\r`), END, handoff('findings')].join('\n');
  const last = parseReport(both);
  assert.equal(last.ok ? last.payload : last.reason, `${REPORT.join('\n')}\n`);
  const rejected = (raw: string) => { const r = parseReport(raw); return r.ok ? 'accepted' : r.reason; };
  assert.equal(rejected('No report here.'), 'the review printed no report');
  assert.equal(rejected([BEGIN, ...REPORT, handoff('findings')].join('\n')), 'the report has no end line');
  assert.equal(rejected([BEGIN, ...REPORT.slice(0, 3), BEGIN, ...REPORT, END, handoff('findings')].join('\n')), 'a second report begins inside the report');
  assert.equal(rejected(printed(REPORT, 'clean')), 'no handoff with status findings follows the report');
  assert.equal(rejected([BEGIN, ...REPORT, END].join('\n')), 'no handoff with status findings follows the report');
  assert.equal(rejected(printed(['```markdown', ...REPORT, '```'])), 'the report has no "# Straddle payment review" heading');
  assert.equal(rejected(printed(REPORT.filter((l) => !l.startsWith('Code hash')))), 'the report lacks its Status, Plan hash or Code hash line');
  assert.equal(rejected(printed(REPORT.map((l) => (l.startsWith('Status') ? 'Status: fine' : l)))), 'the report lacks its Status, Plan hash or Code hash line');
  assert.equal(rejected(printed([...REPORT, 'x'.repeat(64 * 1024)])), 'the report is over 64 KiB');
  // A delimiter for another skill or file is not this report's.
  assert.equal(rejected(printed(REPORT).replace('"file":"straddle-payment-review.md"', '"file":"src/app.ts"')), 'the review printed no report');
  const incomplete = parseReport(printed(REPORT.map((l) => (l.startsWith('Status') ? 'Status: incomplete (no session baseline)' : l.startsWith('Code hash') ? 'Code hash: none' : l)), 'incomplete'));
  assert.deepEqual(incomplete.ok && [incomplete.status, incomplete.statusLine, incomplete.codeHash], ['incomplete', 'incomplete (no session baseline)', null]);
});

test('parseReport strips one blank line before the heading and rejects control lines in the report', () => {
  const parsed = parseReport(printed(['', ...REPORT]).replaceAll('\n', '\r\n'));
  assert.equal(parsed.ok && parsed.payload, `${REPORT.join('\n')}\n`);
  assert.equal(parseReport(printed(['', '', ...REPORT])).ok, false);
  for (const control of ['STRADDLE_PROGRESS {}', handoff('findings'), '  STRADDLE_ABORT {}', 'STRADDLE_REPORT_END {"skill":"other"}', 'STRADDLE_UNKNOWN']) {
    assert.equal(parseReport(printed([...REPORT, control])).ok, false, control);
  }
});

test('a fenced example report and handoff cannot replace a real report or stand in for one', () => {
  const example = ['~~~markdown', printed(REPORT.map((l) => l.replace('findings', 'clean')), 'clean'), '~~~'].join('\n');
  assert.deepEqual(parseReport(example), { ok: false, reason: 'the review printed no report' });
  assert.deepEqual(parseReport(`${printed(REPORT)}\n${example}`), parseReport(printed(REPORT)));
});

test('parseReport ignores trailing STRADDLE_HANDOFF inside fenced code blocks', () => {
  const fencedOnly = [BEGIN, ...REPORT, END, '```text', handoff('findings'), '```'].join('\n');
  const rejected = parseReport(fencedOnly);
  assert.deepEqual(rejected, { ok: false, reason: 'no handoff with status findings follows the report' });

  const realFollowedByFenced = [
    BEGIN,
    ...REPORT,
    END,
    handoff('findings'),
    '~~~markdown',
    handoff('clean'),
    '~~~',
  ].join('\r\n');
  const accepted = parseReport(realFollowedByFenced);
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.status, 'findings');
});

test('the saved report replaces only a regular file: a symlink at its name is refused and its target untouched', posixOnly, () => {
  const repo = tempDir('review-save');
  mkdirSync(join(repo, '.straddle-wizard'));
  assert.deepEqual(saveReport(repo, 'first\n'), { ok: true });
  assert.deepEqual(saveReport(repo, 'second\n'), { ok: true });
  assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), 'second\n');
  const linked = tempDir('review-link');
  mkdirSync(join(linked, '.straddle-wizard'));
  mkdirSync(join(linked, 'src'));
  writeFileSync(join(linked, 'src', 'app.ts'), 'export const app = 1;\n');
  symlinkSync('src/app.ts', join(linked, 'straddle-payment-review.md'));
  assert.deepEqual(saveReport(linked, '# Straddle payment review\n'), { ok: false, reason: "straddle-payment-review.md in the repository isn't a regular file, so I didn't replace it" });
  assert.equal(readFileSync(join(linked, 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n');
});

function gitRepo(label: string): { repo: string; env: NodeJS.ProcessEnv } {
  const repo = realpathSync(tempDir(label));
  // No user identity anywhere: the baseline still commits.
  const env = { ...process.env, HOME: tempDir(`${label}-home`), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: tempDir(`${label}-xdg`) };
  delete env.GIT_AUTHOR_NAME; delete env.GIT_AUTHOR_EMAIL; delete env.GIT_COMMITTER_NAME; delete env.GIT_COMMITTER_EMAIL;
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  mkdirSync(join(repo, '.straddle-wizard'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 1;\n');
  return { repo, env };
}

// The Wizard reads only whether a bundle carries session-state.mjs to pick the code hash rules Go Live will use.
function reviewBundle(node: boolean): Bundle {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const path = tempDir('review-bundle');
  const scripts = join(path, 'skills', 'straddle-payment-review', 'scripts');
  mkdirSync(scripts, { recursive: true });
  if (node) writeFileSync(join(scripts, 'session-state.mjs'), '');
  return { ...check.bundle, path };
}

// A PATH directory with Git and no shell. Git for Windows' launchers find their install from their own location, so on
// Windows it is the install's `cmd` directory rather than a link.
function gitOnlyDir(git: string): string {
  if (process.platform !== 'win32') {
    const bin = tempDir('only-git');
    symlinkSync(git, join(bin, 'git'));
    return bin;
  }
  const dir = [dirname(git), resolve(dirname(git), '..', 'cmd'), resolve(dirname(git), '..', '..', 'cmd')]
    .find((d) => resolveExecutable('git', { PATH: d }) && !resolveExecutable('bash', { PATH: d }));
  assert.ok(dir, `no directory beside ${git} holds Git without Bash`);
  return dir;
}

for (const node of [false, true]) {
  test(`payment review with a ${node ? 'session-state.mjs' : '0.1.x'} bundle runs with only Git on PATH and leaves the index and working tree intact`, () => {
    const bundle = reviewBundle(node);
    const { repo, env } = gitRepo('no-shell');
    const head = gitCommitAll(repo, env, 'start');
    const git = resolveExecutable('git', env);
    assert.ok(git);
    const onlyGit = { ...env, [Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH']: gitOnlyDir(git) };
    writeFileSync(join(repo, 'src/app.ts'), 'unstaged\n');
    const index = readFileSync(join(repo, '.git/index'));
    const start = ensureBaseline(repo, 'no-shell', bundle, onlyGit, [], true);
    assert.ok(start.ok, JSON.stringify(start));
    const { snapshot } = start.baseline;
    assert.equal(execFileSync('git', ['rev-parse', `${snapshot}^`], { cwd: repo, encoding: 'utf8' }).trim(), head);
    assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'unstaged\n');
    writeFileSync(join(repo, 'src/app.ts'), 'changed\n');
    const blob = execFileSync('git', ['hash-object', '--no-filters', 'src/app.ts'], { cwd: repo, encoding: 'utf8' }).trim();
    const hash = codeHash(repo, bundle, snapshot, onlyGit, []);
    assert.ok(hash.ok, JSON.stringify(hash));
    const dir = join(repo, '.straddle-wizard', 'scope');
    assert.deepEqual(writeReviewScope(repo, bundle, snapshot, 'none', onlyGit, [], dir), hash);
    assert.equal(readFileSync(join(dir, 'changes.txt'), 'utf8'), `code-hash ${hash.hash}\nmodified src/app.ts\n`);
    assert.equal(readFileSync(join(dir, 'start/src/app.ts'), 'utf8'), 'unstaged\n');
    assert.deepEqual(readFileSync(join(repo, '.git/index')), index);
    assert.notEqual(spawnSync('git', ['cat-file', '-e', blob], { cwd: repo }).status, 0);
  });
}

test('an empty payment review hashes a single newline', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('empty-review');
  rmSync(join(repo, 'src/app.ts'));
  const start = ensureBaseline(repo, 'empty', check.bundle, env, [], true);
  assert.ok(start.ok, JSON.stringify(start));
  assert.deepEqual(codeHash(repo, check.bundle, start.baseline.snapshot, env, []), {
    ok: true, hash: '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b',
  });
});

test('payment review refuses symlinked wizard and exclude paths without changing their targets', posixOnly, () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('review-exclude-links');
  const wizard = join(repo, '.straddle-wizard');
  const outside = tempDir('outside-review');
  const baseline = join(outside, 'session-baseline.json');
  writeFileSync(baseline, 'untouched');
  rmSync(wizard, { recursive: true });
  symlinkSync(outside, wizard);
  assert.equal(ensureBaseline(repo, 'link', check.bundle, env, [], true).ok, false);
  assert.equal(readFileSync(baseline, 'utf8'), 'untouched');
  rmSync(wizard);
  mkdirSync(wizard);
  const excludes = join(wizard, 'payment-review-exclude');
  symlinkSync(baseline, excludes);
  assert.deepEqual(ensureBaseline(repo, 'link', check.bundle, env, [], true), { ok: false, reason: ".straddle-wizard/payment-review-exclude isn't a regular file" });
  assert.equal(readFileSync(baseline, 'utf8'), 'untouched');
});

test('a stale exclusion file holding a carriage return is replaced on the next try, and a line break in an --exclude path is refused', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('review-stale-excludes');
  const excludes = join(repo, '.straddle-wizard', 'payment-review-exclude');
  writeFileSync(excludes, 'bad\r\npattern\r\n');
  const start = ensureBaseline(repo, 'stale', check.bundle, env, ['docs/'], true);
  assert.ok(start.ok, JSON.stringify(start));
  const written = readFileSync(excludes, 'utf8');
  assert.equal(written, '^docs$\n');
  assert.deepEqual(codeHash(repo, check.bundle, start.baseline.snapshot, env, ['a\rb']), { ok: false, reason: 'an --exclude path holds a line break' });
  assert.equal(readFileSync(excludes, 'utf8'), written);
});

test('bad paths fail before storing even an earlier file or symlink', { skip: process.platform === 'win32' }, () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('review-unsafe');
  symlinkSync('src/app.ts', join(repo, 'a'));
  for (const name of ['z\nbad', 'z\rbad', '"quoted']) {
    writeFileSync(join(repo, name), 'unsupported');
    const result = ensureBaseline(repo, 'unsafe', check.bundle, env, [], true);
    assert.deepEqual(result, { ok: false, reason: `unsupported path: ${name}` });
    assert.match(execFileSync('git', ['count-objects'], { cwd: repo, encoding: 'utf8' }), /^0 objects/);
    rmSync(join(repo, name));
  }
  chmodSync(join(repo, 'src/app.ts'), 0);
  if (process.getuid?.() !== 0) {
    assert.deepEqual(ensureBaseline(repo, 'unsafe', check.bundle, env, [], true), { ok: false, reason: 'cannot read src/app.ts' });
  }
});

test('one baseline per Wizard run: taken once, kept under the run ref across resumes, never by a repository hook, and a new run takes its own', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const bundle = check.bundle;
  const { repo, env } = gitRepo('review-base');
  const sentinel = join(repo, 'hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${sentinel}'\n`);
  chmodSync(join(repo, '.git', 'hooks', 'reference-transaction'), 0o755);
  const run = '6f1c2a3b-0000-4000-8000-000000000001';
  const first = ensureBaseline(repo, run, bundle, env, [], true);
  assert.ok(first.ok && first.created, JSON.stringify(first));
  const saved = readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8');
  assert.equal(JSON.parse(saved).snapshot, execFileSync('git', ['rev-parse', runRef(run)], { cwd: repo, encoding: 'utf8' }).trim());
  assert.equal(JSON.parse(saved).head, null);
  assert.equal(existsSync(sentinel), false, 'the repository hook ran');
  const start = codeHash(repo, bundle, first.baseline.snapshot, env, []);
  // A session edit after the baseline: the resume keeps the start, so the edit stays attributed to the session.
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  const again = ensureBaseline(repo, run, bundle, env, [], false);
  assert.deepEqual(again, { ok: true, baseline: first.baseline, created: false });
  assert.equal(readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8'), saved);
  const now = codeHash(repo, bundle, first.baseline.snapshot, env, []);
  assert.ok(start.ok && now.ok && start.hash !== now.hash);
  const next = ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000002', bundle, env, [], true);
  assert.ok(next.ok && next.created && next.baseline.snapshot !== first.baseline.snapshot);
});

test('sensitive and --exclude paths never enter the snapshot or the review scope, at start or after a resume adds a glob', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-exclusions');
  const marker = 'zqsentinel-not-a-secret';
  const sensitive = ['.npmrc', 'id_rsa', 'certs/certificate.CRT', 'deploy/.ssh/config', 'app/Secrets.json', 'infra/prod.tfvars'];
  const globbed = ['fixtures/[draft].ts', 'notes/a.md', 'deep/x/notes/b.md'];
  const later = 'src/legacy.ts';
  for (const rel of [...sensitive, ...globbed, later]) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), `${marker}\n`);
  }
  // `*` stays within one directory, `**/` matches zero or more, and brackets are literal.
  const exclude = ['fixtures/[draft].ts', '**/notes/*.md'];
  const run = '6f1c2a3b-0000-4000-8000-000000000007';
  const first = ensureBaseline(repo, run, check.bundle, env, exclude, true);
  assert.ok(first.ok, JSON.stringify(first));
  const stored = execFileSync('git', ['ls-tree', '-r', '--name-only', first.baseline.snapshot], { cwd: repo, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(stored.sort(), ['src/app.ts', later].sort());
  for (const rel of [...sensitive, ...globbed, later, 'src/app.ts']) writeFileSync(join(repo, rel), `${marker} changed\n`);
  // A resume adds a glob for a file already in the snapshot: its old bytes never reach the scope.
  const resumed = [...exclude, 'src/legacy.ts'];
  const dir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, resumed, dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(readFileSync(join(dir, 'changes.txt'), 'utf8').split('\n').slice(1), ['modified src/app.ts', '']);
  assert.deepEqual(readdirSync(join(dir, 'start'), { recursive: true }).map((p) => p.replaceAll('\\', '/')).sort(), ['src', 'src/app.ts']);
  const now = codeHash(repo, check.bundle, first.baseline.snapshot, env, resumed);
  assert.ok(now.ok && scope.ok && now.hash === scope.hash);
  assert.deepEqual(writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, ['a\nb'], dir), { ok: false, reason: 'an --exclude path holds a line break' });
});

test('a Wizard run on a subdirectory scopes and excludes paths from that directory, never another app in the repository', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo: root, env } = gitRepo('review-nested');
  const shop = join(root, 'apps', 'shop');
  for (const [rel, text] of [['apps/shop/checkout.ts', 'server amount\n'], ['apps/other/app.ts', 'other app\n']] as const) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['add', 'apps'], { cwd: root, env });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'start'], { cwd: root, env });
  mkdirSync(join(shop, 'private'));
  writeFileSync(join(shop, 'private', 'customer.txt'), 'zqsentinel before\n');
  const run = '6f1c2a3b-0000-4000-8000-000000000008';
  const first = ensureBaseline(shop, run, check.bundle, env, ['private/**'], true);
  assert.ok(first.ok, JSON.stringify(first));
  assert.deepEqual(execFileSync('git', ['ls-tree', '-r', '--full-tree', '--name-only', first.baseline.snapshot], { cwd: root, encoding: 'utf8' }).trim().split('\n'), ['checkout.ts']);
  for (const rel of ['apps/shop/private/customer.txt', 'apps/shop/checkout.ts', 'apps/other/app.ts']) writeFileSync(join(root, rel), 'changed\n');
  const dir = join(shop, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(shop, check.bundle, first.baseline.snapshot, 'none', env, ['private/**'], dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(readFileSync(join(dir, 'changes.txt'), 'utf8').split('\n').slice(1), ['modified checkout.ts', '']);
  assert.deepEqual(readdirSync(join(dir, 'start'), { recursive: true }), ['checkout.ts']);
  assert.equal(readFileSync(join(dir, 'start', 'checkout.ts'), 'utf8'), 'server amount\n');
});

test('the snapshot and the review scope exclude exactly the --exclude paths discovery excludes, Unicode included', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-unicode');
  const paths = ['private/a.txt', 'private/猫.txt', 'private/😀.txt', 'private/ab.txt', 'emoji/😀.txt', 'emoji/猫猫.txt', 'emoji/猫.txt',
    'deep/x/notes/b.md', 'notes/猫.md', 'notes/sub/c.md', 'fixtures/[draft].ts', 'fixtures/d.ts', 'docs/猫/readme.md', 'docs/a/readme.md'];
  const exclude = ['private/?.txt', 'emoji/??.txt', '**/notes/*.md', 'fixtures/[draft].ts', 'docs/猫'];
  for (const rel of paths) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), 'zqsentinel before\n');
  }
  const hidden = discover(repo, exclude).excluded.filter((e) => e.reason === 'configured sensitive path').map((e) => e.path);
  const expected = ['src/app.ts', ...paths.filter((p) => !hidden.some((h) => p === h || p.startsWith(`${h}/`)))].sort();
  assert.deepEqual(expected, ['docs/a/readme.md', 'emoji/猫.txt', 'fixtures/d.ts', 'notes/sub/c.md', 'private/ab.txt', 'private/😀.txt', 'src/app.ts'].sort());
  const run = '6f1c2a3b-0000-4000-8000-000000000009';
  const first = ensureBaseline(repo, run, check.bundle, env, exclude, true);
  assert.ok(first.ok, JSON.stringify(first));
  const stored = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', first.baseline.snapshot], { cwd: repo, encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(stored, expected);
  for (const rel of paths) writeFileSync(join(repo, rel), 'zqsentinel after\n');
  const dir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, exclude, dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(readFileSync(join(dir, 'changes.txt'), 'utf8').trim().split('\n').slice(1).sort(), expected.filter((p) => p !== 'src/app.ts').map((p) => `modified ${p}`).sort());
});

test('a file under a symlinked parent directory is never read: its target bytes reach neither the snapshot nor the review scope', posixOnly, () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  for (const where of ['outside', 'sensitive'] as const) {
    const { repo, env } = gitRepo(`review-symlink-${where}`);
    mkdirSync(join(repo, 'lib'));
    writeFileSync(join(repo, 'lib', 'pay.ts'), 'tracked public bytes\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, env });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'start'], { cwd: repo, env });
    const target = where === 'outside' ? realpathSync(tempDir('review-symlink-target')) : join(repo, '.secrets');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'pay.ts'), `zqsentinel private ${where}\n`);
    const privateBlob = execFileSync('git', ['hash-object', '--no-filters', join(target, 'pay.ts')], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('rm', ['-r', join(repo, 'lib')]);
    symlinkSync(target, join(repo, 'lib'));
    const run = `6f1c2a3b-0000-4000-8000-00000000001${where === 'outside' ? 0 : 1}`;
    const first = ensureBaseline(repo, run, check.bundle, env, [], true);
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal(execFileSync('git', ['cat-file', '-t', `${first.baseline.snapshot}:lib`], { cwd: repo, encoding: 'utf8' }).trim(), 'blob');
    writeFileSync(join(target, 'pay.ts'), 'zqsentinel private changed\n');
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
    const dir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
    const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, [], dir);
    assert.ok(scope.ok, JSON.stringify(scope));
    assert.deepEqual(readFileSync(join(dir, 'changes.txt'), 'utf8').trim().split('\n').slice(1), ['modified src/app.ts']);
    assert.notEqual(spawnSync('git', ['cat-file', '-e', privateBlob], { cwd: repo }).status, 0, `${where} target bytes were stored`);
  }
});

test('the review scope is written before launch from raw bytes: a configured clean filter, textconv and hook never run', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-scope');
  const run = '6f1c2a3b-0000-4000-8000-000000000003';
  const first = ensureBaseline(repo, run, check.bundle, env, [], true);
  assert.ok(first.ok);
  writeFileSync(join(repo, '.gitattributes'), '*.ts filter=trap diff=trap\n');
  for (const [key, value] of [['filter.trap.clean', 'touch ran-clean; cat'], ['filter.trap.smudge', 'touch ran-smudge; cat'], ['diff.trap.textconv', 'touch ran-textconv; cat'], ['core.hooksPath', join(repo, '.git', 'trap-hooks')]] as const) execFileSync('git', ['config', key, value], { cwd: repo });
  mkdirSync(join(repo, '.git', 'trap-hooks'));
  writeFileSync(join(repo, '.git', 'trap-hooks', 'post-index-change'), '#!/bin/sh\ntouch ran-hook\n');
  chmodSync(join(repo, '.git', 'trap-hooks', 'post-index-change'), 0o755);
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  const dir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, [], dir);
  const now = codeHash(repo, check.bundle, first.baseline.snapshot, env, []);
  assert.ok(scope.ok && now.ok && scope.hash === now.hash, JSON.stringify(scope));
  assert.deepEqual(readFileSync(join(dir, 'changes.txt'), 'utf8').split('\n').slice(1), ['added .gitattributes', 'modified src/app.ts', '']);
  assert.equal(readFileSync(join(dir, 'start', 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n');
  assert.equal(readFileSync(join(dir, 'plan-hash.txt'), 'utf8'), 'none\n');
  assert.deepEqual(['ran-clean', 'ran-smudge', 'ran-textconv', 'ran-hook'].filter((f) => existsSync(join(repo, f))), []);
  // The positive control: an ordinary Git command in this repository runs the trap.
  execFileSync('git', ['add', 'src/app.ts'], { cwd: repo });
  assert.deepEqual(['ran-clean', 'ran-hook'].filter((f) => existsSync(join(repo, f))), ['ran-clean', 'ran-hook']);
});

test('a resume never erases scope: a missing or mismatched baseline file, or a run without one, fails closed and changes nothing', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('review-resume');
  const path = join(repo, '.straddle-wizard', 'session-baseline.json');
  const run = '6f1c2a3b-0000-4000-8000-000000000005';
  const first = ensureBaseline(repo, run, check.bundle, env, [], true);
  assert.ok(first.ok);
  const saved = readFileSync(path, 'utf8');
  // The run's file was replaced by hand: the resume refuses and leaves both the file and the run's ref.
  writeFileSync(path, saved.replace(first.baseline.snapshot, 'f'.repeat(40)));
  assert.deepEqual(ensureBaseline(repo, run, check.bundle, env, [], false), { ok: false, reason: `the baseline file no longer matches refs/straddle-wizard/${run}` });
  assert.equal(readFileSync(path, 'utf8'), saved.replace(first.baseline.snapshot, 'f'.repeat(40)));
  assert.equal(execFileSync('git', ['rev-parse', `refs/straddle-wizard/${run}`], { cwd: repo, encoding: 'utf8' }).trim(), first.baseline.snapshot);
  writeFileSync(path, saved);
  // A resumed run that never got a baseline takes none now (its code already changed) and keeps the file it found.
  assert.deepEqual(ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000006', check.bundle, env, [], false), { ok: false, reason: 'this run has no baseline from its first session' });
  assert.equal(readFileSync(path, 'utf8'), saved);
});

test('a new run in a repository the review cannot scope gets no baseline, and the earlier run\'s baseline file goes', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const { repo, env } = gitRepo('review-nested');
  assert.ok(ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000003', check.bundle, env, [], true).ok);
  execFileSync('git', ['init', '-q', join(repo, 'packages', 'pay')], { env });
  writeFileSync(join(repo, 'packages', 'pay', 'x.ts'), 'x\n');
  // The earlier run, resumed, keeps its baseline: its ref answers without a new snapshot.
  assert.ok(ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000003', check.bundle, env, [], false).ok);
  const r = ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000004', check.bundle, env, [], true);
  assert.deepEqual(r, { ok: false, reason: "submodule or nested repository at packages/pay/ isn't supported" });
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).trim(), 'refs/straddle-wizard/6f1c2a3b-0000-4000-8000-000000000003');
});

// Codex has no hook: the review's text comes from its session rollout log, read by the same follower the program
// session uses, in the shape Codex writes it (one output_text per assistant message, the block and handoff split).
test('a Codex review\'s printed report is read from its rollout log: the block and a later handoff, across messages', () => {
  const home = tempDir('codex-review-home');
  const repo = realpathSync(tempDir('codex-review-repo'));
  const events = join(tempDir('codex-review-events'), 'events.jsonl');
  const since = Date.now() - 1000;
  mkdirSync(join(home, 'sessions', '2026', '10', '04'), { recursive: true });
  const at = new Date().toISOString();
  const said = (t: string) => JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] } });
  writeFileSync(join(home, 'sessions', '2026', '10', '04', 'rollout-2026-10-04T01-00-00-01a0ee00-0000-7000-8000-000000000967.jsonl'), [
    JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: '01a0ee00-0000-7000-8000-000000000967', cwd: repo, timestamp: at } }),
    said(`Reviewing.\n${BEGIN}\n${REPORT.join('\n')}`),
    said(END),
    said(handoff('findings')),
  ].join('\n') + '\n');
  const rollout = followCodex({ ...process.env, CODEX_HOME: home }, repo, events, since, null).stop();
  assert.equal(rollout.session, '01a0ee00-0000-7000-8000-000000000967');
  const report = parseReport(rollout.text.join('\n'));
  assert.equal(report.ok ? report.payload : report.reason, `${REPORT.join('\n')}\n`);
});

test('payment review scopes modified and deleted files larger than 1 MiB without ENOBUFS', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-large-files');
  const largeStart = `${'a'.repeat(1023)}\n`.repeat(1536); // 1.5 MiB
  const largeDeleted = `${'b'.repeat(1023)}\n`.repeat(1536); // 1.5 MiB
  writeFileSync(join(repo, 'package-lock.json'), largeStart);
  writeFileSync(join(repo, 'legacy-lock.json'), largeDeleted);
  const run = '6f1c2a3b-0000-4000-8000-000000000012';
  const first = ensureBaseline(repo, run, check.bundle, env, [], true);
  assert.ok(first.ok, JSON.stringify(first));

  writeFileSync(join(repo, 'package-lock.json'), `${largeStart}updated\n`);
  rmSync(join(repo, 'legacy-lock.json'));
  const dir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, [], dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(
    readFileSync(join(dir, 'changes.txt'), 'utf8').trim().split('\n').slice(1).sort(),
    ['deleted legacy-lock.json', 'modified package-lock.json'],
  );
  assert.equal(readFileSync(join(dir, 'start', 'package-lock.json'), 'utf8'), largeStart);
  assert.equal(readFileSync(join(dir, 'start', 'legacy-lock.json'), 'utf8'), largeDeleted);
});

test('snapshot, compare and commit review apply the same directory, venv and normalized glob rules', () => {
  const bundle = reviewBundle(true);
  const { repo, env } = gitRepo('review-normalized-excludes');
  const skipped = ['src/private/data.ts', 'vault/token.txt', 'win/dir/keepout.ts', 'private/猫.txt', 'vendor/pay/a.ts',
    'packages/node_modules/lib.ts', 'dist/index.js', '.venv/package.py', 'tools/env/pyvenv.cfg', 'tools/env/data.py'];
  const kept = ['build', 'env/config.ts', 'private/𐀀.txt', 'src/app.ts'];
  for (const rel of [...skipped, ...kept]) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), 'excluded-bytes\n');
  }
  const base = gitCommitAll(repo, env, 'base');
  const exclude = ['src/private/', './vault/**', 'win\\dir\\', 'private/?.txt'];
  const run = '6f1c2a3b-0000-4000-8000-000000000013';
  const first = ensureBaseline(repo, run, bundle, env, exclude, true);
  assert.ok(first.ok, JSON.stringify(first));
  const stored = execFileSync('git', ['ls-tree', '-rz', '--name-only', first.baseline.snapshot], { cwd: repo, encoding: 'utf8' });
  assert.deepEqual(stored.split('\0').filter(Boolean), kept);
  for (const rel of [...skipped, ...kept]) writeFileSync(join(repo, rel), 'changed\n');
  gitCommitAll(repo, env, 'changed');
  execFileSync('git', ['init', '-q', join(repo, 'vendor', 'nested')], { env });
  const dir = join(repo, '.straddle-wizard', 'scope');
  const scope = writeReviewScope(repo, bundle, first.baseline.snapshot, 'none', env, exclude, dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  const changes = `code-hash ${scope.hash}\n${kept.map((path) => `modified ${path}\n`).join('')}`;
  assert.equal(readFileSync(join(dir, 'changes.txt'), 'utf8'), changes);
  rmSync(join(repo, 'tools/env/pyvenv.cfg'));
  const diff = writeDiffReviewScope(repo, base, env, exclude, dir);
  assert.ok(diff.ok, JSON.stringify(diff));
  assert.equal(readFileSync(join(dir, 'changes.txt'), 'utf8'), changes);
});

test('a tracked file replaced by a generated directory reads as deleted with session-state.mjs, and stays unsupported with a 0.1.x bundle', () => {
  const bundle = reviewBundle(true);
  const { repo, env } = gitRepo('review-file-to-dir');
  for (const name of ['coverage', 'env']) writeFileSync(join(repo, name), 'file\n');
  gitCommitAll(repo, env, 'files');
  const start = ensureBaseline(repo, 'file-to-dir', bundle, env, [], true);
  assert.ok(start.ok, JSON.stringify(start));
  for (const name of ['coverage', 'env']) {
    rmSync(join(repo, name));
    mkdirSync(join(repo, name));
  }
  writeFileSync(join(repo, 'coverage', 'lcov.info'), 'generated\n');
  writeFileSync(join(repo, 'env', 'pyvenv.cfg'), 'home = /usr/bin\n');
  const dir = join(repo, '.straddle-wizard', 'scope');
  const scope = writeReviewScope(repo, bundle, start.baseline.snapshot, 'none', env, [], dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.equal(readFileSync(join(dir, 'changes.txt'), 'utf8'), `code-hash ${scope.hash}\ndeleted coverage\ndeleted env\n`);
  assert.deepEqual(codeHash(repo, reviewBundle(false), start.baseline.snapshot, env, []), { ok: false, reason: "submodule or nested repository at coverage isn't supported" });
});

test('with a 0.1.x bundle, whose Bash session-state hashes generated directories, the snapshot and the scope keep them', () => {
  const bundle = reviewBundle(false);
  const { repo, env } = gitRepo('review-legacy-dirs');
  const kept = ['build/out.js', 'env/pyvenv.cfg', 'env/x.py', 'node_modules/m/index.js', 'src/app.ts', 'vendor/pay/a.ts'];
  for (const rel of kept) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), 'before\n');
  }
  writeFileSync(join(repo, '.straddle-wizard', 'notes.md'), 'wizard state\n');
  const start = ensureBaseline(repo, 'legacy', bundle, env, [], true);
  assert.ok(start.ok, JSON.stringify(start));
  const stored = execFileSync('git', ['ls-tree', '-rz', '--name-only', start.baseline.snapshot], { cwd: repo, encoding: 'utf8' });
  assert.deepEqual(stored.split('\0').filter(Boolean), kept);
  for (const rel of kept) writeFileSync(join(repo, rel), 'after\n');
  const dir = join(repo, '.straddle-wizard', 'scope');
  const scope = writeReviewScope(repo, bundle, start.baseline.snapshot, 'none', env, [], dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.equal(readFileSync(join(dir, 'changes.txt'), 'utf8'), `code-hash ${scope.hash}\n${kept.map((path) => `modified ${path}\n`).join('')}`);
  assert.equal(readFileSync(join(dir, 'start', 'vendor', 'pay', 'a.ts'), 'utf8'), 'before\n');
  const node = codeHash(repo, reviewBundle(true), start.baseline.snapshot, env, []);
  assert.ok(node.ok && node.hash !== scope.hash, JSON.stringify(node));
});

test('baseline, currentBaseline, codeHash, and writeReviewScope ignore git and bash shims in repo node_modules/.bin', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-git-shim');
  const repoBin = join(repo, 'node_modules', '.bin');
  const nestedBin = join(repo, 'packages', 'api', 'node_modules', '.bin');
  mkdirSync(repoBin, { recursive: true });
  mkdirSync(nestedBin, { recursive: true });
  const shimHit = join(repo, 'review-shim-ran');
  for (const dir of [repoBin, nestedBin]) {
    for (const bin of ['git', 'bash']) {
      const target = join(dir, bin);
      writeFileSync(target, `#!/bin/sh\necho "${dir}/${bin}" >> '${shimHit}'\nexit 42\n`);
      chmodSync(target, 0o755);
    }
  }
  const poisonedEnv = { ...env, PATH: [repoBin, nestedBin, './node_modules/.bin', env.PATH ?? ''].join(delimiter) };
  const run = '6f1c2a3b-0000-4000-8000-000000000014';

  const first = ensureBaseline(repo, run, check.bundle, poisonedEnv, [], true);
  assert.ok(first.ok, JSON.stringify(first));
  assert.ok(currentBaseline(repo, run, poisonedEnv) !== null);

  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  const hash = codeHash(repo, check.bundle, first.baseline.snapshot, poisonedEnv, []);
  assert.ok(hash.ok, JSON.stringify(hash));
  const scopeDir = join(repo, '.straddle-wizard', 'runs', run, 'review-scope');
  const scope = writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', poisonedEnv, [], scopeDir);
  assert.ok(scope.ok && scope.hash === hash.hash, JSON.stringify(scope));
  assert.equal(existsSync(shimHit), false);
});

function gitCommitAll(repo: string, env: NodeJS.ProcessEnv, message: string): string {
  execFileSync('git', ['add', '-A'], { cwd: repo, env });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', message], { cwd: repo, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env, encoding: 'utf8' }).trim();
}

test('writeDiffReviewScope computes added/modified/deleted changes, respects exclusions, and never touches session baselines or refs', () => {
  const { repo, env } = gitRepo('diff-scope');
  writeFileSync(join(repo, 'src', 'keep.ts'), 'export const keep = 1;\n');
  writeFileSync(join(repo, 'src', 'drop.ts'), 'export const drop = 1;\n');
  writeFileSync(join(repo, 'straddle-payment-review.md'), 'old report\n');
  const baseSha = gitCommitAll(repo, env, 'base');

  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  writeFileSync(join(repo, 'src', 'new.ts'), 'export const added = true;\n');
  rmSync(join(repo, 'src', 'drop.ts'));
  // Sensitive files and report/wizard files must never enter changes.txt or start/.
  writeFileSync(join(repo, '.env.local'), 'STRADDLE_API_KEY=sk_secret\n');
  mkdirSync(join(repo, 'certs'), { recursive: true });
  writeFileSync(join(repo, 'certs', 'tls.pem'), 'private key\n');
  mkdirSync(join(repo, 'private', 'nested'), { recursive: true });
  writeFileSync(join(repo, 'private', 'nested', 'data.ts'), 'excluded\n');
  writeFileSync(join(repo, 'straddle-payment-review.md'), 'updated report\n');
  writeFileSync(join(repo, 'straddle-go-live-report.md'), 'go live report\n');
  const headSha = gitCommitAll(repo, env, 'feature');

  const scopeDir = join(repo, '.straddle-wizard', 'reviews', 'r1', 'review-scope');
  const result = writeDiffReviewScope(repo, baseSha, env, ['private/**'], scopeDir);
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.scope.baseCommit, baseSha);
  assert.equal(result.scope.effectiveBaseCommit, baseSha);
  assert.equal(result.scope.headCommit, headSha);
  assert.deepEqual(result.scope.changes, [
    { kind: 'modified', path: 'src/app.ts' },
    { kind: 'deleted', path: 'src/drop.ts' },
    { kind: 'added', path: 'src/new.ts' },
  ]);
  assert.equal(
    readFileSync(join(scopeDir, 'changes.txt'), 'utf8'),
    `code-hash ${result.scope.hash}\nmodified src/app.ts\ndeleted src/drop.ts\nadded src/new.ts\n`,
  );
  assert.equal(readFileSync(join(scopeDir, 'plan-hash.txt'), 'utf8'), 'none\n');
  assert.equal(readFileSync(join(scopeDir, 'start', 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n');
  assert.equal(readFileSync(join(scopeDir, 'start', 'src', 'drop.ts'), 'utf8'), 'export const drop = 1;\n');
  assert.equal(existsSync(join(scopeDir, 'start', 'src', 'new.ts')), false);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, env, encoding: 'utf8' }).trim(), '');

  const recheck = diffHeadTreeHash(repo, ['private/**'], env);
  assert.ok(recheck.ok && recheck.hash === result.scope.hash && recheck.headCommit === headSha);
});

test('writeDiffReviewScope uses merge-base on diverged branches and baseCommit when HEAD is an ancestor of base', () => {
  const { repo, env } = gitRepo('diff-merge-base');
  const commonSha = gitCommitAll(repo, env, 'common');
  execFileSync('git', ['checkout', '-qb', 'feature'], { cwd: repo, env });
  writeFileSync(join(repo, 'src', 'pr.ts'), 'export const pr = 1;\n');
  const prSha = gitCommitAll(repo, env, 'pr commit');

  execFileSync('git', ['checkout', '-q', commonSha], { cwd: repo, env });
  execFileSync('git', ['checkout', '-qb', 'main-moved'], { cwd: repo, env });
  writeFileSync(join(repo, 'src', 'main-only.ts'), 'export const mainOnly = 1;\n');
  const mainSha = gitCommitAll(repo, env, 'main moved');

  // On feature branch comparing against moved main: merge-base === commonSha, so only src/pr.ts is in diff.
  execFileSync('git', ['checkout', '-q', 'feature'], { cwd: repo, env });
  const scopeDir = join(repo, '.straddle-wizard', 'reviews', 'div', 'review-scope');
  const diverged = writeDiffReviewScope(repo, 'main-moved', env, [], scopeDir);
  assert.ok(diverged.ok, diverged.ok ? '' : diverged.reason);
  assert.equal(diverged.scope.baseCommit, mainSha);
  assert.equal(diverged.scope.effectiveBaseCommit, commonSha);
  assert.equal(diverged.scope.headCommit, prSha);
  assert.deepEqual(diverged.scope.changes, [{ kind: 'added', path: 'src/pr.ts' }]);

  // When HEAD is an ancestor of base (merge-base === HEAD !== base), use baseCommit directly.
  execFileSync('git', ['checkout', '-q', commonSha], { cwd: repo, env });
  const ancestor = writeDiffReviewScope(repo, 'main-moved', env, [], scopeDir);
  assert.ok(ancestor.ok, ancestor.ok ? '' : ancestor.reason);
  assert.equal(ancestor.scope.effectiveBaseCommit, mainSha);
  assert.deepEqual(ancestor.scope.changes, [{ kind: 'deleted', path: 'src/main-only.ts' }]);
});

test('writeDiffReviewScope handles subdirectory --dir, empty diffs, and cleanReviewReport formatting', () => {
  const { repo: root, env } = gitRepo('diff-subdir');
  mkdirSync(join(root, 'apps', 'pay'), { recursive: true });
  mkdirSync(join(root, 'apps', 'other'), { recursive: true });
  writeFileSync(join(root, 'apps', 'pay', 'charge.ts'), 'export const v = 1;\n');
  writeFileSync(join(root, 'apps', 'other', 'x.ts'), 'export const x = 1;\n');
  const baseSha = gitCommitAll(root, env, 'base');

  writeFileSync(join(root, 'apps', 'other', 'x.ts'), 'export const x = 2;\n');
  gitCommitAll(root, env, 'other app only');

  const payDir = join(root, 'apps', 'pay');
  const emptyScope = writeDiffReviewScope(payDir, baseSha, env, [], join(payDir, '.straddle-wizard', 'reviews', 'e1', 'review-scope'));
  assert.ok(emptyScope.ok, emptyScope.ok ? '' : emptyScope.reason);
  assert.deepEqual(emptyScope.scope.changes, []);
  const reportText = cleanReviewReport(emptyScope.scope.hash);
  assert.match(reportText, /^# Straddle payment review\n/m);
  assert.match(reportText, /^Status: clean$/m);
  assert.match(reportText, /^Plan hash: none$/m);
  assert.match(reportText, new RegExp(`^Code hash: ${emptyScope.scope.hash}$`, 'm'));
  assert.match(reportText, /^Session files reviewed: 0$/m);

  writeFileSync(join(payDir, 'charge.ts'), 'export const v = 2;\n');
  gitCommitAll(root, env, 'pay app changed');
  const scopeDir = join(payDir, '.straddle-wizard', 'reviews', 'e2', 'review-scope');
  const subScope = writeDiffReviewScope(payDir, baseSha, env, [], scopeDir);
  assert.ok(subScope.ok, subScope.ok ? '' : subScope.reason);
  assert.deepEqual(subScope.scope.changes, [{ kind: 'modified', path: 'charge.ts' }]);
  assert.equal(readFileSync(join(scopeDir, 'start', 'charge.ts'), 'utf8'), 'export const v = 1;\n');
});

test('an undecodable path in another app of the repository never fails the review of this one', () => {
  const { repo: root, env } = gitRepo('diff-undecodable');
  const shop = join(root, 'apps', 'shop');
  mkdirSync(shop, { recursive: true });
  writeFileSync(join(shop, 'charge.ts'), 'export const v = 1;\n');
  const base = gitCommitAll(root, env, 'base');
  writeFileSync(join(shop, 'charge.ts'), 'export const v = 2;\n');
  execFileSync('git', ['add', '-A'], { cwd: root, env });
  // Committed through the index alone, so no file system has to accept the name.
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, env, input: 'other\n', encoding: 'utf8' }).trim();
  const record = Buffer.concat([Buffer.from(`100644 ${blob}\tapps/other/`), Buffer.from([0xff]), Buffer.from('.ts\0')]);
  execFileSync('git', ['update-index', '--add', '-z', '--index-info'], { cwd: root, env, input: record });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'other'], { cwd: root, env });
  const scope = writeDiffReviewScope(shop, base, env, [], join(shop, '.straddle-wizard', 'scope'));
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(scope.scope.changes, [{ kind: 'modified', path: 'charge.ts' }]);
  assert.ok(diffHeadTreeHash(shop, [], env).ok);
  assert.equal(diffHeadTreeHash(root, [], env).ok, false);
});

test('writeDiffReviewScope ignores git filters, textconv, hooks, and node_modules/.bin shims, and rejects flag refs, submodules, symlinks, and non-git dirs', () => {
  assert.ok(validateBaseRef('') !== null);
  assert.ok(validateBaseRef('   ') !== null);
  assert.ok(validateBaseRef('--exec=id') !== null);
  assert.ok(validateBaseRef('-c') !== null);
  assert.equal(validateBaseRef('origin/main'), null);

  const nonGit = tempDir('diff-nongit');
  const nonGitRes = writeDiffReviewScope(nonGit, 'HEAD', process.env, [], join(nonGit, '.straddle-wizard', 'reviews', 'x', 'review-scope'));
  assert.equal(nonGitRes.ok, false);
  if (!nonGitRes.ok) assert.match(nonGitRes.reason, /not inside a Git repository/i);

  const { repo, env } = gitRepo('diff-traps');
  const baseSha = gitCommitAll(repo, env, 'base');
  writeFileSync(join(repo, '.gitattributes'), '*.ts filter=trap diff=trap\n');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  gitCommitAll(repo, env, 'change');
  for (const [key, value] of [
    ['filter.trap.clean', 'touch ran-clean; cat'],
    ['filter.trap.smudge', 'touch ran-smudge; cat'],
    ['diff.trap.textconv', 'touch ran-textconv; cat'],
    ['core.hooksPath', join(repo, '.git', 'trap-hooks')],
  ] as const) {
    execFileSync('git', ['config', key, value], { cwd: repo, env });
  }
  mkdirSync(join(repo, '.git', 'trap-hooks'));
  writeFileSync(join(repo, '.git', 'trap-hooks', 'post-index-change'), '#!/bin/sh\ntouch ran-hook\n');
  chmodSync(join(repo, '.git', 'trap-hooks', 'post-index-change'), 0o755);

  const repoBin = join(repo, 'node_modules', '.bin');
  mkdirSync(repoBin, { recursive: true });
  const shimHit = join(repo, 'diff-shim-ran');
  writeFileSync(join(repoBin, 'git'), `#!/bin/sh\ntouch '${shimHit}'\nexit 42\n`);
  chmodSync(join(repoBin, 'git'), 0o755);
  const poisonedEnv = { ...env, PATH: [repoBin, './node_modules/.bin', env.PATH ?? ''].join(delimiter) };

  const flagRes = writeDiffReviewScope(repo, '--exec=id', poisonedEnv, [], join(repo, '.straddle-wizard', 'reviews', 'f', 'review-scope'));
  assert.equal(flagRes.ok, false);
  if (!flagRes.ok) assert.match(flagRes.reason, /must not start with "-"/);

  const okRes = writeDiffReviewScope(repo, baseSha, poisonedEnv, [], join(repo, '.straddle-wizard', 'reviews', 'ok', 'review-scope'));
  assert.ok(okRes.ok, okRes.ok ? '' : okRes.reason);
  assert.deepEqual(['ran-clean', 'ran-smudge', 'ran-textconv', 'ran-hook', 'diff-shim-ran'].filter((f) => existsSync(join(repo, f))), []);

  // Symlink planted at .straddle-wizard is refused.
  if (process.platform !== 'win32') {
    const outside = tempDir('diff-sym-out');
    rmSync(join(repo, '.straddle-wizard'), { recursive: true, force: true });
    symlinkSync(outside, join(repo, '.straddle-wizard'));
    const symRes = writeDiffReviewScope(repo, baseSha, env, [], join(repo, '.straddle-wizard', 'reviews', 'sym', 'review-scope'));
    assert.equal(symRes.ok, false);
    if (!symRes.ok) assert.match(symRes.reason, /isn't a directory/);
    assert.deepEqual(readdirSync(outside), []);
    rmSync(join(repo, '.straddle-wizard'), { force: true });
  }

  // Submodule gitlink (mode 160000) is cleanly rejected.
  const subRepo = tempDir('diff-submod');
  execFileSync('git', ['init', '-q'], { cwd: subRepo, env });
  writeFileSync(join(subRepo, 'a.txt'), 'a\n');
  const subSha = gitCommitAll(subRepo, env, 'sub');
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'update-index', '--add', '--cacheinfo', `160000,${subSha},vendor/pay`], { cwd: repo, env });
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'add gitlink'], { cwd: repo, env });
  const skipped = writeDiffReviewScope(repo, baseSha, env, [], join(repo, '.straddle-wizard', 'reviews', 'skipped'));
  assert.ok(skipped.ok, JSON.stringify(skipped));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'update-index', '--add', '--cacheinfo', `160000,${subSha},packages/pay`], { cwd: repo, env });
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'add non-skipped gitlink'], { cwd: repo, env });
  const subRes = writeDiffReviewScope(repo, baseSha, env, [], join(repo, '.straddle-wizard', 'reviews', 'sub', 'review-scope'));
  assert.equal(subRes.ok, false);
  if (!subRes.ok) assert.match(subRes.reason, /submodule or nested repository at packages\/pay/);
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const start = ensureBaseline(repo, 'gitlink', check.bundle, env, [], true);
  assert.ok(!start.ok && /submodule or nested repository at packages\/pay/.test(start.reason), JSON.stringify(start));
});

test('parseReviewFindings handles severities, Impact/Risk headers, markdown formatting, empty tables, and fails closed on malformed findings', () => {
  const mixed = [
    '# Straddle payment review',
    '',
    'Status: findings',
    'Plan hash: none',
    `Code hash: ${'a'.repeat(64)}`,
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    '| **Critical** | `src/charge.ts:12` | client-supplied amount \\| bypass | compute amount server-side |',
    '| `High` | src/webhook.ts:44 | missing signature check | verify HMAC signature |',
    '| *Medium* | src/refund.ts:8 | missing idempotency key | send Idempotency-Key |',
    '| _Low_ | src/log.ts:3 | noisy error log | log request id only |',
    '',
    '## What this review did not do',
  ].join('\n');
  const parsed = parseReviewFindings(mixed, 'findings');
  assert.equal(parsed.malformed, false);
  assert.equal(parsed.blocking, true);
  assert.deepEqual(parsed.counts, { critical: 1, high: 1, medium: 1, low: 1, total: 4 });
  assert.deepEqual(parsed.findings[0], {
    severity: 'critical',
    location: 'src/charge.ts:12',
    impact: 'client-supplied amount | bypass',
    fix: 'compute amount server-side',
  });

  const nonBlocking = [
    '# Straddle payment review',
    'Status: findings',
    '## Findings',
    '| Severity | File:line | Risk | Fix |',
    '| --- | --- | --- | --- |',
    '| Medium | src/pay.ts:20 | retry without idempotency | add key |',
    '| Low | src/pay.ts:30 | weak log context | include id |',
  ].join('\n');
  const medLow = parseReviewFindings(nonBlocking, 'findings');
  assert.equal(medLow.malformed, false);
  assert.equal(medLow.blocking, false);
  assert.deepEqual(medLow.counts, { critical: 0, high: 0, medium: 1, low: 1, total: 2 });

  const clean = cleanReviewReport('c'.repeat(64));
  const cleanParsed = parseReviewFindings(clean, 'clean');
  assert.equal(cleanParsed.malformed, false);
  assert.equal(cleanParsed.blocking, false);
  assert.deepEqual(cleanParsed.counts, { critical: 0, high: 0, medium: 0, low: 0, total: 0 });

  // Fail closed when Status: findings has zero parseable rows or unknown severities.
  const emptyFindings = parseReviewFindings(clean.replace('Status: clean', 'Status: findings'), 'findings');
  assert.equal(emptyFindings.malformed, true);
  assert.equal(emptyFindings.blocking, true);

  const bogusRow = [
    '# Straddle payment review',
    'Status: findings',
    '## Findings',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    '| Severe | src/pay.ts:1 | bad | fix |',
  ].join('\n');
  const bogusParsed = parseReviewFindings(bogusRow, 'findings');
  assert.equal(bogusParsed.malformed, true);
  assert.equal(bogusParsed.blocking, true);
});

test('reviewCommand produces read-only MCP-disabled flags for interactive and non-interactive Claude and Codex, and null for Cursor', () => {
  const claudeInteractive = reviewCommand({ client: 'claude', repo: '/repo', settingsPath: '/s.json', pluginDir: '/plug', line: 'review line', codexConfig: [] });
  assert.ok(claudeInteractive);
  assert.equal(claudeInteractive.bin, 'claude');
  assert.deepEqual(claudeInteractive.args.slice(0, -1), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill', '--add-dir', '/plug', '--settings', '/s.json', '--plugin-dir', '/plug']);
  assert.equal(claudeInteractive.args.includes('-p'), false);

  const claudeCi = reviewCommand({ client: 'claude', repo: '/repo', settingsPath: '/s.json', pluginDir: '/plug', line: 'review line', codexConfig: [], nonInteractive: true });
  assert.ok(claudeCi);
  assert.equal(claudeCi.bin, 'claude');
  assert.deepEqual(claudeCi.args.slice(0, -1), ['-p', '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill', '--add-dir', '/plug', '--settings', '/s.json', '--plugin-dir', '/plug']);

  const codexCi = reviewCommand({ client: 'codex', repo: '/repo', settingsPath: '', pluginDir: '/plug', line: 'review line', codexConfig: ['-c', 'mcp_servers={"a"={url="https://x",enabled=false}}'], nonInteractive: true });
  assert.ok(codexCi);
  assert.equal(codexCi.bin, 'codex');
  assert.deepEqual(codexCi.args.slice(0, -3), ['exec', '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '--disable', 'apps', '--disable', 'hooks', '-c', 'mcp_servers={"a"={url="https://x",enabled=false}}']);
  assert.deepEqual(codexCi.args.slice(-3, -1), ['-C', '/repo']);

  assert.equal(reviewCommand({ client: 'cursor', repo: '/repo', settingsPath: '', pluginDir: '/plug', line: 'x', codexConfig: [], nonInteractive: true }), null);
});

test('standalone Claude review starts through a .cmd shim on Windows and reads its report only through the settings hook, at a hostile repo path', async () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo("hook O'Neil $repo & (x)");
  const baseRef = gitCommitAll(repo, env, 'base');
  writeFileSync(join(repo, 'src', 'charge.ts'), 'export const charge = (amt: number) => amt;\n');
  gitCommitAll(repo, env, 'add charge');
  const head = diffHeadTreeHash(repo, [], env);
  assert.ok(head.ok);
  const report = [BEGIN, cleanReviewReport(head.hash).trimEnd(), END, handoff('clean')].join('\n');
  const bin = tempDir('hook-agent');
  // Prints nothing: the report reaches the Wizard only if the SessionStart hook from --settings records the transcript.
  const agent = `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const [hook] = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).hooks.SessionStart[0].hooks;
const transcript = process.env.REVIEW_TRANSCRIPT;
fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: ${JSON.stringify(report)} }] } }) + '\\n');
const [shell, shellArgs] = hook.shell === 'powershell'
  ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(hook.command, 'utf16le').toString('base64')]]
  : ['/bin/sh', ['-c', hook.command]];
const run = spawnSync(shell, shellArgs, { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: transcript }), stdio: ['pipe', 'ignore', 'inherit'] });
process.exit(run.status ?? 1);
`;
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'claude.cjs'), agent);
    writeFileSync(join(bin, 'claude.cmd'), '@node "%~dp0claude.cjs" %*\r\n');
  } else {
    writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node\n${agent}`, { mode: 0o755 });
  }
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const result = await runStandaloneReview({
    repo, baseRef, ci: true, json: true, client: 'claude', bundle: check.bundle, exclude: [],
    env: { ...env, [pathKey]: `${bin}${delimiter}${env[pathKey] ?? ''}`, REVIEW_TRANSCRIPT: join(tempDir('hook-transcript'), 'transcript.jsonl') },
  });
  assert.equal(result.reason ?? null, null);
  assert.equal(result.status, 'clean');
  assert.equal(result.exitCode, 0);
});

test('runStandaloneReview short-circuits empty diffs, supports CI stdout fallback, and catches mid-review mutations, hash mismatches, and symlinks', posixOnly, async () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('standalone-runner');
  const baseSha = gitCommitAll(repo, env, 'base');

  // Empty diff short-circuit: never invokes prepare or launches an agent.
  let prepareCalled = false;
  const emptyRes = await runStandaloneReview({
    repo,
    baseRef: baseSha,
    exclude: [],
    env,
    ci: true,
    json: true,
    prepare: async () => { prepareCalled = true; return { ok: true, client: 'claude', bundle: check.bundle }; },
  });
  assert.equal(prepareCalled, false);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.exitCode, 0);
  assert.equal(emptyRes.status, 'clean');
  assert.equal(emptyRes.filesReviewed, 0);
  assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);

  // Add a payment change for active review tests.
  writeFileSync(join(repo, 'src', 'charge.ts'), 'export const charge = (amt: number) => amt;\n');
  gitCommitAll(repo, env, 'add charge');
  const tree = diffHeadTreeHash(repo, [], env);
  assert.ok(tree.ok);

  // Fake claude binary that prints report directly to stdout without running hooks (tests CI stdout fallback).
  const makeShim = (scriptBody: string) => {
    const dir = tempDir('claude-stdout-shim');
    writeFileSync(join(dir, 'claude'), `#!/usr/bin/env node\n${scriptBody}\n`);
    chmodSync(join(dir, 'claude'), 0o755);
    return { ...env, PATH: [dir, env.PATH ?? ''].join(':') };
  };

  const reportWithHash = (hash: string, status: string, rows: string[]) => [
    BEGIN,
    '# Straddle payment review',
    '',
    `Status: ${status}`,
    'Plan hash: none',
    `Code hash: ${hash}`,
    'Session files reviewed: 1',
    '',
    '## Findings',
    '',
    '| Severity | File:line | Impact | Fix |',
    '| --- | --- | --- | --- |',
    ...rows,
    END,
    handoff(status.startsWith('incomplete') ? 'incomplete' : status),
  ].join('\n');

  // 1) Stdout fallback parses Medium-only findings -> exit 0, blocking false.
  const medEnv = makeShim(`process.stdout.write(${JSON.stringify(reportWithHash(tree.hash, 'findings', ['| Medium | src/charge.ts:1 | missing idempotency key | pass Idempotency-Key |']))} + "\\n");`);
  const medRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: medEnv, ci: true, json: true, client: 'claude', bundle: check.bundle });
  assert.equal(medRes.ok, true);
  assert.equal(medRes.exitCode, 0);
  assert.equal(medRes.blocking, false);
  assert.deepEqual(medRes.counts, { critical: 0, high: 0, medium: 1, low: 0, total: 1 });
  assert.match(formatReviewSummary(medRes), /findings \(Medium\/Low only\)/);

  // 2) Report hash mismatch fails closed without replacing report.
  const priorReport = readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8');
  const failedEnv = makeShim(`process.stderr.write('Auth expired: sk_private123'); process.exitCode = 17;`);
  const options = { repo, baseRef: baseSha, exclude: [], ci: true, json: true, client: 'claude' as const, bundle: check.bundle };
  const failed = await runStandaloneReview({ ...options, env: failedEnv });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.reason ?? '', /17.*Auth expired: \[redacted\]/s);
  assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'reviews')), ['.gitignore']);
  writeFileSync(join(repo, 'src', 'charge.ts'), 'uncommitted change');
  const dirty = await runStandaloneReview({ ...options, env: medEnv });
  assert.equal(dirty.exitCode, 1);
  assert.match(dirty.reason ?? '', /commit or stash/);
  assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
  writeFileSync(join(repo, 'src', 'charge.ts'), 'export const charge = (amt: number) => amt;\n');
  const badHashEnv = makeShim(`process.stdout.write(${JSON.stringify(reportWithHash('f'.repeat(64), 'clean', []))} + "\\n");`);
  const badHashRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: badHashEnv, ci: true, json: true, client: 'claude', bundle: check.bundle });
  assert.equal(badHashRes.ok, false);
  assert.equal(badHashRes.exitCode, 1);
  assert.match(badHashRes.reason ?? '', /Code hash/);
  assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);

  // 3) Working tree mutated mid-review fails closed without replacing report.
  const mutateEnv = makeShim(`
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(join(repo, 'src', 'charge.ts'))}, 'export const charge = () => 999;\\n');
    process.stdout.write(${JSON.stringify(reportWithHash(tree.hash, 'clean', []))} + "\\n");
  `);
  const mutateRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: mutateEnv, ci: true, json: true, client: 'claude', bundle: check.bundle });
  assert.equal(mutateRes.ok, false);
  assert.equal(mutateRes.exitCode, 1);
  assert.match(mutateRes.reason ?? '', /code changed while the payment review ran/);
  assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
  // Restore mutated file.
  writeFileSync(join(repo, 'src', 'charge.ts'), 'export const charge = (amt: number) => amt;\n');

  // 4) Malformed findings (Status: findings with zero rows) fails closed with exit 1.
  const malformedEnv = makeShim(`process.stdout.write(${JSON.stringify(reportWithHash(tree.hash, 'findings', []))} + "\\n");`);
  const malformedRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: malformedEnv, ci: true, json: true, client: 'claude', bundle: check.bundle });
  assert.equal(malformedRes.ok, false);
  assert.equal(malformedRes.exitCode, 1);
  assert.equal(malformedRes.blocking, true);
  assert.match(malformedRes.reason ?? '', /findings table could not be parsed/);

  // 5) Symlink planted at straddle-payment-review.md is refused without touching target.
  rmSync(join(repo, 'straddle-payment-review.md'));
  symlinkSync('src/charge.ts', join(repo, 'straddle-payment-review.md'));
  const cleanEnv = makeShim(`process.stdout.write(${JSON.stringify(reportWithHash(tree.hash, 'clean', []))} + "\\n");`);
  const symRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: cleanEnv, ci: true, json: true, client: 'claude', bundle: check.bundle });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.exitCode, 1);
  assert.match(symRes.reason ?? '', /isn't a regular file/);
  assert.equal(readFileSync(join(repo, 'src', 'charge.ts'), 'utf8'), 'export const charge = (amt: number) => amt;\n');
  rmSync(join(repo, 'straddle-payment-review.md'));

  // 6) Codex fails closed if MCP servers cannot be disabled.
  const badCodexDir = tempDir('bad-codex');
  writeFileSync(join(badCodexDir, 'codex'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(badCodexDir, 'codex'), 0o755);
  const badCodexEnv = { ...env, PATH: [badCodexDir, env.PATH ?? ''].join(':') };
  const codexRes = await runStandaloneReview({ repo, baseRef: baseSha, exclude: [], env: badCodexEnv, ci: true, json: true, client: 'codex', bundle: check.bundle });
  assert.equal(codexRes.ok, false);
  assert.equal(codexRes.exitCode, 1);
  assert.match(codexRes.reason ?? '', /Codex couldn't list its MCP servers/);

  const home = tempDir('codex-standalone');
  const session = '01a0ee00-0000-7000-8000-000000000967';
  const sessions = join(home, 'sessions', '2026', '10', '04');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(badCodexDir, 'codex'), `#!/usr/bin/env node
if (process.argv.includes('list')) { console.log('[]'); process.exit(0); }
if (process.argv[2] !== 'exec') process.exit(2);
const timestamp = new Date().toISOString();
const payload = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ${JSON.stringify(reportWithHash(tree.hash, 'clean', []))} }] };
require('node:fs').writeFileSync(${JSON.stringify(join(sessions, `rollout-2026-10-04T01-00-00-${session}.jsonl`))}, [
  { timestamp, type: 'session_meta', payload: { id: '${session}', cwd: process.cwd(), timestamp } },
  { timestamp, type: 'response_item', payload },
].map(x => JSON.stringify(x)).join('\\n') + '\\n');
`);
  const codex = await runStandaloneReview({ ...options, env: { ...badCodexEnv, CODEX_HOME: home }, ci: false, client: 'codex' });
  assert.equal(codex.exitCode, 0, codex.reason);
  assert.equal(codex.status, 'clean');
  assert.equal(codex.client, 'codex');
});

function checkoutReview(repo: string, env: NodeJS.ProcessEnv, baseRef: string) {
  const bundle = findBundle({ override: SKILLS_SOURCE, env });
  assert.ok(bundle.ok);
  const head = diffHeadTreeHash(repo, [], env);
  assert.ok(head.ok);
  const bin = tempDir('checkout-agent');
  const output = [BEGIN, cleanReviewReport(head.hash).trimEnd(), END, handoff('clean')].join('\n');
  writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.LAUNCH_MARKER) fs.writeFileSync(process.env.LAUNCH_MARKER, '');
if (process.env.REWRITE_EOL) fs.writeFileSync('data', fs.readFileSync('data', 'utf8').replaceAll('\\r\\n', '\\n'));
console.log(${JSON.stringify(output)});`, { mode: 0o755 });
  return (extra: NodeJS.ProcessEnv = {}) => runStandaloneReview({
    repo, baseRef, ci: true, json: true, client: 'claude', bundle: bundle.bundle, exclude: [],
    env: { ...env, PATH: `${bin}:${env.PATH}`, ...extra },
  });
}

for (const crlf of ['eol=crlf', 'core.autocrlf']) {
  test(`standalone review accepts ${crlf}, rejects edits, and detects even a newline-only rewrite during review`, posixOnly, async () => {
    const { repo, env } = gitRepo('checkout-crlf');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env });
    const baseRef = gitCommitAll(repo, env, 'base');
    if (crlf === 'core.autocrlf') git('config', 'core.autocrlf', 'true');
    const attrs = crlf === 'eol=crlf' ? 'text eol=crlf' : '';
    writeFileSync(join(repo, '.gitattributes'), `data ${attrs} filter=trap diff=trap\nbinary -text\n`);
    writeFileSync(join(repo, 'binary'), 'one\n');
    const file = join(repo, 'data');
    writeFileSync(file, 'a'.repeat(65535) + '\nsecond line\n');
    gitCommitAll(repo, env, 'feature');
    rmSync(file);
    git('checkout-index', '--', 'data');
    const cleanBytes = readFileSync(file);
    assert.ok(cleanBytes.includes('\r\n'));

    const hooks = join(repo, '.git/trap-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-index-change'), '#!/bin/sh\ntouch ran-hook\n', { mode: 0o755 });
    git('config', 'core.hooksPath', hooks);
    for (const driver of ['clean', 'smudge', 'process']) git('config', `filter.trap.${driver}`, `touch ran-${driver}; exit 1`);
    git('config', 'diff.trap.textconv', 'touch ran-textconv; exit 1');

    const run = checkoutReview(repo, env, baseRef);
    const clean = await run();
    assert.equal(clean.status, 'clean', clean.reason);
    const changed = await run({ REWRITE_EOL: '1' });
    assert.match(changed.reason ?? '', /code changed while the payment review ran/);
    cleanBytes[0] = 98;
    writeFileSync(file, cleanBytes);
    assert.match((await run()).reason ?? '', /data differs from HEAD/);
    cleanBytes[0] = 97;
    writeFileSync(file, cleanBytes);
    writeFileSync(join(repo, 'binary'), 'one\r\n');
    assert.match((await run()).reason ?? '', /binary differs from HEAD/);
    assert.deepEqual(readdirSync(repo).filter(p => p.startsWith('ran-')), []);
  });
}

test('standalone review verifies hydrated LFS content against the committed pointer', posixOnly, async () => {
  const { repo, env } = gitRepo('checkout-lfs');
  const baseRef = gitCommitAll(repo, env, 'base');
  const file = join(repo, 'asset');
  const bytes = Buffer.from([0, 13, 10, 255]);
  const oid = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(repo, '.gitattributes'), 'asset filter=lfs -text\n');
  writeFileSync(file, `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`);
  gitCommitAll(repo, env, 'asset pointer');
  writeFileSync(file, bytes);
  const run = checkoutReview(repo, env, baseRef);
  const clean = await run();
  assert.equal(clean.status, 'clean', clean.reason);
  bytes[0] = 1;
  writeFileSync(file, bytes);
  assert.match((await run()).reason ?? '', /asset differs from HEAD/);
});

test('standalone review permits missing unchanged sparse files but requires changed files on disk', posixOnly, async () => {
  const { repo, env } = gitRepo('checkout-sparse');
  const baseRef = gitCommitAll(repo, env, 'base');
  const file = join(repo, 'data');
  writeFileSync(file, 'committed\n');
  gitCommitAll(repo, env, 'feature');
  execFileSync('git', ['update-index', '--skip-worktree', 'src/app.ts', 'data'], { cwd: repo, env });
  rmSync(join(repo, 'src/app.ts'));
  const run = checkoutReview(repo, env, baseRef);
  const clean = await run();
  assert.equal(clean.status, 'clean', clean.reason);
  rmSync(file);
  const marker = join(tempDir('sparse-agent'), 'launched');
  const refused = await run({ LAUNCH_MARKER: marker });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.reason ?? '', /data is missing from the sparse checkout/);
  assert.equal(existsSync(marker), false);
  writeFileSync(file, 'modified\n');
  assert.match((await run()).reason ?? '', /data differs from HEAD/);
});

test('standalone review permits an ignored copy of a committed deletion, not a staged deletion or an unignored copy', posixOnly, async () => {
  const { repo, env } = gitRepo('checkout-deleted');
  writeFileSync(join(repo, 'data'), 'local copy\n');
  const baseRef = gitCommitAll(repo, env, 'base');
  execFileSync('git', ['rm', '--cached', 'data'], { cwd: repo, env });
  const ignore = join(repo, '.git/info/exclude');
  writeFileSync(ignore, 'data\n');
  gitCommitAll(repo, env, 'stop tracking data');
  const run = checkoutReview(repo, env, baseRef);
  const clean = await run();
  assert.equal(clean.status, 'clean', clean.reason);
  writeFileSync(ignore, '');
  assert.match((await run()).reason ?? '', /data differs from HEAD/);
  writeFileSync(ignore, 'data\n');
  execFileSync('git', ['rm', '--cached', 'src/app.ts'], { cwd: repo, env });
  assert.match((await run()).reason ?? '', /src\/app.ts differs from HEAD/);
});

test('pruneReviewArtifacts deletes obsolete refs/straddle-wizard/* refs, review-scope dirs, and baseline without touching other refs or hooks', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-prune-all');
  gitCommitAll(repo, env, 'initial');
  execFileSync('git', ['tag', 'v1.0.0'], { cwd: repo, env });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', 'refs/straddle-wizard-other/keep', head], { cwd: repo, env });

  const run1 = '6f1c2a3b-0000-4000-8000-000000000101';
  const run2 = '6f1c2a3b-0000-4000-8000-000000000102';
  const first = ensureBaseline(repo, run1, check.bundle, env, [], true);
  assert.ok(first.ok);
  const scope1 = join(repo, '.straddle-wizard', 'runs', run1, 'review-scope');
  assert.ok(writeReviewScope(repo, check.bundle, first.baseline.snapshot, 'none', env, [], scope1).ok);
  const second = ensureBaseline(repo, run2, check.bundle, env, [], true);
  assert.ok(second.ok);
  const scope2 = join(repo, '.straddle-wizard', 'runs', run2, 'review-scope');
  assert.ok(writeReviewScope(repo, check.bundle, second.baseline.snapshot, 'none', env, [], scope2).ok);
  // Keep settings files beside review-scope untouched.
  writeFileSync(join(repo, '.straddle-wizard', 'runs', run2, 'session-1.settings.json'), '{}\n');

  // Repo hook and node_modules/.bin/git shim must never execute during pruning.
  const hookHit = join(repo, 'prune-hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${hookHit}'\n`);
  chmodSync(join(repo, '.git', 'hooks', 'reference-transaction'), 0o755);
  const repoBin = join(repo, 'node_modules', '.bin');
  mkdirSync(repoBin, { recursive: true });
  const shimHit = join(repo, 'prune-shim-ran');
  writeFileSync(join(repoBin, 'git'), `#!/bin/sh\ntouch '${shimHit}'\nexit 42\n`);
  chmodSync(join(repoBin, 'git'), 0o755);
  const poisonedEnv = { ...env, PATH: [repoBin, env.PATH ?? ''].join(delimiter) };

  const pruned = pruneReviewArtifacts(repo, { env: poisonedEnv });
  assert.deepEqual(pruned.removedRefs.sort(), [runRef(run1), runRef(run2)].sort());
  assert.deepEqual(pruned.removedScopes.sort(), [run1, run2].sort());
  assert.equal(pruned.removedBaseline, true);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, env, encoding: 'utf8' }).trim(), '');
  assert.equal(execFileSync('git', ['rev-parse', 'refs/straddle-wizard-other/keep'], { cwd: repo, env, encoding: 'utf8' }).trim(), head);
  assert.equal(execFileSync('git', ['rev-parse', 'refs/tags/v1.0.0'], { cwd: repo, env, encoding: 'utf8' }).trim(), head);
  assert.equal(existsSync(scope1), false);
  assert.equal(existsSync(scope2), false);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'runs', run2, 'session-1.settings.json')), true);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(existsSync(hookHit), false);
  assert.equal(existsSync(shimHit), false);
});

test('pruneReviewArtifacts with keepRunId preserves the active baseline and scope while pruning older runs, and removes stale baseline', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-prune-keep');
  const oldRun = '6f1c2a3b-0000-4000-8000-000000000201';
  const activeRun = '6f1c2a3b-0000-4000-8000-000000000202';
  const freshRun = '6f1c2a3b-0000-4000-8000-000000000203';

  const b1 = ensureBaseline(repo, oldRun, check.bundle, env, [], true);
  assert.ok(b1.ok);
  const oldScope = join(repo, '.straddle-wizard', 'runs', oldRun, 'review-scope');
  assert.ok(writeReviewScope(repo, check.bundle, b1.baseline.snapshot, 'none', env, [], oldScope).ok);

  const b2 = ensureBaseline(repo, activeRun, check.bundle, env, [], true);
  assert.ok(b2.ok);
  const activeScope = join(repo, '.straddle-wizard', 'runs', activeRun, 'review-scope');
  assert.ok(writeReviewScope(repo, check.bundle, b2.baseline.snapshot, 'none', env, [], activeScope).ok);

  const kept = pruneReviewArtifacts(repo, { keepRunId: activeRun, env });
  assert.deepEqual(kept, { removedRefs: [runRef(oldRun)], removedScopes: [oldRun], removedBaseline: false });
  assert.equal(existsSync(oldScope), false);
  assert.equal(existsSync(activeScope), true);
  assert.ok(currentBaseline(repo, activeRun, env) !== null);

  // Keeping a brand-new runId that has no ref yet removes the older run's ref, scope, and stale baseline file.
  const fresh = pruneReviewArtifacts(repo, { keepRunId: freshRun, env });
  assert.deepEqual(fresh, { removedRefs: [runRef(activeRun)], removedScopes: [activeRun], removedBaseline: true });
  assert.equal(existsSync(activeScope), false);
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, env, encoding: 'utf8' }).trim(), '');
});

test('pruneReviewArtifacts refuses symlinks at every directory level and succeeds cleanly in non-git directories', posixOnly, () => {
  // 1. Symlinked review-scope, symlinked run dir, and symlinked session-baseline.json.
  const nonGit = tempDir('review-prune-nongit');
  const outside = tempDir('review-prune-outside');
  const outsideScope = join(outside, 'target-scope');
  const outsideRun = join(outside, 'target-run');
  const outsideBaseline = join(outside, 'baseline.json');
  mkdirSync(join(outsideScope, 'start'), { recursive: true });
  writeFileSync(join(outsideScope, 'keep.txt'), 'precious\n');
  mkdirSync(join(outsideRun, 'review-scope'), { recursive: true });
  writeFileSync(join(outsideRun, 'review-scope', 'keep.txt'), 'precious-run\n');
  writeFileSync(outsideBaseline, '{"snapshot":"keep"}\n');

  mkdirSync(join(nonGit, '.straddle-wizard', 'runs', 'linked-scope'), { recursive: true });
  symlinkSync(outsideScope, join(nonGit, '.straddle-wizard', 'runs', 'linked-scope', 'review-scope'));
  symlinkSync(outsideRun, join(nonGit, '.straddle-wizard', 'runs', 'linked-run'));
  symlinkSync(outsideBaseline, join(nonGit, '.straddle-wizard', 'session-baseline.json'));
  // Also include one real review-scope to confirm real entries are still cleaned in a non-git dir.
  const realScope = join(nonGit, '.straddle-wizard', 'runs', 'real-run', 'review-scope');
  mkdirSync(realScope, { recursive: true });
  writeFileSync(join(realScope, 'changes.txt'), 'code-hash 0\n');

  const res1 = pruneReviewArtifacts(nonGit);
  assert.deepEqual(res1, { removedRefs: [], removedScopes: ['real-run'], removedBaseline: false });
  assert.equal(existsSync(realScope), false);
  assert.equal(readFileSync(join(outsideScope, 'keep.txt'), 'utf8'), 'precious\n');
  assert.equal(readFileSync(join(outsideRun, 'review-scope', 'keep.txt'), 'utf8'), 'precious-run\n');
  assert.equal(readFileSync(outsideBaseline, 'utf8'), '{"snapshot":"keep"}\n');

  // 2. Symlinked .straddle-wizard/runs directory must not be traversed.
  const linkedRunsRepo = tempDir('review-prune-linked-runs');
  const outsideRuns = tempDir('review-prune-outside-runs');
  mkdirSync(join(outsideRuns, 'r1', 'review-scope'), { recursive: true });
  writeFileSync(join(outsideRuns, 'r1', 'review-scope', 'keep.txt'), 'untouched\n');
  mkdirSync(join(linkedRunsRepo, '.straddle-wizard'), { recursive: true });
  symlinkSync(outsideRuns, join(linkedRunsRepo, '.straddle-wizard', 'runs'));
  const res2 = pruneReviewArtifacts(linkedRunsRepo);
  assert.deepEqual(res2, { removedRefs: [], removedScopes: [], removedBaseline: false });
  assert.equal(readFileSync(join(outsideRuns, 'r1', 'review-scope', 'keep.txt'), 'utf8'), 'untouched\n');

  // 3. Symlinked .straddle-wizard directory must not be traversed.
  const linkedWizardRepo = tempDir('review-prune-linked-wizard');
  const outsideWizard = tempDir('review-prune-outside-wizard');
  mkdirSync(join(outsideWizard, 'runs', 'r1', 'review-scope'), { recursive: true });
  writeFileSync(join(outsideWizard, 'runs', 'r1', 'review-scope', 'keep.txt'), 'untouched\n');
  writeFileSync(join(outsideWizard, 'session-baseline.json'), '{"snapshot":"keep"}\n');
  symlinkSync(outsideWizard, join(linkedWizardRepo, '.straddle-wizard'));
  const res3 = pruneReviewArtifacts(linkedWizardRepo);
  assert.deepEqual(res3, { removedRefs: [], removedScopes: [], removedBaseline: false });
  assert.equal(readFileSync(join(outsideWizard, 'runs', 'r1', 'review-scope', 'keep.txt'), 'utf8'), 'untouched\n');
  assert.equal(readFileSync(join(outsideWizard, 'session-baseline.json'), 'utf8'), '{"snapshot":"keep"}\n');
});

test('workspace cleanup prunes only its own refs and leaves a sibling payment review resumable', posixOnly, () => {
  const { repo, env } = gitRepo('review-prune-workspace');
  const snapshot = gitCommitAll(repo, env, 'initial');
  const web = join(repo, 'apps', 'web');
  const api = join(repo, 'apps', 'api');
  const baseline = { head: snapshot, snapshot, startedAt: '2026-01-01T00:00:00.000Z' };
  for (const app of [web, api]) {
    mkdirSync(join(app, '.straddle-wizard'), { recursive: true });
    writeFileSync(join(app, '.straddle-wizard', 'session-baseline.json'), JSON.stringify(baseline));
  }
  const webScope = join(web, '.straddle-wizard', 'runs', 'web-scoped', 'review-scope');
  mkdirSync(webScope, { recursive: true });
  writeFileSync(join(web, '.straddle-wizard', 'receipt.json.completed-1'), JSON.stringify({ runId: 'web-archived' }));
  const apiReceipt = join(api, '.straddle-wizard', 'receipt.json');
  writeFileSync(apiReceipt, JSON.stringify({ runId: 'api-active' }));
  symlinkSync(apiReceipt, join(web, '.straddle-wizard', 'receipt.json.linked'));
  for (const run of ['web-current', 'web-scoped', 'web-archived', 'api-active']) {
    execFileSync('git', ['update-ref', runRef(run), snapshot], { cwd: repo, env });
  }

  const result = pruneReviewArtifacts(web, { env, pruneRunIds: ['web-current', 'absent'] });
  assert.deepEqual(currentBaseline(api, 'api-active', env), baseline);
  assert.deepEqual(result.removedRefs.sort(), ['web-archived', 'web-current', 'web-scoped'].map(runRef));
  assert.equal(existsSync(webScope), false);
  assert.equal(existsSync(join(web, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, env, encoding: 'utf8' }).trim(), runRef('api-active'));
});

test('finishWithoutGoLive preserves active run baseline while pruning stale runs, and Start fresh prunes only after confirmation', posixOnly, async () => {
  const draftPlan = '# Straddle integration plan\n\n## Status\n\n- Plan state: Draft\n- Approval: none\n\n## File changes\n\n| File | Change |\n| --- | --- |\n| src/pay.ts | add client |\n\n## Future Sandbox writes\n\n| Write | Tool |\n| --- | --- |\n| create customer | SDK |\n\n## Verification\n';
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-09-30, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
  const planHash = approvalHash(approvedPlan);
  const repo = realpathSync(nextRepo());
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const claude = fakeClaude();
  const handoff = (skill: string, status: string) => `STRADDLE_HANDOFF {"skill":"${skill}","status":"${status}"}`;
  claude.sessions({
    'straddle-setup': { steps: ['01-begin'], writes: [{ path: 'straddle-setup.md', content: '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n' }], text: handoff('straddle-setup', 'ready') },
    'straddle-plan': { steps: ['01-decisions'], writes: [{ path: 'straddle-integration-plan.md', content: approvedPlan }], text: handoff('straddle-plan', 'draft') },
    'straddle-integrate': { steps: ['01-begin'], writes: [{ path: 'src/pay.ts', content: 'export const pay = 1;\n' }, { path: 'straddle-integration-report.md', content: `# Straddle integration report\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\n` }], text: handoff('straddle-integrate', 'complete') },
    'straddle-test': { steps: ['01-begin'], writes: [{ path: 'straddle-test-evidence.md', content: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\nLatest run: r1\n\n## Run r1, 2026-09-30\n\n- Status: passed\n` }], text: handoff('straddle-test', 'passed') },
  });
  const env = { STRADDLE_API_KEY: 'sk_sandbox_test', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE };

  // Plant a stale ref and review-scope from an older run before starting.
  const staleRun = '6f1c2a3b-0000-4000-8000-000000000301';
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const staleBase = ensureBaseline(repo, staleRun, check.bundle, process.env, [], true);
  assert.ok(staleBase.ok);
  const staleScope = join(repo, '.straddle-wizard', 'runs', staleRun, 'review-scope');
  mkdirSync(staleScope, { recursive: true });
  writeFileSync(join(staleScope, 'changes.txt'), 'code-hash 0\n');

  // Run through Test, stop before payment review (2), then choose Finish here (skip Go Live) (2).
  const skipped = await runWizard([], { cwd: repo, claude, env, input: ['1', '1', '1', '1', '1', '1', '2', '2'] });
  assert.equal(skipped.code, 0, skipped.stdout + skipped.stderr);
  const firstReceipt = readReceipt(repo);
  assert.equal(firstReceipt.state, 'completed');
  // Active run's baseline ref and session-baseline.json are preserved so Go Live / payment review can still run later;
  // the stale run's ref and review-scope were pruned.
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).trim(), runRef(firstReceipt.runId));
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), true);
  assert.equal(existsSync(staleScope), false);
  const activeScope = join(repo, '.straddle-wizard', 'runs', firstReceipt.runId, 'review-scope');
  assert.equal(existsSync(activeScope), true);
  const savedBaseline = readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8');

  // Start fresh, walk through choices, then Cancel at agent choice (4): earlier run's ref, scope, and baseline stay untouched!
  const cancelled = await runWizard([], { cwd: repo, claude, env, input: ['1', '1', '1', '1', '4'] });
  assert.equal(cancelled.code, 130, cancelled.stdout + cancelled.stderr);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).trim(), runRef(firstReceipt.runId));
  assert.equal(readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8'), savedBaseline);
  assert.equal(existsSync(activeScope), true);

  // Start fresh and confirm through agent + mode, then stop before starting the session (2): old ref, scope, and baseline are pruned.
  const confirmed = await runWizard([], { cwd: repo, claude, env, input: ['1', '1', '1', '1', '1', '1', '2'] });
  assert.equal(confirmed.code, 0, confirmed.stdout + confirmed.stderr);
  assert.notEqual(readReceipt(repo).runId, firstReceipt.runId);
  assert.equal(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).trim(), '');
  assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  assert.equal(existsSync(activeScope), false);
});

test('runStandaloneReview rejects non-Git directories without creating .straddle-wizard and leaves process listeners clean', async () => {
  const nonGit = realpathSync(tempDir('standalone-nongit'));
  const counts = () => ({
    sigint: process.listenerCount('SIGINT'),
    sigterm: process.listenerCount('SIGTERM'),
    sighup: process.listenerCount('SIGHUP'),
    exit: process.listenerCount('exit'),
  });
  const before = counts();
  const res = await runStandaloneReview({
    repo: nonGit,
    baseRef: 'HEAD',
    exclude: [],
    env: process.env,
    ci: true,
    json: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  assert.match(res.reason ?? '', /not inside a Git repository/i);
  assert.equal(existsSync(join(nonGit, '.straddle-wizard')), false);
  assert.deepEqual(counts(), before);
});

const reviewModuleUrl = new URL('../src/review.ts', import.meta.url).href;
const journeyModuleUrl = new URL('../src/journey.ts', import.meta.url).href;

async function runReviewHarness(repo: string, script: string, extraEnv: NodeJS.ProcessEnv = {}, timeoutMs = 15_000) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`harness timed out after ${timeoutMs}ms: stdout=${stdout} stderr=${stderr}`));
        }, timeoutMs);
      }),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function setupCancelRepo(label: string, priorReport: string) {
  const { repo, env } = gitRepo(label);
  writeFileSync(join(repo, 'src', 'legacy.ts'), 'export const legacy = 1;\n');
  const baseSha = gitCommitAll(repo, env, 'base');
  rmSync(join(repo, 'src', 'legacy.ts'));
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 2;\n');
  gitCommitAll(repo, env, 'change');
  writeFileSync(join(repo, 'straddle-payment-review.md'), priorReport);
  return { repo, baseSha, env };
}

function withBinPath(baseEnv: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...baseEnv, [pathKey]: `${bin}${delimiter}${baseEnv[pathKey] ?? ''}` };
}

function writeNodeAgentShim(bin: string, name: string, body: string) {
  if (process.platform === 'win32') {
    writeFileSync(join(bin, `${name}.cjs`), body);
    writeFileSync(join(bin, `${name}.cmd`), `@node "%~dp0${name}.cjs" %*\r\n`);
  } else {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  }
}

test('runStandaloneReview handles in-process SIGINT cancellation, live-child cancellation, and synchronous early exits without stranding copies', async () => {
  const priorReport = '# Straddle payment review\n\nStatus: clean\nPlan hash: none\nCode hash: 0\n<!-- PRIOR -->\n';

  for (const prepareOk of [true, false]) {
    const { repo, baseSha, env } = setupCancelRepo(`pre-sigint-${prepareOk ? 'ok' : 'fail'}`, priorReport);
    const bin = tempDir(`pre-sigint-bin-${prepareOk ? 'ok' : 'fail'}`);
    const launchMarker = join(bin, 'launched');
    writeNodeAgentShim(bin, 'claude', `require('node:fs').writeFileSync(${JSON.stringify(launchMarker)}, 'launched');\n`);
    const run = await runReviewHarness(repo, `
      import { findBundle } from ${JSON.stringify(journeyModuleUrl)};
      import { runStandaloneReview } from ${JSON.stringify(reviewModuleUrl)};
      const check = findBundle({ override: ${JSON.stringify(SKILLS_SOURCE)}, env: process.env });
      const result = await runStandaloneReview({
        repo: ${JSON.stringify(repo)},
        baseRef: ${JSON.stringify(baseSha)},
        exclude: [],
        env: process.env,
        ci: true,
        json: true,
        client: 'claude',
        prepare: async () => {
          process.emit('SIGINT', 'SIGINT');
          return ${prepareOk ? `{ ok: true, client: 'claude', bundle: check.bundle }` : `{ ok: false, reason: 'synthetic prepare failure', exitCode: 1 }`};
        },
      });
      process.stdout.write(JSON.stringify(result));
    `, withBinPath(env, bin));
    assert.equal(run.code, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 'cancelled');
    assert.equal(parsed.blocking, true);
    assert.equal(parsed.exitCode, 130);
    assert.equal(parsed.reportPath, null);
    assert.equal(existsSync(launchMarker), false, 'agent must not launch after SIGINT');
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'reviews')), ['.gitignore']);
    assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
  }

  const { repo: liveRepo, baseSha: liveBase, env: liveEnv } = setupCancelRepo('live-sigint', priorReport);
  const liveBin = tempDir('live-sigint-bin');
  const readyFile = join(liveBin, 'ready.pid');
  const readyTmp = join(liveBin, 'ready.pid.tmp');
  writeNodeAgentShim(liveBin, 'claude', `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(readyTmp)}, String(gc.pid));
    fs.renameSync(${JSON.stringify(readyTmp)}, ${JSON.stringify(readyFile)});
    setInterval(() => {}, 1000);
  `);
  const liveRun = await runReviewHarness(liveRepo, `
    import { existsSync, readFileSync } from 'node:fs';
    import { findBundle } from ${JSON.stringify(journeyModuleUrl)};
    import { runStandaloneReview } from ${JSON.stringify(reviewModuleUrl)};
    const check = findBundle({ override: ${JSON.stringify(SKILLS_SOURCE)}, env: process.env });
    const reviewPromise = runStandaloneReview({
      repo: ${JSON.stringify(liveRepo)},
      baseRef: ${JSON.stringify(liveBase)},
      exclude: [],
      env: process.env,
      ci: true,
      json: true,
      client: 'claude',
      bundle: check.bundle,
    });
    const deadline = Date.now() + 10_000;
    while (!existsSync(${JSON.stringify(readyFile)}) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!existsSync(${JSON.stringify(readyFile)})) throw new Error('live review child did not start');
    const grandchildPid = Number(readFileSync(${JSON.stringify(readyFile)}, 'utf8').trim());
    process.emit('SIGINT', 'SIGINT');
    const result = await reviewPromise;
    process.stdout.write(JSON.stringify({ result, grandchildPid }));
  `, withBinPath(liveEnv, liveBin));
  assert.equal(liveRun.code, 0, liveRun.stderr);
  const { result: liveResult, grandchildPid } = JSON.parse(liveRun.stdout);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    assert.equal(liveResult.ok, false);
    assert.equal(liveResult.status, 'cancelled');
    assert.equal(liveResult.blocking, true);
    assert.equal(liveResult.exitCode, 130);
    assert.equal(liveResult.reportPath, null);
    assert.deepEqual(readdirSync(join(liveRepo, '.straddle-wizard', 'reviews')), ['.gitignore']);
    assert.equal(readFileSync(join(liveRepo, 'straddle-payment-review.md'), 'utf8'), priorReport);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    for (let i = 0; i < 50 && alive(grandchildPid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(grandchildPid), false, 'SIGINT should terminate review grandchild');
  } finally {
    if (Number.isInteger(grandchildPid) && grandchildPid > 0 && alive(grandchildPid)) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }

  const { repo: exitRepo, baseSha: exitBase, env: exitEnv } = setupCancelRepo('early-process-exit', priorReport);
  const earlyExit = await runReviewHarness(exitRepo, `
    import { runStandaloneReview } from ${JSON.stringify(reviewModuleUrl)};
    await runStandaloneReview({
      repo: ${JSON.stringify(exitRepo)},
      baseRef: ${JSON.stringify(exitBase)},
      exclude: [],
      env: process.env,
      ci: false,
      json: false,
      client: 'claude',
      prepare: async () => { process.exit(130); },
    });
  `, exitEnv);
  assert.equal(earlyExit.code, 130, earlyExit.stderr);
  assert.deepEqual(readdirSync(join(exitRepo, '.straddle-wizard', 'reviews')), ['.gitignore']);
  assert.equal(readFileSync(join(exitRepo, 'straddle-payment-review.md'), 'utf8'), priorReport);
});

test('runStandaloneReview handles POSIX pre-launch signals during sync prepare and codexMcpOff without launching or stranding copies', posixOnly, async () => {
  const priorReport = '# Straddle payment review\n\nStatus: clean\nPlan hash: none\nCode hash: 0\n<!-- PRIOR -->\n';

  for (const [sig, expectedCode, prepareOk] of [
    ['SIGINT', 130, true],
    ['SIGTERM', 143, true],
    ['SIGHUP', 129, false],
  ] as const) {
    const { repo, baseSha, env } = setupCancelRepo(`pre-sync-${sig.toLowerCase()}`, priorReport);
    const bin = tempDir(`pre-sync-bin-${sig.toLowerCase()}`);
    const launchMarker = join(bin, 'launched');
    writeNodeAgentShim(bin, 'claude', `require('node:fs').writeFileSync(${JSON.stringify(launchMarker)}, 'launched');\n`);
    const run = await runReviewHarness(repo, `
      import { spawnSync } from 'node:child_process';
      import { findBundle } from ${JSON.stringify(journeyModuleUrl)};
      import { runStandaloneReview } from ${JSON.stringify(reviewModuleUrl)};
      const check = findBundle({ override: ${JSON.stringify(SKILLS_SOURCE)}, env: process.env });
      const result = await runStandaloneReview({
        repo: ${JSON.stringify(repo)},
        baseRef: ${JSON.stringify(baseSha)},
        exclude: [],
        env: process.env,
        ci: true,
        json: true,
        client: 'claude',
        prepare: async () => {
          spawnSync(process.execPath, ['-e', 'process.kill(' + process.pid + ', ${JSON.stringify(sig)});']);
          return ${prepareOk ? `{ ok: true, client: 'claude', bundle: check.bundle }` : `{ ok: false, reason: 'synthetic prepare failure', exitCode: 1 }`};
        },
      });
      process.stdout.write(JSON.stringify(result));
    `, withBinPath(env, bin));
    assert.equal(run.code, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 'cancelled');
    assert.equal(parsed.blocking, true);
    assert.equal(parsed.exitCode, expectedCode);
    assert.equal(parsed.reportPath, null);
    assert.equal(existsSync(launchMarker), false, `agent must not launch after ${sig}`);
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'reviews')), ['.gitignore']);
    assert.equal(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), priorReport);
  }

  const { repo: codexRepo, baseSha: codexBase, env: codexEnv } = setupCancelRepo('pre-codex-mcp-sigterm', priorReport);
  const codexBin = tempDir('pre-codex-bin');
  const codexLaunchMarker = join(codexBin, 'codex-launched');
  writeNodeAgentShim(codexBin, 'codex', `
const fs = require('node:fs');
if (process.argv.includes('list')) {
  process.kill(process.ppid, 'SIGTERM');
  console.log('[]');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(codexLaunchMarker)}, 'launched');
`);
  const codexRun = await runReviewHarness(codexRepo, `
    import { findBundle } from ${JSON.stringify(journeyModuleUrl)};
    import { runStandaloneReview } from ${JSON.stringify(reviewModuleUrl)};
    const check = findBundle({ override: ${JSON.stringify(SKILLS_SOURCE)}, env: process.env });
    const result = await runStandaloneReview({
      repo: ${JSON.stringify(codexRepo)},
      baseRef: ${JSON.stringify(codexBase)},
      exclude: [],
      env: process.env,
      ci: true,
      json: true,
      client: 'codex',
      bundle: check.bundle,
    });
    process.stdout.write(JSON.stringify(result));
  `, withBinPath(codexEnv, codexBin));
  assert.equal(codexRun.code, 0, codexRun.stderr);
  const codexParsed = JSON.parse(codexRun.stdout);
  assert.equal(codexParsed.status, 'cancelled');
  assert.equal(codexParsed.exitCode, 143);
  assert.equal(existsSync(codexLaunchMarker), false);
  assert.deepEqual(readdirSync(join(codexRepo, '.straddle-wizard', 'reviews')), ['.gitignore']);
  assert.equal(readFileSync(join(codexRepo, 'straddle-payment-review.md'), 'utf8'), priorReport);
});

// The result of a saved report over the files the review keeps, as runStandaloneReview returns it.
function savedReview(repo: string, env: NodeJS.ProcessEnv, baseRef: string, exclude: readonly string[] = []) {
  const scoped = writeDiffReviewScope(repo, baseRef, env, exclude, join(repo, '.straddle-wizard', 'reviews', 'diff', 'review-scope'));
  assert.ok(scoped.ok, scoped.ok ? '' : scoped.reason);
  return reviewErrorResult({ repo, baseRef, ci: false }, '', scoped.scope, join(repo, 'straddle-payment-review.md'));
}

test('the reviewed diff leaves out excluded and sensitive files and redacts secrets in old and new code, even below their label', () => {
  const { repo, env } = gitRepo('reviewed-diff');
  writeFileSync(join(repo, 'src', 'app.ts'), "export const app = 1;\nconst password =\n  'old-planted-value';\n");
  const baseSha = gitCommitAll(repo, env, 'base');
  writeFileSync(join(repo, 'src', 'app.ts'), "export const app = 2;\nconst password =\n  'new-planted-value';\nconst key = 'sk_live_planted1234567890';\n");
  mkdirSync(join(repo, 'private'));
  writeFileSync(join(repo, 'private', 'notes.ts'), 'export const planted = 1;\n');
  writeFileSync(join(repo, '.env.local'), 'REGION=planted\n');
  writeFileSync(join(repo, '.gitattributes'), '*.ts diff=trap\n');
  gitCommitAll(repo, env, 'change');
  for (const [key, value] of [
    ['diff.trap.textconv', 'touch ran-textconv; cat'], ['diff.external', 'touch ran-external; cat'], ['diff.noprefix', 'true'], ['color.ui', 'always'],
  ] as const) execFileSync('git', ['config', key, value], { cwd: repo, env });

  const result = savedReview(repo, env, baseSha, ['private/**']);
  const diff = readReviewedUnifiedDiff(result, env);
  assert.ok(diff);
  assert.equal(diff.note, undefined);
  assert.match(diff.text, /^diff --git a\/src\/app\.ts b\/src\/app\.ts$/m);
  for (const line of ['-export const app = 1;', '+export const app = 2;', ' const password =', '-  [redacted];', '+  [redacted];', "+const key = '[redacted]';"]) {
    assert.ok(diff.text.split('\n').includes(line), `${line}\n${diff.text}`);
  }
  assert.doesNotMatch(diff.text, /planted|private|\.env|\x1b/);
  assert.deepEqual(readdirSync(repo).filter((name) => name.startsWith('ran-')), []);
  // Without a saved report there is no reviewed diff to show.
  assert.equal(readReviewedUnifiedDiff({ ...result, reportPath: null }, env), null);
});

test('a reviewed file becoming a directory never includes unreviewed children, in either direction', () => {
  const { repo, env } = gitRepo('reviewed-diff-paths');
  const config = join(repo, 'config');
  writeFileSync(config, 'old config\n');
  const base = gitCommitAll(repo, env, 'file');
  rmSync(config);
  mkdirSync(config);
  writeFileSync(join(config, 'secret.env'), 'sensitive contents\n');
  writeFileSync(join(config, 'private.ts'), 'excluded contents\n');
  writeFileSync(join(config, 'public notes.ts'), 'public contents\n');
  const directory = gitCommitAll(repo, env, 'directory');

  const check = (ref: string) => {
    const diff = readReviewedUnifiedDiff(savedReview(repo, env, ref, ['config/private.ts']), env);
    assert.ok(diff);
    assert.match(diff.text, /^[+-]old config$/m);
    assert.match(diff.text, /^[+-]public contents$/m);
    assert.doesNotMatch(diff.text, /secret\.env|private\.ts|sensitive contents|excluded contents/);
  };
  check(base);
  execFileSync('git', ['restore', `--source=${base}`, '--staged', '--worktree', '--', 'config'], { cwd: repo, env });
  gitCommitAll(repo, env, 'file again');
  check(directory);
});

test('Git quotes, pathspec magic and spaces in reviewed paths stay literal', posixOnly, () => {
  const { repo, env } = gitRepo('reviewed-diff-quoted');
  const base = gitCommitAll(repo, env, 'base');
  writeFileSync(join(repo, 'src', 'a\t"b\\c.ts'), 'quoted filename\n');
  writeFileSync(join(repo, ':(exclude)src'), 'literal magic\n');
  writeFileSync(join(repo, '--'), 'literal dashes\n');
  gitCommitAll(repo, env, 'change');
  const diff = readReviewedUnifiedDiff(savedReview(repo, env, base), env);
  assert.ok(diff);
  assert.match(diff.text, /^\+quoted filename$/m);
  assert.match(diff.text, /^\+literal magic$/m);
  assert.match(diff.text, /^\+literal dashes$/m);
});

test('the reviewed diff keeps code that checks PEM markers without exposing adjacent key rows', () => {
  const { repo, env } = gitRepo('reviewed-diff-markers');
  const base = gitCommitAll(repo, env, 'base');
  const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const end = '-----END ' + 'PRIVATE KEY-----';
  const checks = [
    'const pem = readKey();',
    `if (!pem.endsWith('${end}')) throw new Error('missing footer');`,
    `if (pem.startsWith('${begin}')) {`,
    '  verify(pem);',
    '}',
  ];
  writeFileSync(join(repo, 'src', 'app.ts'), [...checks, `const signer = \`${begin}`, 'YQ==', `${end}\`;`, ''].join('\n'));
  gitCommitAll(repo, env, 'check markers');
  const diff = readReviewedUnifiedDiff(savedReview(repo, env, base), env);
  assert.ok(diff);
  for (const line of checks) assert.ok(diff.text.includes(`+${line}\n`), diff.text);
  assert.doesNotMatch(diff.text, /YQ==/);
});

test('the reviewed diff hides short PEM rows even when only the end of the key is in the hunk', () => {
  const { repo, env } = gitRepo('reviewed-diff-key-tail');
  const key = (tail: string) => [
    'const signer = `' + '-----BEGIN ' + 'PRIVATE KEY-----',
    ...Array(7).fill('ShortRow1234'), tail,
    '-----END ' + 'PRIVATE KEY-----`;', 'export const after = 42;', '',
  ].join('\n');
  const file = join(repo, 'src', 'app.ts');
  writeFileSync(file, key('OLDabc1234=='));
  const base = gitCommitAll(repo, env, 'base');
  writeFileSync(file, key('NEWdef5678=='));
  writeFileSync(join(repo, 'src', 'added.ts'), key('ADDghi9012=='));
  gitCommitAll(repo, env, 'change');
  const diff = readReviewedUnifiedDiff(savedReview(repo, env, base), env);
  assert.ok(diff);
  assert.doesNotMatch(diff.text, /ShortRow1234|OLDabc|NEWdef|ADDghi/);
  assert.match(diff.text, /^-\[redacted\]\n\+\[redacted\]$/m);
  assert.match(diff.text, /^\+export const after = 42;$/m);
});

test('the reviewed diff hides a private key pasted into source, on one line, over many, or changed in the middle', () => {
  const { repo, env } = gitRepo('reviewed-diff-key');
  const pem = () => generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey.trim();
  const [first, second, inline] = [pem(), pem(), pem()] as [string, string, string];
  const body = (key: string) => key.split('\n').slice(1, -1).filter((line) => line.length === 64);
  writeFileSync(join(repo, 'src', 'app.ts'), `export const signer = \`${first}\`;\n`);
  const baseSha = gitCommitAll(repo, env, 'base');
  const changed = first.split('\n');
  changed[12] = body(second)[0]!;
  writeFileSync(join(repo, 'src', 'app.ts'), `export const signer = \`${changed.join('\n')}\`;\n`);
  writeFileSync(join(repo, 'src', 'new.ts'), `export const a = \`${second}\`;\nexport const b = ${JSON.stringify(inline)};\nexport const amount = 100;\n`);
  gitCommitAll(repo, env, 'change');

  const diff = readReviewedUnifiedDiff(savedReview(repo, env, baseSha), env);
  assert.ok(diff);
  for (const line of [first, second, inline].flatMap(body)) {
    for (const part of line.match(/.{16}/g)!) assert.ok(!diff.text.includes(part), 'part of a key is visible');
  }
  assert.match(diff.text, /^\+export const amount = 100;$/m);
  assert.match(diff.text, /^@@ -\d+,\d+ \+\d+,\d+ @@/m);
});

test('a reviewed diff too large for the terminal stops at a whole line and says how to see the rest', () => {
  const { repo, env } = gitRepo('reviewed-diff-large');
  const baseSha = gitCommitAll(repo, env, 'base');
  writeFileSync(join(repo, 'src', 'big.ts'), Array.from({ length: 40_000 }, (_, i) => `row ${String(i).padStart(6, '0')}\n`).join(''));
  const headSha = gitCommitAll(repo, env, 'change');
  const diff = readReviewedUnifiedDiff(savedReview(repo, env, baseSha), env);
  assert.ok(diff);
  assert.ok(Buffer.byteLength(diff.text) <= 256 * 1024, String(Buffer.byteLength(diff.text)));
  assert.match(diff.text.trimEnd().split('\n').at(-1)!, /^\+row \d{6}$/);
  assert.equal(diff.note, `This diff is shortened. Run \`git diff ${baseSha.slice(0, 12)} ${headSha.slice(0, 12)}\` to see all of it.`);
});

test('review keeps the terminal in the scrollback: it asks inline, clears its status line for the agent, then prints the redacted diff above the result', { ...tuiTestOptions(60_000), ...(posixOnly.skip ? posixOnly : {}) }, async () => {
  const { repo, env: gitEnv } = gitRepo('review-scrollback');
  const baseSha = gitCommitAll(repo, gitEnv, 'base');
  writeFileSync(join(repo, 'src', 'app.ts'), "export const app = 2;\nconst password =\n  'planted-value';\n");
  mkdirSync(join(repo, 'private'));
  writeFileSync(join(repo, 'private', 'notes.ts'), 'export const planted = 1;\n');
  const headSha = gitCommitAll(repo, gitEnv, 'change');
  const head = diffHeadTreeHash(repo, ['private/**'], gitEnv);
  assert.ok(head.ok);
  const report = [
    BEGIN, '# Straddle payment review', '', 'Status: findings', 'Plan hash: none', `Code hash: ${head.hash}`, '', '## Findings', '',
    '| Severity | File:line | Impact | Fix |', '| --- | --- | --- | --- |',
    '| Critical | src/app.ts:1 | A retry can debit twice | Send a stable `Idempotency-Key` |', END, handoff('findings'),
  ].join('\n');

  const bin = tempDir('review-scrollback-bin');
  writeNodeAgentShim(bin, 'codex', `
const cmd = process.argv.slice(2).join(' ');
if (cmd === '--version') console.log('codex-cli 0.156.1');
else if (cmd === 'login status') console.log('Logged in');
else console.log('{"installed":[],"marketplaces":[]}');
`);
  writeNodeAgentShim(bin, 'claude', `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), cmd = args.join(' ');
if (cmd === '--version') { console.log('2.1.347 (Claude Code)'); process.exit(0); }
if (cmd === 'auth status --json') { console.log('{"loggedIn":true}'); process.exit(0); }
if (cmd.startsWith('plugin ')) { console.log('[]'); process.exit(0); }
const settings = args[args.indexOf('--settings') + 1];
const transcript = path.join(path.dirname(settings), 'transcript.jsonl');
fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: ${JSON.stringify(report)} }] } }) + '\\n');
require('node:child_process').execSync(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.SessionStart[0].hooks[0].command, {
  input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: transcript }),
});
if (!args.includes('-p')) console.log('AGENT RUNNING');
`);
  const home = tempDir('review-scrollback-home');
  const baseEnv = {
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1',
    TERM: 'xterm-256color', STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, STRADDLE_WIZARD_OFFLINE: '1',
  };
  // Answers `keys` once the agent question is drawn.
  const run = async (columns: number, flags: string[], keys?: string, extraEnv: NodeJS.ProcessEnv = {}) => {
    const terminal = `data:text/javascript,${encodeURIComponent(`
      Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
      Object.assign(process.stdout, { isTTY: true, columns: ${columns}, rows: 40 });
    `)}`;
    const child = spawn(process.execPath, ['--import', terminal, CLI, 'review', '--base', baseSha, '--exclude', 'private/**', ...flags], {
      cwd: repo, env: { ...baseEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let answer = keys;
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (answer === undefined || !stripAnsi(stdout).includes('Cancel')) return;
      child.stdin.write(answer);
      answer = undefined;
    });
    const code = await new Promise<number | null>((done) => child.on('close', done));
    assert.doesNotMatch(stdout, /\x1b\[\?1049h/, 'the report never opens the alternate screen');
    assert.equal(answer, undefined, `never asked for an agent: ${stdout}${stderr}`);
    return { code, stdout, stderr };
  };

  const cancelled = await run(100, [], '\x03');
  assert.equal(cancelled.code, 130, cancelled.stderr);
  assert.match(stripAnsi(cancelled.stdout), /Cancelled +Straddle payment review/);
  assert.doesNotMatch(cancelled.stdout, /AGENT RUNNING|Reviewed diff/);

  // The first run asks and saves the answer; the wider one, without color, uses it.
  for (const [columns, keys, extraEnv] of [[100, '\r', {}], [160, undefined, { NO_COLOR: '1' }]] as const) {
    const { code, stdout, stderr } = await run(columns, [], keys, extraEnv);
    assert.equal(code, 1, stdout + stderr);
    const [before, after] = stdout.split('AGENT RUNNING') as [string, string];
    assert.match(before, /Running/);
    assert.ok(before.lastIndexOf('\x1b[?2004l') > before.lastIndexOf('\x1b[?2004h'), 'the agent gets a terminal that Wizard has let go');
    const body = after.slice(after.indexOf('\x1b[?2004l') + '\x1b[?2004l'.length);
    assert.doesNotMatch(body, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
    assert.equal(/\x1b\[[0-9;]*38;5;/.test(body), !('NO_COLOR' in extraEnv));
    const text = stripAnsi(body);
    assert.match(text, /Findings \(blocking Critical\/High\) +Straddle payment review[^]*Reviewed diff[^]*Result[^]*Findings +Critical 1[^]*CRITICAL +src\/app\.ts:1/);
    assert.doesNotMatch(text, /^ +Status +findings/m);
    assert.match(text, /Fix +Send a stable Idempotency-Key/);
    assert.match(text, /\[redacted\]/);
    assert.doesNotMatch(text, /planted|private/);
    // Old and new code share a line only in the side-by-side layout.
    assert.equal(/app = 1;.*app = 2;/.test(text), columns === 160, text);
  }

  const expected = [
    'Straddle payment review',
    `  Base            ${baseSha} (${baseSha.slice(0, 12)})`,
    `  Head            ${headSha.slice(0, 12)}`,
    '  Client          Claude Code',
    '  Files reviewed  1',
    `  Report          ${join(repo, 'straddle-payment-review.md')}`,
    '  Status          findings (blocking Critical/High)',
    '  Findings        Critical 1, High 0, Medium 0, Low 0 (total 1)',
    '    [CRITICAL] src/app.ts:1 - A retry can debit twice',
    '      Fix: Send a stable `Idempotency-Key`',
    '',
  ].join('\n');
  const ci = await run(160, ['--ci', '--client', 'claude']);
  assert.deepEqual([ci.code, ci.stdout], [1, expected], ci.stderr);
  const plain = await run(160, ['--plain']);
  assert.equal(plain.code, 1, plain.stderr);
  assert.doesNotMatch(plain.stdout, /Running/);
  assert.ok(plain.stdout.endsWith(expected), plain.stdout);
  const json = await run(160, ['--json', '--client', 'claude']);
  assert.equal(json.code, 1, json.stderr);
  assert.deepEqual([JSON.parse(json.stdout).status, JSON.parse(json.stdout).changedFiles], ['findings', [{ kind: 'modified', path: 'src/app.ts' }]]);
});
