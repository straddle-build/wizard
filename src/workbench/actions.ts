import type { KeyHelpEntry } from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from '../add.ts';
import { resolveAgent, type AgentReadiness } from '../agent-choice.ts';
import type { buildAgentContext } from '../agent-context.ts';
import { CLIENT_LABEL, REVIEW_CLIENTS, type ClientName, type McpClientName } from '../clients.ts';
import { DASHBOARD_WEBHOOKS_URL, dashboardWebhooksGuidance } from '../dashboard.ts';
import {
  AUDIT_FLOWS, buildHomeCommandArgs, clientsByAction, isProductionAllowedHomeId, launchDashboardUrl, MIGRATE_FLOWS,
  type SavedWorkSummary,
} from '../home.ts';
import { REVIEW_SKILL, type WizardEnvironment } from '../programs.ts';
import { REVIEW_REPORT } from '../review.ts';
import type { ShellTab, ShellToast } from '../tui-shell.ts';
import type { HomeActionId } from './home-view.ts';
import { findPlaybookId } from './modal-palette.ts';
import type { ModalState } from './modals.ts';
import type { InvestigateSubTab, WorkbenchLaunchRequest, WorkbenchRepoSnapshot } from './types.ts';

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
  readonly openPlaybook: (id: string) => void;
  readonly openDraft: () => void;
  readonly openQuickstart: () => void;
  readonly openInvestigateTab: (sub: InvestigateSubTab) => void;
  readonly openSetupTab: () => void;
}

export interface RequestActionOptions {
  readonly clientOverride?: McpClientName | null;
  readonly modeOverride?: 'auto' | 'manual';
  readonly baseRef?: string;
  readonly draftPreview?: boolean;
}

export function agentBadgeFor(
  launcher: ClientName | null,
  saved: ClientName | null,
  readiness: readonly AgentReadiness[] | null,
): string {
  const resolved = resolveAgent({ task: 'handoff', launcher, saved, readiness });
  if (resolved.kind === 'pending') return saved ? `Agent: ${CLIENT_LABEL[saved]} (checking…)` : 'Checking agents…';
  if (resolved.kind === 'active') return `Agent: ${CLIENT_LABEL[resolved.name]}`;
  if (resolved.kind === 'choose') {
    return resolved.blocked ? `Agent: ${CLIENT_LABEL[resolved.blocked.name]} (not ready)` : 'Choose an agent';
  }
  return resolved.blocked ? `Agent: ${CLIENT_LABEL[resolved.blocked.name]} (not ready)` : 'No agent ready';
}

export function footerEntriesFor(tab: ShellTab): KeyHelpEntry[] {
  if (tab === 'Home') {
    return [
      { action: 'open', keys: ['enter'], description: 'Open' },
      { action: 'ask', keys: ['F4'], description: 'Ask' },
      { action: 'palette', keys: ['Ctrl+P'], description: 'Palette' },
      { action: 'inspector', keys: ['F7'], description: 'Inspector' },
      { action: 'keys', keys: ['?'], description: 'Keys' },
    ];
  }
  if (tab === 'Workspace') {
    return [
      { action: 'subtab', keys: ['S'], description: 'Sub-tab' },
      { action: 'project', keys: ['F2'], description: 'Project' },
      { action: 'inspector', keys: ['F7'], description: 'Inspector' },
      { action: 'keys', keys: ['?'], description: 'Keys' },
    ];
  }
  if (tab === 'Investigate') {
    return [
      { action: 'subtab', keys: ['S'], description: 'Sub-tab' },
      { action: 'ask', keys: ['F4'], description: 'Ask' },
      { action: 'inspector', keys: ['F7'], description: 'Inspector' },
      { action: 'keys', keys: ['?'], description: 'Keys' },
    ];
  }
  return [
    { action: 'mcp', keys: ['enter'], description: 'MCP' },
    { action: 'key', keys: ['K'], description: 'Sandbox key' },
    { action: 'agent', keys: ['F5'], description: 'Agent' },
    { action: 'keys', keys: ['?'], description: 'Keys' },
  ];
}

