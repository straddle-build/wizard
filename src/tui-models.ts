import type { StraddleCapability, StraddleUsage } from './discovery.ts';
import type { Choices } from './receipt.ts';
import { sanitizeOneLine } from './tui.ts';

// Pure zero-'tui' models, constants, lexers, and diff parsers safe on Node 22.18+ and --plain runs.

export const SHELL_TABS = ['Home', 'Workspace', 'Investigate', 'Setup'] as const;
export type ShellTab = (typeof SHELL_TABS)[number];

export const INSPECTOR_INLINE_MIN_COLUMNS = 96;
export const SECRET_MASK = '••••••••';

// =========================================================================
// 1. ENTITY TOPOLOGY MODEL (grounded strictly in src/discovery.ts)
// =========================================================================

export type IntegrationModel = Choices['integrationType'] | 'saas';
export type ProductSelection = Choices['products'];

export type ChainNodeState = 'detected' | 'proposed' | 'neutral' | 'planned';

export interface ChainNode {
  readonly id: 'account' | 'customer' | 'paykey' | 'charge' | 'payout' | 'funding' | 'webhook';
  readonly step: string;
  readonly title: string;
  readonly sub: string;
  readonly state: ChainNodeState;
  readonly stateNote: string;
  readonly api: string;
  readonly states: string;
  readonly events: string;
  readonly keyRule: string;
  readonly linksBy: string;
}

export type TopologyUsage = Pick<StraddleUsage, 'files' | 'capabilities' | 'notifications'>;

