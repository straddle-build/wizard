import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS } from './add.ts';
import { DEFAULT_AUDIT_SKILL } from './audit.ts';
import { inspectCachedRelease, loadLocalBundle, releaseDir, type Bundle } from './bundle.ts';
import { CLIENT_NAMES, CODEX_ASK_PERMISSIONS, HEADLESS_ASK_CLIENTS, MCP_CLIENT_NAMES, PLUGIN_INSTALL_CLIENTS, REVIEW_CLIENTS } from './clients.ts';
import { wizardCommandTokens } from './command.ts';
import { investigationChoices, investigationOptions } from './investigate.ts';
import { PLAYBOOKS } from './playbooks.ts';
import { ADD_PLAN, ASK_SKILL, INTEGRATION_PLAN, MIGRATION_PLAN, PROGRAMS, QUICKSTART_SKILL, REVIEW_SKILL, isKnownSkill, isSkillId } from './programs.ts';
import { reconcileOptions } from './reconcile.ts';
import { WIZARD_VERSION } from './version.ts';

type Argv = readonly string[];
type Input = { name: string; required: boolean; choices?: readonly string[]; value?: string; repeatable?: boolean };
type Recovery = { argv: Argv; note: string };

interface ActionSpec {
  id: string;
  title: string;
  summary: string;
  argv: Argv;
  aliases?: readonly Argv[];
  inputs?: readonly Input[];
  flags: readonly string[];
  availability?: 'available' | 'unknown' | 'guide_only';
  effects: readonly string[];
  approval: string;
  output: 'interactive' | 'text' | 'report' | 'catalog' | 'configuration' | 'json' | 'guide';
  handoff?: string;
  prerequisites?: readonly string[];
  recovery?: Recovery;
  next: readonly string[];
}

const pathInputs: readonly Input[] = [
  { name: '--dir', required: false, value: 'project directory' },
  { name: '--bundle', required: false, value: 'plugin directory' },
  { name: '--exclude', required: false, value: 'glob', repeatable: true },
];

function withPathInputs(inputs: readonly Input[], flags: readonly string[]) {
  return [...inputs, ...pathInputs.filter(input => flags.includes(input.name))];
}

function recoveryCommand(command: Argv, recovery: Recovery) {
  return { ...recovery, argv: [...command, ...recovery.argv] };
}

function buildAction(command: Argv, spec: ActionSpec) {
  const { flags, inputs = [], prerequisites = [], handoff = null, availability = 'unknown' } = spec;
  return {
    ...spec, supported: true, availability, prerequisites, handoff,
    argv: [...command, ...spec.argv],
    aliases: spec.aliases?.map(args => [...command, ...args]) ?? [],
    recovery: spec.recovery ? recoveryCommand(command, spec.recovery) : null,
    inputs: withPathInputs(inputs, flags),
    json_supported: flags.includes('--json'), interactive_only: handoff !== null,
  };
}

const client = { name: '--client', required: false, choices: CLIENT_NAMES };
const reviewClient = { ...client, choices: REVIEW_CLIENTS };
const mode = { name: '--mode', required: false, choices: ['auto', 'manual'] };
const reviewMode = { ...mode, choices: ['auto'] };
const reviewBase = { name: '--base', required: false, value: 'Git ref for payment review only (default: HEAD^)' };
const jsonFlags = ['--json', '--plain'];
const projectFlags = ['--dir', '--exclude', '--bundle'];
const journeyFlags = [...projectFlags, '--client', '--mode', '--plain', '--yes'];
const skillFlags = [...journeyFlags, '--base'];
const auditFlags = [...journeyFlags, '--fix'];
const pluginEffects = ['release_lookup', 'plugin_download', 'cache_write'];
const journeyEffects = [
  'project_read', ...pluginEffects, 'client_check', 'client_configuration', 'agent_session', 'run_record_write',
  'optional_transcript_read', 'optional_browser_open',
];
const journey = {
  inputs: [client, mode], flags: journeyFlags, output: 'interactive',
  handoff: 'Let the developer choose the project and approve changes. Use --mode manual without --client to copy the handoff into any compatible agent. Neither copying nor --yes approves plans or Sandbox writes.',
} as const;
const project = ['Project directory', 'Coding agent in Auto or Manual mode'];
const existing = [...project, 'Existing Straddle integration'];
const sandbox = 'Sandbox credentials and environment before sending requests';
const planApproval = 'Approve the plan before code edits. Preview and approve each Sandbox write separately.';
const checkSetup: Recovery = { argv: ['status'], note: 'Check the project, client configuration and saved run.' };
const listSkills: Recovery = { argv: ['skill', 'list'], note: 'Listing skills may download a plugin release.' };
const discovery = { availability: 'available', effects: [], approval: 'none' } as const;

