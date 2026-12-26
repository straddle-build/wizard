import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants as osConstants, homedir, tmpdir } from 'node:os';
import { dirname, extname, join, sep } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ADD_CAPABILITY_SPECS, addBuildPrompt, addPlanPrompt, capabilityPickerHint, detectedAddCapabilities,
  isCapabilityDetected, missingAddCapabilities, resolveAddCapability, type AddCapability,
} from './add.ts';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, nestedAgentHint, resolveAgent, saveAgentPreference, supportsTask,
  type Blocked,
} from './agent-choice.ts';
import {
  actionableAuditFindings, auditFindingsScrollbackDocument, compareAuditReports, formatSeverityLabel, parseAuditReport, parseFindingSelection,
  type AuditFinding, type AuditRemediationDiff, type ParsedAuditReport,
} from './audit.ts';
import {
  PLUGIN_RELEASES, bundleLabel, cachedVersion, compareUrl, downloadRelease, editedCopy, editedDir, isOffline, listReleases, loadCachedRelease, loadLocalBundle, newerOutsideRange, pickRelease,
  releaseCommits, releaseDir, releaseNotes, releasesSince, type Bundle, type BundleCheck, type EditedCopy, type KeptEdits, type Release,
} from './bundle.ts';
import {
  BINARY, CLIENT_LABEL, EVENT_SURFACE, EXIT_HINT, LOGIN_COMMAND, PLUGIN_LOAD_MODE, claudeCommandHook, codexManagedMcp, codexMcpOff, detectPickerAgents, displayCommand,
  findAntigravityConversation, findOpenCodeSession, inspectClient, installPlan, isReviewClientName, launchCommand,
  agentCommand, listAntigravityConversations, listOpenCodeSessions, managedMcpReadiness, manualHandoff, oneShotHandoff, pluginApiAuth, reviewCommand, reviewSettings, runCommands, supportsClientManagedMcp, updatePlan, writeManagedMcpPluginDir,
  type ClientName, type ClientState, type Command, type CommandResult, type Handoff, type ManagedMcpServer, type McpConfigPlan, type PickerDetection,
} from './clients.ts';
import { checklistPage, followCodex } from './codex.ts';
import { wizardCmd, wizardCommandPrefix, wizardCommandTokens } from './command.ts';
import { straddleConfiguration, type StraddleConfiguration } from './configuration.ts';
import { dashboardApiKeysGuidance, dashboardHandoffGuidance, dashboardPaymentGuidance, safeDashboardPaymentId, safeDashboardResourceId, type DashboardPaymentKind } from './dashboard.ts';
import { deliveryContext, deliveryLines, persistDelivery, repoDelivery, resolveDelivery, savedDelivery, type Delivery, type DeliveryDecision, type PersistedDeliverySource, type SavedDelivery } from './delivery.ts';
import { PROVIDER_LABEL, STRADDLE_CAPABILITY_LABEL, STRADDLE_NOTIFICATION_LABEL, changedFiles, discover, discoverWorkspaceApps, globPattern, isProviderName, isProviderPackage, isProviderPath, providerReference, readRepoFile, snapshot, type ProviderName, type RepoFacts, type Snapshot, type StraddleSdk, type StraddleUsage, type WorkspaceApp } from './discovery.ts';
import { appendEvents, parseMarkers, readObservedEvents, transcriptAssistantMessages, verifyChecklist, type Rollout } from './events.ts';
import { acceptsMultilineArgs, resolveExecutable, safeSubprocessEnv, shellCommand, terminateProcessTree } from './exec-path.ts';
import { SDK_FOR_LANGUAGE, agentPicker, detectSdkForContext, labels, names, setupCatalog, type AgentChoice, type Answers, type DetectedSdk } from './integration-draft.ts';
import { offerLog, openFile, redact, writeLog } from './log.ts';
import {
  FILE_LEGEND, HANDOFF_LEGEND, buildLiveStatusViewModel, buildReadinessViewModel,
  type BuildReadinessViewOptions, type JourneyPickerViewModel, type ReadinessViewModel, type RevisionFieldKey, type RevisionFieldRow, type RevisionViewModel,
} from './journey-models.ts';
import { header, section, tableRows } from './markdown.ts';
import { PLAN_LABELS, planChoice, planDecisionLog, readPlanDecisionLog, type PlanDecisionLog } from './plan-decisions.ts';
import { REVIEW_LINE, REVIEW_REPORT, REVIEW_SCOPE_LINE, codeHash, currentBaseline, ensureBaseline, formatReviewSummary, hasReview, parseReport, pruneReviewArtifacts, runRef, runStandaloneReview, saveReport, validateBaseRef, writeReviewScope, type ReviewClientName, type ReviewStatus } from './review.ts';
import { ADD_CONTRACT_FILES, ADD_INTEGRATION_REPORT, ADD_PLAN, ADD_TEST_EVIDENCE, AUDIT_REPORT, CONTRACT_FILES, INTEGRATION_PLAN, MIGRATION_PLAN, PLAN_VISUAL, PRODUCTION_WARNING_COPY, REVIEW_SKILL, SKILL_ARTIFACTS, UPGRADE_REPORT, isProductionAllowedSkill, programFor, programSkills, skillEditGateFor, skillRecordFor, skillReportFor, skillRequiresFor, skillRoute, stepTitles, type ProgramName, type SkillName } from './programs.ts';
import { ADD_RECORDED_IDS, RECORDED_IDS, approvalHash, extractRecordedSandboxIds, formatProgramRunStatus, formatRunStatus, goLiveSkippable, latestTestRun, nextStep, planApprovalFromText, planApprovalStatus, progress, runningAppRows, statusLine, type PlanApprovalStatus, type StepProgress } from './progress.ts';
import { CHOICE_KEYS, SESSION_ID, WIZARD_DIR, isAdoptedReceipt, loadReceipt, newReceipt, receiptExcludes, receiptPath, saveReceipt, type Answer, type Choices, type ExistingIntegrationGoal, type LoadedReceipt, type Mode, type Receipt, type RunState, type SdkSource, type SessionRun } from './receipt.ts';
import {
  appEnvFromDecision, formatReadinessHandoff, offlineManagedMcpServer, readinessSource, reconcileReadiness,
  runUpfrontSetupChecks, upfrontSetupPlan,
  type EnvWriteDecision, type ReadinessSession, type ReadinessSnapshot, type RunUpfrontSetupChecksOptions, type UpfrontSetupCheckResult, type UpfrontSetupPlan,
} from './readiness.ts';
import { checkRunOwner, ReceiptConflict } from './receipt-store.ts';
import { buildStopRecoveryView, diagnoseStop, formatStopRecoveryLines, type StopRecovery } from './recovery.ts';
import { computeRevisionImpact, formatRevisionLines, onboardingOverview, privacyLines, sdkRecommendation, type DraftSnapshot } from './revision.ts';
import { StateFileError } from './state-files.ts';
import { cliStore, environmentEnv, modelMatches, sandboxConflict, sandboxEnv, workspaceAccess, workspaceIntegrationType, workspaceTypeLabel, writeSandboxEnv, type SandboxSession } from './sandbox.ts';
import { PR_SUMMARY_FILE, generatePrSummary } from './summary.ts';
import { spawnInteractive } from './terminal.ts';
import { resolveDisplayMode } from './tui-app.ts';
import { createInlinePrompter, type InlinePrompter } from './tui-prompt.ts';
import { renderScrollbackReport, shouldUseTuiScrollback, type ScrollbackDocument } from './tui-scrollback.ts';
import { sanitize, sanitizeOneLine } from './tui.ts';
import { Prompter, type InteractiveShortcut, type Option } from './ui.ts';
import type { LaunchChoice, Workspace } from './preview.ts';
import { bundledCli, cliSummary, sessionEnv } from './straddle-cli.ts';
import { planScopes, type OutcomeSubmitPayload } from './interactive-models.ts';
import { EXPERIMENTS_FILE, REQUIRED_RUNNING_APP_GUIDANCE, chooseTestIntent, experimentPrompt, inspectApprovedPlans, loadOutcomeCatalog, submittedIntent, type ApprovedPlanFile, type TestIntent } from './test-scenarios.ts';
import { buildUpgradePrompt, formatUpgradeReportScrollback, installedSdkVersion, runUpgradeAudit, writeUpgradeReport, type UpgradeReport } from './upgrade.ts';
import { WIZARD_VERSION } from './version.ts';
import { matchingItems } from './workspace-screen.ts';

export interface JourneyOptions {
  repo: string;
  explicitDir?: boolean;
  env: NodeJS.ProcessEnv;
  io: Prompter;
  bundlePath: string | undefined;
  workspace?: Workspace;
  sandbox?: SandboxSession;
  resolvedBundle?: Bundle;
  commandArgs?: readonly string[];
  client: ClientName | undefined;
  mode: Mode | undefined;
  exclude: string[];
  yes?: boolean;
  noInput?: boolean;
  environment?: 'sandbox' | 'production';
  testPlan?: ApprovedPlanFile;
  fix?: boolean;
  addCapability?: AddCapability;
  retry?: boolean;
  keyReplaced?: boolean;
  upfrontChoiceMade?: boolean;
  upfrontMcpDetail?: string;
  upfrontReadiness?: ReadinessSnapshot;
  // Ask to open the session log when a session ends: a terminal on both ends, and not --json.
  offerLog: boolean;
}
function journeyEnvironment(opts: JourneyOptions): 'sandbox' | 'production' {
  return opts.environment ?? 'sandbox';
}

export function resolveManagedMcp(
  repo: string,
  env: NodeJS.ProcessEnv,
  environment: 'sandbox' | 'production',
  sandbox?: SandboxSession,
): ManagedMcpServer | undefined {
  return offlineManagedMcpServer(repo, env, environment, sandbox).server;
}

export async function gateProduction(opts: JourneyOptions, skills: readonly SkillName[], label: string): Promise<JourneyOptions | number> {
  if (journeyEnvironment(opts) !== 'production') return opts;
  const blocked = skills.filter((s) => !isProductionAllowedSkill(s));
  if (!blocked.length && !(opts.fix && skills.includes('straddle-audit'))) {
    opts.io.say(PRODUCTION_WARNING_COPY);
    opts.io.say();
    return opts;
  }
  const interactive = opts.io.isInteractive && !opts.yes && !opts.noInput && !isCiEnv(opts.env);
  if (interactive) {
    const switched = await opts.io.choose(
      `${label} is blocked in Production (live account, read-only).`,
      [
        { label: 'Switch to Sandbox and continue', value: true },
        { label: 'Cancel', value: false },
      ],
      0,
    );
    opts.io.say();
    if (!switched) return 130;
    opts.workspace?.setEnvironment('sandbox');
    return { ...opts, environment: 'sandbox', env: sandboxEnv(opts.env) };
  }
  opts.io.say(`${label} is blocked in Production (live account, read-only): zero Straddle requests were sent.`);
  opts.io.say('Switch to Sandbox (`--env sandbox` or `STRADDLE_ENVIRONMENT=sandbox`) to run this task.');
  return 1;
}
const EXIT_CODE: Record<RunState, number> = { completed: 0, ready: 0, running: 1, blocked: 1, aborted: 130 };
const here = fileURLToPath(import.meta.url);
const HOOK_SCRIPT = join(dirname(here), `hook${extname(here)}`);
const STATUSLINE_SCRIPT = join(dirname(here), `statusline${extname(here)}`);

// The receipt a Ctrl-C at a Wizard prompt must mark as aborted. While an agent client runs, it owns Ctrl-C. Once a
// session's report is out, its outcome is saved and `settled` holds its exit code: a Ctrl-C at a later optional
// question leaves both alone.
// While the payment review runs, the first Ctrl-C ends the reviewer and its processes and nothing else (`reviewing`).
const active: { receipt: Receipt | null; clientRunning: boolean; settled: number | null; reviewing: boolean; reviewer: ChildProcess | null; reviewCancelled: boolean } = { receipt: null, clientRunning: false, settled: null, reviewing: false, reviewer: null, reviewCancelled: false };

function retryAudit(env: NodeJS.ProcessEnv): string {
  return `Run \`${wizardCmd('audit --fix', { env })}\` and choose Start fresh to audit the current files and retry remediation.`;
}
let auditFollowUp = false;

export function handleInterrupt(io: Prompter, env: NodeJS.ProcessEnv): void {
  if (active.reviewing) {
    if (active.reviewCancelled) {
      if (active.reviewer?.pid) terminateProcessTree(active.reviewer.pid, 'SIGKILL', env);
      io.say('\nStopped. Forced exit of the payment review.');
      process.exit(130);
    }
    if (active.reviewer?.pid) terminateProcessTree(active.reviewer.pid, 'SIGTERM', env);
    active.reviewCancelled = true;
    io.say('\nStopping the payment review... Press Ctrl-C again to force exit.');
    return;
  }
  if (active.clientRunning) return;
  if (active.settled !== null) {
    io.say();
    process.exit(active.settled);
  }
  if (active.receipt) {
    try {
      finish(active.receipt, 'aborted', 'you cancelled at a Wizard prompt');
    } catch (error) {
      if (!(error instanceof ReceiptConflict || error instanceof StateFileError)) throw error;
      io.say(`\n${error.message}`);
      process.exit(130);
    }
    const next = auditFollowUp ? retryAudit(env) : `Run \`${wizardCmd('resume', { env })}\` to pick up where you left off.`;
    io.say(`\nStopped. Everything done so far stays in place. ${next}`);
  } else {
    io.say("\nStopped. I haven't saved or changed anything.");
  }
  process.exit(130);
}

function finish(receipt: Receipt, state: RunState, reason: string, options?: { keepReviewBaseline?: boolean; skippedPlanHash?: string; env?: NodeJS.ProcessEnv }): number {
  receipt.state = state;
  receipt.stateReason = reason;
  saveReceipt(receipt, state === 'completed' ? {
    prepare() {
      if (options?.skippedPlanHash) {
        appendEvents(eventsPath(receipt.repo), [{ at: new Date().toISOString(), kind: 'go-live-skipped', planHash: options.skippedPlanHash }]);
      }
    },
    afterSave() {
      pruneReviewArtifacts(receipt.repo, {
        pruneRunIds: options?.keepReviewBaseline ? [] : [receipt.runId],
        keepRunId: options?.keepReviewBaseline ? receipt.runId : null,
        env: options?.env,
      });
    },
  } : undefined);
  return EXIT_CODE[state];
}

function row(io: Prompter, label: string, value: string): void {
  io.say(`  ${label.padEnd(18)}${sanitize(value)}`);
}

// Prints a styled report in a capable terminal, or the lines `plain` prints anywhere else.
async function sayReport(io: Prompter, doc: ScrollbackDocument, plain: () => void): Promise<void> {
  const styled = await renderScrollbackReport(doc, io.scrollback);
  if (styled) io.say(styled.trimEnd());
  else plain();
}

function answerText(answer: Answer, evidence: string[]): string {
  if (answer.source === 'developer') return `${answer.value} (you)`;
  return evidence.length ? `${answer.value} (detected: ${evidence.join(', ')})` : answer.value;
}

export { RECORDED_IDS };

function choicesText(receipt: Receipt): string {
  const c = receipt.context.choices;
  if (!c) return programFor(receipt.program).asksChoices ? "not answered yet; I'll ask before your agent starts" : 'not asked for this program';
  const { planLog, delivery } = repoDelivery(receipt.repo, receipt.exclude, receipt.context);
  const plan = planLog.settled;
  const revised = revisedChoices(receipt, planLog);
  const decided = CHOICE_KEYS.filter((k) => plan[k] && !revised.includes(k));
  const values = CHOICE_KEYS.map((k) => {
    if (revised.includes(k)) return `${c[k]} (pending revision)`;
    if (plan[k]) return plan[k]!;
    if (k === 'sdk' && receipt.context.sdkSource === 'detected' && c.sdk !== 'not decided') return `${c.sdk} (detected)`;
    if (k === 'notificationPath') {
      if (!delivery.value) return 'unresolved';
      return delivery.source === 'default' ? `${delivery.value} (default)` : delivery.value;
    }
    return c[k];
  }).join(', ');
  return decided.length ? `${values} (${titleList(decided.map((k) => PLAN_LABELS[k]))} from ${INTEGRATION_PLAN}, which supersedes the choices saved here)` : values;
}

const LANGUAGES = ['TypeScript', 'JavaScript', 'Python', 'Ruby', 'C#', 'Go', 'Other'] as const;

// ---------- First screen ----------

const MAX_WELCOME_MANIFESTS = 2;
const MAX_WELCOME_FILES = 3;

function formatProviderEvidence(facts: RepoFacts): string {
  if (!facts.providers.length) return 'none to migrate from';
  const details = new Map(facts.providerDetails.map((d) => [d.name, d]));
  return facts.providers.map((slug) => {
    const label = PROVIDER_LABEL[slug];
    const detail = details.get(slug);
    if (!detail) return label;
    const parts: string[] = [];
    if (detail.manifests.length) {
      const shown = detail.manifests.slice(0, MAX_WELCOME_MANIFESTS).map(sanitize).join(', ');
      const extra = detail.manifests.length > MAX_WELCOME_MANIFESTS ? `, +${detail.manifests.length - MAX_WELCOME_MANIFESTS} more` : '';
      parts.push(`${shown}${extra}`);
    }
    if (detail.files.length) {
      const shown = detail.files.slice(0, MAX_WELCOME_FILES).map(sanitize).join(', ');
      const extra = detail.files.length > MAX_WELCOME_FILES ? `, +${detail.files.length - MAX_WELCOME_FILES} more` : '';
      parts.push(`integration points: ${shown}${extra}`);
    }
    return parts.length ? `${label} (${parts.join('; ')})` : label;
  }).join(' · ');
}

const EXISTING_INTEGRATION_ADOPT_PROGRAM: ProgramName = 'adopt';

const ADOPT_PROMPT_GUIDANCE = 'inspect the existing Straddle integration without modifying application code or sending Straddle requests. Draft or resume `straddle-integration-plan.md` with `- Plan origin: adopted`. Keep `- Plan state: Draft` and `- Approval: none` until review. Record inferred choices in `## Decisions` with Source `inferred from <file:line>` or `assumption`, list open questions and unverified assumptions under `## Unresolved decisions`, and mark the draft `straddle-plan-visual.html` Draft / Unapproved. Only after blockers are resolved and the developer explicitly approves the current plan, follow straddle-plan step 6 to record approval and refresh the visual.';

function hasExistingStraddle(facts: RepoFacts): boolean {
  return facts.straddleSdk !== null || facts.straddleUsage !== null;
}

function formatStraddleSdk(sdk: StraddleSdk | null): string {
  if (!sdk) return 'none declared';
  const pkg = sanitizeOneLine(sdk.package);
  const version = sanitizeOneLine(sdk.version);
  const manifest = sanitizeOneLine(sdk.manifest);
  return `${pkg}${version ? ` ${version}` : ''} (declared in ${manifest})`;
}

function formatStraddleUsage(usage: StraddleUsage | null): string {
  if (!usage) return 'no active SDK or API calls found in non-test source files';
  const parts: string[] = [];
  if (usage.capabilities.length) parts.push(usage.capabilities.map((c) => STRADDLE_CAPABILITY_LABEL[c]).join(', '));
  if (usage.directApi) parts.push('direct HTTP API');
  if (usage.notifications.length) parts.push(`notifications: ${usage.notifications.map((n) => STRADDLE_NOTIFICATION_LABEL[n]).join(', ')}`);
  if (usage.files.length) {
    const shown = usage.files.slice(0, MAX_WELCOME_FILES).map(sanitizeOneLine).join(', ');
    const extra = usage.files.length > MAX_WELCOME_FILES ? `, +${usage.files.length - MAX_WELCOME_FILES} more` : '';
    parts.push(`files: ${shown}${extra}`);
  }
  return parts.length ? parts.join('; ') : 'active usage detected';
}

function persistableStraddleSdk(sdk: StraddleSdk | null): StraddleSdk | null {
  return sdk && isProviderPackage(sdk.package) && isProviderPath(sdk.manifest) ? sdk : null;
}

function bankConnectionLabel(link: { source: 'plaid' | 'quiltt' }): string {
  return link.source === 'quiltt' ? 'Quiltt Connector' : 'Plaid Link';
}

function manifestDeclaredProviders(facts: RepoFacts): ProviderName[] {
  if (facts.manifestProviders) return [...facts.manifestProviders];
  return facts.providerDetails.filter((d) => d.manifests.length > 0).map((d) => d.name).sort();
}

function sourceOnlyProviders(facts: RepoFacts): ProviderName[] {
  return facts.providerDetails
    .filter((d) => d.manifests.length === 0 && d.files.length > 0)
    .map((d) => d.name)
    .sort();
}

function privacySourceNote(facts: RepoFacts): string[] {
  const notes: string[] = [];
  const declared = manifestDeclaredProviders(facts);
  if (declared.length) {
    const names = titleList(declared.map((p) => PROVIDER_LABEL[p]));
    const plaidCalls = declared.includes('plaid') ? ' and Plaid Transfer, Identity Verification and Link calls' : '';
    notes.push(`${names} ${declared.length === 1 ? 'is' : 'are'} declared, so I also searched your source files locally (and templates) for payment provider integration points${plaidCalls}.`);
  }
  const sourceOnly = sourceOnlyProviders(facts);
  if (sourceOnly.length) {
    const names = titleList(sourceOnly.map((p) => PROVIDER_LABEL[p]));
    notes.push(`Found ${names} integration points in local non-test source or template files.`);
  }
  const hasQuiltt = Boolean(facts.bankLinks?.some((b) => b.source === 'quiltt') || facts.bankLink?.source === 'quiltt');
  if (hasQuiltt) {
    notes.push(facts.quilttInManifest
      ? 'Quiltt Connector is declared in your project manifest, so I also checked local source and template files for Quiltt processor token calls.'
      : 'Found Quiltt Connector calls in local non-test source or template files.');
  }
  return notes;
}

function formatAddCapabilityRow(capability: AddCapability, usage: StraddleUsage | null | undefined): string {
  const spec = ADD_CAPABILITY_SPECS[capability];
  return isCapabilityDetected(capability, usage)
    ? `${spec.label} (${spec.slug}, already detected; extending existing capability)`
    : `${spec.label} (${spec.slug})`;
}

function bankConnectionText({ bankLink, bankLinks }: RepoFacts): string | undefined {
  if (!bankLink) return undefined;
  if (bankLinks && bankLinks.length > 1) {
    return `${bankLinks.map(bankConnectionLabel).join(' and ')} found: Plan will ask which connection to keep or whether to move to Straddle Bridge`;
  }
  return `${bankConnectionLabel(bankLink)} found: Plan will ask whether to keep ${bankLink.source === 'quiltt' ? 'Quiltt' : 'Plaid'} tokens or move to Straddle Bridge`;
}

function welcomeIntro(program: ProgramName, existingMenu: boolean): string {
  if (existingMenu) return "This repo already has a Straddle integration. Here's what I found; pick what you want to do next or correct anything that's off.";
  if (program === 'add') return "I'll add a Straddle capability to this repo's existing integration. Here's what I found; correct anything that's off.";
  return "I'll set up Straddle in this repo with your coding agent. Here's what I found; correct anything that's off.";
}

function welcomeProgramRows(facts: RepoFacts, context: Receipt['context'], program: ProgramName, next: string): [string, string][] {
  const skills = programSkills(program, facts.providers);
  const migrates = program === 'integration' && skills.includes('straddle-migrate');
  return [
    ...(program === 'add' && context.addCapability ? [['Capability', formatAddCapabilityRow(context.addCapability, facts.straddleUsage)] as [string, string]] : []),
    ['Program', `${stepTitles(skills)}${migrates ? ` (Migrate, because you already use ${facts.providers.join(', ')})` : ''}`],
    ['Purpose', programFor(program).purpose],
    ['What happens next', next],
  ];
}

async function printWelcome(io: Prompter, facts: RepoFacts, context: Receipt['context'], program: ProgramName, existingMenu = false): Promise<void> {
  const providersText = formatProviderEvidence(facts);
  const bankConnection = bankConnectionText(facts);
  const overview = onboardingOverview({
    facts,
    context,
    program,
    skills: programSkills(program, facts.providers),
    providersText,
    surface: 'plain',
  });
  const rows: [string, string][] = [
    ['Directory', sanitizeOneLine(facts.root)],
    ['Language', answerText(context.language, facts.language.evidence)],
    ['Framework', answerText(context.framework, facts.framework.evidence)],
    ['Straddle SDK', formatStraddleSdk(facts.straddleSdk)],
    ...(hasExistingStraddle(facts) ? [['Straddle usage', formatStraddleUsage(facts.straddleUsage)] as [string, string]] : []),
    ['Provider code', providersText],
    ...(bankConnection ? [['Bank connection', bankConnection] as [string, string]] : []),
    ...(existingMenu ? [] : welcomeProgramRows(facts, context, program, overview.next)),
  ];
  const errors = facts.errors.map((err) => `Detection error: ${err}`);
  const privacy = [
    'Your coding agent reads and edits this repo on your machine. I read dependency manifests and file names, scan',
    `non-test source files locally for Straddle usage (plus non-test source and template files for zero-SDK payment gateways and open-banking connectors), and hash other files locally so I can tell you what changed. I skip .env files, keys and credential files (${facts.excluded.length} skipped).`,
    'I check Sandbox access only with your permission.',
    ...privacySourceNote(facts),
  ];
  const adjust = io.isInteractive
    ? overview.adjustHint
    : 'Choose Change detected context to fix language or framework, or Privacy and data to see what stays local.';
  const intro = welcomeIntro(program, existingMenu);
  const title = `Straddle Wizard ${WIZARD_VERSION}`;
  await sayReport(io, {
    title,
    subtitle: intro,
    sections: [
      { kind: 'key-values', rows },
      { kind: 'bullets', items: errors, tone: 'warning' },
      { kind: 'bullets', items: [privacy.join(' '), overview.permissions, adjust] },
    ],
  }, () => {
    io.say(io.bold(title));
    io.say(intro);
    io.say();
    for (const [label, value] of rows) row(io, label, value);
    if (errors.length) {
      io.say();
      for (const err of errors) io.say(`  ${sanitize(err)}`);
    }
    io.say();
    for (const line of [...privacy, overview.permissions, adjust]) io.say(`  ${line}`);
  });
  io.say();
}

async function connectForRun(opts: JourneyOptions, skills: readonly SkillName[]): Promise<JourneyOptions | number | undefined> {
  const { io, env, repo } = opts;
  const connection = await (opts.workspace ?? io).connectSandbox(repo, env, {
    setup: skills.includes('straddle-setup'), plan: skills.includes('straddle-plan'),
  });
  if (connection === null) return 130;
  if (!connection) return undefined;
  if (connection.save) {
    const save = await io.choose('Save this Sandbox key for the Straddle CLI? Production credentials stay as they are.', [
      { label: 'Save for Straddle CLI', value: true }, { label: 'Cancel without saving', value: false },
    ], 1);
    if (!save) return 130;
    if (!connection.save()) {
      io.say('Couldn’t save the key. Check permissions on the default Straddle CLI config and try again.');
      return 1;
    }
  }
  return { ...opts, env: sandboxEnv(env), sandbox: connection.session, ...(connection.keyReplaced ? { keyReplaced: true } : {}) };
}

export async function prepareSandbox(
  opts: JourneyOptions,
  skills: readonly SkillName[],
  announce: boolean,
  receipt?: Receipt,
  deferReceipt = false,
): Promise<JourneyOptions | number> {
  if (journeyEnvironment(opts) === 'production') return opts;
  const { io, env } = opts;
  const requests = skills.some(skill => skillRoute(skill).sendsStraddleRequests);
  const firstRequests = skills.length > 0 && skillRoute(skills[0]!).sendsStraddleRequests;
  const store = !sandboxConflict(env) && !env.STRADDLE_API_KEY?.trim() ? cliStore(opts.repo, env, process.platform, 'sandbox') : null;
  if (store?.present) {
    const workspace = store.workspace;
    const access = workspace ? workspaceAccess(workspace) : undefined;
    io.say(workspace
      ? `Using your saved Straddle CLI login for Sandbox (${workspace.business_name} · ${workspaceTypeLabel(workspace.workspace_type)}).`
      : 'Using your saved Straddle CLI login for Sandbox. Wizard hasn’t verified it.');
    return { ...opts, env: sandboxEnv(env), sandbox: { kind: 'saved', ...(workspace ? { workspace, access } : {}) } };
  }
  const config = straddleConfiguration(env, requests ? opts.repo : undefined);
  if (config.savedLogin) {
    io.say('Using your saved Straddle CLI login for Sandbox. Wizard hasn’t verified it.');
    return { ...opts, env: sandboxEnv(env), sandbox: { kind: 'saved' } };
  }
  const nonInteractive = !io.isInteractive || Boolean(opts.yes) || Boolean(opts.noInput) || isCiEnv(env);
  if (requests && config.errors.length && !nonInteractive && !sandboxConflict(env)) {
    const connected = await connectForRun(opts, skills);
    if (connected !== undefined) return connected;
  }
  const strictNonInteractive = Boolean(opts.yes) || Boolean(opts.noInput) || isCiEnv(env) || io.pipedEof;
  if (receipt && firstRequests && config.errors.length && strictNonInteractive) {
    printConfigurationError(io, config.errors, env, [], skills[0]!);
    if (!deferReceipt) return finish(receipt, 'blocked', `configuration error: ${config.errors.join('; ')}`);
    return 1;
  }
  if (!announce) return opts;
  if (config.key === 'missing') {
    io.say(`Note: STRADDLE_API_KEY is not set in this shell. Wizard doesn’t read .env files. Run \`straddle auth login\`, pipe a Sandbox key to \`straddle auth set-token --stdin\`, use a saved Straddle CLI login, or export the key in your shell. Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`);
    io.say();
  } else if (config.liveKey) {
    io.say(`Warning: STRADDLE_API_KEY looks like a live key (sk_live_). For guided setup and testing, export a Sandbox key instead, or unset STRADDLE_API_KEY and run \`straddle auth login\` or pipe a Sandbox key to \`straddle auth set-token --stdin\`. Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`);
    io.say();
  }
  return opts;
}

// ---------- Native screens ----------

// Named Workspace commands yield their terminal to the native pickers and editor. The integration
// workspace has its own draft, and the Workspace prompter always formats its buffered text as plain.
export function nativeStreams({ workspace, io, env, yes, noInput }: JourneyOptions) {
  if (yes || noInput || isCiEnv(env) || (workspace && !workspace.section)) return null;
  const streams = { input: io.input, output: io.output, env };
  if ((workspace ? resolveDisplayMode(streams) : io.display) !== 'tui') return null;
  workspace?.release();
  return streams;
}

// Named commands can write to scrollback between screens. The integration workspace keeps its report on a page.
function commandReport(opts: JourneyOptions) {
  const streams = nativeStreams(opts);
  const io = streams && opts.workspace ? new Prompter(streams.input, streams.output) : opts.io;
  return { io, streams };
}

async function journeyTui(opts: JourneyOptions) {
  const streams = nativeStreams(opts);
  return streams && { ...await import('./journey-tui.ts'), streams };
}

type NativeOutcome<T> = { readonly kind: 'select'; readonly value: T | null } | { readonly kind: 'shortcut'; readonly key: string };

// Shows a native screen until it gives an answer. A shortcut that opens its own prompts leaves the screen and comes back.
async function answerNative<T>(show: () => Promise<NativeOutcome<T>>, shortcuts: readonly InteractiveShortcut<T>[] = []): Promise<T | null> {
  for (; ;) {
    const outcome = await show();
    if (outcome.kind === 'select') return outcome.value;
    const detour = await shortcuts.find(({ key }) => key === outcome.key)?.run();
    if (detour?.kind === 'return') return detour.value;
  }
}

const shownInPlace = (shortcuts: readonly InteractiveShortcut<unknown>[] | undefined, key: string) =>
  shortcuts?.find((shortcut) => shortcut.key === key)?.lines;
const leavesScreen = (shortcuts: readonly InteractiveShortcut<unknown>[] | undefined) => shortcuts?.filter(({ lines }) => !lines);

function printPrivacy(io: Prompter, facts?: RepoFacts): void {
  io.say(io.bold('Privacy and data'));
  for (const line of privacyLines(facts)) io.say(`  ${line}`);
  io.say();
}

function privacyShortcut(io: Prompter, facts?: RepoFacts): InteractiveShortcut<never> {
  return {
    key: 'p',
    label: 'Privacy and data',
    lines: privacyLines(facts),
    run: async () => {
      printPrivacy(io, facts);
      return { kind: 'stay' };
    },
  };
}

function detailsShortcut<T>(io: Prompter, details: readonly string[]): InteractiveShortcut<T> {
  return {
    key: 'd',
    label: 'Configuration details',
    lines: details,
    run: async () => {
      io.say(io.bold('Configuration details'));
      for (const line of details) io.say(`  ${line}`);
      io.say();
      return { kind: 'stay' };
    },
  };
}

async function correctContext(io: Prompter, context: Receipt['context'], facts?: RepoFacts): Promise<void> {
  const which = await io.choose('What should I change?', [
    { label: 'Language', value: 'language' as const },
    { label: 'Framework', value: 'framework' as const },
    { label: 'Back', value: 'back' as const },
  ], undefined, undefined, undefined, undefined, [privacyShortcut(io, facts)]);
  if (which === 'language') {
    const language = await io.choose(
      'Language',
      LANGUAGES.map((l) => ({ label: l, value: l })),
      undefined,
      undefined,
      undefined,
      undefined,
      [privacyShortcut(io, facts)],
    );
    if (language) context.language = { value: language, source: 'developer' };
  } else if (which === 'framework') {
    const framework = await io.ask(`Framework (leave blank to keep ${context.framework.value}): `);
    if (framework) context.framework = { value: framework, source: 'developer' };
  }
  io.say();
}

const DELIVERY_OPTIONS: readonly Option<Delivery>[] = [
  {
    label: 'Webhook endpoint (default)',
    value: 'webhook endpoint',
    hint: 'Straddle sends one signed HTTP POST per event to your public HTTPS endpoint.',
  },
  {
    label: 'Advanced: FIFO endpoint (ordered delivery)',
    value: 'FIFO endpoint',
    hint: 'Straddle sends ordered event batches to your public HTTPS endpoint; a rejected batch delays later updates.',
  },
  {
    label: 'Advanced: Polling endpoint (outbound-only, no public URL)',
    value: 'polling endpoint',
    hint: 'Your app pulls ordered event batches over outbound HTTPS and commits its offset after storing each batch.',
  },
];

async function chooseDeliveryOption(
  io: Prompter,
  delivery: DeliveryDecision,
  opts: JourneyOptions,
  cancelLabel: 'Back' | 'Cancel' = 'Back',
  facts?: RepoFacts,
): Promise<Delivery | null> {
  const options: Option<Delivery | null>[] = [...DELIVERY_OPTIONS, { label: cancelLabel, value: null }];
  const currentIndex = delivery.value ? options.findIndex((o) => o.value === delivery.value) : 0;
  const picked = await io.choose<Delivery | null>(
    'Payment updates (Advanced)',
    options,
    currentIndex >= 0 ? currentIndex : 0,
    undefined,
    () => io.askChoice('notificationPath', opts),
    undefined,
    [privacyShortcut(io, facts)],
  );
  io.say();
  return picked;
}

function printPlainDelivery(io: Prompter, decision: DeliveryDecision, indent: boolean): void {
  for (const line of deliveryLines(decision, 'plain')) io.say(indent ? `  ${line}` : line);
  if (indent) io.say();
}

function sdkDetectionText(sdk: DetectedSdk, context: Receipt['context']): string {
  if (
    context.language.source !== 'developer'
    && context.straddleSdk
    && detectSdkForContext({ language: { value: 'unknown', source: 'detected' }, straddleSdk: context.straddleSdk }) === sdk
  ) {
    return `${sdk} (detected from ${sanitizeOneLine(context.straddleSdk.package)})`;
  }
  return `${sdk} (detected from ${sanitizeOneLine(context.language.value)})`;
}

async function reviewPlainDelivery(
  io: Prompter,
  currentDelivery: () => DeliveryDecision,
  onPick: (picked: SavedDelivery) => void,
  opts: JourneyOptions,
  continueLabel: string | (() => string),
  detectedSdkText?: string,
): Promise<boolean> {
  for (; ;) {
    if (detectedSdkText) {
      if (opts.workspace) io.say(`SDK: ${detectedSdkText}`);
      else row(io, 'SDK', detectedSdkText);
    }
    printPlainDelivery(io, currentDelivery(), !opts.workspace);
    const label = typeof continueLabel === 'function' ? continueLabel() : continueLabel;
    const next = await io.choose('Next', [
      { label, value: 'continue' as const },
      { label: 'Advanced: payment updates', value: 'delivery' as const },
      { label: 'Cancel', value: 'cancel' as const },
    ], 0);
    io.say();
    if (next === 'delivery') {
      const picked = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back');
      if (picked) onPick({ value: picked, source: 'developer' });
      continue;
    }
    if (next === 'continue' && currentDelivery().conflicts.some((c) => c.kind === 'mixed')) {
      const picked = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back');
      if (picked) onPick({ value: picked, source: 'developer' });
      continue;
    }
    return next === 'continue';
  }
}

const BACK_STEP = Symbol('back');

interface PlainDraftState {
  products?: Choices['products'];
  integrationType?: Choices['integrationType'];
  sdk?: Choices['sdk'];
  sdkSource: SdkSource;
  selectedDelivery: SavedDelivery | null;
  deliveryEdited: boolean;
  choicesEdited: boolean;
  client?: AgentChoice;
  mode?: Mode;
}

function plainDraftSnapshot(
  state: PlainDraftState,
  context: Receipt['context'],
  delivery: DeliveryDecision,
): DraftSnapshot {
  const answers: { -readonly [K in keyof Answers]?: Answers[K] } = {};
  if (state.products) answers.products = state.products;
  if (state.integrationType) answers.integrationType = state.integrationType;
  if (state.sdk) answers.sdk = state.sdk;
  const notificationPath = state.selectedDelivery?.source === 'developer'
    ? state.selectedDelivery.value
    : delivery.value ?? undefined;
  if (notificationPath) answers.notificationPath = notificationPath;
  if (state.client) answers.client = state.client;
  if (state.mode) answers.mode = state.mode;
  return {
    language: context.language.value,
    framework: context.framework.value,
    answers,
    sdkSource: state.sdkSource,
  };
}

const PRODUCT_OPTIONS: readonly Option<Choices['products']>[] = [
  { label: 'Pay by Bank charges (collect from customers)', value: 'charges' },
  { label: 'Payouts (send money)', value: 'payouts' },
  { label: 'Charges and payouts', value: 'charges and payouts' },
  { label: 'Not decided yet (your agent asks later)', value: 'not decided' },
];

const MODEL_OPTIONS: readonly Option<Choices['integrationType']>[] = [
  { label: 'Direct: payments for your own business', value: 'direct' },
  { label: "SaaS platform: payments for your customers' businesses", value: 'SaaS' },
  { label: 'Marketplace: payments between parties you onboard', value: 'marketplace' },
  { label: 'Not decided yet (your agent asks later)', value: 'not decided' },
];

function sdkOptions(context: Receipt['context']): Option<Choices['sdk']>[] {
  const recommended = sdkRecommendation(context);
  return [
    ...(['TypeScript', 'Python', 'Ruby', 'C#', 'Go'] as const).map((sdk) => ({
      label: sdk,
      value: sdk,
      ...(recommended?.sdk === sdk ? { hint: `${recommended.shortLabel} (${recommended.reason})` } : {}),
    })),
    { label: 'Not decided yet (your agent asks later)', value: 'not decided' },
  ];
}

function askProductsChoice<T extends Choices['products'] | typeof BACK_STEP | null>(
  io: Prompter,
  opts: JourneyOptions,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<T | null> {
  return io.choose<T>(
    'What do you want to build?',
    [...PRODUCT_OPTIONS as readonly Option<T>[], { label: 'Cancel', value: null as T }],
    undefined,
    undefined,
    () => io.askChoice('products', opts),
    undefined,
    shortcuts,
  );
}

function askIntegrationTypeChoice<T extends Choices['integrationType'] | typeof BACK_STEP | null>(
  io: Prompter,
  opts: JourneyOptions,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<T | null> {
  return io.choose<T>(
    'How does your business use Straddle?',
    [...MODEL_OPTIONS as readonly Option<T>[], { label: 'Cancel', value: null as T }],
    undefined,
    undefined,
    () => io.askChoice('integrationType', opts),
    undefined,
    shortcuts,
  );
}

function askSdkChoice<T extends Choices['sdk'] | typeof BACK_STEP | null>(
  io: Prompter,
  context: Receipt['context'],
  opts: JourneyOptions,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<T | null> {
  return io.choose<T>(
    'Which Straddle SDK?',
    [...sdkOptions(context) as Option<T>[], { label: 'Cancel', value: null as T }],
    undefined,
    undefined,
    () => io.askChoice('sdk', opts),
    undefined,
    shortcuts,
  );
}

async function revisePlainAnswers(params: {
  io: Prompter;
  opts: JourneyOptions;
  context: Receipt['context'];
  state: PlainDraftState;
  baseline: DraftSnapshot;
  currentDelivery: () => DeliveryDecision;
  planLog?: PlanDecisionLog;
  planApproved?: boolean;
  facts?: RepoFacts;
  agentControl?: { bundle: Bundle; inspect: ClientInspector };
}): Promise<{ changed: boolean; agentChanged: boolean; deliveryEdited: boolean; choicesEdited: boolean }> {
  const { io, opts, context, state, baseline, currentDelivery, planLog, planApproved, facts, agentControl } = params;
  const initialClient = state.client;
  const initialMode = state.mode;
  let shownImpact = false;
  const computeImpact = () => {
    const delivery = currentDelivery();
    return {
      delivery,
      impact: computeRevisionImpact({
        initial: baseline,
        current: plainDraftSnapshot(state, context, delivery),
        context,
        access: opts.sandbox?.access,
        delivery,
        planLog,
        planApproved,
      }),
    };
  };
  const printScope = () => {
    const { impact } = computeImpact();
    if (impact.changed.length > 0 || impact.needsDecision.length > 0) {
      io.say(io.bold('Revised scope'));
      for (const line of formatRevisionLines(impact)) io.say(`  ${line}`);
      io.say();
      shownImpact = true;
    }
    return impact;
  };

  // Answers that need no further prompt. The native table applies them in place.
  const apply = (key: 'products' | 'integrationType' | 'sdk' | 'notificationPath', value: string) => {
    if (key === 'notificationPath') {
      state.selectedDelivery = { value: value as Delivery, source: 'developer' };
      state.deliveryEdited = true;
      return;
    }
    if (value !== state[key]) state.choicesEdited = true;
    Object.assign(state, { [key]: value });
    if (key === 'sdk') state.sdkSource = 'developer';
  };
  // Keeps a detected SDK in step with a corrected language. False when the language has none, so the SDK needs an answer.
  const followLanguage = () => {
    if (state.sdkSource !== 'detected') return true;
    const detected = detectSdkForContext(context) ?? 'not decided';
    if (detected !== state.sdk) state.choicesEdited = true;
    state.sdk = detected;
    return detected !== 'not decided';
  };
  const answerRows = (changed: ReadonlySet<string> = new Set()): RevisionFieldRow[] => {
    const deliveryValue = state.selectedDelivery?.source === 'developer' ? state.selectedDelivery.value : currentDelivery().value;
    const answer = (key: keyof Answers, value: AgentChoice | Answers[keyof Answers] | null | undefined, options?: readonly Option<string>[]) => ({
      key, label: labels[key], valueLabel: value ? names[value] : 'Unset', changed: changed.has(key),
      ...(options ? { options, currentValue: value ?? undefined } : {}),
    });
    return [
      answer('products', state.products, PRODUCT_OPTIONS),
      answer('integrationType', state.integrationType, MODEL_OPTIONS),
      answer('sdk', state.sdk, sdkOptions(context)),
      answer('notificationPath', deliveryValue, DELIVERY_OPTIONS),
      {
        key: 'context' as const, label: 'Language or framework', valueLabel: `${context.language.value} · ${context.framework.value}`,
        changed: changed.has('language') || changed.has('framework'),
      },
      ...(agentControl ? [answer('client', state.client), answer('mode', state.mode)] : []),
    ].map((row, i) => ({ ...row, index: i + 1 }));
  };
  const entry = { state: { ...state }, language: context.language, framework: context.framework };
  const current = () => JSON.stringify([state, context.language, context.framework]);
  const unedited = current();
  const revert = () => {
    for (const key of Object.keys(state)) delete state[key as keyof PlainDraftState];
    Object.assign(state, entry.state);
    context.language = entry.language;
    context.framework = entry.framework;
  };
  const revisionView = (): RevisionViewModel => {
    const { impact } = computeImpact();
    return {
      title: 'Change an answer', environment: journeyEnvironment(opts), impact, planLog, dirty: current() !== unedited,
      rows: answerRows(new Set(impact.changed.map(({ field }) => field))),
      contextEditor: { language: context.language.value, framework: context.framework.value, languages: LANGUAGES },
      privacyLines: privacyLines(facts),
    };
  };
  const tui = await journeyTui(opts);
  const pickAnswer = async (): Promise<RevisionFieldKey | 'done' | null> => {
    if (!tui) {
      const options: Option<RevisionFieldKey | 'done'>[] = [
        ...answerRows().map(({ key, label, valueLabel }) => ({ label: `${label} (${valueLabel})`, value: key })),
        { label: 'Done editing', value: 'done' },
      ];
      const pick = await io.choose('Change an answer', options, options.length - 1, undefined, undefined, undefined, [privacyShortcut(io, facts)]);
      io.say();
      return pick;
    }
    // The table reads its model many times a frame, so the impact is computed once per edit.
    let view = revisionView();
    const edit = (change: () => void) => { change(); view = revisionView(); };
    const outcome = await tui.runAnswerRevisionTui({
      ...tui.streams,
      getModel: () => view,
      onApplyChoice: (key, value) => edit(() => apply(key as Parameters<typeof apply>[0], value)),
      onApplyContext: (language, framework) => edit(() => {
        if (language !== context.language.value) context.language = { value: language, source: 'developer' };
        if (framework !== context.framework.value) context.framework = { value: framework, source: 'developer' };
        followLanguage();
      }),
      onRevert: () => edit(revert),
    });
    return outcome.kind === 'delegate' ? outcome.key : 'done';
  };

  for (; ;) {
    const pick = await pickAnswer();
    if (!pick || pick === 'done') break;
    if (pick === 'products') {
      const next = await askProductsChoice<Choices['products'] | null>(io, opts, [privacyShortcut(io, facts)]);
      if (next) apply(pick, next);
    } else if (pick === 'integrationType') {
      const next = await askIntegrationTypeChoice<Choices['integrationType'] | null>(io, opts, [privacyShortcut(io, facts)]);
      if (next) apply(pick, next);
    } else if (pick === 'sdk') {
      const next = await askSdkChoice<Choices['sdk'] | null>(io, context, opts, [privacyShortcut(io, facts)]);
      if (next) apply(pick, next);
    } else if (pick === 'notificationPath') {
      const next = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back', facts);
      if (next) apply(pick, next);
    } else if (pick === 'context') {
      await correctContext(io, context, facts);
      if (!followLanguage()) {
        apply('sdk', await askSdkChoice<Choices['sdk'] | null>(io, context, opts, [privacyShortcut(io, facts)]) ?? 'not decided');
        state.choicesEdited = true;
      }
    } else if (pick === 'client' && agentControl) {
      const next = await chooseClient(opts, agentControl.bundle, false, [privacyShortcut(io, facts)]);
      if (next) {
        if (next === 'existing') {
          state.client = 'existing';
          state.mode = 'manual';
        } else {
          const wasExisting = state.client === 'existing';
          state.client = next;
          if (wasExisting || !state.mode) {
            const nextMode = await chooseMode(opts, next, agentControl.inspect, false, [privacyShortcut(io, facts)]);
            if (nextMode) state.mode = nextMode;
          }
        }
      }
    } else if (pick === 'mode' && agentControl) {
      if (state.client && state.client !== 'existing') {
        const nextMode = await chooseMode(opts, state.client, agentControl.inspect, false, [privacyShortcut(io, facts)]);
        if (nextMode) state.mode = nextMode;
      } else {
        const next = await chooseClient(opts, agentControl.bundle, false, [privacyShortcut(io, facts)]);
        if (next && next !== 'existing') {
          state.client = next;
          const nextMode = await chooseMode(opts, next, agentControl.inspect, false, [privacyShortcut(io, facts)]);
          if (nextMode) state.mode = nextMode;
        }
      }
    }
    printScope();
  }
  const { impact } = computeImpact();
  if (!shownImpact && (impact.changed.length > 0 || impact.needsDecision.length > 0)) {
    printScope();
  }
  return {
    changed: impact.changed.length > 0 || state.deliveryEdited || state.choicesEdited,
    agentChanged: state.client !== initialClient || state.mode !== initialMode,
    deliveryEdited: state.deliveryEdited,
    choicesEdited: state.choicesEdited,
  };
}

async function askChoices(
  io: Prompter,
  detectedSdk: Choices['sdk'] | undefined,
  opts: JourneyOptions,
  delivery: DeliveryDecision,
  selectedDelivery?: SavedDelivery | null,
  context?: Receipt['context'],
  facts?: RepoFacts,
): Promise<{ choices: Choices; notificationSource: PersistedDeliverySource; sdkSource: SdkSource } | null> {
  const effectiveContext: Receipt['context'] = context ?? {
    language: { value: 'unknown', source: 'detected' },
    framework: { value: 'unknown', source: 'detected' },
    choices: null,
  };
  const seededIntegrationType = opts.sandbox?.workspace ? workspaceIntegrationType(opts.sandbox.workspace) : undefined;
  const initialSelected: SavedDelivery | null = selectedDelivery?.source === 'developer'
    ? selectedDelivery
    : (delivery.source === 'developer' && delivery.value ? { value: delivery.value, source: 'developer' } : null);
  const state: PlainDraftState = {
    integrationType: seededIntegrationType,
    sdk: detectedSdk && detectedSdk !== 'not decided' ? detectedSdk : undefined,
    sdkSource: detectedSdk && detectedSdk !== 'not decided' ? 'detected' : 'developer',
    selectedDelivery: initialSelected,
    deliveryEdited: false,
    choicesEdited: false,
  };
  const baselineAnswers: { -readonly [K in keyof Answers]?: Answers[K] } = {};
  if (state.integrationType) baselineAnswers.integrationType = state.integrationType;
  if (state.sdk) baselineAnswers.sdk = state.sdk;
  if (initialSelected?.value ?? delivery.value) baselineAnswers.notificationPath = initialSelected?.value ?? delivery.value!;
  const baseline: {
    language: string;
    framework: string;
    answers: { -readonly [K in keyof Answers]?: Answers[K] };
    sdkSource: SdkSource;
  } = {
    language: effectiveContext.language.value,
    framework: effectiveContext.framework.value,
    answers: baselineAnswers,
    sdkSource: state.sdkSource,
  };
  const recordBaseline = <K extends keyof Choices>(key: K, value: Choices[K] | undefined) => {
    if (baseline.answers[key] === undefined && value !== undefined) {
      baseline.answers[key] = value;
      if (key === 'sdk') baseline.sdkSource = state.sdkSource;
    }
  };
  const currentDelivery = (): DeliveryDecision => {
    if (state.selectedDelivery?.source === 'developer') {
      return {
        ...delivery,
        value: state.selectedDelivery.value,
        source: 'developer',
        conflicts: delivery.conflicts.filter((c) => c.kind !== 'mixed'),
      };
    }
    return delivery;
  };
  const backShortcut = <T>(): InteractiveShortcut<T | typeof BACK_STEP> => ({
    key: 'b',
    label: 'Back / change an earlier answer',
    run: async () => ({ kind: 'return', value: BACK_STEP }),
  });
  let announcedWorkspaceModel = false;

  for (; ;) {
    if (!state.products) {
      const products = await askProductsChoice<Choices['products'] | null>(io, opts, [privacyShortcut(io, facts)]);
      if (!products) return null;
      state.products = products;
      recordBaseline('products', products);
    }
    if (!state.integrationType) {
      const integrationType = await askIntegrationTypeChoice<Choices['integrationType'] | typeof BACK_STEP | null>(
        io,
        opts,
        [backShortcut(), privacyShortcut(io, facts)],
      );
      if (integrationType === BACK_STEP) {
        await revisePlainAnswers({ io, opts, context: effectiveContext, state, baseline, currentDelivery, facts });
        continue;
      }
      if (!integrationType) return null;
      state.integrationType = integrationType;
      recordBaseline('integrationType', integrationType);
    } else if (seededIntegrationType && !announcedWorkspaceModel) {
      announcedWorkspaceModel = true;
      io.say(`Using business model from your Straddle CLI login: ${seededIntegrationType}.`);
    }
    if (!state.sdk) {
      const sdk = await askSdkChoice<Choices['sdk'] | typeof BACK_STEP | null>(
        io,
        effectiveContext,
        opts,
        [backShortcut(), privacyShortcut(io, facts)],
      );
      if (sdk === BACK_STEP) {
        await revisePlainAnswers({ io, opts, context: effectiveContext, state, baseline, currentDelivery, facts });
        continue;
      }
      if (!sdk) return null;
      state.sdk = sdk;
      state.sdkSource = 'developer';
      recordBaseline('sdk', sdk);
    }
    const nowDelivery = currentDelivery();
    if (!nowDelivery.value || nowDelivery.conflicts.some((c) => c.kind === 'mixed')) {
      printPlainDelivery(io, nowDelivery, true);
      const picked = await chooseDeliveryOption(io, nowDelivery, opts, 'Cancel', facts);
      if (!picked) return null;
      state.selectedDelivery = { value: picked, source: 'developer' };
      recordBaseline('notificationPath', picked);
    }
    const persisted = persistDelivery(state.selectedDelivery);
    io.say();
    return {
      choices: {
        products: state.products,
        integrationType: state.integrationType,
        sdk: state.sdk,
        notificationPath: persisted.notificationPath,
      },
      notificationSource: persisted.notificationSource,
      sdkSource: state.sdkSource,
    };
  }
}

function addCapabilityOptions(usage: StraddleUsage | null | undefined): Array<{ label: string; value: AddCapability; hint: string }> {
  const missing = missingAddCapabilities(usage);
  const detected = detectedAddCapabilities(usage);
  return [
    ...missing.map((slug) => ({
      label: ADD_CAPABILITY_SPECS[slug].label,
      value: slug,
      hint: capabilityPickerHint(slug, usage),
    })),
    ...detected.map((slug) => ({
      label: `${ADD_CAPABILITY_SPECS[slug].label} (already detected)`,
      value: slug,
      hint: capabilityPickerHint(slug, usage),
    })),
  ];
}

async function chooseAddCapabilityFromMenu(io: Prompter, usage: StraddleUsage | null | undefined): Promise<AddCapability | 'back' | null> {
  const picked = await io.choose<AddCapability | 'back'>(
    'Which Straddle capability do you want to add?',
    [...addCapabilityOptions(usage), { label: 'Back', value: 'back' as const }],
    0,
  );
  io.say();
  return picked;
}

interface ClientInspector {
  (name: ClientName): Promise<ClientState>;
  invalidate(name: ClientName): void;
}

function createClientInspector(env: NodeJS.ProcessEnv, bundle: Bundle, checked?: ClientState): ClientInspector {
  const cache = new Map<ClientName, ClientState>();
  if (checked) cache.set(checked.name, checked);
  const inspect = (async (name: ClientName): Promise<ClientState> => {
    const hit = cache.get(name);
    if (hit) return hit;
    const state = await inspectClient(name, env, bundle);
    cache.set(name, state);
    return state;
  }) as ClientInspector;
  inspect.invalidate = (name: ClientName) => { cache.delete(name); };
  return inspect;
}

async function browseSetup(io: Prompter, detection: PickerDetection, env: NodeJS.ProcessEnv) {
  const { title, items } = setupCatalog(detection, env);
  let shown = items;
  for (; ;) {
    io.say(io.bold(title));
    io.say('  Read only. Nothing will be installed or changed.');
    shown.forEach((item, i) => io.say(`  ${i + 1}) ${item.label}${item.tag ? ` (${item.tag})` : ''}`));
    if (!shown.length) io.say('  No matches. Enter / to clear the filter.');
    const answer = await io.ask('Choose a number, /query to filter, / to clear, or 0 to go back: ');
    if (answer === null || answer === '0') return;
    if (answer.startsWith('/')) {
      shown = answer === '/' ? items : matchingItems(items, answer.slice(1)).map(i => items[i]!);
      continue;
    }
    const item = shown[Number(answer) - 1];
    if (!item) continue;
    io.say(io.bold(item.label));
    for (const line of item.lines) io.say(sanitize(line));
    if (await io.ask('0 Back to setup: ') === null) return;
  }
}

async function chooseClient<T = never>(
  opts: JourneyOptions,
  bundle: Bundle,
  fix: boolean,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<AgentChoice | T | null> {
  const { io } = opts;
  // Detect on every pass: the developer may install an agent while browsing the setup catalog.
  for (; ;) {
    const detection = await detectPickerAgents(opts.env, opts.repo, bundle);
    const { title, items } = agentPicker(detection);
    const options = items.map(({ label, tag, value, hint }) => ({ label: tag ? `${label} (${tag})` : label, value, hint }));
    const first = detection.agents.find(a => a.status === 'ready' && a.loggedIn === true);
    const tui = await journeyTui(opts);
    const choice = tui ? await pickNative<AgentChoice | 'catalog' | T>(tui, {
      title, environment: journeyEnvironment(opts), options: items, defaultIndex: 0,
    }, shortcuts) : await io.choose<AgentChoice | 'catalog' | T | null>(
      title,
      [...options, { label: 'Cancel', value: null }],
      0,
      fix ? first?.name : undefined,
      undefined,
      undefined,
      shortcuts,
    );
    if (!choice && fix && io.pipedEof) {
      const reason = detection.agents.find(a => a.status === 'needs-setup')?.setupReason;
      io.say(reason ?? 'No signed-in agent could be verified for automated remediation.');
    }
    io.say();
    if (choice !== 'catalog') return choice;
    if (opts.workspace) await opts.workspace.browseSetup(detection, opts.env);
    else await browseSetup(io, detection, opts.env);
  }
}

// The native agent and mode pickers. Cancel is a row of its own here too, not only Esc.
function pickNative<T>(
  tui: NonNullable<Awaited<ReturnType<typeof journeyTui>>>,
  model: JourneyPickerViewModel<T>,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<T | null> {
  return answerNative<T>(() => tui.runPickerTui<T | null>({
    ...model,
    options: [...model.options, { label: 'Cancel', value: null }],
    shortcuts: leavesScreen(shortcuts),
    privacyLines: shownInPlace(shortcuts, 'p'),
  }, tui.streams), shortcuts);
}

type HandoffStop =
  | { kind: 'cancelled'; reason: string }
  | { kind: 'blocked'; reason: string };

const isCiEnv = (env: NodeJS.ProcessEnv): boolean => !['', 'false', '0'].includes(env.CI ?? '');

function formatBlockedReason(blocked: Blocked): string {
  const label = CLIENT_LABEL[blocked.name];
  if (blocked.reason.startsWith(label)) return blocked.reason;
  return `${label} isn't ready: ${blocked.reason}`;
}

function trySavePreference(env: NodeJS.ProcessEnv, io: Prompter, client: ClientName): void {
  try {
    saveAgentPreference(env, client);
  } catch (error) {
    io.say(sanitize(error instanceof Error ? error.message : String(error)));
  }
}

async function chooseHandoff(
  receipt: Pick<Receipt, 'program' | 'client' | 'mode'>,
  opts: JourneyOptions,
  bundle: Bundle,
  inspect: ClientInspector,
  revise?: () => Promise<void>,
  facts?: RepoFacts,
): Promise<HandoffStop | null> {
  const fix = !!opts.fix && receipt.program === 'audit' && opts.mode !== 'manual';
  const interactive = Boolean(opts.workspace || opts.io.isInteractive) && !isCiEnv(opts.env) && !opts.yes;
  const REVISED = 'revised';
  let choice: AgentChoice | null = null;
  let mode = opts.mode ?? receipt.mode;
  const handoffShortcuts: readonly InteractiveShortcut<typeof REVISED>[] | undefined = (
    opts.io.isInteractive && (!opts.workspace || opts.workspace.section)
      ? [
        ...(revise ? [{
          key: 'b',
          label: 'Change an earlier answer',
          run: async () => {
            const { client, mode: priorMode } = receipt;
            await revise();
            if (receipt.client !== client || receipt.mode !== priorMode) {
              choice = receipt.client ?? 'existing';
              mode = receipt.mode;
            }
            return { kind: 'return', value: REVISED } as const;
          },
        }] : []),
        privacyShortcut(opts.io, facts),
      ]
      : undefined
  );

  if (opts.client) {
    choice = opts.client;
  } else if (receipt.client === null && receipt.mode === 'manual' && opts.mode !== 'auto') {
    choice = 'existing';
  } else {
    const launcher = launchingAgent(opts.env);
    const savedPref = loadAgentPreference(opts.env);
    if (launcher) {
      if (!interactive && opts.mode === 'auto' && (await inspect(launcher)).loggedIn === false) {
        const reason = `${CLIENT_LABEL[launcher]} isn't ready: Sign in with ${LOGIN_COMMAND[launcher]}`;
        opts.io.say(reason);
        return { kind: 'blocked', reason };
      }
      const resolved = resolveAgent({ task: 'handoff', launcher, saved: savedPref, readiness: null });
      if (resolved.kind === 'active') choice = resolved.name;
    } else if (savedPref) {
      const readiness = await detectAgentReadiness(opts.env);
      const resolved = resolveAgent({ task: 'handoff', launcher: null, saved: savedPref, readiness });
      if (resolved.kind === 'active') {
        choice = resolved.name;
      } else if ((resolved.kind === 'choose' || resolved.kind === 'none') && resolved.blocked) {
        const message = formatBlockedReason(resolved.blocked);
        opts.io.say(sanitize(message));
        if (!interactive) return { kind: 'blocked', reason: message };
      }
    } else if (receipt.client) {
      choice = receipt.client;
    } else if (interactive) {
      const readiness = await detectAgentReadiness(opts.env);
      const resolved = resolveAgent({ task: 'handoff', launcher: null, saved: null, readiness });
      if (resolved.kind === 'active') {
        choice = resolved.name;
      }
    }
  }

  for (; ;) {
    const picked = choice ?? await chooseClient(opts, bundle, fix, handoffShortcuts);
    if (picked === REVISED) continue;
    if (!picked) return { kind: 'cancelled', reason: 'you cancelled at agent choice' };
    if (!choice && interactive && picked !== 'existing') trySavePreference(opts.env, opts.io, picked);
    choice = picked;
    receipt.client = picked === 'existing' ? null : picked;
    const selectedMode = picked === 'existing' ? 'manual' : mode ?? await chooseMode(opts, picked, inspect, fix, handoffShortcuts);
    if (selectedMode === REVISED) continue;
    if (!selectedMode) return { kind: 'cancelled', reason: 'you cancelled at the handoff choice' };
    receipt.mode = selectedMode;
    return null;
  }
}

function auditAgentIssue(agent: ClientState): string | null {
  if (!agent.version) return `Check ${BINARY[agent.name]} --version before running audit --fix.`;
  if (agent.loggedIn !== true) return `I couldn't verify sign-in for ${agent.label}. Check ${LOGIN_COMMAND[agent.name]} before running audit --fix.`;
  if (PLUGIN_LOAD_MODE[agent.name] === 'installed' && !agent.plugin.verified) {
    return `Install the matching Straddle plugin for ${agent.label} before running audit --fix.`;
  }
  return null;
}

async function auditFixBlocked(io: Prompter, receipt: Receipt, opts: JourneyOptions, inspect: ClientInspector): Promise<boolean> {
  if (!(opts.fix && receipt.program === 'audit')) return false;
  if (receipt.mode === 'auto' && receipt.client) {
    const issue = auditAgentIssue(await inspect(receipt.client));
    if (!issue) return false;
    io.say(issue);
    return true;
  }
  if (io.pipedEof) {
    io.say('Manual remediation needs input. Run audit --fix in a terminal.');
    return true;
  }
  return false;
}

// Clients without a login probe can still open an interactive session. A client behind a plain Windows batch wrapper
// can't take Auto's multiline prompt, so Manual comes first for it. It also comes first inside a coding agent, where
// Auto would nest a second session in that agent's terminal.
async function chooseMode<T = never>(
  opts: JourneyOptions,
  client: ClientName,
  inspect: ClientInspector,
  fix = false,
  shortcuts?: readonly InteractiveShortcut<T>[],
): Promise<Mode | T | null> {
  const { io, env, repo } = opts;
  const state = await inspect(client);
  const bin = resolveExecutable(BINARY[client], env, { cwd: repo });
  const ready = state.version !== null && (client === 'cursor' ? state.loggedIn === true : state.loggedIn !== false) && (!bin || acceptsMultilineArgs(bin));
  const launcher = launchingAgent(env);
  const tui = await journeyTui(opts);
  const title = 'How do you want to run the setup?';
  const options: Option<Mode>[] = [
    { label: names.auto, value: 'auto', hint: `Start ${state.label} in this terminal` },
    // The native picker explains a nested agent above its rows.
    { label: names.manual, value: 'manual', hint: launcher === client && !tui ? nestedAgentHint(client) : 'Copy the handoff into your own conversation' },
  ];
  const defaultIndex = ready && !launcher ? 0 : 1;
  const picked = tui
    ? await pickNative<Mode | T>(tui, { title, environment: journeyEnvironment(opts), options, defaultIndex, nestedAgent: launcher === client ? launcher : null }, shortcuts)
    : await io.choose<Mode | T | null>(title, [...options, { label: 'Cancel', value: null }], defaultIndex, fix && ready ? options[defaultIndex]!.value : undefined, undefined, undefined, shortcuts);
  if (!picked && fix && io.pipedEof && !ready) {
    io.say(auditAgentIssue(state) ?? `Use a ${state.label} executable that accepts multiline prompts.`);
  }
  io.say();
  return picked;
}

// ---------- Readiness ----------

function printCommandResults(io: Prompter, results: readonly CommandResult[]): boolean {
  for (const r of results) {
    io.say(sanitize(`${r.outcome.padEnd(8)}${displayCommand(r.command)}`));
    if (r.outcome === 'failed') io.say(sanitize(r.output.split('\n').slice(-5).map((l) => `        ${l}`).join('\n')));
  }
  return results.every((r) => r.outcome !== 'failed');
}

// ---------- Skill bundle ----------

export interface BundleRequest { override: string | undefined; env: NodeJS.ProcessEnv; signal?: AbortSignal }
export type PreparedBundleCheck = BundleCheck & { releaseListed: boolean };

// The developer's --bundle, else the verified plugin release already on this machine. Never fetches.
export function findBundle(req: BundleRequest): BundleCheck {
  return req.override ? loadLocalBundle(req.override) : loadCachedRelease(req.env);
}

type Reporter = Pick<Prompter, 'say' | 'bold'>;

// The developer's --bundle, else the newest plugin release in range: the cached copy when it is that release,
// otherwise downloaded and verified without asking, reporting what changed since the cached release. An edited cached
// copy is kept beside the clean release. When the release list cannot be read, the release already on this machine is
// used. Resolves null when `req.signal` aborts.
export async function prepareBundle(io: Reporter, req: BundleRequest): Promise<PreparedBundleCheck | null> {
  if (req.signal?.aborted) return null;
  if (req.override) return { ...loadLocalBundle(req.override), releaseListed: false };
  const cached = loadCachedRelease(req.env);
  if (isOffline(req.env)) {
    if (!cached.ok) return { ok: false, reason: `Wizard is offline (STRADDLE_WIZARD_OFFLINE is set). ${cached.reason}`, releaseListed: false };
    return { ...cached, releaseListed: false };
  }
  let listed: unknown;
  try {
    listed = await listReleases(req.env, {}, req.signal);
    if (req.signal?.aborted) return null;
  } catch (error) {
    if (req.signal?.aborted) return null;
    const why = error instanceof Error ? error.message : String(error);
    if (!cached.ok) return { ok: false, reason: `I couldn't read the Straddle plugin releases (${why}). ${cached.reason}`, releaseListed: false };
    io.say(sanitize(`I couldn't check for a newer Straddle plugin release (${why}), so I'm using the ${bundleLabel(cached.bundle)} already on this machine.`));
    io.say();
    return { ...cached, releaseListed: false };
  }
  const beyond = newerOutsideRange(listed);
  if (beyond) {
    io.say(sanitize(`Straddle plugin release ${beyond.tag} is out, and it needs a newer Wizard than ${WIZARD_VERSION}: run \`npx @straddlecom/wizard@latest update\`, or \`npm install -g @straddlecom/wizard@latest\` if you installed the Wizard globally.`));
    io.say();
  }
  const release = pickRelease(listed);
  if (typeof release === 'string') return { ok: false, reason: release, releaseListed: true };
  if (cached.ok && cached.bundle.pluginVersion === release.version) return { ...cached, releaseListed: true };
  const installed = cachedVersion(req.env);
  const edited = editedCopy(req.env);
  io.say(io.bold('Straddle skills'));
  io.say(sanitize(`  ${installed ? `Plugin release v${installed} is on this machine. ` : ''}The newest ${PLUGIN_RELEASES.range} plugin release is ${release.tag} (${release.page}).`));
  if (installed && releasesSince(listed, installed, release).length) await printChanges(io, req.env, listed, `v${installed}`, release, req.signal);
  if (req.signal?.aborted) return null;
  if (edited) printEdited(io, edited, editedDir(req.env));
  io.say(sanitize(`  I'm downloading it into ${releaseDir(req.env)}, checking it against the release's SHA256SUMS, and changing nothing else:`));
  io.say(sanitize(`    GET ${release.archiveUrl}`));
  io.say(sanitize(`    GET ${release.sumsUrl}`));
  const check = await downloadRelease(release, req.env, req.signal);
  if (req.signal?.aborted) return null;
  if (check.ok) {
    io.say(sanitize(`Verified straddle-plugin-${release.version}.zip against the ${release.tag} SHA256SUMS.`));
    if (check.keptEdits) printKeptEdits(io, check.keptEdits, releaseDir(req.env));
    io.say();
    return { ...check, releaseListed: true };
  }
  if (check.reason.startsWith('Downloading plugin release ')) {
    const fallback = loadCachedRelease(req.env);
    if (fallback.ok) {
      io.say(sanitize(`${check.reason}. Using the ${bundleLabel(fallback.bundle)} already on this machine.`));
      io.say();
      return { ...fallback, releaseListed: false };
    }
  }
  return { ...check, releaseListed: true };
}

const MAX_COMMITS = 15;

// What changed from release `from` to `release`: each newer release's notes, then the commits that change the plugin.
async function printChanges(io: Reporter, env: NodeJS.ProcessEnv, listed: unknown, from: string, release: Release, signal?: AbortSignal): Promise<void> {
  io.say(sanitize(`  What changed since ${from}:`));
  for (const r of releasesSince(listed, from.slice(1), release)) {
    const notes = releaseNotes(r);
    if (!notes.length) continue;
    io.say(sanitize(`    ${r.tag} release notes:`));
    for (const line of notes) io.say(sanitize(`      ${line}`));
  }
  const compare = compareUrl(from, release.tag);
  try {
    const commits = await releaseCommits(env, from, release.tag, {}, signal);
    if (commits.length) {
      io.say(`    Changes to the skills (${commits.length} commit${commits.length === 1 ? '' : 's'}):`);
      for (const subject of commits.slice(0, MAX_COMMITS)) io.say(sanitize(`      - ${subject}`));
      if (commits.length > MAX_COMMITS) io.say(`      and ${commits.length - MAX_COMMITS} more`);
    } else {
      io.say('    No commit changes the skills themselves; the release changes tests, evals or release records only.');
    }
    io.say(sanitize(`    Every commit: ${compare}`));
  } catch (error) {
    if (signal?.aborted) return;
    io.say(sanitize(`    I couldn't list the commits (${error instanceof Error ? error.message : String(error)}); see ${compare}`));
  }
}

function printChanged(io: Reporter, copy: EditedCopy): void {
  if (copy.changed === null) { io.say('    An earlier Wizard downloaded that copy without recording each file, so I can\'t list the files that differ.'); return; }
  for (const file of copy.changed) io.say(sanitize(`    ${file}`));
}

function printEdited(io: Reporter, edited: EditedCopy, keep: string): void {
  io.say(sanitize(`  Your copy at ${edited.path} no longer matches ${edited.version ? `release v${edited.version}` : 'the release the Wizard verified'}. I'll move it into ${keep} rather than delete it, then install the clean release:`));
  printChanged(io, edited);
}

function printKeptEdits(io: Reporter, kept: KeptEdits, dir: string): void {
  io.say(sanitize(`Your edited copy of the Straddle skills is kept at ${kept.backup}; ${dir} now holds the clean release. Files that differed from ${kept.version ? `release v${kept.version}` : 'the verified release'}:`));
  printChanged(io, kept);
  io.say('  Carry over any edit you still need. The Wizard never loads the kept copy.');
}

export function printPlan(say: (line: string) => void, plan: McpConfigPlan): void {
  if (plan.kind === 'nothing') { say(sanitize(plan.note)); return; }
  if (plan.kind === 'manual') { for (const step of plan.steps) say(sanitize(`  ${step}`)); return; }
  if (plan.kind === 'file') {
    say(sanitize(`  File: ${plan.path}`));
    for (const action of plan.actions) say(sanitize(`    - ${action}`));
    if (plan.preview) {
      for (const line of plan.preview.split('\n')) say(sanitize(`    ${line}`));
    }
    say(sanitize(`  ${plan.note}`));
    return;
  }
  for (const command of plan.commands) say(sanitize(`    ${displayCommand(command)}`));
  say(sanitize(`  ${plan.note}`));
}

interface ResolvedManagedMcp {
  readonly checked: true;
  readonly server?: ManagedMcpServer;
  readonly unsupportedReason?: string;
  readonly detail?: string;
}

function readinessDetailRows(
  receipt: Receipt,
  bundle: Bundle,
  client: ClientState,
  env: NodeJS.ProcessEnv,
  sandbox?: SandboxSession,
  environment: 'sandbox' | 'production' = 'sandbox',
  resolvedMcp?: ResolvedManagedMcp,
): [string, string][] {
  const config = straddleConfiguration(env, environment === 'production' ? receipt.repo : undefined, environment);
  const resume = wizardCmd('resume', { env });
  const rows: [string, string][] = [
    ['Mode', receipt.mode === 'manual'
      ? `${names.manual}: copy the handoff into your agent (change with \`${resume} --mode auto\`)`
      : `${names.auto}: start ${client.label} here (change with \`${resume} --mode manual\`)`],
    ['Skill bundle', bundleLabel(bundle)],
    ['Agent', client.version ? `${client.label} ${client.version}` : `${client.label}: not found`],
  ];
  if (client.loggedIn !== null) rows.push(['Agent login', client.loggedIn ? 'logged in' : 'not logged in']);
  const cli = bundledCli();
  rows.push(['Straddle CLI', cliSummary(cli)]);
  let mcp: ManagedMcpServer | undefined;
  let mcpDetail: string | undefined;
  if (receipt.mode !== 'manual' && supportsClientManagedMcp(client.name) && cli.kind === 'bundled') {
    const resolved = resolvedMcp?.checked ? resolvedMcp : offlineManagedMcpServer(receipt.repo, env, environment, sandbox, cli);
    if (resolved.unsupportedReason) rows.push(['Managed MCP', `Unavailable. ${resolved.unsupportedReason}`]);
    else if ('detail' in resolved && resolved.detail) {
      mcpDetail = resolved.detail;
      rows.push(['Managed MCP', `Unavailable (${sanitize(resolved.detail)}). Continuing with verified CLI.`]);
    } else mcp = resolved.server;
  }
  const pluginState: string = client.plugin.state;
  const installed = pluginState === 'installed'
    ? `installed ${client.plugin.version ?? ''}, ${client.plugin.verified ? "matches the Wizard's bundle" : "differs from the Wizard's bundle"}`
    : pluginState === 'disabled'
      ? `installed ${client.plugin.version ? `${client.plugin.version}, ` : ''}disabled`
      : pluginState === 'missing' ? 'not installed' : "unverified (I can't inspect this client)";
  const useManagedMcpRow = receipt.mode !== 'manual' && (Boolean(mcp) || !supportsClientManagedMcp(client.name));
  if (receipt.pluginLoad === 'session' && client.name === 'cursor') {
    rows.push(
      ['Straddle plugin', `loaded into the Wizard's session from that bundle with --plugin-dir (your Cursor install: ${installed})`],
      ['API MCP', useManagedMcpRow ? managedMcpReadiness(client.name, mcp) : `declared by that plugin, which Cursor names plugin-<bundle folder>-straddle-api; ${pluginApiAuth(bundle.path, 'cursor')}`],
      ['Session settings', "yours: I start cursor-agent with your own approval mode, sandbox and workspace trust, and don't change them."],
    );
  } else if (receipt.pluginLoad === 'session' && client.name === 'claude') {
    rows.push(
      ['Straddle plugin', `loaded into the Wizard's session from that bundle with --plugin-dir (your Claude Code install: ${installed})`],
      ['API MCP', mcpDetail ? 'Unavailable (optional; continuing with verified CLI)' : useManagedMcpRow ? managedMcpReadiness(client.name, mcp) : `declared by that plugin; ${pluginApiAuth(bundle.path, 'claude')}`],
      ['Session settings', "yours: I start Claude Code with your own settings, including your permission mode and any `env` values, and don't change them. My session settings add the checklist status line, which replaces yours for this session, progress hooks and the pre-plan edit hook."],
    );
  } else if (receipt.pluginLoad === 'session') {
    rows.push(['Straddle skills', client.name === 'opencode' ? 'Loaded with MCP servers through OPENCODE_CONFIG_CONTENT for this session only' : 'Loaded with --skill for this session only']);
    if (useManagedMcpRow || mcpDetail) rows.push(['API MCP', mcpDetail ? 'Unavailable (optional; continuing with verified CLI)' : managedMcpReadiness(client.name, mcp)]);
  } else {
    rows.push(
      ['Straddle plugin', installed],
      ['API MCP', mcpDetail ? 'Unavailable (optional; continuing with verified CLI)' : useManagedMcpRow ? managedMcpReadiness(client.name, mcp) : client.apiMcp],
    );
    if (client.name === 'codex' && receipt.mode !== 'manual') {
      rows.push(['Session settings', "yours: I start Codex with your own sandbox, approval policy and configuration and don't change them."]);
    }
  }
  const override = receipt.pluginLoad === 'session' && client.name === 'claude' ? '; any `env` value in your Claude Code settings overrides it in the session, and the skills check the environment again there' : '';
  const sandboxShellKey = /^sk_test_/i.test(env.STRADDLE_API_KEY?.trim() ?? '');
  const keyValue = environment === 'production'
    ? config.key === 'present'
      ? sandboxShellKey
        ? 'STRADDLE_API_KEY is set in your shell (warning: looks like a Sandbox key, sk_test_; use a Production key)'
        : 'STRADDLE_API_KEY is set in your shell'
      : config.savedLogin
        ? 'Saved Straddle CLI login (Production)'
        : 'STRADDLE_API_KEY is not set in your shell'
    : sandbox?.kind === 'saved'
      ? sandbox.workspace
        ? `Saved Straddle CLI login (${sandbox.workspace.business_name} · ${workspaceTypeLabel(sandbox.workspace.workspace_type)}${receipt.context.readiness?.cliAuth === 'passed' ? ' · verified' : ''})`
        : receipt.context.readiness?.cliAuth === 'passed'
          ? 'Saved Straddle CLI login (verified)'
          : 'Saved Straddle CLI login (not verified)'
      : sandbox ? sandbox.kind === 'connected' ? `Saved for the CLI · ${sandbox.access} access` : 'No key sent to the agent'
        : config.key === 'present'
          ? config.liveKey ? 'STRADDLE_API_KEY is set in your shell (warning: looks like a live key, sk_live_; use a Sandbox key)' : 'STRADDLE_API_KEY is set in your shell'
          : 'STRADDLE_API_KEY is not set in your shell';
  rows.push(
    ['Straddle key', keyValue],
    ['Environment', environment === 'production'
      ? 'Production · live account, read-only'
      : sandbox ? 'Sandbox selected in Wizard. Check your agent’s own environment before making requests.' : `${config.environment} in your shell${override}`],
  );
  return rows;
}

function printReadinessSummary(
  io: Prompter,
  receipt: Receipt,
  client: ClientState,
  env: NodeJS.ProcessEnv,
  sandbox?: SandboxSession,
  environment: 'sandbox' | 'production' = 'sandbox',
  workspace = false,
): [string, string][] {
  const config = straddleConfiguration(env, environment === 'production' ? receipt.repo : undefined, environment);
  const modeText = receipt.mode === 'manual' ? `${names.manual} (${client.label})` : `${names.auto} (${client.label})`;
  const envText = environment === 'production' ? 'Production (read-only)' : 'Sandbox';
  const sandboxShellKey = /^sk_test_/i.test(env.STRADDLE_API_KEY?.trim() ?? '');
  const keyText = environment === 'production'
    ? config.key === 'present'
      ? sandboxShellKey ? 'Shell key looks like sk_test_ (use a Production key)' : 'Production key set in shell'
      : config.savedLogin ? 'Saved Straddle CLI login (Production)' : 'No Production key in shell'
    : sandbox?.kind === 'saved'
      ? sandbox.workspace ? `Saved Straddle CLI login (${sandbox.workspace.business_name})` : 'Saved Straddle CLI login'
      : sandbox ? sandbox.kind === 'connected' ? `Sandbox key saved for CLI (${sandbox.access} access)` : 'No key sent to agent'
        : config.key === 'present'
          ? config.liveKey ? 'Shell key looks like sk_live_ (use a Sandbox key)' : 'Sandbox key set in shell'
          : 'No Sandbox key in shell';
  if (environment === 'production' && receipt.mode !== 'manual' && (env.STRADDLE_API_KEY?.trim() || env.STRADDLE_BASE_URL?.trim())) {
    io.say('Production sessions use the saved Production CLI login, not the shell key or base URL.');
  }
  const summary: [string, string][] = [['Agent', modeText], ['Environment', `${envText} · ${keyText}`]];
  if (workspace) {
    for (const [label, value] of summary) io.say(`${label}: ${value}`);
    return summary;
  }
  io.say(io.bold(`Ready with ${client.label}`));
  for (const [label, value] of summary) row(io, label, value);
  io.say();
  return summary;
}

function selectPlanOnly(opts: JourneyOptions, receipt: Receipt | null, session: ReadinessSession): void {
  opts.sandbox = { kind: 'plan' };
  opts.env = sandboxEnv(opts.env);
  opts.upfrontChoiceMade = true;
  delete opts.upfrontReadiness;
  delete opts.upfrontMcpDetail;
  if (!receipt) return;
  delete receipt.context.envWriteDecision;
  receipt.context.readiness = reconcileReadiness(undefined, {
    session, environment: journeyEnvironment(opts), credentials: 'none', accountScope: 'unknown', access: 'unknown',
    client: receipt.client, managedMcpAvailable: false,
  }).snapshot;
}

// The checks a setup plan will run, for the native readiness screens. Until they run (`completed`), it also shows what is
// already known and which approvals stay separate.
export function setupReadinessView<T extends string = never>(
  plan: UpfrontSetupPlan,
  view: Omit<BuildReadinessViewOptions<T>, 'environment' | 'planActions' | 'detailRows' | 'separateApprovalsNote'>,
): ReadinessViewModel<T> {
  const { environment, actions: planActions, separateApprovalsNote } = plan;
  if (view.completed) return buildReadinessViewModel({ ...view, environment, planActions });
  const detailRows: [string, string][] = [];
  const notices = [...view.notices ?? []];
  for (const line of plan.offlineSummary) {
    const colon = line.indexOf(': ');
    if (colon > 0) detailRows.push([line.slice(0, colon), line.slice(colon + 2)]);
    else notices.push(line);
  }
  return buildReadinessViewModel({ ...view, environment, planActions, detailRows, notices, separateApprovalsNote });
}

// Asks a readiness question on the native screen, on a Workspace page that shows the same view, or as a plain prompt.
async function askReadiness<T extends string>(opts: JourneyOptions, question: string, view: ReadinessViewModel<T>, signal?: AbortSignal): Promise<T | null> {
  const tui = opts.workspace ? null : await journeyTui(opts);
  if (tui) return tui.runReadinessPromptTui(view, { ...tui.streams, signal });
  opts.workspace?.attach({ readinessView: view });
  return opts.io.choose<T>(question, view.actions, view.defaultIndex, undefined, undefined, signal);
}

// Runs the approved checks. A full terminal shows them live and can cancel them; plain output names each one as it starts.
async function runApprovedChecks(
  opts: JourneyOptions,
  plan: UpfrontSetupPlan,
  checks: Pick<RunUpfrontSetupChecksOptions, 'repo' | 'expectedModel' | 'signal'>,
): Promise<UpfrontSetupCheckResult & { readonly current?: string }> {
  const { io, env, workspace } = opts;
  let current: string | undefined;
  const run = (reporter: Reporter, onProgress: NonNullable<RunUpfrontSetupChecksOptions['onProgress']>, signal = checks.signal) =>
    runUpfrontSetupChecks(plan, {
      ...checks, env, signal, onProgress,
      downloadSkills: () => prepareBundle(reporter, { override: opts.bundlePath, env, signal }),
    });
  const tui = workspace ? null : await journeyTui(opts);
  if (!tui && !workspace) return run(io, ({ title }) => io.say(`  ${title}`));

  const controller = new AbortController();
  const cancel = () => controller.abort();
  const view = (progress: { current?: string; completed: readonly string[] }) => setupReadinessView(plan, { title: 'Checking your setup', ...progress });
  const live = tui?.startLiveReadinessTui(view({ completed: [] }), { ...tui.streams, onCancel: cancel });
  // Printing under a full-screen view would tear it, so what the download reports waits for the screen to close.
  const reported: string[] = [];
  try {
    const result = await run({ say: (line = '') => { reported.push(line); }, bold: (value) => io.bold(value) }, ({ title, completed }) => {
      current = title;
      const progress = { current: title, completed };
      live?.update(view(progress));
      workspace?.showCheck(view(progress), progress, cancel);
    }, checks.signal ? AbortSignal.any([checks.signal, controller.signal]) : controller.signal);
    return { ...result, current };
  } finally {
    await live?.stop();
    for (const line of reported) io.say(line);
  }
}

async function planAfterConflict(opts: JourneyOptions, plan: UpfrontSetupPlan, reason: string): Promise<boolean> {
  if (!plan.planOnlyAvailable || !opts.io.isInteractive || opts.yes || opts.noInput || isCiEnv(opts.env)) return false;
  const title = 'Continue without Sandbox access?';
  return await askReadiness(opts, title, setupReadinessView(plan, {
    title, failureReason: reason, defaultIndex: 1,
    actions: [
      { label: 'Plan without credentials', value: 'plan' },
      { label: 'Stop and fix the connection', value: 'stop' },
    ],
  })) === 'plan';
}

async function upfrontClient(opts: JourneyOptions, receipt: Receipt | null): Promise<ClientName | null> {
  if (opts.client) return opts.client;
  if (receipt?.client === null && receipt.mode === 'manual' && opts.mode !== 'auto') return null;
  const launcher = launchingAgent(opts.env);
  if (launcher) return launcher;
  const saved = loadAgentPreference(opts.env);
  if (!saved && receipt?.client) return receipt.client;
  if (!saved && (!opts.io.isInteractive || isCiEnv(opts.env) || opts.yes)) return null;
  const readiness = await detectAgentReadiness(opts.env);
  const resolved = resolveAgent({ task: 'handoff', launcher: null, saved, readiness });
  return resolved.kind === 'active' ? resolved.name : null;
}

async function journeyBundle(opts: JourneyOptions, receipt: Receipt | null, signal?: AbortSignal, skills?: readonly SkillName[]): Promise<Bundle | number> {
  if (opts.resolvedBundle) return opts.resolvedBundle;
  if (opts.bundlePath) {
    const local = loadLocalBundle(opts.bundlePath);
    if (local.ok) return local.bundle;
    opts.io.say(`I can't use the Straddle skills: ${local.reason}`);
    return receipt ? finish(receipt, 'blocked', `skill bundle: ${local.reason}`) : 1;
  }
  const cached = loadCachedRelease(opts.env);
  if (cached.ok) {
    const missingCachedGuides = (receipt?.context.providers ?? [])
      .filter(isProviderName)
      .filter((slug) => !existsSync(join(cached.bundle.path, 'skills', 'straddle-migrate', providerReference(slug))));
    if (missingCachedGuides.length === 0) return cached.bundle;
    const missing = missingCachedGuides.map((slug) => providerReference(slug)).join(', ');
    if (isOffline(opts.env)) {
      opts.io.say(`The cached plugin release v${cached.bundle.pluginVersion} does not include ${missing}; continuing offline without it.`);
      return cached.bundle;
    }
    const refreshed = await prepareBundle(opts.io, { override: undefined, env: opts.env, signal });
    if (signal?.aborted) return 130;
    return refreshed?.ok ? refreshed.bundle : cached.bundle;
  }
  if (isOffline(opts.env)) {
    const reason = `Wizard is offline (STRADDLE_WIZARD_OFFLINE is set). ${cached.reason}`;
    opts.io.say(`I can't use the Straddle skills: ${reason}`);
    return receipt ? finish(receipt, 'blocked', `skill bundle: ${reason}`) : 1;
  }
  const targetSkills = skills ?? (receipt ? programFor(receipt.program).skills : []);
  const plan = upfrontSetupPlan({
    repo: opts.repo,
    env: opts.env,
    skills: targetSkills,
    environment: journeyEnvironment(opts),
    bundlePath: opts.bundlePath,
    client: await upfrontClient(opts, receipt),
    mode: opts.mode ?? receipt?.mode ?? null,
    sandbox: opts.sandbox,
    previousReadiness: receipt?.context.readiness,
    expectedModel: receipt?.context.choices?.integrationType,
    envWriteDecision: receipt?.context.envWriteDecision,
    keyReplaced: opts.keyReplaced,
  });
  if (plan.conflicts.length > 0) {
    const reason = plan.conflicts.map((c) => c.detail).join('; ');
    opts.io.say(`Configuration error (Sandbox conflict, zero network requests sent): ${reason}`);
    if (await planAfterConflict(opts, plan, reason)) {
      selectPlanOnly(opts, receipt, plan.session);
      return journeyBundle(opts, receipt, signal, targetSkills);
    }
    if (receipt) {
      receipt.context.readiness = plan.reconciled.snapshot;
      delete receipt.context.envWriteDecision;
      return finish(receipt, 'blocked', reason);
    }
    return 1;
  }
  type SetupChoice = 'all' | 'download' | 'plan';
  let choice: SetupChoice = 'all';
  const hasSandbox = plan.actions.some((action) => action.id !== 'download-skills');
  if (hasSandbox && !opts.yes) {
    opts.io.say(opts.io.bold('Upfront setup'));
    for (const line of plan.offlineSummary) opts.io.say(`  ${sanitize(line)}`);
    opts.io.say('  Will run:');
    for (const line of plan.actionSummary) opts.io.say(`    • ${sanitize(line)}`);
    const cancelNote = 'Cancel sends zero network requests for this setup. Downloading skills only skips Sandbox checks.';
    opts.io.say(`  ${cancelNote}`);
    opts.io.say(`  ${plan.separateApprovalsNote}`);
    const title = 'Run setup checks?';
    const go = await askReadiness<SetupChoice | 'cancel'>(opts, title, setupReadinessView(plan, {
      title,
      notices: [cancelNote],
      actions: [
        { label: 'Download skills and run Sandbox checks', value: 'all' },
        { label: 'Download skills only', value: 'download' },
        ...(plan.planOnlyAvailable ? [{ label: 'Download skills and plan without credentials', value: 'plan' as const }] : []),
        { label: 'Cancel', value: 'cancel' },
      ],
    }), signal);
    if (signal?.aborted) return receipt ? finish(receipt, 'aborted', 'you cancelled the Straddle skills download') : 130;
    opts.io.say();
    if (!go || go === 'cancel') return receipt ? finish(receipt, 'aborted', 'you cancelled the Straddle skills download') : 130;
    choice = go;
  }
  const approved = choice === 'all' ? plan : { ...plan, actions: plan.actions.filter((action) => action.id === 'download-skills') };
  const result = await runApprovedChecks(opts, approved, {
    repo: opts.repo,
    expectedModel: receipt?.context.choices?.integrationType,
    signal,
  });
  if (choice === 'download') opts.upfrontChoiceMade = true;
  if (choice === 'plan') {
    selectPlanOnly(opts, receipt, plan.session);
  } else if (receipt) {
    receipt.context.readiness = result.snapshot;
    if (result.invalidateEnvWriteDecision) delete receipt.context.envWriteDecision;
  } else if (hasSandbox) {
    opts.upfrontReadiness = result.snapshot;
  }
  if (result.ok) opts.keyReplaced = false;
  if (result.cancelled) return receipt ? finish(receipt, 'aborted', 'you cancelled the Straddle skills download') : 130;
  if (result.ok && result.bundle) {
    if (result.mcpDetail) {
      opts.upfrontMcpDetail = result.mcpDetail;
      opts.io.say(`  Managed API MCP unavailable (${sanitize(result.mcpDetail)}). Continuing with verified CLI.`);
    }
    return result.bundle;
  }
  if (result.conflict) {
    const reason = result.failureReason ?? result.conflict.detail;
    opts.io.say(`Sandbox verification stopped: ${reason}`);
    if (result.bundle && await planAfterConflict(opts, plan, reason)) {
      selectPlanOnly(opts, receipt, plan.session);
      return result.bundle;
    }
    return receipt ? finish(receipt, 'blocked', reason) : 1;
  }
  if (result.bundle) {
    if (result.failureReason) opts.io.say(`Sandbox check did not pass: ${result.failureReason}`);
    return result.bundle;
  }
  const reason = result.failureReason ?? 'skill bundle setup failed';
  opts.io.say(`I can't use the Straddle skills: ${reason}`);
  return receipt ? finish(receipt, 'blocked', `skill bundle: ${reason}`) : 1;
}

function useExistingSession(receipt: Receipt) {
  receipt.mode = 'manual';
  receipt.pluginLoad = 'manual';
  saveReceipt(receipt);
}

type ClientReadiness =
  | { readonly kind: 'ready' | 'switch' | 'cancelled' }
  | { readonly kind: 'missing'; readonly label: string }
  | { readonly kind: 'unavailable' | 'stopped'; readonly reason: string };

interface ReadinessPrompt {
  readonly manual: boolean;
  readonly switchOption: Option<'switch'>;
  readonly stopOption: Option<'stop'>;
  readonly accept?: (client: ClientState) => boolean;
}

async function checkClient(opts: JourneyOptions, inspect: ClientInspector, name: ClientName, bundle: Bundle, prompt: ReadinessPrompt): Promise<ClientReadiness> {
  const { io } = opts;
  const { manual, switchOption, stopOption } = prompt;
  let repaired = false;
  for (; ;) {
    const client = await inspect(name);
    if (prompt.accept?.(client)) return { kind: 'ready' };
    if (!client.version) return { kind: 'missing', label: client.label };
    // Manual: you log in to your own agent; I start none.
    if (!manual && name === 'cursor' && client.loggedIn === null) {
      const reason = `I couldn't verify Cursor sign-in. Run \`${LOGIN_COMMAND[name]}\` before starting Auto.`;
      io.say(reason);
      return { kind: 'unavailable', reason };
    }
    if (!manual && client.loggedIn === false) {
      io.say(`${client.label} isn't logged in. Run \`${LOGIN_COMMAND[name]}\` in your terminal, then choose Recheck. I never handle your agent's credentials.`);
      const next = await io.choose('Next', [{ label: 'Recheck', value: 'recheck' as const }, stopOption, switchOption]);
      io.say();
      if (next === 'recheck') { inspect.invalidate(name); continue; }
      return next === 'switch' ? { kind: 'switch' } : { kind: 'stopped', reason: `${client.label} is not logged in` };
    }
    if ((!manual && PLUGIN_LOAD_MODE[name] === 'session') || client.plugin.verified) return { kind: 'ready' };
    if (repaired) {
      io.say(`The Straddle plugin ${client.label} would load still differs from the Wizard's bundle after the repair.`);
      return { kind: 'unavailable', reason: `the Straddle plugin in ${client.label} differs from the Wizard's bundle` };
    }
    const pluginState: string = client.plugin.state;
    const outdated = pluginState === 'installed';
    const disabled = pluginState === 'disabled';
    const plan = outdated || disabled ? updatePlan(client, bundle, opts.env) : installPlan(client, bundle, opts.env);
    io.say(disabled
      ? `The Straddle plugin in ${client.label} (${client.plugin.version ?? 'unknown version'}) is disabled.`
      : outdated
        ? `The Straddle plugin ${client.label} would load (${client.plugin.version ?? 'unknown version'}) differs from the Wizard's bundle.`
        : `The Straddle plugin isn't installed in ${client.label}.`);
    const options: Array<Option<'apply' | 'manual' | 'cancel' | 'switch'>> = [];
    if (plan.kind === 'commands') options.push({ label: disabled ? 'Re-enable and update it with these commands' : outdated ? 'Update it with these commands' : 'Install it with these commands', value: 'apply' });
    options.push({ label: 'Show manual steps and stop', value: 'manual' }, { label: 'Cancel', value: 'cancel' });
    if (!manual) options.push(switchOption);
    printPlan((line) => io.say(line), plan);
    const repair = await io.choose('How should I get the plugin?', options, 0);
    io.say();
    if (repair === 'switch') return { kind: 'switch' };
    if (repair === 'apply' && plan.kind === 'commands') {
      opts.workspace?.release();
      if (!printCommandResults(io, runCommands(plan.commands, opts.env))) return { kind: 'unavailable', reason: 'plugin installation failed' };
      io.say();
      inspect.invalidate(name);
      repaired = true;
      continue;
    }
    if (repair !== 'manual') return { kind: 'cancelled' };
    io.say('Manual steps:');
    if (plan.kind === 'commands') for (const command of plan.commands) io.say(sanitize(`  ${displayCommand(command)}`));
    else printPlan((line) => io.say(line), plan);
    return { kind: 'stopped', reason: 'Straddle plugin not installed' };
  }
}

async function ensureReady(io: Prompter, receipt: Receipt, opts: JourneyOptions, inspect: ClientInspector, bundle: Bundle, resolvedMcp?: ResolvedManagedMcp): Promise<Ready | number> {
  receipt.bundle = { kind: bundle.kind, pluginVersion: bundle.pluginVersion, contentSha256: bundle.contentSha256, path: bundle.path };
  const name = receipt.client;
  if (!name) {
    const details = [`Mode: ${names.manual}`, `Skill bundle: ${bundleLabel(bundle)}`];
    receipt.pluginLoad = 'manual';
    if (opts.workspace) {
      opts.workspace.setReadinessDetails(details);
      io.say(`Mode: ${names.manual}`);
    } else if (io.isInteractive) {
      row(io, 'Mode', names.manual);
    } else {
      row(io, 'Mode', names.manual);
      row(io, 'Skill bundle', bundleLabel(bundle));
    }
    return { bundle, readinessDetails: details };
  }
  const manual = receipt.mode === 'manual';
  receipt.pluginLoad = manual ? 'manual' : PLUGIN_LOAD_MODE[name];
  const switchOption = { label: 'Switch to Use existing session', value: 'switch' as const };
  const prefix = wizardCommandPrefix(opts);
  const stopOption = { label: `Stop here (resume later with \`${prefix} resume\`)`, value: 'stop' as const };
  const fallback = () => {
    useExistingSession(receipt);
    return { bundle, readinessDetails };
  };
  const environment = journeyEnvironment(opts);
  let readinessDetails: string[] | undefined;
  let readinessSummary: [string, string][] | undefined;
  const result = await checkClient(opts, inspect, name, bundle, {
    manual, switchOption, stopOption,
    accept: (client) => {
      const rows = readinessDetailRows(receipt, bundle, client, opts.env, opts.sandbox, environment, resolvedMcp);
      readinessDetails = [`Checking ${client.label}`, ...rows.map(([label, value]) => `${label}: ${value}`)];
      if (opts.workspace) {
        opts.workspace.setReadinessDetails(readinessDetails);
        readinessSummary = printReadinessSummary(io, receipt, client, opts.env, opts.sandbox, environment, true);
      } else if (io.isInteractive) {
        readinessSummary = printReadinessSummary(io, receipt, client, opts.env, opts.sandbox, environment, false);
      } else {
        io.say(io.bold(`Checking ${client.label}`));
        for (const [label, value] of rows) row(io, label, value);
        io.say();
      }
      // Manual into an agent I can't see or install into: the handoff steps say to install the plugin there.
      return manual && (name !== 'claude' && name !== 'codex' || !client.version || client.plugin.state === 'unverified');
    },
  });
  switch (result.kind) {
    case 'ready': return { bundle, readinessDetails, readinessSummary, ...(resolvedMcp ? { resolvedMcp } : {}) };
    case 'switch': return fallback();
    case 'stopped': return finish(receipt, 'blocked', result.reason);
    case 'cancelled': return finish(receipt, 'aborted', 'you cancelled at the readiness check');
    case 'unavailable':
      if (!manual && await io.choose('Next', [switchOption, stopOption]) === 'switch') return fallback();
      return finish(receipt, 'blocked', result.reason);
    case 'missing':
      io.say(`${result.label} isn't installed or isn't on your PATH. Install it, or run \`${prefix}\` again and pick another agent.`);
      if (await io.choose('Next', [switchOption, stopOption]) !== 'switch') return finish(receipt, 'blocked', `${result.label} not found`);
      // The existing session can't be in a CLI that isn't installed, so the handoff names no agent.
      receipt.client = null;
      return fallback();
  }
}

// ---------- Progress ----------

type Steps = ReadonlyArray<{ skill: SkillName; total: number }>;

const eventsPath = (repo: string) => join(repo, WIZARD_DIR, 'events.jsonl');

function stepCounts(bundle: Bundle | null, skills: readonly SkillName[]): Steps {
  return skills.map((skill) => {
    const dir = bundle ? join(bundle.path, 'skills', skill, 'steps') : '';
    return { skill, total: dir && existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{2}-.*\.md$/.test(f)).length : 0 };
  });
}

// The steps as the files and recorded events show them, and any unread/skipped event state.
interface Progress { items: StepProgress[]; skipped: number; eventProblem?: string }

// Claude Code and Codex in Auto show the Wizard the agent's handoffs; Cursor and Manual don't.
export const observedRun = (receipt: Receipt) => receipt.client !== null && receipt.mode !== 'manual' && EVENT_SURFACE[receipt.client] === 'observed';

function currentProgress(receipt: Receipt, steps: Steps): Progress {
  const { events, skipped, problem: eventProblem } = readObservedEvents(eventsPath(receipt.repo));
  const observed = observedRun(receipt);
  const items = progress(receipt.repo, receipt.exclude, steps, events, observed, receipt.program, receipt.context.addCapability, isAdoptedReceipt(receipt));
  // Get Started produces no file. In Cursor or Manual the saved clean completion is its evidence.
  if (!observed && receipt.state === 'completed') {
    for (const item of items) if (!skillRecordFor(item.skill, receipt.program) && !skillReportFor(item.skill, receipt.program)) Object.assign(item, { done: true, finished: true });
  }
  return { items, skipped, eventProblem };
}

const skippedNote = (skipped: number) =>
  `I skipped ${skipped} unreadable line${skipped === 1 ? '' : 's'} in ${WIZARD_DIR}/events.jsonl, so the checklist can miss some progress. The step files still decide where you resume.`;

const eventNote = ({ skipped, eventProblem }: Pick<Progress, 'skipped' | 'eventProblem'>): string | null =>
  eventProblem
    ? `I couldn't read ${WIZARD_DIR}/events.jsonl (${sanitize(eventProblem)}), so progress can be incomplete. The step files still decide where you resume.`
    : skipped
      ? skippedNote(skipped)
      : null;
// One row per step: the tick, what its file says (read by the Wizard), what the agent reported, and what the client
// showed of the step files the agent opened.
function stepCells(items: readonly StepProgress[], observed: boolean, program?: ProgramName): ['✓' | '▶' | ' ', string, string, string, string][] {
  return items.map((p) => {
    const route = skillRoute(p.skill);
    const recordSpec = skillRecordFor(p.skill, program);
    const file = p.skipped ? 'skipped: you finished after Test' : p.record && recordSpec ? `${recordSpec.file}: ${p.record.detail}` : 'writes no status file';
    const said = !p.reported ? 'no handoff reported'
      : p.reported.kind === 'abort' ? `reported STRADDLE_ABORT${p.reported.reason ? ` (${p.reported.reason})` : ''}`
        : `reported ${p.reported.status ?? 'a handoff with no status'}`;
    const seen = observed ? `${p.total ? `${p.entered} of ${p.total}` : p.entered} step file${(p.total || p.entered) === 1 ? '' : 's'} opened` : 'progress not observable';
    return [p.done ? '✓' : p.entered ? '▶' : ' ', route.title, file, said, seen];
  });
}

function stepRows(items: readonly StepProgress[], observed: boolean, program?: ProgramName): string[] {
  const width = Math.max(...items.map((p) => skillRoute(p.skill).title.length)) + 2;
  return stepCells(items, observed, program).map(([mark, title, ...rest]) => `${mark} ${title.padEnd(width)}${rest.join(' · ')}`);
}

interface RunView {
  readonly title: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly now: Progress;
  readonly observed: boolean;
  readonly program: ProgramName;
  // Plain lines name the steps only in the end-of-session report.
  readonly plainStepsHeading?: boolean;
}

function runDocument({ title, rows, now, observed, program }: RunView): ScrollbackDocument {
  const steps = stepCells(now.items, observed, program).map(([mark, step, ...rest]) => [`${mark === ' ' ? '○' : mark} ${step}`, ...rest]);
  return {
    title,
    sections: [
      { kind: 'key-values', rows },
      { kind: 'table', heading: 'Steps', headers: ['Step', 'File', 'Handoff', 'Progress'], rows: steps },
    ],
  };
}

function printPlainRun(io: Prompter, { title, rows, now, observed, program, plainStepsHeading }: RunView): void {
  // The title can quote your agent's reason, and the steps quote their files' headers.
  io.say(io.bold(sanitize(title)));
  for (const [label, value] of rows) row(io, label, value);
  if (plainStepsHeading) {
    io.say();
    io.say(io.bold('Steps'));
  }
  for (const line of stepRows(now.items, observed, program)) io.say(`  ${sanitize(line)}`);
}

async function printRun(io: Prompter, run: RunView): Promise<void> {
  await sayReport(io, runDocument(run), () => printPlainRun(io, run));
  const note = eventNote(run.now);
  if (note) io.say(`  ${note}`);
}

// ---------- Session ----------

// Integrate and Test apply the same approval rule to the plan (skills straddle-integrate and straddle-test, step 01-begin).
function showPlan(io: Reporter, receipt: Receipt, skill: SkillName): void {
  const route = skillRoute(skill);
  const requires = skillRequiresFor(skill, receipt.program);
  const planFile = requires.find((f) => existsSync(join(receipt.repo, f))) ?? requires[0];
  if (!planFile) return;
  const plan = readRepoFile(receipt.repo, planFile, receipt.exclude);
  if (plan.kind === 'absent') return;
  if (plan.kind === 'skipped') {
    io.say(io.bold(`Plan: ${planFile}`));
    io.say(`  Not shown: I don't open it because ${plan.reason}. Review it in your coding agent.`);
    io.say();
    return;
  }
  io.say(io.bold(`Plan: ${planFile} (Plan state: ${sanitizeOneLine(header(plan.text, 'Plan state') ?? 'not recorded')})`));
  for (const heading of ['File changes', 'Future Sandbox writes']) {
    io.say(`  ${heading}`);
    const lines = section(plan.text, heading).filter((line) => line.trim());
    for (const line of lines.length ? lines : ['(section not found)']) io.say(`    ${sanitizeOneLine(line)}`);
  }
  io.say(`  ${route.title} runs only an approved plan: an approval recorded in the file that matches the current plan, or your`);
  io.say(`  approval of the current plan in the session. Editing the plan after approval voids the record. If ${route.title} stops`);
  io.say("  because the plan isn't approved, approve the current plan there and ask it to continue. Every Sandbox write");
  io.say('  still gets its own preview and approval there. Nothing here counts as approval.');
  io.say();
}

// Auto's audit findings. In a terminal the report at the end of the session renders the whole file instead.
function showAuditFindings(io: Prompter, receipt: Receipt): void {
  const report = readRepoFile(receipt.repo, AUDIT_REPORT, receipt.exclude);
  if (report.kind === 'absent') { io.say(`  ${AUDIT_REPORT} wasn't written.`); return; }
  if (report.kind === 'skipped') { io.say(`  ${AUDIT_REPORT} isn't shown: I don't open it because ${sanitizeOneLine(report.reason)}.`); return; }
  if (io.reportLook) return;
  io.say(io.bold(`Findings (${AUDIT_REPORT})`));
  const table = section(report.text, 'Findings').filter((l) => l.trim().startsWith('|'));
  for (const line of table.length ? table : ['(no findings table in the report)']) io.say(`  ${sanitize(line.trim())}`);
  io.say();
}

function migrationContext(receipt: Receipt): string | null {
  const providers = (receipt.context.providers ?? []).filter(isProviderName);
  if (!providers.length || !programSkills(receipt.program, providers).includes('straddle-migrate')) return null;
  const details = new Map((receipt.context.providerDetails ?? []).map((d) => [d.name, d]));
  const entries = providers.map((slug) => {
    const label = PROVIDER_LABEL[slug];
    const ref = providerReference(slug);
    const detail = details.get(slug);
    const parts = [ref];
    const packages = detail?.packages.map(sanitize).filter(Boolean) ?? [];
    const manifests = detail?.manifests.map(sanitize).filter(Boolean) ?? [];
    const files = detail?.files.map(sanitize).filter(Boolean) ?? [];
    if (packages.length) parts.push(`packages: ${packages.join(', ')}`);
    if (manifests.length) parts.push(`manifests: ${manifests.join(', ')}`);
    parts.push(files.length ? `integration points: ${files.join(', ')}` : 'no integration points pre-identified in source, run a full inventory');
    return `${label} (${parts.join('; ')})`;
  });
  return `Detected payment provider migration context: ${entries.join('; ')}. Use these provider guides and discovered integration points when building straddle-migration-plan.md.`;
}

function existingStraddleContext(receipt: Receipt, env: NodeJS.ProcessEnv): string | null {
  const sdk = receipt.context.straddleSdk ?? null;
  const usage = receipt.context.straddleUsage ?? null;
  const parts: string[] = [];
  if (sdk) {
    const pkg = sanitizeOneLine(sdk.package);
    const version = sanitizeOneLine(sdk.version);
    const manifest = sanitizeOneLine(sdk.manifest);
    parts.push(`SDK ${pkg}${version ? ` ${version}` : ''} (${manifest})`);
  }
  if (usage) {
    if (usage.directApi) parts.push('direct HTTP API');
    if (usage.capabilities.length) parts.push(`capabilities: ${usage.capabilities.map((c) => STRADDLE_CAPABILITY_LABEL[c]).join(', ')}`);
    if (usage.notifications.length) parts.push(`notifications: ${usage.notifications.map((n) => STRADDLE_NOTIFICATION_LABEL[n]).join(', ')}`);
    if (usage.files.length) parts.push(`files: ${usage.files.map(sanitizeOneLine).join(', ')}`);
  }
  const lines: string[] = [];
  if (parts.length) lines.push(`Existing Straddle integration detected in the repo: ${parts.join('; ')}.`);
  if (receipt.program === 'adopt') lines.push(`Adopt baseline mode (\`${wizardCmd('adopt', { env })}\`): ${ADOPT_PROMPT_GUIDANCE}`);
  return lines.length ? lines.join(' ') : null;
}

function escapeHtml(value: string): string {
  return redact(sanitize(value))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderAdoptDraftVisual(planText: string, env: NodeJS.ProcessEnv): string {
  const prefix = escapeHtml(wizardCommandPrefix({ env }));
  const effective = planApprovalFromText(INTEGRATION_PLAN, planText, undefined, true);
  const rawPlanState = header(planText, 'Plan state') ?? 'Draft';
  const planState = effective.state === 'approved'
    ? 'Approved'
    : /^approved\b/i.test(rawPlanState)
      ? `Draft (${effective.detail})`
      : rawPlanState;
  const planOrigin = header(planText, 'Plan origin') ?? 'adopted';
  const rawApproval = header(planText, 'Approval') ?? 'none';
  const approval = effective.state === 'approved'
    ? rawApproval
    : /^(?:none|not recorded)?$/i.test(rawApproval.trim())
      ? 'none'
      : `none (${effective.detail})`;
  const log = planDecisionLog(planText);
  const unresolved = section(planText, 'Unresolved decisions')
    .map((line) => line.trim().replace(/^- +/, ''))
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line));
  const blockersSection = section(planText, 'Blockers')
    .map((line) => line.trim().replace(/^- +/, ''))
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line));
  const fileChanges = tableRows(section(planText, 'File changes'));
  const sandboxWrites = tableRows(section(planText, 'Future Sandbox writes'));

  const formatSummaryList = (items: readonly string[]): string =>
    items.length ? items.map(escapeHtml).join('; ') : 'None';

  const whatChanges = fileChanges.length
    ? fileChanges.map((row) => `${row.File ?? ''}${row.Change ? `: ${row.Change}` : ''}`).filter(Boolean).join('; ')
    : 'Baseline adoption is read-only; no application code changes or Sandbox writes authorized while Draft.';
  const openItems = [
    ...log.rows.filter((r) => r.kind === 'open').map((r) => `${r.topic}: ${r.answer || 'open'}`),
    ...unresolved,
  ];
  const confirmedItems = log.rows
    .filter((r) => r.kind === 'answer' || r.kind === 'evidence')
    .map((r) => `${r.topic}: ${r.answer}${r.source ? ` (${r.source})` : ''}`);
  const recommendedItems = log.rows
    .filter((r) => r.kind === 'recommendation')
    .map((r) => `${r.topic}: ${r.answer}${r.source ? ` (${r.source})` : ''}`);
  const blockerItems = [
    ...blockersSection,
    ...(log.adoptionPending.length
      ? [`${log.adoptionPending.length} unconfirmed inferred or assumed ${log.adoptionPending.length === 1 ? 'decision' : 'decisions'} in adopted baseline`]
      : []),
  ];

  const decisionRows = log.rows.length
    ? log.rows.map((row) => `<tr><td>${escapeHtml(row.topic)}</td><td>${escapeHtml(row.answer)}</td><td>${escapeHtml(row.source)}</td><td>${escapeHtml(row.why)}</td></tr>`).join('')
    : '<tr><td colspan="4">No decisions recorded yet.</td></tr>';
  const unresolvedItems = unresolved.length
    ? unresolved.map((line) => `<li>${escapeHtml(line)}</li>`).join('')
    : '<li>Review all inferred choices and open questions in straddle-integration-plan.md before approval.</li>';
  const fileRows = fileChanges.length
    ? fileChanges.map((row) => `<tr><td>${escapeHtml(row.File ?? '')}</td><td>${escapeHtml(row.Change ?? '')}</td></tr>`).join('')
    : '<tr><td colspan="2">Baseline adoption is read-only; no application code changes authorized.</td></tr>';
  const writeRows = sandboxWrites.length
    ? sandboxWrites.map((row) => `<tr><td>${escapeHtml(row.Operation ?? '')}</td><td>${escapeHtml(row['Executing tool'] ?? row.Tool ?? '')}</td><td>${escapeHtml(row.Account ?? '')}</td></tr>`).join('')
    : '<tr><td colspan="3">None authorized while Draft.</td></tr>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Straddle Integration Plan - Draft Baseline (Unapproved)</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.5; }
    .banner { border: 2px solid #b45309; background: #fef3c7; color: #78350f; padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.5rem; }
    .banner strong { display: block; font-size: 1.05rem; margin-bottom: 0.25rem; }
    .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.75rem; margin-bottom: 1.5rem; }
    .meta div { border: 1px solid #d1d5db; border-radius: 6px; padding: 0.75rem; }
    .label { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.75; }
    #decision-summary { border: 1px solid #d1d5db; border-radius: 8px; padding: 1rem 1.25rem; margin-bottom: 1.5rem; }
    #decision-summary dl { display: grid; gap: 0.75rem; margin: 0; }
    #decision-summary dt { font-weight: 600; }
    #decision-summary dd { margin: 0.2rem 0 0; }
    table { width: 100%; border-collapse: collapse; margin: 0.75rem 0 1.5rem; }
    th, td { border: 1px solid #d1d5db; text-align: left; padding: 0.5rem 0.65rem; vertical-align: top; }
    h2 { margin-top: 1.75rem; }
    ul { padding-left: 1.25rem; }
  </style>
</head>
<body>
  <div class="banner">
    <strong>DRAFT - UNAPPROVED ADOPTED BASELINE</strong>
    Generated by Straddle Wizard as a static offline review artifact from straddle-integration-plan.md. Review inferred choices, open questions, and assumptions, then record explicit approval before running ${prefix} test or ${prefix} integrate. This draft does not authorize Sandbox writes.
  </div>
  <h1>Straddle integration plan (Draft baseline)</h1>
  <section class="meta">
    <div><div class="label">Plan state</div><div>${escapeHtml(planState)}</div></div>
    <div><div class="label">Plan origin</div><div>${escapeHtml(planOrigin)}</div></div>
    <div><div class="label">Approval</div><div>${escapeHtml(approval)}</div></div>
  </section>
  <section id="decision-summary" aria-label="Decision summary">
    <dl>
      <div><dt>What changes</dt><dd>${escapeHtml(whatChanges)}</dd></div>
      <div><dt>What needs a decision</dt><dd>${formatSummaryList(openItems)}</dd></div>
      <div><dt>Confirmed choices</dt><dd>${formatSummaryList(confirmedItems)}</dd></div>
      <div><dt>Recommendations and assumptions</dt><dd>${formatSummaryList(recommendedItems)}</dd></div>
      <div><dt>Blockers</dt><dd>${formatSummaryList(blockerItems)}</dd></div>
    </dl>
  </section>
  <h2>Decisions</h2>
  <table>
    <thead><tr><th>Decision</th><th>Answer</th><th>Source</th><th>Why</th></tr></thead>
    <tbody>${decisionRows}</tbody>
  </table>
  <h2>Unresolved decisions and assumptions</h2>
  <ul>${unresolvedItems}</ul>
  <h2>File changes</h2>
  <table>
    <thead><tr><th>File</th><th>Change</th></tr></thead>
    <tbody>${fileRows}</tbody>
  </table>
  <h2>Future Sandbox writes</h2>
  <table>
    <thead><tr><th>Operation</th><th>Executing tool</th><th>Account</th></tr></thead>
    <tbody>${writeRows}</tbody>
  </table>
</body>
</html>
`;
}

function ensureAdoptDraftVisual(repo: string, exclude: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (exclude.map((g) => new RegExp(globPattern(g))).some((re) => re.test(PLAN_VISUAL))) return false;
  const dest = join(repo, PLAN_VISUAL);
  if (lstatSync(dest, { throwIfNoEntry: false })) return false;
  const plan = readRepoFile(repo, INTEGRATION_PLAN, exclude);
  if (plan.kind !== 'read' || planApprovalFromText(INTEGRATION_PLAN, plan.text, undefined, true).state === 'approved') return false;
  const html = renderAdoptDraftVisual(plan.text, env);
  const tmp = join(repo, `.${PLAN_VISUAL}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { writeFileSync(fd, html, 'utf8'); } finally { closeSync(fd); }
    if (lstatSync(dest, { throwIfNoEntry: false })) {
      rmSync(tmp, { force: true });
      return false;
    }
    renameSync(tmp, dest);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

function planBlockForRequests(receipt: Receipt, skill: SkillName): PlanApprovalStatus | null {
  if (receipt.program === 'add') {
    const status = planApprovalStatus(receipt.repo, receipt.exclude, ADD_PLAN, receipt.context.addCapability);
    return status.state === 'approved' ? null : status;
  }
  const planFile = skillRequiresFor(skill, receipt.program).find((f) => existsSync(join(receipt.repo, f)));
  if (!planFile) return null;
  const legacyAdopted = planFile === INTEGRATION_PLAN && isAdoptedReceipt(receipt);
  const status = planApprovalStatus(receipt.repo, receipt.exclude, planFile, undefined, legacyAdopted);
  if (status.state === 'skipped') return status;
  return status.adopted && status.state !== 'approved' ? status : null;
}

function revisingIntegrationPlan(receipt: Receipt): boolean {
  const hash = receipt.context.planRevisionFor;
  if (!hash) return false;
  const approval = planApprovalStatus(receipt.repo, receipt.exclude, INTEGRATION_PLAN, undefined, isAdoptedReceipt(receipt));
  return approval.state === 'approved' && approval.hash === hash;
}

function differsFromPlan(key: keyof Choices, choices: Choices, planLog: PlanDecisionLog): boolean {
  const raw = planLog.settled[key];
  if (!raw) return false;
  const settled = planChoice(key, raw);
  return settled ? settled !== choices[key] : sanitizeOneLine(raw).trim().toLowerCase() !== names[choices[key]].toLowerCase();
}

function revisedChoices(receipt: Receipt, planLog: PlanDecisionLog): (keyof Choices)[] {
  const { choices } = receipt.context;
  if (!choices || !revisingIntegrationPlan(receipt)) return [];
  return CHOICE_KEYS.filter((key) => (key !== 'notificationPath' || savedDelivery(receipt.context)?.source === 'developer')
    && differsFromPlan(key, choices, planLog));
}

// Everything the developer confirmed in the Wizard, with where each value came from. Skill instructions stay in the skill.
function contextForAgent(receipt: Receipt, env: NodeJS.ProcessEnv): string {
  const { language, framework, choices: c } = receipt.context;
  const origin = (a: Answer) => (a.source === 'developer' ? 'corrected by the developer' : 'detected');
  const link = receipt.context.bankLink;
  const asksDelivery = Boolean(c) || programFor(receipt.program).asksChoices;
  const { planLog, delivery } = asksDelivery
    ? repoDelivery(receipt.repo, receipt.exclude, receipt.context)
    : { planLog: readPlanDecisionLog(receipt.repo, receipt.exclude), delivery: null };
  const plan = planLog.settled;
  const revised = revisedChoices(receipt, planLog);
  // A bank connection the plan settled supersedes the detected one, so the agent isn't told both.
  const detectedLinks = receipt.context.bankLinks?.length ? receipt.context.bankLinks : (link ? [link] : []);
  const describeLink = (b: { source: 'plaid' | 'quiltt'; processorTokens: boolean }) =>
    `${bankConnectionLabel(b)}${b.processorTokens ? ' with processor tokens' : ''}`;
  const bank = !detectedLinks.length || plan.bankConnection
    ? ''
    : detectedLinks.length > 1
      ? ` Bank connections already in the repo: ${detectedLinks.map(describeLink).join(' and ')} (detected; a Plan decision, not part of a migration).`
      : ` Bank connection already in the repo: ${describeLink(detectedLinks[0]!)} (detected; a Plan decision, not part of a migration).`;
  const context = `Repository context confirmed in the Straddle Wizard: language ${language.value} (${origin(language)}); framework ${framework.value} (${origin(framework)}).${bank}`;
  const migrate = migrationContext(receipt);
  const existing = existingStraddleContext(receipt, env);
  const detectedSdkChoice = Boolean(c && receipt.context.sdkSource === 'detected' && c.sdk !== 'not decided');
  const saved = c ? CHOICE_KEYS.filter((k) => {
    if (plan[k]) return false;
    if (k === 'sdk') return !detectedSdkChoice;
    if (k === 'notificationPath') return delivery?.source === 'developer';
    return true;
  }).map((k) => `${PLAN_LABELS[k]} ${k === 'notificationPath' && delivery?.value ? delivery.value : c[k]}`) : [];
  const sdkNote = c && !plan.sdk && detectedSdkChoice
    ? `SDK: ${c.sdk}, auto-detected from the repository; the developer didn't choose it.`
    : null;
  const deliveryNote = delivery ? deliveryContext(revised.includes('notificationPath')
    ? { ...delivery, conflicts: delivery.conflicts.filter((conflict) => conflict.kind !== 'plan') }
    : delivery) : null;
  const decided = (Object.keys(PLAN_LABELS) as (keyof typeof PLAN_LABELS)[])
    .filter((k) => plan[k] && (k === 'bankConnection' || (c && !revised.includes(k))))
    .map((k) => `${PLAN_LABELS[k]} ${plan[k]}`);
  return [
    context,
    ...existing ? [existing] : [],
    ...migrate ? [migrate] : [],
    ...saved.length ? [`Developer choices from the Straddle Wizard: ${saved.join('; ')}.`] : [],
    ...sdkNote ? [sdkNote] : [],
    ...deliveryNote ? [deliveryNote] : [],
    ...revised.length ? [`Revised choices (update ${INTEGRATION_PLAN} to match): ${revised.map((k) => `${PLAN_LABELS[k]} ${c![k]}`).join('; ')}.`] : [],
    ...decided.length ? [`Decided in ${INTEGRATION_PLAN}, which supersedes the Wizard's saved choices: ${decided.join('; ')}.`] : [],
  ].join(' ');
}

// Said to a reopened session, whose earlier previews and yeses are back in its context (wizard-program.md).
const REOPENED = "This session was reopened by the Straddle Wizard. Approvals given before this message don't count: show every Sandbox write preview again and ask; a plan approval counts only as recorded in the plan file.";
const RETRIED = 'This step is being retried after an earlier stop. Retrying is not permission to write: earlier conversational approvals do not count, every Sandbox write requires a fresh preview and explicit yes, and a plan approval counts only as recorded in the plan file with a matching hash.';

const READ_ONLY_AUDIT_GUIDANCE = `Read-only audit phase: run straddle-audit steps 1 to 5 only, write only \`${AUDIT_REPORT}\`, and do not edit application source files or open \`06-recover.md\`.`;

const EXISTING_SESSION_GUIDANCE = 'Use existing session: never assume inherited Wizard environment variables, PATH, or managed MCP. Check only the access this task needs; do not require CLI, local app env file, and hosted API MCP together for unrelated tasks. An OAuth-connected agent can complete supported account reads without a local key; never report OAuth as SDK access or re-ask MCP auth when already connected. Offer gitignored Sandbox env file setup only when the next step runs the app. Never ask for an API key in chat. Stop on conflicting hosts, environments, accounts, a Production key in Sandbox, denied access (403 or declined approval), or a revoked key (401), keep the draft or plan, and retry only the affected step after correction.';

function sessionReadiness(
  receipt: Receipt,
  env: NodeJS.ProcessEnv,
  opts: {
    readonly environment?: 'sandbox' | 'production';
    readonly sandbox?: SandboxSession;
    readonly managedMcp?: boolean;
  } = {},
): ReadinessSnapshot {
  const environment = opts.environment ?? 'sandbox';
  const session: ReadinessSession = receipt.mode === 'manual' || !receipt.client ? 'existing-session' : 'wizard-managed';
  const sourceEnv = session === 'wizard-managed' && environment === 'production' ? environmentEnv(env, environment) : env;
  const { credentials, access, accountScope, configMtime, unconfirmedLogin } = readinessSource(receipt.repo, sourceEnv, environment, opts.sandbox);
  const previous = receipt.context.readiness;
  return reconcileReadiness(previous, {
    session,
    environment,
    credentials,
    accountScope,
    access,
    client: receipt.client,
    configMtime,
    unconfirmedLogin,
    envWriteDecision: currentEnvWriteDecision(receipt),
    managedMcpAvailable: session === 'wizard-managed' ? Boolean(opts.managedMcp) : false,
    managedMcpConfigured: session === 'wizard-managed' ? Boolean(opts.managedMcp) : false,
  }).snapshot;
}

// The skills recognize a line beginning `Straddle Wizard program:` and walk the listed steps in this one session.
function programPrompt(
  run: readonly SkillName[],
  receipt: Receipt,
  env: NodeJS.ProcessEnv,
  reopened: boolean,
  hasPostReview = false,
  sandbox?: SandboxSession,
  testPlan?: ApprovedPlanFile,
  retried = false,
  readiness?: ReadinessSnapshot,
): string {
  const addGuidance = receipt.program === 'add' && receipt.context.addCapability
    ? [run[0] === 'straddle-plan'
      ? addPlanPrompt(receipt.context.addCapability, {
        env,
        usage: receipt.context.straddleUsage,
        hasPriorPlan: existsSync(join(receipt.repo, INTEGRATION_PLAN)),
      })
      : addBuildPrompt(receipt.context.addCapability, { hasPostReview, env })]
    : [];
  const sandboxVerified = readiness?.session === 'wizard-managed' && readiness.cliAuth === 'passed';
  const sandboxCheckNote = savedSandboxCheck(sandbox, readiness);
  return [
    `Straddle Wizard program: ${run.join(' → ')}. Start at ${run[0]}.`,
    "Run the listed steps in order in this one session: after each step's STRADDLE_HANDOFF, continue with the next listed step without waiting for the Wizard; stop and ask whenever a step needs the developer (plan approval, each Sandbox write).",
    ...(sandbox?.kind === 'plan' ? ['The developer chose Plan without credentials. Save the plan without making any Straddle API requests. Stop after Plan.'] : []),
    ...(sandbox && receipt.context.choices ? ['Use the confirmed integration type below without asking again, even if the CLI has no integration type. Direct means account. Ask only if it is undecided or conflicts with current evidence. Embed alone does not distinguish SaaS from Marketplace.'] : []),
    ...(sandbox && sandbox.kind !== 'plan' && readiness?.environment !== 'production' ? [
      'The developer selected Sandbox. Stop on any Setup blocker. Continue to Plan only if listed and Setup is complete. Never ask for a key in chat.',
      ...(sandboxVerified
        ? []
        : [sandboxCheckNote ?? `${sandbox.access ? `Wizard confirmed ${sandbox.access} access for a check only. ` : ''}The CLI connection is not verified. Skip optional Straddle API reads. Do not implement or make Sandbox writes.`]),
    ] : []),
    ...(run.includes('straddle-audit') ? [READ_ONLY_AUDIT_GUIDANCE] : []),
    ...addGuidance,
    ...(reopened ? [REOPENED] : []),
    ...(retried ? [RETRIED] : []),
    ...(readiness ? [formatReadinessHandoff(readiness)] : []),
    ...(readiness?.session === 'existing-session' ? [EXISTING_SESSION_GUIDANCE] : []),
    ...(receipt.mode !== 'manual' ? ['Straddle Wizard shows routine step progress in the terminal; keep chat focused on decisions, tradeoffs, and results instead of repeating routine status summaries.'] : []),
    ...(run.includes('straddle-test') ? [REQUIRED_RUNNING_APP_GUIDANCE, ...(testPlan ? [`The developer chose ${testPlan} as the approved plan for Test. Verify its required checks.`] : [])] : []),
    ...(receipt.program === 'add' && receipt.context.addCapability === 'webhooks' ? [] : [dashboardHandoffGuidance(run.includes('straddle-go-live') ? 'selected' : 'sandbox')]),
    contextForAgent(receipt, env),
  ].join('\n');
}

function savedSandboxCheck(sandbox: SandboxSession | undefined, readiness?: ReadinessSnapshot): string | null {
  if (readiness?.session === 'wizard-managed' && readiness.cliAuth === 'passed') return null;
  if (sandbox?.kind !== 'saved' && sandbox?.kind !== 'connected') return null;
  const found = sandbox.kind === 'saved' ? 'Wizard found a saved Straddle CLI login but did not verify it.' : `Wizard verified ${sandbox.access} access and saved the key for the Straddle CLI only.`;
  const hasManagedOrAppEnv = readiness?.apiMcp === 'managed-stdio-verified'
    || readiness?.apiMcp === 'managed-stdio-configured'
    || readiness?.appEnv === 'written'
    || readiness?.appEnv === 'already-set';
  return `${found} Before any request, confirm that the CLI uses saved Sandbox credentials, not a shell override, and targets https://sandbox.straddle.com. Stop on a mismatch.${hasManagedOrAppEnv ? '' : ' App and MCP credentials are separate.'}`;
}
function auditRemediationPrompt(selectedNumbers: readonly number[], receipt: Receipt, hasPostReview: boolean, env: NodeJS.ProcessEnv): string {
  const list = selectedNumbers.map((n) => `#${n}`).join(', ');
  return [
    'Straddle Wizard program: straddle-audit. Start at straddle-audit.',
    `Audit remediation phase: open \`steps/06-recover.md\` directly for the existing \`${AUDIT_REPORT}\`. Do not repeat steps 1 to 5 or regenerate finding numbers.`,
    `Developer-approved finding numbers to fix: ${list}. Fix ONLY these finding numbers and their tests.`,
    'After running repository tests, offer Sandbox verification where applicable (for example `straddle webhook fire` or `straddle sandbox seed`) with a full `--dry-run` preview and explicit developer approval before any Sandbox write.',
    `Update \`${AUDIT_REPORT}\` keeping finding \`#\` and \`Severity\` intact, recording each approved finding's status (\`resolved\` or \`remaining\`), test result, and Sandbox verification result.`,
    hasPostReview
      ? 'Straddle Wizard will run an isolated read-only payment review after your STRADDLE_HANDOFF; return control at the handoff without starting a second review.'
      : 'Return control at STRADDLE_HANDOFF and summarize what is resolved and what remains.',
    dashboardHandoffGuidance('sandbox'),
    contextForAgent(receipt, env),
  ].join('\n');
}

function printConfigurationError(io: Reporter, errors: string[], env: NodeJS.ProcessEnv, canRun: readonly SkillName[], stopsAt: SkillName): void {
  io.say(`Configuration error: ${errors.join('; ')}.`);
  const titles = canRun.map((s) => skillRoute(s).title).join(' and ');
  if (titles) io.say(`  ${titles} ${canRun.length === 1 ? 'sends' : 'send'} no Straddle request, so I'll start the session there and list only ${titles}.`);
  io.say(`  ${skillRoute(stopsAt).title} can send Straddle requests, and the skill refuses every one until this is fixed, so ${titles ? 'it won\'t start' : 'I won\'t start it'}: zero Straddle requests are sent.`);
  io.say('  Run `straddle auth login`, pipe a Sandbox key to `straddle auth set-token --stdin`, use a saved Straddle CLI login with the default config outside your project, or configure your shell:');
  io.say('    export STRADDLE_API_KEY="YOUR_SANDBOX_API_KEY"');
  io.say('    export STRADDLE_ENVIRONMENT=sandbox');
  if (env.STRADDLE_BASE_URL) io.say('    unset STRADDLE_BASE_URL                       # or set it to https://sandbox.straddle.com');
  if (env.STRADDLE_CONFIG) io.say('    unset STRADDLE_CONFIG                         # to use the default CLI login');
  io.say(`  Need a Sandbox key? Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`);
  io.say(`  Clear conflicting shell settings, then run \`${wizardCmd('resume', { env })}\` to continue without starting over.`);
  io.say();
}

interface ClientExit { code: number | null; signal: NodeJS.Signals | null; error: string | null }

export function claudeHook(eventsFile: string, repo: string, gate: string, protect: string[] = [], platform: NodeJS.Platform = process.platform) {
  return claudeCommandHook([process.execPath, HOOK_SCRIPT, '--events', eventsFile, '--repo', repo, '--gate', gate, ...protect], platform);
}

export function claudeStatusLine(argv: string[], platform: NodeJS.Platform = process.platform) {
  const command = shellCommand(argv, platform);
  // Unlike hooks, Claude can run the status line in either Git Bash or PowerShell, with no shell selector.
  return {
    type: 'command', padding: 0,
    command: platform === 'win32'
      ? `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(command, 'utf16le').toString('base64')}`
      : command,
  };
}

function runInteractive(command: Command, cwd: string, env: NodeJS.ProcessEnv, onChild?: (child: ChildProcess) => void): Promise<ClientExit> {
  // Resolve outside repo-local node_modules/.bin while keeping the developer's full env for project commands.
  const bin = resolveExecutable(command.bin, env, { cwd });
  if (!bin) return Promise.resolve({ code: null, signal: null, error: `spawn ${command.bin} ENOENT` });
  const { promise, resolve } = Promise.withResolvers<ClientExit>();
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  let child: ChildProcess;
  try {
    child = spawnInteractive(bin, command.args, cwd, command.env ? { ...env, ...command.env } : env);
  } catch (error) {
    return Promise.resolve({ code: null, signal: null, error: error instanceof Error ? error.message : String(error) });
  }
  active.clientRunning = true;
  onChild?.(child);
  process.on('SIGTERM', forward);
  process.on('SIGHUP', forward);
  const done = (exit: ClientExit) => {
    active.clientRunning = false;
    process.off('SIGTERM', forward);
    process.off('SIGHUP', forward);
    resolve(exit);
  };
  child.on('error', (error) => done({ code: null, signal: null, error: error.message }));
  child.on('exit', (code, signal) => done({ code, signal, error: null }));
  return promise;
}

interface Ready {
  bundle: Bundle;
  readinessDetails?: readonly string[];
  readinessSummary?: readonly (readonly [string, string])[];
  resolvedMcp?: ResolvedManagedMcp;
}

export interface PreparedClientMcp {
  mcp?: ManagedMcpServer;
  codexMcpConfig?: readonly string[];
  mcpPluginDir?: string;
  cleanupDir?: string;
}

function createManagedMcpRoot(parentDir: string): string {
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(parentDir, 'mcp-'));
}

function cleanupManagedMcpDir(dir: string | undefined): void {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch { /* Best-effort temp cleanup. */ }
}

export function usesManagedMcp(client: ClientName, mcpConfig: PreparedClientMcp): boolean {
  if (!mcpConfig.mcp || !supportsClientManagedMcp(client)) return false;
  if (client === 'omp') return Boolean(mcpConfig.mcpPluginDir);
  if (client === 'codex') return Boolean(mcpConfig.codexMcpConfig?.length);
  return true;
}

export function prepareClientMcp(
  client: ClientName,
  dir: string,
  env: NodeJS.ProcessEnv,
  bundlePath: string,
  mcp: ManagedMcpServer | undefined,
  io: Prompter,
  mcpRoot: () => string,
): PreparedClientMcp {
  if (!mcp || !supportsClientManagedMcp(client)) return {};
  if (client === 'codex') {
    const resolved = codexManagedMcp(dir, env, mcp);
    if (resolved.ok) return { mcp, codexMcpConfig: resolved.config };
    io.say(`${resolved.reason} Continuing with your own Codex MCP configuration.`);
    return {};
  }
  if (client === 'omp') {
    const root = mcpRoot();
    try {
      return { mcp, mcpPluginDir: writeManagedMcpPluginDir(root, 'omp', mcp, bundlePath), cleanupDir: root };
    } catch (error) {
      cleanupManagedMcpDir(root);
      throw error;
    }
  }
  return { mcp };
}

export async function launchSession(
  session: SessionRun,
  opts: JourneyOptions,
  bundle: Bundle,
  settingsPath: string,
  context: string,
  resume: string | null,
  mcp?: ManagedMcpServer,
  preparedMcp?: PreparedClientMcp,
) {
  const { repo, env } = opts;
  const client = session.client!;
  const environment = journeyEnvironment(opts);
  const sessionId = client === 'pi' || client === 'omp' ? resume ?? randomUUID() : null;
  const openCode = client === 'opencode' ? listOpenCodeSessions(env, repo) : null;
  const antigravity = client === 'antigravity' ? listAntigravityConversations(env) : null;
  const mcpConfig = preparedMcp ?? prepareClientMcp(
    client,
    repo,
    env,
    bundle.path,
    mcp,
    opts.io,
    () => createManagedMcpRoot(dirname(settingsPath)),
  );
  try {
    session.managedMcp = usesManagedMcp(client, mcpConfig);
    const command = launchCommand({
      client, skill: session.skills[0]!, repo, context, settingsPath, pluginDir: bundle.path,
      resume, sessionId, env,
      mcp: mcpConfig.mcp,
      codexMcpConfig: mcpConfig.codexMcpConfig,
      mcpPluginDir: mcpConfig.mcpPluginDir,
    });
    opts.workspace?.release();
    const childEnv = opts.sandbox || environment === 'production' || mcpConfig.mcp ? environmentEnv(env, environment) : env;
    const exit = await runInteractive(command, repo, sessionEnv(childEnv, bundledCli(), process.platform));
    if (!exit.error) {
      session.sessionId = openCode ? findOpenCodeSession(env, repo, resume, openCode)
        : antigravity ? findAntigravityConversation(env, resume, antigravity) : sessionId;
    }
    return exit;
  } finally {
    cleanupManagedMcpDir(mcpConfig.cleanupDir);
  }
}

function currentEnvWriteDecision(receipt: Receipt): EnvWriteDecision | undefined {
  const { envWriteDecision, readiness } = receipt.context;
  if (!envWriteDecision) return;
  const file = readiness?.appEnvFile;
  if (!file || discover(receipt.repo, receipt.exclude).envFile !== file) return;
  if (envWriteDecision !== 'skipped' && !lstatSync(join(receipt.repo, file), { throwIfNoEntry: false })?.isFile()) return;
  return envWriteDecision;
}

async function maybeWriteSandboxEnv(
  io: Prompter,
  receipt: Receipt,
  run: readonly SkillName[],
  opts: JourneyOptions,
): Promise<void> {
  if (journeyEnvironment(opts) !== 'sandbox') return;
  if (!run.includes('straddle-integrate') && !run.includes('straddle-test')) return;
  if (opts.sandbox?.kind !== 'saved' && opts.sandbox?.kind !== 'connected') return;
  if (!io.isInteractive || opts.yes || opts.noInput || isCiEnv(opts.env)) return;
  if (currentEnvWriteDecision(receipt)) return;
  const envFile = discover(receipt.repo, receipt.exclude).envFile;
  if (!envFile) return;

  const recordDecision = (decision: EnvWriteDecision) => {
    receipt.context.envWriteDecision = decision;
    if (receipt.context.readiness) {
      receipt.context.readiness = { ...receipt.context.readiness, appEnv: appEnvFromDecision(decision), appEnvFile: envFile };
    }
    saveReceipt(receipt);
  };
  const write = await io.choose(`Write Sandbox credentials to ${envFile}?`, [
    { label: 'Write STRADDLE_API_KEY and STRADDLE_ENVIRONMENT=sandbox', value: true },
    { label: 'Skip (leave the repo unchanged)', value: false },
  ], 1);
  io.say();
  if (!write) {
    recordDecision('skipped');
    io.say(`Skipped writing ${envFile}. Your repository was not changed.`);
    io.say();
    return;
  }
  const result = writeSandboxEnv(receipt.repo, join(receipt.repo, envFile), opts.env, process.platform, journeyEnvironment(opts));
  if (result.kind === 'written') {
    recordDecision('written');
    io.say(`Wrote Sandbox credentials to ${envFile} (STRADDLE_ENVIRONMENT, STRADDLE_API_KEY).`);
    io.say();
  } else if (result.kind === 'already_set') {
    recordDecision('already_set');
    io.say(`${envFile} already has your Sandbox credentials. No changes made.`);
    io.say();
  } else {
    io.say(`Could not write ${envFile}: ${redact(result.reason)}`);
    io.say();
  }
}

export interface OneShotAgent { readonly client: ClientName | null; readonly mode: Mode }
export type OneShotResult =
  | { readonly kind: 'exited'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'handed-off'; readonly done: boolean };

export function oneShotExitCode(result: OneShotResult): number {
  if (result.kind === 'failed') return 1;
  if (result.kind !== 'exited') return 0;
  if (result.signal) return 128 + (osConstants.signals[result.signal] ?? 0);
  return result.code ?? 1;
}

const GIT_REDIRECTS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']);

export function agentRunning(): boolean {
  return active.clientRunning;
}

export async function prepareOneShot(opts: JourneyOptions, bundle: Bundle, skill: SkillName): Promise<OneShotAgent | number> {
  const { io } = opts;
  const inspect = createClientInspector(opts.env, bundle, opts.workspace?.checked);
  const slot: Pick<Receipt, 'program' | 'client' | 'mode'> = {
    program: `skill:${skill}`, client: null, mode: opts.mode === 'manual' && !opts.client ? 'manual' : null,
  };
  const stopped = await chooseHandoff(slot, opts, bundle, inspect);
  if (stopped) return stopped.kind === 'blocked' ? 1 : 130;
  if (!slot.client || slot.mode === 'manual') return { client: slot.client, mode: 'manual' };
  const name = slot.client;
  const existing = { label: 'Use an existing session instead', value: 'switch' as const };
  const stop = { label: 'Stop', value: 'stop' as const };
  const result = await checkClient(opts, inspect, name, bundle, { manual: false, switchOption: existing, stopOption: stop });
  if (result.kind === 'ready') return { client: name, mode: 'auto' };
  if (result.kind === 'switch') return { client: null, mode: 'manual' };
  if (result.kind === 'stopped') return 1;
  if (result.kind === 'cancelled') return 130;
  if (result.kind === 'missing') io.say(`${result.label} isn't installed or isn't on your PATH.`);
  const picked = await io.choose('Next', [existing, stop], 0);
  io.say();
  return picked === 'switch' ? { client: null, mode: 'manual' } : picked === null ? 130 : 1;
}

export async function requireSandbox(opts: JourneyOptions, skill: SkillName, task: string, rerun: string): Promise<JourneyOptions | number> {
  const prepared = await prepareSandbox(opts, [skill], false);
  if (typeof prepared === 'number') return prepared;
  if (prepared.sandbox?.kind === 'saved' || prepared.sandbox?.kind === 'connected') return prepared;
  const { errors } = straddleConfiguration(prepared.env);
  if (!errors.length) return prepared;
  const { io } = opts;
  io.say(`${task} needs Sandbox credentials first: ${errors.join('; ')}. Nothing was created or sent.`);
  io.say('  Run `straddle auth login`, pipe a Sandbox key to `straddle auth set-token --stdin`, use a saved Straddle CLI login, or set these in your shell:');
  io.say('    export STRADDLE_API_KEY="YOUR_SANDBOX_API_KEY"');
  io.say('    export STRADDLE_ENVIRONMENT=sandbox');
  io.say(`  Need a Sandbox key? Dashboard API keys: ${dashboardApiKeysGuidance('sandbox')}`);
  io.say(`  Then run \`${rerun}\` again.`);
  return 1;
}

export async function runOneShot(opts: JourneyOptions, agent: OneShotAgent, bundle: Bundle, dir: string, task: string): Promise<OneShotResult> {
  const { io, env } = opts;
  const cli = bundledCli();
  const check = savedSandboxCheck(opts.sandbox);
  const prompt = check ? `${task}\n${check}` : task;
  if (agent.mode === 'manual' || !agent.client) {
    const { steps } = oneShotHandoff({
      client: agent.client, dir, prompt, cliDir: cli.kind === 'bundled' ? cli.dir : null, platform: process.platform, env,
      sandbox: opts.sandbox?.kind === 'saved' || opts.sandbox?.kind === 'connected',
    });
    io.say(io.bold(agent.client ? `Use ${CLIENT_LABEL[agent.client]} yourself` : 'Use your coding agent'));
    steps.slice(0, 2).forEach((step, i) => io.say(`  ${i + 1}. ${step}`));
    for (const line of prompt.split('\n')) io.say(`       ${line}`);
    steps.slice(2).forEach((step, i) => io.say(`  ${i + 3}. ${step}`));
    io.say();
    const done = await io.choose('When your agent finishes', [{ label: "I'm done", value: true }, { label: 'Keep for later', value: false }], 0, false);
    io.say();
    return { kind: 'handed-off', done: done === true };
  }
  const label = CLIENT_LABEL[agent.client];
  io.say(`${label} opens in ${dir}. To stop, exit ${label} (${EXIT_HINT[agent.client]}).`);
  io.say();
  const environment = journeyEnvironment(opts);
  const sessionId = agent.client === 'pi' || agent.client === 'omp' ? randomUUID() : null;
  let mcpConfig: PreparedClientMcp | undefined;
  try {
    mcpConfig = prepareClientMcp(
      agent.client,
      dir,
      env,
      bundle.path,
      resolveManagedMcp(dir, env, environment, opts.sandbox),
      io,
      () => mkdtempSync(join(tmpdir(), 'straddle-wizard-mcp-')),
    );
    const command = agentCommand({
      client: agent.client, repo: dir, pluginDir: bundle.path, resume: null, sessionId, env,
      mcp: mcpConfig.mcp,
      codexMcpConfig: mcpConfig.codexMcpConfig,
      mcpPluginDir: mcpConfig.mcpPluginDir,
    }, prompt);
    opts.workspace?.release();
    const baseEnv = opts.sandbox || environment === 'production' || mcpConfig.mcp ? environmentEnv(env, environment) : env;
    const childEnv = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !GIT_REDIRECTS.has(key.toUpperCase())));
    const exit = await runInteractive(command, dir, sessionEnv(childEnv, cli, process.platform));
    return exit.error ? { kind: 'failed', error: exit.error } : { kind: 'exited', code: exit.code, signal: exit.signal };
  } finally {
    cleanupManagedMcpDir(mcpConfig?.cleanupDir);
  }
}

// `Setup, Plan and Integrate`.
const titleList = (titles: readonly string[]) => titles.length > 1 ? `${titles.slice(0, -1).join(', ')} and ${titles.at(-1)}` : titles[0] ?? '';

function setupBlocked(run: readonly SkillName[], items: readonly StepProgress[]) {
  return run[0] === 'straddle-setup' && /^Status: blocked/i.test(items[0]?.record?.detail ?? '');
}
const SETUP_BLOCKED = 'Setup blocked. Fix the checks in straddle-setup.md and reopen the saved draft.';

// The steps one session runs from `start`: `start`, every unfinished step after it, and every step from `reviseFrom`
// onward when revising an approved plan. When the configuration isn't ready, the session ends before the first step
// that can send Straddle requests. Only an explicit Plan without credentials choice defers Setup.
function sessionSteps(receipt: Receipt, items: readonly StepProgress[], start: SkillName, config: StraddleConfiguration, sandbox?: SandboxSession, reviseFrom?: SkillName) {
  let run = pendingSkillsFor(items, reviseFrom, start);
  if (sandbox?.kind === 'plan') run = run.filter((s) => s === 'straddle-plan');
  if (sandbox?.kind === 'setup') run = run.filter((s) => s === 'straddle-setup' || s === 'straddle-plan');
  if (!run.length) return null;
  const firstRequest = run.findIndex((s) => skillRoute(s).sendsStraddleRequests);
  const sends = config.errors.length ? firstRequest : -1;
  const planBlock = firstRequest < 0 ? null : planBlockForRequests(receipt, run[firstRequest]!);
  const firstReqs = skillRequiresFor(run[0]!, receipt.program);
  const missing = firstReqs.length && !firstReqs.some((f) => existsSync(join(receipt.repo, f))) ? firstReqs : null;
  const runnable = receipt.program === 'add' && run[0] === 'straddle-plan'
    ? ['straddle-plan' as SkillName]
    : firstRequest > 0 && (planBlock || sends > 0) ? run.slice(0, firstRequest) : run;
  return { run, sends, missing, runnable, blockedPlan: firstRequest === 0 ? planBlock : null };
}

// The payment review (skills wizard-program.md, Payment review) applies to a program that writes code (Integrate or
// Migrate) and reaches Go Live, with a bundle that carries the review: in Auto with Claude Code or Codex, and in Manual
// with Claude Code, whose printed review command carries the Wizard's hooks so its transcript is known. A Manual Codex
// review has no such binding yet (a rollout can't be tied to the printed command), so there, in Cursor, and anywhere
// else the program runs as it did, and Go Live itself warns that no current review ran. The review never blocks.
function reviewApplies(receipt: Receipt, skills: readonly SkillName[], bundle: Bundle): boolean {
  return postReviewSupport(receipt, bundle).supported && skills.includes('straddle-go-live') && (skills.includes('straddle-integrate') || skills.includes('straddle-migrate'));
}

const reviewExcludes = (exclude: readonly string[]) => exclude.includes(PR_SUMMARY_FILE) ? exclude : [...exclude, PR_SUMMARY_FILE];

function recordBaseline(io: Prompter, receipt: Receipt, skills: readonly SkillName[], bundle: Bundle, env: NodeJS.ProcessEnv): void {
  if (!hasReview(bundle) || !skills.includes('straddle-go-live') || !(skills.includes('straddle-integrate') || skills.includes('straddle-migrate'))) return;
  const result = ensureBaseline(receipt.repo, receipt.runId, bundle, env, reviewExcludes(receipt.exclude), receipt.sessions.length === 0);
  if (result.ok && result.created) io.say(`  I recorded this repo's starting state (${runRef(receipt.runId)}) for ${reviewApplies(receipt, skills, bundle) ? 'the payment review after Test' : "Go Live's payment review row; no review runs in this client"}.`);
  else if (!result.ok) io.say(`  The payment review can't scope this repo: ${result.reason}. Go Live will list that as a warning.`);
}

function reviewCurrent(receipt: Receipt, bundle: Bundle, env: NodeJS.ProcessEnv, planFile: string = INTEGRATION_PLAN): boolean {
  const baseline = currentBaseline(receipt.repo, receipt.runId, env);
  const report = readRepoFile(receipt.repo, REVIEW_REPORT, receipt.exclude);
  const plan = readRepoFile(receipt.repo, planFile, receipt.exclude);
  if (!baseline || report.kind !== 'read' || plan.kind !== 'read') return false;
  const now = codeHash(receipt.repo, bundle, baseline.snapshot, env, reviewExcludes(receipt.exclude));
  const status = header(report.text, 'Status');
  return now.ok && (status === 'clean' || status === 'findings') && header(report.text, 'Code hash') === now.hash && header(report.text, 'Plan hash') === approvalHash(plan.text);
}

function postReviewSupport(receipt: Receipt, bundle: Bundle): { supported: true } | { supported: false; reason: string } {
  if (!hasReview(bundle)) {
    return { supported: false, reason: `the selected Straddle skills bundle does not include ${REVIEW_SKILL}` };
  }
  const client = receipt.client;
  const label = client ? CLIENT_LABEL[client] : 'your coding agent';
  const manual = receipt.mode === 'manual';
  const canReviewClient = manual ? client === 'claude' : isReviewClientName(client);
  if (!canReviewClient) {
    return {
      supported: false,
      reason: manual
        ? `in-session payment review runs in Manual Claude Code, not Manual ${label}`
        : `payment review runs in Claude Code or Codex, not ${label}`,
    };
  }
  return { supported: true };
}

function recordAddBaseline(io: Prompter, receipt: Receipt, bundle: Bundle, env: NodeJS.ProcessEnv, start: SkillName): { ready: boolean; skipReason: string | null } {
  const support = postReviewSupport(receipt, bundle);
  if (!support.supported) return { ready: false, skipReason: support.reason };
  const firstBuildSession = start === 'straddle-integrate' && !receipt.sessions.some((s) => s.skills.includes('straddle-integrate') || s.skills.includes('straddle-test'));
  const result = ensureBaseline(receipt.repo, receipt.runId, bundle, env, reviewExcludes(receipt.exclude), firstBuildSession);
  if (result.ok) {
    if (result.created) io.say(`  Recorded pre-implementation baseline (${runRef(receipt.runId)}) so payment review scopes only the additive diff.`);
    return { ready: true, skipReason: null };
  }
  io.say(`  The payment review can't scope this repo (${sanitizeOneLine(result.reason)}); Integrate and Test will still run, and payment review will be skipped.`);
  return { ready: false, skipReason: result.reason };
}

async function finalizeAddPhase2(
  io: Prompter,
  receipt: Receipt,
  ready: Ready,
  opts: JourneyOptions,
  baselineSkipReason: string | null,
): Promise<void> {
  const reviewCommand = wizardCmd('review --base <ref>', opts);
  const cap = receipt.context.addCapability!;
  const spec = ADD_CAPABILITY_SPECS[cap];
  const support = postReviewSupport(receipt, ready.bundle);
  const hasBase = currentBaseline(receipt.repo, receipt.runId, opts.env) !== null;
  if (!support.supported || !hasBase) {
    const why = !support.supported ? support.reason : (baselineSkipReason ?? 'no Git baseline was recorded for this run');
    io.say(`  Payment review skipped (${sanitizeOneLine(why)}). Commit your changes and run \`${reviewCommand}\` to review the additive diff.`);
    finish(receipt, 'completed', `added ${spec.slug} and tested in Sandbox`, { env: opts.env });
    return;
  }
  if (reviewCurrent(receipt, ready.bundle, opts.env, ADD_PLAN)) {
    finish(receipt, 'completed', `added ${spec.slug}; payment review is already current`, { env: opts.env });
    return;
  }
  const review = await runReview(io, receipt, ready, opts, {
    planFile: ADD_PLAN,
    completedLabel: 'Test',
    intro: `${spec.label} implementation and Sandbox testing are done.`,
    stopLabel: 'Skip payment review',
    autoStart: true,
  });
  if (!review.ok && review.stopped === 'skipped') {
    io.say(`  Payment review skipped (${sanitizeOneLine(review.reason)}). Commit your changes and run \`${reviewCommand}\` to review the additive diff.`);
    finish(receipt, 'completed', `added ${spec.slug}; payment review skipped`, { env: opts.env });
  } else if (!review.ok && review.stopped) {
    io.say(`  Payment review cancelled (${sanitizeOneLine(review.reason)}; your additive changes stay in place). Commit your changes and run \`${reviewCommand}\` to review the additive diff.`);
    finish(receipt, 'aborted', review.reason, { keepReviewBaseline: true, env: opts.env });
  } else if (!review.ok) {
    io.say(`  Payment review incomplete (${sanitizeOneLine(review.reason)}). It's advisory; commit your changes and run \`${reviewCommand}\` to retry.`);
    finish(receipt, 'completed', `added ${spec.slug}; payment review incomplete`, { env: opts.env });
  } else {
    finish(receipt, 'completed', `added ${spec.slug}; payment review: ${review.statusLine}`, { env: opts.env });
  }
}

function finishUnapprovedAddPlan(io: Prompter, receipt: Receipt, status: PlanApprovalStatus): void {
  const detail = sanitizeOneLine(status.detail);
  io.say(`  ${ADD_PLAN} is not approved (${detail}). Integrate and Test will not run until ${ADD_PLAN} is approved with a matching SHA-256 hash.`);
  if (status.state === 'unapproved') {
    finish(receipt, 'ready', `awaiting approval of ${ADD_PLAN}`);
  } else {
    finish(receipt, 'blocked', `${ADD_PLAN} not approved: ${detail}`);
  }
}

interface RunReviewOptions {
  allowNoPlan?: boolean;
  planFile?: string;
  completedLabel?: string;
  intro?: string;
  stopLabel?: string;
  autoStart?: boolean;
}

function printRunStatus(io: Prompter, lines: readonly string[]): void {
  for (const line of lines) io.say(`  ${line}`);
}

function postSessionRunStatus(opts: {
  items: readonly StepProgress[];
  start: SkillName;
  state: RunState;
  stateReason: string;
  ended: string;
  willPromptFallback: boolean;
  finishOffered: boolean;
  prefix: string;
}): string[] {
  const currentAction = opts.state === 'completed'
    ? 'All steps complete'
    : opts.willPromptFallback
      ? `Session ended (${opts.ended})`
      : opts.state === 'aborted'
        ? `Session stopped (${opts.stateReason})`
        : opts.state === 'blocked'
          ? `Stopped (${opts.stateReason})`
          : `Paused (${opts.stateReason})`;
  const waitingForUser = opts.willPromptFallback || opts.state !== 'completed';
  const waitingDetail = opts.willPromptFallback
    ? 'choose whether to switch to an existing session or stop and resume later'
    : opts.state === 'completed'
      ? 'run complete; review the report below'
      : opts.state === 'ready' && opts.finishOffered
        ? 'choose below whether to finish now or resume at Go Live later'
        : opts.state === 'ready'
          ? `run \`${opts.prefix} resume\` when ready to continue`
          : `review the details below and run \`${opts.prefix} resume\` when ready`;
  return formatProgramRunStatus({
    items: opts.items,
    start: opts.start,
    currentAction,
    waitingForUser,
    waitingDetail,
  });
}

type RunReviewResult =
  | { ok: true; status: ReviewStatus; statusLine: string }
  | { ok: false; reason: string; stopped?: 'skipped' | 'stopped' };

// The fresh, read-only review session after Test (or after opt-in audit remediation). It writes nothing; the Wizard
// saves the report it prints, only when the printed block passes the contract's checks and the code hash before the
// review, after it and in the report match. A cancelled review saves nothing, and an earlier report stays as it was.
async function runReview(io: Prompter, receipt: Receipt, ready: Ready, opts: JourneyOptions, reviewOpts: RunReviewOptions = {}): Promise<RunReviewResult> {
  const { repo } = receipt;
  const client = receipt.client!;
  const label = CLIENT_LABEL[client];
  const baseline = currentBaseline(repo, receipt.runId, opts.env);
  if (!baseline) return { ok: false, reason: "this run has no baseline from its first session, so the review can't tell its changes apart" };
  const manual = receipt.mode === 'manual';
  if (!manual) {
    receipt.state = 'running';
    receipt.stateReason = `preparing payment review in ${label}`;
  }
  saveReceipt(receipt);
  const runDir = join(repo, WIZARD_DIR, 'runs', receipt.runId);
  mkdirSync(runDir, { recursive: true });
  const scope = `${WIZARD_DIR}/runs/${receipt.runId}/review-scope`;
  const targetPlanFile = reviewOpts.planFile ?? INTEGRATION_PLAN;
  const planFile = readRepoFile(repo, targetPlanFile, receipt.exclude);
  if (reviewOpts.allowNoPlan && planFile.kind === 'skipped') {
    return { ok: false, reason: `cannot read ${targetPlanFile}: ${planFile.reason}` };
  }
  const expectedPlanHash = planFile.kind === 'read' ? approvalHash(planFile.text) : 'none';
  const before = writeReviewScope(repo, ready.bundle, baseline.snapshot, expectedPlanHash, opts.env, reviewExcludes(receipt.exclude), join(repo, scope));
  if (!before.ok) return { ok: false, reason: before.reason };
  const eventsFile = eventsPath(repo);
  const settingsPath = join(runDir, `review-${receipt.sessions.length + 1}.settings.json`);
  const mcp = client === 'codex' ? codexMcpOff(repo, opts.env) : { ok: true as const, config: [] };
  if (!mcp.ok) return { ok: false, reason: mcp.reason };
  const command = reviewCommand({ client, repo, settingsPath, pluginDir: ready.bundle.path, line: `${REVIEW_LINE}\n${REVIEW_SCOPE_LINE}${scope}`, codexConfig: mcp.config });
  if (!command) return { ok: false, reason: `the payment review runs in Claude Code or Codex, not ${label}` };
  const intro = reviewOpts.intro ?? 'Test is done.';
  const completedLabel = reviewOpts.completedLabel ?? 'Test';
  const stopLabel = reviewOpts.stopLabel ?? `Stop here (resume later with \`${wizardCommandPrefix(opts)} resume\`)`;
  const hook = claudeHook(eventsFile, repo, '');
  const writeSettings = () => { if (client === 'claude') writeFileSync(settingsPath, JSON.stringify(reviewSettings({ SessionStart: [{ hooks: hook }], SessionEnd: [{ hooks: hook }], Stop: [{ hooks: hook }], PostToolUse: [{ hooks: hook }] }), null, 2)); };
  const session: SessionRun = { client, sessionId: null, skills: [], role: 'review', startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [], checklist: [] };
  io.say(io.bold(`Payment review in ${label}`));
  let exit: ClientExit = { code: 0, signal: null, error: null };
  let rollout: Rollout | undefined;
  let cancelled = false;
  if (manual) {
    // Manual: the developer starts the reviewer, a new session with this review's own read-only settings file. Only
    // that file carries the Wizard's hooks, so the session that started from it after this point is the review's.
    writeSettings();
    const terminal = process.platform === 'win32' ? 'a new PowerShell window' : 'a new terminal';
    io.say(`  ${intro} Run this in ${terminal} in ${sanitizeOneLine(repo)}. It starts a new ${label} session, not your earlier one, that reviews the code this run changed. It can't edit files, reach the network or change your settings, and it prints a report I save to ${REVIEW_REPORT}:`);
    io.say(sanitize(`    ${displayCommand(command)}`));
    io.say('  Come back here when it ends.');
    receipt.sessions.push(session);
    saveReceipt(receipt);
    printRunStatus(io, formatRunStatus({
      completed: [completedLabel],
      current: `Waiting for read-only payment review in ${label}`,
      waitingForUser: true,
      waitingDetail: `run the command above in ${label}, then choose when you return`,
    }));
    const back = await io.choose('Next', [{ label: "I'm back: read the review", value: true }, { label: stopLabel, value: false }], 0);
    io.say();
    if (back === false) return { ok: false, reason: 'you skipped the payment review', stopped: 'skipped' };
    if (!back) return { ok: false, reason: 'you stopped before the payment review', stopped: 'stopped' };
  } else {
    io.say(`  ${intro} ${label} opens once more, in a fresh read-only session, to review the code this run changed. It can't edit files, reach the network or change your settings; I save the report it prints to ${REVIEW_REPORT}.`);
    io.say("  Press Ctrl-C once to cancel it. Your original session and the run's starting state stay as they are.");
    if (!reviewOpts.autoStart) {
      printRunStatus(io, formatRunStatus({
        completed: [completedLabel],
        current: `Ready to start read-only payment review in ${label}`,
        waitingForUser: true,
        waitingDetail: 'choose whether to start the payment review or stop here',
      }));
      const go = await io.choose('Next', [{ label: 'Start the payment review', value: true }, { label: stopLabel, value: false }], 0);
      io.say();
      if (!go) return { ok: false, reason: 'you stopped before the payment review', stopped: 'stopped' };
    }
    writeSettings();
    session.startedAt = new Date().toISOString();
    receipt.sessions.push(session);
    receipt.state = 'running';
    receipt.stateReason = `payment review running in ${label}`;
    saveReceipt(receipt);
    if (!opts.workspace) {
      printRunStatus(io, formatRunStatus({
        completed: [completedLabel],
        current: `Running read-only payment review in ${label}`,
        waitingForUser: false,
        waitingDetail: `handing control to ${label} (read-only)`,
      }));
    }
    const follower = client === 'codex' ? followCodex(opts.env, repo, eventsFile, Date.now() - 1000, null) : null;
    active.reviewing = true;
    active.reviewCancelled = false;
    opts.workspace?.release();
    exit = await runInteractive(command, repo, opts.env, (child) => { active.reviewer = child; });
    rollout = follower?.stop();
    active.reviewer = null;
    cancelled = active.reviewCancelled;
    active.reviewing = false;
  }
  session.endedAt = new Date().toISOString();
  session.exit = { code: exit.code, signal: exit.signal };
  const events = readObservedEvents(eventsFile).events.filter((e) => e.at >= session.startedAt);
  const started = events.findLast((e) => e.kind === 'session-start' && e.session);
  session.sessionId = rollout?.session ?? (started?.kind === 'session-start' ? started.session ?? null : null);
  saveReceipt(receipt);
  if (manual && !started) return { ok: false, reason: 'no review session started from the printed command' };
  if (cancelled) return { ok: false, reason: 'you cancelled the payment review', stopped: 'stopped' };
  if (exit.error) return { ok: false, reason: `${label} couldn't start: ${exit.error}` };
  const transcripts = [...new Set(events.flatMap((e) => (e.kind === 'session-start' && e.transcript ? [e.transcript] : [])))];
  const report = parseReport(rollout?.text ?? transcripts.flatMap((path) => transcriptAssistantMessages(path)));
  if (!report.ok) return { ok: false, reason: report.reason };
  const after = codeHash(repo, ready.bundle, baseline.snapshot, opts.env, reviewExcludes(receipt.exclude));
  if (!after.ok || after.hash !== before.hash) return { ok: false, reason: 'the code changed while the payment review ran' };
  if (report.codeHash !== null ? report.codeHash !== before.hash : report.status !== 'incomplete') return { ok: false, reason: "the report's Code hash isn't the code's" };
  // The same plan binding Go Live and a saved report need: a review of another plan never counts.
  // Audit remediation on an existing repo without a plan binds to `planHash: 'none'` while still checking codeHash.
  const planAfter = readRepoFile(repo, targetPlanFile, receipt.exclude);
  if (report.status !== 'incomplete') {
    if (reviewOpts.allowNoPlan) {
      if (planAfter.kind === 'skipped') return { ok: false, reason: `cannot verify ${targetPlanFile}: ${planAfter.reason}` };
      const actualPlanHash = planAfter.kind === 'read' ? approvalHash(planAfter.text) : 'none';
      if (actualPlanHash !== expectedPlanHash || report.planHash !== actualPlanHash) {
        return { ok: false, reason: "the report's Plan hash isn't the current plan's" };
      }
    } else if (planAfter.kind !== 'read' || report.planHash !== approvalHash(planAfter.text)) {
      return { ok: false, reason: "the report's Plan hash isn't the current plan's" };
    }
  }
  const saved = saveReport(repo, report.payload);
  if (!saved.ok) return { ok: false, reason: saved.reason };
  io.say(`  Payment review: ${sanitizeOneLine(report.statusLine)}. I saved it to ${REVIEW_REPORT}.`);
  return report.status === 'incomplete'
    ? { ok: false, reason: `the review reported ${report.statusLine}` }
    : { ok: true, status: report.status, statusLine: report.statusLine };
}

function formatAuditFindingLine(finding: AuditFinding): string {
  const loc = finding.fileLine ? ` ${sanitizeOneLine(finding.fileLine)}` : '';
  const desc = finding.finding ? `: ${sanitizeOneLine(finding.finding)}` : '';
  return `#${finding.number} [${formatSeverityLabel(finding.severity)}]${loc}${desc}`;
}

async function printActionableFindings(io: Prompter, report: ParsedAuditReport, actionable: AuditFinding[]): Promise<void> {
  const title = `Actionable Critical and High findings (${AUDIT_REPORT})`;
  await sayReport(io, auditFindingsScrollbackDocument({ ...report, findings: actionable }, title), () => {
    io.say(io.bold(title));
    for (const f of actionable) io.say(`  ${formatAuditFindingLine(f)}`);
  });
  io.say();
}

function remediationNote({ reportChanged, selectedStillOpen }: AuditRemediationDiff): string | undefined {
  if (!reportChanged) return `Note: ${AUDIT_REPORT} was not updated during remediation, so open findings remain listed as remaining.`;
  if (selectedStillOpen.length) return `Selected findings still open: ${selectedStillOpen.map((f) => `#${f.number}`).join(', ')}.`;
  return undefined;
}

async function printAuditRemediationSummary(
  io: Prompter,
  selectedNumbers: readonly number[],
  diff: AuditRemediationDiff,
  reviewOutcome: string,
): Promise<void> {
  const { resolved, previouslyResolved, remaining, reportStatus } = diff;
  const selected = ['Selected', selectedNumbers.map((n) => `#${n}`).join(', ')] as const;
  const earlier = previouslyResolved.length ? [['Earlier resolved', `${previouslyResolved.length}`] as const] : [];
  const review = ['Payment review', sanitizeOneLine(reviewOutcome)] as const;
  const note = remediationNote(diff);
  const doc = auditFindingsScrollbackDocument(
    { status: reportStatus, hasFindingsSection: true, findings: [...resolved, ...remaining] }, 'Audit remediation summary',
  );
  await sayReport(io, {
    ...doc,
    sections: [
      { kind: 'key-values', rows: [selected, ...earlier, review] },
      ...doc.sections,
      { kind: 'bullets', items: note ? [note] : [], tone: 'warning' },
    ],
  }, () => {
    io.say(io.bold(doc.title));
    row(io, ...selected);
    row(io, 'Resolved', `${resolved.length || 'none'}`);
    for (const f of resolved) io.say(`    ${formatAuditFindingLine(f)}`);
    for (const [label, value] of earlier) row(io, label, value);
    row(io, 'Remaining', `${remaining.length || 'none'}`);
    for (const f of remaining) io.say(`    ${formatAuditFindingLine(f)}`);
    if (note) io.say(`  ${note}`);
    row(io, ...review);
  });
  io.say();
}

async function maybeOfferAuditRemediation(
  io: Prompter,
  receipt: Receipt,
  steps: Steps,
  ready: Ready,
  opts: JourneyOptions,
): Promise<void> {
  const skills = steps.map((s) => s.skill);
  const isAuditRun = receipt.program === 'audit' || skills.includes('straddle-audit');
  if (!isAuditRun || receipt.state !== 'completed') return;
  if (!opts.fix && !io.isInteractive) return;

  const { repo } = receipt;
  const beforeFile = readRepoFile(repo, AUDIT_REPORT, receipt.exclude);
  if (beforeFile.kind !== 'read') {
    if (opts.fix) {
      io.say(beforeFile.kind === 'absent'
        ? `  Skipping remediation: ${AUDIT_REPORT} was not written.`
        : `  Skipping remediation: ${AUDIT_REPORT} could not be opened (${sanitizeOneLine(beforeFile.reason)}).`);
      io.say();
    }
    return;
  }
  const beforeReport = parseAuditReport(beforeFile.text);
  const actionable = actionableAuditFindings(beforeReport.findings);
  if (!actionable.length) {
    if (opts.fix) {
      io.say(`  No open Critical or High findings in ${AUDIT_REPORT}; staying read-only.`);
      io.say();
    }
    return;
  }

  await printActionableFindings(io, beforeReport, actionable);

  const allLabel = actionable.map((f) => `#${f.number}`).join(', ');
  auditFollowUp = true;
  const pick = await io.choose(`Remediate findings from ${AUDIT_REPORT}?`, [
    { label: `Fix all Critical/High findings (${allLabel})`, value: 'all' as const },
    { label: 'Select specific finding numbers', value: 'select' as const },
    { label: 'Skip (stay read-only)', value: 'skip' as const },
  ], opts.fix ? 0 : 2, opts.fix && receipt.mode === 'auto' ? 'all' : undefined);
  io.say();
  if (!pick || pick === 'skip') {
    io.say('  Keeping the audit read-only; no code changes were made.');
    io.say();
    return;
  }

  const gated = await gateProduction({ ...opts, fix: true }, ['straddle-audit'], 'Audit remediation');
  if (typeof gated === 'number') {
    io.say('  Keeping the audit read-only; no code changes were made.');
    return;
  }
  opts = gated;

  let selectedNumbers: number[];
  if (pick === 'all') {
    selectedNumbers = actionable.map((f) => f.number);
  } else {
    const available = actionable.map((f) => f.number);
    let chosen: number[] | null = null;
    for (; ;) {
      const raw = await io.ask(`Finding numbers to fix (available: ${available.join(', ')}; e.g. 1, 3 or all; leave blank to skip): `);
      if (!raw) break;
      const parsed = parseFindingSelection(raw, available);
      if (parsed.ok) {
        chosen = parsed.numbers;
        break;
      }
      io.say(`  ${sanitizeOneLine(parsed.reason)}`);
    }
    io.say();
    if (!chosen) {
      io.say('  Keeping the audit read-only; no code changes were made.');
      io.say();
      return;
    }
    selectedNumbers = chosen;
  }

  const client = receipt.client;
  const label = client ? CLIENT_LABEL[client] : 'your coding agent';
  const manual = receipt.mode === 'manual';
  const support = postReviewSupport(receipt, ready.bundle);
  let baselineReady = false;
  let baselineReason: string | null = null;
  if (support.supported) {
    if (!manual) {
      receipt.state = 'running';
      receipt.stateReason = 'preparing the audit fix';
    }
    saveReceipt(receipt);
    const baseline = ensureBaseline(repo, receipt.runId, ready.bundle, opts.env, reviewExcludes(receipt.exclude), true);
    if (baseline.ok) {
      baselineReady = true;
      io.say(`  Recorded pre-fix baseline (${runRef(receipt.runId)}) so payment review scopes only the remediation diff.`);
    } else {
      baselineReason = baseline.reason;
      io.say(`  The payment review can't scope this repo (${sanitizeOneLine(baseline.reason)}); remediation will still run, and payment review will be skipped.`);
    }
  } else {
    baselineReason = support.reason;
  }

  const remediationPrompt = auditRemediationPrompt(selectedNumbers, receipt, baselineReady, opts.env);
  const selectedLabel = selectedNumbers.map((n) => `#${n}`).join(', ');
  let remediationOk = false;
  let remediationOutcome = 'failed';

  if (manual) {
    const cli = bundledCli();
    const { prompt, steps: todo } = manualHandoff({ env: opts.env, client, skill: 'straddle-audit', repo, context: remediationPrompt, cliDir: cli.kind === 'bundled' ? cli.dir : null, platform: process.platform });
    io.say(io.bold(`Audit remediation in ${label} (${selectedLabel})`));
    io.say("  Use existing session: paste this remediation handoff into your agent.");
    todo.slice(0, 2).forEach((s, i) => io.say(`    ${i + 1}. ${s}`));
    for (const line of prompt.split('\n')) io.say(`         ${line}`);
    todo.slice(2).forEach((s, i) => io.say(`    ${i + 3}. ${s}`));
    io.say();
    const before = snapshot(repo, receipt.exclude);
    const startedAt = new Date().toISOString();
    const back = await io.choose('Next', [{ label: "I'm back: check updated report and review", value: true }, { label: 'Stop here', value: false }], 0);
    io.say();
    const after = snapshot(repo, receipt.exclude);
    receipt.sessions.push({
      client,
      sessionId: null,
      skills: ['straddle-audit'],
      startedAt,
      endedAt: new Date().toISOString(),
      exit: null,
      changedFiles: changedFiles(before, after),
      evidenceLimits: [...new Set([...before.limits, ...after.limits])],
      checklist: [],
    });
    if (!back) {
      finish(receipt, 'ready', 'stopped during audit remediation');
      return;
    }
    remediationOk = true;
    remediationOutcome = 'completed';
  } else {
    const runDir = join(repo, WIZARD_DIR, 'runs', receipt.runId);
    mkdirSync(runDir, { recursive: true });
    const eventsFile = eventsPath(repo);
    const settingsPath = join(runDir, `session-${receipt.sessions.length + 1}.settings.json`);
    // Only this explicitly approved follow-on remediation session unlocks source edits via straddle-audit-report.md.
    const hook = claudeHook(eventsFile, repo, AUDIT_REPORT);
    const statusCommand = [process.execPath, STATUSLINE_SCRIPT, '--repo', repo, '--steps', steps.map((s) => `${s.skill}:${s.total}`).join(','), '--start', 'straddle-audit', '--program', receipt.program, ...receipt.exclude.flatMap((e) => ['--exclude', e])];
    const hooks = {
      SessionStart: [{ hooks: hook }],
      SessionEnd: [{ hooks: hook }],
      Stop: [{ hooks: hook }],
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: hook }],
      PostToolUse: [{ hooks: hook }],
    };
    if (client === 'claude') writeFileSync(settingsPath, JSON.stringify({
      hooks,
      statusLine: claudeStatusLine(statusCommand),
    }, null, 2));

    io.say(io.bold(`Audit remediation in ${label} (${selectedLabel})`));
    io.say(`  ${label} opens here in a fresh session to fix ONLY ${selectedLabel} from ${AUDIT_REPORT}.`);
    io.say('  Approve or deny each code change and any Sandbox verification preview in your agent.');
    io.say();

    const remSession: SessionRun = { client, sessionId: null, skills: ['straddle-audit'], startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [], checklist: [] };
    const before = snapshot(repo, receipt.exclude);
    receipt.sessions.push(remSession);
    receipt.state = 'running';
    receipt.stateReason = `Audit remediation running in ${label}`;
    saveReceipt(receipt);

    const follower = client === 'codex' ? followCodex(opts.env, repo, eventsFile, Date.now() - 1000, null) : null;
    const chatsBefore = client === 'cursor' ? cursorTranscripts(opts.env, repo) : null;
    const exit = await launchSession(remSession, opts, ready.bundle, settingsPath, remediationPrompt, null, resolveManagedMcp(repo, opts.env, journeyEnvironment(opts), opts.sandbox));
    const rollout = follower?.stop();

    remSession.endedAt = new Date().toISOString();
    remSession.exit = { code: exit.code, signal: exit.signal };
    const events = readObservedEvents(eventsFile).events.filter((e) => e.at >= remSession.startedAt);
    const claudeSession = client === 'claude' ? events.findLast((e) => e.kind === 'session-start' && e.session) : undefined;
    const chat = chatsBefore ? cursorChat(opts.env, repo, null, chatsBefore) : null;
    remSession.sessionId ??= rollout?.session ?? (claudeSession?.kind === 'session-start' ? claudeSession.session ?? null : chat?.id ?? null);
    const transcripts = chat?.transcript ? [chat.transcript] : [...new Set(events.flatMap((e) => (e.kind === 'session-start' && e.transcript ? [e.transcript] : [])))];
    const messages = rollout?.text ?? transcripts.flatMap((path) => transcriptAssistantMessages(path));
    remSession.checklist = verifyChecklist(messages.join('\n'));
    const after = snapshot(repo, receipt.exclude);
    remSession.changedFiles = changedFiles(before, after);
    remSession.evidenceLimits = [...new Set([...before.limits, ...after.limits])];

    const ended = exit.error ? `${label} couldn't start: ${exit.error}` : exit.signal ? `${label} ended by signal ${exit.signal}` : `${label} exited with code ${exit.code}`;
    io.say(io.bold(`Remediation session ended (${ended})`));
    for (const e of events) if (e.kind === 'edit-denied') io.say(`  Blocked an edit during remediation: ${sanitizeOneLine(e.path)}`);
    const markers = chat?.transcript ? messages.flatMap(parseMarkers) : events.flatMap((e) => e.kind === 'marker' ? [e.marker] : []);
    const remAbort = markers.findLast((m) => m.skill === 'straddle-audit' && m.kind !== 'progress');
    if (exit.error) {
      finish(receipt, 'blocked', ended);
      remediationOutcome = ended;
    } else if (exit.signal) {
      interrupted(io, receipt, remSession, `${ended} during Audit remediation`, opts.env);
      remediationOutcome = `interrupted (${ended})`;
    } else if (exit.code !== 0) {
      finish(receipt, 'blocked', `${ended} during Audit remediation`);
      remediationOutcome = ended;
    } else if (remAbort?.kind === 'abort') {
      interrupted(io, receipt, remSession, `your agent reported STRADDLE_ABORT for Audit remediation: ${remAbort.reason ?? 'no reason given'}`, opts.env);
      remediationOutcome = `aborted (${remAbort.reason ?? 'no reason given'})`;
    } else {
      remediationOk = true;
      remediationOutcome = 'completed';
    }
    io.say();
  }

  const afterFile = readRepoFile(repo, AUDIT_REPORT, receipt.exclude);
  const afterReport = afterFile.kind === 'read' ? parseAuditReport(afterFile.text) : null;
  const reportChanged = afterFile.kind === 'read' && afterFile.text !== beforeFile.text;
  const diff = compareAuditReports(beforeReport, afterReport, selectedNumbers, reportChanged);

  let reviewOutcome: string;
  if (!remediationOk) {
    reviewOutcome = `skipped (remediation ${remediationOutcome})`;
  } else if (baselineReady) {
    const review = await runReview(io, receipt, ready, opts, {
      allowNoPlan: true,
      completedLabel: 'Audit remediation',
      intro: 'Audit remediation is done.',
      stopLabel: 'Skip payment review',
      autoStart: true,
    });
    if (!review.ok && review.stopped === 'skipped') {
      finish(receipt, 'completed', 'audit remediation completed; payment review skipped', { env: opts.env });
      reviewOutcome = `skipped (${review.reason})`;
    } else if (!review.ok && review.stopped) {
      finish(receipt, 'aborted', review.reason, { env: opts.env });
      reviewOutcome = `cancelled (${review.reason}; remediation edits stay in place)`;
    } else if (!review.ok) {
      finish(receipt, 'completed', 'audit remediation completed; payment review incomplete', { env: opts.env });
      reviewOutcome = `incomplete (${review.reason})`;
    } else {
      finish(receipt, 'completed', `audit remediation completed; payment review: ${review.statusLine}`, { env: opts.env });
      reviewOutcome = `${review.statusLine} (saved to ${REVIEW_REPORT})`;
    }
    io.say();
  } else {
    finish(receipt, 'completed', 'audit remediation completed', { env: opts.env });
    reviewOutcome = `skipped (${baselineReason ?? 'unavailable'}; run \`${wizardCommandPrefix(opts)} review --base <pre-fix-commit>\` after committing)`;
  }

  await printAuditRemediationSummary(io, selectedNumbers, diff, reviewOutcome);
}

function planIntegrationType(receipt: Receipt) {
  return planChoice('integrationType', readPlanDecisionLog(receipt.repo, receipt.exclude).settled.integrationType);
}

export function diagnoseSavedStop(
  receipt: Receipt,
  opts: {
    readonly items?: readonly StepProgress[];
    readonly env?: NodeJS.ProcessEnv;
    readonly sandbox?: SandboxSession;
    readonly environment?: 'sandbox' | 'production';
  } = {},
): { readonly items: StepProgress[]; readonly recovery: StopRecovery } {
  const hydrated = withRunFacts(receipt);
  const items = opts.items
    ? [...opts.items]
    : savedProgress(hydrated, hydrated.context.providers ?? []).items;
  const allEvents = readObservedEvents(eventsPath(receipt.repo)).events;
  const lastSession = receipt.sessions.at(-1);
  const events = lastSession ? allEvents.filter((e) => e.at >= lastSession.startedAt) : allEvents;
  const readText = (file: string): string | null => {
    const result = readRepoFile(receipt.repo, file, receipt.exclude);
    return result.kind === 'read' ? result.text : null;
  };
  const environment = opts.environment ?? 'sandbox';
  const shellEnv = opts.env ?? process.env;
  const env = environment === 'sandbox' && opts.sandbox ? sandboxEnv(shellEnv) : shellEnv;
  const config = straddleConfiguration(env, receipt.repo, environment);
  const recovery = diagnoseStop({
    receipt: hydrated,
    items,
    events,
    config,
    sandbox: opts.sandbox,
    planIntegrationType: opts.sandbox ? planIntegrationType(receipt) : undefined,
    environment,
    managedMcp: Boolean(lastSession?.managedMcp),
    env,
    setupReportText: readText('straddle-setup.md'),
    goLiveReportText: readText('straddle-go-live-report.md'),
    testEvidenceText: readText(receipt.program === 'add' ? ADD_TEST_EVIDENCE : 'straddle-test-evidence.md'),
    integrationReportText: readText(receipt.program === 'add' ? ADD_INTEGRATION_REPORT : 'straddle-integration-report.md'),
  });
  return { items, recovery };
}

async function offerInteractiveStopRecovery(
  io: Prompter,
  receipt: Receipt,
  opts: JourneyOptions,
  context: {
    readonly now?: Progress;
    readonly bundle?: Bundle | null;
    readonly step?: SkillName;
  } = {},
): Promise<number | null> {
  if (!io.isInteractive || (opts.workspace && !opts.workspace.section) || opts.yes || opts.noInput || isCiEnv(opts.env)) return null;
  if (isGuidedUpgrade(receipt)) return null;
  if (receipt.state !== 'blocked' && receipt.state !== 'aborted') return null;
  const hydrated = withRunFacts(receipt);
  const progressSnapshot = context.now ?? savedProgress(hydrated, hydrated.context.providers ?? []);
  const environment = journeyEnvironment(opts);
  const { items, recovery } = diagnoseSavedStop(receipt, {
    items: progressSnapshot.items,
    env: opts.env,
    sandbox: opts.sandbox,
    environment,
  });
  const continueCommand = wizardCmd(opts.sandbox?.kind === 'plan' ? 'plan' : 'resume', opts);
  const targetStep = recovery.step ?? context.step ?? undefined;
  const statusLines = formatProgramRunStatus({
    items,
    start: targetStep,
    currentAction: recovery.headline,
    waitingForUser: true,
    waitingDetail: recovery.action,
  });
  io.say(io.bold(recovery.headline));
  for (const line of statusLines) io.say(`  ${line}`);
  io.say();
  for (const line of formatStopRecoveryLines(recovery, 'plain').slice(1)) io.say(`  ${line}`);
  io.say();
  const tui = opts.workspace ? null : await journeyTui(opts);
  const fullScreen = Boolean(tui || opts.workspace);
  const view = buildStopRecoveryView(recovery, {
    items,
    changedFiles: receipt.sessions.at(-1)?.changedFiles,
    continueCommand: `\`${continueCommand}\``,
    canOpenLog: fullScreen && opts.offerLog && readObservedEvents(eventsPath(receipt.repo)).events.length > 0,
    canEditAnswers: fullScreen && !!context.bundle && !!receipt.context.choices && programFor(receipt.program).asksChoices,
  });
  const options = view.actions.map(({ id, label }) => ({ label, value: id }));
  const report = (to: Prompter) => printReport(to, receipt, progressSnapshot, context.bundle ?? null, opts.env, {
    leadRecovery: false,
    environment,
    sandbox: opts.sandbox,
  });
  // The report can ask to finish without Go Live, which a read-only dialog can't. It prints in the scrollback then.
  const reportLines = tui && !goLiveSkippable(items) ? await reportText(io, report) : undefined;
  for (; ;) {
    active.settled = EXIT_CODE[receipt.state];
    opts.workspace?.attach({ stopRecoveryView: view });
    const pick = tui ? await tui.runStopRecoveryTui(view, { ...tui.streams, reportLines }) : await io.choose('Next', options, 0);
    io.say();
    if (pick === 'report') {
      await report(io);
      if (receipt.state !== 'blocked' && receipt.state !== 'aborted') return EXIT_CODE[receipt.state];
      await opts.workspace?.showReport();
      io.say();
      continue;
    }
    if (pick === 'log') {
      if (opts.workspace) await opts.workspace.showLog();
      else {
        const path = await writeLog(receipt.repo);
        if (path) {
          openFile(path);
          io.say(`Opened ${path}`);
        }
      }
      continue;
    }
    if (pick === 'edit' && context.bundle) {
      const edited = await reviseReceiptChoices(io, receipt, opts, context.bundle, items, undefined, false);
      if (!edited.changed && !edited.agentChanged) continue;
      return restartAfterEdit(receipt, opts, context.bundle, items, edited);
    }
    if (pick === 'reconnect' || pick === 'retry') {
      return retryStep(opts, { reconnectSandbox: pick === 'reconnect', step: targetStep });
    }
    if (!fullScreen && opts.offerLog && receipt.mode === 'auto') await offerLog(io, receipt.repo);
    return EXIT_CODE[receipt.state];
  }
}

// A report laid out for the native report dialog, which draws unstyled text.
async function reportText(io: Prompter, report: (to: Prompter) => Promise<number>): Promise<string[]> {
  let text = '';
  const page = new Writable({ write(chunk, _encoding, done) { text += chunk; done(); } });
  await report(new Prompter(io.input, Object.assign(page, { isTTY: true, columns: Math.min((io.output.columns ?? 80) - 7, 87) })));
  return sanitize(text.trimEnd()).split('\n');
}

async function printSessionReport(io: Prompter, receipt: Receipt, steps: Steps, now: Progress, ready: Ready, opts: JourneyOptions): Promise<number> {
  try {
    await maybeOfferAuditRemediation(io, receipt, steps, ready, opts);
    const latest = auditFollowUp ? currentProgress(receipt, steps) : now;
    if (!auditFollowUp) {
      const recovered = await offerInteractiveStopRecovery(io, receipt, opts, { now: latest, bundle: ready.bundle });
      if (recovered !== null) return recovered;
    }
    const reportIo = commandReport(opts).io;
    const code = await printReport(reportIo, receipt, latest, ready.bundle, opts.env, {
      leadRecovery: !opts.workspace && !io.isInteractive,
      environment: journeyEnvironment(opts),
      sandbox: opts.sandbox,
    });
    if (receipt.mode === 'auto' && opts.offerLog && readObservedEvents(eventsPath(receipt.repo)).events.length) {
      active.settled = code;
      if (opts.workspace && !opts.workspace.section) opts.workspace.logAvailable = true;
      else {
        opts.workspace?.release();
        await offerLog(reportIo, receipt.repo);
      }
    }
    return code;
  } finally {
    auditFollowUp = false;
  }
}

// Only metadata for the fixed contract paths: no file opened, symlink followed, or repository scan limit involved.
function priorContractSnapshot(repo: string, files: readonly string[] = CONTRACT_FILES): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const file of files) {
    const s = lstatSync(join(repo, file), { bigint: true, throwIfNoEntry: false });
    if (s) stamps[file] = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  }
  return stamps;
}

function checkPriorContracts(io: Prompter, repo: string, session: SessionRun, keepWatching = false): void {
  const before = session.priorContracts;
  if (!before) return;
  const after = priorContractSnapshot(repo);
  const changed = CONTRACT_FILES.filter((file) => before[file] !== after[file]);
  if (changed.length) {
    io.say(`  Warning: prior contract files changed during this additive session: ${changed.join(', ')}. Review the diff before continuing; I did not restore or remove any files.`);
    session.changedFiles = [...new Set([...session.changedFiles, ...changed])].sort();
  }
  if (keepWatching) session.priorContracts = after;
  else delete session.priorContracts;
}

async function runSession(io: Prompter, receipt: Receipt, steps: Steps, start: SkillName, ready: Ready, opts: JourneyOptions, reviseFrom?: SkillName): Promise<number> {
  const { repo } = receipt;
  const client = receipt.client;
  const label = client ? CLIENT_LABEL[client] : 'your coding agent';
  const skills = steps.map((s) => s.skill);
  const atStart = currentProgress(receipt, steps).items;
  const { sandbox } = opts;
  const prefix = wizardCommandPrefix(opts);
  const config = straddleConfiguration(opts.env, sandbox?.kind === 'saved' || sandbox?.kind === 'connected' ? repo : undefined);
  const sessionPlan = sessionSteps(receipt, atStart, start, config, sandbox, reviseFrom);
  if (!sessionPlan) {
    const code = finish(receipt, 'blocked', `Run \`${prefix} resume\` and connect to Sandbox before continuing.`);
    return await offerInteractiveStopRecovery(io, receipt, opts, { now: currentProgress(receipt, steps), bundle: ready.bundle, step: start }) ?? code;
  }
  if ((sandbox?.kind === 'connected' || sandbox?.kind === 'saved') && sandbox.access) {
    const savedModel = receipt.context.choices?.integrationType;
    const model = savedModel && savedModel !== 'not decided' && reviseFrom === 'straddle-plan' && revisingIntegrationPlan(receipt)
      ? savedModel
      : planIntegrationType(receipt) ?? savedModel;
    if (model && !modelMatches(sandbox.access, model)) {
      const code = finish(receipt, 'blocked', 'The business model no longer matches the Sandbox key. Review the plan or change the connection.');
      return await offerInteractiveStopRecovery(io, receipt, opts, { now: currentProgress(receipt, steps), bundle: ready.bundle, step: start }) ?? code;
    }
  }
  const { run: planned, sends, missing, runnable: run, blockedPlan } = sessionPlan;
  const begin = run[0]!;
  const first = skillRoute(begin);

  if (missing) {
    io.say(receipt.program === 'add'
      ? `${first.title} needs ${missing.join(' or ')}. Run \`${prefix} resume\` to draft and approve the additive plan first: no code changes happen before there's an approved plan.`
      : `${first.title} needs ${missing.join(' or ')}. Run \`${prefix} plan\` first: no code changes happen before there's a plan.`);
    const code = finish(receipt, 'blocked', `${first.title} needs ${missing.join(' or ')}`);
    return await offerInteractiveStopRecovery(io, receipt, opts, { now: currentProgress(receipt, steps), bundle: ready.bundle, step: begin }) ?? code;
  }
  if (blockedPlan) {
    const detail = sanitizeOneLine(blockedPlan.detail);
    if (receipt.program === 'add') {
      io.say(`${first.title} cannot start: ${blockedPlan.file} is not approved (${detail}).`);
      io.say(`  Approve ${blockedPlan.file} with a matching SHA-256 hash or run \`${prefix} resume\` to draft and approve the additive plan first. Each Sandbox write still needs its own approval.`);
    } else if (blockedPlan.state === 'skipped') {
      io.say(`${first.title} cannot start: I could not verify approval for ${blockedPlan.file} (${detail}). Use a readable, non-excluded plan before running this step.`);
    } else {
      io.say(`${first.title} cannot start: ${blockedPlan.file} is an unapproved adopted baseline (${detail}).`);
      io.say(`  Run \`${prefix} adopt\` to review ${blockedPlan.file}${existsSync(join(repo, PLAN_VISUAL)) ? ` and ${PLAN_VISUAL}` : ''}. Choose Start fresh if offered the blocked run. Resolve open decisions and explicitly approve the current plan in the agent, then run \`${[prefix, ...programCommandArgs(receipt.program, receipt.context.addCapability)].join(' ')}\` again. Each Sandbox write still needs its own approval.`);
    }
    const code = finish(receipt, 'blocked', `${first.title} blocked: ${blockedPlan.file} (${detail})`);
    return await offerInteractiveStopRecovery(io, receipt, opts, { now: currentProgress(receipt, steps), bundle: ready.bundle, step: begin }) ?? code;
  }
  // What the developer reads before Start: printed here, and repeated on the native launch screen.
  const briefing: string[] = [];
  const brief: Reporter = { say: (line = '') => { briefing.push(line); io.say(line); }, bold: (value) => io.bold(value) };
  if (begin === 'straddle-integrate' || begin === 'straddle-test') {
    showPlan(brief, receipt, begin);
  }
  await maybeWriteSandboxEnv(io, receipt, run, opts);
  if (sends >= 0) {
    printConfigurationError(brief, config.errors, opts.env, planned.slice(0, sends), planned[sends]!);
    if (sends === 0) {
      const code = finish(receipt, 'blocked', `configuration error: ${config.errors.join('; ')}`);
      return await offerInteractiveStopRecovery(io, receipt, opts, { now: currentProgress(receipt, steps), bundle: ready.bundle, step: begin }) ?? code;
    }
  }
  // Go Live runs after a current review: the one just run, or a saved one whose hashes still match. The review is
  // advisory, so a failed or incomplete one only warns; only the developer stopping or cancelling it waits for resume.
  const reviewed = reviewApplies(receipt, skills, ready.bundle);
  if (reviewed && begin === 'straddle-go-live' && !reviewCurrent(receipt, ready.bundle, opts.env)) {
    const review = await runReview(io, receipt, ready, opts, { completedLabel: 'Test' });
    if (!review.ok && review.stopped) {
      io.say(`  ${review.reason[0]!.toUpperCase()}${review.reason.slice(1)}. I didn't start Go Live. Run \`${prefix} resume\` to review again.`);
      finish(receipt, 'blocked', `payment review not run: ${review.reason}`);
      io.say();
      const latest = currentProgress(receipt, steps);
      const recovered = await offerInteractiveStopRecovery(io, receipt, opts, { now: latest, bundle: ready.bundle, step: begin });
      if (recovered !== null) return recovered;
      return printReport(io, receipt, latest, ready.bundle, opts.env, {
        environment: journeyEnvironment(opts),
        sandbox: opts.sandbox,
      });
    }
    if (!review.ok) io.say(`  The payment review is incomplete: ${review.reason}. It's advisory, so Go Live runs and lists it as a warning.`);
  }
  const split = reviewed && run.includes('straddle-go-live') && begin !== 'straddle-go-live';
  const leg = split ? run.filter((s) => s !== 'straddle-go-live') : run;

  const isAddPhase1 = receipt.program === 'add' && begin === 'straddle-plan';
  const isAddPhase2 = receipt.program === 'add' && begin !== 'straddle-plan';
  const previous = receipt.sessions.findLast((s) => {
    if (s.client !== client || !s.sessionId || s.role === 'review') return false;
    if (isAddPhase1) return s.skills.includes('straddle-plan');
    if (isAddPhase2) return s.skills.includes('straddle-integrate') || s.skills.includes('straddle-test');
    return true;
  });
  const done = atStart.filter((p) => p.finished && !run.includes(p.skill)).map((p) => skillRoute(p.skill).title);
  const render = () => {
    const now = currentProgress(receipt, steps);
    const note = eventNote(now);
    const summary = formatProgramRunStatus({
      items: now.items,
      start: begin,
      currentAction: '',
      waitingForUser: 'unknown',
      waitingDetail: 'Check Codex for prompts or approvals',
    });
    return [`Straddle Wizard: ${stepTitles(skills)} in Codex`, '', ...summary, '', ...stepRows(now.items, true, receipt.program), ...(note ? [note] : []), '', HANDOFF_LEGEND].join('\n');
  };
  const manual = receipt.mode === 'manual';
  const page = client === 'codex' && !manual ? await checklistPage(render) : null;
  let session!: SessionRun;
  let before!: Snapshot;
  let eventsFile!: string;
  let chatsBefore: Map<string, string> | null = null;
  let priorCursorBytes = 0;
  let exit!: ClientExit;
  let rollout: Rollout | undefined;
  let addBaseline: { ready: boolean; skipReason: string | null } = { ready: false, skipReason: null };
  let mcpConfig: PreparedClientMcp | undefined;
  try {
    brief.say(brief.bold(`Your session in ${label}: ${stepTitles(run)}`));
    if (done.length) brief.say(`  ${titleList(done)} ${done.length === 1 ? 'is' : 'are'} done; I read that from ${done.length === 1 ? 'its file' : 'their files'}. I'll start at ${first.title}.`);
    if (manual || !client) {
      saveReceipt(receipt, {
        prepare() {
          if (isAddPhase2) addBaseline = recordAddBaseline(io, receipt, ready.bundle, opts.env, begin);
          else recordBaseline(io, receipt, skills, ready.bundle, opts.env);
        }
      });
      return manualSession(io, receipt, steps, leg, ready, opts, reviewed && begin === 'straddle-go-live', addBaseline);
    }
    const watch = page
      ? `Follow the checklist at ${page.url}`
      : client === 'claude'
        ? 'Its status line shows the checklist as it goes'
        : client === 'codex'
          ? "I couldn't start the local checklist page; when Codex stops I read its session log and the files the skills wrote"
          : `I can't watch ${label}'s progress; when it stops I read the files the skills wrote`;
    brief.say(`  ${label} opens here and runs ${run.length === 1 ? 'the step' : 'these steps'} in one session. ${watch}.`);
    const sendsRequests = leg.some(skill => skillRoute(skill).sendsStraddleRequests);
    brief.say(`  Review straddle-plan-visual.html and approve the plan and ${sendsRequests ? 'each Sandbox write' : 'any changes'} in the agent. Starting isn’t approval of anything.`);
    brief.say('  Returning to Wizard is optional. Companion won’t start automatically.');
    if (previous && sendsRequests) brief.say("  I'm reopening your earlier session, so I tell your agent that approvals from before don't count: every Sandbox write gets a fresh preview and question.");
    brief.say(`  To stop, exit ${label} (${EXIT_HINT[client]}). Run \`${prefix} resume\` later to continue at the next unfinished step.`);
    const status = {
      items: atStart,
      start: begin,
      currentAction: `Ready to start ${first.title} in ${label}`,
      waitingForUser: true,
      waitingDetail: `choose Start to hand control to ${label}`,
    };
    const statusLines = formatProgramRunStatus(status);
    const launchOptions: Option<LaunchChoice>[] = [
      { label: 'Start', value: 'start' },
      { label: `Stop here (resume later with \`${prefix} resume\`)`, value: 'stop' },
    ];
    const launchView = buildLiveStatusViewModel<LaunchChoice>({
      ...status, title: `Start ${label} here?`, environment: journeyEnvironment(opts), agentLabel: label,
      observed: observedRun(receipt), program: receipt.program, actions: launchOptions,
      notes: briefing, eventNote: eventNote(currentProgress(receipt, steps)), readinessSummary: ready.readinessSummary,
    });
    let launchAction: LaunchChoice | 'revised' = 'stop';
    if (opts.workspace) {
      launchAction = await opts.workspace.launch(label, stepTitles(leg), !!previous, {
        details: ready.readinessDetails,
        canEdit: (!opts.workspace.section || opts.workspace.section === 'Resume') && !opts.yes && receipt.program === 'integration',
        statusLines,
        view: launchView,
      });
    } else {
      let lastEdit = { deliveryEdited: false, choicesEdited: false };
      const launchShortcuts: InteractiveShortcut<LaunchChoice | 'revised'>[] = [
        ...(programFor(receipt.program).asksChoices && receipt.context.choices ? [{
          key: 'e',
          label: 'Change an answer',
          run: async () => {
            const edited = await reviseReceiptChoices(io, receipt, opts, ready.bundle, atStart, undefined, false);
            lastEdit = { deliveryEdited: edited.deliveryEdited, choicesEdited: edited.choicesEdited };
            return edited.changed || edited.agentChanged
              ? { kind: 'return' as const, value: 'revised' as const }
              : { kind: 'stay' as const };
          },
        }] : []),
        ...(ready.readinessDetails?.length ? [detailsShortcut<LaunchChoice | 'revised'>(io, ready.readinessDetails)] : []),
        privacyShortcut(io),
      ];
      printRunStatus(io, statusLines);
      const tui = await journeyTui(opts);
      const picked = tui ? await answerNative<LaunchChoice | 'revised'>(() => tui.runLiveStatusTui({
        ...launchView, shortcuts: leavesScreen(launchShortcuts) ?? [],
      }, {
        ...tui.streams, detailsLines: shownInPlace(launchShortcuts, 'd'), privacyLines: shownInPlace(launchShortcuts, 'p'),
      }), launchShortcuts) : await io.choose<LaunchChoice | 'revised'>(
        'Next',
        launchOptions,
        0,
        opts.fix && receipt.program === 'audit' ? 'start' : undefined,
        undefined,
        undefined,
        launchShortcuts,
      );
      launchAction = picked ?? 'stop';
      if (launchAction === 'revised') {
        page?.close();
        return restartAfterEdit(receipt, opts, ready.bundle, atStart, lastEdit);
      }
    }
    io.say();
    if (launchAction === 'edit' && opts.workspace) {
      page?.close();
      const setup = await opts.workspace.configure(receipt.context, opts, SDK_FOR_LANGUAGE, receipt, () => correctContext(io, receipt.context));
      if (!setup) return finish(receipt, 'ready', `stopped before ${first.title}`);
      receipt.context.choices = setup.choices;
      receipt.context.notificationSource = setup.notificationSource;
      receipt.context.sdkSource = setup.sdkSource;
      if (setup.invalidateEnvWriteDecision) delete receipt.context.envWriteDecision;
      if (setup.readiness) receipt.context.readiness = setup.readiness;
      else if (setup.keyReplaced) delete receipt.context.readiness;
      receipt.client = setup.client === 'existing' ? null : setup.client;
      receipt.mode = setup.mode;
      const updatedOpts: JourneyOptions = {
        ...opts,
        client: receipt.client ?? undefined,
        mode: setup.mode,
        resolvedBundle: setup.bundle,
        env: setup.env,
        sandbox: opts.workspace.sandbox,
        keyReplaced: setup.keyReplaced,
        upfrontChoiceMade: setup.skipSandboxChecks,
        upfrontMcpDetail: setup.mcpDetail,
      };
      return restartAfterEdit(receipt, updatedOpts, setup.bundle, atStart, setup);
    }
    if (launchAction !== 'start') return finish(receipt, 'ready', `stopped before ${first.title}`);
    receipt.state = 'running';
    receipt.stateReason = `${stepTitles(leg)} running in ${label}`;
    saveReceipt(receipt);
    if (isAddPhase2) addBaseline = recordAddBaseline(io, receipt, ready.bundle, opts.env, begin);
    else recordBaseline(io, receipt, skills, ready.bundle, opts.env);

    const runDir = join(repo, WIZARD_DIR, 'runs', receipt.runId);
    mkdirSync(runDir, { recursive: true });
    eventsFile = eventsPath(repo);
    const settingsPath = join(runDir, `session-${receipt.sessions.length + 1}.settings.json`);
    const gate = [...new Set(leg.flatMap((s) => skillEditGateFor(s, receipt.program)))];
    const protect = receipt.program === 'add' ? ['--protect', CONTRACT_FILES.join(',')] : [];
    const hook = claudeHook(eventsFile, repo, gate.join(','), protect);
    const statusCommand = [process.execPath, STATUSLINE_SCRIPT, '--repo', repo, '--steps', steps.map((s) => `${s.skill}:${s.total}`).join(','), '--start', begin, '--program', receipt.program, ...(receipt.context.addCapability ? ['--capability', receipt.context.addCapability] : []), ...receipt.exclude.flatMap((e) => ['--exclude', e])];
    const hooks = {
      SessionStart: [{ hooks: hook }],
      SessionEnd: [{ hooks: hook }],
      Stop: [{ hooks: hook }],
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: hook }],
      // Every tool, so a turn's markers are swept after each call (MCP and Skill calls included).
      PostToolUse: [{ hooks: hook }],
    };
    // The status line, progress hooks and the pre-plan edit hook; nothing else. Claude Code merges this file with the
    // developer's own settings and keeps their permissions, default mode and env, which the Wizard never sets.
    if (client === 'claude') writeFileSync(settingsPath, JSON.stringify({
      hooks,
      statusLine: claudeStatusLine(statusCommand),
    }, null, 2));

    mcpConfig = prepareClientMcp(
      client,
      repo,
      opts.env,
      ready.bundle.path,
      ready.resolvedMcp?.checked ? ready.resolvedMcp.server : resolveManagedMcp(repo, opts.env, journeyEnvironment(opts), sandbox),
      io,
      () => createManagedMcpRoot(dirname(settingsPath)),
    );
    const useManagedMcp = usesManagedMcp(client, mcpConfig);
    const readiness = sessionReadiness(receipt, opts.env, {
      environment: journeyEnvironment(opts),
      sandbox,
      managedMcp: useManagedMcp,
    });
    receipt.context.readiness = readiness;
    session = { client, sessionId: null, skills: leg, managedMcp: useManagedMcp, startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [], checklist: [] };
    if (receipt.program === 'add') session.priorContracts = priorContractSnapshot(repo);
    before = snapshot(repo, receipt.exclude);
    receipt.sessions.push(session);
    saveReceipt(receipt);

    const follower = client === 'codex' ? followCodex(opts.env, repo, eventsFile, Date.now() - 1000, previous?.sessionId ?? null) : null;
    chatsBefore = client === 'cursor' ? cursorTranscripts(opts.env, repo) : null;
    const priorChat = previous?.sessionId && chatsBefore?.get(previous.sessionId);
    if (priorChat) priorCursorBytes = lstatSync(priorChat, { throwIfNoEntry: false })?.size ?? 0;
    const context = programPrompt(leg, receipt, opts.env, previous !== undefined, addBaseline.ready, sandbox, opts.testPlan, Boolean(opts.retry), readiness);
    if (!opts.workspace) {
      printRunStatus(io, formatProgramRunStatus({
        items: atStart,
        start: begin,
        currentAction: `Starting ${first.title} in ${label}`,
        waitingForUser: false,
        waitingDetail: `handing control to ${label}`,
      }));
    }
    exit = await launchSession(session, opts, ready.bundle, settingsPath, context, previous?.sessionId ?? null, undefined, mcpConfig);
    rollout = follower?.stop();
  } finally {
    cleanupManagedMcpDir(mcpConfig?.cleanupDir);
    page?.close();
  }

  session.endedAt = new Date().toISOString();
  session.exit = { code: exit.code, signal: exit.signal };
  const events = readObservedEvents(eventsFile).events.filter((e) => e.at >= session.startedAt);
  const claudeSession = client === 'claude' ? events.findLast((e) => e.kind === 'session-start' && e.session) : undefined;
  const chat = chatsBefore ? cursorChat(opts.env, repo, previous?.sessionId ?? null, chatsBefore) : null;
  session.sessionId ??= rollout?.session ?? (claudeSession?.kind === 'session-start' ? claudeSession.session ?? null : chat?.id ?? null);
  const transcripts = chat?.transcript ? [chat.transcript] : [...new Set(events.flatMap((e) => (e.kind === 'session-start' && e.transcript ? [e.transcript] : [])))];
  const messages = rollout?.text ?? transcripts.flatMap((path) => transcriptAssistantMessages(path, { startOffset: priorCursorBytes }));
  session.checklist = verifyChecklist(messages.join('\n'));
  const generatedVisual = receipt.program === 'adopt' && !exit.error ? ensureAdoptDraftVisual(repo, receipt.exclude, opts.env) : false;
  const after = snapshot(repo, receipt.exclude);
  session.changedFiles = changedFiles(before, after);
  session.evidenceLimits = [...new Set([...before.limits, ...after.limits])];

  const atEnd = currentProgress(receipt, steps);
  const next = nextStep(atEnd.items);
  const ended = exit.error ? `${label} couldn't start: ${exit.error}` : exit.signal ? `${label} ended by signal ${exit.signal}` : `${label} exited with code ${exit.code}`;
  io.say(io.bold(`Session ended (${ended})`));
  if (generatedVisual) io.say(`  Generated draft visual fallback: ${PLAN_VISUAL} (Draft / Unapproved; review and approve ${INTEGRATION_PLAN} before running \`${prefix} test\` or \`${prefix} integrate\`).`);
  checkPriorContracts(io, repo, session);
  for (const e of events) if (e.kind === 'edit-denied') {
    const safePath = sanitizeOneLine(e.path);
    if (receipt.program === 'add' && (CONTRACT_FILES as readonly string[]).includes(e.path)) {
      io.say(`  Blocked an edit to a prior contract file during ${prefix} add: ${safePath}. Use ${ADD_CONTRACT_FILES.join(', ')} instead.`);
      continue;
    }
    io.say(receipt.program === 'adopt'
      ? `  Blocked an application code edit during adopt: ${safePath}`
      : isAddPhase1
        ? `  Blocked an application code edit during additive planning: ${safePath}`
        : leg.includes('straddle-audit')
          ? `  Blocked an application code edit during read-only audit: ${safePath}`
          : `  Blocked an edit before the plan existed: ${safePath}`);
  }
  const readOnlyPhase = leg.includes('straddle-audit') || isAddPhase1;
  const unexpectedEdits = readOnlyPhase
    ? session.changedFiles.filter((file) => !(SKILL_ARTIFACTS as readonly string[]).includes(file))
    : [];
  if (unexpectedEdits.length) {
    io.say(`  Warning: unexpected repository file changes detected during ${isAddPhase1 ? 'additive planning' : 'the read-only audit'}: ${unexpectedEdits.map(sanitizeOneLine).join(', ')}.`);
  }
  const markers = chat?.transcript ? messages.flatMap(parseMarkers) : events.flatMap((e) => e.kind === 'marker' ? [e.marker] : []);
  const sessionAbort = leg
    .map((skill) => {
      const last = markers.findLast((m) => m.skill === skill && m.kind !== 'progress');
      return last?.kind === 'abort' ? { skill, reason: last.reason } : null;
    })
    .findLast((a) => a !== null);
  const activeSkill = next && leg.includes(next) ? next : leg.at(-1) ?? begin;
  const cleanNoFileFinish = !observedRun(receipt)
    && next !== null
    && atEnd.items.every((p) => p.finished || (!skillRecordFor(p.skill, receipt.program) && !skillReportFor(p.skill, receipt.program) && leg.includes(p.skill)));
  let nextAutoSkill: SkillName | null = null;
  const reviseSaid = reviseFrom ? markers.findLast((m) => m.skill === reviseFrom && m.kind === 'handoff') : undefined;
  const reviseObserved = !observedRun(receipt) || Boolean(reviseSaid && skillRoute(reviseFrom!).advanceOn.includes(reviseSaid.status ?? ''));
  const revisionCompleted = !exit.error && !exit.signal && exit.code === 0 && !sessionAbort
    && !(sandbox && setupBlocked(leg, atEnd.items))
    && Boolean(reviseFrom && leg.includes(reviseFrom) && atEnd.items.find((p) => p.skill === reviseFrom)?.finished)
    && reviseObserved;
  if (revisionCompleted) delete receipt.context.planRevisionFor;
  if (exit.error) finish(receipt, 'blocked', ended);
  else if (exit.signal) interrupted(io, receipt, session, `${ended} during ${skillRoute(activeSkill).title}`, opts.env);
  else if (exit.code !== 0) finish(receipt, 'blocked', `${ended} during ${skillRoute(activeSkill).title}; I don't advance past a failed session`);
  else if (sessionAbort) interrupted(io, receipt, session, `your agent reported STRADDLE_ABORT for ${skillRoute(sessionAbort.skill).title}: ${sessionAbort.reason ?? 'no reason given'}`, opts.env);
  else if (sandbox && setupBlocked(leg, atEnd.items)) finish(receipt, 'blocked', SETUP_BLOCKED);
  else if (isAddPhase1) {
    const planSaid = markers.findLast((m) => m.skill === 'straddle-plan' && m.kind === 'handoff');
    const planStatus = planApprovalStatus(repo, receipt.exclude, ADD_PLAN, receipt.context.addCapability);
    if (planSaid && !skillRoute('straddle-plan').advanceOn.includes(planSaid.status ?? '')) {
      finish(receipt, 'blocked', `Plan stopped at ${planSaid.status ?? 'no status'}; ${ADD_PLAN}: ${planStatus.detail}`);
    } else if (planStatus.state !== 'approved') {
      finishUnapprovedAddPlan(io, receipt, planStatus);
    } else if (sends > 0) {
      finish(receipt, 'blocked', `configuration error: ${config.errors.join('; ')}`);
    } else {
      finish(receipt, 'ready', 'next: Integrate');
      if (sandbox?.kind !== 'plan') nextAutoSkill = 'straddle-integrate';
    }
  } else if (next === null) {
    if (isAddPhase2) await finalizeAddPhase2(io, receipt, ready, opts, addBaseline.skipReason);
    else finish(receipt, 'completed', 'every step is done and on file', { env: opts.env });
  } else if (cleanNoFileFinish) {
    for (const item of atEnd.items) if (!item.finished) Object.assign(item, { done: true, finished: true });
    finish(receipt, 'completed', 'every step is done', { env: opts.env });
  } else if (!run.includes(next) && sends > 0) finish(receipt, 'blocked', `configuration error: ${config.errors.join('; ')}`);
  else {
    const at = atEnd.items.find((p) => p.skill === next)!;
    const said = at.reported;
    const recSpec = skillRecordFor(next, receipt.program);
    if (said?.kind === 'abort') interrupted(io, receipt, session, `your agent reported STRADDLE_ABORT for ${skillRoute(next).title}: ${said.reason ?? 'no reason given'}`, opts.env);
    else if (said?.kind === 'handoff' && !skillRoute(next).advanceOn.includes(said.status ?? '')) finish(receipt, 'blocked', `${skillRoute(next).title} stopped at ${said.status ?? 'no status'}${at.record && recSpec ? `; ${recSpec.file}: ${at.record.detail}` : ''}`);
    else {
      finish(receipt, 'ready', `next: ${skillRoute(next).title}`);
      if (split && next === 'straddle-go-live') nextAutoSkill = next;
    }
  }
  if (nextAutoSkill) {
    io.say();
    return runSession(io, receipt, steps, nextAutoSkill, ready, { ...opts, retry: false });
  }
  const willPromptFallback = Boolean(next && !exit.signal && (exit.error || exit.code !== 0));
  printRunStatus(io, postSessionRunStatus({
    items: atEnd.items,
    start: begin,
    state: receipt.state,
    stateReason: receipt.stateReason,
    ended,
    willPromptFallback,
    finishOffered: !split && goLiveSkippable(atEnd.items) !== null,
    prefix,
  }));
  if (willPromptFallback) {
    const copy = await io.choose('Continue without launching the agent?', [
      { label: 'Switch to Use existing session (copy handoff)', value: true },
      { label: 'Stop here (resume later)', value: false },
    ], 1);
    if (copy) {
      useExistingSession(receipt);
      const files = currentProgress(receipt, steps);
      const pending = nextStep(files.items);
      if (pending) return runSession(io, receipt, steps, pending, ready, opts);
      finish(receipt, 'completed', 'every step is done and on file', { env: opts.env });
      return printSessionReport(io, receipt, steps, files, ready, opts);
    }
  }
  io.say();
  if (skills.includes('straddle-audit')) showAuditFindings(io, receipt);
  return printSessionReport(io, receipt, steps, atEnd, ready, opts);
}

function interrupted(io: Prompter, receipt: Receipt, session: SessionRun, reason: string, env: NodeJS.ProcessEnv): void {
  io.say(`  ${reason[0]!.toUpperCase()}${reason.slice(1)}.`);
  io.say(`  Nothing is rolled back. The work already done stays in place: ${session.changedFiles.length ? session.changedFiles.join(', ') : 'no file changes'}.`);
  io.say(auditFollowUp ? `  ${retryAudit(env)}` : `  Run \`${wizardCommandPrefix({ env })} resume\` and I'll reopen the session at the next unfinished step, telling your agent that approvals from before don't count.`);
  finish(receipt, 'aborted', reason);
}

// cursor-agent keeps each chat at ~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl, in Claude Code's
// transcript format; the slug replaces path separators, drive colons, and dots with -. Chat id → transcript.
export function cursorProjectSlug(path: string): string {
  return path.replace(/[\\/:.]/g, '-').replace(/^-+/, '');
}

function cursorTranscripts(env: NodeJS.ProcessEnv, repo: string): Map<string, string> {
  const dir = join(env.HOME || homedir(), '.cursor', 'projects', cursorProjectSlug(realpathSync(repo)), 'agent-transcripts');
  const found = new Map<string, string>();
  for (const id of existsSync(dir) ? readdirSync(dir) : []) {
    const transcript = join(dir, id, `${id}.jsonl`);
    if (SESSION_ID.test(id) && existsSync(transcript)) found.set(id, transcript);
  }
  return found;
}

// The chat this Wizard launched: the one it resumed, else the first chat created in this workspace after launch (not
// in `before`). Another Cursor chat in the same repo can still be writing its own transcript, so which file changed
// last says nothing.
function cursorChat(env: NodeJS.ProcessEnv, repo: string, resumed: string | null, before: ReadonlyMap<string, string>): { id: string; transcript: string | null } | null {
  const now = cursorTranscripts(env, repo);
  if (resumed) return { id: resumed, transcript: now.get(resumed) ?? null };
  let found: { id: string; transcript: string; at: number } | null = null;
  for (const [id, transcript] of now) {
    if (before.has(id)) continue;
    const at = statSync(transcript).birthtimeMs;
    if (!found || at < found.at) found = { id, transcript, at };
  }
  return found;
}

function handoffFor(
  receipt: Receipt,
  run: readonly SkillName[],
  env: NodeJS.ProcessEnv,
  hasPostReview = false,
  sandbox?: SandboxSession,
  preview = false,
  testPlan?: ApprovedPlanFile,
  retried = false,
  environment: 'sandbox' | 'production' = 'sandbox',
): Handoff {
  const cli = bundledCli();
  const readiness = sessionReadiness(receipt, env, { environment, sandbox, managedMcp: false });
  return manualHandoff({
    env,
    client: receipt.client,
    skill: run[0]!,
    repo: receipt.repo,
    context: programPrompt(run, receipt, env, false, hasPostReview, sandbox, testPlan, retried, readiness),
    cliDir: cli.kind === 'bundled' ? cli.dir : null,
    platform: process.platform,
    preview,
    sandbox: sandbox?.kind === 'saved' || sandbox?.kind === 'connected',
  });
}

// Manual: the developer runs the program in their own agent and the files decide. I start no process.
async function manualSession(
  io: Prompter,
  receipt: Receipt,
  steps: Steps,
  run: readonly SkillName[],
  ready: Ready,
  opts: JourneyOptions,
  afterReview = false,
  addBaseline: { ready: boolean; skipReason: string | null } = { ready: false, skipReason: null },
): Promise<number> {
  const { env } = opts;
  const label = receipt.client ? CLIENT_LABEL[receipt.client] : null;
  const environment = journeyEnvironment(opts);
  receipt.context.readiness = sessionReadiness(receipt, env, { environment, sandbox: opts.sandbox, managedMcp: false });
  const session: SessionRun = { client: receipt.client, sessionId: null, skills: [...run], startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [receipt.program === 'add' ? 'only prior contract files were compared for this handoff' : 'I compared no files for this handoff'], checklist: [] };
  receipt.sessions.push(session);
  if (receipt.program === 'add') {
    session.priorContracts = priorContractSnapshot(receipt.repo);
    saveReceipt(receipt);
  }
  const { prompt, steps: todo } = handoffFor(receipt, run, env, addBaseline.ready, opts.sandbox, !!opts.workspace && !opts.workspace.section, opts.testPlan, Boolean(opts.retry), environment);
  const earlier = afterReview ? `Paste it into your earlier ${label} session, the one that ran Test, not the review session.` : '';
  let back: boolean | null;
  if (opts.workspace) {
    back = await opts.workspace.handoff(label, { prompt, steps: todo }, earlier);
  } else {
    io.say(io.bold(label ? `Use an existing ${label} session` : 'Use an existing coding agent'));
    if (earlier) io.say(`  ${earlier}`);
    todo.slice(0, 2).forEach((s, i) => io.say(`    ${i + 1}. ${s}`));
    for (const line of prompt.split('\n')) io.say(`         ${line}`);
    todo.slice(2).forEach((s, i) => io.say(`    ${i + 3}. ${s}`));
    io.say('  When you return, I read the files the skills wrote.');
    io.say();
    let lastEdit = { deliveryEdited: false, choicesEdited: false };
    const manualShortcuts: InteractiveShortcut<boolean | 'revised'>[] = [
      ...(programFor(receipt.program).asksChoices && receipt.context.choices ? [{
        key: 'e',
        label: 'Change an answer',
        run: async () => {
          const edited = await reviseReceiptChoices(io, receipt, opts, ready.bundle, currentProgress(receipt, steps).items, undefined, false);
          lastEdit = { deliveryEdited: edited.deliveryEdited, choicesEdited: edited.choicesEdited };
          return edited.changed || edited.agentChanged
            ? { kind: 'return' as const, value: 'revised' as const }
            : { kind: 'stay' as const };
        },
      }] : []),
      ...(ready.readinessDetails?.length ? [detailsShortcut<boolean | 'revised'>(io, ready.readinessDetails)] : []),
      privacyShortcut(io),
    ];
    const picked = await io.choose<boolean | 'revised'>(
      'Next',
      [
        { label: "I'm back: read the files", value: true },
        { label: `Stop here (resume later with \`${wizardCommandPrefix({ env })} resume\`)`, value: false },
      ],
      0,
      undefined,
      undefined,
      undefined,
      manualShortcuts,
    );
    if (picked === 'revised') {
      receipt.sessions.pop();
      io.say();
      return restartAfterEdit(receipt, opts, ready.bundle, currentProgress(receipt, steps).items, lastEdit);
    }
    back = picked;
  }
  io.say();
  checkPriorContracts(io, receipt.repo, session, !back);
  if (back || receipt.program !== 'add') session.endedAt = new Date().toISOString();
  if (!back) return finish(receipt, 'ready', `handed off to ${label ?? 'your coding agent'} at ${skillRoute(run[0]!).title}`);
  if (receipt.program === 'adopt' || receipt.program === 'add') {
    saveReceipt(receipt);
  }
  if (receipt.program === 'adopt' && ensureAdoptDraftVisual(receipt.repo, receipt.exclude, env)) {
    const prefix = wizardCommandPrefix({ env });
    io.say(`Generated draft visual fallback: ${PLAN_VISUAL} (Draft / Unapproved; review and approve ${INTEGRATION_PLAN} before running \`${prefix} test\` or \`${prefix} integrate\`).`);
    io.say();
  }
  const now = currentProgress(receipt, steps);
  const next = nextStep(now.items);
  const isAddPhase1 = receipt.program === 'add' && run[0] === 'straddle-plan';
  const isAddPhase2 = receipt.program === 'add' && run[0] !== 'straddle-plan';
  if (isAddPhase1) {
    const planStatus = planApprovalStatus(receipt.repo, receipt.exclude, ADD_PLAN, receipt.context.addCapability);
    if (planStatus.state !== 'approved') {
      finishUnapprovedAddPlan(io, receipt, planStatus);
      io.say();
      return printSessionReport(io, receipt, steps, now, ready, opts);
    }
    finish(receipt, 'ready', 'next: Integrate');
    if (opts.sandbox?.kind === 'plan') return printSessionReport(io, receipt, steps, now, ready, opts);
    return runSession(io, receipt, steps, 'straddle-integrate', ready, { ...opts, retry: false });
  }
  const cleanNoFileFinish = next !== null
    && now.items.every((p) => p.finished || (!skillRecordFor(p.skill, receipt.program) && !skillReportFor(p.skill, receipt.program) && run.includes(p.skill)));
  if (next === null && isAddPhase2) {
    await finalizeAddPhase2(io, receipt, ready, opts, addBaseline.skipReason);
    io.say();
  } else if (opts.sandbox && setupBlocked(run, now.items)) {
    finish(receipt, 'blocked', SETUP_BLOCKED);
  } else if (cleanNoFileFinish) {
    for (const item of now.items) if (!item.finished) Object.assign(item, { done: true, finished: true });
    finish(receipt, 'completed', 'every step is done', { env });
  } else {
    const pendingHash = receipt.context.planRevisionFor;
    if (pendingHash && !revisingIntegrationPlan(receipt) && planApprovalStatus(receipt.repo, receipt.exclude, MIGRATION_PLAN).hash !== pendingHash) {
      delete receipt.context.planRevisionFor;
    }
    finish(receipt, next ? 'ready' : 'completed', next ? `next: ${skillRoute(next).title}` : 'every step is done and on file', { env });
  }
  return printSessionReport(io, receipt, steps, now, ready, opts);
}

// ---------- Report ----------

function checklistFromBundle(bundle: Bundle, skill: SkillName): string[] {
  const dir = join(bundle.path, 'skills', skill, 'steps');
  if (!existsSync(dir)) return [];
  for (const file of readdirSync(dir).sort().reverse()) {
    const items = verifyChecklist(readFileSync(join(dir, file), 'utf8'));
    if (items.length) return items;
  }
  return [];
}

const NON_ACCOUNT_ID = /^(?:platform|direct|omitted|none|n\/a|-+|not\s+required)$/i;

function unwrapEvidenceValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^`[^`]+`$/.test(trimmed) ? trimmed.slice(1, -1).trim() : trimmed;
}

function safeEvidenceAccountId(value: string | undefined): string | null {
  const clean = unwrapEvidenceValue(value);
  if (!clean || NON_ACCOUNT_ID.test(clean)) return null;
  return safeDashboardResourceId(clean);
}

function printInStraddle(io: Prompter, receipt: Receipt, env: NodeJS.ProcessEnv): void {
  const evidenceFile = receipt.program === 'add' ? ADD_TEST_EVIDENCE : 'straddle-test-evidence.md';
  const evidence = readRepoFile(receipt.repo, evidenceFile, receipt.exclude);
  if (evidence.kind !== 'read') return;
  const run = latestTestRun(evidence.text);
  let accountId: string | null = null;
  let kind: DashboardPaymentKind | undefined;
  let id: string | null = null;
  if (run && !/offline synthetic/i.test(header(run, 'Target') ?? '')) {
    const fileHeader = evidence.text.split(/^## Run /m, 1)[0]!;
    const charge = safeDashboardPaymentId(unwrapEvidenceValue(header(fileHeader, 'Test charge')));
    id = charge ?? safeDashboardPaymentId(unwrapEvidenceValue(header(fileHeader, 'Test payout')));
    const resource = charge ? 'charge' : 'payout';
    const headerId = id?.toLowerCase();
    for (const row of tableRows(section(run, 'Server-side resources'))) {
      if (unwrapEvidenceValue(row.Resource)?.toLowerCase() !== resource) continue;
      const rowId = safeDashboardPaymentId(unwrapEvidenceValue(row.ID));
      if (!rowId) continue;
      if (headerId ? rowId.toLowerCase() !== headerId : !/^(?:created|reused)$/i.test(unwrapEvidenceValue(row['Created, reused, or observed']) ?? '')) continue;
      id ??= rowId;
      accountId = safeEvidenceAccountId(row['Acting account']);
      break;
    }
    if (id) kind = resource;
    accountId ??= safeEvidenceAccountId(header(run, 'Acting account')) ?? safeEvidenceAccountId(header(fileHeader, 'Acting account'));
  }
  if (!accountId) {
    const setup = readRepoFile(receipt.repo, 'straddle-setup.md', receipt.exclude);
    if (setup.kind === 'read') accountId = safeEvidenceAccountId(header(setup.text, 'Acting account'));
  }
  const payment = dashboardPaymentGuidance({ environment: 'sandbox', kind, id, accountId });
  const prefix = wizardCommandPrefix({ env });
  const accountFlag = accountId ? ` --account ${accountId}` : '';
  const cliRead = payment.direct && kind && id
    ? `${prefix} investigate ${kind} ${id} --env sandbox${accountFlag}`
    : `${prefix} investigate payments --env sandbox${accountFlag}`;
  io.say(io.bold('See it in Straddle'));
  row(io, 'Live read', cliRead);
  row(io, payment.direct ? (kind === 'payout' ? 'Test payout' : 'Test charge') : 'Payments', payment.url);
  if (!payment.direct) {
    io.say("  The test evidence names no safe charge or payout ID, so here's your payments list instead.");
  }
  io.say(`  ${payment.note}`);
  io.say();
}

// You end the program after Test without Go Live. The choice goes in events.jsonl for the plan Test is complete at, so
// Status, the status line and resume show the program finished until that plan changes.
function finishWithoutGoLive(io: Prompter, receipt: Receipt, planHash: string, env: NodeJS.ProcessEnv): number {
  const code = finish(receipt, 'completed', 'you finished after Test and skipped Go Live', { keepReviewBaseline: true, skippedPlanHash: planHash, env });
  const prefix = wizardCommandPrefix({ env });
  io.say(`Finished, without Go Live. \`${prefix} status\` and \`${prefix} resume\` now show the program as finished; if the plan changes, Go Live is back on the list. Run \`${prefix} go-live\` whenever you want the Production readiness review.`);
  const prSummary = generatePrSummary(receipt.repo, receipt.exclude, env);
  if (prSummary.ok) {
    io.say(prSummary.write.ok
      ? `PR summary written to ${PR_SUMMARY_FILE} (run \`${prefix} summary\` to regenerate or print it).`
      : `PR summary not written (${prSummary.write.reason}). Run \`${prefix} summary\` to print it.`);
  }
  return code;
}

const FINISH_HERE = 'Finish here (skip Go Live)';

function recordedSandboxIds(receipt: Receipt): { ids: string[]; leftOut: number; synthetic: string[] } {
  const { records, leftOut, synthetic } = extractRecordedSandboxIds(receipt.repo, receipt.exclude, receipt.program);
  return {
    ids: records.map((r) => `${r.file}: ${r.label} ${r.id}${r.origin ? ` (${r.origin})` : ''}`),
    leftOut,
    synthetic,
  };
}

function reportRows(receipt: Receipt, bundle: Bundle | null, env: NodeJS.ProcessEnv, prefix: string): [string, string][] {
  const prSummary = receipt.state === 'completed' ? generatePrSummary(receipt.repo, receipt.exclude, env) : null;
  const rows: [string, string][] = [['Reason', receipt.stateReason]];
  const capability = receipt.context.addCapability;
  if (receipt.program === 'add' && capability) rows.push(['Capability', `${ADD_CAPABILITY_SPECS[capability].label} (${capability})`]);
  rows.push(['Repository', sanitizeOneLine(receipt.repo)]);
  if (receipt.mode === 'manual') {
    rows.push(['Agent', `${receipt.client ? CLIENT_LABEL[receipt.client] : 'Your coding agent'}, ${names.manual}`]);
  } else if (receipt.client) {
    const plugin = receipt.pluginLoad === 'session' ? 'loaded for this session only' : receipt.pluginLoad ?? 'not ready';
    rows.push(['Agent', `${CLIENT_LABEL[receipt.client]}, plugin ${plugin}`]);
  }
  if (bundle) rows.push(['Skill bundle', bundleLabel(bundle)]);
  rows.push(['Run record', `${WIZARD_DIR}/receipt.json and ${WIZARD_DIR}/events.jsonl`]);
  if (readObservedEvents(eventsPath(receipt.repo)).events.length) rows.push(['Session log', `${prefix} log`]);
  if (prSummary?.ok) {
    rows.push(['PR summary', prSummary.write.ok
      ? `${PR_SUMMARY_FILE} (run \`${prefix} summary\` to regenerate)`
      : `not written (${prSummary.write.reason}); run \`${prefix} summary\` to print`]);
  }
  return rows;
}

function printReportRecovery(io: Prompter, receipt: Receipt, now: Progress, recovery: StopRecovery) {
  const suppressGoLiveGapText = Boolean(
    io.reportLook && recovery.step === 'straddle-go-live' && recovery.kind === 'step-blocked'
    && receipt.sessions.some((s) => s.skills.includes('straddle-go-live'))
    && readRepoFile(receipt.repo, 'straddle-go-live-report.md', receipt.exclude).kind === 'read',
  );
  const asksWrites = now.items.some((p) => !p.finished && skillRoute(p.skill).sendsStraddleRequests);
  const effectiveRecovery: StopRecovery = {
    ...recovery,
    ...(suppressGoLiveGapText ? {
      summary: 'Go Live reported blocking gaps in straddle-go-live-report.md.',
      action: 'Resolve the blocking items in straddle-go-live-report.md below, then re-run Go Live.',
      recheckItems: ['Go Live readiness review (straddle-go-live-report.md)'],
    } : {}),
    ...(!asksWrites && recovery.kind !== 'complete' ? {
      permissionNote: 'Retrying resumes from this step without repeating the interview. It does not approve a plan or grant permission to edit files.',
    } : {}),
  };
  for (const line of formatStopRecoveryLines(effectiveRecovery, 'plain')) io.say(line);
  io.say();
}

function printRunChanges(io: Prompter, receipt: Receipt) {
  const changed = [...new Set(receipt.sessions.flatMap((s) => s.changedFiles))].sort();
  io.say(io.bold('Changed files (I compared them before and after each session)'));
  for (const file of changed.length ? changed : ['none']) io.say(`  ${sanitizeOneLine(file)}`);
  for (const limit of new Set(receipt.sessions.flatMap((s) => s.evidenceLimits))) io.say(`  Not a complete list: ${sanitizeOneLine(limit)}`);
  io.say();
  io.say(io.bold('Server-side resources'));
  const { ids, leftOut, synthetic } = recordedSandboxIds(receipt);
  if (ids.length) {
    io.say("  The Wizard created or enabled none. Your agent recorded these Sandbox IDs; I didn't verify them:");
    for (const id of ids) io.say(`    ${id}`);
  } else {
    const idSources = receipt.program === 'add' ? ADD_RECORDED_IDS : RECORDED_IDS;
    io.say(`  The Wizard created or enabled none. Your agent recorded no Sandbox IDs in ${idSources.map(([file]) => file).join(' or ')}.`);
  }
  if (leftOut) io.say(`  I left out ${leftOut === 1 ? "1 row that doesn't" : `${leftOut} rows that don't`} look like a Sandbox resource record.`);
  for (const file of synthetic) io.say(`  ${file} records an offline synthetic target, so I list none of its records as Sandbox IDs.`);
  io.say(io.bold('Checks'));
  io.say('  I ran no test and sent no Straddle request beyond any Sandbox access check you approved. The checks your agent reports running are its own.');
  io.say();
}

function printVerification(io: Prompter, receipt: Receipt, now: Progress, bundle: Bundle | null) {
  const printed = receipt.sessions.findLast((s) => s.checklist.length);
  let items = printed?.checklist;
  let source = 'as your agent last printed it';
  if (!items) {
    if (!bundle) return;
    // Use the last finished step this run covered, or one with no file to say so (Audit, Get started).
    const ran = now.items.findLast((p) => (p.finished || p.record === null) && !p.skipped && receipt.sessions.some((s) => s.skills.includes(p.skill)))?.skill;
    if (!ran) return;
    items = checklistFromBundle(bundle, ran);
    if (!items.length) return;
    source = `from the ${ran} ${bundle.skills[ran]?.version ?? ''} skill; ${receipt.mode === 'manual' ? "I can't see what your agent printed" : "your agent didn't print it"}`;
  }
  io.say(io.bold(`Verify before merging (${source})`));
  if (io.reportLook) io.sayMarkdown(items.join('\n'));
  else for (const item of items) io.say(`  ${sanitizeOneLine(item)}`);
  io.say();
}

function printRunEvidence(io: Prompter, receipt: Receipt, now: Progress) {
  const evidence = (receipt.program === 'add' ? [...ADD_CONTRACT_FILES, REVIEW_REPORT] : [...CONTRACT_FILES, REVIEW_REPORT]).filter((f) => existsSync(join(receipt.repo, f)));
  if (evidence.length) {
    io.say(io.bold('Evidence'));
    for (const f of evidence) io.say(`  ${f}`);
    io.say();
  }
  const testFile = now.items.some((p) => p.skill === 'straddle-test') ? skillRecordFor('straddle-test', receipt.program)?.file : undefined;
  const testEvidence = testFile ? readRepoFile(receipt.repo, testFile, receipt.exclude) : null;
  const appRows = testEvidence?.kind === 'read' ? runningAppRows(testEvidence.text) : [];
  if (appRows.length) {
    io.say(io.bold(`Running-app checks (${testFile})`));
    for (const { flow, verdict } of appRows) io.say(`  Running app: ${flow} — ${verdict}`);
    io.say();
  }
}

async function printSkillReport(io: Prompter, name: string, file: string, text: string) {
  const title = `${name} report (${file})`;
  const plain = () => {
    io.say(io.bold(title));
    io.sayMarkdown(text);
  };
  if (file === AUDIT_REPORT && shouldUseTuiScrollback(io.scrollback)) {
    await sayReport(io, auditFindingsScrollbackDocument(text, title), plain);
  } else {
    plain();
  }
  io.say();
}

async function printSkillReports(io: Prompter, receipt: Receipt) {
  if (!io.reportLook) return false;
  let showedGoLive = false;
  for (const skill of new Set(receipt.sessions.flatMap((s) => s.skills))) {
    const file = skillReportFor(skill, receipt.program);
    if (!file) continue;
    const report = readRepoFile(receipt.repo, file, receipt.exclude);
    if (report.kind !== 'read') continue;
    if (file === 'straddle-go-live-report.md') showedGoLive = true;
    await printSkillReport(io, skillRoute(skill).title, file, report.text);
  }
  if (receipt.sessions.some((s) => s.role === 'review' || s.skills.includes('straddle-go-live'))) {
    const reviewReport = readRepoFile(receipt.repo, REVIEW_REPORT, receipt.exclude);
    if (reviewReport.kind === 'read') await printSkillReport(io, 'Payment review', REVIEW_REPORT, reviewReport.text);
  }
  return showedGoLive;
}

function printGoLiveGaps(io: Prompter, receipt: Receipt) {
  const goLive = readRepoFile(receipt.repo, 'straddle-go-live-report.md', receipt.exclude);
  if (goLive.kind === 'read') {
    io.say(io.bold('Go Live gaps (straddle-go-live-report.md)'));
    const gaps = section(goLive.text, 'Blocking gaps').filter((l) => l.trim().startsWith('|'));
    for (const line of gaps.length ? gaps : [`Status: ${header(goLive.text, 'Status') ?? 'not recorded'}`]) io.say(`  ${sanitizeOneLine(line.trim())}`);
    io.say();
  }
}

function printCompletedNext(io: Prompter, receipt: Receipt, now: Progress, prefix: string) {
  // A file can say done while the agent's latest handoff disagrees, as when the client refused the rewrite.
  const contradicted = now.items.filter((p) => p.finished && !p.done && !p.skipped && p.reported);
  for (const p of contradicted) {
    const file = skillRecordFor(p.skill, receipt.program)!.file;
    const status = p.reported!.kind === 'abort' ? 'STRADDLE_ABORT' : p.reported!.status ?? 'no status';
    io.say(`${file} says done, but your agent reported ${sanitizeOneLine(status)}; check that ${file} was rewritten.`);
  }
  if (contradicted.length) return;
  if (receipt.program !== 'integration') io.say('Next: review the changed files and the checklist before you merge.');
  else if (now.items.some((p) => p.skipped)) io.say(`That's the program, finished without Go Live: your integration is built and tested in Sandbox. Review the changed files and the checklist before you merge, and run \`${prefix} go-live\` when you want the Production readiness review.`);
  else io.say("That's the whole program: your integration is built, tested in Sandbox, and reviewed for Go Live. Review the changed files and the checklist before you merge.");
}

async function printResumeNext(io: Prompter, receipt: Receipt, now: Progress, next: SkillName | null, env: NodeJS.ProcessEnv, prefix: string) {
  const where = next ? ` at ${skillRoute(next).title}` : '';
  const asksWrites = now.items.some((p) => !p.finished && skillRoute(p.skill).sendsStraddleRequests);
  const reopen = receipt.mode === 'manual' ? `I'll read the files and tell you what to paste${where}` : `I'll reopen the session${where}`;
  const nextLine = receipt.state === 'ready'
    ? `Next: run \`${prefix} resume\` and ${reopen}.`
    : `Next: fix what stopped the run (${sanitizeOneLine(receipt.stateReason)}), then run \`${prefix} resume\` and ${reopen}.${asksWrites ? " Approvals from before don't count there, so every Sandbox write is asked again." : ''}`;
  const skippable = goLiveSkippable(now.items);
  if (skippable) {
    io.say("Test is done, and Go Live is the only step left. If you're not going to Production now, you can finish here.");
    active.settled = EXIT_CODE[receipt.state];
    const finishHere = await io.choose('Next', [{ label: `Resume at Go Live later (run \`${prefix} resume\`)`, value: false }, { label: FINISH_HERE, value: true }], 0);
    io.say();
    if (finishHere) return finishWithoutGoLive(io, receipt, skippable, env);
  }
  io.say(nextLine);
  return EXIT_CODE[receipt.state];
}

async function printReport(
  io: Prompter,
  receipt: Receipt,
  now: Progress,
  bundle: Bundle | null,
  env: NodeJS.ProcessEnv,
  reportOpts: { readonly leadRecovery?: boolean; readonly environment?: 'sandbox' | 'production'; readonly sandbox?: SandboxSession } = {},
): Promise<number> {
  const prefix = wizardCommandPrefix({ env });
  const title = `Straddle Wizard report: ${receipt.program} program, ${receipt.state}`;
  const rows = reportRows(receipt, bundle, env, prefix);
  const stopped = receipt.state === 'blocked' || receipt.state === 'aborted';
  if ((reportOpts.leadRecovery ?? !io.isInteractive) && stopped) {
    const { recovery } = diagnoseSavedStop(receipt, {
      items: now.items, env, sandbox: reportOpts.sandbox, environment: reportOpts.environment,
    });
    printReportRecovery(io, receipt, now, recovery);
  }
  const observed = observedRun(receipt);
  await printRun(io, { title, rows, now, observed, program: receipt.program, plainStepsHeading: true });
  io.say(`  ${observed ? HANDOFF_LEGEND : FILE_LEGEND}`);
  io.say();
  printRunChanges(io, receipt);
  printVerification(io, receipt, now, bundle);
  printInStraddle(io, receipt, env);
  printRunEvidence(io, receipt, now);
  const next = nextStep(now.items);
  const showedGoLive = await printSkillReports(io, receipt);
  if (next === 'straddle-go-live' && !showedGoLive) printGoLiveGaps(io, receipt);
  if (receipt.state === 'completed') {
    printCompletedNext(io, receipt, now, prefix);
  } else if (auditFollowUp) {
    io.say(`Next: ${retryAudit(env)}`);
  } else if (receipt.program === 'add' && next === null) {
    io.say(`Next: your additive changes stay in place. Commit them and run \`${prefix} review --base <ref>\` to run the payment review.`);
  } else if (reportOpts.sandbox?.kind === 'plan' && stopped) {
    io.say(`Next: fix what stopped the run (${sanitizeOneLine(receipt.stateReason)}), then run \`${prefix} plan\` to retry Plan without credentials.`);
  } else {
    return printResumeNext(io, receipt, now, next, env, prefix);
  }
  return EXIT_CODE[receipt.state];
}

// ---------- Entry points ----------

const SETTLED_CHOICE_KEYS = ['products', 'integrationType', 'sdk'] as const;

function hasSettledChoiceConflict(
  choices: Choices | null | undefined,
  planLog: PlanDecisionLog,
  choicesChanged: boolean,
): boolean {
  return Boolean(choices && SETTLED_CHOICE_KEYS.some((key) =>
    (choices[key] !== 'not decided' || choicesChanged) && differsFromPlan(key, choices, planLog)));
}

function planRevisionTarget(
  receipt: Receipt,
  delivery: DeliveryDecision,
  items: readonly StepProgress[],
  planLog: PlanDecisionLog,
  choicesChanged = false,
): { skill: SkillName; hash: string } | null {
  const deliveryConflict = delivery.conflicts.some((c) => c.kind === 'plan');
  const choiceConflict = hasSettledChoiceConflict(receipt.context.choices, planLog, choicesChanged || Boolean(receipt.context.planRevisionFor));
  if (!deliveryConflict && !choiceConflict) return null;
  const planFile = deliveryConflict && delivery.planOrigin === 'migration-plan' ? MIGRATION_PLAN : INTEGRATION_PLAN;
  const legacyAdopted = planFile === INTEGRATION_PLAN && isAdoptedReceipt(receipt);
  const approval = planApprovalStatus(receipt.repo, receipt.exclude, planFile, undefined, legacyAdopted);
  if (approval.state !== 'approved' || !approval.hash) return null;
  const reviseSkill: SkillName = planFile === MIGRATION_PLAN ? 'straddle-migrate' : 'straddle-plan';
  const reviseIndex = items.findIndex((p) => p.skill === reviseSkill);
  if (reviseIndex < 0 || !items[reviseIndex]!.finished) return null;
  return { skill: reviseSkill, hash: approval.hash };
}

function activePlanRevision(
  receipt: Receipt,
  delivery: DeliveryDecision,
  items: readonly StepProgress[],
  deliveryChanged: boolean,
  planLog: PlanDecisionLog,
  choicesChanged = false,
): { skill: SkillName; hash: string } | null {
  const target = planRevisionTarget(receipt, delivery, items, planLog, choicesChanged);
  if (!target) return null;
  return deliveryChanged || choicesChanged || receipt.context.planRevisionFor === target.hash ? target : null;
}

export function pendingSkillsFor(items: readonly StepProgress[], reviseSkill?: SkillName, startOverride?: SkillName): SkillName[] {
  const startIndex = startOverride ? items.findIndex((item) => item.skill === startOverride) : 0;
  const reviseIndex = reviseSkill ? items.findIndex((item) => item.skill === reviseSkill) : -1;
  return items.filter((item, index) =>
    (index >= startIndex && (!item.finished || item.skill === startOverride)) || (reviseIndex >= 0 && index >= reviseIndex)
  ).map((item) => item.skill);
}

async function gateRevision(opts: JourneyOptions, receipt: Receipt, items: readonly StepProgress[], skill?: SkillName): Promise<JourneyOptions | number> {
  if (opts.sandbox && journeyEnvironment(opts) === 'sandbox') return opts;
  const skills = pendingSkillsFor(items, skill);
  const gated = skill ? await gateProduction(opts, skills, `Resume (${stepTitles(skills)})`) : opts;
  if (typeof gated === 'number') return gated;
  return prepareSandbox(gated, skills, false, receipt);
}

function saveRevision(
  receipt: Receipt,
  items: readonly StepProgress[],
  edit: { deliveryEdited: boolean; choicesEdited?: boolean },
): SkillName | undefined {
  const { delivery, planLog } = repoDelivery(receipt.repo, receipt.exclude, receipt.context);
  const target = activePlanRevision(receipt, delivery, items, edit.deliveryEdited, planLog, edit.choicesEdited);
  if (target) receipt.context.planRevisionFor = target.hash;
  else delete receipt.context.planRevisionFor;
  saveReceipt(receipt);
  return target?.skill;
}

async function restartAfterEdit(
  receipt: Receipt,
  opts: JourneyOptions,
  bundle: Bundle,
  items: readonly StepProgress[],
  edit: { deliveryEdited: boolean; choicesEdited?: boolean },
): Promise<number> {
  const reviseStep = saveRevision(receipt, items, edit);
  const prepared = await gateRevision(opts, receipt, items, reviseStep);
  if (typeof prepared === 'number') return prepared;
  const updated = { ...prepared, client: receipt.client ?? undefined, mode: receipt.mode ?? undefined };
  const inspect = createClientInspector(updated.env, bundle, updated.workspace?.checked);
  return runProgram(updated.io, receipt, updated, receipt.context.providers ?? [], inspect, bundle, reviseStep);
}

async function reviseReceiptChoices(
  io: Prompter,
  receipt: Receipt,
  opts: JourneyOptions,
  bundle: Bundle,
  items: readonly StepProgress[],
  facts?: RepoFacts,
  saveChanges = true,
): Promise<{ changed: boolean; agentChanged: boolean; deliveryEdited: boolean; choicesEdited: boolean; reviseStep?: SkillName }> {
  const savedChoice = savedDelivery(receipt.context);
  const initialDelivery = repoDelivery(receipt.repo, receipt.exclude, receipt.context, { saved: savedChoice });
  const legacyAdopted = isAdoptedReceipt(receipt);
  const planDone = items.some((p) => p.skill === 'straddle-plan' && p.finished);
  const approval = planDone
    ? planApprovalStatus(receipt.repo, receipt.exclude, INTEGRATION_PLAN, receipt.context.addCapability, legacyAdopted)
    : null;
  const settled = approval?.state === 'approved' && approval.hash !== receipt.context.planRevisionFor
    ? initialDelivery.planLog.settled : undefined;
  const savedSdk = planChoice('sdk', settled?.sdk);
  const state: PlainDraftState = {
    products: planChoice('products', settled?.products) ?? receipt.context.choices?.products,
    integrationType: planChoice('integrationType', settled?.integrationType) ?? receipt.context.choices?.integrationType,
    sdk: savedSdk ?? receipt.context.choices?.sdk,
    sdkSource: savedSdk ? 'developer' : receipt.context.sdkSource ?? (receipt.context.choices?.sdk ? 'developer' : 'detected'),
    selectedDelivery: savedChoice?.source === 'developer' ? savedChoice : null,
    deliveryEdited: false,
    choicesEdited: false,
    client: receipt.client ?? (receipt.mode === 'manual' ? 'existing' : undefined),
    mode: receipt.mode ?? undefined,
  };
  const currentDelivery = () => resolveDelivery({
    planRow: initialDelivery.planLog.byKey.notificationPath,
    migrationPath: initialDelivery.migrationPath,
    saved: state.selectedDelivery,
    usage: receipt.context.straddleUsage,
  });
  const baseline = plainDraftSnapshot(state, receipt.context, initialDelivery.delivery);
  const inspect = createClientInspector(opts.env, bundle);
  const result = await revisePlainAnswers({
    io,
    opts,
    context: receipt.context,
    state,
    baseline,
    currentDelivery,
    planLog: initialDelivery.planLog,
    planApproved: approval?.state === 'approved',
    facts,
    agentControl: { bundle, inspect },
  });
  if (result.changed && state.products && state.integrationType && state.sdk) {
    const persisted = persistDelivery(state.selectedDelivery);
    receipt.context.choices = {
      products: state.products,
      integrationType: state.integrationType,
      sdk: state.sdk,
      notificationPath: persisted.notificationPath,
    };
    receipt.context.notificationSource = persisted.notificationSource;
    receipt.context.sdkSource = state.sdkSource;
  }
  if (result.agentChanged && state.client && state.mode) {
    receipt.client = state.client === 'existing' ? null : state.client;
    receipt.mode = state.mode;
  }
  if ((result.changed || result.agentChanged) && saveChanges) {
    if (items.length) return { ...result, reviseStep: saveRevision(receipt, items, result) };
    saveReceipt(receipt);
  }
  return result;
}

function resumeStart(items: readonly StepProgress[], computedStart: SkillName | null, reviseFrom: SkillName | null): SkillName | null {
  if (!reviseFrom) return computedStart;
  const reviseIndex = items.findIndex((p) => p.skill === reviseFrom);
  if (reviseIndex < 0) return computedStart;
  if (!computedStart) return reviseFrom;
  const nextIndex = items.findIndex((p) => p.skill === computedStart);
  return nextIndex >= 0 && nextIndex < reviseIndex ? computedStart : reviseFrom;
}

async function ensureUpfrontReadiness(
  io: Prompter,
  receipt: Receipt,
  opts: JourneyOptions,
  bundle: Bundle,
  pendingSkills: readonly SkillName[],
): Promise<{ readonly opts: JourneyOptions; readonly resolvedMcp?: ResolvedManagedMcp } | number> {
  const environment = journeyEnvironment(opts);
  if (receipt.context.envWriteDecision && !currentEnvWriteDecision(receipt)) delete receipt.context.envWriteDecision;
  for (; ;) {
    const plan = upfrontSetupPlan({
      repo: receipt.repo,
      env: opts.env,
      skills: pendingSkills,
      environment,
      resolvedBundle: bundle,
      client: receipt.client,
      mode: receipt.mode,
      sandbox: opts.sandbox,
      previousReadiness: opts.upfrontReadiness ?? receipt.context.readiness,
      expectedModel: receipt.context.choices?.integrationType,
      envWriteDecision: receipt.context.envWriteDecision,
      keyReplaced: opts.keyReplaced,
    });
    const mcpDetail = !plan.reconciled.invalidated && plan.reconciled.snapshot.apiMcp === 'unavailable'
      ? opts.upfrontMcpDetail : undefined;
    const resolvedMcp: ResolvedManagedMcp | undefined =
      mcpDetail
        ? { checked: true, detail: mcpDetail }
        : (plan.managedMcp !== undefined || plan.managedMcpUnsupportedReason !== undefined)
          ? { checked: true, server: plan.managedMcp, unsupportedReason: plan.managedMcpUnsupportedReason }
          : undefined;
    if (plan.reconciled.invalidateEnvWriteDecision) delete receipt.context.envWriteDecision;
    const planOnly = () => {
      selectPlanOnly(opts, receipt, plan.session);
      saveReceipt(receipt);
      return { opts };
    };
    if (plan.conflicts.length > 0) {
      const config = straddleConfiguration(opts.env, receipt.repo, environment);
      receipt.context.readiness = plan.reconciled.snapshot;
      const hasShellConfigConflict = plan.conflicts.some((c) => c.kind !== 'account-conflict');
      let reason: string;
      if (hasShellConfigConflict && config.errors.length > 0 && pendingSkills.length > 0) {
        printConfigurationError(io, config.errors, opts.env, [], pendingSkills[0]!);
        reason = `configuration error: ${config.errors.join('; ')}`;
      } else {
        reason = plan.conflicts.map((c) => c.detail).join('; ');
        io.say(`Configuration error (Sandbox conflict, zero network requests sent): ${reason}`);
        io.say();
      }
      if (await planAfterConflict(opts, plan, reason)) return planOnly();
      return finish(receipt, 'blocked', reason);
    }
    if (plan.actions.length === 0 || opts.upfrontChoiceMade || mcpDetail || (!opts.yes && (!io.isInteractive || opts.noInput || isCiEnv(opts.env)))) {
      receipt.context.readiness = plan.reconciled.snapshot;
      return { opts, resolvedMcp };
    }
    if (!opts.yes) {
      io.say(io.bold('Check Sandbox access before starting'));
      for (const line of plan.offlineSummary) io.say(`  ${sanitize(line)}`);
      io.say('  Will run:');
      for (const line of plan.actionSummary) io.say(`    • ${sanitize(line)}`);
      const declineNote = 'Declining sends zero network requests for these Sandbox checks.';
      io.say(`  ${declineNote}`);
      io.say(`  ${plan.separateApprovalsNote}`);
      const title = 'Check Sandbox access before starting?';
      const picked = await askReadiness<'run' | 'plan' | 'skip' | 'cancel'>(opts, title, setupReadinessView(plan, {
        title,
        notices: [declineNote],
        actions: [
          { label: 'Run Sandbox checks', value: 'run' },
          ...(plan.planOnlyAvailable ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
          { label: 'Continue without checking', value: 'skip' },
          { label: 'Cancel', value: 'cancel' },
        ],
      }));
      io.say();
      if (!picked || picked === 'cancel') return finish(receipt, 'aborted', 'you cancelled upfront Sandbox setup');
      if (picked === 'plan') return planOnly();
      if (picked === 'skip') {
        receipt.context.readiness = plan.reconciled.snapshot;
        saveReceipt(receipt);
        return { opts, resolvedMcp };
      }
    }
    const result = await runApprovedChecks(opts, plan, {
      repo: receipt.repo,
      expectedModel: receipt.context.choices?.integrationType,
    });
    if (result.cancelled) return finish(receipt, 'aborted', 'you cancelled upfront Sandbox setup');
    receipt.context.readiness = result.snapshot;
    if (result.invalidateEnvWriteDecision) delete receipt.context.envWriteDecision;
    saveReceipt(receipt);
    if (result.ok) {
      if (result.mcpDetail) {
        io.say(`  Managed API MCP unavailable (${sanitize(result.mcpDetail)}). Continuing with verified CLI.`);
        io.say();
        return { opts, resolvedMcp: { checked: true, detail: result.mcpDetail } };
      }
      return { opts, resolvedMcp };
    }
    if (result.conflict) {
      const reason = result.failureReason ?? result.conflict.detail;
      io.say(`Sandbox verification stopped: ${reason}`);
      io.say();
      if (await planAfterConflict(opts, plan, reason)) return planOnly();
      return finish(receipt, 'blocked', reason);
    }
    const detail = result.failureReason ?? 'Sandbox readiness check failed.';
    io.say(`Sandbox check did not pass: ${detail}`);
    io.say();
    if (opts.yes || !io.isInteractive) return { opts, resolvedMcp };
    const recover = await askReadiness<'retry' | 'plan' | 'skip' | 'cancel'>(opts, 'Next', setupReadinessView(plan, {
      title: 'Sandbox check did not pass',
      completed: result.completed,
      current: result.current,
      failureReason: detail,
      actions: [
        { label: 'Retry Sandbox checks', value: 'retry' },
        ...(plan.planOnlyAvailable ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
        { label: 'Continue without verified Sandbox access', value: 'skip' },
        { label: 'Cancel', value: 'cancel' },
      ],
    }));
    io.say();
    if (recover === 'retry') {
      opts = { ...opts, keyReplaced: false, upfrontReadiness: undefined };
      continue;
    }
    if (recover === 'plan') return planOnly();
    if (recover === 'skip') return { opts, resolvedMcp };
    return finish(receipt, 'aborted', 'you cancelled after Sandbox check failure');
  }
}

async function runProgram(
  io: Prompter,
  receipt: Receipt,
  opts: JourneyOptions,
  providers: readonly string[],
  inspect: ClientInspector,
  bundle: Bundle,
  reviseFrom?: SkillName,
  startOverride?: SkillName,
): Promise<number> {
  active.receipt = receipt;
  active.settled = null;
  const steps = stepCounts(bundle, programSkills(receipt.program, providers));
  const initialProgress = currentProgress(receipt, steps);
  const overrideStart = startOverride && steps.some((s) => s.skill === startOverride) ? startOverride : null;
  const computedStart = overrideStart ?? (steps.length === 1 ? steps[0]!.skill : nextStep(initialProgress.items));
  const revise = reviseFrom && steps.some((s) => s.skill === reviseFrom) ? reviseFrom : null;
  const plannedStart = resumeStart(initialProgress.items, computedStart, revise);
  const pendingForSetup = plannedStart ? pendingSkillsFor(initialProgress.items, revise ?? undefined, plannedStart) : [];
  let resolvedMcp: ResolvedManagedMcp | undefined;
  if (plannedStart) {
    const prepared = await ensureUpfrontReadiness(io, receipt, opts, bundle, pendingForSetup);
    if (typeof prepared === 'number') {
      if (receipt.state === 'blocked') {
        const recovered = await offerInteractiveStopRecovery(io, receipt, opts, { now: initialProgress, bundle, step: plannedStart });
        if (recovered !== null) return recovered;
      }
      return prepared;
    }
    opts = prepared.opts;
    resolvedMcp = prepared.resolvedMcp;
  }
  const ready = await ensureReady(io, receipt, opts, inspect, bundle, resolvedMcp);
  if (typeof ready === 'number') {
    if (receipt.state === 'blocked') {
      const recovered = await offerInteractiveStopRecovery(io, receipt, opts, { bundle, step: startOverride });
      if (recovered !== null) return recovered;
    }
    io.say(`Fix that, then run \`${wizardCommandPrefix(opts)} resume\` and I'll pick up from there.`);
    return ready;
  }
  saveReceipt(receipt);
  const now = currentProgress(receipt, steps);
  const start = resumeStart(now.items, overrideStart ?? (steps.length === 1 ? steps[0]!.skill : nextStep(now.items)), revise);
  if (!start) {
    if (receipt.program === 'add') await finalizeAddPhase2(io, receipt, ready, opts, null);
    else finish(receipt, 'completed', 'every step is done and on file', { keepReviewBaseline: now.items.some((p) => p.skipped), env: opts.env });
    return printReport(io, receipt, now, ready.bundle, opts.env, {
      environment: journeyEnvironment(opts),
      sandbox: opts.sandbox,
    });
  }
  return runSession(io, receipt, steps, start, ready, opts, revise ?? undefined);
}

function existingContractFiles(repo: string): string[] {
  return CONTRACT_FILES.filter((f) => existsSync(join(repo, f)));
}

function existingAddContractFiles(repo: string): string[] {
  return ADD_CONTRACT_FILES.filter((f) => existsSync(join(repo, f)));
}

function formatWorkspaceStack(app: WorkspaceApp): string {
  return app.framework !== 'unknown' ? `${app.language}, ${app.framework}` : app.language;
}

function programCommandArgs(program: ProgramName, addCapability?: AddCapability): string[] {
  if (program === 'integration') return [];
  if (program === 'add') return addCapability ? ['add', addCapability] : ['add'];
  if (program.startsWith('skill:')) return ['skill', 'run', program.slice('skill:'.length)];
  return [program];
}

function resolveSubprojectDir(repo: string, appPath: string): string | null {
  try {
    const rootReal = realpathSync(repo);
    let current = repo;
    for (const seg of appPath.split('/')) {
      current = join(current, seg);
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    const candidateReal = realpathSync(current);
    if (candidateReal === rootReal || !candidateReal.startsWith(rootReal + sep)) return null;
    return current;
  } catch {
    return null;
  }
}

function scopeExcludes(exclude: readonly string[], picked: string): string[] {
  const scoped = new Set<string>(exclude);
  for (const raw of exclude) {
    const normalized = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    // The app boundary can land at a slash or inside a globstar. In the latter
    // case the same ** can still consume more of the path below the app.
    for (const { 0: token, index } of normalized.matchAll(/\*\*|\//g)) {
      const globstar = token === '**';
      if (!globstar && normalized.endsWith('**', index)) continue;
      const head = normalized.slice(0, globstar ? index + 2 : index);
      if (new RegExp(globPattern(head)).test(picked)) {
        scoped.add(normalized.slice(globstar ? index : index + 1));
      }
    }
  }
  return [...scoped];
}

async function resolveWorkspaceTarget(opts: JourneyOptions, commandArgs: readonly string[]): Promise<JourneyOptions | number> {
  if (opts.explicitDir) return opts;
  if (loadReceipt(opts.repo).kind !== 'none' || existingContractFiles(opts.repo).length > 0) return opts;
  const apps = discoverWorkspaceApps(opts.repo, opts.exclude);
  if (apps.length < 2) return opts;

  const { io } = opts;
  if (opts.yes) {
    io.say(`Found ${apps.length} workspace apps in this repository:`);
    for (const app of apps) io.say(`  ${sanitizeOneLine(app.path)}  ${formatWorkspaceStack(app)}`);
    const example = apps.find((app) => app.path === sanitizeOneLine(app.path));
    let hint = 'Re-run with --dir and make any --exclude paths relative to that app.';
    if (example && opts.exclude.every((glob) => glob === sanitizeOneLine(glob))) {
      const excludes = scopeExcludes(opts.exclude, example.path).flatMap((glob) => ['--exclude', glob]);
      const [bin, ...prefixArgs] = wizardCommandTokens(opts);
      const command = displayCommand({ bin: bin!, args: [...prefixArgs, ...commandArgs, '--dir', example.path, ...excludes] });
      hint = `Re-run with --dir, for example: ${command}`;
    }
    io.say(`Non-interactive mode (--yes) won't guess a target app. ${hint}`);
    return 2;
  }

  const options = apps.map((app) => {
    const subDir = resolveSubprojectDir(opts.repo, app.path);
    const hasSaved = subDir !== null && loadReceipt(subDir).kind === 'found';
    const stack = formatWorkspaceStack(app);
    return {
      label: sanitizeOneLine(app.path),
      value: app.path as string | null,
      hint: hasSaved ? `${stack}, saved run` : stack,
    };
  });
  const picked = await io.choose('Which workspace app should I work in?', [
    ...options,
    { label: 'Cancel', value: null },
  ]);
  io.say();
  if (picked === null) {
    io.say("Cancelled. I haven't saved or changed anything.");
    return 130;
  }
  const subRepo = resolveSubprojectDir(opts.repo, picked);
  if (!subRepo) {
    io.say(sanitizeOneLine(`I can't use ${picked}: it is no longer a directory inside this repository.`));
    return 1;
  }
  return { ...opts, repo: subRepo, exclude: scopeExcludes(opts.exclude, picked) };
}

async function printSaved(io: Prompter, receipt: Receipt, now: Progress): Promise<void> {
  const rows: [string, string][] = [
    ['Updated', receipt.updatedAt],
    ['Agent', receipt.client ? CLIENT_LABEL[receipt.client] : receipt.mode === 'manual' ? 'Your coding agent' : 'not chosen'],
    ['Mode', receipt.mode ? names[receipt.mode] : "not chosen yet; I'll ask"],
    ['Language', answerText(receipt.context.language, [])],
    ['Framework', answerText(receipt.context.framework, [])],
  ];
  if (receipt.program === 'add' && receipt.context.addCapability) {
    rows.push(['Capability', `${ADD_CAPABILITY_SPECS[receipt.context.addCapability].label} (${receipt.context.addCapability})`]);
  }
  rows.push(['Choices', choicesText(receipt)]);
  if (receipt.exclude.length) rows.push(['Never opened', receipt.exclude.join(', ')]);
  const title = `Saved run: ${receipt.program} program, ${receipt.state}: ${receipt.stateReason}`;
  await printRun(io, { title, rows, now, observed: observedRun(receipt), program: receipt.program });
  io.say("  Sandbox write approvals from earlier sessions don't carry over. A recorded plan approval does, while the plan is unchanged.");
  io.say('  I recheck the skills, your agent and your files before we continue.');
  io.say();
}

function savedProgress(receipt: Receipt, providers: readonly string[]): Progress {
  return currentProgress(receipt, programSkills(receipt.program, providers).map((skill) => ({ skill, total: 0 })));
}

// The run's providers and bank connection as recorded when it started, so Migrate replacing Plaid Transfer calls
// doesn't drop Migrate from the run. A receipt saved before the Wizard recorded them started under the earlier rule,
// where a declared Plaid always added Migrate, so it keeps that program and gets only the bank connection from the
// repo now. Resume records them; status and Manual's next step read the same values without saving.
function withRunFacts(receipt: Receipt): Receipt {
  if (receipt.context.providers) return receipt;
  const facts = discover(receipt.repo, receipt.exclude);
  // Historical receipts saved before `providers` existed could only have started under manifest-declared providers
  // from the pre-CSG-Forte provider set (including Plaid before Link-only filtering), never source-only detections.
  const legacyProviders: ProviderName[] = manifestDeclaredProviders(facts).filter((p) => p !== 'csg-forte');
  const legacyDetails = facts.providerDetails.filter((d) => legacyProviders.includes(d.name));
  return {
    ...receipt,
    context: {
      ...receipt.context,
      providers: legacyProviders,
      providerDetails: legacyDetails,
      bankLink: facts.bankLink,
      ...(facts.bankLinks?.length ? { bankLinks: facts.bankLinks } : {}),
    },
  };
}


export interface RetryStepOptions {
  readonly reconnectSandbox?: boolean;
  readonly step?: SkillName;
}

type SavedRunAction = { kind: 'resume'; confirm: boolean } | ({ kind: 'retry' } & RetryStepOptions);

async function reconcileSandboxModel(io: Prompter, receipt: Receipt, sandbox: SandboxSession, planLog: PlanDecisionLog): Promise<boolean | null> {
  const access = sandbox.access ?? (sandbox.workspace ? workspaceAccess(sandbox.workspace) : undefined);
  const choices = receipt.context.choices;
  if (!access || !choices) return false;
  const planned = planChoice('integrationType', planLog.settled.integrationType);
  const model = planned ?? choices.integrationType;
  if (modelMatches(access, model)) return false;
  const source = planned ? 'the business model in your plan' : 'your saved business model';
  io.say(`Your new Sandbox key has ${access} access, which does not match ${source} (${names[model]}). Update only Business model to continue; all other saved answers stay as they are.`);
  const allowed: Array<Option<Choices['integrationType'] | null>> = access === 'Direct'
    ? [{ label: 'Direct: payments for your own business', value: 'direct' }]
    : [
      { label: "SaaS platform: payments for your customers' businesses", value: 'SaaS' },
      { label: 'Marketplace: payments between parties you onboard', value: 'marketplace' },
    ];
  allowed.push({ label: 'Cancel without retrying', value: null });
  const updated = await io.choose('Update Business model to match your Sandbox key?', allowed);
  io.say();
  if (!updated) return null;
  receipt.context.choices = { ...choices, integrationType: updated };
  return true;
}

async function resumeRun(io: Prompter, saved: Receipt, opts: JourneyOptions, action: SavedRunAction): Promise<number> {
  if (isGuidedUpgrade(saved)) {
    io.say(upgradeProgress(saved, opts.env));
    return saved.state === 'completed' ? 0 : 1;
  }
  const baseReceipt = withRunFacts(saved);
  const liveUsage = discover(baseReceipt.repo, baseReceipt.exclude).straddleUsage;
  const receipt: Receipt = {
    ...baseReceipt,
    context: {
      ...baseReceipt.context,
      ...(liveUsage !== null || baseReceipt.context.straddleUsage !== undefined ? { straddleUsage: liveUsage } : {}),
    },
  };
  const pending = receipt.sessions.at(-1);
  if (pending?.priorContracts) {
    checkPriorContracts(io, receipt.repo, pending);
    pending.endedAt ??= new Date().toISOString();
  }
  const providers = receipt.context.providers!;
  const now = savedProgress(receipt, providers);
  const retry = action.kind === 'retry';
  const next = nextStep(now.items);
  const startOverride = retry ? action.step ?? next ?? pending?.skills[0] : undefined;
  if (retry && !startOverride) {
    return printReport(io, receipt, now, null, opts.env, {
      leadRecovery: false, environment: journeyEnvironment(opts), sandbox: opts.sandbox,
    });
  }
  const start = startOverride ?? next;
  const usesConfigure = !retry && Boolean(opts.workspace && !opts.workspace.section && !opts.yes && receipt.program === 'integration');
  const asksChoices = !retry && programFor(receipt.program).asksChoices;
  let selectedDelivery = savedDelivery(receipt.context);
  let deliveryChanged = false;
  const initialDelivery = repoDelivery(receipt.repo, receipt.exclude, receipt.context, { saved: selectedDelivery });
  const currentDelivery = () => resolveDelivery({
    planRow: initialDelivery.planLog.byKey.notificationPath,
    migrationPath: initialDelivery.migrationPath,
    saved: selectedDelivery,
    usage: receipt.context.straddleUsage,
  });
  const currentRevision = (choicesChanged = false) => activePlanRevision(receipt, currentDelivery(), now.items, deliveryChanged, initialDelivery.planLog, choicesChanged);
  const initialRevision = currentRevision();
  const initialPendingSkills = pendingSkillsFor(now.items, initialRevision?.skill, startOverride);
  if (!retry && missingUnattendedCredentials(opts, initialPendingSkills)) return 1;
  const previewReceipt = (): Receipt => (
    deliveryChanged && selectedDelivery?.source === 'developer' && receipt.context.choices
      ? {
        ...receipt,
        context: {
          ...receipt.context,
          choices: { ...receipt.context.choices, notificationPath: selectedDelivery.value },
          notificationSource: 'developer',
        },
      }
      : receipt
  );
  if (!retry && action.confirm) {
    if (!start && !initialRevision && (receipt.program !== 'add' || receipt.state === 'completed')) {
      await printSaved(io, receipt, now);
      if (!now.items.some((p) => p.skipped)) {
        io.say(`Everything in the saved ${receipt.program} run is done and on file. There's nothing to resume.`);
        return 0;
      }
      io.say(`You finished the saved ${receipt.program} run after Test and skipped Go Live, so there's nothing to resume. Run \`${wizardCommandPrefix(opts)} go-live\` whenever you want the Production readiness review.`);
      const fresh = await io.choose('Next', [{ label: 'Leave it finished', value: false }, { label: 'Start fresh (I keep your current files beside the new ones)', value: true }], 0);
      io.say();
      return fresh ? newRun(receipt.program, opts, { kind: 'found', receipt }, true) : 0;
    }
    const effectiveStart = () => resumeStart(now.items, start, currentRevision()?.skill ?? null);
    for (; ;) {
      await printSaved(io, previewReceipt(), now);
      if (asksChoices && !usesConfigure) printPlainDelivery(io, currentDelivery(), !opts.workspace);
      const skippable = currentRevision() ? null : goLiveSkippable(now.items);
      const resumeStep = effectiveStart();
      const go = await io.choose('Next', [
        { label: resumeStep ? `Resume at ${skillRoute(resumeStep).title}` : 'Finish the additive run and check payment review', value: 'resume' as const },
        ...(skippable ? [{ label: FINISH_HERE, value: 'finish' as const }] : []),
        ...(asksChoices && !usesConfigure ? [{ label: 'Advanced: payment updates', value: 'delivery' as const }] : []),
        { label: 'Cancel', value: 'cancel' as const },
      ], 0);
      io.say();
      if (go === 'delivery') {
        const picked = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back');
        if (picked) {
          selectedDelivery = { value: picked, source: 'developer' };
          deliveryChanged = true;
        }
        continue;
      }
      if (go === 'finish') return finishWithoutGoLive(io, receipt, skippable!, opts.env);
      if (go !== 'resume') { io.say('Cancelled. The saved run is unchanged.'); return 130; }
      if (asksChoices && !usesConfigure && currentDelivery().conflicts.some((c) => c.kind === 'mixed')) {
        const picked = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back');
        if (picked) {
          selectedDelivery = { value: picked, source: 'developer' };
          deliveryChanged = true;
        }
        continue;
      }
      break;
    }
  } else if (asksChoices && !usesConfigure) {
    const resumeLabel = () => {
      const resumeStep = resumeStart(now.items, start, currentRevision()?.skill ?? null);
      return resumeStep ? `Resume at ${skillRoute(resumeStep).title}` : 'Continue';
    };
    const confirmed = await reviewPlainDelivery(
      io,
      currentDelivery,
      (picked) => {
        selectedDelivery = picked;
        deliveryChanged = true;
      },
      opts,
      resumeLabel,
    );
    if (!confirmed) { io.say('Cancelled. The saved run is unchanged.'); return 130; }
  }
  if (deliveryChanged && selectedDelivery?.source === 'developer') {
    receipt.context.notificationSource = 'developer';
    if (receipt.context.choices) {
      receipt.context.choices = { ...receipt.context.choices, notificationPath: selectedDelivery.value };
    }
  }
  let reviseTarget: { skill: SkillName; hash: string } | null = null;
  if (usesConfigure) {
    const gated = await gateProduction(opts, initialPendingSkills, `Resume (${stepTitles(initialPendingSkills)})`);
    if (typeof gated === 'number') return gated;
    opts = gated;
    const setup = await opts.workspace!.configure(receipt.context, opts, SDK_FOR_LANGUAGE, receipt, () => correctContext(io, receipt.context));
    if (!setup) return 130;
    receipt.context.choices = setup.choices;
    receipt.context.notificationSource = setup.notificationSource;
    receipt.context.sdkSource = setup.sdkSource;
    if (setup.invalidateEnvWriteDecision) delete receipt.context.envWriteDecision;
    if (setup.readiness) receipt.context.readiness = setup.readiness;
    else if (setup.keyReplaced) delete receipt.context.readiness;
    receipt.client = setup.client === 'existing' ? null : setup.client;
    receipt.mode = setup.mode;
    if (setup.deliveryEdited) deliveryChanged = true;
    const afterConfigureDelivery = repoDelivery(receipt.repo, receipt.exclude, receipt.context);
    reviseTarget = activePlanRevision(receipt, afterConfigureDelivery.delivery, now.items, deliveryChanged, afterConfigureDelivery.planLog, Boolean(setup.choicesEdited));
    opts = {
      ...opts, client: receipt.client ?? undefined, mode: setup.mode, resolvedBundle: setup.bundle, env: setup.env,
      sandbox: opts.workspace!.sandbox, keyReplaced: setup.keyReplaced,
      upfrontChoiceMade: setup.skipSandboxChecks, upfrontMcpDetail: setup.mcpDetail,
    };
    if (reviseTarget && journeyEnvironment(opts) === 'production') {
      const revisedGate = await gateRevision(opts, receipt, now.items, reviseTarget.skill);
      if (typeof revisedGate === 'number') return revisedGate;
      opts = revisedGate;
    }
  } else {
    reviseTarget = deliveryChanged ? currentRevision() : initialRevision;
    const pendingSkills = deliveryChanged ? pendingSkillsFor(now.items, reviseTarget?.skill) : initialPendingSkills;
    const gated = await gateProduction(opts, pendingSkills, `${retry ? 'Retry' : 'Resume'} (${stepTitles(pendingSkills)})`);
    if (typeof gated === 'number') return gated;
    opts = gated;
    if (reviseTarget) {
      const effective = resumeStart(now.items, start, reviseTarget.skill);
      const subject = currentDelivery().conflicts.some((c) => c.kind === 'plan') ? 'Payment updates' : 'Saved choices';
      io.say(effective && effective !== reviseTarget.skill
        ? `${subject} now differ from the approved plan. Resuming at ${skillRoute(effective).title} and revising ${skillRoute(reviseTarget.skill).title} before Integrate.`
        : `${subject} now differ from the approved plan. Resuming at ${skillRoute(reviseTarget.skill).title} to revise it.`);
    }
    let prepared: JourneyOptions | number | undefined;
    if (retry && journeyEnvironment(opts) === 'sandbox') {
      if (action.reconnectSandbox) {
        prepared = await connectForRun(opts, pendingSkills);
        if (prepared && typeof prepared !== 'number') prepared = { ...prepared, keyReplaced: true };
      } else if (opts.sandbox) prepared = opts;
    }
    prepared ??= await prepareSandbox(opts, pendingSkills, false, receipt);
    if (typeof prepared === 'number') return prepared;
    opts = prepared;
    if (opts.keyReplaced) {
      delete receipt.context.readiness;
      delete receipt.context.envWriteDecision;
    }
    if (retry && opts.workspace) opts.workspace.sandbox = opts.sandbox;
    if (retry && action.reconnectSandbox && opts.sandbox && journeyEnvironment(opts) === 'sandbox') {
      const updated = await reconcileSandboxModel(io, receipt, opts.sandbox, initialDelivery.planLog);
      if (updated === null) return 130;
      if (updated) reviseTarget = currentRevision(true);
    }
  }
  if (reviseTarget) receipt.context.planRevisionFor = reviseTarget.hash;
  else delete receipt.context.planRevisionFor;
  let reviseStep = reviseTarget?.skill ?? null;
  active.receipt = receipt;
  receipt.wizardPid = process.pid;
  // Choices the first run didn't finish are finished now, before any readiness check or agent session.
  if (asksChoices && !receipt.context.choices) {
    const answered = await askChoices(io, detectSdkForContext(receipt.context), opts, currentDelivery(), selectedDelivery, receipt.context);
    if (!answered) return finish(receipt, 'aborted', 'you cancelled while choosing');
    receipt.context.choices = answered.choices;
    receipt.context.notificationSource = answered.notificationSource;
    receipt.context.sdkSource = answered.sdkSource;
    saveReceipt(receipt);
  }
  const bundle = await journeyBundle(opts, receipt, undefined, pendingSkillsFor(now.items, reviseTarget?.skill, startOverride));
  if (typeof bundle === 'number') return bundle;
  if (receipt.program.startsWith('skill:')) {
    const target = receipt.program.slice('skill:'.length);
    if (!Object.hasOwn(bundle.skills, target)) {
      const reason = `skill "${target}" is not in the ${bundleLabel(bundle)}`;
      io.say(sanitize(`I can't ${action.kind} this run: ${reason}.`));
      return finish(receipt, 'blocked', reason);
    }
  }
  const inspect = createClientInspector(opts.env, bundle, opts.workspace?.checked);
  const stopped = retry && receipt.mode ? null : await chooseHandoff(
    receipt,
    opts,
    bundle,
    inspect,
    asksChoices && receipt.context.choices
      ? async () => {
        const edited = await reviseReceiptChoices(io, receipt, opts, bundle, now.items);
        if (edited.changed || edited.agentChanged) reviseStep = edited.reviseStep ?? null;
      }
      : undefined,
  );
  if (stopped) return finish(receipt, stopped.kind === 'blocked' ? 'blocked' : 'aborted', stopped.reason);
  if (reviseStep && journeyEnvironment(opts) === 'production') {
    const revisedGate = await gateRevision(opts, receipt, now.items, reviseStep);
    if (typeof revisedGate === 'number') return revisedGate;
    opts = revisedGate;
  }
  if (await auditFixBlocked(io, receipt, opts, inspect)) return 130;
  saveReceipt(receipt);
  return runProgram(io, receipt, opts, providers, inspect, bundle, reviseStep ?? undefined, startOverride);
}

export async function retryStep(opts: JourneyOptions, retryOpts: RetryStepOptions = {}): Promise<number> {
  active.settled = null;
  const sandbox = opts.sandbox ?? opts.workspace?.sandbox;
  const useSavedLogin = !retryOpts.reconnectSandbox && (sandbox?.kind === 'connected' || sandbox?.kind === 'saved');
  return resumeFromProject({
    ...opts, retry: true, sandbox, env: useSavedLogin ? sandboxEnv(opts.env) : opts.env,
  }, { ...retryOpts, kind: 'retry' });
}

export async function resume(opts: JourneyOptions, confirm = true): Promise<number> {
  active.settled = null;
  const target = await resolveWorkspaceTarget(opts, ['resume']);
  if (typeof target === 'number') return target;
  return resumeFromProject(target, { kind: 'resume', confirm });
}

async function resumeFromProject(opts: JourneyOptions, action: SavedRunAction): Promise<number> {
  const { io, repo } = opts;
  opts.workspace?.project(repo);
  const loaded = loadReceipt(repo);
  if (loaded.kind === 'found') {
    checkRunOwner(loaded.receipt);
    // Paths excluded now are added to the saved ones before anything is inspected; saved exclusions stay.
    loaded.receipt.exclude = receiptExcludes(loaded, opts.exclude);
    return resumeRun(io, loaded.receipt, opts, action);
  }
  if (loaded.kind === 'invalid') {
    io.say(sanitize(`I can't read the saved Wizard receipt (${loaded.reason}). Back up the project and ${WIZARD_DIR}, then inspect the receipt with the version that saved it.`));
    return 1;
  }
  // Without a receipt, the skills' files still say where the integration stands.
  if (action.kind === 'resume' && existingAddContractFiles(repo).length) {
    io.say("I'll pick up from the additive Straddle files in this repo. First, confirm the details.");
    io.say();
    return newRun('add', opts, loaded, false);
  }
  if (action.kind === 'retry' || !existingContractFiles(repo).length) {
    const prefix = wizardCommandPrefix(opts);
    io.say(`There's no saved Wizard run in this repo. Start one with \`${prefix}\`.`);
    return 1;
  }
  io.say("I'll pick up from the Straddle files in this repo. First, confirm the details.");
  io.say();
  return newRun('integration', opts, loaded, false);
}

export async function start(program: ProgramName, opts: JourneyOptions): Promise<number> {
  active.receipt = null;
  active.settled = null;
  const gated = await gateProduction(opts, programFor(program).skills, stepTitles(programFor(program).skills));
  if (typeof gated === 'number') return gated;
  opts = gated;
  const target = await resolveWorkspaceTarget(opts, opts.commandArgs ?? programCommandArgs(program, opts.addCapability));
  if (typeof target === 'number') return target;
  opts = target;
  const { io, repo } = opts;
  opts.workspace?.project(repo);
  const loaded = loadReceipt(repo);
  if (missingUnattendedCredentials(opts, programFor(program).skills)) return 1;
  if (loaded.kind === 'invalid') throw new ReceiptConflict(`I can't read the saved Wizard receipt (${loaded.reason}). I left it untouched.`);
  if (loaded.kind === 'found') checkRunOwner(loaded.receipt);
  const files = program === 'integration' ? existingContractFiles(repo) : program === 'add' ? existingAddContractFiles(repo) : [];
  if (loaded.kind === 'found' || files.length) {
    let label: string | null;
    let skippable: string | null = null;
    if (loaded.kind === 'found') {
      const saved = loaded.receipt;
      saved.exclude = receiptExcludes(loaded, opts.exclude);
      if (isGuidedUpgrade(saved)) {
        io.say(upgradeProgress(saved, opts.env));
        label = null;
      } else {
        const now = savedProgress(saved, withRunFacts(saved).context.providers!);
        await printSaved(io, saved, now);
        const at = nextStep(now.items);
        label = at ? `Resume the ${saved.program} run at ${skillRoute(at).title}`
          : saved.program === 'add' && saved.state !== 'completed' ? 'Finish the saved additive run and check payment review' : null;
        skippable = goLiveSkippable(now.items);
      }
    } else {
      const now = currentProgress({ ...newReceipt({ repo, program, pid: process.pid }), exclude: opts.exclude }, programSkills(program, discover(repo, opts.exclude).providers).map((skill) => ({ skill, total: 0 })));
      await printRun(io, { title: 'This repo already has Straddle files from an earlier run', rows: [], now, observed: false, program });
      io.say();
      const at = nextStep(now.items);
      label = at ? `Resume at ${skillRoute(at).title}` : null;
    }
    const next = await io.choose(loaded.kind === 'found' && isGuidedUpgrade(loaded.receipt) ? 'Start fresh?' : 'Start fresh or resume?', [
      ...(label ? [{ label, value: 'resume' as const }] : []),
      ...(skippable ? [{ label: FINISH_HERE, value: 'finish' as const }] : []),
      { label: 'Start fresh (I keep your current files beside the new ones)', value: 'fresh' as const },
      { label: 'Cancel', value: 'cancel' as const },
    ], 0, opts.fix && program === 'audit' && loaded.kind === 'found' && loaded.receipt.program === 'audit' ? 'fresh' : undefined);
    io.say();
    if (next === 'finish' && loaded.kind === 'found') return finishWithoutGoLive(io, loaded.receipt, skippable!, opts.env);
    if (next === 'resume') return loaded.kind === 'found' ? resumeRun(io, loaded.receipt, opts, { kind: 'resume', confirm: false }) : newRun(program === 'add' ? 'add' : 'integration', opts, loaded, false);
    if (next !== 'fresh') { io.say('Cancelled. Nothing changed.'); return 130; }
  }
  return newRun(program, opts, loaded, true);
}

// `submitted` is an outcome or the required checks the developer already chose and started in the Workbench.
export async function runTestCommand(opts: JourneyOptions, submitted?: OutcomeSubmitPayload): Promise<number> {
  const gated = await gateProduction(opts, programFor('test').skills, stepTitles(programFor('test').skills));
  if (typeof gated === 'number') return gated;
  opts = gated;
  if (opts.yes || opts.noInput || !opts.io.isInteractive || isCiEnv(opts.env)) return start('test', opts);
  const target = await resolveWorkspaceTarget(opts, opts.commandArgs ?? programCommandArgs('test'));
  if (typeof target === 'number') return target;
  const scoped: JourneyOptions = { ...target, explicitDir: true };
  const plans = inspectApprovedPlans(scoped.repo, receiptExcludes(loadReceipt(scoped.repo), scoped.exclude));
  if (plans.kind === 'none' && !submitted?.planFile) return start('test', scoped);
  const bundle = await journeyBundle(scoped, null, undefined, programFor('test').skills);
  if (typeof bundle === 'number') return bundle;
  const withBundle = { ...scoped, resolvedBundle: bundle };
  const catalog = loadOutcomeCatalog(bundle);
  if (catalog.kind === 'unavailable') {
    if (submitted?.kind === 'experiment') {
      opts.io.say(sanitizeOneLine(`${catalog.reason} The experiment didn't start.`));
      return 1;
    }
    opts.io.say(sanitizeOneLine(`${catalog.reason} Test runs required verification only.`));
    opts.io.say();
    return start('test', withBundle);
  }
  const { io } = opts;
  const scopes = planScopes(plans);
  const streams = submitted ? null : nativeStreams(withBundle);
  const payload = streams
    ? await (await import('./outcomes-tui.ts')).runOutcomesPickerTui({ ...streams, environment: 'sandbox', plans, catalog })
    : submitted;
  if (streams && !payload) return cancelled(io);
  let intent: ReturnType<typeof submittedIntent> | null;
  if (payload) {
    intent = submittedIntent(payload, scopes, catalog.entries);
  } else {
    let scope: typeof scopes[number] | null = scopes[0]!;
    if (scopes.length > 1) {
      scope = await io.choose('Which approved plan should Test use?', scopes.map((s) => ({ label: s.file, value: s })), 0, scope);
      io.say();
    }
    intent = scope && await chooseTestIntent(io, scope, catalog.entries);
  }
  if (!intent) return cancelled(io);
  if (intent.kind === 'stale') {
    io.say(sanitizeOneLine(intent.reason));
    return 1;
  }
  if (intent.kind === 'experiment') return runExperiment(withBundle, bundle, intent);
  return start('test', plans.kind === 'both' ? { ...withBundle, testPlan: intent.scope?.file } : withBundle);
}

const cancelled = (io: Prompter) => {
  io.say('Cancelled. Nothing changed.');
  return 130;
};

function fingerprint(path: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return 'absent';
  if (info.isSymbolicLink()) return `link:${readlinkSync(path)}`;
  if (!info.isFile()) return `other:${info.ino}`;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function runExperiment(opts: JourneyOptions, bundle: Bundle, intent: Extract<TestIntent, { kind: 'experiment' }>): Promise<number> {
  const { io, repo } = opts;
  const rerun = `${wizardCommandPrefix(opts)} test`;
  if (lstatSync(join(repo, EXPERIMENTS_FILE), { throwIfNoEntry: false })?.isSymbolicLink()) {
    io.say(`${EXPERIMENTS_FILE} is a symlink, so the experiment can't write its results there. Remove the link or replace it with a regular file, then run \`${rerun}\` again.`);
    return 1;
  }
  const ready = await requireSandbox(opts, 'straddle-test', 'A payment outcome experiment', rerun);
  if (typeof ready === 'number') return ready === 130 ? cancelled(io) : ready;
  const agent = await prepareOneShot(ready, bundle, 'straddle-test');
  if (typeof agent === 'number') return agent === 130 ? cancelled(io) : agent;
  const watched = [
    ['straddle-test-evidence.md', join(repo, 'straddle-test-evidence.md')],
    [ADD_TEST_EVIDENCE, join(repo, ADD_TEST_EVIDENCE)],
    ['your saved Wizard receipt', receiptPath(repo)],
  ] as const;
  const before = watched.map(([, path]) => fingerprint(path));
  const result = await runOneShot(ready, agent, bundle, repo, experimentPrompt(intent));
  const changed = watched.filter(([, path], i) => fingerprint(path) !== before[i]).map(([label]) => label);
  const code = oneShotExitCode(result);
  if (result.kind === 'failed') io.say(sanitize(`I couldn't start the agent: ${result.error}`));
  if (result.kind === 'exited' && code !== 0) io.say(result.signal ? 'Your agent was interrupted.' : `Your agent exited with code ${code}.`);
  io.say(io.bold('Payment outcome experiment'));
  io.say(`  Run ${intent.runId}. Your agent writes the results to ${EXPERIMENTS_FILE} in ${sanitizeOneLine(repo)}.`);
  io.say(changed.length
    ? `  Warning: the experiment changed ${changed.join(', ')}. Check ${changed.length > 1 ? 'them' : 'it'} before you rely on required verification.`
    : '  Verified: straddle-test-evidence.md and your saved Wizard receipt are unchanged.');
  io.say('  The experiment never counts as Test passing.');
  return code;
}

// Renames each existing file to `<name>.<suffix>` beside it, and names the kept copies.
function keepAside(move: (source: string, destination: string) => void, dir: string, names: readonly string[], suffix: string, requireRegular = false): string | null {
  const kept: string[] = [];
  for (const n of names) {
    const path = join(dir, n);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile()) {
      if (requireRegular) throw new StateFileError(`${n} is ${info.isSymbolicLink() ? 'a symlink, ' : ''}not a regular file`);
      continue;
    }
    move(path, join(dir, `${n}.${suffix}`));
    kept.push(n);
  }
  return kept.length ? `I kept the earlier ${kept.join(', ')} beside the new ones as ${kept.map((n) => `${n}.${suffix}`).join(', ')}.` : null;
}

function isGitWorkTree(repo: string, env: NodeJS.ProcessEnv): boolean {
  const safe = safeSubprocessEnv(env, { cwd: repo });
  const git = resolveExecutable('git', safe, { cwd: repo });
  if (!git) return false;
  try {
    return execFileSync(git, ['rev-parse', '--is-inside-work-tree'], { cwd: repo, env: safe, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim() === 'true';
  } catch {
    return false;
  }
}

async function runExistingDiffReview(io: Prompter, opts: JourneyOptions, exclude: readonly string[]): Promise<number | null> {
  const prefix = wizardCommandPrefix(opts);
  if (opts.mode === 'manual') {
    io.say(`Local diff payment review requires an isolated read-only Auto session (Manual mode cannot enforce it). Run \`${prefix} review --base <ref> --client claude\` or \`--client codex\`.`);
    io.say();
    return null;
  }
  if (opts.client && !isReviewClientName(opts.client)) {
    io.say(`Local diff payment review runs in Claude Code or Codex, not ${CLIENT_LABEL[opts.client]}. Run \`${prefix} review --base <ref> --client claude\` or \`--client codex\`.`);
    io.say();
    return null;
  }
  if (!isGitWorkTree(opts.repo, opts.env)) {
    io.say(`This directory is not a Git repository, so local diff review isn't available here. Inside a Git repo, run \`${prefix} review --base <ref>\`.`);
    io.say();
    return null;
  }
  const rawBase = await io.ask('Base Git ref for payment review (e.g. main, HEAD^; leave blank to go back): ');
  if (!rawBase) {
    io.say();
    return null;
  }
  const baseErr = validateBaseRef(rawBase);
  if (baseErr) {
    io.say(sanitize(baseErr));
    io.say();
    return null;
  }
  let chosenClient: ReviewClientName | undefined = opts.client;
  if (!chosenClient) {
    const interactive = Boolean(opts.workspace || io.isInteractive) && !isCiEnv(opts.env) && !opts.yes;
    const launcher = launchingAgent(opts.env);
    const savedPref = loadAgentPreference(opts.env);
    let readiness = null;
    let resolved = resolveAgent({ task: 'review', launcher, saved: savedPref, readiness: null });
    if (resolved.kind === 'pending') {
      readiness = await detectAgentReadiness(opts.env);
      resolved = resolveAgent({ task: 'review', launcher, saved: savedPref, readiness });
    }
    if (resolved.kind === 'active' && isReviewClientName(resolved.name)) {
      chosenClient = resolved.name;
    } else if (resolved.kind === 'none') {
      if (resolved.blocked) {
        io.say(sanitize(formatBlockedReason(resolved.blocked)));
        io.say();
        return interactive ? null : 1;
      }
      const reviewReadiness = (readiness ?? []).filter(entry => isReviewClientName(entry.name));
      const anyInstalled = reviewReadiness.some(entry => entry.reason !== null && !entry.reason.includes("isn't installed"));
      io.say(anyInstalled
        ? `Neither Claude Code nor Codex is ready for payment review. ${reviewReadiness.map(entry => `${entry.label}: ${entry.reason}`).join(' ')}`
        : `Neither Claude Code nor Codex is installed or on your PATH. Install claude or codex, then run \`${prefix} review --base <ref>\`.`);
      io.say();
      return null;
    } else if (resolved.kind === 'choose') {
      const options = resolved.options.filter(isReviewClientName);
      if (resolved.blocked) {
        io.say(sanitize(formatBlockedReason(resolved.blocked)));
        if (!interactive) {
          io.say();
          return 1;
        }
      }
      const picked = await io.choose('Which agent should run the read-only payment review?', [
        ...options.map((name) => ({ label: CLIENT_LABEL[name], value: name as ReviewClientName | null })),
        { label: 'Back', value: null },
      ], 0);
      io.say();
      if (!picked) return null;
      chosenClient = picked;
      if (interactive && (!savedPref || supportsTask(savedPref, 'review'))) {
        trySavePreference(opts.env, io, picked);
      }
    }
  }
  if (!chosenClient) return null;
  // Standalone review owns interrupts through preparation, launch and cleanup.
  active.clientRunning = true;
  const result = await runStandaloneReview({
    repo: opts.repo,
    baseRef: rawBase,
    exclude,
    env: opts.env,
    ci: false,
    json: false,
    client: chosenClient,
    prepare: async (signal) => {
      const bundle = await journeyBundle(opts, null, signal);
      if (typeof bundle === 'number') {
        return { ok: false, reason: bundle === 130 ? "Cancelled. I didn't download anything." : "I couldn't load the Straddle skills bundle.", exitCode: bundle };
      }
      if (!hasReview(bundle)) {
        return { ok: false, reason: 'the selected Straddle skills bundle does not include straddle-payment-review', exitCode: 1 };
      }
      const state = await inspectClient(chosenClient, opts.env, bundle, process.platform, { signal });
      if (signal?.aborted) return { ok: false, reason: 'Payment review cancelled.', exitCode: 130 };
      if (state.version === null) {
        return { ok: false, reason: `${CLIENT_LABEL[chosenClient]} isn't installed or isn't on your PATH.`, exitCode: 1 };
      }
      if (state.loggedIn === false) {
        return { ok: false, reason: `${state.label} isn't ready: Sign in with ${LOGIN_COMMAND[chosenClient]}`, exitCode: 1 };
      }
      if (chosenClient === 'codex' && !state.plugin.verified) {
        return { ok: false, reason: `Codex must load the selected Straddle bundle. Run \`${prefix} install --client codex\` with the same bundle, then retry.`, exitCode: 1 };
      }
      opts.workspace?.release();
      return { ok: true, client: chosenClient, bundle };
    },
  }).finally(() => { active.clientRunning = false; });
  io.say(formatReviewSummary(result));
  return result.exitCode;
}

function missingUnattendedCredentials(opts: JourneyOptions, skills: readonly SkillName[]): boolean {
  if ((!opts.noInput && !opts.yes && !isCiEnv(opts.env)) || journeyEnvironment(opts) !== 'sandbox') return false;
  const first = skills.find(skill => skillRoute(skill).sendsStraddleRequests);
  if (!first) return false;
  const config = straddleConfiguration(opts.env, opts.repo);
  if (!config.errors.length) return false;
  printConfigurationError(opts.io, config.errors, opts.env, [], first);
  return true;
}

// A new receipt after the context screen, choices and agent. `fresh` also sets the earlier run's files aside, once you've
// confirmed the new run by choosing an agent; a resume from files keeps them and starts at the first unfinished step.
async function newRun(program: ProgramName, opts: JourneyOptions, loaded: LoadedReceipt, fresh: boolean): Promise<number> {
  // Resume can reconstruct a run from project files, or start over after a skipped final step.
  const skills = programFor(program).skills;
  if (journeyEnvironment(opts) === 'production' && skills.some(skill => !isProductionAllowedSkill(skill))) {
    const gated = await gateProduction(opts, skills, stepTitles(skills));
    if (typeof gated === 'number') return gated;
    opts = gated;
  }
  if (!fresh && missingUnattendedCredentials(opts, skills)) return 1;
  const prefix = wizardCommandPrefix(opts);
  const { io, repo } = opts;
  // A new run over a saved one keeps its exclusions too; nothing here removes a protection the developer added.
  const exclude = loaded.kind === 'found' ? loaded.receipt.exclude : opts.exclude;
  const facts = discover(repo, exclude);
  if (program === 'add' && !hasExistingStraddle(facts)) {
    io.say('No existing Straddle integration was detected in this repository (no Straddle SDK declared in manifests and no active Straddle SDK or HTTP API usage found in non-test source files).');
    io.say(`Run \`${prefix}\` for greenfield onboarding, or run \`${prefix} add\` inside a repository that already uses Straddle.`);
    return 1;
  }
  const context: Receipt['context'] = {
    language: { value: facts.language.value, source: 'detected' },
    framework: { value: facts.framework.value, source: 'detected' },
    choices: null,
    providers: program === 'add' ? [] : [...facts.providers],
    providerDetails: program === 'add' ? [] : facts.providerDetails,
    bankLink: facts.bankLink,
    ...(facts.bankLinks?.length ? { bankLinks: facts.bankLinks } : {}),
    ...(hasExistingStraddle(facts) ? { straddleSdk: persistableStraddleSdk(facts.straddleSdk), straddleUsage: facts.straddleUsage } : {}),
    ...(program === 'add' ? { existingGoal: 'add-capability' as const, ...(opts.addCapability ? { addCapability: opts.addCapability } : {}) } : {}),
  };
  if (program === 'add' && !fresh && !context.addCapability) {
    const plan = readRepoFile(repo, ADD_PLAN, exclude);
    const target = plan.kind === 'read' ? header(plan.text, 'Target capability') : undefined;
    const resolved = target ? resolveAddCapability(target) : null;
    if (resolved?.ok) context.addCapability = resolved.capability;
  }
  const hasExistingIntegration = program === 'integration' && loaded.kind === 'none' && fresh && hasExistingStraddle(facts);
  const hasProviderChoice = !hasExistingIntegration && program === 'integration' && facts.providers.length > 0;
  let selectedProgram: ProgramName = program;
  let selectedDelivery: SavedDelivery | null = null;
  const ignoreExistingPlans = fresh && program === 'integration';
  const initialDelivery = repoDelivery(repo, exclude, context, {
    fresh: ignoreExistingPlans,
    saved: null,
    usage: facts.straddleUsage,
  });
  const currentDelivery = () => resolveDelivery({
    planRow: initialDelivery.planLog.byKey.notificationPath,
    migrationPath: initialDelivery.migrationPath,
    saved: selectedDelivery,
    usage: facts.straddleUsage,
  });
  const readyShortcuts: InteractiveShortcut<'change'>[] = [
    { key: 'c', label: 'Change language or framework', run: async () => ({ kind: 'return', value: 'change' }) },
    privacyShortcut(io, facts),
  ];
  for (; ;) {
    const usesConfigure = Boolean(opts.workspace && !opts.workspace.section && !opts.yes && selectedProgram === 'integration');
    const showDeliveryReview = !hasExistingIntegration && programFor(selectedProgram).asksChoices && !usesConfigure;
    const detectedSdk = showDeliveryReview ? detectSdkForContext(context) : undefined;
    if (opts.workspace) {
      opts.workspace.review(facts, context, formatProviderEvidence(facts), selectedProgram);
      if (opts.workspace.section) {
        if (context.addCapability) io.say(formatAddCapabilityRow(context.addCapability, facts.straddleUsage));
        io.say(programFor(selectedProgram).purpose);
      }
      if (showDeliveryReview) {
        if (detectedSdk) io.say(`SDK: ${sdkDetectionText(detectedSdk, context)}`);
        printPlainDelivery(io, currentDelivery(), false);
      }
    } else {
      await printWelcome(io, facts, context, selectedProgram, hasExistingIntegration);
      if (showDeliveryReview) {
        if (detectedSdk) row(io, 'SDK', sdkDetectionText(detectedSdk, context));
        printPlainDelivery(io, currentDelivery(), true);
      }
    }
    if (hasExistingIntegration) {
      const pick = await io.choose('What would you like to do?', [
        {
          label: 'Audit and harden',
          value: 'audit' as const,
          hint: 'Review your existing Straddle integration for bugs and gaps (Audit)',
        },
        {
          label: 'Adopt baseline',
          value: 'adopt' as const,
          hint: 'Inspect existing Straddle code and draft a reviewable baseline plan + visual (Adopt; no code edits)',
        },
        {
          label: 'Add a capability',
          value: 'add-capability' as const,
          hint: `Add one Straddle capability (${stepTitles(programSkills('add', []))} + payment review)`,
        },
        {
          label: 'Upgrade SDK and check changelog',
          value: 'upgrade-sdk' as const,
          hint: 'Compare installed SDK and usage against latest releases and changelog; apply guided upgrade or add missing features',
        },
        {
          label: 'Review local diff',
          value: 'review-diff' as const,
          hint: `Run read-only payment review against a Git base ref (${prefix} review --base <ref>)`,
        },
        {
          label: 'Check Go Live',
          value: 'go-live' as const,
          hint: 'Review Production readiness with no Production writes (Go Live)',
        },
        {
          label: 'Start fresh',
          value: 'start-fresh' as const,
          hint: facts.providers.length > 0
            ? `Full onboarding or migrate from ${titleList(facts.providers.map((p) => PROVIDER_LABEL[p]))}`
            : `Full onboarding (${stepTitles(programSkills('integration', []))})`,
        },
        { label: 'Change detected context', value: 'change' as const },
        { label: 'Privacy and data', value: 'privacy' as const },
        { label: 'Cancel', value: 'cancel' as const },
      ], 0, undefined, undefined, undefined, readyShortcuts);
      io.say();
      if (pick === 'audit') {
        selectedProgram = 'audit';
        context.existingGoal = 'audit';
        break;
      }
      if (pick === 'adopt') {
        selectedProgram = EXISTING_INTEGRATION_ADOPT_PROGRAM;
        context.existingGoal = 'adopt';
        break;
      }
      if (pick === 'add-capability') {
        const chosen = await chooseAddCapabilityFromMenu(io, facts.straddleUsage);
        if (chosen === null) { io.say("Cancelled. I haven't saved or changed anything."); return 130; }
        if (chosen === 'back') continue;
        selectedProgram = 'add';
        context.providers = [];
        context.providerDetails = [];
        context.existingGoal = 'add-capability';
        context.addCapability = chosen;
        break;
      }
      if (pick === 'upgrade-sdk') {
        return runUpgradeFlow({ ...opts, exclude, explicitDir: true }, { facts, exclude, context, loaded });
      }
      if (pick === 'review-diff') {
        const reviewExit = await runExistingDiffReview(io, opts, exclude);
        if (reviewExit !== null) return reviewExit;
        continue;
      }
      if (pick === 'go-live') {
        selectedProgram = 'go-live';
        context.existingGoal = 'go-live';
        break;
      }
      if (pick === 'start-fresh') {
        if (facts.providers.length > 0) {
          const flow = await io.choose('How should the fresh integration start?', [
            {
              label: `Migrate from ${titleList(facts.providers.map((p) => PROVIDER_LABEL[p]))}`,
              value: 'migrate' as const,
              hint: `Tailored migration plan (${stepTitles(programSkills('integration', facts.providers))})`,
            },
            {
              label: 'Greenfield Straddle integration',
              value: 'greenfield' as const,
              hint: `Skip migration (${stepTitles(programSkills('integration', []))})`,
            },
            { label: 'Back', value: 'back' as const },
          ], 0);
          io.say();
          if (!flow || flow === 'back') continue;
          if (flow === 'migrate') {
            context.providers = [...facts.providers];
            context.providerDetails = facts.providerDetails;
          } else {
            context.providers = [];
            context.providerDetails = [];
          }
        } else {
          context.providers = [];
          context.providerDetails = [];
        }
        selectedProgram = 'integration';
        delete context.existingGoal;
        if (!usesConfigure) {
          const detectedSdk = detectSdkForContext(context);
          const confirmed = await reviewPlainDelivery(
            io,
            currentDelivery,
            (picked) => { selectedDelivery = picked; },
            opts,
            'Continue',
            detectedSdk ? sdkDetectionText(detectedSdk, context) : undefined,
          );
          if (!confirmed) { io.say("Cancelled. I haven't saved or changed anything."); return 130; }
        }
        break;
      }
      if (pick === 'change') await correctContext(io, context, facts);
      else if (pick === 'privacy') {
        if (opts.workspace) await opts.workspace.showPrivacy(facts);
        else printPrivacy(io, facts);
      }
      else { io.say("Cancelled. I haven't saved or changed anything."); return 130; }
      continue;
    }
    if (selectedProgram === 'add' && !context.addCapability) {
      type AddMenuChoice = AddCapability | 'change' | 'privacy' | 'cancel';
      const pick = await io.choose<AddMenuChoice>('Which Straddle capability do you want to add?', [
        ...addCapabilityOptions(facts.straddleUsage),
        { label: 'Change detected context', value: 'change' as const },
        { label: 'Privacy and data', value: 'privacy' as const },
        { label: 'Cancel', value: 'cancel' as const },
      ], 0, undefined, undefined, undefined, [privacyShortcut(io, facts)]);
      io.say();
      if (pick === 'change') { await correctContext(io, context, facts); continue; }
      if (pick === 'privacy') {
        if (opts.workspace) await opts.workspace.showPrivacy(facts);
        else printPrivacy(io, facts);
        continue;
      }
      if (!pick || pick === 'cancel') { io.say("Cancelled. I haven't saved or changed anything."); return 130; }
      context.addCapability = pick;
      context.existingGoal = 'add-capability';
      context.providers = [];
      context.providerDetails = [];
      break;
    }
    type ReadyChoice = 'migrate' | 'greenfield' | 'continue' | 'change' | 'privacy' | 'delivery' | 'cancel';
    const readyContextOption = { label: 'Change detected context', value: 'change' as const, hint: 'Correct the detected language or framework' };
    const readyPrivacyOption = { label: 'Privacy and data', value: 'privacy' as const, hint: 'See what stays local and what gets shared' };
    const pick = hasProviderChoice
      ? await io.choose<ReadyChoice>('Ready?', [
        {
          label: `Migrate from ${titleList(facts.providers.map((p) => PROVIDER_LABEL[p]))}`,
          value: 'migrate',
          hint: `Tailored migration plan (${stepTitles(programSkills('integration', facts.providers))})`,
        },
        {
          label: 'Greenfield Straddle integration',
          value: 'greenfield',
          hint: `Skip migration (${stepTitles(programSkills('integration', []))})`,
        },
        readyContextOption,
        readyPrivacyOption,
        ...(showDeliveryReview ? [{ label: 'Advanced: payment updates', value: 'delivery' as const }] : []),
        { label: 'Cancel', value: 'cancel' },
      ], 0, undefined, undefined, undefined, readyShortcuts)
      : await io.choose<ReadyChoice>('Ready?', [
        { label: 'Continue', value: 'continue' },
        readyContextOption,
        readyPrivacyOption,
        ...(showDeliveryReview ? [{ label: 'Advanced: payment updates', value: 'delivery' as const }] : []),
        { label: 'Cancel', value: 'cancel' },
      ], 0, opts.fix && selectedProgram === 'audit' ? 'continue' : undefined, undefined, undefined, readyShortcuts);
    io.say();
    if (pick === 'continue') break;
    if (pick === 'migrate') {
      context.providers = [...facts.providers];
      context.providerDetails = facts.providerDetails;
      break;
    }
    if (pick === 'greenfield') {
      context.providers = [];
      context.providerDetails = [];
      break;
    }
    if (pick === 'delivery') {
      const picked = await chooseDeliveryOption(io, currentDelivery(), opts, 'Back', facts);
      if (picked) selectedDelivery = { value: picked, source: 'developer' };
      continue;
    }
    if (pick === 'change') await correctContext(io, context, facts);
    else if (pick === 'privacy') {
      if (opts.workspace) await opts.workspace.showPrivacy(facts);
      else printPrivacy(io, facts);
    }
    else {
      const selectedSkills = programFor(selectedProgram).skills;
      if (pick === null && io.pipedEof && journeyEnvironment(opts) === 'sandbox' && selectedSkills.length > 0 && skillRoute(selectedSkills[0]!).sendsStraddleRequests) {
        const eofConfig = straddleConfiguration(opts.env, repo);
        if (!eofConfig.savedLogin && eofConfig.errors.length) {
          printConfigurationError(io, eofConfig.errors, opts.env, [], selectedSkills[0]!);
          return 1;
        }
      }
      io.say("Cancelled. I haven't saved or changed anything.");
      return 130;
    }
  }
  const receipt = newReceipt({ repo, program: selectedProgram, pid: process.pid });
  let pending = programFor(selectedProgram).skills;
  if (opts.workspace && !opts.workspace.section && !opts.yes && selectedProgram === 'integration') {
    const setup = await opts.workspace.configure(context, opts, SDK_FOR_LANGUAGE, undefined, () => correctContext(io, context, facts), fresh);
    if (!setup) return 130;
    context.choices = setup.choices;
    context.notificationSource = setup.notificationSource;
    context.sdkSource = setup.sdkSource;
    if (setup.readiness) context.readiness = setup.readiness;
    receipt.client = setup.client === 'existing' ? null : setup.client;
    receipt.mode = setup.mode;
    opts = {
      ...opts, client: receipt.client ?? undefined, mode: setup.mode, resolvedBundle: setup.bundle, env: setup.env,
      sandbox: opts.workspace.sandbox, keyReplaced: setup.keyReplaced,
      upfrontChoiceMade: setup.skipSandboxChecks, upfrontMcpDetail: setup.mcpDetail,
    };
  } else {
    if (!fresh && pending.length > 1) {
      pending = savedProgress({ ...receipt, context, exclude }, context.providers ?? []).items.filter(item => !item.finished).map(item => item.skill);
    }
    const deferEarly = loaded.kind !== 'none' || (selectedProgram === 'audit' && Boolean(opts.fix));
    receipt.context = context;
    receipt.exclude = exclude;
    const prepared = await prepareSandbox(opts, pending, true, receipt, deferEarly);
    if (typeof prepared === 'number') return prepared;
    opts = prepared;
  }

  const priorAdopted = loaded.kind === 'found'
    && (loaded.receipt.program === 'adopt' || loaded.receipt.context.existingGoal === 'adopt');
  if (priorAdopted && selectedProgram !== 'integration' && !context.existingGoal) {
    context.existingGoal = 'adopt';
  }
  receipt.context = context;
  receipt.exclude = exclude;
  // An unattended audit can reach EOF before there's a usable agent. Verify it before replacing any state.
  const auditFix = selectedProgram === 'audit' && opts.fix;
  const deferReceipt = loaded.kind !== 'none' || auditFix;
  if (!deferReceipt) {
    saveReceipt(receipt);
    active.receipt = receipt;
  }
  const hasPreservedFiles = () => fresh && (
    (selectedProgram === 'integration' && existingContractFiles(repo).length > 0)
    || (selectedProgram === 'add' && existingAddContractFiles(repo).length > 0)
  );
  const cancel = (reason: string) => {
    if (loaded.kind !== 'none') {
      io.say(hasPreservedFiles() ? 'Cancelled. Your earlier run and Straddle files stay where they were.' : 'Cancelled. Your earlier run stays where it was.');
      return 130;
    }
    if (deferReceipt) {
      io.say("Cancelled. I haven't saved or changed anything.");
      return 130;
    }
    io.say(hasPreservedFiles() ? 'Cancelled. Your earlier Straddle files stay where they were.' : 'Cancelled.');
    return finish(receipt, 'aborted', reason);
  };

  if (programFor(selectedProgram).asksChoices && !context.choices) {
    const answered = await askChoices(io, detectSdkForContext(context), opts, currentDelivery(), selectedDelivery, context, facts);
    if (!answered) return cancel('you cancelled while choosing');
    receipt.context.choices = answered.choices;
    receipt.context.notificationSource = answered.notificationSource;
    receipt.context.sdkSource = answered.sdkSource;
    if (!deferReceipt) saveReceipt(receipt);
  }
  const bundle = await journeyBundle(opts, deferReceipt ? null : receipt, undefined, pending);
  if (typeof bundle === 'number') return bundle;
  const inspect = createClientInspector(opts.env, bundle, opts.workspace?.checked);
  const stopped = await chooseHandoff(
    receipt,
    opts,
    bundle,
    inspect,
    programFor(selectedProgram).asksChoices && receipt.context.choices
      ? async () => { await reviseReceiptChoices(io, receipt, opts, bundle, [], facts, !deferReceipt); }
      : undefined,
    facts,
  );
  if (stopped) {
    if (stopped.kind === 'blocked') return deferReceipt ? 1 : finish(receipt, 'blocked', stopped.reason);
    return cancel(stopped.reason);
  }
  if (await auditFixBlocked(io, receipt, opts, inspect)) return 130;
  const keptNotes: string[] = [];
  saveReceipt(receipt, {
    previous: loaded.kind === 'found' ? loaded.receipt : undefined,
    prepare(move) {
      if (!fresh) return;
      const stamp = Date.now();
      const eventsNote = keepAside(move, join(repo, WIZARD_DIR), ['events.jsonl'], `${loaded.kind === 'found' ? loaded.receipt.state : 'previous'}-${stamp}`, true);
      if (eventsNote) keptNotes.push(eventsNote);
      if (selectedProgram === 'integration') {
        const contractNote = keepAside(move, repo, CONTRACT_FILES, `previous-${stamp}`);
        if (contractNote) keptNotes.push(contractNote);
      } else if (selectedProgram === 'add') {
        const contractNote = keepAside(move, repo, ADD_CONTRACT_FILES, `previous-${stamp}`);
        if (contractNote) keptNotes.push(contractNote);
      }
    },
    afterSave() {
      for (const note of keptNotes) io.say(note);
      if (!fresh) return;
      pruneReviewArtifacts(repo, { pruneRunIds: loaded.kind === 'found' ? [loaded.receipt.runId] : [], keepRunId: receipt.runId, env: opts.env });
    },
  });
  active.receipt = receipt;
  return runProgram(io, receipt, opts, receipt.context.providers ?? [], inspect, bundle);
}

const UPGRADE_SKILL: SkillName = 'straddle-best-practices';
const UPGRADE_PROTECTED_FILES = [...CONTRACT_FILES, ...ADD_CONTRACT_FILES] as const;

export function isGuidedUpgrade(receipt: Receipt): boolean {
  return receipt.program === `skill:${UPGRADE_SKILL}` && receipt.context.existingGoal === 'upgrade-sdk';
}

function upgradeProgress(receipt: Receipt, env: NodeJS.ProcessEnv): string {
  return receipt.state === 'completed' ? 'The saved SDK upgrade is complete.'
    : `The saved SDK upgrade is unfinished. Run \`${wizardCommandPrefix({ env })} upgrade\` to check the current files again. Your existing edits stay in place.`;
}

function formatUpgradeSdk(
  pkg: string | null, sdk: ReturnType<typeof installedSdkVersion>, directApi?: boolean,
): string {
  if (!pkg) return directApi ? 'none (direct HTTP API)' : 'none';
  const version = sdk.installedPrecision === 'declared' ? sdk.declaredVersion : sdk.installedVersion ?? sdk.declaredVersion;
  return sanitizeOneLine(version ? `${pkg} ${version}` : pkg);
}

function warnUpgradeProtectedChanges(
  io: Prompter,
  session: SessionRun,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): void {
  const changed = UPGRADE_PROTECTED_FILES.filter((file) => before[file] !== after[file]);
  if (!changed.length) return;
  io.say(`  Warning: prior contract files changed during this upgrade session: ${changed.join(', ')}. Review the diff before continuing; I did not restore or remove any files.`);
  session.changedFiles = [...new Set([...session.changedFiles, ...changed])].sort();
}

function printUpgradeSummary(
  io: Prompter,
  report: UpgradeReport,
  receipt: Receipt,
  session: SessionRun,
  reviewOutcome: string,
): void {
  io.say(io.bold('Upgrade summary'));
  const facts = discover(receipt.repo, receipt.exclude);
  const before = formatUpgradeSdk(report.sdk.packageName, report.sdk, report.directApi);
  const after = formatUpgradeSdk(facts.straddleSdk?.package ?? null, installedSdkVersion(receipt.repo, facts, receipt.exclude), facts.straddleUsage?.directApi);
  row(io, 'SDK', `${before} -> ${after}`);
  row(io, 'Upgrade report', UPGRADE_REPORT);
  const changed = session.changedFiles.length ? session.changedFiles.map(sanitizeOneLine).join(', ') : 'none';
  row(io, 'Changed files', changed);
  for (const limit of new Set(session.evidenceLimits)) io.say(`  Not a complete list: ${sanitizeOneLine(limit)}`);
  row(io, 'Payment review', sanitizeOneLine(reviewOutcome));
  io.say();
}

async function applyGuidedUpgrade(
  opts: JourneyOptions,
  facts: RepoFacts,
  exclude: string[],
  report: UpgradeReport,
  loaded: LoadedReceipt,
  preContext?: Receipt['context'],
): Promise<number> {
  const { io, repo } = opts;
  const prefix = wizardCommandPrefix(opts);
  if (loaded.kind === 'invalid') throw new ReceiptConflict(`I can't read the saved Wizard receipt (${loaded.reason}). I left it untouched.`);
  if (loaded.kind === 'found') checkRunOwner(loaded.receipt);
  const bundle = await journeyBundle(opts, null);
  if (typeof bundle === 'number') return bundle;
  if (!Object.hasOwn(bundle.skills, UPGRADE_SKILL)) {
    io.say(sanitize(`I can't run guided SDK upgrade: skill "${UPGRADE_SKILL}" is not in the ${bundleLabel(bundle)}.`));
    return 1;
  }

  const inspect = createClientInspector(opts.env, bundle);
  const receipt = newReceipt({ repo, program: `skill:${UPGRADE_SKILL}`, pid: process.pid });
  const stopped = await chooseHandoff(receipt, opts, bundle, inspect);
  if (stopped) {
    if (stopped.kind === 'blocked') return 1;
    io.say("Cancelled. I haven't saved or changed anything.");
    return 130;
  }

  receipt.context = {
    language: preContext?.language ?? { value: facts.language.value, source: 'detected' },
    framework: preContext?.framework ?? { value: facts.framework.value, source: 'detected' },
    choices: null,
    providers: [],
    providerDetails: [],
    bankLink: facts.bankLink,
    ...(facts.bankLinks?.length ? { bankLinks: facts.bankLinks } : {}),
    straddleSdk: persistableStraddleSdk(facts.straddleSdk),
    straddleUsage: facts.straddleUsage,
    existingGoal: 'upgrade-sdk',
  };
  receipt.exclude = exclude;

  const keptNotes: string[] = [];
  saveReceipt(receipt, {
    previous: loaded.kind === 'found' ? loaded.receipt : undefined,
    prepare(move) {
      const eventsNote = keepAside(move, join(repo, WIZARD_DIR), ['events.jsonl'], `${loaded.kind === 'found' ? loaded.receipt.state : 'previous'}-${Date.now()}`, true);
      if (eventsNote) keptNotes.push(eventsNote);
    },
    afterSave() {
      for (const note of keptNotes) io.say(note);
      pruneReviewArtifacts(repo, { pruneRunIds: loaded.kind === 'found' ? [loaded.receipt.runId] : [], keepRunId: receipt.runId, env: opts.env });
    },
  });

  active.receipt = receipt;
  active.settled = null;
  const ready = await ensureReady(io, receipt, opts, inspect, bundle);
  if (typeof ready === 'number') {
    io.say(`Fix that, then run \`${prefix} upgrade\` again.`);
    return ready;
  }
  saveReceipt(receipt);

  const written = writeUpgradeReport(repo, report, exclude);
  if (!written.ok) {
    io.say(`Cannot write ${UPGRADE_REPORT}: ${sanitizeOneLine(written.reason)}.`);
    return finish(receipt, 'blocked', written.reason);
  }
  io.say(`  Wrote ${UPGRADE_REPORT}.`);

  const client = receipt.client;
  const label = client ? CLIENT_LABEL[client] : 'your coding agent';
  const manual = receipt.mode === 'manual';
  const support = postReviewSupport(receipt, ready.bundle);
  let baselineReady = false;
  let baselineSkipReason: string | null = null;
  if (support.supported) {
    const baseline = ensureBaseline(repo, receipt.runId, ready.bundle, opts.env, reviewExcludes(receipt.exclude), true);
    if (baseline.ok) {
      baselineReady = true;
      io.say(`  Recorded pre-upgrade baseline (${runRef(receipt.runId)}) so payment review scopes only the upgrade diff.`);
    } else {
      baselineSkipReason = baseline.reason;
      io.say(`  The payment review can't scope this repo (${sanitizeOneLine(baseline.reason)}); the upgrade will still run, and payment review will be skipped.`);
    }
  } else {
    baselineSkipReason = support.reason;
  }

  const upgradePrompt = [
    `Straddle Wizard program: ${UPGRADE_SKILL}. Start at ${UPGRADE_SKILL}.`,
    buildUpgradePrompt(report, baselineReady),
    contextForAgent(receipt, opts.env),
  ].join('\n');

  let upgradeOk = false;
  let upgradeOutcome = 'failed';
  let session: SessionRun;
  const upgradeNext = (label: string) => io.choose('Next', [
    { label, value: true },
    { label: 'Stop here', value: false },
  ], 0, undefined, undefined, undefined, [
    ...(ready.readinessDetails?.length ? [detailsShortcut<boolean>(io, ready.readinessDetails)] : []),
    privacyShortcut(io),
  ]);

  if (manual) {
    const cli = bundledCli();
    const { prompt, steps: todo } = manualHandoff({
      env: opts.env,
      client,
      skill: UPGRADE_SKILL,
      repo,
      context: upgradePrompt,
      cliDir: cli.kind === 'bundled' ? cli.dir : null,
      platform: process.platform,
    });
    const before = snapshot(repo, receipt.exclude);
    const beforeProtected = priorContractSnapshot(repo, UPGRADE_PROTECTED_FILES);
    const startedAt = new Date().toISOString();
    io.say(io.bold(`Guided SDK upgrade in ${label}`));
    io.say("  Use existing session: paste this upgrade handoff into your agent.");
    todo.slice(0, 2).forEach((s, i) => io.say(`    ${i + 1}. ${s}`));
    for (const line of prompt.split('\n')) io.say(`         ${line}`);
    todo.slice(2).forEach((s, i) => io.say(`    ${i + 3}. ${s}`));
    io.say();
    const back = await upgradeNext("I'm back: verify upgrade and run payment review");
    io.say();
    const after = snapshot(repo, receipt.exclude);
    const afterProtected = priorContractSnapshot(repo, UPGRADE_PROTECTED_FILES);
    session = {
      client,
      sessionId: null,
      skills: [UPGRADE_SKILL],
      startedAt,
      endedAt: new Date().toISOString(),
      exit: null,
      changedFiles: changedFiles(before, after),
      evidenceLimits: [...new Set([...before.limits, ...after.limits])],
      checklist: [],
    };
    receipt.sessions.push(session);
    warnUpgradeProtectedChanges(io, session, beforeProtected, afterProtected);
    if (!back) {
      const code = finish(receipt, 'ready', 'stopped during guided SDK upgrade');
      printUpgradeSummary(io, report, receipt, session, 'skipped (stopped before payment review)');
      return code;
    }
    upgradeOk = true;
    upgradeOutcome = 'completed';
  } else {
    io.say(io.bold(`Guided SDK upgrade in ${label}`));
    io.say(`  ${label} opens here to apply the SDK upgrade from ${UPGRADE_REPORT}, update affected call sites, and run local tests.`);
    io.say('  Approve or deny each code change and any Sandbox preview in your agent.');
    io.say();

    if (io.isInteractive && !opts.yes && !opts.noInput && !await upgradeNext(`Start ${label}`)) {
      io.say(`Stopped before launch. Run \`${prefix} upgrade\` to check the current files again.`);
      return finish(receipt, 'ready', 'stopped before guided SDK upgrade');
    }
    const runDir = join(repo, WIZARD_DIR, 'runs', receipt.runId);
    mkdirSync(runDir, { recursive: true });
    const eventsFile = eventsPath(repo);
    const settingsPath = join(runDir, `session-${receipt.sessions.length + 1}.settings.json`);
    const hook = claudeHook(eventsFile, repo, UPGRADE_REPORT, ['--protect', UPGRADE_PROTECTED_FILES.join(',')]);
    const steps = stepCounts(ready.bundle, [UPGRADE_SKILL]);
    const statusCommand = [
      process.execPath,
      STATUSLINE_SCRIPT,
      '--repo', repo,
      '--steps', steps.map((s) => `${s.skill}:${s.total}`).join(','),
      '--start', UPGRADE_SKILL,
      '--program', receipt.program,
      ...receipt.exclude.flatMap((e) => ['--exclude', e]),
    ];
    const hooks = {
      SessionStart: [{ hooks: hook }],
      SessionEnd: [{ hooks: hook }],
      Stop: [{ hooks: hook }],
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: hook }],
      PostToolUse: [{ hooks: hook }],
    };
    if (client === 'claude') writeFileSync(settingsPath, JSON.stringify({
      hooks,
      statusLine: claudeStatusLine(statusCommand),
    }, null, 2));

    session = { client, sessionId: null, skills: [UPGRADE_SKILL], startedAt: new Date().toISOString(), endedAt: null, exit: null, changedFiles: [], evidenceLimits: [], checklist: [] };
    const before = snapshot(repo, receipt.exclude);
    const beforeProtected = priorContractSnapshot(repo, UPGRADE_PROTECTED_FILES);
    receipt.sessions.push(session);
    receipt.state = 'running';
    receipt.stateReason = `Guided SDK upgrade running in ${label}`;
    saveReceipt(receipt);

    const follower = client === 'codex' ? followCodex(opts.env, repo, eventsFile, Date.now() - 1000, null) : null;
    const chatsBefore = client === 'cursor' ? cursorTranscripts(opts.env, repo) : null;
    const exit = await launchSession(session, opts, ready.bundle, settingsPath, upgradePrompt, null, resolveManagedMcp(repo, opts.env, journeyEnvironment(opts), opts.sandbox));
    const rollout = follower?.stop();

    session.endedAt = new Date().toISOString();
    session.exit = { code: exit.code, signal: exit.signal };
    const events = readObservedEvents(eventsFile).events.filter((e) => e.at >= session.startedAt);
    const claudeSession = client === 'claude' ? events.findLast((e) => e.kind === 'session-start' && e.session) : undefined;
    const chat = chatsBefore ? cursorChat(opts.env, repo, null, chatsBefore) : null;
    session.sessionId ??= rollout?.session ?? (claudeSession?.kind === 'session-start' ? claudeSession.session ?? null : chat?.id ?? null);
    const transcripts = chat?.transcript ? [chat.transcript] : [...new Set(events.flatMap((e) => (e.kind === 'session-start' && e.transcript ? [e.transcript] : [])))];
    const messages = rollout?.text ?? transcripts.flatMap((path) => transcriptAssistantMessages(path));
    session.checklist = verifyChecklist(messages.join('\n'));
    const after = snapshot(repo, receipt.exclude);
    const afterProtected = priorContractSnapshot(repo, UPGRADE_PROTECTED_FILES);
    session.changedFiles = changedFiles(before, after);
    session.evidenceLimits = [...new Set([...before.limits, ...after.limits])];

    const ended = exit.error ? `${label} couldn't start: ${exit.error}` : exit.signal ? `${label} ended by signal ${exit.signal}` : `${label} exited with code ${exit.code}`;
    io.say(io.bold(`Upgrade session ended (${ended})`));
    warnUpgradeProtectedChanges(io, session, beforeProtected, afterProtected);
    for (const e of events) if (e.kind === 'edit-denied') {
      const safePath = sanitizeOneLine(e.path);
      if ((UPGRADE_PROTECTED_FILES as readonly string[]).includes(e.path)) {
        io.say(`  Blocked an edit to a prior contract file during ${prefix} upgrade: ${safePath}. Write upgrade notes to ${UPGRADE_REPORT} instead.`);
      } else {
        io.say(`  Blocked an edit during SDK upgrade: ${safePath}`);
      }
    }
    const markers = chat?.transcript ? messages.flatMap(parseMarkers) : events.flatMap((e) => e.kind === 'marker' ? [e.marker] : []);
    const terminal = markers.findLast((m) => m.skill === UPGRADE_SKILL && m.kind !== 'progress');
    if (exit.error) {
      finish(receipt, 'blocked', ended);
      upgradeOutcome = ended;
    } else if (exit.signal) {
      finish(receipt, 'aborted', `${ended} during SDK upgrade`);
      io.say(`  ${ended} during SDK upgrade. Nothing is rolled back; the work already done stays in place: ${session.changedFiles.length ? session.changedFiles.map(sanitizeOneLine).join(', ') : 'no file changes'}.`);
      upgradeOutcome = `interrupted (${ended})`;
    } else if (exit.code !== 0) {
      finish(receipt, 'blocked', `${ended} during SDK upgrade`);
      upgradeOutcome = ended;
    } else if (terminal?.kind === 'abort') {
      const reason = terminal.reason ?? 'no reason given';
      finish(receipt, 'aborted', `your agent reported STRADDLE_ABORT for SDK upgrade: ${reason}`);
      io.say(`  Your agent reported STRADDLE_ABORT for SDK upgrade: ${sanitizeOneLine(reason)}. Nothing is rolled back; the work already done stays in place.`);
      upgradeOutcome = `aborted (${reason})`;
    } else if ((terminal || observedRun(receipt)) && !skillRoute(UPGRADE_SKILL).advanceOn.includes(terminal?.status ?? '')) {
      upgradeOutcome = terminal ? `handoff status: ${sanitizeOneLine(terminal.status ?? 'missing')}` : 'no completion handoff';
      finish(receipt, 'blocked', `SDK upgrade stopped (${upgradeOutcome})`);
    } else {
      upgradeOk = true;
      upgradeOutcome = 'completed';
    }
    io.say();
  }

  let reviewOutcome: string;
  if (!upgradeOk) {
    reviewOutcome = `skipped (upgrade ${upgradeOutcome})`;
  } else if (baselineReady) {
    const review = await runReview(io, receipt, ready, opts, {
      allowNoPlan: true,
      completedLabel: 'Guided SDK upgrade',
      intro: 'Guided SDK upgrade is done.',
      stopLabel: 'Skip payment review',
      autoStart: true,
    });
    if (!review.ok && review.stopped === 'skipped') {
      finish(receipt, 'completed', 'guided SDK upgrade completed; payment review skipped', { env: opts.env });
      reviewOutcome = `skipped (${review.reason}; run \`${prefix} review --base <ref>\` after committing)`;
    } else if (!review.ok && review.stopped) {
      finish(receipt, 'aborted', review.reason, { keepReviewBaseline: true, env: opts.env });
      reviewOutcome = `cancelled (${review.reason}; upgrade edits stay in place; run \`${prefix} review --base <ref>\` after committing)`;
    } else if (!review.ok) {
      finish(receipt, 'completed', 'guided SDK upgrade completed; payment review incomplete', { env: opts.env });
      reviewOutcome = `incomplete (${review.reason}; run \`${prefix} review --base <ref>\` after committing)`;
    } else {
      finish(receipt, 'completed', `guided SDK upgrade completed; payment review: ${review.statusLine}`, { env: opts.env });
      reviewOutcome = `${review.statusLine} (saved to ${REVIEW_REPORT})`;
    }
    io.say();
  } else {
    finish(receipt, 'completed', 'guided SDK upgrade completed', { env: opts.env });
    reviewOutcome = `skipped (${baselineSkipReason ?? 'unavailable'}; run \`${prefix} review --base <ref>\` after committing)`;
    io.say(`  Payment review skipped (${sanitizeOneLine(baselineSkipReason ?? 'unavailable')}). Commit your changes and run \`${prefix} review --base <ref>\` to review the upgrade diff.`);
    io.say();
  }

  printUpgradeSummary(io, report, receipt, session, reviewOutcome);
  const code = EXIT_CODE[receipt.state];
  if (opts.offerLog && readObservedEvents(eventsPath(repo)).events.length) {
    active.settled = code;
    opts.workspace?.release();
    await offerLog(io, repo);
  }
  return code;
}

function upgradeActions(report: UpgradeReport, addCommand: string) {
  const missingFeatureItems: Array<{ capability: AddCapability; relevance: string }> = [];
  const seenCaps = new Set<AddCapability>();
  for (const item of report.optionalFeatures) {
    if (item.addCapability !== null && !seenCaps.has(item.addCapability)) {
      seenCaps.add(item.addCapability);
      missingFeatureItems.push({ capability: item.addCapability, relevance: item.relevance });
    }
  }

  type UpgradeAction = 'apply' | 'add-feature' | 'done';
  const actions: Array<{ label: string; value: UpgradeAction; hint: string }> = [];
  if (report.canApplyUpgrade) {
    const targetPkg = sanitizeOneLine(report.sdk.recommendedPackage ?? report.sdk.packageName ?? 'Straddle SDK');
    const targetVer = report.sdk.latestVersion ? ` ${sanitizeOneLine(report.sdk.latestVersion)}` : '';
    actions.push({
      label: 'Apply guided SDK upgrade',
      value: 'apply',
      hint: report.sdk.status === 'no-sdk'
        ? `Install ${targetPkg}${targetVer}, migrate call sites, run local tests, and run payment review`
        : `Upgrade ${targetPkg} to${targetVer || ' latest'}, update affected call sites, run local tests, and run payment review`,
    });
  }
  if (missingFeatureItems.length > 0) {
    const sample = missingFeatureItems.slice(0, 3).map((item) => item.capability).join(', ');
    actions.push({
      label: `Add a missing feature (\`${addCommand}\`)`,
      value: 'add-feature',
      hint: `Hand off directly to ${addCommand} (${sample}${missingFeatureItems.length > 3 ? ', …' : ''})`,
    });
  }
  actions.push({
    label: 'Done (leave repository unchanged)',
    value: 'done',
    hint: 'Exit without creating or modifying any files',
  });

  return { actions, missingFeatureItems };
}

async function upgradeChoice<T extends string>(io: Prompter, prompts: InlinePrompter | null, message: string, items: readonly Option<T>[]) {
  if (!prompts) return io.choose(message, items, 0);
  const selected = await prompts.select({
    message,
    items: items.map(({ value, label, hint }) => ({ value, label: hint ? `${label}  ${hint}` : label })),
  });
  return items.find(item => item.value === selected)?.value ?? null;
}

async function chooseUpgradeStep(io: Prompter, prompts: InlinePrompter | null, report: UpgradeReport, addCommand: string) {
  const { actions, missingFeatureItems } = upgradeActions(report, addCommand);
  for (; ;) {
    const action = await upgradeChoice(io, prompts, 'What would you like to do next?', actions);
    io.say();
    if (action !== 'add-feature') return action;
    const picked = await upgradeChoice<AddCapability | 'back'>(
      io, prompts, `Which missing feature do you want to add with \`${addCommand}\`?`,
      [
        ...missingFeatureItems.map(({ capability, relevance }) => ({
          label: `${ADD_CAPABILITY_SPECS[capability].label} (${capability})`,
          value: capability,
          hint: sanitizeOneLine(relevance),
        })),
        { label: 'Back', value: 'back' },
      ],
    );
    io.say();
    if (picked !== 'back') return picked;
  }
}

async function runUpgradeFlow(
  opts: JourneyOptions,
  pre: { facts: RepoFacts; exclude: string[]; context?: Receipt['context']; loaded: LoadedReceipt },
): Promise<number> {
  const { facts, exclude } = pre;
  const localBundleCheck = opts.resolvedBundle
    ? { ok: true as const, bundle: opts.resolvedBundle }
    : findBundle({ override: opts.bundlePath, env: opts.env });
  const report = await runUpgradeAudit({
    repo: opts.repo,
    exclude,
    env: opts.env,
    bundlePath: opts.bundlePath,
    facts: !facts.straddleSdk && pre.context?.language.source === 'developer'
      ? { ...facts, language: { value: pre.context.language.value, evidence: [] } } : facts,
    bundle: localBundleCheck.ok ? localBundleCheck.bundle : null,
  });

  const { io, streams } = commandReport(opts);
  io.say(await formatUpgradeReportScrollback(report, io.scrollback));
  io.say();
  if (journeyEnvironment(opts) === 'production') {
    io.say(`Run \`${wizardCmd('upgrade', opts)} --env sandbox\` to apply an SDK upgrade or add a feature.`);
    return 0;
  }

  const prompts = streams && createInlinePrompter(streams);
  const action = await chooseUpgradeStep(io, prompts, report, wizardCmd('add', opts));
  if (action === 'done') {
    io.say('Done. No files were created or modified.');
    return 0;
  }
  if (!action) {
    io.say("Cancelled. I haven't saved or changed anything.");
    return 130;
  }
  if (action === 'apply') return applyGuidedUpgrade(opts, facts, exclude, report, pre.loaded, pre.context);
  return start('add', {
    ...opts,
    explicitDir: true,
    exclude,
    addCapability: action,
    commandArgs: ['add', action],
  });
}

export async function upgrade(opts: JourneyOptions): Promise<number> {
  active.settled = null;
  const gated = await gateProduction(opts, ['straddle-upgrade'], 'Upgrade');
  if (typeof gated === 'number') return gated;
  opts = gated;
  const target = await resolveWorkspaceTarget(opts, opts.commandArgs ?? ['upgrade']);
  if (typeof target === 'number') return target;
  opts = target;
  opts.workspace?.project(opts.repo);
  const loaded = loadReceipt(opts.repo);
  const exclude = receiptExcludes(loaded, opts.exclude);
  const facts = discover(opts.repo, exclude);
  if (!hasExistingStraddle(facts)) {
    opts.io.say('No existing Straddle integration was detected in this repository (no Straddle SDK declared in manifests and no active Straddle SDK or HTTP API usage found in non-test source files).');
    const prefix = wizardCommandPrefix(opts);
    opts.io.say(`Run \`${prefix}\` for greenfield onboarding, or run \`${prefix} upgrade\` inside a repository that already uses Straddle.`);
    return 1;
  }
  return runUpgradeFlow(opts, { facts, exclude, loaded });
}

// For status: the saved program as the status line shows it, from the files and recorded events, and the
// steps you chose to finish without.
export function savedStatus(receipt: Receipt, env: NodeJS.ProcessEnv = process.env): { progress: string; skippedSteps: SkillName[] } {
  if (isGuidedUpgrade(receipt)) return { progress: upgradeProgress(receipt, env), skippedSteps: [] };
  const now = savedProgress(receipt, withRunFacts(receipt).context.providers!);
  const note = eventNote(now);
  return { progress: `${statusLine(now.items)}${note ? ` (${note})` : ''}`, skippedSteps: now.items.filter((p) => p.skipped).map((p) => p.skill) };
}

export function savedProgressItems(receipt: Receipt): StepProgress[] {
  if (isGuidedUpgrade(receipt)) return [];
  return savedProgress(receipt, withRunFacts(receipt).context.providers!).items;
}

// Manual runs have no status handoff when the next session can't start.
export function savedHandoff(saved: Receipt, config: StraddleConfiguration, env: NodeJS.ProcessEnv = process.env, environment: 'sandbox' | 'production' = 'sandbox'): Handoff | null {
  if (saved.mode !== 'manual' || isGuidedUpgrade(saved)) return null;
  const receipt = withRunFacts(saved);
  const now = savedProgress(receipt, receipt.context.providers!);
  const next = nextStep(now.items);
  if (!next) return null;
  const { sends, missing, runnable, blockedPlan } = sessionSteps(receipt, now.items, next, config)!;
  return sends === 0 || missing || blockedPlan ? null
    : handoffFor(receipt, runnable, env, false, config.savedLogin ? { kind: 'saved' } : undefined, false, undefined, false, environment);
}
