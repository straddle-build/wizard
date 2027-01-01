import { text, truncate, type Frame, type Rect } from 'tui';
import {
  choiceField, createApproval, createViewScreen, drawButtons, drawFields, focusIn, idField, problemField,
  type ApprovalPrompt, type Field, type InteractiveView, type TuiStreamOptions,
} from './interactive-host.ts';
import {
  liveLookupPayload, LOOKUP_SCOPES, LOOKUP_TARGETS, RECENT_PAYMENTS,
  type LiveLookupIntegration, type LiveLookupPreview, type LiveLookupScopeInfo, type LiveLookupSubmitPayload,
} from './interactive-models.ts';
import { present, type Note } from './journey-tui.ts';
import type { WizardEnvironment } from './programs.ts';
import { createStraddleStyles, type StraddleStyles } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

export interface LiveLookupViewContext {
  readonly mono: boolean;
  // Left out when nothing has settled it yet, so the form asks.
  readonly environment?: WizardEnvironment;
  readonly scope?: LiveLookupScopeInfo;
  readonly target?: LookupTarget;
  readonly accountId?: string;
  readonly preview: (payload: LiveLookupSubmitPayload) => LiveLookupPreview;
  // Gets the approved read.
  readonly onSubmit: (payload: LiveLookupSubmitPayload) => void;
  readonly onCancel?: () => void;
}

const LOOKUP_ENV = 'lookup-environment';
const LOOKUP_TARGET = 'lookup-target';
const LOOKUP_ID = 'lookup-id';
const LOOKUP_SCOPE = 'lookup-scope';
const LOOKUP_ACCOUNT = 'lookup-account';
const LOOKUP_PREVIEW = 'lookup-preview';

// The title names the environment and the command names the account, so only what they leave out is repeated.
const DECIDES_READ = /^(?:Command|Loopback target):/;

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
  const checked = ctx.preview(payload);
  if (!checked.ok) {
    form.problem = checked.message;
    return;
  }
  const where = environmentLabel(payload.environment);
  form.approval.ask({
    id: 'lookup-approval', title: `Preview ${where} payment read`,
    body: [
      ...checked.lines.filter(line => DECIDES_READ.test(line)).map((line): Note => ({ text: line, tone: line.startsWith('Command:') ? 'paper' : 'warning' })),
      { text: 'Masked, read-only, terminal only', tone: 'muted' },
    ],
    options: ['Cancel', `Read once in ${where}`],
    onPick(index) {
      form.approval.close();
      if (index === 1) ctx.onSubmit(payload);
      else ctx.onCancel?.();
    },
  });
}

// ---------- The form ----------

function environmentFields(frame: Frame, form: LookupForm, ctx: LiveLookupViewContext): Field[] {
  if (ctx.environment) return [];
  return [choiceField(frame, form, {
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
  if (target) {
    const read = sanitizeOneLine(target.kind === 'payments' ? `Recent ${target.limit} payments` : `${target.kind} ${target.id}`);
    return [{
      label: 'Read', rows: 1, min: 0, yields: 1, gapAfter: true,
      draw: area => { text(frame, area.x, area.y, truncate(read, area.columns), styles.base, area); },
    }];
  }
  const { kind } = form;
  const choice = (next: () => void) => choiceField(frame, form, {
    id: LOOKUP_TARGET, label: 'Read', value: kind, items: LOOKUP_TARGETS, yields: 4, autoFocus: true, gapAfter: kind === 'payments',
    choose: value => { form.kind = value; }, next,
  });
  if (kind === 'payments') return [choice(() => scope?.integrationType || scope?.error ? afterScope(frame, form, ctx) : frame.focus(LOOKUP_SCOPE))];
  return [
    choice(() => frame.focus(LOOKUP_ID)),
    idField(frame, form, styles.mono, {
      id: LOOKUP_ID, label: kind === 'charge' ? 'Charge ID' : 'Payout ID', name: `${kind} ID`, value: form.id,
      type: value => { form.id = value; },
      submit: () => previewRead(form, ctx),
    }),
  ];
}

function lookupScopeFields(frame: Frame, styles: StraddleStyles, form: LookupForm, ctx: LiveLookupViewContext): Field[] {
  const { integrationType, error } = ctx.scope ?? {};
  const fields: Field[] = [];
  if (!integrationType && !error) {
    fields.push(choiceField(frame, form, {
      id: LOOKUP_SCOPE, label: 'Scope', value: scopeOf(form, ctx), items: scopesFor(ctx), yields: 2,
      choose: value => { form.picked = value; },
      next: () => afterScope(frame, form, ctx),
    }));
  }
  if (!error && asksAccount(form, ctx)) {
    fields.push(idField(frame, form, styles.mono, {
      id: LOOKUP_ACCOUNT, label: 'Account ID', name: 'Embedded account ID', value: form.account,
      type: value => { form.account = value; },
      submit: () => previewRead(form, ctx),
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
    ...environmentFields(frame, form, ctx),
    ...lookupTargetFields(frame, styles, form, ctx),
    ...lookupScopeFields(frame, styles, form, ctx),
    ...problemField(frame, rect.columns, form.problem ?? ctx.scope?.error, styles),
    {
      label: '', rows: 1,
      draw(area) {
        drawButtons(frame, area, ctx.mono, [{ id: LOOKUP_PREVIEW, label: 'L Preview', primary: true, onPress: () => previewRead(form, ctx) }]);
      },
    },
  ], styles);
}

export function createLiveLookupView(): InteractiveView<LiveLookupViewContext> {
  const form: LookupForm = {
    environment: 'sandbox', kind: 'payments', id: '', account: '', opened: false, approval: createApproval(),
  };
  return {
    focusTarget: () => LOOKUP_TARGET,
    typing: () => focusIn(form.at, [LOOKUP_ID, LOOKUP_ACCOUNT]),
    dialogOpen: form.approval.isOpen,
    dialog: (frame, ctx) => form.approval.dialog(frame, ctx.mono),
    actions: ctx => [{ key: 'l', run: () => previewRead(form, ctx) }],

    render(frame, rect, ctx) {
      form.at = frame;
      drawLookupForm(frame, rect, createStraddleStyles(ctx.mono), form, ctx);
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
