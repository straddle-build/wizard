import { looksPrivate } from './log.ts';
import { ownEvidence, type PlaybookGuide } from './playbooks.ts';
import type { WizardEnvironment } from './programs.ts';
import {
  checkNewFolder, destinationOptions, PATH_PROBLEM, slugFor,
  type DestinationChoice, type QuickstartBrief, type StartingPoint,
} from './quickstart.ts';
import {
  requiredChecks,
  type ApprovedPlanFile, type ApprovedPlans, type ApprovedPlanScope, type OutcomeCatalog, type OutcomeEntry, type RequiredCheck, type TestChoice,
} from './test-scenarios.ts';

// Models and checks for the Quickstart, Live Lookup, Outcomes and Playbooks views. Nothing here imports 'tui', so the
// inline prompts on Node 22 share the same rules.

const MAX_ONE_LINE = 280;

type OneLineCheck = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

function checkOneLine(raw: string, empty: string, again: string): OneLineCheck {
  const text = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, reason: empty };
  if (text.length > MAX_ONE_LINE) return { ok: false, reason: `Keep it to one line of ${MAX_ONE_LINE} characters or fewer.` };
  if (looksPrivate(text)) return { ok: false, reason: `Remove the credential, payment ID or personal detail and ${again} again. Nothing was saved.` };
  return { ok: true, text };
}

// ---------- Quickstart ----------

export type QuickstartRecipientChoice = 'agent' | 'own-business' | 'platform-merchants';

export const QUICKSTART_RECIPIENTS: readonly { readonly value: QuickstartRecipientChoice; readonly label: string }[] = [
  { value: 'agent', label: 'Let your agent ask' },
  { value: 'own-business', label: 'My business' },
  { value: 'platform-merchants', label: 'Platform merchants' },
];

export interface QuickstartSubmitPayload {
  readonly idea: string;
  // Omitted when the agent asks.
  readonly whoGetsPaid?: QuickstartBrief['whoGetsPaid'];
  readonly destination: DestinationChoice;
}

export type QuickstartValidationResult =
  | { readonly ok: true; readonly idea: string; readonly slug: string }
  | { readonly ok: false; readonly reason: string };

export function validateQuickstartIdea(raw: string): QuickstartValidationResult {
  const check = checkOneLine(raw, 'Describe your app or payment idea in a few words.', 'describe the idea');
  return check.ok ? { ok: true, idea: check.text, slug: slugFor(check.text) } : check;
}

export type QuickstartTargetId = DestinationChoice['mode'] | 'other';

export interface QuickstartTarget {
  readonly id: QuickstartTargetId;
  readonly label: string;
  readonly detail: string;
  // Missing for 'other', whose folder is typed.
  readonly destination?: DestinationChoice;
}

export function quickstartTargets(
  start: StartingPoint, slug: string, home: string, env: NodeJS.ProcessEnv,
): { readonly targets: readonly QuickstartTarget[]; readonly notes: readonly string[] } {
  const { options, notes } = destinationOptions(start, slug, home, env);
  return {
    targets: options.map(({ label, value, hint = '' }) => value === 'other'
      ? { id: value, label, detail: hint }
      : { id: value.mode, label, detail: hint, destination: value }),
    notes,
  };
}

export function checkQuickstartFolder(
  raw: string, start: StartingPoint, home: string,
): { readonly ok: true; readonly destination: DestinationChoice } | { readonly ok: false; readonly reason: string } {
  const typed = raw.trim();
  if (!typed) return { ok: false, reason: 'Type the path of a new or empty folder outside your project.' };
  const check = checkNewFolder(typed, start, start.dir, home);
  return check.ok ? { ok: true, destination: { mode: 'new-folder', path: check.path } } : { ok: false, reason: PATH_PROBLEM[check.problem] };
}

// ---------- Live Lookup ----------

export type LiveLookupIntegration = 'direct' | 'saas' | 'marketplace';

export interface LiveLookupScopeInfo {
  readonly integrationType?: LiveLookupIntegration;
  readonly currentAccount?: string;
  readonly error?: string;
}

export interface LiveLookupSubmitPayload {
  readonly environment: WizardEnvironment;
  readonly target:
  | { readonly kind: 'payments'; readonly limit: number }
  | { readonly kind: 'charge' | 'payout'; readonly id: string };
  readonly integrationType?: LiveLookupIntegration;
  readonly accountId?: string;
}

export type LiveLookupPreview =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly message: string };

export const RECENT_PAYMENTS = 10;

