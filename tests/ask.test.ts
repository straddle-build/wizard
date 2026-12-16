import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAsk } from '../src/ask.ts';
import { askCommand } from '../src/clients.ts';
import { CLI, releaseServer, runWizard, storedZip, tempDir, writeFiles } from './helpers.ts';

const question = 'How do payment holds work?';
const request = { question, workDir: '/empty', pluginDir: '/local plugin' };

test('Claude streams Ask with only the public Docs server and read tools', t => {
  const configDir = tempDir('ask-config');
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const { bin, args } = askCommand({ ...request, client: 'claude', configDir });
  assert.equal(bin, 'claude');
  const value = (flag: string) => args[args.indexOf(flag) + 1]!;
  for (const flag of ['-p', '--restricted', '--no-session-persistence', '--strict-mcp-config', '--verbose', '--include-partial-messages']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(value('--output-format'), 'stream-json');
  assert.equal(value('--tools'), 'Read,Skill');
  assert.equal(value('--allowedTools'), 'Read,Skill,mcp__straddle-docs__*');
  assert.equal(value('--add-dir'), request.pluginDir);
  assert.equal(value('--plugin-dir'), request.pluginDir);
  assert.match(args.at(-1)!, /^\/straddle:straddle-ask\b/);
  assert.ok(args.at(-1)!.includes(question));
  assert.deepEqual(JSON.parse(readFileSync(value('--mcp-config'), 'utf8')), {
    mcpServers: { 'straddle-docs': { type: 'http', url: 'https://mcp.straddle.com/docs' } },
  });
  const { permissions } = JSON.parse(readFileSync(value('--settings'), 'utf8'));
  assert.deepEqual(permissions.allow, ['Read', 'Skill', 'mcp__straddle-docs__*']);
  for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'mcp__straddle-api__*']) {
    assert.ok(permissions.deny.includes(tool), tool);
  }
});

test('Codex starts an ephemeral read-only Ask without user MCP servers or plugins', () => {
  const { bin, args } = askCommand({ ...request, client: 'codex', configDir: '/unused' });
  assert.equal(bin, 'codex');
  assert.equal(args[0], 'exec');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-C') + 1], request.workDir);
  for (const flag of ['--skip-git-repo-check', '--ephemeral', '--ignore-user-config', 'approval_policy="never"', 'web_search="disabled"']) {
    assert.ok(args.includes(flag), flag);
  }
  for (const feature of ['apps', 'hooks', 'plugins']) assert.equal(args[args.indexOf(feature) - 1], '--disable');
  const mcp = args.find(arg => arg.startsWith('mcp_servers='))!;
  assert.match(mcp, /"straddle-docs"=\{url="https:\/\/mcp\.straddle\.com\/docs",enabled=true\}/);
  assert.match(mcp, /"straddle-api"=\{[^}]*enabled=false\}/);
  assert.ok(args.at(-1)!.includes('/local plugin/skills/straddle-ask/SKILL.md'));
  assert.ok(args.at(-1)!.includes(question));
});

