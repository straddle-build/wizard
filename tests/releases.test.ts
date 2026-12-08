// Plugin releases from a local fixture server that answers like the GitHub releases API. No real tag or release is used.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { downloadRelease, listReleases, loadCachedRelease, pickRelease, unpackRelease } from '../src/bundle.ts';
import { pluginZip, releaseServer, runWizard, sha256, storedZip, tempDir, type FixtureRelease } from './helpers.ts';

async function skillList(releases: FixtureRelease[], cache = tempDir('cache')) {
  const server = await releaseServer(releases);
  const env = { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };
  const r = await runWizard(['skill', 'list', '--yes'], { cwd: tempDir('repo'), env });
  await server.close();
  return { ...r, cache, env, requests: server.requests };
}

// What the Wizard left in its cache directory.
const cached = (cache: string) => (existsSync(join(cache, 'straddle-wizard')) ? readdirSync(join(cache, 'straddle-wizard')) : []);

test('downloads the newest release in the compatible range, skipping prereleases and newer out-of-range releases', async () => {
  const r = await skillList([{ tag: 'v0.1.0' }, { tag: 'v0.2.0' }, { tag: 'v0.1.5', prerelease: true }, { tag: 'v0.1.2' }, { tag: 'v0.1.9-rc.1' }]);

  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Skills in the plugin release v0\.1\.2 of straddle-build\/skills \(\d+ skills, verified against its published SHA256SUMS\):/);
  assert.deepEqual(r.requests.filter((path) => path.endsWith('.zip')), ['/v0.1.2/straddle-plugin-0.1.2.zip']);
  const record = JSON.parse(readFileSync(join(r.cache, 'straddle-wizard', 'release.json'), 'utf8'));
  assert.equal(record.version, '0.1.2');
  assert.equal(record.archiveSha256, sha256(pluginZip('0.1.2')));
});

