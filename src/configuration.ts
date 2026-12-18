import type { WizardEnvironment } from './programs.ts';
import { cliStore, detectSandboxConflicts, sandboxConflict, validSandboxKey, type SandboxConflict } from './sandbox.ts';

export interface StraddleConfiguration {
  key: 'present' | 'missing';
  liveKey: boolean;
  savedLogin: boolean;
  environment: string;
  // Each entry blocks every Straddle request by the skills that send them.
  errors: string[];
  conflicts?: SandboxConflict[];
}

function validProductionKey(key: string): boolean {
  return key.length <= 4096 && /^[\x21-\x7e]+$/.test(key) && !/^sk_test_/i.test(key);
}

export function straddleConfiguration(
  env: NodeJS.ProcessEnv,
  repo?: string,
  targetEnvironment: WizardEnvironment = 'sandbox',
): StraddleConfiguration {
  const errors: string[] = [];
  const rawKey = env.STRADDLE_API_KEY?.trim() ?? '';
  const key = rawKey ? 'present' : 'missing';
  const liveKey = /^sk_live_/i.test(rawKey);
  if (targetEnvironment === 'production') {
    const sandboxKey = /^sk_test_/i.test(rawKey);
    const savedLogin = key === 'missing' && !!repo && !!cliStore(repo, env, process.platform, 'production').present;
    if (key === 'missing') {
      if (!savedLogin) errors.push('STRADDLE_API_KEY is not set');
    } else if (sandboxKey) errors.push('STRADDLE_API_KEY is a Sandbox key. Use a Production key');
    else if (!validProductionKey(env.STRADDLE_API_KEY!)) errors.push('Use one Production key without spaces or line breaks');

    const declared = env.STRADDLE_ENVIRONMENT?.trim() || undefined;
    const baseUrl = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '') || undefined;
    let environment: string;
    if (baseUrl) {
      const production = baseUrl === 'https://production.straddle.com';
      const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(baseUrl);
      environment = production ? 'production (STRADDLE_BASE_URL)' : local ? `offline synthetic target ${baseUrl} (the skill checks its conditions)` : `${baseUrl} (STRADDLE_BASE_URL)`;
      if (!production && !local) errors.push(`STRADDLE_BASE_URL is ${baseUrl}, not the Production host`);
      if (declared && (declared === 'production') !== (production || local)) {
        environment = `conflicting: STRADDLE_ENVIRONMENT is ${declared}, STRADDLE_BASE_URL is ${baseUrl}`;
        errors.push(`STRADDLE_ENVIRONMENT (${declared}) and STRADDLE_BASE_URL (${baseUrl}) disagree`);
      }
    } else if (declared === 'production') {
      environment = 'production (STRADDLE_ENVIRONMENT)';
    } else if (declared) {
      environment = `${declared} (STRADDLE_ENVIRONMENT)`;
      errors.push(`STRADDLE_ENVIRONMENT is ${declared}, not production`);
    } else {
      environment = 'production (session, read-only)';
    }
    const conflicts = detectSandboxConflicts(env, {
      environment: 'production',
      savedLogin,
      allowLocalBaseUrl: true,
    });
    return { key, liveKey, savedLogin, environment, errors, ...(conflicts.length ? { conflicts } : {}) };
  }
  const savedCliPresent = key === 'missing' && !!repo && !sandboxConflict(env) && Boolean(cliStore(repo, env).present);
  if (savedCliPresent) {
    const conflicts = detectSandboxConflicts(env, { environment: 'sandbox', savedLogin: true });
    return {
      key,
      liveKey,
      savedLogin: true,
      environment: 'sandbox (saved Straddle CLI login, not verified)',
      errors,
      ...(conflicts.length ? { conflicts } : {}),
    };
  }
  if (key === 'missing') errors.push('STRADDLE_API_KEY is not set');
  else if (liveKey) errors.push('STRADDLE_API_KEY is a live key. Use a Sandbox key');
  else if (!validSandboxKey(env.STRADDLE_API_KEY!)) errors.push('Use one Sandbox key without spaces or line breaks');

  const declared = env.STRADDLE_ENVIRONMENT?.trim() || undefined;
  const baseUrl = env.STRADDLE_BASE_URL?.trim().replace(/\/+$/, '') || undefined;
  // The Straddle CLI and SDKs send requests to STRADDLE_BASE_URL when it is set, whatever STRADDLE_ENVIRONMENT says,
  // so the base URL is the target and a different declared environment is a conflict, never resolved toward Sandbox.
  let environment: string;
  if (baseUrl) {
    const sandbox = baseUrl === 'https://sandbox.straddle.com';
    const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(baseUrl);
    environment = sandbox ? 'sandbox (STRADDLE_BASE_URL)' : local ? `offline synthetic target ${baseUrl} (the skill checks its conditions)` : `${baseUrl} (STRADDLE_BASE_URL)`;
    if (!sandbox && !local) errors.push(`STRADDLE_BASE_URL is ${baseUrl}, not the Sandbox host`);
    if (declared && (declared === 'sandbox') !== (sandbox || local)) {
      environment = `conflicting: STRADDLE_ENVIRONMENT is ${declared}, STRADDLE_BASE_URL is ${baseUrl}`;
      errors.push(`STRADDLE_ENVIRONMENT (${declared}) and STRADDLE_BASE_URL (${baseUrl}) disagree`);
    }
  } else if (declared === 'sandbox') {
    environment = 'sandbox (STRADDLE_ENVIRONMENT)';
  } else if (declared) {
    environment = `${declared} (STRADDLE_ENVIRONMENT)`;
    errors.push(`STRADDLE_ENVIRONMENT is ${declared}, not sandbox`);
  } else {
    environment = 'not declared';
  }
  const ambiguousSource = !declared && !sandboxConflict(env);
  const hasSavedCli = key === 'present' && !!repo && (errors.length > 0 || ambiguousSource) && Boolean(cliStore(repo, env).present);
  const conflicts = detectSandboxConflicts(env, {
    environment: 'sandbox',
    savedLogin: hasSavedCli,
    allowLocalBaseUrl: key === 'present',
  });
  const sourceConflict = conflicts.find(c => c.kind === 'shell-cli-conflict');
  if (sourceConflict && !errors.length) errors.push(sourceConflict.detail);
  else if (!baseUrl && !declared) errors.push('no environment is declared (STRADDLE_ENVIRONMENT=sandbox)');
  return { key, liveKey, savedLogin: false, environment, errors, ...(conflicts.length ? { conflicts } : {}) };
}
