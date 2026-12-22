import { statSync } from 'node:fs';
import { text, truncate, wrap, type Frame, type Rect } from 'tui';
import type { AgentReadiness } from '../agent-choice.ts';
import { CLIENT_LABEL, CLIENT_NAMES, MCP_CLIENT_LABEL, type ClientName, type McpClientName } from '../clients.ts';
import { wizardCommandPrefix } from '../command.ts';
import { agentCapabilitiesHint, resolveDirectoryPath } from '../home.ts';
import { PRODUCTION_WARNING_COPY, REVIEW_SKILL, type WizardEnvironment } from '../programs.ts';
import { REVIEW_REPORT } from '../review.ts';
import { privacyLines } from '../revision.ts';
import { StraddleButton, StraddleDialog, StraddleInput, StraddleListbox, StraddleScrollArea } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import { renderAskModal, type AskModalRuntime, type AskModalState } from './modal-ask.ts';
import { renderPaletteModal, type PaletteEntry, type PaletteModalState } from './modal-palette.ts';
import { renderSandboxKeyModal, type SandboxKeyModalRuntime, type SandboxKeyModalState } from './modal-sandbox-key.ts';
import type { WorkbenchLaunchRequest, WorkbenchRepoSnapshot, WorkspaceSubTab } from './types.ts';

export interface PickerItem {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
}

export type ModalState =
  | { readonly kind: 'none' }
  | PaletteModalState
  | AskModalState
  | SandboxKeyModalState
  | { readonly kind: 'keys' }
  | { readonly kind: 'privacy' }
  | {
    readonly kind: 'inspect';
    path: string;
    editingPath: boolean;
    pathInput: string;
    error?: string;
    selectedIndex: number;
    readonly pendingTab?: WorkspaceSubTab;
    pendingLaunch?: WorkbenchLaunchRequest;
  }
  | { readonly kind: 'agent'; readonly autoPrompt: boolean; selectedIndex: number }
  | { readonly kind: 'env'; selectedIndex: number }
  | { readonly kind: 'sandbox-switch'; readonly taskLabel: string; selectedIndex: number; readonly onConfirm: () => void }
  | { readonly kind: 'picker'; readonly title: string; readonly subtitle: string; readonly items: readonly PickerItem[]; selectedIndex: number; readonly onPick: (id: string) => void }
  | { readonly kind: 'review-base'; baseRef: string; error?: string; readonly dir?: string }
  | { readonly kind: 'client-pick'; readonly title: string; readonly clients: readonly McpClientName[]; selectedIndex: number; readonly onPick: (client: McpClientName) => void }
  | { readonly kind: 'launch'; readonly request: WorkbenchLaunchRequest; selectedIndex: number }
  | { readonly kind: 'notice'; readonly title: string; readonly lines: readonly string[] };

export interface ModalRenderRuntime extends AskModalRuntime, SandboxKeyModalRuntime {
  readonly entries: readonly PaletteEntry[];
  readonly onPaletteDispatch: (id: string) => void;
  readonly cwd: string;
  readonly snapshot: WorkbenchRepoSnapshot | null;
  readonly environment: WizardEnvironment;
  readonly activeAgent: ClientName | null;
  readonly onInspectDirectory: (dir: string, pendingTab?: WorkspaceSubTab, pendingLaunch?: WorkbenchLaunchRequest) => void;
  readonly onClearProject: () => void;
  readonly onSelectAgent: (name: ClientName) => void;
  readonly onDismissAgentAutoPrompt: () => void;
  readonly onSelectEnvironment: (env: WizardEnvironment) => void;
  readonly onSubmitReviewBase: (baseRef: string, dir?: string) => void;
  readonly onApproveLaunch: (request: WorkbenchLaunchRequest) => void;
}

const KEY_HELP_LINES: readonly string[] = [
  'Navigation',
  '  [ / ]          Switch top tabs (Home, Workspace, Investigate, Setup)',
  '  S              Cycle sub-tabs inside Workspace or Investigate',
  '  Tab / Arrows   Move focus and navigate lists or tables',
  '  Esc            Close modal, revert dirty Draft, or return Home',
  '',
  'Global Shortcuts',
  '  Ctrl+P / K     Command palette (fuzzy action search)',
  '  F1 / ?         Keyboard shortcuts',
  '  F2             Select or inspect project directory',
  '  F4             Ask Public Docs',
  '  F5             Change coding agent',
  '  F7             Toggle Inspector pane / narrow Inspector modal',
  '  F10            Switch environment (Sandbox / Production)',
  '  P              Privacy and data',
  '  Ctrl+C         Exit Straddle Wizard cleanly',
];

