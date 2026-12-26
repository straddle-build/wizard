import { text, truncate, type Frame, type Rect } from 'tui';
import {
  createApproval, createViewScreen, drawButtons, drawFields, focusIn, problemField,
  type ApprovalPrompt, type Field, type InteractiveView, type TuiStreamOptions, type ViewAction,
} from './interactive-host.ts';
import {
  liveLookupPayload, LOOKUP_SCOPES, LOOKUP_TARGETS, RECENT_PAYMENTS,
  type LiveLookupIntegration, type LiveLookupPreview, type LiveLookupResult, type LiveLookupScopeInfo, type LiveLookupSubmitPayload,
} from './interactive-models.ts';
import { drawNotes, layoutNotes, present } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { isEnter } from './tui-app.ts';
import { StraddleInput, StraddleRadioGroup } from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export interface LiveLookupViewContext {
  readonly mono: boolean;
  // For a host whose title does not already say what this is.
  readonly heading?: string;
  // Left out when nothing has settled it yet, so the form asks.
  readonly environment?: WizardEnvironment;
  readonly scope?: LiveLookupScopeInfo;
  readonly target?: LookupTarget;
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
const LOOKUP_RESULT = 'lookup-result';

const ENVIRONMENTS = [{ value: 'sandbox', label: 'Sandbox' }, { value: 'production', label: 'Production (read-only)' }] as const;

type LookupTarget = LiveLookupSubmitPayload['target'];

interface LookupForm {
  environment: WizardEnvironment;
  kind: LookupTarget['kind'];
  id: string;
  picked?: LiveLookupIntegration;
  account: string;
  problem?: string;
  // The preview that opens by itself has opened.
  opened: boolean;
  phase: { readonly kind: 'form' } | { readonly kind: 'reading' } | { readonly kind: 'result'; readonly result: LiveLookupResult };
  // The result has not been drawn yet.
  arrived: boolean;
  at?: Frame;
  readonly approval: ApprovalPrompt;
}

// ---------- What the form asks for, from the context first and the developer second ----------

const environmentLabel = (environment: WizardEnvironment) => environment === 'production' ? 'Production' : 'Sandbox';
const environmentOf = (form: LookupForm, ctx: LiveLookupViewContext) => ctx.environment ?? form.environment;
const scopesFor = (ctx: LiveLookupViewContext) => LOOKUP_SCOPES.filter(({ value }) => ctx.accountId === undefined || value !== 'direct');
const scopeOf = (form: LookupForm, ctx: LiveLookupViewContext) => ctx.scope?.integrationType ?? form.picked ?? scopesFor(ctx)[0]!.value;
const accountOf = (form: LookupForm, ctx: LiveLookupViewContext) => ctx.accountId ?? (scopeOf(form, ctx) === 'direct' ? '' : form.account);
const asksAccount = (form: LookupForm, ctx: LiveLookupViewContext) => ctx.accountId === undefined && scopeOf(form, ctx) !== 'direct';

function targetOf({ kind, id }: LookupForm, ctx: LiveLookupViewContext): LookupTarget {
  if (ctx.target) return ctx.target;
  return kind === 'payments' ? { kind, limit: RECENT_PAYMENTS } : { kind, id };
}

// Everything came with the command, so the preview is the first thing to answer.
const isSettled = (form: LookupForm, ctx: LiveLookupViewContext) =>
  Boolean(ctx.environment && ctx.target && ctx.scope?.integrationType && (scopeOf(form, ctx) === 'direct' || ctx.accountId));

// ---------- Preview, then one read ----------

function readOnce(form: LookupForm, ctx: LiveLookupViewContext, payload: LiveLookupSubmitPayload) {
  form.approval.close();
  if (!ctx.execute) {
    ctx.onSubmit(payload);
    return;
  }
  const show = (result: LiveLookupResult) => {
    form.phase = { kind: 'result', result };
    form.arrived = true;
    form.at?.redraw();
  };
  form.phase = { kind: 'reading' };
  ctx.execute(payload).then(show, error => show({ code: 1, lines: [error instanceof Error ? error.message : String(error)] }));
}

// The read the form describes. Without one, the field that needs an answer has the focus.
function draftRead(form: LookupForm, ctx: LiveLookupViewContext): LiveLookupSubmitPayload | undefined {
  const draft = liveLookupPayload({
    environment: environmentOf(form, ctx), integrationType: scopeOf(form, ctx), accountId: accountOf(form, ctx), target: targetOf(form, ctx),
  });
  if (draft.ok) return draft.payload;
  form.problem = draft.reason;
  form.at?.focus(draft.field === 'id' ? LOOKUP_ID : LOOKUP_ACCOUNT);
  return undefined;
}

function previewRead(form: LookupForm, ctx: LiveLookupViewContext) {
  form.problem = ctx.scope?.error;
  if (form.problem) return;
  const payload = draftRead(form, ctx);
  if (!payload) return;
  if (!ctx.preview) {
    ctx.onSubmit(payload);
    return;
  }
  const checked = ctx.preview(payload);
  if (!checked.ok) {
    form.problem = checked.message;
    return;
  }
  const where = environmentLabel(payload.environment);
  form.approval.ask({
    id: 'lookup-approval', title: `Preview ${where} payment read`,
    body: checked.lines.map(line => ({ text: line, tone: line.startsWith('Command:') ? 'paper' : 'body' })),
    options: ['Cancel', `Read once in ${where}`],
    onPick(index) {
      if (index === 1) {
        readOnce(form, ctx, payload);
        return;
      }
      form.approval.close();
      ctx.onCancel?.();
    },
  });
}

// ---------- The result ----------

interface ResultAction extends ViewAction {
  readonly id: string;
  readonly label: string;
  readonly primary?: boolean;
}

// The first one gets the focus.
function resultActions(form: LookupForm, { openDashboard }: LiveLookupViewContext, { dashboardUrl }: LiveLookupResult): readonly [ResultAction, ...ResultAction[]] {
  const again: ResultAction = {
    id: 'lookup-again', key: 'n', label: 'N New lookup',
    run() {
      form.phase = { kind: 'form' };
      form.problem = undefined;
    },
  };
  if (!dashboardUrl || !openDashboard) return [again];
  return [{ id: 'lookup-open', key: 'o', label: 'O Open in Dashboard', primary: true, run: () => openDashboard(dashboardUrl) }, again];
}

function drawLookupResult(frame: Frame, rect: Rect, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext, result: LiveLookupResult) {
  const [title, tone] = result.code === 0 ? ['✓ Masked result', 'success'] as const : ['× The read did not finish', 'danger'] as const;
  text(frame, rect.x, rect.y, truncate(title, rect.columns), styles.badge(tone, PALETTE.canvas), rect);
  const gap = rect.rows >= 10 ? 1 : 0;
  const area = { ...rect, y: rect.y + 1 + gap, rows: Math.max(1, rect.rows - 2 - gap * 2) };
  const lines = layoutNotes(result.lines.map(line => ({ text: line })), area.columns);
  drawNotes(frame, area, { id: LOOKUP_RESULT, lines, styles, bg: PALETTE.canvas });
  const actions = resultActions(form, ctx, result);
  drawButtons(frame, { ...rect, y: rect.y + rect.rows - 1, rows: 1 }, ctx.mono, actions.map(({ id, label, primary, run }) => ({ id, label, primary, onPress: run })));
  // The form that had the focus is gone.
  if (form.arrived) frame.focus(lines.length > area.rows ? LOOKUP_RESULT : actions[0].id);
  form.arrived = false;
}

// ---------- The form ----------

interface ChoiceField<T extends string> {
  readonly id: string;
  readonly label: string;
  readonly value: T;
  readonly items: readonly { readonly value: T; readonly label: string }[];
  readonly yields: number;
  readonly gapAfter?: boolean;
  readonly choose: (value: T) => void;
  // Where Enter goes.
  readonly next: () => void;
}

const choiceField = <T extends string>(
  frame: Frame, styles: StraddleStyles, form: LookupForm, { id, label, value, items, yields, gapAfter = true, choose, next }: ChoiceField<T>,
): Field => ({
  label, rows: items.length, min: 1, yields, gapAfter,
  draw: area => StraddleRadioGroup(frame, area, {
    id, label, value, highlighted: value, items, style: styles.base, autoFocus: id === LOOKUP_TARGET,
    onValueChange: (chosen, { key }) => {
      choose(chosen as T);
      form.problem = undefined;
      if (isEnter(key)) next();
    },
  }),
});

interface TypedField {
  readonly id: string;
  readonly label: string;
  // What a screen reader calls it.
  readonly name: string;
  readonly value: string;
  readonly placeholder: string;
  readonly type: (value: string) => void;
}

const typedField = (
  frame: Frame, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext, { id, label, name, value, placeholder, type }: TypedField,
): Field => ({
  label, rows: 1, gapAfter: true,
  draw: area => StraddleInput(frame, area, {
    id, label: name, value, placeholder, mono: styles.mono,
    onValueChange: typed => {
      type(sanitizeOneLine(typed));
      form.problem = undefined;
    },
    onSubmit: () => previewRead(form, ctx),
  }),
});

const fixedField = (frame: Frame, styles: StraddleStyles, label: string, value: string): Field => ({
  label, rows: 1, min: 0, yields: 1, gapAfter: true,
  draw: area => { text(frame, area.x, area.y, truncate(sanitizeOneLine(value), area.columns), styles.base, area); },
});

function headingFields(frame: Frame, styles: StraddleStyles, heading: string | undefined): Field[] {
  if (!heading) return [];
  return [{ rows: 1, min: 0, gapAfter: true, draw: area => { text(frame, area.x, area.y, truncate(heading, area.columns), styles.heading, area); } }];
}

function environmentFields(frame: Frame, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext): Field[] {
  if (ctx.environment) return [];
  return [choiceField(frame, styles, form, {
    id: LOOKUP_ENV, label: 'Environment', value: form.environment, items: ENVIRONMENTS, yields: 3,
    choose: value => { form.environment = value; },
    next: () => frame.focus(LOOKUP_TARGET),
  })];
}

// Only an embedded account is left to ask for after the scope.
function afterScope(frame: Frame, form: LookupForm, ctx: LiveLookupViewContext) {
  if (asksAccount(form, ctx)) frame.focus(LOOKUP_ACCOUNT);
  else previewRead(form, ctx);
}

function lookupTargetFields(frame: Frame, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext): Field[] {
  const { target, scope } = ctx;
  if (target) return [fixedField(frame, styles, 'Read', target.kind === 'payments' ? `Recent ${target.limit} payments` : `${target.kind} ${target.id}`)];
  const { kind } = form;
  const choice = (next: () => void) => choiceField(frame, styles, form, {
    id: LOOKUP_TARGET, label: 'Read', value: kind, items: LOOKUP_TARGETS, yields: 4, gapAfter: kind === 'payments',
    choose: value => { form.kind = value; }, next,
  });
  if (kind === 'payments') return [choice(() => scope?.integrationType || scope?.error ? afterScope(frame, form, ctx) : frame.focus(LOOKUP_SCOPE))];
  return [
    choice(() => frame.focus(LOOKUP_ID)),
    typedField(frame, styles, form, ctx, {
      id: LOOKUP_ID, label: kind === 'charge' ? 'Charge ID' : 'Payout ID', name: `${kind} ID`, value: form.id, placeholder: `Paste the ${kind} ID`,
      type: value => { form.id = value; },
    }),
  ];
}

function lookupScopeFields(frame: Frame, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext): Field[] {
  const { integrationType, error } = ctx.scope ?? {};
  const fields: Field[] = [];
  if (integrationType) {
    fields.push(fixedField(frame, styles, 'Scope', LOOKUP_SCOPES.find(({ value }) => value === integrationType)!.label));
  } else if (!error) {
    fields.push(choiceField(frame, styles, form, {
      id: LOOKUP_SCOPE, label: 'Scope', value: scopeOf(form, ctx), items: scopesFor(ctx), yields: 2,
      choose: value => { form.picked = value; },
      next: () => afterScope(frame, form, ctx),
    }));
  }
  if (!error && asksAccount(form, ctx)) {
    fields.push(typedField(frame, styles, form, ctx, {
      id: LOOKUP_ACCOUNT, label: 'Account ID', name: 'Embedded account ID', value: form.account, placeholder: 'The embedded account to read',
      type: value => { form.account = value; },
    }));
  }
  return fields;
}

function drawLookupForm(frame: Frame, rect: Rect, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext) {
  if (!form.opened && isSettled(form, ctx)) {
    form.opened = true;
    previewRead(form, ctx);
  }
  drawFields(frame, rect, [
    ...headingFields(frame, styles, ctx.heading),
    ...environmentFields(frame, styles, form, ctx),
    ...lookupTargetFields(frame, styles, form, ctx),
    ...lookupScopeFields(frame, styles, form, ctx),
    ...problemField(frame, rect.columns, form.problem ?? ctx.scope?.error, styles),
    {
      label: '', rows: 1,
      draw(area) {
        drawButtons(frame, area, ctx.mono, [{ id: LOOKUP_PREVIEW, label: 'L Preview read', primary: true, onPress: () => previewRead(form, ctx) }]);
      },
    },
  ], styles);
}

export function createLiveLookupView(): InteractiveView<LiveLookupViewContext> {
  const form: LookupForm = {
    environment: 'sandbox', kind: 'payments', id: '', account: '', opened: false, phase: { kind: 'form' }, arrived: false, approval: createApproval(),
  };
  return {
    focusTarget: () => form.phase.kind === 'form' ? LOOKUP_TARGET : LOOKUP_RESULT,
    typing: () => focusIn(form.at, [LOOKUP_ID, LOOKUP_ACCOUNT]),
    dialogOpen: form.approval.isOpen,
    dialog: (frame, ctx) => form.approval.dialog(frame, ctx.mono),
    actions(ctx) {
      const { phase } = form;
      if (phase.kind === 'form') return [{ key: 'l', run: () => previewRead(form, ctx) }];
      return phase.kind === 'result' ? resultActions(form, ctx, phase.result) : [];
    },

    render(frame, rect, ctx) {
      form.at = frame;
      const { phase } = form;
      const styles = createStraddleStyles(ctx.mono);
      if (phase.kind === 'form') drawLookupForm(frame, rect, styles, form, ctx);
      else if (phase.kind === 'result') drawLookupResult(frame, rect, styles, form, ctx, phase.result);
      else {
        const reading = `Reading once in ${environmentLabel(environmentOf(form, ctx))}…`;
        text(frame, rect.x, rect.y, truncate(reading, rect.columns), styles.badge('wizard', PALETTE.canvas), rect);
      }
    },
  };
}

export interface LiveLookupOptions {
  readonly environment?: WizardEnvironment;
  readonly presetTarget?: LookupTarget;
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
