import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { CompanionOption, CompanionQuestion, CompanionViewSnapshot, CompanionWorkbenchHost } from '../src/companion-view.ts';
import { PALETTE } from '../src/tui-theme.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS, type FrameHarness, type ViewportSize } from './tui-frame.ts';

const rich = tuiTestOptions(5000);
const BANNED_COLORS = ['#0ded62', '#7af3df', '#8bffed', '#3bbebe', '#081320', '#102036', '#164353'];
const APPROVAL_HASH = 'b301617d2daf7726d2907551c863373f4886b939ceb74b53ae13170ccdda7db3';

const request = {
  runId: 'run-1', client: 'claude', clientLabel: 'Claude Code', sessionShort: '8d6c21', repoPath: '/work/shop', repoName: 'shop',
};

const hosted: CompanionOption = {
  id: 'a', label: 'Hosted checkout', tradeoffs: ['Buyers leave your site'],
  steps: [
    { id: 'start', title: 'Redirect buyer', detail: 'Choose a bank', object: 'bridge_token' },
    { id: 'return', title: 'Return to cart', detail: 'Show the receipt' },
  ],
};
const embedded: CompanionOption = {
  id: 'b', label: 'Embedded form', steps: [{ id: 'link', title: 'Open inline form', detail: 'Stay on site' }],
};
const question: CompanionQuestion = {
  id: 'checkout', number: '2', title: 'Checkout', prompt: 'How should buyers pay?', recommendedOptionId: 'a', options: [hosted, embedded],
};
const longFlow: CompanionOption = {
  ...hosted, steps: Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, title: `Stage ${i}.`, detail: 'Process order' })),
};
const manyDecisions = Array.from({ length: 16 }, (_, i) => (
  { number: String(i + 10), topic: 'Topic', choice: `Choice ${i}.`, source: 'developer', kind: 'answer' as const }));

function session(patch: Partial<CompanionViewSnapshot> = {}) {
  let snapshot: CompanionViewSnapshot = {
    ...request, connection: 'connected', revision: 7, previewOptionId: null, previewSeq: 0, pendingSelection: null, notice: null, question,
    plan: {
      state: 'draft', label: 'Draft', detail: '', approvalHash: null, planPath: 'straddle-plan.md',
      visualPath: 'straddle-plan-visual.html', visualExists: true,
    },
    decisions: [{ number: '1', topic: 'Business model', choice: 'Marketplace', source: 'developer', kind: 'answer' }],
    ...patch,
  };
  const answers: [number, string][] = [];
  let listener: ((next: CompanionViewSnapshot) => void) | undefined;
  let disconnects = 0;
  function change(next: Partial<CompanionViewSnapshot>) {
    snapshot = { ...snapshot, ...next };
    listener?.(snapshot);
  }
  const host: CompanionWorkbenchHost = {
    initialSnapshot: () => snapshot,
    subscribe(receive) { listener = receive; return () => { listener = undefined; }; },
    select(revision, optionId) {
      answers.push([revision, optionId]);
      if (revision !== snapshot.revision) return { accepted: false, reason: 'Question changed. Choose again.', snapshot };
      const optionLabel = snapshot.question!.options.find(option => option.id === optionId)!.label;
      change({ pendingSelection: { revision, optionId, questionId: snapshot.question!.id, optionLabel } });
      return { accepted: true, revision, optionId };
    },
    refresh: () => ({ ...snapshot, notice: 'Checked disk' }),
    disconnect() { disconnects++; },
  };
  return {
    host, answers, change,
    // Resolves after the Workbench has drawn the update.
    async send(next: Partial<CompanionViewSnapshot>) { change(next); await setImmediate(); },
    get snapshot() { return snapshot; },
    get disconnects() { return disconnects; },
    get listening() { return !!listener; },
  };
}

