import { inset, text, truncate, widthOf, type Frame, type Key, type KeyHelpEntry, type Rect } from 'tui';
import { CLIENT_LABEL, CLIENT_NAMES, type ClientName } from '../clients.ts';
import { draftInspectorTitle, renderDraftInspector } from '../draft-inspector.ts';
import {
  fields, initialDraftAnswers, IntegrationDraft, labels, names,
  type AgentChoice, type Answers, type Field,
} from '../integration-draft.ts';
import { drawButtons, drawInspectorFacts, drawViewDialog, pressViewKey, type InteractiveView } from '../interactive-host.ts';
import type { OutcomeSubmitPayload, QuickstartSubmitPayload } from '../interactive-models.ts';
import { createOutcomesView, type OutcomesStage, type OutcomesViewContext } from '../outcomes-tui.ts';
import type { WizardEnvironment } from '../programs.ts';
import { createQuickstartView, type QuickstartViewContext } from '../quickstart-tui.ts';
import { CHOICE_VALUES, type Mode, type Receipt } from '../receipt.ts';
import { computeRevisionImpact } from '../revision.ts';
import type { ApprovedPlans, OutcomeCatalog } from '../test-scenarios.ts';
import { buildChain, drawObjectChain, type ChainNode } from '../tui-renderers.ts';
import { hint, StraddleButton, StraddleListbox, StraddleTabs, type ShellFocusController, type ShellToast } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import type { DraftViewState } from '../workspace-screen.ts';
import type { FilesViewContext, FilesViewController, WorkbenchRepoSnapshot, WorkspaceSubTab } from './types.ts';

export interface DraftLaunchPayload {
  readonly clientOverride?: ClientName | null;
  readonly modeOverride?: Mode;
}

export interface WorkspaceViewContext {
  readonly snapshot: WorkbenchRepoSnapshot | null;
  // Where Quickstart starts from until a project is inspected.
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly environment: WizardEnvironment;
  readonly activeAgent: ClientName | null;
  readonly mono: boolean;
  readonly focus: ShellFocusController;
  readonly outcomeCatalog?: OutcomeCatalog;
  readonly approvedPlans?: ApprovedPlans;
  readonly onRequestInspect: (targetTab?: WorkspaceSubTab) => void;
  readonly onLaunchIntegration: (payload: DraftLaunchPayload) => void;
  readonly onLaunchQuickstart: (payload?: QuickstartSubmitPayload) => void;
  // Already approved in the view. Without a payload, the guided Test asks for everything.
  readonly onLaunchOutcomes: (payload?: OutcomeSubmitPayload) => void;
  readonly onRequireSandbox: (taskLabel: string, proceed: () => void) => void;
  readonly onOpenPrivacy: () => void;
  readonly onRequestAddCapability: () => void;
  readonly onDiffModeChange: (active: boolean) => void;
  readonly onToast: (toast: ShellToast) => void;
}

export interface WorkspaceViewController {
  subTab(): WorkspaceSubTab;
  setSubTab(next: WorkspaceSubTab): void;
  setSnapshot(snapshot: WorkbenchRepoSnapshot | null, activeAgent: ClientName | null): void;
  setActiveAgent(snapshot: WorkbenchRepoSnapshot, activeAgent: ClientName | null): void;
  isDirtyDraft(): boolean;
  isDiffMode(): boolean;
  inspectorTitle(snapshot: WorkbenchRepoSnapshot | null): string;
  focusTarget(): string;
  // The keys of the open sub-tab that do something now, for the footer.
  footerEntries(ctx: WorkspaceViewContext): readonly KeyHelpEntry[];
  // Where Esc goes inside the tab, when it does not leave it.
  escapeLabel(): string | undefined;
  render(frame: Frame, rect: Rect, ctx: WorkspaceViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: WorkspaceViewContext): void;
  dialogOpen(): boolean;
  // Drawn by the shell after its own layers, so the dialog keeps every key.
  renderDialog(frame: Frame, bounds: Rect, ctx: WorkspaceViewContext): void;
  handleKey(key: Key, frame: Frame, ctx: WorkspaceViewContext): boolean;
}

