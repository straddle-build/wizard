import {
  DASHBOARD_API_KEYS_URL,
  dashboardApiKeysGuidance,
  dashboardSelectionNote,
  openDashboardUrl,
} from './dashboard.ts';
import { formatRunStatus } from './progress.ts';
import {
  cliStore, detectSandboxConflicts, sandboxConflict, validSandboxKey, verifySandbox, workspaceAccess, workspaceTypeLabel,
  type SandboxSession,
} from './sandbox.ts';
import type { Action, View } from './workspace-screen.ts';

type Show = (page: View) => Promise<Action>;
type OpenUrl = (url: string) => boolean | void;
export type Connection = { session: SandboxSession; save?: () => boolean; keyReplaced?: boolean };
export type PendingSteps = { setup: boolean; plan: boolean };
export interface ConnectSandboxOptions {
  release?: () => void;
  openUrl?: OpenUrl;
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

async function openApiKeys(show: Show, openUrl: OpenUrl): Promise<'enter' | 'menu'> {
  const opened = openUrl(DASHBOARD_API_KEYS_URL);
  const after = await show({
    kind: 'menu',
    title: 'Dashboard API keys',
    lines: [
      opened === false
        ? `Open ${DASHBOARD_API_KEYS_URL} in your browser.`
        : `Opened ${DASHBOARD_API_KEYS_URL}.`,
      dashboardSelectionNote('sandbox'),
      'Copy a Sandbox key, then enter it to continue without starting over.',
    ],
    items: [
      { label: 'Enter a Sandbox key' },
      { label: 'Back to Sandbox menu' },
    ],
  });
  return after.kind === 'choose' && after.index === 0 ? 'enter' : 'menu';
}

async function promptSandboxKey(show: Show): Promise<string | null> {
  const entry = await show({
    kind: 'secret',
    title: 'Sandbox API key',
    lines: [
      `Use a Sandbox key from ${DASHBOARD_API_KEYS_URL}. ${dashboardSelectionNote('sandbox')}`,
      'Enter it only on a trusted device. Wizard asks before checking or saving it, and keeps it out of the agent handoff.',
    ],
  });
  return entry.kind === 'input' ? entry.value : null;
}

async function verify(
  show: Show,
  key: string,
  store: ReturnType<typeof cliStore>,
  pending: PendingSteps,
  openUrl: OpenUrl,
): Promise<Connection | 'enter' | null> {
  const defer = pending.setup ? setup : pending.plan ? plan : null;
  const consent = await show({
    kind: 'menu',
    title: 'Check Sandbox access?',
    statusLines: formatRunStatus({
      completed: ['Sandbox key ready'],
      current: 'Confirming read-only Sandbox check',
      waitingForUser: true,
      waitingDetail: defer
        ? 'Choose whether to verify access, skip verification, or change the key.'
        : 'Choose whether to verify access, go back without checking, or change the key.',
    }),
    lines: [
      '••••••••  Sandbox key',
      'Wizard will read up to one account or customer from sandbox.straddle.com. It won’t save the key or any records.',
    ],
    index: 1,
    items: [{ label: 'Verify access' }, { label: defer ? 'Skip verification' : 'Back without checking' }, { label: 'Change key' }],
  });
  if (consent.kind !== 'choose' || consent.index === 2) return null;
  if (consent.index === 1) return defer;
  for (; ;) {
    const controller = new AbortController();
    const waiting = show({
      kind: 'busy',
      title: 'Checking Sandbox access…',
      statusLines: formatRunStatus({
        completed: ['Sandbox key ready'],
        current: 'Checking Sandbox access at sandbox.straddle.com',
        waitingForUser: false,
        waitingDetail: 'read-only check in progress; Esc cancels and keeps your draft.',
      }),
      lines: ['Read only · sandbox.straddle.com', 'Esc cancels the check and keeps your draft.'],
    });
    void waiting.then(() => controller.abort());
    const result = await verifySandbox(key, controller.signal);
    if (controller.signal.aborted) return null;
    if ('reason' in result) {
      const retryItems: Array<{ label: string; hint?: string; value: 'retry' | 'change' | 'open' | 'setup' | 'plan' }> = [
        { label: 'Retry', value: 'retry' },
        { label: 'Change key', value: 'change' },
        { label: 'Open Dashboard API keys', hint: dashboardApiKeysGuidance('sandbox'), value: 'open' },
        ...(pending.setup ? [{ label: 'Continue with Setup', value: 'setup' as const }] : []),
        ...(pending.plan ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
      ];
      const retry = await show({
        kind: 'menu',
        title: 'Sandbox · Not verified',
        statusLines: formatRunStatus({
          completed: ['Sandbox key ready'],
          current: 'Sandbox verification failed',
          waitingForUser: true,
          waitingDetail: defer
            ? 'Choose whether to retry, change the key, open Dashboard API keys, or continue without a key.'
            : 'Choose whether to retry, change the key, or open Dashboard API keys.',
        }),
        lines: [result.reason, 'Wizard didn’t save this key.'],
        items: retryItems,
      });
      if (retry.kind !== 'choose') return null;
      const choice = retryItems[retry.index]?.value;
      if (choice === 'change') return null;
      if (choice === 'retry') continue;
      if (choice === 'open') return await openApiKeys(show, openUrl) === 'enter' ? 'enter' : null;
      if (choice === 'setup') return setup;
      if (choice === 'plan') return plan;
      return null;
    }
    const { access } = result;
    const use = await show({
      kind: 'menu',
      title: `Sandbox verified · ${access}`,
      statusLines: formatRunStatus({
        completed: ['Sandbox key ready', `Sandbox access verified (${access})`],
        current: store.save ? 'Confirming whether to save the Sandbox key' : 'Sandbox access verified; choose how to continue',
        waitingForUser: true,
        waitingDetail: store.save
          ? (defer
            ? 'Choose whether to save this key for the Straddle CLI, continue without saving, or change the key.'
            : 'Choose whether to save this key for the Straddle CLI, return without saving, or change the key.')
          : (defer
            ? 'Choose whether to continue without saving or change the key.'
            : 'Choose whether to return without saving or change the key.'),
      }),
      lines: [
        ...(access === 'Embed' ? ['Embed supports SaaS and Marketplace.'] : []),
        store.reason ?? 'Save this Sandbox key for the Straddle CLI? Production credentials stay as they are.',
      ],
      items: [{ label: defer ? 'Continue without saving' : 'Return without saving' }, ...(store.save ? [{ label: 'Save for Straddle CLI…' }] : []), { label: 'Change key' }],
    });
    if (use.kind !== 'choose') return null;
    if (use.index === 0) return pending.setup ? { session: { kind: 'setup', access } } : defer;
    if (use.index === 1 && store.save) {
      const save = store.save;
      return { session: { kind: 'connected', access }, save: () => save(key), keyReplaced: true };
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
  const store = cliStore(repo, env);
  const conflicts = detectSandboxConflicts(env, {
    environment: 'sandbox',
    savedLogin: store.present,
    rejectAmbiguousShellKey: false,
    workspace: store.workspace,
  });
  const hostOrEnvConflict = Boolean(sandboxConflict(env))
    || conflicts.some((c) => c.kind === 'host-conflict' || c.kind === 'env-conflict');
  const shellCliConflict = conflicts.find((c) => c.kind === 'shell-cli-conflict');
  const conflict = hostOrEnvConflict || Boolean(shellCliConflict);
  const shell = env.STRADDLE_API_KEY;
  const useShell = shell && validSandboxKey(shell);
  const saved = !conflict && !shell?.trim() && store.present;
  const savedHint = store.workspace
    ? `${store.workspace.business_name} · ${workspaceTypeLabel(store.workspace.workspace_type)}`
    : 'Not verified. Your agent must confirm Sandbox credentials before requests.';
  const openUrl = opts?.openUrl ?? ((url: string) => openDashboardUrl(url, env));
  let enterImmediately = false;
  for (; ;) {
    let key: string | undefined;
    if (enterImmediately) {
      enterImmediately = false;
      const entered = await promptSandboxKey(show);
      if (entered === null) continue;
      key = entered;
    } else {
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
          label: 'Open Dashboard API keys', value: 'open',
          hint: dashboardApiKeysGuidance('sandbox'),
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
          ...(hostOrEnvConflict ? ['Your shell targets another host or environment. Unset STRADDLE_BASE_URL, set STRADDLE_ENVIRONMENT=sandbox and restart Wizard.']
            : shellCliConflict ? [shellCliConflict.detail]
              : shell && !useShell ? [`Live or malformed key ignored. Use a Sandbox key from ${DASHBOARD_API_KEYS_URL}. ${dashboardSelectionNote('sandbox')}`] : []),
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
          return { session: { kind: 'saved', ...(workspace ? { workspace, access: workspaceAccess(workspace) } : {}) }, keyReplaced: true };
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
      if (source === 'plan') return plan;
      if (source === 'setup') return setup;
      if (source === 'open') {
        if (await openApiKeys(show, openUrl) === 'enter') enterImmediately = true;
        continue;
      }
      key = pick.kind === 'input' ? pick.value : shell;
      if (source === 'enter') {
        const entered = await promptSandboxKey(show);
        if (entered === null) continue;
        key = entered;
      }
    }
    if (!key || !validSandboxKey(key)) {
      await show({
        kind: 'info',
        title: 'Check the Sandbox key',
        lines: [
          'Enter one Sandbox key without spaces or line breaks. Nothing was sent or saved.',
          `Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`,
        ],
      });
      continue;
    }
    const connection = await verify(show, key, store, pending, openUrl);
    if (connection === 'enter') {
      enterImmediately = true;
      continue;
    }
    if (connection) return connection;
  }
}
