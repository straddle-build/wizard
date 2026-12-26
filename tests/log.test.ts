import childProcess, { ChildProcess, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { offerLog, openFile, redact } from '../src/log.ts';
import { newReceipt, saveReceipt } from '../src/receipt.ts';
import { Prompter } from '../src/ui.ts';
import { runWizard, tempDir, writeFiles } from './helpers.ts';
import { fullTerminal, tuiTestOptions } from './tui-frame.ts';

function saveSessions(repo: string, sessions: Array<{ client: 'claude' | 'codex' | 'cursor'; sessionId: string | null; startedAt?: string; endedAt?: string | null }>, opts?: { state?: 'running' | 'completed'; pid?: number }): void {
  const receipt = newReceipt({ repo, program: 'integrate', pid: opts?.pid ?? process.pid });
  receipt.client = sessions[0]?.client ?? 'claude';
  receipt.state = opts?.state ?? 'completed';
  receipt.sessions = sessions.map((s) => ({
    client: s.client,
    sessionId: s.sessionId,
    skills: ['straddle-setup', 'straddle-plan'],
    startedAt: s.startedAt ?? '2026-10-03T09:59:59.000Z',
    endedAt: s.endedAt === undefined ? '2026-10-03T10:00:10.000Z' : s.endedAt,
    exit: { code: 0, signal: null },
    changedFiles: [],
    evidenceLimits: [],
    checklist: [],
  }));
  saveReceipt(receipt);
}
// A recorded session: events.jsonl, and the Claude Code transcript it names unless `transcript` is null.
function recorded(transcript: string | null, extraSessions: string[] = []): string {
  // The CLI names the repo by its real path (macOS temp dirs sit under /private).
  const repo = realpathSync(tempDir('log-repo'));
  const dir = tempDir('log-transcript');
  const session = 'abc12345-0000';
  const path = join(dir, `${session}.jsonl`);
  const events = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session, transcript: path },
    { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
    { at: '2026-10-03T10:00:04.000Z', kind: 'edit', path: 'straddle-setup.md' },
    { at: '2026-10-03T10:00:06.000Z', kind: 'step-entered', skill: 'straddle-plan', step: '01-begin' },
  ];
  saveSessions(repo, [session, ...extraSessions].map(sessionId => ({ client: 'claude', sessionId })));
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  if (transcript !== null) writeFiles(dir, { [`${session}.jsonl`]: transcript });
  return repo;
}

const assistant = (at: string, block: unknown) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [block] } });

async function page(repo: string): Promise<string> {
  const r = await runWizard(['log'], { cwd: repo });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `Session log: ${join(repo, '.straddle-wizard', 'session-log.html')}\n`);
  return readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
}

test('no session recorded: wizard log says so and exits 1 instead of opening an empty page', async () => {
  const repo = realpathSync(tempDir('log-empty'));
  const r = await runWizard(['log'], { cwd: repo });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, `No Wizard session is recorded in ${repo}: .straddle-wizard/events.jsonl is missing or empty. Run \`straddle-wizard\` first.\n`);
});

