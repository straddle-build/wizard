import { readRepoFile, type StraddleNotification, type StraddleUsage } from './discovery.ts';
import { header } from './markdown.ts';
import { decisionKind, planChoice, readPlanDecisionLog, type DecisionKind, type PlanDecisionLog, type PlanDecisionRow } from './plan-decisions.ts';
import { INTEGRATION_PLAN, MIGRATION_PLAN } from './programs.ts';
import type { Choices, DeliverySource, Receipt } from './receipt.ts';

export const WEBHOOK_GUIDE = 'https://docs.straddle.com/webhooks/overview/101';

export type Delivery = Exclude<Choices['notificationPath'], 'not decided'>;

export type DeliveryConflict =
  | { kind: 'status-polling' }
  | { kind: 'differs'; existing: Delivery }
  | { kind: 'mixed'; existing: readonly Delivery[] }
  | { kind: 'plan'; plan: Delivery; planKind: DecisionKind; chosen: Delivery };

export type PersistedDeliverySource = 'developer' | 'default';

export interface DeliveryDecision {
  value: Delivery | null;
  source: DeliverySource;
  planKind?: DecisionKind;
  planOrigin?: 'integration-plan' | 'migration-plan';
  conflicts: readonly DeliveryConflict[];
  files: readonly string[];
}

export interface SavedDelivery {
  value: Delivery;
  source: DeliverySource;
}

export interface RepoDelivery {
  planLog: PlanDecisionLog;
  migrationPath: string | null;
  delivery: DeliveryDecision;
}
const DELIVERY_LABELS: Record<Delivery, string> = {
  'webhook endpoint': 'HTTP POST webhook endpoint',
  'FIFO endpoint': 'FIFO endpoint',
  'polling endpoint': 'Polling endpoint',
};

const NOTIFICATION_TO_DELIVERY: Partial<Record<StraddleNotification, Delivery>> = {
  webhook: 'webhook endpoint',
  fifo_endpoint: 'FIFO endpoint',
  polling_endpoint: 'polling endpoint',
};

export function deliveryLabel(value: Delivery): string {
  return DELIVERY_LABELS[value];
}

export function detectedDeliveries(usage: StraddleUsage | null | undefined): Delivery[] {
  if (!usage) return [];
  const found: Delivery[] = [];
  for (const notification of usage.notifications) {
    const mapped = NOTIFICATION_TO_DELIVERY[notification];
    if (mapped && !found.includes(mapped)) found.push(mapped);
  }
  return found;
}

export function savedDelivery(
  context: Pick<Receipt['context'], 'choices' | 'notificationSource'> | null | undefined,
): SavedDelivery | null {
  const raw = context?.choices?.notificationPath;
  if (!raw || raw === 'not decided') return null;
  const source = context?.notificationSource;
  if (!source) return { value: raw, source: 'developer' };
  if (source === 'default' && raw !== 'webhook endpoint') return { value: raw, source: 'developer' };
  return { value: raw, source };
}
export function persistDelivery(
  selected: SavedDelivery | null | undefined,
): { notificationPath: Delivery; notificationSource: PersistedDeliverySource } {
  if (selected?.source === 'developer') {
    return { notificationPath: selected.value, notificationSource: 'developer' };
  }
  return { notificationPath: 'webhook endpoint', notificationSource: 'default' };
}

export function migrationNotificationPath(text: string): string | null {
  return header(text, 'Notification path') ?? null;
}

interface PlanDelivery {
  value: Delivery;
  kind: DecisionKind;
  origin: 'integration-plan' | 'migration-plan';
}

function planDeliveryFromRow(row: PlanDecisionRow | null | undefined): PlanDelivery | null {
  if (!row || row.kind === 'open') return null;
  const parsed = planChoice('notificationPath', row.answer);
  if (!parsed || parsed === 'not decided') return null;
  return { value: parsed, kind: row.kind, origin: 'integration-plan' };
}

function planDeliveryFromMigration(raw: string | null | undefined): PlanDelivery | null {
  if (!raw) return null;
  const kind = decisionKind(raw, '');
  if (kind === 'open') return null;
  const parsed = planChoice('notificationPath', raw);
  if (!parsed || parsed === 'not decided') return null;
  return { value: parsed, kind, origin: 'migration-plan' };
}

