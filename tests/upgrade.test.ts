import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  classifySdkStatus,
  extractConstraintSemver,
  filterReleasesBetween,
  parseChangelogMarkdown,
  parseRegistryLatestVersion,
  parseSdkReleasesAtom,
  parseSemver,
  runUpgradeAudit,
  upgradeCachePath,
} from '../src/upgrade.ts';
import { SKILLS_SOURCE, tempDir, writeFiles } from './helpers.ts';

const CLEANUP: string[] = [];
after(() => {
  for (const dir of CLEANUP) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(label: string): string {
  const dir = tempDir(label);
  CLEANUP.push(dir);
  return dir;
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const SAMPLE_CHANGELOG_MD = `
# Changelog

**October 14, 2026**

&#x20;**Bridge v2 and Balance Check**

![Bridge preview](https://docs.straddle.com/images/bridge.png)

Use the updated \`<straddle-bridge>\` web component and enable \`config.balance_check\` on charges.

**September 20, 2026**

&#x20;**Return Recovery & Resubmits**

Retry R01 and R09 charges with \`resubmitCharge\` and lift eligible R29 blocks once via \`unblockPaykey\`.

**August 12, 2026**

&#x20;**Deprecated React Embed Wrapper**

The legacy React embed wrapper is deprecated in favor of hosted iframe onboarding.
`;

function sampleAtom(entries: Array<{ tag: string; updated?: string; html: string }>): string {
  const escapeXml = (s: string) => s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const body = entries
    .map((e) => `
  <entry>
    <id>tag:github.com,2008:Repository/1/${e.tag}</id>
    <updated>${e.updated ?? '2026-10-01T12:00:00Z'}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/straddle-build/straddle-typescript/releases/tag/${e.tag}"/>
    <title>${e.tag}</title>
    <content type="html">${escapeXml(e.html)}</content>
  </entry>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">${body}\n</feed>`;
}

describe('upgrade semver & registry parsers', () => {
  it('parses strict stable semver and classifies upgrade status across all variants', () => {
    assert.equal(parseSemver('v1.2.3')?.raw, '1.2.3');
    assert.equal(parseSemver('1.2.3-beta.1'), null);
    assert.equal(parseSemver('https://github.com/straddle-build/straddle-typescript'), null);

    assert.deepEqual(extractConstraintSemver('1.0.4'), { version: '1.0.4', exact: true });
    assert.deepEqual(extractConstraintSemver('==1.0.5'), { version: '1.0.5', exact: true });
    assert.deepEqual(extractConstraintSemver('^1.0.4'), { version: '1.0.4', exact: false });
    assert.deepEqual(extractConstraintSemver('>=1.0.4,<2.0.0'), { version: '1.0.4', exact: false });
    assert.equal(extractConstraintSemver('git+https://example.com/sdk.git'), null);

    assert.equal(classifySdkStatus(false, null, '1.1.0'), 'no-sdk');
    assert.equal(classifySdkStatus(true, null, '1.1.0'), 'unknown-installed');
    assert.equal(classifySdkStatus(true, '1.1.0', '1.1.0'), 'up-to-date');
    assert.equal(classifySdkStatus(true, '1.0.4', '1.0.5'), 'patch-available');
    assert.equal(classifySdkStatus(true, '1.0.4', '1.1.0'), 'minor-available');
    assert.equal(classifySdkStatus(true, '1.0.4', '2.0.0'), 'major-available');
  });

  it('parses all 5 official SDK registry formats and skips prereleases and yanked PyPI releases', () => {
    assert.equal(parseRegistryLatestVersion('typescript', JSON.stringify({ version: '1.1.2' })), '1.1.2');
    assert.equal(parseRegistryLatestVersion('typescript', JSON.stringify({ version: '2.0.0-beta.1' })), null);

    assert.equal(parseRegistryLatestVersion('python', JSON.stringify({ info: { version: '1.1.5' } })), '1.1.5');
    assert.equal(
      parseRegistryLatestVersion(
        'python',
        JSON.stringify({
          info: { version: '1.2.0a1' },
          releases: {
            '1.0.5': [{ yanked: false }],
            '1.1.0': [{ yanked: false }],
            '1.1.1': [{ yanked: true }],
            '1.2.0-rc.1': [{ yanked: false }],
          },
        }),
      ),
      '1.1.0',
    );

    assert.equal(parseRegistryLatestVersion('ruby', JSON.stringify({ version: '1.1.0' })), '1.1.0');
    assert.equal(
      parseRegistryLatestVersion('dotnet', JSON.stringify({ versions: ['1.0.0', '1.0.4', '1.2.0-preview.1', '1.1.0'] })),
      '1.1.0',
    );
    assert.equal(parseRegistryLatestVersion('go', JSON.stringify({ Version: 'v1.1.3', Time: '2026-10-01T00:00:00Z' })), '1.1.3');
    assert.equal(parseRegistryLatestVersion('go', JSON.stringify({ Version: 'v2.0.0-rc.1' })), null);
  });
});

describe('upgrade Atom release feed & changelog parsers', () => {
  it('summarizes large breaking-change releases cleanly and filters strictly installed < release <= latest', () => {
    const manyBreakingItems = Array.from(
      { length: 400 },
      (_, i) => `<li><strong>charges:</strong> updated generated schema field #${i + 1}</li>`,
    ).join('');
    const xml = sampleAtom([
      { tag: 'v1.2.0', html: '<h3>Features</h3><ul><li>Future release above latest</li></ul>' },
      {
        tag: 'v1.1.0',
        html: `
          <h2>1.1.0</h2>
          <h3>⚠ BREAKING CHANGES</h3>
          <ul>
            <li><strong>errors:</strong> updated error response surface for status_details</li>
            ${manyBreakingItems}
          </ul>
          <h3>Features</h3>
          <ul><li>Added proof of authorization upload</li></ul>
        `,
      },
      { tag: 'v1.0.5', html: '<h3>Bug Fixes</h3><ul><li>Fixed retry header</li></ul>' },
      { tag: 'v1.0.4', html: '<h3>Features</h3><ul><li>Installed baseline</li></ul>' },
      { tag: 'v2.0.0-beta.1', html: '<h3>⚠ BREAKING CHANGES</h3><ul><li>Prerelease ignored</li></ul>' },
    ]);

    const parsed = parseSdkReleasesAtom(xml);
    assert.deepEqual(parsed.map((r) => r.version), ['1.2.0', '1.1.0', '1.0.5', '1.0.4']);

    const between = filterReleasesBetween(parsed, '1.0.4', '1.1.0');
    assert.deepEqual(between.map((r) => r.version), ['1.1.0', '1.0.5']);
    assert.equal(between[0]!.breakingCount, 401);
    assert.equal(between[0]!.breakingHighlights.length, 5);
    assert.ok(between[0]!.breakingResources.includes('charges'));
    assert.ok(between[0]!.breakingResources.includes('errors'));
    assert.deepEqual(between[0]!.features, ['Added proof of authorization upload']);
  });

  it('rejects XML DTD / XXE declarations and malformed Atom feeds', () => {
    assert.throws(
      () => parseSdkReleasesAtom('<?xml version="1.0"?><!DOCTYPE feed [<!ENTITY xxe "bad">]><feed></feed>'),
      /disallowed XML DTD/i,
    );
    assert.throws(() => parseSdkReleasesAtom('not xml at all'), /malformed/i);
  });

  it('parses dated changelog Markdown entries while preserving custom elements and stripping images', () => {
    const entries = parseChangelogMarkdown(SAMPLE_CHANGELOG_MD);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]!.date, 'October 14, 2026');
    assert.equal(entries[0]!.isoDate, '2026-10-14');
    assert.equal(entries[0]!.title, 'Bridge v2 and Balance Check');
    assert.match(entries[0]!.summary, /<straddle-bridge>/);
    assert.match(entries[0]!.summary, /config\.balance_check/);
    assert.doesNotMatch(entries[0]!.summary, /images\/bridge\.png/);
    assert.ok(entries[0]!.capabilities.includes('bridge'));
    assert.ok(entries[0]!.capabilities.includes('charges'));

    assert.equal(entries[1]!.kind, 'feature');
    assert.ok(entries[1]!.capabilities.includes('returns'));

    assert.equal(entries[2]!.kind, 'deprecation');
    assert.ok(entries[2]!.capabilities.includes('embed'));
  });
});

describe('runUpgradeAudit live, lockfile refinement, and 3-tier offline fallback', () => {
  it('resolves exact installed version from node_modules, fetches live feeds, and populates 0o600 cache', async () => {
    const repo = makeTemp('ts-repo');
    const cacheHome = makeTemp('cache-home');
    writeFiles(repo, {
      'package.json': JSON.stringify({
        name: 'billing-app',
        dependencies: { '@straddlecom/straddle': '^1.0.0' },
        devDependencies: { typescript: '5.6.0' },
      }),
      'tsconfig.json': '{}',
      'node_modules/@straddlecom/straddle/package.json': JSON.stringify({
        name: '@straddlecom/straddle',
        version: '1.0.4',
      }),
      'src/payments.ts': `
        import Straddle from '@straddlecom/straddle';
        export async function charge(client: Straddle) {
          return client.charges.create({ amount: 500 } as never);
        }
      `,
    });

    const atomXml = sampleAtom([
      {
        tag: 'v1.1.0',
        html: '<h3>⚠ BREAKING CHANGES</h3><ul><li><strong>errors:</strong> tightened typed error surface</li></ul>',
      },
      { tag: 'v1.0.4', html: '<h3>Features</h3><ul><li>Initial release</li></ul>' },
    ]);

    await withServer(
      (req, res) => {
        if (req.url === '/@straddlecom/straddle/latest') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ version: '1.1.0' }));
          return;
        }
        if (req.url === '/releases.atom') {
          res.writeHead(200, { 'content-type': 'application/atom+xml' });
          res.end(atomXml);
          return;
        }
        if (req.url === '/changelog.md') {
          res.writeHead(200, { 'content-type': 'text/markdown' });
          res.end(SAMPLE_CHANGELOG_MD);
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const env = { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '' };
        const fixedNow = new Date('2026-10-15T12:00:00.000Z');
        const liveReport = await runUpgradeAudit({
          repo,
          env,
          bundle: null,
          now: fixedNow,
          registryUrl: baseUrl,
          releasesUrl: `${baseUrl}/releases.atom`,
          changelogUrl: `${baseUrl}/changelog.md`,
        });

        assert.equal(liveReport.sdk.id, 'typescript');
        assert.equal(liveReport.sdk.installedVersion, '1.0.4');
        assert.equal(liveReport.sdk.declaredVersion, '^1.0.0');
        assert.equal(liveReport.sdk.installedPrecision, 'exact');
        assert.equal(liveReport.sdk.installedSource, 'node_modules/@straddlecom/straddle/package.json');
        assert.equal(liveReport.sdk.latestVersion, '1.1.0');
        assert.equal(liveReport.sdk.status, 'minor-available');
        assert.equal(liveReport.sdk.releasesBetween.length, 1);
        assert.equal(liveReport.sdk.releasesBetween[0]!.version, '1.1.0');
        assert.equal(liveReport.sources.registry.source, 'live');
        assert.equal(liveReport.sources.releases.source, 'live');
        assert.equal(liveReport.sources.changelog.source, 'live');
        assert.deepEqual(liveReport.warnings, []);
        assert.equal(liveReport.canApplyUpgrade, true);

        const cacheFile = upgradeCachePath(env);
        assert.ok(existsSync(cacheFile));
        assert.equal(statSync(cacheFile).mode & 0o777, 0o600);

        // Tier 2: subsequent offline run reads valid cache and records cachedAt + explicit warnings.
        const cachedReport = await runUpgradeAudit({
          repo,
          env: { ...env, STRADDLE_WIZARD_OFFLINE: '1' },
          bundle: null,
        });
        assert.equal(cachedReport.sdk.latestVersion, '1.1.0');
        assert.equal(cachedReport.sources.registry.source, 'cache');
        assert.equal(cachedReport.sources.registry.cachedAt, fixedNow.toISOString());
        assert.equal(cachedReport.sources.releases.source, 'cache');
        assert.equal(cachedReport.sources.changelog.source, 'cache');
        assert.ok(cachedReport.warnings.length >= 3);
      },
    );
  });

  it('falls back to plugin bundle metadata when cold offline, and built-in fallback when bundle is absent', async () => {
    const repo = makeTemp('py-repo');
    const coldCache = makeTemp('cold-cache');
    writeFiles(repo, {
      'pyproject.toml': '[project]\nname = "app"\ndependencies = ["straddle>=1.0.0"]\n',
      'app.py': 'import straddle\nclient.charges.create()\n',
    });

    const env = { ...process.env, XDG_CACHE_HOME: coldCache, STRADDLE_WIZARD_OFFLINE: '1' };

    const withBundle = await runUpgradeAudit({ repo, env, bundlePath: SKILLS_SOURCE });
    assert.equal(withBundle.sdk.id, 'python');
    assert.equal(withBundle.sdk.latestVersion, '1.0.5');
    assert.equal(withBundle.sources.registry.source, 'bundle');
    assert.ok(withBundle.sources.registry.bundleVersion);
    assert.equal(withBundle.sources.releases.source, 'bundle');
    assert.equal(withBundle.sources.changelog.source, 'bundle');
    assert.ok(withBundle.warnings.length >= 3);

    const noBundle = await runUpgradeAudit({ repo, env, bundle: null });
    assert.equal(noBundle.sdk.latestVersion, '1.0.5');
    assert.equal(noBundle.sources.registry.source, 'bundled-fallback');
    assert.equal(noBundle.sources.releases.source, 'bundled-fallback');
    assert.equal(noBundle.sources.changelog.source, 'bundled-fallback');
  });

  it('detects legacy Go module path and direct HTTP API repos cleanly', async () => {
    const goRepo = makeTemp('go-legacy');
    const coldCache = makeTemp('go-cache');
    writeFiles(goRepo, {
      'go.mod': 'module example.com/app\n\ngo 1.23\n\nrequire github.com/straddleio/straddle-go v1.0.4\n',
      'main.go': 'package main\nimport straddle "github.com/straddleio/straddle-go"\nfunc f(){ _ = straddle.NewClient() }\n',
    });

    const goReport = await runUpgradeAudit({
      repo: goRepo,
      env: { ...process.env, XDG_CACHE_HOME: coldCache, STRADDLE_WIZARD_OFFLINE: '1' },
      bundle: null,
    });
    assert.equal(goReport.sdk.id, 'go');
    assert.equal(goReport.sdk.legacyPackage, true);
    assert.equal(goReport.sdk.packageName, 'github.com/straddleio/straddle-go');
    assert.equal(goReport.sdk.recommendedPackage, 'github.com/straddle-build/straddle-go');
    assert.equal(goReport.canApplyUpgrade, true);

    const directRepo = makeTemp('direct-api');
    writeFiles(directRepo, {
      'package.json': JSON.stringify({ name: 'direct', devDependencies: { typescript: '5.6.0' } }),
      'tsconfig.json': '{}',
      'src/api.ts': 'export const url = "https://sandbox.straddle.com/v1/charges";\n',
    });
    const directReport = await runUpgradeAudit({
      repo: directRepo,
      env: { ...process.env, XDG_CACHE_HOME: coldCache, STRADDLE_WIZARD_OFFLINE: '1' },
      bundle: null,
    });
    assert.equal(directReport.sdk.status, 'no-sdk');
    assert.equal(directReport.directApi, true);
    assert.equal(directReport.sdk.recommendedPackage, '@straddlecom/straddle');
    assert.equal(directReport.canApplyUpgrade, true);
  });

  it('refuses symlinked cache files and recovers cleanly from corrupt cache JSON', async () => {
    const repo = makeTemp('sym-repo');
    const cacheHome = makeTemp('sym-cache');
    const outside = makeTemp('outside');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'index.js': 'import "@straddlecom/straddle";\n',
    });

    const cacheDir = join(cacheHome, 'straddle-wizard');
    mkdirSync(cacheDir, { recursive: true });
    const targetFile = join(outside, 'secret.json');
    writeFileSync(targetFile, JSON.stringify({ schemaVersion: 1, updatedAt: '2026-10-01T00:00:00Z', registries: { typescript: { version: '9.9.9', fetchedAt: '2026-10-01T00:00:00Z' } }, releases: {} }));
    chmodSync(targetFile, 0o600);
    symlinkSync(targetFile, join(cacheDir, 'upgrade-cache.json'));

    const env = { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '1' };
    const symReport = await runUpgradeAudit({ repo, env, bundle: null });
    assert.notEqual(symReport.sdk.latestVersion, '9.9.9');
    assert.ok(symReport.warnings.some((w) => /symlink/i.test(w)));

    // Corrupt JSON cache falls back cleanly without crashing.
    const corruptCacheHome = makeTemp('corrupt-cache');
    const corruptDir = join(corruptCacheHome, 'straddle-wizard');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'upgrade-cache.json'), '{not-valid-json');
    const corruptReport = await runUpgradeAudit({
      repo,
      env: { ...process.env, XDG_CACHE_HOME: corruptCacheHome, STRADDLE_WIZARD_OFFLINE: '1' },
      bundle: null,
    });
    assert.equal(corruptReport.sources.registry.source, 'bundled-fallback');
    assert.ok(corruptReport.warnings.some((w) => /corrupt|invalid/i.test(w)));
    assert.equal(readFileSync(targetFile, 'utf8').includes('9.9.9'), true);
  });
});
