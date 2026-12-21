import type { Frame, Key, KeyHelpEntry, Rect } from 'tui';
import type { inlineAnswer } from './choice-ask.ts';
import type { AskClientName, ClientName } from './clients.ts';
import type { RepoFacts } from './discovery.ts';
import type { runInvestigation } from './investigate.ts';
import type { PlanDecisionLog } from './plan-decisions.ts';
import type { SkillName, WizardEnvironment } from './programs.ts';
import type { loadReceipt } from './receipt.ts';
import type { RevisionImpact } from './revision.ts';
import type { Input, Output } from './terminal.ts';
import type { IntegrationModel, ProductSelection, TopologyUsage } from './tui-models.ts';
import type { BadgeTone } from './tui-theme.ts';

export type WorkspaceSubTab = 'draft' | 'files' | 'quickstart';
export type InvestigateSubTab = 'playbooks' | 'live' | 'outcomes';

export interface DraftViewState {
  readonly model: IntegrationModel;
  readonly products: ProductSelection;
  readonly usage?: TopologyUsage | null;
  readonly impact?: RevisionImpact;
  readonly planLog?: PlanDecisionLog;
  readonly planState?: string;
  readonly dirty: boolean;
  readonly facts?: RepoFacts;
}

export interface WorkbenchLaunchRequest {
  readonly title: string;
  readonly skill: SkillName;
  readonly args: readonly string[];
  readonly homeId: string;
  readonly gate: string;
  readonly projectScoped?: boolean;
  readonly commandPreview?: string;
}

export interface WorkbenchRepoSnapshot {
  readonly root: string;
  readonly name: string;
  readonly stack: string;
  readonly facts: RepoFacts;
  readonly receipt: ReturnType<typeof loadReceipt>;
  readonly planLog?: PlanDecisionLog;
  readonly planState?: string;
  readonly hasResumeWork: boolean;
  readonly resumeSummary?: string;
  readonly files: readonly string[];
  readonly exclude: readonly string[];
}

export interface WorkbenchHostOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly environment?: WizardEnvironment;
  readonly bundlePath?: string;
  readonly ask: (
    question: string,
    client: AskClientName,
    signal?: AbortSignal,
    onChunk?: (text: string) => void,
  ) => ReturnType<typeof inlineAnswer>;
  readonly run: (args: string[], project?: string) => Promise<void>;
  readonly openUrl?: (url: string) => boolean | void;
  readonly cli?: Parameters<typeof runInvestigation>[0]['cli'];
  readonly inspectRepo?: (repo: string, env: NodeJS.ProcessEnv) => WorkbenchRepoSnapshot;
}

export interface WorkspaceTabHost {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly environment: WizardEnvironment;
  readonly activeClient: ClientName | null;
  readonly activeClientLabel: string;
  readonly inspectedRepo: WorkbenchRepoSnapshot | null;
  readonly mono: boolean;
  readonly requestFocus: (id: string) => void;
  readonly requestInspect: (destSubTab: WorkspaceSubTab) => void;
  readonly requestLaunch: (req: WorkbenchLaunchRequest) => void;
  readonly requestPrivacy: () => void;
  readonly requestAddCapability: () => void;
  readonly requestSandboxSwitch: (actionLabel: string, onConfirm: () => void) => void;
  readonly showToast: (text: string, tone?: BadgeTone) => void;
  readonly setDiffModeActive: (active: boolean) => void;
}

export interface WorkspaceTabController {
  getSubTab(): WorkspaceSubTab;
  setSubTab(sub: WorkspaceSubTab): void;
  isDraftDirty(): boolean;
  revertDraft(): boolean;
  isDiffMode(): boolean;
  syncInspectedRepo(snapshot: WorkbenchRepoSnapshot | null, activeClient: ClientName | null): void;
  getDefaultFocusId(inspected: boolean): string;
  getFooterEntries(host: WorkspaceTabHost): readonly KeyHelpEntry[];
  getFooterRightHint(): { text: string; tone?: BadgeTone };
  handleKey(key: Key, frame: Frame, host: WorkspaceTabHost): boolean;
  renderBody(frame: Frame, rect: Rect, host: WorkspaceTabHost): void;
  renderInspector(frame: Frame, rect: Rect, host: WorkspaceTabHost): void;
  getInspectorTitle(host: WorkspaceTabHost): string;
}

export interface WorkbenchRunOptions extends WorkbenchHostOptions {
  readonly input?: Input;
  readonly output?: Output;
  readonly workspaceTab: WorkspaceTabController;
  readonly inspectRepo: (repo: string, env: NodeJS.ProcessEnv) => WorkbenchRepoSnapshot;
}
