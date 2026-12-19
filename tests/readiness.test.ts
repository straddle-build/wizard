import assert from 'node:assert/strict';
import { statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadLocalBundle } from '../src/bundle.ts';
import { managedMcpServer } from '../src/clients.ts';
import { loadReceipt, newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import {
  formatReadinessHandoff,
  readinessSource,
  reconcileReadiness,
  resolveAccountScope,
  runUpfrontSetupChecks,
  upfrontSetupPlan,
  validReadinessSnapshot,
  type ReadinessSnapshot,
} from '../src/readiness.ts';
import type { CliStore, CliWorkspace } from '../src/sandbox.ts';
import { SKILLS_SOURCE, nextRepo, tempDir } from './helpers.ts';

const DIRECT_WORKSPACE: CliWorkspace = {
  business_name: 'Direct Co',
  workspace_type: 'direct',
  organization_id: 'org_direct_ignored',
  account_id: 'acct_direct_01',
  platform_id: 'plat_direct_ignored',
};

const SAAS_WORKSPACE: CliWorkspace = {
  business_name: 'SaaS Co',
  workspace_type: 'saas',
  organization_id: 'org_saas_01',
  account_id: null,
  platform_id: 'plat_saas_01',
};

const ORG_ONLY_WORKSPACE: CliWorkspace = {
  business_name: 'Org Co',
  workspace_type: 'marketplace',
  organization_id: 'org_market_01',
  account_id: null,
  platform_id: null,
};

function loadedBundle() {
  const check = loadLocalBundle(SKILLS_SOURCE);
  assert.ok(check.ok);
  return check.bundle;
}

function fakeCliStore(overrides: Partial<CliStore> = {}): CliStore {
  const configPath = join(tempDir('saved-login'), 'config.toml');
  writeFileSync(configPath, 'environment = "sandbox"\n');
  return {
    present: true,
    configPath,
    environmentsConfigured: ['sandbox'],
    workspace: SAAS_WORKSPACE,
    ...overrides,
  };
}

test('resolveAccountScope follows wizard-program offline scope rules and rejects secret-like IDs', () => {
  assert.equal(resolveAccountScope({ access: 'Direct', workspace: DIRECT_WORKSPACE }), 'acct_direct_01');
  assert.equal(resolveAccountScope({ access: 'direct', workspace: { ...DIRECT_WORKSPACE, account_id: null } }), 'unknown');
  assert.equal(resolveAccountScope({ access: 'Embed', workspace: SAAS_WORKSPACE }), 'plat_saas_01');
  assert.equal(resolveAccountScope({ access: 'embed', workspace: ORG_ONLY_WORKSPACE }), 'org_market_01');
  assert.equal(resolveAccountScope({ access: 'embed', workspace: SAAS_WORKSPACE, actingAccountId: 'acct_embedded_99' }), 'acct_embedded_99');
  assert.equal(resolveAccountScope({ access: 'embed', liveAccountId: 'acct_live_01' }), 'acct_live_01');
  assert.equal(resolveAccountScope({ access: 'unknown', workspace: undefined, liveAccountId: 'acct_live_01' }), 'unknown');
  assert.equal(resolveAccountScope({ access: 'direct', workspace: { ...DIRECT_WORKSPACE, account_id: 'sk_test_secret_12345' } }), 'unknown');
  assert.equal(resolveAccountScope({ access: 'embed', workspace: { ...SAAS_WORKSPACE, platform_id: '~/.config/straddle/config.toml' } }), 'org_saas_01');
  assert.equal(resolveAccountScope({ access: 'embed', actingAccountId: '-bad-flag', liveAccountId: 'sk_live_secret_999' }), 'unknown');
});

test('formatReadinessHandoff emits exact non-secret line and sanitizes unsafe accountScope', () => {
  const snapshot: ReadinessSnapshot = {
    session: 'wizard-managed',
    environment: 'sandbox',
    destination: 'https://sandbox.straddle.com',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_saas_01',
    access: 'embed',
    cliReachability: 'passed',
    cliAuth: 'passed',
    apiMcp: 'managed-stdio-verified',
    appEnv: 'already-set',
    client: 'claude',
    configMtime: '1766000000000000000',
  };
  const line = formatReadinessHandoff(snapshot);
  assert.equal(
    line,
    'Straddle Wizard readiness: session=wizard-managed; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=plat_saas_01; access=embed; cli_reachability=passed; cli_auth=passed; api_mcp=managed-stdio-verified; app_env=already-set',
  );
  assert.doesNotMatch(line, /config\.toml|sk_test_|sk_live_|1766000000000000000/);

  const sanitized = formatReadinessHandoff({
    ...snapshot,
    session: 'existing-session',
    accountScope: 'sk_test_must_never_appear',
    apiMcp: 'not-run',
  });
  assert.match(sanitized, /session=existing-session;.*account_scope=unknown;.*api_mcp=not-run/);
  assert.doesNotMatch(sanitized, /sk_test_must_never_appear/);
});

test('receipt validation round-trips readiness snapshots, keeps legacy receipts valid, and rejects tampered snapshots', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  saveReceipt(receipt);
  const legacy = loadReceipt(repo);
  assert.equal(legacy.kind, 'found');
  assert.equal(legacy.receipt.context.readiness, undefined);

  const valid: ReadinessSnapshot = {
    session: 'wizard-managed',
    environment: 'sandbox',
    destination: 'https://sandbox.straddle.com',
    credentials: 'saved-cli-sandbox',
    accountScope: 'acct_direct_01',
    access: 'direct',
    cliReachability: 'passed',
    cliAuth: 'passed',
    apiMcp: 'managed-stdio-verified',
    appEnv: 'written',
    checkedAt: '2026-12-18T10:00:00.000Z',
    client: 'omp',
    configMtime: '1766000000000',
  };
  receipt.context.readiness = valid;
  receipt.context.envWriteDecision = 'written';
  saveReceipt(receipt);
  const loaded = loadReceipt(repo);
  assert.equal(loaded.kind, 'found');
  assert.deepEqual(loaded.receipt.context.readiness, valid);
  assert.equal(loaded.receipt.context.envWriteDecision, 'written');

  const invalidCases: unknown[] = [
    [],
    ...['session', 'environment', 'credentials', 'access', 'cliReachability'].map(field => ({ ...valid, [field]: 'bogus' })),
    { ...valid, appEnvFile: '../.env' },
    { ...valid, extraSecret: 'sk_test_12345' },
    { ...valid, accountScope: '~/.config/straddle/config.toml' },
    { ...valid, accountScope: 'sk_live_never_persist' },
    { ...valid, destination: 'https://production.straddle.com' },
    { ...valid, session: 'existing-session', apiMcp: 'managed-stdio-verified' },
    { ...valid, session: 'existing-session', apiMcp: 'managed-stdio-configured' },
    { ...valid, credentials: 'none', cliAuth: 'passed' },
    { ...valid, credentials: 'none', apiMcp: 'managed-stdio-verified' },
    { ...valid, configMtime: '/home/dev/.config/straddle/config.toml' },
  ];
  for (const bad of invalidCases) {
    assert.equal(validReadinessSnapshot(bad), false, JSON.stringify(bad));
    const disk = JSON.parse(JSON.stringify(loaded.receipt));
    disk.context.readiness = bad;
    writeFileSync(receiptPath(repo), JSON.stringify(disk));
    const rejected = loadReceipt(repo);
    assert.equal(rejected.kind, 'invalid', JSON.stringify(bad));
    if (rejected.kind === 'invalid') assert.equal(rejected.reason, 'invalid readiness snapshot');
  }

  const badDecision = JSON.parse(JSON.stringify(loaded.receipt));
  badDecision.context.envWriteDecision = 'bogus';
  writeFileSync(receiptPath(repo), JSON.stringify(badDecision));
  const rejectedDecision = loadReceipt(repo);
  assert.equal(rejectedDecision.kind, 'invalid');
  if (rejectedDecision.kind === 'invalid') assert.equal(rejectedDecision.reason, 'invalid env write decision');
});

