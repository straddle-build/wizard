import type { PromptOptions } from 'tui/prompt';
import { getStreamLineReader, numberedLine, type Input, type Output } from './terminal.ts';
import { resolveDisplayMode, type DisplayModeInput } from './tui-app.ts';
import { createStraddleTheme, isMonoColor } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export interface InlinePromptItem {
  readonly value: string;
  readonly label: string;
}

export interface InlinePrompterOptions {
  readonly input?: Input;
  readonly output?: Output;
  readonly plain?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly nodeMajor?: number;
  readonly hasTui?: boolean;
}

export interface InlineTextOptions {
  readonly message: string;
  readonly placeholder?: string;
  readonly defaultValue?: string;
  readonly validate?: (value: string) => string | null;
}

export interface InlineSelectOptions {
  readonly message: string;
  readonly items: readonly InlinePromptItem[];
  readonly defaultValue?: string;
  readonly visible?: number;
}

export interface InlineMultiselectOptions {
  readonly message: string;
  readonly items: readonly InlinePromptItem[];
  readonly defaultValues?: readonly string[];
  readonly visible?: number;
  readonly required?: boolean;
}

export interface InlineConfirmOptions {
  readonly message: string;
  readonly defaultValue?: boolean;
}

export interface InlineSpinnerOptions {
  readonly message: string;
}

export interface InlineSpinnerHandle {
  readonly update: (next: string) => void;
  readonly stop: (ending?: string) => void;
  readonly fail: (ending: string) => void;
}

export interface InlineProgressOptions {
  readonly message: string;
  readonly max: number;
}

export interface InlineProgressHandle {
  readonly update: (value: number, message?: string) => void;
  readonly stop: (ending?: string) => void;
  readonly fail: (ending: string) => void;
}

export interface InlinePrompter {
  readonly text: (options: InlineTextOptions) => Promise<string | null>;
  readonly select: (options: InlineSelectOptions) => Promise<string | null>;
  readonly multiselect: (options: InlineMultiselectOptions) => Promise<readonly string[] | null>;
  readonly confirm: (options: InlineConfirmOptions) => Promise<boolean | null>;
  readonly spinner: (options: InlineSpinnerOptions) => InlineSpinnerHandle;
  readonly progress: (options: InlineProgressOptions) => InlineProgressHandle;
}

// Single runtime gate shared with resolveDisplayMode (zero top-level runtime imports of 'tui').
export function shouldUseInlineTuiPrompt(options: DisplayModeInput = {}): boolean {
  return resolveDisplayMode({ ...options, ignoreViewport: true }) === 'tui';
}

function matchPromptItem(items: readonly InlinePromptItem[], raw: string): InlinePromptItem | undefined {
  const token = raw.trim();
  if (!token) return undefined;
  const lower = token.toLowerCase();
  const byName = items.find(item => item.value.toLowerCase() === lower || item.label.toLowerCase() === lower);
  if (byName) return byName;
  if (/^\d+$/.test(token)) return items[Number(token) - 1];
  return undefined;
}

function writePlainLine(output: Output, line: string): void {
  output.write(`${sanitizeOneLine(line)}\n`);
}

function sanitizePromptItems(items: readonly InlinePromptItem[]): readonly InlinePromptItem[] {
  return items.map(item => ({ value: item.value, label: sanitizeOneLine(item.label || item.value) }));
}

