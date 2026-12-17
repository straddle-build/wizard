// Routing data only. What each skill does lives in the versioned skill bundle, never here.
export type WizardEnvironment = 'sandbox' | 'production';

export const PRODUCTION_WARNING_COPY = 'Production · live account, read-only. Your coding agent can still run the Straddle CLI. Wizard does not sandbox it from the CLI.';

export function resolveEnvironment(
  flag: string | undefined,
  envValue: string | undefined,
): { ok: true; environment: WizardEnvironment } | { ok: false; message: string } {
  const raw = flag !== undefined ? flag : envValue;
  if (raw === undefined) return { ok: true, environment: 'sandbox' };
  if (raw === 'sandbox' || raw === 'production') return { ok: true, environment: raw };
  return { ok: false, message: 'Use --env sandbox or --env production.' };
}


export const INTEGRATION_PLAN = 'straddle-integration-plan.md';
export const PLAN_VISUAL = 'straddle-plan-visual.html';
export const MIGRATION_PLAN = 'straddle-migration-plan.md';
export const MIGRATION_REPORT = 'straddle-migration-report.md';
export const REVIEW_SKILL = 'straddle-payment-review';
export const ASK_SKILL = 'straddle-ask';
// Quickstart runs on its own in a separate example folder: no program, no receipt and no contract file.
export const QUICKSTART_SKILL = 'straddle-quickstart';
export const AUDIT_REPORT = 'straddle-audit-report.md';
export const UPGRADE_REPORT = 'straddle-upgrade-report.md';
export const ADD_PLAN = 'straddle-add-plan.md';
export const ADD_INTEGRATION_REPORT = 'straddle-add-report.md';
export const ADD_TEST_EVIDENCE = 'straddle-add-test-evidence.md';

// Additive capability run artifacts stay separate from greenfield CONTRACT_FILES so prior reports are never overwritten.
export const ADD_CONTRACT_FILES = [
  ADD_PLAN,
  ADD_INTEGRATION_REPORT,
  ADD_TEST_EVIDENCE,
] as const;

// The files the integration program's skills write, each opening with a status header. Resume reads them, never session state.
export const CONTRACT_FILES = [
  'straddle-setup.md',
  INTEGRATION_PLAN,
  MIGRATION_PLAN,
  MIGRATION_REPORT,
  'straddle-integration-report.md',
  'straddle-test-evidence.md',
  'straddle-go-live-report.md',
] as const;

// Files eligible for pre-plan edits unless protected for this session.
export const SKILL_ARTIFACTS = [
  ...CONTRACT_FILES,
  ...ADD_CONTRACT_FILES,
  PLAN_VISUAL,
  AUDIT_REPORT,
  UPGRADE_REPORT,
] as const;

export type ContractFile = (typeof CONTRACT_FILES)[number] | (typeof ADD_CONTRACT_FILES)[number];

export interface StepRecordSpec {
  file: ContractFile;
  finished?: string;
  planFile?: typeof INTEGRATION_PLAN | typeof MIGRATION_PLAN | typeof ADD_PLAN;
}

export interface SkillRoute {
  title: string;
  // Handoff statuses that report the step succeeded. A step ticks only when its file agrees, so a failed, partial or
  // not-ready handoff never ticks, whatever an earlier run left on disk.
  advanceOn: readonly string[];
  // The skill will not run without one of these files in the repository.
  requiresAnyOf: readonly string[];
  // Code edits in the repository are denied until one of these files exists.
  editGate: readonly string[];
  // The skill can send Straddle requests, so missing key or environment is shown as a configuration error first.
  sendsStraddleRequests: boolean;
  // The contract file whose header says whether this step is finished (wizard-program.md), and for a report the
  // `Status:` word that means finished. A plan has no status word: it's finished when approved at its current hash.
  // Skills without a file finish on their handoff.
  record?: StepRecordSpec;
  // The report the skill writes for the developer, shown at the end of a session in a terminal. Independent of
  // `record`: Audit writes one but finishes on its handoff, and a plan is shown on its own screen.
  report?: string;
  // Whether this skill is safe to run in Production (read-only / live-safe). Defaults to false (fail-closed).
  productionAllowed?: boolean;
}

