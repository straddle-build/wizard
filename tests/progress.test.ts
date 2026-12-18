import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ObservedEvent } from '../src/events.ts';
import { section, splitTableRow, tableRows } from '../src/markdown.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';
import { ADD_CONTRACT_FILES, ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, CONTRACT_FILES, PROGRAMS, SKILL_ARTIFACTS, skillEditGateFor, skillRecordFor, skillRequiresFor, skillRoute, type SkillName } from '../src/programs.ts';
import { approvalHash, extractRecordedSandboxIds, formatProgramRunStatus, formatRunStatus, isAdoptedBaseline, nextStep, planApprovalFromText, planApprovalStatus, progress, statusLine } from '../src/progress.ts';
import { ROOT, nextRepo, writeFiles } from './helpers.ts';

const PLAN_BODY = '# Straddle integration plan\n\n## Status\n\n- Plan state: {state}\n- Approval: {approval}\n- Last reviewed: 2026-09-30\n\n## File changes\n\n| File | Change |\n| --- | --- |\n| src/straddle.ts | add client |\n';
const draftPlan = PLAN_BODY.replace('{state}', 'Draft').replace('{approval}', 'none');
const approve = (plan: string) => plan.replace('- Plan state: Draft', '- Plan state: Approved')
  .replace('- Approval: none', `- Approval: 2026-09-30, "approved", recorded by straddle-plan, sha256 ${approvalHash(plan)}`);
const approvedPlan = approve(draftPlan);
const hash = approvalHash(approvedPlan);
const report = (status: string, planHash = hash) => `# Straddle integration report\n\nStatus: ${status}\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\n\n## Changed files\n`;
const evidence = (status: string, planHash = hash) => `# Straddle test evidence\n\nStatus: ${status}\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\nLatest run: r1\nTest charge: 0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e\n\n## Run r1, 2026-09-29\n\n- Status: partial\n`;
const PROGRAM: SkillName[] = ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
const steps = PROGRAM.map((skill) => ({ skill, total: 5 }));

function next(files: Record<string, string>): string | null {
  const repo = nextRepo();
  writeFiles(repo, files);
  return nextStep(progress(repo, [], steps, [], true));
}

const done = {
  'straddle-setup.md': '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\nAPI key present: yes\n',
  'straddle-integration-plan.md': approvedPlan,
  'straddle-integration-report.md': report('complete'),
  'straddle-test-evidence.md': evidence('complete'),
  'straddle-go-live-report.md': `# Straddle Go Live review\n\nStatus: ready\nPlan: straddle-integration-plan.md\nPlan hash: ${hash}\nResult: ready\n`,
};

test('resume picks the first unfinished step from the files, in program order', () => {
  assert.equal(next({}), 'straddle-setup');
  assert.equal(next({ 'straddle-setup.md': 'Status: blocked (no Sandbox key)\n' }), 'straddle-setup');
  assert.equal(next({ ...done, 'straddle-integration-plan.md': draftPlan }), 'straddle-plan');
  assert.equal(next({ ...done, 'straddle-integration-report.md': report('partial (webhook route deferred)') }), 'straddle-integrate');
  const { 'straddle-integration-report.md': _report, ...withoutReport } = done;
  assert.equal(next(withoutReport), 'straddle-integrate');
  assert.equal(next({ ...done, 'straddle-integration-report.md': report('blocked (plan not approved)') }), 'straddle-integrate');
  assert.equal(next({ ...done, 'straddle-test-evidence.md': evidence('partial (1 failed)') }), 'straddle-test');
  assert.equal(next({ ...done, 'straddle-go-live-report.md': 'Status: not ready (no Production webhook secret)\n' }), 'straddle-go-live');
  assert.equal(next(done), null);
});

test('resume goes back to Plan when the plan changed after approval, and redoes a step recorded for an older plan', () => {
  const edited = approvedPlan.replace('add client', 'add client and payouts');
  assert.equal(next({ ...done, 'straddle-integration-plan.md': edited }), 'straddle-plan');
  assert.equal(next({ ...done, 'straddle-integration-plan.md': approvedPlan.replace(/sha256 [0-9a-f]{64}/, 'none') }), 'straddle-plan');

  const older = approvalHash(draftPlan.replace('add client', 'an earlier row'));
  assert.equal(next({ ...done, 'straddle-integration-report.md': report('complete', older) }), 'straddle-integrate');
  assert.equal(next({ ...done, 'straddle-test-evidence.md': evidence('complete', older) }), 'straddle-test');
  assert.equal(next({ ...done, 'straddle-go-live-report.md': done['straddle-go-live-report.md'].replace(hash, older) }), 'straddle-go-live');
});

