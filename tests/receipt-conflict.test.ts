import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadReceipt, newReceipt, receiptPath, recordedSessions, saveReceipt } from '../src/receipt.ts';
import { ReceiptConflict } from '../src/receipt-store.ts';
import { fakeClaude, nextRepo, runWizard, tempDir } from './helpers.ts';

function plan(repo: string, products: 'payouts' | 'charges') {
  const run = newReceipt({ repo, program: 'plan', pid: process.pid });
  run.context.choices = { products, sdk: 'TypeScript', integrationType: 'direct', notificationPath: 'webhook endpoint' };
  return run;
}

test('stale sessions cannot replace, archive or delete a newer Plan', () => {
  const repo = nextRepo();
  const first = plan(repo, 'payouts');
  const second = plan(repo, 'charges');
  saveReceipt(first);
  assert.throws(() => saveReceipt(second), ReceiptConflict);
  const prior = readFileSync(receiptPath(repo), 'utf8');
  saveReceipt(second, { previous: first, prepare() { } });
  const current = readFileSync(receiptPath(repo), 'utf8');
  const contract = join(repo, 'straddle-integration-plan.md');
  writeFileSync(contract, 'Charges draft');
  first.state = 'aborted';
  assert.throws(() => saveReceipt(first), ReceiptConflict);
  assert.throws(() => saveReceipt(plan(repo, 'payouts'), { previous: first, prepare: () => rmSync(contract) }), ReceiptConflict);
  assert.equal(readFileSync(contract, 'utf8'), 'Charges draft');
  assert.equal(readFileSync(receiptPath(repo), 'utf8'), current);
  const dir = join(repo, '.straddle-wizard');
  const backups = readdirSync(dir).filter(path => path.startsWith('receipt.json.'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dir, backups[0]!), 'utf8'), prior);
});

test('two resumes of the same run cannot roll back completion or recreate a removed receipt', () => {
  const repo = nextRepo();
  const latest = plan(repo, 'charges');
  saveReceipt(latest);
  const older = loadReceipt(repo);
  assert.equal(older.kind, 'found');
  latest.state = 'completed';
  saveReceipt(latest);
  older.receipt.state = 'aborted';
  assert.throws(() => saveReceipt(older.receipt), ReceiptConflict);
  assert.equal(JSON.parse(readFileSync(receiptPath(repo), 'utf8')).state, 'completed');
  rmSync(receiptPath(repo));
  assert.throws(() => saveReceipt(latest), ReceiptConflict);
  assert.equal(loadReceipt(repo).kind, 'none');
});

test('a legacy window that inherited a newer revision still owns the run until it exits', async () => {
  const repo = nextRepo();
  const prior = plan(repo, 'payouts');
  prior.wizardPid = 999_999_999;
  saveReceipt(prior);
  const path = receiptPath(repo);
  const legacy = JSON.stringify({ ...prior, wizardPid: process.pid });
  writeFileSync(path, legacy);
  const result = await runWizard(['resume', '--mode', 'manual'], { cwd: repo, input: ['1', '2'] });
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, new RegExp('Process ' + process.pid));
  assert.equal(readFileSync(path, 'utf8'), legacy);
});

test('a recycled PID cannot block a run saved before this boot', async () => {
  const repo = nextRepo();
  const saved = plan(repo, 'charges');
  saveReceipt(saved);
  writeFileSync(receiptPath(repo), JSON.stringify({ ...saved, state: 'running', updatedAt: '2000-01-01T00:00:00.000Z' }));
  const result = await runWizard(['resume', '--mode', 'manual', '--client', 'claude'], { cwd: repo, input: ['1', '2'] });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const current = JSON.parse(readFileSync(receiptPath(repo), 'utf8'));
  assert.equal(current.runId, saved.runId);
  assert.equal(current.context.choices.products, 'charges');
});

test('a failed fresh start restores the previous events and plan alongside their receipt', () => {
  const repo = nextRepo();
  const previous = plan(repo, 'charges');
  saveReceipt(previous);
  const original = readFileSync(receiptPath(repo), 'utf8');
  const events = join(repo, '.straddle-wizard', 'events.jsonl');
  const draft = join(repo, 'straddle-integration-plan.md');
  writeFileSync(events, 'old events');
  writeFileSync(draft, 'old draft');
  assert.throws(() => saveReceipt(plan(repo, 'payouts'), {
    previous,
    prepare(move) {
      move(events, events + '.previous');
      move(draft, draft + '.previous');
      move(join(repo, 'missing'), join(repo, 'missing.previous'));
    },
  }), { code: 'ENOENT' });
  assert.equal(readFileSync(events, 'utf8'), 'old events');
  assert.equal(readFileSync(draft, 'utf8'), 'old draft');
  assert.equal(readFileSync(receiptPath(repo), 'utf8'), original);
  assert.deepEqual(readdirSync(join(repo, '.straddle-wizard')).filter(file => file.startsWith('receipt.json.')), []);
});

