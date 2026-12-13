import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { askCommand } from '../src/clients.ts';
import { tempDir } from './helpers.ts';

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
