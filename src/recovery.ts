import { CLIENT_LABEL, LOGIN_COMMAND, type ClientName } from './clients.ts';
import { wizardCmd } from './command.ts';
import type { StraddleConfiguration } from './configuration.ts';
import type { ObservedEvent, ReportedMarker } from './events.ts';
import { redact } from './log.ts';
import { header, section, tableRows } from './markdown.ts';
import { ADD_INTEGRATION_REPORT, ADD_TEST_EVIDENCE, skillRoute, type SkillName } from './programs.ts';
import { latestTestRun, nextStep, runningAppRows, statusLine, testEvidenceIncompleteReason, type StepProgress } from './progress.ts';
import type { Choices, Receipt } from './receipt.ts';
import { modelMatches, sandboxConflict, workspaceAccess, type SandboxConflict, type SandboxSession } from './sandbox.ts';
import { sanitize } from './tui.ts';

export type StopRecoveryKind =
  | 'sandbox-auth'
  | 'mcp-oauth'
  | 'agent-auth'
  | 'config'
  | 'plan-approval'
  | 'step-blocked'
  | 'aborted'
  | 'complete';

export interface StopRecovery {
  readonly kind: StopRecoveryKind;
  readonly step: SkillName | null;
  readonly stepTitle: string;
  readonly headline: string;
  readonly summary: string;
  readonly action: string;
  readonly signInTarget?: string;
  readonly signInReason?: string;
  readonly canReconnectSandbox: boolean;
  readonly canRetryStep: boolean;
  readonly keptAnswers: readonly string[];
  readonly recheckItems: readonly string[];
  readonly permissionNote: string;
  readonly plainContinueHint: string;
}

export type StopRecoveryTone = 'danger' | 'warning' | 'success';
export type StopRecoveryActionId = 'reconnect' | 'retry' | 'report' | 'log' | 'edit' | 'stop';

export interface StopRecoveryActionOption {
  readonly id: StopRecoveryActionId;
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly primary?: boolean;
}

export interface StopRecoveryViewModel {
  readonly kind: StopRecoveryKind;
  readonly tone: StopRecoveryTone;
  readonly step: SkillName | null;
  readonly stepTitle: string;
  readonly headline: string;
  readonly summary: string;
  readonly action: string;
  readonly signInTarget?: string;
  readonly signInReason?: string;
  readonly recheckItems: readonly string[];
  readonly keptAnswers: readonly string[];
  readonly changedFiles: readonly string[];
  readonly permissionNote: string;
  readonly plainContinueHint: string;
  readonly canReconnectSandbox: boolean;
  readonly canRetryStep: boolean;
  readonly completedSteps: number;
  readonly totalSteps: number;
  readonly stepSummary?: string;
  readonly actions: readonly StopRecoveryActionOption[];
}

export interface BuildStopRecoveryViewOptions {
  readonly items?: readonly StepProgress[];
  readonly changedFiles?: readonly string[];
  readonly continueCommand?: string;
  readonly hasReport?: boolean;
  readonly canOpenLog?: boolean;
  readonly canEditAnswers?: boolean;
  readonly stopLabel?: string;
}

const RETRY_PERMISSION_NOTE = 'Retrying resumes from this step without repeating the interview. It never counts as approving a plan, permission to edit files, or permission for any Sandbox write.';
const COMPLETE_PERMISSION_NOTE = 'No further writes or approvals are needed. Review the changed files and checklist before you merge.';

const NON_BLOCKING_RESULT = /^(?:pass(?:ed)?|ok|ready|search passed|warning\b|warn\b|n\/a\b)/i;
const OMITTED_SCENARIO = /\b(?:skipped|declined|optional|not required|not applicable)\b/i;
const OMITTED_CHECK = new RegExp(`\\bnot run\\b|${OMITTED_SCENARIO.source}`, 'i');
const PLACEHOLDER_CELL = /^(?:none|-|n\/a|\.+)$/i;
const NETWORK_OR_SERVER_FAILURE = /\b(?:429|5\d\d|timeout|timed out|econnrefused|enotfound|econnreset|network|unreachable|dns|offline|rate[ -]?limit(?:ed|ing|s)?|too many requests)\b/i;
const ACCOUNT_CONFLICT = /\b(?:account conflict|account mismatch|conflicting accounts?|wrong account|could not verify (?:sandbox |production )?account scope)\b|account scope.*(?:mismatch|conflict|disagree|does not match)/i;
const DENIED_ACCESS = /\b(?:denied access|declined approval)\b/i;
const FORBIDDEN = /\b(?:403|forbidden)\b/i;

interface AuthSignal { readonly code: '401' | '403'; readonly detail: string }
interface ConfigSignal { readonly kind: 'env-or-host' | 'live-key' | 'model-mismatch' | 'account-conflict'; readonly detail: string }

interface StopContext {
  readonly step: SkillName | null;
  readonly stepTitle: string;
  readonly keptAnswers: readonly string[];
  readonly planOnly: boolean;
  readonly production: boolean;
  readonly program: Receipt['program'];
  readonly continueCommand: string;
}

interface StopDraft {
  readonly kind: StopRecoveryKind;
  readonly headline: string;
  readonly summary: string;
  readonly action: string;
  readonly signInTarget?: string;
  readonly signInReason?: string;
  readonly canReconnectSandbox?: boolean;
  readonly canRetryStep?: boolean;
  readonly recheckItems: readonly string[];
  readonly permissionNote?: string;
  readonly plainContinueHint?: string;
  readonly step?: SkillName | null;
}

// Strip terminal escape/control sequences first so ANSI codes cannot split a secret across redaction rules.
function cleanUntrusted(raw: string): string {
  return redact(sanitize(raw)).replace(/\s+/g, ' ').trim();
}

function cleanLine(raw: string): string {
  return sanitize(raw).replace(/\s+/g, ' ').trim();
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const item = cleanLine(raw);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseStatusHeader(sanitizedText: string): { word: string; detail: string } {
  const raw = header(sanitizedText, 'Status') ?? '';
  const open = raw.indexOf('(');
  const word = (open >= 0 ? raw.slice(0, open) : raw).trim().toLowerCase();
  const detail = open >= 0 ? raw.slice(open + 1).replace(/\)\s*$/, '').trim() : '';
  return { word, detail };
}

function sectionBullets(sanitizedText: string, heading: string): string[] {
  const out: string[] = [];
  for (const line of section(sanitizedText, heading)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('|')) continue;
    const stripped = trimmed.replace(/^(?:[-*]|\d+\.)\s+/, '').trim();
    if (stripped && !/^none\.?$/i.test(stripped)) out.push(stripped);
  }
  return out;
}

function classifyHttpAuthCode(detail: string): AuthSignal['code'] | 'other' {
  if (NETWORK_OR_SERVER_FAILURE.test(detail)) return 'other';
  const status = /\b4\d\d\b/.exec(detail)?.[0];
  if (status) return status === '401' || status === '403' ? status : 'other';
  if (/\bforbidden\b|insufficient permissions?|permission denied|access denied|account scope|wrong account/i.test(detail)) return '403';
  if (/\bunauthorized\b|\bexpired\b|invalid (?:token|key|credentials?)|revoked|re-?authenticate|not authenticated|\bauth(?:entication)? failed/i.test(detail)) return '401';
  return 'other';
}

function rowMentions(row: Record<string, string>, pattern: RegExp): boolean {
  for (const column in row) {
    if (pattern.test(row[column]!)) return true;
  }
  return false;
}

function isNonBlockingCheck(result: string, row?: Record<string, string>): boolean {
  if (row ? rowMentions(row, FORBIDDEN) : FORBIDDEN.test(result)) return false;
  return NON_BLOCKING_RESULT.test(result) || (row ? rowMentions(row, OMITTED_CHECK) : OMITTED_CHECK.test(result));
}

function extractNoPermittedRoute(text: string): string | null {
  const match = /\bno permitted route\s*\(([^)]+)\)/i.exec(text);
  if (match?.[1]) return cleanUntrusted(match[1]);
  return /\bno permitted route\b/i.test(text) ? cleanUntrusted(text) : null;
}