export function createInlinePrompter(options: InlinePrompterOptions = {}): InlinePrompter {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const env = options.env ?? process.env;
  const plain = Boolean(options.plain);
  const mono = isMonoColor(env);
  const reader = getStreamLineReader(input);

  const useTui = () => shouldUseInlineTuiPrompt({
    input,
    output,
    plain,
    env,
    nodeMajor: options.nodeMajor,
    hasTui: options.hasTui,
  });

  // Plain, CI, and TERM=dumb modes must emit zero ANSI control sequences (including numberedLine's bracketed-paste escapes).
  const readFallbackLine = async (promptText: string): Promise<string | null> => {
    const fallbackMode = resolveDisplayMode({ input, output, plain, env, hasTui: false, ignoreViewport: true });
    if (fallbackMode !== 'lines' && input.isTTY && input.setRawMode) {
      return numberedLine(input, output, promptText, true);
    }
    if (promptText) output.write(promptText);
    return reader.nextLine();
  };

  const loadTuiPrompt = async () => import('tui/prompt');
  const promptStreamOpts = (): PromptOptions => ({
    input: input as PromptOptions['input'],
    output: output as PromptOptions['output'],
    theme: createStraddleTheme({ mono }),
  });

  const createLiveHandle = <T extends { stop: (ending?: string) => void; fail: (ending: string) => void }>(
    startMessage: string,
    boot: (mod: Awaited<ReturnType<typeof loadTuiPrompt>>) => T,
    applyLatest: (handle: T) => void,
  ) => {
    let ended = false;
    let rich = useTui();
    let active: T | undefined;
    let pendingEnd: { kind: 'stop' | 'fail'; text?: string } | undefined;

    const flushPlain = (kind: 'stop' | 'fail', text?: string) => {
      if (kind === 'stop') {
        if (text) writePlainLine(output, `ok: ${text}`);
      } else {
        writePlainLine(output, `error: ${text ?? ''}`);
      }
    };

    if (rich) {
      void loadTuiPrompt().then(mod => {
        if (ended) {
          if (pendingEnd) flushPlain(pendingEnd.kind, pendingEnd.text);
          pendingEnd = undefined;
          return;
        }
        const handle = boot(mod);
        active = handle;
        applyLatest(handle);
      }).catch(() => {
        rich = false;
        writePlainLine(output, startMessage);
        if (pendingEnd) {
          flushPlain(pendingEnd.kind, pendingEnd.text);
          pendingEnd = undefined;
        }
      });
    } else {
      writePlainLine(output, startMessage);
    }

    return {
      get active() { return active; },
      stop(ending?: string) {
        if (ended) return;
        ended = true;
        const clean = ending !== undefined ? sanitizeOneLine(ending) : undefined;
        if (active) {
          active.stop(clean);
        } else if (rich) {
          pendingEnd = { kind: 'stop', text: clean };
        } else {
          flushPlain('stop', clean);
        }
      },
      fail(ending: string) {
        if (ended) return;
        ended = true;
        const clean = sanitizeOneLine(ending);
        if (active) {
          active.fail(clean);
        } else if (rich) {
          pendingEnd = { kind: 'fail', text: clean };
        } else {
          flushPlain('fail', clean);
        }
      },
    };
  };

  return {
    async text(opts) {
      const msg = sanitizeOneLine(opts.message);
      if (useTui()) {
        const mod = await loadTuiPrompt();
        return mod.text({
          message: msg,
          placeholder: opts.placeholder !== undefined ? sanitizeOneLine(opts.placeholder) : undefined,
          defaultValue: opts.defaultValue !== undefined ? sanitizeOneLine(opts.defaultValue) : undefined,
          validate: opts.validate
            ? value => {
              const problem = opts.validate?.(value);
              return problem ? sanitizeOneLine(problem) : null;
            }
            : undefined,
          ...promptStreamOpts(),
        });
      }
      writePlainLine(output, `? ${msg}`);
      while (true) {
        const raw = await readFallbackLine(input.isTTY ? '> ' : '');
        if (raw === null) return null;
        const value = raw.trim().length > 0 ? raw.trim() : (opts.defaultValue ?? '');
        const problem = opts.validate?.(value);
        if (problem) {
          writePlainLine(output, problem);
          continue;
        }
        return value;
      }
    },

    async select(opts) {
      if (opts.items.length === 0) return null;
      const msg = sanitizeOneLine(opts.message);
      const items = sanitizePromptItems(opts.items);
      if (useTui()) {
        const mod = await loadTuiPrompt();
        return mod.select({
          message: msg,
          items,
          defaultValue: opts.defaultValue,
          visible: opts.visible,
          ...promptStreamOpts(),
        });
      }
      writePlainLine(output, `? ${msg}`);
      items.forEach((item, index) => {
        writePlainLine(output, `  ${index + 1}) ${item.label}`);
      });
      const fallback = items.find(item => item.value === opts.defaultValue) ?? items[0]!;
      while (true) {
        const raw = await readFallbackLine(input.isTTY ? '> ' : '');
        if (raw === null) return null;
        const chosen = raw.trim().length > 0 ? matchPromptItem(items, raw) : fallback;
        if (!chosen) {
          writePlainLine(output, `No item matches "${sanitizeOneLine(raw.trim())}".`);
          continue;
        }
        return chosen.value;
      }
    },

    async multiselect(opts) {
      // Optional multiselect with zero choices validly selects []; required multiselect cannot be satisfied and returns null.
      if (opts.items.length === 0) return opts.required ? null : [];
      const msg = sanitizeOneLine(opts.message);
      const items = sanitizePromptItems(opts.items);
      if (useTui()) {
        const mod = await loadTuiPrompt();
        return mod.multiselect({
          message: msg,
          items,
          defaultValues: opts.defaultValues,
          visible: opts.visible,
          required: opts.required,
          ...promptStreamOpts(),
        });
      }
      writePlainLine(output, `? ${msg}`);
      items.forEach((item, index) => {
        writePlainLine(output, `  ${index + 1}) ${item.label}`);
      });
      while (true) {
        const raw = await readFallbackLine(input.isTTY ? '> ' : '');
        if (raw === null) return null;
        const trimmed = raw.trim();
        let values: string[] | null;
        if (!trimmed) {
          values = [...(opts.defaultValues ?? [])];
        } else {
          const single = matchPromptItem(items, trimmed);
          if (single) {
            values = [single.value];
          } else {
            const parts = trimmed.split(/[,\s]+/).filter(Boolean);
            const matched: string[] = [];
            let valid = parts.length > 0;
            for (const part of parts) {
              const found = matchPromptItem(items, part);
              if (!found) { valid = false; break; }
              if (!matched.includes(found.value)) matched.push(found.value);
            }
            values = valid ? matched : null;
          }
        }
        if (values === null) {
          writePlainLine(output, `No item matches "${sanitizeOneLine(trimmed)}".`);
          continue;
        }
        if (opts.required && values.length === 0) {
          writePlainLine(output, 'Select at least one item.');
          continue;
        }
        return values;
      }
    },

    async confirm(opts) {
      const msg = sanitizeOneLine(opts.message);
      if (useTui()) {
        const mod = await loadTuiPrompt();
        return mod.confirm({
          message: msg,
          defaultValue: opts.defaultValue,
          ...promptStreamOpts(),
        });
      }
      const fallback = opts.defaultValue ?? true;
      writePlainLine(output, `? ${msg} (${fallback ? 'Y/n' : 'y/N'})`);
      while (true) {
        const raw = await readFallbackLine(input.isTTY ? '> ' : '');
        if (raw === null) return null;
        const word = raw.trim().toLowerCase();
        if (!word) return fallback;
        if (word === 'y' || word === 'yes') return true;
        if (word === 'n' || word === 'no') return false;
        writePlainLine(output, 'Answer y or n.');
      }
    },

    spinner(opts) {
      let latest = sanitizeOneLine(opts.message);
      const live = createLiveHandle(
        latest,
        mod => mod.spinner({ message: latest, ...promptStreamOpts() }),
        handle => handle.update(latest),
      );
      return {
        update(next) {
          latest = sanitizeOneLine(next);
          live.active?.update(latest);
        },
        stop: live.stop,
        fail: live.fail,
      };
    },

    progress(opts) {
      let latestMsg = sanitizeOneLine(opts.message);
      let latestVal = 0;
      const live = createLiveHandle(
        latestMsg,
        mod => mod.progress({ message: latestMsg, max: opts.max, ...promptStreamOpts() }),
        handle => { if (latestVal > 0) handle.update(latestVal, latestMsg); },
      );
      return {
        update(value, message) {
          latestVal = value;
          if (message !== undefined) latestMsg = sanitizeOneLine(message);
          live.active?.update(value, latestMsg);
        },
        stop: live.stop,
        fail: live.fail,
      };
    },
  };
}
