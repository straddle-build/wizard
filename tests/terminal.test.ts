import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveExecutable } from '../src/exec-path.ts';
import { spawnInteractive } from '../src/terminal.ts';
import { tempDir } from './helpers.ts';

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
    env: { ...process.env, TERM: 'xterm-256color', NODE_BIN: process.execPath, PROBE_CODE: code },
  });
}

test('interactive Windows Node shim receives the full multiline prompt and developer PATH', async () => {
  const dir = tempDir('interactive shim');
  const bin = join(dir, 'claude.cmd');
  writeFileSync(bin, 'node "%~dp0agent.cjs" %*');
  writeFileSync(join(dir, 'agent.cjs'), `require('node:fs').writeFileSync('session', JSON.stringify([process.argv[2], process.env.PATH]))`);
  const prompt = 'review\n"quoted" & %PATH%';
  const path = 'C:\\app\\node_modules\\.bin;C:\\tools';
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const child = spawnInteractive(bin, [prompt], dir, { PATH: path });
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'session'), 'utf8')), [prompt, path]);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('spawnInteractive restores stty mode, visible cursor and paste mode after dirty child exit or signal', pty, () => {
  const out = runInPty(`
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { once } from 'node:events';
    import { spawnInteractive } from ${JSON.stringify(TERMINAL_URL)};
    const stty = () => execFileSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    const before = stty();
    assert.ok(before.length > 0);
    const listeners = process.listenerCount('exit');

    const dirtyExit = spawnInteractive('/bin/sh', ['-c', 'stty raw; printf "\\\\033[?25l\\\\033[?2004hCHILD_EXIT:%s\\\\n" "$(stty -g)"; exit 1'], process.cwd(), process.env);
    const [exitCode, exitSignal] = await once(dirtyExit, 'exit');
    assert.equal(exitCode, 1);
    assert.equal(exitSignal, null);
    assert.equal(stty(), before);
    assert.equal(process.listenerCount('exit'), listeners);
    process.stdout.write('AFTER_EXIT\\n');

    const dirtySig = spawnInteractive('/bin/sh', ['-c', 'stty raw; printf "\\\\033[?25l\\\\033[?2004hCHILD_SIG:%s\\\\n" "$(stty -g)"; kill -TERM $$'], process.cwd(), process.env);
    const [sigCode, sigSignal] = await once(dirtySig, 'exit');
    assert.equal(sigCode, null);
    assert.equal(sigSignal, 'SIGTERM');
    assert.equal(stty(), before);
    assert.equal(process.listenerCount('exit'), listeners);
    process.stdout.write('AFTER_SIG\\n');
    process.stdout.write('BEFORE:' + before + '\\n');
  `);

  const before = out.match(/BEFORE:([^\r\n]+)/)?.[1];
  const childExitMode = out.match(/CHILD_EXIT:([^\r\n]+)/)?.[1];
  const childSigMode = out.match(/CHILD_SIG:([^\r\n]+)/)?.[1];
  assert.ok(before && childExitMode && childExitMode !== before, 'child did not alter stty mode before exit');
  assert.ok(childSigMode && childSigMode !== before, 'child did not alter stty mode before signal');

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
  runInPty(`
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { once } from 'node:events';
    import { spawnInteractive } from ${JSON.stringify(TERMINAL_URL)};
    const stty = () => execFileSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    const before = stty();
    assert.ok(before.length > 0);
    const listeners = process.listenerCount('exit');
    const child = spawnInteractive('/nonexistent/wizard-missing-bin', [], process.cwd(), process.env);
    const [err] = await once(child, 'error');
    assert.equal(child.pid, undefined);
    assert.equal(err.code, 'ENOENT');
    assert.equal(stty(), before);
    assert.equal(process.listenerCount('exit'), listeners);
  `);
});
