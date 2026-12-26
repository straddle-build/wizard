import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { loadCachedRelease } from '../src/bundle.ts';
import { DASHBOARD_API_KEYS_URL } from '../src/dashboard.ts';
import { WEBHOOK_GUIDE } from '../src/delivery.ts';
import { discover } from '../src/discovery.ts';
import { IntegrationDraft, detectSdkForContext } from '../src/integration-draft.ts';
import { diagnoseSavedStop, resume, retryStep } from '../src/journey.ts';
import { Workspace } from '../src/preview.ts';
import { INTEGRATION_PLAN } from '../src/programs.ts';
import { approvalHash, formatRunStatus } from '../src/progress.ts';
import { loadReceipt, newReceipt, saveReceipt } from '../src/receipt.ts';
import { cliStore } from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { cells } from '../src/tui.ts';
import { Prompter } from '../src/ui.ts';
import type { CheckMessage } from '../src/workspace-check.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import { Numbered, type Action, type Page, type View } from '../src/workspace-screen.ts';
import { SKILLS_PLUGIN_VERSION, SKILLS_SOURCE, fakeClaude, nextRepo, releaseServer, tempDir } from './helpers.ts';

test('a product detour keeps the SDK and previews FIFO without selecting it', () => {
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript', integrationType: 'direct' });
  draft.highlights.notificationPath = 1;
  draft.jump('products');
  draft.choose('products', 1);
  assert.equal(draft.active, 'notificationPath');
  assert.equal(draft.answers.sdk, 'TypeScript');
  const editor = draft.editor('notificationPath');
  assert.equal(editor.title, 'Payment updates (Advanced)');
  const item = editor.items[editor.index]!;
  assert.equal(item.label, 'FIFO endpoint');
  assert.equal(item.tag, 'Advanced');
  assert.match(item.help!, /First in, first out/);
  assert.match(JSON.stringify(item), /payout.event.v1/);
  assert.equal(draft.answers.notificationPath, undefined);
  const webhook = editor.items[0]!;
  assert.equal(webhook.tag, 'Default');
  assert.ok(webhook.help!.includes(WEBHOOK_GUIDE));
  const polling = editor.items[2]!;
  assert.equal(polling.tag, 'Advanced');
  assert.match(polling.help!, /Never poll individual payment endpoints/);
});

test('pre-seeded default webhook skips field 4 while explicit Advanced selection marks developer provenance', () => {
  const draft = new IntegrationDraft({
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  }, { notificationSource: 'default' });
  assert.equal(draft.active, 'client');
  assert.equal(draft.summary()[3]!.tag, 'Webhook (default)');
  draft.jump('notificationPath');
  draft.choose('notificationPath', 1);
  assert.equal(draft.notificationSource, 'developer');
  assert.equal(draft.summary()[3]!.tag, 'FIFO endpoint');

  const detected = new IntegrationDraft({
    notificationPath: 'polling endpoint',
  }, { notificationSource: 'detected', detectedDeliveries: ['polling endpoint'] });
  assert.equal(detected.summary()[3]!.tag, 'Polling endpoint · In your code');
  const editor = detected.editor('notificationPath');
  assert.deepEqual(editor.items.map((item) => item.label), ['Webhook endpoint', 'FIFO endpoint', 'Polling endpoint']);
  assert.equal(editor.items[2]!.tag, 'In your code');
});

test('Workspace.configure resolves mixed endpoints beside a plan recommendation without looping, preserves developer FIFO over plan defaults, and persists only developer or default', async () => {
  const scripted = (handlers: Array<(page: Page) => Action>) => {
    let cursor = 0;
    const pages: Page[] = [];
    const workspace = new Workspace({
      show(page, send) {
        pages.push(structuredClone(page));
        if (page.kind === 'busy') return;
        const handler = handlers[cursor++];
        assert.ok(handler, `unexpected extra page #${cursor}: ${page.kind} "${page.title}"`);
        queueMicrotask(() => send(handler(page)));
      },
      release() { },
    });
    return { workspace, pages };
  };
  const skipSandbox = (page: Page): Action => ({ kind: 'choose', index: page.items.length - 1 });
  const env: NodeJS.ProcessEnv = { HOME: tempDir('ws-delivery-home'), PATH: '/usr/bin:/bin' };
  const recPlan = [
    '# Straddle integration plan',
    '- Plan state: Draft',
    '- Approval: none',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Notification path | webhook endpoint | assumption (default) | default |',
  ].join('\n');

  const mixedRepo = nextRepo();
  writeFileSync(join(mixedRepo, INTEGRATION_PLAN), recPlan);
  const mixedReceipt = newReceipt({ repo: mixedRepo, program: 'integration', pid: process.pid });
  mixedReceipt.client = null;
  mixedReceipt.mode = 'manual';
  mixedReceipt.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  };
  mixedReceipt.context.notificationSource = 'default';
  mixedReceipt.context.straddleUsage = {
    capabilities: ['charges'],
    notifications: ['webhook', 'polling_endpoint'],
    directApi: false,
    files: ['src/webhooks.ts', 'src/poll.ts'],
  };
  const mixedRun = scripted([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.title, 'Resolve payment updates');
      assert.equal(page.items[0]!.label, 'Edit payment updates');
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 3);
      assert.equal(page.items.length, 3);
      return { kind: 'choose', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.title, 'Review your integration');
      assert.equal(page.items[0]!.label, 'Check skills');
      assert.match(page.lines.join('\n'), /Polling endpoint \(Advanced, your choice\)/);
      assert.match(page.lines.join('\n'), /Your choice is kept; confirm and update the plan/);
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      return { kind: 'choose', index: 0 };
    },
  ]);
  mixedRun.workspace.project(mixedRepo);
  const mixedResult = await mixedRun.workspace.configure(mixedReceipt.context, {
    repo: mixedRepo, env, io: mixedRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}, mixedReceipt);
  assert.ok(mixedResult);
  assert.equal(mixedResult.choices.notificationPath, 'polling endpoint');
  assert.equal(mixedResult.notificationSource, 'developer');

  const devFifoRepo = nextRepo();
  writeFileSync(join(devFifoRepo, INTEGRATION_PLAN), recPlan);
  const devFifoReceipt = newReceipt({ repo: devFifoRepo, program: 'integration', pid: process.pid });
  devFifoReceipt.client = null;
  devFifoReceipt.mode = 'manual';
  devFifoReceipt.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'FIFO endpoint',
  };
  devFifoReceipt.context.notificationSource = 'developer';
  const devFifoRun = scripted([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'FIFO endpoint');
      const body = page.lines.join('\n');
      assert.match(body, /FIFO endpoint \(Advanced, your choice\)/);
      assert.match(body, /saved plan recommends HTTP POST webhook endpoint, while you chose FIFO endpoint/);
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  devFifoRun.workspace.project(devFifoRepo);
  const devFifoResult = await devFifoRun.workspace.configure(devFifoReceipt.context, {
    repo: devFifoRepo, env, io: devFifoRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}, devFifoReceipt);
  assert.ok(devFifoResult);
  assert.equal(devFifoResult.choices.notificationPath, 'FIFO endpoint');
  assert.equal(devFifoResult.notificationSource, 'developer');

  const detectedRepo = nextRepo();
  const detectedReceipt = newReceipt({ repo: detectedRepo, program: 'integration', pid: process.pid });
  detectedReceipt.client = null;
  detectedReceipt.mode = 'manual';
  detectedReceipt.context.choices = {
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
  };
  detectedReceipt.context.notificationSource = 'default';
  detectedReceipt.context.straddleUsage = {
    capabilities: ['charges'],
    notifications: ['polling_endpoint'],
    directApi: false,
    files: ['src/poll.ts'],
  };
  const detectedRun = scripted([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[3]?.tag, 'Polling endpoint · In your code');
      assert.match(page.lines.join('\n'), /Polling endpoint \(found in your code: src\/poll\.ts\)/);
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  detectedRun.workspace.project(detectedRepo);
  const detectedResult = await detectedRun.workspace.configure(detectedReceipt.context, {
    repo: detectedRepo, env, io: detectedRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}, detectedReceipt);
  assert.ok(detectedResult);
  assert.equal(detectedResult.choices.notificationPath, 'webhook endpoint');
  assert.equal(detectedResult.notificationSource, 'default');
});

test('detectSdkForContext resolves declared Straddle SDKs, maps supported languages, and follows developer language overrides', () => {
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
  }), 'TypeScript');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'github.com/straddle-build/straddle-go/v2', version: 'v2.0.0', manifest: 'go.mod' },
  }), 'Go');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'straddle-go', version: '', manifest: 'go.mod' },
  }), 'Go');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'Straddle', version: '1.0.0', manifest: 'App.csproj' },
  }), 'C#');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'straddle', version: '1.0.0', manifest: 'Gemfile' },
  }), 'Ruby');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'straddle', version: '1.0.0', manifest: 'app.gemspec' },
  }), 'Ruby');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'straddle', version: '1.0.0', manifest: 'pyproject.toml' },
  }), 'Python');
  assert.equal(detectSdkForContext({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'straddle', version: '1.0.0', manifest: 'requirements.txt' },
  }), 'Python');

  assert.equal(detectSdkForContext({ language: { value: 'TypeScript', source: 'detected' } }), 'TypeScript');
  assert.equal(detectSdkForContext({ language: { value: 'JavaScript', source: 'detected' } }), 'TypeScript');
  assert.equal(detectSdkForContext({ language: { value: 'Python', source: 'detected' } }), 'Python');
  assert.equal(detectSdkForContext({ language: { value: 'Ruby', source: 'detected' } }), 'Ruby');
  assert.equal(detectSdkForContext({ language: { value: 'C#', source: 'detected' } }), 'C#');
  assert.equal(detectSdkForContext({ language: { value: 'Go', source: 'detected' } }), 'Go');
  for (const unsupported of ['Java', 'PHP', 'Rust', 'Other', 'unknown']) {
    assert.equal(detectSdkForContext({ language: { value: unsupported, source: 'detected' } }), undefined, unsupported);
  }

  assert.equal(detectSdkForContext({
    language: { value: 'Python', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
  }), 'Python');
  assert.equal(detectSdkForContext({
    language: { value: 'Other', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
  }), undefined);
});

test('IntegrationDraft tracks detected SDK provenance, updates on language change, and preserves explicit developer SDK choices', () => {
  const draft = new IntegrationDraft({
    products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint',
    client: 'existing', mode: 'manual',
  }, { sdkSource: 'detected', notificationSource: 'default' });
  assert.equal(draft.active, 'review');
  assert.equal(draft.summary()[2]!.tag, 'TypeScript (detected)');

  draft.setDetectedSdk('Python');
  assert.equal(draft.answers.sdk, 'Python');
  assert.equal(draft.sdkSource, 'detected');
  assert.equal(draft.summary()[2]!.tag, 'Python (detected)');
  assert.equal(draft.active, 'review');

  draft.setDetectedSdk(undefined);
  assert.equal(draft.answers.sdk, undefined);
  assert.equal(draft.summary()[2]!.tag, 'Choose');
  assert.equal(draft.active, 'sdk');

  draft.choose('sdk', 2);
  assert.equal(draft.answers.sdk, 'Ruby');
  assert.equal(draft.sdkSource, 'developer');
  assert.equal(draft.summary()[2]!.tag, 'Ruby');
  assert.equal(draft.active, 'review');

  draft.setDetectedSdk('Python');
  assert.equal(draft.answers.sdk, 'Ruby');
  assert.equal(draft.sdkSource, 'developer');
  draft.setDetectedSdk(undefined);
  assert.equal(draft.answers.sdk, 'Ruby');
  assert.equal(draft.active, 'review');
});

