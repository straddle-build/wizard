import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fields, type Item } from './integration-draft.ts';
import type { LiveStatusViewModel, ReadinessViewModel } from './journey-models.ts';
import type { PlanDecisionLog } from './plan-decisions.ts';
import type { WizardEnvironment } from './programs.ts';
import type { StopRecoveryViewModel } from './recovery.ts';
import type { RevisionImpact } from './revision.ts';
import { createPasteFramer, discardPending, type Input, type Output } from './terminal.ts';
import type { IntegrationModel, ProductSelection, TopologyUsage } from './tui-models.ts';
import { markdown, sanitize } from './tui.ts';
import type { WorkbenchHostOptions } from './workbench/types.ts';

export interface DraftViewState {
  readonly model: IntegrationModel;
  readonly products: ProductSelection;
  readonly usage: TopologyUsage | null;
  readonly impact: RevisionImpact;
  readonly planLog: PlanDecisionLog;
  readonly dirty: boolean;
}

export type BodyLine = string | { readonly markdown: string };

export interface HomePageState {
  draft: string;
  placeholder: string;
  agent?: string;
  environment?: WizardEnvironment;
  suggest: (draft: string) => { warning?: string; shortcuts?: string };
}

// A structured view of the page's own lines. A full terminal draws it instead; Numbered prints the lines.
export interface PageViews {
  readonly readinessView?: ReadinessViewModel;
  readonly liveStatusView?: LiveStatusViewModel;
  readonly stopRecoveryView?: StopRecoveryViewModel;
}

export interface Page extends PageViews {
  kind: 'home' | 'menu' | 'input' | 'secret' | 'edit' | 'review' | 'info' | 'busy' | 'handoff' | 'result';
  title: string;
  section?: string;
  environment?: WizardEnvironment;
  project: string;
  stack: string;
  lines: string[];
  blocks?: readonly BodyLine[];
  readonly statusLines?: readonly string[];
  items: Item[];
  index: number;
  selected?: number;
  summary?: Item[];
  field?: number;
  notice?: string;
  correct?: boolean;
  editable?: boolean;
  privacy?: boolean;
  detour?: boolean;
  home?: HomePageState;
  keyIndex?: number;
  askable?: boolean;
  placeholder?: string;
  spinner?: boolean;
  draftView?: DraftViewState;
}
export type View = Pick<Page, 'title' | 'kind'> & Partial<Page>;
export type Action = { kind: 'choose' | 'jump'; index: number } | { kind: 'back' | 'correct' | 'sandbox' | 'find' | 'agent' | 'privacy' | 'revert' }
  | { kind: 'help'; option?: number | 'all' } | { kind: 'input'; value: string };
export type PagePatch = Partial<Pick<Page, 'title' | 'lines' | 'blocks' | 'notice' | 'items'>>;
export interface Screen {
  show(page: Page, send: (action: Action) => void): void;
  runWorkbench?(opts: WorkbenchHostOptions): Promise<number>;
  update?(patch: PagePatch): void;
  promptIfIdle?(action: Action): boolean;
  // Drops keys typed before the next page, for a screen whose show reads at once.
  discardInput?(): Promise<void>;
  release(): void;
}

export function clean(value: string): string {
  return sanitize(value).replaceAll('\n', ' ');
}

export function searchable(page: Page) {
  return page.kind === 'edit' || (page.kind === 'menu' && page.keyIndex === undefined);
}

export function matchingItems(items: Item[], query: string) {
  const term = clean(query).trim().normalize().toLowerCase();
  const indices: number[] = [];
  items.forEach(({ label, hint }, index) => {
    if (!term || clean(label).normalize().toLowerCase().includes(term) ||
      (hint && clean(hint).normalize().toLowerCase().includes(term))) indices.push(index);
  });
  return indices;
}

export function formatBody(
  blocks: readonly BodyLine[],
  width: number,
  wrapLine?: (line: string, width: number) => string[],
): string[] {
  const room = Math.max(1, width);
  const indent = room >= 6 ? '  ' : '';
  const inner = Math.max(1, room - indent.length);
  const out: string[] = [];
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (!block) out.push('');
      else if (wrapLine) out.push(...wrapLine(clean(block), room));
      else out.push(sanitize(block));
    } else {
      const rendered = markdown({ width: inner, color: false }, block.markdown);
      for (const line of rendered.split('\n')) out.push(line ? indent + line : '');
    }
  }
  return out;
}

// Use readline for numbered input without the optional SDK. A paste can fill a text
// field, but must never supply an answer to a menu, another prompt or a running child.
export class Numbered implements Screen {
  private stop?: () => void;
  private refreshHome?: (items: Item[]) => void;
  private promptHome?: (action: Action) => boolean;
  private readonly streams: { stdin: Input; stdout: Output };

  constructor(streams: { stdin: Input; stdout: Output } = process) {
    this.streams = streams;
  }

