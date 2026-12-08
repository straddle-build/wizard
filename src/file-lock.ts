import { createRequire } from 'node:module';
import type * as SQLite from 'node:sqlite';

const require = createRequire(import.meta.url);

// The OS releases the SQLite writer lock when the process exits, even after a crash.
// Keep the shared lock inode in place for other processes already waiting on it.
export function withFileLock<T>(path: string, fn: () => T, mode: 'write' | 'publish' | 'read' = 'write'): T {
  const { DatabaseSync } = require('node:sqlite') as typeof SQLite;
  const db = new DatabaseSync(`${path}.sqlite`, { readOnly: mode === 'read' });
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    // A deferred read transaction doesn't acquire a shared lock until its first read.
    db.exec(mode === 'read' ? 'BEGIN; SELECT count(*) FROM sqlite_schema' : mode === 'publish' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    return fn();
  } finally {
    db.close();
  }
}