export function createActionRouter(deps: ActionRouterDeps) {
  const requestAction = (id: string, opts?: RequestActionOptions): void => {
    const environment = deps.getEnvironment();
    const snapshot = deps.getSnapshot();
    const savedWork = deps.getSavedWork();

    if (id === 'workbench.environment') { deps.openModal({ kind: 'env', selectedIndex: environment === 'production' ? 1 : 0 }); return; }
    if (id === 'workbench.agent') { deps.openModal({ kind: 'agent', autoPrompt: false, selectedIndex: 0 }); return; }
    if (id === 'workbench.project') {
      const target = snapshot?.root ?? '';
      deps.openModal({ kind: 'inspect', path: target, editingPath: false, pathInput: target, selectedIndex: 0 });
      return;
    }
    if (id === 'workbench.sandbox-key') { deps.openSandboxKeyModal(); return; }
    if (id === 'dashboard.webhooks') {
      deps.openModal({
        kind: 'picker', title: 'Dashboard webhooks', subtitle: dashboardWebhooksGuidance(environment),
        items: [{ id: 'back', label: 'Back' }, { id: 'open', label: 'Open in Dashboard' }],
        selectedIndex: 0,
        onPick: choice => {
          deps.closeModal();
          if (choice !== 'open') return;
          const opened = launchDashboardUrl(deps, DASHBOARD_WEBHOOKS_URL);
          deps.showToast(opened ? 'Opened Dashboard webhooks.' : `Open ${DASHBOARD_WEBHOOKS_URL} manually.`, opened ? 'success' : 'warning');
        },
      });
      return;
    }
    if (id === 'workbench.privacy') { deps.openModal({ kind: 'privacy' }); return; }
    if (id === 'workbench.keys') { deps.openModal({ kind: 'keys' }); return; }

    const playbookId = findPlaybookId(id);
    if (playbookId) { deps.closeModal(); deps.openPlaybook(playbookId); return; }
    if (id === 'ask') { deps.openAskModal(); return; }
    if (id === 'investigate' || id === 'investigate.live') { deps.closeModal(); deps.openInvestigateTab('live'); return; }
    if (id === 'quickstart') { deps.closeModal(); deps.requireSandbox('Quickstart', deps.openQuickstart); return; }
    if (id === 'resume') {
      if (!snapshot || savedWork.kind === 'none') {
        deps.closeModal();
        deps.showToast(snapshot ? 'No saved work in the inspected project.' : 'Inspect a project first (F2).');
        return;
      }
      if (savedWork.kind === 'open-plan') { deps.closeModal(); deps.openDraft(); return; }
      if (savedWork.kind === 'invalid') {
        deps.openModal({
          kind: 'notice',
          title: 'Saved receipt is unreadable',
          lines: ['Wizard left the file unchanged.', 'Back up the project and .straddle-wizard together before checking receipt.json.'],
        });
        return;
      }
      const runResume = () => {
        const { saved, sessionOnly, launcherChanged } = deps.getAgentState();
        const built = buildHomeCommandArgs({
          id: 'resume', catalog: deps.catalog, tokens: deps.tokens, environment: deps.getEnvironment(), env: deps.env,
          saved, sessionOnly, launcherChanged,
        });
        if (!built.ok) return;
        deps.openInspectOrLaunch({
          id: 'resume', title: 'Resume saved work', args: built.args, projectScoped: true, dir: snapshot.root,
          gateLines: ['Checks current contract files and continues from the first unfinished step.'],
          approveLabel: 'Resume',
        });
      };
      if (environment === 'production' && !savedWork.productionAllowed) deps.requireSandbox('Resume saved work', runResume);
      else runResume();
      return;
    }

    const command = deps.catalog.actions.find(action => action.id === id);
    if (!command) { deps.showToast(`Unknown action: ${id}`, 'warning'); return; }

    const runWithEnv = () => {
      if (id === 'review' && !opts?.baseRef) {
        deps.openModal({ kind: 'review-base', baseRef: 'HEAD^', dir: deps.getSnapshot()?.root });
        return;
      }
      const requiredClients = clientsByAction[id];
      if (requiredClients && !opts?.clientOverride) {
        const defaultIdx = Math.max(0, requiredClients.indexOf(deps.getSelectedSetupClient()));
        deps.openModal({
          kind: 'client-pick',
          title: `Choose a client for ${command.title}`,
          clients: requiredClients,
          selectedIndex: defaultIdx,
          onPick: client => requestAction(id, { ...opts, clientOverride: client }),
        });
        return;
      }
      const { saved, sessionOnly, launcherChanged } = deps.getAgentState();
      const built = buildHomeCommandArgs({
        id, catalog: deps.catalog, tokens: deps.tokens, environment: deps.getEnvironment(), env: deps.env,
        saved, sessionOnly, launcherChanged,
        baseRef: opts?.baseRef, clientOverride: opts?.clientOverride, modeOverride: opts?.modeOverride,
      });
      if (!built.ok) {
        if (built.reason === 'needs-review-client') {
          deps.openModal({
            kind: 'client-pick',
            title: 'Choose Claude Code or Codex for payment review',
            clients: REVIEW_CLIENTS,
            selectedIndex: 0,
            onPick: client => requestAction(id, { ...opts, clientOverride: client }),
          });
        }
        return;
      }
      const gateLines: string[] = [command.summary];
      if (id === 'review') {
        gateLines.push(`Runs read-only ${REVIEW_SKILL} against ${opts?.baseRef || 'HEAD^'} and writes ${REVIEW_REPORT}.`);
      } else if (opts?.draftPreview) {
        gateLines.push('Draft table choices are a what-if preview. Wizard forwards supported --client and --mode flags.');
      }
      if (command.approval && command.approval !== 'none') gateLines.push(command.approval);
      deps.openInspectOrLaunch({
        id, title: command.title, args: built.args, projectScoped: built.scoped,
        dir: built.scoped ? deps.getSnapshot()?.root : undefined,
        skillName: id === 'review' ? REVIEW_SKILL : undefined,
        gateLines,
      });
    };

    if (environment === 'production' && !isProductionAllowedHomeId(id)) {
      deps.requireSandbox(command.title, runWithEnv);
      return;
    }
    runWithEnv();
  };

  const handleHomeAction = (action: HomeActionId): void => {
    switch (action) {
      case 'build': requestAction('integration'); return;
      case 'quickstart': requestAction('quickstart'); return;
      case 'resume': requestAction('resume'); return;
      case 'migrate':
        deps.openModal({
          kind: 'picker', title: 'Migrate or adopt', subtitle: 'Choose how to integrate Straddle into this codebase',
          items: MIGRATE_FLOWS.map(f => ({ id: f.id, label: f.label, hint: f.hint })),
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'add':
        deps.openModal({
          kind: 'picker', title: 'Add a capability', subtitle: 'Choose one Straddle capability to add',
          items: ADD_CAPABILITIES.map(slug => ({ id: `add.${slug}`, label: ADD_CAPABILITY_SPECS[slug].label, hint: ADD_CAPABILITY_SPECS[slug].summary })),
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'audit':
        deps.openModal({
          kind: 'picker', title: 'Audit & review', subtitle: 'Read-only in Sandbox or Production',
          items: AUDIT_FLOWS.map(f => ({ id: f.id, label: f.label, hint: f.hint })),
          selectedIndex: 0, onPick: id => requestAction(id),
        });
        return;
      case 'investigate': deps.openInvestigateTab('playbooks'); return;
      case 'outcomes': deps.openInvestigateTab('outcomes'); return;
      case 'setup': deps.openSetupTab(); return;
      case 'draft': deps.openDraft(); return;
      case 'sandbox-key': deps.openSandboxKeyModal();
    }
  };

  return { requestAction, handleHomeAction };
}
