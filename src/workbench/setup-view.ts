import { basename } from 'node:path';
import { inset, text, widthOf, type Frame, type Key, type KeyHelpEntry, type Rect, type TableColumn } from 'tui';
import { supportsTask, type AgentReadiness } from '../agent-choice.ts';
import {
  CLIENT_LABEL, COMPANION_CAPABILITY, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS, PLUGIN_LOAD_MODE,
  isClientName, type ClientName, type McpClientName,
} from '../clients.ts';
import { mcpMethodForClient } from '../home.ts';
import { drawInspectorFacts, type Fact } from '../interactive-host.ts';
import { hint, StraddleTable } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE, TONE_MARKS, type BadgeTone } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { WorkbenchRepoSnapshot } from './types.ts';

export type SandboxKeyStatus = 'not-checked' | 'checking' | 'connected' | 'not-set' | 'unknown';
export type SetupClientAction = 'mcp.add' | 'mcp.remove' | 'install' | 'remove';

export interface SetupViewContext {
  readonly snapshot: WorkbenchRepoSnapshot | null;
  readonly readiness: readonly AgentReadiness[] | null;
  readonly activeAgent: ClientName | null;
  readonly sandboxKeyStatus: SandboxKeyStatus;
  readonly mono: boolean;
  readonly onClientAction: (action: SetupClientAction, client: McpClientName) => void;
  readonly onOpenSandboxKey: () => void;
  readonly onDoctor: () => void;
}

export interface SetupViewController {
  selectedClient(): McpClientName;
  focusTarget(): string;
  footerEntries(): readonly KeyHelpEntry[];
  render(frame: Frame, rect: Rect, ctx: SetupViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: SetupViewContext): void;
  handleKey(key: Key, ctx: SetupViewContext): boolean;
}

const KEY_STATUS: Record<SandboxKeyStatus, string> = {
  connected: 'Connected', 'not-set': 'Not set', checking: 'Checking…', unknown: 'Unknown', 'not-checked': 'Not checked',
};
const COMPANION_SUPPORT = { verified: 'Yes', unverified: 'Beta', unsupported: 'No' } as const;

const companionCell = (id: McpClientName) => isClientName(id) ? COMPANION_SUPPORT[COMPANION_CAPABILITY[id].support] : '—';

function headlessCell(id: McpClientName): string {
  if (!isClientName(id)) return '—';
  return [...(supportsTask(id, 'ask') ? ['Ask'] : []), ...(supportsTask(id, 'review') ? ['Review'] : [])].join(' · ') || '—';
}

const canInstall = (id: McpClientName) => isClientName(id) && PLUGIN_INSTALL_CLIENTS.includes(id);

function pluginCell(id: McpClientName): string {
  if (canInstall(id)) return 'Install';
  return isClientName(id) && PLUGIN_LOAD_MODE[id] === 'session' ? 'Session' : '—';
}

function readinessTag(id: McpClientName, readiness: readonly AgentReadiness[] | null): string {
  if (!isClientName(id)) return 'MCP only';
  if (readiness === null) return 'Checking…';
  const entry = readiness.find(r => r.name === id);
  if (!entry) return 'Not found';
  return entry.ready ? 'Ready' : (entry.reason ?? 'Needs setup');
}

// ---------- What is ready, and the key that readies what is not ----------

type CheckState = 'done' | 'open' | 'pending';
interface SetupCheck { readonly state: CheckState; readonly label: string; readonly short: string }

const CHECK_MARKS: Record<CheckState, string> = { done: TONE_MARKS.success, open: TONE_MARKS.muted, pending: '…' };
const CHECK_TONES: Record<CheckState, BadgeTone> = { done: 'success', open: 'paper', pending: 'muted' };
const KEY_STATES: Record<SandboxKeyStatus, CheckState> = {
  connected: 'done', 'not-set': 'open', unknown: 'open', checking: 'pending', 'not-checked': 'pending',
};

function agentCheck({ readiness, activeAgent }: SetupViewContext): SetupCheck {
  if (readiness === null) return { state: 'pending', label: 'Agent', short: 'Agent' };
  const ready = activeAgent !== null && readiness.some(entry => entry.name === activeAgent && entry.ready);
  return ready ? { state: 'done', label: CLIENT_LABEL[activeAgent], short: 'Agent' } : { state: 'open', label: 'F5 Agent', short: 'F5 Agent' };
}

