import { inset, text, truncate, type Frame, type Key, type Rect, type StyleInput, type TableColumn } from 'tui';
import { supportsTask, type AgentReadiness } from '../agent-choice.ts';
import {
  COMPANION_CAPABILITY, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS, PLUGIN_LOAD_MODE,
  clientSetupCatalog, isClientName, type ClientName, type McpClientName,
} from '../clients.ts';
import { mcpMethodForClient } from '../home.ts';
import { drawStraddleMeter, StraddleButton, StraddleTable } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { WorkbenchRepoSnapshot } from './types.ts';

export type SandboxKeyStatus = 'not-checked' | 'checking' | 'connected' | 'not-set' | 'unknown';
export type SetupClientAction = 'mcp.add' | 'mcp.remove' | 'install' | 'remove';

export interface SetupViewContext {
  readonly env: NodeJS.ProcessEnv;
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

function keyStatusLabel(status: SandboxKeyStatus): string {
  switch (status) {
    case 'connected': return 'Connected';
    case 'not-set': return 'Not set';
    case 'checking': return 'Checking…';
    case 'unknown': return 'Unknown';
    default: return 'Not checked';
  }
}

function companionCell(id: McpClientName): string {
  if (!isClientName(id)) return '—';
  const support = COMPANION_CAPABILITY[id].support;
  if (support === 'verified') return 'Yes';
  if (support === 'unverified') return 'Beta';
  return 'No';
}

function headlessCell(id: McpClientName): string {
  if (!isClientName(id)) return '—';
  const ask = supportsTask(id, 'ask');
  const review = supportsTask(id, 'review');
  if (ask && review) return 'Ask/Rev';
  if (ask) return 'Ask';
  if (review) return 'Review';
  return '—';
}

function pluginCell(id: McpClientName): string {
  if (!isClientName(id)) return '—';
  if (PLUGIN_INSTALL_CLIENTS.includes(id)) return 'Install';
  return PLUGIN_LOAD_MODE[id] === 'session' ? 'Session' : '—';
}

function readinessTag(id: McpClientName, readiness: readonly AgentReadiness[] | null): string {
  if (!isClientName(id)) return 'MCP only';
  if (readiness === null) return 'Checking…';
  const entry = readiness.find(r => r.name === id);
  if (!entry) return 'Not found';
  return entry.ready ? 'Ready' : (entry.reason ?? 'Needs setup');
}

export function createSetupViewController(): SetupViewController {
  let selected: McpClientName = 'claude';

  return {
    selectedClient: () => selected,
    focusTarget: () => 'setup-clients-table',

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const styles = createStraddleStyles(ctx.mono);
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      let y = inner.y;

      const hasReadyAgent = Boolean(ctx.readiness?.some(r => r.ready));
      const keyConnected = ctx.sandboxKeyStatus === 'connected';
      const stepsDone = Number(hasReadyAgent) + Number(Boolean(ctx.snapshot)) + Number(keyConnected);
      const ratio = stepsDone / 3;

      const keyText = keyStatusLabel(ctx.sandboxKeyStatus);
      const agentText = ctx.readiness === null ? 'Checking…' : hasReadyAgent ? 'Ready' : 'None ready';
      const header = `BOOTSTRAP  ${stepsDone}/3  ·  Agent: ${agentText}  ·  Sandbox key: ${keyText}`;
      text(frame, inner.x, y, truncate(header, inner.columns), styles.heading, inner);
      y += 1;

      if (y < inner.y + inner.rows) {
        drawStraddleMeter(frame, { x: inner.x, y, columns: Math.min(inner.columns, 44), rows: 1 }, ratio, { mono: ctx.mono });
        y += inner.rows >= 14 ? 2 : 1;
      }

      const showButtons = inner.rows >= 10 && y < inner.y + inner.rows - 4;
      const buttonRows = showButtons ? 2 : 0;
      const tableRows = Math.max(3, inner.y + inner.rows - y - buttonRows);

      const columns: TableColumn[] = [
        { label: 'Client', width: inner.columns >= 72 ? 24 : Math.max(12, Math.floor(inner.columns * 0.56)) },
        { label: 'MCP', width: 8 },
        ...(inner.columns >= 52 ? [{ label: 'Comp', width: 6 }] : []),
        ...(inner.columns >= 64 ? [{ label: 'Headless', width: 9 }] : []),
        ...(inner.columns >= 76 ? [{ label: 'Plugin', width: 8 }] : []),
      ];

      const rows = MCP_CLIENT_NAMES.map(id => ({
        value: id,
        cells: [
          MCP_CLIENT_LABEL[id],
          mcpMethodForClient(id),
          ...(inner.columns >= 52 ? [companionCell(id)] : []),
          ...(inner.columns >= 64 ? [headlessCell(id)] : []),
          ...(inner.columns >= 76 ? [pluginCell(id)] : []),
        ],
      }));

      StraddleTable(frame, { x: inner.x, y, columns: inner.columns, rows: tableRows }, {
        id: 'setup-clients-table',
        label: 'Coding clients and MCP support',
        columns,
        rows,
        value: '',
        highlighted: selected,
        autoFocus: true,
        onHighlight: value => { selected = value as McpClientName; },
        onValueChange: value => {
          selected = value as McpClientName;
          ctx.onClientAction('mcp.add', selected);
        },
      });
      y += tableRows;

      if (showButtons && y < inner.y + inner.rows) {
        y = Math.min(y + 1, inner.y + inner.rows - 1);
        const canInstall = isClientName(selected) && PLUGIN_INSTALL_CLIENTS.includes(selected);
        const btnY = y;
        let bx = inner.x;
        const place = (id: string, label: string, primary: boolean, onPress: () => void) => {
          const w = Math.min(label.length + 4, inner.x + inner.columns - bx);
          if (w < 8) return;
          StraddleButton(frame, { x: bx, y: btnY, columns: w, rows: 1 }, {
            id, label, primary, mono: ctx.mono, onPress,
          });
          bx += w + 1;
        };
        place('setup-btn-mcp', 'M Register MCP', true, () => ctx.onClientAction('mcp.add', selected));
        place('setup-btn-key', 'K Sandbox key', false, () => ctx.onOpenSandboxKey());
        if (canInstall) place('setup-btn-plugin', 'I Install plugin', false, () => ctx.onClientAction('install', selected));
        place('setup-btn-doctor', 'D Doctor', false, () => ctx.onDoctor());
      }
    },

    renderInspector(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 1) return;
      const styles = createStraddleStyles(ctx.mono);
      const method = mcpMethodForClient(selected);
      const entry = clientSetupCatalog(ctx.env).find(item => item.id === selected);
      const lines: { text: string; style: StyleInput }[] = [
        { text: MCP_CLIENT_LABEL[selected], style: styles.heading },
        { text: `Status: ${readinessTag(selected, ctx.readiness)}`, style: styles.panel },
        { text: `MCP method: ${method}`, style: styles.badge(method === 'none' ? 'muted' : 'wizard', PALETTE.card) },
        { text: `Companion: ${companionCell(selected)} · Headless: ${headlessCell(selected)}`, style: styles.panelMuted },
        { text: `Plugin: ${pluginCell(selected)}`, style: styles.panelMuted },
        { text: '', style: styles.panel },
        { text: 'SANDBOX KEY', style: styles.heading },
        {
          text: keyStatusLabel(ctx.sandboxKeyStatus),
          style: styles.badge(ctx.sandboxKeyStatus === 'connected' ? 'success' : 'muted', PALETTE.card),
        },
        { text: 'Press K to enter, verify, or save a Sandbox key.', style: styles.panelMuted },
      ];
      if (isClientName(selected)) {
        const cap = COMPANION_CAPABILITY[selected as ClientName];
        lines.push({ text: '', style: styles.panel }, { text: 'COMPANION', style: styles.heading }, { text: cap.wake, style: styles.panelMuted });
      }
      if (entry) {
        lines.push({ text: '', style: styles.panel }, { text: 'NOTES', style: styles.heading }, { text: entry.summary, style: styles.panelMuted });
        if (entry.installSteps[0]) lines.push({ text: entry.installSteps[0], style: styles.panelMuted });
      }
      for (let i = 0; i < Math.min(rect.rows, lines.length); i++) {
        const item = lines[i]!;
        if (!item.text) continue;
        text(frame, rect.x, rect.y + i, truncate(sanitizeOneLine(item.text), rect.columns), item.style, rect);
      }
    },

    handleKey(key, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
      const ch = key.text.toLowerCase();
      if (ch === 'k') { ctx.onOpenSandboxKey(); return true; }
      if (ch === 'm') { ctx.onClientAction('mcp.add', selected); return true; }
      if (ch === 'x') { ctx.onClientAction('mcp.remove', selected); return true; }
      if (ch === 'i') {
        if (isClientName(selected) && PLUGIN_INSTALL_CLIENTS.includes(selected)) {
          ctx.onClientAction('install', selected);
        }
        return true;
      }
      if (ch === 'd') { ctx.onDoctor(); return true; }
      return false;
    },
  };
}
