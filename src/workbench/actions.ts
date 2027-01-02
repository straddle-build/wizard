import type { KeyHelpEntry } from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../add.ts';
import { resolveAgent, type AgentReadiness } from '../agent-choice.ts';
import type { buildAgentContext } from '../agent-context.ts';
import { CLIENT_LABEL, REVIEW_CLIENTS, type ClientName, type McpClientName } from '../clients.ts';
import { DASHBOARD_WEBHOOKS_URL } from '../dashboard.ts';
import {
  AUDIT_FLOWS, buildHomeCommandArgs, clientsByAction, isProductionAllowedHomeId, launchDashboardUrl, MIGRATE_FLOWS,
  type SavedWorkSummary,
} from '../home.ts';
import { RECONCILE_PLAYBOOK, type PlaybookGuide } from '../playbooks.ts';
import { REVIEW_SKILL, type WizardEnvironment } from '../programs.ts';
import { REVIEW_REPORT } from '../review.ts';
import { hint, type ShellToast } from '../tui-shell.ts';
import type { HomeActionId } from './home-view.ts';
import { actionTitle, findPlaybookId } from './modal-palette.ts';
import type { ModalState } from './modals.ts';
import type { WorkbenchLaunchRequest, WorkbenchRepoSnapshot, WorkspaceSubTab } from './types.ts';

export interface ActionRouterDeps {
  readonly catalog: ReturnType<typeof buildAgentContext>;
  readonly tokens: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly openUrl?: (url: string) => boolean | void;
  readonly getEnvironment: () => WizardEnvironment;
  readonly getSnapshot: () => WorkbenchRepoSnapshot | null;
  readonly getSavedWork: () => SavedWorkSummary;
  readonly getSelectedSetupClient: () => McpClientName;
  readonly getAgentState: () => {
    readonly saved: ClientName | null;
    readonly sessionOnly: boolean;
    readonly launcherChanged: boolean;
  };
  readonly openModal: (next: ModalState) => void;
  readonly closeModal: () => void;
  readonly showToast: (text: string, tone?: ShellToast['tone']) => void;
  readonly requireSandbox: (taskLabel: string, proceed: () => void) => void;
  readonly openInspectOrLaunch: (req: WorkbenchLaunchRequest) => void;
  readonly dispatchCommand: (args: string[], project?: string) => void;
  readonly openSandboxKeyModal: () => void;
  readonly openAskModal: () => void;
  readonly openWorkspaceSubTab: (sub: WorkspaceSubTab) => void;
  readonly openPlaybook: (id: PlaybookGuide['id']) => void;
  readonly openInvestigateTab: () => void;
  readonly openSetupTab: () => void;
}

export interface RequestActionOptions {
  readonly clientOverride?: McpClientName | null;
  readonly modeOverride?: 'auto' | 'manual';
  readonly baseRef?: string;
}

export function agentBadgeFor(
  launcher: ClientName | null,
  saved: ClientName | null,
  readiness: readonly AgentReadiness[] | null,
): string {
  const resolved = resolveAgent({ task: 'handoff', launcher, saved, readiness });
  if (resolved.kind === 'pending') return saved ? `${CLIENT_LABEL[saved]} (checking…)` : 'Checking agents…';
  if (resolved.kind === 'active') return CLIENT_LABEL[resolved.name];
  if (resolved.kind === 'choose') {
    return resolved.blocked ? `${CLIENT_LABEL[resolved.blocked.name]} (not ready)` : 'Choose an agent';
  }
  return resolved.blocked ? `${CLIENT_LABEL[resolved.blocked.name]} (not ready)` : 'No agent ready';
}

export const HOME_KEYS: readonly KeyHelpEntry[] = [hint('enter', 'Open'), hint('F4', 'Ask'), hint('F7', 'Inspector'), hint('?', 'Keys')];

// A command says in its approval what it starts on its own. That is the one part to know before approving it here.
const unpromptedStep = (approval = ''): string | undefined => /[^.]*\bprompt\b[^.]*\./.exec(approval)?.[0].trim();

