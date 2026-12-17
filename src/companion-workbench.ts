import { createInterface } from 'node:readline';
import type { Frame, Key, Rect } from 'tui';
import { renderFlow } from './companion-flow.ts';
import type {
  CompanionDisclosureRequest, CompanionOption, CompanionUiOptions, CompanionViewSnapshot, CompanionWorkbenchHost,
} from './companion-view.ts';
import { DECISION_GROUPS, decisionNumber, type DecisionKind } from './plan-decisions.ts';
import { numberedLine, type Input, type Output } from './terminal.ts';
import { sanitize, wrap } from './tui.ts';
import { heldReturnBase, isEnter } from './tui-app.ts';
import { Prompter } from './ui.ts';

const title = 'Straddle Wizard · Companion';
const base = { bg: '#081320', fg: '#edf6ff' } as const;
const muted = { ...base, fg: '#a5b9d0' } as const;
const accent = { ...base, fg: '#7af3df', bold: true } as const;
const warning = { ...base, fg: '#ffd28c' } as const;
const side = { ...base, bg: '#102036' } as const;
const highlight = { ...accent, bg: '#164353' } as const;
const clean = (value: string) => sanitize(value).replaceAll('\n', ' ');
const tooSmall = ({ columns, rows }: Rect) => columns < 40 || rows < 12;
const fresh = (key: Key) => key.event === 'press' && !key.ctrl && !key.alt && !key.shift;

function display({ input = process.stdin, output = process.stdout, plain, noColor }: CompanionUiOptions) {
  if (new Prompter(input, output, plain).display !== 'tui') return;
  return { input, output, colors: noColor || process.env.NO_COLOR ? 'none' as const : undefined };
}

async function* commands({ input = process.stdin, output = process.stdout }: CompanionUiOptions, onEdit?: (line: string) => void) {
  const stdin: Input = input;
  if (stdin.isTTY && stdin.setRawMode) {
    for (; ;) {
      const line = await numberedLine(stdin, output, '> ', true, onEdit);
      if (line === null) return;
      yield line;
    }
  }
  const lines = createInterface({ input, terminal: false });
  try {
    for await (const line of lines) {
      if (line === '\x03') return;
      yield line.trim();
    }
  } finally {
    lines.close();
  }
}

export async function runCompanionDisclosure(
  request: CompanionDisclosureRequest, opts: CompanionUiOptions = {},
): Promise<'allow' | 'decline'> {
  const copy = [
    `Connect to ${clean(request.clientLabel)} for session ${clean(request.sessionShort)}?`,
    `Repository: ${clean(request.repoPath)}`,
    '',
    'Share the active question, flow steps, your answer, confirmed decisions and the plan approval status on disk.',
    'Never share credentials, raw keystrokes, full transcripts or approvals for plans or writes.',
  ];
  const terminal = display(opts);
  if (!terminal) {
    const output = opts.output ?? process.stdout;
    output.write(`${copy.join('\n')}\n\n1) Allow\n2) Decline\n`);
    for await (const command of commands(opts)) {
      const answer = command.toLowerCase();
      if (answer === '1' || answer === 'allow') return 'allow';
      if (answer === '2' || answer === 'decline') return 'decline';
      output.write('Enter 1 to allow or 2 to decline.\n');
    }
    return 'decline';
  }

  const { runApp, paint, text, align, inset, wrap, ScrollArea } = await import('tui');
  let answer: 'allow' | 'decline' | undefined;
  let heldReturn: string | undefined;
  let choice = 0;
  let more = false;
  let scroll: (key: Key) => boolean;
  const app = runApp({
    ...terminal, heldKeys: true,
    view(frame) {
      if (heldReturn) {
        if (frame.held(heldReturn)) frame.animate();
        else {
          heldReturn = undefined;
          queueMicrotask(() => app.stop());
        }
      }
      paint(frame, frame.rect, base);
      if (tooSmall(frame.rect)) return text(frame, 0, 0, 'Resize to 40×12', accent, frame.rect);
      const area = align(inset(frame.rect, [0, 2]), { width: 74, height: 16, vertical: 'center', horizontal: 'center' });
      const lines = copy.flatMap(line => line ? wrap(line, area.columns - 1) : ['']);
      text(frame, area.x, area.y, title, accent, area);
      const body = { ...area, y: area.y + 2, rows: area.rows - 5 };
      ScrollArea.Root(frame, { id: 'disclosure', lines, style: base, focusable: false }, root => {
        scroll = root.api.scroll;
        ScrollArea.Viewport(root, body);
        more = !root.api.isAtEnd();
      });
      const row = area.y + area.rows - 2;
      if (more) return text(frame, area.x, row, 'PgDn Read more    Esc Decline', muted, area);
      text(frame, area.x, row, `${choice === 1 ? '>' : ' '} 1 Allow`, choice === 1 ? highlight : base, area);
      text(frame, area.x + 14, row, `${choice === 2 ? '>' : ' '} 2 Decline`, choice === 2 ? highlight : base, area);
      text(frame, area.x, row + 1, 'Press 1 or 2, or use ↑↓ and Enter', muted, area);
    },
    keys(key, frame) {
      if (answer) return true;
      if (key.ctrl && key.base === 'c' || key.name === 'escape') answer = 'decline';
      else if (tooSmall(frame.rect) || !fresh(key)) return true;
      else if (more || key.name === 'pageup' || key.name === 'home') scroll(key);
      else if (key.name === 'up' || key.name === 'left') choice = 1;
      else if (key.name === 'down' || key.name === 'right') choice = 2;
      else if (isEnter(key) && choice) {
        answer = choice === 1 ? 'allow' : 'decline';
        heldReturn = heldReturnBase(key);
      } else if (key.name === 'char' && (key.text === '1' || key.text === '2')) answer = key.text === '1' ? 'allow' : 'decline';
      if (answer && !heldReturn) app.stop();
      return true;
    },
  });
  await app.done();
  return answer ?? 'decline';
}

