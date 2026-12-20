import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { Key } from 'tui';
import { getStreamLineReader } from '../src/terminal.ts';
import { heldReturnBase, isEnter, resolveDisplayMode, TUI_MIN_COLUMNS, TUI_MIN_NODE_MAJOR, TUI_MIN_ROWS } from '../src/tui-app.ts';
import {
  buildChain, canSplitDiff, INSPECTOR_INLINE_MIN_COLUMNS, parseUnifiedDiff, prepareDiffLayout,
  SHELL_TABS, tokenizeCode, toSplitRows, type ShellTab,
} from '../src/tui-models.ts';
import { createInlinePrompter, shouldUseInlineTuiPrompt } from '../src/tui-prompt.ts';
import {
  createStraddleStyles, createStraddleTheme, DOT_MATRIX_PRODUCTS, isMonoColor, PALETTE,
} from '../src/tui-theme.ts';
import { Prompter } from '../src/ui.ts';
import { createFrameHarness, tuiTestOptions, VIEWPORTS } from './tui-frame.ts';

const ROOT = join(import.meta.dirname, '..');
const rich = tuiTestOptions(5000);

// ---------- WCAG 2.1 relative luminance & contrast helper ----------
function luminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `Invalid hex color: ${hex}`);
  const value = Number.parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff].map(c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(fg: string, bg: string): number {
  const [bright, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (bright! + 0.05) / (dark! + 0.05);
}

// ---------- 1. Theme, Palette, WCAG 2.1 AA, NO_COLOR, Sandbox vs Production ----------

test('Straddle obsidian palette meets WCAG 2.1 AA (>= 4.5:1) across every surface pair and bans Spark Green', () => {
  const allPaletteValues = [...Object.values(PALETTE), ...DOT_MATRIX_PRODUCTS.map(p => p.color)];
  for (const hex of allPaletteValues) {
    assert.notEqual(hex.toLowerCase(), '#0ded62', 'Spark Green (#0ded62) is banned in Wizard 1.0');
  }

  assert.equal(DOT_MATRIX_PRODUCTS.length, 6);

  const surfaces = [
    PALETTE.well, PALETTE.canvas, PALETTE.card, PALETTE.elevated, PALETTE.chosen,
    PALETTE.diffAddBg, PALETTE.diffDelBg, PALETTE.diffHunkBg,
  ];
  const foregrounds = [
    PALETTE.paper, PALETTE.body, PALETTE.muted, PALETTE.label,
    PALETTE.wizard, PALETTE.aiWizard, PALETTE.violetSoft,
    PALETTE.success, PALETTE.string, PALETTE.warning, PALETTE.danger, PALETTE.diffDelFg,
    ...DOT_MATRIX_PRODUCTS.map(p => p.color),
  ];

  for (const bg of surfaces) {
    for (const fg of foregrounds) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `WCAG AA failure: ${fg} on ${bg} = ${ratio.toFixed(2)}:1 (< 4.5:1)`);
    }
  }

  assert.ok(contrastRatio(PALETTE.canvas, PALETTE.paper) >= 17.0, 'Paper active pill contrast must be >= 17:1');
});

test('theme and environment cues distinguish Sandbox vs Production without relying on color alone and respect NO_COLOR', () => {
  assert.equal(isMonoColor({}), false);
  assert.equal(isMonoColor({ NO_COLOR: '' }), false);
  assert.equal(isMonoColor({ NO_COLOR: '1' }), true);

  // Memoized style sets return identical immutable references (zero per-frame allocation)
  assert.equal(createStraddleStyles(false), createStraddleStyles(false));
  assert.equal(createStraddleStyles(true), createStraddleStyles(true));

  const colorStyles = createStraddleStyles(false);
  const monoStyles = createStraddleStyles(true);

  const sandboxColor = colorStyles.environmentCue('sandbox');
  const prodColor = colorStyles.environmentCue('production');
  const sandboxMono = monoStyles.environmentCue('sandbox');
  const prodMono = monoStyles.environmentCue('production');

  assert.notEqual(sandboxColor.label, prodColor.label);
  assert.match(sandboxColor.label, /SANDBOX/);
  assert.match(prodColor.label, /PRODUCTION/);
  assert.match(prodColor.label, /read-only/i);
  assert.notEqual(sandboxMono.label, prodMono.label);
  assert.equal(sandboxMono.style.fg, undefined);
  assert.equal(sandboxMono.style.bg, undefined);
  assert.equal(prodMono.style.fg, undefined);
  assert.equal(prodMono.style.bg, undefined);
  assert.equal(prodMono.style.bold, true);

  const monoTheme = createStraddleTheme({ mono: true });
  for (const [role, style] of Object.entries(monoTheme)) {
    if (style && typeof style === 'object') {
      assert.equal(style.fg, undefined, `Mono theme role ${role} must not set fg color`);
      assert.equal(style.bg, undefined, `Mono theme role ${role} must not set bg color`);
    }
  }
});

// ---------- 2. Runtime Gate, Ghostty Enter Normalization, Dependency Budget ----------

test('resolveDisplayMode enforces Node 24, TTY, viewport >= 40x12, --plain, CI, dumb terminal, and optional tui', () => {
  const ttyIn = { isTTY: true, setRawMode: () => { } };
  const ttyOut = { isTTY: true, columns: 80, rows: 24 };

  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {}, nodeMajor: 24, hasTui: true }), 'tui');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {}, plain: true, nodeMajor: 24, hasTui: true }), 'lines');
  assert.equal(resolveDisplayMode({ input: { isTTY: false }, output: ttyOut, env: {}, nodeMajor: 24, hasTui: true }), 'lines');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: { CI: 'true' }, nodeMajor: 24, hasTui: true }), 'lines');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: { CI: '0' }, nodeMajor: 24, hasTui: true }), 'tui');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: { TERM: 'dumb' }, nodeMajor: 24, hasTui: true }), 'lines');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: { isTTY: true, columns: 39, rows: 12 }, env: {}, nodeMajor: 24, hasTui: true }), 'numbered');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: { isTTY: true, columns: 40, rows: 11 }, env: {}, nodeMajor: 24, hasTui: true }), 'numbered');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: { isTTY: true, columns: TUI_MIN_COLUMNS, rows: TUI_MIN_ROWS }, env: {}, nodeMajor: TUI_MIN_NODE_MAJOR, hasTui: true }), 'tui');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {}, nodeMajor: 22, hasTui: true }), 'numbered');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {}, nodeMajor: 23, hasTui: true }), 'numbered');
  assert.equal(resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {}, nodeMajor: 24, hasTui: false }), 'numbered');

  const plainPrompter = new Prompter(Object.assign(new PassThrough(), ttyIn), Object.assign(new PassThrough(), ttyOut), true);
  assert.equal(plainPrompter.display, 'lines');
});

