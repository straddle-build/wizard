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
import { SDK_FOR_LANGUAGE, agentPicker, detectSdkForContext, fields, IntegrationDraft, labels, setupCatalog, type Answers, type Field } from './integration-draft.ts';
import { diagnoseSavedStop, isGuidedUpgrade, pendingSkillsFor, resume, retryStep, savedProgressItems, savedStatus, start, type JourneyOptions } from './journey.ts';
import { openFile, writeLog } from './log.ts';
import { planChoice } from './plan-decisions.ts';
import { INTEGRATION_PLAN, MIGRATION_PLAN, programSkills, type ProgramName, type SkillName, type WizardEnvironment } from './programs.ts';
import { formatProgramRunStatus, formatRunStatus, planApprovalStatus, progress, stepRecord } from './progress.ts';
import { isAdoptedReceipt, loadReceipt, type Choices, type Receipt, type SdkSource } from './receipt.ts';
import { readinessSource, reconcileReadiness, upfrontSetupPlan, type ReadinessSnapshot, type UpfrontSetupAction } from './readiness.ts';
import { formatStopRecoveryLines } from './recovery.ts';
import { computeRevisionImpact, formatRevisionLines, onboardingOverview, privacyLines, sdkRecommendation, type DraftSnapshot } from './revision.ts';
import { modelMatches, sandboxEnv, type SandboxSession } from './sandbox.ts';
import { discardPending } from './terminal.ts';
import { sanitize } from './tui.ts';
import { Prompter, type InteractiveShortcut, type Option } from './ui.ts';
import type { CheckMessage } from './workspace-check.ts';
import { connectSandbox, connectionLabel, type Connection, type PendingSteps } from './workspace-sandbox.ts';
import { clean, formatBody, type Action, type BodyLine, type Page, type PagePatch, type Screen, type View } from './workspace-screen.ts';
import type { DraftViewState } from './workbench-contract.ts';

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
  readiness?: ReadinessSnapshot;
  invalidateEnvWriteDecision = false;
  keyReplaced = false;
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
    if (this.screen.runWorkbench) {
      return this.screen.runWorkbench({
        cwd: opts.repo,
        env: opts.env,
        environment: opts.environment ?? this.environment,
        bundlePath: opts.bundlePath,
        run,
        ask: (question, client, signal, onChunk) =>
          inlineAnswer(
            question,
            { env: opts.env, bundlePath: opts.bundlePath, client },
            signal ?? new AbortController().signal,
            async () => true,
            onChunk,
          ),
      });
    }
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
    this.readiness = undefined;
    this.invalidateEnvWriteDecision = false;
    this.keyReplaced = false;
    this.logAvailable = false;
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

  private async showConfigurationDetails(details: readonly string[]) {
    await this.show(this.page({
      kind: 'info', title: 'Configuration details', detour: true,
      notice: this.summary ? 'Your draft hasn’t changed.' : undefined,
      lines: details.map(clean),
    }));
  }

  private async chooseMenu(page: Page, details?: readonly string[], ask?: () => Promise<void>) {
    const detailsIndex = page.items.length;
    if (details?.length) page.items.push({ label: 'Configuration details', hint: 'Skill bundle, plugin, MCP, and session settings' });
    for (; ;) {
      const action = await this.show(page);
      if (action.kind === 'privacy') await this.showPrivacy();
      else if (action.kind === 'help' && ask) await ask();
      else if (action.kind === 'choose' && action.index === detailsIndex && details?.length) await this.showConfigurationDetails(details);
      else return action.kind === 'choose' ? action.index : null;
    }
  }

  override async choose<T>(
    question: string, options: readonly Option<T>[], index = 0, _pipedEofValue?: T, ask?: () => Promise<void>,
    _signal?: AbortSignal, shortcuts?: readonly InteractiveShortcut<T>[],
  ): Promise<T | null> {
    const body = this.body(this.takeBlocks());
    const items = options.map((option) => ({ label: clean(option.label), hint: option.hint && clean(option.hint) }));
    const review = this.reviewing;
    this.reviewing = false;
    const privacy = Boolean(shortcuts?.some((s) => s.key === 'p'));
    const details = shortcuts?.some((s) => s.key === 'd') ? this.readinessDetails : undefined;
    const picked = await this.chooseMenu(this.page({
      kind: 'menu', title: review ? 'Review your project' : clean(question), ...body, items, index, askable: Boolean(ask), privacy,
    }), details, ask);
    return picked === null ? null : options[picked]?.value ?? null;
  }

  async launch(
    label: string,
    steps: string,
    previous: boolean,
    options?: {
      readonly details?: readonly string[];
      readonly canEdit?: boolean;
      readonly statusLines?: readonly string[];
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
        statusLines: options?.statusLines,
        privacy: true,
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
        await this.showConfigurationDetails(details);
        continue;
      }
      if (picked === 'edit') return 'edit';
      return picked === 'start' ? 'start' : 'stop';
    }
  }

  async handoff(label: string | null, handoff: Handoff, earlier: string) {
    const body = [...(earlier ? [earlier] : []), ...handoff.steps.slice(0, 2), '', handoff.prompt, '', ...handoff.steps.slice(2)].map(sanitize);
    const picked = await this.chooseMenu(this.page({
      kind: 'handoff', title: label ? `Use an existing ${label} session` : 'Use an existing coding agent',
      ...this.body([`No agent started. Print the message to copy it into ${label ?? 'your agent'}, or scroll to read it here.`, '',
      ...body.flatMap((s) => s.split('\n')), '', ...this.takeBlocks()]), items: [
        { label: 'Print handoff and exit' },
        { label: "I’m back: read the files" },
        { label: 'Stop and resume later' },
      ],
    }), this.readinessDetails);
    if (picked === 0) this.printOnExit = body.join('\n');
    return picked === 1;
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

  private async check(
    opts: JourneyOptions,
    answers: Answers,
    setupOpts?: {
      readonly skills: readonly SkillName[];
      readonly sandbox?: SandboxSession;
      readonly previousReadiness?: ReadinessSnapshot;
      readonly expectedModel?: Choices['integrationType'];
      readonly envWriteDecision?: Receipt['context']['envWriteDecision'];
      readonly keyReplaced?: boolean;
      readonly approvedActions?: readonly UpfrontSetupAction['id'][];
      readonly approvedConfigMtime?: string | null;
      readonly approvedAccountScope?: string;
      readonly skipSandboxChecks?: boolean;
    },
  ) {
    const client = answers.client === 'existing' ? null : answers.client;
    const label = client ? CLIENT_LABEL[client] : 'your agent';
    const worker = new Worker(new URL(`./workspace-check${extname(import.meta.url)}`, import.meta.url), {
      workerData: {
        client,
        label,
        bundlePath: opts.bundlePath,
        resolvedBundle: opts.resolvedBundle,
        yes: opts.yes,
        ...(setupOpts ? {
          repo: opts.repo,
          environment: this.environment,
          skills: setupOpts.skills,
          sandbox: setupOpts.sandbox,
          previousReadiness: setupOpts.previousReadiness,
          expectedModel: setupOpts.expectedModel,
          envWriteDecision: setupOpts.envWriteDecision,
          keyReplaced: setupOpts.keyReplaced,
          mode: answers.mode,
          approvedActions: setupOpts.approvedActions,
          approvedConfigMtime: setupOpts.approvedConfigMtime,
          approvedAccountScope: setupOpts.approvedAccountScope,
          skipSandboxChecks: setupOpts.skipSandboxChecks,
        } : {}),
      },
      env: opts.env,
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
          statusLines: formatRunStatus({
            completed,
            current: title.replace(/…$/, ''),
            waitingForUser: false,
            waitingDetail: 'readiness check in progress; press Esc to go back without saving.',
          }),
          lines: ['Your draft is still here. Press Esc to go back without saving.'],
        }), (action) => {
          if (action.kind === 'back') cancel();
        });
        waiting('Checking Straddle skills…');
        worker.on('message', (message: CheckMessage) => {
          if (!current) return;
          if (message.kind === 'checking') { waiting(message.title, message.completed); return; }
          if (message.kind === 'confirm') {
            void Promise.resolve(this.screen.discardInput?.()).then(() => {
              if (!current) return;
              this.screen.show(this.page({
                kind: 'menu',
                title: message.title,
                statusLines: formatRunStatus({
                  completed: message.completed ?? [],
                  current: message.title.replace(/\?$/, ''),
                  waitingForUser: true,
                  waitingDetail: 'choose whether to download and verify the Straddle skills or cancel.',
                }),
                lines: message.lines.map(clean),
                items: message.options.map((label) => ({ label })),
              }), (action) => {
                if (action.kind !== 'choose' || action.index !== 0) { cancel(); return; }
                waiting('Downloading and verifying skills…', message.completed);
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

  async configure(context: Receipt['context'], opts: JourneyOptions, sdkForLanguage: Readonly<Record<string, Choices['sdk']>> = SDK_FOR_LANGUAGE,
    saved?: Receipt, correct?: () => Promise<void>, fresh = false) {
    const probeController = new AbortController();
    try {
      return await this.runConfigure(context, opts, sdkForLanguage, probeController.signal, saved, correct, fresh);
    } finally {
      probeController.abort();
    }
  }

  private async runConfigure(context: Receipt['context'], opts: JourneyOptions, sdkForLanguage: Readonly<Record<string, Choices['sdk']>>,
    probeSignal: AbortSignal, saved?: Receipt, correct?: () => Promise<void>, fresh = false) {
    let detection: PickerDetection | undefined;
    const scope = saved ?? opts;
    const setupDone = !fresh && !!stepRecord(scope.repo, scope.exclude, 'straddle-setup')?.done;
    const legacyAdopted = isAdoptedReceipt(saved);
    const integrationPlanApproval = fresh ? null
      : planApprovalStatus(scope.repo, scope.exclude, INTEGRATION_PLAN, saved?.context.addCapability, legacyAdopted);
    const planDone = integrationPlanApproval?.state === 'approved';
    const pendingChoices = planDone && saved?.context.planRevisionFor === integrationPlanApproval.hash ? context.choices : undefined;
    const pendingRevision = Boolean(pendingChoices);
    const savedChoice = savedDelivery(context);
    const initialDeveloperDelivery: SavedDelivery | null = savedChoice?.source === 'developer' ? savedChoice : null;
    let developerDelivery: SavedDelivery | null = initialDeveloperDelivery;
    let deliveryEdited = false;
    const { planLog, migrationPath, delivery: initialDelivery } = repoDelivery(scope.repo, scope.exclude, context, {
      fresh,
      saved: developerDelivery,
    });
    const settled = pendingChoices ? undefined : planLog.settled;
    const savedModel = planChoice('integrationType', settled?.integrationType);
    const savedProducts = planChoice('products', settled?.products);
    const savedSdk = planChoice('sdk', settled?.sdk);
    const developerSdk = context.choices?.sdk && context.sdkSource !== 'detected' ? context.choices.sdk : undefined;
    const initialSdk = pendingChoices?.sdk ?? savedSdk ?? developerSdk ?? detectSdkForContext(context);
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
    } = {
      language: context.language.value,
      framework: context.framework.value,
      answers: baselineAnswers,
      sdkSource: draft.sdkSource,
    };
    const recordBaseline = <K extends Field>(key: K) => {
      if (baseline.answers[key] === undefined && draft.answers[key] !== undefined) {
        baseline.answers[key] = draft.answers[key];
        if (key === 'sdk') baseline.sdkSource = draft.sdkSource;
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
    let keyReplaced = false;
    let integrationTypeEdited = false;
    const migrationPlanApproval = !fresh && migrationPath
      ? planApprovalStatus(scope.repo, scope.exclude, MIGRATION_PLAN)
      : null;
    const computeDraftImpact = (currentAccess: SandboxSession['access'], currentDelivery: ReturnType<typeof resolveDraftDelivery>) => {
      const snapshot = draft.snapshot(context.language.value, context.framework.value);
      const effectiveSnapshot: DraftSnapshot = developerDelivery && developerDelivery.value !== snapshot.answers.notificationPath
        ? {
          ...snapshot,
          answers: { ...snapshot.answers, notificationPath: developerDelivery.value },
        }
        : snapshot;
      return computeRevisionImpact({
        initial: baseline,
        current: effectiveSnapshot,
        context,
        access: currentAccess,
        delivery: currentDelivery,
        planLog,
        planApproved: planDone,
        pendingRevision,
      });
    };
    const isDraftDirty = () =>
      fields.some((key) => baseline.answers[key] !== undefined && draft.answers[key] !== baseline.answers[key]);
    const revertDraft = () => {
      for (const key of fields) {
        const initialValue = baseline.answers[key];
        if (initialValue === undefined) delete draft.answers[key];
        else (draft.answers as Record<Field, Answers[Field]>)[key] = initialValue;
        delete draft.highlights[key];
      }
      draft.sdkSource = baseline.sdkSource;
      developerDelivery = initialDeveloperDelivery;
      deliveryEdited = false;
      integrationTypeEdited = false;
      const restoredDelivery = resolveDraftDelivery();
      draft.notificationSource = restoredDelivery.source;
      if (baseline.answers.notificationPath === undefined && restoredDelivery.value) {
        draft.answers.notificationPath = restoredDelivery.value;
      }
      if (draft.active === 'review' && !draft.complete()) {
        draft.active = fields.find((key) => !draft.answers[key]) ?? 'review';
      }
      this.summary = draft.summary();
    };
    const buildDraftView = (currentImpact: ReturnType<typeof computeDraftImpact>): DraftViewState => ({
      model: draft.answers.integrationType ?? 'direct',
      products: draft.answers.products ?? 'not decided',
      usage: context.straddleUsage ?? this.facts?.straddleUsage ?? null,
      impact: currentImpact,
      planLog: planLog.rows.length > 0 ? planLog : undefined,
      planState: integrationPlanApproval?.state ?? (planLog.rows.length > 0 ? 'draft' : undefined),
      dirty: isDraftDirty(),
      facts: this.facts,
    });
    for (; ;) {
      const language = context.language.value;
      this.stack = `${clean(language)} · ${clean(context.framework.value)}`;
      this.summary = draft.summary();
      if (changeConnection) {
        const choice = await this.connectSandbox(opts.repo, opts.env, { setup: !setupDone, plan: !planDone || pendingRevision });
        if (choice) {
          connection = choice;
          if (choice.keyReplaced) keyReplaced = true;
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
      const draftView = buildDraftView(impact);
      if (field !== 'review') {
        const clientPicker = field === 'client'
          ? agentPicker(detection ??= await detectPickerAgents(opts.env, opts.repo, opts.resolvedBundle), draft.answers.client)
          : undefined;
        const editor = field === 'client' ? clientPicker! : draft.editor(
          field, field === 'sdk' ? sdkRecommendation(context, sdkForLanguage) : null, access,
        );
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
          draftView,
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
        } else if (action.kind === 'revert') {
          revertDraft();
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
        ...shared, kind: 'review', draftView,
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
          ...(status ? [status.progress, ...(planRevision ? [] : ['Decisions in a saved plan take precedence. To change the plan, review it with your agent.'])] : []),
          '', 'Review straddle-plan-visual.html and approve the plan and each Sandbox write in the agent.',
          'Returning to Wizard is optional. Companion won’t start automatically.',
        ], items: [
          { label: mismatch && !(savedModel && !integrationTypeEdited) ? 'Edit business model' : mismatch || needKey ? 'Change connection' : mixedDelivery ? 'Edit payment updates' : client === 'existing' ? 'Check skills' : 'Check skills and agent' },
          { label: mismatch && !(savedModel && !integrationTypeEdited) ? 'Change connection' : 'Edit decisions' },
          { label: 'Discard draft and go Home' },
        ]
      });
      const action = await this.show(review);
      if (action.kind === 'revert') {
        revertDraft();
        continue;
      }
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
      const skills = programSkills('integration', context.providers ?? []);
      const pending = fresh ? skills : pendingSkillsFor(
        saved ? savedProgressItems(saved)
          : progress(scope.repo, scope.exclude, skills.map(skill => ({ skill, total: 0 })), [], false, 'integration'),
        planRevision ?? undefined,
      );
      let previousReadiness = saved?.context.readiness;
      let invalidateEnvWriteDecision = keyReplaced;
      let skipSandboxChecks = false;
      for (; ;) {
        const planSandbox: SandboxSession = connection.save
          ? { kind: 'setup', access: connection.session.access }
          : connection.session;
        const setupPlan = upfrontSetupPlan({
          repo: opts.repo,
          env,
          skills: pending,
          environment: this.environment,
          bundlePath: opts.bundlePath,
          resolvedBundle: opts.resolvedBundle,
          client: client === 'existing' ? null : client,
          mode,
          sandbox: planSandbox,
          previousReadiness,
          expectedModel: model,
          envWriteDecision: invalidateEnvWriteDecision ? undefined : saved?.context.envWriteDecision,
          keyReplaced,
        });
        if (setupPlan.conflicts.length > 0) {
          const conflictItems: Array<{ label: string; value: 'connection' | 'plan' | 'back' }> = [
            { label: 'Change connection', value: 'connection' },
            ...(setupPlan.planOnlyAvailable ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
            { label: 'Back to draft', value: 'back' },
          ];
          const picked = await this.show(this.page({
            kind: 'menu',
            title: 'Sandbox conflict detected',
            lines: [
              ...setupPlan.conflicts.map((c) => clean(c.detail)),
              'Zero network requests were sent and your draft is kept.',
            ],
            items: conflictItems.map(({ label: itemLabel }) => ({ label: itemLabel })),
          }));
          const choice = picked.kind === 'choose' ? conflictItems[picked.index]?.value : 'back';
          if (choice === 'connection') changeConnection = true;
          if (choice === 'plan') {
            connection = { session: { kind: 'plan' } };
            continue;
          }
          break;
        }
        let approvedActions: UpfrontSetupAction['id'][] = [];
        if (setupPlan.needsConsent && !opts.yes && !skipSandboxChecks) {
          const hasDownload = setupPlan.actions.some((a) => a.id === 'download-skills');
          const hasSandbox = setupPlan.actions.some((a) => a.id !== 'download-skills');
          const promptTitle = hasDownload && hasSandbox
            ? 'Run setup checks?'
            : hasDownload
              ? 'Download the Straddle skills?'
              : 'Check Sandbox access before starting?';
          const approveLabel = hasDownload && hasSandbox
            ? 'Download skills and run Sandbox checks'
            : hasDownload
              ? 'Download'
              : 'Run Sandbox checks';
          const choiceItems: Array<{ label: string; value: 'approve' | 'plan' | 'skip' | 'back' }> = [
            { label: approveLabel, value: 'approve' },
            ...(!hasDownload && hasSandbox && setupPlan.planOnlyAvailable ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
            ...(!hasDownload && hasSandbox ? [{ label: 'Continue without checking', value: 'skip' as const }] : []),
            { label: 'Back to draft', value: 'back' },
          ];
          const consent = await this.show(this.page({
            kind: 'menu',
            title: promptTitle,
            statusLines: formatRunStatus({
              completed: ['Local tools and cache checked'],
              current: promptTitle.replace(/\?$/, ''),
              waitingForUser: true,
              waitingDetail: hasDownload
                ? 'choose whether to download and verify the Straddle skills or cancel.'
                : 'choose whether to run read-only Sandbox checks or continue without checking.',
            }),
            lines: [
              ...setupPlan.offlineSummary.map(clean),
              'Will run:',
              ...setupPlan.actionSummary.map((line) => `  • ${clean(line)}`),
              'Declining sends zero network requests and keeps your draft.',
              setupPlan.separateApprovalsNote,
            ],
            items: choiceItems.map(({ label: itemLabel }) => ({ label: itemLabel })),
          }));
          const picked = consent.kind === 'choose' ? choiceItems[consent.index]?.value : 'back';
          if (picked === 'back' || !picked) break;
          if (picked === 'plan') {
            connection = { session: { kind: 'plan' } };
            skipSandboxChecks = true;
            continue;
          }
          if (picked === 'skip') {
            skipSandboxChecks = true;
          } else {
            approvedActions = setupPlan.actions.map((a) => a.id);
          }
        } else if (setupPlan.needsConsent && opts.yes && !skipSandboxChecks) {
          approvedActions = setupPlan.actions.map((a) => a.id);
        }
        const result = await this.check({ ...opts, env }, answers, {
          skills: pending,
          sandbox: planSandbox,
          previousReadiness,
          expectedModel: model,
          envWriteDecision: invalidateEnvWriteDecision ? undefined : saved?.context.envWriteDecision,
          keyReplaced,
          approvedActions,
          approvedConfigMtime: setupPlan.configMtime,
          approvedAccountScope: setupPlan.accountScope,
          skipSandboxChecks,
        });
        if (!result) break;
        if (result.readiness) {
          previousReadiness = result.readiness;
          invalidateEnvWriteDecision ||= Boolean(result.invalidateEnvWriteDecision);
          keyReplaced = false;
        }
        const completed = result.completed ?? [];
        const missing = result.kind === 'ready' && mode === 'auto' && !result.state?.version;
        const failure = result.kind === 'failed' ? clean(result.reason) : missing
          ? `Wizard couldn’t run ${label}. Check your PATH or choose Use existing session.`
          : mode === 'auto' && client !== 'existing' && result.state?.loggedIn === false
            ? `Sign in with ${LOGIN_COMMAND[client]} in another terminal, then retry.` : null;
        if (failure || result.kind === 'failed') {
          const isSandboxFailure = result.kind === 'failed' && Boolean(result.readiness);
          const isConflictFailure = result.kind === 'failed' && Boolean(result.conflict);
          const recoverItems: Array<{ label: string; value: 'retry' | 'back' | 'client' | 'existing' | 'connection' | 'plan' | 'skip' }> = [
            { label: 'Retry', value: 'retry' },
            ...(isSandboxFailure ? [{ label: 'Change connection', value: 'connection' as const }] : []),
            ...(isSandboxFailure && !isConflictFailure && setupPlan.bundle ? [{ label: 'Continue without Sandbox check', value: 'skip' as const }] : []),
            ...(isSandboxFailure && setupPlan.planOnlyAvailable ? [{ label: 'Plan without credentials', value: 'plan' as const }] : []),
            { label: 'Back to draft', value: 'back' },
            ...(result.kind === 'ready' ? [{ label: 'Change coding agent', value: 'client' as const }] : []),
            ...(result.kind === 'ready' && mode === 'auto' ? [{ label: 'Use existing session', value: 'existing' as const }] : []),
          ];
          const recover = await this.show(this.page({
            kind: 'menu',
            title: isConflictFailure ? 'Sandbox verification stopped' : 'Readiness check failed',
            lines: [failure!],
            statusLines: formatRunStatus({
              completed,
              current: isConflictFailure ? 'Sandbox verification stopped' : 'Readiness check failed',
              waitingForUser: true,
              waitingDetail: 'choose how to retry or go back to the draft.',
            }),
            items: recoverItems.map(({ label: itemLabel }) => ({ label: itemLabel })),
          }));
          const choice = recover.kind === 'choose' ? recoverItems[recover.index]?.value : 'back';
          if (choice === 'retry') continue;
          if (choice === 'connection') { changeConnection = true; break; }
          if (choice === 'plan') { connection = { session: { kind: 'plan' } }; skipSandboxChecks = true; continue; }
          if (choice === 'skip') { skipSandboxChecks = true; continue; }
          if (choice === 'client') draft.jump('client');
          // A CLI that isn't installed can't hold the existing session, so the handoff names no agent.
          if (choice === 'existing') {
            if (missing) draft.chooseAgent('existing');
            else draft.choose('mode', 0);
          }
          break;
        }
        const readiness = result.readiness;
        const configDetails = [
          `Skill bundle: ${bundleLabel(result.bundle)}`,
          `Agent: ${mode === 'manual' ? `${label} (existing session)` : `${label} ${clean(result.state?.version ?? 'installed')}`}`,
          ...(result.state ? [
            `Straddle plugin: ${result.state.plugin.state}${result.state.plugin.version ? ` (${clean(result.state.plugin.version)})` : ''}`,
            `API MCP: ${clean(result.state.apiMcp)}`,
          ] : []),
          ...(readiness ? [
            `CLI reachability: ${readiness.cliReachability}`,
            `CLI auth: ${readiness.cliAuth}`,
            `Managed API MCP: ${readiness.apiMcp}${result.mcpDetail ? ` (${clean(result.mcpDetail)}; continuing with verified CLI)` : ''}`,
          ] : []),
          ...result.lines.map(clean),
        ];
        const activeSession = connection.session;
        const proceed = await this.chooseMenu(this.page({
          kind: 'menu',
          title: `Continue with ${label}?`,
          statusLines: formatRunStatus({
            completed,
            current: 'Readiness checks done',
            waitingForUser: true,
            waitingDetail: connection.save
              ? 'choose whether to save the key and draft or go back.'
              : 'choose whether to save the draft or go back.',
          }),
          privacy: true,
          lines: [
            `First: ${activeSession.kind === 'plan' ? 'straddle-plan' : first}.`,
            `Agent: ${mode === 'manual' ? `${label} (use existing session)` : `${label} (launch in this terminal)`}`,
            `Environment: ${this.environment === 'production' ? 'Production (read-only)' : `Sandbox (${connectionLabel(activeSession)})`}`,
            ...(result.mcpDetail ? [`Managed API MCP unavailable (${clean(result.mcpDetail)}). Continuing with verified CLI.`] : []),
            ...(connection.save ? ['Replace CLI credentials for all projects? This saves the key in ~/.config/straddle/config.toml. Configure your app separately.'] : []),
            ...(impact.changed.length > 0 ? ['Revised scope:', ...formatRevisionLines(impact)] : []),
            saved ? 'Update this run and continue from its saved files.' : 'Save the draft in .straddle-wizard. Earlier run files will be kept alongside the new run.',
            'Approvals stay with you: Wizard asks before installing a plugin or starting an agent, and your agent asks before editing code or making Sandbox writes.',
          ],
          items: [
            { label: connection.save ? 'Save key and draft' : mode === 'manual' ? 'Save and prepare handoff' : 'Save and review launch' },
            { label: 'Back to draft' },
          ],
          index: connection.save ? 1 : 0,
        }), configDetails);
        if (proceed !== 0) break;
        if (connection.save && !connection.save()) {
          await this.show(this.page({ kind: 'info', title: 'Couldn’t save the CLI key', lines: ['Check permissions on your Straddle CLI config. Retry from the draft or press S to change the connection.'] }));
          break;
        }
        const savedNewKey = Boolean(connection.save);
        this.sandbox = activeSession;
        this.notice = connectionLabel(activeSession);
        this.checked = result.state;
        this.keyReplaced = keyReplaced;
        this.invalidateEnvWriteDecision = invalidateEnvWriteDecision || savedNewKey;
        if (savedNewKey) {
          const { credentials, access, accountScope, configMtime, unconfirmedLogin } = readinessSource(opts.repo, env, this.environment, activeSession);
          this.readiness = reconcileReadiness(undefined, {
            session: mode === 'manual' ? 'existing-session' : 'wizard-managed',
            client: client === 'existing' ? null : client,
            environment: this.environment, credentials, access, accountScope, configMtime, unconfirmedLogin,
          }).snapshot;
        } else {
          this.readiness = readiness;
        }
        const persisted = persistDelivery(developerDelivery);
        const finalChoices: Choices = { ...choices, notificationPath: persisted.notificationPath };
        return {
          client,
          mode,
          choices: finalChoices,
          notificationSource: persisted.notificationSource,
          sdkSource: draft.sdkSource,
          deliveryEdited,
          choicesEdited,
          bundle: result.bundle,
          env,
          readiness: this.readiness,
          invalidateEnvWriteDecision: this.invalidateEnvWriteDecision,
          keyReplaced: this.keyReplaced,
          skipSandboxChecks,
          mcpDetail: result.mcpDetail,
        };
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
    let statusLines: string[];
    type MenuAction = 'reconnect' | 'retry' | 'report' | 'log' | 'edit' | 'exit';
    const menuItems: Array<{ label: string; hint?: string; value: MenuAction }> = [];
    let recoveryStep: SkillName | undefined;

    if (loaded.kind === 'found') {
      const saved = loaded.receipt;
      const items = savedProgressItems(saved);
      const changed = saved.sessions.at(-1)?.changedFiles;
      const stopped = saved.state === 'blocked' || saved.state === 'aborted';
      const guidedUpgrade = isGuidedUpgrade(saved);
      if (stopped && !guidedUpgrade) {
        const { recovery } = diagnoseSavedStop(saved, {
          items,
          env,
          sandbox: this.sandbox,
          environment: this.environment,
        });
        title = recovery.headline;
        recoveryStep = recovery.step ?? undefined;
        statusLines = items.length
          ? formatProgramRunStatus({
            items,
            start: recovery.step ?? undefined,
            currentAction: recovery.headline,
            waitingForUser: true,
            waitingDetail: recovery.action,
          })
          : formatRunStatus({
            completed: [],
            current: recovery.headline,
            waitingForUser: true,
            waitingDetail: recovery.action,
          });
        lines.push(...formatStopRecoveryLines(recovery, 'workspace'));
        if (changed?.length) lines.push(`Changed files: ${changed.map(clean).join(', ')}`);
        const hasReport = lines.length > 0 && report.length > 0;
        if (recovery.canReconnectSandbox && recovery.canRetryStep) {
          menuItems.push({ label: `Reconnect Sandbox and retry ${recovery.stepTitle}`, value: 'reconnect' });
        }
        if (recovery.canRetryStep) {
          menuItems.push({ label: `Retry ${recovery.stepTitle}`, value: 'retry' });
        }
        if (hasReport) menuItems.push({ label: 'View full report', value: 'report' });
        if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
        if (saved.program === 'integration') menuItems.push({ label: 'Edit saved answers', value: 'edit' });
        menuItems.push({ label: 'Exit to terminal', value: 'exit' });
      } else {
        const program = guidedUpgrade ? 'Guided SDK upgrade' : saved.program === 'integration' ? 'Integration' : clean(saved.program);
        title = `${program} · ${saved.state}`;
        const setup = saved.program === 'integration' && stepRecord(saved.repo, saved.exclude, 'straddle-setup');
        const setupPending = Boolean(setup && !setup.done);
        const continueHint = setupPending || guidedUpgrade || saved.state === 'completed'
          ? ''
          : `Run ${wizardCommandPrefix({ env })} to continue from the saved files.`;
        lines.push(
          clean(saved.stateReason),
          savedStatus(saved, env).progress,
          ...(changed?.length ? [`Changed files: ${changed.map(clean).join(', ')}`] : []),
          ...(continueHint ? [continueHint] : []),
        );
        const lastStart = saved.sessions.at(-1)?.skills[0];
        const currentAction = saved.state === 'completed'
          ? 'Run complete'
          : setupPending
            ? 'Setup pending'
            : guidedUpgrade ? 'Guided SDK upgrade' : '';
        const waitingForUser = saved.state !== 'completed';
        const waitingDetail = saved.state === 'completed'
          ? 'run finished; review the report or exit to the terminal.'
          : setupPending
            ? 'Connect to Sandbox before implementation, or reopen this draft.'
            : guidedUpgrade
              ? 'Run the upgrade command below to check your current files.'
              : saved.state === 'ready' ? continueHint : 'Review the status below and run the Wizard when ready.';
        statusLines = items.length
          ? formatProgramRunStatus({ items, start: lastStart, currentAction, waitingForUser, waitingDetail })
          : formatRunStatus({
            completed: saved.state === 'completed' ? ['Guided SDK upgrade'] : [],
            current: currentAction,
            waitingForUser,
            waitingDetail,
          });
        const hasReport = lines.length > 0 && report.length > 0;
        menuItems.push({ label: 'Exit to terminal', value: 'exit' });
        if (hasReport) menuItems.push({ label: 'View full report', value: 'report' });
        if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
        if (saved.program === 'integration' && saved.state !== 'completed') {
          menuItems.push({ label: 'Edit saved answers', value: 'edit' });
        }
      }
    } else {
      statusLines = formatRunStatus({
        completed: [],
        current: code ? 'Wizard stopped' : 'Run complete',
        waitingForUser: false,
        waitingDetail: code ? 'review the output below or exit to the terminal.' : 'run finished; exit to the terminal when ready.',
      });
      menuItems.push({ label: 'Exit to terminal', value: 'exit' });
      if (this.logAvailable) menuItems.push({ label: 'Open session log', value: 'log' });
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
  let action: ResultAction | undefined;
  for (; ;) {
    const targetOpts = action ? { ...opts, repo: action.repo, workspace, explicitDir: true } : opts;
    const code = action?.kind === 'retry'
      ? await retryStep(targetOpts, { reconnectSandbox: action.reconnectSandbox, step: action.step })
      : action?.kind === 'edit'
        ? await resume(targetOpts, false)
        : await start('integration', targetOpts);
    if (code === 130 && !workspace.checked && !action) return code;
    const interrupt = () => { workspace.release(); process.exit(code); };
    process.prependOnceListener('SIGINT', interrupt);
    action = await workspace.result(code, opts.env);
    process.off('SIGINT', interrupt);
    if (!action) return code;
  }
}
