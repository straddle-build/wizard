import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import stripAnsi from 'strip-ansi';
import {
  UPGRADE_ADD_CAPABILITIES,
  UPGRADE_REPORT_FILE,
  buildUpgradePrompt,
  classifySdkStatus,
  extractConstraintSemver,
  filterReleasesBetween,
  formatUpgradeReportScrollback,
  formatUpgradeReportText,
  parseChangelogMarkdown,
  parseRegistryLatestVersion,
  parseSdkReleasesAtom,
  parseSemver,
  renderUpgradeReportMarkdown,
  runUpgradeAudit,
  upgradeCachePath,
  writeUpgradeReport,
} from '../src/upgrade.ts';
import type { RepoFacts } from '../src/discovery.ts';
import type { ScrollbackOptions } from '../src/tui-scrollback.ts';
import { SKILLS_SOURCE, tempDir, writeFiles } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';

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
    server.closeAllConnections();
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

    const symDirCacheHome = makeTemp('symdir-cache');
    symlinkSync(outside, join(symDirCacheHome, 'straddle-wizard'));
    const symDirReport = await runUpgradeAudit({
      repo,
      env: { ...process.env, XDG_CACHE_HOME: symDirCacheHome, STRADDLE_WIZARD_OFFLINE: '1' },
      bundle: null,
    });
    assert.ok(symDirReport.warnings.some((w) => /cache directory is a symlink/i.test(w)));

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