const SUB_TABS: readonly { readonly value: WorkspaceSubTab; readonly label: string }[] = [
  { value: 'draft', label: 'Draft' },
  { value: 'files', label: 'Files' },
  { value: 'quickstart', label: 'Quickstart' },
  { value: 'outcomes', label: 'Outcomes' },
];
const SUB_TAB_COLUMNS = SUB_TABS.reduce((sum, { label }) => sum + widthOf(label) + 2, 0);
const AGENT_OPTIONS: readonly AgentChoice[] = [...CLIENT_NAMES, 'existing'];
const DELIVERY_OPTIONS = CHOICE_VALUES.notificationPath.filter(v => v !== 'not decided');
const MODE_OPTIONS: readonly Mode[] = ['manual', 'auto'];

const SUB_TAB = hint('S', 'Sub-tab');
const INSPECTOR = hint('F7', 'Inspector');
const KEYS = hint('?', 'Keys');
const QUICKSTART_KEYS = [hint('enter', 'Next'), hint('L', 'Start'), hint('W', 'Recipient'), SUB_TAB, INSPECTOR];
const QUICKSTART_TYPING_KEYS = [hint('enter', 'Next'), hint('Tab', 'Next field'), INSPECTOR, hint('F1', 'Keys')];
const OUTCOMES_KEYS: Readonly<Record<OutcomesStage, readonly KeyHelpEntry[]>> = {
  launch: [hint('L', 'Launch'), SUB_TAB, KEYS],
  browse: [SUB_TAB, INSPECTOR, KEYS],
  ready: [hint('enter', 'Try'), hint('R', 'Required'), hint('W', 'Own words'), SUB_TAB, INSPECTOR],
};
const DRAFT_KEYS = [hint('enter', 'Change'), hint('←→', 'Node'), SUB_TAB, INSPECTOR, KEYS];
const UNINSPECTED_KEYS = [SUB_TAB, KEYS];

const INSPECT = 'workspace-inspect-btn';
const INSPECT_LABEL = 'F2 Inspect project';
const EDITED = 'Edited';
// The answers, a gap and the launch button.
const DRAFT_MIN_ROWS = fields.length + 2;

function topologyRows(rows: number, nodes: readonly ChainNode[]): number {
  const most = rows - DRAFT_MIN_ROWS;
  if (most >= 10) return Math.min(most, nodes.some(n => n.id === 'payout') && nodes.some(n => n.id === 'charge') ? 14 : 10);
  if (most >= 5) return Math.min(most, 7);
  return rows >= 11 ? 3 : 0;
}

function draftClient(saved: Receipt | null, activeAgent: ClientName | null): AgentChoice | undefined {
  return saved?.client === null && saved.mode === 'manual' ? 'existing' : saved?.client ?? activeAgent ?? undefined;
}

function receiptContextFor(snapshot: WorkbenchRepoSnapshot): Receipt['context'] {
  const saved = snapshot.receipt?.context;
  return {
    language: saved?.language.source === 'developer' ? saved.language : { value: snapshot.facts.language.value, source: 'detected' },
    framework: saved?.framework.source === 'developer' ? saved.framework : { value: snapshot.facts.framework.value, source: 'detected' },
    choices: saved?.choices ?? null,
    sdkSource: saved?.sdkSource,
    straddleSdk: snapshot.facts.straddleSdk,
    straddleUsage: snapshot.usage,
  };
}

function fieldOptions(field: Field): readonly Answers[Field][] {
  switch (field) {
    case 'products': return CHOICE_VALUES.products;
    case 'integrationType': return CHOICE_VALUES.integrationType;
    case 'sdk': return CHOICE_VALUES.sdk;
    case 'notificationPath': return DELIVERY_OPTIONS;
    case 'client': return AGENT_OPTIONS;
    case 'mode': return MODE_OPTIONS;
  }
}

function draftLaunchLabel({ answers: { client, mode }, dirty }: IntegrationDraft, columns: number): string {
  const scope = ' · agent + handoff only';
  if (mode === 'manual') return dirty ? `L Prepare${scope}` : 'L Prepare handoff';
  const launch = `L Launch ${client && client !== 'existing' ? CLIENT_LABEL[client] : 'Agent'}`;
  if (!dirty) return launch;
  return widthOf(launch + scope) + 4 <= columns ? launch + scope : `L Launch${scope}`;
}

