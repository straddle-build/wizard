import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import {
  renderScrollbackDiff, renderScrollbackMarkdown, renderScrollbackReport, shouldUseTuiScrollback,
  type ScrollbackDocument, type ScrollbackOptions,
} from '../src/tui-scrollback.ts';
import { cells } from '../src/tui.ts';
import { tuiTestOptions } from './tui-frame.ts';

const ROOT = join(import.meta.dirname, '..');
const rich = tuiTestOptions(5000);

const DEPTHS = {
  truecolor: { COLORTERM: 'truecolor' },
  256: { TERM: 'xterm-256color' },
  16: {},
  none: { NO_COLOR: '1', COLORTERM: 'truecolor' },
} satisfies Record<string, NodeJS.ProcessEnv>;

const terminal = (columns: number, env: NodeJS.ProcessEnv = DEPTHS.none): ScrollbackOptions => ({ output: { isTTY: true, columns }, env });

const DIFF = `diff --git a/src/pay.ts b/src/pay.ts
index 1111111..2222222 100644
--- a/src/pay.ts
+++ b/src/pay.ts
@@ -10,4 +10,5 @@ export async function charge() {
   const key = req.headers['x'];
-  return charges.create(body);
+  const total = 100;
+  return charges.create(body, { key });
 }
 // end
diff --git a/app/__init__.py b/app/__init__.py
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/app/__init__.py
@@ -0,0 +1,1 @@
+import os  # paths
`;

const REPORT: ScrollbackDocument = {
  title: 'Straddle Wizard Doctor',
  subtitle: 'Wizard 1.0.0',
  status: { tone: 'danger', label: 'FAIL' },
  sections: [
    {
      kind: 'key-values', heading: 'Checks', rows: [
        ['Node.js', '24.20.0', 'success'], ['Straddle CLI', 'missing credentials', 'danger'], ['Agents', 'none installed', 'warning'], ['Plugin', 'not checked', 'muted'],
      ],
    },
    { kind: 'table', heading: 'Agents', headers: ['Agent', 'Config', 'MCP'], rows: [['Codex', 'src/__init__.py|x', 'registered'], ['Cursor', '', '<none>']] },
    { kind: 'markdown', heading: 'Findings', source: '1. **High**: `src/pay.ts` charges twice.' },
    { kind: 'bullets', heading: 'Next steps', tone: 'warning', items: ['Run `straddle auth login`, then run this again.'] },
    { kind: 'bullets', heading: 'Skipped', items: [] },
    { kind: 'diff', heading: 'Changes', unifiedDiff: DIFF },
  ],
};

async function draw(render: Promise<string | null>): Promise<string> {
  const out = await render;
  assert.ok(out !== null, 'expected a rendered report, got the plain fallback');
  return out;
}

const linesOf = (out: string) => stripAnsi(out).split('\n');

// ---------- Gate ----------

test('scrollback styling needs a capable terminal on stdout, and nothing from stdin', () => {
  const capable: ScrollbackOptions = { output: { isTTY: true, columns: 80 }, env: { TERM: 'xterm-256color' }, nodeMajor: 24, hasTui: true };
  const cases: [string, ScrollbackOptions, boolean][] = [
    ['terminal', {}, true],
    ['tiny terminal', { output: { isTTY: true, columns: 20, rows: 4 } }, false],
    ['narrow terminal', { output: { isTTY: true, columns: 39, rows: 12 } }, false],
    ['short terminal', { output: { isTTY: true, columns: 40, rows: 11 } }, false],
    ['minimum size', { output: { isTTY: true, columns: 40, rows: 12 } }, true],
    ['unknown size', { output: { isTTY: true, columns: 0, rows: 0 } }, true],
    ['unknown width, short terminal', { output: { isTTY: true, rows: 11 } }, false],
    ['narrow target', { columns: 30 }, false],
    ['NO_COLOR', { env: { NO_COLOR: '1' } }, true],
    ['CI=0', { env: { CI: '0' } }, true],
    ['--plain', { plain: true }, false],
    ['piped stdout', { output: { columns: 80 } }, false],
    ['CI', { env: { CI: '1' } }, false],
    ['dumb terminal', { env: { TERM: 'dumb' } }, false],
    ['Node 22', { nodeMajor: 22 }, false],
    ['Node 23', { nodeMajor: 23 }, false],
    ['no tui', { hasTui: false }, false],
  ];
  for (const [name, options, expected] of cases) assert.equal(shouldUseTuiScrollback({ ...capable, ...options }), expected, name);
});

test('a closed gate resolves every renderer to null, so the caller prints its plain output', async () => {
  const plain = { ...terminal(100), plain: true };
  assert.equal(await renderScrollbackReport(REPORT, plain), null);
  assert.equal(await renderScrollbackMarkdown('# Title', plain), null);
  assert.equal(await renderScrollbackDiff(DIFF, plain), null);
});

