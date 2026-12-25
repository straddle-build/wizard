import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOGIN_COMMAND } from '../src/clients.ts';
import { straddleConfiguration } from '../src/configuration.ts';
import type { ObservedEvent } from '../src/events.ts';
import type { SkillName } from '../src/programs.ts';
import type { StepProgress } from '../src/progress.ts';
import { newReceipt, type Receipt } from '../src/receipt.ts';
import { buildStopRecoveryView, diagnoseStop, formatStopRecoveryLines, type StopRecovery } from '../src/recovery.ts';

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  const base = newReceipt({ repo: '/tmp/example-app', program: 'integration', pid: process.pid });
  return {
    ...base,
    client: 'claude',
    mode: 'auto',
    state: 'blocked',
    stateReason: 'setup blocked',
    context: {
      language: { value: 'TypeScript', source: 'detected' },
      framework: { value: 'Next.js', source: 'detected' },
      choices: {
        products: 'charges',
        integrationType: 'direct',
        sdk: 'TypeScript',
        notificationPath: 'webhook endpoint',
      },
    },
    ...overrides,
  };
}

function makeStep(skill: SkillName, opts: Partial<StepProgress> = {}): StepProgress {
  return {
    skill,
    record: { done: Boolean(opts.finished), detail: opts.finished ? 'Status: complete' : 'not written yet' },
    entered: 0,
    total: 5,
    reported: undefined,
    done: Boolean(opts.finished),
    finished: Boolean(opts.finished),
    skipped: false,
    ...opts,
  };
}

function integrationSteps(
  finishedCount: number,
  overrides: Partial<Record<SkillName, Partial<StepProgress>>> = {},
): StepProgress[] {
  const order: SkillName[] = ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
  return order.map((skill, idx) => makeStep(skill, {
    finished: idx < finishedCount,
    done: idx < finishedCount,
    ...overrides[skill],
  }));
}

test('diagnoseStop separates 401 expired Sandbox CLI auth from 403 forbidden permissions', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'straddle-setup blocked' });
  const items = integrationSteps(0, {
    'straddle-setup': { record: { done: false, detail: 'Status: blocked (Authenticated request failed)' } },
  });

  const setup401 = [
    '# Straddle Setup report',
    '',
    'Status: blocked (Authenticated request failed)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (saved CLI credentials), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| API key | present (saved CLI credentials), not verified | straddle auth status |',
    '| Environment | https://sandbox.straddle.com, explicitly selected (env var) | printenv |',
    '| Authenticated request (CLI) | failed (401 expired token) | straddle accounts list |',
    '| API MCP authenticated | not run (declined) | |',
  ].join('\n');

  const rec401 = diagnoseStop({
    receipt,
    items,
    setupReportText: setup401,
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
  });

  assert.equal(rec401.kind, 'sandbox-auth');
  assert.equal(rec401.step, 'straddle-setup');
  assert.equal(rec401.canReconnectSandbox, true);
  assert.equal(rec401.canRetryStep, true);
  assert.ok(rec401.signInTarget?.includes('Straddle Sandbox'));
  assert.match(rec401.signInReason ?? '', /expired|authentication/i);
  assert.match(rec401.headline, /expired|unauthorized/i);
  assert.ok(rec401.keptAnswers.some((a) => a.includes('Products: charges')));
  assert.ok(rec401.keptAnswers.some((a) => a.includes('SDK: TypeScript')));
  assert.ok(rec401.recheckItems.some((item) => item.includes('Authenticated request (CLI)')));
  assert.equal(
    rec401.permissionNote,
    'Retrying resumes from this step without repeating the interview. It never counts as approving a plan, permission to edit files, or permission for any Sandbox write.',
  );
  assert.ok(rec401.plainContinueHint.includes('straddle wizard resume'));

  const rec403 = diagnoseStop({
    receipt,
    items,
    setupReportText: setup401.replace('failed (401 expired token)', 'failed (403 forbidden)'),
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
  });

  assert.equal(rec403.kind, 'sandbox-auth');
  assert.equal(rec403.canReconnectSandbox, true);
  assert.equal(rec403.canRetryStep, true);
  assert.match(rec403.headline, /403/);
  assert.match(rec403.summary, /403/);
  assert.match(rec403.action, /permissions|account/i);
  assert.ok(rec403.signInTarget && rec403.signInReason);
  const combined403 = [rec403.headline, rec403.summary, rec403.action, rec403.signInTarget, rec403.signInReason].join(' ');
  assert.doesNotMatch(combined403, /expired/i);

  const recMissing = diagnoseStop({
    receipt,
    items,
    setupReportText: [
      '# Straddle Setup report',
      '',
      'Status: blocked (Docs MCP not registered, no API key)',
      'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
      'Setup result: blocked',
    ].join('\n'),
  });
  assert.equal(recMissing.kind, 'sandbox-auth');
  assert.equal(recMissing.canReconnectSandbox, true);
  assert.match(recMissing.headline, /sign-in needed/i);
});

test('diagnoseStop distinguishes 401 vs 403 and managed stdio MCP vs remote agent OAuth', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'straddle-setup blocked' });
  const items = integrationSteps(0);
  const report = (mcpResult: string) => [
    '# Straddle Setup report',
    '',
    'Status: blocked (API MCP authenticated failed)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| API key | present (env var), not verified | env |',
    '| Environment | https://sandbox.straddle.com, explicitly selected (env var) | env |',
    '| Authenticated request (CLI) | passed | straddle accounts list |',
    `| API MCP authenticated | ${mcpResult} | straddle_get_account_context |`,
  ].join('\n');

  const remote401 = diagnoseStop({ receipt, items, setupReportText: report('failed (401 expired)') });
  assert.equal(remote401.kind, 'mcp-oauth');
  assert.equal(remote401.canReconnectSandbox, false);
  assert.equal(remote401.canRetryStep, true);
  assert.match(remote401.signInTarget ?? '', /straddle-api MCP OAuth/i);
  assert.match(remote401.action, /sign back in.*straddle-api.*coding agent.*retry Setup/i);
  assert.match(remote401.summary, /expired|authenticate/i);

  const remote403 = diagnoseStop({ receipt, items, setupReportText: report('failed (403 forbidden)') });
  assert.equal(remote403.kind, 'mcp-oauth');
  assert.equal(remote403.canReconnectSandbox, false);
  assert.equal(remote403.canRetryStep, true);
  assert.match(remote403.headline, /403/);
  assert.match(remote403.action, /permissions|account/i);
  const combined403 = [remote403.headline, remote403.summary, remote403.action, remote403.signInTarget, remote403.signInReason].join(' ');
  assert.doesNotMatch(combined403, /expired/i);

  for (const remote of [remote401, remote403]) {
    assert.doesNotMatch(formatStopRecoveryLines(remote, 'workspace').join('\n'), /straddle auth login|reconnect Sandbox/i);
    assert.doesNotMatch(formatStopRecoveryLines(remote, 'plain').join('\n'), /straddle auth login|reconnect Sandbox/i);
  }

  for (const code of [401, 403]) {
    const managed = diagnoseStop({
      receipt,
      items,
      managedMcp: true,
      setupReportText: report(`failed (HTTP ${code})`),
    });
    assert.equal(managed.kind, 'mcp-oauth');
    assert.equal(managed.canReconnectSandbox, true);
    assert.match(managed.action, /straddle auth login.*straddle mcp stdio/);
  }
});

