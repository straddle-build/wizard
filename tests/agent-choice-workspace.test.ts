import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WEBHOOK_GUIDE } from '../src/delivery.ts';
import { resume, start } from '../src/journey.ts';
import { INTEGRATION_PLAN } from '../src/programs.ts';
import { approvalHash } from '../src/progress.ts';
import { agentPreferencePath, loadAgentPreference, saveAgentPreference } from '../src/agent-choice.ts';
import { Workspace } from '../src/preview.ts';
import { loadReceipt, newReceipt, saveReceipt, type Receipt } from '../src/receipt.ts';
import { cliStore } from '../src/sandbox.ts';
import type { Action, Page } from '../src/workspace-screen.ts';
import { SKILLS_SOURCE, nextRepo, tempDir } from './helpers.ts';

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
      if (page.kind === 'busy') return;
      const handler = actions[cursor++];
      assert.ok(handler, `unexpected extra page #${cursor}: ${page.kind} "${page.title}"`);
      const action = handler(page);
      queueMicrotask(() => send(action));
    },
    release() { },
  });
  return { workspace, pages };
}

function skipSandbox(page: Page): Action {
  assert.equal(page.kind, 'menu');
  const index = ['Plan without credentials', 'Run Setup without a key', 'Use saved Straddle CLI login']
    .map((label) => page.items.findIndex((item) => item.label === label))
    .find((i) => i >= 0);
  assert.ok(index !== undefined && index >= 0, `expected sandbox skip or saved login option, got: ${page.items.map((i) => i.label).join(', ')}`);
  return { kind: 'choose', index };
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

test('Workspace.configure hands off to the agent that launched Wizard unless a mode was chosen or the Draft changes it', async () => {
  const repo = nextRepo();
  const handoff = async (launcher: NodeJS.ProcessEnv, opts: { mode?: 'auto' | 'manual'; savedMode?: 'auto'; pick?: boolean; client?: 'codex' } = {}) => {
    const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
    saved.mode = opts.savedMode ?? null;
    saved.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
    const { workspace, pages } = scriptedWorkspace([
      skipSandbox,
      ...(opts.pick ? [
        (): Action => ({ kind: 'jump', index: 5 }),
        (page: Page): Action => ({ kind: 'choose', index: page.items.findIndex(item => item.label === 'Launch agent') }),
      ] : []),
      page => {
        assert.equal(page.kind, 'review');
        return { kind: 'choose', index: 2 };
      },
    ]);
    workspace.project(repo);
    await workspace.configure(saved.context, {
      repo, env: { HOME: tempDir('ws-nested'), PATH: '/usr/bin:/bin', ...launcher }, io: workspace, exclude: [], offerLog: false,
      client: opts.client, mode: opts.mode, bundlePath: undefined,
    }, {}, saved);
    workspace.release();
    const review = pages.at(-1)!;
    return { mode: review.summary?.[5]?.tag, lines: review.lines.join('\n') };
  };

  for (const launcher of [
    { CLAUDE_CODE_SESSION_ID: 's' }, { CODEX_THREAD_ID: 't' }, { CURSOR_AGENT: '1' }, { OPENCODE: '1' },
    { PI_SESSION_ID: 'p' }, { OMP_BASH_SESSION: 'o@1' }, { ANTIGRAVITY_AGENT: '1' },
  ]) {
    const nested = await handoff(launcher);
    assert.equal(nested.mode, 'Use existing session');
    assert.match(nested.lines, /You're already in .+ Copy the handoff there instead of nesting a session/);
    assert.equal((await handoff(launcher, { mode: 'auto' })).mode, 'Launch agent');
  }
  const different = await handoff({ CLAUDE_CODE_SESSION_ID: 's' }, { client: 'codex' });
  assert.match(different.lines, /Copy the handoff into Codex/);
  assert.doesNotMatch(different.lines, /You're already in Claude/);
  const fromDraft = await handoff({ CODEX_THREAD_ID: 't' }, { client: 'codex', mode: 'manual' });
  assert.match(fromDraft.lines, /You're already in Codex/);
  assert.equal((await handoff({ CODEX_THREAD_ID: 't' }, { savedMode: 'auto' })).mode, 'Launch agent');
  assert.equal((await handoff({ CODEX_THREAD_ID: 't' }, { pick: true })).mode, 'Launch agent');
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

test('Workspace Advanced FIFO choice persists through save, receipt reload, and resume', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-fifo-save-home');
  const xdg = tempDir('ws-fifo-save-xdg');
  const bin = fakeAgentBin({});
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin` };

  const first = scriptedWorkspace([
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    skipSandbox,
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.field, 4);
      const idx = page.items.findIndex((i) => i.label === 'Use an existing agent');
      assert.ok(idx >= 0);
      return { kind: 'choose', index: idx };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'Webhook (default)');
      return { kind: 'jump', index: 3 };
    },
    (page) => { assert.equal(page.field, 3); return { kind: 'choose', index: 1 }; },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint');
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.kind, 'handoff'); return { kind: 'choose', index: 2 }; },
  ]);
  const startCode = await start('integration', {
    repo, env, io: first.workspace, workspace: first.workspace,
    exclude: [], offerLog: false, client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(startCode, 0);

  const loaded = loadReceipt(repo);
  assert.equal(loaded.kind, 'found');
  assert.equal(loaded.receipt.context.choices?.notificationPath, 'FIFO endpoint');
  assert.equal(loaded.receipt.context.notificationSource, 'developer');

  let resumedBody = '';
  const second = scriptedWorkspace([
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint');
      resumedBody = page.lines.join('\n');
      assert.match(resumedBody, /FIFO endpoint \(Advanced, your choice\)/);
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.kind, 'handoff'); return { kind: 'choose', index: 2 }; },
  ]);
  const resumeCode = await resume({
    repo, env, io: second.workspace, workspace: second.workspace,
    exclude: [], offerLog: false, client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(resumeCode, 0);

  const afterResume = loadReceipt(repo);
  assert.equal(afterResume.kind, 'found');
  assert.equal(afterResume.receipt.context.choices?.notificationPath, 'FIFO endpoint');
  assert.equal(afterResume.receipt.context.notificationSource, 'developer');
});

test('Workspace resume keeps confirmed plan sidebar parity, overrides saved Products and SDK from settled plan, enforces legacy adoption veto, and routes approved-plan transport edits back to Plan', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-plan-parity-home');
  const xdg = tempDir('ws-plan-parity-xdg');
  const bin = fakeAgentBin({ claude: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin`,
  };
  assert.equal(cliStore(repo, env).save?.('sk_sandbox_test'), true);

  writeFileSync(join(repo, 'straddle-setup.md'), '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n');
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | payouts | developer | disbursements |',
    '| 2 | Integration type | marketplace | developer | multi-party |',
    '| 3 | SDK | Go | developer | backend service |',
    '| 4 | Notification path | FIFO endpoint | developer | strict ordering |',
    '',
  ].join('\n');
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
  writeFileSync(join(repo, INTEGRATION_PLAN), approvedPlan);

  const prior = newReceipt({ repo, program: 'integration', pid: process.pid });
  prior.client = null;
  prior.mode = 'manual';
  prior.context.providers = [];
  prior.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  };
  prior.context.notificationSource = 'default';
  saveReceipt(prior);

  let handoffText = '';
  const revised = scriptedWorkspace([
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.deepEqual(page.summary?.slice(0, 4).map((i) => i.tag), ['Payouts only', 'Marketplace', 'Go', 'FIFO endpoint · Plan']);
      return { kind: 'jump', index: 3 };
    },
    (page) => { assert.equal(page.field, 3); return { kind: 'choose', index: 2 }; },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint · Plan');
      const body = page.lines.join('\n');
      assert.match(body, /saved plan records FIFO endpoint, while your draft chose Polling endpoint/);
      assert.match(body, /Start with straddle-plan\./);
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.kind, 'handoff');
      handoffText = page.lines.join('\n');
      return { kind: 'choose', index: 2 };
    },
  ]);
  const code = await resume({
    repo, env, io: revised.workspace, workspace: revised.workspace,
    exclude: [], offerLog: false, client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(code, 0);
  assert.match(handoffText, /Start at straddle-plan\./);
  const savedAfter = loadReceipt(repo);
  assert.equal(savedAfter.kind, 'found');
  assert.equal(savedAfter.receipt.context.choices?.products, 'payouts');
  assert.equal(savedAfter.receipt.context.choices?.sdk, 'Go');
  assert.equal(savedAfter.receipt.context.choices?.notificationPath, 'polling endpoint');
  assert.equal(savedAfter.receipt.context.notificationSource, 'developer');

  const setupPendingWsRepo = nextRepo();
  writeFileSync(join(setupPendingWsRepo, INTEGRATION_PLAN), approvedPlan);
  const pendingPrior = newReceipt({ repo: setupPendingWsRepo, program: 'integration', pid: process.pid });
  pendingPrior.client = null;
  pendingPrior.mode = 'manual';
  pendingPrior.context.providers = [];
  pendingPrior.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  };
  pendingPrior.context.notificationSource = 'default';
  saveReceipt(pendingPrior);
  let pendingHandoff = '';
  const pendingWs = scriptedWorkspace([
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    skipSandbox,
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'jump', index: 3 }; },
    (page) => { assert.equal(page.field, 3); return { kind: 'choose', index: 2 }; },
    (page) => {
      assert.equal(page.kind, 'review');
      const body = page.lines.join('\n');
      assert.match(body, /Wizard will start with Setup and revise Plan before Integrate\./);
      assert.match(body, /Start with straddle-setup\./);
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.equal(page.kind, 'menu'); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.kind, 'handoff');
      pendingHandoff = page.lines.join('\n');
      return { kind: 'choose', index: 2 };
    },
  ]);
  const pendingCode = await resume({
    repo: setupPendingWsRepo, env, io: pendingWs.workspace, workspace: pendingWs.workspace,
    exclude: [], offerLog: false, client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(pendingCode, 0);
  assert.match(pendingHandoff, /Straddle Wizard program: straddle-setup → straddle-plan\. Start at straddle-setup\./);
  assert.match(pendingHandoff, /Your session in your coding agent: Setup → Plan/);

  const adoptRepo = nextRepo();
  writeFileSync(join(adoptRepo, 'straddle-setup.md'), '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n');
  const legacyDraft = [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | inferred from src/charges.ts:4 | existing usage |',
    '',
  ].join('\n');
  const legacyClaimed = legacyDraft
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(legacyDraft)}`);
  writeFileSync(join(adoptRepo, INTEGRATION_PLAN), legacyClaimed);
  const adoptReceipt = newReceipt({ repo: adoptRepo, program: 'integration', pid: process.pid });
  adoptReceipt.client = 'claude';
  adoptReceipt.mode = 'manual';
  adoptReceipt.context.existingGoal = 'adopt';
  adoptReceipt.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  };
  adoptReceipt.context.notificationSource = 'default';
  const adoptXdg = tempDir('ws-adopt-xdg');
  const adoptEnv: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: adoptXdg, PATH: `${bin}:/usr/bin:/bin` };
  saveAgentPreference(adoptEnv, 'claude');
  const adoptRun = scriptedWorkspace([
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.ok(page.items.some((i) => i.label === 'Plan without credentials'), page.items.map((i) => i.label).join(', '));
      return skipSandbox(page);
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.title, 'Review your integration');
      assert.match(page.lines.join('\n'), /Start with straddle-plan\./);
      return { kind: 'choose', index: 2 };
    },
  ]);
  adoptRun.workspace.project(adoptRepo);
  await adoptRun.workspace.configure(adoptReceipt.context, {
    repo: adoptRepo, env: adoptEnv, io: adoptRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {}, adoptReceipt);
});