class Workbench {
  snapshot: CompanionViewSnapshot;
  focused?: CompanionOption;
  rejection?: string;

  constructor(snapshot: CompanionViewSnapshot) {
    this.snapshot = snapshot;
    this.update(snapshot);
  }

  update(next: CompanionViewSnapshot) {
    const { question, previewSeq } = this.snapshot;
    if (next.connection === 'disconnected' && !next.question && question) next = { ...next, question };
    const options = next.question?.options ?? [];
    const changed = question?.id !== next.question?.id || next.previewSeq !== previewSeq || !this.focused;
    const id = next.pendingSelection?.optionId ?? (changed ? next.previewOptionId : this.focused?.id);
    this.focused = options.find(option => option.id === id)
      ?? options.find(option => option.id === next.question?.recommendedOptionId) ?? options[0];
    this.snapshot = next;
    this.rejection = undefined;
  }

  get selectable() {
    return this.snapshot.connection === 'connected' && !this.snapshot.pendingSelection && !!this.focused;
  }

  select(host: CompanionWorkbenchHost, revision: number, optionId: string) {
    if (!this.selectable) return;
    const result = host.select(revision, optionId);
    if (!result.accepted) {
      this.update(result.snapshot);
      this.rejection = result.reason;
    }
  }

  get status() {
    const { connection, clientLabel, plan } = this.snapshot;
    const badge = connection === 'connected' ? `Connected · ${clientLabel}` : connection === 'disconnected' ? 'Disconnected' : connection;
    const hash = plan.state === 'approved' && plan.approvalHash ? ` ${plan.approvalHash.slice(0, 8)}` : '';
    return clean(`${badge}   Plan: ${plan.label}${hash}`);
  }

  get notice() {
    const s = this.snapshot;
    if (s.connection === 'disconnected') {
      const by = s.disconnectedBy ? ` by ${s.disconnectedBy}` : '';
      return clean(`Disconnected${by}${s.disconnectReason ? `: ${s.disconnectReason}` : ''}${s.notice ? `. ${s.notice}` : ''}`);
    }
    if (s.pendingSelection) return clean(`Sent: ${s.pendingSelection.optionLabel}. ${s.notice ?? `Waiting for ${s.clientLabel}.`}`);
    return clean(this.rejection ?? s.notice ?? '');
  }

  questionLines(width: number, split: (text: string, width: number) => string[]) {
    const { question, decisions, plan } = this.snapshot;
    const lines: string[] = [];
    const add = (line: string) => lines.push(...split(clean(line), width));
    let focus = 0;
    if (question) {
      add(`${question.number ? `${question.number}. ` : ''}${question.title}`);
      add(question.prompt);
      question.options.forEach((option, index) => {
        const selected = option === this.focused;
        if (selected) focus = lines.length;
        const tag = option.id === question.recommendedOptionId ? ' (recommended)' : '';
        add(`${selected ? '>' : ' '} ${index + 1}. ${option.label}${tag}`);
      });
    } else add('Waiting for a question.');
    const activeNumber = question ? decisionNumber(question.number ?? question.id) : '';
    const visible = decisions.filter(row => !(activeNumber && row.kind === 'open' && row.number && decisionNumber(row.number) === activeNumber));
    for (const group of DECISION_GROUPS) {
      const rows = visible.filter(row => (group.kinds as readonly DecisionKind[]).includes(row.kind));
      if (!rows.length) continue;
      lines.push('', group.title);
      for (const row of rows) {
        const prefix = row.number ? `${row.number}. ` : '• ';
        const sourceTag = row.source && (row.kind === 'recommendation' || row.kind === 'evidence') ? ` (${row.source})` : '';
        add(`${prefix}${row.topic}: ${row.choice}${sourceTag}`);
      }
    }
    if (plan.visualPath) add(`${plan.visualExists ? 'Visual' : 'Not yet saved'}: ${plan.visualPath}`);
    if (plan.detail) add(plan.detail);
    if (plan.state === 'approved') add('Ready for Integrate or Test. No need to repeat Plan.');
    return { lines, focus };
  }
}

