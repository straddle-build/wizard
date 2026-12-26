import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Frame, Key } from 'tui';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import {
  inspectWorkbenchRepo, isSafeRepoPath, readSafeFilePreview, readSafeGitDiff,
} from '../src/workbench/repo-files.ts';
import type { FilesViewContext, WorkbenchRepoSnapshot } from '../src/workbench/types.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS } from './tui-frame.ts';

const rich = tuiTestOptions(10_000);
const TEST_SECRET = 'sk_test_1234567890abcdef';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wizard Test',
      GIT_AUTHOR_EMAIL: 'test@straddle.invalid',
      GIT_COMMITTER_NAME: 'Wizard Test',
      GIT_COMMITTER_EMAIL: 'test@straddle.invalid',
    },
  });
}

function initGitRepo(dir: string): void {
  git(dir, 'init');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

function createMonorepoFixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'wizard-files-mono-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  const web = join(root, 'apps', 'web');
  const other = join(root, 'apps', 'other');
  mkdirSync(join(web, 'src'), { recursive: true });
  mkdirSync(join(web, 'private', 'nested'), { recursive: true });
  mkdirSync(other, { recursive: true });

  writeFileSync(join(other, 'sibling.ts'), 'export const sibling = "initial";\n');
  writeFileSync(join(web, 'package.json'), JSON.stringify({
    name: 'web-app',
    dependencies: { '@straddlecom/straddle': '^1.0.0', express: '^4.19.0' },
  }, null, 2));
  writeFileSync(join(web, 'src', 'a-clean.ts'), 'export const cleanMarker = "CLEAN_FILE_PREVIEW_TOKEN";\n');
  writeFileSync(
    join(web, 'src', 'charges.ts'),
    [
      "import Straddle from '@straddlecom/straddle';",
      'const straddle = new Straddle();',
      'export async function createPayment() {',
      '  return straddle.charges.create({ amount: 1000 });',
      '}',
      'export function verify(raw: string) {',
      '  return straddle.webhooks.unwrap(raw);',
      '}',
    ].join('\n') + '\n',
  );
  writeFileSync(join(web, 'src', 'café.ts'), 'export const menu = "espresso";\n');
  writeFileSync(join(web, '.env'), 'STRADDLE_API_KEY=initial_env_val\n');
  writeFileSync(join(web, 'private', 'nested', 'feature.ts'), 'export const hidden = "before";\n');
  symlinkSync('src/a-clean.ts', join(web, 'link.ts'));

  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'initial monorepo commit');

  const receipt = newReceipt({ repo: web, program: 'integration', pid: process.pid });
  receipt.exclude = ['private'];
  saveReceipt(receipt);

  writeFileSync(join(other, 'sibling.ts'), 'export const sibling = "SIBLING_OUTSIDE_APP_MARKER";\n');
  writeFileSync(join(web, '.env'), 'STRADDLE_API_KEY=TOP_SECRET_ENV_VALUE\n');
  writeFileSync(join(web, 'private', 'nested', 'feature.ts'), 'export const hidden = "PRIVATE_NESTED_SECRET_VALUE";\n');
  rmSync(join(web, 'link.ts'));
  symlinkSync('src/charges.ts', join(web, 'link.ts'));
  writeFileSync(
    join(web, 'src', 'charges.ts'),
    [
      "import Straddle from '@straddlecom/straddle';",
      'const straddle = new Straddle();',
      'export async function createPayment() {',
      '  return straddle.charges.create({ amount: 2500 }); // STAGED_ONLY_CHARGE_EDIT',
      '}',
      'export function verify(raw: string) {',
      '  return straddle.webhooks.unwrap(raw);',
      '}',
    ].join('\n') + '\n',
  );
  git(root, 'add', 'apps/web/src/charges.ts');
  writeFileSync(join(web, 'src', 'café.ts'), 'export const menu = "cortado"; // CAFE_NON_ASCII_DIFF\n');

  return { root, web, other };
}

