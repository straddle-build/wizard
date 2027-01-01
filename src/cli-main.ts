import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import { formatAddCapabilityError, resolveAddCapability } from './add.ts';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference, supportsTask,
  type AgentReadiness, type Blocked,
} from './agent-choice.ts';
import { formatAuditError, resolveAuditTarget } from './audit.ts';
import { PLUGIN_RELEASES, bundleLabel, type Bundle } from './bundle.ts';
import {
  BINARY, CLIENT_LABEL, CLIENT_NAMES, CODEX_ASK_PERMISSIONS, EVENT_SURFACE, HEADLESS_ASK_CLIENTS, LOGIN_COMMAND, MCP_BINARY, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES,
  MCP_ONLY_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS,
  applyFilePlan, displayCommand, inspectClient, inspectExtraMcpClient, inspectMcpClient, installPlan,
  isClientName, isExtraMcpClientState, isMcpClientName, isMcpOnlyClientName, mcpAddPlan, mcpRemovePlan,
  isReviewClientName, removePlan, runCommands, sessionPluginPlan, updatePlan,
  type AskClientName, type ClientName, type ClientState, type McpClientName, type McpConfigPlan,
} from './clients.ts';
import { wizardCommandPrefix, wizardCommandTokens } from './command.ts';
import type { CompanionDisclosureRequest } from './companion-view.ts';
import { straddleConfiguration } from './configuration.ts';
import { runDoctorCommand } from './doctor.ts';
import { resolveExecutable } from './exec-path.ts';
import { investigationOnlyOptions, runInvestigationCommand } from './investigate.ts';
import { findBundle, handleInterrupt, prepareBundle, printPlan, resume, runTestCommand, savedHandoff, savedStatus, start, upgrade, type JourneyOptions } from './journey.ts';
import { preview, Workspace } from './preview.ts';
import { ASK_SKILL, PRODUCTION_WARNING_COPY, PROGRAMS, QUICKSTART_SKILL, REVIEW_SKILL, resolveEnvironment, type ProgramName, type WizardEnvironment } from './programs.ts';
import { handleQuickstartInterrupt, runQuickstart } from './quickstart.ts';
import { sandboxEnv } from './sandbox.ts';
import { openFile, redact, writeLog } from './log.ts';
import { runMcpTutorial } from './mcp-tutorial.ts';
import {
  PLAYBOOK_SLUGS, formatDiscoveryError, formatPlaybook, formatPlaybookList, playbookListScrollbackDocument, playbookScrollbackDocument, resolvePlaybook,
} from './playbooks.ts';
import { WIZARD_DIR, loadReceipt, receiptExcludes, type Mode } from './receipt.ts';
import { ReceiptConflict } from './receipt-store.ts';
import { reconcileOptions, runReconcileCommand } from './reconcile.ts';
import { StateFileError } from './state-files.ts';
import {
  formatReviewSummary, hasReview, readReviewedUnifiedDiff, reviewErrorResult, reviewScrollbackDocument, runStandaloneReview, validateBaseRef,
  type ReviewClientName, type ReviewPreparation, type StandaloneReviewResult,
} from './review.ts';
import { bundleSkillCatalog, formatSkillError, formatSkillList, resolveBundleSkill } from './skills.ts';
import { generatePrSummary } from './summary.ts';
import { discardPending, numberedLine, spawnInteractive } from './terminal.ts';
import { sanitize } from './tui.ts';
import { isCIEnv } from './tui-app.ts';
import { createInlinePrompter, shouldUseInlineTuiPrompt, type InlineSpinnerHandle } from './tui-prompt.ts';
import { renderScrollbackMarkdown, renderScrollbackReport, shouldUseTuiScrollback } from './tui-scrollback.ts';
import { Prompter } from './ui.ts';
import { bundledCli, cliSummary } from './straddle-cli.ts';
import { runUpgradeAudit } from './upgrade.ts';
import { WIZARD_VERSION } from './version.ts';
import { findActions, formatWhich, isWhichQuery } from './which.ts';
import type { WorkbenchTask } from './workbench/types.ts';
import { Numbered } from './workspace-screen.ts';

function usage(env: NodeJS.ProcessEnv): string {
  const prefix = wizardCommandPrefix({ env });
  return `Straddle Wizard ${WIZARD_VERSION}

Ask about Straddle, browse payment guides, or work on an integration with your coding agent.

  ${prefix}                           Open Wizard Home in an interactive terminal
  ${prefix} companion [--plain]       Connect to a pending Claude Code, Codex, or OMP planning session
  ${prefix} agent-context [--json]    Describe supported commands and their effects without reading a project or starting an agent
  ${prefix} which <query> [--json]    Find ranked Wizard actions by describing a task without running them
  ${prefix} quickstart                Try Straddle in an example app built from your idea, in a new folder or Git branch (your project stays as it is)
  ${prefix} integration               Review your project and configure an integration: Setup, Plan, Migrate (when you use another payment provider), Integrate, Test, Go Live
  ${prefix} resume                    Pick up at the first unfinished step, from the files the skills wrote
  ${prefix} setup | plan | integrate | test
  ${prefix} adopt                     Inspect an existing Straddle integration and draft a reviewable baseline plan (no code edits)
  ${prefix} add [capability]          Add one Straddle capability to an existing integration (plan approval, Sandbox test, payment review)
  ${prefix} upgrade [--json]          Check installed SDK and changelog gaps, apply a guided SDK upgrade, or add missing features
  ${prefix} get-started | migrate | go-live
  ${prefix} audit [area] [--fix]      Run the full integration audit, or a targeted audit area declared in the plugin bundle
  ${prefix} review --base <ref> [--ci] [--json] [--client claude|codex]
${' '.repeat(prefix.length + 29)}Run isolated read-only payment review on git diff from <ref> to HEAD
  ${prefix} playbook list [--json]    Browse payment guides offline without connecting an account
  ${prefix} playbook <name> [--json]  Show the evidence and time basis for a guide without running it
  ${prefix} investigate [--plain]     Preview and approve one masked payment read in Sandbox or Production in your terminal
      investigate charge <id> | investigate payout <id> | investigate payments
      Environment: --env sandbox|production. Without --env, a command with a target follows STRADDLE_ENVIRONMENT and defaults to sandbox.
      Scope: --integration-type direct|saas|marketplace. Platforms need --account <id>.
      Payments: --external-id <id>, --customer-id <id>, --payment-status <status>, --payment-type charge|payout, --limit 1..25 (default 10, newest first).
      Interactive approval is required. Piped input and --yes exit with code 2 without reading payments.
  ${prefix} reconcile [--json]        Match synced payments to funding events from the Straddle CLI's local records, after you approve the preview
      One view: --funding-event <id> or --outstanding. Without either, Wizard asks.
      Scope: --env sandbox|production, --integration-type direct|saas|marketplace, --account <id> for platforms, --db <path> for another local store.
      Refreshing local records is a separate approval. --dry-run prints the command without reading records or asking.
  ${prefix} ask <question>            Ask a Straddle question using your local coding agent (Claude Code or Codex) and public Docs MCP
      Codex runs in a read-only sandbox. ${CODEX_ASK_PERMISSIONS}
  ${prefix} skill list [--json]       List all skills in the resolved Straddle plugin bundle
  ${prefix} skill <name>              Run any published skill directly in your coding agent (alias: skill run <name>)
  ${prefix} update                    Bring the Straddle skills up to date, show what changed, and update every agent that has them
  ${prefix} install | update | remove [--client ${PLUGIN_INSTALL_CLIENTS.join('|')}] [--yes]
  ${prefix} mcp add | mcp remove [--client ${MCP_CLIENT_NAMES.join('|')}] [--yes] [--dry-run]
  ${prefix} mcp tutorial [--json]     Verify hosted Sandbox MCP connectivity in read-only mode without editing repo files
  ${prefix} doctor [--json]           Run local zero-agent setup diagnostics (Node, Straddle CLI auth/capabilities, clients, MCP)
  ${prefix} status [--json]
  ${prefix} log                       Open this repo's recorded sessions as a local page, grouped by step, secrets redacted
  ${prefix} summary [--json]          Generate a redaction-verified PR and compliance summary (straddle-pr-summary.md)

Options
  --preview           Open Wizard Home, with numbered menus if the full-screen workspace isn't available
  --plain             Use numbered Home and prompts without the full-screen workspace
  --env <name>        Session environment: sandbox (default) or production (live account, read-only; never saved)
  --dir <path>        Repo to work in (default: current directory)
  --client <name>     ${CLIENT_NAMES.join(', ')} (MCP also accepts ${MCP_ONLY_CLIENT_NAMES.join(', ')})
                      Ask and payment review support Claude Code and Codex only.
  --mode <mode>       auto (Launch agent) or manual (Use existing session). Omit --client in manual mode for any other agent.
  --base <ref>        Git base for payment review (required for ${prefix} review; skill defaults to HEAD^)
  --ci                Run review or an integration journey without interactive prompts
  --no-input          Run non-interactively without interactive prompts
  --fix               Remediate selected Critical/High audit findings, then run payment review. With closed piped input, select all.
  --bundle <path>     Use this local Straddle skills directory instead of a plugin release, for testing (or STRADDLE_WIZARD_BUNDLE)
  --exclude <glob>    Extra sensitive path I never open (repeatable, or STRADDLE_WIZARD_EXCLUDE=a,b)
  --yes               Approve setup checks, the ask skills download, and install/update/remove/mcp commands
  --dry-run           Print the ${prefix} mcp add/remove plan or the ${prefix} reconcile command without modifying anything
  --json              Machine-readable output for status, doctor, mcp tutorial, skill list, playbook, reconcile, review, summary, upgrade, agent-context, and which`;
}

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}
function emitReviewJson(result: StandaloneReviewResult): never {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.exitCode);
}
function failDiscovery(json: boolean, code: Parameters<typeof formatDiscoveryError>[0], message: string, choices?: readonly string[]): never {
  const exitCode = code === 'execution_error' ? 1 : 2;
  if (!json) fail(choices ? `${message}\nChoices: ${choices.join(', ')}` : message, exitCode);
  process.stdout.write(`${formatDiscoveryError(code, message, choices)}\n`);
  process.exit(exitCode);
}
const COMMAND_OPTIONS = { investigate: investigationOnlyOptions, reconcile: reconcileOptions };
const reconcileUsage = () => `Use ${prefix} reconcile [--funding-event <id> | --outstanding] [--env sandbox|production] [--integration-type direct|saas|marketplace] [--account <id>] [--db <path>] [--dry-run] [--json] [--plain].`;

