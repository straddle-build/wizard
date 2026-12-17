import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECISION_GROUPS, PLAN_LABELS, decisionKind, displayLabel, planChoice, planDecisionLog,
  type DecisionKind, type PlanDecisionKey,
} from '../src/plan-decisions.ts';

test('decisionKind classifies every canonical and malformed row under strict open > recommendation > answer > evidence precedence', () => {
  const cases: ReadonlyArray<readonly [string, string, DecisionKind, string?]> = [
    ['charges', 'developer', 'answer'],
    ['charges', 'Developer', 'answer'],
    ['charges', 'developer, accepted recommendation', 'answer'],
    ['charges', 'developer (confirmed from src/charges.ts:12)', 'answer'],
    ['Recommended: webhook endpoint', 'developer', 'answer'],
    ['FIFO endpoint (inferred from src/a.ts:3)', 'developer', 'answer'],
    ['TypeScript', 'package.json:5', 'evidence'],
    ['TypeScript', 'Setup', 'evidence'],
    ['E.164 phone required', 'customers-identity.md', 'evidence'],
    ['direct', 'src/default-config.ts:10', 'evidence'],
    ['charges', 'config/assumptions.ts:4', 'evidence'],
    ['webhook endpoint', 'assumption (default)', 'recommendation'],
    ['webhook endpoint', 'default (notifications.md)', 'recommendation'],
    ['webhook endpoint', 'default', 'recommendation'],
    ['webhook endpoint', 'recommended', 'recommendation'],
    ['webhook endpoint', 'recommendation', 'recommendation'],
    ['Bridge widget', 'assumption', 'recommendation'],
    ['charges', 'inferred from src/charges.ts:14', 'recommendation'],
    ['direct', 'unverified', 'recommendation'],
    ['webhook endpoint (default)', 'notifications.md', 'recommendation'],
    ['direct (inferred)', 'src/app.ts:1', 'recommendation'],
    ['charges', 'developer (assumption)', 'recommendation'],
    ['charges', 'developer (inferred from src/app.ts:5)', 'recommendation'],
    ['charges', 'developer (default)', 'recommendation'],
    ['charges', 'developer (unverified)', 'recommendation'],
    ['open (round 2)', 'developer', 'open'],
    ['open. Partial answer: charges', 'developer', 'open'],
    ['Unresolved', 'assumption', 'open'],
    ['charges', 'open', 'open'],
    ['charges', 'unresolved', 'open'],
    ['charges', 'developer', 'open', 'open'],
    ['charges', 'developer', 'open', 'unresolved'],
    ['', 'developer', 'open'],
    ['charges / payouts / charges and payouts', 'developer', 'open'],
    ['<choose>', 'developer', 'open'],
    ['not decided', 'developer', 'open'],
    ['unknown', 'Setup', 'open'],
    ['tbd', 'Setup', 'open'],
    ['none', 'Setup', 'open'],
    ['n/a', 'Setup', 'open'],
    ['---', 'Setup', 'open'],
  ];

  for (const [answer, source, expected, status] of cases) {
    assert.equal(
      decisionKind(answer, source, status),
      expected,
      `decisionKind(${JSON.stringify(answer)}, ${JSON.stringify(source)}, ${JSON.stringify(status)})`,
    );
  }
});

test('planDecisionLog separates settled decisions, keyed rows, and adoption-pending rows cleanly', () => {
  const plan = [
    '# Straddle integration plan',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | buyer checkout |',
    '| 2 | Integration type | direct | inferred from src/client.ts:8 | no account header |',
    '| | SDK | TypeScript | package.json:4 | already installed |',
    '| | Notification path | webhook endpoint | assumption (default) | public HTTPS endpoint |',
    '| 3 | Bank connection | open (round 1) | open | awaiting reply |',
    '| | Duplicate events | store event_id durably | default (receiving-webhooks.md) | idempotent consumer |',
    '',
  ].join('\n');

  const log = planDecisionLog(plan);
  assert.equal(log.rows.length, 6);
  assert.deepEqual(log.settled, { products: 'charges', sdk: 'TypeScript' });
  assert.equal(log.byKey.notificationPath?.kind, 'recommendation');
  assert.equal(log.byKey.notificationPath?.answer, 'webhook endpoint');
  assert.equal(log.byKey.bankConnection?.kind, 'open');
  assert.equal(log.byKey.integrationType?.kind, 'recommendation');
  assert.deepEqual(
    log.adoptionPending.map((row) => row.topic),
    ['Integration type', 'Notification path'],
  );

  const groupedKinds = DECISION_GROUPS.flatMap((group) => [...group.kinds]);
  assert.deepEqual(groupedKinds, ['answer', 'evidence', 'recommendation', 'open']);
  assert.deepEqual(
    DECISION_GROUPS.map((group) => group.title),
    ['Confirmed choices', 'Recommendations and assumptions', 'Open decisions'],
  );
});

