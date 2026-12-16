import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PLUGIN_RELEASES, bundleLabel, type Bundle } from './bundle.ts';
import {
  CLIENT_LABEL, CLIENT_NAMES, EVENT_SURFACE, MCP_CLIENT_LABEL, MCP_CLIENT_NAMES, MCP_ONLY_CLIENT_NAMES,
  applyFilePlan, displayCommand, inspectClient, inspectExtraMcpClient, inspectMcpClient, installPlan,
  isClientName, isExtraMcpClientState, isMcpClientName, isMcpOnlyClientName, mcpAddPlan, mcpRemovePlan,
  removePlan, runCommands, updatePlan,
  type ClientName, type ClientState, type McpClientName, type McpConfigPlan,
} from './clients.ts';
import { straddleConfiguration } from './configuration.ts';
import { findBundle, handleInterrupt, prepareBundle, printPlan, resume, savedHandoff, savedStatus, start, type JourneyOptions } from './journey.ts';
import { PROGRAMS, isRunnableSkill, type ProgramName } from './programs.ts';
import { openFile, redact, writeLog } from './log.ts';
import { WIZARD_DIR, loadReceipt, type Mode } from './receipt.ts';
import { ReceiptConflict } from './receipt-store.ts';
import { StateFileError } from './state-files.ts';
import { REVIEW_SKILL, formatReviewSummary, hasReview, reviewErrorResult, runStandaloneReview, validateBaseRef, type ReviewClientName, type StandaloneReviewResult } from './review.ts';
import { generatePrSummary } from './summary.ts';
import { sanitize } from './tui.ts';
import { Prompter } from './ui.ts';
import { bundledCli, cliSummary } from './straddle-cli.ts';
import { WIZARD_VERSION } from './version.ts';

const USAGE = `Straddle Wizard ${WIZARD_VERSION}

Sets up Straddle in your repo with your own coding agent, in one guided session.

  wizard                       Guided integration in one agent session: Setup, Plan, Migrate (when you use another payment provider), Integrate, Test, Go Live
  wizard resume                Pick up at the first unfinished step, from the files the skills wrote
  wizard setup | plan | integrate | test
  wizard get-started | migrate | go-live | audit
  wizard review --base <ref> [--ci] [--json] [--client claude|codex]
                               Run isolated read-only payment review on git diff from <ref> to HEAD
  wizard skill list | skill run <name>
  wizard update                Bring the Straddle skills up to date, show what changed, and update every agent that has them
  wizard install | update | remove [--client claude|codex|cursor] [--yes]
  wizard mcp add | mcp remove [--client claude|codex|cursor|vscode|copilot|opencode] [--yes] [--dry-run]
  wizard status [--json]
  wizard log                   Open this repo's recorded sessions as a local page, grouped by step, secrets redacted
  wizard summary [--json]      Generate a redaction-verified PR and compliance summary (straddle-pr-summary.md)

Options
  --dir <path>        Repo to work in (default: current directory)
  --client <name>     claude, codex or cursor (mcp add/remove also accepts vscode, copilot or opencode)
  --mode <mode>       auto (I start your agent here) or manual (I tell you what to paste into your own agent)
  --base <ref>        Git base ref for wizard review (required with wizard review)
  --ci                Run wizard review non-interactively without prompts
  --bundle <path>     Use this local Straddle skills directory instead of a plugin release, for testing (or STRADDLE_WIZARD_BUNDLE)
  --exclude <glob>    Extra sensitive path I never open (repeatable, or STRADDLE_WIZARD_EXCLUDE=a,b)
  --yes               Download the skills and run install/update/remove/mcp commands without asking
  --dry-run           Print the wizard mcp add/remove plan without modifying anything
  --json              Machine-readable output for status, skill list, review, and summary`;

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}
function emitReviewJson(result: StandaloneReviewResult): never {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.exitCode);
}
function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        client: { type: 'string' },
        mode: { type: 'string' },
        base: { type: 'string' },
        ci: { type: 'boolean' },
        bundle: { type: 'string' },
        exclude: { type: 'string', multiple: true },
        yes: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    const rawArgs = process.argv.slice(2);
    const message = error instanceof Error ? error.message : String(error);
    const valueFlags: Record<string, true> = { '--dir': true, '--client': true, '--mode': true, '--base': true, '--bundle': true, '--exclude': true };
    let firstCommand: string | undefined;
    for (let i = 0; i < rawArgs.length; i++) {
      const arg = rawArgs[i]!;
      if (Object.hasOwn(valueFlags, arg)) { i++; continue; }
      if (!arg.startsWith('-')) { firstCommand = arg; break; }
    }
    if (firstCommand === 'review' && rawArgs.includes('--json')) {
      emitReviewJson(reviewErrorResult({ repo: process.cwd(), baseRef: '', ci: rawArgs.includes('--ci'), exitCode: 2 }, message));
    }
    return fail(`${message}\n\n${USAGE}`);
  }
}
const { values, positionals } = readArgs();
const env = process.env;
const say = (line = '') => process.stdout.write(`${line}\n`);