function rejectMisplacedOption(command: string | undefined, options: readonly string[]) {
  for (const option of options) {
    const owners = Object.entries(COMMAND_OPTIONS).filter(([, supported]) => Object.hasOwn(supported, option)).map(([name]) => name);
    if (owners.length && !owners.some(name => name === command)) {
      throw new Error(`--${option} is only supported with ${owners.map(name => `${prefix} ${name}`).join(' and ')}.`);
    }
  }
}

function firstPositional(rawArgs: readonly string[]): string | undefined {
  const valueFlags = new Set(['--env', '--dir', '--client', '--mode', '--base', '--bundle', '--exclude']);
  for (const [option, { type }] of Object.entries({ ...investigationOnlyOptions, ...reconcileOptions })) {
    if (type === 'string') valueFlags.add(`--${option}`);
  }
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (valueFlags.has(arg)) i++;
    else if (!arg.startsWith('-')) return arg;
  }
}

// The one-line usage for commands that answer a bad option themselves, as JSON when asked.
function optionUsage(command: string | undefined): string | undefined {
  switch (command) {
    case 'reconcile': return `Invalid reconcile arguments. ${reconcileUsage()}`;
    case 'agent-context': return `Use ${prefix} agent-context [--json] [--plain] [--bundle <path>].`;
    case 'which': return `Use ${prefix} which <query> [--json] [--plain] [--bundle <path>].`;
    case 'playbook': return `Invalid option. \`${prefix} playbook\` accepts only \`--json\` and \`--plain\`.`;
    default: return undefined;
  }
}

function failArgs(rawArgs: readonly string[], message: string): never {
  const command = firstPositional(rawArgs);
  const json = rawArgs.includes('--json');
  const shortUsage = optionUsage(command);
  if (shortUsage) failDiscovery(json, 'unsupported_option', shortUsage);
  if (command === 'investigate') {
    fail(`Invalid investigate arguments. Use ${prefix} investigate [charge <id> | payout <id> | payments] [--env sandbox|production] [--account <id>] [--plain]. See --help for filters.`);
  }
  if (command === 'ask' || (command === 'skill' && rawArgs.includes(ASK_SKILL))) {
    fail(`Use ${prefix} ask <question> [--client claude|codex] [--bundle <path>] [--plain] [--yes].`);
  }
  if (command === 'review' && json) {
    emitReviewJson(reviewErrorResult({ repo: process.cwd(), baseRef: '', ci: rawArgs.includes('--ci'), exitCode: 2 }, message));
  }
  return fail(`${message}\n\n${usage(env)}`);
}

function readArgs() {
  try {
    const parsed = parseArgs({
      allowPositionals: true,
      options: {
        ...investigationOnlyOptions,
        ...reconcileOptions,
        env: { type: 'string' },
        preview: { type: 'boolean' },
        plain: { type: 'boolean' },
        dir: { type: 'string' },
        client: { type: 'string' },
        mode: { type: 'string' },
        base: { type: 'string' },
        ci: { type: 'boolean' },
        'no-input': { type: 'boolean' },
        fix: { type: 'boolean' },
        bundle: { type: 'string' },
        exclude: { type: 'string', multiple: true },
        yes: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
    rejectMisplacedOption(parsed.positionals[0], Object.keys(parsed.values));
    return parsed;
  } catch (error) {
    return failArgs(process.argv.slice(2), error instanceof Error ? error.message : String(error));
  }
}

function exclusions(extra: readonly string[] = []) {
  return [...extra, ...(env.STRADDLE_WIZARD_EXCLUDE?.split(',').map(s => s.trim()).filter(Boolean) ?? [])];
}

async function runCompanionPane(
  request: CompanionDisclosureRequest, source: 'home' | 'manual' | 'launched', plain = false, exclude = exclusions(),
): Promise<number | undefined> {
  const { attachCompanionRun, declineCompanionRun } = await import('./companion.ts');
  const { runCompanionDisclosure, runCompanionWorkbench } = await import('./companion-workbench.ts');
  const ui = { plain, noColor: Boolean(env.NO_COLOR) };
  if (source !== 'launched' && await runCompanionDisclosure(request, ui) === 'decline') {
    declineCompanionRun(request.runId, env);
    return source === 'home' ? undefined : 0;
  }
  const pane = attachCompanionRun(request.runId, { env, exclude });
  if (!pane.ok) {
    process.stderr.write(`${pane.reason}\n`);
    return source === 'home' ? undefined : 1;
  }
  return runCompanionWorkbench(pane.host, ui);
}

async function companion(args: string[]) {
  if (args[0] && !args[0].startsWith('-')) {
    const { runCompanionAgentCommand } = await import('./companion.ts');
    return runCompanionAgentCommand(args, { env, cwd: process.cwd(), cliEntrypoint: process.argv[1] });
  }
  const companionUsage = `Use ${prefix} companion [--dir <path>] [--plain].`;
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        run: { type: 'string' },
        dir: { type: 'string' },
        plain: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    }));
  } catch {
    fail(companionUsage);
  }
  if (values.version) { say(WIZARD_VERSION); return 0; }
  if (values.help) { say(usage(env)); return 0; }
  const { COMPANION_RUN_ID } = await import('./companion-launcher.ts');
  if (values.dir?.trim() === '' || (values.run !== undefined && !COMPANION_RUN_ID.test(values.run))) fail(companionUsage);
  const { resolveCompanionRunForPane } = await import('./companion.ts');
  const run = resolveCompanionRunForPane({ env, runId: values.run, repo: resolve(values.dir ?? '.') });
  if (run.kind === 'none') fail(run.reason, 1);
  return runCompanionPane(run.disclosure, run.needsDisclosure ? 'manual' : 'launched', values.plain);
}

const env = process.env;
const prefix = wizardCommandPrefix({ env });
const say = (line = '') => process.stdout.write(`${line}\n`);
if (process.argv[2] === 'companion') {
  const code = await companion(process.argv.slice(3));
  await new Promise<void>(done => process.stdout.write('', () => done()));
  process.exit(code);
}
const { values, positionals } = readArgs();

if (values.version) { say(WIZARD_VERSION); process.exit(0); }
if (values.help || positionals[0] === 'help') { say(usage(env)); process.exit(0); }

const discovery = positionals[0];
if (discovery === 'agent-context' || discovery === 'which') {
  const json = Boolean(values.json);
  const query = positionals[1];
  if (discovery === 'agent-context' && positionals.length !== 1) {
    failDiscovery(json, 'invalid_arguments', `${prefix} agent-context takes no positional arguments.`);
  }
  if (discovery === 'which' && (positionals.length !== 2 || !isWhichQuery(query))) {
    failDiscovery(json, 'invalid_arguments', `Use ${prefix} which \"describe a task\". Supply one nonblank query of up to 256 characters without control characters.`);
  }
  if (Object.keys(values).some(key => !['json', 'plain', 'bundle'].includes(key))) {
    failDiscovery(json, 'unsupported_option', `${prefix} ${discovery} accepts only --json, --plain and --bundle <path>.`);
  }
  if (values.bundle !== undefined && !values.bundle.trim()) failDiscovery(json, 'invalid_arguments', '--bundle requires a non-empty path.');
  try {
    const { buildAgentContext, formatAgentContext, inspectAgentBundle } = await import('./agent-context.ts');
    const bundle = inspectAgentBundle(env, values.bundle);
    if (values.bundle && !bundle) failDiscovery(json, 'invalid_arguments', 'Choose a readable, compatible Straddle plugin directory for --bundle.');
    const context = buildAgentContext(bundle, wizardCommandTokens({ env }));
    const output = query !== undefined ? formatWhich(findActions(query, context, values.bundle !== undefined), json)
      : json ? JSON.stringify(context, null, 2) : formatAgentContext(context);
    await new Promise<void>(resolve => process.stdout.write(`${output}\n`, () => resolve()));
    process.exit(0);
  } catch {
    failDiscovery(json, 'execution_error', 'Wizard could not describe the installed commands.');
  }
}