test('Workspace.configure skips auto-detected SDK, asks when unsupported, updates on language corrections, and keeps explicit SDK overrides', async () => {
  const scripted = (handlers: Array<(page: Page) => Action>) => {
    let cursor = 0;
    const pages: Page[] = [];
    const workspace = new Workspace({
      show(page, send) {
        pages.push(structuredClone(page));
        if (page.kind === 'busy') return;
        const handler = handlers[cursor++];
        assert.ok(handler, `unexpected extra page #${cursor}: ${page.kind} "${page.title}"`);
        queueMicrotask(() => send(handler(page)));
      },
      release() { },
    });
    return { workspace, pages };
  };
  const skipSandbox = (page: Page): Action => ({ kind: 'choose', index: page.items.length - 1 });
  const env: NodeJS.ProcessEnv = { HOME: tempDir('ws-sdk-home'), PATH: '/usr/bin:/bin' };

  // Auto-detected TypeScript repo skips field 2 (SDK) and returns sdkSource: 'detected'.
  const tsRepo = nextRepo();
  const tsContext = newReceipt({ repo: tsRepo, program: 'integration', pid: process.pid }).context;
  tsContext.language = { value: 'TypeScript', source: 'detected' };
  const tsRun = scripted([
    skipSandbox,
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 0);
      assert.equal(page.summary?.[2]?.tag, 'TypeScript (detected)');
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 1);
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 4);
      return { kind: 'choose', index: page.items.findIndex((item) => item.label === 'Use an existing agent') };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[2]?.tag, 'TypeScript (detected)');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  tsRun.workspace.project(tsRepo);
  const tsResult = await tsRun.workspace.configure(tsContext, {
    repo: tsRepo, env, io: tsRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {});
  assert.ok(tsResult);
  assert.equal(tsResult.choices.sdk, 'TypeScript');
  assert.equal(tsResult.sdkSource, 'detected');
  assert.equal(tsRun.pages.some((page) => page.kind === 'edit' && page.field === 2), false);

  // Unsupported language (Rust) asks field 2 (SDK) and records sdkSource: 'developer'.
  const rustRepo = nextRepo();
  const rustContext = newReceipt({ repo: rustRepo, program: 'integration', pid: process.pid }).context;
  rustContext.language = { value: 'Rust', source: 'detected' };
  const rustRun = scripted([
    skipSandbox,
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 2);
      assert.equal(page.summary?.[2]?.tag, 'Choose');
      return { kind: 'choose', index: 4 };
    },
    (page) => {
      assert.equal(page.field, 4);
      return { kind: 'choose', index: page.items.findIndex((item) => item.label === 'Use an existing agent') };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[2]?.tag, 'Go');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  rustRun.workspace.project(rustRepo);
  const rustResult = await rustRun.workspace.configure(rustContext, {
    repo: rustRepo, env, io: rustRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {});
  assert.ok(rustResult);
  assert.equal(rustResult.choices.sdk, 'Go');
  assert.equal(rustResult.sdkSource, 'developer');

  // Correcting Language TypeScript -> Python updates auto-detected SDK; correcting to Other clears it so Wizard asks;
  // picking an explicit SDK then protects it from further Language corrections.
  const corrRepo = nextRepo();
  const corrContext = newReceipt({ repo: corrRepo, program: 'integration', pid: process.pid }).context;
  corrContext.language = { value: 'TypeScript', source: 'detected' };
  const corrections: Array<() => void> = [
    () => { corrContext.language = { value: 'Python', source: 'developer' }; },
    () => { corrContext.language = { value: 'Other', source: 'developer' }; },
    () => { corrContext.language = { value: 'Go', source: 'developer' }; },
  ];
  let correctionStep = 0;
  const corrRun = scripted([
    skipSandbox,
    (page) => {
      assert.equal(page.field, 0);
      assert.equal(page.summary?.[2]?.tag, 'TypeScript (detected)');
      return { kind: 'correct' };
    },
    (page) => {
      assert.equal(page.field, 0);
      assert.equal(page.summary?.[2]?.tag, 'Python (detected)');
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.field, 4);
      return { kind: 'choose', index: page.items.findIndex((item) => item.label === 'Use an existing agent') };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[2]?.tag, 'Python (detected)');
      return { kind: 'correct' };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 2);
      assert.equal(page.summary?.[2]?.tag, 'Choose');
      return { kind: 'choose', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[2]?.tag, 'Ruby');
      return { kind: 'correct' };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.summary?.[2]?.tag, 'Ruby');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  corrRun.workspace.project(corrRepo);
  const corrResult = await corrRun.workspace.configure(corrContext, {
    repo: corrRepo, env, io: corrRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {}, undefined, async () => { corrections[correctionStep++]?.(); });
  assert.ok(corrResult);
  assert.equal(corrResult.choices.sdk, 'Ruby');
  assert.equal(corrResult.sdkSource, 'developer');
});

test('the workspace result uses the current launch command to continue a saved run', async t => {
  const repo = nextRepo();
  saveReceipt(newReceipt({ repo, program: 'plan', pid: process.pid }));
  const workspace = new Workspace({
    show(page, send) {
      assert.match(page.lines.join('\n'), /Run straddle wizard to continue from the saved files/);
      assert.ok(page.statusLines?.includes('Waiting on you: Yes — Run straddle wizard to continue from the saved files.'));
      send({ kind: 'choose', index: 0 });
    },
    release() { },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  await workspace.result(0, { STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
});

test('Sandbox verification needs consent and does not authorize a save', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  for (const verify of [false, true]) {
    const result = await connectSandbox(async page => {
      if (page.keyIndex !== undefined) return { kind: 'input', value: 'fixture-key' };
      if (page.title === 'Check Sandbox access?') {
        assert.equal(request.mock.callCount(), 0);
        assert.equal(page.items?.[1]?.label, 'Skip verification');
        return { kind: 'choose', index: verify ? 0 : 1 };
      }
      if (page.kind === 'busy') return new Promise<never>(() => { });
      assert.equal(page.title, 'Sandbox verified · Embed');
      return { kind: 'choose', index: 0 };
    }, homedir(), {}, { setup: true, plan: true });
    assert.equal(request.mock.callCount(), Number(verify));
    assert.equal(result?.session.access, verify ? 'Embed' : undefined);
    assert.equal(result?.save, undefined);
  }
});

test('CLI credentials cannot be saved inside the project or to an override', () => {
  assert.equal(cliStore(homedir(), {}).save, undefined);
  assert.equal(cliStore(process.cwd(), { STRADDLE_CONFIG: 'local.toml' }).save, undefined);
});

test('numbered input isolates paste, returns on Esc and restores raw mode on Ctrl+C', async (t) => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered();
  t.after(() => { screen.release(); Object.defineProperty(process, 'stdin', original); });
  const output = t.mock.method(process.stdout, 'write', () => true);
  const actions: Action[] = [];
  let onAction: (() => void) | undefined;
  const nextAction = () => new Promise<void>(resolve => { onAction = resolve; });
  const page = { kind: 'menu' as const, title: 'Choose', project: '', stack: '', lines: [], index: 0, items: [{ label: 'Continue' }] };
  const send = (action: Action) => {
    actions.push(action);
    onAction?.();
    onAction = undefined;
  };
  screen.show(page, send);
  input.emit('data', '\x1b[200~1\r\x1b[201~');
  assert.deepEqual(actions, []);
  const escaped = nextAction();
  input.emit('data', '\x1b');
  await escaped;
  screen.show({ ...page, keyIndex: 0 }, send);
  input.emit('data', '\x1b[200~fixture-');
  input.emit('data', 'secret\x1b[201~');
  assert.deepEqual(actions, [{ kind: 'back' }, { kind: 'input', value: 'fixture-secret' }]);
  assert.ok(!output.mock.calls.some(call => String(call.arguments[0]).includes('fixture-secret')));
  let interrupted = false;
  process.once('SIGINT', () => { interrupted = true; });
  input.emit('data', '\x03');
  assert.equal(interrupted, true);
  assert.equal(input.isRaw, false);
});

test('a split paste cannot approve a new confirmation across the readiness drain', async t => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  t.after(() => { process.env = env; });
  const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const screen = new Numbered({ stdin, stdout: new PassThrough() });
  t.after(() => screen.release());
  const actions: Action[] = [];
  const page = { title: 'Download?', project: '', stack: '', lines: [], index: 0, items: [{ label: 'Download' }] };
  screen.show({ ...page, kind: 'busy' }, action => actions.push(action));
  stdin.write('\x1b[20');
  const draining = screen.discardInput();
  stdin.write('0~');
  await draining;
  screen.show({ ...page, kind: 'menu' }, action => actions.push(action));
  stdin.write('\r');
  stdin.write('\x1b[201~');
  stdin.write(Buffer.from([13, 0xe2]));
  stdin.write(Buffer.from([0x82, 0xac]));
  assert.deepEqual(actions, []);
  stdin.write('\x15');
  stdin.write('\r');
  assert.deepEqual(actions, [{ kind: 'choose', index: 0 }]);

  const next = screen.discardInput();
  stdin.write('\x1b');
  await next;
  screen.show({ ...page, kind: 'menu', items: [...page.items, { label: 'Cancel' }] }, action => actions.push(action));
  stdin.write('2');
  stdin.write('\r');
  assert.deepEqual(actions.at(-1), { kind: 'choose', index: 1 });
});

test('numbered catalog search selects the original row, protects empty results and clears with /', t => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered();
  t.after(() => { screen.release(); Object.defineProperty(process, 'stdin', original); });
  let out = '';
  t.mock.method(process.stdout, 'write', (s: string | Uint8Array) => { out += String(s); return true; });
  const actions: Action[] = [];
  const show = () => screen.show({
    kind: 'menu', title: 'Install or configure an agent', project: '', stack: '', lines: [], index: 0,
    items: [{ label: 'Pi' }, { label: 'Google Antigravity CLI', hint: 'Start with agy' }],
  }, action => actions.push(action));
  const line = (s: string) => { input.emit('data', s); input.emit('data', '\r'); };
  show();
  line('/other');
  line('1');
  assert.match(out, /No matches/);
  assert.deepEqual(actions, []);
  out = '';
  line('/AGY');
  assert.match(out, /1\) Google Antigravity CLI/);
  assert.doesNotMatch(out, /1\) Pi/);
  line('1');
  assert.deepEqual(actions, [{ kind: 'choose', index: 1 }]);
  show();
  line('/agy');
  line('/');
  line('1');
  assert.deepEqual(actions.at(-1), { kind: 'choose', index: 0 });
});

