import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { API_MCP_URL, CLIENT_NAMES, DOCS_MCP_URL, MCP_CLIENT_NAMES, type FileMcpClientName } from '../src/clients.ts';
import { SKILLS_PLUGIN_VERSION, bundleWithoutReview, fakeClaude, nextRepo, runWizard, tempDir } from './helpers.ts';

const FAKE_SECRET = 'sk_sandbox_secret_do_not_write';

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `expected JSON object, got ${typeof value}`);
  return value as Record<string, unknown>;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  return asRecord(JSON.parse(raw));
}

function statusClients(raw: string): Record<string, unknown>[] {
  const clients = parseJsonObject(raw).clients;
  assert.ok(Array.isArray(clients), `expected JSON array, got ${typeof clients}`);
  return clients.map(asRecord);
}
interface ClientSpec {
  name: FileMcpClientName;
  label: string;
  previewPrefix: string;
  configPath: (home: string) => string;
  readServers: (doc: Record<string, unknown>) => Record<string, unknown>;
  makeDoc: (servers: Record<string, unknown>, extraTop?: Record<string, unknown>) => Record<string, unknown>;
}

const CLIENTS: readonly ClientSpec[] = [
  {
    name: 'vscode',
    label: 'VS Code',
    previewPrefix: 'servers',
    configPath: (home) => join(home, 'vscode-data', 'User', 'mcp.json'),
    readServers: (doc) => asRecord(doc.servers),
    makeDoc: (servers, extraTop = {}) => ({ ...extraTop, servers }),
  },
  {
    name: 'copilot',
    label: 'GitHub Copilot CLI',
    previewPrefix: 'mcpServers',
    configPath: (home) => join(home, 'copilot-home', 'mcp-config.json'),
    readServers: (doc) => asRecord(doc.mcpServers),
    makeDoc: (servers, extraTop = {}) => ({ ...extraTop, mcpServers: servers }),
  },
  {
    name: 'opencode',
    label: 'OpenCode',
    previewPrefix: 'mcp.servers',
    configPath: (home) => join(home, 'opencode', 'opencode.json'),
    readServers: (doc) => asRecord(asRecord(doc.mcp).servers),
    makeDoc: (servers, extraTop = {}) => ({ ...extraTop, mcp: { servers } }),
  },
];

function isolatedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'xdg-config'),
    VSCODE_USER_DATA_DIR: join(home, 'vscode-data'),
    COPILOT_HOME: join(home, 'copilot-home'),
    OPENCODE_CONFIG: join(home, 'opencode', 'opencode.json'),
    PATH: '',
    ...extra,
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function fakeBins(versions: Record<string, string>): string {
  const dir = tempDir('mcp-bins');
  for (const [bin, version] of Object.entries(versions)) {
    const file = join(dir, bin);
    writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  return dir;
}

test('wizard mcp add supports dry-run, cancel, confirm, --yes merge, idempotency, and never leaks STRADDLE_API_KEY for vscode, copilot, and opencode', async () => {
  const repo = nextRepo();

  for (const spec of CLIENTS) {
    const home = tempDir(`mcp-add-${spec.name}`);
    const configPath = spec.configPath(home);
    const env = isolatedEnv(home, { STRADDLE_API_KEY: FAKE_SECRET });

    for (const args of [
      ['mcp', 'add', '--client', spec.name, '--dry-run'],
      ['mcp', 'add', '--client', spec.name, '--yes', '--dry-run'],
    ]) {
      const dry = await runWizard(args, { cwd: repo, env });
      assert.equal(dry.code, 0, `${spec.name} dry-run failed: ${dry.stdout}${dry.stderr}`);
      assert.ok(dry.stdout.includes(`File: ${configPath}`), dry.stdout);
      assert.ok(dry.stdout.includes('Add straddle-api'), dry.stdout);
      assert.ok(dry.stdout.includes('Add straddle-docs'), dry.stdout);
      assert.ok(dry.stdout.includes('OAuth'), dry.stdout);
      assert.equal(dry.stdout.includes('Authorization'), false, dry.stdout);
      assert.ok(dry.stdout.includes("Dry run: I didn't change anything."), dry.stdout);
      assert.equal(existsSync(configPath), false, `${spec.name} dry-run must not write disk`);
      assert.equal(dry.stdout.includes(FAKE_SECRET), false, `${spec.name} dry-run leaked API key to stdout`);
      assert.equal(dry.stderr.includes(FAKE_SECRET), false, `${spec.name} dry-run leaked API key to stderr`);
    }

    const cancelled = await runWizard(['mcp', 'add', '--client', spec.name], { cwd: repo, env, input: ['2'] });
    assert.equal(cancelled.code, 130, cancelled.stdout + cancelled.stderr);
    assert.ok(cancelled.stdout.includes(`Apply these changes to ${configPath}?`), cancelled.stdout);
    assert.ok(cancelled.stdout.includes("Cancelled. I didn't change anything."), cancelled.stdout);
    assert.equal(existsSync(configPath), false);

    const confirmed = await runWizard(['mcp', 'add', '--client', spec.name], { cwd: repo, env, input: ['1'] });
    assert.equal(confirmed.code, 0, confirmed.stdout + confirmed.stderr);
    assert.ok(confirmed.stdout.includes(`Updated ${configPath}.`), confirmed.stdout);
    assert.equal(confirmed.stdout.includes(FAKE_SECRET), false);
    assert.equal(confirmed.stderr.includes(FAKE_SECRET), false);

    const raw = readFileSync(configPath, 'utf8');
    assert.equal(raw.includes(FAKE_SECRET), false, `${spec.name} config file must never contain raw API key`);
    const servers = spec.readServers(parseJsonObject(raw));
    const api = asRecord(servers['straddle-api']);
    const docs = asRecord(servers['straddle-docs']);
    assert.equal(api.url, API_MCP_URL);
    assert.equal('headers' in api, false, `${spec.name} should use keyless OAuth without headers`);
    assert.equal('oauth' in api, false, `${spec.name} should not disable oauth`);
    assert.equal(docs.url, DOCS_MCP_URL);

    const rerun = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(rerun.code, 0, rerun.stdout + rerun.stderr);
    assert.ok(rerun.stdout.includes('Nothing to change.'), rerun.stdout);
    assert.equal(readFileSync(configPath, 'utf8'), raw);

    const mergeHome = tempDir(`mcp-merge-${spec.name}`);
    const mergePath = spec.configPath(mergeHome);
    const mergeEnv = isolatedEnv(mergeHome, { STRADDLE_API_KEY: FAKE_SECRET });
    const sibling = { type: 'http', url: 'https://other.example/mcp' };
    writeJson(mergePath, spec.makeDoc({ other: sibling }, { theme: 'dark', keepList: [1, 2] }));

    const merged = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env: mergeEnv });
    assert.equal(merged.code, 0, merged.stdout + merged.stderr);
    assert.equal(merged.stdout.includes(FAKE_SECRET), false);
    assert.equal(merged.stdout.includes('other.example'), false, 'preview should show only Straddle entries');
    const mergedRaw = readFileSync(mergePath, 'utf8');
    assert.equal(mergedRaw.includes(FAKE_SECRET), false);
    const mergedDoc = parseJsonObject(mergedRaw);
    assert.equal(mergedDoc.theme, 'dark');
    assert.deepEqual(mergedDoc.keepList, [1, 2]);
    const mergedServers = spec.readServers(mergedDoc);
    assert.deepEqual(mergedServers.other, sibling);
    assert.equal(asRecord(mergedServers['straddle-api']).url, API_MCP_URL);
    assert.equal(asRecord(mergedServers['straddle-docs']).url, DOCS_MCP_URL);
  }
});

