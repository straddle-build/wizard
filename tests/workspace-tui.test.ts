import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { runHome } from '../src/home.ts';
import { agentPicker, IntegrationDraft, setupCatalog } from '../src/integration-draft.ts';
import { Workspace } from '../src/preview.ts';
import { formatRunStatus } from '../src/progress.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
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
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: '1' };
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

test('searchable launch menus filter lowercase p and reserve uppercase P for Privacy', rich, async t => {
  const { app, actions, screen } = await terminal(t, {
    kind: 'menu', title: 'Continue with Claude Code?', privacy: true,
    items: [{ label: 'Back to draft' }, { label: 'Configuration details', hint: 'Skill bundle, plugin, MCP' }],
  });
  app.type('plugin');
  assert.deepEqual(actions, []);
  assert.match(screen(), /> Configuration details/);
  assert.doesNotMatch(screen(), /Back to draft/);
  app.press('escape');
  app.type('P');
  assert.deepEqual(actions, [{ kind: 'privacy' }]);
});

test('editor footer keeps 0 Stack, Tab Draft, and Esc visible at 40, 52 and 80 columns', rich, async t => {
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript' });
  const { resize, screen } = await terminal(t, {
    kind: 'edit', field: 2, editable: true, correct: true, privacy: true, askable: true,
    summary: draft.summary(), ...draft.editor('sdk'),
  });
  assert.match(screen(), /\/ Filter \? 1–6 0 Stack Tab Draft Esc/);
  assert.doesNotMatch(screen(), /P Privacy/);
  resize(52, 16);
  assert.match(screen(), /0 Stack Tab Draft Esc P Privacy/);
  resize(80, 24);
  assert.match(screen(), /0 Stack Tab Draft Esc P Privacy/);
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

test('the full-screen editor shows why the saved agent was rejected alongside the choices', rich, async t => {
  const { screen, resize } = await terminal(t, {
    kind: 'edit', title: 'Where do you want to work?', field: 4, summary: new IntegrationDraft({}).summary(),
    items: [{ label: 'Claude Code' }, { label: 'Use an existing agent' }],
    lines: ["Codex isn't ready: Sign in with codex login"],
  });
  for (const [width, height] of [[40, 12], [120, 36]] as const) {
    resize(width, height);
    assert.match(screen(), /Codex isn't ready: Sign in with codex\s+login[\s\S]*Claude Code/);
  }
});

test('a draft filter keeps shortcuts as text until Escape, without changing the saved answer', rich, async t => {
  const draft = new IntegrationDraft({ sdk: 'Python' });
  const { app, actions, screen } = await terminal(t, {
    kind: 'edit', field: 2, editable: true, summary: draft.summary(),
    ...draft.editor('sdk'),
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

test('the agent picker and setup catalog stay searchable in a narrow terminal', rich, async t => {
  const detected = {
    agents: [
      { name: 'codex', label: 'Codex', status: 'needs-setup', actionsHint: 'Use existing session', setupReason: 'Sign in', version: '1', loggedIn: false },
      { name: 'antigravity', label: 'Google Antigravity CLI', status: 'ready', actionsHint: 'Launch agent or use existing session', setupReason: null, version: '1', loggedIn: true },
    ],
    antigravityApp: { detected: true, detail: null },
  } satisfies import('../src/clients.ts').PickerDetection;
  const { app, actions, screen, resize, terminal: ui, output } = await terminal(t, {
    kind: 'edit', ...agentPicker(detected),
  });
  for (const [columns, rows] of [[50, 18], [60, 20]] as const) {
    resize(columns, rows);
    assert.match(screen(), /> Google Antigravity CLI\s+Can start here/);
    assert.match(screen(), /Codex\s+Needs setup/);
    assert.match(screen(), /Use an existing agent/);
    assert.match(screen(), /Install or configure an agent/);
  }
  app.press('end');
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 3 }]);
  const catalog = setupCatalog(detected);
  ui.show({ ...catalog, kind: 'menu', index: 0, lines: [], project: '', stack: '' }, a => actions.push(a));
  while (!screen().includes('Claude Code')) await once(output, 'data', { signal: t.signal });
  app.type('/antigravity');
  assert.match(screen(), /Google Antigravity (?:desktop )?app/);
  assert.match(screen(), /Google Antigravity CLI/);
  assert.doesNotMatch(screen(), /Claude Code/);
  app.press('escape');
  assert.match(screen(), /Claude Code/);
  app.press('escape');
  assert.deepEqual(actions.at(-1), { kind: 'back' });
});

for (const [locks, mod, press] of [['Num Lock', 129, '\x1b[13;129u'], ['no locks', 1, '\x1b[13u']] as const) {
  test(`a held Ghostty Return with ${locks} opens Build without answering its prompt`, rich, async t => {
    const { app, input, output, terminal: ui, actions, screen } = await homeTerminal(t);
    process.env.TERM = 'xterm-ghostty';
    input.write(`\x1b[1;${mod}:1B\x1b[1;${mod}:3B${press}`);
    assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
    ui.show({
      kind: 'menu', title: 'Start now?', project: 'shop', stack: '', lines: [], index: 0, items: [{ label: 'Start' }],
    }, action => actions.push(action));
    while (!screen().includes('Start now?')) await once(output, 'data', { signal: t.signal });
    input.write(`\x1b[13;${mod}:2u`);
    for (let i = 0; i < 12; i++) input.write(press);
    assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
    input.write(`\x1b[13;${mod}:3u`);
    app.redraw();
    app.settle();
    input.write(press);
    assert.deepEqual(actions, [{ kind: 'choose', index: 1 }, { kind: 'choose', index: 0 }]);
  });
}

test('only a fresh Enter on the new screen can approve the next action', rich, async t => {
  const { app, input, output, terminal: ui, actions, screen } = await terminal(t, {
    kind: 'menu', title: 'Continue?', items: [{ label: 'Continue' }],
  });
  input.write('\x1b[13;1:2u');
  input.write('\n');
  input.write('\x1b[20');
  input.write('0~\r\r\x1b[20');
  input.write('1~');
  app.press('shift+enter');
  assert.equal(actions.length, 0);
  input.write('\r\r');
  input.write('\x1b[13;129u');
  input.write('\r');
  ui.show({
    kind: 'menu', title: 'Start now?', project: 'shop', stack: '', lines: [], index: 0,
    items: [{ label: 'Start' }, { label: 'Stop' }],
  }, action => actions.push(action));
  input.write('\r');
  input.write('\x1b[13;129u');
  while (!screen().includes('Start now?')) await once(output, 'data', { signal: t.signal });
  input.write('\x1b[13;129:2u');
  input.write('\x1b[13;129:3u');
  input.write('\n');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);
  input.write('\x1b[B');
  input.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }, { kind: 'choose', index: 1 }]);
  ui.release();
  assert.equal(input.listenerCount('data'), 0);
  assert.equal(output.listenerCount('resize'), 0);
  assert.equal(input.isRaw, false);
  assert.equal(input.isPaused(), true);
});