function createSecretDiffFixture(t: { after: (fn: () => void) => void }) {
  const repo = mkdtempSync(join(tmpdir(), 'wizard-files-secret-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  mkdirSync(join(repo, 'src'), { recursive: true });
  const file = join(repo, 'src', 'leak.ts');
  writeFileSync(
    file,
    [
      `export function chargeWith(key = "${TEST_SECRET}") {`,
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  const d = 4;',
      '  return a + b + c + d;',
      '}',
    ].join('\n') + '\n',
  );
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'add leak fixture');

  writeFileSync(
    file,
    [
      `export function chargeWith(key = "${TEST_SECRET}") {`,
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  const d = 4;',
      `--- ${TEST_SECRET}`,
      '  return a + b + c + d + 1;',
      '}',
    ].join('\n') + '\n',
  );
  return repo;
}

test('monorepo inspection and git diff enforce relative scoping, ancestor exclusion, symlink skipping, staged HEAD edits, and non-ASCII paths', (t) => {
  const { web } = createMonorepoFixture(t);
  const snap = inspectWorkbenchRepo(web);

  assert.ok(snap.files.includes('src/a-clean.ts'));
  assert.ok(snap.files.includes('src/charges.ts'));
  assert.ok(snap.files.includes('src/café.ts'), 'Non-ASCII src/café.ts must appear in inspected files');
  assert.ok(!snap.files.includes('.env'), '.env must be excluded from snapshot files');
  assert.equal(snap.receiptKind, 'found');
  assert.ok(!snap.files.includes('private/nested/feature.ts'), 'Receipt exclusions apply to descendants');
  assert.ok(!snap.files.includes('link.ts'), 'Symlink link.ts must be excluded from snapshot files');
  assert.ok(snap.capabilities.has('charges'));
  assert.ok(snap.capabilities.has('webhooks'));

  assert.equal(isSafeRepoPath('private/nested/feature.ts', snap.excludePatterns, snap.excludedPaths), false);
  assert.equal(isSafeRepoPath('src/.env.local', snap.excludePatterns, snap.excludedPaths), false);
  assert.equal(isSafeRepoPath('../other/sibling.ts', snap.excludePatterns, snap.excludedPaths), false);
  assert.equal(isSafeRepoPath('/etc/passwd', snap.excludePatterns, snap.excludedPaths), false);
  assert.equal(isSafeRepoPath('src/café.ts', snap.excludePatterns, snap.excludedPaths), true);

  const fallbackDiff = readSafeGitDiff(snap, 'src/a-clean.ts');
  assert.equal(fallbackDiff.kind, 'ready');
  assert.equal(fallbackDiff.scope, 'workspace');
  const fallbackText = fallbackDiff.rows.map(row => row.text).join('\n');
  assert.ok(fallbackText.includes('STAGED_ONLY_CHARGE_EDIT'), 'Staged-only edit must appear via HEAD diff');
  assert.ok(fallbackText.includes('CAFE_NON_ASCII_DIFF'), 'Non-ASCII café.ts edit must appear via core.quotePath=false');
  assert.ok(fallbackText.includes('src/café.ts'), 'Non-ASCII filename must not be octal-quoted');
  assert.ok(!fallbackText.includes('sibling.ts'), 'Sibling outside apps/web must never appear in diff');
  assert.ok(!fallbackText.includes('SIBLING_OUTSIDE_APP_MARKER'), 'Sibling diff content must never leak');
  assert.ok(!fallbackText.includes('TOP_SECRET_ENV_VALUE'), 'Tracked .env diff must be dropped');
  assert.ok(!fallbackText.includes('PRIVATE_NESTED_SECRET_VALUE'), 'Ancestor-excluded directory diff must be dropped');
  assert.ok(!fallbackText.includes('link.ts'), 'Tracked symlink diff must be dropped');

  const stagedDiff = readSafeGitDiff(snap, 'src/charges.ts');
  assert.equal(stagedDiff.kind, 'ready');
  assert.equal(stagedDiff.scope, 'file');
  assert.ok(stagedDiff.rows.some(row => row.text.includes('STAGED_ONLY_CHARGE_EDIT')));

  assert.equal(readSafeFilePreview(snap, '.env').kind, 'message');
  assert.equal(readSafeFilePreview(snap, 'private/nested/feature.ts').kind, 'message');
  assert.equal(readSafeFilePreview(snap, 'link.ts').kind, 'message');
});

test('Git prefix preferences cannot hide changes or bypass path exclusions', t => {
  const { root, web } = createMonorepoFixture(t);
  const snapshot = inspectWorkbenchRepo(web);
  for (const key of ['diff.noprefix', 'diff.mnemonicPrefix']) {
    git(root, 'config', key, 'true');
    const diff = readSafeGitDiff(snapshot, undefined);
    assert.equal(diff.kind, 'ready', key);
    const text = diff.rows.map(row => row.text).join('\n');
    assert.match(text, /STAGED_ONLY_CHARGE_EDIT/);
    assert.doesNotMatch(text, /PRIVATE_NESTED_SECRET_VALUE|TOP_SECRET_ENV_VALUE/);
    git(root, 'config', '--unset', key);
  }
});

test('deleted Straddle calls no longer count as detected even if the receipt recorded them', t => {
  const repo = mkdtempSync(join(tmpdir(), 'wizard-files-usage-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const file = join(repo, 'app.ts');
  writeFileSync(file, "import Straddle from '@straddlecom/straddle';\nconst straddle = new Straddle();\nstraddle.charges.create({ amount: 1000 });\n");
  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.context.straddleUsage = inspectWorkbenchRepo(repo).usage;
  assert.ok(saved.context.straddleUsage?.capabilities.includes('charges'));
  saveReceipt(saved);
  writeFileSync(file, 'export const amount = 1000;\n');
  const snapshot = inspectWorkbenchRepo(repo);
  assert.equal(snapshot.receiptKind, 'found');
  assert.equal(snapshot.usage, null);
  assert.equal(snapshot.capabilities.has('charges'), false);
});

test('redactDiffOutput redacts secrets in @@ function-context hunk headers and +--- content lines', (t) => {
  const repo = createSecretDiffFixture(t);
  const snap = inspectWorkbenchRepo(repo);
  const diff = readSafeGitDiff(snap, 'src/leak.ts');

  assert.equal(diff.kind, 'ready');
  const joined = diff.rows.map(row => row.text).join('\n');
  assert.ok(!joined.includes(TEST_SECRET), 'Secret must never appear verbatim in hunk header or content line');
  assert.ok(diff.rows.some(row => row.kind === 'hunk' && row.text.includes('chargeWith') && row.text.includes('[redacted]')));
  assert.ok(diff.rows.some(row => row.kind === 'add' && row.text === '--- [redacted]'));
});

test('readSafeGitDiff handles unborn HEAD staged changes, non-git directories, and >2 MiB maxBuffer distinctly', (t) => {
  const unborn = mkdtempSync(join(tmpdir(), 'wizard-files-unborn-'));
  const nonGit = mkdtempSync(join(tmpdir(), 'wizard-files-nongit-'));
  const huge = mkdtempSync(join(tmpdir(), 'wizard-files-huge-'));
  t.after(() => {
    rmSync(unborn, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
    rmSync(huge, { recursive: true, force: true });
  });

  initGitRepo(unborn);
  mkdirSync(join(unborn, 'src'), { recursive: true });
  writeFileSync(join(unborn, 'src', 'init.ts'), 'export const first = "UNBORN_STAGED_MARKER";\n');
  git(unborn, 'add', 'src/init.ts');
  const unbornDiff = readSafeGitDiff(inspectWorkbenchRepo(unborn), 'src/init.ts');
  assert.equal(unbornDiff.kind, 'ready');
  assert.ok(unbornDiff.rows.some(row => row.text.includes('UNBORN_STAGED_MARKER')));
  writeFileSync(join(unborn, 'src', 'init.ts'), 'export const first = "LATER_EDIT";\n');
  const edited = readSafeGitDiff(inspectWorkbenchRepo(unborn), 'src/init.ts');
  assert.equal(edited.kind, 'ready');
  assert.ok(edited.rows.some(row => row.text.includes('LATER_EDIT')));
  assert.ok(!edited.rows.some(row => row.text.includes('UNBORN_STAGED_MARKER')));

  writeFileSync(join(nonGit, 'plain.ts'), 'export const ok = true;\n');
  const nonGitDiff = readSafeGitDiff(inspectWorkbenchRepo(nonGit), 'plain.ts');
  assert.equal(nonGitDiff.kind, 'not-git');
  assert.match(nonGitDiff.message, /Not a Git repository/i);

  initGitRepo(huge);
  const bigFile = join(huge, 'big.txt');
  writeFileSync(bigFile, 'seed\n');
  git(huge, 'add', 'big.txt');
  git(huge, 'commit', '-m', 'seed');
  writeFileSync(bigFile, `${'x'.repeat(100)}\n`.repeat(24_000));
  const hugeDiff = readSafeGitDiff(inspectWorkbenchRepo(huge), 'big.txt');
  assert.equal(hugeDiff.kind, 'too-large');
  assert.match(hugeDiff.message, /2 MiB/i);
  assert.doesNotMatch(hugeDiff.message, /Not a Git repository/i);
});

test('FilesViewController renders non-ASCII tree, monorepo-scoped redacted diff, staged edits, and capability add trigger', rich, async (t) => {
  const { web } = createMonorepoFixture(t);
  const { createFilesViewController } = await import('../src/workbench/files-view.ts');
  const { createShellFocus } = await import('../src/tui-shell.ts');

  const snapshot = inspectWorkbenchRepo(web);
  const controller = createFilesViewController();
  const focus = createShellFocus();
  let pickerRequests = 0;
  const diffChanges: boolean[] = [];

  const ctx = (mono = false): FilesViewContext => ({
    snapshot,
    mono,
    focus,
    onRequestInspect: () => { },
    onRequestAddCapability: () => { pickerRequests++; },
    onDiffModeChange: active => { diffChanges.push(active); },
    onToast: () => { },
  });

  const harness = await createFrameHarness({
    columns: 120,
    rows: 30,
    view(frame) {
      controller.render(frame, frame.rect, ctx());
      focus.syncDialog(frame, false);
    },
    keys: (key, frame) => controller.handleKey(key, frame, ctx()),
  });

  harness.assertContains('café.ts');
  harness.assertContains('CLEAN_FILE_PREVIEW_TOKEN');
  harness.assertAbsent('.env');
  harness.assertAbsent('feature.ts');
  harness.assertAbsent('link.ts');
  assert.equal(controller.escapeLabel(), undefined);

  harness.press('a');
  assert.equal(pickerRequests, 1);

  harness.press('d');
  assert.equal(controller.isDiffMode(), true);
  assert.equal(controller.escapeLabel(), 'Code');
  assert.deepEqual(diffChanges, [true]);
  harness.assertContains('STAGED_ONLY_CHARGE_EDIT');
  harness.assertContains('CAFE_NON_ASCII_DIFF');
  harness.assertContains('src/café.ts');
  harness.assertAbsent('sibling.ts');
  harness.assertAbsent('SIBLING_OUTSIDE_APP_MARKER');
  harness.assertAbsent('TOP_SECRET_ENV_VALUE');
  harness.assertAbsent('PRIVATE_NESTED_SECRET_VALUE');
  harness.assertAbsent('link.ts');

  harness.press('escape');
  assert.equal(controller.isDiffMode(), false);
  assert.deepEqual(diffChanges, [true, false]);
  harness.assertContains('café.ts');
});

test('rendered diff redacts secrets inside @@ function-context hunk headers and +--- content lines', rich, async (t) => {
  const repo = createSecretDiffFixture(t);
  const { createFilesViewController } = await import('../src/workbench/files-view.ts');
  const { createShellFocus } = await import('../src/tui-shell.ts');

  const snapshot = inspectWorkbenchRepo(repo);
  const controller = createFilesViewController();
  const focus = createShellFocus();
  const makeCtx = (): FilesViewContext => ({
    snapshot,
    mono: false,
    focus,
    onRequestInspect: () => { },
    onRequestAddCapability: () => { },
    onDiffModeChange: () => { },
    onToast: () => { },
  });

  const harness = await createFrameHarness({
    columns: 120,
    rows: 24,
    view(frame) {
      controller.render(frame, frame.rect, makeCtx());
      focus.syncDialog(frame, false);
    },
    keys: (key, frame) => controller.handleKey(key, frame, makeCtx()),
  });

  harness.press('d');
  harness.assertContains('[redacted]');
  harness.assertContains('--- [redacted]');
  harness.assertAbsent(TEST_SECRET, 'Rendered diff screen must never contain raw secret');
});

test('narrow body (<72 cols, e.g. 96-col terminal with inline Inspector) toggles code preview via Enter and returns via Esc', rich, async (t) => {
  const { web } = createMonorepoFixture(t);
  const { createFilesViewController } = await import('../src/workbench/files-view.ts');
  const { createShellFocus, renderShellLayout } = await import('../src/tui-shell.ts');

  const snapshot = inspectWorkbenchRepo(web);
  const controller = createFilesViewController();
  const focus = createShellFocus();
  let inspectorOpen = true;

  const makeCtx = (): FilesViewContext => ({
    snapshot,
    mono: false,
    focus,
    onRequestInspect: () => { },
    onRequestAddCapability: () => { },
    onDiffModeChange: active => { if (active) inspectorOpen = false; },
    onToast: () => { },
  });

  const harness = await createFrameHarness({
    columns: VIEWPORTS.inspector.columns,
    rows: VIEWPORTS.inspector.rows,
    view(frame: Frame) {
      renderShellLayout(frame, {
        activeTab: 'Workspace',
        focus,
        inspector: {
          open: inspectorOpen,
          title: controller.inspectorTitle(snapshot),
          onClose: () => { inspectorOpen = false; },
          render: rect => controller.renderInspector(frame, rect, snapshot, false),
        },
        renderBody: bodyRect => controller.render(frame, bodyRect, makeCtx()),
      });
    },
    keys: (key: Key, frame: Frame) => controller.handleKey(key, frame, makeCtx()),
  });

  assert.equal(controller.isNarrowCodeView(), false);
  harness.assertContains('a-clean.ts');
  harness.assertContains('CAPABILITIES');
  harness.assertAbsent('CLEAN_FILE_PREVIEW_TOKEN', 'Tree-only narrow view should not clip code side-by-side');

  harness.press('enter');
  assert.equal(controller.isNarrowCodeView(), true);
  harness.assertContains('CLEAN_FILE_PREVIEW_TOKEN');
  assert.equal(controller.escapeLabel(), 'Files');

  harness.press('escape');
  assert.equal(controller.isNarrowCodeView(), false);
  harness.assertContains('a-clean.ts');
  harness.assertAbsent('CLEAN_FILE_PREVIEW_TOKEN');
});

test('long diff (>30 lines) keeps FINAL_UNIQUE_DIFF_MARKER_LINE reachable via End across 160x46 -> 120x34 -> 80x24 resizes', rich, async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'wizard-files-resize-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  mkdirSync(join(repo, 'src'), { recursive: true });
  const target = join(repo, 'src', 'long.ts');
  const beforeLines = Array.from({ length: 42 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  writeFileSync(target, beforeLines.join('\n') + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'seed long file');

  const afterLines = Array.from({ length: 42 }, (_, i) => (
    i === 41
      ? "export const tail = 'FINAL_UNIQUE_DIFF_MARKER_LINE';"
      : `export const line${i + 1} = ${(i + 1) * 10};`
  ));
  writeFileSync(target, afterLines.join('\n') + '\n');

  const { createFilesViewController } = await import('../src/workbench/files-view.ts');
  const { createShellFocus } = await import('../src/tui-shell.ts');

  const snapshot = inspectWorkbenchRepo(repo);
  const controller = createFilesViewController();
  const focus = createShellFocus();
  const makeCtx = (): FilesViewContext => ({
    snapshot,
    mono: false,
    focus,
    onRequestInspect: () => { },
    onRequestAddCapability: () => { },
    onDiffModeChange: () => { },
    onToast: () => { },
  });

  const harness = await createFrameHarness({
    columns: VIEWPORTS.wide.columns,
    rows: VIEWPORTS.wide.rows,
    view(frame) {
      controller.render(frame, frame.rect, makeCtx());
      focus.syncDialog(frame, false);
    },
    keys: (key, frame) => controller.handleKey(key, frame, makeCtx()),
  });

  harness.press('d');
  harness.press('x');
  harness.assertContains('Split');

  const sizes = [VIEWPORTS.wide, VIEWPORTS.medium, VIEWPORTS.standard];
  harness.resizeSweep(sizes, (size, h) => {
    h.press('end');
    h.assertContains(
      'FINAL_UNIQUE_DIFF_MARKER_LINE',
      `Final diff line must be reachable via End at ${size.columns}x${size.rows}`,
    );
  });
});

test('resetForSnapshot invalidates file and diff caches for the same root and NO_COLOR stays mono-clean', rich, async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'wizard-files-refresh-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  mkdirSync(join(repo, 'src'), { recursive: true });
  const file = join(repo, 'src', 'app.ts');
  writeFileSync(file, 'const v = "BEFORE_REFRESH_MARKER";\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'v1');

  const { createFilesViewController } = await import('../src/workbench/files-view.ts');
  const { createShellFocus, renderShellLayout } = await import('../src/tui-shell.ts');

  let snapshot: WorkbenchRepoSnapshot = inspectWorkbenchRepo(repo);
  const controller = createFilesViewController();
  const focus = createShellFocus();

  const makeCtx = (): FilesViewContext => ({
    snapshot,
    mono: true,
    focus,
    onRequestInspect: () => { },
    onRequestAddCapability: () => { },
    onDiffModeChange: () => { },
    onToast: () => { },
  });

  const harness = await createFrameHarness({
    columns: 110,
    rows: 26,
    mono: true,
    view(frame) {
      renderShellLayout(frame, {
        activeTab: 'Workspace',
        mono: true,
        focus,
        inspector: {
          open: !controller.isDiffMode(),
          title: controller.inspectorTitle(snapshot),
          onClose: () => { },
          render: rect => controller.renderInspector(frame, rect, snapshot, true),
        },
        renderBody: bodyRect => controller.render(frame, bodyRect, makeCtx()),
      });
    },
    keys: (key, frame) => controller.handleKey(key, frame, makeCtx()),
  });

  harness.assertContains('BEFORE_REFRESH_MARKER');
  harness.assertMonoClean();

  writeFileSync(file, 'const v = "AFTER_REFRESH_MARKER";\n');
  snapshot = inspectWorkbenchRepo(repo);
  controller.resetForSnapshot(snapshot);
  harness.redraw();

  harness.assertContains('AFTER_REFRESH_MARKER');
  harness.assertAbsent('BEFORE_REFRESH_MARKER');
  harness.assertMonoClean();

  harness.press('d');
  harness.assertContains('AFTER_REFRESH_MARKER');
  harness.assertMonoClean();

  writeFileSync(file, 'const v = "EDIT_WHILE_VIEWING_DIFF";\n');
  harness.press('escape');
  harness.assertContains('EDIT_WHILE_VIEWING_DIFF');
  harness.assertAbsent('AFTER_REFRESH_MARKER');
  harness.press('d');
  harness.assertContains('EDIT_WHILE_VIEWING_DIFF');
  harness.assertAbsent('AFTER_REFRESH_MARKER');
});