export function buildChain(
  model: IntegrationModel,
  products: ProductSelection,
  usage?: TopologyUsage | null,
): ChainNode[] {
  const normalizedModel = model === 'SaaS' || model === 'saas'
    ? 'saas'
    : model === 'marketplace'
      ? 'marketplace'
      : 'direct';
  const hasCharge = products === 'charges' || products === 'charges and payouts' || products === 'not decided';
  const hasPayout = products === 'payouts' || products === 'charges and payouts';
  const detCap = (c: StraddleCapability) => Boolean(usage?.capabilities.includes(c));
  const detWebhook = Boolean(usage?.notifications.includes('webhook'));
  const hasAny = Boolean(usage && usage.files.length > 0);
  const nodes: ChainNode[] = [];

  if (normalizedModel !== 'direct') {
    const det = detCap('embed');
    nodes.push({
      id: 'account',
      step: '0',
      title: 'Account',
      sub: normalizedModel === 'saas' ? 'SaaS' : 'Platform',
      state: det ? 'detected' : 'planned',
      stateNote: det ? 'detected' : 'planned',
      api: 'Straddle-Account-Id',
      states: 'onboarding → active',
      events: 'account.event.v1',
      keyRule: normalizedModel === 'saas'
        ? 'Header on customer, Bridge, paykey, charge, payout'
        : 'Omit on customer/Bridge/paykey; require on charge & payout',
      linksBy: 'Straddle-Account-Id',
    });
  }

  nodes.push(
    {
      id: 'customer',
      step: '1',
      title: 'Customer',
      sub: 'KYC',
      state: hasAny ? 'neutral' : 'planned',
      stateNote: hasAny ? 'not scanned' : 'planned',
      api: 'createCustomer',
      states: 'pending · review · verified · rejected',
      events: 'customer.created.v1 · customer.event.v1',
      keyRule: 'Unique email per buyer; review holds payments on_hold',
      linksBy: 'external_id',
    },
    {
      id: 'paykey',
      step: '2',
      title: 'Paykey',
      sub: 'Bridge',
      state: detCap('paykeys') || detCap('bridge') ? 'detected' : 'planned',
      stateNote: detCap('paykeys') || detCap('bridge') ? 'detected' : 'planned',
      api: 'createBridgeToken / createPlaidPaykey',
      states: 'pending · active · review · blocked',
      events: 'paykey.created.v1 · paykey.event.v1',
      keyRule: 'Full paykey token (≠ id); encrypt; R29 blocks account',
      linksBy: 'customer_id → paykey',
    },
  );

  if (hasCharge) {
    const det = detCap('charges');
    nodes.push({
      id: 'charge',
      step: hasPayout ? '3a' : '3',
      title: 'Charge',
      sub: products === 'not decided' ? 'ACH (TBD)' : 'ACH pull',
      state: det ? 'detected' : 'planned',
      stateNote: det ? 'detected' : 'planned',
      api: 'createCharge (+ Idempotency-Key)',
      states: 'created → pending → paid | failed · reversed',
      events: 'charge.created.v1 · charge.event.v1',
      keyRule: 'US Eastern payment_date; consent_type required; fulfill on paid',
      linksBy: 'paykey + external_id',
    });
  }

  if (hasPayout) {
    const det = detCap('payouts');
    const st: ChainNodeState = det ? 'detected' : hasAny ? 'proposed' : 'planned';
    nodes.push({
      id: 'payout',
      step: hasCharge ? '3b' : '3',
      title: 'Payout',
      sub: 'ACH push',
      state: st,
      stateNote: st,
      api: 'createPayout (+ Idempotency-Key)',
      states: 'created → pending → paid | failed',
      events: 'payout.created.v1 · payout.event.v1',
      keyRule: 'Branches from Paykey independently; no consent_type',
      linksBy: 'recipient paykey',
    });
  }

  nodes.push(
    {
      id: 'funding',
      step: '4',
      title: 'Funding',
      sub: hasCharge && hasPayout ? 'ACH settle' : hasPayout ? 'withdrawal' : 'deposit',
      state: hasAny ? 'neutral' : 'planned',
      stateNote: 'settlement rail',
      api: 'funding_ids · funding_events',
      states: hasCharge && hasPayout
        ? 'deposit · payout_withdrawal · payout_return'
        : hasPayout ? 'payout_withdrawal · payout_return' : 'settled batch deposit',
      events: 'funding_event.created.v1',
      keyRule: 'Bank settlement rail; independent of webhook delivery',
      linksBy: 'funding_ids[]',
    },
    {
      id: 'webhook',
      step: 'async',
      title: 'Webhooks',
      sub: 'POST · 2xx',
      state: detWebhook ? 'detected' : 'planned',
      stateNote: detWebhook ? 'detected' : 'planned',
      api: 'straddle.webhooks.unwrap(rawBody)',
      states: '2xx <= 15s · Svix retry · independent of Funding',
      events: hasCharge && hasPayout
        ? 'customer · paykey · charge · payout (.event.v1)'
        : hasPayout ? 'customer · paykey · payout (.event.v1)' : 'customer · paykey · charge (.event.v1)',
      keyRule: 'express.raw() before unwrap; dedupe by event_id',
      linksBy: 'data.external_id',
    },
  );
  return nodes;
}

// =========================================================================
// 2. 5-LANGUAGE (+ JSON & MARKDOWN) CODE SYNTAX TOKENIZER
// =========================================================================

export type CodeTokenKind = 'plain' | 'keyword' | 'string' | 'number' | 'comment' | 'symbol';
export interface CodeToken {
  readonly text: string;
  readonly kind: CodeTokenKind;
}

type CodeLanguage = 'ts' | 'py' | 'rb' | 'go' | 'cs' | 'json' | 'md' | 'plain';

