import { wizardCmd } from './command.ts';
import { dashboardHandoffGuidance, dashboardWebhooksGuidance } from './dashboard.ts';
import type { StraddleUsage } from './discovery.ts';
import { ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, INTEGRATION_PLAN } from './programs.ts';
import { sanitize } from './tui.ts';

export const ADD_CAPABILITIES = [
  'charges',
  'payouts',
  'bridge',
  'paykeys',
  'embed',
  'webhooks',
  'returns',
] as const;

export type AddCapability = (typeof ADD_CAPABILITIES)[number];

export interface AddCapabilitySpec {
  readonly slug: AddCapability;
  readonly label: string;
  readonly summary: string;
  readonly aliases: readonly string[];
  readonly references: readonly string[];
}

export const ADD_CAPABILITY_SPECS: Readonly<Record<AddCapability, AddCapabilitySpec>> = {
  charges: {
    slug: 'charges',
    label: 'Charges',
    summary: 'ACH bank payments (collect from customers)',
    aliases: ['charge', 'pay-by-bank'],
    references: ['references/charges.md', 'references/ach-timing-and-consent.md', 'references/sandbox-outcomes.md'],
  },
  payouts: {
    slug: 'payouts',
    label: 'Payouts',
    summary: 'ACH disbursements (send money to bank accounts)',
    aliases: ['payout', 'disbursements'],
    references: ['references/payouts.md', 'references/ach-timing-and-consent.md', 'references/sandbox-outcomes.md'],
  },
  bridge: {
    slug: 'bridge',
    label: 'Bridge',
    summary: 'Bank account linking widget and paykey creation',
    aliases: ['bridge-widget', 'bridge-paykeys'],
    references: ['references/bridge-and-paykeys.md', 'references/customers-identity.md', 'references/sandbox-outcomes.md'],
  },
  paykeys: {
    slug: 'paykeys',
    label: 'Paykeys',
    summary: 'Tokenized bank accounts, reviews, balance checks, and lifecycle',
    aliases: ['paykey'],
    references: ['references/bridge-and-paykeys.md', 'references/sandbox-outcomes.md'],
  },
  embed: {
    slug: 'embed',
    label: 'Embed accounts',
    summary: 'SaaS and marketplace onboarding and accounts',
    aliases: ['accounts', 'embed-accounts', 'platforms'],
    references: ['references/platforms.md', 'references/account-scope.md', 'references/sandbox-outcomes.md'],
  },
  webhooks: {
    slug: 'webhooks',
    label: 'Webhooks',
    summary: 'Signed webhook notifications',
    aliases: ['webhook', 'notifications'],
    references: ['references/webhooks.md', 'references/receiving-webhooks.md', 'references/notifications.md'],
  },
  returns: {
    slug: 'returns',
    label: 'Returns and reversals',
    summary: 'ACH return codes, reversals, refunds, and resubmits',
    aliases: ['return', 'reversal', 'reversals', 'refunds', 'return-handling', 'disputes'],
    references: ['references/returns-and-disputes.md', 'references/refunds-and-resubmits.md', 'references/sandbox-outcomes.md'],
  },
};

const CAPABILITY_LOOKUP = new Map<string, AddCapability>();
for (const slug of ADD_CAPABILITIES) {
  CAPABILITY_LOOKUP.set(slug, slug);
  for (const alias of ADD_CAPABILITY_SPECS[slug].aliases) {
    CAPABILITY_LOOKUP.set(alias, slug);
  }
}

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const MAX_CAPABILITY_ARG_LENGTH = 64;

export function isAddCapability(value: unknown): value is AddCapability {
  return typeof value === 'string' && Object.hasOwn(ADD_CAPABILITY_SPECS, value);
}

export type AddCapabilityResolution =
  | { ok: true; capability: AddCapability; spec: AddCapabilitySpec; aliasUsed: boolean }
  | { ok: false; reason: string; input: string };

