import { statSync } from 'node:fs';
import type { Frame, Rect } from 'tui';
import type { AgentReadiness } from '../agent-choice.ts';
import { CLIENT_LABEL, CLIENT_NAMES, MCP_CLIENT_LABEL, type ClientName, type McpClientName } from '../clients.ts';
import { wizardCommandPrefix } from '../command.ts';
import { agentCapabilitiesHint, resolveDirectoryPath } from '../home.ts';
import { drawChoiceModal, drawModal, fieldDialog } from '../interactive-host.ts';
import { letter, notesDialog, type Note } from '../journey-tui.ts';
import { PRODUCTION_WARNING_COPY, REVIEW_SKILL, type WizardEnvironment } from '../programs.ts';
import { REVIEW_REPORT } from '../review.ts';
import { privacyLines } from '../revision.ts';
import { createStraddleStyles } from '../tui-theme.ts';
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
  | { readonly kind: 'picker'; readonly title: string; readonly subtitle?: string; readonly items: readonly PickerItem[]; selectedIndex: number; readonly onPick: (id: string) => void }
  | { readonly kind: 'review-base'; baseRef: string; error?: string; readonly dir?: string }
  | { readonly kind: 'client-pick'; readonly title: string; readonly clients: readonly McpClientName[]; selectedIndex: number; readonly onPick: (client: McpClientName) => void }
  | { readonly kind: 'launch'; readonly request: WorkbenchLaunchRequest; selectedIndex: number }
  | { readonly kind: 'notice'; readonly title: string; readonly lines: readonly string[] };

type ModalOf<K extends ModalState['kind']> = Extract<ModalState, { kind: K }>;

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

const KEY_HELP: readonly Note[] = [
  { text: 'MOVE', tone: 'paper' },
  { label: '[ or ]', text: 'Switch tabs' },
  { label: 'S', text: 'Switch views inside Workspace or Investigate' },
  { label: 'Tab, ↑↓', text: 'Move between controls, and through lists' },
  { label: 'Esc', text: 'Close a dialog, revert Draft edits, or return Home' },
  { text: '' },
  { text: 'ANYWHERE', tone: 'paper' },
  { label: 'Ctrl+P', text: 'Command palette, also Ctrl+K' },
  { label: 'F1 or ?', text: 'Keyboard shortcuts' },
  { label: 'F2', text: 'Choose and inspect a project' },
  { label: 'F4', text: 'Ask public docs' },
  { label: 'F5', text: 'Change coding agent' },
  { label: 'F7', text: 'Inspector' },
  { label: 'F10', text: 'Switch between Sandbox and Production' },
  { label: 'P', text: 'Privacy and data' },
  { label: 'Ctrl+C', text: 'Exit Wizard' },
];

function drawNotesModal(frame: Frame, bounds: Rect, rt: ModalRenderRuntime, id: string, title: string, notes: readonly Note[], toggle: readonly string[] = []) {
  const styles = createStraddleStyles(rt.mono);
  drawModal(frame, bounds, notesDialog(frame, { id, title, notes, styles, toggle, close: rt.onClose }), rt);
}

const plainNotes = (lines: readonly string[]) => lines.map((line): Note => ({ text: line }));

