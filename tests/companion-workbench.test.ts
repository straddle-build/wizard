import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { CompanionViewSnapshot, CompanionWorkbenchHost } from '../src/companion-view.ts';
import { openCompanionTerminal, runCompanionDisclosure, runCompanionWorkbench } from '../src/companion-workbench.ts';
import { cells } from '../src/tui.ts';

const rich = { skip: Number.parseInt(process.versions.node) < 24, timeout: 3000 };
try {
  import.meta.resolve('tui');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
  rich.skip = true;
}

const request = {
  runId: 'run-1', client: 'claude', clientLabel: 'Claude Code', sessionShort: '8d6c21',
  repoPath: '/work/shop', repoName: 'shop',
};

function session() {
  let snapshot: CompanionViewSnapshot = {
    ...request, connection: 'connected', revision: 7, previewOptionId: null, previewSeq: 0,
    pendingSelection: null, notice: null,
    question: {
      id: 'checkout', number: '2', title: 'Checkout', prompt: 'How should buyers pay?', recommendedOptionId: 'a',
      options: [
        {
          id: 'a', label: 'Hosted checkout', steps: [
            { id: 'start', title: 'Redirect buyer', detail: 'Choose a bank', object: 'bridge_token' },
            { id: 'return', title: 'Return to cart', detail: 'Show the receipt' },
          ]
        },
        { id: 'b', label: 'Embedded form', steps: [{ id: 'link', title: 'Open inline form', detail: 'Stay on site' }] },
      ],
    },
    plan: {
      state: 'draft', label: 'Draft', detail: '', approvalHash: null, planPath: 'straddle-plan.md',
      visualPath: 'straddle-plan-visual.html', visualExists: true,
    },
    decisions: [{ number: '1', topic: 'Business model', choice: 'Marketplace', source: 'Developer', kind: 'answer' }],
  };
  let listener: ((next: CompanionViewSnapshot) => void) | undefined;
  const send = (patch: Partial<CompanionViewSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listener?.(snapshot);
  };
  const answers: [number, string][] = [];
  let disconnects = 0;
  const host: CompanionWorkbenchHost = {
    initialSnapshot: () => snapshot,
    subscribe(receive) { listener = receive; return () => { listener = undefined; }; },
    select(revision, optionId) {
      answers.push([revision, optionId]);
      if (revision !== snapshot.revision) return { accepted: false, reason: 'Question changed. Choose again.', snapshot };
      const question = snapshot.question!;
      const optionLabel = question.options.find(option => option.id === optionId)!.label;
      send({ pendingSelection: { revision, optionId, questionId: question.id, optionLabel } });
      return { accepted: true, revision, optionId };
    },
    refresh: () => ({ ...snapshot, notice: 'Checked disk' }),
    disconnect() { disconnects++; },
  };
  return {
    host, answers, send, get snapshot() { return snapshot; }, get disconnects() { return disconnects; },
    get listening() { return !!listener; }
  };
}

function streams(t: TestContext, tty = true, noColor = false) {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: noColor ? '1' : '' };
  t.after(() => { process.env = env; });
  const input = Object.assign(new PassThrough(), {
    isTTY: tty, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: tty, columns: 80, rows: 24 });
  let bytes = '';
  output.on('data', chunk => { bytes += chunk; });
  async function see(text: string) {
    while (!bytes.includes(text)) await once(output, 'data', { signal: t.signal });
  }
  return { input, output, bytes: () => bytes, see };
}

async function terminal(t: TestContext, s = session(), noColor = false) {
  const io = streams(t, true, noColor);
  const ui = await openCompanionTerminal(s.host, io);
  assert.ok(ui);
  const { app, done } = ui;
  t.after(() => { if (io.input.isRaw) app.stop(); });
  const screen = () => {
    const lines = app.screen();
    assert.equal(lines.length, io.output.rows);
    for (const line of lines) assert.ok(cells(line) <= io.output.columns, line);
    return lines.join('\n');
  };
  function resize(columns: number, rows: number) {
    Object.assign(io.output, { columns, rows });
    io.output.emit('resize');
    return screen();
  }
  return { ...io, s, app, done, screen, resize };
}

