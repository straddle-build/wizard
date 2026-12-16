import { parentPort, workerData } from 'node:worker_threads';
import type { Bundle } from './bundle.ts';
import { inspectClient, type ClientName, type ClientState } from './clients.ts';
import { prepareBundle } from './journey.ts';
import { Prompter, type Option } from './ui.ts';

export type CheckMessage =
  | { kind: 'confirm'; title: string; lines: string[]; options: string[] }
  | { kind: 'checking'; title: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'ready'; bundle: Bundle; state?: ClientState; lines: string[] };

class CheckPrompter extends Prompter {
  readonly lines: string[] = [];
  override say(line = '') { this.lines.push(line); }
  override async choose<T>(title: string, options: readonly Option<T>[]) {
    const answer = new Promise<number | null>((resolve) => parentPort!.once('message', resolve));
    parentPort!.postMessage({ kind: 'confirm', lines: this.lines.splice(0), title, options: options.map((o) => o.label) } satisfies CheckMessage);
    const index = await answer;
    return index === null ? null : options[index]?.value ?? null;
  }
}

const { bundlePath, client, label, yes }: { bundlePath?: string; client: ClientName | null; label: string; yes?: boolean } = workerData;
const io = new CheckPrompter(process.stdin, process.stderr);
const controller = new AbortController();
parentPort!.on('message', choice => {
  if (choice === null) controller.abort();
});
const { signal } = controller;
const result = await prepareBundle(io, { env: process.env, override: bundlePath, signal }, Boolean(yes));
if (result?.ok) {
  if (client) parentPort!.postMessage({ kind: 'checking', title: `Checking ${label}…` } satisfies CheckMessage);
  const state = client ? await inspectClient(client, process.env, result.bundle, process.platform, { signal }) : undefined;
  parentPort!.postMessage({ kind: 'ready', bundle: result.bundle, state, lines: io.lines } satisfies CheckMessage);
} else if (result) {
  parentPort!.postMessage({ kind: 'failed', reason: result.reason } satisfies CheckMessage);
}
parentPort!.close();
