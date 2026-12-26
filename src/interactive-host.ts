import { inset, paint, text, truncate, widthOf, wrap, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import { MAX_ONE_LINE } from './interactive-models.ts';
import { createScreen, drawNotes, layoutNotes, letter, type DialogSpec, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import type { Input, Output } from './terminal.ts';
import { isEnter } from './tui-app.ts';
import { INSPECTOR_INLINE_MIN_COLUMNS, StraddleButton, StraddleDialog, StraddleListbox, StraddleMarkdown } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

// ---------- One view, two hosts: a Workbench tab, or a full-screen command ----------

export interface ViewAction {
  readonly key: string;
  readonly run: () => void;
}

export interface InteractiveView<C> {
  readonly focusTarget: () => string;
  readonly render: (frame: Frame, rect: Rect, ctx: C) => void;
  readonly renderInspector?: (frame: Frame, rect: Rect, ctx: C) => void;
  // A text field has the focus, so letters are text and not shortcuts.
  readonly typing: () => boolean;
  readonly actions: (ctx: C) => readonly ViewAction[];
  readonly dialogOpen: () => boolean;
  readonly dialog?: (frame: Frame, ctx: C) => DialogSpec | undefined;
}

export function pressViewKey<C>(view: InteractiveView<C>, key: Key, ctx: C): boolean {
  if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
  const action = view.actions(ctx).find(item => item.key === key.text.toLowerCase());
  action?.run();
  return action !== undefined;
}

export function drawViewDialog<C>(frame: Frame, bounds: Rect, view: InteractiveView<C>, ctx: C, mono: boolean): void {
  const spec = view.dialog?.(frame, ctx);
  if (!spec) return;
  const { id, title, width, height, keys, render } = spec;
  StraddleDialog(frame, bounds, { id, title, open: true, mono, width, height, keys, renderContent: render });
}

// ---------- Fields: a label column, and rows that give way when the terminal is short ----------

const LABEL_COLUMNS = 12;
const LABELS_MIN_COLUMNS = 56;

export interface Field {
  // An empty label lines up with the values above it when there is room.
  readonly label?: string;
  readonly rows: number;
  // The fewest rows it can live with. Fields with the lowest `yields` give way first.
  readonly min?: number;
  readonly yields?: number;
  // Goes straight to `min`, because part of it would read as cut off.
  readonly whole?: boolean;
  readonly gapAfter?: boolean;
  readonly draw: (rect: Rect) => void;
}

// The rows each field gets, and the rows left over for gaps.
function shareRows(fields: readonly Field[], available: number): { readonly rows: readonly number[]; readonly spare: number } {
  const rows = fields.map(field => field.rows);
  let spare = available - rows.reduce((sum, count) => sum + count, 0);
  const flexible = fields.map((field, index) => ({ index, field, min: field.min ?? field.rows })).sort((a, b) => (a.field.yields ?? 0) - (b.field.yields ?? 0));
  for (const { index, field, min } of flexible) {
    if (spare >= 0) break;
    const given = field.whole ? field.rows - min : Math.min(-spare, field.rows - min);
    rows[index]! -= given;
    spare += given;
  }
  // A big field that gave way can leave room for a smaller one that went before it.
  for (const { index, field } of flexible.reverse()) {
    const taken = field.rows - rows[index]!;
    if (taken <= Math.max(0, spare)) {
      rows[index] = field.rows;
      spare -= taken;
    }
  }
  return { rows, spare };
}

function drawField(frame: Frame, area: Rect, { label, draw }: Field, styles: StraddleStyles) {
  const indent = label || (label === '' && area.columns >= LABELS_MIN_COLUMNS) ? LABEL_COLUMNS : 0;
  if (label) text(frame, area.x, area.y, truncate(label, LABEL_COLUMNS - 1), styles.label, area);
  draw({ ...area, x: area.x + indent, columns: area.columns - indent });
}

export function drawFields(frame: Frame, rect: Rect, fields: readonly Field[], styles: StraddleStyles) {
  const { rows, spare } = shareRows(fields, rect.rows);
  let gaps = spare;
  let y = rect.y;
  fields.forEach((field, index) => {
    const area = { ...rect, y, rows: Math.min(rows[index]!, rect.y + rect.rows - y) };
    if (area.rows < 1) return;
    drawField(frame, area, field, styles);
    y += area.rows;
    if (field.gapAfter && gaps > 0) {
      y += 1;
      gaps -= 1;
    }
  });
}

export const focusIn = (frame: Frame | undefined, ids: readonly string[]) => ids.some(id => frame?.focused.startsWith(`${id}/`));

export const valueColumns = (columns: number) => columns - (columns >= LABELS_MIN_COLUMNS ? LABEL_COLUMNS : 0);

export const lengthOfMax = (value: string) => `${value.replace(/\s+/g, ' ').trim().length}/${MAX_ONE_LINE}`;

export function drawWrapped(frame: Frame, rect: Rect, value: string, style: StyleInput) {
  const lines = wrap(sanitizeOneLine(value), rect.columns);
  lines.slice(0, rect.rows).forEach((line, i) => {
    const cut = i === rect.rows - 1 && lines.length > rect.rows;
    text(frame, rect.x, rect.y + i, cut ? truncate(`${line}…`, rect.columns) : line, style, rect);
  });
}

// Shows the end of a path, where the new folder's name is.
export function keepEnd(value: string, columns: number): string {
  const letters = [...value];
  let width = widthOf(value);
  if (width <= columns) return value;
  let from = 0;
  while (from < letters.length && width > columns - 1) width -= widthOf(letters[from++]!);
  return `…${letters.slice(from).join('')}`;
}

export function problemField(frame: Frame, columns: number, problem: string | undefined, styles: StraddleStyles): Field[] {
  if (!problem) return [];
  const line = `× ${problem}`;
  return [{
    label: '', rows: wrap(line, valueColumns(columns)).length, min: 1, yields: 9, gapAfter: true,
    draw: area => drawWrapped(frame, area, line, styles.badge('danger', PALETTE.canvas)),
  }];
}

export function productionField(frame: Frame, environment: WizardEnvironment, styles: StraddleStyles): Field[] {
  if (environment !== 'production') return [];
  return [{
    label: '', rows: 1, gapAfter: true,
    draw(area) {
      const full = 'Production is active. Starting asks to switch to Sandbox first.';
      text(frame, area.x, area.y, widthOf(full) <= area.columns ? full : 'Asks to switch to Sandbox first.', styles.badge('warning', PALETTE.canvas), area);
    },
  }];
}

// The buttons that fit, in order. Every one of them also has a key.
export function drawButtons(
  frame: Frame, rect: Rect, mono: boolean, buttons: readonly { readonly id: string; readonly label: string; readonly primary?: boolean; readonly onPress: () => void }[],
): number {
  let x = rect.x;
  for (const button of buttons) {
    const columns = widthOf(button.label) + 4;
    if (x > rect.x && x + columns > rect.x + rect.columns) break;
    StraddleButton(frame, { ...rect, x, columns: Math.min(columns, rect.columns), rows: 1 }, { ...button, mono });
    x += columns + 1;
  }
  return x;
}

// ---------- Dialogs ----------

const DIALOG_COLUMNS = 84;
export const dialogWidth = ({ rect: { columns } }: Frame) => Math.min(DIALOG_COLUMNS, columns <= 48 ? columns : columns - 2);

export const closeOnEscape = (close: () => void) => (key: Key): boolean => {
  if (key.name !== 'escape') return false;
  if (key.event === 'press') close();
  return true;
};

// ---------- Approval: what will happen, and a choice that starts on the safe answer ----------

interface Approval {
  readonly id: string;
  readonly title: string;
  readonly body: readonly Note[] | string;
  // The first option is the safe one and starts highlighted.
  readonly options: readonly string[];
  readonly onPick: (index: number) => void;
}

// Draws as much of the body as fits, and returns the rows all of it needs.
function drawApprovalBody(frame: Frame, area: Rect, { id, title, body }: Approval, styles: StraddleStyles): number {
  const bodyId = `${id}-body`;
  if (typeof body === 'string') return StraddleMarkdown(frame, area, { id: bodyId, label: title, source: body, surface: 'card', mono: styles.mono });
  const lines = layoutNotes(body, area.columns);
  if (area.rows > 0) drawNotes(frame, area, { id: bodyId, lines, styles, bg: PALETTE.card });
  return lines.length;
}

function approvalDialog(
  frame: Frame, styles: StraddleStyles, approval: Approval, choice: { readonly index: number; readonly highlight: (index: number) => void; readonly close: () => void },
): DialogSpec {
  const { id, title, options, onPick } = approval;
  const width = dialogWidth(frame);
  // The border and padding take four columns and two rows.
  const needed = drawApprovalBody(frame, { x: 0, y: 0, columns: width - 4, rows: 0 }, approval, styles);
  return {
    id, title, width, height: needed + options.length + 3, keys: closeOnEscape(choice.close),
    render(inner) {
      const bodyRows = Math.max(0, Math.min(needed, inner.rows - options.length - 1));
      StraddleListbox(frame, { ...inner, y: inner.y + bodyRows + 1, rows: inner.rows - bodyRows - 1 }, {
        id: `${id}-choice`, label: title, value: '', highlighted: String(choice.index), autoFocus: true, style: styles.panel,
        items: options.map((label, i) => ({ value: String(i), label })),
        onHighlight: value => choice.highlight(Number(value)),
        onValueChange: value => onPick(Number(value)),
      });
      if (bodyRows > 0) drawApprovalBody(frame, { ...inner, rows: bodyRows }, approval, styles);
      if (needed > bodyRows) text(frame, inner.x, inner.y + bodyRows, truncate('Tab, then ↑↓ to read it all', inner.columns), styles.panelMuted, inner);
    },
  };
}

export type ApprovalPrompt = ReturnType<typeof createApproval>;

export function createApproval() {
  let asked: Approval | undefined;
  let index = 0;
  const highlight = (next: number) => { index = next; };
  const close = () => { asked = undefined; };
  return {
    close,
    isOpen: () => asked !== undefined,
    ask(next: Approval) {
      asked = next;
      index = 0;
    },
    dialog: (frame: Frame, mono: boolean) => asked && approvalDialog(frame, createStraddleStyles(mono), asked, { index, highlight, close }),
  };
}

// ---------- Full-screen commands ----------

export interface TuiStreamOptions {
  readonly input?: Input;
  readonly output?: Output;
  readonly env?: NodeJS.ProcessEnv;
  readonly mono?: boolean;
}

const INSPECTOR = 'inspector';

interface HostedView<C> {
  readonly view: InteractiveView<C>;
  readonly title: string;
  readonly environment?: WizardEnvironment;
  readonly mono: boolean;
  readonly enter: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly context: (finish: (done: () => void) => void, inspectorOpen: boolean) => C;
  readonly cancel: () => void;
}

function drawBesideInspector<C>(frame: Frame, rect: Rect, view: InteractiveView<C>, ctx: C, styles: StraddleStyles) {
  const columns = Math.max(30, Math.min(48, Math.floor(frame.rect.columns * 0.34)));
  const pane = { ...rect, x: frame.rect.columns - columns, columns };
  paint(frame, pane, styles.panel);
  const inner = inset(pane, [0, 1]);
  text(frame, inner.x, inner.y, 'Inspector', styles.badge('paper', PALETTE.card), inner);
  view.render(frame, { ...rect, columns: rect.columns - columns }, ctx);
  view.renderInspector!(frame, { ...inner, y: inner.y + 2, rows: inner.rows - 2 }, ctx);
}

const inspectorDialog = (frame: Frame, close: () => void, render: (inner: Rect) => void): DialogSpec => ({
  id: 'view-inspector', title: 'Inspector', width: dialogWidth(frame), height: Math.min(20, frame.rect.rows), render,
  keys(key) {
    if (key.event !== 'press' || !(key.name === 'f7' || isEnter(key))) return false;
    close();
    return true;
  },
});

export function createViewScreen<C>({ view, title, environment, mono, enter, keys, context, cancel }: HostedView<C>) {
  let inline = false;
  const ctx = () => context(done => screen.finish(done), inline);
  const stop = () => screen.finish(cancel);
  const actionFor = (key: string) => view.actions(ctx()).find(action => action.key === key);
  const openInspector = () => screen.open(
    frame => screen.drawDialog(frame, inspectorDialog(frame, screen.close, inner => view.renderInspector!(frame, inner, ctx()))),
    ({ columns }) => columns < INSPECTOR_INLINE_MIN_COLUMNS,
  );
  const screen = createScreen({
    mono, home: view.focusTarget(), cancel: stop,
    header: () => ({ title, environment }),
    bindings: [
      { keys: 'enter', action: 'select', description: enter },
      ...Object.entries(keys).map(([key, description]) => ({
        keys: letter(key), action: key, description, when: () => !view.typing() && actionFor(key) !== undefined,
      })),
      { keys: 'f7', action: INSPECTOR, description: 'Inspector', when: () => view.renderInspector !== undefined && !inline },
    ],
    onAction(action) {
      if (action === INSPECTOR) openInspector();
      else actionFor(action)?.run();
    },
    escape: () => ({ label: 'Cancel', run: stop }),
    body(frame, rect) {
      inline = view.renderInspector !== undefined && frame.rect.columns >= INSPECTOR_INLINE_MIN_COLUMNS;
      if (inline) drawBesideInspector(frame, rect, view, ctx(), screen.styles);
      else view.render(frame, rect, ctx());
      if (!view.dialogOpen()) return;
      screen.open(() => {
        const spec = view.dialog?.(frame, ctx());
        if (spec) screen.drawDialog(frame, spec);
      }, view.dialogOpen);
    },
  });
  return screen;
}
