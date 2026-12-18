import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import type { DeliveryDecision } from '../src/delivery.ts';
import type { RepoFacts } from '../src/discovery.ts';
import { IntegrationDraft } from '../src/integration-draft.ts';
import { planDecisionLog } from '../src/plan-decisions.ts';
import {
  computeRevisionImpact, eventScopeForProducts, formatRevisionLines, onboardingOverview, privacyLines,
  sdkRecommendation, type DraftSnapshot,
} from '../src/revision.ts';
import { Prompter, type InteractiveShortcut } from '../src/ui.ts';
import { Numbered, type Action, type Page, type View } from '../src/workspace-screen.ts';

function sampleFacts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    root: '/tmp/sample-app',
    language: { value: 'TypeScript', evidence: ['package.json'] },
    framework: { value: 'Next.js', evidence: ['package.json'] },
    envFile: '.env.local',
    straddleSdk: null,
    straddleUsage: null,
    providers: [],
    providerDetails: [],
    bankLink: null,
    workspaceApps: [],
    files: 42,
    excluded: [
      { path: '.env.local', reason: 'environment file' },
      { path: 'certs/dev.pem', reason: 'private key or certificate' },
    ],
    truncated: false,
    errors: [],
    ...overrides,
  };
}

test('privacyLines summarizes local scanning, sanitizes skipped paths, truncates long exclusion lists, and works without facts', () => {
  const generic = privacyLines().join('\n');
  assert.match(generic, /Nothing leaves this machine/);
  assert.match(generic, /\.env files, private keys, and credential files are never opened/);
  assert.match(generic, /\.straddle-wizard\/ \(git-ignored\): receipt\.json and events\.jsonl/);

  const excluded = Array.from({ length: 22 }, (_, i) => ({
    path: i === 0 ? '.env\x1b]0;bad\x07.local' : `.env.${i}`,
    reason: 'environment file',
  }));
  const withFacts = privacyLines(sampleFacts({ excluded, truncated: true })).join('\n');
  assert.match(withFacts, /\.env\.local \(environment file\)/);
  assert.match(withFacts, /and 2 more/);
  assert.match(withFacts, /Discovery stopped at its file limit/);
  assert.doesNotMatch(withFacts, /\x1b|\x07|bad/);

  const emptyExcluded = privacyLines(sampleFacts({ excluded: [] })).join('\n');
  assert.match(emptyExcluded, /Skipped without opening: nothing sensitive found/);
});

