import { BINARY, CLIENT_LABEL, clientSetupCatalog, type ClientName, type PickerDetection } from './clients.ts';
import { WEBHOOK_GUIDE, detectedDeliveries, type Delivery, type DeliveryDecision } from './delivery.ts';
import type { StraddleSdk } from './discovery.ts';
import { planChoice, type PlanDecisionLog } from './plan-decisions.ts';
import { CHOICE_VALUES, type Choices, type DeliverySource, type Mode, type Receipt, type SdkSource } from './receipt.ts';
import { eventScopeForProducts, type DraftSnapshot, type SdkRecommendation } from './revision.ts';
import { modelMatches, workspaceIntegrationType, type Access, type CliWorkspace } from './sandbox.ts';

export const fields = ['products', 'integrationType', 'sdk', 'notificationPath', 'client', 'mode'] as const;
export type Field = typeof fields[number];
export type AgentChoice = ClientName | 'existing';
export type Answers = Choices & { client: AgentChoice; mode: Mode };
export const labels: Readonly<Record<Field, string>> = {
  products: 'Products', integrationType: 'Business model', sdk: 'SDK', notificationPath: 'Payment updates',
  client: 'Coding agent', mode: 'Handoff',
};
const values: { [K in Exclude<Field, 'client'>]: readonly Answers[K][] } = {
  ...CHOICE_VALUES,
  notificationPath: CHOICE_VALUES.notificationPath.filter((value): value is Delivery => value !== 'not decided'),
  mode: ['manual', 'auto'],
};
export const names: Readonly<Record<Answers[Field], string>> = {
  charges: 'Charges', payouts: 'Payouts only', 'charges and payouts': 'Charges and payouts', 'not decided': 'Decide with my agent',
  direct: 'Direct', SaaS: 'SaaS platform', marketplace: 'Marketplace',
  TypeScript: 'TypeScript', Python: 'Python', Ruby: 'Ruby', 'C#': 'C#', Go: 'Go',
  'webhook endpoint': 'Webhook endpoint', 'FIFO endpoint': 'FIFO endpoint', 'polling endpoint': 'Polling endpoint',
  ...CLIENT_LABEL, existing: 'Existing agent', auto: 'Launch agent', manual: 'Use existing session',
};

export interface Item { label: string; hint?: string; detail?: string; help?: string; tag?: string }
export type DetectedSdk = Exclude<Choices['sdk'], 'not decided'>;
export const SDK_FOR_LANGUAGE: Readonly<Record<string, DetectedSdk>> = {
  TypeScript: 'TypeScript',
  JavaScript: 'TypeScript',
  Python: 'Python',
  Ruby: 'Ruby',
  'C#': 'C#',
  Go: 'Go',
};

function sdkFromDeclared(sdk: StraddleSdk | null | undefined): DetectedSdk | undefined {
  if (!sdk) return undefined;
  const pkg = sdk.package.trim();
  const pkgLower = pkg.toLowerCase();
  const manifest = sdk.manifest.replaceAll('\\', '/').toLowerCase();
  const base = manifest.slice(manifest.lastIndexOf('/') + 1);
  if (pkgLower === '@straddlecom/straddle') return 'TypeScript';
  if (/(?:^|\/)straddle-go(?:\/|$)/.test(pkgLower)) return 'Go';
  if (pkg === 'Straddle' || (pkgLower === 'straddle' && base.endsWith('.csproj'))) return 'C#';
  if (pkgLower === 'straddle') {
    if (base === 'gemfile' || base === 'gemfile.lock' || base.endsWith('.gemspec')) return 'Ruby';
    if (
      base === 'pyproject.toml'
      || base === 'pipfile'
      || base === 'setup.py'
      || base === 'setup.cfg'
      || base === 'poetry.lock'
      || base === 'uv.lock'
      || /^requirements(?:[-._a-z0-9]*)?\.txt$/.test(base)
    ) {
      return 'Python';
    }
  }
  return undefined;
}

