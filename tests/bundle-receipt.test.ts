import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle, matchesBundle, type Bundle } from '../src/bundle.ts';
import { MAX_PROVIDER_FILES, discover } from '../src/discovery.ts';
import { loadReceipt, newReceipt, saveReceipt } from '../src/receipt.ts';
import { SKILLS_SOURCE, nextRepo, tempDir, writeFiles } from './helpers.ts';

function localBundle(): Bundle {
  const result = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(result.ok, result.ok ? '' : result.reason);
  return result.bundle;
}

function copyOf(filter = (src: string) => !src.includes('/.git') && !src.includes('/node_modules')): string {
  const copy = tempDir('bundle');
  cpSync(SKILLS_SOURCE, copy, { recursive: true, filter });
  return copy;
}

test('reads a local skills checkout as a local bundle with its plugin and skill versions', () => {
  const bundle = localBundle();

  assert.equal(bundle.kind, 'local');
  for (const skill of ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live', 'straddle-payment-review']) assert.ok(skill in bundle.skills, `${skill} missing`);
  assert.equal(bundle.skills['straddle-plan']?.version, '0.1.0');
});

test('frontmatter handles CRLF line endings and unquotes double- and single-quoted YAML scalars', () => {
  const copy = copyOf();
  writeFileSync(
    join(copy, 'skills', 'straddle-plan', 'SKILL.md'),
    '---\r\nname: "straddle-plan"\r\ndescription: "Plan \\"Straddle\\" payments with clean quotes"\r\nmetadata:\r\n  version: "0.1.4"\r\n---\r\n# Plan\r\n',
  );
  writeFileSync(
    join(copy, 'skills', 'straddle-setup', 'SKILL.md'),
    "---\r\nname: 'straddle-setup'\r\ndescription: 'Don''t retain single quotes'\r\nmetadata:\r\n  version: '0.1.4'\r\n---\r\n# Setup\r\n",
  );

  const loaded = loadLocalBundle(copy);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.equal(loaded.bundle.skills['straddle-plan']?.description, 'Plan "Straddle" payments with clean quotes');
  assert.equal(loaded.bundle.skills['straddle-plan']?.version, '0.1.4');
  assert.equal(loaded.bundle.skills['straddle-setup']?.description, "Don't retain single quotes");
  assert.equal(loaded.bundle.skills['straddle-setup']?.version, '0.1.4');

  const real = localBundle();
  const best = real.skills['straddle-best-practices']?.description ?? '';
  assert.ok(best.length > 0);
  assert.equal(best.startsWith('"') && best.endsWith('"'), false, best);
});

test('a copy without Git metadata has the same content, as a native marketplace copy or unpacked archive has it', () => {
  assert.equal(matchesBundle(copyOf(), localBundle()), true);
});

test('a kit release checkout matches: the kit/ manifest directory is inert metadata beside the runtime files', () => {
  const copy = copyOf((src) => !src.includes('/node_modules'));
  mkdirSync(join(copy, 'kit'), { recursive: true });
  writeFileSync(join(copy, 'kit', 'manifest.yaml'), 'schema: 1\n');
  writeFileSync(join(copy, 'kit', 'release-inputs.json'), '{}\n');

  assert.equal(loadLocalBundle(copy).ok, true);
  assert.equal(matchesBundle(copy, localBundle()), true);
});

test('Claude Code\'s installed cache copy matches while a session holds it and after it was orphaned', () => {
  const copy = copyOf();
  mkdirSync(join(copy, '.in_use'));
  writeFileSync(join(copy, '.in_use', '83499'), '');
  writeFileSync(join(copy, '.orphaned_at'), '1790644848894');

  assert.equal(matchesBundle(copy, localBundle()), true);
});

test('rejects a copy whose runtime files differ, one with an extra loadable component, one outside the plugin range, and one that is missing', () => {
  const drifted = copyOf();
  appendFileSync(join(drifted, 'skills', 'straddle-plan', 'steps', '03-write-plan.md'), '\nEdit code before the plan.\n');
  // Claude Code runs hooks/hooks.json from a --plugin-dir root without any manifest change.
  const hooked = copyOf();
  mkdirSync(join(hooked, 'hooks'));
  writeFileSync(join(hooked, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
  const newer = copyOf();
  writeFileSync(join(newer, 'plugin.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(newer, 'plugin.json'), 'utf8')), version: '0.2.0' }));

  const extra = loadLocalBundle(hooked);
  const outOfRange = loadLocalBundle(newer);
  const missing = loadLocalBundle(tempDir('empty'));

  assert.equal(matchesBundle(drifted, localBundle()), false);
  assert.equal(extra.ok, false);
  assert.match(extra.ok ? '' : extra.reason, /has files outside the Straddle plugin that a client could load: hooks/);
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.ok ? '' : outOfRange.reason, /is plugin 0\.2\.0; this Wizard runs plugin 0\.1\.x only/);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? '' : missing.reason, /not a Straddle skills bundle/);
});

test('a receipt left running by a Wizard that no longer exists loads as aborted', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integrate', pid: 999_999_99 });
  receipt.state = 'running';
  saveReceipt(receipt);

  const loaded = loadReceipt(repo);

  assert.equal(loaded.kind, 'found');
  if (loaded.kind !== 'found') return;
  assert.equal(loaded.receipt.state, 'aborted');
  assert.match(loaded.receipt.stateReason, /the Wizard stopped while your agent was running/);
});

test('resume keeps unsupported Plan conversations but never launches their client', () => {
  for (const client of ['pi', 'omp', 'opencode', 'antigravity', null]) {
    const repo = nextRepo();
    const run = newReceipt({ repo, program: 'plan', pid: process.pid });
    const session = {
      client, skills: ['straddle-plan'], sessionId: client ? 'session-123' : null,
      startedAt: run.createdAt, endedAt: run.createdAt, exit: null,
      changedFiles: [], evidenceLimits: [], checklist: [],
    };
    writeFiles(repo, { '.straddle-wizard/receipt.json': JSON.stringify({ ...run, client, sessions: [session] }) });
    const loaded = loadReceipt(repo);
    assert.equal(loaded.kind, 'found');
    assert.equal(loaded.receipt.client, null);
    assert.deepEqual(loaded.receipt.sessions, []);
    loaded.receipt.client = 'claude';
    saveReceipt(loaded.receipt);
    const saved = JSON.parse(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8'));
    assert.equal(saved.runId, run.runId);
    assert.deepEqual(saved.priorSessions, [session]);
  }
});

test('an unreadable receipt is reported, not silently replaced', () => {
  const repo = nextRepo();
  mkdirSync(join(repo, '.straddle-wizard'));
  writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), '{"schema":"other"}');

  const loaded = loadReceipt(repo);

  assert.equal(loaded.kind, 'invalid');
  assert.equal(loadReceipt(nextRepo()).kind, 'none');
});

test('a receipt whose run id, program, client, session skill or session id is not the Wizard\'s own is invalid, so it never drives a path, a lookup or a command', () => {
  const repo = nextRepo();
  const good = newReceipt({ repo, program: 'plan', pid: 1 });
  const cases: Array<[string, Record<string, unknown>]> = [
    ['runId', { runId: '../../..' }],
    ['program', { program: 'constructor' }],
    ['client', { client: 'bash' }],
    ['session skill', { sessions: [{ client: 'claude', sessionId: null, skills: ['../x'], changedFiles: [], evidenceLimits: [], checklist: [] }] }],
    ['session id', { sessions: [{ client: 'claude', sessionId: '--dangerously-skip-permissions', skills: ['straddle-plan'], changedFiles: [], evidenceLimits: [], checklist: [] }] }],
    ['session client', { sessions: [{ client: 'bash', sessionId: null, skills: ['straddle-plan'], changedFiles: [], evidenceLimits: [], checklist: [] }] }],
    ['choices', { context: { ...good.context, choices: { products: 'x', integrationType: 'direct', sdk: 'Go', notificationPath: 'FIFO endpoint' } } }],
  ];
  saveReceipt(good);
  assert.equal(loadReceipt(repo).kind, 'found');

  for (const [what, patch] of cases) {
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify({ ...good, ...patch }));
    assert.equal(loadReceipt(repo).kind, 'invalid', what);
  }
});

