import { statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from './add.ts';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference, supportsTask,
  type AgentReadiness, type AgentResolution,
} from './agent-choice.ts';
import { askDocLinks, askHandoffLines, askPermissionNotice } from './ask.ts';
import { buildAgentContext, inspectAgentBundle } from './agent-context.ts';
import { ASK_NOTICE, stripAskPreamble, type inlineAnswer } from './choice-ask.ts';
import {
  CLIENT_LABEL, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS,
  clientSetupCatalog, type AskClientName, type ClientName, type McpClientName,
} from './clients.ts';
import { wizardCmd, wizardCommandTokens } from './command.ts';
import {
  DASHBOARD_API_KEYS_URL, DASHBOARD_PAYMENTS_URL, DASHBOARD_WEBHOOKS_URL,
  dashboardSelectionNote, dashboardWebhooksGuidance, isAllowedDashboardUrl, openDashboardUrl,
} from './dashboard.ts';
import { readObservedEvents } from './events.ts';
import { runInvestigation } from './investigate.ts';
import { reconcileResultLines, runReconcile } from './reconcile.ts';
import { savedStatus } from './journey.ts';
import { looksPrivate } from './log.ts';
import { readPlanDecisionLog, type PlanDecisionLog } from './plan-decisions.ts';
import { formatPlaybook, PLAYBOOKS } from './playbooks.ts';
import {
  ASK_SKILL, PRODUCTION_WARNING_COPY, isProductionAllowedProgram, isProductionAllowedSkill, isSkillId,
  programSkills, type WizardEnvironment,
} from './programs.ts';
import { nextStep, progress } from './progress.ts';
import { WIZARD_DIR, loadReceipt, type Receipt } from './receipt.ts';
import type { Option } from './ui.ts';
import { findActions, isWhichQuery } from './which.ts';
import type { ClientMcpMethod } from './workbench/types.ts';
import { clean, type Action, type PagePatch, type View } from './workspace-screen.ts';

type Show = (view: View) => Promise<Action>;
interface HomeOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  environment?: WizardEnvironment;
  show: Show;
  update?: (patch: PagePatch) => void;
  promptIfIdle?: (action: Action) => boolean;
  wait?: <T>(title: string, promise: Promise<T>) => Promise<T | null>;
  ask: (question: string, client: AskClientName, asked: string) => ReturnType<typeof inlineAnswer>;
  run: (args: string[], project?: string) => Promise<void>;
  bootstrapSkills?: (signal: AbortSignal) => Promise<void>;
  openUrl?: (url: string) => boolean | void;
  cli?: Parameters<typeof runInvestigation>[0]['cli'];
}

// Fetches the skills behind Home. Home works without them and the next run reports why they are missing, so a failure
// stays silent. A launch stops the fetch, so it never replaces the release under a session that just loaded it; Home
// starts an interrupted fetch again on return.
export function skillsBootstrap(bootstrap: HomeOptions['bootstrapSkills'], onSettled?: () => void) {
  let abort = new AbortController();
  let settled = !bootstrap;
  return {
    start() {
      if (settled) return;
      abort = new AbortController();
      const { signal } = abort;
      const settle = () => {
        if (settled || signal.aborted) return;
        settled = true;
        onSettled?.();
      };
      bootstrap!(signal).then(settle, settle);
    },
    stop: () => abort.abort(),
  };
}

export const PRODUCTION_HOME_IDS: ReadonlySet<string> = new Set([
  'investigate', 'investigate.live', 'reconcile', 'dashboard.webhooks', 'go-live', 'audit', 'audit.area', 'upgrade', 'upgrade.json',
  'review', 'doctor', 'status', 'ask', 'reference', 'log', 'summary', 'skill.list', 'environment', 'agent', 'project',
  'exit', 'find', 'agent-context', 'which', 'help', 'version',
]);

export function isProductionAllowedHomeId(id: string): boolean {
  if (PRODUCTION_HOME_IDS.has(id)) return true;
  if (id.startsWith('investigate.') || id.startsWith('playbook.')) return true;
  return id.startsWith('audit.') && id !== 'audit.fix';
}

export const ENV_EXCLUDED_HOME_IDS: ReadonlySet<string> = new Set([
  'agent-context', 'which', 'help', 'version', 'mcp.tutorial', 'companion',
]);

// Matches src/clients.ts:mcpAddPlan (CLI commands, JSON file edit, session-only, manual copy, or none).
export function mcpMethodForClient(id: McpClientName): ClientMcpMethod {
  if (id === 'claude' || id === 'codex' || id === 'antigravity') return 'CLI';
  if (id === 'opencode' || id === 'vscode' || id === 'copilot') return 'JSON';
  if (id === 'omp') return 'session';
  return id === 'cursor' ? 'manual' : 'none';
}

export const MIGRATE_FLOWS = [
  { id: 'migrate', label: 'Migrate from another provider' },
  { id: 'adopt', label: 'Adopt an existing Straddle integration' },
] as const;

export const AUDIT_FLOWS = [
  { id: 'audit', label: 'Audit an integration' },
  { id: 'review', label: 'Review payment changes' },
  { id: 'upgrade', label: 'Upgrade the Straddle SDK' },
  { id: 'go-live', label: 'Check production readiness' },
] as const;

function environmentItem(environment: WizardEnvironment) {
  return {
    label: 'Switch environment',
    value: 'environment',
    hint: environment === 'production'
      ? 'PRODUCTION · Live account, read-only · Switch to Sandbox'
      : 'SANDBOX · Test data · Switch to Production',
  };
}