// Each step's heading and its rows as `who: text`, read the way a reader scans the page: a tool call's one-line summary
// (or its fields) and a reply's prose, without the highlighted blocks.
const sections = (html: string) => [...html.matchAll(/<section><h2>(.*?)<\/h2>([\s\S]*?)<\/section>/g)].map((m) => [m[1], [...m[2]!.matchAll(/<span class="who">(.*?)<\/span>([\s\S]*?)<\/div>(?=<div class="row|$)/g)].map((r) => `${r[1]}: ${r[2]!.replace(/<div class="code-block"[^>]*>[\s\S]*?<\/figure><\/div>/g, '').replace(/<[^>]+>/g, '')}`)]);
// What the page shows once every row is open: its text without markup, highlighted spans joined back up.
const shown = (html: string) => html.replace(/<style>[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/ data-code="[^"]*"/g, '').replace(/<[^>]+>/g, '');
const result = (id: string, content: unknown) => JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:03.500Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });

test('normal session: each step in order, each tool call under the step it ran in, opening to its highlighted result; a reply\'s fenced code highlighted too', async () => {
  const repo = recorded([
    assistant('2026-10-03T10:00:01.000Z', { type: 'tool_use', name: 'Read', input: { file_path: '/b/skills/straddle-setup/steps/01-begin.md' } }),
    assistant('2026-10-03T10:00:03.000Z', { type: 'tool_use', name: 'Write', input: { file_path: 'straddle-setup.md', content: "# Setup\nIt's ready for new users.\n" } }),
    assistant('2026-10-03T10:00:03.200Z', { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } }),
    result('b1', [{ type: 'text', text: '12 passing' }]),
    assistant('2026-10-03T10:00:07.000Z', { type: 'text', text: 'Plan drafted.\n```ts\nconst total = 1000; // cents\n```\nNext: Integrate.' }),
  ].join('\n'));
  const html = await page(repo);
  assert.deepEqual(sections(html), [
    ['Session start', ['wizard: Session started (abc12345-0000)']],
    ['straddle-setup · 01-begin', ['Read: file_path: /b/skills/straddle-setup/steps/01-begin.md', 'Write: straddle-setup.md', 'Bash: $ npm test', 'wizard: Edited straddle-setup.md']],
    ['straddle-plan · 01-begin', ['agent: Plan drafted.Next: Integrate.']],
  ]);
  // Write, Bash and the reply's fence; Read has no recorded result here, so it opens to nothing rather than an invented one.
  assert.equal(html.match(/<div class="code-block"/g)?.length, 3);
  assert.ok(shown(html).includes('$ npm test12 passing'), 'the Bash result is paired with its call');
  const written = /<pre data-language="md"[\s\S]*?<\/pre>/.exec(html)?.[0] ?? '';
  assert.ok(shown(written).includes('# SetupIt&#39;s ready for new users.'));
  assert.doesNotMatch(written, /class="tok-(?:str|kw)"/);
  assert.ok(shown(html).includes('const total = 1000; // cents'), 'the fenced code is shown');
  // Highlighted, not plain or dimmed: the fence reads as TypeScript, in several Ayu Mirage token classes.
  const fence = /<pre data-language="ts"[\s\S]*?<\/pre>/.exec(html)?.[0] ?? '';
  assert.ok(new Set(fence.match(/class="tok-[a-z-]+"/g)).size >= 3, fence);
});

// Northwind's planted secrets (tests/recorded-session.test.ts), in every place a transcript carries text, plus an
// account number and a home directory.
const PLANTED = {
  key: ['sk', 'live', '51PlantedFakeKey0001'].join('_'),
  publishable: ['pk', 'live', '51HxQe2KbLxYz9AbCdEf'].join('_'),
  webhook: ['whsec', 'plantedfakewebhooksecret01'].join('_'),
  bearer: 'dGhpc2lzYWZha2ViZWFyZXJ0b2tlbg',
  envKey: 'FAKEKEYVALUE123fake',
  paykey: 'pk7.fake.paykey.token.0042',
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJlZmFrZQ'].join('.'),
  hex: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  signature: 't=1700000000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd',
  account: '000123456789',
  home: '/Users/dana',
  // Values with literal asterisks, plain, in JSON, in backticks and after emphasized labels.
  starPlain: 'hunt*er2secret',
  starJson: 'json*pass*value',
  starSuffix: 'tok12345*tail99',
  starTick: 'tick*key*value',
  starBold: 'bold*secret*value',
  starItalic: 'ital*key*value',
};

// Markdown and quoting around a secret-named value, each line with its value and how the page shows it: label
// delimiters inside and outside the colon, value delimiters, and punctuation or quoted spaces inside the value. No
// `zq` fragment may survive.
const DELIMITED: [string, string][] = [
  ['M1 __API key:__ zq1a*zq1b', 'M1 __API key:__ [redacted]'],
  ['M2 _API key:_ zq2a_zq2b', 'M2 _API key:_ [redacted]'],
  ['M3 __API key__: zq3a,zq3b', 'M3 __API key__: [redacted]'],
  ['M4 **Token**: zq4a;zq4b', 'M4 Token: [redacted]'],
  ['M5 `api_key`: zq5a}zq5b', 'M5 api_key: [redacted]'],
  ['M6 `api_key:` zq6a*zq6b', 'M6 api_key: [redacted]'],
  ['M7 password: **zq7a zq7b**', 'M7 password: [redacted]'],
  ['M8 password: _zq8a zq8b_', 'M8 password: [redacted]'],
  ['M9 password: `zq9a zq9b`', 'M9 password: [redacted]'],
  ['M10 password: ``zq0a zq0b``', 'M10 password: [redacted]'],
  ['M11 "password": "zqAa, zqAb; zqAc"', 'M11 &#34;password&#34;: &#34;[redacted]&#34;'],
  ["M12 'secret': 'zqBa zqBb'", 'M12 &#39;secret&#39;: &#39;[redacted]&#39;'],
  ['M13 PASSWORD=zqCa,zqCb;zqCc}zqCd\\zqCe', 'M13 PASSWORD=[redacted]'],
  ['M14 token = zqDa*zqDb.', 'M14 token = [redacted]'],
  ['M15 **API key:** `zqEa zqEb`', 'M15 API key: [redacted]'],
  ['M16 **Password:** _zqFa,zqFb_, then more', 'M16 Password: [redacted], then more'],
  ['M17 token: `zqf1234`.zqTAIL then prose', 'M17 token: [redacted] then prose'],
  ['M18 password: "zqg1234"zqTAIL then prose', 'M18 password: [redacted] then prose'],
  ['M19 token: **zqh1**.zqi"zqj zqk" then prose', 'M19 token: [redacted] then prose'],
];

// After an unquoted label (`KEY=`, `key: `) the value is the whole shell word: quoted, backticked and emphasized parts
// written together are one value, wherever their spaces are, and the next word after unquoted whitespace stays. After
// a quoted label (JSON) the value is the quoted string and the next field stays. A literal `[redacted]` in recorded
// source is left as written. Each command and its row on the page.
const WORDS: [string, string][] = [
  ['DB_PASSWORD=_zqa1_.zqTAIL npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['DB_PASSWORD=*zqb1*,zqTAIL npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['DB_PASSWORD="zqc1234".zqTAIL npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ["DB_PASSWORD='zqd1234',zqTAIL npm run migrate", 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['DB_PASSWORD=`zqe1234`zqTAIL npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['DB_PASSWORD="zqa1".zqb"zqc zqd1" npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ["DB_PASSWORD='zqa2'zqb'zqc zqd2' npm run migrate", 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['DB_PASSWORD=`zqa3`zqb`zqc zqd3` npm run migrate', 'Bash: $ DB_PASSWORD=[redacted] npm run migrate'],
  ['PASSWORD=zqab"zqc zqd5"zqe npm run migrate', 'Bash: $ PASSWORD=[redacted] npm run migrate'],
  ["PASSWORD=zqabcd'zqTAIL1 npm run migrate", 'Bash: $ PASSWORD=[redacted] npm run migrate'],
  ['PASSWORD=zqabcdef"zqTAIL2" npm run migrate', 'Bash: $ PASSWORD=[redacted] npm run migrate'],
  ['TOKEN=zqabcdef`zqTAIL3` npm run migrate', 'Bash: $ TOKEN=[redacted] npm run migrate'],
  ["PASSWORD=it'szqTAIL4secret npm run migrate", 'Bash: $ PASSWORD=[redacted] npm run migrate'],
  ['curl -d password=zqh12345,token="zqTOKENVALUE" next', 'Bash: $ curl -d password=[redacted] next'],
  ['curl -H "X-Api-Key: zqhdr12345" -H "X-Other: keepme09"', 'Bash: $ curl -H &#34;X-Api-Key: [redacted]&#34; -H &#34;X-Other: keepme09&#34;'],
  ['curl -d \'{"password":"zqesc\\"zqx","id":"keepme06"}\'', 'Bash: $ curl -d &#39;{&#34;password&#34;:&#34;[redacted]&#34;,&#34;id&#34;:&#34;keepme06&#34;}&#39;'],
  ["grep -n \"paykey: '[redacted]'\" src/redact.ts", 'Bash: $ grep -n &#34;paykey: &#39;[redacted]&#39;&#34; src/redact.ts'],
  // A quoted label doesn't mean JSON: `=`, backticks and emphasis after it, and underscores counted inside the value.
  ['echo \'{"password":"a_b_c_d_e_","id":"keepme20"}\'', 'Bash: $ echo &#39;{&#34;password&#34;:&#34;[redacted]&#34;,&#34;id&#34;:&#34;keepme20&#34;}&#39;'],
  ['echo \'"password" = "hunter2TAILA" keepme21\'', 'Bash: $ echo &#39;&#34;password&#34; = &#34;[redacted]&#34; keepme21&#39;'],
  ['echo \'"password": `abcdef ghTAILC` keepme22\'', 'Bash: $ echo &#39;&#34;password&#34;: [redacted] keepme22&#39;'],
  ['echo \'"secret": **abcdef ghTAILD** keepme23\'', 'Bash: $ echo &#39;&#34;secret&#34;: [redacted] keepme23&#39;'],
  ['echo \'{"paykey":"zqpk123456","paykey_details":{"id":"keepme24"}}\'', 'Bash: $ echo &#39;{&#34;paykey&#34;:&#34;[redacted]&#34;,&#34;paykey_details&#34;:{&#34;id&#34;:&#34;keepme24&#34;}}&#39;'],
  // An account or routing label holding a secret keyword is a secret label; one without keeps the digits rule.
  ['ACCOUNT_TOKEN=zqacct12345 npm run migrate', 'Bash: $ ACCOUNT_TOKEN=[redacted] npm run migrate'],
  ['echo \'{"account_password":"zqacct67890","id":"keepme28"}\'', 'Bash: $ echo &#39;{&#34;account_password&#34;:&#34;[redacted]&#34;,&#34;id&#34;:&#34;keepme28&#34;}&#39;'],
  ['SERVICE_ACCOUNT_TOKEN=zqsvc12345 npm run migrate', 'Bash: $ SERVICE_ACCOUNT_TOKEN=[redacted] npm run migrate'],
  ['routing_signature=zqrout12345 npm run migrate', 'Bash: $ routing_signature=[redacted] npm run migrate'],
  ['echo account_number=000123456789 account_name=keepme29', 'Bash: $ echo account_number=[redacted] account_name=keepme29'],
];

// Every label style crossed with both separators and every value form: each line must lose its value and keep the
// word after it. Values hold punctuation, spaces inside delimiters, escaped quotes and concatenated parts. The labels
// include account and routing names that hold a secret keyword.
const LABELS = ['password', '"password"', '`password`', '**password**', '__Secret__', '\\"token\\"', 'ACCOUNT_TOKEN', '"routing_signature"'];
const VALUES = ['"zqA_b_c_d_"', '"zqB \\"esc\\" tail"', '`zqC ghTAIL`', '**zqD ghTAIL**', '_zqE ghTAIL_', '"zqF".zqG\'zqH zqI\'', 'zqJ*,;}\\zqK', "'zqL it\\'s'"];
const CROSS = LABELS.flatMap((label) => [':', ' ='].flatMap((sep) => VALUES.map((value) => `${label}${sep} ${value}`)));

// A Markdown fence after a secret label and a line break is the reply's code, not the label's value: it renders as
// highlighted code with the table after it, a labelled secret inside it is still redacted, and plain code in it stays.
// A fenced or delimited value on the label's own line, and a value on the next line that isn't a fence, are values.
const FENCES = [
  'Verify the webhook signature:\n\n```typescript\nconst signingSecret = "zqINFENCE1";\n```',
  'Set your API key:\n\n```shell\nexport STRADDLE_API_KEY=zqINFENCE2\n```',
  'Rotate the token:\n```\nkeepme32 stays in the fence as code\n```',
  'api_key: ```zqINLINE4 two words``` keepme30',
  'password:\n  "zqNEXT5 value" keepme31',
  '\n| Check | Result |\n| --- | --- |\n| sig | ok |',
].join('\n');

// The line after a label crossed with plain and quoted labels, LF and CRLF, and what that line holds: a backtick
// value closed on the line is a value (its `zq` goes, the word after it stays); a real fence opener (backticks and an
// info string, or bare backticks) is code, and its code stays.
const FENCE_CROSS = ['api_key', '"api_key"', 'PASSWORD'].flatMap((label, l) => ['\n', '\r\n'].flatMap((nl, n) => [
  `${label}:${nl}\`\`\`zqFIN${l}${n} two\`\`\` keepFIN${l}${n}`,
  `${label}:${nl}\`\`\`shell${nl}keepFENCE${l}${n} code${nl}\`\`\``,
  `${label}:${nl}\`\`\`${nl}keepBARE${l}${n} code${nl}\`\`\``,
])).join('\n');

// Delimited values below, at and above 512 characters (where the previous rule stopped reading) and past the
// 2000-character clip, closed and unclosed. A closed value keeps the text after it; an unclosed one is redacted to
// the end of its line. Each value ends in `zqEND`, so a surviving tail shows.
const zqValue = (length: number) => `${'zq '.repeat(length).slice(0, length - 5)}zqEND`;
const LONG: [string, string][] = [511, 512, 513, 2100].flatMap((n): [string, string][] => [
  [`L${n}q password: "${zqValue(n)}" kept`, `L${n}q password: [redacted] kept`],
  [`L${n}b secret: \`${zqValue(n)}\` kept`, `L${n}b secret: [redacted] kept`],
  [`L${n}e token: **${zqValue(n)}** kept`, `L${n}e token: [redacted] kept`],
  [`L${n}u password: "${zqValue(n)}`, `L${n}u password: [redacted]`],
  [`L${n}s token: **${zqValue(n)}`, `L${n}s token: [redacted]`],
]);

test('planted secrets never reach the page, in commands, results, diffs, written files, questions, MCP calls, long fields and Markdown replies', async () => {
  const s = PLANTED;
  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: `STRADDLE_API_KEY=${s.envKey} curl -H "Authorization: Bearer ${s.bearer}" -d '{"account_number": "${s.account}"}'` } }),
    assistant('2026-10-03T10:00:03.050Z', { type: 'tool_use', name: 'Bash', input: { command: `DB_PASSWORD=${s.starPlain} npm run migrate` } }),
    result('t1', `{"paykey": "${s.paykey}", "token": "${s.jwt}"}\nStraddle-Signature: ${s.signature}`),
    assistant('2026-10-03T10:00:03.100Z', { type: 'tool_use', name: 'Edit', input: { file_path: '/repo/lib/straddle.ts', old_string: "const key = ''", new_string: `const key = "${s.key}"` } }),
    assistant('2026-10-03T10:00:03.200Z', { type: 'tool_use', id: 't4', name: 'AskUserQuestion', input: { questions: [{ question: `Approve the charge with paykey ${s.jwt}?` }] } }),
    result('t4', `User has answered your questions: "Approve?"="Yes, use ${s.key}". You can now continue.`),
    assistant('2026-10-03T10:00:03.300Z', { type: 'tool_use', id: 't5', name: 'mcp__plugin_straddle_straddle-api__execute-request', input: { method: 'POST', path: '/v1/charges' } }),
    result('t5', `{"api_key":"${s.envKey}","password":"${s.starJson}","token":"${s.starSuffix}","id":"01a0f80f-e858-4c1e-9d3b-2f5a6b7c8d9e"}`),
    // A JSON value holding an escaped quote, a 2100-character JSON value in a result the page clips at 2000, and JSON
    // inside a shell string, whose value holds an escaped quote of its own.
    assistant('2026-10-03T10:00:03.310Z', { type: 'tool_use', id: 't7', name: 'Grep', input: { pattern: 'charges' } }),
    result('t7', `{"password":"zqesc1\\"zqesc2","id":"keepme01"}\n{"password":"${zqValue(2100)}","id":"keepme02"}`),
    assistant('2026-10-03T10:00:03.320Z', { type: 'tool_use', name: 'Bash', input: { command: String.raw`curl -d "{\"password\":\"zqopen\\\"zqmore\",\"id\":\"keepme03\"}"` } }),
    ...WORDS.map(([command], i) => assistant(`2026-10-03T10:00:03.33${i}Z`, { type: 'tool_use', name: 'Bash', input: { command } })),
    // A secret-named value after a long run of backslashes, and a run with no value after it (no secret, so it stays):
    // each is read once, not once per backslash, which took seconds at this length.
    assistant('2026-10-03T10:00:03.340Z', { type: 'tool_use', id: 't8', name: 'Bash', input: { command: 'cat creds' } }),
    result('t8', `password=${'\\'.repeat(100_000)}zqEND keep100\npassword=${'\\'.repeat(100_000)} keep101`),
    // A long run of name characters with no label, which a lookbehind rescanned at every underscore.
    assistant('2026-10-03T10:00:03.350Z', { type: 'tool_use', id: 't9', name: 'Grep', input: { pattern: 'benign' } }),
    result('t9', 'benign_'.repeat(40_000)),
    // A value on the line after its separator: pretty-printed JSON, a YAML-style key, and the same JSON with CRLF.
    assistant('2026-10-03T10:00:03.360Z', { type: 'tool_use', id: 't10', name: 'Grep', input: { pattern: 'credentials' } }),
    result('t10', '{\n  "password":\n    "zqMULTILINE1",\n  "id": "keepme25"\n}\napi_key:\n    zqNEXTLINE2 keepme26\n{\r\n  "token":\r\n    "zqCRLFVALUE3",\r\n  "id": "keepme27"\r\n}'),
    assistant('2026-10-03T10:00:04.500Z', { type: 'text', text: CROSS.map((line, i) => `X${i} ${line} keepX${i}`).join('\n') }),
    assistant('2026-10-03T10:00:04.600Z', { type: 'text', text: FENCES }),
    assistant('2026-10-03T10:00:04.700Z', { type: 'tool_use', name: 'Write', input: { file_path: 'docs/setup.md', content: FENCES } }),
    assistant('2026-10-03T10:00:04.800Z', { type: 'tool_use', name: 'Write', input: { file_path: 'docs/fences.md', content: FENCE_CROSS } }),
    ...['echo account_secret=4729 routing_token=47291 ACCOUNT_TOKEN=472913 account_number=4729 next', 'ACCOUNT_TOKEN=1234567-zqtailSECRET npm run migrate', 'echo account_secret=472 routing_token=391 next',
      'echo Use account_secret: 4729. routing_token: 5831! account_secret=4729a routing_token=58312x account_number: 4729. next']
      .map((command, i) => assistant(`2026-10-03T10:00:04.9${i}0Z`, { type: 'tool_use', name: 'Bash', input: { command } })),
    assistant('2026-10-03T10:00:03.400Z', { type: 'tool_use', id: 't6', name: 'Bash', input: { command: `ls ${s.home}/straddle-demo/bin` } }),
    result('t6', `${s.home}/straddle-demo/bin/straddle\n/home/dana/.npm/_logs/debug-0.log`),
    // The value straddles the 2000-character clip: clipping first would leave five characters too few to redact.
    assistant('2026-10-03T10:00:03.600Z', { type: 'tool_use', name: 'Grep', input: { pattern: `${'a'.repeat(1978)}api_key=${s.envKey}` } }),
    assistant('2026-10-03T10:00:04.000Z', { type: 'tool_use', name: 'Write', input: { file_path: `${s.home}/shop/.env.local`, content: `STRADDLE_WEBHOOK_SECRET=${s.webhook}\nHASH=${s.hex}` } }),
    assistant('2026-10-03T10:00:05.000Z', { type: 'text', text: `Use ${s.key} and ${s.publishable}; routing_number: 021000021. Use account ${s.account}.\napi_key: \`${s.envKey}\`\n**API key:** \`${s.envKey}\`\nsecret: \`${s.starTick}\`\n**Secret:** ${s.starBold}\n*API key:* ${s.starItalic}\n${[...DELIMITED, ...LONG].map(([line]) => line).join('\n')}\n\n| Account | Opened |\n| --- | --- |\n| ${s.account} | 2026-10-03T10:00:05Z |` }),
  ].join('\n'));
  const started = performance.now();
  const html = await page(repo);
  assert.ok(performance.now() - started < 5000, `wizard log took ${Math.round(performance.now() - started)} ms`);
  for (const [name, secret] of Object.entries(PLANTED)) assert.ok(!html.includes(secret), `planted ${name} is on the page`);
  // No part of an asterisk-bearing value survives either: Markdown delimiting never truncates a secret.
  for (const piece of ['021000021', 'FAKEK', '/home/dana', '*er2secret', '*pass*value', '*tail99', '*key*value', '*secret*value', 'zq']) assert.ok(!html.includes(piece), `${piece} is on the page`);
  // The surrounding text stays readable; only the values go. `Authorization: Bearer` loses both words, as in Northwind.
  const rows = sections(html)[1]![1] as string[];
  for (const expected of [
    'Bash: $ STRADDLE_API_KEY=[redacted] curl -H &#34;Authorization: [redacted] [redacted]&#34; -d &#39;{&#34;account_number&#34;: &#34;[redacted]&#34;}&#39;',
    'Bash: $ DB_PASSWORD=[redacted] npm run migrate',
    'Edit: /repo/lib/straddle.ts',
    'straddle-api execute-request: method: POST\npath: /v1/chargesresult',
    'Bash: $ ls ~/straddle-demo/bin',
    `Grep: pattern: ${'a'.repeat(1978)}api_key=[reda\n… 5 more characters`,
    'Write: ~/shop/.env.local',
  ]) assert.ok(rows.includes(expected), `${expected.slice(0, 60)} missing from\n${rows.join('\n---\n')}`);
  const text = shown(html);
  for (const expected of [
    '{&#34;paykey&#34;: &#34;[redacted]&#34;, &#34;token&#34;: &#34;[redacted]&#34;}Straddle-Signature: [redacted]',
    'const key = &#34;[redacted]&#34;',
    'Approve the charge with paykey [redacted]?',
    '=&#34;Yes, use [redacted]&#34;',
    '01a0f80f-e858-4c1e-9d3b-2f5a6b7c8d9e',
    '~/straddle-demo/bin/straddle~/.npm/_logs/debug-0.log',
    'STRADDLE_WEBHOOK_SECRET=[redacted][redacted]',
    'api_key: [redacted]',
    'API key: [redacted]',
    '&#34;password&#34;:&#34;[redacted]&#34;,&#34;token&#34;:&#34;[redacted]&#34;',
    'secret: [redacted]',
    'Secret: [redacted]',
    '*API key:* [redacted]',
  ]) assert.ok(text.includes(expected), `${expected} missing`);
  for (const [, expected] of [...DELIMITED, ...LONG]) assert.ok(text.includes(`${expected}\n`) || text.includes(`${expected}┌`), `${expected} missing`);
  for (const kept of ['&#34;id&#34;:&#34;keepme01&#34;', '&#34;id&#34;:&#34;keepme02&#34;', '&#34;id&#34;: &#34;keepme25&#34;', 'keepme26', '&#34;id&#34;: &#34;keepme27&#34;', 'keepme30', 'keepme31', 'keepme32 stays in the fence as code']) assert.ok(text.includes(kept), `${kept} missing`);
  for (const l of [0, 1, 2]) for (const n of [0, 1]) for (const kept of [`[redacted] keepFIN${l}${n}`, `keepFENCE${l}${n} code`, `keepBARE${l}${n} code`]) assert.ok(text.includes(kept), `${kept} missing`);
  assert.ok(rows.some((r) => r.startsWith('Bash: $ curl -d ') && r.includes('keepme03') && r.includes('[redacted]')), rows.join('\n---\n'));
  for (const [, expected] of WORDS) assert.ok(rows.includes(expected), `${expected} missing from\n${rows.join('\n---\n')}`);
  // Account and routing numbers keep their 4-digit minimum under a label that also holds a secret word, also with
  // punctuation after them (`4729.`), while a word continuation (`4729a`) is not a number and stays under 6 characters;
  // such a label still masks a whole mixed value; 3 digits stay under any label, as before.
  for (const expected of [
    'Bash: $ echo account_secret=[redacted] routing_token=[redacted] ACCOUNT_TOKEN=[redacted] account_number=[redacted] next',
    'Bash: $ ACCOUNT_TOKEN=[redacted] npm run migrate',
    'Bash: $ echo account_secret=472 routing_token=391 next',
    'Bash: $ echo Use account_secret: [redacted] routing_token: [redacted] account_secret=4729a routing_token=[redacted] account_number: [redacted]. next',
  ]) assert.ok(rows.includes(expected), `${expected} missing from\n${rows.join('\n---\n')}`);
  for (const i of CROSS.keys()) {
    const line = text.slice(text.indexOf(`X${i} `), text.indexOf(`keepX${i}`) + `keepX${i}`.length);
    assert.ok(line.endsWith(`keepX${i}`) && line.includes('[redacted]'), `${CROSS[i]} shows as ${JSON.stringify(line)}`);
  }
  assert.ok(text.includes('$ cat credspassword=[redacted] keep100'), 'the value after the backslashes is redacted and the next word kept');
  // In the reply, each fence renders as code in its language and the table after them as a screen-reader table; the
  // lines before the fences keep their wording. In the written file, the fences stay as written.
  for (const language of ['typescript', 'shell']) assert.ok(html.includes(`<pre data-language="${language}"`), `${language} fence missing`);
  assert.ok(html.includes('<th scope="col">Check</th><th scope="col">Result</th>'), 'the table after the fences is missing');
  for (const prose of ['Verify the webhook signature:', 'Set your API key:', 'Rotate the token:']) assert.ok(new RegExp(`${prose.replace(/[?:]/g, '\\$&')}\\s*</`).test(html), `${prose} is followed by a redaction`);
  for (const kept of ['```typescript', '```shell', 'export STRADDLE_API_KEY=[redacted]', 'api_key: [redacted] keepme30', 'password:  [redacted] keepme31']) assert.ok(text.includes(kept), `${kept} missing from the written file`);
  // A prose account number before a full stop, and a bare one in a table cell, go; the timestamp beside it stays.
  assert.match(html, /Use \[redacted\] and \[redacted\]; routing_number: \[redacted\]\. Use account \[redacted\]\./);
  assert.match(html, /│ \[redacted\] *│ 2026-10-03T10:00:05Z │/);
});

test('a resumed session names its transcript twice: every row shows once, a call keeps its result across the resume, and a report renders as on the terminal with a table screen readers can read', async () => {
  const repo = recorded([
    assistant('2026-10-03T10:00:07.000Z', { type: 'text', text: '## Setup report\n- **Status:** complete\n\n| `Check` | Result |\n| --- | --- |\n| CLI | **ok** |' }),
    assistant('2026-10-03T10:00:07.500Z', { type: 'tool_use', id: 'r1', name: 'Bash', input: { command: 'straddle --version' } }),
    // Written after the resume below (second session-start at :08).
    JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:09.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'straddle 1.0.3' }] } }),
  ].join('\n'));
  const events = readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8');
  const first = JSON.parse(events.split('\n')[0]!);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': `${events}${JSON.stringify({ ...first, at: '2026-10-03T10:00:08.000Z' })}\n` });
  const html = await page(repo);
  assert.equal(html.split('Setup report').length, 2, html);
  assert.deepEqual(sections(html).flatMap(([, rows]) => rows as string[]).filter((r) => r.startsWith('Bash: ')), ['Bash: $ straddle --version']);
  assert.ok(shown(html).includes('$ straddle --versionstraddle 1.0.3'), 'the result written after the resume is paired');
  // The prose as on the terminal; the table drawn as on the terminal for the eye, with no color code left in the
  // header that holds inline code, and as a real table for a screen reader.
  assert.match(html, /<span class="who">agent<\/span><div class="body"><pre class="md" tabindex="0">/);
  assert.ok(!html.includes('\x1b') && !html.includes('[1m') && !html.includes('[0m'), 'a terminal color code is on the page');
  const art = /<pre aria-hidden="true">([\s\S]*?)<\/pre>/.exec(html)![1]!.replace(/<[^>]+>/g, '');
  assert.equal(art, '┌───────┬────────┐\n│ Check │ Result │\n├───────┼────────┤\n│ CLI   │ ok     │\n└───────┴────────┘');
  assert.ok(html.includes('<div class="visually-hidden"><table><thead><tr><th scope="col">Check</th><th scope="col">Result</th></tr></thead><tbody><tr><td>CLI</td><td>ok</td></tr></tbody></table></div>'), html);
});

