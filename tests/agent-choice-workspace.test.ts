import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WEBHOOK_GUIDE } from '../src/delivery.ts';
import { INTEGRATION_PLAN } from '../src/programs.ts';
import { agentPreferencePath, loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { Workspace } from '../src/preview.ts';
import { newReceipt, type Receipt } from '../src/receipt.ts';
import type { Action, Page } from '../src/workspace-screen.ts';
import { nextRepo, tempDir } from './helpers.ts';

function fakeAgentBin(opts: { claude?: boolean; codex?: boolean; claudeLoggedIn?: boolean; codexLoggedIn?: boolean }) {
  const bin = tempDir('ws-agents');
  if (opts.claude) {
    const file = join(bin, 'claude');
    writeFileSync(file, `#!${process.execPath}
const cmd = process.argv.slice(2).join(' ');
if (cmd === '--version') console.log('2.1.347 (Claude Code)');
else if (cmd === 'auth status --json') { console.log(JSON.stringify({ loggedIn: ${opts.claudeLoggedIn ?? true} })); process.exit(${(opts.claudeLoggedIn ?? true) ? 0 : 1}); }
else console.log('[]');
`, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
  if (opts.codex) {
    const file = join(bin, 'codex');
    writeFileSync(file, `#!${process.execPath}
const cmd = process.argv.slice(2).join(' ');
if (cmd === '--version') console.log('codex-cli 0.156.1');
else if (cmd === 'login status') { console.log(${(opts.codexLoggedIn ?? true) ? "'Logged in'" : "'Not logged in'"}); process.exit(${(opts.codexLoggedIn ?? true) ? 0 : 1}); }
else console.log('{"marketplaces":[]}');
`, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
  return bin;
}

function scriptedWorkspace(actions: Array<(page: Page) => Action>) {
  const pages: Page[] = [];
  let cursor = 0;
  const workspace = new Workspace({
    show(page, send) {
      pages.push(structuredClone(page));
      const handler = actions[cursor++];
      assert.ok(handler, `unexpected extra page #${cursor}: ${page.kind} "${page.title}"`);
      queueMicrotask(() => send(handler(page)));
    },
    release() { },
  });
  return { workspace, pages };
}

function skipSandbox(page: Page): Action {
  assert.equal(page.kind, 'menu');
  return { kind: 'choose', index: page.items.length - 1 };
}

test('Workspace.configure pre-fills saved preference, skips agent picker, and overrides a prior receipt client', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-saved-home');
  const xdg = tempDir('ws-saved-xdg');
  const bin = fakeAgentBin({ claude: true, codex: true });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin` };
  saveAgentPreference(env, 'codex');

  const prior: Receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.client = 'claude';
  prior.mode = 'manual';
  prior.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };

  const { workspace, pages } = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      return { kind: 'choose', index: 2 };
    },
  ]);
  workspace.project(repo);
  const res = await workspace.configure(prior.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {}, prior);
  assert.equal(res, null);
  assert.equal(pages.some(page => page.title === 'Where do you want to work?'), false);
  const review = pages.find(page => page.kind === 'review')!;
  assert.equal(review.summary?.[4]?.tag, 'Codex');
});

test('Workspace.configure honors --client and launcher without modifying saved preference, and auto-fills only-ready without saving', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-flag-home');
  const xdg = tempDir('ws-flag-xdg');
  const pairBin = fakeAgentBin({ claude: true, codex: true });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${pairBin}:/usr/bin:/bin` };
  saveAgentPreference(env, 'codex');

  // --client claude wins for this draft without changing preferences.json.
  const context = newReceipt({ repo, program: 'integration', pid: process.pid }).context;
  const flagWs = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.summary?.[4]?.tag, 'Claude Code');
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  flagWs.workspace.project(repo);
  await flagWs.workspace.configure(context, {
    repo, env, io: flagWs.workspace, exclude: [], offerLog: false,
    client: 'claude', mode: undefined, bundlePath: undefined,
  }, {});
  assert.equal(loadAgentPreference(env), 'codex');

  // Launcher wins for this draft without changing preferences.json.
  const launcherWs = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.summary?.[4]?.tag, 'Claude Code');
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  launcherWs.workspace.project(repo);
  await launcherWs.workspace.configure(context, {
    repo, env: { ...env, CLAUDE_CODE_SESSION_ID: 'session-1' }, io: launcherWs.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {});
  assert.equal(loadAgentPreference(env), 'codex');

  // Only-ready agent (codex) pre-fills the draft and never creates preferences.json.
  const onlyXdg = tempDir('ws-only-xdg');
  const codexOnlyBin = fakeAgentBin({ codex: true });
  const onlyEnv: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: onlyXdg, PATH: `${codexOnlyBin}:/usr/bin:/bin` };
  const onlyWs = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.summary?.[4]?.tag, 'Codex');
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  onlyWs.workspace.project(repo);
  await onlyWs.workspace.configure(context, {
    repo, env: onlyEnv, io: onlyWs.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {});
  assert.equal(existsSync(agentPreferencePath(onlyEnv)), false);
});

test('Workspace.configure surfaces blocked saved agent without switching silently and saves an explicit pick', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-blocked-home');
  const xdg = tempDir('ws-blocked-xdg');
  const bin = fakeAgentBin({ claude: true, codex: true, claudeLoggedIn: true, codexLoggedIn: false });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin` };
  saveAgentPreference(env, 'codex');

  const prior = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };

  const { workspace, pages } = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.title, 'Where do you want to work?');
      assert.match(page.lines.join('\n'), /Codex isn't ready: Sign in with codex login/);
      const claudeIndex = page.items.findIndex(item => item.label === 'Claude Code');
      assert.ok(claudeIndex >= 0);
      return { kind: 'choose', index: claudeIndex };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.summary?.[4]?.tag, 'Claude Code');
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  workspace.project(repo);
  await workspace.configure(prior.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {});
  assert.equal(pages.some(page => page.title === 'Where do you want to work?'), true);
  assert.equal(loadAgentPreference(env), 'claude');
});

test('Workspace.configure shows a clear warning and continues when saving the preference fails', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-ro-home');
  const blocker = join(tempDir('ws-ro-xdg'), 'not-a-dir');
  writeFileSync(blocker, 'x');
  const bin = fakeAgentBin({ claude: true, codex: true });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: blocker, PATH: `${bin}:/usr/bin:/bin` };

  const prior = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };

  const { workspace } = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.title, 'Where do you want to work?');
      const codexIndex = page.items.findIndex(item => item.label === 'Codex');
      assert.ok(codexIndex >= 0);
      return { kind: 'choose', index: codexIndex };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.match(page.lines.join('\n'), /Could not save your agent preference.*Continuing with this session only\./);
      assert.equal(page.summary?.[4]?.tag, 'Codex');
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  workspace.project(repo);
  await workspace.configure(prior.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {});
});

test('Workspace.configure preserves portable manual handoff on resume even when a user preference exists', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-manual-home');
  const xdg = tempDir('ws-manual-xdg');
  const bin = fakeAgentBin({ claude: true, codex: true });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin` };
  saveAgentPreference(env, 'codex');

  const prior = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.client = null;
  prior.mode = 'manual';
  prior.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };

  const { workspace, pages } = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[4]?.tag, 'Existing agent');
      return { kind: 'choose', index: 2 };
    },
  ]);
  workspace.project(repo);
  await workspace.configure(prior.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {}, prior);
  assert.equal(pages.some(page => page.kind === 'review'), true);
});