export function resolveDelivery(opts: {
  planRow?: PlanDecisionRow | null;
  migrationPath?: string | null;
  saved?: SavedDelivery | null;
  usage?: StraddleUsage | null;
}): DeliveryDecision {
  const detected = detectedDeliveries(opts.usage);
  const files = opts.usage?.files ?? [];
  const conflicts: DeliveryConflict[] = [];
  if (opts.usage?.notifications.includes('status_polling')) {
    conflicts.push({ kind: 'status-polling' });
  }

  const developerChoice = opts.saved?.source === 'developer' ? opts.saved.value : null;

  const plan = planDeliveryFromRow(opts.planRow) ?? planDeliveryFromMigration(opts.migrationPath);
  const confirmedPlan = plan && (plan.kind === 'answer' || plan.kind === 'evidence') ? plan : null;
  const recommendedPlan = plan && plan.kind === 'recommendation' ? plan : null;

  if (confirmedPlan) {
    if (developerChoice && developerChoice !== confirmedPlan.value) {
      conflicts.push({ kind: 'plan', plan: confirmedPlan.value, planKind: confirmedPlan.kind, chosen: developerChoice });
    }
    return {
      value: confirmedPlan.value,
      source: 'plan',
      planKind: confirmedPlan.kind,
      planOrigin: confirmedPlan.origin,
      conflicts,
      files,
    };
  }

  if (developerChoice) {
    if (recommendedPlan && developerChoice !== recommendedPlan.value) {
      conflicts.push({ kind: 'plan', plan: recommendedPlan.value, planKind: 'recommendation', chosen: developerChoice });
    }
    if (detected.length === 1 && detected[0] !== developerChoice) {
      conflicts.push({ kind: 'differs', existing: detected[0]! });
    } else if (detected.length > 1 && !detected.includes(developerChoice)) {
      for (const existing of detected) {
        conflicts.push({ kind: 'differs', existing });
      }
    }
    return { value: developerChoice, source: 'developer', conflicts, files };
  }

  if (recommendedPlan) {
    if (detected.length > 1) {
      conflicts.push({ kind: 'mixed', existing: detected });
    } else if (detected.length === 1 && detected[0] !== recommendedPlan.value) {
      conflicts.push({ kind: 'differs', existing: detected[0]! });
    }
    return {
      value: recommendedPlan.value,
      source: 'plan',
      planKind: 'recommendation',
      planOrigin: recommendedPlan.origin,
      conflicts,
      files,
    };
  }

  if (detected.length > 1) {
    conflicts.push({ kind: 'mixed', existing: detected });
    return { value: null, source: 'detected', conflicts, files };
  }

  if (detected.length === 1) {
    return { value: detected[0]!, source: 'detected', conflicts, files };
  }
  const migrationOpen = opts.migrationPath ? decisionKind(opts.migrationPath, '') === 'open' : false;
  if (!plan && !developerChoice && migrationOpen && detected.length === 0) {
    return { value: null, source: 'plan', planKind: 'open', planOrigin: 'migration-plan', conflicts, files };
  }

  return { value: 'webhook endpoint', source: 'default', conflicts, files };
}

export function repoDelivery(
  repo: string,
  exclude: readonly string[],
  context: Pick<Receipt['context'], 'choices' | 'notificationSource' | 'straddleUsage'> | null | undefined,
  opts?: {
    fresh?: boolean;
    saved?: SavedDelivery | null;
    usage?: StraddleUsage | null;
    planLog?: PlanDecisionLog | null;
    migrationPath?: string | null;
  },
): RepoDelivery {
  const planLog: PlanDecisionLog = opts?.fresh
    ? { rows: [], settled: {}, byKey: {}, adoptionPending: [] }
    : (opts?.planLog ?? readPlanDecisionLog(repo, exclude));
  const migrationPath = opts?.fresh
    ? null
    : opts?.migrationPath !== undefined
      ? opts.migrationPath
      : (() => {
        const file = readRepoFile(repo, MIGRATION_PLAN, exclude);
        return file.kind === 'read' ? migrationNotificationPath(file.text) : null;
      })();
  const delivery = resolveDelivery({
    planRow: planLog.byKey.notificationPath,
    migrationPath,
    saved: opts?.saved !== undefined ? opts.saved : savedDelivery(context),
    usage: opts?.usage !== undefined ? opts.usage : context?.straddleUsage,
  });
  return { planLog, migrationPath, delivery };
}

function sourceNote(decision: DeliveryDecision): string {
  const fileNote = decision.files.length ? `: ${decision.files.slice(0, 3).join(', ')}` : '';
  switch (decision.source) {
    case 'default': return 'default';
    case 'developer': return decision.value === 'webhook endpoint' ? 'your choice' : 'Advanced, your choice';
    case 'detected': return `found in your code${fileNote}`;
    case 'plan':
      return decision.planKind === 'recommendation'
        ? (decision.value === 'webhook endpoint' ? 'recommended in plan' : 'Advanced, recommended in plan')
        : (decision.value === 'webhook endpoint' ? 'from saved plan' : 'Advanced, from saved plan');
  }
}

