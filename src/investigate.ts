import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { displayCommand } from './clients.ts';
import { safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import { sandboxEnv, validSandboxKey } from './sandbox.ts';
import { bundledCliBinary } from './straddle-cli.ts';
import { sanitize } from './tui.ts';
import type { Action, View } from './workspace-screen.ts';

export const investigationOptions = {
  account: { type: 'string' }, 'integration-type': { type: 'string' }, limit: { type: 'string' },
  'external-id': { type: 'string' }, 'customer-id': { type: 'string' }, 'payment-status': { type: 'string' }, 'payment-type': { type: 'string' },
} as const;
const filters = ['external-id', 'customer-id', 'payment-status', 'payment-type'] as const;
const statuses = ['created', 'scheduled', 'failed', 'cancelled', 'on_hold', 'pending', 'paid', 'reversed', 'validating'];
const integrations = { direct: 'Direct', saas: 'SaaS', marketplace: 'Marketplace' };
const liveArgs = ['--data-source', 'live', '--json', '--no-cache', '--no-input'];
const missingCli = 'Reinstall @straddlecom/wizard with `--include=optional` (without `--omit=optional`) to restore the bundled Straddle CLI.';
const checkAuth = 'Check Sandbox access with `straddle doctor --verify-auth`.';

type Values = Partial<Record<keyof typeof investigationOptions, string>>;
type Show = (view: View) => Promise<Action>;
type Target = { kind: 'charge' | 'payout'; id: string } | { kind: 'payments'; limit: number; filters: string[] };
type Scope = { integrationType: 'direct'; accountId?: never } | { integrationType: 'saas' | 'marketplace'; accountId: string };
type InvestigationPlan = Readonly<Scope & { target: Target; cliArgs: readonly string[]; previewLines: string[] }>;

class InvalidInput extends Error { }

function argument(value: string, name: string) {
  if (!value.trim() || value.trimStart().startsWith('-') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new InvalidInput(`${name} requires a non-empty value without control characters or a leading dash.`);
  }
  if (redact(value) !== value || /\b(?:sk|pk|rk|whsec|paykey)_/i.test(value)) {
    throw new InvalidInput(`Remove credentials and sensitive details from ${name} before previewing a read.`);
  }
  return value;
}

function account(value: string) {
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
    if (key === 'payment-type' && value !== 'charge' && value !== 'payout') throw new InvalidInput('Use --payment-type charge or payout.');
    args.push(`--${key}`, argument(value, `--${key}`));
  }
  return { kind, limit: Number(limit), filters: args };
}

async function pickTarget(show: Show) {
  const pick = await show({
    kind: 'menu', title: 'Check a Sandbox payment', items: [
      { label: 'Charge by ID' }, { label: 'Payout by ID' }, { label: 'Search recent payments', hint: 'One page of up to 10 payments' },
    ]
  });
  if (pick.kind !== 'choose') return;
  if (pick.index === 2) return targetFor(['payments'], {});
  const kind = pick.index === 0 ? 'charge' : 'payout';
  const input = await show({ kind: 'input', title: `Enter the Sandbox ${kind} ID` });
  if (input.kind === 'input') return targetFor([kind, input.value], {});
}

function childEnvironment(env: NodeJS.ProcessEnv) {
  const key = env.STRADDLE_API_KEY;
  if (key && !validSandboxKey(key)) throw new InvalidInput('Use a Sandbox key without spaces or line breaks in STRADDLE_API_KEY.');
  if (env.STRADDLE_ENVIRONMENT !== undefined && env.STRADDLE_ENVIRONMENT !== 'sandbox') {
    throw new InvalidInput('This read is Sandbox only. Set STRADDLE_ENVIRONMENT=sandbox.');
  }
  const child = sandboxEnv(env);
  const base = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '');
  if (base && base !== child.STRADDLE_BASE_URL) {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(base)) {
      throw new InvalidInput('Unset STRADDLE_BASE_URL or use the Sandbox host https://sandbox.straddle.com.');
    }
    child.STRADDLE_BASE_URL = base;
  }
  if (key) child.STRADDLE_API_KEY = key;
  return child;
}

function platformContext(env: NodeJS.ProcessEnv) {
  const home = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
  const file = env.STRADDLE_PLATFORM_CONFIG || (env.STRADDLE_CONFIG ? join(dirname(env.STRADDLE_CONFIG), 'platform.toml')
    : join(home ?? '', '.config', 'straddle', 'platform.toml'));
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (field(error, 'code') === 'ENOENT') return {};
    throw new InvalidInput('Cannot read platform.toml. Check Straddle CLI configuration and file permissions.');
  }
  const context = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const match = /^\s*(integration_type|current_account)\s*=\s*(['"])([^'"\\]*)\2\s*(?:#.*)?$/.exec(line);
    if (!match || context.has(match[1]!)) throw new InvalidInput('Cannot determine account scope from platform.toml. Check `straddle setup`.');
    context.set(match[1]!, match[3]!);
  }
  const type = context.get('integration_type');
  if (type && !['account', 'saas', 'marketplace'].includes(type)) {
    throw new InvalidInput('Unknown integration type in platform.toml. Check `straddle setup`.');
  }
  return { type: type === 'account' ? 'direct' : type, current: context.get('current_account') };
}

