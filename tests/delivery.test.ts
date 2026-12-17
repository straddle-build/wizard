import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WEBHOOK_GUIDE, deliveryContext, deliveryLines, persistDelivery, resolveDelivery, savedDelivery,
} from '../src/delivery.ts';
import type { StraddleUsage } from '../src/discovery.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';

const usage = (
  notifications: StraddleUsage['notifications'],
  files: string[] = ['src/events.ts'],
): StraddleUsage => ({
  capabilities: ['charges'],
  notifications,
  directApi: false,
  files,
});

const planRow = (answer: string, source: string) =>
  planDecisionLog([
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    `| 1 | Notification path | ${answer} | ${source} | test |`,
  ].join('\n')).byKey.notificationPath!;

test('resolveDelivery follows plan > developer > detected > default precedence and flags conflicts', () => {
  const fallback = resolveDelivery({});
  assert.equal(fallback.value, 'webhook endpoint');
  assert.equal(fallback.source, 'default');
  assert.deepEqual(fallback.conflicts, []);

  const detectedPolling = resolveDelivery({ usage: usage(['polling_endpoint'], ['src/poller.ts']) });
  assert.equal(detectedPolling.value, 'polling endpoint');
  assert.equal(detectedPolling.source, 'detected');
  assert.deepEqual(detectedPolling.files, ['src/poller.ts']);
  assert.deepEqual(detectedPolling.conflicts, []);

  const detectedFifo = resolveDelivery({ usage: usage(['fifo_endpoint'], ['src/fifo.ts']) });
  assert.equal(detectedFifo.value, 'FIFO endpoint');
  assert.equal(detectedFifo.source, 'detected');
  assert.deepEqual(detectedFifo.conflicts, []);

  const mixed = resolveDelivery({ usage: usage(['webhook', 'polling_endpoint'], ['src/a.ts', 'src/b.ts']) });
  assert.equal(mixed.value, null);
  assert.equal(mixed.source, 'detected');
  assert.deepEqual(mixed.conflicts, [{ kind: 'mixed', existing: ['webhook endpoint', 'polling endpoint'] }]);

  const resolvedMixed = resolveDelivery({
    saved: { value: 'polling endpoint', source: 'developer' },
    usage: usage(['webhook', 'polling_endpoint']),
  });
  assert.equal(resolvedMixed.value, 'polling endpoint');
  assert.equal(resolvedMixed.source, 'developer');
  assert.deepEqual(resolvedMixed.conflicts, []);

  const differs = resolveDelivery({
    saved: { value: 'FIFO endpoint', source: 'developer' },
    usage: usage(['polling_endpoint']),
  });
  assert.equal(differs.value, 'FIFO endpoint');
  assert.equal(differs.source, 'developer');
  assert.deepEqual(differs.conflicts, [{ kind: 'differs', existing: 'polling endpoint' }]);

  const statusPollingOnly = resolveDelivery({ usage: usage(['status_polling'], ['src/poll-charge.ts']) });
  assert.equal(statusPollingOnly.value, 'webhook endpoint');
  assert.equal(statusPollingOnly.source, 'default');
  assert.deepEqual(statusPollingOnly.conflicts, [{ kind: 'status-polling' }]);

  const planDefaultVsDevFifo = resolveDelivery({
    planRow: planRow('webhook endpoint', 'assumption (default)'),
    saved: { value: 'FIFO endpoint', source: 'developer' },
  });
  assert.equal(planDefaultVsDevFifo.value, 'FIFO endpoint');
  assert.equal(planDefaultVsDevFifo.source, 'developer');
  assert.deepEqual(planDefaultVsDevFifo.conflicts, [
    { kind: 'plan', plan: 'webhook endpoint', planKind: 'recommendation', chosen: 'FIFO endpoint' },
  ]);

  const mixedWithPlanRec = resolveDelivery({
    planRow: planRow('webhook endpoint', 'assumption (default)'),
    usage: usage(['webhook', 'polling_endpoint']),
  });
  assert.equal(mixedWithPlanRec.value, 'webhook endpoint');
  assert.equal(mixedWithPlanRec.source, 'plan');
  assert.equal(mixedWithPlanRec.planKind, 'recommendation');
  assert.deepEqual(mixedWithPlanRec.conflicts, [
    { kind: 'mixed', existing: ['webhook endpoint', 'polling endpoint'] },
  ]);

  const mixedWithPlanRecResolved = resolveDelivery({
    planRow: planRow('webhook endpoint', 'assumption (default)'),
    saved: { value: 'polling endpoint', source: 'developer' },
    usage: usage(['webhook', 'polling_endpoint']),
  });
  assert.equal(mixedWithPlanRecResolved.value, 'polling endpoint');
  assert.equal(mixedWithPlanRecResolved.source, 'developer');
  assert.deepEqual(mixedWithPlanRecResolved.conflicts, [
    { kind: 'plan', plan: 'webhook endpoint', planKind: 'recommendation', chosen: 'polling endpoint' },
  ]);

  const mixedResolvedThird = resolveDelivery({
    saved: { value: 'FIFO endpoint', source: 'developer' },
    usage: usage(['webhook', 'polling_endpoint']),
  });
  assert.equal(mixedResolvedThird.value, 'FIFO endpoint');
  assert.equal(mixedResolvedThird.source, 'developer');
  assert.deepEqual(mixedResolvedThird.conflicts, [
    { kind: 'differs', existing: 'webhook endpoint' },
    { kind: 'differs', existing: 'polling endpoint' },
  ]);

  const legacyDerivedSources = resolveDelivery({
    saved: savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'FIFO endpoint' },
      notificationSource: 'detected',
    }),
  });
  assert.equal(legacyDerivedSources.value, 'webhook endpoint');
  assert.equal(legacyDerivedSources.source, 'default');
  const planSettledFifo = resolveDelivery({
    planRow: planRow('FIFO endpoint', 'developer'),
    saved: { value: 'webhook endpoint', source: 'default' },
    usage: usage(['webhook']),
  });
  assert.equal(planSettledFifo.value, 'FIFO endpoint');
  assert.equal(planSettledFifo.source, 'plan');
  assert.equal(planSettledFifo.planKind, 'answer');
  assert.deepEqual(planSettledFifo.conflicts, []);

  const openPlanIgnored = resolveDelivery({
    planRow: planRow('open (round 1)', 'open'),
    saved: { value: 'polling endpoint', source: 'developer' },
  });
  assert.equal(openPlanIgnored.value, 'polling endpoint');
  assert.equal(openPlanIgnored.source, 'developer');

  const migrationFallback = resolveDelivery({
    migrationPath: 'FIFO endpoint',
    saved: { value: 'webhook endpoint', source: 'default' },
  });
  assert.equal(migrationFallback.value, 'FIFO endpoint');
  assert.equal(migrationFallback.source, 'plan');

  const prefixedConfirmed = resolveDelivery({
    planRow: planRow('Recommended: FIFO endpoint (inferred from src/a.ts:3)', 'developer'),
    saved: { value: 'webhook endpoint', source: 'default' },
  });
  assert.equal(prefixedConfirmed.value, 'FIFO endpoint');
  assert.equal(prefixedConfirmed.source, 'plan');
  assert.equal(prefixedConfirmed.planKind, 'answer');

  const unresolvedMigration = resolveDelivery({
    migrationPath: 'Unresolved',
    saved: { value: 'webhook endpoint', source: 'default' },
  });
  assert.equal(unresolvedMigration.value, null);
  assert.equal(unresolvedMigration.source, 'plan');
  assert.equal(unresolvedMigration.planKind, 'open');
  assert.equal(unresolvedMigration.planOrigin, 'migration-plan');
});