test('where the Wizard sees no handoff (Cursor, Manual), the file alone ticks a step, but never a report made for an older plan', () => {
  const repo = nextRepo();
  const older = approvalHash(draftPlan.replace('add client', 'an earlier row'));
  writeFiles(repo, { ...done, 'straddle-integration-report.md': report('complete', older), 'straddle-test-evidence.md': evidence('complete', older), 'straddle-go-live-report.md': done['straddle-go-live-report.md'].replace(hash, older) });

  // Catches: a tick from `Status:` alone, without the plan hash check.
  assert.equal(statusLine(progress(repo, [], steps, [], false)), 'Setup ✓ · Plan ✓ · Integrate ▶ 0/5 · Test · Go Live');
});

const migrationReport = (status: string, planHash = hash) => `# Straddle migration report\n\nStatus: ${status}\nPlan: straddle-migration-plan.md\nPlan hash: ${planHash}\n\nProvider: Stripe\n`;
const withMigrate = [steps[0]!, steps[1]!, { skill: 'straddle-migrate' as const, total: 8 }, ...steps.slice(2)];

test('Migrate is finished when its report says migrated for the current migration plan, from the files alone', () => {
  const nextWithMigrate = (files: Record<string, string>, events: ObservedEvent[] = []) => {
    const repo = nextRepo();
    writeFiles(repo, files);
    return nextStep(progress(repo, [], withMigrate, events, true));
  };
  const migrated: ObservedEvent = { at: 't', kind: 'marker', key: 'm', marker: { kind: 'handoff', skill: 'straddle-migrate', status: 'migrated' } };
  const base = { ...done, 'straddle-migration-plan.md': approvedPlan };

  // No session events at all, as after a Cursor run or with .straddle-wizard/ gone: the report decides.
  assert.equal(nextWithMigrate({ ...base, 'straddle-migration-report.md': migrationReport('migrated') }), null);
  // An approved plan is not a finished migration, whatever the agent reported.
  assert.equal(nextWithMigrate(base, [migrated]), 'straddle-migrate');
  assert.equal(nextWithMigrate({ ...base, 'straddle-migration-report.md': migrationReport('awaiting_approval (rows 3-4)') }, [migrated]), 'straddle-migrate');
  assert.equal(nextWithMigrate({ ...base, 'straddle-migration-report.md': migrationReport('blocked (plan not approved)') }), 'straddle-migrate');
  // A changed and reapproved migration plan isn't implemented by the report made for the earlier one.
  const reapproved = approve(draftPlan.replace('add client', 'add client and payouts'));
  assert.equal(nextWithMigrate({ ...base, 'straddle-migration-plan.md': reapproved, 'straddle-migration-report.md': migrationReport('migrated') }, [migrated]), 'straddle-migrate');
});

test('a report\'s Plan: line names its plan however the path is written, so `./straddle-migration-plan.md` is checked against the migration plan', () => {
  const migrationPlan = approve(draftPlan.replace('add client', 'add Straddle beside Stripe'));
  const repo = nextRepo();
  writeFiles(repo, { ...done, 'straddle-migration-plan.md': migrationPlan, 'straddle-migration-report.md': migrationReport('migrated', approvalHash(migrationPlan)).replace('Plan: straddle-migration-plan.md', 'Plan: ./straddle-migration-plan.md') });

  const migrate = progress(repo, [], withMigrate, [], true).find((p) => p.skill === 'straddle-migrate')!;
  assert.deepEqual([migrate.finished, migrate.record!.detail], [true, 'Status: migrated, for the current approved plan']);
});

test('a failed Test or not-ready Go Live handoff never shows a tick, even when an earlier successful file is still on disk', () => {
  const repo = nextRepo();
  writeFiles(repo, done);
  const handoff = (skill: string, status: string): ObservedEvent => ({ at: 't', kind: 'marker', key: `${skill}-${status}`, marker: { kind: 'handoff', skill, status } });
  const earlier = [handoff('straddle-setup', 'ready'), handoff('straddle-plan', 'draft'), handoff('straddle-integrate', 'complete')];

  for (const [test, goLive] of [['failed', 'not_ready'], ['partial', 'blocked']]) {
    assert.equal(statusLine(progress(repo, [], steps, [...earlier, handoff('straddle-test', test!), handoff('straddle-go-live', goLive!)], true)), 'Setup ✓ · Plan ✓ · Integrate ✓ · Test · Go Live', `${test}, ${goLive}`);
  }
  assert.equal(statusLine(progress(repo, [], steps, [...earlier, handoff('straddle-test', 'passed'), handoff('straddle-go-live', 'ready')], true)), 'Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓');
});