if (positionals[0] === 'playbook') {
  const json = Boolean(values.json);
  const unsupported = Object.keys(values).find((flag) => flag !== 'json' && flag !== 'plain');
  if (unsupported) failDiscovery(json, 'unsupported_option', `\`--${unsupported}\` is not supported with \`${prefix} playbook\`.`);
  const name = positionals[1];
  if (name === undefined || positionals.length > 2) {
    failDiscovery(json, 'invalid_arguments', `Use \`${prefix} playbook list\` or \`${prefix} playbook <name>\`.`, PLAYBOOK_SLUGS);
  }
  const guide = resolvePlaybook(name);
  if (name !== 'list' && !guide) failDiscovery(json, 'unknown_playbook', `Unknown playbook. Run \`${prefix} playbook list\` to see the guides.`, PLAYBOOK_SLUGS);
  const report = json ? null
    : await renderScrollbackReport(guide ? playbookScrollbackDocument(guide) : playbookListScrollbackDocument(), { env, plain: values.plain });
  const output = report ?? `${guide ? formatPlaybook(guide, json) : formatPlaybookList(json)}\n`;
  await new Promise<void>((done) => process.stdout.write(output, () => done()));
  process.exit(0);
}

if (positionals[0] === 'investigate') {
  const unsupported = Object.keys(values).find(key => key !== 'plain' && key !== 'env' && !Object.hasOwn(investigationOnlyOptions, key));
  if (unsupported) fail(`\`--${unsupported}\` is not supported with \`${prefix} investigate\`. Approve the preview interactively.`);
  const result = await runInvestigationCommand({ env, values, positionals: positionals.slice(1), plain: values.plain });
  if (result.code) fail(result.lines.join('\n'), result.code);
  if (result.lines.length) say(result.lines.join('\n'));
  await new Promise<void>(done => process.stdout.write('', () => done()));
  process.exit(0);
}

if (positionals[0] === 'reconcile') {
  const json = Boolean(values.json);
  const unsupported = Object.keys(values).find(key => !['plain', 'env', 'json', 'dry-run'].includes(key) && !Object.hasOwn(reconcileOptions, key));
  if (unsupported) failDiscovery(json, 'unsupported_option', `\`--${unsupported}\` is not supported with \`${prefix} reconcile\`. ${reconcileUsage()}`);
  if (positionals.length > 1) failDiscovery(json, 'invalid_arguments', `Pass a funding event as --funding-event <id>. ${reconcileUsage()}`);
  const code = await runReconcileCommand({ env, values, json, plain: values.plain });
  await new Promise<void>(done => process.stdout.write('', () => done()));
  process.exit(code);
}

const skillIndex = positionals[1] === 'run' ? 2 : 1;
const askArgs = positionals[0] === 'ask' ? positionals.slice(1)
  : positionals[0] === 'skill' && positionals[skillIndex] === ASK_SKILL ? positionals.slice(skillIndex + 1) : undefined;