test('sdkRecommendation prefers declared Straddle SDK unless language was developer-corrected, maps supported languages, and sanitizes repo values', () => {
  assert.deepEqual(sdkRecommendation({
    language: { value: 'TypeScript', source: 'detected' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), {
    sdk: 'TypeScript',
    source: 'declared',
    reason: 'Declared in package.json (@straddlecom/straddle)',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: { package: 'github.com/straddle-build/straddle-go/v2', version: 'v2.0.0', manifest: 'go.mod' },
  }), {
    sdk: 'Go',
    source: 'declared',
    reason: 'Declared in go.mod (github.com/straddle-build/straddle-go/v2)',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'JavaScript', source: 'detected' },
    straddleSdk: null,
  }), {
    sdk: 'TypeScript',
    source: 'language',
    reason: 'Matches your JavaScript project',
    shortLabel: 'Recommended',
  });

  assert.deepEqual(sdkRecommendation({
    language: { value: 'Python', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), {
    sdk: 'Python',
    source: 'language',
    reason: 'Matches your Python project',
    shortLabel: 'Recommended',
  });

  for (const unsupported of ['Rust', 'Java', 'PHP', 'Other', 'unknown', 'constructor', 'toString', '__proto__']) {
    assert.equal(sdkRecommendation({
      language: { value: unsupported, source: 'detected' },
      straddleSdk: null,
    }), null, unsupported);
  }

  assert.equal(sdkRecommendation({
    language: { value: 'Rust', source: 'developer' },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  }), null);

  const sanitized = sdkRecommendation({
    language: { value: 'unknown', source: 'detected' },
    straddleSdk: {
      package: '\x1b[31m@straddlecom/straddle\x1b[0m\x07',
      version: '1.0.0',
      manifest: 'package.json\x1b]0;unsafe\x07',
    },
  });
  assert.deepEqual(sanitized, {
    sdk: 'TypeScript',
    source: 'declared',
    reason: 'Declared in package.json (@straddlecom/straddle)',
    shortLabel: 'Recommended',
  });
  assert.doesNotMatch(sanitized!.reason, /\x1b|\x07|unsafe/);
});

test('onboardingOverview summarizes stack, permissions, next steps, and surface hints while sanitizing repo strings', () => {
  const facts = sampleFacts({
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
    straddleUsage: {
      capabilities: ['charges'],
      notifications: ['webhook'],
      directApi: false,
      files: ['src/payments.ts', 'src/webhooks\x1b]0;bad\x07.ts'],
    },
    bankLink: { source: 'plaid', processorTokens: true },
  });

  const workspace = onboardingOverview({
    facts,
    context: {
      language: { value: 'TypeScript', source: 'detected' },
      framework: { value: 'Next.js\x1b[31m\x07', source: 'detected' },
      providers: ['stripe'],
      bankLink: facts.bankLink,
    },
    program: 'integration',
    skills: ['straddle-setup', 'straddle-plan', 'straddle-migrate', 'straddle-integrate', 'straddle-test', 'straddle-go-live'],
    providersText: 'Stripe (\x1b]0;title\x07package.json)',
    surface: 'workspace',
  });

  const foundText = workspace.found.join('\n');
  assert.match(foundText, /Stack: TypeScript · Next\.js/);
  assert.match(foundText, /Straddle SDK: @straddlecom\/straddle \^1\.0\.0 \(package\.json\)/);
  assert.match(foundText, /Existing Straddle calls: src\/payments\.ts, src\/webhooks\.ts/);
  assert.match(foundText, /Payment providers: Stripe \(package\.json\)/);
  assert.match(foundText, /Plaid Link/);
  assert.doesNotMatch(foundText, /\x1b|\x07|bad|title/);
  assert.match(workspace.next, /Setup → Plan → Migrate → Integrate → Test → Go Live/);
  assert.match(workspace.permissions, /2 paths skipped without opening/);
  assert.match(workspace.permissions, /No files are edited/);
  assert.match(workspace.adjustHint, /Choose Change detected context.*Privacy and data/);
  assert.match(workspace.adjustHint, /In the draft, press 1–6 .*g1–g6 in the numbered workspace/);

  const plain = onboardingOverview({
    facts: sampleFacts({ excluded: [], truncated: true }),
    context: {
      language: { value: 'Python', source: 'detected' },
      framework: { value: 'unknown', source: 'detected' },
      providers: [],
      bankLink: null,
    },
    program: 'audit',
    skills: ['straddle-audit'],
    providersText: '',
    surface: 'plain',
  });
  assert.ok(plain.found.some((line) => line.includes('Stack: Python') && !line.includes('unknown')));
  assert.ok(plain.found.some((line) => line.includes('could not be inspected')));
  assert.match(plain.next, /Audit/);
  assert.match(plain.permissions, /no sensitive files found/);
  assert.match(plain.adjustHint, /\bp\b/);
});

test('plain Welcome for existing Straddle code offers correction and privacy without promising Back or calling a symlink sensitive', () => {
  const overview = onboardingOverview({
    facts: sampleFacts({
      straddleUsage: { capabilities: ['charges'], notifications: [], directApi: true, files: ['payment.ts'] },
      excluded: [{ path: 'linked', reason: 'symlink not followed' }],
    }),
    context: { language: { value: 'TypeScript', source: 'detected' }, framework: { value: 'unknown', source: 'detected' } },
    program: 'integration',
    skills: ['straddle-plan'],
    providersText: '',
    surface: 'plain',
  });
  assert.match(overview.adjustHint, /c to fix language or framework, or p for privacy/);
  assert.doesNotMatch(overview.adjustHint, /b to go back/);
  assert.match(overview.permissions, /1 path skipped without opening/);
});

const combinedEvents = 'charge.created.v1, charge.event.v1, payout.created.v1 and payout.event.v1';

test('eventScopeForProducts returns exact event summaries for each product selection', () => {
  assert.equal(eventScopeForProducts('charges'), 'charge.created.v1 and charge.event.v1');
  assert.equal(eventScopeForProducts('payouts'), 'payout.created.v1 and payout.event.v1');
  assert.equal(eventScopeForProducts('charges and payouts'), combinedEvents);
  assert.equal(eventScopeForProducts('not decided'), 'Payment events');
  assert.equal(eventScopeForProducts(undefined), 'Payment events');
});

test('computeRevisionImpact keeps other choices when revising charges to charges and payouts and advises Direct vs SaaS/Marketplace', () => {
  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Next.js',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'claude',
      mode: 'auto',
    },
    sdkSource: 'developer',
  };
  const current: DraftSnapshot = {
    ...initial,
    answers: {
      ...initial.answers,
      products: 'charges and payouts',
    },
  };

  const impact = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });

  assert.deepEqual(impact.changed, [
    { field: 'products', label: 'Products', from: 'Charges', to: 'Charges and payouts' },
  ]);
  assert.deepEqual(impact.kept, [
    { label: 'Business model', value: 'Direct' },
    { label: 'SDK', value: 'TypeScript' },
    { label: 'Payment updates', value: 'Webhook endpoint' },
    { label: 'Coding agent', value: 'Claude Code' },
    { label: 'Handoff', value: 'Launch agent' },
  ]);
  assert.equal(impact.eventsSummary, combinedEvents);
  assert.ok(impact.scopeLines.includes(`Events: charge.created.v1 and charge.event.v1 → ${combinedEvents}`));
  assert.ok(impact.scopeLines.some((line) => /suppliers/i.test(line)));
  assert.equal(impact.needsDecision.length, 1);
  assert.equal(impact.needsDecision[0]!.field, 'integrationType');
  assert.match(impact.needsDecision[0]!.reason, /Direct pays from your own Straddle account/);
  assert.match(impact.needsDecision[0]!.reason, /suppliers/);
  assert.match(impact.needsDecision[0]!.reason, /SaaS platform or Marketplace/);

  const lines = formatRevisionLines(impact);
  assert.ok(lines.some((line) => line.includes('Changed: Products: Charges → Charges and payouts')));
  assert.ok(lines.some((line) => line.includes('Kept: Business model: Direct')));
  assert.ok(lines.some((line) => line.includes('Needs decision (Business model):')));

  const saasImpact = computeRevisionImpact({
    initial: { ...initial, answers: { ...initial.answers, integrationType: 'SaaS' } },
    current: { ...current, answers: { ...current.answers, integrationType: 'SaaS' } },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(saasImpact.needsDecision, []);
});