const withoutTui = `import { registerHooks } from 'node:module';
  registerHooks({ resolve(name, context, next) {
    if (name === 'tui' || name.startsWith('tui/')) throw Object.assign(new Error(name), { code: 'ERR_MODULE_NOT_FOUND' });
    return next(name, context);
  } });`;

test('playbook list on a TTY prints the piped report on Node 22 or without tui', () => {
  const tty = `Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });`;
  const run = (setup: string) => execFileSync(process.execPath, [
    '--experimental-strip-types', '--import', `data:text/javascript,${encodeURIComponent(setup)}`, 'src/cli.ts', 'playbook', 'list',
  ], { cwd: ROOT, env: { PATH: process.env.PATH, TERM: 'xterm-256color' }, encoding: 'utf8', timeout: 5000 });
  const piped = run('');
  assert.match(piped, /^Payment operations playbooks\n/);
  assert.match(piped, /reconcile-payments/);
  assert.doesNotMatch(piped, /\x1b/);
  if (Number.parseInt(process.versions.node, 10) < 24) assert.equal(run(tty), piped);
  assert.equal(run(withoutTui + tty), piped);
});

// CI runs this on Node 22 as well. nodeMajor and hasTui open the gate, so the second pass reaches the failing import.
test('without the optional tui package, importing works and every renderer resolves to null', () => {
  const script = `${withoutTui}
    const { renderScrollbackDiff, renderScrollbackMarkdown, renderScrollbackReport } = await import('./src/tui-scrollback.ts');
    const base = { output: { isTTY: true, columns: 100 }, env: {} };
    const results = [];
    for (const opts of [base, { ...base, nodeMajor: 24, hasTui: true }]) {
      results.push(await renderScrollbackReport({ title: 'T', sections: [] }, opts), await renderScrollbackMarkdown('# T', opts), await renderScrollbackDiff('', opts));
    }
    console.log(JSON.stringify(results));`;
  const out = execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 5000 });
  assert.deepEqual(JSON.parse(out), [null, null, null, null, null, null]);
});

// ---------- Layout ----------

test('a report prints its status, title and sections, and leaves out empty ones', rich, async () => {
  const out = await draw(renderScrollbackReport({ ...REPORT, sections: REPORT.sections.slice(0, -1) }, terminal(100)));
  assert.equal(stripAnsi(out), ` FAIL  Straddle Wizard Doctor
Wizard 1.0.0

Checks
  ✓ Node.js       24.20.0
  × Straddle CLI  missing credentials
  ! Agents        none installed
  ○ Plugin        not checked

Agents
  Agent  │ Config            │ MCP
  ───────┼───────────────────┼───────────
  Codex  │ src/__init__.py|x │ registered
  Cursor │                   │ <none>

Findings
  1. High: src/pay.ts charges twice.

Next steps
  ! Run straddle auth login, then run this again.
`);
});

test('table cells wrap or stack when space runs out, and never lose text', rich, async () => {
  const finding = ['Critical', 'src/pay.ts:12', 'A retry without an idempotency key bills the customer twice', 'Send Idempotency-Key with every charge'];
  const table = { kind: 'table', headers: ['Severity', 'Location', 'Impact', 'Fix'], rows: [finding, ['Low', 'a.py:1', 'Minor', 'None']] } as const;
  const at = async (columns: number) => linesOf(await draw(renderScrollbackReport({ title: 'Review', sections: [table] }, terminal(columns))));
  const textOf = (lines: string[], from: number, to?: number) => lines.map(line => line.slice(from, to).trim()).filter(Boolean).join(' ');

  const wrapped = await at(80);
  const header = wrapped.find(line => line.includes('Impact'))!;
  const [impact, fix] = [header.indexOf('Impact'), header.indexOf('Fix')];
  // A blank row ends each one, with no box around them.
  const firstRow = wrapped.slice(wrapped.indexOf(header) + 2, wrapped.findIndex((line, i) => i > wrapped.indexOf(header) + 1 && /^[ │]*$/.test(line)));
  assert.doesNotMatch(wrapped.join('\n'), /[┌├└]/);
  assert.equal(textOf(firstRow, impact, fix - 2), finding[2]);
  assert.equal(textOf(firstRow, fix), finding[3]);

  // Four columns fit, but only a stacked row can keep Idempotency-Key whole.
  assert.match((await at(52)).join('\n'), /^ +Fix +Send Idempotency-Key with every charge$/m);

  const stacked = await at(40);
  assert.deepEqual(stacked.slice(2, 5), ['  Severity  Critical', '  Location  src/pay.ts:12', '  Impact    A retry without an']);
  assert.ok(textOf(stacked, 12).includes(`${finding[2]} ${finding[3]} Low`));
});

