import {
  align, Input, inset, Listbox, paint, runApp, ScrollArea, split, text, truncate, widthOf, wrap,
  type Frame, type Key, type Rect, type StyleInput,
} from 'tui';
import { DASHBOARD_API_KEYS_URL } from './dashboard.ts';
import { drawDraftInspectorModal, drawDraftInspectorPane, drawDraftTopology } from './draft-inspector.ts';
import type { Item } from './integration-draft.ts';
import type { Input as InputStream, Output } from './terminal.ts';
import { heldReturnBase, isEnter } from './tui-app.ts';
import { INSPECTOR_INLINE_MIN_COLUMNS, SECRET_MASK } from './tui-models.ts';
import { createShellFocus } from './tui-shell.ts';
import { createStraddleStyles, createStraddleTheme, isMonoColor, isMonoFrame, PALETTE } from './tui-theme.ts';
import { drawNoirHero, landscape } from './workspace-art.ts';
import {
  clean, formatBody, matchingItems, searchable,
  type Action, type BodyLine, type Page, type PagePatch, type Screen,
} from './workspace-screen.ts';

const S = createStraddleStyles(false);
const accent = S.badge('wizard', PALETTE.canvas);
const panelAccent = S.badge('wizard', PALETTE.card);
const warn = S.badge('warning', PALETTE.canvas);
const panelWarn = S.badge('warning', PALETTE.card);
const linesFor = (lines: readonly BodyLine[], width: number) => formatBody(lines, Math.max(1, width - 1), wrap);

function line(frame: Frame, rect: Rect, offset: number, value: string, style: StyleInput = S.base) {
  text(frame, rect.x, rect.y + offset, truncate(clean(value), rect.columns), style, rect);
}

function pair(left: string, right: string, width: number) {
  const space = width - widthOf(right) - 1;
  if (!right || space < 8) return truncate(left, width);
  const name = truncate(left, space);
  return `${name}${' '.repeat(width - widthOf(name) - widthOf(right))}${right}`;
}

const tooSmall = (rect: Rect) => rect.columns < 40 || rect.rows < 12;

export class Terminal implements Screen {
  private app?: ReturnType<typeof runApp>;
  private readonly stdin: InputStream;
  private readonly stdout: Output;
  private page!: Page;
  private pendingPage?: Page;
  private reply?: (action: Action) => void;
  private heldReturn?: string;
  private transition?: NodeJS.Immediate;
  private spinner?: NodeJS.Timeout;
  private tick = 0;
  private wasRaw = false;
  private keyRequired = false;
  private overflow = false;
  private input = '';
  private filter?: { query: string; start: number; indices: number[] };
  private pager?: {
    index: number; columns: number; rows: number; current: number; last: number;
    navigate?: (key: Key) => boolean;
  };
  private nav = 0;
  private showNav = false;
  private scrolling = false;
  private inspectorOpen = false;
  private readonly focusCtrl = createShellFocus();
  private serial = 0;
  private cached?: { serial: number; width: number; lines: string[] };

  constructor(input: InputStream = process.stdin, output: Output = process.stdout) {
    this.stdin = input;
    this.stdout = output;
  }

  release() {
    clearImmediate(this.transition);
    clearInterval(this.spinner);
    this.pendingPage = undefined;
    this.reply = undefined;
    this.heldReturn = undefined;
    this.inspectorOpen = false;
    if (!this.app) return;
    this.input = '';
    this.filter = undefined;
    this.cached = undefined;
    this.app.stop();
    if (this.wasRaw) this.stdin.setRawMode?.(true);
    this.app = undefined;
  }

  show(page: Page, send: (action: Action) => void) {
    if (this.app) {
      // A second read may still be queued in the terminal after synchronous project checks.
      this.reply = undefined;
      this.pendingPage = page;
      clearImmediate(this.transition);
      this.transition = setImmediate(() => {
        this.transition = setImmediate(() => {
          const next = this.pendingPage ?? page;
          this.pendingPage = undefined;
          this.present(next, send);
          this.app?.redraw();
          this.app?.settle();
        });
      });
    } else {
      this.present(page, send);
      this.wasRaw = Boolean(this.stdin.isRaw);
      this.app = this.run();
    }
    return this.app;
  }

  // tui offers a key release to no handler and stops on a Ctrl+C one, even when the press only closed a detour.
  // Awaiting the end keeps tui from exiting the process, and the page continues in a new app.
  private run(): ReturnType<typeof runApp> {
    const mono = isMonoColor();
    const app = runApp({
      input: this.stdin, output: this.stdout, heldKeys: true,
      view: frame => this.view(frame), keys: (key, frame) => this.key(key, frame),
      colors: mono ? 'none' : undefined, mouse: { motion: false }, theme: createStraddleTheme({ mono }),
    });
    void app.done().then(() => {
      if (this.app !== app) return;
      process.exitCode = undefined;
      this.app = this.run();
    });
    return app;
  }

  update(patch: PagePatch) {
    const target = this.pendingPage ?? this.page;
    if (!target) return;
    Object.assign(target, patch);
    if (patch.items && target.index >= patch.items.length) {
      target.index = Math.max(0, patch.items.length - 1);
    }
    if (!this.pendingPage) {
      this.cached = undefined;
      this.app?.redraw();
    }
  }

  promptIfIdle(action: Action): boolean {
    if (!this.reply || this.page.kind !== 'home' || this.page.index !== 0 || this.page.home?.draft) return false;
    this.send(action);
    return true;
  }

  private present(page: Page, send: (action: Action) => void) {
    clearInterval(this.spinner);
    if (page.kind === 'busy' && page.spinner && !isMonoColor()) {
      this.spinner = setInterval(() => {
        this.tick++;
        this.app?.redraw();
      }, 100);
    }
    this.page = page;
    this.reply = send;
    this.input = '';
    this.filter = undefined;
    this.pager = undefined;
    this.keyRequired = false;
    this.nav = page.field ?? 0;
    this.showNav = false;
    this.scrolling = false;
    this.serial++;
    this.cached = undefined;
  }