test('a contract file the Wizard must not open counts as unfinished, and its detail says why', () => {
  const repo = nextRepo();
  writeFiles(repo, done);
  const items = progress(repo, ['straddle-integration-report.md'], steps, [], true);
  assert.equal(nextStep(items), 'straddle-integrate');
  assert.match(items[2]!.record!.detail, /not opened: it's a configured sensitive path/);
});

test('the checklist ticks a step only when its file and the reported handoff agree, and shows observed progress on the current step', () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-setup.md': done['straddle-setup.md'] });
  const at = '2026-09-30T00:00:00Z';
  const handoff = (skill: string, status: string): ObservedEvent => ({ at, kind: 'marker', key: `${skill}-${status}`, marker: { kind: 'handoff', skill, status } });
  const entered = (skill: string, step: string): ObservedEvent => ({ at, kind: 'step-entered', skill, step });

  assert.equal(statusLine(progress(repo, [], steps, [], true)), 'Setup · Plan ▶ 0/5 · Integrate · Test · Go Live');
  // Setup's file is complete and it reported ready: ticked. Plan is approved on file but its handoff isn't reported yet.
  const events = [entered('straddle-setup', '01-begin'), handoff('straddle-setup', 'ready'), entered('straddle-plan', '01-decisions'), entered('straddle-plan', '02-sources')];
  assert.equal(statusLine(progress(repo, [], steps, events, true)), 'Setup ✓ · Plan ▶ 2/5 · Integrate · Test · Go Live');
  writeFiles(repo, { 'straddle-integration-plan.md': approvedPlan });
  const status = formatProgramRunStatus({
    items: progress(repo, [], steps, events, true),
    currentAction: '',
    waitingForUser: 'unknown',
    waitingDetail: '',
  });
  assert.equal(status[0], 'Complete: Setup');
  assert.equal(status[3], 'Steps: Setup ✓ · Plan ▶ 2/5 · Integrate ▶ 0/5 · Test · Go Live');
  // A reported handoff alone never ticks: Integrate says complete, but no report is on file.
  const later = [...events, handoff('straddle-plan', 'draft'), entered('straddle-integrate', '01-begin'), handoff('straddle-integrate', 'complete')];
  assert.equal(statusLine(progress(repo, [], steps, later, true)), 'Setup ✓ · Plan ✓ · Integrate ▶ 1/5 · Test · Go Live');
  // A later abort outranks an earlier handoff.
  const aborted: ObservedEvent = { at, kind: 'marker', key: 'abort', marker: { kind: 'abort', skill: 'straddle-setup', reason: 'stopped' } };
  assert.equal(statusLine(progress(repo, [], steps, [...later, aborted], true)).split(' · ')[0], 'Setup ▶ 1/5');
});

test('resuming from repository state files places the play marker on the first unfinished step without division by zero', () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-setup.md': done['straddle-setup.md'], 'straddle-integration-plan.md': approvedPlan });
  assert.equal(statusLine(progress(repo, [], steps, [], true)), 'Setup · Plan · Integrate ▶ 0/5 · Test · Go Live');
  const zeroSteps = steps.map((s) => ({ ...s, total: 0 }));
  assert.equal(statusLine(progress(repo, [], zeroSteps, [], true)), 'Setup · Plan · Integrate ▶ 0 · Test · Go Live');
});

test('a session that leaves Setup for later puts the play marker on the step it starts at', () => {
  const repo = nextRepo();
  assert.equal(statusLine(progress(repo, [], steps, [], true), 'straddle-plan'), 'Setup · Plan ▶ 0/5 · Integrate · Test · Go Live');
});

