import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { displayCommand } from './clients.ts';
import { dashboardApiKeysGuidance, dashboardPaymentGuidance, isAllowedDashboardUrl, safeDashboardResourceId } from './dashboard.ts';
import { safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import type { LiveLookupSubmitPayload } from './interactive-models.ts';
import { bundledCliBinary } from './straddle-cli.ts';
import type { Input, Output } from './terminal.ts';
import { resolveDisplayMode } from './tui-app.ts';
import { createInlinePrompter, type InlinePrompter } from './tui-prompt.ts';
import { sanitize } from './tui.ts';
import type { Action, View } from './workspace-screen.ts';

export const investigationOnlyOptions = {
  account: { type: 'string' }, 'integration-type': { type: 'string' }, limit: { type: 'string' },
  'external-id': { type: 'string' }, 'customer-id': { type: 'string' }, 'payment-status': { type: 'string' }, 'payment-type': { type: 'string' },
} as const;
export const investigationOptions = {
  env: { type: 'string' }, ...investigationOnlyOptions,
} as const;
// A key issued for the other environment never reaches the child process.
export const environments = {
  sandbox: {
    label: 'Sandbox', origin: 'https://sandbox.straddle.com', otherKey: /^sk_live_/i,
    preview: 'Environment: Sandbox (STRADDLE_ENVIRONMENT=sandbox)',
  },
  production: {
    label: 'Production', origin: 'https://production.straddle.com', otherKey: /^sk_test_/i,
    preview: 'Environment: PRODUCTION (STRADDLE_ENVIRONMENT=production — live account, read-only)',
  },
} as const;
export const integrations = { direct: 'Your account', saas: 'SaaS', marketplace: 'Marketplace' };
const filters = ['external-id', 'customer-id', 'payment-status', 'payment-type'] as const;
const statuses = ['created', 'scheduled', 'failed', 'cancelled', 'on_hold', 'pending', 'paid', 'reversed', 'validating'];
const paymentTypes = ['charge', 'payout'];
export const investigationChoices = {
  env: Object.keys(environments), 'integration-type': Object.keys(integrations), 'payment-status': statuses, 'payment-type': paymentTypes,
};
const liveArgs = ['--data-source', 'live', '--json', '--no-cache', '--no-input'];
const newestFirst = ['--sort-by', 'created_at', '--sort-order', 'desc'];
const credential = /\b(?:sk|pk|rk|whsec|paykey)_/i;
export const missingCli = 'Reinstall @straddlecom/wizard with `--include=optional` (without `--omit=optional`) to restore the bundled Straddle CLI.';

type Values = Partial<Record<keyof typeof investigationOptions, string>>;
export type Show = (view: View) => Promise<Action>;
type EnvironmentName = keyof typeof environments;
export type IntegrationType = keyof typeof integrations;
type Target = { kind: 'charge' | 'payout'; id: string } | { kind: 'payments'; limit: number; filters: string[] };
export type PlatformScope = { integrationType: 'direct'; accountId?: never } | { integrationType: 'saas' | 'marketplace'; accountId: string };
interface PlatformContext { readonly type?: IntegrationType; readonly current?: string }

export type InvestigationPlan = Readonly<PlatformScope & {
  environment: EnvironmentName; loopback: boolean; target: Target; cliArgs: readonly string[]; previewLines: readonly string[];
}>;

export interface PlatformScopeSnapshot {
  readonly integrationType?: IntegrationType;
  readonly currentAccount?: string;
  readonly error?: string;
}

export interface LiveLookupInput {
  readonly environment: EnvironmentName;
  readonly target:
  | {
    readonly kind: 'payments'; readonly limit?: number; readonly externalId?: string; readonly customerId?: string;
    readonly paymentStatus?: string; readonly paymentType?: string;
  }
  | { readonly kind: 'charge' | 'payout'; readonly id: string };
  readonly integrationType?: IntegrationType;
  readonly accountId?: string;
}

export type PreparedInvestigation =
  | { readonly ok: true; readonly plan: InvestigationPlan; readonly previewLines: readonly string[] }
  | { readonly ok: false; readonly message: string };

export class InvalidInput extends Error { }

// Merchants choose external IDs, and redact() reads a plain order number of 8 to 17 digits as an account number.
export function argument(value: string, name: string, merchantDefined = false) {
  if (!value.trim() || value.trimStart().startsWith('-') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new InvalidInput(`${name} requires a non-empty value without control characters or a leading dash.`);
  }
  if (credential.test(value) || (!merchantDefined && redact(value) !== value)) {
    throw new InvalidInput(`Remove credentials and sensitive details from ${name} before previewing a read.`);
  }
  return value;
}

export function account(value: string) {
  if (/\s/.test(value)) throw new InvalidInput('--account requires one embedded account ID without spaces.');
  return argument(value, '--account');
}

function targetFor(positionals: string[], values: Values): Target | undefined {
  const [kind, id] = positionals;
  if (kind !== 'payments') {
    if (values.limit !== undefined || filters.some(key => values[key] !== undefined)) {
      throw new InvalidInput('Use filters and --limit only with investigate payments.');
    }
    if (!kind && !positionals.length) return;
    if ((kind !== 'charge' && kind !== 'payout') || positionals.length !== 2 || !id || !/^[\w-]+$/.test(id)) {
      throw new InvalidInput('Use investigate charge <id>, investigate payout <id>, or investigate payments.');
    }
    return { kind, id: argument(id, `${kind} ID`) };
  }
  if (positionals.length !== 1) throw new InvalidInput('Use investigate payments without a positional ID.');
  const limit = values.limit ?? '10';
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 25) throw new InvalidInput('--limit must be an integer from 1 to 25.');
  const args: string[] = [];
  for (const key of filters) {
    const value = values[key];
    if (value === undefined) continue;
    if (key === 'payment-status' && !statuses.includes(value)) throw new InvalidInput(`Choose --payment-status from ${statuses.join(', ')}.`);
    if (key === 'payment-type' && !paymentTypes.includes(value)) throw new InvalidInput('Use --payment-type charge or payout.');
    args.push(`--${key}`, argument(value, `--${key}`, key === 'external-id'));
  }
  return { kind, limit: Number(limit), filters: args };
}