  private bodyLines(body: readonly BodyLine[], width: number) {
    if (this.cached?.serial === this.serial && this.cached.width === width) return this.cached.lines;
    const lines = linesFor(body, width);
    this.cached = { serial: this.serial, width, lines };
    return lines;
  }

  private send(action: Action, key?: Key) {
    const enter = heldReturnBase(key);
    if (!this.reply || (enter && this.heldReturn)) return;
    if (this.pager && this.pager.current < this.pager.last && (action.kind === 'choose' || action.kind === 'input')) return;
    const reply = this.reply;
    this.reply = undefined;
    this.heldReturn = enter;
    reply(action);
  }

  private choose(index: number, rail: boolean, key?: Key) {
    if (index === this.page.keyIndex) {
      if (this.input) this.send({ kind: 'input', value: this.input }, key);
      else this.keyRequired = true;
    } else this.send({ kind: rail ? 'jump' : 'choose', index }, key);
  }

  private shortcuts(width: number) {
    const narrow = width < 76;
    const page = this.page;
    if (page.kind === 'busy') return 'Esc Back';
    if (page.keyIndex === page.index || page.kind === 'secret') {
      if (page.items.length < 2) return 'Enter Review  Ctrl+U Clear  Esc Back';
      if (this.input) return narrow ? 'Enter Review  Ctrl+U Clear  Esc Back' : 'Enter Review key    Ctrl+U Clear    ↑↓ Other options    Esc Back';
      return narrow ? '↑↓ Options   Enter Review   Esc Back' : '↑↓ Other options    Enter Review key    Esc Back';
    }
    if (this.pager) {
      const { current, last } = this.pager;
      const step = current < last ? 'PgDn More' : 'Enter Select';
      const escape = this.filter ? 'Esc Clear' : 'Esc Back';
      return narrow ? `${step}  ${current + 1}/${last + 1}  ${current ? 'PgUp' : '↑↓'}  ${escape}`
        : `PgUp Back   ${step}   ${current + 1}/${last + 1}   ${page.kind === 'menu' ? '↑↓ Move   ' : ''}${escape}`;
    }
    if (this.scrolling) return page.kind === 'input' ? '↑↓ Scroll    Enter Back to input' : '↑↓ Scroll    Enter Back to choices';
    if (page.kind === 'input' && page.detour) return `${this.overflow ? 'Tab Scroll  ' : ''}Enter Ask  Esc Return`;
    if (page.kind === 'input' && this.overflow) return 'Tab Scroll  Enter Confirm  Esc Back';
    if (page.kind === 'input') return '←→ Edit    Enter Confirm    Esc Back';
    if (page.kind === 'info') return this.overflow ? '↑↓ Scroll    Esc Return' : 'Esc Return';
    if (this.showNav) return page.privacy ? '↑↓ Move   Enter Edit   P Privacy   Esc Back' : '↑↓ Move    Enter Edit    Esc Back';
    if (this.filter) {
      if (!this.filter.indices.length) return 'Backspace Edit    Esc Clear filter';
      if (this.overflow && narrow) return '↑↓  Tab Scroll  ↵ Pick  Esc Clear';
      return narrow ? '↑↓ Move  Enter Pick  Esc Clear filter'
        : `↑↓ Move    Enter Select    ${this.overflow ? 'Tab Scroll    ' : ''}Esc Clear filter`;
    }
    const hasDraft = !!page.draftView;
    const dirty = page.draftView?.dirty;
    const tab = page.kind === 'edit' || !this.overflow ? 'Tab Draft' : 'Tab Scroll';
    const compact = hasDraft && narrow && `1–6 ${page.correct ? '0 Stack ' : ''}F7 ${tab} ${dirty ? 'Esc Revert' : 'Esc'}`;
    if (page.kind === 'edit') {
      if (!narrow) {
        const wide = [
          '↑↓ Move', '↵ Choose',
          ...(page.askable ? ['? Ask'] : []),
          ...(page.editable ? ['1–6 Edit'] : []),
          ...(page.editable && page.correct ? ['0 Stack'] : []),
          ...(page.privacy ? ['P Privacy'] : []),
          ...(hasDraft ? ['F7 Inspector'] : []),
          '/ Filter', 'Tab Draft', `Esc ${dirty ? 'Revert' : page.detour ? 'Cancel' : 'Back'}`,
        ].join('  ');
        const room = width - widthOf(wide);
        const explanation = ' about this choice';
        if (page.askable && room >= explanation.length) return wide.replace('? Ask', `? Ask${explanation}`);
        if (room >= 0) return wide;
      }
      const keys = [
        '/ Filter',
        ...(page.askable ? [width < 40 ? '?' : '? Ask'] : []),
        ...(page.editable ? ['1–6'] : []),
        ...(page.editable && page.correct ? ['0 Stack'] : []),
        ...(hasDraft ? [width >= 66 ? 'F7 Inspector' : 'F7'] : []),
        'Tab Draft', dirty ? 'Esc Revert' : 'Esc',
      ].join(' ');
      const size = widthOf(keys);
      if (compact && size > width) return compact;
      const privacy = ' P Privacy';
      return page.privacy && size + privacy.length <= width ? keys + privacy : keys;
    }
    if (searchable(page)) {
      if (narrow) {
        return [
          page.askable ? '? Ask' : this.overflow ? '/ Filter' : '↑↓ Move',
          ...(page.privacy ? ['P Privacy'] : []),
          this.overflow ? 'Tab Scroll' : '/ Filter', '↵ Pick', 'Esc',
        ].join('  ');
      }
      return [
        '↑↓ Move', page.askable ? '? Ask' : 'Type to filter',
        ...(page.privacy ? ['P Privacy'] : []),
        'Enter Select', ...(this.overflow ? ['Tab Scroll'] : []), 'Esc Back',
      ].join('   ');
    }
    if (page.editable) {
      const stack = page.correct && (hasDraft || !narrow || width >= 52);
      const base = ['1–6 Edit', ...(stack ? ['0 Stack'] : []), ...(page.privacy ? ['P Privacy'] : [])];
      const esc = dirty ? 'Esc Revert' : narrow ? 'Esc' : 'Esc Back';
      const keys = [...base, ...(hasDraft ? ['F7'] : []), tab, ...(narrow ? ['↵'] : []), esc].join('  ');
      if (narrow) return compact && widthOf(keys) > width ? compact : keys;
      const full = ['↑↓ Move', 'Enter Select', ...base, ...(hasDraft ? ['F7 Inspector'] : []), tab, esc].join('  ');
      return widthOf(full) <= width ? full : keys;
    }
    if (this.overflow) {
      return narrow ? 'Enter Select  Tab Scroll  Esc Back' : '↑↓ Move   Enter Select   Tab Scroll details   Esc Back';
    }
    return '↑↓ Move    Enter Select    Esc Back';
  }

