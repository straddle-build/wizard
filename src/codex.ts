// Live progress for Codex sessions. Codex has no status line command and no hook the Wizard installs, so the Wizard
// follows the session's rollout log for step entries and markers, and shows the checklist on a local page.
import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendEvents, newRollout, rolloutEvents, type Rollout } from './events.ts';
import { field, parseJson, text } from './json.ts';

const FIRST_LINE_CHUNK = 4096;
// session_meta can embed the entire base instructions and tool catalog. Keep
// malformed newline-free files bounded without truncating ordinary large catalogs.
const MAX_FIRST_LINE_BYTES = 16 * 1024 * 1024;

function rolloutFiles(dir: string): string[] {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => /(^|\/)rollout-[^/]*\.jsonl$/.test(f.replaceAll('\\', '/')))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function readFirstLine(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < MAX_FIRST_LINE_BYTES) {
      const buf = Buffer.allocUnsafe(Math.min(FIRST_LINE_CHUNK, MAX_FIRST_LINE_BYTES - total));
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n === 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(slice.subarray(0, nl));
        break;
      }
      chunks.push(slice);
      total += n;
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
  } finally {
    closeSync(fd);
  }
}

// The rollout of the session this Wizard started: the one named for `session` when it resumes one, otherwise the
// first session in `repo` that started at or after `since`, by its `session_meta` start time. Another Codex session
// in the same repo can still be writing its own rollout, so which file changed last says nothing.
export function findRollout(env: NodeJS.ProcessEnv, repo: string, since: number, session: string | null): string | null {
  try {
    const files = rolloutFiles(join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'sessions'));
    if (session) return files.find((f) => f.endsWith(`-${session}.jsonl`)) ?? null;
    const root = realpathSync(repo);
    let found: { file: string; started: number } | null = null;
    for (const file of files) {
      try {
        // A file written before `since` can't hold a session that started after it.
        if (statSync(file).mtimeMs < since) continue;
        const meta = parseJson(readFirstLine(file));
        const payload = field(meta, 'payload');
        const started = Date.parse(text(field(payload, 'timestamp')) ?? text(field(meta, 'timestamp')) ?? '');
        const cwd = text(field(payload, 'cwd'));
        if (field(meta, 'type') !== 'session_meta' || !(started >= since) || !cwd || !existsSync(cwd) || realpathSync(cwd) !== root) continue;
        if (!found || started < found.started) found = { file, started };
      } catch {
        continue;
      }
    }
    return found?.file ?? null;
  } catch {
    return null;
  }
}

export interface Follower { stop(): Rollout }

// Appends the session's events to `eventsFile` as Codex logs them, once a second and once more on stop.
export function followCodex(env: NodeJS.ProcessEnv, repo: string, eventsFile: string, since: number, session: string | null): Follower {
  const state = newRollout();
  let file: string | null = null;
  let offset = 0;
  let partial = '';
  const read = (flush = false) => {
    try {
      file ??= findRollout(env, repo, since, session);
      if (file) {
        const fd = openSync(file, 'r');
        try {
          const size = statSync(file).size;
          if (size > offset) {
            const chunk = Buffer.alloc(size - offset);
            offset += readSync(fd, chunk, 0, chunk.length, offset);
            const lines = (partial + chunk.toString('utf8')).split('\n');
            partial = lines.pop() ?? '';
            appendEvents(eventsFile, lines.flatMap((line) => rolloutEvents(state, line)));
          }
        } finally {
          closeSync(fd);
        }
      }
    } catch {
    }
    if (flush && partial.trim()) {
      const trailing = partial;
      partial = '';
      try {
        appendEvents(eventsFile, rolloutEvents(state, trailing));
      } catch {
      }
    }
  };
  const timer = setInterval(read, 1000);
  timer.unref();
  return { stop() { clearInterval(timer); read(true); return state; } };
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// A read-only page on 127.0.0.1 that shows `render()` and reloads itself every two seconds.
export async function checklistPage(render: () => string): Promise<{ url: string; close(): void } | null> {
  const server = createServer((_req, res) => {
    let content: string;
    try {
      content = render();
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Checklist temporarily unavailable.\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Straddle Wizard</title><pre style="font:15px/1.5 ui-monospace,monospace;margin:2rem">${escapeHtml(content)}</pre>`);
  });
  const { promise, resolve } = Promise.withResolvers<AddressInfo | null>();
  const onError = () => {
    try { server.close(); } catch {}
    resolve(null);
  };
  server.once('error', onError);
  server.once('listening', () => {
    server.off('error', onError);
    server.on('error', () => {});
    const address = server.address();
    if (!address || typeof address === 'string') {
      try { server.close(); } catch {}
      resolve(null);
      return;
    }
    resolve(address);
  });
  try {
    server.listen(0, '127.0.0.1');
  } catch {
    server.off('error', onError);
    try { server.close(); } catch {}
    resolve(null);
  }
  const bound = await promise;
  if (!bound) return null;
  return { url: `http://127.0.0.1:${bound.port}/`, close: () => { server.close(); server.closeAllConnections(); } };
}
