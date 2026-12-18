import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeliveryDecision } from '../src/delivery.ts';
import type { RepoFacts } from '../src/discovery.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';
import {
  computeRevisionImpact, eventScopeForProducts, formatRevisionLines, onboardingOverview, sdkRecommendation,
  type DraftSnapshot,
} from '../src/revision.ts';

function sampleFacts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    root: '/tmp/sample-app',
    language: { value: 'TypeScript', evidence: ['package.json'] },
    framework: { value: 'Next.js', evidence: ['package.json'] },
    envFile: '.env.local',
    straddleSdk: null,
    straddleUsage: null,
    providers: [],
    providerDetails: [],
    bankLink: null,
    workspaceApps: [],
    files: 42,
    excluded: [
      { path: '.env.local', reason: 'environment file' },
      { path: 'certs/dev.pem', reason: 'private key or certificate' },
    ],
    truncated: false,
    errors: [],
    ...overrides,
  };
}

test('sdkRecommendation prefers declared Straddle SDK unless language was developer-corrected, maps supported languages, and sanitizes repo values', () => {
  assert.deepEqual(sdkRecommendation({
    language: { value: 'TypeScript', source: 'detected' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), {
    sdk: 'TypeScript',
    source: 'declared',
    reason: 'Declared in package.json (@straddlecom/straddle)',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'github.com/straddle-build/straddle-go/v2', version: 'v2.0.0', manifest: 'go.mod' },
  }), {
    sdk: 'Go',
    source: 'declared',
    reason: 'Declared in go.mod (github.com/straddle-build/straddle-go/v2)',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'JavaScript', source: 'detected' },
    straddleSdk: null,
  }), {
    sdk: 'TypeScript',
    source: 'language',
    reason: 'Matches your JavaScript project',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'Python', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), {
    sdk: 'Python',
    source: 'language',
    reason: 'Matches your Python project',
    shortLabel: 'Recommended',
  });

  for (const unsupported of ['Rust', 'Java', 'PHP', 'Other', 'unknown', 'constructor', 'toString']) {
    assert.equal(sdkRecommendation({
      language: { value: unsupported, source: 'detected' },
      straddleSdk: null,
    }), null, unsupported);
  }

  assert.equal(sdkRecommendation({
    language: { value: 'Rust', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), null);

  const sanitized = sdkRecommendation({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: {
      package: '\x1b[31m@straddlecom/straddle\x1b[0m\x07',
      version: '1.0.0',
      manifest: 'package.json\x1b]0;unsafe\x07',
    },
  });
  assert.deepEqual(sanitized, {
    sdk: 'TypeScript',
    source: 'declared',
    reason: 'Declared in package.json (@straddlecom/straddle)',
    shortLabel: 'Recommended',
  });
  assert.doesNotMatch(sanitized!.reason, /\x1b|\x07|unsafe/);
});

test('onboardingOverview summarizes stack, permissions, next steps, and surface hints while sanitizing repo strings', () => {
  const facts = sampleFacts({
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
    straddleUsage: {
      capabilities: ['charges'],
      notifications: ['webhook'],
      directApi: false,
      files: ['src/payments.ts', 'src/webhooks\x1b]0;bad\x07.ts'],
    },
    bankLink: { source: 'plaid', processorTokens: true },
  });

  const workspace = onboardingOverview({
    facts,
    context: {
      language: { value: 'TypeScript', source: 'detected' },
      framework: { value: 'Next.js\x1b[31m\x07', source: 'detected' },
      providers: ['stripe'],
      bankLink: facts.bankLink,
    },
    program: 'integration',
    skills: ['straddle-setup', 'straddle-plan', 'straddle-migrate', 'straddle-integrate', 'straddle-test', 'straddle-go-live'],
    providersText: 'Stripe (\x1b]0;title\x07package.json)',
    surface: 'workspace',
  });

  const foundText = workspace.found.join('\n');
  assert.match(foundText, /Stack: TypeScript · Next\.js/);
  assert.match(foundText, /Straddle SDK: @straddlecom\/straddle \^1\.0\.0 \(package\.json\)/);
  assert.match(foundText, /Existing Straddle calls: src\/payments\.ts, src\/webhooks\.ts/);
  assert.match(foundText, /Payment providers: Stripe \(package\.json\)/);
  assert.match(foundText, /Plaid Link/);
  assert.doesNotMatch(foundText, /\x1b|\x07|bad|title/);
  assert.match(workspace.next, /Setup → Plan → Migrate → Integrate → Test → Go Live/);
  assert.match(workspace.permissions, /2 sensitive paths skipped/);
  assert.match(workspace.permissions, /No files are edited/);
  assert.match(workspace.adjustHint, /1–6/);
  assert.match(workspace.adjustHint, /0/);
  assert.match(workspace.adjustHint, /P/);

  const plain = onboardingOverview({
    facts: sampleFacts({ excluded: [], truncated: true }),
    context: {
      language: { value: 'Python', source: 'detected' },
      framework: { value: 'unknown', source: 'detected' },
      providers: [],
      bankLink: null,
    },
    program: 'audit',
    skills: ['straddle-audit'],
    providersText: '',
    surface: 'plain',
  });
  assert.ok(plain.found.some((line) => line.includes('Stack: Python') && !line.includes('unknown')));
  assert.ok(plain.found.some((line) => line.includes('could not be inspected')));
  assert.match(plain.next, /Audit/);
  assert.match(plain.permissions, /no sensitive files found/);
  assert.match(plain.adjustHint, /\bp\b/);
});

