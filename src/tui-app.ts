import type { Key } from 'tui';

export function isEnter(key: Key | null) {
  return key?.event === 'press' && (key.name === 'enter' || key.newline === 'cr') &&
    !key.ctrl && !key.alt && !key.shift;
}