function isDirectory(path: string): boolean {
  try {
    return Boolean(statSync(path, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

const notDirectory = (path: string) => `Not an accessible directory: ${sanitizeOneLine(path)}`;

function renderDirectoryModal(frame: Frame, bounds: Rect, state: ModalOf<'inspect'>, rt: ModalRenderRuntime) {
  drawModal(frame, bounds, fieldDialog(frame, createStraddleStyles(rt.mono), {
    id: 'modal-inspect', title: 'Choose project directory', lead: `Current: ${rt.cwd}`, problem: state.error, keys: 'Enter Continue   Esc Cancel',
    field: {
      label: 'Project directory', value: state.pathInput, placeholder: 'Path to a project directory',
      onValueChange: value => { state.pathInput = value; state.error = undefined; },
      onSubmit: value => {
        const candidate = resolveDirectoryPath(rt.cwd, value);
        if (!isDirectory(candidate)) {
          state.error = notDirectory(candidate);
          return;
        }
        Object.assign(state, { path: candidate, pathInput: candidate, editingPath: false, error: undefined, selectedIndex: 0 });
        if (state.pendingLaunch) state.pendingLaunch = { ...state.pendingLaunch, dir: candidate };
      },
    },
  }), rt);
}

function renderInspectModal(frame: Frame, bounds: Rect, state: ModalOf<'inspect'>, rt: ModalRenderRuntime) {
  const inspect = () => {
    if (!isDirectory(state.path)) {
      state.error = notDirectory(state.path);
      return;
    }
    rt.onInspectDirectory(state.path, state.pendingTab, state.pendingLaunch && { ...state.pendingLaunch, dir: state.path });
  };
  const change = () => Object.assign(state, { editingPath: true, pathInput: state.path, error: undefined });
  const options = [
    { label: 'Inspect this directory', run: inspect },
    { label: 'Choose another directory…', run: change },
    ...(rt.snapshot ? [{ label: 'Clear selected project', run: rt.onClearProject }] : []),
    { label: 'Cancel', run: rt.onClose },
  ];
  drawChoiceModal(frame, bounds, rt, state, {
    id: 'modal-inspect', title: 'Inspect this project?', options, pick: index => options[index]!.run(),
    body: [
      { text: state.path, tone: 'paper' },
      state.error ? { text: `× ${state.error}`, tone: 'danger' }
        : { text: 'Reads manifests and non-sensitive source files locally. No edits.', tone: 'muted' },
    ],
  });
}

function agentStatus(name: ClientName, entry: AgentReadiness | undefined, rt: ModalRenderRuntime): string {
  if (rt.readiness === null) return 'Checking…';
  if (!entry?.ready) return 'Not ready';
  return name === rt.activeAgent ? 'Active' : 'Ready';
}

const AGENT_COLUMNS = Math.max(...CLIENT_NAMES.map(name => CLIENT_LABEL[name].length)) + 2;

function renderAgentModal(frame: Frame, bounds: Rect, state: ModalOf<'agent'>, rt: ModalRenderRuntime) {
  const byName = new Map(rt.readiness?.map(entry => [entry.name, entry]));
  const names = state.autoPrompt ? CLIENT_NAMES.filter(name => byName.get(name)?.ready) : CLIENT_NAMES;
  const onClose = () => {
    if (state.autoPrompt) rt.onDismissAgentAutoPrompt();
    rt.onClose();
  };
  drawChoiceModal(frame, bounds, { mono: rt.mono, onClose }, state, {
    id: 'modal-agent', title: 'Choose your coding agent', body: [{ text: 'Wizard remembers your choice.', tone: 'muted' }],
    options: names.map(name => {
      const entry = byName.get(name);
      return {
        label: `${CLIENT_LABEL[name].padEnd(AGENT_COLUMNS)}${agentStatus(name, entry, rt)}`,
        hint: agentCapabilitiesHint(name, Boolean(entry?.ready), entry?.reason),
      };
    }),
    pick: index => rt.onSelectAgent(names[index]!),
  });
}

function renderLaunchModal(frame: Frame, bounds: Rect, state: ModalOf<'launch'>, rt: ModalRenderRuntime) {
  const { request } = state;
  drawChoiceModal(frame, bounds, rt, state, {
    id: 'modal-launch', title: request.title,
    body: [
      { label: 'COMMAND', text: `${wizardCommandPrefix({ env: rt.opts.env })} ${request.args.join(' ')}`, tone: 'paper' },
      ...(request.dir ? [{ label: 'PROJECT', text: request.dir }] : []),
      ...(request.skillName ? [{ label: 'SKILL', text: request.skillName }] : []),
      { text: '' }, ...plainNotes(request.gateLines),
    ],
    options: [{ label: 'Cancel' }, { label: request.approveLabel ?? 'Launch' }],
    pick: index => index === 1 ? rt.onApproveLaunch(request) : rt.onClose(),
  });
}

const PRODUCTION_NOTE: readonly Note[] = [{ text: PRODUCTION_WARNING_COPY, tone: 'warning' }];

function renderEnvironmentModal(frame: Frame, bounds: Rect, state: ModalOf<'env'>, rt: ModalRenderRuntime) {
  const active = (environment: WizardEnvironment) => rt.environment === environment ? ' (active)' : '';
  drawChoiceModal(frame, bounds, rt, state, {
    id: 'modal-env', title: 'Switch environment (this session only)', body: PRODUCTION_NOTE,
    options: [
      { label: `Sandbox${active('sandbox')}`, hint: 'Test data, full build and test flows' },
      { label: `Production${active('production')}`, hint: 'Live account, read-only' },
    ],
    pick: index => rt.onSelectEnvironment(index === 1 ? 'production' : 'sandbox'),
  });
}

function renderReviewBaseModal(frame: Frame, bounds: Rect, state: ModalOf<'review-base'>, rt: ModalRenderRuntime) {
  drawModal(frame, bounds, fieldDialog(frame, createStraddleStyles(rt.mono), {
    id: 'modal-review-base', title: 'Review payment changes (--base)', problem: state.error, keys: 'Enter Continue   Esc Cancel',
    lead: `Runs ${REVIEW_SKILL} against HEAD and writes ${REVIEW_REPORT}.`,
    field: {
      label: 'Git base ref', value: state.baseRef, placeholder: 'HEAD^',
      onValueChange: value => { state.baseRef = sanitizeOneLine(value); state.error = undefined; },
      onSubmit: value => {
        const raw = value.trim();
        if (raw.startsWith('-') || /\s/.test(raw)) state.error = 'Git base ref cannot start with "-" or contain spaces.';
        else rt.onSubmitReviewBase(raw || 'HEAD^', state.dir);
      },
    },
  }), rt);
}

export function renderWorkbenchModal(frame: Frame, bounds: Rect, state: ModalState, rt: ModalRenderRuntime): void {
  switch (state.kind) {
    case 'none': return;
    case 'palette':
      renderPaletteModal(frame, bounds, state, { entries: rt.entries, mono: rt.mono, onClose: rt.onClose, onDispatch: rt.onPaletteDispatch });
      return;
    case 'ask': return renderAskModal(frame, bounds, state, rt);
    case 'sandbox-key': return renderSandboxKeyModal(frame, bounds, state, rt);
    case 'keys': return drawNotesModal(frame, bounds, rt, 'modal-keys', 'Keyboard Shortcuts', KEY_HELP, ['f1', '?']);
    case 'privacy': return drawNotesModal(frame, bounds, rt, 'modal-privacy', 'Privacy and data', plainNotes(privacyLines(rt.snapshot?.facts)), letter('p'));
    case 'notice': return drawNotesModal(frame, bounds, rt, 'modal-notice', state.title, plainNotes(state.lines));
    case 'inspect': return (state.editingPath ? renderDirectoryModal : renderInspectModal)(frame, bounds, state, rt);
    case 'agent': return renderAgentModal(frame, bounds, state, rt);
    case 'launch': return renderLaunchModal(frame, bounds, state, rt);
    case 'env': return renderEnvironmentModal(frame, bounds, state, rt);
    case 'review-base': return renderReviewBaseModal(frame, bounds, state, rt);
    case 'sandbox-switch':
      drawChoiceModal(frame, bounds, rt, state, {
        id: 'modal-sandbox-switch', title: `${state.taskLabel} requires Sandbox`, body: PRODUCTION_NOTE,
        options: [{ label: 'Cancel (stay in Production)' }, { label: 'Switch to Sandbox and continue' }],
        pick: index => index === 1 ? state.onConfirm() : rt.onClose(),
      });
      return;
    case 'picker':
      drawChoiceModal(frame, bounds, rt, state, {
        id: 'modal-picker', title: state.title, body: state.subtitle ? [{ text: state.subtitle, tone: 'muted' }] : [],
        options: state.items, pick: index => state.onPick(state.items[index]!.id),
      });
      return;
    case 'client-pick':
      drawChoiceModal(frame, bounds, rt, state, {
        id: 'modal-client-pick', title: state.title, body: [],
        options: state.clients.map(client => ({ label: MCP_CLIENT_LABEL[client] })), pick: index => state.onPick(state.clients[index]!),
      });
  }
}