const programs: Record<keyof typeof PROGRAMS, Pick<ActionSpec, 'title' | 'effects' | 'approval' | 'prerequisites' | 'next' | 'recovery'>> = {
  integration: {
    title: 'Full integration, including migration when needed',
    effects: ['account_read', 'credential_save', 'plan_write', 'code_edit', 'sandbox_write', 'report_write'],
    approval: `Confirm Sandbox access and credential storage separately. ${planApproval}`,
    prerequisites: [...project, sandbox], next: ['status', 'resume', 'summary'],
  },
  setup: {
    title: 'Check project setup', effects: ['report_write'], approval: 'Confirm setup and any client changes.',
    prerequisites: project, next: ['plan'],
  },
  'get-started': {
    title: 'Choose an integration approach', effects: [], approval: 'Confirm the project and integration choices.',
    prerequisites: project, next: ['integration'],
  },
  plan: {
    title: 'Plan an integration', effects: ['plan_write'], approval: 'Review the plan and approve it before implementation.',
    prerequisites: project, next: ['integrate'],
  },
  adopt: {
    title: 'Document an existing integration', effects: ['plan_write'], approval: 'Review the baseline plan.',
    prerequisites: existing, next: ['audit', 'add'],
  },
  add: {
    title: 'Add a capability', effects: ['plan_write', 'code_edit', 'sandbox_write', 'report_write'],
    approval: `Review ${ADD_PLAN}. ${planApproval}`, prerequisites: [...existing, sandbox], next: ['status', 'summary'],
  },
  integrate: {
    title: 'Implementation step only', effects: ['code_edit', 'sandbox_write', 'report_write'], approval: planApproval,
    prerequisites: [...project, `Approved ${INTEGRATION_PLAN}`, sandbox], next: ['test'],
    recovery: { argv: ['plan'], note: 'Create or refresh the plan and approve it.' },
  },
  test: {
    title: 'Test in Sandbox', effects: ['sandbox_write', 'report_write', 'optional_experiment_write'],
    approval: 'Preview and approve each Sandbox write. An optional payment outcome experiment writes only straddle-test-experiments.md and never changes required verification or the saved run.',
    prerequisites: [...project, `Approved ${INTEGRATION_PLAN} or ${MIGRATION_PLAN}`, sandbox], next: ['go-live'],
  },
  audit: {
    title: 'Audit an integration', effects: ['report_write', 'optional_code_edit', 'optional_sandbox_write'],
    approval: 'Select findings to fix. With --fix, closed piped input selects all Critical and High findings. Preview and approve each Sandbox write separately.',
    prerequisites: existing, next: ['audit.fix'], recovery: listSkills,
  },
  migrate: {
    title: 'Add Straddle alongside another provider', effects: ['plan_write', 'code_edit', 'report_write'],
    approval: `Approve ${MIGRATION_PLAN} before code edits.`, prerequisites: [...project, 'Existing payment provider'], next: ['test'],
  },
  'go-live': {
    title: 'Check production readiness', effects: ['report_write'], approval: 'Review the evidence. This check does not deploy changes.',
    prerequisites: existing, next: ['summary'],
  },
};

function programAction(command: Argv, name: keyof typeof PROGRAMS) {
  const details = programs[name];
  return buildAction(command, {
    ...journey, recovery: checkSetup, ...details, id: name, argv: [name], summary: PROGRAMS[name].purpose,
    effects: [...journeyEffects, ...details.effects],
    flags: name === 'audit' ? auditFlags : journeyFlags,
    inputs: name === 'add' ? [...journey.inputs, { name: 'capability', required: false, choices: ADD_CAPABILITIES }] : journey.inputs,
  });
}