test('Numbered report screens and section workspaces lay out Markdown tables within terminal width and sanitize escapes', (t) => {
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const origIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const origCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const origTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 50 });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  const screen = new Numbered();
  t.after(() => {
    screen.release();
    Object.defineProperty(process, 'stdin', origIn);
    if (origCols) Object.defineProperty(process.stdout, 'columns', origCols);
    else delete (process.stdout as { columns?: number }).columns;
    if (origTty) Object.defineProperty(process.stdout, 'isTTY', origTty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });
  let out = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => { out += String(chunk); return true; });
  const reportMd = [
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Sandbox key | Missing \x1b]0;unsafe\x07\x1b[31mSTRADDLE_API_KEY\x1b[0m | Checked shell environment |',
    '',
    '- [ ] Configure Sandbox credentials',
  ].join('\n');

  screen.show({
    kind: 'info', title: 'Run report', project: 'shop', stack: '', lines: [],
    blocks: ['Setup report (straddle-setup.md)', { markdown: reportMd }],
    items: [], index: 0,
  }, () => { });
  screen.release();
  for (const row of out.split('\n')) {
    if (row.includes('┌') || row.includes('┐')) assert.match(row, /┌[─┬]+┐/);
    if (row.includes('└') || row.includes('┘')) assert.match(row, /└[─┴]+┘/);
    if (/[┌├└│]/.test(row)) assert.ok(cells(row) <= 50, `table exceeded 50 columns: ${row}`);
  }
  assert.match(out, /☐ Configure Sandbox credentials/);
  assert.doesNotMatch(out, /unsafe|\x1b\]0;/);

  out = '';
  const sectionWorkspace = new Workspace({ show() { }, release() { } }, 'Audit');
  sectionWorkspace.say('Audit report (straddle-audit-report.md)');
  sectionWorkspace.sayMarkdown(reportMd);
  sectionWorkspace.release();
  for (const row of out.split('\n')) {
    if (row.includes('┌') || row.includes('┐')) assert.match(row, /┌[─┬]+┐/);
    if (row.includes('└') || row.includes('┘')) assert.match(row, /└[─┴]+┘/);
    if (/[┌├└│]/.test(row)) assert.ok(cells(row) <= 50, `section table exceeded 50 columns: ${row}`);
  }
  assert.match(out, /Audit report \(straddle-audit-report\.md\)/);
  assert.match(out, /☐ Configure Sandbox credentials/);
  assert.doesNotMatch(out, /unsafe|\x1b\]0;/);
});

test('Numbered preserves multilingual UTF-8 paste split at arbitrary bytes and bracket markers without auto-submitting', async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  const question = 'How do I reconcile €50 Cafe\u0301 naïve 支払 платёж?';
  const payload = Buffer.concat([Buffer.from('\x1b[200~'), Buffer.from(question, 'utf8'), Buffer.from('\x1b[201~')]);
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 152, rows: 24 });
  const screen = new Numbered({ stdin: input, stdout: output });
  let sigints = 0;
  const onSigint = () => { sigints++; };
  process.on('SIGINT', onSigint);
  t.after(() => { screen.release(); process.off('SIGINT', onSigint); process.env = env; });
  const homePage = () => ({
    kind: 'home' as const, title: 'Straddle Wizard', project: 'No project selected', stack: '', lines: [], index: 0,
    items: [{ label: 'Ask' }, { label: 'Build an integration' }],
    home: { draft: '', placeholder: '', suggest: () => ({}) },
  });

  for (const chunkSize of [7, 1]) {
    const actions: Action[] = [];
    screen.show(homePage(), action => actions.push(action));
    for (let i = 0; i < payload.length; i += chunkSize) {
      input.write(payload.subarray(i, i + chunkSize));
      if (chunkSize === 1) await sleep(1);
    }
    await sleep(50);
    assert.deepEqual(actions, [], `chunkSize=${chunkSize} auto-submitted`);
    input.write(Buffer.from('\r'));
    assert.deepEqual(actions, [{ kind: 'input', value: question }]);
  }

  const menuActions: Action[] = [];
  screen.show({
    kind: 'menu', title: 'Approve?', project: '', stack: '', lines: [], index: 0,
    items: [{ label: 'Apply' }, { label: 'Cancel' }],
  }, action => menuActions.push(action));
  for (const part of [Buffer.from('\x1b'), Buffer.from('[20'), Buffer.from('0~1'), Buffer.from('\r'), Buffer.from('\x03'), Buffer.from('\x1b'), Buffer.from('[201~\r')]) {
    input.write(part);
    await sleep(5);
  }
  await sleep(50);
  assert.deepEqual(menuActions, []);
  assert.equal(sigints, 0);

  const homeActions: Action[] = [];
  screen.show(homePage(), action => homeActions.push(action));
  input.write(Buffer.from('\n'));
  input.write(Buffer.from('\r'));
  input.write(Buffer.from('2\n'));
  assert.deepEqual(homeActions, []);
  input.write(Buffer.from('\x7f'));
  input.write(Buffer.from('a\x1b[200~bc\x1b'));
  await sleep(50);
  input.write(Buffer.from('[201~d'));
  await sleep(20);
  assert.deepEqual(homeActions, []);
  input.write(Buffer.from('\r'));
  assert.deepEqual(homeActions, [{ kind: 'input', value: 'abcd' }]);

  const secretActions: Action[] = [];
  screen.show({
    kind: 'secret', title: 'Sandbox API key', project: '', stack: '', lines: [], index: 0, items: [],
  }, action => secretActions.push(action));
  input.write(Buffer.from('\x1b[200~' + 'k'.repeat(5000) + '\x1b[20'));
  await sleep(10);
  input.write(Buffer.from('1~\r'));
  await sleep(20);
  assert.deepEqual(secretActions, []);
  input.write(Buffer.from('\r'));
  assert.equal(secretActions.length, 1);
  assert.equal(secretActions[0]!.kind, 'input');
  assert.ok(secretActions[0]!.kind === 'input' && secretActions[0]!.value.length > 4096);

  const eofActions: Action[] = [];
  screen.show(homePage(), action => eofActions.push(action));
  input.write(Buffer.from('\x04'));
  assert.deepEqual(eofActions, [{ kind: 'back' }]);
  screen.release();
  assert.equal(input.isRaw, false);
});

test('Workspace preserves startup typing on initial Home while discarding typeahead before decisions and after release', { timeout: 10000 }, async (t) => {
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color' };
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const origIn = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  const screen = new Numbered({ stdin: input, stdout: output });
  const workspace = new Workspace(screen, 'Home');
  t.after(() => {
    workspace.release();
    Object.defineProperty(process, 'stdin', origIn);
    process.env = env;
  });

  let out = '';
  output.on('data', chunk => { out += String(chunk); });
  input.write(Buffer.from('How do holds work?\n'));
  const homeEnv = { PATH: '', HOME: process.cwd(), STRADDLE_WIZARD_OFFLINE: '1' };
  const homeDone = workspace.home({ repo: process.cwd(), env: homeEnv, bundlePath: undefined }, async () => { });
  const waitFor = async (text: string) => {
    while (!out.includes(text)) await sleep(10, undefined, { signal: t.signal });
  };
  await waitFor('How do holds work?');
  assert.doesNotMatch(out, /No agent ready for Ask/);
  input.write(Buffer.from('\r'));
  await setImmediate();
  input.write(Buffer.from('1'));
  input.write(Buffer.from('\r'));
  await waitFor('No agent ready for Ask');
  await sleep(30);
  assert.doesNotMatch(out.slice(out.indexOf('No agent ready for Ask')), /0 Exit:/);
  out = '';
  input.write(Buffer.from('\x03'));
  await waitFor('0 Exit:');
  input.write(Buffer.from('\x1b'));
  await sleep(50);
  input.write(Buffer.from('\x1b'));
  assert.equal(await homeDone, 0);

  workspace.release();
  out = '';
  input.write(Buffer.from('stale'));
  const reopened = workspace.home({ repo: process.cwd(), env: homeEnv, bundlePath: undefined }, async () => { });
  await waitFor('0 Exit:');
  await sleep(20);
  assert.doesNotMatch(out, /stale/);
  input.write(Buffer.from('\x1b'));
  assert.equal(await reopened, 0);

  const decisionScreen = new Numbered({ stdin: input, stdout: output });
  const decisionWorkspace = new Workspace(decisionScreen, 'Build');
  t.after(() => decisionWorkspace.release());
  out = '';
  input.write(Buffer.from('1\r'));
  let picked: boolean | null | undefined;
  const choice = decisionWorkspace.choose('Apply?', [{ label: 'Apply', value: true }, { label: 'Cancel', value: false }], 0)
    .then(value => { picked = value; return value; });
  await waitFor('Choose [1]');
  await sleep(30);
  assert.equal(picked, undefined, 'startup typeahead submitted an initial decision');
  input.write(Buffer.from('2'));
  input.write(Buffer.from('\r'));
  assert.equal(await choice, false);
});

test('connectSandbox orders saved Straddle CLI login before Enter a Sandbox key and never auto-opens a browser', async () => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const home = tempDir('cli-first-order');
  const config = join(home, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: {}, input: 'sk_test_saved_fixture' }).status, 0);
  const repo = nextRepo();
  const opened: string[] = [];
  let seen!: View;
  const result = await connectSandbox(async page => {
    seen = page;
    const savedIndex = page.items!.findIndex(item => item.label === 'Use saved Straddle CLI login');
    return { kind: 'choose', index: savedIndex };
  }, repo, { HOME: home, USERPROFILE: home }, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  const labels = seen.items!.map(item => item.label);
  assert.deepEqual(labels, [
    'Sign in with Straddle (opens browser)',
    'Use saved Straddle CLI login',
    'Enter a Sandbox key',
    'Open Dashboard API keys',
    'Run Setup without a key',
    'Plan without credentials',
  ]);
  assert.equal(seen.keyIndex, 2);
  assert.deepEqual(opened, []);
  assert.deepEqual(result, { session: { kind: 'saved' } });
});

test('connectSandbox opens Dashboard API keys only on explicit choice and returns to key entry or menu without restarting', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const repo = nextRepo();
  const env = { HOME: tempDir('sandbox-open-keys') };
  const opened: string[] = [];
  const titles: string[] = [];
  let openVisits = 0;
  const result = await connectSandbox(async page => {
    titles.push(page.title);
    if (page.keyIndex !== undefined) {
      const openIndex = page.items!.findIndex(item => item.label === 'Open Dashboard API keys');
      assert.ok(openIndex > page.keyIndex);
      return { kind: 'choose', index: openIndex };
    }
    if (page.title === 'Dashboard API keys') {
      openVisits++;
      const body = page.lines!.join('\n');
      assert.ok(body.includes(DASHBOARD_API_KEYS_URL));
      assert.match(body, /Sandbox/);
      assert.match(body, /account/i);
      assert.doesNotMatch(body, /Production/i);
      return { kind: 'choose', index: openVisits === 1 ? 1 : 0 };
    }
    if (page.kind === 'secret') {
      const body = page.lines!.join('\n');
      assert.ok(body.includes(DASHBOARD_API_KEYS_URL));
      assert.match(body, /Sandbox/);
      assert.match(body, /account/i);
      return { kind: 'input', value: 'fixture-key' };
    }
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    assert.equal(page.title, 'Sandbox verified · Embed');
    return { kind: 'choose', index: 0 };
  }, repo, env, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL, DASHBOARD_API_KEYS_URL]);
  assert.deepEqual(titles, [
    'Set up Sandbox first',
    'Dashboard API keys',
    'Set up Sandbox first',
    'Dashboard API keys',
    'Sandbox API key',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox verified · Embed',
  ]);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result?.session.access, 'Embed');
});

