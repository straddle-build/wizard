import { spawn } from 'node:child_process';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';
import { openFile } from './log.ts';
import {
  cliStore, sandboxConflict, validSandboxKey, verifySandbox, workspaceAccess, workspaceTypeLabel,
  type SandboxSession,
} from './sandbox.ts';
import type { Action, View } from './workspace-screen.ts';

export const DASHBOARD_API_KEYS_URL = 'https://dashboard.straddle.com/api-keys';

type Show = (page: View) => Promise<Action>;
export type Connection = { session: SandboxSession; save?: () => boolean };
export type PendingSteps = { setup: boolean; plan: boolean };
export interface ConnectSandboxOptions {
  release?: () => void;
  openUrl?: (url: string) => void;
}

function openDashboardUrl(url: string): void {
  if (process.platform !== 'win32') {
    openFile(url);
    return;
  }
  const env = safeSubprocessEnv(process.env);
  const bin = resolveExecutable('powershell.exe', env);
  if (!bin) return;
  env.STRADDLE_WIZARD_URL = url;
  spawn(bin, ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process $env:STRADDLE_WIZARD_URL'], {
    stdio: 'ignore', detached: true, env, windowsHide: true,
  }).on('error', () => { }).unref();
}

export function connectionLabel({ kind, access, workspace }: SandboxSession) {
  if (kind === 'plan') return 'Plan only · No API requests';
  if (kind === 'saved') {
    if (workspace) return `${workspace.business_name} · ${workspaceTypeLabel(workspace.workspace_type)}`;
    return 'Saved CLI login · Not verified';
  }
  if (!access) return 'Sandbox · Not verified';
  return `${access} access · ${kind === 'connected' ? 'Straddle CLI' : 'check only'}`;
}
const setup: Connection = { session: { kind: 'setup' } };
const plan: Connection = { session: { kind: 'plan' } };

async function verify(show: Show, key: string, store: ReturnType<typeof cliStore>, pending: PendingSteps): Promise<Connection | null> {
  const defer = pending.setup ? setup : pending.plan ? plan : null;
  const consent = await show({
    kind: 'menu', title: 'Check Sandbox access?', lines: [
      '••••••••  Sandbox key',
      'Wizard will read up to one account or customer from sandbox.straddle.com. It won’t save the key or any records.',
    ], index: 1, items: [{ label: 'Verify access' }, { label: defer ? 'Skip verification' : 'Back without checking' }, { label: 'Change key' }],
  });
  if (consent.kind !== 'choose' || consent.index === 2) return null;
  if (consent.index === 1) return defer;
  for (; ;) {
    const controller = new AbortController();
    const waiting = show({ kind: 'busy', title: 'Checking Sandbox access…', lines: ['Read only · sandbox.straddle.com', 'Esc cancels the check and keeps your draft.'] });
    void waiting.then(() => controller.abort());
    const result = await verifySandbox(key, controller.signal);
    if (controller.signal.aborted) return null;
    if ('reason' in result) {
      const retry = await show({
        kind: 'menu', title: 'Sandbox · Not verified', lines: [result.reason, 'Wizard didn’t save this key.'],
        items: [{ label: 'Retry' }, { label: 'Change key' }, ...(pending.setup ? [{ label: 'Continue with Setup' }] : []), ...(pending.plan ? [{ label: 'Plan without credentials' }] : [])],
      });
      if (retry.kind !== 'choose' || retry.index === 1) return null;
      if (retry.index === 0) continue;
      return retry.index === 2 ? defer : plan;
    }
    const { access } = result;
    const use = await show({
      kind: 'menu', title: `Sandbox verified · ${access}`, lines: [
        ...(access === 'Embed' ? ['Embed supports SaaS and Marketplace.'] : []),
        store.reason ?? 'Save this Sandbox key for the Straddle CLI? Production credentials stay as they are.',
      ], items: [{ label: defer ? 'Continue without saving' : 'Return without saving' }, ...(store.save ? [{ label: 'Save for Straddle CLI…' }] : []), { label: 'Change key' }],
    });
    if (use.kind !== 'choose') return null;
    if (use.index === 0) return pending.setup ? { session: { kind: 'setup', access } } : defer;
    if (use.index === 1 && store.save) {
      const save = store.save;
      return { session: { kind: 'connected', access }, save: () => save(key) };
    }
    return null;
  }
}