test('reconcileReadiness reuses matching verified checks and invalidates on account, credential, key replacement, config mtime, environment, or session changes', () => {
  const verified: ReadinessSnapshot = {
    session: 'wizard-managed',
    environment: 'sandbox',
    destination: 'https://sandbox.straddle.com',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_saas_01',
    access: 'embed',
    cliReachability: 'passed',
    cliAuth: 'passed',
    apiMcp: 'managed-stdio-verified',
    appEnv: 'written',
    checkedAt: '2026-12-18T10:00:00.000Z',
    client: 'claude',
    configMtime: '1000001',
  };

  const reused = reconcileReadiness(verified, {
    session: 'wizard-managed',
    environment: 'sandbox',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_saas_01',
    access: 'embed',
    client: 'claude',
    configMtime: '1000001',
    envWriteDecision: 'written',
    managedMcpAvailable: true,
    managedMcpConfigured: true,
  });
  assert.equal(reused.invalidated, false);
  assert.equal(reused.invalidateEnvWriteDecision, false);
  assert.equal(reused.needsCliReachability, false);
  assert.equal(reused.needsCliAuth, false);
  assert.equal(reused.needsApiMcp, false);
  assert.equal(reused.snapshot.cliAuth, 'passed');
  assert.equal(reused.snapshot.apiMcp, 'managed-stdio-verified');
  assert.equal(reused.snapshot.appEnv, 'written');

  const clientSwitched = reconcileReadiness(verified, {
    session: 'wizard-managed',
    environment: 'sandbox',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_saas_01',
    access: 'embed',
    client: 'omp',
    configMtime: '1000001',
    envWriteDecision: 'written',
    managedMcpAvailable: true,
    managedMcpConfigured: true,
  });
  assert.equal(clientSwitched.invalidated, false);
  assert.equal(clientSwitched.needsCliAuth, false);
  assert.equal(clientSwitched.needsApiMcp, true);
  assert.equal(clientSwitched.snapshot.apiMcp, 'managed-stdio-configured');

  const invalidationTriggers = [
    { name: 'account changed', overrides: { accountScope: 'plat_other_99' } },
    { name: 'unknown scope', overrides: { accountScope: 'unknown' } },
    { name: 'credential source changed', overrides: { credentials: 'env-var' as const } },
    { name: 'key replaced in same slot', overrides: { keyReplaced: true } },
    { name: 'config mtime changed', overrides: { configMtime: '2000002' } },
    { name: 'unknown config mtime', overrides: { configMtime: null } },
    { name: 'environment changed', overrides: { environment: 'production' as const, credentials: 'saved-cli-production' as const } },
    { name: 'access changed', overrides: { access: 'direct' as const } },
    { name: 'conflict detected', overrides: { hasConflict: true } },
  ];
  for (const { name, overrides } of invalidationTriggers) {
    const rec = reconcileReadiness(verified, {
      session: 'wizard-managed',
      environment: 'sandbox',
      credentials: 'saved-cli-sandbox',
      accountScope: 'plat_saas_01',
      access: 'embed',
      client: 'claude',
      configMtime: '1000001',
      envWriteDecision: 'written',
      managedMcpAvailable: true,
      managedMcpConfigured: true,
      ...overrides,
    });
    assert.equal(rec.invalidated, true, name);
    assert.equal(rec.snapshot.cliReachability, 'not-run', name);
    assert.equal(rec.snapshot.cliAuth, 'not-run', name);
    assert.notEqual(rec.snapshot.apiMcp, 'managed-stdio-verified', name);
    assert.equal(rec.invalidateEnvWriteDecision, true, name);
    assert.equal(rec.snapshot.appEnv, 'not-needed', name);
  }

  const missingPriorTime = reconcileReadiness({ ...verified, configMtime: null }, { ...verified, managedMcpAvailable: true });
  assert.equal(missingPriorTime.snapshot.cliAuth, 'not-run');
  assert.equal(missingPriorTime.needsApiMcp, true);

  const existing = reconcileReadiness(verified, {
    session: 'existing-session',
    environment: 'sandbox',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_saas_01',
    access: 'embed',
    client: 'claude',
    configMtime: '1000001',
    envWriteDecision: 'written',
    managedMcpAvailable: false,
  });
  assert.equal(existing.snapshot.session, 'existing-session');
  assert.equal(existing.snapshot.cliReachability, 'not-run');
  assert.equal(existing.snapshot.cliAuth, 'not-run');
  assert.equal(existing.snapshot.apiMcp, 'not-run');
  assert.equal(existing.needsApiMcp, false);
});

