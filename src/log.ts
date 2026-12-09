import { spawn } from 'node:child_process';
import { closeSync, existsSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import stripAnsi from 'strip-ansi';
import type { ClientName } from './clients.ts';
import { findRollout } from './codex.ts';
import { globPattern, openRegular } from './discovery.ts';
import { readObservedEvents, type ObservedEvent } from './events.ts';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';
import { field, parseJson, text } from './json.ts';
import { CONTRACT_FILES } from './programs.ts';
import { SESSION_ID, WIZARD_DIR, loadReceipt, type LoadedReceipt } from './receipt.ts';
import { REVIEW_REPORT } from './review.ts';
import { markdown, tableCells } from './tui.ts';
import type { Prompter } from './ui.ts';

// A tool call's highlighted view, as Northwind's integration log draws it (app/integration-log/code.ts).
interface CodeBlock { code: string; language: string; meta?: string; props: { frame: 'terminal' | 'code' | 'none'; title?: string } }

interface ToolFailure { exitCode?: number }

// One line of the session, from events.jsonl or the client transcript, in time order.
type Entry =
  | { at: string; kind: 'step'; title: string; file: string }
  | { at: string; kind: 'tool'; name: string; input: string; block: CodeBlock | null; failure?: ToolFailure; anchorId?: string }
  | { at: string; kind: 'text'; text: string }
  | { at: string; kind: 'event'; text: string; denied?: boolean; anchorId?: string };
interface Step { title: string; entries: Entry[] }
// A transcript the session named but the page can't show, and why.
interface Unavailable { path: string; problem: string }
interface FailureJump { id: string; kind: 'failed' | 'denied'; exitCode?: number; label: string }
interface RunSummary {
  program: string | null;
  outcome: string;
  stateReason: string | null;
  client: string | null;
  mode: string | null;
  bundle: string | null;
  contractFiles: string[];
  failures: FailureJump[];
}
interface SessionLog { summary: RunSummary; steps: Step[]; unavailable: Unavailable[] }
// Northwind's integration log rules (lib/recorded-session.ts): sk_/pk_/rk_/whsec_ keys, Bearer and Basic credentials,
// `KEY=value` and `"secret": "value"` pairs, JWTs, long base64/hex runs, and home directories as `~`. Order matters:
// Bearer before `Authorization:`. Added here: account and routing numbers, named or standing alone as 8 to 17 digits
// (a table cell, a sentence), where digits inside a timestamp, path, version or id stay; and the Markdown and quoting
// agents put around a named value.
//
// Named values are found by one forward scan (redactNamed), not by regexes that look behind: a label is a keyword
// (`password`, `api key`, `account number`, …) plus the name characters after it, found left to right, so each
// character is read a bounded number of times. After the label come its closer (`"`, `\"`, a backtick, `*`, `**`,
// `_`, `__`), spaces, `:` or `=`, and a closer of the label's emphasis written after the colon (`**API key:** `).
// The value then starts:
// - A quote, `\"` or deeper-escaped quote reads to the same quote at the same escape level (`\"` inside `"…"`, `\\\"`
//   inside `\"…\"`); backticks to the same number of backticks; `*`, `**`, `_`, `__` to the same mark before a space or
//   punctuation. Unclosed, the value runs to the end of its line.
// - Then the word goes on until whitespace: more delimited parts (a quote or backtick followed by a word character
//   and closed on the line), plain characters, and runs of `,` `;` `}` `\` and stray quotes when a word character
//   follows them. So `DB_PASSWORD="a".b'c d'` and `PASSWORD=it's-a-secret` are one value. After a quoted label (JSON,
//   a dict) a run holding a quote, or one followed by `{` or `[`, ends it, so the next field or object stays, and an
//   object or array value is skipped.
// The value is replaced whole, except a single quoted string after a quoted label keeps its quotes. It stays when it
// has fewer than 6 characters between its delimiters, as in Northwind, or is an earlier `[redacted]`. A label holding a
// secret keyword anywhere is a secret label, whatever comes first (`ACCOUNT_TOKEN`, `routing_signature`); only an
// account or routing label without one takes just the 4 to 17 digits after it. A Markdown code fence opener after a
// line break isn't a value: it is the reply's code, read as code. An opener is a line of three or more backticks
// followed only by an info string with no backtick (CommonMark's rule), so ```` ```shell ```` opens a fence while
// ```` ```value``` ```` closed on its own line is a value, on the label's line or the next, LF or CRLF.
const FENCE_OPENER = /`{3,}[^`\r\n]*\r?(?:\n|$)/y;
const PII_KEYWORD = /(?<![A-Za-z])(?:ssn|ein)(?![A-Za-z])|tax[_ -]?id/i;
const SECRET_KEYWORD = /api[_ -]?key|secret|token|password|paykey|signature|authorization|(?<![A-Za-z])(?:ssn|ein)(?![A-Za-z])|tax[_ -]?id/i;
const LABEL = /(account|routing)(?: (?:number|num|no))?[\w-]*|(?:api[_ -]?key|secret|token|password|paykey|signature|authorization)[\w-]*|(?<![A-Za-z])(?:ssn|ein)(?:(?![A-Za-z])[\w-]*)?|tax[_ -]?id[\w-]*/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)[ \t]+/gi;
const STRAY = ',;}\\"\'`';
const isWordChar = (c: string | undefined) => c !== undefined && !/\s/.test(c) && !STRAY.includes(c);

// The delimited part opening at p: where it ends, and its opener's and closer's lengths (closer 0: unclosed, so it runs
// to the end of the line). Null when nothing opens at p.
function delimited(text: string, p: number, emphasis: boolean): { end: number; open: number; close: number } | null {
  let k = 0;
  while (text[p + k] === '\\') k++;
  const q = text[p + k];
  const n = text[p + k + 1] === q ? 2 : 1;
  const kind = q === '"' || q === "'" ? 'quote' : k === 0 && q === '`' ? 'tick' : k === 0 && emphasis && (q === '*' || q === '_') ? 'mark' : null;
  if (!kind || q === undefined) return null;
  const open = kind === 'quote' ? k + 1 : n;
  let run = 0;
  for (let i = p + open; i < text.length && text[i] !== '\n'; i++) {
    const c = text[i];
    if (kind === 'quote') {
      if (c === q && run % (2 * k + 2) === k) return { end: i + 1, open, close: k + 1 };
      run = c === '\\' ? run + 1 : 0;
    } else if (c === q && text.startsWith(q.repeat(n), i) && text[i + n] !== q && (kind === 'tick' || (i > p + open && /^[\s.,;:!?)\]]?$/.test(text[i + n] ?? '')))) {
      return { end: i + n, open, close: n };
    }
  }
  const eol = text.indexOf('\n', p);
  return { end: eol < 0 ? text.length : eol, open, close: 0 };
}

