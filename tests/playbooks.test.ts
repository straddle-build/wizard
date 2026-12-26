import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { PLAYBOOKS, resolvePlaybook } from '../src/playbooks.ts';
import { ROOT, fakeClients, releaseServer, runWizard, tempDir, type RunResult } from './helpers.ts';
import { tuiTestOptions } from './tui-frame.ts';

const guides = [
  ['reconcile-payments', 'reconcile', /funding event/i],
  ['payment-progress', 'pipeline', /status/i],
  ['returns', 'failed-payments', /failed|reversed/i],
  ['identity-review', 'review-queue', /customers and paykeys/i],
  ['expiring-paykeys', 'expiring', /blocked/i],
  ['account-cash-flow', 'cashflow', /charges and payouts/i],
  ['investigate-data', 'search', /search|query/i],
] as const;
const slugs = guides.map(([slug]) => slug);

test('payment questions and aliases lead to the published guide, never an investigation', () => {
  assert.deepEqual(PLAYBOOKS.map((guide) => guide.slug), slugs);
  for (const [slug, alias, question] of guides) {
    const guide = resolvePlaybook(slug);
    assert.ok(guide);
    assert.equal(guide.id, `playbook.${slug}`);
    assert.match(guide.answers, question);
    assert.equal(guide.sourceUrl, `https://docs.straddle.com/playbooks/${slug}`);
    assert.equal(guide.availability, 'guide_only');
    assert.equal(guide.canRun, false);
    assert.deepEqual(guide.argv, ['straddle-wizard', 'playbook', slug]);
    assert.equal(resolvePlaybook(` ${alias.toUpperCase()} `)?.slug, slug);
    for (const name of guide.aliases) assert.equal(resolvePlaybook(name)?.slug, slug);
  }
});

test('guide names reject controls, oversized input, prototype keys, and the list command', () => {
  for (const name of ['list', '', '  ', 'returns\n', '\treturns', '\x1b[0mreturns', 'returns\x00', '\u0085returns',
    '__proto__', 'constructor', 'toString', ' returns'.padStart(1024)]) {
    assert.equal(resolvePlaybook(name), undefined);
  }
});

test('guides distinguish creation dates and stored statuses from events and current decisions', () => {
  assert.match(resolvePlaybook('returns')!.timeBasis, /--days.*created_at.*not .*failed or was returned/i);
  const volume = resolvePlaybook('account-cash-flow')!;
  assert.match(volume.timeBasis, /created_at/);
  assert.match(volume.caveats.join(' '), /exclude failed, reversed, and cancelled payments.*not bank transfers/i);
  assert.match(resolvePlaybook('identity-review')!.timeBasis, /age_days.*creation.*not time in review/i);
  assert.match(resolvePlaybook('payment-progress')!.timeBasis, /cancellation candidates.*stored status.*sync/i);
});

function offline() {
  return {
    cwd: tempDir('playbook-empty'),
    env: {
      HOME: tempDir('playbook-home'),
      PATH: '',
      STRADDLE_WIZARD_BUNDLE: '',
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      STRADDLE_API_KEY: 'sk_test_never_print_this',
      NODE_OPTIONS: `--permission --allow-fs-read="${ROOT}"`,
    },
  };
}

function readJson(result: RunResult, exitCode: number) {
  assert.equal(result.code, exitCode, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /\x1b|\\u001b|never_print_this/i);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.ok, exitCode === 0);
  return doc;
}

