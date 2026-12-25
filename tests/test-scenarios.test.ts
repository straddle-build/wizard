import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Bundle } from '../src/bundle.ts';
import { approvalHash, runningAppRows, stepRecord, testEvidenceIncompleteReason } from '../src/progress.ts';
import { newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { PassThrough } from 'node:stream';
import type { OutcomeSubmitPayload } from '../src/interactive-models.ts';
import { runTestCommand } from '../src/journey.ts';
import { experimentPrompt, inspectApprovedPlans, loadOutcomeCatalog, requiredChecks, type ApprovedPlanScope, type OutcomeEntry } from '../src/test-scenarios.ts';
import { Prompter } from '../src/ui.ts';
import { SKILLS_SOURCE, bundleWithoutReview, nextRepo, runWizard, tempDir, writeFiles } from './helpers.ts';
import { fullTerminal, tuiTestOptions } from './tui-frame.ts';

const CATALOG = `# Payment outcome experiments

| ID | In your words | Create with | Needs | What changes | Expect |
| --- | --- | --- | --- | --- | --- |
| paid | My customer pays successfully | charge \`paid\` | approved checkout flow, active paykey, notification path | creates one fresh Sandbox charge and updates app state | \`paid\` arrives through the notification path and the app fulfills once |
| failed-before-funding | The bank declines the payment | charge \`failed_insufficient_funds\` | approved checkout flow, active paykey, notification path | creates one fresh Sandbox charge | \`failed\` with \`R01\`; the app does not fulfill and does not auto-retry unless agreed |
| return-after-shipment | The bank returns a payment after I ship | charge \`reversed_insufficient_funds\` | shipped/fulfilled order state, notification path, separately approved account-wide charges \`simulateFundingEvent\` | creates one fresh Sandbox charge and runs an account-wide charges funding simulation | \`paid\`, then \`reversed\` with \`R01\`; compare the order state with the plan's agreed return policy |
`;

const DRAFT = `# Straddle integration plan

## Status

- Plan state: Draft
- Approval: none

## Verification

- Repository tests and the test command: npm test

| Scenario | Create with | Must observe through the notification path | Proves |
| --- | --- | --- | --- |
| Happy path | customer \`verified\`, paykey \`active\`, charge \`paid\` | \`paid\` | Fulfillment |
| Return after paid | charge \`reversed_insufficient_funds\` | \`paid\`, then \`reversed\` with R01 | Clawback after fulfillment |
| Payout (optional) | payout \`paid\` | \`paid\` | Payout handler |

## Payment regression tests

| Behavior to protect | Test file | Kind (unit, handler, browser) | Break to demonstrate |
| --- | --- | --- | --- |
| Duplicate event | test/webhook.test.ts | handler | skip the guard |
`;
const HASH = approvalHash(DRAFT);
const PLAN = DRAFT.replace('- Plan state: Draft', '- Plan state: Approved')
  .replace('- Approval: none', `- Approval: 2026-12-16, "approved", recorded by straddle-plan, sha256 ${HASH}`);
const SCOPE: ApprovedPlanScope = { file: 'straddle-integration-plan.md', hash: HASH, text: PLAN };

const checks = (required: string, result: string) => `### Running-app checks
Required flow: ${required}

| Flow | Entry | Result | App and Straddle correlation |
| --- | --- | --- | --- |
| Checkout pays | /checkout in a browser | ${result} | order paid, charge.paid delivered, charge paid |
`;
const evidence = (latest: string) => `# Straddle test evidence

Status: complete
Plan: straddle-integration-plan.md
Plan hash: ${HASH}
Latest run: r2
Test charge: none

## Run r2, 2026-12-17

- Status: passed

${latest}
## Run r1, 2026-12-16

${checks('failed', 'failed')}`;

function bundle(withOutcomes: boolean): Bundle {
  const path = tempDir('outcome-bundle');
  cpSync(bundleWithoutReview(), path, { recursive: true });
  const references = 'skills/straddle-test/references';
  rmSync(join(path, references), { recursive: true, force: true });
  if (withOutcomes) writeFiles(path, { [`${references}/outcome-catalog.md`]: CATALOG, [`${references}/running-app.md`]: '# Running app\n' });
  return { kind: 'local', path, pluginVersion: '0.1.8', contentSha256: '', skills: {}, auditAreas: new Map() };
}

test('required checks come from the approved plan, without optional rows, one clean line each', () => {
  assert.deepEqual(requiredChecks(PLAN.replace('Happy path', 'Happy\u001b[31m path')), [
    { scenario: 'Happy path', createWith: 'customer `verified`, paykey `active`, charge `paid`', mustObserve: '`paid`', proves: 'Fulfillment' },
    { scenario: 'Return after paid', createWith: 'charge `reversed_insufficient_funds`', mustObserve: '`paid`, then `reversed` with R01', proves: 'Clawback after fulfillment' },
  ]);
  assert.deepEqual(requiredChecks('# Plan\n\n## Verification\n\n- Repository tests: npm test\n'), []);
});

test('the outcome catalog loads from the skills bundle, and an older bundle offers required verification only', () => {
  const catalog = loadOutcomeCatalog(bundle(true));
  assert.equal(catalog.kind, 'available');
  assert.deepEqual(catalog.kind === 'available' && catalog.entries.map((entry) => entry.id), ['paid', 'failed-before-funding', 'return-after-shipment']);
  assert.deepEqual(catalog.kind === 'available' && catalog.entries[2], {
    id: 'return-after-shipment', inYourWords: 'The bank returns a payment after I ship', createWith: 'charge `reversed_insufficient_funds`',
    needs: 'shipped/fulfilled order state, notification path, separately approved account-wide charges `simulateFundingEvent`',
    changes: 'creates one fresh Sandbox charge and runs an account-wide charges funding simulation',
    expect: "`paid`, then `reversed` with `R01`; compare the order state with the plan's agreed return policy",
  });
  assert.equal(loadOutcomeCatalog(bundle(false)).kind, 'unavailable');
  const repeated = bundle(true);
  writeFiles(repeated.path, { 'skills/straddle-test/references/outcome-catalog.md': CATALOG.replace('| failed-before-funding |', '| paid |') });
  assert.equal(loadOutcomeCatalog(repeated).kind, 'unavailable');
});

test('only approved plans are in scope, and an edit after approval takes a plan out', () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-migration-plan.md': DRAFT });
  assert.deepEqual(inspectApprovedPlans(repo, []), { kind: 'one', scope: SCOPE });
  writeFiles(repo, { 'straddle-integration-plan.md': `${PLAN}\nEdited.\n` });
  assert.deepEqual(inspectApprovedPlans(repo, []), { kind: 'none' });
});

