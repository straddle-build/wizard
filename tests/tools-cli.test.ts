import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DoctorReport } from '../src/doctor.ts';
import { fakeClaude, nextRepo, runWizard, tempDir } from './helpers.ts';

function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (rel: string): void => {
    const abs = rel ? join(root, rel) : root;
    for (const name of readdirSync(abs).sort()) {
      const nextRel = rel ? `${rel}/${name}` : name;
      const nextAbs = join(root, nextRel);
      if (statSync(nextAbs).isDirectory()) walk(nextRel);
      else entries[nextRel] = readFileSync(nextAbs, 'utf8');
    }
  };
  walk('');
  return entries;
}

async function startMockApi(
  handler: (req: IncomingMessage, res: ServerResponse, pathname: string) => void,
): Promise<{ baseUrl: string; requests: string[]; close(): Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    requests.push(`${req.method ?? 'GET'} ${pathname}`);
    res.setHeader('content-type', 'application/json');
    handler(req, res, pathname);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function closedLoopbackUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return `http://127.0.0.1:${port}`;
}

function isolatedHomeEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = tempDir('tools-cli-home');
  const emptyBin = tempDir('tools-cli-empty-bin');
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    PATH: emptyBin,
    ...extra,
  };
}

test('straddle-wizard --help advertises doctor, mcp tutorial, --json support, and preserves skill commands', async () => {
  const repo = nextRepo();
  const r = await runWizard(['--help'], { cwd: repo, env: isolatedHomeEnv() });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /straddle-wizard agent-context \[--json\]/);
  assert.match(r.stdout, /straddle-wizard which <query> \[--json\]/);
  assert.match(r.stdout, /straddle-wizard doctor \[--json\]/);
  assert.match(r.stdout, /straddle-wizard mcp tutorial \[--json\]/);
  assert.match(r.stdout, /straddle-wizard skill list \[--json\]/);
  assert.match(r.stdout, /straddle-wizard ask <question>.*local coding agent \(Claude Code or Codex\).*public Docs MCP/);
  assert.match(r.stdout, /Codex runs in a read-only sandbox.*prevents edits.*no Straddle credentials or API tools.*read local files.*saved Straddle CLI credentials/);
  assert.match(r.stdout, /Ask and payment review support Claude Code and Codex only\./);
  assert.match(r.stdout, /straddle-wizard skill <name>/);
  assert.match(r.stdout, /straddle-wizard playbook list \[--json\]/);
  assert.match(r.stdout, /straddle-wizard playbook <name> \[--json\]/);
  assert.match(r.stdout, /--json.*doctor.*mcp tutorial/);
  assert.match(r.stdout, /straddle-wizard upgrade \[--json\]/);
  assert.match(r.stdout, /--json.*upgrade.*which/);
});

test('help and validation use the launch command without echoing a rejected override', async () => {
  const cwd = nextRepo();
  for (const [extra, prefix] of [
    [{ STRADDLE_WIZARD_COMMAND: 'straddle wizard' }, 'straddle wizard'],
    [{ npm_command: 'exec', npm_execpath: '/bin/npm' }, 'npx @straddlecom/wizard@latest'],
    [{ STRADDLE_WIZARD_COMMAND: 'wizard; echo injected' }, 'straddle-wizard'],
  ] as const) {
    const env = isolatedHomeEnv(extra);
    const help = await runWizard(['--help'], { cwd, env });
    assert.equal(help.code, 0, help.stderr);
    assert.ok(help.stdout.includes(`  ${prefix} resume  `));
    assert.ok(help.stdout.includes(`required for ${prefix} review`));
    const invalid = await runWizard(['ask', '--unknown'], { cwd, env });
    assert.equal(invalid.code, 2);
    assert.ok(invalid.stderr.startsWith(`Use ${prefix} ask <question>`));
    assert.doesNotMatch(help.stdout + invalid.stderr, /injected/);
  }
});

