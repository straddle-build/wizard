import { deliveryLabel, type DeliveryDecision } from './delivery.ts';
import type { RepoFacts, StraddleSdk } from './discovery.ts';
import {
  SDK_FOR_LANGUAGE, detectSdkForContext, fields, labels, names,
  type Answers, type DetectedSdk, type Field,
} from './integration-draft.ts';
import { planChoice, type PlanDecisionKey, type PlanDecisionLog } from './plan-decisions.ts';
import { programFor, stepTitles, type ProgramName, type SkillName } from './programs.ts';
import { WIZARD_DIR, type Choices, type Receipt, type SdkSource } from './receipt.ts';
import { modelMatches, type Access } from './sandbox.ts';
import { sanitizeOneLine } from './tui.ts';

export interface SdkRecommendation {
  readonly sdk: DetectedSdk;
  readonly source: 'declared' | 'language';
  readonly reason: string;
  readonly shortLabel: string;
}

export interface OnboardingOverview {
  readonly found: readonly string[];
  readonly next: string;
  readonly permissions: string;
  readonly adjustHint: string;
}

export interface DraftSnapshot {
  readonly language: string;
  readonly framework: string;
  readonly answers: Readonly<Partial<Answers>>;
  readonly sdkSource: SdkSource;
}

export interface AnswerChange {
  readonly field: Field | 'language' | 'framework';
  readonly label: string;
  readonly from: string;
  readonly to: string;
}

export interface DecisionFollowUp {
  readonly field: Field | 'connection' | 'plan';
  readonly label: string;
  readonly reason: string;
}

export interface RevisionImpact {
  readonly changed: readonly AnswerChange[];
  readonly kept: readonly { readonly label: string; readonly value: string }[];
  readonly needsDecision: readonly DecisionFollowUp[];
  readonly eventsSummary: string;
  readonly scopeLines: readonly string[];
}

const EVENT_SCOPE: Readonly<Record<Choices['products'], string>> = {
  charges: 'charge.created.v1 and charge.event.v1',
  payouts: 'payout.created.v1 and payout.event.v1',
  'charges and payouts': 'charge.created.v1, charge.event.v1, payout.created.v1 and payout.event.v1',
  'not decided': 'Payment events',
};

const PRODUCT_SCOPE: Partial<Readonly<Record<Choices['products'], string>>> = {
  charges: 'Plan covers collecting Pay by Bank charges only.',
  payouts: 'Plan covers sending payouts only (no Pay by Bank charge collection).',
  'charges and payouts': 'Plan covers both collecting Pay by Bank charges and sending payouts (for example, paying suppliers).',
};

const PLAN_CONFLICT_KEYS: readonly (keyof Choices & PlanDecisionKey)[] = [
  'products', 'integrationType', 'sdk', 'notificationPath',
];

const cleanText = (value: string | null | undefined): string =>
  value ? sanitizeOneLine(value).replace(/\s+/g, ' ').trim() : '';

const cleanStack = (value: string): string => cleanText(value) || 'unknown';

function declaredSdkFor(sdk: StraddleSdk | null | undefined): DetectedSdk | undefined {
  if (!sdk) return undefined;
  return detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: cleanText(sdk.package), version: cleanText(sdk.version), manifest: cleanText(sdk.manifest) },
  });
}

export function privacyLines(facts?: RepoFacts): string[] {
  const lines = [
    'I read package.json, pyproject.toml, requirements.txt, Pipfile, Gemfile, go.mod and *.csproj, and file names, in this repo only.',
    'I scan non-test source files locally for existing Straddle SDK and API usage.',
    'I also scan non-test source and template files locally for zero-SDK payment gateways (such as CSG Forte) and open-banking connectors (such as Quiltt).',
    'When a manifest declares a payment provider, I also search non-test source and template files locally for its integration points (and for Plaid, its Transfer, Identity Verification and Link calls).',
    'I hash other non-sensitive files locally so I can tell you which files changed. Nothing leaves this machine.',
  ];
  if (facts) {
    const skipped = facts.excluded.slice(0, 20).map((e) => `${cleanText(e.path)} (${cleanText(e.reason)})`);
    if (facts.excluded.length > 20) skipped.push(`and ${facts.excluded.length - 20} more`);
    lines.push(`Skipped without opening: ${skipped.length ? skipped.join(', ') : 'nothing sensitive found'}`);
    if (facts.truncated) lines.push("Discovery stopped at its file limit, so I didn't inspect the rest of the repo.");
  } else {
    lines.push('Skipped without opening: .env files, private keys, and credential files are never opened.');
  }
  lines.push(
    'I check Sandbox access only with your permission. I ask separately before saving a key for the Straddle CLI.',
    'Your coding agent reads and edits the repo under its own settings and sends content to its model provider.',
    `I keep run state in ${WIZARD_DIR}/ (git-ignored): receipt.json and events.jsonl. Neither ever holds your API key.`,
  );
  return lines;
}

