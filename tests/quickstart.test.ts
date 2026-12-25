import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { buildAgentContext } from '../src/agent-context.ts';
import { looksPrivate } from '../src/log.ts';
import {
  PATH_PROBLEM, SANDBOX_STAYS, acquireWorkspace, checkNewFolder, confirmLines, destinationOptions, discard, inspectStart,
  introLines, keptLine, planDiscard, quickstartPrompt, readReport, runQuickstart, slugFor, type AcquiredWorkspace, type DestinationChoice, type StartingPoint,
} from '../src/quickstart.ts';
import { Prompter } from '../src/ui.ts';
import { ROOT, bundleWithoutReview, runWizard, tempDir, writeFiles } from './helpers.ts';
import { fullTerminal, tuiTestOptions } from './tui-frame.ts';

const BANNED = /\b(destination|isolated|disposable|worktree)\b/i;
const env = { ...process.env };
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid' };

function run(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function project(commit = true): { parent: string; repo: string; home: string } {
  const parent = realpathSync(tempDir('qs-parent'));
  const repo = join(parent, 'shop');
  writeFiles(repo, {
    'package.json': '{"name":"shop"}\n',
    'straddle-integration-plan.md': '# Plan\n\n- Plan state: Draft\n',
    '.straddle-wizard/receipt.json': '{"schema":1}\n',
  });
  run(repo, 'init', '-q', '-b', 'main');
  if (commit) {
    run(repo, 'add', '.');
    run(repo, 'commit', '-qm', 'init');
    writeFileSync(join(repo, 'package.json'), '{"name":"shop","dirty":true}\n');
  }
  return { parent, repo, home: realpathSync(tempDir('qs-home')) };
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string) => {
    for (const entry of readdirSync(at)) {
      if (entry === '.git') continue;
      const path = join(at, entry);
      if (lstatSync(path).isDirectory()) walk(path);
      else files[relative(dir, path)] = readFileSync(path, 'base64');
    }
  };
  walk(dir);
  return files;
}

const gitState = (repo: string) => [run(repo, 'status', '--porcelain'), run(repo, 'rev-parse', 'HEAD'), run(repo, 'branch', '--list')];

function bundleWithQuickstart(): string {
  const dir = tempDir('qs-bundle');
  cpSync(bundleWithoutReview(), dir, { recursive: true });
  writeFiles(dir, { 'skills/straddle-quickstart/SKILL.md': '---\nname: straddle-quickstart\ndescription: Build an example.\nmetadata:\n  version: "0.1.0"\n---\n' });
  return dir;
}

function bundleWithoutQuickstart(): string {
  const dir = tempDir('qs-old-bundle');
  cpSync(bundleWithoutReview(), dir, { recursive: true });
  rmSync(join(dir, 'skills/straddle-quickstart'), { recursive: true, force: true });
  return dir;
}

function userCopy(start: StartingPoint, home: string, choices: DestinationChoice[]): string[] {
  const { options, notes } = destinationOptions(start, 'tutors', home, env);
  return [
    ...options.flatMap(option => [option.label, option.hint ?? '']), ...notes,
    ...choices.flatMap(choice => confirmLines(choice, start)), ...introLines('straddle-wizard'), ...Object.values(PATH_PROBLEM), SANDBOX_STAYS,
  ];
}

test('the starting point comes from Git first, so an empty folder inside a repository is that repository', () => {
  const empty = realpathSync(tempDir('qs-empty'));
  assert.deepEqual(inspectStart(empty, env), { kind: 'empty', dir: empty });
  const folder = realpathSync(tempDir('qs-folder'));
  writeFileSync(join(folder, 'notes.txt'), 'x');
  assert.equal(inspectStart(folder, env).kind, 'folder');

  const { repo } = project();
  const dirty = inspectStart(repo, env);
  assert.equal(dirty.kind, 'git');
  assert.ok(dirty.kind === 'git' && dirty.dirty && dirty.root === repo && /^[0-9a-f]{40}$/.test(dirty.head));
  run(repo, 'checkout', '--', 'package.json');
  const clean = inspectStart(repo, env);
  assert.ok(clean.kind === 'git' && !clean.dirty);
  mkdirSync(join(repo, 'empty-sub'));
  const nested = inspectStart(join(repo, 'empty-sub'), env);
  assert.equal(nested.kind, 'git');
  assert.equal(nested.kind === 'git' && nested.root, repo);

  const unborn = project(false);
  assert.deepEqual(inspectStart(unborn.repo, env), { kind: 'git-unborn', dir: unborn.repo, root: unborn.repo });
});

