import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderFlow } from '../src/companion-flow.ts';
import type { CompanionOption } from '../src/companion-view.ts';
import { cells } from '../src/tui.ts';

const hosted: CompanionOption = {
  id: 'a', label: 'Hosted checkout', summary: 'One redirect', tradeoffs: ['Less control'],
  steps: [
    { id: 'start', title: 'Choose a bank', detail: 'Redirect the buyer', object: 'bridge_token' },
    { id: 'finish', title: 'Return to the cart', detail: 'Show the order' },
  ],
};

test('the diagram follows the supplied steps in order with a connector only between steps', () => {
  const lines = renderFlow(hosted, 47);
  assert.match(lines.join('\n'), /Hosted checkout.*One redirect.*Choose a bank.*Redirect the buyer.*bridge_token.*▼.*Return to the cart.*Show the order.*Less control/s);
  assert.equal(lines.filter(line => line.startsWith('┌')).length, 2);
  assert.deepEqual(lines.map(line => line.trim()).filter(line => /^[│▼]$/.test(line)), ['│', '▼']);
  const empty = renderFlow({ id: 'b', label: 'Manual review', steps: [] }, 40).join('\n');
  assert.match(empty, /Manual review/);
  assert.doesNotMatch(empty, /┌|▼|Choose a bank/);
});

test('ASCII flows use only printable text and never pass terminal controls through', () => {
  const lines = renderFlow({ ...hosted, label: '\x1b]0;unsafe\x07Hosted\r\ncheckout' }, 33, { plain: true });
  assert.ok(lines.every(line => /^[ -~]*$/.test(line) && line.length <= 33));
  assert.doesNotMatch(lines.join(''), /unsafe/);
  assert.match(lines.join('\n'), /Hosted checkout.*\+---.*\| Choose a bank .*\n +\|\n +v\n\+---/s);
});

test('hard wraps preserve grapheme clusters and the last character of every field', () => {
  const cluster = '決済e\u0301\u{1f469}\u200d\u{1f4bb}';
  const label = cluster.repeat(26);
  const long = { id: 'p', label, steps: [{ id: 's', title: label, detail: label, object: label }] };
  for (const width of [8, 37, 79, 119, 159]) {
    for (const plain of [false, true]) {
      const lines = renderFlow(long, width, { plain });
      for (const line of lines) {
        assert.ok(cells(line) <= width, line);
        if (line.startsWith(plain ? '|' : '│')) assert.equal(cells(line), width, line);
        assert.doesNotMatch(line, /^\s*\u0301|\u200d(?: |$)|e(?: |$)/u);
      }
      assert.equal(lines.join('').replace(/[ ┌─┐│└┘+|\-]/g, ''), label.repeat(4));
    }
  }
});

test('unequal flows keep independent columns and the last step in either column', () => {
  const inline: CompanionOption = {
    id: 'b', label: '銀行口座', steps: [{ id: 'only', title: '明細', detail: 'Use existing details' }],
  };
  for (const width of [101, 102, 159]) {
    for (const [left, right] of [[inline, hosted], [hosted, inline]] as const) {
      const lines = renderFlow(left, width, { compare: right });
      assert.ok(lines.every(line => cells(line) <= width));
      const [first, second] = lines.find(line => /┌─.*┌─/.test(line))!.split(/ +/);
      assert.equal(first, second);
      const title = lines[0]!;
      assert.equal(cells(title.slice(0, title.indexOf(right.label))), cells(lines.find(line => /┌─.*┌─/.test(line))!.split(/(?=┌)/)[0]!));
      const last = lines.find(line => line.includes('Show the order'))!;
      assert.ok(left === hosted ? last.startsWith('│') : last.startsWith(' '));
    }
  }
});
