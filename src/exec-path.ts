import { execFile, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';

export interface ExecPathOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
}

function envKey(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return Object.hasOwn(env, name) ? name : undefined;
  const target = name.toUpperCase();
  return Object.keys(env).find((key) => key.toUpperCase() === target);
}

function hasNodeModulesBin(dir: string, platform: NodeJS.Platform): boolean {
  const parts = dir.split(platform === 'win32' ? /[/\\]+/ : /\/+/).filter((s) => s !== '' && s !== '.');
  for (let i = 0; i < parts.length - 1; i++) {
    const first = platform === 'win32' ? parts[i]!.toLowerCase() : parts[i]!;
    const second = platform === 'win32' ? parts[i + 1]!.toLowerCase() : parts[i + 1]!;
    if (first === 'node_modules' && second === '.bin') return true;
  }
  return false;
}

function resolvePathEntry(rawEntry: string, cwd: string, platform: NodeJS.Platform): string | null {
  const unquoted = platform === 'win32' && rawEntry.startsWith('"') && rawEntry.endsWith('"') ? rawEntry.slice(1, -1) : rawEntry;
  if (!unquoted.trim()) return null;
  const paths = platform === 'win32' && !cwd.startsWith('/') ? win32 : posix;
  const entry = paths === posix && platform === 'win32' ? unquoted.replace(/\\/g, '/') : unquoted;
  const resolved = paths.resolve(cwd, entry);
  if (!paths.relative(cwd, resolved) || hasNodeModulesBin(resolved, platform)) return null;
  try {
    const real = realpathSync(resolved);
    if (!paths.relative(cwd, real) || hasNodeModulesBin(real, platform)) return null;
  } catch { /* PATH may contain directories that don't exist. */ }
  return resolved;
}

// Strips repo-local node_modules/.bin and CWD entries from PATH and disables Windows' implicit CWD exe lookup.
export function safeSubprocessEnv(env: NodeJS.ProcessEnv, opts: ExecPathOptions = {}): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? process.cwd();
  const out: NodeJS.ProcessEnv = { ...env };
  const delimiter = platform === 'win32' ? win32.delimiter : posix.delimiter;
  const clean = (value: string) => value.split(delimiter).map((entry) => resolvePathEntry(entry, cwd, platform)).filter(Boolean).join(delimiter);

  if (platform !== 'win32') {
    if (typeof out.PATH === 'string') out.PATH = clean(out.PATH);
    return out;
  }
  const pathKeys = Object.keys(out).filter((key) => key.toUpperCase() === 'PATH');
  if (pathKeys.length > 0) {
    const primary = pathKeys[0]!;
    const raw = out[primary];
    for (const duplicate of pathKeys.slice(1)) delete out[duplicate];
    if (typeof raw === 'string') out[primary] = clean(raw);
  }
  for (const key of Object.keys(out)) {
    if (key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH' && key !== 'NoDefaultCurrentDirectoryInExePath') {
      delete out[key];
    }
  }
  out.NoDefaultCurrentDirectoryInExePath = '1';
  return out;
}