export function resolveAddCapability(raw: string): AddCapabilityResolution {
  const safeInput = sanitize(raw).replace(/\r?\n/g, ' ').trim();
  if (CONTROL_CHARS.test(raw) || raw.length > MAX_CAPABILITY_ARG_LENGTH) {
    return { ok: false, reason: `Unknown capability "${safeInput}".`, input: safeInput };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { ok: false, reason: 'Capability name cannot be empty.', input: safeInput };
  }
  const capability = CAPABILITY_LOOKUP.get(normalized);
  if (!capability) {
    return { ok: false, reason: `Unknown capability "${safeInput}".`, input: safeInput };
  }
  return {
    ok: true,
    capability,
    spec: ADD_CAPABILITY_SPECS[capability],
    aliasUsed: normalized !== capability,
  };
}

export function formatAddCapabilityError(error: Extract<AddCapabilityResolution, { ok: false }>, env?: NodeJS.ProcessEnv): string {
  const lines = [error.reason, 'Available capabilities:'];
  const width = Math.max(12, ...ADD_CAPABILITIES.map((slug) => slug.length + 2));
  for (const slug of ADD_CAPABILITIES) {
    const spec = ADD_CAPABILITY_SPECS[slug];
    lines.push(`  ${slug.padEnd(width)}${spec.label}: ${spec.summary}`);
  }
  const add = wizardCmd('add', { env });
  lines.push(`Run \`${add} <capability>\` or \`${add}\` to pick interactively.`);
  return lines.join('\n');
}

export function isCapabilityDetected(capability: AddCapability, usage: StraddleUsage | null | undefined): boolean {
  if (!usage) return false;
  if (capability === 'webhooks') return usage.notifications.includes('webhook');
  return usage.capabilities.includes(capability);
}

export function detectedAddCapabilities(usage: StraddleUsage | null | undefined): AddCapability[] {
  return ADD_CAPABILITIES.filter((capability) => isCapabilityDetected(capability, usage));
}

export function missingAddCapabilities(usage: StraddleUsage | null | undefined): AddCapability[] {
  return ADD_CAPABILITIES.filter((capability) => !isCapabilityDetected(capability, usage));
}

export function capabilityPickerHint(capability: AddCapability, usage: StraddleUsage | null | undefined): string {
  const spec = ADD_CAPABILITY_SPECS[capability];
  if (isCapabilityDetected(capability, usage)) {
    return `${spec.summary} (already detected; extend or harden)`;
  }
  if (capability === 'webhooks') {
    if (usage?.notifications.includes('status_polling')) {
      return 'Signed webhook notifications (recommended; status polling detected in this repo)';
    }
    if (usage?.notifications.includes('polling_endpoint')) {
      return 'Signed webhook notifications (optional; Polling Endpoint already detected in this repo)';
    }
    if (usage?.notifications.includes('fifo_endpoint')) {
      return 'Signed webhook notifications (optional; FIFO endpoint already detected in this repo)';
    }
  }
  return spec.summary;
}