test('finishing without Go Live counts only while Test is complete for the plan you finished at', () => {
  const skip: ObservedEvent = { at: 't', kind: 'go-live-skipped', planHash: hash };
  const { 'straddle-go-live-report.md': _goLive, ...tested } = done;
  const at = (files: Record<string, string>) => {
    const repo = nextRepo();
    writeFiles(repo, files);
    const items = progress(repo, [], steps, [skip], true);
    return [nextStep(items), statusLine(items)];
  };
  // Catches: Go Live still pending, and resume reopening it, after you finished without it.
  assert.deepEqual(at(tested), [null, 'Setup · Plan · Integrate · Test · Go Live skipped']);
  // Catches: a finish recorded for the earlier plan surviving a plan edit.
  assert.deepEqual(at({ ...tested, 'straddle-integration-plan.md': approvedPlan.replace('add client', 'add client and payouts') }), ['straddle-plan', 'Setup · Plan ▶ 0/5 · Integrate · Test · Go Live']);
  // Catches: the same after the changed plan was reapproved and built and tested again.
  const reapproved = approve(draftPlan.replace('add client', 'add client and payouts'));
  const newHash = approvalHash(reapproved);
  assert.deepEqual(at({ ...tested, 'straddle-integration-plan.md': reapproved, 'straddle-integration-report.md': report('complete', newHash), 'straddle-test-evidence.md': evidence('complete', newHash) }), ['straddle-go-live', 'Setup · Plan · Integrate · Test · Go Live ▶ 0/5']);
  // Catches: a finish counting while Test isn't complete.
  assert.deepEqual(at({ ...tested, 'straddle-test-evidence.md': evidence('partial (1 failed)') }), ['straddle-test', 'Setup · Plan · Integrate · Test ▶ 0/5 · Go Live']);
  // Catches: a skip hiding the not-ready result Go Live reported for this plan.
  const notReady = done['straddle-go-live-report.md'].replace('Status: ready', 'Status: not ready (no Production webhook secret)');
  assert.deepEqual(at({ ...tested, 'straddle-go-live-report.md': notReady }), ['straddle-go-live', 'Setup · Plan · Integrate · Test · Go Live ▶ 0/5']);
});


test('in non-observed mode (Cursor, Manual), Audit finishes once straddle-audit-report.md exists and respects exclusions', () => {
  const auditSteps = [{ skill: 'straddle-audit' as const, total: 5 }];
  const empty = nextRepo();
  assert.equal(nextStep(progress(empty, [], auditSteps, [], false)), 'straddle-audit');

  const withReport = nextRepo();
  writeFiles(withReport, { 'straddle-audit-report.md': '# Straddle audit\n\nStatus: clean\n' });
  const doneItems = progress(withReport, [], auditSteps, [], false);
  assert.equal(nextStep(doneItems), null);
  assert.equal(doneItems[0]!.done, true);

  const excludedItems = progress(withReport, ['straddle-audit-report.md'], auditSteps, [], false);
  assert.equal(nextStep(excludedItems), 'straddle-audit');

  // Observed mode (Claude/Codex Auto) still requires observed handoff + step entry.
  assert.equal(nextStep(progress(withReport, [], auditSteps, [], true)), 'straddle-audit');
});

test('splitTableRow and tableRows keep pipes inside inline code spans and escaped pipes intact', () => {
  assert.deepEqual(splitTableRow('| `a | b` | val |'), ['`a | b`', 'val']);
  assert.deepEqual(splitTableRow('| ``a | b`` | ``c `|` d`` |'), ['``a | b``', '``c `|` d``']);
  assert.deepEqual(splitTableRow('| a \\| b | c \\|'), ['a | b', 'c |']);
  assert.deepEqual(splitTableRow('| `a | b` \\| c | `x | y` |'), ['`a | b` | c', '`x | y`']);
  assert.deepEqual(splitTableRow('| `unclosed | val |'), ['`unclosed', 'val']);

  const md = [
    '## Sandbox writes run',
    '',
    '| Operation | Tool | ID | Created or reused |',
    '| --- | --- | --- | --- |',
    '| create charge | `straddle charges create \\| jq .id` | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b | created |',
    '| create customer | ``sdk.customers.create("a | b")`` | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c | reused |',
    '| webhook \\| sync | `POST /webhooks` | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d | observed |',
  ].join('\n');

  assert.deepEqual(tableRows(section(md, 'Sandbox writes run')), [
    {
      Operation: 'create charge',
      Tool: '`straddle charges create \\| jq .id`',
      ID: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      'Created or reused': 'created',
    },
    {
      Operation: 'create customer',
      Tool: '``sdk.customers.create("a | b")``',
      ID: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
      'Created or reused': 'reused',
    },
    {
      Operation: 'webhook | sync',
      Tool: '`POST /webhooks`',
      ID: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d',
      'Created or reused': 'observed',
    },
  ]);
});

