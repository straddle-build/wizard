import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, supportsTask,
  type AgentResolution, type Blocked,
} from './agent-choice.ts';
import { askDocLinks, askHandoffLines, askPermissionNotice, askRefusal, runAsk, type AskOptions } from './ask.ts';
import { CLIENT_LABEL, HEADLESS_ASK_CLIENTS, type AskClientName } from './clients.ts';
import { labels, names, type Field } from './integration-draft.ts';
import type { JourneyOptions } from './journey.ts';
import { CHOICE_VALUES, type Choices } from './receipt.ts';
export const ASKABLE_CHOICE_FIELDS = ['products', 'integrationType', 'sdk', 'notificationPath'] as const;
type ChoiceField = typeof ASKABLE_CHOICE_FIELDS[number];
export type InlineOptions = Pick<JourneyOptions, 'env' | 'bundlePath' | 'client'>;
export const ASK_NOTICE = `Public docs. Your question goes to your chosen agent. ${askPermissionNotice('codex')}`;

export function askableChoice(field: Field): field is ChoiceField {
  return ASKABLE_CHOICE_FIELDS.some(choice => choice === field);
}

export function optionNames(field: ChoiceField): string[] {
  const raw: readonly Choices[ChoiceField][] = CHOICE_VALUES[field];
  const options = field === 'notificationPath' ? raw.filter((value) => value !== 'not decided') : raw;
  return options.map(value => names[value]);
}

export function stripAskPreamble(answer: string): string {
  let body = answer.replace(/^Asking [^\n]+ \.\.\.\n/, '');
  for (const client of HEADLESS_ASK_CLIENTS) {
    const notice = `${askPermissionNotice(client)}\n`;
    if (body.startsWith(notice)) {
      body = body.slice(notice.length);
      break;
    }
  }
  return body.replace(/^Checking sources \.\.\.\n/, '');
}

export async function resolveInlineAsk(opts: InlineOptions, signal?: AbortSignal): Promise<AgentResolution> {
  const launcher = opts.client ? null : launchingAgent(opts.env);
  const saved = opts.client ?? loadAgentPreference(opts.env);
  const immediate = resolveAgent({ task: 'ask', launcher, saved, readiness: null });
  if (immediate.kind !== 'pending') return immediate;
  const readiness = await detectAgentReadiness(opts.env, signal).catch(() => []);
  if (signal?.aborted) return { kind: 'pending' };
  return resolveAgent({ task: 'ask', launcher, saved, readiness });
}

export function inlineNoAgentMessage(question: string, opts: InlineOptions, blocked: Blocked | null): string {
  if (blocked && !supportsTask(blocked.name, 'ask')) {
    return askHandoffLines(question, opts.env.STRADDLE_API_KEY, blocked.name).join('\n');
  }
  const lead = blocked
    ? [`${CLIENT_LABEL[blocked.name]}: ${blocked.reason}`, 'Your question was not sent to another agent.']
    : ['No local agent is ready.'];
  return [...lead, ...askDocLinks(question, opts.env.STRADDLE_API_KEY)].join('\n');
}

export async function inlineAnswer(
  question: string, { env, bundlePath, client, asked }: InlineOptions & Pick<AskOptions, 'asked'>, signal: AbortSignal,
  confirmDownload: NonNullable<AskOptions['confirmDownload']>, update?: (text: string) => void,
  chooseAlternative?: AskOptions['chooseAlternative'],
): Promise<{ text: string; answered: boolean; switchedTo?: AskClientName } | null> {
  const limit = 64 * 1024;
  let text = '';
  let switchedTo: AskClientName | undefined;
  const code = await runAsk({
    question, asked, env, bundlePath, client, signal, confirmDownload,
    chooseAlternative: chooseAlternative && (async (reason, alternative) => {
      const accepted = await chooseAlternative(reason, alternative);
      if (accepted) switchedTo = alternative;
      return accepted;
    }),
    write(chunk) {
      if (signal.aborted || text.length > limit) return;
      text += chunk;
      if (text.length > limit) text = `${text.slice(0, limit)}\n[Answer truncated]`;
      update?.(text);
    },
  });
  if (code === 130 || code === 143) return null;
  return { text: text.trimEnd(), answered: code === 0, switchedTo };
}

export async function askAboutChoice(
  field: ChoiceField, index: number | undefined, env: NodeJS.ProcessEnv,
  prompt: (placeholder: string, answer?: string) => Promise<string | null>,
  ask: (question: string, asked: string) => ReturnType<typeof inlineAnswer>,
) {
  const options = optionNames(field);
  const label = index === undefined ? undefined : options[index];
  const topic = `${labels[field]}: ${label ?? options.join(', ')}`;
  const history: string[] = [];
  let answer: string | undefined;
  for (; ;) {
    const placeholder = answer === undefined ? `Ask about ${label ?? 'these options'} (Enter to ask, Esc to return)…`
      : 'Ask a follow-up (blank Enter or Esc to return)…';
    const question = (await prompt(placeholder, answer))?.trim();
    if (!question) return;
    const refusal = askRefusal(question, env);
    if (refusal) {
      answer = refusal;
      continue;
    }
    const result = await ask([topic, ...history, question].join('\n'), question);
    if (!result) return;
    answer = result.text;
    if (result.answered && question.length <= 1024) {
      const body = stripAskPreamble(answer);
      history.push(`Q: ${question}\nA: ${body.slice(0, 4096)}`);
      if (history.length > 2) history.shift();
    }
  }
}
