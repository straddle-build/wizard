import { parentPort, workerData } from 'node:worker_threads';
import { isOffline, loadCachedRelease, loadLocalBundle, type Bundle } from './bundle.ts';
import { inspectClient, type ClientName, type ClientState } from './clients.ts';
import { prepareBundle } from './journey.ts';
import type { SkillName } from './programs.ts';
import type { Choices, Mode } from './receipt.ts';
import {
  SEPARATE_APPROVALS_NOTE,
  runUpfrontSetupChecks,
  skillsDownloadTarget,
  upfrontSetupPlan,
  type EnvWriteDecision,
  type ReadinessSnapshot,
  type UpfrontSetupAction,
} from './readiness.ts';
import type { SandboxConflict, SandboxSession } from './sandbox.ts';
import { Prompter, type Option } from './ui.ts';

export type CheckMessage =
  | { kind: 'confirm'; title: string; lines: string[]; options: string[]; readonly completed?: readonly string[] }
  | { kind: 'checking'; title: string; readonly completed?: readonly string[] }
  | {
    kind: 'failed';
    reason: string;
    readonly conflict?: SandboxConflict;
    readonly readiness?: ReadinessSnapshot;
    readonly invalidateEnvWriteDecision?: boolean;
    readonly completed?: readonly string[];
  }
  | {
    kind: 'ready';
    bundle: Bundle;
    state?: ClientState;
    lines: string[];
    readonly completed?: readonly string[];
    readonly readiness?: ReadinessSnapshot;
    readonly invalidateEnvWriteDecision?: boolean;
    readonly mcpDetail?: string;
  };

class CheckPrompter extends Prompter {
  readonly lines: string[] = [];
  override say(line = '') { this.lines.push(line); }
  override async choose<T>(title: string, options: readonly Option<T>[]) {
    const answer = new Promise<number | null>((resolve) => parentPort!.once('message', resolve));
    parentPort!.postMessage({
      kind: 'confirm',
      lines: this.lines.splice(0),
      title,
      options: options.map((o) => o.label),
      completed: ['Local cache checked'],
    } satisfies CheckMessage);
    const index = await answer;
    return index === null ? null : options[index]?.value ?? null;
  }
}

interface WorkerInput {
  bundlePath?: string;
  resolvedBundle?: Bundle;
  client: ClientName | null;
  label: string;
  yes?: boolean;
  repo?: string;
  environment?: 'sandbox' | 'production';
  sandbox?: SandboxSession;
  skills?: readonly SkillName[];
  previousReadiness?: ReadinessSnapshot;
  expectedModel?: Choices['integrationType'];
  expectedAccountId?: string;
  envWriteDecision?: EnvWriteDecision;
  keyReplaced?: boolean;
  mode?: Mode | null;
  approvedActions?: readonly UpfrontSetupAction['id'][];
  approvedConfigMtime?: string | null;
  approvedAccountScope?: string;
  skipSandboxChecks?: boolean;
}

const data = workerData as WorkerInput;
const { bundlePath, client, label, yes } = data;
const io = new CheckPrompter(process.stdin, process.stderr);
const controller = new AbortController();
parentPort!.on('message', choice => {
  if (choice === null) controller.abort();
});
const { signal } = controller;

async function confirmBeforeNetwork(
  title: string,
  lines: string[],
  options: string[],
  completed: readonly string[],
): Promise<boolean> {
  const answer = new Promise<number | null>((resolve) => parentPort!.once('message', resolve));
  parentPort!.postMessage({ kind: 'confirm', title, lines, options, completed } satisfies CheckMessage);
  const index = await answer;
  return index === 0 && !signal.aborted;
}

async function runSimpleCheck(): Promise<void> {
  const offlineBundle = bundlePath ? loadLocalBundle(bundlePath) : loadCachedRelease(process.env);
  let bundle: Bundle | undefined;
  if (offlineBundle.ok) {
    bundle = offlineBundle.bundle;
  } else if (bundlePath) {
    parentPort!.postMessage({ kind: 'failed', reason: offlineBundle.reason } satisfies CheckMessage);
    return;
  } else if (isOffline(process.env)) {
    parentPort!.postMessage({
      kind: 'failed',
      reason: `Wizard is offline (STRADDLE_WIZARD_OFFLINE is set). ${offlineBundle.reason}`,
    } satisfies CheckMessage);
    return;
  } else {
    if (!yes) {
      const approved = await confirmBeforeNetwork(
        'Download the Straddle skills?',
        [
          'Will run:',
          `  • Download and verify the newest compatible Straddle skills release (SHA256SUMS) (${skillsDownloadTarget(process.env)})`,
          'Declining sends zero network requests and keeps your draft.',
          SEPARATE_APPROVALS_NOTE,
        ],
        ['Download', 'Cancel'],
        ['Local cache checked'],
      );
      if (!approved) return;
    }
    const downloaded = await prepareBundle(io, { env: process.env, override: bundlePath, signal }, true);
    if (!downloaded || signal.aborted) return;
    if (!downloaded.ok) {
      parentPort!.postMessage({ kind: 'failed', reason: downloaded.reason } satisfies CheckMessage);
      return;
    }
    bundle = downloaded.bundle;
  }
  const completed = ['Bundle verified'];
  if (client) parentPort!.postMessage({ kind: 'checking', title: `Checking ${label}…`, completed: [...completed] } satisfies CheckMessage);
  const state = client ? await inspectClient(client, process.env, bundle, process.platform, { signal }) : undefined;
  if (signal.aborted) return;
  if (client) completed.push(`${label} checked`);
  parentPort!.postMessage({ kind: 'ready', bundle, state, lines: io.lines, completed } satisfies CheckMessage);
}