test('upfrontSetupPlan reuses cached skills and verified scope offline, stops on conflicts, and combines required network checks into one plan', () => {
  const repo = nextRepo();
  const bundle = loadedBundle();
  const mcp = managedMcpServer('/usr/local/bin/straddle', '/tmp/fake-config.toml', 'sandbox');
  const cli = { kind: 'bundled' as const, dir: '/usr/local/bin', path: '/usr/local/bin/straddle', version: '1.4.0' };

  const coldCombined = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('cold-plan') },
    skills: ['straddle-setup', 'straddle-plan', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: false, reason: 'no cached release' },
    cliStoreResult: fakeCliStore(),
    managedMcpServer: mcp,
  });
  assert.equal(coldCombined.conflicts.length, 0);
  assert.equal(coldCombined.needsConsent, true);
  assert.equal(coldCombined.planOnlyAvailable, true);
  assert.deepEqual(coldCombined.actions.map((a) => a.id), ['download-skills', 'check-cli-sandbox', 'check-managed-mcp']);
  assert.match(coldCombined.actionSummary.join('\n'), /https:\/\/sandbox\.straddle\.com/);
  assert.match(coldCombined.actionSummary.join('\n'), /https:\/\/mcp\.straddle\.com\/mcp/);
  assert.match(coldCombined.separateApprovalsNote, /saving or replacing a CLI key.*writing a project env file/i);

  const store = fakeCliStore();
  const cachedAlreadyVerified = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('cached-plan') },
    skills: ['straddle-setup', 'straddle-plan', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: true, bundle },
    cliStoreResult: store,
    managedMcpServer: mcp,
    previousReadiness: {
      session: 'wizard-managed',
      environment: 'sandbox',
      destination: 'https://sandbox.straddle.com',
      credentials: 'saved-cli-sandbox',
      accountScope: 'plat_saas_01',
      access: 'embed',
      cliReachability: 'passed',
      cliAuth: 'passed',
      apiMcp: 'managed-stdio-verified',
      appEnv: 'not-needed',
      client: 'claude',
      configMtime: String(statSync(store.configPath!, { bigint: true }).mtimeNs),
    },
  });
  assert.equal(cachedAlreadyVerified.skillsSource, 'cached');
  assert.equal(cachedAlreadyVerified.needsConsent, false);
  assert.deepEqual(cachedAlreadyVerified.actions, []);

  const conflictPlan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('conflict-plan'), STRADDLE_API_KEY: 'sk_live_blocked_key_999', STRADDLE_ENVIRONMENT: 'sandbox' },
    skills: ['straddle-setup', 'straddle-plan'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: true, bundle },
    cliStoreResult: fakeCliStore(),
    managedMcpServer: mcp,
  });
  assert.ok(conflictPlan.conflicts.some((c) => c.kind === 'live-key-in-sandbox'));
  assert.equal(conflictPlan.needsConsent, false);
  assert.deepEqual(conflictPlan.actions, []);

  const existingSessionPlan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('existing-plan') },
    skills: ['straddle-setup', 'straddle-plan'],
    client: 'claude',
    mode: 'manual',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: true, bundle },
    cliStoreResult: fakeCliStore(),
    managedMcpServer: mcp,
  });
  assert.equal(existingSessionPlan.session, 'existing-session');
  assert.equal(existingSessionPlan.managedMcp, undefined);
  assert.deepEqual(existingSessionPlan.actions, []);
  assert.equal(existingSessionPlan.reconciled.snapshot.apiMcp, 'not-run');
});