test('eventScopeForProducts returns exact event summaries for each product selection', () => {
  assert.equal(eventScopeForProducts('charges'), 'charge.created.v1 and charge.event.v1');
  assert.equal(eventScopeForProducts('payouts'), 'payout.created.v1 and payout.event.v1');
  assert.equal(eventScopeForProducts('charges and payouts'), 'charge.event.v1 and payout.event.v1');
  assert.equal(eventScopeForProducts('not decided'), 'Payment events');
  assert.equal(eventScopeForProducts(undefined), 'Payment events');
});

test('computeRevisionImpact keeps other choices when revising charges to charges and payouts and advises Direct vs SaaS/Marketplace', () => {
  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Next.js',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'claude',
      mode: 'auto',
    },
    sdkSource: 'developer',
    notificationSource: 'default',
  };
  const current: DraftSnapshot = {
    ...initial,
    answers: {
      ...initial.answers,
      products: 'charges and payouts',
    },
  };

  const impact = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });

  assert.deepEqual(impact.changed, [
    { field: 'products', label: 'Products', from: 'Charges', to: 'Charges and payouts' },
  ]);
  assert.deepEqual(impact.kept, [
    { label: 'Business model', value: 'Direct' },
    { label: 'SDK', value: 'TypeScript' },
    { label: 'Payment updates', value: 'Webhook endpoint' },
    { label: 'Coding agent', value: 'Claude Code' },
    { label: 'Handoff', value: 'Launch agent' },
  ]);
  assert.equal(impact.eventsSummary, 'charge.event.v1 and payout.event.v1');
  assert.ok(impact.scopeLines.some((line) => line.includes('charge.created.v1 and charge.event.v1 → charge.event.v1 and payout.event.v1')));
  assert.ok(impact.scopeLines.some((line) => /suppliers/i.test(line)));
  assert.equal(impact.needsDecision.length, 1);
  assert.equal(impact.needsDecision[0]!.field, 'integrationType');
  assert.match(impact.needsDecision[0]!.reason, /Direct pays from your own Straddle account/);
  assert.match(impact.needsDecision[0]!.reason, /suppliers/);
  assert.match(impact.needsDecision[0]!.reason, /SaaS platform or Marketplace/);

  const lines = formatRevisionLines(impact);
  assert.ok(lines.some((line) => line.includes('Changed: Products: Charges → Charges and payouts')));
  assert.ok(lines.some((line) => line.includes('Kept: Business model: Direct')));
  assert.ok(lines.some((line) => line.includes('Needs decision (Business model):')));

  const saasImpact = computeRevisionImpact({
    initial: { ...initial, answers: { ...initial.answers, integrationType: 'SaaS' } },
    current: { ...current, answers: { ...current.answers, integrationType: 'SaaS' } },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(saasImpact.needsDecision, []);
});

