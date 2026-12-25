import {
  createKeymap, inset, Listbox, matchesShortcut, paint, runApp, scrollIntoView, Table, text, truncate, widthOf, wrap,
  type Color, type Frame, type Key, type KeyBinding, type KeyHelpEntry, type Rect, type TableColumn, type TableRow,
} from 'tui';
import { CLIENT_LABEL } from './clients.ts';
import type {
  JourneyPickerViewModel, LiveStatusViewModel, ReadinessViewModel, RevisionContextEditorModel, RevisionFieldKey,
  RevisionFieldRow, RevisionViewModel, RowTone,
} from './journey-models.ts';
import type { WizardEnvironment } from './programs.ts';
import type { StopRecoveryActionId, StopRecoveryViewModel } from './recovery.ts';
import type { RevisionImpact } from './revision.ts';
import { discardPending, type Input, type Output } from './terminal.ts';
import { heldReturnBase, isEnter, TUI_MIN_COLUMNS, TUI_MIN_ROWS } from './tui-app.ts';
import {
  createShellFocus, createShellOptions, drawShellFooter, drawStraddleMeter, INSPECTOR_INLINE_MIN_COLUMNS, StraddleButton,
  StraddleDialog, StraddleInput, StraddleListbox, StraddleRadioGroup, StraddleScrollArea, StraddleTable, type ShellToast,
} from './tui-shell.ts';
import { createStraddleStyles, isMonoColor, isMonoFrame, PALETTE, type BadgeTone, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export interface JourneyTuiStreamOptions {
  readonly input?: Input;
  readonly output?: Output;
  readonly env?: NodeJS.ProcessEnv;
  readonly mono?: boolean;
  readonly signal?: AbortSignal;
}

export interface JourneyScreenController {
  readonly view: (frame: Frame) => void;
  readonly keys: (key: Key, frame: Frame) => boolean;
}

interface ScrollApi { scroll(key: Key): boolean }

const tooSmall = ({ columns, rows }: Rect) => columns < TUI_MIN_COLUMNS || rows < TUI_MIN_ROWS;
const pressed = (key: Key) => key.event === 'press' && key.alone;

// ---------- Notes: labelled text that wraps and scrolls ----------

const READING_COLUMNS = 104;
const LABEL_COLUMN_MIN = 64;

interface Note {
  readonly label?: string;
  readonly text: string | readonly string[];
  readonly tone?: RowTone | 'body';
  readonly bullet?: boolean;
}

interface NoteLine {
  readonly label: string;
  readonly indent: number;
  readonly text: string;
  readonly tone: RowTone | 'body';
}

// Labels get a column of their own when there is room, shared with `aligned`. Otherwise they lead the first line and a list runs on.
function layoutNotes(notes: readonly Note[], columns: number, aligned = notes): NoteLine[] {
  // The last column belongs to the scrollbar.
  const room = Math.max(1, Math.min(columns - 1, READING_COLUMNS));
  const labelColumn = columns >= LABEL_COLUMN_MIN
    ? aligned.reduce((width, note) => Math.max(width, note.label ? widthOf(sanitizeOneLine(note.label)) + 2 : 0), 0) : 0;
  return notes.flatMap(note => {
    const label = note.bullet ? '·' : note.label ? sanitizeOneLine(note.label) : '';
    const values = (typeof note.text === 'string' ? [note.text] : note.text).map(sanitizeOneLine);
    const indent = note.bullet ? 2 : label ? Math.min(labelColumn, Math.floor(room / 2)) : 0;
    const paragraphs = indent || !label ? values : [`${label} ${values.join(' · ')}`];
    return paragraphs
      .flatMap(value => value ? wrap(value, room - indent) : [''])
      .map((line, i): NoteLine => ({ label: i ? '' : label, indent, text: line, tone: note.tone ?? 'body' }));
  });
}

function drawNoteLines(frame: Frame, rect: Rect, lines: readonly NoteLine[], styles: StraddleStyles, bg: Color) {
  const labelStyle = styles.mono ? { bold: true } : { fg: PALETTE.label, bg };
  lines.slice(0, rect.rows).forEach((line, i) => {
    const y = rect.y + i;
    const style = line.tone !== 'body' ? styles.badge(line.tone, bg) : styles.mono ? {} : { fg: PALETTE.body, bg };
    text(frame, rect.x + line.indent, y, line.text, style, rect);
    if (line.label && (line.indent || line.text.startsWith(line.label))) {
      text(frame, rect.x, y, truncate(line.label, line.indent ? line.indent - 1 : rect.columns), labelStyle, rect);
    }
  });
}

interface NotesOptions {
  readonly id: string;
  readonly lines: readonly NoteLine[];
  readonly styles: StraddleStyles;
  readonly bg: Color;
  readonly autoFocus?: boolean;
  readonly onScroll?: (api: ScrollApi) => void;
}

function drawNotes(frame: Frame, rect: Rect, { id, lines, styles, bg, autoFocus = false, onScroll }: NotesOptions) {
  const overflows = lines.length > rect.rows;
  StraddleScrollArea(frame, rect, {
    id, total: lines.length, autoFocus, focusable: autoFocus || overflows, style: styles.mono ? {} : { fg: PALETTE.body, bg },
    renderViewport(view, offset, api) {
      if (overflows) onScroll?.(api);
      drawNoteLines(frame, view, lines.slice(offset, offset + view.rows), styles, bg);
    },
  });
}

// ---------- Panels: a meter, the lead, a status table, and everything else ----------

export interface JourneyPanelOptions {
  readonly mono?: boolean;
  readonly reserveBottom?: number;
  readonly onScroll?: (api: ScrollApi) => void;
}

interface StatusTable {
  readonly id: string;
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  readonly tones: readonly RowTone[];
  readonly current: string | undefined;
}

interface Panel {
  readonly meter?: { readonly value: number; readonly label: string };
  readonly lead: readonly Note[];
  readonly table?: StatusTable;
  readonly rest: readonly Note[];
  readonly restId: string;
}

function drawStatusTable(frame: Frame, rect: Rect, { id, columns, rows, tones, current }: StatusTable, styles: StraddleStyles) {
  const visible = rect.rows - 1;
  StraddleTable(frame, rect, {
    // A new current row starts a new view, so the row in progress is always the one in sight.
    id: `${id}:${current ?? ''}`, defaultHighlighted: current,
    columns, rows, value: '', loop: false, wheelAsArrows: true, focusable: rows.length > visible, style: styles.base,
  }, content => {
    let x = rect.x;
    for (const { label, width = 0 } of columns) {
      text(frame, x, rect.y, truncate(label, width), styles.label, rect);
      x += width + content.spacing.columnGap;
    }
    const highlighted = Math.max(0, content.api.index());
    const offset = scrollIntoView(content.state.offset, highlighted, visible, rows.length);
    content.state.offset = offset;
    content.api.rows().slice(offset, offset + visible).forEach((row, i) => {
      const line = { ...rect, y: rect.y + 1 + i, rows: 1 };
      Table.Item(content, line, null, { value: row.value, label: row.cells.join(' ') });
      const chosen = content.focused && offset + i === highlighted;
      if (!chosen) text(frame, line.x, line.y, row.cells[0]!, styles.badge(tones[offset + i]!, PALETTE.canvas), line);
    });
  });
}

// Shares the rows above the caller's controls. A lead that does not fit scrolls together with the notes, above the table.
function drawPanel(frame: Frame, rect: Rect, panel: Panel, opts: JourneyPanelOptions = {}): Rect {
  const mono = opts.mono ?? isMonoFrame(frame);
  const styles = createStraddleStyles(mono);
  const reserved = Math.min(rect.rows, opts.reserveBottom ?? 0);
  const { meter, table } = panel;
  const all = [...panel.lead, ...panel.rest];
  const lead = layoutNotes(panel.lead, rect.columns, all);
  const notes = layoutNotes(panel.rest, rect.columns, all);
  const tableRows = table?.rows.length ? table.rows.length + 1 : 0;
  const gap = rect.rows >= 14 ? 1 : 0;
  const free = rect.rows - reserved - (meter ? 1 : 0) - gap * [meter, lead.length, tableRows, notes.length].filter(Boolean).length;
  const pinned = lead.length + Math.min(tableRows, 3) + Math.min(notes.length, 1) <= free;

  let y = rect.y;
  const take = (rows: number): Rect => {
    const part = { ...rect, y, rows };
    y += rows + gap;
    return part;
  };
  const drawText = (rows: number, lines: readonly NoteLine[]) => {
    if (rows > 0) drawNotes(frame, take(rows), { id: panel.restId, lines, styles, bg: PALETTE.canvas, onScroll: opts.onScroll });
  };
  const drawTable = (rows: number) => { if (table && rows > 1) drawStatusTable(frame, take(rows), table, styles); };

  if (meter) {
    const line = take(1);
    const label = sanitizeOneLine(meter.label);
    const bar = Math.max(4, Math.min(32, rect.columns - widthOf(label) - 2));
    drawStraddleMeter(frame, { ...line, columns: bar }, meter.value, { mono });
    text(frame, line.x + bar + 2, line.y, label, styles.muted, line);
  }
  if (pinned) {
    if (lead.length) drawNoteLines(frame, take(lead.length), lead, styles, PALETTE.canvas);
    const left = free - lead.length;
    const shown = Math.min(tableRows, left - Math.min(notes.length, left - 3 >= 2 ? 2 : 1));
    drawTable(shown);
    drawText(Math.min(notes.length, left - Math.max(0, shown)), notes);
  } else {
    const lines = [...lead, ...notes];
    const shown = free >= 5 ? Math.min(tableRows, 2) : 0;
    drawText(Math.min(lines.length, free - shown), lines);
    drawTable(shown);
  }
  const top = Math.min(y, rect.y + rect.rows - reserved);
  return { ...rect, y: top, rows: rect.y + rect.rows - top };
}

const GLYPH: TableColumn = { label: '', width: 1 };

// Explicit widths, one column apart: `fixed` columns first, and the last one takes what is left.
function columnsFor(columns: number, fixed: readonly { readonly label: string; readonly width: number }[], last: string): TableColumn[] {
  const used = fixed.reduce((sum, column) => sum + column.width + 1, GLYPH.width! + 1);
  return [GLYPH, ...fixed, { label: last, width: Math.max(1, columns - used) }];
}

// One column wider than the longest value, which sets it apart from the next column.
const widest = (values: readonly string[], most: number) =>
  Math.min(most, values.reduce((width, value) => Math.max(width, widthOf(sanitizeOneLine(value)) + 1), 1));

export function drawReadinessPanel(
  frame: Frame, rect: Rect, model: ReadinessViewModel,
  opts: JourneyPanelOptions & { readonly tableId?: string } = {},
): Rect {
  const { rows } = model;
  const id = opts.tableId ?? 'journey-readiness';
  const label = widest(rows.map(row => row.label), Math.floor(rect.columns * 0.45));
  const columns = columnsFor(rect.columns, [{ label: 'Check', width: label }], 'Status');
  const room = columns.at(-1)!.width!;
  const inline = (row: typeof rows[number]) => row.detail ? `${row.status} · ${row.detail}` : row.status;
  const fits = (row: typeof rows[number]) => widthOf(inline(row)) <= room && widthOf(row.label) <= label;
  return drawPanel(frame, rect, {
    ...(model.total ? { meter: { value: model.meterValue, label: model.meterLabel } } : {}),
    lead: model.subtitle ? [{ text: model.subtitle }] : [],
    table: {
      id, columns, tones: rows.map(row => row.tone),
      rows: rows.map(row => ({ value: row.id, cells: [row.glyph, row.label, fits(row) ? inline(row) : row.status] })),
      current: rows.find(row => row.glyph === '×' || row.glyph === '▶')?.id,
    },
    rest: [
      // Whatever a table cell cuts off is written out in full.
      ...rows.filter(row => !fits(row)).map((row): Note => ({
        label: row.label, text: row.detail ?? row.status, tone: row.tone === 'danger' || row.tone === 'warning' ? row.tone : 'body',
      })),
      ...model.notices.map((notice): Note => ({ text: notice, tone: 'warning' })),
      ...(model.separateApprovalsNote ? [{ text: model.separateApprovalsNote, tone: 'muted' } as const] : []),
    ],
    restId: `${id}-notes`,
  }, opts);
}

export function drawLiveStatusPanel(
  frame: Frame, rect: Rect, model: LiveStatusViewModel,
  opts: JourneyPanelOptions & { readonly tableId?: string } = {},
): Rect {
  const { steps } = model;
  const id = opts.tableId ?? 'journey-steps';
  const wide = rect.columns >= 116;
  const medium = rect.columns >= 88;
  const title = widest(steps.map(step => step.title), Math.floor(rect.columns * 0.35));
  const handoff = widest(['Handoff', ...steps.map(step => step.handoff)], 30);
  const columns = columnsFor(rect.columns, [
    { label: 'Step', width: title },
    ...(medium ? [{ label: 'Handoff', width: handoff }] : []),
    ...(wide ? [{ label: 'Progress', width: widest(steps.map(step => step.progress), 28) }] : []),
  ], 'File');
  const cut = (step: typeof steps[number]) => !wide || widthOf(step.fileStatus) > columns.at(-1)!.width! || widthOf(step.handoff) > handoff;
  const waiting = model.waitingForUser === 'unknown' ? model.waitingDetail
    : `${model.waitingForUser ? 'Yes' : 'No'}${model.waitingDetail ? `: ${model.waitingDetail}` : ''}`;
  return drawPanel(frame, rect, {
    ...(model.total ? { meter: { value: model.meterValue, label: `${model.completed} of ${model.total} steps` } } : {}),
    lead: [
      ...(model.subtitle ? [{ text: model.subtitle }] : []),
      { label: 'NOW', text: model.currentAction, tone: 'paper' },
      { label: 'WAITING ON YOU', text: waiting, tone: model.waitingForUser === true ? 'warning' : 'body' },
      ...(model.agentLabel && medium ? [{ label: 'AGENT', text: model.agentLabel }] : []),
    ],
    table: {
      id, columns, tones: steps.map(step => step.tone),
      rows: steps.map(step => ({
        value: step.skill,
        cells: [step.mark, step.title, ...(medium ? [step.handoff] : []), ...(wide ? [step.progress] : []), step.fileStatus],
      })),
      current: steps.find(step => step.mark === '▶')?.skill,
    },
    rest: [
      ...steps.filter(step => (step.mark === '▶' || step.tone === 'danger') && cut(step)).map((step): Note => ({
        label: step.title, text: [step.fileStatus, step.handoff, step.progress], tone: step.tone === 'danger' ? 'danger' : 'body',
      })),
      ...(model.eventNote ? [{ text: model.eventNote, tone: 'warning' } as const] : []),
      ...paragraphs(model.notes),
      ...model.readinessSummary.map(([label, value]): Note => ({ label, text: value })),
      { text: model.legend, tone: 'muted' },
    ],
    restId: `${id}-notes`,
  }, opts);
}

export function drawStopRecoveryPanel(
  frame: Frame, rect: Rect, model: StopRecoveryViewModel,
  opts: JourneyPanelOptions & { readonly scrollId?: string } = {},
): Rect {
  const signIn = [model.signInTarget, model.signInReason].filter(value => value !== undefined);
  return drawPanel(frame, rect, {
    lead: [
      { text: `${model.tone === 'success' ? '✓' : '×'} ${model.headline}`, tone: model.tone },
      { label: 'ACTION', text: model.action, tone: 'paper' },
    ],
    ...(model.totalSteps ? {
      meter: { value: model.completedSteps / model.totalSteps, label: `${model.completedSteps} of ${model.totalSteps} steps` },
    } : {}),
    rest: [
      ...(model.summary && model.summary !== model.headline ? [{ label: 'WHY', text: model.summary }] : []),
      ...(signIn.length ? [{ label: 'SIGN IN', text: signIn }] : []),
      ...(model.recheckItems.length ? [{ label: 'RECHECK', text: model.recheckItems }] : []),
      ...(model.keptAnswers.length ? [{ label: 'KEPT', text: model.keptAnswers.join(' · ') }] : []),
      ...(model.changedFiles.length ? [{ label: 'FILES', text: model.changedFiles }] : []),
      { label: 'APPROVALS', text: model.permissionNote },
      ...(model.stepSummary ? [{ label: 'STEPS', text: model.stepSummary }] : []),
      { label: 'TERMINAL', text: model.plainContinueHint },
    ],
    restId: opts.scrollId ?? 'journey-recovery',
  }, opts);
}

// ---------- Choices ----------

interface Choice {
  readonly label: string;
  readonly hint?: string;
  readonly key?: string;
}

interface ChoicesOptions {
  readonly id: string;
  readonly choices: readonly Choice[];
  readonly index: number;
  readonly styles: StraddleStyles;
  readonly onHighlight: (index: number) => void;
  readonly onSelect: (index: number) => void;
}

const HINT_MIN = 12;
const choiceRows = (count: number, rows: number) => Math.min(count, Math.max(3, Math.floor(rows / 3)));

function drawChoices(frame: Frame, rect: Rect, { id, choices, index, styles, onHighlight, onSelect }: ChoicesOptions) {
  if (!choices.length || rect.rows < 1) return;
  const first = Math.max(0, Math.min(index, choices.length - 1) - rect.rows + 1);
  const last = Math.min(choices.length, first + rect.rows);
  const hintAt = choices.reduce((width, { label }) => Math.max(width, widthOf(sanitizeOneLine(label))), 0) + 2;
  StraddleListbox(frame, rect, {
    id, items: choices.map(({ label }, i) => ({ value: String(i), label })), value: '', highlighted: String(index),
    autoFocus: true, wheelAsArrows: true, style: styles.base,
    onHighlight: value => onHighlight(Number(value)),
    onValueChange: value => onSelect(Number(value)),
  }, list => {
    for (let i = first; i < last; i++) {
      const { label, hint, key = '' } = choices[i]!;
      const chosen = i === index;
      Listbox.Item(list, { ...rect, y: rect.y + i - first, rows: 1 }, ({ rect: line }) => {
        const style = chosen ? styles.rowSelected : styles.base;
        const quiet = styles.mono ? style : { fg: PALETTE.label, bg: chosen ? PALETTE.chosen : PALETTE.canvas };
        paint(frame, line, style);
        if (chosen) text(frame, line.x, line.y, '▎', style, line);
        const more = i === first && first > 0 ? '↑' : i === last - 1 && last < choices.length ? '↓' : '';
        const end = line.x + line.columns - (choices.length > rect.rows ? 2 : 0);
        if (more) text(frame, end + 1, line.y, more, quiet, line);
        if (key) text(frame, end - widthOf(key), line.y, key, quiet, line);
        const room = end - line.x - 2 - (key ? widthOf(key) + 1 : 0);
        const shown = truncate(sanitizeOneLine(label), room);
        text(frame, line.x + 2, line.y, shown, style, line);
        // Hints line up unless one long label would push them all out.
        const at = hintAt <= room / 2 ? hintAt : widthOf(shown) + 2;
        if (hint && room - at >= HINT_MIN) text(frame, line.x + 2 + at, line.y, truncate(sanitizeOneLine(hint), room - at), quiet, line);
      }, { value: String(i), label });
    }
  });
}

// ---------- Screen: header, body, footer, dialogs and keys for every guided view ----------

interface DialogSpec {
  readonly id: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly keys: (key: Key) => boolean;
  readonly render: (inner: Rect) => void;
}

interface OpenDialog {
  readonly draw: (frame: Frame) => void;
  // Closes the dialog when a resize leaves no use for it.
  readonly wanted?: (screen: Rect) => boolean;
}

interface ScreenSpec {
  readonly mono?: boolean;
  readonly home: string;
  readonly header: () => { readonly title: string; readonly environment?: WizardEnvironment };
  readonly bindings: readonly KeyBinding[];
  readonly onAction: (action: string) => void;
  readonly escape: () => { readonly label: string; readonly tone?: BadgeTone; readonly run: () => void };
  readonly cancel: () => void;
  readonly toast?: () => ShellToast | undefined;
  readonly body: (frame: Frame, rect: Rect) => void;
}

// Shortens the last hints to their keys, then drops them, so the hints that show are never cut off.
function fitHints(entries: readonly KeyHelpEntry[], room: number): readonly KeyHelpEntry[] {
  const hints = [...entries];
  const width = () => hints.reduce((sum, { keys, description }) => sum + widthOf(`${keys[0]} ${description}`) + 3, -3);
  for (let i = hints.length - 1; i > 0 && width() > room; i--) hints[i] = { ...hints[i]!, description: '' };
  while (hints.length > 1 && width() > room) hints.pop();
  return hints;
}

const letter = (key: string) => [key.toLowerCase(), `shift+${key.toLowerCase()}`];
const NOTES_DIALOG_COLUMNS = 92;
const TITLE_ROWS = 2;

function createScreen(spec: ScreenSpec) {
  const mono = spec.mono ?? isMonoColor();
  const styles = createStraddleStyles(mono);
  const focus = createShellFocus(spec.home);
  let heldReturn: string | undefined;
  let finished: (() => void) | undefined;
  let dialog: OpenDialog | undefined;
  let scroller: ScrollApi | undefined;
  let focusedBeforeTiny: string | undefined;

  const keymap = createKeymap([
    ...spec.bindings,
    { keys: ['pageup', 'pagedown'], action: 'scroll', description: 'Scroll', when: () => scroller !== undefined },
  ]);

  // Every Return passes here before the focused control, so holding it down acts once.
  function swallowHeldReturn(key: Key): boolean {
    if (key.event === 'repeat' && (key.name === 'enter' || key.newline === 'cr')) return true;
    if (!isEnter(key)) return false;
    if (heldReturn) return true;
    heldReturn = heldReturnBase(key);
    return false;
  }

  // Ends the screen once. A held Return is waited out so it cannot answer the prompt that comes next.
  function finish(done: () => void) {
    if (finished) return;
    finished = done;
    if (!heldReturn) done();
  }

  function close() {
    dialog = undefined;
    focus.restore(spec.home);
  }

  function open(draw: OpenDialog['draw'], wanted?: OpenDialog['wanted']) {
    dialog = { draw, wanted };
  }

  function drawDialog(frame: Frame, { id, title, width, height, keys, render }: DialogSpec) {
    StraddleDialog(frame, frame.rect, {
      id, title, open: true, mono, width, height,
      onOpenChange: next => { if (!next) close(); },
      keys: key => swallowHeldReturn(key) || keys(key),
      renderContent: render,
    });
  }

  function openNotes(title: string, notes: () => readonly Note[], toggle: string, wanted?: OpenDialog['wanted']) {
    open(frame => {
      const width = Math.min(NOTES_DIALOG_COLUMNS, frame.rect.columns <= 48 ? frame.rect.columns : frame.rect.columns - 2);
      // The border and padding take four columns.
      const lines = layoutNotes(notes(), width - 4);
      drawDialog(frame, {
        id: 'journey-notes', title, width, height: lines.length + 4,
        keys(key) {
          if (key.event !== 'press' || !(isEnter(key) || matchesShortcut(key, toggle) || matchesShortcut(key, `shift+${toggle}`))) return false;
          close();
          return true;
        },
        render(inner) {
          const rows = Math.max(1, inner.rows - 2);
          drawNotes(frame, { ...inner, rows }, { id: 'journey-notes-text', lines, styles, bg: PALETTE.card, autoFocus: true });
          const hint = lines.length > rows ? '↑↓ PgDn Scroll   Esc Close' : 'Esc Close';
          text(frame, inner.x, inner.y + inner.rows - 1, truncate(hint, inner.columns), styles.panelMuted, inner);
        },
      });
    }, wanted);
  }

  function route(key: Key): boolean {
    if (swallowHeldReturn(key)) return true;
    if (key.name === 'escape') {
      if (key.event === 'press') spec.escape().run();
      return true;
    }
    if (key.name === 'pageup' || key.name === 'pagedown') return scroller?.scroll(key) ?? false;
    if (!pressed(key)) return false;
    const action = keymap.handle(key);
    if (!action || action === 'select') return false;
    spec.onAction(action);
    return true;
  }

  // Returns the title when the header has no room for it, so the body can lead with it instead.
  function drawHeader(frame: Frame, rect: Rect, margin: number): string {
    const { environment, ...header } = spec.header();
    const title = sanitizeOneLine(header.title);
    paint(frame, rect, styles.chrome);
    const line = inset({ ...rect, rows: 1 }, [0, margin]);
    let room = line.columns - 2;
    if (environment) {
      const cue = styles.environmentCue(environment, PALETTE.well);
      const value = rect.columns >= 80 ? cue.label : cue.shortLabel;
      text(frame, line.x + line.columns - widthOf(value), line.y, value, cue.style, line);
      room -= widthOf(value) + 2;
    }
    const fits = widthOf(title) <= room;
    const full = `Straddle Wizard · ${title}`;
    text(frame, line.x, line.y, '◆', styles.badge('wizard', PALETTE.well), line);
    text(frame, line.x + 2, line.y, !fits ? 'Straddle Wizard' : widthOf(full) <= room ? full : title, styles.chromeStrong, line);
    if (rect.rows > 1) text(frame, rect.x, rect.y + 1, '─'.repeat(rect.columns), styles.hairline, rect);
    return fits ? '' : title;
  }

  function drawFooter(frame: Frame, rect: Rect, margin: number) {
    const { label, tone } = spec.escape();
    const exit = `Esc ${label}`;
    const hints = keymap.help().map(entry => ({ ...entry, keys: [
      entry.action === 'scroll' ? 'PgDn' : entry.action === 'select' ? 'enter' : entry.keys[0]!.toUpperCase(),
    ] }));
    drawShellFooter(frame, rect, {
      mono, toast: spec.toast?.(), rightHint: exit, ...(tone ? { rightHintTone: tone } : {}),
      entries: fitHints(hints, rect.columns - margin * 2 - widthOf(exit) - 2),
    });
  }

  function view(frame: Frame) {
    if (heldReturn) {
      if (frame.held(heldReturn)) frame.animate();
      else {
        heldReturn = undefined;
        if (finished) queueMicrotask(finished);
      }
    }
    scroller = undefined;
    paint(frame, frame.rect, styles.base);
    const { columns, rows } = frame.rect;
    if (tooSmall(frame.rect)) {
      if (!dialog) focusedBeforeTiny ??= frame.focused || undefined;
      text(frame, 0, 0, `Resize to ${TUI_MIN_COLUMNS}×${TUI_MIN_ROWS}`, styles.heading);
      text(frame, 0, 1, `Esc ${spec.escape().label}`, styles.muted);
      return;
    }
    if (focusedBeforeTiny) {
      focus.request(focusedBeforeTiny);
      focusedBeforeTiny = undefined;
    }

    const margin = columns < 60 ? 1 : 2;
    const headerRows = rows < 16 ? 1 : 2;
    const pad = rows < 20 ? 0 : 1;
    const long = drawHeader(frame, { x: 0, y: 0, columns, rows: headerRows }, margin);
    const body = { x: margin, y: headerRows + pad, columns: columns - margin * 2, rows: rows - headerRows - pad - 1 };
    const heading = long ? wrap(long, body.columns).slice(0, TITLE_ROWS) : [];
    heading.forEach((line, i) => text(frame, body.x, body.y + i, line, styles.heading, body));
    const below = heading.length ? heading.length + pad : 0;
    spec.body(frame, { ...body, y: body.y + below, rows: body.rows - below });
    drawFooter(frame, { x: 0, y: rows - 1, columns, rows: 1 }, margin);

    // Shortcuts and paging act before the focused list sees the key. An open dialog sits above this layer.
    frame.layers.push({
      id: 'journey-keys-first', owner: '', rect: frame.rect, modal: false, contains: null,
      keysFirst: route, keysFirstOwner: '', keys: null, keysOwner: '',
      onEscape: null, onEscapeOwner: '', onOutsidePress: null, onOutsidePressOwner: '',
      initialFocus: '', finalFocus: '', restoreFocus: false,
    });
    if (dialog?.wanted?.(frame.rect) === false) close();
    focus.syncDialog(frame, dialog !== undefined);
    dialog?.draw(frame);
  }

  function appOptions(streams: JourneyTuiStreamOptions = {}) {
    return createShellOptions({
      tabs: [], mono, input: streams.input, output: streams.output, view, onExit: spec.cancel,
      // The layer above takes every key it can. Only a terminal too small to draw it leaves one here.
      keys(key, frame) {
        if (!tooSmall(frame.rect)) return false;
        if (key.event === 'press' && key.name === 'escape') spec.escape().run();
        return true;
      },
    });
  }

  const headless = appOptions();
  return {
    mono, styles, finish, open, close, drawDialog, openNotes, appOptions, view: headless.view, keys: headless.keys!,
    onScroll: (api: ScrollApi) => { scroller = api; },
  };
}

type Screen = ReturnType<typeof createScreen>;

const paragraphs = (lines: readonly string[]) => lines.map((line): Note => ({ text: line }));
const bullets = (lines: readonly string[]) => lines.map((line): Note => ({ text: line, bullet: true }));
const SELECT: KeyBinding = { keys: 'enter', action: 'select', description: 'Select' };

// Runs one screen until it answers. The terminal is back in line mode, with typed-ahead keys dropped, before this resolves.
async function present<T>(
  cancelled: T, streams: JourneyTuiStreamOptions, build: (mono: boolean, answer: (value: T) => void) => Pick<Screen, 'appOptions'>,
): Promise<T> {
  if (streams.signal?.aborted) return cancelled;
  let result = cancelled;
  const { app, stopped } = launch(streams, build(streams.mono ?? isMonoColor(streams.env), value => {
    result = value;
    app.stop();
  }));
  streams.signal?.addEventListener('abort', app.stop, { once: true });
  await stopped;
  streams.signal?.removeEventListener('abort', app.stop);
  return result;
}

function launch(streams: JourneyTuiStreamOptions, screen: Pick<Screen, 'appOptions'>) {
  const { exitCode } = process;
  const app = runApp(screen.appOptions(streams));
  const stopped = app.done().then(async code => {
    // tui also stops when Ctrl+C is released, and marks the process as interrupted. The caller decides that here.
    if (code) process.exitCode = exitCode;
    await discardPending(streams.input ?? process.stdin);
  });
  return { app, stopped };
}

// ---------- Readiness ----------

interface ReadinessOptions<T extends string> {
  readonly mono?: boolean;
  readonly onSelect?: (value: T | null) => void;
}

function readinessScreen<T extends string>(initial: ReadinessViewModel<T>, opts: ReadinessOptions<T>) {
  let model = initial;
  let index = model.defaultIndex;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    screen.finish(() => opts.onSelect?.(null));
  };
  const screen = createScreen({
    mono: opts.mono, home: 'journey-actions', cancel,
    header: () => model,
    bindings: [{ ...SELECT, when: () => model.actions.length > 0 }],
    onAction() { },
    escape: () => ({ label: 'Cancel', run: cancel }),
    toast: () => cancelled ? { text: 'Cancelling…', tone: 'warning' } : undefined,
    body(frame, rect) {
      const { actions } = model;
      const below = drawReadinessPanel(frame, rect, model, {
        mono: screen.mono, reserveBottom: choiceRows(actions.length, rect.rows), onScroll: screen.onScroll,
      });
      drawChoices(frame, below, {
        id: 'journey-actions', choices: actions, index, styles: screen.styles,
        onHighlight: next => { index = next; },
        onSelect: next => screen.finish(() => opts.onSelect?.(actions[next]!.value)),
      });
    },
  });
  const update = (next: ReadinessViewModel<T>) => {
    if (!model.actions.length || index >= next.actions.length) index = next.defaultIndex;
    model = next;
  };
  return { ...screen, update };
}