test('computeRevisionImpact flags SDK mismatch after language correction for developer SDK and flags cleared SDK for unsupported detected language', () => {
  const baseAnswers: DraftSnapshot['answers'] = {
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
    client: 'codex',
    mode: 'auto',
  };

  const devMismatch = computeRevisionImpact({
    initial: {
      language: 'TypeScript',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'developer',
    },
    current: {
      language: 'Python',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'developer',
    },
    context: {
      language: { value: 'Python', source: 'developer' },
      straddleSdk: { package: '@straddlecom/straddle', version: '^1.0.0', manifest: 'package.json' },
    },
  });
  assert.deepEqual(devMismatch.changed, [
    { field: 'language', label: 'Language', from: 'TypeScript', to: 'Python' },
  ]);
  assert.ok(devMismatch.kept.some((item) => item.label === 'SDK' && item.value === 'TypeScript'));
  assert.equal(devMismatch.needsDecision.length, 1);
  assert.equal(devMismatch.needsDecision[0]!.field, 'sdk');
  assert.match(devMismatch.needsDecision[0]!.reason, /TypeScript SDK differs from the recommended Python SDK/);

  const detectedCleared = computeRevisionImpact({
    initial: {
      language: 'TypeScript',
      framework: 'Next.js',
      answers: baseAnswers,
      sdkSource: 'detected',
    },
    current: {
      language: 'Rust',
      framework: 'Axum',
      answers: { ...baseAnswers, sdk: undefined },
      sdkSource: 'detected',
    },
    context: {
      language: { value: 'Rust', source: 'developer' },
      straddleSdk: null,
    },
  });
  assert.ok(detectedCleared.changed.some((c) => c.field === 'sdk' && c.from === 'TypeScript' && c.to === 'Unset'));
  assert.ok(detectedCleared.needsDecision.some((f) => f.field === 'sdk' && /No published Straddle SDK matches Rust/.test(f.reason)));
});

