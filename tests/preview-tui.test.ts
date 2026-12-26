import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';
import { Workspace } from '../src/preview.ts';
import { INTEGRATION_PLAN } from '../src/programs.ts';
import { newReceipt } from '../src/receipt.ts';
import { computeRevisionImpact } from '../src/revision.ts';
import { buildChain, SECRET_MASK } from '../src/tui-models.ts';
import { DOT_MATRIX_PRODUCTS, PALETTE } from '../src/tui-theme.ts';
import type { Action, DraftViewState, Page, View } from '../src/workspace-screen.ts';
import { createFrameHarness, tuiTestOptions } from './tui-frame.ts';

const rich = tuiTestOptions(5000);
const BANNED_COLORS = new Set(['#0ded62', '#7af3df', '#8bffed', '#3bbebe', '#081320', '#102036', '#164353']);

beforeEach(t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '' };
  delete process.env.NO_COLOR;
  t.after(() => { process.env = env; });
});

function normHex(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

async function createTerminalRig(t: TestContext, view: View, opts: { columns?: number; rows?: number; mono?: boolean } = {}) {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), {
    isTTY: true, columns: opts.columns ?? 80, rows: opts.rows ?? 24,
  });
  let bytes = '';
  output.on('data', chunk => { bytes += chunk; });
  if (opts.mono) process.env.NO_COLOR = '1';
  else delete process.env.NO_COLOR;
  const ui = new Terminal(input, output);
  t.after(() => ui.release());
  const actions: Action[] = [];
  const page: Page = { project: 'shop', stack: 'TypeScript · Next.js', items: [], lines: [], index: 0, ...view };
  const app = ui.show(page, action => actions.push(action));
  const resize = (columns: number, rows: number) => {
    Object.assign(output, { columns, rows });
    output.emit('resize');
    app.settle();
    assert.equal(app.screen().length, rows);
  };
  return { input, output, ui, app, actions, resize, screen: () => app.screen().join('\n'), written: () => bytes };
}

function sampleDraftView(overrides: Partial<DraftViewState> = {}): DraftViewState {
  const initial = {
    language: 'TypeScript',
    framework: 'Next.js',
    answers: {
      products: 'charges' as const,
      integrationType: 'direct' as const,
      sdk: 'TypeScript' as const,
      notificationPath: 'webhook endpoint' as const,
      client: 'claude' as const,
      mode: 'auto' as const,
    },
    sdkSource: 'developer' as const,
  };
  const current = {
    ...initial,
    answers: { ...initial.answers, products: 'charges and payouts' as const },
  };
  const impact = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  return {
    model: 'direct',
    products: 'charges and payouts',
    usage: { files: ['src/pay.ts'], capabilities: ['charges', 'paykeys'], notifications: ['webhook'] },
    impact,
    planLog: { rows: [], settled: {}, byKey: {}, adoptionPending: [] },
    dirty: true,
    ...overrides,
  };
}