function drawReadiness(frame: Frame, rect: Rect, ctx: SetupViewContext) {
  const styles = createStraddleStyles(ctx.mono);
  const { snapshot, sandboxKeyStatus } = ctx;
  const checks: readonly SetupCheck[] = [
    agentCheck(ctx),
    snapshot ? { state: 'done', label: sanitizeOneLine(basename(snapshot.root)), short: 'Project' } : { state: 'open', label: 'F2 Project', short: 'F2 Project' },
    { state: KEY_STATES[sandboxKeyStatus], label: 'K Sandbox key', short: 'K Key' },
  ];
  const fits = checks.reduce((sum, { label }) => sum + widthOf(label) + 5, -3) <= rect.columns;
  let { x } = rect;
  for (const { state, label, short } of checks) {
    x = text(frame, x, rect.y, `${CHECK_MARKS[state]} ${fits ? label : short}`, styles.badge(CHECK_TONES[state], PALETTE.canvas), rect) + (fits ? 3 : 2);
  }
}

// ---------- Clients ----------

interface ClientColumn {
  readonly column: TableColumn;
  readonly minColumns: number;
  readonly cell: (id: McpClientName) => string;
}

const CLIENT_COLUMNS: readonly ClientColumn[] = [
  { column: { label: 'Client', width: 24 }, minColumns: 0, cell: id => MCP_CLIENT_LABEL[id] },
  { column: { label: 'MCP', width: 8 }, minColumns: 0, cell: mcpMethodForClient },
  { column: { label: 'Companion', width: 10 }, minColumns: 52, cell: companionCell },
  { column: { label: 'Headless', width: 13 }, minColumns: 64, cell: headlessCell },
  { column: { label: 'Plugin', width: 8 }, minColumns: 72, cell: pluginCell },
];

const clientFacts = (id: McpClientName, { readiness, sandboxKeyStatus }: SetupViewContext): readonly Fact[] => [
  { label: 'Status', text: readinessTag(id, readiness) },
  { label: 'MCP', text: mcpMethodForClient(id) },
  { label: 'Companion', text: companionCell(id) },
  { label: 'Headless', text: headlessCell(id) },
  { label: 'Plugin', text: pluginCell(id) },
  { label: 'Sandbox key', text: KEY_STATUS[sandboxKeyStatus] },
];

export function createSetupViewController(): SetupViewController {
  let selected: McpClientName = 'claude';

  return {
    selectedClient: () => selected,
    focusTarget: () => 'setup-clients-table',
    footerEntries: () => [
      hint('enter', 'Register MCP'), hint('K', 'Sandbox key'), ...(canInstall(selected) ? [hint('I', 'Plugin')] : []),
      hint('D', 'Doctor'), hint('F7', 'Inspector'), hint('?', 'Keys'),
    ],

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      const pad = inner.rows >= 14 ? 1 : 0;
      drawReadiness(frame, { ...inner, y: inner.y + pad, rows: 1 }, ctx);

      const top = inner.y + 1 + pad * 2;
      const columns = CLIENT_COLUMNS.filter(({ minColumns }) => inner.columns >= minColumns);
      const room = Math.max(3, inner.y + inner.rows - top);
      StraddleTable(frame, { ...inner, y: top, rows: Math.min(room, MCP_CLIENT_NAMES.length + 1) }, {
        id: 'setup-clients-table', label: 'Coding clients and MCP support', value: '', highlighted: selected, autoFocus: true,
        columns: columns.map(({ column }) => column),
        rows: MCP_CLIENT_NAMES.map(id => ({ value: id, cells: columns.map(({ cell }) => cell(id)) })),
        onHighlight: value => { selected = value as McpClientName; },
        onValueChange: value => {
          selected = value as McpClientName;
          ctx.onClientAction('mcp.add', selected);
        },
      });
    },

    renderInspector: (frame, rect, ctx) => drawInspectorFacts(frame, rect, 'setup', clientFacts(selected, ctx), ctx.mono),

    handleKey(key, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
      const ch = key.text.toLowerCase();
      if (ch === 'k') { ctx.onOpenSandboxKey(); return true; }
      if (ch === 'm') { ctx.onClientAction('mcp.add', selected); return true; }
      if (ch === 'x') { ctx.onClientAction('mcp.remove', selected); return true; }
      if (ch === 'i') {
        if (canInstall(selected)) ctx.onClientAction('install', selected);
        return true;
      }
      if (ch === 'd') { ctx.onDoctor(); return true; }
      return false;
    },
  };
}