test('list and guide commands work offline without permission to read the project or home', async () => {
  const opts = offline();
  const catalog = readJson(await runWizard(['playbook', 'list', '--json'], opts), 0);
  assert.equal(catalog.overview_url, 'https://docs.straddle.com/playbooks/overview');
  assert.deepEqual(catalog.playbooks.map((guide: { slug: string }) => guide.slug), slugs);
  for (const guide of catalog.playbooks) {
    assert.equal(guide.source_url, `https://docs.straddle.com/playbooks/${guide.slug}`);
    assert.equal(guide.availability, 'guide_only');
    assert.equal(guide.can_run, false);
    assert.deepEqual(guide.argv, ['straddle-wizard', 'playbook', guide.slug]);
    assert.ok(guide.evidence.length && guide.time_basis && guide.caveats.length);
    assert.match(guide.execution_note, /never.*investigation/i);
  }
  const list = await runWizard(['playbook', 'list', '--plain'], opts);
  assert.equal(list.code, 0, list.stderr);
  const [header, ...entries] = list.stdout.split(/\n(?=straddle-wizard playbook )/);
  assert.match(header!, /guide only/i);
  assert.equal(entries.length, guides.length);
  for (const [index, [slug, , question]] of guides.entries()) {
    const entry = entries[index]!;
    assert.ok(entry.startsWith(`straddle-wizard playbook ${slug}\n`), entry);
    assert.match(entry, question);
    assert.match(entry, /\n {2}Evidence: \S/);
    for (const item of catalog.playbooks[index].evidence) assert.ok(header!.includes(item) || entry.includes(item), `${slug}: ${item}`);
  }
  const detail = await runWizard(['playbook', 'returns'], opts);
  assert.equal(detail.code, 0, detail.stderr);
  assert.match(detail.stdout, /guide only/i);
  assert.match(detail.stdout, /status_details/);
  assert.match(detail.stdout, /--days.*created_at.*not .*failed or was returned/i);
  assert.ok(detail.stdout.includes('https://docs.straddle.com/playbooks/returns'));
  const alias = readJson(await runWizard(['--json', 'playbook', 'failed-payments', '--plain'], opts), 0);
  assert.equal(alias.playbook.slug, 'returns');
  assert.match(alias.playbook.time_basis, /--days.*created_at.*not .*failed or was returned/i);
  assert.deepEqual(alias.playbook, catalog.playbooks.find((guide: { slug: string }) => guide.slug === 'returns'));
  assert.deepEqual(readdirSync(opts.cwd), []);
  assert.deepEqual(readdirSync(opts.env.HOME), []);
});

test('offline playbooks preserve the npx launcher in plain and JSON commands', async () => {
  const { cwd, env } = offline();
  const opts = { cwd, env: { ...env, npm_command: 'exec', npm_execpath: '/bin/npm' } };
  const list = await runWizard(['playbook', 'list'], opts);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /^npx @straddlecom\/wizard@latest playbook returns$/m);
  const detail = readJson(await runWizard(['playbook', 'failed-payments', '--json'], opts), 0);
  assert.deepEqual(detail.playbook.argv, ['npx', '@straddlecom/wizard@latest', 'playbook', 'returns']);
});

test('invalid names and argument counts offer all seven choices without repeating input', async () => {
  const opts = offline();
  for (const args of [
    [], [''], ['unknown'], ['returns\n'], ['\x1b[31mnever_print_this'], ['constructor'], ['__proto__'],
    ['toString'], ['returns'.padStart(4096)], ['list', 'never_print_this'], ['returns', '/never_print_this'],
  ]) {
    const result = readJson(await runWizard(['playbook', ...args, '--json'], opts), 2);
    assert.equal(result.error.code, args.length === 1 ? 'unknown_playbook' : 'invalid_arguments');
    assert.deepEqual(result.error.valid_choices, slugs);
    assert.doesNotMatch(result.error.message, /[\x00-\x1f]| {64}/);
  }
  for (const args of [[], ['\x1b[31mnever_print_this']]) {
    const result = await runWizard(['playbook', ...args], opts);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /\x1b|never_print_this/);
    for (const slug of slugs) assert.ok(result.stderr.includes(slug));
  }
});

