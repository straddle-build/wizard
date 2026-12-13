import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { downloadRelease, listReleases, loadCachedRelease, loadLocalBundle, pickRelease, type Bundle } from './bundle.ts';
import { askCommand, BINARY, clientLogin, CLIENT_LABEL, HEADLESS_ASK_CLIENTS, LOGIN_ARGS, type ClientName } from './clients.ts';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { redact } from './log.ts';
import { ASK_SKILL } from './programs.ts';
import { sanitize } from './tui.ts';

export interface AskOptions {
  question: string;
  env: NodeJS.ProcessEnv;
  client?: ClientName;
  bundlePath?: string;
  yes?: boolean;
  confirmDownload?: () => Promise<boolean>;
  write: (chunk: string) => void;
}

export function hasAskSkill(bundle: Bundle): boolean {
  return Object.hasOwn(bundle.skills, ASK_SKILL);
}

const topics: readonly [RegExp, string][] = [
  [/polling|fifo/i, 'webhooks/overview/polling'],
  [/webhook|signature|event delivery/i, 'webhooks/overview/101'],
  [/hold|held|status|paid|fail|revers|return|dispute/i, 'guides/payments/statuses'],
  [/funding|settle|reconcil/i, 'guides/payments/funding'],
  [/payout|refund/i, 'guides/payments/payouts'],
  [/charge/i, 'guides/payments/charges'],
  [/paykey|bridge|bank account/i, 'guides/bridge/paykeys'],
  [/customer|identity|kyc|kyb/i, 'guides/identity/overview'],
  [/platform|embed|account scope/i, 'guides/embed/overview'],
  [/mcp/i, 'developer-tools/mcp/overview'],
  [/sdk/i, 'developer-tools/sdks'],
  [/api key|authenticat/i, 'api-reference/authentication'],
  [/error/i, 'api-reference/errors'],
  [/sandbox/i, 'guides/resources/sandbox-paybybank'],
  [/ach|payment/i, 'guides/payments/overview'],
];

function safeText(raw: string, key: string | undefined): string {
  const clean = sanitize(raw);
  return redact(key ? clean.replaceAll(key, '[redacted]') : clean);
}

async function withTemp<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const root = tmpdir();
  if (!isAbsolute(root)) throw new Error('Ask needs an absolute temporary directory.');
  const dir = mkdtempSync(join(root, 'straddle-ask-'));
  const clean = () => rmSync(dir, { recursive: true, force: true });
  process.once('exit', clean);
  try {
    return await run(dir);
  } finally {
    process.off('exit', clean);
    clean();
  }
}

function askEnv(source: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const env = safeSubprocessEnv(source, { cwd });
  for (const name of Object.keys(env)) {
    if (/^STRADDLE_|^(?:INIT_CWD|OLDPWD)$/i.test(name)) delete env[name];
  }
  env.PWD = cwd;
  return env;
}