test('computeRevisionImpact flags Sandbox mismatch, mixed delivery conflict, cleared client/mode, and approved plan conflicts', () => {
  const planText = [
    '# Straddle integration plan',
    '- Plan state: Approved',
    '## Decisions',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Products | Charges | developer | initial scope |',
    '| 2 | Integration type | Direct | developer | own business |',
    '| 3 | Notification path | webhook endpoint | assumption (default) | default |',
  ].join('\n');
  const planLog = planDecisionLog(planText);

  const delivery: DeliveryDecision = {
    value: null,
    source: 'detected',
    conflicts: [{ kind: 'mixed', existing: ['webhook endpoint', 'polling endpoint'] }],
    files: ['src/webhooks.ts', 'src/poll.ts'],
  };

  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Express',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'existing',
      mode: 'manual',
    },
    sdkSource: 'detected',
  };
  const current: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Express',
    answers: {
      products: 'charges and payouts',
      integrationType: 'SaaS',
      sdk: 'TypeScript',
      notificationPath: undefined,
      client: undefined,
      mode: undefined,
    },
    sdkSource: 'detected',
  };

  const impact = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
    access: 'Direct',
    delivery,
    planLog,
    planApproved: true,
  });

  const fieldsFlagged = impact.needsDecision.map((item) => item.field);
  assert.ok(fieldsFlagged.includes('connection'), 'expected Sandbox access mismatch');
  assert.ok(fieldsFlagged.includes('notificationPath'), 'expected mixed delivery conflict');
  assert.ok(fieldsFlagged.includes('client'), 'expected cleared client follow-up');
  assert.ok(fieldsFlagged.includes('mode'), 'expected cleared mode follow-up');
  const planConflicts = impact.needsDecision.filter((item) => item.field === 'plan');
  assert.equal(planConflicts.length, 2, 'only settled approved decisions (Products and Business model), not assumption row');
  assert.ok(planConflicts.some((item) => /Products.*Charges and payouts.*Charges/.test(item.reason)));
  assert.ok(planConflicts.some((item) => /Business model.*SaaS platform.*Direct/.test(item.reason)));

  const unapproved = computeRevisionImpact({
    initial,
    current,
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
    planLog,
    planApproved: false,
  });
  assert.equal(unapproved.needsDecision.some((item) => item.field === 'plan'), false);
});

