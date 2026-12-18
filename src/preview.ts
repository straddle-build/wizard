import { basename, extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  detectAgentReadiness, launchingAgent, loadAgentPreference, resolveAgent, saveAgentPreference,
} from './agent-choice.ts';
import { askHandoffLines, askPermissionNotice } from './ask.ts';
import {
  ASK_NOTICE, askAboutChoice, askableChoice, inlineAnswer, inlineNoAgentMessage, optionNames, resolveInlineAsk,
  type InlineOptions,
} from './choice-ask.ts';
import { bundleLabel } from './bundle.ts';
import { CLIENT_LABEL, LOGIN_COMMAND, detectPickerAgents, type AskClientName, type ClientState, type Handoff, type PickerDetection } from './clients.ts';
import { wizardCommandPrefix } from './command.ts';
import { deliveryLines, detectedDeliveries, persistDelivery, repoDelivery, resolveDelivery, savedDelivery, type Delivery, type SavedDelivery } from './delivery.ts';
import type { RepoFacts } from './discovery.ts';
import { agentPicker, detectSdkForContext, fields, IntegrationDraft, labels, setupCatalog, type Answers, type Field } from './integration-draft.ts';
import { diagnoseSavedStop, privacyLines, resume, retryStep, savedStatus, start, type JourneyOptions } from './journey.ts';
import { openFile, writeLog } from './log.ts';
import { planChoice } from './plan-decisions.ts';
import { INTEGRATION_PLAN, MIGRATION_PLAN, programSkills, type ProgramName, type SkillName, type WizardEnvironment } from './programs.ts';
import { planApprovalStatus, stepRecord } from './progress.ts';
import { isAdoptedReceipt, loadReceipt, type Choices, type DeliverySource, type Receipt, type SdkSource } from './receipt.ts';
import { formatProgramRunStatus, formatRunStatus, formatStopRecoveryLines } from './recovery.ts';
import { computeRevisionImpact, formatRevisionLines, onboardingOverview, sdkRecommendation, type DraftSnapshot } from './revision.ts';
import { modelMatches, sandboxEnv, type SandboxSession } from './sandbox.ts';
import { discardPending } from './terminal.ts';
import { sanitize } from './tui.ts';
import { Prompter, type Option } from './ui.ts';
import type { CheckMessage } from './workspace-check.ts';
import { connectSandbox, connectionLabel, type Connection, type PendingSteps } from './workspace-sandbox.ts';
import { clean, formatBody, type Action, type BodyLine, type Page, type PagePatch, type Screen, type View } from './workspace-screen.ts';

export type LaunchChoice = 'start' | 'stop' | 'edit';
export type ResultAction =
  | { readonly kind: 'retry'; readonly repo: string; readonly reconnectSandbox: boolean; readonly step?: SkillName }
  | { readonly kind: 'edit'; readonly repo: string };

export class Workspace extends Prompter {
  private readonly screen: Screen;
  readonly section?: string;
  private environment: WizardEnvironment;

  setEnvironment(environment: WizardEnvironment) {
    this.environment = environment;
  }
  private lifecycle: 'initial' | 'active' | 'released' = 'initial';
  private repo = '';
  private stack = '';
  private blocks: BodyLine[] = [];
  private reviewing = false;
  private summary?: Page['summary'];
  private notice?: string;
  private printOnExit?: string;
  private facts?: RepoFacts;
  private readinessDetails?: readonly string[];
  checked?: ClientState;
  sandbox?: SandboxSession;
  logAvailable = false;
  constructor(screen: Screen, section?: string, environment: WizardEnvironment = 'sandbox') {
    super(process.stdin, process.stdout, true);
    this.section = section;
    this.environment = environment;
    this.screen = screen;
  }

  private interrupt = () => {
    this.release();
    if (!process.listenerCount('SIGINT')) process.exit(130);
  };

  release() {
    this.screen.release();
    if (this.lifecycle === 'active') this.lifecycle = 'released';
    process.off('SIGINT', this.interrupt);
    if (this.section) {
      const text = this.printOnExit ?? formatBody(this.takeBlocks(), super.reportLook?.width ?? 80).join('\n');
      this.printOnExit = undefined;
      if (text) super.say(text);
    }
  }

  override get look() { return null; }
  override get reportLook() { return super.reportLook ?? { width: 80, color: false }; }
  override say(line = '') { this.blocks.push(...sanitize(line).split('\n')); }
  override sayMarkdown(text: string) { this.blocks.push({ markdown: sanitize(text) }); }

  private takeBlocks() {
    const blocks = this.blocks;
    this.blocks = [];
    const blank = (block: BodyLine | undefined) => typeof block === 'string' && !block.trim();
    while (blocks.length && blank(blocks[0])) blocks.shift();
    while (blocks.length && blank(blocks.at(-1))) blocks.pop();
    return blocks;
  }

  private body(blocks: BodyLine[]): Pick<Page, 'lines' | 'blocks'> {
    return blocks.some((block) => typeof block !== 'string')
      ? { lines: [], blocks }
      : { lines: blocks as string[] };
  }

  private page(view: View): Page {
    return {
      project: clean(basename(this.repo)), stack: this.stack, lines: [], items: [], index: 0,
      section: this.section, environment: this.environment, summary: this.summary, notice: this.notice, ...view
    };
  }

  private async show(page: Page): Promise<Action> {
    if (this.lifecycle !== 'active') {
      process.prependListener('SIGINT', this.interrupt);
      if (!(this.lifecycle === 'initial' && page.kind === 'home')) await discardPending(process.stdin);
      this.lifecycle = 'active';
    } else {
      await this.screen.discardInput?.();
    }
    return new Promise((resolve) => this.screen.show(page, resolve));
  }

  update(patch: PagePatch) {
    this.screen.update?.(patch);
  }

