import { basename } from 'node:path';
import { runApp, type Frame, type Key } from 'tui';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference,
  type AgentReadiness,
} from '../agent-choice.ts';
import { buildAgentContext } from '../agent-context.ts';
import { CLIENT_LABEL, MCP_CLIENT_LABEL, type ClientName, type McpClientName } from '../clients.ts';
import { wizardCommandTokens } from '../command.ts';
import { savedWorkSummary, skillsBootstrap, type SavedWorkSummary } from '../home.ts';
import type { LiveLookupScopeInfo, OutcomeSubmitPayload, QuickstartSubmitPayload } from '../interactive-models.ts';
import type { WizardEnvironment } from '../programs.ts';
import type { Input, Output } from '../terminal.ts';
import { inspectApprovedPlans, type ApprovedPlans, type OutcomeCatalog } from '../test-scenarios.ts';
import {
  createShellFocus, createShellOptions, renderShellLayout,
  type ShellTab, type ShellToast,
} from '../tui-shell.ts';
import { isMonoColor } from '../tui-theme.ts';
import { clean } from '../workspace-screen.ts';
import { agentBadgeFor, createActionRouter, HOME_KEYS } from './actions.ts';
import { createFilesViewController, inspectWorkbenchRepo } from './files-view.ts';
import { createHomeViewController } from './home-view.ts';
import { createInvestigateViewController, type InvestigateViewContext } from './investigate-view.ts';
import { buildPaletteEntries } from './modal-palette.ts';
import { renderWorkbenchModal, type ModalState } from './modals.ts';
import { createSetupViewController, type SandboxKeyStatus, type SetupClientAction } from './setup-view.ts';
import type {
  FilesViewController, WorkbenchHostOptions, WorkbenchLaunchRequest,
  WorkbenchRepoSnapshot, WorkbenchTask, WorkspaceSubTab,
} from './types.ts';
import { createWorkspaceViewController, type DraftLaunchPayload } from './workspace-view.ts';

export interface WorkbenchControllerExtras {
  readonly filesView?: FilesViewController;
  readonly mono?: boolean;
  readonly onRequestRun?: (args: string[], project?: string) => void;
  readonly onRequestTask?: (task: WorkbenchTask) => void;
  readonly onExit?: () => void;
}

export interface WorkbenchController {
  readonly view: (frame: Frame) => void;
  readonly keys: (key: Key, frame: Frame) => boolean;
  readonly getActiveTab: () => ShellTab;
  readonly setActiveTab: (next: ShellTab) => void;
  readonly toggleInspector: (frame: Frame) => void;
  readonly dispose: () => void;
  readonly refreshAfterRun: () => void;
  readonly getSnapshot: () => WorkbenchRepoSnapshot | null;
  readonly getEnvironment: () => WizardEnvironment;
  readonly getSandboxKeyStatus: () => SandboxKeyStatus;
}