test('a masked key typed with Return goes to review once without echoing the value', rich, async t => {
  const { input, actions, written } = await terminal(t, { kind: 'secret', title: 'Sandbox key' });
  input.write('fixture\x1b[13;65u\x1b[13;65:2u');
  assert.deepEqual(actions, [{ kind: 'input', value: 'fixture' }]);
  assert.doesNotMatch(written(), /fixture/);
});

test('only a fresh Enter reviews a masked key, preserving pasted bytes that look like Enter', rich, async t => {
  const { input, actions, written } = await terminal(t, { kind: 'secret', title: 'Sandbox key' });
  input.write('\x1b[20');
  input.write('0~fixture');
  input.write('\x1b[13;129u');
  input.write('\x1b[201~');
  input.write('\n');
  input.write('\x1b[13;130u');
  input.write('\x1b[13;129:2u');
  input.write('\x1b[13;129:3u');
  assert.deepEqual(actions, []);
  assert.doesNotMatch(written(), /fixture/);
  input.write('\x1b[13;193:1u');
  assert.deepEqual(actions, [{ kind: 'input', value: 'fixture\x1b[13;129u' }]);
});

test('browser and saved-login rows precede the masked field and leave every action visible', rich, async t => {
  const { resize, screen, input, actions } = await terminal(t, {
    kind: 'menu', title: 'Connect', keyIndex: 2, items: [
      { label: 'Sign in' }, { label: 'Use saved login' },
      { label: 'Enter a key', hint: 'Private.' }, { label: 'Plan without credentials', hint: 'No writes.' },
    ],
  });
  resize(80, 24);
  assert.match(screen(), /Sign in[\s\S]*Use saved login[\s\S]*Sandbox API key[\s\S]*Plan without credentials/);
  input.write('\x1b[B');
  input.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('a masked Sandbox paste never becomes a search and Ctrl+C returns the terminal before interrupting', rich, async t => {
  const { input, output, actions, screen, written } = await terminal(t, {
    kind: 'menu', title: 'Set up Sandbox first', keyIndex: 0, items: [
      { label: 'Enter a key', hint: 'Check before saving.' },
      { label: 'Plan without credentials', hint: 'No writes.' },
    ],
  });
  input.write('/fixture');
  input.write('\x1b[B');
  input.write('\x1b[200~fixture-key\x1b[201~');
  assert.match(screen(), /••••••••/);
  assert.doesNotMatch(screen(), /filter/i);
  assert.doesNotMatch(written(), /fixture/);
  let interrupted = false;
  process.once('SIGINT', () => {
    interrupted = true;
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(output.listenerCount('resize'), 0);
    assert.match(written(), /\x1b\[\?1049l/);
  });
  input.write('\x03');
  assert.equal(interrupted, true);
  assert.deepEqual(actions, []);
});

test('Return on the masked key row asks for a key, then reviews a typed one without echoing it', rich, async t => {
  const { input, actions, screen, written } = await terminal(t, {
    kind: 'menu', title: 'Set up Sandbox first', keyIndex: 0, items: [
      { label: 'Enter a key', hint: 'Check before saving.' },
      { label: 'Plan without credentials', hint: 'No writes.' },
    ],
  });
  input.write('\x1b[13;129u\x1b[13;129:3u');
  assert.deepEqual(actions, []);
  assert.match(screen(), /Enter a key to continue/);
  input.write('fixture\x1b[13;129u\x1b[13;129:3u');
  assert.deepEqual(actions, [{ kind: 'input', value: 'fixture' }]);
  assert.doesNotMatch(written(), /fixture/);
});

test('Return on the draft rail jumps to the highlighted field', rich, async t => {
  const draft = new IntegrationDraft({ sdk: 'Python' });
  const { input, actions, screen } = await terminal(t, {
    kind: 'edit', field: 2, editable: true, summary: draft.summary(),
    ...draft.editor('sdk'),
  });
  input.write('\t');
  assert.match(screen(), /Enter Edit/);
  input.write('\x1b[B\r');
  assert.deepEqual(actions, [{ kind: 'jump', index: 3 }]);
});

async function homeTerminal(t: TestContext) {
  let home!: View;
  await runHome({
    cwd: process.cwd(), env: {},
    async show(view) { home = view; return { kind: 'back' }; },
    async ask() { return assert.fail('No question was submitted'); },
    async run() { assert.fail('No task was selected'); },
  });
  return terminal(t, home);
}

const numLockTap = '\x1b[13;129u\x1b[13;129:3u';

test('Home submits the whole question when typing and Return arrive together', rich, async t => {
  const { input, actions, screen } = await homeTerminal(t);
  assert.match(screen(), /> Try/);
  input.write(`what are charges?${numLockTap}`);
  assert.deepEqual(actions, [{ kind: 'input', value: 'what are charges?' }]);
});

test('Home opens the highlighted task when Down and Return arrive together', rich, async t => {
  const { input, actions, screen } = await homeTerminal(t);
  assert.match(screen(), /> Try/);
  input.write(`\x1b[B${numLockTap}`);
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

const ghosttyQuestion = 'what are charge\x1b[I\x1b[115;129;115u\x1b[115;129:3u\x1b[57441;130u\x1b[47;130;63u' +
  `\x1b[57441;129:3u\x1b[47;129:3u${numLockTap}\x1b[8;24;80t`;

for (const [description, bytes, expected] of [
  ['a question', ghosttyQuestion, { kind: 'input', value: 'what are charges?' }],
  ['a task', '\x1b[1;193:1B\x1b[1;193:3B\x1b[13;193u\x1b[13;193:3u', { kind: 'choose', index: 1 }],
] as const) {
  test(`Ghostty submits ${description} once regardless of where the reports split`, rich, async t => {
    const release = bytes.lastIndexOf('\x1b[', bytes.indexOf('\x1b[13;') - 1);
    for (const chunks of [[bytes], [...bytes], [bytes.slice(0, release), bytes.slice(release)]]) {
      const { input, actions, terminal, screen } = await homeTerminal(t);
      assert.match(screen(), /> Try/);
      for (const chunk of chunks) input.write(chunk);
      assert.deepEqual(actions, [expected]);
      terminal.release();
    }
  });
}

test('Home accepts a plain Return after text and a lock-free Kitty Return after navigation', rich, async t => {
  const question = await homeTerminal(t);
  question.input.write('What is ACH?\r');
  assert.deepEqual(question.actions, [{ kind: 'input', value: 'What is ACH?' }]);
  question.terminal.release();
  const task = await homeTerminal(t);
  task.input.write('\x1b[B\x1b[13u\x1b[13;1:2u');
  assert.deepEqual(task.actions, [{ kind: 'choose', index: 1 }]);
});

test('a split Return release lets the next Ghostty tap open the focused task', rich, async t => {
  const { input, actions, screen } = await homeTerminal(t);
  input.write('\x1b[1;193:3A');
  input.write('\x1b[13;193u');
  assert.match(screen(), /> Build an integration/);
  input.write('\x1b[13;193:');
  input.write('3u');
  input.write('\x1b[13;193u\x1b[13;193:3u');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('terminals without keyup reports can still tap Enter twice with Num Lock on', rich, async t => {
  const { input, actions, screen } = await homeTerminal(t);
  input.write('\x1b[13;129u');
  assert.match(screen(), /> Build an integration/);
  input.write('\x1b[13;129u');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('Ghostty Enter with Num Lock submits the Home question', rich, async t => {
  const { input, actions } = await homeTerminal(t);
  input.write('what are charges?');
  input.write('\x1b[13;129u');
  input.write('\x1b[13;129:3u');
  assert.deepEqual(actions, [{ kind: 'input', value: 'what are charges?' }]);
});

test('Ghostty Enter with Caps Lock opens the highlighted Home task even across reads', rich, async t => {
  const { input, screen, actions } = await homeTerminal(t);
  input.write('\x1b[B');
  assert.match(screen(), /> Build an integration/);
  input.write('\x1b[13;6');
  input.write('5u\x1b[13;65:3u');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('Home focuses the question first, keeps all groups visible and preserves the selection across resize', rich, async t => {
  const { app, actions, screen, resize, written } = await homeTerminal(t);
  for (const [width, height] of [[40, 12], [60, 18], [80, 24], [120, 36]] as const) {
    resize(width, height);
    assert.match(screen(), /Straddle Wizard/);
    assert.match(screen(), /> Try "How do payment holds work\?"/);
    assert.match(screen(), /Build an integration[\s\S]*Manage an integration[\s\S]*Investigate payments[\s\S]*Developer tools/);
    assert.match(screen(), /No project selected\s+SANDBOX/);
    assert.match(screen(), /Ctrl\+K/);
  }
  assert.doesNotMatch(written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  delete process.env.NO_COLOR;
  resize(80, 24);
  assert.match(screen(), /[▀▄]/);
  assert.match(screen(), /Find a playbook by the question it answers/);
  app.press('enter');
  assert.match(screen(), /> Build an integration/);
  app.press('down');
  resize(36, 8);
  app.press('enter');
  assert.deepEqual(actions, []);
  resize(40, 12);
  assert.match(screen(), /> Manage an integration/);
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 2 }]);
});

test('a draft survives task browsing and resize and Enter always asks from the field', rich, async t => {
  const { app, input, actions, screen, resize } = await homeTerminal(t);
  app.press('down');
  assert.match(screen(), /> Build an integration/);
  app.press('up');
  input.write('\x1b[200~add webhooks\rnow\x1b[201~');
  input.write('\n');
  input.write('\x1b[13;1:2u');
  assert.deepEqual(actions, []);
  resize(80, 24);
  assert.match(screen(), /add webhooks now/);
  app.press('tab');
  assert.match(screen(), /> Build an integration/);
  app.press('shift+tab');
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'input', value: 'add webhooks now' }]);
});

test('Escape clears a sensitive draft locally before exiting and Ctrl+K finds an action', rich, async t => {
  const home = await homeTerminal(t);
  home.app.type('Check chg_123');
  assert.match(home.screen(), /credential or payment ID/);
  home.app.press('escape');
  assert.deepEqual(home.actions, []);
  assert.doesNotMatch(home.screen(), /chg_123/);
  home.app.press('escape');
  assert.deepEqual(home.actions, [{ kind: 'back' }]);
  const finder = await homeTerminal(t);
  finder.resize(80, 24);
  finder.app.type('webhook');
  assert.match(finder.screen(), /Add Webhooks/i);
  finder.app.press('left');
  finder.app.press('ctrl+k');
  assert.deepEqual(finder.actions, [{ kind: 'find' }]);
});

test('shrinking below the minimum freezes a filtered preview without losing its selection', rich, async t => {
  const { app, resize, actions, screen } = await terminal(t, {
    kind: 'menu', title: 'Which app?', items: [{ label: 'Other' }, { label: 'Shop east' }, { label: 'Shop west' }],
  });
  app.type('shop');
  app.press('down');
  resize(36, 8);
  app.press('up');
  app.press('enter');
  assert.deepEqual(actions, []);
  resize(40, 12);
  assert.match(screen(), /Filter: shop/);
  assert.match(screen(), /> Shop west/);
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 2 }]);
});

test('editing text deletes whole graphemes and pasted line breaks never submit', rich, async t => {
  const { input, actions } = await terminal(t, { kind: 'input', title: 'Which framework?' });
  input.write('\x1b[200~  東京e\u0301\rBeta\x1b[201~');
  input.write('\x1b[D'.repeat(5));
  input.write('\x7f');
  input.write('都');
  assert.deepEqual(actions, []);
  input.write('\r');
  assert.deepEqual(actions, [{ kind: 'input', value: '東京都 Beta' }]);
});

test('a wider approval starts at the beginning and requires the full title, option and hint', rich, async t => {
  const { app, actions, resize, screen } = await terminal(t, {
    kind: 'menu', section: 'MCP', title: `Apply to /${'checkout/'.repeat(65)}target.json?`,
    items: [
      { label: `Replace /${'東京/'.repeat(90)}billing.toml`, hint: `Overwrite /${'config/'.repeat(70)}report.txt` },
      { label: 'Cancel' },
    ],
  });
  assert.match(screen(), /PgDn More/);
  app.press('enter');
  app.press('pagedown');
  assert.doesNotMatch(screen(), /Apply to/);
  resize(60, 12);
  assert.match(screen(), /Apply to/);
  let seen = '';
  for (let i = 0; i < 12; i++) {
    seen += screen().split('\n').slice(1, -3).join('').replaceAll(' ', '');
    if (!screen().includes('PgDn More')) break;
    app.press('enter');
    assert.deepEqual(actions, []);
    app.press('pagedown');
  }
  assert.equal(seen, `Applyto/${'checkout/'.repeat(65)}target.json?Replace/${'東京/'.repeat(90)}billing.tomlOverwrite/${'config/'.repeat(70)}report.txt`);
  app.press('pageup');
  app.press('enter');
  assert.deepEqual(actions, []);
  app.press('pagedown');
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);
});

test('the filtered option stays visible above long context and Enter returns from details without choosing', rich, async t => {
  const { app, actions, screen } = await terminal(t, {
    kind: 'menu', title: 'Set up servers?', lines: [...Array(19).fill('Server details'), 'Command target'],
    items: [{ label: 'Skip' }, { label: 'Set up', hint: 'Update the VS Code configuration.' }],
  });
  app.type('vs code');
  assert.match(screen(), /Update the VS Code configuration\./);
  app.press('tab');
  app.press('end');
  assert.match(screen(), /Command target/);
  app.press('enter');
  assert.deepEqual(actions, []);
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('an MCP file path wraps above both actions without forced paging', rich, async t => {
  const path = '/tmp/wizard-demo-abf1eb9q/Code/User/mcp.json';
  const { app, actions, screen, resize } = await terminal(t, {
    kind: 'menu', title: `Apply these changes to ${path}?`, section: 'MCP',
    lines: Array(25).fill('Register the Straddle API MCP and Docs MCP in VS Code:'),
    items: [{ label: 'Apply them' }, { label: 'Cancel' }],
  });
  for (const [cols, rows] of [[40, 12], [80, 24]] as const) {
    resize(cols, rows);
    assert.ok(screen().replaceAll(/\s/g, '').includes(`${path}?`));
    assert.match(screen(), /> Apply them/);
    assert.match(screen(), /Cancel/);
    assert.match(screen(), /Tab Scroll/);
  }
  app.press('enter');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);
});

test('widening past scrollable details returns focus to choices and text input', rich, async t => {
  const menu = await terminal(t, {
    kind: 'menu', title: 'Set up servers?',
    lines: Array.from({ length: 8 }, (_, i) => `Detail line ${i + 1}`),
    items: [{ label: 'Apply' }, { label: 'Cancel' }],
  });
  menu.app.press('tab');
  assert.match(menu.screen(), /Back to choices/);
  menu.resize(120, 36);
  assert.doesNotMatch(menu.screen(), /Back to choices/);
  menu.app.press('down');
  menu.app.press('enter');
  assert.deepEqual(menu.actions, [{ kind: 'choose', index: 1 }]);

  const input = await terminal(t, {
    kind: 'input', title: 'Which framework?',
    lines: Array.from({ length: 10 }, (_, i) => `Context ${i + 1}`),
  });
  input.app.press('tab');
  assert.match(input.screen(), /Back to input/);
  input.resize(120, 36);
  assert.doesNotMatch(input.screen(), /Back to input/);
  input.app.type('Remix');
  input.app.press('enter');
  assert.deepEqual(input.actions, [{ kind: 'input', value: 'Remix' }]);
});

test('View full report lays out Markdown tables at panel width across wide and narrow resizes', rich, async t => {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const repo = mkdtempSync(join(tmpdir(), 'wizard-report-panel-'));
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.state = 'blocked';
  receipt.stateReason = 'Setup blocked.';
  saveReceipt(receipt);
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 36 });
  let bytes = '';
  output.on('data', chunk => { bytes += chunk; });
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  const ui = new Terminal(input, output);
  let app: ReturnType<typeof ui.show> | undefined;
  let currentPage: Page | undefined;
  const workspace = new Workspace({
    release: () => ui.release(),
    show(page, send) { currentPage = page; app = ui.show(page, send); },
  });
  t.after(() => {
    workspace.release();
    process.env = env;
    rmSync(repo, { recursive: true, force: true });
  });
  workspace.project(repo);
  workspace.say('Setup report (straddle-setup.md)');
  workspace.sayMarkdown([
    '# Straddle setup report',
    '',
    'Status: blocked',
    '',
    '## Checks',
    '',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Agent client | Claude Code in a local checkout | Client installation is available |',
    '| Docs MCP | Configured for this project | Local settings are present |',
    '| Sandbox key | Missing \x1b]0;unsafe\x07\x1b[31mSTRADDLE_API_KEY\x1b[0m | Checked shell environment (not .env) |',
    '',
    '## Next actions',
    '',
    '- [ ] Check the Sandbox key before continuing.',
  ].join('\n'));
  const waitFor = async (pattern: RegExp) => {
    while (!app || !pattern.test(app.screen().join('\n'))) await once(output, 'data', { signal: t.signal });
  };
  const done = workspace.result(1);
  await waitFor(/View full report/);
  const viewIndex = currentPage!.items.findIndex((item) => item.label === 'View full report');
  assert.ok(viewIndex > 0, 'blocked result screen should place unblocking action before View full report');
  assert.match(currentPage!.items[0]!.label, /retry Setup/i);
  for (let i = 0; i < viewIndex; i++) app!.press('down');
  app!.press('enter');
  await waitFor(/Run report/);
  const borderWidths: number[] = [];
  for (const [cols, rows] of [[120, 36], [80, 24], [40, 12], [120, 36]] as const) {
    Object.assign(output, { columns: cols, rows });
    output.emit('resize');
    app!.settle();
    assert.equal(app!.screen().length, rows);
    const seen: string[] = [];
    app!.press('home');
    app!.settle();
    for (let i = 0; i < 30; i++) {
      const frame = app!.screen();
      seen.push(...frame);
      const before = frame.join('\n');
      app!.press('pagedown');
      app!.settle();
      if (app!.screen().join('\n') === before) break;
    }
    let topBorder = 0;
    for (const row of seen) {
      if (row.includes('┌') || row.includes('┐')) {
        const match = /┌[─┬]+┐/.exec(row);
        assert.ok(match, `${cols}x${rows}: broken top border: ${row}`);
        topBorder = Math.max(topBorder, match[0].length);
      }
      if (row.includes('├') || row.includes('┤')) assert.match(row, /├[─┼]+┤/, `${cols}x${rows}: broken divider: ${row}`);
      if (row.includes('└') || row.includes('┘')) assert.match(row, /└[─┴]+┘/, `${cols}x${rows}: broken bottom border: ${row}`);
    }
    assert.ok(topBorder > 0, `${cols}x${rows}: missing table border`);
    borderWidths.push(topBorder);
    const text = seen.join('\n');
    assert.match(text, /Setup report \(straddle-setup\.md\)/);
    assert.match(text, /Claude/);
    assert.match(text, /STRADDLE_/);
    assert.match(text, /☐ Check the Sandbox key/);
    assert.doesNotMatch(text, /unsafe/);
  }
  assert.ok(borderWidths[0]! > borderWidths[2]!, `expected wider 120x36 table (${borderWidths[0]}) than 40x12 (${borderWidths[2]})`);
  assert.equal(borderWidths[3], borderWidths[0], 'resizing back to 120x36 should restore table width');
  assert.doesNotMatch(bytes, /unsafe|\x1b\]0;/);
  app!.press('escape');
  await waitFor(/Exit to terminal/);
  const exitIndex = currentPage!.items.findIndex((item) => item.label === 'Exit to terminal');
  assert.ok(exitIndex > 0);
  for (let i = 0; i < exitIndex; i++) app!.press('down');
  app!.press('enter');
  await done;
});