test('Workspace.configure skips Payment updates by default, shows the webhook guide on review, and preserves Advanced FIFO choices', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-delivery-home');
  const xdg = tempDir('ws-delivery-xdg');
  const bin = fakeAgentBin({ claude: true });
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin` };

  const fresh = newReceipt({ repo, program: 'integration', pid: process.pid }).context;
  const { workspace, pages } = scriptedWorkspace([
    skipSandbox,
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 2); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.field, 5);
      assert.equal(page.summary?.[3]?.tag, 'Webhook (default)');
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      const body = page.lines.join('\n');
      assert.ok(body.includes(WEBHOOK_GUIDE), body);
      assert.match(body, /HTTP POST webhook endpoint \(default\)/);
      return { kind: 'jump', index: 3 };
    },
    (page) => {
      assert.equal(page.field, 3);
      assert.equal(page.title, 'Payment updates (Advanced)');
      return { kind: 'choose', index: 1 };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint');
      assert.match(page.lines.join('\n'), /FIFO endpoint \(Advanced, your choice\)/);
      return { kind: 'choose', index: 2 };
    },
  ]);
  workspace.project(repo);
  await workspace.configure(fresh, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {});
  assert.equal(pages.filter(p => p.kind === 'review').length, 2);

  writeFileSync(join(repo, INTEGRATION_PLAN), [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Notification path | FIFO endpoint | developer | ordered processing |',
  ].join('\n'));
  const resumeContext = {
    ...fresh,
    choices: { products: 'charges' as const, integrationType: 'direct' as const, sdk: 'TypeScript' as const, notificationPath: 'webhook endpoint' as const },
    notificationSource: 'default' as const,
    straddleUsage: { capabilities: ['charges' as const], notifications: ['status_polling' as const], directApi: false, files: ['src/poll.ts'] },
  };
  const prior = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.client = 'claude';
  prior.mode = 'manual';
  prior.context = resumeContext;
  const resumed = scriptedWorkspace([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint · Plan');
      const body = page.lines.join('\n');
      assert.match(body, /FIFO endpoint \(Advanced, from saved plan\)/);
      assert.match(body, /status polling detected/i);
      return { kind: 'choose', index: 2 };
    },
  ]);
  resumed.workspace.project(repo);
  await resumed.workspace.configure(resumeContext, {
    repo, env, io: resumed.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: undefined,
  }, {}, prior);
});