export function resumeAllowedInProduction(project: string): boolean {
  const loaded = loadReceipt(project);
  if (loaded.kind !== 'found') return false;
  const { receipt } = loaded;
  if (isProductionAllowedProgram(receipt.program)) return true;
  const skills = programSkills(receipt.program, receipt.context.providers ?? []);
  const items = progress(
    project,
    receipt.exclude,
    skills.map(skill => ({ skill, total: 0 })),
    readObservedEvents(join(project, WIZARD_DIR, 'events.jsonl')).events,
    false,
    receipt.program,
    receipt.context.addCapability,
  );
  const next = nextStep(items);
  return next === null || isProductionAllowedSkill(next);
}

const groups = [
  { value: 'build', label: 'Build an integration', hint: 'Try an example, start from scratch or migrate' },
  { value: 'manage', label: 'Manage an integration', hint: 'Resume, add a feature, audit or upgrade' },
  { value: 'investigate', label: 'Investigate payments', hint: 'Find a playbook by the question it answers' },
  { value: 'tools', label: 'Developer tools', hint: 'Agents, skills, MCP, SDKs and diagnostics' },
];
const build = (prefix: string) => [
  {
    value: 'quickstart', label: 'Try a Quickstart example',
    hint: `${prefix} quickstart · Builds a small Sandbox app from your idea in a new folder or branch. Your project stays as it is.`,
  },
  { value: 'integration', label: 'Start a new integration', hint: `${prefix} integration · Adds Straddle to this project: plan, build, test and go-live` },
  { value: 'migrate', label: 'Migrate from another provider' },
  { value: 'adopt', label: 'Adopt an existing Straddle integration' },
  { value: 'setup', label: 'Check project setup' },
  { value: 'plan', label: 'Plan an integration' },
  { value: 'integrate', label: 'Implement an approved plan', hint: `${prefix} integrate · Implementation step only` },
  { value: 'test', label: 'Test in Sandbox', hint: `${prefix} test · Checks the approved plan through your running app, or tries an optional payment outcome` },
  { value: 'go-live', label: 'Check production readiness' },
];
const manage = [
  { value: 'resume', label: 'Resume saved work' },
  { value: 'test', label: 'Try payment outcomes in Sandbox', hint: 'Uses your approved plan; runs optional outcomes without changing required verification' },
  { value: 'capabilities', label: 'Add a capability' },
  { value: 'audit', label: 'Audit an integration' },
  { value: 'audit.area', label: 'Audit a specific area' },
  { value: 'upgrade', label: 'Upgrade the Straddle SDK' },
  { value: 'review', label: 'Review payment changes' },
  { value: 'summary', label: 'PR summary', hint: 'Write straddle-pr-summary.md' },
  { value: 'log', label: 'Session log', hint: 'Write and open a redacted HTML log' },
];
const tools = [
  { value: 'install', label: 'Install the Straddle plugin' },
  { value: 'update', label: 'Update the Straddle plugin' },
  { value: 'remove', label: 'Remove the Straddle plugin' },
  { value: 'mcp.add', label: 'Add MCP servers' },
  { value: 'mcp.remove', label: 'Remove MCP servers' },
  { value: 'mcp.tutorial', label: 'MCP tutorial' },
  { value: 'skill.list', label: 'List skills', hint: 'Check plugin releases and download any update' },
  { value: 'skill.run', label: 'Run a skill' },
  { value: 'doctor', label: 'Diagnostics' },
  { value: 'status', label: 'Project status' },
  { value: 'reference', label: 'Docs, CLI and SDK reference' },
];
export const clientsByAction: Partial<Record<string, readonly McpClientName[]>> = {
  install: PLUGIN_INSTALL_CLIENTS,
  remove: PLUGIN_INSTALL_CLIENTS,
  'mcp.add': MCP_CLIENT_NAMES,
  'mcp.remove': MCP_CLIENT_NAMES,
};
type Catalog = ReturnType<typeof buildAgentContext>;

export function resolveDirectoryPath(cwd: string, target: string): string {
  if (!target || target === cwd) return resolve(cwd);
  const trimmed = target.trim();
  return trimmed ? resolve(cwd, trimmed) : resolve(cwd);
}

export interface BuildHomeCommandArgsParams {
  readonly id: string; readonly catalog: Catalog; readonly tokens: readonly string[];
  readonly environment: WizardEnvironment; readonly env: NodeJS.ProcessEnv;
  readonly saved?: ClientName | null; readonly sessionOnly?: boolean; readonly launcherChanged?: boolean;
  readonly baseRef?: string; readonly clientOverride?: McpClientName | null;
  readonly modeOverride?: 'auto' | 'manual' | null; readonly customArgs?: readonly string[];
}

export type BuildHomeCommandArgsResult =
  | { readonly ok: true; readonly args: string[]; readonly scoped: boolean }
  | { readonly ok: false; readonly reason: 'unknown-action' | 'needs-review-client'; readonly scoped: boolean };

export function buildHomeCommandArgs(params: BuildHomeCommandArgsParams): BuildHomeCommandArgsResult {
  const { id, catalog, tokens, environment, env, saved = null, sessionOnly = false, launcherChanged = false, baseRef, clientOverride, modeOverride, customArgs } = params;
  const command = catalog.actions.find(action => action.id === id);
  if (!command && !customArgs) return { ok: false, reason: 'unknown-action', scoped: false };
  const scoped = command ? command.flags.includes('--dir') : false;
  const args = customArgs ? [...customArgs]
    : id === 'review' ? ['review', '--base', baseRef?.trim() || 'HEAD^'] : command!.argv.slice(tokens.length);
  const hasClientFlag = Boolean(command?.flags.includes('--client'));
  if (clientsByAction[id]) {
    if (clientOverride && !args.includes('--client')) args.push('--client', clientOverride);
  } else if (clientOverride && hasClientFlag && !args.includes('--client')) {
    args.push('--client', clientOverride);
  } else if (clientOverride === undefined && (sessionOnly || launcherChanged) && saved && (scoped || id === 'quickstart') && hasClientFlag && !args.includes('--client')) {
    if (id === 'review' && !supportsTask(saved, 'review')) return { ok: false, reason: 'needs-review-client', scoped };
    args.push('--client', saved);
  }
  if (modeOverride && command?.flags.includes('--mode') && !args.includes('--mode')) args.push('--mode', modeOverride);
  if (!ENV_EXCLUDED_HOME_IDS.has(id) && !id.startsWith('playbook.')) {
    if (environment === 'production') args.push('--env', 'production');
    else if (env.STRADDLE_ENVIRONMENT && env.STRADDLE_ENVIRONMENT !== 'sandbox') args.push('--env', 'sandbox');
  }
  return { ok: true, args, scoped };
}
const warning = 'Remove the credential or payment ID before asking.';
const matches = (catalog: Catalog, query: string) => isWhichQuery(query) ? findActions(query, catalog).matches : [];