const LANG_KEYWORDS: Record<Exclude<CodeLanguage, 'md' | 'plain'>, ReadonlySet<string>> = {
  ts: new Set([
    'import', 'export', 'from', 'const', 'let', 'var', 'function', 'async', 'await', 'return',
    'if', 'else', 'for', 'while', 'try', 'catch', 'finally', 'throw', 'new', 'type', 'interface',
    'readonly', 'in', 'of', 'as', 'true', 'false', 'null', 'undefined', 'void', 'class', 'extends',
    'implements', 'switch', 'case', 'default', 'break', 'continue', 'typeof', 'keyof', 'enum',
  ]),
  py: new Set([
    'import', 'from', 'def', 'class', 'async', 'await', 'return', 'if', 'elif', 'else',
    'for', 'while', 'try', 'except', 'finally', 'raise', 'with', 'as', 'pass', 'yield',
    'lambda', 'and', 'or', 'not', 'in', 'is', 'True', 'False', 'None', 'break', 'continue',
  ]),
  rb: new Set([
    'require', 'require_relative', 'def', 'end', 'class', 'module', 'do', 'if', 'elsif', 'else',
    'unless', 'case', 'when', 'while', 'until', 'begin', 'rescue', 'ensure', 'return', 'yield',
    'nil', 'true', 'false', 'self', 'super', 'break', 'next', 'in', 'and', 'or', 'not',
  ]),
  go: new Set([
    'package', 'import', 'func', 'type', 'struct', 'interface', 'map', 'chan', 'go', 'defer',
    'select', 'case', 'default', 'if', 'else', 'for', 'range', 'return', 'switch', 'break',
    'continue', 'var', 'const', 'nil', 'true', 'false', 'error', 'make', 'new', 'len',
  ]),
  cs: new Set([
    'using', 'namespace', 'public', 'private', 'protected', 'internal', 'static', 'readonly',
    'sealed', 'override', 'virtual', 'abstract', 'class', 'record', 'struct', 'interface',
    'async', 'await', 'return', 'if', 'else', 'for', 'foreach', 'while', 'try', 'catch',
    'finally', 'throw', 'new', 'var', 'void', 'switch', 'case', 'default', 'break', 'continue',
    'true', 'false', 'null', 'in', 'out', 'ref', 'is', 'as',
  ]),
  json: new Set(['true', 'false', 'null']),
};

const STRADDLE_SYMBOLS = new Set([
  'straddle', 'Straddle', 'webhooks', 'unwrap', 'charges', 'payouts', 'customers', 'paykeys',
  'bridge', 'funding_events', 'Idempotency-Key', 'Straddle-Account-Id', 'express',
]);

function languageForExt(ext: string): CodeLanguage {
  const normalized = ext.toLowerCase();
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(normalized)) return 'ts';
  if (normalized === '.py') return 'py';
  if (normalized === '.rb') return 'rb';
  if (normalized === '.go') return 'go';
  if (normalized === '.cs') return 'cs';
  if (normalized === '.json' || normalized === '.jsonc') return 'json';
  if (normalized === '.md' || normalized === '.markdown') return 'md';
  return 'plain';
}

function tokenizeMarkdown(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const headingMatch = /^(\s*#{1,6}\s+)/.exec(line);
  let i = 0;
  if (headingMatch) {
    tokens.push({ text: headingMatch[1]!, kind: 'keyword' });
    i = headingMatch[1]!.length;
  } else {
    const bulletMatch = /^(\s*(?:[-*+]|\d+\.)\s+)/.exec(line);
    if (bulletMatch) {
      tokens.push({ text: bulletMatch[1]!, kind: 'keyword' });
      i = bulletMatch[1]!.length;
    }
  }

  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '`') {
      const end = line.indexOf('`', i + 1);
      const j = end >= 0 ? end + 1 : line.length;
      tokens.push({ text: line.slice(i, j), kind: 'string' });
      i = j;
      continue;
    }
    if (ch === '*' && line[i + 1] === '*') {
      const end = line.indexOf('**', i + 2);
      const j = end >= 0 ? end + 2 : line.length;
      tokens.push({ text: line.slice(i, j), kind: 'symbol' });
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < line.length && line[j] !== '`' && !(line[j] === '*' && line[j + 1] === '*')) j += 1;
    tokens.push({ text: line.slice(i, j), kind: 'plain' });
    i = j;
  }
  return tokens;
}

