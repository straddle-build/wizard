# Use Straddle Wizard

Configure an agent, manage the Straddle plugin, and continue an integration from its saved plans and reports. For installation and a first run, start with the [README](../README.md).

Examples use the global `straddle-wizard` command from Wizard 0.3.1. To run without a global install, replace `straddle-wizard` with `npx @straddlecom/wizard@latest`.

## Use the same command to continue

Help, handoffs, and prompts use your launch command. To continue in the same project directory, use the command for your installation:

| Launch command | Resume command |
| --- | --- |
| `straddle-wizard` | `straddle-wizard resume` |
| `npx @straddlecom/wizard@latest` | `npx @straddlecom/wizard@latest resume` |
| `pnpm dlx @straddlecom/wizard@latest` | `pnpm dlx @straddlecom/wizard@latest resume` |
| `bunx @straddlecom/wizard@latest` | `bunx @straddlecom/wizard@latest resume` |

If you maintain a wrapper such as `straddle wizard`, set `STRADDLE_WIZARD_COMMAND` to `straddle wizard` when you launch Wizard. Wizard then uses that prefix in hints and in the `argv` arguments it gives agents. It doesn't install a wrapper or change how Wizard finds saved work.

If your scripts call `wizard` from npm 0.2.1, change them to `straddle-wizard` when you upgrade. The new package doesn't install the bare `wizard` command. A different program on your `PATH` might still use that name. Scripts that use `npx @straddlecom/wizard@latest` need no change.

## Use the interactive workspace

