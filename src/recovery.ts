import { CLIENT_LABEL, LOGIN_COMMAND, type ClientName } from './clients.ts';
import { wizardCmd } from './command.ts';
import type { StraddleConfiguration } from './configuration.ts';
import type { ObservedEvent, ReportedMarker } from './events.ts';
import { redact } from './log.ts';
import { header, section, tableRows } from './markdown.ts';
import { skillRoute, type SkillName } from './programs.ts';
import { latestTestRun, nextStep, runningAppRows, testEvidenceIncompleteReason, type StepProgress } from './progress.ts';
import type { Receipt } from './receipt.ts';
import { modelMatches, workspaceAccess, type SandboxSession } from './sandbox.ts';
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

const RETRY_PERMISSION_NOTE = 'Retrying resumes from this step without repeating the interview. It never approves a plan, edits project files, or authorizes any Sandbox write.';
const COMPLETE_PERMISSION_NOTE = 'No further writes or approvals are needed. Review the changed files and checklist before you merge.';

const NON_BLOCKING_RESULT = /^(?:pass(?:ed)?|ok|ready|search passed|warning\b|warn\b|n\/a\b)/i;
const OMITTED_CHECK = /\b(?:not run|skipped|declined|optional|not required|not applicable)\b/i;
const PLACEHOLDER_CELL = /^(?:none|-|n\/a|\.+)$/i;
const NETWORK_OR_SERVER_FAILURE = /\b(?:429|5\d\d|timeout|timed out|econnrefused|enotfound|econnreset|network|unreachable|dns|offline|rate[ -]?limit(?:ed|ing|s)?|too many requests)\b/i;

interface AuthSignal { readonly code: '401' | '403'; readonly detail: string }
interface ConfigSignal { readonly kind: 'env-or-host' | 'live-key' | 'model-mismatch'; readonly detail: string }

interface StopContext {
  readonly step: SkillName | null;
  readonly stepTitle: string;
  readonly keptAnswers: readonly string[];
  readonly planOnly: boolean;
  readonly production: boolean;
  readonly plainContinueHint: string;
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
  if (/\bunauthorized\b|\bexpired\b|invalid (?:token|key|credentials?)|revoked|re-?authenticate|not authenticated|auth(?:entication)? failed|oauth/i.test(detail)) return '401';
  return 'other';
}

function rowMentions(row: Record<string, string>, pattern: RegExp): boolean {
  for (const column in row) {
    if (pattern.test(row[column]!)) return true;
  }
  return false;
}

