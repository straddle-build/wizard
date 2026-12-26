import { homedir } from 'node:os';
import { join } from 'node:path';
import { text, truncate, widthOf, type Frame } from 'tui';
import {
  createApproval, createViewScreen, drawButtons, drawFields, drawInspectorFacts, focusIn, keepEnd, problemField,
  type Fact, type Field, type InteractiveView, type TuiStreamOptions,
} from './interactive-host.ts';
import {
  checkQuickstartFolder, QUICKSTART_RECIPIENTS, quickstartTargets, validateQuickstartIdea,
  type QuickstartSubmitPayload, type QuickstartTarget, type QuickstartTargetId,
} from './interactive-models.ts';
import { choiceRows, createScreen, drawChoices, drawNotes, layoutNotes, present, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { EXAMPLE_DIR, inspectStart, slugFor, type DestinationChoice, type DiscardCheck, type StartingPoint } from './quickstart.ts';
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
  readonly onStart: (payload: QuickstartSubmitPayload) => void;
}

const IDEA = 'quickstart-idea';
const RECIPIENT = 'quickstart-recipient';
const TARGET = 'quickstart-target';
const FOLDER = 'quickstart-folder';
const START = 'quickstart-start';
// Finding a free folder or branch asks Git, so it waits for a pause in the typing.
const SETTLE_MS = 150;
// Fewer columns than this would leave a cut path that names nothing.
const PATH_MIN_COLUMNS = 12;