test('optional, declined, skipped, and not-run checks never prompt sign-in in tables, Status headers, or Blocking bullets', () => {
  const receipt = makeReceipt();
  const items = integrationSteps(0);
  const cases = [
    'Status: blocked (Docs MCP not registered)\n## Next actions\n- Sign in to optional API MCP.',
    'Status: blocked (Docs MCP not registered, API MCP authenticated: declined)',
    'Status: blocked (Docs MCP not registered, API MCP authenticated failed (401, not required))',
    'Status: blocked (Docs MCP not registered)\n## Blocking\n- API MCP authenticated: skipped (OAuth expired)',
    'Status: blocked (Docs MCP not registered)\n## Blocking\n- straddle-api OAuth: not applicable',
    ...[
      '| API MCP authenticated | failed (401, optional) | account context |',
      '| API MCP authenticated | failed (401) | developer declined |',
      '| API MCP authenticated | failed (OAuth) | not run |',
      '| API MCP authenticated (optional) | failed (401) | account context |',
    ].map((row) => `Status: blocked (Docs MCP not registered, API MCP authenticated failed: OAuth)\n\n| Check | Result | Evidence |\n| --- | --- | --- |\n${row}`),
  ];

  for (const setupReportText of cases) {
    const recovery = diagnoseStop({ receipt, items, setupReportText });
    assert.equal(recovery.kind, 'step-blocked', setupReportText);
    assert.match(recovery.summary, /Docs MCP/i);
    assert.equal(recovery.signInTarget, undefined);
    assert.equal(recovery.canReconnectSandbox, false);
    assert.match(recovery.action, /Fix the blocking checks in straddle-setup\.md/);
  }
});

test('429, 5xx, rate-limit, network, and unknown failures never classify as auth errors', () => {
  const receipt = makeReceipt();
  const items = integrationSteps(0);
  const nonAuthFailures = [
    'HTTP 429',
    'OAuth 503',
    'OAuth, HTTP 429',
    'OAuth rate-limited',
    'too many requests',
    'OAuth HTTP 404',
    '503 service unavailable',
    'ECONNREFUSED',
    'timed out',
    'unknown error',
    'unknown OAuth error',
  ];

  for (const failure of nonAuthFailures) {
    for (const check of ['Authenticated request (CLI)', 'API MCP authenticated']) {
      const setupReportText = `Status: blocked (${check} failed)\n\n| Check | Result |\n| --- | --- |\n| ${check} | failed (${failure}) |`;
      const recovery = diagnoseStop({ receipt, items, setupReportText });
      assert.equal(recovery.kind, 'step-blocked', setupReportText);
      assert.ok(recovery.summary.includes(failure), setupReportText);
      assert.equal(recovery.signInTarget, undefined);
      assert.equal(recovery.canReconnectSandbox, false);
    }

    const condensed = `Status: blocked (API MCP authenticated failed (${failure}))`;
    const condensedRecovery = diagnoseStop({ receipt, items, setupReportText: condensed });
    assert.equal(condensedRecovery.kind, 'step-blocked', condensed);
    assert.equal(condensedRecovery.signInTarget, undefined);
    assert.equal(condensedRecovery.canReconnectSandbox, false);
  }

  const condensedAuth = diagnoseStop({
    receipt,
    items,
    setupReportText: 'Status: blocked (API MCP authenticated failed (401))',
  });
  assert.equal(condensedAuth.kind, 'mcp-oauth');
});

test('never prompts sign-in for environment conflicts, Docs MCP, ready_with_warnings, Manual mode, or Plan without credentials', () => {
  const items = integrationSteps(0);

  const envBlocked = [
    '# Straddle Setup report',
    '',
    'Status: blocked (environment not explicitly selected)',
    'Environment: https://sandbox.straddle.com, resolved default only',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Environment | https://sandbox.straddle.com, resolved default only (configuration failure) | printenv |',
    '| Authenticated request (CLI) | not run (prerequisite failed: environment) | straddle accounts list |',
    '| API MCP authenticated | not run (declined) | straddle_get_account_context |',
  ].join('\n');
  const recEnv = diagnoseStop({ receipt: makeReceipt(), items, setupReportText: envBlocked });
  assert.equal(recEnv.kind, 'config');
  assert.equal(recEnv.canReconnectSandbox, false);
  assert.equal(recEnv.signInTarget, undefined);
  assert.equal(recEnv.signInReason, undefined);
  assert.match(recEnv.action, /STRADDLE_ENVIRONMENT=sandbox/);
  assert.equal(recEnv.canRetryStep, false);
  assert.match(recEnv.action, /resume` again/);

  const docsMissing = [
    '# Straddle Setup report',
    '',
    'Status: blocked (Docs MCP not registered)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Docs MCP | not registered | mcp list |',
    '| API MCP authenticated | not run (optional) | |',
  ].join('\n');
  const recDocs = diagnoseStop({ receipt: makeReceipt(), items, setupReportText: docsMissing });
  assert.equal(recDocs.kind, 'step-blocked');
  assert.equal(recDocs.canReconnectSandbox, false);
  assert.equal(recDocs.signInTarget, undefined);

  const readyWithWarnings = [
    '# Straddle Setup report',
    '',
    'Status: complete',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (env var), not verified',
    'Setup result: ready_with_warnings',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Docs MCP | warning: exposes execution tools | |',
    '| API MCP authenticated | not run (skipped) | |',
  ].join('\n');
  const recWarnings = diagnoseStop({
    receipt: makeReceipt({ state: 'aborted', stateReason: 'exited early' }),
    items: integrationSteps(1),
    setupReportText: readyWithWarnings,
  });
  assert.equal(recWarnings.kind, 'aborted');
  assert.equal(recWarnings.canReconnectSandbox, false);
  assert.equal(recWarnings.signInTarget, undefined);

  const recManual = diagnoseStop({
    receipt: makeReceipt({
      mode: 'manual',
      client: 'claude',
      state: 'blocked',
      stateReason: 'Claude Code not logged in; run claude auth login',
    }),
    items,
    setupReportText: docsMissing,
  });
  assert.notEqual(recManual.kind, 'agent-auth');
  assert.equal(recManual.signInTarget, undefined);
});

test('Plan-only mode retries Plan without inspecting deferred Setup credentials', () => {
  const missingKeySetup = [
    '# Straddle Setup report',
    '',
    'Status: blocked (no API key)',
    'API key present: no',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| API key | missing (configuration failure) | env |',
    '| Authenticated request (CLI) | failed (401 unauthorized) | straddle accounts list |',
  ].join('\n');

  const blockedPlan = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Plan blocked' }),
    items: integrationSteps(0),
    sandbox: { kind: 'plan' },
    config: straddleConfiguration({}),
    setupReportText: missingKeySetup,
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
  });
  assert.equal(blockedPlan.step, 'straddle-plan');
  assert.equal(blockedPlan.kind, 'step-blocked');
  assert.equal(blockedPlan.canReconnectSandbox, false);
  assert.equal(blockedPlan.signInTarget, undefined);
  assert.match(blockedPlan.action, /retry Plan/i);
  assert.match(blockedPlan.plainContinueHint, /`straddle wizard plan` to retry Plan/);
  assert.doesNotMatch(formatStopRecoveryLines(blockedPlan, 'workspace').join('\n'), /Setup|straddle auth login/i);

  const interruptedPlan = diagnoseStop({
    receipt: makeReceipt({
      state: 'aborted',
      stateReason: 'agent exited',
      sessions: [{
        client: 'claude',
        sessionId: null,
        skills: ['straddle-setup'],
        startedAt: '2026-12-18T00:00:00Z',
        endedAt: '2026-12-18T00:01:00Z',
        exit: { code: 1, signal: null },
        changedFiles: [],
        evidenceLimits: [],
        checklist: [],
      }],
    }),
    items: integrationSteps(0),
    sandbox: { kind: 'plan' },
    config: straddleConfiguration({ STRADDLE_API_KEY: 'sk_live_fixture_key' }),
    setupReportText: 'Status: blocked (live key)\n## Next actions\n- Sign in to Sandbox.',
  });
  assert.equal(interruptedPlan.kind, 'aborted');
  assert.equal(interruptedPlan.step, 'straddle-plan');
  assert.equal(interruptedPlan.canRetryStep, true);
  assert.equal(interruptedPlan.canReconnectSandbox, false);
  assert.deepEqual(interruptedPlan.recheckItems, ['Plan step']);
  assert.match(interruptedPlan.plainContinueHint, / plan` to retry Plan/);
  assert.doesNotMatch(formatStopRecoveryLines(interruptedPlan, 'plain').join('\n'), /Setup|Sign in to Sandbox|live key/i);
});

