import { createInterface } from 'node:readline';
import { renderFlow } from './companion-flow.ts';
import type {
  CompanionDisclosureRequest, CompanionOption, CompanionUiOptions, CompanionViewSnapshot, CompanionWorkbenchHost,
} from './companion-view.ts';
import { DECISION_GROUPS, decisionNumber, type DecisionKind } from './plan-decisions.ts';
import { numberedLine, type Input, type Output } from './terminal.ts';
import { sanitize, wrap } from './tui.ts';
import { resolveDisplayMode } from './tui-app.ts';
import { isMonoColor } from './tui-theme.ts';

export const COMPANION_TITLE = 'Straddle Wizard · Companion';
const clean = (value: string) => sanitize(value).replaceAll('\n', ' ');

export interface CompanionTerminal {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly mono: boolean;
}

function fullScreen({ input = process.stdin, output = process.stdout, plain, noColor }: CompanionUiOptions): CompanionTerminal | undefined {
  if (resolveDisplayMode({ input: input as Input, output: output as Output, plain }) !== 'tui') return;
  return { input, output, mono: Boolean(noColor || isMonoColor()) };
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

export function disclosureCopy(request: CompanionDisclosureRequest): string[] {
  return [
    `Connect to ${clean(request.clientLabel)} for session ${clean(request.sessionShort)}?`,
    `Repository: ${clean(request.repoPath)}`,
    '',
    'Share the active question, flow steps, your answer, confirmed decisions and the plan approval status on disk.',
    'Never share credentials, raw keystrokes, full transcripts or approvals for plans or writes.',
  ];
}

export async function runCompanionDisclosure(
  request: CompanionDisclosureRequest, opts: CompanionUiOptions = {},
): Promise<'allow' | 'decline'> {
  const terminal = fullScreen(opts);
  if (terminal) {
    const { runCompanionDisclosureTui } = await import('./companion-tui.ts');
    return runCompanionDisclosureTui(request, terminal);
  }
  const output = opts.output ?? process.stdout;
  output.write(`${disclosureCopy(request).join('\n')}\n\n1) Allow\n2) Decline\n`);
  for await (const command of commands(opts)) {
    const answer = command.toLowerCase();
    if (answer === '1' || answer === 'allow') return 'allow';
    if (answer === '2' || answer === 'decline') return 'decline';
    output.write('Enter 1 to allow or 2 to decline.\n');
  }
  return 'decline';
}

export interface DetailLine {
  readonly text: string;
  readonly tone: 'heading' | 'body' | 'muted' | 'ready';
}

export class Workbench {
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

  get connection() {
    const { connection, clientLabel } = this.snapshot;
    return clean(connection === 'connected' ? `Connected · ${clientLabel}` : connection === 'disconnected' ? 'Disconnected' : connection);
  }

  get planStatus() {
    const { plan } = this.snapshot;
    const hash = plan.state === 'approved' && plan.approvalHash ? ` ${plan.approvalHash.slice(0, 8)}` : '';
    return clean(`Plan: ${plan.label}${hash}`);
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

  get questionTitle() {
    const { question } = this.snapshot;
    return question ? clean(`${question.number ? `${question.number}. ` : ''}${question.title}`) : 'Waiting for a question.';
  }

  get prompt() {
    return clean(this.snapshot.question?.prompt ?? '');
  }

  get options() {
    const { question } = this.snapshot;
    return (question?.options ?? []).map((option, index) => ({
      id: option.id,
      marker: `${option === this.focused ? '>' : ' '} ${index + 1}. `,
      label: clean(option.label) + (option.id === question?.recommendedOptionId ? ' (recommended)' : ''),
    }));
  }

  // Decisions and plan state in reading order. The open row for the active question is left out: the question is already shown.
  get details(): DetailLine[] {
    const { question, decisions, plan } = this.snapshot;
    const activeNumber = question ? decisionNumber(question.number ?? question.id) : '';
    const visible = decisions.filter(row => !(activeNumber && row.kind === 'open' && row.number && decisionNumber(row.number) === activeNumber));
    const lines: DetailLine[] = [];
    for (const group of DECISION_GROUPS) {
      const rows = visible.filter(row => (group.kinds as readonly DecisionKind[]).includes(row.kind));
      if (!rows.length) continue;
      lines.push({ text: '', tone: 'body' }, { text: group.title, tone: 'heading' });
      for (const row of rows) {
        const prefix = row.number ? `${row.number}. ` : '• ';
        const sourceTag = row.source && (row.kind === 'recommendation' || row.kind === 'evidence') ? ` (${row.source})` : '';
        lines.push({ text: clean(`${prefix}${row.topic}: ${row.choice}${sourceTag}`), tone: 'body' });
      }
    }
    if (plan.visualPath) lines.push({ text: clean(`${plan.visualExists ? 'Visual' : 'Not yet saved'}: ${plan.visualPath}`), tone: 'muted' });
    if (plan.detail) lines.push({ text: clean(plan.detail), tone: 'muted' });
    if (plan.state === 'approved') lines.push({ text: 'Ready for Integrate or Test. No need to repeat Plan.', tone: 'ready' });
    return lines;
  }
}

export async function openCompanionTerminal(host: CompanionWorkbenchHost, opts: CompanionUiOptions = {}) {
  const terminal = fullScreen(opts);
  if (!terminal) return;
  const { openCompanionTui } = await import('./companion-tui.ts');
  return openCompanionTui(host, terminal);
}

export async function runCompanionWorkbench(host: CompanionWorkbenchHost, opts: CompanionUiOptions = {}): Promise<number> {
  const terminal = await openCompanionTerminal(host, opts);
  if (terminal) return terminal.done;
  const output: Output = opts.output ?? process.stdout;
  const model = new Workbench(host.initialSnapshot());
  function draw() {
    const width = output.columns || 80;
    const split = (line: string) => wrap(line, width, { width, color: false });
    const lines = ['', ...split(COMPANION_TITLE), ...split(`${model.connection}   ${model.planStatus}`), ...split(model.questionTitle)];
    if (model.prompt) lines.push(...split(model.prompt));
    for (const { marker, label } of model.options) lines.push(...split(marker + label));
    for (const { text } of model.details) lines.push(...(text ? split(text) : ['']));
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
