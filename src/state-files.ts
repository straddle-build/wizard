import { closeSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { openRegular } from './discovery.ts';
import { withFileLock } from './file-lock.ts';

export class StateFileError extends Error { }

// A project can be opened through a symlink. Only its private state tree must be link-free.
function checkParent(path: string): void {
  const parent = dirname(resolve(path));
  const parts = parent.split(sep);
  const start = parts.lastIndexOf('.straddle-wizard');
  let dir = start < 0 ? parent : parts.slice(0, start + 1).join(sep);
  for (let i = start; ; i++) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw new StateFileError(
      `${basename(dir)} is ${info.isSymbolicLink() ? 'a symlink, ' : ''}not a directory`);
    if (i < 0 || i + 1 === parts.length) return;
    dir = join(dir, parts[i + 1]!);
  }
}

function regular(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile()) throw new StateFileError(
    `${basename(path)} is ${info.isSymbolicLink() ? 'a symlink, ' : ''}not a regular file`);
  return true;
}

export function readStateFile(path: string): string | undefined {
  try {
    checkParent(path);
    if (!regular(path)) return undefined;
    const file = openRegular(path);
    if (!file) throw new StateFileError(`Cannot safely read ${basename(path)}`);
    try {
      return readFileSync(file.fd, 'utf8');
    } finally {
      closeSync(file.fd);
    }
  } catch (error) {
    if (error instanceof StateFileError) throw error;
    throw new StateFileError(`Cannot read ${basename(path)}`, { cause: error });
  }
}

function checkStateWrite(path: string, lock: string): void {
  checkParent(path);
  regular(path);
  for (const suffix of ['', '-journal', '-wal', '-shm']) regular(`${lock}.sqlite${suffix}`);
}

export function withStateLock<T>(path: string, lock: string, write: () => T): T {
  checkStateWrite(path, lock);
  const dir = dirname(path);
  const before = lstatSync(dir);
  return withFileLock(lock, () => {
    // The directory or a file can be replaced while SQLite waits for another writer.
    checkStateWrite(path, lock);
    const after = lstatSync(dir);
    if (before.dev !== after.dev || before.ino !== after.ino) throw new StateFileError('Wizard state directory changed');
    return write();
  });
}