test('Noir Obsidian Wizard hero art renders sprite colors in-bounds, silver wordmark, 6 DotMatrix products, zero legacy cyan/#0ded62, and NO_COLOR parity', rich, async () => {
  const { drawNoirHero, landscape, NOIR_WIZARD_PX } = await import('../src/workspace-art.ts');
  const wizW = NOIR_WIZARD_PX[0].length;
  const wizH = NOIR_WIZARD_PX.length / 2;

  for (const [cols, rows] of [[80, 24], [120, 34]] as const) {
    const harness = await createFrameHarness({
      columns: cols,
      rows,
      view(frame) {
        drawNoirHero(frame, frame.rect, { bg: PALETTE.canvas });
      },
    });

    const wordW = cols >= 82 ? 56 : 52;
    const gap = cols >= 86 ? 4 : 2;
    const lx = Math.floor((cols - (wizW + gap + wordW)) / 2);
    const ly = Math.floor((rows - wizH) / 2);

    const spriteColors = new Set<string>();
    let spriteBlocks = 0;
    for (let y = ly; y < ly + wizH; y++) {
      for (let x = lx; x < lx + wizW; x++) {
        const c = harness.cell(x, y);
        if (c.text === '▀' || c.text === '▄') spriteBlocks++;
        spriteColors.add(normHex(c.fg));
        spriteColors.add(normHex(c.bg));
      }
    }
    assert.ok(spriteBlocks >= 40, `Expected Noir Wizard half-block pixels at ${cols}x${rows}, got ${spriteBlocks}`);
    assert.ok(spriteColors.has('#a191f1'), `Expected #a191f1 hatband/staff inside sprite box at ${cols}x${rows}`);
    assert.ok(spriteColors.has('#799cff'), `Expected #799cff eyes inside sprite box at ${cols}x${rows}`);

    const allFg = new Set<string>();
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const c = harness.cell(x, y);
        const fg = normHex(c.fg);
        const bg = normHex(c.bg);
        allFg.add(fg);
        assert.ok(!BANNED_COLORS.has(fg), `Banned fg color ${fg} at (${x},${y}) on ${cols}x${rows}`);
        assert.ok(!BANNED_COLORS.has(bg), `Banned bg color ${bg} at (${x},${y}) on ${cols}x${rows}`);
      }
    }
    for (const product of DOT_MATRIX_PRODUCTS) {
      assert.ok(allFg.has(normHex(product.color)), `Missing DotMatrix product color ${product.color} (${product.slug}) at ${cols}x${rows}`);
    }
    assert.ok(allFg.has('#f3f5f8') && allFg.has('#9ca3ab'), `Expected silver gradient STRADDLE wordmark at ${cols}x${rows}`);
    harness.assertContains('W I Z A R D');
    harness.assertContains('████');
  }

  const portraitHarness = await createFrameHarness({
    columns: 32,
    rows: 12,
    view(frame) {
      landscape(frame, frame.rect, PALETTE.card as `#${string}`);
    },
  });
  const portraitColors = new Set<string>();
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 32; x++) {
      const c = portraitHarness.cell(x, y);
      const fg = normHex(c.fg);
      const bg = normHex(c.bg);
      portraitColors.add(fg);
      portraitColors.add(bg);
      assert.ok(!BANNED_COLORS.has(fg), `Banned portrait fg ${fg}`);
      assert.ok(!BANNED_COLORS.has(bg), `Banned portrait bg ${bg}`);
    }
  }
  assert.ok(portraitColors.has('#a191f1') && portraitColors.has('#799cff'), 'Expected Noir Wizard portrait accents');

  process.env.NO_COLOR = '1';
  const monoHero = await createFrameHarness({
    columns: 80,
    rows: 14,
    mono: true,
    view(frame) {
      drawNoirHero(frame, frame.rect, { subtitle: 'Obsidian' });
    },
  });
  monoHero.assertContains('STRADDLE WIZARD');
  monoHero.assertMonoClean();

  const monoLandscape = await createFrameHarness({
    columns: 80,
    rows: 14,
    mono: true,
    view(frame) {
      landscape(frame, frame.rect, PALETTE.canvas as `#${string}`);
    },
  });
  monoLandscape.assertMonoClean();
});

test('Preview 2D Entity Topology renders every node at 80x24 and 120x34 without dropping Charge/Payout and uses neutral glyph for unscanned repos', rich, async t => {
  const { drawObjectChain } = await import('../src/tui-renderers.ts');

  const bothNodes = buildChain('direct', 'charges and payouts', {
    files: ['src/app.ts'],
    capabilities: [],
    notifications: [],
  });
  for (const [cols, rows] of [[42, 3], [42, 4], [42, 5], [42, 6], [80, 1], [80, 2]] as const) {
    const h = await createFrameHarness({
      columns: cols,
      rows,
      view(frame) {
        drawObjectChain(frame, frame.rect, bothNodes, 'customer', false);
      },
    });
    for (const label of ['Customer', 'Paykey', 'Charge', 'Payout', 'Funding', 'Webhooks']) {
      h.assertContains(label, `Missing ${label} at compact ${cols}x${rows}`);
    }
    h.assertAbsent('✓', `Unscanned repo must not claim detected ✓ at ${cols}x${rows}`);
    h.assertContains('·', `Unscanned repo must use neutral · glyph at ${cols}x${rows}`);
  }

  const draft = new IntegrationDraft({
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
  });
  const rig = await createTerminalRig(t, {
    kind: 'edit',
    field: 0,
    editable: true,
    correct: true,
    privacy: true,
    askable: true,
    summary: draft.summary(),
    draftView: sampleDraftView({
      usage: { files: ['src/app.ts'], capabilities: [], notifications: [] },
    }),
    ...draft.editor('products'),
  }, { columns: 80, rows: 24 });

  for (const [cols, rows] of [[80, 24], [120, 34]] as const) {
    rig.resize(cols, rows);
    const out = rig.screen();
    for (const label of ['Customer', 'Paykey', 'Charge', 'Payout', 'Funding', 'Webhooks']) {
      assert.ok(out.includes(label), `Preview missing topology node ${label} at ${cols}x${rows}:\n${out}`);
    }
    assert.ok(out.includes('· Customer'), `Expected neutral Customer at ${cols}x${rows}`);
    assert.ok(!out.includes('✓ Customer') && !out.includes('✓ Funding'), `Unscanned repo must not show fake ✓ on Customer/Funding at ${cols}x${rows}`);
  }
});

