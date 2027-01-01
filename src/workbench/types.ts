import type { Frame, Key, KeyHelpEntry, Rect } from 'tui';
import type { AddCapability } from '../add.ts';
import type { AgentReadiness } from '../agent-choice.ts';
import type { AskClientName, ClientName } from '../clients.ts';
import type { inlineAnswer } from '../choice-ask.ts';
import type { DeliveryDecision } from '../delivery.ts';
import type { RepoFacts, StraddleUsage } from '../discovery.ts';
import type { LiveLookupScopeInfo, OutcomeSubmitPayload, QuickstartSubmitPayload } from '../interactive-models.ts';
import type { PlanDecisionLog } from '../plan-decisions.ts';
import type { WizardEnvironment } from '../programs.ts';
import type { Receipt } from '../receipt.ts';
import type {
  ReconcilePreview, ReconcileRunResult, ReconcileSubmitPayload, ReconcileSyncPayload, ReconcileSyncResult,
} from '../reconcile.ts';
import type { OutcomeCatalog } from '../test-scenarios.ts';
import type { ShellFocusController, ShellToast } from '../tui-shell.ts';

export type AddCapabilitySlug = AddCapability;
export type WorkspaceSubTab = 'draft' | 'files' | 'quickstart' | 'outcomes';
export type ClientMcpMethod = 'CLI' | 'JSON' | 'session' | 'manual' | 'none';

export interface WorkbenchLaunchRequest {
  readonly id: string;
  readonly title: string;
  readonly args: readonly string[];
  readonly projectScoped: boolean;
  readonly dir?: string;
  readonly skillName?: string;
  readonly report?: string;
  // What starts without another prompt once this is approved.
  readonly unprompted?: string;
  readonly approveLabel?: string;
}

export interface WorkbenchRepoSnapshot {
  readonly root: string;
  readonly facts: RepoFacts;
  readonly usage: StraddleUsage | null;
  readonly receipt: Receipt | null;
  readonly receiptKind: 'none' | 'found' | 'invalid';
  readonly planLog: PlanDecisionLog;
  readonly approvedPlanHash: string | null;
  readonly delivery: DeliveryDecision;
  readonly excludePatterns: readonly RegExp[];
  readonly excludedPaths: ReadonlySet<string>;
  readonly files: readonly string[];
  readonly capabilities: ReadonlySet<AddCapabilitySlug>;
}

// Work the developer filled in and started in a tab. It runs in this process, so what they typed never becomes a
// command-line argument.
export type WorkbenchTask = { readonly repo: string; readonly client?: ClientName } & (
  | { readonly kind: 'quickstart'; readonly payload: QuickstartSubmitPayload }
  | { readonly kind: 'test'; readonly payload: OutcomeSubmitPayload }
);

export interface ReconcileHost {
  readonly previewReconcile: (payload: ReconcileSubmitPayload) => ReconcilePreview;
  readonly executeReconcile: (payload: ReconcileSubmitPayload, signal: AbortSignal) => Promise<ReconcileRunResult>;
  readonly previewReconcileSync: (payload: ReconcileSyncPayload) => ReconcilePreview;
  readonly executeReconcileSync: (payload: ReconcileSyncPayload, signal: AbortSignal) => Promise<ReconcileSyncResult>;
}

export interface WorkbenchHostOptions extends ReconcileHost {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly environment?: WizardEnvironment;
  readonly ask: (
    question: string,
    client: AskClientName,
    signal: AbortSignal,
    onUpdate: (text: string) => void,
    confirmDownload: () => Promise<boolean>,
  ) => ReturnType<typeof inlineAnswer>;
  readonly run: (args: string[], project?: string) => Promise<void>;
  readonly runTask?: (task: WorkbenchTask) => Promise<void>;
  readonly platformScope?: () => LiveLookupScopeInfo;
  readonly loadOutcomeCatalog?: () => OutcomeCatalog;
  readonly bootstrapSkills?: (signal: AbortSignal) => Promise<void>;
  readonly openUrl?: (url: string) => boolean | void;
  readonly inspectRepo?: (repo: string) => WorkbenchRepoSnapshot;
  readonly detectAgents?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<readonly AgentReadiness[]>;
  readonly verifySandboxKey?: (key: string) => Promise<{ ok: true; access: string } | { ok: false; reason: string }>;
  readonly saveSandboxKey?: (key: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
  readonly checkSandboxKeyStatus?: () => Promise<'connected' | 'not-set' | 'unknown'>;
}

export interface FilesViewContext {
  readonly snapshot: WorkbenchRepoSnapshot | null;
  readonly mono: boolean;
  readonly focus: ShellFocusController;
  readonly onRequestInspect: () => void;
  readonly onRequestAddCapability: () => void;
  readonly onDiffModeChange: (active: boolean) => void;
  readonly onToast: (toast: ShellToast) => void;
}

export interface FilesViewController {
  resetForSnapshot(snapshot: WorkbenchRepoSnapshot | null): void;
  isDiffMode(): boolean;
  isNarrowCodeView(): boolean;
  footerEntries(): readonly KeyHelpEntry[];
  // Where Esc goes inside the view, when it does not leave it.
  escapeLabel(): string | undefined;
  selectedPath(): string | undefined;
  inspectorTitle(snapshot: WorkbenchRepoSnapshot | null): string;
  render(frame: Frame, rect: Rect, ctx: FilesViewContext): void;
  renderInspector(frame: Frame, rect: Rect, snapshot: WorkbenchRepoSnapshot | null, mono: boolean): void;
  handleKey(key: Key, frame: Frame, ctx: FilesViewContext): boolean;
}