test('wizard doctor runs through src/cli.ts with the real bundled CLI in isolated HOME without modifying repo files', async () => {
  const repo = nextRepo();
  const before = snapshotTree(repo);

  const healthyApi = await startMockApi((_req, res, pathname) => {
    if (pathname === '/') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/v1/accounts') {
      res.end(JSON.stringify({ data: [{ id: 'acct_cli_01' }] }));
      return;
    }
    if (pathname === '/v1/account_settings/acct_cli_01') {
      res.end(JSON.stringify({ data: { payment_types: { charges: 'active', payouts: 'active' } } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  try {
    const claude = fakeClaude();
    claude.setState({ loggedIn: true, installed: true, marketplace: '/tmp/straddle-bundle', mcp: {} });
    const secret = 'sk_test_cli_doctor_secret_556677';
    const healthyRes = await runWizard(['doctor', '--json'], {
      cwd: repo,
      claude,
      env: isolatedHomeEnv({
        PATH: claude.bin,
        STRADDLE_API_KEY: secret,
        STRADDLE_BASE_URL: healthyApi.baseUrl,
      }),
    });
    assert.equal(healthyRes.code, 0, healthyRes.stdout + healthyRes.stderr);
    const healthy = JSON.parse(healthyRes.stdout) as DoctorReport;
    assert.equal(healthy.status, 'ok');
    assert.equal(healthy.cli.bundled, true);
    assert.match(healthy.cli.version ?? '', /^v?\d+\.\d+\.\d+/);
    assert.equal(healthy.cli.auth, 'verified');
    assert.deepEqual(healthy.cli.capabilities, {
      charges: 'active',
      payouts: 'active',
      embed: true,
      accountId: 'acct_cli_01',
    });
    assert.deepEqual(healthy.clients.installed, ['claude']);
    assert.deepEqual(healthy.clients.mcpRegistered, ['claude']);
    assert.ok(!healthyRes.stdout.includes(secret));
    assert.ok(!claude.calls().some((call) => call.includes('-p') || call.includes('--print')));

    const missingKeyRes = await runWizard(['doctor', '--json'], {
      cwd: repo,
      env: isolatedHomeEnv({ STRADDLE_BASE_URL: healthyApi.baseUrl, STRADDLE_WIZARD_COMMAND: 'straddle wizard' }),
    });
    assert.equal(missingKeyRes.code, 1, missingKeyRes.stdout + missingKeyRes.stderr);
    const missingKey = JSON.parse(missingKeyRes.stdout) as DoctorReport;
    assert.equal(missingKey.cli.auth, 'missing_credentials');
    assert.ok(missingKey.hints.some((hint) => hint.includes('STRADDLE_API_KEY')));
    assert.match(missingKey.hints.join('\n'), /`straddle auth login`/);
    assert.match(missingKey.hints.join('\n'), /`straddle wizard mcp add --client/);

    const plainMissing = await runWizard(['doctor'], {
      cwd: repo,
      env: isolatedHomeEnv({ STRADDLE_BASE_URL: healthyApi.baseUrl }),
    });
    assert.equal(plainMissing.code, 1);
    assert.match(plainMissing.stdout, /Overall: FAIL/);
    assert.match(plainMissing.stdout, /missing credentials/);
  } finally {
    await healthyApi.close();
  }

  const closedUrl = await closedLoopbackUrl();
  const offlineRes = await runWizard(['doctor', '--json'], {
    cwd: repo,
    env: isolatedHomeEnv({ STRADDLE_BASE_URL: closedUrl }),
  });
  assert.equal(offlineRes.code, 1);
  const offline = JSON.parse(offlineRes.stdout) as DoctorReport;
  assert.equal(offline.cli.auth, 'offline');
  assert.deepEqual(snapshotTree(repo), before);
});

test('wizard mcp tutorial refuses Production environment in plain and JSON modes without modifying repo files', async () => {
  const repo = nextRepo();
  const before = snapshotTree(repo);

  const jsonRes = await runWizard(['mcp', 'tutorial', '--json'], {
    cwd: repo,
    env: isolatedHomeEnv({ STRADDLE_ENVIRONMENT: 'production', STRADDLE_WIZARD_COMMAND: 'straddle wizard' }),
  });
  const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; code: string; endpoint: string; tool: string; remediation: string[]; environment?: unknown };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'production_refused');
  assert.equal(parsed.endpoint, 'https://mcp.straddle.com/mcp');
  assert.equal(parsed.tool, 'straddle_get_account_context');
  assert.equal(parsed.environment, undefined);
  assert.match(parsed.remediation.join('\n'), /`straddle wizard mcp tutorial`/);

  const plainRes = await runWizard(['mcp', 'tutorial'], {
    cwd: repo,
    env: isolatedHomeEnv({ STRADDLE_ENVIRONMENT: 'production', npm_command: 'exec', npm_execpath: '/usr/bin/npm' }),
  });
  assert.equal(plainRes.code, 1);
  assert.match(plainRes.stdout, /production_refused|STRADDLE_ENVIRONMENT/i);
  assert.match(plainRes.stdout, /`npx @straddlecom\/wizard@latest mcp tutorial`/);
  assert.deepEqual(snapshotTree(repo), before);
});

test('plugin commands for session-only clients explain how to load skills without downloading or writing files', async () => {
  const repo = nextRepo();
  const before = snapshotTree(repo);
  for (const [command, client, hint] of [
    ['install', 'opencode', /OPENCODE_CONFIG_CONTENT/], ['update', 'pi', /--skill/], ['remove', 'omp', /--plugin-dir/],
  ] as const) {
    const result = await runWizard([command, '--client', client, '--yes'], { cwd: repo, env: { PATH: '', STRADDLE_WIZARD_BUNDLE: '/missing' } });
    assert.equal(result.code, 1);
    assert.match(result.stdout, hint);
    assert.match(result.stdout, /install-portable-skills/);
    assert.deepEqual(snapshotTree(repo), before);
  }
});

test('review --json refuses agents without isolated read-only review and does not expose unknown client values', async () => {
  const repo = nextRepo();
  const before = snapshotTree(repo);
  for (const client of ['opencode', 'pi', 'omp', 'antigravity', 'sk_test_privatevalue']) {
    const result = await runWizard(['review', '--base', 'HEAD', '--client', client, '--json'], { cwd: repo, env: { PATH: '' } });
    assert.equal(result.code, 2);
    assert.match(JSON.parse(result.stdout).reason, /read-only|Unknown client/);
    assert.doesNotMatch(result.stdout + result.stderr, /privatevalue/);
    assert.deepEqual(snapshotTree(repo), before);
  }
});

test('straddle-wizard doctor and straddle-wizard mcp tutorial enforce exact options and positional arguments', async () => {
  const repo = nextRepo();
  const env = isolatedHomeEnv();

  const invalidDoctorCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['doctor', 'extra'], pattern: /Unexpected arguments: extra/ },
    { args: ['doctor', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--dir', repo], pattern: /--dir.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--bundle', repo], pattern: /--bundle.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--yes'], pattern: /--yes.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--exclude', 'secret/**'], pattern: /--exclude.*not supported.*straddle-wizard doctor/ },
    { args: ['doctor', '--dry-run'], pattern: /--dry-run.*only supported/ },
    { args: ['doctor', '--ci'], pattern: /--ci.*only supported/ },
    { args: ['doctor', '--base', 'HEAD'], pattern: /--base.*only supported/ },
  ];

  for (const { args, pattern } of invalidDoctorCases) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, pattern, `unexpected stderr for ${args.join(' ')}: ${r.stderr}`);
  }

  const invalidTutorialCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['mcp', 'tutorial', 'extra'], pattern: /Unexpected arguments: extra/ },
    { args: ['mcp', 'tutorial', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--dir', repo], pattern: /--dir.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--bundle', repo], pattern: /--bundle.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--yes'], pattern: /--yes.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--exclude', 'secret/**'], pattern: /--exclude.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['mcp', 'tutorial', '--dry-run'], pattern: /--dry-run.*only supported/ },
    { args: ['mcp', 'tutorial', '--ci'], pattern: /--ci.*only supported/ },
    { args: ['mcp', 'tutorial', '--base', 'HEAD'], pattern: /--base.*only supported/ },
    { args: ['mcp'], pattern: /Unknown command "mcp"/ },
    { args: ['mcp', 'unknown'], pattern: /Unknown command "mcp unknown"/ },
  ];

  for (const { args, pattern } of invalidTutorialCases) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, pattern, `unexpected stderr for ${args.join(' ')}: ${r.stderr}`);
  }
});

test('ME-2175 wizard skill list --json and unknown skill routes remain unaffected', async () => {
  const repo = nextRepo();
  const env = isolatedHomeEnv();

  const listed = await runWizard(['skill', 'list', '--json'], { cwd: repo, env });
  assert.equal(listed.code, 0, listed.stdout + listed.stderr);
  const catalog = JSON.parse(listed.stdout) as { skills: Array<{ name: string }> };
  assert.ok(Array.isArray(catalog.skills) && catalog.skills.length > 0);

  const unknown = await runWizard(['skill', 'does-not-exist'], { cwd: repo, env });
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stdout + unknown.stderr, /Available skills|Unknown skill/i);
});

test('straddle-wizard upgrade and straddle-wizard upgrade --json enforce supported flags and positional arguments', async () => {
  const repo = nextRepo();
  const env = isolatedHomeEnv({ STRADDLE_WIZARD_OFFLINE: '1' });

  const invalidCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['upgrade', 'extra'], pattern: /Unexpected arguments: extra/ },
    { args: ['upgrade', '--base', 'main'], pattern: /--base.*only supported/ },
    { args: ['upgrade', '--ci'], pattern: /--ci.*only supported/ },
    { args: ['upgrade', '--fix'], pattern: /--fix.*only supported/ },
    { args: ['upgrade', '--dry-run'], pattern: /--dry-run.*only supported/ },
    { args: ['upgrade', '--json', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard upgrade --json/ },
    { args: ['upgrade', '--json', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard upgrade --json/ },
    { args: ['upgrade', '--json', '--yes'], pattern: /--yes.*not supported.*straddle-wizard upgrade --json/ },
  ];

  for (const { args, pattern } of invalidCases) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, pattern, `unexpected stderr for ${args.join(' ')}: ${r.stderr}`);
  }
});

test('machine routes reject unexpected positionals and undeclared flags consistently', async () => {
  const repo = nextRepo();
  const env = isolatedHomeEnv({ STRADDLE_WIZARD_OFFLINE: '1' });

  for (const args of [['status', 'extra', '--json'], ['summary', 'extra', '--json']]) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /Unexpected arguments: extra/);
  }

  const invalidMachineCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['doctor', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard doctor/ },
    { args: ['mcp', 'tutorial', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard mcp tutorial/ },
    { args: ['upgrade', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard upgrade --json/ },
    { args: ['status', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard status/ },
    { args: ['status', '--json', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard status/ },
    { args: ['status', '--json', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard status/ },
    { args: ['status', '--json', '--yes'], pattern: /--yes.*not supported.*straddle-wizard status/ },
    { args: ['summary', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard summary/ },
    { args: ['summary', '--json', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard summary/ },
    { args: ['summary', '--json', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard summary/ },
    { args: ['summary', '--json', '--bundle', repo], pattern: /--bundle.*not supported.*straddle-wizard summary/ },
    { args: ['summary', '--json', '--yes'], pattern: /--yes.*not supported.*straddle-wizard summary/ },
    { args: ['skill', 'list', '--json', '--preview'], pattern: /--preview.*not supported.*straddle-wizard skill list/ },
    { args: ['skill', 'list', '--json', '--dir', repo], pattern: /--dir.*not supported.*straddle-wizard skill list/ },
    { args: ['skill', 'list', '--json', '--client', 'claude'], pattern: /--client.*not supported.*straddle-wizard skill list/ },
    { args: ['skill', 'list', '--json', '--mode', 'auto'], pattern: /--mode.*not supported.*straddle-wizard skill list/ },
    { args: ['skill', 'list', '--json', '--exclude', 'secret/**'], pattern: /--exclude.*not supported.*straddle-wizard skill list/ },
  ];

  for (const { args, pattern } of invalidMachineCases) {
    const r = await runWizard(args, { cwd: repo, env });
    assert.equal(r.code, 2, `expected exit 2 for ${args.join(' ')}, got ${r.code}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, pattern, `unexpected stderr for ${args.join(' ')}: ${r.stderr}`);
  }

  const reviewPreview = await runWizard(['review', '--base', 'HEAD', '--json', '--preview'], { cwd: repo, env });
  assert.equal(reviewPreview.code, 2, reviewPreview.stdout + reviewPreview.stderr);
  assert.equal(reviewPreview.stderr, '');
  const parsed = JSON.parse(reviewPreview.stdout) as { ok?: boolean; exitCode?: number; reason?: string };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 2);
  assert.match(parsed.reason ?? '', /--preview.*not supported.*straddle-wizard review/);
});
