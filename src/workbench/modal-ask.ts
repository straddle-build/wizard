import { text, truncate, type Frame, type Rect } from 'tui';
import { resolveAgent, type AgentReadiness } from '../agent-choice.ts';
import { askDocLinks, askHandoffLines, askPermissionNotice } from '../ask.ts';
import { CLIENT_LABEL, type AskClientName, type ClientName } from '../clients.ts';
import { dialogWidth, drawButtons, drawChoiceModal, drawModal, fieldDialog } from '../interactive-host.ts';
import { drawNotes, layoutNotes, notesDialog, type DialogSpec } from '../journey-tui.ts';
import { looksPrivate } from '../log.ts';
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
  selectedIndex: number;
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
  state.statusText = `Asking ${CLIENT_LABEL[client]} · Checking sources…`;
  state.answerText = `${askPermissionNotice(client)}\nChecking sources…`;
  frame.redraw();
  const question = state.draft.trim();
  const confirmDownload = () => new Promise<boolean>(resolve => {
    const { signal } = controller;
    if (signal.aborted) { resolve(false); return; }
    const cancel = () => resolve(false);
    signal.addEventListener('abort', cancel, { once: true });
    state.selectedIndex = 0;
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
      ? `Answered by ${CLIENT_LABEL[result.switchedTo ?? client]}`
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
      state.selectedIndex = 0;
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

const TITLE = 'Ask Public Docs';
const ANSWER_ROWS = 20;

// The full height while an answer arrives, so it never jumps. Then only what the answer needs.
function answerDialog(frame: Frame, state: AskModalState, mono: boolean): DialogSpec {
  const styles = createStraddleStyles(mono);
  const width = dialogWidth(frame);
  const done = state.phase === 'answer';
  const lines = layoutNotes(state.answerText.split('\n').map(line => ({ text: line })), width - 4);
  const again = () => Object.assign(state, { phase: 'input', draft: '', warning: undefined, statusText: '' });
  return {
    id: 'modal-ask', title: TITLE, width, height: done ? Math.min(ANSWER_ROWS, lines.length + 6) : ANSWER_ROWS, keys: () => false,
    render(inner) {
      text(frame, inner.x, inner.y, truncate(state.statusText, inner.columns), done ? styles.badge('paper', PALETTE.card) : styles.badge('wizard', PALETTE.card), inner);
      drawNotes(frame, { ...inner, y: inner.y + 2, rows: Math.max(1, inner.rows - (done ? 4 : 2)) }, { id: 'modal-ask-scroll', lines, styles, bg: PALETTE.card, autoFocus: true });
      if (!done) return;
      drawButtons(frame, { ...inner, y: inner.y + inner.rows - 1, rows: 1 }, mono, [{ id: 'modal-ask-again', label: 'Ask another question', primary: true, onPress: again }]);
    },
  };
}

function askField(frame: Frame, state: AskModalState, rt: AskModalRuntime): DialogSpec {
  return fieldDialog(frame, createStraddleStyles(rt.mono), {
    id: 'modal-ask', title: TITLE, problem: state.warning, keys: 'Enter Ask   Esc Close',
    note: state.statusText || 'Public docs only. Leave out credentials and payment IDs.',
    field: {
      label: 'Question', value: state.draft, placeholder: 'How do I retry a failed charge?',
      onValueChange: value => {
        state.draft = sanitizeOneLine(value);
        state.warning = looksPrivate(state.draft) ? PRIVATE_WARNING : undefined;
      },
      onSubmit: () => submitAsk(frame, state, rt),
    },
  });
}

function chooseAskAgent(frame: Frame, bounds: Rect, state: AskModalState, rt: AskModalRuntime, onClose: () => void) {
  const agents = state.choices ?? [];
  const openHandoff = () => Object.assign(state, { phase: 'handoff', lines: askHandoffLines(state.draft.trim(), rt.opts.env.STRADDLE_API_KEY) });
  drawChoiceModal(frame, bounds, { mono: rt.mono, onClose }, state, {
    id: 'modal-ask', title: TITLE, body: state.blockedReason ? [{ text: state.blockedReason, tone: 'warning' }] : [],
    options: [
      ...agents.map(agent => ({ label: CLIENT_LABEL[agent], hint: askPermissionNotice(agent) })),
      { label: 'Open in your agent', hint: 'Shows text to paste. Nothing is sent for you.' },
    ],
    pick(index) {
      const agent = agents[index];
      if (agent) startAskStream(frame, state, agent, rt);
      else openHandoff();
    },
  });
}

export function renderAskModal(frame: Frame, bounds: Rect, state: AskModalState, rt: AskModalRuntime): void {
  const onClose = () => closeAskModal(state, rt);
  const host = { mono: rt.mono, onClose };
  if (state.phase === 'input') drawModal(frame, bounds, askField(frame, state, rt), host);
  else if (state.confirmDownload) {
    drawChoiceModal(frame, bounds, host, state, {
      id: 'modal-ask', title: 'Download the Straddle skills?', body: [],
      options: [{ label: 'Cancel' }, { label: 'Download' }], pick: index => state.confirmDownload?.(index === 1),
    });
  } else if (state.phase === 'choose-agent') chooseAskAgent(frame, bounds, state, rt, onClose);
  else if (state.phase === 'handoff') {
    const notes = state.lines.map(line => ({ text: line }));
    drawModal(frame, bounds, notesDialog(frame, { id: 'modal-ask', title: TITLE, notes, styles: createStraddleStyles(rt.mono), toggle: [], close: onClose }), host);
  } else drawModal(frame, bounds, answerDialog(frame, state, rt.mono), host);
}
