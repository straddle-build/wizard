import { field, text } from './json.ts';

// What `straddle reconcile --json` prints, checked in full before any total is shown, so a changed or older CLI never
// yields a made-up number.

export type ReconcileMode = 'all' | 'outstanding' | 'funding-event';

interface Selection { readonly mode: ReconcileMode; readonly fundingEventId?: string }

export interface Payment { readonly id: string; readonly type: string; readonly status: string; readonly amount: number }
export interface Bucket { readonly count: number; readonly total: number; readonly payments: readonly Payment[] }
export interface FundingEvent extends Bucket { readonly id: string; readonly status?: string; readonly direction?: string; readonly amount: number }
export interface ResourceSync {
  readonly resource: string; readonly status: string; readonly lastSyncedAt: string | null; readonly reason?: string; readonly detail?: string;
}
export interface Provenance {
  readonly scope: { readonly profile: string | null; readonly environment: string | null; readonly account: string | null };
  readonly complete: boolean;
  readonly incompleteReasons: readonly string[];
  readonly resources: readonly ResourceSync[];
  readonly dependentErrors: readonly ResourceSync[];
  readonly hiddenLegacyRecords: number;
  readonly warnings: readonly string[];
}
export interface Reconciliation { readonly events: readonly FundingEvent[]; readonly outstanding?: Bucket; readonly provenance: Provenance }

export class ContractError extends Error { }

function contract<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new ContractError(name);
  return value;
}
const requiredText = (value: unknown, key: string) => contract(text(field(value, key)), key);
export const optionalText = (value: unknown, key: string) => text(field(value, key)) || undefined;

function requiredNumber(value: unknown, key: string): number {
  const number = field(value, key);
  return contract(typeof number === 'number' && Number.isFinite(number) ? number : undefined, key);
}

function requiredList(value: unknown, key: string): readonly unknown[] {
  const list = field(value, key);
  return contract(Array.isArray(list) ? list as unknown[] : undefined, key);
}

function optionalList(value: unknown, key: string): readonly unknown[] {
  return (field(value, key) ?? null) === null ? [] : requiredList(value, key);
}

function parseResource(value: unknown): ResourceSync {
  return {
    resource: requiredText(value, 'resource'), status: requiredText(value, 'status'), lastSyncedAt: optionalText(value, 'last_synced_at') ?? null,
    reason: optionalText(value, 'reason'), detail: optionalText(value, 'detail'),
  };
}

function parseProvenance(value: unknown): Provenance {
  const provenance = contract(field(value, 'provenance'), 'provenance');
  const scope = field(provenance, 'scope');
  const complete = field(provenance, 'complete');
  if (field(provenance, 'source') !== 'local') throw new ContractError('provenance.source');
  if (!scope || typeof scope !== 'object') throw new ContractError('provenance.scope');
  const messages = (key: string) => optionalList(provenance, key).map(message => contract(text(message), key));
  return {
    scope: {
      profile: optionalText(scope, 'profile') ?? null, environment: optionalText(scope, 'environment') ?? null,
      account: optionalText(scope, 'acting_account') ?? null,
    },
    complete: contract(typeof complete === 'boolean' ? complete : undefined, 'provenance.complete'),
    incompleteReasons: messages('incomplete_reasons'),
    resources: requiredList(provenance, 'resources').map(parseResource),
    dependentErrors: optionalList(provenance, 'dependent_errors').map(parseResource),
    hiddenLegacyRecords: (field(provenance, 'hidden_legacy_records') ?? null) === null ? 0 : requiredNumber(provenance, 'hidden_legacy_records'),
    warnings: messages('warnings'),
  };
}

function parseBucket(value: unknown): Bucket {
  return {
    count: requiredNumber(value, 'payment_count'), total: requiredNumber(value, 'payment_total'),
    payments: requiredList(value, 'payments').map(payment => ({
      id: requiredText(payment, 'id'), type: requiredText(payment, 'type'), status: requiredText(payment, 'status'), amount: requiredNumber(payment, 'amount'),
    })),
  };
}

function parseFundingEvent(value: unknown): FundingEvent {
  return {
    ...parseBucket(value), id: requiredText(value, 'funding_event_id'), amount: requiredNumber(value, 'funding_amount'),
    status: optionalText(value, 'status'), direction: optionalText(value, 'direction'),
  };
}

export function parseReconciliation(output: unknown, { mode, fundingEventId }: Selection): Reconciliation {
  const provenance = parseProvenance(output);
  if (mode === 'outstanding') return { events: [], outstanding: parseBucket(output), provenance };
  if (mode === 'all') {
    return { events: requiredList(output, 'funding_events').map(parseFundingEvent), outstanding: parseBucket(field(output, 'outstanding')), provenance };
  }
  const event = parseFundingEvent(output);
  if (event.id !== fundingEventId) throw new ContractError('funding_event_id');
  return { events: [event], provenance };
}