test('a pending key, keyless Setup, Plan, and a saved key without workspace scope never probe the old login', () => {
  const repo = nextRepo();
  const store = fakeCliStore({ runtimeContext: { integrationType: 'saas', actingAccount: 'acct_saved' } });
  const base = {
    repo, env: { HOME: tempDir('scope') }, skills: ['straddle-setup', 'straddle-plan'] as const,
    client: 'claude' as const, mode: 'auto' as const, resolvedBundle: loadedBundle(),
    cliStoreResult: store, managedMcpServer: managedMcpServer('/bin/straddle', store.configPath!, 'sandbox'),
  };
  for (const sandbox of [{ kind: 'setup', access: 'Direct' }, { kind: 'setup' }, { kind: 'plan' }] as const) {
    const plan = upfrontSetupPlan({ ...base, sandbox });
    const source = readinessSource(repo, base.env, 'sandbox', sandbox, process.platform, store);
    assert.equal(source.runtimeContext, undefined);
    assert.deepEqual(plan.conflicts, []);
    assert.equal(plan.credentials, 'none');
    assert.equal(plan.accountScope, 'unknown');
    assert.equal(plan.managedMcp, undefined);
    assert.deepEqual(plan.actions, []);
  }
  const unknown = upfrontSetupPlan({ ...base, cliStoreResult: { ...store, workspace: undefined, runtimeContext: undefined } });
  assert.equal(unknown.credentials, 'saved-cli-sandbox');
  assert.equal(unknown.accountScope, 'unknown');
  assert.deepEqual(unknown.actions, []);
  assert.match(unknown.offlineSummary.join('\n'), /straddle auth login.*straddle setup --type saas.*--type marketplace.*straddle use-account/);
  const prod = upfrontSetupPlan({
    ...base, environment: 'production',
    cliStoreResult: { ...store, workspace: undefined, environmentsConfigured: ['production'] },
  });
  assert.equal(prod.credentials, 'saved-cli-production');
  assert.equal(prod.accountScope, 'acct_saved');
  assert.equal(prod.taskNeedsSandboxChecks, false);
  assert.deepEqual(prod.actions, []);
  const goLive = upfrontSetupPlan({ ...base, skills: ['straddle-go-live'] });
  assert.deepEqual(goLive.actions, []);
});

test('a runtime context conflict blocks all planned network requests, including the skills download', () => {
  const store = fakeCliStore({ runtimeContext: { integrationType: 'marketplace', actingAccount: 'acct_conflict' } });
  const plan = upfrontSetupPlan({
    repo: nextRepo(), env: { HOME: tempDir('conflict') }, skills: ['straddle-setup'], client: 'claude', mode: 'auto',
    cachedBundle: { ok: false, reason: 'no cached release' }, cliStoreResult: store,
    managedMcpServer: managedMcpServer('/bin/straddle', store.configPath!, 'sandbox'),
  });
  assert.equal(plan.accountScope, 'acct_conflict');
  assert.deepEqual(plan.conflicts.map(c => c.kind), ['account-conflict']);
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.needsConsent, false);
});