async function workbench(t: TestContext, s = session(), size: ViewportSize = VIEWPORTS.standard, mono = false) {
  const { createCompanionWorkbenchController } = await import('../src/companion-tui.ts');
  let exits = 0;
  const controller = createCompanionWorkbenchController(s.host, { mono, onExit: () => { exits++; }, onUpdate: () => h.redraw() });
  const h: FrameHarness = await createFrameHarness({ ...size, mono, view: controller.view, keys: controller.keys, theme: controller.appOptions.theme });
  t.after(controller.dispose);
  return { h, s, controller, exits: () => exits };
}

async function disclosure(size: ViewportSize = VIEWPORTS.standard, overrides: Partial<typeof request> = {}, mono = false) {
  const { createCompanionDisclosureController } = await import('../src/companion-tui.ts');
  const completed: string[] = [];
  const controller = createCompanionDisclosureController({ ...request, ...overrides }, { mono, onComplete: answer => completed.push(answer) });
  const h = await createFrameHarness({ ...size, mono, view: controller.view, keys: controller.keys, theme: controller.appOptions.theme });
  return { h, controller, completed };
}

function colors(h: FrameHarness) {
  const seen = new Set<unknown>();
  for (let y = 0; y < h.rows(); y++) for (const { fg, bg } of h.rowCells(y)) seen.add(fg).add(bg);
  return seen;
}

// ---------- Disclosure ----------

for (const [keys, answer] of [
  [['1'], 'allow'], [['2'], 'decline'], [['up', 'enter'], 'allow'], [['left', 'enter'], 'allow'], [['down', 'enter'], 'decline'],
  [['right', 'enter'], 'decline'], [['escape'], 'decline'], [['ctrl+c'], 'decline'],
] as const) {
  test(`disclosure ${keys.join(' then ')} answers ${answer} once`, rich, async () => {
    const { h, controller, completed } = await disclosure();
    for (const key of keys) h.press(key);
    h.press('1');
    h.press('2');
    assert.equal(controller.result(), answer);
    assert.deepEqual(completed, [answer]);
  });
}

test('disclosure ignores Enter until a button is chosen, and never takes a paste or a modified key', rich, async () => {
  const { h, controller } = await disclosure();
  h.assertContains('Straddle Wizard · Companion');
  h.assertContains('Claude Code');
  h.assertContains('/work/shop');
  h.press('enter');
  h.press('space');
  h.paste('1');
  h.paste('1\r');
  h.press('alt+1');
  h.press('ctrl+2');
  assert.equal(controller.result(), undefined);
  h.press('up');
  h.press('shift+enter');
  h.press('alt+enter');
  assert.equal(controller.result(), undefined);
  h.press('enter');
  assert.equal(controller.result(), 'allow');
});

test('disclosure Tab moves only between Allow and Decline', rich, async () => {
  const { h, controller } = await disclosure();
  h.press('tab');
  assert.match(h.text(), /▸ 1 Allow/);
  h.press('tab');
  assert.match(h.text(), /▸ 2 Decline/);
  h.press('tab');
  assert.match(h.text(), /▸ 1 Allow/);
  h.press('shift+tab');
  h.press('enter');
  assert.equal(controller.result(), 'decline');
});

test('disclosure Shift+Tab starts from Decline, the last button', rich, async () => {
  const { h, controller } = await disclosure();
  h.press('shift+tab');
  h.press('enter');
  assert.equal(controller.result(), 'decline');
});

test('disclosure never clips the end of a repository path', rich, async () => {
  // With its label this path is 55 columns, two more than the dialog has at 60×18.
  const repoPath = `/work/${'x'.repeat(35)}42`;
  assert.equal(`Repository: ${repoPath}`.length, 55);
  const { h } = await disclosure(VIEWPORTS.compact, { repoPath });
  h.assertContains(repoPath);
  // Narrower dialogs break the path across rows, so join the rows before looking for it.
  for (const columns of [48, 49, 50, 80]) {
    h.resize(columns, 30);
    assert.ok(h.text().replace(/[│\s]/g, '').includes(repoPath), h.text());
  }
});

