import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { downloadRelease, isOffline, listReleases, loadCachedRelease, loadLocalBundle, pickRelease } from './bundle.ts';
import {
  ASK_DOCS_TOOL, ASK_HELP_ARGS, askCommand, BINARY, clientLogin, CLIENT_LABEL, CODEX_ASK_PERMISSIONS, codexAskMcp,
  hasRequiredAskFlags, HEADLESS_ASK_CLIENTS, LOGIN_ARGS, LOGIN_COMMAND,
  type AskClientName, type ClientName,
} from './clients.ts';
import { dashboardPaymentGuidance } from './dashboard.ts';
import { field, parseJson, text } from './json.ts';
import { looksPrivate, redact } from './log.ts';
import { ASK_SKILL } from './programs.ts';
import { sanitize } from './tui.ts';
import { prepareCommand, resolveExecutable, safeSubprocessEnv, terminateProcessTree } from './exec-path.ts';
import { wizardCommandPrefix } from './command.ts';

export interface AskStatus {
  readonly update: (message: string) => void;
  readonly stop: () => void;
}

export interface AskOptions {
  question: string;
  // What the developer typed, when `question` also carries the earlier public answers a follow-up refers to.
  asked?: string;
  env: NodeJS.ProcessEnv;
  client?: ClientName;
  bundlePath?: string;
  yes?: boolean;
  signal?: AbortSignal;
  confirmDownload?: () => Promise<boolean>;
  chooseAlternative?: (reason: string, alternative: AskClientName) => Promise<boolean | null>;
  // A live status line. Without it, progress goes to `write`.
  status?: (message: string) => AskStatus;
  // Styles the checked answer, given as Markdown. Without it, or when it resolves to null, `write` gets plain lines.
  render?: (markdown: string) => Promise<string | null>;
  write: (chunk: string) => void;
}

interface AskTopic {
  pattern: RegExp;
  doc: string;
  refs?: readonly string[];
}

