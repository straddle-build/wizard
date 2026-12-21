import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import {
  inset, paint, split, text, truncate, widthOf, wrap,
  type Color, type Frame, type Key, type KeyHelpEntry, type Rect, type StyleInput, type TreeItem,
} from 'tui';
import { ADD_CAPABILITIES, ADD_CAPABILITY_SPECS, isCapabilityDetected, type AddCapability } from './add.ts';
import { CLIENT_NAMES, displayCommand, launchCommand, type ClientName } from './clients.ts';
import { detectedDeliveries, type Delivery } from './delivery.ts';
import {
  discover, globPattern, isPythonVenvDir, readRepoFile, sensitiveReason, SKIPPED_DIRS,
  type RepoFacts,
} from './discovery.ts';
import {
  fields, IntegrationDraft, labels, names,
  type Answers, type Field,
} from './integration-draft.ts';
import { savedStatus } from './journey.ts';
import { redact } from './log.ts';
import { planChoice, planDecisionLog } from './plan-decisions.ts';
import { INTEGRATION_PLAN, type SkillName } from './programs.ts';
import { planApprovalFromText } from './progress.ts';
import { CHOICE_VALUES, loadReceipt, type DeliverySource, type SdkSource } from './receipt.ts';
import { computeRevisionImpact, sdkRecommendation, type DraftSnapshot, type RevisionImpact } from './revision.ts';
import { sanitizeOneLine } from './tui.ts';
import {
  buildChain, canSplitDiff, parseUnifiedDiff, prepareDiffLayout,
  type ChainNode, type DiffRow, type IntegrationModel, type ProductSelection,
} from './tui-models.ts';
import { drawCodeLines, drawDiffView, drawObjectChain } from './tui-renderers.ts';
import {
  StraddleButton, StraddleScrollArea, StraddleTable, StraddleTree, treeFromPaths,
} from './tui-shell.ts';
import { createStraddleStyles, PALETTE, type BadgeTone, type StraddleStyles } from './tui-theme.ts';
import type {
  WorkbenchLaunchRequest, WorkbenchRepoSnapshot, WorkspaceSubTab, WorkspaceTabController, WorkspaceTabHost,
} from './workbench-contract.ts';

const WORKSPACE_SUB_TABS: readonly WorkspaceSubTab[] = ['draft', 'files', 'quickstart'];
const MAX_TREE_FILES = 200;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_PREVIEW_LINES = 2000;
const GIT_DIFF_TIMEOUT_MS = 3000;
const GIT_DIFF_MAX_BUFFER = 2 * 1024 * 1024;

const PRIORITY_FILES = new Set([
  INTEGRATION_PLAN,
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'Gemfile',
  'go.mod',
]);

const FIELD_CHOICES: { readonly [K in Field]: readonly Answers[K][] } = {
  products: CHOICE_VALUES.products,
  integrationType: CHOICE_VALUES.integrationType,
  sdk: CHOICE_VALUES.sdk,
  notificationPath: ['webhook endpoint', 'FIFO endpoint', 'polling endpoint'],
  client: [...CLIENT_NAMES, 'existing'],
  mode: ['auto', 'manual'],
};

function isSafeRepoPath(relPath: string, excludePatterns: readonly RegExp[], excludedPaths: ReadonlySet<string>): boolean {
  const normalized = relPath.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  if (excludedPaths.has(normalized)) return false;
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (sensitiveReason(seg) !== null) return false;
  }
  return !excludePatterns.some(re => re.test(normalized));
}

function collectSafeRepoFiles(
  root: string,
  exclude: readonly string[],
  facts: RepoFacts,
): string[] {
  const excludePatterns = exclude.map(pattern => new RegExp(globPattern(pattern)));
  const excludedPaths = new Set(facts.excluded.map(item => item.path.replaceAll('\\', '/')));
  const priority = new Set<string>(facts.straddleUsage?.files ?? []);
  const found: string[] = [];

  const visit = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const name of entries) {
      if (found.length >= MAX_TREE_FILES * 3) return;
      const abs = join(dir, name);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (Object.hasOwn(SKIPPED_DIRS, name) || (name === 'env' && isPythonVenvDir(abs))) continue;
        if (sensitiveReason(name) !== null) continue;
        const relDir = relative(root, abs).split(sep).join('/');
        if (!isSafeRepoPath(relDir, excludePatterns, excludedPaths)) continue;
        if (depth < MAX_TREE_DEPTH) subdirs.push(abs);
      } else if (stat.isFile()) {
        const rel = relative(root, abs).split(sep).join('/');
        if (isSafeRepoPath(rel, excludePatterns, excludedPaths)) found.push(rel);
      }
    }
    for (const sub of subdirs) {
      if (found.length >= MAX_TREE_FILES * 3) return;
      visit(sub, depth + 1);
    }
  };

  visit(root, 0);

  const ordered = [
    ...found.filter(file => priority.has(file)),
    ...found.filter(file => !priority.has(file) && PRIORITY_FILES.has(file)),
    ...found.filter(file => !priority.has(file) && !PRIORITY_FILES.has(file)),
  ];
  const unique = [...new Set(ordered)].slice(0, MAX_TREE_FILES);
  return unique.sort();
}

export function inspectWorkbenchRepo(repo: string, env: NodeJS.ProcessEnv): WorkbenchRepoSnapshot {
  let root = resolve(repo);
  try {
    root = realpathSync(repo);
  } catch {
    // Keep resolved path when repo does not exist or cannot be resolved.
  }
  const receipt = loadReceipt(root);
  const exclude: readonly string[] = receipt.kind === 'found' ? receipt.receipt.exclude : [];
  const facts = discover(root, exclude);
  const name = sanitizeOneLine(basename(root) || root);

  const lang = facts.language.value !== 'unknown' ? sanitizeOneLine(facts.language.value) : '';
  const fw = facts.framework.value !== 'unknown' ? sanitizeOneLine(facts.framework.value) : '';
  const stack = lang && fw ? `${lang} · ${fw}` : lang || fw;

  const planFile = readRepoFile(root, INTEGRATION_PLAN, exclude);
  const parsedPlan = planFile.kind === 'read' ? planDecisionLog(planFile.text) : undefined;
  const planLog = parsedPlan && parsedPlan.rows.length > 0 ? parsedPlan : undefined;
  const approval = planFile.kind === 'read' ? planApprovalFromText(INTEGRATION_PLAN, planFile.text) : undefined;
  const planState = approval
    ? (approval.state === 'approved' ? 'approved' : sanitizeOneLine(approval.planState ?? approval.state))
    : undefined;

  const openRow = planLog?.rows.find(row => row.kind === 'open');
  let hasResumeWork = false;
  let resumeSummary: string | undefined;
  if (receipt.kind === 'found') {
    hasResumeWork = true;
    resumeSummary = sanitizeOneLine(savedStatus(receipt.receipt, env).progress);
  } else if (openRow) {
    hasResumeWork = true;
    const tag = openRow.number ? `${sanitizeOneLine(openRow.number)} · ` : '';
    resumeSummary = `${tag}${sanitizeOneLine(openRow.topic)}`;
  }

  const files = collectSafeRepoFiles(root, exclude, facts);
  return {
    root,
    name,
    stack,
    facts,
    receipt,
    planLog,
    planState,
    hasResumeWork,
    resumeSummary,
    files,
    exclude,
  };
}