function suggest(catalog: Catalog, draft: string) {
  if (looksPrivate(draft)) return { warning };
  const shortcuts = matches(catalog, draft).slice(0, 2).map(match => match.title).join(' · ');
  return { shortcuts };
}

async function choose<T>(show: Show, title: string, items: Option<T>[], lines: string[] = []) {
  const action = await show({ kind: 'menu', title, items, lines });
  return action.kind === 'choose' ? items[action.index]!.value : undefined;
}

async function input(show: Show, title: string, lines: string[] = []) {
  const action = await show({ kind: 'input', title, lines });
  return action.kind === 'input' ? clean(action.value).trim() : undefined;
}

async function selectProject(show: Show, cwd: string, selected?: string) {
  let path = selected ?? cwd;
  for (; ;) {
    const pick = await choose(show, 'Inspect this project?', [
      { value: 'inspect', label: 'Inspect this directory', hint: `${clean(path)}\nWizard will look for your Straddle integration. You'll review the plan before any code changes.` },
      { value: 'change', label: 'Choose another directory' },
      ...(selected ? [{ value: 'clear', label: 'Clear selected project' }] : []),
    ]);
    if (pick === 'clear') return undefined;
    if (!pick) return selected;
    if (pick === 'change') {
      const next = await input(show, 'Project directory', [`Current directory: ${clean(cwd)}`]);
      if (next) path = resolveDirectoryPath(cwd, next);
      continue;
    }
    try {
      if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) return path;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
    }
    await show({ kind: 'info', title: 'Choose a directory', lines: [`${clean(path)} is not an accessible directory.`] });
  }
}

export type SavedWorkSummary =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly label: string; readonly detail: string }
  | { readonly kind: 'receipt'; readonly label: string; readonly progress: string; readonly state: Receipt['state']; readonly productionAllowed: boolean }
  | { readonly kind: 'open-plan'; readonly label: string; readonly openCount: number; readonly detail: string };

export function savedWorkSummary(project: string, env: NodeJS.ProcessEnv, planLog?: PlanDecisionLog): SavedWorkSummary {
  const saved = loadReceipt(project);
  if (saved.kind === 'invalid') return { kind: 'invalid', label: 'Saved receipt is unreadable', detail: 'Wizard left the file unchanged.' };
  if (saved.kind === 'found') {
    const { progress } = savedStatus(saved.receipt, env);
    const verb = saved.receipt.state === 'completed' ? 'Finished' : 'Continue';
    return { kind: 'receipt', label: `${verb} ${clean(basename(project))} · ${clean(progress)}`, progress: clean(progress), state: saved.receipt.state, productionAllowed: resumeAllowedInProduction(project) };
  }
  const openCount = (planLog ?? readPlanDecisionLog(project, [])).rows.filter(row => row.kind === 'open').length;
  if (openCount > 0) return { kind: 'open-plan', label: `Open plan decisions (${openCount})`, openCount, detail: 'Open Workspace -> Draft to review open decisions' };
  return { kind: 'none' };
}

function savedWork(project: string, prefix: string, env: NodeJS.ProcessEnv) {
  const summary = savedWorkSummary(project, env);
  if (summary.kind === 'none') return [];
  if (summary.kind === 'open-plan') return [{ value: 'open-plan', label: summary.label, hint: 'Review unresolved questions without changing the plan' }];
  if (summary.kind === 'invalid') return [{ value: 'invalid', label: summary.label, hint: summary.detail }];
  return [{ value: 'resume', label: summary.label, hint: `Check current files with ${prefix} resume` }];
}

function agentCapabilitiesHint(name: ClientName): string {
  const tasks: string[] = [];
  if (supportsTask(name, 'ask')) tasks.push('Ask');
  tasks.push('Plan', 'Integrate', 'Test');
  if (supportsTask(name, 'review')) tasks.push('Review');
  const summary = tasks.join(', ');
  return supportsTask(name, 'ask')
    ? `${summary} · Signed in`
    : `${summary} · Signed in (Ask uses a handoff message)`;
}

