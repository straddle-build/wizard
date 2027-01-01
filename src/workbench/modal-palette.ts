import { paint, text, truncate, type Frame, type Key, type Rect } from 'tui';
import { dialogWidth } from '../interactive-host.ts';
import { PLAYBOOKS, type PlaybookGuide } from '../playbooks.ts';
import { drawStraddleMatches, findMatch, StraddleDialog, StraddleInput } from '../tui-shell.ts';
import { createStraddleStyles, isMonoFrame, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';

export interface PaletteEntry {
  readonly id: string;
  readonly title: string;
  // Searched, never shown.
  readonly keywords: string;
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

// A catalog title can go on after a comma. Here the name alone is enough.
export const actionTitle = (title: string): string => title.split(',')[0]!;

export function buildPaletteEntries(
  catalogActions: readonly { readonly id: string; readonly title: string; readonly summary: string }[],
): PaletteEntry[] {
  return [
    { id: 'workbench.environment', title: 'Environment', keywords: 'switch sandbox production' },
    { id: 'workbench.agent', title: 'Coding agent', keywords: 'change select claude code codex' },
    { id: 'workbench.project', title: 'Project', keywords: 'select inspect choose directory folder' },
    { id: 'workbench.sandbox-key', title: 'Sandbox API key', keywords: 'enter verify save' },
    { id: 'dashboard.webhooks', title: 'Dashboard webhooks', keywords: 'open signing secrets polling replay' },
    { id: 'workbench.privacy', title: 'Privacy and data', keywords: 'reads local' },
    { id: 'workbench.keys', title: 'Keyboard shortcuts', keywords: 'keys help' },
    ...catalogActions.filter(({ id }) => !PALETTE_EXCLUDED.has(id)).map(({ id, title, summary }) => ({ id, title: actionTitle(title), keywords: `${title} ${summary}` })),
  ];
}

function rankEntry(entry: PaletteEntry, tokens: readonly string[], fullQuery: string): number | null {
  const haystack = `${entry.title} ${entry.id} ${entry.keywords}`;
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

function drawPaletteRow(frame: Frame, rect: Rect, entry: PaletteEntry, active: boolean, query: string) {
  const mono = isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const style = active ? styles.rowSelected : styles.panel;
  paint(frame, rect, style);
  if (active) text(frame, rect.x, rect.y, '▎', style, rect);
  const label = truncate(entry.title, rect.columns - 2);
  const match = mono ? { underline: true, bold: true } : { fg: PALETTE.wizard, bg: active ? PALETTE.chosen : PALETTE.card, bold: true };
  if (query) drawStraddleMatches(frame, rect.x + 1, rect.y, label, query, style, rect, match);
  else text(frame, rect.x + 1, rect.y, label, style, rect);
}

// Draws the commands around the highlighted one.
function drawPaletteList(frame: Frame, rect: Rect, matches: readonly PaletteEntry[], state: PaletteModalState) {
  if (!matches.length) {
    text(frame, rect.x, rect.y, 'No matches', createStraddleStyles(isMonoFrame(frame)).panelMuted, rect);
    return;
  }
  const at = Math.max(0, matches.findIndex(({ id }) => id === state.highlightedId));
  const first = Math.max(0, Math.min(at - Math.floor(rect.rows / 2), matches.length - rect.rows));
  matches.slice(first, first + rect.rows).forEach((entry, i) =>
    drawPaletteRow(frame, { ...rect, y: rect.y + i, rows: 1 }, entry, first + i === at, state.query.trim()));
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
        id: 'modal-palette-input', label: 'Filter commands', value: state.query, placeholder: 'Search', autoFocus: true, mono: rt.mono,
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

export function findPlaybookId(id: string): PlaybookGuide['id'] | undefined {
  const slug = id.startsWith('playbook.') ? id.slice('playbook.'.length) : id;
  return PLAYBOOKS.find(p => p.id === id || p.slug === slug)?.id;
}