  private search(value: string) {
    const page = this.page;
    const start = this.filter?.start ?? page.index;
    const query = clean(value);
    const indices = matchingItems(page.items, query);
    this.filter = { query, start, indices };
    this.pager = undefined;
    page.index = query.trim() ? indices[0] ?? start : start;
  }

  private key(key: Key, frame: Frame) {
    const page = this.page;
    if (key.ctrl && key.base === 'c') {
      // A held Ctrl+C repeats after its press closed a detour. Only a new press may stop Wizard.
      if (key.event !== 'press') return true;
      if (page.detour && !page.editable) {
        this.send({ kind: 'back' });
        return true;
      }
      this.release();
      if (!process.emit('SIGINT', 'SIGINT')) process.exit(130);
      return true;
    }
    if (!this.reply || key.event === 'release') return true;
    if (tooSmall(frame.rect) && key.name !== 'escape') return true;
    if (key.event === 'press' && key.name === 'f7' && page.draftView &&
      page.kind !== 'busy' && page.kind !== 'secret' && page.index !== page.keyIndex) {
      if (this.inspectorOpen) this.closeInspector(frame);
      else {
        this.focusCtrl.captureBeforeDialog(frame.focused);
        this.inspectorOpen = true;
        frame.redraw();
      }
      return true;
    }
    if (this.inspectorOpen && page.draftView && frame.rect.columns < INSPECTOR_INLINE_MIN_COLUMNS) {
      if (key.event === 'press' && key.name === 'escape') this.closeInspector(frame);
      return true;
    }
    if (page.home) {
      const home = page.home;
      if (isEnter(key)) {
        if (page.index) this.send({ kind: 'choose', index: page.index }, key);
        else if (home.draft.trim()) this.send({ kind: 'input', value: home.draft.trim() }, key);
        else frame.focus(`options${this.serial}`);
      } else if (key.ctrl && key.base === 'k' && key.event === 'press') {
        this.send({ kind: 'find' });
      } else if (key.name === 'escape' || (key.ctrl && key.base === 'd' && !home.draft)) {
        if (!home.draft) this.send({ kind: 'back' });
        else {
          home.draft = '';
          page.index = 0;
          frame.focus(`question${this.serial}`);
        }
      } else if (page.index === 0 && key.name === 'down') {
        this.heldReturn = undefined;
        page.index = 1;
        frame.focus(`options${this.serial}`);
      } else return false;
      return true;
    }
    if (this.pager) {
      if (key.name === 'pagedown' || key.name === 'pageup') {
        if (key.event === 'press') {
          const next = this.pager.current + (key.name === 'pagedown' ? 1 : -1);
          this.pager.current = Math.max(0, Math.min(next, this.pager.last));
        }
        return true;
      }
      if (this.pager.navigate?.(key)) return true;
    }
    if (key.name === 'paste' && page.keyIndex !== undefined) page.index = page.keyIndex;
    if (key.name !== 'escape' && (page.index === page.keyIndex || page.kind === 'secret')) {
      if (key.name === 'paste') {
        this.input = key.text.slice(0, 4097);
      } else if (key.name === 'backspace') this.input = this.input.slice(0, -1);
      else if (key.ctrl && key.base === 'u') this.input = '';
      else if (key.name === 'char' && !key.ctrl && !key.alt) {
        if (this.input.length <= 4096) this.input += key.text;
      } else if (isEnter(key)) {
        if (page.kind === 'secret') this.send({ kind: 'input', value: this.input }, key);
        else this.choose(page.index, false, key);
        return true;
      } else return false;
      this.keyRequired = false;
      this.heldReturn = undefined;
      return true;
    }
    if (page.askable && key.name === 'char' && key.text === '?' && key.event === 'press' && !key.ctrl && !key.alt &&
      !this.filter && !this.showNav && !this.scrolling) {
      this.send({ kind: 'help' });
      return true;
    }
    if (page.privacy && key.name === 'char' && (key.text === 'P' || (key.text === 'p' && page.kind !== 'menu')) &&
      key.event === 'press' && !key.ctrl && !key.alt &&
      !this.filter && !this.scrolling && page.kind !== 'input' && page.kind !== 'secret' && page.kind !== 'busy' && page.kind !== 'info') {
      this.send({ kind: 'privacy' });
      return true;
    }
    if (!this.showNav && !this.scrolling && !this.filter && searchable(page) &&
      ((key.name === 'char' && !key.ctrl && !key.alt) || (key.name === 'paste' && key.text.trim())) &&
      (key.text === '/' || page.kind === 'menu')) {
      this.heldReturn = undefined;
      this.search(key.text === '/' ? '' : key.text);
      return true;
    }
    if (key.name === 'paste' || key.event !== 'press') return true;
    if (this.scrolling && (isEnter(key) || key.name === 'escape')) {
      if (tooSmall(frame.rect)) this.focus(frame, false);
      else frame.focus(`${page.kind === 'input' ? 'input' : this.filter ? 'filter' : 'options'}${this.serial}`);
      return true;
    }
    if (key.name === 'escape' || (key.ctrl && key.base === 'd' && !this.input && !this.filter?.query)) {
      if (this.showNav) {
        if (tooSmall(frame.rect)) this.focus(frame, false);
        else frame.focus(`options${this.serial}`);
      } else if (this.filter) {
        page.index = this.filter.start;
        this.filter = undefined;
      } else if (key.name === 'escape' && page.draftView?.dirty) {
        this.send({ kind: 'revert' });
      } else this.send({ kind: 'back' });
      return true;
    }
    if (isEnter(key)) {
      if (page.kind === 'info') this.send({ kind: 'back' }, key);
      else if (page.kind === 'input') this.send({ kind: 'input', value: this.input.trim() }, key);
      else if (this.showNav) this.choose(this.nav, true, key);
      else if (page.items.length && (!this.filter || this.filter.indices.length)) this.choose(page.index, false, key);
      return true;
    }
    if (!page.editable || this.filter || this.scrolling || page.kind === 'input' || page.kind === 'secret' || page.kind === 'busy') return false;
    if (key.name === 'left' || key.name === 'right') {
      frame.focus(`${key.name === 'left' ? 'fields' : 'options'}${this.serial}`);
      return true;
    }
    if (key.name !== 'char' || key.alt || key.ctrl) return false;
    if (/^[1-6]$/.test(key.text)) this.send({ kind: 'jump', index: Number(key.text) - 1 });
    else if (key.text === '0' && page.correct) this.send({ kind: 'correct' });
    else if (key.text.toLowerCase() === 's') this.send({ kind: 'sandbox' });
    else return false;
    return true;
  }