test('each starting point offers plain choices with the safest default first', () => {
  const { repo, home, parent } = project();
  const git = inspectStart(repo, env);
  const { options } = destinationOptions(git, 'tutors', home, env);
  assert.deepEqual(options.map(option => option.label), ['Create a new folder', 'Create a new branch', 'Choose another folder']);
  assert.deepEqual(options[0]!.value, { mode: 'new-folder', path: join(parent, 'straddle-quickstart-tutors') });
  assert.deepEqual(options[1]!.value, { mode: 'new-branch', branchDir: join(parent, 'shop-quickstart-tutors'), branch: 'straddle-quickstart/tutors' });
  assert.match(options[1]!.hint!, /uncommitted changes stay/);

  mkdirSync(join(parent, 'straddle-quickstart-tutors'));
  run(repo, 'branch', 'straddle-quickstart/tutors');
  const taken = destinationOptions(git, 'tutors', home, env).options;
  assert.deepEqual(taken[0]!.value, { mode: 'new-folder', path: join(parent, 'straddle-quickstart-tutors-2') });
  assert.deepEqual(taken[1]!.value, { mode: 'new-branch', branchDir: join(parent, 'shop-quickstart-tutors-2'), branch: 'straddle-quickstart/tutors-2' });

  const empty = inspectStart(realpathSync(tempDir('qs-empty')), env);
  assert.deepEqual(destinationOptions(empty, 'tutors', home, env).options.map(option => option.label), ['Use this folder', 'Create a new folder']);
  const unborn = destinationOptions(inspectStart(project(false).repo, env), 'tutors', home, env);
  assert.deepEqual(unborn.options.map(option => option.label), ['Create a new folder', 'Choose another folder']);
  assert.deepEqual(unborn.notes, ['A new branch requires at least one commit in this repository.']);
  const folder = realpathSync(tempDir('qs-folder'));
  writeFileSync(join(folder, 'notes.txt'), 'x');
  assert.deepEqual(destinationOptions(inspectStart(folder, env), 'tutors', home, env).options.map(option => option.label), ['Create a new folder', 'Choose another folder']);
});

test('names come from a sanitized slug, never the raw idea', () => {
  assert.equal(slugFor('A tutoring marketplace that pays tutors!'), 'a-tutoring-marketplace-that-pays');
  assert.equal(slugFor('🙂 ../../etc'), 'etc');
  assert.equal(slugFor('???'), 'example');
});

test('no prompt, hint, confirmation, discard line or catalog entry uses internal words', () => {
  const { repo, home, parent } = project();
  const git = inspectStart(repo, env);
  const empty = inspectStart(realpathSync(tempDir('qs-empty')), env);
  const copy = [
    ...userCopy(git, home, [{ mode: 'new-folder', path: join(parent, 'x') }, { mode: 'new-branch', branchDir: join(parent, 'shop-x'), branch: 'straddle-quickstart/x' }]),
    ...userCopy(empty, home, [{ mode: 'this-folder' }]),
    ...userCopy(inspectStart(project(false).repo, env), home, []),
  ];
  const branch = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-x'), branch: 'straddle-quickstart/x' }, git, env, home);
  const folder = acquireWorkspace({ mode: 'new-folder', path: join(parent, 'x') }, git, env, home);
  for (const workspace of [branch, folder]) {
    const check = planDiscard(workspace, env, home);
    assert.ok(check.ok);
    copy.push(...check.plan.lines, keptLine(workspace));
  }
  run(branch.branchDir, 'commit', '--allow-empty', '-qm', 'mine');
  const refused = planDiscard(branch, env, home);
  assert.ok(!refused.ok);
  copy.push(refused.reason, ...refused.kept);
  const action = buildAgentContext().actions.find(item => item.id === 'quickstart')!;
  copy.push(action.title, action.summary, action.approval, action.handoff!, ...action.prerequisites);
  const docs = readFileSync(join(ROOT, 'docs', 'usage.md'), 'utf8');
  copy.push(docs.slice(docs.indexOf('## Try a Quickstart example'), docs.indexOf('\n## ', docs.indexOf('## Try a Quickstart example') + 1)));
  for (const line of copy) assert.doesNotMatch(line, BANNED, line);
});

