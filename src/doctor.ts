import {
  API_MCP_URL,
  CLIENT_NAMES,
  DOCS_MCP_URL,
  MCP_CLIENT_LABEL,
  MCP_CLIENT_NAMES,
  MCP_ONLY_CLIENT_NAMES,
  PLUGIN_INSTALL_CLIENTS,
  detectAntigravityApp,
  inspectClient,
  inspectExtraMcpClient,
  isClientName,
  type ClientState,
  type ExtraMcpClientState,
  type McpClientName,
  type PluginState,
} from './clients.ts';
import { straddleConfiguration } from './configuration.ts';
import { runProbe, safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { bundledCli, type StraddleCli } from './straddle-cli.ts';
import type { DisplayStreamOutput } from './tui-app.ts';
import { renderScrollbackReport, type ScrollbackDocument } from './tui-scrollback.ts';
import type { BadgeTone } from './tui-theme.ts';
import { WIZARD_VERSION } from './version.ts';
import { wizardCommandPrefix } from './command.ts';
import { dashboardApiKeysGuidance } from './dashboard.ts';

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;
const MIN_NODE_REQUIREMENT = '>=22.18';
const CLI_DOCTOR_TIMEOUT_MS = 20_000;

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export type DoctorCliAuthState =
  | 'verified'
  | 'missing_credentials'
  | 'invalid_credentials'
  | 'wrong_environment'
  | 'offline'
  | 'blocked'
  | 'unavailable'
  | 'error';

export type DoctorMcpState = 'registered' | 'disabled' | 'missing' | 'foreign' | 'unverified';

export interface DoctorCapabilities {
  charges: string | null;
  payouts: string | null;
  embed: boolean | null;
  accountId: string | null;
}

export interface DoctorClient {
  name: McpClientName;
  label: string;
  installed: boolean;
  version: string | null;
  timedOut?: true;
  loggedIn?: boolean | null;
  plugin?: PluginState['state'];
  mcp: DoctorMcpState;
}

export interface DoctorReport {
  wizard: string;
  status: DoctorStatus;
  node: {
    status: DoctorStatus;
    version: string;
    required: string;
  };
  cli: {
    status: DoctorStatus;
    bundled: boolean;
    version: string | null;
    auth: DoctorCliAuthState;
    environmentConflict: boolean;
    capabilities: DoctorCapabilities | null;
  };
  clients: {
    status: DoctorStatus;
    installed: McpClientName[];
    mcpRegistered: McpClientName[];
    items: DoctorClient[];
  };
  hints: string[];
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  cli?: StraddleCli;
  environment?: 'sandbox' | 'production';
}

export interface RunDoctorCommandOptions extends DoctorOptions {
  json?: boolean;
  plain?: boolean;
  stdout?: Pick<NodeJS.WritableStream, 'write'> & DisplayStreamOutput;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function allowlistedToken(value: unknown, pattern: RegExp): string | null {
  const raw = text(value)?.trim();
  return raw && pattern.test(raw) ? raw : null;
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function checkNode(rawVersion: string, prefix: string): { node: DoctorReport['node']; hints: string[] } {
  const upgradeHint = `Upgrade Node.js to 22.18 or later and re-run \`${prefix} doctor\`.`;
  const cleaned = rawVersion.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(cleaned);
  if (!match) {
    return {
      node: { status: 'fail', version: 'unknown', required: MIN_NODE_REQUIREMENT },
      hints: [upgradeHint],
    };
  }
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const version = match[3] !== undefined ? `${major}.${minor}.${match[3]}` : `${major}.${minor}`;
  const supported = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    node: { status: supported ? 'ok' : 'fail', version, required: MIN_NODE_REQUIREMENT },
    hints: supported ? [] : [upgradeHint],
  };
}

function officialEnvironmentName(origin: unknown): 'sandbox' | 'production' | null {
  const value = text(origin)?.trim();
  if (value === 'https://sandbox.straddle.com') return 'sandbox';
  if (value === 'https://production.straddle.com') return 'production';
  return null;
}

function parseCapabilities(raw: unknown): DoctorCapabilities | null {
  if (!isPlainObject(raw)) return null;
  const embed = field(raw, 'embed');
  return {
    charges: allowlistedToken(field(raw, 'charges'), /^[a-z0-9_-]{1,32}$/i),
    payouts: allowlistedToken(field(raw, 'payouts'), /^[a-z0-9_-]{1,32}$/i),
    embed: typeof embed === 'boolean' ? embed : null,
    accountId: allowlistedToken(field(raw, 'account_id'), /^[A-Za-z0-9_-]{1,64}$/),
  };
}

function missingKeyHint(target: 'sandbox' | 'production' | 'selected') {
  const environment = target === 'production' ? 'production' : 'sandbox';
  const action = environment === 'production' ? 'Pipe a Production key' : 'Run `straddle auth login`, pipe a Sandbox key';
  return `${action} to \`straddle auth set-token --stdin\`, or set \`STRADDLE_API_KEY\` and \`STRADDLE_ENVIRONMENT=${environment}\` in your shell. Dashboard API keys: ${dashboardApiKeysGuidance(environment)}`;
}

async function checkCli(
  cli: StraddleCli,
  env: NodeJS.ProcessEnv,
  prefix: string,
  environment?: 'sandbox' | 'production',
): Promise<{ cli: DoctorReport['cli']; hints: string[] }> {
  const effectiveEnv: NodeJS.ProcessEnv = environment ? { ...env } : env;
  if (environment) {
    for (const key of Object.keys(effectiveEnv)) {
      if (/^STRADDLE_ENVIRONMENT$/i.test(key)) delete effectiveEnv[key];
    }
    effectiveEnv.STRADDLE_ENVIRONMENT = environment;
  }
  const declared = effectiveEnv.STRADDLE_ENVIRONMENT?.trim().toLowerCase();
  const shellTarget = officialEnvironmentName(effectiveEnv.STRADDLE_BASE_URL)
    ?? (declared === 'production' || declared === 'sandbox' ? declared : 'selected');
  const shellConfig = straddleConfiguration(effectiveEnv);
  if (cli.kind === 'missing') {
    const hints = [
      'Reinstall @straddlecom/wizard with `--include=optional` (and without `--omit=optional`) to restore the bundled Straddle CLI.',
    ];
    if (shellConfig.key === 'missing') {
      hints.push(missingKeyHint(shellTarget));
    }
    return {
      cli: { status: 'fail', bundled: false, version: null, auth: 'unavailable', environmentConflict: false, capabilities: null },
      hints,
    };
  }

  const run = await runProbe(cli.path, ['doctor', '--verify-auth', '--json'], safeSubprocessEnv(effectiveEnv), CLI_DOCTOR_TIMEOUT_MS);
  const { stdout, stderr, timedOut } = run;
  const envelope = parseJson(stdout);
  if (!isPlainObject(envelope)) {
    const unsupported = /unknown flag:\s*--verify-auth/i.test(`${stderr}\n${stdout}`);
    const hint = unsupported
      ? 'Upgrade @straddlecom/wizard so the bundled @straddlecom/cli is 1.2.0 or later.'
      : timedOut
        ? `The bundled Straddle CLI health probe timed out. Check network connectivity and re-run \`${prefix} doctor\`.`
        : 'Run `straddle doctor --verify-auth --json` to inspect the CLI failure, or reinstall with `--include=optional`.';
    return {
      cli: {
        status: 'fail',
        bundled: true,
        version: allowlistedToken(cli.version, /^[0-9A-Za-z._+-]{1,32}$/) ?? null,
        auth: 'unavailable',
        environmentConflict: false,
        capabilities: null,
      },
      hints: [hint],
    };
  }

  const version = allowlistedToken(field(envelope, 'version'), /^[0-9A-Za-z._+-]{1,32}$/)
    ?? allowlistedToken(cli.version, /^[0-9A-Za-z._+-]{1,32}$/)
    ?? null;
  const configLower = (text(field(envelope, 'config')) ?? '').toLowerCase();
  const apiLower = (text(field(envelope, 'api')) ?? '').toLowerCase();
  const verifyMode = text(field(envelope, 'verify_mode')) ?? '';
  const rawAuth = text(field(envelope, 'auth'));
  const authConfigured = rawAuth === 'configured'
    ? true
    : rawAuth === 'not configured'
      ? false
      : shellConfig.key === 'present';

  const rawConflict = field(envelope, 'environment_conflict');
  const environmentConflict = isPlainObject(rawConflict);
  const rawRuntime = field(envelope, 'runtime_context');
  const runtimeError = isPlainObject(rawRuntime) && Boolean(text(field(rawRuntime, 'error'))?.trim());
  const configError = configLower.startsWith('error');
  const apiConfigError = apiLower.startsWith('not configured') || apiLower.startsWith('client init error');

  const rawVerification = field(envelope, 'auth_verification');
  const verificationStatus = isPlainObject(rawVerification) ? text(field(rawVerification, 'status')) : undefined;
  const keyEnv = isPlainObject(rawVerification) ? officialEnvironmentName(field(rawVerification, 'key_origin')) : null;
  const targetEnv = (isPlainObject(rawVerification) ? officialEnvironmentName(field(rawVerification, 'origin')) : null)
    ?? officialEnvironmentName(field(rawRuntime, 'environment'))
    ?? officialEnvironmentName(field(envelope, 'base_url'))
    ?? shellTarget;
  const capabilities = parseCapabilities(field(envelope, 'capabilities'));
  const hints: string[] = [];
  if (configError) {
    hints.push('Fix or recreate the Straddle CLI configuration file reported by `straddle doctor`.');
  }
  if (environmentConflict) {
    hints.push('Unset `STRADDLE_BASE_URL` or align it with `STRADDLE_ENVIRONMENT`.');
  }
  if (runtimeError) {
    hints.push('Fix the Straddle CLI runtime context configuration (`straddle agent-context`).');
  }
  if (apiConfigError) {
    hints.push('Set `STRADDLE_ENVIRONMENT=sandbox` or configure `base_url` in the Straddle CLI config.');
  }

  let auth: DoctorCliAuthState;
  if (apiLower.startsWith('unreachable')) {
    auth = 'offline';
    hints.push('Straddle API is unreachable (offline). Check network connectivity, DNS, proxy settings, and `STRADDLE_BASE_URL`.');
    if (!authConfigured) {
      hints.push(missingKeyHint(targetEnv));
    }
  } else if (apiLower.startsWith('blocked by')) {
    auth = 'blocked';
    hints.push('A network interstitial blocked the Straddle API probe. Try another network or wait for IP rate limits to clear.');
  } else if (!authConfigured) {
    auth = 'missing_credentials';
    hints.push(missingKeyHint(targetEnv));
  } else if (verificationStatus === 'valid') {
    auth = 'verified';
  } else if (verificationStatus === 'wrong_environment') {
    auth = 'wrong_environment';
    hints.push(
      keyEnv
        ? `The configured key authenticates against ${keyEnv}. Run \`straddle auth status --agent\` and set \`STRADDLE_ENVIRONMENT=${keyEnv}\`, or use a key for the selected environment (${dashboardApiKeysGuidance(targetEnv)}).`
        : `The configured key belongs to the other Straddle environment. Run \`straddle auth status --agent\` and align \`STRADDLE_ENVIRONMENT\` with your key, or check Dashboard API keys: ${dashboardApiKeysGuidance(targetEnv)}`,
    );
  } else if (verificationStatus === 'invalid') {
    auth = 'invalid_credentials';
    hints.push(
      `Straddle rejected the configured key. Run \`straddle auth status --agent\`, then export a replacement \`STRADDLE_API_KEY\` or unset it and pipe a new key to \`straddle auth set-token --stdin\`. Dashboard API keys: ${dashboardApiKeysGuidance(targetEnv)}`,
    );
  } else {
    auth = 'error';
    hints.push(`Credential verification failed. Check Straddle API connectivity and configuration, then re-run \`${prefix} doctor\`.`);
  }

  const hasFailure = auth !== 'verified' || configError || environmentConflict || runtimeError || apiConfigError || run.status !== 0;
  const hasVerifyModeWarning = !hasFailure && verifyMode.startsWith('INFO ACTIVE');
  if (hasVerifyModeWarning) {
    hints.push('`STRADDLE_VERIFY` is active in this shell; unset it for normal live CLI operations.');
  }
  if (run.status !== 0 && !hints.length) {
    hints.push('Run `straddle doctor --verify-auth --json` to inspect the non-zero CLI exit.');
  }

  return {
    cli: {
      status: hasFailure ? 'fail' : hasVerifyModeWarning ? 'warn' : 'ok',
      bundled: true,
      version,
      auth,
      environmentConflict,
      capabilities,
    },
    hints,
  };
}

function classifyAgentMcp(state: ClientState): DoctorMcpState {
  if (state.name !== 'cursor' && state.name !== 'opencode' && state.version === null) {
    return state.timedOut ? 'unverified' : 'missing';
  }
  if (state.mcpServers.state === 'unverified') return 'unverified';
  const api = state.mcpServers.servers['straddle-api'];
  const docs = state.mcpServers.servers['straddle-docs'];
  if (api.state === 'foreign' || docs.state === 'foreign') return 'foreign';
  if (state.name === 'cursor') return api.state === 'owned' ? 'registered' : 'missing';
  if (state.name === 'codex' && api.state === 'owned') {
    return state.apiMcp.includes('is disabled') ? 'disabled' : 'registered';
  }
  if (state.plugin.state === 'installed' || api.state === 'owned') return 'registered';
  if (state.plugin.state === 'disabled') return 'disabled';
  return 'missing';
}

function classifyExtraMcp(state: ExtraMcpClientState): DoctorMcpState {
  if (state.mcpServers.state === 'unverified') return 'unverified';
  const api = state.mcpServers.servers['straddle-api'];
  const docs = state.mcpServers.servers['straddle-docs'];
  if (api.state === 'foreign' || docs.state === 'foreign') return 'foreign';
  if (api.state === 'owned') return 'registered';
  return 'missing';
}

async function checkClients(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  prefix: string,
): Promise<{ clients: DoctorReport['clients']; hints: string[] }> {
  const items = await Promise.all([
    ...CLIENT_NAMES.map(async (name): Promise<DoctorClient> => {
      const state = await inspectClient(name, env, null, platform, { diagnostic: true });
      return {
        name: state.name,
        label: state.label,
        installed: state.version !== null,
        version: state.version,
        timedOut: state.timedOut,
        loggedIn: state.loggedIn,
        plugin: state.plugin.state,
        mcp: classifyAgentMcp(state),
      };
    }),
    ...MCP_ONLY_CLIENT_NAMES.map(async (name): Promise<DoctorClient> => {
      const state = await inspectExtraMcpClient(name, env, platform, { diagnostic: true });
      return {
        name: state.name,
        label: state.label,
        installed: state.version !== null,
        version: state.version,
        timedOut: state.timedOut,
        mcp: classifyExtraMcp(state),
      };
    }),
  ]);

  const installed = items.filter((item) => item.installed).map((item) => item.name);
  const mcpRegistered = items.filter((item) => item.mcp === 'registered').map((item) => item.name);
  const hints: string[] = [];
  let hasFail = false;
  let hasWarn = false;

  for (const item of items) {
    const fileConfig = item.name === 'cursor' || item.name === 'opencode' || !isClientName(item.name)
      || (item.name === 'claude' && item.installed);
    if (item.timedOut) {
      hasWarn = true;
      hints.push(`A check for ${item.label} timed out. Verify the agent responds and run doctor again.`);
    }
    if (item.mcp === 'foreign') {
      hasFail = true;
      hints.push(`Fix the non-Straddle MCP entry in ${item.label} so straddle-api points to ${API_MCP_URL} and straddle-docs to ${DOCS_MCP_URL}.`);
    } else if (item.mcp === 'unverified' && (!item.timedOut || fileConfig)) {
      hasFail = true;
      hints.push(`Fix the unreadable or invalid MCP configuration in ${item.label}.`);
    } else if (item.mcp === 'disabled') {
      hasWarn = true;
      if (item.plugin !== 'disabled') {
        hints.push(`Enable the disabled Straddle MCP server in ${item.label}.`);
      }
    }
    if (item.installed && item.loggedIn === false) {
      hasWarn = true;
      hints.push(`Sign in to ${item.label} before running automated Wizard sessions.`);
    }
    if (item.installed && item.name !== 'omp' && item.loggedIn === null) {
      hasWarn = true;
      hints.push(`Could not verify sign-in for ${item.label}. Check the agent before launching it.`);
    }
    if (item.installed && item.plugin === 'disabled') {
      hasWarn = true;
      const install = isClientName(item.name) && PLUGIN_INSTALL_CLIENTS.includes(item.name) ? ` or run \`${prefix} install --client ${item.name}\`` : '';
      hints.push(`Enable the Straddle plugin in ${item.label}${install}.`);
    }
  }

  if (!installed.includes('antigravity') && detectAntigravityApp(env, platform).detected) {
    hints.push(`Google Antigravity app detected. Use \`${prefix} integration --mode manual\` to paste a handoff, or install Google Antigravity CLI (\`agy\`) to launch it from Wizard.`);
  }
  if (installed.length === 0 && !items.some(item => item.timedOut)) {
    hasWarn = true;
    hints.push(`Install a supported client (${MCP_CLIENT_NAMES.map(name => MCP_CLIENT_LABEL[name]).join(', ')}) or add its CLI to PATH.`);
  }
  if (mcpRegistered.length === 0 && !hasFail) {
    hasWarn = true;
    const firstInstalled = items.find((item) => item.installed);
    if (firstInstalled) {
      const isAgent = isClientName(firstInstalled.name) && PLUGIN_INSTALL_CLIENTS.includes(firstInstalled.name);
      if (firstInstalled.name === 'pi') hints.push('Pi has no native MCP configuration. Use the bundled `straddle` CLI or a Pi MCP extension.');
      else if (firstInstalled.name === 'omp') hints.push('Wizard loads both MCP servers for each OMP session with --plugin-dir.');
      else hints.push(
        isAgent
          ? `Run \`${prefix} install --client ${firstInstalled.name}\` or \`${prefix} mcp add --client ${firstInstalled.name}\` to register Straddle MCP.`
          : `Run \`${prefix} mcp add --client ${firstInstalled.name}\` to register Straddle MCP.`,
      );
    } else {
      hints.push(`Run \`${prefix} mcp add --client <${MCP_CLIENT_NAMES.join('|')}>\` to register Straddle MCP.`);
    }
  }

  return {
    clients: {
      status: hasFail ? 'fail' : hasWarn ? 'warn' : 'ok',
      installed,
      mcpRegistered,
      items,
    },
    hints,
  };
}

function worstStatus(statuses: readonly DoctorStatus[]): DoctorStatus {
  if (statuses.includes('fail')) return 'fail';
  if (statuses.includes('warn')) return 'warn';
  return 'ok';
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const prefix = wizardCommandPrefix({ env });
  const nodeResult = checkNode(options.nodeVersion ?? process.versions.node, prefix);
  const [cliResult, clientsResult] = await Promise.all([
    checkCli(options.cli ?? bundledCli(), env, prefix, options.environment), checkClients(env, platform, prefix),
  ]);
  const status = worstStatus([nodeResult.node.status, cliResult.cli.status, clientsResult.clients.status]);
  return {
    wizard: WIZARD_VERSION,
    status,
    node: nodeResult.node,
    cli: cliResult.cli,
    clients: clientsResult.clients,
    hints: dedupe([...nodeResult.hints, ...cliResult.hints, ...clientsResult.hints]),
  };
}

function badge(status: DoctorStatus): string {
  if (status === 'ok') return 'OK  ';
  if (status === 'warn') return 'WARN';
  return 'FAIL';
}

const AUTH_LABEL: Record<DoctorCliAuthState, string> = {
  verified: 'verified',
  missing_credentials: 'missing credentials',
  invalid_credentials: 'invalid credentials',
  wrong_environment: 'wrong environment',
  offline: 'offline (API unreachable)',
  blocked: 'blocked by interstitial',
  unavailable: 'CLI unavailable',
  error: 'verification error',
};

const nodeText = ({ version, required }: DoctorReport['node']) => `${version} (required ${required})`;

function cliText(cli: DoctorReport['cli']): string {
  const version = cli.bundled ? `straddle ${cli.version ?? 'unknown'}` : 'not installed';
  return `${version}; auth: ${AUTH_LABEL[cli.auth]}${cli.environmentConflict ? ', environment conflict' : ''}`;
}

const capabilitiesText = ({ charges, payouts, embed, accountId }: DoctorCapabilities) =>
  `charges=${charges ?? 'unknown'} payouts=${payouts ?? 'unknown'} embed=${embed ?? 'unknown'}${accountId ? ` account=${accountId}` : ''}`;

const clientsText = ({ installed, mcpRegistered }: DoctorReport['clients']) =>
  `installed: ${installed.join(', ') || 'none'}; MCP registered: ${mcpRegistered.join(', ') || 'none'}`;

function installText(client: DoctorClient): string {
  if (client.installed) return `installed (${client.version ?? 'unknown'})`;
  return client.timedOut ? 'version check timed out' : 'not installed';
}

function signInText({ installed, loggedIn }: DoctorClient): string {
  if (!installed || loggedIn === undefined || loggedIn === null) return '';
  return loggedIn ? 'signed in' : 'not signed in';
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `Straddle Wizard Doctor (${report.wizard})`,
    `Overall: ${report.status.toUpperCase()}`,
    '',
    `  [${badge(report.node.status)}] Node.js       ${nodeText(report.node)}`,
    `  [${badge(report.cli.status)}] Straddle CLI  ${cliText(report.cli)}`,
  ];

  if (report.cli.capabilities) lines.push(`         Capabilities  ${capabilitiesText(report.cli.capabilities)}`);

  lines.push(
    `  [${badge(report.clients.status)}] Clients       ${clientsText(report.clients)}`,
    '',
    'Clients & MCP:',
  );

  for (const item of report.clients.items) {
    const state = [installText(item), signInText(item)].filter(Boolean).join(', ');
    lines.push(`  ${item.label.padEnd(20)} ${state}; MCP ${item.mcp}`);
  }

  if (report.hints.length > 0) {
    lines.push('', 'Remediation:');
    for (const hint of report.hints) {
      lines.push(`  - ${hint}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

const STATUS_TONE: Record<DoctorStatus, BadgeTone> = { ok: 'success', warn: 'warning', fail: 'danger' };

export function doctorScrollbackDocument(report: DoctorReport): ScrollbackDocument {
  const { node, cli, clients } = report;
  return {
    title: 'Straddle Wizard Doctor',
    subtitle: report.wizard,
    status: { tone: STATUS_TONE[report.status], label: report.status.toUpperCase() },
    sections: [
      {
        kind: 'key-values',
        rows: [
          ['Node.js', nodeText(node), STATUS_TONE[node.status]],
          ['Straddle CLI', cliText(cli), STATUS_TONE[cli.status]],
          ...(cli.capabilities ? [['Capabilities', capabilitiesText(cli.capabilities)] as const] : []),
          ['Clients', clientsText(clients), STATUS_TONE[clients.status]],
        ],
      },
      {
        kind: 'table',
        heading: 'Clients & MCP',
        headers: ['Client', 'Status', 'Sign-in', 'MCP'],
        rows: clients.items.map(item => [item.label, installText(item), signInText(item) || '-', item.mcp]),
      },
      { kind: 'bullets', heading: 'Remediation', items: report.hints, tone: STATUS_TONE[report.status] },
    ],
  };
}

export async function runDoctorCommand(options: RunDoctorCommandOptions = {}): Promise<number> {
  const report = await runDoctor(options);
  const output = options.stdout ?? process.stdout;
  output.write(options.json ? `${JSON.stringify(report, null, 2)}\n`
    : await renderScrollbackReport(doctorScrollbackDocument(report), { output, env: options.env, plain: options.plain }) ?? formatDoctorReport(report));
  return report.status === 'fail' ? 1 : 0;
}