test('diagnoseStop classifies Auto-mode coding agent CLI sign-out with exact LOGIN_COMMAND and manual fallback', () => {
  const receipt = makeReceipt({
    mode: 'auto',
    client: 'codex',
    state: 'blocked',
    stateReason: 'Codex is not logged in (loggedIn === false)',
  });
  const rec = diagnoseStop({ receipt, items: integrationSteps(0) });
  assert.equal(rec.kind, 'agent-auth');
  assert.equal(rec.canReconnectSandbox, false);
  assert.equal(rec.canRetryStep, true);
  assert.ok(rec.signInTarget?.includes(LOGIN_COMMAND.codex));
  assert.ok(rec.action.includes(LOGIN_COMMAND.codex));
  assert.match(rec.action, /--mode manual/);
  assert.match(rec.signInReason ?? '', /Auto mode/i);

  const sandboxReason = diagnoseStop({
    receipt: makeReceipt({
      mode: 'auto',
      client: 'claude',
      state: 'blocked',
      stateReason: 'Sign in with straddle auth login for Sandbox',
    }),
    items: integrationSteps(0),
  });
  assert.notEqual(sandboxReason.kind, 'agent-auth');
});

test('a current shell error takes precedence over a stale Setup report and requires a new process', () => {
  const env = { STRADDLE_API_KEY: 'sk_test_bad key', STRADDLE_WIZARD_COMMAND: 'straddle wizard' };
  const recovery = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'configuration error' }),
    items: integrationSteps(0),
    env,
    config: straddleConfiguration(env),
    setupReportText: 'Status: blocked (API MCP authenticated failed (401))',
  });
  assert.equal(recovery.kind, 'config');
  assert.equal(recovery.canRetryStep, false);
  assert.equal(recovery.canReconnectSandbox, false);
  assert.match(recovery.action, /Set STRADDLE_API_KEY.*run `straddle wizard resume` again/);
  assert.doesNotMatch(formatStopRecoveryLines(recovery, 'workspace').join('\n'), /Sign in to:|In this workspace:/);
});