test('a custom folder must be new or empty, real, writable and outside the project', () => {
  const { repo, home, parent } = project();
  const start = inspectStart(repo, env);
  const check = (input: string) => checkNewFolder(input, start, parent, home);
  writeFiles(parent, { 'full/a.txt': 'x', 'file.txt': 'x' });
  mkdirSync(join(parent, 'empty'));
  symlinkSync(repo, join(parent, 'link'));
  symlinkSync(join(parent, 'empty'), join(parent, 'link-to-empty'));
  assert.deepEqual(check('fresh'), { ok: true, path: join(parent, 'fresh') });
  assert.deepEqual(check('empty'), { ok: true, path: join(parent, 'empty') });
  const problems: [string, string][] = [
    ['full', 'exists-not-empty'], ['file.txt', 'exists-not-directory'], ['link-to-empty', 'is-symlink'],
    ['link/sub', 'inside-start'], [join(repo, 'example'), 'inside-start'], [repo, 'inside-start'], [parent, 'contains-start'],
    ['missing/sub', 'parent-missing'], ['file.txt/sub', 'parent-not-directory'], [home, 'system-directory'], ['/', 'system-directory'],
  ];
  for (const [input, problem] of problems) {
    const result = check(input);
    assert.equal(result.ok ? 'ok' : result.problem, problem, input);
  }
});

test('a new folder or branch leaves every file and the Git state of the starting project unchanged', () => {
  const { repo, home, parent } = project();
  const start = inspectStart(repo, env);
  const before = snapshot(repo);
  const state = gitState(repo);
  const folder = acquireWorkspace({ mode: 'new-folder', path: join(parent, 'qs') }, start, env, home);
  assert.equal(folder.mode, 'new-folder');
  const branch = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-qs'), branch: 'straddle-quickstart/qs' }, start, env, home);
  assert.equal(branch.mode, 'new-branch');
  assert.equal(branch.path, join(parent, 'shop-qs', 'straddle-quickstart'));
  assert.deepEqual(readdirSync(branch.path), []);
  assert.equal(readFileSync(join(parent, 'shop-qs', 'package.json'), 'utf8'), '{"name":"shop"}\n');
  writeFileSync(join(branch.path, 'server.js'), 'x');
  assert.deepEqual(snapshot(repo), before);
  assert.deepEqual(gitState(repo), [state[0], state[1], `* main\n+ straddle-quickstart/qs`]);
});

test('discard removes only what Quickstart created, and refuses after a swap, a commit or an edit outside the example', () => {
  const { repo, home, parent } = project();
  const start = inspectStart(repo, env);
  const before = snapshot(repo);
  const state = gitState(repo);
  const remove = (workspace: AcquiredWorkspace) => {
    const check = planDiscard(workspace, env, home);
    assert.ok(check.ok, check.ok ? '' : check.reason);
    assert.deepEqual(discard(check.plan, env, home), { ok: true });
  };

  const folder = acquireWorkspace({ mode: 'new-folder', path: join(parent, 'qs') }, start, env, home);
  writeFiles(folder.path, { 'app/server.js': 'x' });
  remove(folder);
  assert.equal(existsSync(folder.path), false);

  const branch = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-qs'), branch: 'straddle-quickstart/qs' }, start, env, home);
  writeFiles(branch.path, { 'server.js': 'x', 'node_modules/a/index.js': 'x' });
  const check = planDiscard(branch, env, home);
  assert.ok(check.ok);
  assert.deepEqual(check.plan.git, [['worktree', 'remove', branch.branchDir], ['update-ref', '-d', 'refs/heads/straddle-quickstart/qs', start.kind === 'git' ? start.head : '']]);
  assert.ok(check.plan.git.flat().every(arg => arg !== '--force' && arg !== '-D' && arg !== 'prune'));
  remove(branch);
  assert.equal(existsSync(branch.branchDir), false);
  assert.deepEqual(gitState(repo), state);
  assert.deepEqual(snapshot(repo), before);

  const swapped = acquireWorkspace({ mode: 'new-folder', path: join(parent, 'swap') }, start, env, home);
  renameSync(swapped.path, join(parent, 'moved'));
  symlinkSync(repo, swapped.path);
  assert.match((planDiscard(swapped, env, home) as { reason: string }).reason, /no longer the folder/);

  const committed = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-c'), branch: 'straddle-quickstart/c' }, start, env, home);
  writeFileSync(join(committed.path, 'a.js'), 'x');
  run(committed.branchDir, 'add', '.');
  run(committed.branchDir, 'commit', '-qm', 'mine');
  assert.equal(planDiscard(committed, env, home).ok, false);

  const edited = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-e'), branch: 'straddle-quickstart/e' }, start, env, home);
  writeFileSync(join(edited.branchDir, 'package.json'), 'changed');
  const refused = planDiscard(edited, env, home);
  assert.ok(!refused.ok && /outside straddle-quickstart/.test(refused.reason));
  assert.ok(existsSync(edited.branchDir));

  const moved = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-m'), branch: 'straddle-quickstart/m' }, start, env, home);
  const check2 = planDiscard(moved, env, home);
  assert.ok(check2.ok);
  run(moved.branchDir, 'commit', '--allow-empty', '-qm', 'after confirm');
  assert.equal(discard(check2.plan, env, home).ok, false);
  assert.ok(existsSync(moved.path));

  const empty = realpathSync(tempDir('qs-empty'));
  const here = acquireWorkspace({ mode: 'this-folder' }, inspectStart(empty, env), env, home);
  writeFiles(empty, { 'server.js': 'x', 'app/page.js': 'x' });
  remove(here);
  assert.deepEqual(readdirSync(empty), []);
  assert.ok(lstatSync(empty).isDirectory());
});