test('section and tableRows ignore headings and pipes inside fenced code blocks and stop at the end of the first table', () => {
  const md = [
    '## Decisions',
    '```markdown',
    '## Fake heading inside fence',
    '| Fake | Row |',
    '| --- | --- |',
    '| nope | nope |',
    '```',
    '| Decision | Answer |',
    '| --- | --- |',
    '| Notification path | `webhook | fifo` |',
    '',
    '| Other | Table |',
    '| --- | --- |',
    '| x | y |',
    '## Next',
    '| Ignored | Row |',
  ].join('\n');

  assert.deepEqual(tableRows(section(md, 'Decisions')), [
    { Decision: 'Notification path', Answer: '`webhook | fifo`' },
  ]);
});

test('adopt program uses straddle-plan without upfront choices or Straddle writes', () => {
  assert.deepEqual(PROGRAMS.adopt.skills, ['straddle-plan']);
  assert.equal(PROGRAMS.adopt.asksChoices, false);
  assert.equal(skillRoute('straddle-plan').sendsStraddleRequests, false);
  assert.equal(skillRoute('straddle-integrate').sendsStraddleRequests, true);
  assert.equal(skillRoute('straddle-test').sendsStraddleRequests, true);
});

test('isAdoptedBaseline and planApprovalStatus distinguish draft, missing-hash, modified, excluded, and approved adopted baselines', () => {
  const adoptedDraft = [
    '# Straddle integration plan',
    '',
    '## Status',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '- Plan origin: adopted',
    '- Last reviewed: 2026-12-10',
    '',
    '## File changes',
    '',
    '| File | Change |',
    '| --- | --- |',
    '| src/straddle.ts | existing client |',
    '',
  ].join('\n');

  assert.equal(isAdoptedBaseline(adoptedDraft), true);
  assert.equal(isAdoptedBaseline(draftPlan), false);
  assert.equal(isAdoptedBaseline('- Plan origin: greenfield\n'), false);
  assert.equal(isAdoptedBaseline('- Plan origin: Adopted (existing repo)\n'), true);

  const missingRepo = nextRepo();
  assert.equal(planApprovalStatus(missingRepo, []).state, 'missing');

  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': adoptedDraft });
  const draftStatus = planApprovalStatus(repo, []);
  assert.equal(draftStatus.state, 'unapproved');
  assert.equal(draftStatus.adopted, true);
  assert.equal(draftStatus.hash, null);

  const excludedStatus = planApprovalStatus(repo, ['straddle-integration-plan.md']);
  assert.equal(excludedStatus.state, 'skipped');
  assert.equal(excludedStatus.hash, null);

  const missingHash = adoptedDraft.replace('- Plan state: Draft', '- Plan state: Approved');
  writeFiles(repo, { 'straddle-integration-plan.md': missingHash });
  const missingHashStatus = planApprovalStatus(repo, []);
  assert.equal(missingHashStatus.state, 'missing-hash');
  assert.equal(missingHashStatus.adopted, true);

  const expectedHash = approvalHash(adoptedDraft);
  const approvedAdopted = approve(adoptedDraft);
  writeFiles(repo, { 'straddle-integration-plan.md': approvedAdopted });
  const approvedStatus = planApprovalStatus(repo, []);
  assert.equal(approvedStatus.state, 'approved');
  assert.equal(approvedStatus.adopted, true);
  assert.equal(approvedStatus.hash, expectedHash);

  // Editing any hashed line (including Plan origin) voids approval.
  writeFiles(repo, { 'straddle-integration-plan.md': approvedAdopted.replace('existing client', 'modified after approval') });
  const modifiedStatus = planApprovalStatus(repo, []);
  assert.equal(modifiedStatus.state, 'modified-after-approval');
  assert.equal(modifiedStatus.adopted, true);
  assert.equal(modifiedStatus.hash, null);

  writeFiles(repo, { 'straddle-integration-plan.md': approvedAdopted.replace('- Plan origin: adopted', '- Plan origin: greenfield') });
  const originTampered = planApprovalStatus(repo, []);
  assert.equal(originTampered.state, 'modified-after-approval');
  assert.equal(originTampered.adopted, false);
});