function renderLinesDialog(frame: Frame, bounds: Rect, id: string, title: string, lines: readonly string[], mono: boolean, onClose: () => void) {
  StraddleDialog(frame, bounds, {
    id, title, open: true,
    width: Math.min(76, bounds.columns),
    height: Math.min(20, bounds.rows),
    mono,
    onOpenChange: open => { if (!open) onClose(); },
    renderContent: inner => {
      const wrapped = lines.flatMap(l => (l ? wrap(sanitizeOneLine(l), Math.max(10, inner.columns)) : ['']));
      const scrollRows = Math.max(1, inner.rows - (inner.rows >= 4 ? 2 : 0));
      StraddleScrollArea(frame, { ...inner, rows: scrollRows }, { id: `${id}-scroll`, label: title, lines: wrapped, autoFocus: true });
      if (inner.rows >= 4) {
        StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: Math.min(14, inner.columns), rows: 1 }, {
          id: `${id}-close`, label: 'Close', primary: true, mono, onPress: onClose,
        });
      }
    },
  });
}

function renderInspectModal(frame: Frame, bounds: Rect, state: Extract<ModalState, { kind: 'inspect' }>, rt: ModalRenderRuntime) {
  const styles = createStraddleStyles(rt.mono);
  StraddleDialog(frame, bounds, {
    id: 'modal-inspect',
    title: state.editingPath ? 'Choose project directory' : 'Inspect this project?',
    open: true,
    width: Math.min(74, bounds.columns),
    height: Math.min(14, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => { if (!open) rt.onClose(); },
    renderContent: inner => {
      if (inner.rows < 2) return;
      if (state.editingPath) {
        let y = inner.y;
        if (inner.rows >= 4) text(frame, inner.x, y++, truncate(`Current: ${rt.cwd}`, inner.columns), styles.panelMuted, inner);
        StraddleInput(frame, { x: inner.x, y: y++, columns: inner.columns, rows: 1 }, {
          id: 'modal-inspect-path',
          label: 'Project directory',
          value: state.pathInput,
          placeholder: 'Enter path to a project directory…',
          autoFocus: true,
          mono: rt.mono,
          onValueChange: value => { state.pathInput = value; state.error = undefined; },
          onSubmit: value => {
            const candidate = resolveDirectoryPath(rt.cwd, value);
            let isDir = false;
            try { isDir = Boolean(statSync(candidate, { throwIfNoEntry: false })?.isDirectory()); } catch { isDir = false; }
            if (!isDir) {
              state.error = `Not an accessible directory: ${sanitizeOneLine(candidate)}`;
              return;
            }
            state.path = candidate;
            state.pathInput = candidate;
            state.editingPath = false;
            state.error = undefined;
            state.selectedIndex = 0;
            if (state.pendingLaunch) state.pendingLaunch = { ...state.pendingLaunch, dir: candidate };
          },
        });
        if (state.error && y < inner.y + inner.rows) {
          text(frame, inner.x, y, truncate(state.error, inner.columns), styles.badge('warning', PALETTE.card), inner);
        }
        return;
      }

      let y = inner.y;
      text(frame, inner.x, y++, truncate(state.path, inner.columns), styles.heading, inner);
      if (state.error && y < inner.y + inner.rows - 2) {
        text(frame, inner.x, y++, truncate(state.error, inner.columns), styles.badge('warning', PALETTE.card), inner);
      } else if (y < inner.y + inner.rows - 3) {
        text(frame, inner.x, y++, truncate('Reads manifests and non-sensitive source files locally. No edits.', inner.columns), styles.panelMuted, inner);
      }
      const items = [
        { value: 'inspect', label: 'Inspect this directory' },
        { value: 'change', label: 'Choose another directory…' },
        ...(rt.snapshot ? [{ value: 'clear', label: 'Clear selected project' }] : []),
        { value: 'cancel', label: 'Cancel' },
      ];
      StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
        id: 'modal-inspect-list',
        label: 'Inspect options',
        items,
        value: '',
        highlighted: items[state.selectedIndex]?.value ?? 'inspect',
        autoFocus: true,
        onHighlight: value => { state.selectedIndex = Math.max(0, items.findIndex(i => i.value === value)); },
        onValueChange: value => {
          if (value === 'cancel') { rt.onClose(); return; }
          if (value === 'clear') { rt.onClearProject(); return; }
          if (value === 'change') { state.editingPath = true; state.pathInput = state.path; state.error = undefined; return; }
          let isDir = false;
          try { isDir = Boolean(statSync(state.path, { throwIfNoEntry: false })?.isDirectory()); } catch { isDir = false; }
          if (!isDir) { state.error = `Not an accessible directory: ${sanitizeOneLine(state.path)}`; return; }
          const launch = state.pendingLaunch ? { ...state.pendingLaunch, dir: state.path } : undefined;
          rt.onInspectDirectory(state.path, state.pendingTab, launch);
        },
      });
    },
  });
}