function missingCapabilityDraft(
  capability: string,
  stepTitle: string,
  managedMcp: boolean,
  report: string,
): StopDraft {
  const cleaned = cleanUntrusted(capability);
  const label = cleaned || 'required capability';
  const routes: string[] = [];
  if (/\bcli\b/i.test(label)) routes.push('install the Straddle CLI or run `straddle auth login`');
  if (/\b(?:api mcp|straddle-api|mcp stdio)\b/i.test(label)) {
    routes.push(managedMcp || /\b(?:managed|stdio)\b/i.test(label)
      ? 'restart the Wizard session with `straddle mcp stdio` available'
      : 'reconnect `straddle-api` in your coding agent');
  }
  if (/\b(?:docs|documentation|llms\.txt)\b/i.test(label)) routes.push('check network access to https://straddle-build-straddle-openapi.apidocumentation.com/llms.txt');
  if (/\bsdk\b/i.test(label)) routes.push('install the Straddle SDK in your project');
  const restore = routes.length ? routes.join(' or ') : `enable ${label} in your project or coding agent`;
  return {
    kind: 'step-blocked',
    headline: `No permitted route for ${stepTitle}`,
    summary: `${stepTitle} cannot continue because there is no permitted route (${label}).`,
    action: `To restore access, ${restore}, then retry ${stepTitle} without starting over.`,
    canReconnectSandbox: false,
    canRetryStep: true,
    recheckItems: [label, report],
  };
}

function deniedAccessDraft(
  detail: string,
  stepTitle: string,
  extraRecheck: readonly string[] = [],
): StopDraft {
  const cleaned = cleanUntrusted(detail);
  const declined = /\bdeclined approval\b/i.test(cleaned);
  return {
    kind: 'step-blocked',
    headline: declined ? `${stepTitle} stopped (approval declined)` : `${stepTitle} denied access`,
    summary: declined
      ? `${stepTitle} stopped because a required approval was declined (${cleaned}). Wizard will not bypass or relax the approval.`
      : `${stepTitle} was denied access (${cleaned}). Wizard will not route around a denial or relax an approval.`,
    action: declined
      ? `Approve the required step when ready, then retry ${stepTitle} without starting over.`
      : `Check account permissions and selection in Straddle Dashboard, then retry ${stepTitle} without starting over.`,
    canReconnectSandbox: false,
    canRetryStep: true,
    recheckItems: [declined ? 'Required approval' : 'Account permissions and selection', ...extraRecheck],
  };
}

// Commas inside a check's details belong to that check, e.g. "failed (OAuth, HTTP 503)".
function setupStatusItems(detail: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= detail.length; i++) {
    if (detail[i] === '(') depth++;
    else if (detail[i] === ')' && depth > 0) depth--;
    else if (i === detail.length || (detail[i] === ',' && depth === 0)) {
      const item = detail.slice(start, i).trim();
      if (item) items.push(item);
      start = i + 1;
    }
  }
  return items;
}

function isBlockingFailureResult(result: string): boolean {
  return /^(?:fail(?:ed)?|missing|blocked|not registered|error|invalid|mismatch|conflicting|unsupported|unknown)\b/i.test(result)
    || /\bconfiguration failure\b/i.test(result);
}

function sandboxAuthDraft(
  auth: AuthSignal | 'missing',
  stepTitle: string,
  checkLabel: string,
  extraRecheck: readonly string[] = [],
): StopDraft {
  if (auth === 'missing') {
    return {
      kind: 'sandbox-auth',
      headline: 'Straddle Sandbox sign-in needed',
      summary: `${stepTitle} needs Straddle Sandbox credentials, and no Sandbox API key or Straddle CLI Sandbox login is configured.`,
      action: `Sign in to Straddle Sandbox with \`straddle auth login\` or enter a Sandbox API key, then retry ${stepTitle} without starting over.`,
      signInTarget: 'Straddle Sandbox',
      signInReason: `${stepTitle} requires Straddle Sandbox credentials to authenticate Sandbox requests.`,
      canReconnectSandbox: true,
      recheckItems: ['Sandbox API key / Straddle CLI login', checkLabel, ...extraRecheck],
    };
  }
  if (auth.code === '403') {
    return {
      kind: 'sandbox-auth',
      headline: 'Sandbox request rejected (HTTP 403)',
      summary: `The required Sandbox request was rejected with HTTP 403 (${auth.detail}). Your Sandbox account permissions or selected account may not allow this request.`,
      action: `Check Sandbox account permissions and account selection in Straddle Dashboard, or reconnect with a Sandbox key or CLI login that has access, then retry ${stepTitle} without starting over.`,
      signInTarget: 'Straddle Sandbox (account with required permissions)',
      signInReason: 'The Sandbox request returned HTTP 403 (forbidden). Confirm you selected the right Sandbox account and permissions, or switch to a Sandbox key or CLI login with access.',
      canReconnectSandbox: true,
      recheckItems: ['Sandbox account permissions and selection', checkLabel, ...extraRecheck],
    };
  }
  return {
    kind: 'sandbox-auth',
    headline: 'Straddle Sandbox connection expired or unauthorized',
    summary: `The required Sandbox connection expired or could not authenticate (${auth.detail}).`,
    action: `Sign in to Straddle Sandbox again with \`straddle auth login\` or enter a valid Sandbox API key, then retry ${stepTitle} without starting over.`,
    signInTarget: 'Straddle Sandbox',
    signInReason: `${stepTitle} requires a valid Straddle Sandbox connection, and the current credentials expired or failed authentication.`,
    canReconnectSandbox: true,
    recheckItems: ['Straddle Sandbox sign-in / API key check', checkLabel, ...extraRecheck],
  };
}

function mcpOauthDraft(auth: AuthSignal, stepTitle: string, managedMcp: boolean, report: string): StopDraft {
  const check = stepTitle === 'Setup' ? 'API MCP authenticated (straddle-api)' : 'Authenticated read (straddle-api MCP)';
  if (auth.code === '403') {
    return {
      kind: 'mcp-oauth',
      headline: 'straddle-api MCP request rejected (HTTP 403)',
      summary: `The required straddle-api MCP check was rejected with HTTP 403 (${auth.detail}). The connected account may lack permissions or be the wrong account.`,
      action: managedMcp
        ? `Check Sandbox permissions or run \`straddle auth login\` to switch accounts for managed \`straddle mcp stdio\`, then retry ${stepTitle}.`
        : `Check the account and permissions for \`straddle-api\` MCP in your coding agent, then retry ${stepTitle}.`,
      signInTarget: 'straddle-api MCP (account with required permissions)',
      signInReason: 'The `straddle-api` MCP check returned HTTP 403 (forbidden). Verify the account and permissions, or reconnect with an account that has access.',
      canReconnectSandbox: managedMcp,
      recheckItems: ['Account permissions for straddle-api MCP', check, report],
    };
  }
  return {
    kind: 'mcp-oauth',
    headline: 'straddle-api MCP sign-in expired or unauthorized',
    summary: `The required straddle-api MCP connection expired or could not authenticate (${auth.detail}).`,
    action: managedMcp
      ? `Reconnect Sandbox with \`straddle auth login\` for managed \`straddle mcp stdio\`, then retry ${stepTitle}.`
      : `Sign back in to the \`straddle-api\` MCP server in your coding agent, then retry ${stepTitle}.`,
    signInTarget: managedMcp ? 'Straddle Sandbox for managed `straddle mcp stdio`' : 'straddle-api MCP OAuth in your coding agent',
    signInReason: `${stepTitle} requires an authenticated \`straddle-api\` MCP connection, and the current session expired or could not authenticate.`,
    canReconnectSandbox: managedMcp === true,
    recheckItems: [check, 'API MCP discovery', report],
  };
}

interface ParsedSetupReport {
  readonly statusDetail: string;
  readonly blockingBullets: readonly string[];
  readonly cliAuthFailure: AuthSignal | null;
  readonly apiMcpAuthFailure: AuthSignal | null;
  readonly missingApiKey: boolean;
  readonly missingCapability: string | null;
  readonly deniedAccess: string | null;
  readonly configConflict: ConfigSignal | null;
  readonly otherBlockers: readonly { readonly check: string; readonly detail: string }[];
}