test('computeRevisionImpact sanitizes ANSI escapes and emits no noisy boilerplate when an edit is reverted', () => {
  const initial: DraftSnapshot = {
    language: 'TypeScript',
    framework: 'Next.js\x1b]0;evil\x07\x1b[31m',
    answers: {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
      client: 'claude',
      mode: 'auto',
    },
    sdkSource: 'detected',
  };

  const reverted = computeRevisionImpact({
    initial,
    current: { ...initial, framework: 'Next.js' },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(reverted.changed, []);
  assert.deepEqual(reverted.needsDecision, []);
  assert.deepEqual(formatRevisionLines(reverted), []);

  const frameworkEdited = computeRevisionImpact({
    initial,
    current: { ...initial, framework: '\x1b[32mExpress\x07\x1b[0m' },
    context: { language: { value: 'TypeScript', source: 'detected' }, straddleSdk: null },
  });
  assert.deepEqual(frameworkEdited.changed, [
    { field: 'framework', label: 'Framework', from: 'Next.js', to: 'Express' },
  ]);
  const formatted = formatRevisionLines(frameworkEdited).join('\n');
  assert.doesNotMatch(formatted, /\x1b|\x07|evil/);
});

const rich = { skip: Number.parseInt(process.versions.node) < 24, timeout: 3000 };
try {
  import.meta.resolve('tui');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
  rich.skip = true;
}

async function tuiRig(t: TestContext, view: View, cols = 100, rows = 28) {
  const { Terminal } = await import('../src/workspace-tui.ts');
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows });
  let bytes = '';
  output.on('data', (chunk) => { bytes += chunk; });
  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', TERM_PROGRAM: '', CI: '', NO_COLOR: '1' };
  const ui = new Terminal(input, output);
  t.after(() => { ui.release(); process.env = env; });
  const actions: Action[] = [];
  const page: Page = { project: 'shop', stack: 'TypeScript · Next.js', items: [], lines: [], index: 0, ...view };
  const app = ui.show(page, (action) => actions.push(action));
  return { input, ui, app, actions, screen: () => app.screen().join('\n'), written: () => bytes };
}

test('IntegrationDraft.editor surfaces SDK recommendation beside the matching option, updates on language change, and details supplier payouts', () => {
  const draft = new IntegrationDraft({
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
    client: 'claude',
    mode: 'auto',
  }, { sdkSource: 'developer', notificationSource: 'default' });

  const initial = draft.snapshot('TypeScript', 'Next.js');

  const declaredContext = {
    language: { value: 'TypeScript', source: 'detected' as const },
    straddleSdk: { package: '@straddlecom/straddle', version: '^1.2.0', manifest: 'package.json' },
  };
  const declaredEditor = draft.editor('sdk', sdkRecommendation(declaredContext));
  const tsItem = declaredEditor.items.find((item) => item.label === 'TypeScript')!;
  const pyItem = declaredEditor.items.find((item) => item.label === 'Python')!;
  assert.equal(tsItem.tag, 'Recommended');
  assert.equal(tsItem.hint, 'Declared in package.json (@straddlecom/straddle).');
  assert.equal(pyItem.tag, undefined);

  const correctedContext = {
    language: { value: 'Python', source: 'developer' as const },
    straddleSdk: declaredContext.straddleSdk,
  };
  const correctedEditor = draft.editor('sdk', sdkRecommendation(correctedContext));
  assert.equal(correctedEditor.items.find((item) => item.label === 'TypeScript')!.tag, undefined);
  assert.equal(correctedEditor.items.find((item) => item.label === 'Python')!.tag, 'Recommended');
  assert.equal(correctedEditor.items.find((item) => item.label === 'Python')!.hint, 'Matches your Python project.');

  const unsupportedEditor = draft.editor('sdk', sdkRecommendation({
    language: { value: 'Rust', source: 'developer' },
    straddleSdk: declaredContext.straddleSdk,
  }));
  assert.equal(unsupportedEditor.items.some((item) => item.tag === 'Recommended'), false);

  const productsEditor = draft.editor('products');
  const bothItem = productsEditor.items.find((item) => item.label === 'Charges and payouts')!;
  assert.match(bothItem.detail!, /paying suppliers/);
  assert.ok(bothItem.detail!.includes(combinedEvents));

  draft.jump('products');
  draft.choose('products', 2);
  assert.equal(initial.answers.products, 'charges', 'snapshot must stay isolated from later draft mutations');
  const impact = computeRevisionImpact({
    initial,
    current: draft.snapshot('TypeScript', 'Next.js'),
    context: declaredContext,
  });
  assert.deepEqual(impact.changed, [
    { field: 'products', label: 'Products', from: 'Charges', to: 'Charges and payouts' },
  ]);
  assert.equal(impact.eventsSummary, combinedEvents);
  assert.equal(draft.answers.sdk, 'TypeScript');
  assert.equal(draft.answers.client, 'claude');
  assert.equal(draft.answers.mode, 'auto');
});