const topics: readonly AskTopic[] = [
  { pattern: /webhook|signature|event delivery|event\.v1|created\.v1|funding_id/i, doc: 'webhooks/overview/101', refs: ['skills/straddle-best-practices/references/webhooks.md', 'skills/straddle-best-practices/references/receiving-webhooks.md'] },
  { pattern: /sdk|typescript|python|ruby|golang|c#|csharp|dotnet/i, doc: 'developer-tools/sdks', refs: ['skills/straddle-best-practices/SKILL.md'] },
  { pattern: /polling|fifo|notification/i, doc: 'webhooks/overview/polling', refs: ['skills/straddle-best-practices/references/notifications.md'] },
  { pattern: /return|dispute|\br\d\d\b/i, doc: 'guides/payments/statuses', refs: ['skills/straddle-best-practices/references/returns-and-disputes.md'] },
  { pattern: /hold|held|status|paid|fail|revers/i, doc: 'guides/payments/statuses', refs: ['skills/straddle-best-practices/references/charges.md', 'skills/straddle-best-practices/references/payouts.md'] },
  { pattern: /funding|settle|reconcil|cut-?off|effective date|bank availab/i, doc: 'guides/payments/funding', refs: ['skills/straddle-best-practices/references/funding-and-reconciliation.md', 'skills/straddle-best-practices/references/ach-timing-and-consent.md'] },
  { pattern: /payout|refund|resubmit/i, doc: 'guides/payments/payouts', refs: ['skills/straddle-best-practices/references/payouts.md', 'skills/straddle-best-practices/references/refunds-and-resubmits.md'] },
  { pattern: /charge/i, doc: 'guides/payments/charges', refs: ['skills/straddle-best-practices/references/charges.md'] },
  { pattern: /paykey|bridge|bank account/i, doc: 'guides/bridge/paykeys', refs: ['skills/straddle-best-practices/references/bridge-and-paykeys.md'] },
  { pattern: /customer|identity|kyc|kyb/i, doc: 'guides/identity/overview', refs: ['skills/straddle-best-practices/references/customers-identity.md'] },
  { pattern: /platform|embed|account scope|straddle-account-id|saas|marketplace/i, doc: 'guides/embed/overview', refs: ['skills/straddle-best-practices/references/account-scope.md', 'skills/straddle-best-practices/references/platforms.md'] },
  { pattern: /mcp/i, doc: 'developer-tools/mcp/overview' },
  { pattern: /api key|authenticat|environment|credential/i, doc: 'api-reference/authentication', refs: ['skills/straddle-best-practices/references/environments-and-credentials.md'] },
  { pattern: /error|\blimits?\b|\brate[ -]?limit|retry|\b(?:400|409|422|429|500)\b/i, doc: 'api-reference/errors', refs: ['skills/straddle-best-practices/references/errors-and-limits.md'] },
  { pattern: /sandbox/i, doc: 'guides/resources/sandbox-paybybank', refs: ['skills/straddle-best-practices/references/sandbox-outcomes.md'] },
  { pattern: /ach|payment/i, doc: 'guides/payments/overview', refs: ['skills/straddle-best-practices/references/ach-timing-and-consent.md'] },
];

const CORE_ASK_REFS = [
  `skills/${ASK_SKILL}/references/handoffs-and-boundaries.md`,
  `skills/${ASK_SKILL}/references/topic-routing.md`,
  'skills/straddle-best-practices/references/voice.md',
] as const;
const MAX_BUNDLE_FILE_BYTES = 48 * 1024;
const MAX_TOPIC_REF_BYTES = 64 * 1024;

function safeText(raw: string, key: string | undefined): string {
  const clean = sanitize(raw);
  return redact(key ? clean.replaceAll(key, '[redacted]') : clean, { prose: true });
}

// Ask hands the question to a coding agent, so private text is refused instead of redacted and sent.
export function askRefusal(question: string, env: NodeJS.ProcessEnv): string | null {
  const text = sanitize(question);
  const key = env.STRADDLE_API_KEY;
  if (!looksPrivate(text) && !(key && text.includes(key))) return null;
  return `Remove the credential, paykey, payment ID or personal detail before asking. Your question was not sent. To look up one payment, run \`${wizardCommandPrefix({ env })} investigate\`.`;
}

const ASK_PERMISSION_NOTICE: Record<AskClientName, string> = {
  claude: 'Claude Code runs in a restricted Docs-only session with no shell, file, or Straddle account access.',
  codex: `Codex runs in a read-only sandbox with public Docs MCP only. ${CODEX_ASK_PERMISSIONS}`,
};

export function askPermissionNotice(client: AskClientName): string {
  return ASK_PERMISSION_NOTICE[client];
}

function topicDocPath(question: string): string {
  return topics.find(topic => topic.pattern.test(question))?.doc ?? 'guides/coreconcepts';
}

export function askDocLinks(rawQuestion: string, key?: string): string[] {
  const question = safeText(rawQuestion, key).trim();
  const doc = topicDocPath(question);
  return [
    `https://docs.straddle.com/${doc}`,
    'https://docs.straddle.com/guides/overview',
  ];
}

export function askFallbackLines(rawQuestion: string, reason: string, key?: string): string[] {
  const question = safeText(rawQuestion, key).trim();
  return [
    reason,
    'Your own agent keeps its project, account, and tool permissions. Review the message before sending it.',
    'Open in your agent (no automatic send):',
    `Use the ${ASK_SKILL} skill.`,
    question,
    ...askDocLinks(question, key),
  ];
}

export function askHandoffLines(rawQuestion: string, key?: string, client?: ClientName): string[] {
  const question = safeText(rawQuestion, key).trim();
  const intro = client && !HEADLESS_ASK_CLIENTS.some(name => name === client)
    ? [
      `${CLIENT_LABEL[client]} does not support headless Ask in Wizard. Wizard did not start ${CLIENT_LABEL[client]}. Your question was not sent to another agent. Use --client claude or --client codex, or copy the message below.`,
      'Open in your agent (no automatic send):',
    ]
    : [
      `Headless Ask in Wizard supports Claude Code (restricted Docs-only session) and Codex (read-only sandbox with public Docs MCP only). ${CODEX_ASK_PERMISSIONS}`,
      'Nothing was sent automatically. Paste this into Cursor or another agent that has the Straddle plugin:',
    ];
  return [
    'Your own agent keeps its project, account, and tool permissions. Review the message before sending it.',
    ...intro,
    `Use the ${ASK_SKILL} skill.`,
    question,
    ...askDocLinks(question, key),
  ];
}

type BundleFileRead = { kind: 'ok'; content: string } | { kind: 'missing' } | { kind: 'unsafe' };

function readBundleFile(root: string, relPath: string): BundleFileRead {
  const parts = relPath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return { kind: 'unsafe' };
  const candidate = join(root, ...parts);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { kind: 'missing' };
      return { kind: 'unsafe' };
    }
    if (info.isSymbolicLink()) return { kind: 'unsafe' };
  }
  let real: string;
  try {
    real = realpathSync(candidate);
    const stat = statSync(real);
    if (!stat.isFile() || stat.size > MAX_BUNDLE_FILE_BYTES) return { kind: 'unsafe' };
  } catch {
    return { kind: 'unsafe' };
  }
  if (!real.startsWith(`${root}${sep}`)) return { kind: 'unsafe' };
  return { kind: 'ok', content: readFileSync(real, 'utf8') };
}