export function createReadinessController<T extends string>(
  model: ReadinessViewModel<T>, opts: ReadinessOptions<T> = {},
): JourneyScreenController & { readonly update: (next: ReadinessViewModel<T>) => void } {
  return readinessScreen(model, opts);
}

export function runReadinessPromptTui<T extends string>(
  model: ReadinessViewModel<T>, opts: JourneyTuiStreamOptions = {},
): Promise<T | null> {
  return present<T | null>(null, opts, (mono, onSelect) => readinessScreen(model, { mono, onSelect }));
}

export function startLiveReadinessTui(
  initial: ReadinessViewModel, opts: JourneyTuiStreamOptions & { readonly onCancel?: () => void } = {},
): { readonly update: (next: ReadinessViewModel) => void; readonly stop: () => Promise<void> } {
  const screen = readinessScreen(initial, { mono: opts.mono ?? isMonoColor(opts.env), onSelect: () => opts.onCancel?.() });
  const { app, stopped } = launch(opts, screen);
  const stop = () => {
    app.stop();
    return stopped;
  };
  if (opts.signal?.aborted) app.stop();
  opts.signal?.addEventListener('abort', app.stop, { once: true });
  void stopped.then(() => opts.signal?.removeEventListener('abort', app.stop));
  return {
    update(next) {
      screen.update(next);
      app.redraw();
    },
    stop,
  };
}