test('Ghostty Enter-key normalization (isEnter / heldReturnBase) is preserved', () => {
  const prevTerm = process.env.TERM;
  const prevProgram = process.env.TERM_PROGRAM;
  try {
    const enterKey = { event: 'press', name: 'enter', base: 'enter', ctrl: false, alt: false, shift: false } as Key;
    const crKey = { event: 'press', name: 'char', newline: 'cr', base: 'return', ctrl: false, alt: false, shift: false } as Key;
    const ctrlEnter = { event: 'press', name: 'enter', base: 'enter', ctrl: true, alt: false, shift: false } as Key;
    const repeatEnter = { event: 'repeat', name: 'enter', base: 'enter', ctrl: false, alt: false, shift: false } as Key;

    assert.equal(isEnter(enterKey), true);
    assert.equal(isEnter(crKey), true);
    assert.equal(isEnter(ctrlEnter), false);
    assert.equal(isEnter(repeatEnter), false);
    assert.equal(isEnter(null), false);

    assert.equal(heldReturnBase(crKey), 'return');
    process.env.TERM = 'xterm-256color';
    process.env.TERM_PROGRAM = 'iTerm.app';
    assert.equal(heldReturnBase(enterKey), undefined);
    process.env.TERM = 'xterm-ghostty';
    assert.equal(heldReturnBase(enterKey), 'enter');
  } finally {
    if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm;
    if (prevProgram === undefined) delete process.env.TERM_PROGRAM; else process.env.TERM_PROGRAM = prevProgram;
  }
});

test('package.json keeps tui optional with zero scriptc or @pierre/* dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.ok(pkg.optionalDependencies?.tui, 'tui must remain an optionalDependency');
  assert.equal(pkg.dependencies?.tui, undefined, 'tui must not be a hard dependency');
  const allDeps = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ];
  for (const dep of allDeps) {
    assert.ok(!dep.startsWith('@pierre/'), `Forbidden browser dependency: ${dep}`);
    assert.ok(!dep.includes('scriptc'), `Forbidden native scriptc dependency: ${dep}`);
  }
});

// ---------- 3. Pure Domain Models & Parsers (Run on Node 22 AND Node 24!) ----------

test('buildChain accepts Choices integration types including SaaS and avoids overclaiming unscanned entities', () => {
  const saasNodes = buildChain('SaaS', 'charges and payouts', {
    files: ['src/charges.ts'],
    capabilities: ['charges', 'paykeys'],
    notifications: ['webhook'],
  });
  assert.equal(saasNodes.find(n => n.id === 'account')?.sub, 'SaaS');
  assert.equal(saasNodes.find(n => n.id === 'account')?.state, 'planned');
  assert.equal(saasNodes.find(n => n.id === 'customer')?.state, 'neutral');
  assert.equal(saasNodes.find(n => n.id === 'paykey')?.state, 'detected');
  assert.equal(saasNodes.find(n => n.id === 'charge')?.state, 'detected');
  assert.equal(saasNodes.find(n => n.id === 'payout')?.state, 'proposed');
  assert.equal(saasNodes.find(n => n.id === 'funding')?.state, 'neutral');
  assert.equal(saasNodes.find(n => n.id === 'webhook')?.state, 'detected');

  const mktNodes = buildChain('marketplace', 'payouts', null);
  assert.equal(mktNodes.find(n => n.id === 'account')?.sub, 'Platform');
  assert.equal(mktNodes.find(n => n.id === 'charge'), undefined);
  assert.equal(mktNodes.find(n => n.id === 'payout')?.state, 'planned');
  assert.equal(mktNodes.every(n => n.state === 'planned'), true);

  const undecided = buildChain('not decided', 'not decided', null);
  assert.equal(undecided.find(n => n.id === 'account'), undefined);
  assert.equal(undecided.find(n => n.id === 'charge')?.sub, 'ACH (TBD)');
  assert.match(saasNodes.find(n => n.id === 'paykey')?.keyRule ?? '', /R29 blocks the paykey/);
});

test('tokenizeCode handles all 7 syntaxes with language-scoped rules and strips terminal escapes', () => {
  const tsTokens = tokenizeCode('export async function pay() { return straddle.charges.create("chg", 42); // \x1b]0;pwn\x07ok', '.ts');
  assert.equal(tsTokens.find(t => t.text === 'export')?.kind, 'keyword');
  assert.equal(tsTokens.find(t => t.text === 'straddle')?.kind, 'symbol');
  assert.equal(tsTokens.find(t => t.text === '"chg"')?.kind, 'string');
  assert.equal(tsTokens.find(t => t.text === '42')?.kind, 'number');
  const tsComment = tsTokens.find(t => t.kind === 'comment')?.text ?? '';
  assert.ok(tsComment.includes('ok') && !tsComment.includes('pwn'));

  const pyTokens = tokenizeCode('def charge(amount): return 100 # fee', '.py');
  assert.equal(pyTokens.find(t => t.text === 'def')?.kind, 'keyword');
  assert.equal(pyTokens.find(t => t.text === '100')?.kind, 'number');
  assert.equal(pyTokens.find(t => t.text.startsWith('#'))?.kind, 'comment');

  const rbTokens = tokenizeCode('def create_payout; nil; end # ruby', '.rb');
  assert.equal(rbTokens.find(t => t.text === 'end')?.kind, 'keyword');
  assert.equal(rbTokens.find(t => t.text === 'nil')?.kind, 'keyword');
  assert.equal(rbTokens.find(t => t.text.startsWith('#'))?.kind, 'comment');

  const goTokens = tokenizeCode('func Create(ctx context.Context) error { return nil }', '.go');
  assert.equal(goTokens.find(t => t.text === 'func')?.kind, 'keyword');
  assert.equal(goTokens.find(t => t.text === 'return')?.kind, 'keyword');

  const csTokens = tokenizeCode('public sealed record ChargeRequest(decimal Amount);', '.cs');
  assert.equal(csTokens.find(t => t.text === 'public')?.kind, 'keyword');
  assert.equal(csTokens.find(t => t.text === 'record')?.kind, 'keyword');

  const jsonTokens = tokenizeCode('  "amount": 1250, "active": true', '.json');
  assert.equal(jsonTokens.find(t => t.text === '"amount"')?.kind, 'keyword');
  assert.equal(jsonTokens.find(t => t.text === '1250')?.kind, 'number');
  assert.equal(jsonTokens.find(t => t.text === 'true')?.kind, 'keyword');

  const mdTokens = tokenizeCode('## Webhook `rawBody` guide', '.md');
  assert.equal(mdTokens.find(t => t.text.startsWith('##'))?.kind, 'keyword');
  assert.equal(mdTokens.find(t => t.text === '`rawBody`')?.kind, 'string');
});

