// Plugin releases from a local fixture server that answers like the GitHub releases API. No real tag or release is used.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { downloadRelease, isOffline, listReleases, loadCachedRelease, newerOutsideRange, pickRelease, releaseCommits, releaseNotes, releasesSince, unpackRelease } from '../src/bundle.ts';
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

interface GithubFixtureOptions {
  latest?: (reqUrl: string, base: string) => { status: number; headers?: Record<string, string>; body?: string };
  atom?: (base: string) => { status: number; headers?: Record<string, string>; body?: string };
  apiReleases?: (base: string) => { status: number; headers?: Record<string, string>; body?: string };
  apiCompare?: (range: string) => { status: number; headers?: Record<string, string>; body?: string };
  downloads?: Record<string, { zip?: Buffer; sums?: string }>;
}

async function githubFixture(opts: GithubFixtureOptions) {
  const apiRequests: string[] = [];
  const files = new Map<string, Buffer>();
  for (const [tag, spec] of Object.entries(opts.downloads ?? {})) {
    const version = tag.slice(1);
    const archive = `straddle-plugin-${version}.zip`;
    const zip = spec.zip ?? pluginZip(version);
    files.set(`/straddle-build/skills/releases/download/${tag}/${archive}`, zip);
    files.set(`/straddle-build/skills/releases/download/${tag}/SHA256SUMS`, Buffer.from(spec.sums ?? `${sha256(zip)}  ${archive}\n`));
  }

  let base = '';
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const path = url.replace(/\?.*$/, '');
    if (path.startsWith('/repos/')) apiRequests.push(url);

    if (path === '/straddle-build/skills/releases/latest' && opts.latest) {
      const reply = opts.latest(url, base);
      res.writeHead(reply.status, reply.headers).end(reply.body ?? '');
      return;
    }
    if (path === '/straddle-build/skills/releases.atom' && opts.atom) {
      const reply = opts.atom(base);
      res.writeHead(reply.status, { 'content-type': 'application/atom+xml', ...reply.headers }).end(reply.body ?? '');
      return;
    }
    if (path === '/repos/straddle-build/skills/releases' && opts.apiReleases) {
      const reply = opts.apiReleases(base);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(reply.body ?? '');
      return;
    }
    if (path.startsWith('/repos/straddle-build/skills/compare/') && opts.apiCompare) {
      const range = path.slice('/repos/straddle-build/skills/compare/'.length);
      const reply = opts.apiCompare(range);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(reply.body ?? '');
      return;
    }
    const asset = files.get(path);
    res.writeHead(asset ? 200 : 404).end(asset);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    webUrl: `${base}/straddle-build/skills/releases`,
    apiUrl: `${base}/repos/straddle-build/skills/releases?per_page=100`,
    apiRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function atomFeed(base: string, entries: Array<{ tag: string; href?: string; content?: string; extra?: string }>): string {
  const items = entries.map((e) => [
    '  <entry>',
    `    <id>tag:github.com,2008:Repository/1/${e.tag}</id>`,
    `    <link rel="alternate" type="text/html" href="${e.href ?? `${base}/straddle-build/skills/releases/tag/${e.tag}`}"/>`,
    `    <title>${e.tag}</title>`,
    e.content ? `    <content type="html">${e.content}</content>` : '',
    e.extra ?? '',
    '  </entry>',
  ].filter(Boolean).join('\n')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <title>Release notes</title>\n${items}\n</feed>\n`;
}

function apiReleasePayload(base: string, tags: string[]): string {
  return JSON.stringify(tags.map((tag) => {
    const version = tag.slice(1);
    const archive = `straddle-plugin-${version}.zip`;
    return {
      tag_name: tag,
      draft: false,
      prerelease: false,
      html_url: `${base}/straddle-build/skills/releases/tag/${tag}`,
      body: '',
      assets: [archive, 'SHA256SUMS'].map((name) => ({
        name,
        browser_download_url: `${base}/straddle-build/skills/releases/download/${tag}/${name}`,
      })),
    };
  }));
}

test('default github.com redirect resolves and downloads a 0.1.x release with zero api.github.com requests even when API is rate-limited', async () => {
  for (const locationStyle of ['absolute', 'root-relative', 'path-relative'] as const) {
    const fixture = await githubFixture({
      latest: (_url, base) => ({
        status: 302,
        headers: {
          location: locationStyle === 'absolute'
            ? `${base}/straddle-build/skills/releases/tag/v0.1.4`
            : locationStyle === 'root-relative'
              ? '/straddle-build/skills/releases/tag/v0.1.4'
              : 'tag/v0.1.4',
        },
      }),
      apiReleases: () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: JSON.stringify({ message: 'API rate limit exceeded' }) }),
      downloads: { 'v0.1.4': {} },
    });
    const cache = tempDir('cache-web-redirect');
    try {
      const listed = await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl });
      const picked = pickRelease(listed);
      assert.ok(typeof picked !== 'string', typeof picked === 'string' ? picked : '');
      assert.equal(picked.tag, 'v0.1.4');
      assert.equal(newerOutsideRange(listed), null);
      const downloaded = await downloadRelease(picked, { XDG_CACHE_HOME: cache });
      assert.ok(downloaded.ok, downloaded.ok ? '' : downloaded.reason);
      assert.equal(downloaded.bundle.pluginVersion, '0.1.4');
      assert.deepEqual(fixture.apiRequests, []);
    } finally {
      await fixture.close();
    }
  }
});

test('the latest redirect selects the update; Atom supplies its changelog and the intermediate release notes', async () => {
  const fixture = await githubFixture({
    latest: () => ({ status: 302, headers: { location: 'tag/v0.1.4' } }),
    atom: (base) => ({ status: 200, body: atomFeed(base, [
      { tag: 'v0.2.0' },
      { tag: 'v0.1.5', content: 'Preview, not the latest release' },
      { tag: 'v0.1.4', content: '&lt;p&gt;Built by scripts/kit-release from &lt;tt&gt;abc&lt;/tt&gt;.&lt;/p&gt;'
        + '&lt;ul&gt;&lt;li&gt;Support &lt;code&gt;&amp;lt;id&amp;gt;&lt;/code&gt; &amp;amp; names.&lt;/li&gt;&lt;li&gt;Don&amp;#39;t retry.&lt;/li&gt;&lt;/ul&gt;' },
      { tag: 'v0.1.3', content: '&lt;p&gt;Earlier change.&lt;br /&gt;Second line.&lt;/p&gt;' },
      { tag: 'v0.1.2', content: 'Already installed' },
    ]) }),
  });
  try {
    const listed = await listReleases({}, fixture);
    const picked = pickRelease(listed);
    assert.ok(typeof picked !== 'string');
    assert.equal(picked.tag, 'v0.1.4');
    assert.equal(newerOutsideRange(listed), null);
    assert.deepEqual(releasesSince(listed, '0.1.2', picked).map((r) => [r.tag, releaseNotes(r)]), [
      ['v0.1.4', ['- Support <id> & names.', "- Don't retry."]],
      ['v0.1.3', ['Earlier change.', 'Second line.']],
    ]);
    assert.deepEqual(fixture.apiRequests, []);
  } finally {
    await fixture.close();
  }
});

test('when releases/latest redirects to v0.2.0, Atom resolves the newest 0.1.x release and reports v0.2.0 without hitting rate-limited API', async () => {
  const fixture = await githubFixture({
    latest: (_url, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.2.0` } }),
    atom: (base) => ({
      status: 200,
      body: `<!-- <entry><link rel="alternate" href="${base}/straddle-build/skills/releases/tag/v0.1.9"/></entry> -->\n` + atomFeed(base, [
        { tag: 'v0.2.0', content: `&lt;a href="${base}/straddle-build/skills/releases/tag/v0.1.8"&gt;spoof&lt;/a&gt;<link rel="alternate" href="${base}/straddle-build/skills/releases/tag/v0.1.8"/>` },
        { tag: 'v0.1.5-rc.1' },
        { tag: 'v0.1.2', content: '&lt;p&gt;Compatible release notes.&lt;/p&gt;' },
        { tag: 'v0.1.1' },
      ]),
    }),
    apiReleases: () => ({ status: 429, headers: { 'retry-after': '60' }, body: JSON.stringify({ message: 'Too Many Requests' }) }),
    downloads: { 'v0.1.2': {} },
  });
  const cache = tempDir('cache-atom');
  try {
    const listed = await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl });
    assert.equal(newerOutsideRange(listed)?.tag, 'v0.2.0');
    const picked = pickRelease(listed);
    assert.ok(typeof picked !== 'string', typeof picked === 'string' ? picked : '');
    assert.equal(picked.tag, 'v0.1.2');
    assert.deepEqual(releaseNotes(picked), ['Compatible release notes.']);
    const downloaded = await downloadRelease(picked, { XDG_CACHE_HOME: cache });
    assert.ok(downloaded.ok, downloaded.ok ? '' : downloaded.reason);
    assert.equal(downloaded.bundle.pluginVersion, '0.1.2');
    assert.deepEqual(fixture.apiRequests, []);
  } finally {
    await fixture.close();
  }
});

