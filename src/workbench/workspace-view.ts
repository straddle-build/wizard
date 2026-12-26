import { inset, text, widthOf, type Frame, type Key, type KeyHelpEntry, type Rect, type TableColumn } from 'tui';
import { CLIENT_LABEL, CLIENT_NAMES, type ClientName } from '../clients.ts';
import { draftInspectorTitle, renderDraftInspector } from '../draft-inspector.ts';
import {
  fields, initialDraftAnswers, IntegrationDraft, labels, names,
  type AgentChoice, type Answers, type Field,
} from '../integration-draft.ts';
import { drawButtons, drawInspectorNotes, drawWrapped, pressViewKey } from '../interactive-host.ts';
import type { QuickstartSubmitPayload } from '../interactive-models.ts';
import type { WizardEnvironment } from '../programs.ts';
import { createQuickstartView, type QuickstartViewContext } from '../quickstart-tui.ts';
import { CHOICE_VALUES, type Mode, type Receipt } from '../receipt.ts';
import { computeRevisionImpact } from '../revision.ts';
import { buildChain, drawObjectChain, type ChainNode } from '../tui-renderers.ts';
import { hint, StraddleButton, StraddleTable, StraddleTabs, type ShellFocusController, type ShellToast } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import type { DraftViewState } from '../workspace-screen.ts';
import type { FilesViewController, WorkbenchRepoSnapshot, WorkspaceSubTab } from './types.ts';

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
  readonly onRequestInspect: (targetTab?: WorkspaceSubTab) => void;
  readonly onLaunchIntegration: (payload: DraftLaunchPayload) => void;
  readonly onLaunchQuickstart: (payload?: QuickstartSubmitPayload) => void;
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
  // The keys of the open sub-tab, for the footer.
  footerEntries(): readonly KeyHelpEntry[];
  // Where Esc goes inside the tab, when it does not leave it.
  escapeLabel(): string | undefined;
  render(frame: Frame, rect: Rect, ctx: WorkspaceViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: WorkspaceViewContext): void;
  handleKey(key: Key, frame: Frame, ctx: WorkspaceViewContext): boolean;
}

const SUB_TABS: readonly { readonly value: WorkspaceSubTab; readonly label: string }[] = [
  { value: 'draft', label: 'Draft' },
  { value: 'files', label: 'Files' },
  { value: 'quickstart', label: 'Quickstart' },
];
const AGENT_OPTIONS: readonly AgentChoice[] = [...CLIENT_NAMES, 'existing'];
const DELIVERY_OPTIONS = CHOICE_VALUES.notificationPath.filter(v => v !== 'not decided');
const MODE_OPTIONS: readonly Mode[] = ['manual', 'auto'];

const QUICKSTART_KEYS = [hint('enter', 'Next'), hint('L', 'Start'), hint('W', 'Recipient'), hint('S', 'Sub-tab'), hint('F7', 'Inspector')];
const QUICKSTART_TYPING_KEYS = [hint('enter', 'Next'), hint('Tab', 'Next field'), hint('F7', 'Inspector'), hint('F1', 'Keys')];
const DRAFT_KEYS = [hint('enter', 'Change'), hint('←→', 'Node'), hint('S', 'Sub-tab'), hint('F7', 'Inspector'), hint('?', 'Keys')];
const UNINSPECTED_KEYS = [hint('enter', 'Inspect'), hint('S', 'Sub-tab'), hint('?', 'Keys')];

const INSPECT = 'workspace-inspect-btn';
const DRAFT_MIN_ROWS = 9;

function topologyRows(rows: number, nodes: readonly ChainNode[]): number {
  const most = rows - DRAFT_MIN_ROWS;
  if (most >= 10) return Math.min(most, nodes.some(n => n.id === 'payout') && nodes.some(n => n.id === 'charge') ? 14 : 10);
  if (most >= 5) return Math.min(most, 7);
  return rows >= 11 ? 3 : 0;
}