async function invoke(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, write: AskOptions['write']) {
  const windows = process.platform === 'win32';
  const child = spawn(bin, args, { cwd, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let interrupted: number | undefined;
  const stop = () => {
    if (!child.pid) return;
    if (windows) {
      const taskkill = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], { cwd, env, stdio: 'ignore', windowsHide: true, timeout: 3000 });
      child.kill();
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  const onInt = () => { interrupted = 130; stop(); };
  const onTerm = () => { interrupted = 143; stop(); };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  process.once('exit', stop);
  const timeout = setTimeout(stop, timeoutMs);
  try {
    child.stdout.setEncoding('utf8').on('data', write);
    const code = await new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    return interrupted ?? code;
  } finally {
    clearTimeout(timeout);
    process.off('exit', stop);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

async function selectClient(opts: AskOptions, dir: string) {
  const env = askEnv(opts.env, dir);
  for (const client of opts.client ? [opts.client] : HEADLESS_ASK_CLIENTS) {
    const bin = resolveExecutable(BINARY[client], env, { cwd: dir });
    if (!bin) continue;
    let stdout = '';
    const code = await invoke(bin, LOGIN_ARGS[client], dir, env, 10_000, chunk => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    if (code === 130 || code === 143) return code;
    if (code === 0 && clientLogin(client, code, stdout) !== false) return { client, bin };
  }
  return null;
}

// Claude repeats the streamed answer in assistant and result records. Never forward raw events or tool inputs.
function claudeStream(emit: AskOptions['write']) {
  let pending = '';
  let format: 'json' | 'text' | undefined;
  let streamed = false;
  let answered = false;
  let failed = false;
  const event = (line: string) => {
    const record = parseJson(line);
    const type = field(record, 'type');
    if (type === 'stream_event') {
      const data = field(record, 'event');
      const delta = field(data, 'delta');
      if (field(data, 'type') !== 'content_block_delta' || field(delta, 'type') !== 'text_delta') return;
      const part = text(field(delta, 'text'));
      if (part) { streamed = answered = true; emit(part); }
    } else if (type === 'assistant') {
      const content = field(field(record, 'message'), 'content');
      if (!streamed && Array.isArray(content)) {
        for (const block of content) {
          const part = text(field(block, 'text'));
          if (field(block, 'type') === 'text' && part) { answered = true; emit(part); }
        }
      }
      streamed = false;
    } else if (type === 'result') {
      failed = field(record, 'is_error') === true;
      const result = text(field(record, 'result'));
      if (!failed && !answered && result) emit(result);
    }
  };
  return {
    write(chunk: string) {
      if (!format) {
        chunk = sanitize(chunk);
        if (chunk.trimStart()) format = chunk.trimStart().startsWith('{') ? 'json' : 'text';
      }
      if (format === 'text') return emit(chunk);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      if (pending.length > 1024 * 1024) {
        pending = '';
        failed = true;
      }
      for (const line of lines) event(line);
    },
    finish() {
      if (pending) event(pending);
      return !failed;
    },
  };
}

export async function runAsk(opts: AskOptions): Promise<number> {
  const { env, write } = opts;
  const question = safeText(opts.question, env.STRADDLE_API_KEY).trim();
  if (!question) return 2;
  const fallback = (reason: string) => {
    const path = topics.find(([pattern]) => pattern.test(question))?.[1] ?? 'guides/coreconcepts';
    write(`${reason}\nQuestion: ${question}\nhttps://docs.straddle.com/${path}\nhttps://docs.straddle.com/guides/overview\n`);
    return 1;
  };
  if (question.includes('[redacted]')) write('I removed sensitive data. Rotate any credentials you pasted.\n');
  let failure = 'Wizard could not start an agent in a temporary directory. Run `wizard doctor`.';
  try {
    const selected = await withTemp(dir => selectClient(opts, dir));
    if (typeof selected === 'number') return selected;
    if (!selected) {
      const name = opts.client ? CLIENT_LABEL[opts.client] : 'Claude Code, Codex or Cursor';
      return fallback(`No local agent is ready. Install and sign in to ${name}, then run \`wizard doctor\`.`);
    }
    const { client, bin } = selected;
    const label = CLIENT_LABEL[client];
    const path = opts.bundlePath ?? env.STRADDLE_WIZARD_BUNDLE;
    failure = 'Wizard could not load the Straddle plugin. Check your connection and run `wizard install`.';
    let check = path ? loadLocalBundle(path) : loadCachedRelease(env);
    if (!check.ok && !path) {
      if (/^(1|true|yes)$/i.test(env.STRADDLE_WIZARD_OFFLINE ?? '')) {
        return fallback('Wizard is offline and has no verified plugin. Reconnect and run `wizard install`.');
      }
      if (!opts.yes && !await opts.confirmDownload?.()) {
        return fallback('No verified plugin is available. Run `wizard install` or use `--yes` to download it.');
      }
      const release = pickRelease(await listReleases(env));
      if (typeof release === 'string') return fallback(failure);
      check = await downloadRelease(release, env);
    }
    if (!check.ok) return fallback(failure);
    if (!hasAskSkill(check.bundle)) return fallback('This plugin does not include straddle-ask. Run `wizard update` or choose a newer `--bundle`.');
    const pluginDir = check.bundle.path;
    failure = `${label} could not answer. Check your connection and sign-in, then run \`wizard doctor\`.`;
    return await withTemp(async configDir => {
      const workDir = join(configDir, 'work');
      mkdirSync(workDir, { mode: 0o700 });
      const command = askCommand({ client, question, pluginDir, workDir, configDir });
      let answered = false;
      let newline = false;
      const key = env.STRADDLE_API_KEY;
      const prefixes = ['sk_', 'pk_', 'rk_', 'whsec_', ...(key ? [key] : [])];
      let pending = '';
      const emit = (chunk: string) => {
        const value = pending + sanitize(chunk);
        const start = Math.max(value.lastIndexOf(' '), value.lastIndexOf('\n')) + 1;
        const tail = value.slice(start);
        // A model can split a credential anywhere, even between the "s" and "k" of its prefix.
        pending = tail && prefixes.some(prefix => tail.includes(prefix) || prefix.startsWith(tail)) ? tail : '';
        const part = safeText(pending ? value.slice(0, start) : value, key);
        if (!part) return;
        answered ||= Boolean(part.trim());
        newline = part.endsWith('\n');
        write(part);
      };
      const stream = client === 'claude' ? claudeStream(emit) : undefined;
      write(`Asking ${label} ...\n`);
      const code = await invoke(bin, command.args, workDir, askEnv(env, workDir), 120_000, stream?.write ?? emit);
      const valid = stream?.finish() ?? true;
      if (pending) emit('\n');
      if (answered && !newline) write('\n');
      if (code === 130 || code === 143) return code;
      return code === 0 && valid && answered ? 0 : fallback(failure);
    });
  } catch {
    return fallback(failure);
  }
}