test('planDecisionLog respects developer answers containing qualifier text, flags unverified sources as adoptionPending, and lets the last duplicate row win', () => {
  const plan = [
    '# Straddle integration plan',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | initial choice |',
    '| 1 | Products | open (round 2) | open | revisiting scope |',
    '| 2 | SDK | open (round 1) | open | pending |',
    '| 2 | SDK | Go | developer | confirmed |',
    '| 3 | Notification path | Recommended: FIFO endpoint (inferred from src/a.ts:3) | developer | confirmed by team |',
    '| 4 | Integration type | direct | unverified | needs check |',
    '',
  ].join('\n');

  const log = planDecisionLog(plan);
  assert.equal(log.byKey.products?.kind, 'open');
  assert.equal(log.settled.products, undefined);
  assert.equal(log.byKey.sdk?.kind, 'answer');
  assert.equal(log.settled.sdk, 'Go');
  assert.equal(log.byKey.notificationPath?.kind, 'answer');
  assert.equal(log.byKey.notificationPath?.adoptionPending, false);
  assert.equal(log.byKey.integrationType?.kind, 'recommendation');
  assert.equal(log.byKey.integrationType?.adoptionPending, true);
  assert.deepEqual(log.adoptionPending.map((row) => row.topic), ['Integration type']);
});

test('planChoice normalizes supported plan answers and rejects ambiguous or non-delivery values', () => {
  assert.equal(planChoice('integrationType', '`account`'), 'direct');
  assert.equal(planChoice('integrationType', 'direct account'), 'direct');
  assert.equal(planChoice('integrationType', 'SaaS platform'), 'SaaS');
  assert.equal(planChoice('integrationType', 'marketplace'), 'marketplace');
  assert.equal(planChoice('integrationType', 'platform'), undefined);
  assert.equal(planChoice('integrationType', 'not decided'), undefined);

  assert.equal(planChoice('notificationPath', 'webhook endpoint'), 'webhook endpoint');
  assert.equal(planChoice('notificationPath', 'HTTP POST webhook endpoint (default)'), 'webhook endpoint');
  assert.equal(planChoice('notificationPath', '`FIFO endpoint`'), 'FIFO endpoint');
  assert.equal(planChoice('notificationPath', 'Polling Endpoint (outbound-only)'), 'polling endpoint');
  assert.equal(planChoice('notificationPath', 'status polling'), undefined);
  assert.equal(planChoice('notificationPath', 'webhook endpoint / FIFO endpoint / polling endpoint'), undefined);
  assert.equal(planChoice('notificationPath', 'open (round 1)'), undefined);
  assert.equal(planChoice('notificationPath', 'Recommended: FIFO endpoint (inferred from src/a.ts:3)'), 'FIFO endpoint');
  assert.equal(planChoice('notificationPath', 'Recommendation: Polling endpoint'), 'polling endpoint');
  assert.equal(planChoice('notificationPath', 'Assumption: HTTP POST webhook endpoint'), 'webhook endpoint');

  assert.equal(planChoice('products', 'Pay by Bank charges'), 'charges');
  assert.equal(planChoice('products', 'payouts only'), 'payouts');
  assert.equal(planChoice('products', 'charges & payouts'), 'charges and payouts');
  assert.equal(planChoice('products', 'not decided'), undefined);
  assert.equal(planChoice('products', 'Assumption: payouts'), 'payouts');

  assert.equal(planChoice('sdk', 'TypeScript (@straddlecom/straddle)'), 'TypeScript');
  assert.equal(planChoice('sdk', 'C#'), 'C#');
  assert.equal(planChoice('sdk', 'golang'), 'Go');
  assert.equal(planChoice('sdk', 'direct HTTP'), undefined);
});

test('displayLabel returns title-cased labels for every PLAN_LABELS key', () => {
  const expected: Record<PlanDecisionKey, string> = {
    products: 'Products',
    integrationType: 'Integration type',
    sdk: 'SDK',
    notificationPath: 'Notification path',
    bankConnection: 'Bank connection',
  };
  for (const key of Object.keys(PLAN_LABELS) as PlanDecisionKey[]) {
    assert.equal(displayLabel(key), expected[key]);
  }
});