function isNonBlockingCheck(result: string, row?: Record<string, string>): boolean {
  return NON_BLOCKING_RESULT.test(result) || (row ? rowMentions(row, OMITTED_CHECK) : OMITTED_CHECK.test(result));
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

function mcpOauthDraft(auth: AuthSignal, stepTitle: 'Setup' | 'Test', managedMcp: boolean): StopDraft {
  const check = stepTitle === 'Setup' ? 'API MCP authenticated (straddle-api)' : 'Authenticated read (straddle-api MCP)';
  const report = stepTitle === 'Setup' ? 'Setup (straddle-setup.md)' : 'Test verification (straddle-test-evidence.md)';
  if (auth.code === '403') {
    return {
      kind: 'mcp-oauth',
      headline: 'straddle-api MCP request rejected (HTTP 403)',
      summary: `The required straddle-api MCP check was rejected with HTTP 403 (${auth.detail}). The Sandbox account bound to straddle-api MCP may lack permissions or point to the wrong account.`,
      action: managedMcp
        ? `Check Sandbox permissions or run \`straddle auth login\` to switch accounts for managed \`straddle mcp stdio\`, then retry ${stepTitle}.`
        : `Check the account and permissions for \`straddle-api\` MCP in your coding agent, then retry ${stepTitle}.`,
      signInTarget: 'straddle-api MCP (Sandbox account with required permissions)',
      signInReason: 'The `straddle-api` MCP check returned HTTP 403 (forbidden). Verify your Sandbox account permissions and selection, or reconnect with an account that has access.',
      canReconnectSandbox: managedMcp === true,
      recheckItems: ['Sandbox account permissions for straddle-api MCP', check, report],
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

type ParsedSetupReport =
  | { readonly isBlocked: false; readonly nextActions: readonly string[] }
  | {
    readonly isBlocked: true;
    readonly statusDetail: string;
    readonly blockingBullets: readonly string[];
    readonly nextActions: readonly string[];
    readonly cliAuthFailure: AuthSignal | null;
    readonly apiMcpAuthFailure: AuthSignal | null;
    readonly missingApiKey: boolean;
    readonly configConflict: ConfigSignal | null;
    readonly otherBlockers: readonly { readonly check: string; readonly detail: string }[];
  };

function parseSetupReport(rawText: string): ParsedSetupReport {
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const setupResult = (header(sanitized, 'Setup result') ?? '').trim().toLowerCase();
  const isComplete = status.word === 'complete'
    || (status.word === '' && (setupResult === 'ready' || setupResult === 'ready_with_warnings'));
  const isBlocked = !isComplete && (status.word === 'blocked' || setupResult === 'blocked');

  const blockingBullets = sectionBullets(sanitized, 'Blocking');
  const nextActions = sectionBullets(sanitized, 'Next actions').map(cleanUntrusted).filter(Boolean);
  if (!isBlocked) {
    return { isBlocked: false, nextActions };
  }

  let cliAuthFailure: AuthSignal | null = null;
  let apiMcpAuthFailure: AuthSignal | null = null;
  let missingApiKey = false;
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
    hasCliRow ||= cli;
    hasApiMcpRow ||= apiMcp;
    if (isNonBlockingCheck(result, row)) continue;

    if (/^docs mcp$/i.test(check)) {
      if (isBlockingFailureResult(result)) otherBlockers.push({ check: 'Docs MCP', detail: cleanUntrusted(result) });
    } else if (cli) {
      if (/^fail(?:ed)?\b/i.test(result)) cliAuthFailure ??= recordAuthFailure('Authenticated request (CLI)', result);
    } else if (apiMcp) {
      if (/^fail(?:ed)?\b/i.test(result)) apiMcpAuthFailure ??= recordAuthFailure('API MCP authenticated', result);
    } else if (/^api key$/i.test(check)) {
      if (/live key|sk_live_/i.test(result)) recordConfig('live-key', result);
      else if (/^missing\b|not set|no api key/i.test(result)) missingApiKey = true;
      else if (isBlockingFailureResult(result)) otherBlockers.push({ check: 'API key', detail: cleanUntrusted(result) });
    } else if (/^environment$/i.test(check)) {
      if (/resolved default only|not explicitly selected|configuration failure|STRADDLE_BASE_URL|STRADDLE_ENVIRONMENT|not sandbox|\bproduction\b|conflicting|disagree/i.test(result)) {
        recordConfig('env-or-host', result);
      } else if (isBlockingFailureResult(result)) {
        otherBlockers.push({ check: 'Environment', detail: cleanUntrusted(result) });
      }
    } else if (/^(?:integration type|business model)$/i.test(check) && /mismatch|disagree|conflict/i.test(result)) {
      recordConfig('model-mismatch', result);
    } else if (isBlockingFailureResult(result)) {
      otherBlockers.push({ check: cleanUntrusted(check), detail: cleanUntrusted(result) });
    }
  }

  for (const item of [...setupStatusItems(status.detail), ...blockingBullets]) {
    if (isNonBlockingCheck(item)) continue;
    if (/docs mcp/i.test(item)) {
      if (!otherBlockers.some((b) => b.check === 'Docs MCP')) {
        otherBlockers.push({ check: 'Docs MCP', detail: cleanUntrusted(item) });
      }
    } else if (/live key|sk_live_/i.test(item)) {
      recordConfig('live-key', item);
    } else if (/(?:business model|integration type).*(?:mismatch|disagree|conflict)|(?:mismatch|disagree|conflict).*(?:business model|integration type|sandbox key)/i.test(item)) {
      recordConfig('model-mismatch', item);
    } else if (/environment not explicitly selected|resolved default only|STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL|not the sandbox host|environment other than sandbox|conflicting.*environment|disagree/i.test(item)) {
      recordConfig('env-or-host', item);
    } else if (/api mcp authenticated|straddle-api.*(?:oauth|401|403|unauthorized|expired|forbidden)|oauth.*straddle-api/i.test(item)) {
      if (!hasApiMcpRow) apiMcpAuthFailure ??= recordAuthFailure('API MCP authenticated', item);
    } else if (/(?:authenticated request\s*\(cli\)|sandbox (?:cli|key|token|session|credentials?)).*(?:401|403|unauthorized|expired|forbidden|rejected|invalid)/i.test(item)) {
      if (!hasCliRow) cliAuthFailure ??= recordAuthFailure('Authenticated request (CLI)', item);
    } else if (/\b(?:no api key|no sandbox key|missing (?:local )?(?:sandbox )?api key|STRADDLE_API_KEY is not set)\b/i.test(item)) {
      missingApiKey = true;
    }
  }

  return {
    isBlocked: true,
    statusDetail: cleanUntrusted(status.detail),
    blockingBullets: blockingBullets.map(cleanUntrusted).filter(Boolean),
    nextActions,
    cliAuthFailure,
    apiMcpAuthFailure,
    missingApiKey,
    configConflict,
    otherBlockers,
  };
}

function diagnoseSetupReport(
  setupReportText: string | null | undefined,
  items: readonly StepProgress[],
  step: SkillName | null,
  managedMcp: boolean,
): StopDraft | null {
  if (!setupReportText) return null;
  const setupItem = items.find((p) => p.skill === 'straddle-setup');
  if (setupItem ? setupItem.finished : step !== 'straddle-setup') return null;
  const setup = parseSetupReport(setupReportText);
  if (!setup.isBlocked) return null;

  if (setup.configConflict) {
    if (setup.configConflict.kind === 'live-key') {
      return {
        kind: 'config',
        headline: 'Live API key used in Sandbox',
        summary: `Setup blocked because a live API key is configured for Sandbox (${setup.configConflict.detail}).`,
        action: 'Unset the live key and switch to a Sandbox key or Straddle CLI Sandbox login, then retry Setup without starting over.',
        canReconnectSandbox: true,
        recheckItems: ['Sandbox API key environment check', 'Authenticated request (CLI)', 'Setup (straddle-setup.md)'],
      };
    }
    if (setup.configConflict.kind === 'model-mismatch') {
      return {
        kind: 'config',
        headline: 'Business model does not match Sandbox key',
        summary: `Setup blocked on a business model mismatch (${setup.configConflict.detail}).`,
        action: 'Update your business model answer or connect a Sandbox key that matches your account type, then retry Setup without starting over.',
        canReconnectSandbox: true,
        recheckItems: ['Business model vs Sandbox access check', 'Authenticated request (CLI)', 'Setup (straddle-setup.md)'],
      };
    }
    return {
      kind: 'config',
      headline: 'Sandbox environment configuration conflict',
      summary: `Setup blocked on environment configuration (${setup.configConflict.detail || setup.statusDetail}).`,
      action: 'Set STRADDLE_ENVIRONMENT=sandbox and clear any conflicting STRADDLE_BASE_URL, then retry Setup without starting over.',
      recheckItems: ['STRADDLE_ENVIRONMENT=sandbox check', 'STRADDLE_BASE_URL check', 'Setup (straddle-setup.md)'],
    };
  }

  if (setup.cliAuthFailure) {
    return sandboxAuthDraft(setup.cliAuthFailure, 'Setup', 'Authenticated request (CLI)', [
      ...(setup.apiMcpAuthFailure ? ['API MCP authenticated (straddle-api)'] : []),
      'Setup (straddle-setup.md)',
    ]);
  }
  if (setup.missingApiKey) {
    return sandboxAuthDraft('missing', 'Setup', 'Authenticated request (CLI)', [
      ...(setup.apiMcpAuthFailure ? ['API MCP authenticated (straddle-api)'] : []),
      'Setup (straddle-setup.md)',
    ]);
  }
  if (setup.apiMcpAuthFailure) {
    return mcpOauthDraft(setup.apiMcpAuthFailure, 'Setup', managedMcp);
  }

  return {
    kind: 'step-blocked',
    headline: 'Setup blocked',
    summary: setup.otherBlockers.length
      ? setup.otherBlockers.map((b) => `${b.check}: ${b.detail}`).join('; ')
      : setup.blockingBullets[0] || setup.statusDetail || 'Setup reported blocking checks',
    action: setup.nextActions[0] ?? 'Fix the blocking checks in straddle-setup.md, then retry Setup without starting over.',
    recheckItems: [...setup.otherBlockers.map((b) => b.check), 'Setup (straddle-setup.md)'],
  };
}

function diagnoseAgentAuth(
  receipt: Receipt,
  events: readonly ObservedEvent[],
  stepTitle: string,
  env?: NodeJS.ProcessEnv,
): StopDraft | null {
  if (receipt.mode !== 'auto' || !receipt.client) return null;
  const client: ClientName = receipt.client;
  const loginCommand = LOGIN_COMMAND[client];
  const label = CLIENT_LABEL[client];
  const reasons = [
    receipt.stateReason,
    ...events.flatMap((e) => (e.kind === 'marker' && e.marker.kind === 'abort' && e.marker.reason ? [e.marker.reason] : [])),
  ];
  const signedOut = reasons.some((raw) => {
    const text = sanitize(raw);
    if (!text) return false;
    if (/straddle auth login|STRADDLE_API_KEY|straddle-api|sandbox/i.test(text) && !text.toLowerCase().includes(loginCommand.toLowerCase())) {
      return false;
    }
    return text.toLowerCase().includes(loginCommand.toLowerCase())
      || /loggedIn\s*===?\s*false|\bnot logged in\b|\bsigned out\b|\blogged out\b|\bneeds sign[- ]in\b|\bsign in with\b/i.test(text)
      || new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*(?:sign in|login|not authenticated|auth)`, 'i').test(text);
  });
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
    if (/not approved as it stands|earlier version of|plan not approved|changed after you approved it/i.test(activeDetail)) {
      modified = /earlier version of|changed after you approved it/i.test(activeDetail);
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
  step: SkillName | null,
  stepTitle: string,
  environment?: 'sandbox' | 'production',
): StopDraft | null {
  if (!config?.errors.length) return null;
  if (step !== null && step !== 'straddle-setup' && !skillRoute(step).sendsStraddleRequests && !/configuration error/i.test(receipt.stateReason)) {
    return null;
  }
  const isProduction = environment === 'production'
    || config.errors.some((error) => /\bProduction\b|\bnot production\b/.test(error));

  const malformedKey = config.errors.find((error) => /without spaces or line breaks/i.test(error));
  if (malformedKey) {
    const target = isProduction || /production key/i.test(malformedKey) ? 'Production' : 'Sandbox';
    return {
      kind: 'config',
      headline: `${target} API key is malformed`,
      summary: `STRADDLE_API_KEY is not a valid ${target} key.`,
      action: `Set STRADDLE_API_KEY to one ${target} key without spaces or line breaks, then retry ${stepTitle} without starting over.`,
      recheckItems: [`${target} API key format`, ...(step ? [`${stepTitle} step`] : [])],
    };
  }

  const joined = config.errors.map(cleanUntrusted).join('; ');
  if (isProduction) {
    if (config.errors.some((e) => /STRADDLE_API_KEY is a Sandbox key|Use a Production key/i.test(e))) {
      return {
        kind: 'config',
        headline: 'Sandbox API key used in Production',
        summary: `STRADDLE_API_KEY is a Sandbox key (${joined}). Production runs require a Production key.`,
        action: `Unset the Sandbox STRADDLE_API_KEY and pipe a Production key to \`straddle auth set-token --stdin\` or set a Production STRADDLE_API_KEY, then retry ${stepTitle} without starting over.`,
        recheckItems: ['Production API key environment check', 'STRADDLE_ENVIRONMENT=production check', ...(step ? [`${stepTitle} step`] : [])],
      };
    }
    if (config.errors.some((e) => /STRADDLE_BASE_URL|disagree|not production|not the Production host/i.test(e))) {
      return {
        kind: 'config',
        headline: 'Production configuration conflict',
        summary: `Shell configuration conflicts with Production (${joined}).`,
        action: `Unset STRADDLE_BASE_URL (or set it to https://production.straddle.com) and set STRADDLE_ENVIRONMENT=production, then retry ${stepTitle} without starting over.`,
        recheckItems: ['STRADDLE_ENVIRONMENT=production check', 'STRADDLE_BASE_URL check', ...(step ? [`${stepTitle} step`] : [])],
      };
    }
    if (config.key === 'missing' && !config.savedLogin) {
      return {
        kind: 'config',
        headline: 'Production credentials needed',
        summary: `${stepTitle} needs Production credentials, and no Production API key or saved Production Straddle CLI login is configured.`,
        action: `Pipe a Production key to \`straddle auth set-token --stdin\` or set STRADDLE_API_KEY and STRADDLE_ENVIRONMENT=production in your shell, then retry ${stepTitle} without starting over.`,
        recheckItems: ['Production API key / Straddle CLI login', ...(step ? [`${stepTitle} step`] : [])],
      };
    }
    return {
      kind: 'config',
      headline: 'Production configuration conflict',
      summary: `Production environment is not explicitly configured (${joined}).`,
      action: `Set STRADDLE_ENVIRONMENT=production in your shell, then retry ${stepTitle} without starting over.`,
      recheckItems: ['STRADDLE_ENVIRONMENT=production check', ...(step ? [`${stepTitle} step`] : [])],
    };
  }

  if (config.liveKey || /live key/i.test(joined)) {
    return {
      kind: 'config',
      headline: 'Live API key used in Sandbox',
      summary: `STRADDLE_API_KEY is a live key (${joined}). Guided setup and Sandbox steps refuse live keys.`,
      action: `Unset the live STRADDLE_API_KEY and connect a Sandbox key or Straddle CLI Sandbox login, then retry ${stepTitle} without starting over.`,
      canReconnectSandbox: true,
      recheckItems: ['Sandbox API key environment check', 'STRADDLE_ENVIRONMENT=sandbox check', ...(step ? [`${stepTitle} step`] : [])],
    };
  }
  if (config.errors.some((e) => /STRADDLE_BASE_URL|disagree|not sandbox|not the Sandbox host/i.test(e))) {
    return {
      kind: 'config',
      headline: 'Sandbox configuration conflict',
      summary: `Shell configuration conflicts with Sandbox (${joined}).`,
      action: `Unset STRADDLE_BASE_URL (or set it to https://sandbox.straddle.com) and set STRADDLE_ENVIRONMENT=sandbox, then retry ${stepTitle} without starting over.`,
      recheckItems: ['STRADDLE_ENVIRONMENT=sandbox check', 'STRADDLE_BASE_URL check', ...(step ? [`${stepTitle} step`] : [])],
    };
  }
  if (config.key === 'missing' && !config.savedLogin) {
    return sandboxAuthDraft('missing', stepTitle, `${stepTitle} step`);
  }
  return {
    kind: 'config',
    headline: 'Sandbox configuration conflict',
    summary: `Sandbox environment is not explicitly configured (${joined}).`,
    action: `Set STRADDLE_ENVIRONMENT=sandbox in your shell, then retry ${stepTitle} without starting over.`,
    recheckItems: ['STRADDLE_ENVIRONMENT=sandbox check', ...(step ? [`${stepTitle} step`] : [])],
  };
}

function diagnoseModelMismatch(
  sandbox: SandboxSession | undefined,
  receipt: Receipt,
  stepTitle: string,
): StopDraft | null {
  if (!sandbox) return null;
  const access = sandbox.access ?? (sandbox.workspace ? workspaceAccess(sandbox.workspace) : undefined);
  const chosenModel = receipt.context.choices?.integrationType;
  if (!access || !chosenModel || chosenModel === 'not decided' || modelMatches(access, chosenModel)) return null;
  if (receipt.state !== 'blocked' && !/mismatch|model|direct|embed/i.test(receipt.stateReason)) return null;
  return {
    kind: 'config',
    headline: 'Business model does not match Sandbox key',
    summary: `Your Sandbox connection has ${access} access, which does not match your ${chosenModel} business model choice.`,
    action: `Change your business model answer or connect a ${chosenModel === 'direct' ? 'Direct' : 'Embed'} Sandbox key, then retry ${stepTitle} without starting over.`,
    canReconnectSandbox: true,
    recheckItems: ['Business model vs Sandbox access check', `${stepTitle} step`],
  };
}

function diagnoseGoLiveReport(step: SkillName | null, rawText?: string | null): StopDraft | null {
  if (step !== 'straddle-go-live' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const result = (header(sanitized, 'Result') ?? '').trim().toLowerCase();
  if (status.word === 'ready' || (status.word === '' && result === 'ready')) return null;

  if (result === 'blocked' || /configuration error|STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL/i.test(status.detail)) {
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

function diagnoseTestEvidence(step: SkillName | null, rawText: string | null | undefined, managedMcp: boolean): StopDraft | null {
  if (step !== 'straddle-test' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  const incompleteReason = testEvidenceIncompleteReason(sanitized);
  if (status.word === 'complete' && !incompleteReason) return null;

  const run = latestTestRun(sanitized);
  for (const row of tableRows(section(run, 'Discovery and authenticated execution'))) {
    const check = (row.Check ?? '').trim();
    const result = (row.Result ?? '').trim();
    if (!/authenticated/i.test(check) || !result || isNonBlockingCheck(result, row)) continue;
    if (!/fail|401|403|unauthorized|expired|forbidden/i.test(result)) continue;
    const code = classifyHttpAuthCode(result);
    if (code === 'other') continue;
    const auth: AuthSignal = { code, detail: cleanUntrusted(`${check}: ${result}`) };
    if (rowMentions(row, /straddle-api|\bmcp\b/i)) return mcpOauthDraft(auth, 'Test', managedMcp);
    return sandboxAuthDraft(auth, 'Test', 'Authenticated Sandbox read', ['Test verification (straddle-test-evidence.md)']);
  }

  const envLine = (header(run, 'Environment') ?? '').trim();
  if (/configuration error/i.test(envLine)) {
    return {
      kind: 'config',
      headline: 'Test blocked on Sandbox configuration',
      summary: cleanUntrusted(envLine),
      action: 'Set STRADDLE_ENVIRONMENT=sandbox and clear conflicting host overrides, then retry Test without starting over.',
      recheckItems: ['STRADDLE_ENVIRONMENT=sandbox check', 'Test verification (straddle-test-evidence.md)'],
    };
  }

  const failedAppRows = runningAppRows(sanitized)
    .filter((r) => r.verdict !== 'passed')
    .map((r) => ({ flow: cleanUntrusted(r.flow), verdict: r.verdict }));
  const failedScenarios = tableRows(section(run, 'Sandbox scenarios'))
    .map((row) => ({
      scenario: cleanUntrusted(row.Scenario ?? ''),
      result: cleanUntrusted(row['Result (passed, failed, not run, not observed)'] ?? row.Result ?? ''),
    }))
    .filter((s) => s.scenario && s.result && !PLACEHOLDER_CELL.test(s.scenario) && /^(?:failed|not observed|not run)/i.test(s.result));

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
      : 'Address the failed or unverified checks in straddle-test-evidence.md, then retry Test without starting over.',
    recheckItems: [
      ...failedAppRows.map((r) => `Running-app check: ${r.flow}`),
      ...failedScenarios.slice(0, 3).map((s) => `Sandbox scenario: ${s.scenario}`),
      'Test verification (straddle-test-evidence.md)',
    ],
  };
}

function diagnoseIntegrationReport(step: SkillName | null, rawText: string | null | undefined): StopDraft | null {
  if (step !== 'straddle-integrate' || !rawText) return null;
  const sanitized = sanitize(rawText);
  const status = parseStatusHeader(sanitized);
  if (status.word === 'complete') return null;

  if (/configuration error|STRADDLE_ENVIRONMENT|STRADDLE_BASE_URL|live key/i.test(status.detail)) {
    return {
      kind: 'config',
      headline: 'Integrate blocked on Sandbox configuration',
      summary: cleanUntrusted(status.detail),
      action: 'Fix your Sandbox environment configuration, then retry Integrate without starting over.',
      canReconnectSandbox: /live key/i.test(status.detail),
      recheckItems: ['Sandbox configuration check', 'Integrate (straddle-integration-report.md)'],
    };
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
    action: nextLines[0] ?? 'Finish the deferred rows in straddle-integration-report.md, then retry Integrate without starting over.',
    recheckItems: [...deferred.slice(0, 4).map((r) => r.planRow), 'Integrate (straddle-integration-report.md)'],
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
    const cleanReason = cleanUntrusted(abortMarker?.reason || receipt.stateReason || `${stepTitle} reported a blocker`);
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
    plainContinueHint: cleanLine(draft.plainContinueHint ?? ctx.plainContinueHint),
  };
}

export function diagnoseStop(opts: {
  receipt: Receipt;
  items: readonly StepProgress[];
  events?: readonly ObservedEvent[];
  config?: StraddleConfiguration;
  sandbox?: SandboxSession;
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
    ? receipt.sessions.at(-1)?.skills[0] ?? 'straddle-plan'
    : nextStep(items);
  const step: SkillName | null = next
    ?? (receipt.state === 'completed' ? null : (receipt.sessions.at(-1)?.skills[0] ?? null));
  const stepTitle = step ? skillRoute(step).title : 'Complete';
  const resumeCommand = wizardCmd('resume', { env });
  const ctx: StopContext = {
    step,
    stepTitle,
    keptAnswers: collectKeptAnswers(receipt, items, sandbox, environment),
    planOnly,
    production,
    plainContinueHint: step
      ? `Run \`${resumeCommand}\` to retry from ${stepTitle} without starting over.`
      : `Run \`${resumeCommand}\` to continue without starting over.`,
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

  const draft =
    diagnoseAgentAuth(receipt, events, stepTitle, env)
    ?? (planOnly || production ? null : diagnoseSetupReport(opts.setupReportText, items, step, managedMcp))
    ?? diagnosePlanApproval(items, step, opts.integrationReportText)
    ?? (planOnly ? null : diagnoseStraddleConfig(config, receipt, step, stepTitle, environment))
    ?? (planOnly || production ? null : diagnoseModelMismatch(sandbox, receipt, stepTitle))
    ?? (planOnly ? null : diagnoseGoLiveReport(step, opts.goLiveReportText))
    ?? (planOnly || production ? null : diagnoseTestEvidence(step, opts.testEvidenceText, managedMcp))
    ?? (planOnly || production ? null : diagnoseIntegrationReport(step, opts.integrationReportText))
    ?? diagnoseBlockedOrAborted(receipt, items, events, ctx);

  return buildStopRecovery(ctx, draft);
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
      const workspaceHint = recovery.canReconnectSandbox && recovery.canRetryStep
        ? 'In this workspace: reconnect Sandbox or retry this step without repeating your answers.'
        : recovery.canRetryStep
          ? 'In this workspace: retry this step without repeating your answers.'
          : 'In this workspace: reopen the saved run to continue.';
      lines.push(workspaceHint);
      lines.push(`From your terminal: ${recovery.plainContinueHint}`);
    } else {
      lines.push(`Continue: ${recovery.plainContinueHint}`);
    }
  } else if (surface === 'plain') {
    lines.push(recovery.plainContinueHint);
  }

  return lines.map(cleanLine).filter(Boolean);
}