async function runUnifiedSetupCheck(): Promise<void> {
  const plan = upfrontSetupPlan({
    repo: data.repo!,
    env: process.env,
    skills: data.skills ?? ['straddle-setup', 'straddle-plan'],
    environment: data.environment ?? 'sandbox',
    bundlePath,
    resolvedBundle: data.resolvedBundle,
    client,
    mode: data.mode ?? (client ? 'auto' : 'manual'),
    sandbox: data.sandbox,
    previousReadiness: data.previousReadiness,
    expectedModel: data.expectedModel,
    expectedAccountId: data.expectedAccountId,
    envWriteDecision: data.envWriteDecision,
    keyReplaced: data.keyReplaced,
  });

  if (data.approvedActions?.some(id => id !== 'download-skills')
    && (data.approvedConfigMtime !== plan.configMtime || data.approvedAccountScope !== plan.accountScope)) {
    const detail = 'The saved Sandbox login changed. Confirm the connection again.';
    parentPort!.postMessage({
      kind: 'failed', reason: detail, conflict: { kind: 'account-conflict', detail, retryable: true },
      readiness: plan.reconciled.snapshot, invalidateEnvWriteDecision: true,
    } satisfies CheckMessage);
    return;
  }
  if (plan.conflicts.length > 0) {
    parentPort!.postMessage({
      kind: 'failed',
      reason: plan.conflicts[0]!.detail,
      conflict: plan.conflicts[0],
      readiness: plan.reconciled.snapshot,
      invalidateEnvWriteDecision: true,
    } satisfies CheckMessage);
    return;
  }

  if (plan.bundleError && !plan.bundle) {
    parentPort!.postMessage({
      kind: 'failed',
      reason: plan.bundleError,
    } satisfies CheckMessage);
    return;
  }

  const allowedActions = data.approvedActions
    ? new Set(data.approvedActions)
    : data.skipSandboxChecks
      ? new Set<UpfrontSetupAction['id']>(['download-skills'])
      : null;

  const filteredActions = plan.actions.filter((action) => {
    if (data.skipSandboxChecks && action.id !== 'download-skills') return false;
    return allowedActions ? allowedActions.has(action.id) : true;
  });

  const effectivePlan = {
    ...plan,
    actions: filteredActions,
    needsConsent: filteredActions.length > 0,
  };

  if (effectivePlan.needsConsent && !data.approvedActions && !yes) {
    const onlyDownload = filteredActions.length === 1 && filteredActions[0]!.id === 'download-skills';
    const approved = await confirmBeforeNetwork(
      onlyDownload ? 'Download the Straddle skills?' : 'Run setup checks?',
      [
        ...plan.offlineSummary,
        'Will run:',
        ...filteredActions.map((a) => `  • ${a.summary} (${a.target})`),
        'Declining sends zero network requests and keeps your draft.',
        plan.separateApprovalsNote,
      ],
      [onlyDownload ? 'Download' : 'Run setup checks', 'Cancel'],
      ['Local cache checked'],
    );
    if (!approved) return;
  }

  const setupResult = await runUpfrontSetupChecks(effectivePlan, {
    repo: data.repo!,
    env: process.env,
    expectedModel: data.expectedModel,
    expectedAccountId: data.expectedAccountId,
    signal,
    onProgress: ({ title, completed }) => {
      parentPort!.postMessage({ kind: 'checking', title, completed } satisfies CheckMessage);
    },
    downloadSkills: () => prepareBundle(io, { env: process.env, override: bundlePath, signal }, true),
  });

  if (setupResult.cancelled || signal.aborted) return;
  if (!setupResult.ok || !setupResult.bundle) {
    parentPort!.postMessage({
      kind: 'failed',
      reason: setupResult.failureReason ?? 'Setup check failed.',
      conflict: setupResult.conflict,
      readiness: setupResult.bundle ? setupResult.snapshot : undefined,
      invalidateEnvWriteDecision: setupResult.invalidateEnvWriteDecision,
      completed: setupResult.completed,
    } satisfies CheckMessage);
    return;
  }

  const completed = [...setupResult.completed];
  if (client) parentPort!.postMessage({ kind: 'checking', title: `Checking ${label}…`, completed: [...completed] } satisfies CheckMessage);
  const state = client ? await inspectClient(client, process.env, setupResult.bundle, process.platform, { signal }) : undefined;
  if (signal.aborted) return;
  if (client) completed.push(`${label} checked`);
  parentPort!.postMessage({
    kind: 'ready',
    bundle: setupResult.bundle,
    state,
    lines: io.lines,
    completed,
    readiness: setupResult.snapshot,
    invalidateEnvWriteDecision: setupResult.invalidateEnvWriteDecision,
    ...(setupResult.mcpDetail ? { mcpDetail: setupResult.mcpDetail } : {}),
  } satisfies CheckMessage);
}

if (data.repo) await runUnifiedSetupCheck();
else await runSimpleCheck();
parentPort!.close();