test('Terminal TUI exposes 1–6 edit, 0 stack, and P privacy shortcuts in the editor and review', rich, async (t) => {
  const draft = new IntegrationDraft({
    products: 'charges',
    integrationType: 'direct',
    sdk: 'TypeScript',
    notificationPath: 'webhook endpoint',
    client: 'claude',
    mode: 'auto',
  }, { sdkSource: 'developer', notificationSource: 'default' });

  const editRig = await tuiRig(t, {
    kind: 'edit',
    field: 2,
    editable: true,
    correct: true,
    privacy: true,
    askable: true,
    summary: draft.summary(),
    ...draft.editor('sdk'),
  }, 110, 30);
  assert.match(editRig.screen(), /1–6 Edit/);
  assert.match(editRig.screen(), /0 (?:Stack|Edit)/);
  assert.match(editRig.screen(), /P Privacy/);
  assert.doesNotMatch(editRig.written(), /\x1b\[(?:\d+;)*[34]\d(?:;\d+)*m/);

  editRig.app.type('p');
  assert.deepEqual(editRig.actions, [{ kind: 'privacy' }]);
  editRig.ui.release();

  const reviewRig = await tuiRig(t, {
    kind: 'review',
    title: 'Review your integration',
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    lines: ['Start with straddle-setup.'],
    items: [{ label: 'Check skills and agent' }, { label: 'Edit decisions' }],
  }, 56, 18);
  assert.match(reviewRig.screen(), /1–6 Edit/);
  assert.match(reviewRig.screen(), /P Privacy/);
  reviewRig.app.type('P');
  assert.deepEqual(reviewRig.actions, [{ kind: 'privacy' }]);
  reviewRig.ui.release();

  const correctRig = await tuiRig(t, {
    kind: 'review',
    title: 'Review your integration',
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    lines: ['Start with straddle-setup.'],
    items: [{ label: 'Check skills and agent' }],
  }, 100, 28);
  correctRig.app.type('0');
  assert.deepEqual(correctRig.actions, [{ kind: 'correct' }]);
  correctRig.ui.release();
});

test('Terminal TUI never intercepts p or 0 while typing in filter, text input, secret key, or Home question fields', rich, async (t) => {
  const draft = new IntegrationDraft({ sdk: 'TypeScript' });

  const filterRig = await tuiRig(t, {
    kind: 'edit',
    field: 2,
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    ...draft.editor('sdk'),
  }, 100, 28);
  filterRig.app.type('/py');
  assert.deepEqual(filterRig.actions, []);
  assert.match(filterRig.screen(), /Filter: py/);
  assert.match(filterRig.screen(), /> Python/);
  filterRig.app.type('0');
  assert.deepEqual(filterRig.actions, []);
  assert.match(filterRig.screen(), /Filter: py0/);
  filterRig.ui.release();

  const inputRig = await tuiRig(t, {
    kind: 'input',
    title: 'Which framework?',
    editable: true,
    correct: true,
    privacy: true,
  }, 80, 24);
  inputRig.app.type('phoenix0p');
  assert.deepEqual(inputRig.actions, []);
  inputRig.app.press('enter');
  assert.deepEqual(inputRig.actions, [{ kind: 'input', value: 'phoenix0p' }]);
  inputRig.ui.release();

  const secretRig = await tuiRig(t, {
    kind: 'secret',
    title: 'Sandbox API key',
    editable: true,
    correct: true,
    privacy: true,
  }, 80, 24);
  secretRig.input.write('p0secret\r');
  assert.deepEqual(secretRig.actions, [{ kind: 'input', value: 'p0secret' }]);
  assert.doesNotMatch(secretRig.written(), /p0secret/);
  secretRig.ui.release();

  const keyMenuRig = await tuiRig(t, {
    kind: 'menu',
    title: 'Set up Sandbox first',
    keyIndex: 0,
    editable: true,
    correct: true,
    privacy: true,
    items: [
      { label: 'Enter a key', hint: 'Check before saving.' },
      { label: 'Plan without credentials', hint: 'No writes.' },
    ],
  }, 80, 24);
  keyMenuRig.input.write('p0menuKey\r');
  assert.deepEqual(keyMenuRig.actions, [{ kind: 'input', value: 'p0menuKey' }]);
  assert.doesNotMatch(keyMenuRig.written(), /p0menuKey/);
  keyMenuRig.ui.release();

  const homeRig = await tuiRig(t, {
    kind: 'home',
    title: 'Straddle Wizard',
    project: 'shop',
    privacy: true,
    correct: true,
    items: [{ label: 'Ask about public docs' }, { label: 'Build an integration' }],
    home: { draft: '', placeholder: 'Ask a question', suggest: () => ({}) },
  }, 80, 24);
  homeRig.app.type('p0 payouts?');
  assert.deepEqual(homeRig.actions, []);
  homeRig.app.press('enter');
  assert.deepEqual(homeRig.actions, [{ kind: 'input', value: 'p0 payouts?' }]);
  homeRig.ui.release();
});

test('Numbered keeps the SDK recommendation reason on an 18-row terminal', t => {
  const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 18 });
  let out = '';
  stdout.on('data', chunk => { out += chunk; });
  const screen = new Numbered({ stdin, stdout });
  t.after(() => screen.release());
  const draft = new IntegrationDraft({ sdk: 'TypeScript' });
  const recommendation = sdkRecommendation({ language: { value: 'JavaScript', source: 'detected' }, straddleSdk: null });
  screen.show({
    kind: 'edit', field: 2, project: 'shop', stack: 'JavaScript', lines: [],
    ...draft.editor('sdk', recommendation),
  }, () => assert.fail('No SDK was selected'));
  assert.match(out, /TypeScript \(Recommended\) \[in draft\]\s+Matches your JavaScript project\./);
});