test('a missing Sandbox key allows reconnect only without conflicting shell settings', () => {
  const receipt = makeReceipt({ stateReason: 'configuration error' });
  const items = integrationSteps(2);
  const missing = diagnoseStop({ receipt, items, config: straddleConfiguration({}) });
  assert.equal(missing.kind, 'sandbox-auth');
  assert.equal(missing.canReconnectSandbox, true);
  assert.equal(missing.canRetryStep, true);

  for (const env of [{ STRADDLE_ENVIRONMENT: 'Production' }, { STRADDLE_BASE_URL: 'http://localhost:8000' }]) {
    const conflict = diagnoseStop({ receipt, items, env, environment: 'sandbox', config: straddleConfiguration(env) });
    assert.equal(conflict.kind, 'config');
    assert.equal(conflict.canReconnectSandbox, false);
    assert.equal(conflict.canRetryStep, false);
    assert.match(conflict.action, /STRADDLE_ENVIRONMENT=sandbox.*resume` again/);
  }
});

test('the business model in the plan takes precedence over the saved Direct answer', () => {
  const receipt = makeReceipt({ stateReason: 'The business model no longer matches the Sandbox key.' });
  const items = integrationSteps(2);
  const mismatch = diagnoseStop({
    receipt, items, planIntegrationType: 'marketplace', sandbox: { kind: 'connected', access: 'Direct' },
  });
  assert.equal(mismatch.kind, 'config');
  assert.equal(mismatch.canReconnectSandbox, true);
  assert.match(mismatch.summary, /Direct.*marketplace.*plan/i);
  assert.match(mismatch.action, /Embed Sandbox key/);

  const matching = diagnoseStop({
    receipt, items, planIntegrationType: 'marketplace', sandbox: { kind: 'connected', access: 'Embed' },
  });
  assert.equal(matching.canReconnectSandbox, false);
});

test('diagnoseStop handles Sandbox config conflicts, live keys, business model mismatch, and malformed keys', () => {
  const hostConflict = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'configuration error' }),
    items: integrationSteps(2),
    config: straddleConfiguration({
      STRADDLE_API_KEY: 'sk_test_fixture_key',
      STRADDLE_ENVIRONMENT: 'sandbox',
      STRADDLE_BASE_URL: 'https://production.straddle.com',
    }),
  });
  assert.equal(hostConflict.kind, 'config');
  assert.equal(hostConflict.canReconnectSandbox, false);
  assert.equal(hostConflict.canRetryStep, false);
  assert.equal(hostConflict.signInTarget, undefined);
  assert.match(hostConflict.action, /STRADDLE_BASE_URL/);

  const liveKey = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'configuration error' }),
    items: integrationSteps(2),
    config: straddleConfiguration({
      STRADDLE_API_KEY: 'sk_live_fixture_key',
      STRADDLE_ENVIRONMENT: 'sandbox',
    }),
  });
  assert.equal(liveKey.kind, 'config');
  assert.equal(liveKey.canReconnectSandbox, false);
  assert.equal(liveKey.canRetryStep, false);
  assert.match(liveKey.action, /Unset.*STRADDLE_API_KEY.*resume` again/);
  assert.equal(liveKey.signInTarget, undefined);
  assert.match(liveKey.headline, /Live API key/i);

  const mismatch = diagnoseStop({
    receipt: makeReceipt({
      state: 'blocked',
      stateReason: 'business model mismatch with Sandbox access',
      context: {
        language: { value: 'TypeScript', source: 'detected' },
        framework: { value: 'Next.js', source: 'detected' },
        choices: {
          products: 'charges',
          integrationType: 'marketplace',
          sdk: 'TypeScript',
          notificationPath: 'webhook endpoint',
        },
      },
    }),
    items: integrationSteps(2),
    sandbox: { kind: 'connected', access: 'Direct' },
  });
  assert.equal(mismatch.kind, 'config');
  assert.equal(mismatch.canReconnectSandbox, true);
  assert.match(mismatch.summary, /Direct.*marketplace/i);

  for (const environment of ['sandbox', 'production'] as const) {
    const production = environment === 'production';
    const config = straddleConfiguration({
      STRADDLE_API_KEY: production ? 'sk_live_invalid\nkey' : 'sk_test_invalid key',
      STRADDLE_ENVIRONMENT: environment,
    }, undefined, environment);
    const recovery = diagnoseStop({
      receipt: makeReceipt({ stateReason: 'configuration error' }),
      items: integrationSteps(production ? 4 : 2),
      environment,
      config,
    });
    assert.equal(recovery.kind, 'config');
    assert.ok(recovery.action.includes(`Set STRADDLE_API_KEY to one ${production ? 'Production' : 'Sandbox'} key without spaces or line breaks`));
    assert.doesNotMatch(formatStopRecoveryLines(recovery, 'plain').join('\n'), /STRADDLE_BASE_URL|STRADDLE_ENVIRONMENT|sk_live_|sk_test_/);
    assert.equal(recovery.canReconnectSandbox, false);
    assert.equal(recovery.canRetryStep, false);
  }
});

test('Production runs never prompt Sandbox sign-in or offer Sandbox reconnect', () => {
  const auditReceipt = makeReceipt({
    program: 'audit',
    state: 'blocked',
    stateReason: 'configuration error',
    sessions: [{
      client: 'claude',
      sessionId: null,
      skills: ['straddle-audit'],
      startedAt: '2026-12-18T00:00:00Z',
      endedAt: '2026-12-18T00:01:00Z',
      exit: { code: 1, signal: null },
      changedFiles: [],
      evidenceLimits: [],
      checklist: [],
    }],
  });
  const auditItems = [makeStep('straddle-audit', { finished: false, done: false })];

  const missingProd = diagnoseStop({
    receipt: auditReceipt,
    items: auditItems,
    environment: 'production',
    config: straddleConfiguration({}, undefined, 'production'),
    setupReportText: 'Status: blocked (no API key)\nAPI key present: no\nSetup result: blocked\n',
  });
  assert.equal(missingProd.kind, 'config');
  assert.equal(missingProd.canReconnectSandbox, false);
  assert.equal(missingProd.signInTarget, undefined);
  assert.match(missingProd.action, /Production/);
  assert.doesNotMatch(formatStopRecoveryLines(missingProd, 'plain').join('\n'), /Sign in to Straddle Sandbox|straddle auth login\b/i);

  const sandboxKeyInProd = diagnoseStop({
    receipt: auditReceipt,
    items: auditItems,
    environment: 'production',
    config: straddleConfiguration({ STRADDLE_API_KEY: 'sk_test_fixture_key' }, undefined, 'production'),
  });
  assert.equal(sandboxKeyInProd.kind, 'config');
  assert.equal(sandboxKeyInProd.canReconnectSandbox, false);
  assert.match(sandboxKeyInProd.headline, /Sandbox API key used in Production/);
  assert.doesNotMatch(sandboxKeyInProd.action, /straddle auth login\b/i);

  const hostConflictInProd = diagnoseStop({
    receipt: auditReceipt,
    items: auditItems,
    environment: 'production',
    config: straddleConfiguration({
      STRADDLE_API_KEY: 'sk_live_fixture_key',
      STRADDLE_ENVIRONMENT: 'production',
      STRADDLE_BASE_URL: 'https://sandbox.straddle.com',
    }, undefined, 'production'),
  });
  assert.equal(hostConflictInProd.kind, 'config');
  assert.equal(hostConflictInProd.canReconnectSandbox, false);
  assert.match(hostConflictInProd.action, /https:\/\/production\.straddle\.com/);
  assert.match(hostConflictInProd.action, /STRADDLE_ENVIRONMENT=production/);

  for (const stop of [missingProd, sandboxKeyInProd, hostConflictInProd]) {
    assert.equal(stop.canRetryStep, false);
    assert.match(stop.action, /resume` again/);
  }
});

test('diagnoseStop classifies unapproved and modified plans with Plan approval hash check in recheckItems', () => {
  const draftItems = integrationSteps(1, {
    'straddle-plan': {
      finished: false,
      done: false,
      record: { done: false, detail: 'Plan state: Draft' },
    },
  });
  const recDraft = diagnoseStop({
    receipt: makeReceipt({ state: 'ready', stateReason: 'waiting on plan approval' }),
    items: draftItems,
  });
  assert.equal(recDraft.kind, 'plan-approval');
  assert.equal(recDraft.canReconnectSandbox, false);
  assert.equal(recDraft.canRetryStep, true);
  assert.ok(recDraft.recheckItems.includes('Plan approval hash check'));
  assert.ok(recDraft.recheckItems.includes('Plan'));

  const modifiedItems = integrationSteps(1, {
    'straddle-plan': {
      finished: false,
      done: false,
      record: { done: false, detail: 'the plan changed after you approved it' },
    },
  });
  const recModified = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'plan modified' }),
    items: modifiedItems,
  });
  assert.equal(recModified.kind, 'plan-approval');
  assert.match(recModified.headline, /changed after approval/i);
  assert.ok(recModified.recheckItems.includes('Plan approval hash check'));

  const integrateBlockedOnPlan = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'integrate blocked' }),
    items: integrationSteps(2),
    integrationReportText: '# Straddle integration report\n\nStatus: blocked (plan not approved)\nPlan hash: plan not approved\n',
  });
  assert.equal(integrateBlockedOnPlan.kind, 'plan-approval');
  assert.ok(integrateBlockedOnPlan.recheckItems.includes('Integrate'));
});

test('stale reports for an earlier approved plan require rerunning the step, not reapproving the plan', () => {
  for (const [step, finished] of [['straddle-integrate', 2], ['straddle-test', 3]] as const) {
    const detail = 'Status: complete, but for an earlier version of straddle-integration-plan.md';
    const recovery = diagnoseStop({
      receipt: makeReceipt({ stateReason: detail }),
      items: integrationSteps(finished, { [step]: { record: { done: false, detail } } }),
      integrationReportText: 'Status: complete',
      testEvidenceText: 'Status: complete',
    });
    assert.equal(recovery.kind, 'step-blocked');
    assert.equal(recovery.step, step);
    assert.equal(recovery.canRetryStep, true);
    assert.doesNotMatch(recovery.action, /approve/i);
  }
});

test('pre-launch blockers take precedence over aborts from the previous session', () => {
  const stateReason = 'Integrate needs straddle-integration-plan.md';
  for (const reason of ['Earlier agent stopped', 'Claude Code signed out']) {
    const recovery = diagnoseStop({
      receipt: makeReceipt({ stateReason }),
      items: integrationSteps(2),
      events: [{
        kind: 'marker', at: '2026-12-18T00:00:00Z', key: 'previous',
        marker: { kind: 'abort', skill: 'straddle-integrate', reason },
      }],
    });
    assert.equal(recovery.summary, stateReason);
    assert.equal(recovery.signInTarget, undefined);
  }
});

test('diagnoseStop distinguishes Test evidence MCP vs Sandbox CLI auth and treats 5xx/429 as non-auth blockers', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'test blocked' });
  const items = integrationSteps(3);
  const makeEvidence = (authResult: string, operation = 'GET /v1/accounts') => [
    '# Straddle test evidence',
    '',
    'Status: blocked (authenticated read failed)',
    'Latest run: r1',
    '',
    '## Run r1, 2026-12-18',
    '- Status: blocked',
    '- Environment: sandbox, https://sandbox.straddle.com',
    '',
    '### Discovery and authenticated execution',
    '| Check | Result |',
    '| --- | --- |',
    '| API MCP discovery (search) | passed |',
    `| Authenticated read (${operation}) | ${authResult} |`,
  ].join('\n');

  const noRoute = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence('not run: no permitted route (Straddle SDK)') });
  assert.match(noRoute.headline, /No permitted route for Test/);
  assert.match(noRoute.action, /install.*Straddle SDK.*retry Test/i);
  assert.ok(noRoute.recheckItems.some(item => item.includes('straddle-test-evidence.md')));
  assert.equal(noRoute.signInTarget, undefined);

  const cli401 = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence('failed (401 unauthorized)', 'Sandbox CLI') });
  assert.equal(cli401.kind, 'sandbox-auth');
  assert.equal(cli401.canReconnectSandbox, true);
  assert.match(cli401.action, /straddle auth login/);

  const cli403 = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence('failed (403 forbidden)') });
  assert.equal(cli403.kind, 'sandbox-auth');
  assert.equal(cli403.canReconnectSandbox, true);
  assert.match(cli403.headline, /403/);
  const combined403 = [cli403.headline, cli403.summary, cli403.action, cli403.signInTarget, cli403.signInReason].join(' ');
  assert.doesNotMatch(combined403, /expired/i);

  const mcpEvidenceColumn = [
    'Status: blocked (authenticated read failed)',
    'Latest run: r1',
    '## Run r1, 2026-12-18',
    '### Discovery and authenticated execution',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated read (GET /v1/accounts) | failed (401) | straddle-api |',
  ].join('\n');

  for (const testEvidenceText of [makeEvidence('failed (401)', 'straddle-api'), makeEvidence('failed (MCP HTTP 403)'), mcpEvidenceColumn]) {
    const remote = diagnoseStop({ receipt, items, testEvidenceText });
    assert.equal(remote.kind, 'mcp-oauth');
    assert.equal(remote.canReconnectSandbox, false);
    assert.match(remote.action, /straddle-api.*coding agent.*retry Test/i);
    assert.ok(remote.recheckItems.some((item) => item.includes('straddle-test-evidence.md')));
    assert.doesNotMatch(formatStopRecoveryLines(remote, 'plain').join('\n'), /straddle auth login|straddle-setup\.md/);

    const managed = diagnoseStop({ receipt, items, testEvidenceText, managedMcp: true });
    assert.equal(managed.kind, 'mcp-oauth');
    assert.equal(managed.canReconnectSandbox, true);
    assert.match(managed.action, /straddle auth login.*retry Test/i);
  }

  for (const transient of ['failed (HTTP 429)', 'failed (503 service unavailable)']) {
    const nonAuth = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence(transient, 'straddle-api') });
    assert.equal(nonAuth.kind, 'step-blocked', transient);
    assert.equal(nonAuth.canReconnectSandbox, false);
    assert.equal(nonAuth.signInTarget, undefined);
  }
});

test('Test lists only required Sandbox scenarios, including those not run yet', () => {
  const recovery = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Test incomplete' }),
    items: integrationSteps(3),
    testEvidenceText: [
      'Status: partial',
      '### Sandbox scenarios',
      '| Scenario | Result |',
      '| --- | --- |',
      '| Refund | not run (declined) |',
      '| Cancellation | failed (optional) |',
      '| Return | not observed (not required) |',
      '| Retry | not run (skipped) |',
      '| Dispute | not run (not applicable) |',
      '| Charge | not run |',
      '| Payout | failed |',
      '| Webhook | not observed |',
    ].join('\n'),
  });
  assert.deepEqual(recovery.recheckItems, [
    'Sandbox scenario: Charge', 'Sandbox scenario: Payout', 'Sandbox scenario: Webhook',
    'Test verification (straddle-test-evidence.md)',
  ]);
});

test('add recovery points to the additive report for Integrate and Test, including failed reads', () => {
  const receipt = makeReceipt({ program: 'add', stateReason: 'Add incomplete' });
  const integrate = diagnoseStop({
    receipt, items: [makeStep('straddle-integrate')], integrationReportText: 'Status: partial',
  });
  assert.match(integrate.action, /straddle-add-report\.md/);
  assert.ok(integrate.recheckItems.includes('Integrate (straddle-add-report.md)'));

  const items = [makeStep('straddle-test')];
  const partial = diagnoseStop({ receipt, items, testEvidenceText: 'Status: partial' });
  assert.match(partial.action, /straddle-add-test-evidence\.md/);
  assert.ok(partial.recheckItems.includes('Test verification (straddle-add-test-evidence.md)'));
  for (const transport of ['straddle-api', 'Sandbox CLI']) {
    const read = diagnoseStop({
      receipt, items,
      testEvidenceText: [
        'Status: blocked',
        '### Discovery and authenticated execution',
        '| Check | Result |',
        '| --- | --- |',
        `| Authenticated read (${transport}) | failed (401) |`,
      ].join('\n'),
    });
    assert.ok(read.signInTarget);
    assert.ok(read.recheckItems.includes('Test verification (straddle-add-test-evidence.md)'));
  }
});

test('reported shell conflicts direct developers to resume from a corrected shell', () => {
  const receipt = makeReceipt({ stateReason: 'configuration error' });
  const stops = [
    diagnoseStop({ receipt, items: integrationSteps(0), setupReportText: 'Status: blocked (live key)' }),
    diagnoseStop({ receipt, items: integrationSteps(2), integrationReportText: 'Status: blocked (STRADDLE_BASE_URL conflict)' }),
    diagnoseStop({ receipt, items: integrationSteps(3), testEvidenceText: 'Status: blocked\nEnvironment: configuration error' }),
    diagnoseStop({ receipt, items: integrationSteps(4), goLiveReportText: 'Status: blocked (STRADDLE_ENVIRONMENT conflict)' }),
  ];
  for (const stop of stops) {
    assert.equal(stop.canReconnectSandbox, false);
    assert.equal(stop.canRetryStep, false);
    assert.match(stop.action, /resume` again/);
  }
});

test('diagnoseStop surfaces concrete blockers for Go Live, Test, Integrate, Aborted, and Complete runs', () => {
  const goLiveReport = [
    '# Straddle Go Live review',
    '',
    'Status: not ready (Production webhook secret missing)',
    'Result: not_ready',
    '',
    '## Blocking gaps',
    '| Row | Result | Evidence | Fix |',
    '| --- | --- | --- | --- |',
    '| Production webhook secret | fail | missing in env | Add STRADDLE_WEBHOOK_SECRET in Production secrets. |',
  ].join('\n');
  const recGoLive = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'go-live not ready' }),
    items: integrationSteps(4),
    goLiveReportText: goLiveReport,
  });
  assert.equal(recGoLive.kind, 'step-blocked');
  assert.equal(recGoLive.step, 'straddle-go-live');
  assert.equal(recGoLive.canReconnectSandbox, false);
  assert.equal(recGoLive.canRetryStep, true);
  assert.match(recGoLive.action, /Add STRADDLE_WEBHOOK_SECRET/);
  assert.ok(recGoLive.recheckItems.includes('Production webhook secret'));

  const testEvidence = [
    '# Straddle test evidence',
    '',
    'Status: partial (1 failed)',
    'Latest run: r1',
    '',
    '## Run r1, 2026-12-18',
    '- Status: failed',
    '- Environment: sandbox, https://sandbox.straddle.com',
    '',
    '### Running-app checks',
    'Required flow: failed',
    '',
    '| Flow | Entry | Result | App and Straddle correlation |',
    '| --- | --- | --- | --- |',
    '| Create charge | POST /api/charges | failed (500) | route threw unhandled error |',
  ].join('\n');
  const recTest = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'test failed' }),
    items: integrationSteps(3),
    testEvidenceText: testEvidence,
  });
  assert.equal(recTest.kind, 'step-blocked');
  assert.equal(recTest.step, 'straddle-test');
  assert.match(recTest.summary, /Create charge/);
  assert.match(recTest.action, /Create charge/);

  const integrateReport = [
    '# Straddle integration report',
    '',
    'Status: partial (awaiting Sandbox write approval)',
    'Plan: straddle-integration-plan.md',
    '',
    '## Not done or deferred',
    '| Plan row | Reason |',
    '| --- | --- |',
    '| Webhook route | deferred until signing secret is configured |',
    '',
    '## Next',
    '- Approve the Sandbox charge write preview and rerun Integrate.',
  ].join('\n');
  const recIntegrate = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'integrate partial' }),
    items: integrationSteps(2),
    integrationReportText: integrateReport,
  });
  assert.equal(recIntegrate.kind, 'step-blocked');
  assert.equal(recIntegrate.step, 'straddle-integrate');
  assert.match(recIntegrate.summary, /Webhook route/);
  assert.match(recIntegrate.action, /Approve the Sandbox charge write preview/);

  const events: ObservedEvent[] = [
    { at: '2026-12-18T00:00:00Z', kind: 'session-end', reason: 'user pressed Ctrl-C' },
  ];
  const recAborted = diagnoseStop({
    receipt: makeReceipt({ state: 'aborted', stateReason: 'agent exited' }),
    items: integrationSteps(2),
    events,
  });
  assert.equal(recAborted.kind, 'aborted');
  assert.equal(recAborted.canRetryStep, true);
  assert.equal(recAborted.canReconnectSandbox, false);
  assert.match(recAborted.summary, /Ctrl-C/);

  const recComplete = diagnoseStop({
    receipt: makeReceipt({ state: 'completed', stateReason: 'all steps done' }),
    items: integrationSteps(5),
  });
  assert.equal(recComplete.kind, 'complete');
  assert.equal(recComplete.step, null);
  assert.equal(recComplete.canRetryStep, false);
  assert.equal(recComplete.canReconnectSandbox, false);
  const completePlain = formatStopRecoveryLines(recComplete, 'plain');
  assert.ok(completePlain.some((l) => l.startsWith('Next action: ')));
  assert.ok(!completePlain.some((l) => l.startsWith('Checks to re-run:')));

  const recSkippedGoLive = diagnoseStop({
    receipt: makeReceipt({ state: 'completed', stateReason: 'finished without Go Live' }),
    items: integrationSteps(5, {
      'straddle-go-live': { done: false, finished: true, skipped: true },
    }),
  });
  assert.equal(recSkippedGoLive.kind, 'complete');
  assert.match(recSkippedGoLive.headline, /Go Live skipped/);
});

