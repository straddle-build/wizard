import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { DASHBOARD_API_KEYS_URL } from '../src/dashboard.ts';
import { WEBHOOK_GUIDE } from '../src/delivery.ts';
import { discover } from '../src/discovery.ts';
import { IntegrationDraft, detectSdkForContext } from '../src/integration-draft.ts';
import { retryStep, start } from '../src/journey.ts';
import { Workspace, preview } from '../src/preview.ts';
import { INTEGRATION_PLAN } from '../src/programs.ts';
import { approvalHash } from '../src/progress.ts';
import { loadReceipt, newReceipt, saveReceipt } from '../src/receipt.ts';
import { cliStore } from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { cells } from '../src/tui.ts';
import { Prompter } from '../src/ui.ts';
import { connectSandbox } from '../src/workspace-sandbox.ts';
import { Numbered, type Action, type Page, type View } from '../src/workspace-screen.ts';
import { SKILLS_SOURCE, fakeClaude, nextRepo, tempDir } from './helpers.ts';

test('a product detour keeps the SDK and previews FIFO without selecting it', () => {
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript', integrationType: 'direct' });
  draft.highlights.notificationPath = 1;
  draft.jump('products');
  draft.choose('products', 1);
  assert.equal(draft.active, 'notificationPath');
  assert.equal(draft.answers.sdk, 'TypeScript');
  const editor = draft.editor('notificationPath', 'TypeScript', 'TypeScript');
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
  const editor = detected.editor('notificationPath', 'TypeScript', 'TypeScript');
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
  const homeDone = workspace.home({ repo: process.cwd(), env: { PATH: '', HOME: process.cwd() }, bundlePath: undefined }, async () => { });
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
  const reopened = workspace.home({ repo: process.cwd(), env: { PATH: '', HOME: process.cwd() }, bundlePath: undefined }, async () => { });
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

test('Workspace onboarding overview, non-committing Privacy and Configuration details detours, supplier-payouts revision scope, and check statusLines', async () => {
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
  const env: NodeJS.ProcessEnv = { HOME: tempDir('ws-me2268-rev-home'), PATH: '/usr/bin:/bin' };

  // 1. Workspace.review uses onboardingOverview and showPrivacy returns without changing state.
  const reviewRepo = nextRepo();
  const facts = discover(reviewRepo, []);
  const reviewContext = newReceipt({ repo: reviewRepo, program: 'integration', pid: process.pid }).context;
  reviewContext.language = { value: 'TypeScript', source: 'detected' };
  reviewContext.framework = { value: 'Next.js', source: 'detected' };
  const reviewRun = scripted([
    (page) => {
      assert.equal(page.title, 'Review your project');
      const body = page.lines.join('\n');
      assert.match(body, /What happens next:/);
      assert.match(body, /Permissions:/);
      assert.match(body, /Press 1–6 to change any answer/);
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'info');
      assert.equal(page.title, 'Privacy and data');
      assert.equal(page.detour, true);
      assert.match(page.lines.join('\n'), /Nothing leaves this machine/);
      return { kind: 'back' };
    },
  ]);
  reviewRun.workspace.project(reviewRepo);
  reviewRun.workspace.review(facts, reviewContext, 'none to migrate from', 'integration');
  assert.equal(await reviewRun.workspace.choose('Ready?', [{ label: 'Continue', value: 'continue' }]), 'continue');
  await reviewRun.workspace.showPrivacy(facts);

  // 2. Normal unrevised fresh run shows zero Revised scope noise and marks Recommended beside matching SDK.
  const cleanRepo = nextRepo();
  const cleanContext = newReceipt({ repo: cleanRepo, program: 'integration', pid: process.pid }).context;
  cleanContext.language = { value: 'TypeScript', source: 'detected' };
  const cleanRun = scripted([
    skipSandbox,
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
  cleanRun.workspace.project(cleanRepo);
  assert.equal(await cleanRun.workspace.configure(cleanContext, {
    repo: cleanRepo, env, io: cleanRun.workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, {}), null);

  // 3. Revising charges -> charges and payouts after explicit SDK keeps valid answers, shows revised scope,
  //    supports Privacy and Configuration details detours without committing, and renders check statusLines.
  const rustRepo = nextRepo();
  const rustContext = newReceipt({ repo: rustRepo, program: 'integration', pid: process.pid }).context;
  rustContext.language = { value: 'Rust', source: 'detected' };
  const revRun = scripted([
    skipSandbox,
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
    (page) => {
      assert.equal(page.field, 4);
      return { kind: 'jump', index: 0 };
    },
    (page) => {
      assert.equal(page.field, 0);
      return { kind: 'choose', index: 2 };
    },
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
      assert.match(body, /charge\.event\.v1 and payout\.event\.v1/);
      assert.match(body, /Direct pays from your own Straddle account/);
      return { kind: 'choose', index: 0 };
    },
    (page) => {
      assert.equal(page.kind, 'menu');
      assert.match(page.title, /^Continue with/);
      const body = page.lines.join('\n');
      assert.doesNotMatch(body, /Skill bundle:|Straddle plugin:|API MCP:/);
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
      return { kind: 'choose', index: 0 };
    },
  ]);
  revRun.workspace.project(rustRepo);
  const result = await revRun.workspace.configure(rustContext, {
    repo: rustRepo, env, io: revRun.workspace, exclude: [], offerLog: false,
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
  const busyCheckPages = revRun.pages.filter((page) => page.kind === 'busy');
  assert.ok(busyCheckPages.length > 0, 'expected busy check page');
  for (const busy of busyCheckPages) {
    const status = (busy.statusLines ?? []).join('\n');
    assert.match(status, /^Complete:/m);
    assert.match(status, /^Now:/m);
    assert.match(status, /^Waiting on you: No/m);
  }
});

test('Workspace.configure routes approved-plan product edits back to Plan', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-plan-prod-home');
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
  let reviewLines = '';
  const handlers: Array<(page: Page) => Action> = [
    (page) => ({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Use saved Straddle CLI login') }),
    (page) => { assert.equal(page.kind, 'review'); return { kind: 'jump', index: 0 }; },
    (page) => { assert.equal(page.field, 0); return { kind: 'choose', index: 2 }; },
    (page) => {
      assert.equal(page.kind, 'review');
      reviewLines = page.lines.join('\n');
      return { kind: 'choose', index: 0 };
    },
    () => ({ kind: 'choose', index: 0 }),
  ];
  let cursor = 0;
  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      queueMicrotask(() => send(handlers[cursor++]!(page)));
    },
    release() { },
  });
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

test('Workspace.launch exposes statusLines, Configuration details, Privacy, and Change an answer before starting', async () => {
  const repo = nextRepo();
  const claude = fakeClaude();
  claude.sessions({});
  const home = tempDir('ws-launch-edit-home');
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    FAKE_CLAUDE_STATE: claude.state,
    STRADDLE_API_KEY: 'sk_test_launch_edit',
    STRADDLE_ENVIRONMENT: 'sandbox',
  };
  let sawDetails = false;
  let sawPrivacy = false;
  let editedOnce = false;
  let launchStatusLines: readonly string[] = [];
  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      queueMicrotask(() => {
        if (page.title === 'Review your project') {
          send({ kind: 'choose', index: 0 });
        } else if (page.title === 'Set up Sandbox first' || page.title === 'Connect to Sandbox') {
          const idx = page.items.findIndex((i) => i.label === 'Run Setup without a key');
          send({ kind: 'choose', index: idx >= 0 ? idx : page.items.length - 1 });
        } else if (page.kind === 'edit' && page.field === 0) {
          send({ kind: 'choose', index: editedOnce ? 2 : 0 });
        } else if (page.kind === 'edit' && page.field === 1) {
          send({ kind: 'choose', index: 0 });
        } else if (page.kind === 'edit' && page.field === 4) {
          send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Claude Code') });
        } else if (page.kind === 'edit' && page.field === 5) {
          send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Launch agent') });
        } else if (page.kind === 'review') {
          if (editedOnce && !page.lines.join('\n').includes('Charges and payouts')) {
            send({ kind: 'jump', index: 0 });
          } else {
            send({ kind: 'choose', index: 0 });
          }
        } else if (page.title.startsWith('Continue with')) {
          send({ kind: 'choose', index: 0 });
        } else if (page.title.startsWith('Start ') && page.title.endsWith(' here?')) {
          launchStatusLines = page.statusLines ?? [];
          assert.doesNotMatch(page.lines.join('\n'), /Skill bundle:|Straddle plugin:|API MCP:|Session settings:/);
          if (!sawDetails) {
            sawDetails = true;
            send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Configuration details') });
          } else if (!sawPrivacy) {
            sawPrivacy = true;
            send({ kind: 'privacy' });
          } else if (!editedOnce) {
            editedOnce = true;
            send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Change an answer') });
          } else {
            send({ kind: 'choose', index: 1 });
          }
        } else if (page.kind === 'info' && page.title === 'Configuration details') {
          assert.match(page.lines.join('\n'), /Skill bundle:/);
          send({ kind: 'back' });
        } else if (page.kind === 'info' && page.title === 'Privacy and data') {
          assert.match(page.lines.join('\n'), /Nothing leaves this machine/);
          send({ kind: 'back' });
        } else {
          assert.notEqual(page.title, 'Readiness check failed', page.lines.join('\n'));
          send({ kind: 'choose', index: 0 });
        }
      });
    },
    release() { },
  });
  const code = await start('integration', {
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  });
  assert.equal(code, 0);
  assert.equal(sawDetails, true);
  assert.equal(sawPrivacy, true);
  assert.equal(editedOnce, true);
  assert.match(launchStatusLines.join('\n'), /^Complete:/m);
  assert.match(launchStatusLines.join('\n'), /^Now:/m);
  assert.match(launchStatusLines.join('\n'), /^Waiting on you: Yes/m);
  const saved = loadReceipt(repo);
  assert.equal(saved.kind, 'found');
  assert.equal(saved.receipt.context.choices?.products, 'charges and payouts');
});

test('Workspace stop recovery leads with Sandbox sign-in on 401 expiry, reconnects and retries Setup without repeating interview, and never offers sign-in for optional MCP', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }, { status: 200 }));
  const repo = nextRepo();
  const home = tempDir('ws-stop-401-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
  const expiredSetup = [
    '# Straddle setup report',
    '',
    'Status: blocked',
    '',
    '## Checks',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Authenticated request (CLI) | Failed: HTTP 401 Unauthorized (token expired) | straddle accounts list returned 401 |',
    '| API MCP (straddle-api) | Declined (optional) | Developer declined optional MCP |',
    '',
  ].join('\n');
  let reviewVisits = 0;
  let configureVisits = 0;
  let handoffCount = 0;
  let secondHandoffPrompt = '';
  let sawResultLead = '';
  let sawReportDetour = false;
  let firstResultItems: string[] = [];

  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      queueMicrotask(() => {
        if (page.title === 'Review your project') {
          reviewVisits++;
          send({ kind: 'choose', index: 0 });
        } else if (page.kind === 'handoff') {
          handoffCount++;
          if (handoffCount === 1) {
            writeFileSync(join(repo, 'straddle-setup.md'), expiredSetup);
            send({ kind: 'choose', index: 1 });
          } else {
            secondHandoffPrompt = page.lines.join('\n');
            writeFileSync(join(repo, 'straddle-setup.md'), '# Straddle setup report\n\nStatus: complete\nEnvironment: sandbox\n');
            send({ kind: 'choose', index: 2 });
          }
        } else if (page.kind === 'result') {
          if (handoffCount === 1) {
            firstResultItems = page.items.map((i) => i.label);
            sawResultLead = [...(page.statusLines ?? []), ...page.lines].join('\n');
            if (!sawReportDetour) {
              sawReportDetour = true;
              send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'View full report') });
            } else {
              send({ kind: 'choose', index: 0 });
            }
          } else {
            send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Exit to terminal') });
          }
        } else if (page.kind === 'info' && page.title === 'Run report') {
          send({ kind: 'back' });
        } else if (page.keyIndex !== undefined) {
          send({ kind: 'input', value: 'sk_sandbox_reconnected_123' });
        } else if (page.title === 'Check Sandbox access?') {
          send({ kind: 'choose', index: 0 });
        } else if (page.title.startsWith('Sandbox verified')) {
          send({ kind: 'choose', index: 0 });
        } else {
          send({ kind: 'choose', index: 0 });
        }
      });
    },
    release() { },
  });
  t.mock.method(workspace, 'configure', async () => {
    configureVisits++;
    workspace.sandbox = { kind: 'setup' };
    return {
      client: 'existing' as const,
      mode: 'manual' as const,
      env,
      choices: { products: 'charges and payouts' as const, integrationType: 'SaaS' as const, sdk: 'Python' as const, notificationPath: 'FIFO endpoint' as const },
      notificationSource: 'developer' as const,
      sdkSource: 'developer' as const,
      deliveryEdited: false,
      choicesEdited: false,
      bundle: undefined,
    };
  });
  const code = await preview({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, workspace);
  assert.equal(code, 0);
  assert.equal(reviewVisits, 1, 'retry must not repeat project review');
  assert.equal(configureVisits, 1, 'retry must not repeat choice interview or agent picker');
  assert.equal(handoffCount, 2);
  assert.equal(sawReportDetour, true);
  assert.equal(firstResultItems[0], 'Sign in to Sandbox and retry Setup');
  assert.equal(firstResultItems[1], 'Retry Setup');
  assert.equal(firstResultItems[2], 'Edit saved answers');
  assert.match(sawResultLead, /Complete:/);
  assert.match(sawResultLead, /Sign in to: Straddle Sandbox/);
  assert.match(sawResultLead, /expired/i);
  assert.match(sawResultLead, /Will re-check:/);
  assert.match(sawResultLead, /never approves a plan/i);
  assert.match(secondHandoffPrompt, /Retrying is not permission to write/);
  assert.match(secondHandoffPrompt, /products charges and payouts/);
  assert.match(secondHandoffPrompt, /SDK Python/);
  assert.match(secondHandoffPrompt, /Wizard shows routine step progress in the terminal/);

  // Non-auth blocker with optional/declined API MCP never offers Sandbox sign-in.
  const nonAuthRepo = nextRepo();
  const nonAuthReceipt = newReceipt({ repo: nonAuthRepo, program: 'integration', pid: process.pid });
  nonAuthReceipt.state = 'blocked';
  nonAuthReceipt.stateReason = 'Setup blocked.';
  nonAuthReceipt.client = null;
  nonAuthReceipt.mode = 'manual';
  nonAuthReceipt.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
  saveReceipt(nonAuthReceipt);
  writeFileSync(join(nonAuthRepo, 'straddle-setup.md'), [
    '# Straddle setup report',
    '',
    'Status: blocked',
    '',
    '## Checks',
    '| Check | Result | Evidence |',
    '| --- | --- | --- |',
    '| Node.js version | Failed: Node 18 found (requires >= 22) | node -v |',
    '| API MCP (straddle-api) | Declined (optional) | Optional MCP not configured |',
    '',
  ].join('\n'));
  let nonAuthItems: string[] = [];
  let nonAuthBody = '';
  const nonAuthWs = new Workspace({
    show(page, send) {
      nonAuthItems = page.items.map((i) => i.label);
      nonAuthBody = page.lines.join('\n');
      queueMicrotask(() => send({ kind: 'choose', index: page.items.findIndex((i) => i.label === 'Exit to terminal') }));
    },
    release() { },
  });
  nonAuthWs.project(nonAuthRepo);
  await nonAuthWs.result(1, env);
  assert.equal(nonAuthItems[0], 'Retry Setup');
  assert.ok(!nonAuthItems.some((label) => /Sign in to Sandbox/i.test(label)), nonAuthItems.join(', '));
  assert.match(nonAuthBody, /Node\.js version/);
});

