import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAsk } from '../src/ask.ts';
import { askCommand } from '../src/clients.ts';
import { tempDir, writeFiles } from './helpers.ts';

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

test('Cursor uses Ask mode without granting trust, auto-approval or write access', () => {
  const { bin, args } = askCommand({ ...request, client: 'cursor', configDir: '/unused' });
  assert.equal(bin, 'cursor-agent');
  assert.deepEqual(args.slice(0, -1), ['-p', '--mode', 'ask', '--output-format', 'text', '--workspace', '/empty', '--plugin-dir', '/local plugin']);
  assert.match(args.at(-1)!, /straddle-ask/);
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
    STRADDLE_ACCOUNT_ID: 'acc_private', CODEX_HOME: join(home, '.codex'),
  };
  function agent(name: string, reply: string, loggedIn = true) {
    const file = join(bin, name);
    writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cwd = process.cwd();
const env = process.env;
if (env.HOME !== ${JSON.stringify(home)} || env.CODEX_HOME !== ${JSON.stringify(env.CODEX_HOME)} ||
    Object.keys(env).some(key => ['STRADDLE_API_KEY','STRADDLE_ACCOUNT_ID','STRADDLE_ENVIRONMENT','STRADDLE_BASE_URL'].includes(key)) ||
    cwd === ${JSON.stringify(project)} || (fs.statSync(cwd).mode & 0o777) !== 0o700 || fs.readdirSync(cwd).length) process.exit(42);
if (args[0] === '--version') { console.log('1.2.3'); process.exit(0); }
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

test('automatic selection skips signed-out clients, prefers Codex to Cursor and removes secrets before launch', async t => {
  const f = fixture(t);
  f.agent('claude', 'process.exit(90)', false);
  f.agent('codex', `console.log('Source: https://docs.straddle.com/guides/payments/statuses');`);
  f.agent('cursor-agent', 'process.exit(91)');
  assert.equal(await f.run(`${question} sk_test_private123 private-credential`), 0);
  const output = f.chunks.join('');
  assert.match(output, /Asking Codex/);
  assert.doesNotMatch(output + JSON.stringify(f.launch()), /sk_test_|private-credential/);
  assert.deepEqual(readdirSync(f.home), []);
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
    assert.match(output, /wizard (install|doctor|update)/);
    assert.doesNotMatch(output, /sk_live_|private-credential|private123|never-print/);
  };
  await fallback(/install/i);
  f.agent('claude', 'process.exit(90)', false);
  await fallback(/sign in/i);
  f.agent('claude', `console.error('never-print'); process.exit(7);`);
  await fallback(/straddle-ask[\s\S]*wizard update/);
  writeFiles(f.bundle, { 'skills/straddle-ask/SKILL.md': '---\nname: straddle-ask\n---\n' });
  await fallback(/Claude Code/);
  f.agent('claude', `console.log('{invalid-json');`);
  await fallback(/Claude Code/);
});

test('a credential split across text deltas stays out of partial answers and errors', async t => {
  const f = fixture(t);
  f.agent('claude', `
for (const text of ['Do not share s', 'k_live_to', 'ken123, or private-', 'credential.']) {
  console.log(JSON.stringify({ type:'stream_event', event:{ type:'content_block_delta', delta:{ type:'text_delta', text } } }));
}
console.log(JSON.stringify({ type:'result', is_error:true, result:'private error' }));`);
  assert.equal(await f.run(), 1);
  const output = f.chunks.join('');
  assert.match(output, /Do not share \[redacted\]/);
  assert.doesNotMatch(output, /sk_live_|token123|private-credential|private error/);
});