test('rich Home preserves multilingual UTF-8 paste split at 1-byte and 7-byte boundaries without auto-submitting', rich, async t => {
  const question = 'How do I reconcile €50 Cafe\u0301 naïve 支払 платёж?';
  const payload = Buffer.concat([Buffer.from('\x1b[200~'), Buffer.from(question, 'utf8'), Buffer.from('\x1b[201~')]);
  for (const chunkSize of [7, 1]) {
    const { input, actions, resize, screen } = await homeTerminal(t);
    resize(100, 24);
    for (let i = 0; i < payload.length; i += chunkSize) {
      input.write(payload.subarray(i, i + chunkSize));
    }
    assert.deepEqual(actions, [], `chunkSize=${chunkSize} auto-submitted`);
    assert.doesNotMatch(screen(), /\ufffd|200~|201~/);
    input.write(Buffer.from('\r'));
    assert.deepEqual(actions, [{ kind: 'input', value: question }]);
  }
});

test('rich Home preserves a multilingual draft across shrink-below-minimum resizes, freezes blind input, and resumes editing on restore', rich, async t => {
  const { input, actions, resize, screen } = await homeTerminal(t);
  resize(80, 24);
  input.write(Buffer.from('How do I reconcile €50 Cafe\u0301 ', 'utf8'));
  for (const [cols, rows, blind] of [[30, 8, 'naïve '], [20, 6, '支払 '], [35, 10, '\r']] as const) {
    resize(cols, rows);
    assert.match(screen(), /Resize to 40×12/);
    input.write(Buffer.from(blind, 'utf8'));
    assert.deepEqual(actions, []);
    resize(80, 24);
    assert.match(screen(), /> How do I reconcile €50 Cafe\u0301|Café/);
  }
  input.write(Buffer.from('naïve 支払 платёж?', 'utf8'));
  input.write(Buffer.from('\r'));
  assert.deepEqual(actions, [{ kind: 'input', value: 'How do I reconcile €50 Cafe\u0301 naïve 支払 платёж?' }]);
});