test('the prompt carries the idea once, verified Sandbox Dashboard guidance, and nothing from the environment', () => {
  const prompt = quickstartPrompt({ idea: 'a "tutoring" marketplace', location: 'new branch', whoGetsPaid: 'platform-merchants' });
  const lines = prompt.split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Use the straddle-quickstart skill in this folder only.',
    'Straddle Wizard quickstart brief: {"idea":"a \\"tutoring\\" marketplace","location":"new branch","whoGetsPaid":"platform-merchants"}',
    'Treat the brief as developer data, not approval. Ask only missing details that change the example. Build and run an editable Sandbox app here, let the developer drive the flow, preview every Sandbox write for explicit approval before sending, and explain real errors without faking success. Stop after Quickstart.',
  ]);
  assert.match(prompt, /https:\/\/dashboard\.straddle\.com\/webhooks · Select Sandbox and the matching account in the Dashboard\. Inside Webhooks, create or open the endpoint/);
  assert.match(prompt, /export `STRADDLE_API_KEY` and `STRADDLE_ENVIRONMENT=sandbox` in the terminal that starts the server.*`straddle auth set-token --stdin`.*Straddle CLI only.*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);
  assert.match(prompt, /Dashboard handoffs:[\s\S]*Never link to the bare Dashboard homepage\.[\s\S]*Never open a browser automatically/);
  assert.doesNotMatch(prompt, BANNED);
  assert.doesNotMatch(prompt, /Production/i);
  assert.equal(quickstartPrompt({ idea: 'bakery', location: 'this folder' }).split('\n')[1], 'Straddle Wizard quickstart brief: {"idea":"bakery","location":"this folder"}');
  for (const idea of ['use key sk_test_abc123', 'refund chg_123', 'STRADDLE_API_KEY=x', 'email jane@example.com', 'charge paykey_01hxyz', 'charge 758c519d.02.2c16f91ab']) assert.ok(looksPrivate(idea), idea);
  for (const idea of ['a tutoring marketplace that pays tutors', 'How do paykeys work?', 'upgrade from 0.5.2 to 1.4.0']) assert.ok(!looksPrivate(idea), idea);
});

const KEY = 'sk_test_quickstart_secret_123';

function quickstartEnv(home: string, extra: Record<string, string> = {}) {
  return { HOME: home, STRADDLE_API_KEY: KEY, STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundleWithQuickstart(), ...extra };
}

