import { homedir } from 'node:os';
import { text, widthOf, wrap, type Frame, type Rect } from 'tui';
import {
  createApproval, createViewScreen, drawButtons, drawFields, drawWrapped, focusIn, keepEnd, lengthOfMax, problemField, productionField, valueColumns,
  type Field, type InteractiveView, type TuiStreamOptions,
} from './interactive-host.ts';
import {
  checkQuickstartFolder, QUICKSTART_RECIPIENTS, quickstartTargets, validateQuickstartIdea,
  type QuickstartDiscardModel, type QuickstartSubmitPayload, type QuickstartTarget, type QuickstartTargetId,
} from './interactive-models.ts';
import { choiceRows, createScreen, drawChoices, drawNotes, layoutNotes, present, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { confirmLines, inspectStart, slugFor, type DestinationChoice, type DiscardCheck, type StartingPoint } from './quickstart.ts';
import { isEnter } from './tui-app.ts';
import { StraddleInput, StraddleRadioGroup } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

// ---------- The form ----------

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

type Places = { readonly dir: string; readonly slug: string } & (
  | { readonly start: StartingPoint; readonly targets: readonly QuickstartTarget[]; readonly notes: readonly string[] }
  | { readonly start?: undefined; readonly problem: string }
);

interface QuickstartForm {
  idea: string;
  recipient: number;
  targetId?: QuickstartTargetId;
  folder: string;
  places?: Places;
  editedAt: number;
  ideaTried: boolean;
  folderTried: boolean;
  // The target is no longer the one that was shown when the developer started.
  moved: boolean;
  at?: Frame;
}

const homeOf = (ctx: QuickstartViewContext) => ctx.home ?? (ctx.env.HOME || homedir());

const chosenTarget = ({ places, targetId }: QuickstartForm) => places?.start && (places.targets.find(({ id }) => id === targetId) ?? places.targets[0]);

type DestinationCheck = ReturnType<typeof checkQuickstartFolder>;

// Where the chosen target writes. Only a typed folder can be wrong.
function checkDestination(form: QuickstartForm, ctx: QuickstartViewContext): DestinationCheck | undefined {
  const target = chosenTarget(form);
  if (!target || !form.places?.start) return undefined;
  return target.destination ? { ok: true, destination: target.destination } : checkQuickstartFolder(form.folder, form.places.start, homeOf(ctx));
}

function look(form: QuickstartForm, ctx: QuickstartViewContext, slug: string) {
  const { dir, env } = ctx;
  const known = form.places?.dir === dir ? form.places.start : undefined;
  try {
    const start = known ?? ctx.start ?? inspectStart(dir, env);
    form.places = { dir, slug, start, ...quickstartTargets(start, slug, homeOf(ctx), env) };
  } catch (error) {
    form.places = { dir, slug, problem: `Cannot check ${dir}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function lookWhenSettled(form: QuickstartForm, frame: Frame, ctx: QuickstartViewContext) {
  const check = validateQuickstartIdea(form.idea);
  const slug = check.ok ? check.slug : slugFor('');
  const sameDir = form.places?.dir === ctx.dir;
  if (sameDir && form.places?.slug === slug) return;
  const typing = focusIn(frame, [IDEA]) && frame.time - form.editedAt < SETTLE_MS;
  if (sameDir && typing) frame.animate();
  else look(form, ctx, slug);
}

// The folder or branch can change while the form is open, so what starts is always what was shown.
function recheckTarget(form: QuickstartForm, ctx: QuickstartViewContext, slug: string): boolean {
  const shown = form.places?.slug === slug ? chosenTarget(form) : undefined;
  form.places = undefined;
  look(form, ctx, slug);
  const target = chosenTarget(form);
  if (!target) return false;
  form.moved = shown !== undefined && JSON.stringify(shown) !== JSON.stringify(target);
  if (form.moved) form.at?.focus(TARGET);
  return !form.moved;
}

function startQuickstart(form: QuickstartForm, ctx: QuickstartViewContext) {
  form.ideaTried = true;
  form.folderTried = true;
  const check = validateQuickstartIdea(form.idea);
  if (!check.ok) {
    form.at?.focus(IDEA);
    return;
  }
  if (!recheckTarget(form, ctx, check.slug)) return;
  const place = checkDestination(form, ctx);
  if (!place?.ok) {
    form.at?.focus(FOLDER);
    return;
  }
  const { value } = QUICKSTART_RECIPIENTS[form.recipient]!;
  form.ideaTried = false;
  form.folderTried = false;
  ctx.onStart({ idea: check.idea, ...(value === 'agent' ? {} : { whoGetsPaid: value }), destination: place.destination });
}

const nextRecipient = (form: QuickstartForm) => { form.recipient = (form.recipient + 1) % QUICKSTART_RECIPIENTS.length; };

// ---------- Its fields ----------

function introFields(frame: Frame, columns: number, styles: StraddleStyles, intro: readonly string[] | undefined): Field[] {
  const heading = { line: 'Try an isolated Quickstart example', style: styles.heading };
  const muted = (values: readonly string[]) => values.flatMap(value => wrap(sanitizeOneLine(value), columns - 1)).map(line => ({ line, style: styles.muted }));
  const lines = intro ? muted(intro.slice(0, 2)) : [heading, ...muted(['Checks the current folder and Git status. Writes only where you choose.'])];
  return [{
    rows: lines.length, min: 0, whole: true, gapAfter: true,
    draw: area => lines.forEach(({ line, style }, i) => text(frame, area.x, area.y + i, line, style, area)),
  }];
}

function ideaProblem({ idea, ideaTried }: QuickstartForm): string | undefined {
  const check = validateQuickstartIdea(idea);
  return !check.ok && (idea.trim() || ideaTried) ? check.reason : undefined;
}

function ideaFields(frame: Frame, columns: number, styles: StraddleStyles, form: QuickstartForm, problem: string | undefined): Field[] {
  const input: Field = {
    label: 'Idea', rows: 1,
    draw: area => StraddleInput(frame, area, {
      id: IDEA, label: 'Idea', value: form.idea, mono: styles.mono, autoFocus: true, error: problem,
      placeholder: 'a tutoring marketplace that pays tutors',
      onValueChange: value => {
        form.idea = sanitizeOneLine(value);
        form.editedAt = frame.time;
        form.moved = false;
      },
      onSubmit: () => {
        form.ideaTried = true;
        if (validateQuickstartIdea(form.idea).ok) frame.focus(TARGET);
      },
    }),
  };
  if (problem) return [input, ...problemField(frame, columns, problem, styles)];
  const length = lengthOfMax(form.idea);
  return [input, { label: '', rows: 1, min: 0, yields: 1, gapAfter: true, draw: area => { text(frame, area.x, area.y, length, styles.label, area); } }];
}

const recipientField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm): Field => ({
  label: 'Recipient', rows: 1, gapAfter: true,
  draw(area) {
    drawButtons(frame, area, styles.mono, [{ id: RECIPIENT, label: `W ${QUICKSTART_RECIPIENTS[form.recipient]!.label}`, onPress: () => nextRecipient(form) }]);
  },
});

const targetField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm, targets: readonly QuickstartTarget[], shown: QuickstartTargetId): Field => ({
  label: 'Target', rows: targets.length, min: 1, yields: 3,
  draw: area => StraddleRadioGroup(frame, area, {
    id: TARGET, label: 'Target', value: shown, highlighted: shown, style: styles.base,
    items: targets.map(({ id, label }) => ({ value: id, label })),
    onValueChange: (value, { key }) => {
      form.targetId = value as QuickstartTargetId;
      form.moved = false;
      if (isEnter(key)) frame.focus(form.targetId === 'other' ? FOLDER : START);
    },
  }),
});

const folderField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm, ctx: QuickstartViewContext, problem: string | undefined): Field => ({
  label: 'Folder', rows: 1,
  draw: area => StraddleInput(frame, area, {
    id: FOLDER, label: 'Folder', value: form.folder, mono: styles.mono, error: problem, placeholder: '../my-example',
    onValueChange: value => { form.folder = sanitizeOneLine(value); },
    onSubmit: () => {
      form.folderTried = true;
      if (checkDestination(form, ctx)?.ok) frame.focus(START);
    },
  }),
});

function pathOf(destination: DestinationChoice, dir: string): string {
  if (destination.mode === 'new-branch') return destination.branchDir;
  return destination.mode === 'new-folder' ? destination.path : dir;
}

interface TargetDetail {
  readonly full: string;
  // Missing until a typed folder can be used.
  readonly path?: string;
  readonly typed: boolean;
  readonly min: number;
}

// What the target does, or only its path when there is no room for more.
function detailField(frame: Frame, columns: number, styles: StraddleStyles, { full, path, typed, min }: TargetDetail): Field {
  const rows = wrap(sanitizeOneLine(full), valueColumns(columns)).length;
  const end = (area: Rect, value: string) => { text(frame, area.x, area.y, keepEnd(value, area.columns), styles.muted, area); };
  return {
    label: '', rows, min, yields: 2, whole: true, gapAfter: true,
    draw(area) {
      if (path !== undefined && typed) end(area, `Creates ${path}`);
      else if (path !== undefined && area.rows < rows) end(area, path);
      else drawWrapped(frame, area, full, styles.muted);
    },
  };
}

const folderProblem = ({ folder, folderTried }: QuickstartForm, check: DestinationCheck): string | undefined =>
  !check.ok && (folder.trim() || folderTried) ? check.reason : undefined;

function destinationFields(
  frame: Frame, columns: number, styles: StraddleStyles, form: QuickstartForm, ctx: QuickstartViewContext, detailMin: number,
): Field[] {
  const { places } = form;
  if (!places) return [];
  if (!places.start) return problemField(frame, columns, places.problem, styles);
  const target = chosenTarget(form);
  const check = checkDestination(form, ctx);
  if (!target || !check) return [];
  const typed = !target.destination;
  const badFolder = folderProblem(form, check);
  const problem = badFolder ?? (form.moved ? 'The target changed while this form was open. Check it, then start again.' : undefined);
  const fields = [targetField(frame, styles, form, places.targets, target.id)];
  if (typed) fields.push(folderField(frame, styles, form, ctx, badFolder));
  if (problem) return [...fields, ...problemField(frame, columns, problem, styles)];
  return [...fields, detailField(frame, columns, styles, {
    full: [target.detail, ...places.notes].join(' '), path: check.ok ? pathOf(check.destination, places.dir) : undefined, typed, min: detailMin,
  })];
}

const startActionField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm, ctx: QuickstartViewContext): Field => ({
  label: '', rows: 1,
  draw(area) {
    const x = drawButtons(frame, area, styles.mono, [{ id: START, label: 'L Start Quickstart', primary: true, onPress: () => startQuickstart(form, ctx) }]);
    const agent = ctx.agentLabel ? `with ${sanitizeOneLine(ctx.agentLabel)}` : '';
    if (x + 1 + widthOf(agent) <= area.x + area.columns) text(frame, x + 1, area.y, agent, styles.label, area);
  },
});

const plainNotes = (lines: readonly string[]) => lines.map((line): Note => ({ text: line }));

function inspectorNotes(form: QuickstartForm, ctx: QuickstartViewContext): Note[] {
  const { intro = [] } = ctx;
  const start = form.places?.start;
  const check = checkDestination(form, ctx);
  const writes = start && check?.ok ? confirmLines(check.destination, start) : ['Choose where Quickstart writes.'];
  const about: Note[] = intro.length ? [{ text: '' }, { text: 'ABOUT', tone: 'paper' }, ...plainNotes(intro.slice(2))] : [];
  return [
    { text: 'WRITES', tone: 'paper' }, ...plainNotes(writes), { text: '' },
    { text: 'BEFORE IT STARTS', tone: 'paper' },
    { text: 'Confirms the destination before writing the example. Runs in Sandbox only.' },
    ...about,
  ];
}

export function createQuickstartView(): InteractiveView<QuickstartViewContext> {
  const form: QuickstartForm = { idea: '', recipient: 0, folder: '', editedAt: 0, ideaTried: false, folderTried: false, moved: false };
  return {
    focusTarget: () => IDEA,
    typing: () => focusIn(form.at, [IDEA, FOLDER]),
    dialogOpen: () => false,
    actions: ctx => [{ key: 'w', run: () => nextRecipient(form) }, { key: 'l', run: () => startQuickstart(form, ctx) }],

    render(frame, rect, ctx) {
      form.at = frame;
      lookWhenSettled(form, frame, ctx);
      const styles = createStraddleStyles(ctx.mono);
      const problem = ideaProblem(form);
      drawFields(frame, rect, [
        ...introFields(frame, rect.columns, styles, ctx.intro),
        ...ideaFields(frame, rect.columns, styles, form, problem),
        recipientField(frame, styles, form),
        ...destinationFields(frame, rect.columns, styles, form, ctx, problem ? 0 : 1),
        ...productionField(frame, ctx.environment, styles),
        startActionField(frame, styles, form, ctx),
      ], styles);
    },

    renderInspector(frame, rect, ctx) {
      const lines = layoutNotes(inspectorNotes(form, ctx), rect.columns);
      drawNotes(frame, rect, { id: 'quickstart-inspector', lines, styles: createStraddleStyles(ctx.mono), bg: PALETTE.card });
    },
  };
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

// ---------- Keep or discard the example ----------

export interface QuickstartDiscardOptions extends Omit<QuickstartDiscardModel, 'lines'> {
  readonly planDiscard: () => DiscardCheck;
}

const KEEP = 'Keep the example';

const exampleNotes = ({ workspacePath, reportStatus, reportApp }: QuickstartDiscardOptions): Note[] => [
  { label: 'FOLDER', text: workspacePath },
  ...(reportStatus ? [{ label: 'STATUS', text: reportStatus }] : []),
  ...(reportApp ? [{ label: 'START AGAIN', text: reportApp }] : []),
];

export function createQuickstartDiscardScreen(opts: QuickstartDiscardOptions, mono: boolean, answer: (choice: 'keep' | 'discard') => void) {
  let index = 0;
  const approval = createApproval();
  const notes = exampleNotes(opts);
  const keep = () => screen.finish(() => answer('keep'));
  function confirm() {
    const check = opts.planDiscard();
    if (!check.ok) {
      approval.ask({
        id: 'discard-refused', title: 'Quickstart left it in place',
        body: [{ text: check.reason, tone: 'warning' }, ...plainNotes(check.kept)],
        options: [KEEP], onPick: keep,
      });
      return;
    }
    approval.ask({
      id: 'discard-approval', title: 'Delete these now?',
      body: plainNotes([...check.plan.lines, opts.sandboxStays]),
      options: [KEEP, 'Delete them'],
      onPick: pick => pick === 1 ? screen.finish(() => answer('discard')) : keep(),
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
      const lines = layoutNotes(notes, rect.columns);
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
