import type { Key } from 'tui';

export function isEnter(key: Key | null) {
  return key?.event === 'press' && (key.name === 'enter' || key.newline === 'cr') &&
    !key.ctrl && !key.alt && !key.shift;
}

// Ghostty reports a held Return as repeated presses even with both locks off.
export function heldReturnBase(key?: Key) {
  if (key?.newline === 'cr' || (key?.name === 'enter' &&
    (process.env.TERM === 'xterm-ghostty' || process.env.TERM_PROGRAM === 'ghostty'))) return key.base;
}