interface RepoDraftState {
  readonly root: string;
  readonly draft: IntegrationDraft;
  readonly baseline: DraftSnapshot;
  readonly baselineAnswers: Readonly<Partial<Answers>>;
  readonly initialSdkSource: SdkSource;
  readonly initialNotificationSource: DeliverySource;
}

type FilePreview =
  | { readonly kind: 'ok'; readonly lines: readonly string[]; readonly truncated: boolean }
  | { readonly kind: 'empty'; readonly message: string };

type DiffPreview =
  | { readonly kind: 'ok'; readonly rows: readonly DiffRow[]; readonly added: number; readonly removed: number; readonly label: string }
  | { readonly kind: 'empty'; readonly message: string };

function createDraftState(snapshot: WorkbenchRepoSnapshot, activeClient: ClientName | null): RepoDraftState {
  const { facts, planLog, receipt } = snapshot;
  const settled = planLog?.settled;
  const receiptChoices = receipt.kind === 'found' ? receipt.receipt.context.choices : undefined;
  const usageCaps = facts.straddleUsage?.capabilities ?? [];
  const usageNotifs = facts.straddleUsage?.notifications ?? [];

  const savedProducts = planChoice('products', settled?.products);
  const detectedProducts: ProductSelection = usageCaps.includes('charges') && usageCaps.includes('payouts')
    ? 'charges and payouts'
    : usageCaps.includes('payouts')
      ? 'payouts'
      : 'charges';
  const products = savedProducts ?? receiptChoices?.products ?? detectedProducts;

  const savedModel = planChoice('integrationType', settled?.integrationType);
  const integrationType = savedModel ?? receiptChoices?.integrationType ?? (usageCaps.includes('embed') ? 'SaaS' : 'direct');

  const sdkRec = sdkRecommendation({
    language: { value: facts.language.value, source: 'detected' },
    straddleSdk: facts.straddleSdk,
  });
  const savedSdk = planChoice('sdk', settled?.sdk);
  const sdk = savedSdk ?? receiptChoices?.sdk ?? sdkRec?.sdk ?? 'not decided';
  const sdkSource: SdkSource = savedSdk || (receipt.kind === 'found' && receipt.receipt.context.sdkSource === 'developer')
    ? 'developer'
    : 'detected';

  const savedNotif = planChoice('notificationPath', settled?.notificationPath);
  const detectedNotif: Delivery | undefined = usageNotifs.includes('fifo_endpoint')
    ? 'FIFO endpoint'
    : usageNotifs.includes('polling_endpoint')
      ? 'polling endpoint'
      : usageNotifs.includes('webhook')
        ? 'webhook endpoint'
        : undefined;
  const notificationPath: Delivery = (savedNotif && savedNotif !== 'not decided' ? savedNotif : undefined)
    ?? (receiptChoices?.notificationPath && receiptChoices.notificationPath !== 'not decided' ? receiptChoices.notificationPath : undefined)
    ?? detectedNotif
    ?? 'webhook endpoint';
  const notificationSource: DeliverySource = savedNotif
    ? 'plan'
    : receipt.kind === 'found' && receipt.receipt.context.notificationSource
      ? receipt.receipt.context.notificationSource
      : detectedNotif
        ? 'detected'
        : 'default';

  const client: Answers['client'] = activeClient
    ?? (receipt.kind === 'found' ? receipt.receipt.client ?? 'existing' : 'existing');
  const mode: Answers['mode'] = (receipt.kind === 'found' ? receipt.receipt.mode : undefined)
    ?? (client === 'existing' ? 'manual' : 'auto');

  const answers: Answers = {
    products,
    integrationType,
    sdk,
    notificationPath,
    client,
    mode,
  };
  const draft = new IntegrationDraft({ ...answers }, {
    notificationSource,
    detectedDeliveries: detectedDeliveries(facts.straddleUsage),
    sdkSource,
  });
  const baseline = draft.snapshot(facts.language.value, facts.framework.value);
  return {
    root: snapshot.root,
    draft,
    baseline,
    baselineAnswers: { ...baseline.answers },
    initialSdkSource: sdkSource,
    initialNotificationSource: notificationSource,
  };
}

function buildCommandPreview(client: ClientName | null, repo: string, skill: SkillName): string {
  if (!client) return `straddle-wizard ${skill === 'straddle-quickstart' ? 'quickstart' : 'integration'} --mode manual`;
  const cmd = launchCommand({
    client,
    repo,
    pluginDir: '<pluginDir>',
    skill,
    context: '',
    settingsPath: '<settingsPath>',
    resume: null,
  });
  const previewArgs = cmd.args.length > 0 ? [...cmd.args.slice(0, -1), '<prompt>'] : [];
  return displayCommand({ bin: cmd.bin, args: previewArgs });
}

function readSafeFilePreview(snapshot: WorkbenchRepoSnapshot, relPath: string): FilePreview {
  const excludePatterns = snapshot.exclude.map(pattern => new RegExp(globPattern(pattern)));
  const excludedPaths = new Set(snapshot.facts.excluded.map(item => item.path.replaceAll('\\', '/')));
  if (!isSafeRepoPath(relPath, excludePatterns, excludedPaths)) {
    return { kind: 'empty', message: 'Sensitive or excluded path cannot be opened' };
  }
  const abs = join(snapshot.root, relPath);
  try {
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { kind: 'empty', message: 'Skipped (not a regular file)' };
    }
    if (stat.size > MAX_PREVIEW_BYTES) {
      return { kind: 'empty', message: `File exceeds ${Math.round(MAX_PREVIEW_BYTES / 1024)} KB preview limit` };
    }
  } catch {
    return { kind: 'empty', message: 'File unavailable' };
  }
  const result = readRepoFile(snapshot.root, relPath, snapshot.exclude);
  if (result.kind === 'absent') return { kind: 'empty', message: 'File not found' };
  if (result.kind === 'skipped') return { kind: 'empty', message: `Skipped: ${sanitizeOneLine(result.reason)}` };
  if (result.text.includes('\0')) return { kind: 'empty', message: 'Binary file — preview unavailable' };

  const rawLines = result.text.replace(/\r\n?/g, '\n').split('\n');
  const truncated = rawLines.length > MAX_PREVIEW_LINES;
  const lines = rawLines
    .slice(0, MAX_PREVIEW_LINES)
    .map(line => redact(sanitizeOneLine(line), { prose: true }));
  return { kind: 'ok', lines, truncated };
}

