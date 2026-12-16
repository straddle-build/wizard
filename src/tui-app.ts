import type { AppOptions, runApp, TerminalInput } from 'tui';
import type { Input } from './terminal.ts';

// Kitty encodes modifiers as 1 + a bit mask. Caps Lock (64) and Num Lock (128) aren't chords.
const lockEnter = /^(\x1b\[13;\d+:3u)?\x1b\[13;(?:65|129|193)(?::1)?u(?:\x1b\[13;\d+:3u)?$/;
const keyRelease = /\x1b\[[\d:]+;\d+:3(?:;[\d:]*)?[A-Za-z~]/;
const maxReport = '\x1b[13;193:1u'.length;

export function runTui(start: typeof runApp, { input, keys, ...options }: AppOptions & { input: Input }) {
  let confirm: (() => void) | undefined;
  let read: (chunk: Uint8Array) => void;
  let reading = false;
  let afterUp: (() => void) | undefined;
  const settle = () => {
    const then = afterUp;
    afterUp = undefined;
    then?.();
  };
  const terminal: TerminalInput = {
    isTTY: input.isTTY,
    setRawMode: input.setRawMode?.bind(input),
    write: input.write?.bind(input),
    pause: () => input.pause(),
    resume: () => input.resume(),
    off(event) {
      afterUp = undefined;
      input.off(event, read);
    },
    on(event, deliver) {
      let prefix = '';
      let reportsReleases = false;
      let enterDown = false;
      read = chunk => {
        // tui 0.5.0 maps both lock-only Return and LF to newline. Check the wire bytes
        // without changing how tui frames split keys, batches or bracketed paste.
        if (chunk[0] === 27) prefix = '';
        const report = (prefix || chunk[0] === 27) && chunk.length <= 3 * maxReport
          ? prefix + String.fromCharCode(...chunk) : '';
        prefix = report.length < maxReport && /^\x1b[\[0-9;:]*$/.test(report) ? report : '';
        reportsReleases ||= keyRelease.test(report);
        const press = lockEnter.exec(report);
        let pressed = false;
        // Ghostty can repeat a held Return as presses. A keyup may share the next press's read.
        if (press && (!reportsReleases || !enterDown || press[1])) confirm = () => { pressed = true; };
        reading = true;
        deliver(chunk);
        confirm = undefined;
        if (pressed) app.press('enter');
        reading = false;
        // Keyup clears "newline" with a lock on, or "enter" if the lock changed mid-press.
        enterDown = (pressed || enterDown) && app.frame.held('newline') && app.frame.held('enter');
        if (!reportsReleases || !enterDown) settle();
      };
      input.on(event, read);
    },
  };
  const app = start({
    ...options, input: terminal, heldKeys: true,
    keys(key, frame) {
      if (confirm && key.name === 'newline' && key.event === 'press' && key.alone && !key.ctrl && !key.alt && !key.shift) {
        confirm();
        return false;
      }
      return keys?.(key, frame) ?? false;
    },
  });
  return Object.assign(app, {
    /** Runs `then` once Return is up. Stopping sooner turns key reports off, and the terminal drops the keyup. */
    afterReturn(then: () => void) {
      afterUp = then;
      if (!reading) settle();
    },
  });
}