test('Numbered renders edit/privacy hints, emits privacy without committing, and keeps p as text in input/secret/home', (t) => {
  const stdin = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; } });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let out = '';
  stdout.on('data', (chunk) => { out += String(chunk); });
  const screen = new Numbered({ stdin, stdout });
  t.after(() => screen.release());

  const line = (value: string) => {
    stdin.write(value);
    stdin.write('\r');
  };
  const draft = new IntegrationDraft({ products: 'charges', sdk: 'TypeScript' });

  const editActions: Action[] = [];
  screen.show({
    kind: 'edit',
    title: 'Which SDK will your app use?',
    project: 'shop',
    stack: 'TypeScript · Next.js',
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    lines: [],
    items: [{ label: 'TypeScript', tag: 'Recommended' }, { label: 'Python' }],
    index: 0,
  }, (action) => editActions.push(action));

  assert.match(out, /g1–g6 Change answer · g Draft · g0 Language\/framework · p Privacy/);
  line('p');
  assert.deepEqual(editActions, [{ kind: 'privacy' }]);

  const navActions: Action[] = [];
  screen.show({
    kind: 'review',
    title: 'Review your integration',
    project: 'shop',
    stack: 'TypeScript · Next.js',
    editable: true,
    correct: true,
    privacy: true,
    summary: draft.summary(),
    lines: [],
    items: [{ label: 'Continue' }],
    index: 0,
  }, (action) => navActions.push(action));
  line('g0');
  assert.deepEqual(navActions, [{ kind: 'correct' }]);

  const inputActions: Action[] = [];
  screen.show({
    kind: 'input',
    title: 'Which framework?',
    project: 'shop',
    stack: '',
    privacy: true,
    lines: [],
    items: [],
    index: 0,
  }, (action) => inputActions.push(action));
  line('p');
  assert.deepEqual(inputActions, [{ kind: 'input', value: 'p' }]);

  const secretActions: Action[] = [];
  screen.show({
    kind: 'secret',
    title: 'Sandbox key',
    project: 'shop',
    stack: '',
    privacy: true,
    lines: [],
    items: [],
    index: 0,
  }, (action) => secretActions.push(action));
  line('p');
  assert.deepEqual(secretActions, [{ kind: 'input', value: 'p' }]);

  const homeActions: Action[] = [];
  screen.show({
    kind: 'home',
    title: 'Straddle Wizard',
    project: 'shop',
    stack: '',
    privacy: true,
    lines: [],
    items: [{ label: 'Ask' }, { label: 'Build an integration' }],
    index: 0,
    home: { draft: '', placeholder: '', suggest: () => ({}) },
  }, (action) => homeActions.push(action));
  line('p');
  assert.deepEqual(homeActions, [{ kind: 'input', value: 'p' }]);
});