test('diagnoseStop and formatStopRecoveryLines strip ANSI escapes, redact secrets, and format workspace/plain surfaces cleanly', () => {
  const maliciousSetup = [
    '# Straddle Setup report',
    '',
    'Status: blocked (failed with \x1b]0;pwn\x07\x1b[31msk_test_secret123\x1b[0m)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated request (CLI) | failed (401 \x1b[31msk_test_secret123\x1b[0m expired) | Bearer sk_test_secret123 |',
  ].join('\n');

  const rec = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'failed \x1b]0;title\x07 sk_test_secret123' }),
    items: integrationSteps(0),
    setupReportText: maliciousSetup,
  });

  const serialized = JSON.stringify(rec);
  assert.doesNotMatch(serialized, /sk_test_secret123/);
  assert.doesNotMatch(serialized, /\x1b|pwn/);

  const workspaceLines = formatStopRecoveryLines(rec, 'workspace');
  const workspaceText = workspaceLines.join('\n');
  assert.doesNotMatch(workspaceText, /sk_test_secret123|\x1b|pwn/);
  assert.equal(workspaceLines[0], rec.headline);
  assert.equal(workspaceLines[1], `Action to unblock: ${rec.action}`);
  assert.ok(workspaceLines.includes('Sign in to: Straddle Sandbox'));
  assert.ok(workspaceLines.some((l) => l.startsWith('Why sign-in is needed: ')));
  assert.ok(workspaceLines.some((l) => l.startsWith('Kept answers: ')));
  assert.ok(workspaceLines.some((l) => l.startsWith('Checks to re-run: ')));
  assert.ok(workspaceLines.includes(rec.permissionNote));
  assert.ok(workspaceText.indexOf('Kept answers:') < workspaceText.indexOf('Checks to re-run:'));

  const plainLines = formatStopRecoveryLines(rec, 'plain');
  const plainText = plainLines.join('\n');
  assert.doesNotMatch(plainText, /sk_test_secret123|\x1b|pwn/);
  assert.equal(plainLines[0], rec.headline);
  assert.equal(plainLines[1], `Action to unblock: ${rec.action}`);
  assert.ok(plainLines.includes('Sign in to: Straddle Sandbox'));
  assert.ok(plainLines.some((l) => l.startsWith('Why sign-in is needed: ')));
  assert.ok(plainLines.some((l) => l.startsWith('Checks to re-run: ')));
  assert.ok(plainLines.some((l) => l.startsWith('Kept answers: ')));
  assert.ok(plainLines.includes(rec.permissionNote));
  assert.ok(plainLines.some((l) => l.startsWith('Continue: ') && l.includes('resume')));
  assert.ok(plainText.indexOf('Checks to re-run:') < plainText.indexOf('Kept answers:'));
});