const ROUTES = {
  'straddle-setup': { title: 'Setup', advanceOn: ['ready', 'ready_with_warnings'], requiresAnyOf: [], editGate: [INTEGRATION_PLAN], sendsStraddleRequests: false, record: { file: 'straddle-setup.md', finished: 'complete' }, report: 'straddle-setup.md' },
  'straddle-plan': { title: 'Plan', advanceOn: ['draft'], requiresAnyOf: [], editGate: [INTEGRATION_PLAN], sendsStraddleRequests: false, record: { file: INTEGRATION_PLAN } },
  'straddle-integrate': { title: 'Integrate', advanceOn: ['complete'], requiresAnyOf: [INTEGRATION_PLAN], editGate: [INTEGRATION_PLAN], sendsStraddleRequests: true, record: { file: 'straddle-integration-report.md', finished: 'complete' }, report: 'straddle-integration-report.md' },
  'straddle-test': { title: 'Test', advanceOn: ['passed'], requiresAnyOf: [INTEGRATION_PLAN, MIGRATION_PLAN], editGate: [INTEGRATION_PLAN, MIGRATION_PLAN], sendsStraddleRequests: true, record: { file: 'straddle-test-evidence.md', finished: 'complete' }, report: 'straddle-test-evidence.md' },
  'straddle-get-started': { title: 'Get Started', advanceOn: ['routed', 'needs_input'], requiresAnyOf: [], editGate: [INTEGRATION_PLAN], sendsStraddleRequests: false },
  'straddle-migrate': { title: 'Migrate', advanceOn: ['migrated'], requiresAnyOf: [], editGate: [MIGRATION_PLAN], sendsStraddleRequests: false, record: { file: MIGRATION_REPORT, finished: 'migrated' }, report: MIGRATION_REPORT },
  'straddle-go-live': { title: 'Go Live', advanceOn: ['ready'], requiresAnyOf: [], editGate: [INTEGRATION_PLAN], sendsStraddleRequests: false, productionAllowed: true, record: { file: 'straddle-go-live-report.md', finished: 'ready' }, report: 'straddle-go-live-report.md' },
  'straddle-audit': { title: 'Audit', advanceOn: ['findings', 'clean'], requiresAnyOf: [], editGate: [], sendsStraddleRequests: false, productionAllowed: true, report: AUDIT_REPORT },
  'straddle-quickstart': { title: 'Quickstart', advanceOn: ['ready'], requiresAnyOf: [], editGate: [], sendsStraddleRequests: true },
} as const satisfies Record<string, SkillRoute>;

// Strict slug for published plugin skill directory names: never path separators, dots, whitespace, flags, or prototype keys.
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GENERIC_ADVANCE_ON = ['complete', 'completed', 'clean', 'findings', 'passed', 'ready', 'ready_with_warnings', 'routed', 'migrated', 'done', 'ok'] as const;

export type KnownSkillName = keyof typeof ROUTES;
export type SkillName = KnownSkillName | (string & {});
export const SKILLS: Record<KnownSkillName, SkillRoute> = ROUTES;

export function isKnownSkill(name: string): name is KnownSkillName {
  return Object.hasOwn(SKILLS, name);
}

export function isSkillId(name: string): boolean {
  return SKILL_ID.test(name) && name !== 'constructor' && name !== 'prototype' && name !== '__proto__';
}

const PRODUCTION_ALLOWED_EXTRA_SKILLS: ReadonlySet<string> = new Set([
  REVIEW_SKILL,
  ASK_SKILL,
  'straddle-upgrade',
  'straddle-investigate',
]);

export function isProductionAllowedSkill(skill: SkillName): boolean {
  if (isKnownSkill(skill)) return Boolean(SKILLS[skill].productionAllowed);
  return PRODUCTION_ALLOWED_EXTRA_SKILLS.has(skill);
}

export function isProductionAllowedProgram(name: ProgramName): boolean {
  if (name.startsWith('skill:')) return isProductionAllowedSkill(name.slice('skill:'.length) as SkillName);
  if (!Object.hasOwn(PROGRAMS, name)) return false;
  const program = PROGRAMS[name as keyof typeof PROGRAMS];
  return program.skills.length > 0 && program.skills.every((skill) => isProductionAllowedSkill(skill));
}

export function skillRoute(skill: SkillName): SkillRoute {
  if (isKnownSkill(skill)) return SKILLS[skill];
  return {
    title: skill,
    advanceOn: GENERIC_ADVANCE_ON,
    requiresAnyOf: [],
    editGate: [INTEGRATION_PLAN, MIGRATION_PLAN],
    sendsStraddleRequests: false,
  };
}

export interface Program {
  skills: readonly SkillName[];
  // Ask products, integration type, SDK and notification path up front.
  asksChoices: boolean;
  purpose: string;
}

