import { readRepoFile } from './discovery.ts';
import { section, tableRows } from './markdown.ts';
import { INTEGRATION_PLAN } from './programs.ts';
import type { Choices } from './receipt.ts';
import { sanitize } from './tui.ts';

export const PLAN_LABELS = {
  products: 'products',
  integrationType: 'integration type',
  sdk: 'SDK',
  notificationPath: 'notification path',
  bankConnection: 'bank connection',
} as const;

export type PlanDecisionKey = keyof typeof PLAN_LABELS;
export type PlanDecisions = Partial<Record<PlanDecisionKey, string>>;

export type DecisionKind = 'answer' | 'evidence' | 'recommendation' | 'open';

export const DECISION_GROUPS = [
  { title: 'Confirmed choices', kinds: ['answer', 'evidence'] },
  { title: 'Recommendations and assumptions', kinds: ['recommendation'] },
  { title: 'Open decisions', kinds: ['open'] },
] as const;

export interface PlanDecisionRow {
  number: string;
  topic: string;
  answer: string;
  source: string;
  why: string;
  kind: DecisionKind;
  key: PlanDecisionKey | null;
  adoptionPending: boolean;
}

export interface PlanDecisionLog {
  rows: PlanDecisionRow[];
  settled: PlanDecisions;
  byKey: Partial<Record<PlanDecisionKey, PlanDecisionRow>>;
  adoptionPending: PlanDecisionRow[];
}

const DISPLAY_LABELS: Record<PlanDecisionKey, string> = {
  products: 'Products',
  integrationType: 'Integration type',
  sdk: 'SDK',
  notificationPath: 'Notification path',
  bankConnection: 'Bank connection',
};