test('savedDelivery coerces legacy and mixed-version receipts cleanly', () => {
  assert.equal(savedDelivery(null), null);
  assert.equal(savedDelivery({ choices: null }), null);
  assert.equal(
    savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'not decided' },
    }),
    null,
  );
  assert.deepEqual(
    savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' },
    }),
    { value: 'webhook endpoint', source: 'developer' },
  );
  assert.deepEqual(
    savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' },
      notificationSource: 'default',
    }),
    { value: 'webhook endpoint', source: 'default' },
  );
  assert.deepEqual(
    savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'FIFO endpoint' },
      notificationSource: 'default',
    }),
    { value: 'FIFO endpoint', source: 'developer' },
  );
  assert.deepEqual(
    savedDelivery({
      choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'polling endpoint' },
      notificationSource: 'default',
    }),
    { value: 'polling endpoint', source: 'developer' },
  );
});

test('persistDelivery only persists developer or default sources', () => {
  assert.deepEqual(persistDelivery(null), { notificationPath: 'webhook endpoint', notificationSource: 'default' });
  assert.deepEqual(persistDelivery({ value: 'polling endpoint', source: 'detected' }), {
    notificationPath: 'webhook endpoint',
    notificationSource: 'default',
  });
  assert.deepEqual(persistDelivery({ value: 'FIFO endpoint', source: 'plan' }), {
    notificationPath: 'webhook endpoint',
    notificationSource: 'default',
  });
  assert.deepEqual(persistDelivery({ value: 'FIFO endpoint', source: 'developer' }), {
    notificationPath: 'FIFO endpoint',
    notificationSource: 'developer',
  });
});