export function detectSdkForContext(
  context: Pick<Receipt['context'], 'language' | 'straddleSdk'>,
): DetectedSdk | undefined {
  if (context.language.source !== 'developer') {
    const declared = sdkFromDeclared(context.straddleSdk);
    if (declared) return declared;
  }
  return Object.hasOwn(SDK_FOR_LANGUAGE, context.language.value)
    ? SDK_FOR_LANGUAGE[context.language.value]
    : undefined;
}

export function initialDraftAnswers(
  context: Receipt['context'],
  planLog: PlanDecisionLog,
  delivery: DeliveryDecision,
  approvedHash: string | null | undefined,
  revisionFor: string | undefined,
) {
  const pending = approvedHash && revisionFor === approvedHash ? context.choices : null;
  const settled = pending ? undefined : planLog.settled;
  const savedModel = planChoice('integrationType', settled?.integrationType);
  const savedSdk = planChoice('sdk', settled?.sdk);
  const developerSdk = context.sdkSource !== 'detected' ? context.choices?.sdk : undefined;
  const options: DraftOptions = {
    notificationSource: delivery.source,
    detectedDeliveries: detectedDeliveries(context.straddleUsage),
    sdkSource: savedSdk || developerSdk ? 'developer' : 'detected',
  };
  return {
    savedModel, pendingRevision: Boolean(pending), options,
    answers: {
      products: planChoice('products', settled?.products) ?? context.choices?.products,
      integrationType: savedModel ?? context.choices?.integrationType,
      sdk: pending?.sdk ?? savedSdk ?? developerSdk ?? detectSdkForContext(context),
      notificationPath: delivery.value ?? undefined,
    },
  };
}

export interface DraftOptions {
  fixedBaseline?: boolean;
  notificationSource?: DeliverySource;
  detectedDeliveries?: readonly Delivery[];
  sdkSource?: SdkSource;
}

const statusLabel = { ready: 'Can start here', 'needs-setup': 'Needs setup', 'not-found': 'Not found' };
const setupTitle = 'Install or configure an agent';

export function agentPicker({ agents, antigravityApp }: PickerDetection, current?: AgentChoice) {
  const items: (Item & { value: AgentChoice | 'catalog' })[] = [];
  for (const status of ['ready', 'needs-setup'] as const) {
    for (const agent of agents) {
      if (agent.status !== status) continue;
      items.push({
        value: agent.name, label: agent.label, tag: statusLabel[status],
        hint: agent.actionsHint, detail: agent.setupReason ?? undefined,
      });
    }
  }
  items.push({
    value: 'existing', label: 'Use an existing agent',
    hint: antigravityApp.detected
      ? 'Google Antigravity app detected. Paste the handoff there or in another agent. Launch requires the agy CLI.'
      : 'Copy the handoff to any compatible coding agent. Wizard starts nothing.',
  }, {
    value: 'catalog', label: setupTitle,
    hint: 'Search setup instructions. Browsing makes no changes.',
  });
  const missing = agents.find(a => a.name === current && a.status === 'not-found');
  if (missing) items.push({ value: missing.name, label: missing.label, tag: statusLabel[missing.status], hint: missing.actionsHint });
  const selected = items.findIndex(item => item.value === current);
  return { title: 'Where do you want to work?', items, selected, index: Math.max(0, selected) };
}

export function setupCatalog({ agents, antigravityApp }: PickerDetection, env?: NodeJS.ProcessEnv) {
  const items = clientSetupCatalog(env).map(entry => {
    const agent = agents.find(a => a.name === entry.id);
    const tag = entry.kind === 'app' ? antigravityApp.detected ? 'Detected' : 'Not detected'
      : entry.kind === 'portable' ? 'Handoff' : statusLabel[agent?.status ?? 'not-found'];
    const detail = entry.kind === 'app' ? antigravityApp.detail : agent?.setupReason;
    const lines = [
      [tag, agent?.version, detail].filter(Boolean).join(' · '),
      entry.summary, entry.supportedActions, '', ...entry.installSteps, ...entry.notes,
    ];
    const hint = agent ? `${BINARY[agent.name]} · ${entry.summary}` : entry.summary;
    return { label: entry.label, tag, hint, lines };
  });
  return { title: setupTitle, items };
}