test('Test is finished only when the latest run proves the required flow through the running app', () => {
  const finished = (text: string) => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': text });
    return stepRecord(repo, [], 'straddle-test')!;
  };
  const widget = '### Scenarios\n\n| Scenario | Result |\n| --- | --- |\n| Bridge widget | not run: needs the widget completed in a browser |\n';
  for (const [latest, why] of [
    [checks('unverified', 'passed'), /required flow is unverified/],
    [checks('failed', 'failed'), /required flow is failed/],
    [checks('passed', "couldn't verify: the app did not start"), /Checkout pays is couldn't verify/],
    [checks('passed', 'not run'), /couldn't verify/],
    [widget, /bank connection was not completed in a browser/],
  ] as const) {
    const record = finished(evidence(latest));
    assert.equal(record.done, false, latest);
    assert.match(record.detail, why);
    assert.equal(record.hash, HASH);
  }
  assert.equal(finished(evidence(checks('passed', 'passed'))).done, true);
  assert.equal(finished(evidence('### Scenarios\n\n| Scenario | Result |\n| --- | --- |\n| Happy path | passed |\n')).done, true);
  assert.equal(testEvidenceIncompleteReason(evidence(checks('passed', '**Passed**'))), null);
  assert.deepEqual(runningAppRows(evidence(checks('passed', 'failed (no event)'))), [{ flow: 'Checkout pays', entry: '/checkout in a browser', verdict: 'failed' }]);
});

test('the experiment prompt names the plan, run and outcome, and never carries credentials', () => {
  const key = 'sk_test_experiment_secret_123';
  const saved = process.env.STRADDLE_API_KEY;
  process.env.STRADDLE_API_KEY = key;
  try {
    const catalog = loadOutcomeCatalog(bundle(true));
    assert.ok(catalog.kind === 'available');
    const fromCatalog = experimentPrompt({ kind: 'experiment', scope: SCOPE, choice: { kind: 'catalog', entry: catalog.entries[2]! }, runId: 'abc123xyz0' });
    assert.ok(fromCatalog.startsWith('Use the straddle-test skill for an optional payment outcome experiment only'));
    for (const part of ['straddle-test-experiments.md', `Approved plan: straddle-integration-plan.md (${HASH.slice(0, 12)})`, 'Run ID: abc123xyz0', 'Selected outcome: return-after-shipment.', 'do not modify straddle-test-evidence.md']) {
      assert.ok(fromCatalog.includes(part), part);
    }
    const own = experimentPrompt({ kind: 'experiment', scope: SCOPE, choice: { kind: 'own-words', text: 'the refund "bounces" after payout' }, runId: 'abc123xyz0' });
    assert.ok(own.includes('Selected outcome: "the refund \\"bounces\\" after payout".'));
    for (const prompt of [fromCatalog, own]) {
      assert.ok(!prompt.includes(key));
      assert.doesNotMatch(prompt, /STRADDLE_API_KEY|\n/);
    }
  } finally {
    if (saved === undefined) delete process.env.STRADDLE_API_KEY;
    else process.env.STRADDLE_API_KEY = saved;
  }
});

test('straddle-wizard test runs an outcome experiment after a finished run without touching its receipt or evidence', async () => {
  const repo = nextRepo();
  const evidenceText = evidence(checks('passed', 'passed'));
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': evidenceText });
  saveReceipt({ ...newReceipt({ repo, program: 'integration', pid: process.pid }), state: 'completed', stateReason: 'finished' });
  const receipt = readFileSync(receiptPath(repo));
  const key = 'sk_test_experiment_secret_456';
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['2', '3', '', ''], tty: true,
    env: { STRADDLE_API_KEY: key, STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const out = result.stdout;
  const required = out.indexOf('Required checks from straddle-integration-plan.md');
  assert.ok(required >= 0 && required < out.indexOf('Try a payment outcome (optional experiment)'), out);
  assert.match(out, /Happy path: create with customer `verified`, paykey `active`, charge `paid`\. Must observe `paid`\. Proves Fulfillment\./);
  assert.doesNotMatch(out, /Payout \(optional\)|Start fresh or resume\?/);
  assert.match(out, /Expect: `paid`, then `reversed` with `R01`/);
  assert.match(out, /Needs: shipped\/fulfilled order state/);
  assert.match(out, /What changes: creates one fresh Sandbox charge and runs an account-wide charges funding simulation/);
  assert.match(out, /Signed sample webhook deliveries are not live Sandbox transactions\./);
  const prompt = out.split('\n').map((line) => line.trim()).find((line) => line.startsWith('Use the straddle-test skill for an optional payment outcome experiment'));
  assert.ok(prompt, out);
  assert.match(prompt, /Selected outcome: return-after-shipment\./);
  assert.match(prompt, /Run ID: [a-z0-9]{10}\./);
  assert.ok(!out.includes(key));
  assert.match(out, /Verified: straddle-test-evidence\.md and your saved Wizard receipt are unchanged\./);
  assert.equal(readFileSync(join(repo, 'straddle-test-evidence.md'), 'utf8'), evidenceText);
  assert.deepEqual(readFileSync(receiptPath(repo)), receipt);
});

test('Test stays incomplete when the latest run is missing or its running-app checks have no rows', () => {
  const header = `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${HASH}\n`;
  const noRows = `${header}Latest run: r1\n\n## Run r1, 2026-12-17\n\nRequired flow: passed\n\n### Running-app checks\n\nEvery flow passed.\n`;
  assert.match(testEvidenceIncompleteReason(noRows)!, /no running-app checks/);
  const headingOnly = `${header}Latest run: r1\n\n## Run r1, 2026-12-17\n\n### Running-app checks\n\n### Scenarios\n`;
  assert.match(testEvidenceIncompleteReason(headingOnly)!, /required flow is not recorded/);
  const missingRun = `${header}Latest run: r3\n\n## Run r1, 2026-12-17\n\n${checks('passed', 'passed')}`;
  assert.match(testEvidenceIncompleteReason(missingRun)!, /latest run r3 has no section/);
  assert.match(testEvidenceIncompleteReason(`${header}Latest run: r1\n`)!, /latest run r1 has no section/);
  assert.equal(testEvidenceIncompleteReason(`${header}Latest run: r1\n\n## Run r1, 2026-12-17\n\n- Status: passed\n`), null);
  assert.equal(testEvidenceIncompleteReason(`${header}\n### Scenarios\n\n| Scenario | Result |\n| --- | --- |\n| Happy path | passed |\n`), null);
});

function fakeClaude(script: string): string {
  const bin = tempDir('experiment-bin');
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.1.283 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (a[0] === 'plugin' || a[0] === 'mcp') { console.log('[]'); process.exit(0); }
${script}
`, { mode: 0o755 });
  return bin;
}

test('an outcome experiment checks the test evidence and receipt afterwards and keeps the agent exit status', async () => {
  const setup = () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': evidence(checks('passed', 'passed')) });
    saveReceipt({ ...newReceipt({ repo, program: 'integration', pid: process.pid }), state: 'completed', stateReason: 'finished' });
    return repo;
  };
  const experiment = (repo: string, script: string) => runWizard(['test', '--plain', '--client', 'claude', '--mode', 'auto'], {
    cwd: repo, input: ['2', '1', ''], tty: true,
    env: {
      STRADDLE_API_KEY: 'sk_test_experiment_secret_789', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path,
      PATH: [fakeClaude(script), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    },
  });

  const clean = await experiment(setup(), "fs.writeFileSync('straddle-test-experiments.md', '# Experiments\\n');");
  assert.equal(clean.code, 0, clean.stderr + clean.stdout);
  assert.match(clean.stdout, /Verified: straddle-test-evidence\.md and your saved Wizard receipt are unchanged\./);

  const repo = setup();
  const changed = await experiment(repo, "fs.appendFileSync('straddle-test-evidence.md', 'Required flow: passed\\n'); process.exit(3);");
  assert.equal(changed.code, 3, changed.stderr + changed.stdout);
  assert.match(changed.stdout, /Your agent exited with code 3\./);
  assert.match(changed.stdout, /Warning: the experiment changed straddle-test-evidence\.md\./);
  assert.doesNotMatch(changed.stdout, /Verified:/);

  const receiptChanged = await experiment(setup(), "fs.appendFileSync('.straddle-wizard/receipt.json', ' ');");
  assert.equal(receiptChanged.code, 0, receiptChanged.stderr + receiptChanged.stdout);
  assert.match(receiptChanged.stdout, /Warning: the experiment changed your saved Wizard receipt\./);
  assert.doesNotMatch(receiptChanged.stdout, /Verified:/);

  const addChanged = await experiment(setup(), "fs.writeFileSync('straddle-add-test-evidence.md', '# Straddle test evidence\\n');");
  assert.equal(addChanged.code, 0, addChanged.stderr + addChanged.stdout);
  assert.match(addChanged.stdout, /Warning: the experiment changed straddle-add-test-evidence\.md\./);
  assert.doesNotMatch(addChanged.stdout, /Verified:/);

  symlinkSync(join(repo, 'straddle-test-evidence.md'), join(repo, 'straddle-test-experiments.md'));
  const linked = await experiment(repo, 'process.exit(0);');
  assert.equal(linked.code, 1, linked.stdout);
  assert.match(linked.stdout, /straddle-test-experiments\.md is a symlink/);
});

test('without a terminal, straddle-wizard test runs required verification and never offers or cancels an experiment', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['1', '', '', '', '', '', ''], env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_000', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Straddle Wizard program: straddle-test\./);
  assert.doesNotMatch(result.stdout, /Try a payment outcome|Cancelled/);
});

test('when both plans are approved, required verification keeps the plan the developer chose', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-migration-plan.md': PLAN });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['2', '1', '1', '', '', '', '', '', ''], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_001', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.match(result.stdout, /Required checks from straddle-migration-plan\.md/, result.stdout);
  assert.match(result.stdout, /The developer chose straddle-migration-plan\.md as the approved plan for Test\. Verify its required checks\./, result.stdout);
});

test('an own-words outcome that holds a key is refused and never echoed or sent to the agent', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': evidence(checks('passed', 'passed')) });
  const secret = 'sk_test_abc123';
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['2', '4', `refund with ${secret}`, 'the refund bounces after payout', '', ''], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_002', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Remove the credential, payment ID or personal detail and describe it again\. Nothing was saved\./);
  const prompt = result.stdout.split('\n').map((line) => line.trim()).find((line) => line.startsWith('Use the straddle-test skill for an optional payment outcome experiment'));
  assert.ok(prompt, result.stdout);
  assert.match(prompt, /Selected outcome: "the refund bounces after payout"\./);
  assert.ok(!(result.stdout + result.stderr).includes(secret));
});

test('an own-words outcome is one line of at most 280 characters', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['2', '4', 'x'.repeat(281), 'y'.repeat(280), '', ''], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_005', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Keep it to one line of 280 characters or fewer\./);
  assert.ok(result.stdout.includes(`Selected outcome: ${JSON.stringify('y'.repeat(280))}.`), result.stdout);
});

test('every outcome in the published catalog can be chosen', async () => {
  const catalog = loadOutcomeCatalog({ ...bundle(false), path: SKILLS_SOURCE });
  assert.ok(catalog.kind === 'available');
  assert.equal(catalog.entries.length, 6);
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['2', '6', '3'], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_006', STRADDLE_ENVIRONMENT: 'sandbox' },
  });
  for (const [index, { inYourWords }] of catalog.entries.entries()) assert.ok(result.stdout.includes(`  ${index + 1}) ${inYourWords}`), inYourWords);
  assert.ok(result.stdout.includes(`Expect: ${catalog.entries[5]!.expect}`), result.stdout);
});

// Runs Test in this process with a choice the developer already started in the Workbench.
async function runSubmitted(files: Record<string, string>, payload: OutcomeSubmitPayload, withOutcomes = true) {
  const repo = nextRepo();
  writeFiles(repo, files);
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 });
  let text = '';
  output.on('data', chunk => {
    text += chunk;
    if (/Choose \[1\]: $/.test(text)) setImmediate(() => input.write('\n'));
  });
  const env = { ...process.env, CI: '', HOME: tempDir('submitted-home'), STRADDLE_API_KEY: 'sk_test_experiment_secret_007', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_OFFLINE: '1' };
  const code = await runTestCommand({
    repo, explicitDir: true, env, io: new Prompter(input, output, true), bundlePath: bundle(withOutcomes).path, client: undefined, mode: 'manual', exclude: [], offerLog: false,
  }, payload);
  return { repo, code, text };
}

const RETURNED: OutcomeEntry = {
  id: 'return-after-shipment', inYourWords: 'The bank returns a payment after I ship', createWith: 'x', needs: 'x', changes: 'x', expect: 'x',
};

test('an outcome started in the Workbench runs without asking again and leaves the test evidence untouched', { timeout: 30000 }, async () => {
  const evidenceText = evidence(checks('passed', 'passed'));
  for (const [choice, selected] of [
    [{ kind: 'catalog', entry: RETURNED }, 'return-after-shipment'],
    [{ kind: 'own-words', text: 'the refund bounces after payout' }, '"the refund bounces after payout"'],
  ] as const) {
    const { repo, code, text } = await runSubmitted(
      { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': evidenceText },
      { kind: 'experiment', planFile: 'straddle-integration-plan.md', choice },
    );
    assert.equal(code, 0, text);
    assert.ok(text.includes(`Selected outcome: ${selected}.`), text);
    assert.doesNotMatch(text, /What do you want to do\?|Which payment outcome|Start this outcome experiment\?|Which approved plan/);
    assert.match(text, /Verified: straddle-test-evidence\.md and your saved Wizard receipt are unchanged\./);
    assert.equal(readFileSync(join(repo, 'straddle-test-evidence.md'), 'utf8'), evidenceText);
  }
});

test('in a full terminal straddle-wizard test picks an outcome from the table, and Escape cancels', tuiTestOptions(60_000), async t => {
  const repo = nextRepo();
  const evidenceText = evidence(checks('passed', 'passed'));
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN, 'straddle-test-evidence.md': evidenceText });
  const env = { PATH: process.env.PATH, HOME: tempDir('picker-home'), STRADDLE_API_KEY: 'sk_test_experiment_secret_008', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_OFFLINE: '1' };
  const run = () => {
    const terminal = fullTerminal(t);
    const done = runTestCommand({
      repo, explicitDir: true, env, io: new Prompter(terminal.input, terminal.output), bundlePath: bundle(true).path, client: undefined, mode: 'manual', exclude: [], offerLog: false,
    });
    return { terminal, done };
  };
  const chosen = run();
  await chosen.terminal.play([
    [/Sandbox outcomes[\s\S]*The bank returns a payment after I ship/, '\x1b[B\r'],
    [/Try this outcome\?[\s\S]*Cancel[\s\S]*Start experiment/, '\x1b[B\r'],
    [/When your agent finishes[\s\S]*Choose \[1\]: $/, '\r'],
  ]);
  assert.equal(await chosen.done, 0, chosen.terminal.written());
  assert.match(chosen.terminal.written(), /Selected outcome: failed-before-funding\./);
  assert.equal(readFileSync(join(repo, 'straddle-test-evidence.md'), 'utf8'), evidenceText);
  const left = run();
  await left.terminal.play([[/Sandbox outcomes[\s\S]*The bank returns a payment after I ship/, '\x1b']]);
  assert.equal(await left.done, 130);
  assert.match(left.terminal.written(), /Cancelled\. Nothing changed\./);
});

test('an outcome whose plan lost approval or left the catalog after it was started stops before the agent', { timeout: 30000 }, async () => {
  const lost = await runSubmitted(
    { 'straddle-integration-plan.md': DRAFT, 'straddle-migration-plan.md': PLAN },
    { kind: 'experiment', planFile: 'straddle-integration-plan.md', choice: { kind: 'catalog', entry: RETURNED } },
  );
  assert.equal(lost.code, 1, lost.text);
  assert.match(lost.text, /straddle-integration-plan\.md is no longer approved/);
  const gone = await runSubmitted(
    { 'straddle-integration-plan.md': PLAN },
    { kind: 'experiment', planFile: 'straddle-integration-plan.md', choice: { kind: 'catalog', entry: { ...RETURNED, id: 'retired-outcome' } } },
  );
  assert.equal(gone.code, 1, gone.text);
  assert.match(gone.text, /no longer include the outcome "The bank returns a payment after I ship"/);
  assert.doesNotMatch(lost.text + gone.text, /Use the straddle-test skill/);
});

test('losing the last plan or the whole catalog never turns a submitted experiment into required Test', { timeout: 10_000 }, async () => {
  const experiment = { kind: 'experiment', planFile: 'straddle-integration-plan.md', choice: { kind: 'catalog', entry: RETURNED } } as const;
  const lost = await runSubmitted({ 'straddle-integration-plan.md': DRAFT }, experiment);
  assert.equal(lost.code, 1, lost.text);
  assert.match(lost.text, /straddle-integration-plan\.md is no longer approved/);
  const older = await runSubmitted({ 'straddle-integration-plan.md': PLAN }, experiment, false);
  assert.equal(older.code, 1, older.text);
  assert.match(older.text, /doesn't include payment outcome experiments.*experiment didn't start/);
  for (const { repo } of [lost, older]) assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
});

test('an older skills bundle says why Test offers required verification only', async () => {
  const repo = nextRepo();
  writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: repo, input: ['1', '', '', '', '', ''], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_003', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(false).path },
  });
  assert.match(result.stdout, /This skills bundle doesn't include payment outcome experiments\. Test runs required verification only\.\n\n/, result.stdout);
  assert.doesNotMatch(result.stdout, /Try a payment outcome/);
});

test('from a monorepo root, Test picks the workspace app once and offers its outcome experiment', async () => {
  const root = tempDir('test-monorepo');
  writeFiles(root, {
    'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'services/*'] }),
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' }, devDependencies: { typescript: '5.6.0' } }),
    'apps/web/straddle-integration-plan.md': PLAN,
    'services/api/pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115"]\n',
  });
  const result = await runWizard(['test', '--plain', '--mode', 'manual'], {
    cwd: root, input: ['1', '1', '', '', '', '', '', ''], tty: true,
    env: { STRADDLE_API_KEY: 'sk_test_experiment_secret_004', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_BUNDLE: bundle(true).path },
  });
  assert.equal(result.stdout.match(/Which workspace app should I work in\?/g)?.length, 1, result.stdout);
  const picker = result.stdout.indexOf('Which workspace app should I work in?');
  const required = result.stdout.indexOf('Required checks from straddle-integration-plan.md');
  assert.ok(picker >= 0 && required > picker, result.stdout);
  assert.match(result.stdout, /Try a payment outcome \(optional experiment\)/);
  assert.equal(existsSync(join(root, '.straddle-wizard')), false);
});
