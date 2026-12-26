import { paint, text, truncate, widthOf, type Frame, type Key, type Rect } from 'tui';
import { dialogWidth } from '../interactive-host.ts';
import { PLAYBOOKS } from '../playbooks.ts';
import { drawStraddleMatches, findMatch, StraddleDialog, StraddleInput } from '../tui-shell.ts';
import { createStraddleStyles, isMonoFrame, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';

export interface PaletteEntry {
  readonly id: string;
  readonly title: string;
  readonly hint: string;
  readonly category: string;
}

export type PaletteModalState = {
  readonly kind: 'palette';
  query: string;
  highlightedId: string;
};

export interface PaletteModalRuntime {
  readonly entries: readonly PaletteEntry[];
  readonly mono: boolean;
  readonly onClose: () => void;
  readonly onDispatch: (id: string) => void;
}

const PALETTE_EXCLUDED = new Set(['home', 'which', 'skill.run', 'audit.area', 'playbook.list']);

export function buildPaletteEntries(
  catalogActions: readonly { readonly id: string; readonly title: string; readonly summary: string }[],
): PaletteEntry[] {
  const entries: PaletteEntry[] = [
    { id: 'workbench.environment', title: 'Switch environment (Sandbox / Production)', hint: 'Session-only toggle', category: 'Session' },
    { id: 'workbench.agent', title: 'Change coding agent', hint: 'Select Claude Code, Codex, or another agent', category: 'Session' },
    { id: 'workbench.project', title: 'Select or inspect project directory', hint: 'Choose folder and confirm inspection', category: 'Session' },
    { id: 'workbench.sandbox-key', title: 'Sandbox API key', hint: 'Enter, verify, or save a Sandbox key', category: 'Setup' },
    { id: 'dashboard.webhooks', title: 'Open Dashboard webhooks', hint: 'Webhook setup, signing secrets, polling and replay', category: 'Setup' },
    { id: 'workbench.privacy', title: 'Privacy and data', hint: 'See what Wizard reads and keeps local', category: 'Info' },
    { id: 'workbench.keys', title: 'Keyboard shortcuts', hint: 'Show all Workbench keys', category: 'Info' },
  ];
  for (const action of catalogActions) {
    if (PALETTE_EXCLUDED.has(action.id)) continue;
    const category = action.id.startsWith('playbook.') ? 'Playbook'
      : action.id.startsWith('add.') ? 'Add'
        : action.id.startsWith('mcp.') || ['install', 'update', 'remove', 'doctor'].includes(action.id) ? 'Setup'
          : 'Action';
    entries.push({ id: action.id, title: action.title, hint: action.summary, category });
  }
  return entries;
}

function rankEntry(entry: PaletteEntry, tokens: readonly string[], fullQuery: string): number | null {
  const haystack = `${entry.title} ${entry.id} ${entry.hint}`;
  for (const tok of tokens) {
    if (findMatch(haystack, tok) < 0) return null;
  }
  if (entry.id === fullQuery) return 0;
  const idHit = findMatch(entry.id, fullQuery);
  if (idHit >= 0) return 10 + idHit;
  const titleHit = findMatch(entry.title, fullQuery);
  if (titleHit >= 0) return 100 + titleHit;
  return 1000 + Math.max(0, findMatch(haystack, tokens[0]!));
}

function filteredEntries(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const trimmed = query.trim();
  if (!trimmed) return [...entries];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return entries
    .map(entry => ({ entry, rank: rankEntry(entry, tokens, trimmed) }))
    .filter((item): item is { entry: PaletteEntry; rank: number } => item.rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .map(item => item.entry);
}

// Most commands are actions, so only the other kinds are named.
const tagOf = ({ category }: PaletteEntry) => category === 'Action' ? '' : category;

function drawPaletteRow(frame: Frame, rect: Rect, entry: PaletteEntry, active: boolean, query: string) {
  const mono = isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const style = active ? styles.rowSelected : styles.panel;
  const bg = active ? PALETTE.chosen : PALETTE.card;
  paint(frame, rect, style);
  if (active) text(frame, rect.x, rect.y, '▎', style, rect);
  const tag = rect.columns >= 52 ? tagOf(entry) : '';
  if (tag) text(frame, rect.x + rect.columns - widthOf(tag) - 1, rect.y, tag, mono ? { ...styles.rowSelected, bold: false, inverse: active } : { fg: PALETTE.label, bg }, rect);
  const label = truncate(entry.title, rect.columns - 2 - (tag ? widthOf(tag) + 1 : 0));
  if (query) drawStraddleMatches(frame, rect.x + 1, rect.y, label, query, style, rect, mono ? { underline: true, bold: true } : { fg: PALETTE.wizard, bg, bold: true });
  else text(frame, rect.x + 1, rect.y, label, style, rect);
}

// Draws the commands around the highlighted one, and what that one does below them.
function drawPaletteList(frame: Frame, rect: Rect, matches: readonly PaletteEntry[], state: PaletteModalState) {
  const { panelMuted } = createStraddleStyles(isMonoFrame(frame));
  if (!matches.length) {
    text(frame, rect.x, rect.y, truncate('No matching commands. Ctrl+U clears the search.', rect.columns), panelMuted, rect);
    return;
  }
  const at = Math.max(0, matches.findIndex(({ id }) => id === state.highlightedId));
  const rows = Math.max(1, rect.rows - 2);
  const first = Math.max(0, Math.min(at - Math.floor(rows / 2), matches.length - rows));
  matches.slice(first, first + rows).forEach((entry, i) =>
    drawPaletteRow(frame, { ...rect, y: rect.y + i, rows: 1 }, entry, first + i === at, state.query.trim()));
  if (rect.rows > 2) text(frame, rect.x, rect.y + rect.rows - 1, truncate(sanitizeOneLine(matches[at]!.hint), rect.columns), panelMuted, rect);
}

export function renderPaletteModal(frame: Frame, bounds: Rect, state: PaletteModalState, rt: PaletteModalRuntime): void {
  const matches = filteredEntries(rt.entries, state.query);
  if (!matches.some(m => m.id === state.highlightedId)) state.highlightedId = matches[0]?.id ?? '';

  const move = (delta: number) => {
    if (!matches.length) return;
    const at = Math.max(0, matches.findIndex(m => m.id === state.highlightedId));
    state.highlightedId = matches[(at + delta + matches.length) % matches.length]!.id;
  };
  const onKey = (key: Key) => {
    if ((key.event !== 'press' && key.event !== 'repeat') || (key.name !== 'down' && key.name !== 'up')) return false;
    move(key.name === 'down' ? 1 : -1);
    return true;
  };

  StraddleDialog(frame, bounds, {
    id: 'modal-palette', title: 'Command Palette', open: true, width: dialogWidth(frame), height: 18, mono: rt.mono,
    onOpenChange: open => { if (!open) rt.onClose(); },
    renderContent(inner) {
      StraddleInput(frame, { ...inner, rows: 1 }, {
        id: 'modal-palette-input', label: 'Filter commands', value: state.query, placeholder: 'Search commands, playbooks and settings', autoFocus: true, mono: rt.mono,
        onValueChange: value => {
          state.query = sanitizeOneLine(value);
          state.highlightedId = filteredEntries(rt.entries, state.query)[0]?.id ?? '';
        },
        onSubmit: () => { if (state.highlightedId) rt.onDispatch(state.highlightedId); },
        onKey,
      });
      drawPaletteList(frame, { ...inner, y: inner.y + 2, rows: inner.rows - 2 }, matches, state);
    },
  });
}

export function findPlaybookId(id: string): string | undefined {
  const slug = id.startsWith('playbook.') ? id.slice('playbook.'.length) : id;
  return PLAYBOOKS.find(p => p.id === id || p.slug === slug)?.id;
}
