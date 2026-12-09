import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reviewCommand } from '../src/clients.ts';
import { discover } from '../src/discovery.ts';
import { findBundle } from '../src/journey.ts';
import { cleanReviewReport, codeHash, currentBaseline, diffHeadTreeHash, ensureBaseline, formatReviewSummary, parseReport, parseReviewFindings, runRef, runStandaloneReview, saveReport, validateBaseRef, writeDiffReviewScope, writeReviewScope } from '../src/review.ts';
import { followCodex } from '../src/codex.ts';
import { SKILLS_SOURCE, tempDir } from './helpers.ts';

const HASH = 'a'.repeat(64);
const REPORT = ['# Straddle payment review', '', 'Status: findings', `Plan hash: ${HASH}`, `Code hash: ${'b'.repeat(64)}`, '', '| Severity | File:line | Risk | Fix |', '| --- | --- | --- | --- |', '| High | src/refund.ts:9 | any user can refund any order | check the order owner |'];
const BEGIN = 'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}';
const END = 'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}';
const handoff = (status: string) => `STRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"${status}","report":"straddle-payment-review.md: summary"}`;
const printed = (report: string[], status = 'findings') => ['Here is the review.', BEGIN, ...report, END, handoff(status)].join('\n');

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

test('the saved report replaces only a regular file: a symlink at its name is refused and its target untouched', () => {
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
  assert.deepEqual(readdirSync(join(dir, 'start'), { recursive: true }).sort(), ['src', 'src/app.ts']);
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

test('a file under a symlinked parent directory is never read: its target bytes reach neither the snapshot nor the review scope', () => {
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
  execFileSync('git', ['init', '-q', join(repo, 'vendor', 'pay')], { env });
  writeFileSync(join(repo, 'vendor', 'pay', 'x.ts'), 'x\n');
  // The earlier run, resumed, keeps its baseline: its ref answers without a new snapshot.
  assert.ok(ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000003', check.bundle, env, [], false).ok);
  const r = ensureBaseline(repo, '6f1c2a3b-0000-4000-8000-000000000004', check.bundle, env, [], true);
  assert.deepEqual(r, { ok: false, reason: "submodule or nested repository at vendor/pay/ isn't supported" });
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

test('payment review applies normalized --exclude globs with trailing /, leading ./, and backslashes', () => {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok, check.ok ? '' : check.reason);
  const { repo, env } = gitRepo('review-normalized-excludes');
  for (const rel of ['src/private/secret.ts', 'vault/token.txt', 'win/dir/keepout.ts']) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), 'excluded-bytes\n');
  }
  const exclude = ['src/private/', './vault/**', 'win\\dir\\'];
  const run = '6f1c2a3b-0000-4000-8000-000000000013';
  const first = ensureBaseline(repo, run, check.bundle, env, exclude, true);
  assert.ok(first.ok, JSON.stringify(first));
  const stored = execFileSync('git', ['ls-tree', '-r', '--name-only', first.baseline.snapshot], { cwd: repo, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(stored, ['src/app.ts']);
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
  const poisonedEnv = { ...env, PATH: [repoBin, nestedBin, './node_modules/.bin', env.PATH ?? ''].join(':') };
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
  const poisonedEnv = { ...env, PATH: [repoBin, './node_modules/.bin', env.PATH ?? ''].join(':') };

  const flagRes = writeDiffReviewScope(repo, '--exec=id', poisonedEnv, [], join(repo, '.straddle-wizard', 'reviews', 'f', 'review-scope'));
  assert.equal(flagRes.ok, false);
  if (!flagRes.ok) assert.match(flagRes.reason, /must not start with "-"/);

  const okRes = writeDiffReviewScope(repo, baseSha, poisonedEnv, [], join(repo, '.straddle-wizard', 'reviews', 'ok', 'review-scope'));
  assert.ok(okRes.ok, okRes.ok ? '' : okRes.reason);
  assert.deepEqual(['ran-clean', 'ran-smudge', 'ran-textconv', 'ran-hook', 'diff-shim-ran'].filter((f) => existsSync(join(repo, f))), []);

  // Symlink planted at .straddle-wizard is refused.
  const outside = tempDir('diff-sym-out');
  rmSync(join(repo, '.straddle-wizard'), { recursive: true, force: true });
  symlinkSync(outside, join(repo, '.straddle-wizard'));
  const symRes = writeDiffReviewScope(repo, baseSha, env, [], join(repo, '.straddle-wizard', 'reviews', 'sym', 'review-scope'));
  assert.equal(symRes.ok, false);
  if (!symRes.ok) assert.match(symRes.reason, /isn't a directory/);
  assert.deepEqual(readdirSync(outside), []);
  rmSync(join(repo, '.straddle-wizard'), { force: true });

  // Submodule gitlink (mode 160000) is cleanly rejected.
  const subRepo = tempDir('diff-submod');
  execFileSync('git', ['init', '-q'], { cwd: subRepo, env });
  writeFileSync(join(subRepo, 'a.txt'), 'a\n');
  const subSha = gitCommitAll(subRepo, env, 'sub');
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'update-index', '--add', '--cacheinfo', `160000,${subSha},vendor/pay`], { cwd: repo, env });
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'add gitlink'], { cwd: repo, env });
  const subRes = writeDiffReviewScope(repo, baseSha, env, [], join(repo, '.straddle-wizard', 'reviews', 'sub', 'review-scope'));
  assert.equal(subRes.ok, false);
  if (!subRes.ok) assert.match(subRes.reason, /submodule or nested repository at vendor\/pay/);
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

test('runStandaloneReview short-circuits empty diffs, supports CI stdout fallback, and catches mid-review mutations, hash mismatches, and symlinks', async () => {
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
  test(`standalone review accepts ${crlf}, rejects edits, and detects even a newline-only rewrite during review`, async () => {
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

test('standalone review verifies hydrated LFS content against the committed pointer', async () => {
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

test('standalone review permits missing unchanged sparse files but requires changed files on disk', async () => {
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

test('standalone review permits an ignored copy of a committed deletion, not a staged deletion or an unignored copy', async () => {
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