const OPEN_ANSWER = /^(?:open(?=$|[\s(.:\-–—])|unresolved\b|not decided\b|unknown\b|tbd\b|none$|n\/a$|-+$)/i;
const OPEN_SOURCE = /^(?:open(?=$|[\s(.:\-–—])|unresolved\b)/i;
const OPEN_QUALIFIER = /\((?:open|unresolved)\b/i;

const RECOMMENDATION_SOURCE = /^(?:assumption\b|inferred\b|unverified\b|default\b|recommended\b|recommendation\b)/i;
const RECOMMENDATION_ANSWER = /^(?:assumption\b|inferred\b|unverified\b|recommended\b|recommendation\b)/i;
const RECOMMENDATION_QUALIFIER = /\((?:assumption|inferred|unverified|default|recommended|recommendation)\b/i;

const ADOPTION_PENDING_START = /^(?:inferred\b|assumption\b|unverified\b)/i;
const ADOPTION_PENDING_QUALIFIER = /\((?:inferred|assumption|unverified)\b/i;

const DEVELOPER_SOURCE = /^developer\b/i;

const bare = (value: string) => sanitize(value).replaceAll('`', '').trim();

export function decisionNumber(value: string): string {
  return value.replace(/^q(?=\d)/i, '').replace(/\.$/, '').toLowerCase();
}
export function displayLabel(key: PlanDecisionKey): string {
  return DISPLAY_LABELS[key];
}

// Strict precedence: open > recommendation > answer > evidence.
export function decisionKind(answer: string, source: string, status?: string): DecisionKind {
  const a = bare(answer);
  const s = bare(source);
  const st = status ? bare(status) : '';

  if (
    !a
    || a.includes(' / ')
    || a.startsWith('<')
    || OPEN_ANSWER.test(a)
    || OPEN_QUALIFIER.test(a)
    || OPEN_SOURCE.test(s)
    || OPEN_QUALIFIER.test(s)
    || (st.length > 0 && OPEN_SOURCE.test(st))
  ) {
    return 'open';
  }

  if (
    RECOMMENDATION_SOURCE.test(s)
    || RECOMMENDATION_QUALIFIER.test(s)
    || (st.length > 0 && RECOMMENDATION_SOURCE.test(st))
  ) {
    return 'recommendation';
  }

  if (DEVELOPER_SOURCE.test(s)) return 'answer';

  if (RECOMMENDATION_ANSWER.test(a) || RECOMMENDATION_QUALIFIER.test(a)) {
    return 'recommendation';
  }

  return 'evidence';
}

function isAdoptionPending(answer: string, source: string): boolean {
  const a = bare(answer);
  const s = bare(source);
  if (ADOPTION_PENDING_START.test(s) || ADOPTION_PENDING_QUALIFIER.test(s)) return true;
  if (DEVELOPER_SOURCE.test(s) && !RECOMMENDATION_QUALIFIER.test(s)) return false;
  return ADOPTION_PENDING_START.test(a) || ADOPTION_PENDING_QUALIFIER.test(a);
}

export function planChoice<K extends keyof Choices>(key: K, answer?: string): Choices[K] | undefined {
  if (!answer) return undefined;
  const cleaned = bare(answer)
    .replace(/^(?:recommended|recommendation|assumption)\s*:\s*/i, '')
    .replace(/\s+/g, ' ');
  if (!cleaned || cleaned.includes(' / ') || cleaned.startsWith('<')) return undefined;
  const lower = cleaned.toLowerCase();
  const base = lower.replace(/\s*\([^)]*\)\s*$/, '').trim();

  switch (key) {
    case 'integrationType': {
      if (base === 'account' || base === 'direct' || base === 'direct account') return 'direct' as Choices[K];
      if (base === 'saas' || base === 'saas platform') return 'SaaS' as Choices[K];
      if (base === 'marketplace') return 'marketplace' as Choices[K];
      return undefined;
    }
    case 'notificationPath': {
      if (/^(?:(?:http\s+post|signed)\s+)?webhooks?(?:\s+endpoint)?$/.test(base)) return 'webhook endpoint' as Choices[K];
      if (/^fifo(?:\s+webhook)?(?:\s+endpoint)?$/.test(base)) return 'FIFO endpoint' as Choices[K];
      if (/^(?:event\s+)?polling\s+endpoint$/.test(base)) return 'polling endpoint' as Choices[K];
      return undefined;
    }
    case 'products': {
      if (base === 'charges' || base === 'pay by bank charges' || base === 'charges only') return 'charges' as Choices[K];
      if (base === 'payouts' || base === 'payouts only') return 'payouts' as Choices[K];
      if (base === 'charges and payouts' || base === 'charges & payouts' || base === 'charges + payouts' || base === 'both') {
        return 'charges and payouts' as Choices[K];
      }
      return undefined;
    }
    case 'sdk': {
      if (base === 'typescript' || base === 'ts' || base === '@straddlecom/straddle') return 'TypeScript' as Choices[K];
      if (base === 'python' || base === 'straddle-python') return 'Python' as Choices[K];
      if (base === 'ruby' || base === 'straddle-ruby') return 'Ruby' as Choices[K];
      if (base === 'c#' || base === 'csharp' || base === '.net' || base === 'dotnet' || base === 'straddle-dotnet') return 'C#' as Choices[K];
      if (base === 'go' || base === 'golang' || base === 'straddle-go' || base === 'github.com/straddle-build/straddle-go') return 'Go' as Choices[K];
      return undefined;
    }
  }
}

export function planDecisionLog(planText: string): PlanDecisionLog {
  const rows: PlanDecisionRow[] = [];
  const settled: PlanDecisions = {};
  const byKey: Partial<Record<PlanDecisionKey, PlanDecisionRow>> = {};
  const adoptionPending: PlanDecisionRow[] = [];
  const keys = Object.keys(PLAN_LABELS) as PlanDecisionKey[];

  for (const raw of tableRows(section(planText, 'Decisions'))) {
    const number = sanitize(raw['#'] ?? '').trim();
    const topic = sanitize(raw.Decision ?? raw.Topic ?? '').trim();
    const answer = sanitize(raw.Answer ?? raw.Choice ?? '').trim();
    const source = sanitize(raw.Source ?? '').trim();
    const why = sanitize(raw.Why ?? '').trim();
    const status = raw.Status !== undefined ? sanitize(raw.Status).trim() : undefined;
    const kind = decisionKind(answer, source, status);
    const key = keys.find((k) => PLAN_LABELS[k].toLowerCase() === topic.toLowerCase()) ?? null;
    const pending = isAdoptionPending(answer, source);
    const row: PlanDecisionRow = { number, topic, answer, source, why, kind, key, adoptionPending: pending };
    rows.push(row);
    if (key) byKey[key] = row;
    if (pending) adoptionPending.push(row);
  }

  for (const key of keys) {
    const row = byKey[key];
    if (row && (row.kind === 'answer' || row.kind === 'evidence')) settled[key] = row.answer;
  }
  return { rows, settled, byKey, adoptionPending };
}

export function readPlanDecisionLog(repo: string, exclude: readonly string[], file: string = INTEGRATION_PLAN): PlanDecisionLog {
  const plan = readRepoFile(repo, file, exclude);
  return plan.kind === 'read' ? planDecisionLog(plan.text) : { rows: [], settled: {}, byKey: {}, adoptionPending: [] };
}
