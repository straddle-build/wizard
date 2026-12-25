import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { Bundle } from './bundle.ts';
import { readRepoFile } from './discovery.ts';
import { validateOwnWordsOutcome, type OutcomeSubmitPayload } from './interactive-models.ts';
import { section, tableRows } from './markdown.ts';
import { INTEGRATION_PLAN, MIGRATION_PLAN } from './programs.ts';
import { oneLine, planApprovalFromText } from './progress.ts';
import type { Option, Prompter } from './ui.ts';

export const EXPERIMENTS_FILE = 'straddle-test-experiments.md';
const CATALOG = 'skills/straddle-test/references/outcome-catalog.md';
const RUNNING_APP = 'skills/straddle-test/references/running-app.md';
const CATALOG_COLUMNS = ['ID', 'In your words', 'Create with', 'Needs', 'What changes', 'Expect'];
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const REQUIRED_RUNNING_APP_GUIDANCE = 'Running-app verification: exercise the approved payment flow through the running application, correlate app state, delivered event, and Straddle record, and do not mark skipped or unverified required flows as passed.';

export interface RequiredCheck { readonly scenario: string; readonly createWith: string; readonly mustObserve: string; readonly proves: string }

export interface OutcomeEntry {
  readonly id: string;
  readonly inYourWords: string;
  readonly createWith: string;
  readonly needs: string;
  readonly changes: string;
  readonly expect: string;
}

export type OutcomeCatalog =
  | { readonly kind: 'available'; readonly entries: readonly OutcomeEntry[] }
  | { readonly kind: 'unavailable'; readonly reason: string };

export type ApprovedPlanFile = typeof INTEGRATION_PLAN | typeof MIGRATION_PLAN;
export interface ApprovedPlanScope { readonly file: ApprovedPlanFile; readonly hash: string; readonly text: string }

export type ApprovedPlans =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly scope: ApprovedPlanScope }
  | { readonly kind: 'both'; readonly scopes: readonly [ApprovedPlanScope, ApprovedPlanScope] };

export type TestChoice =
  | { readonly kind: 'catalog'; readonly entry: OutcomeEntry }
  | { readonly kind: 'own-words'; readonly text: string };

export type TestIntent =
  | { readonly kind: 'required'; readonly scope?: ApprovedPlanScope }
  | { readonly kind: 'experiment'; readonly scope: ApprovedPlanScope; readonly choice: TestChoice; readonly runId: string };

export function requiredChecks(planText: string): RequiredCheck[] {
  return tableRows(section(planText, 'Verification')).flatMap((row) => {
    const scenario = oneLine(row.Scenario ?? '');
    if (!scenario || /\boptional\b/i.test(scenario)) return [];
    const mustObserve = Object.entries(row).find(([column]) => /^must observe/i.test(column))?.[1] ?? '';
    return [{ scenario, createWith: oneLine(row['Create with'] ?? ''), mustObserve: oneLine(mustObserve), proves: oneLine(row.Proves ?? '') }];
  });
}

export function loadOutcomeCatalog(bundle: Bundle): OutcomeCatalog {
  if (!lstatSync(join(bundle.path, RUNNING_APP), { throwIfNoEntry: false })?.isFile()) {
    return { kind: 'unavailable', reason: "This skills bundle doesn't include payment outcome experiments." };
  }
  const file = readRepoFile(bundle.path, CATALOG, []);
  if (file.kind === 'absent') return { kind: 'unavailable', reason: "This skills bundle doesn't include payment outcome experiments." };
  if (file.kind === 'skipped') return { kind: 'unavailable', reason: `The outcome catalog was not opened: ${file.reason}.` };
  const rows = tableRows(file.text.split(/\r?\n/));
  if (!rows.length || Object.keys(rows[0]!).join('|') !== CATALOG_COLUMNS.join('|')) {
    return { kind: 'unavailable', reason: `The outcome catalog table needs the columns ${CATALOG_COLUMNS.join(', ')}.` };
  }
  const entries: OutcomeEntry[] = [];
  for (const row of rows) {
    const [id, inYourWords, createWith, needs, changes, expect] = CATALOG_COLUMNS.map((column) => oneLine(row[column] ?? ''));
    if (!SLUG.test(id!) || entries.some((entry) => entry.id === id)) return { kind: 'unavailable', reason: `The outcome catalog has an invalid or repeated ID: ${id || 'empty'}.` };
    if (![inYourWords, createWith, needs, changes, expect].every(Boolean)) return { kind: 'unavailable', reason: `The outcome catalog row ${id} has an empty field.` };
    entries.push({ id: id!, inYourWords: inYourWords!, createWith: createWith!, needs: needs!, changes: changes!, expect: expect! });
  }
  return { kind: 'available', entries };
}

export function inspectApprovedPlans(repo: string, exclude: readonly string[]): ApprovedPlans {
  const scopes = ([INTEGRATION_PLAN, MIGRATION_PLAN] as const).flatMap((file): ApprovedPlanScope[] => {
    const read = readRepoFile(repo, file, exclude);
    if (read.kind !== 'read') return [];
    const status = planApprovalFromText(file, read.text);
    return status.state === 'approved' ? [{ file, hash: status.hash!, text: read.text }] : [];
  });
  if (scopes.length === 2) return { kind: 'both', scopes: [scopes[0]!, scopes[1]!] };
  return scopes.length ? { kind: 'one', scope: scopes[0]! } : { kind: 'none' };
}

const RUN_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function newRunId(): string {
  let id = '';
  while (id.length < 10) {
    for (const byte of randomBytes(16)) {
      if (byte < 252 && id.length < 10) id += RUN_ID_ALPHABET[byte % RUN_ID_ALPHABET.length];
    }
  }
  return id;
}

