import type { DecisionKind } from './plan-decisions.ts';

export interface CompanionFlowStep {
  id: string;
  title: string;
  detail: string;
  object?: string;
}

export interface CompanionOption {
  id: string;
  label: string;
  summary?: string;
  tradeoffs?: string[];
  steps: CompanionFlowStep[];
}

export interface CompanionQuestion {
  id: string;
  number?: string;
  title: string;
  prompt: string;
  recommendedOptionId?: string;
  options: CompanionOption[];
}

export interface CompanionDecisionRow {
  number: string;
  topic: string;
  choice: string;
  source: string;
  kind: DecisionKind;
}

export type CompanionPlanViewState =
  | 'missing'
  | 'draft'
  | 'blocked'
  | 'approved'
  | 'modified-after-approval'
  | 'missing-hash'
  | 'skipped';

export interface CompanionPlanSnapshot {
  state: CompanionPlanViewState;
  label: string;
  approvalHash: string | null;
  detail: string;
  planPath: string;
  visualPath: string;
  visualExists: boolean;
}

export type CompanionConnectionState =
  | 'pending'
  | 'connected'
  | 'disconnected'
  | 'declined';

export interface CompanionPendingSelectionView {
  revision: number;
  questionId: string;
  optionId: string;
  optionLabel: string;
}

export interface CompanionViewSnapshot {
  runId: string;
  client: string;
  clientLabel: string;
  sessionShort: string;
  repoPath: string;
  repoName: string;
  connection: CompanionConnectionState;
  disconnectedBy?: 'agent' | 'wizard' | 'process-exited';
  disconnectReason?: string;
  revision: number;
  question: CompanionQuestion | null;
  previewOptionId: string | null;
  previewSeq: number;
  pendingSelection: CompanionPendingSelectionView | null;
  notice: string | null;
  plan: CompanionPlanSnapshot;
  decisions: readonly CompanionDecisionRow[];
}

export type CompanionSelectResult =
  | { accepted: true; revision: number; optionId: string }
  | { accepted: false; reason: string; snapshot: CompanionViewSnapshot };

export interface CompanionWorkbenchHost {
  initialSnapshot(): CompanionViewSnapshot;
  subscribe(listener: (snapshot: CompanionViewSnapshot) => void): () => void;
  select(renderedRevision: number, optionId: string): CompanionSelectResult;
  refresh(): CompanionViewSnapshot;
  disconnect(reason?: string): void;
}

export interface CompanionDisclosureRequest {
  runId: string;
  client: string;
  clientLabel: string;
  sessionShort: string;
  repoPath: string;
  repoName: string;
}

export interface CompanionUiOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  plain?: boolean;
  noColor?: boolean;
}
