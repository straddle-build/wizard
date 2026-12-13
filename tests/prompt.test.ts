import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import stripAnsi from 'strip-ansi';
import { Prompter } from '../src/ui.ts';

function terminal(t: TestContext) {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  t.after(() => { process.env = env; });
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 40, rows: 12 });
  let out = '';
  output.on('data', chunk => { out += chunk; });
  const see = async (text: string) => {
    while (!stripAnsi(out).includes(text)) await once(output, 'data', { signal: t.signal });
    out = '';
  };
  const released = () => {
    assert.equal(input.isRaw, false);
    assert.equal(input.isPaused(), true);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(output.listenerCount('resize'), 0);
  };
  return { input, output, see, released, io: new Prompter(input, output), written: () => out };
}

const rich = { skip: Number.parseInt(process.versions.node) < 24, timeout: 3000 };

test('filtering duplicate labels by their hints keeps the original choice across a resize', rich, async t => {
  const { io, input, output, see, released, written } = terminal(t);
  const target = { path: 'billing' };
  const result = io.choose('Apply to /projects/long path/checkout/config.json?', [
    { label: 'Other', value: { path: 'other' } },
    { label: 'Deploy', value: { path: 'test' }, hint: 'Update test' },
    { label: 'Deploy', value: target, hint: 'Update \x1b]0;unsafe\x07billing' },
  ]);
  await see('Type to filter');
  input.write('UPDATE');
  input.write('\x1b[B');
  await setImmediate();
  output.columns = 80;
  output.rows = 24;
  output.emit('resize');
  await setImmediate();
  assert.match(stripAnsi(written()), /> Deploy/);
  assert.match(stripAnsi(written()), /Update billing/);
  assert.doesNotMatch(written(), /unsafe|\x1b\[(?:3|4)\d[m;]/);
  input.write('\r');
  assert.equal(await result, target);
  released();
});

test('no match, pasted answers, repeated and batched Enter cannot take the default', rich, async t => {
  const { io, input, see, released } = terminal(t);
  const options = [{ label: 'Run', value: true }, { label: 'Stop', value: false }];
  const result = io.choose('Start?', options, 0);
  await see('Type to filter');
  input.write('\x1b[13;1:2u');
  input.write('\r\r');
  input.write('\x1b[20');
  input.write('0~\r\r\x1b[20');
  input.write('1~');
  input.write('absent');
  await see('No matches');
  input.write('\r');
  input.write('\x15');
  input.write('stop');
  input.write('\r');
  assert.equal(await result, false);
  released();
  const cancel = io.choose('Continue?', options, 0, true);
  await see('Type to filter');
  input.write('\x1b');
  assert.equal(await cancel, null);
  released();
});

test('editing text deletes whole graphemes and pasted line breaks never submit', rich, async t => {
  const { io, input, see, released } = terminal(t);
  const answer = io.ask('Framework: ');
  await see('Enter');
  input.write('\x1b[200~  東京e\u0301\rBeta\x1b[201~');
  input.write('\x1b[D'.repeat(5));
  input.write('\x7f');
  input.write('都');
  input.write('\r');
  assert.equal(await answer, '東京都 Beta');
  released();
});