test('verify failure recovery offers opt-in Dashboard API keys and returns directly to key entry without starting over', async t => {
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempt++;
    if (attempt === 1) return Response.json({ error: 'unauthorized' }, { status: 401 });
    return Response.json({ data: [] }, { status: 200 });
  });
  const repo = nextRepo();
  const env = { HOME: tempDir('sandbox-verify-recover') };
  const opened: string[] = [];
  const titles: string[] = [];
  const result = await connectSandbox(async page => {
    titles.push(page.title);
    if (page.keyIndex !== undefined) return { kind: 'input', value: 'bad-key' };
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    if (page.title === 'Sandbox · Not verified') {
      assert.deepEqual(opened, []);
      assert.ok(page.lines!.join('\n').includes(DASHBOARD_API_KEYS_URL));
      const openIndex = page.items!.findIndex(item => item.label === 'Open Dashboard API keys');
      assert.ok(openIndex >= 0);
      return { kind: 'choose', index: openIndex };
    }
    if (page.title === 'Dashboard API keys') {
      assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
      return { kind: 'choose', index: 0 };
    }
    if (page.kind === 'secret') return { kind: 'input', value: 'good-key' };
    assert.equal(page.title, 'Sandbox verified · Embed');
    assert.equal(page.statusLines?.[1], 'Now: Confirming whether to save the Sandbox key');
    assert.ok(page.items?.some(item => item.label === 'Save for Straddle CLI…'));
    return { kind: 'choose', index: 0 };
  }, repo, env, { setup: true, plan: true }, { openUrl: url => { opened.push(url); } });

  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
  assert.deepEqual(titles, [
    'Set up Sandbox first',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox · Not verified',
    'Dashboard API keys',
    'Sandbox API key',
    'Check Sandbox access?',
    'Checking Sandbox access…',
    'Sandbox verified · Embed',
  ]);
  assert.equal(result?.session.access, 'Embed');
});

test('Prompter.connectSandbox supports opt-in Open Dashboard API keys in --plain numbered mode', { timeout: 10000 }, async t => {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let out = '';
  output.on('data', chunk => { out += String(chunk); });
  const prompter = new Prompter(input, output, true);
  const opened: string[] = [];
  const waitFor = async (text: string) => {
    while (!out.includes(text)) await sleep(10, undefined, { signal: t.signal });
  };
  const typeLine = (value: string) => {
    if (value) input.write(value);
    input.write('\r');
  };
  const pending = prompter.connectSandbox(
    nextRepo(),
    { HOME: tempDir('plain-connect-sandbox') },
    { setup: true, plan: true },
    { openUrl: url => { opened.push(url); } },
  );
  await waitFor('0 Back:');
  assert.ok(out.includes('1) Sign in with Straddle (opens browser)'));
  assert.ok(out.includes('3) Open Dashboard API keys'));
  assert.ok(out.includes('5) Plan without credentials'));
  assert.deepEqual(opened, []);
  out = '';
  typeLine('3');
  await waitFor('0 Back:');
  assert.deepEqual(opened, [DASHBOARD_API_KEYS_URL]);
  assert.ok(out.includes(`Opened ${DASHBOARD_API_KEYS_URL}.`));
  assert.match(out, /Select Sandbox and the matching account in the Dashboard\./);
  out = '';
  typeLine('1');
  await waitFor('Key (hidden)');
  out = '';
  typeLine('fixture-plain-key');
  await waitFor('0 Back:');
  assert.ok(out.includes('Check Sandbox access?'));
  typeLine('2');
  const connection = await pending;
  assert.deepEqual(connection, { session: { kind: 'setup' } });
});

function scriptedWorkspace(t: TestContext, handlers: Array<(page: Page) => Action>, section?: string) {
  let cursor = 0;
  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      const handler = handlers[cursor++];
      assert.ok(handler, `unexpected extra page #${cursor}: ${page.kind} "${page.title}"`);
      send(handler(page));
    },
    release() { },
  }, section);
  t.after(() => workspace.release());
  return workspace;
}

const skipSandboxConnection = (page: Page): Action => ({ kind: 'choose', index: page.items.length - 1 });

test('reverting an edited Direct model lets a new Embed connection ask for the platform model', async t => {
  const repo = nextRepo();
  const home = tempDir('ws-model-revert');
  const env = { HOME: home, USERPROFILE: home, PATH: '' };
  const context = newReceipt({ repo, program: 'integration', pid: process.pid }).context;
  context.language = { value: 'TypeScript', source: 'detected' };
  const statuses = [403, 200, 200];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }, { status: statuses.shift() }));
  const verify = [
    (): Action => ({ kind: 'input', value: 'test-only' }),
    (): Action => ({ kind: 'choose', index: 0 }),
    (): Action => ({ kind: 'choose', index: 0 }),
  ];
  const workspace = scriptedWorkspace(t, [
    ...verify,
    page => {
      assert.equal(page.draftView?.model, 'direct');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'jump', index: 1 }),
    () => ({ kind: 'choose', index: 1 }),
    page => {
      assert.equal(page.draftView?.model, 'SaaS');
      assert.equal(page.draftView?.dirty, true);
      return { kind: 'revert' };
    },
    page => {
      assert.equal(page.draftView?.model, 'direct');
      assert.equal(page.draftView?.dirty, false);
      return { kind: 'sandbox' };
    },
    ...verify,
    page => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 1);
      assert.equal(page.summary?.[1]?.tag, 'Choose');
      assert.equal(page.draftView?.dirty, false);
      return { kind: 'choose', index: 1 };
    },
    page => {
      assert.equal(page.draftView?.model, 'SaaS');
      assert.equal(page.draftView?.dirty, true);
      return { kind: 'revert' };
    },
    page => {
      assert.equal(page.field, 1);
      assert.equal(page.draftView?.dirty, false);
      return { kind: 'back' };
    },
    () => ({ kind: 'choose', index: 1 }),
  ]);
  workspace.project(repo);
  assert.equal(await workspace.configure(context, {
    repo, env, io: workspace, exclude: [], offerLog: false, client: 'existing', mode: 'manual', bundlePath: undefined,
  }), null);
});

function approvedPlanWorkspace() {
  const repo = nextRepo();
  const home = tempDir('ws-plan-rev-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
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
    '| 2 | Integration type | direct | developer | own account |',
    '| 3 | SDK | Go | developer | backend service |',
    '| 4 | Notification path | webhook endpoint | developer | public HTTPS |',
    '',
  ].join('\n');
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-18, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
  writeFileSync(join(repo, INTEGRATION_PLAN), approvedPlan);
  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.client = null;
  saved.mode = 'manual';
  saved.context.choices = { products: 'payouts', integrationType: 'direct', sdk: 'Go', notificationPath: 'webhook endpoint' };
  saved.context.notificationSource = 'default';
  return { repo, env, saved, hash: approvalHash(draftPlan) };
}

function useSavedLogin(page: Page): Action {
  const index = page.items.findIndex(item => item.label === 'Use saved Straddle CLI login');
  assert.ok(index >= 0);
  return { kind: 'choose', index };
}

test('Workspace.choose opens Privacy from project review and context correction and returns to the same menu', async t => {
  const repo = nextRepo();
  const facts = discover(repo, []);
  const context = newReceipt({ repo, program: 'integration', pid: process.pid }).context;
  context.language = { value: 'TypeScript', source: 'detected' };
  context.framework = { value: 'Next.js', source: 'detected' };
  const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const stdout = new PassThrough();
  const screen = new Numbered({ stdin, stdout });
  const script = [
    ['Review your project', 'P'], ['Privacy and data', ''], ['Review your project', '1'],
    ['What should I change?', 'p'], ['Privacy and data', ''], ['What should I change?', '2'],
  ];
  const workspace = new Workspace({
    show(page, send) {
      const step = script.shift();
      assert.ok(step, `Unexpected page: ${page.title}`);
      const [title, key] = step;
      assert.equal(page.title, title);
      if (title === 'Privacy and data') {
        assert.equal(page.kind, 'info');
        assert.equal(page.detour, true);
        assert.match(page.lines.join('\n'), /Nothing leaves this machine/);
      } else {
        assert.equal(page.privacy, true);
        if (title === 'Review your project') {
          const body = page.lines.join('\n');
          assert.match(body, /What happens next:/);
          assert.match(body, /Permissions:/);
          assert.match(body, /Choose Change detected context.*Privacy and data/);
          assert.match(body, /In the draft, press 1–6 .*g1–g6 in the numbered workspace/);
        }
      }
      screen.show(page, send);
      if (key) stdin.write(key);
      stdin.write('\r');
    },
    release() { screen.release(); },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  workspace.review(facts, context, 'none to migrate from', 'integration');
  const shortcuts = [{ key: 'p', label: 'Privacy', run: async () => ({ kind: 'stay' as const }) }];
  assert.equal(await workspace.choose('Ready?', [{ label: 'Change detected context', value: 'change' }],
    0, undefined, undefined, undefined, shortcuts), 'change');
  assert.equal(await workspace.choose('What should I change?', [
    { label: 'Language', value: 'language' }, { label: 'Framework', value: 'framework' },
  ], 0, undefined, undefined, undefined, shortcuts), 'framework');
});

test('Workspace.configure marks Recommended SDK safely, omits Revised scope when unchanged, and supports supplier-payouts revision plus Privacy/Details detours', async t => {
  const env: NodeJS.ProcessEnv = { HOME: tempDir('ws-me2268-rev-home'), PATH: '/usr/bin:/bin' };

  const cleanRepo = nextRepo();
  const cleanContext = newReceipt({ repo: cleanRepo, program: 'integration', pid: process.pid }).context;
  cleanContext.language = { value: 'TypeScript', source: 'detected' };
  const cleanRun = scriptedWorkspace(t, [
    skipSandboxConnection,
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.field, 4);
      return { kind: 'choose', index: page.items.findIndex((i) => i.label === 'Use an existing agent') };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.doesNotMatch(page.lines.join('\n'), /Revised scope:|Changed:/);
      return { kind: 'jump', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'edit');
      assert.equal(page.field, 2);
      const tsItem = page.items.find((i) => i.label === 'TypeScript');
      assert.equal(tsItem?.tag, 'Recommended');
      assert.match(tsItem?.hint ?? '', /Matches your TypeScript project/);
      return { kind: 'back' };
    },
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'choose', index: 2 }; },
  ]);
  cleanRun.project(cleanRepo);
  assert.equal(await cleanRun.configure(cleanContext, {
    repo: cleanRepo, env, io: cleanRun, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {}), null);

  const protoRun = scriptedWorkspace(t, [
    skipSandboxConnection,
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => {
      assert.equal(page.field, 2);
      assert.equal(page.items.some((item) => item.tag === 'Recommended'), false);
      return { kind: 'back' };
    },
    (page) => { assert.equal(page.title, 'Leave this draft?'); return { kind: 'choose', index: 1 }; },
  ]);
  protoRun.project(cleanRepo);
  const protoContext = { ...cleanContext, language: { value: '__proto__', source: 'developer' as const } };
  assert.equal(await protoRun.configure(protoContext, {
    repo: cleanRepo, env, io: protoRun, exclude: [], offerLog: false,
    client: 'claude', mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}), null);

  const rustRepo = nextRepo();
  const rustContext = newReceipt({ repo: rustRepo, program: 'integration', pid: process.pid }).context;
  rustContext.language = { value: 'Rust', source: 'detected' };
  const revRun = scriptedWorkspace(t, [
    skipSandboxConnection,
    (page) => {
      assert.equal(page.field, 0);
      assert.equal(page.privacy, true);
      return { kind: 'privacy' };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Privacy and data');
      assert.equal(page.detour, true);
      return { kind: 'back' };
    },
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 1); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.field, 2); return { kind: 'choose', index: 4 }; },
    (page) => { assert.equal(page.field, 4); return { kind: 'jump', index: 0 }; },
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 2 }; },
    (page) => {
      assert.equal(page.field, 4);
      assert.match(page.lines.join('\n'), /Changed: Products: Charges → Charges and payouts/);
      return { kind: 'choose', index: page.items.findIndex((i) => i.label === 'Use an existing agent') };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      assert.equal(page.privacy, true);
      const body = page.lines.join('\n');
      assert.match(body, /Revised scope:/);
      assert.match(body, /Changed: Products: Charges → Charges and payouts/);
      assert.match(body, /Kept:.*Business model: Direct.*SDK: Go/);
      assert.match(body, /charge\.created\.v1, charge\.event\.v1, payout\.created\.v1 and payout\.event\.v1/);
      assert.match(body, /Direct pays from your own Straddle account/);
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      const body = page.lines.join('\n');
      assert.doesNotMatch(body, /Skill bundle:|Straddle plugin:|API MCP:/);
      assert.equal(page.items[1]?.label, 'Back to draft');
      assert.equal(page.items[2]?.label, 'Configuration details');
      return { kind: 'choose', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Configuration details');
      assert.equal(page.detour, true);
      assert.match(page.lines.join('\n'), /Skill bundle:/);
      return { kind: 'back' };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      return { kind: 'privacy' };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Privacy and data');
      return { kind: 'back' };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      return { kind: 'choose', index: 1 };
    },
    (page) => {
      assert.equal(page.kind, 'review');
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      return { kind: 'choose', index: 0 };
    },
  ]);
  revRun.project(rustRepo);
  const result = await revRun.configure(rustContext, {
    repo: rustRepo, env, io: revRun, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {});
  assert.ok(result);
  assert.deepEqual(result.choices, {
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'Go',
    notificationPath: 'webhook endpoint',
  });
  assert.equal(result.choicesEdited, true);
});