// Without --env, a target given on the command line follows the shell and defaults to Sandbox. The picker asks instead.
export function environmentFor(values: Values, env: NodeJS.ProcessEnv, prefilled: boolean): EnvironmentName | undefined {
  const name = values.env ?? (prefilled ? env.STRADDLE_ENVIRONMENT ?? 'sandbox' : undefined);
  if (name === undefined) return;
  if (name === 'sandbox' || name === 'production') return name;
  throw new InvalidInput(values.env === undefined
    ? 'STRADDLE_ENVIRONMENT must be sandbox or production. Pass --env sandbox or --env production to choose.'
    : 'Use --env sandbox or --env production.');
}

export function integrationFor(value: string | undefined): IntegrationType | undefined {
  if (value === undefined || value === 'direct' || value === 'saas' || value === 'marketplace') return value;
  throw new InvalidInput('Use --integration-type direct, saas or marketplace.');
}

export async function pickEnvironment(show: Show): Promise<EnvironmentName | undefined> {
  const pick = await show({
    kind: 'menu', title: 'Which environment do you want to read?', index: 0,
    items: [{ label: 'Sandbox', hint: 'Test data' }, { label: 'Production', hint: 'Live account, read-only' }],
  });
  if (pick.kind === 'choose') return pick.index === 1 ? 'production' : 'sandbox';
}

async function pickTarget(show: Show, label: string) {
  const pick = await show({
    kind: 'menu', title: `Check a ${label} payment`, items: [
      { label: 'Charge by ID' }, { label: 'Payout by ID' }, { label: 'Search recent payments', hint: 'One page of the 10 newest payments' },
    ]
  });
  if (pick.kind !== 'choose') return;
  if (pick.index === 2) return targetFor(['payments'], {});
  const kind = pick.index === 0 ? 'charge' : 'payout';
  const input = await show({ kind: 'input', title: `Enter the ${label} ${kind} ID` });
  if (input.kind === 'input') return targetFor([kind, input.value], {});
}

