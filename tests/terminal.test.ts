import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveExecutable } from '../src/exec-path.ts';
import { numberedLine, spawnInteractive } from '../src/terminal.ts';
import { Prompter } from '../src/ui.ts';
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

function ttyStreams() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  return { input, output };
}

test('numberedLine preserves split Alt editing keys and delayed paste prefixes', async t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });
  const { input, output } = ttyStreams();
  const question = numberedLine(input, output, '> ');
  await once(output, 'data');
  input.write('one two');
  input.write('\x1b');
  input.write('b');
  input.write('more ');
  input.write('\x1b[200');
  await sleep(300);
  input.write('~');
  input.write('x');
  input.write('\x1b[201~');
  input.write('a');
  input.write('\r');
  assert.equal(await question, 'one more xatwo');
});

test('numberedLine preserves multilingual UTF-8 paste split at arbitrary bytes and bracket markers without auto-submitting', { timeout: 5000 }, async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });
  const question = 'How do I reconcile €50 Cafe\u0301 naïve 支払 платёж? 🚀';
  const payload = Buffer.concat([Buffer.from('\x1b[200~'), Buffer.from(question, 'utf8'), Buffer.from('\x1b[201~')]);
  let sigints = 0;
  const onSigint = () => { sigints++; };
  process.on('SIGINT', onSigint);
  try {
    for (const chunkSize of [7, 1]) {
      const { input, output } = ttyStreams();
      let settled = false;
      const pending = numberedLine(input, output, '> ').then(v => { settled = true; return v; });
      await once(output, 'data');
      for (let i = 0; i < payload.length; i += chunkSize) {
        input.write(payload.subarray(i, i + chunkSize));
        if (chunkSize === 1) await sleep(1);
      }
      await sleep(50);
      assert.equal(settled, false, `chunkSize=${chunkSize} auto-submitted`);
      input.write(Buffer.from('\r'));
      const answer = await pending;
      assert.equal(answer, question);
      assert.equal(answer?.includes('\ufffd'), false);
      assert.equal(input.isRaw, false);
    }

    const { input, output } = ttyStreams();
    let settled = false;
    const pending = numberedLine(input, output, '> ').then(v => { settled = true; return v; });
    await once(output, 'data');
    input.write(Buffer.from('a\x1b'));
    await sleep(5);
    input.write(Buffer.from('[200~hello\r\n\x03\x04world\u2028one\u2029two\x1b'));
    await sleep(50);
    input.write(Buffer.from('[201~\r'));
    await sleep(50);
    assert.equal(settled, false, 'paste with slow split end marker and trailing CR auto-submitted');
    for (const byte of Buffer.from(' 支払', 'utf8')) {
      input.write(Buffer.from([byte]));
      await sleep(1);
    }
    input.write(Buffer.from('\r'));
    assert.equal(await pending, 'ahello world one two 支払');
    assert.equal(sigints, 0);
    assert.equal(input.isRaw, false);
  } finally {
    process.off('SIGINT', onSigint);
  }
});

test('numberedLine restores stty mode and disables bracketed paste on SIGTERM', pty, () => {
  const out = runInPty(`
    import { execFileSync, spawn } from 'node:child_process';
    import { once } from 'node:events';
    const stty = () => execFileSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
    const before = stty();
    const child = spawn(process.execPath, ['--input-type=module', '-e', \`
      import { numberedLine } from ${JSON.stringify(TERMINAL_URL)};
      import { PassThrough } from 'node:stream';
      const output = Object.assign(new PassThrough(), { isTTY: true });
      output.on('data', chunk => {
        process.stdout.write(chunk);
        if (chunk.toString() === 'READY> ') process.send('ready');
      });
      await numberedLine(process.stdin, output, 'READY> ');
    \`], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: process.env });
    await once(child, 'message');
    child.kill('SIGTERM');
    const [code, signal] = await once(child, 'exit');
    const after = stty();
    process.stdout.write('RESULT:' + JSON.stringify({ code, signal, same: before === after }) + '\\n');
  `);
  const match = out.match(/RESULT:(\{[^\r\n]+\})/);
  assert.ok(match, out);
  const result = JSON.parse(match[1]!);
  assert.equal(result.code, 143);
  assert.equal(result.signal, null);
  assert.equal(result.same, true);
  assert.ok(out.includes('\x1b[?2004h'), 'bracketed paste was not enabled');
  assert.ok(out.lastIndexOf('\x1b[?2004l') > out.lastIndexOf('\x1b[?2004h'), 'bracketed paste was not disabled on SIGTERM');
});