if (askArgs) {
  const unsupported = Object.keys(values).find(key => !['client', 'bundle', 'plain', 'yes', 'env', 'no-input'].includes(key));
  if (unsupported) fail(`\`--${unsupported}\` is not supported with \`${prefix} ask\`.`);
  const envChoice = resolveEnvironment(values.env, env.STRADDLE_ENVIRONMENT);
  if (!envChoice.ok) fail(envChoice.message, 2);
  if (values.bundle !== undefined && !values.bundle.trim()) fail('--bundle requires a non-empty path.');
  const flag = HEADLESS_ASK_CLIENTS.find(name => name === values.client);
  let question = askArgs.join(' ').trim();
  const { askFallbackLines, askHandoffLines, askPermissionNotice, askRefusal, runAsk } = await import('./ask.ts');
  if (values.client !== undefined && !flag) {
    if (question && isClientName(values.client)) {
      fail(askRefusal(question, env) ?? askHandoffLines(question, env.STRADDLE_API_KEY, values.client).join('\n'));
    }
    fail('Use --client claude or --client codex for headless Ask, or copy your question into your own agent. No agent was started.');
  }
  const prompts = !values['no-input'] && process.stdin.isTTY && process.stdout.isTTY ? createInlinePrompter({ plain: values.plain, env }) : undefined;
  if (!question && prompts) {
    question = (await prompts.text({ message: 'What would you like to know about Straddle?' }))?.trim() ?? '';
    if (!question) process.exit(130);
  }
  if (!sanitize(question).trim()) fail(`Pass a question, for example: ${prefix} ask "How do payment holds work?"`);
  const refusal = askRefusal(question, env);
  if (refusal) fail(refusal);
  const controller = new AbortController();
  let interrupted: number | undefined;
  const onInt = () => { interrupted = 130; controller.abort(); };
  const onTerm = () => { interrupted = 143; controller.abort(); };
  const launcher = launchingAgent(env);
  const saved = loadAgentPreference(env);
  let resolution = resolveAgent({ task: 'ask', flag, launcher, saved, readiness: null });
  if (resolution.kind === 'pending') {
    process.once('SIGINT', onInt);
    process.once('SIGTERM', onTerm);
    try {
      const readiness = await detectAgentReadiness(env, controller.signal);
      if (interrupted !== undefined) process.exit(interrupted);
      resolution = resolveAgent({ task: 'ask', flag, launcher, saved, readiness });
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    }
  }
  const formatBlocked = (blocked: { name: ClientName; reason: string }) => {
    const label = CLIENT_LABEL[blocked.name];
    const detail = blocked.reason.includes(label) ? blocked.reason : `${label}: ${blocked.reason}.`;
    return `${detail} No other agent was started. Pass --client claude or --client codex to choose another agent for this run.`;
  };
  const writeAndExit = async (lines: string[], code: number): Promise<never> => {
    await new Promise<void>(done => process.stdout.write(`${lines.join('\n')}\n`, () => done()));
    process.exit(code);
  };
  let client: AskClientName | undefined;
  if (resolution.kind === 'active') {
    client = HEADLESS_ASK_CLIENTS.find(name => name === resolution.name);
  } else if (resolution.kind === 'choose') {
    const inCI = !['', 'false', '0'].includes(env.CI ?? '');
    const askOptions = resolution.options.filter((name): name is AskClientName => HEADLESS_ASK_CLIENTS.some(c => c === name));
    if (prompts && !values.yes && !inCI) {
      if (resolution.blocked) say(formatBlocked(resolution.blocked));
      for (const name of askOptions) say(askPermissionNotice(name));
      const picked = await prompts.select({
        message: 'Choose an agent for Ask:',
        items: [
          ...askOptions.map(name => ({ label: CLIENT_LABEL[name], value: name })),
          { label: 'Open in your agent (copy the message, start nothing)', value: 'handoff' },
        ],
      });
      if (picked === null) process.exit(130);
      if (picked === 'handoff') await writeAndExit(askHandoffLines(question, env.STRADDLE_API_KEY), 1);
      client = askOptions.find(name => name === picked);
      if (client && !resolution.blocked) {
        try {
          saveAgentPreference(env, client);
        } catch (error) {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
    } else if (resolution.blocked) {
      await writeAndExit(askFallbackLines(question, formatBlocked(resolution.blocked), env.STRADDLE_API_KEY), 1);
    } else {
      client = HEADLESS_ASK_CLIENTS.find(name => askOptions.includes(name));
    }
  } else if (resolution.kind === 'none' && resolution.blocked) {
    await writeAndExit(askFallbackLines(question, formatBlocked(resolution.blocked), env.STRADDLE_API_KEY), 1);
  }
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  const code = await runAsk({
    question, env, client, bundlePath: values.bundle, yes: values.yes, signal: controller.signal,
    write: chunk => process.stdout.write(chunk),
    render: markdown => renderScrollbackMarkdown(markdown, { env, plain: values.plain }),
    status: prompts && shouldUseInlineTuiPrompt({ plain: values.plain, env }) ? message => prompts.spinner({ message }) : undefined,
    confirmDownload: prompts && (async () => {
      const aborted = new Promise<null>(done => controller.signal.addEventListener('abort', () => done(null), { once: true }));
      const approved = await Promise.race([prompts.confirm({ message: 'Download the Straddle skills?', defaultValue: false }), aborted]);
      if (approved === null) controller.abort();
      return approved === true;
    }),
  });
  process.off('SIGINT', onInt);
  process.off('SIGTERM', onTerm);
  await new Promise<void>(done => process.stdout.write('', () => done()));
  process.exit(interrupted ?? code);
}

const isReviewPositional = positionals[0] === 'review';
const failOrReviewJson = (message: string, code = 2): never => {
  if (isReviewPositional && values.json) {
    emitReviewJson(reviewErrorResult({ repo: process.cwd(), baseRef: values.base ?? '', ci: Boolean(values.ci), exitCode: code }, message));
  }
  return fail(message, code);
};
if (values.dir !== undefined && !values.dir.trim()) failOrReviewJson('--dir requires a non-empty path.');
if (values.bundle !== undefined && !values.bundle.trim()) failOrReviewJson('--bundle requires a non-empty path.');
const repo = resolve(values.dir ?? process.cwd());
const bundlePath = values.bundle || env.STRADDLE_WIZARD_BUNDLE || undefined;
const exclude = exclusions(values.exclude);
const noInput = Boolean(values['no-input'] || values.ci);
const lines = new Prompter(noInput ? Readable.from([]) : process.stdin, values.json ? process.stderr : process.stdout, values.plain || values.json || noInput);
const bare = !positionals.length && Object.keys(values).every(key => key === 'plain' || key === 'preview' || key === 'env');
const openHome = bare && (values.plain ? new Prompter(process.stdin, process.stdout) : lines).display !== 'lines';
if (!openHome && (!existsSync(repo) || !statSync(repo).isDirectory())) failOrReviewJson(`${repo} is not a directory.`);
function clientOption(): ClientName | undefined {
  if (values.client === undefined) return undefined;
  if (isClientName(values.client)) return values.client;
  if (isMcpOnlyClientName(values.client)) {
    fail(`Client "${values.client}" (${MCP_CLIENT_LABEL[values.client]}) is only supported with \`${prefix} mcp add\`, \`${prefix} mcp remove\`, and \`${prefix} status\`. Use ${CLIENT_NAMES.join(', ')} for this command.`);
  }
  fail(`Unknown client. Use ${CLIENT_NAMES.join(', ')}.`);
}

function mcpClientOption(): McpClientName | undefined {
  if (values.client === undefined) return undefined;
  if (isMcpClientName(values.client)) return values.client;
  fail(`Unknown client. Use ${MCP_CLIENT_NAMES.join(', ')}.`);
}

function modeOption(): Mode | undefined {
  if (values.mode === undefined || values.mode === 'auto' || values.mode === 'manual') return values.mode;
  fail('Unknown mode. Use auto or manual.');
}

function pickClient(): ClientName {
  const chosen = clientOption();
  if (chosen) return chosen;
  const found = PLUGIN_INSTALL_CLIENTS.filter(name => resolveExecutable(BINARY[name], env, { cwd: repo }));
  if (found.length === 1) return found[0]!;
  fail(`Pass --client ${found.length ? found.join(' or ') : PLUGIN_INSTALL_CLIENTS.join(', ')}.`);
}

function pickMcpClient(): McpClientName {
  const chosen = mcpClientOption();
  if (chosen) return chosen;
  // Pi and OMP keep no MCP settings Wizard can change, so only an explicit --client picks them.
  const candidates = MCP_CLIENT_NAMES.filter(name => name !== 'pi' && name !== 'omp');
  const found = candidates.filter(name => resolveExecutable(MCP_BINARY[name], env, { cwd: repo }));
  if (found.length === 1) return found[0]!;
  fail(`Pass --client ${found.length ? found.join(' or ') : candidates.join(', ')}.`);
}

let workspace: Workspace | undefined;

async function preparedBundle(): Promise<{ ok: true; bundle: Bundle; releaseListed: boolean } | { ok: false; exitCode: number; reason: string }> {
  const targetIo = workspace ?? lines;
  const check = await prepareBundle(targetIo, { override: bundlePath, env });
  workspace?.release();
  if (check === null) {
    const reason = "Cancelled. I didn't download anything.";
    lines.say(reason);
    return { ok: false, exitCode: 130, reason };
  }
  if (!check.ok) {
    const reason = sanitize(check.reason);
    lines.say(reason);
    return { ok: false, exitCode: 1, reason };
  }
  return { ok: true, bundle: check.bundle, releaseListed: check.releaseListed };
}

async function confirmAndRun(plan: McpConfigPlan, heading: string, dryRun = false): Promise<number> {
  const io = workspace ?? lines;
  const write = workspace && !values.yes && !dryRun && (plan.kind === 'file' || plan.kind === 'commands')
    ? (line: string) => io.say(line) : say;
  write(sanitize(heading));
  printPlan(write, plan);
  if (plan.kind === 'nothing') return 0;
  if (plan.kind === 'manual') { say("I didn't change anything; follow the steps above in the client."); return 1; }
  if (dryRun) { say("Dry run: I didn't change anything."); return 0; }
  if (!values.yes) {
    const file = plan.kind === 'file';
    const question = file ? `Apply these changes to ${plan.path}?` : 'Run these commands?';
    const go = await io.choose(question, [{ label: file ? 'Apply them' : 'Run them', value: true }, { label: 'Cancel', value: false }], 0);
    workspace?.release();
    if (!go) { say("Cancelled. I didn't change anything."); return 130; }
  }
  if (plan.kind === 'file') {
    const written = applyFilePlan(plan);
    if (!written.ok) { say(sanitize(written.reason)); return 1; }
    say(sanitize(`Updated ${plan.path}.`));
    return 0;
  }
  let ok = true;
  for (const r of runCommands(plan.commands, env)) {
    say(sanitize(`${r.outcome.padEnd(8)}${displayCommand(r.command)}`));
    if (r.outcome === 'failed') { ok = false; say(sanitize(r.output.split('\n').slice(-5).map((l) => `        ${l}`).join('\n'))); }
  }
  return ok ? 0 : 1;
}

async function configure(kind: 'install' | 'remove'): Promise<number> {
  const client = pickClient();
  const manual = sessionPluginPlan(client);
  if (manual) return confirmAndRun(manual, `${CLIENT_LABEL[client]} loads the skills per session.`);
  const localBundle = kind === 'remove' ? findBundle({ override: bundlePath, env }) : null;
  if (bundlePath && localBundle && !localBundle.ok) {
    say(sanitize(localBundle.reason));
    return 1;
  }
  const bundle = localBundle?.ok ? localBundle.bundle : null;
  const state = await inspectClient(client, env, bundle);
  if (client !== 'cursor' && state.version === null) { say(`${CLIENT_LABEL[client]} isn't installed or isn't on your PATH.`); return 1; }
  if (kind === 'remove') return confirmAndRun(removePlan(state, bundle, env), `Remove the Straddle plugin from ${state.label}:`);
  const prepared = await preparedBundle();
  if (!prepared.ok) return prepared.exitCode;
  const pluginState: string = state.plugin.state;
  return configurePlugin(pluginState === 'installed' || pluginState === 'disabled' ? 'update' : 'install', state, prepared.bundle);
}

async function confirmProductionSwitch(taskLabel: string): Promise<'sandbox' | 'cancel' | 'blocked'> {
  const io = workspace ?? lines;
  const interactive = Boolean(workspace || io.isInteractive) && !values.yes && !values['no-input'] && !values.ci;
  if (!interactive) {
    say(`${taskLabel} is blocked in Production. ${PRODUCTION_WARNING_COPY}`);
    say(`Re-run with \`--env sandbox\` to run ${taskLabel} in Sandbox.`);
    return 'blocked';
  }
  io.say(PRODUCTION_WARNING_COPY);
  const switched = await io.choose(
    `${taskLabel} is only available in Sandbox. Switch to Sandbox for this session?`,
    [
      { label: 'Switch to Sandbox and continue', value: true },
      { label: 'Cancel', value: false },
    ],
    0,
  );
  workspace?.release();
  if (!switched) {
    say("Cancelled. I didn't change anything.");
    return 'cancel';
  }
  workspace?.setEnvironment('sandbox');
  return 'sandbox';
}

async function configureMcp(action: 'add' | 'remove', environment: WizardEnvironment): Promise<number> {
  if (environment === 'production') {
    const decision = await confirmProductionSwitch(`MCP ${action}`);
    if (decision === 'blocked') return 1;
    if (decision === 'cancel') return 130;
  }
  const client = pickMcpClient();
  const local = findBundle({ override: bundlePath, env });
  const state = await inspectMcpClient(client, env, local.ok ? local.bundle : null);
  if (!isExtraMcpClientState(state) && (state.name === 'claude' || state.name === 'codex' || state.name === 'antigravity') && state.version === null) {
    say(`${state.label} isn't installed or isn't on your PATH.`);
    return 1;
  }
  const plan = action === 'add' ? mcpAddPlan(state, env) : mcpRemovePlan(state, env);
  const heading = action === 'add'
    ? `Register the Straddle API MCP and Docs MCP in ${state.label}:`
    : `Remove the Straddle MCP servers from ${state.label}:`;
  return confirmAndRun(plan, heading, Boolean(values['dry-run']));
}

async function configurePlugin(kind: 'install' | 'update', state: ClientState, bundle: Bundle): Promise<number> {
  const plan = kind === 'install' ? installPlan(state, bundle, env) : updatePlan(state, bundle, env);
  const code = await confirmAndRun(plan, `${kind === 'install' ? 'Install' : 'Update'} the Straddle plugin in ${state.label} from the ${bundleLabel(bundle)}:`);
  if (state.name === 'cursor' || code !== 0) return code;
  // Success means the copy the client loads is the Wizard's bundle, not only that the native commands exited 0.
  const after = await inspectClient(state.name, env, bundle);
  say(`Straddle plugin in ${after.label}: ${after.plugin.state}${after.plugin.version ? ` ${after.plugin.version}` : ''}, ${after.plugin.verified ? "matches the Wizard's bundle" : "does not match the Wizard's bundle"}`);
  return after.plugin.verified ? 0 : 1;
}

// The newest plugin release on this machine (with what changed, and any edited copy kept), then the plugin in the
// named client, or in every client that has it installed and doesn't already match it.
async function update(): Promise<number> {
  const named = clientOption();
  const manual = named && sessionPluginPlan(named);
  if (named && manual) return confirmAndRun(manual, `${CLIENT_LABEL[named]} loads the skills per session.`);
  const namedState = named ? await inspectClient(named, env) : null;
  if (namedState && named !== 'cursor' && namedState.version === null) { say(`${CLIENT_LABEL[namedState.name]} isn't installed or isn't on your PATH.`); return 1; }
  const before = findBundle({ override: bundlePath, env });
  const prepared = await preparedBundle();
  if (!prepared.ok) return prepared.exitCode;
  const { bundle } = prepared;
  if (prepared.releaseListed && bundle.kind === 'release' && before.ok && before.bundle.pluginVersion === bundle.pluginVersion) {
    say(`The Straddle skills on this machine are already the newest ${PLUGIN_RELEASES.range} plugin release, v${bundle.pluginVersion}.`);
  }
  if (namedState) return configurePlugin('update', namedState, bundle);
  const states = await Promise.all(PLUGIN_INSTALL_CLIENTS.map((name) => inspectClient(name, env, bundle)));
  const installed = states.filter((c) => {
    const pluginState: string = c.plugin.state;
    return pluginState === 'installed' || pluginState === 'disabled';
  });
  if (!installed.length) {
    say(`No agent here has the Straddle plugin installed, so the skills are all up to date. \`${prefix}\` loads them into the sessions it starts; \`${prefix} install --client <name>\` installs them in an agent.`);
    return 0;
  }
  let code = 0;
  for (const state of installed) {
    if (state.plugin.verified) { say(`${state.label} already has these skills.`); continue; }
    const result = await configurePlugin('update', state, bundle);
    if (result !== 0 && code === 0) code = result;
  }
  return code;
}

async function status(environment: WizardEnvironment): Promise<number> {
  const loaded = loadReceipt(repo);
  const mergedReceipt = loaded.kind === 'found'
    ? { ...loaded.receipt, exclude: receiptExcludes(loaded, exclude) }
    : null;
  const check = findBundle({ override: bundlePath, env });
  const [clients, mcpClients] = await Promise.all([
    Promise.all(CLIENT_NAMES.map((name) => inspectClient(name, env, check.ok ? check.bundle : null, process.platform, { diagnostic: true }))),
    Promise.all(MCP_ONLY_CLIENT_NAMES.map((name) => inspectExtraMcpClient(name, env, process.platform, { diagnostic: true }))),
  ]);
  const config = straddleConfiguration(values.env ? { ...env, STRADDLE_ENVIRONMENT: environment } : env, repo, environment);
  const cli = bundledCli();
  const handoff = mergedReceipt ? savedHandoff(mergedReceipt, config, env, environment) : null;
  const run = mergedReceipt
    ? { program: mergedReceipt.program, state: mergedReceipt.state, reason: mergedReceipt.stateReason, updatedAt: mergedReceipt.updatedAt, client: mergedReceipt.client, mode: mergedReceipt.mode, ...savedStatus(mergedReceipt, env), paste: handoff?.prompt ?? null }
    : loaded.kind === 'invalid' ? { error: `unreadable receipt: ${loaded.reason}` } : null;
  const report = {
    wizard: WIZARD_VERSION,
    repository: repo,
    bundle: check.ok
      ? { kind: check.bundle.kind, pluginVersion: check.bundle.pluginVersion, contentSha256: check.bundle.contentSha256, path: check.bundle.path, skills: Object.fromEntries(Object.entries(check.bundle.skills).map(([k, v]) => [k, v.version])) }
      : { error: check.reason },
    clients: [
      ...clients.map((c) => ({
        name: c.name, label: c.label, version: c.version, loggedIn: c.loggedIn, plugin: c.plugin,
        timedOut: c.timedOut,
        apiMcp: c.apiMcp, eventSurface: EVENT_SURFACE[c.name],
        ...(c.name === 'opencode' ? { configPath: c.configPath, mcpServers: c.mcpServers, docsMcp: c.docsMcp } : {}),
      })),
      ...mcpClients.map((c) => ({ name: c.name, label: c.label, version: c.version, timedOut: c.timedOut, configPath: c.configPath, mcpServers: c.mcpServers, apiMcp: c.apiMcp, docsMcp: c.docsMcp, mcpOnly: true as const })),
    ],
    straddleCli: cli,
    credentials: { STRADDLE_API_KEY: config.key },
    environment: config.environment,
    configurationErrors: config.errors,
    run,
  };
  if (values.json) { say(JSON.stringify(report, null, 2)); return 0; }
  say(`Straddle Wizard ${WIZARD_VERSION}`);
  say(`  Repository     ${repo}`);
  say(`  Skill bundle   ${check.ok ? bundleLabel(check.bundle) : check.reason}`);
  for (const c of [...clients, ...mcpClients]) {
    const version = c.timedOut ? `${c.version ? c.version + ', ' : ''}probe timed out` : c.version ?? 'not found';
    if ('configPath' in c) {
      const hasMcpInfo = c.mcpServers.state === 'unverified'
        || c.mcpServers.servers['straddle-api'].state !== 'missing'
        || c.mcpServers.servers['straddle-docs'].state !== 'missing';
      const detail = c.version !== null || hasMcpInfo ? `, API MCP ${c.apiMcp}, Docs MCP ${c.docsMcp}` : '';
      say(sanitize(`  ${c.label.padEnd(20)}${version}${detail}`));
      continue;
    }
    const pluginState: string = c.plugin.state;
    const plugin = pluginState === 'installed'
      ? `plugin ${c.plugin.version}${c.plugin.verified ? '' : " (differs from the Wizard's bundle)"}`
      : pluginState === 'disabled'
        ? `plugin ${c.plugin.version ? `${c.plugin.version} ` : ''}(disabled)`
        : `plugin ${c.plugin.state}`;
    const pluginInfo = c.name === 'pi' || c.name === 'omp' ? 'session skills' : plugin;
    say(sanitize(`  ${c.label.padEnd(24)}${version}${c.version ? `, ${pluginInfo}, API MCP ${c.apiMcp}, progress ${EVENT_SURFACE[c.name]}` : ''}`));
  }
  say(`  Straddle CLI   ${cliSummary(cli)}`);
  const keyNote = config.savedLogin
    ? 'Saved Straddle CLI login (not verified)'
    : config.key === 'present'
      ? environment === 'sandbox' && config.liveKey
        ? 'STRADDLE_API_KEY is a live key. Use a Sandbox key'
        : environment === 'production' && /^sk_test_/i.test(env.STRADDLE_API_KEY?.trim() ?? '')
          ? 'STRADDLE_API_KEY is a Sandbox key. Use a Production key'
          : 'STRADDLE_API_KEY is set'
      : 'STRADDLE_API_KEY is not set';
  say(`  Straddle key   ${keyNote}`);
  say(`  Environment    ${environment === 'production' ? `PRODUCTION · live account, read-only (${config.environment})` : config.environment}`);
  if (config.errors.length) say(`  Configuration error for Straddle requests: ${config.errors.join('; ')}`);
  say(`  Saved run      ${run === null ? 'none' : 'error' in run ? run.error : `${run.program} program, ${run.state}: ${run.reason}`}`);
  if (run && 'progress' in run) say(`  Progress       ${run.progress}`);
  if (handoff) {
    say(`  Paste next     ${handoff.steps[1]}`);
    for (const line of handoff.prompt.split('\n')) say(`                   ${line}`);
  }
  return 0;
}

async function skillList(): Promise<number> {
  const prepared = await preparedBundle();
  if (!prepared.ok) {
    if (values.json) say(JSON.stringify({ ok: false, error: prepared.reason }, null, 2));
    return prepared.exitCode;
  }
  const { bundle } = prepared;
  const skills = bundleSkillCatalog(bundle, env);
  if (values.json) {
    say(JSON.stringify({ bundle: bundleLabel(bundle), path: bundle.path, skills }, null, 2));
    return 0;
  }
  say(formatSkillList(bundle, skills));
  return 0;
}

async function runSkill(target: string, commandArgs: readonly string[], environment: WizardEnvironment): Promise<number> {
  // Validate options before resolving or downloading a bundle.
  clientOption();
  modeOption();
  const prepared = await preparedBundle();
  if (!prepared.ok) return prepared.exitCode;
  const resolved = resolveBundleSkill(prepared.bundle, target);
  if (!resolved.ok) fail(formatSkillError(resolved, prepared.bundle, env), 2);
  if (resolved.skill === REVIEW_SKILL) return review(values.base ?? 'HEAD^', prepared.bundle);
  return journey((opts) => start(`skill:${resolved.skill}`, opts), environment, { resolvedBundle: prepared.bundle, commandArgs });
}

async function runAudit(area: string | undefined, environment: WizardEnvironment): Promise<number> {
  // Validate options before resolving or downloading a bundle.
  clientOption();
  modeOption();
  let activeEnvironment = environment;
  if (activeEnvironment === 'production' && values.fix) {
    const decision = await confirmProductionSwitch('Audit remediation (--fix)');
    if (decision === 'blocked') return 1;
    if (decision === 'cancel') return 130;
    activeEnvironment = 'sandbox';
  }
  const prepared = await preparedBundle();
  if (!prepared.ok) return prepared.exitCode;
  const resolved = resolveAuditTarget(prepared.bundle, area);
  if (!resolved.ok) fail(formatAuditError(resolved, prepared.bundle, env), 2);
  if (resolved.kind === 'review') {
    if (values.fix) fail(`\`--fix\` is only supported with \`${prefix} audit\` (not payment review).`);
    return review(values.base ?? 'HEAD^', prepared.bundle);
  }
  if (values.base !== undefined) fail('`--base` is only supported with payment review.');
  if (values.fix && resolved.program !== 'audit') fail('`--fix` is only supported with the full `straddle-audit` workflow.');
  const commandArgs = area === undefined ? ['audit'] : ['audit', area];
  return journey((opts) => start(resolved.program, opts), activeEnvironment, { resolvedBundle: prepared.bundle, commandArgs, fix: Boolean(values.fix) });
}

async function runAdd(capability: string | undefined, environment: WizardEnvironment): Promise<number> {
  clientOption();
  modeOption();
  if (capability !== undefined) {
    const resolved = resolveAddCapability(capability);
    if (!resolved.ok) fail(formatAddCapabilityError(resolved, env), 2);
    return journey((opts) => start('add', opts), environment, { commandArgs: ['add', resolved.capability], addCapability: resolved.capability });
  }
  return journey((opts) => start('add', opts), environment, { commandArgs: ['add'] });
}

async function runUpgradeJson(): Promise<number> {
  const report = await runUpgradeAudit({ repo, exclude: receiptExcludes(loadReceipt(repo), exclude), env, bundlePath });
  say(JSON.stringify(report, null, 2));
  return 0;
}

function journeyOptions(environment: WizardEnvironment, ui: Workspace | undefined, extra?: Partial<JourneyOptions>): JourneyOptions {
  return {
    repo,
    explicitDir: values.dir !== undefined,
    env: environment === 'sandbox' && (env.STRADDLE_ENVIRONMENT === 'production' || values.env === 'production')
      ? sandboxEnv(env) : values.env ? { ...env, STRADDLE_ENVIRONMENT: environment } : env,
    io: ui ?? lines,
    workspace: ui,
    bundlePath,
    client: clientOption(),
    mode: modeOption(),
    exclude,
    yes: Boolean(values.yes),
    noInput,
    environment,
    // The end-of-session log question needs someone at a terminal, and never interrupts --json.
    offerLog: !noInput && !values.json && Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ...extra,
  };
}

async function journey(
  run: (opts: JourneyOptions) => Promise<number>,
  environment: WizardEnvironment,
  extra?: Pick<JourneyOptions, 'resolvedBundle' | 'commandArgs' | 'fix' | 'addCapability'>,
  onInterrupt: (io: Prompter, env: NodeJS.ProcessEnv) => void = handleInterrupt,
): Promise<number> {
  const opts = journeyOptions(environment, workspace, extra);
  process.on('SIGINT', () => onInterrupt(lines, env));
  if (workspace && !workspace.section) return preview(opts, workspace);
  return run(opts);
}

// Built from the run record in this repo; a pipe gets the page's path instead of a browser.
async function log(): Promise<number> {
  const path = await writeLog(repo);
  if (!path) fail(`No Wizard session is recorded in ${repo}: ${WIZARD_DIR}/events.jsonl is missing or empty. Run \`${prefix}\` first.`, 1);
  if (process.stdout.isTTY) openFile(path);
  say(`Session log: ${path}`);
  return 0;
}

async function summaryText(markdown: string): Promise<string> {
  return await renderScrollbackMarkdown(markdown, { env, plain: values.plain }) ?? markdown;
}

async function summary(): Promise<number> {
  const result = generatePrSummary(repo, exclude, env);
  if (!result.ok) {
    if (values.json) {
      say(JSON.stringify({ ok: false, error: result.reason }, null, 2));
      return 1;
    }
    fail(result.reason, 1);
  }
  if (!result.write.ok) {
    if (values.json) {
      say(JSON.stringify({ ok: false, written: false, writeError: result.write.reason, ...result.summary }, null, 2));
      return 1;
    }
    process.stderr.write(`${result.write.reason}\n`);
    process.stdout.write(await summaryText(result.summary.markdown));
    return 1;
  }
  if (values.json) {
    say(JSON.stringify({ ok: true, written: true, path: redact(sanitize(result.write.path)), ...result.summary }, null, 2));
    return 0;
  }
  process.stdout.write(await summaryText(result.summary.markdown));
  return 0;
}

const NO_REVIEW_AGENT = 'Neither Claude Code nor Codex is installed or on your PATH. Install claude or codex to run payment review.';
const REVIEW_CANCELLED = { ok: false as const, reason: 'Payment review cancelled.', exitCode: 130 };
type ReviewChoice = { ok: true; client: ReviewClientName } | Extract<ReviewPreparation, { ok: false }>;

function reviewClientProblem(client: string): string {
  if (isClientName(client)) {
    return `Payment review is not supported in ${CLIENT_LABEL[client]}. Only Claude Code and Codex can enforce an isolated read-only review. Use --client claude or --client codex.`;
  }
  if (isMcpOnlyClientName(client)) {
    return `Client "${client}" (${MCP_CLIENT_LABEL[client]}) is only supported with \`${prefix} mcp add\`, \`${prefix} mcp remove\`, and \`${prefix} status\`. Use --client claude or --client codex for ${prefix} review.`;
  }
  return `Unknown client. Use claude or codex for ${prefix} review.`;
}

function reviewOptionProblem(base: string | undefined): string | null {
  if (base === undefined) return `\`${prefix} review\` requires \`--base <ref>\`.`;
  if (values.mode === 'manual') return 'Payment review requires a read-only session. Manual mode cannot enforce it. Use --client claude or --client codex in Auto mode.';
  if (values.mode !== undefined && values.mode !== 'auto') return 'Unknown mode. Use auto for payment review.';
  const client = values.client;
  return validateBaseRef(base) ?? (client === undefined || isReviewClientName(client) ? null : reviewClientProblem(client));
}

// The status line and the agent question. Only one thing can own the terminal, so the status line ends before a
// question, any other output and the agent itself.
function reviewTerminal() {
  const display = { plain: values.plain, env };
  const live = !values.json && !noInput && shouldUseTuiScrollback(display) && shouldUseInlineTuiPrompt(display);
  const prompts = live ? createInlinePrompter({ env }) : undefined;
  let status: InlineSpinnerHandle | undefined;
  const clear = () => {
    status?.stop();
    status = undefined;
  };
  return {
    working() { status ??= prompts?.spinner({ message: 'Running read-only payment review…' }); },
    clear,
    say(line?: string) {
      clear();
      lines.say(line);
    },
    bold: (value: string) => lines.bold(value),
    async choose(names: readonly ReviewClientName[]): Promise<ReviewClientName | null> {
      clear();
      const message = 'Which agent should run the read-only payment review?';
      const agents = names.map(name => ({ label: CLIENT_LABEL[name], value: name }));
      if (!prompts) return lines.choose<ReviewClientName | null>(message, [...agents, { label: 'Cancel', value: null }], 0);
      const picked = await prompts.select({ message, items: [...agents, { label: 'Cancel', value: 'cancel' }] });
      return names.find(name => name === picked) ?? null;
    },
  };
}
type ReviewTerminal = ReturnType<typeof reviewTerminal>;

function blockedReviewReason({ name, reason }: Blocked): string {
  const label = CLIENT_LABEL[name];
  return reason.startsWith(label) ? reason : `${label} isn't ready: ${reason}`;
}

function noReviewAgentReason(readiness: readonly AgentReadiness[]): string {
  const reviewers = readiness.filter(entry => isReviewClientName(entry.name));
  const anyInstalled = reviewers.some(entry => entry.reason !== null && !entry.reason.includes("isn't installed"));
  return anyInstalled
    ? `Neither Claude Code nor Codex is ready for payment review. ${reviewers.map(entry => `${entry.label}: ${entry.reason}`).join(' ')}`
    : NO_REVIEW_AGENT;
}

async function chooseReviewClient(ui: ReviewTerminal, options: readonly ClientName[], blocked: Blocked | null, saved: ClientName | null): Promise<ReviewChoice> {
  const names = options.filter(isReviewClientName);
  if (!lines.isInteractive || values.ci || values.json || values.yes || isCIEnv(env)) {
    if (blocked) return { ok: false, reason: blockedReviewReason(blocked), exitCode: 1 };
    if (values.ci) return { ok: true, client: names[0]! };
    return { ok: false, reason: 'Both Claude Code and Codex are installed. Pass --client claude or --client codex.', exitCode: 2 };
  }
  if (blocked) ui.say(sanitize(blockedReviewReason(blocked)));
  const client = await ui.choose(names);
  if (!client) return REVIEW_CANCELLED;
  if (!saved || supportsTask(saved, 'review')) {
    try { saveAgentPreference(env, client); } catch (error) {
      ui.say(sanitize(error instanceof Error ? error.message : String(error)));
    }
  }
  return { ok: true, client };
}

async function pickReviewClient(ui: ReviewTerminal, signal?: AbortSignal): Promise<ReviewChoice> {
  const flag = isReviewClientName(values.client) ? values.client : undefined;
  const saved = loadAgentPreference(env);
  const request = { task: 'review' as const, flag, launcher: launchingAgent(env), saved };
  let readiness: AgentReadiness[] | null = null;
  let resolved = resolveAgent({ ...request, readiness });
  if (resolved.kind === 'pending') {
    readiness = await detectAgentReadiness(env, signal);
    if (signal?.aborted) return REVIEW_CANCELLED;
    resolved = resolveAgent({ ...request, readiness });
  }
  if (resolved.kind === 'active' && isReviewClientName(resolved.name)) return { ok: true, client: resolved.name };
  if (resolved.kind === 'choose') return chooseReviewClient(ui, resolved.options, resolved.blocked, saved);
  const blocked = resolved.kind === 'none' ? resolved.blocked : null;
  return { ok: false, reason: blocked ? blockedReviewReason(blocked) : noReviewAgentReason(readiness ?? []), exitCode: 1 };
}

async function prepareReview(ui: ReviewTerminal, selected: Bundle | undefined, signal?: AbortSignal): Promise<ReviewPreparation> {
  const choice = await pickReviewClient(ui, signal);
  if (!choice.ok) return choice;
  const { client } = choice;
  ui.working();
  const state = await inspectClient(client, env, selected, process.platform, { signal });
  if (signal?.aborted) return REVIEW_CANCELLED;
  if (state.version === null) return { ok: false, reason: `${CLIENT_LABEL[client]} isn't installed or isn't on your PATH.`, exitCode: 1 };
  if (state.loggedIn === false) return { ok: false, reason: `${state.label} isn't ready: Sign in with ${LOGIN_COMMAND[client]}`, exitCode: 1 };
  if (selected) {
    return client === 'codex' && !state.plugin.verified
      ? { ok: false, reason: `Codex must load the selected Straddle bundle. Run \`${prefix} install --client codex\` with the same bundle, then retry.`, exitCode: 1 }
      : { ok: true, client, bundle: selected };
  }
  const check = await prepareBundle(ui, { override: bundlePath, env, signal });
  if (check === null) return { ok: false, reason: "Cancelled. I didn't download anything.", exitCode: 130 };
  if (!check.ok) return { ok: false, reason: check.reason, exitCode: 1 };
  if (!hasReview(check.bundle)) return { ok: false, reason: `the selected Straddle skills bundle does not include ${REVIEW_SKILL}`, exitCode: 1 };
  return { ok: true, client, bundle: check.bundle };
}

async function reviewReport(result: StandaloneReviewResult): Promise<string> {
  if (values.json) return `${JSON.stringify(result, null, 2)}\n`;
  const scrollback = { output: process.stdout, env, plain: Boolean(values.plain || values.ci) };
  const report = shouldUseTuiScrollback(scrollback)
    ? await renderScrollbackReport(reviewScrollbackDocument(result, readReviewedUnifiedDiff(result, env)), scrollback)
    : null;
  return report ?? `${formatReviewSummary(result)}\n`;
}

async function review(base = values.base, resolvedBundle?: Bundle): Promise<number> {
  // The questions and the report stay in the scrollback, so close the full-screen workspace a caller may have open.
  workspace?.release();
  workspace = undefined;
  const ci = Boolean(values.ci);
  const json = Boolean(values.json);
  const baseRef = base ?? '';
  const problem = reviewOptionProblem(base);
  if (problem) {
    if (!json) fail(problem, 2);
    process.stdout.write(await reviewReport(reviewErrorResult({ repo, baseRef, ci, exitCode: 2 }, problem)));
    return 2;
  }
  const ui = reviewTerminal();
  ui.working();
  const result = await runStandaloneReview({
    repo,
    baseRef,
    exclude,
    env,
    ci,
    json,
    client: isReviewClientName(values.client) ? values.client : undefined,
    prepare: signal => prepareReview(ui, resolvedBundle, signal),
    beforeLaunch: ui.clear,
  }).finally(ui.clear);
  const report = await reviewReport(result);
  if (result.status === 'cancelled') process.stdout.write(report, () => process.exit(result.exitCode));
  else process.stdout.write(report);
  return result.exitCode;
}

function quickstart(environment: WizardEnvironment): Promise<number> {
  rejectUnsupportedOptions(`${prefix} quickstart`, ['bundle', 'client', 'mode', 'plain', 'preview', 'yes', 'env', 'no-input']);
  return journey(runQuickstart, environment, undefined, handleQuickstartInterrupt);
}

function rejectUnsupportedOptions(commandLabel: string, allowed: readonly string[], onFail: (message: string) => never = fail): void {
  for (const key of Object.keys(values)) {
    if (!allowed.includes(key)) onFail(`\`--${key}\` is not supported with \`${commandLabel}\`.`);
  }
}

async function runFromHome(args: string[], project?: string) {
  workspace!.release();
  await discardPending(process.stdin);
  const flags = values.plain ? ['--plain'] : values.preview && args[0] === 'integration' ? ['--preview'] : [];
  const dir = project ?? repo;
  const found = statSync(dir, { throwIfNoEntry: false })?.isDirectory();
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt);
  try {
    // A project task never falls back to another directory.
    if (project && !found) throw new Error(`${project} is not a directory.`);
    const child = spawnInteractive(process.execPath, [process.argv[1]!, ...args, ...flags], found ? dir : tmpdir(), env);
    const [code] = await once(child, 'close');
    if (interrupted || code === 130) return;
  } catch (error) {
    say(`Could not start Wizard: ${sanitize((error as Error).message)}`);
  } finally {
    process.off('SIGINT', interrupt);
  }
  if (lines.display === 'tui') await numberedLine(process.stdin, process.stdout, '\nPress Enter to return to Home: ');
}

const isStateConflict = (error: unknown): error is Error => error instanceof ReceiptConflict || error instanceof StateFileError;

// Runs what the developer filled in and started in a Workbench tab, then returns there. It stays in this process because
// their idea or outcome must not become a command-line argument.
async function runTaskFromHome(task: WorkbenchTask) {
  workspace!.release();
  await discardPending(process.stdin);
  const { Terminal } = await import('./workspace-tui.ts');
  const ui = new Workspace(new Terminal(), task.kind === 'quickstart' ? 'Quickstart' : 'Test');
  ui.project(task.repo);
  const opts = journeyOptions('sandbox', ui, { repo: task.repo, explicitDir: true, client: task.client });
  const interrupt = () => (task.kind === 'quickstart' ? handleQuickstartInterrupt(lines) : handleInterrupt(lines, env));
  process.on('SIGINT', interrupt);
  let code = 1;
  try {
    code = task.kind === 'quickstart' ? await runQuickstart(opts, task.payload) : await runTestCommand(opts, task.payload);
  } catch (error) {
    if (!isStateConflict(error)) throw error;
    ui.say(sanitize(error.message));
  } finally {
    process.off('SIGINT', interrupt);
    ui.release();
  }
  if (code !== 130) await numberedLine(process.stdin, process.stdout, '\nPress Enter to return to Home: ');
}

async function main(): Promise<number> {
  const [command, sub, name, ...rest] = positionals;
  if (values.preview && values.plain) failOrReviewJson('Choose either `--preview` or `--plain`.');
  if (command === 'review' && sub !== undefined) failOrReviewJson(`Unexpected arguments: ${positionals.slice(1).join(' ')}`);
  const noSubcommand = command === 'doctor' || command === 'upgrade' || command === 'status' || command === 'summary'
    || command === 'log' || command === 'resume' || command === 'update' || command === 'install' || command === 'remove';
  if (noSubcommand && sub !== undefined) fail(`Unexpected arguments: ${positionals.slice(1).join(' ')}\n\n${usage(env)}`);
  const extra = command === 'skill' && sub === 'run' ? rest : [name, ...rest].filter((a) => a !== undefined);
  if (extra.length) failOrReviewJson(`Unexpected arguments: ${extra.join(' ')}\n\n${usage(env)}`);
  const isReview = command === 'review' && sub === undefined;
  const isDoctor = command === 'doctor' && sub === undefined;
  const isUpgrade = command === 'upgrade' && sub === undefined;
  const isStatus = command === 'status' && sub === undefined;
  const isSummary = command === 'summary' && sub === undefined;
  const isSkillList = command === 'skill' && sub === 'list';
  const isMcp = command === 'mcp' && (sub === 'add' || sub === 'remove');
  const isMcpTutorial = command === 'mcp' && sub === 'tutorial';
  const isReviewSkill = command === 'skill' && (sub === 'run' ? name : sub) === REVIEW_SKILL;
  if (values.base !== undefined && !isReview && !isReviewSkill && command !== 'audit') fail('`--base` is only supported with payment review.');
  const isJourney = !command || Object.hasOwn(PROGRAMS, command) || command === 'resume' || (command === 'skill' && !isSkillList && !isReviewSkill);
  if (values.ci && !isReview && !isJourney) fail('`--ci` is only supported with review and integration journeys.');
  if (values.fix && command !== 'audit') failOrReviewJson(`\`--fix\` is only supported with \`${prefix} audit\`.`);
  if (values['dry-run'] && !isMcp) failOrReviewJson(`\`--dry-run\` is only supported with \`${prefix} mcp add\`, \`${prefix} mcp remove\`, and \`${prefix} reconcile\`.`);
  const supportsJson = isStatus || isDoctor || isMcpTutorial || isSkillList || isSummary || isReview || isUpgrade;
  if (values.json && !supportsJson) {
    const commands = ['status', 'doctor', 'mcp tutorial', 'skill list', 'playbook', 'reconcile', 'review', 'summary', 'upgrade', 'agent-context', 'which'];
    fail(`\`--json\` is only supported with ${commands.map(name => `\`${prefix} ${name}\``).join(', ')}.`);
  }
  if (isDoctor) {
    rejectUnsupportedOptions(`${prefix} doctor`, ['json', 'plain', 'env', 'no-input']);
    const envChoice = resolveEnvironment(values.env, env.STRADDLE_ENVIRONMENT);
    if (!envChoice.ok) fail(envChoice.message, 2);
    const explicitEnvironment = values.env !== undefined ? envChoice.environment : undefined;
    return runDoctorCommand({ env, json: Boolean(values.json), plain: Boolean(values.plain), ...(explicitEnvironment ? { environment: explicitEnvironment } : {}) });
  }
  if (isMcpTutorial) {
    rejectUnsupportedOptions(`${prefix} mcp tutorial`, ['json', 'plain']);
    return runMcpTutorial({ env, json: Boolean(values.json), plain: Boolean(values.plain) });
  }
  if (isStatus) rejectUnsupportedOptions(`${prefix} status`, ['dir', 'exclude', 'bundle', 'json', 'plain', 'env', 'no-input']);
  if (isSummary) rejectUnsupportedOptions(`${prefix} summary`, ['dir', 'exclude', 'json', 'plain', 'env', 'no-input']);
  if (isSkillList) rejectUnsupportedOptions(`${prefix} skill list`, ['bundle', 'yes', 'json', 'plain', 'env']);
  if (isReview) rejectUnsupportedOptions(`${prefix} review`, ['dir', 'exclude', 'bundle', 'client', 'mode', 'plain', 'yes', 'base', 'ci', 'json', 'env', 'no-input'], failOrReviewJson);
  if (isUpgrade && values.json) {
    rejectUnsupportedOptions(`${prefix} upgrade --json`, ['dir', 'exclude', 'bundle', 'json', 'plain', 'env', 'no-input']);
    const envChoice = resolveEnvironment(values.env, env.STRADDLE_ENVIRONMENT);
    if (!envChoice.ok) fail(envChoice.message, 2);
    return runUpgradeJson();
  }
  const envChoice = resolveEnvironment(values.env, env.STRADDLE_ENVIRONMENT);
  if (!envChoice.ok) return failOrReviewJson(envChoice.message, 2);
  const environment = envChoice.environment;
  if (!values.json && !noInput && !values.yes && !values['dry-run'] && !['status', 'log', 'summary', 'review'].includes(command ?? '')) {
    const display = lines.display;
    if (openHome || display === 'tui' || (values.preview && (!command || command === 'integration') && display === 'numbered')) {
      if (openHome) {
        const { findPendingCompanionForHome } = await import('./companion.ts');
        const pending = findPendingCompanionForHome(repo, env);
        if (pending) {
          const code = await runCompanionPane(pending, 'home', values.plain, exclude);
          if (code !== undefined) return code;
        }
      }
      const screen = display === 'tui' ? new (await import('./workspace-tui.ts')).Terminal() : new Numbered();
      const section = openHome ? 'Home' : !command || command === 'integration' ? undefined
        : command === 'mcp' ? 'MCP' : command[0]!.toUpperCase() + command.slice(1).replaceAll('-', ' ');
      workspace = new Workspace(screen, section, environment);
      if (openHome) return workspace.home({ repo, env, bundlePath, environment }, runFromHome, runTaskFromHome);
      workspace.project(repo);
    }
  }
  if (command === undefined) return journey((opts) => start('integration', opts), environment);
  if (command === 'audit') return runAudit(sub, environment);
  if (command === 'add') return runAdd(sub, environment);
  if (isUpgrade) return journey(upgrade, environment, { commandArgs: ['upgrade'] });
  if (command === 'quickstart' && sub === undefined) return quickstart(environment);
  if (command === 'test' && sub === undefined) return journey(runTestCommand, environment);
  if (Object.hasOwn(PROGRAMS, command) && sub === undefined) return journey((opts) => start(command as ProgramName, opts), environment);
  if (command === 'resume' && sub === undefined) return journey(resume, environment);
  if (command === 'review' && sub === undefined) return review();
  if (environment === 'production' && (command === 'install' || command === 'update' || command === 'remove')) {
    const decision = await confirmProductionSwitch(command);
    if (decision !== 'sandbox') return decision === 'cancel' ? 130 : 1;
  }
  if (command === 'update' && sub === undefined) return update();
  if ((command === 'install' || command === 'remove') && sub === undefined) return configure(command);
  if (command === 'status' && sub === undefined) return status(environment);
  if (command === 'log' && sub === undefined) return log();
  if (command === 'summary' && sub === undefined) return summary();
  if (command === 'mcp' && (sub === 'add' || sub === 'remove')) return configureMcp(sub, environment);
  if (command === 'skill') {
    if (sub === undefined) fail(`Name a skill: ${prefix} skill <name>, or run \`${prefix} skill list\`.`);
    if (sub === 'list') return skillList();
    if ((sub === 'run' ? name : sub) === QUICKSTART_SKILL) return quickstart(environment);
    if (sub === 'run') {
      if (!name) fail(`Name the skill: ${prefix} skill <name> (or ${prefix} skill run <name>). See \`${prefix} skill list\`.`);
      return runSkill(name, ['skill', 'run', name], environment);
    }
    return runSkill(sub, ['skill', sub], environment);
  }
  fail(`Unknown command "${[command, sub].filter(Boolean).join(' ')}".\n\n${usage(env)}`);
}
process.exitCode = await main().finally(() => workspace?.release()).catch(error => {
  if (!isStateConflict(error)) throw error;
  process.stderr.write(`${sanitize(error.message)}\n`);
  return 1;
});