function redactDiffOutput(raw: string, excludePatterns: readonly RegExp[], excludedPaths: ReadonlySet<string>): string {
  const out: string[] = [];
  let skipSection = false;
  for (const rawLine of raw.replace(/\r\n?/g, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      const aPath = match?.[1] ?? '';
      const bPath = match?.[2] ?? '';
      skipSection = !isSafeRepoPath(aPath, excludePatterns, excludedPaths)
        || !isSafeRepoPath(bPath, excludePatterns, excludedPaths);
      if (!skipSection) out.push(sanitizeOneLine(rawLine));
      continue;
    }
    if (skipSection) continue;
    if (
      rawLine.startsWith('index ')
      || rawLine.startsWith('--- ')
      || rawLine.startsWith('+++ ')
      || rawLine.startsWith('@@ ')
      || rawLine.startsWith('Binary files ')
      || rawLine.startsWith('\\ No newline')
    ) {
      out.push(sanitizeOneLine(rawLine));
      continue;
    }
    const prefix = rawLine[0];
    if (prefix === '+' || prefix === '-' || prefix === ' ') {
      out.push(prefix + redact(sanitizeOneLine(rawLine.slice(1)), { prose: true }));
    } else {
      out.push(redact(sanitizeOneLine(rawLine), { prose: true }));
    }
  }
  return out.join('\n');
}

function runGitDiff(root: string, filePath?: string): { ok: true; stdout: string } | { ok: false; message: string } {
  const args = ['diff', '--unified=3', '--no-ext-diff', '--no-color'];
  if (filePath) args.push('--', filePath);
  try {
    const stdout = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: GIT_DIFF_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    if (err.code === 'ENOENT') return { ok: false, message: 'git is not installed' };
    if (err.code === 'ETIMEDOUT') return { ok: false, message: 'git diff timed out' };
    return { ok: false, message: 'Not a git repository' };
  }
}

function readSafeGitDiff(snapshot: WorkbenchRepoSnapshot, selectedPath: string): DiffPreview {
  const excludePatterns = snapshot.exclude.map(pattern => new RegExp(globPattern(pattern)));
  const excludedPaths = new Set(snapshot.facts.excluded.map(item => item.path.replaceAll('\\', '/')));

  let targetLabel = selectedPath || snapshot.name;
  let result = selectedPath && isSafeRepoPath(selectedPath, excludePatterns, excludedPaths)
    ? runGitDiff(snapshot.root, selectedPath)
    : runGitDiff(snapshot.root);

  if (!result.ok) return { kind: 'empty', message: result.message };

  if (!result.stdout.trim() && selectedPath) {
    const repoWide = runGitDiff(snapshot.root);
    if (!repoWide.ok) return { kind: 'empty', message: repoWide.message };
    result = repoWide;
    targetLabel = snapshot.name;
  }

  if (!result.stdout.trim()) {
    return { kind: 'empty', message: 'No uncommitted git changes' };
  }

  const sanitized = redactDiffOutput(result.stdout, excludePatterns, excludedPaths);
  const parsed = parseUnifiedDiff(sanitized);
  if (parsed.rows.length === 0) {
    return { kind: 'empty', message: 'No uncommitted git changes in non-sensitive files' };
  }
  return {
    kind: 'ok',
    rows: parsed.rows,
    added: parsed.added,
    removed: parsed.removed,
    label: sanitizeOneLine(targetLabel),
  };
}

function collectTopDirectories(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const slash = file.indexOf('/');
    if (slash > 0) dirs.add(file.slice(0, slash));
  }
  return [...dirs];
}

function putLine(frame: Frame, rect: Rect, row: number, value: string, style: StyleInput, col = 0): void {
  if (row < 0 || row >= rect.rows || col >= rect.columns) return;
  text(frame, rect.x + col, rect.y + row, truncate(sanitizeOneLine(value), Math.max(0, rect.columns - col)), style, rect);
}

function putRight(frame: Frame, rect: Rect, row: number, value: string, style: StyleInput): void {
  if (row < 0 || row >= rect.rows || rect.columns <= 0) return;
  const cleanVal = truncate(sanitizeOneLine(value), rect.columns);
  text(frame, rect.x + Math.max(0, rect.columns - widthOf(cleanVal)), rect.y + row, cleanVal, style, rect);
}

function drawHeaderWithRight(
  frame: Frame,
  rect: Rect,
  row: number,
  leftValue: string,
  leftStyle: StyleInput,
  rightValue: string,
  rightStyle: StyleInput,
): void {
  if (row < 0 || row >= rect.rows || rect.columns <= 0) return;
  const cleanRight = truncate(sanitizeOneLine(rightValue), rect.columns);
  const rightW = widthOf(cleanRight);
  const leftBudget = Math.max(0, rect.columns - rightW - (rightW > 0 ? 2 : 0));
  if (leftBudget > 0) {
    text(frame, rect.x, rect.y + row, truncate(sanitizeOneLine(leftValue), leftBudget), leftStyle, rect);
  }
  if (rightW > 0) {
    text(frame, rect.x + Math.max(0, rect.columns - rightW), rect.y + row, cleanRight, rightStyle, rect);
  }
}

function drawKeyValue(
  frame: Frame,
  rect: Rect,
  row: number,
  keyLabel: string,
  value: string,
  styles: StraddleStyles,
  bg: Color,
  valueStyle?: StyleInput,
): void {
  if (row < 0 || row >= rect.rows) return;
  const keyWidth = Math.min(15, Math.max(8, Math.floor(rect.columns * 0.36)));
  const labelStyle: StyleInput = styles.mono ? { dim: true } : { fg: PALETTE.label, bg };
  const valStyle: StyleInput = valueStyle ?? (styles.mono ? {} : { fg: PALETTE.paper, bg });
  putLine(frame, rect, row, keyLabel, labelStyle, 0);
  putLine(frame, rect, row, value, valStyle, keyWidth);
}