const askSpec = {
  id: 'ask', title: 'Ask a Straddle question', summary: 'Get a sourced answer from your local coding agent using public Docs MCP.',
  argv: ['ask', '<question>'], aliases: [['skill', ASK_SKILL], ['skill', 'run', ASK_SKILL]],
  inputs: [{ name: 'question', required: true }, { ...client, choices: HEADLESS_ASK_CLIENTS }], flags: ['--client', '--bundle', '--plain', '--yes'],
  effects: ['client_check', 'preference_write', ...pluginEffects, 'agent_session'], output: 'text',
  approval: `Confirm any plugin download unless using --yes. Wizard saves an interactive default agent choice. ${CODEX_ASK_PERMISSIONS}`,
  prerequisites: ['Installed and signed-in coding agent (Claude Code or Codex)', 'Straddle plugin bundle with straddle-ask'],
  recovery: { argv: ['doctor'], note: 'Check installed coding agents or browse docs.straddle.com. Doctor also verifies configured Straddle credentials with Straddle.' },
  next: ['playbook.list', 'agent-context', 'which'],
} satisfies ActionSpec;

// Quickstart starts from the current folder and runs once in the folder or branch the developer picks. It keeps no
// run record there or in the project, so it has no --dir, --exclude or resume.
const quickstartSpec = {
  id: 'quickstart', title: 'Try a Quickstart example',
  summary: 'Build and run a small Sandbox example app from your idea in this empty folder, a new folder, or a new Git branch. Your project, plans and Wizard files stay as they are. Not production-ready.',
  argv: ['quickstart'], aliases: [['skill', QUICKSTART_SKILL], ['skill', 'run', QUICKSTART_SKILL]],
  inputs: [client, mode], flags: ['--bundle', '--client', '--mode', '--plain', '--preview', '--yes'], output: 'interactive',
  effects: [...pluginEffects, 'client_check', 'client_configuration', 'folder_create', 'optional_git_branch', 'agent_session', 'account_read', 'credential_save', 'sandbox_write', 'optional_folder_delete'],
  approval: 'Confirm where Quickstart writes before anything is created. The example previews each Sandbox write and asks before sending it. Discarding the example needs its own confirmation and never changes Sandbox data.',
  handoff: 'Let the developer describe the idea and choose where the example goes. Use --mode manual without --client to copy the message into any compatible agent. Neither copying nor --yes approves Sandbox writes.',
  prerequisites: ['Coding agent in Auto or Manual mode', 'Sandbox credentials', `Straddle plugin bundle with ${QUICKSTART_SKILL}`],
  next: ['integration', 'get-started'],
} satisfies ActionSpec;

