import { wizardCommandTokens } from './command.ts';
import type { ScrollbackDocument } from './tui-scrollback.ts';

export const PLAYBOOKS_OVERVIEW_URL = 'https://docs.straddle.com/playbooks/overview';
export const PLAYBOOK_SCHEMA_VERSION = 1;

export const PLAYBOOK_SLUGS = [
  'reconcile-payments',
  'payment-progress',
  'returns',
  'identity-review',
  'expiring-paykeys',
  'account-cash-flow',
  'investigate-data',
] as const;

export type PlaybookSlug = (typeof PLAYBOOK_SLUGS)[number];

export interface PlaybookGuide {
  readonly id: `playbook.${PlaybookSlug}`;
  readonly slug: PlaybookSlug;
  readonly aliases: readonly string[];
  readonly title: string;
  readonly summary: string;
  readonly answers: string;
  // The records it looks at. Only the Workbench table shows this.
  readonly covers: string;
  readonly evidence: readonly string[];
  readonly timeBasis: string;
  readonly caveats: readonly string[];
  readonly sourceUrl: `https://docs.straddle.com/playbooks/${PlaybookSlug}`;
  readonly availability: 'guide_only';
  readonly canRun: false;
  readonly executionNote: string;
  readonly argv: readonly [...string[], 'playbook', PlaybookSlug];
}

const SCOPE = 'Environment, acting account, and time of the last complete sync.';
const GUIDE_ONLY = 'Guide only. Even after an upgrade, this command never runs an investigation or reads live or local account data.';

type GuideContent = Pick<PlaybookGuide, 'title' | 'summary' | 'answers' | 'covers' | 'evidence' | 'timeBasis' | 'caveats' | 'aliases'>;

const CONTENT: Record<PlaybookSlug, GuideContent> = {
  'reconcile-payments': {
    title: 'Reconcile payments',
    summary: 'Match charges and payouts to funding events and investigate missing links.',
    answers: 'Which payments made up a deposit or other funding event?',
    covers: 'Payments, funding events',
    evidence: [SCOPE, 'Payment IDs, statuses, amounts, and funding references.', 'Funding event ID, amount, direction, status, and corresponding bank activity.'],
    timeBasis: 'Match records by funding event ID at sync time, not by payment creation date.',
    caveats: [
      'A payment linked to multiple events counts in full in each group.',
      'A zero amount can mean the funding event is missing. Verify the event before interpreting the total.',
    ],
    aliases: ['reconcile', 'reconciliation'],
  },
  'payment-progress': {
    title: 'Check payment progress',
    summary: 'Group payments by status and identify candidates for cancellation review.',
    answers: 'What is the status of each payment, and which might still be cancelable?',
    covers: 'Payments',
    evidence: [SCOPE, 'Charge and payout IDs, amounts, statuses, and current hold details.'],
    timeBasis: 'Cancellation candidates reflect the stored status at the last sync.',
    caveats: ['Check current status, hold details, and permissions before relying on a candidate list.'],
    aliases: ['pipeline', 'progress'],
  },
  returns: {
    title: 'Investigate failed and returned payments',
    summary: 'Inspect failure reasons and find repeated failures by paykey or customer.',
    answers: 'Which payments failed or reversed, and why?',
    covers: 'Payments',
    evidence: [SCOPE, 'Payment IDs, creation dates, failed or reversed statuses, and current status_details codes and reasons.', 'Paykeys or customer IDs to group repeated failures.'],
    timeBasis: 'In the Straddle CLI, --days filters by payment creation time (created_at), not when the payment failed or was returned.',
    caveats: ['A payment created before the window can be missing even if it failed today. Records with missing or invalid creation dates remain in the report.'],
    aliases: ['return', 'failed-payments', 'failures', 'reversals'],
  },
  'identity-review': {
    title: 'Review identity queue items',
    summary: 'Find customers and paykeys in review and collect evidence for a decision.',
    answers: 'Which customers and paykeys need identity review?',
    covers: 'Customers, paykeys',
    evidence: [SCOPE, 'Customer and paykey IDs, stored review statuses, creation dates, and current review details.'],
    timeBasis: 'age_days counts whole days since resource creation, not time in review.',
    caveats: ['Review duration requires the time the item entered review. Marketplace customers and paykeys belong to the platform.'],
    aliases: ['review-queue', 'identity'],
  },
  'expiring-paykeys': {
    title: 'Find paykeys that need attention',
    summary: 'Identify expired or expiring paykeys and recoverable blocks.',
    answers: 'Which paykeys expire soon, and which blocked paykeys qualify for unblocking?',
    covers: 'Paykeys',
    evidence: [SCOPE, 'Paykey and customer IDs, expires_at, current status, and unblock_eligible.'],
    timeBasis: 'The expiration window uses whole days remaining until expires_at, rounded down.',
    caveats: ['Expiration takes priority over a block. Without a valid expires_at, zero days remaining does not prove expiration.'],
    aliases: ['expiring', 'paykeys', 'blocked-paykeys'],
  },
  'account-cash-flow': {
    title: 'Compare charge and payout volume',
    summary: 'Compare payment creation volume by day or seven-day period.',
    answers: 'How many charges and payouts did you create, and what were the totals?',
    covers: 'Charges, payouts',
    evidence: [SCOPE, 'Payment types, statuses, amounts, creation dates, reporting window, and local time zone.'],
    timeBasis: 'Group payments by created_at in the local time zone. Seven-day periods start on the first day of the window.',
    caveats: ['Counts and totals exclude failed, reversed, and cancelled payments but include payments that have not settled. They measure payment creation volume, not bank transfers.'],
    aliases: ['cashflow', 'cash-flow', 'volume'],
  },
  'investigate-data': {
    title: 'Investigate payment data',
    summary: 'Search local records or use read-only SQL to compare counts and amounts.',
    answers: 'Which payments match a search or query, and what do they total?',
    covers: 'Payments',
    evidence: [SCOPE, 'Search terms or SQL, matching payment IDs, and sync coverage for each resource in the query.'],
    timeBasis: 'Results reflect the last sync. Without a date filter, the status summary covers all stored dates.',
    caveats: ['Search limits can hide matches. Use SQL for complete counts and separate charges from payouts when direction matters.'],
    aliases: ['search', 'sql', 'data'],
  },
};

