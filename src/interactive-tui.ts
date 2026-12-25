import { homedir } from 'node:os';
import { inset, paint, text, truncate, widthOf, wrap, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import {
  buildOutcomesModel, checkQuickstartFolder, liveLookupPayload, LOOKUP_SCOPES, LOOKUP_TARGETS, MAX_ONE_LINE, outcomeMarkdown,
  planScopes, QUICKSTART_RECIPIENTS, quickstartTargets, RECENT_PAYMENTS, requiredChecksMarkdown, validateOwnWordsOutcome, validateQuickstartIdea,
  type LiveLookupIntegration, type LiveLookupPreview, type LiveLookupResult, type LiveLookupScopeInfo, type LiveLookupSubmitPayload,
  type OutcomesViewModel, type OutcomeSubmitPayload, type QuickstartDiscardModel, type QuickstartSubmitPayload, type QuickstartTarget,
  type QuickstartTargetId,
} from './interactive-models.ts';
import {
  choiceRows, createScreen, drawChoices, drawNotes, layoutNotes, letter, present, type DialogSpec, type Note,
} from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { confirmLines, inspectStart, slugFor, type DiscardCheck, type StartingPoint } from './quickstart.ts';
import type { Input, Output } from './terminal.ts';
import type { ApprovedPlanFile, ApprovedPlans, OutcomeCatalog, TestChoice } from './test-scenarios.ts';
import { isEnter } from './tui-app.ts';
import {
  INSPECTOR_INLINE_MIN_COLUMNS, StraddleButton, StraddleDialog, StraddleInput, StraddleListbox, StraddleMarkdown, StraddleRadioGroup, StraddleTable,
} from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

// ---------- One view, two hosts: a Workbench tab, or a full-screen command ----------

export interface ViewAction {
  readonly key: string;
  readonly run: () => void;
}

export interface InteractiveView<C> {
  readonly focusTarget: () => string;
  readonly render: (frame: Frame, rect: Rect, ctx: C) => void;
  readonly renderInspector?: (frame: Frame, rect: Rect, ctx: C) => void;
  // A text field has the focus, so letters are text and not shortcuts.
  readonly typing: () => boolean;
  readonly actions: (ctx: C) => readonly ViewAction[];
  readonly dialogOpen: () => boolean;
  readonly dialog?: (frame: Frame, ctx: C) => DialogSpec | undefined;
}

export function pressViewKey<C>(view: InteractiveView<C>, key: Key, ctx: C): boolean {
  if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
  const action = view.actions(ctx).find(item => item.key === key.text.toLowerCase());
  action?.run();
  return action !== undefined;
}

export function drawViewDialog<C>(frame: Frame, bounds: Rect, view: InteractiveView<C>, ctx: C, mono: boolean): void {
  const spec = view.dialog?.(frame, ctx);
  if (!spec) return;
  const { id, title, width, height, keys, render } = spec;
  StraddleDialog(frame, bounds, { id, title, open: true, mono, width, height, keys, renderContent: render });
}

// ---------- Fields: a label column, and rows that give way when the terminal is short ----------

const LABEL_COLUMNS = 12;
const LABELS_MIN_COLUMNS = 56;

interface Field {
  // An empty label lines up with the values above it when there is room.
  readonly label?: string;
  readonly rows: number;
  // The fewest rows it can live with. Fields with the lowest `yields` give way first.
  readonly min?: number;
  readonly yields?: number;
  // Goes straight to `min`, because part of it would read as cut off.
  readonly whole?: boolean;
  readonly gapAfter?: boolean;
  readonly draw: (rect: Rect) => void;
}

function drawFields(frame: Frame, rect: Rect, fields: readonly Field[], styles: StraddleStyles) {
  const rows = fields.map(field => field.rows);
  let spare = rect.rows - rows.reduce((sum, count) => sum + count, 0);
  const flexible = fields.map((field, index) => ({ index, field, min: field.min ?? field.rows })).sort((a, b) => (a.field.yields ?? 0) - (b.field.yields ?? 0));
  for (const { index, field, min } of flexible) {
    if (spare >= 0) break;
    const given = field.whole ? field.rows - min : Math.min(-spare, field.rows - min);
    rows[index]! -= given;
    spare += given;
  }
  // A big field that gave way can leave room for a smaller one that went before it.
  for (const { index, field } of flexible.reverse()) {
    const taken = field.rows - rows[index]!;
    if (taken <= Math.max(0, spare)) {
      rows[index] = field.rows;
      spare -= taken;
    }
  }
  let y = rect.y;
  fields.forEach(({ label, gapAfter, draw }, index) => {
    const area = { ...rect, y, rows: Math.min(rows[index]!, rect.y + rect.rows - y) };
    if (area.rows < 1) return;
    const indent = label || (label === '' && rect.columns >= LABELS_MIN_COLUMNS) ? LABEL_COLUMNS : 0;
    if (label) text(frame, area.x, area.y, truncate(label, LABEL_COLUMNS - 1), styles.label, area);
    draw({ ...area, x: area.x + indent, columns: area.columns - indent });
    y += area.rows;
    if (gapAfter && spare > 0) {
      y += 1;
      spare -= 1;
    }
  });
}

const focusIn = (frame: Frame | undefined, ids: readonly string[]) => ids.some(id => frame?.focused.startsWith(`${id}/`));

const valueColumns = (columns: number) => columns - (columns >= LABELS_MIN_COLUMNS ? LABEL_COLUMNS : 0);

function drawWrapped(frame: Frame, rect: Rect, value: string, style: StyleInput) {
  const lines = wrap(sanitizeOneLine(value), rect.columns);
  lines.slice(0, rect.rows).forEach((line, i) => {
    const cut = i === rect.rows - 1 && lines.length > rect.rows;
    text(frame, rect.x, rect.y + i, cut ? truncate(`${line}…`, rect.columns) : line, style, rect);
  });
}

// Shows the end of a path, where the new folder's name is.
function keepEnd(value: string, columns: number): string {
  const letters = [...value];
  let width = widthOf(value);
  if (width <= columns) return value;
  let from = 0;
  while (from < letters.length && width > columns - 1) width -= widthOf(letters[from++]!);
  return `…${letters.slice(from).join('')}`;
}

function problemField(frame: Frame, columns: number, problem: string | undefined, styles: StraddleStyles): Field[] {
  if (!problem) return [];
  const line = `× ${problem}`;
  return [{
    label: '', rows: wrap(line, valueColumns(columns)).length, min: 1, yields: 9, gapAfter: true,
    draw: area => drawWrapped(frame, area, line, styles.badge('danger', PALETTE.canvas)),
  }];
}

function productionField(frame: Frame, environment: WizardEnvironment, styles: StraddleStyles): Field[] {
  if (environment !== 'production') return [];
  return [{
    label: '', rows: 1, gapAfter: true,
    draw(area) {
      const full = 'Production is active. Starting asks to switch to Sandbox first.';
      text(frame, area.x, area.y, widthOf(full) <= area.columns ? full : 'Asks to switch to Sandbox first.', styles.badge('warning', PALETTE.canvas), area);
    },
  }];
}

// The buttons that fit, in order. Every one of them also has a key.
function drawButtons(
  frame: Frame, rect: Rect, mono: boolean, buttons: readonly { readonly id: string; readonly label: string; readonly primary?: boolean; readonly onPress: () => void }[],
): number {
  let x = rect.x;
  for (const button of buttons) {
    const columns = widthOf(button.label) + 4;
    if (x > rect.x && x + columns > rect.x + rect.columns) break;
    StraddleButton(frame, { ...rect, x, columns: Math.min(columns, rect.columns), rows: 1 }, { ...button, mono });
    x += columns + 1;
  }
  return x;
}

// ---------- Approval: what will happen, and a choice that starts on the safe answer ----------

interface Approval {
  readonly id: string;
  readonly title: string;
  readonly body: readonly Note[] | string;
  // The first option is the safe one and starts highlighted.
  readonly options: readonly string[];
  readonly onPick: (index: number) => void;
}

const DIALOG_COLUMNS = 84;
const dialogWidth = (frame: Frame, most: number) => Math.min(most, frame.rect.columns <= 48 ? frame.rect.columns : frame.rect.columns - 2);

function createApproval() {
  let asked: Approval | undefined;
  let index = 0;
  const close = () => { asked = undefined; };
  return {
    close,
    isOpen: () => asked !== undefined,
    ask(next: Approval) {
      asked = next;
      index = 0;
    },
    dialog(frame: Frame, mono: boolean): DialogSpec | undefined {
      if (!asked) return undefined;
      const { id, title, body, options, onPick } = asked;
      const styles = createStraddleStyles(mono);
      const width = dialogWidth(frame, DIALOG_COLUMNS);
      const bodyId = `${id}-body`;
      const draw = (area: Rect): number => {
        if (typeof body === 'string') return StraddleMarkdown(frame, area, { id: bodyId, label: title, source: body, surface: 'card', mono });
        const lines = layoutNotes(body, area.columns);
        if (area.rows > 0) drawNotes(frame, area, { id: bodyId, lines, styles, bg: PALETTE.card });
        return lines.length;
      };
      // The border and padding take four columns and two rows.
      const needed = draw({ x: 0, y: 0, columns: width - 4, rows: 0 });
      return {
        id, title, width, height: needed + options.length + 3,
        keys(key) {
          if (key.name !== 'escape') return false;
          if (key.event === 'press') close();
          return true;
        },
        render(inner) {
          const bodyRows = Math.max(0, Math.min(needed, inner.rows - options.length - 1));
          StraddleListbox(frame, { ...inner, y: inner.y + bodyRows + 1, rows: inner.rows - bodyRows - 1 }, {
            id: `${id}-choice`, label: title, value: '', highlighted: String(index), autoFocus: true, style: styles.panel,
            items: options.map((label, i) => ({ value: String(i), label })),
            onHighlight: value => { index = Number(value); },
            onValueChange: value => onPick(Number(value)),
          });
          if (bodyRows > 0) draw({ ...inner, rows: bodyRows });
          if (needed > bodyRows) text(frame, inner.x, inner.y + bodyRows, truncate('Tab, then ↑↓ to read it all', inner.columns), styles.panelMuted, inner);
        },
      };
    },
  };
}

// ---------- Quickstart ----------

export interface QuickstartViewContext {
  readonly mono: boolean;
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly home?: string;
  // Already inspected by the caller. Otherwise the view inspects `dir` when it opens.
  readonly start?: StartingPoint;
  readonly environment: WizardEnvironment;
  readonly agentLabel?: string;
  readonly intro?: readonly string[];
  readonly onStart: (payload: QuickstartSubmitPayload) => void;
}

const IDEA = 'quickstart-idea';
const RECIPIENT = 'quickstart-recipient';
const TARGET = 'quickstart-target';
const FOLDER = 'quickstart-folder';
const START = 'quickstart-start';
// Finding a free folder or branch asks Git, so it waits for a pause in the typing.
const SETTLE_MS = 150;

const QUICKSTART_CHECKS = 'Checks the current folder and Git status. Writes only where you choose.';

type Places = { readonly dir: string; readonly slug: string } & (
  | { readonly start: StartingPoint; readonly targets: readonly QuickstartTarget[]; readonly notes: readonly string[] }
  | { readonly start?: undefined; readonly problem: string }
);

export function createQuickstartView(): InteractiveView<QuickstartViewContext> {
  let idea = '';
  let recipient = 0;
  let targetId: QuickstartTargetId | undefined;
  let folder = '';
  let places: Places | undefined;
  let editedAt = 0;
  let ideaTried = false;
  let folderTried = false;
  let moved = false;
  let at: Frame | undefined;

  const homeOf = (ctx: QuickstartViewContext) => ctx.home ?? (ctx.env.HOME || homedir());
  const slugNow = () => {
    const check = validateQuickstartIdea(idea);
    return check.ok ? check.slug : slugFor('');
  };
  const chosen = () => places?.start && (places.targets.find(({ id }) => id === targetId) ?? places.targets[0]);

  function look(ctx: QuickstartViewContext, slug: string) {
    const { dir } = ctx;
    try {
      const start = places?.start && places.dir === dir ? places.start : ctx.start ?? inspectStart(dir, ctx.env);
      places = { dir, slug, start, ...quickstartTargets(start, slug, homeOf(ctx), ctx.env) };
    } catch (error) {
      places = { dir, slug, problem: `Cannot check ${dir}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  const nextRecipient = () => { recipient = (recipient + 1) % QUICKSTART_RECIPIENTS.length; };

  function start(ctx: QuickstartViewContext) {
    ideaTried = true;
    folderTried = true;
    const check = validateQuickstartIdea(idea);
    if (!check.ok) {
      at?.focus(IDEA);
      return;
    }
    // The folder or branch can change while the form is open, so what starts is always what was shown.
    const shown = places?.slug === check.slug ? chosen() : undefined;
    places = undefined;
    look(ctx, check.slug);
    const target = chosen();
    if (!places || !target || !(places as Places).start) return;
    moved = shown !== undefined && JSON.stringify(shown) !== JSON.stringify(target);
    if (moved) {
      at?.focus(TARGET);
      return;
    }
    const typed = target.destination ? undefined : checkQuickstartFolder(folder, (places as Places).start!, homeOf(ctx));
    if (typed && !typed.ok) {
      at?.focus(FOLDER);
      return;
    }
    const destination = typed?.destination ?? target.destination!;
    const { value } = QUICKSTART_RECIPIENTS[recipient]!;
    ideaTried = false;
    folderTried = false;
    ctx.onStart({ idea: check.idea, ...(value === 'agent' ? {} : { whoGetsPaid: value }), destination });
  }

  return {
    focusTarget: () => IDEA,
    typing: () => focusIn(at, [IDEA, FOLDER]),
    dialogOpen: () => false,
    actions: ctx => [{ key: 'w', run: nextRecipient }, { key: 'l', run: () => start(ctx) }],

    render(frame, rect, ctx) {
      at = frame;
      const { mono } = ctx;
      const styles = createStraddleStyles(mono);
      const check = validateQuickstartIdea(idea);
      const slug = slugNow();
      const typing = focusIn(frame, [IDEA]) && frame.time - editedAt < SETTLE_MS;
      if (!places || places.dir !== ctx.dir || (places.slug !== slug && !typing)) look(ctx, slug);
      else if (places.slug !== slug) frame.animate();

      const target = chosen();
      const typed = places?.start && target && !target.destination ? checkQuickstartFolder(folder, places.start, homeOf(ctx)) : undefined;
      const ideaProblem = !check.ok && (idea.trim() || ideaTried) ? check.reason : undefined;
      const folderProblem = typed && !typed.ok && (folder.trim() || folderTried) ? typed.reason : undefined;
      const length = idea.replace(/\s+/g, ' ').trim().length;
      const heading = ctx.intro ? undefined : 'Try an isolated Quickstart example';
      const intro = (ctx.intro?.slice(0, 2) ?? [QUICKSTART_CHECKS]).flatMap(line => wrap(sanitizeOneLine(line), rect.columns - 1));
      const columns = valueColumns(rect.columns);

      const path = target?.destination?.mode === 'new-branch' ? target.destination.branchDir
        : target?.destination?.mode === 'new-folder' ? target.destination.path : places?.dir ?? '';
      const detail = target ? [target.detail, ...(places?.start ? places.notes : [])].join(' ') : '';
      const detailRows = wrap(sanitizeOneLine(detail), columns).length;

      drawFields(frame, rect, [
        {
          rows: intro.length + (heading ? 1 : 0), min: 0, whole: true, gapAfter: true,
          draw: area => {
            if (heading) text(frame, area.x, area.y, heading, styles.heading, area);
            intro.forEach((line, i) => text(frame, area.x, area.y + i + (heading ? 1 : 0), line, styles.muted, area));
          },
        },
        {
          label: 'Idea', rows: 1,
          draw: area => StraddleInput(frame, area, {
            id: IDEA, label: 'Idea', value: idea, mono, autoFocus: true, error: ideaProblem,
            placeholder: 'a tutoring marketplace that pays tutors',
            onValueChange: value => {
              idea = sanitizeOneLine(value);
              editedAt = frame.time;
              moved = false;
            },
            onSubmit: () => {
              ideaTried = true;
              if (validateQuickstartIdea(idea).ok) frame.focus(TARGET);
            },
          }),
        },
        ...(ideaProblem ? problemField(frame, rect.columns, ideaProblem, styles) : [{
          label: '', rows: 1, min: 0, yields: 1, gapAfter: true,
          draw: (area: Rect) => { text(frame, area.x, area.y, `${length}/${MAX_ONE_LINE}`, styles.label, area); },
        }]),
        {
          label: 'Recipient', rows: 1, gapAfter: true,
          draw: area => { drawButtons(frame, area, mono, [{ id: RECIPIENT, label: `W ${QUICKSTART_RECIPIENTS[recipient]!.label}`, onPress: nextRecipient }]); },
        },
        ...(places?.start && target ? [
          {
            label: 'Target', rows: places.targets.length, min: 1, yields: 3,
            draw: (area: Rect) => StraddleRadioGroup(frame, area, {
              id: TARGET, label: 'Target', value: target.id, highlighted: target.id, style: styles.base,
              items: (places?.start ? places.targets : []).map(({ id, label }) => ({ value: id, label })),
              onValueChange: (value, { key }) => {
                targetId = value as QuickstartTargetId;
                moved = false;
                if (isEnter(key)) frame.focus(targetId === 'other' ? FOLDER : START);
              },
            }),
          },
          ...(target.destination ? [] : [{
            label: 'Folder', rows: 1,
            draw: (area: Rect) => StraddleInput(frame, area, {
              id: FOLDER, label: 'Folder', value: folder, mono, error: folderProblem, placeholder: '../my-example',
              onValueChange: value => { folder = sanitizeOneLine(value); },
              onSubmit: () => {
                folderTried = true;
                if (checkQuickstartFolder(folder, places!.start!, homeOf(ctx)).ok) frame.focus(START);
              },
            }),
          }]),
          ...(folderProblem || moved
            ? problemField(frame, rect.columns, folderProblem ?? 'The target changed while this form was open. Check it, then start again.', styles)
            : [{
              label: '', rows: detailRows, min: ideaProblem ? 0 : 1, yields: 2, whole: true, gapAfter: true,
              draw: (area: Rect) => {
                if (typed?.ok) text(frame, area.x, area.y, keepEnd(`Creates ${typed.destination.mode === 'new-folder' ? typed.destination.path : ''}`, area.columns), styles.muted, area);
                else if (area.rows >= detailRows || !target.destination) drawWrapped(frame, area, detail, styles.muted);
                else text(frame, area.x, area.y, keepEnd(path, area.columns), styles.muted, area);
              },
            }]),
        ] : problemField(frame, rect.columns, places && !places.start ? places.problem : undefined, styles)),
        ...productionField(frame, ctx.environment, styles),
        {
          label: '', rows: 1,
          draw: area => {
            const x = drawButtons(frame, area, mono, [{ id: START, label: 'L Start Quickstart', primary: true, onPress: () => start(ctx) }]);
            const agent = ctx.agentLabel ? `with ${sanitizeOneLine(ctx.agentLabel)}` : '';
            if (x + 1 + widthOf(agent) <= area.x + area.columns) text(frame, x + 1, area.y, agent, styles.label, area);
          },
        },
      ], styles);
    },

    renderInspector(frame, rect, ctx) {
      const target = chosen();
      const typed = places?.start && target && !target.destination ? checkQuickstartFolder(folder, places.start, homeOf(ctx)) : undefined;
      const destination = target?.destination ?? (typed?.ok ? typed.destination : undefined);
      const writes = places?.start && destination ? confirmLines(destination, places.start) : ['Choose where Quickstart writes.'];
      const notes: Note[] = [
        { text: 'WRITES', tone: 'paper' }, ...writes.map(line => ({ text: line })), { text: '' },
        { text: 'BEFORE IT STARTS', tone: 'paper' },
        { text: 'Confirms the destination before writing the example. Runs in Sandbox only.' },
        ...(ctx.intro?.length ? [{ text: '' }, { text: 'ABOUT', tone: 'paper' } as const, ...ctx.intro.slice(2).map(line => ({ text: line }))] : []),
      ];
      const styles = createStraddleStyles(ctx.mono);
      drawNotes(frame, rect, { id: 'quickstart-inspector', lines: layoutNotes(notes, rect.columns), styles, bg: PALETTE.card });
    },
  };
}

// ---------- Live Lookup ----------

export interface LiveLookupViewContext {
  readonly mono: boolean;
  // For a host whose title does not already say what this is.
  readonly heading?: string;
  // Left out when nothing has settled it yet, so the form asks.
  readonly environment?: WizardEnvironment;
  readonly scope?: LiveLookupScopeInfo;
  readonly target?: LiveLookupSubmitPayload['target'];
  readonly accountId?: string;
  readonly preview?: (payload: LiveLookupSubmitPayload) => LiveLookupPreview;
  // Reads in place and shows the result. Without it, `onSubmit` gets the approved read.
  readonly execute?: (payload: LiveLookupSubmitPayload) => Promise<LiveLookupResult>;
  readonly openDashboard?: (url: string) => void;
  readonly onSubmit: (payload: LiveLookupSubmitPayload) => void;
  readonly onCancel?: () => void;
}

const LOOKUP_ENV = 'lookup-environment';
const LOOKUP_TARGET = 'lookup-target';
const LOOKUP_ID = 'lookup-id';
const LOOKUP_SCOPE = 'lookup-scope';
const LOOKUP_ACCOUNT = 'lookup-account';
const LOOKUP_PREVIEW = 'lookup-preview';

const environmentLabel = (environment: WizardEnvironment) => environment === 'production' ? 'Production' : 'Sandbox';

export function createLiveLookupView(): InteractiveView<LiveLookupViewContext> {
  let environment: WizardEnvironment = 'sandbox';
  let kind: LiveLookupSubmitPayload['target']['kind'] = 'payments';
  let id = '';
  let picked: LiveLookupIntegration | undefined;
  let account: string | undefined;
  let problem: string | undefined;
  let opened = false;
  let arrived = false;
  let phase: { readonly kind: 'form' } | { readonly kind: 'reading' } | { readonly kind: 'result'; readonly result: LiveLookupResult } = { kind: 'form' };
  let at: Frame | undefined;
  const approval = createApproval();

  const environmentOf = (ctx: LiveLookupViewContext) => ctx.environment ?? environment;
  const scopesFor = (ctx: LiveLookupViewContext) => LOOKUP_SCOPES.filter(({ value }) => ctx.accountId === undefined || value !== 'direct');
  const scopeOf = (ctx: LiveLookupViewContext) => ctx.scope?.integrationType ?? picked ?? scopesFor(ctx)[0]!.value;
  const accountOf = (ctx: LiveLookupViewContext) =>
    ctx.accountId ?? (scopeOf(ctx) === 'direct' ? '' : account ?? ctx.scope?.currentAccount ?? '');

  function read(ctx: LiveLookupViewContext, payload: LiveLookupSubmitPayload) {
    approval.close();
    if (!ctx.execute) {
      ctx.onSubmit(payload);
      return;
    }
    const show = (result: LiveLookupResult) => {
      phase = { kind: 'result', result };
      arrived = true;
      at?.redraw();
    };
    phase = { kind: 'reading' };
    ctx.execute(payload).then(show, error => show({ code: 1, lines: [error instanceof Error ? error.message : String(error)] }));
  }

  function preview(ctx: LiveLookupViewContext) {
    problem = ctx.scope?.error;
    if (problem) return;
    const draft = liveLookupPayload({
      environment: environmentOf(ctx), integrationType: scopeOf(ctx), accountId: accountOf(ctx),
      target: ctx.target ?? (kind === 'payments' ? { kind, limit: RECENT_PAYMENTS } : { kind, id }),
    });
    if (!draft.ok) {
      problem = draft.reason;
      at?.focus(draft.field === 'id' ? LOOKUP_ID : LOOKUP_ACCOUNT);
      return;
    }
    const { payload } = draft;
    if (!ctx.preview) {
      ctx.onSubmit(payload);
      return;
    }
    const checked = ctx.preview(payload);
    if (!checked.ok) {
      problem = checked.message;
      return;
    }
    const where = environmentLabel(payload.environment);
    approval.ask({
      id: 'lookup-approval', title: `Preview ${where} payment read`,
      body: checked.lines.map(line => ({ text: line, tone: line.startsWith('Command:') ? 'paper' : 'body' })),
      options: ['Cancel', `Read once in ${where}`],
      onPick(index) {
        if (index === 1) read(ctx, payload);
        else {
          approval.close();
          ctx.onCancel?.();
        }
      },
    });
  }

  function reset() {
    phase = { kind: 'form' };
    problem = undefined;
  }

  function drawResult(frame: Frame, rect: Rect, ctx: LiveLookupViewContext, { code, lines, dashboardUrl }: LiveLookupResult, styles: StraddleStyles) {
    const ok = code === 0;
    text(frame, rect.x, rect.y, truncate(ok ? '✓ Masked result' : '× The read did not finish', rect.columns), styles.badge(ok ? 'success' : 'danger', PALETTE.canvas), rect);
    const gap = rect.rows >= 10 ? 1 : 0;
    const area = { ...rect, y: rect.y + 1 + gap, rows: Math.max(1, rect.rows - 2 - gap * 2) };
    const notes = layoutNotes(lines.map(line => ({ text: line })), area.columns);
    drawNotes(frame, area, { id: 'lookup-result', lines: notes, styles, bg: PALETTE.canvas });
    drawButtons(frame, { ...rect, y: rect.y + rect.rows - 1, rows: 1 }, ctx.mono, [
      ...(dashboardUrl && ctx.openDashboard ? [{ id: 'lookup-open', label: 'O Open in Dashboard', primary: true, onPress: () => ctx.openDashboard!(dashboardUrl) }] : []),
      { id: 'lookup-again', label: 'N New lookup', onPress: reset },
    ]);
    // The form that had the focus is gone.
    if (arrived) frame.focus(notes.length > area.rows ? 'lookup-result' : dashboardUrl && ctx.openDashboard ? 'lookup-open' : 'lookup-again');
    arrived = false;
  }

  return {
    focusTarget: () => phase.kind === 'form' ? LOOKUP_TARGET : 'lookup-result',
    typing: () => focusIn(at, [LOOKUP_ID, LOOKUP_ACCOUNT]),
    dialogOpen: approval.isOpen,
    dialog: (frame, ctx) => approval.dialog(frame, ctx.mono),
    actions(ctx) {
      if (phase.kind === 'form') return [{ key: 'l', run: () => preview(ctx) }];
      if (phase.kind === 'reading') return [];
      const { dashboardUrl } = phase.result;
      return [
        ...(dashboardUrl && ctx.openDashboard ? [{ key: 'o', run: () => ctx.openDashboard!(dashboardUrl) }] : []),
        { key: 'n', run: reset },
      ];
    },

    render(frame, rect, ctx) {
      at = frame;
      const { mono } = ctx;
      const styles = createStraddleStyles(mono);
      if (phase.kind === 'reading') {
        text(frame, rect.x, rect.y, truncate(`Reading once in ${environmentLabel(environmentOf(ctx))}…`, rect.columns), styles.badge('wizard', PALETTE.canvas), rect);
        return;
      }
      if (phase.kind === 'result') {
        drawResult(frame, rect, ctx, phase.result, styles);
        return;
      }

      const scope = scopeOf(ctx);
      const scopes = scopesFor(ctx);
      const target = ctx.target;
      const targetKind = target?.kind ?? kind;
      // Everything came with the command, so the preview is the first thing to answer.
      const settled = ctx.environment && target && ctx.scope?.integrationType && (scope === 'direct' || ctx.accountId);
      if (settled && !opened) {
        opened = true;
        preview(ctx);
      }

      const radio = (area: Rect, radioId: string, label: string, value: string, items: readonly { readonly value: string; readonly label: string }[], next: (value: string) => void, after: () => void) =>
        StraddleRadioGroup(frame, area, {
          id: radioId, label, value, highlighted: value, items, style: styles.base, autoFocus: radioId === LOOKUP_TARGET,
          onValueChange: (chosen, { key }) => {
            next(chosen);
            problem = undefined;
            if (isEnter(key)) after();
          },
        });
      const input = (area: Rect, inputId: string, label: string, value: string, placeholder: string, next: (value: string) => void) =>
        StraddleInput(frame, area, {
          id: inputId, label, value, placeholder, mono,
          onValueChange: typed => {
            next(sanitizeOneLine(typed));
            problem = undefined;
          },
          onSubmit: () => preview(ctx),
        });
      const fixed = (label: string, value: string): Field => ({
        label, rows: 1, min: 0, yields: 1, gapAfter: true,
        draw: area => { text(frame, area.x, area.y, truncate(sanitizeOneLine(value), area.columns), styles.base, area); },
      });

      const asksAccount = scope !== 'direct' && ctx.accountId === undefined;
      const afterTarget = () => targetKind !== 'payments' ? frame.focus(LOOKUP_ID)
        : ctx.scope?.integrationType || ctx.scope?.error ? (asksAccount ? frame.focus(LOOKUP_ACCOUNT) : preview(ctx)) : frame.focus(LOOKUP_SCOPE);
      const shownProblem = problem ?? ctx.scope?.error;

      drawFields(frame, rect, [
        ...(ctx.heading ? [{
          rows: 1, min: 0, gapAfter: true,
          draw: (area: Rect) => { text(frame, area.x, area.y, truncate(ctx.heading!, area.columns), styles.heading, area); },
        }] : []),
        ...(ctx.environment ? [] : [{
          label: 'Environment', rows: 2, min: 1, yields: 3, gapAfter: true,
          draw: (area: Rect) => radio(area, LOOKUP_ENV, 'Environment', environment, [
            { value: 'sandbox', label: 'Sandbox' }, { value: 'production', label: 'Production (read-only)' },
          ], value => { environment = value as WizardEnvironment; }, () => frame.focus(LOOKUP_TARGET)),
        }]),
        target ? fixed('Read', target.kind === 'payments' ? `Recent ${target.limit} payments` : `${target.kind} ${target.id}`) : {
          label: 'Read', rows: LOOKUP_TARGETS.length, min: 1, yields: 4, gapAfter: kind === 'payments',
          draw: (area: Rect) => radio(area, LOOKUP_TARGET, 'Read', kind, LOOKUP_TARGETS, value => { kind = value as typeof kind; }, afterTarget),
        },
        ...(target || kind === 'payments' ? [] : [{
          label: kind === 'charge' ? 'Charge ID' : 'Payout ID', rows: 1, gapAfter: true,
          draw: (area: Rect) => input(area, LOOKUP_ID, `${kind} ID`, id, `Paste the ${kind} ID`, value => { id = value; }),
        }]),
        ...(ctx.scope?.integrationType ? [fixed('Scope', LOOKUP_SCOPES.find(({ value }) => value === scope)!.label)]
          : ctx.scope?.error ? [] : [{
            label: 'Scope', rows: scopes.length, min: 1, yields: 2, gapAfter: true,
            draw: (area: Rect) => radio(area, LOOKUP_SCOPE, 'Scope', scope, scopes, value => { picked = value as LiveLookupIntegration; },
              () => scopeOf(ctx) !== 'direct' && ctx.accountId === undefined ? frame.focus(LOOKUP_ACCOUNT) : preview(ctx)),
          }]),
        ...(asksAccount && !ctx.scope?.error ? [{
          label: 'Account ID', rows: 1, gapAfter: true,
          draw: (area: Rect) => input(area, LOOKUP_ACCOUNT, 'Embedded account ID', accountOf(ctx), 'The embedded account to read', value => { account = value; }),
        }] : []),
        ...problemField(frame, rect.columns, shownProblem, styles),
        {
          label: '', rows: 1,
          draw: area => { drawButtons(frame, area, mono, [{ id: LOOKUP_PREVIEW, label: 'L Preview read', primary: true, onPress: () => preview(ctx) }]); },
        },
      ], styles);
    },
  };
}

// ---------- Outcomes ----------

export interface OutcomesViewContext {
  readonly mono: boolean;
  readonly environment: WizardEnvironment;
  // Left out until a project is inspected.
  readonly plans?: ApprovedPlans;
  readonly catalog?: OutcomeCatalog;
  readonly initialPlanFile?: ApprovedPlanFile;
  readonly inspectorOpen?: boolean;
  // Sandbox-only work asks to leave Production first.
  readonly requireSandbox?: (proceed: () => void) => void;
  readonly onBlocked?: (reason: string) => void;
  // Without a payload, the host runs its own guided Test.
  readonly onSubmit: (payload?: OutcomeSubmitPayload) => void;
}

const OUTCOMES = 'outcomes-table';
const OWN_WORDS = 'outcomes-own-words';
const PLAN = 'outcomes-plan';
const WORDS_MIN_COLUMNS = 30;
const plainCell = (value: string) => value.replaceAll('`', '');

export function createOutcomesView(): InteractiveView<OutcomesViewContext> {
  let planFile: ApprovedPlanFile | undefined;
  let highlighted: string | undefined;
  let words = '';
  let writing = false;
  let tried = false;
  let built: { readonly plans?: ApprovedPlans; readonly catalog?: OutcomeCatalog; readonly file?: ApprovedPlanFile; readonly model: OutcomesViewModel } | undefined;
  const approval = createApproval();

  function modelOf({ environment, plans, catalog, initialPlanFile }: OutcomesViewContext): OutcomesViewModel {
    const file = planFile ?? initialPlanFile;
    if (built && built.plans === plans && built.catalog === catalog && built.file === file && built.model.environment === environment) return built.model;
    const model = buildOutcomesModel({
      environment, planFile: file, plans: plans ?? { kind: 'none' },
      catalog: catalog ?? { kind: 'unavailable', reason: 'The outcome recipes come with the Straddle skills. Launching downloads them.' },
    });
    built = { plans, catalog, file, model };
    return model;
  }

  const entryOf = (model: OutcomesViewModel) => model.entries.find(({ id }) => id === highlighted) ?? model.entries[0];
  const blockedBy = (ctx: OutcomesViewContext) => ctx.plans === undefined
    ? 'Inspect a project to find its approved plan.'
    : ctx.plans.kind === 'none' ? 'No approved plan yet. Approve an integration or migration plan to try these.' : undefined;

  // Runs `next` with the approved plan, once the session is in Sandbox.
  function withPlan(ctx: OutcomesViewContext, next: (file: ApprovedPlanFile) => void) {
    const file = modelOf(ctx).selectedPlanFile;
    if (!file) {
      ctx.onBlocked?.(ctx.plans ? 'Approve an integration or migration plan first' : 'Inspect a project first (F2)');
      return;
    }
    if (ctx.requireSandbox) ctx.requireSandbox(() => next(file));
    else next(file);
  }

  function submit(ctx: OutcomesViewContext, payload: OutcomeSubmitPayload) {
    approval.close();
    writing = false;
    ctx.onSubmit(payload);
  }

  function tryOutcome(ctx: OutcomesViewContext) {
    const entry = entryOf(modelOf(ctx));
    if (!entry) return;
    withPlan(ctx, file => {
      const choice: TestChoice = { kind: 'catalog', entry };
      approval.ask({
        id: 'outcomes-approval', title: 'Try this outcome?',
        body: outcomeMarkdown(choice),
        options: ['Cancel', 'Start experiment'],
        onPick: index => index === 1 ? submit(ctx, { kind: 'experiment', planFile: file, choice }) : approval.close(),
      });
    });
  }

  function runRequired(ctx: OutcomesViewContext) {
    withPlan(ctx, file => approval.ask({
      id: 'outcomes-approval', title: 'Run the required checks?', body: `From \`${file}\`\n\n${requiredChecksMarkdown(file, modelOf(ctx).requiredChecks)}`,
      options: ['Cancel', 'Run required checks'],
      onPick: index => index === 1 ? submit(ctx, { kind: 'required', planFile: file }) : approval.close(),
    }));
  }

  function write(ctx: OutcomesViewContext) {
    withPlan(ctx, () => {
      writing = true;
      tried = false;
    });
  }

  function nextPlan(ctx: OutcomesViewContext) {
    const files = planScopes(modelOf(ctx).plans).map(({ file }) => file);
    planFile = files[(files.indexOf(modelOf(ctx).selectedPlanFile!) + 1) % files.length];
  }

  function ownWordsDialog(frame: Frame, ctx: OutcomesViewContext): DialogSpec {
    const { mono } = ctx;
    const styles = createStraddleStyles(mono);
    const width = dialogWidth(frame, DIALOG_COLUMNS);
    const check = validateOwnWordsOutcome(words);
    const problem = !check.ok && (words.trim() || tried) ? `× ${check.reason}` : undefined;
    const source = outcomeMarkdown({ kind: 'own-words', text: words });
    const body = (area: Rect) => StraddleMarkdown(frame, area, { id: `${OWN_WORDS}-body`, label: 'What to expect', source, surface: 'card', mono });
    const status = problem ? wrap(problem, width - 4) : [`${words.replace(/\s+/g, ' ').trim().length}/${MAX_ONE_LINE}`];
    const needed = body({ x: 0, y: 0, columns: width - 4, rows: 0 });
    return {
      id: `${OWN_WORDS}-dialog`, title: 'Describe another outcome', width, height: needed + status.length + 6,
      keys(key) {
        if (key.name !== 'escape') return false;
        if (key.event === 'press') writing = false;
        return true;
      },
      render(inner) {
        StraddleInput(frame, { ...inner, rows: 1 }, {
          id: OWN_WORDS, label: 'Outcome', value: words, mono, autoFocus: true, error: problem, placeholder: 'the payment fails after I ship',
          onValueChange: value => { words = sanitizeOneLine(value); },
          onSubmit: () => {
            tried = true;
            const valid = validateOwnWordsOutcome(words);
            if (valid.ok) withPlan(ctx, file => submit(ctx, { kind: 'experiment', planFile: file, choice: { kind: 'own-words', text: valid.text } }));
          },
        });
        status.forEach((line, i) => text(frame, inner.x, inner.y + 1 + i, truncate(line, inner.columns), problem ? styles.badge('danger', PALETTE.card) : styles.panelMuted, inner));
        const top = 2 + status.length;
        const rows = inner.rows - top - 2;
        if (rows > 0) body({ ...inner, y: inner.y + top, rows });
        text(frame, inner.x, inner.y + inner.rows - 1, truncate('Enter Start experiment   Esc Cancel', inner.columns), styles.panelMuted, inner);
      },
    };
  }

  return {
    focusTarget: () => OUTCOMES,
    // Your own words are typed in a dialog, which keeps every key.
    typing: () => false,
    dialogOpen: () => writing || approval.isOpen(),
    dialog: (frame, ctx) => writing ? ownWordsDialog(frame, ctx) : approval.dialog(frame, ctx.mono),
    actions(ctx) {
      const model = modelOf(ctx);
      if (!model.entries.length) return [{ key: 'l', run: () => ctx.onSubmit(model.selectedPlanFile ? { kind: 'required', planFile: model.selectedPlanFile } : undefined) }];
      return [
        { key: 'l', run: () => tryOutcome(ctx) }, { key: 'r', run: () => runRequired(ctx) }, { key: 'w', run: () => write(ctx) },
        ...(model.plans.kind === 'both' ? [{ key: 't', run: () => nextPlan(ctx) }] : []),
      ];
    },

    render(frame, rect, ctx) {
      const { mono } = ctx;
      const styles = createStraddleStyles(mono);
      const model = modelOf(ctx);
      const { entries, selectedPlanFile, requiredChecks: checks } = model;
      const blocked = blockedBy(ctx);
      const production = productionField(frame, ctx.environment, styles);

      if (!entries.length) {
        const reason = model.catalog.kind === 'unavailable' ? model.catalog.reason : '';
        drawFields(frame, rect, [
          { rows: 1, draw: area => { text(frame, area.x, area.y, truncate('Sandbox verification and payment outcomes', area.columns), styles.heading, area); } },
          { rows: wrap(sanitizeOneLine(reason), rect.columns).length, min: 1, gapAfter: true, draw: area => drawWrapped(frame, area, reason, styles.muted) },
          ...production,
          {
            rows: 1,
            draw: area => {
              drawButtons(frame, area, mono, [{
                id: OUTCOMES, label: 'L Launch Sandbox Test', primary: true,
                onPress: () => ctx.onSubmit(selectedPlanFile ? { kind: 'required', planFile: selectedPlanFile } : undefined),
              }]);
            },
          },
        ], styles);
        return;
      }

      const entry = entryOf(model)!;
      const createWith = entries.reduce((most, item) => Math.max(most, widthOf(plainCell(item.createWith))), 0);
      // Both columns only while the developer's words stay readable. The details always name the recipe.
      const words = rect.columns - createWith - 3;
      const wide = words >= WORDS_MIN_COLUMNS;
      const checkCount = `${checks.length} required ${checks.length === 1 ? 'check' : 'checks'}`;
      const detail = { id: 'outcomes-detail', label: 'Outcome', source: outcomeMarkdown({ kind: 'catalog', entry }), mono };
      const detailRows = ctx.inspectorOpen ? 0 : StraddleMarkdown(frame, { ...rect, rows: 0 }, detail);
      const plan = planScopes(model.plans);
      drawFields(frame, rect, [
        ...production,
        blocked ? {
          rows: wrap(blocked, rect.columns).length, min: 1, yields: 2, gapAfter: true,
          draw: (area: Rect) => drawWrapped(frame, area, blocked, styles.badge('warning', PALETTE.canvas)),
        } : {
          label: 'Plan', rows: 1, min: 0, yields: 3, gapAfter: true,
          draw: (area: Rect) => {
            const position = plan.length > 1 ? `${plan.findIndex(({ file }) => file === selectedPlanFile) + 1} of ${plan.length} · ` : '';
            const count = `${position}${checks.length ? checkCount : 'no Verification table'}`;
            const x = plan.length > 1
              ? drawButtons(frame, area, mono, [{ id: PLAN, label: `T ${selectedPlanFile}`, onPress: () => nextPlan(ctx) }]) + 1
              : text(frame, area.x, area.y, selectedPlanFile!, styles.base, area) + 2;
            if (area.x + area.columns - x > 8) text(frame, x, area.y, truncate(count, area.x + area.columns - x), styles.label, area);
          },
        },
        {
          rows: entries.length + 1, min: 3, yields: 4, gapAfter: !detailRows,
          draw: area => StraddleTable(frame, area, {
            id: OUTCOMES, label: 'Payment outcomes', value: '', highlighted: entry.id, autoFocus: true, wheelAsArrows: true, style: styles.base,
            columns: [
              { label: 'In your words', ...(wide ? { width: words } : {}) },
              ...(wide ? [{ label: 'Create with' }] : []),
            ],
            rows: entries.map(item => ({ value: item.id, cells: [plainCell(item.inYourWords), ...(wide ? [plainCell(item.createWith)] : [])] })),
            onHighlight: value => { highlighted = value; },
            onValueChange: value => {
              highlighted = value;
              tryOutcome(ctx);
            },
          }),
        },
        {
          // A blank row sets it apart from the table. Two rows of text would say nothing, so then it stays in the Inspector.
          rows: detailRows && detailRows + 1, min: 0, yields: 0, gapAfter: true,
          draw: area => { if (area.rows >= 4) StraddleMarkdown(frame, { ...area, y: area.y + 1, rows: area.rows - 1 }, detail); },
        },
        {
          rows: 1, min: 0, yields: 1,
          draw: area => {
            drawButtons(frame, area, mono, [
              { id: 'outcomes-try', label: 'L Try this outcome', primary: true, onPress: () => tryOutcome(ctx) },
              { id: 'outcomes-required', label: checks.length ? `R Run ${checkCount}` : 'R Run required checks', onPress: () => runRequired(ctx) },
              { id: 'outcomes-write', label: 'W Own words', onPress: () => write(ctx) },
            ]);
          },
        },
      ], styles);
    },

    renderInspector(frame, rect, ctx) {
      const model = modelOf(ctx);
      const entry = entryOf(model);
      const source = entry
        ? outcomeMarkdown({ kind: 'catalog', entry })
        : model.catalog.kind === 'unavailable' ? model.catalog.reason : '';
      StraddleMarkdown(frame, rect, { id: 'outcomes-inspector', label: 'Outcome', source, surface: 'card', mono: ctx.mono });
    },
  };
}

// ---------- Full-screen commands ----------

export interface TuiStreamOptions {
  readonly input?: Input;
  readonly output?: Output;
  readonly env?: NodeJS.ProcessEnv;
  readonly mono?: boolean;
}

const INSPECTOR = 'inspector';

interface HostedView<C> {
  readonly view: InteractiveView<C>;
  readonly title: string;
  readonly environment?: WizardEnvironment;
  readonly mono: boolean;
  readonly enter: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly context: (finish: (done: () => void) => void, inspectorOpen: boolean) => C;
  readonly cancel: () => void;
}

export function createViewScreen<C>({ view, title, environment, mono, enter, keys, context, cancel }: HostedView<C>) {
  let inline = false;
  const ctx = () => context(done => screen.finish(done), inline);
  const stop = () => screen.finish(cancel);
  const screen = createScreen({
    mono, home: view.focusTarget(), cancel: stop,
    header: () => ({ title, ...(environment ? { environment } : {}) }),
    bindings: [
      { keys: 'enter', action: 'select', description: enter },
      ...Object.entries(keys).map(([key, description]) => ({
        keys: letter(key), action: key, description, when: () => !view.typing() && view.actions(ctx()).some(action => action.key === key),
      })),
      { keys: 'f7', action: INSPECTOR, description: 'Inspector', when: () => view.renderInspector !== undefined && !inline },
    ],
    onAction(action) {
      if (action !== INSPECTOR) {
        view.actions(ctx()).find(({ key }) => key === action)?.run();
        return;
      }
      screen.open(frame => screen.drawDialog(frame, {
        id: 'view-inspector', title: 'Inspector', width: dialogWidth(frame, DIALOG_COLUMNS), height: Math.min(20, frame.rect.rows),
        keys(key) {
          if (key.event !== 'press' || !(key.name === 'f7' || isEnter(key))) return false;
          screen.close();
          return true;
        },
        render: inner => view.renderInspector!(frame, inner, ctx()),
      }), ({ columns }) => columns < INSPECTOR_INLINE_MIN_COLUMNS);
    },
    escape: () => ({ label: 'Cancel', run: stop }),
    body(frame, rect) {
      inline = view.renderInspector !== undefined && frame.rect.columns >= INSPECTOR_INLINE_MIN_COLUMNS;
      let main = rect;
      if (inline) {
        const columns = Math.max(30, Math.min(48, Math.floor(frame.rect.columns * 0.34)));
        const pane = { ...rect, x: frame.rect.columns - columns, columns };
        main = { ...rect, columns: rect.columns - columns };
        paint(frame, pane, screen.styles.panel);
        const inner = inset(pane, [0, 1]);
        text(frame, inner.x, inner.y, 'Inspector', screen.styles.badge('paper', PALETTE.card), inner);
        view.render(frame, main, ctx());
        view.renderInspector!(frame, { ...inner, y: inner.y + 2, rows: inner.rows - 2 }, ctx());
      } else view.render(frame, main, ctx());
      if (view.dialogOpen()) {
        screen.open(() => {
          const spec = view.dialog?.(frame, ctx());
          if (spec) screen.drawDialog(frame, spec);
        }, view.dialogOpen);
      }
    },
  });
  return screen;
}

export interface QuickstartFormOptions {
  readonly start: StartingPoint;
  readonly home: string;
  readonly environment: WizardEnvironment;
  readonly activeAgentLabel?: string;
  readonly introLines: readonly string[];
}

export function createQuickstartScreen(
  { start, home, environment, activeAgentLabel, introLines }: QuickstartFormOptions, env: NodeJS.ProcessEnv, mono: boolean,
  answer: (payload: QuickstartSubmitPayload | null) => void,
) {
  return createViewScreen<QuickstartViewContext>({
    view: createQuickstartView(), title: 'Try a Quickstart example', environment, mono, enter: 'Next', keys: { w: 'Recipient', l: 'Start' },
    cancel: () => answer(null),
    context: finish => ({
      mono, env, home, start, dir: start.dir, environment, agentLabel: activeAgentLabel, intro: introLines,
      onStart: payload => finish(() => answer(payload)),
    }),
  });
}

export function runQuickstartFormTui(opts: TuiStreamOptions & QuickstartFormOptions): Promise<QuickstartSubmitPayload | null> {
  return present<QuickstartSubmitPayload | null>(null, opts, (mono, answer) => createQuickstartScreen(opts, opts.env ?? process.env, mono, answer));
}

export interface QuickstartDiscardOptions extends Omit<QuickstartDiscardModel, 'lines'> {
  readonly planDiscard: () => DiscardCheck;
}

const KEEP = 'Keep the example';

export function createQuickstartDiscardScreen(
  { workspacePath, reportStatus, reportApp, planDiscard, sandboxStays }: QuickstartDiscardOptions, mono: boolean, answer: (choice: 'keep' | 'discard') => void,
) {
  let index = 0;
  const approval = createApproval();
  const keep = () => screen.finish(() => answer('keep'));
  function confirm() {
    const check = planDiscard();
    approval.ask(check.ok ? {
      id: 'discard-approval', title: 'Delete these now?',
      body: [...check.plan.lines, sandboxStays].map((line): Note => ({ text: line })),
      options: [KEEP, 'Delete them'],
      onPick: pick => pick === 1 ? screen.finish(() => answer('discard')) : keep(),
    } : {
      id: 'discard-refused', title: 'Quickstart left it in place',
      body: [{ text: check.reason, tone: 'warning' }, ...check.kept.map((line): Note => ({ text: line }))],
      options: [KEEP], onPick: keep,
    });
  }
  const screen = createScreen({
    mono, home: 'discard-choice', cancel: keep,
    header: () => ({ title: 'Your Quickstart example', environment: 'sandbox' }),
    bindings: [{ keys: 'enter', action: 'select', description: 'Select' }],
    onAction() { },
    escape: () => ({ label: 'Keep', run: keep }),
    body(frame, rect) {
      const choices = [{ label: KEEP }, { label: 'Discard the example', hint: 'Shows exactly what would be deleted and asks again' }];
      const lines = layoutNotes([
        { label: 'FOLDER', text: workspacePath },
        ...(reportStatus ? [{ label: 'STATUS', text: reportStatus }] : []),
        ...(reportApp ? [{ label: 'START AGAIN', text: reportApp }] : []),
      ], rect.columns);
      const rows = Math.min(lines.length, rect.rows - choiceRows(choices.length, rect.rows) - 1);
      drawNotes(frame, { ...rect, rows }, { id: 'discard-notes', lines, styles: screen.styles, bg: PALETTE.canvas, onScroll: screen.onScroll });
      drawChoices(frame, { ...rect, y: rect.y + rows + 1, rows: choices.length }, {
        id: 'discard-choice', choices, index, styles: screen.styles,
        onHighlight: next => { index = next; },
        onSelect: next => next === 1 ? confirm() : keep(),
      });
      if (approval.isOpen()) screen.open(() => { screen.drawDialog(frame, approval.dialog(frame, mono)!); }, approval.isOpen);
    },
  });
  return screen;
}

// Nothing is deleted here. 'discard' means the developer saw the exact files and confirmed a second time.
export function runQuickstartDiscardTui(opts: TuiStreamOptions & QuickstartDiscardOptions): Promise<'keep' | 'discard'> {
  return present<'keep' | 'discard'>('keep', opts, (mono, answer) => createQuickstartDiscardScreen(opts, mono, answer));
}

export interface LiveLookupOptions {
  readonly environment?: WizardEnvironment;
  readonly presetTarget?: LiveLookupSubmitPayload['target'];
  readonly presetIntegrationType?: LiveLookupIntegration;
  readonly presetAccountId?: string;
  readonly scopeInfo: LiveLookupScopeInfo;
  readonly preview: (payload: LiveLookupSubmitPayload) => LiveLookupPreview;
}

export function createLiveLookupScreen(
  { environment, presetTarget, presetIntegrationType, presetAccountId, scopeInfo, preview }: LiveLookupOptions, mono: boolean,
  answer: (payload: LiveLookupSubmitPayload | null) => void,
) {
  const scope = presetIntegrationType ? { ...scopeInfo, integrationType: presetIntegrationType } : scopeInfo;
  return createViewScreen<LiveLookupViewContext>({
    view: createLiveLookupView(), title: 'Live payment lookup', environment, mono, enter: 'Next', keys: { l: 'Preview' },
    cancel: () => answer(null),
    context: finish => ({
      mono, environment, scope, target: presetTarget, accountId: presetAccountId, preview,
      onSubmit: payload => finish(() => answer(payload)),
      ...(presetTarget ? { onCancel: () => finish(() => answer(null)) } : {}),
    }),
  });
}

export function runLiveLookupTui(opts: TuiStreamOptions & LiveLookupOptions): Promise<LiveLookupSubmitPayload | null> {
  return present<LiveLookupSubmitPayload | null>(null, opts, (mono, answer) => createLiveLookupScreen(opts, mono, answer));
}

export interface OutcomesPickerOptions {
  readonly environment: WizardEnvironment;
  readonly plans: ApprovedPlans;
  readonly catalog: OutcomeCatalog;
  readonly initialPlanFile?: ApprovedPlanFile;
}

export function createOutcomesScreen(
  { environment, plans, catalog, initialPlanFile }: OutcomesPickerOptions, mono: boolean, answer: (payload: OutcomeSubmitPayload | null) => void,
) {
  return createViewScreen<OutcomesViewContext>({
    view: createOutcomesView(), title: 'Sandbox outcomes', environment, mono, enter: 'Try',
    keys: { r: 'Required checks', w: 'Own words', t: 'Plan' },
    cancel: () => answer(null),
    context: (finish, inspectorOpen) => ({
      mono, environment, plans, catalog, initialPlanFile, inspectorOpen,
      onSubmit: payload => finish(() => answer(payload ?? { kind: 'required' })),
    }),
  });
}

export function runOutcomesPickerTui(opts: TuiStreamOptions & OutcomesPickerOptions): Promise<OutcomeSubmitPayload | null> {
  return present<OutcomeSubmitPayload | null>(null, opts, (mono, answer) => createOutcomesScreen(opts, mono, answer));
}