function toolActions(prefix: Argv, ask: ReturnType<typeof buildAction>) {
  const action = (spec: ActionSpec) => buildAction(prefix, spec);
  const info = { ...discovery, flags: ['--plain'], output: 'text', next: ['agent-context'] } as const;
  const playbook = { ...discovery, flags: jsonFlags, output: 'guide' } as const;
  const config = {
    output: 'configuration', approval: 'Confirm the proposed client changes or pass --yes.',
    prerequisites: ['Supported client'], recovery: checkSetup, next: ['status'],
  } as const;
  return [
    action({ ...info, id: 'help', title: 'Show help', summary: 'List Wizard commands and options.', argv: ['--help'], aliases: [['help'], ['-h']] }),
    action({ ...info, id: 'version', title: 'Show version', summary: 'Print the installed Wizard version.', argv: ['--version'], aliases: [['-v']] }),
    action({
      ...discovery, id: 'agent-context', title: 'Discover Wizard actions', summary: 'Describe supported commands without inspecting a project or running them.',
      argv: ['agent-context'], flags: [...jsonFlags, '--bundle'], output: 'catalog', next: ['which', 'help', 'playbook.list', 'skill.list'],
    }),
    action({
      ...discovery, id: 'which', title: 'Find Wizard actions', summary: 'Describe a task to rank matching actions without running them.',
      argv: ['which', '<query>'], inputs: [{ name: 'query', required: true }], flags: [...jsonFlags, '--bundle'],
      output: 'catalog', next: ['agent-context', 'playbook.list'],
    }),
    action({
      ...playbook, id: 'playbook.list', title: 'List payment playbooks', summary: 'Browse payment guides offline without connecting an account.',
      argv: ['playbook', 'list'], availability: 'guide_only', next: PLAYBOOKS.map(guide => guide.id),
    }),
    ...PLAYBOOKS.map(guide => action({
      ...playbook, id: guide.id, title: guide.title, summary: guide.summary, argv: ['playbook', guide.slug],
      aliases: guide.aliases.map(alias => ['playbook', alias]), availability: guide.availability, next: ['playbook.list'],
    })),
    action({
      id: 'investigate.live', title: 'Check payment status',
      summary: 'Look up one charge or payout by ID or search a bounded page of the newest payments in Sandbox or Production after an explicit preview.',
      argv: ['investigate'], output: 'interactive', effects: ['cli_check', 'account_read'],
      flags: ['--plain', ...Object.keys(investigationOptions).map(option => `--${option}`)],
      inputs: [
        { name: 'target', required: false, choices: ['charge', 'payout', 'payments'] },
        { name: 'id', required: false, value: 'charge or payout ID' },
        { name: '--env', required: false, choices: investigationChoices.env },
        { name: '--account', required: false, value: 'embedded account ID, required for SaaS and Marketplace' },
        { name: '--integration-type', required: false, choices: investigationChoices['integration-type'] },
        { name: '--limit', required: false, value: 'payments to list, 1 to 25 (default 10)' },
        { name: '--external-id', required: false, value: 'payments filter' },
        { name: '--customer-id', required: false, value: 'payments filter' },
        { name: '--payment-status', required: false, choices: investigationChoices['payment-status'] },
        { name: '--payment-type', required: false, choices: investigationChoices['payment-type'] },
      ],
      approval: 'Preview the environment (Sandbox or Production), integration type, account scope, CLI command, and filters, then approve interactively. Cancel is selected by default; --yes is not accepted.',
      handoff: `Run ${prefix.join(' ')} investigate in a terminal. Review the environment, target and scope before choosing Read once in Sandbox or Read once in Production.`,
      prerequisites: ['Interactive terminal', 'Bundled Straddle CLI with credentials for the chosen environment'], next: ['playbook.list', 'doctor'],
    }),
    action({
      id: 'reconcile', title: 'Reconcile a deposit',
      summary: 'Match synced charges and payouts to their funding events from the Straddle CLI\'s local records, and list payments not yet tied to one.',
      argv: ['reconcile'], output: 'report', effects: ['cli_check', 'local_store_read', 'optional_account_read', 'optional_local_store_write'],
      flags: ['--env', ...Object.keys(reconcileOptions).map(option => `--${option}`), '--dry-run', ...jsonFlags],
      inputs: [
        { name: '--funding-event', required: false, value: 'funding event ID' },
        { name: '--outstanding', required: false },
        { name: '--env', required: false, choices: investigationChoices.env },
        { name: '--account', required: false, value: 'embedded account ID, required for SaaS and Marketplace' },
        { name: '--integration-type', required: false, choices: investigationChoices['integration-type'] },
        { name: '--db', required: false, value: 'local store path (default: ~/.local/share/straddle/data.db)' },
      ],
      approval: 'Approve the local read interactively, even with --json. The CLI can create the store, upgrade its schema and restrict file permissions to the owner. Refreshing records writes the local store and needs its own preview and approval; --json never offers it. Cancel is selected by default both times; --yes is not accepted. Use only Complete snapshots (definitive: true with --json). They are not live balances.',
      handoff: `Run ${prefix.join(' ')} reconcile in a terminal. Review the environment, account scope, store and command. Only --dry-run works without approval and reads no records.`,
      prerequisites: ['Interactive terminal, except with --dry-run', 'Bundled Straddle CLI 1.4.0 or later', 'Credentials for the chosen environment to refresh local records'],
      next: ['playbook.reconcile-payments', 'investigate.live'],
    }),
    ask,
    action({
      id: 'companion', title: 'Open Companion', summary: 'Compare flows and answer the current planning question in Claude Code, Codex, or OMP.',
      argv: ['companion'], flags: ['--dir', '--plain'], output: 'interactive',
      prerequisites: ['Interactive terminal', 'Pending Companion request from Claude Code, Codex, or OMP for this project'],
      effects: ['project_read', 'companion_state_write', 'answer_share'],
      approval: 'Confirm the connection. Selecting an answer does not approve a plan or a Sandbox write.',
      handoff: `Run ${prefix.join(' ')} in the project directory. Check the session and choose Allow or Decline.`,
      next: ['status', 'resume'],
    }),
    action({
      id: 'status', title: 'Check project status', summary: 'Inspect local tools, configuration and saved progress. Output can include paths and handoff text.',
      argv: ['status'], flags: [...projectFlags, ...jsonFlags], effects: ['project_read', 'client_check', 'cli_check'],
      approval: 'none', output: 'report', prerequisites: ['Project directory'], next: ['resume', 'doctor'],
    }),
    action({
      id: 'doctor', title: 'Diagnose setup', summary: 'Check installed tools and verify credentials and account capabilities with Straddle.',
      argv: ['doctor'], flags: jsonFlags, effects: ['client_check', 'cli_check', 'account_read'],
      approval: 'No prompt before the authenticated check.', output: 'report', prerequisites: ['Straddle CLI and credentials for account checks'], recovery: checkSetup, next: ['setup'],
    }),
    action({
      id: 'mcp.tutorial', title: 'Check hosted MCP', summary: 'Verify Sandbox connectivity with a read-only account request.',
      argv: ['mcp', 'tutorial'], flags: jsonFlags, effects: ['account_read'], approval: 'No prompt before the authenticated check.',
      output: 'report', prerequisites: ['Sandbox MCP credentials', 'Network connection'], recovery: checkSetup, next: ['mcp.add'],
    }),
    ...(['add', 'remove'] as const).map(command => action({
      ...config, id: `mcp.${command}`, title: command === 'add' ? 'Register MCP servers' : 'Remove MCP servers',
      summary: 'Change client MCP registration or print the plan with --dry-run.', argv: ['mcp', command],
      inputs: [{ ...client, choices: MCP_CLIENT_NAMES }], flags: ['--client', '--yes', '--dry-run', '--plain'], effects: ['client_check', 'client_configuration'],
    })),
    ...(['install', 'update', 'remove'] as const).map(command => action({
      ...config, id: command, title: { install: 'Install', update: 'Update', remove: 'Remove' }[command] + ' the Straddle plugin',
      summary: command === 'update' ? 'Refresh the skills and update the selected client or all installed copies.' : 'Change the plugin in the selected coding client.',
      argv: [command], inputs: [{ ...client, choices: PLUGIN_INSTALL_CLIENTS }], flags: ['--client', '--bundle', '--plain', '--yes'],
      effects: command === 'remove' ? ['client_check', 'client_configuration'] : [...pluginEffects, 'client_check', 'client_configuration'],
      approval: command === 'remove' ? config.approval : 'The plugin downloads without a prompt. Confirm the proposed client changes or pass --yes.',
    })),
    action({
      id: 'log', title: 'Open the session log', summary: 'Write a redacted HTML page. Open it in a terminal or print its path in a pipe.',
      argv: ['log'], flags: ['--dir', '--plain'], effects: ['project_read', 'transcript_read', 'report_write', 'browser_open'], approval: 'none',
      output: 'report', prerequisites: ['Recorded Wizard session'], recovery: checkSetup, next: ['summary'],
    }),
    action({
      id: 'summary', title: 'Summarize a run', summary: 'Write straddle-pr-summary.md even with --json.',
      argv: ['summary'], flags: ['--dir', '--exclude', ...jsonFlags], effects: ['project_read', 'report_write'], approval: 'none',
      output: 'report', prerequisites: ['Saved run or integration reports'], recovery: checkSetup, next: ['log'],
    }),
    action({
      id: 'review', title: 'Review committed payment changes', summary: 'Run an isolated read-only review against HEAD and save straddle-payment-review.md.',
      argv: ['review', '--base', '<ref>'], inputs: [{ name: '--base', required: true }, reviewClient, reviewMode],
      flags: [...skillFlags, '--ci', '--json'],
      effects: ['project_read', ...pluginEffects, 'client_check', 'review_scope_write', 'agent_session', 'transcript_read', 'report_write'],
      approval: 'No prompt before a plugin download.',
      output: 'report', prerequisites: ['Git repository and base ref', 'Claude Code or Codex in Auto mode', 'Payment review skill'], recovery: listSkills, next: ['summary'],
    }),
    action({
      id: 'skill.list', title: 'List plugin skills', summary: 'Resolve the plugin release and list its published skills.',
      argv: ['skill', 'list'], flags: ['--bundle', '--yes', ...jsonFlags], effects: pluginEffects,
      approval: 'No prompt before a plugin download.', output: 'catalog', prerequisites: ['Local bundle or access to plugin releases'], recovery: checkSetup, next: ['skill.run'],
    }),
    action({
      ...journey, id: 'skill.run', title: 'Run a published skill', summary: 'Only straddle-payment-review accepts --base. It requires Claude Code or Codex in Auto mode.',
      argv: ['skill', '<name>'], aliases: [['skill', 'run', '<name>']], flags: skillFlags,
      inputs: [...journey.inputs, { name: 'name', required: true }, reviewBase],
      effects: [...journeyEffects, 'report_write', 'unknown'], approval: 'Review the selected skill and its approval requirements.',
      prerequisites: [...project, 'Named skill in the resolved plugin'], recovery: listSkills, next: ['status'],
    }),
    action({
      ...journey, id: 'audit.area', title: 'Audit a selected area', summary: 'Only payment review accepts --base. It requires Claude Code or Codex in Auto mode.',
      argv: ['audit', '<area>'], flags: skillFlags, inputs: [...journey.inputs, { name: 'area', required: true }, reviewBase],
      effects: [...journeyEffects, 'report_write', 'unknown'], approval: 'Check the declared skill before running it.',
      prerequisites: [...project, 'Area declared in the resolved plugin'], recovery: listSkills, next: ['status'],
    }),
    action({
      ...journey, id: 'audit.fix', title: 'Fix audit findings', summary: 'Remediate selected Critical or High findings and run payment review.',
      argv: ['audit', '--fix'], flags: auditFlags, effects: [...journeyEffects, 'report_write', 'code_edit', 'sandbox_write'],
      approval: programs.audit.approval, prerequisites: [...existing, 'Full straddle-audit workflow'], recovery: listSkills, next: ['status'],
    }),
    action({
      ...journey, id: 'resume', title: 'Resume a saved run', summary: 'Read saved work and continue at the first unfinished step.',
      argv: ['resume'], effects: [...journeyEffects, 'plan_write', 'code_edit', 'sandbox_write', 'report_write'], approval: planApproval,
      prerequisites: [...project, 'Saved run or integration files'], recovery: checkSetup, next: ['status', 'summary'],
    }),
    action({
      ...journey, id: 'upgrade', title: 'Upgrade the SDK', summary: 'Check for gaps and choose whether to upgrade the SDK or add a capability.',
      argv: ['upgrade'], effects: [...journeyEffects, 'plan_write', 'report_write', 'code_edit', 'sandbox_write'],
      approval: `Choose whether to apply changes. For added capabilities, ${planApproval}`, prerequisites: existing, recovery: checkSetup, next: ['upgrade.json', 'add'],
    }),
    action({
      id: 'upgrade.json', title: 'Check SDK and changelog gaps', summary: 'Compare installed usage with release metadata without editing the project or starting an agent.',
      argv: ['upgrade', '--json'], flags: [...projectFlags, ...jsonFlags], effects: ['project_read', 'release_lookup', 'cache_write'],
      approval: 'none', output: 'json', prerequisites: ['Existing Straddle integration'], recovery: checkSetup, next: ['upgrade'],
    }),
  ];
}

