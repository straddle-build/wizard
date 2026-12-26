import { text, truncate, widthOf, wrap, type Frame, type Rect } from 'tui';
import {
  closeOnEscape, createApproval, createViewScreen, dialogWidth, drawButtons, drawFields, drawWrapped, lengthOfMax, productionField,
  type ApprovalPrompt, type Field, type InteractiveView, type TuiStreamOptions,
} from './interactive-host.ts';
import {
  buildOutcomesModel, outcomeMarkdown, planScopes, requiredChecksMarkdown, validateOwnWordsOutcome,
  type OutcomesViewModel, type OutcomeSubmitPayload,
} from './interactive-models.ts';
import { present, type DialogSpec } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import type { ApprovedPlanFile, ApprovedPlans, OutcomeCatalog, OutcomeEntry, TestChoice } from './test-scenarios.ts';
import { StraddleInput, StraddleMarkdown, StraddleTable } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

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
    catalog: catalog ?? { kind: 'unavailable', reason: 'The outcome recipes come with the Straddle skills. Launching downloads them.' },
  });
  state.built = { plans, catalog, file, model };
  return model;
}

const entryOf = ({ highlighted }: OutcomesState, { entries }: OutcomesViewModel) => entries.find(({ id }) => id === highlighted) ?? entries[0];
const missingCatalog = ({ catalog }: OutcomesViewModel) => catalog.kind === 'unavailable' ? catalog.reason : '';

function missingPlan(plans: ApprovedPlans | undefined): string | undefined {
  if (!plans) return 'Inspect a project to find its approved plan.';
  return plans.kind === 'none' ? 'No approved plan yet. Approve an integration or migration plan to try these.' : undefined;
}

// ---------- What the developer can start ----------