// ---------- Live status ----------

export type LiveStatusTuiOutcome<T extends string> =
  | { readonly kind: 'select'; readonly value: T | null }
  | { readonly kind: 'shortcut'; readonly key: string };

interface LiveStatusOptions<T extends string> {
  readonly mono?: boolean;
  readonly detailsLines?: readonly string[];
  readonly privacyLines?: readonly string[];
  readonly onSelect?: (value: T | null) => void;
  readonly onShortcut?: (key: string) => void;
}

const SHORTCUT = 'shortcut:';

function shortcutBindings(shortcuts: readonly { readonly key: string; readonly label: string }[], taken: readonly KeyBinding[]): KeyBinding[] {
  const used = new Set(taken.flatMap(binding => binding.keys));
  return shortcuts.filter(({ key }) => !used.has(key.toLowerCase()))
    .map(({ key, label }) => ({ keys: letter(key), action: `${SHORTCUT}${key}`, description: label }));
}

function liveStatusScreen<T extends string>(model: LiveStatusViewModel<T>, opts: LiveStatusOptions<T>) {
  const { actions } = model;
  const { detailsLines = [], privacyLines = [] } = opts;
  let index = model.defaultIndex;
  const own: KeyBinding[] = [
    ...(detailsLines.length ? [{ keys: letter('d'), action: 'details', description: 'Details' }] : []),
    ...(privacyLines.length ? [{ keys: letter('p'), action: 'privacy', description: 'Privacy' }] : []),
  ];
  const cancel = () => screen.finish(() => opts.onSelect?.(null));
  const screen = createScreen({
    mono: opts.mono, home: 'journey-actions', cancel,
    header: () => model,
    bindings: [...(actions.length ? [SELECT] : []), ...shortcutBindings(model.shortcuts, own), ...own],
    onAction(action) {
      if (action === 'details') screen.openNotes('Details', () => bullets(detailsLines), 'd');
      else if (action === 'privacy') screen.openNotes('Privacy and data', () => bullets(privacyLines), 'p');
      else screen.finish(() => opts.onShortcut?.(action.slice(SHORTCUT.length)));
    },
    escape: () => ({ label: 'Stop', run: cancel }),
    body(frame, rect) {
      const below = drawLiveStatusPanel(frame, rect, model, {
        mono: screen.mono, reserveBottom: choiceRows(actions.length, rect.rows), onScroll: screen.onScroll,
      });
      drawChoices(frame, below, {
        id: 'journey-actions', choices: actions, index, styles: screen.styles,
        onHighlight: next => { index = next; },
        onSelect: next => screen.finish(() => opts.onSelect?.(actions[next]!.value)),
      });
    },
  });
  return screen;
}