function isPosixExecutable(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsCandidates(bin: string): string[] {
  const ext = win32.extname(bin).toLowerCase();
  if (ext) return ['.com', '.exe', '.cmd', '.bat'].includes(ext) ? [bin] : [];
  return [`${bin}.com`, `${bin}.exe`, `${bin}.cmd`, `${bin}.bat`];
}

export function resolveExecutable(bin: string, env: NodeJS.ProcessEnv, opts: ExecPathOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (bin.includes('/') || (platform === 'win32' && bin.includes('\\'))) return bin;
  const safe = safeSubprocessEnv(env, opts);
  const key = envKey(safe, 'PATH', platform);
  const rawPath = key ? (safe[key] ?? '') : '';
  const delimiter = platform === 'win32' ? win32.delimiter : posix.delimiter;
  const dirs = rawPath
    .split(delimiter)
    .map((entry) => (platform === 'win32' && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry))
    .filter(Boolean);

  if (platform !== 'win32') {
    for (const dir of dirs) {
      const candidate = posix.join(dir, bin);
      if (isPosixExecutable(candidate)) return candidate;
    }
    return null;
  }

  const candidates = windowsCandidates(bin);
  let shim: string | null = null;
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const byLower = new Map<string, string>();
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (!byLower.has(lower)) byLower.set(lower, entry);
    }
    for (const candidate of candidates) {
      const match = byLower.get(candidate.toLowerCase());
      if (!match) continue;
      try {
        const path = join(dir, match);
        if (!statSync(path).isFile()) continue;
        if (!/\.(cmd|bat)$/i.test(match)) return path;
        // Don't shadow a native executable that Wizard could already launch.
        shim ??= path;
        break;
      } catch {
        continue;
      }
    }
  }
  return shim;
}

function nodeShim(bin: string): string | null {
  try {
    if (!lstatSync(bin).isFile()) return null;
    const fd = openSync(bin, 'r');
    let script: string;
    try {
      const { size } = fstatSync(fd);
      if (size > 64 * 1024) return null;
      const buffer = Buffer.alloc(size);
      if (readSync(fd, buffer) !== size) return null;
      script = buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
    const target = /(?:^|&)[ \t]*@?(node(?:\.exe)?|"%~dp0[\\/]?node\.exe"|"%_prog%")[ \t]+"(%~dp0|%dp0%)[\\/]?([^"%\r\n]+\.[cm]?js)"[ \t]+%\*[ \t]*$/im.exec(script);
    if (!target) return null;
    if (target[1]!.toLowerCase() === '"%_prog%"' && !/^\s*set "_prog=node"\s*$/im.test(script)) return null;
    if (target[2]!.toLowerCase() === '%dp0%' && !/^\s*set dp0=%~dp0\s*$/im.test(script)) return null;
    const dir = realpathSync(dirname(bin));
    const entry = realpathSync(resolve(dir, target[3]!.replaceAll('\\', '/')));
    const path = relative(dir, entry);
    if (isAbsolute(path) || path.startsWith(`..${sep}`) || !/\.[cm]?js$/i.test(entry) || !statSync(entry).isFile()) return null;
    return entry;
  } catch {
    return null;
  }
}

function systemTool(name: string, env: NodeJS.ProcessEnv): string {
  return join(env[envKey(env, 'SystemRoot', 'win32') ?? 'SystemRoot'] || 'C:\\Windows', 'System32', name);
}

