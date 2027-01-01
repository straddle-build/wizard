import { text, widthOf, wrap, type Frame, type Rect, type TableColumn } from 'tui';
import {
  closeOnEscape, createApproval, createViewScreen, drawButtons, drawFields, drawInspectorFacts, drawWrapped, fieldDialog,
  type ApprovalPrompt, type Fact, type Field, type InteractiveView, type TuiStreamOptions,
} from './interactive-host.ts';
import {
  buildOutcomesModel, planScopes, validateOwnWordsOutcome,
  type OutcomesViewModel, type OutcomeSubmitPayload,
} from './interactive-models.ts';
import { present, type DialogSpec, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import {
  EXPERIMENTS_FILE, type ApprovedPlanFile, type ApprovedPlans, type OutcomeCatalog, type OutcomeEntry, type RequiredCheck,
} from './test-scenarios.ts';
import { StraddleTable } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export interface OutcomesViewContext {
  readonly mono: boolean;
  readonly environment: WizardEnvironment;
  readonly plans?: ApprovedPlans;
  // Left out until the skills arrive.
  readonly catalog?: OutcomeCatalog;
  readonly initialPlanFile?: ApprovedPlanFile;
  // Sandbox-only work asks to leave Production first.
  readonly requireSandbox?: (proceed: () => void) => void;
  readonly onBlocked?: (reason: string) => void;
  // Without a payload, the host runs its own guided Test.
  readonly onSubmit: (payload?: OutcomeSubmitPayload) => void;
}

// What the developer can do here: start the guided Test until the recipes arrive, then read the outcomes, and try them
// once a plan is approved. The keys, the footer and the body all follow it.
export type OutcomesStage = 'launch' | 'browse' | 'ready';

export interface OutcomesView extends InteractiveView<OutcomesViewContext> {
  readonly stage: (ctx: OutcomesViewContext) => OutcomesStage;
}

const OUTCOMES = 'outcomes-list';
const PLAN = 'outcomes-plan';

interface OutcomesState {
  planFile?: ApprovedPlanFile;
  highlighted?: string;
  words: string;
  // The dialog for the developer's own words is open.
  writing: boolean;
  tried: boolean;
  // The last model, kept while what it was built from stays the same.
  built?: { readonly plans?: ApprovedPlans; readonly catalog?: OutcomeCatalog; readonly file?: ApprovedPlanFile; readonly model: OutcomesViewModel };
  readonly approval: ApprovalPrompt;
}

function modelOf(state: OutcomesState, { environment, plans, catalog, initialPlanFile }: OutcomesViewContext): OutcomesViewModel {
  const { built } = state;
  const file = state.planFile ?? initialPlanFile;
  if (built && built.plans === plans && built.catalog === catalog && built.file === file && built.model.environment === environment) return built.model;
  const model = buildOutcomesModel({
    environment, planFile: file, plans: plans ?? { kind: 'none' },
    catalog: catalog ?? { kind: 'unavailable', reason: 'The Straddle skills are not downloaded yet.' },
  });
  state.built = { plans, catalog, file, model };
  return model;
}

const entryOf = ({ highlighted }: OutcomesState, { entries }: OutcomesViewModel) => entries.find(({ id }) => id === highlighted) ?? entries[0];
const stageOf = ({ entries, selectedPlanFile }: OutcomesViewModel): OutcomesStage => !entries.length ? 'launch' : selectedPlanFile ? 'ready' : 'browse';
const missingCatalog = ({ catalog }: OutcomesViewModel) => catalog.kind === 'unavailable' ? catalog.reason : '';

// ---------- What an outcome and a plan say about themselves ----------

const plainText = (value: string) => value.replaceAll('`', '');

const outcomeFacts = ({ createWith, needs, changes, expect }: OutcomeEntry, planFile?: ApprovedPlanFile): Fact[] => [
  { label: 'RECIPE', text: plainText(createWith) }, { label: 'NEEDS', text: plainText(needs) }, { label: 'CHANGES', text: plainText(changes) },
  { label: 'EXPECT', text: plainText(expect) }, ...(planFile ? [{ label: 'PLAN', text: planFile }] : []), { label: 'WRITES', text: EXPERIMENTS_FILE },
];

const countChecks = ({ length }: readonly RequiredCheck[]) => length ? `${length} ${length === 1 ? 'check' : 'checks'}` : 'no Verification table';

// ---------- What the developer can start ----------

// Runs `next` with the approved plan, once the session is in Sandbox.
function withPlan(state: OutcomesState, ctx: OutcomesViewContext, next: (file: ApprovedPlanFile) => void) {
  const file = modelOf(state, ctx).selectedPlanFile;
  if (!file) {
    ctx.onBlocked?.('Approve an integration or migration plan first');
    return;
  }
  if (ctx.requireSandbox) ctx.requireSandbox(() => next(file));
  else next(file);
}

function submit(state: OutcomesState, ctx: OutcomesViewContext, payload: OutcomeSubmitPayload) {
  state.approval.close();
  state.writing = false;
  ctx.onSubmit(payload);
}

function tryOutcome(state: OutcomesState, ctx: OutcomesViewContext) {
  const entry = entryOf(state, modelOf(state, ctx));
  if (!entry) return;
  withPlan(state, ctx, planFile => state.approval.ask({
    id: 'outcomes-approval', title: 'Try this outcome?', body: [{ text: plainText(entry.inYourWords), tone: 'paper' }, ...outcomeFacts(entry, planFile)],
    options: ['Cancel', 'Start experiment'],
    onPick: index => index === 1 ? submit(state, ctx, { kind: 'experiment', planFile, choice: { kind: 'catalog', entry } }) : state.approval.close(),
  }));
}

function runRequired(state: OutcomesState, ctx: OutcomesViewContext) {
  withPlan(state, ctx, (planFile) => {
    const checks = modelOf(state, ctx).requiredChecks;
    state.approval.ask({
      id: 'outcomes-approval', title: 'Run the required checks?',
      body: [
        { text: planFile, tone: 'paper' },
        ...(checks.length ? [] : [{ text: 'This plan has no Verification table.', tone: 'warning' as const }]),
        ...checks.map(({ scenario, createWith, mustObserve }): Note => ({ label: plainText(scenario), text: plainText(`${createWith} → ${mustObserve}`) })),
      ],
      options: ['Cancel', 'Run required checks'],
      onPick: index => index === 1 ? submit(state, ctx, { kind: 'required', planFile }) : state.approval.close(),
    });
  });
}

function writeOwnWords(state: OutcomesState, ctx: OutcomesViewContext) {
  withPlan(state, ctx, () => {
    state.writing = true;
    state.tried = false;
  });
}

function tryOwnWords(state: OutcomesState, ctx: OutcomesViewContext) {
  state.tried = true;
  const valid = validateOwnWordsOutcome(state.words);
  if (valid.ok) withPlan(state, ctx, planFile => submit(state, ctx, { kind: 'experiment', planFile, choice: { kind: 'own-words', text: valid.text } }));
}

function nextPlan(state: OutcomesState, ctx: OutcomesViewContext) {
  const { plans, selectedPlanFile } = modelOf(state, ctx);
  const files = planScopes(plans).map(({ file }) => file);
  state.planFile = files[(files.indexOf(selectedPlanFile!) + 1) % files.length];
}

const launchTest = (ctx: OutcomesViewContext, { selectedPlanFile }: OutcomesViewModel) =>
  ctx.onSubmit(selectedPlanFile ? { kind: 'required', planFile: selectedPlanFile } : undefined);

// ---------- The developer's own words ----------

function wordsProblem({ words, tried }: OutcomesState): string | undefined {
  const check = validateOwnWordsOutcome(words);
  return !check.ok && (words.trim() || tried) ? check.reason : undefined;
}

function ownWordsDialog(frame: Frame, state: OutcomesState, ctx: OutcomesViewContext): DialogSpec {
  const problem = wordsProblem(state);
  return {
    ...fieldDialog(frame, createStraddleStyles(ctx.mono), {
      id: 'outcomes-own-words', title: 'Describe another outcome', problem,
      lead: 'Your agent stops if Sandbox can\'t produce it, and asks before each write.',
      note: `Writes ${EXPERIMENTS_FILE}`, keys: 'Enter Start experiment   Esc Close',
      field: {
        label: 'Outcome', value: state.words, error: problem, placeholder: 'the payment fails after I ship',
        onValueChange: value => { state.words = sanitizeOneLine(value); },
        onSubmit: () => tryOwnWords(state, ctx),
      },
    }),
    keys: closeOnEscape(() => { state.writing = false; }),
  };
}

// ---------- The plan when there is a choice or none, and the outcomes ----------

function planFields(frame: Frame, styles: StraddleStyles, state: OutcomesState, ctx: OutcomesViewContext, model: OutcomesViewModel): Field[] {
  const { plans, selectedPlanFile, requiredChecks } = model;
  if (plans.kind === 'one') return [];
  return [{
    rows: 1, min: selectedPlanFile ? 0 : 1, yields: 3, gapAfter: true,
    draw(area) {
      if (!selectedPlanFile) {
        text(frame, area.x, area.y, 'No approved plan. Start one in Draft.', styles.base, area);
        return;
      }
      const x = drawButtons(frame, area, styles.mono, [{ id: PLAN, label: `T ${selectedPlanFile}`, onPress: () => nextPlan(state, ctx) }]);
      const checks = countChecks(requiredChecks);
      if (x + 1 + widthOf(checks) <= area.x + area.columns) text(frame, x + 1, area.y, checks, styles.label, area);
    },
  }];
}

const widest = (rows: readonly (readonly string[])[], column: number) => Math.max(...rows.map(cells => widthOf(cells[column]!)));

// The recipes show whole or not at all. The Inspector always has them.
function outcomeColumns(rows: readonly (readonly string[])[], room: number): TableColumn[] {
  const outcome = widest(rows, 0) + 1;
  const fits = outcome + 1 + widest(rows, 1) <= room;
  return [{ label: 'Outcome', width: Math.min(outcome, room) }, ...(fits ? [{ label: 'Recipe' }] : [])];
}

function tableField(frame: Frame, state: OutcomesState, ctx: OutcomesViewContext, entries: readonly OutcomeEntry[], shown: OutcomeEntry): Field {
  return {
    rows: entries.length + 1, min: 3, yields: 4,
    draw(area) {
      const cells = entries.map(({ inYourWords, createWith }) => [plainText(inYourWords), plainText(createWith)]);
      StraddleTable(frame, area, {
        id: OUTCOMES, label: 'Payment outcomes', value: '', highlighted: shown.id, autoFocus: true, wheelAsArrows: true,
        columns: outcomeColumns(cells, area.columns),
        rows: entries.map(({ id }, i) => ({ value: id, cells: cells[i]! })),
        onHighlight: value => { state.highlighted = value; },
        onValueChange: value => {
          state.highlighted = value;
          tryOutcome(state, ctx);
        },
      });
    },
  };
}

// Until the outcome recipes are here, only the guided Test can start.
function launchFields(frame: Frame, columns: number, styles: StraddleStyles, ctx: OutcomesViewContext, model: OutcomesViewModel): Field[] {
  const reason = missingCatalog(model);
  return [
    { rows: wrap(sanitizeOneLine(reason), columns).length, min: 1, gapAfter: true, draw: area => drawWrapped(frame, area, reason, styles.badge('warning', PALETTE.canvas)) },
    {
      rows: 1,
      draw(area) {
        drawButtons(frame, area, styles.mono, [{ id: OUTCOMES, label: 'L Launch Sandbox Test', primary: true, onPress: () => launchTest(ctx, model) }]);
      },
    },
  ];
}

function drawOutcomesInspector(frame: Frame, rect: Rect, state: OutcomesState, ctx: OutcomesViewContext) {
  const model = modelOf(state, ctx);
  const entry = entryOf(state, model);
  const facts = entry ? outcomeFacts(entry, model.selectedPlanFile) : [{ label: 'PLAN', text: model.selectedPlanFile ?? 'None approved' }];
  drawInspectorFacts(frame, rect, 'outcomes', facts, ctx.mono);
}

export function createOutcomesView(): OutcomesView {
  const state: OutcomesState = { words: '', writing: false, tried: false, approval: createApproval() };
  return {
    stage: ctx => stageOf(modelOf(state, ctx)),
    focusTarget: () => OUTCOMES,
    // Your own words are typed in a dialog, which keeps every key.
    typing: () => false,
    dialogOpen: () => state.writing || state.approval.isOpen(),
    dialog: (frame, ctx) => state.writing ? ownWordsDialog(frame, state, ctx) : state.approval.dialog(frame, ctx.mono),
    actions(ctx) {
      const model = modelOf(state, ctx);
      const stage = stageOf(model);
      if (stage === 'launch') return [{ key: 'l', run: () => launchTest(ctx, model) }];
      if (stage === 'browse') return [];
      return [
        { key: 'l', run: () => tryOutcome(state, ctx) }, { key: 'r', run: () => runRequired(state, ctx) }, { key: 'w', run: () => writeOwnWords(state, ctx) },
        ...(model.plans.kind === 'both' ? [{ key: 't', run: () => nextPlan(state, ctx) }] : []),
      ];
    },

    render(frame, rect, ctx) {
      const styles = createStraddleStyles(ctx.mono);
      const model = modelOf(state, ctx);
      const entry = entryOf(state, model);
      drawFields(frame, rect, entry
        ? [...planFields(frame, styles, state, ctx, model), tableField(frame, state, ctx, model.entries, entry)]
        : launchFields(frame, rect.columns, styles, ctx, model), styles);
    },
    renderInspector: (frame, rect, ctx) => drawOutcomesInspector(frame, rect, state, ctx),
  };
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
    context: finish => ({
      mono, environment, plans, catalog, initialPlanFile,
      onSubmit: payload => finish(() => answer(payload ?? { kind: 'required' })),
    }),
  });
}

export function runOutcomesPickerTui(opts: TuiStreamOptions & OutcomesPickerOptions): Promise<OutcomeSubmitPayload | null> {
  return present<OutcomeSubmitPayload | null>(null, opts, (mono, answer) => createOutcomesScreen(opts, mono, answer));
}