export class IntegrationDraft {
  readonly answers: { -readonly [K in keyof Answers]?: Answers[K] };
  readonly highlights: Partial<Record<Field, number>> = {};
  notificationSource: DeliverySource;
  sdkSource: SdkSource;
  private readonly detectedDeliveries: ReadonlySet<Delivery>;
  active: Field | 'review';
  origin?: Field | 'review';
  private detectedModel = false;
  private readonly baseline;

  constructor(answers: Partial<Answers>, options?: DraftOptions) {
    this.answers = answers;
    this.notificationSource = options?.notificationSource ?? (answers.notificationPath ? 'developer' : 'default');
    this.sdkSource = options?.sdkSource ?? (answers.sdk ? 'developer' : 'detected');
    this.detectedDeliveries = new Set(options?.detectedDeliveries ?? []);
    this.baseline = {
      fixed: options?.fixedBaseline,
      answers: { ...answers }, sdkSource: this.sdkSource, notificationSource: this.notificationSource, detectedModel: false,
    };
    this.active = this.next();
  }
  private next(): Field | 'review' {
    return fields.find((key) => !this.answers[key]) ?? 'review';
  }

  recordBaseline<K extends Field>(key: K) {
    if (this.baseline.fixed || this.baseline.answers[key] !== undefined || this.answers[key] === undefined) return;
    this.baseline.answers[key] = this.answers[key];
    if (key === 'sdk') this.baseline.sdkSource = this.sdkSource;
    if (key === 'integrationType') this.baseline.detectedModel = this.detectedModel;
  }

  setDefaultAgent(client: AgentChoice | undefined) {
    if (this.answers.client === this.baseline.answers.client) this.answers.client = client;
    this.baseline.answers.client = client;
  }

  initialSnapshot(language: string, framework: string): DraftSnapshot {
    return { language, framework, answers: this.baseline.answers, sdkSource: this.baseline.sdkSource };
  }

  get dirty() {
    return this.sdkSource !== this.baseline.sdkSource || fields.some(key => {
      if (key === 'sdk' && this.sdkSource === 'detected') return false;
      if (key === 'integrationType' && this.baseline.detectedModel) return !this.detectedModel && !!this.answers.integrationType;
      return this.answers[key] !== this.baseline.answers[key];
    });
  }

  revert(context: Receipt['context'], access: Access | undefined, workspace?: CliWorkspace) {
    for (const key of fields) {
      if (this.baseline.answers[key] === undefined) delete this.answers[key];
      delete this.highlights[key];
    }
    Object.assign(this.answers, this.baseline.answers);
    this.sdkSource = this.baseline.sdkSource;
    this.notificationSource = this.baseline.notificationSource;
    this.detectedModel = this.baseline.detectedModel;
    if (!this.baseline.fixed && this.sdkSource === 'detected') this.setDetectedSdk(detectSdkForContext(context));
    if (this.detectedModel) this.setAccess(access, workspace);
    if (this.active === 'review') this.active = this.next();
  }

  setAccess(access: Access | undefined, workspace?: CliWorkspace) {
    const detected = workspace ? workspaceIntegrationType(workspace) : access === 'Direct' ? 'direct' : undefined;
    if (this.detectedModel && this.answers.integrationType !== detected) {
      delete this.answers.integrationType;
      this.detectedModel = false;
    }
    const model = this.answers.integrationType;
    if (detected && (!model || model === 'not decided')) {
      this.answers.integrationType = detected;
      this.detectedModel = true;
      this.recordBaseline('integrationType');
      delete this.highlights.integrationType;
      if (this.origin === 'integrationType') this.origin = undefined;
      if (this.active === 'integrationType' && !this.back()) this.active = this.next();
    }
    if (this.active === 'review') this.active = this.next();
  }