function batchArgument(arg: string): string {
  // Quote for the native argv parser, then escape both cmd's initial parse and the wrapper's %* expansion.
  const quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${quoted}"`.replace(/[()\[\]%!^"`<>&|;, *?\t]/g, '^^^$&');
}

const BATCH = /\.(cmd|bat)$/i;

// cmd.exe ends a command at a line break, so only a verified Node.js shim, which runs under Node directly, can take one.
export function acceptsMultilineArgs(bin: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32' || !BATCH.test(bin) || nodeShim(bin) !== null;
}

export function prepareCommand(bin: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  if (platform !== 'win32' || !BATCH.test(bin)) return { bin, args, options: { env } };
  if (/[\r\n\0"]/.test(bin) || args.some(arg => arg.includes('\0'))) throw new Error('Invalid Windows batch command.');
  const entry = nodeShim(bin);
  if (entry) return { bin: process.execPath, args: [entry, ...args], options: { env } };
  if (args.some(arg => /[\r\n]/.test(arg))) throw new Error('This Windows batch wrapper cannot accept a multiline argument. Use a native or Node.js client.');
  let line = `""${bin}" ${args.map(batchArgument).join(' ')}"`;
  // cmd expands %NAME% before interpreting carets. Substitute literal percent signs in that same pass.
  if (line.includes('%')) {
    env = { ...env, [envKey(env, 'WIZARD_PERCENT', platform) ?? 'WIZARD_PERCENT']: '%' };
    line = line.replaceAll('%', '%WIZARD_PERCENT%');
  }
  return {
    bin: systemTool('cmd.exe', env), args: ['/v:off', '/d', '/s', '/c', line],
    options: { env, windowsVerbatimArguments: true },
  };
}

export interface ProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export async function runProbe(
  bin: string, args: string[], env: NodeJS.ProcessEnv, timeout: number, cwd?: string, platform = process.platform, signal?: AbortSignal,
): Promise<ProbeResult> {
  let command;
  try {
    command = prepareCommand(bin, args, env, platform);
  } catch {
    return { status: null, stdout: '', stderr: '', timedOut: false };
  }
  if (signal?.aborted) return { status: null, stdout: '', stderr: '', timedOut: false };
  return new Promise(resolve => {
    let timedOut = false;
    const child = execFile(command.bin, command.args, {
      ...command.options, cwd, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const status = timedOut || signal?.aborted ? null : !error ? 0 : typeof error.code === 'number' ? error.code : null;
      // A timed-out process can leave plausible but incomplete JSON in its pipe.
      resolve(status === null
        ? { status, stdout: '', stderr: '', timedOut }
        : { status, stdout: stdout.trim(), stderr: stderr.trim(), timedOut: false });
    });
    const stop = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) terminateProcessTree(child.pid, 'SIGKILL', env, platform);
      // A wrapper can exit while its child still holds the output pipes open.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdin?.end();
  });
}

// Windows PowerShell 5.1 (and pwsh in Legacy mode) drops an empty native argument, doesn't escape quotes or a trailing
// backslash, and adds quotes only around whitespace it finds outside quotes. pwsh 7.3+ quotes correctly. When an argument
// needs it, pin Legacy and quote it ourselves. Inside quotes, "" is a literal quote to Node, Rust and Zig and two quotes to
// both PowerShells; \" counts as a quote to 5.1 but not to pwsh. Backslashes right before a quote still split them.
export function shellCommand(argv: string[], platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return argv.map(s => `'${s.replace(/'/g, `'\\''`)}'`).join(' ');
  const quote = (s: string) => `"${s.replace(/[`"$“”„]/g, '`$&').replaceAll('\r', '`r').replaceAll('\n', '`n')}"`;
  const native = (s: string) => `"${s.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`;
  const [bin, ...args] = argv;
  const mangled = (arg: string) => arg === '' || arg.includes('"') || (/\s/.test(arg) && arg.endsWith('\\'));
  const call = `& ${[bin!, ...args.map(arg => mangled(arg) ? native(arg) : arg)].map(quote).join(' ')}`;
  return args.some(mangled) ? `& { $PSNativeCommandArgumentPassing = 'Legacy'; ${call} }` : call;
}

export function terminateProcessTree(root: number, signal: NodeJS.Signals, source = process.env, platform: NodeJS.Platform = process.platform): void {
  const env = safeSubprocessEnv(source, { platform });
  const pids = [root];
  if (platform === 'win32') {
    const result = spawnSync(systemTool('taskkill.exe', env), ['/pid', String(root), '/T', '/F'], {
      env, stdio: 'ignore', windowsHide: true, timeout: 3000,
    });
    if (result.status === 0) return;
  } else {
    const ps = resolveExecutable('ps', env, { platform });
    if (ps) {
      const result = spawnSync(ps, ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', env, timeout: 3000 });
      const children = new Map<number, number[]>();
      for (const line of result.stdout?.trim().split('\n') ?? []) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (!pid || ppid === undefined) continue;
        const siblings = children.get(ppid);
        if (siblings) siblings.push(pid);
        else children.set(ppid, [pid]);
      }
      for (const pid of pids) {
        const descendants = children.get(pid);
        if (descendants) pids.push(...descendants);
        children.delete(pid);
      }
    }
  }
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}