export function createLiveStatusController<T extends string>(
  model: LiveStatusViewModel<T>, opts: LiveStatusOptions<T> = {},
): JourneyScreenController {
  return liveStatusScreen(model, opts);
}

export function runLiveStatusTui<T extends string>(
  model: LiveStatusViewModel<T>,
  opts: JourneyTuiStreamOptions & Pick<LiveStatusOptions<T>, 'detailsLines' | 'privacyLines'> = {},
): Promise<LiveStatusTuiOutcome<T>> {
  return present<LiveStatusTuiOutcome<T>>({ kind: 'select', value: null }, opts, (mono, answer) => liveStatusScreen(model, {
    mono, detailsLines: opts.detailsLines, privacyLines: opts.privacyLines,
    onSelect: value => answer({ kind: 'select', value }),
    onShortcut: key => answer({ kind: 'shortcut', key }),
  }));
}

// ---------- Stop recovery ----------

interface StopRecoveryOptions {
  readonly mono?: boolean;
  readonly reportLines?: readonly string[];
  readonly onSelect?: (action: StopRecoveryActionId) => void;
}

const RECOVERY_HINTS: Record<Exclude<StopRecoveryActionId, 'stop'>, string> = {
  reconnect: 'Reconnect', retry: 'Retry', report: 'Report', log: 'Log', edit: 'Edit',
};