// Runs `next` with the approved plan, once the session is in Sandbox.
function withPlan(state: OutcomesState, ctx: OutcomesViewContext, next: (file: ApprovedPlanFile) => void) {
  const file = modelOf(state, ctx).selectedPlanFile;
  if (!file) {
    ctx.onBlocked?.(ctx.plans ? 'Approve an integration or migration plan first' : 'Inspect a project first (F2)');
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
  const choice: TestChoice = { kind: 'catalog', entry };
  withPlan(state, ctx, planFile => state.approval.ask({
    id: 'outcomes-approval', title: 'Try this outcome?', body: outcomeMarkdown(choice),
    options: ['Cancel', 'Start experiment'],
    onPick: index => index === 1 ? submit(state, ctx, { kind: 'experiment', planFile, choice }) : state.approval.close(),
  }));
}

function runRequired(state: OutcomesState, ctx: OutcomesViewContext) {
  withPlan(state, ctx, planFile => state.approval.ask({
    id: 'outcomes-approval', title: 'Run the required checks?',
    body: `From \`${planFile}\`\n\n${requiredChecksMarkdown(planFile, modelOf(state, ctx).requiredChecks)}`,
    options: ['Cancel', 'Run required checks'],
    onPick: index => index === 1 ? submit(state, ctx, { kind: 'required', planFile }) : state.approval.close(),
  }));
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
  return !check.ok && (words.trim() || tried) ? `× ${check.reason}` : undefined;
}

function ownWordsDialog(frame: Frame, state: OutcomesState, ctx: OutcomesViewContext): DialogSpec {
  const { mono } = ctx;
  const styles = createStraddleStyles(mono);
  const width = dialogWidth(frame);
  const problem = wordsProblem(state);
  const status = problem ? wrap(problem, width - 4) : [lengthOfMax(state.words)];
  const statusStyle = problem ? styles.badge('danger', PALETTE.card) : styles.panelMuted;
  const source = outcomeMarkdown({ kind: 'own-words', text: state.words });
  const body = (area: Rect) => StraddleMarkdown(frame, area, { id: `${OWN_WORDS}-body`, label: 'What to expect', source, surface: 'card', mono });
  const needed = body({ x: 0, y: 0, columns: width - 4, rows: 0 });
  return {
    id: `${OWN_WORDS}-dialog`, title: 'Describe another outcome', width, height: needed + status.length + 6,
    keys: closeOnEscape(() => { state.writing = false; }),
    render(inner) {
      StraddleInput(frame, { ...inner, rows: 1 }, {
        id: OWN_WORDS, label: 'Outcome', value: state.words, mono, autoFocus: true, error: problem, placeholder: 'the payment fails after I ship',
        onValueChange: value => { state.words = sanitizeOneLine(value); },
        onSubmit: () => tryOwnWords(state, ctx),
      });
      status.forEach((line, i) => text(frame, inner.x, inner.y + 1 + i, truncate(line, inner.columns), statusStyle, inner));
      const top = 2 + status.length;
      const rows = inner.rows - top - 2;
      if (rows > 0) body({ ...inner, y: inner.y + top, rows });
      text(frame, inner.x, inner.y + inner.rows - 1, truncate('Enter Start experiment   Esc Cancel', inner.columns), styles.panelMuted, inner);
    },
  };
}

// ---------- The plan, the outcomes, and what the selected one does ----------

const countChecks = (count: number) => `${count} required ${count === 1 ? 'check' : 'checks'}`;

function planField(frame: Frame, columns: number, styles: StraddleStyles, state: OutcomesState, ctx: OutcomesViewContext, model: OutcomesViewModel): Field {
  const missing = missingPlan(ctx.plans);
  if (missing) {
    return {
      rows: wrap(missing, columns).length, min: 1, yields: 2, gapAfter: true,
      draw: area => drawWrapped(frame, area, missing, styles.badge('warning', PALETTE.canvas)),
    };
  }
  const file = model.selectedPlanFile!;
  const files = planScopes(model.plans).map(scope => scope.file);
  const several = files.length > 1;
  const checks = model.requiredChecks.length ? countChecks(model.requiredChecks.length) : 'no Verification table';
  const summary = several ? `${files.indexOf(file) + 1} of ${files.length} · ${checks}` : checks;
  return {
    label: 'Plan', rows: 1, min: 0, yields: 3, gapAfter: true,
    draw(area) {
      const x = several
        ? drawButtons(frame, area, styles.mono, [{ id: PLAN, label: `T ${file}`, onPress: () => nextPlan(state, ctx) }]) + 1
        : text(frame, area.x, area.y, file, styles.base, area) + 2;
      const room = area.x + area.columns - x;
      if (room > 8) text(frame, x, area.y, truncate(summary, room), styles.label, area);
    },
  };
}

const plainCell = (value: string) => value.replaceAll('`', '');

// The table's columns. Both only while the developer's words stay readable. The details always name the recipe.
function outcomeColumns(entries: readonly OutcomeEntry[], columns: number) {
  const createWith = entries.reduce((most, item) => Math.max(most, widthOf(plainCell(item.createWith))), 0);
  const words = columns - createWith - 3;
  if (words < WORDS_MIN_COLUMNS) return { columns: [{ label: 'In your words' }], cells: (item: OutcomeEntry) => [plainCell(item.inYourWords)] };
  return {
    columns: [{ label: 'In your words', width: words }, { label: 'Create with' }],
    cells: (item: OutcomeEntry) => [plainCell(item.inYourWords), plainCell(item.createWith)],
  };
}

function tableField(
  frame: Frame, width: number, styles: StraddleStyles, state: OutcomesState, ctx: OutcomesViewContext, entries: readonly OutcomeEntry[], shown: OutcomeEntry,
): Field {
  const { columns, cells } = outcomeColumns(entries, width);
  return {
    rows: entries.length + 1, min: 3, yields: 4,
    draw: area => StraddleTable(frame, area, {
      id: OUTCOMES, label: 'Payment outcomes', value: '', highlighted: shown.id, autoFocus: true, wheelAsArrows: true, style: styles.base,
      columns, rows: entries.map(item => ({ value: item.id, cells: cells(item) })),
      onHighlight: value => { state.highlighted = value; },
      onValueChange: value => {
        state.highlighted = value;
        tryOutcome(state, ctx);
      },
    }),
  };
}

const actionsField = (frame: Frame, styles: StraddleStyles, state: OutcomesState, ctx: OutcomesViewContext, checks: number): Field => ({
  rows: 1, min: 0, yields: 1,
  draw(area) {
    drawButtons(frame, area, styles.mono, [
      { id: 'outcomes-try', label: 'L Try this outcome', primary: true, onPress: () => tryOutcome(state, ctx) },
      { id: 'outcomes-required', label: `R Run ${checks ? countChecks(checks) : 'required checks'}`, onPress: () => runRequired(state, ctx) },
      { id: 'outcomes-write', label: 'W Own words', onPress: () => writeOwnWords(state, ctx) },
    ]);
  },
});

function outcomesBodyFields(
  frame: Frame, rect: Rect, styles: StraddleStyles, state: OutcomesState, ctx: OutcomesViewContext, model: OutcomesViewModel, shown: OutcomeEntry,
): Field[] {
  const detail = { id: 'outcomes-detail', label: 'Outcome', source: outcomeMarkdown({ kind: 'catalog', entry: shown }), mono: ctx.mono };
  const detailRows = ctx.inspectorOpen ? 0 : StraddleMarkdown(frame, { ...rect, rows: 0 }, detail);
  return [
    planField(frame, rect.columns, styles, state, ctx, model),
    { ...tableField(frame, rect.columns, styles, state, ctx, model.entries, shown), gapAfter: !detailRows },
    {
      // A blank row sets it apart from the table. Two rows of text would say nothing, so then it stays in the Inspector.
      rows: detailRows && detailRows + 1, min: 0, yields: 0, gapAfter: true,
      draw: area => { if (area.rows >= 4) StraddleMarkdown(frame, { ...area, y: area.y + 1, rows: area.rows - 1 }, detail); },
    },
    actionsField(frame, styles, state, ctx, model.requiredChecks.length),
  ];
}

// Until the outcome recipes are here, only the guided Test can start.
function launchFields(frame: Frame, columns: number, styles: StraddleStyles, ctx: OutcomesViewContext, model: OutcomesViewModel): Field[] {
  const reason = missingCatalog(model);
  return [
    { rows: 1, draw: area => { text(frame, area.x, area.y, truncate('Sandbox verification and payment outcomes', area.columns), styles.heading, area); } },
    { rows: wrap(sanitizeOneLine(reason), columns).length, min: 1, gapAfter: true, draw: area => drawWrapped(frame, area, reason, styles.muted) },
    ...productionField(frame, ctx.environment, styles),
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
  const source = entry ? outcomeMarkdown({ kind: 'catalog', entry }) : missingCatalog(model);
  StraddleMarkdown(frame, rect, { id: 'outcomes-inspector', label: 'Outcome', source, surface: 'card', mono: ctx.mono });
}

export function createOutcomesView(): InteractiveView<OutcomesViewContext> {
  const state: OutcomesState = { words: '', writing: false, tried: false, approval: createApproval() };
  return {
    focusTarget: () => OUTCOMES,
    // Your own words are typed in a dialog, which keeps every key.
    typing: () => false,
    dialogOpen: () => state.writing || state.approval.isOpen(),
    dialog: (frame, ctx) => state.writing ? ownWordsDialog(frame, state, ctx) : state.approval.dialog(frame, ctx.mono),
    actions(ctx) {
      const model = modelOf(state, ctx);
      if (!model.entries.length) return [{ key: 'l', run: () => launchTest(ctx, model) }];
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
        ? [...productionField(frame, ctx.environment, styles), ...outcomesBodyFields(frame, rect, styles, state, ctx, model, entry)]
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
    context: (finish, inspectorOpen) => ({
      mono, environment, plans, catalog, initialPlanFile, inspectorOpen,
      onSubmit: payload => finish(() => answer(payload ?? { kind: 'required' })),
    }),
  });
}

export function runOutcomesPickerTui(opts: TuiStreamOptions & OutcomesPickerOptions): Promise<OutcomeSubmitPayload | null> {
  return present<OutcomeSubmitPayload | null>(null, opts, (mono, answer) => createOutcomesScreen(opts, mono, answer));
}
