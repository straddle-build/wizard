import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { field, parseJson } from './json.ts';
import type { Receipt } from './receipt.ts';
import { withStateLock, readStateFile } from './state-files.ts';

export class ReceiptConflict extends Error {
  constructor(message = 'Another Wizard session changed the saved run. I left it untouched. Resume to see the latest choices.') {
    super(message);
  }
}

export function pidAlive(pid: number, updatedAt: unknown): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return field(error, 'code') === 'EPERM';
  }
  // A recycled PID cannot own a receipt that predates the process. Keep blocking if its age is unknown.
  if (pid === process.pid || typeof updatedAt !== 'string') return true;
  const age = (Date.now() - Date.parse(updatedAt)) / 1000;
  if (age > uptime() + 2) return false;
  if (!(age > 2)) return true;
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const query = `([DateTimeOffset][Diagnostics.Process]::GetProcessById(${pid}).StartTime).ToUnixTimeMilliseconds()`;
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', timeout: 10_000 });
    const started = result.status === 0 ? Number(result.stdout.trim()) : NaN;
    return !(started > Date.parse(updatedAt) + 2000);
  }
  const ps = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'etime='], { encoding: 'utf8', timeout: 1000, env: { LC_ALL: 'C' } });
  const elapsed = ps.status === 0 && /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(ps.stdout.trim());
  if (!elapsed) return true;
  const seconds = Number(elapsed[1] ?? 0) * 86400 + Number(elapsed[2] ?? 0) * 3600 + Number(elapsed[3]) * 60 + Number(elapsed[4]);
  return seconds + 2 >= age;
}

export function checkRunOwner(saved: unknown): void {
  const pid = field(saved, 'wizardPid');
  if (typeof pid !== 'number' || pid === process.pid) return;
  // 0.2.1 preserves unknown fields on resume but replaces wizardPid. Only a matching writer can detect stale saves.
  const revision = field(saved, 'writerRevision');
  if (field(saved, 'state') !== 'running' && typeof revision === 'string' && revision.startsWith(`${pid}:`)) return;
  if (pidAlive(pid, field(saved, 'updatedAt'))) {
    throw new ReceiptConflict(`Process ${pid} may still be using this run. Close the other Wizard before you resume or start fresh. If it’s another program, wait for it to exit and try again.`);
  }
}

export interface Handover {
  previous?: Receipt;
  prepare: (move: (source: string, destination: string) => void) => void;
  afterSave?: () => void;
}

export function publishReceipt(path: string, receipt: Receipt, next: Receipt & { writerRevision: string }, handover?: Handover): void {
  const dir = dirname(path);
  const expected = handover?.previous ?? receipt;
  const hasDir = lstatSync(dir, { throwIfNoEntry: false });
  if (expected.writerRevision === undefined) {
    if (!hasDir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (!hasDir) {
    throw new ReceiptConflict();
  }
  const lock = join(dir, 'run-lock');
  withStateLock(path, lock, () => {
    const raw = readStateFile(path);
    if (raw === undefined) {
      if (expected.writerRevision !== undefined || handover?.previous) throw new ReceiptConflict();
    } else {
      const disk = parseJson(raw);
      if (field(disk, 'runId') !== expected.runId || field(disk, 'updatedAt') !== expected.updatedAt
        || (field(disk, 'writerRevision') ?? null) !== expected.writerRevision) throw new ReceiptConflict();
      checkRunOwner(disk);
    }
    try {
      writeFileSync(join(dir, '.gitignore'), '*\n', { flag: 'wx' });
    } catch (error) {
      if (field(error, 'code') !== 'EEXIST') throw error;
    }
    const tmp = `${path}.${randomUUID()}.tmp`;
    const moved: { source: string; destination: string }[] = [];
    let backup: string | null = null;
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      handover?.prepare((source, destination) => {
        if (lstatSync(destination, { throwIfNoEntry: false })) throw new ReceiptConflict('A backup with this name already exists. I left it untouched.');
        renameSync(source, destination);
        moved.push({ source, destination });
      });
      if (handover?.previous && raw !== undefined) {
        const backupPath = `${path}.${expected.state}-${receipt.runId}`;
        writeFileSync(backupPath, raw, { flag: 'wx', mode: 0o600 });
        backup = backupPath;
      }
      renameSync(tmp, path);
    } catch (error) {
      for (const { source, destination } of moved.reverse()) renameSync(destination, source);
      if (backup) rmSync(backup, { force: true });
      throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
    receipt.updatedAt = next.updatedAt;
    receipt.writerRevision = next.writerRevision;
    handover?.afterSave?.();
  });
}