async function chooseScope(show: Show, env: NodeJS.ProcessEnv, values: Values): Promise<Scope | undefined> {
  const { type, current } = platformContext(env);
  const requested = values['integration-type'];
  if (requested && type && type !== requested) throw new InvalidInput('The integration type conflicts with platform.toml. Check `straddle setup`.');
  let integrationType = requested ?? type;
  if (!integrationType) {
    const choices = values.account === undefined ? ['direct', 'saas', 'marketplace'] as const : ['saas', 'marketplace'] as const;
    const pick = await show({
      kind: 'menu', title: 'Which Sandbox integration do you use?', items: choices.map(key => ({
        label: key === 'direct' ? 'Direct account' : `Platform (${integrations[key]})`,
      }))
    });
    if (pick.kind !== 'choose') return;
    integrationType = choices[pick.index];
  }
  if (integrationType === 'direct') {
    if (values.account !== undefined) throw new InvalidInput('Direct accounts cannot use --account. Remove it to continue.');
    if (!type && current) throw new InvalidInput('The CLI has a saved acting account. Check `straddle setup` before a Direct read.');
    return { integrationType };
  }
  if (integrationType !== 'saas' && integrationType !== 'marketplace') throw new InvalidInput('Check the integration type in platform.toml.');
  let accountId = values.account;
  if (accountId === undefined) {
    const input = await show({ kind: 'input', title: `Enter the ${integrations[integrationType]} embedded account ID`, lines: ['This read requires an explicit --account.'] });
    if (input.kind !== 'input') return;
    accountId = account(input.value);
  }
  return { integrationType, accountId };
}

function scopeLabel(scope: Scope) {
  return scope.integrationType === 'direct' ? 'Direct account (no Straddle-Account-Id header)'
    : `Platform (${integrations[scope.integrationType]}) · account ${scope.accountId}`;
}

function planFor(scope: Scope, target: Target, env: NodeJS.ProcessEnv): InvestigationPlan {
  const cliArgs = target.kind === 'payments'
    ? ['payments', ...liveArgs, '--page-size', String(target.limit), ...target.filters]
    : [`${target.kind}s`, 'get', target.id, ...liveArgs];
  if (scope.accountId) cliArgs.push('--account', scope.accountId);
  const previewLines = [
    'Sandbox (STRADDLE_ENVIRONMENT=sandbox)',
    ...(env.STRADDLE_BASE_URL?.startsWith('http:') ? [`Loopback target: ${redact(sanitize(env.STRADDLE_BASE_URL))}`] : []),
    `Scope: ${scopeLabel(scope)}`,
    `Command: ${displayCommand({ bin: 'straddle', args: cliArgs })}`,
    'Terminal only (masked live read · no LLM context · no local sync)',
    'Fields: id, type, status, amount, payment_date, created_at, external_id, masked paykey, status_details (code/reason/source/message/changed_at), request ID and timestamp.',
  ];
  return { ...scope, target, cliArgs, previewLines };
}

