import { text, truncate, type Frame, type Rect } from 'tui';
import { DASHBOARD_API_KEYS_URL, dashboardSelectionNote, openDashboardUrl } from '../dashboard.ts';
import { dialogWidth, drawChoiceModal, drawModal, fieldDialog } from '../interactive-host.ts';
import type { DialogSpec } from '../journey-tui.ts';
import { SECRET_MASK } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { WorkbenchHostOptions } from './types.ts';

export type SandboxKeyModalState = {
  readonly kind: 'sandbox-key';
  phase: 'input' | 'confirm-verify' | 'verifying' | 'confirm-save' | 'result';
  keyValue: string;
  error?: string;
  access?: string;
  message?: string;
  saved?: boolean;
  selectedIndex: number;
};

export interface SandboxKeyModalRuntime {
  readonly opts: WorkbenchHostOptions;
  readonly mono: boolean;
  readonly onClose: () => void;
  readonly onKeySaved: () => void;
  readonly onToast: (text: string, tone?: 'paper' | 'success' | 'warning' | 'danger') => void;
}

const ID = 'modal-sandbox-key';
const TITLE = 'Sandbox API key';

function finish(state: SandboxKeyModalState, message: string, saved = false) {
  Object.assign(state, { phase: 'result', message, saved });
}

// Runs one step in the background, and shows why when it could not finish.
function settle<T>(frame: Frame, state: SandboxKeyModalState, step: Promise<T>, then: (result: T) => void) {
  void step.then(then, error => finish(state, sanitizeOneLine(error instanceof Error ? error.message : String(error)))).then(() => frame.redraw());
}

function verify(frame: Frame, state: SandboxKeyModalState, { opts }: SandboxKeyModalRuntime) {
  if (!opts.verifySandboxKey) return finish(state, 'Sandbox verification is unavailable in this host.');
  state.phase = 'verifying';
  frame.redraw();
  settle(frame, state, opts.verifySandboxKey(state.keyValue), result => {
    if (!result.ok) return finish(state, result.reason);
    // Cancel is always the first option, and starts highlighted.
    Object.assign(state, { phase: 'confirm-save', access: result.access, selectedIndex: 0 });
  });
}

function save(frame: Frame, state: SandboxKeyModalState, { opts, onKeySaved }: SandboxKeyModalRuntime) {
  if (!opts.saveSandboxKey) return finish(state, 'Saving keys is unavailable in this host.');
  settle(frame, state, opts.saveSandboxKey(state.keyValue), result => {
    if (!result.ok) return finish(state, result.reason);
    onKeySaved();
    finish(state, 'Saved for the Straddle CLI.', true);
  });
}

function keyField(frame: Frame, state: SandboxKeyModalState, { mono, opts, onToast }: SandboxKeyModalRuntime): DialogSpec {
  return fieldDialog(frame, createStraddleStyles(mono), {
    id: ID, title: TITLE, lead: dashboardSelectionNote('sandbox'), problem: state.error, keys: 'Enter Review   Ctrl+U Clear   Esc Cancel',
    field: {
      label: TITLE, secret: true, value: state.keyValue, placeholder: 'Paste or type a Sandbox key',
      onValueChange: value => { state.keyValue = value; state.error = undefined; },
      onSubmit: value => {
        const cleaned = value.trim();
        if (cleaned) Object.assign(state, { keyValue: cleaned, error: undefined, phase: 'confirm-verify', selectedIndex: 0 });
        else state.error = 'Enter a Sandbox API key before continuing.';
      },
      onKey: key => {
        if (!key.ctrl || key.base !== 'u') return false;
        Object.assign(state, { keyValue: '', error: undefined });
        return true;
      },
    },
    button: {
      label: 'Open Dashboard API keys ↗',
      onPress() {
        const ok = opts.openUrl ? opts.openUrl(DASHBOARD_API_KEYS_URL) : openDashboardUrl(DASHBOARD_API_KEYS_URL, opts.env);
        onToast(ok === false ? `Open ${DASHBOARD_API_KEYS_URL} manually.` : `Opened ${DASHBOARD_API_KEYS_URL}.`, 'paper');
      },
    },
  });
}

function verifyingDialog(frame: Frame, mono: boolean): DialogSpec {
  return {
    id: ID, title: TITLE, width: dialogWidth(frame), height: 5, keys: () => false,
    render: inner => {
      text(frame, inner.x, inner.y, truncate('Checking access at sandbox.straddle.com…', inner.columns), createStraddleStyles(mono).badge('wizard', PALETTE.card), inner);
    },
  };
}

export function renderSandboxKeyModal(frame: Frame, bounds: Rect, state: SandboxKeyModalState, rt: SandboxKeyModalRuntime): void {
  switch (state.phase) {
    case 'input': return drawModal(frame, bounds, keyField(frame, state, rt), rt);
    case 'verifying': return drawModal(frame, bounds, verifyingDialog(frame, rt.mono), rt);
    case 'confirm-verify': return drawChoiceModal(frame, bounds, rt, state, {
      id: ID, title: TITLE,
      body: [{ text: `${SECRET_MASK}  Sandbox key`, tone: 'paper' }, { text: 'Read-only check against sandbox.straddle.com. Not saved yet.', tone: 'muted' }],
      options: [{ label: 'Cancel' }, { label: 'Verify Sandbox access' }],
      pick: index => index === 1 ? verify(frame, state, rt) : rt.onClose(),
    });
    case 'confirm-save': return drawChoiceModal(frame, bounds, rt, state, {
      id: ID, title: TITLE,
      body: [
        { text: `✓ Sandbox verified · ${state.access ?? 'Sandbox'}`, tone: 'success' },
        { text: 'Save this Sandbox key for the Straddle CLI? Production stays untouched.', tone: 'muted' },
      ],
      options: [{ label: 'Cancel (do not save)' }, { label: 'Save for Straddle CLI' }],
      pick: index => index === 1 ? save(frame, state, rt) : rt.onClose(),
    });
    case 'result': return drawChoiceModal(frame, bounds, rt, state, {
      id: ID, title: TITLE, options: [{ label: 'Close' }], pick: rt.onClose,
      body: [{ text: `${state.saved ? '✓' : '×'} ${state.message}`, tone: state.saved ? 'success' : 'danger' }],
    });
  }
}