export function addPlanPrompt(
  capability: AddCapability,
  options: { usage?: StraddleUsage | null; hasPriorPlan?: boolean; env?: NodeJS.ProcessEnv } = {},
): string {
  const spec = ADD_CAPABILITY_SPECS[capability];
  let pollingNote: string | undefined;
  if (capability === 'webhooks') {
    if (options.usage?.notifications.includes('status_polling')) {
      pollingNote = 'Status polling detected in this repo. Plan how to replace status polling loops with signed webhooks without disrupting existing payment flows.';
    } else if (options.usage?.notifications.includes('polling_endpoint')) {
      pollingNote = 'A Polling Endpoint is already in use. Plan to add signed webhooks alongside it or in its place only if the developer wants real-time push delivery.';
    } else if (options.usage?.notifications.includes('fifo_endpoint')) {
      pollingNote = 'A FIFO endpoint is already in use. Plan to add standard webhooks alongside it or in its place only if the developer wants to move off ordered FIFO delivery.';
    }
  }
  const priorPlanNote = options.hasPriorPlan
    ? `Read \`${INTEGRATION_PLAN}\` for context if helpful, and never modify or overwrite \`${INTEGRATION_PLAN}\`, \`straddle-integration-report.md\`, \`straddle-test-evidence.md\`, or \`straddle-go-live-report.md\`.`
    : `Never modify or overwrite any existing \`${INTEGRATION_PLAN}\`, \`straddle-integration-report.md\`, \`straddle-test-evidence.md\`, or \`straddle-go-live-report.md\`.`;
  const webhookDashboardNote = capability === 'webhooks'
    ? `For Dashboard-only webhook endpoint setup and \`whsec_\` signing secret retrieval, lead with ${dashboardWebhooksGuidance('sandbox', 'configure')} Offer Straddle CLI verification in place (\`straddle webhook fire\` and \`straddle events tail\`) where supported.`
    : undefined;
  const body = [
    `Additive capability mode (\`${wizardCmd('add', { env: options.env })} ${spec.slug}\`): add ${spec.label} (${spec.summary}) to the existing Straddle integration.`,
    `Inspect the existing Straddle client, auth, environment setup, error handling, and repo conventions instead of re-asking Day-0 setup questions (SDK, integration model, language, framework).`,
    `Consult straddle-best-practices references: ${spec.references.join(', ')}.`,
    ...(pollingNote ? [pollingNote] : []),
    ...(webhookDashboardNote ? [webhookDashboardNote] : []),
    priorPlanNote,
    `Write ONLY \`${ADD_PLAN}\` with these lines under \`## Status\`: \`- Plan origin: additive\`, \`- Target capability: ${spec.slug}\`, \`- Plan state: Draft\`, \`- Approval: none\`. Scope \`## File changes\` and \`## Future Sandbox writes\` strictly to ${spec.label}.`,
    `Keep application source files read-only and send zero Straddle requests during this planning phase. Only after the developer reviews and explicitly approves \`${ADD_PLAN}\`, follow straddle-plan step 6 to record \`- Plan state: Approved\` and \`- Approval: <YYYY-MM-DD>, "<words>", recorded by straddle-plan, sha256 <64 hex>\` (computed on \`${ADD_PLAN}\` without its \`- Plan state:\` and \`- Approval:\` lines), then emit STRADDLE_HANDOFF for straddle-plan so Straddle Wizard can verify approval before starting Integrate and Test.`,
  ].join(' ');
  return capability === 'webhooks' ? `${body}\n${dashboardHandoffGuidance('sandbox')}` : body;
}

export function addBuildPrompt(
  capability: AddCapability,
  options: { hasPostReview?: boolean; env?: NodeJS.ProcessEnv } = {},
): string {
  const spec = ADD_CAPABILITY_SPECS[capability];
  const webhookDashboardNote = capability === 'webhooks'
    ? `For Dashboard-only webhook endpoint setup and \`whsec_\` signing secret retrieval, lead with ${dashboardWebhooksGuidance('sandbox', 'configure')} Offer Straddle CLI verification in place (\`straddle webhook fire\` and \`straddle events tail\`) where supported.`
    : undefined;
  const body = [
    `Additive build and Sandbox test mode (\`${wizardCmd('add', { env: options.env })} ${spec.slug}\`): implement and test ONLY ${spec.label} (${spec.summary}) from the approved additive plan \`${ADD_PLAN}\`.`,
    `Consult straddle-best-practices references: ${spec.references.join(', ')}.`,
    ...(webhookDashboardNote ? [webhookDashboardNote] : []),
    `Verify approval against \`${ADD_PLAN}\` (not \`${INTEGRATION_PLAN}\`), reuse the existing Straddle client, auth, and repo conventions, and edit only files authorized in \`${ADD_PLAN}\`.`,
    `Write the additive integration report to \`${ADD_INTEGRATION_REPORT}\` and additive test evidence to \`${ADD_TEST_EVIDENCE}\`, each with \`Plan: ${ADD_PLAN}\` and \`Plan hash: <approved sha256 of ${ADD_PLAN}>\`. Never modify or overwrite \`${INTEGRATION_PLAN}\`, \`straddle-integration-report.md\`, \`straddle-test-evidence.md\`, or \`straddle-go-live-report.md\`.`,
    `Show a preview and get explicit developer approval before every Sandbox write, and scope Sandbox testing strictly to ${spec.label}.`,
    options.hasPostReview
      ? 'Straddle Wizard will run an isolated read-only payment review on the additive diff after straddle-test STRADDLE_HANDOFF; return control at the handoff without starting a second review.'
      : 'Return control at straddle-test STRADDLE_HANDOFF with a concise summary of the additive changes and Sandbox evidence.',
  ].join(' ');
  return capability === 'webhooks' ? `${body}\n${dashboardHandoffGuidance('sandbox')}` : body;
}