function draftNote(dirty: boolean, columns: number): string {
  const note = `What-if draft preview${dirty ? ', edited' : ''}`;
  const full = `${note}. Launch uses only the coding agent and handoff.`;
  return widthOf(full) <= columns ? full : note;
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

export function createWorkspaceViewController(filesView: FilesViewController, launcher: ClientName | null): WorkspaceViewController {
  let sub: WorkspaceSubTab = 'draft';
  let snapshotRoot: string | null = null;
  let draft: IntegrationDraft | null = null;
  let pendingRevision = false;
  let highlightedField: Field = 'products';
  let selectedNodeIndex = 0;
  const quickstart = createQuickstartView();

  const quickstartContext = ({ snapshot, cwd = process.cwd(), env = process.env, environment, activeAgent, mono, onLaunchQuickstart }: WorkspaceViewContext): QuickstartViewContext => ({
    dir: snapshot?.root ?? cwd, env, environment, mono, agentLabel: activeAgent ? CLIENT_LABEL[activeAgent] : undefined, onStart: onLaunchQuickstart,
  });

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
    const styles = createStraddleStyles(ctx.mono);
    const goal = sub === 'files' ? 'Inspect a project to browse its files' : 'Inspect a project to draft its integration';
    text(frame, rect.x, rect.y, goal, styles.heading, rect);
    drawWrapped(frame, { ...rect, y: rect.y + 1, rows: 2 }, 'Wizard asks before it reads manifests or source files.', styles.muted);
    StraddleButton(frame, { ...rect, y: rect.y + Math.min(rect.rows - 1, 4), columns: Math.min(24, rect.columns), rows: 1 }, {
      id: INSPECT, label: 'F2 Inspect a project', primary: true, autoFocus: true, mono: ctx.mono, onPress: () => ctx.onRequestInspect(sub),
    });
  };

  const drawAnswers = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext, { facts }: WorkbenchRepoSnapshot, current: IntegrationDraft) => {
    const baseline = current.initialSnapshot(facts.language.value, facts.framework.value).answers;
    const wide = rect.columns >= 64;
    const label = rect.columns >= 60 ? 22 : Math.max(12, Math.floor(rect.columns * 0.45));
    const columns: TableColumn[] = [
      { label: 'Field', width: label }, { label: 'Value', width: Math.max(10, rect.columns - label - (wide ? 14 : 4)) },
      ...(wide ? [{ label: 'State', width: 10 }] : []),
    ];
    StraddleTable(frame, rect, {
      id: 'workspace-draft-table', label: 'Integration draft preview', columns, value: '', highlighted: highlightedField, autoFocus: true,
      rows: fields.map((field, index) => {
        const answer = current.answers[field];
        const state = answer === baseline[field] ? 'Baseline' : 'Edited';
        return { value: field, cells: [`${index + 1} ${labels[field]}`, answer ? names[answer] : 'Choose', ...(wide ? [state] : [])] };
      }),
      onHighlight: value => { highlightedField = value as Field; },
      onValueChange: value => { highlightedField = value as Field; cycleField(highlightedField, ctx.activeAgent); },
    });
  };

  const drawDraft = (frame: Frame, rect: Rect, ctx: WorkspaceViewContext, snapshot: WorkbenchRepoSnapshot, current: IntegrationDraft) => {
    const { draftView, nodes, selectedNode } = buildDraftView(snapshot)!;
    const styles = createStraddleStyles(ctx.mono);
    const bottom = rect.y + rect.rows;
    const chain = topologyRows(rect.rows, nodes);
    let { y } = rect;
    if (chain) {
      drawObjectChain(frame, { ...rect, rows: chain }, nodes, selectedNode?.id, ctx.mono);
      y += chain + (rect.rows - chain > DRAFT_MIN_ROWS ? 1 : 0);
    }
    text(frame, rect.x, y, draftNote(draftView.dirty, rect.columns), draftView.dirty ? styles.badge('warning', PALETTE.canvas) : styles.label, rect);
    y += 1;

    const buttons = bottom - y >= 5;
    drawAnswers(frame, { ...rect, y, rows: Math.max(3, bottom - y - (buttons ? 2 : 0)) }, ctx, snapshot, current);
    if (!buttons) return;
    const { client, mode } = current.answers;
    drawButtons(frame, { ...rect, y: bottom - 1, rows: 1 }, ctx.mono, [
      {
        id: 'workspace-draft-launch', primary: true, onPress: () => launchIntegration(ctx),
        label: mode === 'manual' ? 'L Prepare handoff' : `L Launch ${client && client !== 'existing' ? CLIENT_LABEL[client] : 'Agent'}`,
      },
      { id: 'workspace-draft-privacy', label: 'P Privacy', onPress: ctx.onOpenPrivacy },
    ]);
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
      if (sub === 'files') return filesView.inspectorTitle(snapshot);
      if (sub === 'quickstart') return 'Inspector · Quickstart';
      const built = snapshot ? buildDraftView(snapshot) : null;
      return built ? draftInspectorTitle(built.draftView, built.selectedNode) : 'Inspector · Draft';
    },
    focusTarget() {
      if (sub === 'quickstart') return quickstart.focusTarget();
      if (!draft) return INSPECT;
      return sub === 'draft' ? 'workspace-draft-table' : 'workbench-files-tree';
    },
    footerEntries() {
      if (sub === 'quickstart') return quickstart.typing() ? QUICKSTART_TYPING_KEYS : QUICKSTART_KEYS;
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
      y += inner.rows >= 10 ? 2 : 1;
      const bodyRect: Rect = { x: inner.x, y, columns: inner.columns, rows: Math.max(1, inner.y + inner.rows - y) };

      if (sub === 'quickstart') quickstart.render(frame, bodyRect, quickstartContext(ctx));
      else if (!ctx.snapshot || !draft) drawInspectPrompt(frame, bodyRect, ctx);
      else if (sub === 'files') {
        filesView.render(frame, bodyRect, {
          snapshot: ctx.snapshot, mono: ctx.mono, focus: ctx.focus,
          onRequestInspect: () => ctx.onRequestInspect('files'),
          onRequestAddCapability: ctx.onRequestAddCapability,
          onDiffModeChange: ctx.onDiffModeChange, onToast: ctx.onToast,
        });
      } else drawDraft(frame, bodyRect, ctx, ctx.snapshot, draft);
    },

    renderInspector(frame, rect, ctx) {
      if (sub === 'files') { filesView.renderInspector(frame, rect, ctx.snapshot, ctx.mono); return; }
      if (sub === 'quickstart') { quickstart.renderInspector?.(frame, rect, quickstartContext(ctx)); return; }
      const built = ctx.snapshot ? buildDraftView(ctx.snapshot) : null;
      if (!built) {
        drawInspectorNotes(frame, rect, 'draft', [{ text: 'No project inspected yet' }, { text: 'F2 inspects a folder.', tone: 'muted' }], createStraddleStyles(ctx.mono));
        return;
      }
      renderDraftInspector(frame, rect, built.draftView, { mono: ctx.mono, selectedNode: built.selectedNode });
    },

    handleKey(key, frame, ctx) {
      if (key.event !== 'press') return false;
      if (sub === 'files') {
        const handled = filesView.handleKey(key, frame, {
          snapshot: ctx.snapshot, mono: ctx.mono, focus: ctx.focus,
          onRequestInspect: () => ctx.onRequestInspect('files'),
          onRequestAddCapability: ctx.onRequestAddCapability,
          onDiffModeChange: ctx.onDiffModeChange, onToast: ctx.onToast,
        });
        if (handled) return true;
        if (!key.ctrl && !key.alt && key.name === 'char' && key.text.toLowerCase() === 's' && !filesView.isDiffMode()) { cycleSubTab(); return true; }
        return false;
      }
      if (sub === 'draft' && ctx.snapshot && draft) {
        if (key.name === 'left' || key.name === 'right') {
          const built = buildDraftView(ctx.snapshot);
          if (built && built.nodes.length > 0) {
            selectedNodeIndex = (selectedNodeIndex + (key.name === 'right' ? 1 : built.nodes.length - 1)) % built.nodes.length;
            return true;
          }
        }
        if (key.name === 'escape' && draft.dirty) {
          draft.revert(receiptContextFor(ctx.snapshot), undefined);
          ctx.onToast({ text: 'Reverted draft edits to baseline', tone: 'warning' });
          return true;
        }
        if (!key.ctrl && !key.alt && key.name === 'char') {
          if (/^[1-6]$/.test(key.text)) { highlightedField = fields[Number(key.text) - 1]!; cycleField(highlightedField, ctx.activeAgent); return true; }
          const ch = key.text.toLowerCase();
          if (ch === 'l') { launchIntegration(ctx); return true; }
          if (ch === 'p') { ctx.onOpenPrivacy(); return true; }
        }
      }
      if (sub === 'quickstart' && pressViewKey(quickstart, key, quickstartContext(ctx))) return true;
      if (!key.ctrl && !key.alt && key.name === 'char' && key.text.toLowerCase() === 's') { cycleSubTab(); return true; }
      return false;
    },
  };
}