type Places = { readonly dir: string; readonly slug: string } & (
  | { readonly start: StartingPoint; readonly targets: readonly QuickstartTarget[] }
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
    form.places = { dir, slug, start, targets: quickstartTargets(start, slug, homeOf(ctx), env).targets };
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

function ideaProblem({ idea, ideaTried }: QuickstartForm): string | undefined {
  const check = validateQuickstartIdea(idea);
  return !check.ok && (idea.trim() || ideaTried) ? check.reason : undefined;
}

function ideaFields(frame: Frame, columns: number, styles: StraddleStyles, form: QuickstartForm, problem: string | undefined): Field[] {
  const input: Field = {
    label: 'Idea', rows: 1, gapAfter: !problem,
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
  return [input, ...problemField(frame, columns, problem, styles)];
}

const recipientField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm): Field => ({
  label: 'Recipient', rows: 1, gapAfter: true,
  draw(area) {
    drawButtons(frame, area, styles.mono, [{ id: RECIPIENT, label: `W ${QUICKSTART_RECIPIENTS[form.recipient]!.label}`, onPress: () => nextRecipient(form) }]);
  },
});

const targetField = (frame: Frame, form: QuickstartForm, targets: readonly QuickstartTarget[], shown: QuickstartTargetId): Field => ({
  label: 'Target', rows: targets.length, min: 1, yields: 3,
  draw: area => StraddleRadioGroup(frame, area, {
    id: TARGET, label: 'Target', value: shown, highlighted: shown,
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

// Where the example's own files go.
function exampleDir(destination: DestinationChoice, dir: string): string {
  if (destination.mode === 'new-branch') return join(destination.branchDir, EXAMPLE_DIR);
  return destination.mode === 'new-folder' ? destination.path : dir;
}

// What the target creates, on one line. The Inspector has the whole path.
function placeLine(destination: DestinationChoice, dir: string, columns: number): string {
  if (destination.mode !== 'new-branch') return `→ ${keepEnd(sanitizeOneLine(exampleDir(destination, dir)), columns - 2)}`;
  const branch = sanitizeOneLine(`Branch ${destination.branch}`);
  const room = columns - widthOf(branch) - 3;
  return room < PATH_MIN_COLUMNS ? truncate(branch, columns) : `${branch} · ${keepEnd(sanitizeOneLine(destination.branchDir), room)}`;
}

// Its row stays while a typed folder cannot be used yet, so typing one never moves the button.
const placeField = (frame: Frame, styles: StraddleStyles, check: DestinationCheck, dir: string, min: number): Field => ({
  label: '', rows: 1, min, yields: 2, gapAfter: true,
  draw(area) { if (check.ok) text(frame, area.x, area.y, placeLine(check.destination, dir, area.columns), styles.muted, area); },
});

const folderProblem = ({ folder, folderTried }: QuickstartForm, check: DestinationCheck): string | undefined =>
  !check.ok && (folder.trim() || folderTried) ? check.reason : undefined;

function destinationFields(
  frame: Frame, columns: number, styles: StraddleStyles, form: QuickstartForm, ctx: QuickstartViewContext, placeMin: number,
): Field[] {
  const { places } = form;
  if (!places) return [];
  if (!places.start) return problemField(frame, columns, places.problem, styles);
  const target = chosenTarget(form);
  const check = checkDestination(form, ctx);
  if (!target || !check) return [];
  const badFolder = folderProblem(form, check);
  const problem = badFolder ?? (form.moved ? 'The target changed while this form was open. Check it, then start again.' : undefined);
  const fields = [targetField(frame, form, places.targets, target.id)];
  if (!target.destination) fields.push(folderField(frame, styles, form, ctx, badFolder));
  if (problem) return [...fields, ...problemField(frame, columns, problem, styles)];
  return [...fields, placeField(frame, styles, check, places.dir, placeMin)];
}

const startActionField = (frame: Frame, styles: StraddleStyles, form: QuickstartForm, ctx: QuickstartViewContext): Field => ({
  label: '', rows: 1,
  draw(area) { drawButtons(frame, area, styles.mono, [{ id: START, label: 'L Start', primary: true, onPress: () => startQuickstart(form, ctx) }]); },
});

// Every path in full, because the form cuts long ones.
function inspectorFacts(form: QuickstartForm, ctx: QuickstartViewContext): Fact[] {
  const start = form.places?.start;
  const check = checkDestination(form, ctx);
  const facts: Fact[] = [];
  if (start && check?.ok) {
    const { destination } = check;
    if (destination.mode === 'new-branch') facts.push({ label: 'BRANCH', text: destination.branch });
    facts.push({ label: 'WRITES', text: exampleDir(destination, start.dir) });
  }
  if (start && start.kind !== 'empty') facts.push({ label: 'UNCHANGED', text: 'root' in start ? start.root : start.dir });
  if (ctx.agentLabel) facts.push({ label: 'AGENT', text: ctx.agentLabel });
  return facts;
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
        ...ideaFields(frame, rect.columns, styles, form, problem),
        recipientField(frame, styles, form),
        ...destinationFields(frame, rect.columns, styles, form, ctx, problem ? 0 : 1),
        startActionField(frame, styles, form, ctx),
      ], styles);
    },

    renderInspector: (frame, rect, ctx) => drawInspectorFacts(frame, rect, 'quickstart', inspectorFacts(form, ctx), createStraddleStyles(ctx.mono)),
  };
}

export interface QuickstartFormOptions {
  readonly start: StartingPoint;
  readonly home: string;
  readonly environment: WizardEnvironment;
  readonly activeAgentLabel?: string;
}

export function createQuickstartScreen(
  { start, home, environment, activeAgentLabel }: QuickstartFormOptions, env: NodeJS.ProcessEnv, mono: boolean,
  answer: (payload: QuickstartSubmitPayload | null) => void,
) {
  return createViewScreen<QuickstartViewContext>({
    view: createQuickstartView(), title: 'Quickstart', environment, mono, enter: 'Next', keys: { w: 'Recipient', l: 'Start' },
    cancel: () => answer(null),
    context: finish => ({
      mono, env, home, start, dir: start.dir, environment, agentLabel: activeAgentLabel,
      onStart: payload => finish(() => answer(payload)),
    }),
  });
}

export function runQuickstartFormTui(opts: TuiStreamOptions & QuickstartFormOptions): Promise<QuickstartSubmitPayload | null> {
  return present<QuickstartSubmitPayload | null>(null, opts, (mono, answer) => createQuickstartScreen(opts, opts.env ?? process.env, mono, answer));
}

// ---------- Keep or discard the example ----------

export interface QuickstartDiscardOptions {
  readonly workspacePath: string;
  readonly reportStatus?: string;
  readonly reportApp?: string;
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
        id: 'discard-refused', title: 'Nothing was removed', body: [{ text: check.reason, tone: 'warning' }], options: [KEEP], onPick: keep,
      });
      return;
    }
    approval.ask({
      id: 'discard-approval', title: 'Delete these now?',
      body: check.plan.lines.map(line => ({ text: line })),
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
      const choices = [{ label: KEEP }, { label: 'Discard the example' }];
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