describe('all 5 SDK registries end-to-end & lockfile refinement', () => {
  it('audits npm, PyPI, RubyGems, NuGet, and Go proxy over loopback HTTP with env overrides', async () => {
    const atom = sampleAtom([
      { tag: 'v2.0.0', html: '<h3>Breaking changes</h3><ul><li>Changed error types</li></ul>' },
      { tag: 'v1.2.0', html: '<h3>Features</h3><ul><li>Added batch support</li></ul>' },
    ]);
    await withServer(
      (req, res) => {
        if (req.url === '/@straddlecom/straddle/latest') return res.writeHead(200).end(JSON.stringify({ version: '1.2.0' }));
        if (req.url === '/pypi/straddle/json') return res.writeHead(200).end(JSON.stringify({ info: { version: '1.2.1' } }));
        if (req.url === '/api/v1/gems/straddle.json') return res.writeHead(200).end(JSON.stringify({ version: '1.2.2' }));
        if (req.url === '/v3-flatcontainer/straddle/index.json') return res.writeHead(200).end(JSON.stringify({ versions: ['1.0.4', '1.2.3-rc.1', '1.2.3'] }));
        if (req.url === '/github.com/straddle-build/straddle-go/@latest') return res.writeHead(200).end(JSON.stringify({ Version: 'v1.2.4' }));
        if (req.url === '/releases.atom') return res.writeHead(200).end(atom);
        if (req.url === '/changelog.md') return res.writeHead(200).end(SAMPLE_CHANGELOG_MD);
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const cases: Array<{ name: string; files: Record<string, string>; expectedId: string; expectedInstalled: string; expectedLatest: string; expectedPrecision: string }> = [
          {
            name: 'npm-lockfile',
            files: {
              'package.json': JSON.stringify({ name: 'a', dependencies: { '@straddlecom/straddle': '^1.0.0' } }),
              'package-lock.json': JSON.stringify({ packages: { 'node_modules/@straddlecom/straddle': { version: '1.0.3' } } }),
              'index.js': 'import "@straddlecom/straddle";\n',
            },
            expectedId: 'typescript',
            expectedInstalled: '1.0.3',
            expectedLatest: '1.2.0',
            expectedPrecision: 'exact',
          },
          {
            name: 'python-uvlock',
            files: {
              'pyproject.toml': '[project]\nname = "a"\ndependencies = ["straddle>=1.0.0"]\n',
              'uv.lock': '[[package]]\nname = "app"\nversion = "0.0.1"\ndependencies = [{ name = "straddle" }]\n\n[[package]]\nname = "httpx"\nversion = "0.28.1"\n\n[[package]]\nname = "straddle"\nversion = "1.0.5"\n',
              'app.py': 'import straddle\n',
            },
            expectedId: 'python',
            expectedInstalled: '1.0.5',
            expectedLatest: '1.2.1',
            expectedPrecision: 'exact',
          },
          {
            name: 'ruby-gemfilelock',
            files: {
              'Gemfile': 'source "https://rubygems.org"\ngem "straddle", "~> 1.0"\n',
              'Gemfile.lock': 'GEM\n  specs:\n    straddle (1.0.4)\n',
              'app.rb': 'require "straddle"\n',
            },
            expectedId: 'ruby',
            expectedInstalled: '1.0.4',
            expectedLatest: '1.2.2',
            expectedPrecision: 'exact',
          },
          {
            name: 'dotnet-csproj',
            files: {
              'App.csproj': '<Project><ItemGroup><PackageReference Include="Straddle" Version="1.0.4" /></ItemGroup></Project>',
              'Program.cs': 'using Straddle;\n',
            },
            expectedId: 'dotnet',
            expectedInstalled: '1.0.4',
            expectedLatest: '1.2.3',
            expectedPrecision: 'exact',
          },
          {
            name: 'go-mod',
            files: {
              'go.mod': 'module example.com/app\n\ngo 1.23\n\nrequire github.com/straddle-build/straddle-go v1.0.4\n',
              'main.go': 'package main\nimport "github.com/straddle-build/straddle-go"\n',
            },
            expectedId: 'go',
            expectedInstalled: '1.0.4',
            expectedLatest: '1.2.4',
            expectedPrecision: 'exact',
          },
        ];

        for (const c of cases) {
          const repo = makeTemp(c.name);
          const cacheHome = makeTemp(`${c.name}-cache`);
          writeFiles(repo, c.files);
          const report = await runUpgradeAudit({
            repo,
            bundle: null,
            env: {
              ...process.env,
              XDG_CACHE_HOME: cacheHome,
              STRADDLE_WIZARD_OFFLINE: '',
              STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: baseUrl,
              STRADDLE_WIZARD_UPGRADE_RELEASES_URL: `${baseUrl}/releases.atom`,
              STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: `${baseUrl}/changelog.md`,
            },
          });
          assert.equal(report.sdk.id, c.expectedId, c.name);
          assert.equal(report.sdk.installedVersion, c.expectedInstalled, c.name);
          assert.equal(report.sdk.installedPrecision, c.expectedPrecision, c.name);
          assert.equal(report.sdk.latestVersion, c.expectedLatest, c.name);
          assert.equal(report.sdk.status, 'minor-available', c.name);
          assert.equal(report.sources.registry.source, 'live', c.name);
        }

        const direct = makeTemp('first-sdk-install');
        writeFiles(direct, { 'package.json': '{"devDependencies":{"typescript":"5.6.0"}}', 'api.ts': 'fetch("https://sandbox.straddle.com/v1/charges")' });
        const adoption = await runUpgradeAudit({
          repo: direct, env: { XDG_CACHE_HOME: makeTemp('first-sdk-cache') }, bundle: null,
          registryUrl: baseUrl, releasesUrl: `${baseUrl}/releases.atom`, changelogUrl: `${baseUrl}/changelog.md`,
        });
        assert.equal(adoption.sdk.status, 'no-sdk');
        assert.equal(adoption.sdk.latestVersion, '1.2.0');
        assert.deepEqual(adoption.sdk.releasesBetween.map((note) => note.version), ['1.2.0']);
      },
    );
  });

  it('refuses symlinked node_modules metadata and honors --exclude on lockfiles', async () => {
    const repo = makeTemp('nm-symlink');
    const outside = makeTemp('nm-outside');
    const cacheHome = makeTemp('nm-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '^1.0.2' } }),
      'package-lock.json': JSON.stringify({ packages: { 'node_modules/@straddlecom/straddle': { version: '1.0.3' } } }),
      'index.js': 'import "@straddlecom/straddle";\n',
    });
    const outsidePkg = join(outside, 'package.json');
    writeFileSync(outsidePkg, JSON.stringify({ version: '9.9.9' }));
    mkdirSync(join(repo, 'node_modules', '@straddlecom', 'straddle'), { recursive: true });
    symlinkSync(outsidePkg, join(repo, 'node_modules', '@straddlecom', 'straddle', 'package.json'));

    const report = await runUpgradeAudit({
      repo,
      exclude: ['package-lock.json'],
      bundle: null,
      env: { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '1' },
    });
    assert.equal(report.sdk.installedVersion, '1.0.2');
    assert.equal(report.sdk.installedPrecision, 'declared');
    assert.equal(report.sdk.installedSource, 'package.json');
  });
});