test('computeRevisionImpact flags SDK mismatch after language correction for developer SDK and flags cleared SDK for unsupported detected language', () => {
  const baseAnswers: DraftSnapshot['answers'] = {
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
    client: 'codex',
    mode: 'auto',
  };

  const devMismatch = computeRevisionImpact({
    initial: {
      language: 'TypeScript',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'developer',
      notificationSource: 'default',
    },
    current: {
      language: 'Python',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'developer',
      notificationSource: 'default',
    },
    context: {
      language: { value: 'Python', source: 'developer' },
      straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
    },
  });
  assert.deepEqual(devMismatch.changed, [
    { field: 'language', label: 'Language', from: 'TypeScript', to: 'Python' },
  ]);
  assert.ok(devMismatch.kept.some((item) => item.label === 'SDK' && item.value === 'TypeScript'));
  assert.equal(devMismatch.needsDecision.length, 1);
  assert.equal(devMismatch.needsDecision[0]!.field, 'sdk');
  assert.match(devMismatch.needsDecision[0]!.reason, /TypeScript SDK differs from the recommended Python SDK/);

  const detectedCleared = computeRevisionImpact({
    initial: {
      language: 'TypeScript',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'detected',
      notificationSource: 'default',
    },
    current: {
      language: 'Rust',
      framework: 'Axum',
      answers: { ...baseAnswers, sdk: undefined },
      sdkSource: 'detected',
      notificationSource: 'default',
    },
    context: {
      language: { value: 'Rust', source: 'developer' },
      straddleSdk: null,
    },
  });
  assert.ok(detectedCleared.changed.some((c) => c.field === 'sdk' && c.from === 'TypeScript' && c.to === 'Unset'));
  assert.ok(detectedCleared.needsDecision.some((f) => f.field === 'sdk' && /No published Straddle SDK matches Rust/.test(f.reason)));
});

test('computeRevisionImpact flags Sandbox mismatch, mixed delivery conflict, cleared client/mode, and approved plan conflicts', () => {
  const planText = [
    '# Straddle integration plan',
    '- Plan state: Approved',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | developer | initial scope |',
    '| 2 | Integration type | Direct | developer | own business |',
    '| 3 | Notification path | webhook endpoint | assumption (default) | default |',
  ].join('\n');
  const planLog = planDecisionLog(planText);

  const delivery: DeliveryDecision = {
    value: null,
    source: 'detected',
    conflicts: [{ kind: 'mixed', existing: ['webhook endpoint', 'polling endpoint'] }],
    files: ['src/webhooks.ts', 'src/poll.ts'],
  };

  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Express',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'existing',
      mode: 'manual',
    },
    sdkSource: 'detected',
    notificationSource: 'default',
  };
  const current: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Express',
    answers: {
      products: 'charges and payouts',
      integrationType: 'SaaS',
      sdk: 'TypeScript',
      notificationPath: undefined,
      client: undefined,
      mode: undefined,
    },
    sdkSource: 'detected',
    notificationSource: 'detected',
  };

  const impact = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
    access: 'Direct',
    delivery,
    planLog,
    planApproved: true,
  });

  const fieldsFlagged = impact.needsDecision.map((item) => item.field);
  assert.ok(fieldsFlagged.includes('connection'), 'expected Sandbox access mismatch');
  assert.ok(fieldsFlagged.includes('notificationPath'), 'expected mixed delivery conflict');
  assert.ok(fieldsFlagged.includes('client'), 'expected cleared client follow-up');
  assert.ok(fieldsFlagged.includes('mode'), 'expected cleared mode follow-up');
  const planConflicts = impact.needsDecision.filter((item) => item.field === 'plan');
  assert.equal(planConflicts.length, 2, 'only settled approved decisions (Products and Business model), not assumption row');
  assert.ok(planConflicts.some((item) => /Products.*Charges and payouts.*Charges/.test(item.reason)));
  assert.ok(planConflicts.some((item) => /Business model.*SaaS platform.*Direct/.test(item.reason)));

  const unapproved = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
    planLog,
    planApproved: false,
  });
  assert.equal(unapproved.needsDecision.some((item) => item.field === 'plan'), false);
});

test('computeRevisionImpact sanitizes ANSI escapes and emits no noisy boilerplate when an edit is reverted', () => {
  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Next.js\x1b]0;evil\x07\x1b[31m',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'claude',
      mode: 'auto',
    },
    sdkSource: 'detected',
    notificationSource: 'default',
  };

  const reverted = computeRevisionImpact({
    initial,
    current: { ...initial, framework: 'Next.js' },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(reverted.changed, []);
  assert.deepEqual(reverted.needsDecision, []);
  assert.deepEqual(formatRevisionLines(reverted), []);

  const frameworkEdited = computeRevisionImpact({
    initial,
    current: { ...initial, framework: '\x1b[32mExpress\x07\x1b[0m' },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(frameworkEdited.changed, [
    { field: 'framework', label: 'Framework', from: 'Next.js', to: 'Express' },
  ]);
  const formatted = formatRevisionLines(frameworkEdited).join('\n');
  assert.doesNotMatch(formatted, /\x1b|\x07|evil/);
});