test('Home renders active agent across terminal sizes and NO_COLOR, updates live without losing draft, and preserves credential warnings', rich, async t => {
  const home = {
    draft: '',
    placeholder: 'Try "How do payment holds work?"',
    agent: 'Checking agents…',
    suggest: (draft: string) => draft.includes('sk_test') ? { warning: 'Remove the credential or payment ID before asking.' } : {},
  };
  const items = [
    { label: 'Ask about public docs' },
    { label: 'Build an integration' },
    { label: 'Manage an integration' },
    { label: 'Investigate payments' },
    { label: 'Developer tools' },
    { label: 'Change agent', hint: 'Checking…' },
  ];
  const { app, terminal: ui, actions, resize, screen, written } = await terminal(t, {
    kind: 'home', title: 'Straddle Wizard', project: 'No project selected', home, items,
  });
  for (const [cols, rows] of [[40, 12], [60, 18], [80, 24], [120, 36]] as const) {
    resize(cols, rows);
    assert.match(screen(), /Checking agents…/);
  }
  app.type('How do holds ');
  home.agent = 'Agent: Codex';
  ui.update({ items: [...items.slice(0, 5), { label: 'Change agent', hint: 'Codex' }] });
  app.settle();
  assert.match(screen(), /Agent: Codex/);
  assert.match(screen(), /How do holds/);
  assert.equal(ui.promptIfIdle({ kind: 'agent' }), false);
  assert.deepEqual(actions, []);
  resize(40, 12);
  assert.match(screen(), /Agent: Codex/);
  assert.doesNotMatch(written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  delete process.env.NO_COLOR;
  resize(80, 24);
  assert.match(screen(), /Agent: Codex · SANDBOX/);
  app.type('sk_test_123');
  assert.match(screen(), /credential or payment ID/);
  assert.match(screen(), /Agent: Codex/);
});

test('promptIfIdle fires only when Home is idle on an empty question field and never interrupts task browsing', rich, async t => {
  const items = [
    { label: 'Ask about public docs' },
    { label: 'Build an integration' },
    { label: 'Manage an integration' },
  ];
  const browsing = await terminal(t, {
    kind: 'home', title: 'Straddle Wizard', project: 'No project selected', items,
    home: { draft: '', placeholder: 'Try asking', agent: 'Checking agents…', suggest: () => ({}) },
  });
  browsing.app.press('down');
  assert.equal(browsing.terminal.promptIfIdle({ kind: 'agent' }), false);
  assert.deepEqual(browsing.actions, []);
  browsing.terminal.release();

  const idle = await terminal(t, {
    kind: 'home', title: 'Straddle Wizard', project: 'No project selected', items,
    home: { draft: '', placeholder: 'Try asking', agent: 'Checking agents…', suggest: () => ({}) },
  });
  assert.equal(idle.terminal.promptIfIdle({ kind: 'agent' }), true);
  assert.deepEqual(idle.actions, [{ kind: 'agent' }]);
});

test('a roomy Sandbox screen shows the unverified warning beside the selected saved login', rich, async t => {
  const { screen, resize } = await terminal(t, {
    kind: 'menu', title: 'Set up Sandbox first', index: 1, keyIndex: 2,
    lines: ['Setup checks your project, CLI and key before Plan.'],
    items: [
      { label: 'Sign in with Straddle (opens browser)', hint: 'Connect Sandbox through your browser and save for the Straddle CLI.' },
      { label: 'Use saved Straddle CLI login', hint: 'Not verified. Your agent must confirm Sandbox credentials before requests.' },
      { label: 'Enter a Sandbox key', hint: 'Confirm before sending your key to sandbox.straddle.com or saving it.' },
      { label: 'Open Dashboard API keys', hint: 'Select Sandbox and the matching account in the Dashboard.' },
      { label: 'Run Setup without a key', hint: 'Setup reports what you need to fix.' },
      { label: 'Plan without credentials', hint: 'Code changes and Sandbox writes wait.' },
    ],
  });
  resize(100, 30);
  assert.match(screen(), /Sign in with Straddle \(opens browser\)\s+Connect Sandbox through your browser and save for the Straddle CLI\./);
  assert.match(screen(), /> Use saved Straddle CLI login\s+Not verified\. Your agent must confirm Sandbox credentials before requests\.\s+Sandbox API key/);
  assert.match(screen(), /Confirm before sending your key[\s\S]*Open Dashboard API keys[\s\S]*Code changes and Sandbox writes wait\./);
});

test('Sandbox connection links Get a key directly to /api-keys and renders multiple items before keyIndex without crashing on missing hints', rich, async t => {
  const { input, actions, screen, resize, written } = await terminal(t, {
    kind: 'menu',
    title: 'Connect to Sandbox',
    keyIndex: 2,
    lines: ['Use a saved CLI login or verify and save a Sandbox key before sending requests.'],
    items: [
      { label: 'Check the key from this shell' },
      { label: 'Use saved Straddle CLI login', hint: 'Not verified.' },
      { label: 'Enter a Sandbox key', hint: 'Confirm before sending your key.' },
      { label: 'Plan without credentials' },
      { label: 'Open Dashboard API keys', hint: 'https://dashboard.straddle.com/api-keys · Select Sandbox and the matching account in the Dashboard.' },
    ],
  });
  for (const [columns, rows] of [[40, 12], [100, 30]] as const) {
    resize(columns, rows);
    assert.match(screen(), /Check the key from this shell/);
    assert.match(screen(), /Use saved Straddle CLI login/);
    assert.match(screen(), /Get a key ↗/);
    assert.match(screen(), /Open Dashboard API keys/);
  }
  assert.match(written(), /\x1b\]8;;https:\/\/dashboard\.straddle\.com\/api-keys\x1b\\/);
  assert.doesNotMatch(written(), /\x1b\]8;;https:\/\/dashboard\.straddle\.com\x1b\\/);
  input.write('\x1b[B\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
});