function fixture(t: TestContext, withAsk = true) {
  const root = tempDir('ask');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const tmp = join(root, 'tmp');
  const bundle = join(root, 'plugin');
  for (const dir of [project, home, bin, tmp]) mkdirSync(dir);
  writeFiles(bundle, { 'plugin.json': '{"version":"0.1.7"}' });
  if (withAsk) writeFiles(bundle, { 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  const env = {
    PATH: bin, HOME: home, TMPDIR: tmp, STRADDLE_WIZARD_BUNDLE: bundle, STRADDLE_WIZARD_OFFLINE: '1',
    STRADDLE_API_KEY: 'private-credential', STRADDLE_ENVIRONMENT: 'production', STRADDLE_BASE_URL: 'https://private.invalid',
    STRADDLE_ACCOUNT_ID: 'acc_private', STRADDLE_CUSTOM: 'secret', INIT_CWD: project, OLDPWD: project, CODEX_HOME: join(home, '.codex'),
  };
  function agent(name: string, reply: string, loggedIn = true) {
    const file = join(bin, name);
    writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cwd = process.cwd();
const env = process.env;
if (env.HOME !== ${JSON.stringify(home)} || env.CODEX_HOME !== ${JSON.stringify(env.CODEX_HOME)} ||
    Object.keys(env).some(key => key.startsWith('STRADDLE_') || key === 'INIT_CWD' || key === 'OLDPWD') ||
    cwd === ${JSON.stringify(project)} || (fs.statSync(cwd).mode & 0o777) !== 0o700 || fs.readdirSync(cwd).length) process.exit(42);
if (['auth', 'login', 'status'].includes(args[0])) {
  console.log(JSON.stringify({loggedIn: ${loggedIn}, isAuthenticated: ${loggedIn}}));
  process.exit(args[0] === 'login' && !${loggedIn} ? 1 : 0);
}
const record = { cwd, args };
if (args.includes('--settings')) record.settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings')+1], 'utf8'));
fs.writeFileSync(${JSON.stringify(join(root, 'launch.json'))}, JSON.stringify(record));
${reply}
`);
    chmodSync(file, 0o755);
  }
  const launch = () => JSON.parse(readFileSync(join(root, 'launch.json'), 'utf8'));
  const chunks: string[] = [];
  const write = (part: string) => { chunks.push(part); };
  const run = (q = question) => runAsk({ question: q, env, write });
  return { env, agent, launch, project, home, root, tmp, bundle, chunks, write, run };
}

test('Ask signs in and passes the full question through a Windows Node shim', async t => {
  const f = fixture(t);
  f.agent('codex.cjs', `console.log('Holds delay processing.')`);
  writeFileSync(join(f.env.PATH, 'codex.cmd'), 'node "%~dp0codex.cjs" %*');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const prompt = 'What does "a & b" mean for %PATH%?';
    assert.equal(await f.run(prompt), 0, f.chunks.join(''));
    assert.ok(f.launch().args.at(-1).includes(prompt));
    assert.match(f.chunks.join(''), /Holds delay processing/);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('a Claude delta reaches the caller before exit, without metadata or duplicate assistant and result messages', async t => {
  const f = fixture(t);
  const ack = join(f.root, 'received');
  f.agent('claude', `
const send = value => console.log(JSON.stringify(value));
const delta = text => send({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text}}});
send({type: 'system', apiKey: 'never-print-metadata'});
console.log('{broken-line');
delta('Holds delay ');
const timeout = setTimeout(() => process.exit(99), 3000);
const wait = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(ack)})) return;
  clearInterval(wait); clearTimeout(timeout);
  delta('processing. https://docs.straddle.com/guides/payments/statuses');
  send({type: 'assistant', message: {content: [{type:'text', text:'Holds delay processing.'}]}});
  send({type: 'result', result:'Holds delay processing.'});
}, 10);`);
  const code = await runAsk({
    question, env: f.env, write: part => {
      f.write(part);
      if (part.includes('Holds delay')) writeFileSync(ack, '');
    }
  });
  assert.equal(code, 0, f.chunks.join(''));
  const output = f.chunks.join('');
  assert.match(output, /Asking Claude Code[\s\S]+Holds delay processing\. https:\/\/docs\.straddle\.com/);
  assert.equal(output.match(/Holds delay/g)?.length, 1);
  assert.doesNotMatch(output, /never-print|broken-line|stream_event/);
  assert.ok(f.launch().settings.permissions.allow.includes('mcp__straddle-docs__*'));
  assert.deepEqual(readdirSync(f.home), []);
});

test('Ask accepts a final assistant event without a newline or plain text from a client', async t => {
  const f = fixture(t);
  f.agent('claude', `process.stdout.write(JSON.stringify({type:'assistant',message:{content:[{type:'text', text:'One answer.'}]}}));`);
  assert.equal(await f.run(), 0);
  assert.match(f.chunks.join(''), /One answer\./);
  f.agent('claude', `process.stdout.write('\\x1b[32mPlain text.\\x1b[0m');`);
  assert.equal(await f.run(), 0);
  assert.match(f.chunks.join(''), /Plain text\./);
  assert.doesNotMatch(f.chunks.join(''), /\x1b/);
});

test('an oversized Claude event is skipped without losing the next answer', async t => {
  const f = fixture(t);
  f.agent('claude', `