  release() {
    this.stop?.();
    this.stop = undefined;
    this.refreshHome = undefined;
    this.promptHome = undefined;
  }

  update(patch: PagePatch) {
    if (patch.items) this.refreshHome?.(patch.items);
  }

  promptIfIdle(action: Action) {
    return this.promptHome?.(action) ?? false;
  }

  async discardInput() {
    this.release();
    await discardPending(this.streams.stdin);
  }

  show(page: Page, send: (action: Action) => void) {
    this.release();
    const { stdin, stdout } = this.streams;
    if (!stdin.readable || !stdin.setRawMode) return send({ kind: 'back' });
    const wasRaw = !!stdin.isRaw;
    stdin.setRawMode(true);
    const say = (line: string) => stdout.write(`${sanitize(line)}\n`);
    const short = (stdout.rows ?? 24) <= 18;
    say(`\n${page.title}`);
    if (page.home) {
      say(page.project);
      if (page.home.agent) say(page.home.agent);
    }
    const environment = page.home?.environment ?? page.environment;
    if (environment) say(environment === 'production'
      ? 'Environment: PRODUCTION (live account, read-only)'
      : 'Environment: SANDBOX');
    if (page.summary && page.kind !== 'info' && (!short || page.kind === 'review')) {
      page.summary.forEach((item, index) => say(`  ${page.editable ? `g${index + 1} ` : ''}${item.label}: ${item.tag}`));
    }
    if (page.statusLines?.length) {
      for (const status of page.statusLines) say(clean(status));
      if ((page.blocks ?? page.lines).length) say('');
    }
    const columns = stdout.columns ?? 0;
    formatBody(page.blocks ?? page.lines, Math.min(columns > 0 ? columns : 80, 100)).forEach(say);
    const filterable = page.kind === 'menu' && searchable(page);
    let matches: number[] | undefined;
    const showHints = !short || page.kind !== 'edit' || page.field === fields.indexOf('client') || page.field === fields.indexOf('sdk');
    const option = (item: Item, index: number) => {
      say(`  ${index + 1}) ${item.label}${item.tag ? ` (${item.tag})` : ''}${page.selected === index ? ' [in draft]' : ''}`);
      if (showHints && item.hint) say(`     ${item.hint}`);
    };
    page.items.forEach(option);
    if (filterable) say('/query Filter · / Clear');
    if (short && page.kind === 'edit') say(`Preview: ${page.items[page.index]!.label}`);
    if (page.notice) say(page.notice);
    const hidden = page.kind === 'secret';
    const keyMenu = page.keyIndex !== undefined;
    const canPrivacy = Boolean(page.privacy && !hidden && !keyMenu && !page.home && page.kind !== 'input' && page.kind !== 'info' && page.kind !== 'busy');
    const navHints: string[] = [];
    if (page.editable) {
      navHints.push('g1–g6 Change answer', 'g Draft');
      if (page.correct) navHints.push('g0 Language/framework');
    }
    if (canPrivacy) navHints.push('p Privacy');
    if (navHints.length) say(navHints.join(' · '));
    if (page.askable) say(`  ? Ask about these options${page.kind === 'edit' ? ' · ?2 Ask about option 2' : ''}`);
    if (page.kind === 'input' && page.placeholder) say(page.placeholder);
    if (page.kind === 'busy') say('Esc Back');
    const input = new PassThrough();
    const rl = createInterface({ input, output: hidden || keyMenu ? undefined : stdout, terminal: true, historySize: 0 });
    stdout.write('\x1b[?2004h');
    let masked = false;
    const maskSecret = () => {
      if (hidden && !masked) {
        stdout.write('********');
        masked = true;
      }
    };
    const framer = createPasteFramer(stdin, {
      maxPaste: hidden || keyMenu ? 4097 : undefined,
      onPaste: (pasted) => {
        if (page.kind === 'busy') return;
        maskSecret();
        if (page.keyIndex !== undefined) send({ kind: 'input', value: pasted });
        else if (page.kind === 'input' || page.home) rl.write(clean(pasted));
        else if (hidden) {
          rl.write(null, { ctrl: true, name: 'u' });
          rl.write(pasted.replace(/[\x00-\x1f\x7f]/g, ' '));
        }
      },
      onData: (value, alone) => {
        if (value === '\x03' && page.detour && !page.editable) return send({ kind: 'back' });
        if (value === '\x03') { this.release(); process.emit('SIGINT', 'SIGINT'); return; }
        if (value !== '\x1b') maskSecret();
        if (page.home && value === '\x0b') {
          page.home.draft = clean(rl.line);
          return send({ kind: 'find' });
        }
        if (page.home && value === '\x1b' && rl.line) {
          page.home.draft = '';
          rl.write(null, { ctrl: true, name: 'e' });
          rl.write(null, { ctrl: true, name: 'u' });
          return;
        }
        if (value === '\x1b' || (value === '\x04' && !rl.line)) { send({ kind: 'back' }); return; }
        if (page.kind === 'busy') return;
        if (value === '\r') {
          if (alone) input.write('\r');
          return;
        }
        if (value === '\n') return;
        if (/[\r\n]/.test(value)) {
          if (page.home || page.kind === 'input') {
            const text = clean(value.replace(/^[\r\n]+|[\r\n]+$/g, ''));
            if (text) rl.write(text);
          }
          return;
        }
        if (hidden && rl.line.length > 4096 && value.length > 1) return;
        input.write(value);
      },
    });
    let interacted = false;
    const receive = (chunk: Buffer | string) => {
      interacted = true;
      framer.push(chunk);
    };
    const end = () => send({ kind: 'back' });
    const onExit = () => this.release();
    const terminate = (signal: 'SIGTERM' | 'SIGHUP') => {
      this.release();
      if (!process.listenerCount(signal)) process.exit(signal === 'SIGHUP' ? 129 : 143);
    };
    const onTerm = () => terminate('SIGTERM');
    const onHup = () => terminate('SIGHUP');
    this.stop = () => {
      framer.dispose();
      stdin.off('data', receive);
      stdin.off('end', end);
      stdin.pause();
      rl.close();
      input.destroy();
      stdin.setRawMode?.(wasRaw);
      stdout.write('\x1b[?2004l');
      if (hidden) stdout.write('\n');
      process.off('exit', onExit);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    };
    const attach = () => {
      stdin.once('end', end);
      stdin.on('data', receive);
      stdin.resume();
    };
    process.once('exit', onExit);
    process.prependOnceListener('SIGTERM', onTerm);
    process.prependOnceListener('SIGHUP', onHup);
    if (page.kind === 'busy') { attach(); return; }
    const prompt = page.home ? 'Type a question or choose a number · 0 Exit: '
      : page.kind === 'input' ? '> ' : page.kind === 'info' ? 'Enter to return: ' : `Choose [${page.index + 1}] · 0 Back: `;
    if (hidden) stdout.write('Key (hidden) · Enter Continue · Esc Back: ');
    else if (keyMenu) stdout.write(prompt);
    else {
      rl.setPrompt(prompt);
      rl.prompt();
      if (page.home?.draft) rl.write(page.home.draft);
    }
    if (page.home) {
      const home = page.home;
      this.refreshHome = items => {
        page.items = items;
        stdout.write('\n');
        say(home.agent ?? '');
        rl.prompt(true);
      };
      this.promptHome = action => {
        if (interacted || rl.line || ('readableLength' in stdin && stdin.readableLength)) return false;
        send(action);
        return true;
      };
    }
    rl.on('line', (line) => {
      if (hidden) return send({ kind: 'input', value: line });
      const answer = line.trim();
      if (page.kind === 'input') return send({ kind: 'input', value: clean(answer) });
      if (answer === '0' || page.kind === 'info') return send({ kind: 'back' });
      if (page.home && !answer) { rl.prompt(); return; }
      if (filterable && answer.startsWith('/')) {
        matches = answer === '/' ? undefined : matchingItems(page.items, answer.slice(1));
        if (!matches) page.items.forEach(option);
        else if (!matches.length) say('No matches. Enter / to clear the filter.');
        else matches.forEach((index, i) => option(page.items[index]!, i));
        rl.setPrompt(matches ? `Choose${matches.length ? ' [1]' : ''} · 0 Back: ` : prompt);
        rl.prompt();
        return;
      }
      if (page.home && answer && !/^\d+$/.test(answer)) return send({ kind: 'input', value: clean(answer) });
      if (canPrivacy && answer.toLowerCase() === 'p') return send({ kind: 'privacy' });
      if (page.editable && answer.toLowerCase() === 's') return send({ kind: 'sandbox' });
      if (page.editable && answer === 'g') {
        page.summary!.forEach((item, index) => say(`  g${index + 1} ${item.label}: ${item.tag}`));
        rl.prompt();
        return;
      }
      if (page.editable && answer === 'g0' && page.correct) return send({ kind: 'correct' });
      if (page.editable && /^g[1-6]$/.test(answer)) return send({ kind: 'jump', index: Number(answer.slice(1)) - 1 });
      if (page.askable && /^\?\d*$/.test(answer)) {
        if (answer === '?') return send({ kind: 'help', option: 'all' });
        const option = Number(answer.slice(1)) - 1;
        if (page.kind === 'edit' && page.items[option]) return send({ kind: 'help', option });
      }
      const row = answer ? Number(answer) - 1 : matches ? 0 : page.index;
      const index = matches ? matches[row] : row;
      if (index !== undefined && page.items[index]) return send({ kind: 'choose', index });
      if (keyMenu) stdout.write(`\n${prompt}`);
      else rl.prompt();
    });
    attach();
  }
}
