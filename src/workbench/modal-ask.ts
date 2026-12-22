import { text, truncate, wrap, type Frame, type Rect } from 'tui';
import { resolveAgent, type AgentReadiness } from '../agent-choice.ts';
import { askDocLinks, askHandoffLines, askPermissionNotice } from '../ask.ts';
import { stripAskPreamble } from '../choice-ask.ts';
import { CLIENT_LABEL, type AskClientName, type ClientName } from '../clients.ts';
import { looksPrivate } from '../log.ts';
import { StraddleButton, StraddleDialog, StraddleInput, StraddleListbox, StraddleScrollArea } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { WorkbenchHostOptions } from './types.ts';

export type AskModalState = {
  readonly kind: 'ask';
  phase: 'input' | 'choose-agent' | 'streaming' | 'answer' | 'handoff';
  draft: string;
  warning?: string;
  statusText: string;
  answerText: string;
  confirmDownload?: (approved: boolean) => void;
  agentName?: AskClientName;
  choices?: readonly AskClientName[];
  blockedReason?: string;
  selectedChoice: number;
  lines: readonly string[];
};

export interface AskModalRuntime {
  readonly opts: WorkbenchHostOptions;
  readonly mono: boolean;
  readonly launcher: ClientName | null;
  readonly savedAgent: ClientName | null;
  readonly readiness: readonly AgentReadiness[] | null;
  readonly waitForReadiness: () => Promise<readonly AgentReadiness[]>;
  readonly getAskAbort: () => AbortController | null;
  readonly setAskAbort: (controller: AbortController | null) => void;
  readonly onSaveAskDraft: (draft: string) => void;
  readonly onClose: () => void;
}

const PRIVATE_WARNING = 'Remove the credential or payment ID before asking.';

function startAskStream(frame: Frame, state: AskModalState, client: AskClientName, rt: AskModalRuntime) {
  const controller = new AbortController();
  rt.setAskAbort(controller);
  state.phase = 'streaming';
  state.agentName = client;
  state.statusText = `Asking ${CLIENT_LABEL[client]} · Checking sources ...`;
  state.answerText = `${askPermissionNotice(client)}\nChecking sources ...`;
  frame.redraw();
  const question = state.draft.trim();
  const confirmDownload = () => new Promise<boolean>(resolve => {
    const { signal } = controller;
    if (signal.aborted) { resolve(false); return; }
    const cancel = () => resolve(false);
    signal.addEventListener('abort', cancel, { once: true });
    state.selectedChoice = 0;
    state.confirmDownload = approved => {
      signal.removeEventListener('abort', cancel);
      state.confirmDownload = undefined;
      resolve(approved);
      frame.redraw();
    };
    frame.redraw();
  });
  void rt.opts.ask(question, client, controller.signal, partial => {
    if (controller.signal.aborted) return;
    state.answerText = partial;
    frame.redraw();
  }, confirmDownload).then(result => {
    if (rt.getAskAbort() === controller) rt.setAskAbort(null);
    if (controller.signal.aborted) return;
    if (!result) {
      state.phase = 'input';
      state.statusText = 'Cancelled. Your question is kept.';
      frame.redraw();
      return;
    }
    state.phase = 'answer';
    if (result.answered) state.draft = '';
    state.answerText = result.answered ? result.text : `${askPermissionNotice(client)}\n\n${result.text}`;
    state.statusText = result.answered
      ? `Answered by ${CLIENT_LABEL[result.switchedTo ?? client]} · Esc to close`
      : 'No answer returned · your question is kept';
    frame.redraw();
  }, err => {
    if (rt.getAskAbort() === controller) rt.setAskAbort(null);
    if (controller.signal.aborted) return;
    state.phase = 'input';
    state.warning = sanitizeOneLine(err instanceof Error ? err.message : String(err));
    frame.redraw();
  });
}

function submitAsk(frame: Frame, state: AskModalState, rt: AskModalRuntime) {
  const question = state.draft.trim();
  if (!question) return;
  if (looksPrivate(question)) {
    state.warning = PRIVATE_WARNING;
    return;
  }
  state.warning = undefined;
  rt.onSaveAskDraft(question);

  const resolveWith = (readiness: readonly AgentReadiness[] | null) => {
    const resolved = resolveAgent({ task: 'ask', launcher: rt.launcher, saved: rt.savedAgent, readiness });
    if (resolved.kind === 'active') {
      startAskStream(frame, state, resolved.name as AskClientName, rt);
      return;
    }
    if (resolved.kind === 'choose') {
      state.phase = 'choose-agent';
      state.choices = resolved.options as AskClientName[];
      state.blockedReason = resolved.blocked ? `${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}` : undefined;
      state.selectedChoice = 0;
      frame.redraw();
      return;
    }
    if (resolved.kind === 'none') {
      state.phase = 'handoff';
      state.blockedReason = resolved.blocked
        ? `${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`
        : 'No coding agent is signed in for Ask.';
      state.lines = [
        state.blockedReason,
        'Your question was not sent to another agent.',
        '',
        'Relevant documentation:',
        ...askDocLinks(question, rt.opts.env.STRADDLE_API_KEY),
        '',
        ...askHandoffLines(question, rt.opts.env.STRADDLE_API_KEY, resolved.blocked?.name),
      ];
      frame.redraw();
    }
  };

  if (rt.readiness === null) {
    const controller = new AbortController();
    rt.setAskAbort(controller);
    state.phase = 'streaming';
    state.statusText = 'Checking coding agents…';
    state.answerText = 'Waiting for agent sign-in status…';
    void rt.waitForReadiness().then(result => {
      if (rt.getAskAbort() === controller) rt.setAskAbort(null);
      if (controller.signal.aborted) return;
      resolveWith(result);
    });
    return;
  }
  resolveWith(rt.readiness);
}