function stopRecoveryScreen(model: StopRecoveryViewModel, opts: StopRecoveryOptions) {
  const { actions } = model;
  const { reportLines = [] } = opts;
  let index = Math.max(0, actions.findIndex(action => action.primary));
  const choose = (id: StopRecoveryActionId) => {
    if (id === 'report' && reportLines.length) screen.openNotes('Run report', () => paragraphs(reportLines), 'v');
    else screen.finish(() => opts.onSelect?.(id));
  };
  const stop = () => choose('stop');
  const screen = createScreen({
    mono: opts.mono, home: 'journey-actions', cancel: stop,
    header: () => ({ title: model.kind === 'complete' ? 'Run complete' : model.step ? `${model.stepTitle} stopped` : 'Run stopped' }),
    bindings: [SELECT, ...actions.flatMap(({ id, key }) =>
      id === 'stop' ? [] : [{ keys: letter(key), action: id, description: RECOVERY_HINTS[id] }])],
    onAction: action => choose(action as StopRecoveryActionId),
    escape: () => ({ label: model.kind === 'complete' ? 'Exit' : 'Stop', run: stop }),
    body(frame, rect) {
      const below = drawStopRecoveryPanel(frame, rect, model, {
        mono: screen.mono, reserveBottom: choiceRows(actions.length, rect.rows), onScroll: screen.onScroll,
      });
      drawChoices(frame, below, {
        id: 'journey-actions', choices: actions, index, styles: screen.styles,
        onHighlight: next => { index = next; },
        onSelect: next => choose(actions[next]!.id),
      });
    },
  });
  return screen;
}

