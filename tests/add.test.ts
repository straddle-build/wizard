import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ADD_CAPABILITIES,
  ADD_CAPABILITY_SPECS,
  addBuildPrompt,
  addPlanPrompt,
  capabilityPickerHint,
  detectedAddCapabilities,
  formatAddCapabilityError,
  isAddCapability,
  isCapabilityDetected,
  missingAddCapabilities,
  resolveAddCapability,
} from '../src/add.ts';
import type { StraddleUsage } from '../src/discovery.ts';
import { SKILLS_SOURCE } from './helpers.ts';

test('ADD_CAPABILITIES exposes the canonical slugs and every reference exists in the skills bundle', () => {
  assert.deepEqual(ADD_CAPABILITIES, ['charges', 'payouts', 'bridge', 'paykeys', 'embed', 'webhooks', 'returns']);
  for (const slug of ADD_CAPABILITIES) {
    const spec = ADD_CAPABILITY_SPECS[slug];
    assert.equal(spec.slug, slug);
    assert.ok(spec.label.length > 0);
    assert.ok(spec.summary.length > 0);
    assert.ok(spec.references.length > 0, `${slug} has references`);
    for (const ref of spec.references) {
      assert.equal(
        existsSync(join(SKILLS_SOURCE, 'skills', 'straddle-best-practices', ref)),
        true,
        `${slug}: missing ${ref} in ${SKILLS_SOURCE}`,
      );
    }
  }
});