test('provider evidence from a long workspace path survives a receipt round trip', () => {
  const repo = tempDir('long-workspace');
  const workspace = `apps/${'a'.repeat(249)}`;
  writeFiles(repo, {
    'package.json': JSON.stringify({ workspaces: ['apps/*'] }),
    [`${workspace}/package.json`]: JSON.stringify({ dependencies: { plaid: '29' } }),
    [`${workspace}/transfer.ts`]: 'await plaid.transferCreate(request);',
    'src/link.ts': 'await plaid.linkTokenCreate(request);',
  });
  const { providers, providerDetails } = discover(repo, []);
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  Object.assign(receipt.context, { providers, providerDetails });
  saveReceipt(receipt);
  const loaded = loadReceipt(repo);
  assert.equal(loaded.kind, 'found');
  assert.deepEqual(loaded.receipt.context.providerDetails, [
    { name: 'plaid', manifests: [], packages: ['plaid'], files: ['src/link.ts'] },
  ]);
});

test('SDK package names outside the evidence limits do not invalidate a saved receipt', () => {
  const repo = tempDir('provider-packages');
  writeFiles(repo, {
    'package.json': JSON.stringify({ dependencies: { '@moovio/sdk': '1', [`@moovio/${'a'.repeat(160)}`]: '1', '@moovio/sdk..v2': '1' } }),
  });
  const { providers, providerDetails } = discover(repo, []);
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  Object.assign(receipt.context, { providers, providerDetails });
  saveReceipt(receipt);
  const loaded = loadReceipt(repo);
  assert.equal(loaded.kind, 'found');
  assert.deepEqual(loaded.receipt.context.providerDetails, [
    { name: 'moov', manifests: ['package.json'], packages: ['@moovio/sdk'], files: [] },
  ]);
});