test('planDecisionLog.settled never treats inferred, assumed, unverified, open, or unresolved rows as settled developer decisions', () => {
  const plan = [
    '# Straddle integration plan',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | `inferred from src/charges.ts:4` | existing SDK call |',
    '| 2 | Integration type | direct | `assumption` | single API key found |',
    '| 3 | SDK | `TypeScript` | developer, accepted recommendation | confirmed in review |',
    '| 4 | Notification path | webhook endpoint (unverified) | src/webhooks.ts:1 | route found |',
    '| 5 | Bank connection | open (round 1) | developer | awaiting answer |',
    '',
  ].join('\n');

  assert.deepEqual(planDecisionLog(plan).settled, { sdk: '`TypeScript`' });

  const unresolved = [
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | `Unresolved` | developer | |',
    '| 2 | Integration type | TBD | developer | |',
    '| 3 | SDK | unknown | developer | |',
    '| 4 | Notification path | webhook endpoint | unverified | |',
    '| 5 | Bank connection | Bridge widget | developer | confirmed |',
    '',
  ].join('\n');

  assert.deepEqual(planDecisionLog(unresolved).settled, { bankConnection: 'Bridge widget' });
});

test('planApprovalFromText vetoes an adopted baseline with unconfirmed inferred or assumed rows even with a matching hash', () => {
  const adoptedWithPending = [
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
    '| 1 | Products | charges | inferred from src/charges.ts:4 | existing call |',
    '| 2 | Notification path | webhook endpoint | assumption | not confirmed |',
    '',
  ].join('\n');
  const claimedApproved = approve(adoptedWithPending);
  const vetoed = planApprovalFromText('straddle-integration-plan.md', claimedApproved);
  assert.equal(vetoed.state, 'unapproved');
  assert.equal(vetoed.adopted, true);
  assert.equal(vetoed.hash, null);
  assert.match(vetoed.detail, /2 unconfirmed inferred or assumed decisions/);

  const greenfieldWithDefault = approve([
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
    '| | Notification path | webhook endpoint | assumption (default) | public HTTPS endpoint |',
    '',
  ].join('\n'));
  const approvedGreenfield = planApprovalFromText('straddle-integration-plan.md', greenfieldWithDefault);
  assert.equal(approvedGreenfield.state, 'approved');
  assert.equal(approvedGreenfield.adopted, false);
});

test('planApprovalFromText and planApprovalStatus honor adoptedOverride for legacy adopted plans without Plan origin', () => {
  const legacyAdoptedPending = approve([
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
    '| 1 | Products | charges | inferred from src/charges.ts:2 | SDK call |',
    '| 2 | Integration type | direct | unverified | single key |',
    '',
  ].join('\n'));

  assert.equal(planApprovalFromText('straddle-integration-plan.md', legacyAdoptedPending).state, 'approved');
  const vetoed = planApprovalFromText('straddle-integration-plan.md', legacyAdoptedPending, undefined, true);
  assert.equal(vetoed.state, 'unapproved');
  assert.equal(vetoed.adopted, true);
  assert.match(vetoed.detail, /2 unconfirmed inferred or assumed decisions/);

  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': legacyAdoptedPending });
  const vetoedOnDisk = planApprovalStatus(repo, [], 'straddle-integration-plan.md', undefined, true);
  assert.equal(vetoedOnDisk.state, 'unapproved');
  assert.equal(vetoedOnDisk.adopted, true);

  const confirmed = approve(
    legacyAdoptedPending
      .replace('- Plan state: Approved', '- Plan state: Draft')
      .replace(/^- Approval:.*$/m, '- Approval: none')
      .replace('inferred from src/charges.ts:2', 'developer')
      .replace('unverified', 'developer'),
  );
  const ok = planApprovalFromText('straddle-integration-plan.md', confirmed, undefined, true);
  assert.equal(ok.state, 'approved');
  assert.equal(ok.adopted, true);
});

test('additive approval normalizes the plan origin and target without relaxing the capability gate', () => {
  const plan = (origin: string, target: string) => approve(draftPlan.replace('## Status',
    `## Status\n\n- Plan origin: ${origin}\n- Target capability: ${target}`));

  for (const [origin, target] of [['Additive', 'Payouts'], ['additive (wizard add)', 'disbursements']] as const) {
    const text = plan(origin, target);
    assert.equal(planApprovalFromText(ADD_PLAN, text, 'payouts').state, 'approved');
    assert.equal(planApprovalFromText(ADD_PLAN, text, 'charges').state, 'unapproved');
  }
  for (const target of ['', 'unknown', '__proto__', 'constructor', 'payouts\x1b']) {
    assert.equal(planApprovalFromText(ADD_PLAN, plan('additive', target)).state, 'unapproved');
  }
  assert.equal(planApprovalFromText(ADD_PLAN, plan('adopted', 'Payouts'), 'payouts').state, 'unapproved');
});