export function createStopRecoveryController(model: StopRecoveryViewModel, opts: StopRecoveryOptions = {}): JourneyScreenController {
  return stopRecoveryScreen(model, opts);
}

export function runStopRecoveryTui(
  model: StopRecoveryViewModel, opts: JourneyTuiStreamOptions & Pick<StopRecoveryOptions, 'reportLines'> = {},
): Promise<StopRecoveryActionId> {
  return present<StopRecoveryActionId>('stop', opts, (mono, onSelect) =>
    stopRecoveryScreen(model, { mono, reportLines: opts.reportLines, onSelect }));
}

// ---------- Answer revision ----------

export type AnswerRevisionTuiOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'delegate'; readonly key: RevisionFieldKey };

interface AnswerRevisionOptions {
  readonly getModel: () => RevisionViewModel;
  readonly onApplyChoice: (key: RevisionFieldKey, value: string) => void;
  readonly onApplyContext?: (language: string, framework: string) => void;
  readonly onDelegate?: (key: RevisionFieldKey) => void;
  readonly onRevert: () => void;
  readonly onDone: () => void;
  readonly mono?: boolean;
}

const REVISION_TABLE = 'journey-answers';
const FIELD_OPTIONS = 'journey-field-options';
const LANGUAGES = 'journey-languages';
const FRAMEWORK = 'journey-framework';

function impactCount({ changed, needsDecision }: RevisionImpact): string {
  const parts = [
    ...(changed.length ? [`${changed.length} changed`] : []),
    ...(needsDecision.length ? [`${needsDecision.length} follow-up`] : []),
  ];
  return parts.join(' · ') || 'No changes';
}

function impactNotes({ impact, planLog }: RevisionViewModel): Note[] {
  const block = (title: string, tone: RowTone, values: readonly Note[]): Note[] =>
    values.length ? [{ text: title, tone }, ...values, { text: '' }] : [];
  const notes = [
    ...block('CHANGED', 'wizard', impact.changed.map(({ label, from, to }) => ({ text: `${label}: ${from} → ${to}` }))),
    ...block('FOLLOW-UP', 'warning', impact.needsDecision.map(({ label, reason }) => ({ text: `${label}: ${reason}` }))),
    ...block('SCOPE', 'paper', paragraphs(impact.scopeLines)),
    ...block('EVENTS', 'paper', paragraphs([impact.eventsSummary])),
    ...block('KEPT', 'paper', impact.kept.map(({ label, value }) => ({ text: `${label}: ${value}`, tone: 'muted' }))),
    ...block('PLAN DECISIONS', 'paper', (planLog?.rows ?? []).map(row => ({
      text: `${row.kind === 'answer' ? '✓' : row.kind === 'open' ? '○' : '·'} ${row.topic}: ${row.answer || 'open'}`, tone: 'muted',
    }))),
  ];
  return notes.slice(0, -1);
}