console.log(JSON.stringify({ type: 'system' }));
console.log(' '.repeat(2 * 1024 * 1024) + JSON.stringify({ type: 'result', result: 'Discarded event.' }));
process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'The answer.' }] } }));`);
  assert.equal(await f.run(), 0);
  const output = f.chunks.join('');
  assert.match(output, /The answer\./);
  assert.doesNotMatch(output, /Discarded event/);
});

test('automatic selection skips signed-out clients, never starts Cursor and removes secrets before launch', async t => {
  const f = fixture(t);
  f.agent('claude', 'process.exit(90)', false);
  f.agent('cursor-agent', 'process.exit(91)');
  assert.equal(await f.run(), 1);
  assert.match(f.chunks.join(''), /sign in to Claude Code or Codex/);
  assert.throws(f.launch, /ENOENT/);
  f.agent('codex', `console.log('Source: https://docs.straddle.com/guides/payments/statuses');`);
  assert.equal(await f.run(`${question} sk_test_private123 private-credential`), 0);
  const output = f.chunks.join('');
  assert.match(output, /Asking Codex/);
  assert.doesNotMatch(output + JSON.stringify(f.launch()), /sk_test_|private-credential/);
  assert.deepEqual(readdirSync(f.home), []);
});

test('ordinary words after Bearer and Basic stay in the question and answer, while pasted credentials never reach the agent', async t => {
  const f = fixture(t);
  f.agent('claude', `console.log('Send a Bearer token. The basic steps: https://docs.straddle.com/api-reference/authentication');`);
  for (const q of ['How do I send a Bearer token?', 'How does Basic auth work?']) {
    f.chunks.length = 0;
    assert.equal(await f.run(q), 0);
    const output = f.chunks.join('');
    assert.ok(f.launch().args.at(-1).includes(q), q);
    assert.match(output, /Send a Bearer token\. The basic steps: https:/);
    assert.doesNotMatch(output, /redacted|Rotate/);
  }
  for (const [label, value] of [
    ['Bearer ', 'eyJhbGciOiJIUzI1NiJ9'], ['Basic ', 'dXNlcjpwYXNz'], ['DB_PASSWORD=', 'supersecret'], ['', 'sk_test_private123'], ['', 'private-credential'],
  ] as const) {
    f.chunks.length = 0;
    assert.equal(await f.run(`Why does ${label}${value} fail?`), 0);
    const output = f.chunks.join('');
    assert.match(output, /^I removed sensitive data\. Rotate any credentials/, label + value);
    assert.ok(!(output + JSON.stringify(f.launch())).includes(value), label + value);
  }
});

test('no agent, no login, older skills and agent failures retain a safe question and relevant next steps', async t => {
  const f = fixture(t, false);
  const q = 'Why did a webhook repeat? sk_live_private123 private-credential';
  const fallback = async (reason: RegExp) => {
    f.chunks.length = 0;
    assert.equal(await f.run(q), 1);
    const output = f.chunks.join('');
    assert.match(output, reason);
    assert.match(output, /Why did a webhook repeat\?/);
    assert.match(output, /https:\/\/docs\.straddle\.com\/webhooks\//);
    assert.match(output, /`straddle-wizard (install|doctor|update)`/);
    assert.doesNotMatch(output, /sk_live_|private-credential|private123|never-print/);
  };
  await fallback(/install/i);
  f.agent('claude', 'process.exit(90)', false);
  await fallback(/sign in/i);
  f.agent('claude', `console.error('never-print'); process.exit(7);`);
  await fallback(/straddle-ask[\s\S]*`straddle-wizard update`/);
  writeFiles(f.bundle, { 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  await fallback(/Claude Code could not answer/);
  f.agent('claude', `console.log('{invalid-json');`);
  await fallback(/Claude Code could not answer/);
});

test('Ask uses the launch command for recovery without echoing unsafe overrides', async t => {
  const f = fixture(t);
  for (const [command, expected] of [
    ['straddle wizard', '`straddle wizard doctor`'],
    ['wizard; echo injected', '`straddle-wizard doctor`'],
  ] as const) {
    const env = { ...f.env, STRADDLE_WIZARD_COMMAND: command };
    let output = '';
    assert.equal(await runAsk({ question, env, write: chunk => { output += chunk; } }), 1);
    assert.ok(output.includes(expected), output);
    assert.doesNotMatch(output, /injected/);
  }
});

test('a credential split across text deltas stays out of partial answers and errors', async t => {
  const f = fixture(t);
  const parts = [
    'Do not share s', 'k_live_to', 'ken123, or private-', 'credential.',
    ' Use `s', 'k_live_12345` or STRADDLE_API_KEY=s', 'k_live_67890 or "sk_', 'test_abc123".',
    ' Too long: sk_live_', 'x'.repeat(4096), 'sensitive-suffix Safe text.',
  ];
  f.agent('claude', `