test('Codex session: the rollout found by session id gives its tool calls and replies under the step', async () => {
  const repo = realpathSync(tempDir('log-codex'));
  const codexHome = tempDir('log-codex-home');
  const id = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a5b';
  const events = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: id },
    { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-test', step: '01-begin' },
  ];
  const rollout = [
    { timestamp: '2026-10-03T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'c1' } },
    { timestamp: '2026-10-03T10:00:03.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: '3 passing', metadata: { exit_code: 0 } }) } },
    { timestamp: '2026-10-03T10:00:03.600Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: { command: 'git status' }, call_id: 'c2' } },
    { timestamp: '2026-10-03T10:00:03.800Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: 'clean' } },
    { timestamp: '2026-10-03T10:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass.' }] } },
  ];
  saveSessions(repo, [{ client: 'codex', sessionId: id }]);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  writeFiles(codexHome, { [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${id}.jsonl`]: rollout.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  const r = await runWizard(['log'], { cwd: repo, env: { CODEX_HOME: codexHome } });
  assert.equal(r.code, 0, r.stderr);
  const html = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
  assert.deepEqual(sections(html), [
    ['Session start', [`wizard: Session started (${id})`]],
    ['straddle-test · 01-begin', ['shell: $ npm test', 'exec: command: git statusresult', 'agent: Tests pass.']],
  ]);
  assert.ok(shown(html).includes('$ npm test3 passing'), 'the call output is paired with its call');
  assert.ok(shown(html).includes('clean'), 'the custom tool output is paired with its call');
  assert.ok(!html.includes('$ git status'), 'custom tool is rendered generically rather than as a shell command');
});

test('the page replaces a symlink or a world-readable file at its path, never writing through it or keeping its mode', async () => {
  const repo = recorded('');
  const page_ = join(repo, '.straddle-wizard', 'session-log.html');
  const outside = join(tempDir('log-outside'), 'target.txt');
  writeFileSync(outside, 'untouched');
  symlinkSync(outside, page_);
  await page(repo);
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
  assert.equal(lstatSync(page_).isSymbolicLink(), false);
  assert.equal(lstatSync(page_).mode & 0o777, 0o600);
  rmSync(page_);
  writeFileSync(page_, 'old', { mode: 0o644 });
  await page(repo);
  assert.equal(lstatSync(page_).mode & 0o777, 0o600);
});

test('transcript moved: the page still shows the recorded steps and says the transcript is missing', async () => {
  const repo = recorded(null);
  const html = await page(repo);
  assert.match(html, /The client transcript is missing \(moved or deleted\): .*abc12345-0000\.jsonl\. Showing the Wizard's events only\./);
  assert.deepEqual([...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]), ['Session start', 'straddle-setup · 01-begin', 'straddle-plan · 01-begin']);
  assert.match(html, /Edited straddle-setup\.md/);
});

test('a transcript path that is a directory or a FIFO: the page still shows the recorded events, says why, and never hangs', async () => {
  const repo = recorded(null, ['abc12345-0001']);
  const fifo = join(tempDir('log-fifo'), 'abc12345-0001.jsonl');
  execFileSync('mkfifo', [fifo]);
  const dir = join(tempDir('log-dir-transcript'), 'abc12345-0000.jsonl');
  mkdirSync(dir);
  const events = readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).slice(1);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': [{ at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: 'abc12345-0000', transcript: dir }, { at: '2026-10-03T10:00:01.000Z', kind: 'session-start', session: 'abc12345-0001', transcript: fifo }].map((e) => JSON.stringify(e)).concat(events).join('\n') + '\n' });
  const html = await page(repo);
  assert.ok(html.includes(`The client transcript isn't a regular file I can read: ${dir}. Showing the Wizard's events only.`), html);
  assert.ok(html.includes(`The client transcript isn't a regular file I can read: ${fifo}. Showing the Wizard's events only.`), html);
  assert.deepEqual([...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]), ['Session start', 'straddle-setup · 01-begin', 'straddle-plan · 01-begin']);
  assert.match(html, /Edited straddle-setup\.md/);
});

test('openFile chooses the trusted opener and skips launch when only a repo shim exists', (t) => {
  const repo = realpathSync(tempDir('log-opener'));
  const shim = join(repo, 'node_modules', '.bin');
  const tools = join(repo, 'tools');
  const command = process.platform === 'win32' ? 'powershell.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  for (const dir of [shim, tools]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, command), '', { mode: 0o755 });
  }
  const spawn = t.mock.method(childProcess, 'spawn', () => new ChildProcess());
  const originalPath = process.env.PATH;
  try {
    syncBuiltinESMExports();
    process.env.PATH = [shim, tools].join(delimiter);
    openFile(join(repo, 'session-log.html'));
    assert.equal(spawn.mock.callCount(), 1);
    const [bin, , options] = spawn.mock.calls[0]!.arguments;
    assert.equal(bin, join(tools, command));
    const pathKey = Object.keys(options.env).find((key) => key.toUpperCase() === 'PATH');
    assert.ok(pathKey);
    assert.equal(options.env[pathKey], tools);
    process.env.PATH = shim;
    openFile(join(repo, 'session-log.html'));
    assert.equal(spawn.mock.callCount(), 1);
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

// The end-of-session question, answered with `input` (null: input ends, as Ctrl-D does).
async function answer(repo: string, input: string | null): Promise<{ opened: string[]; output: string }> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  stdout.on('data', (d) => { output += d; });
  if (input === null) stdin.end(); else stdin.write(`${input}\n`);
  const opened: string[] = [];
  await offerLog(new Prompter(stdin, stdout), repo, (path) => opened.push(path));
  return { opened, output };
}

// Piped answers are echoed with a newline after the question, as in every other Wizard prompt.
test('end-of-session question: Enter or y opens the log, n and end of input do not, and a session that recorded nothing is never asked', async () => {
  const repo = recorded('');
  const html = join(repo, '.straddle-wizard', 'session-log.html');
  assert.deepEqual(await answer(repo, ''), { opened: [html], output: `Open the session log? [Y/n] \nOpened ${html}\n` });
  assert.deepEqual((await answer(repo, 'y')).opened, [html]);
  assert.deepEqual(await answer(repo, 'n'), { opened: [], output: 'Open the session log? [Y/n] \n' });
  assert.deepEqual(await answer(repo, null), { opened: [], output: 'Open the session log? [Y/n] ' });
  assert.deepEqual(await answer(tempDir('log-none'), 'y'), { opened: [], output: '' });
});

test('in a full terminal the question is a prompt below the report: Enter and y open the log, n and Ctrl+C do not', tuiTestOptions(20_000), async (t) => {
  const repo = recorded('');
  const html = join(repo, '.straddle-wizard', 'session-log.html');
  const ask = async (keys: string, from = repo, plain = false) => {
    const terminal = fullTerminal(t);
    const opened: string[] = [];
    const done = offerLog(new Prompter(terminal.input, terminal.output, plain), from, (path) => opened.push(path));
    if (keys) await terminal.play([[/Open the session log\?/, keys]]);
    await done;
    assert.ok(terminal.modes.every((mode) => !mode.altScreen), 'the question never opens the alternate screen');
    assert.equal(terminal.input.isRaw, false);
    return { opened, output: terminal.written() };
  };
  for (const [keys, opens] of [['\r', true], ['y', true], ['n', false], ['\x03', false]] as const) {
    const { opened, output } = await ask(keys);
    assert.deepEqual(opened, opens ? [html] : [], JSON.stringify(keys));
    assert.match(output, /Open the session log\? *\(Y\/n\)/);
    assert.equal(output.includes(`Opened ${html}`), opens);
  }
  assert.deepEqual(await ask('', tempDir('log-none-tty')), { opened: [], output: '' });
  assert.match((await ask('y\r', repo, true)).output, /^Open the session log\? \[Y\/n\] /);
});

test('redacts quoted Bearer/Basic credentials, paykeys, SSN/EIN/tax_id, and Windows home paths without corrupting normal prose or code', async () => {
  const secrets = {
    bearerDq: 'dqBearerToken9901',
    bearerSq: 'sqBearerToken9902',
    bearerTick: 'tickBearerToken9903',
    bearerEsc: 'escBearerToken9904',
    basicDq: '+3Bzd29yZA==',
    basicSq: 'c2luZ2xlOmJhc2ljOTkwNg==',
    paykeyCli: 'pk7.cli.paykey.token.9907',
    paykeyBare: 'pk12.bare.paykey.9908',
    ssn: '123-45-6789',
    ssnLast4: '8492',
    ein: '12-3456789',
    taxId: '98-7654321',
    winUser: 'C:\\Users\\Mary Example',
    winUserFwd: 'D:/Users/李小明',
  };
  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', {
      type: 'tool_use',
      id: 'q1',
      name: 'Bash',
      input: {
        command: [
          `curl -H 'Authorization: Bearer "${secrets.bearerDq}"'`,
          `-H "Authorization: Bearer '${secrets.bearerSq}'"`,
          `-H "Authorization: Bearer \`${secrets.bearerTick}\`"`,
          `-H "Authorization: Bearer \\"${secrets.bearerEsc}\\""`,
          `-H 'Authorization: Basic "${secrets.basicDq}"'`,
          `-H "Authorization: Basic '${secrets.basicSq}'"`,
          `&& straddle charges create --paykey ${secrets.paykeyCli}`,
        ].join(' '),
      },
    }),
    result('q1', `{"ssn":"${secrets.ssn}","ein":"${secrets.ein}","tax_id":"${secrets.taxId}","ssn_last4":"${secrets.ssnLast4}","path":"C:\\\\Users\\\\dana.smith\\\\app\\\\index.ts"}`),
    assistant('2026-10-03T10:00:03.200Z', {
      type: 'tool_use',
      name: 'Write',
      input: {
        file_path: `${secrets.winUser}\\repo\\auth.ts`,
        content: `const header = "Authorization: Bearer " + envToken;\nconst kept = { being: "visibleValue", reinstall: "keptValue" };\n`,
      },
    }),
    assistant('2026-10-03T10:00:04.500Z', {
      type: 'text',
      text: `Created paykey ${secrets.paykeyBare}.\nPath: ${secrets.winUserFwd}/shop and ${secrets.winUser}\\shop.\nSSN: ${secrets.ssn}, EIN: ${secrets.ein}, tax_id: ${secrets.taxId}.`,
    }),
  ].join('\n'));
  const html = await page(repo);
  for (const [name, secret] of Object.entries(secrets)) {
    assert.ok(!html.includes(secret), `leaked ${name} (${secret}) in session-log.html`);
  }
  assert.ok(['dana.smith', 'Example', '李小明'].every((name) => !html.includes(name)), 'Windows username leaked');
  const text = shown(html);
  assert.ok(text.includes('envToken'), 'closing quote in `"Authorization: Bearer " + envToken` must not swallow code');
  assert.ok(text.includes('visibleValue') && text.includes('keptValue'), 'words containing `ein` must not trigger EIN redaction');
  assert.ok(text.includes('~/shop') && text.includes('~\\shop'), 'Windows home paths collapsed to ~');
  assert.ok(text.includes('--paykey [redacted]'), 'CLI --paykey value redacted');
  assert.ok(text.includes('Created paykey [redacted].'), 'bare paykey redacted while keeping trailing period');
});

test('Codex exec_command renders as a terminal block, single-line fences keep later prose, and language detection is case-insensitive across added extensions', async () => {
  const repo = realpathSync(tempDir('log-codex-exec'));
  const codexHome = tempDir('log-codex-exec-home');
  const id = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a5c';
  const events = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: id },
    { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-test', step: '01-begin' },
  ];
  const rollout = [
    { timestamp: '2026-10-03T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm run typecheck' }), call_id: 'e1' } },
    { timestamp: '2026-10-03T10:00:03.200Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'e1', output: '0 errors' } },
    { timestamp: '2026-10-03T10:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '```inline```\nProse after single-line fence stays visible.\n```ts\nconst ok = true;\n```' }] } },
  ];
  saveSessions(repo, [{ client: 'codex', sessionId: id }]);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  writeFiles(codexHome, { [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${id}.jsonl`]: rollout.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  const r = await runWizard(['log'], { cwd: repo, env: { CODEX_HOME: codexHome } });
  assert.equal(r.code, 0, r.stderr);
  const html = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
  assert.ok(sections(html)[1]![1]!.includes('exec_command: $ npm run typecheck'), `exec_command missing terminal summary: ${JSON.stringify(sections(html))}`);
  assert.ok(shown(html).includes('$ npm run typecheck0 errors'), 'exec_command output paired');
  assert.ok(shown(html).includes('Prose after single-line fence stays visible.'), 'single-line fence swallowed later prose');
  assert.ok(html.includes('<pre data-language="ts"'), 'real fenced block after single-line fence still highlighted');

  const extRepo = recorded([
    ['Program.CS', 'csharp', 'class C {}'],
    ['lib.RS', 'rust', 'fn main() {}'],
    ['App.JAVA', 'java', 'class App {}'],
    ['Cargo.TOML', 'toml', '[package]\nname = "demo"'],
    ['schema.SQL', 'sql', 'SELECT 1;'],
    ['mod.MTS', 'ts', 'export const a: number = 1;'],
    ['mod.CTS', 'ts', 'export const b: number = 2;'],
    ['mod.CJS', 'js', 'module.exports = 3;'],
  ].map(([file, , content], i) =>
    assistant(`2026-10-03T10:00:03.${i}00Z`, { type: 'tool_use', name: 'Write', input: { file_path: file, content } }),
  ).join('\n'));
  const extHtml = await page(extRepo);
  for (const lang of ['csharp', 'rust', 'java', 'toml', 'sql', 'ts', 'js']) {
    assert.ok(extHtml.includes(`data-language="${lang}"`), `expected highlighted language ${lang}`);
  }
});

test('offerLog exits cleanly when events vanish before writeLog, and unrecognized languages render cleanly as escaped plain code', async () => {
  const repo = recorded('');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  stdout.on('data', (d) => { output += d; });
  const opened: string[] = [];
  const pending = offerLog(new Prompter(stdin, stdout), repo, (p) => opened.push(p));
  // Remove events.jsonl while waiting on the user prompt so writeLog returns null.
  rmSync(join(repo, '.straddle-wizard', 'events.jsonl'));
  stdin.write('y\n');
  await pending;
  assert.deepEqual(opened, []);
  assert.ok(!output.includes('Opened '), output);

  const fallbackSecret = ['sk', 'test', 'fallbackSecret9909'].join('_');
  const fallbackRepo = recorded([
    assistant('2026-10-03T10:00:03.000Z', {
      type: 'text',
      text: `\`\`\`unknownlang\necho "<ok>" && STRADDLE_API_KEY=${fallbackSecret}\n\`\`\``,
    }),
  ].join('\n'));
  const html = await page(fallbackRepo);
  const block = /<pre data-language="unknownlang"[\s\S]*?<\/pre>/.exec(html)?.[0] ?? '';
  assert.ok(block.length > 0, 'expected code block for unrecognized language');
  assert.ok(!block.includes('class="tok-'), 'unrecognized language should render as plain escaped lines');
  assert.ok(!html.includes(fallbackSecret), 'secret must stay redacted in unrecognized language block');
  assert.ok(block.includes('&#60;ok&#62;'), 'HTML characters must be escaped in unrecognized language block');
});

test('redacts URL credentials, emails, phone numbers, bare EINs, and URL-safe base64 tokens while keeping Straddle IDs, UUIDs, git SHAs, and code intact', async () => {
  const urlSafeToken = 'AbCdEf012345-6789_GhIjKlMnOpQrStUvWxYz-12';
  const urlSafeHyphenOnly = 'x9K2mP7vQ-4nR8sT1uV3wX5yZ6aB0cD2eF4gH';
  const urlSafeClipped = 'zQ9mN8bV7cX6-zL5kJ4hG3fD2sA1pO0iU_yT9rE8w';
  const paykeyLong = 'paykey_AbCdEf012345-6789_GhIjKlMnOpQrStUvWxYz';
  const secrets = {
    httpsPass: 's3cr3tHttpsPass',
    pgPass: 'pgAdminSecret99',
    redisPass: 'redisOnlySecret42',
    mongoPass: 'mongoPass%4099',
    email1: 'alice.smith+billing@sub.acme.co.uk',
    email2: 'dev_user-1@straddle.io',
    phoneDash: '415-555-0199',
    phoneParen: '(415) 555-0142',
    phoneE164: '+14155550188',
    phoneIntl: '+44 20 7946 0958',
    phoneDot: '212.555.0177',
    bareEin: '47-1234567',
    tableEin: '81-9876543',
    urlSafeToken,
    urlSafeHyphenOnly,
    urlSafeClipped,
    paykeyLong,
  };
  const kept = {
    accId: 'acc_0199a0b1c2d37e4f8a9b0c1d2e3f4a5b',
    accUuid: 'acc_0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a5b',
    chgId: 'chg_1234567890abcdef1234567890abcdef',
    custId: 'cust_0199a0b1c2d37e4f8a9b0c1d2e3f4a5b',
    payoutId: 'payout_0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a5b',
    uuid: '01a0f80f-e858-4c1e-9d3b-2f5a6b7c8d9e',
    gitSha: '852db4c98cfd0b136dfc7839cb0a29167cd727e2',
    kebab: 'straddle-integrate-v2-payment-handler',
    pkg: '@straddlecom/wizard',
    versioned: 'strip-ansi@7.2.0',
    pluginRef: 'straddle@straddle',
    safeUrl: 'https://sandbox.straddle.com/v1/charges',
    ipPort: 'http://127.0.0.1:8080/health',
  };
  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', {
      type: 'tool_use',
      id: 'u1',
      name: 'Bash',
      input: {
        command: [
          `curl https://alice:${secrets.httpsPass}@api.example.com/v1`,
          `&& DATABASE_URL=postgres://admin:${secrets.pgPass}@db.internal:5432/app`,
          `REDIS_URL=redis://:${secrets.redisPass}@cache.internal:6379/0`,
          `MONGO_URL=mongodb+srv://svc:${secrets.mongoPass}@cluster0.example.net/prod`,
        ].join(' '),
      },
    }),
    result('u1', JSON.stringify({
      account_id: kept.accId,
      account_uuid: kept.accUuid,
      charge_id: kept.chgId,
      customer_id: kept.custId,
      payout_id: kept.payoutId,
      request_id: kept.uuid,
      commit: kept.gitSha,
      email: secrets.email1,
      phone: secrets.phoneE164,
      business_id: secrets.bareEin,
      session_opaque: secrets.urlSafeToken,
      cursor: secrets.urlSafeHyphenOnly,
      paykey_raw: secrets.paykeyLong,
    })),
    // URL-safe base64 token straddling the 2000-character clip boundary must be redacted before clipping.
    assistant('2026-10-03T10:00:03.200Z', {
      type: 'tool_use',
      name: 'Grep',
      input: { pattern: `${'a'.repeat(1985)} ${secrets.urlSafeClipped}` },
    }),
    // Adversarial inputs to confirm linear-time redaction.
    assistant('2026-10-03T10:00:03.300Z', {
      type: 'tool_use',
      id: 'u2',
      name: 'Grep',
      input: { pattern: 'perf' },
    }),
    result('u2', `${'a'.repeat(20_000)}@${'b.'.repeat(2_000)} https://${'x'.repeat(20_000)} +1${' 123'.repeat(3_000)} ${'k-'.repeat(20_000)}`),
    assistant('2026-10-03T10:00:04.500Z', {
      type: 'text',
      text: [
        `Contact ${secrets.email2} (mailto:${secrets.email1}).`,
        `Call ${secrets.phoneParen}, ${secrets.phoneDash}, ${secrets.phoneDot}, tel:${secrets.phoneE164}, or ${secrets.phoneIntl}.`,
        `Bare token ${secrets.paykeyLong} and auth URL https://alice@acme.com:${secrets.httpsPass}@api.example.com/v2.`,
        `Use ${kept.safeUrl} and ${kept.ipPort} with ${kept.pkg} (${kept.versioned}, ${kept.pluginRef}) on ${kept.kebab}.`,
        `IDs: ${kept.accId} ${kept.chgId} ${kept.uuid} ${kept.gitSha}.`,
        '',
        '| Field | Value |',
        '| --- | --- |',
        `| EIN | ${secrets.tableEin} |`,
      ].join('\n'),
    }),
  ].join('\n'));
  const started = performance.now();
  const html = await page(repo);
  assert.ok(performance.now() - started < 5000, `wizard log took ${Math.round(performance.now() - started)} ms`);
  for (const [name, secret] of Object.entries(secrets)) {
    assert.ok(!html.includes(secret), `leaked ${name} (${secret}) in session-log.html`);
  }
  assert.ok(!html.includes(secrets.urlSafeClipped.slice(0, 12)), 'prefix of clipped URL-safe base64 token leaked');
  const text = shown(html);
  assert.ok(text.includes('https://[redacted]@api.example.com/v1'), 'https URL credentials redacted while preserving host');
  assert.ok(text.includes('postgres://[redacted]@db.internal:5432/app'), 'postgres URL credentials redacted while preserving host');
  assert.ok(text.includes('redis://[redacted]@cache.internal:6379/0'), 'redis URL credentials redacted while preserving host');
  assert.ok(text.includes('mongodb+srv://[redacted]@cluster0.example.net/prod'), 'mongodb+srv URL credentials redacted while preserving host');
  assert.ok(text.includes('Contact [redacted] (mailto:[redacted]).'), `unexpected contact line in:\n${text}`);
  assert.ok(text.includes('Call [redacted], [redacted], [redacted], tel:[redacted], or [redacted].'), `unexpected phone line in:\n${text}`);
  assert.ok(text.includes('Bare token [redacted] and auth URL https://[redacted]@api.example.com/v2.'), `unexpected bare token line in:\n${text}`);
  for (const [name, value] of Object.entries(kept)) {
    assert.ok(text.includes(value), `corrupted legitimate ${name} (${value})`);
  }
});

