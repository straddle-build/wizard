import { setTimeout as sleep } from 'node:timers/promises';
import { styleText } from 'node:util';
import { saveAgentPreference } from './agent-choice.ts';
import { askHandoffLines, askPermissionNotice } from './ask.ts';
import { ASK_NOTICE, askAboutChoice, inlineAnswer, inlineNoAgentMessage, resolveInlineAsk, type InlineOptions } from './choice-ask.ts';
import { CLIENT_LABEL, type AskClientName } from './clients.ts';
import type { Choices } from './receipt.ts';
import { getStreamLineReader, numberedLine, type Input, type Output, type StreamLineReader } from './terminal.ts';
import { isCIEnv, resolveDisplayMode } from './tui-app.ts';
import type { ScrollbackOptions } from './tui-scrollback.ts';
import { markdown, sanitize, splash, type Look } from './tui.ts';
import { connectSandbox, type ConnectSandboxOptions, type PendingSteps } from './workspace-sandbox.ts';
import { Numbered, type Action } from './workspace-screen.ts';

export interface Option<T> { label: string; value: T; hint?: string }
export interface InteractiveShortcut<R> {
  readonly key: string;
  readonly label: string;
  // What `run` prints, for a native screen that shows it in place.
  readonly lines?: readonly string[];
  readonly run: () => Promise<{ readonly kind: 'stay' } | { readonly kind: 'return'; readonly value: R }>;
}

export class Prompter {
  #input: Input;
  #output: Output;
  #plain: boolean;
  #color: boolean;
  #reader: StreamLineReader;

  constructor(input: Input, output: Output, plain = false) {
    this.#input = input;
    this.#output = output;
    this.#plain = plain;
    this.#reader = getStreamLineReader(input);
    // No color in a pipe, with NO_COLOR, on a dumb terminal (as the Straddle CLI), or in CI.
    this.#color = !plain && Boolean(output.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb' && !isCIEnv();
  }

  get input(): Input {
    return this.#input;
  }

  get output(): Output {
    return this.#output;
  }