for (const size of [VIEWPORTS.tiny, VIEWPORTS.compact]) {
  test(`disclosure at ${size.columns}×${size.rows} must be read to the end before it can be allowed`, rich, async () => {
    const { h, controller } = await disclosure(size, { repoPath: `/work/${'long-folder/'.repeat(40)}shop` });
    h.assertContains('PgDn Read more   Esc Decline');
    h.assertAbsent('1 Allow');
    for (const key of ['1', '2', 'tab', 'enter', 'up', 'enter']) h.press(key);
    assert.equal(controller.result(), undefined);
    for (let i = 0; i < 30 && !h.contains('1 Allow'); i++) h.press('pagedown');
    h.assertContains('1 Allow');
    h.assertContains('writes.');
    h.press('enter');
    assert.equal(controller.result(), undefined);
    h.press('1');
    assert.equal(controller.result(), 'allow');
  });
}

test('disclosure in a terminal that is too small can only be declined', rich, async () => {
  const { h, controller } = await disclosure({ columns: 36, rows: 8 });
  h.assertContains('Resize to 40×12');
  h.press('1');
  h.press('up');
  h.press('enter');
  assert.equal(controller.result(), undefined);
  h.press('escape');
  assert.equal(controller.result(), 'decline');
});

// ---------- Live updates ----------

test('agent previews, revisions, approval and tampering update the frame without answering', rich, async t => {
  const { h, s } = await workbench(t);
  assert.match(h.text(), /> 1\. Hosted checkout/);
  await s.send({ previewSeq: 1, previewOptionId: 'b' });
  assert.match(h.text(), /> 2\. Embedded form/);
  h.assertContains('Open inline form');

  await s.send({ plan: { ...s.snapshot.plan, state: 'approved', label: 'Approved', approvalHash: APPROVAL_HASH } });
  h.assertContains('Plan: Approved b301617d');
  h.assertContains('Ready for Integrate or Test');
  await s.send({ plan: { ...s.snapshot.plan, state: 'modified-after-approval', label: 'Modified after approval' } });
  h.assertContains('Plan: Modified after approval');
  h.assertAbsent('b301617d');
  h.assertAbsent('Ready for Integrate or Test');
  assert.deepEqual(s.answers, []);
});

test('Enter sends the painted revision, and a stale answer is refused until the new question is chosen', rich, async t => {
  const { h, s } = await workbench(t);
  h.press('down');
  s.change({ revision: 8, question: { ...question, id: 'next', title: 'Next question', recommendedOptionId: undefined } });
  h.press('enter');
  assert.deepEqual(s.answers, [[7, 'b']]);
  h.assertContains('Question changed. Choose again.');
  h.assertContains('Next question');
  h.press('enter');
  assert.deepEqual(s.answers.slice(1), [[8, 'a']]);
  h.assertContains('Sent: Hosted checkout');
  h.press('enter');
  assert.equal(s.answers.length, 2);
});