function renderAgentModal(frame: Frame, bounds: Rect, state: Extract<ModalState, { kind: 'agent' }>, rt: ModalRenderRuntime) {
  const styles = createStraddleStyles(rt.mono);
  const byName = new Map<ClientName, AgentReadiness>((rt.readiness ?? []).map(r => [r.name, r]));
  const ordered = state.autoPrompt ? CLIENT_NAMES.filter(name => byName.get(name)?.ready) : CLIENT_NAMES;
  const items = ordered.map(name => {
    const entry = byName.get(name);
    const ready = Boolean(entry?.ready);
    const status = rt.readiness === null ? 'Checking…' : ready ? (name === rt.activeAgent ? 'Active' : 'Ready') : 'Not ready';
    const hint = agentCapabilitiesHint(name, ready, entry?.reason);
    return { value: name, label: `${CLIENT_LABEL[name]} [${status}] · ${hint}` };
  });

  StraddleDialog(frame, bounds, {
    id: 'modal-agent',
    title: 'Choose your coding agent',
    open: true,
    width: Math.min(78, bounds.columns),
    height: Math.min(16, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => {
      if (!open) {
        if (state.autoPrompt) rt.onDismissAgentAutoPrompt();
        rt.onClose();
      }
    },
    renderContent: inner => {
      let y = inner.y;
      if (inner.rows >= 6) {
        text(frame, inner.x, y++, truncate('Wizard remembers your choice for Ask, Plan, Integrate, Test, and Review where supported.', inner.columns), styles.panelMuted, inner);
      }
      StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
        id: 'modal-agent-list',
        label: 'Coding agents',
        items,
        value: '',
        highlighted: items[state.selectedIndex]?.value ?? items[0]!.value,
        autoFocus: true,
        onHighlight: value => { state.selectedIndex = Math.max(0, items.findIndex(i => i.value === value)); },
        onValueChange: value => rt.onSelectAgent(value as ClientName),
      });
    },
  });
}

function renderLaunchModal(frame: Frame, bounds: Rect, state: Extract<ModalState, { kind: 'launch' }>, rt: ModalRenderRuntime) {
  const styles = createStraddleStyles(rt.mono);
  const req = state.request;
  const cmdLine = `${wizardCommandPrefix({ env: rt.opts.env })} ${req.args.join(' ')}`;
  const items = [
    { value: 'cancel', label: 'Cancel' },
    { value: 'approve', label: req.approveLabel ?? 'Launch' },
  ];
  StraddleDialog(frame, bounds, {
    id: 'modal-launch',
    title: req.title,
    open: true,
    width: Math.min(78, bounds.columns),
    height: Math.min(18, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => { if (!open) rt.onClose(); },
    renderContent: inner => {
      const lines = [
        `Command: ${cmdLine}`,
        ...(req.dir ? [`Project: ${req.dir}`] : []),
        ...(req.skillName ? [`Skill: ${req.skillName}`] : []),
        ...req.gateLines,
      ].flatMap(line => wrap(sanitizeOneLine(line), inner.columns - 1));
      const infoRows = inner.rows - 3;
      const listY = inner.y + Math.min(lines.length, infoRows) + 1;
      StraddleListbox(frame, { x: inner.x, y: listY, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - listY) }, {
        id: 'modal-launch-choice',
        label: 'Confirm launch',
        items,
        value: '',
        highlighted: items[state.selectedIndex]?.value ?? 'cancel',
        autoFocus: true,
        onHighlight: value => { state.selectedIndex = value === 'approve' ? 1 : 0; },
        onValueChange: value => {
          if (value === 'approve') rt.onApproveLaunch(req);
          else rt.onClose();
        },
      });
      if (lines.length > infoRows) {
        StraddleScrollArea(frame, { ...inner, rows: infoRows }, {
          id: 'modal-launch-details', label: 'Launch details', lines,
        });
      } else {
        lines.forEach((line, i) => text(frame, inner.x, inner.y + i, line, i === 0 ? styles.heading : styles.panelMuted, inner));
      }
    },
  });
}

