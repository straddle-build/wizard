import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HELPERS_URL = pathToFileURL(fileURLToPath(new URL('./helpers.ts', import.meta.url))).href;

function runInTmp(tmpDir: string, code: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir },
    encoding: 'utf8',
  });
}

test('importing tests/helpers.ts creates no temporary directories until requested', (t) => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), 'wizard-cleanup-import-'));
  t.after(() => rmSync(isolatedTmp, { recursive: true, force: true }));

  const res = runInTmp(isolatedTmp, `
    import assert from 'node:assert/strict';
    import { readdirSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import ${JSON.stringify(HELPERS_URL)};

    assert.deepEqual(readdirSync(tmpdir()), []);
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readdirSync(isolatedTmp), []);
});

test('tempDir and bundleWithoutReview clean up on exit including locked dirs without following symlinks', (t) => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), 'wizard-cleanup-exit-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'wizard-cleanup-outside-'));
  const outsideFile = join(outsideDir, 'keep.txt');
  writeFileSync(outsideFile, 'do-not-touch');
  if (process.platform !== 'win32') chmodSync(outsideDir, 0o500);

  t.after(() => {
    if (process.platform !== 'win32' && existsSync(outsideDir)) chmodSync(outsideDir, 0o700);
    rmSync(outsideDir, { recursive: true, force: true });
    rmSync(isolatedTmp, { recursive: true, force: true });
  });

  const script = `
    import assert from 'node:assert/strict';
    import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { bundleWithoutReview, tempDir } from ${JSON.stringify(HELPERS_URL)};

    const dir = tempDir('demo');
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file.txt'), 'locked');
    symlinkSync(${JSON.stringify(outsideDir)}, join(dir, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
    if (process.platform !== 'win32') chmodSync(locked, 0o000);

    const first = bundleWithoutReview();
    const second = bundleWithoutReview();
    assert.equal(first, second);
    assert.equal(existsSync(join(first, 'plugin.json')), true);
    assert.equal(existsSync(join(first, 'skills', 'straddle-payment-review')), false);
  `;

  const res = runInTmp(isolatedTmp, script);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(readdirSync(isolatedTmp), []);
  assert.equal(readFileSync(outsideFile, 'utf8'), 'do-not-touch');
  if (process.platform !== 'win32') {
    assert.equal(statSync(outsideDir).mode & 0o777, 0o500);
  }
});