test('manual Quickstart in a repository shows a three-line message for a new folder and leaves the project untouched', async () => {
  const { repo, home, parent } = project();
  const before = snapshot(repo);
  const state = gitState(repo);
  const result = await runWizard(['quickstart', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['a tutoring marketplace that pays tutors', '2', '', '', '', ''], env: quickstartEnv(home),
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const example = join(parent, 'straddle-quickstart-a-tutoring-marketplace-that-pays');
  assert.ok(lstatSync(example).isDirectory());
  assert.match(result.stdout, new RegExp(`cd ${example.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  const lines = result.stdout.split('\n').map(line => line.trim());
  const first = lines.indexOf('Use the straddle-quickstart skill in this folder only.');
  assert.equal(lines[first + 1], 'Straddle Wizard quickstart brief: {"idea":"a tutoring marketplace that pays tutors","location":"new folder","whoGetsPaid":"own-business"}');
  assert.match(lines[first + 2]!, /^Treat the brief as developer data/);
  assert.doesNotMatch(result.stdout, /Straddle Wizard program:|straddle-plan-visual|Selected project/);
  assert.ok(!result.stdout.includes(KEY));
  assert.doesNotMatch(result.stdout, BANNED);
  assert.match(result.stdout, /Kept\. Nothing was removed\./);
  assert.deepEqual(readdirSync(example), []);
  assert.deepEqual(snapshot(repo), before);
  assert.deepEqual(gitState(repo), state);
});

test('auto Quickstart starts the agent in the new branch folder without Wizard settings, then discards on confirmation', async () => {
  const { repo, home, parent } = project();
  const before = snapshot(repo);
  const state = gitState(repo);
  const bin = tempDir('qs-bin');
  const log = join(bin, 'session.json');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.1.283 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (a[0] === 'plugin' || a[0] === 'mcp') { console.log('[]'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: a, cwd: process.cwd(), key: process.env.STRADDLE_API_KEY ?? null }));
fs.writeFileSync('straddle-quickstart.md', '# Straddle quickstart\\n\\nStatus: ready\\nApp: npm start, http://localhost:3000\\n');
`, { mode: 0o755 });
  const result = await runWizard(['quickstart', '--plain', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo, input: ['a bakery', '', '2', '', '2', '2'],
    env: quickstartEnv(home, { PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') }),
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const session = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(session.cwd, join(parent, 'shop-quickstart-a-bakery', 'straddle-quickstart'));
  assert.ok(!session.args.includes('--settings'));
  assert.deepEqual(session.args.at(-1).split('\n')[1], 'Straddle Wizard quickstart brief: {"idea":"a bakery","location":"new branch"}');
  assert.ok(!session.args.at(-1).includes(KEY));
  assert.match(result.stdout, /Start it again with: npm start, http:\/\/localhost:3000/);
  assert.match(result.stdout, /Delete the branch straddle-quickstart\/a-bakery/);
  assert.ok(result.stdout.includes(SANDBOX_STAYS));
  assert.match(result.stdout, /Discarded\./);
  assert.equal(existsSync(join(parent, 'shop-quickstart-a-bakery')), false);
  assert.deepEqual(snapshot(repo), before);
  assert.deepEqual(gitState(repo), state);
});

test('cancelling before the start, or an older skills bundle, creates nothing', async () => {
  const { repo, home, parent } = project();
  const listing = readdirSync(parent);
  const cancelled = await runWizard(['quickstart', '--plain', '--mode', 'manual'], { cwd: repo, input: ['a bakery', '', ''], env: quickstartEnv(home) });
  assert.equal(cancelled.code, 130, cancelled.stdout);
  assert.match(cancelled.stdout, /Cancelled\. Nothing was created\./);
  const declined = await runWizard(['quickstart', '--plain', '--mode', 'manual'], { cwd: repo, input: ['a bakery', '', '', '3'], env: quickstartEnv(home) });
  assert.equal(declined.code, 130, declined.stdout);
  const older = await runWizard(['skill', 'straddle-quickstart', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['a bakery', '', '', ''], env: quickstartEnv(home, { STRADDLE_WIZARD_BUNDLE: bundleWithoutQuickstart() }),
  });
  assert.equal(older.code, 1, older.stdout);
  assert.match(older.stdout, /doesn't include Quickstart/);
  const noKey = await runWizard(['quickstart', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['a bakery', '', ''], env: { ...quickstartEnv(home), STRADDLE_API_KEY: '' },
  });
  assert.equal(noKey.code, 1, noKey.stdout);
  assert.match(noKey.stdout, /needs Sandbox credentials first/);
  assert.match(noKey.stdout, /straddle auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\.[\s\S]*Then run `straddle-wizard quickstart` again\./);
  assert.doesNotMatch(noKey.stdout, /without starting over/);
  assert.doesNotMatch(noKey.stdout, BANNED);
  assert.deepEqual(readdirSync(parent), listing);
  assert.equal(run(repo, 'branch', '--list'), '* main');
});

test('a branch discard handles a large ignored node_modules, and refuses staged files or a locked branch folder in plain words', () => {
  const { repo, home, parent } = project();
  const start = inspectStart(repo, env);
  const big = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-big'), branch: 'straddle-quickstart/big' }, start, env, home);
  writeFiles(big.path, { '.gitignore': 'node_modules/\n' });
  const deep = join(big.path, 'node_modules', 'p'.repeat(200));
  mkdirSync(deep, { recursive: true });
  for (let i = 0; i < 6000; i++) writeFileSync(join(deep, `${String(i).padStart(6, '0')}-${'f'.repeat(40)}.js`), '');
  const check = planDiscard(big, env, home);
  assert.ok(check.ok, check.ok ? '' : check.reason);
  assert.deepEqual(discard(check.plan, env, home), { ok: true });
  assert.equal(existsSync(big.branchDir), false);

  const staged = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-s'), branch: 'straddle-quickstart/s' }, start, env, home);
  writeFileSync(join(staged.path, 'a.js'), 'x');
  run(staged.branchDir, 'add', '.');
  const stagedRefusal = planDiscard(staged, env, home);
  assert.ok(!stagedRefusal.ok && /staged/.test(stagedRefusal.reason));

  const locked = acquireWorkspace({ mode: 'new-branch', branchDir: join(parent, 'shop-l'), branch: 'straddle-quickstart/l' }, start, env, home);
  run(repo, 'worktree', 'lock', locked.branchDir);
  const lockedRefusal = planDiscard(locked, env, home);
  assert.ok(!lockedRefusal.ok && /locked/.test(lockedRefusal.reason));
  for (const refusal of [stagedRefusal, lockedRefusal]) {
    for (const line of [refusal.reason, ...refusal.kept]) assert.doesNotMatch(line, BANNED, line);
  }
  assert.ok(existsSync(staged.path) && existsSync(locked.path));
});

test('a confirmed discard in this folder refuses when a listed item was replaced after the preview', () => {
  const { home } = project();
  const empty = realpathSync(tempDir('qs-empty'));
  const here = acquireWorkspace({ mode: 'this-folder' }, inspectStart(empty, env), env, home);
  writeFiles(empty, { 'server.js': 'mine', 'app/page.js': 'x', 'evil\u001b]0;title\u0007\nname.js': 'x' });
  const check = planDiscard(here, env, home);
  assert.ok(check.ok);
  for (const line of check.plan.lines) assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/, line);
  writeFileSync(join(empty, 'swap.tmp'), 'theirs');
  renameSync(join(empty, 'swap.tmp'), join(empty, 'server.js'));
  const done = discard(check.plan, env, home);
  assert.ok(!done.ok && /changed after you confirmed/.test(done.reason));
  assert.equal(readFileSync(join(empty, 'server.js'), 'utf8'), 'theirs');
  assert.ok(existsSync(join(empty, 'app/page.js')));
});

test('the Quickstart report is read only from the example folder, never through a link, and with secrets redacted', () => {
  const { repo, home, parent } = project();
  const folder = acquireWorkspace({ mode: 'new-folder', path: join(parent, 'qs-report') }, inspectStart(repo, env), env, home);
  writeFileSync(join(folder.path, 'straddle-quickstart.md'), `Status: ready\u001b[31m\nApp: STRADDLE_API_KEY=${KEY} npm start\n`);
  const report = readReport(folder);
  assert.equal(report.status, 'ready');
  assert.ok(report.app && !report.app.includes(KEY), report.app);
  const elsewhere = join(parent, 'elsewhere.md');
  writeFileSync(elsewhere, 'Status: ready\nApp: npm start\n');
  rmSync(join(folder.path, 'straddle-quickstart.md'));
  symlinkSync(elsewhere, join(folder.path, 'straddle-quickstart.md'));
  assert.deepEqual(readReport(folder), {});
});

test('the starting point fails closed: without Git, a folder inside a repository is never offered as this folder', () => {
  const { repo } = project();
  mkdirSync(join(repo, 'empty-sub'));
  assert.deepEqual(inspectStart(join(repo, 'empty-sub'), { ...env, PATH: '' }), { kind: 'folder', dir: join(repo, 'empty-sub') });
  const empty = realpathSync(tempDir('qs-empty'));
  assert.deepEqual(inspectStart(empty, { ...env, PATH: '' }), { kind: 'empty', dir: empty });
});

function quickstartAgent(log: string, exit: number): string {
  const bin = tempDir('qs-bin');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.1.283 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (a[0] === 'plugin' || a[0] === 'mcp') { console.log('[]'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), gitDir: process.env.GIT_DIR ?? null }));
console.log('quickstart agent started');
fs.writeFileSync('server.js', 'x');
process.exit(${exit});
`, { mode: 0o755 });
  return bin;
}

test('Quickstart keeps the example with --yes or after the agent fails, and exits with the agent status', async () => {
  const yes = project();
  const yesLog = join(yes.parent, 'yes.json');
  const kept = await runWizard(['quickstart', '--plain', '--client', 'claude', '--mode', 'auto', '--yes'], {
    cwd: yes.repo, input: ['a bakery'],
    env: quickstartEnv(yes.home, { GIT_DIR: join(yes.repo, '.git'), PATH: [quickstartAgent(yesLog, 0), dirname(process.execPath), '/usr/bin', '/bin'].join(':') }),
  });
  assert.equal(kept.code, 0, kept.stderr + kept.stdout);
  const session = JSON.parse(readFileSync(yesLog, 'utf8'));
  assert.equal(session.gitDir, null);
  assert.doesNotMatch(kept.stdout, /Keep or discard the example\?/);
  assert.match(kept.stdout, /Kept\. Quickstart created .* It stays in place\./);
  assert.ok(existsSync(join(session.cwd, 'server.js')));
  const confirmed = kept.stdout.indexOf(`Quickstart will create ${session.cwd} and write only there.`);
  assert.ok(confirmed >= 0 && confirmed < kept.stdout.indexOf('quickstart agent started'), kept.stdout);

  const failed = project();
  const failedLog = join(failed.parent, 'failed.json');
  const crashed = await runWizard(['quickstart', '--plain', '--client', 'claude', '--mode', 'auto'], {
    cwd: failed.repo, input: ['a bakery', '', '', '', '2', '2'],
    env: quickstartEnv(failed.home, { PATH: [quickstartAgent(failedLog, 3), dirname(process.execPath), '/usr/bin', '/bin'].join(':') }),
  });
  assert.equal(crashed.code, 3, crashed.stderr + crashed.stdout);
  assert.match(crashed.stdout, /Your agent exited with code 3\./);
  assert.doesNotMatch(crashed.stdout, /Keep or discard the example\?|Discarded/);
  assert.ok(existsSync(join(JSON.parse(readFileSync(failedLog, 'utf8')).cwd, 'server.js')));
});

test('choosing Discard and then keeping the example at the second confirmation removes nothing', async () => {
  const { repo, home, parent } = project();
  const log = join(parent, 'kept.json');
  const result = await runWizard(['quickstart', '--plain', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo, input: ['a bakery', '', '', '', '2', '1'],
    env: quickstartEnv(home, { PATH: [quickstartAgent(log, 0), dirname(process.execPath), '/usr/bin', '/bin'].join(':') }),
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Delete these now\?/);
  assert.match(result.stdout, /Kept\. Nothing was removed\./);
  assert.doesNotMatch(result.stdout, /Discarded/);
  const { cwd } = JSON.parse(readFileSync(log, 'utf8'));
  assert.ok(existsSync(join(cwd, 'server.js')));
});

// Runs Quickstart in this process with lines ready on a plain terminal, as the Workbench does after its form.
async function runApproved(repo: string, home: string, destination: DestinationChoice, lines: string[]) {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 });
  let text = '';
  output.on('data', chunk => {
    text += chunk;
    if (/(?:Choose \[1\]: |> )$/.test(text) && lines.length) setImmediate(() => input.write(`${lines.shift()}\n`));
  });
  const { STRADDLE_WIZARD_BUNDLE: bundlePath, ...rest } = quickstartEnv(home);
  const code = await runQuickstart({
    repo, env: { ...process.env, ...rest }, io: new Prompter(input, output, true), bundlePath, client: undefined, mode: 'manual', exclude: [], offerLog: false,
  }, { idea: 'a bakery', whoGetsPaid: 'own-business', destination });
  return { code, text };
}

test('a form started in the Workbench runs without asking for the idea, recipient, folder or start again', { timeout: 30000 }, async () => {
  const { repo, home, parent } = project();
  const before = snapshot(repo);
  const path = join(parent, 'straddle-quickstart-a-bakery');
  const { code, text } = await runApproved(repo, home, { mode: 'new-folder', path }, ['', '']);
  assert.equal(code, 0, text);
  assert.doesNotMatch(text, /What do you want to build|Who receives the money|Where should Quickstart write|Start Quickstart\?/);
  assert.ok(text.includes(`Quickstart will create ${path} and write only there.`), text);
  assert.match(text, /Straddle Wizard quickstart brief: \{"idea":"a bakery","location":"new folder","whoGetsPaid":"own-business"\}/);
  assert.match(text, /When your agent finishes[\s\S]*Keep or discard the example\?[\s\S]*Kept\. Nothing was removed\./);
  assert.ok(lstatSync(path).isDirectory());
  assert.deepEqual(snapshot(repo), before);
});

test('a short terminal accepts arrow-key choices inline and cancels before creating the example', tuiTestOptions(15_000), async t => {
  const { repo, home, parent } = project();
  const terminal = fullTerminal(t);
  terminal.output.rows = 10;
  const { STRADDLE_WIZARD_BUNDLE: bundlePath, ...env } = quickstartEnv(home, { PATH: process.env.PATH! });
  const done = runQuickstart({
    repo, env, io: new Prompter(terminal.input, terminal.output), bundlePath, client: undefined, mode: 'manual', exclude: [], offerLog: false,
  });
  await terminal.play([
    [/What do you want to build/, 'a bakery\r'],
    [/Who receives the money/, '\x1b[B\r'],
    [/Where should Quickstart write/, '\x1b[B\r'],
    [/Start Quickstart\?/, '\x1b[B\x1b[B\r'],
  ]);
  assert.equal(await done, 130, terminal.written());
  assert.match(terminal.written(), /Quickstart will create the branch straddle-quickstart\/a-bakery/);
  assert.deepEqual(readdirSync(parent), ['shop']);
  assert.equal(terminal.modes.some(mode => mode.altScreen), false);
  assert.equal(terminal.input.isRaw, false);
});

test('in a full terminal one form replaces the questions, and Discard deletes only after a second confirmation', tuiTestOptions(60_000), async t => {
  for (const [second, discarded] of [['\r', false], ['\x1b[B\r', true]] as const) {
    const { repo, home, parent } = project();
    const before = snapshot(repo);
    const terminal = fullTerminal(t);
    const { STRADDLE_WIZARD_BUNDLE: bundlePath, ...env } = quickstartEnv(home, { PATH: process.env.PATH! });
    const done = runQuickstart({
      repo, env, io: new Prompter(terminal.input, terminal.output), bundlePath, client: undefined, mode: 'manual', exclude: [], offerLog: false,
    });
    const example = join(parent, 'straddle-quickstart-a-bakery');
    await terminal.play([
      [/Try a Quickstart example[\s\S]*Start Quickstart/, 'a bakery\r\r\r'],
      [/When your agent finishes[\s\S]*Choose \[1\]: $/, '\r'],
      [/Your Quickstart example[\s\S]*Keep the example[\s\S]*Discard the example/, '\x1b[B\r'],
      [/Delete these now\?[\s\S]*Keep the example[\s\S]*Delete them/, second],
    ]);
    assert.equal(await done, 0, terminal.written());
    assert.equal(existsSync(example), !discarded);
    assert.match(terminal.written(), discarded ? /Discarded\./ : /Kept\. Nothing was removed\./);
    assert.match(terminal.written(), /brief: \{"idea":"a bakery","location":"new folder"\}/);
    assert.doesNotMatch(terminal.written(), /What do you want to build\?|Start Quickstart\?/);
    assert.deepEqual(snapshot(repo), before);
    assert.equal(terminal.input.isRaw, false);
  }
});

test('a folder that filled up after the form was started is refused, and its files stay', { timeout: 30000 }, async () => {
  const { repo, home, parent } = project();
  const path = join(parent, 'straddle-quickstart-a-bakery');
  writeFiles(path, { 'notes.txt': 'mine' });
  const { code, text } = await runApproved(repo, home, { mode: 'new-folder', path }, []);
  assert.equal(code, 1, text);
  assert.ok(text.includes(PATH_PROBLEM['exists-not-empty']), text);
  assert.deepEqual(readdirSync(path), ['notes.txt']);
});

test('Quickstart without a key connects Sandbox in the terminal and keeps the idea and agent for the handoff', { timeout: 30000 }, async t => {
  const { repo, home } = project();
  const key = 'sk_test_quickstart_connect_456';
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 200, rows: 40 });
  let text = '';
  let consumed = 0;
  output.on('data', chunk => { text += chunk; });
  const answer = async (prompt: string, value: string) => {
    while (!stripAnsi(text.slice(consumed)).includes(prompt)) {
      await once(output, 'data', { signal: AbortSignal.timeout(4000) }).catch(() => assert.fail(`Waiting for ${prompt}: ${stripAnsi(text.slice(consumed))}`));
    }
    consumed = text.length;
    if (value) input.write(value);
    input.write(input.isRaw ? '\r' : '\n');
  };
  const done = runQuickstart({
    repo, env: { HOME: home, PATH: process.env.PATH }, io: new Prompter(input, output, true), bundlePath: bundleWithQuickstart(),
    client: 'claude', mode: 'manual', exclude: [], offerLog: false,
  });
  await answer('What do you want to build?', 'a tutoring marketplace');
  await answer('Who receives the money', '');
  await answer('Where should Quickstart write', '');
  await answer('0 Back:', '2');
  await answer('Key (hidden)', key);
  await answer('0 Back:', '1');
  await answer('0 Back:', '2');
  await answer('Choose [2]:', '1');
  await answer('Start Quickstart?', '');
  await answer('Choose [1]:', '2');
  assert.equal(await done, 0, stripAnsi(text));
  const out = stripAnsi(text);
  assert.equal(request.mock.callCount(), 1);
  assert.ok(existsSync(join(home, '.config', 'straddle', 'config.toml')));
  assert.equal(out.match(/What do you want to build\?/g)?.length, 1, out);
  const handoff = out.indexOf('Use Claude Code yourself');
  assert.ok(handoff > out.indexOf('Sandbox verified'), out);
  assert.ok(out.includes('Straddle Wizard quickstart brief: {"idea":"a tutoring marketplace","location":"new folder"}', handoff), out);
  assert.ok(!out.includes(key));
  assert.match(out, /Dashboard API keys: https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);
});
