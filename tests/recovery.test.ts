import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { LOGIN_COMMAND } from '../src/clients.ts';
import { straddleConfiguration } from '../src/configuration.ts';
import type { ObservedEvent } from '../src/events.ts';
import type { SkillName } from '../src/programs.ts';
import type { StepProgress } from '../src/progress.ts';
import { newReceipt, type Receipt } from '../src/receipt.ts';
import {
  diagnoseStop,
  formatProgramRunStatus,
  formatRunStatus,
  formatStopRecoveryLines,
} from '../src/recovery.ts';
import type { CheckMessage } from '../src/workspace-check.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import type { View } from '../src/workspace-screen.ts';
import { SKILLS_SOURCE, nextRepo, tempDir } from './helpers.ts';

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

function makeStep(
  skill: SkillName,
  opts: Partial<StepProgress> = {},
): StepProgress {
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

function integrationSteps(finishedCount: number, overrides: Partial<Record<SkillName, Partial<StepProgress>>> = {}): StepProgress[] {
  const order: SkillName[] = ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
  return order.map((skill, idx) => makeStep(skill, {
    finished: idx < finishedCount,
    done: idx < finishedCount,
    ...overrides[skill],
  }));
}

test('formatRunStatus separates completed work, current action, and waiting state cleanly', () => {
  assert.deepEqual(
    formatRunStatus({
      completed: [],
      current: 'Checking Straddle skills',
      waitingForUser: false,
      waitingDetail: 'Press Esc to cancel and keep your draft.',
    }),
    [
      'Complete: None yet',
      'Now: Checking Straddle skills',
      'Waiting on you: No — Press Esc to cancel and keep your draft.',
    ],
  );

  assert.deepEqual(
    formatRunStatus({
      completed: ['Sandbox key entered', 'Read-only check approved'],
      current: 'Save key for Straddle CLI',
      waitingForUser: true,
      waitingDetail: 'Confirm whether to save or continue without saving.',
    }),
    [
      'Complete: Sandbox key entered, Read-only check approved',
      'Now: Save key for Straddle CLI',
      'Waiting on you: Yes — Confirm whether to save or continue without saving.',
    ],
  );

  const sanitized = formatRunStatus({
    completed: ['\x1b[31mSetup\x1b[0m'],
    current: 'Check \x1b]0;evil\x07sk_test_secret123',
    waitingForUser: false,
    waitingDetail: '',
  });
  assert.equal(sanitized[0], 'Complete: Setup');
  assert.ok(!sanitized.join('\n').includes('sk_test_secret123'));
  assert.ok(!sanitized.join('\n').includes('\x1b'));
  assert.equal(sanitized[2], 'Waiting on you: No');
});

test('formatProgramRunStatus derives completed steps, start-anchored active step, and checklist from StepProgress only', () => {
  const items = integrationSteps(1, {
    'straddle-plan': { entered: 2, total: 6 },
  });
  const lines = formatProgramRunStatus({
    items,
    currentAction: 'Waiting for your agent to draft the integration plan',
    waitingForUser: true,
    waitingDetail: 'Answer plan questions in your coding agent.',
  });
  assert.deepEqual(lines, [
    'Complete: Setup',
    'Now: Plan (2/6) — Waiting for your agent to draft the integration plan',
    'Waiting on you: Yes — Answer plan questions in your coding agent.',
    'Steps: Setup ✓ · Plan ▶ 2/6 · Integrate · Test · Go Live',
  ]);

  const skippedSetup = integrationSteps(0, { 'straddle-plan': { entered: 1, total: 6 } });
  const planStart = formatProgramRunStatus({
    items: skippedSetup,
    start: 'straddle-plan',
    currentAction: 'Drafting plan without credentials',
    waitingForUser: false,
    waitingDetail: 'Agent is inspecting repository files.',
  });
  assert.equal(planStart[0], 'Complete: None yet');
  assert.match(planStart[1]!, /^Now: Plan \(1\/6\)/);
  assert.equal(planStart[3], 'Steps: Setup · Plan ▶ 1/6 · Integrate · Test · Go Live');

  const withSkippedGoLive = integrationSteps(5, {
    'straddle-go-live': { done: false, finished: true, skipped: true },
  });
  const doneLines = formatProgramRunStatus({
    items: withSkippedGoLive,
    currentAction: '',
    waitingForUser: false,
    waitingDetail: 'Done.',
  });
  assert.equal(doneLines[0], 'Complete: Setup, Plan, Integrate, Test, Go Live (skipped)');
  assert.equal(doneLines[1], 'Now: All steps finished');
});

test('diagnoseStop classifies 401 expired required Sandbox CLI connection separately from 403 forbidden', () => {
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
  assert.ok(rec401.signInReason && /expired|authentication/i.test(rec401.signInReason));
  assert.match(rec401.headline, /expired|unauthorized/i);
  assert.ok(rec401.keptAnswers.some((a) => a.includes('Products: charges')));
  assert.ok(rec401.keptAnswers.some((a) => a.includes('SDK: TypeScript')));
  assert.ok(rec401.recheckItems.some((item) => item.includes('Authenticated request (CLI)')));
  assert.match(rec401.permissionNote, /never approves a plan.*authorizes any Sandbox write/i);
  assert.ok(rec401.plainContinueHint.includes('straddle wizard resume'));

  const setup403 = setup401.replace('failed (401 expired token)', 'failed (403 forbidden)');
  const rec403 = diagnoseStop({
    receipt,
    items,
    setupReportText: setup403,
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
});

test('diagnoseStop classifies required straddle-api MCP OAuth 401 vs 403 distinctly', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'straddle-setup blocked' });
  const items = integrationSteps(0);
  const baseReport = (mcpResult: string) => [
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

  const rec401 = diagnoseStop({ receipt, items, setupReportText: baseReport('failed (401 expired)') });
  assert.equal(rec401.kind, 'mcp-oauth');
  assert.equal(rec401.canReconnectSandbox, true);
  assert.equal(rec401.canRetryStep, true);
  assert.match(rec401.signInTarget!, /straddle-api MCP OAuth/i);
  assert.match(rec401.action, /straddle auth login/i);
  assert.match(rec401.summary, /expired|authenticate/i);

  const rec403 = diagnoseStop({ receipt, items, setupReportText: baseReport('failed (403 forbidden)') });
  assert.equal(rec403.kind, 'mcp-oauth');
  assert.equal(rec403.canReconnectSandbox, true);
  assert.equal(rec403.canRetryStep, true);
  assert.match(rec403.headline, /403/);
  assert.match(rec403.action, /permissions|account/i);
  const combined403 = [rec403.headline, rec403.summary, rec403.action, rec403.signInTarget, rec403.signInReason].join(' ');
  assert.doesNotMatch(combined403, /expired/i);
});

test('diagnoseStop never asks to sign in when blocked on environment while optional MCP and prerequisite CLI checks did not run', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'straddle-setup blocked' });
  const items = integrationSteps(0);
  const setupReportText = [
    '# Straddle Setup report',
    '',
    'Status: blocked (environment not explicitly selected)',
    'Environment: https://sandbox.straddle.com, resolved default only',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| API key | present (env var), not verified | env |',
    '| Environment | https://sandbox.straddle.com, resolved default only (configuration failure) | printenv |',
    '| Authenticated request (CLI) | not run (prerequisite failed: environment) | straddle accounts list |',
    '| API MCP authenticated | not run (declined) | straddle_get_account_context |',
  ].join('\n');

  const rec = diagnoseStop({ receipt, items, setupReportText });
  assert.equal(rec.kind, 'config');
  assert.equal(rec.canReconnectSandbox, false);
  assert.equal(rec.signInTarget, undefined);
  assert.equal(rec.signInReason, undefined);
  assert.match(rec.action, /STRADDLE_ENVIRONMENT=sandbox/);
});