test('when releases/latest is v0.2.0 and Atom only lists v0.2.0 without truncation, reports out-of-range without hitting API', async () => {
  const fixture = await githubFixture({
    latest: (_url, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.2.0` } }),
    atom: (base) => ({ status: 200, body: atomFeed(base, [{ tag: 'v0.2.0' }]) }),
    apiReleases: () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: JSON.stringify({ message: 'API rate limit exceeded' }) }),
  });
  try {
    const listed = await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl });
    assert.equal(newerOutsideRange(listed)?.tag, 'v0.2.0');
    const picked = pickRelease(listed);
    assert.equal(typeof picked, 'string');
    assert.match(picked as string, /The newest Straddle plugin release, v0\.2\.0, is outside this Wizard's 0\.1\.x range\./);
    assert.deepEqual(fixture.apiRequests, []);
  } finally {
    await fixture.close();
  }
});

test('when releases/latest is v0.2.0 and Atom is truncated or malformed, falls back to api.github.com once', async () => {
  const truncatedEntries = Array.from({ length: 10 }, (_, i) => ({ tag: `v0.2.${i}` }));
  for (const atomBody of [
    atomFeed('http://placeholder', truncatedEntries),
    '<not-an-atom-feed>',
    '<feed><entry><link href="https://example.com"/></feed>',
  ]) {
    const fixture = await githubFixture({
      latest: (_url, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.2.9` } }),
      atom: (base) => ({ status: 200, body: atomBody.replaceAll('http://placeholder', base) }),
      apiReleases: (base) => ({ status: 200, body: apiReleasePayload(base, ['v0.2.9', 'v0.1.3']) }),
    });
    try {
      const listed = await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl });
      assert.equal(newerOutsideRange(listed)?.tag, 'v0.2.9');
      const picked = pickRelease(listed);
      assert.ok(typeof picked !== 'string', typeof picked === 'string' ? picked : '');
      assert.equal(picked.tag, 'v0.1.3');
      assert.equal(fixture.apiRequests.length, 1);
    } finally {
      await fixture.close();
    }
  }
});