test('parseUnifiedDiff preserves in-hunk --- / +++ content lines, multi-file headers, and binary/rename notices', () => {
  const sqlAndBinaryDiff = [
    'diff --git a/schema.sql b/schema.sql',
    'index 1111111..2222222 100644',
    '--- a/schema.sql',
    '+++ b/schema.sql',
    '@@ -10,3 +10,3 @@',
    ' SELECT 1;',
    '--- old SQL comment deleted',
    '+++ new plus-plus marker',
    ' SELECT 2;',
    'diff --git a/logo.png b/logo.png',
    'Binary files a/logo.png and b/logo.png differ',
    'diff --git a/old.ts b/new.ts',
    'rename from old.ts',
    'rename to new.ts',
    'diff --git a/empty.ts b/empty.ts',
    'new file mode 100644',
    'diff --git a/gone.ts b/gone.ts',
    'deleted file mode 100644',
  ].join('\n');

  const parsed = parseUnifiedDiff(sqlAndBinaryDiff);
  assert.equal(parsed.removed, 1);
  assert.equal(parsed.added, 1);
  const delRow = parsed.rows.find(r => r.kind === 'del');
  const addRow = parsed.rows.find(r => r.kind === 'add');
  assert.equal(delRow?.text, '-- old SQL comment deleted');
  assert.equal(addRow?.text, '++ new plus-plus marker');
  assert.ok(parsed.rows.some(r => r.kind === 'file' && r.text === 'a/schema.sql b/schema.sql'), 'First file header must be emitted');
  assert.ok(parsed.rows.some(r => r.kind === 'file' && r.text.includes('Binary files')));
  assert.ok(parsed.rows.some(r => r.kind === 'file' && r.text === 'rename from old.ts'));
  assert.ok(parsed.rows.some(r => r.kind === 'file' && r.text === 'new file mode 100644'));
  assert.ok(parsed.rows.some(r => r.kind === 'file' && r.text === 'deleted file mode 100644'));

  const layoutSplit = prepareDiffLayout(parsed.rows, 100, true, 140);
  assert.equal(layoutSplit.mode, 'split');
  assert.equal(layoutSplit.totalRows, toSplitRows(parsed.rows).length);
  const layoutTooNarrowTerm = prepareDiffLayout(parsed.rows, 100, true, 120);
  assert.equal(layoutTooNarrowTerm.mode, 'unified');
  assert.equal(canSplitDiff(81, 140), false);
  assert.equal(canSplitDiff(82, 140), true);
  assert.equal(canSplitDiff(82, 139), false);
});

// ---------- 4. Shared Chrome, All Focus Rules, Dialog Ctrl+C, Resize, Ghostty ----------

test('shell gives first focus to body over top Tabs naturally by draw order without a focus controller', rich, async () => {
  const { createShellOptions, renderShellLayout, StraddleListbox } = await import('../src/tui-shell.ts');
  const harness = await createFrameHarness({
    ...createShellOptions({
      mono: false,
      view(frame) {
        renderShellLayout(frame, {
          activeTab: 'Home',
          renderBody(bodyRect) {
            StraddleListbox(frame, bodyRect, {
              id: 'natural-body',
              items: [{ value: 'a', label: 'Alpha' }],
              defaultHighlighted: 'a',
            });
          },
        });
      },
    }),
    columns: 120,
    rows: 34,
  });
  assert.equal(harness.focused(), 'natural-body/content');
});

test('createShellFocus prioritizes explicit request() over restore() on dialog close and clears stale beforeDialog', rich, async () => {
  const { createShellFocus, createShellOptions, renderShellLayout, StraddleButton, StraddleDialog } = await import('../src/tui-shell.ts');
  let dialogOpen = false;
  const focus = createShellFocus('btn-a');
  const harness = await createFrameHarness({
    ...createShellOptions({
      mono: false,
      view(frame) {
        renderShellLayout(frame, {
          activeTab: 'Home',
          dialogOpen,
          focus,
          renderBody(rect) {
            StraddleButton(frame, { x: rect.x, y: rect.y, columns: 12, rows: 1 }, { id: 'btn-a', label: 'A', onPress: () => { } });
            StraddleButton(frame, { x: rect.x, y: rect.y + 2, columns: 12, rows: 1 }, { id: 'btn-b', label: 'B', onPress: () => { } });
            StraddleButton(frame, { x: rect.x, y: rect.y + 4, columns: 12, rows: 1 }, { id: 'btn-c', label: 'C', onPress: () => { } });
          },
          renderDialog(rect) {
            StraddleDialog(frame, rect, {
              id: 'focus-dlg',
              title: 'Step',
              open: dialogOpen,
              width: 30,
              height: 6,
              onOpenChange: open => { dialogOpen = open; },
              renderContent(inner) {
                StraddleButton(frame, { x: inner.x, y: inner.y + 1, columns: 10, rows: 1 }, {
                  id: 'dlg-ok', label: 'OK', primary: true, onPress: () => { },
                });
              },
            });
          },
        });
      },
    }),
    columns: 80,
    rows: 24,
  });
  assert.equal(harness.focused(), 'btn-a/content');
  dialogOpen = true;
  harness.redraw();
  assert.equal(harness.focused(), 'dlg-ok/content');
  // Both restore() and an explicit request('btn-b') run during close -> explicit request must win
  focus.restore();
  focus.request('btn-b');
  dialogOpen = false;
  harness.redraw();
  assert.equal(harness.focused(), 'btn-b/content');

  // Reopen and close with normal restore -> must restore btn-b (NOT stale btn-a from previous dialog)
  dialogOpen = true;
  harness.redraw();
  assert.equal(harness.focused(), 'dlg-ok/content');
  dialogOpen = false;
  focus.restore();
  harness.redraw();
  assert.equal(harness.focused(), 'btn-b/content');
});