export function sdkRecommendation(
  context: Pick<Receipt['context'], 'language' | 'straddleSdk'>,
  sdkForLanguage?: Readonly<Record<string, Choices['sdk']>>,
): SdkRecommendation | null {
  if (context.language.source !== 'developer' && context.straddleSdk) {
    const declared = declaredSdkFor(context.straddleSdk);
    if (declared) {
      const manifest = cleanText(context.straddleSdk.manifest);
      const pkg = cleanText(context.straddleSdk.package);
      const reason = manifest && pkg ? `Declared in ${manifest} (${pkg})`
        : pkg ? `Declared (${pkg})`
          : manifest ? `Declared in ${manifest}`
            : 'Declared in your project manifest';
      return { sdk: declared, source: 'declared', reason, shortLabel: 'Recommended' };
    }
  }
  const language = cleanText(context.language.value);
  const sdk = Object.hasOwn(SDK_FOR_LANGUAGE, language) ? SDK_FOR_LANGUAGE[language]
    : sdkForLanguage && Object.hasOwn(sdkForLanguage, language) ? sdkForLanguage[language] : undefined;
  if (!sdk || sdk === 'not decided') return null;
  return {
    sdk,
    source: 'language',
    reason: `Matches your ${language} project`,
    shortLabel: 'Recommended',
  };
}

export function onboardingOverview(opts: {
  facts: RepoFacts;
  context: Pick<Receipt['context'], 'language' | 'framework' | 'providers' | 'bankLink' | 'bankLinks'>;
  program: ProgramName;
  skills: readonly SkillName[];
  providersText: string;
  surface: 'workspace' | 'plain';
}): OnboardingOverview {
  const { facts, context, program, skills, providersText, surface } = opts;
  const language = cleanStack(context.language.value);
  const framework = cleanText(context.framework.value);
  const stack = framework && framework.toLowerCase() !== 'unknown' ? `${language} · ${framework}` : language;
  const found: string[] = [`Stack: ${stack}`];

  if (facts.straddleSdk) {
    const pkg = cleanText(facts.straddleSdk.package);
    const version = cleanText(facts.straddleSdk.version);
    const manifest = cleanText(facts.straddleSdk.manifest);
    const detail = `${pkg}${version ? ` ${version}` : ''}${manifest ? ` (${manifest})` : ''}`.trim();
    found.push(`Straddle SDK: ${detail || 'detected'}`);
  } else {
    found.push('Straddle SDK: none declared');
  }

  if (facts.straddleUsage?.files.length) {
    const files = facts.straddleUsage.files.slice(0, 3).map(cleanText).filter(Boolean);
    const extra = facts.straddleUsage.files.length > 3 ? `, +${facts.straddleUsage.files.length - 3} more` : '';
    if (files.length) found.push(`Existing Straddle calls: ${files.join(', ')}${extra}`);
  }

  const providers = cleanText(providersText)
    || (context.providers?.length ? context.providers.map(cleanText).filter(Boolean).join(', ') : '');
  if (providers) found.push(`Payment providers: ${providers}`);

  const activeBankLinks = context.bankLinks?.length
    ? context.bankLinks
    : facts.bankLinks?.length
      ? facts.bankLinks
      : (context.bankLink ?? facts.bankLink)
        ? [(context.bankLink ?? facts.bankLink)!]
        : [];
  if (activeBankLinks.length > 1) {
    const labels = activeBankLinks.map((b) => (b.source === 'quiltt' ? 'Quiltt Connector' : 'Plaid Link')).join(' and ');
    found.push(`Bank connection: ${labels} found (Plan will ask which connection to keep or whether to switch to Straddle Bridge)`);
  } else if (activeBankLinks.length === 1) {
    const label = activeBankLinks[0]!.source === 'quiltt' ? 'Quiltt Connector' : 'Plaid Link';
    found.push(`Bank connection: ${label} found (Plan will ask whether to keep it or switch to Straddle Bridge)`);
  }
  if (facts.truncated || facts.errors.length) {
    found.push('Some files could not be inspected; review the detected stack before continuing.');
  }

  const programInfo = programFor(program);
  const steps = stepTitles(skills);
  const next = programInfo.asksChoices
    ? steps ? `Answer a few setup questions, then run ${steps}.` : 'Answer a few setup questions before handing off to your coding agent.'
    : steps ? `Next: ${steps}. ${cleanText(programInfo.purpose)}` : cleanText(programInfo.purpose);

  const skipped = facts.excluded.length;
  const skippedSummary = skipped === 0 ? 'no sensitive files found' : `${skipped} ${skipped === 1 ? 'path' : 'paths'} skipped without opening`;
  const permissions = `Read manifests, file names, and non-test source/template files locally (${skippedSummary}). No files are edited and no Straddle API calls run without your permission.`;
  const hasExisting = facts.straddleSdk !== null || facts.straddleUsage !== null;
  const adjustHint = surface === 'workspace'
    ? 'Choose Change detected context to fix the language or framework, or Privacy and data to see what stays local. In the draft, press 1–6 (g1–g6 in the numbered workspace) to change an answer.'
    : hasExisting
      ? 'Enter c to fix language or framework, or p for privacy details.'
      : 'Enter b to go back and change an answer, c to fix language or framework, or p for privacy details.';

  return { found, next, permissions, adjustHint };
}