function parseSetupReport(rawText: string): ParsedSetupReport | null {
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const setupResult = (header(sanitized, 'Setup result') ?? '').trim().toLowerCase();
  const isComplete = status.word === 'complete'
    || (status.word === '' && (setupResult === 'ready' || setupResult === 'ready_with_warnings'));
  const isBlocked = !isComplete && (status.word === 'blocked' || setupResult === 'blocked');
  if (!isBlocked) return null;

  const blockingBullets = sectionBullets(sanitized, 'Blocking');

  let cliAuthFailure: AuthSignal | null = null;
  let apiMcpAuthFailure: AuthSignal | null = null;
  let missingApiKey = false;
  let missingCapability: string | null = null;
  let deniedAccess: string | null = null;
  let configConflict: ConfigSignal | null = null;
  const otherBlockers: Array<{ check: string; detail: string }> = [];

  const recordConfig = (kind: ConfigSignal['kind'], detail: string) => {
    const cleaned = cleanUntrusted(detail);
    if (!configConflict || (configConflict.kind !== 'env-or-host' && kind === 'env-or-host')) {
      configConflict = { kind, detail: cleaned };
    }
  };

  if (/^no\b/.test((header(sanitized, 'API key present') ?? '').trim().toLowerCase())) missingApiKey = true;
  const envHeader = (header(sanitized, 'Environment') ?? '').trim();
  if (/resolved default only|not explicitly selected|configuration failure|\bproduction\b|conflicting|disagree/i.test(envHeader)) {
    recordConfig('env-or-host', envHeader);
  }

  const recordAuthFailure = (label: string, result: string): AuthSignal | null => {
    const code = classifyHttpAuthCode(result);
    if (code === 'other') {
      otherBlockers.push({ check: label, detail: cleanUntrusted(result) });
      return null;
    }
    return { code, detail: cleanUntrusted(result) };
  };

  let hasCliRow = false;
  let hasApiMcpRow = false;
  for (const row of tableRows(sanitized.split('\n'))) {
    const check = (row.Check ?? row.Row ?? '').trim();
    const result = (row.Result ?? '').trim();
    if (!check || !result) continue;
    const cli = /^authenticated request\s*\(cli\)$|^cli authenticated/i.test(check);
    const apiMcp = /\bapi mcp authenticated\b/i.test(check);
    hasCliRow ||= cli && !rowMentions(row, OMITTED_CHECK);
    hasApiMcpRow ||= apiMcp;
    const detail = `${result} ${row.Evidence ?? ''}`;
    if (FORBIDDEN.test(detail) && (cli || apiMcp) && !/^not run\b/i.test(result)) {
      const auth = { code: '403', detail: cleanUntrusted(detail) } as const;
      if (cli) cliAuthFailure = auth;
      else apiMcpAuthFailure = auth;
      continue;
    }
    if (DENIED_ACCESS.test(detail) || FORBIDDEN.test(detail)) {
      deniedAccess ??= cleanUntrusted(`${check}: ${detail}`);
      continue;
    }
    const noRoute = extractNoPermittedRoute(detail);
    if (noRoute) {
      missingCapability ??= noRoute;
      continue;
    }
    if (isNonBlockingCheck(result, row)) continue;

    if (/^docs mcp$/i.test(check)) {
      if (isBlockingFailureResult(result)) otherBlockers.push({ check: 'Docs MCP', detail: cleanUntrusted(result) });
    } else if (cli) {
      if (/^fail(?:ed)?\b/i.test(result)) cliAuthFailure ??= recordAuthFailure('Authenticated request (CLI)', result);
    } else if (apiMcp) {
      if (/^fail(?:ed)?\b/i.test(result)) apiMcpAuthFailure ??= recordAuthFailure('API MCP authenticated', result);
    } else if (/^api key$/i.test(check)) {
      if (/live key|sk_live_|production key.*sandbox|sandbox.*production key/i.test(result)) recordConfig('live-key', result);
      else if (/^missing\b|not set|no api key/i.test(result)) missingApiKey = true;
      else if (/\brevoked\b|\b401\b/i.test(result)) cliAuthFailure ??= recordAuthFailure('Authenticated request (CLI)', result);
      else if (isBlockingFailureResult(result)) otherBlockers.push({ check: 'API key', detail: cleanUntrusted(result) });
    } else if (/^environment$/i.test(check)) {
      if (/resolved default only|not explicitly selected|configuration failure|STRADDLE_BASE_URL|STRADDLE_ENVIRONMENT|not sandbox|\bproduction\b|conflicting|disagree|host conflict/i.test(result)) {
        recordConfig('env-or-host', result);
      } else if (isBlockingFailureResult(result)) {
        otherBlockers.push({ check: 'Environment', detail: cleanUntrusted(result) });
      }
    } else if (/^(?:integration type|business model)$/i.test(check) && /mismatch|disagree|conflict/i.test(result)) {
      recordConfig('model-mismatch', result);
    } else if (/^account(?: scope)?$/i.test(check) && /mismatch|disagree|conflict|wrong account|does not match/i.test(result)) {
      recordConfig('account-conflict', result);
    } else if (isBlockingFailureResult(result)) {
      otherBlockers.push({ check: cleanUntrusted(check), detail: cleanUntrusted(result) });
    }
  }

  for (const item of [...setupStatusItems(status.detail), ...blockingBullets]) {
    if (DENIED_ACCESS.test(item) && !FORBIDDEN.test(item)) {
      deniedAccess ??= cleanUntrusted(item);
      continue;
    }
    const noRoute = extractNoPermittedRoute(item);
    if (noRoute && !FORBIDDEN.test(item)) {
      missingCapability ??= noRoute;
      continue;
    }
    if (isNonBlockingCheck(item)) continue;
    if (/docs mcp/i.test(item) && !FORBIDDEN.test(item)) {
      if (!otherBlockers.some((b) => b.check === 'Docs MCP')) {
        otherBlockers.push({ check: 'Docs MCP', detail: cleanUntrusted(item) });
      }
    } else if (/live key|sk_live_|production key.*sandbox|sandbox.*production key/i.test(item)) {
      recordConfig('live-key', item);
    } else if (/(?:business model|integration type).*(?:mismatch|disagree|conflict)|(?:mismatch|disagree|conflict).*(?:business model|integration type|sandbox key)/i.test(item)) {
      recordConfig('model-mismatch', item);
    } else if (ACCOUNT_CONFLICT.test(item)) {
      recordConfig('account-conflict', item);
    } else if (/\bunsafe environment\b|environment not explicitly selected|resolved default only|STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL|not the sandbox host|environment other than sandbox|conflicting.*(?:environments?|hosts?)|host conflict|disagree/i.test(item)) {
      recordConfig('env-or-host', item);
    } else if (/api mcp authenticated|straddle-api.*(?:oauth|401|403|unauthorized|expired|forbidden|revoked)|oauth.*straddle-api/i.test(item)) {
      if (!hasApiMcpRow) apiMcpAuthFailure ??= recordAuthFailure('API MCP authenticated', item);
    } else if (/(?:authenticated request\s*\(cli\)|sandbox (?:cli|key|token|session|credentials?)|(?:api |sandbox )?key).*(?:401|403|unauthorized|expired|forbidden|rejected|invalid|revoked)|\brevoked (?:api |sandbox )?key\b/i.test(item)) {
      if (!hasCliRow) cliAuthFailure ??= recordAuthFailure('Authenticated request (CLI)', item);
    } else if (FORBIDDEN.test(item)) {
      deniedAccess ??= cleanUntrusted(item);
    } else if (/\b(?:no api key|no sandbox key|missing (?:local )?(?:sandbox )?api key|STRADDLE_API_KEY is not set)\b/i.test(item)) {
      missingApiKey = true;
    }
  }

  return {
    statusDetail: cleanUntrusted(status.detail),
    blockingBullets: blockingBullets.map(cleanUntrusted).filter(Boolean),
    cliAuthFailure,
    apiMcpAuthFailure,
    missingApiKey,
    missingCapability,
    deniedAccess,
    configConflict,
    otherBlockers,
  };
}

function shellConfigDraft(
  ctx: StopContext,
  headline: string,
  summary: string,
  fix: string,
  recheckItems: readonly string[],
): StopDraft {
  return {
    kind: 'config',
    headline,
    summary,
    action: `${fix}, then run \`${ctx.continueCommand}\` again.`,
    canRetryStep: false,
    recheckItems,
  };
}