test('holding Ghostty Return cannot answer the question that replaces a refused one', rich, async t => {
  const program = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = 'ghostty';
  t.after(() => {
    if (program === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = program;
  });
  const { h, s } = await workbench(t);
  s.change({ revision: 8 });
  for (let i = 0; i < 4; i++) h.input('\x1b[13u');
  assert.equal(s.answers.length, 1);
  h.input('\x1b[13;1:3u');
  h.advance(50);
  h.input('\x1b[13u');
  assert.equal(s.answers.length, 2);
});

test('disconnecting keeps the question, decisions and plan on screen and stops answers', rich, async t => {
  const { h, s, exits } = await workbench(t);
  await s.send({ connection: 'disconnected', question: null, disconnectedBy: 'agent', disconnectReason: 'Agent stopped' });
  for (const text of ['× Disconnected', 'Disconnected by agent: Agent stopped', 'How should buyers pay?', 'Marketplace', 'Plan: Draft']) h.assertContains(text);
  h.assertAbsent('Enter Select');
  h.press('enter');
  assert.deepEqual(s.answers, []);
  h.press('q');
  assert.equal(exits(), 1);
});

test('dispose stops listening and disconnects even with an update waiting', rich, async () => {
  const { createCompanionWorkbenchController } = await import('../src/companion-tui.ts');
  const s = session();
  let updates = 0;
  const controller = createCompanionWorkbenchController(s.host, { onUpdate: () => { updates++; } });
  s.change({ notice: 'Late' });
  controller.dispose();
  await setImmediate();
  assert.equal(updates, 0);
  assert.equal(s.listening, false);
  assert.equal(s.disconnects, 1);
});

// ---------- Layout ----------

test('every size keeps the question, choice, flow and exit visible and picks its layout', rich, async t => {
  const { h } = await workbench(t);
  h.resizeSweep([
    VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, { columns: 90, rows: 24 }, { columns: 103, rows: 30 },
    { columns: 104, rows: 30 }, VIEWPORTS.medium, { columns: 143, rows: 40 }, { columns: 144, rows: 40 }, VIEWPORTS.wide,
  ], ({ columns, rows }) => {
    const body = h.text();
    for (const text of ['◆ Straddle Wizard · Companion', '● Connected · Claude Code', 'Plan: Draft', '2. Checkout', 'How should buyers pay?', '> 1. Hosted checkout', '┌─']) {
      h.assertContains(text, `${columns}×${rows} should show ${text}:\n${body}`);
    }
    assert.match(h.line(rows - 1), /Enter Select.*Q Exit$/);
    const divided = h.screen().some(line => line === '─'.repeat(columns));
    assert.equal(divided, columns < 104, `${columns}×${rows} stacked divider:\n${body}`);
    assert.equal(h.contains('Compare: ON (c)'), columns >= 144);
    assert.equal(h.contains('Open inline form'), columns >= 144);
  });
  h.press('c');
  h.assertContains('Compare: OFF (c)');
  h.assertAbsent('Open inline form');
  h.press('c');
  assert.match(h.text(), /│ Redirect buyer +│ +│ Open inline form +│/);
});

test('a terminal that is too small cannot preview or answer, only exit', rich, async t => {
  const { h, s, exits } = await workbench(t);
  h.resize(36, 8);
  h.assertContains('Resize to 40×12');
  h.assertContains('Q Exit');
  for (const key of ['down', 'enter', 'c', 'tab']) h.press(key);
  assert.deepEqual(s.answers, []);
  h.resize(80, 24);
  assert.match(h.text(), /> 1\. Hosted checkout/);
  h.resize(36, 8);
  h.press('q');
  assert.equal(exits(), 1);
  h.press('ctrl+c');
  assert.equal(exits(), 2);
});

test('a question with one option never offers Compare', rich, async t => {
  const { h, s } = await workbench(t, session({ question: { ...question, options: [hosted] } }), VIEWPORTS.wide);
  h.assertAbsent('Compare');
  h.press('c');
  h.press('down');
  assert.match(h.text(), /> 1\. Hosted checkout/);
  h.press('enter');
  assert.deepEqual(s.answers, [[7, 'a']]);
});

for (const size of [VIEWPORTS.compact, VIEWPORTS.standard]) {
  test(`twelve options scroll at ${size.columns}×${size.rows} with the flow and decisions still visible`, rich, async t => {
    const options = Array.from({ length: 12 }, (_, i) => (
      { id: `o${i}`, label: `Choice ${i + 1}!`, steps: [{ id: 's', title: `Flow ${i + 1}!`, detail: 'Run it' }] }));
    const { h, s } = await workbench(t, session({ question: { ...question, recommendedOptionId: undefined, options } }), size);
    h.assertAbsent('12. Choice 12!');
    for (let i = 0; i < 12; i++) {
      h.assertContains(`> ${i + 1}. Choice ${i + 1}!`);
      h.assertContains(`│ Flow ${i + 1}!`);
      h.assertContains('How should buyers pay?');
      h.assertContains('Confirmed choices');
      h.press('down');
    }
    h.assertContains('> 1. Choice 1!');
    h.press('up');
    h.assertContains('> 12. Choice 12!');
    assert.deepEqual(s.answers, []);
  });
}

test('continued prompt text wraps before the scrollbar at 60×18', rich, async t => {
  // Two pinned lines, then Y in the last readable column and Z on the next row.
  const prompt = `${'word '.repeat(22)}${'x'.repeat(54)}YZ`;
  const { h } = await workbench(t, session({ question: { ...question, prompt } }), VIEWPORTS.compact);
  assert.match(h.text(), /Question, continued.*\n +x{54}Y.*\n +Z/);
});

test('a prompt at the protocol limit leaves room for options and flow and can be read to its end', rich, async t => {
  const prompt = `${'word '.repeat(816)}LASTWORD`;
  const { h } = await workbench(t, session({ question: { ...question, prompt } }));
  h.resizeSweep([VIEWPORTS.tiny, VIEWPORTS.compact, VIEWPORTS.standard, VIEWPORTS.medium, VIEWPORTS.wide], () => {
    h.assertContains('> 1. Hosted checkout');
    h.assertContains('┌─');
  });
  h.resize(80, 24);
  h.assertAbsent('LASTWORD');
  h.press('tab');
  for (let i = 0; i < 100 && !h.contains('LASTWORD'); i++) h.press('pagedown');
  h.assertContains('LASTWORD');
});

for (const [name, patch] of [
  ['with decisions', { decisions: manyDecisions }],
  ['with nothing else to scroll', { decisions: [], plan: { ...session().snapshot.plan, visualPath: '' } }],
] as const) {
  test(`the end of a long focused option can be read by scrolling ${name}`, rich, async t => {
    const label = `${'label '.repeat(100)}LASTWORD`;
    const options = [{ ...embedded, id: 'long', label }, hosted];
    const { h, s } = await workbench(t, session({ ...patch, question: { ...question, recommendedOptionId: 'long', options } }), VIEWPORTS.compact);
    h.assertContains('> 1. label');
    h.assertAbsent('(recommended)');
    h.press('tab');
    h.assertContains('Option, continued');
    for (let i = 0; i < 30 && !h.contains('(recommended)'); i++) h.press('pagedown');
    h.assertContains('LASTWORD (recommended)');
    h.press('down');
    h.assertAbsent('Option, continued');
    assert.deepEqual(s.answers, []);
  });
}

test('narrow footers shorten the scrolling hints instead of dropping them', rich, async t => {
  const { h, s } = await workbench(t, session({ decisions: manyDecisions }), VIEWPORTS.tiny);
  assert.match(h.line(11), /^ Enter Select   ↑↓   Tab   PgDn +Q Exit$/);
  h.resize(60, 18);
  assert.match(h.line(17), /^  Enter Select   ↑↓ Preview   Tab (?:Page|Decisions|Flow)   PgDn(?: Scroll)? +Q Exit$/);
  h.resize(80, 24);
  assert.match(h.line(23), /Enter Select   ↑↓ Preview   Tab Decisions   PgDn Scroll   R Refresh +Q Exit$/);
  await s.send({ question: null });
  h.resize(40, 12);
  assert.match(h.line(11), /^ PgDn Scroll   R Refresh +Q Exit$/);
});

// ---------- Keyboard ----------

test('arrows preview, Tab pages a long flow and wraps, and paging never moves the choice or answers', rich, async t => {
  const { h, s } = await workbench(t, session({ question: { ...question, options: [longFlow, embedded] } }));
  h.assertContains('Tab Page');
  h.assertContains('Stage 0.');
  h.press('pagedown');
  h.assertAbsent('Stage 0.');
  h.press('pageup');
  h.assertContains('Stage 0.');
  h.press('end');
  h.assertContains('Stage 11.');
  h.press('tab');
  h.assertContains('Stage 0.');
  h.press('tab');
  h.assertAbsent('Stage 0.');
  h.press('home');
  h.assertContains('Stage 0.');
  h.press('space');
  h.assertContains('Stage 0.');
  assert.match(h.text(), /> 1\. Hosted checkout/);
  h.press('down');
  h.assertContains('Open inline form');
  h.press('space');
  assert.deepEqual(s.answers, []);
});

test('Tab switches the scrolling keys between overflowing decisions and the flow', rich, async t => {
  const { h, s } = await workbench(t, session({ decisions: manyDecisions, question: { ...question, options: [longFlow, embedded] } }));
  h.assertContains('Tab Decisions');
  h.press('tab');
  h.assertContains('Tab Flow');
  h.press('end');
  h.assertContains('Choice 15.');
  h.assertContains('Stage 0.');
  h.press('tab');
  h.press('end');
  h.assertContains('Choice 15.');
  h.assertContains('Stage 11.');
  h.press('down');
  h.assertContains('Choice 0.');
  h.assertContains('Tab Decisions');
  assert.deepEqual(s.answers, []);
});

test('clicking an option previews it without answering', rich, async t => {
  const { h, s } = await workbench(t);
  const at = h.find('2. Embedded form')!;
  h.click(at.x, at.y);
  assert.match(h.text(), /> 2\. Embedded form/);
  h.assertContains('Open inline form');
  assert.deepEqual(s.answers, []);
});

test('refresh shows the notice row only while there is a notice', rich, async t => {
  const { h } = await workbench(t);
  h.assertAbsent('Checked disk');
  h.press('r');
  assert.equal(h.find('Checked disk')?.y, 2);
});

// ---------- Theme ----------

test('color mode uses the obsidian surfaces and none of the old navy, cyan or green', rich, async t => {
  const { h, s } = await workbench(t, session(), VIEWPORTS.wide);
  const modal = await disclosure();
  const check = (harness: FrameHarness) => {
    const seen = colors(harness);
    for (const color of BANNED_COLORS) assert.ok(!seen.has(color), `${color} is banned`);
    return seen;
  };
  const modalColors = check(modal.h);
  assert.ok(modalColors.has(PALETTE.card) && modalColors.has(PALETTE.canvas));
  const seen = check(h);
  for (const color of [PALETTE.well, PALETTE.canvas, PALETTE.card, PALETTE.chosen, PALETTE.hairline, PALETTE.borderStrong, PALETTE.wizard]) {
    assert.ok(seen.has(color), `${color} should be used`);
  }
  const chosen = h.find('> 1. Hosted checkout')!;
  h.assertCell(chosen.x, chosen.y, { bg: PALETTE.chosen, fg: PALETTE.paper });
  h.assertCell(Math.floor(160 / 3) - 3, chosen.y, { bg: PALETTE.chosen });
  const box = h.find('│ Redirect buyer')!;
  h.assertCell(box.x, box.y, { fg: PALETTE.borderStrong, bg: PALETTE.canvas });
  h.assertCell(box.x + 2, box.y, { fg: PALETTE.body });
  const arrow = h.find('▼')!;
  h.assertCell(arrow.x, arrow.y, { fg: PALETTE.wizard });
  const tradeoff = h.find('- Buyers leave')!;
  h.assertCell(tradeoff.x, tradeoff.y, { fg: PALETTE.muted });
  h.assertCell(0, 0, { bg: PALETTE.well });
  h.assertCell(0, 45, { bg: PALETTE.well });
  await s.send({ connection: 'disconnected', disconnectedBy: 'agent' });
  assert.ok(check(h).has(PALETTE.danger));
});

test('NO_COLOR keeps every state readable with no color in any cell', rich, async t => {
  const s = session({ decisions: manyDecisions });
  const { h } = await workbench(t, s, VIEWPORTS.standard, true);
  h.resizeSweep([{ columns: 36, rows: 8 }, VIEWPORTS.tiny, VIEWPORTS.standard, VIEWPORTS.medium, VIEWPORTS.wide], () => h.assertMonoClean());
  h.assertContains('> 1. Hosted checkout');
  await s.send({ plan: { ...s.snapshot.plan, state: 'approved', label: 'Approved', approvalHash: APPROVAL_HASH }, notice: 'Saved' });
  h.assertMonoClean();
  await s.send({ connection: 'disconnected' });
  h.assertContains('× Disconnected');
  h.assertMonoClean();
  const modal = await disclosure(VIEWPORTS.standard, {}, true);
  modal.h.press('up');
  assert.match(modal.h.text(), /▸ \[1 Allow\]/);
  modal.h.assertMonoClean();
});