test('Workspace.configure keeps pending choices only when planRevisionFor matches the current approved plan hash', async t => {
  const { repo, env, saved, hash } = approvedPlanWorkspace();
  const settled = saved.context.choices;
  saved.context.choices = { products: 'charges', integrationType: 'SaaS', sdk: 'Ruby', notificationPath: 'webhook endpoint' };
  saved.context.sdkSource = 'developer';
  for (const current of [true, false]) {
    saved.context.planRevisionFor = current ? hash : '0'.repeat(64);
    let review = '';
    const workspace = scriptedWorkspace(t, [
      useSavedLogin,
      (page) => {
        assert.equal(page.kind, 'review');
        review = page.lines.join('\n');
        return { kind: 'choose', index: 0 };
      },
      (page) => { assert.match(page.title, /^Continue with/); return { kind: 'choose', index: 0 }; },
    ]);
    workspace.project(repo);
    const configured = await workspace.configure(saved.context, {
      repo, env, io: workspace, exclude: [], offerLog: false,
      client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
    }, {}, saved);
    assert.deepEqual(configured?.choices, current ? saved.context.choices : settled);
    if (current) assert.match(review, /Wizard will resume at Plan to revise it/);
    else assert.doesNotMatch(review, /revise it/);
  }
});

test('Workspace.configure reopens an undecided SDK revision at Plan without requiring Sandbox credentials', async t => {
  const { repo, env, saved, hash } = approvedPlanWorkspace();
  saved.context.planRevisionFor = hash;
  saved.context.choices = { ...saved.context.choices!, sdk: 'not decided' };
  saved.context.sdkSource = 'developer';
  const workspace = scriptedWorkspace(t, [
    (page) => {
      const index = page.items.findIndex(item => item.label === 'Plan without credentials');
      assert.ok(index >= 0, 'Plan must be available without a key');
      return { kind: 'choose', index };
    },
    (page) => {
      assert.equal(page.title, 'Review your integration');
      const body = page.lines.join('\n');
      assert.match(body, /Wizard will resume at Plan to revise it/);
      assert.match(body, /Start with straddle-plan\. Plan only/);
      assert.doesNotMatch(body, /Decisions in a saved plan take precedence/);
      return { kind: 'choose', index: 0 };
    },
    (page) => { assert.match(page.title, /^Continue with/); return { kind: 'choose', index: 0 }; },
  ]);
  workspace.project(repo);
  const configured = await workspace.configure(saved.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}, saved);
  assert.equal(configured?.choices.sdk, 'not decided');
  assert.equal(workspace.sandbox?.kind, 'plan');
});

test('Workspace.configure routes approved-plan product edits back to Plan', async t => {
  const { repo, env, saved } = approvedPlanWorkspace();
  let reviewLines = '';
  const workspace = scriptedWorkspace(t, [
    useSavedLogin,
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'jump', index: 0 }; },
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 2 }; },
    (page) => {
      assert.equal(page.kind, 'review');
      reviewLines = page.lines.join('\n');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ]);
  workspace.project(repo);
  const configured = await workspace.configure(saved.context, {
    repo, env, io: workspace, exclude: [], offerLog: false,
    client: undefined, mode: 'manual', bundlePath: SKILLS_SOURCE,
  }, {}, saved);
  assert.ok(configured);
  assert.equal(configured.choicesEdited, true);
  assert.match(reviewLines, /Choices now differ from the approved plan\. Wizard will resume at Plan to revise it\./);
  assert.match(reviewLines, /Start with straddle-plan\./);
});

test('Manual handoff and upgrade menus return from Configuration details without submitting a choice', async t => {
  const details = ['Skill bundle: straddle-skills', 'API MCP: configured'];
  const openDetails = (page: Page): Action => {
    const index = page.items.findIndex(item => item.label === 'Configuration details');
    assert.ok(index >= 0, page.title);
    return { kind: 'choose', index };
  };
  const readDetails = (page: Page): Action => {
    assert.equal(page.kind, 'info');
    assert.equal(page.title, 'Configuration details');
    assert.equal(page.detour, true);
    assert.deepEqual(page.lines, details);
    return { kind: 'back' };
  };
  const workspace = scriptedWorkspace(t, [
    openDetails, readDetails,
    (page) => {
      assert.equal(page.kind, 'handoff');
      assert.match(page.lines.join('\n'), /Paste this message[\s\S]*Ready with Claude Code/);
      return { kind: 'choose', index: 1 };
    },
    openDetails, readDetails,
    (page) => { assert.equal(page.title, 'Next'); return { kind: 'choose', index: 1 }; },
    (page) => {
      assert.ok(!page.items.some(item => item.label === 'Configuration details'));
      return { kind: 'back' };
    },
  ]);
  workspace.setReadinessDetails(details);
  workspace.say('Ready with Claude Code');
  const handoff = { steps: ['Open the project'], prompt: 'Paste this message' };
  assert.equal(await workspace.handoff('Claude Code', handoff, ''), true);
  assert.equal(await workspace.choose('Next', [
    { label: 'Verify upgrade', value: true }, { label: 'Stop here', value: false },
  ], 0, undefined, undefined, undefined, [
    { key: 'd', label: 'Configuration details', run: async () => ({ kind: 'stay' }) },
  ]), false);
  workspace.project(nextRepo());
  assert.equal(await workspace.handoff(null, handoff, ''), false);
});

test('Workspace.launch supports Configuration details and Privacy detours and returns start, stop, or edit', async t => {
  const details = ['Skill bundle: straddle-skills v1.0.0', 'Straddle plugin: installed', 'API MCP: configured'];
  const statusLines = ['Complete: Setup', 'Now: Ready to start Plan in Claude Code', 'Waiting on you: Yes — choose Start'];
  const editRun = scriptedWorkspace(t, [
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.equal(page.title, 'Start Claude Code here?');
      assert.deepEqual(page.statusLines, statusLines);
      assert.equal(page.privacy, true);
      assert.deepEqual(page.items.map((item) => item.label), [
        'Start', 'Stop and resume later', 'Configuration details', 'Change an answer',
      ]);
      return { kind: 'choose', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Configuration details');
      assert.equal(page.detour, true);
      assert.match(page.lines.join('\n'), /Skill bundle: straddle-skills v1\.0\.0/);
      return { kind: 'back' };
    },
    (page) => {
      assert.equal(page.title, 'Start Claude Code here?');
      return { kind: 'privacy' };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Privacy and data');
      assert.equal(page.detour, true);
      assert.match(page.lines.join('\n'), /Nothing leaves this machine/);
      return { kind: 'back' };
    },
    (page) => {
      assert.equal(page.title, 'Start Claude Code here?');
      assert.deepEqual(page.statusLines, statusLines);
      return { kind: 'choose', index: 3 };
    },
  ]);
  editRun.setReadinessDetails(details);
  assert.equal(await editRun.launch('Claude Code', 'Plan', false, { canEdit: true, statusLines }), 'edit');

  const startStopRun = scriptedWorkspace(t, [
    () => ({ kind: 'choose', index: 0 }),
    () => ({ kind: 'choose', index: 1 }),
    () => ({ kind: 'back' }),
  ]);
  assert.equal(await startStopRun.launch('Claude Code', 'Plan', false, { details }), 'start');
  assert.equal(await startStopRun.launch('Claude Code', 'Plan', true, { details }), 'stop');
  assert.equal(await startStopRun.launch('Claude Code', 'Plan', false), 'stop');
});

test('Numbered renders statusLines cleanly at narrow width and NO_COLOR and strips terminal escapes', async t => {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 40, rows: 12 });
  let out = '';
  output.on('data', chunk => { out += String(chunk); });
  const screen = new Numbered({ stdin: input, stdout: output });
  t.after(() => screen.release());
  const actions: Action[] = [];
  let onAction: (() => void) | undefined;
  const nextAction = () => new Promise<void>((resolve) => { onAction = resolve; });
  screen.show({
    kind: 'result',
    title: 'Integration · ready',
    project: 'shop',
    stack: 'TypeScript',
    statusLines: [
      ...formatRunStatus({
        completed: ['\x1b[31mSetup\x1b[0m'],
        current: 'Plan',
        waitingForUser: true,
        waitingDetail: 'choose an option below',
      }),
      'Steps: Setup ✓ · Plan ▶ 0/5',
    ],
    lines: ['Run straddle-wizard resume to continue.'],
    items: [{ label: 'Exit to terminal' }],
    index: 0,
  }, (action) => {
    actions.push(action);
    onAction?.();
  });
  assert.match(out, /Complete: Setup/);
  assert.match(out, /Now: Plan/);
  assert.match(out, /Waiting on you: Yes — choose an option below/);
  assert.match(out, /Steps: Setup ✓ · Plan ▶ 0\/5/);
  assert.doesNotMatch(out, /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);
  const escaped = nextAction();
  input.emit('data', '\x1b');
  await escaped;
  assert.deepEqual(actions, [{ kind: 'back' }]);
});

