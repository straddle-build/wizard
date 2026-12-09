import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WIZARD_VERSION } from '../src/version.ts';
import { CLI, ROOT, tempDir } from './helpers.ts';

function runWithNodeVersion(entry: string, version: string, args: string[]) {
  const preload = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)}, configurable: true });`)}`;
  return spawnSync(process.execPath, ['--import', preload, entry, ...args], { cwd: ROOT, encoding: 'utf8' });
}

test('CLI preflight rejects Node versions below 22.18 before loading runtime modules and allows 22.18+', () => {
  const pkgRoot = tempDir('cli-pkg');
  copyFileSync(join(ROOT, 'package.json'), join(pkgRoot, 'package.json'));
  symlinkSync(join(ROOT, 'node_modules'), join(pkgRoot, 'node_modules'));
  const outDir = join(pkgRoot, 'dist');
  execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(ROOT, 'tsconfig.json'), '--outDir', outDir], { cwd: ROOT });
  const compiledCli = join(outDir, 'cli.js');
  const compiledMain = join(outDir, 'cli-main.js');

  const ok = spawnSync(process.execPath, [compiledCli, '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), WIZARD_VERSION);

  const srcOk = spawnSync(process.execPath, [CLI, '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(srcOk.status, 0, srcOk.stderr);
  assert.equal(srcOk.stdout.trim(), WIZARD_VERSION);

  const pre = runWithNodeVersion(compiledCli, '22.18.0-rc.1', ['--version']);
  assert.equal(pre.status, 0, pre.stderr);
  assert.equal(pre.stdout.trim(), WIZARD_VERSION);

  // Poison cli-main.js so any hoisted or premature import fails loudly instead of passing the version check.
  writeFileSync(compiledMain, 'throw new Error("runtime loaded before Node version check");\n');
  for (const unsupported of ['20.20.2', '22.14.0', '22.17.9']) {
    const r = runWithNodeVersion(compiledCli, unsupported, ['--help']);
    assert.equal(r.status, 1, `${unsupported}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /Node\.js 22\.18/);
    assert.ok(r.stderr.includes(unsupported), r.stderr);
    assert.doesNotMatch(r.stderr, /runtime loaded before Node version check/);
  }
});