  private closeInspector(frame: Frame) {
    this.inspectorOpen = false;
    this.focusCtrl.restore(`options${this.serial}`);
    frame.redraw();
  }

  private focus(frame: Frame, navigation: boolean, scrolling = false) {
    if (this.showNav === navigation && this.scrolling === scrolling) return;
    this.showNav = navigation;
    this.scrolling = scrolling;
    frame.redraw();
  }

  private list(frame: Frame, rect: Rect, items: Item[], rail = false, slots?: Rect[]) {
    const page = this.page;
    const current = rail ? this.nav : page.index;
    const id = `${rail ? 'fields' : 'options'}${this.serial}`;
    const filter = rail ? undefined : this.filter;
    const describe = (index: number) => {
      let { label, tag } = items[index]!;
      const pointer = index === current ? '›' : ' ';
      const marker = rail ? `${pointer}${index + 1} ` : index === current ? '> ' : index === page.selected ? '● ' : '  ';
      const badge = !rail && index === page.selected && !tag ? 'In draft' : rail && !this.showNav && tag === 'Choose' ? '' : tag ?? '';
      const width = Math.max(1, rect.columns - 2);
      if (rail && widthOf(marker + label + badge) >= width) {
        if (label === 'Payment updates') label = 'Updates';
        if (label === 'Business model') label = 'Model';
      }
      if (page.home && width >= 70 && items[index]!.hint && widthOf(label) <= 24) {
        label = label.padEnd(25) + ' ' + items[index]!.hint;
      }
      return { value: String(index), label: pair(`${marker}${clean(label)}`, clean(badge), width) };
    };
    const content = filter ? filter.indices.map(describe) : items.map((_, i) => describe(i));
    if (page.home) content.shift();
    Listbox.Root(frame, {
      id, label: rail ? 'Edit integration' : page.title, items: content, value: '', highlighted: content.length ? String(current) : '',
      style: filter || this.pager ? undefined : rail ? S.panel : S.base, theme: filter || this.pager ? { surface: S.rowSelected } : undefined,
      focusable: !this.filter && !this.pager, agent: page.keyIndex !== undefined ? 'hidden' : undefined,
      typeahead: false, spaceSelects: false, autoFocus: page.home ? page.index > 0 : rail === this.showNav, wheelAsArrows: true,
      onFocus: () => {
        if (page.home && !page.index) {
          page.index = 1;
          frame.redraw();
        }
        this.focus(frame, rail);
      },
      onHighlight: (value, details) => {
        if (!this.reply) return;
        if (details.reason === 'list-navigation') this.heldReturn = undefined;
        if (page.home && page.index === 1 && details.key?.name === 'up') {
          frame.focus(`question${this.serial}`);
          return;
        }
        if (rail) this.nav = Number(value);
        else page.index = Number(value);
      },
      onValueChange: (value, details) => {
        const click = details.key?.mouse?.action === 'press' && (rail || page.kind === 'edit' || page.kind === 'home');
        if (click || isEnter(details.key)) this.choose(Number(value), rail, details.key ?? undefined);
      },
    }, (root) => {
      if (this.pager) this.pager.navigate = root.api.navigate;
      if (filter) {
        const field = { ...rect, rows: 1 };
        paint(frame, field, S.panel);
        line(frame, field, 0, ' Filter: ', panelAccent);
        Input.Root(frame, {
          id: `filter${this.serial}`, label: 'Filter', value: filter.query, style: S.panel, autoFocus: true,
          onFocus: () => this.focus(frame, false),
          onValueChange: value => { if (this.reply) this.search(value); },
          onKey: key => !this.pager && root.api.navigate(key),
        }, input => Input.Field(input, { ...field, x: field.x + 9, columns: field.columns - 10 }));
        rect = { ...rect, y: rect.y + 1, rows: rect.rows - 1 };
        if (!content.length) return line(frame, rect, 0, '  No matches', S.muted);
      }
      Listbox.Content(root, rect, slots && ((list) => {
        // Like the SDK finder, give each action its own hit area but keep one keyboard owner.
        slots.forEach((row, i) => Listbox.Item(list, row,
          i === page.keyIndex ? () => this.maskedField(frame, row, i === current) : null, content[i]!));
      }));
    });
  }

