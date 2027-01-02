import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import {
  executeReconcileForWorkbench, executeReconcileSyncForWorkbench, type ReconcileSubmitPayload, type ReconcileSyncPayload,
} from '../src/reconcile.ts';

// The Straddle CLI's own JSON for a local store, and a stand-in CLI that prints it. The Node 22.18 CI job has no skills
// checkout, which helpers.ts needs, so nothing here imports it.

export const SANDBOX = 'https://sandbox.straddle.com';
export const CHARGE = '11111111-1111-4111-8111-111111111111';
export const PAYOUT = '22222222-2222-4222-8222-222222222222';
export const charge = { id: CHARGE, type: 'charge', status: 'paid', amount: 1000 };
export const payout = { id: PAYOUT, type: 'payout', status: 'pending', amount: 500 };

export const bucket = (...payments: (typeof charge)[]) => ({
  payment_count: payments.length, payment_total: payments.reduce((sum, { amount }) => sum + amount, 0), payments,
});
export const deposit = (id: string, ...payments: (typeof charge)[]) => ({
  funding_event_id: id, status: 'paid', direction: 'deposit', funding_amount: 1000, ...bucket(...payments),
});
export const SYNCED_AT = new Date().toISOString();
export const synced = (resource: string) => ({ resource, last_synced_at: SYNCED_AT, status: 'complete', complete: true, total_count: 1 });

export function provenance(changes: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) {
  return {
    source: 'local', scope: { profile: null, environment: SANDBOX, integration_type: null, acting_account: null, ...scope },
    complete: true, resources: [synced('payments'), synced('funding_events')], ...changes,
  };
}
export const full = (changes: Record<string, unknown> = {}) => ({
  funding_events: [deposit('fe_a', charge)], outstanding: bucket(payout), provenance: provenance(), ...changes,
});
export const unsynced = (status: string, reason: string, detail?: string) => provenance({
  complete: false, incomplete_reasons: [`funding_events: ${reason}`], warnings: [`funding_events sync: ${status} (${reason}).`],
  resources: [synced('payments'), { resource: 'funding_events', last_synced_at: null, status, complete: false, total_count: 0, reason, detail }],
});

export const SYNC_OK = [
  { event: 'sync_start', resource: 'payments' }, { event: 'sync_complete', resource: 'payments', total: 3 },
  { event: 'sync_complete', resource: 'funding-events', total: 2 },
  { event: 'sync_summary', total_records: 5, resources: 2, success: 2, warned: 0, errored: 0 },
].map(event => JSON.stringify(event)).join('\n');

export interface Reply { stdout?: unknown; stderr?: string; code?: number }

// A stand-in CLI: it logs each call and plays the next reply queued for that subcommand, repeating the last one.
export function fixture(t: TestContext, platform = "integration_type = 'account'\n") {
  const home = mkdtempSync(join(tmpdir(), 'wizard-reconcile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const log = join(home, 'calls.jsonl');
  const path = join(home, 'straddle.cjs');
  if (platform) {
    const config = join(home, '.config', 'straddle');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'platform.toml'), platform);
  }
  const replies: Record<string, Reply[]> = { reconcile: [{ stdout: full() }], sync: [{ stdout: SYNC_OK }] };
  const save = () => {
    const printed = Object.fromEntries(Object.entries(replies).map(([name, list]) =>
      [name, list.map(({ stdout = '', ...rest }) => ({ ...rest, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout) }))]));
    writeFileSync(path, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : [];
fs.appendFileSync(log, JSON.stringify({ args, environment: process.env.STRADDLE_ENVIRONMENT, base: process.env.STRADDLE_BASE_URL }) + '\\n');
const queue = ${JSON.stringify(printed)}[args[0]];
const reply = queue[Math.min(before.filter(call => call.args[0] === args[0]).length, queue.length - 1)];
process.stdout.write(reply.stdout);
process.stderr.write(reply.stderr ?? '');
process.exitCode = reply.code ?? 0;
`, { mode: 0o755 });
  };
  save();
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: '', STRADDLE_API_KEY: 'sk_test_synthetic' };
  const cli = { kind: 'bundled' as const, path };
  return {
    home, env, cli, log,
    respond(next: { reconcile?: Reply[]; sync?: Reply[] }) { Object.assign(replies, next); save(); },
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; environment: string; base: string }) : [],
    read: (payload: Partial<ReconcileSubmitPayload> = {}, signal?: AbortSignal) =>
      executeReconcileForWorkbench({ environment: 'sandbox', mode: 'all', ...payload }, env, signal, cli),
    sync: (payload: Partial<ReconcileSyncPayload> = {}, signal?: AbortSignal) =>
      executeReconcileSyncForWorkbench({ environment: 'sandbox', ...payload }, env, signal, cli),
  };
}