Run `straddle-wizard` to open Home. You can browse without a project, an agent, or a Straddle account. Before opening Home, Wizard checks for a pending [Companion request](#answer-plan-questions-in-companion) for the current directory. While Home opens, Wizard checks installed coding agents' versions and sign-in status outside your project and downloads the newest compatible [plugin release](#select-a-plugin-release) without blocking typing or menu navigation. If the download fails or you're offline, Home still opens and Wizard tries again when a task needs the skills. Opening Home doesn't inspect project files, check Straddle credentials, or start a conversation.

Home shows the active agent and current session environment (`SANDBOX` or `PRODUCTION · read-only` in the workspace, and `Environment: SANDBOX` or `Environment: PRODUCTION (live account, read-only)` in `--plain` mode, including with `NO_COLOR`). Choose **Change agent** or **Switch environment** to switch without losing a typed draft. If a recognized agent launched Wizard, Home uses it until you choose another agent. Otherwise, Home checks your saved choice. If that agent isn't ready, Wizard asks before using another one. With no saved choice, Wizard selects the only ready agent automatically or asks once and saves your pick when several are ready.

Type a question and press Enter. With Claude Code or Codex resolved, Wizard sends the question straight to that agent with no extra prompt and displays the actual permissions for the agent that ran. Leave out keys, payment IDs, and private data. Ask a follow-up, or press Enter with an empty follow-up to return to Home. If your saved agent signed out or doesn't support Ask (such as Cursor), Wizard names why, keeps your question, and offers a supported choice or **Open in your agent** before sending anything. If no agent is ready, Wizard keeps your question, shows relevant documentation links, and shows read-only setup instructions only if you ask for them. Esc clears a draft before it exits Home.

Press Ctrl+K or choose **Find an action** to search locally. Search for `environment`, `sandbox`, or `production` to switch the session environment. Review the command, requirements, and approvals before choosing. Pressing Enter in the question field always asks your question, even when a command matches.

Try `webhook` to compare adding webhooks to your project, asking about public docs, or opening [Dashboard webhooks](https://dashboard.straddle.com/webhooks) to set up endpoints and copy signing secrets. **Open Dashboard webhooks** shows which environment to select. Choose **Open in Dashboard**, then select that environment and the matching account. When you return to Home, your draft is intact.

Press Down or Enter with an empty question to browse tasks:

- **Build an integration** starts with **Try a Quickstart example**, then a new integration, migration, or adoption. `straddle-wizard quickstart` builds a separate example app from your idea. `straddle-wizard integration` goes straight to project review for the full journey. `straddle-wizard integrate` only implements an approved plan.
- **Manage an integration** resumes saved work, adds a capability, or starts an audit, upgrade, or payment review.
- **Investigate payments** opens seven offline guides. For a [live payment read](#check-a-payment-with-a-live-read), choose **Check payment status** in the full-screen command palette or **Check a payment (live read)** in numbered Home. Wizard reads your account once after you approve the preview.
- **Developer tools** manages agents, skills, and MCP servers. Diagnostics checks installed agents and verifies configured credentials with Straddle.

For a project task, confirm the directory at **Inspect this project?** or choose a different one. The task runs there as its direct command would, so at a monorepo root Wizard still asks which app to use. Wizard keeps that selection until you switch projects, clear it, or exit. If Home shows saved progress, choose the return row to check the current files and resume.

In the full-screen workspace, use the Up and Down arrows to preview choices. Type part of a label or description to filter a menu. In the draft, press `/` first to filter. Press Enter separately to select an answer after typing or pasting. Esc clears a filter or goes back.

At **Review your project**, choose **Change detected context** to correct the language or framework, or **Privacy and data** to see what stays local. In the draft, use these shortcuts:

| Draft action | Full-screen workspace | Numbered workspace |
| --- | --- | --- |
| Change an answer | `1` through `6` | `g1` through `g6` |
| Correct the language or framework | `0` | `g0` |
| Read **Privacy and data** | `P` | `p` |

In the numbered workspace, `0` goes back. In the full-screen workspace, use uppercase `P` for privacy. Typing lowercase `p` on a searchable menu starts a filter.

Wizard asks which products you need and which business model you use. If your repository declares a Straddle SDK or matches a single supported language (TypeScript/JavaScript, Python, Ruby, C#, or Go), Wizard selects that SDK, marks it **Recommended** in the SDK editor, and skips the SDK question. Otherwise, Wizard asks which SDK to use. To override the selection, press `3` (`g3` in the numbered workspace) in the draft.

Payment updates default to an HTTP POST [webhook endpoint](https://docs.straddle.com/webhooks/overview/101) unless your code or saved plan already uses another endpoint. To switch to **FIFO endpoint** (ordered delivery) or **Polling endpoint** (outbound-only, no public URL), press `4` (`g4` in the numbered workspace) in the draft. In plain-text mode, choose **Advanced: payment updates** at project review or resume.

When you change an answer, Wizard keeps the answers that still apply. **Revised scope** shows what changed, what stayed the same, and which decisions need another look. For example, changing **Products** from **Charges** to **Charges and payouts** adds payout events. Your app needs to handle `charge.created.v1`, `charge.event.v1`, `payout.created.v1`, and `payout.event.v1`. If an edit conflicts with an approved plan, Wizard returns to **Plan** or **Migrate** so you can revise and approve the affected plan.

Before starting, review the steps, agent, environment, and approval rules. Choose **Configuration details** to check the skill bundle, plugin, API MCP, and session settings. To edit your choices, select **Back to draft** on **Continue with** or **Change an answer** on **Start here?** when available.

In interactive `--plain` mode, use the shortcuts shown at each prompt: `c` to correct the detected language or framework, `b` to go back, `e` to change an answer, `d` for **Configuration details**, or `p` for **Privacy and data**. Piped and scripted input still uses numbered answers.

When choosing products, a business model, an SDK, or payment updates under Advanced, highlight an option such as **FIFO endpoint** and press `?` to [ask a question](#ask-a-question-without-opening-a-project). At an interactive numbered prompt, enter `?` on its own line. Wizard sends your question and the choice labels to your agent, without adding project details or earlier draft answers. A follow-up also includes up to the last two questions and answers from the same detour.

With a resolved Claude Code or Codex agent (from `--client`, a launching agent, your integration draft, your saved preference, or the only ready Ask agent), pressing `?` sends the question straight to that agent without an extra agent prompt. Wizard never quietly substitutes another agent: if the selected or saved agent is signed out or doesn't support headless Ask (such as Cursor), Wizard names the blocker, keeps your draft, and offers a supported Ask agent or **Open in your agent** (with guide links) before sending anything.

Ask a follow-up or press Enter on an empty line to return to the same choice. Esc or Ctrl+C also takes you back without ending the run, even while an answer is arriving. If **Coding agent** is still empty, picking an agent during Ask fills that field. Asking doesn't select a product, business model, SDK, or payment update option, save your draft, or approve any work.

If you see **PgDn More**, press Page Down to read the rest of the question or choice before selecting it. When **Tab Scroll** appears, press Tab and use the arrow keys to read the details. Press Enter to return to the choices.

The workspace needs Node.js 24 or later, the optional `tui` package, and an interactive terminal at least 40 columns wide and 12 rows tall. `NO_COLOR` turns off color without changing navigation.

Use `straddle-wizard --plain` for numbered Home. In an interactive terminal, Wizard also uses numbered Home on Node.js 22, in a small window, or without `tui`. Enter a question or a menu number. Choose `0` to exit.

With redirected input or output, in CI, or with `TERM=dumb`, `straddle-wizard` skips Home and starts the integration prompts. Pipe one answer per line. Flags such as `--dir` or `--client` also start the integration directly.

## Try a Quickstart example

Run `straddle-wizard quickstart` to see a Straddle payment work before you change your own app. Describe your idea in one line, for example "a tutoring marketplace that pays tutors". Your agent builds a small app that calls Straddle Sandbox, starts it, and tells you what to click. The example previews every Sandbox write and asks before sending it. It isn't production-ready.

Quickstart is separate from an integration:

| | Quickstart | Integration |
| --- | --- | --- |
| What it builds | A new example app from your idea | Straddle in your existing app |
| Where it writes | Only the folder or branch you choose | Your project, after you approve its plan |
| What it leaves behind | `straddle-quickstart.md` in the example folder | Plans, reports, and a saved run in your project |
| Command | `straddle-wizard quickstart` | `straddle-wizard integration` |

The example doesn't count as an integration plan, approval, or test. To add Straddle to your app, run `straddle-wizard integration` in your project.

Quickstart runs only in Sandbox. If you're in Production, Wizard asks you to switch to Sandbox before you continue.

In a full-screen terminal, one form asks for your idea, who receives the money, and where to write the example. Choose **Start** on the form instead of answering a separate start prompt. Home opens the same form under **Workspace** > **Quickstart**. With `--plain`, or in a terminal without the full-screen workspace, Wizard asks the same questions one at a time.

Wizard checks your skills, your agent, and your Sandbox credentials before it creates anything. If you cancel before you start Quickstart, nothing is created. Leave keys, payment IDs, and personal details out of your idea. Wizard asks again if it finds one.

### Choose where Quickstart writes

Quickstart starts from the folder you run it in and offers these choices:

| Where you run it | Choices (the first is the default) |
| --- | --- |
| An empty folder outside Git | **Use this folder**, **Create a new folder** |
| A Git repository with at least one commit | **Create a new folder**, **Create a new branch**, **Choose another folder** |
| Any other folder, or a repository with no commits yet | **Create a new folder**, **Choose another folder** |

A new folder goes next to your project, named after your idea, such as `straddle-quickstart-tutoring-marketplace`. If that name is taken, Wizard adds `-2`, `-3`, and so on.

**Create a new branch** creates the branch `straddle-quickstart/<idea>` with its own copy of your project in a folder next to it. The example goes in that copy's `straddle-quickstart` folder, so no file of your project is overwritten. Your current checkout, your uncommitted changes, your plans, and your Wizard files stay as they are. Git hooks don't run when Wizard creates the branch.

**Choose another folder** takes a path to a new or empty folder. Wizard refuses a folder that has files, a link, a folder inside or around your project, a missing parent folder, and your home, temporary, or root folder.

Wizard shows exactly where Quickstart will write before it starts. If Wizard asks the questions one at a time, choose **Change where it writes** to pick again.

### Keep or discard the example

In Auto mode, your agent opens in the example folder. With `--mode manual`, Wizard shows `cd <folder>` and the message to paste into a new session started there. Choose **I'm done** when your agent finishes, or **Keep for later** to stop here and keep everything.

Wizard then offers **Keep the example**, the default, or **Discard the example**. Discarding shows exactly what will be deleted and asks again. Your Sandbox workspace, customers, paykeys, and transactions stay in Straddle.

- With **Use this folder**, Wizard deletes what's inside the folder and keeps the folder.
- With **Create a new folder**, Wizard deletes that folder.
- With **Create a new branch**, Wizard deletes the example, the branch's folder, and the branch.

Wizard keeps everything when the folder or a listed file was moved or replaced, when the branch has new commits or staged files, when Git has locked the branch's folder, or when a file outside `straddle-quickstart` changed on the branch. It then tells you what's left so you can remove it yourself. `--yes` and closed input always keep the example. When your agent exits with an error or you interrupt it, Wizard keeps the example and exits with the agent's status.

`straddle-wizard skill straddle-quickstart` runs the same flow. Quickstart accepts `--bundle`, `--client`, `--env`, `--mode`, `--no-input`, `--plain`, `--preview`, and `--yes`. It always starts from the current folder, so it doesn't take `--dir`.

## Configure sandbox requests

`straddle-wizard integration`, `straddle-wizard add`, `straddle-wizard integrate`, `straddle-wizard test`, and `straddle-wizard resume` check for Sandbox credentials before steps that can send requests. The same check applies to `straddle-wizard skill straddle-integrate` and `straddle-wizard skill straddle-test`.

If the Straddle CLI already has your Sandbox login, leave `STRADDLE_API_KEY` unset. Wizard asks the bundled CLI whether you're signed in. It doesn't read the key or verify the login with Straddle. Your agent must confirm the CLI uses Sandbox credentials and targets `https://sandbox.straddle.com` before sending requests. With **Use existing session**, the handoff asks you to set `STRADDLE_ENVIRONMENT=sandbox` in the shell that starts your agent, because the skills refuse Straddle requests until their environment selects Sandbox.

Wizard only uses the default CLI config at `~/.config/straddle/config.toml`, outside your project and without symlinks. Unset `STRADDLE_CONFIG` to use it. A shell key takes precedence. Wizard rejects live keys and conflicting environment or host settings instead of falling back to a saved login.

### Use a shell key or CLI login

Run `straddle auth login` to sign in through your browser, use a saved Straddle CLI login, or export a Sandbox key in your shell. To create or copy a key, open [Straddle Dashboard API keys](https://dashboard.straddle.com/api-keys) and select Sandbox and the matching account.

In Bash or Zsh, run these commands, paste your key, and press Enter. The terminal hides the key.

```sh
export STRADDLE_ENVIRONMENT=sandbox
read -rs STRADDLE_API_KEY && export STRADDLE_API_KEY
```

To save the exported key for the Straddle CLI, pipe it to the CLI. This replaces the saved key. After the command succeeds, run `unset STRADDLE_API_KEY` to use the saved login instead of the shell key.

```sh
printf '%s\n' "$STRADDLE_API_KEY" | straddle auth set-token --stdin
```

In PowerShell, set the same values:

```powershell
$env:STRADDLE_API_KEY = "YOUR_SANDBOX_API_KEY"
$env:STRADDLE_ENVIRONMENT = "sandbox"
```

An existing `STRADDLE_BASE_URL` overrides the environment's host in the CLI and SDKs. For sandbox requests, remove that override or set it to `https://sandbox.straddle.com`. Wizard reports a configuration error when the two settings disagree or the target is outside sandbox.

Claude Code settings can override your shell variables inside a session. Check your agent's environment before making requests.

Wizard never prompts for a key with redirected input or output. With `--no-input`, `--ci`, `--yes` or `CI=true`, a journey that needs Sandbox access stops before project review if credentials are missing. Configure your shell or sign in with the Straddle CLI, then run the command again.

### Connect in the workspace

After project review, Wizard offers Sandbox setup if you need credentials, including in `--plain` and numbered terminals. Choose **Sign in with Straddle (opens browser)** to run `straddle auth login`, or **Use saved Straddle CLI login** if available. If your CLI doesn't support browser sign-in, return to the Sandbox menu and use a key instead.

To check a key from your shell, choose **Check the key from this shell**. To use a new key, choose **Enter a Sandbox key** and use the hidden field. In the full-screen workspace, type or paste directly in **Sandbox API key**. Never paste a key into agent chat.

If you need a key, choose **Open Dashboard API keys** and select Sandbox and your account. Wizard opens [Dashboard API keys](https://dashboard.straddle.com/api-keys) only when you choose to. After you copy the key, choose **Enter a Sandbox key** or **Back to Sandbox menu** to continue.

1. Choose **Verify access** to let Wizard read up to one account or customer from `sandbox.straddle.com`. This check doesn't save the key.
2. To use the new key for implementation or testing, choose **Save for Straddle CLI** and confirm. In the integration draft, confirm with **Save key and draft**. This replaces the Sandbox key for all projects that use the default config. Production credentials stay as they are. Saving the key for the CLI doesn't put it in your project or pass it to the agent.

Press `S` in the draft to change the connection. If you haven't chosen a **Business model**, Wizard fills it in from your saved workspace or verified Direct access. With Embed access and no saved workspace model, choose SaaS or Marketplace. If the key and the model disagree, edit the model or change the connection.

Before a Sandbox session that includes Integrate or Test, Wizard can offer to write your saved credentials to `.env.local` or `.env`, depending on your project's loader. Choose **Skip** to leave the file alone. If you approve, Wizard runs `straddle auth write-env` on your machine. The CLI requires a Git-ignored file and won't overwrite conflicting values. If the write fails, correct the problem and resume to try again.

If you aren't ready to connect, choose an unfinished step:

- **Run Setup without a key** checks the project and tools. Review any blockers in `straddle-setup.md`.
- **Plan without credentials** saves a plan without making Straddle API requests. It leaves unfinished Setup pending and stops before implementation, even if you approve the plan.

Run `straddle-wizard resume` when you're ready to continue. To reopen the integration draft, run `straddle-wizard integration` or `straddle-wizard --preview integration` for numbered menus and choose the saved run.

## Switch environment

Every fresh Wizard launch starts in **Sandbox** unless you pass `--env production` or set `STRADDLE_ENVIRONMENT=production`:

```sh
straddle-wizard --env production
straddle-wizard status --env production
straddle-wizard doctor --env sandbox
```

`--env` overrides `STRADDLE_ENVIRONMENT` for that run, accepts only `sandbox` or `production` (exiting with code `2` on any other value), and is never saved to `preferences.json`. Non-interactive commands also accept `--no-input` to disable interactive prompts.

In interactive Home, choose **Switch environment** beside **Change agent** or open Ctrl+K Find and search for `env`, `sandbox`, `production`, `prod`, or `live`. Switching keeps any typed draft and forwards `--env production` (or `--env sandbox` when overriding a shell `STRADDLE_ENVIRONMENT=production`) to tasks started from Home. Workspace headers always show explicit `SANDBOX` or `PRODUCTION` text labels alongside color so the active environment stays visible under `NO_COLOR` and narrow terminals.

Production mode is read-only and fail-closed:

- Allowed in Production: `go-live`, read-only `audit`, the `upgrade` report, `review`, `investigate`, `reconcile`, `ask`, `doctor`, `status`, `summary`, `log`, `skill list`, offline playbooks, and `resume` for finished or read-only work.
- Blocked in Production: `quickstart`, `integration`, `setup`, `plan`, `integrate`, `test`, `migrate`, `adopt`, `get-started`, `add`, Audit fixes, guided SDK changes, `install`, `update`, `remove`, `mcp add`, and `mcp remove`. For guided SDK changes, run `straddle-wizard upgrade --env sandbox`. Other blocked tasks offer **Switch to Sandbox and continue** or **Cancel** in interactive sessions.

Production targets your live account in read-only mode, but your coding agent can still run the Straddle CLI directly. Wizard does not sandbox the agent from the CLI.

## Configure an agent

Wizard remembers an interactive agent pick from Home or a guided run in a user-level preference file (never inside your project): `${XDG_CONFIG_HOME:-~/.config}/straddle-wizard/preferences.json` on macOS and Linux, and `%APPDATA%\straddle-wizard\preferences.json` on Windows.

Wizard resolves the agent in this order for Ask, Plan, Integrate, Test, and Review:

1. Explicit `--client <name>` (applies to that run only; never saved).
2. Recognized coding agent that launched Wizard, when it supports the task (applies to that session only; never saved).
3. Saved preference, if it is ready and supports the task. If it signed out, is missing, or can't run the task, Wizard names why and asks before using another agent.
4. Automatic selection when only one ready supported agent is installed (never saved). When several are ready interactively, Wizard asks once and saves your pick.

Scripts and non-interactive runs (piped input, CI, `--yes`, `--json`) never show a new prompt. If the selected agent is blocked, they stop with the reason instead of switching to another agent.

At **Where do you want to work?**, Wizard lists the agents it found on `PATH`. **Can start here** appears before **Needs setup**. If Wizard finds no supported command, it offers **Use an existing agent** first.

- **Use an existing agent** gives you a message to paste into any compatible coding agent. Open the selected project there and [install the portable Straddle skills](https://github.com/straddle-build/skills#install-portable-skills) if needed. You don't need to name the agent or install its CLI.
- **Install or configure an agent** opens read-only setup instructions. Type a name to search. At a numbered prompt, enter `/query` to filter or `/` to clear. Choose an entry for installation and sign-in steps. Press Esc or enter `0` to go back. Browsing doesn't change your draft, install anything, or start an agent.

To skip the picker or override your saved preference for one run, pass `--client` with a name from this table:

| Agent | `--client` | How **Launch agent** loads the skills |
| --- | --- | --- |
| Claude Code | `claude` | Passes the bundle with `--plugin-dir` for this session. |
| Codex | `codex` | Checks the installed plugin against the selected bundle. |
| Cursor | `cursor` | Runs `cursor-agent` with the project and `--plugin-dir`. |
| OpenCode | `opencode` | Adds the skills and MCP servers to `OPENCODE_CONFIG_CONTENT` for this session. |
| Pi | `pi` | Passes the skills directory with `--skill`. |
| OMP | `omp` | Passes the project, plugin directory, and skills directory. |
| Google Antigravity CLI | `antigravity` | Runs `agy` with the verified installed plugin. |

The Google Antigravity desktop app is separate from `agy`. To work in the app, choose **Use an existing agent** and paste the handoff there.

Install or update the plugin for a named client:

```sh
straddle-wizard install --client codex
straddle-wizard update --client codex
```

Wizard prints the native commands before asking to run them. A successful install or update verifies the loaded plugin's content against the selected bundle. If a `straddle` marketplace already points elsewhere, Wizard reports the conflict and leaves that registration in place.

`straddle-wizard remove --client codex` removes the Straddle plugin using the client's commands. The configuration commands act on the `straddle` plugin and marketplace, plus the two Straddle MCP servers.

### Configure MCP servers

The plugin connects your agent to the following services.

| Service | Server name | Authentication |
| --- | --- | --- |
| API MCP | `straddle-api` | OAuth sign-in (or Direct Bearer for header-auth clients) |
| Docs MCP | `straddle-docs` | Public documentation |

The API MCP endpoint is `https://mcp.straddle.com/mcp`. The Docs MCP endpoint is `https://mcp.straddle.com/docs`.

An agent connected to `straddle-api` through OAuth can read supported account data without a local key. Wizard offers to set up your project's gitignored Sandbox env file only when the next step runs your app.

`straddle-wizard mcp add` adds only missing servers. It keeps existing `straddle-api` and `straddle-docs` connections, including Bearer headers and custom tool settings.

With a saved CLI login for the selected environment and bundled Straddle CLI 1.4.0 or later, Wizard can start `straddle mcp stdio` for the current agent session. Check **API MCP** under **Configuration details** (`d` in interactive `--plain`). In Sandbox, a shell key or custom host takes precedence over a saved login. In Production, Wizard launches the agent with the Production host and the CLI reads only its saved `production` login, not a shell key. If the CLI check passes but managed MCP is unavailable, Wizard continues with the CLI unless it detects a conflict or denied access (`403`).

Claude Code and Codex receive both servers through the Straddle plugin. Sign in when your client prompts for OAuth. Older plugin bundles, including `0.1.5`, read `STRADDLE_API_KEY` from the client's environment instead. `straddle-wizard status` shows which mode your installed plugin uses when the client exposes it.

To configure Codex without the plugin, run:

```sh
straddle-wizard mcp add --client codex
```

Cursor setup prints JSON for you to merge into its configuration (Cursor prompts for OAuth sign-in when `straddle-api` connects). `straddle-wizard mcp remove --client codex` removes the two named client-level Straddle servers.

To verify live read-only Sandbox connectivity to `https://mcp.straddle.com/mcp` without editing repository files or launching a coding agent, run `straddle-wizard mcp tutorial` (or `straddle-wizard mcp tutorial --json`).

### Launch an agent or use an existing session

Set the mode when starting or resuming a run:

```sh
straddle-wizard --client claude --mode auto
straddle-wizard resume --mode manual
```

- **Launch agent** (`--mode auto`) starts the selected CLI in your project. If it can't start, switch to **Use existing session** without losing your answers.
- **Use existing session** (`--mode manual`) prints the steps and a message to paste into your conversation. Wizard doesn't start a session or send the message. For a named agent, it can check the version and plugin and run configuration commands you approve.

When a recognized coding agent launches Wizard, **Use existing session** is the default. To start a second session, choose **Launch agent** or pass `--mode auto`. On resume, Wizard uses the saved mode, including **Launch agent**, unless you pass `--mode`.

In either case, review `straddle-plan-visual.html` and approve the plan and each Sandbox write in your agent. Copying the message doesn't complete a step or grant approval. Returning to Wizard is optional. Choose **I'm back: read the files** or run `straddle-wizard resume` to see what remains.

Program sessions use your client's permission and sandbox settings. For Claude Code, Wizard adds a checklist status line and progress hooks through session settings. That status line replaces your usual one for the session. If your Claude Code policy disables those hooks, Wizard uses the saved files when you return and starts a new session when a prior session ID is unavailable.

### Answer Plan questions in Companion

Ask your agent to open Companion during Plan. Plugin 0.1.6 supports Companion in Claude Code only. Codex and Oh My Pi (OMP) each need a skills release that adds Companion support for that agent.

Your agent tries to open the Workbench in a separate terminal pane. If no pane opens, run `straddle-wizard` in another terminal in the same project directory. Use `straddle-wizard --plain` for numbered prompts.

Codex Companion works on macOS and Linux, not native Windows. In Codex, approve the request to run Companion outside the sandbox if you want to connect. Wizard needs to find the running Codex process and use a private mailbox outside the project. If you prefer to stay in the sandbox, answer in chat. Companion doesn't change your global agent settings.

When Wizard asks to connect, check the project, session, and what the two panes share. Choose **Allow** to see the current question, compare flows, and send your answer to your agent. Choose **Decline** to continue to Home and answer in chat. To look for a pending request without opening Home, run `straddle-wizard companion`.

Use the arrow keys to preview a flow and press Enter to send your choice. In numbered mode, enter `p 2` to preview the second option or `2` to select it. Enter `q` to disconnect. Companion shows decisions and approval status from the saved plan. Selecting an answer doesn't approve the plan or authorize a Sandbox write.

If Wizard can't wake Codex, it says so after you send an answer, decline, or disconnect. If that happens when you disconnect from the full-screen pane, the pane stays open with the notice until you press `q` again. Tell Codex to check Companion, or answer in chat. After you send an answer, leave the pane open until Codex uses it. Wizard saves your choice before it sends the notification. If the plan or question changes, your agent must check the current question before using your answer.

OMP Companion works on macOS and Linux, not native Windows. In OMP, an asynchronous `bash` receiver uses a `notify` regex to wake the idle session without replacing your draft. When you disconnect or decline, OMP replays earlier output as the job ends. Your agent should handle the disconnect or decline, ignore repeated selections, and check each new selection against the current question revision.

#### Companion support by agent

Installing skills or configuring MCP servers doesn't enable Companion. Only verified agents can connect. For an unverified or unsupported agent, continue Plan in chat or choose **Use an existing agent** for a Wizard handoff. The following table shows how each agent can receive an answer while idle:

| Agent | Companion support | How the agent receives an answer |
| --- | --- | --- |
| Claude Code | Verified | `Monitor` streams events. A background Bash receiver can notify Claude Code instead. |
| Codex CLI 0.156.1 on macOS and Linux | Verified | `codex queue` wakes the original thread without replacing your draft. Background shell commands and subagents don't wake an idle session. Needs a skills release with Codex Companion support. |
| OpenCode 1.18.32 | Unsupported | The shell exposes a process ID but no session ID. Synchronous commands can't wake an idle session. |
| Oh My Pi (OMP) 19.4.9 on macOS and Linux | Verified | An asynchronous `bash` receiver notifies OMP when a Companion event matches the `notify` regex. Needs a skills release with OMP Companion support. |
| Pi 0.87.1 | Unsupported | Pi exposes a session ID, but its built-in tools run synchronously and can't wake an idle session. |
| Cursor (`cursor-agent` 2026.09.28-64d2043) | Unverified | We couldn't verify session identity or idle notifications. Attaching to a persistent session doesn't establish either. |
| Google Antigravity CLI (`agy` 1.5.30) | Unverified | `agy` exposes a conversation ID. It notifies only when a non-daemon command exits, so each event needs a new `receive --once` command. This doesn't cover the desktop app. |

## Find an action by task

Describe the task in one quoted argument of up to 256 characters. Use a single line without control characters.

```sh
straddle-wizard which "investigate failed payments"
straddle-wizard which "add webhooks to this project" --json
```

The first search suggests `straddle-wizard playbook returns`, an offline guide. The second suggests `straddle-wizard add webhooks`, which requires an existing integration, plan approval before code edits, and separate approval for each Sandbox write. Search works offline and never runs a match, reads your project, or checks your account.

`straddle-wizard which` searches the [command catalog](#discover-commands-for-an-agent), including skills and audit areas from a verified cache or a plugin you select with `--bundle` or `STRADDLE_WIZARD_BUNDLE`. For a question such as `how do webhooks work?`, Wizard suggests an action that answers questions or points you to the documentation instead of suggesting a code change.

With `--json`, `matches` contains up to five ranked actions with separate `argv` arguments, `prerequisites`, `effects`, and `approval`. When you search with `--bundle`, commands for that plugin's skills and audit areas end with `--bundle <path>`. Replace `<path>` with the same plugin directory before you run one. When `ambiguous` is `true`, compare the alternatives or ask the developer which one they mean. No match is a successful search with `matches: []` and a next step in `recovery`. Search uses the same exit codes as `agent-context`.

## Discover commands for an agent

Inspect the commands Wizard supports before choosing one:

```sh
straddle-wizard agent-context --json
```

Omit `--json` for a short summary. Discovery works offline. It doesn't read your project, check your account, download a plugin, or start an agent.

The JSON document has `schema_version: 1`. Each entry in `actions` includes its `id`, separate `argv` arguments, `inputs`, and `flags`. Replace placeholders such as `<ref>` with the required input. Check `prerequisites`, `effects`, and `approval` before running a command. For `interactive_only` actions, give the developer the command and the `handoff` instructions. Discovery doesn't grant approval.

`supported` describes this Wizard version. `availability` is `available`, `guide_only`, or `unknown`. Unknown means Wizard hasn't verified the requirements, not that the command is missing. For example, `straddle-wizard integration` guides the full integration, but `straddle-wizard integrate` only implements an approved `straddle-integration-plan.md`.

`skills` and `audit_areas` describe a verified cached release or a local plugin selected with `--bundle` or `STRADDLE_WIZARD_BUNDLE`. Missing metadata stays `unknown`. The `description` field reports whether a skill declares a description, without copying its text. To see the descriptions, run `straddle-wizard skill list` with the same `--bundle`. Without a local plugin, `straddle-wizard skill list` can download a plugin release.

With `--json`, Wizard writes one document to standard output. Exit code `0` means success, `2` means invalid arguments or a `--bundle` directory that isn't a compatible plugin, and `1` means discovery failed. If `STRADDLE_WIZARD_BUNDLE` isn't a compatible plugin, discovery still exits `0` and reports `skills` and `audit_areas` as `unknown`. On error, check `error.code` and `error.message`.

## Select a plugin release

Wizard `0.3.1` accepts Straddle plugin releases in the `0.1.x` range. It selects the newest compatible published release from [straddle-build/skills](https://github.com/straddle-build/skills/releases), excluding drafts and prereleases.

Each release supplies `straddle-plugin-<version>.zip` and `SHA256SUMS`. Wizard downloads a missing or older release automatically. Two flows ask first unless you pass `--yes`: `ask` and guided setup when Sandbox checks are also pending. Before using a download, Wizard verifies its checksum, plugin version, archive paths, file types, and allowed plugin contents. It reuses an intact cached copy of the selected release.

The cache directory is `${XDG_CACHE_HOME:-~/.cache}/straddle-wizard/plugin`. Its adjacent `release.json` stores the verified content digest. Wizard checks that digest on later uses. An edited or damaged cache requires a fresh download. If the release list is unavailable, Wizard can use the verified release already cached on your machine and reports that choice. Setting `STRADDLE_WIZARD_OFFLINE=1` disables release lookups and downloads and uses only an intact cached release or an explicit `--bundle` or `STRADDLE_WIZARD_BUNDLE`.

`straddle-wizard status` reports the local cached bundle. To inspect all skills in the resolved plugin bundle or run any published skill directly without onboarding:

```sh
straddle-wizard skill list
straddle-wizard skill list --json
straddle-wizard skill <name>
```

`straddle-wizard skill <name>` validates the skill name against the same resolved bundle it passes to your client (including local `--bundle` directories and cached releases). Passing an unknown skill exits non-zero and prints the available skill names without starting an agent. `straddle-wizard skill run <name>` remains supported as an alias. Known workflow skills preserve their plan gates, configuration checks, confirmations, and resume behavior.

`straddle-wizard skill straddle-payment-review` reviews the latest commit against its first parent (`HEAD^`) and saves `straddle-payment-review.md`. Pass `--base <ref>` to choose a different comparison. Only **Launch agent** with Claude Code or Codex can enforce this read-only review.

`straddle-wizard audit` runs the default full integration audit declared by `metadata.audit-area: full` in the resolved plugin bundle, falling back to `straddle-audit` when reading older bundles without that metadata. Skills that declare another `metadata.audit-area` slug are exposed automatically as `straddle-wizard audit <area>` from the same resolved bundle without updating Wizard. Unknown audit areas exit non-zero and list declared areas without starting an agent.

`--yes` approves the Sandbox setup checks and runs install, update, remove, or MCP configuration commands without another prompt. Approving those setup operations does not approve a plan or a sandbox write inside the agent session.

For a mirror, `STRADDLE_WIZARD_RELEASES` can point to a URL that serves the GitHub releases JSON format. A local `--bundle` takes precedence over release discovery; see [Develop and test Wizard](#develop-and-test-wizard).

## Use the bundled CLI

Wizard depends optionally on `@straddlecom/cli`. npm selects the matching `@straddlecom/cli-<platform>-<arch>` binary package for macOS, Linux, or Windows on x64 or ARM64. These packages run no install scripts, so they can install with `--ignore-scripts`.

With **Launch agent**, Wizard puts its bundled CLI directory first on the session's `PATH`. With **Use existing session**, the handoff prints the shell or PowerShell command to use the same binary. `straddle-wizard status` shows the resolved binary path and version.

If npm omits optional packages, Wizard reports the missing binary and a recovery step. This can happen with `--omit=optional`, an incomplete cross-platform lockfile, or an unsupported system. Reinstall with optional dependencies enabled, or use a [standalone CLI installation](https://github.com/straddle-build/straddle-cli#install). For an npx cache problem, Wizard identifies the specific cached installation to replace.

Wizard's binary check runs `straddle --version` on the installed platform package. It does not download a replacement during the check. If the bundled binary is unavailable, the skills use an existing `straddle` on `PATH` or the Straddle SDK.

## Ask a question without opening a project

Answers in Wizard require a plugin that includes `straddle-ask`. Plugin 0.1.6 doesn't include it. With a compatible plugin, ask about Straddle payments or APIs:

```sh
straddle-wizard ask "How do payment holds work?"
straddle-wizard ask --client claude "Why did a webhook repeat?"
straddle-wizard ask --client codex "How do payment holds work?"
```

Wizard checks the whole reply before showing excerpts from public docs or the selected bundle's Best Practices references. Each excerpt includes the matching page link or the file name and section heading. Wizard leaves out unmatched or ambiguous quotes. If the sources conflict, Wizard withholds the disputed instructions. If it can't verify an SDK release, it directs you to the installed package. A conflict or a handoff without a verified answer exits with `1`.

`straddle-wizard ask`, `straddle-wizard skill straddle-ask`, and `straddle-wizard skill run straddle-ask` support **Claude Code** (`--client claude`) and **Codex** (`--client codex`) headlessly. Omit `--client` to use your resolved agent (launching agent, saved preference, or only ready Ask agent). In a terminal, omit the question to enter it at a prompt. Ask doesn't need a Straddle account or permission to change your project.

- **Claude Code:** Runs in a restricted Docs-only session (`--restricted`, `--tools ""`, `--strict-mcp-config`, `--no-session-persistence`, `--permission-mode dontAsk`, hooks disabled) in an empty temporary directory without `STRADDLE_*` variables. Wizard verifies the installed CLI supports the required flags and stops the session immediately if Claude reports any non-Docs tool, extra MCP server, skill, or non-`dontAsk` permission mode. Claude Code can search public Straddle docs, with no shell, file, or account access.
- **Codex:** Runs `codex exec` in `--sandbox read-only` with `approval_policy="never"`, `web_search="disabled"`, `--disable apps`, `--disable hooks`, `-c features.plugins=false`, `--skip-git-repo-check`, `--ephemeral`, and `--json`, in a fresh empty temporary directory without `STRADDLE_*` variables. Wizard disables your configured MCP servers for that process only, enables public `https://mcp.straddle.com/docs`, and verifies the override with `codex mcp list --json`. Read-only prevents edits. Wizard gives Codex no Straddle credentials or API tools. Codex can still read local files, including saved Straddle CLI credentials.

If you pass `--client` with Cursor, OpenCode, Pi, OMP, or Google Antigravity CLI, Wizard exits with `2` without starting an agent. If your question passes the privacy check, Wizard prints the **Open in your agent** message and related docs links. Review the message before you paste it; Wizard doesn't send it automatically, and your agent keeps its existing project, account, and tool permissions.

Wizard refuses a question that holds a credential, a paykey, a payment ID, or a personal detail such as an email address. It exits with `2` before it starts an agent or downloads anything. Names such as `payment_type` look like IDs, so describe the field in words instead. To look up one payment, use [`straddle-wizard investigate`](#check-a-payment-with-a-live-read). The agent sends your question to its own provider, and that agent's history settings apply.

Wizard uses a verified cached plugin or the directory you select with `--bundle`. If it needs a download, it asks first. In scripts, pass the question and use `--yes` to approve a download. Missing questions in scripts and unsupported options exit with `2`. If Claude Code or Codex is missing, signed out, lacks required flags, or can't answer, Wizard prints the agent-specific reason, your question, an explicit handoff message for your own agent, and links to relevant guides, then exits with `1` without falling back to another agent. If the plugin lacks `straddle-ask`, run `straddle-wizard update` or choose a bundle that includes it.

## Browse payment playbooks offline

Choose a [payment playbook](https://docs.straddle.com/playbooks/overview) by the question it answers. List the guides and read one by name:

```sh
straddle-wizard playbook list
straddle-wizard playbook returns
```

Each guide lists the evidence you need, explains which dates matter, and links to the full procedure. For example, the Straddle CLI's `returns --days` filter uses the payment creation time (`created_at`), not the date the payment failed or was returned.

`straddle-wizard playbook` only displays guides, even after an upgrade. It never reads your project, connects to an account, queries local records, or starts an agent or browser.

In the full-screen workspace, **Investigate** lists the same guides and the records each one covers. Press `Enter` to open a guide and `Esc` to return to the list, or press `F7` to read the selected guide beside it. **Reconcile payments** opens [Reconcile](#reconcile-a-deposit) instead.

For scripts, use `straddle-wizard playbook list --json` or `straddle-wizard playbook <name> --json`. Each command prints one JSON document with `schema_version: 1`. The `playbooks` list and individual `playbook` entries report `availability: "guide_only"` and `can_run: false`. Success exits with `0`. Invalid input exits with `2` and includes `error.code` and `error.message`. A missing or unknown name also includes `error.valid_choices`.

## Check a payment with a live read

`straddle-wizard investigate` reads one charge, one payout, or one page of the newest payments through the bundled Straddle CLI and prints the result in your terminal. Run one of these commands:

```sh
straddle-wizard investigate
straddle-wizard investigate charge <id> --env production
straddle-wizard investigate payments --payment-status failed --limit 5
```

Choose the environment with `--env sandbox` or `--env production`. With no arguments, Wizard asks for the environment and selects Sandbox first. A command that names a target without `--env` follows `STRADDLE_ENVIRONMENT` and defaults to Sandbox. Wizard pins the CLI to that environment's host and rejects a key issued for the other environment (`sk_live_` in Sandbox, `sk_test_` in Production) before it shows the preview.

In a full-screen terminal, a form asks for whatever the command leaves out. To start it from Home, search for **Check payment status** in the command palette. If `straddle setup` saved your integration type, Wizard uses it and doesn't ask again.

The preview names the environment and shows the exact CLI command, including any `--account`. When Wizard asks one question at a time instead of showing the form, the preview also lists the account scope and the fields it prints. Nothing is read until you approve it, and pressing Enter without choosing declines. Approve **Read once in Sandbox** or **Read once in Production** to run the command one time. A direct account sends no `Straddle-Account-Id` header and can't use `--account`. SaaS and Marketplace platforms must pass `--account <id>` or enter the embedded account in the picker.

`investigate payments` lists up to 10 payments, newest first. Change the count with `--limit` (1 to 25) and filter with `--external-id`, `--customer-id`, `--payment-status`, and `--payment-type`. Wizard prints the paykey masked and tells you when the page doesn't include every match. The CLI can repeat a read up to 3 times after HTTP 429 or 5xx, and Wizard reports how many times it did.

The read needs an interactive terminal. Piped input and `--yes` exit with `2` without reading payments. Invalid input also exits with `2`, and a failed read exits with `1`.

Each live read runs the Straddle CLI command first and prints a Dashboard link as an alternative: `https://dashboard.straddle.com/charges/<id>` or `https://dashboard.straddle.com/payouts/<id>` for a canonical UUID, or `https://dashboard.straddle.com/payments` otherwise.

If authentication fails, Wizard suggests `straddle doctor --verify-auth` or piping a key to `straddle auth set-token --stdin` and links to [Dashboard API keys](https://dashboard.straddle.com/api-keys). For a `404`, it suggests `straddle payments --data-source live` with the selected environment and acting account, or the [Payments list](https://dashboard.straddle.com/payments).

In Home, choose **Open in Dashboard** to open a browser. The default is **Back**. After you open the link, Wizard returns to the payment results.

## Reconcile a deposit

`straddle-wizard reconcile` shows which charges and payouts belong to each funding event, and which payments aren't tied to one yet. It runs the bundled Straddle CLI against the records you already synced to this computer. Run one of these commands:

```sh
straddle-wizard reconcile
straddle-wizard reconcile --funding-event <id> --env production
straddle-wizard reconcile --outstanding
```

In the full-screen workspace, open **Investigate**, select the **Reconcile payments** playbook, and press Enter. Choose all funding events, outstanding payments, or one funding event, then press `L`. In numbered Home, open the same playbook and choose **Reconcile**. `straddle-wizard playbook reconcile-payments` still only displays the guide.

Environment, key, and account checks work as they do for [`investigate`](#check-a-payment-with-a-live-read): SaaS and Marketplace platforms must name an embedded account with `--account <id>`, and Direct accounts can't use it. Use `--db <path>` to read a local store other than `~/.local/share/straddle/data.db`.

For Direct accounts, the CLI separates records by environment, not by merchant or API key. If you work with multiple Direct merchants, use a separate `--db` file for each. Wizard can't verify which merchant owns a shared file.

Wizard names the environment, the local store, and the command, plus the account for a platform, and reads only after you approve. **Cancel** is the default. Opening the store can create the file, upgrade its schema, and restrict permissions on the database and its related files to the owner (`0600`). This doesn't change payments.

### Read the result

When you choose all funding events, the table shows one row per event and a row for outstanding payments. Compare **Matched**, the sum of the payments tied to an event, with **Amount**, the event's own amount. The **Outstanding** row shows its total under **Amount** because those payments have no matching event. Both columns show US dollars. A narrow terminal shows fewer columns.

- Press Enter on a row to list its payments, and Esc to go back. A single funding event or the outstanding payments open on that list.
- Press `O` to open the highlighted payment in the Dashboard, or the payments list when the payment has no page of its own.
- Press `F7` for the sync time of payments and funding events, the account, the store file, the command, and the CLI's own warnings.

`straddle-wizard reconcile` prints up to 50 funding events, 20 payments per event, and 20 outstanding payments. Use `--json` for the full list. With `--plain`, it prints text with amounts in cents.

### Check whether the totals are complete

**Complete** describes a local snapshot, not a live balance. Wizard requires a full sync of both payments and funding events for the selected scope, with no warnings or missing funding events. If neither has ever synced, the workspace says **Nothing synced yet** and shows no totals.

For other incomplete results, the workspace says **Partial**, names each problem, and heads the matched totals **Matched so far**. Wizard marks totals this way if either sync is more than 24 hours old or its timestamp is missing, invalid, or in the future. Other reasons include denied requests and records hidden from an older store.

Payments are matched by funding event ID at sync time, not by payment creation date. Wizard points out two cases that change how you read the amounts:

- A payment in more than one funding event counts in full under each, and the list of payments marks it in the **Shared** column. Only the all-events view can flag shared payments. Run `straddle-wizard reconcile` and select all events before adding totals from separate `--funding-event` reports. Don't add totals that share a payment.
- A funding event with no local record shows **Unknown** as its amount, not zero.

### Refresh local records

When totals are partial, Wizard offers a refresh as a second, separate approval. It downloads every page of payments and funding events for that environment and account, and writes them to the SQLite file named in the approval. It doesn't create or change payments. Wizard never starts a refresh on its own, and **Cancel** is the default.

After a successful refresh, Wizard repeats the read you approved. If Straddle denies a resource or a page limit cuts the sync short, Wizard names the resource and keeps the totals marked as partial. You can also run the refresh command that `straddle-wizard reconcile` prints.

### Use reconcile in scripts

Reading records needs an interactive terminal. With `--json`, Wizard asks its questions on stderr and prints one JSON document on stdout, without offering a refresh. Check that `definitive` is `true` before you use an amount from `result`.

`--dry-run` checks the command without asking, reading records, or printing totals, so it also works in scripts. It defaults to Direct when no integration type is saved or specified and you omit `--account`. Piped input without `--dry-run`, `--yes`, and other invalid input exit with `2`. A failed read or refresh exits with `1`.

### Verified Dashboard links and browser handoffs

Wizard and its agent handoffs offer supported Straddle CLI or authorized Straddle API MCP actions first, keeping Dashboard links as alternatives. For Dashboard-only tasks (creating or rotating API keys, configuring webhook or polling endpoints, copying `whsec_` signing secrets or polling tokens, and replaying deliveries), Wizard leads with the verified Dashboard link and the remaining steps on that page.

| Task | Verified Dashboard page | Notes |
| --- | --- | --- |
| API keys | `https://dashboard.straddle.com/api-keys` | Direct page. If you already have a key, export it in your shell or pipe it to `straddle auth set-token --stdin`. |
| Webhooks and polling endpoints | `https://dashboard.straddle.com/webhooks` | Verified parent page (Dashboard-only). Inside Webhooks, create or open the endpoint to set the URL/events, copy the `whsec_` signing secret or polling URL/token, or replay deliveries. |
| Charge detail | `https://dashboard.straddle.com/charges/<id>` | Direct page only when `<id>` is a canonical UUID; otherwise falls back to `/payments`. |
| Payout detail | `https://dashboard.straddle.com/payouts/<id>` | Direct page only when `<id>` is a canonical UUID; otherwise falls back to `/payments`. |
| Payments list | `https://dashboard.straddle.com/payments` | Verified parent page. Filter or open the payment from the Payments list. |

Dashboard URLs never select your environment or account, and never carry API keys, tokens, or personal data. Wizard states the matching environment (Sandbox or Production) and account to select, opens a browser only on explicit developer choice, and returns to the interrupted task or draft without starting over.

## Diagnose setup without an agent

Run fast, deterministic diagnostics with zero LLM calls and no repository edits:

```sh
straddle-wizard doctor
straddle-wizard doctor --json
straddle-wizard mcp tutorial
straddle-wizard mcp tutorial --json
```

`straddle-wizard doctor` checks Node.js (`>=22.18`), runs the bundled Straddle CLI (`@straddlecom/cli >=1.2.0`) with `straddle doctor --verify-auth --json` to verify live API reachability, credentials, environment alignment, and account capabilities, and reports installed coding clients separately from MCP registration status. It never prints credential values and exits `1` when any check fails.

`straddle-wizard mcp tutorial` performs one fixed read-only `straddle_get_account_context` call against `https://mcp.straddle.com/mcp` using Streamable HTTP, confirms the active environment is Sandbox, refuses Production or unverified responses, and prints actionable remediation when OAuth sign-in, bearer credentials, or network access is missing. It never modifies repository files or client configuration.

## Add a capability to an existing integration

Use `straddle-wizard add` in a repository that already uses Straddle to add one capability without re-answering Day-0 setup questions:

```sh
straddle-wizard add
straddle-wizard add payouts
```

Supported capability slugs are `charges`, `payouts`, `bridge`, `paykeys`, `embed`, `webhooks`, and `returns` (common aliases such as `disbursements`, `webhook`, and `refunds` resolve to their canonical slug). Passing an unknown capability exits with code `2` and lists valid capabilities without starting an agent. Running `straddle-wizard add` in a repository with no detected Straddle SDK or API usage exits non-zero without changing files and directs you to `straddle-wizard` for greenfield onboarding.

When you omit `[capability]` or choose **Add a capability** from the existing-integration menu, Wizard lists capabilities not yet detected in your source files first (highlighting `webhooks` when polling is detected) and also lets you select an already-detected capability to extend.

`straddle-wizard add` runs in two gated phases followed by an advisory payment review:

1. **Additive plan (`straddle-plan`).** Inspects your existing Straddle client, auth, and repo conventions and drafts `straddle-add-plan.md` without editing application code. Integrate and Test start only after Wizard verifies that the approved plan names your chosen capability and its SHA-256 hash matches.
2. **Additive build and Sandbox test (`straddle-integrate` and `straddle-test`).** Starts only after `straddle-add-plan.md` is verified approved and Sandbox configuration passes. Wizard records a pre-implementation Git baseline, opens the edit gate to `straddle-add-plan.md`, requires a preview and approval for every Sandbox write, and writes `straddle-add-report.md` and `straddle-add-test-evidence.md`.
3. **Post-add payment review (`straddle-payment-review`).** Runs a fresh read-only review scoped to the additive diff and bound to the additive plan's hash. If you recover at Test without the original Git baseline, Wizard does not take a new snapshot of already-built code. If the baseline, agent, or bundle can't support the [payment review](#review-payment-code-after-testing), Wizard prints the `straddle-wizard review --base <ref>` command to run after committing.

**Start fresh** keeps only earlier `straddle-add-*` files aside. It leaves your existing integration plans and reports in place. When Wizard launches Claude Code, it blocks file-tool writes to those prior contracts in both phases. Other editing tools, agents, and existing sessions use the agent's own permissions. Wizard warns if prior contracts changed when the session returns or you run `straddle-wizard resume`. Inspect the diff before continuing: Wizard does not undo edits.

Run `straddle-wizard resume` to continue an interrupted, draft, or configuration-blocked run. Without a saved receipt, additive contract files take precedence over earlier integration files for both `straddle-wizard resume` and `straddle-wizard summary`.

## Upgrade the SDK and check changelog gaps

Use `straddle-wizard upgrade` in a repository that already uses Straddle to compare your installed SDK version and active usage against the latest official SDK release and the Straddle changelog:

```sh
straddle-wizard upgrade
straddle-wizard upgrade --json
```

`straddle-wizard upgrade --json` runs completely read-only with no repository file writes and no coding agent launch. It prints structured JSON separating required changes (breaking changes and deprecations) from optional newly shipped or un-adopted features, along with explicit source provenance (`live`, `cache`, `bundle`, or `bundled-fallback`).

Interactive `straddle-wizard upgrade` (also available as **Upgrade SDK and check changelog** in the existing-integration menu) prints the gap report and offers up to three next actions:

1. **Apply guided SDK upgrade.** Shown when a newer SDK version, a legacy Go module path, or direct HTTP API migration to an official SDK is available. Wizard writes `straddle-upgrade-report.md`, refusing symlinks and excluded paths, and records a pre-upgrade Git baseline. The `straddle-best-practices` session updates the dependency manifest, inspects installed SDK types, updates affected call sites, and runs local tests. When Wizard launches Claude Code, it locks prior integration and additive contract files through `--protect`. In other sessions, Wizard warns if any protected contract changed. After a clean upgrade session, Wizard runs a read-only [payment review](#review-payment-code-after-testing) of the upgrade diff or prints `straddle-wizard review --base <ref>` instructions if review isn't available. The **Upgrade summary** shows the SDK version before and after the upgrade.
2. **Add a missing feature (`straddle-wizard add`).** Shown when the gap report flags un-adopted capabilities (such as `webhooks`, `returns`, or `payouts`). Selecting a capability hands off directly into `straddle-wizard add <capability>` in the same process without re-asking Day-0 setup questions.
3. **Done (leave repository unchanged).** Exits `0` without creating or modifying any repository files or starting an agent.

If you stop a guided SDK upgrade, your edits stay in place. Run `straddle-wizard upgrade` again to check the current files. `straddle-wizard resume` and `straddle-wizard status` point you back to the upgrade instead of offering a generic skill session. A failed upgrade skips payment review. Both `straddle-wizard upgrade` and `straddle-wizard upgrade --json` keep the exclusions saved in the repository's receipt.

Running `straddle-wizard upgrade` in a repository with no detected Straddle SDK or API usage exits non-zero without changing files and directs you to `straddle-wizard` for greenfield onboarding.

### Offline and cache fallback

When live registry, release feed, or changelog lookups are unavailable, or when `STRADDLE_WIZARD_OFFLINE=1` is set, Wizard falls back in order to the local cache at `${XDG_CACHE_HOME:-~/.cache}/straddle-wizard/upgrade-cache.json`, the resolved plugin bundle's version metadata, and built-in offline highlights. Every item and section names its data source and prints warnings when a fallback is used.

## Test your integration

Run `straddle-wizard test` after Integrate or a migration. Test needs an approved `straddle-integration-plan.md` or `straddle-migration-plan.md`.

### How Test verifies the running app

Test runs every required scenario from the plan's Verification table through your running app: a browser checkout or a real HTTP or command entry point. It doesn't count direct Straddle API calls, sample webhook deliveries, unit tests, or an HTTP 200 as a pass. For each flow, your agent matches the app's state with the delivered event and the Straddle record, and writes the result under `### Running-app checks` in `straddle-test-evidence.md`.

Wizard marks Test finished only when the evidence header says `Status: complete` for the current approved plan and every required flow passed. Any of these keeps Test open, and keeps **Finish here (skip Go Live)** off the menu:

- `Required flow: failed` or `Required flow: unverified`
- A running-app check that failed, didn't run, or couldn't be verified
- A bank connection recorded as `not run: needs the widget completed in a browser`
- `Required flow: passed` or a `### Running-app checks` heading without a table of checks
- A `Latest run:` that names a run with no section in the file

Evidence written before `### Running-app checks` existed still counts when it says `Status: complete` for the current plan. The end-of-session report lists each running-app check with its result.

### Try a payment outcome

With an approved plan and a skills release that includes payment outcomes, `straddle-wizard test` first lists the plan's required checks. Optional scenarios, such as a live payout, aren't on that list. Then choose one of these:

- **Verify required checks (recommended)** runs Test as usual.
- **Try a payment outcome (optional experiment)** lets you pick an outcome, such as **The bank returns a payment after I ship**, or describe one in your own words.
- **Cancel** changes nothing.

Home shows the same choices, with every outcome in your skills release, under **Workspace** > **Outcomes**. Inspect a project there first. Without an approved plan you can read the outcomes but not try one, and if the skills release has no outcomes you can only launch Test. Press `F7` to see what the selected outcome needs and changes. What you start there runs without asking again.

Before an experiment starts, Wizard shows what to expect, what the outcome needs, and what will change. Your agent previews each Sandbox write and asks before it sends it. When you describe your own outcome, your agent checks whether Sandbox can produce it. If it can't, your agent says so and stops instead of trying a different case. Signed sample webhook deliveries aren't live Sandbox transactions.

An experiment writes only `straddle-test-experiments.md`, and Wizard refuses to start one when that file is a link. It shouldn't change `straddle-test-evidence.md`: afterwards Wizard checks that file and your saved Wizard run, and warns you if either changed. An experiment never counts as Test passing. You can run one at any time after the plan is approved, including after Go Live, without repeating Plan or Integrate. Leave keys, payment IDs, and personal details out of your own words. Wizard asks again if it finds one.

Home lists this as **Manage an integration** > **Try payment outcomes in Sandbox**. With `--yes`, without an interactive terminal, with no approved plan, or with an older skills release, `straddle-wizard test` runs required verification only.

## Resume and inspect a run

Use the following commands to inspect progress and continue work:

```sh
straddle-wizard status
straddle-wizard status --json
straddle-wizard resume
```

Wizard reads the skill files in program order. The first missing, incomplete, or outdated result determines the next step.

| Step | File | Completion evidence |
| --- | --- | --- |
| Setup | `straddle-setup.md` | `Status: complete` |
| Plan | `straddle-integration-plan.md` | Approved plan state and matching approval hash |
| Migrate | `straddle-migration-report.md` | `Status: migrated` for the approved migration plan |
| Integrate | `straddle-integration-report.md` | `Status: complete` for the approved plan |
| Test | `straddle-test-evidence.md` | `Status: complete` for the approved plan, with every required running-app check passed |
| Go Live | `straddle-go-live-report.md` | `Status: ready` for the approved plan |

The approval hash is the SHA-256 of the plan with its `- Plan state:` and `- Approval:` lines removed. Reports name their plan and its hash. Changing the plan invalidates the earlier approval and reports. A completed migration requires its report, even when the migration plan is already approved.

With **Launch agent**, Wizard reopens the saved session at the next step or starts a new session there if no ID is available. With **Use existing session**, it prints the next prompt. Without a run receipt, Wizard asks for context and resumes from the existing skill files.

### Read progress and reports

When Wizard launches Claude Code, session hooks and the status line report progress. For Codex, Wizard follows the session log and serves a local checklist at `127.0.0.1`. Wizard uses step files and recorded events to track progress. It reads structured handoff markers in agent replies instead of interpreting the conversation. For both clients, a checkmark requires the saved skill file and the agent's successful handoff to agree.

While Wizard controls the terminal, it shows `Complete`, `Now`, and `Waiting on you` during Sandbox and readiness checks, at launch, and in the results after the agent exits. `Steps` appears once the run has program steps. In a full-screen terminal, the same details appear as a table with a progress meter, and Esc cancels checks that are still running. Wizard keeps routine progress out of chat and never writes over a running interactive agent.

Codex's local checklist page shows the same block in the browser while Codex runs. Wizard can't tell whether Codex needs your input, so `Waiting on you` tells you to check Codex for prompts or approvals.

For all other agents and existing sessions, Wizard checks the saved files when the session ends or you return. `straddle-wizard status --json` includes the bundle, client checks, bundled CLI, configuration errors, and saved run. For an existing session, `run.paste` contains the next prompt when the next step can start.

The end-of-session report shows step evidence and the verification checklist. When Wizard launches the agent, it also compares file hashes to identify changes and reports when that comparison is incomplete. In a terminal, Wizard renders the reports produced by the run. Piped output stays plain, and `--json` keeps machine-readable output.

In the workspace, **View full report** opens a page. Direct commands such as `straddle-wizard upgrade`, `straddle-wizard audit`, and `straddle-wizard summary` print reports in your terminal's scrollback, where you can select and copy them.

Wizard styles reports when standard output is a terminal at least 40 columns wide and 12 rows tall, Node.js is version 24 or later, and the optional `tui` package is installed. Redirecting input alone doesn't disable styling. With `--plain`, `CI=1`, `TERM=dumb`, piped output, or an unsupported terminal, facts and steps print as plain lines. `NO_COLOR` removes color.

### Recover from a stopped step

When a step stops, Wizard shows what stopped it. In the full-screen workspace, choose **View full report** to see what to fix and which checks to run again. With `--plain`, Wizard prints the fix and checks above the menu.

- **Missing capability (no permitted route):** If a step blocks because neither CLI nor MCP can perform a required action, Wizard names the missing capability, explains how to restore it, and offers retrying that step without prompting you to sign in to an unused service.
- **Denied access (`403` or declined approval):** Wizard stops without routing around a denial or relaxing an approval. Check account permissions and selection, or approve the required step when ready, then retry.
- **Mismatched account:** Switch to the matching account (or update your business model), then retry.
- **Unsafe environment or shell configuration:** If a shell setting, wrong environment, conflicting host, or Production key in Sandbox blocks launch, fix it and run `straddle-wizard resume` from that shell. The running Wizard can't read changes to its parent shell.
- **Straddle CLI or managed MCP:** If a required Sandbox login expires, choose **Reconnect Sandbox and retry**. This also applies when Wizard manages `straddle mcp stdio`.
- **Remote MCP:** If `straddle-api` OAuth expires, sign back in to `straddle-api` in your coding agent, then choose **Retry**. Wizard doesn't ask you to sign in for optional or declined connections.

**Retry** runs the stopped step without repeating project review, earlier questions, or agent selection. If a new Sandbox key conflicts with your business model, Wizard asks you to update only **Business model**. It keeps the other answers. If the change conflicts with an approved plan, Wizard returns to Plan for revision.

Retrying doesn't approve a plan or grant permission to edit files or write to Sandbox. Each Sandbox write needs a fresh preview and an explicit yes. A plan approval counts only when recorded in the plan file with a matching hash.

In piped and non-interactive runs, end-of-session reports for stopped steps start with `Action to unblock` and `Checks to re-run`. If a shell configuration error prevents launch, Wizard prints the error directly instead. Production and Plan without credentials never prompt you to sign in to Sandbox.

### Finish after testing

When Test is complete for the approved plan and Go Live is the only unfinished step, Wizard offers **Finish here (skip Go Live)** if Go Live has not reported for that plan. Status then shows `Go Live skipped`. Editing the plan or replacing its test evidence makes Go Live pending again. Run `straddle-wizard go-live` to perform the readiness review separately.

### Start fresh

When you choose **Start fresh**, Wizard waits until you confirm the agent and mode before replacing a saved run. It saves the old receipt beside the new one and gives the earlier events a timestamped name. A fresh integration also keeps earlier skill files as `<file>.previous-<time>`. Single-step commands such as `straddle-wizard plan` leave the integration files in place.

Use one session per project until every open Wizard session and pinned script has upgraded. The original 0.2.1 can overwrite newer work, even when a newer version saved it. If sessions already overlap, back up the project and `.straddle-wizard` together before closing either window. After the upgrade, Wizard stops an older window from saving over a newer run. Run `straddle-wizard resume` to see the latest choices.

If Wizard can't read the receipt, it leaves the file in place. Back up the project and `.straddle-wizard` together. Use the version that saved the run to inspect it. To start over after making a backup, move `.straddle-wizard/receipt.json` out of the project and run `straddle-wizard` again. If `.straddle-wizard` itself is a symbolic link, move the link instead. Leave its target in place.

Ctrl-C exits an unsaved draft without writing it. If a run is already in progress, Ctrl-C at a Wizard prompt marks it aborted and keeps the work. During an agent session, the agent handles Ctrl-C. Resume prompts require a fresh preview and approval for each sandbox write. The unchanged plan's recorded approval remains valid.

## Inspect the session log

Open the local log after a recorded session:

```sh
straddle-wizard log
```

Wizard writes `.straddle-wizard/session-log.html` with owner-only permissions, replacing the previous generated page. The page groups recorded tool calls and agent replies by step. A terminal opens it in your browser; piped output prints the path.

The log combines `.straddle-wizard/events.jsonl` with available Claude Code transcripts or Codex session logs. It reports missing or unreadable transcripts and still shows the recorded steps. Secret-labeled values, tokens, account and routing numbers, and home-directory paths pass through redaction before rendering. The HTML, styles, and scripts stay in one local file.

## Control project discovery

Select another project directory or exclude additional sensitive paths:

```sh
straddle-wizard --dir ./my-app --exclude 'private/**' --exclude 'customer-data/**'
```

`--exclude` is repeatable. `STRADDLE_WIZARD_EXCLUDE` accepts comma-separated patterns. Resume adds new exclusions to those already saved for the run.

Discovery reads dependency manifests and filenames. When Wizard launches an agent, it hashes eligible project files to identify changes. It skips `.env*`, keys, certificates, credential and CLI configuration files, excluded paths, and symlinks. The same exclusions apply when reading plans and reports. Wizard skips and names unreadable directories.

For a project that declares Plaid, Wizard checks source for Transfer, Identity Verification, and Link usage. Transfer or Identity Verification adds the migration step. Link-only usage is recorded as a bank connection so planning can choose whether to keep Plaid tokens or use Straddle Bridge.

Tests, mocks, fixtures, and installed packages do not count as application use. Transfer or Identity Verification mentions in comments count conservatively; Link mentions in comments and docstrings do not. If discovery cannot inspect all relevant source, or finds no Plaid calls, it keeps Plaid as a provider. The saved run retains that choice during resume so migration edits do not remove the migration step midway through a run.

## Develop and test Wizard

Install dependencies in a source checkout. The test suite also needs a Straddle skills checkout containing a compatible plugin and state-file templates:

```sh
npm ci
export STRADDLE_SKILLS_SOURCE=/path/to/straddle-skills
npm run typecheck
npm test
npm run build
node dist/cli.js --help
```

The [CI workflow](../.github/workflows/ci.yml) pins the skills fixture commit used by tests. Use that revision when reproducing CI. Tests exercise the CLI with a scripted Claude Code adapter and local HTTP fixtures for plugin releases. Contract tests compare the skills' report headers and plan-approval rules with Wizard's readers.

To use a local plugin checkout, pass its path:

```sh
node dist/cli.js --bundle /path/to/straddle-skills
```

`STRADDLE_WIZARD_BUNDLE` supplies the same override. Wizard checks the plugin version, runtime paths, and permitted checkout files, then labels it as a local bundle. A local bundle takes precedence over release downloads. Extra client-loadable directories, symlinks in runtime paths, or an incompatible version fail validation.

For offline integration fixtures, the configuration reader accepts a loopback synthetic target. The selected skill checks the additional fixture conditions before sending requests.

## Added in 0.1.3

The following behavior shipped in npm release `0.1.3`.

### Update the skills with one command

Run `straddle-wizard update` without `--client` to bring a setup up to date:

```sh
straddle-wizard update
```

Wizard selects the newest compatible plugin release. When the cached release is older, Wizard lists what changed since that version before downloading:

- The notes of each newer release, without the build line that every release carries.
- Up to 15 commits between the two release tags that change the skills. Merges, tests, evals, kit, CI, chore, documentation, and no-mistakes commits are left out, as are internal ticket and pull-request references. A link to the full comparison on GitHub follows the list.

If GitHub's compare API is unavailable, Wizard prints the comparison link instead of the commit list.

After the download, Wizard updates the plugin in each agent that has it installed and doesn't already match the new release. Claude Code and Codex use the same native commands as `straddle-wizard update --client`. A local Cursor copy gets the manual step even when `cursor-agent` is not on `PATH`. With `--client`, only the named agent is updated.

If the cached release no longer matches the release Wizard verified, Wizard keeps that copy. Before installing the clean release, Wizard moves it to `${XDG_CACHE_HOME:-~/.cache}/straddle-wizard/edited/plugin-v<version>-<time>` and prints that path with each added, changed, or removed file, including files in permitted inert directories. The guided run uses the same backup when it downloads a release over an edited cache. Wizard never loads a kept copy, so carry over any edits you still need.

Wizard records a digest for each file when it downloads a release. For a cache downloaded by an earlier Wizard, it still keeps the edited copy but can't list the changed files.

If a published plugin release is outside this Wizard's range, Wizard names it and the command that gets a newer Wizard.

### Use decisions from a revised plan

Wizard uses resolved choices from the integration plan's Decisions table in later handoffs. The final report also lists sandbox resource IDs recorded by the agent, with synthetic targets and earlier test runs excluded. Those IDs are reported evidence, not an independent API readback.

### Review payment code after testing

When the selected skills bundle includes `straddle-payment-review`, Wizard runs an advisory payment review between Test and Go Live. It applies to Claude Code and Codex with **Launch agent**, and Claude Code with **Use existing session**.

Before the first session changes files, Wizard saves the starting state under `refs/straddle-wizard/<run id>`. The comparison excludes existing edits, sensitive files, and paths supplied through `--exclude`. After Test, a fresh session reviews the run's changes. Go Live then resumes the original session.

The review process receives read-only permissions: Claude Code has no shell, and Codex uses a read-only sandbox with MCP servers disabled. The reviewer prints a report. Wizard saves a valid report as `straddle-payment-review.md` only if the code stays unchanged during review.

Open Critical or High findings appear as warnings in Go Live. The readiness review can still report ready, so read the findings before proceeding. Fixes return to Integrate after approval. An incomplete review also produces a warning. Ctrl-C stops review without saving a report, and resume tries again. A saved report is reused only when its plan and code hashes still match.

For an existing Claude Code session, Wizard gives you a command for a separate review session. Other existing sessions and agents without review support continue with the standard program. The full review contract lives in the selected skills bundle's `wizard-program.md` reference.

## Added in 0.2.0

### Review a branch before merging

Run `straddle-wizard review` outside a guided integration to review committed payment code. Specify the target branch or commit with `--base <ref>`. For example, to review your branch against `origin/main` with Codex:

```sh
straddle-wizard review --base origin/main --client codex
```

The review compares committed changes through `HEAD`. Commit the edits you want reviewed and stash unrelated edits first; there is no `--staged` mode. Choose `--client claude` or `--client codex` for the read-only review. Repeat `--exclude <glob>` to leave paths out of the comparison.

Review starts an isolated read-only agent. Omit `--mode` or use `--mode auto`. `--mode manual` exits with `2` without starting an agent. Use `--ci` to run without prompts and `--json` for machine-readable results. Wizard saves the review report as `straddle-payment-review.md`. The exit codes apply both locally and in CI:

| Exit code | Meaning |
| --- | --- |
| `0` | Review completed with no Critical or High findings. |
| `1` | The review found a Critical or High issue, could not finish, or encountered an error. |
| `2` | Invalid command usage, such as omitting `--base`. |
| `129` | The terminal disconnected (`SIGHUP`). |
| `130` | You cancelled the review (Ctrl+C or `SIGINT`). |
| `143` | The process received a termination request (`SIGTERM`). |

### Summarize a run for a pull request

A completed guided run writes `straddle-pr-summary.md` in the selected project, including when you finish after Test and skip Go Live. The summary brings together step outcomes, payment review findings, and Go Live evidence from the saved run. Wizard redacts the Markdown before writing it.

Run `straddle-wizard summary` to regenerate the file and print its contents. Use `--dir <path>` to select the project and repeat `--exclude <glob>` to omit additional files. `--json` prints structured results and still writes the Markdown file.

### Configure MCP for more clients

`straddle-wizard mcp add` and `straddle-wizard mcp remove` accept `--client vscode` (VS Code), `--client copilot` (GitHub Copilot CLI), and `--client opencode` (OpenCode). For example, use `straddle-wizard mcp add --client vscode` to configure the Straddle servers, then `straddle-wizard status` to check their registration. VS Code and GitHub Copilot CLI support MCP only; Wizard doesn't start guided sessions in them.

### Choose the app and migration path

Discovery recognizes Java projects using Maven or Gradle, PHP projects using Composer, and Rust projects using Cargo. On a fresh run from a monorepo root, Wizard asks which app to use when it finds multiple candidates under `apps/`, `services/`, or `packages/`. Pass `--dir <path>` to select the app directly; `--yes` won't choose one for you.

When Wizard detects a payment provider to migrate from, choose its migration path to plan around the provider's guide and the integration points Wizard found. Choose **Greenfield Straddle integration** to skip migration.

### Find failures in the session log

Use `straddle-wizard log` to open `.straddle-wizard/session-log.html`. The header summarizes the run outcome and links to failed or denied actions. Each link leads to the corresponding badge in the log. Print the page from your browser for a light-background copy.

## Added in 0.2.1

### Connect to hosted MCP with OAuth

`straddle-wizard mcp add` configures `straddle-api` for OAuth sign-in without `STRADDLE_API_KEY` headers or bearer-token flags in Claude Code, Codex, VS Code, GitHub Copilot CLI, and OpenCode, and prints OAuth-only JSON instructions for Cursor. When Wizard adds a new OAuth `straddle-api` entry, your client prompts you to sign in when it connects.

`straddle-wizard install --client codex` relies on the Straddle plugin to declare both MCP servers instead of adding a separate client-level `straddle-api` entry. When the plugin is already installed in Codex, `straddle-wizard mcp add --client codex` makes no changes; standalone Codex registration displays the client's sign-in output.

`straddle-wizard status` and session readiness inspect the installed plugin or client MCP configuration and report the authentication mode `straddle-api` uses, including OAuth, `STRADDLE_API_KEY` from older plugin bundles, configured headers, or a disabled Codex server.

### Resolve plugin releases through GitHub web endpoints

When discovering plugin releases without `STRADDLE_WIZARD_RELEASES`, Wizard checks the `github.com/straddle-build/skills/releases` latest redirect and Atom feed before falling back to `api.github.com`. This avoids the unauthenticated GitHub API rate limit of 60 requests per hour during routine release lookups while keeping release notes for `straddle-wizard update`. Setting `STRADDLE_WIZARD_RELEASES` continues to read the GitHub releases JSON format directly from that URL.

### Render session logs without external highlighter packages

`straddle-wizard log` uses a built-in syntax and diff highlighter instead of `expressive-code`. The generated `.straddle-wizard/session-log.html` keeps syntax highlighting, diff framing, copy buttons, and single-file output without installing the external highlighter dependency tree.

### Clean up payment-review artifacts and tail Claude Code transcripts

When an integration completes or you start fresh, Wizard removes obsolete payment-review snapshot refs under `refs/straddle-wizard/`, per-run `review-scope` directories, and stale baseline files owned by that app. Choosing **Finish here (skip Go Live)** keeps the current run's baseline so `straddle-wizard go-live` can still use it later.

Claude Code progress hooks now read session transcripts incrementally from a saved byte offset instead of rereading the full transcript on each tool call.
