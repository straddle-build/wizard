import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { cells, markdown, sanitize, sanitizeOneLine, type Look } from '../src/tui.ts';
import { Prompter } from '../src/ui.ts';

const plain = { width: 60, color: false };

// A report's pipe table, drawn.
function table(look: Look, headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return markdown(look, [headers, headers.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n'));
}

test('sanitize drops escape sequences and control characters and keeps lines; sanitizeOneLine joins them', () => {
  const text = 'Status:\tdone\x1b]0;pwned\x07\x1b[2J\r\nnext\x00\x9b \rlast';
  assert.equal(sanitize(text), 'Status:    done\nnext \nlast');
  assert.equal(sanitizeOneLine(text), 'Status:    done next  last');
});

test('a table too wide for 60 columns wraps inside its cells, between words, with a rule between wrapped rows', () => {
  assert.equal(table(plain, ['Check', 'Result', 'Evidence'], [['API key', 'present (env var), not verified', '`straddle auth status`'], ['Docs MCP', 'search **passed**', '']]), [
    '┌──────────┬──────────────────────┬────────────────────────┐',
    '│ Check    │ Result               │ Evidence               │',
    '├──────────┼──────────────────────┼────────────────────────┤',
    '│ API key  │ present (env var),   │ `straddle auth status` │',
    '│          │ not verified         │                        │',
    '├──────────┼──────────────────────┼────────────────────────┤',
    '│ Docs MCP │ search passed        │                        │',
    '└──────────┴──────────────────────┴────────────────────────┘',
  ].join('\n'));
});

test('color is applied after the width is measured: bold header, accent code, same box', () => {
  assert.equal(table({ width: 60, color: true }, ['Step', 'Status'], [['Setup', '`ready`']]), [
    '┌───────┬────────┐',
    '│ \x1b[1mStep \x1b[0m │ \x1b[1mStatus\x1b[0m │',
    '├───────┼────────┤',
    '│ Setup │ \x1b[36mready\x1b[0m  │',
    '└───────┴────────┘',
  ].join('\n'));
});

test('a Setup report written from the skill\'s template renders as headings, a boxed table and lists', () => {
  assert.equal(markdown(plain, readFileSync(new URL('fixtures/straddle-setup.md', import.meta.url), 'utf8')), [
    'Straddle Setup report',
    '',
    'Status: complete',
    'Environment: https://sandbox.straddle.com, explicitly',
    'selected (env var)',
    'Integration type: account',
    'API key present: yes (env var), not verified',
    'SDK: @straddlecom/straddle 0.4.0',
    'Acting account: not required',
    'Setup result: ready_with_warnings',
    '',
    '┌────────────────────┬──────────────────┬──────────────────┐',
    '│ Check              │ Result           │ Evidence         │',
    '├────────────────────┼──────────────────┼──────────────────┤',
    '│ Agent client       │ Claude Code      │ session          │',
    '├────────────────────┼──────────────────┼──────────────────┤',
    '│ Straddle CLI       │ 1.0.3;           │ `straddle        │',
    '│                    │ idempotent       │ --version`       │',
    '│                    │ creates yes      │                  │',
    '├────────────────────┼──────────────────┼──────────────────┤',
    '│ API key            │ present (env     │ `straddle auth   │',
    '│                    │ var), not        │ status`          │',
    '│                    │ verified         │                  │',
    '├────────────────────┼──────────────────┼──────────────────┤',
    '│ API reachability   │ not run (no      │ `straddle        │',
    '│ (CLI)              │ network in this  │ doctor`          │',
    '│                    │ session)         │                  │',
    '└────────────────────┴──────────────────┴──────────────────┘',
    '',
    'Warnings',
    '',
    '• API reachability wasn\'t checked, so run `straddle doctor`',
    '  before Integrate.',
    '',
    'Next actions',
    '',
    '1. Plan the integration with straddle-plan.',
    '',
    'Verify before merging',
    '',
    '☐ No API key, token, or `.env` content appears in this',
    '  report or the conversation.',
    '☑ The environment is Sandbox.',
  ].join('\n'));
});

// The integration report's "Sandbox writes run" table (skills straddle-integrate/steps/07-handoff.md) has ten columns:
// even at four cells each it needs 71, so at 60 each row is a box of column: value lines.
test('a table that cannot fit even at its narrowest stacks each row in its own box', () => {
  const sandboxWrites = '| # | Operation | Tool | Acting account | External ID | Idempotency key | Result | ID | Created or reused | Approved at |\n|---|---|---|---|---|---|---|---|---|---|\n'
    + '| 1 | Create customer | SDK `customers.create` | acct_7f3a | cust-northwind-001 | northwind-r1-customer-001 | 201 | 0f9b1c2e-4d5a-4b6c-8d7e-9f0a1b2c3d4e | created | 2026-10-03T04:50Z |';
  assert.equal(markdown(plain, sandboxWrites), [
    '┌──────────────────────────────────────────────────────────┐',
    '│ #                  1                                     │',
    '│ Operation          Create customer                       │',
    '│ Tool               SDK `customers.create`                │',
    '│ Acting account     acct_7f3a                             │',
    '│ External ID        cust-northwind-001                    │',
    '│ Idempotency key    northwind-r1-customer-001             │',
    '│ Result             201                                   │',
    '│ ID                 0f9b1c2e-4d5a-4b6c-8d7e-9f0a1b2c3d4e  │',
    '│ Created or reused  created                               │',
    '│ Approved at        2026-10-03T04:50Z                     │',
    '└──────────────────────────────────────────────────────────┘',
  ].join('\n'));
});

test('fenced code is hard-wrapped with its spacing kept, never cut', () => {
  assert.equal(markdown(plain, '```\nstraddle charges create --amount 1000 --currency USD --paykey "$PAYKEY" --idempotency-key northwind-r1-charge-001\n```'), [
    '  straddle charges create --amount 1000 --currency USD --pay',
    '  key "$PAYKEY" --idempotency-key northwind-r1-charge-001',
  ].join('\n'));
});

test('a report file\'s escape sequences and control characters are dropped, and CRLF lines parse', () => {
  assert.equal(markdown(plain, '# Report\r\n\r\nStatus: \x1b]0;pwned\x07done\x1b[2J\r\n- [ ] one\r\n'), 'Report\n\nStatus: done\n☐ one');
});

// Wide (CJK, emoji) text in every column, at widths down to where even four cells per column can't fit.
test('no line of a table is wider than the width, with wide text, at 20, 30 and 60 columns', () => {
  const headers = ['Step', '状態', 'Evidence', 'Notes'];
  const rows = [['Setup ✅', '完了しました', 'straddle-setup.md:Status', '日本語のメモ and a long-running sentence'], ['Test', '保留', '`straddle doctor`', '✨ none']];
  for (const width of [20, 30, 60]) {
    for (const color of [false, true]) {
      for (const line of table({ width, color }, headers, rows).split('\n')) assert.ok(cells(line) <= width, `${width}${color ? ' color' : ''}: ${cells(line)} cells: ${line}`);
    }
  }
});

// The Prompter on a fake terminal with the given environment (unset by default: CI and TERM as on a developer's
// machine); returns what it wrote.
async function inTerminal(screen: { isTTY?: boolean; columns?: number }, env: Record<string, string>, run: (io: Prompter) => Promise<unknown> | unknown): Promise<string> {
  const keys = ['NO_COLOR', 'CI', 'TERM'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    let text = '';
    const output = Object.assign(new PassThrough(), screen, { write: (chunk: string) => { text += chunk; return true; } });
    await run(new Prompter(new PassThrough(), output));
    return text;
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('a terminal gets no color in CI, on a dumb terminal or with NO_COLOR; CI=false and CI=0 are not CI', async () => {
  const drawn = (env: Record<string, string>) => inTerminal({ isTTY: true, columns: 100 }, env, (io) => {
    io.say(io.bold('Steps'));
    io.sayMarkdown('**Status**: done');
  });
  for (const env of [{ CI: 'true' }, { TERM: 'dumb' }, { NO_COLOR: '1' }]) {
    assert.equal(await drawn(env), 'Steps\n  Status: done\n', JSON.stringify(env));
  }
  for (const ci of ['false', '0']) assert.match(await drawn({ CI: ci }), /\x1b\[1mStatus/, ci);
});

test('a report fills a terminal up to 100 columns, or 80 when it reports no width; a pipe gets none', async () => {
  const widest = async (screen: { isTTY?: boolean; columns?: number }) => {
    const out = await inTerminal(screen, { NO_COLOR: '1' }, (io) => io.sayMarkdown('x'.repeat(500)));
    return Math.max(...out.split('\n').map(cells));
  };
  assert.equal(await widest({ isTTY: true, columns: 0 }), 80);
  assert.equal(await widest({ isTTY: true, columns: 200 }), 100);
  assert.equal(await widest({ columns: 200 }), 0);
});

test('a markdown table with only delimiter rows does not crash and emits no table', () => {
  assert.equal(markdown(plain, '| --- | --- |\n|---|'), '');
});

test('emoji, emoji sequences and CJK take two cells, so a table row with each keeps its borders aligned', () => {
  const [family, heart, thumbs] = ['\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u2764\uFE0F', '\u{1F44D}\u{1F3FD}'];
  for (const glyph of ['🟢', '🪄', '✅', heart, thumbs, family, '中', '\u26A0\uFE0F']) assert.equal(cells(glyph), 2, glyph);
  for (const glyph of ['✦', '✓', '▶', '☐', '\u2764', '\u26A0', 'e\u0301']) assert.equal(cells(glyph), 1, glyph);
  assert.equal(table(plain, ['Glyph', 'Name'], [['🟢', 'green circle'], ['🪄', 'magic wand'], ['✅', 'check mark'], [heart, 'red heart'], [thumbs, 'thumbs up, medium skin'], [family, 'family'], ['中', 'middle']]), [
    '┌───────┬────────────────────────┐',
    '│ Glyph │ Name                   │',
    '├───────┼────────────────────────┤',
    '│ 🟢    │ green circle           │',
    '│ 🪄    │ magic wand             │',
    '│ ✅    │ check mark             │',
    `│ ${heart}    │ red heart              │`,
    `│ ${thumbs}    │ thumbs up, medium skin │`,
    `│ ${family}    │ family                 │`,
    '│ 中    │ middle                 │',
    '└───────┴────────────────────────┘',
  ].join('\n'));
});

// A column never shrinks below its widest glyph or four cells, so a two-glyph CJK header stays whole and the box
// stays within the width: the long ID wraps instead.
test('a column keeps its widest glyph and four cells while another gives way', () => {
  const drawn = table({ width: 40, color: false }, ['状態', 'ID'], [['x', 'a'.repeat(40)]]);
  assert.equal(drawn, [
    '┌──────┬───────────────────────────────┐',
    '│ 状態 │ ID                            │',
    '├──────┼───────────────────────────────┤',
    '│ x    │ aaaaaaaaaaaaaaaaaaaaaaaaaaaaa │',
    '│      │ aaaaaaaaaaa                   │',
    '└──────┴───────────────────────────────┘',
  ].join('\n'));
  for (const line of drawn.split('\n')) assert.ok(cells(line) <= 40, line);
});

// A long report: widths are gathered in loops, not spread into Math.max, which throws past V8's argument limit.
test('a one-column table of 20,000 rows of 100-character IDs renders within the width', () => {
  const rows = Array.from({ length: 20_000 }, (_, i) => [`id-${String(i).padStart(6, '0')}-${'x'.repeat(89)}`]);
  const lines = table(plain, ['ID'], rows).split('\n');
  // Top rule, header, header rule, two lines per ID with a rule between rows, bottom rule.
  assert.equal(lines.length, 3 + 20_000 * 2 + 19_999 + 1);
  for (const line of lines) assert.ok(cells(line) <= 60, line);
});

test('table headers keep bold styling after inline code resets without changing column width', () => {
  const rendered = table({ width: 60, color: true }, ['Run `straddle` CLI', 'Flag `id`'], [['ok', '1']]);
  const lines = rendered.split('\n');
  assert.equal(lines[1], '│ \x1b[1mRun \x1b[36mstraddle\x1b[0m\x1b[1m CLI\x1b[0m │ \x1b[1mFlag \x1b[36mid\x1b[0m │');
  for (const line of lines) assert.equal(cells(line), cells(lines[0]!));
});

test('narrow terminal widths stay within look.width across tables and indented markdown lists', () => {
  const doc = [
    '# Heading',
    '        - 状態 deeply indented bullet item with words',
    '        1000. deeply indented numbered item',
    '| Key | Value |',
    '| --- | --- |',
    '| `straddle` | long-value-without-spaces |',
    '```',
    'straddle charges create --amount 1000 完了',
    '```',
  ].join('\n');
  for (let width = 1; width <= 12; width++) {
    for (const color of [false, true]) {
      const look = { width, color };
      for (const out of [table(look, ['Step', '状態'], [['Setup', '`完了`']]), table(look, ['Step', '状態', 'File'], []), markdown(look, doc)]) {
        for (const line of out.split('\n')) assert.ok(cells(line) <= width, `width=${width} color=${color}: ${cells(line)} cells: ${line}`);
      }
      const wide = markdown(look, '- 日本');
      if (width === 1) assert.ok(wide.includes('�'));
      else for (const glyph of '日本') assert.ok(wide.includes(glyph), `lost ${glyph} at width ${width}`);
    }
  }
});

function promptHarness(inputIsTTY: boolean, outputIsTTY = false) {
  const input = Object.assign(new PassThrough(), { isTTY: inputIsTTY });
  let out = '';
  const output = Object.assign(new PassThrough(), {
    isTTY: outputIsTTY,
    columns: 80,
    write: (chunk: string) => { out += chunk; return true; },
  });
  return { input, io: new Prompter(input, output), output: () => out };
}

test('Prompter.ask reads isTTY from its injected input stream and writes a newline on TTY Ctrl-D EOF', async () => {
  const ttyAnswer = promptHarness(true);
  ttyAnswer.input.write('  sandbox  \n');
  assert.equal(await ttyAnswer.io.ask('Env: '), 'sandbox');
  assert.equal(ttyAnswer.output(), 'Env: ');

  const ttyEof = promptHarness(true);
  ttyEof.input.end();
  assert.equal(await ttyEof.io.ask('Env: '), null);
  assert.equal(ttyEof.output(), 'Env: \n');

  const pipedAnswer = promptHarness(false);
  pipedAnswer.input.write('sandbox\n');
  assert.equal(await pipedAnswer.io.ask('Env: '), 'sandbox');
  assert.equal(pipedAnswer.output(), 'Env: \n');

  const pipedEof = promptHarness(false);
  pipedEof.input.end();
  assert.equal(await pipedEof.io.ask('Env: '), null);
  assert.equal(pipedEof.output(), 'Env: ');
});

test('Prompter.choose supports defaults, retries on invalid input, preserves falsy values, and returns null on EOF', async () => {
  const options = [
    { label: 'Proceed', value: true, hint: 'continue now' },
    { label: 'Cancel', value: false },
  ] as const;

  const def = promptHarness(false);
  def.input.write('\n');
  assert.equal(await def.io.choose('Confirm?', options, 1), false);
  assert.equal(def.output(), 'Confirm?\n  1) Proceed  continue now\n  2) Cancel\nChoose [2]: \n');

  const retry = promptHarness(false);
  retry.input.write('\n0\nabc\n1.5\n3\n1\n');
  assert.equal(await retry.io.choose('Confirm?', options), true);
  assert.equal(retry.output().match(/Enter a number from 1 to 2\./g)?.length, 5);

  const eof = promptHarness(true);
  eof.input.end();
  assert.equal(await eof.io.choose('Confirm?', options, 0), null);
  assert.ok(eof.output().endsWith('Choose [1]: \n'));
});