test('shell chrome renders body before Tabs, disables typeahead collisions, restores focus, and handles Ctrl+C / Ghostty inside Dialogs', rich, async () => {
  const { createKeymap, text } = await import('tui');
  const {
    createShellFocus, createShellOptions, renderShellLayout,
    StraddleButton, StraddleDialog, StraddleListbox,
  } = await import('../src/tui-shell.ts');

  let activeTab: ShellTab = 'Home';
  let dialogOpen = false;
  let shortcutHits = 0;
  let exitHits = 0;
  let confirmHits = 0;
  let highlighted = 'a';
  const focusCtrl = createShellFocus('body-list');

  const keymap = createKeymap([
    { keys: 'enter', action: 'open', description: 'Open', scope: 'home' },
    { keys: 'k', action: 'key', description: 'Key', scope: 'home' },
    { keys: 'f7', action: 'inspector', description: 'Inspector' },
  ]);

  const harness = await createFrameHarness({
    ...createShellOptions({
      mono: false,
      getActiveTab: () => activeTab,
      setActiveTab: next => {
        activeTab = next;
        focusCtrl.request(next === 'Home' ? 'body-list' : 'other-btn');
      },
      onExit: () => { exitHits += 1; },
      view(frame) {
        renderShellLayout(frame, {
          activeTab,
          onTabChange: next => {
            activeTab = next;
            focusCtrl.request(next === 'Home' ? 'body-list' : 'other-btn');
          },
          contextLeft: 'F2 ./demo · TypeScript',
          contextRight: 'F5 Claude Code  ·  K Add key  ·  very long extra context that must never clip Production',
          environment: 'production',
          keymap,
          scope: 'home',
          rightHint: 'Esc Exit',
          focus: focusCtrl,
          dialogOpen,
          renderBody(bodyRect) {
            if (activeTab === 'Home') {
              StraddleListbox(frame, bodyRect, {
                id: 'body-list',
                items: [
                  { value: 'a', label: 'Alpha item' },
                  { value: 'k', label: 'Key item' },
                ],
                highlighted,
                onHighlight: v => { highlighted = v; },
              });
            } else {
              StraddleButton(frame, { x: bodyRect.x, y: bodyRect.y, columns: 18, rows: 1 }, {
                id: 'other-btn',
                label: 'Other Action',
                primary: true,
                onPress: () => { },
              });
            }
          },
          renderDialog(overlayRect) {
            StraddleDialog(frame, overlayRect, {
              id: 'confirm-modal',
              title: 'Confirm Action',
              open: dialogOpen,
              width: 34,
              height: 8,
              onOpenChange: open => {
                dialogOpen = open;
                if (!open) focusCtrl.restore();
              },
              renderContent(inner) {
                text(frame, inner.x, inner.y, 'Proceed with check?', undefined, inner);
                StraddleButton(frame, { x: inner.x, y: inner.y + 2, columns: 12, rows: 1 }, {
                  id: 'modal-cancel',
                  label: 'Cancel',
                  primary: true,
                  onPress: () => {
                    confirmHits += 1;
                    dialogOpen = false;
                    focusCtrl.restore();
                  },
                });
              },
            });
          },
        });
      },
      keys(key) {
        if (key.event === 'press' && !key.ctrl && !key.alt && key.name === 'char' && key.text === 'k') {
          shortcutHits += 1;
          return true;
        }
        if (key.event === 'press' && !key.ctrl && !key.alt && key.name === 'char' && key.text === 'm') {
          focusCtrl.captureBeforeDialog(harness.focused());
          dialogOpen = true;
          return true;
        }
        return false;
      },
    }),
    columns: VIEWPORTS.medium.columns,
    rows: VIEWPORTS.medium.rows,
  });

  // Rule 1: Body renders before top Tabs so initial focus belongs to body-list, not top Tabs
  assert.equal(harness.focused(), 'body-list/content');
  harness.assertContains('Straddle Wizard');
  for (const tab of SHELL_TABS) harness.assertContains(tab);
  // Production warning stays visible even with very long contextRight
  harness.assertContains('PRODUCTION · read-only');
  harness.assertContains('Esc Exit');

  // Rule 2: typeahead: false lets single-key 'k' reach app keys instead of hijacking list highlight
  harness.press('k');
  assert.equal(shortcutHits, 1);
  assert.equal(highlighted, 'a');

  // Rule 3: Dialog traps focus, Ctrl+C inside Dialog triggers shell onExit cleanly, and Escape restores body focus
  harness.press('m');
  harness.assertContains('Confirm Action');
  assert.equal(harness.focused(), 'modal-cancel/content');
  harness.press('ctrl+c');
  assert.equal(exitHits, 1, 'Ctrl+C inside an open StraddleDialog must invoke shell onExit');
  harness.press('escape');
  harness.assertAbsent('Confirm Action');
  assert.equal(harness.focused(), 'body-list/content');

  // Ghostty held Return cannot double-fire a focused button
  const prevTerm = process.env.TERM;
  try {
    process.env.TERM = 'xterm-ghostty';
    harness.press('m');
    assert.equal(harness.focused(), 'modal-cancel/content');
    harness.press('enter');
    assert.equal(confirmHits, 1);
    // Reopen while Return is still considered held and send another Return — must be suppressed
    dialogOpen = true;
    harness.redraw();
    harness.press('enter');
    assert.equal(confirmHits, 1, 'Held Ghostty Return must not fire newly focused dialog button');
  } finally {
    if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm;
  }

  // Close dialog and test '[' / ']' tab switching and 40x12 visibility of all 4 tabs
  dialogOpen = false;
  harness.redraw();
  harness.press(']');
  assert.equal(activeTab, 'Workspace');
  assert.equal(harness.focused(), 'other-btn/content');
  harness.press('[');
  assert.equal(activeTab, 'Home');
  assert.equal(harness.focused(), 'body-list/content');

  harness.resize(VIEWPORTS.tiny.columns, VIEWPORTS.tiny.rows);
  for (const tab of SHELL_TABS) {
    harness.assertContains(tab, `Tab ${tab} must remain visible at 40x12`);
  }
});