test('diagnoseStop never sends developer to sign in for optional connections, Docs MCP, Plan without credentials, Manual mode, or ready_with_warnings', () => {
  const items = integrationSteps(0);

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
  const recPlan = diagnoseStop({
    receipt: makeReceipt(),
    items,
    sandbox: { kind: 'plan' },
    config: straddleConfiguration({}),
    setupReportText: missingKeySetup,
  });
  assert.notEqual(recPlan.kind, 'sandbox-auth');
  assert.notEqual(recPlan.kind, 'mcp-oauth');
  assert.notEqual(recPlan.kind, 'agent-auth');
  assert.equal(recPlan.canReconnectSandbox, false);
  assert.equal(recPlan.signInTarget, undefined);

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

test('diagnoseStop classifies coding agent CLI sign-out in Auto mode with exact LOGIN_COMMAND and manual fallback', () => {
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
  assert.match(rec.signInReason!, /Auto mode/i);
});

test('diagnoseStop handles config conflicts: host/env conflict vs live key vs business model mismatch', () => {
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
  assert.equal(liveKey.canReconnectSandbox, true);
  assert.equal(liveKey.signInTarget, undefined);
  assert.match(liveKey.headline, /Live API key/i);

  const mismatchReceipt = makeReceipt({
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
  });
  const mismatch = diagnoseStop({
    receipt: mismatchReceipt,
    items: integrationSteps(2),
    sandbox: { kind: 'connected', access: 'Direct' },
  });
  assert.equal(mismatch.kind, 'config');
  assert.equal(mismatch.canReconnectSandbox, true);
  assert.match(mismatch.summary, /Direct.*marketplace/i);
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
});

test('diagnoseStop and formatStopRecoveryLines strip ANSI escapes and redact secrets from malicious reports', () => {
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

  for (const surface of ['workspace', 'plain'] as const) {
    const lines = formatStopRecoveryLines(rec, surface);
    const joined = lines.join('\n');
    assert.doesNotMatch(joined, /sk_test_secret123/);
    assert.doesNotMatch(joined, /\x1b|pwn/);
    assert.equal(lines[0], rec.headline);
    assert.ok(lines[1]!.startsWith('Next action: '));
    assert.ok(joined.includes('Sign in to: Straddle Sandbox'));
    assert.ok(joined.includes('Kept answers:'));
    assert.ok(joined.includes('Will re-check:'));
    assert.ok(joined.includes(rec.permissionNote));
    assert.ok(joined.includes('resume'));
  }
});

test('diagnoseStop separates 401 vs 403 on Test evidence authenticated reads and treats 503/network errors as non-auth blockers', () => {
  const receipt = makeReceipt({ state: 'blocked', stateReason: 'test blocked' });
  const items = integrationSteps(3);
  const makeEvidence = (authResult: string) => [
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
    `| Authenticated read (GET /v1/accounts) | ${authResult} |`,
  ].join('\n');

  const rec401 = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence('failed (401 unauthorized)') });
  assert.equal(rec401.kind, 'sandbox-auth');
  assert.equal(rec401.canReconnectSandbox, true);
  assert.match(rec401.summary, /expired|authenticate/i);

  const rec403 = diagnoseStop({ receipt, items, testEvidenceText: makeEvidence('failed (403 forbidden)') });
  assert.equal(rec403.kind, 'sandbox-auth');
  assert.equal(rec403.canReconnectSandbox, true);
  assert.match(rec403.headline, /403/);
  const combined403 = [rec403.headline, rec403.summary, rec403.action, rec403.signInTarget, rec403.signInReason].join(' ');
  assert.doesNotMatch(combined403, /expired/i);

  const networkSetup = [
    '# Straddle Setup report',
    '',
    'Status: blocked (Sandbox unreachable)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'API key present: yes (env var), not verified',
    'Setup result: blocked',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated request (CLI) | failed (503 service unavailable) | straddle accounts list |',
  ].join('\n');
  const rec503 = diagnoseStop({ receipt, items: integrationSteps(0), setupReportText: networkSetup });
  assert.equal(rec503.kind, 'step-blocked');
  assert.equal(rec503.canReconnectSandbox, false);
  assert.equal(rec503.signInTarget, undefined);

  const comboSetup = [
    '# Straddle Setup report',
    '',
    'Status: blocked (Docs MCP not registered, no API key)',
    'Environment: https://sandbox.straddle.com, explicitly selected (env var)',
    'Setup result: blocked',
  ].join('\n');
  const recCombo = diagnoseStop({ receipt, items: integrationSteps(0), setupReportText: comboSetup });
  assert.equal(recCombo.kind, 'sandbox-auth');
  assert.equal(recCombo.canReconnectSandbox, true);
});

