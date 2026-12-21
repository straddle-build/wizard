import { basename } from 'node:path';
import {
  createKeymap, drawBox, inset, Listbox, paint, runApp, text, truncate, widthOf, wrap,
  type AppOptions, type Color, type Frame, type Key, type KeyHelpEntry, type Line, type Rect, type StyleInput,
} from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS, isCapabilityDetected, type AddCapability } from './add.ts';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference, supportsTask,
  type AgentReadiness, type AgentResolution,
} from './agent-choice.ts';
import { buildAgentContext, inspectAgentBundle } from './agent-context.ts';
import { askDocLinks, askHandoffLines, askPermissionNotice } from './ask.ts';
import { ASK_NOTICE, stripAskPreamble } from './choice-ask.ts';
import {
  CLIENT_LABEL, CLIENT_NAMES, COMPANION_CAPABILITY, HEADLESS_ASK_CLIENTS, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES,
  PLUGIN_LOAD_MODE, REVIEW_CLIENTS, launchCommand,
  type AskClientName, type ClientName, type McpClientName,
} from './clients.ts';
import { wizardCommandTokens } from './command.ts';
import {
  DASHBOARD_API_KEYS_URL, DASHBOARD_WEBHOOKS_URL, dashboardApiKeysGuidance, dashboardWebhooksGuidance,
  isAllowedDashboardUrl, openDashboardUrl,
} from './dashboard.ts';
import {
  AUDIT_REVIEW_PICKER_OPTIONS, HOME_PRIVATE_WARNING, MIGRATE_PICKER_OPTIONS, agentCapabilitiesHint,
  isProductionAllowedHomeId, mcpMethodForClient, resolveDirectoryPath, resumeAllowedInProduction,
  supportsHomeEnvironmentFlag,
} from './home.ts';
import { investigationChoices } from './investigate.ts';
import { looksPrivate } from './log.ts';
import { PLAYBOOKS } from './playbooks.ts';
import { PRODUCTION_WARNING_COPY, type SkillName, type WizardEnvironment } from './programs.ts';
import { privacyLines } from './revision.ts';
import { cliStore, verifySandbox, type Access } from './sandbox.ts';
import { bundledCliBinary } from './straddle-cli.ts';
import { EXPERIMENTS_FILE, loadOutcomeCatalog, type OutcomeCatalog, type OutcomeEntry } from './test-scenarios.ts';
import { isEnter } from './tui-app.ts';
import {
  createShellFocus, createShellOptions, createStraddleMarkdown, drawStraddleMarkdown,
  drawStraddleMatches, drawStraddleMeter, findMatch, INSPECTOR_INLINE_MIN_COLUMNS, renderShellLayout,
  SECRET_MASK, SHELL_TABS, StraddleButton, StraddleDialog, StraddleInput, StraddleListbox, StraddleScrollArea,
  StraddleTable, type ShellTab,
} from './tui-shell.ts';
import { createStraddleStyles, isMonoColor, isMonoFrame, PALETTE, type BadgeTone } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';
import type {
  InvestigateSubTab, WorkbenchLaunchRequest, WorkbenchRepoSnapshot, WorkbenchRunOptions, WorkspaceSubTab,
  WorkspaceTabHost,
} from './workbench-contract.ts';
import { drawNoirWizardHero } from './workspace-art.ts';

const MAX_OWN_WORDS = 280;
const LIMIT_STEPS = [10, 25, 1, 5] as const;

export interface WorkbenchPendingRun {
  readonly args: readonly string[];
  readonly project?: string;
}

export interface WorkbenchControllerHooks {
  readonly onExit?: () => void;
  readonly onRequestRun?: (req: WorkbenchPendingRun) => void;
  readonly onRedraw?: () => void;
  readonly verifySandboxKey?: typeof verifySandbox;
  readonly cliStoreFor?: typeof cliStore;
  readonly startDetection?: boolean;
}

interface HomeRow {
  readonly id: string;
  readonly homeId: string;
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly shortValue: string;
}

interface PaletteEntry {
  readonly id: string;
  readonly label: string;
  readonly run: () => void;
}

type WorkbenchModal =
  | { readonly kind: 'commands'; query: string; idx: number }
  | { readonly kind: 'keys' }
  | {
    readonly kind: 'ask';
    phase: 'input' | 'waiting-agents' | 'choose-agent' | 'streaming' | 'answered' | 'handoff';
    error?: string;
    activeClient?: AskClientName;
    chooseOptions?: readonly AskClientName[];
    chooseIdx: number;
    blockedReason?: string;
    streamText: string;
    answerText: string;
    handoffLines?: readonly string[];
    history: string;
  }
  | { readonly kind: 'privacy' }
  | { readonly kind: 'inspect-confirm'; targetDir: string; dest: WorkspaceSubTab; choice: 0 | 1 | 2 }
  | { readonly kind: 'project-picker'; mode: 'menu' | 'input'; idx: number; pathValue: string; error?: string }
  | { readonly kind: 'agent-picker'; auto: boolean; options: readonly ClientName[]; idx: number; blockedReason?: string }
  | { readonly kind: 'env-picker'; idx: 0 | 1 }
  | { readonly kind: 'sandbox-switch'; actionLabel: string; choice: 0 | 1; onConfirm: () => void }
  | { readonly kind: 'migrate-menu'; idx: number }
  | { readonly kind: 'add-menu'; idx: number }
  | { readonly kind: 'check-menu'; idx: number }
  | {
    readonly kind: 'api-key';
    step: 'choose' | 'paste' | 'confirm-verify' | 'verifying' | 'verify-failed' | 'confirm-save';
    choice: number;
    error?: string;
    access?: Access;
    saveFn?: () => boolean;
    saveReason?: string;
    notice?: string;
  }
  | {
    readonly kind: 'launch';
    request: WorkbenchLaunchRequest;
    cmdPreview: string;
    choice: 0 | 1;
  }
  | {
    readonly kind: 'live-read';
    cmd: string;
    args: readonly string[];
    choice: 0 | 1;
  }
  | { readonly kind: 'live-id'; targetKind: 'charge' | 'payout'; value: string; error?: string }
  | { readonly kind: 'own-words'; value: string; error?: string }
  | { readonly kind: 'dashboard-webhooks'; choice: 0 | 1; notice?: string };

export interface WorkbenchController {
  readonly shellOptions: () => AppOptions;
  readonly view: (frame: Frame) => void;
  readonly keys: (key: Key, frame: Frame) => boolean;
  readonly getActiveTab: () => ShellTab;
  readonly setActiveTab: (tab: ShellTab) => void;
  readonly getEnvironment: () => WizardEnvironment;
  readonly getInspectedRepo: () => WorkbenchRepoSnapshot | null;
  readonly getActiveClient: () => ClientName | null;
  readonly getAskDraft: () => string;
  readonly isModalOpen: () => boolean;
  readonly getModalKind: () => WorkbenchModal['kind'] | null;
  readonly inspectDirectory: (path: string) => WorkbenchRepoSnapshot;
  readonly refreshAfterRun: () => void;
  readonly dispose: () => void;
}

const WORKBENCH_KEYMAP = createKeymap([
  { keys: 'enter', action: 'open', description: 'Open', scope: 'home' },
  { keys: '↑/↓', action: 'move', description: 'Move', scope: 'home' },
  { keys: 'k', action: 'key', description: 'Key', scope: 'home' },
  { keys: 'd', action: 'draft', description: 'Draft', scope: 'home' },
  { keys: '↑/↓', action: 'pb', description: 'Playbook', scope: 'inv-playbooks' },
  { keys: 'enter', action: 'inspect', description: 'Details', scope: 'inv-playbooks' },
  { keys: 's', action: 'sub', description: 'Sub-view', scope: 'inv-playbooks' },
  { keys: 'r', action: 'live', description: 'Live read', scope: 'inv-live' },
  { keys: 't/f/l', action: 'filt', description: 'Filters', scope: 'inv-live' },
  { keys: 's', action: 'sub', description: 'Sub-view', scope: 'inv-live' },
  { keys: 'enter', action: 'run-outcome', description: 'Run', scope: 'inv-outcomes' },
  { keys: 'w', action: 'words', description: 'Own words', scope: 'inv-outcomes' },
  { keys: 's', action: 'sub', description: 'Sub-view', scope: 'inv-outcomes' },
  { keys: 'enter', action: 'select', description: 'Select', scope: 'setup' },
  { keys: 'k', action: 'key', description: 'Credentials', scope: 'setup' },
  { keys: 'f10', action: 'env', description: 'Env', scope: 'setup' },
  { keys: 'ctrl+p', action: 'commands', description: 'Commands' },
  { keys: 'f4', action: 'ask', description: 'Ask' },
  { keys: 'f7', action: 'inspector', description: 'Inspector' },
  { keys: 'f1', action: 'keys', description: 'Keys' },
]);

function put(frame: Frame, rect: Rect, row: number, value: string, style: StyleInput, col = 0) {
  if (row < 0 || row >= rect.rows || col >= rect.columns) return;
  text(frame, rect.x + col, rect.y + row, truncate(sanitizeOneLine(value), Math.max(0, rect.columns - col)), style, rect);
}

function putRight(frame: Frame, rect: Rect, row: number, value: string, style: StyleInput) {
  if (row < 0 || row >= rect.rows || rect.columns <= 0) return;
  const clean = truncate(sanitizeOneLine(value), rect.columns);
  text(frame, rect.x + Math.max(0, rect.columns - widthOf(clean)), rect.y + row, clean, style, rect);
}

function kv(frame: Frame, rect: Rect, row: number, label: string, value: string, bg: Color, mono: boolean, valStyle?: StyleInput) {
  if (row < 0 || row >= rect.rows) return;
  const kw = Math.min(13, Math.floor(rect.columns * 0.38));
  put(frame, rect, row, label, mono ? { dim: true } : { fg: PALETTE.label, bg }, 0);
  put(frame, rect, row, value, valStyle ?? (mono ? {} : { fg: PALETTE.paper, bg }), kw);
}

function isFreshKey(key: Key): boolean {
  return key.event === 'press';
}

function noModifiers(key: Key): boolean {
  return !key.ctrl && !key.alt;
}

function defaultFocusForTab(
  tab: ShellTab,
  homeFocus: 'hero' | 'menu',
  heroCard: 0 | 1,
  invSub: InvestigateSubTab,
  workspaceTab: WorkbenchRunOptions['workspaceTab'],
  inspected: boolean,
): string {
  if (tab === 'Home') {
    return homeFocus === 'menu' ? 'home-list' : (heroCard === 0 ? 'home-hero-build' : 'home-hero-quickstart');
  }
  if (tab === 'Workspace') {
    return workspaceTab.getDefaultFocusId(inspected);
  }
  if (tab === 'Investigate') {
    return invSub === 'playbooks' ? 'inv-playbooks-table'
      : invSub === 'live' ? 'inv-live-targets' : 'inv-outcomes-table';
  }
  return 'setup-clients-table';
}

function modalDimensions(modal: WorkbenchModal, bounds: Rect): { width: number; height: number } {
  const idealW = modal.kind === 'commands' || modal.kind === 'ask' || modal.kind === 'launch' || modal.kind === 'privacy'
    ? 76
    : modal.kind === 'agent-picker' || modal.kind === 'add-menu' || modal.kind === 'api-key' || modal.kind === 'live-read'
      ? 72
      : 66;
  const idealH = modal.kind === 'commands' || modal.kind === 'ask' ? 18
    : modal.kind === 'launch' || modal.kind === 'privacy' ? 16
      : modal.kind === 'agent-picker' || modal.kind === 'add-menu' || modal.kind === 'keys' ? 15
        : modal.kind === 'api-key' || modal.kind === 'env-picker' || modal.kind === 'live-read' ? 13
          : 11;
  return {
    width: Math.min(idealW, Math.max(16, bounds.columns <= 48 ? bounds.columns : bounds.columns - 4)),
    height: Math.min(idealH, Math.max(7, bounds.rows - 2)),
  };
}

function modalTitle(modal: WorkbenchModal, environment: WizardEnvironment): string {
  switch (modal.kind) {
    case 'commands': return 'Commands (Ctrl+P)';
    case 'keys': return 'Keyboard Shortcuts (F1)';
    case 'ask': return 'Ask Public Docs (F4)';
    case 'privacy': return 'Privacy & Local Files (P)';
    case 'inspect-confirm': return 'Inspect this project?';
    case 'project-picker': return 'Project Folder (F2)';
    case 'agent-picker': return modal.auto ? 'Choose your coding agent' : 'Coding Agent (F5)';
    case 'env-picker': return 'Switch environment (this session only)';
    case 'sandbox-switch': return 'Switch to Sandbox?';
    case 'migrate-menu': return 'Migrate to Straddle (M)';
    case 'add-menu': return 'Add a feature (A)';
    case 'check-menu': return 'Audit & review (C)';
    case 'api-key': return 'Sandbox Credentials (K)';
    case 'launch': return modal.request.title;
    case 'live-read': return `Confirm Live Read · ${environment.toUpperCase()}`;
    case 'live-id': return modal.targetKind === 'charge' ? 'Enter Charge ID' : 'Enter Payout ID';
    case 'own-words': return 'Custom Sandbox Outcome (W)';
    case 'dashboard-webhooks': return 'Dashboard Webhooks';
  }
}