function detail(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return redact(sanitize(text(value) ?? '').replace(/[\n\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')).trim() || 'not reported';
}

function paymentLines(row: unknown, target: Target) {
  const type = target.kind === 'payments' ? detail(field(row, 'payment_type')) : target.kind;
  const get = (key: string) => detail(field(row, key));
  const status = field(row, 'status_details');
  const paykey = text(field(row, 'paykey'));
  const lastFour = paykey?.match(/[*•]+(\d{4})$/)?.[1];
  return [
    '', `${type} ${get('id')} · Status: ${get('status')}`,
    `Amount: ${get('amount')} ${get('currency')} (minor units) · Payment date: ${get('payment_date')}`,
    `Created: ${get('created_at')} · External ID: ${get('external_id')}`,
    `Paykey: ${paykey ? `****${lastFour ?? ''}` : 'not reported'}`,
    `Status details: ${['code', 'reason', 'source', 'message', 'changed_at'].map(key => `${key}: ${detail(field(status, key))}`).join(' · ')}`,
  ];
}

function count(meta: unknown, key: string) {
  const value = field(meta, key);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function formatResult(plan: InvestigationPlan, stdout: string, stderr: string) {
  const envelope = parseJson(stdout);
  const results = field(envelope, 'results');
  const meta = field(results, 'meta');
  const data = field(results, 'data');
  const { target } = plan;
  const unexpected = { code: 1, lines: [`Unexpected response. The CLI did not return the requested live payment data. ${checkAuth}`] };
  if (field(field(envelope, 'meta'), 'source') !== 'live') return unexpected;
  const lines = [
    `Sandbox · ${scopeLabel(plan)}`, 'Source: live · straddle CLI · masked read · no local sync',
    `Request ID: ${detail(field(meta, 'api_request_id'))} · Timestamp: ${detail(field(meta, 'api_request_timestamp'))}`,
  ];
  const isPayment = (item: unknown) => Boolean(item) && typeof item === 'object' && !Array.isArray(item);
  if (target.kind === 'payments') {
    if (field(results, 'response_type') !== 'array' || !Array.isArray(data) || data.length > target.limit || !data.every(isPayment)) return unexpected;
    const total = count(meta, 'total_items');
    const pages = count(meta, 'total_pages');
    const page = count(meta, 'page_number');
    const truncated = stderr.split('\n').some(line => field(parseJson(line), 'event') === 'truncated');
    lines.push(`Filters: ${target.filters.length ? displayCommand({ bin: 'payments', args: target.filters }) : 'none'}`,
      `Showing ${data.length} of ${total ?? 'unknown'} matching payments (page ${page ?? 'unknown'} of ${pages ?? 'unknown'}, capped at ${target.limit})`);
    if (truncated || (pages ?? 0) > 1 || (total ?? 0) > data.length) lines.push('Partial page. These results do not include all matching payments.');
    else if (total === undefined || pages === undefined) lines.push('The CLI did not report complete pagination. The total may be unknown.');
    else if (!data.length) lines.push('No matching payments.');
    for (const payment of data) lines.push(...paymentLines(payment, target));
  } else {
    if (field(results, 'response_type') !== 'object' || !isPayment(data)) return unexpected;
    lines.push(...paymentLines(data, target));
  }
  return { code: 0, lines };
}

function failure(status: number | null, diagnostic: string) {
  if (/\b404\b/i.test(diagnostic)) return 'Sandbox returned 404. Check the payment ID and acting account.';
  if (/\b403\b|forbidden/i.test(diagnostic)) return `Sandbox returned 403. Check account permissions. ${checkAuth}`;
  if (/\b401\b|unauthorized/i.test(diagnostic)) return `Sandbox returned 401. Check your credentials. ${checkAuth}`;
  if (status === 4 || /unauthenticated|not authenticated|credentials|api[_ -]?key/i.test(diagnostic)) return 'Set Sandbox credentials with `straddle auth set-token`.';
  if (/ETIMEDOUT|timed? out|timeout|deadline exceeded/i.test(diagnostic)) return 'The Sandbox read timed out. Check your network connection.';
  if (/unreachable|connection refused|no such host|dial tcp|ENOTFOUND|ECONN/i.test(diagnostic)) return 'Cannot reach Sandbox. Check your network connection and STRADDLE_BASE_URL.';
  if (/ENOENT|EACCES/.test(diagnostic)) return missingCli;
  return `The bundled Straddle CLI could not read the payment. ${checkAuth}`;
}

export async function runInvestigation({ env, show, cli, positionals = [], values = {} }: {
  env: NodeJS.ProcessEnv; show?: Show; cli?: ReturnType<typeof bundledCliBinary>; positionals?: string[]; values?: Values;
}) {
  try {
    const requested = targetFor(positionals, values);
    if (values.account !== undefined) account(values.account);
    if (values['integration-type'] !== undefined && !Object.hasOwn(integrations, values['integration-type'])) {
      throw new InvalidInput('Use --integration-type direct, saas or marketplace.');
    }
    if (!show) {
      const command = requested?.kind === 'charge' ? 'straddle charges get <id>' : requested?.kind === 'payout' ? 'straddle payouts get <id>' : 'straddle payments';
      throw new InvalidInput(`Sandbox reads require interactive approval in a terminal. For scripts, use STRADDLE_ENVIRONMENT=sandbox STRADDLE_BASE_URL=https://sandbox.straddle.com ${command} --data-source live --no-cache --no-input with Sandbox credentials. Platforms must include --account <id>.`);
    }
    const child = childEnvironment(env);
    const cancelled = { code: 0, lines: [] };
    const target = requested ?? await pickTarget(show);
    if (!target) return cancelled;
    const scope = await chooseScope(show, child, values);
    if (!scope) return cancelled;
    const plan = planFor(scope, target, child);
    const approval = await show({
      kind: 'review', title: 'Preview Sandbox payment read', lines: plan.previewLines, index: 0, detour: true,
      items: [{ label: 'Cancel' }, { label: 'Read once in Sandbox' }],
    });
    if (approval.kind !== 'choose' || approval.index !== 1) return cancelled;
    cli ??= bundledCliBinary();
    if (cli.kind === 'missing') return { code: 1, lines: [missingCli] };
    const result = spawnSync(cli.path, plan.cliArgs, {
      env: safeSubprocessEnv(child), encoding: 'utf8', timeout: 20_000, maxBuffer: 1_048_576,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.status !== 0 || result.error) {
      const message = failure(result.status, `${field(result.error, 'code')}\n${result.stderr}\n${result.stdout}`);
      return { code: 1, lines: [message] };
    }
    return formatResult(plan, result.stdout, result.stderr);
  } catch (error) {
    if (error instanceof InvalidInput) return { code: 2, lines: [error.message] };
    throw error;
  }
}
