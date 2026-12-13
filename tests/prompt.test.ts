import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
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
  return { input, see, released, io: new Prompter(input, output, true) };
}

test('numbered prompts ignore leftover keys and never treat cancellation like piped EOF', { timeout: 3000 }, async t => {
  const { io, input, see, released } = terminal(t);
  const options = [{ label: 'Run', value: 1 }, { label: 'Stop', value: 0 }];
  input.write('\r');
  const first = io.choose('First?', options, 1);
  await see('Choose [2]');
  input.write('1');
  input.write('\r');
  assert.equal(await first, 1);
  released();
  input.write('\r');
  const second = io.choose('Next?', options, 1, 1);
  await see('Choose [2]');
  input.write('\x1b[20');
  input.write('0~1\r');
  input.write('\r');
  input.write('\x1b[201~');
  input.write('\r\r');
  input.write('\x1b');
  assert.equal(await second, null);
  released();
  const eof = io.choose('Run?', options, 1, 1);
  await see('Choose [2]');
  input.write('\x04');
  assert.equal(await eof, null);
  released();
});

test('numbered prompts retry invalid input and edit pasted text without accepting a second line', { timeout: 3000 }, async t => {
  const { io, input, see, released } = terminal(t);
  const choice = io.choose('Run?', [{ label: 'Go', value: true }, { label: 'Cancel', value: false }]);
  await see('Choose:');
  input.write('3');
  input.write('\r');
  await see('Enter a number');
  await see('Choose:');
  input.write('2');
  input.write('\r');
  assert.equal(await choice, false);
  released();
  const answer = io.ask('Language: ');
  await see('Language:');
  input.write('\x1b[200~ Type\rScriptx\x1b[201~');
  input.write('\x7f');
  input.write('\r');
  assert.equal(await answer, 'Type Script');
  released();
});
