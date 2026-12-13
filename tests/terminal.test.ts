import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { resolveExecutable } from '../src/exec-path.ts';

const SCRIPT = process.platform === 'linux'
  ? resolveExecutable('script', process.env) ?? resolveExecutable('script', { PATH: '/usr/bin:/bin' })
  : null;
const TERMINAL_URL = new URL('../src/terminal.ts', import.meta.url).href;
const pty = { skip: !SCRIPT, timeout: 5000 };

function runInPty(code: string): string {
  return execFileSync(SCRIPT!, ['-qec', '"$NODE_BIN" --input-type=module -e "$PROBE_CODE"', '/dev/null'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 4000,
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      NODE_BIN: process.execPath,
      PROBE_CODE: code,
    },
  });
}

function parseResult<T>(output: string): T {
  const match = output.match(/RESULT:(\{[^\r\n]+\})/);
  assert.ok(match?.[1], `missing RESULT line in PTY output: ${JSON.stringify(output)}`);
  return JSON.parse(match[1]) as T;
}

test('spawnInteractive restores stty mode, visible cursor and paste mode after dirty child exit or signal', pty, () => {
  const out = runInPty(`
    import { execFileSync } from 'node:child_process';
    import { once } from 'node:events';
    import { spawnInteractive } from ${JSON.stringify(TERMINAL_URL)};
    const stty = () => execFileSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    const before = stty();
    const listeners = process.listenerCount('exit');

    const dirtyExit = spawnInteractive('/bin/sh', ['-c', 'stty raw; printf "\\\\033[?25l\\\\033[?2004hCHILD_EXIT:%s\\\\n" "$(stty -g)"; exit 1'], process.cwd(), process.env);
    const [exitCode, exitSignal] = await once(dirtyExit, 'exit');
    const afterExit = stty();
    const listenersAfterExit = process.listenerCount('exit');
    process.stdout.write('AFTER_EXIT\\n');

    const dirtySig = spawnInteractive('/bin/sh', ['-c', 'stty raw; printf "\\\\033[?25l\\\\033[?2004hCHILD_SIG:%s\\\\n" "$(stty -g)"; kill -TERM $$'], process.cwd(), process.env);
    const [sigCode, sigSignal] = await once(dirtySig, 'exit');
    const afterSig = stty();
    const listenersAfterSig = process.listenerCount('exit');
    process.stdout.write('AFTER_SIG\\n');

    console.log('RESULT:' + JSON.stringify({
      before, exitCode, exitSignal, afterExit, listenersAfterExit: listenersAfterExit - listeners,
      sigCode, sigSignal, afterSig, listenersAfterSig: listenersAfterSig - listeners,
    }));
  `);

  const result = parseResult<{
    before: string;
    exitCode: number | null;
    exitSignal: string | null;
    afterExit: string;
    listenersAfterExit: number;
    sigCode: number | null;
    sigSignal: string | null;
    afterSig: string;
    listenersAfterSig: number;
  }>(out);

  assert.ok(result.before.length > 0);
  const childExitMode = out.match(/CHILD_EXIT:([^\r\n]+)/)?.[1];
  const childSigMode = out.match(/CHILD_SIG:([^\r\n]+)/)?.[1];
  assert.ok(childExitMode && childExitMode !== result.before, 'child did not alter stty mode before exit');
  assert.ok(childSigMode && childSigMode !== result.before, 'child did not alter stty mode before signal');

  assert.equal(result.exitCode, 1);
  assert.equal(result.exitSignal, null);
  assert.equal(result.afterExit, result.before);
  assert.equal(result.listenersAfterExit, 0);

  assert.equal(result.sigCode, null);
  assert.equal(result.sigSignal, 'SIGTERM');
  assert.equal(result.afterSig, result.before);
  assert.equal(result.listenersAfterSig, 0);

  const afterExitAt = out.indexOf('AFTER_EXIT');
  const afterSigAt = out.indexOf('AFTER_SIG');
  assert.ok(afterExitAt > 0 && afterSigAt > afterExitAt);

  for (const segment of [out.slice(0, afterExitAt), out.slice(afterExitAt, afterSigAt)]) {
    assert.ok(segment.includes('\x1b[?25l'), 'child did not hide cursor');
    assert.ok(segment.includes('\x1b[?2004h'), 'child did not enable bracketed paste');
    assert.ok(segment.lastIndexOf('\x1b[?25h') > segment.lastIndexOf('\x1b[?25l'), 'cursor was not shown after child exit');
    assert.ok(segment.lastIndexOf('\x1b[?2004l') > segment.lastIndexOf('\x1b[?2004h'), 'bracketed paste was not disabled after child exit');
  }
});

test('spawnInteractive preserves terminal state and exit listeners when a child fails to start', pty, () => {
  const out = runInPty(`
    import { execFileSync } from 'node:child_process';
    import { once } from 'node:events';
    import { spawnInteractive } from ${JSON.stringify(TERMINAL_URL)};
    const stty = () => execFileSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    const before = stty();
    const listeners = process.listenerCount('exit');
    const child = spawnInteractive('/nonexistent/wizard-missing-bin', [], process.cwd(), process.env);
    const [err] = await once(child, 'error');
    const after = stty();
    const listenersAfter = process.listenerCount('exit');
    console.log('RESULT:' + JSON.stringify({
      before, after, pid: child.pid ?? null, code: err.code ?? null, listenersAfter: listenersAfter - listeners,
    }));
  `);

  const result = parseResult<{
    before: string;
    after: string;
    pid: number | null;
    code: string | null;
    listenersAfter: number;
  }>(out);

  assert.ok(result.before.length > 0);
  assert.equal(result.pid, null);
  assert.equal(result.code, 'ENOENT');
  assert.equal(result.after, result.before);
  assert.equal(result.listenersAfter, 0);
});
