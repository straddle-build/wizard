import {
  createKeymap, drawHelp, inset, Listbox, paint, runApp, text, widthOf, wrap,
  type Frame, type Key, type KeyHelpEntry, type Rect, type StyleInput,
} from 'tui';
import { renderFlow } from './companion-flow.ts';
import type { CompanionDisclosureRequest, CompanionOption, CompanionViewSnapshot, CompanionWorkbenchHost } from './companion-view.ts';
import { COMPANION_TITLE, disclosureCopy, Workbench, type CompanionTerminal, type DetailLine } from './companion-workbench.ts';
import { heldReturnBase, isEnter, TUI_MIN_COLUMNS, TUI_MIN_ROWS } from './tui-app.ts';
import {
  createShellFocus, createShellOptions, StraddleButton, StraddleDialog, StraddleListbox, StraddleScrollArea,
} from './tui-shell.ts';
import { createStraddleStyles, isMonoColor, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { cells } from './tui.ts';

const RAIL_COLUMNS = 104;
const COMPARE_COLUMNS = 144;
const FLOW_MIN_ROWS = 6;

interface ScrollApi {
  offset(): number;
  isAtEnd(): boolean;
  scroll(key: Key): boolean;
  scrollTo(offset: number): boolean;
  scrollToStart(): boolean;
}

const tooSmall = ({ columns, rows }: Rect) => columns < TUI_MIN_COLUMNS || rows < TUI_MIN_ROWS;
const fresh = (key: Key) => key.event === 'press' && key.name !== 'paste' && !key.ctrl && !key.alt && !key.shift;
const marginOf = (columns: number) => columns < 60 ? 1 : 2;
const isCtrlC = (key: Key) => key.ctrl && key.base === 'c';

function drawTooSmall(frame: Frame, styles: StraddleStyles, exit: string) {
  text(frame, 0, 0, `Resize to ${TUI_MIN_COLUMNS}×${TUI_MIN_ROWS}`, styles.heading);
  text(frame, 0, 1, exit, styles.muted);
}

// ---------- Disclosure ----------

const ALLOW = 'companion-allow';
const DECLINE = 'companion-decline';

export type DisclosureAnswer = 'allow' | 'decline';

export interface CompanionDisclosureTuiOptions extends Partial<CompanionTerminal> {
  readonly onComplete?: (answer: DisclosureAnswer) => void;
}

export function createCompanionDisclosureController(request: CompanionDisclosureRequest, opts: CompanionDisclosureTuiOptions = {}) {
  const mono = opts.mono ?? isMonoColor();
  const styles = createStraddleStyles(mono);
  const copy = disclosureCopy(request);
  let answer: DisclosureAnswer | undefined;
  let heldReturn: string | undefined;
  let scroll: ScrollApi | undefined;

  function decide(next: DisclosureAnswer, key?: Key) {
    if (answer) return;
    answer = next;
    heldReturn = heldReturnBase(key);
    if (!heldReturn) opts.onComplete?.(next);
  }

  // The focused button is the choice. Focus starts on the copy, so Enter does nothing until a button is chosen.
  function route(key: Key, frame: Frame): boolean {
    if (answer) return true;
    if (isCtrlC(key) || key.name === 'escape') {
      decide('decline');
      return true;
    }
    if (tooSmall(frame.rect) || !scroll) return true;
    const more = !scroll.isAtEnd();
    const chosen = frame.focused.split('/')[0];
    if (key.name === 'tab' && key.event === 'press' && !key.ctrl && !key.alt) {
      if (!more) frame.focus(chosen === ALLOW || (chosen !== DECLINE && key.shift) ? DECLINE : ALLOW);
      return true;
    }
    if (!fresh(key)) return true;
    if (more || key.name === 'pageup' || key.name === 'home') scroll.scroll(key);
    else if (key.name === 'up' || key.name === 'left') frame.focus(ALLOW);
    else if (key.name === 'down' || key.name === 'right') frame.focus(DECLINE);
    else if (isEnter(key)) {
      if (chosen === ALLOW) decide('allow', key);
      else if (chosen === DECLINE) decide('decline', key);
    } else if (key.name === 'char' && key.text === '1') decide('allow');
    else if (key.name === 'char' && key.text === '2') decide('decline');
    return true;
  }

  function view(frame: Frame) {
    if (answer && heldReturn) {
      if (frame.held(heldReturn)) frame.animate();
      else {
        const done = answer;
        heldReturn = undefined;
        queueMicrotask(() => opts.onComplete?.(done));
      }
    }
    paint(frame, frame.rect, styles.base);
    scroll = undefined;
    if (tooSmall(frame.rect)) return drawTooSmall(frame, styles, 'Esc Decline');
    // StraddleDialog keeps a column free on each side above 48 columns. Its border, its padding and the scrollbar take five more.
    const { columns } = frame.rect;
    const width = Math.min(78, columns <= 48 ? columns : columns - 2);
    const lines = copy.flatMap(line => line ? wrap(line, width - 5) : ['']);
    StraddleDialog(frame, frame.rect, {
      id: 'companion-disclosure', title: COMPANION_TITLE, open: true, mono, width, height: lines.length + 5,
      onOpenChange: open => { if (!open) decide('decline'); },
      keys: key => route(key, frame),
      renderContent(inner) {
        StraddleScrollArea(frame, { ...inner, rows: inner.rows - 3 }, {
          id: 'companion-disclosure-copy', total: lines.length, style: styles.panel, autoFocus: true,
          renderViewport(rect, offset, api) {
            scroll = api;
            lines.slice(offset, offset + rect.rows).forEach((line, i) =>
              text(frame, rect.x, rect.y + i, line, offset + i ? styles.panel : styles.badge('paper', PALETTE.card), rect));
          },
        });
        const row = inner.y + inner.rows - 2;
        if (scroll && !scroll.isAtEnd()) {
          text(frame, inner.x, row, 'PgDn Read more   Esc Decline', styles.panelMuted, inner);
          return;
        }
        const button = { x: inner.x, y: row, columns: 13, rows: 1 };
        StraddleButton(frame, button, { id: ALLOW, label: '1 Allow', mono, onPress: () => decide('allow') });
        StraddleButton(frame, { ...button, x: inner.x + 15 }, { id: DECLINE, label: '2 Decline', mono, onPress: () => decide('decline') });
        text(frame, inner.x, row + 1, 'Press 1 or 2, or use ↑↓ and Enter', styles.panelMuted, inner);
      },
    });
  }

  const appOptions = createShellOptions({
    tabs: [], mono, input: opts.input, output: opts.output, view, keys: route, onExit: () => decide('decline'),
  });
  return { view: appOptions.view, keys: appOptions.keys!, appOptions, result: () => answer };
}

export async function runCompanionDisclosureTui(request: CompanionDisclosureRequest, terminal: CompanionTerminal): Promise<DisclosureAnswer> {
  const controller = createCompanionDisclosureController(request, { ...terminal, onComplete: () => app.stop() });
  const app = runApp(controller.appOptions);
  await app.done();
  return controller.result() ?? 'decline';
}

// ---------- Workbench ----------

const OPTIONS = 'companion-options';
const DECISIONS = 'companion-decisions';
const KEY_LABELS: Record<string, string> = {
  preview: '↑↓', select: 'Enter', compare: 'c', pane: 'Tab', scroll: 'PgUp/PgDn', refresh: 'r', exit: 'q',
};
const helpText = (entry: KeyHelpEntry) => `${entry.keys.join(' / ')} ${entry.description}`.trimEnd();

// Keep Tab's destination visible by shortening the scrolling hint first.
function fitHelp(entries: readonly KeyHelpEntry[], room: number): readonly KeyHelpEntry[] {
  const fits = (hints: readonly KeyHelpEntry[]) => hints.reduce((sum, hint) => sum + widthOf(helpText(hint)) + 2, 0) <= room;
  if (fits(entries)) return entries;
  const essential = entries.filter(entry => entry.action !== 'refresh');
  if (fits(essential)) return essential;
  const bareScroll = essential.map(entry => entry.action === 'scroll' ? { ...entry, description: '' } : entry);
  if (fits(bareScroll)) return bareScroll;
  const shortScroll = bareScroll.map(entry => entry.action === 'scroll' ? { ...entry, keys: ['PgDn'] } : entry);
  if (fits(shortScroll)) return shortScroll;
  const barePane = shortScroll.map(entry => entry.action === 'pane' ? { ...entry, description: '' } : entry);
  if (fits(barePane)) return barePane;
  return barePane.map(entry => entry.action === 'preview' ? { ...entry, description: '' } : entry);
}

interface OptionRows {
  readonly id: string;
  readonly label: string;
  readonly start: number;
  readonly lines: readonly string[];
}

interface SideContent {
  readonly question: readonly string[];
  readonly titleRows: number;
  readonly options: readonly OptionRows[];
  readonly optionRows: number;
  readonly details: readonly SideLine[];
}

interface SideLine {
  readonly text: string;
  readonly tone: DetailLine['tone'] | 'notice';
}

// Shares a short panel so the prompt, the options and the decisions each keep at least one row. Rows cut from the prompt
// or the focused option move to the decisions pane, so they count as waiting there.
function shareRows(height: number, question: number, options: number, focused: number, details: number) {
  if (question + options + details <= height) return { question, options, details: height - question - options };
  const asked = Math.min(question, Math.max(1, Math.min(Math.floor(height / 3) + 1, height - 2)));
  const left = height - asked;
  const waiting = details + (question > asked ? question - asked + 1 : 0) + (focused > left ? focused - left + 1 : 0);
  const listed = Math.min(options, left - Math.min(waiting, Math.max(1, Math.floor(left / 3))));
  return { question: asked, options: listed, details: left - listed };
}

const FLOW_PARTS = /([┌└]─*[┐┘]|[│▼])/;

// Colors a renderFlow row by position, so the same characters inside a step's own text stay plain.
function drawFlowLine(frame: Frame, rect: Rect, y: number, line: string, column: number, styles: StraddleStyles, border: StyleInput) {
  const connector = styles.badge('wizard');
  let x = 0;
  let boxed = false;
  for (const part of line.split(FLOW_PARTS)) {
    if (!part) continue;
    const at = x % (column + 3);
    let style = boxed ? styles.base : styles.muted;
    if (/^[┌└]/.test(part) && at === 0) style = border;
    else if (part === '│' && (at === 0 || at === column - 1)) {
      style = border;
      boxed = at === 0;
    } else if (!boxed && (part === '│' || part === '▼') && at === Math.floor(column / 2)) style = connector;
    text(frame, rect.x + x, y, part, style, rect);
    x += cells(part);
  }
}

export interface CompanionWorkbenchTuiOptions extends Partial<CompanionTerminal> {
  readonly onExit?: () => void;
  readonly onUpdate?: () => void;
}

export function createCompanionWorkbenchController(host: CompanionWorkbenchHost, opts: CompanionWorkbenchTuiOptions = {}) {
  const mono = opts.mono ?? isMonoColor();
  const styles = createStraddleStyles(mono);
  const divider: StyleInput = mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.canvas };
  const border: StyleInput = mono ? {} : { fg: PALETTE.borderStrong, bg: PALETTE.canvas };
  const tones: Record<SideLine['tone'], StyleInput> = {
    heading: styles.badge('paper', PALETTE.card), body: styles.panel, muted: styles.panelMuted,
    ready: styles.badge('success', PALETTE.card), notice: styles.badge('warning', PALETTE.card),
  };
  const model = new Workbench(host.initialSnapshot());
  const focus = createShellFocus(OPTIONS);
  let queued: CompanionViewSnapshot | undefined;
  let rendered: { revision: number; optionId: string } | undefined;
  let heldReturn: string | undefined;
  let compare = true;
  let canCompare = false;
  let pane: 'flow' | 'decisions' = 'flow';
  let decisionsOverflow = false;
  let decisionOffset = 0;
  let optionOffset = 0;
  let active: { api: ScrollApi; rows: number } | undefined;

  const keymap = createKeymap([
    { keys: ['up', 'down'], action: 'preview', description: 'Preview', when: () => !!model.focused },
    { keys: 'enter', action: 'select', description: 'Select', when: () => model.selectable },
    { keys: 'c', action: 'compare', description: 'Compare', when: () => canCompare },
    { keys: ['tab', 'shift+tab'], action: 'pane', description: 'Flow', when: () => !!model.focused && pane === 'decisions' },
    { keys: ['tab', 'shift+tab'], action: 'pane', description: 'Decisions', when: () => !!model.focused && decisionsOverflow },
    { keys: ['tab', 'shift+tab'], action: 'pane', description: 'Page', when: () => !!model.focused },
    { keys: ['tab', 'shift+tab'], action: 'pane' },
    { keys: ['pageup', 'pagedown'], action: 'scroll', description: 'Scroll' },
    { keys: ['home', 'end'], action: 'scroll' },
    { keys: 'r', action: 'refresh', description: 'Refresh' },
    { keys: 'q', action: 'exit', description: 'Exit' },
  ]);

  function show(next: typeof pane) {
    pane = next;
    focus.request(next === 'decisions' ? DECISIONS : OPTIONS);
  }

  // A different question or option starts its reading position over.
  function change(apply: () => void) {
    const question = model.snapshot.question?.id;
    const option = model.focused?.id;
    apply();
    if (question === model.snapshot.question?.id && option === model.focused?.id) return;
    decisionOffset = 0;
    show('flow');
  }

  function receive() {
    if (!queued) return;
    const next = queued;
    queued = undefined;
    change(() => model.update(next));
  }

  function preview(id: string) {
    const option = model.snapshot.question?.options.find(item => item.id === id);
    if (option) change(() => { model.focused = option; });
  }

  function exit() {
    if (model.snapshot.connection === 'connected') {
      host.disconnect();
      receive();
      // A failed wake stays on screen so an auto-launched pane does not close before it is read; the next q exits.
      const after = model.snapshot;
      if (after.connection === 'disconnected' && after.notice) return;
    }
    opts.onExit?.();
  }

  function route(key: Key, frame: Frame): boolean {
    receive();
    if (isCtrlC(key)) {
      opts.onExit?.();
      return true;
    }
    const action = keymap.handle(key);
    if (action === 'exit') {
      if (fresh(key)) exit();
      return true;
    }
    if (tooSmall(frame.rect)) return true;
    if (isEnter(key)) {
      // Only what was painted can be answered, and a held Return cannot answer the question after it.
      if (!rendered || heldReturn) return true;
      const { revision, optionId } = rendered;
      heldReturn = heldReturnBase(key);
      change(() => model.select(host, revision, optionId));
      receive();
    } else if (action === 'preview' && model.focused) {
      const options = model.snapshot.question?.options ?? [];
      const step = key.name === 'up' ? options.length - 1 : 1;
      preview(options[(options.indexOf(model.focused) + step) % options.length]!.id);
    } else if (action === 'pane') {
      if (model.focused && (pane === 'decisions' || decisionsOverflow)) show(pane === 'flow' ? 'decisions' : 'flow');
      else if (active?.api.isAtEnd()) active.api.scrollToStart();
      else active?.api.scrollTo(active.api.offset() + active.rows);
    } else if (action === 'scroll') active?.api.scroll(key);
    else if (action === 'refresh' && fresh(key)) change(() => model.update(host.refresh()));
    else if (action === 'compare' && fresh(key)) compare = !compare;
    return true;
  }

  function sideContent(width: number, notices: readonly string[]): SideContent {
    // Continued question lines share the decisions pane's scrollbar column.
    const textWidth = Math.max(1, width - 1);
    const title = wrap(model.questionTitle, textWidth);
    const prompt = model.prompt;
    let optionRows = 0;
    const options = model.options.map(({ id, marker, label }): OptionRows => {
      const indent = ' '.repeat(marker.length);
      // The last column shows when more options are above or below.
      const lines = wrap(label, textWidth - marker.length).map((line, i) => (i ? indent : marker) + line);
      const start = optionRows;
      optionRows += lines.length;
      return { id, label, start, lines };
    });
    const details = model.details.flatMap(({ text: value, tone }): SideLine[] =>
      value ? wrap(value, textWidth).map(line => ({ text: line, tone })) : [{ text: '', tone }]);
    for (const line of notices) details.push(...wrap(line, textWidth).map((value): SideLine => ({ text: value, tone: 'notice' })));
    return { question: prompt ? [...title, ...wrap(prompt, textWidth)] : title, titleRows: title.length, options, optionRows, details };
  }

  function drawOptions(frame: Frame, rect: Rect, { options, optionRows }: SideContent) {
    const current = options.find(option => option.id === model.focused?.id);
    if (current) {
      const end = current.start + current.lines.length;
      if (current.start < optionOffset) optionOffset = current.start;
      else if (end > optionOffset + rect.rows) optionOffset = Math.min(current.start, end - rect.rows);
    }
    optionOffset = Math.max(0, Math.min(optionOffset, optionRows - rect.rows));
    const last = optionOffset + rect.rows;
    StraddleListbox(frame, rect, {
      id: OPTIONS, typeahead: false, wheelAsArrows: true, value: '', highlighted: current?.id, style: styles.panel,
      items: options.map(({ id, label }) => ({ value: id, label })),
      onHighlight: preview,
    }, list => {
      for (const option of options) {
        const from = Math.max(option.start, optionOffset);
        const to = Math.min(option.start + option.lines.length, last);
        if (from >= to) continue;
        const style = option === current ? styles.rowSelected : styles.panel;
        Listbox.Item(list, { ...rect, y: rect.y + from - optionOffset, rows: to - from }, item => {
          paint(frame, item.rect, style);
          for (let row = from; row < to; row++) {
            const y = item.rect.y + row - from;
            text(frame, item.rect.x, y, option.lines[row - option.start]!, style, item.rect);
            const above = row === optionOffset && row > 0;
            const below = row === last - 1 && last < optionRows;
            if (above || below) text(frame, rect.x + rect.columns - 1, y, above && below ? '↕' : above ? '↑' : '↓', style, rect);
          }
        }, { value: option.id, label: option.label });
      }
    });
  }

  function drawSide(frame: Frame, panel: Rect, content: SideContent) {
    paint(frame, panel, styles.panel);
    const area = inset(panel, [0, marginOf(frame.rect.columns)]);
    const focused = content.options.find(option => option.id === model.focused?.id)?.lines ?? [];
    const rows = shareRows(area.rows, content.question.length, content.optionRows, focused.length, content.details.length);
    content.question.slice(0, rows.question).forEach((line, i) =>
      text(frame, area.x, area.y + i, line, i < content.titleRows ? tones.heading : tones.body, area));
    if (content.options.length) drawOptions(frame, { ...area, y: area.y + rows.question, rows: rows.options }, content);

    // What the pinned rows cut off stays readable at the top of the scrolling pane.
    const continued = (title: string, lines: readonly string[]): SideLine[] => lines.length
      ? [{ text: title, tone: 'heading' }, ...lines.map((line): SideLine => ({ text: line.trimStart(), tone: 'body' }))] : [];
    let details: readonly SideLine[] = [
      ...continued('Question, continued', content.question.slice(rows.question)),
      ...continued('Option, continued', focused.slice(rows.options)),
      ...content.details,
    ];
    if (details.length > rows.details && !details[0]?.text) details = details.slice(1);
    decisionsOverflow = details.length > rows.details;
    if (!decisionsOverflow && model.focused && pane === 'decisions') show('flow');
    StraddleScrollArea(frame, { ...area, y: area.y + rows.question + rows.options, rows: rows.details }, {
      id: DECISIONS, total: details.length, style: styles.panel, offset: decisionOffset,
      onOffsetChange: value => { decisionOffset = value; },
      renderViewport(rect, offset, api) {
        if (!model.focused || pane === 'decisions') active = { api, rows: rect.rows };
        details.slice(offset, offset + rect.rows).forEach((line, i) =>
          text(frame, rect.x, rect.y + i, line.text, tones[line.tone], rect));
      },
    });
  }

  function drawFlow(frame: Frame, diagram: Rect, option: CompanionOption, other: CompanionOption | undefined) {
    const width = diagram.columns - 1;
    const column = other ? Math.floor((width - 3) / 2) : width;
    const flow = renderFlow(option, width, { compare: other });
    const headings = flow.findIndex(line => /┌─+┐|No steps to preview\./.test(line));
    StraddleScrollArea(frame, diagram, {
      id: `flow:${model.snapshot.question?.id}:${option.id}:${other?.id}`, total: flow.length, style: styles.base, focusable: false,
      renderViewport(rect, offset, api) {
        if (pane === 'flow') active = { api, rows: rect.rows };
        for (let row = offset; row < Math.min(flow.length, offset + rect.rows); row++) {
          const y = rect.y + row - offset;
          if (row < headings) text(frame, rect.x, y, flow[row]!, styles.heading, rect);
          else drawFlowLine(frame, rect, y, flow[row]!, column, styles, border);
        }
      },
    });
  }

  function drawFooter(frame: Frame, footer: Rect) {
    paint(frame, footer, styles.chrome);
    const area = inset(footer, [0, marginOf(footer.columns)]);
    const entries = keymap.help().map(entry => ({ ...entry, keys: [KEY_LABELS[entry.action]!] }));
    const exitHint = entries.pop()!;
    const exitColumns = widthOf(helpText(exitHint));
    // Bindings for one action share its key, so only the first that applies is the hint.
    const hints = entries.filter((entry, i) => entries.findIndex(item => item.action === entry.action) === i);
    let x = area.x;
    for (const hint of fitHelp(hints, area.columns - exitColumns)) {
      drawHelp(frame, { ...area, x, columns: area.x + area.columns - x }, [hint], { style: styles.chromeMuted });
      x += widthOf(helpText(hint)) + 2;
    }
    drawHelp(frame, { ...area, x: area.x + area.columns - exitColumns, columns: exitColumns }, [exitHint], { style: styles.chromeStrong });
  }

  function view(frame: Frame) {
    if (heldReturn) {
      if (frame.held(heldReturn)) frame.animate();
      else heldReturn = undefined;
    }
    paint(frame, frame.rect, styles.base);
    rendered = undefined;
    active = undefined;
    if (tooSmall(frame.rect)) return drawTooSmall(frame, styles, 'q Exit');

    const { columns, rows } = frame.rect;
    const { question, revision, connection } = model.snapshot;
    const option = model.focused;
    const band = (y: number, height: number): Rect => ({ x: 0, y, columns, rows: height });
    const margin = marginOf(columns);
    const inner = columns - margin * 2;
    canCompare = columns >= COMPARE_COLUMNS && (question?.options.length ?? 0) > 1;
    const others = canCompare && compare ? question!.options.filter(item => item !== option) : [];
    const other = others.find(item => item.id === question?.recommendedOptionId) ?? others[0];

    const status = `${connection === 'connected' ? '●' : connection === 'disconnected' ? '×' : '○'} ${model.connection}`;
    const plan = model.planStatus;
    const inline = widthOf(status) + 3 + widthOf(plan) <= inner;
    const header = band(0, inline ? 2 : 3);
    paint(frame, header, styles.chrome);
    text(frame, margin, 0, '◆', styles.badge('wizard', PALETTE.well), header);
    text(frame, margin + 2, 0, COMPANION_TITLE, styles.chromeStrong, header);
    if (canCompare) {
      const cue = `Compare: ${compare ? 'ON' : 'OFF'} (c)`;
      text(frame, columns - margin - widthOf(cue), 0, cue, compare ? styles.chromeStrong : styles.chromeMuted, header);
    }
    const tone = connection === 'connected' ? 'success' : connection === 'disconnected' ? 'danger' : 'muted';
    text(frame, margin, 1, status, styles.badge(tone, PALETTE.well), header);
    text(frame, inline ? margin + widthOf(status) + 3 : margin, inline ? 1 : 2, plan, styles.chrome, header);

    const notices = model.notice ? wrap(model.notice, inner) : [];
    const noticeRows = Math.min(notices.length, Math.max(1, rows - header.rows - 1 - FLOW_MIN_ROWS));
    notices.slice(0, noticeRows).forEach((line, i) =>
      text(frame, margin, header.rows + i, line, styles.badge(connection === 'disconnected' ? 'danger' : 'warning', PALETTE.canvas)));

    const body = band(header.rows + noticeRows, rows - header.rows - noticeRows - 1);
    const rail = !!option && columns >= RAIL_COLUMNS;
    const railColumns = rail ? Math.floor(columns / 3) : columns;
    const content = sideContent(railColumns - margin * 2, notices.slice(noticeRows));
    if (!option) drawSide(frame, body, content);
    else if (rail) {
      drawSide(frame, { ...body, columns: railColumns }, content);
      for (let row = 0; row < body.rows; row++) text(frame, railColumns, body.y + row, '│', divider);
      drawFlow(frame, { ...body, x: railColumns + 1 + margin, columns: inner - railColumns - 1 }, option, other);
    } else {
      const needed = content.question.length + content.optionRows + content.details.length;
      const top = Math.min(needed, Math.ceil(body.rows / 2));
      drawSide(frame, { ...body, rows: top }, content);
      text(frame, 0, body.y + top, '─'.repeat(columns), divider);
      drawFlow(frame, { x: margin, y: body.y + top + 1, columns: inner, rows: body.rows - top - 1 }, option, other);
    }
    drawFooter(frame, band(rows - 1, 1));

    // The list and the panes have keys of their own; Companion decides what every key does before they see it.
    frame.layers.push({
      id: 'companion-keys-first', owner: '', rect: frame.rect, modal: false, contains: null,
      keysFirst: key => route(key, frame), keysFirstOwner: '', keys: null, keysOwner: '',
      onEscape: null, onEscapeOwner: '', onOutsidePress: null, onOutsidePressOwner: '',
      initialFocus: '', finalFocus: '', restoreFocus: false,
    });
    focus.syncDialog(frame, false);
    rendered = option && { revision, optionId: option.id };
  }

  const unsubscribe = host.subscribe(next => {
    // tui can compose a resize before dispatching Enter, without painting that frame.
    queued = next;
    queueMicrotask(() => {
      if (queued !== next) return;
      receive();
      opts.onUpdate?.();
    });
  });

  function dispose() {
    queued = undefined;
    unsubscribe();
    host.disconnect();
  }

  const appOptions = createShellOptions({
    tabs: [], mono, input: opts.input, output: opts.output, view, keys: route,
    onSignal: () => host.disconnect(), onExit: opts.onExit,
  });
  return { view: appOptions.view, keys: appOptions.keys!, appOptions, receive, dispose };
}

export function openCompanionTui(host: CompanionWorkbenchHost, terminal: CompanionTerminal) {
  const controller = createCompanionWorkbenchController(host, {
    ...terminal,
    onExit: () => app.stop(),
    onUpdate() {
      app.redraw();
      app.settle();
    },
  });
  const app = runApp(controller.appOptions);
  const done = app.done().finally(controller.dispose);
  return { app, done };
}
