export const WIZARD_BIN = 'straddle-wizard';
export const DEFAULT_WIZARD_ARGV = [WIZARD_BIN] as const;
const wizardPackage = '@straddlecom/wizard@latest';
const commandToken = /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*|@[a-z0-9._-]+\/[a-z0-9._-]+(?:@[a-z0-9._-]+)?)$/;

export interface WizardCommandOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  moduleUrl?: string;
}

export function wizardCommandTokens({
  env = process.env, argv = process.argv, moduleUrl = import.meta.url,
}: WizardCommandOptions = {}): readonly string[] {
  const override = env.STRADDLE_WIZARD_COMMAND;
  if (override && override.length <= 128 && !/[^\x20-\x7e]|\.\.|sk_(?:live|test)_/i.test(override)) {
    const tokens = override.trim().split(/ +/);
    if (tokens.length <= 4 && tokens.every(token => commandToken.test(token))) return tokens;
  }

  const launchedFrom = (pattern: RegExp) => pattern.test(moduleUrl) || pattern.test(argv[1] ?? '');
  if (launchedFrom(/[\\/]_npx[\\/]/) ||
    (env.npm_command === 'exec' && /(?:^|[\\/])(?:npm|npx)(?:-cli\.js|\.cmd|\.exe|\.js)?$/i.test(env.npm_execpath ?? ''))) {
    return ['npx', wizardPackage];
  }
  if (launchedFrom(/[\\/]dlx[\\/]/) ||
    (env.npm_command === 'dlx' && env.npm_config_user_agent?.startsWith('pnpm/'))) {
    return ['pnpm', 'dlx', wizardPackage];
  }
  if (launchedFrom(/[\\/]bunx-/)) return ['bunx', wizardPackage];
  return DEFAULT_WIZARD_ARGV;
}

export function wizardCommandPrefix(opts?: WizardCommandOptions): string {
  return wizardCommandTokens(opts).join(' ');
}

export function wizardCmd(subcommand?: string, opts?: WizardCommandOptions): string {
  const prefix = wizardCommandPrefix(opts);
  return subcommand ? `${prefix} ${subcommand}` : prefix;
}

export function wizardArgv(args?: readonly string[], opts?: WizardCommandOptions): readonly string[] {
  const command = wizardCommandTokens(opts);
  return args?.length ? [...command, ...args] : command;
}