test('invalid owners and malformed archived sessions cannot be resumed', () => {
  const repo = nextRepo();
  const run = plan(repo, 'charges');
  saveReceipt(run);
  for (const fields of [{ wizardPid: 0 }, { wizardPid: -1 }, { wizardPid: 1.5 }, { priorSessions: ['broken'] }, { selectedClient: 'unknown' }]) {
    writeFileSync(receiptPath(repo), JSON.stringify({ ...run, ...fields }));
    assert.equal(loadReceipt(repo).kind, 'invalid');
  }
});

test('two overlapping writer processes cannot both publish the same receipt revision', async () => {
  const repo = nextRepo();
  const syncDir = tempDir('lock-race');
  const seeded = plan(repo, 'payouts');
  saveReceipt(seeded);
  const receiptModule = new URL('../src/receipt.ts', import.meta.url).href;
  const storeModule = new URL('../src/receipt-store.ts', import.meta.url).href;
  const runWriter = (role: 'first' | 'second') => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const script = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadReceipt, saveReceipt } from ${JSON.stringify(receiptModule)};
import { ReceiptConflict } from ${JSON.stringify(storeModule)};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = (file, ms) => { const end = Date.now() + ms; while (!existsSync(file) && Date.now() < end) sleep(5); return existsSync(file); };
const repo = process.env.RACE_REPO;
const sync = process.env.RACE_SYNC;
const role = process.env.RACE_ROLE;
const loaded = loadReceipt(repo);
if (loaded.kind !== 'found') throw new Error('expected saved receipt');
loaded.receipt.stateReason = 'writer-' + role;
writeFileSync(join(sync, role + '-loaded'), '1');
if (role === 'first') {
  if (!waitFor(join(sync, 'second-loaded'), 5000)) throw new Error('second did not load');
} else {
  if (!waitFor(join(sync, 'first-in-prepare'), 5000)) throw new Error('first did not enter prepare');
}
try {
  saveReceipt(loaded.receipt, {
    prepare() {
      writeFileSync(join(sync, role + '-in-prepare'), '1');
      if (role === 'first') waitFor(join(sync, 'second-in-prepare'), 250);
    },
  });
  console.log('saved');
} catch (error) {
  if (error instanceof ReceiptConflict) console.log('conflict');
  else throw error;
}
`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, RACE_REPO: repo, RACE_SYNC: syncDir, RACE_ROLE: role },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr });
    });
  });

  const [first, second] = await Promise.all([runWriter('first'), runWriter('second')]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(first.stdout, 'saved');
  assert.equal(second.stdout, 'conflict');
  assert.equal(existsSync(join(syncDir, 'second-in-prepare')), false);
  assert.equal(JSON.parse(readFileSync(receiptPath(repo), 'utf8')).stateReason, 'writer-first');
});

test('failed receipt rename skips afterSave, restores moved files, cleans backup, and post-publish afterSave error keeps in-memory revision synced', () => {
  const repo = nextRepo();
  const previous = plan(repo, 'charges');
  saveReceipt(previous);
  const originalRevision = previous.writerRevision;
  const draft = join(repo, 'straddle-integration-plan.md');
  writeFileSync(draft, 'keep me');
  let afterSaveRan = false;
  const path = receiptPath(repo);
  assert.throws(() => saveReceipt(plan(repo, 'payouts'), {
    previous,
    prepare(move) {
      move(draft, `${draft}.previous`);
      rmSync(path);
      mkdirSync(path);
      writeFileSync(join(path, 'blocker'), '1');
    },
    afterSave() {
      afterSaveRan = true;
    },
  }));
  assert.equal(afterSaveRan, false);
  assert.equal(readFileSync(draft, 'utf8'), 'keep me');
  assert.equal(previous.writerRevision, originalRevision);
  assert.deepEqual(readdirSync(join(repo, '.straddle-wizard')).filter((f) => f.startsWith('receipt.json.')), []);

  rmSync(path, { recursive: true });
  const fresh = plan(repo, 'charges');
  saveReceipt(fresh);
  fresh.state = 'completed';
  assert.throws(() => saveReceipt(fresh, {
    prepare() { },
    afterSave() { throw new Error('post-publish cleanup failed'); },
  }), /post-publish cleanup failed/);
  // Even after afterSave throws, the receipt object reflects the published revision so a later save succeeds.
  fresh.stateReason = 'updated after cleanup warning';
  saveReceipt(fresh);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).stateReason, 'updated after cleanup warning');
});

test('backup handover refuses to overwrite a dangling symlink at the backup path', () => {
  const repo = nextRepo();
  const previous = plan(repo, 'charges');
  saveReceipt(previous);
  const draft = join(repo, 'straddle-integration-plan.md');
  const backup = `${draft}.previous`;
  writeFileSync(draft, 'keep draft');
  symlinkSync(join(repo, 'missing-target'), backup);
  assert.throws(() => saveReceipt(plan(repo, 'payouts'), {
    previous,
    prepare(move) {
      move(draft, backup);
    },
  }), ReceiptConflict);
  assert.equal(lstatSync(backup).isSymbolicLink(), true);
  assert.equal(readFileSync(draft, 'utf8'), 'keep draft');
});

test('non-array priorSessions with unsupported sessions fails cleanly without throwing TypeError or accepting null', async () => {
  const repo = nextRepo();
  const run = plan(repo, 'charges');
  const piSession = {
    client: 'pi', sessionId: 'pi-session-1234', skills: ['straddle-plan'],
    startedAt: run.createdAt, endedAt: run.createdAt, exit: null,
    changedFiles: [], evidenceLimits: [], checklist: [],
  };
  saveReceipt(run);
  for (const priorSessions of [{}, null, 123, 'corrupt']) {
    writeFileSync(receiptPath(repo), JSON.stringify({ ...run, priorSessions, sessions: [piSession] }));
    const loaded = loadReceipt(repo);
    assert.equal(loaded.kind, 'invalid', String(priorSessions));
    if (loaded.kind === 'invalid') assert.equal(loaded.reason, 'invalid session history');
  }
  writeFileSync(receiptPath(repo), JSON.stringify({ ...run, priorSessions: {}, sessions: [piSession] }));
  const resumed = await runWizard(['resume'], { cwd: repo });
  assert.equal(resumed.code, 1, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout, /invalid session history/i);
  assert.doesNotMatch(resumed.stderr, /TypeError/);
});

test('archiving an unsupported session preserves full chronological order in priorSessions/recordedSessions and prevents stale resume', async () => {
  const repo = nextRepo();
  const run = plan(repo, 'charges');
  const claudeOld = {
    client: 'claude', sessionId: 'claude-old-1111', skills: ['straddle-plan'],
    startedAt: '2026-10-03T10:00:00.000Z', endedAt: '2026-10-03T10:01:00.000Z', exit: { code: 0, signal: null },
    changedFiles: ['src/old.ts'], evidenceLimits: [], checklist: [],
  };
  const piMid = {
    client: 'pi', sessionId: 'pi-mid-2222', skills: ['straddle-plan'],
    startedAt: '2026-10-03T10:02:00.000Z', endedAt: '2026-10-03T10:03:00.000Z', exit: { code: 0, signal: null },
    changedFiles: ['src/mid.ts'], evidenceLimits: [], checklist: [],
  };
  const claudeAfter = {
    client: 'claude', sessionId: 'claude-new-3333', skills: ['straddle-plan'],
    startedAt: '2026-10-03T10:04:00.000Z', endedAt: '2026-10-03T10:05:00.000Z', exit: { code: 0, signal: null },
    changedFiles: ['src/new.ts'], evidenceLimits: [], checklist: [],
  };
  saveReceipt(run);
  writeFileSync(receiptPath(repo), JSON.stringify({ ...run, client: 'claude', sessions: [claudeOld, piMid, claudeAfter] }));
  const loadedThree = loadReceipt(repo);
  assert.equal(loadedThree.kind, 'found');
  if (loadedThree.kind === 'found') {
    assert.deepEqual(loadedThree.receipt.priorSessions?.map((s) => s.sessionId), ['claude-old-1111', 'pi-mid-2222']);
    assert.deepEqual(loadedThree.receipt.sessions.map((s) => s.sessionId), ['claude-new-3333']);
    assert.deepEqual(recordedSessions(loadedThree.receipt).map((s) => s.sessionId), ['claude-old-1111', 'pi-mid-2222', 'claude-new-3333']);
  }

  // When the latest session is unsupported (Claude -> Pi), resume must NOT reopen stale claude-old-1111.
  const resumeRepo = nextRepo();
  const resumeRun = plan(resumeRepo, 'charges');
  resumeRun.mode = 'auto';
  resumeRun.client = 'claude';
  saveReceipt(resumeRun);
  writeFileSync(receiptPath(resumeRepo), JSON.stringify({ ...resumeRun, client: 'pi', sessions: [claudeOld, piMid] }));
  const claude = fakeClaude();
  claude.sessions({ 'straddle-plan': { steps: ['01-decisions'], text: 'STRADDLE_HANDOFF {"skill":"straddle-plan","status":"draft"}' } });
  const res = await runWizard(['resume', '--client', 'claude', '--mode', 'auto'], { cwd: resumeRepo, claude, input: ['1', '1'] });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  const launchCalls = claude.calls().map((line) => JSON.parse(line) as string[]).filter((argv) => argv.includes('--plugin-dir'));
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0]!.includes('--resume'), false, `unexpected stale resume: ${launchCalls[0]!.join(' ')}`);
  const saved = JSON.parse(readFileSync(receiptPath(resumeRepo), 'utf8'));
  assert.deepEqual(saved.priorSessions.map((s: { sessionId: string }) => s.sessionId), ['claude-old-1111', 'pi-mid-2222']);
  assert.equal(saved.sessions.length, 1);
  assert.equal(saved.sessions[0].client, 'claude');
});