test('F7 Inspector toggles both ways, yields to open app Dialog on resize, keeps Production cue visible, and survives < 40x12 dip', rich, async () => {
  const { text } = await import('tui');
  const {
    createShellFocus, createShellOptions, renderShellLayout, StraddleButton, StraddleDialog,
  } = await import('../src/tui-shell.ts');

  let inspectorOpen = true;
  let appDialogOpen = false;
  let secretKeyHits = 0;
  let exitHits = 0;
  const focusCtrl = createShellFocus('second-btn');

  const harness = await createFrameHarness({
    ...createShellOptions({
      mono: true,
      getActiveTab: () => 'Workspace',
      setActiveTab: () => { },
      onToggleInspector: () => { inspectorOpen = !inspectorOpen; },
      onExit: () => { exitHits += 1; },
      view(frame) {
        renderShellLayout(frame, {
          activeTab: 'Workspace',
          contextLeft: 'F2 ./club-dues',
          contextRight: 'F5 Codex',
          environment: 'production',
          inspector: {
            open: inspectorOpen,
            title: 'Revision Impact',
            onClose: () => { inspectorOpen = false; },
            render(rect) {
              text(frame, rect.x, rect.y, 'Inspector Details', undefined, rect);
            },
          },
          dialogOpen: appDialogOpen,
          focus: focusCtrl,
          renderBody(bodyRect) {
            StraddleButton(frame, { x: bodyRect.x, y: bodyRect.y, columns: 14, rows: 1 }, {
              id: 'first-btn',
              label: 'First',
              onPress: () => { },
            });
            StraddleButton(frame, { x: bodyRect.x, y: bodyRect.y + 2, columns: 14, rows: 1 }, {
              id: 'second-btn',
              label: 'Second',
              primary: true,
              onPress: () => { },
            });
          },
          renderDialog(rect) {
            StraddleDialog(frame, rect, {
              id: 'top-dialog',
              title: 'Run Check',
              open: appDialogOpen,
              width: 32,
              height: 7,
              onOpenChange: open => { appDialogOpen = open; },
              renderContent(inner) {
                StraddleButton(frame, { x: inner.x, y: inner.y + 1, columns: 12, rows: 1 }, {
                  id: 'dlg-cancel',
                  label: 'Cancel',
                  primary: true,
                  onPress: () => { appDialogOpen = false; },
                });
              },
            });
          },
        });
      },
      keys(key) {
        if (key.event === 'press' && key.name === 'char' && key.text === 'x') {
          secretKeyHits += 1;
          return true;
        }
        return false;
      },
    }),
    columns: INSPECTOR_INLINE_MIN_COLUMNS,
    rows: VIEWPORTS.inspector.rows,
    mono: true,
  });

  // Auto-derived mono mode from frame.theme paints zero RGB colors
  assert.equal(harness.focused(), 'second-btn/content');
  harness.assertContains('Revision Impact');
  harness.assertContains('Inspector Details');
  harness.assertContains('PRODUCTION');
  harness.assertMonoClean();

  // StraddleButton distinguishes focused ('▸ [Second]') from unfocused ('[First]')
  harness.assertContains('▸ [Second]');
  harness.assertContains('[First]');

  // Open an app dialog at 96 cols, then resize below 96: app dialog must keep focus (Inspector modal suppressed)
  appDialogOpen = true;
  harness.redraw();
  assert.equal(harness.focused(), 'dlg-cancel/content');
  harness.resize(VIEWPORTS.standard.columns, VIEWPORTS.standard.rows);
  assert.equal(harness.focused(), 'dlg-cancel/content', 'Narrow Inspector modal must not steal focus from open app Dialog');
  appDialogOpen = false;
  harness.redraw();

  // Now with no app dialog open at 80x24: Inspector modal clears underlying body cleanly and keeps Production strip visible
  harness.assertContains('Inspector Details');
  harness.assertContains('PROD');
  harness.assertAbsent('First', 'Narrow Inspector modal must occlude underlying body text');

  // At 40x12 minimum viewport: Inspector modal fills width edge-to-edge with zero peeking body characters
  harness.resize(VIEWPORTS.tiny.columns, VIEWPORTS.tiny.rows);
  harness.assertContains('Inspector Details');
  harness.assertAbsent('First', '40x12 Inspector modal must not leave peeking body fragments');
  harness.resize(VIEWPORTS.standard.columns, VIEWPORTS.standard.rows);

  // F7 toggles narrow Inspector modal CLOSED as well as open
  harness.press('f7');
  assert.equal(inspectorOpen, false);
  harness.assertAbsent('Inspector Details');
  harness.press('f7');
  assert.equal(inspectorOpen, true);
  harness.assertContains('Inspector Details');
  harness.press('escape');
  assert.equal(inspectorOpen, false);
  assert.equal(harness.focused(), 'second-btn/content');

  // Dip below 40x12: hidden keys are blocked, focus is saved and restored when widening back
  harness.resize(30, 10);
  harness.assertContains('40×12');
  harness.press('x');
  assert.equal(secretKeyHits, 0, 'Hidden screen keys must be blocked below 40x12');
  harness.press('escape');
  assert.equal(exitHits, 1, 'Escape below 40x12 must honor the exit notice');
  harness.resize(VIEWPORTS.inspector.columns, VIEWPORTS.inspector.rows);
  assert.equal(harness.focused(), 'second-btn/content', 'Focus must restore after returning from < 40x12');
});

// ---------- 5. Reusable Control Wrappers & Zero-Leak Secret Input ----------

