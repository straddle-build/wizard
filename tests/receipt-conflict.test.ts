import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadReceipt, newReceipt, receiptPath, saveReceipt } from '../src/receipt.ts';
import { ReceiptConflict } from '../src/receipt-store.ts';
import { nextRepo, runWizard } from './helpers.ts';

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