function diagnoseSetupReport(
  setupReportText: string | null | undefined,
  items: readonly StepProgress[],
  ctx: StopContext,
  managedMcp: boolean,
): StopDraft | null {
  if (!setupReportText) return null;
  const setupItem = items.find((p) => p.skill === 'straddle-setup');
  if (setupItem ? setupItem.finished : ctx.step !== 'straddle-setup') return null;
  const setup = parseSetupReport(setupReportText);
  if (!setup) return null;
  const report = 'Setup (straddle-setup.md)';

  if (setup.configConflict) {
    if (setup.configConflict.kind === 'live-key') {
      return shellConfigDraft(ctx,
        'Live API key used in Sandbox',
        `Setup blocked because a live API key is configured for Sandbox (${setup.configConflict.detail}).`,
        'Unset the live STRADDLE_API_KEY and switch to a Sandbox key or Straddle CLI Sandbox login',
        ['Sandbox API key environment check', 'Authenticated request (CLI)', report],
      );
    }
    if (setup.configConflict.kind === 'model-mismatch') {
      return {
        kind: 'config',
        headline: 'Business model does not match Sandbox key',
        summary: `Setup blocked on a business model mismatch (${setup.configConflict.detail}).`,
        action: 'Update your business model answer or connect a Sandbox key that matches your account type, then retry Setup without starting over.',
        canReconnectSandbox: true,
        recheckItems: ['Business model vs Sandbox access check', 'Authenticated request (CLI)', report],
      };
    }
    if (setup.configConflict.kind === 'account-conflict') {
      return {
        kind: 'config',
        headline: 'Sandbox account conflict',
        summary: `Setup blocked on a Sandbox account conflict (${setup.configConflict.detail}).`,
        action: 'Switch to the matching Sandbox account with `straddle auth login`, then retry Setup without starting over.',
        canReconnectSandbox: true,
        recheckItems: ['Sandbox account scope check', 'Authenticated request (CLI)', report],
      };
    }
    return shellConfigDraft(ctx,
      'Sandbox environment configuration conflict',
      `Setup blocked on environment configuration (${setup.configConflict.detail || setup.statusDetail}).`,
      'Set STRADDLE_ENVIRONMENT=sandbox and clear any conflicting STRADDLE_BASE_URL',
      ['STRADDLE_ENVIRONMENT=sandbox check', 'STRADDLE_BASE_URL check', report],
    );
  }

  if (setup.deniedAccess && (!FORBIDDEN.test(setup.deniedAccess)
    || (setup.cliAuthFailure?.code !== '403' && setup.apiMcpAuthFailure?.code !== '403'))) {
    return deniedAccessDraft(setup.deniedAccess, 'Setup', [report]);
  }
  if (setup.apiMcpAuthFailure?.code === '403') {
    return mcpOauthDraft(setup.apiMcpAuthFailure, 'Setup', managedMcp, report);
  }
  if (setup.cliAuthFailure) {
    return sandboxAuthDraft(setup.cliAuthFailure, 'Setup', 'Authenticated request (CLI)', [
      ...(setup.apiMcpAuthFailure ? ['API MCP authenticated (straddle-api)'] : []),
      report,
    ]);
  }
  if (setup.missingCapability) {
    return missingCapabilityDraft(setup.missingCapability, 'Setup', managedMcp, report);
  }
  if (setup.missingApiKey) {
    return sandboxAuthDraft('missing', 'Setup', 'Authenticated request (CLI)', [
      ...(setup.apiMcpAuthFailure ? ['API MCP authenticated (straddle-api)'] : []),
      report,
    ]);
  }
  if (setup.apiMcpAuthFailure) {
    return mcpOauthDraft(setup.apiMcpAuthFailure, 'Setup', managedMcp, report);
  }

  return {
    kind: 'step-blocked',
    headline: 'Setup blocked',
    summary: setup.otherBlockers.length
      ? setup.otherBlockers.map((b) => `${b.check}: ${b.detail}`).join('; ')
      : setup.blockingBullets[0] || setup.statusDetail || 'Setup reported blocking checks',
    action: 'Fix the blocking checks in straddle-setup.md, then retry Setup without starting over.',
    recheckItems: [...setup.otherBlockers.map((b) => b.check), report],
  };
}

function diagnoseAgentAuth(
  receipt: Receipt,
  text: string,
  stepTitle: string,
  env?: NodeJS.ProcessEnv,
): StopDraft | null {
  if (receipt.mode !== 'auto' || !receipt.client) return null;
  const client: ClientName = receipt.client;
  const loginCommand = LOGIN_COMMAND[client];
  const label = CLIENT_LABEL[client];
  const mentionsLogin = text.toLowerCase().includes(loginCommand.toLowerCase());
  if (!mentionsLogin && /straddle auth login|STRADDLE_API_KEY|straddle-api|sandbox/i.test(text)) return null;
  const signedOut = mentionsLogin
    || /loggedIn\s*===?\s*false|\bnot logged in\b|\bsigned out\b|\blogged out\b|\bneeds sign[- ]in\b|\bsign in with\b/i.test(text)
    || new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*(?:sign in|login|not authenticated|auth)`, 'i').test(text);
  if (!signedOut) return null;
  const manualResume = wizardCmd('resume --mode manual', { env });
  return {
    kind: 'agent-auth',
    headline: `${label} is signed out`,
    summary: `${label} could not launch in Auto mode because the coding agent CLI is not signed in.`,
    action: `Run \`${loginCommand}\` to sign in to ${label}, then retry ${stepTitle} (or switch to Use existing session with \`${manualResume}\`).`,
    signInTarget: `${label} CLI (\`${loginCommand}\`)`,
    signInReason: `Auto mode launches ${label} directly, so ${label} must be signed in. If you prefer not to sign in to the CLI, switch to Use existing session (\`--mode manual\`).`,
    recheckItems: [`${label} sign-in and readiness check`, `${stepTitle} step`],
  };
}

function diagnosePlanApproval(
  items: readonly StepProgress[],
  step: SkillName | null,
  integrationReportText?: string | null,
): StopDraft | null {
  const planItem = items.find((p) => p.skill === 'straddle-plan');
  const planDetail = planItem?.record?.detail ?? '';
  let modified = false;
  let detail = '';
  const blockedSteps: string[] = [];

  if (planItem && !planItem.finished && planDetail && planDetail !== 'not written yet' && !planDetail.startsWith('not opened:')) {
    modified = /changed after you approved it/i.test(planDetail);
    if (modified || /^Plan state:|unconfirmed inferred or assumed|no approval hash is recorded|Expected an additive plan/i.test(planDetail)) {
      detail = cleanUntrusted(planDetail);
      blockedSteps.push('Plan');
      if (step && step !== 'straddle-plan') blockedSteps.push(skillRoute(step).title);
    }
  }

  if (!detail && step) {
    const activeDetail = items.find((p) => p.skill === step)?.record?.detail ?? '';
    if (/not approved as it stands|plan not approved|changed after you approved it/i.test(activeDetail)) {
      modified = /changed after you approved it/i.test(activeDetail);
      detail = cleanUntrusted(activeDetail);
      blockedSteps.push(skillRoute(step).title);
    }
  }

  if (!detail && step === 'straddle-integrate' && integrationReportText) {
    const sanitized = sanitize(integrationReportText);
    const status = parseStatusHeader(sanitized);
    const planHash = (header(sanitized, 'Plan hash') ?? '').trim();
    if (/plan not approved|not approved/i.test(status.detail) || /plan not approved/i.test(planHash)) {
      detail = cleanUntrusted(status.detail || 'plan not approved');
      blockedSteps.push('Integrate');
    }
  }

  if (!detail) return null;
  return {
    kind: 'plan-approval',
    headline: modified ? 'Plan changed after approval' : 'Plan needs your approval',
    summary: modified
      ? `The plan changed after approval (${detail}), so Wizard paused before running code changes or Sandbox steps.`
      : `The plan is not approved yet (${detail}).`,
    action: 'Review the plan (and straddle-plan-visual.html if present), approve it in your coding agent, then retry without starting over.',
    recheckItems: ['Plan approval hash check', ...blockedSteps],
  };
}

function diagnoseStraddleConfig(
  config: StraddleConfiguration | undefined,
  receipt: Receipt,
  ctx: StopContext,
  env?: NodeJS.ProcessEnv,
): StopDraft | null {
  if (!config?.errors.length) return null;
  const { step, stepTitle, production } = ctx;
  if (step !== null && step !== 'straddle-setup' && !skillRoute(step).sendsStraddleRequests && !/configuration error/i.test(receipt.stateReason)) {
    return null;
  }
  const target = production ? 'Production' : 'Sandbox';
  const environment = production ? 'production' : 'sandbox';
  const stepChecks = step ? [`${stepTitle} step`] : [];
  if (config.errors.some((error) => /without spaces or line breaks/i.test(error))) {
    return shellConfigDraft(ctx,
      `${target} API key is malformed`,
      `STRADDLE_API_KEY is not a valid ${target} key.`,
      `Set STRADDLE_API_KEY to one ${target} key without spaces or line breaks`,
      [`${target} API key format`, ...stepChecks],
    );
  }

  const joined = config.errors.map(cleanUntrusted).join('; ');
  if (production && config.errors.some((e) => /STRADDLE_API_KEY is a Sandbox key|Use a Production key/i.test(e))) {
    return shellConfigDraft(ctx,
      'Sandbox API key used in Production',
      `STRADDLE_API_KEY is a Sandbox key (${joined}). Production runs require a Production key.`,
      'Unset the Sandbox STRADDLE_API_KEY and pipe a Production key to `straddle auth set-token --stdin` or set a Production STRADDLE_API_KEY',
      ['Production API key environment check', 'STRADDLE_ENVIRONMENT=production check', ...stepChecks],
    );
  }
  if (!production && config.liveKey) {
    return shellConfigDraft(ctx,
      'Live API key used in Sandbox',
      `STRADDLE_API_KEY is a live key (${joined}). Guided setup and Sandbox steps refuse live keys.`,
      'Unset the live STRADDLE_API_KEY and connect a Sandbox key or Straddle CLI Sandbox login',
      ['Sandbox API key environment check', 'STRADDLE_ENVIRONMENT=sandbox check', ...stepChecks],
    );
  }
  if (config.errors.some((e) => /STRADDLE_BASE_URL|not sandbox|not production/i.test(e))
    || (!production && env && sandboxConflict(env))) {
    return shellConfigDraft(ctx,
      `${target} configuration conflict`,
      `Shell configuration conflicts with ${target} (${joined}).`,
      `Unset STRADDLE_BASE_URL (or set it to https://${environment}.straddle.com) and set STRADDLE_ENVIRONMENT=${environment}`,
      [`STRADDLE_ENVIRONMENT=${environment} check`, 'STRADDLE_BASE_URL check', ...stepChecks],
    );
  }
  const sourceConflict = config.conflicts?.find(c => c.kind === 'shell-cli-conflict');
  if (!production && sourceConflict) return diagnoseSandboxConflict(sourceConflict, ctx, false);
  if (config.key === 'missing' && !config.savedLogin) {
    if (!production) return sandboxAuthDraft('missing', stepTitle, `${stepTitle} step`);
    return shellConfigDraft(ctx,
      'Production credentials needed',
      `${stepTitle} needs Production credentials, and no Production API key or saved Production Straddle CLI login is configured.`,
      'Pipe a Production key to `straddle auth set-token --stdin` or set STRADDLE_API_KEY and STRADDLE_ENVIRONMENT=production in your shell',
      ['Production API key / Straddle CLI login', ...stepChecks],
    );
  }
  return shellConfigDraft(ctx,
    `${target} configuration conflict`,
    `${target} environment is not explicitly configured (${joined}).`,
    `Set STRADDLE_ENVIRONMENT=${environment} in your shell`,
    [`STRADDLE_ENVIRONMENT=${environment} check`, ...stepChecks],
  );
}