test('diagnoseStop handles structured SandboxConflict for revoked key, host, env, account, shell-cli, and Production key in Sandbox without asking for keys in chat', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'readiness stopped' });
  const items = integrationSteps(0);

  const revoked = diagnoseStop({
    receipt,
    items,
    managedMcp: true,
    conflict: {
      kind: 'revoked-key',
      detail: 'GET /v1/accounts returned HTTP 401 (sk_test_never_leak_999)',
      retryable: true,
    },
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
  });
  assert.equal(revoked.kind, 'sandbox-auth');
  assert.equal(revoked.canReconnectSandbox, true);
  assert.equal(revoked.canRetryStep, true);
  assert.match(revoked.headline, /revoked|unauthorized/i);
  assert.match(revoked.action, /straddle auth login/);
  assert.doesNotMatch(revoked.action, /paste.*key in chat/i);
  assert.ok(revoked.keptAnswers.some((a) => a.includes('Products: charges')));
  assert.doesNotMatch(JSON.stringify(revoked), /sk_test_never_leak_999/);

  const host = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'host-conflict',
      detail: 'STRADDLE_BASE_URL (https://production.straddle.com) does not target Sandbox.',
      retryable: false,
    },
    env: { STRADDLE_WIZARD_COMMAND: 'straddle wizard' },
  });
  assert.equal(host.kind, 'config');
  assert.equal(host.canReconnectSandbox, false);
  assert.equal(host.canRetryStep, false);
  assert.match(host.headline, /host conflict/i);
  assert.match(host.action, /STRADDLE_BASE_URL.*resume` again/);

  const envShell = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'env-conflict',
      detail: 'STRADDLE_ENVIRONMENT (production) disagrees with sandbox.',
      retryable: false,
    },
  });
  assert.equal(envShell.kind, 'config');
  assert.equal(envShell.canReconnectSandbox, false);
  assert.equal(envShell.canRetryStep, false);
  assert.match(envShell.headline, /environment conflict/i);

  const envSavedWrongKey = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'env-conflict',
      detail: 'key authenticates against https://production.straddle.com',
      retryable: true,
    },
  });
  assert.equal(envSavedWrongKey.kind, 'config');
  assert.equal(envSavedWrongKey.canReconnectSandbox, true);
  assert.equal(envSavedWrongKey.canRetryStep, true);
  assert.match(envSavedWrongKey.action, /straddle auth login/);

  const account = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'account-conflict',
      detail: 'Selected business model (direct) conflicts with verified Sandbox account access (Embed).',
      retryable: true,
    },
  });
  assert.equal(account.kind, 'config');
  assert.equal(account.canReconnectSandbox, true);
  assert.equal(account.canRetryStep, true);
  assert.match(account.headline, /account conflict/i);
  assert.match(account.action, /straddle auth login.*retry Setup/i);
  assert.ok(account.keptAnswers.some((a) => a.includes('SDK: TypeScript')));

  const prodKeyInSandbox = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'live-key-in-sandbox',
      detail: 'STRADDLE_API_KEY is a Production (sk_live_) key.',
      retryable: false,
    },
  });
  assert.equal(prodKeyInSandbox.kind, 'config');
  assert.equal(prodKeyInSandbox.canReconnectSandbox, false);
  assert.equal(prodKeyInSandbox.canRetryStep, false);
  assert.match(prodKeyInSandbox.headline, /Live.*Production.*Sandbox/i);
  assert.match(prodKeyInSandbox.action, /Unset.*STRADDLE_API_KEY/);

  const shellCli = diagnoseStop({
    receipt,
    items,
    conflict: {
      kind: 'shell-cli-conflict',
      detail: 'Both shell STRADDLE_API_KEY and saved CLI login exist.',
      retryable: false,
    },
  });
  assert.equal(shellCli.kind, 'config');
  assert.equal(shellCli.canReconnectSandbox, false);
  assert.equal(shellCli.canRetryStep, false);
  assert.match(shellCli.action, /Unset STRADDLE_API_KEY/);
  assert.doesNotMatch(shellCli.action, /STRADDLE_ENVIRONMENT=sandbox/);

  const revokedInPlanOnly = diagnoseStop({
    receipt,
    items,
    sandbox: { kind: 'plan' },
    conflict: { kind: 'revoked-key', detail: '401', retryable: true },
  });
  assert.equal(revokedInPlanOnly.kind, 'step-blocked');
  assert.equal(revokedInPlanOnly.canReconnectSandbox, false);
});

test('explicit stops survive partial reports and generic session exits, but not a newer pre-launch blocker', () => {
  const events: ObservedEvent[] = [{
    kind: 'marker', at: '2026-12-18T00:00:00Z', key: 'abort',
    marker: { kind: 'abort', skill: 'straddle-test', reason: 'Sandbox key revoked (HTTP 401)' },
  }];
  const testStop = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Claude Code exited with code 1 during Test' }),
    items: integrationSteps(3), events, testEvidenceText: 'Status: blocked (Test incomplete)',
  });
  assert.equal(testStop.kind, 'sandbox-auth');
  assert.equal(testStop.canReconnectSandbox, true);
  assert.match(testStop.action, /retry Test/);
  const preLaunch = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Integrate needs straddle-integration-plan.md' }),
    items: integrationSteps(2), events,
  });
  assert.equal(preLaunch.canReconnectSandbox, false);
  const setupStop = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Expected Sandbox account scope (acct_1) does not match the active workspace (acct_2).' }),
    items: integrationSteps(0), setupReportText: 'Status: blocked (Setup incomplete)',
  });
  assert.match(setupStop.headline, /account conflict/i);
  assert.doesNotMatch(setupStop.action, /business model/i);
});

test('hosted OAuth failures in stop text direct the developer to the agent, not the CLI key', () => {
  const receipt = makeReceipt({ client: 'cursor', stateReason: 'straddle-api MCP returned HTTP 401 (OAuth unauthorized)' });
  const recovery = diagnoseStop({ receipt, items: integrationSteps(0), config: straddleConfiguration({}), setupReportText: 'Status: blocked' });
  assert.equal(recovery.kind, 'mcp-oauth');
  assert.equal(recovery.canReconnectSandbox, false);
  assert.match(recovery.action, /straddle-api.*coding agent/);
  assert.doesNotMatch(formatStopRecoveryLines(recovery, 'plain').join('\n'), /straddle auth|Reconnect Sandbox/);
  const docs = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'straddle-docs MCP returned HTTP 401 unauthorized' }), items: integrationSteps(0),
  });
  assert.equal(docs.canReconnectSandbox, false);
  assert.equal(docs.signInTarget, undefined);
});

test('a skipped CLI row does not hide a separate revoked key blocker', () => {
  const setupReportText = 'Status: blocked\n\n| Check | Result |\n| --- | --- |\n| Authenticated request (CLI) | skipped |\n\n## Blocking\n- Sandbox key revoked';
  const recovery = diagnoseStop({ receipt: makeReceipt(), items: integrationSteps(0), setupReportText });
  assert.equal(recovery.kind, 'sandbox-auth');
  assert.equal(recovery.canReconnectSandbox, true);
});

test('diagnoseStop classifies revoked key, host, env, account, and Production-key-in-Sandbox stop reasons from receipt and Setup reports', () => {
  const items = integrationSteps(0);

  const reasonRevoked = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'Sandbox key revoked (HTTP 401)' }),
    items,
  });
  assert.equal(reasonRevoked.kind, 'sandbox-auth');
  assert.equal(reasonRevoked.canReconnectSandbox, true);
  assert.equal(reasonRevoked.canRetryStep, true);
  assert.match(reasonRevoked.action, /straddle auth login/);
  const cliRejection = diagnoseStop({
    receipt: makeReceipt({ stateReason: 'Straddle Sandbox rejected the saved API key (revoked or wrong environment).' }),
    items, setupReportText: 'Status: blocked (Setup incomplete)',
  });
  assert.equal(cliRejection.kind, 'sandbox-auth');
  assert.equal(cliRejection.canReconnectSandbox, true);

  const reasonHost = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'Host conflict: STRADDLE_BASE_URL points to production' }),
    items,
  });
  assert.equal(reasonHost.kind, 'config');
  assert.equal(reasonHost.canRetryStep, false);
  assert.match(reasonHost.headline, /host conflict/i);

  const reasonEnv = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'Environment conflict: STRADDLE_ENVIRONMENT=production' }),
    items,
  });
  assert.equal(reasonEnv.kind, 'config');
  assert.equal(reasonEnv.canRetryStep, false);
  assert.match(reasonEnv.headline, /environment conflict/i);

  const reasonAccount = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'Account conflict: expected acct_1 but active workspace is plat_2' }),
    items,
  });
  assert.equal(reasonAccount.kind, 'config');
  assert.equal(reasonAccount.canReconnectSandbox, true);
  assert.equal(reasonAccount.canRetryStep, true);
  assert.match(reasonAccount.headline, /account conflict/i);

  const reasonProdKey = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'Production key used in Sandbox run' }),
    items,
  });
  assert.equal(reasonProdKey.kind, 'config');
  assert.equal(reasonProdKey.canRetryStep, false);
  assert.match(reasonProdKey.headline, /Production.*Sandbox/i);

  const setupAccountConflict = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'setup blocked' }),
    items,
    setupReportText: [
      '# Straddle Setup report',
      '',
      'Status: blocked',
      'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
      'Setup result: blocked',
      '',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| Account scope | conflict (expected Direct account, found Embed platform) | straddle agent-context |',
    ].join('\n'),
  });
  assert.equal(setupAccountConflict.kind, 'config');
  assert.equal(setupAccountConflict.canReconnectSandbox, true);
  assert.equal(setupAccountConflict.canRetryStep, true);
  assert.match(setupAccountConflict.headline, /account conflict/i);
  assert.doesNotMatch(setupAccountConflict.action, /business model/i);
});

test('explicit denials take precedence over missing routes, optional checks and sign-in prompts', () => {
  const items = integrationSteps(0);
  const receipt = makeReceipt();
  for (const check of ['straddle-api', 'API MCP authenticated', 'Docs MCP']) {
    const reason = `${check}: denied access (declined approval)`;
    for (const recovery of [
      diagnoseStop({ receipt: makeReceipt({ stateReason: reason }), items }),
      diagnoseStop({ receipt, items, setupReportText: `Status: blocked (${reason}, no permitted route (API MCP))` }),
      diagnoseStop({ receipt, items, setupReportText: `Status: blocked\n| Check | Result | Evidence |\n| --- | --- | --- |\n| Authenticated request (CLI) | failed (401) | |\n| ${check} | denied access (declined approval) | not run |` }),
    ]) {
      assert.match(recovery.headline, /approval declined/i, reason);
      assert.equal(recovery.signInTarget, undefined);
      assert.equal(recovery.canRetryStep, true);
    }
  }
});

test('403 and forbidden are not omitted when subsequent checks are optional or not run', () => {
  const items = integrationSteps(0);
  for (const stateReason of ['HTTP 403 Forbidden; remaining checks not run', 'Forbidden; optional', 'Docs MCP: HTTP 403']) {
    const denied = diagnoseStop({ receipt: makeReceipt({ stateReason }), items });
    assert.match(denied.action, /permissions/i);
    assert.equal(denied.signInTarget, undefined);
  }
  assert.equal(diagnoseStop({ receipt: makeReceipt({ stateReason: 'straddle-api: HTTP 403; optional' }), items }).kind, 'mcp-oauth');
  for (const [check, kind] of [['Authenticated request (CLI)', 'sandbox-auth'], ['API MCP authenticated', 'mcp-oauth']]) {
    for (const row of [
      'failed (HTTP 403 Forbidden) | remaining checks not run',
      'failed (403, denied access) | optional',
      'failed | 403; remaining checks not run',
    ]) {
      const setupReportText = `Status: blocked (denied access (403))\n| Check | Result | Evidence |\n| --- | --- | --- |\n| ${check} | ${row} |`;
      const denied = diagnoseStop({ receipt: makeReceipt(), items, setupReportText });
      assert.equal(denied.kind, kind, row);
      assert.match(denied.headline, /403/);
    }
  }
});

test('diagnoseStop handles optional missing MCP rows non-blockingly and distinguishes the four-way failure taxonomy', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'straddle-setup blocked' });
  const items = integrationSteps(0);

  const optionalSetup = [
    '# Straddle Setup report',
    '',
    'Status: complete',
    'Environment: https://sandbox.straddle.com, explicitly selected (Wizard-confirmed)',
    'API key present: yes (saved CLI credentials), verified',
    'Setup result: ready_with_warnings',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated request (CLI) | passed (Wizard) | straddle accounts list |',
    '| Docs MCP | not registered (optional) | published docs available |',
    '| API MCP discovery | unavailable (optional) | CLI covers step |',
    '| API MCP authenticated | not run (optional, API MCP unavailable) | |',
  ].join('\n');
  const complete = diagnoseStop({
    receipt: makeReceipt({ state: 'completed', stateReason: 'done' }),
    items: integrationSteps(5),
    setupReportText: optionalSetup,
  });
  assert.equal(complete.kind, 'complete');
  assert.equal(complete.signInTarget, undefined);

  for (const optionalRow of [
    '| Docs MCP | unavailable (optional) | llms.txt |',
    '| Docs MCP | search failed (optional) | published docs |',
    '| API MCP discovery | failed (optional) | CLI |',
    '| API MCP authenticated | not run (optional, not needed for this step) | |',
  ]) {
    const blocked = diagnoseStop({
      receipt, items,
      setupReportText: `Status: blocked (SDK missing)\n| Check | Result | Evidence |\n| --- | --- | --- |\n${optionalRow}\n| SDK | missing | |`,
    });
    assert.equal(blocked.summary, 'SDK: missing', optionalRow);
    assert.equal(blocked.signInTarget, undefined, optionalRow);
  }

  const noRouteReport = [
    '# Straddle Setup report',
    '',
    'Status: blocked (no permitted route (Straddle CLI and API MCP unavailable))',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: no',
    'Setup result: blocked',
    '',
    '## Blocking',
    '- no permitted route (Straddle CLI and API MCP unavailable)',
  ].join('\n');
  const noRoute = diagnoseStop({ receipt, items, setupReportText: noRouteReport });
  assert.equal(noRoute.kind, 'step-blocked');
  assert.equal(noRoute.canReconnectSandbox, false);
  assert.equal(noRoute.canRetryStep, true);
  assert.equal(noRoute.signInTarget, undefined);
  assert.match(noRoute.headline, /No permitted route/i);
  assert.match(noRoute.action, /install.*Straddle CLI.*or reconnect.*straddle-api.*retry Setup/i);
  const docs = diagnoseStop({ receipt: makeReceipt({ stateReason: 'no permitted route (docs)' }), items });
  assert.match(docs.action, /network.*apidocumentation\.com\/llms\.txt.*retry Setup/i);
  const rowOnly = diagnoseStop({
    receipt, items,
    setupReportText: 'Status: blocked\n| Check | Result | Evidence |\n| --- | --- | --- |\n| API MCP authenticated | not run | no permitted route (Straddle CLI) |',
  });
  assert.match(rowOnly.action, /install.*Straddle CLI.*retry Setup/i);
  const managed = diagnoseStop({ receipt: makeReceipt({ stateReason: 'no permitted route (API MCP)' }), items, managedMcp: true });
  assert.match(managed.action, /restart.*Wizard.*straddle mcp stdio.*retry Setup/i);
  assert.doesNotMatch(managed.action, /sign in|reconnect/i);

  const noRouteReason = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'no permitted route (Straddle CLI unreachable)' }),
    items: integrationSteps(2),
  });
  assert.equal(noRouteReason.kind, 'step-blocked');
  assert.equal(noRouteReason.canRetryStep, true);
  assert.equal(noRouteReason.signInTarget, undefined);
  assert.match(noRouteReason.summary, /Straddle CLI unreachable/);

  const declinedApproval = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'denied access (declined approval)' }),
    items: integrationSteps(2),
  });
  assert.equal(declinedApproval.kind, 'step-blocked');
  assert.equal(declinedApproval.canReconnectSandbox, false);
  assert.equal(declinedApproval.canRetryStep, true);
  assert.equal(declinedApproval.signInTarget, undefined);
  assert.match(declinedApproval.headline, /approval declined/i);
  assert.match(declinedApproval.summary, /will not bypass or relax the approval/i);

  const declinedReport = diagnoseStop({
    receipt,
    items,
    setupReportText: [
      '# Straddle Setup report',
      '',
      'Status: blocked (denied access (declined approval))',
      'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
      'Setup result: blocked',
    ].join('\n'),
  });
  assert.equal(declinedReport.kind, 'step-blocked');
  assert.equal(declinedReport.signInTarget, undefined);
  assert.match(declinedReport.headline, /approval declined/i);

  const deniedPermissions = diagnoseStop({
    receipt,
    items,
    setupReportText: [
      '# Straddle Setup report',
      '',
      'Status: blocked (denied access (permissions))',
      'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
      'Setup result: blocked',
    ].join('\n'),
  });
  assert.equal(deniedPermissions.kind, 'step-blocked');
  assert.equal(deniedPermissions.canReconnectSandbox, false);
  assert.equal(deniedPermissions.canRetryStep, true);
  assert.equal(deniedPermissions.signInTarget, undefined);
  assert.match(deniedPermissions.summary, /will not route around a denial/i);

  const accountMismatch = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'account mismatch (acct_a vs acct_b)' }),
    items,
  });
  assert.equal(accountMismatch.kind, 'config');
  assert.equal(accountMismatch.canReconnectSandbox, true);
  assert.match(accountMismatch.headline, /account conflict/i);

  const unsafeEnv = diagnoseStop({
    receipt: makeReceipt({ state: 'blocked', stateReason: 'unsafe environment (environment other than Sandbox)' }),
    items,
  });
  assert.equal(unsafeEnv.kind, 'config');
  assert.equal(unsafeEnv.canReconnectSandbox, false);
  assert.equal(unsafeEnv.canRetryStep, false);
  assert.match(unsafeEnv.headline, /environment conflict/i);

  const deniedConflict = diagnoseStop({
    receipt,
    items,
    conflict: { kind: 'access-denied', detail: 'HTTP 403 Forbidden', retryable: false },
  });
  assert.equal(deniedConflict.kind, 'sandbox-auth');
  assert.equal(deniedConflict.canRetryStep, true);
  assert.match(deniedConflict.headline, /access denied \(HTTP 403\)/i);
  assert.match(deniedConflict.signInReason ?? '', /without routing around the denial/i);
});

const stopped = (patch: Partial<StopRecovery> = {}): StopRecovery => ({
  kind: 'sandbox-auth', step: 'straddle-integrate', stepTitle: 'Integrate', headline: 'Sign-in needed', summary: 'The login expired.',
  action: 'Sign in again.', canReconnectSandbox: true, canRetryStep: true, keptAnswers: ['SDK: TypeScript'], recheckItems: ['CLI login'],
  permissionNote: 'Retrying approves nothing.', plainContinueHint: 'Run `straddle-wizard resume`.', ...patch,
});
const actionsOf = (recovery: StopRecovery, opts?: Parameters<typeof buildStopRecoveryView>[1]) =>
  buildStopRecoveryView(recovery, opts).actions.map(({ key, id, label, primary }) => `${key} ${id}: ${label}${primary ? ' (primary)' : ''}`);

test('buildStopRecoveryView offers only the actions that can work, in a fixed order with one primary', () => {
  assert.deepEqual(actionsOf(stopped(), { canOpenLog: true, canEditAnswers: true, continueCommand: 'straddle-wizard resume' }), [
    'R reconnect: Reconnect Sandbox and retry Integrate (primary)',
    'T retry: Retry Integrate',
    'V report: View full report',
    'L log: Open session log',
    'E edit: Edit saved answers',
    'Esc stop: Stop here (resume later with straddle-wizard resume)',
  ]);
  assert.deepEqual(actionsOf(stopped({ canReconnectSandbox: false }), { hasReport: false }), ['T retry: Retry Integrate (primary)', 'Esc stop: Stop here']);
  assert.deepEqual(actionsOf(stopped({ canRetryStep: false }), { stopLabel: 'Exit to terminal' }), ['V report: View full report', 'Esc stop: Exit to terminal']);
});

test('buildStopRecoveryView tones each kind of stop', () => {
  const tones = (['sandbox-auth', 'agent-auth', 'config', 'mcp-oauth', 'plan-approval', 'step-blocked', 'aborted', 'complete'] as const)
    .map((kind) => buildStopRecoveryView(stopped({ kind })).tone);
  assert.deepEqual(tones, ['danger', 'danger', 'danger', 'warning', 'warning', 'warning', 'warning', 'success']);
});

test('buildStopRecoveryView counts steps as plain output does and cleans untrusted file names', () => {
  const items = integrationSteps(2, { 'straddle-go-live': { finished: true, skipped: true } });
  const view = buildStopRecoveryView(stopped(), { items, changedFiles: ['src/\x1b[31mpay.ts', 'SRC/pay.ts', ' \x07 ', 'a\nb.ts'] });
  assert.deepEqual([view.completedSteps, view.totalSteps], [3, 5]);
  assert.equal(view.stepSummary, 'Setup ✓ · Plan ✓ · Integrate ▶ 0/5 · Test · Go Live skipped');
  assert.deepEqual(view.changedFiles, ['src/pay.ts', 'SRC/pay.ts', 'a b.ts']);
  const bare = buildStopRecoveryView(stopped());
  assert.deepEqual([bare.completedSteps, bare.totalSteps, bare.stepSummary, bare.changedFiles], [0, 0, undefined, []]);
  assert.equal('signInTarget' in bare, false);
});