describe('gap classification: required changes vs product-relevant optional features', () => {
  it('only recommends replacing status loops, even alongside a Polling Endpoint', async () => {
    const repo = makeTemp('polling-endpoint');
    const env = { XDG_CACHE_HOME: makeTemp('polling-cache') };
    writeFiles(repo, {
      'src/consumer.ts': `
        const url = process.env.STRADDLE_POLLING_URL + '/consumer/my-app';
        const headers = { Authorization: 'Bearer ' + process.env.STRADDLE_POLLING_TOKEN };
        setInterval(async () => {
          const { data } = await (await fetch(url, { headers })).json();
          for (const event of data) {
            if (event.eventType === 'charge.event.v1') await store(event.payload);
          }
          if (data.length) await fetch(url + '/commit', {
            method: 'POST', headers, body: JSON.stringify({ offset: data.at(-1).offset }),
          });
        }, 5000);
      `,
    });
    const endpoint = await runUpgradeAudit({ repo, env, offline: true, bundle: null });
    assert.deepEqual(endpoint.detectedNotifications, ['polling_endpoint']);
    assert.equal(endpoint.requiredChanges.some(g => g.id === 'deprecation-polling'), false);
    assert.equal(endpoint.optionalFeatures.some(f => f.addCapability === 'webhooks'), false);

    writeFiles(repo, {
      'src/charges.ts': 'const client = new Straddle(); setInterval(() => client.charges.get(id), 5000);',
    });
    const mixed = await runUpgradeAudit({ repo, env, offline: true, bundle: null });
    assert.deepEqual(mixed.detectedNotifications, ['polling_endpoint', 'status_polling']);
    assert.equal(mixed.requiredChanges.find(g => g.id === 'deprecation-polling')?.severity, 'required');
    assert.match(mixed.optionalFeatures.find(f => f.addCapability === 'webhooks')!.relevance, /replace detected status polling/i);
  });

  it('respects an existing FIFO endpoint without flagging it as deprecated or recommending ordinary webhooks', async () => {
    const repo = makeTemp('fifo-endpoint');
    const env = { XDG_CACHE_HOME: makeTemp('fifo-cache') };
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'fifo-app', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/charges.ts': "import Straddle from '@straddlecom/straddle';\nexport const create = (s: Straddle) => s.charges.create({ amount: 100 } as never);\n",
      'src/fifo.ts': `
        app.post('/webhooks/straddle/fifo', async (req, res) => {
          const secret = process.env.STRADDLE_FIFO_WEBHOOK_SECRET;
          res.status(200).end();
        });
      `,
    });
    const report = await runUpgradeAudit({ repo, env, offline: true, bundle: null });
    assert.ok(report.detectedCapabilities.includes('charges'));
    assert.deepEqual(report.detectedNotifications, ['fifo_endpoint']);
    assert.equal(report.requiredChanges.some(g => g.id === 'deprecation-polling'), false);
    assert.equal(report.optionalFeatures.some(f => f.addCapability === 'webhooks'), false);
  });

  it('separates required changes from optional capabilities for a Charges + status polling repo', async () => {
    const repo = makeTemp('charges-polling');
    const cacheHome = makeTemp('cp-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '1.0.4' }, devDependencies: { typescript: '5.6.0' } }),
      'tsconfig.json': '{}',
      'src/billing.ts': `
        import Straddle from '@straddlecom/straddle';
        export async function pollCharge(client: Straddle, id: string) {
          setInterval(() => client.charges.get(id), 5000);
          return client.charges.create({ amount: 1000 } as never);
        }
      `,
    });

    const manyBreaking = Array.from({ length: 120 }, (_, i) => `<li><strong>charges:</strong> changed response field #${i + 1}</li>`).join('');
    const atom = sampleAtom([
      {
        tag: 'v1.1.0',
        html: `<h3>⚠ BREAKING CHANGES</h3><ul><li><strong>errors:</strong> renamed error detail type</li>${manyBreaking}</ul><h3>Features</h3><ul><li>Added balance_check helper</li></ul>`,
      },
    ]);

    await withServer(
      (req, res) => {
        if (req.url === '/@straddlecom/straddle/latest') return res.writeHead(200).end(JSON.stringify({ version: '1.1.0' }));
        if (req.url === '/releases.atom') return res.writeHead(200).end(atom);
        if (req.url === '/changelog.md') return res.writeHead(200).end(SAMPLE_CHANGELOG_MD);
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const report = await runUpgradeAudit({
          repo,
          bundlePath: SKILLS_SOURCE,
          env: { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '' },
          registryUrl: baseUrl,
          releasesUrl: `${baseUrl}/releases.atom`,
          changelogUrl: `${baseUrl}/changelog.md`,
        });

        assert.deepEqual(report.detectedCapabilities, ['charges']);
        assert.deepEqual(report.detectedNotifications, ['status_polling']);

        const breakingGap = report.requiredChanges.find((g) => g.id === 'sdk-breaking-1.1.0');
        assert.ok(breakingGap);
        assert.equal(breakingGap.kind, 'breaking-change');
        assert.equal(breakingGap.severity, 'required');
        assert.equal(breakingGap.affectedCount, 121);
        assert.equal(breakingGap.examples?.length, 5);
        assert.ok(breakingGap.affectedResources?.includes('charges'));
        assert.ok(breakingGap.affectedResources?.includes('errors'));

        const pollingGap = report.requiredChanges.find((g) => g.id === 'deprecation-polling');
        assert.ok(pollingGap);
        assert.equal(pollingGap.kind, 'deprecation');
        assert.equal(pollingGap.severity, 'required');
        assert.match(pollingGap.summary, /charge, payout, or paykey endpoints/);
        assert.match(pollingGap.summary, /Polling Endpoint/);
        assert.match(pollingGap.action, /`straddle-wizard add webhooks`/);
        assert.match(pollingGap.action, /Polling Endpoint/);
        assert.ok(pollingGap.action.replace('straddle-wizard add', 'npx @straddlecom/wizard@latest add').length <= 220, pollingGap.action);

        const addSlugs = report.optionalFeatures
          .map((f) => f.addCapability)
          .filter((s): s is NonNullable<typeof s> => s !== null);
        assert.ok(addSlugs.includes('webhooks'));
        assert.ok(addSlugs.includes('returns'));
        assert.ok(addSlugs.includes('payouts'));
        assert.ok(!addSlugs.includes('charges'));
        for (const slug of addSlugs) {
          assert.ok((UPGRADE_ADD_CAPABILITIES as readonly string[]).includes(slug));
          const feat = report.optionalFeatures.find((f) => f.addCapability === slug);
          assert.equal(feat?.command, `straddle-wizard add ${slug}`);
        }
        assert.ok(report.optionalFeatures.some((f) => /balance_check/i.test(`${f.title} ${f.summary}`)));
      },
    );
  });

  it('keeps upgrade commands runnable across JSON, plain text, and Markdown reports', async () => {
    const repo = makeTemp('upgrade-commands');
    const cache = makeTemp('offline-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/billing.ts': 'import Straddle from "@straddlecom/straddle"; setInterval(() => client.charges.get(id), 5000);',
    });
    const longPrefix = `team-${'x'.repeat(110)} wizard`;
    for (const [command, prefix] of [
      ['straddle wizard', 'straddle wizard'],
      ['wizard; echo injected', 'straddle-wizard'],
      [longPrefix, longPrefix],
    ] as const) {
      const env = { XDG_CACHE_HOME: cache, STRADDLE_WIZARD_COMMAND: command };
      const report = await runUpgradeAudit({ repo, env, offline: true, bundle: null });
      const expected = `${prefix} add webhooks`;
      assert.equal(report.optionalFeatures.find(f => f.addCapability === 'webhooks')?.command, expected);
      assert.ok(report.requiredChanges.find(g => g.id === 'deprecation-polling')?.action.includes(`\`${expected}\``));
      const plain = formatUpgradeReportText(report);
      const markdown = renderUpgradeReportMarkdown(report);
      assert.ok(plain.includes(`[run: ${expected}]`), plain);
      assert.ok(markdown.includes(`| \`${expected}\` |`), markdown);
      assert.doesNotMatch(JSON.stringify(report) + plain + markdown, /injected/);
    }
  });

  it('omits already-adopted capabilities for a Charges + Payouts + Webhooks + Returns repo', async () => {
    const repo = makeTemp('already-adopted');
    const cacheHome = makeTemp('aa-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/pay.ts': `
        import Straddle from '@straddlecom/straddle';
        export async function pay(client: Straddle) {
          await client.charges.create({ config: { balance_check: 'enabled' }, authorization_proof: true } as never);
          await client.payouts.create({ amount: 500 } as never);
        }
        export const sigHeader = 'Straddle-Webhook-Signature';
      `,
    });

    const syntheticFacts: RepoFacts = {
      root: repo,
      language: { value: 'TypeScript', evidence: ['package.json'] },
      framework: { value: 'unknown', evidence: [] },
      straddleSdk: { package: '@straddlecom/straddle', version: '1.0.4', manifest: 'package.json' },
      straddleUsage: {
        capabilities: ['charges', 'payouts', 'returns'] as unknown as NonNullable<RepoFacts['straddleUsage']>['capabilities'],
        notifications: ['webhook'],
        directApi: false,
        files: ['src/pay.ts'],
      },
      providers: [],
      providerDetails: [],
      bankLink: null,
      workspaceApps: [],
      files: 2,
      excluded: [],
      truncated: false,
      errors: [],
    };

    const report = await runUpgradeAudit({
      repo,
      facts: syntheticFacts,
      bundle: null,
      env: { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '1' },
    });

    assert.deepEqual(report.detectedCapabilities, ['charges', 'payouts', 'webhooks', 'returns']);
    assert.equal(report.requiredChanges.some((g) => g.id === 'deprecation-polling'), false);
    const addSlugs = report.optionalFeatures.map((f) => f.addCapability).filter(Boolean);
    assert.ok(!addSlugs.includes('charges'));
    assert.ok(!addSlugs.includes('payouts'));
    assert.ok(!addSlugs.includes('webhooks'));
    assert.ok(!addSlugs.includes('returns'));
    assert.equal(report.optionalFeatures.some((f) => f.id === 'feature-charges-balance-check'), false);
    assert.equal(report.optionalFeatures.some((f) => f.id === 'feature-charges-auth-proof'), false);
  });

  it('flags Bridge onSuccess review requirement, deprecated React embed wrapper, and legacy Go module path', async () => {
    const bridgeRepo = makeTemp('bridge-unhandled');
    const cacheHome = makeTemp('br-cache');
    writeFiles(bridgeRepo, {
      'package.json': JSON.stringify({
        name: 'embed-app',
        dependencies: { '@straddlecom/straddle': '1.0.4', '@straddlecom/embed-react': '0.9.0' },
      }),
      'src/bridge.ts': `
        import Straddle from '@straddlecom/straddle';
        export async function init(client: Straddle) {
          return client.bridge.initialize({ customer_id: 'c_1' } as never);
        }
      `,
    });

    const env = { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '1' };
    const report = await runUpgradeAudit({ repo: bridgeRepo, bundlePath: SKILLS_SOURCE, env });
    assert.ok(report.requiredChanges.some((g) => g.id === 'bridge-onsuccess-review' && g.kind === 'breaking-change'));
    const reactGap = report.requiredChanges.find((g) => g.id === 'deprecation-react-embed-wrapper');
    assert.ok(reactGap);
    assert.equal(reactGap.kind, 'deprecation');
    assert.equal(reactGap.source, 'bundle');

    const handledRepo = makeTemp('bridge-handled');
    writeFiles(handledRepo, {
      'package.json': JSON.stringify({ name: 'bridge-ok', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/bridge.ts': `
        import Straddle from '@straddlecom/straddle';
        export function onSuccess(paykey: { status: string }, client: Straddle) {
          if (paykey.status === 'review') return client.paykeys.review.get('pk_1');
          return client.bridge.initialize({ customer_id: 'c_1' } as never);
        }
      `,
    });
    const handledReport = await runUpgradeAudit({ repo: handledRepo, bundle: null, env });
    assert.equal(handledReport.requiredChanges.some((g) => g.id === 'bridge-onsuccess-review'), false);

    const goRepo = makeTemp('go-legacy-gap');
    writeFiles(goRepo, {
      'go.mod': 'module example.com/app\n\ngo 1.23\n\nrequire github.com/straddleio/straddle-go v1.0.4\n',
      'main.go': 'package main\nimport straddle "github.com/straddleio/straddle-go"\nfunc f(){ _ = straddle.NewClient() }\n',
    });
    const goReport = await runUpgradeAudit({ repo: goRepo, bundle: null, env });
    assert.ok(goReport.requiredChanges.some((g) => g.id === 'legacy-go-module' && g.severity === 'required'));
    const prompt = buildUpgradePrompt(goReport, true);
    assert.match(prompt, /github\.com\/straddleio\/straddle-go/);
    assert.match(prompt, /github\.com\/straddle-build\/straddle-go/);
  });
});

describe('upgrade recommendations from local evidence', () => {
  const env = { XDG_CACHE_HOME: makeTemp('sdk-evidence-cache') };

  it('recognizes SDK review decisions, charge proof uploads and account capability requests', async () => {
    for (const [file, review, proof, capabilities] of [
      ['app.ts', 'client.paykeys.review.setVerificationDecision(id, decision)', 'client.charges.uploadAuthorizationProof(id, data)', 'client.capabilityRequests.create(data)'],
      ['app.py', 'client.paykeys.review.set_verification_decision(id, decision)', 'client.charges.upload_authorization_proof(id, data)', 'client.capability_requests.create(data)'],
      ['app.py', 'if paykey["status"] == "review": decide(paykey)', 'client.charges.upload_authorization_proof(id, data)', 'post("/v1/accounts/123/capability_requests")'],
    ] as const) {
      const repo = makeTemp('sdk-methods');
      const python = file.endsWith('.py');
      writeFiles(repo, {
        [python ? 'requirements.txt' : 'package.json']: python ? 'straddle==1.0.4\n' : '{"dependencies":{"@straddlecom/straddle":"1.0.4"}}',
        [file]: [python ? 'import straddle' : "import Straddle from '@straddlecom/straddle';",
          'client.bridge.initialize()', 'client.embed.accounts.list()', 'client.charges.create()', review, proof, capabilities].join('\n'),
      });
      const report = await runUpgradeAudit({ repo, env, offline: true, bundle: null });
      for (const cap of ['bridge', 'charges', 'embed'] as const) assert.ok(report.detectedCapabilities.includes(cap));
      assert.ok(!report.requiredChanges.some((gap) => gap.id === 'bridge-onsuccess-review'), review);
      assert.ok(!report.optionalFeatures.some((gap) => gap.id === 'feature-charges-auth-proof'), proof);
      assert.ok(!report.optionalFeatures.some((gap) => gap.id === 'feature-embed-capabilities'), capabilities);
    }
  });

  it('finds the retired index in regular, included instruction files only', async () => {
    const link = 'Use https://docs.straddle.com/.well-known/skills for integration instructions.\n';
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
      const repo = makeTemp('repo-instructions');
      writeFiles(repo, { 'package.json': '{"dependencies":{"@straddlecom/straddle":"1.0.4"}}', [name]: link });
      const flagsIndex = async (exclude: string[]) => (await runUpgradeAudit({ repo, exclude, env, offline: true, bundle: null }))
        .requiredChanges.some((gap) => gap.id === 'deprecation-well-known-skills');
      assert.equal(await flagsIndex([]), true, name);
      assert.equal(await flagsIndex([name]), false, `excluded ${name}`);
      const outside = makeTemp('outside-instructions');
      writeFiles(outside, { [name]: link });
      rmSync(join(repo, name));
      symlinkSync(join(outside, name), join(repo, name));
      assert.equal(await flagsIndex([]), false, `linked ${name}`);
    }
  });
});

describe('formatters, atomic report writer, prompt builder, and security boundaries', () => {
  it('formats plain text, Markdown, and guided upgrade prompts cleanly', async () => {
    const repo = makeTemp('format-repo');
    const cacheHome = makeTemp('format-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/charges.ts': 'import Straddle from "@straddlecom/straddle"; export const f = (c: Straddle) => c.charges.create({} as never);\n',
    });

    const report = await runUpgradeAudit({
      repo,
      bundlePath: SKILLS_SOURCE,
      env: { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '1' },
    });

    const plain = formatUpgradeReportText(report);
    assert.match(plain, /Straddle Upgrade Audit/);
    assert.match(plain, /Required changes/);
    assert.match(plain, /Optional newly shipped/);
    assert.match(plain, /Data sources:/);
    assert.match(plain, /bundle/);
    assert.doesNotMatch(plain, /\x1b\[/);

    const md = renderUpgradeReportMarkdown(report);
    assert.match(md, /^# Straddle Upgrade Audit Report/m);
    assert.match(md, /## SDK Status/);
    assert.match(md, /## Required Changes/);
    assert.match(md, /## Optional Newly Shipped/);
    assert.match(md, /## Data Sources & Warnings/);

    const writeResult = writeUpgradeReport(repo, report);
    assert.equal(writeResult.ok, true);
    if (writeResult.ok) {
      assert.equal(writeResult.path, join(repo, UPGRADE_REPORT_FILE));
      assert.equal(readFileSync(writeResult.path, 'utf8'), md);
    }

    const promptWithReview = buildUpgradePrompt(report, true);
    assert.match(promptWithReview, /STRADDLE_HANDOFF/);
    assert.match(promptWithReview, /straddle-payment-review/);
    assert.match(promptWithReview, /straddle-integration-plan\.md/);
    assert.match(promptWithReview, /straddle-add-plan\.md/);
    assert.match(promptWithReview, /straddle-upgrade-report\.md/);
    assert.match(promptWithReview, /Never make unapproved live API or Sandbox writes/i);

    const promptWithoutReview = buildUpgradePrompt(report, false);
    assert.match(promptWithoutReview, /STRADDLE_HANDOFF/);
    assert.doesNotMatch(promptWithoutReview, /straddle-payment-review/);
  });

  it('prints a styled report in a capable terminal, and the plain report anywhere else', tuiTestOptions(10_000), async () => {
    const repo = makeTemp('scrollback-repo');
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'src/billing.ts': 'import Straddle from "@straddlecom/straddle"; setInterval(() => client.charges.get(id), 5000);',
    });
    const report = await runUpgradeAudit({ repo, env: { XDG_CACHE_HOME: makeTemp('scrollback-cache') }, offline: true, bundle: null });
    assert.ok(report.requiredChanges.length && report.optionalFeatures.length && report.warnings.length);
    const terminal = { output: { isTTY: true, columns: 140, rows: 40 }, env: { TERM: 'xterm-256color' } };

    const styled = await formatUpgradeReportScrollback(report, terminal);
    assert.match(styled, /\x1b\[[0-9;]*38;5;/);
    assert.doesNotMatch(styled, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
    const text = stripAnsi(styled);
    assert.doesNotMatch(text, /[┌│└]|\n$/);
    assert.match(text, /DEPRECATED +\S/);
    assert.match(text, /Registry +bundled-fallback/);
    const flat = text.replace(/\s+/g, ' ');
    const shown = (value: string) => assert.ok(flat.includes(value.replaceAll('`', '').replace(/\s+/g, ' ')), `${value}\n${text}`);
    for (const change of report.requiredChanges) for (const value of [change.title, change.summary, change.action]) shown(value);
    for (const feature of report.optionalFeatures) for (const value of [feature.title, feature.summary, feature.relevance]) shown(value);
    shown('Run straddle-wizard add webhooks');
    for (const warning of report.warnings) shown(warning);

    const plain = formatUpgradeReportText(report);
    const elsewhere: ScrollbackOptions[] = [
      { plain: true }, { nodeMajor: 22 }, { hasTui: false }, { output: { isTTY: false } }, { output: { isTTY: true, columns: 39, rows: 40 } },
      { env: { ...terminal.env, CI: '1' } }, { env: { TERM: 'dumb' } },
    ];
    for (const options of elsewhere) assert.equal(await formatUpgradeReportScrollback(report, { ...terminal, ...options }), plain, JSON.stringify(options));
  });

  it('rejects symlinked or excluded report targets and sanitizes hostile ANSI & secrets', async () => {
    const repo = makeTemp('sec-repo');
    const outside = makeTemp('sec-outside');
    const cacheHome = makeTemp('sec-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({
        name: 'app',
        dependencies: { '@straddlecom/straddle': 'https://user:supersecret123456@example.com/sdk.tgz' },
      }),
      'src/charges.ts': 'import "@straddlecom/straddle"; export const x = (c: any) => c.charges.create();\n',
    });

    const fakeKey = ['sk', 'live', '1234567890abcdef1234567890'].join('_');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig1234567890abcd'].join('.');
    const hostileAtom = sampleAtom([
      {
        tag: 'v2.0.0',
        html: `<h3>⚠ BREAKING CHANGES</h3><ul><li>\x1b]0;PWNED\x07\x1b[31mcharges: bearer ${fakeKey} broken\x1b[0m</li></ul>`,
      },
    ]);
    const hostileChangelog = `
**October 20, 2026**

&#x20;**\x1b[31mCharges Update\x1b[0m**

Updated charges with \x1b]52;c;evil\x07Authorization: Bearer ${fakeJwt}
`;

    await withServer(
      (req, res) => {
        if (req.url === '/@straddlecom/straddle/latest') return res.writeHead(200).end(JSON.stringify({ version: '2.0.0' }));
        if (req.url === '/releases.atom') return res.writeHead(200).end(hostileAtom);
        if (req.url === '/changelog.md') return res.writeHead(200).end(hostileChangelog);
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const report = await runUpgradeAudit({
          repo,
          bundle: null,
          env: { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '' },
          registryUrl: baseUrl,
          releasesUrl: `${baseUrl}/releases.atom`,
          changelogUrl: `${baseUrl}/changelog.md`,
        });

        assert.equal(report.sdk.status, 'unknown-installed');
        assert.equal(report.sdk.installedVersion, null);
        assert.equal(report.sdk.declaredVersion, null);

        const plain = formatUpgradeReportText(report);
        const md = renderUpgradeReportMarkdown(report);
        const prompt = buildUpgradePrompt(report, true);
        const styled = await formatUpgradeReportScrollback(report, { output: { isTTY: true, columns: 100, rows: 40 }, env: {} });
        for (const out of [plain, md, prompt, styled.replace(/\x1b\[[0-9;]*m/g, '')]) {
          assert.doesNotMatch(out, /\x1b/);
          assert.doesNotMatch(out, /\x07/);
          assert.doesNotMatch(out, /supersecret123456/);
          assert.equal(out.includes(fakeKey), false);
          assert.equal(out.includes(fakeJwt), false);
        }

        const excludedWrite = writeUpgradeReport(repo, report, [UPGRADE_REPORT_FILE]);
        assert.equal(excludedWrite.ok, false);
        assert.equal(existsSync(join(repo, UPGRADE_REPORT_FILE)), false);

        const outsideReport = join(outside, 'precious.md');
        writeFileSync(outsideReport, 'KEEP-ME\n');
        symlinkSync(outsideReport, join(repo, UPGRADE_REPORT_FILE));
        const symlinkWrite = writeUpgradeReport(repo, report);
        assert.equal(symlinkWrite.ok, false);
        assert.equal(readFileSync(outsideReport, 'utf8'), 'KEEP-ME\n');

        const dirRepo = makeTemp('dir-report');
        mkdirSync(join(dirRepo, UPGRADE_REPORT_FILE));
        const dirWrite = writeUpgradeReport(dirRepo, report);
        assert.equal(dirWrite.ok, false);
      },
    );
  });

  it('handles HTTP 429, 500, oversized responses, timeouts, corrupt JSON, and refused connections gracefully', async () => {
    const repo = makeTemp('fault-repo');
    const cacheHome = makeTemp('fault-cache');
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@straddlecom/straddle': '1.0.4' } }),
      'index.js': 'import "@straddlecom/straddle";\n',
    });

    await withServer(
      (req, res) => {
        if (req.url === '/@straddlecom/straddle/latest') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'rate limited' }));
          return;
        }
        if (req.url === '/releases.atom') {
          res.writeHead(500).end('internal server error');
          return;
        }
        if (req.url === '/changelog.md') {
          setTimeout(() => {
            if (!res.writableEnded) res.writeHead(200).end(SAMPLE_CHANGELOG_MD);
          }, 500);
          return;
        }
        if (req.url === '/huge') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"version":"1.0.5","pad":"' + 'x'.repeat(600 * 1024) + '"}');
          return;
        }
        if (req.url === '/corrupt') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{corrupt');
          return;
        }
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        const env = { ...process.env, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '' };

        const faultReport = await runUpgradeAudit({
          repo,
          bundle: null,
          env,
          timeoutMs: 80,
          registryUrl: baseUrl,
          releasesUrl: `${baseUrl}/releases.atom`,
          changelogUrl: `${baseUrl}/changelog.md`,
        });
        assert.equal(faultReport.sources.registry.source, 'bundled-fallback');
        assert.equal(faultReport.sources.releases.source, 'bundled-fallback');
        assert.equal(faultReport.sources.changelog.source, 'bundled-fallback');
        assert.ok(faultReport.warnings.some((w) => /429/.test(w)));
        assert.ok(faultReport.warnings.some((w) => /500/.test(w)));
        assert.equal(faultReport.warnings.length, 3);

        const hugeReport = await runUpgradeAudit({
          repo,
          bundle: null,
          env,
          registryUrl: `${baseUrl}/huge`,
          releasesUrl: `${baseUrl}/corrupt`,
          changelogUrl: `${baseUrl}/corrupt`,
        });
        assert.equal(hugeReport.sources.registry.source, 'bundled-fallback');
        assert.ok(hugeReport.warnings.some((w) => /byte limit/i.test(w)));

        const refusedReport = await runUpgradeAudit({
          repo,
          bundle: null,
          env,
          timeoutMs: 500,
          registryUrl: 'http://127.0.0.1:1/latest',
          releasesUrl: 'http://127.0.0.1:1/releases.atom',
          changelogUrl: 'http://127.0.0.1:1/changelog.md',
        });
        assert.equal(refusedReport.sources.registry.source, 'bundled-fallback');
        assert.equal(refusedReport.warnings.length, 3);
      },
    );
  });
});