  private scroll(frame: Frame, rect: Rect, lines: string[]) {
    if (!lines.length || rect.rows < 1) return;
    this.overflow = lines.length > rect.rows;
    ScrollArea.Root(frame, {
      id: `detail${this.serial}`, label: 'Details', lines, style: S.base, focusable: this.overflow,
      onFocus: () => this.focus(frame, false, this.page.items.length > 0 || this.page.kind === 'input'),
    }, (root) => ScrollArea.Viewport(root, rect));
  }

  private maskedField(frame: Frame, rect: Rect, active: boolean) {
    // Only the fixed mask reaches the frame. Never bind a credential to an SDK input.
    paint(frame, rect, S.panel);
    for (let i = 0; i < rect.rows; i++) line(frame, rect, i, '▌', active ? panelAccent : S.panelMuted);
    const row = Math.floor(rect.rows / 2);
    const placeholder = this.keyRequired && active ? 'Enter a key to continue' : 'Paste or type a key';
    const value = this.input ? SECRET_MASK : placeholder;
    const field = inset(rect, [0, 2]);
    line(frame, field, row, value, this.keyRequired && active ? panelWarn : this.input ? S.panel : S.panelMuted);
    if (active) {
      frame.cursor = { x: field.x + (this.input ? SECRET_MASK.length : 0), y: field.y + row };
      if (field.columns >= widthOf(value) + 12) {
        text(frame, field.x + field.columns - 8, field.y + row, '↵ Review', S.badge('paper', PALETTE.card), field);
      }
    }
  }

  private connection(frame: Frame, rect: Rect, keyIndex: number) {
    const p = this.page;
    const intro = linesFor(p.lines, rect.columns);
    const keyHint = p.items[keyIndex]?.hint;
    const privacy = keyHint ? linesFor([keyHint], rect.columns) : [];
    const hintWidth = Math.max(1, rect.columns - 3);
    const hints = p.items.map((item, i) => i !== keyIndex && item.hint ? linesFor([item.hint], hintWidth) : []);
    // Budget the field, privacy note and every route before adding space or secondary copy.
    const room = rect.rows - p.items.length - 1 - privacy.length;
    const lead = Math.max(0, Math.min(room, intro.length));
    const extra = room - lead;
    const hintRows = hints.reduce((n, lines) => n + lines.length, 0);
    const showHints = extra >= 2 + hintRows;
    const padding = extra - (showHints ? hintRows : 0);
    const spacious = padding >= 10;
    const slots: Rect[] = [];
    let y = rect.y;
    const take = (rows = 1): Rect => {
      const slot = { ...rect, y, rows };
      y += rows;
      return slot;
    };
    const option = (i: number) => {
      slots.push(take());
      if (showHints) {
        for (const hint of hints[i]!) line(frame, take(), 0, `   ${hint}`, S.muted);
      }
    };
    const leadIn = take(lead);
    for (let i = 0; i < lead; i++) line(frame, leadIn, i, intro[i]!, S.muted);
    if (padding >= 1) y += spacious ? 2 : 1;
    for (let i = 0; i < keyIndex; i++) option(i);
    if (keyIndex && spacious) y++;
    const label = take();
    line(frame, label, 0, 'Sandbox API key', S.heading);
    const link = 'Get a key ↗';
    text(frame, label.x + label.columns - widthOf(link), label.y, link,
      { bg: PALETTE.canvas, fg: PALETTE.wizard, link: DASHBOARD_API_KEYS_URL }, label);
    slots.push(take(padding >= 5 ? 3 : 1));
    privacy.forEach(s => line(frame, take(), 0, s, S.muted));
    if (keyIndex + 1 < p.items.length) {
      if (padding >= 2) y += spacious ? 2 : 1;
      if (padding >= 3) line(frame, take(), 0, 'Other ways to start', S.muted);
      if (spacious) y++;
      for (let i = keyIndex + 1; i < p.items.length; i++) {
        option(i);
        if (padding >= 6 && i === keyIndex + 1) y++;
      }
    }
    if (!showHints && p.index !== keyIndex) {
      const activeHint = p.items[p.index]?.hint;
      if (activeHint) {
        const hint = linesFor([activeHint], rect.columns);
        if (hint.length <= rect.y + rect.rows - y) hint.forEach(s => line(frame, take(), 0, s, S.muted));
        else if (hint.length <= lead) {
          paint(frame, leadIn, S.base);
          hint.forEach((s, i) => line(frame, leadIn, i, s, S.muted));
        }
      }
    }
    this.list(frame, rect, p.items, false, slots);
  }

