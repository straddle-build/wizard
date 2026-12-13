import { basename, extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ASK_NOTICE, askAboutChoice, askableChoice, inlineAnswer, optionNames, type InlineOptions } from './choice-ask.ts';
import { BINARY, CLIENT_LABEL, CLIENT_NAMES, type ClientState, type Handoff } from './clients.ts';
import type { RepoFacts } from './discovery.ts';
import { resolveExecutable } from './exec-path.ts';
import { fields, IntegrationDraft, labels, type Answers } from './integration-draft.ts';
import { planDecisions, savedStatus, start, type JourneyOptions } from './journey.ts';
import { openFile, redact, writeLog } from './log.ts';
import { stepRecord } from './progress.ts';
import { loadReceipt, type Choices, type Receipt } from './receipt.ts';
import { modelMatches, planModel, sandboxEnv, type SandboxSession } from './sandbox.ts';
import { discardPending } from './terminal.ts';
import { sanitize } from './tui.ts';
import { Prompter, type Option } from './ui.ts';
import type { CheckMessage } from './workspace-check.ts';
import { connectSandbox, connectionLabel, type Connection } from './workspace-sandbox.ts';
import { clean, formatBody, type Action, type BodyLine, type Page, type Screen, type View } from './workspace-screen.ts';

export class Workspace extends Prompter {
  private readonly screen: Screen;
  readonly section?: string;
  private active = false;
  private repo = '';
  private stack = '';
  private blocks: BodyLine[] = [];
  private reviewing = false;
  private summary?: Page['summary'];
  private notice?: string;
  private printOnExit?: string;
  checked?: ClientState;
  sandbox?: SandboxSession;
  logAvailable = false;

  constructor(screen: Screen, section?: string) {
    super(process.stdin, process.stdout, true);
    this.section = section;
    this.screen = screen;
  }

  private interrupt = () => {
    this.release();
    if (!process.listenerCount('SIGINT')) process.exit(130);
  };