export function renderWorkbenchModal(frame: Frame, bounds: Rect, state: ModalState, rt: ModalRenderRuntime): void {
  if (state.kind === 'none') return;
  const styles = createStraddleStyles(rt.mono);

  switch (state.kind) {
    case 'palette':
      renderPaletteModal(frame, bounds, state, {
        entries: rt.entries, mono: rt.mono, onClose: rt.onClose, onDispatch: rt.onPaletteDispatch,
      });
      return;
    case 'ask':
      renderAskModal(frame, bounds, state, rt);
      return;
    case 'sandbox-key':
      renderSandboxKeyModal(frame, bounds, state, rt);
      return;
    case 'keys':
      renderLinesDialog(frame, bounds, 'modal-keys', 'Keyboard Shortcuts', KEY_HELP_LINES, rt.mono, rt.onClose);
      return;
    case 'privacy':
      renderLinesDialog(frame, bounds, 'modal-privacy', 'Privacy and Data', privacyLines(rt.snapshot?.facts), rt.mono, rt.onClose);
      return;
    case 'notice':
      renderLinesDialog(frame, bounds, 'modal-notice', state.title, state.lines, rt.mono, rt.onClose);
      return;
    case 'inspect':
      renderInspectModal(frame, bounds, state, rt);
      return;
    case 'agent':
      renderAgentModal(frame, bounds, state, rt);
      return;
    case 'launch':
      renderLaunchModal(frame, bounds, state, rt);
      return;
    case 'env': {
      const items = [
        { value: 'sandbox', label: `Sandbox${rt.environment === 'sandbox' ? ' [Active]' : ''} · Test data, full build & test flows` },
        { value: 'production', label: `Production${rt.environment === 'production' ? ' [Active]' : ''} · Live account, read-only` },
      ];
      StraddleDialog(frame, bounds, {
        id: 'modal-env', title: 'Switch environment (this session only)', open: true,
        width: Math.min(76, bounds.columns), height: Math.min(13, bounds.rows), mono: rt.mono,
        onOpenChange: open => { if (!open) rt.onClose(); },
        renderContent: inner => {
          let y = inner.y;
          for (const w of wrap(PRODUCTION_WARNING_COPY, inner.columns)) {
            if (y >= inner.y + inner.rows - 3) break;
            text(frame, inner.x, y++, w, styles.badge('warning', PALETTE.card), inner);
          }
          StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
            id: 'modal-env-list', label: 'Environment', items, value: '',
            highlighted: items[state.selectedIndex]?.value ?? 'sandbox', autoFocus: true,
            onHighlight: value => { state.selectedIndex = value === 'production' ? 1 : 0; },
            onValueChange: value => rt.onSelectEnvironment(value as WizardEnvironment),
          });
        },
      });
      return;
    }
    case 'sandbox-switch': {
      const items = [
        { value: 'cancel', label: 'Cancel (stay in Production)' },
        { value: 'switch', label: 'Switch to Sandbox and continue' },
      ];
      StraddleDialog(frame, bounds, {
        id: 'modal-sandbox-switch', title: `${state.taskLabel} requires Sandbox`, open: true,
        width: Math.min(76, bounds.columns), height: Math.min(13, bounds.rows), mono: rt.mono,
        onOpenChange: open => { if (!open) rt.onClose(); },
        renderContent: inner => {
          let y = inner.y;
          for (const w of wrap(PRODUCTION_WARNING_COPY, inner.columns)) {
            if (y >= inner.y + inner.rows - 3) break;
            text(frame, inner.x, y++, w, styles.badge('warning', PALETTE.card), inner);
          }
          StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
            id: 'modal-sandbox-switch-list', label: 'Switch to Sandbox?', items, value: '',
            highlighted: items[state.selectedIndex]?.value ?? 'cancel', autoFocus: true,
            onHighlight: value => { state.selectedIndex = value === 'switch' ? 1 : 0; },
            onValueChange: value => { if (value === 'switch') state.onConfirm(); else rt.onClose(); },
          });
        },
      });
      return;
    }
    case 'picker': {
      const items = state.items.map(item => ({
        value: item.id,
        label: item.hint ? `${item.label} · ${item.hint}` : item.label,
      }));
      StraddleDialog(frame, bounds, {
        id: 'modal-picker', title: state.title, open: true,
        width: Math.min(76, bounds.columns), height: Math.min(16, bounds.rows), mono: rt.mono,
        onOpenChange: open => { if (!open) rt.onClose(); },
        renderContent: inner => {
          let y = inner.y;
          if (state.subtitle && inner.rows >= 5) {
            for (const line of wrap(state.subtitle, inner.columns).slice(0, inner.rows - 2)) {
              text(frame, inner.x, y++, line, styles.panelMuted, inner);
            }
          }
          StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
            id: 'modal-picker-list', label: state.title, items, value: '',
            highlighted: items[state.selectedIndex]?.value ?? items[0]!.value, autoFocus: true,
            onHighlight: value => { state.selectedIndex = Math.max(0, items.findIndex(i => i.value === value)); },
            onValueChange: value => state.onPick(value),
          });
        },
      });
      return;
    }
    case 'review-base': {
      StraddleDialog(frame, bounds, {
        id: 'modal-review-base', title: 'Review payment changes (--base)', open: true,
        width: Math.min(72, bounds.columns), height: Math.min(12, bounds.rows), mono: rt.mono,
        onOpenChange: open => { if (!open) rt.onClose(); },
        renderContent: inner => {
          let y = inner.y;
          if (inner.rows >= 5) {
            text(frame, inner.x, y++, truncate(`Runs ${REVIEW_SKILL} against HEAD and writes ${REVIEW_REPORT}.`, inner.columns), styles.panelMuted, inner);
          }
          StraddleInput(frame, { x: inner.x, y: y++, columns: inner.columns, rows: 1 }, {
            id: 'modal-review-base-input', label: 'Git base ref', value: state.baseRef, placeholder: 'HEAD^',
            autoFocus: true, mono: rt.mono,
            onValueChange: value => { state.baseRef = sanitizeOneLine(value); state.error = undefined; },
            onSubmit: value => {
              const raw = value.trim();
              if (raw && (raw.startsWith('-') || /\s/.test(raw))) {
                state.error = 'Git base ref cannot start with "-" or contain spaces.';
                return;
              }
              rt.onSubmitReviewBase(raw || 'HEAD^', state.dir);
            },
          });
          if (state.error && y < inner.y + inner.rows) {
            text(frame, inner.x, y, truncate(state.error, inner.columns), styles.badge('warning', PALETTE.card), inner);
          }
        },
      });
      return;
    }
    case 'client-pick': {
      const items = state.clients.map(c => ({ value: c, label: MCP_CLIENT_LABEL[c] }));
      StraddleDialog(frame, bounds, {
        id: 'modal-client-pick', title: state.title, open: true,
        width: Math.min(58, bounds.columns), height: Math.min(15, bounds.rows), mono: rt.mono,
        onOpenChange: open => { if (!open) rt.onClose(); },
        renderContent: inner => {
          StraddleListbox(frame, inner, {
            id: 'modal-client-pick-list', label: state.title, items, value: '',
            highlighted: items[state.selectedIndex]?.value ?? items[0]!.value, autoFocus: true,
            onHighlight: value => { state.selectedIndex = Math.max(0, items.findIndex(i => i.value === value)); },
            onValueChange: value => state.onPick(value as McpClientName),
          });
        },
      });
    }
  }
}