export function deliveryLines(decision: DeliveryDecision, surface: 'tui' | 'plain'): string[] {
  const lines: string[] = [];
  if (decision.value === 'webhook endpoint') {
    lines.push(
      `Payment updates: HTTP POST webhook endpoint (${sourceNote(decision)}). Straddle sends one signed HTTP POST per event to your public HTTPS endpoint.`,
      `Webhook guide: ${WEBHOOK_GUIDE}`,
    );
    if (decision.source === 'default') {
      lines.push(
        surface === 'tui'
          ? 'Open Payment updates (4 or g4) for Advanced: FIFO endpoint (ordered delivery) or Polling endpoint (outbound-only).'
          : 'Choose Advanced: payment updates for FIFO endpoint (ordered delivery) or Polling endpoint (outbound-only, no public URL).',
      );
    }
  } else if (decision.value === 'FIFO endpoint') {
    lines.push(
      `Payment updates: FIFO endpoint (${sourceNote(decision)}). Straddle sends ordered event batches to your public HTTPS endpoint; a rejected batch delays later updates.`,
    );
  } else if (decision.value === 'polling endpoint') {
    lines.push(
      `Payment updates: Polling endpoint (${sourceNote(decision)}). Your app pulls ordered event batches over outbound HTTPS with no public URL and commits its offset after storing each batch.`,
    );
  } else if (decision.source === 'plan' && decision.planOrigin === 'migration-plan') {
    lines.push(`Payment updates: unresolved in ${MIGRATION_PLAN}. Choose an endpoint under Advanced or resolve it in your agent before approving the migration plan.`);
  } else {
    lines.push('Payment updates: unresolved (multiple delivery endpoints found in your code).');
  }

  for (const conflict of decision.conflicts) {
    if (conflict.kind === 'status-polling') {
      lines.push('Warning: status polling detected in your code. Replace timed payment status fetches with event-driven payment updates instead of polling individual payments.');
    } else if (conflict.kind === 'mixed') {
      lines.push(`Conflict: multiple payment update endpoints found in your code (${conflict.existing.map(deliveryLabel).join(' and ')}). Choose which one to keep before continuing.`);
    } else if (conflict.kind === 'differs') {
      const target = decision.value ? deliveryLabel(decision.value) : 'your selection';
      lines.push(`Conflict: your code already uses ${deliveryLabel(conflict.existing)}, which differs from ${target}. Confirm whether to keep the existing endpoint or switch.`);
    } else if (conflict.kind === 'plan') {
      if (conflict.planKind === 'recommendation') {
        lines.push(`Conflict: the saved plan recommends ${deliveryLabel(conflict.plan)}, while you chose ${deliveryLabel(conflict.chosen)}. Your choice is kept; confirm and update the plan in your agent before approval.`);
      } else {
        lines.push(`Conflict: the saved plan records ${deliveryLabel(conflict.plan)}, while your draft chose ${deliveryLabel(conflict.chosen)}. The saved plan takes precedence; revise it in your agent if you want to switch.`);
      }
    }
  }

  return lines;
}

export function deliveryContext(decision: DeliveryDecision): string | null {
  const parts: string[] = [];
  if (decision.source === 'default' && decision.value) {
    parts.push(`Payment updates: ${decision.value}, the Wizard's default; the developer didn't choose it.`);
  } else if (decision.source === 'detected' && decision.value) {
    const fileNote = decision.files.length ? ` (${decision.files.slice(0, 3).join(', ')})` : '';
    parts.push(`Payment updates: ${decision.value}, found in the repo${fileNote}; the developer didn't choose it.`);
  } else if (decision.source === 'plan' && decision.value) {
    if (decision.planOrigin === 'migration-plan') {
      parts.push(
        decision.planKind === 'recommendation'
          ? `Payment updates: ${decision.value}, recommended in ${MIGRATION_PLAN}; confirm with the developer before approval.`
          : `Payment updates: ${decision.value}, recorded in ${MIGRATION_PLAN}.`,
      );
    } else if (decision.planKind === 'recommendation') {
      parts.push(`Payment updates: ${decision.value}, recommended in ${INTEGRATION_PLAN}; confirm with the developer before approval.`);
    }
  } else if (decision.source === 'plan' && !decision.value && decision.planOrigin === 'migration-plan') {
    parts.push(`Payment updates: unresolved in ${MIGRATION_PLAN}; confirm the endpoint with the developer before approving the migration plan.`);
  }
  for (const conflict of decision.conflicts) {
    if (conflict.kind === 'status-polling') {
      parts.push('Existing status polling loop detected in the repo; replace timed resource fetches with supported payment updates.');
    } else if (conflict.kind === 'mixed') {
      parts.push(`Multiple payment update endpoints were detected in the repo (${conflict.existing.join(', ')}); ask the developer which to keep before approval.`);
    } else if (conflict.kind === 'differs') {
      parts.push(`The selected ${decision.value ?? 'endpoint'} differs from the existing ${conflict.existing} detected in the repo; confirm before replacing it.`);
    } else if (conflict.kind === 'plan') {
      if (conflict.planKind === 'recommendation') {
        parts.push(`The saved plan records ${conflict.plan} as a recommendation, while the developer selected ${conflict.chosen}; confirm and update the plan before approval.`);
      } else {
        parts.push(`The saved plan records ${conflict.plan}, while the Wizard draft selected ${conflict.chosen}; confirm whether to keep the saved plan or revise it.`);
      }
    }
  }
  return parts.length ? parts.join(' ') : null;
}