test('reusable Straddle wrappers render controls and secret inputs block leaks, agent metadata, caret corruption, and pasted newlines', rich, async () => {
  const { treeFromPaths } = await import('tui');
  const {
    createFilter, createStraddleMarkdown, drawStraddleMarkdown, drawStraddleMatches,
    drawStraddleMeter, StraddleCheckboxGroup, StraddleForm, StraddleInput, StraddleRadioGroup,
    StraddleScrollArea, StraddleSelect, StraddleSwitch, StraddleTable, StraddleTabs, StraddleTree,
  } = await import('../src/tui-shell.ts');

  let tablePick = '';
  let secretVal = 'sk_sandbox_AAAA';
  let switchOn = true;
  let radioVal = 'direct';
  let checkedVals: readonly string[] = ['charges'];
  let selectVal = 'webhook';
  const filter = createFilter();
  const treeItems = treeFromPaths(['src/webhooks.ts', 'src/charges.ts', 'package.json']);
  let mdCache: ReturnType<typeof createStraddleMarkdown> | undefined;

  const harness = await createFrameHarness({
    columns: 120,
    rows: 36,
    view(frame) {
      mdCache ??= createStraddleMarkdown(frame.styles, frame.theme);
      const mdLines = mdCache.lines('## Plan\n\nUse **idempotency** keys on every charge request today', 20);

      StraddleTabs(frame, { x: 0, y: 0, columns: 60, rows: 1 }, {
        id: 'demo-tabs',
        items: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
        value: 'a',
      });
      StraddleTable(frame, { x: 0, y: 2, columns: 55, rows: 5 }, {
        id: 'demo-table',
        columns: [{ label: 'Field', width: 16 }, { label: 'Value' }],
        rows: [{ value: 'sdk', cells: ['SDK', 'TypeScript'] }],
        onValueChange: v => { tablePick = v; },
      });
      StraddleTree(frame, { x: 0, y: 8, columns: 40, rows: 6 }, {
        id: 'demo-tree',
        items: treeItems,
        defaultExpanded: ['src'],
      });
      StraddleInput(frame, { x: 0, y: 15, columns: 30, rows: 1 }, {
        id: 'demo-secret',
        value: secretVal,
        secret: true,
        onValueChange: v => { secretVal = v; },
      });
      StraddleSwitch(frame, { x: 0, y: 17, columns: 24, rows: 1 }, {
        id: 'demo-switch',
        label: 'Auto-verify',
        checked: switchOn,
        onCheckedChange: v => { switchOn = v; },
      });
      StraddleRadioGroup(frame, { x: 0, y: 19, columns: 30, rows: 3 }, {
        id: 'demo-radio',
        items: [{ value: 'direct', label: 'Direct' }, { value: 'platform', label: 'Platform' }],
        value: radioVal,
        onValueChange: v => { radioVal = v; },
      });
      StraddleCheckboxGroup(frame, { x: 0, y: 23, columns: 30, rows: 3 }, {
        id: 'demo-checks',
        items: [{ value: 'charges', label: 'Charges' }, { value: 'payouts', label: 'Payouts' }],
        value: checkedVals,
        onValueChange: v => { checkedVals = v; },
      });
      StraddleSelect(frame, { x: 0, y: 27, columns: 30, rows: 4 }, {
        id: 'demo-select',
        items: [{ value: 'webhook', label: 'Webhook' }, { value: 'polling', label: 'Polling' }],
        value: selectVal,
        onValueChange: v => { selectVal = v; },
      });
      StraddleForm(frame, { x: 60, y: 2, columns: 50, rows: 8 }, {
        id: 'demo-form',
        fields: [{ name: 'idea', label: 'Idea', defaultValue: 'Tutoring app', maxLength: 280 }],
      });
      StraddleScrollArea(frame, { x: 60, y: 12, columns: 22, rows: 6 }, {
        id: 'demo-scroll',
        total: mdLines.length,
        renderViewport(rect, offset) {
          drawStraddleMarkdown(frame, rect, mdLines, offset);
        },
      });
      drawStraddleMeter(frame, { x: 60, y: 20, columns: 20, rows: 1 }, 0.75);
      filter.update(['Build integration', 'Quickstart', 'Investigate'], 'quick');
      if (filter.count > 0) {
        drawStraddleMatches(frame, 60, 22, 'Quickstart', 'quick', undefined, { x: 60, y: 22, columns: 30, rows: 1 });
      }
    },
  });

  // Interact with demo-table and verify real selection callback
  assert.equal(harness.focus('demo-table'), true);
  harness.press('enter');
  assert.equal(tablePick, 'sdk');

  // Verify EVERY wrapper rendered its visible labels (not silently blank)
  for (const label of ['Alpha', 'Beta', 'TypeScript', 'webhooks.ts', 'Auto-verify', 'Platform', 'Payouts', 'Webhook', 'Idea']) {
    harness.assertContains(label);
  }

  // Verify meter actually drew filled block characters on row 20
  assert.ok(harness.line(20).includes('█'), 'drawStraddleMeter must render filled meter cells');
  harness.assertContains('Quickstart');

  // Narrow-width (20-col) Markdown wrapping puts tail word on a later line than heading/start
  const idempPos = harness.find('idempotency');
  const todayPos = harness.find('today');
  assert.ok(idempPos && todayPos, 'Wrapped Markdown lines must include both early and trailing words');
  assert.ok(todayPos.y > idempPos.y, `Expected narrow-width Markdown wrapping across lines, got y=${idempPos.y} and y=${todayPos.y}`);

  // Secret input: hidden from frame.agents, caret stays pinned to end across Home/Left/paste, newlines stripped
  const exposedSecretAgent = harness.frame.agents.find(a => a.ref === 'demo-secret');
  assert.equal(exposedSecretAgent, undefined, 'Secret input must use agent: hidden and never register in frame.agents');

  assert.equal(harness.focus('demo-secret'), true);
  harness.press('home');
  harness.press('left');
  harness.paste('_ZZZ\n');
  assert.equal(secretVal, 'sk_sandbox_AAAA_ZZZ', 'Home/Left must not move hidden caret mid-key and pasted newline must be stripped');
  harness.assertAbsent('sk_sandbox');
  harness.assertAbsent('ZZZ');
  harness.assertContains('••••••••');
  assert.equal(harness.frame.cursor?.x, 8);
});

// ---------- 6. Three Native Frame Cell Renderers ----------

test('drawObjectChain illuminates selected wires dynamically and fits 96x30 and narrow layouts without clipping', rich, async () => {
  const { drawObjectChain } = await import('../src/tui-renderers.ts');
  const nodes = buildChain('SaaS', 'charges and payouts', {
    files: ['src/charges.ts'],
    capabilities: ['charges', 'paykeys'],
    notifications: ['webhook'],
  });

  let selected: 'account' | 'funding' | 'webhook' = 'account';
  const harness = await createFrameHarness({
    columns: 110,
    rows: 16,
    view(frame) {
      drawObjectChain(frame, frame.rect, nodes, selected, false);
    },
  });

  for (const label of ['Account', 'Customer', 'Paykey', 'Charge', 'Payout', 'Funding', 'Webhooks', 'async']) {
    harness.assertContains(label);
  }

  // Verify Account->Customer wire illuminates when Account is selected, then dims when Webhook is selected
  const firstArrow = harness.find('──▶');
  assert.ok(firstArrow, 'Expected Account->Customer wire arrow');
  harness.assertCell(firstArrow.x, firstArrow.y, { fg: PALETTE.paper, bold: true });

  const asyncDown = harness.find('▼');
  assert.ok(asyncDown, 'Expected async webhook downward arrow');
  harness.assertCell(asyncDown.x, asyncDown.y, { fg: PALETTE.wire });

  selected = 'webhook';
  harness.frame.redraw();
  harness.settle();
  harness.assertCell(firstArrow.x, firstArrow.y, { fg: PALETTE.wire });
  harness.assertCell(asyncDown.x, asyncDown.y, { fg: PALETTE.paper, bold: true });

  // Intermediate 63-col pane (96x30 with inline Inspector) gracefully uses compact schematic without clipping Funding/Webhooks
  harness.resize(63, 12);
  for (const label of ['Account', 'Customer', 'Paykey', 'Charge', 'Payout', 'Funding', 'Webhooks']) {
    harness.assertContains(label);
  }

  // Tiny 40x7 pane with Funding selected scrolls compact rows so Funding stays visible and highlighted
  selected = 'funding';
  harness.resize(40, 7);
  harness.assertContains('Funding');
  harness.assertContains('Webhooks');

  // Monochrome NO_COLOR parity on drawObjectChain
  const monoChain = await createFrameHarness({
    columns: 110,
    rows: 16,
    mono: true,
    view(frame) {
      drawObjectChain(frame, frame.rect, nodes, 'paykey', true);
    },
  });
  monoChain.assertContains('Paykey');
  monoChain.assertContains('Webhooks');
  monoChain.assertMonoClean();
});

