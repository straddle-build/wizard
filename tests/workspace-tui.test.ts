import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { IntegrationDraft } from '../src/integration-draft.ts';
import type { Action, Page, View } from '../src/workspace-screen.ts';

const rich = { skip: Number.parseInt(process.versions.node) < 24, timeout: 3000 };
try {
  import.meta.resolve('tui');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
  rich.skip = true;
}

async function terminal(t: TestContext, view: View) {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 40, rows: 12 });
  let bytes = '';
  output.on('data', chunk => { bytes += chunk; });
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  const terminal = new Terminal(input, output);
  t.after(() => { terminal.release(); process.env = env; });
  const actions: Action[] = [];
  const page: Page = { project: 'shop', stack: '', items: [], lines: [], index: 0, ...view };
  const app = terminal.show(page, action => actions.push(action));
  const resize = (columns: number, rows: number) => {
    Object.assign(output, { columns, rows });
    output.emit('resize');
    app.settle();
    assert.equal(app.screen().length, rows);
  };
  return { input, output, terminal, app, actions, resize, screen: () => app.screen().join('\n'), written: () => bytes };
}

test('typing a hint narrows duplicate labels and arrows keep the original choice across resize', rich, async t => {
  const { input, actions, screen, resize, written } = await terminal(t, {
    kind: 'menu', section: 'Audit', title: 'Where should the report go?', items: [
      { label: 'Skip' },
      { label: 'Save', hint: 'Update test' },
      { label: 'Save', hint: 'Update \x1b]0;unsafe\x07billing' },
    ],
  });
  assert.match(screen(), /[Ff]ilter/);
  input.write('UPDATE');
  input.write('\x1b[B');
  assert.doesNotMatch(screen(), /Skip/);
  assert.match(screen(), /Update billing/);
  resize(120, 36);
  assert.match(screen(), /Straddle Wizard +\/ +Audit/);
  assert.match(screen(), /> Save/);
  assert.match(screen(), /Update billing/);
  assert.doesNotMatch(screen(), /Integration draft|Review project/);
  assert.doesNotMatch(written(), /unsafe|\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  input.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 2 }]);
});

test('an empty search cannot select a hidden option and Backspace removes a whole grapheme', rich, async t => {
  const { input, actions, screen } = await terminal(t, {
    kind: 'menu', title: 'Choose a project', items: [{ label: 'Shop' }, { label: '東京' }],
  });
  input.write('東京e\u0301');
  assert.match(screen(), /No matches/);
  input.write('\r');
  assert.deepEqual(actions, []);
  input.write('\x7f');
  assert.match(screen(), /> 東京/);
  input.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('a draft filter keeps shortcuts as text until Escape, without changing the saved answer', rich, async t => {
  const draft = new IntegrationDraft({ sdk: 'Python' });
  const { app, actions, screen } = await terminal(t, {
    kind: 'edit', field: 2, editable: true, summary: draft.summary(),
    ...draft.editor('sdk', 'TypeScript', 'TypeScript', new Set()),
  });
  assert.match(screen(), /\/ Filter/);
  app.type('/s1?');
  assert.match(screen(), /No matches/);
  app.press('escape');
  assert.match(screen(), /> Python\s+In draft/);
  assert.deepEqual(actions, []);
  app.type('/typescript');
  assert.match(screen(), /> TypeScript/);
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);
});