function answerRevisionScreen(opts: AnswerRevisionOptions) {
  let highlighted: RevisionFieldKey | undefined;
  const model = () => opts.getModel();
  const done = () => screen.finish(opts.onDone);

  function openChoice(row: RevisionFieldRow) {
    const options = row.options!;
    let pending = options.some(option => option.value === row.currentValue) ? row.currentValue! : options[0]!.value;
    const apply = () => {
      opts.onApplyChoice(row.key, pending);
      screen.close();
    };
    screen.open(frame => {
      const width = Math.min(76, frame.rect.columns - (frame.rect.columns <= 48 ? 0 : 2));
      const hint = layoutNotes(paragraphs([options.find(option => option.value === pending)?.hint ?? '']), width - 4);
      // Room for the longest hint, so moving through the options never resizes the dialog.
      const hintRows = options.reduce((rows, option) => Math.max(rows, option.hint ? layoutNotes(paragraphs([option.hint]), width - 4).length : 0), 0);
      screen.drawDialog(frame, {
        id: 'journey-field', title: row.label, width, height: options.length + (hintRows ? hintRows + 1 : 0) + 4,
        keys(key) {
          if (!isEnter(key)) return false;
          apply();
          return true;
        },
        render(inner) {
          const listed = Math.min(options.length, Math.max(1, inner.rows - 1 - Math.min(hintRows, 2)));
          StraddleRadioGroup(frame, { ...inner, rows: listed }, {
            id: FIELD_OPTIONS, label: row.label, value: pending, autoFocus: true, style: screen.styles.panel,
            items: options.map(({ value, label, tag }) => ({ value, label: tag ? `${label} (${tag})` : label })),
            onValueChange(value, { key }) {
              pending = value;
              if (key?.mouse) apply();
            },
          });
          const left = inner.rows - 1 - listed;
          const gap = left > hint.length ? 1 : 0;
          drawNoteLines(frame, { ...inner, y: inner.y + listed + gap, rows: Math.max(0, left - gap) }, hint, screen.styles, PALETTE.card);
          text(frame, inner.x, inner.y + inner.rows - 1, truncate('↑↓ Choose   Enter Apply   Esc Cancel', inner.columns), screen.styles.panelMuted, inner);
        },
      });
    });
  }

  function openContext(editor: RevisionContextEditorModel) {
    const known = (value: string) => value && value !== 'unknown';
    const languages = !known(editor.language) || editor.languages.includes(editor.language)
      ? editor.languages : [editor.language, ...editor.languages];
    let language = languages.includes(editor.language) ? editor.language : languages[0] ?? editor.language;
    let framework = known(editor.framework) ? editor.framework : '';
    screen.open(frame => {
      const { panel, panelMuted, badge } = screen.styles;
      const label = badge('paper', PALETTE.card);
      screen.drawDialog(frame, {
        id: 'journey-context', title: 'Language and framework', width: 60, height: languages.length + 7,
        keys(key) {
          if (!isEnter(key)) return false;
          if (frame.focused.startsWith(LANGUAGES)) frame.focus(FRAMEWORK);
          else {
            // A blank framework keeps the current one, as it does in plain output.
            opts.onApplyContext!(language, framework.trim() || editor.framework);
            screen.close();
          }
          return true;
        },
        render(inner) {
          const listed = Math.max(1, Math.min(languages.length, inner.rows - 4));
          const at = (row: number) => ({ ...inner, y: inner.y + row, rows: 1 });
          text(frame, inner.x, inner.y, 'Language', label, inner);
          StraddleRadioGroup(frame, { ...at(1), rows: listed }, {
            id: LANGUAGES, label: 'Language', value: language, autoFocus: true, style: panel,
            items: languages.map(value => ({ value, label: value })), onValueChange: value => { language = value; },
          });
          text(frame, inner.x, inner.y + listed + 1, 'Framework', label, inner);
          StraddleInput(frame, at(listed + 2), {
            id: FRAMEWORK, label: 'Framework', value: framework, placeholder: `Leave blank to keep ${editor.framework}`, mono: screen.mono,
            onValueChange: value => { framework = sanitizeOneLine(value); },
          });
          text(frame, inner.x, inner.y + inner.rows - 1, truncate('Tab Next   Enter Apply   Esc Cancel', inner.columns), panelMuted, inner);
        },
      });
    });
  }

  function edit(key: RevisionFieldKey) {
    const { rows, contextEditor } = model();
    const row = rows.find(item => item.key === key);
    if (!row) return;
    highlighted = key;
    if (key === 'context' && contextEditor && opts.onApplyContext) openContext(contextEditor);
    else if (row.options?.length) openChoice(row);
    else screen.finish(() => opts.onDelegate?.(key));
  }

  // Below this width the inspector is a dialog. Above it, a pane beside the table.
  const isNarrow = ({ columns }: Rect) => columns < INSPECTOR_INLINE_MIN_COLUMNS;
  let narrow = false;
  const digits = Array.from({ length: 9 }, (_, i): KeyBinding => (
    { keys: String(i + 1), action: `edit:${i + 1}`, when: () => model().rows.some(row => row.index === i + 1) }));
  const screen = createScreen({
    mono: opts.mono, home: REVISION_TABLE,
    // Ctrl+C leaves without keeping edits nobody confirmed.
    cancel() {
      if (model().dirty) opts.onRevert();
      done();
    },
    header: model,
    bindings: [
      { keys: 'enter', action: 'select', description: 'Edit' },
      { keys: letter('d'), action: 'done', description: 'Done' },
      { keys: 'f7', action: 'inspector', description: 'Inspector', when: () => narrow },
      { keys: letter('p'), action: 'privacy', description: 'Privacy', when: () => Boolean(model().privacyLines?.length) },
      ...digits,
    ],
    onAction(action) {
      if (action === 'done') done();
      else if (action === 'privacy') screen.openNotes('Privacy and data', () => bullets(model().privacyLines ?? []), 'p');
      else if (action === 'inspector') screen.openNotes('Inspector', () => impactNotes(model()), 'f7', isNarrow);
      else edit(model().rows.find(row => row.index === Number(action.slice('edit:'.length)))!.key);
    },
    escape: () => model().dirty ? { label: 'Revert', tone: 'warning', run: opts.onRevert } : { label: 'Done', run: done },
    body(frame, rect) {
      const { rows, impact } = model();
      narrow = isNarrow(frame.rect);
      let main = rect;
      if (!narrow) {
        const width = Math.max(30, Math.min(48, Math.floor(frame.rect.columns * 0.34)));
        const pane = { x: frame.rect.columns - width, y: rect.y, columns: width, rows: rect.rows };
        main = { ...rect, columns: rect.columns - width };
        paint(frame, pane, screen.styles.panel);
        const inner = inset(pane, [0, 1]);
        text(frame, inner.x, inner.y, truncate(`Inspector · ${impactCount(impact)}`, inner.columns), screen.styles.badge('paper', PALETTE.card), inner);
        const notes = { ...inner, y: inner.y + 2, rows: inner.rows - 2 };
        drawNotes(frame, notes, {
          id: 'journey-inspector', lines: layoutNotes(impactNotes(model()), notes.columns), styles: screen.styles, bg: PALETTE.card, onScroll: screen.onScroll,
        });
      }

      const stateColumn = main.columns >= 56 ? 6 : 1;
      const labelColumn = widest(rows.map(row => row.label), Math.floor(main.columns * 0.45));
      const table = { ...main, rows: Math.min(rows.length + 1, main.rows - 2) };
      if (!rows.some(row => row.key === highlighted)) highlighted = rows[0]?.key;
      StraddleTable(frame, table, {
        id: REVISION_TABLE, label: 'Answers', value: '', highlighted, autoFocus: true, wheelAsArrows: true, style: screen.styles.base,
        columns: [
          GLYPH, { label: 'Answer', width: labelColumn },
          { label: 'Value', width: Math.max(1, main.columns - labelColumn - stateColumn - 4) }, { label: '', width: stateColumn },
        ],
        rows: rows.map(row => ({
          value: row.key, cells: [String(row.index), row.label, row.valueLabel, row.changed ? (stateColumn > 1 ? 'Edited' : '•') : ''],
        })),
        onHighlight: value => { highlighted = value as RevisionFieldKey; },
        onValueChange: value => edit(value as RevisionFieldKey),
      });

      const bottom = main.y + main.rows;
      let y = table.y + table.rows;
      if (bottom - y >= 4) y += 1;
      if (narrow) {
        const tone: RowTone = impact.needsDecision.length ? 'warning' : impact.changed.length ? 'wizard' : 'muted';
        text(frame, main.x, y, truncate(impactCount(impact), main.columns), screen.styles.badge(tone, PALETTE.canvas), main);
        y += bottom - y >= 3 ? 2 : 1;
      }
      StraddleButton(frame, { ...main, y, columns: Math.min(18, main.columns), rows: 1 }, {
        id: 'journey-done', label: 'D Done editing', primary: true, mono: screen.mono, onPress: done,
      });
    },
  });
  return screen;
}

