# Straddle Wizard

Set up a Straddle integration in your project with Claude Code, Codex, or Cursor. Straddle Wizard checks your project and tools, then guides your coding agent through setup, planning, implementation, sandbox testing, and production readiness.

The integration instructions come from the versioned [Straddle plugin](https://github.com/straddle-build/skills). Wizard selects a compatible plugin release and resumes work from the plans and reports saved in your project.

## Install

Use Node.js 22.18 or later, which includes npm and npx. Check the available commands without starting an integration:

```sh
npx @straddlecom/wizard@latest --help
```

The output starts with `Straddle Wizard` and lists the guided run, individual tasks, and options. For 0.2.1, use npx. To install the global `straddle-wizard` command with 0.3.1 or later:

```sh
npm install -g @straddlecom/wizard
straddle-wizard --version
```

Upgrading from 0.2.1? Change `wizard` to `straddle-wizard` in scripts. The npx command stays the same. Finish older sessions before starting a new one in the same project. An older process can overwrite newer choices.

Wizard includes the Straddle CLI on supported macOS, Linux, and Windows systems through npm's optional platform packages. Keep optional dependencies enabled. See [CLI installation and recovery](docs/usage.md#use-the-bundled-cli) if Wizard reports a missing binary.

Run `straddle-wizard agent-context --json` to [discover commands and their approval requirements](docs/usage.md#discover-commands-for-an-agent). Discovery works offline without reading your project or starting a coding agent.

## Ask a question or choose a task

Run `straddle-wizard` to open Home. You don't need a project, an agent, or a Straddle account to browse. While Home opens, Wizard checks installed coding agents' versions and sign-in status outside your project and downloads the newest compatible Straddle skills, verified against the release's `SHA256SUMS`, while keeping typing and task selection usable. Opening Home doesn't inspect project files, check Straddle credentials, or start a conversation.

Home shows your active agent and session environment. Every fresh launch starts in **Sandbox** unless you pass `--env production` or set `STRADDLE_ENVIRONMENT=production`. Wizard never saves the environment to disk. Choose **Switch environment** on Home (or search `environment`, `sandbox`, or `production` in Ctrl+K) to toggle for the current session without losing a typed draft. Production mode allows read-only checks (`go-live`, `audit`, `upgrade`, `review`, `investigate`, `ask`, `doctor`, `status`, `summary`, `log`) and blocks build or write tasks with a one-step option to switch back to Sandbox. Wizard does not sandbox your coding agent from running the Straddle CLI directly. See [Switch environment](docs/usage.md#switch-environment).

Wizard uses the agent that launched it or your saved choice. If neither exists, Wizard selects the only signed-in agent automatically or asks once and remembers your choice when several are signed in. If your saved agent isn't ready, Wizard asks before using another one. Choose **Change agent** on Home to switch without losing a typed draft. If no agent is signed in, you can still browse Home. Wizard keeps your question, shows relevant docs links, and opens setup instructions only when you ask for them or start a task that needs an agent.

Choose **Build an integration**, **Manage an integration**, **Investigate payments**, or **Developer tools**. Press Down in the full-screen workspace or enter a menu number in numbered Home. You can also type a public question and press Enter to ask with your active agent. Answers in Wizard require a plugin with `straddle-ask`. Plugin 0.1.6 doesn't include it.

Press Ctrl+K to [find an action](docs/usage.md#use-the-interactive-workspace) and review what it will do. Use `straddle-wizard --plain` for numbered Home.

## Start an integration

Open a terminal in the project where you want to add Straddle:

```sh
cd your-project
npx @straddlecom/wizard@latest
```

The guided run takes you through the following steps:

1. Confirm the detected language, framework, and existing payment providers, along with what happens next and what requires permission.
2. Choose charges, payouts, or both and your integration type. Wizard selects a matching SDK when it detects one and defaults to HTTP POST webhooks for new integrations. Leave a choice undecided if you need help during planning.
3. Choose your coding agent and Auto or Manual mode.
4. Review the launch summary and approve any plugin install or setup commands Wizard proposes. To revise an answer, choose **Back to draft** on **Continue with** or **Change an answer** on the **Start** screen.
5. Work with your agent to approve the integration plan, implement it, test it in sandbox, and check production readiness.

You can revise the draft without starting over. Wizard keeps valid answers and summarizes what changed.

| Draft action | Full-screen workspace | Numbered workspace |
| --- | --- | --- |
| Change an answer | `1` through `6` | `g1` through `g6` |
| Correct the language or framework | `0` | `g0` |
| Read **Privacy and data** | `P` | `p` |

In interactive `--plain` mode, use the shortcuts shown at each prompt.

The agent saves `straddle-integration-plan.md` and the step reports in your project. When Wizard detects an existing payment provider, it adds a migration step after planning. Each sandbox write requires a preview and approval in the agent session.

You can plan without a key. Before implementation or testing, run `straddle auth login`, use a saved Straddle CLI login, or export a Sandbox key. If you need a key, select Sandbox and your account in [Straddle Dashboard API keys](https://dashboard.straddle.com/api-keys).

An agent connected to `straddle-api` through OAuth can read supported account data without a local key. Wizard offers to set up your project's gitignored Sandbox env file only when the next step runs your app.

In Bash or Zsh, run these commands, paste your key, and press Enter. The terminal hides the key.

```sh
export STRADDLE_ENVIRONMENT=sandbox
read -rs STRADDLE_API_KEY && export STRADDLE_API_KEY
```

To save the exported key for the Straddle CLI, pipe it to the CLI. This replaces the key in the current CLI config.

```sh
printf '%s\n' "$STRADDLE_API_KEY" | straddle auth set-token --stdin
```

Leave `STRADDLE_API_KEY` unset to use a saved login. In an interactive terminal, including with `--plain`, Wizard offers **Sign in with Straddle (opens browser)** or a hidden key field. It asks before checking an entered key and again before saving it for the CLI. See [Configure sandbox requests](docs/usage.md#configure-sandbox-requests) for PowerShell, base URLs, and scripts.

## Choose how your agent runs

Auto starts your installed agent in the current terminal. Manual prints the message and setup steps for you to use in your own agent.

| Agent | Auto prerequisite | Progress in Auto |
| --- | --- | --- |
| Claude Code | `claude` on `PATH`, signed in | Checklist in the terminal status line |
| Codex | `codex` on `PATH`, signed in | Checklist on a local browser page |
| Cursor | `cursor-agent` on `PATH`, signed in | Saved reports after the session ends |

During Sandbox and readiness checks, before launch, and after the agent exits, Wizard shows `Complete`, `Now`, and `Waiting on you` in the terminal. `Steps` appears once the run has program steps. Codex's local checklist page shows the same block in the browser while Codex runs.

Wizard uses step files and recorded events, including structured handoff markers in agent replies. It doesn't infer progress from chat or write over an interactive agent session.

Manual also works when the agent is available only in an app. Wizard reuses your saved agent choice for Ask, Plan, Integrate, Test, and Review wherever supported, or uses the recognized agent that started Wizard for that session. If your selected agent signs out or can't run a task, Wizard keeps your work and offers a supported choice before sending anything to another agent. Pass `--client` to override the choice for one run without changing your saved preference:

```sh
npx @straddlecom/wizard@latest --client codex --mode auto
```

Your agent uses its configured permissions. Wizard asks before running plugin or MCP configuration commands. See [Configure an agent](docs/usage.md#configure-an-agent) for preference storage and client-specific setup.

## Resume work

From the same project directory, check the saved run or continue from its first unfinished step:

```sh
npx @straddlecom/wizard@latest status
npx @straddlecom/wizard@latest resume
```

Follow-up commands match how you launched Wizard. For example, a global install suggests `straddle-wizard resume`. Wizard also recognizes `npx @straddlecom/wizard@latest`, `pnpm dlx @straddlecom/wizard@latest`, `bunx @straddlecom/wizard@latest`, and [wrappers configured as `straddle wizard`](docs/usage.md#use-the-same-command-to-continue).

In Auto, Wizard reopens the previous session when its session ID is available. In Manual, it prints the next message to paste. The plan and report files determine where work resumes. Editing an approved plan requires approval again and makes reports for the earlier plan out of date.

If a step stops, Wizard explains what to fix. If your Sandbox login expires in the Straddle CLI or in managed `straddle mcp stdio`, choose **Reconnect Sandbox and retry**. For remote `straddle-api` OAuth, sign back in to `straddle-api` in your coding agent, then choose **Retry**. Wizard doesn't ask you to sign in for optional connections, continues with a verified CLI when optional managed MCP is unavailable, and preserves explicit Bearer auth in standalone MCP configs. **View full report** shows the details. Retrying keeps your saved answers and grants no permission to edit files or write to Sandbox.

Piped and non-interactive end-of-session reports start with `Action to unblock` and `Checks to re-run` when a step stops. If a shell configuration error prevents launch, Wizard prints the error directly. Fix the shell settings, then run `straddle-wizard resume`.

To inspect a recorded session, open its local log:

```sh
npx @straddlecom/wizard@latest log
```

See [Resume and inspect a run](docs/usage.md#resume-and-inspect-a-run) for completion rules, fresh starts, and saved files.

## Run one task

Not sure which command to use? Try `straddle-wizard which "investigate failed payments"`. It suggests `straddle-wizard playbook returns` without running it. [Search by task](docs/usage.md#find-an-action-by-task) to compare what each command does and which approvals it needs.

Use a focused command when you already know the next step.

| Task | Command |
| --- | --- |
| Try an example app from your idea in an empty folder, a new folder or a new branch | `straddle-wizard quickstart` ([details](docs/usage.md#try-a-quickstart-example)) |
| Check project setup | `straddle-wizard setup` |
| Choose an integration approach | `straddle-wizard get-started` |
| Write an integration plan | `straddle-wizard plan` |
| Add Straddle beside another provider | `straddle-wizard migrate` |
| Implement the approved plan | `straddle-wizard integrate` |
| Test the integration in sandbox | `straddle-wizard test` |
| Review production readiness | `straddle-wizard go-live` |
| Review an existing integration | `straddle-wizard audit` (or `straddle-wizard audit <area>` for plugin-declared audit areas) |
| Add a capability to an existing integration | `straddle-wizard add [capability]` (`charges`, `payouts`, `bridge`, `paykeys`, `embed`, `webhooks`, `returns`) |
| Check SDK and changelog gaps | `straddle-wizard upgrade` (or `straddle-wizard upgrade --json` for read-only JSON output) |

The table assumes a global installation. With npx, replace `straddle-wizard` with `npx @straddlecom/wizard@latest`. For example:

```sh
npx @straddlecom/wizard@latest plan
```

Use `straddle-wizard skill list` (or `straddle-wizard skill list --json`) to inspect every skill in the resolved bundle, and `straddle-wizard skill <name>` to launch any published skill directly (for example `straddle-wizard skill straddle-setup` or `straddle-wizard skill straddle-payment-review`; `straddle-wizard skill run <name>` remains supported as an alias). The [usage guide](docs/usage.md) covers command options, plugin updates, MCP configuration, and local bundle testing.

To check local setup health without starting a coding agent, run `straddle-wizard doctor` (or `straddle-wizard doctor --json`). To verify read-only hosted Sandbox MCP connectivity without modifying repository files, run `straddle-wizard mcp tutorial` (or `straddle-wizard mcp tutorial --json`). To compare an existing integration's installed SDK and usage against the latest Straddle SDK releases and changelog, run `straddle-wizard upgrade` (or `straddle-wizard upgrade --json`).

## Ask a Straddle question

With a plugin that includes `straddle-ask`, run `straddle-wizard ask "How do payment holds work?"`. Wizard [answers with sources](docs/usage.md#ask-a-question-without-opening-a-project) using your installed Claude Code or Codex without needing a Straddle account or permission to change your project. Claude Code runs in a restricted Docs-only session with no shell or file access. Codex runs in a read-only sandbox with public Docs MCP only. Read-only prevents edits. Wizard gives Codex no Straddle credentials or API tools. Codex can still read local files, including saved Straddle CLI credentials. For other agents, Wizard gives you a message to review and paste without sending it automatically.

## Find a payment guide

Run `straddle-wizard playbook list` to browse seven [payment guides](docs/usage.md#browse-payment-playbooks-offline) offline. For example, `straddle-wizard playbook returns` explains which dates and records you need to investigate a failed payment. It doesn't connect to an account or run the investigation.

## Contribute

See [Develop and test Wizard](docs/usage.md#develop-and-test-wizard) for the build commands and required skills fixture.

Report reproducible problems in [GitHub issues](https://github.com/straddle-build/wizard/issues). Licensed under [Apache-2.0](LICENSE).