test('drawCodeLines and drawDiffView render Straddle colors, split/unified modes, dynamic gutters, negative offsets, and NO_COLOR parity', rich, async () => {
  const { drawCodeLines, drawDiffView } = await import('../src/tui-renderers.ts');

  const codeHarness = await createFrameHarness({
    columns: 90,
    rows: 4,
    view(frame) {
      drawCodeLines(frame, frame.rect, [
        'const n = 42; // \x1b]0;evil-title\x07safe',
        'const s = "ok";',
      ], '.ts', false, -5.5);
    },
  });
  codeHarness.assertAbsent('evil-title');
  codeHarness.assertContains('safe');
  const constPos = codeHarness.find('const');
  assert.ok(constPos);
  codeHarness.assertCell(constPos.x, constPos.y, { fg: PALETTE.violetSoft, bg: PALETTE.canvas });
  const numPos = codeHarness.find('42');
  assert.ok(numPos);
  codeHarness.assertCell(numPos.x, numPos.y, { fg: PALETTE.warning, bg: PALETTE.canvas });
  const strPos = codeHarness.find('"ok"');
  assert.ok(strPos);
  codeHarness.assertCell(strPos.x, strPos.y, { fg: PALETTE.string, bg: PALETTE.canvas });

  const parsed = parseUnifiedDiff([
    'diff --git a/src/webhooks.ts b/src/webhooks.ts',
    '--- a/src/webhooks.ts',
    '+++ b/src/webhooks.ts',
    '@@ -999,4 +999,5 @@ export function handle() {',
    ' const keep = true;',
    '-const oldName = "legacy";',
    '+const nextName = "straddle";',
    '+const extra = 200;',
    ' return keep;',
  ].join('\n'));

  const monoCode = await createFrameHarness({
    columns: 80,
    rows: 4,
    mono: true,
    view(frame) {
      drawCodeLines(frame, frame.rect, ['export const amount = 1000; // ok'], '.ts', true, 0);
    },
  });
  monoCode.assertContains('amount');
  monoCode.assertMonoClean();

  const splitLayout = prepareDiffLayout(parsed.rows, VIEWPORTS.splitDiff.columns, true, VIEWPORTS.splitDiff.columns);
  const splitHarness = await createFrameHarness({
    columns: VIEWPORTS.splitDiff.columns,
    rows: 10,
    view(frame) {
      drawDiffView(frame, frame.rect, splitLayout, '.ts', false, true, -2);
    },
  });
  splitHarness.assertContains('1000');
  // Split mode pairs oldName and nextName on the SAME row separated by '│'
  const pairRow = splitHarness.screen().find(line => line.includes('oldName'));
  assert.ok(pairRow && pairRow.includes('│') && pairRow.includes('nextName'), `Expected side-by-side split row, got: ${pairRow}`);
  const addPos = splitHarness.find('+ ');
  assert.ok(addPos);
  splitHarness.assertCell(addPos.x, addPos.y, { fg: PALETTE.string, bg: PALETTE.diffAddBg });
  const delPos = splitHarness.find('- ');
  assert.ok(delPos);
  splitHarness.assertCell(delPos.x, delPos.y, { fg: PALETTE.diffDelFg, bg: PALETTE.diffDelBg });

  // Narrowing below 140 terminal cols (even with a precomputed split DiffLayout) falls back to unified mode
  splitHarness.resize(100, 10);
  const narrowOldRow = splitHarness.screen().find(line => line.includes('oldName'));
  assert.ok(narrowOldRow && !narrowOldRow.includes('nextName'), 'Below 140 terminal cols must render unified, not clipped split');

  const monoUnified = await createFrameHarness({
    columns: 60,
    rows: 10,
    mono: true,
    view(frame) {
      drawDiffView(frame, frame.rect, parsed.rows, '.ts', true, true, 0);
    },
  });
  monoUnified.assertContains('- const oldName');
  monoUnified.assertContains('+ const nextName');
  monoUnified.assertMonoClean();
});

// ---------- 7. Inline tui/prompt Adapter (Plain TTY Zero-ANSI, Shared Stream, EOF, Empty Items) ----------