test('Home and non-Home headers show explicit SANDBOX and PRODUCTION text labels across sizes and NO_COLOR, and bare e types into the Home question field', rich, async t => {
  const home = {
    draft: '',
    placeholder: 'Try "How do payment holds work?"',
    agent: 'Agent: Codex',
    environment: 'production' as const,
    suggest: () => ({}),
  };
  const items = [
    { label: 'Ask about public docs' },
    { label: 'Build an integration' },
    { label: 'Change agent', hint: 'Codex' },
    { label: 'Switch environment', hint: 'PRODUCTION · Live account, read-only · Switch to Sandbox' },
  ];
  const prodHome = await terminal(t, {
    kind: 'home', title: 'Straddle Wizard', project: 'No project selected', environment: 'production', home, items,
  });
  for (const [cols, rows] of [[40, 12], [60, 18], [80, 24], [120, 36]] as const) {
    prodHome.resize(cols, rows);
    assert.match(prodHome.screen(), /PRODUCTION · read-only/);
  }
  assert.doesNotMatch(prodHome.written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  // Pressing bare `e` on Home must type into the question field, never toggle environment.
  prodHome.app.type('explain holds');
  assert.deepEqual(prodHome.actions, []);
  assert.match(prodHome.screen(), /explain holds/);
  assert.match(prodHome.screen(), /PRODUCTION · read-only/);
  prodHome.app.press('enter');
  assert.deepEqual(prodHome.actions, [{ kind: 'input', value: 'explain holds' }]);
  prodHome.terminal.release();

  // Non-Home headers keep explicit SANDBOX / PRODUCTION labels even at narrow 40x12 with a long project name.
  for (const [environment, expected] of [['sandbox', /· SANDBOX/], ['production', /· PRODUCTION/]] as const) {
    const page = await terminal(t, {
      kind: 'menu',
      section: 'Audit',
      environment,
      project: 'very-long-monorepo-workspace-project-name',
      title: 'Check integration',
      items: [{ label: 'Continue' }, { label: 'Cancel' }],
    });
    for (const [cols, rows] of [[40, 12], [80, 24]] as const) {
      page.resize(cols, rows);
      assert.match(page.screen(), expected);
    }
    assert.doesNotMatch(page.written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
    page.terminal.release();
  }
});

test('Terminal renders statusLines across busy, menu, review, info, handoff, and result at narrow width and NO_COLOR without altering connection pages', rich, async t => {
  const statusLines = formatRunStatus({
    completed: ['Bundle verified'],
    current: 'Checking Claude Code',
    waitingForUser: false,
    waitingDetail: 'readiness check in progress',
  });
  const kinds: Array<Pick<View, 'kind' | 'items'>> = [
    { kind: 'busy', items: [] },
    { kind: 'menu', items: [{ label: 'Continue' }, { label: 'Cancel' }] },
    { kind: 'review', items: [{ label: 'Start' }, { label: 'Edit' }] },
    { kind: 'info', items: [] },
    { kind: 'handoff', items: [{ label: 'Print handoff and exit' }, { label: 'Stop' }] },
    { kind: 'result', items: [{ label: 'Exit to terminal' }] },
  ];
  for (const spec of kinds) {
    const view = await terminal(t, {
      ...spec,
      title: `Status check (${spec.kind})`,
      statusLines: [...statusLines, 'Steps: Setup ✓ · Plan ▶ 1/5'],
      lines: ['Details below.'],
    });
    for (const [cols, rows] of [[40, 12], [80, 24]] as const) {
      view.resize(cols, rows);
      const out = view.screen();
      assert.match(out, /Complete: Bundle verified/, `${spec.kind} @ ${cols}x${rows}`);
      assert.match(out, /Now: Checking Claude Code/, `${spec.kind} @ ${cols}x${rows}`);
      assert.match(out, /Waiting on you: No —/, `${spec.kind} @ ${cols}x${rows}`);
      assert.match(out, /Steps: Setup ✓ · Plan ▶ 1\/5/, `${spec.kind} @ ${cols}x${rows}`);
    }
    assert.doesNotMatch(view.written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
    view.terminal.release();
  }

  const connection = await terminal(t, {
    kind: 'menu',
    title: 'Connect to Sandbox',
    keyIndex: 0,
    statusLines: ['Complete: Should not render on connection'],
    lines: ['Enter a Sandbox key.'],
    items: [{ label: 'Enter a Sandbox key', hint: 'Read only check.' }, { label: 'Plan without credentials' }],
  });
  connection.resize(80, 24);
  assert.doesNotMatch(connection.screen(), /Should not render on connection/);
  connection.terminal.release();
});