if (values.version) { say(WIZARD_VERSION); process.exit(0); }
if (values.help || positionals[0] === 'help') { say(USAGE); process.exit(0); }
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
const exclude = [...(values.exclude ?? []), ...(env.STRADDLE_WIZARD_EXCLUDE?.split(',').map((s) => s.trim()).filter(Boolean) ?? [])];
if (!existsSync(repo) || !statSync(repo).isDirectory()) failOrReviewJson(`${repo} is not a directory.`);
function clientOption(): ClientName | undefined {
  if (values.client === undefined) return undefined;
  if (isClientName(values.client)) return values.client;
  if (isMcpOnlyClientName(values.client)) {
    fail(`Client "${values.client}" (${MCP_CLIENT_LABEL[values.client]}) is only supported with \`wizard mcp add\`, \`wizard mcp remove\`, and \`wizard status\`. Use claude, codex or cursor for this command.`);
  }
  fail(`Unknown client "${values.client}". Use claude, codex or cursor.`);
}

function mcpClientOption(): McpClientName | undefined {
  if (values.client === undefined) return undefined;
  if (isMcpClientName(values.client)) return values.client;
  fail(`Unknown client "${values.client}". Use ${MCP_CLIENT_NAMES.join(', ')}.`);
}

function modeOption(): Mode | undefined {
  if (values.mode === undefined || values.mode === 'auto' || values.mode === 'manual') return values.mode;
  fail(`Unknown mode "${values.mode}". Use auto or manual.`);
}

function pickClient(): ClientName {
  const chosen = clientOption();
  if (chosen) return chosen;
  const found = (['claude', 'codex'] as const).filter((name) => inspectClient(name, env).version !== null);
  if (found.length === 1) return found[0]!;
  fail(`Pass --client ${found.length ? found.join(' or ') : 'claude, codex or cursor'}.`);
}

function pickMcpClient(): McpClientName {
  const chosen = mcpClientOption();
  if (chosen) return chosen;
  const found = (['claude', 'codex'] as const).filter((name) => inspectClient(name, env).version !== null);
  if (found.length === 1) return found[0]!;
  fail(`Pass --client ${found.length ? found.join(' or ') : MCP_CLIENT_NAMES.join(', ')}.`);
}

// One reader for stdin, shared by every question in this process.
let prompter: Prompter | null = null;
const io = () => (prompter ??= new Prompter(process.stdin, process.stdout));

async function preparedBundle() {
  const check = await prepareBundle(io(), { override: bundlePath, env }, Boolean(values.yes));
  if (check === null) say("Cancelled. I didn't download anything.");
  else if (!check.ok) say(sanitize(check.reason));
  return check?.ok ? { bundle: check.bundle, releaseListed: check.releaseListed } : null;
}