function diagnoseModelMismatch(
  sandbox: SandboxSession | undefined,
  receipt: Receipt,
  stepTitle: string,
  planIntegrationType?: Choices['integrationType'],
): StopDraft | null {
  if (!sandbox) return null;
  const access = sandbox.access ?? (sandbox.workspace ? workspaceAccess(sandbox.workspace) : undefined);
  const chosenModel = planIntegrationType ?? receipt.context.choices?.integrationType;
  if (!access || !chosenModel || chosenModel === 'not decided' || modelMatches(access, chosenModel)) return null;
  if (receipt.state !== 'blocked' && !/mismatch|model|direct|embed/i.test(receipt.stateReason)) return null;
  return {
    kind: 'config',
    headline: 'Business model does not match Sandbox key',
    summary: `Your Sandbox connection has ${access} access, which does not match the ${chosenModel} business model in ${planIntegrationType ? 'the plan' : 'your saved answers'}.`,
    action: `Change ${planIntegrationType ? 'the business model in your plan' : 'your business model answer'} or connect a ${chosenModel === 'direct' ? 'Direct' : 'Embed'} Sandbox key, then retry ${stepTitle} without starting over.`,
    canReconnectSandbox: true,
    recheckItems: ['Business model vs Sandbox access check', `${stepTitle} step`],
  };
}

function diagnoseSandboxConflict(
  conflict: SandboxConflict | undefined,
  ctx: StopContext,
  managedMcp: boolean,
): StopDraft | null {
  if (!conflict) return null;
  const { step, stepTitle, production } = ctx;
  const target = production ? 'Production' : 'Sandbox';
  const environment = production ? 'production' : 'sandbox';
  const stepChecks = step ? [`${stepTitle} step`] : [];
  const detail = cleanUntrusted(conflict.detail);

  switch (conflict.kind) {
    case 'revoked-key': {
      if (production) {
        return shellConfigDraft(ctx,
          'Straddle Production key revoked or unauthorized',
          `Straddle Production rejected the configured API key (${detail}).`,
          'Pipe a valid Production key to `straddle auth set-token --stdin --env production` or update STRADDLE_API_KEY in your shell',
          ['Production API key verification', ...stepChecks],
        );
      }
      return {
        kind: 'sandbox-auth',
        headline: 'Straddle Sandbox key revoked or unauthorized',
        summary: `The Sandbox API key was rejected or revoked (${detail}).`,
        action: managedMcp
          ? `Reconnect Sandbox with \`straddle auth login\` or pipe a new Sandbox key to \`straddle auth set-token --stdin\` for managed \`straddle mcp stdio\`, then retry ${stepTitle} without starting over.`
          : `Reconnect Sandbox with \`straddle auth login\` or pipe a new Sandbox key to \`straddle auth set-token --stdin\`, then retry ${stepTitle} without starting over.`,
        signInTarget: managedMcp ? 'Straddle Sandbox (CLI & managed `straddle mcp stdio`)' : 'Straddle Sandbox',
        signInReason: 'The Sandbox API key was revoked or returned HTTP 401. Re-authenticate with the Straddle CLI (never paste an API key in chat) and retry only this step.',
        canReconnectSandbox: true,
        canRetryStep: true,
        recheckItems: ['Straddle Sandbox sign-in / API key check', ...stepChecks],
      };
    }
    case 'host-conflict':
      return shellConfigDraft(ctx,
        `${target} host conflict`,
        `STRADDLE_BASE_URL conflicts with ${target} (${detail}).`,
        `Unset STRADDLE_BASE_URL (or set it to https://${environment}.straddle.com)`,
        ['STRADDLE_BASE_URL check', ...stepChecks],
      );
    case 'env-conflict':
      if (conflict.retryable && !production) {
        return {
          kind: 'config',
          headline: 'Sandbox environment conflict',
          summary: `The saved credential belongs to another environment (${detail}).`,
          action: `Reconnect Sandbox with \`straddle auth login\` or pipe a Sandbox key to \`straddle auth set-token --stdin\`, then retry ${stepTitle} without starting over.`,
          canReconnectSandbox: true,
          canRetryStep: true,
          recheckItems: ['STRADDLE_ENVIRONMENT=sandbox check', 'Sandbox API key / Straddle CLI login', ...stepChecks],
        };
      }
      return shellConfigDraft(ctx,
        `${target} environment conflict`,
        `Environment configuration conflicts with ${target} (${detail}).`,
        `Set STRADDLE_ENVIRONMENT=${environment} and clear any conflicting STRADDLE_BASE_URL`,
        [`STRADDLE_ENVIRONMENT=${environment} check`, 'STRADDLE_BASE_URL check', ...stepChecks],
      );
    case 'live-key-in-sandbox':
      return shellConfigDraft(ctx,
        'Live (Production) API key used in Sandbox',
        `A Production API key is configured in a Sandbox run (${detail}).`,
        'Unset the Production STRADDLE_API_KEY and connect Sandbox with `straddle auth login` or a Sandbox key',
        ['Sandbox API key environment check', 'STRADDLE_ENVIRONMENT=sandbox check', ...stepChecks],
      );
    case 'sandbox-key-in-production':
      return shellConfigDraft(ctx,
        'Sandbox API key used in Production',
        `A Sandbox API key is configured in a Production run (${detail}).`,
        'Unset the Sandbox STRADDLE_API_KEY and pipe a Production key to `straddle auth set-token --stdin --env production` or set a Production STRADDLE_API_KEY',
        ['Production API key environment check', 'STRADDLE_ENVIRONMENT=production check', ...stepChecks],
      );
    case 'malformed-key':
      return shellConfigDraft(ctx,
        `${target} API key is malformed`,
        `STRADDLE_API_KEY is not a valid ${target} key (${detail}).`,
        `Set STRADDLE_API_KEY to one ${target} key without spaces or line breaks`,
        [`${target} API key format`, ...stepChecks],
      );
    case 'shell-cli-conflict':
      return shellConfigDraft(ctx,
        'Shell API key conflicts with saved Straddle CLI login',
        'Wizard cannot confirm that the shell key and saved CLI login belong to the same Sandbox account.',
        'Unset STRADDLE_API_KEY and clear any conflicting STRADDLE_ENVIRONMENT or STRADDLE_BASE_URL to use the saved CLI login',
        ['Sandbox credential source check', ...stepChecks],
      );
    case 'account-conflict':
      return {
        kind: 'config',
        headline: `${target} account conflict`,
        summary: `The active ${target} account conflicts with this integration (${detail}).`,
        action: production
          ? `Select the matching Production account, then run \`${ctx.continueCommand}\` again.`
          : `Switch to the matching Sandbox account with \`straddle auth login\`, then retry ${stepTitle} without starting over.`,
        canReconnectSandbox: !production,
        canRetryStep: !production,
        recheckItems: [`${target} account scope check`, ...stepChecks],
      };
    case 'access-denied':
      return {
        kind: production ? 'config' : 'sandbox-auth',
        headline: `${target} access denied (HTTP 403)`,
        summary: `The ${target} request was denied (${detail}).`,
        action: `Check ${target} account permissions and account selection in Straddle Dashboard, then retry ${stepTitle} without starting over.`,
        ...(!production ? {
          signInTarget: `Straddle ${target} (account with required permissions)`,
          signInReason: `The ${target} request was denied (HTTP 403). Confirm permissions and account selection without routing around the denial.`,
        } : {}),
        canReconnectSandbox: !production,
        canRetryStep: true,
        recheckItems: [`${target} account permissions and selection`, ...stepChecks],
      };
    default: {
      const exhaustive: never = conflict.kind;
      return exhaustive;
    }
  }
}