  private home(frame: Frame) {
    const p = this.page;
    const home = p.home!;
    const menu = align(inset(frame.rect, [0, frame.rect.columns < 60 ? 1 : 2]), {
      width: 100, height: 36, horizontal: 'center', vertical: 'center',
    });
    const { columns, rows } = menu;
    const illustrated = frame.rect.columns >= 80 && rows >= 24 && !isMonoColor();
    const spacious = rows >= 30 || (!illustrated && rows >= 18);
    const tasks = p.items.length - 1;
    const agent = home.agent ? clean(home.agent) : '';
    let row = 0;
    if (illustrated) {
      row = Math.max(14, rows - 15);
      drawNoirHero(frame, { ...frame.rect, y: menu.y, rows: row }, { bg: PALETTE.canvas, mono: false });
    } else {
      if (spacious) row = Math.max(0, Math.floor((rows - 16) / 2));
      const badge = agent.startsWith('Agent: ') && widthOf(p.title) + widthOf(agent) + 2 > columns ? agent.slice(7) : agent;
      if (badge && widthOf(p.title) + widthOf(badge) + 2 <= columns) {
        line(frame, menu, row, p.title, accent);
        text(frame, menu.x + columns - widthOf(badge), menu.y + row, badge, S.muted, menu);
        row++;
      } else {
        line(frame, menu, row++, pair(p.title, badge, columns), accent);
      }
    }
    if (spacious) row++;
    const field = { ...menu, y: menu.y + row++, rows: 1 };
    paint(frame, field, S.panel);
    line(frame, field, 0, p.index ? '  ' : '> ', panelAccent);
    Input.Root(frame, {
      id: `question${this.serial}`, label: p.items[0]!.label, autoFocus: !p.index, style: S.panel,
      value: home.draft, placeholder: home.placeholder,
      onFocus: () => {
        if (p.index) {
          p.index = 0;
          frame.redraw();
        }
      },
      onValueChange: (value, details) => {
        if (details.key?.ctrl && details.key.base === 'k') {
          details.cancel();
          this.key(details.key, frame);
        } else if (this.reply) {
          this.heldReturn = undefined;
          home.draft = clean(value);
        }
      },
    }, root => Input.Field(root, { ...field, x: field.x + 2, columns: columns - 2 }));
    const { warning, shortcuts } = home.suggest(home.draft);
    const hint = shortcuts ? `Ctrl+K  ${shortcuts}` : p.items[0]!.label;
    line(frame, menu, row++, warning ?? hint, warning ? warn : S.muted);
    if (spacious) row++;
    const detail = columns < 72 && p.index && p.items[p.index]?.hint;
    const count = Math.min(tasks, rows - row - 2 - (detail && spacious ? 2 : 0));
    this.list(frame, { ...menu, y: menu.y + row, rows: count }, p.items);
    if (detail && spacious) linesFor([detail], columns).slice(0, 2).forEach((s, i) => line(frame, menu, row + count + i, s, S.muted));
    const isProduction = home.environment === 'production';
    const envBadge = isProduction ? 'PRODUCTION · read-only' : 'SANDBOX';
    const statusRight = illustrated && agent ? `${agent} · ${envBadge}` : envBadge;
    const statusLine = pair(p.project, statusRight, columns);
    line(frame, menu, rows - 2, statusLine, S.muted);
    if (isProduction && statusLine.endsWith(envBadge)) {
      text(frame, menu.x + columns - widthOf(envBadge), menu.y + rows - 2, envBadge, warn, menu);
    }
    const escape = home.draft ? 'Esc Clear' : 'Esc Exit';
    const key = p.index ? 'Open' : 'Ask';
    const keys = columns < 64 ? `↵ ${key}  ↑↓  Ctrl+K Find  ${escape}`
      : `Enter ${key}    ↑↓ Browse tasks    Ctrl+K Find an action    ${escape}`;
    line(frame, menu, rows - 1, keys, S.muted);
  }

  private sidebar(frame: Frame, panel: Rect, mono: boolean) {
    const p = this.page;
    paint(frame, panel, S.panel);
    const artRows = mono ? 0 : Math.min(16, panel.rows - 13);
    const portrait = artRows >= 6 ? artRows : 0;
    if (portrait) landscape(frame, { ...panel, rows: portrait }, PALETTE.card);
    const rect = inset(panel, [0, panel.columns >= 34 ? 2 : 1]);
    let row = portrait + 1;
    line(frame, rect, row++, p.project, S.badge('paper', PALETTE.card));
    line(frame, rect, row++, pair(p.stack, p.correct ? '0 Edit' : '', rect.columns), S.panelMuted);
    if (p.section) return;
    row += panel.rows - row >= 11 ? 2 : 1;
    const summary = p.summary;
    const count = summary?.filter(item => item.tag !== 'Choose').length ?? 0;
    if (!summary || (!p.editable && !p.notice && count === 0)) {
      const steps = ['Review project', 'Sandbox', 'Integration draft', 'Agent handoff'];
      const current = summary ? 1 : 0;
      steps.forEach((step, i) => {
        const marker = i < current ? '✓' : i === current ? '›' : '·';
        line(frame, rect, row + i * (panel.rows - row >= 8 ? 2 : 1), ` ${marker}  ${step}`,
          i === current ? panelAccent : S.panelMuted);
      });
      return;
    }
    line(frame, rect, row++, pair(p.editable ? 'Edit integration' : 'Integration draft', `${count}/${summary.length}`, rect.columns), S.panelMuted);
    if (panel.rows - row > summary.length) row++;
    if (p.editable) {
      this.list(frame, { ...rect, y: rect.y + row, rows: summary.length }, summary, true);
      const hintRow = row + summary.length + 1;
      if (hintRow < panel.rows) {
        line(frame, rect, hintRow, p.privacy ? '1–6 Edit · P Privacy' : '1–6 Change answer', S.panelMuted);
      }
    } else {
      summary.forEach((item, i) => line(frame, rect, row + i, pair(item.label, item.tag ?? '', rect.columns), S.panel));
    }
  }

