import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

export interface ExecPathOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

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
  if (!unquoted.trim() || unquoted === '.' || unquoted === './' || (platform === 'win32' && unquoted === '.\\')) {
    return null;
  }
  if (platform !== 'win32') {
    return posix.isAbsolute(unquoted) ? posix.normalize(unquoted) : posix.resolve(cwd, unquoted);
  }
  if (/^[A-Za-z]:[/\\]/.test(unquoted) || unquoted.startsWith('\\\\') || unquoted.startsWith('//') || unquoted.includes('\\')) {
    return win32.normalize(unquoted);
  }
  if (unquoted.startsWith('/')) return posix.normalize(unquoted);
  if (cwd.startsWith('/')) return posix.resolve(cwd, unquoted.replace(/\\/g, '/'));
  return win32.resolve(cwd, unquoted);
}

function isUnsafePathEntry(rawEntry: string, cwd: string, platform: NodeJS.Platform): boolean {
  const resolved = resolvePathEntry(rawEntry, cwd, platform);
  if (resolved === null) return true;
  if (hasNodeModulesBin(resolved, platform)) return true;
  try {
    return hasNodeModulesBin(realpathSync(resolved), platform);
  } catch {
    return false;
  }
}

// Strips repo-local node_modules/.bin and CWD entries from PATH and disables Windows' implicit CWD exe lookup.
export function safeSubprocessEnv(env: NodeJS.ProcessEnv, opts: ExecPathOptions = {}): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? process.cwd();
  const out: NodeJS.ProcessEnv = { ...env };
  const delimiter = platform === 'win32' ? win32.delimiter : posix.delimiter;
  const clean = (value: string) => value.split(delimiter).filter((entry) => !isUnsafePathEntry(entry, cwd, platform)).join(delimiter);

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

function windowsCandidates(bin: string, env: NodeJS.ProcessEnv): string[] {
  const key = envKey(env, 'PATHEXT', 'win32');
  const raw = (key ? env[key] : undefined) || DEFAULT_PATHEXT;
  const exts = raw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
  const effective = exts.length ? exts : ['.COM', '.EXE', '.BAT', '.CMD'];
  const lowerBin = bin.toLowerCase();
  if (effective.some((ext) => lowerBin.endsWith(ext.toLowerCase()))) return [bin];
  return [...(win32.extname(bin) ? [bin] : []), ...effective.map((ext) => `${bin}${ext}`)];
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

  const candidates = windowsCandidates(bin, safe);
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
        if (!statSync(join(dir, match)).isFile()) continue;
        return /^[A-Za-z]:[/\\]/.test(dir) || dir.startsWith('\\\\') || dir.includes('\\') ? win32.join(dir, match) : join(dir, match);
      } catch {
        continue;
      }
    }
  }
  return null;
}