function agentDisplay(resolution: AgentResolution, saved: ClientName | null) {
  switch (resolution.kind) {
    case 'pending':
      return {
        badge: saved ? `Agent: ${CLIENT_LABEL[saved]} (checking…)` : 'Checking agents…',
        item: {
          label: 'Change agent', value: 'agent',
          hint: saved ? `Checking ${CLIENT_LABEL[saved]}…` : 'Checking installed coding agents…',
        },
      };
    case 'active':
      return {
        badge: `Agent: ${CLIENT_LABEL[resolution.name]}`,
        item: { label: 'Change agent', value: 'agent', hint: `Using ${CLIENT_LABEL[resolution.name]} · Switch coding agent` },
      };
    case 'choose':
      if (resolution.blocked) {
        return {
          badge: `Agent: ${CLIENT_LABEL[resolution.blocked.name]} (not ready)`,
          item: { label: 'Change agent', value: 'agent', hint: `${CLIENT_LABEL[resolution.blocked.name]}: ${resolution.blocked.reason}` },
        };
      }
      return {
        badge: 'Choose an agent',
        item: { label: 'Choose an agent', value: 'agent', hint: `${resolution.options.map(name => CLIENT_LABEL[name]).join(', ')} ready` },
      };
    case 'none':
      if (resolution.blocked) {
        return {
          badge: `Agent: ${CLIENT_LABEL[resolution.blocked.name]} (not ready)`,
          item: { label: 'Change agent', value: 'agent', hint: `${CLIENT_LABEL[resolution.blocked.name]}: ${resolution.blocked.reason}` },
        };
      }
      return {
        badge: 'No agent ready',
        item: { label: 'Change agent', value: 'agent', hint: 'No coding agent signed in · View setup instructions' },
      };
  }
}

async function browseAgentSetup(show: Show, env: NodeJS.ProcessEnv, readiness: readonly AgentReadiness[] | null) {
  const byName = new Map(readiness?.map(entry => [entry.name, entry]));
  const notice = 'Read only. Nothing will be installed or changed.';
  const items = clientSetupCatalog(env).map(entry => {
    const state = entry.kind === 'cli' ? byName.get(entry.id as ClientName) : undefined;
    const tag = entry.kind === 'portable' ? 'Handoff' : state ? (state.ready ? 'Ready' : 'Needs setup') : undefined;
    const header = [tag, state?.reason].filter(Boolean).join(' · ');
    const lines = [
      ...(header ? [header] : []),
      entry.summary, entry.supportedActions, '', ...entry.installSteps, ...entry.notes,
    ];
    return { label: entry.label, tag, hint: entry.summary, lines };
  });
  for (; ;) {
    const action = await show({ kind: 'menu', title: 'Install or configure an agent', items, notice });
    if (action.kind !== 'choose') return;
    const item = items[action.index]!;
    await show({ kind: 'info', title: item.label, lines: item.lines, notice });
  }
}

interface HomeAskContext {
  resolveAsk: () => AgentResolution;
  waitForReady: () => Promise<boolean>;
  remember: (name: ClientName) => Promise<void>;
  browseSetup: (show: Show) => Promise<void>;
}

async function conversation(opts: HomeOptions, question: string, askCtx: HomeAskContext) {
  const show: Show = view => opts.show({ ...view, detour: true });
  if (!question) question = await input(show, 'Ask about public docs') ?? '';
  let client: AskClientName | undefined;
  let history = '';
  while (question) {
    if (looksPrivate(question)) {
      question = await input(show, warning, ['Nothing was sent. Enter a new question without private details.']) ?? '';
      continue;
    }
    if (!client) {
      let resolved = askCtx.resolveAsk();
      if (resolved.kind === 'pending') {
        if (!await askCtx.waitForReady()) return question;
        resolved = askCtx.resolveAsk();
      }
      if (resolved.kind === 'pending') return question;
      if (resolved.kind === 'active') {
        client = resolved.name as AskClientName;
      } else if (resolved.kind === 'choose') {
        const lines = resolved.blocked
          ? [`${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`, 'Your question was not sent to another agent.', ASK_NOTICE, question]
          : ['Wizard will remember your choice for future launches.', ASK_NOTICE, question];
        const pick = await choose<AskClientName | 'handoff'>(
          show,
          resolved.blocked ? 'Choose an agent for Ask' : 'Choose your coding agent',
          [
            ...resolved.options.map(value => ({
              value: value as AskClientName,
              label: CLIENT_LABEL[value],
              hint: askPermissionNotice(value as AskClientName),
            })),
            {
              value: 'handoff',
              label: 'Open in your agent',
              hint: 'Copy the straddle-ask message with no automatic send',
            },
          ],
          lines,
        );
        if (!pick) return question;
        if (pick === 'handoff') {
          await show({ kind: 'info', title: 'Open in your agent', lines: askHandoffLines(question, opts.env.STRADDLE_API_KEY, resolved.blocked?.name) });
          return question;
        }
        if (!resolved.blocked) await askCtx.remember(pick);
        client = pick;
      } else {
        const docs = askDocLinks(question, opts.env.STRADDLE_API_KEY);
        const lines = resolved.blocked
          ? [`${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`, 'Your question was not sent to another agent.', question, 'Relevant documentation:', ...docs]
          : ['No coding agent is signed in to answer in Wizard.', question, 'Relevant documentation:', ...docs];
        const next = await choose<'back' | 'handoff' | 'setup'>(
          show,
          resolved.blocked ? `${CLIENT_LABEL[resolved.blocked.name]} isn’t ready for Ask` : 'No agent ready for Ask',
          [
            { value: 'back', label: 'Return to Home', hint: 'Keep your question and continue browsing' },
            { value: 'handoff', label: 'Open in your agent', hint: 'Copy the straddle-ask message with no automatic send' },
            { value: 'setup', label: 'Install or configure an agent', hint: 'Read-only setup instructions. Nothing will be installed or changed.' },
          ],
          lines,
        );
        if (next === 'handoff') {
          await show({ kind: 'info', title: 'Open in your agent', lines: askHandoffLines(question, opts.env.STRADDLE_API_KEY, resolved.blocked?.name) });
        } else if (next === 'setup') {
          await askCtx.browseSetup(show);
        }
        return question;
      }
    }
    const answer = await opts.ask(history ? `${history}\nFollow-up: ${question}` : question, client, question);
    if (!answer) return question;
    if (!answer.answered) {
      await show({ kind: 'info', title: 'Ask about public docs', lines: answer.text.split('\n') });
      return question;
    }
    client = answer.switchedTo ?? client;
    history = `${history}\nQuestion: ${question}\nAnswer: ${stripAskPreamble(answer.text)}`.slice(-8192);
    question = await input(show, 'Ask a follow-up or press Enter to return', answer.text.split('\n')) ?? '';
  }
  return '';
}