for (const text of ${JSON.stringify(parts)}) {
  console.log(JSON.stringify({ type:'stream_event', event:{ type:'content_block_delta', delta:{ type:'text_delta', text } } }));
}
console.log(JSON.stringify({ type:'result', is_error:true, result:'private error' }));`);
  assert.equal(await f.run(), 1);
  const output = f.chunks.join('');
  assert.match(output, /Do not share \[redacted\]/);
  assert.match(output, /Use `\[redacted\]` or STRADDLE_API_KEY=\[redacted\] or "\[redacted\]"/);
  assert.match(output, /Too long: \[redacted\] Safe text\./);
  assert.doesNotMatch(output, /sk_live_|sk_test_|token123|12345|67890|abc123|private-credential|sensitive-suffix|private error/);
});

for (const [route, client, bin, label] of [
  [['ask'], 'claude', 'claude', 'Claude Code'],
  [['skill', 'straddle-ask'], 'codex', 'codex', 'Codex'],
  [['skill', 'run', 'straddle-ask'], 'claude', 'claude', 'Claude Code'],
] as const) {
  test(`${route.join(' ')} asks ${label} in an empty private directory and leaves no project or client state`, async t => {
    const f = fixture(t);
    f.agent(bin, `console.log('Payment status: https://docs.straddle.com/guides/payments/statuses');`);
    const result = await runWizard([...route, 'How do', 'payment holds work?', '--plain', '--client', client, '--bundle', f.bundle], {
      cwd: f.project, env: { ...f.env, STRADDLE_WIZARD_BUNDLE: '/missing' },
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.ok(result.stdout.startsWith(`Asking ${label}`), result.stdout);
    assert.match(result.stdout, /Payment status: https:\/\/docs\.straddle\.com/);
    const { args, cwd } = f.launch();
    assert.ok(args.at(-1).includes(question));
    assert.ok(cwd.startsWith(f.tmp));
    assert.deepEqual(readdirSync(f.tmp), []);
    assert.deepEqual(readdirSync(f.project), []);
    assert.deepEqual(readdirSync(f.home), []);
  });
}

async function askRelease(t: TestContext) {
  const zip = storedZip([
    { name: 'plugin.json', data: Buffer.from('{"version":"0.1.7"}') },
    { name: 'skills/straddle-ask/SKILL.md', data: Buffer.from('# Ask') },
  ]);
  const server = await releaseServer([{ tag: 'v0.1.7', zip }]);
  t.after(() => server.close());
  return server;
}

test('a missing bundle downloads only after the developer approves the prompt', async t => {
  const f = fixture(t);
  f.agent('claude', `console.log('Verified answer');`);
  const server = await askRelease(t);
  const env = { ...f.env, STRADDLE_WIZARD_BUNDLE: '', STRADDLE_WIZARD_OFFLINE: '0', STRADDLE_WIZARD_RELEASES: server.url };
  let prompts = 0;
  const ask = (approve: boolean) => runAsk({ question, env, write: f.write, confirmDownload: async () => { prompts++; return approve; } });
  assert.equal(await ask(false), 1);
  assert.equal(prompts, 1);
  assert.match(f.chunks.join(''), /--yes/);
  assert.deepEqual(server.requests, []);
  assert.equal(await ask(true), 0);
  assert.equal(prompts, 2);
  assert.match(f.chunks.join(''), /Verified answer/);
  assert.ok(server.requests.includes('/v0.1.7/SHA256SUMS'));
});

test('noninteractive Ask never reads stdin and needs explicit consent to download a missing bundle', async t => {
  const f = fixture(t);
  f.agent('claude', `console.log('Verified answer');`);
  const server = await askRelease(t);
  const env = { ...f.env, STRADDLE_WIZARD_BUNDLE: '', STRADDLE_WIZARD_RELEASES: server.url };
  for (const [args, code, message] of [
    [[], 2, /question/i],
    [[question], 1, /offline/i],
    [[question, '--client', 'codex'], 1, /Codex/],
  ] as const) {
    const child = spawn(process.execPath, [CLI, 'ask', ...args], { cwd: f.project, env, timeout: 5000 });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const [exit] = await once(child, 'close');
    assert.equal(exit, code, output);
    assert.match(output, message);
    if (code === 1) {
      assert.ok(output.includes(question));
      assert.match(output, /https:\/\/docs\.straddle\.com\/guides\/payments\/statuses/);
    }
  }
  env.STRADDLE_WIZARD_OFFLINE = '0';
  const declined = await runWizard(['ask', question], { cwd: f.project, env });
  assert.equal(declined.code, 1);
  assert.match(declined.stdout, /--yes/);
  assert.deepEqual(server.requests, []);
  const approved = await runWizard(['ask', '--yes', question], { cwd: f.project, env });
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  assert.match(approved.stdout, /Verified answer/);
  assert.ok(server.requests.includes('/v0.1.7/SHA256SUMS'));
  env.STRADDLE_WIZARD_OFFLINE = '1';
  const cached = await runWizard(['ask', question], { cwd: f.project, env });
  assert.equal(cached.code, 0, cached.stderr);
  assert.match(cached.stdout, /Verified answer/);
  assert.deepEqual(readdirSync(f.project), []);
});

test('Ask explains how to supply a question when only terminal controls were passed', async t => {
  const f = fixture(t);
  const result = await runWizard(['ask', '\x1b[31m'], { cwd: f.project, env: f.env });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /question.*straddle-wizard ask/);
  assert.doesNotMatch(result.stderr, /\x1b/);
  assert.equal(result.stdout, '');
});

test('Ask refuses agents without Docs-only isolation and never falls back to another installed agent', async t => {
  const f = fixture(t);
  f.agent('claude', 'process.exit(90)');
  for (const client of ['cursor', 'opencode', 'pi', 'omp', 'antigravity'] as const) {
    f.agent(client === 'cursor' ? 'cursor-agent' : client === 'antigravity' ? 'agy' : client, 'process.exit(91)');
    const r = await runWizard(['ask', question, '--client', client], { cwd: f.project, env: f.env });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /can't limit.*public Docs MCP.*--client claude.*--client codex.*straddle-ask/);
    assert.equal(r.stdout, '');
    f.chunks.length = 0;
    assert.equal(await runAsk({ question, env: f.env, write: f.write, client }), 1);
    assert.match(f.chunks.join(''), /public Docs MCP.*not sent to another agent/);
  }
  assert.throws(f.launch, /ENOENT/);
});

test('Ask rejects project and workflow options without forwarding or echoing credentials', async t => {
  const f = fixture(t);
  for (const options of [
    ['--dir', '/missing'], ['--exclude', '*'], ['--mode', 'manual'], ['--base', 'HEAD'], ['--ci'], ['--fix'],
    ['--dry-run'], ['--json'], ['--preview'], ['--client', 'opencode'], ['--client', 'vscode'], ['--client', 'copilot'],
    ['--client', 'sk_live_private123'], ['--bad-sk_test_private123'], ['--bundle', ' '],
  ]) {
    const r = await runWizard(['ask', question, 'sk_test_private123', ...options], { cwd: f.project, env: f.env });
    assert.equal(r.code, 2, options.join(' '));
    assert.match(r.stderr, /--/);
    assert.doesNotMatch(r.stdout + r.stderr, /sk_test_|sk_live_|private123/);
  }
  assert.deepEqual(readdirSync(f.project), []);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} stops the agent and its descendants and removes temporary files`, async t => {
    const f = fixture(t);
    f.agent('claude', `
const nested = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
nested.on('spawn', () => console.log('Ready'));
`);
    const child = spawn(process.execPath, [CLI, 'ask', question], { cwd: f.project, env: f.env, timeout: 5000, killSignal: 'SIGKILL' });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('Ready')) child.kill(signal);
    });
    const [code] = await once(child, 'close');
    assert.equal(code, signal === 'SIGINT' ? 130 : 143, output);
    assert.deepEqual(readdirSync(f.tmp), []);
    assert.deepEqual(readdirSync(f.project), []);
    assert.deepEqual(readdirSync(f.home), []);
  });
}

test('Ask still works when the shell directory disappears before command dispatch', async t => {
  const f = fixture(t);
  f.agent('claude', `console.log('Source: https://docs.straddle.com/guides/payments/statuses');`);
  const removeCwd = `import {rmdirSync} from 'node:fs'; rmdirSync(${JSON.stringify(f.project)});`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(removeCwd)}`, CLI, 'ask', question], {
    cwd: f.project, env: f.env, timeout: 5000,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output);
  assert.match(output, /Source: https:\/\/docs\.straddle\.com/);
  assert.deepEqual(readdirSync(f.tmp), []);
});