export function createWorkbenchController(
  opts: WorkbenchHostOptions,
  extras: WorkbenchControllerExtras = {},
): WorkbenchController {
  const mono = extras.mono ?? isMonoColor(opts.env);
  const tokens = wizardCommandTokens({ env: opts.env });
  const catalog = buildAgentContext(undefined, tokens);
  const paletteEntries = buildPaletteEntries(catalog.actions);

  let activeTab: ShellTab = 'Home';
  let environment: WizardEnvironment = opts.environment ?? 'sandbox';
  let snapshot: WorkbenchRepoSnapshot | null = null;
  let savedWork: SavedWorkSummary = { kind: 'none' };
  let inspectorOpen = false;
  let modal: ModalState = { kind: 'none' };
  let toast: ShellToast | undefined;
  let askDraft = '';
  let sandboxKeyStatus: SandboxKeyStatus = 'not-checked';
  let platformScope: LiveLookupScopeInfo | undefined;
  let outcomeCatalog: OutcomeCatalog | undefined;
  let approvedPlans: ApprovedPlans | undefined;

  const inheritedLauncher = launchingAgent(opts.env);
  let launcher = inheritedLauncher;
  let savedAgent: ClientName | null = loadAgentPreference(opts.env);
  let sessionOnly = false;
  let readiness: readonly AgentReadiness[] | null = null;
  let interacted = false;
  let pickerDismissed = false;

  const skills = skillsBootstrap(opts.bootstrapSkills, () => {
    outcomeCatalog = undefined;
    refreshTab();
    redraw?.();
  });
  // Exiting Wizard stops a running reconcile or refresh.
  const exitAbort = new AbortController();
  const untilExit = (signal: AbortSignal) => AbortSignal.any([exitAbort.signal, signal]);
  let detectAbort = new AbortController();
  let detection: Promise<readonly AgentReadiness[]> = Promise.resolve([]);
  let askAbort: AbortController | null = null;
  let redraw: (() => void) | undefined;

  const focus = createShellFocus('home-ledger');
  const homeView = createHomeViewController();
  const setupView = createSetupViewController();
  const investigateView = createInvestigateViewController();
  const filesView = extras.filesView ?? createFilesViewController();
  const workspaceView = createWorkspaceViewController(filesView, inheritedLauncher);
  const inspectRepo = opts.inspectRepo ?? ((dir: string) => inspectWorkbenchRepo(dir, opts.env));

  const showToast = (msg: string, tone: ShellToast['tone'] = 'paper') => { toast = { text: msg, tone }; redraw?.(); };
  const currentActiveAgent = (): ClientName | null => {
    const resolved = resolveAgent({ task: 'handoff', launcher, saved: savedAgent, readiness });
    return resolved.kind === 'active' ? resolved.name : savedAgent;
  };
  const currentFocusTarget = (): string =>
    activeTab === 'Home' ? homeView.focusTarget()
      : activeTab === 'Workspace' ? workspaceView.focusTarget()
        : activeTab === 'Investigate' ? investigateView.focusTarget() : setupView.focusTarget();
  const closeModal = () => { modal = { kind: 'none' }; focus.restore(currentFocusTarget()); redraw?.(); };
  const tabDialogOpen = () =>
    (activeTab === 'Investigate' && investigateView.dialogOpen()) || (activeTab === 'Workspace' && workspaceView.dialogOpen());
  const dialogOpen = () => modal.kind !== 'none' || tabDialogOpen();

  // Investigate reads the CLI's account scope, and Workspace the outcome catalog and the approved plans, only while it
  // is open. Home starts without touching any of them.
  const refreshTab = () => {
    if (activeTab === 'Investigate') platformScope = opts.platformScope?.();
    if (activeTab !== 'Workspace') return;
    outcomeCatalog ??= opts.loadOutcomeCatalog?.();
    approvedPlans = snapshot ? inspectApprovedPlans(snapshot.root, snapshot.receipt?.exclude ?? []) : undefined;
  };

  const openModal = (next: ModalState) => {
    toast = undefined;
    modal = next.kind === 'inspect' && !next.path
      ? { ...next, path: opts.cwd, pathInput: opts.cwd }
      : next;
    redraw?.();
  };

  const ensureSandboxKeyStatus = () => {
    if (sandboxKeyStatus !== 'not-checked' || !opts.checkSandboxKeyStatus) return;
    sandboxKeyStatus = 'checking';
    const { signal } = detectAbort;
    void opts.checkSandboxKeyStatus().catch(() => 'unknown' as const).then(status => {
      if (signal.aborted || sandboxKeyStatus !== 'checking') return;
      sandboxKeyStatus = status;
      redraw?.();
    });
  };

  const startDetection = () => {
    detectAbort.abort();
    detectAbort = new AbortController();
    readiness = null;
    const current = detectAbort;
    const probe = opts.detectAgents
      ? opts.detectAgents(opts.env, current.signal)
      : detectAgentReadiness(opts.env, current.signal);
    detection = probe
      .catch(() => [] as AgentReadiness[])
      .then(result => {
        if (current.signal.aborted) return result;
        readiness = result;
        if (snapshot) workspaceView.setActiveAgent(snapshot, currentActiveAgent());
        if (!interacted && !pickerDismissed && modal.kind === 'none') {
          const resolved = resolveAgent({ task: 'handoff', launcher, saved: savedAgent, readiness });
          if (resolved.kind === 'choose' && !resolved.blocked) {
            openModal({ kind: 'agent', autoPrompt: true, selectedIndex: 0 });
          }
        }
        redraw?.();
        return result;
      });
  };

  const applySnapshot = (next: WorkbenchRepoSnapshot | null) => {
    snapshot = next;
    savedWork = next ? savedWorkSummary(next.root, opts.env, next.planLog) : { kind: 'none' };
    workspaceView.setSnapshot(next, currentActiveAgent());
    refreshTab();
    redraw?.();
  };

  const performInspect = (dir: string, pendingTab?: WorkspaceSubTab, pendingLaunch?: WorkbenchLaunchRequest) => {
    try {
      const next = inspectRepo(dir);
      if (pendingTab) { activeTab = 'Workspace'; workspaceView.setSubTab(pendingTab); }
      applySnapshot(next);
      if (pendingLaunch) openModal({ kind: 'launch', request: { ...pendingLaunch, dir: next.root }, selectedIndex: 0 });
      else { closeModal(); showToast(`Inspected ${clean(basename(next.root))}`, 'success'); }
    } catch (err) {
      closeModal();
      showToast(err instanceof Error ? err.message : String(err), 'danger');
    }
  };

  const showTab = () => {
    refreshTab();
    focus.request(currentFocusTarget());
    redraw?.();
  };

  const setActiveTab = (next: ShellTab) => {
    if (dialogOpen()) return;
    interacted = true;
    activeTab = next;
    if (next === 'Setup') ensureSandboxKeyStatus();
    showTab();
  };

  const requireSandbox = (taskLabel: string, proceed: () => void) => {
    if (environment !== 'production') { proceed(); return; }
    openModal({
      kind: 'sandbox-switch', taskLabel, selectedIndex: 0,
      onConfirm: () => { environment = 'sandbox'; modal = { kind: 'none' }; proceed(); },
    });
  };

  const openSandboxKeyModal = () => requireSandbox('Sandbox key entry', () => {
    ensureSandboxKeyStatus();
    openModal({ kind: 'sandbox-key', phase: 'input', keyValue: '', selectedIndex: 0 });
  });

  const openAskModal = () => {
    openModal({ kind: 'ask', phase: 'input', draft: askDraft, statusText: '', answerText: '', selectedIndex: 0, lines: [] });
  };

  const leaveFor = (start: () => void) => {
    modal = { kind: 'none' };
    detectAbort.abort();
    skills.stop();
    start();
    redraw?.();
  };
  const requestRun = (args: string[], project?: string) => leaveFor(() => extras.onRequestRun?.(args, project));

  // A task follows the same agent rule as a command: it names an agent only when this session changed the default.
  const taskTarget = () => ({
    repo: snapshot?.root ?? opts.cwd,
    client: (sessionOnly || launcher !== inheritedLauncher) && savedAgent ? savedAgent : undefined,
  });
  const launchQuickstart = (payload?: QuickstartSubmitPayload) => {
    if (!payload) { requestAction('quickstart'); return; }
    requireSandbox('Quickstart', () => leaveFor(() => extras.onRequestTask?.({ kind: 'quickstart', ...taskTarget(), payload })));
  };
  const launchOutcomes = (payload?: OutcomeSubmitPayload) => {
    if (!payload) { requestAction('test'); return; }
    requireSandbox('Test', () => leaveFor(() => extras.onRequestTask?.({ kind: 'test', ...taskTarget(), payload })));
  };

  const { requestAction, handleHomeAction } = createActionRouter({
    catalog, tokens, env: opts.env, openUrl: opts.openUrl,
    getEnvironment: () => environment,
    getSnapshot: () => snapshot,
    getSavedWork: () => savedWork,
    getSelectedSetupClient: () => setupView.selectedClient(),
    getAgentState: () => ({ saved: savedAgent, sessionOnly, launcherChanged: launcher !== inheritedLauncher }),
    openModal, closeModal, showToast, openSandboxKeyModal, openAskModal,
    requireSandbox,
    openInspectOrLaunch(req) {
      if (req.projectScoped && !snapshot) {
        openModal({ kind: 'inspect', path: opts.cwd, editingPath: false, pathInput: opts.cwd, selectedIndex: 0, pendingLaunch: req });
        return;
      }
      openModal({ kind: 'launch', request: { ...req, dir: req.projectScoped ? (req.dir ?? snapshot?.root) : undefined }, selectedIndex: 0 });
    },
    dispatchCommand: requestRun,
    openWorkspaceSubTab(sub) {
      activeTab = 'Workspace';
      workspaceView.setSubTab(sub);
      showTab();
    },
    openPlaybook(id) {
      activeTab = 'Investigate';
      investigateView.selectPlaybook(id);
      showTab();
    },
    openReconcile() {
      activeTab = 'Investigate';
      investigateView.openReconcile();
      showTab();
    },
    openInvestigateTab() {
      activeTab = 'Investigate';
      showTab();
    },
    openSetupTab: () => setActiveTab('Setup'),
  });

  const buildContexts = (frame: Frame) => {
    const badge = agentBadgeFor(launcher, savedAgent, readiness);
    return {
      badge,
      homeCtx: { snapshot, savedWork, environment, agentSummary: badge, mono, onAction: (action: Parameters<typeof handleHomeAction>[0]) => { interacted = true; handleHomeAction(action); } },
      wsCtx: {
        cwd: opts.cwd, env: opts.env, snapshot, environment, activeAgent: currentActiveAgent(), mono, inspectorOpen, focus, outcomeCatalog, approvedPlans,
        onRequestInspect: (targetTab?: WorkspaceSubTab) => openModal({
          kind: 'inspect', path: snapshot?.root ?? opts.cwd, editingPath: false, pathInput: snapshot?.root ?? opts.cwd, selectedIndex: 0, pendingTab: targetTab,
        }),
        onLaunchIntegration: (payload: DraftLaunchPayload) => requestAction('integration', payload),
        onLaunchQuickstart: launchQuickstart,
        onLaunchOutcomes: launchOutcomes,
        onRequireSandbox: requireSandbox,
        onOpenPrivacy: () => openModal({ kind: 'privacy' }),
        onRequestAddCapability: () => handleHomeAction('add'),
        onDiffModeChange: (active: boolean) => { if (active) inspectorOpen = false; frame.redraw(); },
        onToast: (next: ShellToast) => { toast = next; frame.redraw(); },
      },
      invCtx: {
        env: opts.env, environment, mono, inspectorOpen, platformScope,
        previewReconcile: opts.previewReconcile,
        executeReconcile: (payload, signal) => opts.executeReconcile(payload, untilExit(signal)),
        previewReconcileSync: opts.previewReconcileSync,
        executeReconcileSync: (payload, signal) => opts.executeReconcileSync(payload, untilExit(signal)),
        openUrl: opts.openUrl,
        onToast: (next: ShellToast) => { toast = next; frame.redraw(); },
      } satisfies InvestigateViewContext,
      setupCtx: {
        snapshot, readiness, activeAgent: currentActiveAgent(), sandboxKeyStatus, mono,
        onClientAction: (action: SetupClientAction, client: McpClientName) => requestAction(action, { clientOverride: client }),
        onOpenSandboxKey: openSandboxKeyModal,
        onDoctor: () => requestAction('doctor'),
      },
    };
  };

  const tabChrome = () => {
    switch (activeTab) {
      case 'Home': return { footerEntries: HOME_KEYS, inspectorTitle: 'Inspector', rightHint: 'Esc Exit' };
      case 'Setup': return { footerEntries: setupView.footerEntries(), inspectorTitle: `Inspector · ${MCP_CLIENT_LABEL[setupView.selectedClient()]}`, rightHint: 'Esc Home' };
      case 'Investigate': return {
        footerEntries: investigateView.footerEntries(), inspectorTitle: investigateView.inspectorTitle(), rightHint: `Esc ${investigateView.escapeLabel() ?? 'Home'}`,
      };
      case 'Workspace': return { inspectorTitle: workspaceView.inspectorTitle(snapshot) };
    }
  };

  startDetection();
  skills.start();

  return {
    getActiveTab: () => activeTab,
    setActiveTab,
    getSnapshot: () => snapshot,
    getEnvironment: () => environment,
    getSandboxKeyStatus: () => sandboxKeyStatus,

    toggleInspector(frame) {
      if (dialogOpen() || (activeTab === 'Workspace' && workspaceView.isDiffMode())) return;
      if (inspectorOpen) { inspectorOpen = false; focus.restore(currentFocusTarget()); }
      else { focus.captureBeforeDialog(frame.focused); inspectorOpen = true; }
      frame.redraw();
    },

    refreshAfterRun() {
      if (!sessionOnly) savedAgent = loadAgentPreference(opts.env);
      outcomeCatalog = undefined;
      refreshTab();
      if (snapshot) {
        try { applySnapshot(inspectRepo(snapshot.root)); } catch { /* Keep previous snapshot if dir disappeared. */ }
      }
      startDetection();
      skills.start();
      sandboxKeyStatus = 'not-checked';
      if (activeTab === 'Setup') ensureSandboxKeyStatus();
    },

    dispose() {
      detectAbort.abort();
      skills.stop();
      exitAbort.abort();
      askAbort?.abort();
      askAbort = null;
    },

    view(frame) {
      redraw = () => frame.redraw();
      const { badge, homeCtx, wsCtx, invCtx, setupCtx } = buildContexts(frame);
      const contextLeft = snapshot
        ? `${clean(basename(snapshot.root))} · ${snapshot.facts.language.value} · ${snapshot.facts.framework.value}`
        : undefined;
      const diffActive = activeTab === 'Workspace' && workspaceView.isDiffMode();
      const dirtyDraft = activeTab === 'Workspace' && workspaceView.isDirtyDraft();
      const chrome = tabChrome();

      renderShellLayout(frame, {
        activeTab, onTabChange: setActiveTab, contextLeft, contextHint: snapshot ? undefined : 'F2 Project', contextRight: badge, environment, mono,
        // Files knows which pane fits only after the shell has laid out the body.
        get footerEntries() { return chrome.footerEntries ?? workspaceView.footerEntries(); },
        get rightHint() { return chrome.rightHint ?? `Esc ${dirtyDraft ? 'Revert' : workspaceView.escapeLabel() ?? 'Home'}`; },
        rightHintTone: dirtyDraft ? 'warning' : undefined, toast, dialogOpen: dialogOpen(), focus,
        globalKeysFirst: key => {
          if (dialogOpen() || key.event !== 'press') return false;
          if (key.ctrl && (key.base === 'p' || key.base === 'k')) {
            interacted = true;
            focus.captureBeforeDialog(frame.focused);
            openModal({ kind: 'palette', query: '', highlightedId: paletteEntries[0]?.id ?? '' });
            return true;
          }
          return false;
        },
        inspector: diffActive ? undefined : {
          open: inspectorOpen, title: chrome.inspectorTitle,
          onClose: () => { inspectorOpen = false; focus.restore(currentFocusTarget()); frame.redraw(); },
          render: rect => {
            if (activeTab === 'Home') homeView.renderInspector(frame, rect, homeCtx);
            else if (activeTab === 'Workspace') workspaceView.renderInspector(frame, rect, wsCtx);
            else if (activeTab === 'Investigate') investigateView.renderInspector(frame, rect, invCtx);
            else setupView.renderInspector(frame, rect, setupCtx);
          },
        },
        renderBody: bodyRect => {
          if (activeTab === 'Home') homeView.render(frame, bodyRect, homeCtx);
          else if (activeTab === 'Workspace') workspaceView.render(frame, bodyRect, wsCtx);
          else if (activeTab === 'Investigate') investigateView.render(frame, bodyRect, invCtx);
          else setupView.render(frame, bodyRect, setupCtx);
        },
        renderDialog: screenRect => {
          if (modal.kind === 'none' && activeTab === 'Investigate') investigateView.renderDialog(frame, screenRect, invCtx);
          if (modal.kind === 'none' && activeTab === 'Workspace') workspaceView.renderDialog(frame, screenRect, wsCtx);
          renderWorkbenchModal(frame, screenRect, modal, {
            opts, entries: paletteEntries, mono, launcher, savedAgent, readiness,
            waitForReadiness: () => detection,
            getAskAbort: () => askAbort,
            setAskAbort: ctrl => { askAbort = ctrl; },
            onSaveAskDraft: draft => { askDraft = draft; },
            onClose: closeModal,
            onPaletteDispatch: id => { interacted = true; requestAction(id); },
            onKeySaved: () => { sandboxKeyStatus = 'connected'; redraw?.(); },
            onToast: showToast,
            cwd: opts.cwd, snapshot, environment, activeAgent: currentActiveAgent(),
            onInspectDirectory: performInspect,
            onClearProject: () => { applySnapshot(null); closeModal(); showToast('Cleared selected project', 'paper'); },
            onSelectAgent: name => {
              launcher = null; savedAgent = name; pickerDismissed = true;
              if (snapshot) workspaceView.setActiveAgent(snapshot, name);
              try {
                saveAgentPreference(opts.env, name);
                sessionOnly = false;
                closeModal();
                showToast(`Using ${CLIENT_LABEL[name]}`, 'success');
              } catch (err) {
                sessionOnly = true;
                closeModal();
                showToast(err instanceof Error ? err.message : String(err), 'warning');
              }
            },
            onDismissAgentAutoPrompt: () => { pickerDismissed = true; },
            onSelectEnvironment: envChoice => {
              environment = envChoice;
              closeModal();
              showToast(`Environment: ${envChoice === 'production' ? 'PRODUCTION (read-only)' : 'SANDBOX'}`, envChoice === 'production' ? 'warning' : 'paper');
            },
            onSubmitReviewBase: baseRef => requestAction('review', { baseRef }),
            onApproveLaunch: req => requestRun([...req.args], req.dir),
          });
        },
      });
    },

    keys(key, frame) {
      if (dialogOpen()) return true;
      interacted = true;
      toast = undefined;
      if (key.event !== 'press') return false;

      const openFromKey = (fn: () => void) => { focus.captureBeforeDialog(frame.focused); fn(); return true; };
      if (key.ctrl && (key.base === 'p' || key.base === 'k')) return openFromKey(() => openModal({ kind: 'palette', query: '', highlightedId: paletteEntries[0]?.id ?? '' }));
      if (key.name === 'f1' || (!key.ctrl && !key.alt && key.name === 'char' && key.text === '?')) return openFromKey(() => openModal({ kind: 'keys' }));
      if (key.name === 'f2') return openFromKey(() => openModal({ kind: 'inspect', path: snapshot?.root ?? opts.cwd, editingPath: false, pathInput: snapshot?.root ?? opts.cwd, selectedIndex: 0 }));
      if (key.name === 'f4') return openFromKey(openAskModal);
      if (key.name === 'f5') return openFromKey(() => openModal({ kind: 'agent', autoPrompt: false, selectedIndex: 0 }));
      if (key.name === 'f10') return openFromKey(() => openModal({ kind: 'env', selectedIndex: environment === 'production' ? 1 : 0 }));
      if (!key.ctrl && !key.alt && key.name === 'char' && key.text === 'P') return openFromKey(() => openModal({ kind: 'privacy' }));

      const { homeCtx, wsCtx, invCtx, setupCtx } = buildContexts(frame);
      if (activeTab === 'Home' && homeView.handleKey(key, homeCtx)) return true;
      if (activeTab === 'Workspace' && workspaceView.handleKey(key, frame, wsCtx)) return true;
      if (activeTab === 'Investigate' && investigateView.handleKey(key, invCtx)) return true;
      if (activeTab === 'Setup' && setupView.handleKey(key, setupCtx)) return true;

      if (key.name === 'escape') {
        if (activeTab !== 'Home') { setActiveTab('Home'); return true; }
        extras.onExit?.();
        return true;
      }
      return false;
    },
  };
}