test('Prompter.choose with shortcuts keeps piped input unchanged and executes non-committing stay/return shortcuts on interactive TTY', { timeout: 3000 }, async (t) => {
  const options = [
    { label: 'Charges', value: 'charges' as const, hint: 'Collect payments' },
    { label: 'Payouts', value: 'payouts' as const, hint: 'Send money' },
  ];

  let pipedShortcutCalls = 0;
  const pipedShortcuts: InteractiveShortcut<'charges' | 'payouts'>[] = [
    { key: 'p', label: 'Privacy', run: async () => { pipedShortcutCalls++; return { kind: 'stay' }; } },
    { key: 'b', label: 'Back', run: async () => { pipedShortcutCalls++; return { kind: 'return', value: 'payouts' }; } },
  ];

  const runPiped = async (withShortcuts: boolean) => {
    const input = Object.assign(new PassThrough(), { isTTY: false });
    const output = Object.assign(new PassThrough(), { isTTY: false });
    let text = '';
    output.on('data', (chunk) => { text += String(chunk); });
    const io = new Prompter(input, output, true);
    input.end('p\nb\n2\n');
    const value = await io.choose('Which product?', options, undefined, undefined, undefined, undefined, withShortcuts ? pipedShortcuts : undefined);
    return { value, text };
  };

  const withoutShortcuts = await runPiped(false);
  const withShortcuts = await runPiped(true);
  assert.equal(withShortcuts.value, 'payouts');
  assert.equal(withShortcuts.text, withoutShortcuts.text);
  assert.match(withShortcuts.text, /Enter a number from 1 to 2\./);
  assert.doesNotMatch(withShortcuts.text, /Privacy|Back/);
  assert.equal(pipedShortcutCalls, 0);

  const env = process.env;
  process.env = { ...env, TERM: 'xterm-256color', CI: '', NO_COLOR: '1' };
  t.after(() => { process.env = env; });
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let ttyOut = '';
  output.on('data', (chunk) => { ttyOut += String(chunk); });
  const see = async (needle: string) => {
    while (!stripAnsi(ttyOut).includes(needle)) await once(output, 'data', { signal: t.signal });
    const snapshot = stripAnsi(ttyOut);
    ttyOut = '';
    return snapshot;
  };
  const io = new Prompter(input, output, true);

  let privacyVisits = 0;
  const ttyShortcuts: InteractiveShortcut<'charges' | 'payouts' | 'back'>[] = [
    { key: 'p', label: 'Privacy', run: async () => { privacyVisits++; io.say('Privacy details shown.'); return { kind: 'stay' }; } },
    { key: 'b', label: 'Back', run: async () => ({ kind: 'return', value: 'back' }) },
  ];

  const firstPrompt = io.choose<'charges' | 'payouts' | 'back'>('Which product?', options, 0, undefined, undefined, undefined, ttyShortcuts);
  const firstScreen = await see('Choose [1]:');
  assert.match(firstScreen, /p Privacy · b Back/);
  input.write('P');
  input.write('\r');
  const reprompt = await see('Choose [1]:');
  assert.match(reprompt, /Privacy details shown\./);
  assert.match(reprompt, /Which product\?/);
  assert.equal(privacyVisits, 1);
  input.write('1');
  input.write('\r');
  assert.equal(await firstPrompt, 'charges');

  const secondPrompt = io.choose<'charges' | 'payouts' | 'back'>('Which product?', options, 0, undefined, undefined, undefined, ttyShortcuts);
  await see('Choose [1]:');
  input.write('b');
  input.write('\r');
  assert.equal(await secondPrompt, 'back');
});