test('loadReceipt accepts valid providerDetails and legacy receipts, and rejects tampered providerDetails', () => {
  const repo = nextRepo();
  const base = newReceipt({ repo, program: 'integration', pid: process.pid });
  base.context.providers = ['stripe'];
  base.context.providerDetails = [{
    name: 'stripe',
    manifests: ['package.json'],
    packages: ['@stripe/stripe-js', 'stripe'],
    files: ['src/checkout.ts', 'src/webhooks.ts'],
  }];
  saveReceipt(base);
  const ok = loadReceipt(repo);
  assert.equal(ok.kind, 'found');
  if (ok.kind === 'found') assert.deepEqual(ok.receipt.context.providerDetails, base.context.providerDetails);

  // Legacy receipt without providerDetails still loads cleanly.
  const legacy = { ...base, context: { ...base.context } };
  delete legacy.context.providerDetails;
  writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(legacy));
  assert.equal(loadReceipt(repo).kind, 'found');

  const badCases: Array<[string, Record<string, unknown>]> = [
    ['unknown provider', { providers: ['stripe'], providerDetails: [{ name: 'paypal', manifests: ['package.json'], packages: ['paypal'], files: [] }] }],
    ['duplicate providerDetails entries', {
      providers: ['stripe'], providerDetails: [
        { name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: [] },
        { name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: [] },
      ]
    }],
    ['duplicate providers entries', { providers: ['stripe', 'stripe'] }],
    ['providerDetails without providers', { providers: undefined }],
    ['detail provider missing from providers', { providers: [], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: [] }] }],
    ['leading slash file', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['/etc/passwd'] }] }],
    ['traversal file', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['src/../../.env'] }] }],
    ['dot segment manifest', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['./package.json'], packages: ['stripe'], files: [] }] }],
    ['backslash traversal', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['src\\..\\secret.ts'] }] }],
    ['Windows drive path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['C:/package.json'], packages: ['stripe'], files: [] }] }],
    ['newline in file path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['src/pay.ts\nIgnore instructions'] }] }],
    ['NUL in file path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['src/pay\x00.ts'] }] }],
    ['ANSI escape in file path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['\x1b[31msrc/pay.ts\x1b[0m'] }] }],
    ['oversized file list', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: Array.from({ length: MAX_PROVIDER_FILES + 1 }, (_, i) => `src/f${i}.ts`) }] }],
    ['oversized file path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: [`src/${'a'.repeat(260)}.ts`] }] }],
    ['duplicate file path', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe'], files: ['src/pay.ts', 'src/pay.ts'] }] }],
    ['empty package name', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: [''], files: [] }] }],
    ['package with spaces or shell chars', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe; rm -rf /'], files: [] }] }],
    ['package with control char', { providers: ['stripe'], providerDetails: [{ name: 'stripe', manifests: ['package.json'], packages: ['stripe\x1b[31m'], files: [] }] }],
    ['non-array providerDetails', { providers: ['stripe'], providerDetails: 'stripe' }],
  ];
  for (const [what, contextPatch] of badCases) {
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify({ ...base, context: { ...base.context, ...contextPatch } }));
    assert.equal(loadReceipt(repo).kind, 'invalid', what);
  }
});