export const PROGRAMS = {
  integration: { skills: ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'], asksChoices: true, purpose: 'Add Straddle Pay by Bank to this app in one agent session: set up, plan, build, test in Sandbox, and check Go Live readiness.' },
  setup: { skills: ['straddle-setup'], asksChoices: true, purpose: 'Check that this repo, your agent, the Straddle plugin, the CLI and your Sandbox configuration are ready.' },
  plan: { skills: ['straddle-plan'], asksChoices: true, purpose: 'Write or refresh straddle-integration-plan.md. No code changes and no Straddle writes.' },
  adopt: { skills: ['straddle-plan'], asksChoices: false, purpose: 'Inspect your existing Straddle integration and draft a reviewable baseline plan (straddle-integration-plan.md + straddle-plan-visual.html). No app code changes and no Straddle writes.' },
  add: { skills: ['straddle-plan', 'straddle-integrate', 'straddle-test'], asksChoices: false, purpose: 'Add one Straddle capability to your existing integration: draft and approve an additive plan, build it, test it in Sandbox, and run payment review.' },
  integrate: { skills: ['straddle-integrate'], asksChoices: false, purpose: 'Build the approved plan, then preview and run its approved Sandbox writes.' },
  test: { skills: ['straddle-test'], asksChoices: false, purpose: 'Verify the approved plan through your running app in Sandbox and write sanitized evidence, or try an optional payment outcome without changing that evidence.' },
  audit: { skills: ['straddle-audit'], asksChoices: false, purpose: 'Review your existing Straddle integration and report findings with file:line and confidence.' },
  migrate: { skills: ['straddle-migrate'], asksChoices: true, purpose: 'Add Straddle beside your current payment provider. Code only, and additive.' },
  'go-live': { skills: ['straddle-go-live'], asksChoices: false, purpose: 'Review Production readiness. No Production writes.' },
  'get-started': { skills: ['straddle-get-started'], asksChoices: true, purpose: 'Find the Straddle product, integration model, SDK and docs that fit this repo.' },
} as const satisfies Record<string, Program>;

export type ProgramName = keyof typeof PROGRAMS | `skill:${SkillName}`;

export function programFor(name: ProgramName): Program {
  if (!name.startsWith('skill:')) return PROGRAMS[name as keyof typeof PROGRAMS];
  const skill = name.slice('skill:'.length) as SkillName;
  return { skills: [skill], asksChoices: false, purpose: `Run the ${skill} skill directly.` };
}

// The steps a run of this program takes here: the integration program adds Migrate after Plan when the repository
// already uses another payment provider.
export function programSkills(name: ProgramName, providers: readonly string[]): SkillName[] {
  const skills = [...programFor(name).skills];
  if (name === 'integration' && providers.length) skills.splice(skills.indexOf('straddle-plan') + 1, 0, 'straddle-migrate');
  return skills;
}

export function stepTitles(skills: readonly SkillName[]): string {
  return skills.map((s) => skillRoute(s).title).join(' → ');
}

const ADD_RECORDS: Partial<Record<KnownSkillName, StepRecordSpec>> = {
  'straddle-plan': { file: ADD_PLAN },
  'straddle-integrate': { file: ADD_INTEGRATION_REPORT, finished: 'complete', planFile: ADD_PLAN },
  'straddle-test': { file: ADD_TEST_EVIDENCE, finished: 'complete', planFile: ADD_PLAN },
};

export function skillRecordFor(skill: SkillName, program?: ProgramName): StepRecordSpec | undefined {
  if (program === 'add' && isKnownSkill(skill)) return ADD_RECORDS[skill];
  return skillRoute(skill).record;
}

export function skillReportFor(skill: SkillName, program?: ProgramName): string | undefined {
  if (program === 'add' && isKnownSkill(skill)) {
    const record = ADD_RECORDS[skill];
    return record?.finished ? record.file : undefined;
  }
  return skillRoute(skill).report;
}

export function skillRequiresFor(skill: SkillName, program?: ProgramName): readonly string[] {
  if (program === 'add' && (skill === 'straddle-integrate' || skill === 'straddle-test')) return [ADD_PLAN];
  return skillRoute(skill).requiresAnyOf;
}

export function skillEditGateFor(skill: SkillName, program?: ProgramName): readonly string[] {
  if (program === 'adopt') return [];
  if (program === 'add') return skill === 'straddle-plan' ? [] : [ADD_PLAN];
  return skillRoute(skill).editGate;
}