export async function openCompanionTerminal(host: CompanionWorkbenchHost, opts: CompanionUiOptions = {}) {
  const terminal = display(opts);
  if (!terminal) return;
  const { runApp, paint, text, inset, split, wrap, ScrollArea } = await import('tui');
  const model = new Workbench(host.initialSnapshot());
  let compare = true;
  let scrollQuestion = false;
  let scroll: ((key: Key) => boolean) | undefined;
  let questionOffset = 0;
  let tab: () => void;
  let queued: CompanionViewSnapshot | undefined;
  let rendered: { revision: number; optionId: string } | undefined;

  function update(next: CompanionViewSnapshot) {
    const before = model.focused?.id;
    const question = model.snapshot.question?.id;
    model.update(next);
    if (question !== next.question?.id || before !== model.focused?.id) {
      scrollQuestion = false;
      questionOffset = 0;
    }
  }

  function receive() {
    if (!queued) return;
    update(queued);
    queued = undefined;
  }

  function view(frame: Frame) {
    paint(frame, frame.rect, base);
    if (tooSmall(frame.rect)) {
      rendered = undefined;
      text(frame, 0, 0, 'Resize to 40×12', accent, frame.rect);
      text(frame, 0, 1, 'q Exit', muted, frame.rect);
      return;
    }
    const { columns, rows } = frame.rect;
    const area = inset(frame.rect, [rows >= 28 ? 1 : 0, columns < 60 ? 1 : 2]);
    const { question, revision } = model.snapshot;
    const option = model.focused;
    const canCompare = columns >= 144 && question && question.options.length > 1;
    const other = canCompare && compare && option ? question.options.find(item => item !== option && item.id === question.recommendedOptionId)
      ?? question.options.find(item => item !== option) : undefined;
    const head = [title, ...wrap(model.status, area.columns)];
    const notice = wrap(model.notice, area.columns);
    const keys = [option && '↑↓ Preview', model.selectable && 'Enter Select', canCompare && 'c Compare',
    option && (scrollQuestion ? 'Tab Flow' : 'Tab Scroll'), 'PgUp/PgDn', 'r Refresh', 'q Exit'].filter(Boolean).join('  ');
    const hints = wrap(keys, area.columns);
    const fixed = Math.min(notice.length, Math.max(1, area.rows - head.length - hints.length - 6));
    const [header, body, footer] = split(area, 'rows', [head.length + fixed, -1, hints.length], rows >= 28 ? 1 : 0);
    head.forEach((line, i) => text(frame, area.x, area.y + i, line, i ? base : accent, header!));
    notice.slice(0, fixed).forEach((line, i) => text(frame, area.x, area.y + head.length + i, line, warning, header!));
    hints.forEach((line, i) => text(frame, area.x, footer!.y + i, line, muted, footer!));

    const rail = !!option && columns >= 104;
    const railWidth = rail ? Math.floor(area.columns / 3) : area.columns;
    const { lines, focus } = model.questionLines(railWidth - 3, wrap);
    for (const line of notice.slice(fixed)) lines.push(...wrap(line, railWidth - 3));
    const [panel, diagram] = !option ? [body!, undefined]
      : rail ? split(body!, 'columns', [railWidth, -1], 3)
        : split(body!, 'rows', [Math.min(lines.length, Math.ceil(body!.rows / 2)), -1], 1);
    paint(frame, panel!, side);
    const questions = inset(panel!, [0, 1]);
    if (lines.length <= questions.rows) scrollQuestion = false;
    const activeQuestionScroll = !option || scrollQuestion;
    questionOffset = activeQuestionScroll
      ? Math.min(questionOffset, Math.max(0, lines.length - questions.rows))
      : focus < questions.rows ? 0 : Math.min(focus, lines.length - questions.rows);
    ScrollArea.Root(frame, {
      id: 'question', total: lines.length, style: side, focusable: false, offset: questionOffset,
      onOffsetChange: value => { questionOffset = value; },
    }, root => {
      if (activeQuestionScroll) {
        scroll = root.api.scroll;
        if (!option) {
          tab = () => {
            if (root.api.isAtEnd()) root.api.scrollToStart();
            else root.api.scrollTo(root.api.offset() + questions.rows);
          };
        }
      }
      ScrollArea.Viewport(root, questions, pane => {
        const first = pane.api.offset();
        for (let i = first; i < Math.min(lines.length, first + pane.rect.rows); i++) {
          const style = i === focus && option ? highlight : !i ? { ...accent, bg: side.bg } : side;
          text(frame, pane.rect.x, pane.rect.y + i - first, lines[i]!, style, pane.rect);
        }
      });
    });
    if (option && diagram) {
      const flow = renderFlow(option, diagram.columns - 1, { compare: other });
      ScrollArea.Root(frame, {
        id: `flow:${question?.id}:${option.id}:${other?.id}`, lines: flow, style: base, focusable: false,
      }, root => {
        if (!scrollQuestion) scroll = root.api.scroll;
        tab = () => {
          if (lines.length > questions.rows) scrollQuestion = !scrollQuestion;
          else if (root.api.isAtEnd()) root.api.scrollToStart();
          else root.api.scrollTo(root.api.offset() + diagram.rows);
        };
        ScrollArea.Viewport(root, diagram);
      });
    }
    rendered = option && { revision, optionId: option.id };
  }

  const app = runApp({
    ...terminal, view, heldKeys: true,
    keys(key, frame) {
      receive();
      if (key.ctrl && key.base === 'c') app.stop();
      else if (fresh(key) && key.name === 'char' && key.text === 'q') {
        if (model.snapshot.connection === 'connected') {
          host.disconnect();
          receive();
          const after = model.snapshot;
          // A failed wake stays on screen so an auto-launched pane does not close before it is read; the next q exits.
          if (after.connection === 'disconnected' && after.notice) return true;
        }
        app.stop();
      } else if (tooSmall(frame.rect)) return true;
      else if ((key.name === 'up' || key.name === 'down') && model.focused) {
        const options = model.snapshot.question?.options ?? [];
        const index = options.indexOf(model.focused) + (key.name === 'up' ? -1 : 1);
        model.focused = options[(index + options.length) % options.length];
        questionOffset = 0;
        scrollQuestion = false;
      } else if (key.name === 'tab') {
        tab();
      } else if (scroll?.(key)) return true;
      else if (!fresh(key)) return true;
      else if (isEnter(key) && rendered) {
        model.select(host, rendered.revision, rendered.optionId);
        receive();
      } else if (key.name === 'char' && key.text === 'r') update(host.refresh());
      else if (key.name === 'char' && key.text === 'c' && frame.rect.columns >= 144) compare = !compare;
      return true;
    },
    onSignal: () => host.disconnect(),
  });
  const unsubscribe = host.subscribe(next => {
    // tui can compose a resize before dispatching Enter, without painting that frame.
    queued = next;
    queueMicrotask(() => {
      if (queued !== next) return;
      receive();
      app.redraw();
      app.settle();
    });
  });
  const done = app.done().finally(() => {
    queued = undefined;
    unsubscribe();
    host.disconnect();
  });
  return { app, done };
}

