import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { appendEvents } from '../src/events.ts';
import { redact } from '../src/log.ts';
import { approvalHash } from '../src/progress.ts';
import { WIZARD_DIR, newReceipt, saveReceipt } from '../src/receipt.ts';
import { PR_SUMMARY_FILE, buildPrSummary, generatePrSummary, writePrSummary } from '../src/summary.ts';
import { bundleWithoutReview, fakeClients, nextRepo, runWizard, tempDir, writeFiles } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';

function makePlan(opts?: { approved?: boolean; editAfterApproval?: boolean; extraDecision?: string }): { text: string; hash: string } {
  const base = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '- Last reviewed: 2026-10-01',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Integration type | direct | developer | single business account |',
    '| 2 | Products | charges | developer | pay-by-bank checkout |',
    '| 3 | SDK | TypeScript | developer | Next.js app |',
    '| 4 | Notification path | webhook endpoint | developer | server route available |',
    '| 5 | Bank connection | Bridge widget | developer | default |',
    ...(opts?.extraDecision ? [opts.extraDecision] : []),
    '',
    '## File changes',
    '',
    '| File | Existing or new | Change | Behavior proved | Test |',
    '| --- | --- | --- | --- | --- |',
    '| `src/straddle.ts` | new | add Straddle SDK client | config error on missing key | `tests/straddle.test.ts` |',
    '| `src/webhooks.ts` | new | verify webhook signatures | rejects tampered payloads | `tests/webhooks.test.ts` |',
    '',
  ].join('\n');
  const hash = approvalHash(base);
  if (opts?.approved === false) return { text: base, hash };
  let approved = base
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-10-01, "approved", recorded by straddle-plan, sha256 ${hash}`);
  if (opts?.editAfterApproval) approved += '\n## Notes\n\nEdited after approval.\n';
  return { text: approved, hash };
}

function makeMigrationPlan(approved = true): { text: string; hash: string } {
  const base = [
    '# Straddle migration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    'Provider: Stripe',
    'Integration model: direct',
    'SDK: @straddlecom/straddle 1.0.0',
    'Notification path: webhook endpoint',
    'Switch: USE_STRADDLE_ACH (default: false)',
    '',
    '## Authorized modifications',
    '',
    '| # | Path | Change | What is added | Flow / call site |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | `src/payments/router.ts` | modify (additive) | feature-flag Straddle path | `src/payments/router.ts:12` |',
    '',
  ].join('\n');
  const hash = approvalHash(base);
  if (!approved) return { text: base, hash };
  const text = base
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-10-01, "approved", recorded by straddle-migrate, sha256 ${hash}`);
  return { text, hash };
}

test('complete run with migration, pipe-in-code Sandbox table, payment review, and Go Live builds verified summary', () => {
  const repo = nextRepo();
  const plan = makePlan();
  const migPlan = makeMigrationPlan(true);
  const custId = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  const chargeId = '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e';
  const oldRunChargeId = '11111111-2222-4333-8444-555555555555';
  const codeHash = 'a'.repeat(64);

  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.client = 'cursor';
  receipt.mode = 'manual';
  receipt.state = 'completed';
  receipt.stateReason = 'every step is done and on file';
  receipt.context.providers = ['stripe'];
  receipt.sessions = [{
    client: 'cursor',
    sessionId: null,
    skills: ['straddle-setup', 'straddle-plan', 'straddle-migrate', 'straddle-integrate', 'straddle-test', 'straddle-go-live'],
    startedAt: '2026-10-01T10:00:00.000Z',
    endedAt: '2026-10-01T10:30:00.000Z',
    exit: { code: 0, signal: null },
    changedFiles: ['src/straddle.ts', 'package.json'],
    evidenceLimits: [],
    checklist: ['- [ ] Every Sandbox write was in an approved preview row.'],
  }];
  saveReceipt(receipt);

  writeFiles(repo, {
    'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n',
    'straddle-integration-plan.md': plan.text,
    'straddle-migration-plan.md': migPlan.text,
    'straddle-migration-report.md': [
      '# Straddle migration report',
      '',
      'Status: migrated',
      'Plan: straddle-migration-plan.md',
      `Plan hash: ${migPlan.hash}`,
      '',
      '## Changes',
      '| File | Change | Plan row |',
      '| --- | --- | --- |',
      '| `src/payments/router.ts` | route ACH through Straddle flag | 1 |',
    ].join('\n'),
    'straddle-integration-report.md': [
      '# Straddle integration report',
      '',
      'Status: complete',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      'Target: Straddle Sandbox',
      '',
      '## Changed files',
      '| File | Change, in one line | Plan row |',
      '| --- | --- | --- |',
      '| `src/straddle.ts` | add Straddle SDK client | 1 |',
      '',
      '## Sandbox writes run',
      '| # | Operation | Tool | Acting account | External ID | Idempotency key | Result | ID | Created or reused | Approved at |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| 1 | create customer | \`straddle customers create | jq .id\` | platform | cust-1 | k1 | 201 | ${custId} | created | 10:05 |`,
      '| 2 | create paykey | `sdk.paykeys.create` | platform | pk-1 | k2 | 201 | not-a-uuid-token | created | 10:06 |',
    ].join('\n'),
    'straddle-test-evidence.md': [
      '# Straddle test evidence',
      '',
      'Status: complete',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      'Latest run: r2',
      `Test charge: ${chargeId}`,
      '',
      '## Run r2, 2026-10-01',
      '',
      '- Status: passed',
      '- Target: Straddle Sandbox',
      '',
      '### Server-side resources',
      '| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      `| charge | \`${chargeId}\` | ch-2 | platform | paid | \`sdk.charges.create | log\` | no | created |`,
      '',
      '## Run r1, 2026-09-30',
      '',
      '### Server-side resources',
      '| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      `| charge | ${oldRunChargeId} | ch-1 | platform | paid | SDK | no | created |`,
    ].join('\n'),
    'straddle-payment-review.md': [
      '# Straddle payment review',
      '',
      'Status: findings',
      `Plan hash: ${plan.hash}`,
      `Code hash: ${codeHash}`,
      'Session files reviewed: 3',
      '',
      '## Findings',
      '',
      '| Severity | File:line | Impact | Fix |',
      '| --- | --- | --- | --- |',
      '| Medium | src/webhooks.ts:22 | Duplicate delivery logs twice | Deduplicate before logging |',
    ].join('\n'),
    'straddle-go-live-report.md': [
      '# Straddle Go Live review',
      '',
      'Status: ready',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      'Result: ready',
      '',
      '## Blocking gaps',
      '| Row | Result | Evidence | Fix |',
      '| --- | --- | --- | --- |',
      '',
      '## Checklist',
      '| Section | Row | Result | Evidence |',
      '| --- | --- | --- | --- |',
      '| Configuration | Production key | pass | env var |',
    ].join('\n'),
  });

  const result = generatePrSummary(repo);
  assert.equal(result.ok, true);
  assert.equal(result.write.ok, true);

  const { summary } = result;
  assert.equal(summary.complete, true);
  assert.equal(summary.goLiveSkipped, false);
  assert.deepEqual(summary.passedSteps, ['Setup', 'Plan', 'Migrate', 'Integrate', 'Test', 'Go Live']);
  assert.deepEqual(summary.openSteps, []);
  assert.equal(summary.plans.length, 2);
  assert.equal(summary.plans[0]!.state, 'approved');
  assert.equal(summary.plans[0]!.hash, `sha256:${plan.hash.slice(0, 16)}`);
  assert.equal(summary.plans[1]!.state, 'approved');
  assert.equal(summary.plans[1]!.hash, `sha256:${migPlan.hash.slice(0, 16)}`);

  assert.deepEqual(summary.sandboxIds.records, [
    { file: 'straddle-integration-report.md', label: 'create customer', id: custId, origin: 'created' },
    { file: 'straddle-test-evidence.md', label: 'charge', id: chargeId, origin: 'created' },
  ]);
  assert.equal(summary.sandboxIds.excludedCount, 1);
  assert.ok(!summary.markdown.includes(oldRunChargeId));
  assert.ok(!summary.markdown.includes('not-a-uuid-token'));

  assert.equal(summary.paymentReview.state, 'present');
  assert.equal(summary.paymentReview.verdict, 'findings');
  assert.equal(summary.paymentReview.planHashAlignment, 'matches');
  assert.equal(summary.paymentReview.counts.medium, 1);
  assert.equal(summary.paymentReview.codeHash, `sha256:${codeHash.slice(0, 16)}`);

  const written = readFileSync(join(repo, PR_SUMMARY_FILE), 'utf8');
  assert.equal(written, summary.markdown);
  assert.equal(redact(written), written);
  assert.match(written, /Status: Complete\n/);
  assert.match(written, /src\/payments\/router\.ts/);
  assert.match(written, /Every Sandbox write was in an approved preview row/);
});