export function createActionRouter(deps: ActionRouterDeps) {
  const openWebhooks = () => deps.openModal({
    kind: 'picker', title: 'Dashboard webhooks',
    subtitle: `Select ${deps.getEnvironment() === 'production' ? 'Production' : 'Sandbox'} + matching account · ${DASHBOARD_WEBHOOKS_URL}`,
    items: [{ id: 'back', label: 'Cancel' }, { id: 'open', label: 'Open in Dashboard' }],
    selectedIndex: 0,
    onPick(choice) {
      deps.closeModal();
      if (choice !== 'open') return;
      const opened = launchDashboardUrl(deps, DASHBOARD_WEBHOOKS_URL);
      deps.showToast(opened ? 'Opened Dashboard webhooks.' : `Open ${DASHBOARD_WEBHOOKS_URL} manually.`, opened ? 'success' : 'warning');
    },
  });

  const launchResume = (dir: string) => {
    const { saved, sessionOnly, launcherChanged } = deps.getAgentState();
    const built = buildHomeCommandArgs({
      id: 'resume', catalog: deps.catalog, tokens: deps.tokens, environment: deps.getEnvironment(), env: deps.env,
      saved, sessionOnly, launcherChanged,
    });
    if (built.ok) deps.openInspectOrLaunch({ id: 'resume', title: 'Resume saved work', args: built.args, projectScoped: true, dir, approveLabel: 'Resume' });
  };

  const resume = () => {
    const snapshot = deps.getSnapshot();
    const savedWork = deps.getSavedWork();
    if (!snapshot || savedWork.kind === 'none') {
      deps.closeModal();
      deps.showToast(snapshot ? 'No saved work in the inspected project.' : 'Inspect a project first (F2).');
      return;
    }
    if (savedWork.kind === 'open-plan') { deps.closeModal(); deps.openWorkspaceSubTab('draft'); return; }
    if (savedWork.kind === 'invalid') {
      deps.openModal({ kind: 'notice', title: 'Saved receipt is unreadable', lines: ['.straddle-wizard/receipt.json', 'Wizard left the file unchanged.'] });
      return;
    }
    if (savedWork.productionAllowed) launchResume(snapshot.root);
    else deps.requireSandbox('Resume saved work', () => launchResume(snapshot.root));
  };

  const direct: Readonly<Record<string, () => void>> = {
    'workbench.environment': () => deps.openModal({ kind: 'env', selectedIndex: deps.getEnvironment() === 'production' ? 1 : 0 }),
    'workbench.agent': () => deps.openModal({ kind: 'agent', autoPrompt: false, selectedIndex: 0 }),
    'workbench.project'() {
      const target = deps.getSnapshot()?.root ?? '';
      deps.openModal({ kind: 'inspect', path: target, editingPath: false, pathInput: target, selectedIndex: 0 });
    },
    'workbench.sandbox-key': deps.openSandboxKeyModal,
    'workbench.privacy': () => deps.openModal({ kind: 'privacy' }),
    'workbench.keys': () => deps.openModal({ kind: 'keys' }),
    'dashboard.webhooks': openWebhooks,
    ask: deps.openAskModal,
    investigate() { deps.closeModal(); deps.openInvestigateTab(); },
    reconcile() { deps.closeModal(); deps.openPlaybook(RECONCILE_PLAYBOOK); },
    quickstart() { deps.closeModal(); deps.requireSandbox('Quickstart', () => deps.openWorkspaceSubTab('quickstart')); },
    resume,
  };

  const launch = (id: string, title: string, approval: string | undefined, opts?: RequestActionOptions) => {
    if (id === 'review' && !opts?.baseRef) {
      deps.openModal({ kind: 'review-base', baseRef: 'HEAD^', dir: deps.getSnapshot()?.root });
      return;
    }
    const pickClient = (clients: readonly McpClientName[], selectedIndex = 0) => deps.openModal({
      kind: 'client-pick', title, clients, selectedIndex, onPick: client => requestAction(id, { ...opts, clientOverride: client }),
    });
    const requiredClients = clientsByAction[id];
    if (requiredClients && !opts?.clientOverride) {
      pickClient(requiredClients, Math.max(0, requiredClients.indexOf(deps.getSelectedSetupClient())));
      return;
    }
    const { saved, sessionOnly, launcherChanged } = deps.getAgentState();
    const built = buildHomeCommandArgs({
      id, catalog: deps.catalog, tokens: deps.tokens, environment: deps.getEnvironment(), env: deps.env,
      saved, sessionOnly, launcherChanged,
      baseRef: opts?.baseRef, clientOverride: opts?.clientOverride, modeOverride: opts?.modeOverride,
    });
    if (!built.ok) {
      if (built.reason === 'needs-review-client') pickClient(REVIEW_CLIENTS);
      return;
    }
    deps.openInspectOrLaunch({
      id, title, args: built.args, projectScoped: built.scoped,
      dir: built.scoped ? deps.getSnapshot()?.root : undefined,
      ...(id === 'review' ? { skillName: REVIEW_SKILL, report: REVIEW_REPORT } : {}),
      unprompted: unpromptedStep(approval),
    });
  };

  const requestAction = (id: string, opts?: RequestActionOptions): void => {
    if (Object.hasOwn(direct, id)) { direct[id]!(); return; }
    const playbookId = findPlaybookId(id);
    if (playbookId) { deps.closeModal(); deps.openPlaybook(playbookId); return; }
    const command = deps.catalog.actions.find(action => action.id === id);
    if (!command) { deps.showToast(`Unknown action: ${id}`, 'warning'); return; }
    const title = actionTitle(command.title);
    const run = () => launch(id, title, command.approval, opts);
    if (isProductionAllowedHomeId(id)) run();
    else deps.requireSandbox(title, run);
  };

  const handleHomeAction = (action: HomeActionId): void => {
    switch (action) {
      case 'build': requestAction('integration'); return;
      case 'quickstart': requestAction('quickstart'); return;
      case 'resume': requestAction('resume'); return;
      case 'migrate':
        deps.openModal({
          kind: 'picker', title: 'Migrate', items: MIGRATE_FLOWS,
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'add':
        deps.openModal({
          kind: 'picker', title: 'Add feature',
          items: ADD_CAPABILITIES.map(slug => ({ id: `add.${slug}`, label: ADD_CAPABILITY_SPECS[slug].label })),
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'audit':
        deps.openModal({
          kind: 'picker', title: 'Audit & review', items: AUDIT_FLOWS,
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'investigate': deps.openInvestigateTab(); return;
      case 'outcomes': deps.openWorkspaceSubTab('outcomes'); return;
      case 'setup': deps.openSetupTab(); return;
      case 'draft': deps.openWorkspaceSubTab('draft'); return;
      case 'sandbox-key': deps.openSandboxKeyModal();
    }
  };

  return { requestAction, handleHomeAction };
}