function diagnoseStopReason(
  raw: string,
  ctx: StopContext,
  managedMcp: boolean,
): StopDraft | null {
  if (!raw) return null;
  const detail = cleanUntrusted(raw);
  if (DENIED_ACCESS.test(raw) && !FORBIDDEN.test(raw)) return deniedAccessDraft(detail, ctx.stepTitle, [`${ctx.stepTitle} step`]);
  if (!FORBIDDEN.test(raw)) {
    const noRoute = extractNoPermittedRoute(raw);
    if (noRoute) return missingCapabilityDraft(noRoute, ctx.stepTitle, managedMcp, `${ctx.stepTitle} step`);
    if (NETWORK_OR_SERVER_FAILURE.test(raw) || /\b(?:straddle-docs|docs mcp)\b/i.test(raw) || OMITTED_CHECK.test(raw)) return null;
  }

  if (!ctx.production && /\b(?:production key.*sandbox|sandbox.*production key|live (?:api )?key|sk_live_)\b/i.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'live-key-in-sandbox', detail, retryable: false }, ctx, managedMcp);
  }
  if (/\b(?:host conflict|conflicting hosts?)\b|STRADDLE_BASE_URL.*(?:conflict|disagree|(?:does not target|not) the (?:sandbox|production) host)/i.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'host-conflict', detail, retryable: false }, ctx, managedMcp);
  }
  if (/rejected the saved api key/i.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'revoked-key', detail, retryable: true }, ctx, managedMcp);
  }
  if (/\b(?:env(?:ironment)? conflict|conflicting environments?|wrong[_ ]environment|unsafe environment)\b|STRADDLE_ENVIRONMENT.*(?:conflict|disagree|not (?:sandbox|production))/i.test(raw)) {
    const retryable = /\bwrong[_ ]environment\b/i.test(raw) && !/STRADDLE_ENVIRONMENT|\bunsafe environment\b/i.test(raw);
    return diagnoseSandboxConflict({ kind: 'env-conflict', detail, retryable }, ctx, managedMcp);
  }
  if (/\bshell[- ]cli[- ]conflict\b|shell.*STRADDLE_API_KEY.*saved.*CLI/i.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'shell-cli-conflict', detail, retryable: false }, ctx, managedMcp);
  }
  if (ACCOUNT_CONFLICT.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'account-conflict', detail, retryable: true }, ctx, managedMcp);
  }
  if (/\b(?:straddle-api|api mcp|oauth)\b/i.test(raw)) {
    const code = classifyHttpAuthCode(raw);
    if (code === 'other') return null;
    const managed = managedMcp && !/\b(?:oauth|hosted)\b/i.test(raw);
    if (!managed || !ctx.production) {
      return mcpOauthDraft({ code, detail }, ctx.stepTitle, managed, `${ctx.stepTitle} step`);
    }
  }
  if (FORBIDDEN.test(raw)) {
    return deniedAccessDraft(detail, ctx.stepTitle, [`${ctx.stepTitle} step`]);
  }
  if (/\b(?:revoked (?:api |sandbox |production )?key|key (?:is |was )?revoked|invalid (?:api )?key)\b|(?:sandbox|straddle|api key).*\b401\b|\b401\b.*\b(?:revoked|unauthorized)\b/i.test(raw)) {
    return diagnoseSandboxConflict({ kind: 'revoked-key', detail, retryable: true }, ctx, managedMcp);
  }
  return null;
}