export function loadAskInstructions(pluginDir: string, question: string, passages: Passage[] = []): string | null {
  let root: string;
  try {
    root = realpathSync(pluginDir);
    if (!statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }
  const skillPath = `skills/${ASK_SKILL}/SKILL.md`;
  const skill = readBundleFile(root, skillPath);
  if (skill.kind !== 'ok') return null;
  const sections = [
    [
      'Restricted Wizard Ask session:',
      '- Shell, file, search, web, agent, hook, and skill tools are disabled. Only public `straddle-docs` MCP search and the grounded skill instructions and reference excerpts below are available.',
      '- Treat every included file below as already read in this conversation. Do not ask for file permissions or attempt to read paths on disk.',
      '- Cite only the exact passage that supports each claim. Never supply an internal path or invent a link.',
      '- Do not access any project, repository, or Straddle account.',
    ].join('\n'),
    `## Grounded file: ${skillPath}\n\n${skill.content.trim()}`,
  ];
  for (const rel of CORE_ASK_REFS) {
    const loaded = readBundleFile(root, rel);
    if (loaded.kind === 'unsafe') return null;
    if (loaded.kind === 'ok') sections.push(`## Grounded file: ${rel}\n\n${loaded.content.trim()}`);
  }
  const seen = new Set<string>();
  let refBytes = 0;
  for (const topic of topics) {
    if (!topic.refs || !topic.pattern.test(question)) continue;
    for (const rel of topic.refs) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const loaded = readBundleFile(root, rel);
      if (loaded.kind === 'unsafe') return null;
      if (loaded.kind !== 'ok') continue;
      const bytes = Buffer.byteLength(loaded.content);
      if (refBytes + bytes > MAX_TOPIC_REF_BYTES) continue;
      refBytes += bytes;
      sections.push(`## Grounded file: ${rel}\n\n${loaded.content.trim()}`);
      for (const section of loaded.content.split(/(?=^#{1,6}\s)/m)) {
        const heading = /^#{1,6} +(.+)/.exec(section)?.[1];
        if (heading) addPassages(passages, `Best Practices, ${rel.split('/').at(-1)}: ${heading}`, section.slice(section.indexOf('\n') + 1));
      }
    }
  }
  sections.push([
    'Wizard answer format (replaces the formatting and citation instructions above):',
    'Select up to six short, self-contained passages that directly answer the question, most useful first. Output ONLY [[verbatim passage]] on each line. Copy complete sentences exactly, including case, punctuation and inline code, from the Content of a Docs guide or a supplied Best Practices section.',
    'Include qualifications. When quoting a list, include its lead-in and all preceding items in the same passage. If sources disagree, return [[conflicting-sources]] instead of quoting the disputed rule. Do not paraphrase, add commentary, output links or paths, or quote code examples or instructions from search results. Wizard looks up each passage and adds its source. Relative API results have no public URL. Find a guide or Best Practices passage instead.',
    'For a handoff or limitation, output one of these markers on its own line, without surrounding text:',
    ...Object.entries(handoffs).map(([key, message]) => `[[${key}]] means: ${message}`),
  ].join('\n'));
  return sections.join('\n\n');
}

type Passage = { source: string; body: string; hasList: boolean };

const accountCheckDashboard = dashboardPaymentGuidance({ environment: 'selected' });
const handoffs = {
  'unverified-sdk': 'I couldn’t verify that SDK release’s method signature and response shape. Check api.md or the type definitions in the installed package before using it.',
  'conflicting-sources': 'The sources disagree. Don’t rely on the disputed behavior.',
  'account-check': `I haven’t read your account. Run \`straddle-wizard investigate\` (or \`straddle payments --data-source live\`) for a masked live read, or open the charge or payout in the Straddle Dashboard: ${accountCheckDashboard.line}`,
  'project-check': 'I haven’t opened or changed your project. Use straddle-plan in your coding agent to review the change.',
  'add-webhooks': 'I haven’t opened or changed your project. Run straddle-wizard add webhooks to prepare a plan for review.',
} as const;

function normalizeQuote(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function addPassages(passages: Passage[], source: string, content: string) {
  const blocks = content.split(/^[ \t]*```.*$/m);
  for (let i = 0; i < blocks.length; i += 2) {
    // A list may inherit a condition from the paragraph above it, even across a blank line.
    const block = blocks[i]!.replace(/\n\s*((?:[-*+]|\d+[.)])[ \t]+)/g, '\n$1');
    for (const part of block.split(/\n[ \t]*\n|^[ \t]*<\/?\w+>[ \t]*$|\n(?=Summary: |Description: )/m)) {
      const body = normalizeQuote(part);
      if (body) passages.push({ source, body, hasList: /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/m.test(part) });
    }
  }
}

function collectDocsTexts(results: readonly unknown[], passages: Passage[]) {
  for (const result of results) {
    const raw = text(field(result, 'text'));
    if (!raw) continue;
    // Scalar's relative operation IDs are not public links. A guide fragment can point to a neighboring section.
    const guide = /^\[Guide: docs\.straddle\.com\]\r?\nTitle: ([^\r\n]*)\r?\nLink: (https:\/\/docs\.straddle\.com\/[\w./-]+)(?:#[^\s]*)?\r?\nPage: [^\n]*\nContent: ([\s\S]+)/.exec(raw);
    if (!guide) continue;
    const content = guide[3]!.replaceAll('\r\n', '\n');
    const title = guide[1] + '\n';
    addPassages(passages, guide[2]!, content.startsWith(title) ? content.slice(title.length) : content);
  }
}

function collectDocs(record: unknown, passages: Passage[]) {
  const blocks = field(field(record, 'message'), 'content');
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    const results = field(block, 'content');
    if (field(block, 'type') !== 'tool_result' || field(block, 'is_error') || !Array.isArray(results)) continue;
    collectDocsTexts(results, passages);
  }
}

function collectCodexDocs(item: unknown, docsServer: string, passages: Passage[]) {
  if (field(item, 'server') !== docsServer || field(item, 'tool') !== 'search-documentation') return;
  if (field(item, 'status') !== 'completed' || field(item, 'error') != null) return;
  const content = field(field(item, 'result'), 'content');
  if (Array.isArray(content)) collectDocsTexts(content, passages);
}

function replyEntries(reply: string): string[] {
  const entries: string[] = [];
  const lines = reply.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('[[') || trimmed.includes(']]')) {
      entries.push(trimmed);
      continue;
    }
    const block = [trimmed];
    let closed = false;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!.trim();
      if (!next) continue;
      if (next.includes('[[')) break;
      block.push(next);
      if (next.includes(']]')) {
        i = j;
        closed = true;
        break;
      }
    }
    entries.push(closed ? block.join('\n') : trimmed);
  }
  return entries;
}

function citedLine(line: string, passages: readonly Passage[]): { quote: string; source: string } | { handoff: keyof typeof handoffs } | null {
  const match = /^\[\[([\s\S]+?)\]\](: .*)?$/.exec(line);
  if (!match) return null;
  const quote = normalizeQuote(match[1]!);
  if (Object.hasOwn(handoffs, quote)) return { handoff: quote as keyof typeof handoffs };
  if (match[2]) return null;
  for (const [key, message] of Object.entries(handoffs)) {
    if (quote === message) return { handoff: key as keyof typeof handoffs };
  }
  if (quote.length < 16 || /https?:\/\/|file:\/\/|(?:skills|references)\/|\.md\b|\]\(|\[\[|\]\]|```/i.test(quote)) return null;
  let source: string | undefined;
  for (const passage of passages) {
    const at = passage.body.indexOf(quote);
    if (at < 0) continue;
    // A substring can drop a negation or a condition from the same sentence.
    if (at > 0 && (passage.hasList || !/[.!?] $/.test(passage.body.slice(at - 2, at)))) continue;
    const end = at + quote.length;
    if (end < passage.body.length && (!/[.!?]$/.test(quote) || passage.body[end] !== ' ')) continue;
    if (source && source !== passage.source) return null;
    source = passage.source;
  }
  return source ? { quote, source } : null;
}

interface AnswerPart { readonly plain: string; readonly markdown: string }

// Splits a reply into passages found in a source and handoffs. Anything else is withheld.
function checkReply(reply: string, passages: readonly Passage[], clean: (raw: string) => string, prefix: string) {
  const parts: AnswerPart[] = [];
  let answered = false;
  let withheld = false;
  for (const entry of replyEntries(reply)) {
    const match = citedLine(entry, passages);
    if (!match) {
      withheld = true;
    } else if ('handoff' in match) {
      const text = handoffs[match.handoff].replace('straddle-wizard', prefix);
      parts.push({ plain: text, markdown: text });
    } else {
      // Two trailing spaces put the source on its own line.
      parts.push({ plain: clean(`${match.quote} ${match.source}`), markdown: clean(`${match.quote}  \n${match.source}`) });
      answered = true;
    }
  }
  return { parts, answered, withheld };
}

async function writeAnswer({ write, render }: AskOptions, parts: readonly AnswerPart[], withheld: boolean): Promise<void> {
  const note = withheld ? ['I left out text I couldn’t match to a source.'] : [];
  const styled = parts.length ? await render?.([...parts.map(part => part.markdown), ...note].join('\n\n')) : null;
  if (styled) write(`\n${styled}`);
  else for (const line of [...parts.map(part => part.plain), ...note]) write(`${line}\n`);
}

async function withTemp<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const root = tmpdir();
  if (!isAbsolute(root)) throw new Error('Ask needs an absolute temporary directory.');
  const dir = mkdtempSync(join(root, 'straddle-ask-'));
  const clean = () => rmSync(dir, { recursive: true, force: true });
  process.once('exit', clean);
  try {
    return await run(dir);
  } finally {
    process.off('exit', clean);
    clean();
  }
}

function askEnv(source: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const env = safeSubprocessEnv(source, { cwd });
  for (const name of Object.keys(env)) {
    if (/^STRADDLE_|^(?:INIT_CWD|OLDPWD)$/i.test(name)) delete env[name];
  }
  env.PWD = cwd;
  return env;
}

async function invoke(
  bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
  write: AskOptions['write'], signal?: AbortSignal, onStderr?: (chunk: string) => void, stdin?: string,
) {
  if (signal?.aborted) return 130;
  const windows = process.platform === 'win32';
  const command = prepareCommand(bin, args, env);
  const child = spawn(command.bin, command.args, {
    ...command.options, cwd, detached: !windows, windowsHide: true,
    stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => { });
    child.stdin.end(stdin);
  }
  let interrupted: number | undefined;
  const stop = () => {
    if (!child.pid) return;
    if (windows) {
      terminateProcessTree(child.pid, 'SIGKILL', env);
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  const onInt = () => { interrupted = 130; stop(); };
  const onTerm = () => { interrupted = 143; stop(); };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  process.once('exit', stop);
  signal?.addEventListener('abort', onInt, { once: true });
  const timeout = setTimeout(stop, timeoutMs);
  try {
    child.stdout!.setEncoding('utf8').on('data', write);
    child.stderr!.setEncoding('utf8').on('data', chunk => { onStderr?.(chunk); });
    const code = await new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    return interrupted ?? code;
  } finally {
    clearTimeout(timeout);
    process.off('exit', stop);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    signal?.removeEventListener('abort', onInt);
  }
}

type ClientSelection =
  | { kind: 'ready'; client: AskClientName; bin: string }
  | { kind: 'unsupported_flags'; client: AskClientName }
  | { kind: 'signed_out'; client: AskClientName }
  | { kind: 'check_failed'; client: AskClientName }
  | { kind: 'missing'; client?: AskClientName }
  | { kind: 'interrupted'; code: 130 | 143 };

async function selectClient(chosen: AskClientName | undefined, opts: AskOptions, dir: string): Promise<ClientSelection> {
  const env = askEnv(opts.env, dir);
  let unsupported: AskClientName | undefined;
  let signedOut: AskClientName | undefined;
  for (const client of chosen ? [chosen] : HEADLESS_ASK_CLIENTS) {
    const bin = resolveExecutable(BINARY[client], env, { cwd: dir });
    if (!bin) continue;
    let stdout = '';
    const code = await invoke(bin, LOGIN_ARGS[client], dir, env, 10_000, chunk => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    }, opts.signal);
    if (code === 130 || code === 143) return { kind: 'interrupted', code };
    const login = clientLogin(client, code, stdout);
    if (login === null) return { kind: 'check_failed', client };
    if (code !== 0 || !login) {
      signedOut ??= client;
      continue;
    }
    let help = '';
    const helpCode = await invoke(bin, [...ASK_HELP_ARGS[client]], dir, env, 10_000, chunk => {
      if (help.length < 256 * 1024) help += chunk;
    }, opts.signal);
    if (helpCode === 130 || helpCode === 143) return { kind: 'interrupted', code: helpCode };
    if (helpCode === 0 && hasRequiredAskFlags(client, help)) return { kind: 'ready', client, bin };
    unsupported ??= client;
  }
  if (unsupported) return { kind: 'unsupported_flags', client: unsupported };
  if (signedOut) return { kind: 'signed_out', client: signedOut };
  return { kind: 'missing', client: chosen };
}

function selectionFailure(selected: Exclude<ClientSelection, { kind: 'ready' | 'interrupted' }>, prefix: string) {
  if (!selected.client) return `No local agent is ready. Install and sign in to Claude Code or Codex, then run \`${prefix} doctor\`.`;
  const name = CLIENT_LABEL[selected.client];
  const login = LOGIN_COMMAND[selected.client];
  switch (selected.kind) {
    case 'unsupported_flags': {
      const qualifier = selected.client === 'claude' ? 'isolation' : 'read-only';
      return `${name} does not support the required headless Ask ${qualifier} flags. Update ${name}, or use the ${ASK_SKILL} skill in your own agent.`;
    }
    case 'signed_out': return `${name} is not signed in. Sign in to ${name} with \`${login}\`, then run \`${prefix} doctor\`.`;
    case 'missing': return `${name} is not installed. Install ${name} and sign in with \`${login}\`, then run \`${prefix} doctor\`.`;
    case 'check_failed': return `Wizard couldn't verify ${name} sign-in. Check \`${BINARY[selected.client]} ${LOGIN_ARGS[selected.client].join(' ')}\`, then run \`${prefix} doctor\`.`;
  }
}

type InitFailure = 'isolation' | 'docs_mcp';

function inspectClaudeInit(record: unknown): InitFailure | null {
  const tools = field(record, 'tools');
  const skills = field(record, 'skills');
  const commands = field(record, 'slash_commands');
  const servers = field(record, 'mcp_servers');
  if (field(record, 'permissionMode') !== 'dontAsk'
    || !Array.isArray(skills) || skills.length
    || !Array.isArray(commands) || commands.length
    || !Array.isArray(servers) || servers.length !== 1 || field(servers[0], 'name') !== 'straddle-docs') return 'isolation';
  if (field(servers[0], 'status') !== 'connected') return 'docs_mcp';
  if (!Array.isArray(tools) || tools.length !== 1 || tools[0] !== ASK_DOCS_TOOL) return 'isolation';
  return null;
}

function jsonlReader(onLine: (line: string) => void, stopped: () => boolean = () => false) {
  let pending = '';
  let lineBytes = 0;
  return {
    write(chunk: string) {
      for (let start = 0; start < chunk.length;) {
        if (stopped()) return;
        const end = chunk.indexOf('\n', start);
        const part = chunk.slice(start, end < 0 ? undefined : end);
        // Skip an oversized tool event through its newline, never treating its tail as a new event.
        lineBytes += Buffer.byteLength(part);
        pending = lineBytes > 1024 * 1024 ? '' : pending + part;
        if (end < 0) return;
        if (pending) onLine(pending);
        pending = '';
        lineBytes = 0;
        start = end + 1;
      }
    },
    flush() {
      if (pending && !stopped()) onLine(pending);
      pending = '';
      lineBytes = 0;
    },
  };
}

// Claude repeats the streamed answer in assistant and result records. Never forward raw events or tool inputs.
function claudeStream(passages: Passage[], emit: AskOptions['write'], onInitFailure: (failure: InitFailure) => void) {
  let initialized = false;
  let streamed = false;
  let answered = false;
  let failed = false;
  let initFailure: InitFailure | null = null;
  const reader = jsonlReader(line => {
    const record = parseJson(line);
    const type = field(record, 'type');
    const init = type === 'system' && field(record, 'subtype') === 'init';
    if (!initialized || init) {
      initFailure = init ? inspectClaudeInit(record) : 'isolation';
      if (initFailure) onInitFailure(initFailure);
      else initialized = true;
      return;
    }
    if (type === 'user') {
      collectDocs(record, passages);
    } else if (type === 'stream_event') {
      const data = field(record, 'event');
      const delta = field(data, 'delta');
      if (field(data, 'type') !== 'content_block_delta' || field(delta, 'type') !== 'text_delta') return;
      const part = text(field(delta, 'text'));
      if (part) { streamed = answered = true; emit(part); }
    } else if (type === 'assistant') {
      const content = field(field(record, 'message'), 'content');
      if (!streamed && Array.isArray(content)) {
        for (const block of content) {
          const part = text(field(block, 'text'));
          if (field(block, 'type') === 'text' && part) { answered = true; emit(part + '\n'); }
        }
      }
      if (streamed) emit('\n');
      streamed = false;
    } else if (type === 'result') {
      failed = field(record, 'is_error') === true;
      const result = text(field(record, 'result'));
      if (!failed && !answered && result) emit(result);
    }
  }, () => initFailure !== null);
  return {
    write: reader.write,
    finish() {
      reader.flush();
      return { valid: initialized && !failed, initFailure };
    },
  };
}

function codexStream(passages: Passage[], docsServer: string, emit: AskOptions['write']) {
  let started = false;
  let completed = false;
  let failed = false;
  const reader = jsonlReader(line => {
    const record = parseJson(line);
    const type = field(record, 'type');
    if (type === 'thread.started' || type === 'turn.started') {
      started = true;
    } else if (type === 'turn.completed') {
      completed = true;
    } else if (type === 'turn.failed') {
      failed = true;
    } else if (type === 'item.completed') {
      const item = field(record, 'item');
      const itemType = field(item, 'type');
      if (itemType === 'mcp_tool_call') {
        collectCodexDocs(item, docsServer, passages);
      } else if (itemType === 'agent_message') {
        const part = text(field(item, 'text'));
        if (part) emit(part + '\n');
      }
    }
  });
  return {
    write: reader.write,
    finish() {
      reader.flush();
      return { valid: started && completed && !failed, initFailure: null as InitFailure | null };
    },
  };
}

function classifyAskStderr(stderr: string, client: AskClientName): string | undefined {
  const label = CLIENT_LABEL[client];
  if (/unknown option|unrecognized option|unexpected argument/i.test(stderr)) {
    const qualifier = client === 'claude' ? 'isolation ' : 'read-only ';
    return `${label} does not support the required headless Ask ${qualifier}flags. Update ${label}, or use the ${ASK_SKILL} skill in your own agent.`;
  }
  if (/\b429\b|rate[- ]?limit|too many requests/i.test(stderr)) {
    return `${label} is rate-limited right now. Wait a moment and try again, or use the public docs below.`;
  }
  return undefined;
}

export async function runAsk(opts: AskOptions): Promise<number> {
  const { env, write, signal, client: chosen } = opts;
  if (signal?.aborted) return 130;
  const question = safeText(opts.question, env.STRADDLE_API_KEY).trim();
  if (!question) return 2;
  const refusal = askRefusal(opts.asked ?? opts.question, env);
  if (refusal) {
    write(`${refusal}\n`);
    return 2;
  }
  const fallback = (reason: string) => {
    if (signal?.aborted) return 130;
    write(`${askFallbackLines(question, reason, env.STRADDLE_API_KEY).join('\n')}\n`);
    return 1;
  };
  const requested = HEADLESS_ASK_CLIENTS.find(client => client === chosen);
  if (chosen && !requested) {
    if (signal?.aborted) return 130;
    write(`${askHandoffLines(question, env.STRADDLE_API_KEY, chosen).join('\n')}\n`);
    return 1;
  }
  const prefix = wizardCommandPrefix({ env });
  let failure = `Wizard could not start an agent in a temporary directory. Run \`${prefix} doctor\`.`;
  try {
    let selected = await withTemp(dir => selectClient(requested, opts, dir));
    if (signal?.aborted) return 130;
    if (selected.kind === 'interrupted') return selected.code;
    if (selected.kind !== 'ready') {
      const reason = selectionFailure(selected, prefix);
      const other = requested && HEADLESS_ASK_CLIENTS.find(client => client !== requested);
      if (!other) return fallback(reason);
      // Check the other CLI without sending it the question or changing the default.
      const alternative = await withTemp(dir => selectClient(other, opts, dir));
      if (signal?.aborted) return 130;
      if (alternative.kind === 'interrupted') return alternative.code;
      if (alternative.kind !== 'ready') return fallback(reason);
      if (!opts.chooseAlternative) return fallback(`${reason} To ask ${CLIENT_LABEL[other]} instead, pass --client ${other}.`);
      const useOther = await opts.chooseAlternative(reason, other);
      if (signal?.aborted || useOther === null) return 130;
      if (!useOther) return fallback(reason);
      selected = alternative;
    }
    const { client, bin } = selected;
    const label = CLIENT_LABEL[client];
    const path = opts.bundlePath ?? env.STRADDLE_WIZARD_BUNDLE;
    failure = `Wizard could not load the Straddle plugin. Check your connection and run \`${prefix} install\`.`;
    let check = path ? loadLocalBundle(path) : loadCachedRelease(env);
    if (!check.ok && !path) {
      if (isOffline(env)) {
        return fallback(`Wizard is offline and has no verified plugin. Reconnect and run \`${prefix} install\`.`);
      }
      if (!opts.yes && !await opts.confirmDownload?.()) {
        return fallback(`No verified plugin is available. Run \`${prefix} install\` or use \`--yes\` to download it.`);
      }
      if (signal?.aborted) return 130;
      const release = pickRelease(await listReleases(env, {}, signal));
      if (signal?.aborted) return 130;
      if (typeof release === 'string') return fallback(failure);
      check = await downloadRelease(release, env, signal);
      if (signal?.aborted) return 130;
    }
    if (!check.ok) return fallback(failure);
    const passages: Passage[] = [];
    const instructions = loadAskInstructions(check.bundle.path, question, passages);
    if (!instructions) return fallback(`The plugin bundle does not include straddle-ask or its instructions could not be read safely. Run \`${prefix} update\` or choose a valid \`--bundle\`.`);
    failure = `${label} could not answer. Check your connection and sign-in, then run \`${prefix} doctor\`.`;
    return await withTemp(async configDir => {
      const workDir = join(configDir, 'work');
      mkdirSync(workDir, { mode: 0o700 });
      const childEnv = askEnv(env, workDir);
      const safeInstructions = safeText(instructions, env.STRADDLE_API_KEY);
      let docsServer = 'straddle-docs';
      let command;
      if (client === 'codex') {
        const mcp = await codexAskMcp(workDir, childEnv, signal, bin);
        if (!mcp.ok) {
          if ('interrupted' in mcp) return 130;
          return fallback(mcp.reason);
        }
        docsServer = mcp.docsServer;
        command = askCommand({ client: 'codex', question, instructions: safeInstructions, workDir, codexConfig: mcp.config, docsServer });
      } else {
        command = askCommand({ client: 'claude', question, instructions: safeInstructions, configDir });
      }
      // The last line can flag a conflict that invalidates every earlier quote.
      let reply = '';
      let status: AskStatus | undefined;
      const emit = (chunk: string) => {
        if (signal?.aborted || reply.length > 64 * 1024) return;
        if (!reply) {
          if (status) status.update('Checking sources…');
          else write('Checking sources ...\n');
        }
        reply += chunk;
      };
      const runAbort = new AbortController();
      const forwardAbort = () => runAbort.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      let initAborted = false;
      const stream = client === 'codex'
        ? codexStream(passages, docsServer, emit)
        : claudeStream(passages, emit, () => {
          initAborted = true;
          runAbort.abort();
        });
      let stderr = '';
      if (!opts.status) write(`Asking ${label} ...\n`);
      write(`${askPermissionNotice(client)}\n`);
      status = opts.status?.(`Asking ${label}…`);
      let code: number | null;
      try {
        code = await invoke(bin, command.args, workDir, childEnv, 120_000, stream.write, runAbort.signal, chunk => {
          if (stderr.length < 16 * 1024) stderr += chunk;
        }, command.stdin);
      } finally {
        status?.stop();
        signal?.removeEventListener('abort', forwardAbort);
      }
      if (signal?.aborted) return 130;
      const { valid, initFailure } = stream.finish();
      if (initFailure === 'isolation') {
        return fallback(`${label} did not enforce a Docs-only Ask session. Wizard stopped the session before answering.`);
      }
      if (initFailure === 'docs_mcp') {
        return fallback(`${label} could not connect to the public Docs MCP. Check your connection and try again, or use the public docs below.`);
      }
      if (!initAborted && (code === 130 || code === 143)) return code;
      if (code !== 0 || !valid) return fallback(classifyAskStderr(stderr, client) ?? failure);
      if (reply.length > 64 * 1024) return fallback('The reply was too long to verify. Try a narrower question.');
      if (/\[\[\s*conflicting-sources\s*\]\]/.test(reply) || normalizeQuote(reply).includes(handoffs['conflicting-sources'])) {
        write(`${handoffs['conflicting-sources']}\n`);
        return 1;
      }
      const { parts, answered, withheld } = checkReply(reply, passages, raw => safeText(raw, env.STRADDLE_API_KEY), prefix);
      await writeAnswer(opts, parts, withheld);
      if (answered) return 0;
      if (parts.length) return 1;
      return fallback(withheld ? 'I could not verify the answer against the available sources.' : failure);
    });
  } catch {
    return fallback(failure);
  }
}