test('workspace-check worker emits completed milestones across checking and ready messages', async () => {
  const runCheck = (client: 'claude' | null, label: string) => new Promise<CheckMessage[]>((resolve, reject) => {
    const messages: CheckMessage[] = [];
    const worker = new Worker(new URL('../src/workspace-check.ts', import.meta.url), {
      workerData: { client, label, bundlePath: SKILLS_SOURCE, yes: true },
      env: { ...process.env, PATH: '', HOME: tempDir('recovery-check-home') },
    });
    worker.on('message', (msg: CheckMessage) => messages.push(msg));
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`workspace-check exited with ${code}`));
      else resolve(messages);
    });
  });

  const withoutClient = await runCheck(null, 'your agent');
  assert.equal(withoutClient.length, 1);
  assert.equal(withoutClient[0]!.kind, 'ready');
  assert.deepEqual(withoutClient[0]!.completed, ['Verified Straddle skills']);

  const withClient = await runCheck('claude', 'Claude Code');
  assert.deepEqual(withClient.map((m) => m.kind), ['checking', 'ready']);
  assert.equal(withClient[0]!.kind, 'checking');
  assert.deepEqual(withClient[0]!.completed, ['Verified Straddle skills']);
  assert.equal(withClient[1]!.kind, 'ready');
  assert.deepEqual(withClient[1]!.completed, ['Verified Straddle skills', 'Checked Claude Code']);
});