test('hostile or broken web redirects fall back to api.github.com, and offline cache remains intact when both fail', async (t) => {
  const cases: Array<{ name: string; latest: NonNullable<GithubFixtureOptions['latest']>; timeout?: boolean }> = [
    { name: 'non-redirect 200', latest: () => ({ status: 200, body: '<html>ok</html>' }) },
    { name: 'missing Location header', latest: () => ({ status: 302 }) },
    { name: 'non-semver tag', latest: (_u, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.1.2-rc.1` } }) },
    { name: 'cross-origin host redirect (SSRF guard)', latest: () => ({ status: 302, headers: { location: 'https://evil.example/straddle-build/skills/releases/tag/v0.1.2' } }) },
    { name: 'protocol-relative host redirect', latest: () => ({ status: 302, headers: { location: '//evil.example/straddle-build/skills/releases/tag/v0.1.2' } }) },
    { name: 'wrong repository path', latest: (_u, base) => ({ status: 302, headers: { location: `${base}/evil-org/skills/releases/tag/v0.1.2` } }) },
    { name: 'credentials in redirect URL', latest: (_u, base) => ({ status: 302, headers: { location: base.replace('http://', 'http://user:pass@') + '/straddle-build/skills/releases/tag/v0.1.2' } }) },
    { name: 'query string on tag URL', latest: (_u, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.1.2?next=1` } }) },
    { name: 'timeout on web endpoint', latest: () => ({ status: 302, headers: { location: 'tag/v0.1.2' } }), timeout: true },
  ];

  for (const tc of cases) {
    const fixture = await githubFixture({
      latest: tc.latest,
      apiReleases: (base) => ({ status: 200, body: apiReleasePayload(base, ['v0.1.2']) }),
    });
    try {
      if (tc.timeout) t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')), { times: 1 });
      const listed = await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl });
      const picked = pickRelease(listed);
      assert.ok(typeof picked !== 'string', `${tc.name}: ${String(picked)}`);
      assert.equal(picked.tag, 'v0.1.2', tc.name);
      assert.equal(fixture.apiRequests.length, 1, tc.name);
    } finally {
      await fixture.close();
    }
  }

  // When both web discovery and API fallback fail, listReleases rejects and an existing verified cache stays usable.
  const cache = tempDir('cache-both-fail');
  const seed = await githubFixture({
    latest: (_u, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.1.2` } }),
    downloads: { 'v0.1.2': {} },
  });
  try {
    const picked = pickRelease(await listReleases({}, { webUrl: seed.webUrl, apiUrl: seed.apiUrl }));
    assert.ok(typeof picked !== 'string');
    const seeded = await downloadRelease(picked, { XDG_CACHE_HOME: cache });
    assert.ok(seeded.ok);
  } finally {
    await seed.close();
  }

  const broken = await githubFixture({
    latest: () => ({ status: 503 }),
    apiReleases: () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: JSON.stringify({ message: 'API rate limit exceeded' }) }),
  });
  try {
    await assert.rejects(
      () => listReleases({}, { webUrl: broken.webUrl, apiUrl: broken.apiUrl }),
      /HTTP 403.*60 unauthenticated requests\/hour.*web release lookup also failed/i,
    );
    const cachedRelease = loadCachedRelease({ XDG_CACHE_HOME: cache });
    assert.ok(cachedRelease.ok, cachedRelease.ok ? '' : cachedRelease.reason);
    assert.equal(cachedRelease.bundle.pluginVersion, '0.1.2');
  } finally {
    await broken.close();
  }
});

test('web-discovered releases still enforce strict SHA256SUMS verification', async () => {
  const fixture = await githubFixture({
    latest: (_u, base) => ({ status: 302, headers: { location: `${base}/straddle-build/skills/releases/tag/v0.1.2` } }),
    downloads: { 'v0.1.2': { sums: `${'0'.repeat(64)}  straddle-plugin-0.1.2.zip\n` } },
  });
  const cache = tempDir('cache-bad-sums');
  try {
    const picked = pickRelease(await listReleases({}, { webUrl: fixture.webUrl, apiUrl: fixture.apiUrl }));
    assert.ok(typeof picked !== 'string');
    const downloaded = await downloadRelease(picked, { XDG_CACHE_HOME: cache });
    assert.equal(downloaded.ok, false);
    assert.match(downloaded.ok ? '' : downloaded.reason, /does not match the release's SHA256SUMS/);
    assert.deepEqual(cached(cache), []);
  } finally {
    await fixture.close();
  }
});

test('releaseCommits surfaces a concise error when GitHub compare API returns 403 or 429', async () => {
  for (const [status, headers, expected] of [
    [403, { 'x-ratelimit-remaining': '0' }, /HTTP 403 \(GitHub API rate limit exceeded\)$/],
    [429, { 'retry-after': '60' }, /HTTP 429 \(GitHub API rate limit exceeded\)$/],
  ] as const) {
    const fixture = await githubFixture({
      apiCompare: () => ({ status, headers, body: JSON.stringify({ message: 'API rate limit exceeded' }) }),
    });
    try {
      await assert.rejects(
        () => releaseCommits({}, 'v0.1.1', 'v0.1.2', { apiUrl: fixture.apiUrl }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, expected);
          assert.doesNotMatch(error.message, /STRADDLE_WIZARD_RELEASES|--bundle/);
          return true;
        },
      );
    } finally {
      await fixture.close();
    }
  }
});

test('STRADDLE_WIZARD_OFFLINE blocks listReleases, downloadRelease, and releaseCommits before any network request', async () => {
  for (const value of ['1', 'true', 'YES', ' true ']) assert.equal(isOffline({ STRADDLE_WIZARD_OFFLINE: value }), true);
  for (const value of ['', '0', 'false', 'no', undefined]) assert.equal(isOffline({ STRADDLE_WIZARD_OFFLINE: value }), false);

  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  try {
    const offlineEnv = { XDG_CACHE_HOME: tempDir('offline-cache'), STRADDLE_WIZARD_RELEASES: server.url, STRADDLE_WIZARD_OFFLINE: '1' };
    await assert.rejects(() => listReleases(offlineEnv), /STRADDLE_WIZARD_OFFLINE/);
    await assert.rejects(() => releaseCommits(offlineEnv, 'v0.1.1', 'v0.1.2'), /STRADDLE_WIZARD_OFFLINE/);
    const downloaded = await downloadRelease({
      tag: 'v0.1.2',
      version: '0.1.2',
      page: `${server.url}/tag/v0.1.2`,
      archiveUrl: `${server.url.replace('/releases', '')}/v0.1.2/straddle-plugin-0.1.2.zip`,
      sumsUrl: `${server.url.replace('/releases', '')}/v0.1.2/SHA256SUMS`,
      notes: '',
    }, offlineEnv);
    assert.equal(downloaded.ok, false);
    if (!downloaded.ok) assert.match(downloaded.reason, /STRADDLE_WIZARD_OFFLINE/);
    assert.deepEqual(server.requests, []);
  } finally {
    await server.close();
  }
});