export function createWorkbenchController(
  opts: WorkbenchRunOptions,
  hooks: WorkbenchControllerHooks = {},
): WorkbenchController {
  const monoEnv = isMonoColor(opts.env);
  const tokens = wizardCommandTokens({ env: opts.env });
  const catalog = buildAgentContext(undefined, tokens);
  const verifySandboxFn = hooks.verifySandboxKey ?? verifySandbox;
  const cliStoreFn = hooks.cliStoreFor ?? cliStore;

  let activeTab: ShellTab = 'Home';
  let homeFocus: 'hero' | 'menu' = 'hero';
  let heroCard: 0 | 1 = 0;
  let homeMenuIdx = 0;
  let environment: WizardEnvironment = opts.environment ?? 'sandbox';
  let inspectedRepo: WorkbenchRepoSnapshot | null = null;
  let wideInspectorOpen = true;
  let homeWideInspectorOpen = false;
  let narrowInspectorOpen = false;

  const inheritedLauncher = launchingAgent(opts.env);
  let launcher: ClientName | null = inheritedLauncher;
  let savedAgent: ClientName | null = loadAgentPreference(opts.env);
  let readiness: readonly AgentReadiness[] | null = null;
  let detectionAbort = new AbortController();
  let detectionPromise: Promise<readonly AgentReadiness[]> = Promise.resolve([]);
  let sessionOnlyAgent = false;
  let interacted = false;
  let pickerDismissed = false;

  let keyConnected = false;
  let keyAccess: Access | undefined;
  let secretKeyDraft = '';
  let verifyAbort: AbortController | undefined;

  let invSub: InvestigateSubTab = 'playbooks';
  let selectedPlaybookIdx = 0;
  let liveTargetIdx = 2;
  let liveTypeIdx = 0;
  let liveStatusIdx = 0;
  let liveLimitIdx = 0;
  let livePaymentId = '';
  let selectedOutcomeIdx = 0;
  let ownWordsDraft = '';
  let cachedOutcomes: OutcomeCatalog | null = null;
  let cachedCliBundled: boolean | null = null;

  let selectedSetupClientIdx = 0;
  let askDraft = '';
  let askAbort: AbortController | undefined;
  let modal: WorkbenchModal | undefined;
  let pendingModalFocus: string | undefined;
  let toastState: { text: string; tone?: BadgeTone } | undefined;
  let lastFrame: Frame | undefined;
  let markdownCache: { mono: boolean; md: ReturnType<typeof createStraddleMarkdown> } | undefined;

  const focus = createShellFocus('home-hero-build');

  const notifyRedraw = () => {
    lastFrame?.redraw();
    hooks.onRedraw?.();
  };

  const showToast = (textValue: string, tone: BadgeTone = 'paper') => {
    toastState = { text: textValue, tone };
    notifyRedraw();
  };

  const resolveHomeAgent = (): AgentResolution =>
    resolveAgent({ task: 'handoff', launcher, saved: savedAgent, readiness });

  const resolveActiveClient = (): ClientName | null => {
    const res = resolveHomeAgent();
    if (res.kind === 'active') return res.name;
    if (savedAgent) return savedAgent;
    if (launcher) return launcher;
    return null;
  };

  const activeClientLabel = (): string => {
    const res = resolveHomeAgent();
    switch (res.kind) {
      case 'pending': return savedAgent ? `${CLIENT_LABEL[savedAgent]}…` : 'Checking agents…';
      case 'active': return CLIENT_LABEL[res.name];
      case 'choose': return res.blocked ? `${CLIENT_LABEL[res.blocked.name]} (not ready)` : 'Choose an agent';
      case 'none': return res.blocked ? `${CLIENT_LABEL[res.blocked.name]} (not ready)` : 'No agent ready';
    }
  };

  const syncWorkspaceState = () => {
    opts.workspaceTab.syncInspectedRepo(inspectedRepo, resolveActiveClient());
  };

  const startAgentDetection = () => {
    if (hooks.startDetection === false) return;
    detectionAbort.abort();
    detectionAbort = new AbortController();
    readiness = null;
    const current = detectionAbort;
    detectionPromise = detectAgentReadiness(opts.env, current.signal)
      .catch(() => [] as AgentReadiness[])
      .then(result => {
        if (current.signal.aborted) return result;
        readiness = result;
        syncWorkspaceState();
        const res = resolveHomeAgent();
        if (!interacted && !pickerDismissed && !modal && res.kind === 'choose' && !res.blocked && res.options.length >= 2) {
          openModal({ kind: 'agent-picker', auto: true, options: res.options, idx: 0 });
        } else {
          notifyRedraw();
        }
        return result;
      });
  };

  const persistAgent = (name: ClientName) => {
    launcher = null;
    savedAgent = name;
    pickerDismissed = true;
    try {
      saveAgentPreference(opts.env, name);
      sessionOnlyAgent = false;
    } catch {
      sessionOnlyAgent = true;
      showToast(`Agent set to ${CLIENT_LABEL[name]} for this session`, 'warning');
    }
    syncWorkspaceState();
  };

  const loadOutcomesLazy = (): OutcomeCatalog => {
    if (cachedOutcomes) return cachedOutcomes;
    const explicitPath = opts.bundlePath ?? opts.env.STRADDLE_WIZARD_BUNDLE;
    const bundle = explicitPath
      ? {
        kind: 'local' as const,
        path: explicitPath,
        pluginVersion: 'local',
        contentSha256: '0'.repeat(64),
        skills: {},
        auditAreas: new Map<string, string>(),
      }
      : inspectAgentBundle(opts.env);
    if (!bundle) {
      cachedOutcomes = { kind: 'unavailable', reason: 'Skills bundle not downloaded yet. Run straddle-wizard doctor or set STRADDLE_WIZARD_BUNDLE.' };
      return cachedOutcomes;
    }
    cachedOutcomes = loadOutcomeCatalog(bundle);
    return cachedOutcomes;
  };

  const isCliBundledLazy = (): boolean => {
    if (cachedCliBundled === null) {
      cachedCliBundled = bundledCliBinary().kind === 'bundled';
    }
    return cachedCliBundled;
  };

  const openModal = (next: WorkbenchModal) => {
    if (lastFrame?.focused) focus.captureBeforeDialog(lastFrame.focused);
    modal = next;
    notifyRedraw();
  };

  const closeModal = (targetFocus?: string) => {
    if (modal?.kind === 'api-key') {
      verifyAbort?.abort();
      verifyAbort = undefined;
      secretKeyDraft = '';
    }
    if (modal?.kind === 'ask') {
      askAbort?.abort();
      askAbort = undefined;
    }
    modal = undefined;
    pendingModalFocus = undefined;
    if (targetFocus) focus.request(targetFocus);
    else focus.restore(defaultFocusForTab(activeTab, homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
    notifyRedraw();
  };

  const switchTab = (next: ShellTab) => {
    activeTab = next;
    focus.request(defaultFocusForTab(activeTab, homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
    notifyRedraw();
  };

  const inspectDirectory = (dirPath: string): WorkbenchRepoSnapshot => {
    const snap = opts.inspectRepo(dirPath, opts.env);
    inspectedRepo = snap;
    syncWorkspaceState();
    return snap;
  };

  const previewLaunchCommand = (skill: SkillName): string => {
    const client = resolveActiveClient() ?? 'claude';
    const cmd = launchCommand({
      client,
      repo: inspectedRepo?.root ?? opts.cwd,
      pluginDir: '<pluginDir>',
      skill,
      context: '',
      settingsPath: '<settingsPath>',
      resume: null,
    });
    return `${cmd.bin} ${cmd.args.slice(0, -1).join(' ')} <prompt>`.trim();
  };

  const buildCommandArgsForRun = (req: WorkbenchLaunchRequest): string[] => {
    const args = [...req.args];
    const needsClientOverride = sessionOnlyAgent || launcher !== inheritedLauncher;
    const chosen = savedAgent ?? resolveActiveClient();
    const catalogEntry = catalog.actions.find(a => a.id === req.homeId);
    if (needsClientOverride && chosen && catalogEntry?.flags.includes('--client') && !args.includes('--client')) {
      if (req.homeId !== 'review' || supportsTask(chosen, 'review')) {
        args.push('--client', chosen);
      }
    }
    if (supportsHomeEnvironmentFlag(req.homeId) && !args.includes('--env')) {
      if (environment === 'production') {
        args.push('--env', 'production');
      } else if (opts.env.STRADDLE_ENVIRONMENT && opts.env.STRADDLE_ENVIRONMENT !== 'sandbox') {
        args.push('--env', 'sandbox');
      }
    }
    return args;
  };

  const requestSandboxSwitch = (actionLabel: string, onConfirm: () => void) => {
    openModal({
      kind: 'sandbox-switch',
      actionLabel,
      choice: 0,
      onConfirm,
    });
  };

  const requestLaunch = (req: WorkbenchLaunchRequest) => {
    if (environment === 'production' && !isProductionAllowedHomeId(req.homeId)) {
      requestSandboxSwitch(req.title, () => requestLaunch(req));
      return;
    }
    openModal({
      kind: 'launch',
      request: req,
      cmdPreview: req.commandPreview ?? previewLaunchCommand(req.skill),
      choice: 0,
    });
  };

  const openWorkspaceEntry = (dest: WorkspaceSubTab) => {
    if (environment === 'production' && dest !== 'files') {
      requestSandboxSwitch(dest === 'quickstart' ? 'Quickstart' : 'Build integration', () => openWorkspaceEntry(dest));
      return;
    }
    if (dest !== 'quickstart' && !inspectedRepo) {
      openModal({ kind: 'inspect-confirm', targetDir: opts.cwd, dest, choice: 0 });
      return;
    }
    opts.workspaceTab.setSubTab(dest);
    switchTab('Workspace');
  };

  const openCredentialsModal = () => {
    if (environment === 'production') {
      requestSandboxSwitch('Sandbox Credentials', () => openCredentialsModal());
      return;
    }
    secretKeyDraft = '';
    openModal({ kind: 'api-key', step: 'choose', choice: 0 });
  };

  const openAgentPickerModal = () => {
    const active = resolveActiveClient();
    const idx = Math.max(0, active ? CLIENT_NAMES.indexOf(active) : 0);
    openModal({ kind: 'agent-picker', auto: false, options: CLIENT_NAMES, idx });
  };

  const openAskModal = () => {
    openModal({
      kind: 'ask',
      phase: 'input',
      chooseIdx: 0,
      streamText: '',
      answerText: '',
      history: '',
    });
  };

  const launchDashboard = (url: string): boolean => {
    if (!isAllowedDashboardUrl(url)) return false;
    const res = opts.openUrl ? opts.openUrl(url) : openDashboardUrl(url, opts.env);
    return res !== false;
  };

  const hasSavedResumeWork = (): boolean => {
    if (!inspectedRepo) return false;
    return inspectedRepo.hasResumeWork
      || inspectedRepo.receipt.kind === 'found'
      || inspectedRepo.receipt.kind === 'invalid'
      || Boolean(inspectedRepo.planLog?.rows.some(r => r.kind === 'open'));
  };

  const buildHomeRows = (): HomeRow[] => {
    const prod = environment === 'production';
    const rows: HomeRow[] = [];
    if (inspectedRepo && hasSavedResumeWork()) {
      const openRow = inspectedRepo.planLog?.rows.find(r => r.kind === 'open');
      const value = inspectedRepo.resumeSummary
        ?? (inspectedRepo.receipt.kind === 'invalid'
          ? 'Receipt unreadable'
          : openRow
            ? `${openRow.number || 'Draft'} · ${openRow.topic}`
            : inspectedRepo.receipt.kind === 'found'
              ? `${inspectedRepo.receipt.receipt.program} · ${inspectedRepo.receipt.receipt.state}`
              : 'Saved work');
      rows.push({
        id: 'resume',
        homeId: 'resume',
        key: 'R',
        label: 'Resume',
        value,
        shortValue: inspectedRepo.receipt.kind === 'invalid' ? 'Unreadable' : 'Saved',
      });
    }
    const providers = inspectedRepo?.facts.providers.length
      ? inspectedRepo.facts.providers.join(' · ')
      : 'Stripe · Plaid · existing app';
    rows.push(
      { id: 'migrate', homeId: 'migrate', key: 'M', label: 'Migrate to Straddle', value: providers, shortValue: 'Stripe · Plaid' },
      { id: 'add', homeId: 'add', key: 'A', label: 'Add a feature', value: 'Payouts · Webhooks · Bridge…', shortValue: `${ADD_CAPABILITIES.length} capabilities` },
      { id: 'check', homeId: 'audit', key: 'C', label: 'Audit & review', value: prod ? 'Read-only · Go live' : 'Audit · SDK upgrade · Go live', shortValue: 'Audit · Upgrade' },
      { id: 'investigate', homeId: 'investigate', key: 'I', label: 'Investigate', value: `Live CLI · ${PLAYBOOKS.length} playbooks`, shortValue: `${PLAYBOOKS.length} playbooks` },
      { id: 'outcomes', homeId: 'test', key: 'O', label: 'Test outcomes', value: '6 Sandbox recipes', shortValue: 'Sandbox recipes' },
      { id: 'setup', homeId: 'doctor', key: 'U', label: 'Setup & MCP', value: `${MCP_CLIENT_NAMES.length} agents · MCP · Doctor`, shortValue: `${MCP_CLIENT_NAMES.length} agents` },
    );
    return rows;
  };

  const isHomeRowBlocked = (row: HomeRow): boolean => {
    if (environment !== 'production') return false;
    if (row.id === 'resume') {
      if (!inspectedRepo) return true;
      return !resumeAllowedInProduction(inspectedRepo.root);
    }
    return !isProductionAllowedHomeId(row.homeId);
  };

  const executeHomeRow = (row: HomeRow) => {
    if (isHomeRowBlocked(row)) {
      requestSandboxSwitch(row.label, () => executeHomeRow(row));
      return;
    }
    if (row.id === 'resume') {
      if (!inspectedRepo) return;
      if (inspectedRepo.receipt.kind === 'invalid') {
        showToast('Saved receipt is unreadable · Wizard left the file unchanged', 'warning');
        return;
      }
      opts.workspaceTab.setSubTab('draft');
      switchTab('Workspace');
      return;
    }
    if (row.id === 'migrate') { openModal({ kind: 'migrate-menu', idx: 0 }); return; }
    if (row.id === 'add') { openModal({ kind: 'add-menu', idx: 0 }); return; }
    if (row.id === 'check') { openModal({ kind: 'check-menu', idx: 0 }); return; }
    if (row.id === 'investigate') { invSub = 'playbooks'; switchTab('Investigate'); return; }
    if (row.id === 'outcomes') { invSub = 'outcomes'; switchTab('Investigate'); return; }
    if (row.id === 'setup') { switchTab('Setup'); }
  };

  const buildLiveCli = (): { cmd: string; args: string[] } => {
    const live = '--data-source live --json --no-cache --no-input';
    const envArgs = environment === 'production' ? ['--env', 'production'] : ['--env', 'sandbox'];
    if (liveTargetIdx === 0) {
      const id = livePaymentId.trim() || 'chg_<id>';
      return {
        cmd: `straddle charges get ${id} ${live}`,
        args: ['investigate', 'charge', ...(livePaymentId.trim() ? [livePaymentId.trim()] : []), ...envArgs],
      };
    }
    if (liveTargetIdx === 1) {
      const id = livePaymentId.trim() || 'payout_<id>';
      return {
        cmd: `straddle payouts get ${id} ${live}`,
        args: ['investigate', 'payout', ...(livePaymentId.trim() ? [livePaymentId.trim()] : []), ...envArgs],
      };
    }
    const limit = LIMIT_STEPS[liveLimitIdx]!;
    const pType = liveTypeIdx > 0 ? investigationChoices['payment-type'][liveTypeIdx - 1] : undefined;
    const pStatus = liveStatusIdx > 0 ? investigationChoices['payment-status'][liveStatusIdx - 1] : undefined;
    const typeFlag = pType ? ` --payment-type ${pType}` : '';
    const statusFlag = pStatus ? ` --payment-status ${pStatus}` : '';
    return {
      cmd: `straddle payments ${live} --page-size ${limit} --sort-by created_at --sort-order desc${typeFlag}${statusFlag}`,
      args: [
        'investigate', 'payments',
        '--limit', String(limit),
        ...(pType ? ['--payment-type', pType] : []),
        ...(pStatus ? ['--payment-status', pStatus] : []),
        ...envArgs,
      ],
    };
  };

  const buildPaletteEntries = (): PaletteEntry[] => {
    const base: PaletteEntry[] = [
      { id: 'draft', label: 'Build integration · Draft & Plan', run: () => openWorkspaceEntry('draft') },
      { id: 'quickstart', label: 'Quickstart (Sandbox)', run: () => openWorkspaceEntry('quickstart') },
      { id: 'files', label: 'Workspace Files & Diff', run: () => openWorkspaceEntry('files') },
      { id: 'ask', label: 'Ask Public Docs (F4)', run: () => openAskModal() },
      { id: 'project', label: 'Select or inspect project folder (F2)', run: () => openModal({ kind: 'project-picker', mode: 'menu', idx: 0, pathValue: inspectedRepo?.root ?? opts.cwd }) },
      { id: 'agent', label: 'Change coding agent (F5)', run: () => openAgentPickerModal() },
      { id: 'environment', label: 'Switch environment · Sandbox / Production (F10)', run: () => openModal({ kind: 'env-picker', idx: environment === 'production' ? 1 : 0 }) },
      { id: 'key', label: 'Sandbox Credentials (K)', run: () => openCredentialsModal() },
      { id: 'migrate', label: 'Migrate to Straddle / Adopt (M)', run: () => executeHomeRow(buildHomeRows().find(r => r.id === 'migrate')!) },
      { id: 'add', label: 'Add a feature · 7 capabilities (A)', run: () => executeHomeRow(buildHomeRows().find(r => r.id === 'add')!) },
      { id: 'check', label: 'Audit, Review, Upgrade & Go live (C)', run: () => openModal({ kind: 'check-menu', idx: 0 }) },
      { id: 'playbooks', label: `Investigate Playbooks (${PLAYBOOKS.length})`, run: () => { invSub = 'playbooks'; switchTab('Investigate'); } },
      { id: 'live', label: 'Investigate Live Payment Lookup', run: () => { invSub = 'live'; switchTab('Investigate'); } },
      { id: 'outcomes', label: 'Investigate Sandbox Outcomes', run: () => { invSub = 'outcomes'; switchTab('Investigate'); } },
      { id: 'dashboard.webhooks', label: 'Open Dashboard webhooks', run: () => openModal({ kind: 'dashboard-webhooks', choice: 0 }) },
      { id: 'setup', label: 'Setup, Clients, MCP & Doctor', run: () => switchTab('Setup') },
      { id: 'privacy', label: 'Privacy & Local Files (P)', run: () => openModal({ kind: 'privacy' }) },
    ];
    const seen = new Set(base.map(item => item.id));
    for (const act of catalog.actions) {
      if (seen.has(act.id)) continue;
      seen.add(act.id);
      base.push({
        id: act.id,
        label: `${act.title} (${act.argv.slice(tokens.length).join(' ') || 'home'})`,
        run: () => {
          if (act.id.startsWith('playbook.')) {
            const idx = PLAYBOOKS.findIndex(pb => pb.id === act.id);
            if (idx >= 0) selectedPlaybookIdx = idx;
            invSub = 'playbooks';
            switchTab('Investigate');
          } else if (act.id === 'investigate' || act.id === 'investigate.live') {
            invSub = 'live';
            switchTab('Investigate');
          } else if (act.id === 'quickstart') {
            openWorkspaceEntry('quickstart');
          } else if (act.id === 'test') {
            invSub = 'outcomes';
            switchTab('Investigate');
          } else if (act.id === 'ask') {
            openAskModal();
          } else if (act.id.startsWith('add.')) {
            const slug = act.id.slice(4) as AddCapability;
            const spec = ADD_CAPABILITY_SPECS[slug];
            requestLaunch({
              title: spec ? `Add ${spec.label}` : act.title,
              skill: 'straddle-plan',
              args: act.argv.slice(tokens.length),
              homeId: act.id,
              gate: 'Writes straddle-add-plan.md · existing flow untouched until approved',
              projectScoped: true,
            });
          } else if (act.id === 'doctor' || act.id === 'status' || act.id === 'mcp.add' || act.id === 'mcp.remove' || act.id === 'mcp.tutorial') {
            requestLaunch({
              title: act.title,
              skill: 'straddle-setup',
              args: act.argv.slice(tokens.length),
              homeId: act.id,
              gate: act.summary,
              projectScoped: act.flags.includes('--dir'),
            });
          } else {
            switchTab('Setup');
          }
        },
      });
    }
    return base;
  };

  const startAskStream = (targetModal: Extract<WorkbenchModal, { kind: 'ask' }>, client: AskClientName, question: string) => {
    askAbort?.abort();
    const controller = new AbortController();
    askAbort = controller;
    targetModal.phase = 'streaming';
    targetModal.activeClient = client;
    targetModal.error = undefined;
    targetModal.streamText = `${askPermissionNotice(client)}\nChecking sources…`;
    targetModal.answerText = '';
    notifyRedraw();

    const prompt = targetModal.history ? `${targetModal.history}\nFollow-up: ${question}` : question;
    void opts.ask(prompt, client, controller.signal, chunk => {
      if (controller.signal.aborted || modal !== targetModal) return;
      targetModal.streamText = chunk;
      notifyRedraw();
    }).then(result => {
      if (controller.signal.aborted || modal !== targetModal) return;
      askAbort = undefined;
      if (!result) {
        targetModal.phase = 'input';
        notifyRedraw();
        return;
      }
      if (!result.answered) {
        targetModal.phase = 'answered';
        targetModal.answerText = result.text;
        notifyRedraw();
        return;
      }
      targetModal.activeClient = result.switchedTo ?? client;
      targetModal.answerText = result.text;
      targetModal.history = `${targetModal.history}\nQuestion: ${question}\nAnswer: ${stripAskPreamble(result.text)}`.slice(-8192);
      targetModal.phase = 'answered';
      askDraft = '';
      notifyRedraw();
    }).catch(error => {
      if (controller.signal.aborted || modal !== targetModal) return;
      askAbort = undefined;
      targetModal.phase = 'input';
      targetModal.error = sanitizeOneLine(error instanceof Error ? error.message : String(error));
      notifyRedraw();
    });
  };

  const submitAskQuestion = (targetModal: Extract<WorkbenchModal, { kind: 'ask' }>) => {
    const q = askDraft.trim();
    if (!q) {
      targetModal.error = 'Enter a public Docs question.';
      notifyRedraw();
      return;
    }
    if (looksPrivate(q)) {
      targetModal.error = HOME_PRIVATE_WARNING;
      notifyRedraw();
      return;
    }
    targetModal.error = undefined;

    const proceedWithResolution = (resolved: AgentResolution) => {
      if (modal !== targetModal) return;
      if (resolved.kind === 'active' && supportsTask(resolved.name, 'ask')) {
        startAskStream(targetModal, resolved.name as AskClientName, q);
        return;
      }
      if (resolved.kind === 'choose') {
        const askOpts = resolved.options.filter((c): c is AskClientName => supportsTask(c, 'ask'));
        if (askOpts.length > 0) {
          targetModal.phase = 'choose-agent';
          targetModal.chooseOptions = askOpts;
          targetModal.chooseIdx = 0;
          targetModal.blockedReason = resolved.blocked
            ? `${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`
            : undefined;
          notifyRedraw();
          return;
        }
      }
      const blocked = resolved.kind === 'choose' || resolved.kind === 'none' ? resolved.blocked : null;
      const docs = askDocLinks(q, opts.env.STRADDLE_API_KEY);
      targetModal.phase = 'handoff';
      targetModal.handoffLines = [
        ...(blocked ? [`${CLIENT_LABEL[blocked.name]}: ${blocked.reason}`] : ['No coding agent is signed in for headless Ask.']),
        ...askHandoffLines(q, opts.env.STRADDLE_API_KEY, blocked?.name),
        '',
        'Relevant documentation:',
        ...docs,
      ];
      notifyRedraw();
    };

    const current = resolveAgent({ task: 'ask', launcher, saved: savedAgent, readiness });
    if (current.kind === 'pending') {
      targetModal.phase = 'waiting-agents';
      notifyRedraw();
      void detectionPromise.then(() => {
        if (modal !== targetModal || targetModal.phase !== 'waiting-agents') return;
        const resolved = resolveAgent({ task: 'ask', launcher, saved: savedAgent, readiness: readiness ?? [] });
        proceedWithResolution(resolved);
      });
      return;
    }
    proceedWithResolution(current);
  };

  const startVerifySandboxKey = (targetModal: Extract<WorkbenchModal, { kind: 'api-key' }>) => {
    verifyAbort?.abort();
    const controller = new AbortController();
    verifyAbort = controller;
    targetModal.step = 'verifying';
    targetModal.error = undefined;
    notifyRedraw();

    const key = secretKeyDraft;
    void verifySandboxFn(key, controller.signal).then(result => {
      if (controller.signal.aborted || modal !== targetModal) return;
      verifyAbort = undefined;
      if ('reason' in result) {
        targetModal.step = 'verify-failed';
        targetModal.error = result.reason;
        targetModal.choice = 0;
        notifyRedraw();
        return;
      }
      keyConnected = true;
      keyAccess = result.access;
      const store = cliStoreFn(inspectedRepo?.root ?? opts.cwd, opts.env);
      targetModal.access = result.access;
      targetModal.saveFn = store.save ? () => store.save!(key) : undefined;
      targetModal.saveReason = store.reason;
      targetModal.step = 'confirm-save';
      targetModal.choice = 0;
      notifyRedraw();
    }).catch(error => {
      if (controller.signal.aborted || modal !== targetModal) return;
      verifyAbort = undefined;
      targetModal.step = 'verify-failed';
      targetModal.error = sanitizeOneLine(error instanceof Error ? error.message : String(error));
      targetModal.choice = 0;
      notifyRedraw();
    });
  };

  const buildWorkspaceHost = (mono: boolean): WorkspaceTabHost => ({
    env: opts.env,
    cwd: opts.cwd,
    environment,
    activeClient: resolveActiveClient(),
    activeClientLabel: activeClientLabel(),
    inspectedRepo,
    mono,
    requestFocus: id => focus.request(id),
    requestInspect: destSubTab => openModal({ kind: 'inspect-confirm', targetDir: inspectedRepo?.root ?? opts.cwd, dest: destSubTab, choice: 0 }),
    requestLaunch,
    requestPrivacy: () => openModal({ kind: 'privacy' }),
    requestAddCapability: () => {
      if (environment === 'production') {
        requestSandboxSwitch('Add a feature', () => openModal({ kind: 'add-menu', idx: 0 }));
        return;
      }
      openModal({ kind: 'add-menu', idx: 0 });
    },
    requestSandboxSwitch,
    showToast,
    setDiffModeActive: () => notifyRedraw(),
  });

  const getMarkdown = (frame: Frame, mono: boolean) => {
    if (!markdownCache || markdownCache.mono !== mono) {
      markdownCache = { mono, md: createStraddleMarkdown(frame.styles, frame.theme) };
    }
    return markdownCache.md;
  };

  const repoSkeletonLine = (): { text: string; tone: BadgeTone } => {
    if (!inspectedRepo) {
      return { text: '○ Setup  →  ○ Plan  →  ○ Build  →  ○ Test', tone: 'muted' };
    }
    const openRow = inspectedRepo.planLog?.rows.find(r => r.kind === 'open');
    if (openRow) {
      return { text: `✓ Setup  →  ● Plan (${openRow.number || 'open'})  →  ○ Build`, tone: 'warning' };
    }
    const caps: string[] = [];
    if (inspectedRepo.facts.straddleUsage?.capabilities.includes('charges')) caps.push('✓ Charges');
    if (inspectedRepo.facts.straddleUsage?.capabilities.includes('payouts')) caps.push('✓ Payouts');
    if (inspectedRepo.facts.straddleUsage?.notifications.includes('webhook')) caps.push('✓ Webhooks');
    if (caps.length) return { text: caps.join('  ·  '), tone: 'success' };
    return { text: '○ Setup  →  ○ Plan  →  ○ Build  →  ○ Test', tone: 'muted' };
  };

  // ---------- TAB RENDERERS ----------

  const renderHomeBody = (frame: Frame, rect: Rect, mono: boolean) => {
    if (frame.focused.startsWith('home-hero-build')) {
      homeFocus = 'hero';
      heroCard = 0;
    } else if (frame.focused.startsWith('home-hero-quickstart')) {
      homeFocus = 'hero';
      heroCard = 1;
    } else if (frame.focused.startsWith('home-list')) {
      homeFocus = 'menu';
    }
    const styles = createStraddleStyles(mono);
    const prod = environment === 'production';
    const agLabel = resolveActiveClient() ? CLIENT_LABEL[resolveActiveClient()!] : 'Agent';
    const showArt = frame.rect.rows >= 32 && rect.columns >= 86 && rect.rows >= 26;
    const sideBySide = rect.columns >= 56;
    const skel = repoSkeletonLine();

    let y = rect.y + (rect.rows >= 14 ? 1 : 0);
    if (showArt) {
      const aw = Math.min(104, rect.columns - 4);
      drawNoirWizardHero(frame, { x: rect.x + Math.floor((rect.columns - aw) / 2), y, columns: aw, rows: 10 }, PALETTE.canvas, mono);
      y += 11;
    }

    const maxW = Math.min(104, Math.max(20, rect.columns - (rect.columns >= 44 ? 4 : 2)));
    const cx = rect.x + Math.floor((rect.columns - maxW) / 2);
    const cardH = rect.rows >= 24 ? 6 : rect.rows >= 14 ? 4 : 3;

    const drawCard = (idx: 0 | 1, cardRect: Rect) => {
      const active = homeFocus === 'hero' && heroCard === idx;
      const bg: Color = active ? PALETTE.card : PALETTE.well;
      if (!mono) paint(frame, cardRect, { bg, fg: PALETTE.paper });
      const borderStyle: StyleInput = mono
        ? (active ? { bold: true } : {})
        : active
          ? { fg: prod ? PALETTE.warning : PALETTE.borderStrong, bg, bold: true }
          : { fg: PALETTE.hairline, bg };
      const inner = inset(drawBox(frame.cells, cardRect, {
        border: active ? 'heavy' : 'rounded',
        style: frame.styles.style(borderStyle),
      }), [0, 1]);

      if (!mono && inner.rows >= 2) {
        const spineColor = prod ? PALETTE.warning : (active && idx === 0) ? PALETTE.wizard : active ? PALETTE.paper : PALETTE.hairline;
        for (let ry = 0; ry < inner.rows; ry++) {
          text(frame, cardRect.x + 1, inner.y + ry, '┃', { fg: spineColor, bg, bold: active }, cardRect);
        }
      }
      const content = mono
        ? inner
        : { x: inner.x + 2, y: inner.y, columns: Math.max(0, inner.columns - 2), rows: inner.rows };

      const fullTitle = idx === 0 ? '1  BUILD INTEGRATION' : '2  QUICKSTART';
      const title = content.columns >= 22 ? fullTitle : (idx === 0 ? '1  BUILD' : '2  QUICKSTART');
      const tag = prod ? 'SANDBOX ONLY' : idx === 0 ? (inspectedRepo ? `./${inspectedRepo.name}` : 'YOUR APP') : 'SANDBOX';
      const pressCard = () => {
        interacted = true;
        homeFocus = 'hero';
        heroCard = idx;
        openWorkspaceEntry(idx === 0 ? 'draft' : 'quickstart');
      };

      if (content.rows === 1) {
        const compactLabel = idx === 0 ? '1 Build' : '2 Quickstart';
        StraddleButton(frame, { x: content.x, y: content.y, columns: Math.min(content.columns, widthOf(compactLabel) + 5), rows: 1 }, {
          id: idx === 0 ? 'home-hero-build' : 'home-hero-quickstart',
          label: compactLabel,
          primary: active && !prod,
          mono,
          onPress: pressCard,
        });
        return;
      }

      put(frame, content, 0, title, mono ? { bold: true } : { fg: prod ? PALETTE.muted : PALETTE.paper, bg, bold: true });
      if (content.columns >= widthOf(title) + widthOf(tag) + 2) {
        putRight(frame, content, 0, tag, prod ? styles.badge('warning', bg) : (mono ? {} : { fg: active ? PALETTE.muted : PALETTE.label, bg }));
      }

      if (content.rows >= 4) {
        if (idx === 0) {
          put(frame, content, 1, skel.text, prod ? (mono ? { dim: true } : { fg: PALETTE.label, bg }) : styles.badge(skel.tone, bg));
        } else {
          put(frame, content, 1, 'Customer → Paykey → Charge → Funding', mono ? { dim: true } : { fg: prod ? PALETTE.label : PALETTE.muted, bg });
        }
      }

      const btnY = content.y + content.rows - 1;
      const fullBtn = idx === 0
        ? (inspectedRepo ? `Open Draft · ${agLabel}` : `Inspect & Start · ${agLabel}`)
        : `Open Quickstart · ${agLabel}`;
      const shortBtn = idx === 0 ? (inspectedRepo ? 'Open Draft' : 'Inspect & Start') : 'Open Quickstart';
      const btnLabel = content.columns >= widthOf(fullBtn) + 5 ? fullBtn : shortBtn;
      const btnW = Math.min(content.columns, widthOf(btnLabel) + 5);
      StraddleButton(frame, { x: content.x, y: btnY, columns: btnW, rows: 1 }, {
        id: idx === 0 ? 'home-hero-build' : 'home-hero-quickstart',
        label: btnLabel,
        primary: active && !prod,
        mono,
        onPress: pressCard,
      });
    };

    if (sideBySide) {
      const gap = 2;
      const primaryW = maxW >= 72 ? Math.floor((maxW - gap) * 0.58) : Math.floor((maxW - gap) / 2);
      drawCard(0, { x: cx, y, columns: primaryW, rows: cardH });
      drawCard(1, { x: cx + primaryW + gap, y, columns: maxW - primaryW - gap, rows: cardH });
    } else {
      drawCard(0, { x: cx, y, columns: maxW, rows: cardH });
      if (y + cardH + cardH <= rect.y + rect.rows) {
        drawCard(1, { x: cx, y: y + cardH, columns: maxW, rows: cardH });
      }
    }

    const menuY = (sideBySide ? y + cardH : y + cardH * 2) + (rect.rows >= 24 ? 2 : 1);
    const items = buildHomeRows();
    homeMenuIdx = Math.max(0, Math.min(homeMenuIdx, items.length - 1));
    const avail = (rect.y + rect.rows) - menuY;
    if (avail >= 2) {
      text(frame, cx, menuY, '─'.repeat(maxW), mono ? {} : { fg: homeFocus === 'menu' ? PALETTE.violetSoft : PALETTE.hairline, bg: PALETTE.canvas }, rect);
      const listR: Rect = { x: cx, y: menuY + 1, columns: maxW, rows: Math.min(items.length, Math.max(1, avail - 1)) };
      const hiId = items[homeMenuIdx]?.id ?? items[0]!.id;
      StraddleListbox(frame, listR, {
        id: 'home-list',
        items: items.map(it => ({ value: it.id, label: it.label })),
        highlighted: hiId,
        value: hiId,
        loop: false,
        typeahead: false,
        onHighlight: v => {
          const i = items.findIndex(x => x.id === v);
          if (i >= 0) {
            homeMenuIdx = i;
            homeFocus = 'menu';
          }
        },
        onValueChange: v => {
          interacted = true;
          const found = items.find(x => x.id === v);
          if (found) executeHomeRow(found);
        },
      }, content => {
        const showRows = Math.min(listR.rows, items.length);
        const off = Math.max(0, Math.min(homeMenuIdx - showRows + 1, items.length - showRows));
        for (let row = 0; row < showRows; row++) {
          const item = items[off + row]!;
          const rr: Rect = { x: listR.x, y: listR.y + row, columns: listR.columns, rows: 1 };
          const isHi = homeFocus === 'menu' && (off + row) === homeMenuIdx;
          const blocked = isHomeRowBlocked(item);
          const bg: Color = isHi ? PALETTE.chosen : PALETTE.canvas;
          const val = blocked ? 'Sandbox only' : (rr.columns >= 68 ? item.value : item.shortValue);
          Listbox.Item(content, rr, () => {
            if (!mono) paint(frame, rr, { bg, fg: PALETTE.paper });
            if (isHi && mono) {
              put(frame, rr, 0, `▎ ${item.key.padEnd(2)}  ${item.label}`, { inverse: true, bold: true });
              if (rr.columns >= 44) putRight(frame, rr, 0, val, { inverse: true });
            } else {
              put(frame, rr, 0, isHi ? '▎' : ' ', mono ? { bold: isHi } : { fg: PALETTE.paper, bg, bold: true });
              put(frame, rr, 0, item.key.padEnd(2), mono ? {} : { fg: blocked ? PALETTE.label : isHi ? PALETTE.paper : PALETTE.label, bg, bold: isHi }, 2);
              put(frame, rr, 0, item.label, mono ? { bold: isHi } : { fg: blocked ? PALETTE.label : isHi ? PALETTE.paper : PALETTE.body, bg, bold: isHi }, 6);
              if (rr.columns >= 44) {
                putRight(frame, rr, 0, val, blocked ? styles.badge('warning', bg) : (mono ? { dim: true } : { fg: isHi ? PALETTE.muted : PALETTE.label, bg }));
              }
            }
          }, { value: item.id, label: item.label });
        }
      });
    }
  };

  const renderInvestigateBody = (frame: Frame, rect: Rect, mono: boolean) => {
    const styles = createStraddleStyles(mono);
    const main = inset(rect, [1, rect.columns >= 50 ? 2 : 1]);
    const outcomesCat = invSub === 'outcomes' ? loadOutcomesLazy() : cachedOutcomes;
    const outcomeCount = outcomesCat?.kind === 'available' ? outcomesCat.entries.length : 6;
    const subItems: readonly { id: InvestigateSubTab; label: string }[] = [
      { id: 'playbooks', label: `Playbooks (${PLAYBOOKS.length})` },
      { id: 'live', label: 'Live Lookup' },
      { id: 'outcomes', label: `Outcomes (${outcomeCount})` },
    ];
    let sx = main.x;
    for (const item of subItems) {
      const w = Math.min(Math.max(8, main.x + main.columns - sx), widthOf(item.label) + 4);
      if (w < 6) break;
      StraddleButton(frame, { x: sx, y: main.y, columns: w, rows: 1 }, {
        id: `inv-sub-${item.id}`,
        label: item.label,
        primary: invSub === item.id,
        mono,
        onPress: () => {
          invSub = item.id;
          focus.request(defaultFocusForTab('Investigate', homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
          notifyRedraw();
        },
      });
      sx += w + 1;
    }

    const body: Rect = { x: main.x, y: main.y + 2, columns: main.columns, rows: Math.max(4, main.rows - 2) };

    if (invSub === 'playbooks') {
      StraddleTable(frame, { x: body.x, y: body.y, columns: body.columns, rows: Math.min(10, body.rows) }, {
        id: 'inv-playbooks-table',
        typeahead: false,
        columns: [
          { label: 'Playbook', width: Math.min(42, Math.floor(body.columns * 0.42)) },
          { label: 'Answers' },
        ],
        rows: PLAYBOOKS.map((pb, i) => ({ value: String(i), cells: [pb.title, pb.answers] })),
        highlighted: String(selectedPlaybookIdx),
        value: String(selectedPlaybookIdx),
        onHighlight: v => { selectedPlaybookIdx = Number(v); },
        onValueChange: v => {
          selectedPlaybookIdx = Number(v);
          if ((lastFrame?.rect.columns ?? 80) < INSPECTOR_INLINE_MIN_COLUMNS) narrowInspectorOpen = true;
          else wideInspectorOpen = true;
          notifyRedraw();
        },
      });
      return;
    }

    if (invSub === 'live') {
      const live = buildLiveCli();
      const limit = LIMIT_STEPS[liveLimitIdx]!;
      const typeLabel = liveTypeIdx === 0 ? 'Any' : investigationChoices['payment-type'][liveTypeIdx - 1]!;
      const statusLabel = liveStatusIdx === 0 ? 'Any' : investigationChoices['payment-status'][liveStatusIdx - 1]!;
      const filtersActive = liveTargetIdx === 2;
      const filtStyle: StyleInput = filtersActive ? styles.base : styles.label;

      StraddleTable(frame, { x: body.x, y: body.y, columns: body.columns, rows: Math.min(5, body.rows) }, {
        id: 'inv-live-targets',
        typeahead: false,
        columns: [
          { label: 'Target', width: Math.min(20, Math.floor(body.columns * 0.38)) },
          { label: 'Operation' },
        ],
        rows: [
          { value: '0', cells: ['Charge by ID', `charges get ${livePaymentId.trim() || '<id>'}`] },
          { value: '1', cells: ['Payout by ID', `payouts get ${livePaymentId.trim() || '<id>'}`] },
          { value: '2', cells: ['Recent payments', `payments --page-size ${limit}${liveTypeIdx > 0 ? ` --payment-type ${typeLabel}` : ''}`] },
        ],
        highlighted: String(liveTargetIdx),
        value: String(liveTargetIdx),
        onHighlight: v => { liveTargetIdx = Number(v); },
        onValueChange: v => {
          liveTargetIdx = Number(v);
          if (liveTargetIdx === 0 || liveTargetIdx === 1) {
            openModal({ kind: 'live-id', targetKind: liveTargetIdx === 0 ? 'charge' : 'payout', value: livePaymentId });
          } else {
            const next = buildLiveCli();
            openModal({ kind: 'live-read', cmd: next.cmd, args: next.args, choice: 0 });
          }
        },
      });

      if (body.rows >= 9) {
        kv(frame, body, 6, 'T Type', filtersActive ? typeLabel : `${typeLabel} (payments only)`, PALETTE.canvas, mono, filtStyle);
        kv(frame, body, 7, 'F Status', filtersActive ? statusLabel : 'payments only', PALETTE.canvas, mono, filtStyle);
        kv(frame, body, 8, 'L Limit', filtersActive ? `${limit} (1–25)` : 'payments only', PALETTE.canvas, mono, filtStyle);
      }
      const cmdLines = wrap(live.cmd, Math.max(10, body.columns)).slice(0, 2);
      cmdLines.forEach((ln, i) => {
        if (10 + i < body.rows - 1) put(frame, body, 10 + i, ln, styles.badge('paper', PALETTE.canvas));
      });
      const btnRow = Math.min(body.rows - 1, 10 + cmdLines.length + 1);
      if (btnRow >= 5) {
        StraddleButton(frame, { x: body.x, y: body.y + btnRow, columns: Math.min(body.columns, 22), rows: 1 }, {
          id: 'inv-live-run',
          label: 'R Run live read…',
          primary: true,
          mono,
          onPress: () => {
            if ((liveTargetIdx === 0 || liveTargetIdx === 1) && !livePaymentId.trim()) {
              openModal({ kind: 'live-id', targetKind: liveTargetIdx === 0 ? 'charge' : 'payout', value: livePaymentId });
              return;
            }
            const next = buildLiveCli();
            openModal({ kind: 'live-read', cmd: next.cmd, args: next.args, choice: 0 });
          },
        });
      }
      return;
    }

    const cat = loadOutcomesLazy();
    if (cat.kind === 'unavailable') {
      put(frame, body, 0, 'Outcome catalog unavailable', styles.badge('warning', PALETTE.canvas));
      wrap(cat.reason, Math.max(10, body.columns)).slice(0, 3).forEach((ln, i) => {
        put(frame, body, 2 + i, ln, styles.muted);
      });
      return;
    }
    const entries: readonly OutcomeEntry[] = cat.entries;
    selectedOutcomeIdx = Math.max(0, Math.min(selectedOutcomeIdx, entries.length - 1));
    const current = entries[selectedOutcomeIdx];
    const cleanTicks = (s: string) => s.replaceAll('`', '');

    StraddleTable(frame, { x: body.x, y: body.y, columns: body.columns, rows: Math.min(9, Math.max(3, body.rows - 2)) }, {
      id: 'inv-outcomes-table',
      typeahead: false,
      columns: [
        { label: 'ID', width: Math.min(22, Math.floor(body.columns * 0.28)) },
        { label: 'Outcome', width: Math.min(48, Math.floor(body.columns * 0.48)) },
        { label: 'Create with' },
      ],
      rows: entries.map((entry, i) => ({
        value: String(i),
        cells: [entry.id, entry.inYourWords, cleanTicks(entry.createWith)],
      })),
      highlighted: String(selectedOutcomeIdx),
      value: String(selectedOutcomeIdx),
      onHighlight: v => { selectedOutcomeIdx = Number(v); },
      onValueChange: v => {
        selectedOutcomeIdx = Number(v);
        const picked = entries[selectedOutcomeIdx];
        requestLaunch({
          title: `Sandbox Outcome: ${picked?.id ?? 'custom'}`,
          skill: 'straddle-test',
          args: ['test'],
          homeId: 'test',
          gate: `Writes ${EXPERIMENTS_FILE} · required test evidence untouched`,
          projectScoped: true,
        });
      },
    });

    const btnY = Math.min(body.y + body.rows - 1, body.y + 10);
    const runLabel = `Run ${current?.id ?? 'outcome'}`;
    const runW = Math.min(Math.max(10, body.columns - 16), widthOf(runLabel) + 5);
    StraddleButton(frame, { x: body.x, y: btnY, columns: runW, rows: 1 }, {
      id: 'inv-outcome-run',
      label: runLabel,
      primary: true,
      mono,
      onPress: () => {
        requestLaunch({
          title: `Sandbox Outcome: ${current?.id ?? 'custom'}`,
          skill: 'straddle-test',
          args: ['test'],
          homeId: 'test',
          gate: `Writes ${EXPERIMENTS_FILE} · required test evidence untouched`,
          projectScoped: true,
        });
      },
    });
    if (body.x + runW + 14 <= body.x + body.columns) {
      StraddleButton(frame, { x: body.x + runW + 2, y: btnY, columns: 15, rows: 1 }, {
        id: 'inv-outcome-own',
        label: 'W Own words',
        mono,
        onPress: () => openModal({ kind: 'own-words', value: ownWordsDraft }),
      });
    }
  };

  const renderSetupBody = (frame: Frame, rect: Rect, mono: boolean) => {
    const main = inset(rect, [1, rect.columns >= 50 ? 2 : 1]);
    const active = resolveActiveClient();
    const rows = MCP_CLIENT_NAMES.map((id: McpClientName, i: number) => {
      const isCli = (CLIENT_NAMES as readonly string[]).includes(id);
      const comp = isCli ? COMPANION_CAPABILITY[id as ClientName].support : '—';
      const mcp = mcpMethodForClient(id);
      const headless = (HEADLESS_ASK_CLIENTS as readonly string[]).includes(id)
        && (REVIEW_CLIENTS as readonly string[]).includes(id)
        ? 'Ask · Review'
        : '—';
      const plugin = isCli ? PLUGIN_LOAD_MODE[id as ClientName] : 'MCP only';
      const mark = id === active ? '● ' : '  ';
      return { value: String(i), cells: [`${mark}${MCP_CLIENT_LABEL[id]}`, comp, mcp, headless, plugin] };
    });

    const tableRows = Math.min(12, Math.max(4, main.rows - 3));
    StraddleTable(frame, { x: main.x, y: main.y, columns: main.columns, rows: tableRows }, {
      id: 'setup-clients-table',
      typeahead: false,
      columns: [
        { label: 'Client', width: Math.min(26, Math.floor(main.columns * 0.36)) },
        { label: 'Companion', width: 12 },
        { label: 'MCP', width: 8 },
        { label: 'Headless', width: 13 },
        { label: 'Plugin' },
      ],
      rows,
      highlighted: String(selectedSetupClientIdx),
      value: String(selectedSetupClientIdx),
      onHighlight: v => { selectedSetupClientIdx = Number(v); },
      onValueChange: v => {
        selectedSetupClientIdx = Number(v);
        const picked = MCP_CLIENT_NAMES[selectedSetupClientIdx]!;
        if ((CLIENT_NAMES as readonly string[]).includes(picked)) {
          persistAgent(picked as ClientName);
          showToast(`Active agent: ${CLIENT_LABEL[picked as ClientName]}`, 'success');
        } else {
          showToast(`${MCP_CLIENT_LABEL[picked]} is MCP-only · use Ctrl+P → Add MCP servers`, 'warning');
        }
      },
    });

    const btnY = Math.min(main.y + main.rows - 1, main.y + tableRows + 1);
    let bx = main.x;
    const keyBtnW = Math.min(17, Math.max(8, main.columns));
    StraddleButton(frame, { x: bx, y: btnY, columns: keyBtnW, rows: 1 }, {
      id: 'setup-key-btn',
      label: 'K Credentials',
      primary: true,
      mono,
      onPress: () => openCredentialsModal(),
    });
    bx += keyBtnW + 2;
    if (bx + 17 <= main.x + main.columns) {
      StraddleButton(frame, { x: bx, y: btnY, columns: 18, rows: 1 }, {
        id: 'setup-env-btn',
        label: 'F10 Environment',
        mono,
        onPress: () => openModal({ kind: 'env-picker', idx: environment === 'production' ? 1 : 0 }),
      });
      bx += 20;
    }
    if (bx + 14 <= main.x + main.columns) {
      StraddleButton(frame, { x: bx, y: btnY, columns: 14, rows: 1 }, {
        id: 'setup-doctor-btn',
        label: 'Run Doctor',
        mono,
        onPress: () => requestLaunch({
          title: 'Run Diagnostics (Doctor)',
          skill: 'straddle-setup',
          args: ['doctor'],
          homeId: 'doctor',
          gate: 'Checks installed agents and configured Straddle credentials with Straddle.',
          projectScoped: false,
        }),
      });
    }
  };

  // ---------- INSPECTOR RENDERER ----------

  const inspectorTitle = (host: WorkspaceTabHost): string => {
    if (activeTab === 'Workspace') return opts.workspaceTab.getInspectorTitle(host);
    if (activeTab === 'Investigate') {
      if (invSub === 'playbooks') return PLAYBOOKS[selectedPlaybookIdx]?.slug.toUpperCase() ?? 'PLAYBOOK';
      if (invSub === 'live') return 'READ BOUNDARY';
      const cat = loadOutcomesLazy();
      if (cat.kind === 'available') return cat.entries[selectedOutcomeIdx]?.id.toUpperCase() ?? 'OUTCOME';
      return 'OUTCOMES';
    }
    return 'BOOTSTRAP';
  };

  const renderBootstrapInspector = (frame: Frame, rect: Rect, mono: boolean) => {
    const styles = createStraddleStyles(mono);
    const bg = PALETTE.card;
    const cliOk = isCliBundledLazy();
    const active = resolveActiveClient();
    const activeReady = Boolean(active && readiness?.some(r => r.name === active && r.ready));
    const readyCount = (cliOk ? 1 : 0) + (activeReady ? 1 : 0) + (keyConnected ? 1 : 0);

    kv(frame, rect, 1, 'CLI', cliOk ? 'bundled · ^1.4.0' : 'missing', bg, mono, styles.badge(cliOk ? 'success' : 'warning', bg));
    kv(frame, rect, 2, 'Agent', active ? `${CLIENT_LABEL[active]}${activeReady ? ' · ready' : ''}` : activeClientLabel(), bg, mono, styles.badge(activeReady ? 'success' : 'muted', bg));
    kv(frame, rect, 3, 'Runtime', `${process.version} · tui@0.5.2`, bg, mono);
    kv(frame, rect, 4, 'Sandbox key', keyConnected ? `${SECRET_MASK}${keyAccess ? ` · ${keyAccess}` : ''}` : 'Not set', bg, mono, styles.badge(keyConnected ? 'success' : 'danger', bg));
    kv(frame, rect, 5, 'Env', environment === 'production' ? 'PRODUCTION' : 'SANDBOX', bg, mono, styles.badge(environment === 'production' ? 'warning' : 'paper', bg));
    if (rect.rows >= 9) {
      put(frame, rect, 7, 'READINESS', mono ? { bold: true } : { fg: PALETTE.label, bg, bold: true });
      putRight(frame, rect, 7, `${readyCount}/3`, styles.badge(readyCount === 3 ? 'success' : 'warning', bg));
      drawStraddleMeter(frame, { x: rect.x, y: rect.y + 8, columns: rect.columns, rows: 1 }, readyCount / 3, {
        mono,
        style: mono ? { bold: true } : { fg: readyCount === 3 ? PALETTE.success : PALETTE.wizard, bg },
        track: mono ? { dim: true } : { fg: PALETTE.hairline, bg },
      });
    }
  };

  const renderInspectorBody = (frame: Frame, rect: Rect, host: WorkspaceTabHost, mono: boolean) => {
    const styles = createStraddleStyles(mono);
    const bg = PALETTE.card;
    if (activeTab === 'Workspace') {
      opts.workspaceTab.renderInspector(frame, rect, host);
      return;
    }
    if (activeTab === 'Investigate') {
      if (invSub === 'playbooks') {
        const pb = PLAYBOOKS[selectedPlaybookIdx]!;
        put(frame, rect, 0, 'Guide only', styles.badge('violet', bg));
        let row = 2;
        for (const [k, v] of [
          ['TIME BASIS', pb.timeBasis],
          ['EVIDENCE', pb.evidence.join(' ')],
          ['CAVEATS', pb.caveats.join(' ')],
          ['CLI', pb.argv.join(' ')],
        ] as const) {
          if (row >= rect.rows - 1) break;
          put(frame, rect, row++, k, mono ? { bold: true } : { fg: PALETTE.label, bg, bold: true });
          for (const ln of wrap(v, Math.max(8, rect.columns))) {
            if (row < rect.rows) put(frame, rect, row++, ln, mono ? {} : { fg: k === 'CLI' ? PALETTE.paper : PALETTE.body, bg });
          }
          row += 1;
        }
        return;
      }
      if (invSub === 'live') {
        kv(frame, rect, 1, 'Host', environment === 'production' ? 'production.straddle.com' : 'sandbox.straddle.com', bg, mono);
        kv(frame, rect, 2, 'Scope', 'Direct / --account', bg, mono);
        kv(frame, rect, 3, 'Paykey', '****4821 (masked)', bg, mono);
        kv(frame, rect, 4, 'Sync', 'None (--no-cache)', bg, mono);
        kv(frame, rect, 5, 'LLM', 'Terminal only', bg, mono);
        return;
      }
      const cat = loadOutcomesLazy();
      const entry = cat.kind === 'available' ? cat.entries[selectedOutcomeIdx] : undefined;
      if (entry) {
        const cleanTicks = (s: string) => s.replaceAll('`', '');
        put(frame, rect, 0, entry.id.toUpperCase(), styles.badge('warning', bg));
        let row = 2;
        for (const [k, v] of [
          ['NEEDS', cleanTicks(entry.needs)],
          ['CHANGES', cleanTicks(entry.changes)],
          ['EXPECT', cleanTicks(entry.expect)],
          ['WRITES', EXPERIMENTS_FILE],
        ] as const) {
          if (row >= rect.rows - 1) break;
          put(frame, rect, row++, k, mono ? { bold: true } : { fg: PALETTE.label, bg, bold: true });
          for (const ln of wrap(v, Math.max(8, rect.columns))) {
            if (row < rect.rows) put(frame, rect, row++, ln, mono ? {} : { fg: k === 'WRITES' ? PALETTE.paper : PALETTE.body, bg });
          }
          row += 1;
        }
        return;
      }
    }
    renderBootstrapInspector(frame, rect, mono);
  };

  // ---------- MODAL RENDERER ----------

  const handleModalKey = (key: Key): boolean => {
    if (!isFreshKey(key) || !modal) return false;
    if (key.name === 'escape') {
      if (modal.kind === 'api-key' && (modal.step === 'paste' || modal.step === 'confirm-verify')) {
        secretKeyDraft = '';
        modal.step = 'choose';
        modal.error = undefined;
        notifyRedraw();
        return true;
      }
      if (modal.kind === 'project-picker' && modal.mode === 'input') {
        modal.mode = 'menu';
        modal.error = undefined;
        notifyRedraw();
        return true;
      }
      if (modal.kind === 'agent-picker' && modal.auto) {
        pickerDismissed = true;
      }
      closeModal();
      return true;
    }
    if (modal.kind === 'api-key' && modal.step === 'paste' && key.ctrl && key.base === 'u') {
      secretKeyDraft = '';
      modal.error = undefined;
      notifyRedraw();
      return true;
    }
    return false;
  };

  const renderModal = (frame: Frame, bounds: Rect, mono: boolean) => {
    if (!modal) return;
    const ov = modal;
    const styles = createStraddleStyles(mono);
    const bg = PALETTE.card;
    const { width, height } = modalDimensions(ov, bounds);

    StraddleDialog(frame, bounds, {
      id: `wb-modal-${ov.kind}`,
      title: modalTitle(ov, environment),
      open: true,
      width,
      height,
      mono,
      keys: handleModalKey,
      onOpenChange: open => {
        if (!open) {
          if (ov.kind === 'agent-picker' && ov.auto) pickerDismissed = true;
          closeModal();
        }
      },
      renderContent(inner) {
        if (ov.kind === 'commands') {
          const all = buildPaletteEntries();
          const filtered = all.filter(entry => !ov.query.trim() || findMatch(entry.label, ov.query) >= 0);
          ov.idx = Math.max(0, Math.min(ov.idx, Math.max(0, filtered.length - 1)));
          const activeItem = filtered[ov.idx];
          StraddleInput(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: 1 }, {
            id: 'cmd-query',
            value: ov.query,
            placeholder: 'Type to filter commands…',
            mono,
            onValueChange: v => {
              ov.query = v;
              ov.idx = 0;
            },
            onKey: k => {
              if (k.event !== 'press') return false;
              if (k.name === 'down' && filtered.length > 0) {
                ov.idx = (ov.idx + 1) % filtered.length;
                return true;
              }
              if (k.name === 'up' && filtered.length > 0) {
                ov.idx = (ov.idx + filtered.length - 1) % filtered.length;
                return true;
              }
              return false;
            },
            onSubmit: () => {
              if (!activeItem) return;
              closeModal();
              activeItem.run();
            },
          });
          const listRect: Rect = { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: Math.max(1, inner.rows - 3) };
          if (!filtered.length) {
            put(frame, listRect, 0, 'No matching commands', styles.panelMuted);
          } else {
            StraddleListbox(frame, listRect, {
              id: 'cmd-list',
              typeahead: false,
              items: filtered.map(e => ({ value: e.id, label: e.label })),
              highlighted: activeItem?.id ?? filtered[0]!.id,
              value: activeItem?.id ?? filtered[0]!.id,
              onHighlight: v => {
                const i = filtered.findIndex(e => e.id === v);
                if (i >= 0) ov.idx = i;
              },
              onValueChange: v => {
                const picked = filtered.find(e => e.id === v);
                closeModal();
                picked?.run();
              },
            }, content => {
              const visible = Math.min(listRect.rows, filtered.length);
              const off = Math.max(0, Math.min(ov.idx - visible + 1, filtered.length - visible));
              for (let row = 0; row < visible; row++) {
                const entry = filtered[off + row]!;
                const isHi = (off + row) === ov.idx;
                const rr: Rect = { x: listRect.x, y: listRect.y + row, columns: listRect.columns, rows: 1 };
                const rowBg: Color = isHi ? PALETTE.chosen : bg;
                Listbox.Item(content, rr, () => {
                  if (!mono) paint(frame, rr, { bg: rowBg, fg: PALETTE.paper });
                  const baseStyle: StyleInput = isHi
                    ? (mono ? { inverse: true, bold: true } : { fg: PALETTE.paper, bg: rowBg, bold: true })
                    : (mono ? {} : { fg: PALETTE.body, bg: rowBg });
                  const matchStyle: StyleInput = mono
                    ? { inverse: true, underline: true, bold: true }
                    : { fg: PALETTE.wizard, bg: rowBg, underline: true, bold: true };
                  put(frame, rr, 0, isHi ? '▎ ' : '  ', baseStyle);
                  const labelClip: Rect = { x: rr.x + 2, y: rr.y, columns: Math.max(0, rr.columns - 2), rows: 1 };
                  if (ov.query.trim()) {
                    drawStraddleMatches(frame, labelClip.x, labelClip.y, entry.label, ov.query, baseStyle, labelClip, matchStyle);
                  } else {
                    text(frame, labelClip.x, labelClip.y, truncate(sanitizeOneLine(entry.label), labelClip.columns), baseStyle, labelClip);
                  }
                }, { value: entry.id, label: entry.label });
              }
            });
          }
          put(frame, inner, inner.rows - 1, 'Enter Run   ↑/↓ Select   Esc Close', styles.panelMuted);
          return;
        }

        if (ov.kind === 'keys') {
          const lines = [
            '[ / ]    Switch top tab (Home · Workspace · Investigate · Setup)',
            '1 / 2    Build integration · Quickstart (from Home)',
            'D        Open Draft (Workspace)',
            'S        Switch sub-view (Workspace / Investigate)',
            'K        Sandbox credentials (fixed-mask secret input)',
            'F2 / F5  Select project folder · Coding agent',
            'F4 / ?   Ask public Straddle Docs (looksPrivate guarded)',
            'F7       Toggle Inspector (pane >= 96 cols · modal < 96)',
            'F10      Switch Sandbox / Production (session only)',
            'Ctrl+P   Fuzzy command palette   |   Esc Back / Exit',
          ];
          lines.slice(0, Math.max(1, inner.rows - 2)).forEach((ln, i) => put(frame, inner, i, ln, styles.panel));
          StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: 11, rows: 1 }, {
            id: 'keys-close',
            label: 'Esc Close',
            primary: true,
            mono,
            onPress: () => closeModal(),
          });
          return;
        }

        if (ov.kind === 'privacy') {
          const lines = inspectedRepo
            ? privacyLines(inspectedRepo.facts)
            : ['No local project files have been inspected yet.', 'Press F2 or 1 to inspect a folder when ready.'];
          const wrapped = lines.flatMap(ln => wrap(ln, Math.max(10, inner.columns)));
          StraddleScrollArea(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(1, inner.rows - 2) }, {
            id: 'privacy-scroll',
            lines: wrapped,
          });
          StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: 11, rows: 1 }, {
            id: 'privacy-close',
            label: 'Esc Close',
            primary: true,
            mono,
            onPress: () => closeModal(),
          });
          return;
        }

        if (ov.kind === 'ask') {
          if (ov.phase === 'waiting-agents') {
            put(frame, inner, 0, 'Checking coding agents…', styles.badge('paper', bg));
            put(frame, inner, 2, askDraft, styles.panelMuted);
            put(frame, inner, inner.rows - 1, 'Esc Cancel (keeps question)', styles.panelMuted);
            return;
          }
          if (ov.phase === 'choose-agent') {
            const optsList = ov.chooseOptions ?? [];
            let row = 0;
            if (ov.blockedReason) {
              for (const ln of wrap(ov.blockedReason, inner.columns).slice(0, 2)) put(frame, inner, row++, ln, styles.badge('warning', bg));
            }
            put(frame, inner, row++, ASK_NOTICE, styles.panelMuted);
            const items = [
              ...optsList.map(c => ({ value: c as string, label: `${CLIENT_LABEL[c]} · ${askPermissionNotice(c)}` })),
              { value: 'handoff', label: 'Open in your agent (copy handoff, no automatic send)' },
            ];
            const hi = items[Math.min(ov.chooseIdx, items.length - 1)]!.value;
            StraddleListbox(frame, { x: inner.x, y: inner.y + row + 1, columns: inner.columns, rows: Math.max(2, inner.rows - row - 2) }, {
              id: 'ask-choose-agent',
              typeahead: false,
              items,
              highlighted: hi,
              value: hi,
              onHighlight: v => {
                const i = items.findIndex(it => it.value === v);
                if (i >= 0) ov.chooseIdx = i;
              },
              onValueChange: v => {
                if (v === 'handoff') {
                  ov.phase = 'handoff';
                  ov.handoffLines = askHandoffLines(askDraft, opts.env.STRADDLE_API_KEY);
                  notifyRedraw();
                  return;
                }
                const picked = v as AskClientName;
                if (!ov.blockedReason) persistAgent(picked);
                startAskStream(ov, picked, askDraft.trim());
              },
            });
            put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
            return;
          }
          if (ov.phase === 'handoff') {
            const lines = (ov.handoffLines ?? []).flatMap(ln => wrap(ln, Math.max(10, inner.columns)));
            StraddleScrollArea(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(2, inner.rows - 2) }, {
              id: 'ask-handoff-scroll',
              lines,
            });
            StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: 11, rows: 1 }, {
              id: 'ask-handoff-close',
              label: 'Esc Close',
              primary: true,
              mono,
              onPress: () => closeModal(),
            });
            return;
          }
          if (ov.phase === 'streaming' || ov.phase === 'answered') {
            const md = getMarkdown(frame, mono);
            const source = ov.phase === 'streaming' ? ov.streamText : ov.answerText;
            const mdLines: Line[] = md.lines(source || 'Checking sources…', Math.max(10, inner.columns));
            const scrollH = ov.phase === 'answered' ? Math.max(2, inner.rows - 4) : Math.max(2, inner.rows - 2);
            StraddleScrollArea(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: scrollH }, {
              id: 'ask-answer-scroll',
              total: mdLines.length,
              renderViewport(vp, offset) {
                drawStraddleMarkdown(frame, vp, mdLines, offset);
              },
            });
            if (ov.phase === 'answered') {
              StraddleInput(frame, { x: inner.x, y: inner.y + scrollH + 1, columns: inner.columns, rows: 1 }, {
                id: 'ask-followup',
                value: askDraft,
                placeholder: 'Ask a follow-up (or Esc to return)…',
                mono,
                onValueChange: v => { askDraft = v; ov.error = undefined; },
                onSubmit: () => {
                  if (!askDraft.trim()) { closeModal(); return; }
                  submitAskQuestion(ov);
                },
              });
              if (ov.error) put(frame, inner, inner.rows - 1, ov.error, styles.badge('danger', bg));
              else put(frame, inner, inner.rows - 1, 'Enter Follow-up / Close   Esc Return', styles.panelMuted);
            } else {
              put(frame, inner, inner.rows - 1, 'Streaming…   Esc Cancel (keeps draft)', styles.badge('warning', bg));
            }
            return;
          }
          // phase === 'input'
          const active = resolveActiveClient();
          const headerText = active && supportsTask(active, 'ask')
            ? `${CLIENT_LABEL[active]} · Public Straddle Docs`
            : 'Public Straddle Docs (no private data sent)';
          put(frame, inner, 0, headerText, styles.panelMuted);
          StraddleInput(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: 1 }, {
            id: 'ask-input',
            value: askDraft,
            placeholder: 'How do payment holds work?',
            mono,
            onValueChange: v => { askDraft = v; ov.error = undefined; },
            onSubmit: () => submitAskQuestion(ov),
          });
          if (ov.error) {
            put(frame, inner, 4, ov.error, styles.badge('danger', bg));
          } else if (looksPrivate(askDraft)) {
            put(frame, inner, 4, HOME_PRIVATE_WARNING, styles.badge('warning', bg));
          }
          put(frame, inner, inner.rows - 1, 'Enter Ask   Esc Close', styles.panelMuted);
          return;
        }

        if (ov.kind === 'inspect-confirm') {
          put(frame, inner, 0, cleanPathLabel(ov.targetDir), styles.badge('paper', bg));
          put(frame, inner, 1, 'Wizard inspects this folder for Straddle files. No code changes.', styles.panelMuted);
          const items = [
            { value: '0', label: 'Cancel (default)' },
            { value: '1', label: `Inspect ${basename(ov.targetDir) || ov.targetDir}` },
            { value: '2', label: 'Choose another directory…' },
          ];
          StraddleListbox(frame, { x: inner.x, y: inner.y + 3, columns: inner.columns, rows: Math.max(3, inner.rows - 4) }, {
            id: 'inspect-confirm-list',
            typeahead: false,
            items,
            highlighted: String(ov.choice),
            value: String(ov.choice),
            onHighlight: v => { ov.choice = Number(v) as 0 | 1 | 2; },
            onValueChange: v => {
              const c = Number(v);
              if (c === 0) { closeModal(); return; }
              if (c === 2) {
                modal = { kind: 'project-picker', mode: 'input', idx: 0, pathValue: ov.targetDir };
                pendingModalFocus = 'folder-path-input';
                notifyRedraw();
                return;
              }
              const checked = resolveDirectoryPath(opts.cwd, ov.targetDir);
              if (!checked.ok) {
                modal = { kind: 'project-picker', mode: 'input', idx: 0, pathValue: ov.targetDir, error: checked.error };
                notifyRedraw();
                return;
              }
              const snap = inspectDirectory(checked.path);
              opts.workspaceTab.setSubTab(ov.dest);
              closeModal();
              switchTab('Workspace');
              showToast(`Inspected ./${snap.name}`, 'success');
            },
          });
          return;
        }

        if (ov.kind === 'project-picker') {
          if (ov.mode === 'input') {
            put(frame, inner, 0, 'Enter project directory path:', styles.panelMuted);
            StraddleInput(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: 1 }, {
              id: 'folder-path-input',
              value: ov.pathValue,
              placeholder: opts.cwd,
              mono,
              onValueChange: v => { ov.pathValue = v; ov.error = undefined; },
              onSubmit: () => {
                const checked = resolveDirectoryPath(opts.cwd, ov.pathValue);
                if (!checked.ok) {
                  ov.error = checked.error;
                  notifyRedraw();
                  return;
                }
                const snap = inspectDirectory(checked.path);
                closeModal();
                showToast(`Inspected ./${snap.name}`, 'success');
              },
            });
            if (ov.error) {
              wrap(ov.error, Math.max(10, inner.columns)).slice(0, Math.max(1, inner.rows - 5)).forEach((ln, i) => {
                put(frame, inner, 4 + i, ln, styles.badge('danger', bg));
              });
            }
            put(frame, inner, inner.rows - 1, 'Enter Inspect   Esc Back', styles.panelMuted);
            return;
          }
          const items = [
            { value: 'cancel', label: 'Cancel' },
            { value: 'cwd', label: `Inspect current directory (${basename(opts.cwd) || opts.cwd})` },
            { value: 'other', label: 'Enter another directory path…' },
            ...(inspectedRepo ? [{ value: 'clear', label: 'Clear selected project (Day-0 view)' }] : []),
          ];
          ov.idx = Math.max(0, Math.min(ov.idx, items.length - 1));
          const cur = items[ov.idx]!.value;
          StraddleListbox(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(3, inner.rows - 2) }, {
            id: 'project-picker-list',
            typeahead: false,
            items,
            highlighted: cur,
            value: cur,
            onHighlight: v => {
              const i = items.findIndex(it => it.value === v);
              if (i >= 0) ov.idx = i;
            },
            onValueChange: v => {
              if (v === 'cancel') { closeModal(); return; }
              if (v === 'clear') {
                inspectedRepo = null;
                syncWorkspaceState();
                closeModal();
                showToast('Cleared project · Day-0 view', 'paper');
                return;
              }
              if (v === 'other') {
                ov.mode = 'input';
                ov.error = undefined;
                pendingModalFocus = 'folder-path-input';
                notifyRedraw();
                return;
              }
              const checked = resolveDirectoryPath(opts.cwd, opts.cwd);
              if (!checked.ok) {
                ov.mode = 'input';
                ov.error = checked.error;
                notifyRedraw();
                return;
              }
              const snap = inspectDirectory(checked.path);
              closeModal();
              showToast(`Inspected ./${snap.name}`, 'success');
            },
          });
          put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'agent-picker') {
          const active = resolveActiveClient();
          const byName = new Map(readiness?.map(r => [r.name, r]));
          const items = ov.options.map(name => {
            const st = byName.get(name);
            const tag = name === active ? 'Active' : st?.ready ? 'Ready' : st ? 'Not ready' : COMPANION_CAPABILITY[name].support;
            return { value: name, label: `${CLIENT_LABEL[name].padEnd(24)} ${tag}` };
          });
          ov.idx = Math.max(0, Math.min(ov.idx, items.length - 1));
          const cur = items[ov.idx]?.value ?? ov.options[0]!;
          put(frame, inner, 0, ov.auto
            ? 'Wizard remembers your choice for Ask, Plan, Integrate, Test, and Review.'
            : agentCapabilitiesHint(cur), styles.panelMuted);
          StraddleListbox(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: Math.max(3, inner.rows - 3) }, {
            id: 'agent-picker-list',
            typeahead: false,
            items,
            highlighted: cur,
            value: cur,
            onHighlight: v => {
              const i = ov.options.indexOf(v as ClientName);
              if (i >= 0) ov.idx = i;
            },
            onValueChange: v => {
              const picked = v as ClientName;
              persistAgent(picked);
              closeModal();
              showToast(`Agent: ${CLIENT_LABEL[picked]}`, 'success');
            },
          });
          put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'env-picker') {
          const items = [
            { value: 'sandbox', label: 'SANDBOX · Test data (default)' },
            { value: 'production', label: 'PRODUCTION · Live account, read-only' },
          ];
          const cur = ov.idx === 1 ? 'production' : 'sandbox';
          StraddleListbox(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: 3 }, {
            id: 'env-picker-list',
            typeahead: false,
            items,
            highlighted: cur,
            value: cur,
            onHighlight: v => { ov.idx = v === 'production' ? 1 : 0; },
            onValueChange: v => {
              environment = v as WizardEnvironment;
              closeModal();
              showToast(environment === 'production' ? '▲ PRODUCTION · read-only' : '◆ SANDBOX', environment === 'production' ? 'warning' : 'paper');
            },
          });
          let row = 4;
          for (const ln of wrap(PRODUCTION_WARNING_COPY, Math.max(10, inner.columns)).slice(0, Math.max(1, inner.rows - 5))) {
            put(frame, inner, row++, ln, styles.badge('warning', bg));
          }
          put(frame, inner, inner.rows - 1, 'Session only (never persisted)   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'sandbox-switch') {
          put(frame, inner, 0, `${ov.actionLabel} is only available in Sandbox`, styles.badge('warning', bg));
          let row = 2;
          for (const ln of wrap(PRODUCTION_WARNING_COPY, Math.max(10, inner.columns)).slice(0, 2)) {
            if (row < inner.rows - 3) put(frame, inner, row++, ln, styles.panelMuted);
          }
          const items = [
            { value: '0', label: 'Cancel (stay in Production)' },
            { value: '1', label: 'Switch to Sandbox and continue' },
          ];
          StraddleListbox(frame, { x: inner.x, y: inner.y + Math.max(2, inner.rows - 3), columns: inner.columns, rows: 2 }, {
            id: 'sandbox-switch-list',
            typeahead: false,
            items,
            highlighted: String(ov.choice),
            value: String(ov.choice),
            onHighlight: v => { ov.choice = Number(v) as 0 | 1; },
            onValueChange: v => {
              if (Number(v) === 0) { closeModal(); return; }
              environment = 'sandbox';
              const next = ov.onConfirm;
              closeModal();
              showToast('◆ Switched session to SANDBOX', 'success');
              next();
            },
          });
          return;
        }

        if (ov.kind === 'migrate-menu') {
          const items = MIGRATE_PICKER_OPTIONS.map((opt, i) => ({ value: String(i), label: opt.label }));
          StraddleListbox(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(2, inner.rows - 2) }, {
            id: 'migrate-menu-list',
            typeahead: false,
            items,
            highlighted: String(ov.idx),
            value: String(ov.idx),
            onHighlight: v => { ov.idx = Number(v); },
            onValueChange: v => {
              const picked = MIGRATE_PICKER_OPTIONS[Number(v)]!;
              closeModal();
              requestLaunch({
                title: picked.label,
                skill: picked.skill,
                args: picked.args,
                homeId: picked.homeId,
                gate: picked.gate,
                projectScoped: picked.projectScoped,
              });
            },
          });
          put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'add-menu') {
          const usage = inspectedRepo?.facts.straddleUsage ?? null;
          const items = ADD_CAPABILITIES.map((cap, i) => {
            const det = isCapabilityDetected(cap, usage);
            const spec = ADD_CAPABILITY_SPECS[cap];
            return { value: String(i), label: `${det ? '✓' : '+'} ${spec.label.padEnd(22)} ${det ? 'detected' : spec.slug}` };
          });
          StraddleListbox(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(4, inner.rows - 2) }, {
            id: 'add-menu-list',
            typeahead: false,
            items,
            highlighted: String(ov.idx),
            value: String(ov.idx),
            onHighlight: v => { ov.idx = Number(v); },
            onValueChange: v => {
              const cap = ADD_CAPABILITIES[Number(v)]!;
              const spec = ADD_CAPABILITY_SPECS[cap];
              closeModal();
              requestLaunch({
                title: `Add ${spec.label}`,
                skill: 'straddle-plan',
                args: ['add', cap],
                homeId: `add.${cap}`,
                gate: 'Writes straddle-add-plan.md · existing flow untouched until approved',
                projectScoped: true,
              });
            },
          });
          put(frame, inner, inner.rows - 1, 'Enter Plan capability   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'check-menu') {
          const items = AUDIT_REVIEW_PICKER_OPTIONS.map((opt, i) => ({ value: String(i), label: opt.label }));
          StraddleListbox(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: Math.max(4, inner.rows - 2) }, {
            id: 'check-menu-list',
            typeahead: false,
            items,
            highlighted: String(ov.idx),
            value: String(ov.idx),
            onHighlight: v => { ov.idx = Number(v); },
            onValueChange: v => {
              const picked = AUDIT_REVIEW_PICKER_OPTIONS[Number(v)]!;
              closeModal();
              requestLaunch({
                title: picked.label,
                skill: picked.skill,
                args: picked.args,
                homeId: picked.homeId,
                gate: picked.gate,
                projectScoped: picked.projectScoped,
              });
            },
          });
          put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'api-key') {
          if (ov.step === 'choose') {
            const items = [
              { value: '0', label: `Paste Sandbox API key (${SECRET_MASK})` },
              { value: '1', label: `Open Dashboard API keys (${DASHBOARD_API_KEYS_URL})` },
              { value: '2', label: 'Plan without credentials' },
            ];
            if (ov.notice) put(frame, inner, 0, ov.notice, styles.badge('paper', bg));
            const topOffset = ov.notice ? 2 : 0;
            StraddleListbox(frame, { x: inner.x, y: inner.y + topOffset, columns: inner.columns, rows: Math.max(3, inner.rows - topOffset - 2) }, {
              id: 'api-key-choose',
              typeahead: false,
              items,
              highlighted: String(ov.choice),
              value: String(ov.choice),
              onHighlight: v => { ov.choice = Number(v); },
              onValueChange: v => {
                const c = Number(v);
                if (c === 0) {
                  secretKeyDraft = '';
                  ov.error = undefined;
                  ov.step = 'paste';
                  pendingModalFocus = 'secret-api-key';
                  notifyRedraw();
                } else if (c === 1) {
                  const ok = launchDashboard(DASHBOARD_API_KEYS_URL);
                  ov.notice = ok
                    ? `Opened ${DASHBOARD_API_KEYS_URL}.`
                    : `Open ${DASHBOARD_API_KEYS_URL} in your browser.`;
                  notifyRedraw();
                } else {
                  keyConnected = false;
                  closeModal();
                  showToast('Plan without credentials', 'warning');
                }
              },
            });
            put(frame, inner, inner.rows - 1, 'Enter Choose   Esc Cancel', styles.panelMuted);
            return;
          }
          if (ov.step === 'paste') {
            put(frame, inner, 0, `Sandbox API key (${dashboardApiKeysGuidance('sandbox')})`, styles.panelMuted);
            StraddleInput(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: 1 }, {
              id: 'secret-api-key',
              secret: true,
              value: secretKeyDraft,
              placeholder: 'Paste or type Sandbox key…',
              mono,
              onValueChange: v => {
                secretKeyDraft = v;
                ov.error = undefined;
              },
              onKey: k => {
                if (k.event === 'press' && k.ctrl && k.base === 'u') {
                  secretKeyDraft = '';
                  ov.error = undefined;
                  return true;
                }
                return false;
              },
              onSubmit: v => {
                const cleaned = v.replace(/[\r\n\t\s]+/g, '');
                secretKeyDraft = cleaned;
                if (!cleaned) {
                  ov.error = 'Paste or enter a Sandbox API key first.';
                  notifyRedraw();
                  return;
                }
                ov.error = undefined;
                ov.choice = 0;
                ov.step = 'confirm-verify';
                pendingModalFocus = 'api-key-verify-confirm';
                notifyRedraw();
              },
            });
            if (ov.error) put(frame, inner, 4, ov.error, styles.badge('danger', bg));
            put(frame, inner, inner.rows - 1, 'Ctrl+U Clear   Enter Review   Esc Back', styles.panelMuted);
            return;
          }
          if (ov.step === 'confirm-verify') {
            put(frame, inner, 0, `${SECRET_MASK}  Sandbox key`, styles.badge('paper', bg));
            put(frame, inner, 1, 'Read-only check against sandbox.straddle.com (nothing saved yet).', styles.panelMuted);
            const items = [
              { value: '0', label: 'Cancel (default)' },
              { value: '1', label: 'Verify access at sandbox.straddle.com' },
              { value: '2', label: 'Change key' },
            ];
            StraddleListbox(frame, { x: inner.x, y: inner.y + 3, columns: inner.columns, rows: 3 }, {
              id: 'api-key-verify-confirm',
              typeahead: false,
              items,
              highlighted: String(ov.choice),
              value: String(ov.choice),
              onHighlight: v => { ov.choice = Number(v); },
              onValueChange: v => {
                const c = Number(v);
                if (c === 0) { closeModal(); return; }
                if (c === 2) { secretKeyDraft = ''; ov.step = 'paste'; pendingModalFocus = 'secret-api-key'; notifyRedraw(); return; }
                startVerifySandboxKey(ov);
              },
            });
            return;
          }
          if (ov.step === 'verifying') {
            put(frame, inner, 0, 'Checking Sandbox access…', styles.badge('paper', bg));
            put(frame, inner, 2, 'Read only · sandbox.straddle.com', styles.panelMuted);
            put(frame, inner, inner.rows - 1, 'Esc Cancel', styles.panelMuted);
            return;
          }
          if (ov.step === 'verify-failed') {
            put(frame, inner, 0, 'Sandbox · Not verified', styles.badge('danger', bg));
            if (ov.error) put(frame, inner, 1, ov.error, styles.panelMuted);
            const items = [
              { value: '0', label: 'Cancel (default)' },
              { value: '1', label: 'Retry verification' },
              { value: '2', label: 'Change key' },
              { value: '3', label: 'Open Dashboard API keys' },
            ];
            StraddleListbox(frame, { x: inner.x, y: inner.y + 3, columns: inner.columns, rows: Math.max(3, inner.rows - 4) }, {
              id: 'api-key-retry',
              typeahead: false,
              items,
              highlighted: String(ov.choice),
              value: String(ov.choice),
              onHighlight: v => { ov.choice = Number(v); },
              onValueChange: v => {
                const c = Number(v);
                if (c === 0) { closeModal(); return; }
                if (c === 1) { startVerifySandboxKey(ov); return; }
                if (c === 2) { secretKeyDraft = ''; ov.step = 'paste'; pendingModalFocus = 'secret-api-key'; notifyRedraw(); return; }
                const ok = launchDashboard(DASHBOARD_API_KEYS_URL);
                ov.error = ok ? `Opened ${DASHBOARD_API_KEYS_URL}.` : `Open ${DASHBOARD_API_KEYS_URL} manually.`;
                notifyRedraw();
              },
            });
            return;
          }
          // confirm-save (Cancel-default: Return without saving is index 0)
          put(frame, inner, 0, `Sandbox verified · ${ov.access ?? 'Connected'}`, styles.badge('success', bg));
          put(frame, inner, 1, ov.saveReason ?? 'Save this Sandbox key for the Straddle CLI? Production stays untouched.', styles.panelMuted);
          const saveItems = [
            { value: '0', label: 'Return without saving (default)' },
            ...(ov.saveFn ? [{ value: '1', label: 'Save for Straddle CLI (set-token --stdin)' }] : []),
          ];
          StraddleListbox(frame, { x: inner.x, y: inner.y + 3, columns: inner.columns, rows: 3 }, {
            id: 'api-key-save-confirm',
            typeahead: false,
            items: saveItems,
            highlighted: String(ov.choice),
            value: String(ov.choice),
            onHighlight: v => { ov.choice = Number(v); },
            onValueChange: v => {
              if (Number(v) === 1 && ov.saveFn) {
                const savedOk = ov.saveFn();
                closeModal();
                showToast(savedOk ? 'Saved Sandbox key for Straddle CLI' : 'Could not save Sandbox key', savedOk ? 'success' : 'warning');
                return;
              }
              closeModal();
              showToast(`Sandbox verified (${ov.access ?? 'ok'}) · not saved`, 'success');
            },
          });
          return;
        }

        if (ov.kind === 'launch') {
          const actRows = 2;
          const actY = Math.max(2, inner.rows - actRows);
          const agName = resolveActiveClient() ? CLIENT_LABEL[resolveActiveClient()!] : 'Coding agent';
          kv(frame, inner, 0, 'Agent', `${agName} · ${environment.toUpperCase()}`, bg, mono, styles.badge(environment === 'production' ? 'warning' : 'paper', bg));
          if (actY > 2) kv(frame, inner, 1, 'Skill', ov.request.skill, bg, mono);
          let row = 2;
          if (actY > 4) {
            kv(frame, inner, row++, 'Stop gate', ov.request.gate, bg, mono, styles.badge('warning', bg));
          }
          if (row + 2 < actY) {
            row += 1;
            put(frame, inner, row++, 'COMMAND SHAPE', mono ? { bold: true } : { fg: PALETTE.label, bg, bold: true });
            for (const ln of wrap(ov.cmdPreview, Math.max(10, inner.columns)).slice(0, Math.max(1, actY - row))) {
              put(frame, inner, row++, ln, styles.badge('violet', bg));
            }
          }
          const items = [
            { value: '0', label: 'Cancel (default)' },
            { value: '1', label: `Launch ${agName}` },
          ];
          StraddleListbox(frame, { x: inner.x, y: inner.y + actY, columns: inner.columns, rows: actRows }, {
            id: 'launch-confirm-list',
            typeahead: false,
            items,
            highlighted: String(ov.choice),
            value: String(ov.choice),
            onHighlight: v => { ov.choice = Number(v) as 0 | 1; },
            onValueChange: v => {
              if (Number(v) === 0) { closeModal(); return; }
              const req = ov.request;
              if (req.projectScoped && !inspectedRepo) {
                modal = { kind: 'inspect-confirm', targetDir: opts.cwd, dest: 'draft', choice: 0 };
                notifyRedraw();
                return;
              }
              const args = buildCommandArgsForRun(req);
              const project = req.projectScoped ? inspectedRepo?.root : undefined;
              closeModal();
              if (hooks.onRequestRun) {
                hooks.onRequestRun({ args, project });
              } else {
                void opts.run(args, project);
              }
            },
          });
          return;
        }

        if (ov.kind === 'live-id') {
          put(frame, inner, 0, `Enter the ${environment} ${ov.targetKind} ID:`, styles.panelMuted);
          StraddleInput(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: 1 }, {
            id: 'live-id-input',
            value: ov.value,
            placeholder: ov.targetKind === 'charge' ? 'chg_...' : 'payout_...',
            mono,
            onValueChange: v => { ov.value = v; ov.error = undefined; },
            onSubmit: () => {
              const trimmed = ov.value.trim();
              if (!trimmed || !/^[\w-]+$/.test(trimmed)) {
                ov.error = `Enter a valid ${ov.targetKind} ID.`;
                notifyRedraw();
                return;
              }
              livePaymentId = trimmed;
              const live = buildLiveCli();
              modal = { kind: 'live-read', cmd: live.cmd, args: live.args, choice: 0 };
              notifyRedraw();
            },
          });
          if (ov.error) put(frame, inner, 4, ov.error, styles.badge('danger', bg));
          put(frame, inner, inner.rows - 1, 'Enter Preview read   Esc Cancel', styles.panelMuted);
          return;
        }

        if (ov.kind === 'live-read') {
          const actY = Math.max(3, inner.rows - 2);
          wrap(ov.cmd, Math.max(10, inner.columns)).slice(0, 2).forEach((ln, i) => {
            if (i < actY - 1) put(frame, inner, i, ln, styles.badge('paper', bg));
          });
          if (actY > 3) kv(frame, inner, 3, 'Host', environment === 'production' ? 'production.straddle.com' : 'sandbox.straddle.com', bg, mono);
          const items = [
            { value: '0', label: 'Cancel (default)' },
            { value: '1', label: `Run live read in ${environment === 'production' ? 'PRODUCTION' : 'Sandbox'}` },
          ];
          StraddleListbox(frame, { x: inner.x, y: inner.y + actY, columns: inner.columns, rows: 2 }, {
            id: 'live-read-confirm',
            typeahead: false,
            items,
            highlighted: String(ov.choice),
            value: String(ov.choice),
            onHighlight: v => { ov.choice = Number(v) as 0 | 1; },
            onValueChange: v => {
              if (Number(v) === 0) { closeModal(); return; }
              const runArgs = [...ov.args];
              closeModal();
              if (hooks.onRequestRun) {
                hooks.onRequestRun({ args: runArgs });
              } else {
                void opts.run(runArgs);
              }
            },
          });
          return;
        }

        if (ov.kind === 'own-words') {
          put(frame, inner, 0, 'Describe the payment outcome in one line (<= 280 chars):', styles.panelMuted);
          StraddleInput(frame, { x: inner.x, y: inner.y + 2, columns: inner.columns, rows: 1 }, {
            id: 'own-words-input',
            value: ov.value,
            placeholder: 'payment fails after I ship',
            mono,
            onValueChange: v => { ov.value = v.slice(0, MAX_OWN_WORDS + 1); ov.error = undefined; },
            onSubmit: () => {
              const trimmed = ov.value.trim();
              if (!trimmed) { ov.error = 'Enter a short outcome description.'; notifyRedraw(); return; }
              if (trimmed.length > MAX_OWN_WORDS) { ov.error = `Max ${MAX_OWN_WORDS} characters.`; notifyRedraw(); return; }
              if (looksPrivate(trimmed)) { ov.error = HOME_PRIVATE_WARNING; notifyRedraw(); return; }
              ownWordsDraft = trimmed;
              closeModal();
              requestLaunch({
                title: 'Sandbox Outcome (custom)',
                skill: 'straddle-test',
                args: ['test'],
                homeId: 'test',
                gate: `Writes ${EXPERIMENTS_FILE} · required test evidence untouched`,
                projectScoped: true,
              });
            },
          });
          if (ov.error) put(frame, inner, 4, ov.error, styles.badge('danger', bg));
          put(frame, inner, inner.rows - 1, 'Enter Continue   Esc Cancel', styles.panelMuted);
          return;
        }

        // dashboard-webhooks
        const guidance = wrap(dashboardWebhooksGuidance('selected', 'configure'), Math.max(10, inner.columns)).slice(0, 3);
        guidance.forEach((ln, i) => put(frame, inner, i, ln, styles.panel));
        if (ov.notice) put(frame, inner, 4, ov.notice, styles.badge('paper', bg));
        const items = [
          { value: '0', label: 'Back (default)' },
          { value: '1', label: `Open ${DASHBOARD_WEBHOOKS_URL}` },
        ];
        StraddleListbox(frame, { x: inner.x, y: inner.y + Math.max(4, inner.rows - 2), columns: inner.columns, rows: 2 }, {
          id: 'dashboard-webhooks-list',
          typeahead: false,
          items,
          highlighted: String(ov.choice),
          value: String(ov.choice),
          onHighlight: v => { ov.choice = Number(v) as 0 | 1; },
          onValueChange: v => {
            if (Number(v) === 0) { closeModal(); return; }
            const ok = launchDashboard(DASHBOARD_WEBHOOKS_URL);
            ov.notice = ok
              ? `Opened ${DASHBOARD_WEBHOOKS_URL} in your browser.`
              : `Could not open a browser automatically. Open ${DASHBOARD_WEBHOOKS_URL} manually.`;
            notifyRedraw();
          },
        });
      },
    });

    if (pendingModalFocus) {
      const target = pendingModalFocus;
      pendingModalFocus = undefined;
      frame.focus(target);
    }
  };

  // ---------- MAIN VIEW & KEYS ----------

  const currentScope = (): string => {
    if (activeTab === 'Investigate') return `inv-${invSub}`;
    return activeTab.toLowerCase();
  };

  const isInspectorOpenFor = (columns: number): boolean => {
    const diffActive = activeTab === 'Workspace' && opts.workspaceTab.isDiffMode();
    if (diffActive) return false;
    if (columns < INSPECTOR_INLINE_MIN_COLUMNS) return narrowInspectorOpen;
    return activeTab === 'Home' ? homeWideInspectorOpen : wideInspectorOpen;
  };

  const view = (frame: Frame) => {
    lastFrame = frame;
    const mono = monoEnv || isMonoFrame(frame);
    const host = buildWorkspaceHost(mono);
    const effectiveInspectorOpen = isInspectorOpenFor(frame.rect.columns);

    const contextLeft = inspectedRepo
      ? (frame.rect.columns >= 96 ? `F2 ./${inspectedRepo.name} · ${inspectedRepo.stack}` : `F2 ./${inspectedRepo.name}`)
      : (frame.rect.columns >= 96 ? 'F2 Select folder (not inspected)' : 'F2 Select folder');
    const keyTag = environment === 'production'
      ? 'K Sandbox only'
      : keyConnected ? `K ${SECRET_MASK}` : 'K Add key';
    const contextRight = frame.rect.columns >= 96
      ? `F5 ${activeClientLabel()}  ·  ${keyTag}`
      : `F5 ${activeClientLabel()}`;

    const footerEntries: readonly KeyHelpEntry[] | undefined = activeTab === 'Workspace'
      ? opts.workspaceTab.getFooterEntries(host)
      : undefined;
    const wsHint = activeTab === 'Workspace' ? opts.workspaceTab.getFooterRightHint() : undefined;
    const rightHint = wsHint?.text ?? (activeTab === 'Home' ? 'Esc Exit' : 'Esc Home');
    const rightHintTone = wsHint?.tone;

    renderShellLayout(frame, {
      activeTab,
      tabs: SHELL_TABS,
      onTabChange: next => {
        interacted = true;
        switchTab(next);
      },
      brand: 'Straddle Wizard',
      topRightHint: frame.rect.columns >= 96 ? '[/] Tabs  Ctrl+P  F1' : 'Ctrl+P',
      contextLeft,
      contextRight,
      environment,
      mono,
      keymap: activeTab === 'Workspace' ? undefined : WORKBENCH_KEYMAP,
      scope: activeTab === 'Workspace' ? undefined : currentScope(),
      footerEntries,
      rightHint,
      rightHintTone,
      toast: toastState,
      dialogOpen: Boolean(modal),
      focus,
      inspector: {
        open: effectiveInspectorOpen,
        title: inspectorTitle(host),
        onClose: () => {
          if (frame.rect.columns < INSPECTOR_INLINE_MIN_COLUMNS) {
            narrowInspectorOpen = false;
          } else if (activeTab === 'Home') {
            homeWideInspectorOpen = false;
          } else {
            wideInspectorOpen = false;
          }
          focus.restore(defaultFocusForTab(activeTab, homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
          notifyRedraw();
        },
        render(inspectorRect) {
          renderInspectorBody(frame, inspectorRect, host, mono);
        },
      },
      renderBody(bodyRect) {
        if (activeTab === 'Home') renderHomeBody(frame, bodyRect, mono);
        else if (activeTab === 'Workspace') opts.workspaceTab.renderBody(frame, bodyRect, host);
        else if (activeTab === 'Investigate') renderInvestigateBody(frame, bodyRect, mono);
        else renderSetupBody(frame, bodyRect, mono);
      },
      renderDialog(screenRect) {
        renderModal(frame, screenRect, mono);
      },
    });
  };

  const keys = (key: Key, frame: Frame): boolean => {
    if (!isFreshKey(key)) return false;

    // Keep open modals and narrow Inspector overlay focus-trapped so underlying shortcuts never leak.
    if (modal) return true;
    if (isInspectorOpenFor(frame.rect.columns) && frame.rect.columns < INSPECTOR_INLINE_MIN_COLUMNS) {
      if (key.name === 'escape' || key.name === 'f7') {
        narrowInspectorOpen = false;
        focus.restore(defaultFocusForTab(activeTab, homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
        notifyRedraw();
      }
      return true;
    }

    interacted = true;
    toastState = undefined;
    const mono = monoEnv || isMonoFrame(frame);
    const inTextField = frame.focused.endsWith('/field');

    // Global function/control chords work everywhere when no modal is open.
    if (key.ctrl && (key.base === 'p' || key.base === 'k')) {
      openModal({ kind: 'commands', query: '', idx: 0 });
      return true;
    }
    if (key.name === 'f1') { openModal({ kind: 'keys' }); return true; }
    if (key.name === 'f2') {
      openModal({ kind: 'project-picker', mode: 'menu', idx: 0, pathValue: inspectedRepo?.root ?? opts.cwd });
      return true;
    }
    if (key.name === 'f4') { openAskModal(); return true; }
    if (key.name === 'f5') { openAgentPickerModal(); return true; }
    if (key.name === 'f10') {
      openModal({ kind: 'env-picker', idx: environment === 'production' ? 1 : 0 });
      return true;
    }

    if (key.name === 'escape') {
      if (activeTab === 'Workspace') {
        if (opts.workspaceTab.getSubTab() === 'draft' && opts.workspaceTab.isDraftDirty()) {
          if (opts.workspaceTab.revertDraft()) {
            showToast('Draft edits reverted', 'success');
            return true;
          }
        }
        if (opts.workspaceTab.handleKey(key, frame, buildWorkspaceHost(mono))) return true;
        switchTab('Home');
        return true;
      }
      if (activeTab !== 'Home') {
        switchTab('Home');
        return true;
      }
      hooks.onExit?.();
      return true;
    }

    if (activeTab === 'Workspace') {
      const host = buildWorkspaceHost(mono);
      if (opts.workspaceTab.handleKey(key, frame, host)) return true;
    }

    if (!inTextField && noModifiers(key) && key.name === 'char' && key.text) {
      const ch = key.text.toLowerCase();
      if (ch === 'k') { openCredentialsModal(); return true; }
      if (ch === '?') { openAskModal(); return true; }
      if (ch === 'p' && activeTab === 'Home') { openModal({ kind: 'privacy' }); return true; }
    }

    if (activeTab === 'Home') {
      const items = buildHomeRows();
      if (key.name === 'left' || key.name === 'right') {
        homeFocus = 'hero';
        heroCard = heroCard === 0 ? 1 : 0;
        focus.request(heroCard === 0 ? 'home-hero-build' : 'home-hero-quickstart');
        return true;
      }
      if (key.name === 'down') {
        if (homeFocus === 'hero') {
          homeFocus = 'menu';
          homeMenuIdx = 0;
          focus.request('home-list');
        } else {
          homeMenuIdx = Math.min(items.length - 1, homeMenuIdx + 1);
        }
        return true;
      }
      if (key.name === 'up') {
        if (homeFocus === 'menu') {
          if (homeMenuIdx === 0) {
            homeFocus = 'hero';
            focus.request(heroCard === 0 ? 'home-hero-build' : 'home-hero-quickstart');
          } else {
            homeMenuIdx -= 1;
          }
        }
        return true;
      }
      if (key.name === 'tab') {
        homeFocus = homeFocus === 'hero' ? 'menu' : 'hero';
        focus.request(homeFocus === 'menu' ? 'home-list' : (heroCard === 0 ? 'home-hero-build' : 'home-hero-quickstart'));
        return true;
      }
      if (noModifiers(key) && key.name === 'char' && key.text) {
        const ch = key.text.toLowerCase();
        if (ch === '1' || ch === 'd') { openWorkspaceEntry('draft'); return true; }
        if (ch === '2') { openWorkspaceEntry('quickstart'); return true; }
        const matched = items.find(it => it.key.toLowerCase() === ch);
        if (matched) {
          executeHomeRow(matched);
          return true;
        }
      }
      if (isEnter(key)) {
        if (homeFocus === 'menu') {
          const item = items[homeMenuIdx];
          if (item) executeHomeRow(item);
          return true;
        }
        openWorkspaceEntry(heroCard === 0 ? 'draft' : 'quickstart');
        return true;
      }
    }

    if (activeTab === 'Investigate') {
      const subs: readonly InvestigateSubTab[] = ['playbooks', 'live', 'outcomes'];
      if (noModifiers(key) && key.name === 'char' && key.text) {
        const ch = key.text.toLowerCase();
        if (ch === 's') {
          invSub = subs[(subs.indexOf(invSub) + 1) % subs.length]!;
          focus.request(defaultFocusForTab('Investigate', homeFocus, heroCard, invSub, opts.workspaceTab, Boolean(inspectedRepo)));
          return true;
        }
        if (invSub === 'live') {
          if (ch === 'r') {
            if ((liveTargetIdx === 0 || liveTargetIdx === 1) && !livePaymentId.trim()) {
              openModal({ kind: 'live-id', targetKind: liveTargetIdx === 0 ? 'charge' : 'payout', value: livePaymentId });
              return true;
            }
            const live = buildLiveCli();
            openModal({ kind: 'live-read', cmd: live.cmd, args: live.args, choice: 0 });
            return true;
          }
          if (ch === 't') { liveTypeIdx = (liveTypeIdx + 1) % (investigationChoices['payment-type'].length + 1); return true; }
          if (ch === 'f') { liveStatusIdx = (liveStatusIdx + 1) % (investigationChoices['payment-status'].length + 1); return true; }
          if (ch === 'l') { liveLimitIdx = (liveLimitIdx + 1) % LIMIT_STEPS.length; return true; }
        }
        if (invSub === 'outcomes' && ch === 'w') {
          openModal({ kind: 'own-words', value: ownWordsDraft });
          return true;
        }
      }
    }

    return false;
  };

  const toggleInspector = (frame: Frame) => {
    if (modal) return;
    const diffActive = activeTab === 'Workspace' && opts.workspaceTab.isDiffMode();
    if (diffActive) {
      showToast('Exit Diff mode (D) to open Inspector', 'warning');
      return;
    }
    if (frame.rect.columns < INSPECTOR_INLINE_MIN_COLUMNS) {
      narrowInspectorOpen = !narrowInspectorOpen;
    } else if (activeTab === 'Home') {
      homeWideInspectorOpen = !homeWideInspectorOpen;
    } else {
      wideInspectorOpen = !wideInspectorOpen;
    }
    notifyRedraw();
  };

  const shellOptions = (): AppOptions => createShellOptions({
    view,
    keys,
    tabs: SHELL_TABS,
    getActiveTab: () => activeTab,
    setActiveTab: next => {
      interacted = true;
      switchTab(next);
    },
    onToggleInspector: toggleInspector,
    onExit: hooks.onExit,
    mono: monoEnv,
    input: opts.input,
    output: opts.output,
  });

  const refreshAfterRun = () => {
    if (!sessionOnlyAgent) savedAgent = loadAgentPreference(opts.env);
    if (inspectedRepo) {
      try {
        inspectedRepo = opts.inspectRepo(inspectedRepo.root, opts.env);
      } catch {
        // Keep last valid snapshot if the directory was removed externally.
      }
    }
    syncWorkspaceState();
    startAgentDetection();
  };

  const dispose = () => {
    detectionAbort.abort();
    askAbort?.abort();
    verifyAbort?.abort();
    secretKeyDraft = '';
  };

  startAgentDetection();

  return {
    shellOptions,
    view,
    keys,
    getActiveTab: () => activeTab,
    setActiveTab: switchTab,
    getEnvironment: () => environment,
    getInspectedRepo: () => inspectedRepo,
    getActiveClient: resolveActiveClient,
    getAskDraft: () => askDraft,
    isModalOpen: () => Boolean(modal),
    getModalKind: () => modal?.kind ?? null,
    inspectDirectory,
    refreshAfterRun,
    dispose,
  };
}

function cleanPathLabel(path: string): string {
  return sanitizeOneLine(path);
}

export async function runWorkbenchTui(opts: WorkbenchRunOptions): Promise<number> {
  let exitRequested = false;
  let pendingRun: WorkbenchPendingRun | undefined;
  let currentApp: ReturnType<typeof runApp> | undefined;
  const takePendingRun = (): WorkbenchPendingRun | undefined => {
    const next = pendingRun;
    pendingRun = undefined;
    return next;
  };

  const controller = createWorkbenchController(opts, {
    onExit: () => {
      exitRequested = true;
      currentApp?.stop();
    },
    onRequestRun: req => {
      pendingRun = req;
      currentApp?.stop();
    },
    onRedraw: () => {
      currentApp?.redraw();
    },
  });

  const wasRaw = Boolean(opts.input?.isRaw);
  try {
    while (!exitRequested) {
      pendingRun = undefined;
      const app = runApp(controller.shellOptions());
      currentApp = app;
      await app.done();
      currentApp = undefined;
      process.exitCode = undefined;

      const req = takePendingRun();
      if (req) {
        await opts.run([...req.args], req.project);
        controller.refreshAfterRun();
        continue;
      }
      if (!exitRequested) break;
    }
    return 0;
  } finally {
    controller.dispose();
    if (wasRaw) opts.input?.setRawMode?.(true);
  }
}
