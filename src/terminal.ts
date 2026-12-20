import { spawn, spawnSync } from 'node:child_process';
import { createInterface, emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate } from 'node:timers/promises';
import { prepareCommand, resolveExecutable } from './exec-path.ts';
import { sanitize } from './tui.ts';

export type Input = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  readableEnded?: boolean;
  destroyed?: boolean;
  setRawMode?(raw: boolean): unknown;
};
export type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };

export interface StreamLineReader {
  readonly nextLine: (signal?: AbortSignal) => Promise<string | null>;
  readonly isEof: () => boolean;
  readonly isListening: () => boolean;
}

const MAX_LINE_BUFFER_CHARS = 1_048_576;
const streamReaders = new WeakMap<Input, StreamLineReader>();

// Shared lazy buffered line reader per Input stream so Prompter and inline prompts never attach duplicate stdin listeners.
export function getStreamLineReader(input: Input): StreamLineReader {
  const existing = streamReaders.get(input);
  if (existing) return existing;

  const queue: string[] = [];
  let buffer = '';
  let ended = Boolean(input.readableEnded || input.destroyed || input.readable === false);
  let failure: Error | undefined;
  let listening = false;
  let reading = false;
  let waiting: { resolve: (line: string | null) => void; reject: (error: Error) => void } | null = null;

  const push = (line: string) => {
    if (waiting) {
      const waiter = waiting;
      waiting = null;
      reading = false;
      input.pause();
      waiter.resolve(line);
    } else {
      queue.push(line);
    }
  };

  const finish = () => {
    if (ended) return;
    ended = true;
    reading = false;
    if (failure) {
      buffer = '';
      if (waiting) {
        const waiter = waiting;
        waiting = null;
        waiter.reject(failure);
      }
      return;
    }
    if (buffer.length > 0) {
      const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      buffer = '';
      push(trailing);
    }
    if (waiting) {
      const waiter = waiting;
      waiting = null;
      waiter.resolve(null);
    }
  };

  const listen = () => {
    if (listening || ended) return;
    listening = true;
    input.setEncoding('utf8');
    input.on('data', (rawChunk: string | Buffer) => {
      // On a TTY, bytes read while no nextLine() waits belong to another reader such as numberedLine().
      if (input.isTTY && !reading) return;
      const chunk = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
      let start = 0;
      let nl = chunk.indexOf('\n');
      while (nl >= 0) {
        const piece = chunk.slice(start, nl);
        const combined = buffer ? buffer + piece : piece;
        buffer = '';
        push(combined.endsWith('\r') ? combined.slice(0, -1) : combined);
        start = nl + 1;
        nl = chunk.indexOf('\n', start);
      }
      if (start < chunk.length) {
        const tail = chunk.slice(start);
        const remaining = MAX_LINE_BUFFER_CHARS - buffer.length;
        if (remaining > 0) buffer += tail.length > remaining ? tail.slice(0, remaining) : tail;
      }
    });
    input.once('end', finish);
    input.once('close', finish);
    input.once('error', (err: unknown) => {
      failure = err instanceof Error ? err : new Error(String(err));
      finish();
    });
    input.pause();
  };

  const reader: StreamLineReader = {
    nextLine(signal?: AbortSignal): Promise<string | null> {
      if (signal?.aborted) return Promise.resolve(null);
      if (input.readableEnded || input.destroyed || input.readable === false) finish();
      if (!listening && !ended) listen();
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (ended) return failure ? Promise.reject(failure) : Promise.resolve(null);
      const { promise, resolve, reject } = Promise.withResolvers<string | null>();
      const waiter = { resolve, reject };
      const onAbort = () => {
        if (waiting === waiter) waiting = null;
        reading = false;
        input.pause();
        resolve(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting = waiter;
      reading = true;
      input.resume();
      return promise.finally(() => {
        if (waiting === waiter) waiting = null;
        reading = false;
        signal?.removeEventListener('abort', onAbort);
        input.pause();
      });
    },
    isEof: () => ended && !failure && queue.length === 0,
    isListening: () => (input.isTTY ? reading : listening),
  };

  streamReaders.set(input, reader);
  return reader;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const ESCAPE_TIMEOUT_MS = 35;
// Prompt changes discard pasted content, but must consume the rest of its frame.
const unfinished = new WeakMap<Input, { pasting: boolean; prefix: string }>();

function trailingPrefix(text: string, marker: string): number {
  for (let len = Math.min(text.length, marker.length - 1); len > 0; len--) {
    if (text.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

interface PasteFramerOptions {
  onData: (text: string, alone: boolean) => void;
  onPaste: (text: string) => void;
  maxPaste?: number;
}

export function createPasteFramer(input: Input, options?: PasteFramerOptions) {
  const prior = unfinished.get(input);
  unfinished.delete(input);
  const decoder = new StringDecoder('utf8');
  let pasting = prior?.pasting ?? false;
  let discard = !!prior;
  let pasteBody = '';
  let pasteTail = pasting ? prior!.prefix : '';
  let pending = pasting ? '' : prior?.prefix ?? '';
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const appendPaste = (segment: string) => {
    if (!options || discard || !segment) return;
    const { maxPaste } = options;
    if (maxPaste === undefined) {
      pasteBody += segment;
      return;
    }
    const room = maxPaste - pasteBody.length;
    if (room > 0) pasteBody += segment.slice(0, room);
  };

  const holdPending = (prefix: string) => {
    pending = prefix;
    if (prefix !== '\x1b') return;
    timer = setTimeout(() => {
      pending = '';
      options?.onData(prefix, true);
    }, ESCAPE_TIMEOUT_MS);
  };

  const push = (chunk: Buffer | string) => {
    if (disposed) return;
    const decoded = (typeof chunk === 'string' ? chunk : decoder.write(chunk)).replace(/[\u2028\u2029]/g, '\n');
    if (!decoded) return;
    let s = decoded;
    let composite = false;
    if (!pasting && pending) {
      clearTimer();
      const prefix = pending;
      pending = '';
      composite = true;
      if (discard && !PASTE_START.startsWith(prefix + decoded) && !(prefix + decoded).startsWith(PASTE_START)) {
        discard = false;
      } else if (prefix === '\x1b' && /^[\d\x1b]/.test(decoded)) {
        options?.onData(prefix, true);
        if (disposed) return;
      } else {
        s = prefix + decoded;
      }
    }
    let pos = 0;
    while (pos < s.length && !disposed) {
      if (pasting) {
        const block = pasteTail + s.slice(pos);
        pasteTail = '';
        const end = block.indexOf(PASTE_END);
        if (end < 0) {
          const keep = trailingPrefix(block, PASTE_END);
          appendPaste(block.slice(0, block.length - keep));
          pasteTail = keep ? block.slice(block.length - keep) : '';
          return;
        }
        appendPaste(block.slice(0, end));
        const finished = pasteBody;
        pasteBody = '';
        pasting = false;
        composite = true;
        const consumed = end + PASTE_END.length;
        s = block.slice(consumed);
        pos = 0;
        if (!discard) options?.onPaste(finished);
        discard = false;
        continue;
      }
      const start = s.indexOf(PASTE_START, pos);
      if (start >= 0) {
        if (start > pos) {
          options?.onData(s.slice(pos, start), false);
          if (disposed) return;
        }
        pasting = true;
        pasteBody = '';
        pasteTail = '';
        composite = true;
        pos = start + PASTE_START.length;
        continue;
      }
      const rest = s.slice(pos);
      const keep = trailingPrefix(rest, PASTE_START);
      const ready = keep ? rest.slice(0, rest.length - keep) : rest;
      const alone = !composite && !keep && chunk.length === 1 && ready.length === 1;
      if (ready) {
        options?.onData(ready, alone);
        if (disposed) return;
      }
      if (keep) holdPending(rest.slice(rest.length - keep));
      return;
    }
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
    if (pasting || pending) unfinished.set(input, { pasting, prefix: pasting ? pasteTail : pending });
    pending = '';
    pasteBody = '';
    pasteTail = '';
  };

  return { push, dispose };
}

// Read pending bytes before displaying a new prompt. The first immediate can run in the
// same turn as the previous answer, before the OS has delivered the rest of that read.
export async function discardPending(input: Input) {
  const wasRaw = Boolean(input.isRaw);
  const framer = createPasteFramer(input);
  const restore = () => {
    input.pause();
    input.off('data', framer.push);
    framer.dispose();
    input.setRawMode?.(wasRaw);
    process.off('exit', restore);
  };
  process.once('exit', restore);
  input.setRawMode?.(true);
  input.on('data', framer.push);
  input.resume();
  try {
    await setImmediate();
    await setImmediate();
  } finally {
    restore();
  }
}

// Decode keys separately from readline's editor. A whole paste, even one split over
// several reads, can only edit this answer. Only an Enter read on its own can finish it.
// onEdit receives the line after each edit, so a caller can tell when an answer was begun.
export async function numberedLine(
  input: Input, output: Output, question: string, cancelOnInterrupt = false, onEdit?: (line: string) => void, signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  await discardPending(input);
  if (signal?.aborted || !input.readable) return null;
  const keys = new PassThrough();
  const display = output.isTTY ? output : process.stderr.isTTY ? process.stderr : undefined;
  const editor = createInterface({ input: new PassThrough(), output: display, terminal: true, historySize: 0, escapeCodeTimeout: ESCAPE_TIMEOUT_MS });
  editor.setPrompt(question);
  emitKeypressEvents(keys, editor);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const wasRaw = Boolean(input.isRaw);
  const framed = display && process.env.TERM !== 'dumb';
  const cancel = () => { restore(); resolve(null); };
  const framer = createPasteFramer(input, {
    onPaste(text) {
      editor.write(sanitize(text).replaceAll('\n', ' '));
      onEdit?.(editor.line);
    },
    onData(text, isAlone) {
      if (text === '\x1b') { cancel(); return; }
      if (text === '\r') {
        if (isAlone) resolve(editor.line.trim());
        return;
      }
      if (text === '\n') return;
      keys.write(text);
    },
  });
  const receive = (chunk: Buffer | string) => framer.push(chunk);
  let restored = false;
  const onAbort = () => cancel();
  const restore = () => {
    if (restored) return;
    restored = true;
    signal?.removeEventListener('abort', onAbort);
    framer.dispose();
    input.pause();
    input.off('data', receive);
    input.off('end', cancel);
    input.setRawMode?.(wasRaw);
    if (framed) display.write('\x1b[?2004l');
    display?.write('\n');
    editor.close();
    keys.destroy();
    process.off('exit', restore);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
  };
  const terminate = (sig: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => {
    cancel();
    if (!process.listenerCount(sig)) process.exit(sig === 'SIGHUP' ? 129 : sig === 'SIGINT' ? 130 : 143);
  };
  const onInt = () => terminate('SIGINT');
  const onTerm = () => terminate('SIGTERM');
  const onHup = () => terminate('SIGHUP');
  keys.on('keypress', (s: string | undefined, key: Key) => {
    if (key.name === 'return' || key.name === 'enter') return;
    if (key.ctrl && key.name === 'c') {
      if (cancelOnInterrupt) cancel();
      else process.emit('SIGINT', 'SIGINT');
    } else if (key.name === 'escape' || (key.ctrl && key.name === 'd' && !editor.line)) cancel();
    else {
      editor.write(s, key);
      onEdit?.(editor.line);
    }
  });
  process.once('exit', restore);
  process.prependOnceListener('SIGINT', onInt);
  process.prependOnceListener('SIGTERM', onTerm);
  process.prependOnceListener('SIGHUP', onHup);
  signal?.addEventListener('abort', onAbort, { once: true });
  input.setRawMode?.(true);
  if (framed) display.write('\x1b[?2004h');
  input.on('data', receive);
  input.once('end', cancel);
  input.resume();
  output.write(question);
  return promise.finally(restore);
}

export function spawnInteractive(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return prepareInteractive(bin, args, cwd, env)();
}

export function prepareInteractive(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { stdin, stdout } = process;
  // A child can leave the terminal raw without changing Node's cached isRaw flag.
  const stty = stdin.isTTY && process.platform !== 'win32' ? resolveExecutable('stty', { PATH: '/usr/bin:/bin' }) : null;
  const mode = (arg: string) => spawnSync(stty!, [arg], { env: {}, stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8', timeout: 1000 });
  const saved = stty ? mode('-g').stdout?.trim() : undefined;
  const command = prepareCommand(bin, args, env);
  return () => {
    const child = spawn(command.bin, command.args, { ...command.options, cwd, stdio: 'inherit' });
    if (child.pid && (stdin.isTTY || stdout.isTTY)) {
      const restore = () => {
        process.off('exit', restore);
        if (saved) mode(saved);
        if (stdout.isTTY && process.env.TERM !== 'dumb') stdout.write('\x1b[0m\x1b[?25h\x1b[?2004l');
      };
      child.once('exit', restore);
      process.once('exit', restore);
    }
    return child;
  };
}