// What one guide asks for beyond the scope every guide needs.
export const ownEvidence = ({ evidence }: PlaybookGuide): readonly string[] => evidence.filter(item => item !== SCOPE);

const command = wizardCommandTokens();
export const PLAYBOOKS: readonly PlaybookGuide[] = PLAYBOOK_SLUGS.map((slug): PlaybookGuide => ({
  ...CONTENT[slug],
  id: `playbook.${slug}`,
  slug,
  sourceUrl: `https://docs.straddle.com/playbooks/${slug}`,
  availability: 'guide_only',
  canRun: false,
  executionNote: GUIDE_ONLY,
  argv: [...command, 'playbook', slug],
}));

// The one playbook Wizard can also carry out.
export const RECONCILE_PLAYBOOK: PlaybookGuide['id'] = 'playbook.reconcile-payments';

export function resolvePlaybook(raw: string): PlaybookGuide | undefined {
  if (raw.length > 64 || /[^a-zA-Z -]/.test(raw)) return undefined;
  const name = raw.trim().toLowerCase();
  return PLAYBOOKS.find(({ slug, aliases }) => slug === name || aliases.includes(name));
}

function guideJson(guide: PlaybookGuide) {
  return {
    id: guide.id,
    slug: guide.slug,
    title: guide.title,
    aliases: guide.aliases,
    summary: guide.summary,
    answers: guide.answers,
    evidence: guide.evidence,
    time_basis: guide.timeBasis,
    caveats: guide.caveats,
    source_url: guide.sourceUrl,
    availability: guide.availability,
    can_run: guide.canRun,
    execution_note: guide.executionNote,
    argv: guide.argv,
  };
}

export function formatPlaybookList(json: boolean): string {
  if (json) {
    return JSON.stringify({
      schema_version: PLAYBOOK_SCHEMA_VERSION, ok: true, overview_url: PLAYBOOKS_OVERVIEW_URL, playbooks: PLAYBOOKS.map(guideJson),
    }, null, 2);
  }
  return [
    'Payment operations playbooks',
    GUIDE_ONLY,
    `Evidence for every guide: ${SCOPE}`,
    '',
    ...PLAYBOOKS.map(guide => `${guide.argv.join(' ')}\n  ${guide.answers}\n  Evidence: ${ownEvidence(guide).join(' ')}`),
    '',
    `Overview: ${PLAYBOOKS_OVERVIEW_URL}`,
  ].join('\n');
}

export function formatPlaybook(guide: PlaybookGuide, json: boolean): string {
  if (json) return JSON.stringify({ schema_version: PLAYBOOK_SCHEMA_VERSION, ok: true, playbook: guideJson(guide) }, null, 2);
  return [
    guide.title,
    guide.answers,
    guide.executionNote,
    '',
    'Evidence for the investigation:',
    ...guide.evidence.map((item) => `  - ${item}`),
    '',
    `Time basis: ${guide.timeBasis}`,
    ...guide.caveats,
    '',
    `Source: ${guide.sourceUrl}`,
  ].join('\n');
}

export function playbookListScrollbackDocument(): ScrollbackDocument {
  return {
    title: 'Payment operations playbooks',
    subtitle: GUIDE_ONLY,
    sections: [
      {
        kind: 'table',
        headers: ['Playbook', 'Answers', 'Evidence'],
        rows: PLAYBOOKS.map(guide => [guide.slug, guide.answers, ownEvidence(guide).join(' ')]),
      },
      {
        kind: 'key-values',
        rows: [
          ['Evidence for all', SCOPE],
          ['Open one', `${command.join(' ')} playbook <name>`],
          ['Overview', PLAYBOOKS_OVERVIEW_URL],
        ],
      },
    ],
  };
}

export function playbookScrollbackDocument(guide: PlaybookGuide): ScrollbackDocument {
  return {
    title: guide.title,
    subtitle: guide.answers,
    sections: [
      { kind: 'bullets', heading: 'Evidence for the investigation', items: guide.evidence },
      { kind: 'bullets', heading: 'Time basis', items: [guide.timeBasis] },
      { kind: 'bullets', heading: 'Caveats', items: guide.caveats, tone: 'warning' },
      { kind: 'key-values', rows: [['Execution', guide.executionNote], ['Source', guide.sourceUrl]] },
    ],
  };
}

export function formatDiscoveryError(
  code: 'invalid_arguments' | 'unknown_playbook' | 'unsupported_option' | 'execution_error',
  message: string,
  validChoices?: readonly string[],
): string {
  return JSON.stringify({
    schema_version: PLAYBOOK_SCHEMA_VERSION, ok: false, error: { code, message, valid_choices: validChoices },
  }, null, 2);
}