test('deliveryLines includes the webhook guide for defaults, explains Advanced endpoints, and never recommends status polling', () => {
  const defaultTui = deliveryLines(resolveDelivery({}), 'tui').join('\n');
  assert.match(defaultTui, /HTTP POST webhook endpoint \(default\)/);
  assert.ok(defaultTui.includes(WEBHOOK_GUIDE));
  assert.match(defaultTui, /4 or g4/);

  const defaultPlain = deliveryLines(resolveDelivery({}), 'plain').join('\n');
  assert.ok(defaultPlain.includes(WEBHOOK_GUIDE));
  assert.match(defaultPlain, /Advanced: payment updates/);

  const fifo = deliveryLines(resolveDelivery({ saved: { value: 'FIFO endpoint', source: 'developer' } }), 'plain').join('\n');
  assert.match(fifo, /FIFO endpoint.*ordered event batches.*rejected batch delays/);

  const polling = deliveryLines(resolveDelivery({ saved: { value: 'polling endpoint', source: 'developer' } }), 'plain').join('\n');
  assert.match(polling, /Polling endpoint.*outbound HTTPS.*no public URL.*offset/);

  const statusPolling = deliveryLines(resolveDelivery({ usage: usage(['status_polling']) }), 'plain').join('\n');
  assert.match(statusPolling, /Replace timed payment status fetches.*instead of polling individual payments/);
  assert.doesNotMatch(statusPolling, /recommend.*status polling/i);
  const recConflictLines = deliveryLines(resolveDelivery({
    planRow: planRow('webhook endpoint', 'assumption (default)'),
    saved: { value: 'FIFO endpoint', source: 'developer' },
  }), 'plain').join('\n');
  assert.match(recConflictLines, /Your choice is kept; confirm and update the plan/);

  const unresolvedMigrationLines = deliveryLines(resolveDelivery({ migrationPath: 'Unresolved' }), 'plain').join('\n');
  assert.match(unresolvedMigrationLines, /Payment updates: unresolved in straddle-migration-plan\.md/);
  assert.doesNotMatch(unresolvedMigrationLines, /HTTP POST webhook endpoint \(default\)/);
  assert.doesNotMatch(unresolvedMigrationLines, /multiple delivery endpoints/);
});

test('deliveryContext emits factual provenance for defaults, detected endpoints, and actionable conflicts', () => {
  assert.equal(
    deliveryContext(resolveDelivery({})),
    "Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it.",
  );
  assert.equal(
    deliveryContext(resolveDelivery({ usage: usage(['polling_endpoint'], ['src/poller.ts']) })),
    "Payment updates: polling endpoint, found in the repo (src/poller.ts); the developer didn't choose it.",
  );
  assert.equal(
    deliveryContext(resolveDelivery({ saved: { value: 'FIFO endpoint', source: 'developer' } })),
    null,
  );
  assert.equal(
    deliveryContext(resolveDelivery({
      planRow: planRow('polling endpoint', 'developer'),
      saved: { value: 'webhook endpoint', source: 'default' },
    })),
    null,
  );
  assert.match(
    deliveryContext(resolveDelivery({
      planRow: planRow('polling endpoint', 'developer'),
      saved: { value: 'webhook endpoint', source: 'developer' },
    }))!,
    /saved plan records polling endpoint.*selected webhook endpoint/,
  );
  assert.equal(
    deliveryContext(resolveDelivery({
      migrationPath: 'FIFO endpoint',
      saved: { value: 'webhook endpoint', source: 'default' },
    })),
    'Payment updates: FIFO endpoint, recorded in straddle-migration-plan.md.',
  );
  assert.equal(
    deliveryContext(resolveDelivery({
      planRow: planRow('webhook endpoint', 'assumption (default)'),
      saved: { value: 'webhook endpoint', source: 'default' },
    })),
    'Payment updates: webhook endpoint, recommended in straddle-integration-plan.md; confirm with the developer before approval.',
  );
  assert.match(
    deliveryContext(resolveDelivery({
      planRow: planRow('webhook endpoint', 'assumption (default)'),
      saved: { value: 'FIFO endpoint', source: 'developer' },
    }))!,
    /saved plan records webhook endpoint as a recommendation.*selected FIFO endpoint/,
  );
  assert.equal(
    deliveryContext(resolveDelivery({ migrationPath: 'Unresolved' })),
    'Payment updates: unresolved in straddle-migration-plan.md; confirm the endpoint with the developer before approving the migration plan.',
  );
});