for (const noColor of [false, true]) {
  test(`stacked, rail and comparison layouts keep both flow borders visible (NO_COLOR=${noColor})`, rich, async t => {
    const { screen, resize, app, bytes } = await terminal(t, session(), noColor);
    for (const [width, height] of [[80, 24], [120, 36], [160, 44]]) {
      const frame = resize(width!, height!);
      assert.match(frame, /Straddle Wizard · Companion/);
      assert.match(frame, /Connected · Claude Code/);
      assert.match(frame, /Draft/);
      assert.match(frame, /How should buyers pay\?/);
      assert.match(frame, /> .*Hosted checkout/);
      assert.match(frame, /Marketplace/);
      assert.match(frame, /straddle-plan-visual\.html/);
      assert.match(frame, /│ Redirect buyer +│/);
      if (width === 80) assert.ok(frame.indexOf('Embedded form') < frame.indexOf('┌'));
      else assert.match(frame, /(?:Checkout|buyers|Hosted checkout).*┌─+┐/);
      if (width === 160) {
        assert.match(frame, /┌─+┐ +┌─+┐/);
        assert.match(frame, /│ Redirect buyer +│ +│ Open inline form +│/);
        assert.match(frame, /│ Return to cart +│/);
      } else assert.doesNotMatch(frame, /Open inline form/);
    }
    app.press('c');
    assert.doesNotMatch(screen(), /Open inline form/);
    app.press('c');
    assert.match(screen(), /Open inline form/);
    if (noColor) assert.doesNotMatch(bytes(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  });
}

test('local and agent previews never answer, preserve focus on resize and only fresh Enter sends', rich, async t => {
  const { app, screen, resize, input, s } = await terminal(t);
  input.write('\x1b[B');
  assert.match(screen(), /Open inline form/);
  assert.match(resize(120, 36), /> .*Embedded form/);
  assert.match(resize(36, 8), /Resize to 40×12/);
  app.press('up');
  app.press('enter');
  assert.match(resize(80, 24), /Open inline form/);
  s.send({ previewSeq: 1, previewOptionId: 'a' });
  await setImmediate();
  assert.match(screen(), /Redirect buyer/);
  app.press('down');
  s.send({ plan: { ...s.snapshot.plan, state: 'approved', label: 'Approved', approvalHash: '123456789abcdef0' } });
  await setImmediate();
  assert.match(screen(), /Approved.*12345678/);
  assert.match(screen(), /Open inline form/);
  s.send({ plan: { ...s.snapshot.plan, state: 'modified-after-approval', label: 'Modified after approval' } });
  await setImmediate();
  assert.match(screen(), /Modified after approval/);
  assert.doesNotMatch(screen(), /12345678/);
  input.write('\x1b[13;1:2u');
  input.write('\x1b[200~\r');
  input.write('\r\x1b[201~');
  app.press('shift+enter');
  assert.deepEqual(s.answers, []);
  input.write('\r');
  input.write('\r');
  assert.deepEqual(s.answers, [[7, 'b']]);
  assert.match(screen(), /Sent.*Embedded form/);
});

test('Companion sends the navigated answer once on an unmodified Enter with lock keys on', rich, async t => {
  const { input, s } = await terminal(t);
  input.write('\n');
  input.write('\x1b[13;66u');
  input.write('\x1b[13;131u');
  input.write('\x1b[13;197u');
  input.write('\x1b[13;137u');
  input.write('\x1b[13;193:2u');
  input.write('\x1b[13;193:3u');
  input.write('\x1b[200~\x1b[13;193u\x1b[201~');
  input.write('\n');
  assert.deepEqual(s.answers, []);
  input.write('\x1b[1;193:1B\x1b[1;193:3B\x1b[13;193u\x1b[13;193:3u');
  assert.deepEqual(s.answers, [[7, 'b']]);
});

test('a queued revision cannot change what Enter sends before the new question is painted', rich, async t => {
  const { screen, input, output, s, app } = await terminal(t);
  app.press('down');
  assert.match(screen(), /Open inline form/);
  s.send({
    revision: 8, question: {
      ...s.snapshot.question!, id: 'next', title: 'Next question', options: [
        { id: 'x', label: 'Use existing orders', steps: [] },
      ]
    }
  });
  output.columns = 120;
  output.emit('resize');
  input.write('\r');
  await setImmediate();
  assert.deepEqual(s.answers, [[7, 'b']]);
  assert.match(screen(), /Next question/);
  assert.match(screen(), /Question changed\. Choose again\./);
  app.press('enter');
  assert.deepEqual(s.answers, [[7, 'b'], [8, 'x']]);
});

test('long labels and unequal flows remain readable through scrolling and resizing', rich, async t => {
  const s = session();
  const title = '確認e\u0301\u{1f469}\u200d\u{1f4bb}';
  const question = s.snapshot.question!;
  s.send({
    question: {
      ...question, options: [{
        ...question.options[0]!, label: `${title.repeat(24)}LAST`,
        steps: Array.from({ length: 14 }, (_, i) => ({ id: String(i), title: `${title} Step ${i}`, detail: 'Z'.repeat(142) + 'END' })),
      }, question.options[1]!]
    }
  });
  const { app, screen, resize } = await terminal(t, s);
  for (const [width, height] of [[80, 24], [120, 36], [160, 44]] as const) {
    resize(width, height);
    app.press('home');
    assert.ok(screen().includes(title));
    assert.match(screen(), /LAST/);
    assert.match(screen(), /Step 0 +│/);
    if (width === 160) assert.match(screen(), /Step 0 +│ +│ Open inline form +│/);
    app.press('pagedown');
    assert.doesNotMatch(screen(), /Step 0 /);
    app.press('end');
    assert.match(screen(), /Step 13 +│/);
    assert.match(screen(), /END +│/);
    app.press('pageup');
    assert.doesNotMatch(screen(), /Step 13 /);
  }
  assert.deepEqual(s.answers, []);
});

test('Tab scrolls a long flow and reaches decisions when the question also overflows', rich, async t => {
  const s = session();
  const question = s.snapshot.question!;
  const steps = Array.from({ length: 8 }, (_, i) => ({ id: String(i), title: `Stage ${i}`, detail: 'Process order' }));
  s.send({ question: { ...question, options: [{ ...question.options[0]!, steps }] } });
  const { app, screen } = await terminal(t, s);
  assert.match(screen(), /Stage 0/);
  app.press('tab');
  assert.doesNotMatch(screen(), /Stage 0/);
  s.send({ decisions: Array.from({ length: 16 }, (_, i) => ({ ...s.snapshot.decisions[0]!, choice: `Choice ${i}` })) });
  await setImmediate();
  app.press('tab');
  app.press('end');
  assert.match(screen(), /Choice 15/);
  assert.deepEqual(s.answers, []);
});

test('no question means no answer even when a question is queued', rich, async t => {
  const s = session();
  const question = s.snapshot.question;
  s.send({ question: null });
  const { app, screen, input } = await terminal(t, s);
  assert.match(screen(), /Waiting for a question/);
  s.send({ question, revision: 8 });
  input.write('\r');
  await setImmediate();
  assert.deepEqual(s.answers, []);
  assert.match(screen(), /Redirect buyer/);
  app.press('enter');
  assert.deepEqual(s.answers, [[8, 'a']]);
});

test('refresh, disconnect and exit preserve context and release the terminal', rich, async t => {
  const { app, done, input, output, s, screen } = await terminal(t);
  app.press('r');
  assert.match(screen(), /Checked disk/);
  s.send({ connection: 'disconnected', question: null, disconnectedBy: 'agent', disconnectReason: 'Agent stopped' });
  input.write('\r');
  await setImmediate();
  assert.match(screen(), /Disconnected.*agent.*Agent stopped/s);
  assert.match(screen(), /Marketplace/);
  assert.match(screen(), /How should buyers pay\?/);
  assert.match(screen(), /Draft/);
  app.press('enter');
  assert.deepEqual(s.answers, []);
  input.write('q');
  assert.equal(await done, 0);
  assert.equal(s.disconnects, 1);
  assert.equal(s.listening, false);
  assert.equal(input.isRaw, false);
  assert.equal(output.listenerCount('resize'), 0);
});

test('Ctrl+C ends the full-screen Workbench without interrupting the process', rich, async t => {
  const io = streams(t);
  const s = session();
  const result = runCompanionWorkbench(s.host, io);
  await io.see('Checkout');
  io.input.write('\x03');
  assert.equal(await result, 0);
  assert.equal(s.disconnects, 1);
  assert.equal(io.input.isRaw, false);
});

for (const woke of [true, false]) {
  test(`q ${woke ? 'exits at once after waking the agent' : 'keeps a failed Codex wake on screen until a second q'}`, rich, async t => {
    const s = session();
    const notice = woke ? null : 'Could not wake Codex automatically. Tell Codex to check Companion or answer in chat.';
    s.host.disconnect = () => s.send({ connection: 'disconnected', disconnectedBy: 'wizard', notice });
    const { done, input, screen } = await terminal(t, s);
    let finished = false;
    void done.then(() => { finished = true; });
    input.write('q');
    await setImmediate();
    assert.equal(finished, woke);
    if (!woke) {
      const frame = screen().replace(/\s+/g, ' ');
      assert.match(frame, /Disconnected by wizard\. Could not wake Codex automatically\. Tell Codex to check Companion or answer in chat\./);
      assert.match(frame, /How should buyers pay\?/);
      input.write('q');
    }
    assert.equal(await done, 0);
    assert.equal(input.isRaw, false);
  });
}

test('numbered mode previews locally, accepts a number, follows changes and disconnects', { timeout: 3000 }, async t => {
  const io = streams(t, false);
  const s = session();
  const result = runCompanionWorkbench(s.host, { ...io, plain: true });
  await io.see('Redirect buyer');
  assert.match(io.bytes(), /\+---.*\n +v\n/s);
  io.input.write('p 2\n');
  await io.see('Open inline form');
  assert.deepEqual(s.answers, []);
  s.send({ revision: 9, previewSeq: 1, previewOptionId: 'a', notice: 'Agent preview' });
  await io.see('Agent preview');
  io.input.write('r\n');
  await io.see('Checked disk');
  io.input.write('2\n');
  await io.see('Sent');
  s.send({ connection: 'disconnected', disconnectedBy: 'process-exited', disconnectReason: 'Session ended' });
  await io.see('Session ended');
  io.input.end('1\nq\n');
  assert.equal(await result, 0);
  assert.deepEqual(s.answers, [[9, 'b']]);
  assert.equal(s.disconnects, 1);
  assert.equal(s.listening, false);
  assert.doesNotMatch(io.bytes(), /\x1b/);
});

test('numbered mode renders Confirmed choices, Recommendations and assumptions, and Open decisions without mixing them', { timeout: 3000 }, async t => {
  const io = streams(t, false);
  const s = session();
  const activeOpen = { number: '2', topic: 'Bank connection', choice: 'open (round 1)', source: 'open', kind: 'open' as const };
  const otherOpen = { number: '3', topic: 'Refunds', choice: 'open (round 1)', source: 'open', kind: 'open' as const };
  const recommendation = { number: '', topic: 'Notification path', choice: 'webhook endpoint', source: 'assumption (default)', kind: 'recommendation' as const };
  s.send({ decisions: [activeOpen] });
  const result = runCompanionWorkbench(s.host, { ...io, plain: true });
  await io.see('Redirect buyer');
  s.send({
    decisions: [
      { number: '1', topic: 'Business model', choice: 'Marketplace', source: 'developer', kind: 'answer' },
      { number: '', topic: 'SDK', choice: 'TypeScript', source: 'package.json:4', kind: 'evidence' },
      recommendation,
      activeOpen,
      otherOpen,
    ],
  });
  await io.see('Marketplace');
  s.send({ connection: 'disconnected', question: null, disconnectedBy: 'agent' });
  await io.see('Disconnected by agent');
  io.input.end('q\n');
  assert.equal(await result, 0);
  const [pending, connected, disconnected, ...rest] = io.bytes().split('Straddle Wizard · Companion').slice(1);
  assert.deepEqual(rest, []);
  assert.doesNotMatch(pending!, /Confirmed choices|Recommendations and assumptions|Open decisions/);
  assert.match(connected!, /\n\nConfirmed choices\n1\. Business model: Marketplace\n• SDK: TypeScript \(package\.json:4\)\n\nRecommendations and assumptions\n• Notification path: webhook endpoint \(assumption \(default\)\)\n\nOpen decisions\n3\. Refunds: open \(round 1\)\nVisual: /);
  assert.doesNotMatch(connected!, /2\. Bank connection/);
  assert.match(disconnected!, /Confirmed choices\n1\. Business model: Marketplace/);
  assert.match(disconnected!, /Recommendations and assumptions\n• Notification path: webhook endpoint \(assumption \(default\)\)/);
  assert.doesNotMatch(disconnected!, /Ready for Integrate or Test/);
});

test('a numbered terminal accepts Ctrl+C without turning a paste into an answer', { timeout: 3000 }, async t => {
  const io = streams(t);
  const s = session();
  const result = runCompanionWorkbench(s.host, { ...io, plain: !rich.skip });
  while (!io.input.isRaw || !io.bytes().endsWith('> ')) await once(io.output, 'data', { signal: t.signal });
  io.input.write('\x1b[200~1\r\x1b[201~');
  io.input.write('\x03');
  assert.equal(await result, 0);
  assert.deepEqual(s.answers, []);
  assert.equal(s.disconnects, 1);
  assert.equal(io.input.isRaw, false);
});

test('a numbered answer stays bound to the question shown when it was typed', { timeout: 3000 }, async t => {
  const io = streams(t);
  const s = session();
  const result = runCompanionWorkbench(s.host, { ...io, plain: true });
  const prompt = async () => {
    while (!io.input.isRaw || !io.bytes().endsWith('> ')) await once(io.output, 'data', { signal: t.signal });
  };
  const press = async (key: string) => {
    const before = io.bytes().length;
    io.input.write(key);
    while (io.bytes().length === before) await once(io.output, 'data', { signal: t.signal });
  };
  const publish = async (revision: number, title: string, ids: [string, string]) => {
    const options = ids.map(id => ({ id, label: `Option ${id}`, steps: [] }));
    s.send({ revision, question: { ...s.snapshot.question!, id: title, title, recommendedOptionId: undefined, options } });
    await io.see(title);
  };
  await prompt();
  await press('2');
  await publish(8, 'Orders', ['x', 'y']);
  io.input.write('\r');
  await prompt();
  assert.deepEqual(s.answers, [[7, 'b']]);
  assert.match(io.bytes(), /Question changed\. Choose again\./);
  await press('2');
  await press('\x7f');
  await publish(9, 'Refunds', ['m', 'n']);
  await press('2');
  io.input.write('\r');
  await prompt();
  assert.deepEqual(s.answers, [[7, 'b'], [9, 'n']]);
  assert.match(io.bytes(), /Sent: Option n/);
  io.input.write('\x03');
  assert.equal(await result, 0);
});

for (const [number, choice] of [['1', 'allow'], ['2', 'decline']] as const) {
  test(`disclosure requires an explicit ${choice} in numbered mode`, { timeout: 3000 }, async t => {
    const io = streams(t, false);
    const result = runCompanionDisclosure(request, { ...io, plain: true });
    io.input.end(`\n3\n${number}\n`);
    assert.equal(await result, choice);
    const copy = io.bytes().replace(/\s+/g, ' ');
    for (const text of ['Claude Code', '8d6c21', '/work/shop', 'active question', 'flow steps', 'confirmed decisions',
      'plan approval status', 'credentials', 'raw keystrokes', 'full transcripts', 'Allow', 'Decline']) assert.ok(copy.includes(text), copy);
  });

  test(`disclosure accepts ${choice} only on a fresh choice`, rich, async t => {
    const io = streams(t);
    const result = runCompanionDisclosure(request, io);
    await io.see('Decline');
    io.input.write('\x1b[200~1\x1b[201~');
    io.input.write('\x1b[200~1\r\x1b[201~');
    io.input.write('\x1b[13;1:2u');
    io.input.write('\r');
    io.input.write(number === '1' ? '12' : '21');
    assert.equal(await result, choice);
    assert.match(io.bytes(), /Claude Code/);
    assert.match(io.bytes(), /8d6c21/);
    assert.equal(io.input.isRaw, false);
  });
}

test('Companion needs a fresh Enter to allow sharing with Num Lock on', rich, async t => {
  const io = streams(t);
  const result = runCompanionDisclosure(request, io);
  await io.see('Decline');
  io.input.write('\x1b[A');
  io.input.write('\x1b[13;129:2u');
  io.input.write('\x1b[13;129:3u');
  io.input.write('\x1b[13;133u');
  assert.equal(io.input.isRaw, true);
  io.input.write('\x1b[13;129u');
  assert.equal(io.input.isRaw, true);
  io.input.write('\x1b[13;129:3u');
  assert.equal(await result, 'allow');
});

for (const [locks, mod, press] of [['both locks', 193, '\x1b[13;193u'], ['no locks', 1, '\x1b[13u']] as const) {
  test(`holding Ghostty Return with ${locks} on Allow never answers the first question`, rich, async t => {
    const io = streams(t);
    process.env.TERM_PROGRAM = 'ghostty';
    const s = session();
    const allowed = runCompanionDisclosure(request, io);
    await io.see('Decline');
    io.input.write(`\x1b[1;${mod}:1A\x1b[1;${mod}:3A${press}`);
    for (let i = 0; i < 12; i++) io.input.write(press);
    assert.equal(io.input.isRaw, true);
    io.input.write(`\x1b[13;${mod}:`);
    io.input.write('3u');
    assert.equal(await allowed, 'allow');
    const ui = await openCompanionTerminal(s.host, io);
    assert.ok(ui);
    t.after(() => { if (io.input.isRaw) ui.app.stop(); });
    await io.see('Hosted checkout');
    io.input.write(`\x1b[13;${mod}:2u\x1b[13;${mod}:3u`);
    assert.deepEqual(s.answers, []);
    io.input.write(press);
    io.input.write(`\x1b[13;${mod}:3u`);
    assert.deepEqual(s.answers, [[7, 'a']]);
  });
}

for (const [kind, allow, down] of [
  ['with', ['\x1b[1;129:1A', '\x1b[1;129:3A', '\x1b[13;129u', '\x1b[13;129:3u'], ['\x1b[1;129:1B', '\x1b[1;129:3B']],
  ['without', ['\x1b[A', '\x1b[13;129u'], ['\x1b[B']],
] as const) {
  test(`a Num Lock tap allows sharing and the next tap answers in terminals ${kind} keyup reports`, rich, async t => {
    const io = streams(t);
    const s = session();
    // Ghostty reports a keyup only while the app that saw the press still has key reporting on.
    const key = (report: string) => {
      const reporting = io.bytes().lastIndexOf('\x1b[>27u') > io.bytes().lastIndexOf('\x1b[<u');
      if (reporting || !/:3[A-Za-z~]$/.test(report)) io.input.write(report);
    };
    const allowed = runCompanionDisclosure(request, io);
    await io.see('Decline');
    for (const report of allow) key(report);
    assert.equal(await allowed, 'allow');
    const ui = await openCompanionTerminal(s.host, io);
    assert.ok(ui);
    t.after(() => { if (io.input.isRaw) ui.app.stop(); });
    await io.see('Hosted checkout');
    for (const report of down) key(report);
    key('\x1b[13;129u');
    assert.deepEqual(s.answers, [[7, 'b']]);
  });
}

test('approved view without a question uses the full panel in small terminals, scrolls directly and clears on tampering', rich, async t => {
  const s = session();
  s.send({
    question: null,
    plan: {
      state: 'approved', label: 'Approved', approvalHash: 'b301617d2daf7726d2907551c863373f4886b939ceb74b53ae13170ccdda7db3',
      detail: 'Plan state: Approved. The plan is unchanged.',
      planPath: '/work/shop/straddle-integration-plan.md',
      visualPath: '/work/shop/straddle-plan-visual.html', visualExists: true,
    },
    decisions: [
      { number: 'Q1', topic: 'Integration type', choice: 'direct', source: 'developer', kind: 'answer' },
      { number: 'Q2', topic: 'Products', choice: 'Charges and payouts', source: 'developer', kind: 'answer' },
      { number: 'Q3', topic: 'Bank connection', choice: 'Plaid Link', source: 'developer', kind: 'answer' },
      { number: 'Q4', topic: 'Notification path', choice: 'Polling endpoint', source: 'developer', kind: 'answer' },
    ],
  });
  const { app, screen, resize } = await terminal(t, s);
  const small = resize(40, 12);
  assert.match(small, /Approved b301617d/);
  assert.match(small, /PgUp\/PgDn Scroll  r Refresh +q Exit/);
  assert.doesNotMatch(small, /Tab (?:Page|Decisions|Flow)/);
  assert.doesNotMatch(small, /Ready for Integrate or Test/);
  app.press('pagedown');
  assert.match(screen(), /Ready for Integrate or Test/);
  app.press('home');
  assert.match(screen(), /Waiting for a question/);
  assert.doesNotMatch(screen(), /Ready for Integrate or Test/);
  app.press('tab');
  assert.match(screen(), /Ready for Integrate or Test/);

  const medium = resize(60, 18);
  assert.match(medium, /Approved b301617d/);
  assert.match(medium, /Ready for Integrate or Test/);

  const wide = resize(112, 44);
  assert.match(wide, /Visual: \/work\/shop\/straddle-plan-visual\.html/);

  s.send({
    plan: {
      ...s.snapshot.plan, state: 'modified-after-approval', label: 'Modified after approval',
      approvalHash: null, detail: 'the plan changed after you approved it',
    },
  });
  await setImmediate();
  const tampered = resize(40, 12);
  assert.match(tampered, /Modified after approval/);
  assert.doesNotMatch(tampered, /b301617d/);
  assert.doesNotMatch(tampered, /Ready for Integrate or Test/);
});

test('numbered mode moves preview focus to the selected option when choosing a different number', { timeout: 3000 }, async t => {
  const io = streams(t, false);
  const s = session();
  const result = runCompanionWorkbench(s.host, { ...io, plain: true });
  await io.see('Redirect buyer');
  io.input.write('p 2\n');
  await io.see('Open inline form');
  io.input.write('1\n');
  await io.see('Sent: Hosted checkout');
  io.input.end('q\n');
  assert.equal(await result, 0);
  const lastFrame = io.bytes().split('Straddle Wizard · Companion').at(-1) ?? '';
  assert.match(lastFrame, /> 1\. Hosted checkout/);
  assert.doesNotMatch(lastFrame, /> 2\. Embedded form/);
});
