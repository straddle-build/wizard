import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendEvents, sweepTranscriptMarkers, transcriptCursorPath } from '../src/events.ts';
import { approvalHash } from '../src/progress.ts';
import { WIZARD_DIR, loadReceipt, newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { PR_SUMMARY_FILE } from '../src/summary.ts';
import { CLI, SKILLS_SOURCE, runWizard, tempDir, writeFiles } from './helpers.ts';

const skipUnix = process.platform === 'win32';

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function makeFifo(path: string): boolean {
  return !skipUnix && spawnSync('mkfifo', [path]).status === 0;
}

function externalStateDir(repo: string, opts?: { planHash?: string; sessionId?: string }) {
  const outside = realpathSync(tempDir('state-outside'));
  const receipt = newReceipt({ repo, program: 'integrate', pid: process.pid });
  receipt.client = 'claude';
  receipt.mode = 'auto';
  receipt.state = 'ready';
  receipt.stateReason = 'EXTERNAL_RECEIPT_CANARY';
  receipt.context.choices = { products: 'payouts', integrationType: 'direct', sdk: 'Go', notificationPath: 'webhook endpoint' };
  const sessionId = opts?.sessionId ?? 'ext12345-0000';
  receipt.sessions = [{
    client: 'claude',
    sessionId,
    skills: ['straddle-plan'],
    startedAt: '2026-10-03T10:00:00.000Z',
    endedAt: '2026-10-03T10:01:00.000Z',
    exit: { code: 0, signal: null },
    changedFiles: ['external/leaked.ts'],
    evidenceLimits: ['EXTERNAL_EVIDENCE_LIMIT'],
    checklist: [],
  }];
  const receiptFile = join(outside, 'receipt.json');
  writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  const events = [
    { at: '2026-10-03T10:00:01.000Z', kind: 'session-start', session: sessionId },
    { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-decisions' },
    { at: '2026-10-03T10:00:03.000Z', kind: 'edit', path: 'external-edit.ts' },
    ...(opts?.planHash ? [{ at: '2026-10-03T10:00:04.000Z', kind: 'go-live-skipped', planHash: opts.planHash }] : []),
  ];
  const eventsFile = join(outside, 'events.jsonl');
  writeFileSync(eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
  return { outside, receiptFile, eventsFile, receiptHash: sha256(receiptFile), eventsHash: sha256(eventsFile) };
}

function approvedPlanText(): { text: string; planHash: string } {
  const body = [
    '# Straddle integration plan',
    '',
    '## Decisions',
    '',
    '| # | Decision | Answer | Source | Why |',
    '| --- | --- | --- | --- | --- |',
    '| 1 | Integration type | direct | developer | single business account |',
    '| 2 | Products | charges | developer | pay-by-bank checkout |',
    '| 3 | SDK | TypeScript | developer | Next.js app |',
    '| 4 | Notification path | webhook endpoint | developer | server route available |',
    '',
  ].join('\n');
  const planHash = approvalHash(body);
  return {
    planHash,
    text: `${body}- Plan state: Approved\n- Approval: 2026-10-03, "approved", sha256 ${planHash}\n`,
  };
}

function readyForGoLiveFiles(): { files: Record<string, string>; planHash: string } {
  const { text, planHash } = approvedPlanText();
  return {
    planHash,
    files: {
      'straddle-setup.md': '# Straddle setup\n\n- Status: complete\n',
      'straddle-integration-plan.md': text,
      'straddle-integration-report.md': `# Straddle integration report\n\n- Status: complete\n- Plan: straddle-integration-plan.md\n- Plan hash: ${planHash}\n`,
      'straddle-test-evidence.md': `# Straddle test evidence\n\n- Status: complete\n- Plan: straddle-integration-plan.md\n- Plan hash: ${planHash}\n`,
    },
  };
}

test('CLI status, log, and summary refuse symlinked .straddle-wizard directory pointing outside the repository', async () => {
  const repo = realpathSync(tempDir('cli-ext-dir'));
  const ext = externalStateDir(repo);
  symlinkSync(ext.outside, join(repo, WIZARD_DIR));

  const st = await runWizard(['status', '--json'], { cwd: repo });
  assert.equal(st.code, 0, st.stderr);
  const stJson = JSON.parse(st.stdout) as { run: { error?: string; reason?: string } | null };
  assert.ok(stJson.run?.error, `expected run.error, got: ${st.stdout}`);
  assert.match(stJson.run.error, /\.straddle-wizard is a symlink/i);
  assert.ok(!st.stdout.includes('EXTERNAL_RECEIPT_CANARY'));

  const stPlain = await runWizard(['status'], { cwd: repo });
  assert.equal(stPlain.code, 0, stPlain.stderr);
  assert.match(stPlain.stdout, /unreadable receipt:.*\.straddle-wizard is a symlink/i);
  assert.ok(!stPlain.stdout.includes('EXTERNAL_RECEIPT_CANARY'));

  const lg = await runWizard(['log'], { cwd: repo });
  assert.equal(lg.code, 1);
  assert.match(lg.stderr, /\.straddle-wizard is a symlink/i);
  assert.equal(existsSync(join(ext.outside, 'session-log.html')), false);

  const sm = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(sm.code, 1);
  const smJson = JSON.parse(sm.stdout) as { ok: boolean; error?: string };
  assert.equal(smJson.ok, false);
  assert.match(smJson.error ?? '', /\.straddle-wizard is a symlink/i);
  assert.equal(existsSync(join(repo, PR_SUMMARY_FILE)), false);

  assert.equal(sha256(ext.receiptFile), ext.receiptHash);
  assert.equal(sha256(ext.eventsFile), ext.eventsHash);
  assert.equal(lstatSync(join(repo, WIZARD_DIR)).isSymbolicLink(), true);
});

test('summary uses the local plan when private state is inaccessible', { skip: skipUnix || process.getuid?.() === 0 }, async () => {
  const repo = realpathSync(tempDir('cli-inaccessible'));
  writeFiles(repo, { 'straddle-integration-plan.md': approvedPlanText().text });
  const state = join(repo, WIZARD_DIR);
  mkdirSync(state, { mode: 0 });
  try {
    const result = await runWizard(['summary', '--json'], { cwd: repo });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).receiptState, null);
    assert.match(readFileSync(join(repo, PR_SUMMARY_FILE), 'utf8'), /charges/i);
  } finally {
    chmodSync(state, 0o700);
  }
});

test('CLI summary with local contract files ignores external receipt and events behind symlinked .straddle-wizard', async () => {
  const repo = realpathSync(tempDir('cli-ext-dir-contracts'));
  const { files, planHash } = readyForGoLiveFiles();
  writeFiles(repo, files);
  const ext = externalStateDir(repo, { planHash });
  symlinkSync(ext.outside, join(repo, WIZARD_DIR));

  const sm = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(sm.code, 0, sm.stderr);
  const smJson = JSON.parse(sm.stdout) as { ok: boolean; receiptState: string | null; goLiveSkipped: boolean };
  assert.equal(smJson.ok, true);
  assert.equal(smJson.receiptState, null);
  assert.equal(smJson.goLiveSkipped, false);
  assert.ok(!sm.stdout.includes('EXTERNAL_RECEIPT_CANARY'));
  assert.ok(!sm.stdout.includes('external/leaked.ts'));
  assert.ok(!sm.stdout.includes('EXTERNAL_EVIDENCE_LIMIT'));
  assert.equal(sha256(ext.receiptFile), ext.receiptHash);
  assert.equal(sha256(ext.eventsFile), ext.eventsHash);

  // Control: the same fixture with a real state dir and regular events file reports goLiveSkipped: true.
  rmSync(join(repo, WIZARD_DIR));
  mkdirSync(join(repo, WIZARD_DIR), { mode: 0o700 });
  writeFileSync(join(repo, WIZARD_DIR, 'events.jsonl'), readFileSync(ext.eventsFile), { mode: 0o600 });
  const control = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(control.code, 0, control.stderr);
  assert.equal((JSON.parse(control.stdout) as { goLiveSkipped: boolean }).goLiveSkipped, true);
});

test('CLI status, log, and summary refuse symlinked receipt.json and preserve external target and symlink', async () => {
  const repo = realpathSync(tempDir('cli-sym-receipt'));
  mkdirSync(join(repo, WIZARD_DIR), { mode: 0o700 });
  const ext = externalStateDir(repo);
  const receiptLink = join(repo, WIZARD_DIR, 'receipt.json');
  symlinkSync(ext.receiptFile, receiptLink);

  const st = await runWizard(['status', '--json'], { cwd: repo });
  assert.equal(st.code, 0, st.stderr);
  const stJson = JSON.parse(st.stdout) as { run: { error?: string } | null };
  assert.ok(stJson.run?.error, st.stdout);
  assert.match(stJson.run.error, /receipt\.json is a symlink, not a regular file/i);
  assert.ok(!st.stdout.includes('EXTERNAL_RECEIPT_CANARY'));

  const sm = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(sm.code, 1);
  const smJson = JSON.parse(sm.stdout) as { ok: boolean; error?: string };
  assert.equal(smJson.ok, false);
  assert.match(smJson.error ?? '', /receipt\.json is a symlink, not a regular file/i);
  assert.equal(existsSync(join(repo, PR_SUMMARY_FILE)), false);

  writeFileSync(join(repo, WIZARD_DIR, 'events.jsonl'), JSON.stringify({ at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-decisions' }) + '\n', { mode: 0o600 });
  const lg = await runWizard(['log'], { cwd: repo });
  assert.equal(lg.code, 0, lg.stderr);
  const html = readFileSync(join(repo, WIZARD_DIR, 'session-log.html'), 'utf8');
  assert.match(html, /invalid receipt/i);
  assert.match(html, /regular file/i);
  assert.ok(!html.includes('EXTERNAL_RECEIPT_CANARY'));

  assert.equal(sha256(ext.receiptFile), ext.receiptHash);
  assert.equal(lstatSync(receiptLink).isSymbolicLink(), true);
});

test('CLI log, summary, and status refuse symlinked events.jsonl without reading external events or mutating receipt', async () => {
  const repo = realpathSync(tempDir('cli-sym-events'));
  const { files, planHash } = readyForGoLiveFiles();
  writeFiles(repo, files);
  const receipt = newReceipt({ repo, program: 'integration', pid: 999_999_99 });
  receipt.client = 'claude';
  receipt.mode = 'auto';
  receipt.state = 'running';
  receipt.sessions = [{
    client: 'claude',
    sessionId: null,
    skills: ['straddle-plan'],
    startedAt: '2026-10-03T09:59:00.000Z',
    endedAt: null,
    exit: null,
    changedFiles: [],
    evidenceLimits: [],
    checklist: [],
  }];
  saveReceipt(receipt);
  const receiptFile = join(repo, WIZARD_DIR, 'receipt.json');
  const receiptBefore = sha256(receiptFile);

  const ext = externalStateDir(repo, { planHash, sessionId: 'ext-sess-9999' });
  const eventsLink = join(repo, WIZARD_DIR, 'events.jsonl');
  symlinkSync(ext.eventsFile, eventsLink);

  const lg = await runWizard(['log'], { cwd: repo });
  assert.equal(lg.code, 1);
  assert.match(lg.stderr, /events\.jsonl is a symlink, not a regular file/i);
  assert.equal(existsSync(join(repo, WIZARD_DIR, 'session-log.html')), false);

  const sm = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(sm.code, 0, sm.stderr);
  const smJson = JSON.parse(sm.stdout) as { ok: boolean; goLiveSkipped: boolean };
  assert.equal(smJson.ok, true);
  assert.equal(smJson.goLiveSkipped, false);

  const st = await runWizard(['status', '--json'], { cwd: repo });
  assert.equal(st.code, 0, st.stderr);
  const stJson = JSON.parse(st.stdout) as { run: { state: string; progress: string; skippedSteps: string[] } };
  assert.equal(stJson.run.state, 'aborted');
  assert.deepEqual(stJson.run.skippedSteps, []);
  assert.match(stJson.run.progress, /couldn't read \.straddle-wizard\/events\.jsonl \(events\.jsonl is a symlink, not a regular file\)/i);
  assert.equal(stJson.run.progress.includes(ext.outside), false);
  const loaded = loadReceipt(repo);
  assert.equal(loaded.kind, 'found');
  if (loaded.kind === 'found') assert.equal(loaded.receipt.sessions[0]?.sessionId, null);

  assert.equal(sha256(receiptFile), receiptBefore);
  assert.equal(sha256(ext.eventsFile), ext.eventsHash);
  assert.equal(lstatSync(eventsLink).isSymbolicLink(), true);

  // Control: replacing the symlink with a regular events.jsonl makes both summary and status report the skip.
  rmSync(eventsLink);
  writeFileSync(eventsLink, readFileSync(ext.eventsFile), { mode: 0o600 });
  const controlSm = await runWizard(['summary', '--json'], { cwd: repo });
  assert.equal(controlSm.code, 0, controlSm.stderr);
  assert.equal((JSON.parse(controlSm.stdout) as { goLiveSkipped: boolean }).goLiveSkipped, true);
  const controlSt = await runWizard(['status', '--json'], { cwd: repo });
  assert.equal(controlSt.code, 0, controlSt.stderr);
  const controlStJson = JSON.parse(controlSt.stdout) as { run: { progress: string; skippedSteps: string[] } };
  assert.deepEqual(controlStJson.run.skippedSteps, ['straddle-go-live']);
  assert.doesNotMatch(controlStJson.run.progress, /couldn't read/i);
});

test('CLI handles non-directory .straddle-wizard, directory/FIFO state entries, and directory/FIFO session-log.html without blocking or mutating', async () => {
  const fileParentRepo = realpathSync(tempDir('cli-parent-file'));
  writeFileSync(join(fileParentRepo, WIZARD_DIR), 'KEEP_ME_INTACT');
  const fileParentBefore = sha256(join(fileParentRepo, WIZARD_DIR));

  const stFile = await runWizard(['status', '--json'], { cwd: fileParentRepo });
  assert.equal(stFile.code, 0, stFile.stderr);
  assert.match((JSON.parse(stFile.stdout) as { run: { error?: string } }).run.error ?? '', /\.straddle-wizard is not a directory/i);

  const lgFile = await runWizard(['log'], { cwd: fileParentRepo });
  assert.equal(lgFile.code, 1);
  assert.match(lgFile.stderr, /\.straddle-wizard is not a directory/i);

  const smFile = await runWizard(['summary', '--json'], { cwd: fileParentRepo });
  assert.equal(smFile.code, 1);
  assert.match((JSON.parse(smFile.stdout) as { error?: string }).error ?? '', /\.straddle-wizard is not a directory/i);
  assert.equal(sha256(join(fileParentRepo, WIZARD_DIR)), fileParentBefore);

  const specialRepo = realpathSync(tempDir('cli-special-files'));
  mkdirSync(join(specialRepo, WIZARD_DIR), { mode: 0o700 });
  mkdirSync(join(specialRepo, WIZARD_DIR, 'receipt.json'));
  mkdirSync(join(specialRepo, WIZARD_DIR, 'events.jsonl'));

  const stDir = await runWizard(['status', '--json'], { cwd: specialRepo });
  assert.equal(stDir.code, 0, stDir.stderr);
  assert.match((JSON.parse(stDir.stdout) as { run: { error?: string } }).run.error ?? '', /receipt\.json is not a regular file/i);

  const lgDir = await runWizard(['log'], { cwd: specialRepo });
  assert.equal(lgDir.code, 1);
  assert.match(lgDir.stderr, /events\.jsonl is not a regular file/i);

  const smDir = await runWizard(['summary', '--json'], { cwd: specialRepo });
  assert.equal(smDir.code, 1);
  assert.match((JSON.parse(smDir.stdout) as { error?: string }).error ?? '', /receipt\.json is not a regular file/i);

  const fifoRepo = realpathSync(tempDir('cli-fifos'));
  mkdirSync(join(fifoRepo, WIZARD_DIR), { mode: 0o700 });
  if (makeFifo(join(fifoRepo, WIZARD_DIR, 'receipt.json')) && makeFifo(join(fifoRepo, WIZARD_DIR, 'events.jsonl'))) {
    const stFifo = await runWizard(['status', '--json'], { cwd: fifoRepo });
    assert.equal(stFifo.code, 0, stFifo.stderr);
    assert.match((JSON.parse(stFifo.stdout) as { run: { error?: string } }).run.error ?? '', /receipt\.json is not a regular file/i);

    const lgFifo = await runWizard(['log'], { cwd: fifoRepo });
    assert.equal(lgFifo.code, 1);
    assert.match(lgFifo.stderr, /events\.jsonl is not a regular file/i);

    const smFifo = await runWizard(['summary', '--json'], { cwd: fifoRepo });
    assert.equal(smFifo.code, 1);
    assert.match((JSON.parse(smFifo.stdout) as { error?: string }).error ?? '', /receipt\.json is not a regular file/i);
  }

  const fifoParentRepo = realpathSync(tempDir('cli-fifo-parent'));
  if (makeFifo(join(fifoParentRepo, WIZARD_DIR))) {
    const stParentFifo = await runWizard(['status', '--json'], { cwd: fifoParentRepo });
    assert.equal(stParentFifo.code, 0, stParentFifo.stderr);
    assert.match((JSON.parse(stParentFifo.stdout) as { run: { error?: string } }).run.error ?? '', /\.straddle-wizard is not a directory/i);

    const lgParentFifo = await runWizard(['log'], { cwd: fifoParentRepo });
    assert.equal(lgParentFifo.code, 1);
    assert.match(lgParentFifo.stderr, /\.straddle-wizard is not a directory/i);
  }

  const badLogDest = realpathSync(tempDir('cli-log-dest-dir'));
  mkdirSync(join(badLogDest, WIZARD_DIR), { mode: 0o700 });
  writeFileSync(join(badLogDest, WIZARD_DIR, 'events.jsonl'), JSON.stringify({ at: '2026-10-03T10:00:01.000Z', kind: 'turn-end' }) + '\n', { mode: 0o600 });
  mkdirSync(join(badLogDest, WIZARD_DIR, 'session-log.html'));
  const lgBadDest = await runWizard(['log', '--dir', badLogDest], { cwd: specialRepo });
  assert.equal(lgBadDest.code, 1);
  assert.match(lgBadDest.stderr, /session-log\.html is not a regular file/i);
  assert.equal(lstatSync(join(badLogDest, WIZARD_DIR, 'session-log.html')).isDirectory(), true);
  assert.deepEqual(readdirSync(join(badLogDest, WIZARD_DIR)).filter((name) => name.endsWith('.tmp')), []);
  rmSync(join(badLogDest, WIZARD_DIR, 'session-log.html'), { recursive: true });
  if (makeFifo(join(badLogDest, WIZARD_DIR, 'session-log.html'))) {
    const lgFifoDest = await runWizard(['log', '--dir', badLogDest], { cwd: specialRepo });
    assert.equal(lgFifoDest.code, 1);
    assert.match(lgFifoDest.stderr, /session-log\.html is not a regular file/i);
    assert.equal(lstatSync(join(badLogDest, WIZARD_DIR, 'session-log.html')).isFIFO(), true);
    assert.deepEqual(readdirSync(join(badLogDest, WIZARD_DIR)).filter((name) => name.endsWith('.tmp')), []);
  }

  const symlinkedWorkspace = join(realpathSync(tempDir('cli-symlink-ws')), 'project-link');
  const realProject = realpathSync(tempDir('cli-real-project'));
  saveReceipt(newReceipt({ repo: realProject, program: 'plan', pid: process.pid }));
  symlinkSync(realProject, symlinkedWorkspace);
  const stWorkspace = await runWizard(['status', '--json', '--dir', symlinkedWorkspace], { cwd: specialRepo });
  assert.equal(stWorkspace.code, 0, stWorkspace.stderr);
  assert.equal((JSON.parse(stWorkspace.stdout) as { run: { program?: string } }).run.program, 'plan');
});

test('appendEvents and sweepTranscriptMarkers refuse symlinked parent, nested symlink parent, FIFO target, and symlinked lock files without mutating external targets', () => {
  const repo = realpathSync(tempDir('events-write-guard'));
  const outside = realpathSync(tempDir('events-write-out'));
  symlinkSync(outside, join(repo, WIZARD_DIR));

  const linkedParentEvents = join(repo, WIZARD_DIR, 'events.jsonl');
  assert.throws(() => appendEvents(linkedParentEvents, [{ at: '2026-10-03T10:00:00.000Z', kind: 'turn-end' }]));
  assert.deepEqual(readdirSync(outside), []);

  const transcript = join(repo, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'text', text: 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"01-decisions"}' }] } }) + '\n');
  assert.throws(() => sweepTranscriptMarkers(linkedParentEvents, transcript, '2026-10-03T10:00:00.000Z'));
  assert.deepEqual(readdirSync(outside), []);

  rmSync(join(repo, WIZARD_DIR));
  mkdirSync(join(repo, WIZARD_DIR), { mode: 0o700 });
  symlinkSync(outside, join(repo, WIZARD_DIR, 'reviews'));
  const nestedEvents = join(repo, WIZARD_DIR, 'reviews', 'events.jsonl');
  assert.throws(() => appendEvents(nestedEvents, [{ at: '2026-10-03T10:00:00.000Z', kind: 'turn-end' }]));
  assert.deepEqual(readdirSync(outside), []);
  rmSync(join(repo, WIZARD_DIR, 'reviews'));

  const realEvents = join(repo, WIZARD_DIR, 'events.jsonl');
  const victim = join(outside, 'victim.db');
  writeFileSync(victim, 'VICTIM_BYTES');
  symlinkSync(victim, `${realEvents}.sqlite`);
  assert.throws(() => appendEvents(realEvents, [{ at: '2026-10-03T10:00:00.000Z', kind: 'turn-end' }]));
  assert.throws(() => sweepTranscriptMarkers(realEvents, transcript, '2026-10-03T10:00:00.000Z'));
  assert.equal(readFileSync(victim, 'utf8'), 'VICTIM_BYTES');
  assert.equal(existsSync(realEvents), false);
  assert.equal(existsSync(transcriptCursorPath(realEvents)), false);
  rmSync(`${realEvents}.sqlite`);

  if (makeFifo(realEvents)) {
    assert.throws(() => appendEvents(realEvents, [{ at: '2026-10-03T10:00:00.000Z', kind: 'turn-end' }]));
    assert.throws(() => sweepTranscriptMarkers(realEvents, transcript, '2026-10-03T10:00:00.000Z'));
    assert.equal(lstatSync(realEvents).isFIFO(), true);
  }
});

test('Start fresh refuses symlinked or directory events.jsonl and leaves it and the prior receipt in place', async () => {
  const repo = realpathSync(tempDir('cli-fresh-bad-events'));
  const outside = realpathSync(tempDir('cli-fresh-bad-events-out'));
  const extEvents = join(outside, 'events.jsonl');
  writeFileSync(extEvents, 'external-events\n');
  const prior = newReceipt({ repo, program: 'plan', pid: 999_999_99 });
  prior.client = 'claude';
  prior.mode = 'manual';
  saveReceipt(prior);
  const receiptFile = receiptPath(repo);
  const priorRaw = readFileSync(receiptFile, 'utf8');
  const eventsFile = join(repo, WIZARD_DIR, 'events.jsonl');
  symlinkSync(extEvents, eventsFile);

  const linked = await runWizard(['plan', '--client', 'claude', '--mode', 'manual'], { cwd: repo, input: ['2', '1', '1', '1', '1', '1'] });
  assert.equal(linked.code, 1, linked.stdout + linked.stderr);
  assert.match(linked.stderr, /events\.jsonl is a symlink, not a regular file/i);
  assert.equal(lstatSync(eventsFile).isSymbolicLink(), true);
  assert.equal(readFileSync(receiptFile, 'utf8'), priorRaw);
  assert.deepEqual(readdirSync(join(repo, WIZARD_DIR)).filter((f) => f.startsWith('events.jsonl.')), []);

  rmSync(eventsFile);
  mkdirSync(eventsFile);
  const dirRes = await runWizard(['plan', '--client', 'claude', '--mode', 'manual'], { cwd: repo, input: ['2', '1', '1', '1', '1', '1'] });
  assert.equal(dirRes.code, 1, dirRes.stdout + dirRes.stderr);
  assert.match(dirRes.stderr, /events\.jsonl is not a regular file/i);
  assert.equal(lstatSync(eventsFile).isDirectory(), true);
  assert.equal(readFileSync(receiptFile, 'utf8'), priorRaw);
});

test('Ctrl-C exits 130 cleanly without an uncaught stack trace when receipt.json becomes a symlink mid-prompt', { skip: skipUnix }, async () => {
  const repo = realpathSync(tempDir('cli-sigint-symlink'));
  const outside = realpathSync(tempDir('cli-sigint-symlink-out'));
  const ext = join(outside, 'receipt.json');
  writeFileSync(ext, 'KEEP_EXTERNAL\n');
  const child = spawn(process.execPath, [CLI, 'plan', '--bundle', SKILLS_SOURCE], {
    cwd: repo,
    env: { ...process.env, NO_COLOR: '1', STRADDLE_WIZARD_OFFLINE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let stage = 0;
  const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    if (stage === 0 && out.includes('Choose [1]: ')) {
      stage = 1;
      child.stdin.write('1\n');
    } else if (stage === 1 && out.includes('Choose: ')) {
      stage = 2;
      rmSync(receiptPath(repo));
      symlinkSync(ext, receiptPath(repo));
      child.kill('SIGINT');
    }
  });
  child.stderr.on('data', (chunk) => { err += chunk.toString(); });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  assert.equal(code, 130, `stdout:\n${out}\nstderr:\n${err}`);
  assert.match(out, /receipt\.json is a symlink, not a regular file/i);
  assert.equal(err, '');
  assert.equal(readFileSync(ext, 'utf8'), 'KEEP_EXTERNAL\n');
});