export async function connectSandbox(
  show: Show,
  repo: string,
  env: NodeJS.ProcessEnv,
  pending: PendingSteps,
  opts?: ConnectSandboxOptions,
): Promise<Connection | null> {
  const conflict = sandboxConflict(env);
  const shell = env.STRADDLE_API_KEY;
  const useShell = shell && validSandboxKey(shell);
  const store = cliStore(repo, env);
  const saved = !conflict && !shell?.trim() && store.present;
  const savedHint = store.workspace
    ? `${store.workspace.business_name} · ${workspaceTypeLabel(store.workspace.workspace_type)}`
    : 'Not verified. Your agent must confirm Sandbox credentials before requests.';
  for (; ;) {
    const items = [
      ...(!conflict && store.login ? [{
        label: 'Sign in with Straddle (opens browser)', value: 'login',
        hint: 'Connect Sandbox through your browser and save for the Straddle CLI.',
      }] : []),
      ...(saved ? [{
        label: 'Use saved Straddle CLI login', value: 'saved', hint: savedHint,
      }] : []),
      ...(!conflict && useShell ? [{ label: 'Check the key from this shell', value: 'shell' }] : []),
      ...(!conflict ? [{
        label: 'Enter a Sandbox key', value: 'enter',
        hint: 'Confirm before sending your key to sandbox.straddle.com or saving it.',
      }, {
        label: 'Open Dashboard API keys', value: 'dashboard',
        hint: DASHBOARD_API_KEYS_URL,
      }] : []),
      ...(pending.setup ? [{
        label: 'Run Setup without a key', value: 'setup',
        hint: 'Setup reports what you need to fix.',
      }] : []),
      ...(pending.plan ? [{
        label: 'Plan without credentials', value: 'plan',
        hint: 'Code changes and Sandbox writes wait.',
      }] : []),
      ...(conflict ? [{ label: 'Go back', value: 'back' }] : []),
    ];
    const pick = await show({
      kind: 'menu', title: pending.setup ? 'Set up Sandbox first' : 'Connect to Sandbox', items,
      keyIndex: conflict ? undefined : items.findIndex(item => item.value === 'enter'),
      lines: [
        ...(conflict ? ['Your shell targets another host or environment. Unset STRADDLE_BASE_URL, set STRADDLE_ENVIRONMENT=sandbox and restart Wizard.']
          : shell && !useShell ? ['Live or malformed key ignored. Use a Sandbox key.'] : []),
        pending.setup ? 'Setup checks your project, CLI and key before Plan.'
          : 'Sign in with Straddle, use a saved CLI login, or enter a Sandbox key before sending requests.',
      ],
    });
    if (pick.kind !== 'choose' && pick.kind !== 'input') return null;
    const source = pick.kind === 'input' ? 'key' : items[pick.index]!.value;
    if (source === 'back') return null;
    if (source === 'saved') {
      const workspace = store.workspace;
      return { session: { kind: 'saved', ...(workspace ? { workspace, access: workspaceAccess(workspace) } : {}) } };
    }
    if (source === 'login' && store.login) {
      const result = store.login({ release: opts?.release });
      if (result.kind === 'authenticated') {
        const workspace = result.workspace;
        return { session: { kind: 'saved', ...(workspace ? { workspace, access: workspaceAccess(workspace) } : {}) } };
      }
      if (result.kind === 'cancelled') continue;
      if (result.kind === 'unsupported') {
        await show({
          kind: 'info',
          title: 'Browser sign-in needs a newer Straddle CLI',
          lines: [result.reason, 'You can open Dashboard API keys or enter a Sandbox key instead.'],
        });
        continue;
      }
      await show({ kind: 'info', title: 'Sign-in did not complete', lines: [result.reason] });
      continue;
    }
    if (source === 'dashboard') {
      (opts?.openUrl ?? openDashboardUrl)(DASHBOARD_API_KEYS_URL);
      await show({
        kind: 'info',
        title: 'Opened Straddle Dashboard',
        lines: [DASHBOARD_API_KEYS_URL, 'Copy a Sandbox API key, then choose Enter a Sandbox key.'],
      });
      continue;
    }
    if (source === 'plan') return plan;
    if (source === 'setup') return setup;
    let key = pick.kind === 'input' ? pick.value : shell;
    if (source === 'enter') {
      const entry = await show({
        kind: 'secret', title: 'Sandbox API key', lines: [
          'Use a key from dashboard.straddle.com in Sandbox. Enter it only on a trusted device.',
          'Wizard asks before checking or saving it. Your key stays out of the agent handoff.',
        ],
      });
      if (entry.kind !== 'input') continue;
      key = entry.value;
    }
    if (!key || !validSandboxKey(key)) {
      await show({ kind: 'info', title: 'Check the Sandbox key', lines: ['Enter one Sandbox key without spaces or line breaks. Nothing was sent or saved.'] });
      continue;
    }
    const connection = await verify(show, key, store, pending);
    if (connection) return connection;
  }
}
