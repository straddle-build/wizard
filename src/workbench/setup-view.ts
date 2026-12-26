import { inset, text, widthOf, type Frame, type Key, type Rect, type TableColumn } from 'tui';
import { supportsTask, type AgentReadiness } from '../agent-choice.ts';
import {
  COMPANION_CAPABILITY, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS, PLUGIN_LOAD_MODE,
  clientSetupCatalog, isClientName, type McpClientName,
} from '../clients.ts';
import { mcpMethodForClient } from '../home.ts';
import { drawButtons, drawInspectorNotes } from '../interactive-host.ts';
import type { Note } from '../journey-tui.ts';
import type { WizardEnvironment } from '../programs.ts';
import { StraddleTable } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE, TONE_MARKS } from '../tui-theme.ts';
import type { WorkbenchRepoSnapshot } from './types.ts';

export type SandboxKeyStatus = 'not-checked' | 'checking' | 'connected' | 'not-set' | 'unknown';
export type SetupClientAction = 'mcp.add' | 'mcp.remove' | 'install' | 'remove';

export interface SetupViewContext {
  readonly env: NodeJS.ProcessEnv;
  readonly environment: WizardEnvironment;
  readonly snapshot: WorkbenchRepoSnapshot | null;
  readonly readiness: readonly AgentReadiness[] | null;
  readonly sandboxKeyStatus: SandboxKeyStatus;
  readonly mono: boolean;
  readonly onClientAction: (action: SetupClientAction, client: McpClientName) => void;
  readonly onOpenSandboxKey: () => void;
  readonly onDoctor: () => void;
}

export interface SetupViewController {
  selectedClient(): McpClientName;
  focusTarget(): string;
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

// ---------- What is ready, and the one key that readies the next thing ----------

interface SetupCheck {
  readonly label: string;
  readonly status: string;
  readonly done: boolean;
  // Left out while the answer is on its way, so the next step never flickers.
  readonly next?: string;
}

function setupChecks({ readiness, snapshot, sandboxKeyStatus }: SetupViewContext): readonly SetupCheck[] {
  const agent = Boolean(readiness?.some(entry => entry.ready));
  const pending = sandboxKeyStatus === 'checking' || sandboxKeyStatus === 'not-checked';
  return [
    { label: 'Agent', status: readiness === null ? 'Checking…' : agent ? 'Ready' : 'None ready', done: agent, ...(readiness ? { next: 'F5 chooses a coding agent' } : {}) },
    { label: 'Project', status: snapshot ? 'Inspected' : 'Not inspected', done: snapshot !== null, next: 'F2 inspects a project' },
    { label: 'Sandbox key', status: KEY_STATUS[sandboxKeyStatus], done: sandboxKeyStatus === 'connected', ...(pending ? {} : { next: 'K connects a Sandbox key' }) },
  ];
}

function drawReadiness(frame: Frame, rect: Rect, ctx: SetupViewContext) {
  const checks = setupChecks(ctx);
  const styles = createStraddleStyles(ctx.mono);
  const full = checks.map(({ label, status, done }) => `${done ? TONE_MARKS.success : TONE_MARKS.muted} ${label}: ${status}`);
  const fits = full.reduce((sum, value) => sum + widthOf(value) + 3, -3) <= rect.columns;
  let x = rect.x;
  checks.forEach(({ label, done }, i) => {
    const mark = done ? TONE_MARKS.success : TONE_MARKS.muted;
    x = text(frame, x, rect.y, fits ? full[i]! : `${mark} ${label}`, styles.badge(done ? 'success' : 'paper', PALETTE.canvas), rect) + 3;
  });
  const step = checks.find(({ done }) => !done);
  if (step && !step.next) return;
  const ready = ctx.environment === 'production' ? 'Build: Esc, 1, then confirm Sandbox.' : 'Ready to build. Press Esc, then 1.';
  text(frame, rect.x, rect.y + 1, step ? `Next: ${step.next}` : ready, styles.muted, rect);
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

function clientNotes(id: McpClientName, ctx: SetupViewContext): Note[] {
  const entry = clientSetupCatalog(ctx.env).find(item => item.id === id);
  const section = (title: string, lines: readonly (string | undefined)[]): Note[] =>
    [{ text: '' }, { text: title, tone: 'paper' }, ...lines.flatMap(line => line ? [{ text: line }] : [])];
  return [
    { label: 'Status', text: readinessTag(id, ctx.readiness) },
    { label: 'MCP method', text: mcpMethodForClient(id) },
    { label: 'Companion', text: companionCell(id) },
    { label: 'Headless', text: headlessCell(id) },
    { label: 'Plugin', text: pluginCell(id) },
    ...section('SANDBOX KEY', [KEY_STATUS[ctx.sandboxKeyStatus], 'K enters, verifies or saves a Sandbox key.']),
    ...(isClientName(id) ? section('COMPANION', [COMPANION_CAPABILITY[id].wake]) : []),
    ...(entry ? section('NOTES', [entry.summary, entry.installSteps[0]]) : []),
  ];
}

export function createSetupViewController(): SetupViewController {
  let selected: McpClientName = 'claude';

  const buttonsFor = (ctx: SetupViewContext) => [
    { id: 'setup-btn-mcp', label: 'M Register MCP', primary: true, onPress: () => ctx.onClientAction('mcp.add', selected) },
    { id: 'setup-btn-key', label: 'K Sandbox key', onPress: ctx.onOpenSandboxKey },
    ...(canInstall(selected) ? [{ id: 'setup-btn-plugin', label: 'I Install plugin', onPress: () => ctx.onClientAction('install', selected) }] : []),
    { id: 'setup-btn-doctor', label: 'D Doctor', onPress: ctx.onDoctor },
  ];

  return {
    selectedClient: () => selected,
    focusTarget: () => 'setup-clients-table',

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      const pad = inner.rows >= 14 ? 1 : 0;
      drawReadiness(frame, { ...inner, y: inner.y + pad, rows: 2 }, ctx);

      const top = inner.y + 2 + pad * 2;
      const buttonRows = inner.rows >= 10 ? 2 : 0;
      const columns = CLIENT_COLUMNS.filter(({ minColumns }) => inner.columns >= minColumns);
      const room = Math.max(3, inner.y + inner.rows - top - buttonRows);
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
      if (buttonRows) drawButtons(frame, { ...inner, y: inner.y + inner.rows - 1, rows: 1 }, ctx.mono, buttonsFor(ctx));
    },

    renderInspector: (frame, rect, ctx) => drawInspectorNotes(frame, rect, 'setup', clientNotes(selected, ctx), createStraddleStyles(ctx.mono)),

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
