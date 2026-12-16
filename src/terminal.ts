import { spawn, spawnSync } from 'node:child_process';
import { createInterface, emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { prepareCommand, resolveExecutable } from './exec-path.ts';
import { sanitize } from './tui.ts';

export type Input = NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?(raw: boolean): unknown };
export type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };

// Read pending bytes before displaying a new prompt. The first immediate can run in the
// same turn as the previous answer, before the OS has delivered the rest of that read.
export async function discardPending(input: Input) {
  const wasRaw = Boolean(input.isRaw);
  input.setRawMode?.(true);
  input.resume();
  await setImmediate();
  await setImmediate();
  input.pause();
  input.setRawMode?.(wasRaw);
}

// Decode keys separately from readline's editor. A whole paste, even one split over
// several reads, can only edit this answer. Only an Enter read on its own can finish it.
// onEdit receives the line after each edit, so a caller can tell when an answer was begun.
export async function numberedLine(
  input: Input, output: Output, question: string, cancelOnInterrupt = false, onEdit?: (line: string) => void,
): Promise<string | null> {
  await discardPending(input);
  if (!input.readable) return null;
  const keys = new PassThrough();
  const display = output.isTTY ? output : process.stderr.isTTY ? process.stderr : undefined;
  const editor = createInterface({ input: new PassThrough(), output: display, terminal: true, historySize: 0, escapeCodeTimeout: 35 });
  editor.setPrompt(question);
  emitKeypressEvents(keys, editor);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  let paste: string | undefined;
  let alone = false;
  const receive = (chunk: Buffer) => {
    alone = chunk.length === 1;
    keys.write(chunk);
  };
  const wasRaw = Boolean(input.isRaw);
  const framed = display && process.env.TERM !== 'dumb';
  const cancel = () => resolve(null);
  const restore = () => {
    input.pause();
    input.off('data', receive);
    input.off('end', cancel);
    input.setRawMode?.(wasRaw);
    if (framed) display.write('\x1b[?2004l');
    display?.write('\n');
    editor.close();
    keys.destroy();
    process.off('exit', restore);
    process.off('SIGINT', interrupt);
  };
  const interrupt = () => {
    restore();
    process.exit(130);
  };
  keys.on('keypress', (s: string | undefined, key: Key) => {
    if (paste !== undefined) {
      if (key.name === 'paste-end') {
        editor.write(sanitize(paste).replaceAll('\n', ' '));
        paste = undefined;
        onEdit?.(editor.line);
      } else paste += key.sequence ?? '';
    } else if (key.name === 'paste-start') paste = '';
    else if (key.name === 'return' || key.name === 'enter') {
      if (alone) resolve(editor.line.trim());
    } else if (key.ctrl && key.name === 'c') {
      if (cancelOnInterrupt) cancel();
      else process.emit('SIGINT', 'SIGINT');
    } else if (key.name === 'escape' || (key.ctrl && key.name === 'd' && !editor.line)) cancel();
    else {
      editor.write(s, key);
      onEdit?.(editor.line);
    }
  });
  process.once('exit', restore);
  if (!process.listenerCount('SIGINT')) process.once('SIGINT', interrupt);
  input.setRawMode?.(true);
  if (framed) display.write('\x1b[?2004h');
  input.on('data', receive);
  input.once('end', cancel);
  input.resume();
  output.write(question);
  return promise.finally(restore);
}

export function spawnInteractive(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { stdin, stdout } = process;
  // A child can leave the terminal raw without changing Node's cached isRaw flag.
  const stty = stdin.isTTY && process.platform !== 'win32' ? resolveExecutable('stty', { PATH: '/usr/bin:/bin' }) : null;
  const mode = (arg: string) => spawnSync(stty!, [arg], { env: {}, stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8', timeout: 1000 });
  const saved = stty ? mode('-g').stdout?.trim() : undefined;
  const command = prepareCommand(bin, args, env);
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
}