test('connectSandbox shows structured Complete / Now / Waiting on you status across consent, busy check, failure recovery, and verified screens', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return Response.json({ error: 'unauthorized' }, { status: 401 });
    return Response.json({ data: [] }, { status: 200 });
  });

  const seen: View[] = [];
  const secretKey = 'fixture-secret-key';
  const result = await connectSandbox(async (page) => {
    seen.push(structuredClone(page));
    if (page.keyIndex !== undefined) return { kind: 'input', value: secretKey };
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    if (page.title === 'Sandbox · Not verified') return { kind: 'choose', index: 0 };
    assert.equal(page.title, 'Sandbox verified · Embed');
    return { kind: 'choose', index: 0 };
  }, nextRepo(), { HOME: tempDir('recovery-sandbox-home') }, { setup: true, plan: true });

  assert.equal(result?.session.access, 'Embed');
  assert.equal(calls, 2);

  for (const page of seen) {
    assert.doesNotMatch(JSON.stringify(page), new RegExp(secretKey));
  }

  const consent = seen.find((p) => p.title === 'Check Sandbox access?');
  assert.ok(consent?.lines?.includes('Complete: Sandbox key entered'));
  assert.ok(consent?.lines?.some((l) => l.startsWith('Now: Confirm read-only Sandbox access check')));
  assert.ok(consent?.lines?.some((l) => l.startsWith('Waiting on you: Yes — ')));

  const busy = seen.find((p) => p.title === 'Checking Sandbox access…');
  assert.equal(busy?.kind, 'busy');
  assert.ok(busy?.lines?.includes('Complete: Sandbox key entered, Read-only access check approved'));
  assert.ok(busy?.lines?.some((l) => l.startsWith('Now: Checking Sandbox access (read only · sandbox.straddle.com)')));
  assert.ok(busy?.lines?.some((l) => l.startsWith('Waiting on you: No — Press Esc to cancel')));

  const failed = seen.find((p) => p.title === 'Sandbox · Not verified');
  assert.ok(failed?.lines?.includes('Complete: Sandbox key entered'));
  assert.ok(failed?.lines?.some((l) => l.startsWith('Now: Sandbox access check did not verify')));
  assert.ok(failed?.lines?.some((l) => l.startsWith('Waiting on you: Yes — ')));

  const verified = seen.find((p) => p.title === 'Sandbox verified · Embed');
  assert.ok(verified?.lines?.includes('Complete: Sandbox key entered, Sandbox verified (Embed access)'));
  assert.ok(verified?.lines?.some((l) => l.startsWith('Waiting on you: Yes — ')));
});