test('unsupported options and parse failures respect the requested output mode', async () => {
  const opts = offline();
  const flags = ['--dir', '--client', '--mode', '--bundle', '--exclude', '--base'].map((flag) => [flag, '/never_print_this']);
  for (const args of [...flags, ['--yes'], ['--ci'], ['--fix'], ['--dry-run'], ['--preview'], ['--never_print_this=\x1b[0m'], ['--dir']]) {
    const json = readJson(await runWizard(['playbook', 'returns', ...args, '--json'], opts), 2);
    assert.equal(json.error.code, 'unsupported_option');
    assert.match(json.error.message, /playbook/);
    const text = await runWizard(['playbook', 'list', ...args], opts);
    assert.equal(text.code, 2);
    assert.equal(text.stdout, '');
    assert.match(text.stderr, /playbook/);
    assert.doesNotMatch(text.stderr, /\x1b|never_print_this/);
  }
});

test('playbook discovery never fetches a release, launches a browser or client, or writes data', async (t) => {
  const releases = await releaseServer([]);
  t.after(() => releases.close());
  const clients = fakeClients('signed in');
  const bin = dirname(clients.env.HOME);
  for (const name of ['xdg-open', 'open', 'straddle']) {
    writeFileSync(join(bin, name), '#!/bin/sh\necho "$0" >> "$HOME/../calls.log"\n', { mode: 0o755 });
  }
  const cwd = tempDir('playbook-spies');
  const env = {
    HOME: clients.env.HOME, PATH: bin, BROWSER: join(bin, 'xdg-open'),
    STRADDLE_WIZARD_RELEASES: releases.url, STRADDLE_WIZARD_BUNDLE: '', STRADDLE_WIZARD_OFFLINE: '',
  };
  for (const name of ['list', 'reconcile-payments', 'unknown']) {
    const result = await runWizard(['playbook', name], { cwd, env });
    assert.equal(result.code, name === 'unknown' ? 2 : 0, result.stderr);
  }
  assert.deepEqual(releases.requests, []);
  assert.deepEqual(clients.calls(), []);
  assert.deepEqual(readdirSync(cwd), []);
  assert.deepEqual(readdirSync(env.HOME), []);
});

test('a capable terminal gets styled guides; --plain, --json, CI and pipes print exactly what they did', tuiTestOptions(20_000), async () => {
  const { cwd, env } = offline();
  const color = { ...env, NO_COLOR: '', TERM: 'xterm-256color' };
  for (const [name, expected] of [
    ['list', [...slugs, ...PLAYBOOKS.map(guide => guide.answers), 'straddle-wizard playbook <name>', 'https://docs.straddle.com/playbooks/overview']],
    ['returns', (({ title, answers, evidence, timeBasis, caveats, executionNote, sourceUrl }) =>
      [title, answers, ...evidence, timeBasis, ...caveats, executionNote, sourceUrl])(resolvePlaybook('returns')!)],
  ] as const) {
    const styled = await runWizard(['playbook', name], { cwd, env: color, tty: true });
    assert.equal(styled.code, 0, styled.stderr);
    assert.match(styled.stdout, /\x1b\[0;1m/);
    assert.doesNotMatch(styled.stdout, /\x1b\[(?![0-9;]*m)/, 'only text styling, never a screen or cursor command');
    // A table cell wraps inside its column, so compare the words each cell keeps.
    const words = stripAnsi(styled.stdout).split(/[\s│]+/);
    for (const item of expected) for (const word of item.split(' ')) assert.ok(words.includes(word), `${name}: ${word}`);

    const piped = await runWizard(['playbook', name], { cwd, env: color });
    assert.doesNotMatch(piped.stdout, /\x1b/);
    for (const run of [
      runWizard(['playbook', name, '--plain'], { cwd, env: color, tty: true }),
      runWizard(['playbook', name], { cwd, env: { ...color, CI: '1' }, tty: true }),
    ]) assert.equal((await run).stdout, piped.stdout);
    const json = await runWizard(['playbook', name, '--json'], { cwd, env: color });
    assert.equal((await runWizard(['playbook', name, '--json'], { cwd, env: color, tty: true })).stdout, json.stdout);
    readJson(json, 0);
  }
});