export function tokenizeCode(rawLine: string, ext: string): CodeToken[] {
  const line = sanitizeOneLine(rawLine);
  const lang = languageForExt(ext);
  if (lang === 'md') return tokenizeMarkdown(line);

  const tokens: CodeToken[] = [];
  const slashComment = lang === 'ts' || lang === 'go' || lang === 'cs' || ext.toLowerCase() === '.jsonc';
  const hashComment = lang === 'py' || lang === 'rb' || ext.toLowerCase() === '.sh';
  const keywords = lang === 'plain' ? undefined : LANG_KEYWORDS[lang];
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;
    if ((slashComment && ch === '/' && line[i + 1] === '/') || (hashComment && ch === '#')) {
      tokens.push({ text: line.slice(i), kind: 'comment' });
      break;
    }
    if (ch === '\'' || ch === '"' || (ch === '`' && (lang === 'ts' || lang === 'go'))) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && ch !== '`') { j += 2; continue; }
        if (line[j] === ch) { j += 1; break; }
        j += 1;
      }
      const lit = line.slice(i, j);
      let kind: CodeTokenKind = 'string';
      if (lang === 'json' && ch === '"') {
        let look = j;
        while (look < line.length && line[look] === ' ') look += 1;
        if (line[look] === ':') kind = 'keyword';
      }
      tokens.push({ text: lit, kind });
      i = j;
      continue;
    }
    if (/\d/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[\d._xXa-fA-F]/.test(line[j]!)) j += 1;
      tokens.push({ text: line.slice(i, j), kind: 'number' });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$-]/.test(line[j]!)) j += 1;
      const word = line.slice(i, j);
      const kind: CodeTokenKind = keywords?.has(word)
        ? 'keyword'
        : STRADDLE_SYMBOLS.has(word)
          ? 'symbol'
          : 'plain';
      tokens.push({ text: word, kind });
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < line.length && !/[A-Za-z0-9_$'"`/#]/.test(line[j]!)) j += 1;
    tokens.push({ text: line.slice(i, j), kind: 'plain' });
    i = j;
  }
  return tokens;
}

// =========================================================================
// 3. UNIFIED & SPLIT GIT DIFF PARSER & LAYOUT PREPARATION
// =========================================================================

export const SPLIT_DIFF_MIN_TERMINAL_COLUMNS = 140;
export const SPLIT_DIFF_MIN_PANE_COLUMNS = 82;

export function canSplitDiff(paneColumns: number, terminalColumns?: number): boolean {
  if (terminalColumns !== undefined && terminalColumns < SPLIT_DIFF_MIN_TERMINAL_COLUMNS) return false;
  return paneColumns >= SPLIT_DIFF_MIN_PANE_COLUMNS;
}

export type DiffRow =
  | { readonly kind: 'file'; readonly text: string }
  | { readonly kind: 'hunk'; readonly text: string }
  | { readonly kind: 'context'; readonly oldNo: number; readonly newNo: number; readonly text: string }
  | { readonly kind: 'del'; readonly oldNo: number; readonly text: string }
  | { readonly kind: 'add'; readonly newNo: number; readonly text: string };

export interface SplitDiffRow {
  readonly kind: 'file' | 'hunk' | 'pair';
  readonly header?: string;
  readonly left?: { readonly no: number; readonly kind: 'context' | 'del'; readonly text: string };
  readonly right?: { readonly no: number; readonly kind: 'context' | 'add'; readonly text: string };
}

export interface DiffLayout {
  readonly mode: 'unified' | 'split';
  readonly unifiedRows: readonly DiffRow[];
  readonly splitRows: readonly SplitDiffRow[];
  readonly totalRows: number;
  readonly numberWidth: number;
}