export function createWorkspaceTabController(): WorkspaceTabController {
  let subTab: WorkspaceSubTab = 'draft';
  let currentSnapshot: WorkbenchRepoSnapshot | null = null;
  let currentClient: ClientName | null = null;
  const draftByRoot = new Map<string, RepoDraftState>();

  let selectedFieldIdx = 0;
  let selectedNodeId: ChainNode['id'] = 'customer';

  let selectedFilePath = '';
  let highlightedTreeVal = '';
  let diffMode = false;
  let diffSplitMode = true;
  const fileCache = new Map<string, FilePreview>();
  let diffCache: { key: string; preview: DiffPreview } | undefined;

  const ensureDraftState = (snapshot: WorkbenchRepoSnapshot, client: ClientName | null): RepoDraftState => {
    let state = draftByRoot.get(snapshot.root);
    if (!state) {
      state = createDraftState(snapshot, client);
      draftByRoot.set(snapshot.root, state);
    }
    return state;
  };

  const computeImpact = (snapshot: WorkbenchRepoSnapshot, state: RepoDraftState): RevisionImpact =>
    computeRevisionImpact({
      initial: state.baseline,
      current: state.draft.snapshot(state.baseline.language, state.baseline.framework),
      context: {
        language: { value: snapshot.facts.language.value, source: 'detected' },
        straddleSdk: snapshot.facts.straddleSdk,
      },
      planLog: snapshot.planLog,
      planApproved: snapshot.planState === 'approved',
    });

  const isDirtyForCurrent = (): boolean => {
    if (!currentSnapshot) return false;
    const state = draftByRoot.get(currentSnapshot.root);
    if (!state) return false;
    return fields.some(f => state.draft.answers[f] !== state.baselineAnswers[f]);
  };

  const currentChain = (snapshot: WorkbenchRepoSnapshot, state: RepoDraftState): ChainNode[] => {
    const rawModel = state.draft.answers.integrationType ?? 'direct';
    const model: IntegrationModel = rawModel;
    const products: ProductSelection = state.draft.answers.products ?? 'not decided';
    return buildChain(model, products, snapshot.facts.straddleUsage);
  };

  const cycleField = (snapshot: WorkbenchRepoSnapshot, state: RepoDraftState, field: Field): void => {
    const options = FIELD_CHOICES[field] as readonly Answers[typeof field][];
    const current = state.draft.answers[field];
    const currentIdx = current !== undefined ? options.indexOf(current) : -1;
    const nextIdx = (currentIdx + 1) % options.length;
    if (field === 'client') {
      const picked = FIELD_CHOICES.client[nextIdx]!;
      state.draft.chooseAgent(picked);
      if (picked !== 'existing' && !state.draft.answers.mode) {
        state.draft.answers.mode = 'auto';
      }
    } else {
      const draftOptions = field === 'mode'
        ? (['manual', 'auto'] as const)
        : options;
      const nextVal = options[nextIdx]!;
      const draftIndex = (draftOptions as readonly unknown[]).indexOf(nextVal);
      if (draftIndex >= 0) {
        state.draft.choose(field, draftIndex);
      } else {
        (state.draft.answers as Record<Field, Answers[Field]>)[field] = nextVal;
      }
    }
    const chain = currentChain(snapshot, state);
    if (!chain.some(n => n.id === selectedNodeId)) {
      selectedNodeId = chain[0]?.id ?? 'customer';
    }
  };

  const getDefaultFocusId = (inspected: boolean): string => {
    if (subTab === 'draft') return inspected ? 'ws-draft-table' : 'ws-inspect-btn';
    if (subTab === 'files') return inspected ? 'ws-files-tree' : 'ws-inspect-btn';
    return 'ws-qs-launch';
  };

  const requestDraftLaunch = (host: WorkspaceTabHost, snapshot: WorkbenchRepoSnapshot): void => {
    const launch = () => {
      const req: WorkbenchLaunchRequest = {
        title: `Integration · ${snapshot.name}`,
        skill: 'straddle-plan',
        args: ['integration', '--dir', snapshot.root],
        homeId: 'integration',
        gate: 'Plan stays Draft until approved · no unapproved edits or Sandbox writes',
        projectScoped: true,
        commandPreview: buildCommandPreview(host.activeClient, snapshot.root, 'straddle-plan'),
      };
      host.requestLaunch(req);
    };
    if (host.environment === 'production') {
      host.requestSandboxSwitch('Build integration', launch);
      return;
    }
    launch();
  };

  const requestQuickstartLaunch = (host: WorkspaceTabHost): void => {
    const launch = () => {
      const req: WorkbenchLaunchRequest = {
        title: 'Quickstart (Sandbox)',
        skill: 'straddle-quickstart',
        args: ['quickstart'],
        homeId: 'quickstart',
        gate: 'Isolated folder or git worktree · current directory stays untouched',
        projectScoped: false,
        commandPreview: buildCommandPreview(host.activeClient, host.cwd, 'straddle-quickstart'),
      };
      host.requestLaunch(req);
    };
    if (host.environment === 'production') {
      host.requestSandboxSwitch('Quickstart', launch);
      return;
    }
    launch();
  };

  const switchSubTab = (next: WorkspaceSubTab, host: WorkspaceTabHost): void => {
    subTab = next;
    host.setDiffModeActive(subTab === 'files' && diffMode && Boolean(host.inspectedRepo));
    host.requestFocus(getDefaultFocusId(Boolean(host.inspectedRepo)));
  };

  const getFilePreview = (snapshot: WorkbenchRepoSnapshot, relPath: string): FilePreview => {
    const cacheKey = `${snapshot.root}:${relPath}`;
    const cached = fileCache.get(cacheKey);
    if (cached) return cached;
    const preview = readSafeFilePreview(snapshot, relPath);
    fileCache.set(cacheKey, preview);
    return preview;
  };

  const getDiffPreview = (snapshot: WorkbenchRepoSnapshot, relPath: string): DiffPreview => {
    const cacheKey = `${snapshot.root}:${relPath}`;
    if (diffCache?.key === cacheKey) return diffCache.preview;
    const preview = readSafeGitDiff(snapshot, relPath);
    diffCache = { key: cacheKey, preview };
    return preview;
  };

  const controller: WorkspaceTabController = {
    getSubTab: () => subTab,

    setSubTab(next: WorkspaceSubTab) {
      subTab = next;
    },

    isDraftDirty: () => isDirtyForCurrent(),

    revertDraft(): boolean {
      if (!currentSnapshot) return false;
      const state = draftByRoot.get(currentSnapshot.root);
      if (!state) return false;
      let changed = false;
      for (const field of fields) {
        const baselineVal = state.baselineAnswers[field];
        if (state.draft.answers[field] !== baselineVal) {
          changed = true;
          if (baselineVal === undefined) delete state.draft.answers[field];
          else (state.draft.answers as Record<Field, Answers[Field]>)[field] = baselineVal;
        }
      }
      if (changed) {
        state.draft.sdkSource = state.initialSdkSource;
        state.draft.notificationSource = state.initialNotificationSource;
      }
      return changed;
    },

    isDiffMode: () => subTab === 'files' && diffMode && Boolean(currentSnapshot),

    syncInspectedRepo(snapshot: WorkbenchRepoSnapshot | null, activeClient: ClientName | null) {
      const prevRoot = currentSnapshot?.root;
      currentSnapshot = snapshot;
      currentClient = activeClient;
      if (!snapshot) {
        selectedFilePath = '';
        highlightedTreeVal = '';
        diffCache = undefined;
        return;
      }
      const state = ensureDraftState(snapshot, activeClient);
      if (activeClient && state.draft.answers.client === state.baselineAnswers.client) {
        state.draft.answers.client = activeClient;
        (state.baselineAnswers as Partial<Answers>).client = activeClient;
        (state.baseline.answers as Partial<Answers>).client = activeClient;
      }
      if (prevRoot !== snapshot.root) {
        fileCache.clear();
        diffCache = undefined;
        selectedFieldIdx = 0;
        selectedFilePath = snapshot.facts.straddleUsage?.files.find(f => snapshot.files.includes(f))
          ?? snapshot.files[0]
          ?? '';
        highlightedTreeVal = selectedFilePath;
        const chain = currentChain(snapshot, state);
        if (!chain.some(n => n.id === selectedNodeId)) {
          selectedNodeId = chain[0]?.id ?? 'customer';
        }
      } else if (selectedFilePath && !snapshot.files.includes(selectedFilePath)) {
        selectedFilePath = snapshot.files[0] ?? '';
        highlightedTreeVal = selectedFilePath;
      }
    },

    getDefaultFocusId,

    getFooterEntries(host: WorkspaceTabHost): readonly KeyHelpEntry[] {
      if (!host.inspectedRepo && subTab !== 'quickstart') {
        return [
          { keys: ['enter'], action: 'inspect', description: 'Inspect' },
          { keys: ['s'], action: 'sub', description: 'Sub-view' },
          { keys: ['f2'], action: 'project', description: 'Project' },
          { keys: ['f7'], action: 'inspector', description: 'Inspector' },
        ];
      }
      if (subTab === 'draft') {
        return [
          { keys: ['enter'], action: 'edit', description: 'Edit' },
          { keys: ['1–6'], action: 'field', description: 'Field' },
          { keys: ['←/→'], action: 'node', description: 'Node' },
          { keys: ['l'], action: 'launch', description: 'Launch' },
          { keys: ['p'], action: 'privacy', description: 'Privacy' },
          { keys: ['s'], action: 'sub', description: 'Sub-view' },
          { keys: ['f7'], action: 'inspector', description: 'Inspector' },
        ];
      }
      if (subTab === 'files') {
        return [
          { keys: ['↑/↓'], action: 'file', description: 'File' },
          { keys: ['d'], action: 'diff', description: diffMode ? 'Code' : 'Diff' },
          ...(diffMode ? [{ keys: ['x'], action: 'split', description: diffSplitMode ? 'Unified' : 'Split' }] : []),
          { keys: ['a'], action: 'add', description: 'Add' },
          { keys: ['s'], action: 'sub', description: 'Sub-view' },
        ];
      }
      return [
        { keys: ['enter'], action: 'launch', description: 'Launch' },
        { keys: ['s'], action: 'sub', description: 'Sub-view' },
        { keys: ['f7'], action: 'inspector', description: 'Inspector' },
      ];
    },

    getFooterRightHint(): { text: string; tone?: BadgeTone } {
      if (subTab === 'draft' && isDirtyForCurrent()) {
        return { text: 'Esc Revert', tone: 'warning' };
      }
      return { text: 'Esc Home' };
    },

    handleKey(key: Key, frame: Frame, host: WorkspaceTabHost): boolean {
      if (key.event !== 'press') return false;
      const snapshot = host.inspectedRepo;
      if (snapshot !== currentSnapshot || host.activeClient !== currentClient) {
        controller.syncInspectedRepo(snapshot, host.activeClient);
      }

      if (key.name === 'escape') {
        if (subTab === 'draft' && controller.revertDraft()) {
          host.showToast('Draft edits reverted', 'success');
          return true;
        }
        return false;
      }

      if (!key.ctrl && !key.alt && key.name === 'char' && key.text) {
        const ch = key.text.toLowerCase();
        if (ch === 's') {
          const next = WORKSPACE_SUB_TABS[(WORKSPACE_SUB_TABS.indexOf(subTab) + 1) % WORKSPACE_SUB_TABS.length]!;
          switchSubTab(next, host);
          return true;
        }

        if (subTab === 'draft' && snapshot) {
          const state = ensureDraftState(snapshot, host.activeClient);
          if (ch >= '1' && ch <= '6') {
            selectedFieldIdx = Number(ch) - 1;
            cycleField(snapshot, state, fields[selectedFieldIdx]!);
            return true;
          }
          if (ch === 'p') {
            host.requestPrivacy();
            return true;
          }
          if (ch === 'l') {
            requestDraftLaunch(host, snapshot);
            return true;
          }
        }

        if (subTab === 'files' && snapshot) {
          if (ch === 'd') {
            diffMode = !diffMode;
            diffCache = undefined;
            host.setDiffModeActive(diffMode);
            return true;
          }
          if (ch === 'x' && diffMode) {
            diffSplitMode = !diffSplitMode;
            if (diffSplitMode && !canSplitDiff(Math.max(0, frame.rect.columns - 28), frame.rect.columns)) {
              host.showToast('Split diff activates at >= 140 cols & >= 82 pane cols', 'warning');
            }
            return true;
          }
          if (ch === 'a') {
            if (host.environment === 'production') {
              host.requestSandboxSwitch('Add a feature', () => host.requestAddCapability());
            } else {
              host.requestAddCapability();
            }
            return true;
          }
        }

        if (subTab === 'quickstart' && ch === 'l') {
          requestQuickstartLaunch(host);
          return true;
        }
      }

      if (subTab === 'draft' && snapshot && (key.name === 'left' || key.name === 'right')) {
        const state = ensureDraftState(snapshot, host.activeClient);
        const chain = currentChain(snapshot, state);
        const curIdx = chain.findIndex(n => n.id === selectedNodeId);
        const step = key.name === 'right' ? 1 : chain.length - 1;
        selectedNodeId = chain[(Math.max(0, curIdx) + step) % chain.length]!.id;
        return true;
      }

      return false;
    },

    renderBody(frame: Frame, rect: Rect, host: WorkspaceTabHost): void {
      const snapshot = host.inspectedRepo;
      if (snapshot !== currentSnapshot || host.activeClient !== currentClient) {
        controller.syncInspectedRepo(snapshot, host.activeClient);
      }
      const mono = host.mono;
      const styles = createStraddleStyles(mono);
      const padX = rect.columns >= 60 ? 2 : 1;
      const padY = rect.rows >= 14 ? 1 : 0;
      const inner = inset(rect, [padY, padX]);
      if (inner.columns < 12 || inner.rows < 4) return;

      const subBarRect: Rect = { x: inner.x, y: inner.y, columns: inner.columns, rows: 1 };
      const bodyTopGap = inner.rows >= 10 ? 2 : 1;
      const body: Rect = {
        x: inner.x,
        y: inner.y + bodyTopGap,
        columns: inner.columns,
        rows: Math.max(2, inner.rows - bodyTopGap),
      };

      // Render primary body controls BEFORE sub-tab buttons so the primary widget owns initial focus.
      if (!snapshot && subTab !== 'quickstart') {
        putLine(frame, body, 0, 'No folder inspected yet', styles.heading);
        if (body.rows >= 5) {
          drawKeyValue(frame, body, 2, 'Folder', sanitizeOneLine(basename(host.cwd) || host.cwd), styles, PALETTE.canvas);
          drawKeyValue(frame, body, 3, 'Status', 'Not scanned (0 files read)', styles, PALETTE.canvas, styles.muted);
        }
        const btnRow = Math.min(body.rows - 1, body.rows >= 6 ? 5 : 2);
        const btnLabel = 'F2 Inspect folder';
        StraddleButton(frame, {
          x: body.x,
          y: body.y + btnRow,
          columns: Math.min(body.columns, widthOf(btnLabel) + 6),
          rows: 1,
        }, {
          id: 'ws-inspect-btn',
          label: btnLabel,
          primary: true,
          mono,
          onPress: () => host.requestInspect(subTab),
        });
      } else if (subTab === 'draft' && snapshot) {
        const state = ensureDraftState(snapshot, host.activeClient);
        const chain = currentChain(snapshot, state);
        if (!chain.some(n => n.id === selectedNodeId)) selectedNodeId = chain[0]?.id ?? 'customer';

        const hasBranch = state.draft.answers.products === 'charges and payouts';
        const fullTopoH = hasBranch ? 14 : 10;
        const topoH = body.rows >= fullTopoH + 10 && body.columns >= 58
          ? fullTopoH
          : body.rows >= 15 && body.columns >= 28
            ? 6
            : 0;

        if (topoH > 0) {
          drawObjectChain(frame, { x: body.x, y: body.y, columns: body.columns, rows: topoH }, chain, selectedNodeId, mono);
        }

        const tblY = body.y + (topoH > 0 ? topoH + 1 : 0);
        const remainingForTable = body.y + body.rows - tblY - 2;
        const tblH = Math.min(8, Math.max(2, remainingForTable));
        const sdkRec = sdkRecommendation({
          language: { value: snapshot.facts.language.value, source: 'detected' },
          straddleSdk: snapshot.facts.straddleSdk,
        });

        const tableRows = fields.map((fld, idx) => {
          const val = state.draft.answers[fld];
          const valLabel = val ? names[val] : 'Choose';
          const edited = state.baselineAnswers[fld] !== val;
          let source = 'Default';
          if (edited) {
            source = 'Edited';
          } else if (fld === 'sdk') {
            if (snapshot.facts.straddleSdk) source = sanitizeOneLine(snapshot.facts.straddleSdk.manifest);
            else if (sdkRec && val === sdkRec.sdk) source = sdkRec.shortLabel;
            else if (state.draft.sdkSource === 'detected') source = 'Detected';
          } else if (fld === 'notificationPath') {
            if (state.draft.notificationSource === 'detected') source = 'In your code';
            else if (state.draft.notificationSource === 'plan') source = 'Plan';
          } else if (snapshot.planLog?.settled[fld as keyof typeof snapshot.planLog.settled]) {
            source = 'Plan';
          }
          return {
            value: String(idx),
            cells: [`${idx + 1} ${labels[fld]}`, valLabel, source],
          };
        });

        StraddleTable(frame, { x: body.x, y: tblY, columns: body.columns, rows: tblH }, {
          id: 'ws-draft-table',
          columns: [
            { label: 'Field', width: Math.min(18, Math.max(12, Math.floor(body.columns * 0.28))) },
            { label: 'Value', width: Math.min(26, Math.max(12, Math.floor(body.columns * 0.42))) },
            { label: 'Source' },
          ],
          rows: tableRows,
          highlighted: String(selectedFieldIdx),
          value: String(selectedFieldIdx),
          onHighlight: v => {
            const parsed = Number(v);
            if (!Number.isNaN(parsed)) selectedFieldIdx = parsed;
          },
          onValueChange: v => {
            const parsed = Number(v);
            if (!Number.isNaN(parsed)) {
              selectedFieldIdx = parsed;
              cycleField(snapshot, state, fields[selectedFieldIdx]!);
            }
          },
        });

        const btnY = Math.min(body.y + body.rows - 1, tblY + tblH + 1);
        if (btnY >= tblY + tblH && btnY < body.y + body.rows) {
          const launchLabel = `Launch ${sanitizeOneLine(host.activeClientLabel)}`;
          const launchW = Math.min(body.columns, widthOf(launchLabel) + 6);
          StraddleButton(frame, { x: body.x, y: btnY, columns: launchW, rows: 1 }, {
            id: 'ws-draft-launch',
            label: launchLabel,
            primary: true,
            mono,
            onPress: () => requestDraftLaunch(host, snapshot),
          });
          const privX = body.x + launchW + 2;
          const privLabel = 'P Privacy';
          if (privX + widthOf(privLabel) + 4 <= body.x + body.columns) {
            StraddleButton(frame, {
              x: privX,
              y: btnY,
              columns: Math.min(body.x + body.columns - privX, widthOf(privLabel) + 6),
              rows: 1,
            }, {
              id: 'ws-draft-privacy',
              label: privLabel,
              mono,
              onPress: () => host.requestPrivacy(),
            });
          }
        }
      } else if (subTab === 'files' && snapshot) {
        const hasFiles = snapshot.files.length > 0;
        const fileSet = new Set(snapshot.files);
        if (hasFiles && (!selectedFilePath || !fileSet.has(selectedFilePath))) {
          selectedFilePath = snapshot.files[0]!;
        }
        if (hasFiles && !highlightedTreeVal) highlightedTreeVal = selectedFilePath;

        const twoColumns = body.columns >= 72;
        const panes = twoColumns
          ? split(body, 'columns', [{ cells: Math.min(28, Math.max(22, Math.floor(body.columns * 0.24))) }, { grow: 1 }])
          : [body];
        const showTreePane = twoColumns || !diffMode;
        const left = panes[0]!;

        const treeItems: TreeItem[] = hasFiles
          ? treeFromPaths([...snapshot.files])
          : [{ value: '(none)', label: '(no files found)' }];
        const capBudget = left.rows >= 14 ? Math.min(ADD_CAPABILITIES.length + 2, left.rows - 6) : 0;
        const treeH = Math.max(3, left.rows - capBudget);

        if (showTreePane) {
          StraddleTree(frame, { x: left.x, y: left.y, columns: left.columns, rows: treeH }, {
            id: 'ws-files-tree',
            items: treeItems,
            defaultExpanded: collectTopDirectories(snapshot.files),
            value: hasFiles ? selectedFilePath : '(none)',
            highlighted: hasFiles ? (highlightedTreeVal || selectedFilePath) : '(none)',
            onHighlight: v => {
              highlightedTreeVal = v;
              if (fileSet.has(v) && selectedFilePath !== v) {
                selectedFilePath = v;
                diffCache = undefined;
              }
            },
            onValueChange: v => {
              highlightedTreeVal = v;
              if (fileSet.has(v) && selectedFilePath !== v) {
                selectedFilePath = v;
                diffCache = undefined;
              }
            },
          });

          if (capBudget >= 3) {
            const capStart = treeH + 1;
            const capHeader = host.environment === 'production' ? 'CAPABILITIES' : 'CAPABILITIES (A Add)';
            putLine(frame, left, capStart, capHeader, styles.label);
            ADD_CAPABILITIES.forEach((cap: AddCapability, i: number) => {
              const row = capStart + 1 + i;
              if (row >= left.rows) return;
              const det = isCapabilityDetected(cap, snapshot.facts.straddleUsage);
              putLine(
                frame,
                left,
                row,
                `${det ? '✓' : '+'} ${ADD_CAPABILITY_SPECS[cap].label}`,
                styles.badge(det ? 'success' : 'violet', PALETTE.canvas),
              );
            });
          }
        }

        const rightPane = twoColumns ? panes[1] : (diffMode ? body : undefined);
        if (rightPane) {
          const codeArea = twoColumns ? inset(rightPane, [0, 1]) : rightPane;
          const viewerRect: Rect = {
            x: codeArea.x,
            y: codeArea.y + 2,
            columns: codeArea.columns,
            rows: Math.max(2, codeArea.rows - 2),
          };
          const ext = extname(selectedFilePath).toLowerCase() || '.ts';

          if (diffMode) {
            const diff = getDiffPreview(snapshot, selectedFilePath);
            if (diff.kind === 'ok') {
              const diffExt = extname(diff.label).toLowerCase() || ext;
              const layout = prepareDiffLayout(diff.rows, viewerRect.columns, diffSplitMode, frame.rect.columns);
              const modeLabel = layout.mode === 'split' ? 'Split' : 'Unified';
              const badgeText = codeArea.columns >= 64
                ? `+${diff.added} -${diff.removed}  ·  X ${modeLabel}  ·  D Code`
                : `+${diff.added} -${diff.removed} · X ${modeLabel}`;
              drawHeaderWithRight(
                frame,
                codeArea,
                0,
                `git diff · ${diff.label}`,
                styles.heading,
                badgeText,
                styles.badge('success', PALETTE.canvas),
              );

              StraddleScrollArea(frame, viewerRect, {
                id: `ws-diff-scroll-${layout.mode}`,
                total: Math.max(1, layout.totalRows),
                renderViewport: (vpRect, offset) => {
                  drawDiffView(frame, vpRect, layout, diffExt, mono, layout.mode === 'split', offset, frame.rect.columns);
                },
              });
            } else {
              drawHeaderWithRight(
                frame,
                codeArea,
                0,
                `git diff · ${selectedFilePath || snapshot.name}`,
                styles.heading,
                'D Code',
                styles.muted,
              );
              if (!mono) paint(frame, viewerRect, styles.panel);
              putLine(frame, viewerRect, 0, diff.message, styles.panelMuted);
            }
          } else {
            drawHeaderWithRight(
              frame,
              codeArea,
              0,
              hasFiles ? selectedFilePath : 'Files',
              styles.heading,
              'D Diff',
              styles.badge('violet', PALETTE.canvas),
            );
            if (!hasFiles) {
              if (!mono) paint(frame, viewerRect, styles.panel);
              putLine(frame, viewerRect, 0, 'No readable non-sensitive files found', styles.panelMuted);
            } else {
              const preview = getFilePreview(snapshot, selectedFilePath);
              if (preview.kind === 'empty') {
                if (!mono) paint(frame, viewerRect, styles.panel);
                putLine(frame, viewerRect, 0, preview.message, styles.panelMuted);
              } else {
                const lines = preview.truncated
                  ? [...preview.lines, `… truncated at ${MAX_PREVIEW_LINES} lines`]
                  : preview.lines;
                StraddleScrollArea(frame, viewerRect, {
                  id: 'ws-code-scroll',
                  total: Math.max(1, lines.length),
                  renderViewport: (vpRect, offset) => {
                    drawCodeLines(frame, vpRect, lines, ext, mono, offset);
                  },
                });
              }
            }
          }
        }
      } else {
        const isProd = host.environment === 'production';
        putLine(frame, body, 0, 'Quickstart · Isolated Sandbox app', styles.heading);
        if (body.rows >= 6) {
          drawKeyValue(frame, body, 2, 'Current folder', snapshot ? `./${snapshot.name} untouched` : 'Untouched (not scanned)', styles, PALETTE.canvas, styles.badge('success', PALETTE.canvas));
          drawKeyValue(frame, body, 3, 'Destination', 'New folder or straddle-quickstart/* branch', styles, PALETTE.canvas);
          drawKeyValue(frame, body, 4, 'Agent', host.activeClientLabel, styles, PALETTE.canvas);
          drawKeyValue(
            frame,
            body,
            5,
            'Environment',
            isProd ? 'PRODUCTION · Sandbox only' : 'SANDBOX',
            styles,
            PALETTE.canvas,
            styles.badge(isProd ? 'warning' : 'success', PALETTE.canvas),
          );
        }
        const btnRow = Math.min(body.rows - 1, body.rows >= 8 ? 7 : 2);
        const btnLabel = isProd ? 'Switch to Sandbox & Quickstart' : 'Launch Quickstart';
        StraddleButton(frame, {
          x: body.x,
          y: body.y + btnRow,
          columns: Math.min(body.columns, widthOf(btnLabel) + 6),
          rows: 1,
        }, {
          id: 'ws-qs-launch',
          label: btnLabel,
          primary: !isProd,
          mono,
          onPress: () => requestQuickstartLaunch(host),
        });
      }

      const subItems: readonly { id: WorkspaceSubTab; label: string }[] = [
        { id: 'draft', label: 'Draft' },
        { id: 'files', label: 'Files' },
        { id: 'quickstart', label: 'Quickstart' },
      ];
      let sx = subBarRect.x;
      for (const item of subItems) {
        const w = widthOf(item.label) + (mono ? 4 : 2);
        if (sx + w > subBarRect.x + subBarRect.columns) break;
        StraddleButton(frame, { x: sx, y: subBarRect.y, columns: w, rows: 1 }, {
          id: `ws-sub-${item.id}`,
          label: item.label,
          primary: subTab === item.id,
          mono,
          onPress: () => switchSubTab(item.id, host),
        });
        sx += w + 1;
      }
    },

    getInspectorTitle(host: WorkspaceTabHost): string {
      const snapshot = host.inspectedRepo;
      if (subTab === 'quickstart') return 'ISOLATION';
      if (!snapshot) return 'PROJECT';
      if (subTab === 'files') return 'DISCOVERY';
      const state = ensureDraftState(snapshot, host.activeClient);
      const impact = computeImpact(snapshot, state);
      if (impact.changed.length > 0) return 'REVISION IMPACT';
      if (snapshot.planLog && snapshot.planLog.rows.length > 0) return 'PLAN DECISIONS';
      const chain = currentChain(snapshot, state);
      const node = chain.find(n => n.id === selectedNodeId) ?? chain[0];
      return node ? node.title.toUpperCase() : 'DRAFT';
    },

    renderInspector(frame: Frame, rect: Rect, host: WorkspaceTabHost): void {
      const snapshot = host.inspectedRepo;
      if (snapshot !== currentSnapshot || host.activeClient !== currentClient) {
        controller.syncInspectedRepo(snapshot, host.activeClient);
      }
      const mono = host.mono;
      const styles = createStraddleStyles(mono);
      const bg: Color = PALETTE.card;
      const bodyStyle: StyleInput = styles.panel;
      const labelStyle: StyleInput = mono ? { dim: true } : { fg: PALETTE.label, bg, bold: true };

      if (subTab === 'quickstart') {
        drawKeyValue(frame, rect, 0, 'Folder', snapshot ? `./${snapshot.name} untouched` : 'Current dir untouched', styles, bg);
        drawKeyValue(frame, rect, 1, 'Receipt', 'None', styles, bg);
        drawKeyValue(frame, rect, 2, 'Environment', 'Sandbox only', styles, bg, styles.badge('warning', bg));
        drawKeyValue(frame, rect, 3, 'Discard', 'Keep by default', styles, bg, styles.badge('paper', bg));
        return;
      }

      if (!snapshot) {
        drawKeyValue(frame, rect, 0, 'Status', 'Not inspected', styles, bg);
        drawKeyValue(frame, rect, 1, 'Action', 'F2 or Enter to scan', styles, bg, styles.badge('violet', bg));
        return;
      }

      if (subTab === 'files') {
        drawKeyValue(frame, rect, 0, 'Language', snapshot.facts.language.value, styles, bg);
        drawKeyValue(frame, rect, 1, 'Framework', snapshot.facts.framework.value, styles, bg);
        drawKeyValue(
          frame,
          rect,
          2,
          'SDK',
          snapshot.facts.straddleSdk ? snapshot.facts.straddleSdk.package : 'None',
          styles,
          bg,
          styles.badge(snapshot.facts.straddleSdk ? 'success' : 'muted', bg),
        );
        drawKeyValue(
          frame,
          rect,
          3,
          'Providers',
          snapshot.facts.providers.length ? snapshot.facts.providers.join(', ') : 'None',
          styles,
          bg,
        );
        drawKeyValue(frame, rect, 4, 'Files', String(snapshot.files.length), styles, bg);
        drawKeyValue(frame, rect, 5, 'Excluded', `${snapshot.facts.excluded.length} sensitive`, styles, bg);
        return;
      }

      const state = ensureDraftState(snapshot, host.activeClient);
      const impact = computeImpact(snapshot, state);
      let row = 0;

      if (impact.changed.length > 0) {
        for (const ch of impact.changed.slice(0, 6)) {
          for (const line of wrap(`${ch.label}: ${ch.from} → ${ch.to}`, Math.max(1, rect.columns))) {
            if (row >= rect.rows) break;
            putLine(frame, rect, row++, line, styles.badge('warning', bg));
          }
        }
        if (row + 1 < rect.rows) {
          row += 1;
          putLine(frame, rect, row++, 'EVENTS', labelStyle);
          for (const line of wrap(impact.eventsSummary, Math.max(1, rect.columns))) {
            if (row >= rect.rows) break;
            putLine(frame, rect, row++, line, bodyStyle);
          }
        }
        if (impact.needsDecision.length > 0 && row + 1 < rect.rows) {
          row += 1;
          putLine(frame, rect, row++, 'FOLLOW-UP', styles.badge('warning', bg));
          for (const nd of impact.needsDecision.slice(0, 3)) {
            for (const line of wrap(`${nd.label}: ${nd.reason}`, Math.max(1, rect.columns))) {
              if (row >= rect.rows) break;
              putLine(frame, rect, row++, line, bodyStyle);
            }
          }
        }
        return;
      }

      if (snapshot.planLog && snapshot.planLog.rows.length > 0) {
        const planStatus = snapshot.planState ?? 'draft';
        putLine(frame, rect, row, 'State', labelStyle);
        putRight(frame, rect, row, planStatus, styles.badge(planStatus === 'approved' ? 'success' : 'warning', bg));
        row += 2;
        for (const dr of snapshot.planLog.rows) {
          if (row >= rect.rows) break;
          const glyph = dr.kind === 'open' ? '●' : '✓';
          const num = dr.number ? `${sanitizeOneLine(dr.number)} ` : '';
          const summary = dr.answer ? `${dr.topic}: ${dr.answer}` : dr.topic;
          putLine(
            frame,
            rect,
            row++,
            `${glyph} ${num}${summary}`,
            styles.badge(dr.kind === 'open' ? 'warning' : 'muted', bg),
          );
        }
        return;
      }

      const chain = currentChain(snapshot, state);
      const node = chain.find(n => n.id === selectedNodeId) ?? chain[0];
      if (!node) return;
      putLine(frame, rect, row, `${node.stateNote} · step ${node.step}`, styles.badge('violet', bg));
      row += 2;
      const entries: readonly [string, string][] = [
        ['API', node.api],
        ['LINKS', node.linksBy],
        ['STATES', node.states],
        ['EVENTS', node.events],
        ['RULE', node.keyRule],
      ];
      for (const [k, v] of entries) {
        if (row >= rect.rows - 1) break;
        putLine(frame, rect, row++, k, labelStyle);
        for (const line of wrap(v, Math.max(1, rect.columns))) {
          if (row >= rect.rows) break;
          putLine(frame, rect, row++, line, bodyStyle);
        }
        row += 1;
      }
    },
  };

  return controller;
}