test('add program tracks dedicated additive artifacts independently from existing greenfield CONTRACT_FILES', () => {
  assert.deepEqual(PROGRAMS.add.skills, ['straddle-plan', 'straddle-integrate', 'straddle-test']);
  assert.equal(PROGRAMS.add.asksChoices, false);
  for (const file of ADD_CONTRACT_FILES) {
    assert.equal((CONTRACT_FILES as readonly string[]).includes(file), false, `${file} must not be in CONTRACT_FILES`);
    assert.equal((SKILL_ARTIFACTS as readonly string[]).includes(file), true, `${file} must be in SKILL_ARTIFACTS`);
  }
  assert.deepEqual(skillEditGateFor('straddle-plan', 'add'), []);
  assert.deepEqual(skillEditGateFor('straddle-integrate', 'add'), [ADD_PLAN]);
  assert.deepEqual(skillEditGateFor('straddle-test', 'add'), [ADD_PLAN]);
  assert.deepEqual(skillRequiresFor('straddle-integrate', 'add'), [ADD_PLAN]);
  assert.equal(skillRecordFor('straddle-plan', 'add')?.file, ADD_PLAN);
  assert.equal(skillRecordFor('straddle-integrate', 'add')?.file, ADD_INTEGRATION_REPORT);
  assert.equal(skillRecordFor('straddle-test', 'add')?.file, ADD_TEST_EVIDENCE);

  const addSteps = PROGRAMS.add.skills.map((skill) => ({ skill, total: 5 }));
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
  const addReport = (plan = ADD_PLAN, planHash = addHash) =>
    `# Straddle integration report\n\nStatus: complete\nPlan: ${plan}\nPlan hash: ${planHash}\n\n## Sandbox writes run\n\n| Operation | Tool | ID | Created or reused |\n| --- | --- | --- | --- |\n| create payout | SDK | 11111111-2222-4333-8444-555555555555 | created |\n`;
  const addEvidence = (plan = ADD_PLAN, planHash = addHash) =>
    `# Straddle test evidence\n\nStatus: complete\nPlan: ${plan}\nPlan hash: ${planHash}\nLatest run: r1\n\n## Run r1, 2026-12-11\n\n### Server-side resources\n\n| Resource | ID | Created, reused, or observed |\n| --- | --- | --- |\n| payout | 22222222-3333-4444-8555-666666666666 | created |\n`;

  // Pre-existing completed greenfield files must NOT mark additive steps complete.
  const repo = nextRepo();
  writeFiles(repo, done);
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-plan');
  assert.equal(nextStep(progress(repo, [], steps, [], false, 'integration')), null);

  // Draft additive plan keeps nextStep at straddle-plan.
  writeFiles(repo, { [ADD_PLAN]: addDraft });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-plan');

  // Approved additive plan advances to straddle-integrate.
  writeFiles(repo, { [ADD_PLAN]: addApproved });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-integrate');
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add', 'returns')), 'straddle-plan', 'approval belongs to the selected capability');

  // An additive report naming straddle-integration-plan.md or using the greenfield plan hash must not finish Integrate.
  writeFiles(repo, { [ADD_INTEGRATION_REPORT]: addReport('straddle-integration-plan.md', addHash) });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-integrate');
  writeFiles(repo, { [ADD_INTEGRATION_REPORT]: addReport().replace(`Plan: ${ADD_PLAN}\n`, '') });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-integrate', 'a hash without an additive Plan header is not a completed report');
  writeFiles(repo, { [ADD_INTEGRATION_REPORT]: addReport(ADD_PLAN, hash) });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-integrate');

  // Valid additive report and test evidence complete the add program while greenfield files remain valid.
  writeFiles(repo, { [ADD_INTEGRATION_REPORT]: addReport(`./${ADD_PLAN}`, addHash) });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), 'straddle-test');
  writeFiles(repo, { [ADD_TEST_EVIDENCE]: addEvidence(ADD_PLAN, addHash) });
  assert.equal(nextStep(progress(repo, [], addSteps, [], false, 'add')), null);
  assert.equal(nextStep(progress(repo, [], steps, [], false, 'integration')), null);

  // extractRecordedSandboxIds scopes to additive reports for program === 'add'.
  const addIds = extractRecordedSandboxIds(repo, [], 'add');
  assert.deepEqual(addIds.records.map((r) => [r.file, r.id]), [
    [ADD_INTEGRATION_REPORT, '11111111-2222-4333-8444-555555555555'],
    [ADD_TEST_EVIDENCE, '22222222-3333-4444-8555-666666666666'],
  ]);

  // statusline.ts respects --program add without leaking greenfield completion.
  writeFiles(repo, { [ADD_PLAN]: addDraft });
  const line = spawnSync(
    process.execPath,
    [join(ROOT, 'src', 'statusline.ts'), '--repo', repo, '--steps', 'straddle-plan:5,straddle-integrate:5,straddle-test:5', '--start', 'straddle-plan', '--program', 'add'],
    { encoding: 'utf8' },
  );
  assert.equal(line.status, 0, line.stderr);
  assert.equal(line.stdout.trim(), 'Straddle: Plan ▶ 0/5 · Integrate · Test');
});