test('retryStep after Sandbox reconnect with mismatched Direct vs Marketplace access asks ONLY to resolve Business model and keeps all other saved answers', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url).includes('/v1/accounts')) return Response.json({ error: 'forbidden' }, { status: 403 });
    return Response.json({ data: [] }, { status: 200 });
  });
  const repo = nextRepo();
  const home = tempDir('ws-retry-mismatch-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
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
  saved.context.notificationSource = 'developer';
  saved.context.sdkSource = 'developer';
  saveReceipt(saved);

  const seenTitles: string[] = [];
  let handoffPrompt = '';
  const workspace = new Workspace({
    show(page, send) {
      if (page.kind === 'busy') return;
      seenTitles.push(page.title);
      queueMicrotask(() => {
        if (page.keyIndex !== undefined) {
          send({ kind: 'input', value: 'sk_sandbox_direct_key' });
        } else if (page.title === 'Check Sandbox access?') {
          send({ kind: 'choose', index: 0 });
        } else if (page.title === 'Sandbox verified · Direct') {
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
  const code = await retryStep({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { reconnectSandbox: true });
  assert.equal(code, 0);
  assert.ok(seenTitles.includes('Update Business model to match your Sandbox key?'), seenTitles.join(', '));
  assert.ok(!seenTitles.includes('Review your project'));
  assert.ok(!seenTitles.includes('Which payments will you support?'));
  assert.ok(!seenTitles.includes('Which SDK will your app use?'));
  assert.ok(!seenTitles.includes('Where do you want to work?'));
  const reloaded = loadReceipt(repo);
  assert.equal(reloaded.kind, 'found');
  assert.deepEqual(reloaded.receipt.context.choices, {
    products: 'charges and payouts',
    integrationType: 'direct',
    sdk: 'Go',
    notificationPath: 'FIFO endpoint',
  });
  assert.equal(reloaded.receipt.context.language.value, 'Python');
  assert.equal(reloaded.receipt.context.framework.value, 'FastAPI');
  assert.equal(reloaded.receipt.context.sdkSource, 'developer');
  assert.equal(reloaded.receipt.context.notificationSource, 'developer');
  assert.match(handoffPrompt, /Retrying is not permission to write/);
});

test('retryStep preserves workspace Plan without credentials across workspace.project reset without upgrading to a saved CLI login or leaking Integrate', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-retry-plan-only-home');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin' };
  assert.equal(cliStore(repo, env).save?.('sk_sandbox_saved_should_not_override'), true);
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

test('retryStep forwards an explicit later targetStep to runProgram and carries RETRIED even when Setup is unfinished', async () => {
  const repo = nextRepo();
  const home = tempDir('ws-retry-later-step-home');
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: '/usr/bin:/bin',
    STRADDLE_API_KEY: 'sk_test_later_step_retry',
    STRADDLE_ENVIRONMENT: 'sandbox',
  };
  const draftPlan = [
    '# Straddle integration plan',
    '',
    '- Plan state: Draft',
    '- Approval: none',
    '',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | charges | developer | checkout |',
    '| 2 | Integration type | direct | developer | own business |',
    '| 3 | SDK | TypeScript | developer | repo language |',
    '| 4 | Notification path | webhook endpoint | developer | default |',
    '',
  ].join('\n');
  const approvedPlan = draftPlan
    .replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-18, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
  writeFileSync(join(repo, INTEGRATION_PLAN), approvedPlan);

  const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
  saved.state = 'blocked';
  saved.stateReason = 'Test blocked.';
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
  workspace.project(repo);

  const code = await retryStep({
    repo, env, io: workspace, workspace, exclude: [], offerLog: false,
    client: undefined, mode: undefined, bundlePath: SKILLS_SOURCE,
  }, { reconnectSandbox: false, step: 'straddle-test' });

  assert.equal(code, 0);
  assert.match(handoffPrompt, /Straddle Wizard program: straddle-test → straddle-go-live\. Start at straddle-test\./);
  assert.match(handoffPrompt, /Retrying is not permission to write/);
  assert.doesNotMatch(handoffPrompt, /Start at straddle-setup\./);
});