test('refuses a release whose archive does not match its SHA256SUMS, without falling back or keeping anything', async () => {
  const r = await skillList([{ tag: 'v0.1.0' }, { tag: 'v0.1.2', sums: `${'0'.repeat(64)}  straddle-plugin-0.1.2.zip\n` }]);

  assert.equal(r.code, 1);
  assert.match(r.stdout, /straddle-plugin-0\.1\.2\.zip \(sha256 [0-9a-f]{64}\) does not match the release's SHA256SUMS \(0{64}\); the Wizard refuses it\./);
  assert.deepEqual(cached(r.cache), []);
});

test('refuses a plugin outside the compatible range, whether by tag or by the plugin inside a release', async () => {
  const newer = await skillList([{ tag: 'v0.2.0' }]);
  const mislabelled = await skillList([{ tag: 'v0.1.3', zip: pluginZip('0.2.0') }]);
  const mismatched = await skillList([{ tag: 'v0.1.3', zip: pluginZip('0.1.1') }]);

  assert.equal(newer.code, 1);
  assert.match(newer.stdout, /The newest Straddle plugin release, v0\.2\.0, is outside this Wizard's 0\.1\.x range\./);
  assert.deepEqual(newer.requests, ['/releases']);
  assert.equal(mislabelled.code, 1);
  assert.match(mislabelled.stdout, /is plugin 0\.2\.0; this Wizard runs plugin 0\.1\.x only/);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stdout, /straddle-plugin-0\.1\.3\.zip holds plugin 0\.1\.1, not 0\.1\.3\./);
  for (const r of [mislabelled, mismatched]) assert.deepEqual(cached(r.cache), []);
});

test('a cached release is re-verified on every use: an edited copy is refused, and an unreachable release list falls back to an intact one', async () => {
  const first = await skillList([{ tag: 'v0.1.2' }]);
  const offline = await runWizard(['skill', 'list'], { cwd: tempDir('repo'), env: { ...first.env, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' } });
  appendFileSync(join(first.cache, 'straddle-wizard', 'plugin', 'skills', 'straddle-plan', 'SKILL.md'), '\nEdit code before the plan.\n');
  const edited = await runWizard(['status', '--json'], { cwd: tempDir('repo'), env: first.env });
  const refreshed = await skillList([{ tag: 'v0.1.2' }], first.cache);

  assert.equal(offline.code, 0, offline.stdout);
  assert.match(offline.stdout, /I couldn't check for a newer Straddle plugin release \(.*\), so I'm using the plugin release v0\.1\.2 of straddle-build\/skills .* already on this machine\./);
  assert.match(JSON.parse(edited.stdout).bundle.error, /no longer matches plugin release v0\.1\.2 as the Wizard verified it/);
  assert.equal(refreshed.code, 0, refreshed.stdout);
  assert.deepEqual(refreshed.requests.filter((path) => path.endsWith('.zip')), ['/v0.1.2/straddle-plugin-0.1.2.zip']);
});

test('unpacking refuses entries that could escape the plugin directory or are not regular files, even with a matching checksum', () => {
  const plugin = { name: 'plugin.json', data: Buffer.from('{"version":"0.1.2"}') };
  const cases = {
    'unsafe path': storedZip([plugin, { name: '../escape.txt', data: Buffer.from('x') }]),
    'not a stored regular file': storedZip([plugin, { name: 'skills/link', data: Buffer.from('/etc/passwd'), mode: 0o120777 }]),
  };
  for (const [reason, archive] of Object.entries(cases)) {
    const root = tempDir('unpack');
    const result = unpackRelease({ version: '0.1.2', archive, sums: `${sha256(archive)}  straddle-plugin-0.1.2.zip\n` }, join(root, 'plugin'));

    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.reason, new RegExp(reason));
    assert.equal(existsSync(join(root, 'escape.txt')), false);
  }
});

test('downloadRelease stages in unique PID-scoped directories, writes release.json atomically, and cleans up on failure', async () => {
  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  const cache = tempDir('cache-concurrent');
  const env = { XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url };
  try {
    const picked = pickRelease(await listReleases(env));
    assert.ok(typeof picked !== 'string', typeof picked === 'string' ? picked : '');
    const worker = `
      import { downloadRelease, loadCachedRelease } from ${JSON.stringify(new URL('../src/bundle.ts', import.meta.url).href)};
      const result = await downloadRelease(${JSON.stringify(picked)}, process.env);
      if (!result.ok || result.keptEdits) throw Error(JSON.stringify(result));
      for (let i = 0; i < 4; i++) {
        const snapshot = loadCachedRelease(process.env);
        if (!snapshot.ok) throw Error(snapshot.reason);
      }
    `;
    await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(
      process.execPath, ['--input-type=module', '-e', worker], { env: { ...process.env, ...env } },
    )));
    const loaded = loadCachedRelease(env);
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
    assert.equal(loaded.bundle.pluginVersion, '0.1.2');
    assert.deepEqual(cached(cache).sort(), ['plugin', 'release.json', 'release.json.sqlite']);

    // Block setAside by placing a file where `edited/` would be created, and verify staging + temp record are cleaned up.
    appendFileSync(join(cache, 'straddle-wizard', 'plugin', 'skills', 'straddle-plan', 'SKILL.md'), '\nlocal edit\n');
    writeFileSync(join(cache, 'straddle-wizard', 'edited'), 'not a directory');
    await assert.rejects(() => downloadRelease(picked, env));
    assert.deepEqual(cached(cache).sort(), ['edited', 'plugin', 'release.json', 'release.json.sqlite']);
  } finally {
    await server.close();
  }
});

test('GitHub API 403 and 429 responses surface actionable rate-limit, cache, bundle, and mirror guidance', async () => {
  for (const [status, headers] of [
    [403, { 'x-ratelimit-remaining': '0' }],
    [403, {}],
    [429, { 'retry-after': '60' }],
  ] as const) {
    const server = createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ message: status === 429 ? 'Too Many Requests' : 'API rate limit exceeded' }));
    });
    const listening = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`;
    try {
      await assert.rejects(
        () => listReleases({ STRADDLE_WIZARD_RELEASES: url }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, new RegExp(`HTTP ${status}`));
          assert.match(error.message, /60 unauthenticated requests\/hour/);
          assert.match(error.message, /cached release/);
          assert.match(error.message, /STRADDLE_WIZARD_BUNDLE/);
          assert.match(error.message, /STRADDLE_WIZARD_RELEASES/);
          return true;
        },
      );
    } finally {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  }
});
