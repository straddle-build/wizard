import type { AppOptions, runApp, TerminalInput } from 'tui';
import type { Input } from './terminal.ts';

// Kitty encodes modifiers as 1 + a bit mask. Caps Lock (64) and Num Lock (128) aren't chords.
const lockEnter = /^(\x1b\[13;\d+:3u)?\x1b\[13;(?:65|129|193)(?::1)?u(?:\x1b\[13;\d+:3u)?$/;
const keyRelease = /\x1b\[[\d:]+;\d+:3(?:;[\d:]*)?[A-Za-z~]/;
const returnRelease = /\x1b\[13;\d+:3u/;
const maxReport = '\x1b[13;193:1u'.length;
// A screen change starts a new app on the same input while Return may still be down.
const holds = new WeakMap<Input, { reportsReleases: boolean; enterDown: boolean }>();

export function runTui(start: typeof runApp, { input, keys, ...options }: AppOptions & { input: Input }) {
  let confirm: (() => void) | undefined;
  let read: (chunk: Uint8Array) => void;
  const terminal: TerminalInput = {
    isTTY: input.isTTY,
    setRawMode: input.setRawMode?.bind(input),
    write: input.write?.bind(input),
    pause: () => input.pause(),
    resume: () => input.resume(),
    off: event => input.off(event, read),
    on(event, deliver) {
      let prefix = '';
      // tui only knows what this app has held, so a hold from an earlier app ends at its Return keyup.
      let pressedHere = false;
      const hold = holds.get(input) ?? { reportsReleases: false, enterDown: false };
      holds.set(input, hold);
      read = chunk => {
        // tui 0.5.0 maps both lock-only Return and LF to newline. Check the wire bytes
        // without changing how tui frames split keys, batches or bracketed paste.
        if (chunk[0] === 27) prefix = '';
        const report = (prefix || chunk[0] === 27) && chunk.length <= 3 * maxReport
          ? prefix + String.fromCharCode(...chunk) : '';
        prefix = report.length < maxReport && /^\x1b[\[0-9;:]*$/.test(report) ? report : '';
        hold.reportsReleases ||= keyRelease.test(report);
        const press = lockEnter.exec(report);
        let pressed = false;
        // Ghostty can repeat a held Return as presses. A keyup may share the next press's read.
        if (press && (!hold.reportsReleases || !hold.enterDown || press[1])) confirm = () => { pressed = true; };
        deliver(chunk);
        confirm = undefined;
        if (pressed) app.press('enter');
        pressedHere ||= pressed;
        // Keyup clears "newline" with a lock on, or "enter" if the lock changed mid-press.
        hold.enterDown = pressedHere
          ? (pressed || hold.enterDown) && app.frame.held('newline') && app.frame.held('enter')
          : hold.enterDown && !returnRelease.test(report);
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
  return app;
}