async function askOwnWords(io: Prompter): Promise<string | null> {
  for (; ;) {
    const raw = await io.ask('Describe the outcome in one line, for example "the payment fails after I ship": ');
    if (raw === null) return null;
    const check = validateOwnWordsOutcome(raw);
    if (check.ok) return check.text;
    io.say(check.reason);
  }
}

function describeChoice(io: Prompter, choice: TestChoice): void {
  if (choice.kind === 'catalog') {
    const { entry } = choice;
    io.say(io.bold(entry.inYourWords));
    io.say(`  Expect: ${entry.expect}`);
    io.say(`  Needs: ${entry.needs}`);
    io.say(`  What changes: ${entry.changes}`);
  } else {
    io.say(io.bold(`"${choice.text}"`));
    io.say("  Expect: your agent checks which Sandbox controls can produce this outcome. If none can, it says so and stops. It doesn't try a different case instead.");
    io.say('  Needs: your approved checkout flow and whatever Sandbox setup your agent names before it asks to write.');
    io.say('  What changes: only what your agent previews and you approve.');
  }
  io.say('  Each Sandbox write still requires an exact preview and your explicit approval in the agent. Signed sample webhook deliveries are not live Sandbox transactions.');
  io.say(`  Results go to ${EXPERIMENTS_FILE}. straddle-test-evidence.md and required verification stay as they are.`);
  io.say();
}

async function chooseOutcome(io: Prompter, entries: readonly OutcomeEntry[]): Promise<TestChoice | null> {
  const options: Option<OutcomeEntry | 'own'>[] = [
    ...entries.map((entry) => ({ label: entry.inYourWords, value: entry })),
    { label: 'Describe another outcome in your own words', value: 'own' as const },
  ];
  const picked = await io.choose('Which payment outcome do you want to try?', options, 0);
  io.say();
  if (picked === null) return null;
  if (picked !== 'own') return { kind: 'catalog', entry: picked };
  const text = await askOwnWords(io);
  io.say();
  return text === null ? null : { kind: 'own-words', text };
}

// Turns an approved form into a run. The plan and the catalog are read again, so a plan edited since then, or an outcome a
// skills update removed, stops here.
export function submittedIntent(payload: OutcomeSubmitPayload, scopes: readonly ApprovedPlanScope[], entries: readonly OutcomeEntry[]): TestIntent | { readonly kind: 'stale'; readonly reason: string } {
  const scope = payload.planFile ? scopes.find(({ file }) => file === payload.planFile) : scopes[0];
  if (!scope) return { kind: 'stale', reason: `${payload.planFile} is no longer approved. Review the plan with your agent, then try again.` };
  if (payload.kind === 'required') return { kind: 'required', scope };
  const { choice } = payload;
  if (choice.kind === 'own-words') return { kind: 'experiment', scope, choice, runId: newRunId() };
  const entry = entries.find(({ id }) => id === choice.entry.id);
  if (!entry) return { kind: 'stale', reason: `Your Straddle skills no longer include the outcome "${choice.entry.inYourWords}". Choose another one.` };
  return { kind: 'experiment', scope, choice: { kind: 'catalog', entry }, runId: newRunId() };
}

export async function chooseTestIntent(io: Prompter, scope: ApprovedPlanScope, entries: readonly OutcomeEntry[]): Promise<TestIntent | null> {
  const checks = requiredChecks(scope.text);
  io.say(io.bold(`Required checks from ${scope.file}`));
  if (!checks.length) io.say(`  ${scope.file} has no Verification table to list here. Test still runs every check its Verification section describes.`);
  for (const check of checks) {
    io.say(`  ${check.scenario}: create with ${check.createWith}. Must observe ${check.mustObserve}. Proves ${check.proves}.`);
  }
  io.say('  Test passes only when these pass through your running app. An optional outcome experiment never replaces them.');
  io.say();
  const pick = await io.choose('What do you want to do?', [
    { label: 'Verify required checks (recommended)', value: 'required' as const },
    { label: 'Try a payment outcome (optional experiment)', value: 'experiment' as const, hint: `Writes ${EXPERIMENTS_FILE} only` },
    { label: 'Cancel', value: 'cancel' as const },
  ], 0, 'required');
  io.say();
  if (pick === 'required') return { kind: 'required', scope };
  if (pick !== 'experiment') return null;
  for (; ;) {
    const choice = await chooseOutcome(io, entries);
    if (!choice) return null;
    describeChoice(io, choice);
    const next = await io.choose('Start this outcome experiment?', [
      { label: 'Start experiment', value: 'start' as const },
      { label: 'Choose another outcome', value: 'another' as const },
      { label: 'Cancel', value: 'cancel' as const },
    ], 0);
    io.say();
    if (next === 'start') return { kind: 'experiment', scope, choice, runId: newRunId() };
    if (next !== 'another') return null;
  }
}

export function experimentPrompt(intent: Extract<TestIntent, { kind: 'experiment' }>): string {
  const outcome = intent.choice.kind === 'catalog'
    ? intent.choice.entry.id
    : JSON.stringify(intent.choice.text).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `Use the straddle-test skill for an optional payment outcome experiment only (do not modify straddle-test-evidence.md or required verification status). Write results to ${EXPERIMENTS_FILE}. Approved plan: ${intent.scope.file} (${intent.scope.hash.slice(0, 12)}). Run ID: ${intent.runId}. Selected outcome: ${outcome}. Explain what to expect, what is needed, and what will change, preview every Sandbox write for fresh explicit approval, and never describe a synthetic webhook delivery as a live Sandbox transaction.`;
}