export function childEnvironment(name: EnvironmentName, env: NodeJS.ProcessEnv) {
  const { label, origin, otherKey } = environments[name];
  const key = env.STRADDLE_API_KEY;
  if (key && (key.length > 4096 || !/^[\x21-\x7e]+$/.test(key) || otherKey.test(key))) {
    throw new InvalidInput(`STRADDLE_API_KEY must be a ${label} key without spaces or line breaks.`);
  }
  const base = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '');
  const loopback = base !== undefined && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(base);
  if (base && base !== origin && !loopback) throw new InvalidInput(`Unset STRADDLE_BASE_URL or use the ${label} host ${origin}.`);
  const child = { ...env };
  // Windows reads environment names case-insensitively, so a differently cased duplicate must not override the pinned values.
  for (const variable of Object.keys(child)) {
    if (/^STRADDLE_(?:API_KEY|ENVIRONMENT|BASE_URL)$/i.test(variable)) delete child[variable];
  }
  child.STRADDLE_ENVIRONMENT = name;
  child.STRADDLE_BASE_URL = loopback ? base : origin;
  if (key) child.STRADDLE_API_KEY = key;
  return child;
}

// The home directory the Straddle CLI resolves its own files against.
export function cliHome(env: NodeJS.ProcessEnv) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
}

export function platformContext(env: NodeJS.ProcessEnv): PlatformContext {
  const file = env.STRADDLE_PLATFORM_CONFIG || (env.STRADDLE_CONFIG ? join(dirname(env.STRADDLE_CONFIG), 'platform.toml')
    : join(cliHome(env), '.config', 'straddle', 'platform.toml'));
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (field(error, 'code') === 'ENOENT') return {};
    throw new InvalidInput('Cannot read platform.toml. Check Straddle CLI configuration and file permissions.');
  }
  return parsePlatformContext(contents);
}