// ---------- Sub-tabs that are views of their own ----------

interface HostedView {
  readonly title: string;
  // Until a project is inspected, the tab shows the same prompt as Draft and Files.
  readonly needsProject: boolean;
  readonly focusTarget: () => string;
  readonly footerEntries: (ctx: WorkspaceViewContext) => readonly KeyHelpEntry[];
  readonly render: (frame: Frame, rect: Rect, ctx: WorkspaceViewContext) => void;
  readonly renderInspector: (frame: Frame, rect: Rect, ctx: WorkspaceViewContext) => void;
  readonly dialogOpen: () => boolean;
  readonly renderDialog: (frame: Frame, bounds: Rect, ctx: WorkspaceViewContext) => void;
  readonly press: (key: Key, ctx: WorkspaceViewContext) => boolean;
}

function hostView<C>(
  { title, needsProject, footerEntries }: Pick<HostedView, 'title' | 'needsProject' | 'footerEntries'>,
  view: InteractiveView<C>, context: (ctx: WorkspaceViewContext) => C,
): HostedView {
  return {
    title, needsProject, footerEntries, focusTarget: view.focusTarget, dialogOpen: view.dialogOpen,
    render: (frame, rect, ctx) => view.render(frame, rect, context(ctx)),
    renderInspector: (frame, rect, ctx) => view.renderInspector?.(frame, rect, context(ctx)),
    renderDialog: (frame, bounds, ctx) => drawViewDialog(frame, bounds, view, context(ctx), ctx.mono),
    press: (key, ctx) => pressViewKey(view, key, context(ctx)),
  };
}

const quickstartContext = (
  { snapshot, cwd = process.cwd(), env = process.env, environment, mono, onLaunchQuickstart }: WorkspaceViewContext,
): QuickstartViewContext => ({ dir: snapshot?.root ?? cwd, env, environment, mono, onStart: onLaunchQuickstart });

const outcomesContext = (ctx: WorkspaceViewContext): OutcomesViewContext => ({
  mono: ctx.mono, environment: ctx.environment, plans: ctx.approvedPlans, catalog: ctx.outcomeCatalog,
  onSubmit: ctx.onLaunchOutcomes,
  onBlocked: reason => ctx.onToast({ text: reason, tone: 'warning' }),
  requireSandbox: proceed => ctx.onRequireSandbox('Test outcomes', proceed),
});

const filesContext = (ctx: WorkspaceViewContext): FilesViewContext => ({
  snapshot: ctx.snapshot, mono: ctx.mono, focus: ctx.focus,
  onRequestInspect: () => ctx.onRequestInspect('files'),
  onRequestAddCapability: ctx.onRequestAddCapability,
  onDiffModeChange: ctx.onDiffModeChange, onToast: ctx.onToast,
});

// The letter a key types on its own, in lower case.
const letterOf = (key: Key) => key.ctrl || key.alt || key.name !== 'char' ? '' : key.text.toLowerCase();