export function parseUnifiedDiff(raw: string): { rows: DiffRow[]; added: number; removed: number } {
  const rows: DiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let added = 0;
  let removed = 0;
  let fileCount = 0;

  for (const rawLine of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const line = sanitizeOneLine(rawLine);
    const inHunk = oldRemaining > 0 || newRemaining > 0;

    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        fileCount += 1;
        if (fileCount > 1) rows.push({ kind: 'file', text: line.slice('diff --git '.length) });
        continue;
      }
      if (line.startsWith('Binary files ') || line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('old mode ') || line.startsWith('new mode ')) {
        rows.push({ kind: 'file', text: line });
        continue;
      }
      if (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        continue;
      }
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (hunkMatch) {
        oldNo = Number(hunkMatch[1]);
        oldRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
        newNo = Number(hunkMatch[3]);
        newRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
        rows.push({ kind: 'hunk', text: line });
        continue;
      }
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) continue;

    // Inside an active hunk, '+' / '-' / ' ' lines are ALWAYS diff content (even '--- ' or '+++ ').
    if (line.startsWith('+') && newRemaining > 0) {
      rows.push({ kind: 'add', newNo: newNo++, text: line.slice(1) });
      newRemaining -= 1;
      added += 1;
    } else if (line.startsWith('-') && oldRemaining > 0) {
      rows.push({ kind: 'del', oldNo: oldNo++, text: line.slice(1) });
      oldRemaining -= 1;
      removed += 1;
    } else if (line.startsWith(' ') && oldRemaining > 0 && newRemaining > 0) {
      rows.push({ kind: 'context', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      // Defensive fallback if a hand-crafted diff omits exact hunk counts.
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (hunkMatch) {
        oldNo = Number(hunkMatch[1]);
        oldRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
        newNo = Number(hunkMatch[3]);
        newRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
        rows.push({ kind: 'hunk', text: line });
      } else if (line.startsWith('diff --git ')) {
        oldRemaining = 0;
        newRemaining = 0;
        fileCount += 1;
        if (fileCount > 1) rows.push({ kind: 'file', text: line.slice('diff --git '.length) });
      }
    }
  }
  return { rows, added, removed };
}

export function toSplitRows(rows: readonly DiffRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.kind === 'file') {
      out.push({ kind: 'file', header: r.text });
      i += 1;
      continue;
    }
    if (r.kind === 'hunk') {
      out.push({ kind: 'hunk', header: r.text });
      i += 1;
      continue;
    }
    if (r.kind === 'context') {
      out.push({
        kind: 'pair',
        left: { no: r.oldNo, kind: 'context', text: r.text },
        right: { no: r.newNo, kind: 'context', text: r.text },
      });
      i += 1;
      continue;
    }
    const dels: Extract<DiffRow, { kind: 'del' }>[] = [];
    const adds: Extract<DiffRow, { kind: 'add' }>[] = [];
    while (i < rows.length && rows[i]!.kind === 'del') { dels.push(rows[i] as Extract<DiffRow, { kind: 'del' }>); i += 1; }
    while (i < rows.length && rows[i]!.kind === 'add') { adds.push(rows[i] as Extract<DiffRow, { kind: 'add' }>); i += 1; }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      const d = dels[k];
      const a = adds[k];
      out.push({
        kind: 'pair',
        left: d ? { no: d.oldNo, kind: 'del', text: d.text } : undefined,
        right: a ? { no: a.newNo, kind: 'add', text: a.text } : undefined,
      });
    }
  }
  return out;
}

function maxDiffLineNumber(rows: readonly DiffRow[]): number {
  let max = 1;
  for (const r of rows) {
    if (r.kind === 'context') max = Math.max(max, r.oldNo, r.newNo);
    else if (r.kind === 'del') max = Math.max(max, r.oldNo);
    else if (r.kind === 'add') max = Math.max(max, r.newNo);
  }
  return max;
}

// Precomputes unified/split diff layout once so ScrollArea.Root receives exact `totalRows` before drawing.
export function prepareDiffLayout(
  rows: readonly DiffRow[],
  paneColumns: number,
  splitMode: boolean,
  terminalColumns?: number,
): DiffLayout {
  const numberWidth = Math.max(3, String(maxDiffLineNumber(rows)).length);
  if (splitMode && canSplitDiff(paneColumns, terminalColumns)) {
    const splitRows = toSplitRows(rows);
    return { mode: 'split', unifiedRows: rows, splitRows, totalRows: splitRows.length, numberWidth };
  }
  return { mode: 'unified', unifiedRows: rows, splitRows: [], totalRows: rows.length, numberWidth };
}