function parsePlatformContext(contents: string): PlatformContext {
  const context = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    // CLI login appends workspace metadata after the top-level scope.
    if (/^\s*\[\s*workspace\s*\]\s*(?:#.*)?$/.test(line)) break;
    const match = /^\s*(integration_type|current_account)\s*=\s*(['"])([^'"\\]*)\2\s*(?:#.*)?$/.exec(line);
    if (!match || context.has(match[1]!)) throw new InvalidInput('Cannot determine account scope from platform.toml. Check `straddle setup`.');
    context.set(match[1]!, match[3]!);
  }
  const saved = context.get('integration_type');
  const type = saved === 'account' ? 'direct' : saved === 'saas' || saved === 'marketplace' ? saved : undefined;
  if (saved && !type) throw new InvalidInput('Unknown integration type in platform.toml. Check `straddle setup`.');
  return { type, current: context.get('current_account') };
}

export function readPlatformScope(env: NodeJS.ProcessEnv): PlatformScopeSnapshot {
  try {
    const { type, current } = platformContext(env);
    return { ...(type ? { integrationType: type } : {}), ...(current ? { currentAccount: current } : {}) };
  } catch (error) {
    if (error instanceof InvalidInput) return { error: error.message };
    throw error;
  }
}

// The account scope, or the answer a read still needs before it can name one.
export function scopeFor(
  { type, current }: PlatformContext, requested: IntegrationType | undefined, accountId: string | undefined,
): PlatformScope | { missing: 'integration-type' } | { missing: 'account'; integrationType: 'saas' | 'marketplace' } {
  if (requested && type && type !== requested) throw new InvalidInput('The integration type conflicts with platform.toml. Check `straddle setup`.');
  const integrationType = requested ?? type;
  if (!integrationType) return { missing: 'integration-type' };
  if (integrationType === 'direct') {
    if (accountId !== undefined) throw new InvalidInput('Only a SaaS or Marketplace platform uses --account. Remove it to continue.');
    if (!type && current) throw new InvalidInput('The CLI has a saved acting account. Check `straddle setup` before you read your own account.');
    return { integrationType };
  }
  return accountId === undefined ? { missing: 'account', integrationType } : { integrationType, accountId: account(accountId) };
}

export function completeScope(context: PlatformContext, requested: IntegrationType | undefined, accountId: string | undefined): PlatformScope {
  const scope = scopeFor(context, requested, accountId);
  if (!('missing' in scope)) return scope;
  throw new InvalidInput(scope.missing === 'account'
    ? `Enter the ${integrations[scope.integrationType]} embedded account ID. This read requires an explicit --account.`
    : 'Choose your account, or a SaaS or Marketplace platform.');
}

export async function chooseScope(
  show: Show, context: PlatformContext, scope: ReturnType<typeof scopeFor>, accountId: string | undefined, label: string,
): Promise<PlatformScope | undefined> {
  while ('missing' in scope) {
    if (scope.missing === 'integration-type') {
      const choices = accountId === undefined ? ['direct', 'saas', 'marketplace'] as const : ['saas', 'marketplace'] as const;
      const pick = await show({
        kind: 'menu', title: `Which ${label} integration do you use?`, items: choices.map(key => ({
          label: key === 'direct' ? integrations[key] : `Platform (${integrations[key]})`,
        }))
      });
      if (pick.kind !== 'choose') return;
      scope = scopeFor(context, choices[pick.index], accountId);
    } else {
      const input = await show({ kind: 'input', title: `Enter the ${integrations[scope.integrationType]} embedded account ID`, lines: ['This read requires an explicit --account.'] });
      if (input.kind !== 'input') return;
      scope = scopeFor(context, scope.integrationType, input.value);
    }
  }
  return scope;
}

// A business with its own account has no scope to name.
function platformLabel({ integrationType, accountId }: PlatformScope): string[] {
  return accountId === undefined ? [] : [`Platform (${integrations[integrationType]}) · account ${accountId}`];
}

export function loopbackUrl(env: NodeJS.ProcessEnv) {
  return env.STRADDLE_BASE_URL?.startsWith('http:') ? env.STRADDLE_BASE_URL : undefined;
}

// Where a command runs: the pinned environment, any loopback host, and a platform's account.
export function scopePreview(environment: EnvironmentName, scope: PlatformScope, env: NodeJS.ProcessEnv): string[] {
  const loopback = loopbackUrl(env);
  return [
    environments[environment].preview,
    ...(loopback ? [`Loopback target: ${redact(sanitize(loopback))}`] : []),
    ...platformLabel(scope).map(label => `Scope: ${label}`),
  ];
}

function planFor(environment: EnvironmentName, scope: PlatformScope, target: Target, env: NodeJS.ProcessEnv): InvestigationPlan {
  const cliArgs = target.kind === 'payments'
    ? ['payments', ...liveArgs, '--page-size', String(target.limit), ...newestFirst, ...target.filters]
    : [`${target.kind}s`, 'get', target.id, ...liveArgs];
  if (scope.accountId) cliArgs.push('--account', scope.accountId);
  const previewLines = [
    ...scopePreview(environment, scope, env),
    `Command: ${displayCommand({ bin: 'straddle', args: cliArgs })}`,
    'Terminal only (masked live read · no LLM context · no local sync)',
    'Retries: the bundled CLI may repeat this read up to 3 times after HTTP 429 or 5xx.',
    'Fields: id, type, status, amount, payment_date, created_at, external_id, masked paykey, status_details (code/reason/source/message/changed_at), request ID and timestamp.',
  ];
  return { ...scope, environment, loopback: Boolean(loopbackUrl(env)), target, cliArgs, previewLines };
}

export function detail(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return redact(sanitize(text(value) ?? '').replace(/[\n\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')).trim() || 'not reported';
}

function paymentLines(row: unknown, target: Target) {
  const type = target.kind === 'payments' ? detail(field(row, 'payment_type')) : target.kind;
  const get = (key: string) => detail(field(row, key));
  const status = field(row, 'status_details');
  const paykey = text(field(row, 'paykey'));
  // The API masks paykeys as `af7***.02.******863`. Only the digits after the final mask are shown.
  const maskedDigits = paykey?.match(/[*•]+(\d{3,4})$/)?.[1];
  const externalId = text(field(row, 'external_id'));
  return [
    '', `${type} ${get('id')} · Status: ${get('status')}`,
    `Amount: ${get('amount')} ${get('currency')} (minor units) · Payment date: ${get('payment_date')}`,
    `Created: ${get('created_at')} · External ID: ${externalId && /^\d+$/.test(externalId) ? externalId : get('external_id')}`,
    `Paykey: ${paykey ? `****${maskedDigits ?? ''}` : 'not reported'}`,
    `Status details: ${['code', 'reason', 'source', 'message', 'changed_at'].map(key => `${key}: ${detail(field(status, key))}`).join(' · ')}`,
  ];
}

function count(meta: unknown, key: string) {
  const value = field(meta, key);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export interface RecoveryTarget { readonly environment: EnvironmentName; readonly loopback: boolean; readonly accountId?: string }

export function recoveryCommand({ environment, loopback }: RecoveryTarget, args: string[], platform = process.platform) {
  const command = displayCommand({ bin: 'straddle', args }, platform);
  // A saved CLI base URL overrides STRADDLE_ENVIRONMENT. Keep a loopback override in the shell, never in the command.
  const origin = environments[environment].origin;
  if (platform !== 'win32') return `${loopback ? '' : `STRADDLE_BASE_URL=${origin} `}STRADDLE_ENVIRONMENT=${environment} ${command}`;
  // PowerShell environment assignments outlive a script block. Restore them even if the command fails.
  const pin = loopback ? '' : `$oldUrl=$env:STRADDLE_BASE_URL; $env:STRADDLE_BASE_URL='${origin}'; `;
  const restore = loopback ? '' : '$env:STRADDLE_BASE_URL=$oldUrl; ';
  return `& { $oldEnv=$env:STRADDLE_ENVIRONMENT; try { ${pin}$env:STRADDLE_ENVIRONMENT='${environment}'; ${command} } finally { ${restore}$env:STRADDLE_ENVIRONMENT=$oldEnv } }`;
}

export function checkAuth(plan: RecoveryTarget) {
  return `Run \`${recoveryCommand(plan, ['doctor', '--verify-auth'])}\` to check ${environments[plan.environment].label} access, or check keys in Dashboard: ${dashboardApiKeysGuidance(plan.environment, plan.accountId)}`;
}

export interface InvestigationResult {
  readonly code: number;
  readonly lines: string[];
  readonly dashboardUrl?: string;
}

function formatResult(plan: InvestigationPlan, stdout: string, stderr: string): InvestigationResult {
  const envelope = parseJson(stdout);
  const results = field(envelope, 'results');
  const meta = field(results, 'meta');
  const data = field(results, 'data');
  const { target } = plan;
  const unexpected = { code: 1, lines: [`Unexpected response. The CLI did not return the requested live payment data. ${checkAuth(plan)}`] };
  if (field(field(envelope, 'meta'), 'source') !== 'live') return unexpected;
  const lines = [
    [environments[plan.environment].label, ...platformLabel(plan)].join(' · '), 'Source: live · straddle CLI · masked read · no local sync',
    `Request ID: ${detail(field(meta, 'api_request_id'))} · Timestamp: ${detail(field(meta, 'api_request_timestamp'))}`,
  ];
  const isPayment = (item: unknown) => Boolean(item) && typeof item === 'object' && !Array.isArray(item);
  let dashboard: ReturnType<typeof dashboardPaymentGuidance>;
  if (target.kind === 'payments') {
    if (field(results, 'response_type') !== 'array' || !Array.isArray(data) || data.length > target.limit || !data.every(isPayment)) return unexpected;
    const total = count(meta, 'total_items');
    const pages = count(meta, 'total_pages');
    const page = count(meta, 'page_number');
    const truncated = stderr.split('\n').some(line => field(parseJson(line), 'event') === 'truncated');
    lines.push(`Filters: ${target.filters.length ? displayCommand({ bin: 'payments', args: target.filters }) : 'none'}`,
      `Showing ${data.length} of ${total ?? 'unknown'} matching payments, newest first (page ${page ?? 'unknown'} of ${pages ?? 'unknown'}, capped at ${target.limit})`);
    if (truncated || (pages ?? 0) > 1 || (total ?? 0) > data.length) lines.push('Partial page. These results do not include all matching payments.');
    else if (total === undefined || pages === undefined) lines.push('The CLI did not report complete pagination. The total may be unknown.');
    else if (!data.length) lines.push('No matching payments.');
    for (const payment of data) lines.push(...paymentLines(payment, target));
    dashboard = dashboardPaymentGuidance({ environment: plan.environment, accountId: plan.accountId });
  } else {
    if (field(results, 'response_type') !== 'object' || !isPayment(data)) return unexpected;
    lines.push(...paymentLines(data, target));
    const paymentId = text(field(data, 'id')) ?? target.id;
    dashboard = dashboardPaymentGuidance({ environment: plan.environment, kind: target.kind, id: paymentId, accountId: plan.accountId });
  }
  lines.push('', `Dashboard: ${dashboard.line}`);
  return isAllowedDashboardUrl(dashboard.url) ? { code: 0, lines, dashboardUrl: dashboard.url } : { code: 0, lines };
}

// The CLI reports an API failure as `<method> <path> returned HTTP <status>: <body>`. The path and body can hold other numbers.
function failure(plan: InvestigationPlan, status: number | null, diagnostic: string) {
  const { environment, accountId } = plan;
  const { label } = environments[environment];
  const http = /\breturned HTTP (\d{3})\b/.exec(diagnostic)?.[1];
  if (http === '401') return `${label} returned 401. Check your credentials. ${checkAuth(plan)}`;
  if (http === '403') return `${label} returned 403. Check account permissions. ${checkAuth(plan)}`;
  if (http === '404') {
    const payments = dashboardPaymentGuidance({ environment, accountId });
    const account = safeDashboardResourceId(accountId);
    const recovery = accountId && !account
      ? 'Retry with a valid embedded account ID for `--account`'
      : `List recent payments with \`${recoveryCommand(plan, ['payments', '--data-source', 'live', ...(account ? ['--account', account] : [])])}\``;
    return `${label} returned 404. Check the payment ID, acting account, and environment. ${recovery}, or view in Dashboard: ${payments.line}`;
  }
  if (http === '429' || http?.startsWith('5')) return `${label} returned ${http}. Wait before trying again.`;
  if (status === 4 || /unauthenticated|not authenticated|credentials|api[_ -]?key/i.test(diagnostic)) {
    return `Pipe your ${label} key to \`straddle auth set-token --stdin\`, or get a key in Dashboard: ${dashboardApiKeysGuidance(environment, accountId)}`;
  }
  if (/ETIMEDOUT|timed? out|timeout|deadline exceeded/i.test(diagnostic)) return `The ${label} read timed out. Check your network connection.`;
  if (/unreachable|connection refused|no such host|dial tcp|ENOTFOUND|ECONN/i.test(diagnostic)) return `Cannot reach ${label}. Check your network connection and STRADDLE_BASE_URL.`;
  if (/ENOENT|EACCES/.test(diagnostic)) return missingCli;
  return `The bundled Straddle CLI could not read the payment. ${checkAuth(plan)}`;
}

export function retryNotice(stderr: string) {
  const retries = stderr.match(/^(?:rate limited, waiting|server error \d+, retrying)/gm)?.length;
  return retries ? [`The Straddle CLI retried this read ${retries} ${retries === 1 ? 'time' : 'times'} after HTTP 429 or 5xx.`] : [];
}

export function prepareInvestigation(input: LiveLookupInput, env: NodeJS.ProcessEnv): PreparedInvestigation {
  try {
    const { environment, target } = input;
    const child = childEnvironment(environment, env);
    const request = target.kind === 'payments'
      ? targetFor(['payments'], {
        limit: target.limit?.toString(), 'external-id': target.externalId, 'customer-id': target.customerId,
        'payment-status': target.paymentStatus, 'payment-type': target.paymentType,
      })
      : targetFor([target.kind, target.id], {});
    const scope = completeScope(platformContext(child), input.integrationType, input.accountId);
    const plan = planFor(environment, scope, request!, child);
    return { ok: true, plan, previewLines: plan.previewLines };
  } catch (error) {
    if (error instanceof InvalidInput) return { ok: false, message: error.message };
    throw error;
  }
}

export interface CliRun { readonly status: number | null; readonly problem: string; readonly stdout: string; readonly stderr: string }

export function runCli(
  path: string, args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal, limits = { timeout: 20_000, maxBuffer: 1_048_576 },
): Promise<CliRun> {
  return new Promise(resolve => {
    const child = execFile(path, [...args], { env, encoding: 'utf8', ...limits, windowsHide: true, signal }, (error, stdout, stderr) => {
      process.off('exit', stop);
      const code = error?.code;
      resolve({
        status: error ? typeof code === 'number' ? code : null : 0,
        problem: typeof code === 'string' ? code : error?.killed ? 'ETIMEDOUT' : '',
        stdout, stderr,
      });
    });
    const stop = () => { child.kill(); };
    process.once('exit', stop);
    child.stdin?.end();
  });
}

// Runs one approved read. The child environment is pinned again here, so no caller can pass an unchecked key or host.
export async function executeInvestigation(
  plan: InvestigationPlan, env: NodeJS.ProcessEnv, cli = bundledCliBinary(), signal?: AbortSignal,
): Promise<InvestigationResult> {
  if (cli.kind === 'missing') return { code: 1, lines: [`The bundled Straddle CLI is missing. To fix it, ${cli.fix}.`] };
  let child: NodeJS.ProcessEnv;
  try {
    child = childEnvironment(plan.environment, env);
  } catch (error) {
    if (error instanceof InvalidInput) return { code: 2, lines: [error.message] };
    throw error;
  }
  const { status, problem, stdout, stderr } = await runCli(cli.path, plan.cliArgs, safeSubprocessEnv(child), signal);
  const outcome: InvestigationResult = status === 0
    ? formatResult(plan, stdout, stderr)
    : { code: 1, lines: [failure(plan, status, `${problem}\n${stderr}\n${stdout}`)] };
  return { ...outcome, lines: [...retryNotice(stderr), ...outcome.lines] };
}

interface LookupRequest {
  readonly target?: Target;
  readonly environment?: EnvironmentName;
  readonly integrationType?: IntegrationType;
}

function requestFor(positionals: string[], values: Values, env: NodeJS.ProcessEnv): LookupRequest {
  const target = targetFor(positionals, values);
  if (values.account !== undefined) account(values.account);
  return { target, integrationType: integrationFor(values['integration-type']), environment: environmentFor(values, env, target !== undefined) };
}

export async function runInvestigation({ env, show, cli, positionals = [], values = {} }: {
  env: NodeJS.ProcessEnv; show?: Show; cli?: ReturnType<typeof bundledCliBinary>; positionals?: string[]; values?: Values;
}): Promise<InvestigationResult> {
  try {
    const { target: requested, integrationType, environment: preset } = requestFor(positionals, values, env);
    if (!show) {
      const environment = preset ?? 'sandbox';
      const { label, origin } = environments[environment];
      const command = requested?.kind === 'charge' ? 'straddle charges get <id>' : requested?.kind === 'payout' ? 'straddle payouts get <id>' : 'straddle payments';
      const dashboard = dashboardPaymentGuidance({
        environment,
        ...(requested?.kind === 'charge' || requested?.kind === 'payout' ? { kind: requested.kind, id: requested.id } : {}),
        accountId: values.account,
      });
      throw new InvalidInput(`Payment reads require interactive approval in a terminal. For scripts, use STRADDLE_ENVIRONMENT=${environment} STRADDLE_BASE_URL=${origin} ${command} --data-source live --no-cache --no-input with ${label} credentials. Platforms must include --account <id>. Or view in Dashboard: ${dashboard.line}`);
    }
    const context = platformContext(env);
    const initialScope = scopeFor(context, integrationType, values.account);
    const cancelled = { code: 0, lines: [] };
    const environment = preset ?? await pickEnvironment(show);
    if (!environment) return cancelled;
    const { label } = environments[environment];
    const child = childEnvironment(environment, env);
    const target = requested ?? await pickTarget(show, label);
    if (!target) return cancelled;
    const scope = await chooseScope(show, context, initialScope, values.account, label);
    if (!scope) return cancelled;
    const plan = planFor(environment, scope, target, child);
    const approval = await show({
      kind: 'review', title: `Preview ${label} payment read`, lines: [...plan.previewLines], index: 0, detour: true,
      items: [{ label: 'Cancel' }, { label: `Read once in ${label}` }],
    });
    if (approval.kind !== 'choose' || approval.index !== 1) return cancelled;
    return await executeInvestigation(plan, env, cli);
  } catch (error) {
    if (error instanceof InvalidInput) return { code: 2, lines: [error.message] };
    throw error;
  }
}

// Asks the same questions one line at a time. The preview is a yes or no question that Enter answers with No.
export function inlineShow(prompts: InlinePrompter, say: (line: string) => void): Show {
  return async view => {
    if (view.kind === 'review') {
      say(view.title);
      for (const line of view.lines ?? []) say(line);
      const approved = await prompts.confirm({ message: `${view.items![1]!.label}?`, defaultValue: false });
      return approved ? { kind: 'choose', index: 1 } : { kind: 'back' };
    }
    for (const line of view.lines ?? []) say(line);
    if (view.kind === 'input') {
      const value = await prompts.text({ message: view.title });
      return value === null ? { kind: 'back' } : { kind: 'input', value };
    }
    // The prompt matches a typed number against values before positions, so a value must not look like a number.
    const items = view.items!.map(({ label, hint }) => ({ value: label, label: hint ? `${label} · ${hint}` : label }));
    const value = await prompts.select({ message: view.title, items });
    return value === null ? { kind: 'back' } : { kind: 'choose', index: items.findIndex(item => item.value === value) };
  };
}

export interface InvestigationCommand {
  readonly env: NodeJS.ProcessEnv;
  readonly positionals: string[];
  readonly values: Values;
  readonly plain?: boolean;
  readonly cli?: ReturnType<typeof bundledCliBinary>;
  readonly input?: Input;
  readonly output?: Output;
}

// `straddle-wizard investigate`. A full terminal shows the form only for what the command left out; a complete command
// goes straight to its preview.
export async function runInvestigationCommand(
  { env, positionals, values, plain, cli, input = process.stdin, output = process.stdout }: InvestigationCommand,
): Promise<InvestigationResult> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return runInvestigation({ env, positionals, values, cli });
  const prompts = createInlinePrompter({ input, output, plain, env });
  const say = (line: string) => { output.write(`${sanitize(line)}\n`); };
  if (resolveDisplayMode({ input, output, plain, env }) !== 'tui') {
    return runInvestigation({ env, positionals, values, cli, show: inlineShow(prompts, say) });
  }
  let request: LookupRequest;
  let scope: ReturnType<typeof scopeFor>;
  try {
    request = requestFor(positionals, values, env);
    scope = scopeFor(platformContext(env), request.integrationType, values.account);
  } catch (error) {
    if (error instanceof InvalidInput) return { code: 2, lines: [error.message] };
    throw error;
  }
  const { target, environment } = request;
  if (target && !('missing' in scope)) {
    return runInvestigation({ env, positionals, values, cli, show: inlineShow(prompts, say) });
  }
  // The form doesn't edit command-line filters. Keep them on both the preview and the approved read.
  const prepare = (payload: LiveLookupSubmitPayload) => prepareInvestigation(payload.target.kind === 'payments' ? {
    ...payload,
    target: {
      ...payload.target, externalId: values['external-id'], customerId: values['customer-id'],
      paymentStatus: values['payment-status'], paymentType: values['payment-type'],
    },
  } : payload, env);
  const { runLiveLookupTui } = await import('./investigate-tui.ts');
  const payload = await runLiveLookupTui({
    input, output, env, environment, scopeInfo: 'integrationType' in scope ? { integrationType: scope.integrationType } : {},
    presetTarget: target?.kind === 'payments' ? { kind: 'payments', limit: target.limit } : target,
    presetIntegrationType: request.integrationType, presetAccountId: values.account,
    preview: chosen => {
      const prepared = prepare(chosen);
      return prepared.ok ? { ok: true, lines: prepared.previewLines } : prepared;
    },
  });
  if (!payload) return { code: 0, lines: [] };
  const prepared = prepare(payload);
  if (!prepared.ok) return { code: 2, lines: [prepared.message] };
  const reading = prompts.spinner({ message: `Reading ${environments[payload.environment].label}…` });
  try {
    return await executeInvestigation(prepared.plan, env, cli);
  } finally {
    reading.stop();
  }
}