  setDetectedSdk(sdk: Choices['sdk'] | undefined) {
    if (this.sdkSource === 'developer' && this.answers.sdk) return;
    if (this.answers.sdk === sdk && this.sdkSource === 'detected') return;
    if (sdk) {
      this.answers.sdk = sdk;
      this.sdkSource = 'detected';
      this.recordBaseline('sdk');
      delete this.highlights.sdk;
      if (this.origin === 'sdk') this.origin = undefined;
      if (this.active === 'sdk' && !this.back()) this.active = this.next();
    } else {
      delete this.answers.sdk;
      this.sdkSource = 'detected';
      delete this.highlights.sdk;
      if (this.active === 'review') this.active = this.next();
    }
  }

  jump(to: Field) {
    if (this.active === to) return;
    if (to === this.origin) this.origin = undefined;
    else this.origin ??= this.active;
    this.active = to;
  }

  back() {
    if (!this.origin) return false;
    this.active = this.origin === 'review' ? this.next() : this.origin;
    this.origin = undefined;
    return true;
  }

  chooseAgent(client: AgentChoice) {
    if (client === 'existing') {
      this.answers.mode = 'manual';
      delete this.highlights.mode;
      if (this.origin === 'mode') this.origin = undefined;
    } else if (this.answers.client === 'existing') {
      delete this.answers.mode;
    }
    this.answers.client = client;
    this.recordBaseline('client');
    this.recordBaseline('mode');
    if (!this.back()) this.active = this.next();
  }

  choose<K extends keyof typeof values>(key: K, index: number) {
    const answer = values[key][index];
    if (!answer) return;
    if (key === 'integrationType') this.detectedModel = false;
    if (key === 'notificationPath') this.notificationSource = 'developer';
    if (key === 'sdk') this.sdkSource = 'developer';
    if (key === 'mode' && answer === 'auto' && this.answers.client === 'existing') {
      delete this.answers.client;
      delete this.highlights.client;
    }
    this.answers[key] = answer;
    this.recordBaseline(key);
    this.highlights[key] = index;
    if (!this.back()) this.active = this.next();
  }

  summary() {
    return fields.map((key) => {
      const value = this.answers[key];
      if (key === 'sdk') {
        const sdk = value as Answers['sdk'] | undefined;
        const tag = !sdk ? 'Choose'
          : sdk === 'not decided' ? 'Open'
            : this.sdkSource === 'detected' ? `${names[sdk]} (detected)`
              : names[sdk];
        return { label: labels[key], tag };
      }
      if (key === 'notificationPath') {
        const delivery = value as Answers['notificationPath'] | undefined;
        const tag = !delivery ? 'Choose'
          : delivery === 'not decided' ? 'Open'
            : delivery === 'webhook endpoint' && this.notificationSource === 'default' ? 'Webhook (default)'
              : this.notificationSource === 'detected' ? `${names[delivery]} · In your code`
                : this.notificationSource === 'plan' ? `${names[delivery]} · Plan`
                  : names[delivery];
        return { label: labels[key], tag };
      }
      const tag = value === 'not decided' ? 'Open' : value === 'charges and payouts' ? 'Both' : value ? names[value] : 'Choose';
      return { label: labels[key], tag };
    });
  }

  complete(): Answers | null {
    const { products, integrationType, sdk, notificationPath, client, mode } = this.answers;
    return products && integrationType && sdk && notificationPath && client && mode
      ? { products, integrationType, sdk, notificationPath, client, mode } : null;
  }

  snapshot(language: string, framework: string): DraftSnapshot {
    return {
      language,
      framework,
      answers: { ...this.answers },
      sdkSource: this.sdkSource,
    };
  }