export async function runCompanionWorkbench(host: CompanionWorkbenchHost, opts: CompanionUiOptions = {}): Promise<number> {
  const terminal = await openCompanionTerminal(host, opts);
  if (terminal) return terminal.done;
  const output: Output = opts.output ?? process.stdout;
  const model = new Workbench(host.initialSnapshot());
  function draw() {
    const width = output.columns || 80;
    const split = (line: string) => wrap(line, width, { width, color: false });
    const lines = ['', ...split(title), ...split(model.status), ...model.questionLines(width, split).lines];
    if (model.focused) lines.push('', ...renderFlow(model.focused, width, { plain: true }));
    if (model.notice) lines.push(...split(model.notice));
    lines.push(...split(model.selectable ? 'p <n> Preview   <n> Select   r Refresh   q Exit' : 'r Refresh   q Exit'));
    output.write(`${lines.join('\n')}\n`);
  }
  const unsubscribe = host.subscribe(next => { model.update(next); draw(); });
  // A line answers what was on screen when its first character was typed, even if a newer question is drawn before Enter.
  let typed: CompanionViewSnapshot | undefined;
  try {
    draw();
    for await (const command of commands(opts, line => { typed = line ? typed ?? model.snapshot : undefined; })) {
      const shown = typed ?? model.snapshot;
      typed = undefined;
      if (command === 'q') break;
      if (command === 'r') model.update(host.refresh());
      else {
        const match = /^(p\s+)?([1-9]\d*)$/.exec(command);
        const index = match ? Number(match[2]) - 1 : -1;
        const option = shown.question?.options[index];
        const current = shown.revision === model.snapshot.revision && model.snapshot.question?.options[index];
        if (match?.[1] && current) model.focused = current;
        else if (!match?.[1] && option && model.selectable) {
          model.select(host, shown.revision, option.id);
          if (!model.rejection) continue;
        } else output.write('Choose an option shown above, refresh or exit.\n');
      }
      draw();
    }
    return 0;
  } finally {
    unsubscribe();
    host.disconnect();
  }
}
