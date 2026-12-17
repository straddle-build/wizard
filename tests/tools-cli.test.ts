import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDoctor, type DoctorReport } from '../src/doctor.ts';
import { runMcpTutorial } from '../src/mcp-tutorial.ts';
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
    const missingHints = missingKey.hints.join('\n');
    assert.ok(missingKey.hints.some((hint) => hint.includes('STRADDLE_API_KEY')));
    assert.match(missingHints, /`straddle auth login`/);
    assert.match(missingHints, /`straddle auth set-token --stdin`/);
    assert.ok(missingHints.includes('https://dashboard.straddle.com/api-keys'));
    assert.match(missingHints, /Select Sandbox and the matching account in the Dashboard\./);
    assert.ok(missingHints.indexOf('straddle auth set-token --stdin') < missingHints.indexOf('https://dashboard.straddle.com/api-keys'));
    assert.doesNotMatch(missingHints, /`straddle auth setup`/);
    assert.match(missingHints, /`straddle wizard mcp add --client/);

    const plainMissing = await runWizard(['doctor'], {
      cwd: repo,
      env: isolatedHomeEnv({ STRADDLE_BASE_URL: healthyApi.baseUrl }),
    });
    assert.equal(plainMissing.code, 1);
    assert.match(plainMissing.stdout, /Overall: FAIL/);
    assert.match(plainMissing.stdout, /missing credentials/);
    assert.ok(plainMissing.stdout.includes('https://dashboard.straddle.com/api-keys'));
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
  const prodRemediation = parsed.remediation.join('\n');
  assert.match(prodRemediation, /`straddle wizard mcp tutorial`/);
  assert.match(prodRemediation, /`straddle wizard mcp add --client <client>`/);
  assert.ok(prodRemediation.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(prodRemediation, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(prodRemediation.indexOf('mcp add --client') < prodRemediation.indexOf('https://dashboard.straddle.com/api-keys'));

  const plainRes = await runWizard(['mcp', 'tutorial'], {
    cwd: repo,
    env: isolatedHomeEnv({ STRADDLE_ENVIRONMENT: 'production', npm_command: 'exec', npm_execpath: '/bin/npm' }),
  });
  assert.equal(plainRes.code, 1);
  assert.match(plainRes.stdout, /production_refused|STRADDLE_ENVIRONMENT/i);
  assert.match(plainRes.stdout, /`npx @straddlecom\/wizard@latest mcp tutorial`/);
  assert.ok(plainRes.stdout.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(plainRes.stdout, /Select Sandbox and the matching account in the Dashboard\./);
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

test('doctor credential hints match the CLI target and explain how to replace an exported key', async () => {
  const makeStub = (payload: Record<string, unknown>) => {
    const dir = tempDir('doctor-stub');
    const script = join(dir, 'straddle');
    const escaped = JSON.stringify(payload).replaceAll("'", "'\\''");
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' '${escaped}'\nexit 1\n`, 'utf8');
    chmodSync(script, 0o755);
    return { kind: 'bundled' as const, path: script, version: '1.2.0', packageName: '@straddlecom/cli' };
  };

  const missing = await runDoctor({
    env: isolatedHomeEnv({ STRADDLE_ENVIRONMENT: 'production' }),
    cli: makeStub({
      base_url: 'https://{environment}.straddle.com',
      runtime_context: { environment: 'https://production.straddle.com' },
      auth: 'not configured',
      api: 'reachable',
    }),
  });
  assert.equal(missing.cli.auth, 'missing_credentials');
  assert.match(missing.hints.join('\n'), /STRADDLE_ENVIRONMENT=production.*https:\/\/dashboard\.straddle\.com\/api-keys · Select Production and the matching account/);
  assert.match(missing.hints.join('\n'), /Pipe a Production key to `straddle auth set-token --stdin`/);
  assert.doesNotMatch(missing.hints.join('\n'), /straddle auth login|--env production/);

  const explicit = await runDoctor({
    env: isolatedHomeEnv({ STRADDLE_ENVIRONMENT: 'sandbox' }),
    environment: 'production',
    cli: makeStub({ auth: 'not configured', api: 'unreachable' }),
  });
  assert.equal(explicit.cli.auth, 'offline');
  assert.match(explicit.hints.join('\n'), /STRADDLE_ENVIRONMENT=production.*Select Production and the matching account/);

  const wrongEnv = await runDoctor({
    env: isolatedHomeEnv({ STRADDLE_API_KEY: 'sk_live_fixture_key' }),
    cli: makeStub({
      version: '1.2.0',
      config: 'ok',
      base_url: 'https://sandbox.straddle.com',
      auth: 'configured',
      api: 'reachable',
      auth_verification: { status: 'wrong_environment', origin: 'https://sandbox.straddle.com', key_origin: 'https://production.straddle.com' },
      capabilities: { charges: null, payouts: null, embed: null, account_id: null },
    }),
  });
  assert.equal(wrongEnv.cli.auth, 'wrong_environment');
  const wrongHints = wrongEnv.hints.join('\n');
  assert.match(wrongHints, /`straddle auth status --agent`/);
  assert.match(wrongHints, /`STRADDLE_ENVIRONMENT=production`/);
  assert.ok(wrongHints.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(wrongHints, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(wrongHints.indexOf('straddle auth status --agent') < wrongHints.indexOf('https://dashboard.straddle.com/api-keys'));

  const invalid = await runDoctor({
    env: isolatedHomeEnv({ STRADDLE_API_KEY: 'sk_test_fixture_bad' }),
    cli: makeStub({
      version: '1.2.0',
      config: 'ok',
      base_url: 'https://sandbox.straddle.com',
      auth: 'configured',
      api: 'reachable',
      auth_verification: { status: 'invalid', origin: 'https://sandbox.straddle.com' },
      capabilities: { charges: null, payouts: null, embed: null, account_id: null },
    }),
  });
  assert.equal(invalid.cli.auth, 'invalid_credentials');
  const invalidHints = invalid.hints.join('\n');
  assert.match(invalidHints, /`straddle auth status --agent`/);
  assert.match(invalidHints, /export a replacement `STRADDLE_API_KEY` or unset it and pipe a new key to `straddle auth set-token --stdin`/);
  assert.ok(invalidHints.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(invalidHints, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(invalidHints.indexOf('straddle auth status --agent') < invalidHints.indexOf('https://dashboard.straddle.com/api-keys'));
});

test('mcp tutorial authFailure and live-key production_refused offer CLI/OAuth actions first and link directly to /api-keys', async () => {
  const runCapture = async (env: NodeJS.ProcessEnv, fetchImpl: typeof globalThis.fetch) => {
    const stream = new PassThrough();
    let out = '';
    stream.on('data', chunk => { out += String(chunk); });
    const code = await runMcpTutorial({ env, json: true, stdout: stream, fetch: fetchImpl });
    return { code, parsed: JSON.parse(out) as { ok: boolean; code: string; remediation: string[] } };
  };

  const bearerFail = await runCapture(
    { STRADDLE_API_KEY: 'sk_test_rejected_key' },
    async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }),
  );
  assert.equal(bearerFail.code, 1);
  assert.equal(bearerFail.parsed.code, 'auth_failed');
  const bearerText = bearerFail.parsed.remediation.join('\n');
  assert.match(bearerText, /`straddle auth status --agent`/);
  assert.ok(bearerText.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(bearerText, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(bearerText.indexOf('straddle auth status --agent') < bearerText.indexOf('https://dashboard.straddle.com/api-keys'));
  assert.doesNotMatch(bearerText, /in the Straddle Dashboard\./);

  const oauthChallenge = await runCapture(
    {},
    async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer resource_metadata="https://mcp.straddle.com/.well-known/oauth-protected-resource"' },
    }),
  );
  assert.equal(oauthChallenge.code, 1);
  assert.equal(oauthChallenge.parsed.code, 'auth_required');
  const oauthText = oauthChallenge.parsed.remediation.join('\n');
  assert.match(oauthText, /`straddle-wizard mcp add --client <client>`/);
  assert.ok(oauthText.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(oauthText, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(oauthText.indexOf('mcp add --client') < oauthText.indexOf('https://dashboard.straddle.com/api-keys'));

  const liveKeyRefused = await runCapture(
    { STRADDLE_API_KEY: 'sk_live_never_send_fixture' },
    async () => { throw new Error('must not fetch'); },
  );
  assert.equal(liveKeyRefused.code, 1);
  assert.equal(liveKeyRefused.parsed.code, 'production_refused');
  const liveText = liveKeyRefused.parsed.remediation.join('\n');
  assert.match(liveText, /`straddle-wizard mcp add --client <client>`/);
  assert.ok(liveText.includes('https://dashboard.straddle.com/api-keys'));
  assert.match(liveText, /Select Sandbox and the matching account in the Dashboard\./);
  assert.ok(liveText.indexOf('mcp add --client') < liveText.indexOf('https://dashboard.straddle.com/api-keys'));
});