  release() {
    this.screen.release();
    this.active = false;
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
      section: this.section, summary: this.summary, notice: this.notice, ...view
    };
  }

  private async show(page: Page): Promise<Action> {
    if (!this.active) {
      process.prependListener('SIGINT', this.interrupt);
      await discardPending(process.stdin);
      this.active = true;
    }
    return new Promise((resolve) => this.screen.show(page, resolve));
  }

  update(patch: Partial<Pick<Page, 'title' | 'lines' | 'blocks' | 'notice'>>) {
    this.screen.update?.(patch);
  }

  private async answer(question: string, opts: InlineOptions, title: string) {
    const controller = new AbortController();
    const busy = () => this.screen.show(this.page({
      kind: 'busy', title, spinner: true, detour: true, notice: 'Esc to return',
    }), () => controller.abort());
    busy();
    return inlineAnswer(question, opts, controller.signal, async () => {
      const action = await this.show(this.page({
        kind: 'menu', title: 'Download the Straddle skills?', detour: true, index: 1,
        items: [{ label: 'Download' }, { label: 'Skip download' }],
      }));
      if (action.kind !== 'choose') { controller.abort(); return false; }
      if (action.index !== 0) return false;
      busy();
      return true;
    }, text => this.update({ lines: text.split('\n') }));
  }

  // Ask on pages of their own, so nothing typed there reaches the choice they return to.
  private async detour(field: keyof Choices, opts: InlineOptions, about: string[], index?: number, label = labels[field]) {
    const title = `Return to: ${label}`;
    await askAboutChoice(field, index, async (placeholder, answer) => {
      const input = await this.show(this.page({
        kind: 'input', title, placeholder, detour: true, notice: this.summary && 'Your draft hasn’t changed.',
        lines: [ASK_NOTICE, '', ...(answer?.split('\n') ?? about)],
      }));
      return input.kind === 'input' ? input.value : null;
    }, question => this.answer(question, opts, title));
    await this.screen.discardInput?.();
  }

  override async askChoice(field: keyof Choices, opts: InlineOptions) {
    await this.detour(field, opts, optionNames(field));
  }

  async home(opts: Pick<JourneyOptions, 'repo' | 'env' | 'bundlePath'>, run: (args: string[]) => Promise<void>) {
    const { runHome } = await import('./home.ts');
    return runHome({
      cwd: opts.repo, env: opts.env, run,
      show: view => this.show(this.page(view)),
      ask: async (question, client) => {
        const { runAsk } = await import('./ask.ts');
        let answer = '';
        const code = await runAsk({
          question, client, env: opts.env, bundlePath: opts.bundlePath,
          write: chunk => { answer += chunk; },
          confirmDownload: async () => await this.choose('Download the Straddle skills?', [
            { label: 'Download', value: true }, { label: 'Skip download', value: false },
          ], 1) ?? false,
        });
        return code === 130 ? null : answer;
      },
    });
  }

  project(repo: string) {
    this.repo = repo;
    this.stack = '';
    this.summary = undefined;
    this.notice = undefined;
    this.checked = undefined;
    this.sandbox = undefined;
    this.logAvailable = false;
    this.blocks = [];
  }

  review(facts: RepoFacts, context: Receipt['context'], providers: string) {
    this.reviewing = true;
    this.stack = `${clean(context.language.value)} · ${clean(context.framework.value)}`;
    this.say(this.stack);
    this.say(clean(facts.root));
    this.say(`Straddle SDK: ${facts.straddleSdk?.package ?? 'not detected'}`);
    if (facts.straddleUsage) this.say(`Existing Straddle calls: ${facts.straddleUsage.files.slice(0, 3).map(clean).join(', ')}`);
    this.say(`Payment providers: ${clean(providers)}`);
    if (facts.bankLink) this.say('Plaid Link found. Your agent will ask about keeping it or switching to Bridge.');
    if (facts.truncated || facts.errors.length) this.say('Some files could not be checked. Review the detected project before continuing.');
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

  async launch(label: string, steps: string, previous: boolean) {
    const action = await this.show(this.page({
      kind: 'menu', title: `Start ${label} here?`,
      ...this.body([`${previous ? 'Reopen the session' : 'Open a session'} for ${steps}.`,
        'Answer questions and approve the plan and each Sandbox write directly in the agent. Starting grants no approvals.',
      `Exit ${label} to return to Wizard.`, '', ...this.takeBlocks()]),
      items: [{ label: 'Start' }, { label: 'Stop and resume later' }],
    }));
    return action.kind === 'choose' && action.index === 0;
  }

  async handoff(label: string, handoff: Handoff, earlier: string) {
    const body = [...(earlier ? [earlier] : []), ...handoff.steps.slice(0, 2), '', handoff.prompt, '', ...handoff.steps.slice(2)].map(sanitize);
    const action = await this.show(this.page({
      kind: 'handoff', title: `Use an existing ${label} session`,
      ...this.body([`No agent started. Print the message to copy it into ${label}, or scroll to read it here.`, '',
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

  private async check(opts: JourneyOptions, answers: Answers) {
    const label = CLIENT_LABEL[answers.client];
    const worker = new Worker(new URL(`./workspace-check${extname(import.meta.url)}`, import.meta.url), {
      workerData: { client: answers.client, label, bundlePath: opts.bundlePath, yes: opts.yes }, env: opts.env,
    });
    type Outcome = Extract<CheckMessage, { kind: 'ready' | 'failed' }> | null;
    let current = true;
    try {
      return await new Promise<Outcome>((resolve) => {
        const waiting = (title: string) => this.screen.show(this.page({
          kind: 'busy', title,
          lines: ['Your draft is still here. Press Esc to go back without saving.']
        }), (action) => {
          if (action.kind === 'back') resolve(null);
        });
        waiting('Checking Straddle skills…');
        worker.on('message', (message: CheckMessage) => {
          if (!current) return;
          if (message.kind === 'checking') { waiting(message.title); return; }
          if (message.kind === 'confirm') {
            this.screen.show(this.page({
              kind: 'menu', title: message.title, lines: message.lines.map(clean),
              items: message.options.map((label) => ({ label }))
            }), (action) => {
              if (action.kind !== 'choose' || action.index !== 0) { resolve(null); return; }
              waiting('Downloading and verifying skills…');
              worker.postMessage(action.index);
            });
            return;
          }
          resolve(message);
        });
        worker.once('error', (error) => resolve({ kind: 'failed', reason: error.message }));
        worker.once('exit', (code) => resolve({ kind: 'failed', reason: `Readiness check stopped (exit ${code}).` }));
      });
    } finally {
      current = false;
      worker.unref();
      void worker.terminate();
    }
  }

  async configure(context: Receipt['context'], opts: JourneyOptions, sdkForLanguage: Record<string, Choices['sdk']>,
    saved?: Receipt, correct?: () => Promise<void>, fresh = false) {
    const installed = new Set(CLIENT_NAMES.filter((name) => resolveExecutable(BINARY[name], opts.env, { cwd: opts.repo })));
    const scope = saved ?? opts;
    const setupDone = !fresh && !!stepRecord(scope.repo, scope.exclude, 'straddle-setup')?.done;
    const planDone = !fresh && !!stepRecord(scope.repo, scope.exclude, 'straddle-plan')?.done;
    const savedModel = fresh ? undefined : planModel(planDecisions(scope).integrationType);
    const draft = new IntegrationDraft({
      ...context.choices,
      ...(savedModel ? { integrationType: savedModel } : {}),
      client: opts.client ?? saved?.client ?? undefined, mode: opts.mode ?? saved?.mode ?? undefined,
    });
    const status = saved && savedStatus(saved);
    const env = sandboxEnv(opts.env);
    let connection: Connection | undefined;
    let changeConnection = true;
    for (; ;) {
      const language = context.language.value;
      this.stack = `${clean(language)} · ${clean(context.framework.value)}`;
      this.summary = draft.summary();
      if (changeConnection) {
        const choice = await connectSandbox((view) => this.show(this.page({ ...view, notice: undefined })), opts.repo, opts.env, setupDone, planDone);
        if (choice) {
          connection = choice;
          draft.setAccess(choice.session.access);
          this.summary = draft.summary();
        }
        changeConnection = false;
      }
      if (!connection) return null;
      const { session } = connection;
      const { access } = session;
      this.notice = `S Change · ${connectionLabel(session)}${connection.save ? ' · pending' : ''}`;
      const shared = { editable: true, correct: !!correct, detour: !!draft.origin };
      const field = draft.active;
      if (field !== 'review') {
        const editor = draft.editor(field, language, sdkForLanguage[language], installed, access);
        const page = this.page({ ...shared, ...editor, kind: 'edit', field: fields.indexOf(field), askable: askableChoice(field) });
        let action = await this.show(page);
        while (action.kind === 'help' && askableChoice(field)) {
          const index = action.option === 'all' ? undefined : action.option ?? page.index;
          const item = index === undefined ? undefined : editor.items[index]!;
          await this.detour(field, { env: opts.env, bundlePath: opts.bundlePath, client: draft.answers.client },
            item ? [item.help ?? item.hint ?? '', item.detail ?? ''] : editor.items.map(option => option.label), index, item?.label);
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
        } else if (action.kind === 'jump') draft.jump(fields[action.index]!);
        else if (action.kind === 'sandbox') changeConnection = true;
        else if (action.kind === 'choose') draft.choose(field, action.index);
        else if (action.kind === 'correct') await correct?.();
        continue;
      }
      const answers = draft.complete()!;
      const { client, mode, ...choices } = answers;
      const label = CLIENT_LABEL[client];
      const model = savedModel ?? choices.integrationType;
      const mismatch = access && !modelMatches(access, model);
      const needKey = setupDone && planDone && session.kind !== 'connected';
      const first = session.kind === 'plan' || (setupDone && !planDone) ? 'straddle-plan' : !setupDone ? 'straddle-setup' : 'the next unfinished step';
      const handoff = session.kind === 'plan' ? `Plan only. ${setupDone ? 'Setup complete.' : 'Setup stays pending.'} No Straddle API requests.`
        : session.kind === 'setup' ? 'Setup stops on blockers. Connect a verified CLI key before implementation.'
          : 'Wizard will ask before saving the verified key for the CLI.';
      const conflict = model === 'not decided'
        ? `${access} access. ${access === 'Embed' ? 'Choose SaaS or Marketplace.' : 'Choose Direct or change the key.'}`
        : `${savedModel ? 'Plan' : 'Draft'}: ${model}. Key: ${access}. ${access === 'Direct' ? 'A platform needs Embed access.' : 'Direct needs a key for your own business.'}`;
      const review = this.page({
        ...shared, kind: 'review', title: mismatch ? 'Business model mismatch' : needKey ? 'Connect before implementation' : 'Review your integration', lines: [
          ...(mismatch ? [conflict, ...(savedModel ? ['The saved plan sets this model. Change the connection or revise the plan in your agent.'] : [])] : []),
          `Start with ${first}. ${handoff}`,
          mode === 'manual' ? `Use your own ${label} conversation. Wizard won’t start an agent.` : `${label} will take over this terminal only after you choose Start.`,
          ...(context.providers?.length ? [`Include migration from ${context.providers.join(', ')}.`] : []),
          ...(status ? [status.progress, 'Decisions in a saved plan take precedence. To change the plan, review it with your agent.'] : []),
          '', 'Approve the current plan and each Sandbox write in the agent.',
        ], items: [
          { label: mismatch && !savedModel ? 'Edit business model' : mismatch || needKey ? 'Change connection' : 'Check skills and agent' },
          { label: mismatch && !savedModel ? 'Change connection' : 'Edit decisions' },
          { label: 'Discard draft and go Home' },
        ]
      });
      const action = await this.show(review);
      if (action.kind === 'correct') { await correct?.(); continue; }
      if (action.kind === 'jump') { draft.jump(fields[action.index]!); continue; }
      if (action.kind === 'sandbox') { changeConnection = true; continue; }
      if (action.kind === 'choose' && action.index === 2) return null;
      if (action.kind === 'choose' && mismatch && !savedModel) {
        if (action.index === 0) draft.jump('integrationType');
        else changeConnection = true;
        continue;
      }
      if (action.kind !== 'choose' || action.index === 1) { draft.jump(action.kind === 'back' ? 'mode' : 'products'); continue; }
      if (mismatch || needKey) { changeConnection = true; continue; }
      for (; ;) {
        const result = await this.check({ ...opts, env }, answers);
        if (!result) break;
        const failure = result.kind === 'failed' ? clean(result.reason) : mode === 'auto' && !result.state.version
          ? `Wizard couldn’t run ${label}. Check your PATH or go back and choose Use existing session.`
          : mode === 'auto' && result.state.loggedIn === false ? `Sign in to ${label} in another terminal, then retry.` : null;
        if (failure || result.kind === 'failed') {
          const recover = await this.show(this.page({
            kind: 'menu', title: 'Readiness check failed', lines: [failure!],
            items: [{ label: 'Retry' }, { label: 'Back to draft' }, { label: 'Change coding agent' }]
          }));
          if (recover.kind === 'choose' && recover.index === 0) continue;
          if (recover.kind === 'choose' && recover.index === 2) draft.jump('client');
          break;
        }
        const proceed = await this.show(this.page({
          kind: 'menu', title: `Continue with ${label}?`, lines: [
            `First: ${first}.`,
            ...(connection.save ? ['Replace CLI credentials for all projects? This saves the key in ~/.config/straddle/config.toml. Configure your app separately.'] : []),
            `Straddle skills v${result.bundle.pluginVersion} · ${mode === 'manual' ? 'Use existing session' : `${label} ${clean(result.state.version!)}`}`,
            saved ? 'Update this run and continue from its saved files.' : 'Save the draft in .straddle-wizard. Earlier run files will be kept alongside the new run.',
            'Wizard asks before installing a plugin or starting an agent.', ...result.lines.map(clean),
          ], items: [{ label: connection.save ? 'Save key and draft' : mode === 'manual' ? 'Save and prepare handoff' : 'Save and review launch' }, { label: 'Back to draft' }],
          index: connection.save ? 1 : 0,
        }));
        if (proceed.kind !== 'choose' || proceed.index !== 0) break;
        if (connection.save && !connection.save()) {
          await this.show(this.page({ kind: 'info', title: 'Couldn’t save the CLI key', lines: ['Check permissions on your Straddle CLI config. Retry from the draft or press S to change the connection.'] }));
          break;
        }
        this.sandbox = session;
        this.notice = connectionLabel(session);
        this.checked = result.state;
        return { client, mode, choices, bundle: result.bundle, env };
      }
    }
  }

  async result(code: number) {
    if (this.printOnExit) {
      this.release();
      process.stdout.write(`\n${this.printOnExit}\n`);
      return;
    }
    const loaded = loadReceipt(this.repo);
    const report = this.takeBlocks();
    const lines: string[] = [];
    let title = code ? 'Wizard stopped' : 'Run complete';
    let retry = false;
    if (loaded.kind === 'found') {
      const saved = loaded.receipt;
      title = `${saved.program === 'integration' ? 'Integration' : clean(saved.program)} · ${saved.state}`;
      const setup = saved.program === 'integration' && stepRecord(saved.repo, saved.exclude, 'straddle-setup');
      const blocked = setup && /^Status: blocked/i.test(setup.detail);
      if (setup && !setup.done) {
        retry = true;
        if (blocked) {
          title = 'Setup blocked';
          lines.push(clean(redact(setup.detail)), 'Fix the checks in straddle-setup.md, then reopen this draft.');
        } else lines.push('Setup pending. Connect to Sandbox before implementation.');
      }
      const changed = saved.sessions.at(-1)?.changedFiles;
      if (!blocked) lines.push(clean(saved.stateReason));
      lines.push(savedStatus(saved).progress,
        ...(changed?.length ? [`Changed files: ${changed.map(clean).join(', ')}`] : []),
        ...(retry || saved.state === 'completed' ? [] : ['Run wizard to continue from the saved files.']));
    }
    const items = [{ label: 'Exit to terminal' }];
    const hasReport = lines.length > 0 && report.length > 0;
    const body: BodyLine[] = lines.length ? lines : [...report];
    if (hasReport) items.push({ label: 'View full report' });
    if (this.logAvailable) items.push({ label: 'Open session log' });
    if (retry) items.push({ label: 'Reopen saved draft' });
    for (; ;) {
      const action = await this.show(this.page({ kind: 'result', title, ...this.body(body), items }));
      if (action.kind !== 'choose' || action.index === 0) break;
      if (retry && action.index === items.length - 1) return this.repo;
      if (action.index === 1 && hasReport) {
        await this.show(this.page({ kind: 'info', title: 'Run report', ...this.body(report) }));
      } else {
        const path = await writeLog(this.repo);
        if (path) openFile(path);
        body.push(path ? `Session log: ${clean(path)}` : 'No session log was recorded.');
      }
    }
  }
}

export async function preview(opts: JourneyOptions, workspace: Workspace): Promise<number> {
  let reopen: string | undefined;
  for (; ;) {
    const code = await start('integration', reopen ? { ...opts, repo: reopen, explicitDir: true } : opts);
    if (code === 130 && !workspace.checked) return code;
    const interrupt = () => { workspace.release(); process.exit(code); };
    process.prependOnceListener('SIGINT', interrupt);
    reopen = await workspace.result(code);
    process.off('SIGINT', interrupt);
    if (!reopen) return code;
  }
}