test('Markdown prose keeps a readable measure on a wide terminal', rich, async () => {
  const out = await draw(renderScrollbackMarkdown(`# Plan\n\n${'word '.repeat(60)}`, terminal(200)));
  const [title, blank, ...body] = linesOf(out);
  assert.deepEqual([title, blank], ['Plan', '']);
  assert.ok(Math.max(...body.map(cells)) <= 88);
  assert.equal(body.join(' ').trim().split(' ').length, 60);
});

// ---------- Diff ----------

test('a diff is unified below 140 columns and side by side from there', rich, async () => {
  const unified = linesOf(await draw(renderScrollbackDiff(DIFF, terminal(100))));
  assert.ok(unified.includes(' 11     -   return charges.create(body);'));
  assert.ok(unified.includes('     11 +   const total = 100;'));

  assert.ok(!linesOf(await draw(renderScrollbackDiff(DIFF, terminal(139)))).some(line => line.includes('│')));
  for (const columns of [140, 200]) {
    const split = linesOf(await draw(renderScrollbackDiff(DIFF, terminal(columns))));
    assert.ok(split.some(line => /^ 11 -   return charges\.create\(body\); +│  11 \+   const total = 100;$/.test(line)), `${columns} columns:\n${split.join('\n')}`);
  }
  // A report caps its own width, but its diff still gets the whole terminal.
  const report = linesOf(await draw(renderScrollbackReport({ title: 'Review', sections: [{ kind: 'diff', unifiedDiff: DIFF }] }, terminal(200))));
  assert.ok(report.some(line => line.indexOf('│') > 90));
});

test('a wide diff switches to unified before a change loses its last cells', rich, async () => {
  const before = 'x'.repeat(60);
  const after = '界'.repeat(30);
  const at = async (columns: number, suffix: string) => stripAnsi(await draw(renderScrollbackDiff(
    `@@ -10100 +10100 @@\n-${before}${suffix}\n+${after}${suffix}\n`, terminal(columns),
  )));
  assert.match(await at(140, ''), /│/);
  for (const columns of [139, 140, 144]) {
    const text = await at(columns, 'changed');
    assert.doesNotMatch(text, /│/);
    assert.ok(text.includes(`${before}changed`));
    assert.ok(text.includes(`${after}changed`));
  }
  assert.match(await at(200, 'changed'), /│/);
});

test('a change wider than unified scrollback keeps its tail within the row budget', rich, async () => {
  const diff = `@@ -0,0 +1 @@\n+${'x'.repeat(155)}tail\n`;
  const text = linesOf(await draw(renderScrollbackDiff(diff, terminal(140))));
  assert.ok(text.every(line => cells(line) <= 140));
  assert.match(text.join('\n'), /tail/);
  const capped = await draw(renderScrollbackDiff(diff, { ...terminal(140), maxLines: 2 }));
  assert.match(stripAnsi(capped), /1 more diff line not shown/);
  assert.doesNotMatch(capped, /tail/);
  const word = `${'x'.repeat(28)}界`;
  const wrapped = await draw(renderScrollbackDiff(`@@ -0,0 +1 @@\n+${word} next\n`, terminal(40)));
  assert.ok(stripAnsi(wrapped).includes(`${word}\n`));
  assert.match(stripAnsi(wrapped), /\+ next\n/);
});