test('NO_COLOR keeps the focused choice in inverse video', rich, async t => {
  const rig = await createTerminalRig(t, {
    kind: 'menu', title: 'Products', items: [{ label: 'Charges' }, { label: 'Payouts' }],
  }, { mono: true });
  assert.match(rig.written(), /\x1b\[(?:\d+;)*7(?:;\d+)*m[^\x1b]*> Charges/);
  rig.app.press('down');
  assert.match(rig.written(), /\x1b\[(?:\d+;)*7(?:;\d+)*m[^\x1b]*> Payouts/);
});

for (const kind of ['edit', 'review'] as const) {
  test(`dirty ${kind} keeps the Escape action visible down to 40 columns`, rich, async t => {
    const draft = new IntegrationDraft({ products: 'charges' });
    const rig = await createTerminalRig(t, {
      kind, editable: true, correct: true, privacy: true, summary: draft.summary(), draftView: sampleDraftView(),
      ...(kind === 'edit' ? { field: 0, askable: true, ...draft.editor('products') } : {
        title: 'Review your integration', items: [{ label: 'Edit decisions' }, { label: 'Discard' }],
        lines: Array(10).fill('Review the plan.'),
      }),
    });
    for (const columns of [40, 42, 52, 54, 60, 80]) {
      rig.resize(columns, 12);
      const footer = rig.app.screen().at(-1)!;
      assert.match(footer, /0 Stack/);
      assert.match(footer, /F7/);
      assert.match(footer, kind === 'edit' ? /Tab Draft/ : /Tab Scroll/);
      assert.match(footer, /Esc Revert/);
    }
    rig.resize(39, 11);
    assert.match(rig.screen(), /Esc Revert/);
    rig.app.press('escape');
    assert.deepEqual(rig.actions, [{ kind: 'revert' }]);
  });
}

test('renderDraftInspector shows FOLLOW-UP even when changed is empty, distinguishes confirmed answer vs recommendation/assumption glyphs, and budgets short heights', rich, async t => {
  const { renderDraftInspector } = await import('../src/draft-inspector.ts');

  const snapshot = {
    language: 'TypeScript',
    framework: 'Next.js',
    answers: {
      products: 'charges' as const,
      integrationType: 'SaaS' as const,
      sdk: 'TypeScript' as const,
      notificationPath: 'webhook endpoint' as const,
      client: 'claude' as const,
      mode: 'auto' as const,
    },
    sdkSource: 'developer' as const,
  };
  const noChangeImpact = computeRevisionImpact({
    initial: snapshot,
    current: snapshot,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
    access: 'Direct',
  });
  assert.equal(noChangeImpact.changed.length, 0);
  assert.ok(noChangeImpact.needsDecision.length > 0);

  const planLog = planDecisionLog([
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | Developer | Confirmed in interview |',
    '| 2 | SDK | TypeScript | Recommendation | Matches package.json |',
    '| 3 | Bank connection | Straddle Bridge | Assumption | Default when Plaid absent |',
    '| 4 | Notification path | Open | Open | Choose webhook or FIFO |',
  ].join('\n'));
  assert.equal(planLog.rows[0]?.kind, 'answer');
  assert.equal(planLog.rows[1]?.kind, 'recommendation');
  assert.equal(planLog.rows[2]?.kind, 'recommendation');
  assert.equal(planLog.rows[3]?.kind, 'open');

  const selectedNode = buildChain('SaaS', 'charges', null).find(n => n.id === 'paykey')!;
  const viewA: DraftViewState = {
    model: 'SaaS',
    products: 'charges',
    usage: null,
    impact: noChangeImpact,
    planLog,
    dirty: false,
  };

  const hA = await createFrameHarness({
    columns: 48,
    rows: 18,
    view(frame) {
      renderDraftInspector(frame, frame.rect, viewA, { selectedNode });
    },
  });
  hA.assertContains('FOLLOW-UP');
  hA.assertContains('Sandbox access');
  hA.assertContains('EVENTS');
  hA.assertContains('charge.created.v1');
  hA.assertContains('SELECTED NODE');
  hA.assertContains('Paykey');
  hA.assertContains('PLAN DECISIONS');

  const linesA = hA.screen();
  const productsLine = linesA.find(l => l.includes('Products:'));
  const sdkLine = linesA.find(l => l.includes('SDK:'));
  const bankLine = linesA.find(l => l.includes('Bank connection:'));
  const notifLine = linesA.find(l => l.includes('Notification path:'));
  assert.ok(productsLine?.includes('✓'), `Confirmed answer row must use ✓, got: ${productsLine}`);
  assert.ok(sdkLine && sdkLine.includes('·') && !sdkLine.includes('✓'), `Recommendation row must use · not ✓, got: ${sdkLine}`);
  assert.ok(bankLine && bankLine.includes('·') && !bankLine.includes('✓'), `Assumption row must use · not ✓, got: ${bankLine}`);
  assert.ok(notifLine && notifLine.includes('?') && !notifLine.includes('✓'), `Open row must use ? not ✓, got: ${notifLine}`);

  const heavyChangeImpact = computeRevisionImpact({
    initial: {
      language: 'Python',
      framework: 'Django',
      answers: {
        products: 'charges',
        integrationType: 'direct',
        sdk: 'Python',
        notificationPath: 'webhook endpoint',
        client: 'claude',
        mode: 'auto',
      },
      sdkSource: 'developer',
    },
    current: {
      language: 'TypeScript',
      framework: 'Next.js',
      answers: {
        products: 'charges and payouts',
        integrationType: 'SaaS',
        sdk: 'TypeScript',
        notificationPath: 'FIFO endpoint',
        client: 'codex',
        mode: 'manual',
      },
      sdkSource: 'developer',
    },
    context: { language: { value: 'TypeScript', source: 'developer' }, straddleSdk: null },
    access: 'Direct',
  });
  assert.ok(heavyChangeImpact.changed.length >= 5);
  assert.ok(heavyChangeImpact.needsDecision.length >= 1);

  const shortHarness = await createFrameHarness({
    columns: 40,
    rows: 9,
    view(frame) {
      renderDraftInspector(frame, frame.rect, {
        model: 'SaaS',
        products: 'charges and payouts',
        usage: null,
        impact: heavyChangeImpact,
        planLog: { rows: [], settled: {}, byKey: {}, adoptionPending: [] },
        dirty: true,
      });
    },
  });
  shortHarness.assertContains('CHANGED');
  shortHarness.assertContains('FOLLOW-UP');
  shortHarness.assertContains('EVENTS');
  shortHarness.resize(32, 5);
  shortHarness.assertContains(`CHANGED +${heavyChangeImpact.changed.length - 1} more`);
  shortHarness.assertContains('Language: Python → TypeScript');

  const both = computeRevisionImpact({
    initial: snapshot,
    current: { ...snapshot, answers: { ...snapshot.answers, products: 'charges and payouts', mode: 'manual' } },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  const narrow = await createFrameHarness({
    columns: 32, rows: 4,
    view: frame => renderDraftInspector(frame, frame.rect, { ...viewA, products: 'charges and payouts', impact: both, dirty: true }),
  });
  assert.match(narrow.text(), /EVENTS charge\.created\.v1.*…/);

  const tall = await createTerminalRig(t, {
    kind: 'review', title: 'Review your integration', editable: true,
    items: [{ label: 'Edit decisions' }], draftView: { ...viewA, impact: heavyChangeImpact, dirty: true },
  }, { columns: 80, rows: 40 });
  tall.app.press('f7');
  assert.match(tall.screen(), /PLAN DECISIONS/);
  assert.match(tall.screen(), /\? Notification path: Open/);

  const monoHarness = await createFrameHarness({
    columns: 48,
    rows: 16,
    mono: true,
    view(frame) {
      renderDraftInspector(frame, frame.rect, viewA, { mono: true, selectedNode });
    },
  });
  monoHarness.assertContains('FOLLOW-UP');
  monoHarness.assertMonoClean();
});

test('Terminal F7 Inspector opens as narrow modal at 80x24, transitions to inline on resize to 120x34 with zero stuck focus trap, and lists F7 in 80x24 footer', rich, async t => {
  const draft = new IntegrationDraft({
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
  });
  const rig = await createTerminalRig(t, {
    kind: 'edit',
    field: 0,
    editable: true,
    correct: true,
    privacy: true,
    askable: true,
    summary: draft.summary(),
    draftView: sampleDraftView(),
    ...draft.editor('products'),
  }, { columns: 80, rows: 24 });

  assert.match(rig.screen(), /F7/, '80x24 compact footer must include F7');
  assert.match(rig.screen(), /Esc Revert/, '80x24 dirty draft footer must include Esc Revert');

  rig.app.press('f7');
  assert.match(rig.screen(), /CHANGED/);
  assert.match(rig.screen(), /FOLLOW-UP/);
  assert.match(rig.app.screen().at(-1)!, /Esc Close/);
  assert.doesNotMatch(rig.app.screen().at(-1)!, /Esc Revert/);

  for (const ch of ['2', 'P', '?', 's', '/']) rig.app.type(ch);
  rig.app.press('enter');
  assert.deepEqual(rig.actions, [], 'background shortcuts must not leak while narrow F7 modal is open');
  assert.match(rig.screen(), /FOLLOW-UP/, 'narrow F7 modal must remain open after blocked background keys');
  assert.doesNotMatch(rig.screen(), /Filter:/, 'slash must not activate background filter behind narrow F7 modal');

  rig.app.press('escape');
  assert.deepEqual(rig.actions, [], 'Esc while narrow modal is open must close modal without emitting back/revert');
  assert.doesNotMatch(rig.screen(), /FOLLOW-UP/);

  rig.app.press('f7');
  assert.match(rig.screen(), /FOLLOW-UP/);
  rig.resize(120, 34);
  assert.match(rig.screen(), /CHANGED/);
  assert.match(rig.screen(), /FOLLOW-UP/);
  assert.match(rig.screen(), /Pay by Bank charges/);

  rig.app.type('2');
  assert.deepEqual(rig.actions, [{ kind: 'jump', index: 1 }], 'numeric shortcut must fire immediately after narrow->wide resize');

  const rig2 = await createTerminalRig(t, {
    kind: 'edit',
    field: 0,
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    draftView: sampleDraftView(),
    ...draft.editor('products'),
  }, { columns: 80, rows: 24 });
  rig2.app.press('f7');
  rig2.resize(120, 34);
  rig2.app.press('down');
  rig2.app.press('enter');
  assert.deepEqual(rig2.actions, [{ kind: 'choose', index: 3 }]);
});

test('Esc Revert end-to-end on Workspace.configure + Terminal restores baseline answer when dirty and opens Leave this draft when clean', rich, async t => {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const repo = mkdtempSync(join(tmpdir(), 'wizard-revert-e2e-'));
  const home = mkdtempSync(join(tmpdir(), 'wizard-revert-home-'));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 28 });
  process.env.NO_COLOR = '1';
  const ui = new Terminal(input, output);
  const events = new EventEmitter();
  const pages = on(events, 'page', { signal: t.signal });
  let app: ReturnType<typeof ui.show> | undefined;
  const workspace = new Workspace({
    show(page, send) {
      app = ui.show(page, send);
      events.emit('page', page);
    },
    release: () => ui.release(),
    update: patch => ui.update(patch),
  });
  workspace.project(repo);
  t.after(() => workspace.release());

  const nextPage = async (kind: Page['kind']): Promise<Page> => {
    const [page] = (await pages.next()).value as [Page];
    assert.equal(page.kind, kind, `Expected page kind ${kind}, got ${page.kind} (${page.title})`);
    await setImmediate();
    await setImmediate();
    return page;
  };

  const context = newReceipt({ repo, program: 'integration', pid: process.pid }).context;
  context.language = { value: 'TypeScript', source: 'detected' };
  context.framework = { value: 'Next.js', source: 'detected' };
  writeFileSync(join(repo, INTEGRATION_PLAN), [
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | Developer | Collect payments |',
    '| 2 | Bank connection | Bridge | Recommendation | Default |',
  ].join('\n'));
  let language = 'Python';

  const done = workspace.configure(context, {
    repo,
    env: { HOME: home, PATH: '' },
    io: workspace,
    exclude: [],
    offerLog: false,
    client: 'existing',
    mode: 'manual',
    bundlePath: undefined,
  }, undefined, undefined, async () => {
    context.language = { value: language, source: 'developer' };
  });

  const sandboxMenu = await nextPage('menu');
  const planIdx = sandboxMenu.items.findIndex(item => /Plan without credentials/i.test(item.label));
  assert.ok(planIdx >= 0, 'Expected Plan without credentials option');
  for (let i = 0; i < planIdx; i++) app!.press('down');
  app!.press('enter');

  const initialEdit = await nextPage('edit');
  assert.equal(initialEdit.field, 1);
  assert.equal(initialEdit.draftView?.dirty, false);
  assert.equal(initialEdit.summary?.[0]?.tag, 'Charges');

  app!.type('1');
  const productsEdit = await nextPage('edit');
  assert.equal(productsEdit.field, 0);
  app!.press('down');
  app!.press('enter');

  const dirtyEdit = await nextPage('edit');
  assert.equal(dirtyEdit.field, 1);
  assert.equal(dirtyEdit.draftView?.dirty, true);
  assert.equal(dirtyEdit.summary?.[0]?.tag, 'Payouts only');
  assert.deepEqual(dirtyEdit.draftView?.impact.changed.map(c => c.field), ['products']);
  assert.deepEqual(dirtyEdit.draftView?.planLog.rows.map(row => row.answer), ['Charges', 'Bridge']);
  assert.match(app!.screen().join('\n'), /Esc Revert/);

  app!.press('escape');
  const revertedEdit = await nextPage('edit');
  assert.equal(revertedEdit.field, 1);
  assert.equal(revertedEdit.draftView?.dirty, false);
  assert.equal(revertedEdit.summary?.[0]?.tag, 'Charges');
  assert.deepEqual(revertedEdit.draftView?.impact.changed, []);
  assert.doesNotMatch(app!.screen().join('\n'), /Esc Revert/);

  app!.press('escape');
  const leaveMenu = await nextPage('menu');
  assert.equal(leaveMenu.title, 'Leave this draft?');
  app!.press('enter');
  const keptEdit = await nextPage('edit');
  assert.equal(keptEdit.field, 1);
  assert.equal(keptEdit.draftView?.dirty, false);

  app!.press('enter');
  const firstReview = await nextPage('review');
  assert.equal(firstReview.draftView?.dirty, false, 'first-time integrationType selection on a fresh repo must keep dirty false');
  assert.doesNotMatch(app!.screen().join('\n'), /Esc Revert/);

  app!.type('1');
  await nextPage('edit');
  app!.press('down');
  app!.press('enter');
  const dirtyReview = await nextPage('review');
  assert.equal(dirtyReview.draftView?.dirty, true);
  assert.equal(dirtyReview.summary?.[0]?.tag, 'Payouts only');
  app!.press('f7');
  assert.match(app!.screen().join('\n'), /Products: Charges → Payouts/);
  assert.match(app!.screen().join('\n'), /Bank connection: Bridge/);
  app!.press('escape');
  const cleanReview = await nextPage('review');
  assert.equal(cleanReview.draftView?.dirty, false);
  assert.equal(cleanReview.summary?.[0]?.tag, 'Charges');
  assert.deepEqual(cleanReview.draftView?.impact.changed, []);
  app!.press('f7');

  app!.type('3');
  await nextPage('edit');
  app!.press('enter');
  const explicitSdk = await nextPage('review');
  assert.equal(explicitSdk.summary?.[2]?.tag, 'TypeScript');
  assert.equal(explicitSdk.draftView?.dirty, true);
  app!.press('escape');
  assert.equal((await nextPage('review')).summary?.[2]?.tag, 'TypeScript (detected)');

  app!.type('0');
  const corrected = await nextPage('review');
  assert.equal(corrected.summary?.[2]?.tag, 'Python (detected)');
  assert.equal(corrected.draftView?.dirty, false);
  assert.deepEqual(corrected.draftView?.impact.changed.map(row => row.field), ['language', 'sdk']);
  app!.type('3');
  await nextPage('edit');
  app!.press('down');
  app!.press('enter');
  assert.equal((await nextPage('review')).summary?.[2]?.tag, 'Ruby');
  app!.press('escape');
  const redetected = await nextPage('review');
  assert.equal(redetected.summary?.[2]?.tag, 'Python (detected)');
  assert.equal(redetected.draftView?.dirty, false);
  assert.ok(!redetected.draftView?.impact.needsDecision.some(item => item.field === 'sdk'));

  language = 'Other';
  app!.type('0');
  assert.equal((await nextPage('edit')).field, 2);
  app!.press('enter');
  assert.equal((await nextPage('review')).draftView?.dirty, true);
  app!.press('escape');
  const needsSdk = await nextPage('edit');
  assert.equal(needsSdk.field, 2);
  assert.equal(needsSdk.summary?.[2]?.tag, 'Choose');
  assert.equal(needsSdk.draftView?.dirty, false);
  app!.press('enter');
  await nextPage('review');

  app!.press('end');
  app!.press('enter');
  assert.equal(await done, null);
});

test('fixed-mask secret input renders exact SECRET_MASK for >25-char secrets with zero length or plaintext leaks', rich, async t => {
  const secret = 'sk_sandbox_super_secret_token_9876543210';
  assert.ok(secret.length > 25);

  const secretRig = await createTerminalRig(t, {
    kind: 'secret',
    title: 'Sandbox API key',
  }, { columns: 80, rows: 24 });
  secretRig.input.write(`\x1b[200~${secret}\x1b[201~`);
  const secretScreen = secretRig.screen();
  assert.ok(secretScreen.includes(SECRET_MASK), 'Expected fixed 8-bullet SECRET_MASK');
  assert.ok(!secretScreen.includes(`${SECRET_MASK}•`), 'Mask must stay fixed at 8 bullets (zero length leak)');
  assert.doesNotMatch(secretScreen, /sk_sandbox|super_secret|9876543210/);
  assert.doesNotMatch(secretRig.written(), /sk_sandbox|super_secret|9876543210/);
  secretRig.input.write('\r');
  assert.deepEqual(secretRig.actions, [{ kind: 'input', value: secret }]);
  secretRig.ui.release();

  const menuRig = await createTerminalRig(t, {
    kind: 'menu',
    title: 'Set up Sandbox first',
    keyIndex: 0,
    items: [
      { label: 'Enter a Sandbox key', hint: 'Verified before saving.' },
      { label: 'Plan without credentials', hint: 'No network requests.' },
    ],
  }, { columns: 80, rows: 24 });
  menuRig.input.write(secret);
  const menuScreen = menuRig.screen();
  assert.ok(menuScreen.includes(SECRET_MASK), 'Expected fixed SECRET_MASK on connection key row');
  assert.ok(!menuScreen.includes(`${SECRET_MASK}•`), 'Connection key mask must never grow past 8 bullets');
  assert.doesNotMatch(menuScreen, /sk_sandbox|super_secret|9876543210/);
  assert.doesNotMatch(menuRig.written(), /sk_sandbox|super_secret|9876543210/);
  menuRig.input.write('\r');
  assert.deepEqual(menuRig.actions, [{ kind: 'input', value: secret }]);
});