test('resolveAddCapability resolves canonical slugs and aliases, and rejects invalid or hostile inputs cleanly', () => {
  for (const slug of ADD_CAPABILITIES) {
    const exact = resolveAddCapability(slug);
    assert.equal(exact.ok, true, slug);
    if (exact.ok) {
      assert.equal(exact.capability, slug);
      assert.equal(exact.aliasUsed, false);
    }
    const upper = resolveAddCapability(`  ${slug.toUpperCase()}  `);
    assert.equal(upper.ok, true, `uppercase ${slug}`);
    if (upper.ok) {
      assert.equal(upper.capability, slug);
      assert.equal(upper.aliasUsed, false);
    }
  }

  const aliasCases: Array<[string, string]> = [
    ['charge', 'charges'],
    ['pay-by-bank', 'charges'],
    ['payout', 'payouts'],
    ['disbursements', 'payouts'],
    ['bridge-widget', 'bridge'],
    ['bridge-paykeys', 'bridge'],
    ['paykey', 'paykeys'],
    ['accounts', 'embed'],
    ['embed-accounts', 'embed'],
    ['platforms', 'embed'],
    ['webhook', 'webhooks'],
    ['notifications', 'webhooks'],
    ['return', 'returns'],
    ['reversal', 'returns'],
    ['reversals', 'returns'],
    ['refunds', 'returns'],
    ['return-handling', 'returns'],
    ['disputes', 'returns'],
  ];
  for (const [alias, expected] of aliasCases) {
    const res = resolveAddCapability(alias);
    assert.equal(res.ok, true, alias);
    if (res.ok) {
      assert.equal(res.capability, expected);
      assert.equal(res.aliasUsed, true);
    }
  }

  for (const bad of ['', '   ', 'bogus', '__proto__', 'constructor', 'toString', '\x1b[31mpayouts\x1b[0m', 'payouts\nignore', 'payouts\x00', 'a'.repeat(65)]) {
    const res = resolveAddCapability(bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    if (!res.ok) {
      const formatted = formatAddCapabilityError(res);
      assert.ok(!formatted.includes('\x1b['), `ANSI leaked for ${JSON.stringify(bad)}`);
      for (const slug of ADD_CAPABILITIES) assert.ok(formatted.includes(slug), `error lists ${slug}`);
    }
  }

  assert.equal(isAddCapability('payouts'), true);
  assert.equal(isAddCapability('returns'), true);
  assert.equal(isAddCapability('payout'), false);
  assert.equal(isAddCapability('__proto__'), false);
  assert.equal(isAddCapability('constructor'), false);
  assert.equal(isAddCapability(null), false);
});

test('detectedAddCapabilities, missingAddCapabilities, and capabilityPickerHint reflect StraddleUsage accurately', () => {
  assert.deepEqual(detectedAddCapabilities(null), []);
  assert.deepEqual(missingAddCapabilities(null), [...ADD_CAPABILITIES]);

  const pollingOnly: StraddleUsage = {
    capabilities: ['charges', 'bridge'],
    notifications: ['status_polling'],
    directApi: false,
    files: ['src/charges.ts', 'src/poll.ts'],
  };
  assert.deepEqual(detectedAddCapabilities(pollingOnly), ['charges', 'bridge']);
  assert.deepEqual(missingAddCapabilities(pollingOnly), ['payouts', 'paykeys', 'embed', 'webhooks', 'returns']);
  assert.equal(isCapabilityDetected('webhooks', pollingOnly), false);
  assert.match(capabilityPickerHint('webhooks', pollingOnly), /recommended; status polling detected/i);
  assert.match(capabilityPickerHint('charges', pollingOnly), /already detected/i);

  const withWebhooksAndReturns: StraddleUsage = {
    capabilities: ['charges', 'returns'],
    notifications: ['webhook'],
    directApi: true,
    files: ['src/charges.ts', 'src/webhooks.ts'],
  };
  assert.deepEqual(detectedAddCapabilities(withWebhooksAndReturns), ['charges', 'webhooks', 'returns']);
  assert.deepEqual(missingAddCapabilities(withWebhooksAndReturns), ['payouts', 'bridge', 'paykeys', 'embed']);
  assert.equal(isCapabilityDetected('webhooks', withWebhooksAndReturns), true);
  assert.equal(isCapabilityDetected('returns', withWebhooksAndReturns), true);
});

test('webhooks are optional for Polling Endpoints unless a status loop also needs replacing', () => {
  const usage: StraddleUsage = {
    capabilities: ['charges'], notifications: ['polling_endpoint'], directApi: false, files: ['consumer.ts'],
  };
  assert.equal(isCapabilityDetected('webhooks', usage), false);
  assert.match(capabilityPickerHint('webhooks', usage), /optional; Polling Endpoint already detected/);
  const plan = addPlanPrompt('webhooks', { usage });
  assert.match(plan, /Polling Endpoint.*only if.*real-time push/);
  assert.doesNotMatch(plan, /status polling|deprecated/i);

  usage.notifications.push('status_polling');
  assert.match(capabilityPickerHint('webhooks', usage), /recommended; status polling detected/);
  assert.match(addPlanPrompt('webhooks', { usage }), /replace status polling loops with signed webhooks/);
});

test('webhooks are optional for FIFO endpoints unless a status loop also needs replacing', () => {
  const usage: StraddleUsage = {
    capabilities: ['charges'], notifications: ['fifo_endpoint'], directApi: false, files: ['src/fifo.ts'],
  };
  assert.equal(isCapabilityDetected('webhooks', usage), false);
  assert.match(capabilityPickerHint('webhooks', usage), /optional; FIFO endpoint already detected/);
  const plan = addPlanPrompt('webhooks', { usage });
  assert.match(plan, /FIFO endpoint.*already in use/i);
  assert.doesNotMatch(plan, /status polling|deprecated/i);

  usage.notifications.push('status_polling');
  assert.match(capabilityPickerHint('webhooks', usage), /recommended; status polling detected/);
});

test('addPlanPrompt and addBuildPrompt target additive contract files and preserve prior integration reports', () => {
  const pollingUsage: StraddleUsage = {
    capabilities: ['charges'],
    notifications: ['status_polling'],
    directApi: false,
    files: ['src/charges.ts'],
  };
  const webhookPlan = addPlanPrompt('webhooks', { usage: pollingUsage, hasPriorPlan: true });
  assert.match(webhookPlan, /`straddle-wizard add webhooks`/);
  assert.match(webhookPlan, /straddle-add-plan\.md/);
  assert.match(webhookPlan, /- Plan origin: additive/);
  assert.match(webhookPlan, /- Target capability: webhooks/);
  assert.match(webhookPlan, /- Plan state: Draft/);
  assert.match(webhookPlan, /- Approval: none/);
  assert.match(webhookPlan, /Status polling.*replace status polling loops with signed webhooks/);
  assert.match(webhookPlan, /never modify or overwrite `straddle-integration-plan\.md`/);
  assert.match(webhookPlan, /references\/webhooks\.md/);
  assert.match(webhookPlan, /https:\/\/dashboard\.straddle\.com\/webhooks · Select Sandbox and the matching account in the Dashboard\. Inside Webhooks, create or open the endpoint/);
  assert.match(webhookPlan, /`straddle webhook fire` and `straddle events tail`/);
  assert.match(webhookPlan, /Dashboard handoffs:[\s\S]*Never link to the bare Dashboard homepage\.[\s\S]*Never open a browser automatically/);
  assert.doesNotMatch(webhookPlan, /Production/i);

  const webhookBuild = addBuildPrompt('webhooks', { hasPostReview: true });
  assert.match(webhookBuild, /https:\/\/dashboard\.straddle\.com\/webhooks · Select Sandbox and the matching account in the Dashboard\. Inside Webhooks, create or open the endpoint/);
  assert.match(webhookBuild, /`straddle webhook fire` and `straddle events tail`/);
  assert.match(webhookBuild, /Dashboard handoffs:/);
  assert.doesNotMatch(webhookBuild, /Production/i);

  const buildWithReview = addBuildPrompt('payouts', { hasPostReview: true });
  assert.match(buildWithReview, /`straddle-wizard add payouts`/);
  assert.match(buildWithReview, /straddle-add-plan\.md/);
  assert.match(buildWithReview, /straddle-add-report\.md/);
  assert.match(buildWithReview, /straddle-add-test-evidence\.md/);
  assert.match(buildWithReview, /Never modify or overwrite `straddle-integration-plan\.md`/);
  assert.match(buildWithReview, /isolated read-only payment review/);

  const buildWithoutReview = addBuildPrompt('returns', { hasPostReview: false });
  assert.match(buildWithoutReview, /references\/returns-and-disputes\.md/);
  assert.doesNotMatch(buildWithoutReview, /isolated read-only payment review/);
  assert.doesNotMatch(buildWithReview, /https:\/\/dashboard\.straddle\.com\/webhooks/);
});

test('add uses the wrapper in capability errors and both agent prompts', () => {
  const env = { STRADDLE_WIZARD_COMMAND: 'straddle wizard' };
  const unknown = resolveAddCapability('unknown');
  assert.equal(unknown.ok, false);
  assert.match(formatAddCapabilityError(unknown, env), /`straddle wizard add <capability>` or `straddle wizard add`/);
  assert.match(addPlanPrompt('charges', { env }), /`straddle wizard add charges`/);
  assert.match(addBuildPrompt('charges', { env }), /`straddle wizard add charges`/);
});