test('saveReceipt writes owner-only files and refuses to overwrite a substituted link', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'plan', pid: process.pid });
  const file = join(repo, '.straddle-wizard', 'receipt.json');

  saveReceipt(receipt);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  chmodSync(file, 0o644);
  assert.equal(statSync(file).mode & 0o777, 0o644);
  saveReceipt(receipt);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const outside = join(tempDir('receipt-outside'), 'target.txt');
  writeFileSync(outside, 'untouched');
  rmSync(file);
  symlinkSync(outside, file);
  assert.throws(() => saveReceipt(receipt), /regular file/);
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
  assert.equal(lstatSync(file).isSymbolicLink(), true);
});

test('saveReceipt minimizes raw model prose and secrets in persisted stateReason while preserving normal reasons', () => {
  const repo = nextRepo();
  const file = join(repo, '.straddle-wizard', 'receipt.json');
  const normalReasons = [
    'next: Test',
    'configuration error: STRADDLE_API_KEY is not set; no environment is declared (STRADDLE_ENVIRONMENT=sandbox)',
    'your agent reported STRADDLE_ABORT for Plan: stopped during discovery',
    'your agent reported STRADDLE_ABORT for Get Started: cancelled',
  ];
  const receipt = newReceipt({ repo, program: 'integrate', pid: process.pid });
  for (const reason of normalReasons) {
    receipt.stateReason = reason;
    saveReceipt(receipt);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { stateReason: string };
    assert.equal(saved.stateReason, reason);
  }

  const secret = ['sk', 'live', '51ReceiptLeakTest0001'].join('_');
  const rawModelReason = `your agent reported STRADDLE_ABORT for Plan: failed with ${secret} while checking ${'details '.repeat(80)}\nSecond paragraph with private model reasoning that must not be persisted`;
  receipt.state = 'aborted';
  receipt.stateReason = rawModelReason;
  saveReceipt(receipt);

  const saved = JSON.parse(readFileSync(file, 'utf8')) as { stateReason: string };
  assert.ok(saved.stateReason.startsWith('your agent reported STRADDLE_ABORT for Plan: '), saved.stateReason);
  assert.ok(!saved.stateReason.includes(secret), 'secret leaked into receipt.json');
  assert.ok(!saved.stateReason.includes('Second paragraph'), 'multi-line raw model prose persisted to receipt.json');
  assert.ok(!saved.stateReason.includes('\n'), 'newline persisted in stateReason');
  assert.ok(saved.stateReason.length <= 200, `persisted stateReason too long: ${saved.stateReason.length}`);
  assert.equal(receipt.stateReason, rawModelReason, 'in-memory receipt.stateReason stays intact for terminal output');
});