  #nextLine(signal?: AbortSignal): Promise<string | null> {
    return this.#reader.nextLine(signal);
  }

  bold(value: string): string {
    return this.#color ? styleText('bold', value) : value;
  }

  dim(value: string): string {
    return this.#color ? styleText('dim', value) : value;
  }

  // The boxed screens, sized to the terminal and capped at 100 columns (the CLI's default card width), or null for
  // plain lines in a pipe. A terminal that reports no width (a pty without a window size says 0) gets 80.
  get reportLook(): Look | null {
    const columns = this.#output.columns ?? 0;
    return this.#output.isTTY ? { width: Math.min(columns > 0 ? columns : 80, 100), color: this.#color } : null;
  }

  get look(): Look | null {
    return this.reportLook;
  }

  // How a styled report prints here. `--plain` and Workspace pages take plain lines.
  get scrollback(): ScrollbackOptions {
    return { output: this.#output, plain: this.#plain };
  }

  get pipedEof(): boolean {
    return !this.#input.isTTY && this.#reader.isEof();
  }

  get isInteractive(): boolean {
    return Boolean(this.#input.isTTY && this.#output.isTTY);
  }

  // The start splash, drawn a line at a time over ~300 ms in a color terminal. A pipe, CI and a dumb terminal get none.
  async splash(): Promise<void> {
    const look = this.look;
    if (!look || this.#plain || isCIEnv() || process.env.TERM === 'dumb') return;
    for (const line of splash(look)) {
      this.say(line);
      if (look.color) await sleep(25);
    }
    this.say();
  }

  say(line = ''): void {
    this.#output.write(line + '\n');
  }

  sayMarkdown(text: string): void {
    const look = this.reportLook;
    if (!look) return;
    const indent = look.width >= 6 ? '  ' : '';
    this.say(markdown({ ...look, width: Math.max(1, look.width - indent.length) }, text).replace(/^(?=.)/gm, indent));
  }

  get display() {
    return resolveDisplayMode({ input: this.#input, output: this.#output, plain: this.#plain });
  }

  async ask(question: string): Promise<string | null> {
    return this.#line(question);
  }

  async #line(question: string, cancelOnInterrupt = false, signal?: AbortSignal) {
    if (signal?.aborted) return null;
    question = sanitize(question);
    if (this.#input.isTTY && this.#input.setRawMode) return numberedLine(this.#input, this.#output, question, cancelOnInterrupt, undefined, signal);
    this.#output.write(question);
    const line = await this.#nextLine(signal);
    if (line === null ? this.#input.isTTY : !this.#input.isTTY) this.#output.write('\n');
    return line?.trim() ?? null;
  }

  async connectSandbox(repo: string, env: NodeJS.ProcessEnv, pending: PendingSteps, opts?: Pick<ConnectSandboxOptions, 'openUrl'>) {
    if (!this.#input.setRawMode || this.#reader.isListening()) return undefined;
    const screen = new Numbered({ stdin: this.#input, stdout: this.#output });
    try {
      await screen.discardInput();
      return await connectSandbox(view => new Promise<Action>(resolve => {
        screen.show({ project: '', stack: '', lines: [], items: [], index: 0, environment: 'sandbox', ...view }, resolve);
      }), repo, env, pending, { release: () => screen.release(), openUrl: opts?.openUrl });
    } finally {
      screen.release();
    }
  }

  async askChoice(field: keyof Choices, opts: InlineOptions) {
    let chosen: AskClientName | undefined;
    await askAboutChoice(field, undefined, opts.env, (placeholder, answer) => {
      this.say(answer ?? ASK_NOTICE);
      return this.#line(`${placeholder} `, true);
    }, async (question, asked) => {
      const controller = new AbortController();
      const input = this.#input;
      const wasRaw = Boolean(input.isRaw);
      const cancel = (chunk: Buffer) => {
        const value = chunk.toString();
        if (value === '\x1b' || value === '\x03') controller.abort();
      };
      const listen = () => {
        input.setRawMode?.(true);
        input.on('data', cancel);
        input.resume();
      };
      const stop = () => {
        input.pause();
        input.off('data', cancel);
        input.setRawMode?.(wasRaw);
      };
      this.say('Asking… Esc to return.');
      listen();
      try {
        if (!chosen) {
          const resolved = await resolveInlineAsk(opts, controller.signal);
          if (controller.signal.aborted || resolved.kind === 'pending') return null;
          if (resolved.kind === 'active') {
            chosen = resolved.name as AskClientName;
          } else if (resolved.kind === 'choose') {
            if (!this.isInteractive) {
              return { text: inlineNoAgentMessage(question, opts, resolved.blocked), answered: false };
            }
            stop();
            if (resolved.blocked) {
              this.say(`${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`);
              this.say('Your question was not sent to another agent.');
            }
            const pick = await this.choose<AskClientName | 'handoff'>(
              resolved.blocked ? 'Choose an agent for Ask' : 'Choose your coding agent',
              [
                ...resolved.options.map(name => ({
                  label: CLIENT_LABEL[name],
                  value: name as AskClientName,
                  hint: askPermissionNotice(name as AskClientName),
                })),
                { label: 'Open in your agent', value: 'handoff', hint: 'Show the straddle-ask message and docs links without starting an agent' },
              ],
            );
            if (!pick) return null;
            if (pick === 'handoff') {
              return { text: askHandoffLines(question, opts.env.STRADDLE_API_KEY, resolved.blocked?.name).join('\n'), answered: false };
            }
            if (!resolved.blocked && !opts.client) {
              try {
                saveAgentPreference(opts.env, pick);
              } catch (error) {
                this.say(sanitize(error instanceof Error ? error.message : String(error)));
              }
            }
            chosen = pick;
            listen();
          } else {
            return { text: inlineNoAgentMessage(question, opts, resolved.blocked), answered: false };
          }
        }
        const result = await inlineAnswer(question, { ...opts, client: chosen, asked }, controller.signal, async () => {
          stop();
          const answer = await this.#line('Download the Straddle skills? [y/N] ', true);
          if (answer === null) controller.abort();
          if (!answer || !/^y(es)?$/i.test(answer)) return false;
          listen();
          return true;
        }, undefined, this.isInteractive ? async (reason, alternative) => {
          stop();
          this.say(reason);
          this.say('Your question was not sent to another agent.');
          const useOther = await this.choose('Choose an agent for Ask', [
            { label: CLIENT_LABEL[alternative], value: true, hint: askPermissionNotice(alternative) },
            { label: 'Open in your agent', value: false, hint: 'Copy the message without starting an agent' },
          ]);
          if (useOther) listen();
          return useOther;
        } : undefined);
        chosen = result?.switchedTo ?? chosen;
        return result;
      } finally {
        stop();
      }
    });
  }

  // EOF stops the prompt unless this choice explicitly supports a default for piped input.
  async choose<T>(
    question: string,
    options: readonly Option<T>[],
    defaultIndex?: number,
    pipedEofValue?: T,
    ask?: () => Promise<void>,
    signal?: AbortSignal,
    shortcuts?: readonly InteractiveShortcut<T>[],
  ): Promise<T | null> {
    if (signal?.aborted) return null;
    const width = Math.max(...options.map((o) => o.label.length));
    const canAsk = this.isInteractive && ask;
    const activeShortcuts = this.isInteractive && shortcuts?.length ? shortcuts.filter((s) => s.key.trim().length > 0) : [];
    const show = () => {
      this.say(this.bold(sanitize(question)));
      options.forEach((o, i) => this.say(`  ${i + 1}) ${o.hint ? sanitize(o.label).padEnd(width) + '  ' + this.dim(sanitize(o.hint)) : sanitize(o.label)}`));
      if (canAsk) this.say('  ? Ask about these options');
      if (activeShortcuts.length) {
        this.say(`  ${activeShortcuts.map((s) => `${sanitize(s.key)} ${sanitize(s.label)}`).join(' · ')}`);
      }
    };
    show();
    for (; ;) {
      const answer = await this.#line(defaultIndex === undefined ? 'Choose: ' : `Choose [${defaultIndex + 1}]: `, false, signal);
      if (signal?.aborted) return null;
      if (answer === null) return this.#input.isTTY ? null : pipedEofValue ?? null;
      if (answer === '?' && canAsk) {
        await canAsk();
        show();
        continue;
      }
      if (answer && activeShortcuts.length) {
        const lowered = answer.toLowerCase();
        const shortcut = activeShortcuts.find((s) => s.key.trim().toLowerCase() === lowered);
        if (shortcut) {
          const outcome = await shortcut.run();
          if (signal?.aborted) return null;
          if (outcome.kind === 'return') return outcome.value;
          show();
          continue;
        }
      }
      const index = answer === '' && defaultIndex !== undefined ? defaultIndex : Number(answer) - 1;
      const picked = Number.isInteger(index) ? options[index] : undefined;
      if (picked) return picked.value;
      this.say(`Enter a number from 1 to ${options.length}.`);
    }
  }
}