function diagnoseGoLiveReport(ctx: StopContext, rawText?: string | null): StopDraft | null {
  if (ctx.step !== 'straddle-go-live' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const result = (header(sanitized, 'Result') ?? '').trim().toLowerCase();
  if (status.word === 'ready' || (status.word === '' && result === 'ready')) return null;

  if (/STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL/i.test(status.detail)) {
    return shellConfigDraft(ctx,
      'Go Live blocked on configuration',
      cleanUntrusted(status.detail),
      'Fix the shell variables reported in straddle-go-live-report.md',
      ['Environment configuration check', 'Go Live (straddle-go-live-report.md)'],
    );
  }
  if (result === 'blocked' || /configuration error/i.test(status.detail)) {
    return {
      kind: 'config',
      headline: 'Go Live blocked on configuration',
      summary: cleanUntrusted(status.detail || 'Go Live configuration error'),
      action: 'Fix the environment configuration reported in straddle-go-live-report.md, then retry Go Live without starting over.',
      recheckItems: ['Environment configuration check', 'Go Live (straddle-go-live-report.md)'],
    };
  }

  const gaps = tableRows(section(sanitized, 'Blocking gaps'))
    .map((row) => ({
      row: cleanUntrusted(row.Row || row.Gap || Object.values(row).find(Boolean) || ''),
      fix: cleanUntrusted(row.Fix ?? ''),
    }))
    .filter((g) => g.row && !PLACEHOLDER_CELL.test(g.row));

  const firstGap = gaps[0];
  return {
    kind: 'step-blocked',
    headline: 'Go Live not ready',
    summary: gaps.length
      ? `Go Live found ${gaps.length === 1 ? '1 blocking gap' : `${gaps.length} blocking gaps`}: ${gaps.slice(0, 3).map((g) => g.row).join(', ')}.`
      : `Go Live is not ready (${cleanUntrusted(status.detail) || cleanUntrusted(result) || 'gaps remaining'}).`,
    action: firstGap?.fix
      ? `${firstGap.row}: ${firstGap.fix} Then retry Go Live without starting over.`
      : 'Resolve the blocking gaps listed in straddle-go-live-report.md, then retry Go Live without starting over.',
    recheckItems: [...gaps.slice(0, 5).map((g) => g.row), 'Go Live readiness review (straddle-go-live-report.md)'],
  };
}

function diagnoseTestEvidence(ctx: StopContext, rawText: string | null | undefined, managedMcp: boolean): StopDraft | null {
  if (ctx.step !== 'straddle-test' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const incompleteReason = testEvidenceIncompleteReason(sanitized);
  if (status.word === 'complete' && !incompleteReason) return null;

  const file = ctx.program === 'add' ? ADD_TEST_EVIDENCE : 'straddle-test-evidence.md';
  const report = `Test verification (${file})`;
  const run = latestTestRun(sanitized);
  for (const row of tableRows(section(run, 'Discovery and authenticated execution'))) {
    const check = (row.Check ?? '').trim();
    const result = (row.Result ?? '').trim();
    const detail = `${result} ${row.Evidence ?? ''}`;
    if (DENIED_ACCESS.test(detail) && !FORBIDDEN.test(detail)) return deniedAccessDraft(detail, 'Test', [report]);
    const noRoute = extractNoPermittedRoute(detail);
    if (noRoute && !FORBIDDEN.test(detail)) return missingCapabilityDraft(noRoute, 'Test', managedMcp, report);
    if (!/authenticated/i.test(check) || !result || isNonBlockingCheck(result, row)) continue;
    if (!/fail|401|403|unauthorized|expired|forbidden/i.test(detail)) continue;
    const code = classifyHttpAuthCode(detail);
    if (code === 'other') continue;
    const auth: AuthSignal = { code, detail: cleanUntrusted(`${check}: ${detail}`) };
    if (rowMentions(row, /straddle-api|\bmcp\b/i)) return mcpOauthDraft(auth, 'Test', managedMcp, report);
    return sandboxAuthDraft(auth, 'Test', 'Authenticated Sandbox read', [report]);
  }

  const envLine = (header(run, 'Environment') ?? '').trim();
  if (/configuration error/i.test(envLine)) {
    return shellConfigDraft(ctx,
      'Test blocked on Sandbox configuration',
      cleanUntrusted(envLine),
      'Set STRADDLE_ENVIRONMENT=sandbox and clear conflicting STRADDLE_BASE_URL overrides',
      ['STRADDLE_ENVIRONMENT=sandbox check', report],
    );
  }

  const failedAppRows = runningAppRows(sanitized)
    .filter((r) => r.verdict !== 'passed')
    .map((r) => ({ flow: cleanUntrusted(r.flow), verdict: r.verdict }));
  const failedScenarios = tableRows(section(run, 'Sandbox scenarios'))
    .map((row) => ({
      scenario: cleanUntrusted(row.Scenario ?? ''),
      result: cleanUntrusted(row['Result (passed, failed, not run, not observed)'] ?? row.Result ?? ''),
    }))
    .filter((s) => s.scenario && !PLACEHOLDER_CELL.test(s.scenario)
      && /^(?:failed|not observed|not run)\b/i.test(s.result) && !OMITTED_SCENARIO.test(s.result));

  const firstApp = failedAppRows[0];
  const firstScenario = failedScenarios[0];
  return {
    kind: 'step-blocked',
    headline: 'Test incomplete',
    summary: firstApp
      ? `Running-app check "${firstApp.flow}" ${firstApp.verdict}.`
      : incompleteReason
        ? `Test is incomplete: ${cleanUntrusted(incompleteReason)}.`
        : firstScenario
          ? `Sandbox scenario "${firstScenario.scenario}" is ${firstScenario.result}.`
          : `Test stopped before completion (${cleanUntrusted(status.detail) || cleanUntrusted(status.word) || 'partial'}).`,
    action: firstApp
      ? `Fix the "${firstApp.flow}" running-app flow and retry Test without starting over.`
      : `Address the failed or unverified checks in ${file}, then retry Test without starting over.`,
    recheckItems: [
      ...failedAppRows.map((r) => `Running-app check: ${r.flow}`),
      ...failedScenarios.slice(0, 3).map((s) => `Sandbox scenario: ${s.scenario}`),
      report,
    ],
  };
}

function diagnoseIntegrationReport(ctx: StopContext, rawText: string | null | undefined): StopDraft | null {
  if (ctx.step !== 'straddle-integrate' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  if (status.word === 'complete') return null;

  const file = ctx.program === 'add' ? ADD_INTEGRATION_REPORT : 'straddle-integration-report.md';
  const report = `Integrate (${file})`;
  if (/configuration error|STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL|live key/i.test(status.detail)) {
    return shellConfigDraft(ctx,
      'Integrate blocked on Sandbox configuration',
      cleanUntrusted(status.detail),
      `Fix the Sandbox configuration reported in ${file}`,
      ['Sandbox configuration check', report],
    );
  }

  const deferred = tableRows(section(sanitized, 'Not done or deferred'))
    .map((row) => ({
      planRow: cleanUntrusted(row['Plan row'] || row.Row || Object.values(row).find(Boolean) || ''),
      reason: cleanUntrusted(row.Reason ?? ''),
    }))
    .filter((r) => r.planRow && !PLACEHOLDER_CELL.test(r.planRow));
  const nextLines = sectionBullets(sanitized, 'Next').map(cleanUntrusted).filter(Boolean);
  const firstDeferred = deferred[0];
  return {
    kind: 'step-blocked',
    headline: 'Integrate incomplete',
    summary: firstDeferred
      ? `Integrate left "${firstDeferred.planRow}" unfinished${firstDeferred.reason ? ` (${firstDeferred.reason})` : ''}.`
      : `Integrate stopped before completion (${cleanUntrusted(status.detail) || cleanUntrusted(status.word) || 'partial'}).`,
    action: nextLines[0] ?? `Finish the deferred rows in ${file}, then retry Integrate without starting over.`,
    recheckItems: [...deferred.slice(0, 4).map((r) => r.planRow), report],
  };
}

function diagnoseBlockedOrAborted(
  receipt: Receipt,
  items: readonly StepProgress[],
  events: readonly ObservedEvent[],
  ctx: StopContext,
): StopDraft {
  const { step, stepTitle, planOnly } = ctx;
  const stepAbort = step
    ? events.findLast((e) => e.kind === 'marker' && e.marker.kind === 'abort' && e.marker.skill === step)
    : undefined;
  const anyAbort = stepAbort ?? events.findLast((e) => e.kind === 'marker' && e.marker.kind === 'abort');
  const abortMarker: ReportedMarker | null = anyAbort?.kind === 'marker' ? anyAbort.marker : null;

  if (abortMarker || receipt.state === 'blocked') {
    const cleanReason = cleanUntrusted(receipt.stateReason || abortMarker?.reason || `${stepTitle} reported a blocker`);
    return {
      kind: 'step-blocked',
      headline: step ? `${stepTitle} blocked` : 'Run blocked',
      summary: cleanReason,
      action: `Fix the issue that blocked ${stepTitle}, then retry ${stepTitle} without starting over.`,
      recheckItems: step ? [`${stepTitle} step`] : [],
    };
  }

  const lastSession = receipt.sessions.at(-1);
  const lastSessionEnd = events.findLast((e) => e.kind === 'session-end');
  const exitDetail = lastSession?.exit?.signal
    ? `Agent exited on signal ${cleanUntrusted(lastSession.exit.signal)}.`
    : lastSession?.exit?.code !== null && lastSession?.exit?.code !== undefined && lastSession.exit.code !== 0
      ? `Agent exited with code ${lastSession.exit.code}.`
      : lastSessionEnd?.kind === 'session-end' && lastSessionEnd.reason
        ? cleanUntrusted(lastSessionEnd.reason)
        : cleanUntrusted(receipt.stateReason) || 'The session ended before the step finished.';

  const remaining = planOnly ? [] : items.filter((p) => !p.finished).map((p) => `${skillRoute(p.skill).title} step`);
  return {
    kind: 'aborted',
    headline: step ? `${stepTitle} stopped before finishing` : 'Wizard run stopped before finishing',
    summary: exitDetail,
    action: step ? `Retry ${stepTitle} without repeating your answers.` : 'Resume the saved run without repeating your answers.',
    recheckItems: remaining.length ? remaining.slice(0, 3) : (step ? [`${stepTitle} step`] : []),
  };
}

function collectKeptAnswers(
  receipt: Receipt,
  items: readonly StepProgress[],
  sandbox?: SandboxSession,
  environment?: 'sandbox' | 'production',
): string[] {
  const kept: string[] = [];
  const { context } = receipt;
  if (context.language.value && context.language.value !== 'unknown') kept.push(`Language: ${cleanUntrusted(context.language.value)}`);
  if (context.framework.value && context.framework.value !== 'unknown') kept.push(`Framework: ${cleanUntrusted(context.framework.value)}`);
  if (context.choices) {
    if (context.choices.products !== 'not decided') kept.push(`Products: ${cleanUntrusted(context.choices.products)}`);
    if (context.choices.integrationType !== 'not decided') kept.push(`Business model: ${cleanUntrusted(context.choices.integrationType)}`);
    if (context.choices.sdk !== 'not decided') kept.push(`SDK: ${cleanUntrusted(context.choices.sdk)}`);
    if (context.choices.notificationPath !== 'not decided') kept.push(`Payment updates: ${cleanUntrusted(context.choices.notificationPath)}`);
  }
  if (context.addCapability) kept.push(`Capability: ${cleanUntrusted(context.addCapability)}`);
  if (receipt.client) kept.push(`Coding agent: ${CLIENT_LABEL[receipt.client]}`);
  else if (receipt.mode === 'manual') kept.push('Coding agent: Existing session');
  if (receipt.mode) kept.push(`Mode: ${receipt.mode === 'auto' ? 'Launch agent' : 'Use existing session'}`);
  if (environment === 'production') kept.push('Environment: Production (read-only)');
  else if (sandbox?.kind === 'plan') kept.push('Connection: Plan without credentials');
  else if (sandbox?.workspace) kept.push(`Sandbox workspace: ${cleanUntrusted(sandbox.workspace.business_name)}`);
  const finished = items.filter((p) => p.finished && !p.skipped).map((p) => skillRoute(p.skill).title);
  if (finished.length > 0) kept.push(`Completed steps: ${finished.join(', ')}`);
  return kept;
}

function buildStopRecovery(ctx: StopContext, draft: StopDraft): StopRecovery {
  const step = draft.step !== undefined ? draft.step : ctx.step;
  const stepTitle = step ? skillRoute(step).title : 'Complete';
  const isAuthKind = draft.kind === 'sandbox-auth' || draft.kind === 'mcp-oauth' || draft.kind === 'agent-auth';
  const continuation = ctx.planOnly ? 'retry Plan' : step ? `retry from ${stepTitle}` : 'continue';
  return {
    kind: draft.kind,
    step,
    stepTitle,
    headline: cleanLine(draft.headline),
    summary: cleanLine(draft.summary),
    action: cleanLine(draft.action),
    ...(isAuthKind && draft.signInTarget ? { signInTarget: cleanLine(draft.signInTarget) } : {}),
    ...(isAuthKind && draft.signInReason ? { signInReason: cleanLine(draft.signInReason) } : {}),
    canReconnectSandbox: ctx.planOnly || ctx.production ? false : Boolean(draft.canReconnectSandbox),
    canRetryStep: draft.canRetryStep ?? (step !== null),
    keptAnswers: ctx.keptAnswers,
    recheckItems: dedupe(draft.recheckItems),
    permissionNote: draft.permissionNote ?? (draft.kind === 'complete' ? COMPLETE_PERMISSION_NOTE : RETRY_PERMISSION_NOTE),
    plainContinueHint: cleanLine(draft.plainContinueHint ?? `Run \`${ctx.continueCommand}\` to ${continuation} without starting over.`),
  };
}

export function diagnoseStop(opts: {
  receipt: Receipt;
  items: readonly StepProgress[];
  events?: readonly ObservedEvent[];
  config?: StraddleConfiguration;
  readonly conflict?: SandboxConflict;
  sandbox?: SandboxSession;
  readonly planIntegrationType?: Choices['integrationType'];
  environment?: 'sandbox' | 'production';
  managedMcp?: boolean;
  env?: NodeJS.ProcessEnv;
  setupReportText?: string | null;
  goLiveReportText?: string | null;
  testEvidenceText?: string | null;
  integrationReportText?: string | null;
}): StopRecovery {
  const { receipt, items, config, sandbox, environment, env, managedMcp = false } = opts;
  const events = opts.events ?? [];
  const planOnly = sandbox?.kind === 'plan';
  const production = environment === 'production';
  const next = planOnly && receipt.state !== 'completed'
    ? 'straddle-plan'
    : nextStep(items);
  const step: SkillName | null = next
    ?? (receipt.state === 'completed' ? null : (receipt.sessions.at(-1)?.skills[0] ?? null));
  const stepTitle = step ? skillRoute(step).title : 'Complete';
  const ctx: StopContext = {
    step,
    stepTitle,
    keptAnswers: collectKeptAnswers(receipt, items, sandbox, environment),
    planOnly,
    production,
    program: receipt.program,
    continueCommand: wizardCmd(planOnly ? 'plan' : 'resume', { env }),
  };

  if (receipt.state === 'completed' && next === null) {
    const skippedGoLive = items.some((p) => p.skipped);
    return buildStopRecovery(ctx, {
      kind: 'complete',
      step: null,
      headline: skippedGoLive ? 'Integration complete (Go Live skipped)' : 'All steps complete',
      summary: skippedGoLive
        ? 'Your integration is built and tested in Sandbox, and you chose to finish without Go Live.'
        : 'Every required step in this program is complete.',
      action: 'Review the changed files and checklist before you merge.',
      canRetryStep: false,
      recheckItems: [],
      permissionNote: COMPLETE_PERMISSION_NOTE,
      plainContinueHint: `Run \`${wizardCmd('summary', { env })}\` to print the PR summary or \`${wizardCmd('status', { env })}\` to check run status.`,
    });
  }

  // A pre-launch blocker belongs to this attempt, but a generic process exit can hide the agent's actual stop.
  const abort = !receipt.stateReason || /\b(?:exit(?:ed)?|ended by signal|STRADDLE_ABORT)\b/i.test(receipt.stateReason)
    ? events.findLast(e => e.kind === 'marker' && e.marker.kind === 'abort')
    : undefined;
  const reason = sanitize((abort?.kind === 'marker' && abort.marker.reason) || receipt.stateReason || '').trim();
  const draft =
    diagnoseAgentAuth(receipt, reason, stepTitle, env)
    ?? (step === 'straddle-setup' ? null : diagnosePlanApproval(items, step, opts.integrationReportText))
    ?? (planOnly ? null : diagnoseSandboxConflict(opts.conflict, ctx, managedMcp))
    ?? (planOnly ? null : diagnoseStopReason(reason, ctx, managedMcp))
    ?? (planOnly ? null : diagnoseStraddleConfig(config, receipt, ctx, env))
    ?? (planOnly || production ? null : diagnoseSetupReport(opts.setupReportText, items, ctx, managedMcp))
    ?? (planOnly || production ? null : diagnoseModelMismatch(sandbox, receipt, stepTitle, opts.planIntegrationType))
    ?? (planOnly ? null : diagnoseGoLiveReport(ctx, opts.goLiveReportText))
    ?? (planOnly || production ? null : diagnoseTestEvidence(ctx, opts.testEvidenceText, managedMcp))
    ?? (planOnly || production ? null : diagnoseIntegrationReport(ctx, opts.integrationReportText))
    ?? diagnoseBlockedOrAborted(receipt, items, events, ctx);
  return buildStopRecovery(ctx, draft);
}

const STOP_TONES: Record<StopRecoveryKind, StopRecoveryTone> = {
  'sandbox-auth': 'danger',
  'agent-auth': 'danger',
  config: 'danger',
  'mcp-oauth': 'warning',
  'plan-approval': 'warning',
  'step-blocked': 'warning',
  aborted: 'warning',
  complete: 'success',
};

export function buildStopRecoveryView(
  recovery: StopRecovery,
  opts: BuildStopRecoveryViewOptions = {},
): StopRecoveryViewModel {
  const { canRetryStep, canReconnectSandbox } = recovery;
  const items = opts.items ?? [];
  const stepTitle = cleanLine(recovery.stepTitle);
  const reconnect = canRetryStep && canReconnectSandbox;
  const stopLabel = opts.stopLabel ?? (opts.continueCommand ? `Stop here (resume later with ${opts.continueCommand})` : 'Stop here');
  const actions: StopRecoveryActionOption[] = [];
  if (reconnect) actions.push({ id: 'reconnect', key: 'R', label: `Reconnect Sandbox and retry ${stepTitle}`, primary: true });
  if (canRetryStep) actions.push({ id: 'retry', key: 'T', label: `Retry ${stepTitle}`, ...(reconnect ? {} : { primary: true }) });
  if (opts.hasReport !== false) actions.push({ id: 'report', key: 'V', label: 'View full report' });
  if (opts.canOpenLog) actions.push({ id: 'log', key: 'L', label: 'Open session log' });
  if (opts.canEditAnswers) actions.push({ id: 'edit', key: 'E', label: 'Edit saved answers' });
  actions.push({ id: 'stop', key: 'Esc', label: cleanLine(stopLabel) });

  return {
    kind: recovery.kind,
    tone: STOP_TONES[recovery.kind],
    step: recovery.step,
    stepTitle,
    headline: cleanLine(recovery.headline),
    summary: cleanLine(recovery.summary),
    action: cleanLine(recovery.action),
    ...(recovery.signInTarget ? { signInTarget: cleanLine(recovery.signInTarget) } : {}),
    ...(recovery.signInReason ? { signInReason: cleanLine(recovery.signInReason) } : {}),
    recheckItems: recovery.recheckItems.map(cleanLine),
    keptAnswers: recovery.keptAnswers.map(cleanLine),
    changedFiles: (opts.changedFiles ?? []).map(cleanLine).filter(Boolean),
    permissionNote: cleanLine(recovery.permissionNote),
    plainContinueHint: cleanLine(recovery.plainContinueHint),
    canReconnectSandbox,
    canRetryStep,
    completedSteps: items.filter((p) => p.done || p.skipped).length,
    totalSteps: items.length,
    ...(items.length ? { stepSummary: cleanLine(statusLine(items, recovery.step ?? undefined)) } : {}),
    actions,
  };
}

export function formatStopRecoveryLines(
  recovery: StopRecovery,
  surface: 'workspace' | 'plain',
): string[] {
  const actionLabel = recovery.kind === 'complete' ? 'Next action' : 'Action to unblock';
  const lines: string[] = [
    recovery.headline,
    `${actionLabel}: ${recovery.action}`,
  ];
  if (recovery.summary && recovery.summary !== recovery.headline) {
    lines.push(`Why it stopped: ${recovery.summary}`);
  }
  if (recovery.signInTarget) lines.push(`Sign in to: ${recovery.signInTarget}`);
  if (recovery.signInReason) lines.push(`Why sign-in is needed: ${recovery.signInReason}`);

  if (surface === 'workspace') {
    if (recovery.keptAnswers.length > 0) lines.push(`Kept answers: ${recovery.keptAnswers.join(' · ')}`);
    if (recovery.recheckItems.length > 0) lines.push(`Checks to re-run: ${recovery.recheckItems.join('; ')}`);
  } else {
    if (recovery.recheckItems.length > 0) lines.push(`Checks to re-run: ${recovery.recheckItems.join('; ')}`);
    if (recovery.keptAnswers.length > 0) lines.push(`Kept answers: ${recovery.keptAnswers.join(' · ')}`);
  }

  lines.push(recovery.permissionNote);

  if (recovery.kind !== 'complete') {
    if (surface === 'workspace') {
      if (recovery.canRetryStep) {
        lines.push(recovery.canReconnectSandbox
          ? 'In this workspace: reconnect Sandbox or retry this step without repeating your answers.'
          : 'In this workspace: retry this step without repeating your answers.');
      }
      lines.push(`From your terminal: ${recovery.plainContinueHint}`);
    } else {
      lines.push(`Continue: ${recovery.plainContinueHint}`);
    }
  } else if (surface === 'plain') {
    lines.push(recovery.plainContinueHint);
  }

  return lines.map(cleanLine).filter(Boolean);
}