test('numberedLine and Prompter.choose restore raw mode and resolve null on AbortSignal or Ctrl-C with a non-exiting SIGINT handler', async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });

  // AbortSignal while waiting in numberedLine restores raw mode, disables bracketed paste, and pauses stdin.
  {
    const { input, output } = ttyStreams();
    let out = '';
    output.on('data', chunk => { out += chunk.toString('utf8'); });
    const ac = new AbortController();
    const pending = numberedLine(input, output, 'Download? ', false, undefined, ac.signal);
    for (let i = 0; i < 100 && !out.includes('Download? '); i++) await sleep(5);
    assert.equal(input.isRaw, true);
    ac.abort('SIGINT');
    assert.equal(await pending, null);
    assert.equal(input.isRaw, false);
    assert.equal(input.isPaused(), true);
    assert.equal(input.listenerCount('data'), 0);
    assert.ok(out.lastIndexOf('\x1b[?2004l') > out.lastIndexOf('\x1b[?2004h'));
  }

  // Already-aborted signal returns null immediately without toggling raw mode.
  {
    const { input, output } = ttyStreams();
    const ac = new AbortController();
    ac.abort('SIGINT');
    assert.equal(await numberedLine(input, output, 'Download? ', false, undefined, ac.signal), null);
    assert.equal(input.isRaw, false);
  }

  // Ctrl-C (\x03) with a non-exiting SIGINT handler (e.g. menu-launched runStandaloneReview) still restores raw mode and resolves null.
  {
    const { input, output } = ttyStreams();
    let out = '';
    output.on('data', chunk => { out += chunk.toString('utf8'); });
    const ac = new AbortController();
    let sigints = 0;
    const onSigint = () => { sigints++; ac.abort('SIGINT'); };
    process.on('SIGINT', onSigint);
    try {
      const io = new Prompter(input, output, true);
      const pending = io.choose('Download the Straddle skills?', [{ label: 'Download', value: true }, { label: 'Cancel', value: false }], 0, undefined, undefined, ac.signal);
      for (let i = 0; i < 100 && !out.includes('Choose [1]: '); i++) await sleep(5);
      assert.equal(input.isRaw, true);
      input.write('\x03');
      assert.equal(await pending, null);
      assert.equal(sigints, 1);
      assert.equal(input.isRaw, false);
      assert.equal(input.isPaused(), true);
      assert.equal(input.listenerCount('data'), 0);
      assert.ok(out.lastIndexOf('\x1b[?2004l') > out.lastIndexOf('\x1b[?2004h'));
    } finally {
      process.off('SIGINT', onSigint);
    }
  }

  // Non-TTY open pipe with AbortSignal returns null (never pipedEofValue) and pauses input so the process can exit.
  {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', chunk => { out += chunk.toString('utf8'); });
    const ac = new AbortController();
    const io = new Prompter(input, output, true);
    const pending = io.choose('Download the Straddle skills?', [{ label: 'Download', value: true }, { label: 'Cancel', value: false }], 0, true, undefined, ac.signal);
    for (let i = 0; i < 100 && !out.includes('Choose [1]: '); i++) await sleep(5);
    ac.abort('SIGTERM');
    assert.equal(await pending, null);
    assert.equal(input.isPaused(), true);
  }
});
