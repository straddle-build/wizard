import { text, truncate, widthOf, wrap, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import { createScreen, drawNotes, layoutNotes, letter, type DialogSpec, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import type { Input, Output } from './terminal.ts';
import { isEnter } from './tui-app.ts';
import {
  dialogColumns, fitParts, INSPECTOR_INLINE_MIN_COLUMNS, splitInspector, StraddleButton, StraddleDialog, StraddleInput, StraddleListbox, StraddleMarkdown,
  StraddleRadioGroup, type StraddleInputOptions,
} from './tui-shell.ts';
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

interface ModalHost {
  readonly mono: boolean;
  readonly onClose?: () => void;
}

export function drawModal(frame: Frame, bounds: Rect, { id, title, width, height, keys, render }: DialogSpec, { mono, onClose }: ModalHost): void {
  StraddleDialog(frame, bounds, {
    id, title, open: true, mono, width, height, keys, renderContent: render, onOpenChange: open => { if (!open) onClose?.(); },
  });
}

export function drawViewDialog<C>(frame: Frame, bounds: Rect, view: InteractiveView<C>, ctx: C, mono: boolean): void {
  const spec = view.dialog?.(frame, ctx);
  if (spec) drawModal(frame, bounds, spec, { mono });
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

const valueColumns = (columns: number) => columns - (columns >= LABELS_MIN_COLUMNS ? LABEL_COLUMNS : 0);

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

// What a form says is wrong, until the next edit.
interface FormProblem { problem?: string }

interface ChoiceField<T extends string> {
  readonly id: string;
  readonly label: string;
  readonly value: T;
  readonly items: readonly { readonly value: T; readonly label: string }[];
  readonly yields: number;
  readonly autoFocus?: boolean;
  readonly gapAfter?: boolean;
  readonly choose: (value: T) => void;
  // Where Enter goes.
  readonly next: () => void;
}

export const choiceField = <T extends string>(
  frame: Frame, form: FormProblem, { id, label, value, items, yields, autoFocus, gapAfter = true, choose, next }: ChoiceField<T>,
): Field => ({
  label, rows: items.length, min: 1, yields, gapAfter,
  draw: area => StraddleRadioGroup(frame, area, {
    id, label, value, highlighted: value, items, autoFocus,
    onValueChange: (chosen, { key }) => {
      choose(chosen as T);
      form.problem = undefined;
      if (isEnter(key)) next();
    },
  }),
});

interface IdField {
  readonly id: string;
  readonly label: string;
  // What a screen reader calls it.
  readonly name: string;
  readonly value: string;
  readonly type: (value: string) => void;
  readonly submit: () => void;
}

export const idField = (frame: Frame, form: FormProblem, mono: boolean, { id, label, name, value, type, submit }: IdField): Field => ({
  label, rows: 1, gapAfter: true,
  draw: area => StraddleInput(frame, area, {
    id, label: name, value, placeholder: 'Paste ID', mono,
    onValueChange: typed => {
      type(sanitizeOneLine(typed));
      form.problem = undefined;
    },
    onSubmit: submit,
  }),
});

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
export const dialogWidth = ({ rect: { columns } }: Frame) => dialogColumns(columns, DIALOG_COLUMNS);

export const closeOnEscape = (close: () => void) => (key: Key): boolean => {
  if (key.name !== 'escape') return false;
  if (key.event === 'press') close();
  return true;
};

// ---------- One field to type in, sized to what it says ----------

interface FieldDialog {
  readonly id: string;
  readonly title: string;
  readonly lead?: string;
  readonly field: Omit<StraddleInputOptions, 'id' | 'autoFocus' | 'mono'>;
  readonly problem?: string;
  // Said while nothing is wrong.
  readonly note?: string;
  readonly keys: string;
  readonly button?: { readonly label: string; readonly onPress: () => void };
}

export function fieldDialog(frame: Frame, styles: StraddleStyles, { id, title, lead = '', field, problem, note = '', keys, button }: FieldDialog): DialogSpec {
  const width = dialogWidth(frame);
  const wrapped = (value: string) => value ? wrap(sanitizeOneLine(value), width - 4) : [];
  const about = wrapped(lead);
  const status = wrapped(problem ? `× ${problem}` : note);
  // A row stays free for a problem, so naming one never moves the field.
  const statusRows = Math.max(1, status.length);
  return {
    id, title, width, height: about.length + statusRows + (button ? 6 : 4), keys: () => false,
    render(inner) {
      const row = (at: number) => ({ ...inner, y: inner.y + at, rows: 1 });
      const top = Math.max(0, Math.min(about.length, inner.rows - statusRows - 2));
      about.slice(0, top).forEach((line, i) => text(frame, inner.x, inner.y + i, line, styles.panelMuted, inner));
      StraddleInput(frame, row(top), { ...field, id: `${id}-input`, autoFocus: true, mono: styles.mono });
      const tone = problem ? styles.badge('danger', PALETTE.card) : styles.panelMuted;
      status.forEach((line, i) => text(frame, inner.x, inner.y + top + 1 + i, line, tone, inner));
      if (button && inner.rows >= top + statusRows + 4) drawButtons(frame, row(inner.rows - 3), styles.mono, [{ id: `${id}-button`, ...button }]);
      text(frame, inner.x, inner.y + inner.rows - 1, fitParts(keys, inner.columns, '   '), styles.panelMuted, inner);
    },
  };
}

// ---------- A choice: what it means, the options, and what the highlighted one does ----------

export interface ChoiceOption {
  readonly label: string;
  readonly hint?: string;
}

interface ChoiceDialog {
  readonly id: string;
  readonly title: string;
  readonly body: readonly Note[] | string;
  readonly options: readonly ChoiceOption[];
  readonly index: number;
  readonly highlight: (index: number) => void;
  readonly pick: (index: number) => void;
  readonly close: () => void;
}

// Hints share a column when every one of them fits beside its label. Otherwise the highlighted one shows below, in full.
function optionRows(options: readonly ChoiceOption[], columns: number): { readonly labels: readonly string[]; readonly hintRows: number } {
  const hintAt = Math.max(...options.map(({ label }) => widthOf(label))) + 2;
  const beside = options.every(({ hint = '' }) => hintAt + widthOf(hint) <= columns - 2);
  return {
    labels: options.map(({ label, hint = '' }) => beside && hint ? `${label}${' '.repeat(hintAt - widthOf(label))}${hint}` : label),
    hintRows: beside ? 0 : Math.max(...options.map(({ hint = '' }) => hint ? wrap(hint, columns).length : 0)),
  };
}

// Draws as much of the body as fits, and returns the rows all of it needs.
function drawChoiceBody(frame: Frame, area: Rect, { id, title, body }: ChoiceDialog, styles: StraddleStyles): number {
  const bodyId = `${id}-body`;
  if (typeof body === 'string') return StraddleMarkdown(frame, area, { id: bodyId, label: title, source: body, surface: 'card', mono: styles.mono });
  const lines = layoutNotes(body, area.columns);
  if (area.rows > 0) drawNotes(frame, area, { id: bodyId, lines, styles, bg: PALETTE.card });
  return lines.length;
}

export function choiceDialog(frame: Frame, styles: StraddleStyles, choice: ChoiceDialog): DialogSpec {
  const { id, title, options, index, highlight, pick, close } = choice;
  // The border and padding take four columns and two rows.
  const width = dialogWidth(frame);
  const needed = choice.body.length ? drawChoiceBody(frame, { x: 0, y: 0, columns: width - 4, rows: 0 }, choice, styles) : 0;
  const { labels, hintRows } = optionRows(options, width - 4);
  const above = needed ? needed + 1 : 0;
  return {
    id, title, width, height: above + options.length + (hintRows ? hintRows + 1 : 0) + 2, keys: closeOnEscape(close),
    render(inner) {
      const top = Math.min(above, Math.max(0, inner.rows - options.length));
      const list = { ...inner, y: inner.y + top, rows: Math.min(options.length, inner.rows - top) };
      StraddleListbox(frame, list, {
        id: `${id}-choice`, label: title, value: '', highlighted: String(index), autoFocus: true, wheelAsArrows: true,
        items: labels.map((label, i) => ({ value: String(i), label })),
        onHighlight: value => highlight(Number(value)),
        onValueChange: value => pick(Number(value)),
      });
      if (top > 1) drawChoiceBody(frame, { ...inner, rows: top - 1 }, choice, styles);
      if (top && needed > top - 1) text(frame, inner.x, list.y - 1, truncate('Tab ↑↓ Scroll', inner.columns), styles.panelMuted, inner);
      const below = inner.rows - top - list.rows - 1;
      if (below >= hintRows) drawWrapped(frame, { ...inner, y: list.y + list.rows + 1, rows: hintRows }, hintRows ? options[index]?.hint ?? '' : '', styles.panelMuted);
    },
  };
}

// `state` keeps the highlighted option between frames.
export function drawChoiceModal(
  frame: Frame, bounds: Rect, host: Required<ModalHost>, state: { selectedIndex: number }, choice: Omit<ChoiceDialog, 'index' | 'highlight' | 'close'>,
): void {
  drawModal(frame, bounds, choiceDialog(frame, createStraddleStyles(host.mono), {
    ...choice, index: state.selectedIndex, highlight: index => { state.selectedIndex = index; }, close: host.onClose,
  }), host);
}

// ---------- Approval: a choice whose first option is the safe one, and starts highlighted ----------

interface Approval extends Pick<ChoiceDialog, 'id' | 'title' | 'body'> {
  readonly options: readonly string[];
  readonly onPick: (index: number) => void;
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
    dialog: (frame: Frame, mono: boolean) => asked && choiceDialog(frame, createStraddleStyles(mono), {
      ...asked, options: asked.options.map(label => ({ label })), index, highlight, pick: asked.onPick, close,
    }),
  };
}

// ---------- Inspector ----------

export interface Fact {
  readonly label: string;
  readonly text: string;
  readonly tone?: Note['tone'];
}

export function drawInspectorFacts(frame: Frame, rect: Rect, id: string, facts: readonly Fact[], mono: boolean, more?: readonly Note[]) {
  const lines = layoutNotes(facts, rect.columns);
  if (more) lines.push(...layoutNotes(more, rect.columns));
  drawNotes(frame, rect, { id: `${id}-inspector`, lines, styles: createStraddleStyles(mono), bg: PALETTE.card });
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

function drawBesideInspector<C>(frame: Frame, rect: Rect, view: InteractiveView<C>, ctx: C) {
  const { main, inner } = splitInspector(frame, rect, 'Inspector');
  view.render(frame, main, ctx);
  view.renderInspector!(frame, inner, ctx);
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
      if (inline) drawBesideInspector(frame, rect, view, ctx());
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