export function launchDashboardUrl(opts: Pick<HomeOptions, 'env' | 'openUrl'>, url: string): boolean {
  if (!isAllowedDashboardUrl(url)) return false;
  const launched = opts.openUrl ? opts.openUrl(url) : openDashboardUrl(url, opts.env);
  return launched !== false;
}

async function showDashboardLinkMenu(
  opts: Pick<HomeOptions, 'show' | 'env' | 'openUrl'>,
  title: string,
  lines: string[],
  url: string,
  openLabel: string,
) {
  let notice: string | undefined;
  for (; ;) {
    const pick = await opts.show({
      kind: 'menu',
      title,
      lines,
      index: 0,
      detour: true,
      notice,
      items: [
        { label: 'Back' },
        { label: openLabel, hint: url },
      ],
    });
    if (pick.kind !== 'choose' || pick.index !== 1) return;
    notice = launchDashboardUrl(opts, url)
      ? `Opened ${url} in your browser.`
      : `Could not open a browser automatically. Open ${url} manually.`;
  }
}

async function reconcile(opts: HomeOptions, environment: WizardEnvironment) {
  const { show, env, cli } = opts;
  await runReconcile({
    env, cli, show, values: { env: environment },
    async say(title, result) {
      const lines = reconcileResultLines(result);
      const url = 'dashboardUrl' in result ? result.dashboardUrl : undefined;
      if (url && isAllowedDashboardUrl(url)) await showDashboardLinkMenu(opts, title, lines, url, 'Open in Dashboard');
      else await show({ kind: 'info', title, lines, detour: true });
    },
  });
}

async function showPlaybook(opts: HomeOptions, environment: WizardEnvironment, guide: (typeof PLAYBOOKS)[number]) {
  const page = { title: guide.title, lines: formatPlaybook(guide, false).split('\n') };
  if (guide.id !== 'playbook.reconcile-payments') {
    await opts.show({ kind: 'info', ...page });
    return;
  }
  const pick = await opts.show({
    kind: 'menu', ...page, index: 0,
    items: [{ label: 'Back' }, { label: 'Reconcile', hint: 'Preview a read of your synced local records' }],
  });
  if (pick.kind === 'choose' && pick.index === 1) await reconcile(opts, environment);
}

async function checkPayment(opts: HomeOptions, environment: WizardEnvironment) {
  const { show, env, cli } = opts;
  const result = await runInvestigation({ show, env, cli, values: { env: environment } });
  if (!result.lines.length) return;
  if (!result.code && result.dashboardUrl && isAllowedDashboardUrl(result.dashboardUrl)) {
    await showDashboardLinkMenu(opts, 'Payment results', result.lines, result.dashboardUrl, 'Open in Dashboard');
  } else {
    await show({ kind: 'info', title: result.code ? 'Check the payment lookup' : 'Payment results', lines: result.lines, detour: true });
  }
}

async function investigate(opts: HomeOptions, environment: WizardEnvironment, id?: string) {
  const { show } = opts;
  const items = [
    ...PLAYBOOKS.map(guide => ({ value: guide.id, label: guide.answers, hint: guide.title })),
    { value: 'investigate.live', label: 'Check a payment (live read)', hint: 'Preview environment (Sandbox or Production), scope, and target before one masked CLI read' },
  ];
  for (; ;) {
    const selected = id ?? await choose(show, 'Investigate payments', items, ['The seven guides are offline. Reading your account or local records always asks first.']);
    if (selected === 'investigate.live') {
      await checkPayment(opts, environment);
    } else if (selected === 'reconcile') {
      await reconcile(opts, environment);
    } else {
      const guide = PLAYBOOKS.find(g => g.id === selected);
      if (!guide) return;
      await showPlaybook(opts, environment, guide);
    }
    if (id) return;
  }
}

async function find(show: Show, draft: string, catalog: Catalog, environment: WizardEnvironment) {
  const ask = catalog.actions.find(action => action.id === 'ask')!.argv.join(' ');
  let query = draft.trim();
  for (; ;) {
    if (!query) query = await input(show, 'Find an action', ['Describe a task, for example, add webhooks.']) ?? '';
    if (!query) return { draft };
    if (looksPrivate(query)) return { draft: query, id: 'ask' };
    const webhook = /\bwebhooks?\b/i.test(query);
    const envQuery = /\b(env(ironment)?|production|prod|sandbox|live)\b/i.test(query);
    const results = matches(catalog, query);
    const items = results.filter(m => m.id !== 'ask').map(m => ({
      value: m.id, label: m.id === 'add.webhooks' ? 'Add webhooks to this project' : m.title,
      hint: [m.argv.join(' '), m.summary, `Requires: ${m.prerequisites.join('; ') || 'none'}`,
      `Effects: ${m.effects.join(', ').replaceAll('_', ' ') || 'none'}`, `Approval: ${m.approval}`].join('\n'),
    }));
    const id = await choose(show, 'Find an action', [
      ...(envQuery ? [{
        value: 'environment',
        label: 'Switch environment',
        hint: environment === 'production'
          ? 'Currently PRODUCTION (live account, read-only). Switch to Sandbox for this session.'
          : 'Currently SANDBOX. Switch to Production (live account, read-only) for this session.',
      }] : []),
      ...items,
      {
        value: 'ask', label: webhook ? 'Understand webhook events · Ask' : 'Ask about public docs',
        hint: `${ask}\nRequires: Claude Code or Codex for an answer in Wizard, or another agent for a handoff.\nEffects: Search public docs or show a message to copy.\nApproval: Uses your selected agent and asks before any download.`
      },
      ...(webhook ? [{
        value: 'dashboard.webhooks',
        label: 'Open Dashboard webhooks',
        hint: `${DASHBOARD_WEBHOOKS_URL} · Dashboard-only: create or manage endpoints, copy whsec_ signing secrets or polling tokens, or replay deliveries.`,
      }, { value: 'reference', label: 'Webhook docs', hint: 'https://docs.straddle.com/webhooks/overview/101' }] : []),
      { value: 'home', label: 'Browse tasks' },
      { value: 'edit', label: 'Edit search' },
    ], [query, ...(results.length || envQuery ? [] : ['No matching tasks. Ask about public docs or browse tasks.'])]);
    if (id !== 'edit' && id !== 'which') return { draft: query, id };
    query = await input(show, 'Find an action', [query]) ?? '';
    if (!query) return { draft };
  }
}