async function confirmAndRun(plan: McpConfigPlan, heading: string, dryRun = false): Promise<number> {
  say(sanitize(heading));
  printPlan(say, plan);
  if (plan.kind === 'nothing') return 0;
  if (plan.kind === 'manual') { say("I didn't change anything; follow the steps above in the client."); return 1; }
  if (dryRun) { say("Dry run: I didn't change anything."); return 0; }
  if (plan.kind === 'file') {
    if (!values.yes) {
      const go = await io().choose(sanitize(`Apply these changes to ${plan.path}?`), [{ label: 'Apply them', value: true }, { label: 'Cancel', value: false }], 0);
      if (!go) { say("Cancelled. I didn't change anything."); return 130; }
    }
    const written = applyFilePlan(plan);
    if (!written.ok) { say(sanitize(written.reason)); return 1; }
    say(sanitize(`Updated ${plan.path}.`));
    return 0;
  }
  if (!values.yes) {
    const go = await io().choose('Run these commands?', [{ label: 'Run them', value: true }, { label: 'Cancel', value: false }], 0);
    if (!go) { say("Cancelled. I didn't change anything."); return 130; }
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
  const localBundle = kind === 'remove' ? findBundle({ override: bundlePath, env }) : null;
  if (bundlePath && localBundle && !localBundle.ok) {
    say(sanitize(localBundle.reason));
    return 1;
  }
  const bundle = localBundle?.ok ? localBundle.bundle : null;
  const state = inspectClient(client, env, bundle);
  if (client !== 'cursor' && state.version === null) { say(`${CLIENT_LABEL[client]} isn't installed or isn't on your PATH.`); return 1; }
  if (kind === 'remove') return confirmAndRun(removePlan(state, bundle), `Remove the Straddle plugin from ${state.label}:`);
  const prepared = await preparedBundle();
  if (!prepared) return 1;
  const pluginState: string = state.plugin.state;
  return configurePlugin(pluginState === 'installed' || pluginState === 'disabled' ? 'update' : 'install', state, prepared.bundle);
}

async function configureMcp(action: 'add' | 'remove'): Promise<number> {
  const client = pickMcpClient();
  const state = inspectMcpClient(client, env);
  if (!isExtraMcpClientState(state) && state.name !== 'cursor' && state.version === null) {
    say(`${state.label} isn't installed or isn't on your PATH.`);
    return 1;
  }
  const plan = action === 'add' ? mcpAddPlan(state) : mcpRemovePlan(state);
  const heading = action === 'add'
    ? `Register the Straddle API MCP and Docs MCP in ${state.label}:`
    : `Remove the Straddle MCP servers from ${state.label}:`;
  return confirmAndRun(plan, heading, Boolean(values['dry-run']));
}

async function configurePlugin(kind: 'install' | 'update', state: ClientState, bundle: Bundle): Promise<number> {
  const plan = kind === 'install' ? installPlan(state, bundle) : updatePlan(state, bundle);
  const code = await confirmAndRun(plan, `${kind === 'install' ? 'Install' : 'Update'} the Straddle plugin in ${state.label} from the ${bundleLabel(bundle)}:`);
  if (state.name === 'cursor' || code !== 0) return code;
  // Success means the copy the client loads is the Wizard's bundle, not only that the native commands exited 0.
  const after = inspectClient(state.name, env, bundle);
  say(`Straddle plugin in ${after.label}: ${after.plugin.state}${after.plugin.version ? ` ${after.plugin.version}` : ''}, ${after.plugin.verified ? "matches the Wizard's bundle" : "does not match the Wizard's bundle"}`);
  return after.plugin.verified ? 0 : 1;
}

// The newest plugin release on this machine (with what changed, and any edited copy kept), then the plugin in the
// named client, or in every client that has it installed and doesn't already match it.
async function update(): Promise<number> {
  const named = clientOption();
  const namedState = named ? inspectClient(named, env) : null;
  if (namedState && named !== 'cursor' && namedState.version === null) { say(`${CLIENT_LABEL[namedState.name]} isn't installed or isn't on your PATH.`); return 1; }
  const before = findBundle({ override: bundlePath, env });
  const prepared = await preparedBundle();
  if (!prepared) return 1;
  const { bundle } = prepared;
  if (prepared.releaseListed && bundle.kind === 'release' && before.ok && before.bundle.pluginVersion === bundle.pluginVersion) {
    say(`The Straddle skills on this machine are already the newest ${PLUGIN_RELEASES.range} plugin release, v${bundle.pluginVersion}.`);
  }
  if (namedState) return configurePlugin('update', namedState, bundle);
  const installed = CLIENT_NAMES.map((name) => inspectClient(name, env, bundle)).filter((c) => {
    const pluginState: string = c.plugin.state;
    return pluginState === 'installed' || pluginState === 'disabled';
  });
  if (!installed.length) {
    say('No agent here has the Straddle plugin installed, so the skills are all up to date. `wizard` loads them into the sessions it starts; `wizard install --client <name>` installs them in an agent.');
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

function status(): number {
  const loaded = loadReceipt(repo);
  const mergedReceipt = loaded.kind === 'found'
    ? { ...loaded.receipt, exclude: [...new Set([...loaded.receipt.exclude, ...exclude])] }
    : null;
  const check = findBundle({ override: bundlePath, env });
  const clients = CLIENT_NAMES.map((name) => inspectClient(name, env, check.ok ? check.bundle : null));
  const mcpClients = MCP_ONLY_CLIENT_NAMES.map((name) => inspectExtraMcpClient(name, env));
  const config = straddleConfiguration(env);
  const cli = bundledCli();
  const handoff = mergedReceipt ? savedHandoff(mergedReceipt, env) : null;
  const run = mergedReceipt
    ? { program: mergedReceipt.program, state: mergedReceipt.state, reason: mergedReceipt.stateReason, updatedAt: mergedReceipt.updatedAt, client: mergedReceipt.client, mode: mergedReceipt.mode, ...savedStatus(mergedReceipt), paste: handoff?.prompt ?? null }
    : loaded.kind === 'invalid' ? { error: `unreadable receipt: ${loaded.reason}` } : null;
  const report = {
    wizard: WIZARD_VERSION,
    repository: repo,
    bundle: check.ok
      ? { kind: check.bundle.kind, pluginVersion: check.bundle.pluginVersion, contentSha256: check.bundle.contentSha256, path: check.bundle.path, skills: Object.fromEntries(Object.entries(check.bundle.skills).map(([k, v]) => [k, v.version])) }
      : { error: check.reason },
    clients: [
      ...clients.map((c) => ({ name: c.name, label: c.label, version: c.version, loggedIn: c.loggedIn, plugin: c.plugin, apiMcp: c.apiMcp, eventSurface: EVENT_SURFACE[c.name] })),
      ...mcpClients.map((c) => ({ name: c.name, label: c.label, version: c.version, configPath: c.configPath, mcpServers: c.mcpServers, apiMcp: c.apiMcp, docsMcp: c.docsMcp, mcpOnly: true as const })),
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
  for (const c of clients) {
    const pluginState: string = c.plugin.state;
    const plugin = pluginState === 'installed'
      ? `plugin ${c.plugin.version}${c.plugin.verified ? '' : " (differs from the Wizard's bundle)"}`
      : pluginState === 'disabled'
        ? `plugin ${c.plugin.version ? `${c.plugin.version} ` : ''}(disabled)`
        : `plugin ${c.plugin.state}`;
    say(`  ${c.label.padEnd(15)}${c.version ?? 'not found'}${c.version ? `, ${plugin}, API MCP ${c.apiMcp}, progress ${EVENT_SURFACE[c.name]}` : ''}`);
  }
  for (const c of mcpClients) {
    const hasMcpInfo = c.mcpServers.state === 'unverified'
      || c.mcpServers.servers['straddle-api'].state !== 'missing'
      || c.mcpServers.servers['straddle-docs'].state !== 'missing';
    const detail = c.version !== null || hasMcpInfo ? `, API MCP ${c.apiMcp}, Docs MCP ${c.docsMcp}` : '';
    say(sanitize(`  ${c.label.padEnd(20)}${c.version ?? 'not found'}${detail}`));
  }
  say(`  Straddle CLI   ${cliSummary(cli)}`);
  say(`  Straddle key   STRADDLE_API_KEY ${config.key === 'present' ? (config.liveKey ? 'is set (warning: looks like a live key, sk_live_; use a Sandbox key)' : 'is set') : 'is not set'}`);
  say(`  Environment    ${config.environment}`);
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
  if (!prepared) return 1;
  const { bundle } = prepared;
  const skills = Object.entries(bundle.skills).map(([name, info]) => ({ name, version: info.version, runnable: isRunnableSkill(name), description: info.description }));
  if (values.json) { say(JSON.stringify({ bundle: bundleLabel(bundle), path: bundle.path, skills }, null, 2)); return 0; }
  say(`Skills in the ${bundleLabel(bundle)}:`);
  for (const s of skills) {
    const summary = s.description.split('. ')[0] ?? '';
    say(`  ${s.name.padEnd(26)}${s.version.padEnd(8)}${s.runnable ? `wizard skill run ${s.name}` : s.name === REVIEW_SKILL ? 'the Wizard starts it after Test' : 'shared rules the other skills read'}`);
    say(`  ${''.padEnd(34)}${summary}`);
  }
  return 0;
}

async function journey(run: (opts: JourneyOptions) => Promise<number>): Promise<number> {
  // Options first, so a bad --client or --mode fails before the splash.
  // The end-of-session log question needs someone at a terminal, and never interrupts --json.
  const opts: JourneyOptions = { repo, explicitDir: values.dir !== undefined, env, io: io(), bundlePath, client: clientOption(), mode: modeOption(), exclude, yes: Boolean(values.yes), offerLog: !values.json && Boolean(process.stdin.isTTY && process.stdout.isTTY) };
  process.on('SIGINT', () => handleInterrupt(io()));
  await io().splash();
  return run(opts);
}

// Built from the run record in this repo; a pipe gets the page's path instead of a browser.
async function log(): Promise<number> {
  const path = await writeLog(repo);
  if (!path) fail(`No Wizard session is recorded in ${repo}: ${WIZARD_DIR}/events.jsonl is missing or empty. Run \`wizard\` first.`, 1);
  if (process.stdout.isTTY) openFile(path);
  say(`Session log: ${path}`);
  return 0;
}

function summary(): number {
  const result = generatePrSummary(repo, exclude);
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
    process.stdout.write(result.summary.markdown);
    return 1;
  }
  if (values.json) {
    say(JSON.stringify({ ok: true, written: true, path: redact(sanitize(result.write.path)), ...result.summary }, null, 2));
    return 0;
  }
  process.stdout.write(result.summary.markdown);
  return 0;
}
async function review(): Promise<number> {
  const ci = Boolean(values.ci);
  const json = Boolean(values.json);
  const baseRef = values.base ?? '';
  const emit = (result: StandaloneReviewResult): number => {
    say(json ? JSON.stringify(result, null, 2) : formatReviewSummary(result));
    return result.exitCode;
  };
  const usageError = (reason: string): number => {
    if (json) return emit(reviewErrorResult({ repo, baseRef, ci, exitCode: 2 }, reason));
    fail(reason, 2);
  };

  if (values.base === undefined) return usageError('`wizard review` requires `--base <ref>`.');
  const baseErr = validateBaseRef(values.base);
  if (baseErr) return usageError(baseErr);

  if (values.mode === 'manual') return usageError('Payment review requires a read-only session. Manual mode cannot enforce it. Use --client claude or --client codex in Auto mode.');
  if (values.mode !== undefined && values.mode !== 'auto') return usageError('Unknown mode. Use auto for payment review.');
  let explicitClient: ReviewClientName | undefined;
  if (values.client !== undefined) {
    if (values.client === 'cursor') {
      return usageError('Payment review is not supported in Cursor because Cursor has no read-only isolated review sandbox. Use --client claude or --client codex.');
    }
    if (isMcpOnlyClientName(values.client)) {
      return usageError(`Client "${values.client}" (${MCP_CLIENT_LABEL[values.client]}) is only supported with \`wizard mcp add\`, \`wizard mcp remove\`, and \`wizard status\`. Use --client claude or --client codex for wizard review.`);
    }
    if (values.client !== 'claude' && values.client !== 'codex') {
      return usageError(`Unknown client "${values.client}". Use claude or codex for wizard review.`);
    }
    explicitClient = values.client;
  }

  const result = await runStandaloneReview({
    repo,
    baseRef: values.base,
    exclude,
    env,
    ci,
    json,
    client: explicitClient,
    prepare: async (signal) => {
      let client: ReviewClientName;
      if (explicitClient) {
        const state = inspectClient(explicitClient, env);
        if (state.version === null) {
          return { ok: false, reason: `${CLIENT_LABEL[explicitClient]} isn't installed or isn't on your PATH.`, exitCode: 1 };
        }
        client = explicitClient;
      } else {
        const found = (['claude', 'codex'] as const).filter((name) => inspectClient(name, env).version !== null);
        if (found.length === 0) {
          return { ok: false, reason: 'Neither Claude Code nor Codex is installed or on your PATH. Install claude or codex to run payment review.', exitCode: 1 };
        }
        if (found.length > 1 && !ci) {
          return { ok: false, reason: 'Both Claude Code and Codex are installed. Pass --client claude or --client codex.', exitCode: 2 };
        }
        client = found[0]!;
      }
      if (signal?.aborted) return { ok: false, reason: 'Payment review cancelled.', exitCode: 130 };
      const bundleIo = json ? new Prompter(process.stdin, process.stderr) : io();
      const check = await prepareBundle(bundleIo, { override: bundlePath, env, signal }, Boolean(values.yes || ci));
      if (check === null) return { ok: false, reason: "Cancelled. I didn't download anything.", exitCode: 130 };
      if (!check.ok) return { ok: false, reason: check.reason, exitCode: 1 };
      if (!hasReview(check.bundle)) {
        return { ok: false, reason: `the selected Straddle skills bundle does not include ${REVIEW_SKILL}`, exitCode: 1 };
      }
      return { ok: true, client, bundle: check.bundle };
    },
  });
  if (result.status === 'cancelled') {
    const line = json ? JSON.stringify(result, null, 2) : formatReviewSummary(result);
    process.stdout.write(`${line}\n`, () => process.exit(result.exitCode));
    return result.exitCode;
  }
  return emit(result);
}

async function main(): Promise<number> {
  const [command, sub, name, ...rest] = positionals;
  if (command === 'review' && sub !== undefined) failOrReviewJson(`Unexpected arguments: ${positionals.slice(1).join(' ')}`);
  const extra = command === 'skill' && sub === 'run' ? rest : [name, ...rest].filter((a) => a !== undefined);
  if (extra.length) failOrReviewJson(`Unexpected arguments: ${extra.join(' ')}\n\n${USAGE}`);
  const isReview = command === 'review' && sub === undefined;
  const isMcp = command === 'mcp' && (sub === 'add' || sub === 'remove');
  if (values.base !== undefined && !isReview) fail('`--base` is only supported with `wizard review`.');
  if (values.ci && !isReview) fail('`--ci` is only supported with `wizard review`.');
  if (values['dry-run'] && !isMcp) failOrReviewJson('`--dry-run` is only supported with `wizard mcp add` and `wizard mcp remove`.');
  const supportsJson = (command === 'status' && sub === undefined) || (command === 'skill' && sub === 'list') || (command === 'summary' && sub === undefined) || isReview;
  if (values.json && !supportsJson) fail('`--json` is only supported with `wizard status`, `wizard skill list`, `wizard review`, and `wizard summary`.');
  if (command === undefined) return journey((opts) => start('integration', opts));
  if (Object.hasOwn(PROGRAMS, command) && sub === undefined) return journey((opts) => start(command as ProgramName, opts));
  if (command === 'resume' && sub === undefined) return journey(resume);
  if (command === 'review' && sub === undefined) return review();
  if (command === 'update' && sub === undefined) return update();
  if ((command === 'install' || command === 'remove') && sub === undefined) return configure(command);
  if (command === 'status' && sub === undefined) return status();
  if (command === 'log' && sub === undefined) return log();
  if (command === 'summary' && sub === undefined) return summary();
  if (command === 'mcp' && (sub === 'add' || sub === 'remove')) return configureMcp(sub);
  if (command === 'skill' && sub === 'list') return skillList();
  if (command === 'skill' && sub === 'run') {
    if (!name) fail('Name the skill: wizard skill run <name>. See `wizard skill list`.');
    if (name === 'straddle-best-practices') fail('straddle-best-practices holds the shared rules every other skill reads; it does not run on its own.');
    if (!isRunnableSkill(name)) fail(`Unknown skill "${name}". See \`wizard skill list\`.`);
    return journey((opts) => start(`skill:${name}`, opts));
  }
  fail(`Unknown command "${[command, sub].filter(Boolean).join(' ')}".\n\n${USAGE}`);
}
process.exitCode = await main().catch(error => {
  if (!(error instanceof ReceiptConflict || error instanceof StateFileError)) throw error;
  process.stderr.write(`${sanitize(error.message)}\n`);
  return 1;
});