test('completed run with Go Live skipped marks Go Live skipped and never claims Go Live passed', () => {
  const repo = nextRepo();
  const plan = makePlan();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.client = 'cursor';
  receipt.mode = 'manual';
  receipt.state = 'completed';
  receipt.stateReason = 'you finished after Test and skipped Go Live';
  saveReceipt(receipt);
  appendEvents(join(repo, WIZARD_DIR, 'events.jsonl'), [
    { at: '2026-10-01T11:00:00.000Z', kind: 'go-live-skipped', planHash: plan.hash },
  ]);
  writeFiles(repo, {
    'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n',
    'straddle-integration-plan.md': plan.text,
    'straddle-integration-report.md': `# Straddle integration report\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${plan.hash}\n`,
    'straddle-test-evidence.md': `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${plan.hash}\nLatest run: r1\n\n## Run r1, 2026-10-01\n\n- Target: offline synthetic localhost http://127.0.0.1:4010\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | 0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e | ch-1 | platform | paid | SDK | no | created |\n`,
  });

  const built = buildPrSummary(repo);
  assert.equal(built.ok, true);
  assert.equal(built.summary.complete, true);
  assert.equal(built.summary.goLiveSkipped, true);
  assert.deepEqual(built.summary.passedSteps, ['Setup', 'Plan', 'Integrate', 'Test']);
  assert.deepEqual(built.summary.skippedSteps, ['Go Live']);
  assert.deepEqual(built.summary.openSteps, []);
  assert.equal(built.summary.goLive.state, 'skipped');
  assert.deepEqual(built.summary.sandboxIds.records, []);
  assert.deepEqual(built.summary.sandboxIds.synthetic, ['straddle-test-evidence.md']);
  assert.match(built.summary.markdown, /Status: Complete \(Go Live skipped\)/);
  assert.match(built.summary.markdown, /offline synthetic upstream/);
  assert.match(built.summary.markdown, /`straddle-wizard go-live`/);

  const wrapped = generatePrSummary(repo, [], { STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
  assert.equal(wrapped.ok, true);
  assert.equal(wrapped.summary.goLive.state, 'skipped');
  assert.match(wrapped.summary.goLive.detail, /`straddle wizard go-live`/);
  assert.match(readFileSync(join(repo, PR_SUMMARY_FILE), 'utf8'), /`straddle wizard go-live`/);
});

test('incomplete run with edited-after-approval plan, Go Live gaps, and missing review lists passed vs open honestly', () => {
  const repo = nextRepo();
  const editedPlan = makePlan({ approved: true, editAfterApproval: true });
  writeFiles(repo, {
    'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n',
    'straddle-integration-plan.md': editedPlan.text,
    'straddle-go-live-report.md': [
      '# Straddle Go Live review',
      '',
      'Status: not ready (no Production webhook secret)',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${editedPlan.hash}`,
      'Result: not_ready',
      '',
      '## Blocking gaps',
      '| Row | Result | Evidence | Fix |',
      '| --- | --- | --- | --- |',
      '| Production webhook secret | fail | env missing | Set STRADDLE_WEBHOOK_SECRET in Production |',
      '',
      '## Checklist',
      '| Section | Row | Result | Evidence |',
      '| --- | --- | --- | --- |',
      '| Configuration | API key | pass | present |',
      '| Notifications | Webhook secret | fail | missing |',
      '',
      '## Verify before merging',
      '- [ ] No production resource was created, changed, or deleted.',
    ].join('\n'),
  });

  const built = buildPrSummary(repo);
  assert.equal(built.ok, true);
  assert.equal(built.summary.complete, false);
  assert.equal(built.summary.receiptState, null);
  assert.deepEqual(built.summary.passedSteps, ['Setup']);
  assert.deepEqual(built.summary.openSteps, ['Plan', 'Integrate', 'Test', 'Go Live']);
  assert.equal(built.summary.plans[0]!.state, 'modified-after-approval');
  assert.equal(built.summary.plans[0]!.hash, null);
  assert.equal(built.summary.paymentReview.state, 'not-run');
  assert.equal(built.summary.goLive.state, 'present');
  assert.equal(built.summary.goLive.blockingGaps.length, 1);
  assert.equal(built.summary.goLive.remainingChecklist.length, 1);
  assert.equal(built.summary.scope.changedFiles.length, 0);
  assert.equal(built.summary.scope.plannedFiles.length, 2);
  assert.deepEqual(built.summary.verifyChecklist, ['- [ ] No production resource was created, changed, or deleted.']);
  assert.match(built.summary.markdown, /Incomplete \(4 of 5 steps open\)/);
  assert.match(built.summary.markdown, /NOT APPROVED \(edited after approval\)/);
  assert.match(built.summary.markdown, /No changed files recorded yet\. Planned file changes:/);
  assert.match(built.summary.markdown, /Set STRADDLE_WEBHOOK_SECRET in Production/);
  assert.equal(existsSync(join(repo, WIZARD_DIR)), false);
});

test('an approved migration plan cannot verify the payment review when the integration plan changed', () => {
  const repo = nextRepo();
  const plan = makePlan({ editAfterApproval: true });
  writeFiles(repo, {
    'straddle-integration-plan.md': plan.text,
    'straddle-migration-plan.md': makeMigrationPlan().text,
    'straddle-payment-review.md': `Status: clean\nPlan hash: ${plan.hash}\n`,
  });
  const result = buildPrSummary(repo);
  assert.equal(result.ok, true);
  assert.equal(result.summary.paymentReview.state, 'present');
  assert.equal(result.summary.paymentReview.planHashAlignment, 'unverified');
  assert.match(result.summary.markdown, /no approved integration plan to compare/);
});

test('a saved greenfield run keeps its steps and lists only settled payment choices', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  receipt.context.choices = { products: 'not decided', integrationType: 'direct', sdk: 'Go', notificationPath: 'not decided' };
  saveReceipt(receipt);
  writeFiles(repo, { 'straddle-migration-report.md': 'Status: partial\n' });
  const result = buildPrSummary(repo);
  assert.equal(result.ok, true);
  assert.ok(!result.summary.openSteps.includes('Migrate'));
  assert.deepEqual(result.summary.scope.decisions.map((d) => d.value), ['direct', 'Go']);
});

test('summary keeps recommended defaults and Wizard defaults out of confirmed decisions', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  receipt.context.notificationSource = 'default';
  saveReceipt(receipt);
  const planText = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | buyer checkout |',
    '| | Notification path | webhook endpoint | assumption (default) | public HTTPS endpoint |',
    '',
  ].join('\n');
  writeFiles(repo, { 'straddle-integration-plan.md': planText });
  const result = buildPrSummary(repo);
  assert.equal(result.ok, true);
  assert.equal(result.summary.scope.decisions.some((d) => d.label === 'Notification path'), false);
  assert.deepEqual(
    result.summary.scope.recommendations,
    [{ label: 'Notification path', value: 'webhook endpoint', source: 'straddle-integration-plan.md (assumption (default))' }],
  );
  assert.match(result.summary.markdown, /### Recommendations and assumptions\n\n- Notification path: webhook endpoint \(straddle-integration-plan\.md \(assumption \(default\)\)\)/);
});

test('summary surfaces developer FIFO choice as confirmed when the plan only recommends HTTP POST', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'FIFO endpoint' };
  receipt.context.notificationSource = 'developer';
  saveReceipt(receipt);
  const planText = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | buyer checkout |',
    '| | Notification path | webhook endpoint | assumption (default) | public HTTPS endpoint |',
    '',
  ].join('\n');
  writeFiles(repo, { 'straddle-integration-plan.md': planText });
  const result = buildPrSummary(repo);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.summary.scope.decisions.find((d) => d.label === 'Notification path'),
    { label: 'Notification path', value: 'FIFO endpoint', source: 'saved run' },
  );
  assert.equal(result.summary.scope.recommendations.some((d) => d.label === 'Notification path'), false);
  assert.match(result.summary.markdown, /- Notification path: FIFO endpoint \(saved run\)/);
});

test('summary places auto-detected receipt SDK in recommendations with Wizard detected and keeps explicit or legacy SDK confirmed', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  receipt.context.sdkSource = 'detected';
  receipt.context.notificationSource = 'default';
  saveReceipt(receipt);

  const detected = buildPrSummary(repo);
  assert.equal(detected.ok, true);
  assert.deepEqual(
    detected.summary.scope.decisions.map((d) => [d.label, d.value]),
    [['Products', 'charges'], ['Integration type', 'direct']],
  );
  assert.deepEqual(detected.summary.scope.recommendations, [
    { label: 'SDK', value: 'TypeScript', source: 'Wizard detected' },
    { label: 'Notification path', value: 'webhook endpoint', source: 'Wizard default' },
  ]);
  assert.match(detected.summary.markdown, /- SDK: TypeScript \(Wizard detected\)/);

  receipt.context.sdkSource = 'developer';
  saveReceipt(receipt);
  const explicit = buildPrSummary(repo);
  assert.equal(explicit.ok, true);
  assert.deepEqual(
    explicit.summary.scope.decisions.map((d) => [d.label, d.value, d.source]),
    [['Products', 'charges', 'saved run'], ['Integration type', 'direct', 'saved run'], ['SDK', 'TypeScript', 'saved run']],
  );
  assert.equal(explicit.summary.scope.recommendations.some((d) => d.label === 'SDK'), false);

  delete receipt.context.sdkSource;
  saveReceipt(receipt);
  const legacy = buildPrSummary(repo);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.summary.scope.decisions.some((d) => d.label === 'SDK' && d.value === 'TypeScript'), true);
  assert.equal(legacy.summary.scope.recommendations.some((d) => d.label === 'SDK'), false);
});

test('summary captures all plan decision rows (confirmed, recommendations, open), never re-promotes reopened rows from receipts, and vetoes legacy adopted plans', () => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.providers = [];
  receipt.context.existingGoal = 'adopt';
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  receipt.context.notificationSource = 'default';
  saveReceipt(receipt);
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | initial |',
    '| 1 | Products | open (round 2) | open | revisiting scope |',
    '| 2 | Integration type | direct | inferred from src/client.ts:8 | single key |',
    '| 3 | Customer phone | E.164 required | developer | KYC rule |',
    '| | Duplicate events | store event_id durably | default (receiving-webhooks.md) | idempotent consumer |',
    '| 4 | Retry policy | open (round 1) | open | awaiting ops |',
    '',
  ].join('\n');
  const planHash = approvalHash(draftPlan);
  const legacyApproved = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${planHash}`);
  writeFiles(repo, { 'straddle-integration-plan.md': legacyApproved });

  const result = buildPrSummary(repo);
  assert.equal(result.ok, true);
  assert.equal(result.summary.plans[0]!.state, 'unapproved');
  assert.deepEqual(
    result.summary.scope.decisions.map((d) => [d.label, d.value]),
    [['Customer phone', 'E.164 required'], ['SDK', 'TypeScript']],
  );
  assert.deepEqual(
    result.summary.scope.recommendations.map((d) => [d.label, d.value]),
    [
      ['Integration type', 'direct'],
      ['Duplicate events', 'store event_id durably'],
      ['Notification path', 'webhook endpoint'],
    ],
  );
  assert.deepEqual(
    result.summary.scope.openDecisions.map((d) => [d.label, d.value]),
    [['Products', 'open (round 2)'], ['Retry policy', 'open (round 1)']],
  );
  assert.match(result.summary.markdown, /### Open decisions\n\n- Products: open \(round 2\) \(straddle-integration-plan\.md \(open\)\)\n- Retry policy: open \(round 1\) \(straddle-integration-plan\.md \(open\)\)/);
});

test('unapproved Draft plan is explicitly flagged as NOT APPROVED', () => {
  const repo = nextRepo();
  const draft = makePlan({ approved: false });
  writeFiles(repo, { 'straddle-integration-plan.md': draft.text });
  const built = buildPrSummary(repo);
  assert.equal(built.ok, true);
  assert.equal(built.summary.plans[0]!.state, 'unapproved');
  assert.match(built.summary.markdown, /NOT APPROVED - Plan state: Draft/);
});

test('empty repo with neither receipt nor contract files fails cleanly', () => {
  const repo = nextRepo();
  const built = buildPrSummary(repo);
  assert.equal(built.ok, false);
  assert.match(built.reason, /No Straddle receipt or contract files found/);
  assert.match(built.reason, /Run `straddle-wizard` first/);
});

test('hostile redaction suite strips all secret, PII, paykey, path, and ANSI canaries from markdown, JSON, and written file', () => {
  const repo = nextRepo();
  const canaries = {
    skLive: ['sk', 'live', 'CANARY998877665544'].join('_'),
    skSandbox: ['sk', 'sandbox', 'CANARY112233445566'].join('_'),
    pkKey: ['pk', 'live', 'CANARYPUB77665544'].join('_'),
    whsec: ['whsec', 'CANARYWEBHOOKSECRET99'].join('_'),
    rawPaykey: 'pk7.canarypaykey.tokenpart.998877',
    namedPaykeyVal: 'CANARY_NAMED_PAYKEY_VALUE_42',
    bearer: 'CANARY_BEARER_TOKEN_SECRET_99',
    basic: 'Q0FOQVJZX0JBU0lDX1NFQ1JFVA==',
    jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJjYW5hcnkifQ', 'CANARYJWTSIG123456'].join('.'),
    email: 'canary.victim@example.com',
    ssn: '123-45-6789',
    ein: '12-3456789',
    phoneUs: '(415) 555-0199',
    phoneE164: '+14155550188',
    accountNum: '000987654321',
    routingNum: '021000021',
    homeUser: '/Users/canarydev/secret-repo',
    ansiSplitSecret: ['sk', 'live', 'CANARYANSISPLIT77'].join('_'),
  };

  const plan = makePlan({
    approved: true,
    extraDecision: [
      `| 6 | Bank connection | Bridge via ${canaries.homeUser} and ${canaries.email} | developer | contact ${canaries.phoneUs} |`,
      `| 7 | Retry policy | exponential backoff | inferred from ${canaries.homeUser}/src/retry.ts:4 (${canaries.skLive}) | ops |`,
      `| 8 | Open item ${canaries.homeUser} | open (${canaries.email}) | open (${canaries.whsec}) | pending |`,
    ].join('\n'),
  });
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.client = 'cursor';
  receipt.mode = 'manual';
  receipt.state = 'blocked';
  receipt.stateReason = 'placeholder';
  saveReceipt(receipt);
  // Plant raw unredacted secrets and ANSI escapes directly in receipt.json to verify summary.ts redacts untrusted disk state.
  const receiptFile = join(repo, WIZARD_DIR, 'receipt.json');
  const rawReceipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  rawReceipt.stateReason = `failed with \x1b[31m${canaries.skLive}\x1b[0m and sk_\x1b[31mlive_CANARYANSISPLIT77\x1b[0m Bearer ${canaries.bearer}`;
  writeFileSync(receiptFile, JSON.stringify(rawReceipt, null, 2));

  writeFiles(repo, {
    'straddle-setup.md': `# Straddle Setup report\n\nStatus: blocked (key \x1b[31m${canaries.skSandbox}\x1b[0m and ${canaries.pkKey})\n`,
    'straddle-integration-plan.md': plan.text,
    'straddle-integration-report.md': [
      '# Straddle integration report',
      '',
      'Status: complete',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      '',
      '## Changed files',
      '| File | Change, in one line | Plan row |',
      '| --- | --- | --- |',
      `| \`src/pay.ts\` | uses paykey: ${canaries.namedPaykeyVal}, ${canaries.rawPaykey}, Basic ${canaries.basic} | 1 |`,
      '',
      '## Sandbox writes run',
      '| # | Operation | Tool | Acting account | External ID | Idempotency key | Result | ID | Created or reused | Approved at |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| 1 | create charge | SDK | platform | c1 | k1 | 201 | ${canaries.whsec} | created | 10:00 |`,
    ].join('\n'),
    'straddle-payment-review.md': [
      '# Straddle payment review',
      '',
      'Status: findings',
      `Plan hash: ${plan.hash}`,
      'Code hash: none',
      'Session files reviewed: 1',
      '',
      '## Findings',
      '| Severity | File:line | Impact | Fix |',
      '| --- | --- | --- | --- |',
      `| High | ${canaries.homeUser}/src/pay.ts:9 | Leaks JWT ${canaries.jwt}, SSN ${canaries.ssn}, EIN ${canaries.ein} | Strip PII |`,
    ].join('\n'),
    'straddle-go-live-report.md': [
      '# Straddle Go Live review',
      '',
      `Status: not ready (account number: ${canaries.accountNum}, routing: ${canaries.routingNum})`,
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      'Result: not_ready',
      '',
      '## Blocking gaps',
      '| Row | Result | Evidence | Fix |',
      '| --- | --- | --- | --- |',
      `| Webhook secret | fail | ${canaries.whsec} phone ${canaries.phoneE164} \x1b]0;evil-title\x07 | Rotate secret |`,
    ].join('\n'),
  });

  const result = generatePrSummary(repo);
  assert.equal(result.ok, true);
  assert.equal(result.write.ok, true);

  const written = readFileSync(join(repo, PR_SUMMARY_FILE), 'utf8');
  const serializedJson = JSON.stringify(result.summary, null, 2);

  for (const [name, canary] of Object.entries(canaries)) {
    assert.ok(!result.summary.markdown.includes(canary), `canary ${name} leaked into markdown`);
    assert.ok(!written.includes(canary), `canary ${name} leaked into written file`);
    assert.ok(!serializedJson.includes(canary), `canary ${name} leaked into JSON`);
  }
  assert.doesNotMatch(written, /\x1b|\x07/, 'ANSI/control characters leaked into written file');
  assert.doesNotMatch(serializedJson, /\\u001b|\\u0007/, 'ANSI/control characters leaked into JSON');
  assert.equal(redact(written), written);
});

test('writePrSummary refuses symlinks, directories, FIFOs, and --exclude matches without modifying targets', () => {
  const repo = nextRepo();
  const outside = tempDir('summary-outside');
  const target = join(outside, 'secret.txt');
  writeFileSync(target, 'ORIGINAL_CONTENT\n');

  const dest = join(repo, PR_SUMMARY_FILE);
  symlinkSync(target, dest);
  const symRes = writePrSummary(repo, '# Summary\n');
  assert.equal(symRes.ok, false);
  assert.match(symRes.reason, /isn't a regular file/);
  assert.equal(lstatSync(dest).isSymbolicLink(), true);
  assert.equal(readFileSync(target, 'utf8'), 'ORIGINAL_CONTENT\n');

  const dirRepo = nextRepo();
  mkdirSync(join(dirRepo, PR_SUMMARY_FILE));
  const dirRes = writePrSummary(dirRepo, '# Summary\n');
  assert.equal(dirRes.ok, false);
  assert.match(dirRes.reason, /isn't a regular file/);

  const exclRepo = nextRepo();
  const exclRes = writePrSummary(exclRepo, '# Summary\n', [PR_SUMMARY_FILE]);
  assert.equal(exclRes.ok, false);
  assert.match(exclRes.reason, /--exclude/);
  assert.equal(existsSync(join(exclRepo, PR_SUMMARY_FILE)), false);

  const fifoRepo = nextRepo();
  const fifoPath = join(fifoRepo, PR_SUMMARY_FILE);
  execFileSync('mkfifo', [fifoPath]);
  const fifoRes = writePrSummary(fifoRepo, '# Summary\n');
  assert.equal(fifoRes.ok, false);
  assert.match(fifoRes.reason, /isn't a regular file/);

  const notDirectory = join(repo, 'operator@example.org');
  writeFileSync(notDirectory, '');
  const failed = writePrSummary(notDirectory, '# Summary\n');
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /ENOTDIR/);
  assert.ok(!failed.reason.includes('operator@example.org'));

  const secretRepo = nextRepo();
  const plan = makePlan();
  writeFiles(secretRepo, { 'straddle-integration-plan.md': plan.text });
  writeFileSync(join(outside, 'secret-review.md'), '# Straddle payment review\n\nStatus: findings\n\n## Findings\n| Severity | File:line | Impact | Fix |\n| --- | --- | --- | --- |\n| High | a.ts:1 | SYMLINK_SENTINEL_LEAK | fix |\n');
  symlinkSync(join(outside, 'secret-review.md'), join(secretRepo, 'straddle-payment-review.md'));
  const built = buildPrSummary(secretRepo, ['straddle-integration-plan.md']);
  assert.equal(built.ok, false);
  assert.ok(!built.reason.includes('SYMLINK_SENTINEL_LEAK'));

  const builtWithPlan = buildPrSummary(secretRepo);
  assert.equal(builtWithPlan.ok, true);
  assert.equal(builtWithPlan.summary.paymentReview.state, 'skipped');
  assert.ok(!builtWithPlan.summary.markdown.includes('SYMLINK_SENTINEL_LEAK'));
});

test('wizard summary CLI prints redacted markdown, supports --dir/--exclude/--json, and exits 1 when missing or blocked', async () => {
  const emptyRepo = nextRepo();
  const env = { STRADDLE_WIZARD_COMMAND: 'wizard; echo injected' };
  const missing = await runWizard(['summary', '--dir', emptyRepo], { cwd: tempDir('summary-cwd'), env });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No Straddle receipt or contract files found/);
  assert.match(missing.stderr, /Run `straddle-wizard` first/);
  assert.doesNotMatch(missing.stderr, /injected/);

  const missingJson = await runWizard(['summary', '--dir', emptyRepo, '--json'], { cwd: tempDir('summary-cwd-json'), env });
  assert.equal(missingJson.code, 1);
  const missingResult = JSON.parse(missingJson.stdout);
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.error, /Run `straddle-wizard` first/);
  assert.doesNotMatch(missingJson.stdout, /injected/);

  const repo = nextRepo();
  const plan = makePlan();
  const secretCanary = ['sk', 'live', 'CLICANARY11223344'].join('_');
  writeFiles(repo, {
    'straddle-setup.md': `# Straddle Setup report\n\nStatus: complete\n`,
    'straddle-integration-plan.md': plan.text,
    'straddle-integration-report.md': [
      '# Straddle integration report',
      '',
      'Status: complete',
      'Plan: straddle-integration-plan.md',
      `Plan hash: ${plan.hash}`,
      '',
      '## Changed files',
      '| File | Change, in one line | Plan row |',
      '| --- | --- | --- |',
      `| \`src/straddle.ts\` | client setup (${secretCanary}) | 1 |`,
    ].join('\n'),
  });

  const mdRun = await runWizard(['summary', '--dir', repo], { cwd: tempDir('summary-caller') });
  assert.equal(mdRun.code, 0, mdRun.stderr);
  const onDisk = readFileSync(join(repo, PR_SUMMARY_FILE), 'utf8');
  assert.equal(mdRun.stdout, onDisk);
  assert.ok(!mdRun.stdout.includes(secretCanary));
  assert.ok(!onDisk.includes(secretCanary));
  assert.match(mdRun.stdout, /# Straddle PR & Compliance Summary/);
  assert.match(mdRun.stdout, new RegExp(`sha256:${plan.hash.slice(0, 16)}`));

  const jsonRun = await runWizard(['summary', '--dir', repo, '--json'], { cwd: tempDir('summary-caller-json') });
  assert.equal(jsonRun.code, 0, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.written, true);
  assert.equal(parsed.summaryFile, PR_SUMMARY_FILE);
  assert.ok(!jsonRun.stdout.includes(secretCanary));
  assert.equal(parsed.plans[0].state, 'approved');

  const exclRun = await runWizard(['summary', '--dir', repo, '--exclude', PR_SUMMARY_FILE], { cwd: tempDir('summary-caller-excl') });
  assert.equal(exclRun.code, 1);
  assert.match(exclRun.stderr, /--exclude/);
  assert.equal(exclRun.stdout, onDisk);

  const symRepo = nextRepo();
  writeFiles(symRepo, { 'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n' });
  const outside = tempDir('summary-cli-sym');
  const target = join(outside, 'target.txt');
  writeFileSync(target, 'UNTOUCHED\n');
  symlinkSync(target, join(symRepo, PR_SUMMARY_FILE));
  const symRun = await runWizard(['summary', '--dir', symRepo], { cwd: symRepo });
  assert.equal(symRun.code, 1);
  assert.match(symRun.stderr, /isn't a regular file/);
  assert.equal(readFileSync(target, 'utf8'), 'UNTOUCHED\n');
});

test('summary is styled in a capable terminal, while the file, --plain, --json and other terminals keep the Markdown', tuiTestOptions(20_000), async () => {
  const repo = nextRepo();
  const plan = makePlan();
  const secret = ['sk', 'live', 'SCROLLBACK11223344'].join('_');
  writeFiles(repo, {
    'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n',
    'straddle-integration-plan.md': plan.text,
    'straddle-integration-report.md': [
      '# Straddle integration report', '', 'Status: complete', 'Plan: straddle-integration-plan.md', `Plan hash: ${plan.hash}`, '',
      '## Changed files', '| File | Change, in one line | Plan row |', '| --- | --- | --- |', `| \`src/straddle.ts\` | client setup (${secret}) | 1 |`,
    ].join('\n'),
  });
  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    runWizard(['summary', '--dir', repo, ...args], { cwd: repo, tty: true, env: { TERM: 'xterm-256color', ...env } });

  const styled = await run();
  assert.equal(styled.code, 0, styled.stderr);
  const file = join(repo, PR_SUMMARY_FILE);
  const markdown = readFileSync(file, 'utf8');
  assert.match(markdown, /^# Straddle PR & Compliance Summary$/m);
  assert.match(styled.stdout, /\x1b\[[0-9;]*m/);
  assert.doesNotMatch(styled.stdout, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
  const text = stripAnsi(styled.stdout);
  assert.match(text, /^Straddle PR & Compliance Summary$/m);
  assert.match(text, /src\/straddle\.ts/);
  assert.doesNotMatch(text, /^#|\*\*|SCROLLBACK11223344/m);

  for (const [args, env] of [[['--plain'], {}], [[], { CI: '1' }], [[], { TERM: 'dumb' }]] as const) {
    assert.equal((await run([...args], env)).stdout, markdown, JSON.stringify([args, env]));
  }
  assert.equal(JSON.parse((await run(['--json'])).stdout).markdown, markdown);
  assert.equal(readFileSync(file, 'utf8'), markdown);

  const blocked = await run(['--exclude', PR_SUMMARY_FILE]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /--exclude/);
  assert.equal(blocked.stdout, styled.stdout);
});

test('completed journey and finishWithoutGoLive write straddle-pr-summary.md and degrade gracefully when blocked', async () => {
  const fake = fakeClients('✓ Logged in as dev@example.com');
  const env = {
    STRADDLE_API_KEY: ['sk', 'sandbox', 'dummy000000'].join('_'),
    STRADDLE_ENVIRONMENT: 'sandbox',
    STRADDLE_WIZARD_BUNDLE: bundleWithoutReview(),
    ...fake.env,
  };
  const plan = makePlan();
  const chargeId = '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e';

  const setupRepo = nextRepo();
  writeFiles(setupRepo, { 'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n' });
  const setupRun = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], {
    cwd: setupRepo,
    env,
    input: ['1', '1', '1', '1', '1', '1'],
  });
  assert.equal(setupRun.code, 0, setupRun.stdout + setupRun.stderr);
  assert.match(setupRun.stdout, /PR summary\s+straddle-pr-summary\.md \(run `straddle-wizard summary` to regenerate\)/);
  assert.equal(existsSync(join(setupRepo, PR_SUMMARY_FILE)), true);
  assert.match(readFileSync(join(setupRepo, PR_SUMMARY_FILE), 'utf8'), /# Straddle PR & Compliance Summary/);

  const blockedRepo = nextRepo();
  writeFiles(blockedRepo, { 'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n' });
  const outside = tempDir('journey-summary-sym');
  const target = join(outside, 'keep.txt');
  writeFileSync(target, 'KEEP_ME\n');
  symlinkSync(target, join(blockedRepo, PR_SUMMARY_FILE));
  const blockedRun = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], {
    cwd: blockedRepo,
    env,
    input: ['1', '1', '1', '1', '1', '1'],
  });
  assert.equal(blockedRun.code, 0, blockedRun.stdout + blockedRun.stderr);
  assert.match(blockedRun.stdout, /PR summary\s+not written \(straddle-pr-summary\.md in the repository isn't a regular file/);
  assert.equal(readFileSync(target, 'utf8'), 'KEEP_ME\n');

  const skipRepo = nextRepo();
  writeFiles(skipRepo, {
    'straddle-setup.md': '# Straddle Setup report\n\nStatus: complete\n',
    'straddle-integration-plan.md': plan.text,
    'straddle-integration-report.md': `# Straddle integration report\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${plan.hash}\n`,
    'straddle-test-evidence.md': `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${plan.hash}\nLatest run: r1\nTest charge: ${chargeId}\n\n## Run r1, 2026-10-01\n\n- Target: Straddle Sandbox\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | ${chargeId} | ch-1 | platform | paid | SDK | no | created |\n`,
  });
  const skipReceipt = newReceipt({ repo: skipRepo, program: 'integration', pid: process.pid });
  skipReceipt.client = 'cursor';
  skipReceipt.mode = 'manual';
  skipReceipt.state = 'ready';
  skipReceipt.stateReason = 'next: Go Live';
  saveReceipt(skipReceipt);

  const finishRun = await runWizard(['resume'], { cwd: skipRepo, env, input: ['2'] });
  assert.equal(finishRun.code, 0, finishRun.stdout + finishRun.stderr);
  assert.match(finishRun.stdout, /PR summary written to straddle-pr-summary\.md/);
  const skipSummary = readFileSync(join(skipRepo, PR_SUMMARY_FILE), 'utf8');
  assert.match(skipSummary, /Status: Complete \(Go Live skipped\)/);
  assert.ok(skipSummary.includes(chargeId));
});

test('summary reports unapproved and modified adopted baselines as NOT APPROVED without promoting inferred decisions, and verifies approved adopted baselines cleanly', () => {
  const adoptedDraft = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '- Plan origin: adopted',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Integration type | direct | assumption | single key |',
    '| 2 | Products | charges | inferred from src/charges.ts:2 | SDK call |',
    '| 3 | Notification path | open (round 1) | open | pending |',
    '',
  ].join('\n');

  const draftRepo = nextRepo();
  const adoptReceipt = newReceipt({ repo: draftRepo, program: 'adopt', pid: process.pid });
  adoptReceipt.state = 'ready';
  adoptReceipt.stateReason = 'next: Plan';
  saveReceipt(adoptReceipt);
  writeFiles(draftRepo, { 'straddle-integration-plan.md': adoptedDraft });

  const draftSummary = buildPrSummary(draftRepo);
  assert.equal(draftSummary.ok, true);
  assert.equal(draftSummary.summary.complete, false);
  assert.equal(draftSummary.summary.plans[0]!.state, 'unapproved');
  assert.equal(draftSummary.summary.plans[0]!.hash, null);
  assert.deepEqual(draftSummary.summary.scope.decisions, []);
  assert.match(draftSummary.summary.markdown, /NOT APPROVED - Plan state: Draft \(adopted baseline; requires review and approval\)/);

  const confirmedPlan = adoptedDraft
    .replace('| 1 | Integration type | direct | assumption | single key |', '| 1 | Integration type | direct | developer | confirmed |')
    .replace('| 2 | Products | charges | inferred from src/charges.ts:2 | SDK call |', '| 2 | Products | charges | developer | confirmed |')
    .replace('| 3 | Notification path | open (round 1) | open | pending |', '| 3 | Notification path | webhook endpoint | developer | confirmed |');
  const hash = approvalHash(confirmedPlan);
  const approvedAdopted = confirmedPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-10, "approved", recorded by straddle-plan, sha256 ${hash}`);

  const modifiedRepo = nextRepo();
  writeFiles(modifiedRepo, { 'straddle-integration-plan.md': approvedAdopted.replace('confirmed', 'edited') });
  const modifiedSummary = buildPrSummary(modifiedRepo);
  assert.equal(modifiedSummary.ok, true);
  assert.equal(modifiedSummary.summary.plans[0]!.state, 'modified-after-approval');
  assert.equal(modifiedSummary.summary.plans[0]!.hash, null);
  assert.match(modifiedSummary.summary.markdown, /NOT APPROVED \(edited after approval\)/);

  const approvedRepo = nextRepo();
  writeFiles(approvedRepo, {
    'straddle-integration-plan.md': approvedAdopted,
    'straddle-test-evidence.md': `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${hash}\nLatest run: r1\n\n## Run r1, 2026-12-10\n\n- Target: Straddle Sandbox\n`,
    'straddle-go-live-report.md': `# Straddle Go Live review\n\nStatus: ready\nPlan: straddle-integration-plan.md\nPlan hash: ${hash}\nResult: ready\n`,
  });
  const approvedSummary = buildPrSummary(approvedRepo);
  assert.equal(approvedSummary.ok, true);
  assert.equal(approvedSummary.summary.plans[0]!.state, 'approved');
  assert.equal(approvedSummary.summary.plans[0]!.hash, `sha256:${hash.slice(0, 16)}`);
  assert.equal(approvedSummary.summary.goLive.state, 'present');
  assert.equal(approvedSummary.summary.goLive.planHashAlignment, 'matches');
  assert.deepEqual(
    approvedSummary.summary.scope.decisions.map((d) => [d.label, d.value]),
    [['Products', 'charges'], ['Integration type', 'direct'], ['Notification path', 'webhook endpoint']],
  );
});

test('summary tracks completed wizard add runs from additive artifacts and binds payment review to straddle-add-plan.md', () => {
  const repo = nextRepo();
  const greenPlan = makePlan();
  const addDraft = [
    '# Straddle additive plan',
    '',
    '## Status',
    '',
    '- Plan origin: additive',
    '- Target capability: payouts',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## File changes',
    '',
    '| File | Change |',
    '| --- | --- |',
    '| src/payouts.ts | add payout creation |',
    '',
  ].join('\n');
  const addHash = approvalHash(addDraft);
  const addApproved = addDraft
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-11, "approved", recorded by straddle-plan, sha256 ${addHash}`);
  const payoutId = '11111111-2222-4333-8444-555555555555';
  writeFiles(repo, {
    'straddle-integration-plan.md': greenPlan.text,
    'straddle-integration-report.md': 'Status: complete\n\n## Changed files\n\n| File | Change |\n| --- | --- |\n| prior.ts | earlier integration |\n',
    'straddle-go-live-report.md': 'Status: ready\nResult: ready for Production\n\n## Verify before merging\n\n- [ ] Earlier release checklist\n',
    'straddle-add-plan.md': addApproved,
    'straddle-add-report.md': `# Straddle integration report\n\nStatus: complete\nPlan: straddle-add-plan.md\nPlan hash: ${addHash}\n\n## Changed files\n\n| File | Change, in one line |\n| --- | --- |\n| src/payouts.ts | added payouts |\n`,
    'straddle-add-test-evidence.md': `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-add-plan.md\nPlan hash: ${addHash}\nLatest run: r2\n\n## Run r1, 2026-12-10\n\n### Server-side resources\n\n| Resource | ID | Created, reused, or observed |\n| --- | --- | --- |\n| payout | 33333333-2222-4333-8444-555555555555 | created |\n\n## Run r2, 2026-12-11\n\n- Target: Straddle Sandbox\n\n### Server-side resources\n\n| Resource | ID | Created, reused, or observed |\n| --- | --- | --- |\n| payout | ${payoutId} | created |\n\n## Verify before merging\n\n- [ ] Verify payouts\n`,
    'straddle-payment-review.md': `# Straddle payment review\n\nStatus: clean\nPlan hash: ${addHash}\nCode hash: ${'b'.repeat(64)}\nSession files reviewed: 1\n\n## Findings\n\n| Severity | File:line | Impact | Fix |\n| --- | --- | --- | --- |\n| none | - | - | - |\n`,
  });
  const receipt = newReceipt({ repo, program: 'add', pid: process.pid });
  receipt.client = 'cursor';
  receipt.mode = 'manual';
  receipt.state = 'completed';
  receipt.stateReason = 'added payouts; payment review: clean';
  receipt.context.addCapability = 'payouts';
  saveReceipt(receipt);

  const built = buildPrSummary(repo);
  assert.equal(built.ok, true);
  assert.equal(built.summary.program, 'add');
  assert.equal(built.summary.complete, true);
  assert.deepEqual(built.summary.passedSteps, ['Plan', 'Integrate', 'Test']);
  assert.equal(built.summary.plans[0]!.file, 'straddle-add-plan.md');
  assert.equal(built.summary.plans[0]!.state, 'approved');
  assert.equal(built.summary.paymentReview.state, 'present');
  if (built.summary.paymentReview.state === 'present') {
    assert.equal(built.summary.paymentReview.planHashAlignment, 'matches');
  }
  assert.deepEqual(built.summary.sandboxIds.records.map((r) => [r.file, r.id]), [['straddle-add-test-evidence.md', payoutId]]);
  assert.deepEqual(built.summary.sandboxIds.staleFiles, []);
  assert.deepEqual(built.summary.scope.changedFiles.map((f) => f.file), ['src/payouts.ts']);
  assert.equal(built.summary.goLive.state, 'not-run');
  assert.deepEqual(built.summary.verifyChecklist, ['- [ ] Verify payouts']);
  assert.deepEqual(built.summary.plans.map((plan) => plan.file), ['straddle-add-plan.md']);

  rmSync(join(repo, WIZARD_DIR, 'receipt.json'));
  const clone = buildPrSummary(repo);
  assert.equal(clone.ok, true);
  assert.equal(clone.summary.program, 'add');
  assert.equal(clone.summary.complete, true);
  assert.deepEqual(clone.summary.scope, built.summary.scope);
  assert.deepEqual(clone.summary.sandboxIds, built.summary.sandboxIds);
  assert.deepEqual(clone.summary.verifyChecklist, built.summary.verifyChecklist);
  assert.deepEqual(clone.summary.paymentReview, built.summary.paymentReview);
  assert.equal(clone.summary.goLive.state, 'not-run');

  rmSync(join(repo, 'straddle-add-report.md'));
  const evidence = join(repo, 'straddle-add-test-evidence.md');
  writeFileSync(evidence, readFileSync(evidence, 'utf8').replace(addHash, '0'.repeat(64)));
  const stale = buildPrSummary(repo);
  assert.equal(stale.ok, true);
  assert.deepEqual(stale.summary.sandboxIds.staleFiles, ['straddle-add-test-evidence.md']);
  assert.deepEqual(stale.summary.scope.plannedFiles.map((f) => [f.file, f.source]), [['src/payouts.ts', 'straddle-add-plan.md']]);
});