export function inspectAgentBundle(env: NodeJS.ProcessEnv, override = env.STRADDLE_WIZARD_BUNDLE): Bundle | undefined {
  try {
    if (override) {
      const check = loadLocalBundle(override);
      return check.ok ? check.bundle : undefined;
    }
    const dir = releaseDir(env);
    if (!isAbsolute(dir) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const record = join(dirname(dir), 'release.json');
    if (!lstatSync(record, { throwIfNoEntry: false })?.isFile()) return;
    const check = inspectCachedRelease(env);
    return check.ok ? check.bundle : undefined;
  } catch (error) {
    // The cache can disappear or become unreadable during a lock-free inspection.
    if (error instanceof Error && 'code' in error) return;
    throw error;
  }
}

const ACCOUNT_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

// Payment review runs in a read-only session, so it accepts only Claude Code or Codex in Auto mode.
const reviewOptions = { flags: skillFlags, inputs: withPathInputs([reviewClient, reviewMode, reviewBase], skillFlags) };
const journeyOptions = { flags: journeyFlags, inputs: withPathInputs(journey.inputs, journeyFlags) };
const fullAuditOptions = { flags: auditFlags, inputs: withPathInputs(journey.inputs, auditFlags) };

function bundleCapabilities(command: Argv, ask: ReturnType<typeof buildAction>, quickstart: ReturnType<typeof buildAction>, bundle?: Bundle) {
  const areas = new Map<string, string>();
  const auditAreas = [];
  for (const [area, skill] of bundle?.auditAreas ?? []) {
    if (ACCOUNT_ID.test(area) || ACCOUNT_ID.test(skill)) continue;
    areas.set(skill, area);
    auditAreas.push({
      area, skill, argv: [...command, 'audit', area],
      ...(skill === REVIEW_SKILL ? reviewOptions : skill === DEFAULT_AUDIT_SKILL ? fullAuditOptions : journeyOptions),
    });
  }
  const skills = Object.entries(bundle?.skills ?? {}).filter(([name]) => isSkillId(name) && !ACCOUNT_ID.test(name)).map(([name, info]) => {
    const route = name === ASK_SKILL ? ask.id : name === REVIEW_SKILL ? 'review' : isKnownSkill(name) ? name.slice('straddle-'.length) : 'unknown';
    return {
      name, route, audit_area: areas.get(name) ?? 'unknown',
      version: /^\d+\.\d+\.\d+$/.test(info.version) ? info.version : 'unknown',
      // Report the presence of descriptions, not arbitrary text from a local file.
      description: info.description.trim() ? 'available' : 'unknown',
      argv: name === 'list' || name === 'run' ? [...command, 'skill', 'run', name] : [...command, 'skill', name],
      ...(name === ASK_SKILL ? { flags: ask.flags, inputs: ask.inputs }
        : name === QUICKSTART_SKILL ? { flags: quickstart.flags, inputs: quickstart.inputs } : name === REVIEW_SKILL ? reviewOptions : journeyOptions),
    };
  });
  const recovery = recoveryCommand(command, listSkills);
  return {
    skills: { status: skills.length ? 'available' : 'unknown', items: skills, recovery },
    audit_areas: { status: auditAreas.length ? 'available' : 'unknown', items: auditAreas, recovery },
  };
}

export function buildAgentContext(bundle?: Bundle, command = wizardCommandTokens()) {
  const actions = (Object.keys(PROGRAMS) as (keyof typeof PROGRAMS)[]).map(name => programAction(command, name));
  const add = actions.find(item => item.id === 'add')!;
  actions.unshift(buildAction(command, {
    ...discovery, id: 'home', effects: pluginEffects, title: 'Open Wizard Home', summary: 'Ask a question or browse tasks without inspecting a project.',
    argv: [], flags: ['--plain', '--preview'], output: 'interactive', prerequisites: ['Interactive terminal'],
    handoff: 'Open Wizard in a terminal. Choose a project before starting project work.',
    next: ['ask', 'which', 'integration', 'resume', 'playbook.list'],
  }));
  const quickstart = buildAction(command, quickstartSpec);
  actions.push(quickstart);
  const addInputs = add.inputs.filter(input => input.name !== 'capability');
  for (const slug of ADD_CAPABILITIES) {
    const spec = ADD_CAPABILITY_SPECS[slug];
    actions.push({
      ...add, id: `add.${slug}`, title: `Add ${spec.label}`, summary: spec.summary, argv: [...command, 'add', slug],
      aliases: spec.aliases.map(alias => [...command, 'add', alias]), inputs: addInputs,
    });
  }
  const ask = buildAction(command, askSpec);
  actions.push(...toolActions(command, ask));
  return { schema_version: 1, wizard_version: WIZARD_VERSION, actions, ...bundleCapabilities(command, ask, quickstart, bundle) };
}

export function formatAgentContext(context: ReturnType<typeof buildAgentContext>): string {
  const prefix = context.actions.find(action => action.id === 'home')!.argv.join(' ');
  return [
    `Straddle Wizard ${context.wizard_version} supports ${context.actions.length} actions.`,
    `${prefix} integration guides the full integration. ${prefix} integrate implements an approved plan only.`,
    `Local skill metadata: ${context.skills.status}. Declared audit areas: ${context.audit_areas.status}.`,
    `Use ${prefix} agent-context --json for commands, prerequisites, effects and approvals.`,
    'Discovery does not check your project or account, run an action or grant approval.',
  ].join('\n');
}