  private async answer(
    question: string, opts: InlineOptions, title: string,
    active?: { controller: AbortController; busy: () => void; streaming: () => boolean; setStreaming: (value: boolean) => void },
  ) {
    const controller = active?.controller ?? new AbortController();
    let localStreaming = true;
    const setStreaming = active?.setStreaming ?? ((value: boolean) => { localStreaming = value; });
    const streaming = active?.streaming ?? (() => localStreaming);
    const busy = active?.busy ?? (() => {
      setStreaming(true);
      this.screen.show(this.page({
        kind: 'busy', title, spinner: true, detour: true, notice: 'Esc to return',
      }), () => {
        setStreaming(false);
        controller.abort();
      });
    });
    if (!active) busy();
    try {
      return await inlineAnswer(question, opts, controller.signal, async () => {
        setStreaming(false);
        const action = await this.show(this.page({
          kind: 'menu', title: 'Download the Straddle skills?', detour: true, index: 1,
          items: [{ label: 'Download' }, { label: 'Skip download' }],
        }));
        if (action.kind !== 'choose') { controller.abort(); return false; }
        if (action.index !== 0) return false;
        busy();
        return true;
      }, text => { if (streaming() && !controller.signal.aborted) this.update({ lines: text.split('\n') }); }, async (reason, alternative) => {
        setStreaming(false);
        const action = await this.show(this.page({
          kind: 'menu', title: 'Choose an agent for Ask', detour: true,
          lines: [reason, 'Your question was not sent to another agent.'],
          items: [
            { label: CLIENT_LABEL[alternative], hint: askPermissionNotice(alternative) },
            { label: 'Open in your agent', hint: 'Copy the message without starting an agent' },
          ],
        }));
        if (action.kind !== 'choose') return null;
        if (action.index !== 0) return false;
        busy();
        return true;
      });
    } finally {
      setStreaming(false);
    }
  }

  // Ask on pages of their own, so nothing typed there reaches the choice they return to.
  private async detour(field: keyof Choices, opts: InlineOptions, about: string[], index?: number, label = labels[field]) {
    const title = `Return to: ${label}`;
    let chosen: AskClientName | undefined;
    let pickedDefault: AskClientName | undefined;
    await askAboutChoice(field, index, async (placeholder, answer) => {
      const input = await this.show(this.page({
        kind: 'input', title, placeholder, detour: true, notice: this.summary && 'Your draft hasn’t changed.',
        lines: [ASK_NOTICE, '', ...(answer?.split('\n') ?? about)],
      }));
      return input.kind === 'input' ? input.value : null;
    }, async question => {
      if (chosen) {
        const result = await this.answer(question, { ...opts, client: chosen }, title);
        chosen = result?.switchedTo ?? chosen;
        return result;
      }
      const controller = new AbortController();
      let isStreaming = true;
      const busy = () => {
        isStreaming = true;
        this.screen.show(this.page({
          kind: 'busy', title, spinner: true, detour: true, notice: 'Esc to return',
        }), () => {
          isStreaming = false;
          controller.abort();
        });
      };
      busy();
      const resolved = await resolveInlineAsk(opts, controller.signal);
      if (controller.signal.aborted || resolved.kind === 'pending') return null;
      if (resolved.kind === 'active') {
        chosen = resolved.name as AskClientName;
      } else if (resolved.kind === 'choose') {
        isStreaming = false;
        const lines = resolved.blocked
          ? [`${CLIENT_LABEL[resolved.blocked.name]}: ${resolved.blocked.reason}`, 'Your question was not sent to another agent.']
          : ['Wizard will remember your choice for future launches.'];
        const action = await this.show(this.page({
          kind: 'menu',
          title: resolved.blocked ? 'Choose an agent for Ask' : 'Choose your coding agent',
          detour: true,
          notice: this.summary && 'Your draft hasn’t changed.',
          lines,
          items: [
            ...resolved.options.map(name => ({
              label: CLIENT_LABEL[name],
              hint: askPermissionNotice(name as AskClientName),
            })),
            { label: 'Open in your agent', hint: 'Show the straddle-ask message and docs links without starting an agent' },
          ],
        }));
        if (action.kind !== 'choose') return null;
        if (action.index >= resolved.options.length) {
          return { text: askHandoffLines(question, opts.env.STRADDLE_API_KEY, resolved.blocked?.name).join('\n'), answered: false };
        }
        const picked = resolved.options[action.index]! as AskClientName;
        if (!opts.client) pickedDefault = picked;
        if (!resolved.blocked && !opts.client) {
          try {
            saveAgentPreference(opts.env, picked);
          } catch (error) {
            await this.show(this.page({
              kind: 'info', title: 'Agent selected for this session', detour: true,
              lines: [clean(error instanceof Error ? error.message : String(error))],
            }));
          }
        }
        chosen = picked;
        busy();
      } else {
        return { text: inlineNoAgentMessage(question, opts, resolved.blocked), answered: false };
      }
      const result = await this.answer(question, { ...opts, client: chosen }, title, {
        controller,
        busy,
        streaming: () => isStreaming,
        setStreaming: value => { isStreaming = value; },
      });
      chosen = result?.switchedTo ?? chosen;
      return result;
    });
    return pickedDefault;
  }
  override async askChoice(field: keyof Choices, opts: InlineOptions) {
    await this.detour(field, opts, optionNames(field));
  }