  private editor(frame: Frame, rect: Rect, compact: boolean) {
    const p = this.page;
    if (p.lines.length) {
      const warnings = linesFor(p.lines, rect.columns).slice(0, Math.max(0, rect.rows - 3));
      warnings.forEach((val, i) => line(frame, rect, i, val, warn));
      rect = { ...rect, y: rect.y + warnings.length, rows: rect.rows - warnings.length };
    }
    const item = p.items[p.index]!;
    const pad = compact ? 0 : 2;
    const hint = linesFor([item.hint ?? ''], rect.columns - pad * 2);
    const rows = Math.min(this.choiceRows(), Math.max(2, rect.rows - hint.length - (compact ? 0 : 2)));
    this.list(frame, { ...rect, rows }, p.items);
    if (this.filter && !this.filter.indices.length) return;
    const gap = compact ? 0 : rect.rows - rows >= 9 ? 2 : 1;
    const rest = { ...rect, y: rect.y + rows + gap, rows: rect.rows - rows - gap };
    const body = inset(rest, [0, pad]);
    const detail = item.detail ? linesFor([item.detail], body.columns) : [];
    const label = p.index === p.selected ? 'In draft' : 'Preview';
    const spacious = rest.rows >= hint.length + detail.length + 6 && !compact;
    const top = spacious ? 1 : 0;
    const start = compact ? 0 : spacious ? 3 : 1;
    const more = start + hint.length + top;
    const showDetail = more + detail.length <= rest.rows;
    paint(frame, { ...rest, rows: (showDetail ? more + detail.length : start + hint.length) + top }, S.panel);
    if (!compact) line(frame, body, top, `${label}  ·  ${item.label}`, panelAccent);
    hint.forEach((s, i) => line(frame, body, start + i, s, S.panel));
    if (showDetail) detail.forEach((s, i) => line(frame, body, more + i, s, S.panelMuted));
  }

  private choiceRows() {
    return this.filter ? 1 + Math.max(1, this.filter.indices.length) : this.page.items.length;
  }

  private panel(frame: Frame, rect: Rect, compact: boolean, wide: boolean, mono: boolean) {
    const p = this.page;
    const rawBody = p.blocks ?? p.lines;
    const showStatus = p.keyIndex === undefined && (
      p.kind === 'busy' || p.kind === 'menu' || p.kind === 'review'
      || p.kind === 'info' || p.kind === 'handoff' || p.kind === 'result'
    );
    const body: readonly BodyLine[] = showStatus && p.statusLines?.length
      ? [...p.statusLines, ...(rawBody.length ? [''] : []), ...rawBody]
      : rawBody;
    const title = p.kind === 'busy' && p.spinner ? `${mono ? '…' : '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[this.tick % 10]} ${p.title}`
      : compact && p.field !== undefined ? `${p.field + 1}  ${p.summary![p.field]!.label}` : p.title;
    const headings = linesFor([title], rect.columns);
    const active = this.filter && !this.filter.indices.length ? undefined : p.items[p.index];
    const target: string[] = [];
    if (p.kind === 'menu' && p.keyIndex === undefined && active) {
      if (widthOf(active.label) > rect.columns - 4) target.push(...linesFor([active.label], rect.columns));
      if (active.hint) target.push(...linesFor([active.hint], rect.columns));
    }
    const fieldRows = compact ? 1 : 3;
    const controls = p.kind === 'input' ? fieldRows : Math.min(this.choiceRows(), this.filter ? 3 : 2);
    const available = rect.rows - controls;
    const required = headings.length + target.length + Math.min(1, body.length);
    const paged = (p.kind === 'input' || (p.kind === 'menu' && p.keyIndex === undefined)) && required > available;
    let gap = headings.length + (compact || required >= available ? 0 : 1);
    if (paged) {
      gap = available;
      const lines = [...headings, ...this.bodyLines(body, rect.columns), ...target];
      if (!this.pager || this.pager.index !== p.index || this.pager.columns !== rect.columns || this.pager.rows !== available) {
        // A row number from the previous wrap could skip part of a newly widened target.
        this.pager = { index: p.index, columns: rect.columns, rows: available, current: 0, last: Math.ceil(lines.length / available) - 1 };
      }
      this.scrolling = false;
      const first = this.pager.current * available;
      for (let i = first; i < Math.min(first + available, lines.length); i++) {
        line(frame, rect, i - first, lines[i]!, i < headings.length ? S.heading : S.base);
      }
    } else {
      this.pager = undefined;
      headings.forEach((s, i) => line(frame, rect, i, s, S.heading));
    }
    let rest = { ...rect, y: rect.y + gap, rows: rect.rows - gap };
    if (p.draftView && (p.kind === 'edit' || p.kind === 'review') && frame.rect.rows >= 20) {
      const minBelow = p.kind === 'edit'
        ? Math.min(this.choiceRows(), 6) + Math.min(p.lines.length, 2) + 4
        : Math.max(6, p.items.length + 4);
      rest = drawDraftTopology(frame, rest, p.draftView, minBelow, mono);
    }
    if (p.keyIndex !== undefined) return this.connection(frame, rest, p.keyIndex);
    if (p.kind === 'edit') return this.editor(frame, rest, compact);
    if (p.kind === 'input' || p.kind === 'secret') {
      const field = { ...rest, rows: fieldRows };
      if (p.kind === 'secret') this.maskedField(frame, field, true);
      else {
        paint(frame, field, S.panel);
        Input.Root(frame, {
          id: `input${this.serial}`, label: p.title, value: this.input, placeholder: p.placeholder, style: S.panel, autoFocus: true,
          onFocus: () => this.focus(frame, false),
          onValueChange: (value) => {
            this.heldReturn = undefined;
            this.input = clean(value);
          },
        }, root => Input.Field(root, inset(field, [compact ? 0 : 1, 2])));
      }
      if (paged) return;
      const offset = field.rows + (rest.rows > field.rows + 1 ? 1 : 0);
      this.scroll(frame, { ...rest, y: rest.y + offset, rows: rest.rows - offset }, this.bodyLines(body, rest.columns));
      return;
    }
    if (paged) return this.list(frame, rest, p.items);
    const lead = p.kind === 'review' && !wide && p.summary ? [p.summary.map(s => s.tag).join(' · '), ''] : [];
    const copy = [...linesFor(lead, rest.columns), ...this.bodyLines(body, rest.columns)];
    if (!p.items.length) return this.scroll(frame, rest, copy);
    const room = rest.rows - target.length;
    const rows = Math.min(this.choiceRows(), Math.max(controls, room - (copy.length ? 3 : 0)));
    const space = compact || room <= rows + Math.min(copy.length, 1) || !copy.length && !target.length ? 0
      : room - rows - copy.length >= 4 ? 2 : 1;
    const description = Math.min(copy.length, room - rows - space);
    target.forEach((s, i) => line(frame, rest, description + i, s, S.muted));
    this.list(frame, { ...rest, y: rest.y + description + target.length + space, rows }, p.items);
    this.scroll(frame, { ...rest, rows: description }, copy);
  }