export function eventScopeForProducts(products: Choices['products'] | undefined): string {
  return products ? EVENT_SCOPE[products] : 'Payment events';
}

export function computeRevisionImpact(opts: {
  initial: DraftSnapshot;
  current: DraftSnapshot;
  context: Pick<Receipt['context'], 'language' | 'straddleSdk'>;
  access?: Access;
  delivery?: DeliveryDecision;
  planLog?: PlanDecisionLog;
  planApproved?: boolean;
  pendingRevision?: boolean;
}): RevisionImpact {
  const { initial, current, context, access, delivery, planLog, planApproved } = opts;
  const changed: AnswerChange[] = [];
  const kept: { readonly label: string; readonly value: string }[] = [];
  const needsDecision: DecisionFollowUp[] = [];
  const scopeLines: string[] = [];
  const addDecision = (field: DecisionFollowUp['field'], label: string, reason: string) =>
    needsDecision.push({ field, label, reason });

  const initialLanguage = cleanStack(initial.language);
  const currentLanguage = cleanStack(current.language);
  const languageChanged = initialLanguage !== currentLanguage;
  if (languageChanged) changed.push({ field: 'language', label: 'Language', from: initialLanguage, to: currentLanguage });

  const initialFramework = cleanStack(initial.framework);
  const currentFramework = cleanStack(current.framework);
  if (initialFramework !== currentFramework) {
    changed.push({ field: 'framework', label: 'Framework', from: initialFramework, to: currentFramework });
  }

  const changedFields = new Set<Field>();
  for (const key of fields) {
    const before = initial.answers[key];
    const after = current.answers[key];
    if (before !== after) {
      changedFields.add(key);
      changed.push({ field: key, label: labels[key], from: before ? names[before] : 'Unset', to: after ? names[after] : 'Unset' });
    } else if (after !== undefined) {
      kept.push({ label: labels[key], value: names[after] });
    }
  }

  const { products, integrationType, sdk, notificationPath, client, mode } = current.answers;
  const eventsSummary = eventScopeForProducts(products);
  const previousEvents = eventScopeForProducts(initial.answers.products);

  if (changedFields.has('products')) {
    if (eventsSummary !== previousEvents) scopeLines.push(`Events: ${previousEvents} → ${eventsSummary}`);
    const scopeLine = products ? PRODUCT_SCOPE[products] : undefined;
    if (scopeLine) scopeLines.push(scopeLine);
  }
  if (changedFields.has('notificationPath') && notificationPath && notificationPath !== 'not decided') {
    scopeLines.push(`Payment updates use ${names[notificationPath]} for ${eventsSummary}.`);
  }

  if (
    integrationType === 'direct'
    && (products === 'charges and payouts' || products === 'payouts')
    && (changedFields.has('products') || changedFields.has('integrationType'))
  ) {
    addDecision(
      'integrationType',
      labels.integrationType,
      'Direct pays from your own Straddle account (for example, paying your own suppliers). Choose SaaS platform or Marketplace instead if you onboard other businesses or move funds between third parties.',
    );
  }

  const recommended = sdkRecommendation({
    language: { value: currentLanguage, source: languageChanged ? 'developer' : context.language.source },
    straddleSdk: context.straddleSdk,
  });

  if (!sdk && (initial.answers.sdk !== undefined || languageChanged)) {
    addDecision(
      'sdk',
      labels.sdk,
      recommended
        ? `Choose an SDK (${recommended.sdk} is recommended: ${recommended.reason}).`
        : `No published Straddle SDK matches ${currentLanguage}. Choose an SDK for the service that handles payments or leave it open for your agent.`,
    );
  } else if (sdk && current.sdkSource === 'developer' && sdk !== 'not decided' && languageChanged) {
    if (recommended && recommended.sdk !== sdk) {
      addDecision('sdk', labels.sdk, `Your chosen ${sdk} SDK differs from the recommended ${recommended.sdk} SDK (${recommended.reason}). Keep ${sdk} or switch to ${recommended.sdk}.`);
    } else if (!recommended) {
      addDecision('sdk', labels.sdk, `Your chosen ${sdk} SDK was kept, though no published Straddle SDK matches ${currentLanguage}. Confirm ${sdk} or choose another SDK.`);
    }
  } else if (sdk && current.sdkSource === 'detected' && sdk !== 'not decided' && (!recommended || recommended.sdk !== sdk)) {
    addDecision(
      'sdk',
      labels.sdk,
      recommended
        ? `Detected SDK (${sdk}) no longer matches ${currentLanguage}; update to ${recommended.sdk} or pick an SDK.`
        : `No published Straddle SDK matches ${currentLanguage}; choose an SDK before continuing.`,
    );
  }

  if (access && integrationType) {
    if (integrationType === 'not decided') {
      addDecision(
        'connection',
        'Sandbox access',
        access === 'Embed'
          ? 'Sandbox key has Embed access. Choose SaaS platform or Marketplace.'
          : 'Sandbox key has Direct access. Choose Direct or switch to an Embed Sandbox key.',
      );
    } else if (!modelMatches(access, integrationType)) {
      addDecision(
        'connection',
        'Sandbox access',
        access === 'Direct'
          ? `Sandbox key has Direct access, which does not match ${names[integrationType]}. Switch business model to Direct or change the Sandbox connection.`
          : 'Sandbox key has Embed access, which does not match Direct. Switch business model to SaaS platform or Marketplace, or change the Sandbox connection.',
      );
    }
  } else if (!integrationType && initial.answers.integrationType) {
    addDecision('integrationType', labels.integrationType, 'Business model was cleared. Choose Direct, SaaS platform, or Marketplace.');
  }

  if (delivery) {
    const mixed = delivery.conflicts.find((conflict) => conflict.kind === 'mixed');
    if (mixed?.kind === 'mixed') {
      addDecision('notificationPath', labels.notificationPath, `Multiple payment update endpoints found in your code (${mixed.existing.map(deliveryLabel).join(' and ')}). Choose which endpoint to keep.`);
    } else if (!notificationPath && (delivery.value === null || initial.answers.notificationPath !== undefined)) {
      addDecision('notificationPath', labels.notificationPath, 'Payment updates is unresolved. Choose Webhook endpoint, FIFO endpoint, or Polling endpoint.');
    }
  }

  if (!client && initial.answers.client) {
    addDecision('client', labels.client, 'Coding agent was cleared. Choose an agent to launch or switch back to Use existing session.');
  }
  if (!mode && initial.answers.mode) {
    addDecision('mode', labels.mode, 'Handoff mode was cleared. Choose Launch agent or Use existing session.');
  }

  if (planApproved && planLog) {
    for (const key of PLAN_CONFLICT_KEYS) {
      const settledRaw = planLog.settled[key];
      const currentValue = current.answers[key];
      if (!settledRaw || !currentValue) continue;
      const label = labels[key];
      const settledChoice = planChoice(key, settledRaw);
      const settledDisplay = settledChoice ? names[settledChoice] : cleanText(settledRaw);
      if (currentValue === 'not decided') {
        if (opts.pendingRevision || changedFields.has(key)) {
          addDecision('plan', `Approved plan (${label})`, `${label} was reopened (${names[currentValue]}), which differs from the approved plan (${settledDisplay}). Revise and re-approve the plan before Integrate.`);
        }
        continue;
      }
      const conflicts = settledChoice ? settledChoice !== currentValue : cleanText(settledRaw).toLowerCase() !== names[currentValue].toLowerCase();
      if (conflicts) {
        addDecision('plan', `Approved plan (${label})`, `${label} (${names[currentValue]}) differs from the approved plan (${settledDisplay}). Revise and re-approve the plan before Integrate.`);
      }
    }
  }

  return { changed, kept, needsDecision, eventsSummary, scopeLines };
}

export function formatRevisionLines(impact: RevisionImpact): string[] {
  const lines: string[] = [];
  if (impact.changed.length > 0) {
    lines.push(`Changed: ${impact.changed.map((c) => `${c.label}: ${c.from} → ${c.to}`).join(' · ')}`);
    if (impact.kept.length > 0) {
      lines.push(`Kept: ${impact.kept.map((item) => `${item.label}: ${item.value}`).join(' · ')}`);
    }
  }
  lines.push(...impact.scopeLines);
  for (const followUp of impact.needsDecision) {
    lines.push(`Needs decision (${followUp.label}): ${followUp.reason}`);
  }
  return lines;
}
