import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wizardArgv, wizardCmd, wizardCommandPrefix, wizardCommandTokens } from '../src/command.ts';

const local = { argv: ['node', '/private/project/dist/cli.js'], moduleUrl: 'file:///private/project/dist/command.js', env: {} };

test('a wrapper overrides the runner and stays tokenized for agents', () => {
  const opts = { argv: ['node', '/cache/_npx/123/cli.js'], env: { STRADDLE_WIZARD_COMMAND: '  straddle   wizard ' } };
  assert.deepEqual(wizardArgv(['playbook', 'returns'], opts), ['straddle', 'wizard', 'playbook', 'returns']);
  assert.equal(wizardCmd('resume', opts), 'straddle wizard resume');
  assert.equal(wizardCmd(undefined, opts), 'straddle wizard');
  assert.deepEqual(wizardArgv(undefined, { env: { STRADDLE_WIZARD_COMMAND: 'pnpm dlx @straddlecom/wizard@0.2.1' } }),
    ['pnpm', 'dlx', '@straddlecom/wizard@0.2.1']);
  const limit = `a b c ${'d'.repeat(122)}`;
  assert.equal(wizardCommandPrefix({ env: { STRADDLE_WIZARD_COMMAND: limit } }), limit);
  assert.equal(wizardCommandPrefix({ env: { STRADDLE_WIZARD_COMMAND: 'task_runner basic-wizard' } }), 'task_runner basic-wizard');
});

test('invalid overrides never enter hints and still allow runner detection', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.');
  for (const value of [
    '', '   ', 'sk_test_secret; rm -rf /', 'sk_test_secret', 'straddle sk_live_secret', '$(echo bad)', 'a|cat',
    '`cmd`', 'a&&b', 'straddle\nwizard', 'straddle\tcommand', 'wizard\r', '\x1b[31mfoo', 'a\x00b', 'a\x7fb',
    '../evil', 'a..b', '/usr/bin/tool', 'C:\\app\\cli', 'dir/tool', '--flag', 'tool -v', 'a b c d e', 'x'.repeat(129),
    'whsec_secret', 'rk_live_secret', 'pk_test_secret', 'PAYKEY_secret', 'pk1.secret.value', 'npx whsec_secret',
    jwt, `straddle ${jwt}`, 'Bearer abcdef123456', 'basic dXNlcjpwYXNz',
    '@straddlecom/wizard', '@straddlecom/wizard@latest resume',
  ]) {
    const opts = { ...local, env: { STRADDLE_WIZARD_COMMAND: value } };
    assert.equal(wizardCmd('resume', opts), 'straddle-wizard resume');
    assert.deepEqual(wizardCommandTokens({ ...opts, moduleUrl: 'file:///cache/_npx/hash/dist/command.js' }),
      ['npx', '@straddlecom/wizard@latest']);
  }
});

test('npx recognizes npm and npx exec without exposing cache paths', () => {
  for (const opts of [
    { argv: ['node', 'C:\\cache\\_npx\\123\\cli.js'] },
    { moduleUrl: 'file:///cache/_npx/hash/dist/command.js' },
    { env: { npm_command: 'exec', npm_execpath: '/lib/node_modules/npm/bin/npm-cli.js' } },
    { env: { npm_command: 'exec', npm_execpath: 'C:\\bin\\npx.cmd' } },
  ]) {
    assert.deepEqual(wizardArgv(['resume'], { ...local, ...opts }), ['npx', '@straddlecom/wizard@latest', 'resume']);
  }
});

test('pnpm dlx and bunx preserve their package runner in follow-up commands', () => {
  for (const opts of [
    { argv: ['node', '/cache/pnpm/dlx/hash/cli.js'] },
    { moduleUrl: 'file:///custom/dlx/hash/command.js' },
    { env: { npm_command: 'dlx', npm_config_user_agent: 'pnpm/10.0.0 npm/? node/v24' } },
  ]) {
    assert.deepEqual(wizardCommandTokens({ ...local, ...opts }), ['pnpm', 'dlx', '@straddlecom/wizard@latest']);
  }
  assert.equal(wizardCmd('resume', { ...local, moduleUrl: 'file:///tmp/bunx-501-wizard/dist/command.js' }),
    'bunx @straddlecom/wizard@latest resume');
  assert.deepEqual(wizardCommandTokens({ ...local, argv: ['node', 'C:\\Temp\\bunx-10\\cli.js'] }),
    ['bunx', '@straddlecom/wizard@latest']);
});

test('local and global launches and unrelated package manager commands use the branded bin', () => {
  for (const opts of [
    local, { argv: ['node', '/usr/local/bin/straddle-wizard'] }, { argv: ['node', '/work/not_npx/src/cli.ts'] },
    { env: { npm_command: 'exec', npm_execpath: '/bin/pnpm' } }, { env: { npm_execpath: '/bin/npm' } },
    { env: { npm_config_user_agent: 'pnpm/10' } }, { env: { npm_command: 'dlx' } },
  ]) {
    assert.deepEqual(wizardCommandTokens({ ...local, ...opts }), ['straddle-wizard']);
  }
});
