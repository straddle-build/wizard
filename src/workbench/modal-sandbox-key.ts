import { text, truncate, type Frame, type Rect } from 'tui';
import { DASHBOARD_API_KEYS_URL, dashboardSelectionNote, openDashboardUrl } from '../dashboard.ts';
import { SECRET_MASK, StraddleButton, StraddleDialog, StraddleInput, StraddleListbox } from '../tui-shell.ts';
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
  selectedIndex: number;
};

export interface SandboxKeyModalRuntime {
  readonly opts: WorkbenchHostOptions;
  readonly mono: boolean;
  readonly onClose: () => void;
  readonly onKeySaved: () => void;
  readonly onToast: (text: string, tone?: 'paper' | 'success' | 'warning' | 'danger') => void;
}

export function renderSandboxKeyModal(
  frame: Frame,
  bounds: Rect,
  state: SandboxKeyModalState,
  rt: SandboxKeyModalRuntime,
): void {
  const styles = createStraddleStyles(rt.mono);
  const openDashboard = () => {
    const ok = rt.opts.openUrl ? rt.opts.openUrl(DASHBOARD_API_KEYS_URL) : openDashboardUrl(DASHBOARD_API_KEYS_URL, rt.opts.env);
    rt.onToast(ok === false ? `Open ${DASHBOARD_API_KEYS_URL} manually.` : `Opened ${DASHBOARD_API_KEYS_URL}.`, 'paper');
  };

  StraddleDialog(frame, bounds, {
    id: 'modal-sandbox-key',
    title: 'Sandbox API key',
    open: true,
    width: Math.min(70, bounds.columns),
    height: Math.min(14, bounds.rows),
    mono: rt.mono,
    onOpenChange: open => { if (!open) rt.onClose(); },
    renderContent: inner => {
      if (inner.rows < 2) return;
      if (state.phase === 'input') {
        let y = inner.y;
        if (inner.rows >= 5) {
          text(frame, inner.x, y++, truncate(`Paste or type a Sandbox key · ${dashboardSelectionNote('sandbox')}`, inner.columns), styles.panelMuted, inner);
        }
        StraddleInput(frame, { x: inner.x, y, columns: inner.columns, rows: 1 }, {
          id: 'modal-sandbox-key-input',
          label: 'Sandbox API key',
          secret: true,
          value: state.keyValue,
          placeholder: 'Paste or type Sandbox key (Enter to review, Ctrl+U clear)',
          autoFocus: true,
          mono: rt.mono,
          onValueChange: value => { state.keyValue = value; state.error = undefined; },
          onSubmit: value => {
            const cleaned = value.trim();
            if (!cleaned) { state.error = 'Enter a Sandbox API key before continuing.'; return; }
            state.keyValue = cleaned;
            state.error = undefined;
            state.phase = 'confirm-verify';
            state.selectedIndex = 0; // Cancel is ALWAYS index 0.
          },
          onKey: key => {
            if (key.ctrl && key.base === 'u') { state.keyValue = ''; state.error = undefined; return true; }
            return false;
          },
        });
        y += 1;
        if (state.error && y < inner.y + inner.rows) {
          text(frame, inner.x, y++, truncate(state.error, inner.columns), styles.badge('warning', PALETTE.card), inner);
        }
        if (inner.rows >= 4) {
          StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: Math.min(30, inner.columns), rows: 1 }, {
            id: 'modal-sandbox-key-dashboard',
            label: 'Open Dashboard API keys ↗',
            mono: rt.mono,
            onPress: openDashboard,
          });
        }
        return;
      }

      if (state.phase === 'confirm-verify') {
        let y = inner.y;
        text(frame, inner.x, y++, truncate(`${SECRET_MASK}  Sandbox key`, inner.columns), styles.heading, inner);
        if (y < inner.y + inner.rows - 2) {
          text(frame, inner.x, y++, truncate('Read-only check against sandbox.straddle.com. Not saved yet.', inner.columns), styles.panelMuted, inner);
        }
        const items = [
          { value: 'cancel', label: 'Cancel' },
          { value: 'verify', label: 'Verify Sandbox access' },
        ];
        StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
          id: 'modal-sandbox-verify-choice',
          label: 'Verify Sandbox access?',
          items,
          value: '',
          highlighted: items[state.selectedIndex]?.value ?? 'cancel',
          autoFocus: true,
          onHighlight: value => { state.selectedIndex = value === 'verify' ? 1 : 0; },
          onValueChange: value => {
            if (value !== 'verify') { rt.onClose(); return; }
            if (!rt.opts.verifySandboxKey) {
              state.phase = 'result';
              state.message = 'Sandbox verification is unavailable in this host.';
              return;
            }
            state.phase = 'verifying';
            frame.redraw();
            void rt.opts.verifySandboxKey(state.keyValue).then(res => {
              if (!res.ok) {
                state.phase = 'result';
                state.message = res.reason;
              } else {
                state.access = res.access;
                state.phase = 'confirm-save';
                state.selectedIndex = 0; // Cancel is ALWAYS index 0.
              }
              frame.redraw();
            }, err => {
              state.phase = 'result';
              state.message = sanitizeOneLine(err instanceof Error ? err.message : String(err));
              frame.redraw();
            });
          },
        });
        return;
      }

      if (state.phase === 'verifying') {
        text(frame, inner.x, inner.y, truncate('Checking Sandbox access at sandbox.straddle.com…', inner.columns), styles.badge('wizard', PALETTE.card), inner);
        return;
      }

      if (state.phase === 'confirm-save') {
        let y = inner.y;
        text(frame, inner.x, y++, truncate(`Sandbox verified · ${state.access ?? 'Sandbox'}`, inner.columns), styles.badge('success', PALETTE.card), inner);
        if (y < inner.y + inner.rows - 2) {
          text(frame, inner.x, y++, truncate('Save this Sandbox key for the Straddle CLI? Production stays untouched.', inner.columns), styles.panelMuted, inner);
        }
        const items = [
          { value: 'cancel', label: 'Cancel (do not save)' },
          { value: 'save', label: 'Save for Straddle CLI' },
        ];
        StraddleListbox(frame, { x: inner.x, y, columns: inner.columns, rows: Math.max(2, inner.y + inner.rows - y) }, {
          id: 'modal-sandbox-save-choice',
          label: 'Save Sandbox key?',
          items,
          value: '',
          highlighted: items[state.selectedIndex]?.value ?? 'cancel',
          autoFocus: true,
          onHighlight: value => { state.selectedIndex = value === 'save' ? 1 : 0; },
          onValueChange: value => {
            if (value !== 'save') { rt.onClose(); return; }
            if (!rt.opts.saveSandboxKey) {
              state.phase = 'result';
              state.message = 'Saving keys is unavailable in this host.';
              return;
            }
            void rt.opts.saveSandboxKey(state.keyValue).then(res => {
              state.phase = 'result';
              if (res.ok) {
                rt.onKeySaved();
                state.message = 'Saved Sandbox key for the Straddle CLI.';
              } else {
                state.message = res.reason;
              }
              frame.redraw();
            }, err => {
              state.phase = 'result';
              state.message = sanitizeOneLine(err instanceof Error ? err.message : String(err));
              frame.redraw();
            });
          },
        });
        return;
      }

      text(frame, inner.x, inner.y, truncate(state.message ?? 'Done.', inner.columns), styles.panel, inner);
      if (inner.rows >= 3) {
        StraddleButton(frame, { x: inner.x, y: inner.y + inner.rows - 1, columns: Math.min(16, inner.columns), rows: 1 }, {
          id: 'modal-sandbox-result-close', label: 'Close', primary: true, autoFocus: true, mono: rt.mono, onPress: () => rt.onClose(),
        });
      }
    },
  });
}