  private view(frame: Frame) {
    if (this.heldReturn) {
      if (frame.held(this.heldReturn)) frame.animate();
      else this.heldReturn = undefined;
    }
    const p = this.page;
    const { columns, rows } = frame.rect;
    this.overflow = false;
    frame.mouse = p.kind === 'edit' || p.kind === 'home' || p.kind === 'review';
    paint(frame, frame.rect, S.base);
    const modalInspector = Boolean(p.draftView && this.inspectorOpen && columns < INSPECTOR_INLINE_MIN_COLUMNS);
    if (tooSmall(frame.rect)) {
      this.pager = undefined;
      const revert = p.draftView?.dirty && !this.showNav && !this.scrolling && !this.filter;
      line(frame, frame.rect, 0, 'Resize to 40×12', S.heading);
      line(frame, frame.rect, 1, `Esc ${modalInspector ? 'Close' : revert ? 'Revert' : 'Back'}    Ctrl+C Exit`, S.muted);
      return;
    }
    if (p.kind === 'home') return this.home(frame);
    const mono = isMonoFrame(frame) || isMonoColor();
    const compact = rows < 18 || columns < 60;
    const wide = columns >= 80 && rows >= 20 && (p.section ? !mono : !!(p.summary || p.stack));
    const pad = compact ? 1 : columns >= 100 ? 4 : 2;
    const area = align(inset(frame.rect, [rows >= 26 ? 1 : 0, pad]), { width: 120, height: 38, horizontal: 'center', vertical: 'center' });
    const inlineInspector = p.draftView && this.inspectorOpen && !modalInspector;
    const status = !wide && p.notice ? 1 : 0;
    const [header, body, footer] = split(area, 'rows', [compact ? 1 : 2, -1, compact ? 1 + status : 2 + status]);
    const isProduction = p.environment === 'production';
    const name = `${compact ? '✦' : '✦  Straddle Wizard  / '} ${p.section ?? 'Build'} · ${isProduction ? 'PRODUCTION' : 'SANDBOX'}`;
    const context = wide ? p.notice ?? (p.summary ? 'Integration draft' : '') : p.project;
    const maxContext = Math.max(0, area.columns - widthOf(name) - 2);
    line(frame, header!, 0, pair(name, maxContext >= 6 ? truncate(context, maxContext) : '', area.columns), isProduction ? warn : accent);
    if (status) line(frame, footer!, footer!.rows - 2, p.notice!, warn);

    let workspace = body!;
    let inspectorPane: Rect | undefined;
    if (inlineInspector && p.draftView) {
      const inspectorW = Math.max(30, Math.min(44, Math.floor(body!.columns * 0.34)));
      const [left, divider, right] = split(body!, 'columns', [-1, 1, inspectorW]);
      workspace = { ...left!, columns: Math.max(0, left!.columns - 1) };
      inspectorPane = right!;
      for (let y = divider!.y; y < divider!.y + divider!.rows; y++) {
        text(frame, divider!.x, y, '│', { fg: PALETTE.hairline, bg: PALETTE.canvas }, divider!);
      }
    }

    const showRail = wide && (!inlineInspector || workspace.columns >= 76);
    let main = workspace;
    if (showRail) {
      const [rail, content] = split(workspace, 'columns', [{ percent: 34, min: 31 }, -1], columns >= 100 ? 5 : 3);
      this.sidebar(frame, rail!, mono);
      main = inset(content!, [rows >= 28 && !p.draftView ? 2 : 1, 0]);
    } else if (p.editable && p.summary) {
      if (this.showNav) {
        line(frame, main, 0, pair('Edit answers (1–6)', p.correct ? '0 Stack' : '', main.columns), accent);
        this.list(frame, { ...main, y: main.y + 1, rows: Math.max(1, main.rows - 1) }, p.summary, true);
        this.list(frame, { ...main, rows: 0 }, p.items);
      } else {
        // Keep both focus owners mounted when only one pane fits.
        this.list(frame, { ...main, rows: 0 }, p.summary, true);
      }
    }
    if (showRail || !this.showNav) this.panel(frame, main, compact, showRail, mono);
    if (inspectorPane && p.draftView) drawDraftInspectorPane(frame, inspectorPane, p.draftView, { mono });
    if (this.scrolling && !this.overflow) {
      this.scrolling = false;
      frame.focus(`${p.kind === 'input' ? 'input' : this.filter ? 'filter' : 'options'}${this.serial}`);
    }
    line(frame, area, area.rows - 1, modalInspector ? 'F7 / Esc Close' : this.shortcuts(area.columns), S.muted);
    this.focusCtrl.syncDialog(frame, modalInspector);
    if (modalInspector && p.draftView) {
      drawDraftInspectorModal(frame, body!.rows >= 6 ? body! : frame.rect, `inspector-dialog${this.serial}`, p.draftView, () => this.closeInspector(frame), { mono });
    }
  }
}