test('each file in a diff starts a block and is highlighted in its own language', rich, async () => {
  const out = await draw(renderScrollbackDiff(DIFF, terminal(100, DEPTHS.truecolor)));
  const lines = linesOf(out);
  assert.equal(lines[lines.indexOf('a/app/__init__.py b/app/__init__.py') - 1], '');
  // "#" starts a comment in Python but not in TypeScript, so only a .py file splits the line there.
  assert.match(out, /m# paths\x1b/);
  assert.match(out, /mconst\x1b/);
});

test('a long diff stops at maxLines and says how much is left', rich, async () => {
  const lines = async (maxLines?: number) => linesOf(await draw(renderScrollbackDiff(DIFF, { ...terminal(100), maxLines })));
  assert.deepEqual((await lines(2)), ['a/src/pay.ts b/src/pay.ts', '@@ -10,4 +10,5 @@ export async function charge() {', '… 10 more diff lines not shown', '']);
  assert.equal((await lines(11)).at(-2), '… 1 more diff line not shown');
  assert.ok(!(await lines()).join('\n').includes('not shown'));
  assert.equal(await renderScrollbackDiff('', terminal(100)), '');
});

// ---------- Terminal output ----------

test('output is only text and SGR: no screen control, no trailing spaces, no line past the width', rich, async () => {
  for (const [depth, env] of Object.entries(DEPTHS)) {
    for (const columns of [40, 60, 100, 144]) {
      const opts = terminal(columns, env);
      const outputs = [
        await draw(renderScrollbackReport(REPORT, opts)), await draw(renderScrollbackDiff(DIFF, opts)),
        await draw(renderScrollbackMarkdown('## Links\n\n[docs](https://docs.straddle.com/api)\n\n```sh\nnpm test  \n```', opts)),
      ];
      for (const out of outputs) {
        const where = `${depth}, ${columns} columns`;
        const text = out.replace(/\x1b\[[\d;]*m/g, '');
        assert.ok(!text.includes('\x1b'), `${where}: an escape that is not SGR`);
        assert.doesNotMatch(text, / $/m, `${where}: trailing space`);
        assert.match(text, /[^\n]\n$/, `${where}: must end in one newline`);
        for (const line of out.split('\n')) {
          assert.ok(cells(line) <= columns, `${where}: too wide: ${JSON.stringify(line)}`);
          assert.equal(line.match(/\x1b\[[\d;]*m/g)?.at(-1) ?? '\x1b[0m', '\x1b[0m', `${where}: style runs into the next line`);
        }
      }
    }
  }
});

const sgrRuns = (out: string) => [...out.matchAll(/\x1b\[([\d;]*)m([^\x1b]*)/g)].map(([, code, text]) => ({ code: code!, text: text!.trim() })).filter(run => run.text);

test('NO_COLOR keeps weight and structure but sets no color', rich, async () => {
  const runs = sgrRuns(await draw(renderScrollbackReport(REPORT, terminal(144, DEPTHS.none))));
  assert.ok(runs.some(run => run.text === 'Checks' && run.code === '0;1'));
  for (const { code, text } of runs) assert.match(code, /^0(?:;[1-9])*$/, `color set on ${JSON.stringify(text)}`);
});

test('text is readable on a light terminal: it uses the terminal colors, and palette colors bring their own background', rich, async () => {
  for (const env of [DEPTHS.truecolor, DEPTHS['256']]) {
    const runs = sgrRuns(await draw(renderScrollbackReport(REPORT, terminal(144, env))));
    const bare = runs.filter(({ code }) => /;38;/.test(code) && !/;48;/.test(code)).map(run => run.text);
    assert.deepEqual(bare, ['✓', '×', '!', '!']);
    const codeOf = (text: string) => runs.find(run => run.text === text)?.code;
    assert.equal(codeOf('Checks'), '0;1');
    assert.equal(codeOf('Node.js'), '0;2');
    assert.match(codeOf('FAIL')!, /;48;/);
  }
});

test('a 16-color terminal still shows status in green, yellow and red', rich, async () => {
  const runs = sgrRuns(await draw(renderScrollbackReport(REPORT, terminal(100, DEPTHS[16]))));
  const codeOf = (text: string) => runs.find(run => run.text === text)?.code;
  assert.equal(codeOf('✓'), '0;1;92');
  assert.equal(codeOf('!'), '0;1;93');
  assert.equal(codeOf('×'), '0;1;91');
  assert.equal(codeOf('FAIL'), '0;30;101');
  assert.equal(codeOf('+'), '0;1;92;40');
  assert.equal(codeOf('-'), '0;1;91;40');
});

test('escape sequences in repository text never reach the terminal', rich, async () => {
  const hostile = 'a\x1b[2J\x1b]0;pwned\x07\x1b]52;c;cHduZWQ=\x07\x9b1A\rb\x1b[31mc';
  const doc: ScrollbackDocument = {
    title: hostile, subtitle: hostile, status: { tone: 'warning', label: hostile },
    sections: [
      { kind: 'key-values', heading: hostile, rows: [[hostile, hostile, 'success']] },
      { kind: 'table', headers: [hostile], rows: [[hostile], [`\`${hostile}\``]] },
      { kind: 'markdown', source: `# ${hostile}\n\n[${hostile}](https://x.test/${hostile})` },
      { kind: 'bullets', items: [hostile] },
      { kind: 'diff', unifiedDiff: `diff --git a/${hostile}.ts b/x.ts\n@@ -1,1 +1,1 @@ ${hostile}\n-${hostile.replace('\r', '')}\n+${hostile.replace('\r', '')}\n` },
    ],
  };
  const out = await draw(renderScrollbackReport(doc, terminal(100, DEPTHS.truecolor)));
  assert.doesNotMatch(out.replace(/\x1b\[[\d;]*m/g, ''), /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  assert.doesNotMatch(out, /\x1b\[31m|pwned|cHduZWQ/);
});