test('an acting account cannot establish that a legacy saved key belongs to Sandbox', () => {
  const store = fakeCliStore({
    workspace: undefined, environmentsConfigured: [],
    runtimeContext: { integrationType: 'saas', actingAccount: 'acct_saved' },
  });
  const input = {
    repo: nextRepo(), env: {}, skills: ['straddle-setup'] as const, client: 'claude' as const, mode: 'auto' as const,
    cliStoreResult: store, resolvedBundle: loadedBundle(),
  };
  const plan = upfrontSetupPlan(input);
  assert.equal(plan.credentials, 'saved-cli-sandbox');
  assert.equal(plan.accountScope, 'acct_saved');
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.reconciled.snapshot.cliAuth, 'not-run');
  const resumed = upfrontSetupPlan({
    ...input,
    previousReadiness: { ...plan.reconciled.snapshot, cliAuth: 'passed', cliReachability: 'passed', apiMcp: 'managed-stdio-verified' },
  });
  assert.equal(resumed.reconciled.snapshot.cliAuth, 'not-run');
  assert.equal(resumed.reconciled.snapshot.apiMcp, 'not-run');
  assert.deepEqual(resumed.actions, []);
  assert.match(plan.offlineSummary.join('\n'), /cannot confirm.*Sandbox/i);
});

test('rotating the saved key on the same platform invalidates checks and pending consent', async () => {
  const store = fakeCliStore();
  const repo = nextRepo();
  const input = {
    repo, env: {}, client: 'claude' as const, mode: 'auto' as const, skills: ['straddle-setup'] as const,
    cliStoreResult: store, resolvedBundle: loadedBundle(),
    managedMcpServer: managedMcpServer('/bin/straddle', store.configPath!, 'sandbox'),
  };
  const before = upfrontSetupPlan(input);
  const previousReadiness: ReadinessSnapshot = {
    ...before.reconciled.snapshot, cliReachability: 'passed', cliAuth: 'passed', apiMcp: 'managed-stdio-verified',
  };
  assert.deepEqual(upfrontSetupPlan({ ...input, previousReadiness }).actions, []);
  const mismatch = await runUpfrontSetupChecks(before, {
    repo, env: {},
    verifyCli: async () => ({
      reachability: 'passed', authenticated: 'passed', access: 'Embed', workspace: { ...SAAS_WORKSPACE, platform_id: 'plat_other' },
    }),
    verifyMcp: async () => assert.fail('must not verify a different workspace'),
  });
  assert.equal(mismatch.conflict?.kind, 'account-conflict');
  assert.equal(mismatch.snapshot.cliAuth, 'failed');
  assert.equal(mismatch.snapshot.accountScope, 'plat_saas_01');
  utimesSync(store.configPath!, 1, 1);
  const rotated = upfrontSetupPlan({ ...input, previousReadiness, envWriteDecision: 'written' });
  assert.equal(rotated.accountScope, 'plat_saas_01');
  assert.deepEqual(rotated.actions.map(action => action.id), ['check-cli-sandbox', 'check-managed-mcp']);
  assert.equal(rotated.reconciled.invalidateEnvWriteDecision, true);
  const stale = await runUpfrontSetupChecks(before, {
    repo, env: {}, verifyCli: async () => assert.fail('must not use a different key'), verifyMcp: async () => assert.fail('must not use a different key'),
  });
  assert.equal(stale.conflict?.kind, 'account-conflict');
  assert.equal(stale.snapshot.cliAuth, 'not-run');
});