function redactNamed(text: string): string {
  let out = '';
  let copied = 0;
  LABEL.lastIndex = 0;
  for (let m; (m = LABEL.exec(text)); ) {
    let i = m.index + m[0].length;
    let quotedLabel = false;
    let j = i;
    while (text[j] === '\\') j++;
    if (text[j] === '"' || text[j] === "'") { quotedLabel = true; i = j + 1; }
    else if (text[i] === '`') i++;
    else if (text[i] === '*' || text[i] === '_') i += text[i + 1] === text[i] ? 2 : 1;
    // Whitespace around the separator may break the line (pretty-printed JSON, `\r\n` included): only an unclosed value
    // stops at the end of its line.
    while (/\s/.test(text[i] ?? '')) i++;
    if (text[i] !== ':' && text[i] !== '=') continue;
    i++;
    for (j = i; j < i + 3 && '*_`'.includes(text[j] ?? '\n'); j++);
    if (j > i && /\s/.test(text[j] ?? '')) i = j;
    let newLine = false;
    for (; /\s/.test(text[i] ?? ''); i++) newLine ||= text[i] === '\n';
    const start = i;
    FENCE_OPENER.lastIndex = start;
    if (newLine && FENCE_OPENER.test(text)) continue;

    if (m[1] && !SECRET_KEYWORD.test(m[0])) {
      for (j = start; text[j] === '\\'; j++);
      if (text[j] === '"' || text[j] === "'") j++;
      else for (; text[j] === '`' && j < start + 2; j++);
      let d = j;
      while (d < text.length && d - j <= 17 && /\d/.test(text[d]!)) d++;
      if (d - j >= 4 && d - j <= 17 && !/\w/.test(text[d] ?? '')) { out += text.slice(copied, j) + '[redacted]'; copied = d; LABEL.lastIndex = d; }
      continue;
    }

    // After a quoted label an object or array is structure, not a secret: its own fields are labelled if they are.
    if (quotedLabel && (text[start] === '{' || text[start] === '[')) continue;
    const first = delimited(text, start, true);
    i = first ? first.end : start;
    if (!first || first.close) {
      while (i < text.length && !/\s/.test(text[i]!)) {
        const c = text[i]!;
        if (!STRAY.includes(c)) { i++; continue; }
        const part = c !== '\\' && isWordChar(text[i + 1]) ? delimited(text, i, false) : null;
        if (part?.close) { i = part.end; continue; }
        for (j = i; j < text.length && STRAY.includes(text[j]!); j++);
        if (!isWordChar(text[j]) || (quotedLabel && (/["'`]/.test(text.slice(i, j)) || text[j] === '{' || text[j] === '['))) break;
        i = j;
      }
    }
    const end = i;
    const open = first?.open ?? 0;
    const close = first && first.end === end ? first.close : 0;
    const content = text.slice(start + open, end - close);
    // Under an account or routing label a value of 4 or more digits is an account or routing number, so the 4-digit
    // minimum of that rule still applies when the label also holds a secret keyword (`account_secret=4729`), with
    // punctuation after the digits too (`4729.`). A word character after them (`4729a`) isn't a number, as in that rule.
    const numeric = (m[1] !== undefined || PII_KEYWORD.test(m[0])) && /^\d{4,}(?!\w)/.test(content);
    if ((end - start - open - (first?.close ?? 0) < 6 && !numeric) || content === '[redacted]') continue;
    const keepQuotes = quotedLabel && close > 0 && /["']$/.test(text.slice(start, start + open));
    out += text.slice(copied, start) + (keepQuotes ? `${text.slice(start, start + open)}[redacted]${text.slice(end - close, end)}` : '[redacted]');
    copied = end;
    LABEL.lastIndex = end;
  }
  return out + text.slice(copied);
}

function redactAuthSchemes(text: string): string {
  let out = '';
  let copied = 0;
  AUTH_SCHEME.lastIndex = 0;
  for (let m; (m = AUTH_SCHEME.exec(text)); ) {
    const p = m.index + m[0].length;
    if (text.startsWith('[redacted]', p)) continue;
    let k = 0;
    while (text[p + k] === '\\') k++;
    const q = text[p + k];
    if (q === '"' || q === "'" || (k === 0 && q === '`')) {
      const part = delimited(text, p, false);
      const next = part ? text[p + part.open] : undefined;
      if (part && next !== undefined && next !== q && !/\s/.test(next)) {
        const inner = text.slice(p + part.open, part.end - part.close);
        if (inner && inner !== '[redacted]') {
          out += text.slice(copied, p) + `${text.slice(p, p + part.open)}[redacted]${text.slice(part.end - part.close, part.end)}`;
          copied = part.end;
          AUTH_SCHEME.lastIndex = part.end;
        }
      }
      continue;
    }
    let end = p;
    while (end < text.length && !/[\s"'`\\]/.test(text[end]!)) end++;
    if (end > p) {
      out += text.slice(copied, p) + '[redacted]';
      copied = end;
      AUTH_SCHEME.lastIndex = end;
    }
  }
  return out + text.slice(copied);
}

type RedactRule = [RegExp, string | ((match: string) => string)];

const UUID_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_SHA1 = /^[0-9a-f]{40}$/;
// Non-secret Straddle resource IDs stay readable; secret prefixes (`sk_`, `pk_`, `rk_`, `whsec_`, `paykey_`) are excluded.
const SAFE_STRADDLE_ID = /^(?:acc|chg|pay|payout|cus|cust|org|evt|req|rep|lba|fe|fnd|cap|brg|lnk|bnk|rev)_[A-Za-z0-9-]+$/;
const DATE_FRAGMENT = /\d{4}-\d{2}-\d{2}/;
const KEBAB_WORDS = /(?:^|-)[a-z]{2,}(?:-[a-z]{2,}){2,}(?:-|$)/;

function redactLongToken(token: string): string {
  const eq = token.indexOf('=');
  const value = eq > 0 && eq < token.length - 2 ? token.slice(eq + 1) : token;
  if (value.length < 32 || !/\d/.test(value) || !/[A-Za-z]/.test(value)) return token;
  if (UUID_TOKEN.test(value) || GIT_SHA1.test(value) || SAFE_STRADDLE_ID.test(value)) return token;
  if (value.includes('-')) {
    if (DATE_FRAGMENT.test(value) || KEBAB_WORDS.test(value)) return token;
    const mixedCase = /[A-Z]/.test(value) && /[a-z]/.test(value);
    if (!mixedCase && !value.includes('_')) return token;
  }
  return '[redacted]';
}

const SECRETS: RedactRule[] = [
  [/\b([A-Za-z][A-Za-z0-9+.-]{1,31}:\/\/)[^/\s"'`<>\\:]*:[^/\s"'`<>\\@]+@/g, '$1[redacted]@'],
  [/\b(?:sk|pk|rk|whsec)_[A-Za-z0-9_-]{6,}/g, '[redacted]'],
  [/\bpk\d+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]'],
];
const AFTER_NAMED: RedactRule[] = [
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}[A-Za-z]{2,24}(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g, '[redacted]'],
  [/(?<![\w.:/-])\d{3}-\d{2}-\d{4}(?![\w/-])/g, '[redacted]'],
  [/(?<![\w.:/-])\d{2}-\d{7}(?![\w:/-]|[.,]\d)/g, '[redacted]'],
  [/(?<![\w./+-])(?:\+?1[-. \t]?)?(?:\(\d{3}\)[-. \t]?|\d{3}[-. \t])\d{3}[-. \t]\d{4}(?![\w:/-]|[.,]\d)/g, '[redacted]'],
  [/(?<![\w./+-])\+[1-9]\d{9,14}(?![\w:/-]|[.,]\d)/g, '[redacted]'],
  [/(?<![\w./+-])\+[1-9]\d{0,2}(?:[-. \t]\(?\d{1,5}\)?){2,5}(?![\w:/-]|[.,]\d)/g, (m) => { const n = m.replace(/\D/g, '').length; return n >= 10 && n <= 15 ? '[redacted]' : m; }],
  [/(?<![\w.:/-])\d{8,17}(?![\w:/-]|[.,]\d)/g, '[redacted]'],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '[redacted]'],
  [/(?<![\w+=-])[A-Za-z0-9+_=-]{32,}(?![\w+=-])/g, redactLongToken],
  [/\b[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)[^\\/<>:"|?*\x00-\x1f]+/gi, '~'],
  [/\/(?:Users|home)\/[\w.-]+(?=\/|\b)/g, '~'],
];

export function redact(raw: string): string {
  const apply = (s: string, rules: readonly RedactRule[]) => rules.reduce((t, [pattern, to]) => (typeof to === 'string' ? t.replace(pattern, to) : t.replace(pattern, to)), s);
  return apply(redactNamed(redactAuthSchemes(apply(stripAnsi(raw), SECRETS))), AFTER_NAMED);
}

// Long outputs and inputs stop at 2000 characters, always after redaction, so a clip never splits a secret past its rule.
const CLIP = 2000;
const clip = (s: string) => (s.length > CLIP ? `${s.slice(0, CLIP)}\n… ${s.length - CLIP} more characters` : s);

const eventText = (e: ObservedEvent): string | null => {
  switch (e.kind) {
    case 'session-start': return `Session started${e.session ? ` (${e.session})` : ''}`;
    case 'session-end': return `Session ended${e.reason ? ` (${e.reason})` : ''}`;
    case 'edit': return `Edited ${e.path}`;
    case 'edit-denied': return `Blocked an edit before the plan existed: ${e.path}`;
    case 'marker': return `Agent reported ${e.marker.kind}: ${JSON.stringify(e.marker)}`;
    case 'go-live-skipped': return 'You finished without Go Live';
    default: return null;
  }
};

// A tool call's input as the agent wrote it: one `name: value` line per field, multi-line values (commands, patches,
// file contents) with their own line breaks, and a list of words as one command line.
function toolInput(input: unknown): string {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return typeof input === 'string' ? input : JSON.stringify(input ?? {});
  return Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : Array.isArray(v) && v.every((w) => typeof w === 'string') ? v.join(' ') : JSON.stringify(v)}`).join('\n');
}

// Shiki ids for the files the Wizard writes and edits; anything else renders as plain text.
const LANG: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
  json: 'json', md: 'md', css: 'css', html: 'html',
  yaml: 'yaml', yml: 'yaml', toml: 'toml',
  sh: 'bash', py: 'python', rb: 'ruby', go: 'go',
  cs: 'csharp', rs: 'rust', java: 'java', sql: 'sql',
};

// Northwind's block(): Bash shows `$ command` over its output in a terminal frame; Edit's old and new lines become a
// diff in the file's language; Write shows the file; any other call shows its result, as JSON when it reads as JSON.
// A Codex shell call reads as Bash. A call with no recorded result and nothing of its own to show gets no block.
function toolBlock(name: string, input: unknown, result: string): CodeBlock | null {
  const s = (k: string) => text(field(input, k)) ?? '';
  const words = field(input, 'command');
  const command = Array.isArray(words) ? words.join(' ') : s('command');
  const cmdWords = field(input, 'cmd');
  const cmd = Array.isArray(cmdWords) ? cmdWords.join(' ') : s('cmd');
  const shellCommand = name === 'exec_command' ? (cmd || command) : command;
  const target = s('file_path');
  const ext = target.includes('.') ? target.split('.').pop()!.toLowerCase() : '';
  const lang = (Object.hasOwn(LANG, ext) ? LANG[ext] : undefined) ?? 'txt';
  const block: CodeBlock | null =
    name === 'Bash' || ((name === 'shell' || name === 'exec_command') && shellCommand) ? { code: `$ ${shellCommand}\n${result}`, language: 'shellsession', props: { frame: 'terminal' } }
    : name === 'Edit' ? { code: `${s('old_string').replace(/^/gm, '- ')}\n${s('new_string').replace(/^/gm, '+ ')}`, language: 'diff', meta: `lang="${lang}"`, props: { frame: 'code', title: target } }
    : name === 'Write' ? { code: s('content'), language: lang, props: { frame: 'code', title: target } }
    : result ? { code: result, language: /^\s*[[{]/.test(result) ? 'json' : 'txt', props: { frame: 'none' } }
    : null;
  if (!block) return null;
  return { ...block, code: clip(redact(block.code)), props: { ...block.props, ...(block.props.title === undefined ? {} : { title: redact(block.props.title) }) } };
}

// The text of a Claude Code tool_result or a Codex call output, which may wrap it as `{"output": …}`.
function resultText(value: unknown): string {
  if (Array.isArray(value)) return value.map((part) => text(field(part, 'text')) ?? '').join('\n');
  const raw = text(value) ?? (value === undefined ? '' : JSON.stringify(value));
  return text(field(parseJson(raw), 'output')) ?? raw;
}

interface RawToolResult {
  source: 'claude' | 'codex';
  text: string;
  isError?: boolean;
  status?: string;
  rawOutput: unknown;
}

const SHELL_TOOLS = new Set(['Bash', 'shell', 'exec_command', 'shell_command']);
const READ_ONLY_FILE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'read_file', 'list_dir', 'grep_search']);
const EXIT_CODE_HEADER = /^(?:(?:Chunk ID|Wall time|Total output lines|Original token count):[^\n]*\n)*(?:Exit code:?|Process exited with code|Command exited with (?:non-zero )?(?:status(?: code)?|code))\s+(-?\d+)\b/i;
const EXIT_CODE_IN_ERROR = /\b(?:Exit code:?|Process exited with code|Command exited with (?:non-zero )?(?:status(?: code)?|code))\s+(-?\d+)\b/i;

function parseExitCode(pattern: RegExp, output: string): number | null {
  const match = pattern.exec(output);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isInteger(code) ? code : null;
}

function parsedJsonObject(raw: RawToolResult): Record<string, unknown> | null {
  const candidate = raw.rawOutput !== null && typeof raw.rawOutput === 'object' && !Array.isArray(raw.rawOutput)
    ? raw.rawOutput
    : typeof raw.rawOutput === 'string'
      ? parseJson(raw.rawOutput)
      : raw.text.trimStart().startsWith('{')
        ? parseJson(raw.text)
        : null;
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate) ? (candidate as Record<string, unknown>) : null;
}

function detectToolFailure(toolName: string, raw: RawToolResult): ToolFailure | null {
  const parsed = READ_ONLY_FILE_TOOLS.has(toolName) ? null : parsedJsonObject(raw);
  const metaExit = field(field(parsed, 'metadata'), 'exit_code');
  const directExit = field(parsed, 'exit_code');
  const structuredExit = typeof metaExit === 'number' && Number.isInteger(metaExit)
    ? metaExit
    : typeof directExit === 'number' && Number.isInteger(directExit)
      ? directExit
      : null;

  if (structuredExit !== null && structuredExit !== 0) return { exitCode: structuredExit };

  const envelopeFailed = raw.isError === true || raw.status === 'failed' || raw.status === 'error';
  if (envelopeFailed) {
    const exitCode = parseExitCode(EXIT_CODE_HEADER, raw.text.trimStart()) ?? parseExitCode(EXIT_CODE_IN_ERROR, raw.text);
    return exitCode !== null && exitCode !== 0 ? { exitCode } : {};
  }

  if (structuredExit === 0 || READ_ONLY_FILE_TOOLS.has(toolName)) return null;

  if (parsed) {
    if (field(parsed, 'is_error') === true || field(parsed, 'isError') === true) return {};
    const parsedStatus = text(field(parsed, 'status'));
    if (parsedStatus === 'failed' || parsedStatus === 'error') return {};
  }

  const isMcp = toolName.startsWith('mcp__') || toolName.includes('__');
  if (isMcp) {
    const err = parsed ? field(parsed, 'error') : undefined;
    if ((typeof err === 'string' && err.trim().length > 0) || (err !== null && typeof err === 'object')) return {};
    if (/^MCP error\b/i.test(raw.text.trimStart())) return {};
  }

  if (raw.isError === false) return null;

  if (SHELL_TOOLS.has(toolName) || raw.source === 'codex') {
    const headerCode = parseExitCode(EXIT_CODE_HEADER, raw.text.trimStart());
    if (headerCode !== null && headerCode !== 0) return { exitCode: headerCode };
  }

  return null;
}

// Claude Code transcripts and Codex rollouts: assistant text and tool calls, timestamped, each call with the result
// recorded for it (paired by id, so a resumed session appending to the same file keeps its pairs).
function transcriptEntries(content: string): Entry[] {
  const rows = content.split('\n').map(parseJson);
  const results = new Map<string, RawToolResult>();
  for (const row of rows) {
    const payload = field(row, 'payload');
    const call = text(field(payload, 'call_id'));
    if (call && (text(field(payload, 'type')) ?? '').endsWith('_output')) {
      const rawOutput = field(payload, 'output');
      const isErrorField = field(payload, 'is_error') ?? field(payload, 'isError');
      results.set(call, {
        source: 'codex',
        text: resultText(rawOutput),
        isError: typeof isErrorField === 'boolean' ? isErrorField : undefined,
        status: text(field(payload, 'status')),
        rawOutput,
      });
    }
    const content = field(field(row, 'message'), 'content');
    if (field(row, 'type') === 'user' && Array.isArray(content)) {
      for (const block of content) {
        if (field(block, 'type') !== 'tool_result') continue;
        const id = text(field(block, 'tool_use_id'));
        if (!id) continue;
        const rawOutput = field(block, 'content');
        const isErrorField = field(block, 'is_error') ?? field(block, 'isError');
        results.set(id, {
          source: 'claude',
          text: resultText(rawOutput),
          isError: typeof isErrorField === 'boolean' ? isErrorField : undefined,
          rawOutput,
        });
      }
    }
  }
  return rows.flatMap((entry): Entry[] => {
    const at = text(field(entry, 'timestamp'));
    if (!at) return [];
    if (field(entry, 'type') === 'response_item') {
      const payload = field(entry, 'payload');
      const type = text(field(payload, 'type')) ?? '';
      if (type.endsWith('_call')) {
        const args = text(field(payload, 'arguments'));
        const input = args === undefined ? field(payload, 'input') : parseJson(args) ?? args;
        const name = text(field(payload, 'name')) ?? type;
        const callId = text(field(payload, 'call_id'));
        const res = callId ? results.get(callId) : undefined;
        const failure = res ? detectToolFailure(name, res) : null;
        return [{ at, kind: 'tool', name, input: toolInput(input), block: toolBlock(name, input, res?.text ?? ''), ...(failure ? { failure } : {}) }];
      }
      const content = field(payload, 'content');
      if (type !== 'message' || field(payload, 'role') !== 'assistant' || !Array.isArray(content)) return [];
      return content.flatMap((c): Entry[] => (field(c, 'type') === 'output_text' ? [{ at, kind: 'text', text: text(field(c, 'text')) ?? '' }] : []));
    }
    const content = field(field(entry, 'message'), 'content');
    if (field(entry, 'type') !== 'assistant' || !Array.isArray(content)) return [];
    return content.flatMap((block): Entry[] => {
      const type = field(block, 'type');
      if (type === 'text') return [{ at, kind: 'text', text: text(field(block, 'text')) ?? '' }];
      if (type !== 'tool_use') return [];
      const name = text(field(block, 'name')) ?? 'tool';
      const input = field(block, 'input');
      const id = text(field(block, 'id'));
      const res = id ? results.get(id) : undefined;
      const failure = res ? detectToolFailure(name, res) : null;
      return [{ at, kind: 'tool', name, input: toolInput(input), block: toolBlock(name, input, res?.text ?? ''), ...(failure ? { failure } : {}) }];
    });
  });
}

// The transcript path comes from events.jsonl in the repository, so it is read the way discovery reads repository
// files: a regular file only, never through a symlink, without blocking on a FIFO, and only up to a size bound. A
// directory, device or FIFO there leaves the page showing the recorded events.
const TRANSCRIPT_LIMIT = 256 * 2 ** 20;
function readTranscript(path: string): { text: string } | Unavailable {
  const file = openRegular(path);
  if (!file) return { path, problem: existsSync(path) ? "isn't a regular file I can read" : 'is missing (moved or deleted)' };
  try {
    if (file.size > TRANSCRIPT_LIMIT) return { path, problem: `is over ${TRANSCRIPT_LIMIT / 2 ** 20} MB` };
    const buf = Buffer.allocUnsafe(file.size);
    let n = 0;
    for (let r = 1; n < file.size && r > 0; n += r) r = readSync(file.fd, buf, n, file.size - n, n);
    return { text: buf.toString('utf8', 0, n) };
  } finally {
    closeSync(file.fd);
  }
}

function safeRealpath(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isBoundClaudeTranscriptPath(path: string, sessionId: string, repo: string, inferred: boolean): boolean {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..')) return false;
  const file = basename(path);
  if (file !== `${sessionId}.jsonl` && !file.endsWith(`-${sessionId}.jsonl`)) return false;
  const claudeProjects = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), '.claude'), 'projects');
  const resolvedPath = resolve(path);
  const resolvedRepo = resolve(repo);
  const realRepo = safeRealpath(resolvedRepo);
  const realParent = safeRealpath(dirname(resolvedPath));
  const realProjects = safeRealpath(claudeProjects);
  if (inferred) {
    return file === `${sessionId}.jsonl` && realProjects !== null && realParent !== null && realRepo !== null
      && isInsideDir(realProjects, realParent) && !isInsideDir(realRepo, realParent);
  }
  const inClaudeProjects = isInsideDir(resolve(claudeProjects), resolvedPath)
    || (realProjects !== null && realParent !== null && isInsideDir(realProjects, realParent));
  if (inClaudeProjects) return true;
  const inRepo = isInsideDir(resolvedRepo, resolvedPath)
    || (realRepo !== null && realParent !== null && isInsideDir(realRepo, realParent));
  return !inRepo;
}

type RunWindow = { start: number; end: number };

function transcriptBindingProblem(content: string, sessionId: string, repo: string, client: 'claude' | 'codex', window?: RunWindow): string | null {
  const realRepo = safeRealpath(resolve(repo));
  let verified = false;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJson(line);
    if (client === 'codex') {
      if (field(row, 'type') !== 'session_meta') continue;
      const payload = field(row, 'payload');
      const id = text(field(payload, 'id'));
      if (id && id !== sessionId) return 'belongs to a different session';
      const cwd = text(field(payload, 'cwd'));
      if (cwd && realRepo) {
        const realCwd = safeRealpath(cwd);
        if (realCwd !== realRepo) return 'belongs to a different repository';
      }
      continue;
    }
    const rowSession = text(field(row, 'sessionId'));
    if (rowSession && rowSession !== sessionId) return 'belongs to a different session';
    const rowCwd = text(field(row, 'cwd'));
    if (rowCwd && realRepo) {
      const realCwd = safeRealpath(rowCwd);
      if (realCwd !== realRepo) return 'belongs to a different repository';
    }
    if (window) {
      const stamp = text(field(row, 'timestamp'));
      if (stamp) {
        const time = Date.parse(stamp);
        if (!(time >= window.start && time <= window.end)) return 'falls outside the recorded session run';
        if (rowSession === sessionId && rowCwd && isAbsolute(rowCwd) && realRepo) verified = true;
      }
    }
  }
  return window && !verified ? "isn't bound to a recorded session run" : null;
}

function resolveBoundTranscripts(repo: string, events: readonly ObservedEvent[], loaded: LoadedReceipt): ({ text: string } | Unavailable)[] {
  const recordedSessions = new Map<string, Set<ClientName>>();
  const claudeWindows: RunWindow[] = [];
  if (loaded.kind === 'found') {
    for (const session of loaded.receipt.sessions) {
      if (session.client === 'claude' && typeof session.startedAt === 'string'
        && (session.endedAt === null || typeof session.endedAt === 'string')) {
        claudeWindows.push({ start: Date.parse(session.startedAt), end: session.endedAt === null ? Date.now() : Date.parse(session.endedAt) });
      }
      if (session.sessionId && SESSION_ID.test(session.sessionId)) {
        let clients = recordedSessions.get(session.sessionId);
        if (!clients) { clients = new Set(); recordedSessions.set(session.sessionId, clients); }
        clients.add(session.client);
      }
    }
  }
  const results: ({ text: string } | Unavailable)[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'session-start') continue;
    if (!e.transcript && !e.session) continue;
    const key = `${e.session ?? ''}\0${e.transcript ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const clients = e.session ? recordedSessions.get(e.session) : undefined;
    // /clear rotates the hook's ID; the receipt retains only the last one. For earlier IDs,
    // corroborate the event against the client-owned transcript, not just the event clock.
    const at = !clients && e.transcript ? Date.parse(e.at) : NaN;
    const window = Number.isFinite(at) ? claudeWindows.find(({ start, end }) => at >= start && at <= end) : undefined;
    if (!e.session || !SESSION_ID.test(e.session) || (!clients && !window)) {
      results.push({ path: e.transcript ?? `session ${e.session ?? '(unknown)'}`, problem: "isn't bound to a recorded session run" });
      continue;
    }
    if (e.transcript) {
      if (clients && !clients.has('claude')) {
        results.push({ path: e.transcript, problem: "isn't bound to a recorded Claude Code session" });
        continue;
      }
      if (!isBoundClaudeTranscriptPath(e.transcript, e.session, repo, !!window)) {
        results.push({ path: e.transcript, problem: "isn't a valid transcript path for the recorded session" });
        continue;
      }
      const read = readTranscript(e.transcript);
      if ('text' in read) {
        const mismatch = transcriptBindingProblem(read.text, e.session, repo, 'claude', window);
        results.push(mismatch ? { path: e.transcript, problem: mismatch } : read);
      } else {
        results.push(read);
      }
      continue;
    }
    if (!clients?.has('codex')) continue;
    const rollout = findRollout(process.env, repo, 0, e.session);
    if (!rollout) {
      results.push({ path: `the Codex rollout for session ${e.session}`, problem: 'is missing (moved or deleted)' });
      continue;
    }
    const read = readTranscript(rollout);
    if ('text' in read) {
      const mismatch = transcriptBindingProblem(read.text, e.session, repo, 'codex');
      results.push(mismatch ? { path: rollout, problem: mismatch } : read);
    } else {
      results.push(read);
    }
  }
  return results;
}

const SUMMARY_CONTRACT_FILES: readonly string[] = [...CONTRACT_FILES, REVIEW_REPORT];

const formatToolName = (name: string) => name.replace(/^mcp__plugin_[^_]+_/, '').replace(/^mcp__/, '').replace('__', ' ');

function existingContractFiles(repo: string, exclude: readonly string[]): string[] {
  const matchers = exclude.map((glob) => new RegExp(globPattern(glob)));
  const found: string[] = [];
  for (const name of SUMMARY_CONTRACT_FILES) {
    if (matchers.some((re) => re.test(name))) continue;
    const file = openRegular(join(repo, name));
    if (!file) continue;
    closeSync(file.fd);
    found.push(name);
  }
  return found;
}

function buildRunSummary(repo: string, loaded: LoadedReceipt, steps: readonly Step[]): RunSummary {
  const failures: FailureJump[] = [];
  let failureIndex = 0;
  for (const step of steps) {
    for (const entry of step.entries) {
      if (entry.kind === 'tool' && entry.failure) {
        const id = `failure-${++failureIndex}`;
        entry.anchorId = id;
        const displayName = formatToolName(entry.name);
        const detail = entry.block?.props.frame === 'terminal'
          ? entry.block.code.split('\n')[0]!
          : entry.block?.props.title || entry.input;
        const label = detail.trim() ? `${displayName}: ${detail}` : displayName;
        failures.push({ id, kind: 'failed', exitCode: entry.failure.exitCode, label });
      } else if (entry.kind === 'event' && entry.denied) {
        const id = `failure-${++failureIndex}`;
        entry.anchorId = id;
        failures.push({ id, kind: 'denied', label: entry.text });
      }
    }
  }
  if (loaded.kind === 'found') {
    const { receipt } = loaded;
    const client = receipt.client ?? ([...new Set(receipt.sessions.map((s) => s.client))].join(', ') || null);
    return {
      program: receipt.program,
      outcome: receipt.state,
      stateReason: receipt.stateReason.trim() || null,
      client,
      mode: receipt.mode,
      bundle: receipt.bundle ? `${receipt.bundle.pluginVersion} (${receipt.bundle.kind})` : null,
      contractFiles: existingContractFiles(repo, receipt.exclude),
      failures,
    };
  }
  return {
    program: null,
    outcome: loaded.kind === 'invalid' ? 'invalid receipt' : 'no receipt',
    stateReason: loaded.kind === 'invalid' ? loaded.reason : null,
    client: null,
    mode: null,
    bundle: null,
    contractFiles: existingContractFiles(repo, []),
    failures,
  };
}

// Null when the Wizard recorded no session here.
function sessionLog(repo: string): SessionLog | null {
  const { events } = readObservedEvents(join(repo, WIZARD_DIR, 'events.jsonl'));
  if (!events.length) return null;
  const loaded = loadReceipt(repo);
  const transcripts = resolveBoundTranscripts(repo, events, loaded);
  const entries: Entry[] = [
    ...events.flatMap((e): Entry[] => {
      if (e.kind === 'step-entered') return [{ at: e.at, kind: 'step', title: `${e.skill} · ${e.step}`, file: `/skills/${e.skill}/steps/${e.step}.md` }];
      const line = eventText(e);
      return line ? [{ at: e.at, kind: 'event', text: line, ...(e.kind === 'edit-denied' ? { denied: true } : {}) }] : [];
    }),
    ...transcripts.flatMap((t) => ('text' in t ? transcriptEntries(t.text) : [])),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const steps: Step[] = [{ title: 'Session start', entries: [] }];
  for (const e of entries) {
    if (e.kind !== 'step') { steps.at(-1)!.entries.push(e); continue; }
    // The step is entered once its file has been read, so the tool call that read it opens the step.
    const last = steps.at(-1)!.entries.at(-1);
    const opener = last?.kind === 'tool' && last.input.includes(e.file) ? steps.at(-1)!.entries.pop()! : null;
    steps.push({ title: e.title, entries: opener ? [opener] : [] });
  }
  const keptSteps = steps.filter((s, i) => i > 0 || s.entries.length);
  const summary = buildRunSummary(repo, loaded, keptSteps);
  return { summary, steps: keptSteps, unavailable: transcripts.flatMap((t) => ('problem' in t ? [t] : [])) };
}
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Redaction first, then HTML escaping, for every recorded string the page shows.
const clean = (s: string) => escape(redact(s));

// An agent reply after redaction, split at its fenced code and its pipe tables. Prose goes through the Wizard's own
// terminal Markdown renderer (headings, lists, bold, code), so it reads like the report screens; each fence is
// highlighted like tool output, in the language its opening line names; each table is drawn as the terminal draws it.
type ReplyPart = { prose: string } | { table: string[] } | { block: CodeBlock };
function replyParts(raw: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  const lines = redact(raw).split('\n');
  let prose: string[] = [];
  const flush = () => {
    if (prose.join('').trim()) parts.push({ prose: prose.join('\n') });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,})\s*([\w+#.-]*)[^`]*$/.exec(lines[i]!);
    if (/^\s*\|/.test(lines[i]!)) {
      flush();
      const table: string[] = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]!); i++) table.push(lines[i]!);
      parts.push({ table });
      i--;
    } else if (fence) {
      flush();
      const closeFence = new RegExp(`^\\s*\`{${fence[1]!.length},}\\s*$`);
      const code: string[] = [];
      for (i++; i < lines.length && !closeFence.test(lines[i]!); i++) code.push(lines[i]!);
      parts.push({ block: { code: code.join('\n'), language: fence[2] || 'txt', props: { frame: 'none' } } });
    } else {
      prose.push(lines[i]!);
    }
  }
  flush();
  return parts;
}

// The terminal renderer's Markdown, escaped, with its color codes as nested spans: each code opens a span and each
// reset closes the innermost, so a bold header holding inline code closes cleanly.
const MARKDOWN_COLUMNS = 96;
function terminalHtml(md: string): string {
  let open = 0;
  const html = escape(markdown({ width: MARKDOWN_COLUMNS, color: true }, md)).replace(/\x1b\[([\d;]*)m/g, (_, sgr: string) => {
    if (sgr !== '0' && sgr !== '') { open++; return `<span class="t${sgr.replace(';', '-')}">`; }
    if (!open) return '';
    open--;
    return '</span>';
  });
  return html + '</span>'.repeat(open);
}

// A reply's table: the terminal's box drawing for the eye, hidden from screen readers, beside the same cells as a real
// table for them. Inline backticks and bold markers come off the cells there.
function tableHtml(lines: readonly string[]): string {
  const [head = [], ...body] = lines.flatMap((l) => [tableCells(l) ?? []]).filter((cells) => cells.length);
  const cell = (tag: 'th' | 'td', c: string) => `<${tag}${tag === 'th' ? ' scope="col"' : ''}>${escape(c.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1'))}</${tag}>`;
  // A table box grows to its content whatever its width, so the clipping goes on a wrapper.
  return `<div class="md" tabindex="0"><pre aria-hidden="true">${terminalHtml(lines.join('\n'))}</pre><div class="visually-hidden"><table><thead><tr>${head.map((c) => cell('th', c)).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => cell('td', c)).join('')}</tr>`).join('')}</tbody></table></div></div>`;
}

const failureBadgeText = (kind: 'failed' | 'denied', exitCode?: number): string =>
  kind === 'denied' ? 'DENIED' : exitCode !== undefined ? `FAILED (exit ${exitCode})` : 'FAILED';
const failureBadgeHtml = (kind: 'failed' | 'denied', exitCode?: number): string =>
  `<span class="badge ${kind === 'denied' ? 'denied' : 'fail'}">${escape(failureBadgeText(kind, exitCode))}</span>`;
const summaryLabel = (raw: string, max = 96): string => {
  const singleLine = redact(raw).replace(/\s+/g, ' ').trim();
  return escape(singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine);
};
function renderRunSummary(summary: RunSummary): string {
  const outcome = summary.stateReason
    ? `${clean(summary.outcome)} <span class="summary-reason">(${clean(summary.stateReason)})</span>`
    : clean(summary.outcome);
  const client = summary.client
    ? clean(summary.mode ? `${summary.client} (${summary.mode})` : summary.client)
    : 'Not recorded';
  const contracts = summary.contractFiles.length
    ? `<span class="contract-list">${summary.contractFiles.map((f) => `<code class="contract-file">${clean(f)}</code>`).join(' ')}</span>`
    : 'None';
  const failures = summary.failures.length
    ? `<span>${summary.failures.length} ${summary.failures.length === 1 ? 'failure' : 'failures'}</span><ul class="failure-jumps">${summary.failures.map((f) => `<li><a class="jump-link" href="#${escape(f.id)}">${failureBadgeHtml(f.kind, f.exitCode)} <span>${summaryLabel(f.label)}</span></a></li>`).join('')}</ul>`
    : '<span class="badge ok">0 failures</span>';
  return `<header class="run-summary" aria-label="Run summary"><dl class="summary-grid"><div><dt>Program</dt><dd>${summary.program ? clean(summary.program) : 'Not recorded'}</dd></div><div><dt>Outcome</dt><dd>${outcome}</dd></div><div><dt>Client</dt><dd>${client}</dd></div><div><dt>Bundle</dt><dd>${summary.bundle ? clean(summary.bundle) : 'Not recorded'}</dd></div><div class="summary-wide"><dt>Contract files</dt><dd>${contracts}</dd></div><div class="summary-wide"><dt>Failures</dt><dd>${failures}</dd></div></dl></header>`;
}
const row = (at: string, who: string, body: string, kind = '', id?: string) =>
  `<div class="row${kind}"${id ? ` id="${escape(id)}"` : ''}><span class="at">${clean(at)}</span><span class="who">${who}</span>${body}</div>`;

// Highlights every tool block with Expressive Code and Shiki's Ayu Mirage. Imported here, not at the top: every Wizard
// command loads this module, and only `wizard log` should pay for the highlighter. Everything comes from installed
// packages; the page carries its HTML, CSS and copy-button script inline.
const plainBlock = (b: CodeBlock): string => `<pre class="code-fallback"><code>${escape(b.code)}</code></pre>`;

async function highlight(blocks: readonly CodeBlock[]): Promise<{ html: string[]; styles: string; script: string }> {
  if (!blocks.length) return { html: [], styles: '', script: '' };
  try {
    const { ExpressiveCode, loadShikiTheme } = await import('expressive-code');
    const { toHtml } = await import('expressive-code/hast');
    const ec = new ExpressiveCode({
      themes: [await loadShikiTheme('ayu-mirage')],
      frames: { extractFileNameFromCode: false },
      defaultProps: { wrap: true },
      styleOverrides: { codeFontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', uiFontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', codeFontSize: '0.8rem', uiFontSize: '0.8rem' },
      logger: { warn: () => {}, error: () => {} },
    });
    const done = await Promise.all(blocks.map(async (b) => {
      try {
        const rendered = await ec.render(b);
        return { html: toHtml(rendered.renderedGroupAst), styles: [...rendered.styles] };
      } catch {
        return { html: plainBlock(b), styles: [] };
      }
    }));
    const styles = new Set([await ec.getBaseStyles(), await ec.getThemeStyles(), ...done.flatMap((d) => d.styles)]);
    return { html: done.map((d) => d.html), styles: [...styles].join(''), script: (await ec.getJsModules()).join('\n') };
  } catch {
    return { html: blocks.map(plainBlock), styles: '', script: '' };
  }
}

async function renderLog(log: SessionLog, repo: string): Promise<string> {
  const entries = log.steps.flatMap((s) => s.entries);
  const replies = new Map(entries.flatMap((e) => (e.kind === 'text' ? [[e, replyParts(e.text)] as const] : [])));
  const blocks = [
    ...entries.flatMap((e) => (e.kind === 'tool' && e.block ? [e.block] : [])),
    ...[...replies.values()].flat().flatMap((p) => ('block' in p ? [p.block] : [])),
  ];
  const code = await highlight(blocks);
  const highlighted = new Map(blocks.map((b, i) => [b, code.html[i]!]));
  const missing = log.unavailable.map((t) => `<p class="warn">The client transcript ${t.problem}: ${clean(t.path)}. Showing the Wizard's events only.</p>`);
  const steps = log.steps.map((s) => {
    const rows = s.entries.map((e) => {
      // Like Northwind's rows, a call reads as one line (the command, the file, or the call's fields) and opens to its
      // highlighted output. Frame `none` keeps the fields above, since the block holds only the result. An MCP tool
      // reads as Northwind names it: mcp__plugin_straddle_straddle-api__execute-request is straddle-api execute-request.
      if (e.kind === 'tool') {
        const summary = !e.block ? '' : e.block.props.frame === 'terminal' ? e.block.code.split('\n')[0]! : e.block.props.title || 'result';
        const fields = e.block && e.block.props.frame !== 'none' ? '' : `<pre class="fields">${escape(clip(redact(e.input)))}</pre>`;
        const name = formatToolName(e.name);
        const badge = e.failure ? failureBadgeHtml('failed', e.failure.exitCode) : '';
        const details = e.block
          ? `<details><summary>${badge}${badge && summary ? ' ' : ''}${escape(summary)}</summary>${highlighted.get(e.block)}</details>`
          : '';
        const statusLine = !e.block && badge ? `<p class="failure-status">${badge}</p>` : '';
        return row(e.at, clean(name), `<div class="body">${statusLine}${fields}${details}</div>`, e.failure ? ' tool is-failed' : ' tool', e.anchorId);
      }
      // A reply's prose and tables keep the terminal's 96 columns, so they scroll sideways on a narrow screen and take
      // keyboard focus for that.
      if (e.kind === 'text') {
        const parts = replies.get(e)!.map((p) => ('block' in p ? highlighted.get(p.block)! : 'table' in p ? tableHtml(p.table) : `<pre class="md" tabindex="0">${terminalHtml(p.prose)}</pre>`));
        return row(e.at, 'agent', `<div class="body">${parts.join('')}</div>`);
      }
      if (e.kind === 'event' && e.denied) {
        return row(e.at, 'wizard', `<div class="body">${failureBadgeHtml('denied')} ${clean(e.text)}</div>`, ' wizard is-denied', e.anchorId);
      }
      return row(e.at, 'wizard', `<div class="body">${clean(e.kind === 'event' ? e.text : e.title)}</div>`, ' wizard');
    });
    return `<section><h2>${clean(s.title)}</h2>${rows.join('')}</section>`;
  });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Straddle Wizard session log</title>
<style>
:root{color-scheme:dark;--bg:#1f2430;--panel:#232834;--fg:#cbccc6;--muted:#8a94a6;--line:#33415e;--accent:#5ccfe6;--heading:#ffcc66}
*{box-sizing:border-box}
body{font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);color:var(--fg);margin:0 auto;padding:2rem 1.5rem;max-width:84rem}
::selection{background:#34455a}
h1{font-size:1.5rem;margin:0 0 .5rem;color:var(--fg);overflow-wrap:anywhere}
h2{color:var(--heading);font-size:1.1rem;margin:2rem 0 .5rem;overflow-wrap:anywhere}
p{max-width:75ch;margin:0 0 .75rem;overflow-wrap:anywhere}
.row{display:grid;grid-template-columns:24ch 16ch minmax(0,1fr);gap:0 1rem;padding:.5rem 0;border-top:1px solid var(--line)}
.at{color:var(--muted);font-variant-numeric:tabular-nums}
.who{color:var(--fg);min-width:0;overflow-wrap:anywhere}
.tool .who{color:var(--accent)}
.wizard .body{color:var(--muted)}
.body{margin:0;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
.fields{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
.body .expressive-code,.body .code-fallback{margin-top:.5rem;white-space:normal}
.code-fallback{background:var(--panel);border:1px solid var(--line);padding:.75rem 1rem;overflow-x:auto;white-space:pre}
summary{cursor:pointer;white-space:pre-wrap;overflow-wrap:anywhere}
summary:focus-visible,.md:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.md{white-space:pre;overflow-x:auto;overflow-wrap:normal;padding-bottom:.25rem}
.md pre{margin:0;font:inherit}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap}
.t1{font-weight:bold}.t2{color:var(--muted)}.t36{color:var(--accent)}.t1-36{color:var(--heading);font-weight:bold}.t32{color:#bae67e}.t33{color:var(--heading)}.t31{color:#f28779}
.warn{color:#f28779}
.badge{display:inline-block;font-size:.75rem;font-weight:700;line-height:1.2;padding:.1rem .4rem;border-radius:.25rem;vertical-align:baseline;margin-right:.35rem;letter-spacing:.02em}
.badge.fail{background:#4a2328;color:#ffb4a8;border:1px solid #f28779}
.badge.denied{background:#42331c;color:#ffd580;border:1px solid #ffcc66}
.badge.ok{background:#20352a;color:#bae67e;border:1px solid #7fb069}
.failure-status{margin:0 0 .25rem}
.row.is-failed{background:rgba(242,135,121,.06);border-top-color:#6b353c}
.row.is-denied{background:rgba(255,204,102,.06);border-top-color:#6b5530}
.row:target{outline:2px solid var(--accent);outline-offset:-2px}
.run-summary{background:var(--panel);border:1px solid var(--line);border-radius:.35rem;padding:.85rem 1rem;margin:1rem 0 1.25rem}
.summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:.65rem 1.25rem;margin:0}
.summary-grid>div{min-width:0}
.summary-wide{grid-column:1/-1;border-top:1px solid var(--line);padding-top:.65rem}
.summary-grid dt{color:var(--muted);font-size:.75rem;text-transform:uppercase;letter-spacing:.04em;margin:0 0 .15rem}
.summary-grid dd{margin:0;color:var(--fg);overflow-wrap:anywhere}
.summary-reason{color:var(--muted)}
.contract-list{display:flex;flex-wrap:wrap;gap:.35rem}
.contract-file{background:var(--bg);border:1px solid var(--line);border-radius:.2rem;padding:.05rem .35rem;font-size:.82rem}
.failure-jumps{list-style:none;margin:.35rem 0 0;padding:0;display:flex;flex-direction:column;gap:.3rem}
.jump-link{color:var(--accent);text-decoration:none;display:inline-flex;flex-wrap:wrap;align-items:baseline;gap:.2rem}
.jump-link:hover,.jump-link:focus-visible{text-decoration:underline;outline-offset:2px}
@media (max-width:640px){body{padding:1rem}h1{font-size:1.2rem}.row{display:flex;flex-wrap:wrap;gap:0 1rem}.row .body{flex:0 0 100%;margin-top:.25rem}}
.md{line-height:1.2}
</style>
<style>${code.styles}</style>
<style>
@media print{
:root,.expressive-code{color-scheme:light;--bg:#ffffff;--panel:#f8f9fb;--fg:#111111;--muted:#475569;--line:#cbd5e1;--accent:#0b5cab;--heading:#1f2430;--ec-codeBg:#f8f9fb;--ec-codeFg:#111111;--ec-brdCol:#cbd5e1;--ec-gtrFg:#475569;--ec-gtrBrdCol:#cbd5e1;--ec-frm-edBg:#f8f9fb;--ec-frm-edTabBarBg:#f1f5f9;--ec-frm-edTabBarBrdCol:#cbd5e1;--ec-frm-edTabBarBrdBtmCol:#cbd5e1;--ec-frm-edActTabBg:#ffffff;--ec-frm-edActTabFg:#111111;--ec-frm-edActTabBrdCol:#cbd5e1;--ec-frm-trmBg:#f8f9fb;--ec-frm-trmTtbBg:#f1f5f9;--ec-frm-trmTtbFg:#111111;--ec-frm-trmTtbBrdBtmCol:#cbd5e1;--ec-frm-frameBoxShdCssVal:none;--ec-tm-insBg:#dcfce7;--ec-tm-delBg:#fee2e2;--ec-tm-insDiffIndCol:#166534;--ec-tm-delDiffIndCol:#991b1b}
html,body{background:#ffffff;color:#111111;max-width:none;padding:0;margin:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
h1,h2,.who,.summary-grid dd{color:#111111}
h2{border-bottom:1px solid #cbd5e1;padding-bottom:.2rem;break-after:avoid;page-break-after:avoid}
.tool .who,.jump-link{color:#0b5cab}
.at,.wizard .body,.summary-grid dt,.summary-reason,.t2{color:#475569}
.t36{color:#0b5cab}.t1-36{color:#111111;font-weight:bold}.t32{color:#166534}.t33{color:#854d0e}.t31,.warn{color:#991b1b}
.run-summary{background:#fdfdfd;color:#111111;border:1px solid #cbd5e1;break-inside:avoid;page-break-inside:avoid}
.contract-file{background:#f1f5f9;color:#111111;border-color:#cbd5e1}
.jump-link{text-decoration:underline}
.badge.fail{background:#fee2e2;color:#991b1b;border-color:#dc2626}
.badge.denied{background:#fef3c7;color:#92400e;border-color:#d97706}
.badge.ok{background:#dcfce7;color:#166534;border-color:#16a34a}
.row{border-top-color:#cbd5e1}
.row.is-failed{background:#fff5f5;border-top-color:#dc2626}
.row.is-denied{background:#fffbeb;border-top-color:#d97706}
.row:target{outline:none}
.md,.md pre,.fields,.code-fallback,pre,code{white-space:pre-wrap;overflow:visible;overflow-wrap:anywhere}
.code-fallback{background:#f8f9fb;color:#111111;border:1px solid #cbd5e1}
.expressive-code,.expressive-code .frame,.expressive-code pre,.expressive-code code,.expressive-code .header,.expressive-code .title{background:#f8f9fb!important;color:#111111!important;border-color:#cbd5e1!important;box-shadow:none!important}
.expressive-code .header{background:#f1f5f9!important}
.expressive-code pre,.expressive-code code,.expressive-code .ec-line,.expressive-code .ec-line .code{white-space:pre-wrap!important;overflow:visible!important;overflow-wrap:anywhere!important}
.expressive-code pre code span{color:#111111!important}
.expressive-code .ec-line.ins{background:#dcfce7!important}
.expressive-code .ec-line.del{background:#fee2e2!important}
.expressive-code .copy{display:none!important}
}
</style>
<script type="module">${code.script}</script>
<main><h1>Straddle Wizard session log</h1><p>${clean(repo)}. Built on this machine from ${WIZARD_DIR}/events.jsonl and your agent's transcript; nothing was uploaded.</p>
${renderRunSummary(log.summary)}
${missing.join('\n')}
${steps.join('\n')}
</main>
</html>
`;
}

// Writes the viewer next to the run record and returns its path, or null when no session was recorded. The page holds
// the session's commands and replies, so it goes to a fresh owner-only file renamed into place: a symlink or a looser
// file already at the path is replaced, never followed or reused.
export async function writeLog(repo: string): Promise<string | null> {
  const log = sessionLog(repo);
  if (!log) return null;
  const html = await renderLog(log, repo);
  const path = join(repo, WIZARD_DIR, 'session-log.html');
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, html, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
  return path;
}

// The page's path is data on every platform: `open` and xdg-open take it as an argument, and on Windows PowerShell's
// Invoke-Item reads it from the environment as a literal path, so no cmd or PowerShell parsing sees `&`, `%` or quotes.
export function openFile(path: string): void {
  const env = safeSubprocessEnv(process.env);
  const command = process.platform === 'win32' ? 'powershell.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const bin = resolveExecutable(command, env);
  if (!bin) return;
  const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:STRADDLE_WIZARD_LOG'] : [path];
  if (process.platform === 'win32') env.STRADDLE_WIZARD_LOG = path;
  spawn(bin, args, { stdio: 'ignore', detached: true, env, windowsHide: true }).on('error', () => {}).unref();
}

// End of a session in a terminal: offers the log when the session recorded anything. Only the event count decides;
// the transcripts are read once the developer says yes.
export async function offerLog(io: Prompter, repo: string, open: (path: string) => void = openFile): Promise<void> {
  if (!readObservedEvents(join(repo, WIZARD_DIR, 'events.jsonl')).events.length) return;
  const answer = await io.ask('Open the session log? [Y/n] ');
  if (answer === null || !['', 'y', 'yes'].includes(answer.toLowerCase())) return;
  const path = await writeLog(repo);
  if (!path) return;
  open(path);
  io.say(`Opened ${path}`);
}