  editor(
    key: keyof typeof values,
    recommendation: SdkRecommendation | null = null,
    access?: Access,
  ) {
    const { products, client, sdk } = this.answers;
    const events = eventScopeForProducts(products);
    const suggestedSdk = recommendation?.sdk;
    const recommendationHint = recommendation
      ? (recommendation.reason.endsWith('.') ? recommendation.reason : `${recommendation.reason}.`)
      : '';
    const agent = client && client !== 'existing' ? names[client] : 'your coding agent';
    const titles: Record<keyof typeof values, string> = {
      products: 'Which payments will you support?', integrationType: 'Whose payments will you handle?',
      sdk: 'Which SDK will your app use?', notificationPath: 'Payment updates (Advanced)',
      mode: `How will you use ${agent}?`,
    };
    const items = values[key].map((value): Item => {
      const label = names[value];
      switch (value) {
        case 'not decided':
          return { label, hint: 'Leave this open for the planning interview.', detail: 'Your agent will ask before implementing it.' };
        case 'charges': return { label, hint: 'Customer  ── payment ──▶  Business', detail: 'Collect Pay by Bank payments from customers. Your app will handle charge events.' };
        case 'payouts': return { label, hint: 'Customer  ◀── payout ───  Business', detail: `Send money${sdk && sdk !== 'not decided' ? ` with the ${sdk} SDK` : ''}. Handle payout events instead of charge events.` };
        case 'charges and payouts': return { label, hint: 'Customer  ◀────────────▶  Business', detail: `Collect Pay by Bank charges and send payouts (for example, paying suppliers). Plan for ${eventScopeForProducts(value)}.` };
        case 'direct': case 'SaaS': case 'marketplace': {
          const tag = access ? modelMatches(access, value) ? `${access} access` : 'Key mismatch' : undefined;
          if (value === 'direct') return { label, tag, hint: 'You handle payments for your own business.', detail: 'Your app acts on your own Straddle account.' };
          if (value === 'SaaS') return { label, tag, hint: 'You handle payments for other businesses.', detail: 'Your agent will plan how to onboard those businesses and associate payments with their accounts.' };
          return { label, tag, hint: 'You move money between parties you onboard.', detail: 'Your agent will ask which party owns each account and how funds move between them.' };
        }
        case 'webhook endpoint': return {
          label,
          tag: this.detectedDeliveries.has('webhook endpoint') ? 'In your code' : 'Default',
          hint: 'Default. Straddle sends one signed HTTP POST per event to your public HTTPS endpoint.',
          detail: events,
          help: `Default for most apps. Verify each signed HTTP POST and ignore duplicate events. Guide: ${WEBHOOK_GUIDE}`,
        };
        case 'FIFO endpoint': return {
          label,
          tag: this.detectedDeliveries.has('FIFO endpoint') ? 'In your code' : 'Advanced',
          hint: 'Advanced. Straddle sends ordered batches to your public HTTPS endpoint.',
          detail: events,
          help: 'First in, first out. Choose when strict ordered delivery matters more than throughput. Store all events in a batch before acknowledging it; a rejected batch delays later updates. If your app can’t accept inbound HTTPS requests, use Polling endpoint instead.',
        };
        case 'polling endpoint': return {
          label,
          tag: this.detectedDeliveries.has('polling endpoint') ? 'In your code' : 'Advanced',
          hint: 'Advanced. Your app pulls ordered event batches over outbound HTTPS. No public URL needed.',
          detail: events,
          help: 'Choose when your app can make outbound HTTPS requests but cannot expose a public HTTPS endpoint (such as behind a firewall or in a batch worker). Commit the offset after storing each batch. Never poll individual payment endpoints for status.',
        };
        case 'manual': return { label, hint: `Copy the handoff into your conversation with ${agent}.`, detail: 'Wizard starts no session. Return if you want Wizard to check the saved files.' };
        case 'auto': return { label, hint: client === 'existing' ? 'Choose an agent to launch in this terminal.' : `Start ${agent} in this terminal after review.`, detail: 'You still approve the plan and each Sandbox write in the agent.' };
        default: return {
          label,
          tag: value === suggestedSdk ? recommendation?.shortLabel : undefined,
          hint: value === suggestedSdk ? recommendationHint : `Use the ${label} SDK for the service that handles payments.`,
          detail: 'Your agent will plan for this SDK. Nothing is installed yet.',
        };
      }
    });
    const selected = values[key].findIndex((value) => value === this.answers[key]);
    const preferred = key === 'sdk' ? values.sdk.findIndex((v) => v === suggestedSdk)
      : key === 'integrationType' && access === 'Embed' ? values.integrationType.indexOf('SaaS') : -1;
    const index = this.highlights[key] ?? (selected >= 0 ? selected : Math.max(preferred, 0));
    return { title: titles[key], items, index, selected };
  }
}