export function createAnswerRevisionController(opts: AnswerRevisionOptions): JourneyScreenController {
  return answerRevisionScreen(opts);
}

export function runAnswerRevisionTui(
  opts: JourneyTuiStreamOptions & Pick<AnswerRevisionOptions, 'getModel' | 'onApplyChoice' | 'onApplyContext' | 'onRevert'>,
): Promise<AnswerRevisionTuiOutcome> {
  return present<AnswerRevisionTuiOutcome>({ kind: 'done' }, opts, (mono, answer) => answerRevisionScreen({
    mono, getModel: opts.getModel, onApplyChoice: opts.onApplyChoice, onApplyContext: opts.onApplyContext, onRevert: opts.onRevert,
    onDelegate: key => answer({ kind: 'delegate', key }),
    onDone: () => answer({ kind: 'done' }),
  }));
}

// ---------- Agent and mode pickers ----------

export type PickerTuiOutcome<T> =
  | { readonly kind: 'select'; readonly value: T | null }
  | { readonly kind: 'shortcut'; readonly key: string };

interface PickerOptions<T> {
  readonly mono?: boolean;
  readonly onSelect?: (value: T | null) => void;
  readonly onShortcut?: (key: string) => void;
}

function pickerScreen<T>(model: JourneyPickerViewModel<T>, opts: PickerOptions<T>) {
  const { options, privacyLines = [], nestedAgent } = model;
  let index = Math.max(0, Math.min(model.defaultIndex, options.length - 1));
  const notice = model.notice ?? (nestedAgent
    ? `Wizard is running inside ${CLIENT_LABEL[nestedAgent]}. Hand off to this session to avoid starting a second agent inside it.` : undefined);
  const own: KeyBinding[] = privacyLines.length ? [{ keys: letter('p'), action: 'privacy', description: 'Privacy' }] : [];
  const cancel = () => screen.finish(() => opts.onSelect?.(null));
  const screen = createScreen({
    mono: opts.mono, home: 'journey-picker', cancel,
    header: () => model,
    bindings: [SELECT, ...shortcutBindings(model.shortcuts ?? [], own), ...own],
    onAction(action) {
      if (action === 'privacy') screen.openNotes('Privacy and data', () => bullets(privacyLines), 'p');
      else screen.finish(() => opts.onShortcut?.(action.slice(SHORTCUT.length)));
    },
    escape: () => ({ label: 'Cancel', run: cancel }),
    body(frame, rect) {
      const inlineHints = rect.columns >= 72;
      const option = options[index];
      const detail = option?.detail ?? (inlineHints ? undefined : option?.hint);
      const detailLines = detail ? layoutNotes([{ text: detail, tone: 'muted' }], rect.columns) : [];
      const detailRows = Math.min(detailLines.length, Math.max(2, Math.floor(rect.rows / 4)));
      const below = drawPanel(frame, rect, {
        lead: [
          ...(model.subtitle ? [{ text: model.subtitle }] : []),
          ...(notice ? [{ text: notice, tone: 'warning' } as const] : []),
        ],
        rest: [], restId: 'journey-picker-notes',
      }, { mono: screen.mono, reserveBottom: choiceRows(options.length, rect.rows) + detailRows, onScroll: screen.onScroll });
      const list = { ...below, rows: Math.min(options.length, below.rows - detailRows) };
      drawChoices(frame, list, {
        id: 'journey-picker', index, styles: screen.styles,
        choices: options.map(({ label, tag, hint }) => ({ label: tag ? `${label} (${tag})` : label, ...(inlineHints && hint ? { hint } : {}) })),
        onHighlight: next => { index = next; },
        onSelect: next => screen.finish(() => opts.onSelect?.(options[next]!.value)),
      });
      const left = below.rows - list.rows;
      const gap = left > detailRows ? 1 : 0;
      const area = { ...below, y: list.y + list.rows + gap, rows: Math.min(left - gap, detailLines.length) };
      if (area.rows > 0) {
        drawNotes(frame, area, { id: `journey-picker-detail:${index}`, lines: detailLines, styles: screen.styles, bg: PALETTE.canvas, onScroll: screen.onScroll });
      }
    },
  });
  return screen;
}

export function createPickerController<T>(model: JourneyPickerViewModel<T>, opts: PickerOptions<T> = {}): JourneyScreenController {
  return pickerScreen(model, opts);
}

export function runPickerTui<T>(model: JourneyPickerViewModel<T>, opts: JourneyTuiStreamOptions = {}): Promise<PickerTuiOutcome<T>> {
  return present<PickerTuiOutcome<T>>({ kind: 'select', value: null }, opts, (mono, answer) => pickerScreen(model, {
    mono,
    onSelect: value => answer({ kind: 'select', value }),
    onShortcut: key => answer({ kind: 'shortcut', key }),
  }));
}