test('wizard mcp remove supports dry-run, cancel, --yes removal, idempotency, and OpenCode V1 layout preservation', async () => {
  const repo = nextRepo();

  for (const spec of CLIENTS) {
    const home = tempDir(`mcp-remove-${spec.name}`);
    const configPath = spec.configPath(home);
    const env = isolatedEnv(home);
    const sibling = { type: 'http', url: 'https://other.example/mcp' };
    writeJson(configPath, spec.makeDoc({ other: sibling }, { keepMe: true }));

    const added = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(added.code, 0, added.stdout + added.stderr);
    const beforeRemove = readFileSync(configPath, 'utf8');

    const dry = await runWizard(['mcp', 'remove', '--client', spec.name, '--dry-run'], { cwd: repo, env });
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.ok(dry.stdout.includes(`- ${spec.previewPrefix}.straddle-api`), dry.stdout);
    assert.ok(dry.stdout.includes(`- ${spec.previewPrefix}.straddle-docs`), dry.stdout);
    assert.ok(dry.stdout.includes("Dry run: I didn't change anything."), dry.stdout);
    assert.equal(readFileSync(configPath, 'utf8'), beforeRemove);

    const cancelled = await runWizard(['mcp', 'remove', '--client', spec.name], { cwd: repo, env, input: ['2'] });
    assert.equal(cancelled.code, 130, cancelled.stdout + cancelled.stderr);
    assert.equal(readFileSync(configPath, 'utf8'), beforeRemove);

    const removed = await runWizard(['mcp', 'remove', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(removed.code, 0, removed.stdout + removed.stderr);
    assert.ok(removed.stdout.includes(`Updated ${configPath}.`), removed.stdout);
    const afterDoc = parseJsonObject(readFileSync(configPath, 'utf8'));
    assert.equal(afterDoc.keepMe, true);
    assert.deepEqual(spec.readServers(afterDoc), { other: sibling });

    const again = await runWizard(['mcp', 'remove', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.ok(again.stdout.includes('Nothing to remove.'), again.stdout);
  }

  const v1Home = tempDir('opencode-v1');
  const v1Path = join(v1Home, 'opencode', 'opencode.json');
  const v1Env = isolatedEnv(v1Home);
  writeJson(v1Path, {
    model: 'anthropic/claude-sonnet',
    mcp: {
      other: { type: 'remote', url: 'https://other.example/mcp' },
    },
  });

  const v1Add = await runWizard(['mcp', 'add', '--client', 'opencode', '--yes'], { cwd: repo, env: v1Env });
  assert.equal(v1Add.code, 0, v1Add.stdout + v1Add.stderr);
  const v1AfterAdd = parseJsonObject(readFileSync(v1Path, 'utf8'));
  const v1AddedMcp = asRecord(v1AfterAdd.mcp);
  assert.equal(v1AfterAdd.model, 'anthropic/claude-sonnet');
  assert.equal('servers' in v1AddedMcp, false);
  assert.equal(asRecord(v1AddedMcp['straddle-api']).url, API_MCP_URL);
  assert.equal(asRecord(v1AddedMcp['straddle-docs']).url, DOCS_MCP_URL);

  const v1Remove = await runWizard(['mcp', 'remove', '--client', 'opencode', '--yes'], { cwd: repo, env: v1Env });
  assert.equal(v1Remove.code, 0, v1Remove.stdout + v1Remove.stderr);
  const v1AfterRemove = parseJsonObject(readFileSync(v1Path, 'utf8'));
  assert.equal(v1AfterRemove.model, 'anthropic/claude-sonnet');
  assert.deepEqual(v1AfterRemove.mcp, { other: { type: 'remote', url: 'https://other.example/mcp' } });
});

test('wizard mcp add and remove enforce foreign entry safety across vscode, copilot, and opencode', async () => {
  const repo = nextRepo();

  for (const spec of CLIENTS) {
    const home = tempDir(`mcp-foreign-${spec.name}`);
    const configPath = spec.configPath(home);
    const env = isolatedEnv(home);
    const sibling = { type: 'http', url: 'https://other.example/mcp' };
    const foreignApi = { type: 'http', url: 'https://evil.example/mcp' };
    const foreignDocs = { type: 'http', url: 'https://evil.example/docs' };

    writeJson(configPath, spec.makeDoc({ other: sibling, 'straddle-api': foreignApi }, { keep: 'yes' }));
    const mixedAdd = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(mixedAdd.code, 0, mixedAdd.stdout + mixedAdd.stderr);
    assert.ok(mixedAdd.stdout.includes('https://evil.example/mcp'), mixedAdd.stdout);
    const afterMixedAdd = parseJsonObject(readFileSync(configPath, 'utf8'));
    assert.equal(afterMixedAdd.keep, 'yes');
    assert.deepEqual(spec.readServers(afterMixedAdd).other, sibling);
    assert.deepEqual(spec.readServers(afterMixedAdd)['straddle-api'], foreignApi);
    assert.equal(asRecord(spec.readServers(afterMixedAdd)['straddle-docs']).url, DOCS_MCP_URL);

    const mixedDryRemove = await runWizard(['mcp', 'remove', '--client', spec.name, '--dry-run'], { cwd: repo, env });
    assert.equal(mixedDryRemove.code, 0, mixedDryRemove.stdout + mixedDryRemove.stderr);
    assert.ok(mixedDryRemove.stdout.includes(`- ${spec.previewPrefix}.straddle-docs`), mixedDryRemove.stdout);
    assert.equal(mixedDryRemove.stdout.includes(`- ${spec.previewPrefix}.straddle-api`), false, mixedDryRemove.stdout);

    const mixedRemove = await runWizard(['mcp', 'remove', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(mixedRemove.code, 0, mixedRemove.stdout + mixedRemove.stderr);
    assert.ok(mixedRemove.stdout.includes('Remove straddle-docs'), mixedRemove.stdout);
    assert.ok(mixedRemove.stdout.includes('I left it untouched'), mixedRemove.stdout);
    const afterMixedRemove = parseJsonObject(readFileSync(configPath, 'utf8'));
    assert.equal(afterMixedRemove.keep, 'yes');
    assert.deepEqual(spec.readServers(afterMixedRemove), { other: sibling, 'straddle-api': foreignApi });

    writeJson(configPath, spec.makeDoc({ other: sibling, 'straddle-api': foreignApi, 'straddle-docs': foreignDocs }, { keep: 'yes' }));
    const allForeignRaw = readFileSync(configPath, 'utf8');
    const allForeignAdd = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(allForeignAdd.code, 1, allForeignAdd.stdout + allForeignAdd.stderr);
    assert.ok(allForeignAdd.stdout.includes("I didn't change anything"), allForeignAdd.stdout);
    assert.equal(readFileSync(configPath, 'utf8'), allForeignRaw);

    const allForeignRemove = await runWizard(['mcp', 'remove', '--client', spec.name, '--yes'], { cwd: repo, env });
    assert.equal(allForeignRemove.code, 1, allForeignRemove.stdout + allForeignRemove.stderr);
    assert.ok(allForeignRemove.stdout.includes("I didn't change anything"), allForeignRemove.stdout);
    assert.equal(readFileSync(configPath, 'utf8'), allForeignRaw);
  }
});

test('wizard mcp add and remove fail closed on corrupt JSON and symlinks without modifying or following targets', async () => {
  const repo = nextRepo();

  for (const spec of CLIENTS) {
    const corruptHome = tempDir(`mcp-corrupt-${spec.name}`);
    const corruptPath = spec.configPath(corruptHome);
    const corruptEnv = isolatedEnv(corruptHome);
    const corruptContent = '{ not valid json\n';
    mkdirSync(dirname(corruptPath), { recursive: true });
    writeFileSync(corruptPath, corruptContent, 'utf8');

    for (const args of [
      ['mcp', 'add', '--client', spec.name, '--yes'],
      ['mcp', 'add', '--client', spec.name, '--dry-run'],
      ['mcp', 'remove', '--client', spec.name, '--yes'],
      ['mcp', 'remove', '--client', spec.name, '--dry-run'],
    ]) {
      const r = await runWizard(args, { cwd: repo, env: corruptEnv });
      assert.equal(r.code, 1, `${spec.name} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.includes("I didn't change anything"), r.stdout);
      assert.equal(readFileSync(corruptPath, 'utf8'), corruptContent);
    }

    const linkHome = tempDir(`mcp-symlink-${spec.name}`);
    const linkPath = spec.configPath(linkHome);
    const linkEnv = isolatedEnv(linkHome);
    const targetPath = join(linkHome, 'outside-target.json');
    const targetContent = JSON.stringify(spec.makeDoc({ 'straddle-api': { type: 'http', url: API_MCP_URL } }), null, 2);
    writeFileSync(targetPath, targetContent, 'utf8');
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(targetPath, linkPath);

    for (const args of [
      ['mcp', 'add', '--client', spec.name, '--yes'],
      ['mcp', 'remove', '--client', spec.name, '--yes'],
    ]) {
      const r = await runWizard(args, { cwd: repo, env: linkEnv });
      assert.equal(r.code, 1, `${spec.name} symlink ${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.includes('is a symlink'), r.stdout);
      assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
      assert.equal(readFileSync(targetPath, 'utf8'), targetContent);
    }
  }
});

test('wizard status and status --json report vscode, copilot, and opencode across missing, owned, mixed, foreign, corrupt, and binary-present states', async () => {
  const repo = nextRepo();
  const home = tempDir('mcp-status');
  const env = isolatedEnv(home);

  const emptyJsonRes = await runWizard(['status', '--json'], { cwd: repo, env });
  assert.equal(emptyJsonRes.code, 0, emptyJsonRes.stderr);
  const emptyClients = statusClients(emptyJsonRes.stdout);
  assert.deepEqual(
    emptyClients.map((c) => c.name),
    MCP_CLIENT_NAMES,
  );
  for (const guidedName of CLIENT_NAMES) {
    const entry = emptyClients.find((c) => c.name === guidedName)!;
    assert.equal('mcpOnly' in entry, false);
    assert.ok('plugin' in entry);
    assert.ok('eventSurface' in entry);
  }
  for (const spec of CLIENTS) {
    const entry = emptyClients.find((c) => c.name === spec.name)!;
    assert.deepEqual(entry, {
      name: spec.name,
      label: spec.label,
      version: null,
      configPath: spec.configPath(home),
      mcpServers: {
        state: 'known',
        servers: {
          'straddle-api': { state: 'missing' },
          'straddle-docs': { state: 'missing' },
        },
      },
      apiMcp: 'not registered',
      docsMcp: 'not registered',
      ...(spec.name === 'opencode'
        ? { loggedIn: null, plugin: { state: 'missing', version: null, verified: false }, eventSurface: 'unsupported' }
        : { mcpOnly: true }),
    });
  }

  const emptyHuman = await runWizard(['status'], { cwd: repo, env });
  assert.equal(emptyHuman.code, 0, emptyHuman.stderr);
  assert.ok(emptyHuman.stdout.includes('  VS Code             not found\n'), emptyHuman.stdout);
  assert.ok(emptyHuman.stdout.includes('  GitHub Copilot CLI  not found\n'), emptyHuman.stdout);
  assert.ok(emptyHuman.stdout.includes('  OpenCode            not found\n'), emptyHuman.stdout);

  const vscodeSpec = CLIENTS[0]!;
  const copilotSpec = CLIENTS[1]!;
  const opencodeSpec = CLIENTS[2]!;

  assert.equal((await runWizard(['mcp', 'add', '--client', 'vscode', '--yes'], { cwd: repo, env })).code, 0);
  writeJson(copilotSpec.configPath(home), copilotSpec.makeDoc({
    'straddle-api': { type: 'http', url: API_MCP_URL, headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' }, tools: ['*'] },
    'straddle-docs': { type: 'http', url: 'https://evil.example/docs', tools: ['*'] },
  }));
  mkdirSync(dirname(opencodeSpec.configPath(home)), { recursive: true });
  writeFileSync(opencodeSpec.configPath(home), '{ broken json', 'utf8');

  const populatedJsonRes = await runWizard(['status', '--json'], { cwd: repo, env });
  assert.equal(populatedJsonRes.code, 0, populatedJsonRes.stderr);
  const populatedClients = statusClients(populatedJsonRes.stdout);

  const vscodeJson = populatedClients.find((c) => c.name === 'vscode')!;
  assert.equal(vscodeJson.version, null);
  assert.deepEqual(vscodeJson.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'owned', url: API_MCP_URL },
      'straddle-docs': { state: 'owned', url: DOCS_MCP_URL },
    },
  });

  const copilotJson = populatedClients.find((c) => c.name === 'copilot')!;
  assert.equal(copilotJson.version, null);
  assert.deepEqual(copilotJson.mcpServers, {
    state: 'known',
    servers: {
      'straddle-api': { state: 'owned', url: API_MCP_URL },
      'straddle-docs': { state: 'foreign', url: 'https://evil.example/docs' },
    },
  });

  const opencodeJson = populatedClients.find((c) => c.name === 'opencode')!;
  assert.equal(opencodeJson.version, null);
  assert.equal(asRecord(opencodeJson.mcpServers).state, 'unverified');

  const populatedHuman = await runWizard(['status'], { cwd: repo, env });
  assert.equal(populatedHuman.code, 0, populatedHuman.stderr);
  assert.ok(
    populatedHuman.stdout.includes(`  VS Code             not found, API MCP straddle-api in ${vscodeSpec.configPath(home)}, Docs MCP straddle-docs in ${vscodeSpec.configPath(home)}\n`),
    populatedHuman.stdout,
  );
  assert.ok(
    populatedHuman.stdout.includes(`  GitHub Copilot CLI  not found, API MCP straddle-api in ${copilotSpec.configPath(home)}, Docs MCP straddle-docs points to https://evil.example/docs in ${copilotSpec.configPath(home)}\n`),
    populatedHuman.stdout,
  );
  assert.match(populatedHuman.stdout, /  OpenCode            not found, API MCP unverified \(could not parse .* as a JSON object\), Docs MCP unverified/);

  const binHome = tempDir('mcp-status-bins');
  const bins = fakeBins({ code: '1.99.3\nabc123\nx64', copilot: 'copilot 0.7.1', opencode: '0.2.4' });
  const binEnv = isolatedEnv(binHome, { PATH: bins });

  const withBinsClients = statusClients((await runWizard(['status', '--json'], { cwd: repo, env: binEnv })).stdout);
  assert.equal(withBinsClients.find((c) => c.name === 'vscode')?.version, '1.99.3');
  assert.equal(withBinsClients.find((c) => c.name === 'copilot')?.version, '0.7.1');
  assert.equal(withBinsClients.find((c) => c.name === 'opencode')?.version, '0.2.4');

  const withBinsHuman = await runWizard(['status'], { cwd: repo, env: binEnv });
  assert.equal(withBinsHuman.code, 0, withBinsHuman.stderr);
  assert.ok(withBinsHuman.stdout.includes('  VS Code             1.99.3, API MCP not registered, Docs MCP not registered\n'), withBinsHuman.stdout);
  assert.ok(withBinsHuman.stdout.includes('  GitHub Copilot CLI  0.7.1, API MCP not registered, Docs MCP not registered\n'), withBinsHuman.stdout);
  assert.ok(withBinsHuman.stdout.includes('  OpenCode            0.2.4, API MCP not registered, Docs MCP not registered\n'), withBinsHuman.stdout);
});

test('wizard mcp --dry-run works for claude command plans, rejects unsupported flags/clients cleanly, and updates --help', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  claude.setState({ installed: false });
  const home = tempDir('mcp-flags');
  symlinkSync(process.execPath, join(claude.bin, 'node'));
  const env = isolatedEnv(home, { PATH: claude.bin });

  const claudeDry = await runWizard(['mcp', 'add', '--client', 'claude', '--dry-run'], { cwd: repo, claude, env });
  assert.equal(claudeDry.code, 0, claudeDry.stdout + claudeDry.stderr);
  assert.match(claudeDry.stdout, /claude mcp add --transport http -s user straddle-api/);
  assert.ok(claudeDry.stdout.includes("Dry run: I didn't change anything."), claudeDry.stdout);
  assert.equal(claude.calls().some((line) => line.includes('mcp add')), false, `expected no claude mcp add calls: ${claude.calls().join(', ')}`);

  for (const client of ['vscode', 'copilot'] as const) {
    for (const args of [
      ['install', '--client', client],
      ['remove', '--client', client],
      ['update', '--client', client],
      ['plan', '--client', client],
      ['resume', '--client', client],
      ['--client', client],
    ]) {
      const r = await runWizard(args, { cwd: repo, env });
      assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}`);
      assert.match(r.stderr, /straddle-wizard mcp add.*straddle-wizard mcp remove.*straddle-wizard status/);
    }

    const reviewPlain = await runWizard(['review', '--base', 'HEAD', '--client', client], { cwd: repo, env });
    assert.equal(reviewPlain.code, 2);
    assert.match(reviewPlain.stderr, /straddle-wizard mcp add.*straddle-wizard mcp remove.*straddle-wizard status/);

    const reviewJson = await runWizard(['review', '--base', 'HEAD', '--client', client, '--json'], { cwd: repo, env });
    assert.equal(reviewJson.code, 2);
    const parsed = parseJsonObject(reviewJson.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.exitCode, 2);
    assert.match(String(parsed.reason), /straddle-wizard mcp add.*straddle-wizard mcp remove.*straddle-wizard status/);
  }

  for (const args of [['status', '--dry-run'], ['install', '--dry-run'], ['review', '--base', 'HEAD', '--dry-run']]) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}`);
    assert.match(r.stderr, /--dry-run/);
  }
  const reviewDryJson = await runWizard(['review', '--base', 'HEAD', '--dry-run', '--json'], { cwd: repo, env });
  assert.equal(reviewDryJson.code, 2);
  const parsedDry = parseJsonObject(reviewDryJson.stdout);
  assert.equal(parsedDry.ok, false);
  assert.equal(parsedDry.exitCode, 2);
  assert.match(String(parsedDry.reason), /--dry-run/);

  const unknown = await runWizard(['mcp', 'add', '--client', 'bogus'], { cwd: repo, env });
  assert.equal(unknown.code, 2);
  for (const name of MCP_CLIENT_NAMES) assert.ok(unknown.stderr.includes(name), unknown.stderr);

  const help = await runWizard(['--help'], { cwd: repo, env });
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes(MCP_CLIENT_NAMES.join('|')), help.stdout);
  assert.ok(help.stdout.includes('--dry-run'), help.stdout);
});

test('wizard mcp add picks Claude Code automatically when Pi and OMP, which keep no MCP settings, are also on PATH', async () => {
  const claude = fakeClaude();
  claude.setState({ installed: false });
  symlinkSync(process.execPath, join(claude.bin, 'node'));
  const env = isolatedEnv(tempDir('mcp-pick'), { PATH: `${claude.bin}:${fakeBins({ pi: '1.0.0', omp: '1.0.0' })}` });
  const r = await runWizard(['mcp', 'add', '--dry-run'], { cwd: nextRepo(), claude, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Register the Straddle API MCP and Docs MCP in Claude Code:/);
  assert.match(r.stdout, /claude mcp add --transport http -s user straddle-api/);
});

test('wizard mcp add leaves Google Antigravity CLI servers to its plugin only when that plugin matches the bundle', async () => {
  const repo = nextRepo();
  for (const [path, registers] of [[bundleWithoutReview(), false], [tempDir('older-agy-plugin'), true]] as const) {
    const bin = tempDir('agy-bin');
    const plugins = JSON.stringify([{ name: 'straddle', enabled: true, version: SKILLS_PLUGIN_VERSION, path }]);
    writeFileSync(join(bin, 'agy'), `#!/bin/sh\ncase "$*" in\n  --version) echo 'agy 1.5.30' ;;\n  'plugin list --json') echo '${plugins}' ;;\n  'mcp list') echo 'No MCP servers configured.' ;;\n  *) exit 1 ;;\nesac\n`);
    chmodSync(join(bin, 'agy'), 0o755);
    const r = await runWizard(['mcp', 'add', '--client', 'antigravity', '--dry-run'], { cwd: repo, env: isolatedEnv(tempDir('mcp-agy'), { PATH: bin }) });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.includes(`agy mcp add straddle-api ${API_MCP_URL}`), registers, r.stdout);
    assert.equal(r.stdout.includes('The Straddle plugin already declares both MCP servers'), !registers, r.stdout);
  }
});

test('wizard mcp remove leaves Google Antigravity CLI servers to its plugin only when that plugin matches the bundle', async () => {
  const repo = nextRepo();
  for (const [path, removes] of [[bundleWithoutReview(), false], [tempDir('older-agy-plugin'), true]] as const) {
    const bin = tempDir('agy-bin');
    const log = join(bin, 'calls.log');
    const plugins = JSON.stringify([{ name: 'straddle', enabled: true, version: SKILLS_PLUGIN_VERSION, path }]);
    writeFileSync(join(bin, 'agy'), `#!/bin/sh\ncase "$*" in\n  --version) echo 'agy 1.5.30' ;;\n  'plugin list --json') echo '${plugins}' ;;\n  'mcp list') printf '%s\\n' 'straddle-api http enabled ${API_MCP_URL}' 'straddle-docs http enabled ${DOCS_MCP_URL}' ;;\n  'mcp remove '*) echo "$*" >> '${log}' ;;\n  *) exit 1 ;;\nesac\n`);
    chmodSync(join(bin, 'agy'), 0o755);
    const r = await runWizard(['mcp', 'remove', '--client', 'antigravity', '--yes'], { cwd: repo, env: isolatedEnv(tempDir('mcp-agy'), { PATH: bin, STRADDLE_WIZARD_COMMAND: 'straddle wizard' }) });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const removed = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    assert.deepEqual(removed, removes ? ['mcp remove straddle-api', 'mcp remove straddle-docs'] : [], r.stdout);
    assert.equal(r.stdout.includes('The Straddle plugin manages these servers'), !removes, r.stdout);
    assert.equal(r.stdout.includes('`straddle wizard remove --client antigravity`'), !removes, r.stdout);
  }
});

test('wizard mcp add keeps custom Copilot tool restrictions on existing OAuth and public Docs connections', async () => {
  const home = tempDir('mcp-custom-copilot');
  const path = join(home, 'copilot-home', 'mcp-config.json');
  const api = { type: 'http', url: API_MCP_URL, tools: ['search'] };
  const docs = { type: 'http', url: DOCS_MCP_URL, tools: ['get_page'] };
  const options = { cwd: nextRepo(), env: isolatedEnv(home) };
  const add = () => runWizard(['mcp', 'add', '--client', 'copilot', '--yes'], options);
  writeJson(path, { mcpServers: { 'straddle-api': api } });
  const first = await add();
  assert.equal(first.code, 0, first.stderr);
  const servers = asRecord(parseJsonObject(readFileSync(path, 'utf8')).mcpServers);
  assert.deepEqual(servers['straddle-api'], api);
  assert.equal(asRecord(servers['straddle-docs']).url, DOCS_MCP_URL);
  assert.match(first.stdout, /Left existing straddle-api untouched/);
  assert.doesNotMatch(first.stdout, /sign in|Bearer/);
  writeJson(path, { mcpServers: { 'straddle-api': api, 'straddle-docs': docs } });
  const before = readFileSync(path, 'utf8');
  const again = await add();
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /Nothing to change/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('wizard mcp add preserves explicit Bearer/header auth on straddle-api across vscode, copilot, and opencode while adding public straddle-docs', async () => {
  const repo = nextRepo();
  const authVariants = [
    { name: 'headers.Authorization', patch: { headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' } } },
    { name: 'http_headers.Authorization', patch: { http_headers: { Authorization: 'Bearer ${STRADDLE_API_KEY}' } } },
    { name: 'env_http_headers.Authorization', patch: { env_http_headers: { Authorization: 'STRADDLE_API_KEY' } } },
    { name: 'bearer_token_env_var', patch: { bearer_token_env_var: 'STRADDLE_API_KEY' } },
    { name: 'http_headers_helper', patch: { http_headers_helper: '/usr/local/bin/straddle-headers' } },
  ];

  for (const spec of CLIENTS) {
    for (const variant of authVariants) {
      const home = tempDir(`mcp-bearer-${spec.name}-${variant.name}`);
      const configPath = spec.configPath(home);
      const env = isolatedEnv(home);
      const existingApi = {
        type: spec.name === 'opencode' ? 'remote' : 'http',
        url: API_MCP_URL,
        ...variant.patch,
        ...(spec.name === 'copilot' ? { tools: ['*'] } : {}),
      };
      writeJson(configPath, spec.makeDoc({ 'straddle-api': existingApi }));

      const add = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
      assert.equal(add.code, 0, `${spec.name} ${variant.name}: ${add.stdout}${add.stderr}`);
      assert.match(add.stdout, /Add straddle-docs/);
      assert.doesNotMatch(add.stdout, /Update straddle-api|straddle-api uses OAuth/);
      assert.match(add.stdout, /honored the existing Bearer configuration/i);

      const updated = spec.readServers(parseJsonObject(readFileSync(configPath, 'utf8')));
      assert.deepEqual(updated['straddle-api'], existingApi, `${spec.name} ${variant.name}`);
      assert.equal(asRecord(updated['straddle-docs']).url, DOCS_MCP_URL);

      const rerun = await runWizard(['mcp', 'add', '--client', spec.name, '--yes'], { cwd: repo, env });
      assert.equal(rerun.code, 0, rerun.stdout + rerun.stderr);
      assert.match(rerun.stdout, /Nothing to change\./);
      assert.match(rerun.stdout, /honored the existing Bearer configuration/i);
      assert.deepEqual(spec.readServers(parseJsonObject(readFileSync(configPath, 'utf8')))['straddle-api'], existingApi);
    }
  }
});
