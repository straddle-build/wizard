import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLAYBOOKS, resolvePlaybook } from '../src/playbooks.ts';

const guides = [
  ['reconcile-payments', 'reconcile', /funding event/i],
  ['payment-progress', 'pipeline', /status/i],
  ['returns', 'failed-payments', /failed|reversed/i],
  ['identity-review', 'review-queue', /customers and paykeys/i],
  ['expiring-paykeys', 'expiring', /blocked/i],
  ['account-cash-flow', 'cashflow', /charges and payouts/i],
  ['investigate-data', 'search', /search|query/i],
] as const;
const slugs = guides.map(([slug]) => slug);

test('payment questions and aliases lead to the published guide, never an investigation', () => {
  assert.deepEqual(PLAYBOOKS.map((guide) => guide.slug), slugs);
  for (const [slug, alias, question] of guides) {
    const guide = resolvePlaybook(slug);
    assert.ok(guide);
    assert.equal(guide.id, `playbook.${slug}`);
    assert.match(guide.answers, question);
    assert.equal(guide.sourceUrl, `https://docs.straddle.com/playbooks/${slug}`);
    assert.equal(guide.availability, 'guide_only');
    assert.equal(guide.canRun, false);
    assert.deepEqual(guide.argv, ['wizard', 'playbook', slug]);
    assert.equal(resolvePlaybook(` ${alias.toUpperCase()} `)?.slug, slug);
    for (const name of guide.aliases) assert.equal(resolvePlaybook(name)?.slug, slug);
  }
});

test('guide names reject controls, oversized input, prototype keys, and the list command', () => {
  for (const name of ['list', '', '  ', 'returns\n', '\treturns', '\x1b[0mreturns', 'returns\x00', '\u0085returns',
    '__proto__', 'constructor', 'toString', ' returns'.padStart(1024)]) {
    assert.equal(resolvePlaybook(name), undefined);
  }
});

test('guides distinguish creation dates and stored statuses from events and current decisions', () => {
  assert.match(resolvePlaybook('returns')!.timeBasis, /--days.*created_at.*not .*failed or was returned/i);
  const volume = resolvePlaybook('account-cash-flow')!;
  assert.match(volume.timeBasis, /created_at/);
  assert.match(volume.caveats.join(' '), /all stored statuses.*not bank transfers/i);
  assert.match(resolvePlaybook('identity-review')!.timeBasis, /age_days.*creation.*not time in review/i);
  assert.match(resolvePlaybook('payment-progress')!.timeBasis, /cancellation candidates.*stored status.*sync/i);
});