  private wait<T>(title: string, promise: Promise<T>): Promise<T | null> {
    let settled = false;
    return new Promise<T | null>(resolve => {
      const finish = (value: T | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      this.screen.show(this.page({
        kind: 'busy', title, spinner: true, detour: true,
        lines: ['Your draft is kept. Press Esc to return.'],
        notice: 'Esc to return',
      }), () => finish(null));
      void promise.then(finish, () => finish(null));
    });
  }

  async home(
    opts: Pick<JourneyOptions, 'repo' | 'env' | 'bundlePath'> & { environment?: WizardEnvironment },
    run: (args: string[], project?: string) => Promise<void>,
  ) {
    const { runHome } = await import('./home.ts');
    return runHome({
      cwd: opts.repo, env: opts.env, environment: opts.environment ?? this.environment, run,
      show: view => {
        if (view.environment) this.setEnvironment(view.environment);
        return this.show(this.page(view));
      },
      update: patch => this.update(patch),
      promptIfIdle: action => this.screen.promptIfIdle?.(action) ?? false,
      wait: (title, promise) => this.wait(title, promise),
      ask: (question, client) => this.answer(question, { env: opts.env, bundlePath: opts.bundlePath, client }, 'Ask about public docs'),
    });
  }

  project(repo: string) {
    this.repo = repo;
    this.stack = '';
    this.facts = undefined;
    this.readinessDetails = undefined;
    this.summary = undefined;
    this.notice = undefined;
    this.checked = undefined;
    this.sandbox = undefined;
    this.logAvailable = false;
    this.blocks = [];
  }

  setReadinessDetails(lines: readonly string[]) {
    this.readinessDetails = [...lines];
  }

  async showPrivacy(facts = this.facts): Promise<void> {
    await this.show(this.page({
      kind: 'info',
      title: 'Privacy and data',
      detour: true,
      notice: this.summary ? 'Your draft hasn’t changed.' : undefined,
      lines: privacyLines(facts),
    }));
  }

  review(facts: RepoFacts, context: Receipt['context'], providers: string, program: ProgramName = 'integration') {
    this.facts = facts;
    this.reviewing = true;
    this.stack = `${clean(context.language.value)} · ${clean(context.framework.value)}`;
    const overview = onboardingOverview({
      facts,
      context,
      program,
      skills: programSkills(program, facts.providers),
      providersText: providers,
      surface: 'workspace',
    });
    this.say(this.stack);
    this.say(clean(facts.root));
    for (const line of overview.found.slice(1)) this.say(line);
    this.say('');
    this.say(`What happens next: ${overview.next}`);
    this.say(`Permissions: ${overview.permissions}`);
    this.say(overview.adjustHint);
  }
  override async ask(question: string): Promise<string | null> {
    const action = await this.show(this.page({ kind: 'input', title: clean(question), ...this.body(this.takeBlocks()) }));
    return action.kind === 'input' ? action.value : null;
  }

  override async choose<T>(question: string, options: readonly Option<T>[], index = 0, _pipedEofValue?: T, ask?: () => Promise<void>): Promise<T | null> {
    const body = this.body(this.takeBlocks());
    const items = options.map((option) => ({ label: clean(option.label), hint: option.hint && clean(option.hint) }));
    const review = this.reviewing;
    this.reviewing = false;
    const page = this.page({ kind: 'menu', title: review ? 'Review your project' : clean(question), ...body, items, index, askable: Boolean(ask) });
    let action = await this.show(page);
    while (action.kind === 'help' && ask) {
      await ask();
      action = await this.show(page);
    }
    return action.kind === 'choose' ? options[action.index]?.value ?? null : null;
  }

  async launch(
    label: string,
    steps: string,
    previous: boolean,
    options?: {
      readonly statusLines?: readonly string[];
      readonly details?: readonly string[];
      readonly canEdit?: boolean;
    },
  ): Promise<LaunchChoice> {
    const body = this.body([`${previous ? 'Reopen the session' : 'Open a session'} for ${steps}.`, '', ...this.takeBlocks()]);
    const details = options?.details ?? this.readinessDetails ?? [];
    const items: Array<{ label: string; hint?: string; value: 'start' | 'stop' | 'details' | 'edit' }> = [
      { label: 'Start', value: 'start' },
      { label: 'Stop and resume later', value: 'stop' },
      ...(details.length > 0 ? [{ label: 'Configuration details', hint: 'Skill bundle, plugin, MCP, and session settings', value: 'details' as const }] : []),
      ...(options?.canEdit ? [{ label: 'Change an answer', hint: 'Revise your integration choices before starting', value: 'edit' as const }] : []),
    ];
    for (; ;) {
      const action = await this.show(this.page({
        kind: 'menu',
        title: `Start ${label} here?`,
        privacy: true,
        statusLines: options?.statusLines,
        ...body,
        items: items.map(({ label: itemLabel, hint }) => ({ label: itemLabel, hint })),
      }));
      if (action.kind === 'privacy') {
        await this.showPrivacy();
        continue;
      }
      if (action.kind !== 'choose') return 'stop';
      const picked = items[action.index]?.value;
      if (picked === 'details') {
        await this.show(this.page({
          kind: 'info',
          title: 'Configuration details',
          detour: true,
          notice: this.summary ? 'Your draft hasn’t changed.' : undefined,
          lines: details.map(clean),
        }));
        continue;
      }
      if (picked === 'edit') return 'edit';
      return picked === 'start' ? 'start' : 'stop';
    }
  }

  async handoff(label: string | null, handoff: Handoff, earlier: string) {
    const body = [...(earlier ? [earlier] : []), ...handoff.steps.slice(0, 2), '', handoff.prompt, '', ...handoff.steps.slice(2)].map(sanitize);
    const action = await this.show(this.page({
      kind: 'handoff', title: label ? `Use an existing ${label} session` : 'Use an existing coding agent',
      ...this.body([`No agent started. Print the message to copy it into ${label ?? 'your agent'}, or scroll to read it here.`, '',
      ...body.flatMap((s) => s.split('\n')), '', ...this.takeBlocks()]), items: [
        { label: 'Print handoff and exit' },
        { label: "I’m back: read the files" },
        { label: 'Stop and resume later' },
      ],
    }));
    if (action.kind !== 'choose') return false;
    if (action.index === 0) this.printOnExit = body.join('\n');
    return action.index === 1;
  }

  async browseSetup(detection: PickerDetection, env: NodeJS.ProcessEnv) {
    const catalog = setupCatalog(detection, env);
    const page = this.page({ ...catalog, kind: 'menu', notice: 'Read only. Nothing will be installed or changed.' });
    for (; ;) {
      const action = await this.show(page);
      if (action.kind !== 'choose') return;
      page.index = action.index;
      const item = catalog.items[action.index]!;
      await this.show(this.page({ kind: 'info', title: item.label, lines: item.lines, notice: page.notice }));
    }
  }

  private async check(opts: JourneyOptions, answers: Answers) {
    const client = answers.client === 'existing' ? null : answers.client;
    const label = client ? CLIENT_LABEL[client] : 'your agent';
    const worker = new Worker(new URL(`./workspace-check${extname(import.meta.url)}`, import.meta.url), {
      workerData: { client, label, bundlePath: opts.bundlePath, yes: opts.yes }, env: opts.env,
    });
    type Outcome = Extract<CheckMessage, { kind: 'ready' | 'failed' }> | null;
    let current = true;
    const cancel = () => {
      current = false;
      worker.postMessage(null);
    };
    try {
      return await new Promise<Outcome>((resolve) => {
        const waiting = (title: string, completed: readonly string[] = []) => this.screen.show(this.page({
          kind: 'busy',
          title,
          spinner: true,
          statusLines: formatRunStatus({
            completed,
            current: title.replace(/…$/, ''),
            waitingForUser: false,
            waitingDetail: 'Press Esc to go back without saving.',
          }),
          lines: ['Your draft is still here. Press Esc to go back without saving.'],
        }), (action) => {
          if (action.kind === 'back') cancel();
        });
        waiting('Checking Straddle skills…');
        worker.on('message', (message: CheckMessage) => {
          if (!current) return;
          if (message.kind === 'checking') { waiting(message.title, message.completed ?? []); return; }
          if (message.kind === 'confirm') {
            void Promise.resolve(this.screen.discardInput?.()).then(() => {
              if (!current) return;
              const completed = message.completed ?? [];
              this.screen.show(this.page({
                kind: 'menu',
                title: message.title,
                statusLines: formatRunStatus({
                  completed,
                  current: message.title,
                  waitingForUser: true,
                  waitingDetail: 'Confirm whether to download and verify the Straddle skills.',
                }),
                lines: message.lines.map(clean),
                items: message.options.map((itemLabel) => ({ label: itemLabel })),
              }), (action) => {
                if (action.kind !== 'choose' || action.index !== 0) { cancel(); return; }
                waiting('Downloading and verifying skills…', [...completed, 'Download confirmed']);
                worker.postMessage(action.index);
              });
            });
            return;
          }
          resolve(message);
        });
        worker.once('error', (error) => resolve(current ? { kind: 'failed', reason: error.message } : null));
        worker.once('exit', (code) => resolve(current ? { kind: 'failed', reason: `Readiness check stopped (exit ${code}).` } : null));
      });
    } finally {
      current = false;
      worker.unref();
      void worker.terminate();
    }
  }

  override connectSandbox(repo: string, env: NodeJS.ProcessEnv, pending: PendingSteps) {
    return connectSandbox(view => this.show(this.page({ ...view, notice: undefined })), repo, env, pending, { release: () => this.release() });
  }

  async configure(context: Receipt['context'], opts: JourneyOptions, sdkForLanguage: Record<string, Choices['sdk']>,
    saved?: Receipt, correct?: () => Promise<void>, fresh = false) {
    const probeController = new AbortController();
    try {
      return await this.runConfigure(context, opts, sdkForLanguage, probeController.signal, saved, correct, fresh);
    } finally {
      probeController.abort();
    }
  }

  private async runConfigure(context: Receipt['context'], opts: JourneyOptions, sdkForLanguage: Record<string, Choices['sdk']>,
    probeSignal: AbortSignal, saved?: Receipt, correct?: () => Promise<void>, fresh = false) {
    let detection: PickerDetection | undefined;
    const scope = saved ?? opts;
    const setupDone = !fresh && !!stepRecord(scope.repo, scope.exclude, 'straddle-setup')?.done;
    const legacyAdopted = isAdoptedReceipt(saved);
    const planDone = !fresh && !!stepRecord(scope.repo, scope.exclude, 'straddle-plan', saved?.program, saved?.context.addCapability, legacyAdopted)?.done;
    const savedChoice = savedDelivery(context);
    let developerDelivery: SavedDelivery | null = savedChoice?.source === 'developer' ? savedChoice : null;
    let deliveryEdited = false;
    const { planLog, migrationPath, delivery: initialDelivery } = repoDelivery(scope.repo, scope.exclude, context, {
      fresh,
      saved: developerDelivery,
    });
    const savedModel = planChoice('integrationType', planLog.settled.integrationType);
    const savedProducts = planChoice('products', planLog.settled.products);
    const savedSdk = planChoice('sdk', planLog.settled.sdk);
    const detectedSdk = detectSdkForContext(context);
    const developerSdk = context.choices?.sdk && context.sdkSource !== 'detected' ? context.choices.sdk : undefined;
    const initialSdk = savedSdk ?? developerSdk ?? detectedSdk;
    const initialSdkSource: SdkSource = savedSdk || developerSdk ? 'developer' : 'detected';
    const launcher = launchingAgent(opts.env);
    const savedPref = loadAgentPreference(opts.env);
    const portableManual = Boolean(saved && saved.client === null && saved.mode === 'manual' && opts.mode !== 'auto');
    const fixedClient = opts.client
      ?? (portableManual ? 'existing' as const : undefined)
      ?? launcher
      ?? (!savedPref ? saved?.client ?? undefined : undefined);
    const initialAnswers: { -readonly [K in keyof Answers]?: Answers[K] } = {
      ...context.choices,
      ...(savedProducts ? { products: savedProducts } : {}),
      ...(savedModel ? { integrationType: savedModel } : {}),
      notificationPath: initialDelivery.value ?? undefined,
      client: fixedClient,
      mode: opts.mode ?? saved?.mode ?? undefined,
    };
    if (initialSdk) initialAnswers.sdk = initialSdk;
    else delete initialAnswers.sdk;
    const draft = new IntegrationDraft(initialAnswers, {
      notificationSource: initialDelivery.source,
      detectedDeliveries: detectedDeliveries(context.straddleUsage),
      sdkSource: initialSdkSource,
    });
    const baselineAnswers: { -readonly [K in keyof Answers]?: Answers[K] } = { ...draft.answers };
    const baseline: {
      language: string;
      framework: string;
      answers: { -readonly [K in keyof Answers]?: Answers[K] };
      sdkSource: SdkSource;
      notificationSource: DeliverySource;
    } = {
      language: context.language.value,
      framework: context.framework.value,
      answers: baselineAnswers,
      sdkSource: draft.sdkSource,
      notificationSource: draft.notificationSource,
    };
    const recordBaseline = <K extends Field>(key: K) => {
      if (baseline.answers[key] === undefined && draft.answers[key] !== undefined) {
        baseline.answers[key] = draft.answers[key];
        if (key === 'sdk') baseline.sdkSource = draft.sdkSource;
        if (key === 'notificationPath') baseline.notificationSource = draft.notificationSource;
      }
    };
    const resolveDraftDelivery = () => resolveDelivery({
      planRow: planLog.byKey.notificationPath,
      migrationPath,
      saved: developerDelivery,
      usage: context.straddleUsage,
    });
    const readinessPromise = fixedClient ? null : detectAgentReadiness(opts.env, probeSignal);
    let readinessApplied = !readinessPromise;
    let blockedNotice: string | undefined;
    let saveWarning: string | undefined;
    const status = saved && savedStatus(saved, opts.env);
    const env = sandboxEnv(opts.env);
    let connection: Connection | undefined;
    let changeConnection = true;
    let integrationTypeEdited = false;
    const integrationPlanApproval = !fresh && planDone
      ? planApprovalStatus(scope.repo, scope.exclude, INTEGRATION_PLAN, saved?.context.addCapability, legacyAdopted)
      : null;
    const migrationPlanApproval = !fresh && migrationPath
      ? planApprovalStatus(scope.repo, scope.exclude, MIGRATION_PLAN)
      : null;
    const planApproved = integrationPlanApproval?.state === 'approved';
    const computeDraftImpact = (currentAccess: SandboxSession['access'], currentDelivery: ReturnType<typeof resolveDraftDelivery>) => {
      const snapshot = draft.snapshot(context.language.value, context.framework.value);
      const effectiveSnapshot: DraftSnapshot = developerDelivery && developerDelivery.value !== snapshot.answers.notificationPath
        ? {
          ...snapshot,
          answers: { ...snapshot.answers, notificationPath: developerDelivery.value },
          notificationSource: 'developer',
        }
        : snapshot;
      return computeRevisionImpact({
        initial: baseline,
        current: effectiveSnapshot,
        context,
        access: currentAccess,
        delivery: currentDelivery,
        planLog,
        planApproved,
      });
    };
    for (; ;) {
      const language = context.language.value;
      this.stack = `${clean(language)} · ${clean(context.framework.value)}`;
      this.summary = draft.summary();
      if (changeConnection) {
        const choice = await this.connectSandbox(opts.repo, opts.env, { setup: !setupDone, plan: !planDone });
        if (choice) {
          connection = choice;
          draft.setAccess(choice.session.access, choice.session.workspace);
          recordBaseline('integrationType');
          this.summary = draft.summary();
        }
        changeConnection = false;
      }
      if (!connection) return null;
      if (!readinessApplied && readinessPromise) {
        readinessApplied = true;
        const readiness = await readinessPromise;
        const resolved = resolveAgent({ task: 'handoff', launcher: null, saved: savedPref, readiness });
        if (resolved.kind === 'active' && !draft.answers.client) {
          draft.answers.client = resolved.name;
          recordBaseline('client');
          if (draft.active === 'client') draft.active = fields.find((key) => !draft.answers[key]) ?? 'review';
          this.summary = draft.summary();
        } else if ((resolved.kind === 'choose' || resolved.kind === 'none') && resolved.blocked) {
          const label = CLIENT_LABEL[resolved.blocked.name];
          blockedNotice = resolved.blocked.reason.startsWith(label)
            ? resolved.blocked.reason
            : `${label} isn't ready: ${resolved.blocked.reason}`;
        }
      }
      const { session } = connection;
      const { access } = session;
      this.notice = `S Change · ${connectionLabel(session)}${connection.save ? ' · pending' : ''}`;
      const shared = { editable: true, correct: !!correct, privacy: true, detour: !!draft.origin };
      const field = draft.active;
      const currentDelivery = resolveDraftDelivery();
      const impact = computeDraftImpact(access, currentDelivery);
      if (field !== 'review') {
        const clientPicker = field === 'client'
          ? agentPicker(detection ??= await detectPickerAgents(opts.env, opts.repo, opts.resolvedBundle), draft.answers.client)
          : undefined;
        const editor = field === 'client' ? clientPicker! : draft.editor(field, language, sdkRecommendation(context) ?? sdkForLanguage[language], access);
        let client = draft.answers.client;
        const deliveryConflictLines = field === 'notificationPath'
          ? deliveryLines(currentDelivery, 'tui').filter((line) => line.startsWith('Conflict:') || line.startsWith('Warning:'))
          : [];
        const fieldFollowUps = impact.needsDecision
          .filter((item) => item.field === field || (field === 'integrationType' && item.field === 'connection'))
          .map((item) => `Needs decision (${item.label}): ${item.reason}`);
        const revisionNotice = impact.changed.length > 0
          ? [`Changed: ${impact.changed.map((c) => `${c.label}: ${c.from} → ${c.to}`).join(' · ')}`]
          : [];
        const pageLines = [
          ...(saveWarning ? [saveWarning] : []),
          ...(field === 'client' && blockedNotice ? [blockedNotice] : []),
          ...revisionNotice,
          ...fieldFollowUps,
          ...deliveryConflictLines,
        ];
        saveWarning = undefined;
        const page = this.page({
          ...shared, ...editor, kind: 'edit', field: fields.indexOf(field), lines: pageLines,
          index: draft.highlights[field] ?? editor.index, askable: client !== 'existing' && askableChoice(field),
        });
        let action = await this.show(page);
        while (action.kind === 'help' && client !== 'existing' && askableChoice(field)) {
          const index = action.option === 'all' ? undefined : action.option ?? page.index;
          const item = index === undefined ? undefined : editor.items[index]!;
          const picked = await this.detour(field, { env: opts.env, bundlePath: opts.bundlePath, client },
            item ? [item.help ?? item.hint ?? '', item.detail ?? ''] : editor.items.map(option => option.label), index, item?.label);
          if (picked && !client) {
            draft.answers.client = client = picked;
            recordBaseline('client');
            page.summary = this.summary = draft.summary();
            blockedNotice = undefined;
          }
          action = await this.show(page);
        }
        draft.highlights[field] = page.index;
        if (action.kind === 'back') {
          if (draft.back()) continue;
          const cancel = await this.show(this.page({
            kind: 'menu', title: 'Leave this draft?', lines: ['No changes have been saved.'],
            items: [{ label: 'Keep editing' }, { label: 'Discard and go Home' }]
          }));
          if (cancel.kind === 'choose' && cancel.index === 1) return null;
        } else if (action.kind === 'privacy') {
          await this.showPrivacy();
        } else if (action.kind === 'jump') draft.jump(fields[action.index]!);
        else if (action.kind === 'sandbox') changeConnection = true;
        else if (action.kind === 'choose') {
          if (field !== 'client') {
            draft.choose(field, action.index);
            recordBaseline(field);
            if (field === 'integrationType') integrationTypeEdited = true;
            if (field === 'notificationPath' && draft.answers.notificationPath && draft.answers.notificationPath !== 'not decided') {
              developerDelivery = { value: draft.answers.notificationPath as Delivery, source: 'developer' };
              deliveryEdited = true;
              const resolved = resolveDraftDelivery();
              if (resolved.value) draft.answers.notificationPath = resolved.value;
              draft.notificationSource = resolved.source;
            }
          } else {
            const choice = clientPicker!.items[action.index]!.value;
            if (choice === 'catalog') {
              await this.browseSetup(detection!, opts.env);
              // The developer may install an agent while browsing, so the picker detects again.
              detection = undefined;
            } else {
              draft.chooseAgent(choice);
              recordBaseline('client');
              recordBaseline('mode');
              blockedNotice = undefined;
              if (choice !== 'existing') {
                try {
                  saveAgentPreference(opts.env, choice);
                  saveWarning = undefined;
                } catch (error) {
                  saveWarning = clean(error instanceof Error ? error.message : String(error));
                }
              }
            }
          }
        } else if (action.kind === 'correct') {
          await correct?.();
          draft.setDetectedSdk(detectSdkForContext(context));
          this.summary = draft.summary();
        }
        continue;
      }
      const answers = draft.complete()!;
      const { client, mode, ...choices } = answers;
      const label = client === 'existing' ? 'your coding agent' : CLIENT_LABEL[client];
      const model = savedModel && !integrationTypeEdited ? savedModel : choices.integrationType;
      const mismatch = access && !modelMatches(access, model);
      const choicesEdited = impact.changed.some((c) => c.field === 'products' || c.field === 'integrationType' || c.field === 'sdk');
      const deliveryPlanConflict = currentDelivery.conflicts.some((c) => c.kind === 'plan');
      const choicePlanConflict = impact.needsDecision.some((d) => d.field === 'plan');
      const planApproval = !fresh && (deliveryPlanConflict || choicePlanConflict)
        ? (deliveryPlanConflict && currentDelivery.planOrigin === 'migration-plan'
          ? (migrationPlanApproval ? { skill: 'straddle-migrate' as const, approval: migrationPlanApproval } : null)
          : integrationPlanApproval ? { skill: 'straddle-plan' as const, approval: integrationPlanApproval } : null)
        : null;
      const planRevision = planApproval?.approval.state === 'approved' && planApproval.approval.hash
        && (deliveryEdited || choicesEdited || saved?.context.planRevisionFor === planApproval.approval.hash)
        ? planApproval.skill
        : null;
      const needKey = setupDone && planDone && !planRevision && session.kind !== 'connected' && session.kind !== 'saved';
      const first = session.kind === 'plan' || (setupDone && !planDone) ? 'straddle-plan'
        : !setupDone ? 'straddle-setup'
          : planRevision ?? 'the next unfinished step';
      const handoff = session.kind === 'plan' ? `Plan only. ${setupDone ? 'Setup complete.' : 'Setup stays pending.'} No Straddle API requests.`
        : session.kind === 'setup' ? 'Setup stops on blockers. Connect a verified CLI key before implementation.'
          : session.kind === 'saved' ? 'Your agent must confirm the saved CLI login targets Sandbox before requests.'
            : 'Wizard will ask before saving the verified key for the CLI.';
      const conflict = model === 'not decided'
        ? `${access} access. ${access === 'Embed' ? 'Choose SaaS or Marketplace.' : 'Choose Direct or change the key.'}`
        : `${savedModel && !integrationTypeEdited ? 'Plan' : 'Draft'}: ${model}. Key: ${access}. ${access === 'Direct' ? 'A platform needs Embed access.' : 'Direct needs a key for your own business.'}`;
      const mixedDelivery = currentDelivery.conflicts.some((c) => c.kind === 'mixed');
      const deliveryReviewLines = deliveryLines(currentDelivery, 'tui');
      const revisionLines = impact.changed.length > 0 || impact.needsDecision.length > 0
        ? ['Revised scope:', ...formatRevisionLines(impact)]
        : [];
      const planRevisionSubject = deliveryPlanConflict ? 'Payment updates' : 'Choices';
      const warningLines = saveWarning ? [saveWarning] : [];
      saveWarning = undefined;
      const review = this.page({
        ...shared, kind: 'review',
        title: mismatch ? 'Business model mismatch' : needKey ? 'Connect before implementation' : mixedDelivery ? 'Resolve payment updates' : 'Review your integration',
        lines: [
          ...warningLines,
          ...(mismatch ? [conflict, ...(savedModel && !integrationTypeEdited ? ['The saved plan sets this model. Change the connection or revise the plan in your agent.'] : [])] : []),
          ...revisionLines,
          ...deliveryReviewLines,
          ...(planRevision ? [first === planRevision
            ? `${planRevisionSubject} now differ from the approved plan. Wizard will resume at ${planRevision === 'straddle-migrate' ? 'Migrate' : 'Plan'} to revise it.`
            : `${planRevisionSubject} now differ from the approved plan. Wizard will start with ${first === 'straddle-plan' ? 'Plan' : 'Setup'} and revise ${planRevision === 'straddle-migrate' ? 'Migrate' : 'Plan'} before Integrate.`] : []),
          `Start with ${first}. ${handoff}`,
          mode === 'manual' ? `Copy the handoff into ${label}. Wizard won’t start an agent.` : `${label} will take over this terminal only after you choose Start.`,
          ...(context.providers?.length ? [`Include migration from ${context.providers.join(', ')}.`] : []),
          ...(status ? [status.progress, 'Decisions in a saved plan take precedence. To change the plan, review it with your agent.'] : []),
          '', 'Review straddle-plan-visual.html and approve the plan and each Sandbox write in the agent.',
          'Returning to Wizard is optional. Companion won’t start automatically.',
        ], items: [
          { label: mismatch && !(savedModel && !integrationTypeEdited) ? 'Edit business model' : mismatch || needKey ? 'Change connection' : mixedDelivery ? 'Edit payment updates' : client === 'existing' ? 'Check skills' : 'Check skills and agent' },
          { label: mismatch && !(savedModel && !integrationTypeEdited) ? 'Change connection' : 'Edit decisions' },
          { label: 'Discard draft and go Home' },
        ]
      });
      const action = await this.show(review);
      if (action.kind === 'privacy') {
        await this.showPrivacy();
        continue;
      }
      if (action.kind === 'correct') {
        await correct?.();
        draft.setDetectedSdk(detectSdkForContext(context));
        this.summary = draft.summary();
        continue;
      }
      if (action.kind === 'jump') { draft.jump(fields[action.index]!); continue; }
      if (action.kind === 'sandbox') { changeConnection = true; continue; }
      if (action.kind === 'choose' && action.index === 2) return null;
      if (action.kind === 'choose' && mismatch && !(savedModel && !integrationTypeEdited)) {
        if (action.index === 0) draft.jump('integrationType');
        else changeConnection = true;
        continue;
      }
      if (action.kind !== 'choose' || action.index === 1) { draft.jump(action.kind === 'back' ? 'mode' : 'products'); continue; }
      if (mismatch || needKey) { changeConnection = true; continue; }
      if (mixedDelivery) { draft.jump('notificationPath'); continue; }
      for (; ;) {
        const result = await this.check({ ...opts, env }, answers);
        if (!result) break;
        const missing = result.kind === 'ready' && mode === 'auto' && !result.state?.version;
        const failure = result.kind === 'failed' ? clean(result.reason) : missing
          ? `Wizard couldn’t run ${label}. Check your PATH or choose Use existing session.`
          : mode === 'auto' && client !== 'existing' && result.state?.loggedIn === false
            ? `Sign in with ${LOGIN_COMMAND[client]} in another terminal, then retry.` : null;
        if (failure || result.kind === 'failed') {
          const recover = await this.show(this.page({
            kind: 'menu', title: 'Readiness check failed', lines: [failure!],
            items: [
              { label: 'Retry' }, { label: 'Back to draft' }, { label: 'Change coding agent' },
              ...(mode === 'auto' ? [{ label: 'Use existing session' }] : []),
            ],
          }));
          if (recover.kind === 'choose' && recover.index === 0) continue;
          if (recover.kind === 'choose' && recover.index === 2) draft.jump('client');
          // A CLI that isn't installed can't hold the existing session, so the handoff names no agent.
          if (recover.kind === 'choose' && recover.index === 3) {
            if (missing) draft.chooseAgent('existing');
            else draft.choose('mode', 0);
          }
          break;
        }
        const configDetails = [
          `Skill bundle: ${bundleLabel(result.bundle)}`,
          `Agent: ${mode === 'manual' ? `${label} (existing session)` : `${label} ${clean(result.state?.version ?? 'installed')}`}`,
          ...(result.state ? [
            `Straddle plugin: ${result.state.plugin.state}${result.state.plugin.version ? ` (${clean(result.state.plugin.version)})` : ''}`,
            `API MCP: ${clean(result.state.apiMcp)}`,
          ] : []),
          ...result.lines.map(clean),
        ];
        let confirmed = false;
        for (; ;) {
          const proceed = await this.show(this.page({
            kind: 'menu',
            title: `Continue with ${label}?`,
            privacy: true,
            lines: [
              `First: ${first}.`,
              `Agent: ${mode === 'manual' ? `${label} (use existing session)` : `${label} (launch in this terminal)`}`,
              `Environment: ${this.environment === 'production' ? 'Production (read-only)' : `Sandbox (${connectionLabel(session)})`}`,
              ...(connection.save ? ['Replace CLI credentials for all projects? This saves the key in ~/.config/straddle/config.toml. Configure your app separately.'] : []),
              ...(impact.changed.length > 0 ? ['Revised scope:', ...formatRevisionLines(impact)] : []),
              saved ? 'Update this run and continue from its saved files.' : 'Save the draft in .straddle-wizard. Earlier run files will be kept alongside the new run.',
              'Approvals stay with you: Wizard asks before installing a plugin or starting an agent, and your agent asks before editing code or making Sandbox writes.',
            ],
            items: [
              { label: connection.save ? 'Save key and draft' : mode === 'manual' ? 'Save and prepare handoff' : 'Save and review launch' },
              { label: 'Back to draft' },
              { label: 'Configuration details', hint: 'Skill bundle, plugin, MCP, and readiness checks' },
            ],
            index: connection.save ? 1 : 0,
          }));
          if (proceed.kind === 'privacy') {
            await this.showPrivacy();
            continue;
          }
          if (proceed.kind === 'choose' && proceed.index === 2) {
            await this.show(this.page({
              kind: 'info',
              title: 'Configuration details',
              detour: true,
              notice: 'Your draft hasn’t changed.',
              lines: configDetails,
            }));
            continue;
          }
          confirmed = proceed.kind === 'choose' && proceed.index === 0;
          break;
        }
        if (!confirmed) break;
        if (connection.save && !connection.save()) {
          await this.show(this.page({ kind: 'info', title: 'Couldn’t save the CLI key', lines: ['Check permissions on your Straddle CLI config. Retry from the draft or press S to change the connection.'] }));
          break;
        }
        this.sandbox = session;
        this.notice = connectionLabel(session);
        this.checked = result.state;
        const persisted = persistDelivery(developerDelivery);
        const finalChoices: Choices = { ...choices, notificationPath: persisted.notificationPath };
        return { client, mode, choices: finalChoices, notificationSource: persisted.notificationSource, sdkSource: draft.sdkSource, deliveryEdited, choicesEdited, bundle: result.bundle, env };
      }
    }
  }

  async result(code: number, env: NodeJS.ProcessEnv = process.env): Promise<ResultAction | undefined> {
    if (this.printOnExit) {
      this.release();
      process.stdout.write(`\n${this.printOnExit}\n`);
      return undefined;
    }
    const loaded = loadReceipt(this.repo);
    const report = this.takeBlocks();
    const lines: string[] = [];
    let title = code ? 'Wizard stopped' : 'Run complete';
    let statusLines: string[] | undefined;
    type MenuAction = 'reconnect' | 'retry' | 'edit' | 'report' | 'log' | 'exit';
    const menuItems: Array<{ label: string; hint?: string; value: MenuAction }> = [];
    let recoveryStep: SkillName | undefined;
    let stoppedRecoverable = false;

    if (loaded.kind === 'found') {
      const saved = loaded.receipt;
      const { items: progressItems, recovery } = diagnoseSavedStop(saved, {
        env,
        sandbox: this.sandbox,
        environment: this.environment,
      });
      const changed = saved.sessions.at(-1)?.changedFiles;
      stoppedRecoverable = (saved.state === 'blocked' || saved.state === 'aborted') && recovery.canRetryStep;
      if (stoppedRecoverable) {
        title = recovery.headline;
        recoveryStep = recovery.step ?? undefined;
        statusLines = formatProgramRunStatus({
          items: progressItems,
          start: recovery.step ?? undefined,
          currentAction: recovery.headline,
          waitingForUser: true,
          waitingDetail: recovery.action,
        });
        lines.push(...formatStopRecoveryLines(recovery, 'workspace'));
        if (changed?.length) lines.push(`Changed files: ${changed.map(clean).join(', ')}`);
        if (recovery.canReconnectSandbox) {
          menuItems.push({ label: `Sign in to Sandbox and retry ${recovery.stepTitle}`, value: 'reconnect' });
        }
        menuItems.push(
          { label: `Retry ${recovery.stepTitle}`, value: 'retry' },
          { label: 'Edit saved answers', value: 'edit' },
        );
      } else {
        title = `${saved.program === 'integration' ? 'Integration' : clean(saved.program)} · ${saved.state}`;
        statusLines = formatProgramRunStatus({
          items: progressItems,
          start: recovery.step ?? undefined,
          currentAction: saved.state === 'completed' ? 'All steps finished' : clean(saved.stateReason),
          waitingForUser: saved.state !== 'completed',
          waitingDetail: saved.state === 'completed' ? 'Review the changed files and checklist before merging.' : recovery.action,
        });
        const setup = saved.program === 'integration' && stepRecord(saved.repo, saved.exclude, 'straddle-setup');
        const reopenable = Boolean(setup && !setup.done);
        if (reopenable) {
          lines.push('Setup pending. Connect to Sandbox before implementation.');
        }
        lines.push(clean(saved.stateReason));
        lines.push(
          savedStatus(saved, env).progress,
          ...(changed?.length ? [`Changed files: ${changed.map(clean).join(', ')}`] : []),
          ...(reopenable || saved.state === 'completed' ? [] : [`Run ${wizardCommandPrefix({ env })} to continue from the saved files.`]),
        );
        menuItems.push({ label: 'Exit to terminal', value: 'exit' });
        if (lines.length > 0 && report.length > 0) menuItems.push({ label: 'View full report', value: 'report' });
        if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
        if (reopenable) menuItems.push({ label: 'Reopen saved draft', value: 'edit' });
      }
    } else {
      menuItems.push({ label: 'Exit to terminal', value: 'exit' });
      if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
    }

    const hasReport = lines.length > 0 && report.length > 0;
    if (stoppedRecoverable) {
      if (hasReport) menuItems.push({ label: 'View full report', value: 'report' });
      if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
      menuItems.push({ label: 'Exit to terminal', value: 'exit' });
    }
    const body: BodyLine[] = lines.length ? lines : [...report];
    const items = menuItems.map(({ label, hint }) => ({ label, hint }));
    for (; ;) {
      const action = await this.show(this.page({ kind: 'result', title, statusLines, ...this.body(body), items }));
      if (action.kind !== 'choose') break;
      const picked = menuItems[action.index]?.value;
      if (!picked || picked === 'exit') break;
      if (picked === 'reconnect') return { kind: 'retry', repo: this.repo, reconnectSandbox: true, step: recoveryStep };
      if (picked === 'retry') return { kind: 'retry', repo: this.repo, reconnectSandbox: false, step: recoveryStep };
      if (picked === 'edit') return { kind: 'edit', repo: this.repo };
      if (picked === 'report') {
        await this.show(this.page({ kind: 'info', title: 'Run report', detour: true, ...this.body(report) }));
      } else {
        const path = await writeLog(this.repo);
        if (path) openFile(path);
        body.push(path ? `Session log: ${clean(path)}` : 'No session log was recorded.');
      }
    }
    return undefined;
  }
}

export async function preview(opts: JourneyOptions, workspace: Workspace): Promise<number> {
  let next: ResultAction | undefined;
  for (; ;) {
    const targetOpts = next ? { ...opts, repo: next.repo, explicitDir: true } : opts;
    const code = next?.kind === 'retry'
      ? await retryStep(targetOpts, { reconnectSandbox: next.reconnectSandbox, step: next.step })
      : next?.kind === 'edit'
        ? await resume(targetOpts, false)
        : await start('integration', targetOpts);
    if (code === 130 && !workspace.checked && !next) return code;
    const interrupt = () => { workspace.release(); process.exit(code); };
    process.prependOnceListener('SIGINT', interrupt);
    next = await workspace.result(code, opts.env);
    process.off('SIGINT', interrupt);
    if (!next) return code;
  }
}