test('Home downloads the skills silently, and leaves offline, unreachable and edited caches alone', async t => {
  const server = await releaseServer([{ tag: 'v0.1.2' }]);
  t.after(() => server.close());
  const bootstrap = async (env: NodeJS.ProcessEnv) => {
    const workspace = new Workspace({
      show(page) { assert.fail(`unexpected page: ${page.title}`); },
      release() { },
      async runWorkbench(host) {
        await host.bootstrapSkills!(t.signal);
        return 0;
      },
    });
    t.after(() => workspace.release());
    await workspace.home({ repo: tempDir('home'), env, bundlePath: undefined }, async () => { });
    return loadCachedRelease(env);
  };
  const cold = { HOME: tempDir('bootstrap'), XDG_CACHE_HOME: tempDir('bootstrap-cache'), STRADDLE_WIZARD_RELEASES: server.url };

  assert.equal((await bootstrap({ ...cold, STRADDLE_WIZARD_OFFLINE: '1' })).ok, false);
  assert.deepEqual(server.requests, []);

  const downloaded = await bootstrap(cold);
  assert.ok(downloaded.ok);
  assert.equal(downloaded.bundle.pluginVersion, '0.1.2');
  assert.ok(server.requests.includes('/v0.1.2/SHA256SUMS'));

  assert.ok((await bootstrap({ ...cold, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' })).ok);

  const newer = await releaseServer([{ tag: 'v0.1.3' }]);
  t.after(() => newer.close());
  const warm = { ...cold, STRADDLE_WIZARD_RELEASES: newer.url };
  const upgraded = await bootstrap(warm);
  assert.ok(upgraded.ok);
  assert.equal(upgraded.bundle.pluginVersion, '0.1.3');
  assert.ok(newer.requests.includes('/v0.1.3/SHA256SUMS'));

  const skill = join(upgraded.bundle.path, 'skills', 'straddle-plan', 'SKILL.md');
  appendFileSync(skill, '\nMy local edit.\n');
  const before = newer.requests.length;
  assert.equal((await bootstrap(warm)).ok, false);
  assert.match(readFileSync(skill, 'utf8'), /My local edit\./);
  assert.equal(newer.requests.length, before);
});

test('workspace-check downloads the skills without a confirmation, and Workspace.check renders each milestone', async t => {
  const server = await releaseServer([{ tag: `v${SKILLS_PLUGIN_VERSION}` }]);
  t.after(() => server.close());
  const cache = tempDir('check-cache');
  const claude = fakeClaude();
  const env = {
    ...process.env,
    PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: cache,
    XDG_CACHE_HOME: cache,
    FAKE_CLAUDE_STATE: claude.state,
    STRADDLE_WIZARD_BUNDLE: '',
    STRADDLE_WIZARD_RELEASES: server.url,
    STRADDLE_WIZARD_OFFLINE: '0',
  };

  const messages: CheckMessage[] = [];
  const worker = new Worker(new URL('../src/workspace-check.ts', import.meta.url), {
    workerData: { client: 'claude', label: 'Claude Code', yes: false },
    env,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      worker.on('message', (message: CheckMessage) => {
        messages.push(message);
        if (message.kind === 'ready' || message.kind === 'failed') resolve();
      });
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`worker exited (${code}) with messages: ${JSON.stringify(messages)}`)));
    });
  } finally {
    await worker.terminate();
  }
  assert.deepEqual(messages.slice(0, -1), [
    { kind: 'checking', title: 'Downloading and verifying skills…', completed: ['Local cache checked'] },
    { kind: 'checking', title: 'Checking Claude Code…', completed: ['Bundle verified'] },
  ]);
  const ready = messages.at(-1)!;
  assert.ok(ready.kind === 'ready');
  assert.deepEqual(ready.completed, ['Bundle verified', 'Claude Code checked']);

  // Workspace.configure on a fresh cache downloads once without a prompt, then reuses the cache.
  const freshCache = tempDir('check-workspace-cache');
  const repo = nextRepo();
  const freshServer = await releaseServer([{ tag: `v${SKILLS_PLUGIN_VERSION}` }]);
  t.after(() => freshServer.close());
  const seenPages: Page[] = [];
  const workspace = new Workspace({
    show(page, send) {
      seenPages.push(page);
      if (page.kind === 'busy') return;
      if (page.keyIndex !== undefined) {
        const planIdx = page.items.findIndex((item) => item.label === 'Plan without credentials');
        return send({ kind: 'choose', index: planIdx });
      }
      if (page.kind === 'review') return send({ kind: 'choose', index: 0 });
      if (page.title.startsWith('Continue with ')) return send({ kind: 'choose', index: 0 });
      assert.fail(`unexpected page: ${page.kind} "${page.title}" (${page.lines.join(' | ')})`);
    },
    release() { },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  const configured = await workspace.configure(receipt.context, {
    repo,
    env: { ...env, HOME: freshCache, XDG_CACHE_HOME: freshCache, STRADDLE_WIZARD_RELEASES: freshServer.url },
    io: workspace,
    exclude: [],
    offerLog: false,
    client: 'claude',
    mode: 'auto',
  }, {}, receipt);
  assert.ok(configured);
  const requestCountAfterFirstRun = freshServer.requests.length;
  assert.ok(requestCountAfterFirstRun > 0);

  const downloading = seenPages.find((p) => p.kind === 'busy');
  assert.equal(downloading?.title, 'Downloading and verifying Straddle skills…');
  assert.deepEqual(downloading?.readinessView?.rows.map(({ glyph, label }) => `${glyph} ${label}`), ['▶ Straddle skills']);
  const agentBusy = seenPages.find((p) => p.kind === 'busy' && p.title === 'Checking Claude Code…');
  assert.deepEqual(agentBusy?.statusLines, [
    'Complete: Bundle verified',
    'Now: Checking Claude Code',
    'Waiting on you: No — readiness check in progress; press Esc to go back without saving.',
  ]);
  const proceed = seenPages.find(page => page.title === 'Continue with Claude Code?');
  assert.deepEqual(proceed?.statusLines, [
    'Complete: Bundle verified, Claude Code checked',
    'Now: Readiness checks done',
    'Waiting on you: Yes — choose whether to save the draft or go back.',
  ]);

  // Re-running with the verified cached release sends zero additional requests.
  const cachedRun = scriptedWorkspace(t, [
    (page) => ({ kind: 'choose', index: page.items.findIndex((item) => item.label === 'Plan without credentials') }),
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.title, 'Continue with Claude Code?'); return { kind: 'choose', index: 0 }; },
  ]);
  cachedRun.project(repo);
  const second = await cachedRun.configure(receipt.context, {
    repo,
    env: { ...env, HOME: freshCache, XDG_CACHE_HOME: freshCache, STRADDLE_WIZARD_RELEASES: freshServer.url },
    io: cachedRun,
    exclude: [],
    offerLog: false,
    client: 'claude',
    mode: 'auto',
  }, {}, receipt);
  assert.ok(second);
  assert.equal(freshServer.requests.length, requestCountAfterFirstRun, 'the cached release must be reused without network calls');
});

test('a failed agent check keeps the completed milestones visible while the developer chooses how to proceed', async t => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  const workspace = scriptedWorkspace(t, [
    skipSandboxConnection,
    () => ({ kind: 'choose', index: 0 }),
    page => {
      assert.equal(page.title, 'Readiness check failed');
      assert.match(page.lines.join('\n'), /couldn’t run Claude Code/);
      assert.deepEqual(page.statusLines, [
        'Complete: Bundle verified, Claude Code checked',
        'Now: Readiness check failed',
        'Waiting on you: Yes — choose how to retry or go back to the draft.',
      ]);
      assert.deepEqual(page.readinessView?.rows.map(({ glyph, label }) => `${glyph} ${label}`), ['✓ Straddle skills', '× Checking Claude Code']);
      return { kind: 'choose', index: 1 };
    },
    () => ({ kind: 'choose', index: 2 }),
  ]);
  workspace.project(repo);
  assert.equal(await workspace.configure(receipt.context, {
    repo, env: { HOME: tempDir('no-agent'), PATH: '' }, io: workspace, exclude: [], offerLog: false,
    client: 'claude', mode: 'auto', bundlePath: SKILLS_SOURCE,
  }, {}, receipt), null);
});

test('connectSandbox renders Complete, Now, and Waiting on you across consent, busy, failure, and verified screens and matches Return without saving when !defer', async t => {
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempt++;
    if (attempt === 1) return Response.json({ error: 'unauthorized' }, { status: 401 });
    return Response.json({ data: [] }, { status: 200 });
  });
  const seen = new Map<string, View>();
  const repo = nextRepo();
  await connectSandbox(async (page) => {
    seen.set(page.title, page);
    if (page.keyIndex !== undefined) return seen.has('Sandbox verified · Embed') ? { kind: 'back' } : { kind: 'input', value: 'fixture-key' };
    if (page.title === 'Check Sandbox access?') return { kind: 'choose', index: 0 };
    if (page.kind === 'busy') return new Promise<never>(() => { });
    if (page.title === 'Sandbox · Not verified') return { kind: 'choose', index: 0 };
    if (page.title === 'Sandbox verified · Embed') return { kind: 'choose', index: 0 };
    return { kind: 'back' };
  }, repo, { HOME: tempDir('sandbox-status-no-save'), STRADDLE_CONFIG: 'local.toml' }, { setup: false, plan: false });

  assert.deepEqual(seen.get('Check Sandbox access?')?.statusLines, [
    'Complete: Sandbox key ready',
    'Now: Confirming read-only Sandbox check',
    'Waiting on you: Yes — Choose whether to verify access, go back without checking, or change the key.',
  ]);
  assert.deepEqual(seen.get('Checking Sandbox access…')?.statusLines, [
    'Complete: Sandbox key ready',
    'Now: Checking Sandbox access at sandbox.straddle.com',
    'Waiting on you: No — read-only check in progress; Esc cancels and keeps your draft.',
  ]);
  assert.deepEqual(seen.get('Sandbox · Not verified')?.statusLines, [
    'Complete: Sandbox key ready',
    'Now: Sandbox verification failed',
    'Waiting on you: Yes — Choose whether to retry, change the key, or open Dashboard API keys.',
  ]);
  assert.deepEqual(seen.get('Sandbox verified · Embed')?.statusLines, [
    'Complete: Sandbox key ready, Sandbox access verified (Embed)',
    'Now: Sandbox access verified; choose how to continue',
    'Waiting on you: Yes — Choose whether to return without saving or change the key.',
  ]);
  assert.equal(seen.get('Sandbox verified · Embed')?.items?.[0]?.label, 'Return without saving');
});