test('wizard log binds transcripts to the recorded session run and refuses arbitrary, unbound, or mismatched paths', async () => {
  const leak = 'UNBOUND_TRANSCRIPT_SECRET_SENTINEL';
  const secretEntry = assistant('2026-10-03T10:00:03.000Z', { type: 'text', text: leak });

  const noReceiptRepo = realpathSync(tempDir('log-no-receipt'));
  const noReceiptDir = tempDir('log-no-receipt-t');
  const noReceiptTranscript = join(noReceiptDir, 'abc12345-0000.jsonl');
  writeFiles(noReceiptDir, { 'abc12345-0000.jsonl': secretEntry + '\n' });
  writeFiles(noReceiptRepo, {
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: 'abc12345-0000', transcript: noReceiptTranscript },
      { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const noReceiptHtml = await page(noReceiptRepo);
  assert.ok(!noReceiptHtml.includes(leak), 'transcript read without a recorded receipt');
  assert.match(noReceiptHtml, /isn't bound to a recorded session run/);

  const repo = realpathSync(tempDir('log-bound-repo'));
  const otherRepo = realpathSync(tempDir('log-other-repo'));
  const tDir = tempDir('log-bound-t');
  const session = 'sess-bound-0001';
  const unknownSession = 'sess-other-9999';
  const arbitraryFile = join(tDir, 'not-a-transcript.txt');
  const wrongNameFile = join(tDir, 'other-session.jsonl');
  const traversalPath = `${tDir}/../${basename(tDir)}/${session}.jsonl`;
  const repoInternalFile = join(repo, `${session}.jsonl`);
  const unknownSessionFile = join(tDir, `${unknownSession}.jsonl`);
  const wrongMetaSession = 'sess-meta-0002';
  const wrongMetaFile = join(tDir, `${wrongMetaSession}.jsonl`);
  const wrongCwdSession = 'sess-cwd-0003';
  const wrongCwdFile = join(tDir, `${wrongCwdSession}.jsonl`);
  writeFiles(tDir, {
    'not-a-transcript.txt': secretEntry + '\n',
    'other-session.jsonl': secretEntry + '\n',
    [`${session}.jsonl`]: secretEntry + '\n',
    [`${unknownSession}.jsonl`]: secretEntry + '\n',
    [`${wrongMetaSession}.jsonl`]: JSON.stringify({ type: 'assistant', sessionId: 'different-session-9999', timestamp: '2026-10-03T10:00:03.000Z', message: { content: [{ type: 'text', text: leak }] } }) + '\n',
    [`${wrongCwdSession}.jsonl`]: JSON.stringify({ type: 'assistant', sessionId: wrongCwdSession, cwd: otherRepo, timestamp: '2026-10-03T10:00:03.000Z', message: { content: [{ type: 'text', text: leak }] } }) + '\n',
  });
  writeFiles(repo, { [`${session}.jsonl`]: secretEntry + '\n' });
  saveSessions(repo, [
    { client: 'claude', sessionId: session },
    { client: 'claude', sessionId: wrongMetaSession },
    { client: 'claude', sessionId: wrongCwdSession },
  ]);
  writeFiles(repo, {
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: unknownSession, transcript: unknownSessionFile },
      { at: '2026-10-03T10:00:00.100Z', kind: 'session-start', session, transcript: arbitraryFile },
      { at: '2026-10-03T10:00:00.200Z', kind: 'session-start', session, transcript: wrongNameFile },
      { at: '2026-10-03T10:00:00.300Z', kind: 'session-start', session, transcript: traversalPath },
      { at: '2026-10-03T10:00:00.400Z', kind: 'session-start', session, transcript: repoInternalFile },
      { at: '2026-10-03T10:00:00.500Z', kind: 'session-start', session: wrongMetaSession, transcript: wrongMetaFile },
      { at: '2026-10-03T10:00:00.600Z', kind: 'session-start', session: wrongCwdSession, transcript: wrongCwdFile },
      { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const boundHtml = await page(repo);
  assert.ok(!boundHtml.includes(leak), 'unbound or mismatched transcript leaked into session-log.html');
  assert.match(boundHtml, /belongs to a different session/);
  assert.match(boundHtml, /belongs to a different repository/);

  const codexRepo = realpathSync(tempDir('log-codex-bound'));
  const codexHome = tempDir('log-codex-bound-home');
  const recordedCodexId = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a60';
  const unrecordedCodexId = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a61';
  const codexRollout = (id: string, cwd: string) => [
    { timestamp: '2026-10-03T10:00:00.000Z', type: 'session_meta', payload: { id, cwd } },
    { timestamp: '2026-10-03T10:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: leak }] } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n';
  writeFiles(codexHome, {
    [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${recordedCodexId}.jsonl`]: codexRollout(recordedCodexId, otherRepo),
    [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${unrecordedCodexId}.jsonl`]: codexRollout(unrecordedCodexId, codexRepo),
  });
  saveSessions(codexRepo, [{ client: 'codex', sessionId: recordedCodexId }]);
  writeFiles(codexRepo, {
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: recordedCodexId },
      { at: '2026-10-03T10:00:01.000Z', kind: 'session-start', session: unrecordedCodexId },
      { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-test', step: '01-begin' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const codexRes = await runWizard(['log'], { cwd: codexRepo, env: { CODEX_HOME: codexHome } });
  assert.equal(codexRes.code, 0, codexRes.stderr);
  const codexHtml = readFileSync(join(codexRepo, '.straddle-wizard', 'session-log.html'), 'utf8');
  assert.ok(!codexHtml.includes(leak), 'unrecorded or cross-repo Codex rollout leaked');
  assert.match(codexHtml, /belongs to a different repository/);
  assert.match(codexHtml, /isn't bound to a recorded session run/);

  const crashedRepo = realpathSync(tempDir('log-crashed-repo'));
  const crashedDir = tempDir('log-crashed-t');
  const crashedSession = 'sess-crash-0004';
  const crashedTranscript = join(crashedDir, `transcript-${crashedSession}.jsonl`);
  writeFiles(crashedDir, {
    [`transcript-${crashedSession}.jsonl`]: assistant('2026-10-03T10:00:03.000Z', { type: 'text', text: 'Recovered crashed session reply.' }) + '\n',
  });
  saveSessions(crashedRepo, [{ client: 'claude', sessionId: null, startedAt: '2026-10-03T09:59:59.000Z', endedAt: null }], { state: 'running', pid: 999_999_99 });
  writeFiles(crashedRepo, {
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: crashedSession, transcript: crashedTranscript },
      { at: '2026-10-03T10:00:02.000Z', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const crashedHtml = await page(crashedRepo);
  assert.ok(shown(crashedHtml).includes('Recovered crashed session reply.'), crashedHtml);
});

test('wizard log renders both sides of /clear, but a hook timestamp alone cannot bind a transcript', async () => {
  const repo = realpathSync(tempDir('log-clear'));
  const config = tempDir('log-claude-config');
  const projects = join(config, 'projects', 'example');
  const at = '2026-10-03T10:00:03.000Z';
  const beforeRun = '2026-10-03T09:59:58.000Z';
  const rows = [
    { id: 'pre-clear', text: 'First conversation' },
    { id: 'post-clear', text: 'Second conversation' },
    { id: 'old-event', text: 'Outside event', eventAt: beforeRun },
    { id: 'old-content', text: 'Outside content', timestamp: beforeRun },
    { id: 'wrong-path', text: 'Outside projects', dir: config },
    { id: 'wrong-name', text: 'Different filename', name: 'prefix-wrong-name.jsonl' },
    { id: 'absent-id', text: 'Missing session identity', sessionId: null },
    { id: 'absent-cwd', text: 'Missing repository identity', cwd: null },
    { id: 'gone-path', text: 'Deleted repository', cwd: join(repo, 'missing') },
  ];
  saveSessions(repo, [{ client: 'claude', sessionId: 'post-clear' }]);
  const events = rows.map(({ id, text, eventAt, timestamp, dir = projects, name = `${id}.jsonl`, sessionId = id, cwd = repo }) => {
    writeFiles(dir, {
      [name]: JSON.stringify({
        type: 'assistant', timestamp: timestamp ?? at, sessionId, cwd, message: { content: [{ type: 'text', text }] },
      })
    });
    return JSON.stringify({ at: eventAt ?? at, kind: 'session-start', session: id, transcript: join(dir, name) });
  });
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.join('\n') });
  const run = await runWizard(['log'], { cwd: repo, env: { CLAUDE_CONFIG_DIR: config } });
  assert.equal(run.code, 0, run.stderr);
  const html = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
  assert.ok(html.includes('First conversation'), 'missing pre-clear transcript');
  assert.ok(html.includes('Second conversation'), 'missing post-clear transcript');
  for (const { text } of rows.slice(2)) assert.ok(!html.includes(text), `included ${text}`);
});

test('wizard log refuses mismatched Codex metadata and never crosses client transcript formats', async () => {
  const repo = realpathSync(tempDir('log-client-binding'));
  const home = tempDir('log-client-home');
  const at = '2026-10-03T10:00:03.000Z';
  const codex = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a60';
  const claude = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a61';
  saveSessions(repo, [{ client: 'codex', sessionId: codex }, { client: 'claude', sessionId: claude }]);
  for (const [id, text] of [[codex, 'Wrong rollout identity'], [claude, 'Unexpected rollout lookup']] as const) {
    writeFiles(home, {
      [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${id}.jsonl`]: [
        { timestamp: at, type: 'session_meta', payload: { id: claude, cwd: repo } },
        { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } },
      ].map((row) => JSON.stringify(row)).join('\n')
    });
  }
  writeFiles(home, { [`${codex}.jsonl`]: assistant(at, { type: 'text', text: 'Unexpected Claude transcript' }) });
  writeFiles(repo, {
    '.straddle-wizard/events.jsonl': [
      { session: codex }, { session: codex, transcript: join(home, `${codex}.jsonl`) }, { session: claude },
    ].map((event) => JSON.stringify({ at, kind: 'session-start', ...event })).join('\n')
  });
  const run = await runWizard(['log'], { cwd: repo, env: { CODEX_HOME: home } });
  assert.equal(run.code, 0, run.stderr);
  const html = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
  for (const text of ['Wrong rollout identity', 'Unexpected Claude transcript', 'Unexpected rollout lookup']) {
    assert.ok(!html.includes(text), `included ${text}`);
  }
  assert.match(html, /belongs to a different session/);
  assert.match(html, /isn't bound to a recorded Claude Code session/);
});

test('failure badges: Claude Code tool_result errors, MCP errors, empty-result failures, and edit-denied events render visible badges without false positives', async () => {
  const repo = realpathSync(tempDir('log-failures-claude'));
  const dir = tempDir('log-failures-claude-transcript');
  const session = 'fail1234-0000';
  const transcriptPath = join(dir, `${session}.jsonl`);
  const events = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session, transcript: transcriptPath },
    { at: '2026-10-03T10:00:01.000Z', kind: 'step-entered', skill: 'straddle-test', step: '01-begin' },
    { at: '2026-10-03T10:00:08.000Z', kind: 'edit-denied', path: 'src/payments.ts' },
  ];
  const transcript = [
    assistant('2026-10-03T10:00:02.000Z', { type: 'tool_use', id: 'pass-bash', name: 'Bash', input: { command: 'npm test' } }),
    JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:02.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'pass-bash', is_error: false, content: 'Exit code: 0\nError: expected validation error handled\n12 passing' }] } }),
    assistant('2026-10-03T10:00:03.000Z', { type: 'tool_use', id: 'pass-read', name: 'Read', input: { file_path: 'fixtures/error.json' } }),
    result('pass-read', '{"status":"failed","error":"insufficient_funds"}'),
    assistant('2026-10-03T10:00:03.100Z', { type: 'tool_use', id: 'pass-charge', name: 'Bash', input: { command: 'cat charge.json' } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'pass-charge', is_error: false, content: '{"status":"failed","error":"insufficient_funds"}' }] } }),
    assistant('2026-10-03T10:00:03.200Z', { type: 'tool_use', id: 'pass-fixture', name: 'Bash', input: { command: 'cat process.json' } }),
    result('pass-fixture', '{"exit_code":1,"status":"failed"}'),
    assistant('2026-10-03T10:00:04.000Z', { type: 'tool_use', id: 'fail-bash', name: 'Bash', input: { command: 'npm run build' } }),
    JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:04.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'fail-bash', is_error: true, content: 'Exit code 2\nTS2322: Type error' }] } }),
    assistant('2026-10-03T10:00:05.000Z', { type: 'tool_use', id: 'fail-mcp', name: 'mcp__plugin_straddle_straddle-api__execute-request', input: { path: '/v1/charges' } }),
    result('fail-mcp', JSON.stringify({ isError: true, content: [{ type: 'text', text: '401 Unauthorized' }] })),
    assistant('2026-10-03T10:00:06.000Z', { type: 'tool_use', id: 'fail-empty', name: 'mcp__plugin_straddle_straddle-api__ping', input: { probe: true } }),
    JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:06.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'fail-empty', is_error: true, content: '' }] } }),
  ].join('\n');
  saveSessions(repo, [{ client: 'claude', sessionId: session }]);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  writeFiles(dir, { [`${session}.jsonl`]: transcript });

  const html = await page(repo);
  assert.match(html, /<summary>\$ npm test<\/summary>/, 'passing Bash call should not have a failure badge');
  assert.ok(html.includes('<summary>$ cat charge.json</summary>'), 'the charge failed, not cat');
  assert.ok(html.includes('<summary>$ cat process.json</summary>'), 'stdout is not process metadata');
  assert.doesNotMatch(html, /id="failure-\d+"[^>]*>[\s\S]*?fixtures\/error\.json/, 'Read of JSON fixture with error text must not trigger failure');
  assert.match(html, /class="row tool is-failed" id="failure-1"[\s\S]*?<summary><span class="badge fail">FAILED \(exit 2\)<\/span> \$ npm run build<\/summary>/);
  assert.match(html, /class="row tool is-failed" id="failure-2"[\s\S]*?<summary><span class="badge fail">FAILED<\/span> result<\/summary>/);
  assert.match(html, /class="row tool is-failed" id="failure-3"[\s\S]*?<p class="failure-status"><span class="badge fail">FAILED<\/span><\/p>/);
  assert.match(html, /class="row wizard is-denied" id="failure-4"[\s\S]*?<span class="badge denied">DENIED<\/span> Blocked an edit before the plan existed: src\/payments\.ts/);
  assert.equal(html.match(/id="failure-\d+"/g)?.length, 4);
});

test('failure badges: Codex non-zero exit_code, Exit code header, Process exited header, and status failed get badges while exit_code 0 stays clean', async () => {
  const repo = realpathSync(tempDir('log-failures-codex'));
  const codexHome = tempDir('log-failures-codex-home');
  const id = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a70';
  const events = [
    { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session: id },
    { at: '2026-10-03T10:00:01.000Z', kind: 'step-entered', skill: 'straddle-test', step: '01-begin' },
  ];
  const rollout = [
    { timestamp: '2026-10-03T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'c-ok' } },
    { timestamp: '2026-10-03T10:00:02.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-ok', output: JSON.stringify({ output: 'Error: expected test case passed', metadata: { exit_code: 0 } }) } },
    { timestamp: '2026-10-03T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","run","lint"]}', call_id: 'c-meta' } },
    { timestamp: '2026-10-03T10:00:03.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-meta', output: JSON.stringify({ output: 'lint failed', metadata: { exit_code: 1 } }) } },
    { timestamp: '2026-10-03T10:00:04.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pytest"}', call_id: 'c-header' } },
    { timestamp: '2026-10-03T10:00:04.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-header', output: 'Chunk ID: 1\nWall time: 0.4 seconds\nProcess exited with code 127\nOutput:\npytest: not found' } },
    { timestamp: '2026-10-03T10:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: { command: 'make check' }, call_id: 'c-custom' } },
    { timestamp: '2026-10-03T10:00:05.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c-custom', output: 'Exit code: 3\nmissing target' } },
    { timestamp: '2026-10-03T10:00:06.000Z', type: 'response_item', payload: { type: 'function_call', name: 'mcp__straddle__charge', arguments: '{"amount":100}', call_id: 'c-status' } },
    { timestamp: '2026-10-03T10:00:06.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-status', status: 'failed', output: 'connection refused' } },
    { timestamp: '2026-10-03T10:00:07.000Z', type: 'response_item', payload: { type: 'function_call', name: 'mcp__straddle__get-charge', arguments: '{}', call_id: 'c-charge' } },
    { timestamp: '2026-10-03T10:00:07.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-charge', output: '{"id":"chg_example","status":"failed"}' } },
    { timestamp: '2026-10-03T10:00:08.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Delete File: missing.ts\n*** End Patch', call_id: 'patch-missing' } },
    { timestamp: '2026-10-03T10:00:08.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'patch-missing', output: JSON.stringify({ output: 'File not found', metadata: { exit_code: 1 } }) } },
    { timestamp: '2026-10-03T10:00:09.000Z', type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', arguments: '{"session_id":42,"chars":""}', call_id: 'poll' } },
    { timestamp: '2026-10-03T10:00:09.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'poll', output: 'Process exited with code 1\nOutput:\nTests failed' } },
    { timestamp: '2026-10-03T10:00:10.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Delete File: existing.ts\n*** End Patch', call_id: 'patch-ok' } },
    { timestamp: '2026-10-03T10:00:10.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'patch-ok', output: JSON.stringify({ output: 'Success', metadata: { exit_code: 0 } }) } },
  ];
  saveSessions(repo, [{ client: 'codex', sessionId: id }]);
  writeFiles(repo, { '.straddle-wizard/events.jsonl': events.map((e) => JSON.stringify(e)).join('\n') + '\n' });
  writeFiles(codexHome, { [`sessions/2026/10/03/rollout-2026-10-03T10-00-00-${id}.jsonl`]: rollout.map((e) => JSON.stringify(e)).join('\n') + '\n' });

  const r = await runWizard(['log'], { cwd: repo, env: { CODEX_HOME: codexHome } });
  assert.equal(r.code, 0, r.stderr);
  const html = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
  assert.match(html, /<summary>\$ npm test<\/summary>/, 'exit_code 0 must not render a failure badge');
  assert.match(html, /id="failure-1"[\s\S]*?<summary><span class="badge fail">FAILED \(exit 1\)<\/span> \$ npm run lint<\/summary>/);
  assert.match(html, /id="failure-2"[\s\S]*?<summary><span class="badge fail">FAILED \(exit 127\)<\/span> \$ pytest<\/summary>/);
  assert.match(html, /id="failure-3"[\s\S]*?<summary><span class="badge fail">FAILED \(exit 3\)<\/span> result<\/summary>/);
  assert.match(html, /id="failure-4"[\s\S]*?<summary><span class="badge fail">FAILED<\/span> result<\/summary>/);
  const jumps = [...html.matchAll(/href="#(failure-\d+)">(.+?)<\/a>/g)].map(([, id, label]) => [id, shown(label!)]);
  assert.deepEqual(jumps.slice(4), [
    ['failure-5', 'FAILED (exit 1) apply_patch: *** Begin Patch *** Delete File: missing.ts *** End Patch'],
    ['failure-6', 'FAILED (exit 1) write_stdin: session_id: 42 chars:'],
  ]);
  const rows = html.split('<div class="row tool').slice(1).filter((row) => /class="who">(apply_patch|write_stdin)</.test(row));
  assert.deepEqual(rows.map((row) => [row.match(/^[^>]*id="([^"]+)"/)?.[1], shown(row.match(/<summary>(.*?)<\/summary>/)![1]!)]), [
    ['failure-5', 'FAILED (exit 1) result'],
    ['failure-6', 'FAILED (exit 1) result'],
    [undefined, 'result'],
  ]);
  assert.equal(html.match(/id="failure-\d+"/g)?.length, 6);
});

test('MCP error results link to failed rows without exposing raw inputs in the jump labels', async () => {
  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', { type: 'tool_use', id: 'invalid', name: 'mcp__straddle__create_paykey', input: { api_key: 'labelProbeCanary' } }),
    result('invalid', '{"error":"Invalid params"}'),
    assistant('2026-10-03T10:00:04.000Z', { type: 'tool_use', id: 'offline', name: 'mcp__straddle__request', input: { path: '/v1/charges' } }),
    result('offline', 'MCP error -32603: Service unavailable'),
  ].join('\n'));
  const html = await page(repo);
  assert.ok(!html.includes('labelProbeCanary'), 'the raw MCP input must not appear anywhere in the shareable log');
  const jumps = [...html.matchAll(/<a class="jump-link" href="#([^"]+)">([^]*?)<\/a>/g)].map(([, id, label]) => [id, shown(label!)]);
  assert.deepEqual(jumps, [
    ['failure-1', 'FAILED straddle create_paykey: api_key: [redacted]'],
    ['failure-2', 'FAILED straddle request: path: /v1/charges'],
  ]);
  const rows = [...html.matchAll(/<div class="row tool is-failed" id="([^"]+)">[^]*?<summary>(.*?)<\/summary>/g)].map(([, id, summary]) => [id, shown(summary!)]);
  assert.deepEqual(rows, [['failure-1', 'FAILED result'], ['failure-2', 'FAILED result']]);
});

test('run-summary header: renders metadata, on-disk contract files respecting exclusions and symlinks, jump links, and redacts secrets', async () => {
  const repo = realpathSync(tempDir('log-summary'));
  const dir = tempDir('log-summary-transcript');
  const outside = tempDir('log-summary-outside');
  const session = 'sum12345-0000';
  const transcriptPath = join(dir, `${session}.jsonl`);

  const receipt = newReceipt({ repo, program: 'integrate', pid: process.pid });
  receipt.client = 'claude';
  receipt.mode = 'auto';
  const stateKey = ['sk', 'live', '51SummarySecretCanary01'].join('_');
  receipt.state = 'blocked';
  receipt.stateReason = `Auth failed with ${stateKey}`;
  receipt.exclude = ['straddle-go-live-report.md'];
  receipt.bundle = { kind: 'release', pluginVersion: '0.1.5', contentSha256: 'a'.repeat(64), path: '/bundle' };
  receipt.sessions = [{
    client: 'claude',
    sessionId: session,
    skills: ['straddle-setup', 'straddle-plan'],
    startedAt: '2026-10-03T09:59:59.000Z',
    endedAt: '2026-10-03T10:00:10.000Z',
    exit: { code: 1, signal: null },
    changedFiles: [],
    evidenceLimits: [],
    checklist: [],
  }];
  saveReceipt(receipt);

  writeFiles(outside, { 'secret-target.md': 'NEVER_READ_SYMLINK_CONTENT' });
  writeFiles(repo, {
    'straddle-setup.md': '# Setup\nNEVER_READ_CONTRACT_CONTENT',
    'straddle-payment-review.md': '# Review\n',
    'straddle-go-live-report.md': '# Excluded\n',
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start', session, transcript: transcriptPath },
      { at: '2026-10-03T10:00:01.000Z', kind: 'step-entered', skill: 'straddle-setup', step: '01-begin' },
      { at: '2026-10-03T10:00:05.000Z', kind: 'edit-denied', path: 'src/index.ts' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  symlinkSync(join(outside, 'secret-target.md'), join(repo, 'straddle-integration-plan.md'));
  writeFiles(dir, {
    [`${session}.jsonl`]: [
      assistant('2026-10-03T10:00:02.000Z', { type: 'tool_use', id: 'cmd1', name: 'Bash', input: { command: 'API_KEY=zqSummaryCmdSecret123 npm test' } }),
      JSON.stringify({ type: 'user', timestamp: '2026-10-03T10:00:02.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'cmd1', is_error: true, content: 'Exit code 1\nfailed' }] } }),
    ].join('\n'),
  });

  const html = await page(repo);
  const header = /<header class="run-summary"[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
  assert.ok(header.length > 0, 'missing run-summary header');
  assert.match(header, /<dt>Program<\/dt><dd>integrate<\/dd>/);
  assert.match(header, /<dt>Outcome<\/dt><dd>blocked <span class="summary-reason">\(Auth failed with \[redacted\]\)<\/span><\/dd>/);
  assert.match(header, /<dt>Client<\/dt><dd>claude \(auto\)<\/dd>/);
  assert.match(header, /<dt>Bundle<\/dt><dd>0\.1\.5 \(release\)<\/dd>/);
  assert.ok(header.includes('straddle-setup.md'), 'on-disk contract file should be listed');
  assert.ok(header.includes('straddle-payment-review.md'), 'on-disk review report should be listed');
  assert.ok(!header.includes('straddle-go-live-report.md'), 'excluded contract file must not be revealed');
  assert.ok(!header.includes('straddle-integration-plan.md'), 'symlinked contract file must not be listed');
  assert.ok(!html.includes('NEVER_READ_SYMLINK_CONTENT'));
  assert.ok(!html.includes('NEVER_READ_CONTRACT_CONTENT'));
  assert.ok(!html.includes(stateKey), 'stateReason secret must be redacted');
  assert.ok(!html.includes('zqSummaryCmdSecret123'), 'failure jump label secret must be redacted');

  const jumpIds = [...header.matchAll(/href="#(failure-\d+)"/g)].map((m) => m[1]);
  const rowIds = [...html.matchAll(/id="(failure-\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(jumpIds, ['failure-1', 'failure-2']);
  assert.deepEqual(rowIds, jumpIds);
  assert.match(header, /href="#failure-1"[\s\S]*?FAILED \(exit 1\)[\s\S]*?Bash: \$ API_KEY=\[redacted\] npm test/);
  assert.match(header, /href="#failure-2"[\s\S]*?DENIED[\s\S]*?Blocked an edit before the plan existed: src\/index\.ts/);
});

test('run-summary header: falls back cleanly when receipt is absent or invalid and shows 0 failures on clean runs', async () => {
  const cleanRepo = recorded(assistant('2026-10-03T10:00:03.000Z', { type: 'text', text: 'All good.' }));
  const cleanHtml = await page(cleanRepo);
  const cleanHeader = /<header class="run-summary"[\s\S]*?<\/header>/.exec(cleanHtml)?.[0] ?? '';
  assert.match(cleanHeader, /<span class="badge ok">0 failures<\/span>/);

  const noReceiptRepo = realpathSync(tempDir('log-no-receipt'));
  writeFiles(noReceiptRepo, {
    'straddle-setup.md': '# Setup\n',
    '.straddle-wizard/events.jsonl': [
      { at: '2026-10-03T10:00:00.000Z', kind: 'session-start' },
      { at: '2026-10-03T10:00:02.000Z', kind: 'edit-denied', path: 'app.ts' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const noReceiptHtml = await page(noReceiptRepo);
  const noReceiptHeader = /<header class="run-summary"[\s\S]*?<\/header>/.exec(noReceiptHtml)?.[0] ?? '';
  assert.match(noReceiptHeader, /<dt>Outcome<\/dt><dd>no receipt<\/dd>/);
  assert.ok(noReceiptHeader.includes('straddle-setup.md'));
  assert.match(noReceiptHeader, /href="#failure-1"[\s\S]*?DENIED/);

  const invalidReceiptRepo = realpathSync(tempDir('log-invalid-receipt'));
  writeFiles(invalidReceiptRepo, {
    '.straddle-wizard/receipt.json': '{not valid json',
    '.straddle-wizard/events.jsonl': JSON.stringify({ at: '2026-10-03T10:00:00.000Z', kind: 'session-start' }) + '\n',
  });
  const invalidHtml = await page(invalidReceiptRepo);
  const invalidHeader = /<header class="run-summary"[\s\S]*?<\/header>/.exec(invalidHtml)?.[0] ?? '';
  assert.match(invalidHeader, /<dt>Outcome<\/dt><dd>invalid receipt/);
  assert.match(invalidHeader, /<span class="badge ok">0 failures<\/span>/);
});

test('print styling and self-containment: @media print overrides dark surfaces and code frames with zero external URLs', async () => {
  const repo = recorded([
    assistant('2026-10-03T10:00:03.200Z', { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } }),
    result('b1', [{ type: 'text', text: 'all passing' }]),
  ].join('\n'));
  const html = await page(repo);
  const printStyle = /<style>\s*@media print\{([\s\S]*?)\}\s*<\/style>/.exec(html)?.[1] ?? '';
  assert.ok(printStyle.length > 0, 'missing @media print stylesheet');
  assert.match(printStyle, /background:#ffffff/);
  assert.match(printStyle, /color:#111111/);
  assert.match(printStyle, /\.run-summary\{[^}]*break-inside:avoid/);
  assert.match(printStyle, /\.code-block pre code span\{color:#111111!important\}/);
  assert.match(printStyle, /\.code-line\.diff-add\{[^}]*background:#dcfce7!important/);
  assert.match(printStyle, /\.code-line\.diff-del\{[^}]*background:#fee2e2!important/);
  assert.match(printStyle, /\.code-block \.copy-btn\{display:none!important\}/);
  assert.match(printStyle, /white-space:pre-wrap/);

  assert.doesNotMatch(html, /https?:\/\//i, 'generated session-log.html must not embed external URLs');
  assert.doesNotMatch(html, /<link\b/i, 'generated session-log.html must not use external <link> tags');
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'generated session-log.html must not load external scripts');
  assert.doesNotMatch(html, /@import\b/i, 'generated session-log.html must not use CSS @import');
  assert.doesNotMatch(printStyle, /url\(/i, 'print stylesheet must not use url()');
});

test('redact strips ANSI escape sequences before matching secrets, paykeys, auth tokens, JWTs, and PII', () => {
  const apiKey = ['sk', 'live', 'CANARY998877665544'].join('_');
  const paykey = 'pk7.ansi.canary.token.0099';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhbnNpIn0', 'c2lnbmF0dXJlYW5zaQ'].join('.');
  assert.equal(redact(`\x1b[31m${apiKey}\x1b[0m`), '[redacted]');
  assert.equal(redact(`\x1b[32m${paykey}\x1b[0m`), '[redacted]');
  assert.equal(redact('\x1b[33mBearer ansiBearerSecretToken123\x1b[0m'), 'Bearer [redacted]');
  assert.equal(redact(`\x1b[1m${jwt}\x1b[0m`), '[redacted]');
  assert.equal(redact('\x1b[1mAPI_KEY\x1b[0m=\x1b[36mansiNamedSecret99\x1b[0m'), 'API_KEY=[redacted]');
  assert.equal(redact('\x1b[31m123-45-6789\x1b[0m'), '[redacted]');
});

test('code renderer: terminal frames, titled code frames, diff lines, copy script, and omission of script without code blocks', async () => {
  const noBlocksRepo = recorded(assistant('2026-10-03T10:00:03.000Z', { type: 'text', text: 'Plain reply without code.' }));
  const noBlocksHtml = await page(noBlocksRepo);
  assert.ok(!noBlocksHtml.includes('<script>'), 'copy script should not be emitted when page has no code blocks');

  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test -- --watch' } }),
    result('b1', 'ok 1'),
    assistant('2026-10-03T10:00:03.100Z', { type: 'tool_use', name: 'Write', input: { file_path: 'src/charge.ts', content: 'export const amount=/* multi\nline */42;\n' } }),
    assistant('2026-10-03T10:00:03.200Z', { type: 'tool_use', name: 'Edit', input: { file_path: 'src/charge.ts', old_string: 'const amount = 42;\n/* obsolete', new_string: 'const amount = 100;' } }),
    assistant('2026-10-03T10:00:03.300Z', { type: 'text', text: '```diff\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context\n```' }),
  ].join('\n'));
  const html = await page(repo);

  assert.match(html, /<div class="code-block" data-frame="terminal"><figure class="code-frame frame-terminal">[\s\S]*?<span class="code-dots" aria-hidden="true">[\s\S]*?<pre data-language="shellsession"><code><span class="code-line"><span class="tok-prompt">\$<\/span>/);
  assert.match(html, /<div class="code-block" data-frame="code"><figure class="code-frame frame-code"><figcaption class="code-header"><span class="frame-title">src\/charge\.ts<\/span><button type="button" class="copy-btn"/);
  assert.match(html, /<div class="code-block" data-frame="none"><figure class="code-frame frame-none"><button type="button" class="copy-btn"/);
  assert.ok(html.includes('<span class="tok-cmt">line */</span>'), 'a comment after an operator continues onto the next line');

  // Edit diff highlights both diff markers and underlying TypeScript tokens.
  const editDiff = /<figcaption class="code-header"><span class="frame-title">src\/charge\.ts<\/span>[\s\S]*?<pre data-language="diff"><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1] ?? '';
  assert.ok(editDiff.includes('<span class="code-line diff-del"><span class="tok-diff-del">-</span> <span class="tok-kw">const</span>'), editDiff);
  assert.ok(editDiff.includes('<span class="code-line diff-add"><span class="tok-diff-add">+</span> <span class="tok-kw">const</span>'), editDiff);

  // Unified diff fence styles hunk headers, removals, and additions distinctly.
  assert.ok(html.includes('<span class="code-line diff-hunk"><span class="tok-diff-hunk">@@ -1,2 +1,2 @@</span></span>'));
  assert.ok(html.includes('<span class="code-line diff-del"><span class="tok-diff-del">-</span>old line</span>'));
  assert.ok(html.includes('<span class="code-line diff-add"><span class="tok-diff-add">+</span>new line</span>'));

  // Each code frame offers a copy button.
  assert.equal(html.match(/class="copy-btn"/g)?.length, 4);
});

test('copy button copies all lines and restores its label with either clipboard API', async () => {
  const code = 'first line\n\n  last line';
  const html = await page(recorded(assistant('2026-10-03T10:00:03.000Z', { type: 'text', text: `\`\`\`txt\n${code}\n\`\`\`` })));
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script);
  const lines = [...html.matchAll(/<span class="code-line">([^<]*)<\/span>/g)].map((m) => ({ textContent: m[1] }));
  const pre = { querySelectorAll: (s: string) => s === '.code-line' ? lines : [] };
  const frame = { querySelector: (s: string) => s === 'pre' ? pre : null };

  for (const api of ['clipboard', 'execCommand']) {
    let copied: string | undefined;
    let selection: string | undefined;
    let click!: (event: { target: unknown }) => void;
    let reset!: () => void;
    const button = { textContent: 'Copy', dataset: {}, closest: (s: string) => s === '.code-frame' ? frame : null };
    const target = { closest: (s: string) => s === '.copy-btn' ? button : null };
    const document = {
      addEventListener: (type: string, listener: typeof click) => { if (type === 'click') click = listener; },
      body: { appendChild() { }, removeChild() { } },
      createElement: (tag: string) => {
        assert.equal(tag, 'textarea');
        return { value: '', style: {}, setAttribute() { }, select() { selection = this.value; } };
      },
      execCommand: (cmd: string) => {
        if (api !== 'execCommand' || cmd !== 'copy') return false;
        copied = selection;
        return true;
      },
    };
    const clipboard = api === 'clipboard' ? { writeText: async (text: string) => { copied = text; } } : undefined;
    runInNewContext(script, {
      document, navigator: { clipboard },
      setTimeout: (callback: () => void) => { reset = callback; }, clearTimeout() { },
    });
    click({ target });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(copied, code, api);
    assert.equal(button.textContent, 'Copied', api);
    reset();
    assert.equal(button.textContent, 'Copy', api);
  }
});

test('code renderer: hostile HTML in code, titles, and languages is escaped and secrets inside blocks stay redacted', async () => {
  const secret = ['sk', 'live', '51HostileCodeSecret0099'].join('_');
  const repo = recorded([
    assistant('2026-10-03T10:00:03.000Z', {
      type: 'tool_use',
      name: 'Write',
      input: {
        file_path: 'src/" onclick="alert(1)`<img onerror=alert(1)>.html',
        content: `</script><script>alert(1)</script>\n</pre><img src=x onerror=alert(1)>\nconst k = "${secret}";\n`,
      },
    }),
    assistant('2026-10-03T10:00:03.100Z', {
      type: 'tool_use',
      name: 'Edit',
      input: {
        file_path: 'src/<b>evil</b>.ts',
        old_string: '</pre><script>bad()</script>',
        new_string: `const key = "${secret}"; // </script>`,
      },
    }),
    assistant('2026-10-03T10:00:03.200Z', {
      type: 'text',
      text: '```ts"onload="x\nconst x = "</script><img src=x onerror=alert(1)>";\n```',
    }),
  ].join('\n'));
  const html = await page(repo);
  assert.ok(!html.includes(secret), 'secret leaked inside hostile code block');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'unescaped script tag injected');
  assert.ok(!html.includes('<script>bad()</script>'), 'unescaped script tag injected in diff');
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'unescaped img tag injected');
  assert.ok(!html.includes('<img onerror=alert(1)>'), 'unescaped img tag injected in title');
  assert.ok(!html.includes('onclick="alert(1)'), 'unescaped attribute breakout in title');
  assert.ok(!html.includes('<b>evil</b>'), 'unescaped HTML tag in title');
  assert.equal(html.match(/<script>/g)?.length, 1, 'only the single inline copy script tag may exist');
  assert.equal(html.match(/<\/script>/g)?.length, 1, 'only the single closing script tag may exist');
});

test('code renderer: large session log with hundreds of blocks renders cleanly and rapidly', async () => {
  const entries: string[] = [];
  for (let i = 0; i < 250; i++) {
    const ts = `2026-10-03T10:00:${String(Math.floor(i / 10)).padStart(2, '0')}.${String((i % 10) * 100).padStart(3, '0')}Z`;
    const id = `call-${i}`;
    if (i % 3 === 0) {
      entries.push(assistant(ts, { type: 'tool_use', id, name: 'Bash', input: { command: `echo "step ${i}" && node -e "console.log(${i})"` } }));
      entries.push(result(id, `step ${i}\n${'x'.repeat(250)}`));
    } else if (i % 3 === 1) {
      entries.push(assistant(ts, { type: 'tool_use', name: 'Edit', input: { file_path: `src/mod-${i}.ts`, old_string: `export const v = ${i};`, new_string: `export const v = ${i + 1}; // updated` } }));
    } else {
      entries.push(assistant(ts, { type: 'tool_use', name: 'Write', input: { file_path: `src/data-${i}.json`, content: JSON.stringify({ id: i, items: Array.from({ length: 15 }, (_, j) => ({ idx: j, ok: true })) }, null, 2) } }));
    }
  }
  const repo = recorded(entries.join('\n'));
  const started = performance.now();
  const html = await page(repo);
  const elapsed = performance.now() - started;
  assert.equal(html.match(/<div class="code-block"/g)?.length, 250);
  assert.ok(elapsed < 5000, `rendering 250 blocks took ${Math.round(elapsed)} ms`);
});