export async function runWorkbenchTui(
  opts: WorkbenchHostOptions,
  streams: { readonly input?: Input; readonly output?: Output } = {},
): Promise<number> {
  let pending: (() => Promise<void>) | undefined;
  let shouldExit = false;
  let appRef: ReturnType<typeof runApp> | undefined;

  const ctrl = createWorkbenchController(opts, {
    onRequestRun(args, project) { pending = () => opts.run(args, project); appRef?.stop(); },
    onRequestTask(task) { pending = async () => { await opts.runTask?.(task); }; appRef?.stop(); },
    onExit() { shouldExit = true; appRef?.stop(); },
  });

  try {
    while (!shouldExit) {
      pending = undefined;
      const app = runApp(createShellOptions({
        input: streams.input, output: streams.output, mono: isMonoColor(opts.env),
        view: frame => ctrl.view(frame),
        keys: (key, frame) => ctrl.keys(key, frame),
        getActiveTab: () => ctrl.getActiveTab(),
        setActiveTab: next => ctrl.setActiveTab(next),
        onToggleInspector: frame => ctrl.toggleInspector(frame),
        onExit: () => { shouldExit = true; appRef?.stop(); },
      }));
      appRef = app;
      await app.done();
      appRef = undefined;
      const next = pending as (() => Promise<void>) | undefined;
      if (next) {
        await next();
        ctrl.refreshAfterRun();
      } else {
        shouldExit = true;
      }
    }
    return 0;
  } finally {
    ctrl.dispose();
  }
}