test('Workspace.result includes formatProgramRunStatus statusLines for saved runs', async t => {
  const repo = nextRepo();
  saveReceipt(newReceipt({ repo, program: 'plan', pid: process.pid }));
  let resultPage!: Page;
  const workspace = new Workspace({
    show(page, send) {
      resultPage = page;
      send({ kind: 'choose', index: 0 });
    },
    release() { },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  await workspace.result(0, { STRADDLE_WIZARD_COMMAND: 'straddle-wizard' });
  assert.equal(resultPage.kind, 'result');
  assert.deepEqual(resultPage.statusLines, [
    'Complete: None yet',
    'Now: Plan',
    'Waiting on you: Yes — Run straddle-wizard to continue from the saved files.',
    'Steps: Plan ▶ 0',
  ]);
  assert.deepEqual(resultPage.items.map((item) => item.label), ['Exit to terminal']);
});

test('a completed guided SDK upgrade shows the upgrade milestone without a program checklist', async t => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'skill:straddle-best-practices', pid: process.pid });
  receipt.context.existingGoal = 'upgrade-sdk';
  receipt.state = 'completed';
  saveReceipt(receipt);
  const workspace = scriptedWorkspace(t, [
    page => {
      assert.equal(page.kind, 'result');
      assert.deepEqual(page.statusLines, [
        'Complete: Guided SDK upgrade',
        'Now: Run complete',
        'Waiting on you: No — run finished; review the report or exit to the terminal.',
      ]);
      return { kind: 'choose', index: 0 };
    },
  ]);
  workspace.project(repo);
  await workspace.result(0);
});

test('a stopped guided SDK upgrade directs the developer to upgrade instead of offering a dead Retry', async t => {
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'skill:straddle-best-practices', pid: process.pid });
  receipt.context.existingGoal = 'upgrade-sdk';
  receipt.state = 'aborted';
  receipt.stateReason = 'The agent stopped during the SDK upgrade.';
  receipt.sessions.push({
    client: 'claude', sessionId: null, skills: ['straddle-best-practices'], startedAt: receipt.createdAt,
    endedAt: receipt.updatedAt, exit: { code: 1, signal: null }, changedFiles: [], evidenceLimits: [], checklist: [],
  });
  saveReceipt(receipt);
  const workspace = scriptedWorkspace(t, [
    page => {
      assert.doesNotMatch(page.items.map(item => item.label).join('\n'), /retry/i);
      assert.match(page.lines.join('\n'), /straddle-wizard upgrade/);
      return { kind: 'back' };
    },
  ]);
  workspace.project(repo);
  await workspace.result(130, { STRADDLE_WIZARD_COMMAND: 'straddle-wizard' });
});

test('an interactive Resume section offers recovery when Integrate cannot find its plan', async t => {
  const repo = nextRepo();
  const saved = newReceipt({ repo, program: 'integrate', pid: process.pid });
  saved.mode = 'manual';
  saveReceipt(saved);
  let recovered = false;
  const workspace = scriptedWorkspace(t, [
    page => {
      assert.equal(page.items[0]?.label, 'Resume at Integrate');
      return { kind: 'choose', index: 0 };
    },
    page => {
      assert.equal(page.section, 'Resume');
      assert.match(page.lines.join('\n'), /Action to unblock:/);
      assert.equal(page.items[0]?.label, 'Retry Integrate');
      recovered = true;
      return { kind: 'choose', index: page.items.length - 1 };
    },
  ], 'Resume');
  t.mock.getter(workspace, 'isInteractive', () => true);
  const code = await resume({
    repo, io: workspace, workspace, exclude: [], offerLog: false, explicitDir: true,
    env: { STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_API_KEY: 'sk_test_resume' },
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(code, 1);
  assert.ok(recovered, 'Resume exited without offering recovery');
});

for (const [sandbox, shellKey] of [
  [{ kind: 'connected', access: 'Direct' }, 'sk_live_ignored'],
  [{ kind: 'saved' }, 'malformed key'],
] as const) {
  test(`Workspace keeps the Setup failure and retry choices when a ${sandbox.kind} Sandbox session bypasses the shell key`, async t => {
    const repo = nextRepo();
    const home = tempDir('ws-recovery-shell-home');
    const env = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin', STRADDLE_API_KEY: shellKey };
    assert.equal(cliStore(repo, env).save?.('sk_test_sandbox'), true);
    const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
    saved.state = 'blocked';
    saved.stateReason = 'Setup blocked.';
    saveReceipt(saved);
    writeFileSync(join(repo, 'straddle-setup.md'), 'Status: blocked (Authenticated request (CLI) failed (403 forbidden))\n');

    const workspace = scriptedWorkspace(t, [
      page => {
        assert.match(page.title, /HTTP 403/);
        assert.match(page.lines.join('\n'), /Check Sandbox account permissions/);
        const labels = page.items.map(item => item.label);
        assert.ok(labels.includes('Reconnect Sandbox and retry Setup'));
        const index = labels.indexOf('View full report');
        assert.notEqual(index, -1, 'the recovery report must open even with no buffered output');
        return { kind: 'choose', index };
      },
      page => {
        assert.equal(page.title, 'Run report');
        assert.match(page.lines.join('\n'), /Check Sandbox account permissions[^]*Checks to re-run:/);
        return { kind: 'back' };
      },
      page => {
        return { kind: 'choose', index: page.items.findIndex(item => item.label === 'Retry Setup') };
      },
    ]);
    workspace.project(repo);
    workspace.sandbox = sandbox;
    assert.deepEqual(await workspace.result(1, env), {
      kind: 'retry', repo, reconnectSandbox: false, step: 'straddle-setup',
    });
  });
}

test('Workspace.result on expired 401 Setup leads with Reconnect Sandbox and retry, shows View full report on demand, and saves the replacement Sandbox key cleanly', async (t) => {
  const repo = nextRepo();
  const home = tempDir('ws-recovery-save-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
  const replacementKey = 'sk_sandbox_replacement_secret_123';
  writeFileSync(join(repo, 'straddle-setup.md'), [
    '# Straddle setup report',
    '',
    'Status: blocked',
    '',
    '## Checks',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated request (CLI) | Failed: HTTP 401 Unauthorized (token expired) | straddle accounts list |',
    '',
  ].join('\n'));
  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.state = 'blocked';
  saved.stateReason = 'Setup blocked.';
  saved.client = null;
  saved.mode = 'manual';
  saved.context.language = { value: 'Python', source: 'developer' };
  saved.context.framework = { value: 'FastAPI', source: 'developer' };
  saved.context.choices = {
    products: 'charges and payouts',
    integrationType: 'marketplace',
    sdk: 'Go',
    notificationPath: 'FIFO endpoint',
  };
  saved.context.sdkSource = 'developer';
  saved.context.notificationSource = 'developer';
  saveReceipt(saved);

  let resultShows = 0;
  const workspace = scriptedWorkspace(t, [
    (page) => {
      resultShows++;
      assert.equal(page.kind, 'result');
      const labels = page.items.map((item) => item.label);
      assert.equal(labels[0], 'Reconnect Sandbox and retry Setup');
      assert.equal(labels[1], 'Retry Setup');
      assert.equal(labels[2], 'View full report');
      assert.ok(labels.includes('Edit saved answers'));
      assert.equal(labels.at(-1), 'Exit to terminal');
      assert.deepEqual(page.stopRecoveryView?.actions.map((action) => action.label), labels);
      assert.equal(page.stopRecoveryView?.headline, page.title);
      const bodyText = page.lines.join('\n');
      assert.match(bodyText, /Action to unblock:/);
      assert.match(bodyText, /Sign in to: Straddle Sandbox/);
      assert.match(bodyText, /Checks to re-run:/);
      assert.match(bodyText, /Kept answers:/);
      assert.doesNotMatch(bodyText, /Detailed Setup report body/);
      return { kind: 'choose', index: 2 };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Run report');
      assert.match(page.lines.join('\n'), /Action to unblock:[^]*Checks to re-run:[^]*Detailed Setup report body/);
      return { kind: 'back' };
    },
    (page) => {
      resultShows++;
      assert.equal(page.kind, 'result');
      assert.equal(page.items[0]?.label, 'Reconnect Sandbox and retry Setup');
      return { kind: 'choose', index: 0 };
    },
  ]);
  workspace.project(repo);
  workspace.say('Detailed Setup report body');
  const action = await workspace.result(1, env);
  assert.equal(resultShows, 2);
  assert.deepEqual(action, {
    kind: 'retry',
    repo,
    reconnectSandbox: true,
    step: 'straddle-setup',
  });

  const cliAvailable = cliStore(repo, env).save !== undefined;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'acc_1' }] }));
  let handoffPrompt = '';
  const seenTitles: string[] = [];
  const retryWorkspace = new Workspace({
    show(page, send) {
      seenTitles.push(page.title);
      if (page.kind === 'busy') return;
      queueMicrotask(() => {
        if (page.title === 'Set up Sandbox first' || page.title === 'Connect to Sandbox') {
          send({ kind: 'input', value: replacementKey });
        } else if (page.title === 'Check Sandbox access?') {
          send({ kind: 'choose', index: 0 });
        } else if (page.title === 'Sandbox verified · Embed') {
          const saveIdx = page.items.findIndex((item) => item.label.startsWith('Save for Straddle CLI'));
          assert.ok(cliAvailable ? saveIdx > 0 : saveIdx === -1, `unexpected items: ${page.items.map((i) => i.label).join(', ')}`);
          send({ kind: 'choose', index: cliAvailable ? saveIdx : 0 });
        } else if (page.title.startsWith('Save this Sandbox key for the Straddle CLI?')) {
          send({ kind: 'choose', index: 0 });
        } else if (page.kind === 'handoff') {
          handoffPrompt = page.lines.join('\n');
          send({ kind: 'choose', index: 2 });
        } else {
          send({ kind: 'choose', index: 0 });
        }
      });
    },
    release() { },
  });
  t.after(() => retryWorkspace.release());
  const code = await retryStep({
    repo, env, io: retryWorkspace, workspace: retryWorkspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { reconnectSandbox: action.reconnectSandbox, step: action.step });

  assert.equal(code, 0);
  assert.ok(fetchMock.mock.callCount() >= 1);
  if (cliAvailable) {
    assert.equal(retryWorkspace.sandbox?.kind, 'connected');
    assert.equal(cliStore(repo, env).present, true);
    const savedConfig = readFileSync(join(home, '.config', 'straddle', 'config.toml'), 'utf8');
    assert.ok(savedConfig.includes(replacementKey), 'replacement Sandbox key should be saved to the Straddle CLI config');
  }
  assert.ok(!handoffPrompt.includes(replacementKey), 'replacement Sandbox key must never appear in the agent handoff');
  assert.match(handoffPrompt, /This step is being retried after an earlier stop\. Retrying is not permission to write: earlier conversational approvals do not count, every Sandbox write requires a fresh preview and explicit yes, and a plan approval counts only as recorded in the plan file with a matching hash\./);
  assert.ok(!seenTitles.includes('Review your project'));
  assert.ok(!seenTitles.includes('Which payments will you support?'));
  assert.ok(!seenTitles.includes('Which SDK will your app use?'));
});