export const LOOKUP_TARGETS: readonly { readonly value: LiveLookupSubmitPayload['target']['kind']; readonly label: string }[] = [
  { value: 'payments', label: `Recent ${RECENT_PAYMENTS} payments` },
  { value: 'charge', label: 'Charge ID' },
  { value: 'payout', label: 'Payout ID' },
];

export const LOOKUP_SCOPES: readonly { readonly value: LiveLookupIntegration; readonly label: string }[] = [
  { value: 'direct', label: 'Direct account' },
  { value: 'saas', label: 'Platform (SaaS)' },
  { value: 'marketplace', label: 'Platform (Marketplace)' },
];

export interface LiveLookupDraft {
  readonly environment: WizardEnvironment;
  readonly target: LiveLookupSubmitPayload['target'];
  readonly integrationType: LiveLookupIntegration;
  readonly accountId: string;
}

export type LiveLookupField = 'id' | 'account';

// Only what the form itself can know. The preview applies every rule about IDs, scope and environment.
export function liveLookupPayload(
  { environment, target, integrationType, accountId }: LiveLookupDraft,
): { readonly ok: true; readonly payload: LiveLookupSubmitPayload } | { readonly ok: false; readonly field: LiveLookupField; readonly reason: string } {
  if (target.kind !== 'payments' && !target.id.trim()) return { ok: false, field: 'id', reason: `Enter the ${target.kind} ID.` };
  const account = accountId.trim();
  if (integrationType !== 'direct' && !account) return { ok: false, field: 'account', reason: 'Enter the embedded account ID to read.' };
  return {
    ok: true,
    payload: {
      environment, integrationType,
      target: target.kind === 'payments' ? target : { kind: target.kind, id: target.id.trim() },
      ...(account ? { accountId: account } : {}),
    },
  };
}

// ---------- Outcomes ----------

// `required` runs every check in the plan's Verification section. `experiment` tries one outcome and writes its own file.
export type OutcomeSubmitPayload =
  | { readonly kind: 'required'; readonly planFile?: ApprovedPlanFile }
  | { readonly kind: 'experiment'; readonly planFile: ApprovedPlanFile; readonly choice: TestChoice };

export function validateOwnWordsOutcome(raw: string): OneLineCheck {
  return checkOneLine(raw, 'Describe the payment outcome in a few words.', 'describe it');
}

export interface OutcomesViewModel {
  readonly environment: WizardEnvironment;
  readonly plans: ApprovedPlans;
  readonly catalog: OutcomeCatalog;
  readonly selectedPlanFile?: ApprovedPlanFile;
  readonly requiredChecks: readonly RequiredCheck[];
  // Every row of the bundled catalog, in its order.
  readonly entries: readonly OutcomeEntry[];
}

export const planScopes = (plans: ApprovedPlans): readonly ApprovedPlanScope[] =>
  plans.kind === 'both' ? plans.scopes : plans.kind === 'one' ? [plans.scope] : [];

export function buildOutcomesModel(input: {
  readonly environment: WizardEnvironment;
  readonly plans: ApprovedPlans;
  readonly catalog: OutcomeCatalog;
  readonly planFile?: ApprovedPlanFile;
}): OutcomesViewModel {
  const { environment, plans, catalog, planFile } = input;
  const scopes = planScopes(plans);
  const scope = scopes.find(({ file }) => file === planFile) ?? scopes[0];
  return {
    environment, plans, catalog, selectedPlanFile: scope?.file,
    requiredChecks: scope ? requiredChecks(scope.text) : [],
    entries: catalog.kind === 'available' ? catalog.entries : [],
  };
}

// ---------- Playbooks ----------

// The lines of a link. One wider than its column breaks after a slash, never inside a word.
export function linkLines(url: string, columns: number): string[] {
  const lines = [''];
  for (const part of url.split(/(?<=\/)/)) {
    const line = lines.at(-1)!;
    if (line && line.length + part.length > columns) lines.push(part);
    else lines[lines.length - 1] = line + part;
  }
  return lines;
}

export function playbookMarkdown(guide: PlaybookGuide, columns: number): string {
  const list = (heading: string, items: readonly string[]) => [`**${heading}**`, ...items.map(item => `- ${item}`)].join('\n');
  return [
    guide.answers, list('What to check', ownEvidence(guide)), list('Watch for', [guide.timeBasis, ...guide.caveats]), linkLines(guide.sourceUrl, columns).join('<br>'),
  ].join('\n\n');
}