test('runUpfrontSetupChecks enforces reachable vs authenticated, stops on 401/conflict, and records managed-stdio-verified only on clean pass', async () => {
  const repo = nextRepo();
  const bundle = loadedBundle();
  const mcp = managedMcpServer('/usr/local/bin/straddle', '/tmp/fake-config.toml', 'sandbox');
  const cli = { kind: 'bundled' as const, dir: '/usr/local/bin', path: '/usr/local/bin/straddle', version: '1.4.0' };

  const plan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('run-checks') },
    skills: ['straddle-setup', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: true, bundle },
    cliStoreResult: fakeCliStore(),
    managedMcpServer: mcp,
    envWriteDecision: 'written',
  });

  const passed = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async () => ({
      reachability: 'passed',
      authenticated: 'passed',
      access: 'Embed',
      workspace: SAAS_WORKSPACE,
      accountId: 'acct_live_embed_1',
    }),
    verifyMcp: async (_command, _args, _env, opts) => {
      assert.equal(opts?.expectedAccountId, undefined);
      return { status: 'passed', authenticated: 'passed', initialized: true, cleanExit: true, tool: 'straddle_get_account_context' };
    },
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.snapshot.cliReachability, 'passed');
  assert.equal(passed.snapshot.cliAuth, 'passed');
  assert.equal(passed.snapshot.apiMcp, 'managed-stdio-verified');
  assert.equal(passed.snapshot.accountScope, 'plat_saas_01');
  assert.equal(passed.invalidateEnvWriteDecision, false);

  let mcpCalledAfter401 = false;
  const revoked = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async () => ({
      reachability: 'passed',
      authenticated: 'failed',
      conflict: { kind: 'revoked-key', detail: 'HTTP 401 unauthorized', retryable: true },
      detail: 'HTTP 401 unauthorized',
    }),
    verifyMcp: async () => {
      mcpCalledAfter401 = true;
      return { status: 'passed', authenticated: 'passed', initialized: true, cleanExit: true };
    },
  });
  assert.equal(revoked.ok, false);
  assert.equal(mcpCalledAfter401, false);
  assert.equal(revoked.conflict?.kind, 'revoked-key');
  assert.equal(revoked.snapshot.cliReachability, 'passed');
  assert.equal(revoked.snapshot.cliAuth, 'failed');
  assert.equal(revoked.snapshot.apiMcp, 'not-run');
  assert.equal(revoked.snapshot.appEnv, 'not-needed');
  assert.equal(revoked.invalidateEnvWriteDecision, true);

  const mcpFailed = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async () => ({
      reachability: 'passed',
      authenticated: 'passed',
      access: 'Embed',
      workspace: SAAS_WORKSPACE,
    }),
    verifyMcp: async () => ({
      status: 'failed',
      authenticated: 'failed',
      initialized: true,
      cleanExit: true,
      detail: 'MCP read failed',
    }),
  });
  assert.equal(mcpFailed.ok, true);
  assert.equal(mcpFailed.mcpDetail, 'MCP read failed');
  assert.equal(mcpFailed.snapshot.cliReachability, 'passed');
  assert.equal(mcpFailed.snapshot.cliAuth, 'passed');
  assert.equal(mcpFailed.snapshot.apiMcp, 'unavailable');
  assert.ok(mcpFailed.completed.some((line) => /unavailable.*continuing with verified CLI/i.test(line)));
  const retry = upfrontSetupPlan({
    repo, env: {}, skills: ['straddle-setup'], client: 'claude', mode: 'auto', cli, resolvedBundle: bundle,
    cliStoreResult: fakeCliStore({ configPath: plan.cliConfigPath }), previousReadiness: mcpFailed.snapshot, managedMcpServer: mcp,
  });
  assert.equal(retry.reconciled.snapshot.apiMcp, 'unavailable');
  assert.deepEqual(retry.actions.map(action => action.id), ['check-managed-mcp']);
  const configChanged = reconcileReadiness(mcpFailed.snapshot, {
    session: 'wizard-managed',
    environment: 'sandbox',
    credentials: 'saved-cli-sandbox',
    accountScope: mcpFailed.snapshot.accountScope,
    access: mcpFailed.snapshot.access,
    client: 'claude',
    configMtime: '9999999',
    managedMcpAvailable: true,
    managedMcpConfigured: true,
  });
  assert.equal(configChanged.invalidated, true);
  assert.equal(configChanged.snapshot.apiMcp, 'managed-stdio-configured');
  const keyReplaced = reconcileReadiness(mcpFailed.snapshot, {
    session: 'wizard-managed',
    environment: 'sandbox',
    credentials: 'saved-cli-sandbox',
    accountScope: mcpFailed.snapshot.accountScope,
    access: mcpFailed.snapshot.access,
    client: 'claude',
    configMtime: mcpFailed.snapshot.configMtime,
    keyReplaced: true,
    managedMcpAvailable: true,
    managedMcpConfigured: true,
  });
  assert.equal(keyReplaced.invalidated, true);
  assert.equal(keyReplaced.snapshot.apiMcp, 'managed-stdio-configured');

  for (const deniedCase of [
    { name: 'explicit access-denied conflict', res: { status: 'failed' as const, authenticated: 'failed' as const, initialized: true, cleanExit: true, conflict: { kind: 'access-denied' as const, detail: 'HTTP 403 Forbidden', retryable: false }, detail: 'HTTP 403 Forbidden' }, kind: 'access-denied' },
    { name: '403 detail without conflict field', res: { status: 'failed' as const, authenticated: 'failed' as const, initialized: true, cleanExit: true, detail: 'permission denied for account read' }, kind: 'access-denied' },
    { name: '401 revoked key from MCP', res: { status: 'failed' as const, authenticated: 'failed' as const, initialized: true, cleanExit: true, conflict: { kind: 'revoked-key' as const, detail: 'HTTP 401 unauthorized', retryable: true }, detail: 'HTTP 401 unauthorized' }, kind: 'revoked-key' },
    { name: 'wrong environment from MCP', res: { status: 'failed' as const, authenticated: 'failed' as const, initialized: true, cleanExit: true, conflict: { kind: 'env-conflict' as const, detail: 'wrong_environment', retryable: true }, detail: 'wrong_environment' }, kind: 'env-conflict' },
    { name: 'account mismatch from MCP', res: { status: 'failed' as const, authenticated: 'failed' as const, initialized: true, cleanExit: true, conflict: { kind: 'account-conflict' as const, detail: 'account mismatch', retryable: true }, detail: 'account mismatch' }, kind: 'account-conflict' },
  ]) {
    const blockedMcp = await runUpfrontSetupChecks(plan, {
      repo,
      env: {},
      verifyCli: async () => ({ reachability: 'passed', authenticated: 'passed', access: 'Embed', workspace: SAAS_WORKSPACE }),
      verifyMcp: async () => deniedCase.res,
    });
    assert.equal(blockedMcp.ok, false, deniedCase.name);
    assert.equal(blockedMcp.conflict?.kind, deniedCase.kind, deniedCase.name);
    assert.equal(blockedMcp.snapshot.cliReachability, 'not-run', deniedCase.name);
    assert.equal(blockedMcp.snapshot.cliAuth, 'not-run', deniedCase.name);
    assert.equal(blockedMcp.snapshot.apiMcp, 'unavailable', deniedCase.name);
    assert.equal(blockedMcp.snapshot.appEnv, 'not-needed', deniedCase.name);
    assert.equal(blockedMcp.invalidateEnvWriteDecision, true, deniedCase.name);
  }

  const conflictPlan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('run-conflict'), STRADDLE_BASE_URL: 'https://production.straddle.com' },
    skills: ['straddle-setup'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    cachedBundle: { ok: true, bundle },
    cliStoreResult: fakeCliStore(),
    managedMcpServer: mcp,
  });
  let calledOnConflict = false;
  const blocked = await runUpfrontSetupChecks(conflictPlan, {
    repo,
    env: { STRADDLE_BASE_URL: 'https://production.straddle.com' },
    verifyCli: async () => {
      calledOnConflict = true;
      return { reachability: 'passed', authenticated: 'passed' };
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(calledOnConflict, false);
  assert.equal(blocked.conflict?.kind, 'host-conflict');
  assert.equal(blocked.invalidateEnvWriteDecision, true);
});

test('runtimeContext establishes offline acting_account scope without [workspace], reuses on match, and invalidates on account or key change', async () => {
  const repo = nextRepo();
  const bundle = loadedBundle();
  const store = fakeCliStore({
    workspace: undefined,
    runtimeContext: {
      environment: 'https://sandbox.straddle.com',
      integrationType: 'saas',
      actingAccount: 'acct_embedded_42',
    },
  });
  const mcp = managedMcpServer('/usr/local/bin/straddle', store.configPath!, 'sandbox');
  const cli = { kind: 'bundled' as const, dir: '/usr/local/bin', path: '/usr/local/bin/straddle', version: '1.4.0' };

  const source = readinessSource(repo, { HOME: tempDir('rc-source') }, 'sandbox', undefined, process.platform, store);
  assert.equal(source.access, 'embed');
  assert.equal(source.actingAccountId, 'acct_embedded_42');
  assert.equal(source.accountScope, 'acct_embedded_42');

  const plan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('rc-plan') },
    skills: ['straddle-setup', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    cli,
    resolvedBundle: bundle,
    cliStoreResult: store,
    managedMcpServer: mcp,
    envWriteDecision: 'written',
  });
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.access, 'embed');
  assert.equal(plan.accountScope, 'acct_embedded_42');
  assert.deepEqual(plan.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);
  assert.ok(plan.offlineSummary.includes('Sandbox login: saved Straddle CLI login (account acct_embedded_42 · Embed)'));

  let verifiedAccountId: string | undefined;
  const checked = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async (_repo, _env, opts) => {
      verifiedAccountId = opts?.expectedAccountId;
      return { reachability: 'passed', authenticated: 'passed', access: 'Embed', accountId: 'acct_embedded_42' };
    },
    verifyMcp: async (_command, _args, _env, opts) => {
      assert.equal(opts?.expectedAccountId, 'acct_embedded_42');
      return { status: 'passed', authenticated: 'passed', initialized: true, cleanExit: true };
    },
  });
  assert.equal(verifiedAccountId, 'acct_embedded_42');
  assert.equal(checked.ok, true);
  assert.equal(checked.snapshot.accountScope, 'acct_embedded_42');
  assert.equal(checked.snapshot.cliReachability, 'passed');
  assert.equal(checked.snapshot.cliAuth, 'passed');
  assert.equal(checked.snapshot.apiMcp, 'managed-stdio-verified');

  const reused = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('rc-reuse') },
    skills: ['straddle-setup', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    cli,
    resolvedBundle: bundle,
    cliStoreResult: store,
    managedMcpServer: mcp,
    previousReadiness: checked.snapshot,
    envWriteDecision: 'written',
  });
  assert.deepEqual(reused.actions, []);
  assert.equal(reused.reconciled.invalidated, false);

  const switchedAccount = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('rc-switch') },
    skills: ['straddle-setup', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    cli,
    resolvedBundle: bundle,
    cliStoreResult: { ...store, runtimeContext: { ...store.runtimeContext, actingAccount: 'acct_embedded_99' } },
    managedMcpServer: mcp,
    previousReadiness: checked.snapshot,
    envWriteDecision: 'written',
  });
  assert.equal(switchedAccount.accountScope, 'acct_embedded_99');
  assert.equal(switchedAccount.reconciled.invalidated, true);
  assert.ok(switchedAccount.reconciled.invalidatedReasons.includes('account-scope-changed'));
  assert.equal(switchedAccount.reconciled.invalidateEnvWriteDecision, true);
  assert.deepEqual(switchedAccount.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);

  utimesSync(store.configPath!, 2, 2);
  const rotatedKey = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('rc-rotate') },
    skills: ['straddle-setup', 'straddle-integrate'],
    client: 'claude',
    mode: 'auto',
    cli,
    resolvedBundle: bundle,
    cliStoreResult: store,
    managedMcpServer: mcp,
    previousReadiness: checked.snapshot,
    envWriteDecision: 'written',
  });
  assert.equal(rotatedKey.accountScope, 'acct_embedded_42');
  assert.equal(rotatedKey.reconciled.invalidated, true);
  assert.ok(rotatedKey.reconciled.invalidatedReasons.includes('config-changed'));
  assert.equal(rotatedKey.reconciled.invalidateEnvWriteDecision, true);
  assert.deepEqual(rotatedKey.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);
});