export function createWorkspaceViewController(filesView: FilesViewController, launcher: ClientName | null): WorkspaceViewController {
  let sub: WorkspaceSubTab = 'draft';
  let snapshotRoot: string | null = null;
  let draft: IntegrationDraft | null = null;
  let pendingRevision = false;
  let highlightedField: Field = 'products';
  let selectedNodeIndex = 0;
  const quickstart = createQuickstartView();
  const outcomes = createOutcomesView();
  const views: Partial<Record<WorkspaceSubTab, HostedView>> = {
    quickstart: hostView({
      title: 'Quickstart', needsProject: false, footerEntries: () => quickstart.typing() ? QUICKSTART_TYPING_KEYS : QUICKSTART_KEYS,
    }, quickstart, quickstartContext),
    outcomes: hostView({
      title: 'Outcomes', needsProject: true, footerEntries: ctx => OUTCOMES_KEYS[outcomes.stage(outcomesContext(ctx))],
    }, outcomes, outcomesContext),
  };
  const openView = (): HostedView | undefined => {
    const view = views[sub];
    return view?.needsProject && !draft ? undefined : view;
  };

  const buildDraftView = (snapshot: WorkbenchRepoSnapshot): { draftView: DraftViewState; nodes: ChainNode[]; selectedNode: ChainNode | undefined } | null => {
    if (!draft) return null;
    const context = receiptContextFor(snapshot);
    const impact = computeRevisionImpact({
      initial: draft.initialSnapshot(context.language.value, context.framework.value),
      current: draft.snapshot(context.language.value, context.framework.value),
      context,
      delivery: snapshot.delivery,
      planLog: snapshot.planLog,
      planApproved: snapshot.approvedPlanHash !== null,
      pendingRevision,
    });
    const model = draft.answers.integrationType ?? 'direct';
    const products = draft.answers.products ?? 'charges';
    const nodes = buildChain(model, products, snapshot.usage);
    if (selectedNodeIndex >= nodes.length) selectedNodeIndex = Math.max(0, nodes.length - 1);
    return {
      draftView: { model, products, usage: snapshot.usage, impact, planLog: snapshot.planLog, dirty: draft.dirty },
      nodes,
      selectedNode: nodes[selectedNodeIndex],
    };
  };

  const applyFieldValue = (field: Field, value: Answers[Field], activeAgent: ClientName | null) => {
    if (!draft) return;
    if (field === 'client') {
      const next = value as AgentChoice;
      draft.chooseAgent(next);
      if (next !== 'existing' && !draft.answers.mode) draft.answers.mode = launcher ? 'manual' : 'auto';
      return;
    }
    const idx = fieldOptions(field).indexOf(value);
    if (idx < 0) return;
    draft.choose(field as Exclude<Field, 'client'>, idx);
    if (field === 'mode' && value === 'auto' && activeAgent && !draft.answers.client) draft.answers.client = activeAgent;
  };

  const cycleField = (field: Field, activeAgent: ClientName | null) => {
    if (!draft) return;
    const opts = fieldOptions(field);
    const nextIdx = (opts.indexOf(draft.answers[field] as never) + 1) % opts.length;
    applyFieldValue(field, opts[nextIdx]!, activeAgent);
  };

  const cycleSubTab = () => {
    const idx = SUB_TABS.findIndex(item => item.value === sub);
    sub = SUB_TABS[(idx + 1) % SUB_TABS.length]!.value;
  };

  const setSnapshot = (snapshot: WorkbenchRepoSnapshot | null, activeAgent: ClientName | null) => {
    filesView.resetForSnapshot(snapshot);
    if (!snapshot) {
      snapshotRoot = null;
      draft = null;
      selectedNodeIndex = 0;
      return;
    }
    let preservedEdits: { -readonly [K in keyof Answers]?: Answers[K] } | null = null;
    if (snapshotRoot === snapshot.root && draft && draft.dirty) {
      const oldInitial = draft.initialSnapshot(snapshot.facts.language.value, snapshot.facts.framework.value);
      preservedEdits = {};
      for (const key of fields) {
        const sourceChanged = key === 'sdk' && draft.sdkSource !== oldInitial.sdkSource;
        if ((sourceChanged || draft.answers[key] !== oldInitial.answers[key]) && draft.answers[key] !== undefined) {
          (preservedEdits as Record<Field, Answers[Field]>)[key] = draft.answers[key]!;
        }
      }
    } else if (snapshotRoot !== snapshot.root) {
      selectedNodeIndex = 0;
    }
    snapshotRoot = snapshot.root;
    const saved = snapshot.receipt;
    const initial = initialDraftAnswers(
      receiptContextFor(snapshot), snapshot.planLog, snapshot.delivery, snapshot.approvedPlanHash, saved?.context.planRevisionFor,
    );
    pendingRevision = initial.pendingRevision;
    draft = new IntegrationDraft({
      ...initial.answers,
      products: initial.answers.products ?? 'charges',
      integrationType: initial.answers.integrationType ?? 'direct',
      client: draftClient(saved, activeAgent),
      mode: saved?.mode ?? (launcher ? 'manual' : undefined),
    }, { ...initial.options, fixedBaseline: true });
    if (preservedEdits) {
      for (const key of fields) {
        const value = preservedEdits[key];
        if (value !== undefined) applyFieldValue(key, value, activeAgent);
      }
    }
  };

  const launchIntegration = (ctx: WorkspaceViewContext) => {
    if (!ctx.snapshot || !draft) { ctx.onRequestInspect('draft'); return; }
    const { client, mode } = draft.answers;
    ctx.onLaunchIntegration({ clientOverride: client === 'existing' ? null : client, modeOverride: mode });
  };

  const drawInspectPrompt = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext) => {
    const columns = Math.min(widthOf(INSPECT_LABEL) + 4, rect.columns);
    const button = { x: rect.x + Math.floor((rect.columns - columns) / 2), y: rect.y + Math.floor((rect.rows - 1) / 2), columns, rows: 1 };
    StraddleButton(frame, button, {
      id: INSPECT, label: INSPECT_LABEL, primary: true, autoFocus: true, mono: ctx.mono, onPress: () => ctx.onRequestInspect(sub),
    });
  };

  const drawAnswers = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext, { facts }: WorkbenchRepoSnapshot, current: IntegrationDraft) => {
    const baseline = current.initialSnapshot(facts.language.value, facts.framework.value).answers;
    const label = rect.columns >= 60 ? 22 : 19;
    const room = rect.columns - label - 2;
    const editedAt = Math.min(30, room - EDITED.length);
    StraddleListbox(frame, rect, {
      id: 'workspace-draft-answers', label: 'Integration draft', value: '', highlighted: highlightedField, autoFocus: true,
      items: fields.map((field, index) => {
        const answer = current.answers[field];
        const name = answer ? names[answer] : 'Choose';
        const value = answer === baseline[field] ? truncate(name, room) : `${truncate(name, editedAt - 1).padEnd(editedAt)}${EDITED}`;
        return { value: field, label: `${index + 1} ${labels[field]}`.padEnd(label) + value };
      }),
      onHighlight: next => { highlightedField = next as Field; },
      onValueChange: next => { highlightedField = next as Field; cycleField(highlightedField, ctx.activeAgent); },
    });
  };

  const drawDraft = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext, snapshot: WorkbenchRepoSnapshot, current: IntegrationDraft) => {
    const { nodes, selectedNode } = buildDraftView(snapshot)!;
    const bottom = rect.y + rect.rows;
    const chain = topologyRows(rect.rows, nodes);
    let { y } = rect;
    if (chain) {
      drawObjectChain(frame, { ...rect, rows: chain }, nodes, selectedNode?.id, ctx.mono);
      y += chain + (rect.rows - chain > DRAFT_MIN_ROWS ? 1 : 0);
    }

    const answers = Math.max(1, Math.min(fields.length, bottom - y - 1));
    drawAnswers(frame, { ...rect, y, rows: answers }, ctx, snapshot, current);
    drawButtons(frame, { ...rect, y: Math.min(bottom - 1, y + answers + 1), rows: 1 }, ctx.mono, [{
      id: 'workspace-draft-launch', primary: true, onPress: () => launchIntegration(ctx),
      label: draftLaunchLabel(current, rect.columns),
    }]);
  };

  const drawBody = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext) => {
    const view = openView();
    if (view) view.render(frame, rect, ctx);
    else if (!ctx.snapshot || !draft) drawInspectPrompt(frame, rect, ctx);
    else if (sub === 'files') filesView.render(frame, rect, filesContext(ctx));
    else drawDraft(frame, rect, ctx, ctx.snapshot, draft);
  };

  const stepNode = (snapshot: WorkbenchRepoSnapshot, step: 1 | -1): boolean => {
    const count = buildDraftView(snapshot)?.nodes.length ?? 0;
    if (count) selectedNodeIndex = (selectedNodeIndex + step + count) % count;
    return count > 0;
  };

  const pressDraftLetter = (letter: string, ctx: WorkspaceViewContext): boolean => {
    if (/^[1-6]$/.test(letter)) {
      highlightedField = fields[Number(letter) - 1]!;
      cycleField(highlightedField, ctx.activeAgent);
    } else if (letter === 'l') launchIntegration(ctx);
    else if (letter === 'p') ctx.onOpenPrivacy();
    else return false;
    return true;
  };

  const handleDraftKey = (key: Key, ctx: WorkspaceViewContext): boolean => {
    if (!ctx.snapshot || !draft) return false;
    if (key.name === 'left') return stepNode(ctx.snapshot, -1);
    if (key.name === 'right') return stepNode(ctx.snapshot, 1);
    if (key.name !== 'escape') return pressDraftLetter(letterOf(key), ctx);
    if (!draft.dirty) return false;
    draft.revert(receiptContextFor(ctx.snapshot), undefined);
    ctx.onToast({ text: 'Reverted draft edits to baseline', tone: 'warning' });
    return true;
  };

  const handleSubTabKey = (key: Key, frame: Frame, ctx: WorkspaceViewContext): boolean => {
    const view = openView();
    if (view) return view.press(key, ctx);
    return sub === 'files' ? filesView.handleKey(key, frame, filesContext(ctx)) : handleDraftKey(key, ctx);
  };

  return {
    subTab: () => sub,
    setSubTab(next) { sub = next; },
    setSnapshot,
    setActiveAgent(snapshot, activeAgent) {
      draft?.setDefaultAgent(draftClient(snapshot.receipt, activeAgent));
    },
    isDirtyDraft: () => Boolean(sub === 'draft' && draft?.dirty),
    isDiffMode: () => sub === 'files' && filesView.isDiffMode(),
    inspectorTitle(snapshot) {
      const view = views[sub];
      if (view) return `Inspector · ${view.title}`;
      if (sub === 'files') return filesView.inspectorTitle(snapshot);
      const built = snapshot ? buildDraftView(snapshot) : null;
      return built ? draftInspectorTitle(built.draftView, built.selectedNode) : 'Inspector · Draft';
    },
    focusTarget() {
      const view = openView();
      if (view) return view.focusTarget();
      if (!draft) return INSPECT;
      return sub === 'draft' ? 'workspace-draft-answers' : 'workbench-files-tree';
    },
    footerEntries(ctx) {
      const view = openView();
      if (view) return view.footerEntries(ctx);
      if (!draft) return UNINSPECTED_KEYS;
      return sub === 'draft' ? DRAFT_KEYS : filesView.footerEntries();
    },
    escapeLabel: () => sub === 'files' ? filesView.escapeLabel() : undefined,

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      let y = inner.y;

      StraddleTabs(frame, { x: inner.x, y, columns: inner.columns, rows: 1 }, {
        id: 'workspace-sub-tabs', items: SUB_TABS, value: sub, onValueChange: value => { sub = value as WorkspaceSubTab; },
      });
      if (sub === 'draft' && draft?.dirty && inner.columns > SUB_TAB_COLUMNS + EDITED.length) {
        text(frame, inner.x + inner.columns - EDITED.length, y, EDITED, createStraddleStyles(ctx.mono).badge('warning', PALETTE.canvas), inner);
      }
      y += inner.rows >= 10 ? 2 : 1;
      drawBody(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(1, inner.y + inner.rows - y) }, ctx);
    },

    renderInspector(frame, rect, ctx) {
      const view = openView();
      if (view) { view.renderInspector(frame, rect, ctx); return; }
      if (sub === 'files') { filesView.renderInspector(frame, rect, ctx.snapshot, ctx.mono); return; }
      const built = ctx.snapshot ? buildDraftView(ctx.snapshot) : null;
      if (!built) {
        drawInspectorFacts(frame, rect, 'draft', [{ label: 'Project', text: 'None' }], ctx.mono);
        return;
      }
      renderDraftInspector(frame, rect, built.draftView, { mono: ctx.mono, selectedNode: built.selectedNode });
    },

    dialogOpen: () => openView()?.dialogOpen() ?? false,
    renderDialog: (frame, bounds, ctx) => openView()?.renderDialog(frame, bounds, ctx),

    handleKey(key, frame, ctx) {
      if (key.event !== 'press') return false;
      if (handleSubTabKey(key, frame, ctx)) return true;
      if (letterOf(key) !== 's' || (sub === 'files' && filesView.isDiffMode())) return false;
      cycleSubTab();
      return true;
    },
  };
}