export function closeAskModal(state: AskModalState, rt: AskModalRuntime): void {
  const abort = rt.getAskAbort();
  if (abort) {
    abort.abort();
    rt.setAskAbort(null);
  }
  rt.onSaveAskDraft(looksPrivate(state.draft) ? '' : state.draft);
  rt.onClose();
}

export function renderAskModal(frame: Frame, bounds: Rect, state: AskModalState, rt: AskModalRuntime): void {
  const styles = createStraddleStyles(rt.mono);
  StraddleDialog(frame, bounds, {
    id: 'modal-ask',
    title: 'Ask Public Docs',
    open: true,
    width: Math.min(78, bounds.columns),
    height: Math.min(20, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => { if (!open) closeAskModal(state, rt); },
    renderContent: inner => {
      if (inner.rows < 2) return;
      if (state.phase === 'input') {
        StraddleInput(frame, { x: inner.x, y: inner.y, columns: inner.columns, rows: 1 }, {
          id: 'modal-ask-input',
          label: 'Question',
          value: state.draft,
          placeholder: 'Ask about public Straddle docs (no credentials or payment IDs)…',
          autoFocus: true,
          mono: rt.mono,
          onValueChange: value => {
            state.draft = sanitizeOneLine(value);
            state.warning = looksPrivate(state.draft) ? PRIVATE_WARNING : undefined;
          },
          onSubmit: () => submitAsk(frame, state, rt),
        });
        const warnRow = inner.y + (inner.rows >= 4 ? 2 : 1);
        if (state.warning && warnRow < inner.y + inner.rows) {
          text(frame, inner.x, warnRow, truncate(state.warning, inner.columns), styles.badge('warning', PALETTE.card), inner);
        } else if (warnRow < inner.y + inner.rows) {
          text(frame, inner.x, warnRow, truncate(state.statusText || 'Public docs only · Enter to ask · Esc to close', inner.columns), styles.panelMuted, inner);
        }
        return;
      }

      if (state.confirmDownload) {
        text(frame, inner.x, inner.y, truncate('Download the Straddle skills?', inner.columns), styles.heading, inner);
        StraddleListbox(frame, { ...inner, y: inner.y + 1, rows: inner.rows - 1 }, {
          id: 'modal-ask-download', label: 'Download skills', value: '', autoFocus: true,
          items: [{ value: 'cancel', label: 'Cancel' }, { value: 'download', label: 'Download' }],
          highlighted: state.selectedChoice ? 'download' : 'cancel',
          onHighlight: value => { state.selectedChoice = value === 'download' ? 1 : 0; },
          onValueChange: value => state.confirmDownload?.(value === 'download'),
        });
        return;
      }

      if (state.phase === 'choose-agent') {
        let y = inner.y;
        if (state.blockedReason && y < inner.y + inner.rows - 2) {
          text(frame, inner.x, y++, truncate(state.blockedReason, inner.columns), styles.badge('warning', PALETTE.card), inner);
        }
        const choices = state.choices ?? [];
        const items = [
          ...choices.map(c => ({ value: c, label: `${CLIENT_LABEL[c]} · ${askPermissionNotice(c)}` })),
          { value: 'handoff', label: 'Open in your agent (copy handoff, no automatic send)' },
        ];
        StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
          id: 'modal-ask-agent-list',
          label: 'Choose an agent for Ask',
          items,
          value: '',
          highlighted: items[state.selectedChoice]?.value ?? items[0]!.value,
          autoFocus: true,
          onHighlight: value => { state.selectedChoice = Math.max(0, items.findIndex(i => i.value === value)); },
          onValueChange: value => {
            if (value === 'handoff') {
              state.phase = 'handoff';
              state.lines = askHandoffLines(state.draft.trim(), rt.opts.env.STRADDLE_API_KEY);
              return;
            }
            startAskStream(frame, state, value as AskClientName, rt);
          },
        });
        return;
      }

      if (state.phase === 'streaming' || state.phase === 'answer') {
        text(frame, inner.x, inner.y, truncate(state.statusText, inner.columns), state.phase === 'streaming' ? styles.badge('wizard', PALETTE.card) : styles.heading, inner);
        const bodyLines = state.answerText
          .split('\n')
          .flatMap(l => (l ? wrap(sanitizeOneLine(l), Math.max(10, inner.columns)) : ['']));
        const viewY = inner.y + (inner.rows >= 4 ? 2 : 1);
        const viewRows = Math.max(1, inner.y + inner.rows - viewY - (state.phase === 'answer' && inner.rows >= 5 ? 1 : 0));
        StraddleScrollArea(frame, { x: inner.x, y: viewY, columns: inner.columns, rows: viewRows }, {
          id: 'modal-ask-scroll',
          label: 'Answer',
          lines: bodyLines.length ? bodyLines : [stripAskPreamble(state.statusText)],
          autoFocus: true,
        });
        if (state.phase === 'answer' && inner.rows >= 5) {
          StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: Math.min(24, inner.columns), rows: 1 }, {
            id: 'modal-ask-again', label: 'Ask another question', primary: true, mono: rt.mono,
            onPress: () => { state.phase = 'input'; state.draft = ''; state.warning = undefined; },
          });
        }
        return;
      }

      const wrapped = state.lines.flatMap(l => (l ? wrap(sanitizeOneLine(l), Math.max(10, inner.columns)) : ['']));
      StraddleScrollArea(frame, inner, { id: 'modal-ask-handoff', label: 'Ask handoff', lines: wrapped, autoFocus: true });
    },
  });
}