test('inline prompt adapter stays zero-ANSI on plain TTY and piped streams, shares stdin with Prompter, and handles EOF & empty lists safely', async () => {
  // Plain, CI, and TERM=dumb modes on a TTY must NOT emit bracketed-paste ANSI escapes from numberedLine
  const ttyInput = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => { } });
  const ttyOutput = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let ttyWritten = '';
  ttyOutput.on('data', chunk => { ttyWritten += String(chunk); });
  const plainTtyPrompts = createInlinePrompter({ input: ttyInput, output: ttyOutput, plain: true });
  ttyInput.write('plain answer\n');
  const ttyAns = await plainTtyPrompts.text({ message: 'Prompt on plain TTY' });
  assert.equal(ttyAns, 'plain answer');
  assert.doesNotMatch(ttyWritten, /\x1b\[/, `Expected zero ANSI sequences on plain TTY, got: ${JSON.stringify(ttyWritten)}`);

  // After a plain inline TTY read completes, the shared reader must stop listening and ignore bytes consumed by another TTY reader
  const ttyReader = getStreamLineReader(ttyInput);
  assert.equal(ttyReader.isListening(), false, 'TTY shared reader must not stay listening after nextLine() settles');
  let otherReaderSaw = '';
  const otherReader = (chunk: string | Buffer) => { otherReaderSaw += String(chunk); };
  ttyInput.on('data', otherReader);
  ttyInput.resume();
  ttyInput.write('owned-by-another-reader\n');
  await new Promise(resolve => setImmediate(resolve));
  ttyInput.off('data', otherReader);
  ttyInput.pause();
  assert.equal(otherReaderSaw, 'owned-by-another-reader\n');
  const secondRead = plainTtyPrompts.text({ message: 'Second TTY prompt' });
  ttyInput.write('fresh-answer\n');
  assert.equal(await secondRead, 'fresh-answer', 'Bytes consumed by another TTY reader while idle must not replay into later prompts');

  // CI=1 and TERM=dumb on a TTY also avoid numberedLine bracketed-paste escapes
  for (const envCase of [{ CI: '1' }, { TERM: 'dumb' }]) {
    const inCase = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => { } });
    const outCase = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let captured = '';
    outCase.on('data', chunk => { captured += String(chunk); });
    const pCase = createInlinePrompter({ input: inCase, output: outCase, plain: false, env: envCase });
    const pending = pCase.text({ message: 'Env check' });
    inCase.write('ok\n');
    assert.equal(await pending, 'ok');
    assert.doesNotMatch(captured, /\x1b\[/, `Expected zero ANSI escapes for ${JSON.stringify(envCase)}`);
  }

  // Stream error rejects pending & later nextLine() instead of impersonating EOF
  const errIn = new PassThrough();
  const errReader = getStreamLineReader(errIn);
  const failingRead = errReader.nextLine();
  errIn.destroy(new Error('EIO stdin'));
  await assert.rejects(failingRead, /EIO stdin/);
  await assert.rejects(errReader.nextLine(), /EIO stdin/);
  assert.equal(errReader.isEof(), false);

  // Piped stream shared between Prompter and createInlinePrompter never loses buffered lines
  const sharedIn = new PassThrough();
  const sharedOut = new PassThrough();
  let written = '';
  sharedOut.on('data', chunk => { written += String(chunk); });
  const prompter = new Prompter(sharedIn, sharedOut, true);
  const inline = createInlinePrompter({ input: sharedIn, output: sharedOut, plain: true });

  sharedIn.write('first-line\nTutoring app\n2\n1,2\ny\n');
  assert.equal(await prompter.ask('Line 1? '), 'first-line');
  assert.equal(await inline.text({ message: 'What are you building?' }), 'Tutoring app');
  assert.equal(await inline.select({
    message: 'Pick rail',
    items: [{ value: 'charges', label: 'Charges' }, { value: 'payouts', label: 'Payouts' }],
  }), 'payouts');
  assert.deepEqual(await inline.multiselect({
    message: 'Pick areas',
    items: [{ value: 'webhooks', label: 'Webhooks' }, { value: 'auth', label: 'Auth' }],
  }), ['webhooks', 'auth']);
  assert.equal(await inline.confirm({ message: 'Proceed?', defaultValue: false }), true);

  // Empty item lists return immediately instead of looping until EOF
  assert.equal(await inline.select({ message: 'Empty', items: [] }), null);
  assert.equal(await inline.multiselect({ message: 'Empty req', items: [], required: true }), null);
  assert.deepEqual(await inline.multiselect({ message: 'Empty opt', items: [], required: false }), []);

  // Spinner & progress in plain mode print start lines immediately and stop lines cleanly without ANSI
  const beforeLiveLen = written.length;
  const spin = inline.spinner({ message: 'Checking Sandbox' });
  assert.match(written.slice(beforeLiveLen), /Checking Sandbox/, 'Fallback spinner must print start message immediately');
  spin.update('Verifying token');
  spin.stop('Sandbox ready');
  const beforeProgLen = written.length;
  const prog = inline.progress({ message: 'Steps', max: 2 });
  assert.match(written.slice(beforeProgLen), /Steps/, 'Fallback progress must print start message immediately');
  prog.update(1, 'Halfway');
  prog.stop('All steps verified');

  // Already-ended stream settles to null immediately without hanging or calling process.exit
  sharedIn.end();
  assert.equal(await inline.text({ message: 'After EOF' }), null);
  const closedIn = new PassThrough();
  closedIn.end();
  const closedPrompts = createInlinePrompter({ input: closedIn, output: sharedOut, plain: true });
  assert.equal(await closedPrompts.confirm({ message: 'Closed stream' }), null);

  assert.doesNotMatch(written, /\x1b\[/);
  assert.match(written, /Sandbox ready/);
  assert.match(written, /All steps verified/);
  assert.equal(shouldUseInlineTuiPrompt({ input: ttyInput, output: ttyOutput, plain: false, env: {}, nodeMajor: 24, hasTui: true }), true);
  assert.equal(shouldUseInlineTuiPrompt({ input: sharedIn, output: sharedOut, plain: false, env: {}, nodeMajor: 24, hasTui: true }), false);
  assert.equal(shouldUseInlineTuiPrompt({ input: ttyInput, output: ttyOutput, plain: true, env: {}, nodeMajor: 24, hasTui: true }), false);
  assert.equal(shouldUseInlineTuiPrompt({ input: ttyInput, output: ttyOutput, plain: false, env: {}, nodeMajor: 22, hasTui: true }), false);
});

test('inline prompt adapter validation re-prompts and confirm respects Cancel-default (false)', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', chunk => { written += String(chunk); });
  const prompts = createInlinePrompter({ input, output, plain: true });

  input.write('bad\ngood\n\n');
  const val = await prompts.text({
    message: 'Name',
    validate: v => (v === 'bad' ? 'Try another name' : null),
  });
  assert.equal(val, 'good');
  assert.match(written, /Try another name/);

  const confirmed = await prompts.confirm({ message: 'Run live read?', defaultValue: false });
  assert.equal(confirmed, false);
});

// ---------- 8. Real Missing-'tui' / Node 22 Isolation Proof (registerHooks blocker) ----------

test('Node-22-safe foundation modules load and degrade cleanly when optional tui is genuinely unresolvable', () => {
  // Block both import.meta.resolve('tui') and dynamic/static imports of 'tui'/'tui/*' with real ERR_MODULE_NOT_FOUND
  const hook = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'tui' || specifier.startsWith('tui/')) {
          const err = new Error('Cannot find package ' + specifier);
          err.code = 'ERR_MODULE_NOT_FOUND';
          throw err;
        }
        return nextResolve(specifier, context);
      },
    });
  `;
  const script = `
    import { hasTuiPackage, resolveDisplayMode } from './src/tui-app.ts';
    import { PALETTE, createStraddleTheme } from './src/tui-theme.ts';
    import { buildChain, parseUnifiedDiff, SHELL_TABS, tokenizeCode } from './src/tui-models.ts';
    import { shouldUseInlineTuiPrompt } from './src/tui-prompt.ts';
    import { Prompter } from './src/ui.ts';
    import { PassThrough } from 'node:stream';

    const ttyIn = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
    const ttyOut = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    const mode = resolveDisplayMode({ input: ttyIn, output: ttyOut, env: {} });
    const prompterMode = new Prompter(ttyIn, ttyOut, false).display;
    const inline = shouldUseInlineTuiPrompt({ input: ttyIn, output: ttyOut, env: {} });
    const chain = buildChain('SaaS', 'charges and payouts', null);
    const diff = parseUnifiedDiff('@@ -1,1 +1,1 @@\\n-old\\n+new');
    const toks = tokenizeCode('const x = 1;', '.ts');
    const theme = createStraddleTheme({ mono: false });

    if (
      hasTuiPackage() !== false ||
      mode !== 'numbered' ||
      prompterMode !== 'numbered' ||
      inline !== false ||
      SHELL_TABS.length !== 4 ||
      chain.length !== 7 ||
      diff.added !== 1 ||
      toks.length === 0 ||
      PALETTE.canvas !== '#0a1016' ||
      !theme.primary
    ) {
      process.exit(2);
    }
    console.log('BLOCKED_OK');
  `;
  const importFlag = `data:text/javascript;base64,${Buffer.from(hook).toString('base64')}`;
  const stripFlag = Number.parseInt(process.versions.node, 10) < 24 ? ['--experimental-strip-types'] : [];
  const out = execFileSync(process.execPath, [...stripFlag, '--import', importFlag, '--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, CI: '', TERM: 'xterm-256color' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(out.trim(), 'BLOCKED_OK');
});
