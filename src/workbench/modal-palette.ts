import { paint, text, truncate, type Frame, type Rect, type StyleInput } from 'tui';
import { PLAYBOOKS } from '../playbooks.ts';
import { drawStraddleMatches, findMatch, StraddleDialog, StraddleInput } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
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

export function renderPaletteModal(frame: Frame, bounds: Rect, state: PaletteModalState, rt: PaletteModalRuntime): void {
  const styles = createStraddleStyles(rt.mono);
  const matches = filteredEntries(rt.entries, state.query);
  if (!matches.some(m => m.id === state.highlightedId)) state.highlightedId = matches[0]?.id ?? '';

  const move = (delta: number) => {
    if (!matches.length) return;
    const idx = Math.max(0, matches.findIndex(m => m.id === state.highlightedId));
    state.highlightedId = matches[(idx + delta + matches.length) % matches.length]!.id;
  };

  StraddleDialog(frame, bounds, {
    id: 'modal-palette',
    title: 'Command Palette',
    open: true,
    width: Math.min(76, bounds.columns),
    height: Math.min(18, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => { if (!open) rt.onClose(); },
    renderContent: inner => {
      if (inner.rows < 2) return;
      StraddleInput(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: 1 }, {
        id: 'modal-palette-input',
        label: 'Filter commands',
        value: state.query,
        placeholder: 'Type to search commands, playbooks, or settings…',
        autoFocus: true,
        mono: rt.mono,
        onValueChange: value => {
          state.query = sanitizeOneLine(value);
          const next = filteredEntries(rt.entries, state.query);
          state.highlightedId = next[0]?.id ?? '';
        },
        onSubmit: () => { if (state.highlightedId) rt.onDispatch(state.highlightedId); },
        onKey: key => {
          if (key.event !== 'press' && key.event !== 'repeat') return false;
          if (key.name === 'down') { move(1); return true; }
          if (key.name === 'up') { move(-1); return true; }
          return false;
        },
      });

      const listY = inner.y + (inner.rows >= 5 ? 2 : 1);
      const listRows = Math.max(1, inner.y + inner.rows - listY);
      if (!matches.length) {
        text(frame, inner.x, listY, truncate('No matching commands', inner.columns), styles.panelMuted, inner);
        return;
      }
      const selectedIdx = Math.max(0, matches.findIndex(m => m.id === state.highlightedId));
      const scrollStart = Math.max(0, Math.min(selectedIdx - Math.floor(listRows / 2), matches.length - listRows));
      const visible = matches.slice(scrollStart, scrollStart + listRows);
      const query = state.query.trim();
      for (let i = 0; i < visible.length; i++) {
        const entry = visible[i]!;
        const active = entry.id === state.highlightedId;
        const rowRect: Rect = { x: inner.x, y: listY + i, columns: inner.columns, rows: 1 };
        const bg = active ? PALETTE.chosen : PALETTE.card;
        const rowStyle: StyleInput = rt.mono
          ? (active ? { inverse: true, bold: true } : {})
          : active ? { fg: PALETTE.paper, bg, bold: true } : { fg: PALETTE.body, bg };
        if (!rt.mono) paint(frame, rowRect, rowStyle);
        const prefix = active ? '▸ ' : '  ';
        const tag = inner.columns >= 52 ? ` [${entry.category}]` : '';
        const label = truncate(`${prefix}${entry.title}${tag}`, inner.columns);
        if (query) {
          drawStraddleMatches(frame, rowRect.x, rowRect.y, label, query, rowStyle, rowRect, rt.mono ? { underline: true, bold: true } : { fg: PALETTE.wizard, bg, bold: true });
        } else {
          text(frame, rowRect.x, rowRect.y, label, rowStyle, rowRect);
        }
      }
    },
  });
}

export function findPlaybookId(id: string): string | undefined {
  const slug = id.startsWith('playbook.') ? id.slice('playbook.'.length) : id;
  return PLAYBOOKS.find(p => p.id === id || p.slug === slug)?.id;
}
