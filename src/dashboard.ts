import { spawn } from 'node:child_process';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';

export const DASHBOARD_ORIGIN = 'https://dashboard.straddle.com' as const;
export const DASHBOARD_API_KEYS_URL = 'https://dashboard.straddle.com/api-keys' as const;
export const DASHBOARD_WEBHOOKS_URL = 'https://dashboard.straddle.com/webhooks' as const;
export const DASHBOARD_PAYMENTS_URL = 'https://dashboard.straddle.com/payments' as const;

export type DashboardEnvironment = 'sandbox' | 'production' | 'selected';
export type DashboardPaymentKind = 'charge' | 'payout';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_RESOURCE_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const CREDENTIAL_PREFIX = /^(?:sk|pk|rk|whsec|paykey|bearer)_/i;
const NUMERIC_PII = /^(?:\d{8,}|\d{3}-\d{2}-\d{4}|\d{3}-\d{3}-\d{4})$/;
const STATIC_DASHBOARD_PATHS = new Set(['/api-keys', '/webhooks', '/payments']);

export function safeDashboardPaymentId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  const trimmed = value.trim();
  return CANONICAL_UUID.test(trimmed) ? trimmed : null;
}

export function safeDashboardResourceId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  const trimmed = value.trim();
  if (!SAFE_RESOURCE_ID.test(trimmed)) return null;
  if (trimmed.toLowerCase() === 'none') return null;
  if (CREDENTIAL_PREFIX.test(trimmed) || NUMERIC_PII.test(trimmed)) return null;
  return trimmed;
}

export function dashboardPaymentDestination(
  kind?: DashboardPaymentKind,
  id?: string | null,
): { readonly url: string; readonly direct: boolean } {
  const safeId = safeDashboardPaymentId(id);
  if (safeId && kind === 'charge') return { url: `${DASHBOARD_ORIGIN}/charges/${safeId}`, direct: true };
  if (safeId && kind === 'payout') return { url: `${DASHBOARD_ORIGIN}/payouts/${safeId}`, direct: true };
  return { url: DASHBOARD_PAYMENTS_URL, direct: false };
}

function accountSelection(accountId?: string | null): string {
  const safeAccount = safeDashboardResourceId(accountId);
  return safeAccount ? `account ${safeAccount}` : 'the matching account';
}

export function dashboardSelectionNote(environment: DashboardEnvironment, accountId?: string | null): string {
  const account = accountSelection(accountId);
  switch (environment) {
    case 'sandbox':
      return `Select Sandbox and ${account} in the Dashboard.`;
    case 'production':
      return `Select Production and ${account} in the Dashboard.`;
    case 'selected':
      return `Select the matching environment (Sandbox or Production) and ${account} in the Dashboard.`;
    default: {
      const unreachable: never = environment;
      return unreachable;
    }
  }
}

export function dashboardApiKeysGuidance(environment: DashboardEnvironment, accountId?: string | null): string {
  return `${DASHBOARD_API_KEYS_URL} · ${dashboardSelectionNote(environment, accountId)}`;
}

export function dashboardWebhooksGuidance(
  environment: DashboardEnvironment,
  purpose: 'configure' | 'signing-secret' | 'polling' | 'replay' = 'configure',
  accountId?: string | null,
): string {
  const selection = dashboardSelectionNote(environment, accountId);
  switch (purpose) {
    case 'configure':
      return `${DASHBOARD_WEBHOOKS_URL} · ${selection} Inside Webhooks, create or open the endpoint to set the URL and events, copy the \`whsec_\` signing secret or polling URL/token, or replay deliveries.`;
    case 'signing-secret':
      return `${DASHBOARD_WEBHOOKS_URL} · ${selection} Inside Webhooks, open the endpoint and copy its \`whsec_\` signing secret.`;
    case 'polling':
      return `${DASHBOARD_WEBHOOKS_URL} · ${selection} Inside Webhooks, create or open the polling endpoint and copy its polling URL and token.`;
    case 'replay':
      return `${DASHBOARD_WEBHOOKS_URL} · ${selection} Inside Webhooks, open the endpoint, select the delivery or event, and replay it.`;
    default: {
      const unreachable: never = purpose;
      return unreachable;
    }
  }
}

export function dashboardPaymentGuidance(opts: {
  environment: DashboardEnvironment;
  kind?: DashboardPaymentKind;
  id?: string | null;
  accountId?: string | null;
}): { readonly url: string; readonly direct: boolean; readonly note: string; readonly line: string } {
  const { url, direct } = dashboardPaymentDestination(opts.kind, opts.id);
  const selection = dashboardSelectionNote(opts.environment, opts.accountId);
  const note = direct ? selection : `${selection} Filter or open the payment from the Payments list.`;
  return { url, direct, note, line: `${url} · ${note}` };
}

export function dashboardHandoffGuidance(environment: DashboardEnvironment = 'selected'): string {
  return [
    'Dashboard handoffs:',
    '- When the Straddle CLI or an authorized Straddle API MCP action can complete the task in place, offer that action first and include the verified Dashboard link only as an alternative.',
    '- For Dashboard-only steps (configuring webhooks or endpoints, copying `whsec_` signing secrets or polling URLs/tokens, replaying webhook deliveries, or creating/rotating API keys), lead with the verified Dashboard link and exact next steps on that page.',
    `- Use only verified Dashboard pages: \`${DASHBOARD_API_KEYS_URL}\`, \`${DASHBOARD_WEBHOOKS_URL}\` (parent page; include the remaining steps inside Webhooks), \`${DASHBOARD_ORIGIN}/charges/<id>\` or \`${DASHBOARD_ORIGIN}/payouts/<id>\` (only when \`<id>\` is a canonical UUID), or \`${DASHBOARD_PAYMENTS_URL}\`. Never link to the bare Dashboard homepage.`,
    `- Always state environment and account selection: ${dashboardSelectionNote(environment)} Dashboard URLs do not select environment or account.`,
    '- Never include API keys, tokens, secrets, or personal data in any URL; fall back to `/payments` when a payment ID is missing or unsafe.',
    '- Never open a browser automatically; open a Dashboard URL only when the developer explicitly chooses to.',
  ].join('\n');
}

export function isAllowedDashboardUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.startsWith(`${DASHBOARD_ORIGIN}/`)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin !== DASHBOARD_ORIGIN) return false;
  if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return false;
  if (url !== `${DASHBOARD_ORIGIN}${parsed.pathname}`) return false;
  if (STATIC_DASHBOARD_PATHS.has(parsed.pathname)) return true;
  const match = /^\/(charges|payouts)\/([^/]+)$/.exec(parsed.pathname);
  if (!match) return false;
  const rawId = match[2]!;
  return safeDashboardPaymentId(rawId) === rawId;
}

export function openDashboardUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isAllowedDashboardUrl(url)) return false;
  const safeEnv = safeSubprocessEnv(env, { platform });
  const command = platform === 'win32' ? 'powershell.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const bin = resolveExecutable(command, safeEnv, { platform });
  if (!bin) return false;
  const args = platform === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process $env:STRADDLE_WIZARD_URL']
    : [url];
  if (platform === 'win32') {
    for (const key of Object.keys(safeEnv)) {
      if (key.toUpperCase() === 'STRADDLE_WIZARD_URL') delete safeEnv[key];
    }
    safeEnv.STRADDLE_WIZARD_URL = url;
  }
  try {
    const child = spawn(bin, args, { stdio: 'ignore', detached: true, env: safeEnv, windowsHide: true });
    child.on('error', () => { });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