test('formatRunStatus formats boolean and unknown waiting states, empty completed lists, and redacts ANSI and secrets', () => {
  assert.deepEqual(
    formatRunStatus({ completed: [], current: '', waitingForUser: false, waitingDetail: '' }),
    ['Complete: None yet', 'Now: Idle', 'Waiting on you: No'],
  );
  assert.deepEqual(
    formatRunStatus({
      completed: ['Sandbox key ready', 'Bundle verified'],
      current: 'Confirming launch',
      waitingForUser: true,
      waitingDetail: 'choose Start or Stop',
    }),
    [
      'Complete: Sandbox key ready, Bundle verified',
      'Now: Confirming launch',
      'Waiting on you: Yes — choose Start or Stop',
    ],
  );
  assert.deepEqual(
    formatRunStatus({
      completed: ['Setup'],
      current: 'Plan',
      waitingForUser: 'unknown',
      waitingDetail: 'Check Codex for prompts or approvals',
    }),
    [
      'Complete: Setup',
      'Now: Plan',
      'Waiting on you: Check Codex for prompts or approvals',
    ],
  );
  assert.deepEqual(
    formatRunStatus({ completed: [], current: 'Plan', waitingForUser: 'unknown', waitingDetail: '' }),
    ['Complete: None yet', 'Now: Plan', 'Waiting on you: Check your agent for prompts or approvals'],
  );

  const dirty = formatRunStatus({
    completed: ['\x1b[31mSetup\x1b[0m', '   ', 'Key sk_test_1234567890abcdef'],
    current: '\x1b]0;pwn\x07Plan\nwith Bearer superSecretToken99',
    waitingForUser: false,
    waitingDetail: 'check\tAPI_KEY=sk_test_abcdef1234567890',
  });
  assert.equal(dirty.some((line) => /\x1b|pwn|1234567890abcdef|superSecretToken99|abcdef1234567890/.test(line)), false, dirty.join('\n'));
  assert.equal(dirty[0], 'Complete: Setup, Key [redacted]');
  assert.match(dirty[1]!, /^Now: Plan with Bearer \[redacted\]$/);
  assert.match(dirty[2]!, /^Waiting on you: No — check API_KEY=\[redacted\]$/);
});

test('formatProgramRunStatus anchors Now at start to skip deferred Setup, marks skipped Go Live, and appends Steps', () => {
  const deferredRepo = nextRepo();
  const deferredItems = progress(deferredRepo, [], steps, [], true);
  assert.deepEqual(
    formatProgramRunStatus({
      items: deferredItems,
      start: 'straddle-plan',
      currentAction: '',
      waitingForUser: 'unknown',
      waitingDetail: 'Check Codex for prompts or approvals',
    }),
    [
      'Complete: None yet',
      'Now: Plan',
      'Waiting on you: Check Codex for prompts or approvals',
      'Steps: Setup · Plan ▶ 0/5 · Integrate · Test · Go Live',
    ],
  );

  const { 'straddle-go-live-report.md': _goLive, ...testedFiles } = done;
  const skippedRepo = nextRepo();
  writeFiles(skippedRepo, testedFiles);
  const skipEvent: ObservedEvent = { at: 't', kind: 'go-live-skipped', planHash: hash };
  const skippedItems = progress(skippedRepo, [], steps, [skipEvent], false);
  assert.deepEqual(
    formatProgramRunStatus({
      items: skippedItems,
      currentAction: '',
      waitingForUser: false,
      waitingDetail: 'run complete',
    }),
    [
      'Complete: Setup, Plan, Integrate, Test, Go Live (skipped)',
      'Now: All steps complete',
      'Waiting on you: No — run complete',
      'Steps: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped',
    ],
  );

  assert.deepEqual(
    formatProgramRunStatus({
      items: [],
      currentAction: '',
      waitingForUser: false,
      waitingDetail: '',
    }),
    ['Complete: None yet', 'Now: Idle', 'Waiting on you: No'],
  );
});
