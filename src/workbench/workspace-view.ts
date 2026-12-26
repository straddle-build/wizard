import { inset, text, truncate, type Frame, type Key, type KeyHelpEntry, type Rect, type TableColumn } from 'tui';
import { CLIENT_LABEL, CLIENT_NAMES, type ClientName } from '../clients.ts';
import { draftInspectorTitle, renderDraftInspector } from '../draft-inspector.ts';
import {
  fields, initialDraftAnswers, IntegrationDraft, labels, names,
  type AgentChoice, type Answers, type Field,
} from '../integration-draft.ts';
import { pressViewKey } from '../interactive-host.ts';
import type { QuickstartSubmitPayload } from '../interactive-models.ts';
import type { WizardEnvironment } from '../programs.ts';
import { createQuickstartView, type QuickstartViewContext } from '../quickstart-tui.ts';
import { CHOICE_VALUES, type Mode, type Receipt } from '../receipt.ts';
import { computeRevisionImpact } from '../revision.ts';
import { buildChain, drawObjectChain, type ChainNode } from '../tui-renderers.ts';
import { StraddleButton, StraddleTable, StraddleTabs, type ShellFocusController, type ShellToast } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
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
  footerEntries(): readonly KeyHelpEntry[] | undefined;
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

const QUICKSTART_KEYS: readonly KeyHelpEntry[] = [
  { action: 'next', keys: ['enter'], description: 'Next' },
  { action: 'start', keys: ['L'], description: 'Start' },
  { action: 'recipient', keys: ['W'], description: 'Recipient' },
  { action: 'subtab', keys: ['S'], description: 'Sub-tab' },
  { action: 'inspector', keys: ['F7'], description: 'Inspector' },
];
const QUICKSTART_TYPING_KEYS: readonly KeyHelpEntry[] = [
  { action: 'next', keys: ['enter'], description: 'Next' },
  { action: 'field', keys: ['Tab'], description: 'Next field' },
  { action: 'inspector', keys: ['F7'], description: 'Inspector' },
  { action: 'keys', keys: ['F1'], description: 'Keys' },
];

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
      if (sub === 'quickstart') return 'Quickstart';
      const built = snapshot ? buildDraftView(snapshot) : null;
      return built ? draftInspectorTitle(built.draftView, built.selectedNode) : 'Draft Inspector';
    },
    focusTarget() {
      if (sub === 'draft') return draft ? 'workspace-draft-table' : 'workspace-inspect-btn';
      if (sub === 'files') return draft ? 'workbench-files-tree' : 'workbench-files-inspect';
      return quickstart.focusTarget();
    },
    footerEntries: () => sub !== 'quickstart' ? undefined : quickstart.typing() ? QUICKSTART_TYPING_KEYS : QUICKSTART_KEYS,

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const styles = createStraddleStyles(ctx.mono);
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      let y = inner.y;

      StraddleTabs(frame, { x: inner.x, y, columns: inner.columns, rows: 1 }, {
        id: 'workspace-sub-tabs', items: SUB_TABS, value: sub, onValueChange: value => { sub = value as WorkspaceSubTab; },
      });
      y += inner.rows >= 10 ? 2 : 1;
      const bodyRect: Rect = { x: inner.x, y, columns: inner.columns, rows: Math.max(1, inner.y + inner.rows - y) };

      if (sub === 'files') {
        filesView.render(frame, bodyRect, {
          snapshot: ctx.snapshot, mono: ctx.mono, focus: ctx.focus,
          onRequestInspect: () => ctx.onRequestInspect('files'),
          onRequestAddCapability: ctx.onRequestAddCapability,
          onDiffModeChange: ctx.onDiffModeChange, onToast: ctx.onToast,
        });
        return;
      }

      if (sub === 'quickstart') {
        quickstart.render(frame, bodyRect, quickstartContext(ctx));
        return;
      }

      if (!ctx.snapshot || !draft) {
        text(frame, bodyRect.x, bodyRect.y, truncate('Inspect a project to preview integration topology and draft impact', bodyRect.columns), styles.heading, bodyRect);
        if (bodyRect.rows >= 3) text(frame, bodyRect.x, bodyRect.y + 1, truncate('Wizard asks for consent before reading manifests or source files.', bodyRect.columns), styles.muted, bodyRect);
        StraddleButton(frame, { x: bodyRect.x, y: Math.min(bodyRect.y + bodyRect.rows - 1, bodyRect.y + 3), columns: Math.min(28, bodyRect.columns), rows: 1 }, {
          id: 'workspace-inspect-btn', label: 'Inspect project (F2)', primary: true, autoFocus: true, mono: ctx.mono, onPress: () => ctx.onRequestInspect('draft'),
        });
        return;
      }

      const built = buildDraftView(ctx.snapshot);
      if (!built) return;
      const { draftView, nodes, selectedNode } = built;

      let cy = bodyRect.y;
      const minBelow = 9;
      const maxTopo = bodyRect.rows - minBelow;
      const wantsBranch = nodes.some(n => n.id === 'payout') && nodes.some(n => n.id === 'charge');
      const topoRows = maxTopo >= 10 ? Math.min(maxTopo, wantsBranch ? 14 : 10) : maxTopo >= 5 ? Math.min(maxTopo, 7) : bodyRect.rows >= 11 ? 3 : 0;
      if (topoRows >= 3) {
        drawObjectChain(frame, { x: bodyRect.x, y: cy, columns: bodyRect.columns, rows: topoRows }, nodes, selectedNode?.id, ctx.mono);
        cy += topoRows + (bodyRect.rows - topoRows > minBelow ? 1 : 0);
      }
      if (cy < bodyRect.y + bodyRect.rows - 3) {
        const note = draftView.dirty
          ? 'What-if preview (edited · Esc Revert) · ←→ step node · 1–6 edit'
          : 'What-if draft preview · ←→ step node · 1–6 edit · L forwards --client/--mode';
        text(frame, bodyRect.x, cy++, truncate(note, bodyRect.columns), draftView.dirty ? styles.badge('warning', PALETTE.canvas) : styles.label, bodyRect);
      }

      const showButtons = bodyRect.y + bodyRect.rows - cy >= 5;
      const tableRows = Math.max(3, bodyRect.y + bodyRect.rows - cy - (showButtons ? 2 : 0));
      const baseAnswers = draft.initialSnapshot(ctx.snapshot.facts.language.value, ctx.snapshot.facts.framework.value).answers;
      const col1W = bodyRect.columns >= 60 ? 22 : Math.max(12, Math.floor(bodyRect.columns * 0.45));
      const columns: TableColumn[] = [
        { label: 'Field', width: col1W },
        { label: 'Value', width: Math.max(10, bodyRect.columns - col1W - (bodyRect.columns >= 64 ? 14 : 4)) },
        ...(bodyRect.columns >= 64 ? [{ label: 'State', width: 10 }] : []),
      ];
      StraddleTable(frame, { x: bodyRect.x, y: cy, columns: bodyRect.columns, rows: tableRows }, {
        id: 'workspace-draft-table', label: 'Integration draft preview', columns,
        rows: fields.map((field, index) => {
          const current = draft!.answers[field];
          return {
            value: field,
            cells: [`${index + 1} ${labels[field]}`, current ? names[current] : 'Choose', ...(bodyRect.columns >= 64 ? [current !== baseAnswers[field] ? 'Edited' : 'Baseline'] : [])],
          };
        }),
        value: '', highlighted: highlightedField, autoFocus: true,
        onHighlight: value => { highlightedField = value as Field; },
        onValueChange: value => { highlightedField = value as Field; cycleField(highlightedField, ctx.activeAgent); },
      });

      if (showButtons) {
        const btnY = bodyRect.y + bodyRect.rows - 1;
        const { client, mode } = draft.answers;
        const launchLabel = mode === 'manual' ? 'L Prepare handoff' : `L Launch ${client && client !== 'existing' ? CLIENT_LABEL[client] : 'Agent'}`;
        const launchW = Math.min(launchLabel.length + 4, Math.max(14, bodyRect.columns - 14));
        StraddleButton(frame, { x: bodyRect.x, y: btnY, columns: launchW, rows: 1 }, {
          id: 'workspace-draft-launch', label: launchLabel, primary: true, mono: ctx.mono, onPress: () => launchIntegration(ctx),
        });
        const privX = bodyRect.x + launchW + 1;
        if (privX + 10 <= bodyRect.x + bodyRect.columns) {
          StraddleButton(frame, { x: privX, y: btnY, columns: Math.min(14, bodyRect.x + bodyRect.columns - privX), rows: 1 }, {
            id: 'workspace-draft-privacy', label: 'P Privacy', mono: ctx.mono, onPress: () => ctx.onOpenPrivacy(),
          });
        }
      }
    },

    renderInspector(frame, rect, ctx) {
      if (sub === 'files') { filesView.renderInspector(frame, rect, ctx.snapshot, ctx.mono); return; }
      const styles = createStraddleStyles(ctx.mono);
      if (sub === 'quickstart') { quickstart.renderInspector?.(frame, rect, quickstartContext(ctx)); return; }
      const built = ctx.snapshot ? buildDraftView(ctx.snapshot) : null;
      if (!built) {
        text(frame, rect.x, rect.y, truncate('No project inspected', rect.columns), styles.heading, rect);
        if (rect.rows >= 2) text(frame, rect.x, rect.y + 1, truncate('Press F2 to inspect.', rect.columns), styles.panelMuted, rect);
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