async function pluginTarget({ show, env }: HomeOptions, skill: boolean) {
  const bundle = inspectAgentBundle(env);
  const items = skill ? Object.keys(bundle?.skills ?? {}) : [...bundle?.auditAreas.keys() ?? []];
  const label = skill ? 'skill name' : 'audit area';
  const name = await choose(show, skill ? 'Run a skill' : 'Audit an area', [
    ...items.map(value => ({ label: value, value })), { label: `Enter ${skill ? 'a' : 'an'} ${label}`, value: '' },
  ]);
  if (name !== '') return name;
  const value = await input(show, `Enter ${label}`);
  if (!value) return;
  if (skill ? isSkillId(value) : /^[a-z0-9][a-z0-9-]*$/.test(value)) return value;
  await show({ kind: 'info', title: `Invalid ${label}`, lines: [`Check the available names with ${wizardCmd('skill list', { env })}.`] });
}

export async function runHome(opts: HomeOptions) {
  const abort = { current: new AbortController() };
  const skills = skillsBootstrap(opts.bootstrapSkills);
  skills.start();
  try {
    return await homeLoop(opts, abort, skills);
  } finally {
    abort.current.abort();
    skills.stop();
  }
}

async function homeLoop(opts: HomeOptions, abort: { current: AbortController }, skills: ReturnType<typeof skillsBootstrap>) {
  const { show, cwd, run } = opts;
  const tokens = wizardCommandTokens({ env: opts.env });
  const prefix = tokens.join(' ');
  const catalog = buildAgentContext(undefined, tokens);
  let project: string | undefined;
  let environment: WizardEnvironment = opts.environment ?? 'sandbox';
  const inheritedLauncher = launchingAgent(opts.env);
  let launcher = inheritedLauncher;
  let saved: ClientName | null = loadAgentPreference(opts.env);
  let readiness: readonly AgentReadiness[] | null = null;
  let detection: Promise<readonly AgentReadiness[]> = Promise.resolve([]);
  let refreshAgent: (() => void) | undefined;
  let sessionOnly = false;
  let interacted = false;
  let pickerDismissed = false;
  const home = {
    draft: '',
    placeholder: 'Try "How do payment holds work?"',
    agent: '',
    environment,
    suggest: (draft: string) => suggest(catalog, draft),
  };
  const resolveHome = () => resolveAgent({ task: 'handoff', launcher, saved, readiness });
  const buildItems = () => {
    const display = agentDisplay(resolveHome(), saved);
    home.agent = display.badge;
    home.environment = environment;
    const select = { label: project ? 'Switch or clear project' : 'Select project', value: 'project' };
    return [
      { label: 'Ask about public docs', value: 'ask' }, ...groups,
      ...(project ? savedWork(project, prefix, opts.env) : []),
      { label: 'Find an action', value: 'find' },
      select,
      display.item,
      environmentItem(environment),
      { label: 'Exit', value: 'exit' },
    ];
  };
  const switchEnvironment = async () => {
    const options: (Option<WizardEnvironment> & { tag?: string })[] = [
      {
        value: 'sandbox',
        label: 'Sandbox',
        tag: environment === 'sandbox' ? 'Active' : undefined,
        hint: 'Test data · Full build, integrate, test, and inspection flows',
      },
      {
        value: 'production',
        label: 'Production',
        tag: environment === 'production' ? 'Active' : undefined,
        hint: 'Live account, read-only · Inspection, audit, review, go-live, upgrade, and ask only',
      },
    ];
    const action = await show({
      kind: 'menu',
      title: 'Switch environment (this session only)',
      lines: [
        environment === 'production'
          ? PRODUCTION_WARNING_COPY
          : 'Environment applies to this session only. Every fresh launch starts in Sandbox.',
        'Production mode allows read-only checks and blocks build or write flows.',
      ],
      items: options,
      index: environment === 'production' ? 1 : 0,
    });
    if (action.kind !== 'choose') return;
    environment = options[action.index]!.value;
    home.environment = environment;
  };
  const offerSandboxSwitch = async (taskLabel: string): Promise<boolean> => {
    const switched = await choose(
      show,
      `${taskLabel} is only available in Sandbox`,
      [
        { label: 'Switch to Sandbox and continue', value: true, hint: 'Switch this session to Sandbox and run this task' },
        { label: 'Cancel', value: false, hint: 'Stay in Production and return to Home' },
      ],
      [PRODUCTION_WARNING_COPY, 'Build, setup, plan, integrate, test, migrate, adopt, add capability, and MCP write tasks require Sandbox.'],
    );
    if (!switched) return false;
    environment = 'sandbox';
    home.environment = 'sandbox';
    return true;
  };
  const startDetection = () => {
    abort.current.abort();
    abort.current = new AbortController();
    readiness = null;
    const current = abort.current;
    detection = detectAgentReadiness(opts.env, current.signal)
      .catch(() => [] as AgentReadiness[])
      .then(result => {
        if (current.signal.aborted) return result;
        readiness = result;
        if (refreshAgent) {
          refreshAgent();
          const resolved = resolveHome();
          if (!interacted && !pickerDismissed && resolved.kind === 'choose' && !resolved.blocked) {
            opts.promptIfIdle?.({ kind: 'agent' });
          }
        }
        return result;
      });
  };
  const remember = async (name: ClientName) => {
    launcher = null;
    saved = name;
    pickerDismissed = true;
    try {
      saveAgentPreference(opts.env, name);
      sessionOnly = false;
    } catch (error) {
      sessionOnly = true;
      await show({ kind: 'info', title: 'Agent selected for this session', lines: [error instanceof Error ? error.message : String(error)] });
    }
  };
  const pickHomeAgent = async (trigger: 'auto' | 'manual') => {
    if (trigger === 'manual' && readiness === null) {
      const result = opts.wait ? await opts.wait('Checking coding agents…', detection) : await detection;
      if (!result) return;
    }
    const resolved = resolveHome();
    if (trigger === 'auto') {
      if (resolved.kind !== 'choose' || resolved.blocked) return;
      const picked = await choose<ClientName>(
        show,
        'Choose your coding agent',
        resolved.options.map(value => ({ value, label: CLIENT_LABEL[value], hint: agentCapabilitiesHint(value) })),
        ['Wizard will use this agent for Ask, Plan, Integrate, Test, and Review where supported.', 'You can change it anytime from Home.'],
      );
      if (picked) await remember(picked);
      else pickerDismissed = true;
      return;
    }
    const readyEntries = (readiness ?? []).filter(entry => entry.ready);
    const active = resolved.kind === 'active' ? resolved.name : undefined;
    const blocked = resolved.kind === 'choose' || resolved.kind === 'none' ? resolved.blocked : null;
    const lines = blocked
      ? [`${CLIENT_LABEL[blocked.name]}: ${blocked.reason}`, 'Choose a ready agent or view setup instructions.']
      : readyEntries.length
        ? ['Wizard will remember your choice for Ask, Plan, Integrate, Test, and Review where supported.']
        : ['No coding agent is signed in yet. You can keep browsing Home or view setup instructions below.'];
    const options: (Option<ClientName | 'setup'> & { tag?: string })[] = [
      ...readyEntries.map(entry => ({
        value: entry.name as ClientName | 'setup',
        label: entry.label,
        tag: entry.name === active ? 'Active' : 'Ready',
        hint: agentCapabilitiesHint(entry.name),
      })),
      {
        value: 'setup',
        label: 'Install or configure an agent',
        hint: 'Read-only setup instructions. Nothing will be installed or changed.',
      },
    ];
    const index = Math.max(0, options.findIndex(option => option.value === active));
    const action = await show({ kind: 'menu', title: 'Choose your coding agent', lines, items: options, index });
    if (action.kind !== 'choose') return;
    const picked = options[action.index]!.value;
    if (picked === 'setup') {
      await browseAgentSetup(show, opts.env, readiness);
      startDetection();
    } else {
      await remember(picked);
    }
  };
  startDetection();
  for (; ;) {
    const select = { label: project ? 'Switch or clear project' : 'Select project', value: 'project' };
    const items = buildItems();
    refreshAgent = () => {
      // Only the agent row changes. Keep task numbers stable even if a receipt appears.
      const display = agentDisplay(resolveHome(), saved);
      if (display.badge === home.agent) return;
      home.agent = display.badge;
      items[items.findIndex(item => item.value === 'agent')] = display.item;
      opts.update?.({ items });
    };
    const action = await show({
      kind: 'home', title: 'Straddle Wizard', home, items, environment,
      project: project ? clean(basename(project) || project) : 'No project selected',
      lines: environment === 'production' ? [PRODUCTION_WARNING_COPY, home.placeholder] : [home.placeholder],
    });
    refreshAgent = undefined;
    if (action.kind === 'agent') {
      await pickHomeAgent('auto');
      continue;
    }
    interacted = true;
    if (action.kind === 'input') home.draft = clean(action.value).trim();
    let id = action.kind === 'choose' ? items[action.index]!.value : action.kind === 'input' ? 'ask' : action.kind;
    if (id === 'back' || id === 'exit') return 0;
    if (id === 'agent') {
      await pickHomeAgent('manual');
      continue;
    }
    if (id === 'find') {
      const found = await find(show, home.draft, catalog, environment);
      if (found.id !== 'environment') home.draft = found.draft;
      if (!found.id || found.id === 'home') continue;
      id = found.id;
    }
    if (id === 'environment') {
      await switchEnvironment();
      continue;
    }
    if (id === 'build' || id === 'manage' || id === 'tools') {
      const choices = id === 'build' ? build(prefix) : id === 'manage' ? [...manage, select] : tools;
      const picked = await choose(show, groups.find(g => g.value === id)!.label, choices);
      if (!picked) continue;
      id = picked;
    }
    if (id === 'project') {
      project = await selectProject(show, cwd, project);
      continue;
    }
    if (id === 'open-plan' && project) {
      const open = readPlanDecisionLog(project, []).rows.filter(row => row.kind === 'open');
      await show({
        kind: 'info', title: 'Open plan decisions',
        lines: open.length ? open.map(row => clean(row.topic)) : ['No open decisions remain.'],
      });
      continue;
    }
    if (id === 'invalid') {
      await show({ kind: 'info', title: 'Saved receipt is unreadable', lines: ['Back up the project and .straddle-wizard together. Check receipt.json with the Wizard version that saved it.'] });
      continue;
    }
    if (id === 'investigate' || id === 'investigate.live' || id === 'reconcile' || id.startsWith('playbook.')) {
      await investigate(opts, environment, id === 'investigate' || id === 'playbook.list' ? undefined : id);
      continue;
    }
    if (id === 'dashboard.webhooks') {
      await showDashboardLinkMenu(
        opts,
        'Dashboard webhooks',
        [
          dashboardWebhooksGuidance('selected', 'configure'),
          'Dashboard URLs cannot select your environment or account. Nothing opens automatically.',
        ],
        DASHBOARD_WEBHOOKS_URL,
        'Open in Dashboard',
      );
      continue;
    }
    if (id === 'reference') {
      await show({
        kind: 'info', title: 'Docs, CLI and SDK reference', lines: [
          'Docs: https://docs.straddle.com/guides/overview',
          'Webhook docs: https://docs.straddle.com/webhooks/overview/101',
          'SDKs: https://docs.straddle.com/developer-tools/sdks',
          'Straddle CLI: straddle --help',
          `Wizard: ${prefix} --help`,
          '',
          'Dashboard:',
          `API keys: ${DASHBOARD_API_KEYS_URL}`,
          `Webhooks: ${DASHBOARD_WEBHOOKS_URL}`,
          `Payments: ${DASHBOARD_PAYMENTS_URL}`,
          dashboardSelectionNote('selected'),
        ],
      });
      continue;
    }
    if (environment === 'production' && id !== 'resume' && id !== 'skill.run' && !isProductionAllowedHomeId(id)) {
      const label = catalog.actions.find(a => a.id === id)?.title
        ?? (id === 'capabilities' ? 'Add a capability' : id);
      if (!await offerSandboxSwitch(label)) continue;
    }
    if (id === 'capabilities') {
      const picked = await choose(show, 'Add a capability', ADD_CAPABILITIES.map(slug => ({
        label: `Add ${ADD_CAPABILITY_SPECS[slug].label.toLowerCase()}`, value: `add.${slug}`, hint: ADD_CAPABILITY_SPECS[slug].summary,
      })));
      if (!picked) continue;
      id = picked;
    }
    const command = catalog.actions.find(a => a.id === id)!;
    let customArgs: string[] | undefined;
    if (id === 'skill.run' || id === 'audit.area') {
      const target = await pluginTarget(opts, id === 'skill.run');
      if (!target) continue;
      if (id === 'skill.run' && environment === 'production' && !isProductionAllowedSkill(target)) {
        if (!await offerSandboxSwitch(target)) continue;
      }
      if (id === 'skill.run' && target === ASK_SKILL) id = 'ask';
      customArgs = id === 'audit.area' ? ['audit', target] : target === 'list' || target === 'run' ? ['skill', 'run', target] : ['skill', target];
    }
    if (id === 'ask') {
      home.draft = await conversation(opts, home.draft, {
        resolveAsk: () => resolveAgent({ task: 'ask', launcher, saved, readiness }),
        waitForReady: async () => Boolean(readiness !== null ? readiness : opts.wait ? await opts.wait('Checking coding agents…', detection) : await detection),
        remember,
        browseSetup: async targetShow => {
          await browseAgentSetup(targetShow, opts.env, readiness);
          startDetection();
        },
      });
      continue;
    }
    let baseRef: string | undefined;
    if (id === 'review') {
      const base = await input(show, 'Git base ref [HEAD^]');
      if (base === undefined) continue;
      baseRef = base || 'HEAD^';
    }
    let clientOverride: McpClientName | undefined;
    const clients = clientsByAction[id];
    if (clients) {
      const client = await choose(show, 'Choose a client', clients.map(value => ({ value, label: MCP_CLIENT_LABEL[value] })));
      if (!client) continue;
      clientOverride = client;
    }
    if (id === 'doctor' || id === 'mcp.tutorial') {
      const hint = id === 'doctor' ? 'Doctor checks installed agents and verifies configured Straddle credentials with Straddle.' : command.summary;
      if (!await choose(show, command.title, [{ label: 'Continue', hint, value: true }, { label: 'Cancel', value: false }])) continue;
    }
    // A project task runs in its directory, as the direct command would, so a monorepo root still asks which app.
    const scoped = command.flags.includes('--dir');
    if (scoped && !(project ??= await selectProject(show, cwd))) continue;
    if (id === 'resume' && environment === 'production' && project && !resumeAllowedInProduction(project)) {
      if (!await offerSandboxSwitch('Resume saved work')) continue;
    }
    const launcherChanged = launcher !== inheritedLauncher;
    let built = buildHomeCommandArgs({
      id, catalog, tokens, environment, env: opts.env, saved, sessionOnly, launcherChanged, baseRef, clientOverride, customArgs,
    });
    if (!built.ok && built.reason === 'needs-review-client' && saved) {
      if (!readiness) await detection;
      const resolved = resolveAgent({ task: 'review', launcher: null, saved, readiness });
      if (resolved.kind !== 'choose' || !resolved.blocked) {
        await show({ kind: 'info', title: 'Payment review', lines: [`${CLIENT_LABEL[saved]} can't run payment review. Sign in to Claude Code or Codex.`] });
        continue;
      }
      const client = await choose(show, 'Which agent should run the read-only payment review?',
        resolved.options.map(value => ({ value, label: CLIENT_LABEL[value] })), [resolved.blocked.reason]);
      if (!client) continue;
      built = buildHomeCommandArgs({
        id, catalog, tokens, environment, env: opts.env, saved, sessionOnly, launcherChanged, baseRef, clientOverride: client, customArgs,
      });
    }
    if (!built.ok) continue;
    abort.current.abort();
    skills.stop();
    await run(built.args, built.scoped ? project : undefined);
    skills.start();
    home.draft = '';
    if (!sessionOnly) saved = loadAgentPreference(opts.env);
    startDetection();
  }
}