test('Workspace.result on a blocked audit run omits Edit saved answers', async (t) => {
  const repo = nextRepo();
  const saved = newReceipt({ repo, program: 'audit', pid: process.pid });
  saved.state = 'blocked';
  saved.stateReason = 'Audit blocked.';
  saveReceipt(saved);

  let labels: string[] = [];
  const workspace = scriptedWorkspace(t, [
    (page) => {
      assert.equal(page.kind, 'result');
      labels = page.items.map((item) => item.label);
      const exitIdx = labels.indexOf('Exit to terminal');
      return { kind: 'choose', index: exitIdx >= 0 ? exitIdx : 0 };
    },
  ]);
  workspace.project(repo);
  workspace.say('Audit full report details');
  await workspace.result(1, { STRADDLE_API_KEY: 'sk_test_audit', STRADDLE_ENVIRONMENT: 'sandbox' });

  assert.equal(labels[0], 'Retry Audit');
  assert.ok(labels.includes('View full report'));
  assert.ok(!labels.includes('Edit saved answers'), `audit result menu must omit Edit saved answers: ${labels.join(', ')}`);
  assert.equal(labels.at(-1), 'Exit to terminal');
});

test('stop diagnosis uses the settled plan model even when the saved answer matches the key', () => {
  const { saved, env } = approvedPlanWorkspace();
  saved.state = 'blocked';
  saved.stateReason = 'The business model no longer matches the Sandbox key.';
  saved.context.choices!.integrationType = 'marketplace';
  const { recovery } = diagnoseSavedStop(saved, { env, sandbox: { kind: 'connected', access: 'Embed' } });
  assert.equal(recovery.canReconnectSandbox, true);
  assert.match(recovery.action, /Direct/);
});

test('retry explains a pending payment update revision and restarts at Plan instead of Integrate', async t => {
  const { repo, env, saved, hash } = approvedPlanWorkspace();
  saved.state = 'blocked';
  saved.context.choices!.notificationPath = 'FIFO endpoint';
  saved.context.notificationSource = 'developer';
  saved.context.planRevisionFor = hash;
  saveReceipt(saved);
  let handoff = '';
  const workspace = scriptedWorkspace(t, [
    page => {
      assert.equal(page.kind, 'handoff');
      handoff = page.lines.join('\n');
      return { kind: 'choose', index: 2 };
    },
  ]);
  const code = await retryStep({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { step: 'straddle-integrate' });
  assert.equal(code, 0);
  assert.match(handoff, /Payment updates now differ from the approved plan/);
  assert.match(handoff, /Start at straddle-plan\./);
});

test('reconnecting a Direct key updates only Business model and records the plan revision', async t => {
  await retryDirectKey(t, 'marketplace');
});

test('reconnecting a Direct key still revises a Marketplace plan when Direct is already saved', async t => {
  await retryDirectKey(t, 'direct');
});

async function retryDirectKey(t: TestContext, savedModel: 'direct' | 'marketplace') {
  const repo = nextRepo();
  const home = tempDir('ws-retry-model-mismatch-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges and payouts | developer | checkout |',
    '| 2 | Integration type | Marketplace | developer | platform |',
    '| 3 | SDK | Go | developer | service |',
    '| 4 | Notification path | FIFO endpoint | developer | ordered |',
    '',
  ].join('\n');
  const planHash = approvalHash(draftPlan);
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-18, "approved", recorded by straddle-plan, sha256 ${planHash}`);
  writeFileSync(join(repo, INTEGRATION_PLAN), approvedPlan);
  writeFileSync(join(repo, 'straddle-setup.md'), '# Straddle setup\n\nStatus: complete\n');

  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.state = 'blocked';
  saved.stateReason = 'Integrate blocked.';
  saved.client = null;
  saved.mode = 'manual';
  saved.context.language = { value: 'Python', source: 'developer' };
  saved.context.framework = { value: 'FastAPI', source: 'developer' };
  saved.context.choices = {
    products: 'charges and payouts',
    integrationType: savedModel,
    sdk: 'Go',
    notificationPath: 'FIFO endpoint',
  };
  saved.context.sdkSource = 'developer';
  saved.context.notificationSource = 'developer';
  saveReceipt(saved);

  // Direct access: /v1/accounts returns 403, /v1/customers returns 200.
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url).includes('/accounts')) return new Response('{}', { status: 403 });
    return Response.json({ data: [] });
  });
  let handoffPrompt = '';
  const seenTitles: string[] = [];
  const workspace = new Workspace({
    show(page, send) {
      seenTitles.push(page.title);
      if (page.kind === 'busy') return;
      queueMicrotask(() => {
        if (page.title === 'Set up Sandbox first' || page.title === 'Connect to Sandbox') {
          send({ kind: 'input', value: 'sk_sandbox_direct_key_456' });
        } else if (page.title === 'Check Sandbox access?') {
          send({ kind: 'choose', index: 0 });
        } else if (page.title === 'Sandbox verified · Direct') {
          const saveIdx = page.items.findIndex((item) => item.label.startsWith('Save for Straddle CLI'));
          send({ kind: 'choose', index: saveIdx >= 0 ? saveIdx : 0 });
        } else if (page.title.startsWith('Save this Sandbox key for the Straddle CLI?')) {
          send({ kind: 'choose', index: 0 });
        } else if (page.title === 'Update Business model to match your Sandbox key?') {
          assert.equal(page.items[0]?.label, 'Direct: payments for your own business');
          send({ kind: 'choose', index: 0 });
        } else if (page.kind === 'handoff') {
          handoffPrompt = page.lines.join('\n');
          send({ kind: 'choose', index: 2 });
        } else {
          send({ kind: 'choose', index: 0 });
        }
      });
    },
    release() { },
  });
  t.after(() => workspace.release());

  const code = await retryStep({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { reconnectSandbox: true, step: 'straddle-integrate' });

  assert.equal(code, 0);
  assert.ok(seenTitles.includes('Update Business model to match your Sandbox key?'), seenTitles.join(', '));
  assert.ok(!seenTitles.includes('Review your project'));
  const reloaded = loadReceipt(repo);
  assert.equal(reloaded.kind, 'found');
  if (reloaded.kind !== 'found') return;
  assert.deepEqual(reloaded.receipt.context.choices, {
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'Go',
    notificationPath: 'FIFO endpoint',
  });
  assert.equal(reloaded.receipt.context.planRevisionFor, planHash);
  assert.equal(reloaded.receipt.context.language.value, 'Python');
  assert.equal(reloaded.receipt.context.framework.value, 'FastAPI');
  assert.match(handoffPrompt, /Start at straddle-plan\./);
  assert.match(handoffPrompt, /Retrying is not permission to write/);
}

test('retryStep preserves workspace Plan without credentials without upgrading to a saved CLI login', async (t) => {
  const repo = nextRepo();
  const home = tempDir('ws-retry-plan-only-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
  cliStore(repo, env).save?.('sk_sandbox_saved_should_not_override');
  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.state = 'aborted';
  saved.stateReason = 'Plan stopped early.';
  saved.client = null;
  saved.mode = 'manual';
  saved.context.choices = {
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
  };
  saveReceipt(saved);

  let handoffPrompt = '';
  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      queueMicrotask(() => {
        if (page.kind === 'handoff') {
          handoffPrompt = page.lines.join('\n');
          send({ kind: 'choose', index: 2 });
        } else {
          send({ kind: 'choose', index: 0 });
        }
      });
    },
    release() { },
  });
  t.after(() => workspace.release());
  workspace.project(repo);
  workspace.sandbox = { kind: 'plan' };

  const code = await retryStep({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { reconnectSandbox: false });

  assert.equal(code, 0);
  assert.deepEqual(workspace.sandbox, { kind: 'plan' });
  assert.match(handoffPrompt, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
  assert.match(handoffPrompt, /The developer chose Plan without credentials\. Save the plan without making any Straddle API requests\. Stop after Plan\./);
  assert.match(handoffPrompt, /Retrying is not permission to write/);
  assert.doesNotMatch(handoffPrompt, /straddle-integrate|straddle-setup/);
});

test('Workspace leaves unscoped logins to Setup and preserves verified access when replacing a key', async (t) => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const home = tempDir('ws-upfront-saved');
  const config = join(home, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: {}, input: 'sk_test_saved_fixture' }).status, 0);
  const claude = fakeClaude();
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    FAKE_CLAUDE_STATE: claude.state,
  };
  const repo = nextRepo();
  const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
  receipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };

  const unscoped = scriptedWorkspace(t, [
    useSavedLogin,
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.title, 'Continue with Claude Code?'); return { kind: 'choose', index: 0 }; },
  ]);
  unscoped.project(repo);
  const current = await unscoped.configure(receipt.context, {
    repo, env, io: unscoped, exclude: [], offerLog: false,
    client: 'claude', mode: 'auto', bundlePath: SKILLS_SOURCE,
  }, {}, receipt);
  assert.equal(current?.readiness?.accountScope, 'unknown');
  assert.equal(current?.readiness?.cliAuth, 'not-run');

  const read = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  receipt.context.choices.integrationType = 'SaaS';
  const replacement = scriptedWorkspace(t, [
    () => ({ kind: 'input', value: 'sk_test_replacement_fixture' }),
    page => { assert.equal(page.title, 'Check Sandbox access?'); return { kind: 'choose', index: 0 }; },
    page => { assert.equal(page.title, 'Sandbox verified · Embed'); return { kind: 'choose', index: 1 }; },
    page => { assert.equal(page.kind, 'review'); return { kind: 'choose', index: 0 }; },
    (page) => { assert.equal(page.title, 'Continue with Claude Code?'); return { kind: 'choose', index: 0 }; },
  ]);
  replacement.project(repo);
  const saved = await replacement.configure(receipt.context, {
    repo, env, io: replacement, exclude: [], offerLog: false,
    client: 'claude', mode: 'auto', bundlePath: SKILLS_SOURCE,
  }, {}, receipt);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(saved?.readiness?.credentials, 'saved-cli-sandbox');
  assert.equal(saved?.readiness?.access, 'embed');
  assert.equal(saved?.readiness?.cliAuth, 'not-run');
  assert.equal(saved?.keyReplaced, false);
  assert.equal(saved?.invalidateEnvWriteDecision, true);
  assert.doesNotMatch(JSON.stringify(saved?.readiness), /sk_test_/);
});

test('connectSandbox catches shell-cli conflicts offline without sending network requests while keeping Plan available', async (t) => {
  const cli = bundledCli();
  assert.equal(cli.kind, 'bundled');
  const home = tempDir('ws-shell-cli-conflict');
  const config = join(home, '.config', 'straddle', 'config.toml');
  assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env: {}, input: 'sk_test_saved_fixture' }).status, 0);
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const repo = nextRepo();
  let seen!: View;
  const result = await connectSandbox(async (page) => {
    seen = page;
    const planIdx = page.items!.findIndex((item) => item.label === 'Plan without credentials');
    assert.ok(planIdx >= 0);
    return { kind: 'choose', index: planIdx };
  }, repo, { HOME: home, USERPROFILE: home, STRADDLE_API_KEY: 'sk_test_shell_override' }, { setup: true, plan: true });

  assert.equal(fetchMock.mock.callCount(), 0);
  assert.match(seen.lines!.join('\n'), /Both a shell STRADDLE_API_KEY and a saved Straddle CLI Sandbox login are present/);
  assert.ok(seen.items!.some((item) => item.label === 'Go back'));
  assert.deepEqual(result, { session: { kind: 'plan' } });
});