test('when both [workspace] platform_id and runtimeContext acting_account are set, acting_account wins without false scopeChanged and missing live account skips MCP', async () => {
  const repo = nextRepo();
  const bundle = loadedBundle();
  const store = fakeCliStore({
    workspace: SAAS_WORKSPACE,
    runtimeContext: {
      environment: 'https://sandbox.straddle.com',
      integrationType: 'saas',
      actingAccount: 'acct_embedded_77',
    },
  });
  const mcp = managedMcpServer('/usr/local/bin/straddle', store.configPath!, 'sandbox');
  const cli = { kind: 'bundled' as const, dir: '/usr/local/bin', path: '/usr/local/bin/straddle', version: '1.4.0' };

  const plan = upfrontSetupPlan({
    repo,
    env: { HOME: tempDir('both-scope') },
    skills: ['straddle-setup'],
    client: 'claude',
    mode: 'auto',
    sandbox: { kind: 'saved', access: 'Embed', workspace: SAAS_WORKSPACE },
    cli,
    resolvedBundle: bundle,
    cliStoreResult: store,
    managedMcpServer: mcp,
  });
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.accountScope, 'acct_embedded_77');
  assert.match(plan.offlineSummary.join('\n'), /SaaS Co · SaaS · account acct_embedded_77/);
  assert.deepEqual(plan.actions.map((a) => a.id), ['check-cli-sandbox', 'check-managed-mcp']);

  const passed = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async (_repo, _env, opts) => {
      assert.equal(opts?.expectedAccountId, 'acct_embedded_77');
      return { reachability: 'passed', authenticated: 'passed', access: 'Embed', workspace: SAAS_WORKSPACE, accountId: 'acct_embedded_77' };
    },
    verifyMcp: async (_command, _args, _env, opts) => {
      assert.equal(opts?.expectedAccountId, 'acct_embedded_77');
      return { status: 'passed', authenticated: 'passed', initialized: true, cleanExit: true };
    },
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.conflict, undefined);
  assert.equal(passed.snapshot.accountScope, 'acct_embedded_77');
  assert.equal(passed.snapshot.cliAuth, 'passed');
  assert.equal(passed.snapshot.apiMcp, 'managed-stdio-verified');

  let mcpCalledOnMissing = false;
  const missing = await runUpfrontSetupChecks(plan, {
    repo,
    env: {},
    verifyCli: async () => ({
      reachability: 'passed',
      authenticated: 'failed',
      access: 'Embed',
      workspace: SAAS_WORKSPACE,
      conflict: { kind: 'account-conflict', detail: 'Could not verify account scope (acct_embedded_77) for the active login.', retryable: true },
      detail: 'Could not verify account scope (acct_embedded_77) for the active login.',
    }),
    verifyMcp: async () => {
      mcpCalledOnMissing = true;
      return { status: 'passed', authenticated: 'passed', initialized: true, cleanExit: true };
    },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.conflict?.kind, 'account-conflict');
  assert.equal(missing.snapshot.apiMcp, 'not-run');
  assert.equal(mcpCalledOnMissing, false);
});
