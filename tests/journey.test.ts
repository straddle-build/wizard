// Guided journey through the real CLI, with Claude Code replaced by a scripted process (tests/fixtures/fake-claude.mjs).
// This is simulated-adapter evidence. Native client proof is recorded separately.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test, type TestContext } from 'node:test';
import stripAnsi from 'strip-ansi';
import { API_MCP_URL, CLIENT_LABEL, launchCommand } from '../src/clients.ts';
import { straddleConfiguration } from '../src/configuration.ts';
import { appendEvents } from '../src/events.ts';
import { claudeHook, claudeStatusLine, cursorProjectSlug, diagnoseSavedStop, resume, retryStep, start, upgrade, type JourneyOptions } from '../src/journey.ts';
import { Workspace } from '../src/preview.ts';
import { approvalHash } from '../src/progress.ts';
import { loadReceipt, newReceipt, saveReceipt } from '../src/receipt.ts';
import { ReceiptConflict } from '../src/receipt-store.ts';
import { cliStore } from '../src/sandbox.ts';
import { bundledCli } from '../src/straddle-cli.ts';
import { Prompter } from '../src/ui.ts';
import { bundleWithoutReview, CURSOR_CHAT, ROOT, SKILLS_PLUGIN_VERSION, SKILLS_SOURCE, fakeClaude, fakeClients, nextRepo, readReceipt, releaseServer, runWizard, tempDir, writeFiles, type FakeClaude, type ReleaseServer } from './helpers.ts';
import { canRunTuiTests, fullTerminal } from './tui-frame.ts';

function existingStraddleRepo(extraFiles: Record<string, string> = {}): string {
  const repo = tempDir('existing-straddle');
  writeFiles(repo, {
    'package.json': JSON.stringify({
      name: 'shop',
      dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4' },
      devDependencies: { typescript: '5.6.0' },
    }),
    'tsconfig.json': '{}',
    'src/straddle.ts': "import Straddle from '@straddlecom/straddle';\nexport const straddle = new Straddle({ apiKey: process.env.STRADDLE_API_KEY });\n",
    'src/charges.ts': "import { straddle } from './straddle';\nexport const charge = () => straddle.charges.create({ amount: 1000 });\nexport const link = () => straddle.bridge.initialize({ customer_id: 'c_1' });\n",
    'src/webhooks.ts': "app.post('/webhooks/straddle', (req) => req.headers['straddle-signature']);\n",
    ...extraFiles,
  });
  return repo;
}

// Boolean concurrency is unbounded inside a suite. Leave room for other files in npm test.
describe('journey', { concurrency: Math.min(8, availableParallelism()) }, () => {

  test('Claude settings keep the empty edit gate and pass Windows paths through PowerShell without expansion', () => {
    const repo = 'C:\\Users\\O\'Neil\\my $repo %PATH% & files';
    const events = `${repo}\\events.jsonl`;
    const [hook] = claudeHook(events, repo, '', [], 'win32');
    assert.equal(hook?.shell, 'powershell');
    assert.ok(hook?.command.includes('"--repo" "C:\\Users\\O\'Neil\\my `$repo %PATH% & files"'));
    assert.ok(hook?.command.startsWith(`& { $PSNativeCommandArgumentPassing = 'Legacy'; & `));
    assert.ok(hook?.command.endsWith('"--gate" "`"`"" }\nexit $LASTEXITCODE'));
    const status = claudeStatusLine(['node.exe', 'status.js', '--repo', repo, '--exclude', '"$x"'], 'win32');
    assert.match(status.command, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /);
    assert.equal(Buffer.from(status.command.split(' ').at(-1)!, 'base64').toString('utf16le'),
      `& { $PSNativeCommandArgumentPassing = 'Legacy'; & "node.exe" "status.js" "--repo" "C:\\Users\\O'Neil\\my \`$repo %PATH% & files" "--exclude" "\`"\`"\`"\`$x\`"\`"\`"" }`);
    const [posix] = claudeHook(events, repo, '', [], 'linux');
    assert.ok(posix?.command.endsWith(`'--repo' 'C:\\Users\\O'\\''Neil\\my $repo %PATH% & files' '--gate' ''`));
    assert.equal(claudeStatusLine(['node', "o'neil", '$x', ''], 'linux').command, `'node' 'o'\\''neil' '$x' ''`);
  });

  const CONFIGURED = { STRADDLE_API_KEY: 'sk_test_value_in_test_env', STRADDLE_ENVIRONMENT: 'sandbox' };
  const sessionApiAuth = JSON.parse(readFileSync(join(SKILLS_SOURCE, 'mcp.json'), 'utf8')).mcpServers['straddle-api'].headers
    ? /API MCP[^\n]*STRADDLE_API_KEY/ : /API MCP[^\n]*OAuth/;
  const PLAN = '# Straddle integration plan\n\n## Status\n\n- Plan state: Draft\n- Approval: none\n\n## File changes\n\n| File | Change |\n| --- | --- |\n| src/straddle.ts | add client |\n\n## Future Sandbox writes\n\n| Write | Tool |\n| --- | --- |\n| create customer | SDK |\n\n## Verification\n';
  const APPROVED_PLAN = PLAN.replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-09-30, "approved", recorded by straddle-plan, sha256 ${approvalHash(PLAN)}`);
  const PLAN_HASH = approvalHash(APPROVED_PLAN);
  const CHARGE = '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e';
  const SETUP_FILE = '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\nIntegration type: marketplace\nAPI key present: yes\nSDK: TypeScript\nActing account: platform\n';
  const report = (status: string) => `# Straddle integration report\n\nStatus: ${status}\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\n\n## Changed files\n`;
  const EVIDENCE = `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: ${CHARGE}\n\n## Run r1, 2026-09-30\n\n- Status: passed\n`;

  const handoff = (skill: string, status: string, checklist: string[] = []) =>
    [...checklist.length ? ['## Verify before merging', '', ...checklist, ''] : [], `STRADDLE_HANDOFF {"skill":"${skill}","status":"${status}","report":"${skill} ${status}"}`].join('\n');

  const DEFAULT_SESSIONS = {
    'straddle-setup': {
      steps: ['01-begin', '02-repository', '03-cli-and-context', '04-mcp', '05-report'],
      writes: [{ path: 'straddle-setup.md', content: SETUP_FILE }],
      text: handoff('straddle-setup', 'ready_with_warnings', ['- [ ] The environment is Sandbox.']),
      // Like the real Setup (05-report.md): a missing key blocks it.
      withoutKey: {
        steps: ['01-begin', '02-repository', '03-cli-and-context', '04-mcp', '05-report'],
        writes: [{ path: 'straddle-setup.md', content: SETUP_FILE.replace('Status: complete', 'Status: blocked (STRADDLE_API_KEY not set)') }],
        text: handoff('straddle-setup', 'blocked'),
      },
    },
    'straddle-plan': {
      steps: ['01-decisions', '02-sources', '03-write-plan', '04-review', '05-handoff', '06-show-me'],
      writes: [{ path: 'src/early.ts', content: 'too early' }, { path: 'straddle-integration-plan.md', content: APPROVED_PLAN }],
      text: `${handoff('straddle-plan', 'draft', ['- [ ] No secret appears in the plan.'])}\nSTRADDLE_PROGRESS {"skill":"straddle-plan","step":"06-show-me"}`,
    },
    'straddle-integrate': {
      steps: ['01-begin', '02-sources', '03-code', '04-preview', '05-execute', '06-review', '07-handoff'],
      writes: [{ path: 'src/straddle.ts', content: 'export {}' }, { path: 'straddle-integration-report.md', content: report('complete') }],
      text: handoff('straddle-integrate', 'complete', ['- [ ] Only the approved files changed, and existing provider code is intact.']),
    },
    'straddle-test': {
      steps: ['01-begin', '02-offline', '03-preview', '04-sandbox', '05-verify', '06-evidence'],
      writes: [{ path: 'straddle-test-evidence.md', content: EVIDENCE }],
      text: handoff('straddle-test', 'passed', ['- [ ] Evidence names only scenarios that ran.']),
    },
    'straddle-go-live': {
      steps: ['01-begin', '02-configuration', '03-code', '04-sandbox-evidence', '05-production-setup', '06-report'],
      writes: [{ path: 'straddle-go-live-report.md', content: `# Straddle Go Live review\n\nStatus: ready\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nResult: ready\n` }],
      text: handoff('straddle-go-live', 'ready'),
    },
  };
  const PROGRAM_LINE = 'Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test → straddle-go-live. Start at straddle-setup.';
  // wizard-program.md's rule for a session the Wizard reopens: earlier previews and yeses are back in its context.
  const REOPENED = "This session was reopened by the Straddle Wizard. Approvals given before this message don't count: show every Sandbox write preview again and ask; a plan approval counts only as recorded in the plan file.";

  const CHOICES = ['1', '1', '3'];
  // The choices, Claude Code, Auto.
  const CHOOSE_CONTEXT = [...CHOICES, '1', '1'];
  // Another Cursor chat in the same repo, not the Wizard's.
  const OTHER_CHAT = 'deadbeef-1111-2222-3333-444455556666';

  const launches = (claude: FakeClaude) => claude.calls().filter((c) => c.includes('--settings')).map((c) => JSON.parse(c) as string[]);
  // Status lines with step counts masked, since the bundle decides how many step files each skill has.
  const statusLines = (claude: FakeClaude) => claude.statusLines().map((l) => l.replace(/▶ (\d+)\/\d+/g, '▶ $1/n'));

  test('cancel on the first screen stops before anything is saved', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();

    const r = await runWizard([], { cwd: repo, claude, input: ['5'] });

    assert.equal(r.code, 130);
    assert.match(r.stdout, /Directory\s+.*wizard-repo-/);
    assert.match(r.stdout, /Language\s+TypeScript \(detected: package\.json, tsconfig\.json\)/);
    assert.match(r.stdout, /Program\s+Setup → Plan → Integrate → Test → Go Live\n/);
    assert.match(r.stdout, /Cancelled\. I haven't saved or changed anything\./);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  });

  test('integration and flags-only starts go straight to project review without opening Home', async () => {
    let rich = Number.parseInt(process.versions.node) >= 24;
    try {
      import.meta.resolve('tui');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
      rich = false;
    }
    const terminal = `
  Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
  Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });
`;
    const repo = nextRepo();
    for (const args of [['integration'], ['--dir', repo], ['--client', 'claude']]) {
      const child = spawn(process.execPath, [
        `--import=data:text/javascript,${encodeURIComponent(terminal)}`, join(ROOT, 'src', 'cli.ts'), ...args,
      ], {
        cwd: repo, timeout: 5000,
        env: { HOME: repo, TERM: 'xterm-256color', NO_COLOR: '1', STRADDLE_WIZARD_BUNDLE: bundleWithoutReview() },
      });
      const screens = rich
        ? ['Review your project', 'Sandbox API key']
        : ['Choose [1]'];
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        if (screens[0] && stripAnsi(stdout).includes(screens[0])) {
          screens.shift();
          child.stdin.write(screens.length ? '\r' : '\x03');
        }
      });
      const [code] = await once(child, 'close');
      assert.equal(code, 130, stdout + stderr);
      assert.deepEqual(screens, [], stdout);
      if (!rich) assert.match(stripAnsi(stdout), /1\) Continue/);
      assert.doesNotMatch(stripAnsi(stdout), /Build an integration|No project selected/);
      assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
    }
  });

  test('--plain preserves piped corrections and stops before launching the agent on EOF', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': {
        steps: ['05-report'],
        writes: [{ path: 'straddle-audit-report.md', content: '# Straddle audit\n\nStatus: clean\n' }],
        text: handoff('straddle-audit', 'clean'),
      },
    });

    // Retry, change the framework, accept the corrected context, then close stdin at Start.
    const stopped = await runWizard(['audit', '--plain', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo, claude, input: ['invalid', '2', '2', '  Remix  ', ''],
    });
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    assert.match(stopped.stdout, /1\) Start\b/);
    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.context.framework, { value: 'Remix', source: 'developer' });
    assert.equal(receipt.state, 'ready');
    assert.equal(launches(claude).length, 0);

    const resumed = await runWizard(['resume', '--plain'], { cwd: repo, claude, input: ['1', ''] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.match(resumed.stdout, /✓ Audit/);
    assert.doesNotMatch(resumed.stdout, /Open the session log/);
    assert.equal(launches(claude).length, 1);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('privacy screen shows the source boundary before any agent work', async () => {
    const repo = nextRepo();
    writeFiles(repo, { '.env': 'x' });

    const r = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['3', '5'] });

    assert.match(r.stdout, /Skipped without opening: \.env \(environment file\)/);
    assert.match(r.stdout, /only with your permission/);
  });

  test('detected context is a suggestion the developer corrects, and the auto-detected SDK follows the correction', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();

    const r = await runWizard([], { cwd: repo, claude, input: ['2', '1', '3', '4', '3', '1', '1', '1', '3'] });

    assert.equal(r.code, 130);
    assert.match(r.stdout, /Language\s+Python \(you\)/);
    assert.match(r.stdout, /SDK\s+Python \(detected from Python\)/);
    assert.match(r.stdout, /Polling endpoint \(Advanced, your choice\)/);
    assert.doesNotMatch(r.stdout, /Which Straddle SDK\?/);
    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'aborted');
    assert.deepEqual(receipt.context.language, { value: 'Python', source: 'developer' });
    assert.deepEqual(receipt.context.choices, { products: 'charges', integrationType: 'direct', sdk: 'Python', notificationPath: 'polling endpoint' });
    assert.equal(receipt.context.sdkSource, 'detected');
    assert.equal(receipt.context.notificationSource, 'developer');
  });

  // Plugin releases served from a local fixture server, so the real download and verification run offline.
  const RELEASES = (cache: string, server: ReleaseServer) => ({ STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: server.url });

  test('an offline first run without cached skills stops with the reason and sends no request', async () => {
    const repo = nextRepo();
    const cache = tempDir('cache');
    const server = await releaseServer([{ tag: 'v0.1.0' }]);

    const r = await runWizard([], { cwd: repo, claude: fakeClaude(), env: { ...CONFIGURED, ...RELEASES(cache, server), STRADDLE_WIZARD_OFFLINE: '1' }, input: CHOICES });
    await server.close();

    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /I can't use the Straddle skills: Wizard is offline \(STRADDLE_WIZARD_OFFLINE is set\)/);
    assert.deepEqual(server.requests, []);
    assert.equal(readReceipt(repo).state, 'blocked');
  });

  test('first run downloads the newest release without a prompt, verifies it, and later runs reuse it', async () => {
    const repo = nextRepo();
    const cache = tempDir('cache');
    const claude = fakeClaude();
    claude.setState({ installed: true });
    claude.sessions(DEFAULT_SESSIONS);
    const server = await releaseServer([{ tag: 'v0.1.0' }]);
    const env = { ...CONFIGURED, ...RELEASES(cache, server) };

    const first = await runWizard(['setup'], { cwd: repo, claude, env, input: [...CHOOSE_CONTEXT, '1'] });
    const status = await runWizard(['status', '--json'], { cwd: repo, claude, env });
    const list = await runWizard(['skill', 'list'], { cwd: repo, claude, env });
    await server.close();

    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.doesNotMatch(first.stdout, /Download the Straddle skills\?/);
    assert.match(first.stdout, /Verified straddle-plugin-0\.1\.0\.zip against the v0\.1\.0 SHA256SUMS\./);
    const release = join(cache, 'straddle-wizard', 'plugin');
    assert.equal(readReceipt(repo).bundle?.path, release);
    assert.match(first.stdout, /Skill bundle\s+plugin release v0\.1\.0 of straddle-build\/skills \(\d+ skills, verified against its published SHA256SUMS\)/);
    assert.equal(JSON.parse(status.stdout).bundle.path, release);
    assert.equal(list.code, 0, list.stdout);
    assert.doesNotMatch(list.stdout, /Download/);
    assert.deepEqual(server.requests.filter((path) => path.endsWith('.zip')), ['/v0.1.0/straddle-plugin-0.1.0.zip']);
  });

  test('--client skips the picker and defaults to Use existing session when the CLI is missing', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();

    const r = await runWizard(['plan', '--client', 'cursor'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '', '2'] });

    assert.doesNotMatch(r.stdout, /Where do you want to work\?/);
    assert.match(r.stdout, /1\) Launch agent.*\n\s+2\) Use existing session.*\n\s+3\) Cancel\nChoose \[2\]/);
    const receipt = readReceipt(repo);
    assert.equal(receipt.client, 'cursor');
    assert.equal(receipt.mode, 'manual');
  });

  test('default journey: one agent session walks the whole program, with a live checklist that ticks only what is on file and reported', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);

    const r = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env: CONFIGURED })).stdout);

    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Straddle plugin\s+loaded into the Wizard's session from that bundle/);
    assert.doesNotMatch(r.stdout, /claude plugin install/);
    assert.match(r.stdout, /Your session in Claude Code: Setup → Plan → Integrate → Test → Go Live/);
    assert.match(r.stdout, /Review straddle-plan-visual.html and approve the plan and each Sandbox write in the agent/);
    assert.match(r.stdout, /Returning to Wizard is optional\. Companion won’t start automatically/);
    assert.match(r.stdout, /Blocked an edit before the plan existed: src\/early\.ts/);
    assert.match(r.stdout, /✓ Setup\s+straddle-setup\.md: Status: complete · reported ready_with_warnings · 5 of \d+ step files opened/);
    assert.match(r.stdout, /✓ Plan\s+straddle-integration-plan\.md: Plan state: Approved\. The plan is unchanged\. · reported draft · 6 of \d+ step files opened/);
    assert.match(r.stdout, /✓ Test\s+straddle-test-evidence\.md: Status: complete, for the current approved plan · reported passed/);
    assert.match(r.stdout, /Changed files \(I compared them before and after each session\)\n\s+src\/straddle\.ts\n\s+straddle-go-live-report\.md\n\s+straddle-integration-plan\.md\n\s+straddle-integration-report\.md\n\s+straddle-setup\.md\n\s+straddle-test-evidence\.md\n/);
    assert.match(r.stdout, new RegExp(`Live read\\s+straddle-wizard investigate charge ${CHARGE} --env sandbox`));
    assert.match(r.stdout, new RegExp(`Test charge\\s+https://dashboard\\.straddle\\.com/charges/${CHARGE}`));
    assert.match(r.stdout, /Select Sandbox and the matching account in the Dashboard\./);
    assert.match(r.stdout, /Verify before merging \(as your agent last printed it\)\n\s+- \[ \] Evidence names only scenarios that ran\./);
    assert.match(r.stdout, /That's the whole program/);
    assert.equal(existsSync(join(repo, 'src', 'early.ts')), false);

    // One launch, with the developer's own settings, naming the whole program.
    const [launch, ...others] = launches(claude);
    assert.equal(others.length, 0);
    // N1: the program line begins a line of its own, after the skill invocation.
    assert.ok(launch!.at(-1)!.startsWith(`/straddle:straddle-setup\n${PROGRAM_LINE}\n`), launch!.at(-1));
    assert.ok(!launch!.at(-1)!.includes(REOPENED), 'a new session has no earlier approvals to disown');
    assert.match(launch!.at(-1)!, /Dashboard handoffs:[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys[\s\S]*https:\/\/dashboard\.straddle\.com\/webhooks[\s\S]*Never open a browser automatically/);
    assert.match(launch!.at(-1)!, /Select the matching environment \(Sandbox or Production\) and the matching account in the Dashboard\./);
    assert.ok(!launch!.some((a) => /--resume|--continue|dangerously|bypass|--permission-mode/.test(a)), `native approvals stay interactive: ${launch}`);
    // The Wizard never changes the developer's settings: its settings file adds only the status line and the progress
    // hooks, no permission, default mode or sandbox key, and the developer's own sources load.
    const settings = JSON.parse(readFileSync(launch![launch!.indexOf('--settings') + 1]!, 'utf8'));
    assert.deepEqual(Object.keys(settings).sort(), ['hooks', 'statusLine']);
    assert.equal(settings.statusLine?.type, 'command');
    assert.deepEqual(Object.keys(settings.hooks), ['SessionStart', 'SessionEnd', 'Stop', 'PreToolUse', 'PostToolUse']);
    assert.ok(!launch!.includes('--setting-sources'), `the developer's settings load: ${launch}`);
    assert.equal(launch![launch!.indexOf('--plugin-dir') + 1], bundleWithoutReview());

    // The status line Claude Code showed at the start and after each step.
    assert.deepEqual(statusLines(claude), [
      'Straddle: Setup ▶ 0/n · Plan · Integrate · Test · Go Live',
      'Straddle: Setup ✓ · Plan ▶ 0/n · Integrate · Test · Go Live',
      'Straddle: Setup ✓ · Plan ✓ · Integrate ▶ 0/n · Test · Go Live',
      'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ▶ 0/n · Go Live',
      'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ▶ 0/n',
      'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓',
    ]);
    assert.equal(status.run.progress, 'Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓');

    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.client, 'claude');
    assert.deepEqual([receipt.bundle?.kind, receipt.bundle?.pluginVersion, receipt.bundle?.path], ['local', SKILLS_PLUGIN_VERSION, bundleWithoutReview()]);
    assert.equal(receipt.sessions.length, 1);
    assert.match(receipt.sessions[0]!.sessionId ?? '', /^[0-9a-f-]{36}$/);
    const events = readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8');
    for (const secret of [JSON.stringify(receipt), events]) assert.ok(!secret.includes('sk_test_value_in_test_env'), 'no record holds the key');

    // The report points at the session log, a pipe is never asked to open it, and `wizard log` replays this session.
    assert.match(r.stdout, /Session log\s+straddle-wizard log\n/);
    assert.doesNotMatch(r.stdout, /Open the session log\?/);
    const log = await runWizard(['log'], { cwd: repo, claude, env: CONFIGURED });
    assert.equal(log.code, 0, log.stderr);
    const page = readFileSync(join(repo, '.straddle-wizard', 'session-log.html'), 'utf8');
    const headings = [...page.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]!);
    assert.deepEqual([...new Set(headings.map((h) => h.split(' · ')[0]))], ['Session start', 'straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live']);
    assert.deepEqual(headings.slice(1, 6), ['straddle-setup · 01-begin', 'straddle-setup · 02-repository', 'straddle-setup · 03-cli-and-context', 'straddle-setup · 04-mcp', 'straddle-setup · 05-report']);
    assert.match(page, /<span class="who">Write<\/span><div class="body"><details><summary>[^<]*\/src\/straddle\.ts<\/summary>/);
    assert.ok(!page.includes('sk_test_value_in_test_env'), 'the page holds no key');
  });

  const LAUNCH = { skill: 'straddle-plan', repo: '/repo', context: 'ctx', settingsPath: '/run/session.settings.json', pluginDir: '/bundle' };
  for (const [name, req, expected] of [
    ['Claude Code, new', { ...LAUNCH, client: 'claude', resume: null }, { bin: 'claude', args: ['--settings', '/run/session.settings.json', '--plugin-dir', '/bundle', '/straddle:straddle-plan\nctx'] }],
    ['Claude Code, resumed', { ...LAUNCH, client: 'claude', resume: 'abc' }, { bin: 'claude', args: ['--settings', '/run/session.settings.json', '--plugin-dir', '/bundle', '--resume', 'abc', '/straddle:straddle-plan\nctx'] }],
    ['Codex, new', { ...LAUNCH, client: 'codex', resume: null }, { bin: 'codex', args: ['-C', '/repo', 'Use the straddle-plan skill.\nctx'] }],
    ['Codex, resumed', { ...LAUNCH, client: 'codex', resume: 'abc' }, { bin: 'codex', args: ['resume', '-C', '/repo', 'abc', 'Use the straddle-plan skill.\nctx'] }],
  ] as const) {
    test(`${name}: launches with the developer's own settings, no permission, sandbox or approval flag`, () => {
      assert.deepEqual(launchCommand(req), expected);
    });
  }

  // The payment review (skills wizard-program.md, Payment review, at the frozen contract the test bundle carries):
  // the run's start state is taken once before any session edit; the program's session ends at Test; a fresh read-only
  // review session prints its report, which the Wizard checks and saves; Go Live then resumes the original session.
  const REVIEW_BEGIN = 'STRADDLE_REPORT_BEGIN {"skill":"straddle-payment-review","file":"straddle-payment-review.md"}';
  const REVIEW_END = 'STRADDLE_REPORT_END {"skill":"straddle-payment-review"}';
  const REVIEW_REPORT = `# Straddle payment review\n\nStatus: clean\nPlan hash: ${PLAN_HASH}\nCode hash: {{CODE_HASH}}\nSnapshot: s, started t\nSession files reviewed: 2\n\n## Findings\n\nNone.`;
  const REVIEWED = { ...DEFAULT_SESSIONS, 'straddle-payment-review': { steps: ['01-scope', '02-review', '03-report'], text: `${REVIEW_BEGIN}\n${REVIEW_REPORT}\n${REVIEW_END}\nSTRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"clean","report":"straddle-payment-review.md: clean"}` } };
  const WITH_REVIEW = { ...CONFIGURED, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE };

  test('payment review: the program ends at Test, a fresh read-only review prints the report the Wizard saves, and Go Live resumes the original session', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions(REVIEWED);
    const r = await runWizard([], { cwd: repo, claude, env: WITH_REVIEW, input: [...CHOOSE_CONTEXT, '1', '1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const receipt = readReceipt(repo);
    const [program, review, goLive, ...more] = launches(claude);
    assert.equal(more.length, 0);
    assert.match(program!.at(-1)!, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test\. Start at straddle-setup\./);
    assert.match(program!.at(-1)!, /Straddle Wizard shows routine step progress in the terminal; keep chat focused on decisions, tradeoffs, and results instead of repeating routine status summaries\./);
    assert.doesNotMatch(r.stdout, /starting the next step automatically/);
    assert.match(r.stdout, /Now: Ready to start read-only payment review in Claude Code\n  Waiting on you: Yes — choose whether to start the payment review or stop here\nNext\n\s+1\) Start the payment review/);
    assert.match(r.stdout, /Payment review in Claude Code[\s\S]*Complete: Test[\s\S]*Now: Running read-only payment review in Claude Code[\s\S]*Waiting on you: No — handing control to Claude Code \(read-only\)/);
    assert.match(program!.at(-1)!, /Select Sandbox and the matching account in the Dashboard\./);
    assert.doesNotMatch(program!.at(-1)!, /Sandbox or Production/);
    assert.ok(!review!.includes('--resume'), 'the review reopened a session');
    const scope = `.straddle-wizard/runs/${receipt.runId}/review-scope`;
    assert.equal(review!.at(-1), `/straddle:straddle-payment-review\nStraddle Wizard review: print the report; don't write files.\nStraddle Wizard review scope: ${scope}`);
    assert.deepEqual(review!.slice(0, 6), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill', '--add-dir', review![review!.indexOf('--plugin-dir') + 1]]);
    const settings = JSON.parse(readFileSync(review![review!.indexOf('--settings') + 1]!, 'utf8'));
    assert.deepEqual(['Bash', 'Write', 'Edit', 'WebFetch'].filter((t) => settings.permissions.deny.includes(t)), ['Bash', 'Write', 'Edit', 'WebFetch']);
    assert.equal(goLive![goLive!.indexOf('--resume') + 1], receipt.sessions[0]!.sessionId);
    assert.match(goLive!.at(-1)!, /Straddle Wizard program: straddle-go-live\. Start at straddle-go-live\./);
    assert.match(goLive!.at(-1)!, /Select the matching environment \(Sandbox or Production\) and the matching account in the Dashboard\./);

    const savedReport = readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8');
    const code = /^Code hash: ([0-9a-f]{64})$/m.exec(savedReport)?.[1];
    assert.ok(code, savedReport);
    assert.equal(savedReport, `${REVIEW_REPORT.replace('{{CODE_HASH}}', code)}\n`);
    assert.deepEqual(receipt.sessions.map((s) => [s.role ?? 'program', s.skills.at(-1) ?? null]), [['program', 'straddle-test'], ['review', null], ['program', 'straddle-go-live']]);
    assert.equal(receipt.state, 'completed');
    // Completion prunes the run's snapshot ref, review-scope directory, and session-baseline.json.
    assert.equal(spawnSync('git', ['for-each-ref', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), '');
    assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
    assert.equal(existsSync(join(repo, scope)), false);
  });

  test('the Workspace Go Live launch shows the current choice, not a payment review that already ended', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFiles(repo, {
      'straddle-setup.md': SETUP_FILE,
      'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-integration-report.md': report('complete'),
    });
    const claude = fakeClaude();
    claude.sessions(REVIEWED);
    const env = { ...savedLogin(), PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), FAKE_CLAUDE_STATE: claude.state };
    let briefed = false;
    const workspace = new Workspace({
      release() { },
      show(page, send) {
        if (page.kind === 'busy') return;
        if (page.keyIndex !== undefined) {
          const index = page.items.findIndex(item => item.label === 'Use saved Straddle CLI login');
          assert.notEqual(index, -1);
          return send({ kind: 'choose', index });
        }
        if (page.title === 'Check Sandbox access before starting?') {
          const skipIdx = page.items.findIndex(item => item.label === 'Continue without checking');
          assert.notEqual(skipIdx, -1);
          return send({ kind: 'choose', index: skipIdx });
        }
        if (page.title === 'Readiness check failed' || page.title === 'Sandbox verification stopped') assert.fail(page.lines.join('\n'));
        if (page.title === 'Start Claude Code here?' && page.lines[0]?.includes('Go Live')) {
          assert.match(page.statusLines!.join('\n'), /Now: Ready to start Go Live in Claude Code\nWaiting on you: Yes/);
          assert.deepEqual(page.liveStatusView?.steps.slice(-2).map(({ mark, title }) => `${mark} ${title}`), ['✓ Test', '▶ Go Live']);
          assert.deepEqual(page.liveStatusView?.notes, []);
          assert.doesNotMatch(page.lines.join('\n'), /Running read-only payment review|Waiting on you: No/);
          return send({ kind: 'choose', index: briefed ? 1 : page.items.findIndex(item => item.label === 'Configuration details') });
        }
        if (page.title === 'Configuration details') {
          briefed = page.lines.some(line => line.includes('Starting isn’t approval of anything'));
          assert.ok(briefed, page.lines.join('\n'));
          return send({ kind: 'back' });
        }
        send({ kind: 'choose', index: 0 });
      },
    });
    t.after(() => workspace.release());
    const code = await start('integration', {
      repo, env, workspace, io: workspace, bundlePath: SKILLS_SOURCE, exclude: [], offerLog: false, client: 'claude', mode: 'auto',
    });
    assert.equal(code, 0);
    const receipt = readReceipt(repo);
    assert.equal(receipt.sessions.at(-1)?.role, 'review');
    assert.equal(receipt.stateReason, 'stopped before Go Live');
  });

  test('generating a PR summary does not make Go Live repeat a current payment review', async () => {
    const repo = nextRepo();
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const claude = fakeClaude();
    claude.sessions({
      ...REVIEWED,
      'straddle-go-live': { ...REVIEWED['straddle-go-live'], writes: [], text: handoff('straddle-go-live', 'not_ready') },
    });
    const first = await runWizard([], { cwd: repo, claude, env: WITH_REVIEW, input: [...CHOOSE_CONTEXT, '1', '1', '1'] });
    assert.match(first.stdout, /Payment review: clean\. I saved it/);
    const summary = await runWizard(['summary'], { cwd: repo });
    assert.equal(summary.code, 0, summary.stderr);
    assert.equal(readFileSync(join(repo, 'straddle-pr-summary.md'), 'utf8'), summary.stdout);

    claude.sessions(REVIEWED);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: WITH_REVIEW, input: ['1', '1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.sessions.filter((session) => session.role === 'review').length, 1);
  });

  test('payment review: one Ctrl-C ends the reviewer and its child, saves no report, keeps the original session and start state; resume reviews again and finishes', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    const marker = `zqreview${process.pid}`;
    claude.sessions({ ...REVIEWED, 'straddle-payment-review': { ...REVIEWED['straddle-payment-review'], hang: marker } });
    const env = { PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: repo, NO_COLOR: '1', STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases', FAKE_CLAUDE_STATE: claude.state, ...WITH_REVIEW };
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts')], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    // The reviewer is working (it printed so, and its marked child runs) when the developer presses Ctrl-C once.
    const working = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('fake agent working')) working.resolve(); });
    child.stdin.end([...CHOOSE_CONTEXT, '1', '1'].join('\n') + '\n');
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { working.resolve(); closed.resolve(code); });
    await working.promise;
    assert.equal(spawnSync('pgrep', ['-f', marker]).status, 0, `the review never started:\n${stdout}`);
    const baseline = readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8');
    child.kill('SIGINT');
    assert.equal(await closed.promise, 1, stdout);
    assert.match(stdout, /You cancelled the payment review\. I didn't start Go Live\. Run `straddle-wizard resume` to review again\./);
    assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0, 'the reviewer\'s child is still running');
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'session-baseline.json'), 'utf8'), baseline);
    const cancelled = readReceipt(repo);
    assert.deepEqual([cancelled.state, cancelled.sessions.map((s) => s.role ?? 'program')], ['blocked', ['program', 'review']]);
    // Nothing of the review's restrictions reached the developer's own settings.
    assert.equal(existsSync(join(repo, '.claude')), false);

    claude.sessions(REVIEWED);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: WITH_REVIEW, input: ['1', '1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    const all = launches(claude);
    // A new review session (not the cancelled one), then Go Live on the original program session.
    assert.equal(all.length, 4);
    assert.ok(!all[2]!.includes('--resume'));
    assert.equal(all[3]![all[3]!.indexOf('--resume') + 1], cancelled.sessions[0]!.sessionId);
    assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
    assert.equal(spawnSync('git', ['for-each-ref', 'refs/straddle-wizard/'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), '');
    assert.equal(existsSync(join(repo, '.straddle-wizard', 'runs', cancelled.runId, 'review-scope')), false);
    assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /^# Straddle payment review\n\nStatus: clean\n/);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('payment review: a printed report that fails its checks is never saved; it is advisory, so Go Live still runs and reports ready', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    // The report claims a code hash that isn't the code's.
    claude.sessions({ ...REVIEWED, 'straddle-payment-review': { ...REVIEWED['straddle-payment-review'], text: REVIEWED['straddle-payment-review'].text.replace('{{CODE_HASH}}', 'b'.repeat(64)) } });
    const r = await runWizard([], { cwd: repo, claude, env: WITH_REVIEW, input: [...CHOOSE_CONTEXT, '1', '1', '1'] });
    assert.match(r.stdout, /The payment review is incomplete: the report's Code hash isn't the code's\. It's advisory, so Go Live runs and lists it as a warning\./);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    assert.equal(launches(claude).length, 3);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('payment review: a report for another plan (stale Plan hash) is never saved; Go Live still runs', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions({ ...REVIEWED, 'straddle-payment-review': { ...REVIEWED['straddle-payment-review'], text: REVIEWED['straddle-payment-review'].text.replace(`Plan hash: ${PLAN_HASH}`, `Plan hash: ${'0'.repeat(64)}`) } });
    const r = await runWizard([], { cwd: repo, claude, env: WITH_REVIEW, input: [...CHOOSE_CONTEXT, '1', '1', '1'] });
    assert.match(r.stdout, /The payment review is incomplete: the report's Plan hash isn't the current plan's\. It's advisory, so Go Live runs/);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    assert.equal(launches(claude).length, 3);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('payment review, Manual with Claude Code: three handoffs, the program through Test, a printed read-only review command whose own transcript is read, then Go Live in the earlier session', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions(REVIEWED);
    const env = { ...WITH_REVIEW };
    // Handoff 1: the program through Test; the developer stops here and runs it in their own agent.
    // The choices, Manual, install the plugin, then stop at "I'm back".
    const first = await runWizard(['--client', 'claude'], { cwd: repo, claude, env, input: [...CHOICES, '2', '1', '2'] });
    assert.match(first.stdout, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test\. Start at straddle-setup\./);
    assert.doesNotMatch(first.stdout, /straddle-go-live/);
    assert.doesNotMatch(first.stdout, /Wizard shows routine step progress in the terminal/);
    for (const skill of ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test'] as const) for (const w of DEFAULT_SESSIONS[skill].writes) writeFiles(repo, { [w.path]: w.content });

    // Handoff 2: `wizard resume` prints the reviewer's own command; the developer runs it, then comes back.
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'resume'], { cwd: repo, env: { PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: repo, NO_COLOR: '1', STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases', FAKE_CLAUDE_STATE: claude.state, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    const printed = Promise.withResolvers<void>();
    const goLiveHandoff = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes("I'm back: read the review")) printed.resolve();
      if (stdout.includes("I'm back: read the files")) goLiveHandoff.resolve();
    });
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { printed.resolve(); goLiveHandoff.resolve(); closed.resolve(code); });
    child.stdin.write('1\n');
    await printed.promise;
    assert.equal(JSON.parse(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8')).state, 'ready');
    const settings = readdirSync(join(repo, '.straddle-wizard', 'runs', readReceipt(repo).runId)).find((f) => f.startsWith('review-'));
    const settingsPath = join(repo, '.straddle-wizard', 'runs', readReceipt(repo).runId, settings!);
    const prompt = "/straddle:straddle-payment-review\nStraddle Wizard review: print the report; don't write files.";
    const reviewFlags = ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill', '--add-dir', SKILLS_SOURCE];
    assert.ok(stdout.includes(`claude ${reviewFlags.join(' ')} --settings ${settingsPath} --plugin-dir ${SKILLS_SOURCE} '`), stdout);
    spawnSync(join(claude.bin, 'claude'), [...reviewFlags, '--settings', settingsPath, '--plugin-dir', SKILLS_SOURCE, prompt], { cwd: repo, env: { ...process.env, FAKE_CLAUDE_STATE: claude.state } });
    child.stdin.write('1\n');
    await goLiveHandoff.promise;
    assert.equal(JSON.parse(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8')).state, 'ready');
    const liveStatus = await runWizard(['status', '--json'], { cwd: repo });
    assert.equal(liveStatus.code, 0, liveStatus.stderr);
    assert.equal(JSON.parse(liveStatus.stdout).run.state, 'ready');
    child.stdin.end('2\n');
    assert.equal(await closed.promise, 0, stdout);
    assert.equal(readReceipt(repo).state, 'ready');
    // Handoff 3: Go Live, to paste into the earlier session.
    assert.match(stdout, /Payment review: clean\. I saved it to straddle-payment-review\.md\./);
    assert.match(stdout, /Paste it into your earlier Claude Code session, the one that ran Test, not the review session\./);
    assert.match(stdout, /Straddle Wizard program: straddle-go-live\. Start at straddle-go-live\./);
    assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /^# Straddle payment review\n\nStatus: clean\n/);
    // The Wizard started no agent itself.
    assert.equal(launches(claude).length, 1);
  });

  test('a bundle without the payment review keeps the one-session program: no baseline, no ref, no review', async () => {
    const old = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: old });
    const oldClaude = fakeClaude();
    oldClaude.sessions(DEFAULT_SESSIONS);
    const o = await runWizard([], { cwd: old, claude: oldClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(o.code, 0, o.stdout + o.stderr);
    assert.doesNotMatch(o.stdout, /payment review/);
    assert.equal(launches(oldClaude).length, 1);
    assert.equal(existsSync(join(old, '.straddle-wizard', 'session-baseline.json')), false);
    assert.equal(spawnSync('git', ['for-each-ref', 'refs/straddle-wizard/'], { cwd: old, encoding: 'utf8' }).stdout, '');
  });

  test('interrupted mid-program: resume reopens the same session at the first unfinished step, from the files', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      ...DEFAULT_SESSIONS,
      'straddle-integrate': { steps: ['01-begin', '02-sources', '03-code'], writes: [{ path: 'straddle-integration-report.md', content: report('partial (webhook route not written yet)') }], text: '', signal: 'SIGTERM' },
    });

    const first = await runWizard([], { cwd: repo, claude, env: { ...CONFIGURED, STRADDLE_WIZARD_COMMAND: 'straddle wizard' }, input: [...CHOOSE_CONTEXT, '1'] });
    const aborted = readReceipt(repo);
    claude.sessions(DEFAULT_SESSIONS);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });

    assert.equal(first.code, 130, first.stdout);
    assert.match(first.stdout, /Claude Code ended by signal SIGTERM during Integrate\./);
    assert.match(first.stdout, /Nothing is rolled back/);
    assert.match(first.stdout, /Run `straddle wizard resume` and I'll reopen/);
    assert.match(first.stdout, /Integrate\s+straddle-integration-report\.md: Status: partial \(webhook route not written yet\) · no handoff reported · 3 of/);
    assert.equal(aborted.state, 'aborted');
    assert.equal(statusLines(claude).find((l) => l.includes('Integrate ▶ 3/n')), 'Straddle: Setup ✓ · Plan ✓ · Integrate ▶ 3/n · Test · Go Live');

    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /Resume at Integrate/);
    const [, second] = launches(claude);
    assert.equal(second![second!.indexOf('--resume') + 1], aborted.sessions[0]!.sessionId);
    const prompt = second!.at(-1)!;
    assert.ok(prompt.startsWith('/straddle:straddle-integrate\nStraddle Wizard program: straddle-integrate → straddle-test → straddle-go-live. Start at straddle-integrate.\n'), prompt);
    // F: the reopened conversation still holds the earlier previews and yeses, so the agent is told they don't count.
    assert.equal(prompt.split('\n')[3], REOPENED);
    assert.match(resumed.stdout, /I'm reopening your earlier session, so I tell your agent that approvals from before don't count/);
    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.sessions.length, 2);
    assert.equal(statusLines(claude).at(-1), 'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓');
  });

  test('resume never replays a finished step: with Setup blocked and later steps done, the session lists Setup and only the unfinished steps after it', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'straddle-setup.md': SETUP_FILE.replace('Status: complete', 'Status: blocked (Docs MCP missing)'),
      'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-integration-report.md': report('complete'),
      'straddle-test-evidence.md': EVIDENCE,
    });
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);

    const r = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });

    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /Your session in Claude Code: Setup → Go Live\n/);
    assert.match(r.stdout, /Plan, Integrate and Test are done; I read that from their files\. I'll start at Setup\./);
    const [launch] = launches(claude);
    assert.ok(launch!.at(-1)!.startsWith('/straddle:straddle-setup\nStraddle Wizard program: straddle-setup → straddle-go-live. Start at straddle-setup.\n'), launch!.at(-1));
    // Plan never ran again, so its approval stands.
    assert.equal(readFileSync(join(repo, 'straddle-integration-plan.md'), 'utf8'), APPROVED_PLAN);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('resume trusts the files over the session: a finished report moves on to Test, and a plan edited after approval goes back to Plan', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({ ...DEFAULT_SESSIONS, 'straddle-integrate': { ...DEFAULT_SESSIONS['straddle-integrate'], stop: true } });

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    const toTest = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['2'] });
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN.replace('add client', 'add client and payouts') });
    const toPlan = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['2'] });

    assert.equal(first.code, 0, first.stdout);
    assert.equal(readReceipt(repo).stateReason, 'next: Test');
    assert.match(first.stdout, /Next: run `straddle-wizard resume` and I'll reopen the session at Test\./);
    assert.match(toTest.stdout, /Resume at Test/);
    assert.match(toPlan.stdout, /Plan\s+straddle-integration-plan\.md: the plan changed after you approved it/);
    assert.match(toPlan.stdout, /Integrate\s+straddle-integration-report\.md: Status: complete, but straddle-integration-plan\.md is not approved as it stands/);
    assert.match(toPlan.stdout, /Resume at Plan/);
  });

  // The session stops after Test, so Go Live is the only step left.
  const STOP_AFTER_TEST = { ...DEFAULT_SESSIONS, 'straddle-test': { ...DEFAULT_SESSIONS['straddle-test'], stop: true } };
  const statusScript = (repo: string) => spawnSync(process.execPath, [join(ROOT, 'src', 'statusline.ts'), '--repo', repo, '--steps', 'straddle-setup:5,straddle-plan:6,straddle-integrate:7,straddle-test:6,straddle-go-live:6'], { encoding: 'utf8' }).stdout;

  test('Finish here inside the recovery report completes the run without offering Retry Go Live again', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-integration-report.md': report('complete'), 'straddle-test-evidence.md': EVIDENCE,
    });
    const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
    saved.state = 'blocked';
    saved.client = 'claude';
    saved.mode = 'auto';
    saved.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
    saveReceipt(saved);
    const claude = fakeClaude();
    claude.sessions({
      'straddle-go-live': { steps: ['01-begin'], text: 'STRADDLE_ABORT {"skill":"straddle-go-live","reason":"developer stopped"}' },
    });
    const result = await runWizard(['resume', '--plain'], {
      cwd: repo, claude, env: CONFIGURED, tty: true, input: ['1', '1', '2', '2'],
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Retry Go Live[\s\S]*View full report[\s\S]*Finished, without Go Live/);
    assert.doesNotMatch(result.stdout.slice(result.stdout.indexOf('Finished, without Go Live')), /Retry Go Live/);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('Test done, Go Live left: the exit summary offers finishing here, and finishing shows the program finished everywhere and never reopens Go Live', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '2'] });
    const status = await runWizard(['status'], { cwd: repo, claude, env: CONFIGURED });
    const json = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env: CONFIGURED })).stdout);
    const line = statusScript(repo);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['2', '1', '1', '3', '1', '1', '2'] });
    assert.equal(first.code, 0, first.stdout);
    assert.match(first.stdout, /Waiting on you: Yes — choose below whether to finish now or resume at Go Live later[\s\S]*2\) Finish here/);
    assert.doesNotMatch(first.stdout, /Waiting on you: Yes — run `straddle-wizard resume`/);
    // Catches: the summary saying it will reopen Go Live no matter what you want.
    assert.match(first.stdout, /Test is done, and Go Live is the only step left\. If you're not going to Production now, you can finish here\.\nNext\n\s+1\) Resume at Go Live later \(run `straddle-wizard resume`\)\n\s+2\) Finish here \(skip Go Live\)\n/);
    assert.doesNotMatch(first.stdout, /reopen the session at Go Live/);
    assert.match(first.stdout, /Finished, without Go Live\./);
    // Catches: status, its JSON and the status line still showing Go Live pending.
    assert.match(status.stdout, /Saved run\s+integration program, completed: you finished after Test and skipped Go Live\n\s+Progress\s+Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped\n/);
    assert.deepEqual([json.run.state, json.run.progress, json.run.skippedSteps, json.run.paste], ['completed', 'Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped', ['straddle-go-live'], null]);
    assert.equal(line, 'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped\n');
    // Catches: resume silently reopening Go Live after you finished, or Start fresh not starting over.
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /You finished the saved integration run after Test and skipped Go Live, so there's nothing to resume\.[^\n]*\nNext\n\s+1\) Leave it finished\n\s+2\) Start fresh \(I keep your current files beside the new ones\)\n/);
    assert.equal(launches(claude).length, 1);
    assert.deepEqual(readdirSync(repo).filter((f) => f.includes('.previous-')).map((f) => f.replace(/\d+$/, 'N')).sort(), ['straddle-integration-plan.md.previous-N', 'straddle-integration-report.md.previous-N', 'straddle-setup.md.previous-N', 'straddle-test-evidence.md.previous-N']);
    assert.deepEqual([readReceipt(repo).state, readReceipt(repo).stateReason], ['ready', 'stopped before Setup']);
  });

  test('Finish here from the `wizard resume` menu keeps the program finished everywhere, even after events.jsonl was cut off mid-line', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);

    // Start, then Resume at Go Live later. An interrupted writer leaves the file without its last newline.
    await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '1'] });
    const events = join(repo, '.straddle-wizard', 'events.jsonl');
    writeFileSync(events, `${readFileSync(events, 'utf8')}{"at":"2026-10-01T00:00:00Z","kind":"step-ent`);
    const finished = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['2'] });
    const status = await runWizard(['status'], { cwd: repo, claude, env: CONFIGURED });
    const json = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env: CONFIGURED })).stdout);
    const again = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1'] });

    assert.equal(finished.code, 0, finished.stdout);
    assert.match(finished.stdout, /Next\n\s+1\) Resume at Go Live\n\s+2\) Finish here \(skip Go Live\)\n\s+3\) Advanced: payment updates\n\s+4\) Cancel\nChoose \[1\]: \n\nFinished, without Go Live\./);
    // Catches: the finish glued onto the cut-off line and dropped, so everything but the receipt still shows Go Live pending.
    assert.match(status.stdout, /Saved run\s+integration program, completed: you finished after Test and skipped Go Live\n\s+Progress\s+Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped \(I skipped 1 unreadable line/);
    assert.deepEqual([json.run.state, json.run.skippedSteps], ['completed', ['straddle-go-live']]);
    assert.equal(statusScript(repo), 'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live skipped\n');
    assert.match(again.stdout, /You finished the saved integration run after Test and skipped Go Live, so there's nothing to resume\.[^\n]*\nNext\n\s+1\) Leave it finished\n/);
    assert.equal(launches(claude).length, 1);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('Test done, Go Live left: choosing resume keeps Go Live next, and `wizard resume` reopens the session there', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '1'] });
    const afterFirst = readReceipt(repo);
    claude.sessions(DEFAULT_SESSIONS);
    // Resume at Go Live, then Start.
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    const afterGoLive = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED });

    assert.equal(first.code, 0, first.stdout);
    assert.match(first.stdout, /2\) Finish here \(skip Go Live\)\nChoose \[1\]: \n\nNext: run `straddle-wizard resume` and I'll reopen the session at Go Live\.\n/);
    assert.equal(afterFirst.stateReason, 'next: Go Live');
    // Catches: resume losing its Go Live option, or offering no way to finish.
    assert.match(resumed.stdout, /Next\n\s+1\) Resume at Go Live\n\s+2\) Finish here \(skip Go Live\)\n\s+3\) Advanced: payment updates\n\s+4\) Cancel\n/);
    const [, second] = launches(claude);
    assert.ok(second!.at(-1)!.startsWith('/straddle:straddle-go-live\nStraddle Wizard program: straddle-go-live. Start at straddle-go-live.\n'), second!.at(-1));
    assert.equal(readReceipt(repo).state, 'completed');
    assert.equal(statusLines(claude).at(-1), 'Straddle: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓');
    // Catches: a run that finished with Go Live getting the skipped run's finish menu.
    assert.equal(afterGoLive.code, 0, afterGoLive.stdout);
    assert.match(afterGoLive.stdout, /Everything in the saved integration run is done and on file\. There's nothing to resume\.\n$/);
  });

  test('Test done, Go Live left: plain `wizard` offers to finish here like `wizard resume` does, and finishing never reopens Go Live', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);

    // Start, then Resume at Go Live later. Then plain `wizard`: Finish here.
    await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '1'] });
    const again = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: ['2'] });

    // Catches: plain `wizard` only reopening Go Live, so finishing needs `wizard resume`.
    assert.equal(again.code, 0, again.stdout);
    assert.match(again.stdout, /Start fresh or resume\?\n\s+1\) Resume the integration run at Go Live\n\s+2\) Finish here \(skip Go Live\)\n\s+3\) Start fresh \(I keep your current files beside the new ones\)\n\s+4\) Cancel\nChoose \[1\]: \n\nFinished, without Go Live\./);
    assert.equal(launches(claude).length, 1);
    assert.deepEqual([readReceipt(repo).state, readReceipt(repo).stateReason], ['completed', 'you finished after Test and skipped Go Live']);
  });

  test('a plan edited after finishing without Go Live voids the finish: resume goes back to Plan and offers no finish', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);

    await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '2'] });
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN.replace('add client', 'add client and payouts') });
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['3'] });
    const json = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env: CONFIGURED })).stdout);

    // Catches: a finish made for the earlier plan still closing the program.
    assert.match(resumed.stdout, /Next\n\s+1\) Resume at Plan\n\s+2\) Advanced: payment updates\n\s+3\) Cancel\n/);
    assert.doesNotMatch(resumed.stdout, /nothing to resume|Go Live\s+skipped/);
    assert.match(json.run.progress, /^Setup ✓ · Plan ▶ \d+ · Integrate ▶ \d+ · Test ▶ \d+ · Go Live$/);
    assert.deepEqual(json.run.skippedSteps, []);
  });

  test('Test not complete: neither the exit summary, resume nor plain `wizard` offers to finish without Go Live', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      ...DEFAULT_SESSIONS,
      'straddle-test': { ...DEFAULT_SESSIONS['straddle-test'], writes: [{ path: 'straddle-test-evidence.md', content: EVIDENCE.replace('Status: complete', 'Status: partial (1 failed)') }], text: handoff('straddle-test', 'failed'), stop: true },
    });

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['3'] });
    const plain = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: ['3'] });

    // Catches: finishing offered while Test is unfinished.
    assert.match(first.stdout, /Next: fix what stopped the run \(Test stopped at failed;[^\n]*\), then run `straddle-wizard resume` and I'll reopen the session at Test\./);
    assert.match(resumed.stdout, /Next\n\s+1\) Resume at Test\n\s+2\) Advanced: payment updates\n\s+3\) Cancel\n/);
    assert.match(plain.stdout, /Start fresh or resume\?\n\s+1\) Resume the integration run at Test\n\s+2\) Start fresh[^\n]*\n\s+3\) Cancel\n/);
    for (const out of [first.stdout, resumed.stdout, plain.stdout]) assert.doesNotMatch(out, /Finish here/);
  });

  test('Go Live already reported not ready for this plan: no finish is offered, so the not-ready result stays in view', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      ...DEFAULT_SESSIONS,
      'straddle-go-live': { ...DEFAULT_SESSIONS['straddle-go-live'], writes: [{ path: 'straddle-go-live-report.md', content: `# Straddle Go Live review\n\nStatus: not ready (no Production webhook secret)\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\n` }], text: handoff('straddle-go-live', 'not_ready') },
    });

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['3'] });
    const plain = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: ['3'] });

    // Catches: finishing offered after Go Live ran, which would turn its not-ready row into "skipped".
    assert.match(first.stdout, /Next: fix what stopped the run \(Go Live stopped at not_ready;[^\n]*\), then run `straddle-wizard resume` and I'll reopen the session at Go Live\./);
    assert.match(resumed.stdout, /Go Live\s+straddle-go-live-report\.md: Status: not ready \(no Production webhook secret\)[^\n]*\n[\s\S]*Next\n\s+1\) Resume at Go Live\n\s+2\) Advanced: payment updates\n\s+3\) Cancel\n/);
    assert.match(plain.stdout, /Start fresh or resume\?\n\s+1\) Resume the integration run at Go Live\n\s+2\) Start fresh[^\n]*\n\s+3\) Cancel\n/);
    for (const out of [first.stdout, resumed.stdout, plain.stdout]) assert.doesNotMatch(out, /Finish here/);
  });

  test('with Straddle files already here, the Wizard asks to start fresh or resume: fresh sets them aside only once the run is confirmed, resume starts at the first unfinished step', async () => {
    const fresh = nextRepo();
    writeFiles(fresh, { 'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': APPROVED_PLAN });
    const claude = fakeClaude();

    const cancelled = await runWizard([], { cwd: fresh, claude, env: CONFIGURED, input: ['2', '1', '1', '3', '4'] });

    assert.match(cancelled.stdout, /This repo already has Straddle files from an earlier run/);
    assert.match(cancelled.stdout, /Start fresh or resume\?\n\s+1\) Resume at Integrate\n\s+2\) Start fresh/);
    assert.match(cancelled.stdout, /Cancelled\. Your earlier Straddle files stay where they were\./);
    assert.equal(readFileSync(join(fresh, 'straddle-integration-plan.md'), 'utf8'), APPROVED_PLAN);
    assert.deepEqual(readdirSync(fresh).filter((f) => f.includes('.previous-')), []);

    // Start fresh again and choose Claude Code, then stop before the session: the earlier files now sit beside the new ones.
    await runWizard([], { cwd: fresh, claude, env: CONFIGURED, input: ['2', '1', '1', '3', '1', '1', '2'] });
    const kept = readdirSync(fresh).filter((f) => f.includes('.previous-')).sort();
    assert.deepEqual(kept.map((f) => f.replace(/\d+$/, 'N')), ['straddle-integration-plan.md.previous-N', 'straddle-setup.md.previous-N']);
    assert.equal(existsSync(join(fresh, 'straddle-setup.md')), false);

    // Without any receipt, `wizard resume` confirms the details and starts at the first unfinished step.
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': APPROVED_PLAN });
    claude.sessions(DEFAULT_SESSIONS);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });

    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /I'll pick up from the Straddle files in this repo/);
    assert.match(resumed.stdout, /Setup and Plan are done; I read that from their files\. I'll start at Integrate\./);
    assert.ok(launches(claude)[0]!.at(-1)!.startsWith('/straddle:straddle-integrate\nStraddle Wizard program: straddle-integrate → straddle-test → straddle-go-live.'));
    assert.equal(readFileSync(join(repo, 'straddle-setup.md'), 'utf8'), SETUP_FILE);
  });

  test('missing Sandbox credentials do not silently bypass Setup, and resume starts there again', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);

    const first = await runWizard([], { cwd: repo, claude, env: {}, input: [...CHOOSE_CONTEXT, '1'] });
    const setupRanFirst = existsSync(join(repo, 'straddle-setup.md'));
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });

    assert.equal(first.code, 1, first.stdout);
    assert.match(first.stdout, /Configuration error: STRADDLE_API_KEY is not set; no environment is declared \(STRADDLE_ENVIRONMENT=sandbox\)\./);
    assert.match(first.stdout, /Setup and Plan send no Straddle request/);
    assert.match(first.stdout, /zero Straddle requests are sent/);
    assert.doesNotMatch(first.stdout, /end the session/);
    assert.equal(setupRanFirst, true);
    const [one, two] = launches(claude);
    assert.match(statusLines(claude)[0]!, /Setup ▶ 0\/n · Plan/);
    assert.match(one!.at(-1)!, /Straddle Wizard program: straddle-setup → straddle-plan\. Start at straddle-setup\./);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(two!.at(-1)!, /Straddle Wizard program: straddle-setup → straddle-integrate → straddle-test → straddle-go-live\. Start at straddle-setup\./);
    assert.equal(readReceipt(repo).state, 'completed');

    // `wizard setup` on its own still runs Setup, which reports the missing key.
    const alone = nextRepo();
    const setupOnly = await runWizard(['setup', '--client', 'claude'], { cwd: alone, claude, env: {}, input: [...CHOICES, '1', '1'] });
    assert.match(setupOnly.stdout, /Setup\s+straddle-setup\.md: Status: blocked \(STRADDLE_API_KEY not set\) · reported blocked/);
  });

  test('another payment provider in the repo adds Migrate to the program', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }) });

    const r = await runWizard([], { cwd: repo, claude: fakeClaude(), env: CONFIGURED, input: [...CHOOSE_CONTEXT, '2'] });

    assert.match(r.stdout, /Program\s+Setup → Plan → Migrate → Integrate → Test → Go Live \(Migrate, because you already use stripe\)/);
    assert.match(r.stdout, /Your session in Claude Code: Setup → Plan → Migrate → Integrate → Test → Go Live/);
  });

  test('Plaid Link alone is a bank connection for Plan, shown on the context screen and handed to the agent, while Plaid Transfer adds Migrate', async () => {
    const linkOnly = nextRepo();
    writeFiles(linkOnly, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '29.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait plaid.processorTokenCreate({ access_token, account_id, processor });\n',
    });
    const claude = fakeClaude();

    // Continue and the choices, then Auto and Start for Plan alone.
    const link = await runWizard(['plan', '--client', 'claude'], { cwd: linkOnly, claude, env: CONFIGURED, input: [...CHOICES, '1', '1'] });

    assert.match(link.stdout, /Provider code\s+none to migrate from\n\s+Bank connection\s+Plaid Link found: Plan will ask whether to keep Plaid tokens or move to Straddle Bridge\n/);
    assert.match(launches(claude)[0]!.at(-1)!, /framework Next\.js \(detected\)\. Bank connection already in the repo: Plaid Link with processor tokens \(detected; a Plan decision, not part of a migration\)\. Developer choices/);
    assert.deepEqual(readReceipt(linkOnly).context.bankLink, { source: 'plaid', processorTokens: true });

    const both = nextRepo();
    writeFiles(both, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '29.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait plaid.transferCreate({ access_token, account_id, authorization_id });\n',
    });
    const r = await runWizard([], { cwd: both, claude: fakeClaude(), env: CONFIGURED, input: [...CHOOSE_CONTEXT, '2'] });

    assert.match(r.stdout, /Bank connection\s+Plaid Link found: Plan will ask whether to keep Plaid tokens or move to Straddle Bridge\n\s+Program\s+Setup → Plan → Migrate → Integrate → Test → Go Live \(Migrate, because you already use plaid\)/);
  });

  const PLAID_PACKAGE = JSON.stringify({ dependencies: { next: '15.0.0', plaid: '29.0.0' }, devDependencies: { typescript: '5.6.0' } });

  test('a run keeps the Migrate step it started with after Migrate replaces the Plaid Transfer calls, in status and resume', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'package.json': PLAID_PACKAGE, 'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait plaid.transferCreate({ access_token, account_id, authorization_id });\n' });
    const fake = fakeClients('✓ Logged in as dev@example.com');
    // No STRADDLE_API_KEY, so the session runs the steps that send no Straddle request. The choices, then stop at the handoff.
    await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: repo, env: fake.env, input: [...CHOICES, '2'] });
    // What Migrate does: the Transfer call becomes a Straddle charge, and Link stays.
    writeFiles(repo, { 'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait straddle.charges.create(charge);\n' });

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, env: fake.env })).stdout);
    // Resume at Setup, then stop at the handoff.
    const resumed = await runWizard(['resume'], { cwd: repo, env: fake.env, input: ['1', '2'] });

    assert.match(status.run.progress, /Plan · Migrate · Integrate/);
    assert.match(status.run.paste, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-migrate\. Start at straddle-setup\./);
    assert.match(resumed.stdout, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-migrate\. Start at straddle-setup\./);
  });

  test('a run saved before the Wizard recorded Plaid facts keeps the Migrate step it started with and gets Plaid Link from the repo, the same in status as in resume', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'package.json': PLAID_PACKAGE, 'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait plaid.itemPublicTokenExchange({ public_token });\n' });
    const fake = fakeClients('✓ Logged in as dev@example.com');
    await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: repo, env: fake.env, input: [...CHOICES, '2'] });
    const saved = readReceipt(repo) as unknown as { context: Record<string, unknown> };
    delete saved.context.providers;
    delete saved.context.providerDetails;
    delete saved.context.bankLink;
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(saved));
    const sentence = 'Bank connection already in the repo: Plaid Link (detected; a Plan decision, not part of a migration).';

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, env: fake.env })).stdout);
    const resumed = await runWizard(['resume'], { cwd: repo, env: fake.env, input: ['1', '2'] });

    assert.ok(status.run.paste.includes(sentence), status.run.paste);
    assert.match(status.run.progress, /Plan · Migrate · Integrate/);
    assert.ok(resumed.stdout.replace(/\s+/g, ' ').includes(sentence), resumed.stdout);
    assert.deepEqual({ providers: readReceipt(repo).context.providers, bankLink: readReceipt(repo).context.bankLink }, { providers: ['plaid'], bankLink: { source: 'plaid', processorTokens: false } });
  });

  test('readiness says the session runs with the developer\'s own settings and promises no permission prompt', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();

    // Continue, then stop at Start: only the readiness screen matters.
    const r = await runWizard(['integrate', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '2'] });

    assert.match(r.stdout, /Session settings\s+yours: I start Claude Code with your own settings, including your permission mode and any `env` values/);
    assert.match(r.stdout, sessionApiAuth);
    // A Claude Code settings `env` block overrides the shell in the session, so the shell values the Wizard checked are labelled as such.
    assert.match(r.stdout, /Straddle key\s+STRADDLE_API_KEY is set in your shell/);
    assert.match(r.stdout, /Environment\s+sandbox \(STRADDLE_ENVIRONMENT\) in your shell; any `env` value in your Claude Code settings overrides it in the session, and the skills check the environment again there/);
    assert.doesNotMatch(r.stdout, /Isolated|asks before edits|add only/);
  });

  test('Integrate never starts before the durable plan exists', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });

    const r = await runWizard(['integrate'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1'] });

    assert.equal(r.code, 1);
    assert.match(r.stdout, /Integrate needs straddle-integration-plan\.md\. Run `straddle-wizard plan` first/);
    assert.equal(launches(claude).length, 0);
    assert.equal(readReceipt(repo).state, 'blocked');
  });

  test('before Integrate and before Test the Wizard shows the plan state and where approval must happen, including that only a recorded approval of the current plan carries over', async () => {
    for (const [program, title] of [['integrate', 'Integrate'], ['test', 'Test']] as const) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-integration-plan.md': PLAN });

      // Continue, then stop at Start.
      const r = await runWizard([program, '--client', 'claude'], { cwd: repo, claude: fakeClaude(), env: CONFIGURED, input: ['1', '1', '2'] });

      assert.match(r.stdout, /Plan: straddle-integration-plan\.md \(Plan state: Draft\)/, program);
      assert.match(r.stdout, new RegExp(`${title} runs only an approved plan: an approval recorded in the file that matches the current plan`), program);
      assert.match(r.stdout, /Editing the plan after approval voids the record/, program);
    }

    const migrationRepo = nextRepo();
    writeFiles(migrationRepo, { 'straddle-migration-plan.md': PLAN });
    const mr = await runWizard(['test', '--client', 'claude'], { cwd: migrationRepo, claude: fakeClaude(), env: CONFIGURED, input: ['1', '1', '2'] });
    assert.match(mr.stdout, /Plan: straddle-migration-plan\.md \(Plan state: Draft\)/);
    assert.match(mr.stdout, /Test runs only an approved plan: an approval recorded in the file that matches the current plan/);
  });

  test('a step file the agent opens with a shell command is observed as entered, like one opened with Read', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();
    claude.sessions({ 'straddle-integrate': { steps: ['01-begin', '05-execute'], shellSteps: ['06-review', '07-handoff'], text: handoff('straddle-integrate', 'complete') } });

    const r = await runWizard(['integrate', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1'] });

    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /Integrate\s+straddle-integration-report\.md: not written yet · reported complete · 4 of \d+ step files opened/);
  });

  test('an edit the developer denies in the agent is not reported as a change, and the step stays blocked', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });
    claude.sessions({
      'straddle-integrate': {
        steps: ['01-begin', '02-sources', '03-code'], denied: ['03-code', 'src/straddle.ts'],
        writes: [{ path: 'src/straddle.ts', content: 'export {}' }], text: handoff('straddle-integrate', 'blocked'),
      }
    });

    const r = await runWizard(['integrate'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1', '1'] });

    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stdout, /Integrate\s+straddle-integration-report\.md: not written yet · reported blocked · 2 of \d+ step files opened/);
    assert.match(r.stdout, /Changed files \(I compared them before and after each session\)\n\s+none/);
    assert.equal(existsSync(join(repo, 'src', 'straddle.ts')), false);
    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'blocked');
    assert.match(receipt.stateReason, /^Integrate stopped at blocked; straddle-integration-report\.md: not written yet$/);
    assert.ok(!readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8').includes('"kind":"edit"'));
  });

  function savedLogin() {
    const env = { HOME: tempDir('cli-login') };
    const cli = bundledCli();
    assert.equal(cli.kind, 'bundled');
    const config = join(env.HOME, '.config', 'straddle', 'config.toml');
    assert.equal(spawnSync(cli.path, ['auth', 'set-token', '--stdin', '--config', config], { env, input: 'sk_test_saved_fixture' }).status, 0);
    return env;
  }

  function sandboxTerminal(repo: string, env: NodeJS.ProcessEnv, plain = true) {
    const input = Object.assign(new PassThrough(), {
      isTTY: true, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; },
    });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 36, rows: 11 });
    let text = '';
    let consumed = 0;
    output.on('data', chunk => { text += chunk; });
    const io = new Prompter(input, output, plain);
    const opts: JourneyOptions = { repo, env, io, bundlePath: SKILLS_SOURCE, client: 'claude', mode: 'manual', exclude: [], offerLog: false };
    const answer = async (prompt: string, value: string, beforeAnswer?: () => void) => {
      while (!stripAnsi(text.slice(consumed)).includes(prompt)) {
        await once(output, 'data', { signal: AbortSignal.timeout(4000) }).catch(() => assert.fail(`Waiting for ${prompt}: ${stripAnsi(text.slice(consumed))}`));
      }
      beforeAnswer?.();
      consumed = text.length;
      assert.equal(input.isRaw, true);
      assert.equal(input.listenerCount('data'), 1);
      if (value) input.write(value);
      input.write('\r');
    };
    return { opts, input, answer, text: () => stripAnsi(text) };
  }

  // Journeys run in this process share module state in src/journey.ts, and some replace global fetch or NO_COLOR, so
  // they take turns. A test that timed out while it waited would register its t.after too late to run, so its turn
  // comes back already released and the test returns without starting a journey.
  let runnerFree = Promise.resolve();
  async function acquireRunner(signal?: AbortSignal) {
    const previous = runnerFree;
    const turn = Promise.withResolvers<void>();
    runnerFree = turn.promise;
    await previous;
    if (signal?.aborted) turn.resolve();
    return turn.resolve;
  }

  test('plain resume rejects unsafe keys and needs fresh consent for both the check and CLI save', { timeout: 30000 }, async t => {
    const release = await acquireRunner(t.signal);
    t.after(() => { t.mock.reset(); release(); });
    if (t.signal.aborted) return;
    const repo = nextRepo();
    const env = { HOME: tempDir('sandbox-resume') };
    const config = join(env.HOME, '.config', 'straddle', 'config.toml');
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const blocked = newReceipt({ repo, program: 'test', pid: process.pid });
    blocked.state = 'blocked';
    blocked.client = 'claude';
    blocked.mode = 'manual';
    saveReceipt(blocked);
    const key = 'sk_test_private_2261';
    const auth: string[] = [];
    // A timeout during the run above has already reset the mocks; one installed now would outlive this test.
    if (t.signal.aborted) return;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      auth.push(new Headers(init.headers).get('authorization')!);
      return Response.json({ data: [] });
    });
    const { opts, answer, input, text } = sandboxTerminal(repo, env);
    const done = resume(opts);
    await answer('Choose [1]:', '1');
    for (const invalid of ['sk_live_private', 'SK_LIVE_private', ' padded ', '\x1b[200~two\nlines\x1b[201~']) {
      await answer('0 Back:', '2');
      await answer('Key (hidden)', invalid);
      await answer('Enter to return:', '');
    }
    await answer('0 Back:', '2');
    await answer('Key (hidden)', key);
    await answer('0 Back:', '2');
    assert.deepEqual(auth, []);
    await answer('0 Back:', '2');
    await answer('Key (hidden)', `\x1b[200~${key}\x1b[201~`);
    await answer('0 Back:', '1');
    await answer('0 Back:', '2');
    assert.deepEqual(auth, [`Bearer ${key}`]);
    assert.equal(existsSync(config), false);
    await answer('Choose [2]:', '');
    assert.equal(await done, 130);
    assert.equal(existsSync(config), false);
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount('data'), 0);
    assert.match(text(), /2\) Back without checking/);
    assert.doesNotMatch(text() + JSON.stringify(readReceipt(repo)), /sk_(?:live|test)_private|padded|two.lines|Wizard program:|Skip verification/i);
  });

  test('--yes does not collect credentials from a terminal or release a request handoff', { timeout: 30000 }, async t => {
    t.after(await acquireRunner(t.signal));
    if (t.signal.aborted) return;
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const { opts, text } = sandboxTerminal(repo, { HOME: tempDir('sandbox-yes'), STRADDLE_WIZARD_COMMAND: 'straddle wizard' });
    const done = start('test', { ...opts, yes: true });
    assert.doesNotMatch(text(), /Choose|Ready\?/);
    assert.equal(await done, 1);
    assert.match(text(), /Configuration error: STRADDLE_API_KEY is not set/);
    assert.match(text(), /Clear conflicting shell settings, then run `straddle wizard resume`/);
    assert.doesNotMatch(text(), /Enter a Sandbox key|Wizard program:/);
  });

  test('numbered Integrate saves only with consent and reuses the CLI login without putting a key in the handoff', { timeout: 30000 }, async t => {
    const release = await acquireRunner(t.signal);
    t.after(() => { t.mock.reset(); release(); });
    if (t.signal.aborted) return;
    const repo = nextRepo();
    const env = { HOME: tempDir('sandbox-integrate') };
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const key = 'sk_test_private_2261';
    const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
    const { opts, answer, input, text } = sandboxTerminal(repo, env, false);
    const done = start('integrate', opts);
    await answer('Choose [1]:', '1');
    await answer('0 Back:', '2');
    await answer('Key (hidden)', key);
    await answer('0 Back:', '1');
    await answer('0 Back:', '2');
    await answer('Choose [2]:', '1');
    await answer('Choose [2]:', '2');
    await answer('Choose [1]:', '1');
    assert.equal(await done, 0, text());
    assert.equal(existsSync(join(repo, '.env.local')), false);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(input.isRaw, false);
    assert.match(text(), /Wizard verified Embed access and saved the key/);
    assert.match(text(), /`export STRADDLE_ENVIRONMENT=sandbox`/);
    assert.match(text(), /sent no Straddle request beyond any Sandbox access check you approved/);
    assert.doesNotMatch(text() + JSON.stringify(readReceipt(repo)), /sk_test_private|Run Setup without|Plan without credentials|--preview/);
    const next = sandboxTerminal(repo, env, false);
    const resumed = resume(next.opts);
    await next.answer('Choose [1]:', '1');
    await next.answer('Choose [1]:', '2');
    assert.equal(await resumed, 0, next.text());
    assert.match(next.text(), /saved Straddle CLI login/);
    assert.doesNotMatch(next.text(), /sk_test_private|Enter a Sandbox key/);
    assert.equal(request.mock.callCount(), 1);
  });

  test('an offline Sandbox conflict still offers Plan without credentials and hands off no other steps', async () => {
    const repo = nextRepo();
    const result = await runWizard(['--plain', '--client', 'claude', '--mode', 'manual'], {
      cwd: repo, tty: true, input: [...CHOICES, '1', '2'],
      env: { STRADDLE_BASE_URL: 'https://production.straddle.com', STRADDLE_ENVIRONMENT: 'sandbox' },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Plan without credentials/);
    assert.match(result.stdout, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
    assert.equal(readReceipt(repo).context.readiness?.credentials, 'none');
    assert.equal(readReceipt(repo).context.readiness?.cliAuth, 'not-run');
  });

  test('plain integration can defer Setup, and add stops after an approved Plan without credentials', { timeout: 30000 }, async t => {
    t.after(await acquireRunner(t.signal));
    if (t.signal.aborted) return;
    const integration = sandboxTerminal(nextRepo(), { HOME: tempDir('sandbox-integration') });
    const first = start('integration', integration.opts);
    await integration.answer('Choose [1]:', '1');
    await integration.answer('0 Back:', '5');
    for (const choice of CHOICES.slice(1)) await integration.answer('Choose', choice);
    await integration.answer('Choose [1]:', '2');
    assert.equal(await first, 0, integration.text());
    assert.match(integration.text(), /program: straddle-plan\. Start at straddle-plan\./);
    assert.doesNotMatch(integration.text(), /program: straddle-setup|Configuration error/);

    const repo = existingStraddleRepo();
    const add = sandboxTerminal(repo, { HOME: tempDir('sandbox-add') });
    const done = start('add', { ...add.opts, addCapability: 'payouts' });
    await add.answer('Choose [1]:', '1');
    await add.answer('0 Back:', '4');
    await add.answer('Choose [1]:', '1', () => writeFiles(repo, { 'straddle-add-plan.md': makeAddPlan('payouts', 'src/payouts.ts', true).text }));
    assert.equal(await done, 0, add.text());
    assert.match(add.text(), /program: straddle-plan\./);
    assert.doesNotMatch(add.text(), /Run Setup without|program: straddle-integrate|Configuration error/);
    assert.equal(readReceipt(repo).state, 'ready');
  });

  test('Auto add honors Plan only even if the agent approves the plan', { timeout: 30000 }, async t => {
    t.after(await acquireRunner(t.signal));
    if (t.signal.aborted) return;
    const repo = existingStraddleRepo();
    const claude = fakeClaude();
    const plan = makeAddPlan('payouts', 'src/payouts.ts', true);
    claude.sessions({ 'straddle-plan': { writes: [{ path: 'straddle-add-plan.md', content: plan.text }], text: handoff('straddle-plan', 'draft') } });
    const { opts, answer, text } = sandboxTerminal(repo, {
      HOME: tempDir('sandbox-auto'), PATH: `${claude.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_CLAUDE_STATE: claude.state,
      STRADDLE_WIZARD_OFFLINE: '1',
    });
    const done = start('add', { ...opts, addCapability: 'payouts', mode: 'auto', bundlePath: bundleWithoutReview() });
    await answer('Choose [1]:', '1');
    await answer('0 Back:', '4');
    await answer('Choose [1]:', '1');
    assert.equal(await done, 0, text());
    assert.deepEqual(readReceipt(repo).sessions.map(session => session.skills), [['straddle-plan']]);
    assert.match(launches(claude)[0]!.at(-1)!, /Plan without credentials/);
    assert.equal(readReceipt(repo).state, 'ready');
  });

  const SAVED_LOGIN_GUARD = /Wizard found a saved Straddle CLI login but did not verify it\. Before any request, confirm that the CLI uses saved Sandbox credentials, not a shell override, and targets https:\/\/sandbox\.straddle\.com\. Stop on a mismatch\./;

  test('plain integration, status and resume use the saved Straddle CLI login without exposing the key', async () => {
    const cwd = nextRepo();
    const env = savedLogin();
    const first = await runWizard(['integration', '--plain', '--client', 'claude', '--mode', 'manual'], { cwd, env, input: [...CHOICES, '2'] });
    assert.equal(first.code, 0, first.stdout);
    assert.ok(first.stdout.includes(PROGRAM_LINE));
    writeFiles(cwd, { 'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': APPROVED_PLAN });
    const status = await runWizard(['status', '--json'], { cwd, env });
    const report = JSON.parse(status.stdout);
    assert.equal(report.credentials.STRADDLE_API_KEY, 'missing');
    assert.deepEqual(report.configurationErrors, []);
    assert.match(report.run.paste, /program: straddle-integrate → straddle-test/);
    assert.match(report.run.paste, SAVED_LOGIN_GUARD);
    const summary = await runWizard(['status'], { cwd, env });
    assert.match(summary.stdout, /Straddle key\s+Saved Straddle CLI login \(not verified\)/);
    const resumed = await runWizard(['resume'], { cwd, env, input: ['1', '2'] });
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /program: straddle-integrate → straddle-test/);
    for (const handoff of [first, resumed]) {
      assert.match(handoff.stdout, /Straddle key\s+Saved Straddle CLI login \(not verified\)/);
      assert.match(handoff.stdout, SAVED_LOGIN_GUARD);
      assert.match(handoff.stdout, /`export STRADDLE_ENVIRONMENT=sandbox`/);
    }
    for (const result of [first, status, summary, resumed]) {
      assert.match(result.stdout, /saved Straddle CLI login/i);
      assert.doesNotMatch(result.stdout + result.stderr + JSON.stringify(readReceipt(cwd)), /sk_test_saved_fixture|STRADDLE_API_KEY is not set/);
    }
  });

  test('saved CLI login permits direct request steps and their skill aliases', async () => {
    for (const command of [['integrate'], ['test'], ['skill', 'straddle-integrate'], ['skill', 'run', 'straddle-test']]) {
      const cwd = nextRepo();
      writeFiles(cwd, { 'straddle-integration-plan.md': APPROVED_PLAN });
      const result = await runWizard([...command, '--client', 'claude', '--mode', 'manual', '--yes'], {
        cwd, env: savedLogin(), input: ['1', '2'],
      });
      assert.equal(result.code, 0, result.stdout);
      assert.match(result.stdout, /program: straddle-(integrate|test)\./);
      assert.doesNotMatch(result.stdout, /sk_test_saved_fixture|Enter a Sandbox key|Configuration error/);
    }
  });

  test('a saved login cannot override conflicting settings, unsafe credentials or a redirected config', async () => {
    const cwd = nextRepo();
    const home = savedLogin();
    const linked = tempDir('linked-cli-login');
    symlinkSync(join(home.HOME, '.config'), join(linked, '.config'), 'dir');
    writeFiles(cwd, { 'straddle-integration-plan.md': APPROVED_PLAN });
    for (const conflict of [
      { STRADDLE_ENVIRONMENT: 'production' },
      { STRADDLE_BASE_URL: 'https://production.straddle.com', STRADDLE_ENVIRONMENT: 'sandbox' },
      { STRADDLE_BASE_URL: 'http://127.0.0.1:4010' },
      { STRADDLE_CONFIG: 'local.toml' },
      { HOME: linked },
      ...['sk_live_private', 'SK_LIVE_private', 'sK_LiVe_private', 'two\nlines', ' padded '].map(STRADDLE_API_KEY => ({
        STRADDLE_API_KEY, STRADDLE_ENVIRONMENT: 'sandbox',
      })),
    ]) {
      const result = await runWizard(['test', '--client', 'claude', '--mode', 'manual'], {
        cwd, env: { ...home, ...conflict }, input: ['1', '1', '2'],
      });
      assert.equal(result.code, 1, result.stdout);
      const isProductionBlocked = conflict.STRADDLE_ENVIRONMENT === 'production';
      assert.match(result.stdout, isProductionBlocked ? /blocked in Production/ : /Configuration error/);
      const loaded = loadReceipt(cwd);
      assert.equal(loaded.kind, isProductionBlocked ? 'none' : 'found');
      const receiptText = loaded.kind === 'found' ? JSON.stringify(loaded.receipt) : '';
      assert.doesNotMatch(result.stdout + result.stderr + receiptText, /sk_test_saved_fixture|private|padded|two\nlines|Wizard program:/);
    }
  });

  test('add advances from an approved plan with a saved login and a Sandbox-only agent environment', async () => {
    const cwd = existingStraddleRepo();
    const env = savedLogin();
    const claude = fakeClaude();
    const plan = makeAddPlan('payouts', 'src/payouts.ts', true);
    claude.sessions({ 'straddle-plan': { writes: [{ path: 'straddle-add-plan.md', content: plan.text }], text: handoff('straddle-plan', 'draft') } });
    const result = await runWizard(['add', 'payouts', '--client', 'claude', '--mode', 'auto'], { cwd, env, claude, input: ['1', '1', '1'] });
    const sessions = launches(claude);
    assert.equal(sessions.length, 2, result.stdout);
    assert.doesNotMatch(result.stdout, /starting the next step automatically/);
    assert.match(result.stdout, /Now: Ready to start Integrate in Claude Code\n  Waiting on you: Yes — choose Start to hand control to Claude Code/);
    assert.match(sessions[1]!.at(-1)!, /program: straddle-integrate → straddle-test/);
    assert.match(sessions[1]!.at(-1)!, SAVED_LOGIN_GUARD);
    assert.doesNotMatch(JSON.stringify(sessions) + result.stdout + result.stderr, /sk_test_saved_fixture/);
    assert.deepEqual(JSON.parse(readFileSync(join(claude.state, 'sandbox.json'), 'utf8')), {
      keyPresent: false, sandbox: true,
    });
  });

  test('a missing key or environment is an explicit configuration error before any Straddle-request step', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });

    const r = await runWizard(['test'], { cwd: repo, claude, env: { STRADDLE_BASE_URL: 'https://production.straddle.com', STRADDLE_ENVIRONMENT: 'sandbox' }, input: ['1', '1', '1'] });

    assert.equal(r.code, 1);
    assert.match(r.stdout, /Configuration error: STRADDLE_API_KEY is not set; STRADDLE_BASE_URL is https:\/\/production\.straddle\.com/);
    assert.match(r.stdout, /zero Straddle requests/);
    assert.equal(launches(claude).length, 0);
    assert.match(readReceipt(repo).stateReason, /configuration error/);
  });

  test('Integrate stops with a configuration error when credentials are missing', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });

    const r = await runWizard(['integrate'], { cwd: repo, claude, env: { npm_command: 'exec', npm_execpath: '/bin/npm' }, input: ['1', '1', '1'] });

    assert.equal(r.code, 1);
    assert.match(r.stdout, /Configuration error: STRADDLE_API_KEY is not set/);
    assert.match(r.stdout, /zero Straddle requests/);
    assert.equal(launches(claude).length, 0);
    assert.match(readReceipt(repo).stateReason, /configuration error/);
    // Integrate is the only step here, so the help promises no step that could continue.
    assert.match(r.stdout, /saved Straddle CLI login/i);
    assert.match(r.stdout, /straddle auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);
    assert.match(r.stdout, /Clear conflicting shell settings, then run `npx @straddlecom\/wizard@latest resume`/);
    assert.doesNotMatch(r.stdout, /can run now|never into the Wizard|only these shell variables|Enter a Sandbox key/);
  });

  test('an explicit non-Sandbox base URL is a configuration error even when STRADDLE_ENVIRONMENT says sandbox', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });
    const claude = fakeClaude();
    const env = { ...CONFIGURED, STRADDLE_BASE_URL: 'https://production.straddle.com' };

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env })).stdout);
    const r = await runWizard(['test'], { cwd: repo, claude, env, input: ['1', '1', '1'] });

    assert.equal(status.environment, 'conflicting: STRADDLE_ENVIRONMENT is sandbox, STRADDLE_BASE_URL is https://production.straddle.com');
    assert.deepEqual(status.configurationErrors, [
      'STRADDLE_BASE_URL is https://production.straddle.com, not the Sandbox host',
      'STRADDLE_ENVIRONMENT (sandbox) and STRADDLE_BASE_URL (https://production.straddle.com) disagree',
    ]);
    assert.equal(r.code, 1);
    assert.equal(launches(claude).length, 0);
  });

  test('a plan that is a symlink, or an excluded plan, is never opened or printed', async () => {
    const outside = tempDir('outside');
    writeFiles(outside, { '.env': `## File changes\n\nSYNTHETIC_SECRET_SENTINEL\n` });
    const linked = nextRepo();
    symlinkSync(join(outside, '.env'), join(linked, 'straddle-integration-plan.md'));
    const excluded = nextRepo();
    writeFiles(excluded, { 'straddle-integration-plan.md': PLAN.replace('add client', 'SYNTHETIC_PRIVATE_PLAN_ROW') });
    const claude = fakeClaude();

    const a = await runWizard(['integrate', '--client', 'claude'], { cwd: linked, claude, input: ['1', '1'] });
    const b = await runWizard(['integrate', '--client', 'claude', '--exclude', 'straddle-integration-plan.md'], { cwd: excluded, claude, input: ['1', '1'] });

    assert.doesNotMatch(a.stdout, /SYNTHETIC_SECRET_SENTINEL/);
    assert.match(a.stdout, /cannot start: I could not verify approval.*not opened: it's a symlink/);
    assert.doesNotMatch(b.stdout, /SYNTHETIC_PRIVATE_PLAN_ROW/);
    assert.match(b.stdout, /cannot start: I could not verify approval.*not opened: it's a configured sensitive path/);
  });

  test('client login loss blocks the handoff with a repair, and resume rechecks it without reusing any approval', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true, loggedIn: false });
    claude.sessions(DEFAULT_SESSIONS);

    const first = await runWizard(['setup'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '2'] });

    assert.equal(first.code, 1);
    assert.match(first.stdout, /Claude Code isn't logged in\. Run `claude auth login` in your terminal/);
    assert.equal(readReceipt(repo).state, 'blocked');

    claude.setState({ loggedIn: true });
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });

    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /Saved run: setup program, blocked/);
    assert.match(resumed.stdout, /Choices\s+charges, marketplace, TypeScript \(detected\), webhook endpoint \(default\)/);
    assert.match(resumed.stdout, /Sandbox write approvals from earlier sessions don't carry over\. A recorded plan approval does, while the plan is unchanged\./);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('a failed or aborted session never counts as done: the Wizard stops there, and resume reruns the step', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    const draftThenAbort = `${handoff('straddle-plan', 'draft')}\nSTRADDLE_ABORT {"skill":"straddle-plan","reason":"developer stopped"}`;
    claude.sessions({ 'straddle-plan': { steps: ['01-decisions'], writes: [{ path: 'straddle-integration-plan.md', content: PLAN }], text: draftThenAbort } });

    const aborted = await runWizard(['plan', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '1', '1'] });
    claude.sessions({ 'straddle-plan': { steps: ['01-decisions'], text: handoff('straddle-plan', 'draft'), exit: 42 } });
    const failed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    const afterFailure = readReceipt(repo);
    claude.sessions({ 'straddle-plan': { steps: ['06-show-me'], writes: [{ path: 'straddle-integration-plan.md', content: APPROVED_PLAN }], text: 'STRADDLE_PROGRESS {"skill":"straddle-plan","step":"06-show-me"}' } });
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });

    assert.equal(aborted.code, 130, aborted.stdout);
    assert.match(aborted.stdout, /Your agent reported STRADDLE_ABORT for Plan: developer stopped/);
    assert.equal(failed.code, 1, failed.stdout);
    assert.match(failed.stdout, /exited with code 42 during Plan; I don't advance past a failed session/);
    assert.equal(afterFailure.state, 'blocked');
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(launches(claude).length, 3);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('the later of a reported abort and handoff decides the tick: a recovered step ticks, a later abort does not', async () => {
    const abort = 'STRADDLE_ABORT {"skill":"straddle-integrate","step":"01-begin","reason":"plan not approved"}';
    const complete = handoff('straddle-integrate', 'complete');
    const run = async (text: string) => {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
      const claude = fakeClaude();
      claude.sessions({ 'straddle-integrate': { steps: ['01-begin', '07-handoff'], writes: [{ path: 'straddle-integration-report.md', content: report('complete') }], text } });
      return runWizard(['integrate', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1'] });
    };

    const recovered = await run(`${abort}\nThe developer approved the plan in this session.\n${complete}`);
    assert.equal(recovered.code, 0, recovered.stdout);
    assert.match(recovered.stdout, /✓ Integrate\s+straddle-integration-report\.md: Status: complete, for the current approved plan · reported complete · 2 of/);

    const abortedAfterHandoff = await run(`${complete}\n${abort}`);
    assert.equal(abortedAfterHandoff.code, 130, abortedAfterHandoff.stdout);
    assert.match(abortedAfterHandoff.stdout, /▶ Integrate\s+straddle-integration-report\.md: Status: complete, for the current approved plan · reported STRADDLE_ABORT \(plan not approved\)/);
    assert.doesNotMatch(abortedAfterHandoff.stdout, /reported complete/);
    assert.doesNotMatch(abortedAfterHandoff.stdout, /integrate program, completed/);
  });

  test('resume finishes cancelled upfront choices, applies new exclusions before inspecting, and hands corrected context to the agent', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'src/private-data.txt': 'before' });
    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions'],
        writes: [{ path: 'straddle-integration-plan.md', content: PLAN }, { path: 'src/private-data.txt', content: 'after' }],
        text: handoff('straddle-plan', 'draft'),
      }
    });

    // Change > Framework > CUSTOM_FRAMEWORK, Continue, then Cancel at the first product question.
    const first = await runWizard(['plan', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['2', '2', 'CUSTOM_FRAMEWORK', '1', '5'] });
    // A receipt saved before the Wizard asked Auto or Manual has no mode at all.
    const saved = readReceipt(repo) as unknown as Record<string, unknown>;
    delete saved.mode;
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(saved));
    const resumed = await runWizard(['resume', '--client', 'claude', '--exclude', 'src/private-data.txt'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '3', '1', '1'] });

    assert.equal(first.code, 130, first.stdout);
    assert.match(resumed.stdout, /Choices\s+not answered yet; I'll ask before your agent starts/);
    assert.match(resumed.stdout, /Mode\s+not chosen yet; I'll ask\n[\s\S]*How do you want to run the setup\?/);
    assert.equal(readReceipt(repo).mode, 'auto');
    assert.match(resumed.stdout, /Never opened\s+src\/private-data\.txt/);
    assert.equal(resumed.code, 0, resumed.stdout);
    const prompt = launches(claude)[0]!.at(-1)!;
    assert.match(prompt, /^\/straddle:straddle-plan\nStraddle Wizard program: straddle-plan\. Start at straddle-plan\./);
    assert.match(prompt, /Repository context confirmed in the Straddle Wizard: language TypeScript \(detected\); framework CUSTOM_FRAMEWORK \(corrected by the developer\)/);
    assert.match(prompt, /Developer choices from the Straddle Wizard: products charges; integration type marketplace\. SDK: TypeScript, auto-detected from the repository; the developer didn't choose it\. Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it\./);
    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.exclude, ['src/private-data.txt']);
    assert.deepEqual(receipt.sessions[0]?.changedFiles, ['straddle-integration-plan.md']);
  });

  test('a completed run is shown and kept beside the next run instead of being overwritten', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);
    await runWizard(['setup', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '1', '1'] });
    const completed = readReceipt(repo);

    // Start fresh (a completed run offers no resume), Continue, then stop before Audit starts.
    const r = await runWizard(['audit', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1', '2'] });

    assert.equal(completed.state, 'completed');
    assert.match(r.stdout, /Saved run: setup program, completed/);
    assert.match(r.stdout, /Start fresh or resume\?\n\s+1\) Start fresh/);
    const kept = readdirSync(join(repo, '.straddle-wizard')).filter((f) => f.startsWith('receipt.json.completed-'));
    assert.equal(kept.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(repo, '.straddle-wizard', kept[0]!), 'utf8')).sessions, completed.sessions);
    assert.equal(readReceipt(repo).program, 'audit');
    // Only the integration program sets the skills' files aside.
    assert.equal(readFileSync(join(repo, 'straddle-setup.md'), 'utf8'), SETUP_FILE);
  });

  test('a malformed line in events.jsonl is skipped with a note, and the start screen and the status line still read the files', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'straddle-setup.md': SETUP_FILE,
      'straddle-integration-plan.md': APPROVED_PLAN,
      '.straddle-wizard/events.jsonl': '{"at":"t1","kind":"marker"}\n{"at":"t2","kind":"step-entered","skill":"straddle-integrate","step":"01-begin"}\n',
    });

    // Cancel at "Start fresh or resume?".
    const r = await runWizard([], { cwd: repo, claude: fakeClaude(), env: CONFIGURED, input: ['3'] });
    const line = spawnSync(process.execPath, [join(ROOT, 'src', 'statusline.ts'), '--repo', repo, '--steps', 'straddle-setup:5,straddle-plan:6,straddle-integrate:7'], { encoding: 'utf8' });

    assert.equal(r.code, 130, r.stdout + r.stderr);
    assert.match(r.stdout, /1\) Resume at Integrate/);
    assert.match(r.stdout, /I skipped 1 unreadable line in \.straddle-wizard\/events\.jsonl/);
    assert.equal(line.status, 0, line.stderr);
    assert.equal(line.stdout, 'Straddle: Setup · Plan · Integrate ▶ 1/7\n');
  });

  test('a corrupted receipt is reported on resume and left untouched', async () => {
    const repo = nextRepo();
    writeFiles(repo, { '.straddle-wizard/receipt.json': '{broken' });
    writeFiles(repo, { 'straddle-integration-plan.md': PLAN });

    const r = await runWizard(['resume'], { cwd: repo, claude: fakeClaude() });

    assert.equal(r.code, 1);
    assert.match(r.stdout, /I can't read the saved Wizard receipt/);
    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8'), '{broken');
  });

  test('wizard audit runs straddle-audit and prints the findings table from its report', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });
    const auditReport = '# Straddle audit\n\nStatus: findings\n\n## Findings\n| # | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | src/pay.ts:12 | idempotency | create without key | high | sdk | add key |\n\n## Checked and dismissed\n';
    claude.sessions({ 'straddle-audit': { steps: ['01-begin', '05-report'], writes: [{ path: 'straddle-audit-report.md', content: auditReport }], text: handoff('straddle-audit', 'findings') } });

    const r = await runWizard(['audit'], { cwd: repo, claude, input: ['1', '1', '1', '1'] });

    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /Findings \(straddle-audit-report\.md\)\n.*\n.*\n\s+\| 1 \| src\/pay\.ts:12 \| idempotency \| create without key \| high \|/);
    assert.match(r.stdout, /✓ Audit\s+writes no status file · reported findings · 2 of/);
  });

  test('wizard skill run <name> launches that versioned skill in the chosen agent', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.setState({ marketplace: '/b', installed: true });
    claude.sessions({ 'straddle-go-live': { steps: ['01-begin'], text: handoff('straddle-go-live', 'not_ready') } });

    const r = await runWizard(['skill', 'run', 'straddle-go-live'], { cwd: repo, claude, input: ['1', '1', '1', '1'] });

    // C: a not-ready review isn't a finished Go Live, so the run stops there, naming what the report says.
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /Reason\s+Go Live stopped at not_ready; straddle-go-live-report\.md: not written yet/);
    // D2: Go Live makes no Sandbox write, so resuming it asks none again.
    assert.doesNotMatch(r.stdout, /Sandbox write/);
    assert.match(r.stdout, /Your session in Claude Code: Go Live/);
    const [launch] = launches(claude);
    assert.ok(launch!.at(-1)!.startsWith('/straddle:straddle-go-live\nStraddle Wizard program: straddle-go-live. Start at straddle-go-live.\n'));
    assert.ok(launch!.at(-1)!.endsWith('Repository context confirmed in the Straddle Wizard: language TypeScript (detected); framework Next.js (detected).'));
    assert.equal(readReceipt(repo).program, 'skill:straddle-go-live');
  });

  test('D2: a partial Test stops the run with the gap its evidence names, and resuming asks every Sandbox write again', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    const partial = EVIDENCE.replace('Status: complete', 'Status: partial (Sandbox webhook not configured)');
    claude.sessions({ ...DEFAULT_SESSIONS, 'straddle-test': { ...DEFAULT_SESSIONS['straddle-test'], writes: [{ path: 'straddle-test-evidence.md', content: partial }], text: handoff('straddle-test', 'partial'), stop: true } });

    const r = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });

    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /Reason\s+Test stopped at partial; straddle-test-evidence\.md: Status: partial \(Sandbox webhook not configured\)/);
    assert.match(r.stdout, /I'll reopen the session at Test\. Approvals from before don't count there, so every Sandbox write is asked again\./);
  });

  test('D1: files that say done while this session reported a failed Test never read as the whole program', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({ ...DEFAULT_SESSIONS, 'straddle-test': { ...DEFAULT_SESSIONS['straddle-test'], text: handoff('straddle-test', 'failed') } });

    const r = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });

    assert.doesNotMatch(r.stdout, /That's the whole program/);
    assert.match(r.stdout, /straddle-test-evidence\.md says done, but your agent reported failed; check that straddle-test-evidence\.md was rewritten\./);
  });

  test('unknown command exits with usage error', async () => {
    const r = await runWizard(['diagnose'], { cwd: nextRepo() });

    assert.equal(r.code, 2);
    assert.match(r.stderr, /Unknown command "diagnose"\./);
    // N9: the usage names every step the guided run can take, Migrate included.
    assert.match(r.stderr, /Setup, Plan, Migrate \(when you use another payment provider\), Integrate, Test, Go Live/);
  });

  test('install, status, update and remove use native plugin commands and report deterministic results', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();

    const install = await runWizard(['install', '--client', 'claude', '--yes'], { cwd: repo, claude });
    const status = await runWizard(['status', '--json'], { cwd: repo, claude });
    const update = await runWizard(['update', '--client', 'claude', '--yes'], { cwd: repo, claude });
    const remove = await runWizard(['remove', '--client', 'claude', '--yes'], { cwd: repo, claude });
    const after = await runWizard(['status', '--json'], { cwd: repo, claude });

    assert.equal(install.code, 0, install.stdout + install.stderr);
    assert.match(install.stdout, /ok\s+claude plugin install straddle@straddle/);
    const parsed = JSON.parse(status.stdout);
    assert.deepEqual([parsed.bundle.kind, parsed.bundle.pluginVersion], ['local', SKILLS_PLUGIN_VERSION]);
    assert.deepEqual(parsed.clients.find((c: { name: string }) => c.name === 'claude').plugin, { state: 'installed', version: SKILLS_PLUGIN_VERSION, verified: true });
    assert.deepEqual(parsed.clients.find((c: { name: string }) => c.name === 'cursor').plugin, { state: 'unverified', version: null, verified: false });
    assert.equal(parsed.credentials.STRADDLE_API_KEY, 'missing');
    assert.equal(update.code, 0, update.stdout);
    assert.match(update.stdout, new RegExp(`ok\\s+claude plugin uninstall straddle@straddle\\nok\\s+claude plugin install straddle@straddle\\nStraddle plugin in Claude Code: installed ${SKILLS_PLUGIN_VERSION}, matches the Wizard's bundle`));
    assert.equal(remove.code, 0);
    assert.equal(JSON.parse(after.stdout).clients.find((c: { name: string }) => c.name === 'claude').plugin.state, 'missing');
  });

  test('mcp add registers only Straddle servers through native commands and skips what the plugin already declares', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();

    const add = await runWizard(['mcp', 'add', '--client', 'claude', '--yes'], { cwd: repo, claude });
    const again = await runWizard(['mcp', 'add', '--client', 'claude', '--yes'], { cwd: repo, claude });
    const remove = await runWizard(['mcp', 'remove', '--client', 'claude', '--yes'], { cwd: repo, claude });
    claude.setState({ installed: true });
    const withPlugin = await runWizard(['mcp', 'add', '--client', 'claude', '--yes'], { cwd: repo, claude });

    assert.match(add.stdout, /ok\s+claude mcp add --transport http -s user straddle-api https:\/\/mcp\.straddle\.com\/mcp\b/);
    assert.doesNotMatch(add.stdout, /Authorization: Bearer/);
    assert.match(add.stdout, /ok\s+claude mcp add --transport http -s user straddle-docs https:\/\/mcp\.straddle\.com\/docs/);
    assert.match(again.stdout, /already has straddle-api and straddle-docs configured\. Left existing entries untouched\./);
    assert.match(remove.stdout, /ok\s+claude mcp remove -s user straddle-api/);
    assert.match(withPlugin.stdout, /The Straddle plugin already declares straddle-api and straddle-docs in Claude Code/);
    const state = JSON.parse(readFileSync(join(claude.state, 'state.json'), 'utf8'));
    assert.deepEqual(Object.keys(state.mcp), []);
  });

  test('resume keeps the saved project when the launch command changes', async () => {
    const cwd = nextRepo();
    const env = { ...CONFIGURED, ...fakeClients('Logged in').env };
    const start = await runWizard(['setup', '--client', 'claude', '--mode', 'manual'], {
      cwd, env: { ...env, STRADDLE_WIZARD_COMMAND: 'straddle wizard' }, input: [...CHOICES, '1'],
    });
    assert.equal(start.code, 0, start.stdout + start.stderr);
    assert.match(start.stdout, /Stop here \(resume later with `straddle wizard resume`\)/);
    assert.match(start.stdout, /Next: run `straddle wizard resume`/);
    const { runId } = readReceipt(cwd);
    for (const [runner, prefix] of [
      [{ npm_command: 'exec', npm_execpath: '/bin/npm' }, 'npx @straddlecom/wizard@latest'],
      [{ STRADDLE_WIZARD_COMMAND: 'wizard; echo injected' }, 'straddle-wizard'],
    ] as const) {
      const result = await runWizard(['resume'], { cwd, env: { ...env, ...runner }, input: ['1', '1'] });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(readReceipt(cwd).runId, runId);
      assert.match(result.stdout, /Selected project: .*\n\s+Straddle Wizard program: straddle-setup\./);
      assert.ok(result.stdout.includes(`Stop here (resume later with \`${prefix} resume\`)`));
      assert.ok(result.stdout.includes(`Next: run \`${prefix} resume\``));
      assert.doesNotMatch(result.stdout + result.stderr, /injected|straddle wizard resume/);
    }
  });

  test('Use existing session starts no agent and status and resume say what to paste next from the files', async () => {
    for (const client of ['claude', 'codex', 'cursor', 'opencode', 'pi', 'omp', 'antigravity'] as const) {
      const repo = nextRepo();
      const fake = fakeClients('✓ Logged in as dev@example.com');
      const env = { ...CONFIGURED, ...fake.env };
      const paste = new RegExp(`${client === 'claude' ? '/straddle:straddle-setup' : 'Use the straddle-setup skill\\.'}\\n\\s+Selected project: [^\\n]+\\n\\s+Straddle Wizard program: straddle-setup\\. Start at straddle-setup\\.\\n`);

      // The choices, Manual, then "I'm back" with nothing written.
      const r = await runWizard(['setup', '--client', client], { cwd: repo, env, input: [...CHOICES, '2', '1'] });
      const status = await runWizard(['status'], { cwd: repo, env });
      // Resume at Setup, then stop at the handoff.
      const resumed = await runWizard(['resume'], { cwd: repo, env, input: ['1', '2'] });

      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.ok(r.stdout.includes(`Use an existing ${CLIENT_LABEL[client]} session`));
      assert.match(r.stdout, paste);
      assert.match(r.stdout, /Setup\s+straddle-setup\.md: not written yet · no handoff reported · progress not observable/);
      assert.match(r.stdout, /Next: run `straddle-wizard resume` and I'll read the files and tell you what to paste at Setup\./);
      assert.equal(readReceipt(repo).mode, 'manual', client);
      assert.match(status.stdout, /Paste next/);
      assert.match(status.stdout, paste, client);
      assert.match(resumed.stdout, /Mode\s+Use existing session/);
      assert.match(resumed.stdout, paste);
      // Every call a fake recorded is an inspection: no agent ran.
      for (const call of fake.calls()) assert.match(call, /^(claude|codex|cursor-agent) (--version|status( --format json)?|auth status --json|login status|plugin (marketplace )?list --json|mcp list --json)$/, `${client}: ${call}`);
    }
  });

  // A pipe gets the end-of-session report it got before the Wizard drew terminal screens, line for line: plain rows, and
  // no report file (a terminal gets straddle-setup.md rendered after the evidence).
  test('a piped Setup run that finishes prints the plain end-of-session report, without the report file', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
    const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], { cwd: repo, env: { ...CONFIGURED, ...fake.env }, input: [...CHOICES, '1'] });
    const report = r.stdout.slice(r.stdout.indexOf('Straddle Wizard report:'));
    assert.match(report, /^Straddle Wizard report: setup program, completed\n/);
    assert.match(report, /\n  ✓ Setup  straddle-setup\.md: Status: complete · no handoff reported · progress not observable\n/);
    assert.match(report, /\nServer-side resources\n  The Wizard created or enabled none\. Your agent recorded no Sandbox IDs in straddle-integration-report\.md or straddle-test-evidence\.md\.\n/);
    assert.match(report, /\nEvidence\n  straddle-setup\.md\n/);
    // A pipe gets plain lines: no box drawing, no escape codes, and no rendered report file.
    assert.doesNotMatch(report, /[\u001b┌│└]|^# Straddle setup/m);
  });

  test('with no checklist printed, the report shows the "Verify before merging" checklist of the last skill this run finished, or ran when it has no state file, and none before', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };
    const verify = (skill: string) => new RegExp(`Verify before merging \\(from the ${skill} 0\\.1\\.0 skill; I can't see what your agent printed\\)\\n`);
    const setupChecklist = /\n\s+- \[ \] No API key, token, or `\.env` content appears in this report or the conversation\.\n/;

    // The setup program, with Setup's file done: the choices, then "I'm back".
    const single = nextRepo();
    writeFiles(single, { 'straddle-setup.md': SETUP_FILE });
    const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], { cwd: single, env, input: [...CHOICES, '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, verify('straddle-setup'));
    assert.match(r.stdout, setupChecklist);

    // The integration program: "I'm back" with nothing done, then Setup done and `wizard resume` at Plan.
    const repo = nextRepo();
    const none = await runWizard(['--client', 'cursor', '--mode', 'manual'], { cwd: repo, env, input: [...CHOICES, '1'] });
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
    const setup = await runWizard(['resume'], { cwd: repo, env, input: ['1', '1'] });

    // Catches: Go Live's Production checklist under a run that hasn't reached Go Live.
    assert.equal(none.code, 0, none.stdout + none.stderr);
    assert.doesNotMatch(none.stdout, /Verify before merging/);
    assert.equal(setup.code, 0, setup.stdout + setup.stderr);
    assert.match(setup.stdout, /Reason\s+next: Plan/);
    assert.match(setup.stdout, verify('straddle-setup'));
    assert.match(setup.stdout, setupChecklist);

    // Audit writes no state file to say it finished, so the session running it is enough: Continue, then "I'm back"
    // (Manual) or Start (Cursor Auto).
    // Catches: no checklist at all for a skill without a state file.
    for (const [mode, why] of [['manual', "I can't see what your agent printed"], ['auto', "your agent didn't print it"]] as const) {
      const audit = await runWizard(['audit', '--client', 'cursor', '--mode', mode], { cwd: nextRepo(), env, input: ['1', '1'] });
      assert.equal(audit.code, 0, `${mode}: ${audit.stdout}${audit.stderr}`);
      assert.match(audit.stdout, new RegExp(`Verify before merging \\(from the straddle-audit 0\\.1\\.0 skill; ${why}\\)\\n\\s+- \\[ \\] Each finding cites application \`file:line\``), mode);
    }
  });

  test('Cursor and Manual reports tick a step whose file says done, with no handoff to compare; Claude Code still needs its handoff', async () => {
    for (const [client, mode, tick] of [['cursor', 'auto', '✓'], ['cursor', 'manual', '✓'], ['codex', 'manual', '✓'], ['claude', 'auto', ' ']] as const) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
      const fake = fakeClients('✓ Logged in as dev@example.com');
      const claude = fakeClaude();
      // Claude Code's session prints no handoff, so its file alone doesn't tick Setup.
      claude.sessions({ 'straddle-setup': { text: 'Setup is done.' } });

      // The choices, then Start (Auto) or "I'm back" (Manual).
      const r = await runWizard(['setup', '--client', client, '--mode', mode], { cwd: repo, claude: client === 'claude' ? claude : undefined, env: { ...CONFIGURED, ...(client === 'claude' ? {} : fake.env) }, input: [...CHOICES, '1'] });

      assert.equal(r.code, 0, `${client} ${mode}: ${r.stdout}${r.stderr}`);
      assert.equal(/\n {2}(.) Setup +straddle-setup\.md: Status: complete · no handoff reported/.exec(r.stdout)?.[1], tick, `${client} ${mode}: ${r.stdout}`);
    }
  });

  test('Cursor Auto starts cursor-agent with no permission flag, writes no Claude settings, and resume reopens its own chat, never another Cursor chat in the repo', async () => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };
    // Another chat in this repo, already open, whose transcript is written after the Wizard's on both runs.
    const other = join(fake.env.HOME, '.cursor', 'projects', realpathSync(repo).replace(/[/.]/g, '-').replace(/^-+/, ''), 'agent-transcripts', OTHER_CHAT);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, `${OTHER_CHAT}.jsonl`), '{}\n');
    const later = Date.now() / 1000 + 3600;
    utimesSync(join(other, `${OTHER_CHAT}.jsonl`), later, later);

    // Through a symlink: Cursor names the transcript folder for the real path. The choices, Enter at Auto or Manual
    // (Auto for a logged-in cursor-agent), Start; then resume and Start.
    const link = join(tempDir('link'), 'repo');
    symlinkSync(repo, link);
    const first = await runWizard(['setup', '--client', 'cursor', '--dir', link], { cwd: repo, env, input: [...CHOICES, '', '1'] });
    const resumed = await runWizard(['resume', '--dir', link], { cwd: repo, env, input: ['1', '1'] });

    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, sessionApiAuth);
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    const receipt = readReceipt(repo);
    assert.equal(receipt.mode, 'auto');
    const launched = fake.calls().filter((c) => c.startsWith('cursor-agent --workspace'));
    assert.equal(launched.length, 2);
    assert.match(launched[0]!, /^cursor-agent --workspace \S+ --plugin-dir \S+ Use the straddle-setup skill\.$/);
    assert.match(launched[1]!, new RegExp(`^cursor-agent --workspace \\S+ --plugin-dir \\S+ --resume=${CURSOR_CHAT} Use the straddle-setup skill\\.$`));
    assert.doesNotMatch(fake.calls().join('\n'), /--force|--yolo|--sandbox|--approve-mcps|--trust|--auto-review/);
    assert.deepEqual(receipt.sessions.map((s) => s.sessionId), [CURSOR_CHAT, CURSOR_CHAT]);
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'runs', receipt.runId)), []);
  });

  for (const kind of ['setup', 'plan', 'connected'] as const) {
    test(`Workbench hands off only allowed steps: ${kind}`, async (t) => {
      t.after(await acquireRunner(t.signal));
      const repo = nextRepo();
      const { env } = fakeClients('✓ Logged in as dev@example.com');
      let prompt = '';
      const workspace = new Workspace({
        release() { },
        show(page, send) {
          if (page.kind === 'handoff') {
            prompt = page.lines.join('\n');
            if (kind === 'setup') writeFiles(repo, { 'straddle-setup.md': SETUP_FILE.replace('complete', 'blocked') });
            send({ kind: 'choose', index: kind === 'setup' ? 1 : 2 });
          } else {
            assert.equal(page.kind, 'menu', page.title);
            send({ kind: 'choose', index: 0 });
          }
        },
      });
      t.mock.method(workspace, 'configure', async () => {
        workspace.sandbox = kind === 'connected' ? { kind, access: 'Direct' } : { kind };
        return {
          client: 'codex', mode: 'manual', env,
          choices: { products: 'charges', integrationType: 'marketplace', sdk: 'TypeScript', notificationPath: 'FIFO endpoint' },
        };
      });
      await start('integration', { repo, env, workspace, io: workspace, bundlePath: SKILLS_SOURCE, exclude: [], offerLog: false });
      const receipt = readReceipt(repo);
      if (kind === 'connected') {
        assert.equal(prompt, '');
        assert.match(receipt.stateReason, /business model.*(?:no longer matches|conflicts)/i);
      } else {
        assert.doesNotMatch(prompt, /straddle-integrate/);
        if (kind === 'plan') {
          assert.match(prompt, /program: straddle-plan\. Start at straddle-plan\./);
          assert.match(prompt, /chose Plan without credentials/);
        } else {
          assert.match(prompt, /program: straddle-setup → straddle-plan\. Start at straddle-setup\./);
          assert.equal(receipt.state, 'blocked');
          assert.match(receipt.stateReason, /Setup blocked/);
        }
      }
    });
  }

  test('Workbench View full report renders Setup report tables within narrow and wide panel widths', async (t) => {
    t.after(await acquireRunner(t.signal));
    const { formatBody } = await import('../src/workspace-screen.ts');
    const { cells } = await import('../src/tui.ts');
    const repo = nextRepo();
    const { env } = fakeClients('✓ Logged in as dev@example.com');
    const setupTable = [
      '# Straddle setup report',
      '',
      'Status: blocked',
      '',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| Agent client | Claude Code in a local checkout | Client installation is available |',
      '| Sandbox key | Missing \x1b]0;unsafe\x07STRADDLE_API_KEY | Checked shell environment |',
    ].join('\n');
    let reportPage: import('../src/workspace-screen.ts').Page | undefined;
    const workspace = new Workspace({
      release() { },
      show(page, send) {
        if (page.kind === 'handoff') {
          writeFiles(repo, { 'straddle-setup.md': setupTable });
          send({ kind: 'choose', index: 1 });
        } else if (page.kind === 'result') {
          const viewIdx = page.items.findIndex((i) => i.label === 'View full report');
          assert.ok(viewIdx > 0, 'result screen should offer View full report');
          send({ kind: 'choose', index: reportPage ? 0 : viewIdx });
        } else if (page.kind === 'info' && page.title === 'Run report') {
          reportPage = page;
          send({ kind: 'back' });
        } else {
          send({ kind: 'choose', index: 0 });
        }
      },
    });
    t.mock.method(workspace, 'configure', async () => {
      workspace.sandbox = { kind: 'setup' };
      return {
        client: 'codex', mode: 'manual', env,
        choices: { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' },
      };
    });
    const code = await start('integration', { repo, env, workspace, io: workspace, bundlePath: SKILLS_SOURCE, exclude: [], offerLog: false });
    await workspace.result(code, env);
    assert.ok(reportPage, 'expected Run report page');
    const widths: number[] = [];
    for (const width of [68, 41]) {
      const rendered = formatBody(reportPage.blocks ?? reportPage.lines, width);
      const top = rendered.find((row) => row.includes('┌'));
      assert.ok(top, `missing table border at width ${width}`);
      assert.match(top, /┌[─┬]+┐/);
      for (const row of rendered) {
        if (/[┌├└│]/.test(row)) assert.ok(cells(row) <= width, `row exceeded ${width} cols: ${row}`);
      }
      widths.push(cells(top));
      const joined = rendered.join('\n');
      assert.match(joined, /Setup report \(straddle-setup\.md\)/);
      assert.match(joined, /Claude/);
      assert.doesNotMatch(joined, /unsafe/);
    }
    assert.ok(widths[0]! > widths[1]!, `expected wider layout at 68 (${widths[0]}) than 41 (${widths[1]})`);
  });

  test('without credentials status and resume still hand off Setup, and nothing when the next step is blocked', async () => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const paste = /Use the straddle-setup skill\.\n\s+Selected project: [^\n]+\n\s+Straddle Wizard program: straddle-setup → straddle-plan\. Start at straddle-setup\.\n/;

    // No STRADDLE_API_KEY. The choices, then stop at the handoff.
    const r = await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: repo, env: fake.env, input: [...CHOICES, '2'] });
    const status = await runWizard(['status'], { cwd: repo, env: fake.env });
    // Resume at Setup, then stop at the handoff.
    const resumed = await runWizard(['resume'], { cwd: repo, env: fake.env, input: ['1', '2'] });

    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, paste);
    assert.match(status.stdout, /Paste next/);
    assert.match(status.stdout, paste);
    assert.match(resumed.stdout, paste);

    // Setup and Plan on file: Integrate sends Straddle requests, so there is nothing to paste until the key is set.
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': APPROVED_PLAN });
    const blocked = await runWizard(['status'], { cwd: repo, env: fake.env });
    const blockedResume = await runWizard(['resume'], { cwd: repo, env: fake.env, input: ['1'] });

    assert.doesNotMatch(blocked.stdout, /Paste next/);
    assert.equal(blockedResume.code, 1, blockedResume.stdout);
    assert.doesNotMatch(blockedResume.stdout, /Paste this/);
    assert.equal(readReceipt(repo).stateReason, 'configuration error: STRADDLE_API_KEY is not set; no environment is declared (STRADDLE_ENVIRONMENT=sandbox)');
  });

  test('plain mode without a CLI offers portable handoff first, browses setup and resumes from the files', async () => {
    const repo = nextRepo();
    const env = { ...CONFIGURED, PATH: '/usr/bin:/bin' };
    const r = await runWizard(['--plain'], { cwd: repo, env, input: [...CHOICES, '2', '/opencode', '1', '0', '0', '', '2'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Where do you want to work\?\n\s+1\) Use an existing agent.*\n\s+2\) Install or configure an agent/);
    assert.match(r.stdout, /opencode auth login/);
    assert.doesNotMatch(r.stdout, /How do you want to run the setup|sk_test_value_in_test_env|undefined/);
    assert.match(r.stdout, /Use an existing coding agent/);
    assert.match(r.stdout, /install-portable-skills/);
    assert.ok(r.stdout.includes(`Selected project: ${repo}`));
    assert.ok(r.stdout.includes(PROGRAM_LINE));
    const receipt = readReceipt(repo);
    assert.equal(receipt.client, null);
    assert.equal(receipt.sessions[0]?.client, null);
    assert.equal(receipt.mode, 'manual');
    assert.equal(receipt.pluginLoad, 'manual');
    assert.equal(receipt.state, 'ready');
    const status = await runWizard(['status', '--json'], { cwd: repo, env });
    assert.ok(JSON.parse(status.stdout).run.paste.includes(PROGRAM_LINE));
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
    const resumed = await runWizard(['resume', '--plain'], { cwd: repo, env, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.doesNotMatch(resumed.stdout, /Where do you want to work|sk_test_value_in_test_env/);
    assert.match(resumed.stdout, /Use the straddle-plan skill\./);
    assert.equal(readReceipt(repo).stateReason, 'next: Plan');
  });

  test('missing and logged-out CLIs can hand off without losing the selected project or draft', async () => {
    // fakeClients has no agy, so Google Antigravity CLI is the missing CLI.
    for (const [client, answer] of [['antigravity', '1'], ['cursor', '3']] as const) {
      const repo = nextRepo();
      const fake = fakeClients('Not logged in');
      const r = await runWizard(['--plain', '--mode', 'auto', '--client', client], {
        cwd: repo, env: { ...CONFIGURED, ...fake.env }, input: [...CHOICES, answer, '2'],
      });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Switch to Use existing session/);
      assert.ok(r.stdout.includes(`Selected project: ${repo}`));
      assert.match(r.stdout, /products charges; integration type marketplace/);
      const receipt = readReceipt(repo);
      assert.equal(receipt.mode, 'manual');
      assert.equal(receipt.pluginLoad, 'manual');
      assert.equal(receipt.sessions[0]?.exit, null);
      if (client === 'cursor') assert.equal(receipt.client, 'cursor');
      else {
        assert.equal(receipt.client, null);
        assert.match(r.stdout, /Use an existing coding agent/);
        assert.match(r.stdout, /install-portable-skills/);
        assert.doesNotMatch(r.stdout, /wizard install --client/);
      }
    }
  });

  test('the agent picker detects a CLI installed while browsing the setup catalog', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = nextRepo();
    const bin = tempDir('installed-while-browsing');
    const input = new PassThrough();
    let printed = '';
    const output = Object.assign(new PassThrough(), {
      write: (chunk: string) => {
        printed += chunk;
        if (chunk.includes('0 to go back') && !existsSync(join(bin, 'claude'))) {
          writeFileSync(join(bin, 'claude'), `#!/bin/sh
case "$*" in
--version) echo '2.1.283 (Claude Code)' ;;
"auth status --json") echo '{"loggedIn":true}' ;;
*) exit 1 ;;
esac
`);
          chmodSync(join(bin, 'claude'), 0o755);
          input.end('0\n');
        }
        return true;
      },
    });
    input.write(`${[...CHOICES, '2'].join('\n')}\n`);
    await start('integration', {
      repo, env: { ...CONFIGURED, HOME: repo, PATH: `${bin}:/usr/bin:/bin` }, io: new Prompter(input, output),
      bundlePath: bundleWithoutReview(), client: undefined, mode: undefined, exclude: [], offerLog: false,
    });
    assert.match(printed.slice(printed.indexOf('0 to go back')), /Where do you want to work\?\n\s+1\) Claude Code \(Can start here\)/, printed);
    assert.equal(readReceipt(repo).stateReason, 'you cancelled at agent choice');
  });

  for (const client of ['pi', 'omp', 'opencode', 'antigravity'] as const) {
    test(`${CLIENT_LABEL[client]} starts in the selected project and resumes the same session without replaying Setup`, async () => {
      const repo = nextRepo();
      const bin = tempDir('native');
      const file = join(bin, client === 'antigravity' ? 'agy' : client);
      const id = client === 'opencode' ? 'ses_sampleTest123' : 'ad72dfaa-a7ec-4c2d-804a-d9db0958afdb';
      writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const calls = ${JSON.stringify(join(bin, 'calls'))};
const launched = fs.existsSync(calls);
switch (args[0]) {
case '--version': console.log('1.0.0'); break;
case 'models': case '--list-models': console.log('test/model'); break;
case 'plugin': console.log(JSON.stringify([{name:'straddle', path:process.env.STRADDLE_WIZARD_BUNDLE, version:'${SKILLS_PLUGIN_VERSION}', enabled:true}])); break;
case 'session': console.log(JSON.stringify(launched ? [{id:'${id}', directory:process.cwd(), created:1}] : [])); break;
case 'conversations': if (launched) console.log('${id}'); break;
default:
  if (!args.at(-1)?.includes('Straddle Wizard program:')) break;
  fs.appendFileSync(calls, JSON.stringify({args, cwd:process.cwd(), config:process.env.OPENCODE_CONFIG_CONTENT}) + '\\n');
  if (!launched) fs.writeFileSync('straddle-setup.md', ${JSON.stringify(SETUP_FILE)});
}
`);
      chmodSync(file, 0o755);
      const env = { ...CONFIGURED, PATH: `${bin}:/usr/bin:/bin`, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE, OPENCODE_CONFIG_CONTENT: '{"model":"test/model"}' };
      const run = await runWizard(['--client', client, '--mode', 'auto'], { cwd: repo, env, input: [...CHOICES, '1'] });
      assert.equal(run.code, 0, run.stdout + run.stderr);
      assert.ok(run.stdout.includes(`Your session in ${CLIENT_LABEL[client]}: Setup`));
      const receipt = readReceipt(repo);
      assert.equal(receipt.pluginLoad, client === 'antigravity' ? 'installed' : 'session');
      const saved = receipt.sessions[0]!.sessionId;
      if (client === 'pi' || client === 'omp') assert.match(saved!, /^[\da-f-]{36}$/);
      else assert.equal(saved, id);
      const resume = await runWizard(['resume'], { cwd: repo, env, input: ['1', '1'] });
      assert.equal(resume.code, 0, resume.stdout + resume.stderr);
      const [first, second] = readFileSync(join(bin, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(first.cwd, realpathSync(repo));
      assert.ok(first.args.at(-1).includes(PROGRAM_LINE));
      assert.doesNotMatch(first.args.at(-1), /sk_test_value_in_test_env/);
      assert.ok(second.args.includes(saved));
      assert.match(second.args.at(-1), /Start at straddle-plan\./);
      assert.ok(second.args.at(-1).includes(REOPENED));
      if (client === 'opencode') {
        const config = JSON.parse(first.config);
        assert.equal(config.model, 'test/model');
        assert.ok(config.skills.paths.includes(join(SKILLS_SOURCE, 'skills')));
      }
    });
  }

  test('OpenCode discovers its first session ID from empty output and --dir in another directory, resumes the same ID, and refuses ambiguous sessions', async () => {
    const makeFakeOpenCode = (opts: { createPerLaunch: number; unrelatedDir: string }) => {
      const bin = tempDir('opencode-realish');
      const dbFile = join(bin, 'sessions.json');
      const callsFile = join(bin, 'calls.jsonl');
      const unrelatedReal = realpathSync(opts.unrelatedDir);
      writeFileSync(dbFile, JSON.stringify({
        [unrelatedReal]: [{ id: 'ses_unrelated99', directory: unrelatedReal, created: 1 }],
      }));
      const file = join(bin, 'opencode');
      writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dbFile = ${JSON.stringify(dbFile)};
const callsFile = ${JSON.stringify(callsFile)};
const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
if (args[0] === '--version') { console.log('1.18.32'); process.exit(0); }
if (args[0] === 'models') { console.log('test/model'); process.exit(0); }
if (args[0] === 'session' && args[1] === 'list') {
const cwd = fs.realpathSync(process.cwd());
const rows = db[cwd] ?? [];
if (rows.length > 0) console.log(JSON.stringify(rows));
process.exit(0);
}
const target = fs.realpathSync(args[0]);
const sessionFlag = args.indexOf('--session');
const resumed = sessionFlag >= 0 ? args[sessionFlag + 1] : null;
fs.appendFileSync(callsFile, JSON.stringify({ args, cwd: fs.realpathSync(process.cwd()), resumed }) + '\\n');
const rows = db[target] ?? [];
if (!resumed) {
for (let i = 0; i < ${opts.createPerLaunch}; i++) {
  rows.push({ id: 'ses_created' + (rows.length + 1) + 'abc', directory: target, created: Date.now() + i });
}
db[target] = rows;
fs.writeFileSync(dbFile, JSON.stringify(db));
}
if (!fs.existsSync(path.join(target, 'straddle-setup.md'))) {
fs.writeFileSync(path.join(target, 'straddle-setup.md'), ${JSON.stringify(SETUP_FILE)});
}
`);
      chmodSync(file, 0o755);
      return { bin, dbFile, callsFile };
    };

    const repo = nextRepo();
    const otherCwd = tempDir('opencode-caller');
    const single = makeFakeOpenCode({ createPerLaunch: 1, unrelatedDir: otherCwd });
    const env = { ...CONFIGURED, PATH: `${single.bin}:/usr/bin:/bin`, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE };

    const firstRun = await runWizard(['--dir', repo, '--client', 'opencode', '--mode', 'auto'], {
      cwd: otherCwd, env, input: [...CHOICES, '1'],
    });
    assert.equal(firstRun.code, 0, firstRun.stdout + firstRun.stderr);
    const afterFirst = loadReceipt(repo);
    assert.equal(afterFirst.kind, 'found');
    const saved = afterFirst.receipt.sessions[0]?.sessionId;
    assert.equal(saved, 'ses_created1abc');

    const resumedRun = await runWizard(['resume', '--dir', repo], {
      cwd: otherCwd, env, input: ['1', '1'],
    });
    assert.equal(resumedRun.code, 0, resumedRun.stdout + resumedRun.stderr);
    const afterResume = loadReceipt(repo);
    assert.equal(afterResume.kind, 'found');
    assert.equal(afterResume.receipt.sessions[1]?.sessionId, saved);

    const calls = readFileSync(single.callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].resumed, null);
    assert.equal(calls[1].resumed, saved);
    const dbAfter = JSON.parse(readFileSync(single.dbFile, 'utf8'));
    assert.equal(dbAfter[realpathSync(repo)].length, 1);

    const ambiguousRepo = nextRepo();
    const ambiguous = makeFakeOpenCode({ createPerLaunch: 2, unrelatedDir: otherCwd });
    const ambiguousEnv = { ...CONFIGURED, PATH: `${ambiguous.bin}:/usr/bin:/bin`, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE };
    const ambiguousRun = await runWizard(['--dir', ambiguousRepo, '--client', 'opencode', '--mode', 'auto'], {
      cwd: otherCwd, env: ambiguousEnv, input: [...CHOICES, '1'],
    });
    assert.equal(ambiguousRun.code, 0, ambiguousRun.stdout + ambiguousRun.stderr);
    const afterAmbiguous = loadReceipt(ambiguousRepo);
    assert.equal(afterAmbiguous.kind, 'found');
    assert.equal(afterAmbiguous.receipt.sessions[0]?.sessionId, null);
  });

  test('a failed launch can switch to a copyable handoff at the first unfinished step', async () => {
    const repo = nextRepo();
    const bin = tempDir('failed-omp');
    writeFileSync(join(bin, 'omp'), `#!${process.execPath}
if (process.argv[2] === '--version') console.log('1.0.0');
else { require('node:fs').writeFileSync('straddle-setup.md', ${JSON.stringify(SETUP_FILE)}); process.exit(7); }
`);
    chmodSync(join(bin, 'omp'), 0o755);
    const r = await runWizard(['--client', 'omp', '--mode', 'auto'], {
      cwd: repo, env: { ...CONFIGURED, PATH: `${bin}:/usr/bin:/bin` }, input: [...CHOICES, '1', '1', '2'],
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /exited with code 7/);
    assert.match(r.stdout, /Switch to Use existing session \(copy handoff\)/);
    assert.match(r.stdout, /Use the straddle-plan skill\./);
    const receipt = readReceipt(repo);
    assert.equal(receipt.sessions[0]?.exit?.code, 7);
    assert.equal(receipt.mode, 'manual');
    assert.equal(receipt.sessions[1]?.skills[0], 'straddle-plan');
  });

  test('Cancel at Auto or Manual stops the run as aborted and moves nothing, on a fresh run and on resume', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
    const claude = fakeClaude();

    // Start fresh, the choices, Claude Code, then Cancel at Auto or Manual.
    const fresh = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: ['2', ...CHOICES, '1', '3'] });

    assert.equal(fresh.code, 130, fresh.stdout);
    assert.match(fresh.stdout, /Cancelled\. Your earlier Straddle files stay where they were\./);
    assert.equal(readReceipt(repo).state, 'aborted');
    assert.equal(readReceipt(repo).stateReason, 'you cancelled at the handoff choice');
    assert.equal(readFileSync(join(repo, 'straddle-setup.md'), 'utf8'), SETUP_FILE);
    assert.deepEqual(readdirSync(repo).filter((f) => f.includes('.previous-')), []);

    // A receipt saved before the Wizard asked has no mode: resume asks, and Cancel there aborts too.
    const saved = readReceipt(repo) as unknown as Record<string, unknown>;
    delete saved.mode;
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(saved));
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '3'] });

    assert.equal(resumed.code, 130, resumed.stdout);
    assert.match(resumed.stdout, /How do you want to run the setup\?/);
    assert.equal(readReceipt(repo).state, 'aborted');
    assert.equal(readReceipt(repo).stateReason, 'you cancelled at the handoff choice');
    assert.equal(readReceipt(repo).sessions.length, 0);
    assert.deepEqual(readdirSync(repo).filter((f) => f.includes('.previous-')), []);
  });

  test('a receipt with an unknown mode is set aside as unreadable', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    // The choices, then Cancel at the agent choice: a saved receipt.
    await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '4'] });
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify({ ...readReceipt(repo), mode: 'yolo' }));

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, claude, env: CONFIGURED })).stdout);

    assert.deepEqual(status.run, { error: 'unreadable receipt: unknown mode' });
  });

  test('Cursor Auto while cursor-agent is logged out: the Wizard gives the login command, rechecks, and starts nothing', async () => {
    const repo = nextRepo();
    const fake = fakeClients('Not logged in');

    // The choices, then Recheck once and Stop.
    const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'auto'], { cwd: repo, env: { ...CONFIGURED, ...fake.env }, input: [...CHOICES, '1', '2'] });

    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.stdout.match(/Cursor isn't logged in\. Run `cursor-agent login` in your terminal, then choose Recheck\./g)?.length, 2);
    assert.match(r.stdout, /1\) Recheck\n\s+2\) Stop here/);
    assert.equal(readReceipt(repo).stateReason, 'Cursor is not logged in');
    assert.deepEqual(fake.calls().filter((c) => c.startsWith('cursor-agent --workspace')), []);
  });

  test('receipt removal is configuration loss the next run reports as a fresh start', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    await runWizard([], { cwd: repo, claude, input: ['1', '1', '3', '1', '4'] });
    rmSync(join(repo, '.straddle-wizard'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), 'x');

    const r = await runWizard(['resume'], { cwd: repo, claude });

    assert.equal(r.code, 1);
    assert.match(r.stdout, /There's no saved Wizard run in this repo\. Start one with `straddle-wizard`\./);
  });

  // ME-919: a plan the developer revised and re-approved, written from the current Plan template.
  const PLAN_TEMPLATE = readFileSync(join(SKILLS_SOURCE, 'skills', 'straddle-plan', 'references', 'plan-template.md'), 'utf8');
  const revisedPlan = (sandboxHeading = '## Future Sandbox writes') => PLAN_TEMPLATE
    .replace('| | Products | charges / payouts / both | | |', '| 1 | Products | charges | developer | |')
    .replace(/\| \| Bank connection \| (?:Bridge widget \/ Plaid \/ Quiltt \/ bank details|one or more of Bridge widget [^|]+) \| \| \|/, '| 3 | Bank connection | Bridge widget | developer | |')
    .replace(/\| \| Notification path \|[^|\n]*\|[^|\n]*\|[^|\n]*\|/, '| 5 | Notification path | polling endpoint | developer | changed course from webhooks |')
    .replace('## Future Sandbox writes', sandboxHeading)
    .replace(/\| \| \| [^|\n]*SDK method[^|\n]*\| \| \| \|/, '| 1 | create customer | SDK | platform | cust-1 | external ID |');
  const approved = (plan: string) => plan.replace('- Plan state: Draft | Approved | Blocked', '- Plan state: Approved')
    .replace(/^- Approval: none \|.*$/m, `- Approval: 2026-10-05, "approved", recorded by straddle-plan, sha256 ${approvalHash(plan)}`);

  test('after the plan changes course and is re-approved, status, resume and the paste text follow it, also once its approval goes stale', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'package.json': PLAID_PACKAGE, 'src/plaid.ts': 'await plaid.linkTokenCreate(request);\nawait plaid.itemPublicTokenExchange({ public_token });\n' });
    const env = { ...CONFIGURED, ...fakeClients('✓ Logged in as dev@example.com').env };
    // The saved run: the choices (webhook endpoint), Manual, then "I'm back".
    await runWizard(['setup', '--client', 'cursor'], { cwd: repo, env, input: [...CHOICES, '2', '1'] });
    const before = await runWizard(['status'], { cwd: repo, env });
    // The plan reran: polling and Bridge, re-approved with a new hash.
    writeFiles(repo, { 'straddle-integration-plan.md': approved(revisedPlan()) });
    const status = await runWizard(['status'], { cwd: repo, env });
    const resumed = await runWizard(['resume'], { cwd: repo, env, input: ['1', '2'] });
    // Edited after approval: the recorded approval no longer matches, and the plan still decides.
    writeFiles(repo, { 'straddle-integration-plan.md': approved(revisedPlan()).replace('## Verification', '## Verification\n\nEdited.') });
    const stale = await runWizard(['status'], { cwd: repo, env });

    assert.match(before.stdout, /Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it\./);
    assert.match(before.stdout, /Bank connection already in the repo: Plaid Link/);
    const context = "Developer choices from the Straddle Wizard: integration type marketplace. SDK: TypeScript, auto-detected from the repository; the developer didn't choose it. Decided in straddle-integration-plan.md, which supersedes the Wizard's saved choices: products charges; notification path polling endpoint; bank connection Bridge widget.";
    for (const out of [status.stdout, resumed.stdout, stale.stdout]) {
      assert.ok(out.includes(context), out);
      assert.doesNotMatch(out, /webhook endpoint|Plaid Link/);
    }
    assert.match(resumed.stdout, /Choices\s+charges, marketplace, TypeScript \(detected\), polling endpoint \(products and notification path from straddle-integration-plan\.md, which supersedes the choices saved here\)\n/);
  });

  test('a plan with no readable Decisions table leaves the saved choices in place', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': `${PLAN}\n## Decisions\n\nnotification path: polling\n` });
    const env = { ...CONFIGURED, ...fakeClients('✓ Logged in as dev@example.com').env };

    await runWizard(['setup', '--client', 'cursor'], { cwd: repo, env, input: [...CHOICES, '2', '1'] });
    const resumed = await runWizard(['resume'], { cwd: repo, env, input: ['1', '2'] });

    assert.match(resumed.stdout, /Choices\s+charges, marketplace, TypeScript \(detected\), webhook endpoint \(default\)\n/);
    assert.ok(resumed.stdout.includes("Developer choices from the Straddle Wizard: products charges; integration type marketplace. SDK: TypeScript, auto-detected from the repository; the developer didn't choose it. Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it."), resumed.stdout);
  });

  test('a Decisions answer the developer left Unresolved settles nothing, so the saved choice stays', async () => {
    const repo = nextRepo();
    const plan = revisedPlan().replace('| 5 | Notification path | polling endpoint | developer | changed course from webhooks |', '| 5 | Notification path | Unresolved | developer | can\'t answer now |');
    writeFiles(repo, { 'straddle-integration-plan.md': plan });
    const env = { ...CONFIGURED, ...fakeClients('✓ Logged in as dev@example.com').env };

    await runWizard(['setup', '--client', 'cursor'], { cwd: repo, env, input: [...CHOICES, '2', '1'] });
    const resumed = await runWizard(['resume'], { cwd: repo, env, input: ['1', '2'] });

    assert.match(resumed.stdout, /Choices\s+charges, marketplace, TypeScript \(detected\), webhook endpoint \(default\) \(products from straddle-integration-plan\.md, which supersedes the choices saved here\)\n/);
    assert.ok(resumed.stdout.includes("Developer choices from the Straddle Wizard: integration type marketplace. SDK: TypeScript, auto-detected from the repository; the developer didn't choose it. Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it. Decided in straddle-integration-plan.md, which supersedes the Wizard's saved choices: products charges; bank connection Bridge widget."), resumed.stdout);
    assert.doesNotMatch(resumed.stdout, /Unresolved/);
  });

  test('the plan summary finds Future Sandbox writes in a template plan, including a revised heading', async () => {
    for (const heading of ['## Future Sandbox writes', '## Future Sandbox writes (revised)']) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-integration-plan.md': revisedPlan(heading) });

      const r = await runWizard(['integrate', '--client', 'claude'], { cwd: repo, claude: fakeClaude(), env: CONFIGURED, input: ['1', '1', '2'] });

      assert.match(r.stdout, /  Future Sandbox writes\n[\s\S]*?\n    \| 1 \| create customer \| SDK \| platform \| cust-1 \| external ID \|\n/, heading);
      assert.doesNotMatch(r.stdout, /section not found/, heading);
    }
  });

  test('the report lists the Sandbox IDs the agent recorded apart from what the Wizard did, and never prints a value that is not an ID', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const repo = nextRepo();
    writeFiles(repo, {
      'straddle-setup.md': SETUP_FILE,
      'straddle-integration-report.md': `${report('complete')}\n## Sandbox writes run\n| # | Operation | Tool | Acting account | External ID | Idempotency key | Result | ID | Created or reused | Approved at |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| 1 | create customer | SDK | platform | cust-1 | k1 | 201 | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b | created | 10:00 |\n| 2 | create paykey | SDK | platform | pk-1 | k2 | 201 | tok.secret.value | created | 10:01 |\n| 3 | create charge | SDK | platform | ch-1 | k3 | 201 | sk_test_leaked | created | 10:02 |\n| 4 | create webhook | SDK | platform | wh-1 | k4 | 201 | whsec_leaked123 | created | 10:03 |\n| 5 | sk_live_label_leak | SDK | platform | x-1 | k5 | 201 | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c | created | 10:04 |\n\n## Tests\n`,
      'straddle-test-evidence.md': `${EVIDENCE}\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | ${CHARGE} | ch-2 | platform | paid | SDK | no | created |\n| customer | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d | cu-2 | platform | verified | SDK | no | whsec_origin_leak |\n\n## Run r0, 2026-09-29\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e | ch-0 | platform | paid | SDK | no | created |\n`,
    });

    const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], { cwd: repo, env: { ...CONFIGURED, ...fake.env }, input: [...CHOICES, '1'] });

    assert.ok(r.stdout.includes([
      'Server-side resources',
      "  The Wizard created or enabled none. Your agent recorded these Sandbox IDs; I didn't verify them:",
      '    straddle-integration-report.md: create customer 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b (created)',
      `    straddle-test-evidence.md: charge ${CHARGE} (created)`,
      '    straddle-test-evidence.md: customer 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d',
      "  I left out 4 rows that don't look like a Sandbox resource record.",
      'Checks',
    ].join('\n')), r.stdout);
    assert.doesNotMatch(r.stdout, /tok\.secret\.value|sk_test_leaked|whsec_leaked123|whsec_origin_leak|sk_live_label_leak|4a5e/);
    assert.doesNotMatch(r.stdout.slice(r.stdout.indexOf('Server-side resources')), /whsec_/);
  });

  test("the report never calls a record a Sandbox ID when the latest run's target was offline synthetic, or when the record is from an older run", async () => {
    const id = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const resources = `### Server-side resources\n\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | ${id} | ch-1 | platform | paid | SDK | no | created |\n`;
    const head = (latest: string) => `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: ${latest}\nTest charge: none\n\n`;
    const none = '  The Wizard created or enabled none. Your agent recorded no Sandbox IDs in straddle-integration-report.md or straddle-test-evidence.md.';
    const cases = [
      // Test step 06-evidence: an offline synthetic run lists its synthetic upstream records under Server-side resources.
      [`${head('r1')}## Run r1, 2026-10-05\n\n- Status: passed\n- Target: offline synthetic localhost http://127.0.0.1:4010: offline synthetic proof, not live Straddle Sandbox proof\n\n${resources}`,
      [none, "  straddle-test-evidence.md records an offline synthetic target, so I list none of its records as Sandbox IDs."]],
      // The latest run recorded no resources table; the older run's resource isn't the latest run's.
      [`${head('r2')}## Run r2, 2026-10-05\n\n- Status: blocked\n- Target: Straddle Sandbox\n\n## Run r1, 2026-10-04\n\n- Status: passed\n- Target: Straddle Sandbox\n\n${resources}`, [none]],
      // A live run still lists its IDs.
      [`${head('r1')}## Run r1, 2026-10-05\n\n- Status: passed\n- Target: Straddle Sandbox\n\n${resources}`,
      ["  The Wizard created or enabled none. Your agent recorded these Sandbox IDs; I didn't verify them:", `    straddle-test-evidence.md: charge ${id} (created)`]],
    ] as const;
    for (const [evidence, lines] of cases) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-setup.md': SETUP_FILE, 'straddle-test-evidence.md': evidence });

      const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], { cwd: repo, env: { ...CONFIGURED, ...fakeClients('✓ Logged in as dev@example.com').env }, input: [...CHOICES, '1'] });

      assert.ok(r.stdout.includes(['Server-side resources', ...lines, 'Checks'].join('\n')), r.stdout);
    }
  });

  // The journey in this process on a fake 100-column terminal, through the Prompter it takes as an option, with NO_COLOR.
  async function inTerminal(run: (opts: JourneyOptions) => Promise<number>, opts: Omit<JourneyOptions, 'io'>, input: string[], plain = false): Promise<string> {
    const release = await acquireRunner();
    const saved = process.env;
    process.env = { ...saved, NO_COLOR: '1', CI: '', TERM: 'xterm-256color' };
    try {
      let text = '';
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, write: (chunk: string) => { text += chunk; return true; } });
      const answers = new PassThrough();
      answers.end(input.join('\n') + '\n');
      await run({ ...opts, io: new Prompter(answers, output, plain) });
      return text;
    } finally {
      process.env = saved;
      release();
    }
  }

  test('native screens hand the terminal to the agent, then recover the stopped step without repeating the interview', { skip: !canRunTuiTests() }, async t => {
    const release = await acquireRunner(t.signal);
    // Restores process.env before the next in-process run starts.
    const terminal = fullTerminal(t);
    t.after(release);
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-setup': [
        { steps: ['01-begin'], text: 'STRADDLE_ABORT {"skill":"straddle-setup","reason":"the CLI needs an update"}' },
        DEFAULT_SESSIONS['straddle-setup'],
      ],
    });
    const env = {
      ...CONFIGURED, HOME: tempDir('native-home'), FAKE_CLAUDE_STATE: claude.state, STRADDLE_WIZARD_OFFLINE: '1',
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    };
    const run = start('setup', {
      repo, env, io: new Prompter(terminal.input, terminal.output), bundlePath: bundleWithoutReview(),
      client: 'claude', mode: 'auto', exclude: [], offerLog: false,
    });
    await terminal.play([
      [/Ready\?[^]*Choose \[1\]/, '\r'],
      [/What do you want to build\?[^]*Choose:/, '1\r'],
      [/How does your business use Straddle\?[^]*Choose:/, '1\r'],
      [/Start Claude Code here\?/, '\r'],
      [/Setup stopped[^]*the CLI needs an update/, 'v'],
      [/Run report[^]*Straddle Wizard report: setup program, aborted/, '\x1b'],
      [/Retry Setup/, 't'],
      [/Start Claude Code here\?/, '\r'],
    ]);
    assert.equal(await run, 0, terminal.written());

    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'completed');
    assert.equal(launches(claude).length, 2);
    assert.equal(terminal.written().match(/What do you want to build\?/g)?.length, 1);
    // The agent owned a plain terminal for the whole of both sessions, and Wizard left one behind.
    for (const session of receipt.sessions) {
      const [from, to] = [Date.parse(session.startedAt), Date.parse(session.endedAt!)];
      const before = terminal.modes.findLast(({ at }) => at <= from);
      assert.deepEqual([before?.raw, before?.altScreen], [false, false]);
      assert.deepEqual(terminal.modes.filter(({ at }) => at > from && at < to), []);
    }
    assert.deepEqual([terminal.modes.at(-1)?.raw, terminal.modes.at(-1)?.altScreen], [false, false]);
    assert.equal(terminal.input.listenerCount('data'), 0);
  });

  async function runNamedCli(
    t: TestContext, repo: string, args: string[], env: NodeJS.ProcessEnv, cues: readonly (readonly [RegExp, string])[],
  ) {
    const release = await acquireRunner(t.signal);
    const terminal = fullTerminal(t);
    t.after(release);
    const tty = `
      Object.assign(process.stdin, { isTTY: true, setRawMode(raw) { this.isRaw = raw; return this; } });
      Object.assign(process.stdout, { isTTY: true, columns: 120, rows: 40 });
    `;
    const child = spawn(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(tty)}`, join(ROOT, 'src', 'cli.ts'), ...args], {
      cwd: repo, timeout: 15_000,
      env: {
        HOME: tempDir('native-cli'), TERM: 'xterm-256color', NO_COLOR: '1', STRADDLE_WIZARD_OFFLINE: '1',
        STRADDLE_WIZARD_BUNDLE: bundleWithoutReview(), ...env,
      },
    });
    const closed = once(child, 'close');
    t.after(() => { if (child.exitCode === null) child.kill(); });
    terminal.input.pipe(child.stdin);
    child.stdout.pipe(terminal.output);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    await terminal.play(cues);
    terminal.input.end();
    const [code] = await closed;
    return { code, stdout, stderr };
  }

  test('named CLI opens native pickers and revision, then restores structured recovery after the report', { skip: !canRunTuiTests() }, async t => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({ 'straddle-plan': { steps: ['01-decisions'], text: 'STRADDLE_ABORT {"skill":"straddle-plan","reason":"plan interrupted"}' } });
    const codex = fakeClients('✓ Logged in as dev@example.com');
    const { code, stdout, stderr } = await runNamedCli(t, repo, ['plan'], {
      FAKE_CLAUDE_STATE: claude.state,
      PATH: [claude.bin, codex.env.PATH, dirname(process.execPath)].join(':'),
    }, [
      [/Review your project/, '\r'],
      [/What do you want to build\?/, '\r'],
      [/How does your business use Straddle\?/, '\r'],
      [/Where do you want to work\?/, 'b'],
      [/Change an answer[^]*Products/, '5'],
      [/Language and framework/, '\x1b[B'.repeat(6) + '\r\r'],
      [/Decide with my agent/, '5'],
      [/Language and framework/, '\x1b[A'.repeat(4) + '\r\r'],
      [/Python/, 'd'],
      [/Where do you want to work\?/, '\r'],
      [/How do you want to run the setup\?/, '\r'],
      [/Start Claude Code here\?/, '\r'],
      [/View full report[^]*Open session log/, 'v'],
      [/Run report[^]*Action to unblock:[^]*Checks to re-run:[^]*Straddle Wizard report/, '\x1b'],
      [/WHY[^]*Retry Plan[^]*Esc Stop/, 'e'],
      [/Change an answer[^]*Products/, '\x1b'],
      [/WHY[^]*Retry Plan/, '\x1b'],
    ]);
    assert.equal(code, 130, stderr + stripAnsi(stdout));
    const saved = readReceipt(repo);
    assert.equal(saved.context.language.value, 'Python');
    assert.equal(saved.context.choices?.sdk, 'Python');
    assert.equal(saved.context.sdkSource, 'detected');
    assert.equal(launches(claude).length, 1);
  });

  test('the native pickers keep B, revise answers in place, and never open for --plain or --yes', { skip: !canRunTuiTests() }, async t => {
    const release = await acquireRunner(t.signal);
    const terminal = fullTerminal(t);
    t.after(release);
    const claude = fakeClaude();
    const codex = fakeClients('✓ Logged in as dev@example.com');
    const env = {
      ...CONFIGURED, HOME: tempDir('native-home'), FAKE_CLAUDE_STATE: claude.state, STRADDLE_WIZARD_OFFLINE: '1',
      PATH: [claude.bin, codex.env.PATH, dirname(process.execPath)].join(':'),
    };
    const repo = nextRepo();
    const options = { repo, env, bundlePath: bundleWithoutReview(), client: undefined, mode: undefined, exclude: [], offerLog: false };
    const run = start('setup', { ...options, io: new Prompter(terminal.input, terminal.output) });
    await terminal.play([
      [/Ready\?[^]*Choose \[1\]/, '\r'],
      [/What do you want to build\?[^]*Choose:/, '1\r'],
      [/How does your business use Straddle\?[^]*Choose:/, '1\r'],
      [/Where do you want to work\?/, 'b'],
      [/Change an answer[^]*Products/, '1'],
      [/Payouts \(send money\)/, '\x1b[B'],
      [/Payouts/, '\r'],
      [/Payouts only/, 'd'],
      [/Where do you want to work\?/, '\r'],
      [/How do you want to run the setup\?/, '\x1b[B'],
      [/Use existing session/, '\r'],
      [/How should I get the plugin\?[^]*Choose \[/, '3\r'],
    ]);
    assert.equal(await run, 130, terminal.written());
    const receipt = readReceipt(repo);
    assert.equal(receipt.context.choices?.products, 'payouts');
    assert.equal(receipt.client, 'claude');
    assert.equal(receipt.mode, 'manual');
    assert.match(terminal.written(), /Revised scope/);
    assert.deepEqual(launches(claude), []);

    for (const quiet of [{ plain: true, yes: false }, { plain: false, yes: true }]) {
      const plain = fullTerminal(t);
      const done = start('setup', {
        ...options, repo: nextRepo(), client: 'claude', yes: quiet.yes, io: new Prompter(plain.input, plain.output, quiet.plain),
      });
      await plain.play([
        [/Ready\?[^]*Choose \[1\]/, '\r'],
        [/What do you want to build\?[^]*Choose:/, '1\r'],
        [/How does your business use Straddle\?[^]*Choose:/, '1\r'],
        [/How do you want to run the setup\?[^]*Choose \[1\]/, '3\r'],
      ]);
      assert.equal(await done, 130, plain.written());
      assert.ok(plain.modes.every(({ altScreen }) => !altScreen));
    }
  });

  test("a run's steps print as a table in a terminal and as the piped lines with --plain, without a step file's escape sequences", async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE.replace('Status: complete', 'Status: complete \x1b]0;pwned\x07now') });
    const options = { repo, env: CONFIGURED, bundlePath: SKILLS_SOURCE, client: undefined, mode: undefined, exclude: [], offerLog: false };
    // Cancel at "Start fresh or resume?".
    const steps = (out: string) => out.slice(out.indexOf('This repo already has'), out.indexOf('Start fresh or resume?'));
    const styled = steps(await inTerminal((opts) => start('integration', opts), options, ['3']));
    const plain = steps(await inTerminal((opts) => start('integration', opts), options, ['3'], true));
    const piped = steps((await runWizard(['integration'], { cwd: repo, env: CONFIGURED, input: ['3'] })).stdout);

    assert.match(plain, /\n +Setup +straddle-setup\.md: Status: complete now · no handoff reported · progress not observable\n/);
    assert.equal(plain, piped);
    if (canRunTuiTests()) assert.match(stripAnsi(styled), /\nSteps\n +Step +│ File +│ Handoff +│ Progress\n[^]*\n +○ Setup +│ straddle-setup\.md/);
    for (const out of [styled, plain, piped]) assert.doesNotMatch(out, /pwned|\x1b\]/);
  });

  test('direct plan prints a styled report and asks about the session log in scrollback', { skip: !canRunTuiTests() }, async t => {
    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        writes: [{ path: 'straddle-integration-plan.md', content: APPROVED_PLAN }],
        text: handoff('straddle-plan', 'unknown\\u001b]0;unsafe\\u0007'),
      },
    });
    const { code, stdout, stderr } = await runNamedCli(t, nextRepo(), ['plan', '--client', 'claude', '--mode', 'auto'], {
      FAKE_CLAUDE_STATE: claude.state,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    }, [
      [/Review your project/, '\r'],
      [/What do you want to build\?/, '\r'],
      [/How does your business use Straddle\?/, '\r'],
      [/Start Claude Code here\?/, '\r'],
      [/Open the session log\?/, 'n'],
    ]);
    assert.equal(code, 0, stderr + stripAnsi(stdout));
    const report = stdout.slice(stdout.lastIndexOf('\x1b[?1049l'));
    assert.match(report, /\x1b\[[\d;]+mStraddle Wizard report: plan program, completed/);
    assert.match(stripAnsi(report), /Step +│ File +│ Handoff +│ Progress[^]*your agent reported unknown;[^]*Open the session log\? *\(Y\/n\)/);
    assert.doesNotMatch(report, /unsafe|\x1b\]/);
  });

  test('direct audit prints severity and the full report in scrollback after the manual handoff', { skip: !canRunTuiTests() }, async t => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    writeFiles(repo, {
      'straddle-audit-report.md': [
        '# Straddle audit', '', 'Status: findings', '', '## Symptom', 'Dropped response', '', '## Findings',
        '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        '| 1 | Medium | pay.ts:4 | sdk | Drift | high | SDK spec | Retry |',
        '', '## Checked and dismissed', 'No mismatch', '', '## Recovery steps', '1. Update package.',
      ].join('\n')
    });
    const { code, stdout, stderr } = await runNamedCli(t, repo, ['audit', '--client', 'cursor', '--mode', 'manual'], {
      ...fake.env, STRADDLE_WIZARD_BUNDLE: SKILLS_SOURCE,
    }, [[/Review your project/, '\r'], [/I’m back: read the files/, '\x1b[B\r']]);
    assert.equal(code, 0, stderr + stripAnsi(stdout));
    const report = stripAnsi(stdout.slice(stdout.lastIndexOf('\x1b[?1049l')));
    assert.match(report, /1 open +Audit report \(straddle-audit-report\.md\)[^]*Open by severity\n +! Medium +1/);
    assert.match(report, /Dropped response[^]*pay\.ts:4[^]*Drift[^]*high[^]*SDK spec[^]*Retry[^]*No mismatch[^]*Update package/);
    assert.equal(report.match(/pay\.ts:4/g)?.length, 1);
    assert.doesNotMatch(report, /Remediate findings/);
  });

  test('a plain terminal renders the Audit report boxed; a pipe still prints none of it', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' };
    const auditReport = '# Straddle audit report\n\nStatus: findings\n\n## Findings\n\n| Finding | File | Confidence |\n| --- | --- | --- |\n| Webhook signature not verified | src/webhooks.ts:12 | high |\n';
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-audit-report.md': auditReport });
    // Continue, then "I'm back".
    const screen = await inTerminal((opts) => start('audit', opts), { repo, env, bundlePath: SKILLS_SOURCE, client: 'cursor', mode: 'manual', exclude: [] }, ['1', '1'], true);
    const piped = nextRepo();
    writeFiles(piped, { 'straddle-audit-report.md': auditReport });
    const pipe = await runWizard(['audit', '--client', 'cursor', '--mode', 'manual'], { cwd: piped, env, input: ['1', '1'] });

    assert.ok(screen.includes([
      'Audit report (straddle-audit-report.md)',
      '  Straddle audit report',
      '',
      '  Status: findings',
      '',
      '  Findings',
      '',
      '  ┌────────────────────────────────┬────────────────────┬────────────┐',
      '  │ Finding                        │ File               │ Confidence │',
      '  ├────────────────────────────────┼────────────────────┼────────────┤',
      '  │ Webhook signature not verified │ src/webhooks.ts:12 │ high       │',
      '  └────────────────────────────────┴────────────────────┴────────────┘',
    ].join('\n')), screen);
    assert.equal(pipe.code, 0, pipe.stdout + pipe.stderr);
    assert.ok(!pipe.stdout.includes('Audit report ('), pipe.stdout);
  });

  test('Go Live not ready: a terminal shows its report once, without repeating the gaps; a pipe lists the gaps as before', async () => {
    const goLive = `# Straddle Go Live review\n\nStatus: not ready (no Production webhook secret)\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\n\n## Blocking gaps\n\n| Gap | Fix |\n| --- | --- |\n| No Production webhook secret | Set STRADDLE_WEBHOOK_SECRET in Production |\n`;
    const sessions = { ...DEFAULT_SESSIONS, 'straddle-go-live': { ...DEFAULT_SESSIONS['straddle-go-live'], writes: [{ path: 'straddle-go-live-report.md', content: goLive }], text: handoff('straddle-go-live', 'not_ready') } };
    const claude = fakeClaude();
    claude.sessions(sessions);
    const repo = nextRepo();
    const env = { ...CONFIGURED, PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: repo, FAKE_CLAUDE_STATE: claude.state, STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' };
    const screen = await inTerminal((opts) => start('integration', opts), { repo, env, bundlePath: bundleWithoutReview(), client: undefined, mode: undefined, exclude: [] }, [...CHOOSE_CONTEXT, '1']);
    const piped = nextRepo();
    const pipeClaude = fakeClaude();
    pipeClaude.sessions(sessions);
    const pipe = await runWizard([], { cwd: piped, claude: pipeClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });

    assert.ok(screen.includes('Go Live report (straddle-go-live-report.md)'), screen);
    assert.equal(screen.split('No Production webhook secret').length - 1, 1, screen);
    assert.ok(!screen.includes('Go Live gaps'), screen);
    assert.match(pipe.stdout, /Go Live gaps \(straddle-go-live-report\.md\)\n  \| Gap \| Fix \|\n  \| --- \| --- \|\n  \| No Production webhook secret \| Set STRADDLE_WEBHOOK_SECRET in Production \|\n/);
    assert.ok(!pipe.stdout.includes('Go Live report ('), pipe.stdout);
  });

  test('Go Live gaps, fallback status and agent instructions print without terminal controls', async () => {
    const status = 'Status: not ready (missing \x1b[31msecret\x1b[0m)';
    for (const gaps of ['## Blocking gaps\n\n| Missing \x1b[32mkey\x1b[0m |', '']) {
      const claude = fakeClaude();
      claude.sessions({
        'straddle-go-live': {
          ...DEFAULT_SESSIONS['straddle-go-live'],
          writes: [{ path: 'straddle-go-live-report.md', content: `# Go Live\n\n${status}\n\n${gaps}\n` }],
          text: handoff('straddle-go-live', 'not_ready', ['- [ ] Check \x1b[35mkey\x1b[0m']),
        },
      });
      const { stdout } = await runWizard(['go-live', '--client', 'claude', '--mode', 'auto'], {
        cwd: nextRepo(), claude, env: CONFIGURED, input: ['1', '1'],
      });
      const expected = gaps ? '| Missing key |' : 'Status: not ready (missing secret)';
      assert.ok(stdout.includes(`Go Live gaps (straddle-go-live-report.md)\n  ${expected}\n`), stdout);
      assert.ok(stdout.includes('- [ ] Check key'), stdout);
      assert.doesNotMatch(stdout, /\x1b/);
    }
  });

  test('an old Go Live report does not replace the current agent sign-in action', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-go-live-report.md': '# Go Live\n\nStatus: not ready (missing webhook secret)\n' });
    const claude = fakeClaude();
    claude.sessions({
      'straddle-go-live': { steps: ['01-begin'], text: 'STRADDLE_ABORT {"skill":"straddle-go-live","reason":"Claude Code is not logged in"}' },
    });
    const env = {
      ...CONFIGURED, HOME: repo, PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: claude.state, STRADDLE_WIZARD_OFFLINE: '1',
    };
    const screen = await inTerminal(opts => start('go-live', opts), {
      repo, env, bundlePath: bundleWithoutReview(), client: 'claude', mode: 'auto', exclude: [], offerLog: false,
    }, ['1', '1']);
    assert.match(screen, /Go Live report \(straddle-go-live-report\.md\)/);
    assert.match(screen, /Action to unblock: .*claude auth login/);
    assert.doesNotMatch(screen, /Action to unblock: Resolve the blocking items/);
    assert.doesNotMatch(screen, /It never approves a plan or edits project files/);
  });

  test('straddleConfiguration trims whitespace keys, detects sk_live_ without storing it, and accepts IPv6 loopback [::1]', () => {
    const blank = straddleConfiguration({ STRADDLE_API_KEY: '   \t\n ', STRADDLE_ENVIRONMENT: 'sandbox' });
    assert.equal(blank.key, 'missing');
    assert.equal(blank.liveKey, false);
    assert.deepEqual(blank.errors, ['STRADDLE_API_KEY is not set']);

    const secret = 'sk_live_super_secret_value_999';
    const live = straddleConfiguration({ STRADDLE_API_KEY: `  ${secret}  `, STRADDLE_ENVIRONMENT: 'sandbox' });
    assert.equal(live.key, 'present');
    assert.equal(live.liveKey, true);
    assert.match(live.errors.join(' '), /live key/i);
    assert.ok(!JSON.stringify(live).includes(secret), 'key value must never appear in configuration state');

    const ipv6Port = straddleConfiguration({ STRADDLE_API_KEY: 'sk_test_1', STRADDLE_BASE_URL: 'http://[::1]:4010', STRADDLE_ENVIRONMENT: 'sandbox' });
    assert.equal(ipv6Port.liveKey, false);
    assert.deepEqual(ipv6Port.errors, []);
    assert.match(ipv6Port.environment, /offline synthetic target http:\/\/\[::1\]:4010/);

    const ipv6Bare = straddleConfiguration({ STRADDLE_API_KEY: 'sk_test_1', STRADDLE_BASE_URL: 'http://[::1]' });
    assert.deepEqual(ipv6Bare.errors, []);

    const ipv6BadHost = straddleConfiguration({ STRADDLE_API_KEY: 'sk_test_1', STRADDLE_BASE_URL: 'http://[::1].evil.com' });
    assert.match(ipv6BadHost.errors[0] ?? '', /not the Sandbox host/);
  });

  test('right after Welcome, Wizard shows a non-blocking notice for missing shell key (.env not read) or sk_live_ without printing the key', async () => {
    const missingRepo = nextRepo();
    const missing = await runWizard(['plan', '--client', 'claude'], { cwd: missingRepo, claude: fakeClaude(), env: { STRADDLE_API_KEY: '   ' }, input: ['1', '5'] });
    assert.equal(missing.code, 130, missing.stdout);
    const welcomeEnd = missing.stdout.indexOf('Ready?');
    const choicesStart = missing.stdout.indexOf('What do you want to build?');
    const betweenMissing = missing.stdout.slice(welcomeEnd, choicesStart);
    assert.match(betweenMissing, /STRADDLE_API_KEY is not set in this shell/);
    assert.match(betweenMissing, /\.env/);
    assert.match(betweenMissing, /straddle auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);

    const liveSecret = 'sk_live_never_echo_this_token_42';
    const liveRepo = nextRepo();
    const live = await runWizard(['plan', '--client', 'claude'], { cwd: liveRepo, claude: fakeClaude(), env: { STRADDLE_API_KEY: liveSecret, STRADDLE_ENVIRONMENT: 'sandbox' }, input: ['1', '5'] });
    assert.equal(live.code, 130, live.stdout);
    const betweenLive = live.stdout.slice(live.stdout.indexOf('Ready?'), live.stdout.indexOf('What do you want to build?'));
    assert.match(betweenLive, /sk_live_/);
    assert.match(betweenLive, /Sandbox key/);
    assert.match(betweenLive, /straddle auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);
    assert.ok(!live.stdout.includes(liveSecret) && !live.stderr.includes(liveSecret), 'live key value must never be printed');
  });

  test('a failed or signaled session over an existing valid contract file never reports completed', async () => {
    for (const [label, script, expectedCode, expectedState, expectedMatch] of [
      ['non-zero exit', { steps: ['01-begin'], exit: 7, text: '' }, 1, 'blocked', /exited with code 7 during Integrate/],
      ['signal', { steps: ['01-begin'], signal: 'SIGTERM', text: '' }, 130, 'aborted', /ended by signal SIGTERM during Integrate/],
      ['STRADDLE_ABORT', { steps: ['01-begin'], text: 'STRADDLE_ABORT {"skill":"straddle-integrate","reason":"developer cancelled"}' }, 130, 'aborted', /STRADDLE_ABORT for Integrate: developer cancelled/],
    ] as const) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN, 'straddle-integration-report.md': report('complete') });
      const claude = fakeClaude();
      claude.sessions({ 'straddle-integrate': script });

      const r = await runWizard(['integrate', '--client', 'claude'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1', '1'] });

      assert.equal(r.code, expectedCode, `${label}: ${r.stdout}`);
      assert.equal(readReceipt(repo).state, expectedState, label);
      assert.match(r.stdout, expectedMatch, label);
      assert.doesNotMatch(r.stdout, /integrate program, completed/, label);
    }
  });

  test('aborting Plan when STRADDLE_API_KEY is unset reports Plan abort rather than a configuration error', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-setup': { ...DEFAULT_SESSIONS['straddle-setup'], withoutKey: undefined },
      'straddle-plan': { steps: ['01-decisions'], text: 'STRADDLE_ABORT {"skill":"straddle-plan","reason":"stopped during discovery"}' },
    });

    const r = await runWizard([], { cwd: repo, claude, env: {}, input: [...CHOOSE_CONTEXT, '1'] });

    assert.equal(r.code, 130, r.stdout);
    assert.equal(readReceipt(repo).state, 'aborted');
    assert.match(readReceipt(repo).stateReason, /STRADDLE_ABORT for Plan: stopped during discovery/);
    assert.match(r.stdout, /Your agent reported STRADDLE_ABORT for Plan: stopped during discovery/);
  });

  test('wizard audit and wizard get-started finish completed in Cursor Auto and Manual modes', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };

    for (const mode of ['auto', 'manual'] as const) {
      const auditRepo = nextRepo();
      writeFiles(auditRepo, { 'straddle-audit-report.md': '# Straddle audit\n\nStatus: clean\n' });
      const audit = await runWizard(['audit', '--client', 'cursor', '--mode', mode], { cwd: auditRepo, env, input: ['1', '1'] });
      assert.equal(audit.code, 0, `audit ${mode}: ${audit.stdout}${audit.stderr}`);
      assert.equal(readReceipt(auditRepo).state, 'completed', `audit ${mode}`);
      assert.match(audit.stdout, /✓ Audit/, `audit ${mode}`);

      const getStartedRepo = nextRepo();
      const gs = await runWizard(['get-started', '--client', 'cursor', '--mode', mode], { cwd: getStartedRepo, env, input: [...CHOICES, '1'] });
      assert.equal(gs.code, 0, `get-started ${mode}: ${gs.stdout}${gs.stderr}`);
      assert.equal(readReceipt(getStartedRepo).state, 'completed', `get-started ${mode}`);
      assert.match(gs.stdout, /✓ Get Started/, `get-started ${mode}`);
      const status = await runWizard(['status', '--json'], { cwd: getStartedRepo, env });
      assert.equal(JSON.parse(status.stdout).run.progress, 'Get Started ✓');
      assert.equal(JSON.parse(status.stdout).run.paste, null);
      const resumed = await runWizard(['resume'], { cwd: getStartedRepo, env });
      assert.match(resumed.stdout, /nothing to resume/);
    }
  });

  test('Cursor aborts Get Started even when the process exits cleanly; resume ignores the previous abort', async () => {
    const cwd = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const bin = join(fake.env.PATH.split(':')[0]!, 'cursor-agent');
    const client = readFileSync(bin, 'utf8');
    const entry = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'STRADDLE_ABORT {"skill":"straddle-get-started","reason":"cancelled"}' }] } });
    writeFileSync(bin, client.replace("echo '{}'", `echo '${entry}'`));
    const stopped = await runWizard(['get-started', '--client', 'cursor', '--mode', 'auto'], { cwd, env: fake.env, input: [...CHOICES, '1'] });
    assert.equal(stopped.code, 130, stopped.stdout);
    assert.match(readReceipt(cwd).stateReason, /STRADDLE_ABORT for Get Started: cancelled/);
    writeFileSync(bin, client);
    const resumed = await runWizard(['resume'], { cwd, env: fake.env, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(readReceipt(cwd).state, 'completed');
  });

  test('cancelling Start fresh before choosing agent and mode leaves the prior receipt, events, and contract files intact for wizard resume', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({ ...DEFAULT_SESSIONS, 'straddle-integrate': { ...DEFAULT_SESSIONS['straddle-integrate'], stop: true } });

    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(first.code, 0, first.stdout);
    const receiptBefore = readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8');
    const eventsBefore = readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8');

    // Start fresh -> Continue -> choices -> Claude Code -> Cancel at Auto/Manual.
    const cancelled = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: ['2', ...CHOICES, '1', '3'] });
    assert.equal(cancelled.code, 130, cancelled.stdout);
    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8'), receiptBefore);
    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'events.jsonl'), 'utf8'), eventsBefore);
    assert.equal(readFileSync(join(repo, 'straddle-integration-plan.md'), 'utf8'), APPROVED_PLAN);
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard')).filter((f) => f.includes('receipt.json.')), []);

    // Prior run resumes cleanly at Test.
    claude.sessions(DEFAULT_SESSIONS);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.match(resumed.stdout, /Resume at Test/);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('resume never assigns a later session-start to a finished Manual handoff', async () => {
    const cwd = nextRepo();
    const first = await runWizard(['setup', '--client', 'claude', '--mode', 'manual'], { cwd, input: [...CHOICES, '2'] });
    assert.equal(first.code, 0, first.stdout);
    assert.ok(readReceipt(cwd).sessions[0]!.endedAt);
    writeFileSync(join(cwd, '.straddle-wizard', 'events.jsonl'), JSON.stringify({
      kind: 'session-start', at: new Date().toISOString(), session: 'other-session-id',
    }) + '\n');
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);
    const resumed = await runWizard(['resume', '--mode', 'auto'], { cwd, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(readReceipt(cwd).sessions[0]!.sessionId, null);
    assert.ok(!launches(claude)[0]!.includes('--resume'));
  });

  test('wizard resume recovers a crashed session ID persisted in events.jsonl and reopens the existing agent session', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({ ...DEFAULT_SESSIONS, 'straddle-integrate': { ...DEFAULT_SESSIONS['straddle-integrate'], stop: true } });

    // First run saves receipt + events.jsonl with a real session-start event.
    const first = await runWizard([], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(first.code, 0, first.stdout);
    const original = readReceipt(repo);
    const originalSessionId = original.sessions[0]!.sessionId!;
    assert.ok(originalSessionId);

    // Simulate a Wizard crash before saving sessionId or endedAt to receipt.json.
    const crashed = {
      ...original,
      wizardPid: 999_999_999,
      state: 'running',
      sessions: [{ ...original.sessions[0]!, sessionId: null, endedAt: null, exit: null }],
    };
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(crashed, null, 2));

    claude.sessions(DEFAULT_SESSIONS);
    const resumed = await runWizard(['resume'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout);
    const [, second] = launches(claude);
    assert.equal(second![second!.indexOf('--resume') + 1], originalSessionId);
    assert.equal(readReceipt(repo).sessions[0]!.sessionId, originalSessionId);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('cursorProjectSlug normalizes Unix and Windows path separators, drive colons, and dots', () => {
    assert.equal(cursorProjectSlug('/Users/dev/my.app'), 'Users-dev-my-app');
    assert.equal(cursorProjectSlug('C:\\Users\\dev\\my.app'), 'C--Users-dev-my-app');
    assert.equal(cursorProjectSlug('D:\\work\\.straddle\\app'), 'D--work--straddle-app');
  });

  test('--yes skips the bundle download prompt during guided runs', async () => {
    const repo = nextRepo();
    const cache = tempDir('cache');
    const claude = fakeClaude();
    claude.sessions(DEFAULT_SESSIONS);
    const server = await releaseServer([{ tag: 'v0.1.0' }]);
    const env = { ...CONFIGURED, ...RELEASES(cache, server) };

    // Choices + Claude + Auto + Start (no download confirmation prompt).
    const r = await runWizard(['setup', '--yes'], { cwd: repo, claude, env, input: [...CHOOSE_CONTEXT, '1'] });
    await server.close();

    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /Download the Straddle skills\?/);
    assert.match(r.stdout, /Verified straddle-plugin-0\.1\.0\.zip against the v0\.1\.0 SHA256SUMS\./);
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('wizard install repairs an already-installed plugin using updatePlan', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.setState({ installed: true });

    const r = await runWizard(['install', '--client', 'claude', '--yes'], { cwd: repo, claude });

    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /claude plugin uninstall straddle@straddle/);
    assert.match(r.stdout, /claude plugin install straddle@straddle/);
    assert.match(r.stdout, /matches the Wizard's bundle/);
  });

  test('wizard status merges CLI and environment --exclude without mutating receipt.json', async () => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });

    await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], { cwd: repo, env, input: [...CHOICES, '1'] });
    const before = readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8');

    const plain = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, env })).stdout);
    assert.equal(plain.run.progress, 'Setup ✓');

    const cliExcluded = JSON.parse((await runWizard(['status', '--json', '--exclude', 'straddle-setup.md'], { cwd: repo, env })).stdout);
    assert.doesNotMatch(cliExcluded.run.progress, /Setup ✓/);

    const envExcluded = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, env: { ...env, STRADDLE_WIZARD_EXCLUDE: 'straddle-setup.md' } })).stdout);
    assert.doesNotMatch(envExcluded.run.progress, /Setup ✓/);

    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8'), before);
  });

  test('empty --dir or --bundle and --json on interactive commands exit with code 2', async () => {
    const repo = nextRepo();
    const cases: Array<[string[], RegExp]> = [
      [['--dir', ''], /--dir requires a non-empty path/],
      [['--dir', '   '], /--dir requires a non-empty path/],
      [['--bundle', ''], /--bundle requires a non-empty path/],
      [['--json'], /--json/],
      [['plan', '--json'], /--json/],
      [['resume', '--json'], /--json/],
      [['install', '--client', 'claude', '--json'], /--json/],
    ];
    for (const [args, expected] of cases) {
      const r = await runWizard(args, { cwd: repo });
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, expected, args.join(' '));
    }
  });

  test('browsing detected clients and taking a portable handoff never installs a plugin or starts an agent', async () => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };
    const localPlugin = join(env.HOME, '.cursor', 'plugins', 'local', 'straddle', '.cursor-plugin');
    mkdirSync(localPlugin, { recursive: true });
    writeFileSync(join(localPlugin, 'plugin.json'), JSON.stringify({ name: 'straddle' }));

    const r = await runWizard(['setup'], { cwd: repo, env, input: [...CHOICES, '5', '/cursor', '1', '0', '0', '4', '2'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Cursor.*Can start here/);
    assert.match(r.stdout, /Codex.*Needs setup/);
    assert.equal(readReceipt(repo).client, null);
    const calls = fake.calls();
    assert.ok(!calls.some(line => /--workspace|--settings|plugin install/.test(line)));
    assert.ok(
      calls.every(line => /^(claude|codex|cursor-agent) (--version|auth status( --json)?|login status|plugin list( --json)?|status --format json)$/.test(line)),
      calls.join('\n'),
    );
    assert.equal(calls.filter((c) => c === 'claude --version').length, 2, calls.join('\n'));
    assert.equal(calls.filter((c) => c === 'codex --version').length, 2, calls.join('\n'));
    assert.equal(calls.filter((c) => c === 'cursor-agent --version').length, 2, calls.join('\n'));
  });

  test('Ctrl-C at Finish here preserves the ready receipt', async () => {
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);
    const env = {
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: repo,
      NO_COLOR: '1',
      STRADDLE_WIZARD_BUNDLE: bundleWithoutReview(),
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      FAKE_CLAUDE_STATE: claude.state,
      ...CONFIGURED,
    };
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts')], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    const prompted = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('Finish here (skip Go Live)')) prompted.resolve();
    });
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { prompted.resolve(); closed.resolve(code); });
    child.stdin.write([...CHOOSE_CONTEXT, '1'].join('\n') + '\n');
    await prompted.promise;
    child.kill('SIGINT');
    assert.equal(await closed.promise, 0, stdout);
    const receipt = readReceipt(repo);
    assert.equal(receipt.state, 'ready');
    assert.equal(receipt.stateReason, 'next: Go Live');
  });

  test('a second Ctrl-C force-exits a stalled payment reviewer that ignores SIGTERM', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    // First run through Test using standard fakeClaude, then resume at Go Live with a stalled reviewer wrapper.
    const claude = fakeClaude();
    claude.sessions(STOP_AFTER_TEST);
    const first = await runWizard([], { cwd: repo, claude, env: WITH_REVIEW, input: [...CHOOSE_CONTEXT, '1', '1'] });
    assert.equal(first.code, 0, first.stdout);

    const stubBin = tempDir('stalled-claude');
    const marker = `zqstalled${process.pid}`;
    writeFileSync(join(stubBin, 'claude'), [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "2.1.283 (Claude Code)"; exit 0;;',
      '  auth) echo \'{"loggedIn":true}\'; exit 0;;',
      '  plugin) echo "[]"; exit 0;;',
      'esac',
      `exec node -e "process.on('SIGTERM', () => {}); process.stdin.resume(); console.log('stalled reviewer started');" -- "${marker}"`,
    ].join('\n'));
    chmodSync(join(stubBin, 'claude'), 0o755);

    const env = {
      PATH: [stubBin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: repo,
      NO_COLOR: '1',
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      ...WITH_REVIEW,
    };
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'resume'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    const started = Promise.withResolvers<void>();
    const warned = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('stalled reviewer started')) started.resolve();
      if (stdout.includes('Press Ctrl-C again to force exit')) warned.resolve();
    });
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { started.resolve(); warned.resolve(); closed.resolve(code); });
    child.stdin.write('1\n1\n');
    await started.promise;
    child.kill('SIGINT');
    await warned.promise;
    child.kill('SIGINT');
    assert.equal(await closed.promise, 130, stdout);
    assert.match(stdout, /Forced exit of the payment review/);
    assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0, 'stalled reviewer process still alive');
  });

  test('in a terminal the end-of-run report renders straddle-payment-review.md', async () => {
    const repo = realpathSync(nextRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions(REVIEWED);
    const env = {
      ...WITH_REVIEW,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: repo,
      FAKE_CLAUDE_STATE: claude.state,
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
    };
    const screen = await inTerminal((opts) => start('integration', opts), { repo, env, bundlePath: SKILLS_SOURCE, client: undefined, mode: undefined, exclude: [], offerLog: false }, [...CHOOSE_CONTEXT, '1', '1', '1']);

    assert.ok(screen.includes('Payment review report (straddle-payment-review.md)'), screen);
    assert.ok(screen.includes('Straddle payment review'), screen);
    assert.ok(screen.includes('Session files reviewed: 2'), screen);
  });

  test('asset-download failure falls back to an intact cached release without falsely calling it the newest', async () => {
    const cache = tempDir('cache');
    const initial = await releaseServer([{ tag: 'v0.1.1' }]);
    const seed = await runWizard(['skill', 'list', '--yes'], { cwd: nextRepo(), env: RELEASES(cache, initial) });
    await initial.close();
    assert.equal(seed.code, 0, seed.stdout);

    // Server lists v0.1.2, but serving its zip asset fails with HTTP 500.
    let base = '';
    const broken = createServer((req, res) => {
      if ((req.url ?? '').startsWith('/releases')) {
        const list = [{
          tag_name: 'v0.1.2',
          draft: false,
          prerelease: false,
          html_url: `${base}/v0.1.2`,
          body: '',
          assets: ['straddle-plugin-0.1.2.zip', 'SHA256SUMS'].map((name) => ({ name, browser_download_url: `${base}/v0.1.2/${name}` })),
        }];
        res.writeHead(200).end(JSON.stringify(list));
        return;
      }
      res.writeHead(500).end('asset server unavailable');
    });
    const listening = Promise.withResolvers<void>();
    broken.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    base = `http://127.0.0.1:${(broken.address() as AddressInfo).port}`;
    const r = await runWizard(['skill', 'list', '--yes'], {
      cwd: nextRepo(),
      env: { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: cache, STRADDLE_WIZARD_RELEASES: `${base}/releases` },
    });
    const closed = Promise.withResolvers<void>();
    broken.close(() => closed.resolve());
    await closed.promise;
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Downloading plugin release v0\.1\.2 failed.*Using the plugin release v0\.1\.1/);
    assert.match(r.stdout, /Skills in the plugin release v0\.1\.1/);
  });

  test('wizard remove explains an invalid explicit bundle instead of suggesting --bundle again', async () => {
    const repo = nextRepo();
    const missing = join(repo, 'missing-bundle');
    for (const args of [[], ['--bundle', missing]]) {
      const result = await runWizard(['remove', '--client', 'claude', '--yes', ...args], {
        cwd: repo,
        env: { STRADDLE_WIZARD_BUNDLE: args.length ? SKILLS_SOURCE : missing },
      });
      assert.equal(result.code, 1, result.stderr);
      assert.ok(result.stdout.includes(`${missing} is not a Straddle skills bundle (no plugin.json)`), result.stdout);
      assert.doesNotMatch(result.stdout, /Pass `--bundle/);
    }
  });

  test('wizard remove preserves foreign or unverified marketplaces and prints manual removal steps', async () => {
    const repo = nextRepo();
    const foreignDir = tempDir('foreign-straddle');
    const claude = fakeClaude();
    claude.setState({ marketplace: foreignDir, installed: true });

    const foreign = await runWizard(['remove', '--client', 'claude', '--yes'], { cwd: repo, claude });
    assert.equal(foreign.code, 1, foreign.stdout + foreign.stderr);
    assert.ok(foreign.stdout.includes(foreignDir), foreign.stdout);
    assert.match(foreign.stdout, /claude plugin uninstall straddle@straddle/);
    assert.match(foreign.stdout, /claude plugin marketplace remove straddle/);
    assert.match(foreign.stdout, /I didn't change anything/);
    const stateAfterForeign = JSON.parse(readFileSync(join(claude.state, 'state.json'), 'utf8'));
    assert.equal(stateAfterForeign.marketplace, foreignDir);
    assert.equal(stateAfterForeign.installed, true);
    assert.equal(claude.calls().some((line) => line.includes('"uninstall"') || line.includes('"remove"')), false);

    // Without a verified bundle on disk, Wizard refuses to remove an existing "straddle" marketplace automatically.
    const unverifiedClaude = fakeClaude();
    unverifiedClaude.setState({ marketplace: bundleWithoutReview(), installed: true });
    const emptyCache = tempDir('empty-cache');
    const unverified = await runWizard(['remove', '--client', 'claude', '--yes'], {
      cwd: nextRepo(),
      claude: unverifiedClaude,
      env: { STRADDLE_WIZARD_BUNDLE: '', XDG_CACHE_HOME: emptyCache },
    });
    assert.equal(unverified.code, 1, unverified.stdout + unverified.stderr);
    assert.match(unverified.stdout, /no verified Wizard bundle/);
    assert.match(unverified.stdout, /--bundle <path>/);
    assert.match(unverified.stdout, /claude plugin marketplace remove straddle/);
    assert.equal(unverifiedClaude.calls().some((line) => line.includes('"uninstall"') || line.includes('"remove"')), false);
  });

  test('wizard mcp remove deletes only Straddle-owned MCP entries and preserves custom or unreadable configs', async () => {
    // Mixed state: straddle-api points to Straddle, straddle-docs points to a custom server.
    const mixedRepo = nextRepo();
    const mixedClaude = fakeClaude();
    writeFileSync(join(mixedRepo, '.claude.json'), JSON.stringify({
      mcpServers: {
        'straddle-api': { type: 'http', url: API_MCP_URL },
        'straddle-docs': { type: 'http', url: 'https://custom-docs.example.test/docs' },
        unrelated: { type: 'http', url: 'https://unrelated.example.test/mcp' },
      },
    }, null, 2));
    const mixed = await runWizard(['mcp', 'remove', '--client', 'claude', '--yes'], { cwd: mixedRepo, claude: mixedClaude });
    assert.equal(mixed.code, 0, mixed.stdout + mixed.stderr);
    assert.match(mixed.stdout, /ok\s+claude mcp remove -s user straddle-api/);
    assert.doesNotMatch(mixed.stdout, /ok\s+claude mcp remove -s user straddle-docs/);
    assert.match(mixed.stdout, /straddle-docs points to https:\/\/custom-docs\.example\.test\/docs/);
    assert.match(mixed.stdout, /claude mcp remove -s user straddle-docs/);
    const mixedAfter = JSON.parse(readFileSync(join(mixedRepo, '.claude.json'), 'utf8'));
    assert.equal('straddle-api' in mixedAfter.mcpServers, false);
    assert.deepEqual(mixedAfter.mcpServers['straddle-docs'], { type: 'http', url: 'https://custom-docs.example.test/docs' });
    assert.deepEqual(mixedAfter.mcpServers.unrelated, { type: 'http', url: 'https://unrelated.example.test/mcp' });

    // Foreign spoofed URL: nothing removed, exits 1 with manual instructions.
    const foreignRepo = nextRepo();
    const foreignClaude = fakeClaude();
    writeFileSync(join(foreignRepo, '.claude.json'), JSON.stringify({
      mcpServers: { 'straddle-api': { type: 'http', url: 'https://mcp.straddle.com.evil.test/mcp' } },
    }, null, 2));
    const foreign = await runWizard(['mcp', 'remove', '--client', 'claude', '--yes'], { cwd: foreignRepo, claude: foreignClaude });
    assert.equal(foreign.code, 1, foreign.stdout + foreign.stderr);
    assert.match(foreign.stdout, /https:\/\/mcp\.straddle\.com\.evil\.test\/mcp/);
    assert.match(foreign.stdout, /claude mcp remove -s user straddle-api/);
    assert.equal(foreignClaude.calls().some((line) => line.includes('"remove"')), false);
    const foreignAfter = JSON.parse(readFileSync(join(foreignRepo, '.claude.json'), 'utf8'));
    assert.equal(foreignAfter.mcpServers['straddle-api'].url, 'https://mcp.straddle.com.evil.test/mcp');

    // Corrupt .claude.json: fails closed, removes nothing.
    const corruptRepo = nextRepo();
    const corruptClaude = fakeClaude();
    writeFileSync(join(corruptRepo, '.claude.json'), '{not-valid-json');
    const corrupt = await runWizard(['mcp', 'remove', '--client', 'claude', '--yes'], { cwd: corruptRepo, claude: corruptClaude });
    assert.equal(corrupt.code, 1, corrupt.stdout + corrupt.stderr);
    assert.match(corrupt.stdout, /couldn't inspect Claude Code's configured MCP servers/);
    assert.equal(corruptClaude.calls().some((line) => line.includes('"remove"')), false);
  });

  test('Codex CLI remove and mcp remove verify marketplace and MCP ownership end to end', async () => {
    const foreignDir = tempDir('codex-foreign-market');
    const dir = tempDir('fake-codex-bin');
    const logPath = join(dir, 'calls.log');
    const mcpJson = JSON.stringify([
      { name: 'straddle-api', transport: { type: 'streamable_http', url: API_MCP_URL } },
      { name: 'straddle-docs', transport: { type: 'streamable_http', url: 'https://custom.codex.example/docs' } },
    ]);
    const marketJson = JSON.stringify({ marketplaces: [{ name: 'straddle', root: foreignDir }] });
    const pluginJson = JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: '0.1.0' }] });
    writeFileSync(join(dir, 'codex'), `#!/bin/sh
echo "$*" >> '${logPath}'
case "$*" in
--version) echo 'codex-cli 0.156.1' ;;
"login status") echo 'Logged in' ;;
"plugin list --json") printf '%s\\n' '${pluginJson}' ;;
"plugin marketplace list --json") printf '%s\\n' '${marketJson}' ;;
"mcp list --json") printf '%s\\n' '${mcpJson}' ;;
"mcp remove straddle-api") echo 'Removed straddle-api' ;;
*) echo "unexpected: $*" >&2; exit 1 ;;
esac
`);
    chmodSync(join(dir, 'codex'), 0o755);
    const env = {
      HOME: dir,
      CODEX_HOME: join(dir, '.codex'),
      PATH: [dir, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    };
    const repo = nextRepo();

    const remove = await runWizard(['remove', '--client', 'codex', '--yes'], { cwd: repo, env });
    assert.equal(remove.code, 1, remove.stdout + remove.stderr);
    assert.ok(remove.stdout.includes(foreignDir), remove.stdout);
    assert.match(remove.stdout, /codex plugin remove straddle@straddle/);
    assert.match(remove.stdout, /codex plugin marketplace remove straddle/);

    const mcpRemove = await runWizard(['mcp', 'remove', '--client', 'codex', '--yes'], { cwd: repo, env });
    assert.equal(mcpRemove.code, 0, mcpRemove.stdout + mcpRemove.stderr);
    assert.match(mcpRemove.stdout, /ok\s+codex mcp remove straddle-api/);
    assert.match(mcpRemove.stdout, /straddle-docs points to https:\/\/custom\.codex\.example\/docs/);
    assert.match(mcpRemove.stdout, /codex mcp remove straddle-docs/);

    const calls = readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(calls.includes('mcp remove straddle-api'), true);
    assert.equal(calls.includes('mcp remove straddle-docs'), false);
    assert.equal(calls.includes('plugin remove straddle@straddle'), false);
    assert.equal(calls.includes('plugin marketplace remove straddle'), false);
  });

  test('detected providers route to a provider-aware migration choice on the start screen and pass guides and integration points to the agent across all five providers', async () => {
    const cases: Array<{
      slug: string;
      label: string;
      files: Record<string, string>;
      expectedFile: string;
      expectedPackage: string;
      expectedManifest: string;
    }> = [
        {
          slug: 'stripe',
          label: 'Stripe',
          files: {
            'package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }),
            'src/checkout.ts': "import Stripe from 'stripe';\nawait stripe.paymentIntents.create({ payment_method_types: ['us_bank_account'] });\n",
          },
          expectedFile: 'src/checkout.ts',
          expectedPackage: 'stripe',
          expectedManifest: 'package.json',
        },
        {
          slug: 'plaid',
          label: 'Plaid',
          files: {
            'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '29.0.0' }, devDependencies: { typescript: '5.6.0' } }),
            'src/transfer.ts': 'await plaid.transferCreate({ access_token, account_id, authorization_id });\n',
          },
          expectedFile: 'src/transfer.ts',
          expectedPackage: 'plaid',
          expectedManifest: 'package.json',
        },
        {
          slug: 'dwolla',
          label: 'Dwolla',
          files: {
            'package.json': JSON.stringify({ dependencies: { next: '15.0.0', 'dwolla-v2': '3.4.0' }, devDependencies: { typescript: '5.6.0' } }),
            'src/dwolla.ts': "import dwolla from 'dwolla-v2';\nconst url = 'https://api-sandbox.dwolla.com/funding-sources';\n",
          },
          expectedFile: 'src/dwolla.ts',
          expectedPackage: 'dwolla-v2',
          expectedManifest: 'package.json',
        },
        {
          slug: 'modern-treasury',
          label: 'Modern Treasury',
          files: {
            'package.json': JSON.stringify({ dependencies: { next: '15.0.0', 'modern-treasury': '2.0.0' }, devDependencies: { typescript: '5.6.0' } }),
            'src/mt.ts': "import ModernTreasury from 'modern-treasury';\nawait mt.paymentOrders.create({ originating_account_id: 'a' });\n",
          },
          expectedFile: 'src/mt.ts',
          expectedPackage: 'modern-treasury',
          expectedManifest: 'package.json',
        },
        {
          slug: 'moov',
          label: 'Moov',
          files: {
            'package.json': JSON.stringify({ dependencies: { next: '15.0.0', '@moovio/sdk': '1.0.0' }, devDependencies: { typescript: '5.6.0' } }),
            'src/moov.ts': "import { Moov } from '@moovio/sdk';\nconst rail = 'ach-debit-collect';\n",
          },
          expectedFile: 'src/moov.ts',
          expectedPackage: '@moovio/sdk',
          expectedManifest: 'package.json',
        },
      ];

    for (const c of cases) {
      const repo = nextRepo();
      writeFiles(repo, c.files);
      const claude = fakeClaude();

      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '1'] });

      assert.ok(r.stdout.includes(`Provider code`), `${c.slug}: Provider code row`);
      assert.ok(r.stdout.includes(`${c.label} (${c.expectedManifest}; integration points: ${c.expectedFile})`), `${c.slug}: provider evidence in welcome`);
      assert.ok(r.stdout.includes(`1) Migrate from ${c.label}`), `${c.slug}: migration choice default`);
      assert.ok(r.stdout.includes('2) Greenfield Straddle integration'), `${c.slug}: greenfield choice`);
      assert.ok(r.stdout.includes('searched your source files locally'), `${c.slug}: local source search privacy note`);
      assert.match(r.stdout, /Your session in Claude Code: Setup → Plan → Migrate → Integrate → Test → Go Live/);

      const receipt = readReceipt(repo);
      assert.deepEqual(receipt.context.providers, [c.slug]);
      assert.deepEqual(receipt.context.providerDetails, [{
        name: c.slug,
        manifests: [c.expectedManifest],
        packages: [c.expectedPackage],
        files: [c.expectedFile],
      }]);

      const prompt = launches(claude)[0]!.at(-1)!;
      assert.ok(prompt.includes(`${c.label} (references/providers/${c.slug}.md; packages: ${c.expectedPackage}; manifests: ${c.expectedManifest}; integration points: ${c.expectedFile})`), `${c.slug}: prompt missing provider migration context:\n${prompt}`);
      assert.ok(prompt.includes('straddle-migration-plan.md'), `${c.slug}: prompt mentions migration plan`);
    }
  });

  test('wizard migrate detects zero-SDK CSG Forte alongside co-installed Plaid Link and hands csg-forte.md context to the agent', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '30.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/forte.ts': "const url = 'https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions';\n",
      'src/plaid.ts': 'await plaid.linkTokenCreate({ products: ["auth"] });\nawait plaid.itemPublicTokenExchange({ public_token });\n',
    });
    const claude = fakeClaude();

    const r = await runWizard(['migrate', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '1'] });

    assert.ok(r.stdout.includes('CSG Forte (integration points: src/forte.ts)'), r.stdout);
    assert.ok(r.stdout.includes('Plaid Link found'), r.stdout);

    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.context.providers, ['csg-forte']);
    assert.deepEqual(receipt.context.bankLink, { source: 'plaid', processorTokens: false });

    const prompt = launches(claude)[0]!.at(-1)!;
    assert.ok(prompt.includes('CSG Forte (references/providers/csg-forte.md; integration points: src/forte.ts)'), prompt);
    assert.ok(prompt.includes('Bank connection already in the repo: Plaid Link'), prompt);
    assert.ok(prompt.includes('straddle-migration-plan.md'), prompt);
  });

  test('legacy receipt without saved providers does not inject source-only CSG Forte into an existing run on status', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/forte.ts': "const url = 'https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions';\n",
    });
    const claude = fakeClaude();
    await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '2'] });
    // Simulate a legacy receipt created before Wizard persisted `providers` or source-detected CSG Forte.
    const saved = readReceipt(repo);
    delete saved.context.providers;
    delete saved.context.providerDetails;
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(saved, null, 2));

    const status = await runWizard(['status'], { cwd: repo, claude, env: CONFIGURED });
    assert.doesNotMatch(status.stdout, /\bMigrate\b/, status.stdout);
  });

  test('coexisting Plaid Link and Quiltt Connector persist in bankLinks and both reach the agent prompt alongside CSG Forte', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '^30.0.0', '@quiltt/client': '^2.4.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/forte.ts': "const url = 'https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions';\n",
      'src/plaid.ts': "await plaid.linkTokenCreate({ products: ['auth'] });\n",
      'src/quiltt.ts': "await fetch('https://api.quiltt.io/v1/accounts/acc_1/processor_tokens', { method: 'POST' });\n",
    });
    const claude = fakeClaude();
    const r = await runWizard(['migrate', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOICES, '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.context.providers, ['csg-forte']);
    assert.deepEqual(receipt.context.bankLink, { source: 'quiltt', processorTokens: true });
    assert.deepEqual(receipt.context.bankLinks, [
      { source: 'quiltt', processorTokens: true },
      { source: 'plaid', processorTokens: false },
    ]);
    const prompt = launches(claude)[0]!.at(-1)!;
    assert.ok(prompt.includes('Bank connections already in the repo: Quiltt Connector with processor tokens and Plaid Link (detected; a Plan decision, not part of a migration).'), prompt);

    // Legacy integration-program receipt without saved providers preserves manifest-declared Plaid even when Quiltt wins primary bankLink.
    const integrationRepo = nextRepo();
    writeFiles(integrationRepo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', plaid: '^30.0.0', '@quiltt/client': '^2.4.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/plaid.ts': "await plaid.linkTokenCreate({ products: ['auth'] });\n",
      'src/quiltt.ts': "await fetch('https://api.quiltt.io/v1/accounts/acc_1/processor_tokens', { method: 'POST' });\n",
    });
    const claudeInt = fakeClaude();
    await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: integrationRepo, claude: claudeInt, env: CONFIGURED, input: [...CHOICES, '1'] });
    const intReceipt = readReceipt(integrationRepo);
    assert.equal(intReceipt.program, 'integration');
    delete intReceipt.context.providers;
    delete intReceipt.context.providerDetails;
    delete intReceipt.context.bankLinks;
    writeFileSync(join(integrationRepo, '.straddle-wizard', 'receipt.json'), JSON.stringify(intReceipt, null, 2));
    const statusWithManifestPlaid = await runWizard(['status'], { cwd: integrationRepo, claude: claudeInt, env: CONFIGURED });
    assert.match(statusWithManifestPlaid.stdout, /\bMigrate\b/, statusWithManifestPlaid.stdout);

    // Conversely, source-only direct-HTTP Plaid (no manifest dependency) must NOT inject Migrate into a legacy integration receipt.
    const httpPlaidRepo = nextRepo();
    writeFiles(httpPlaidRepo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/plaidHttp.ts': "await fetch('https://sandbox.plaid.com/link/token/create', { method: 'POST' });\n",
    });
    const claudeHttp = fakeClaude();
    await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: httpPlaidRepo, claude: claudeHttp, env: CONFIGURED, input: [...CHOICES, '1'] });
    const httpReceipt = readReceipt(httpPlaidRepo);
    delete httpReceipt.context.providers;
    delete httpReceipt.context.providerDetails;
    delete httpReceipt.context.bankLinks;
    writeFileSync(join(httpPlaidRepo, '.straddle-wizard', 'receipt.json'), JSON.stringify(httpReceipt, null, 2));
    const statusHttpOnly = await runWizard(['status'], { cwd: httpPlaidRepo, claude: claudeHttp, env: CONFIGURED });
    assert.doesNotMatch(statusHttpOnly.stdout, /\bMigrate\b/, statusHttpOnly.stdout);

    // Duplicate bankLinks sources in a saved receipt are rejected cleanly as invalid bank links.
    const dupReceipt = readReceipt(repo);
    dupReceipt.context.bankLinks = [
      { source: 'plaid', processorTokens: false },
      { source: 'plaid', processorTokens: true },
    ];
    writeFileSync(join(repo, '.straddle-wizard', 'receipt.json'), JSON.stringify(dupReceipt, null, 2));
    const dupStatus = await runWizard(['status'], { cwd: repo, claude, env: CONFIGURED });
    assert.match(dupStatus.stdout + dupStatus.stderr, /invalid bank links/);
  });

  test('Welcome names every searched provider even when Plaid Link is not a migration', async () => {
    for (const alsoMoov of [false, true]) {
      const repo = nextRepo();
      writeFiles(repo, {
        'package.json': JSON.stringify({ dependencies: { plaid: '29', stripe: '17', ...(alsoMoov ? { '@moovio/sdk': '1' } : {}) } }),
        'src/bank.ts': 'await plaid.linkTokenCreate(request);',
      });
      const { stdout } = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['5'] });
      const declarations = stdout.split('\n').find((line) => line.includes('searched your source files'))?.split(' declared')[0] ?? '';
      assert.match(declarations, /\bStripe\b/);
      assert.match(declarations, /\bPlaid\b/);
      if (alsoMoov) assert.match(declarations, /\bMoov\b/);
      assert.ok(stdout.includes(`1) Migrate from ${alsoMoov ? 'Moov and Stripe' : 'Stripe'}`));
    }
  });

  test('choosing greenfield on a provider repo skips Migrate, persists empty providers while preserving bankLink, and stays greenfield on status and resume', async () => {
    const repo = nextRepo();
    writeFiles(repo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0', plaid: '29.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/payments.ts': "import Stripe from 'stripe';\nawait stripe.paymentIntents.create({ payment_method_types: ['us_bank_account'] });\n",
      'src/plaid.ts': 'await plaid.linkTokenCreate({ products: ["auth"] });\nawait plaid.transferCreate({ access_token, account_id, authorization_id });\n',
    });
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const configuredEnv = { ...fake.env, ...CONFIGURED };
    // Option 2 picks Greenfield Straddle integration; next 2 answers are upfront choices (SDK auto-detected); '2' stops at Manual handoff.
    const startRun = await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: repo, env: configuredEnv, input: ['2', '1', '1', '2'] });

    assert.ok(startRun.stdout.includes('1) Migrate from Plaid and Stripe'));
    assert.ok(startRun.stdout.includes('2) Greenfield Straddle integration'));
    assert.match(startRun.stdout, /Your session in Codex: Setup → Plan → Integrate → Test → Go Live/);
    assert.match(startRun.stdout, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test → straddle-go-live\./);
    assert.doesNotMatch(startRun.stdout, /Detected payment provider migration context:/);
    assert.ok(startRun.stdout.includes('Bank connection already in the repo: Plaid Link'));

    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.context.providers, []);
    assert.deepEqual(receipt.context.providerDetails, []);
    assert.deepEqual(receipt.context.bankLink, { source: 'plaid', processorTokens: false });

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: repo, env: configuredEnv })).stdout);
    assert.doesNotMatch(status.run.progress, /Migrate/);
    assert.doesNotMatch(status.run.paste, /straddle-migrate/);
    assert.doesNotMatch(status.run.paste, /Detected payment provider migration context:/);

    const resumed = await runWizard(['resume'], { cwd: repo, env: configuredEnv, input: ['1', '2'] });
    assert.match(resumed.stdout, /Straddle Wizard program: straddle-setup → straddle-plan → straddle-integrate → straddle-test → straddle-go-live\./);
    assert.doesNotMatch(resumed.stdout, /Detected payment provider migration context:/);
  });

  test('migration context persists across Manual, status, resume, legacy receipts, and explicit migrate commands, while no-provider repos keep the exact Welcome screen', async () => {
    // 1. No-provider repo keeps the exact Welcome screen and Ready? menu unchanged.
    const cleanRepo = nextRepo();
    const cleanRun = await runWizard([], { cwd: cleanRepo, claude: fakeClaude(), input: ['5'] });
    assert.match(cleanRun.stdout, /Provider code\s+none to migrate from/);
    assert.match(cleanRun.stdout, /https:\/\/docs\.straddle\.com\/webhooks\/overview\/101/);
    assert.ok(cleanRun.stdout.includes('1) Continue'));
    assert.ok(cleanRun.stdout.includes('2) Change detected context'));
    assert.ok(cleanRun.stdout.includes('3) Privacy and data'));
    assert.ok(cleanRun.stdout.includes('4) Advanced: payment updates'));
    assert.ok(cleanRun.stdout.includes('5) Cancel'));
    assert.doesNotMatch(cleanRun.stdout, /Migrate from|Greenfield Straddle integration|searched your source files/);

    // 2. Manual + status + resume preserve providerDetails context, and legacy receipts without providerDetails degrade cleanly.
    const manualRepo = nextRepo();
    writeFiles(manualRepo, {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'src/billing.ts': "import Stripe from 'stripe';\nstripe.webhooks.constructEvent(body, sig, secret);\n",
    });
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const manualRun = await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: manualRepo, env: fake.env, input: [...CHOICES, '2'] });
    const expectedContext = 'Stripe (references/providers/stripe.md; packages: stripe; manifests: package.json; integration points: src/billing.ts)';
    assert.ok(manualRun.stdout.includes(expectedContext), manualRun.stdout);

    const status = JSON.parse((await runWizard(['status', '--json'], { cwd: manualRepo, env: fake.env })).stdout);
    assert.ok(status.run.paste.includes(expectedContext), status.run.paste);

    const resumed = await runWizard(['resume'], { cwd: manualRepo, env: fake.env, input: ['1', '2'] });
    assert.ok(resumed.stdout.includes(expectedContext), resumed.stdout);

    // Strip providerDetails to simulate a legacy receipt with providers only.
    const saved = readReceipt(manualRepo) as unknown as { context: Record<string, unknown> };
    delete saved.context.providerDetails;
    writeFileSync(join(manualRepo, '.straddle-wizard', 'receipt.json'), JSON.stringify(saved));
    const legacyStatus = JSON.parse((await runWizard(['status', '--json'], { cwd: manualRepo, env: fake.env })).stdout);
    assert.ok(legacyStatus.run.paste.includes('Stripe (references/providers/stripe.md; no integration points pre-identified in source, run a full inventory)'), legacyStatus.run.paste);

    // 3. Explicit `wizard migrate` and `wizard skill run straddle-migrate` keep Continue and pass provider context.
    for (const args of [['migrate', '--client', 'claude', '--mode', 'auto'], ['skill', 'run', 'straddle-migrate', '--client', 'claude', '--mode', 'auto']] as const) {
      const migrateRepo = nextRepo();
      writeFiles(migrateRepo, {
        'package.json': JSON.stringify({ dependencies: { next: '15.0.0', dwolla: '3.0.0' }, devDependencies: { typescript: '5.6.0' } }),
        'src/ach.ts': "const endpoint = 'https://api.dwolla.com/funding-sources';\n",
      });
      const claude = fakeClaude();
      const input = args[0] === 'migrate' ? [...CHOICES, '1'] : ['1', '1'];
      const r = await runWizard([...args], { cwd: migrateRepo, claude, env: CONFIGURED, input });
      assert.ok(r.stdout.includes('1) Continue'), args.join(' '));
      assert.doesNotMatch(r.stdout, /Greenfield Straddle integration/, args.join(' '));
      const prompt = launches(claude)[0]!.at(-1)!;
      assert.ok(prompt.includes('Dwolla (references/providers/dwolla.md; packages: dwolla; manifests: package.json; integration points: src/ach.ts)'), `${args.join(' ')}:\n${prompt}`);
    }
  });

  function multiAppMonorepo(label = 'monorepo'): string {
    const repo = tempDir(label);
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'services/*', 'packages/*'] }),
      'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }),
      'apps/web/tsconfig.json': '{}',
      'apps/web/src/billing.ts': "import Stripe from 'stripe';\nawait stripe.paymentIntents.create({ payment_method_types: ['us_bank_account'] });\n",
      'services/api/pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115"]\n',
      'services/api/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
      'packages/sdk/go.mod': 'module acme/sdk\n',
    });
    return repo;
  }

  test('monorepo root with 2+ apps shows a numbered workspace picker and scopes discovery, receipt, events, agent cwd, and reports to the chosen app', async () => {
    const repo = multiAppMonorepo('picker-scope');
    const claude = fakeClaude();
    claude.setState({ installed: true });
    claude.sessions(DEFAULT_SESSIONS);

    // Pick 1 (apps/web) at the workspace picker, then Continue + choices + Claude Code + Auto + Start.
    const r = await runWizard(['setup'], { cwd: repo, claude, env: CONFIGURED, input: ['1', ...CHOOSE_CONTEXT, '1'] });

    assert.equal(r.code, 0, r.stdout + r.stderr);
    const pickerIndex = r.stdout.indexOf('Which workspace app should I work in?');
    const welcomeIndex = r.stdout.indexOf("I'll set up Straddle in this repo");
    assert.ok(pickerIndex >= 0 && welcomeIndex > pickerIndex, 'workspace picker appears before Welcome');
    assert.match(r.stdout, /1\) apps\/web\s+TypeScript, Next\.js/);
    assert.match(r.stdout, /2\) services\/api\s+Python, FastAPI/);
    assert.match(r.stdout, /3\) packages\/sdk\s+Go/);
    assert.match(r.stdout, /4\) Cancel/);

    const webDir = join(repo, 'apps/web');
    assert.match(r.stdout, new RegExp(`Directory\\s+${webDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r.stdout, /Provider code\s+Stripe \(package\.json; integration points: src\/billing\.ts\)/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false, 'monorepo root stays untouched');
    assert.equal(existsSync(join(repo, 'straddle-setup.md')), false, 'report stays out of monorepo root');
    assert.equal(readReceipt(webDir).repo, webDir);
    assert.equal(existsSync(join(webDir, '.straddle-wizard', 'events.jsonl')), true);
    assert.equal(existsSync(join(webDir, 'straddle-setup.md')), true, 'agent cwd and generated report are scoped to chosen app');

    // Picking services/api scopes discovery to Python/FastAPI with no leaked Stripe provider from apps/web.
    const apiRun = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['2', '4'] });
    assert.equal(apiRun.code, 130);
    assert.match(apiRun.stdout, /1\) apps\/web\s+TypeScript, Next\.js, saved run/);
    assert.match(apiRun.stdout, /Language\s+Python \(detected: pyproject\.toml\)/);
    assert.match(apiRun.stdout, /Framework\s+FastAPI \(detected: pyproject\.toml\)/);
    assert.match(apiRun.stdout, /Provider code\s+none to migrate from/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  });

  test('cancelling or hitting EOF at the workspace picker exits 130 and writes nothing', async () => {
    const repo = multiAppMonorepo('picker-cancel');

    const cancelled = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['4'] });
    assert.equal(cancelled.code, 130);
    assert.match(cancelled.stdout, /Cancelled\. I haven't saved or changed anything\./);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
    assert.equal(existsSync(join(repo, 'apps/web/.straddle-wizard')), false);

    const eof = await runWizard([], { cwd: repo, claude: fakeClaude() });
    assert.equal(eof.code, 130);
    assert.match(eof.stdout, /Cancelled\. I haven't saved or changed anything\./);
    assert.doesNotMatch(eof.stdout, /I'll set up Straddle in this repo/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
    assert.equal(existsSync(join(repo, 'apps/web/.straddle-wizard')), false);
  });

  test('wizard resume at a multi-app monorepo root picks the target app and resumes its saved run', async () => {
    const repo = multiAppMonorepo('picker-resume');
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const configuredEnv = { ...fake.env, ...CONFIGURED };

    // Start and save a Manual run in services/api (option 2), then stop at the Manual handoff.
    const first = await runWizard(['--client', 'codex', '--mode', 'manual'], { cwd: repo, env: configuredEnv, input: ['2', ...CHOICES, '2'] });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const apiDir = join(repo, 'services/api');
    assert.equal(readReceipt(apiDir).repo, apiDir);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);

    // Resume from monorepo root: picker marks services/api as having a saved run and resumes it.
    const resumed = await runWizard(['resume'], { cwd: repo, env: configuredEnv, input: ['2', '1', '2'] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.match(resumed.stdout, /2\) services\/api\s+Python, FastAPI, saved run/);
    assert.match(resumed.stdout, /Saved run: integration program/);
    assert.match(resumed.stdout, /Language\s+Python/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  });

  test('explicit --dir, single-app workspaces, and monorepo roots with existing state skip the workspace picker', async () => {
    const repo = multiAppMonorepo('picker-skip');
    const claude = fakeClaude();

    // Explicit --dir <subproject> skips picker.
    const sub = await runWizard(['--dir', 'services/api'], { cwd: repo, claude, input: ['5'] });
    assert.equal(sub.code, 130);
    assert.doesNotMatch(sub.stdout, /Which workspace app should I work in\?/);
    assert.match(sub.stdout, /Language\s+Python/);

    // Explicit --dir . skips picker even at the multi-app monorepo root.
    const dot = await runWizard(['--dir', '.'], { cwd: repo, claude, input: ['6'] });
    assert.equal(dot.code, 130);
    assert.doesNotMatch(dot.stdout, /Which workspace app should I work in\?/);
    assert.match(dot.stdout, /I'll set up Straddle in this repo/);

    // Workspace monorepo with only 1 detected app skips picker automatically.
    const singleAppWs = tempDir('picker-single-ws');
    writeFiles(singleAppWs, {
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
      'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    });
    const single = await runWizard([], { cwd: singleAppWs, claude, input: ['5'] });
    assert.equal(single.code, 130);
    assert.doesNotMatch(single.stdout, /Which workspace app should I work in\?/);
    assert.match(single.stdout, /Framework\s+Next\.js/);

    // Monorepo root with an existing contract file keeps root-level runs working without the picker.
    const withContract = multiAppMonorepo('picker-root-contract');
    writeFiles(withContract, { 'straddle-setup.md': SETUP_FILE });
    const rootContract = await runWizard([], { cwd: withContract, claude, input: ['3'] });
    assert.equal(rootContract.code, 130);
    assert.doesNotMatch(rootContract.stdout, /Which workspace app should I work in\?/);
    assert.match(rootContract.stdout, /This repo already has Straddle files from an earlier run/);

    // Monorepo root with an existing receipt skips the picker.
    const withReceipt = multiAppMonorepo('picker-root-receipt');
    const fake = fakeClients('✓ Logged in as dev@example.com');
    await runWizard(['--dir', '.', '--client', 'codex', '--mode', 'manual'], { cwd: withReceipt, env: fake.env, input: ['2', '1', '1', '2'] });
    const rootReceipt = await runWizard([], { cwd: withReceipt, env: fake.env, input: ['3'] });
    assert.equal(rootReceipt.code, 130);
    assert.doesNotMatch(rootReceipt.stdout, /Which workspace app should I work in\?/);
    assert.match(rootReceipt.stdout, /Saved run: integration program/);
  });

  test('non-interactive --yes mode refuses to guess on multi-app monorepos and prints a --dir hint, while --dir --yes runs cleanly', async () => {
    const repo = multiAppMonorepo('picker-yes');
    const claude = fakeClaude();
    claude.setState({ installed: true });
    claude.sessions(DEFAULT_SESSIONS);

    const cases: Array<[string[], string, Record<string, string>?]> = [
      [['--yes'], 'straddle-wizard --dir apps/web'],
      [['plan', '--yes'], 'straddle wizard plan --dir apps/web', { STRADDLE_WIZARD_COMMAND: 'straddle wizard' }],
      [['resume', '--yes'], 'npx @straddlecom/wizard@latest resume --dir apps/web', { npm_command: 'exec', npm_execpath: '/bin/npm' }],
      [['skill', 'run', 'straddle-plan', '--yes'], 'straddle-wizard skill run straddle-plan --dir apps/web'],
    ];
    for (const [args, expectedHint, runner] of cases) {
      const r = await runWizard(args, { cwd: repo, claude, env: { ...CONFIGURED, ...runner } });
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /apps\/web\s+TypeScript, Next\.js/);
      assert.match(r.stdout, /services\/api\s+Python, FastAPI/);
      assert.match(r.stdout, /packages\/sdk\s+Go/);
      assert.ok(r.stdout.includes(expectedHint), `${args.join(' ')} missing hint "${expectedHint}":\n${r.stdout}`);
      assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
    }

    // Passing --dir <subproject> --yes skips the picker and runs cleanly.
    const ok = await runWizard(['setup', '--dir', 'apps/web', '--yes'], { cwd: repo, claude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.doesNotMatch(ok.stdout, /Which workspace app should I work in\?/);
    assert.equal(existsSync(join(repo, 'apps/web/straddle-setup.md')), true);
  });

  test('monorepo --exclude globs filter apps from the picker and keep protecting subproject paths after scoping', async () => {
    const repo = multiAppMonorepo('picker-exclude');
    writeFiles(repo, {
      'apps/web/vault/stripe-key.ts': "import Stripe from 'stripe';\nstripe.paymentIntents.create({});\n",
      'apps/web/private/notes.ts': "import Stripe from 'stripe';\n",
    });
    const claude = fakeClaude();

    // Exclude packages/sdk from the picker AND exclude nested paths inside apps/web.
    // Choose 1 (apps/web), then 4 (Privacy and data on provider repo), then 5 (Cancel).
    const r = await runWizard(
      ['--exclude', 'packages/sdk/**', '--exclude', 'apps/web/vault/**', '--exclude', './apps/web/private/'],
      { cwd: repo, claude, input: ['1', '4', '5'] },
    );
    assert.equal(r.code, 130, r.stdout + r.stderr);
    assert.match(r.stdout, /1\) apps\/web/);
    assert.match(r.stdout, /2\) services\/api/);
    assert.doesNotMatch(r.stdout, /packages\/sdk/);
    assert.match(r.stdout, /Provider code\s+Stripe \(package\.json; integration points: src\/billing\.ts\)\n/);
    assert.match(r.stdout, /Skipped without opening:.*private \(configured sensitive path\)/);
    assert.match(r.stdout, /Skipped without opening:.*vault\/stripe-key\.ts \(configured sensitive path\)/);
  });

  test('workspace selection keeps wildcard exclusions scoped to the matching app', async () => {
    const repo = multiAppMonorepo('picker-wildcards');
    const source = "import Stripe from 'stripe';\nstripe.paymentIntents.create({});\n";
    writeFiles(repo, {
      'apps/web/vault/pay.ts': source,
      'apps/web/nested/private/pay.ts': 'export {};',
      'apps/web/private/pay.ts': 'export {};',
      'apps/web/secret/pay.ts': 'export {};',
      'apps/web/billing-data/vault/pay.ts': 'export {};',
    });
    const cases: [string, string][] = [
      ['apps/*/vault/**', 'vault/pay.ts'],
      ['apps/**/vault/**', 'vault/pay.ts'],
      ['apps/**/private/**', 'nested/private/pay.ts'],
      ['**/web/private/**', 'private/pay.ts'],
      ['**/apps/web/private/**', 'private/pay.ts'],
      ['apps/w**-data/vault/**', 'billing-data/vault/pay.ts'],
    ];
    for (const [glob, path] of cases) {
      const r = await runWizard(['--exclude', glob], { cwd: repo, input: ['1', '4', '5'] });
      assert.equal(r.code, 130, r.stdout + r.stderr);
      const skipped = r.stdout.split('\n').find((line) => line.includes('Skipped without opening:'));
      assert.ok(skipped?.includes(`${path} (configured sensitive path)`), `${glob}: ${skipped}`);
    }

    const sibling = await runWizard(['--exclude', 'services/**/vault/**', '--exclude', '**/web/secret/**'], {
      cwd: repo, input: ['1', '4', '5'],
    });
    assert.equal(sibling.code, 130, sibling.stdout + sibling.stderr);
    assert.match(sibling.stdout, /Provider code[^\n]+vault\/pay\.ts/);
    assert.match(sibling.stdout, /Skipped without opening:[^\n]+secret \(credential or CLI configuration\)/);

    const hint = await runWizard(['--yes', '--exclude', 'apps/*/vault/**'], { cwd: repo });
    assert.equal(hint.code, 2);
    assert.ok(hint.stdout.includes("straddle-wizard --dir apps/web --exclude 'apps/*/vault/**' --exclude 'vault/**'"));
  });

  test('sanitizes hostile app directory names, shell-quotes spaces in --dir hints, and rejects symlink escapes', async t => {
    t.after(await acquireRunner(t.signal));
    const outside = tempDir('picker-symlink-outside');
    writeFiles(outside, {
      'linked/package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    });
    const repo = tempDir('picker-hostile');
    writeFiles(repo, {
      'apps/my web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'apps/bad\x1b[31mapp\x07/package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    });
    symlinkSync(join(outside, 'linked'), join(repo, 'apps/linked'));

    // Non-interactive --yes and interactive picker strip ANSI/control characters; symlinked app is omitted.
    const yesRun = await runWizard(['--yes'], { cwd: repo, claude: fakeClaude() });
    assert.equal(yesRun.code, 2);
    assert.doesNotMatch(yesRun.stdout, /\x1b|\x07/);
    assert.doesNotMatch(yesRun.stdout, /apps\/linked/);
    assert.match(yesRun.stdout, /apps\/badapp +JavaScript, Express/);
    assert.ok(yesRun.stdout.includes('apps/my web'), yesRun.stdout);
    assert.ok(yesRun.stdout.includes("straddle-wizard --dir 'apps/my web'"), yesRun.stdout);

    const interactiveHostile = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['1', '4'] });
    assert.equal(interactiveHostile.code, 130);
    assert.doesNotMatch(interactiveHostile.stdout, /\x1b|\x07/);
    assert.doesNotMatch(interactiveHostile.stdout, /apps\/linked/);
    assert.match(interactiveHostile.stdout, /1\) apps\/badapp +JavaScript, Express/);
    assert.match(interactiveHostile.stdout, /Directory +[^\n]*\/apps\/badapp\n/);
    assert.match(interactiveHostile.stdout, /2\) apps\/my web\s+JavaScript, Next\.js/);
    // Spaces as the first sorted app verify clean shell quoting in the --dir hint.
    const spaced = tempDir('picker-spaces');
    writeFiles(spaced, {
      'apps/a web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'apps/b api/pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115"]\n',
    });
    const spacedRun = await runWizard(['--yes'], { cwd: spaced, claude: fakeClaude() });
    assert.equal(spacedRun.code, 2);
    assert.ok(spacedRun.stdout.includes("straddle-wizard --dir 'apps/a web'"), spacedRun.stdout);

    // Interactive picker also sanitizes hostile directory names and fails closed if a symlink swap occurs before selection.
    const swapRepo = multiAppMonorepo('picker-symlink-swap');
    const swapOutside = tempDir('picker-swap-target');
    writeFiles(swapOutside, { 'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }) });
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk) => {
      printed += chunk.toString('utf8');
      if (printed.includes('Choose: ') && !existsSync(join(swapRepo, 'apps/web-moved'))) {
        rmSync(join(swapRepo, 'apps/web'), { recursive: true, force: true });
        symlinkSync(swapOutside, join(swapRepo, 'apps/web'));
        writeFileSync(join(swapRepo, 'apps/web-moved'), '1');
        input.write('1\n');
        input.end();
      }
    });
    const code = await start('integration', {
      repo: swapRepo,
      env: process.env,
      io: new Prompter(input, output),
      bundlePath: bundleWithoutReview(),
      client: undefined,
      mode: undefined,
      exclude: [],
      offerLog: false,
    });
    assert.equal(code, 1);
    assert.match(printed, /no longer a directory inside this repository/);
    assert.equal(existsSync(join(swapOutside, '.straddle-wizard')), false);
  });

  test('existing Straddle repo with no prior receipt opens the Existing Integration start menu with capability summary and local scan disclosure', async () => {
    const repo = existingStraddleRepo();

    // Pick 9 (Privacy and data), then 10 (Cancel).
    const r = await runWizard([], { cwd: repo, claude: fakeClaude(), input: ['9', '10'] });

    assert.equal(r.code, 130);
    assert.match(r.stdout, /This repo already has a Straddle integration\./);
    assert.match(r.stdout, /Straddle SDK\s+@straddlecom\/straddle \^1\.0\.4 \(declared in package\.json\)/);
    assert.match(r.stdout, /Straddle usage\s+Charges, Bridge; notifications: Webhooks; files: src\/charges\.ts, src\/straddle\.ts, src\/webhooks\.ts/);
    assert.match(r.stdout, /non-test source files locally for Straddle usage/);
    assert.match(r.stdout, /I scan non-test source files locally for existing Straddle SDK and API usage\./);
    assert.ok(r.stdout.includes('1) Audit and harden'), r.stdout);
    assert.ok(r.stdout.includes('2) Adopt baseline'), r.stdout);
    assert.ok(r.stdout.includes('3) Add a capability'), r.stdout);
    assert.ok(r.stdout.includes('4) Upgrade SDK and check changelog'), r.stdout);
    assert.ok(r.stdout.includes('5) Review local diff'), r.stdout);
    assert.ok(r.stdout.includes('6) Check Go Live'), r.stdout);
    assert.ok(r.stdout.includes('7) Start fresh'), r.stdout);
    assert.ok(r.stdout.includes('8) Change detected context'), r.stdout);
    assert.ok(r.stdout.includes('9) Privacy and data'), r.stdout);
    assert.ok(r.stdout.includes('10) Cancel'), r.stdout);
    assert.doesNotMatch(r.stdout, /Program\s+Setup → Plan → Integrate/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  });

  test('Existing Integration menu routes Audit, Adopt baseline, Add a capability, Upgrade SDK, Check Go Live, and Start fresh cleanly with inventory context', async () => {
    // 1) Audit and harden (no upfront choices)
    {
      const repo = existingStraddleRepo();
      const claude = fakeClaude();
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const receipt = readReceipt(repo);
      assert.equal(receipt.program, 'audit');
      assert.equal(receipt.context.existingGoal, 'audit');
      const prompt = launches(claude)[0]!.at(-1)!;
      assert.match(prompt, /Straddle Wizard program: straddle-audit\. Start at straddle-audit\./);
      assert.match(prompt, /Existing Straddle integration detected in the repo: SDK @straddlecom\/straddle \^1\.0\.4 \(package\.json\); capabilities: Charges, Bridge; notifications: Webhooks; files: src\/charges\.ts, src\/straddle\.ts, src\/webhooks\.ts\./);
    }

    // 2) Adopt baseline (routes to adopt without upfront choices, with baseline adoption context)
    {
      const repo = existingStraddleRepo();
      const claude = fakeClaude();
      claude.sessions(DEFAULT_SESSIONS);
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['2', '1'] });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const receipt = readReceipt(repo);
      assert.equal(receipt.program, 'adopt');
      assert.equal(receipt.context.existingGoal, 'adopt');
      const prompt = launches(claude)[0]!.at(-1)!;
      assert.match(prompt, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
      assert.match(prompt, /Adopt baseline mode \(`straddle-wizard adopt`\)/);
      assert.match(prompt, /- Plan origin: adopted/);
    }

    // 3) Add a capability (routes to add program with capability picker, no Day-0 choices, and additive plan gate)
    {
      const repo = existingStraddleRepo();
      const claude = fakeClaude();
      const draftAddPlan = [
        '# Straddle additive plan',
        '',
        '## Status',
        '',
        '- Plan origin: additive',
        '- Target capability: payouts',
        '- Plan state: Draft',
        '- Approval: none',
        '',
        '## File changes',
        '',
        '| File | Change |',
        '| --- | --- |',
        '| src/payouts.ts | add payout creation |',
        '',
      ].join('\n');
      claude.sessions({
        'straddle-plan': {
          steps: ['01-decisions', '03-write-plan', '05-handoff'],
          writes: [
            { path: 'straddle-add-plan.md', content: draftAddPlan },
            { path: 'src/payouts.ts', content: '// blocked during additive plan\n' },
          ],
          text: handoff('straddle-plan', 'draft'),
        },
      });
      // Menu: 3 (Add a capability) -> 1 (Payouts, first missing capability) -> 1 (Start Plan).
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['3', '1', '1'] });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /What do you want to build\?/);
      assert.match(r.stdout, /1\) Payouts/);
      assert.match(r.stdout, /5\) Charges \(already detected\)/);
      const receipt = readReceipt(repo);
      assert.equal(receipt.program, 'add');
      assert.equal(receipt.context.existingGoal, 'add-capability');
      assert.equal(receipt.context.addCapability, 'payouts');
      assert.equal(receipt.context.choices, null);
      assert.equal(launches(claude).length, 1);
      const prompt = launches(claude)[0]!.at(-1)!;
      assert.match(prompt, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
      assert.match(prompt, /Additive capability mode \(`straddle-wizard add payouts`\)/);
      assert.match(prompt, /Existing Straddle integration detected in the repo:/);
      assert.equal(existsSync(join(repo, 'src/payouts.ts')), false);
    }

    // 4) Upgrade SDK and check changelog (routes to real `wizard upgrade`; Done leaves repo untouched)
    {
      const repo = existingStraddleRepo();
      const claude = fakeClaude();
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], {
        cwd: repo,
        claude,
        env: { ...CONFIGURED, STRADDLE_WIZARD_OFFLINE: '1' },
        input: ['4', '2'],
      });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Straddle Upgrade Audit/);
      assert.match(r.stdout, /Done\. No files were created or modified\./);
      assert.equal(launches(claude).length, 0);
      assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
      assert.equal(existsSync(join(repo, 'straddle-upgrade-report.md')), false);
    }

    // 6) Check Go Live (routes to go-live with existing Straddle inventory)
    {
      const repo = existingStraddleRepo();
      const claude = fakeClaude();
      claude.sessions(DEFAULT_SESSIONS);
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['6', '1'] });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const receipt = readReceipt(repo);
      assert.equal(receipt.program, 'go-live');
      assert.equal(receipt.context.existingGoal, 'go-live');
      const prompt = launches(claude)[0]!.at(-1)!;
      assert.match(prompt, /Straddle Wizard program: straddle-go-live\. Start at straddle-go-live\./);
      assert.match(prompt, /Existing Straddle integration detected in the repo:/);
    }

    // 7) Start fresh with another payment provider declared offers Migrate vs Greenfield choice
    {
      const repo = existingStraddleRepo({
        'package.json': JSON.stringify({
          name: 'shop',
          dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4', stripe: '17.0.0' },
          devDependencies: { typescript: '5.6.0' },
        }),
        'src/stripe.ts': "import Stripe from 'stripe';\nawait stripe.paymentIntents.create({ payment_method_types: ['us_bank_account'] });\n",
      });
      const claude = fakeClaude();
      // 7 (Start fresh) -> 1 (Migrate from Stripe) -> choices -> 1 (Start)
      const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['7', '1', '1', '1', '1', '1'] });
      assert.match(r.stdout, /1\) Migrate from Stripe/);
      assert.match(r.stdout, /2\) Greenfield Straddle integration/);
      assert.match(r.stdout, /Your session in Claude Code: Setup → Plan → Migrate → Integrate → Test → Go Live/);
      const receipt = readReceipt(repo);
      assert.equal(receipt.program, 'integration');
      assert.equal(receipt.context.existingGoal, undefined);
      assert.deepEqual(receipt.context.providers, ['stripe']);
    }
  });

  test('direct HTTP Straddle usage without SDK opens Existing Integration menu, handles Review local diff safely across modes, and keeps prior receipts on resume flow', async () => {
    const directRepo = tempDir('existing-direct-http');
    writeFiles(directRepo, {
      'package.json': JSON.stringify({ name: 'shop', dependencies: { express: '4.21.0' } }),
      'src/pay.ts': "export const run = () => fetch('https://sandbox.straddle.com/v1/charges', { headers: { 'Straddle-Account-Id': 'acct_1' } });\nexport const poll = () => fetch('https://sandbox.straddle.com/v1/events');\n",
    });

    // Non-git repo: Review local diff explains `wizard review --base <ref>` and returns to menu cleanly.
    const nonGit = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: directRepo, claude: fakeClaude(), input: ['5', '10'] });
    assert.equal(nonGit.code, 130);
    assert.match(nonGit.stdout, /Straddle SDK\s+none declared/);
    assert.match(nonGit.stdout, /Straddle usage\s+Charges; direct HTTP API; notifications: Polling endpoint; files: src\/pay\.ts/);
    assert.match(nonGit.stdout, /not a Git repository.*straddle-wizard review --base <ref>/);

    // Manual mode & Cursor mode: Review local diff explains requirement and returns cleanly to menu.
    const manualRes = await runWizard(['--client', 'claude', '--mode', 'manual'], { cwd: directRepo, claude: fakeClaude(), input: ['5', '10'] });
    assert.equal(manualRes.code, 130);
    assert.match(manualRes.stdout, /Manual mode cannot enforce it.*straddle-wizard review --base <ref>/);

    const cursorRes = await runWizard(['--client', 'cursor', '--mode', 'auto'], { cwd: directRepo, claude: fakeClaude(), input: ['5', '10'] });
    assert.equal(cursorRes.code, 130);
    assert.match(cursorRes.stdout, /not Cursor.*straddle-wizard review --base <ref>/);

    // Git repo with clean diff against HEAD: Review local diff runs standalone review cleanly.
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: directRepo }).status, 0);
    assert.equal(spawnSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: directRepo }).status, 0);
    assert.equal(spawnSync('git', ['config', 'user.name', 'Dev'], { cwd: directRepo }).status, 0);
    assert.equal(spawnSync('git', ['add', '.'], { cwd: directRepo }).status, 0);
    assert.equal(spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: directRepo }).status, 0);
    const gitReview = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: directRepo, claude: fakeClaude(), env: WITH_REVIEW, input: ['5', 'HEAD'] });
    assert.equal(gitReview.code, 0, gitReview.stdout + gitReview.stderr);
    assert.match(gitReview.stdout, /Straddle payment review[\s\S]*Status\s+clean/);

    // Prior Wizard receipt keeps the existing resume/start-fresh flow unchanged even on a Straddle repo.
    const withReceipt = existingStraddleRepo();
    const claude = fakeClaude();
    // First run: Audit and harden, stop before agent start (creates saved receipt).
    const first = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: withReceipt, claude, env: CONFIGURED, input: ['1', '2'] });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    // Second run: shows Start fresh or resume? instead of Existing Integration menu; Cancel exits 130.
    const second = await runWizard([], { cwd: withReceipt, claude, env: CONFIGURED, input: ['3'] });
    assert.equal(second.code, 130);
    assert.match(second.stdout, /Start fresh or resume\?/);
    assert.doesNotMatch(second.stdout, /What would you like to do\?/);

    // Hostile ANSI characters in repo-declared Straddle SDK version are sanitized on screen and in saved receipts.
    const hostile = existingStraddleRepo({
      'package.json': JSON.stringify({
        name: 'shop',
        dependencies: { next: '15.0.0', '@straddlecom/straddle': '\x1b[31m^1.0.4\x07' },
        devDependencies: { typescript: '5.6.0' },
      }),
    });
    const hostileRun = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: hostile, claude: fakeClaude(), env: CONFIGURED, input: ['1', '2'] });
    assert.equal(hostileRun.code, 0, hostileRun.stdout + hostileRun.stderr);
    assert.doesNotMatch(hostileRun.stdout, /\x1b|\x07/);
    assert.equal(readReceipt(hostile).context.straddleSdk?.version, '^1.0.4');
  });

  test('an SDK import opens the existing menu even when its path exceeds receipt limits', async () => {
    const repo = nextRepo();
    writeFiles(repo, { [`src/${'a'.repeat(200)}/${'b'.repeat(64)}.ts`]: "import Straddle from '@straddlecom/straddle'; export default new Straddle();" });
    const up = await runWizard(['--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude: fakeClaude(),
      env: { STRADDLE_WIZARD_OFFLINE: '1' },
      input: ['4', '1'],
    });
    assert.equal(up.code, 0, up.stdout + up.stderr);
    assert.match(up.stdout, /Straddle Upgrade Audit/);
    assert.doesNotMatch(up.stdout, /Direct API: detected/);

    const audit = await runWizard(['--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude: fakeClaude(),
      env: { STRADDLE_WIZARD_OFFLINE: '1' },
      input: ['1', '2'],
    });
    assert.equal(audit.code, 0, audit.stdout + audit.stderr);
    assert.equal(readReceipt(repo).context.existingGoal, 'audit');
  });

  test('a dependency URL is not displayed, persisted or sent as the Straddle SDK version', async () => {
    const repo = existingStraddleRepo({
      'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': 'git+https://user:example-credential@example.invalid/sdk.git' } }),
    });
    const claude = fakeClaude();
    const r = await runWizard(['--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readReceipt(repo).context.straddleSdk?.version, '');
    assert.doesNotMatch(r.stdout + r.stderr, /example-credential/);
    assert.doesNotMatch(launches(claude)[0]!.at(-1)!, /example-credential/);
  });

  test('Ctrl-C during a local diff review reports cancellation and removes the temporary scope', async () => {
    const repo = existingStraddleRepo();
    const git = (...args: string[]) => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'base');
    writeFiles(repo, { 'src/change.ts': 'export const changed = true;' });
    git('add', '.');
    git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'change');

    const bin = tempDir('interrupt-review');
    writeFiles(bin, {
      claude: `#!/bin/sh
case "$1" in
--version) echo "2.1.283 (Claude Code)"; exit 0;;
auth) echo '{"loggedIn":true}'; exit 0;;
plugin) echo '[]'; exit 0;;
esac
kill -INT "$PPID"
exec sleep 2
` });
    chmodSync(join(bin, 'claude'), 0o755);
    const r = await runWizard(['--client', 'claude'], {
      cwd: repo, env: { ...WITH_REVIEW, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') }, input: ['5', 'HEAD^'],
    });
    assert.equal(r.code, 130, r.stdout + r.stderr);
    assert.match(r.stdout, /Status\s+cancelled/);
    assert.deepEqual(readdirSync(join(repo, '.straddle-wizard', 'reviews')), ['.gitignore']);
  });

  test('wizard adopt keeps app code read-only even after plan creation, generates a safe draft visual fallback, and preserves a skill-written visual', async () => {
    const help = await runWizard(['--help'], { cwd: nextRepo() });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /straddle-wizard adopt\s+Inspect an existing Straddle integration/);

    const repo = existingStraddleRepo();
    const originalCharges = readFileSync(join(repo, 'src/charges.ts'), 'utf8');
    const secretCanary = ['sk', 'live', 'ADOPTFALLBACKCANARY99'].join('_');
    const draftAdoptedPlan = [
      '# Straddle integration plan',
      '',
      '## Status',
      '',
      '- Plan state: Draft',
      '- Approval: none',
      '- Plan origin: adopted',
      '',
      '## Decisions',
      '',
      '| # | Decision | Answer | Source | Why |',
      '| --- | --- | --- | --- | --- |',
      `| 1 | Products | charges <script>alert(1)</script> | inferred from src/charges.ts:2 | observed ${secretCanary} |`,
      '| 2 | Integration type | direct | assumption | single key env |',
      '| 3 | Notification path | open (round 1) | open | verify webhook route |',
      '',
      '## Unresolved decisions',
      '',
      '- Confirm whether payouts are planned.',
      '- Confirm webhook signature secret rotation policy.',
      '',
      '## File changes',
      '',
      '| File | Change |',
      '| --- | --- |',
      '| src/charges.ts | existing charge route (read-only during adopt) |',
      '',
      '## Future Sandbox writes',
      '',
      '| Operation | Executing tool | Account |',
      '| --- | --- | --- |',
      '| create charge | SDK | platform |',
      '',
    ].join('\n');

    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff'],
        writes: [
          { path: 'straddle-integration-plan.md', content: draftAdoptedPlan },
          { path: 'src/charges.ts', content: '// forbidden edit during adopt\n' },
        ],
        text: handoff('straddle-plan', 'draft'),
      },
    });

    const r = await runWizard(['adopt', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readReceipt(repo).program, 'adopt');
    assert.equal(readReceipt(repo).state, 'ready');
    const prompt = launches(claude)[0]!.at(-1)!;
    assert.match(prompt, /Adopt baseline mode \(`straddle-wizard adopt`\)/);
    assert.match(prompt, /Existing Straddle integration detected in the repo: SDK @straddlecom\/straddle \^1\.0\.4/);
    assert.match(prompt, /Only after blockers are resolved and the developer explicitly approves the current plan, follow straddle-plan step 6 to record approval/);
    // Application code edit is blocked even after straddle-integration-plan.md exists (editGate: []).
    assert.equal(readFileSync(join(repo, 'src/charges.ts'), 'utf8'), originalCharges);
    assert.match(r.stdout, /Blocked an application code edit during adopt: src\/charges\.ts/);
    // Static offline fallback draft visual was generated, escaped, redacted, and has zero scripts or external URLs.
    assert.equal(existsSync(join(repo, 'straddle-plan-visual.html')), true);
    const visual = readFileSync(join(repo, 'straddle-plan-visual.html'), 'utf8');
    assert.match(visual, /DRAFT - UNAPPROVED ADOPTED BASELINE/);
    assert.match(visual, /<section id="decision-summary"/);
    for (const field of ['What changes', 'What needs a decision', 'Confirmed choices', 'Recommendations and assumptions', 'Blockers']) {
      assert.ok(visual.includes(`<dt>${field}</dt>`), `missing ${field} in #decision-summary`);
    }
    assert.doesNotMatch(visual, /<script/i);
    assert.doesNotMatch(visual, /https?:\/\//i);
    assert.ok(visual.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!visual.includes(secretCanary));
    assert.match(r.stdout, /Generated draft visual fallback: straddle-plan-visual\.html/);

    // When the skill writes straddle-plan-visual.html itself, Wizard preserves it untouched.
    const repoWithVisual = existingStraddleRepo();
    const skillVisual = '<!DOCTYPE html><html><body><h1>SKILL DRAFT VISUAL</h1></body></html>\n';
    const claude2 = fakeClaude();
    claude2.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff'],
        writes: [
          { path: 'straddle-integration-plan.md', content: draftAdoptedPlan },
          { path: 'straddle-plan-visual.html', content: skillVisual },
        ],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const r2 = await runWizard(['adopt', '--client', 'claude', '--mode', 'auto'], { cwd: repoWithVisual, claude: claude2, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(r2.code, 0, r2.stdout + r2.stderr);
    assert.equal(readFileSync(join(repoWithVisual, 'straddle-plan-visual.html'), 'utf8'), skillVisual);
    assert.doesNotMatch(r2.stdout, /Generated draft visual fallback/);
  });

  test('fallback adopt visual reflects vetoed approval state instead of raw Approved headers', async () => {
    const repo = existingStraddleRepo();
    const draft = [
      '# Straddle integration plan',
      '',
      '- Plan state: Draft',
      '- Plan origin: adopted',
      '- Approval: none',
      '',
      '## Decisions',
      '',
      '| # | Decision | Answer | Source | Why |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | Products | charges | inferred from src/charges.ts:3 | inferred usage |',
      '',
    ].join('\n');
    const vetoedHash = approvalHash(draft);
    const claimedApproved = draft
      .replace('- Plan state: Draft', '- Plan state: Approved')
      .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${vetoedHash}`);
    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff'],
        writes: [{ path: 'straddle-integration-plan.md', content: claimedApproved }],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const r = await runWizard(['adopt', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const visual = readFileSync(join(repo, 'straddle-plan-visual.html'), 'utf8');
    assert.match(visual, /DRAFT - UNAPPROVED ADOPTED BASELINE/);
    assert.doesNotMatch(visual, /<div>Approved<\/div>/);
    assert.ok(!visual.includes(vetoedHash));
    assert.match(visual, /Draft \(Adopted baseline still has 1 unconfirmed inferred or assumed decision\)/);
    assert.match(visual, /none \(Adopted baseline still has 1 unconfirmed inferred or assumed decision\)/);
  });

  test('plain-text Advanced payment updates survive review and resume, and mixed repo endpoints force resolution', async () => {
    const repo = nextRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };

    const first = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: repo, env, input: ['4', '2', '1', '1', '3', '2'],
    });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /https:\/\/docs\.straddle\.com\/webhooks\/overview\/101/);
    assert.match(first.stdout, /FIFO endpoint \(Advanced, your choice\)/);
    assert.match(first.stdout, /Developer choices from the Straddle Wizard: products charges; integration type marketplace; notification path FIFO endpoint\. SDK: TypeScript, auto-detected from the repository; the developer didn't choose it\./);
    assert.equal(readReceipt(repo).context.choices?.notificationPath, 'FIFO endpoint');
    assert.equal(readReceipt(repo).context.notificationSource, 'developer');

    const resumed = await runWizard(['resume'], {
      cwd: repo, env, input: ['2', '3', '1', '2'],
    });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.match(resumed.stdout, /FIFO endpoint \(Advanced, your choice\)/);
    assert.match(resumed.stdout, /Polling endpoint \(Advanced, your choice\)/);
    assert.match(resumed.stdout, /notification path polling endpoint/);
    assert.equal(readReceipt(repo).context.choices?.notificationPath, 'polling endpoint');
    assert.equal(readReceipt(repo).context.notificationSource, 'developer');

    const mixedRepo = nextRepo();
    writeFiles(mixedRepo, {
      'src/webhooks.ts': "app.post('/webhooks/straddle', (req) => req.headers['straddle-signature']);\n",
      'src/poll.ts': "const url = process.env.STRADDLE_POLLING_URL + '/consumer/app';\n",
    });
    const mixed = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: mixedRepo, env, input: ['1', '1', '1', '3', '2'],
    });
    assert.equal(mixed.code, 0, mixed.stdout + mixed.stderr);
    assert.match(mixed.stdout, /Conflict: multiple payment update endpoints found in your code/);
    assert.equal(readReceipt(mixedRepo).context.choices?.notificationPath, 'polling endpoint');
    assert.equal(readReceipt(mixedRepo).context.notificationSource, 'developer');
  });

  test('plain-text delivery resume cancel writes nothing, standalone plan reads existing FIFO plans, resume refreshes newly added Polling endpoints, and Start fresh/start-menu resume expose Advanced delivery', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };

    const cancelRepo = nextRepo();
    const seed = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: cancelRepo, env, input: ['4', '2', '1', '1', '1', '2'],
    });
    assert.equal(seed.code, 0, seed.stdout + seed.stderr);
    const receiptFile = join(cancelRepo, '.straddle-wizard', 'receipt.json');
    const beforeCancel = readFileSync(receiptFile, 'utf8');
    const cancelled = await runWizard(['resume'], {
      cwd: cancelRepo, env, input: ['2', '3', '3'],
    });
    assert.equal(cancelled.code, 130, cancelled.stdout + cancelled.stderr);
    assert.match(cancelled.stdout, /Polling endpoint \(Advanced, your choice\)/);
    assert.match(cancelled.stdout, /Cancelled\. The saved run is unchanged\./);
    assert.equal(readFileSync(receiptFile, 'utf8'), beforeCancel);

    const startResumeCancel = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: cancelRepo, env, input: ['1', '2', '3', '3'],
    });
    assert.equal(startResumeCancel.code, 130, startResumeCancel.stdout + startResumeCancel.stderr);
    assert.match(startResumeCancel.stdout, /FIFO endpoint \(Advanced, your choice\)/);
    assert.match(startResumeCancel.stdout, /Polling endpoint \(Advanced, your choice\)/);
    assert.match(startResumeCancel.stdout, /Cancelled\. The saved run is unchanged\./);
    assert.equal(readFileSync(receiptFile, 'utf8'), beforeCancel);

    const startResumeApply = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: cancelRepo, env, input: ['1', '2', '3', '1', '2'],
    });
    assert.equal(startResumeApply.code, 0, startResumeApply.stdout + startResumeApply.stderr);
    assert.match(startResumeApply.stdout, /notification path polling endpoint/);
    assert.equal(readReceipt(cancelRepo).context.choices?.notificationPath, 'polling endpoint');
    assert.equal(readReceipt(cancelRepo).context.notificationSource, 'developer');

    const fifoPlanRepo = nextRepo();
    writeFiles(fifoPlanRepo, {
      'straddle-integration-plan.md': [
        '# Straddle integration plan',
        '',
        '- Plan state: Draft',
        '- Approval: none',
        '',
        '## Decisions',
        '',
        '| # | Decision | Answer | Source | Why |',
        '| --- | --- | --- | --- | --- |',
        '| 1 | Notification path | FIFO endpoint | developer | strict order |',
        '',
      ].join('\n'),
    });
    const standalonePlan = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: fifoPlanRepo, env, input: ['1', '1', '1', '2'],
    });
    assert.equal(standalonePlan.code, 0, standalonePlan.stdout + standalonePlan.stderr);
    assert.match(standalonePlan.stdout, /FIFO endpoint \(Advanced, from saved plan\)/);
    assert.equal(readReceipt(fifoPlanRepo).context.notificationSource, 'default');

    const refreshRepo = nextRepo();
    const initialRun = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: refreshRepo, env, input: ['1', '1', '1', '2'],
    });
    assert.equal(initialRun.code, 0, initialRun.stdout + initialRun.stderr);
    assert.equal(readReceipt(refreshRepo).context.straddleUsage, undefined);
    assert.deepEqual(readReceipt(refreshRepo).context.providers, []);
    writeFiles(refreshRepo, {
      'src/poll.ts': "const url = process.env.STRADDLE_POLLING_URL + '/consumer/worker';\n",
    });
    const refreshedResume = await runWizard(['resume'], {
      cwd: refreshRepo, env, input: ['1', '2'],
    });
    assert.equal(refreshedResume.code, 0, refreshedResume.stdout + refreshedResume.stderr);
    assert.match(refreshedResume.stdout, /Polling endpoint \(found in your code: src\/poll\.ts\)/);
    assert.match(refreshedResume.stdout, /Payment updates: polling endpoint, found in the repo \(src\/poll\.ts\); the developer didn't choose it\./);
    assert.deepEqual(readReceipt(refreshRepo).context.straddleUsage?.notifications, ['polling_endpoint']);
    assert.deepEqual(readReceipt(refreshRepo).context.providers, []);

    const existingFreshRepo = existingStraddleRepo();
    const existingFresh = await runWizard(['--client', 'codex', '--mode', 'manual'], {
      cwd: existingFreshRepo, env, input: ['7', '2', '2', '1', '1', '1', '2'],
    });
    assert.equal(existingFresh.code, 0, existingFresh.stdout + existingFresh.stderr);
    assert.match(existingFresh.stdout, /FIFO endpoint \(Advanced, your choice\)/);
    assert.equal(readReceipt(existingFreshRepo).context.choices?.notificationPath, 'FIFO endpoint');
    assert.equal(readReceipt(existingFreshRepo).context.notificationSource, 'developer');
  });

  test('plain resume routes conflicting Advanced edits on an approved plan back to Plan, and requires resolving mixed repo endpoints before continuing', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };

    const planRepo = nextRepo();
    const seed = await runWizard(['--client', 'codex', '--mode', 'manual'], {
      cwd: planRepo, env, input: ['1', '1', '1', '2'],
    });
    assert.equal(seed.code, 0, seed.stdout + seed.stderr);
    const draftPlan = [
      '# Straddle integration plan',
      '',
      '- Plan state: Draft',
      '- Approval: none',
      '',
      '## Decisions',
      '| # | Decision | Answer | Source | Why |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | Products | charges | developer | checkout |',
      '| 2 | Integration type | direct | developer | own business |',
      '| 3 | Notification path | webhook endpoint | developer | public HTTPS |',
      '',
    ].join('\n');
    const approvedPlan = draftPlan
      .replace('- Plan state: Draft', '- Plan state: Approved')
      .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(draftPlan)}`);
    writeFiles(planRepo, {
      'straddle-setup.md': '# Straddle setup\n\nStatus: complete\nEnvironment: sandbox\n',
      'straddle-integration-plan.md': approvedPlan,
    });

    const revised = await runWizard(['resume'], {
      cwd: planRepo, env, input: ['2', '2', '1', '2'],
    });
    assert.equal(revised.code, 0, revised.stdout + revised.stderr);
    assert.match(revised.stdout, /Resume at Integrate/);
    assert.match(revised.stdout, /Resume at Plan/);
    assert.match(revised.stdout, /Payment updates now differ from the approved plan\. Resuming at Plan to revise it\./);
    assert.match(revised.stdout, /Start at straddle-plan\./);
    assert.equal(readReceipt(planRepo).context.choices?.notificationPath, 'FIFO endpoint');
    assert.equal(readReceipt(planRepo).context.notificationSource, 'developer');

    const mixedRepo = nextRepo();
    const seedMixed = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: mixedRepo, env, input: ['1', '1', '1', '2'],
    });
    assert.equal(seedMixed.code, 0, seedMixed.stdout + seedMixed.stderr);
    writeFiles(mixedRepo, {
      'src/webhooks.ts': "app.post('/webhooks/straddle', (req) => req.headers['straddle-signature']);\n",
      'src/poll.ts': "const url = process.env.STRADDLE_POLLING_URL + '/consumer/app';\n",
    });

    const plainResumeMixed = await runWizard(['resume'], {
      cwd: mixedRepo, env, input: ['1', '3', '1', '2'],
    });
    assert.equal(plainResumeMixed.code, 0, plainResumeMixed.stdout + plainResumeMixed.stderr);
    assert.match(plainResumeMixed.stdout, /Choices\s+charges, direct, TypeScript \(detected\), unresolved/);
    assert.match(plainResumeMixed.stdout, /Payment updates \(Advanced\)/);
    assert.equal(readReceipt(mixedRepo).context.choices?.notificationPath, 'polling endpoint');
    assert.equal(readReceipt(mixedRepo).context.notificationSource, 'developer');

    const startMenuMixedRepo = nextRepo();
    const seedStartMixed = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: startMenuMixedRepo, env, input: ['1', '1', '1', '2'],
    });
    assert.equal(seedStartMixed.code, 0, seedStartMixed.stdout + seedStartMixed.stderr);
    writeFiles(startMenuMixedRepo, {
      'src/webhooks.ts': "app.post('/webhooks/straddle', (req) => req.headers['straddle-signature']);\n",
      'src/poll.ts': "const url = process.env.STRADDLE_POLLING_URL + '/consumer/app';\n",
    });
    const startResumeMixed = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: startMenuMixedRepo, env, input: ['1', '1', '2', '1', '2'],
    });
    assert.equal(startResumeMixed.code, 0, startResumeMixed.stdout + startResumeMixed.stderr);
    assert.match(startResumeMixed.stdout, /Payment updates \(Advanced\)/);
    assert.equal(readReceipt(startMenuMixedRepo).context.choices?.notificationPath, 'FIFO endpoint');
    assert.equal(readReceipt(startMenuMixedRepo).context.notificationSource, 'developer');
  });

  test('plain-text intake skips SDK for supported repos, asks for unsupported or empty repos, and preserves SDK provenance in contextForAgent', async () => {
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const env = { ...CONFIGURED, ...fake.env };

    // Python repo: shows detected SDK row before Ready?, asks only 2 upfront choices, omits SDK from Developer choices.
    const pyRepo = tempDir('auto-sdk-py');
    writeFiles(pyRepo, { 'pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115"]\n' });
    const pyRun = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: pyRepo, env, input: ['1', '1', '2', '2'],
    });
    assert.equal(pyRun.code, 0, pyRun.stdout + pyRun.stderr);
    assert.match(pyRun.stdout, /SDK\s+Python \(detected from Python\)/);
    assert.doesNotMatch(pyRun.stdout, /Which Straddle SDK\?/);
    assert.match(pyRun.stdout, /Developer choices from the Straddle Wizard: products charges; integration type SaaS\. SDK: Python, auto-detected from the repository; the developer didn't choose it\./);
    const pyReceipt = readReceipt(pyRepo);
    assert.equal(pyReceipt.context.choices?.sdk, 'Python');
    assert.equal(pyReceipt.context.sdkSource, 'detected');

    // Rust repo (unsupported SDK language): asks Which Straddle SDK?, records developer provenance, puts SDK in Developer choices.
    const rustRepo = tempDir('auto-sdk-rust');
    writeFiles(rustRepo, { 'Cargo.toml': '[package]\nname = "billing"\nversion = "0.1.0"\n' });
    const rustRun = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: rustRepo, env, input: ['1', '1', '1', '5', '2'],
    });
    assert.equal(rustRun.code, 0, rustRun.stdout + rustRun.stderr);
    assert.doesNotMatch(rustRun.stdout, /SDK\s+.*\(detected from/);
    assert.match(rustRun.stdout, /Which Straddle SDK\?/);
    assert.match(rustRun.stdout, /Developer choices from the Straddle Wizard: products charges; integration type direct; SDK Go\./);
    assert.doesNotMatch(rustRun.stdout, /auto-detected from the repository/);
    const rustReceipt = readReceipt(rustRepo);
    assert.equal(rustReceipt.context.choices?.sdk, 'Go');
    assert.equal(rustReceipt.context.sdkSource, 'developer');

    // Empty repo (unknown language): asks Which Straddle SDK? and records sdkSource: 'developer'.
    const emptyRepo = tempDir('auto-sdk-empty');
    const emptyRun = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: emptyRepo, env, input: ['1', '2', '3', '3', '2'],
    });
    assert.equal(emptyRun.code, 0, emptyRun.stdout + emptyRun.stderr);
    assert.match(emptyRun.stdout, /Which Straddle SDK\?/);
    assert.match(emptyRun.stdout, /Developer choices from the Straddle Wizard: products payouts; integration type marketplace; SDK Ruby\./);
    assert.equal(readReceipt(emptyRepo).context.sdkSource, 'developer');

    // Correcting TypeScript -> Other clears auto-detection so Wizard asks Which Straddle SDK?.
    const otherRepo = nextRepo();
    const otherRun = await runWizard(['plan', '--client', 'codex', '--mode', 'manual'], {
      cwd: otherRepo, env, input: ['2', '1', '7', '1', '1', '1', '4', '2'],
    });
    assert.equal(otherRun.code, 0, otherRun.stdout + otherRun.stderr);
    assert.match(otherRun.stdout, /Language\s+Other \(you\)/);
    assert.match(otherRun.stdout, /Which Straddle SDK\?/);
    assert.match(otherRun.stdout, /Developer choices from the Straddle Wizard: products charges; integration type direct; SDK C#\./);
    assert.equal(readReceipt(otherRepo).context.sdkSource, 'developer');

    // Legacy receipt without sdkSource treats SDK as an explicit developer choice.
    const legacyRepo = nextRepo();
    const legacy = newReceipt({ repo: legacyRepo, program: 'plan', pid: process.pid });
    legacy.client = 'codex';
    legacy.mode = 'manual';
    legacy.context.language = { value: 'TypeScript', source: 'detected' };
    legacy.context.framework = { value: 'Next.js', source: 'detected' };
    legacy.context.providers = [];
    legacy.context.choices = { products: 'charges', integrationType: 'direct', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
    legacy.context.notificationSource = 'default';
    saveReceipt(legacy);
    const legacyResume = await runWizard(['resume'], { cwd: legacyRepo, env, input: ['1', '2'] });
    assert.equal(legacyResume.code, 0, legacyResume.stdout + legacyResume.stderr);
    assert.match(legacyResume.stdout, /Choices\s+charges, direct, TypeScript, webhook endpoint \(default\)/);
    assert.match(legacyResume.stdout, /Developer choices from the Straddle Wizard: products charges; integration type direct; SDK TypeScript\. Payment updates: webhook endpoint, the Wizard's default; the developer didn't choose it\./);
  });

  test('unapproved or modified adopted baselines block wizard test and wizard integrate with zero agent launches, including older bundles without Plan origin', async () => {
    const adoptedDraft = [
      '# Straddle integration plan',
      '',
      '## Status',
      '',
      '- Plan state: Draft',
      '- Approval: none',
      '- Plan origin: adopted',
      '',
      '## File changes',
      '',
      '| File | Change |',
      '| --- | --- |',
      '| src/charges.ts | existing |',
      '',
    ].join('\n');
    const approvedAdopted = adoptedDraft
      .replace('- Plan state: Draft', '- Plan state: Approved')
      .replace('- Approval: none', `- Approval: 2026-12-10, "approved", recorded by straddle-plan, sha256 ${approvalHash(adoptedDraft)}`);
    const variants = [
      ['draft', adoptedDraft],
      ['missing-hash', adoptedDraft.replace('- Plan state: Draft', '- Plan state: Approved')],
      ['modified-after-approval', approvedAdopted.replace('| src/charges.ts | existing |', '| src/charges.ts | edited after approval |')],
    ] as const;

    for (const [label, planText] of variants) {
      for (const program of ['test', 'integrate'] as const) {
        const repo = existingStraddleRepo({ 'straddle-integration-plan.md': planText });
        const claude = fakeClaude();
        const r = await runWizard([program, '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: CONFIGURED, input: ['1'] });
        assert.equal(r.code, 1, `${program}/${label}: ${r.stdout + r.stderr}`);
        assert.equal(launches(claude).length, 0, `${program}/${label} must launch zero agents`);
        assert.equal(readReceipt(repo).state, 'blocked', `${program}/${label}`);
        assert.match(r.stdout, /unapproved adopted baseline/, `${program}/${label}`);
      }
    }

    const skillRepo = existingStraddleRepo({ 'straddle-integration-plan.md': adoptedDraft });
    const skill = await runWizard(['skill', 'run', 'straddle-test', '--client', 'claude', '--mode', 'manual'], { cwd: skillRepo, env: CONFIGURED, input: ['1'] });
    assert.equal(skill.code, 1, skill.stdout + skill.stderr);
    assert.match(skill.stdout, /then run `straddle-wizard skill run straddle-test` again/);

    const status = async () => JSON.parse((await runWizard(['status', '--json'], { cwd: skillRepo, env: CONFIGURED })).stdout).run;
    assert.equal((await status()).paste, null);
    writeFiles(skillRepo, { 'straddle-integration-plan.md': approvedAdopted });
    assert.match((await status()).paste, /Straddle Wizard program: straddle-test\./);

    // A combined handoff may review the draft, but it must stop before the first step that sends requests.
    writeFiles(skillRepo, { 'straddle-integration-plan.md': adoptedDraft });
    const combined = readReceipt(skillRepo);
    combined.program = 'integration';
    combined.client = 'claude';
    combined.mode = 'manual';
    saveReceipt(combined);
    assert.match((await status()).paste, /Straddle Wizard program: straddle-setup → straddle-plan\./);

    const approvedRepo = existingStraddleRepo({ 'straddle-integration-plan.md': approvedAdopted });
    const manual = await runWizard(['adopt', '--client', 'claude', '--mode', 'manual'], { cwd: approvedRepo, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(manual.code, 0, manual.stdout + manual.stderr);
    assert.equal(existsSync(join(approvedRepo, 'straddle-plan-visual.html')), false);

    // Compatibility with older skill bundles: wizard adopt writes a Draft plan WITHOUT `- Plan origin: adopted`.
    // Running wizard test (Start fresh) afterwards must still refuse to launch against the unapproved adopted baseline.
    const compatRepo = existingStraddleRepo();
    const adoptClaude = fakeClaude();
    adoptClaude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff'],
        writes: [{ path: 'straddle-integration-plan.md', content: PLAN }],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const adoptRun = await runWizard(['adopt', '--client', 'claude', '--mode', 'auto'], { cwd: compatRepo, claude: adoptClaude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(adoptRun.code, 0, adoptRun.stdout + adoptRun.stderr);
    assert.equal(readReceipt(compatRepo).program, 'adopt');

    const testClaude = fakeClaude();
    // Menu: 2 (Start fresh) -> 1 (Continue).
    const blockedTest = await runWizard(['test', '--client', 'claude', '--mode', 'auto'], { cwd: compatRepo, claude: testClaude, env: CONFIGURED, input: ['2', '1'] });
    assert.equal(blockedTest.code, 1, blockedTest.stdout + blockedTest.stderr);
    assert.equal(launches(testClaude).length, 0);
    assert.equal(readReceipt(compatRepo).state, 'blocked');
    assert.match(blockedTest.stdout, /unapproved adopted baseline/);

    const legacyPendingBase = [
      '# Straddle integration plan',
      '',
      '## Status',
      '',
      '- Plan state: Draft',
      '- Approval: none',
      '',
      '## Decisions',
      '',
      '| # | Decision | Answer | Source | Why |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | Products | charges | inferred from src/charges.ts:2 | SDK call |',
      '| 2 | Integration type | direct | assumption | single key |',
      '',
      '## File changes',
      '',
      '| File | Change |',
      '| --- | --- |',
      '| src/charges.ts | existing |',
      '',
    ].join('\n');
    const legacyPendingApproved = legacyPendingBase
      .replace('- Plan state: Draft', '- Plan state: Approved')
      .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${approvalHash(legacyPendingBase)}`);
    writeFiles(compatRepo, { 'straddle-integration-plan.md': legacyPendingApproved });
    const blockedIntegrate = await runWizard(['integrate', '--client', 'claude', '--mode', 'auto'], {
      cwd: compatRepo, claude: testClaude, env: CONFIGURED, input: ['1', '1'],
    });
    assert.equal(blockedIntegrate.code, 1, blockedIntegrate.stdout + blockedIntegrate.stderr);
    assert.equal(launches(testClaude).length, 0);
    assert.equal(readReceipt(compatRepo).state, 'blocked');
    assert.match(blockedIntegrate.stdout, /unapproved adopted baseline.*2 unconfirmed inferred or assumed decisions/);
  });

  test('after explicit approval matching approvalHash, wizard test, wizard go-live, and wizard summary run cleanly against an adopted repo', async () => {
    const repo = existingStraddleRepo();
    const draftAdopted = [
      '# Straddle integration plan',
      '',
      '## Status',
      '',
      '- Plan state: Draft',
      '- Approval: none',
      '- Plan origin: adopted',
      '',
      '## Decisions',
      '',
      '| # | Decision | Answer | Source | Why |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | Integration type | direct | developer | confirmed in review |',
      '| 2 | Products | charges | developer | confirmed in review |',
      '| 3 | SDK | TypeScript | developer | confirmed in review |',
      '| 4 | Notification path | webhook endpoint | developer | confirmed in review |',
      '',
      '## File changes',
      '',
      '| File | Change |',
      '| --- | --- |',
      '| src/charges.ts | existing charge route |',
      '',
      '## Future Sandbox writes',
      '',
      '| Operation | Executing tool | Account |',
      '| --- | --- | --- |',
      '| create charge | SDK | platform |',
      '',
    ].join('\n');
    const planHash = approvalHash(draftAdopted);
    const approvedAdopted = draftAdopted
      .replace('- Plan state: Draft', '- Plan state: Approved')
      .replace('- Approval: none', `- Approval: 2026-12-10, "approved", recorded by straddle-plan, sha256 ${planHash}`);
    writeFiles(repo, { 'straddle-integration-plan.md': approvedAdopted });

    const chargeId = '0b6f3c0e-8a51-4c6f-9d0e-5b1f2a3c4d5e';
    const testClaude = fakeClaude();
    testClaude.sessions({
      'straddle-test': {
        steps: ['01-begin', '06-evidence'],
        writes: [{
          path: 'straddle-test-evidence.md',
          content: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\nLatest run: r1\nTest charge: ${chargeId}\n\n## Run r1, 2026-12-10\n\n- Status: passed\n- Target: Straddle Sandbox\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| charge | ${chargeId} | ch-1 | platform | paid | SDK | no | created |\n`,
        }],
        text: handoff('straddle-test', 'passed'),
      },
    });
    const testRun = await runWizard(['test', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude: testClaude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(testRun.code, 0, testRun.stdout + testRun.stderr);
    assert.equal(launches(testClaude).length, 1);
    assert.equal(readReceipt(repo).state, 'completed');

    const goLiveClaude = fakeClaude();
    goLiveClaude.sessions({
      'straddle-go-live': {
        steps: ['01-checklist'],
        writes: [{
          path: 'straddle-go-live-report.md',
          content: `# Straddle Go Live review\n\nStatus: ready\nPlan: straddle-integration-plan.md\nPlan hash: ${planHash}\nResult: ready\n`,
        }],
        text: handoff('straddle-go-live', 'ready'),
      },
    });
    // Saved test receipt is completed, so Start fresh is option 1 -> Continue is option 1 -> Start is option 1.
    const goLiveRun = await runWizard(['go-live', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude: goLiveClaude, env: CONFIGURED, input: ['1', '1', '1'] });
    assert.equal(goLiveRun.code, 0, goLiveRun.stdout + goLiveRun.stderr);
    assert.equal(launches(goLiveClaude).length, 1);
    assert.equal(readReceipt(repo).state, 'completed');

    const summaryRun = await runWizard(['summary', '--json'], { cwd: repo, env: CONFIGURED });
    assert.equal(summaryRun.code, 0, summaryRun.stdout + summaryRun.stderr);
    const parsed = JSON.parse(summaryRun.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.plans[0].state, 'approved');
    assert.equal(parsed.plans[0].hash, `sha256:${planHash.slice(0, 16)}`);
    assert.equal(parsed.goLive.planHashAlignment, 'matches');
    assert.deepEqual(parsed.sandboxIds.staleFiles, []);
  });

  const SEVERITY_AUDIT_REPORT = [
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Critical | src/webhooks.ts:12 | notifications | Missing signature check \x1b[31mspoof\x1b[0m | high | sdk | verify signature |',
    '| 2 | High | src/charges.ts:24 | idempotency | Missing idempotency key | high | contract | pass idempotency_key |',
    '| 3 | Medium | src/client.ts:8 | sdk | Deprecated helper | medium | sdk | update call |',
    '',
    '## Checked and dismissed',
    '',
  ].join('\n');

  const PARTIALLY_RESOLVED_AUDIT_REPORT = [
    '# Straddle audit',
    '',
    'Status: findings',
    '',
    '## Findings',
    '| # | Severity | File:line | Category | Finding | Confidence | Evidence (SDK / contract) | Recovery | Status |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Critical | src/webhooks.ts:12 | notifications | Missing signature check | high | sdk | verify signature | resolved |',
    '| 2 | High | src/charges.ts:24 | idempotency | Missing idempotency key | high | contract | pass idempotency_key | remaining |',
    '| 3 | Medium | src/client.ts:8 | sdk | Deprecated helper | medium | sdk | update call | remaining |',
    '',
  ].join('\n');

  function auditReviewScript(planHashToken = '{{PLAN_HASH}}', status = 'clean') {
    const body = `# Straddle payment review\n\nStatus: ${status}\nPlan hash: ${planHashToken}\nCode hash: {{SCOPE_HASH}}\nSnapshot: s, started t\nSession files reviewed: 2\n\n## Findings\n\nNone.`;
    return {
      steps: ['01-scope', '02-review', '03-report'],
      text: `${REVIEW_BEGIN}\n${body}\n${REVIEW_END}\nSTRADDLE_HANDOFF {"skill":"straddle-payment-review","status":"${status}","report":"straddle-payment-review.md: ${status}"}`,
    };
  }

  test('wizard audit keeps the audit session read-only by default (editGate: []) and stays read-only in non-interactive runs without --fix', async () => {
    const repo = existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
    });
    const originalWebhook = readFileSync(join(repo, 'src/webhooks.ts'), 'utf8');
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': {
        steps: ['01-begin', '05-report'],
        writes: [
          { path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT },
          { path: 'src/webhooks.ts', content: '// forbidden edit during read-only audit\n' },
        ],
        text: handoff('straddle-audit', 'findings'),
      },
    });

    const r = await runWizard(['audit', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: WITH_REVIEW, input: ['1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(launches(claude).length, 1);
    assert.equal(readFileSync(join(repo, 'src/webhooks.ts'), 'utf8'), originalWebhook);
    assert.match(r.stdout, /Blocked an application code edit during read-only audit: src\/webhooks\.ts/);
    assert.doesNotMatch(r.stdout, /Remediate findings from straddle-audit-report\.md/);

    const [auditLaunch] = launches(claude);
    assert.match(auditLaunch!.at(-1)!, /Read-only audit phase: run straddle-audit steps 1 to 5 only/);
    const settingsPath = auditLaunch![auditLaunch!.indexOf('--settings') + 1]!;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /'--gate' ''/);
  });

  for (const production of [false, true]) test(`Audit stays read-only after declining ${production ? 'the required Sandbox switch' : 'remediation'}`, async t => {
    t.after(await acquireRunner(t.signal));
    const repo = existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
    });
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': {
        steps: ['01-begin', '05-report'],
        writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }],
        text: handoff('straddle-audit', 'findings'),
      },
    });
    const env = {
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: repo,
      NO_COLOR: '1',
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      FAKE_CLAUDE_STATE: claude.state,
      ...WITH_REVIEW,
    };
    let stdout = '';
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, write: (chunk: string) => { stdout += chunk; return true; } });
    const answers = Object.assign(new PassThrough(), { isTTY: true });
    // Production: request Fix all, then decline switching to Sandbox.
    answers.end(production ? '1\n1\n1\n2\n' : '1\n1\n\n');

    const code = await start('audit', {
      repo,
      environment: production ? 'production' : 'sandbox',
      env,
      io: new Prompter(answers, output),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      offerLog: false,
    });
    assert.equal(code, 0, stdout);
    assert.equal(launches(claude).length, 1);
    assert.match(stdout, /Actionable Critical and High findings \(straddle-audit-report\.md\)/);
    assert.match(stdout, /Remediate findings from straddle-audit-report\.md\?/);
    if (production) assert.match(stdout, /Switch to Sandbox and continue/);
    assert.match(stdout, /Keeping the audit read-only; no code changes were made\./);
    assert.ok(!stdout.includes('\x1b[31mspoof'), 'repo-derived findings must be sanitized before printing');
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('wizard audit --fix runs opt-in remediation for selected finding numbers, opens editGate only for remediation, runs payment review with planHash none, and reports resolved vs remaining', async () => {
    const repo = realpathSync(existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
    }));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': [
        {
          steps: ['01-begin', '05-report'],
          writes: [
            { path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT },
            { path: 'src/webhooks.ts', content: '// blocked during read-only audit\n' },
          ],
          text: handoff('straddle-audit', 'findings'),
        },
        {
          steps: ['06-recover'],
          writes: [
            { path: 'src/webhooks.ts', content: 'export function onWebhook(sig: string) { return Boolean(sig); }\n' },
            { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT },
          ],
          text: handoff('straddle-audit', 'findings'),
        },
      ],
      'straddle-payment-review': auditReviewScript('none', 'clean'),
    });

    // Continue (1), Start audit (1), Select specific finding numbers (2), invalid "9" (re-prompts), valid "1".
    const r = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude,
      env: WITH_REVIEW,
      input: ['1', '1', '2', '9', '1'],
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const allLaunches = launches(claude);
    assert.equal(allLaunches.length, 3, `expected audit + remediation + review launches, got ${allLaunches.length}`);
    const [auditLaunch, fixLaunch, reviewLaunch] = allLaunches;

    // Session 1 used --gate '' and denied src/webhooks.ts; Session 2 opened --gate straddle-audit-report.md and allowed src/webhooks.ts.
    const auditSettings = JSON.parse(readFileSync(auditLaunch![auditLaunch!.indexOf('--settings') + 1]!, 'utf8'));
    assert.match(auditSettings.hooks.PreToolUse[0].hooks[0].command, /'--gate' ''/);
    const fixSettings = JSON.parse(readFileSync(fixLaunch![fixLaunch!.indexOf('--settings') + 1]!, 'utf8'));
    assert.match(fixSettings.hooks.PreToolUse[0].hooks[0].command, /'--gate' 'straddle-audit-report\.md'/);
    assert.ok(!fixLaunch!.includes('--resume'));
    assert.match(fixLaunch!.at(-1)!, /open `steps\/06-recover\.md` directly/);
    assert.match(fixLaunch!.at(-1)!, /Developer-approved finding numbers to fix: #1\./);
    assert.match(fixLaunch!.at(-1)!, /--dry-run/);
    assert.match(fixLaunch!.at(-1)!, /Dashboard handoffs:[\s\S]*https:\/\/dashboard\.straddle\.com\/webhooks[\s\S]*Never open a browser automatically/);

    // Session 3 ran isolated read-only payment review and saved straddle-payment-review.md with Plan hash: none.
    assert.deepEqual(reviewLaunch!.slice(0, 4), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill']);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);
    const savedReview = readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8');
    assert.match(savedReview, /^Plan hash: none$/m);
    assert.match(readFileSync(join(repo, 'src/webhooks.ts'), 'utf8'), /Boolean\(sig\)/);

    // Output clearly reports invalid-selection feedback, resolved vs remaining findings, and payment review outcome without raw ANSI codes.
    assert.match(r.stdout, /Unknown finding number: 9/);
    assert.match(r.stdout, /Audit remediation summary/);
    assert.match(r.stdout, /Selected\s+#1/);
    assert.match(r.stdout, /Resolved\s+1\n\s+#1 \[Critical\] src\/webhooks\.ts:12/);
    assert.match(r.stdout, /Remaining\s+2\n\s+#2 \[High\] src\/charges\.ts:24/);
    assert.match(r.stdout, /#3 \[Medium\] src\/client\.ts:8/);
    assert.match(r.stdout, /Payment review\s+clean \(saved to straddle-payment-review\.md\)/);
    assert.match(r.stdout, /Payment review in Claude Code[\s\S]*Complete: Audit remediation[\s\S]*Now: Running read-only payment review in Claude Code[\s\S]*Waiting on you: No — handing control to Claude Code \(read-only\)/);
    assert.doesNotMatch(r.stdout.slice(r.stdout.indexOf('Payment review in Claude Code')), /Complete: Test/);
    assert.ok(!r.stdout.includes('\x1b['), 'all repo-derived output must be sanitized');
    assert.equal(readReceipt(repo).state, 'completed');
  });

  test('wizard audit --fix with closed stdin fixes all open Critical/High findings and saves the payment review', async () => {
    const repo = existingStraddleRepo();
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': [
        { steps: ['05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: '// remediated\n' }, { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
      ],
      'straddle-payment-review': auditReviewScript(),
    });
    const r = await runWizard(['audit', '--fix'], { cwd: repo, claude, env: WITH_REVIEW });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(launches(claude)[1]!.at(-1)!, /Developer-approved finding numbers to fix: #1, #2\./);
    assert.equal(readFileSync(join(repo, 'src/webhooks.ts'), 'utf8'), '// remediated\n');
    assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), /^Status: clean$/m);
  });

  test('a failed audit remediation reports how to retry instead of suggesting a finished audit can resume', async () => {
    const repo = existingStraddleRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-audit': [
        { steps: ['05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], exit: 3 },
      ],
    });
    const r = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, input: ['1', '1', '1'] });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(readReceipt(repo).state, 'blocked');
    assert.match(r.stdout, /Payment review\s+skipped \(remediation Claude Code exited with code 3\)/);
    assert.match(r.stdout, /^Next: .*`straddle-wizard audit --fix`/m);
    assert.doesNotMatch(r.stdout, /^Next: .*`straddle-wizard resume`/m);
  });

  test('skipping the manual post-remediation payment review completes the audit without saving a review', async () => {
    const repo = existingStraddleRepo({ 'straddle-audit-report.md': SEVERITY_AUDIT_REPORT });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const r = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'manual'], {
      cwd: repo, env: WITH_REVIEW, input: ['1', '1', '1', '1', '2'],
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Payment review\s+skipped/);
    assert.equal(readReceipt(repo).state, 'completed');
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
  });

  test('a read-only Cursor audit warns about changed source files but not its own report', async () => {
    const repo = existingStraddleRepo();
    const fake = fakeClients('✓ Logged in as dev@example.com');
    const bin = join(fake.env.PATH.split(':')[0]!, 'cursor-agent');
    writeFileSync(bin, readFileSync(bin, 'utf8') + `if [ "$1" = --workspace ]; then
  echo '// unexpected' > "$2/src/webhooks.ts"
  echo 'Status: clean' > "$2/straddle-audit-report.md"
fi\n`);
    const r = await runWizard(['audit', '--client', 'cursor', '--mode', 'auto'], { cwd: repo, env: fake.env, input: ['1', '1'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Warning: unexpected repository file changes detected during the read-only audit: src\/webhooks\.ts\.$/m);
  });

  test('wizard audit --fix verifies planHash when straddle-integration-plan.md exists and handles non-git repos gracefully', async () => {
    // Case 1: Existing repo WITH straddle-integration-plan.md rejects planHash: none and accepts matching approvalHash.
    const repoWithPlan = realpathSync(existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
      'straddle-integration-plan.md': APPROVED_PLAN,
    }));
    spawnSync('git', ['init', '-q'], { cwd: repoWithPlan });
    const claudeReject = fakeClaude();
    claudeReject.sessions({
      'straddle-audit': [
        { steps: ['01-begin', '05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: 'export const ok = true;\n' }, { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
      ],
      'straddle-payment-review': auditReviewScript('none', 'clean'),
    });
    const rejected = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
      cwd: repoWithPlan,
      claude: claudeReject,
      env: WITH_REVIEW,
      input: ['1', '1', '1'],
    });
    assert.equal(rejected.code, 0, rejected.stdout + rejected.stderr);
    assert.equal(existsSync(join(repoWithPlan, 'straddle-payment-review.md')), false);
    assert.match(rejected.stdout, /Payment review\s+incomplete \(the report's Plan hash isn't the current plan's\)/);

    const repoWithPlanOk = realpathSync(existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
      'straddle-integration-plan.md': APPROVED_PLAN,
    }));
    spawnSync('git', ['init', '-q'], { cwd: repoWithPlanOk });
    const claudeOk = fakeClaude();
    claudeOk.sessions({
      'straddle-audit': [
        { steps: ['01-begin', '05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: 'export const ok = true;\n' }, { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
      ],
      'straddle-payment-review': auditReviewScript('{{PLAN_HASH}}', 'clean'),
    });
    const accepted = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
      cwd: repoWithPlanOk,
      claude: claudeOk,
      env: WITH_REVIEW,
      input: ['1', '1', '1'],
    });
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    assert.equal(existsSync(join(repoWithPlanOk, 'straddle-payment-review.md')), true);
    assert.match(readFileSync(join(repoWithPlanOk, 'straddle-payment-review.md'), 'utf8'), new RegExp(`^Plan hash: ${PLAN_HASH}$`, 'm'));

    // Case 2: Non-git repo skips payment review cleanly without crashing while still running remediation.
    const nonGitRepo = realpathSync(existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
    }));
    const claudeNonGit = fakeClaude();
    claudeNonGit.sessions({
      'straddle-audit': [
        { steps: ['01-begin', '05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: 'export const fixed = true;\n' }, { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
      ],
    });
    const nonGit = await runWizard(['audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
      cwd: nonGitRepo,
      claude: claudeNonGit,
      env: WITH_REVIEW,
      input: ['1', '1', '1'],
    });
    assert.equal(nonGit.code, 0, nonGit.stdout + nonGit.stderr);
    assert.equal(launches(claudeNonGit).length, 2);
    assert.match(readFileSync(join(nonGitRepo, 'src/webhooks.ts'), 'utf8'), /fixed = true/);
    assert.match(nonGit.stdout, /The payment review can't scope this repo/);
    assert.match(nonGit.stdout, /Payment review\s+skipped/);
  });

  test('wizard audit --fix handles Ctrl-C cleanly during post-remediation payment review without losing remediation edits', async () => {
    const repo = realpathSync(existingStraddleRepo({
      'src/webhooks.ts': 'export function onWebhook() { return true; }\n',
    }));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const claude = fakeClaude();
    const marker = `zqauditreview${process.pid}`;
    claude.sessions({
      'straddle-audit': [
        { steps: ['01-begin', '05-report'], writes: [{ path: 'straddle-audit-report.md', content: SEVERITY_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
        { steps: ['06-recover'], writes: [{ path: 'src/webhooks.ts', content: 'export const remediated = true;\n' }, { path: 'straddle-audit-report.md', content: PARTIALLY_RESOLVED_AUDIT_REPORT }], text: handoff('straddle-audit', 'findings') },
      ],
      'straddle-payment-review': { ...auditReviewScript('none', 'clean'), hang: marker },
    });
    const env = {
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: repo,
      NO_COLOR: '1',
      STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
      FAKE_CLAUDE_STATE: claude.state,
      ...WITH_REVIEW,
    };
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'audit', '--fix', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    const working = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('fake agent working')) working.resolve(); });
    child.stdin.end(['1', '1', '1'].join('\n') + '\n');
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { working.resolve(); closed.resolve(code); });
    await working.promise;
    assert.equal(spawnSync('pgrep', ['-f', marker]).status, 0, `payment review never started:\n${stdout}`);
    child.kill('SIGINT');
    assert.equal(await closed.promise, 130, stdout);
    assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0, "the reviewer's child is still running");
    assert.match(stdout, /Stopping the payment review/);
    assert.match(stdout, /Payment review\s+cancelled/);
    assert.match(readFileSync(join(repo, 'src/webhooks.ts'), 'utf8'), /remediated = true/);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    assert.equal(readReceipt(repo).state, 'aborted');
  });

  const makeAddPlan = (capability: string, file: string, approved: boolean) => {
    const draft = [
      '# Straddle additive plan',
      '',
      '## Status',
      '',
      '- Plan origin: additive',
      `- Target capability: ${capability}`,
      '- Plan state: Draft',
      '- Approval: none',
      '',
      '## File changes',
      '',
      '| File | Change |',
      '| --- | --- |',
      `| ${file} | add ${capability} flow reusing existing Straddle client |`,
      '',
      '## Future Sandbox writes',
      '',
      '| Operation | Executing tool | Account |',
      '| --- | --- | --- |',
      `| create ${capability} test | SDK | platform |`,
      '',
    ].join('\n');
    const hash = approvalHash(draft);
    const text = approved
      ? draft
        .replace('- Plan state: Draft', '- Plan state: Approved')
        .replace('- Approval: none', `- Approval: 2026-12-11, "approved", recorded by straddle-plan, sha256 ${hash}`)
      : draft;
    return { draft, text, hash };
  };

  const makeAddReport = (planHash: string, file: string, sandboxId = '11111111-2222-4333-8444-555555555555') => [
    '# Straddle integration report',
    '',
    'Status: complete',
    'Plan: straddle-add-plan.md',
    `Plan hash: ${planHash}`,
    '',
    '## Changed files',
    '',
    '| File | Change, in one line |',
    '| --- | --- |',
    `| ${file} | added additive capability |`,
    '',
    '## Sandbox writes run',
    '',
    '| Operation | Tool | ID | Created or reused |',
    '| --- | --- | --- | --- |',
    `| create payout | SDK | ${sandboxId} | created |`,
    '',
  ].join('\n');

  const makeAddEvidence = (planHash: string, sandboxId = '22222222-3333-4444-8555-666666666666') => [
    '# Straddle test evidence',
    '',
    'Status: complete',
    'Plan: straddle-add-plan.md',
    `Plan hash: ${planHash}`,
    'Latest run: r1',
    '',
    '## Run r1, 2026-12-11',
    '',
    '- Target: Straddle Sandbox',
    '',
    '### Server-side resources',
    '',
    '| Resource | ID | Created, reused, or observed |',
    '| --- | --- | --- |',
    `| payout | ${sandboxId} | created |`,
    '',
  ].join('\n');

  test('wizard add payouts runs two-phase gated flow, preserves all prior CONTRACT_FILES byte-for-byte, and runs payment review bound to ADD_PLAN', async () => {
    const help = await runWizard(['--help'], { cwd: nextRepo() });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /straddle-wizard add \[capability\]\s+Add one Straddle capability/);

    const priorFiles: Record<string, string> = {
      'straddle-setup.md': SETUP_FILE,
      'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-integration-report.md': report('complete'),
      'straddle-test-evidence.md': EVIDENCE,
      'straddle-go-live-report.md': `# Straddle Go Live review\n\nStatus: ready\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nResult: ready\n`,
    };
    const repo = realpathSync(existingStraddleRepo(priorFiles));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    // Seed a prior completed greenfield receipt so Start fresh exercises keepAside preservation too.
    const oldReceipt = newReceipt({ repo, program: 'integration', pid: process.pid });
    oldReceipt.state = 'completed';
    oldReceipt.stateReason = 'every step is done and on file';
    saveReceipt(oldReceipt);

    const addPlan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff', '06-show-me'],
        writes: [
          { path: 'src/payouts.ts', content: '// blocked before add plan\n' },
          { path: 'straddle-integration-plan.md', content: '# Plan from the default skill template\n' },
          { path: 'straddle-add-plan.md', content: addPlan.text },
          { path: 'src/payouts.ts', content: '// blocked even after add plan in Phase 1\n' },
        ],
        text: handoff('straddle-plan', 'draft'),
      },
      'straddle-integrate': {
        steps: ['01-begin', '07-handoff'],
        writes: [
          { path: 'src/payouts.ts', content: 'export async function createPayout() { return { ok: true }; }\n' },
          { path: 'straddle-integration-report.md', content: '# Default integration report\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(addPlan.hash, 'src/payouts.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['01-begin', '06-evidence'],
        writes: [
          { path: 'straddle-test-evidence.md', content: '# Default test evidence\n' },
          { path: 'straddle-add-test-evidence.md', content: makeAddEvidence(addPlan.hash) },
        ],
        text: handoff('straddle-test', 'passed', ['- [ ] Payouts tested in Sandbox.']),
      },
      'straddle-payment-review': auditReviewScript('{{PLAN_HASH}}', 'clean'),
    });

    // Input: 1 (Start fresh over completed integration receipt) -> 1 (Continue) -> 1 (Start Phase 1) -> 1 (Start Phase 2).
    // Alias `disbursements` also verifies alias resolution into canonical `payouts`.
    const r = await runWizard(['add', 'disbursements', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude,
      env: { ...CONFIGURED, ...WITH_REVIEW },
      input: ['1', '1', '1', '1'],
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /What do you want to build\?/);
    assert.doesNotMatch(r.stdout, /Which Straddle SDK\?/);

    const allLaunches = launches(claude);
    assert.equal(allLaunches.length, 3, `expected Plan + Build/Test + Review launches, got ${allLaunches.length}`);
    const [planLaunch, buildLaunch, reviewLaunch] = allLaunches;

    // Phase 1: --gate '', --program add, blocks src/payouts.ts even though straddle-integration-plan.md exists.
    const planSettings = JSON.parse(readFileSync(planLaunch![planLaunch!.indexOf('--settings') + 1]!, 'utf8'));
    assert.match(planSettings.hooks.PreToolUse[0].hooks[0].command, /'--gate' ''/);
    assert.match(planSettings.statusLine.command, /'--program' 'add'/);
    assert.match(planLaunch!.at(-1)!, /Straddle Wizard program: straddle-plan\. Start at straddle-plan\./);
    assert.match(r.stdout, /Blocked an application code edit during additive planning: src\/payouts\.ts/);
    for (const name of ['straddle-integration-plan.md', 'straddle-integration-report.md', 'straddle-test-evidence.md']) {
      assert.ok(r.stdout.includes(`Blocked an edit to a prior contract file during straddle-wizard add: ${name}`));
    }

    // Phase 2: fresh session, --gate straddle-add-plan.md, builds and tests payouts.
    const buildSettings = JSON.parse(readFileSync(buildLaunch![buildLaunch!.indexOf('--settings') + 1]!, 'utf8'));
    assert.match(buildSettings.hooks.PreToolUse[0].hooks[0].command, /'--gate' 'straddle-add-plan\.md'/);
    assert.ok(!buildLaunch!.includes('--resume'));
    assert.match(buildLaunch!.at(-1)!, /Straddle Wizard program: straddle-integrate → straddle-test\. Start at straddle-integrate\./);
    assert.match(buildLaunch!.at(-1)!, /straddle-add-report\.md/);
    assert.match(buildLaunch!.at(-1)!, /straddle-add-test-evidence\.md/);
    assert.match(readFileSync(join(repo, 'src/payouts.ts'), 'utf8'), /createPayout/);

    // Phase 3: isolated read-only payment review bound to ADD_PLAN's hash (NOT INTEGRATION_PLAN's hash).
    assert.deepEqual(reviewLaunch!.slice(0, 4), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill']);
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);
    const savedReview = readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8');
    assert.match(savedReview, new RegExp(`^Plan hash: ${addPlan.hash}$`, 'm'));
    assert.notEqual(addPlan.hash, PLAN_HASH);

    // Every prior CONTRACT_FILE stays byte-for-byte intact with zero .previous-* renames.
    for (const [name, expected] of Object.entries(priorFiles)) {
      assert.equal(readFileSync(join(repo, name), 'utf8'), expected, `${name} must remain untouched`);
    }
    const rootFiles = readdirSync(repo);
    assert.equal(rootFiles.some((f) => f.startsWith('straddle-integration-plan.md.previous-')), false);
    assert.equal(rootFiles.some((f) => f.startsWith('straddle-go-live-report.md.previous-')), false);

    // Receipt and generated PR summary reflect completed additive run.
    const receipt = readReceipt(repo);
    assert.equal(receipt.program, 'add');
    assert.equal(receipt.context.addCapability, 'payouts');
    assert.equal(receipt.context.choices, null);
    assert.equal(receipt.state, 'completed');
    assert.match(r.stdout, /Capability\s+Payouts \(payouts\)/);
    assert.ok(!r.stdout.includes('\x1b['), 'stdout must not contain raw ANSI escapes');
    const summaryMd = readFileSync(join(repo, 'straddle-pr-summary.md'), 'utf8');
    assert.match(summaryMd, /- Status: Complete/);
    assert.match(summaryMd, /- Program: `add`/);
    assert.match(summaryMd, /`straddle-add-plan\.md`: Approved/);
    assert.match(summaryMd, /matches approved plan/);
    assert.ok(summaryMd.includes('11111111-2222-4333-8444-555555555555'));
  });

  test('wizard add validates CLI arguments and flags, refuses greenfield repos, and offers optional webhooks for Polling Endpoints', async () => {
    const repo = existingStraddleRepo();
    const claude = fakeClaude();

    // Unknown capability exits 2 listing all available capabilities without launching an agent.
    const bad = await runWizard(['add', 'bogus'], { cwd: repo, claude });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Unknown capability "bogus"/);
    for (const cap of ['charges', 'payouts', 'bridge', 'paykeys', 'embed', 'webhooks', 'returns']) {
      assert.match(bad.stderr, new RegExp(`\\b${cap}\\b`));
    }
    assert.equal(launches(claude).length, 0);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);

    // ANSI in unknown capability arg is sanitized.
    const ansi = await runWizard(['add', '\x1b[31mbogus\x1b[0m'], { cwd: repo, claude });
    assert.equal(ansi.code, 2);
    assert.ok(!ansi.stderr.includes('\x1b['), 'stderr must strip ANSI');

    // Unsupported flags fail fast with exit 2 and zero agent launches.
    for (const flagArgs of [['--fix'], ['--base', 'main'], ['--json'], ['--dry-run']]) {
      const res = await runWizard(['add', 'payouts', ...flagArgs], { cwd: repo, claude });
      assert.equal(res.code, 2, `expected exit 2 for ${flagArgs.join(' ')}`);
      assert.equal(launches(claude).length, 0);
    }

    // Greenfield repo (no Straddle SDK or API usage) exits 1 cleanly pointing to `wizard` without creating files.
    const green = nextRepo();
    const greenRes = await runWizard(['add', 'payouts', '--client', 'claude', '--mode', 'auto'], { cwd: green, claude, env: CONFIGURED });
    assert.equal(greenRes.code, 1);
    assert.match(greenRes.stdout, /No existing Straddle integration was detected/);
    assert.match(greenRes.stdout, /Run `straddle-wizard` for greenfield onboarding/);
    assert.equal(launches(claude).length, 0);
    assert.equal(existsSync(join(green, '.straddle-wizard')), false);

    // An event consumer can add push delivery without repeating Day-0 choices.
    const pollingRepo = tempDir('add-polling-repo');
    writeFiles(pollingRepo, {
      'package.json': JSON.stringify({ name: 'shop', dependencies: { '@straddlecom/straddle': '^1.0.4', express: '4.21.0' } }),
      'src/charges.ts': "import Straddle from '@straddlecom/straddle';\nconst s = new Straddle();\nexport const run = () => s.charges.create({ amount: 100 });\nexport const poll = () => s.events.list();\n",
    });
    const webhookDraft = makeAddPlan('webhooks', 'src/webhooks.ts', false);
    const pollingClaude = fakeClaude();
    pollingClaude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '05-handoff'],
        writes: [{ path: 'straddle-add-plan.md', content: webhookDraft.draft }],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    // Missing order for charges+polling: 1=Payouts, 2=Bridge, 3=Paykeys, 4=Embed accounts, 5=Webhooks, 6=Returns and reversals, 7=Charges (already detected).
    const pickRes = await runWizard(['add', '--client', 'claude', '--mode', 'auto'], {
      cwd: pollingRepo,
      claude: pollingClaude,
      env: CONFIGURED,
      input: ['5', '1'],
    });
    assert.equal(pickRes.code, 0, pickRes.stdout + pickRes.stderr);
    assert.match(pickRes.stdout, /5\) Webhooks.*optional; Polling Endpoint already detected in this repo/);
    assert.match(pickRes.stdout, /7\) Charges \(already detected\)/);
    assert.doesNotMatch(pickRes.stdout, /What do you want to build\?/);
    const pickedReceipt = readReceipt(pollingRepo);
    assert.equal(pickedReceipt.program, 'add');
    assert.equal(pickedReceipt.context.addCapability, 'webhooks');
    assert.match(launches(pollingClaude)[0]!.at(-1)!, /Polling Endpoint.*only if.*real-time push/);
  });

  test('wizard add enforces additive plan approval across Draft, modified-after-approval, symlinked plan, missing Sandbox config, and resumes cleanly', async () => {
    const repo = realpathSync(existingStraddleRepo({
      'straddle-integration-plan.md': APPROVED_PLAN,
    }));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const addPlan = makeAddPlan('payouts', 'src/payouts.ts', true);

    // 1. Phase 1 writes Draft (unapproved) -> exits 0 (ready), NEVER starts Integrate/Test.
    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff'],
        writes: [{ path: 'straddle-add-plan.md', content: addPlan.draft }],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const draftRun = await runWizard(['add', 'payouts', '--client', 'claude', '--mode', 'auto'], {
      cwd: repo,
      claude,
      env: CONFIGURED,
      input: ['1', '1'],
    });
    assert.equal(draftRun.code, 0, draftRun.stdout + draftRun.stderr);
    assert.equal(launches(claude).length, 1);
    assert.equal(readReceipt(repo).state, 'ready');
    assert.match(draftRun.stdout, /straddle-add-plan\.md is not approved \(Plan state: Draft\)/);

    // 2. Modified-after-approval plan: wizard resume stays at Plan (--gate '') and blocks without launching Integrate.
    const tampered = addPlan.text.replace('src/payouts.ts', 'src/tampered.ts');
    writeFiles(repo, { 'straddle-add-plan.md': tampered });
    const claudeTampered = fakeClaude();
    claudeTampered.sessions({
      'straddle-plan': {
        steps: ['05-handoff'],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const tamperedResume = await runWizard(['resume'], { cwd: repo, claude: claudeTampered, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(tamperedResume.code, 1, tamperedResume.stdout + tamperedResume.stderr);
    assert.equal(launches(claudeTampered).length, 1);
    assert.match(tamperedResume.stdout, /the plan changed after you approved it/);
    assert.equal(readReceipt(repo).state, 'blocked');

    // 3. Symlinked straddle-add-plan.md: wizard resume refuses symlink and blocks without launching Integrate.
    const outside = join(tempDir('add-plan-sym'), 'evil-plan.md');
    writeFileSync(outside, addPlan.text);
    rmSync(join(repo, 'straddle-add-plan.md'));
    symlinkSync(outside, join(repo, 'straddle-add-plan.md'));
    const claudeSym = fakeClaude();
    claudeSym.sessions({
      'straddle-plan': {
        steps: ['05-handoff'],
        text: handoff('straddle-plan', 'draft'),
      },
    });
    const symResume = await runWizard(['resume'], { cwd: repo, claude: claudeSym, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(symResume.code, 1, symResume.stdout + symResume.stderr);
    assert.equal(launches(claudeSym).length, 1);
    assert.match(symResume.stdout, /it's a symlink/);
    assert.equal(readReceipt(repo).state, 'blocked');

    // 4. Valid approved plan WITHOUT Sandbox config: wizard resume blocks at Integrate with ZERO agent launches.
    rmSync(join(repo, 'straddle-add-plan.md'));
    writeFiles(repo, { 'straddle-add-plan.md': addPlan.text });
    const claudeNoEnv = fakeClaude();
    const noEnvResume = await runWizard(['resume'], { cwd: repo, claude: claudeNoEnv, input: ['1'] });
    assert.equal(noEnvResume.code, 1, noEnvResume.stdout + noEnvResume.stderr);
    assert.equal(launches(claudeNoEnv).length, 0);
    assert.match(noEnvResume.stdout, /Configuration error:/);
    assert.equal(readReceipt(repo).state, 'blocked');

    // 5. With Sandbox config restored, wizard resume runs Phase 2 directly and rejects a review bound to INTEGRATION_PLAN's hash.
    const claudeFinish = fakeClaude();
    claudeFinish.sessions({
      'straddle-integrate': {
        steps: ['01-begin', '07-handoff'],
        writes: [
          { path: 'src/payouts.ts', content: 'export const ok = true;\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(addPlan.hash, 'src/payouts.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['01-begin', '06-evidence'],
        writes: [{ path: 'straddle-add-test-evidence.md', content: makeAddEvidence(addPlan.hash) }],
        text: handoff('straddle-test', 'passed'),
      },
      // Wrong plan hash (greenfield PLAN_HASH instead of ADD_PLAN hash): must NOT be saved as straddle-payment-review.md.
      'straddle-payment-review': auditReviewScript(PLAN_HASH, 'clean'),
    });
    const okResume = await runWizard(['resume'], {
      cwd: repo,
      claude: claudeFinish,
      env: { ...CONFIGURED, ...WITH_REVIEW },
      input: ['1', '1'],
    });
    assert.equal(okResume.code, 0, okResume.stdout + okResume.stderr);
    assert.equal(launches(claudeFinish).length, 2, 'Phase 2 + Phase 3 review');
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false, 'wrong Plan hash must not be saved');
    assert.match(okResume.stdout, /Payment review incomplete \(the report's Plan hash isn't the current plan's\)/);
    assert.equal(readReceipt(repo).context.addCapability, 'payouts');
    assert.equal(readFileSync(join(repo, 'straddle-integration-plan.md'), 'utf8'), APPROVED_PLAN);
  });

  test('wizard add skips payment review gracefully on non-git repos and bundles without review, supports Manual mode, and handles Ctrl-C during review', async () => {
    // 1. Non-git repo skips payment review with actionable `wizard review --base <ref>` guidance.
    const nonGitRepo = realpathSync(existingStraddleRepo());
    const returnsPlan = makeAddPlan('returns', 'src/returns.ts', true);
    const nonGitClaude = fakeClaude();
    nonGitClaude.sessions({
      'straddle-plan': {
        steps: ['05-handoff', '06-show-me'],
        writes: [{ path: 'straddle-add-plan.md', content: returnsPlan.text }],
        text: handoff('straddle-plan', 'draft'),
      },
      'straddle-integrate': {
        steps: ['07-handoff'],
        writes: [
          { path: 'src/returns.ts', content: 'export const onReturn = () => true;\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(returnsPlan.hash, 'src/returns.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['06-evidence'],
        writes: [{ path: 'straddle-add-test-evidence.md', content: makeAddEvidence(returnsPlan.hash) }],
        text: handoff('straddle-test', 'passed'),
      },
    });
    const nonGit = await runWizard(['add', 'returns', '--client', 'claude', '--mode', 'auto'], {
      cwd: nonGitRepo,
      claude: nonGitClaude,
      env: { ...CONFIGURED, ...WITH_REVIEW },
      input: ['1', '1', '1'],
    });
    assert.equal(nonGit.code, 0, nonGit.stdout + nonGit.stderr);
    assert.equal(launches(nonGitClaude).length, 2);
    assert.match(nonGit.stdout, /Payment review skipped/);
    assert.match(nonGit.stdout, /straddle-wizard review --base <ref>/);

    // 2. Git repo with a bundle lacking straddle-payment-review also skips review cleanly with guidance.
    const noReviewRepo = realpathSync(existingStraddleRepo());
    spawnSync('git', ['init', '-q'], { cwd: noReviewRepo });
    const paykeysApproved = makeAddPlan('paykeys', 'src/paykeys.ts', true);
    const noReviewClaude = fakeClaude();
    noReviewClaude.sessions({
      'straddle-plan': {
        steps: ['05-handoff', '06-show-me'],
        writes: [{ path: 'straddle-add-plan.md', content: paykeysApproved.text }],
        text: handoff('straddle-plan', 'draft'),
      },
      'straddle-integrate': {
        steps: ['07-handoff'],
        writes: [
          { path: 'src/paykeys.ts', content: 'export const listPaykeys = () => [];\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(paykeysApproved.hash, 'src/paykeys.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['06-evidence'],
        writes: [{ path: 'straddle-add-test-evidence.md', content: makeAddEvidence(paykeysApproved.hash) }],
        text: handoff('straddle-test', 'passed'),
      },
    });
    const noReviewRes = await runWizard(['add', 'paykeys', '--client', 'claude', '--mode', 'auto'], {
      cwd: noReviewRepo,
      claude: noReviewClaude,
      env: CONFIGURED,
      input: ['1', '1', '1'],
    });
    assert.equal(noReviewRes.code, 0, noReviewRes.stdout + noReviewRes.stderr);
    assert.equal(launches(noReviewClaude).length, 2);
    assert.match(noReviewRes.stdout, /does not include straddle-payment-review/);
    assert.match(noReviewRes.stdout, /straddle-wizard review --base <ref>/);

    // 3. Manual mode: status --json keeps Phase 1 paste while ADD_PLAN is Draft, withholds Phase 2 without Sandbox config, and emits Phase 2 once approved and configured.
    const manualRepo = existingStraddleRepo();
    const paykeysPlan = makeAddPlan('paykeys', 'src/paykeys.ts', false);
    const manualStart = await runWizard(['add', 'paykeys', '--client', 'claude', '--mode', 'manual'], {
      cwd: manualRepo,
      env: CONFIGURED,
      input: ['1', '2'], // Continue -> Stop here (handed off at Plan)
    });
    assert.equal(manualStart.code, 0, manualStart.stdout + manualStart.stderr);
    writeFiles(manualRepo, { 'straddle-add-plan.md': paykeysPlan.draft });
    const statusDraft = JSON.parse((await runWizard(['status', '--json'], { cwd: manualRepo, env: CONFIGURED })).stdout).run;
    assert.match(statusDraft.paste, /Straddle Wizard program: straddle-plan\./);
    assert.doesNotMatch(statusDraft.paste, /straddle-integrate/);
    writeFiles(manualRepo, { 'straddle-add-plan.md': paykeysApproved.text });
    const statusNoEnv = JSON.parse((await runWizard(['status', '--json'], { cwd: manualRepo })).stdout).run;
    assert.equal(statusNoEnv.paste, null);
    const statusReady = JSON.parse((await runWizard(['status', '--json'], { cwd: manualRepo, env: CONFIGURED })).stdout).run;
    assert.match(statusReady.paste, /Straddle Wizard program: straddle-integrate → straddle-test\./);

    // 4. Ctrl-C during post-add payment review stops reviewer child cleanly and preserves additive edits.
    const ctrlcRepo = realpathSync(existingStraddleRepo());
    spawnSync('git', ['init', '-q'], { cwd: ctrlcRepo });
    const ctrlcPlan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const marker = `zqaddreview${process.pid}`;
    const ctrlcClaude = fakeClaude();
    ctrlcClaude.sessions({
      'straddle-plan': {
        steps: ['05-handoff', '06-show-me'],
        writes: [{ path: 'straddle-add-plan.md', content: ctrlcPlan.text }],
        text: handoff('straddle-plan', 'draft'),
      },
      'straddle-integrate': {
        steps: ['07-handoff'],
        writes: [
          { path: 'src/payouts.ts', content: 'export const addedPayout = true;\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(ctrlcPlan.hash, 'src/payouts.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['06-evidence'],
        writes: [{ path: 'straddle-add-test-evidence.md', content: makeAddEvidence(ctrlcPlan.hash) }],
        text: handoff('straddle-test', 'passed'),
      },
      'straddle-payment-review': { ...auditReviewScript('{{PLAN_HASH}}', 'clean'), hang: marker },
    });
    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'add', 'payouts', '--client', 'claude', '--mode', 'auto'], {
      cwd: ctrlcRepo,
      env: {
        PATH: [ctrlcClaude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        HOME: ctrlcRepo,
        NO_COLOR: '1',
        STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
        FAKE_CLAUDE_STATE: ctrlcClaude.state,
        ...CONFIGURED,
        ...WITH_REVIEW,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    const working = Promise.withResolvers<void>();
    child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('fake agent working')) working.resolve(); });
    child.stdin.end(['1', '1', '1'].join('\n') + '\n');
    const closed = Promise.withResolvers<number | null>();
    child.on('close', (code) => { working.resolve(); closed.resolve(code); });
    await working.promise;
    assert.equal(spawnSync('pgrep', ['-f', marker]).status, 0, `payment review never started:\n${stdout}`);
    child.kill('SIGINT');
    assert.equal(await closed.promise, 130, stdout);
    assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0, "the reviewer's child is still running");
    assert.match(stdout, /Stopping the payment review/);
    assert.match(stdout, /Payment review cancelled/);
    assert.match(readFileSync(join(ctrlcRepo, 'src/payouts.ts'), 'utf8'), /addedPayout = true/);
    assert.equal(existsSync(join(ctrlcRepo, 'straddle-payment-review.md')), false);
    assert.equal(readReceipt(ctrlcRepo).state, 'aborted');
  });

  test('receiptless resume runs the additive build in Cursor and warns about prior contract changes', async () => {
    const plan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const repo = existingStraddleRepo({ 'straddle-integration-plan.md': APPROVED_PLAN, 'straddle-add-plan.md': plan.text });
    const cursor = fakeClients('✓ Logged in as dev@example.com');
    const bin = join(cursor.env.PATH.split(':')[0]!, 'cursor-agent');
    writeFileSync(bin, readFileSync(bin, 'utf8') + `if [ "$1" = --workspace ]; then
  echo 'Prior report was created' > "$2/straddle-integration-report.md"
  cat > "$2/straddle-add-report.md" <<'REPORT'
${makeAddReport(plan.hash, 'src/payouts.ts')}
REPORT
  cat > "$2/straddle-add-test-evidence.md" <<'EVIDENCE'
${makeAddEvidence(plan.hash)}
EVIDENCE
fi\n`);
    const result = await runWizard(['resume', '--client', 'cursor', '--mode', 'auto'], { cwd: repo, env: { ...cursor.env, ...WITH_REVIEW }, input: ['1', '1'] });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(readReceipt(repo).context.addCapability, 'payouts');
    assert.match(result.stdout, /Warning: prior contract files changed[^\n]*straddle-integration-report\.md/);
    assert.match(result.stdout, /Payment review skipped \(payment review runs in Claude Code or Codex, not Cursor\)/);
    assert.equal(readFileSync(join(repo, 'straddle-integration-plan.md'), 'utf8'), APPROVED_PLAN);
  });

  test('Manual add checks prior contracts on immediate and deferred returns and finishes without replaying Test', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = existingStraddleRepo({ 'straddle-integration-plan.md': APPROVED_PLAN });
    const plan = makeAddPlan('returns', 'src/returns.ts', true);
    const env = { ...WITH_REVIEW, HOME: repo, PATH: dirname(process.execPath), STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases' };
    let screen = '';
    const output = Object.assign(new PassThrough(), {
      write: (chunk: string) => {
        screen += chunk;
        if (chunk.includes('Straddle Wizard program: straddle-plan.')) {
          writeFiles(repo, { 'straddle-add-plan.md': plan.text, 'straddle-integration-plan.md': '# Changed during planning' });
        }
        return true;
      }
    });
    const answers = new PassThrough();
    answers.end('1\n1\n2\n'); // Confirm, return from planning, then leave the build handoff open.
    const code = await start('add', { repo, env, io: new Prompter(answers, output), bundlePath: SKILLS_SOURCE, client: 'codex', mode: 'manual', exclude: [], addCapability: 'returns', offerLog: false });
    assert.equal(code, 0, screen);
    assert.match(screen, /Warning: prior contract files changed[^\n]*straddle-integration-plan\.md/);
    assert.match(screen, /Straddle Wizard program: straddle-integrate → straddle-test/);
    writeFiles(repo, {
      'straddle-test-evidence.md': '# Changed outside Wizard',
      'straddle-add-report.md': makeAddReport(plan.hash, 'src/returns.ts'),
      'straddle-add-test-evidence.md': makeAddEvidence(plan.hash),
    });
    const back = await runWizard(['resume'], { cwd: repo, env, input: ['1'] });
    assert.equal(back.code, 0, back.stdout + back.stderr);
    assert.match(back.stdout, /Warning: prior contract files changed[^\n]*straddle-test-evidence\.md/);
    assert.match(back.stdout, /Payment review skipped \(in-session payment review runs in Manual Claude Code, not Manual Codex\)/);
    assert.equal(readReceipt(repo).state, 'completed');
    assert.doesNotMatch(back.stdout, /Use an existing Codex session/);
  });

  test('receiptless add reuses the target, but approval for a different capability never opens the build', async () => {
    const plan = makeAddPlan('payouts', '\x1b[1msrc/payouts.ts\x1b[0m', true);
    const repo = existingStraddleRepo({ 'straddle-add-plan.md': plan.text });
    const r = await runWizard(['add', '--client', 'claude', '--mode', 'manual'], { cwd: repo, env: CONFIGURED, input: ['1', '1', '2'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /Which Straddle capability do you want to add|\x1b/);
    assert.match(r.stdout, /Straddle Wizard program: straddle-integrate → straddle-test/);
    const saved = readReceipt(repo);
    assert.equal(saved.context.addCapability, 'payouts');
    saved.context.addCapability = 'returns';
    saveReceipt(saved);
    const status = await runWizard(['status', '--json'], { cwd: repo, env: CONFIGURED });
    const paste = JSON.parse(status.stdout).run.paste;
    assert.match(paste, /Straddle Wizard program: straddle-plan\./);
    assert.doesNotMatch(paste, /Straddle Wizard program: straddle-integrate/);
  });

  test('receiptless recovery at Test never labels already-implemented code a pre-implementation baseline', async () => {
    const plan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const repo = existingStraddleRepo({
      'straddle-add-plan.md': plan.text,
      'straddle-add-report.md': makeAddReport(plan.hash, 'src/payouts.ts'),
      'src/payouts.ts': 'export const alreadyImplemented = true;\n',
    });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const r = await runWizard(['resume', '--client', 'claude', '--mode', 'manual'], { cwd: repo, env: WITH_REVIEW, input: ['1', '2'] });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Straddle Wizard program: straddle-test\./);
    assert.match(r.stdout, /no baseline from its first session/);
    assert.equal(existsSync(join(repo, '.straddle-wizard', 'session-baseline.json')), false);
  });

  test('a new additive approval ignores an older blocked handoff but still requires Sandbox before build', async () => {
    const repo = existingStraddleRepo();
    const plan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const saved = newReceipt({ repo, program: 'add', pid: process.pid });
    saved.context.addCapability = 'payouts';
    saved.client = 'claude';
    saved.mode = 'auto';
    saveReceipt(saved);
    appendEvents(join(repo, '.straddle-wizard', 'events.jsonl'), [{ at: '2026-01-01T00:00:00Z', kind: 'marker', key: 'old:0', marker: { kind: 'handoff', skill: 'straddle-plan', status: 'blocked' } }]);
    const claude = fakeClaude();
    claude.sessions({ 'straddle-plan': { writes: [{ path: 'straddle-add-plan.md', content: plan.text }] } });
    const result = await runWizard(['resume'], { cwd: repo, claude, input: ['1', '1'] });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(readReceipt(repo).stateReason, /configuration error: STRADDLE_API_KEY is not set/);
    assert.equal(launches(claude).length, 1);
  });

  async function withUpgradeFixtureServer<T>(
    run: (urls: { registryUrl: string; releasesUrl: string; changelogUrl: string; requests: string[] }) => Promise<T>,
  ): Promise<T> {
    const requests: string[] = [];
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<entry>
  <id>tag:github.com,2008:Repository/1/v1.1.0</id>
  <updated>2026-11-01T12:00:00Z</updated>
  <link rel="alternate" type="text/html" href="https://github.com/straddle-build/straddle-typescript/releases/tag/v1.1.0"/>
  <title>v1.1.0</title>
  <content type="html">&lt;h3&gt;⚠ BREAKING CHANGES&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;charges: error response types updated to use error.items&lt;/li&gt;&lt;/ul&gt;&lt;h3&gt;Features&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;Added typed balance_check helpers&lt;/li&gt;&lt;/ul&gt;</content>
</entry>
</feed>`;
    const changelog = `
# Changelog

**November 2, 2026**

**Charge Balance Check**

Enable \`config.balance_check\` on charges before submitting ACH debits.

**October 15, 2026**

**Return Recovery and Resubmits**

Recover R01/R09 returns with \`resubmitCharge\` and lift eligible R29 blocks via \`unblockPaykey\`.
`;
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.url === '/@straddlecom/straddle/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '1.1.0' }));
        return;
      }
      if (req.url === '/releases.atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' });
        res.end(atom);
        return;
      }
      if (req.url === '/changelog.md') {
        res.writeHead(200, { 'content-type': 'text/markdown' });
        res.end(changelog);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      return await run({
        registryUrl: base,
        releasesUrl: `${base}/releases.atom`,
        changelogUrl: `${base}/changelog.md`,
        requests,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  test('direct upgrade keeps the styled audit and Done choice out of the alternate screen', { skip: !canRunTuiTests() }, async t => {
    const repo = nextRepo();
    writeFiles(repo, { 'package.json': '{"dependencies":{"@straddlecom/straddle":"1.0.4"}}' });
    const { code, stdout, stderr } = await runNamedCli(t, repo, ['upgrade'], {}, [
      [/Done \(leave repository unchanged\)/, '\r'],
    ]);
    assert.equal(code, 0, stderr + stripAnsi(stdout));
    assert.doesNotMatch(stdout, /\x1b\[\?1049h/);
    assert.match(stdout, /\x1b\[[\d;]+mStraddle Upgrade Audit/);
    assert.match(stripAnsi(stdout), /Up to date +Straddle Upgrade Audit[^]*Done\. No files were created or modified/);
    assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
  });

  test('wizard upgrade --json, offline fallback, Done read-only exit, and non-Straddle repo guard', async () => {
    const repo = existingStraddleRepo();
    const claude = fakeClaude();
    const cacheHome = tempDir('upgrade-json-cache');
    const beforeFiles = readdirSync(repo).sort();

    await withUpgradeFixtureServer(async ({ registryUrl, releasesUrl, changelogUrl, requests }) => {
      const res = await runWizard(['upgrade', '--json'], {
        cwd: repo,
        claude,
        env: {
          XDG_CACHE_HOME: cacheHome,
          STRADDLE_WIZARD_OFFLINE: '',
          STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
          STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
          STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
        },
      });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.equal(res.stdout.trimStart().startsWith('{'), true, 'stdout must be pure JSON with zero splash');
      const report = JSON.parse(res.stdout);
      assert.equal(report.sdk.packageName, '@straddlecom/straddle');
      assert.equal(report.sdk.installedVersion, '1.0.4');
      assert.equal(report.sdk.latestVersion, '1.1.0');
      assert.equal(report.sdk.status, 'minor-available');
      assert.equal(report.canApplyUpgrade, true);
      assert.equal(report.sources.registry.source, 'live');
      assert.equal(report.sources.releases.source, 'live');
      assert.equal(report.sources.changelog.source, 'live');
      assert.ok(report.requiredChanges.some((item: { id: string }) => item.id === 'sdk-breaking-1.1.0'));
      assert.ok(report.requiredChanges.some((item: { id: string }) => item.id === 'bridge-onsuccess-review'));
      assert.ok(report.optionalFeatures.some((item: { addCapability: string | null }) => item.addCapability === 'payouts'));
      assert.ok(report.optionalFeatures.some((item: { addCapability: string | null }) => item.addCapability === 'returns'));
      assert.ok(requests.includes('/@straddlecom/straddle/latest'));
      assert.equal(launches(claude).length, 0);
      assert.deepEqual(readdirSync(repo).sort(), beforeFiles);
      assert.equal(existsSync(join(repo, '.straddle-wizard')), false);
      assert.equal(existsSync(join(repo, 'straddle-upgrade-report.md')), false);

      // Interactive Done leaves the repository untouched and launches no agent.
      const doneRun = await runWizard(['upgrade'], {
        cwd: repo,
        claude,
        env: {
          XDG_CACHE_HOME: cacheHome,
          STRADDLE_WIZARD_OFFLINE: '',
          STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
          STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
          STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
        },
        input: ['3'],
      });
      assert.equal(doneRun.code, 0, doneRun.stdout + doneRun.stderr);
      assert.match(doneRun.stdout, /Straddle Upgrade Audit/);
      assert.match(doneRun.stdout, /1\) Apply guided SDK upgrade/);
      assert.match(doneRun.stdout, /2\) Add a missing feature/);
      assert.match(doneRun.stdout, /3\) Done \(leave repository unchanged\)/);
      assert.match(doneRun.stdout, /Done\. No files were created or modified\./);
      assert.equal(launches(claude).length, 0);
      assert.deepEqual(readdirSync(repo).sort(), beforeFiles);
    });

    // Cold offline fallback reports explicit provenance and warnings cleanly without crashing.
    const coldCache = tempDir('upgrade-cold-cache');
    const offlineRes = await runWizard(['upgrade'], {
      cwd: repo,
      claude,
      env: { XDG_CACHE_HOME: coldCache, STRADDLE_WIZARD_OFFLINE: '1' },
      input: ['2'],
    });
    assert.equal(offlineRes.code, 0, offlineRes.stdout + offlineRes.stderr);
    assert.match(offlineRes.stdout, /Registry: bundle/);
    assert.match(offlineRes.stdout, /Warnings:/);
    assert.match(offlineRes.stdout, /offline mode enabled/);
    assert.equal(launches(claude).length, 0);
    assert.deepEqual(readdirSync(repo).sort(), beforeFiles);

    // Non-Straddle greenfield repo exits 1 cleanly and suggests `wizard`.
    const green = nextRepo();
    const greenRes = await runWizard(['upgrade'], {
      cwd: green,
      claude,
      env: { XDG_CACHE_HOME: coldCache, STRADDLE_WIZARD_OFFLINE: '1' },
    });
    assert.equal(greenRes.code, 1, greenRes.stdout + greenRes.stderr);
    assert.match(greenRes.stdout, /No existing Straddle integration was detected/);
    assert.match(greenRes.stdout, /Run `straddle-wizard` for greenfield onboarding/);
    assert.equal(launches(claude).length, 0);
    assert.equal(existsSync(join(green, '.straddle-wizard')), false);
  });

  test('wizard upgrade honors saved and current exclusions before reading source, SDK metadata and lockfiles', async () => {
    const sdkMetadata = 'node_modules/@straddlecom/straddle/package.json';
    const privateSource = 'private/payouts.ts';
    const repo = existingStraddleRepo({
      'package.json': '{"dependencies":{"@straddlecom/straddle":"^1.0.0"}}',
      [sdkMetadata]: '{"version":"8.0.0"}',
      'package-lock.json': '{"packages":{"node_modules/@straddlecom/straddle":{"version":"7.0.0"}}}',
      [privateSource]: "import Straddle from '@straddlecom/straddle'; client.payouts.create();",
    });
    const saved = newReceipt({ repo, program: 'audit', pid: process.pid });
    saved.exclude = ['private', 'node_modules'];
    saveReceipt(saved);
    const paths = [sdkMetadata, 'package-lock.json', privateSource].map((file) => join(repo, file));
    for (const json of [true, false]) {
      for (const path of paths) utimesSync(path, 1, 1);
      const args = ['upgrade', '--exclude', 'package-lock.json', ...(json ? ['--json'] : ['--client', 'codex', '--mode', 'manual'])];
      const result = await runWizard(args, { cwd: repo, input: json ? [] : ['1', '2'] });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      for (const path of paths) assert.equal(statSync(path).atimeMs, 1000, `opened ${path}`);
      if (json) {
        const report = JSON.parse(result.stdout);
        assert.equal(report.sdk.installedVersion, '1.0.0');
        assert.ok(!report.detectedCapabilities.includes('payouts'));
      } else {
        assert.deepEqual(readReceipt(repo).exclude, ['private', 'node_modules', 'package-lock.json']);
      }
    }
  });

  test('wizard upgrade recommends the corrected language SDK for a direct HTTP integration', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'src/pay.ts': 'fetch("https://sandbox.straddle.com/v1/charges");' });
    const result = await runWizard([], { cwd: repo, input: ['8', '1', '3', '4', '3'] });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pip install --upgrade "straddle/);
    assert.doesNotMatch(result.stdout, /npm install @straddlecom\/straddle/);
  });

  test('wizard upgrade stops without payment review on a failed, aborted or missing agent handoff', async () => {
    const skill = 'straddle-best-practices';
    for (const [script, code, state, reason] of [
      [{ text: handoff(skill, 'blocked') }, 1, 'blocked', /handoff status: blocked/],
      [{ text: handoff(skill, 'complete'), exit: 7 }, 1, 'blocked', /exited with code 7/],
      [{ text: `STRADDLE_ABORT {"skill":"${skill}","reason":"developer stopped"}` }, 130, 'aborted', /developer stopped/],
      [{ text: 'Stopped before running local tests.' }, 1, 'blocked', /no completion handoff/],
    ] as const) {
      const repo = existingStraddleRepo({ 'package.json': '{"dependencies":{"@straddlecom/straddle":"1.0.0"}}' });
      assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
      const claude = fakeClaude();
      claude.sessions({ [skill]: script });
      const result = await runWizard(['upgrade', '--client', 'claude', '--mode', 'auto'], { cwd: repo, claude, env: WITH_REVIEW, input: ['1'] });
      assert.equal(result.code, code, result.stdout + result.stderr);
      const saved = readReceipt(repo);
      assert.equal(saved.state, state);
      assert.match(saved.stateReason, reason);
      assert.match(result.stdout, /Payment review\s+skipped/);
      assert.equal(launches(claude).length, 1);
      assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    }
  });

  for (const mode of ['manual', 'auto']) {
    test(`guided SDK upgrade shows configuration and privacy before continuing in ${mode} mode`, async () => {
      const repo = existingStraddleRepo({ 'package.json': '{"dependencies":{"@straddlecom/straddle":"1.0.0"}}' });
      const claude = fakeClaude();
      claude.setState({ marketplace: SKILLS_SOURCE, installed: true });
      const result = await runWizard(['upgrade', '--plain', '--client', 'claude', '--mode', mode], {
        cwd: repo, claude, env: WITH_REVIEW, tty: true, input: ['1', 'd', 'p', '2'],
      });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Configuration details\n\s+Checking Claude Code[\s\S]*Skill bundle:[\s\S]*API MCP:/);
      assert.match(result.stdout, /Privacy and data\n\s+I read package\.json/);
      assert.equal(readReceipt(repo).state, 'ready');
      assert.deepEqual(launches(claude), []);
    });
  }

  test('wizard upgrade Manual Stop here leaves work in place and never offers a generic skill on resume', async () => {
    const repo = existingStraddleRepo({ 'package.json': '{"dependencies":{"@straddlecom/straddle":"1.0.0"}}' });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const claude = fakeClaude();
    claude.setState({ marketplace: SKILLS_SOURCE, installed: true });
    const opts = { cwd: repo, claude, env: WITH_REVIEW };
    const stop = await runWizard(['upgrade', '--client', 'claude', '--mode', 'manual'], { ...opts, input: ['1', '2'] });
    assert.equal(stop.code, 0, stop.stdout + stop.stderr);
    assert.match(stop.stdout, /Payment review\s+skipped \(stopped before payment review\)/);
    const saved = readReceipt(repo);
    assert.equal(saved.state, 'ready');
    assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), false);
    const status = await runWizard(['status', '--json'], opts);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).run.paste, null);
    assert.match(JSON.parse(status.stdout).run.progress, /straddle-wizard upgrade/);
    const resume = await runWizard(['resume', '--mode', 'auto'], { ...opts, input: ['1'] });
    assert.equal(resume.code, 1, resume.stdout + resume.stderr);
    assert.match(resume.stdout, /straddle-wizard upgrade/);
    const start = await runWizard([], { ...opts, input: ['2'] });
    assert.equal(start.code, 130, start.stdout + start.stderr);
    assert.match(start.stdout, /straddle-wizard upgrade/);
    assert.doesNotMatch(start.stdout, /Resume the skill:straddle-best-practices/);
    assert.deepEqual(readReceipt(repo), saved);
    assert.equal(launches(claude).length, 0);
  });

  test('wizard upgrade Apply guided SDK upgrade protects prior and additive contracts, bumps SDK, runs isolated review, and prints before -> after summary', async () => {
    const addPlan = makeAddPlan('payouts', 'src/payouts.ts', true);
    const priorFiles: Record<string, string> = {
      'straddle-setup.md': SETUP_FILE,
      'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-integration-report.md': report('complete'),
      'straddle-test-evidence.md': EVIDENCE,
      'straddle-add-plan.md': addPlan.text,
      'straddle-add-report.md': makeAddReport(addPlan.hash, 'src/payouts.ts'),
      'straddle-add-test-evidence.md': makeAddEvidence(addPlan.hash),
    };
    const repo = realpathSync(existingStraddleRepo(priorFiles));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const cacheHome = tempDir('upgrade-apply-cache');

    const lockfile = (version: string) => JSON.stringify({ packages: { 'node_modules/@straddlecom/straddle': { version } } });
    writeFileSync(join(repo, 'package-lock.json'), lockfile('1.0.4'));

    const claude = fakeClaude();
    claude.sessions({
      'straddle-best-practices': {
        writes: [
          { path: 'straddle-integration-plan.md', content: '# Attempted overwrite of prior plan\n' },
          { path: 'straddle-integration-report.md', content: '# Attempted overwrite of prior report\n' },
          { path: 'straddle-add-plan.md', content: '# Attempted overwrite of additive plan\n' },
          { path: 'straddle-add-report.md', content: '# Attempted overwrite of additive report\n' },
          { path: 'package-lock.json', content: lockfile('1.1.0') },
          { path: 'src/charges.ts', content: "import { straddle } from './straddle';\nexport const charge = () => straddle.charges.create({ amount: 1000, config: { balance_check: 'enabled' } });\n" },
          { path: 'straddle-upgrade-report.md', content: '# Straddle Upgrade Audit Report\n\n- Applied SDK version: 1.1.0\n' },
        ],
        text: handoff('straddle-best-practices', 'complete', ['- [ ] SDK upgraded to 1.1.0 and tests pass.']),
      },
      'straddle-payment-review': auditReviewScript('{{PLAN_HASH}}', 'clean'),
    });

    await withUpgradeFixtureServer(async ({ registryUrl, releasesUrl, changelogUrl }) => {
      const production = await runWizard(['upgrade', '--env', 'production', '--client', 'claude', '--mode', 'auto'], {
        cwd: repo, claude, input: ['1'],
        env: {
          ...WITH_REVIEW, XDG_CACHE_HOME: cacheHome, STRADDLE_WIZARD_OFFLINE: '',
          STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
          STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
          STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
        },
      });
      assert.equal(production.code, 0, production.stdout + production.stderr);
      assert.doesNotMatch(production.stdout, /Apply guided SDK upgrade/);
      assert.deepEqual(launches(claude), []);
      assert.equal(loadReceipt(repo).kind, 'none');
      const r = await runWizard(['upgrade', '--client', 'claude', '--mode', 'auto'], {
        cwd: repo,
        claude,
        env: {
          ...WITH_REVIEW,
          XDG_CACHE_HOME: cacheHome,
          STRADDLE_WIZARD_OFFLINE: '',
          STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
          STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
          STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
        },
        input: ['1'],
      });

      assert.equal(r.code, 0, r.stdout + r.stderr);
      const allLaunches = launches(claude);
      assert.equal(allLaunches.length, 2, `expected upgrade + payment review launches, got ${allLaunches.length}`);
      const [upgradeLaunch, reviewLaunch] = allLaunches;

      // Hook settings enforce --gate straddle-upgrade-report.md and --protect on prior + additive contract files.
      const upgradeSettings = JSON.parse(readFileSync(upgradeLaunch![upgradeLaunch!.indexOf('--settings') + 1]!, 'utf8'));
      const hookCmd = upgradeSettings.hooks.PreToolUse[0].hooks[0].command as string;
      assert.match(hookCmd, /'--gate' 'straddle-upgrade-report\.md'/);
      assert.match(hookCmd, /'--protect' '[^']*straddle-integration-plan\.md[^']*straddle-add-plan\.md/);
      assert.match(upgradeLaunch!.at(-1)!, /Straddle Wizard program: straddle-best-practices\. Start at straddle-best-practices\./);
      assert.match(upgradeLaunch!.at(-1)!, /migrate from @straddlecom\/straddle 1\.0\.4 to @straddlecom\/straddle 1\.1\.0/);

      // Isolated read-only payment review ran and saved straddle-payment-review.md bound to PLAN_HASH.
      assert.deepEqual(reviewLaunch!.slice(0, 4), ['--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep,Skill']);
      assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);
      assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), new RegExp(`^Plan hash: ${PLAN_HASH}$`, 'm'));

      // Prior contract and additive files stayed byte-for-byte intact and denials were reported.
      for (const [name, expected] of Object.entries(priorFiles)) {
        assert.equal(readFileSync(join(repo, name), 'utf8'), expected, `${name} must remain untouched`);
      }
      for (const blocked of ['straddle-integration-plan.md', 'straddle-integration-report.md', 'straddle-add-plan.md', 'straddle-add-report.md']) {
        assert.ok(r.stdout.includes(`Blocked an edit to a prior contract file during straddle-wizard upgrade: ${blocked}`), r.stdout);
      }

      // Upgrade summary reports before -> after SDK, upgrade report, changed files, and payment review.
      assert.match(r.stdout, /Upgrade summary/);
      assert.match(r.stdout, /SDK\s+@straddlecom\/straddle 1\.0\.4 -> @straddlecom\/straddle 1\.1\.0/);
      assert.match(r.stdout, /Upgrade report\s+straddle-upgrade-report\.md/);
      assert.match(r.stdout, /Changed files\s+[^\n]*package-lock\.json/);
      assert.match(r.stdout, /Payment review\s+clean \(saved to straddle-payment-review\.md\)/);
      assert.match(r.stdout, /Payment review in Claude Code[\s\S]*Complete: Guided SDK upgrade[\s\S]*Now: Running read-only payment review in Claude Code[\s\S]*Waiting on you: No — handing control to Claude Code \(read-only\)/);
      assert.doesNotMatch(r.stdout.slice(r.stdout.indexOf('Payment review in Claude Code')), /Complete: Test/);

      // Receipt is valid and readable by `wizard status --json`.
      const saved = readReceipt(repo);
      assert.equal(saved.program, 'skill:straddle-best-practices');
      assert.equal(saved.context.existingGoal, 'upgrade-sdk');
      assert.equal(saved.state, 'completed');
      const statusRes = await runWizard(['status', '--json'], { cwd: repo, claude });
      assert.equal(statusRes.code, 0, statusRes.stdout + statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.run.state, 'completed');
      assert.equal(statusJson.run.program, 'skill:straddle-best-practices');
    });
  });

  test('wizard upgrade hands off a selected missing feature directly into wizard add, and Existing Integration menu option 4 invokes real upgrade flow', async () => {
    const repo = realpathSync(existingStraddleRepo());
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const cacheHome = tempDir('upgrade-add-handoff-cache');
    const payoutsPlan = makeAddPlan('payouts', 'src/payouts.ts', true);

    const claude = fakeClaude();
    claude.sessions({
      'straddle-plan': {
        steps: ['01-decisions', '03-write-plan', '05-handoff', '06-show-me'],
        writes: [{ path: 'straddle-add-plan.md', content: payoutsPlan.text }],
        text: handoff('straddle-plan', 'draft'),
      },
      'straddle-integrate': {
        steps: ['01-begin', '07-handoff'],
        writes: [
          { path: 'src/payouts.ts', content: 'export async function sendPayout() { return { ok: true }; }\n' },
          { path: 'straddle-add-report.md', content: makeAddReport(payoutsPlan.hash, 'src/payouts.ts') },
        ],
        text: handoff('straddle-integrate', 'complete'),
      },
      'straddle-test': {
        steps: ['01-begin', '06-evidence'],
        writes: [{ path: 'straddle-add-test-evidence.md', content: makeAddEvidence(payoutsPlan.hash) }],
        text: handoff('straddle-test', 'passed'),
      },
      'straddle-payment-review': auditReviewScript('{{PLAN_HASH}}', 'clean'),
    });

    await withUpgradeFixtureServer(async ({ registryUrl, releasesUrl, changelogUrl }) => {
      // 2 (Add a missing feature) -> 5 (Back) -> 2 (Add a missing feature) -> 2 (Payouts) -> 1 (Continue) -> 1 (Start Plan) -> 1 (Start Integrate/Test).
      const r = await runWizard(['upgrade', '--client', 'claude', '--mode', 'auto'], {
        cwd: repo,
        claude,
        env: {
          ...CONFIGURED,
          ...WITH_REVIEW,
          XDG_CACHE_HOME: cacheHome,
          STRADDLE_WIZARD_OFFLINE: '',
          STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
          STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
          STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
        },
        input: ['2', '5', '2', '2', '1', '1', '1'],
      });

      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Straddle Upgrade Audit/);
      assert.match(r.stdout, /Which missing feature do you want to add with `straddle-wizard add`\?/);
      assert.doesNotMatch(r.stdout, /What do you want to build\?/);
      assert.equal(existsSync(join(repo, 'straddle-upgrade-report.md')), false);
      assert.equal(existsSync(join(repo, 'src/payouts.ts')), true);
      assert.equal(existsSync(join(repo, 'straddle-payment-review.md')), true);
      assert.match(readFileSync(join(repo, 'straddle-payment-review.md'), 'utf8'), new RegExp(`^Plan hash: ${payoutsPlan.hash}$`, 'm'));
      const saved = readReceipt(repo);
      assert.equal(saved.program, 'add');
      assert.equal(saved.context.addCapability, 'payouts');
      assert.equal(saved.state, 'completed');
    });

    // Existing Integration menu option 4 runs real `wizard upgrade` and can apply a guided SDK upgrade directly.
    const menuRepo = existingStraddleRepo({
      'package.json': JSON.stringify({
        name: 'shop',
        dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.0' },
        devDependencies: { typescript: '5.6.0' },
      }),
    });
    const menuClaude = fakeClaude();
    menuClaude.sessions({
      'straddle-best-practices': {
        writes: [{
          path: 'package.json',
          content: JSON.stringify({
            name: 'shop',
            dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4' },
            devDependencies: { typescript: '5.6.0' },
          }),
        }],
        text: handoff('straddle-best-practices', 'complete'),
      },
    });
    const menuRun = await runWizard(['--client', 'claude', '--mode', 'auto'], {
      cwd: menuRepo,
      claude: menuClaude,
      env: { STRADDLE_WIZARD_OFFLINE: '1' },
      input: ['4', '1'],
    });
    assert.equal(menuRun.code, 0, menuRun.stdout + menuRun.stderr);
    assert.match(menuRun.stdout, /Straddle Upgrade Audit/);
    assert.match(menuRun.stdout, /SDK\s+@straddlecom\/straddle \^1\.0\.0 -> @straddlecom\/straddle \^1\.0\.4/);
    assert.equal(launches(menuClaude).length, 1);
    assert.equal(readReceipt(menuRepo).context.existingGoal, 'upgrade-sdk');
  });

  test('wizard upgrade handles non-git skip, Manual mode with prior-contract warning, symlink refusal, and Ctrl-C during post-upgrade review', upgradeEdgeCases);

  async function upgradeEdgeCases(t: TestContext) {
    t.after(await acquireRunner(t.signal));
    const cacheHome = tempDir('upgrade-edge-cache');

    await withUpgradeFixtureServer(async ({ registryUrl, releasesUrl, changelogUrl }) => {
      const liveEnv = {
        XDG_CACHE_HOME: cacheHome,
        STRADDLE_WIZARD_OFFLINE: '',
        STRADDLE_WIZARD_UPGRADE_REGISTRY_URL: registryUrl,
        STRADDLE_WIZARD_UPGRADE_RELEASES_URL: releasesUrl,
        STRADDLE_WIZARD_UPGRADE_CHANGELOG_URL: changelogUrl,
      };

      // 1. Non-git repo skips payment review cleanly with `wizard review --base <ref>` guidance.
      const nonGitRepo = realpathSync(existingStraddleRepo());
      const nonGitClaude = fakeClaude();
      nonGitClaude.sessions({
        'straddle-best-practices': {
          writes: [{
            path: 'package.json',
            content: JSON.stringify({ name: 'shop', dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.1.0' } }),
          }],
          text: handoff('straddle-best-practices', 'complete'),
        },
      });
      const nonGit = await runWizard(['upgrade', '--client', 'claude', '--mode', 'auto'], {
        cwd: nonGitRepo,
        claude: nonGitClaude,
        env: { ...WITH_REVIEW, ...liveEnv },
        input: ['1'],
      });
      assert.equal(nonGit.code, 0, nonGit.stdout + nonGit.stderr);
      assert.equal(launches(nonGitClaude).length, 1);
      assert.match(nonGit.stdout, /Payment review skipped/);
      assert.match(nonGit.stdout, /straddle-wizard review --base <ref>/);
      assert.match(nonGit.stdout, /SDK\s+@straddlecom\/straddle \^1\.0\.4 -> @straddlecom\/straddle \^1\.1\.0/);

      // 2. Manual mode (Codex) prints handoff, warns if a prior contract changes, and skips unsupported review.
      const manualRepo = existingStraddleRepo({ 'straddle-integration-plan.md': APPROVED_PLAN });
      let screen = '';
      const output = Object.assign(new PassThrough(), {
        write: (chunk: string) => {
          screen += chunk;
          if (chunk.includes('Use the straddle-best-practices skill.')) {
            writeFiles(manualRepo, {
              'package.json': JSON.stringify({ name: 'shop', dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.1.0' } }),
              'straddle-integration-plan.md': '# Mutated outside Claude hooks\n',
            });
          }
          return true;
        },
      });
      const answers = new PassThrough();
      answers.end('1\n1\n'); // 1 (Apply guided SDK upgrade) -> 1 (I'm back)
      const manualCode = await upgrade({
        repo: manualRepo,
        env: {
          ...WITH_REVIEW,
          ...liveEnv,
          HOME: manualRepo,
          PATH: dirname(process.execPath),
          STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
        },
        io: new Prompter(answers, output),
        bundlePath: SKILLS_SOURCE,
        client: 'codex',
        mode: 'manual',
        exclude: [],
        offerLog: false,
      });
      assert.equal(manualCode, 0, screen);
      assert.match(screen, /Use the straddle-best-practices skill\./);
      assert.match(screen, /Warning: prior contract files changed during this upgrade session: straddle-integration-plan\.md/);
      assert.match(screen, /Payment review skipped \(in-session payment review runs in Manual Claude Code, not Manual Codex\)/);
      assert.match(screen, /SDK\s+@straddlecom\/straddle \^1\.0\.4 -> @straddlecom\/straddle \^1\.1\.0/);
      assert.match(screen, /Changed files\s+[^\n]*package\.json/);

      // 2b. Cursor Auto skips payment review cleanly and warns when a prior additive contract changes.
      const cursorPlan = makeAddPlan('returns', 'src/returns.ts', true);
      const cursorRepo = existingStraddleRepo({ 'straddle-add-plan.md': cursorPlan.text });
      const cursor = fakeClients('✓ Logged in as dev@example.com');
      const cursorBin = join(cursor.env.PATH.split(':')[0]!, 'cursor-agent');
      writeFileSync(cursorBin, readFileSync(cursorBin, 'utf8') + `if [ "$1" = --workspace ]; then
    echo '# Mutated additive plan' > "$2/straddle-add-plan.md"
    echo '{"name":"shop","dependencies":{"next":"15.0.0","@straddlecom/straddle":"^1.1.0"}}' > "$2/package.json"
  fi\n`);
      const cursorRes = await runWizard(['upgrade', '--client', 'cursor', '--mode', 'auto'], {
        cwd: cursorRepo,
        env: { ...cursor.env, ...WITH_REVIEW, ...liveEnv },
        input: ['1'],
      });
      assert.equal(cursorRes.code, 0, cursorRes.stdout + cursorRes.stderr);
      assert.match(cursorRes.stdout, /Warning: prior contract files changed during this upgrade session: straddle-add-plan\.md/);
      assert.match(cursorRes.stdout, /Payment review skipped \(payment review runs in Claude Code or Codex, not Cursor\)/);
      assert.match(cursorRes.stdout, /SDK\s+@straddlecom\/straddle \^1\.0\.4 -> @straddlecom\/straddle \^1\.1\.0/);

      // 3. Symlinked straddle-upgrade-report.md is refused cleanly with zero agent launches and untouched target.
      const symRepo = existingStraddleRepo();
      const outside = tempDir('upgrade-sym-outside');
      const target = join(outside, 'precious.md');
      writeFileSync(target, 'KEEP-ME\n');
      symlinkSync(target, join(symRepo, 'straddle-upgrade-report.md'));
      const symClaude = fakeClaude();
      const symRes = await runWizard(['upgrade', '--client', 'claude', '--mode', 'auto'], {
        cwd: symRepo,
        claude: symClaude,
        env: { ...WITH_REVIEW, ...liveEnv },
        input: ['1'],
      });
      assert.equal(symRes.code, 1, symRes.stdout + symRes.stderr);
      assert.match(symRes.stdout, /Cannot write straddle-upgrade-report\.md/);
      assert.equal(launches(symClaude).length, 0);
      assert.equal(readFileSync(target, 'utf8'), 'KEEP-ME\n');

      // 4. Ctrl-C during post-upgrade payment review kills the reviewer child tree and preserves upgrade edits.
      const ctrlcRepo = realpathSync(existingStraddleRepo());
      spawnSync('git', ['init', '-q'], { cwd: ctrlcRepo });
      const marker = `zqupgradereview${process.pid}`;
      const ctrlcClaude = fakeClaude();
      ctrlcClaude.sessions({
        'straddle-best-practices': {
          writes: [{
            path: 'package.json',
            content: JSON.stringify({ name: 'shop', dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.1.0' } }),
          }],
          text: handoff('straddle-best-practices', 'complete'),
        },
        'straddle-payment-review': { ...auditReviewScript('none', 'clean'), hang: marker },
      });
      const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'upgrade', '--client', 'claude', '--mode', 'auto'], {
        cwd: ctrlcRepo,
        env: {
          PATH: [ctrlcClaude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
          HOME: ctrlcRepo,
          NO_COLOR: '1',
          STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
          FAKE_CLAUDE_STATE: ctrlcClaude.state,
          ...WITH_REVIEW,
          ...liveEnv,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      const working = Promise.withResolvers<void>();
      child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('fake agent working')) working.resolve(); });
      child.stdin.end('1\n');
      const closed = Promise.withResolvers<number | null>();
      child.on('close', (code) => { working.resolve(); closed.resolve(code); });
      await working.promise;
      assert.equal(spawnSync('pgrep', ['-f', marker]).status, 0, `payment review never started:\n${stdout}`);
      child.kill('SIGINT');
      assert.equal(await closed.promise, 130, stdout);
      assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0, "the reviewer's child is still running");
      assert.match(stdout, /Stopping the payment review/);
      assert.match(stdout, /Payment review\s+cancelled/);
      assert.match(readFileSync(join(ctrlcRepo, 'package.json'), 'utf8'), /\^1\.1\.0/);
      assert.equal(existsSync(join(ctrlcRepo, 'straddle-payment-review.md')), false);
      assert.equal(readReceipt(ctrlcRepo).state, 'aborted');
    });
  }

  test('See it in Straddle offers CLI live read first and links verified payout, acting account, or safe /payments fallback', async () => {
    const payoutId = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a77';
    const accountId = 'acc_embed_42';
    const cases = [
      {
        name: 'Test payout header with acting account',
        evidence: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: none\nTest payout: ${payoutId}\n\n## Run r1, 2026-12-17\n\n- Status: passed\n- Target: Straddle Sandbox\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| payout | ${payoutId} | po-1 | ${accountId} | paid | SDK | no | created |\n`,
        expected: [
          new RegExp(`Live read\\s+straddle-wizard investigate payout ${payoutId} --env sandbox --account ${accountId}`),
          new RegExp(`Test payout\\s+https://dashboard\\.straddle\\.com/payouts/${payoutId}`),
          new RegExp(`Select Sandbox and account ${accountId} in the Dashboard\\.`),
        ],
        forbidden: [/Production/i, /\/charges\//],
      },
      {
        name: 'a payout without an account uses the run header, never a customer row or a previous run',
        evidence: `# Straddle test evidence\n\nLatest run: r2\nTest charge: none\nTest payout: ${payoutId}\n\n## Run r2, 2026-12-17\n\n- Target: Straddle Sandbox\n- Acting account: acc_run_42\n\n### Server-side resources\n| Resource | ID | Acting account |\n| --- | --- | --- |\n| customer | ${CHARGE} | acc_other |\n| payout | ${payoutId} | platform |\n\n## Run r1, 2026-12-16\n- Acting account: acc_old\n`,
        expected: [
          new RegExp(`Live read\\s+straddle-wizard investigate payout ${payoutId} --env sandbox --account acc_run_42`),
          /Select Sandbox and account acc_run_42 in the Dashboard\./,
        ],
        forbidden: [/acc_other|acc_old|account platform/],
      },
      {
        name: 'UUID case does not change which resource supplies the acting account',
        evidence: `${EVIDENCE}\n- Acting account: acc_run\n\n### Server-side resources\n| Resource | ID | Acting account |\n| --- | --- | --- |\n| customer | ${CHARGE} | acc_other |\n| charge | ${CHARGE.toUpperCase()} | acc_charge |\n`,
        expected: [
          new RegExp(`Live read\\s+straddle-wizard investigate charge ${CHARGE} --env sandbox --account acc_charge`),
          /Select Sandbox and account acc_charge in the Dashboard\./,
        ],
        forbidden: [/acc_other|acc_run/],
      },
      {
        name: 'neither a flag-shaped account nor a previous run can set the live read scope',
        evidence: `${EVIDENCE}\n- Acting account: --help\n\n## Run r0, 2026-09-29\n- Acting account: acc_old\n`,
        expected: [/Select Sandbox and the matching account in the Dashboard\./],
        forbidden: [/--account|--help|acc_old/],
      },
      {
        name: 'a file header cannot promote older evidence when the named run is missing',
        evidence: `${EVIDENCE.replace('Latest run: r1', 'Latest run: r2')}\n- Acting account: acc_old\n`,
        expected: [/Live read\s+straddle-wizard investigate payments --env sandbox/],
        forbidden: [new RegExp(CHARGE), /--account|acc_old|\/charges\//],
      },
      {
        name: 'created payout row in Server-side resources when Test charge is none',
        evidence: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: none\n\n## Run r1, 2026-12-17\n\n- Status: passed\n- Target: Straddle Sandbox\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| payout | \`${payoutId}\` | po-2 | platform | paid | SDK | no | reused |\n`,
        expected: [
          new RegExp(`Live read\\s+straddle-wizard investigate payout ${payoutId} --env sandbox`),
          new RegExp(`Test payout\\s+https://dashboard\\.straddle\\.com/payouts/${payoutId}`),
          /Select Sandbox and the matching account in the Dashboard\./,
        ],
        forbidden: [/account platform/i, /Production/i],
      },
      {
        name: 'unsafe credential-like Test charge falls back to /payments without interpolation',
        evidence: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: sk_test_secret_999\n\n## Run r1, 2026-12-17\n\n- Status: passed\n- Target: Straddle Sandbox\n`,
        expected: [
          /Live read\s+straddle-wizard investigate payments --env sandbox/,
          /Payments\s+https:\/\/dashboard\.straddle\.com\/payments/,
          /Select Sandbox and the matching account in the Dashboard\. Filter or open the payment from the Payments list\./,
        ],
        forbidden: [/sk_test_secret_999/, /\/charges\//, /Production/i],
      },
      {
        name: 'non-UUID personal name or token falls back to /payments without interpolation',
        evidence: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: Alice-Smith\nTest payout: eyJhbGciOiJIUzI1NiJ9\n\n## Run r1, 2026-12-17\n\n- Status: passed\n- Target: Straddle Sandbox\n`,
        expected: [
          /Live read\s+straddle-wizard investigate payments --env sandbox/,
          /Payments\s+https:\/\/dashboard\.straddle\.com\/payments/,
          /Select Sandbox and the matching account in the Dashboard\. Filter or open the payment from the Payments list\./,
        ],
        forbidden: [/Alice-Smith/, /eyJhbGciOiJIUzI1NiJ9/, /\/(?:charges|payouts)\//, /Production/i],
      },
      {
        name: 'offline synthetic run never treats synthetic payout IDs as live Sandbox records',
        evidence: `# Straddle test evidence\n\nStatus: complete\nPlan: straddle-integration-plan.md\nPlan hash: ${PLAN_HASH}\nLatest run: r1\nTest charge: none\n\n## Run r1, 2026-12-17\n\n- Status: passed\n- Target: offline synthetic localhost http://127.0.0.1:4010\n- Acting account: acc_synthetic\n\n### Server-side resources\n| Resource | ID | External ID | Acting account | Status | Executing tool | Replayed | Created, reused, or observed |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| payout | ${payoutId} | po-3 | ${accountId} | paid | SDK | no | created |\n`,
        expected: [
          /Live read\s+straddle-wizard investigate payments --env sandbox/,
          /Payments\s+https:\/\/dashboard\.straddle\.com\/payments/,
        ],
        forbidden: [new RegExp(payoutId), /\/payouts\/|--account|acc_synthetic/],
      },
    ];
    for (const item of cases) {
      const repo = nextRepo();
      writeFiles(repo, { 'straddle-setup.md': SETUP_FILE, 'straddle-test-evidence.md': item.evidence });
      const r = await runWizard(['setup', '--client', 'cursor', '--mode', 'manual'], {
        cwd: repo,
        env: { ...CONFIGURED, ...fakeClients('✓ Logged in as dev@example.com').env },
        input: [...CHOICES, '1'],
      });
      const sectionText = r.stdout.slice(r.stdout.indexOf('See it in Straddle'));
      assert.ok(sectionText.startsWith('See it in Straddle'), `${item.name}: ${r.stdout}`);
      for (const pattern of item.expected) assert.match(sectionText, pattern, `${item.name}: ${sectionText}`);
      for (const pattern of item.forbidden) assert.doesNotMatch(sectionText, pattern, `${item.name}: ${sectionText}`);
    }
  });

  test('non-interactive noInput and CI runs for API-requiring tasks exit 1 promptly with STRADDLE_API_KEY instructions and zero prompts', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    for (const caseOpts of [
      { label: 'noInput', noInput: true, env: { HOME: tempDir('noinput-home'), STRADDLE_WIZARD_OFFLINE: '1' } },
      { label: 'CI', noInput: false, env: { HOME: tempDir('ci-home'), CI: 'true', STRADDLE_WIZARD_OFFLINE: '1' } },
    ]) {
      const input = new PassThrough();
      const output = new PassThrough();
      let out = '';
      output.on('data', (chunk) => { out += String(chunk); });
      input.end();
      const code = await start('integrate', {
        repo,
        io: new Prompter(input, output, true),
        exclude: [],
        client: 'claude',
        mode: 'manual',
        env: caseOpts.env,
        bundlePath: SKILLS_SOURCE,
        explicitDir: true,
        noInput: caseOpts.noInput,
        offerLog: false,
      });
      assert.equal(code, 1, `${caseOpts.label}: ${out}`);
      assert.match(out, /STRADDLE_API_KEY/, caseOpts.label);
      assert.match(out, /STRADDLE_ENVIRONMENT=sandbox/, caseOpts.label);
      assert.match(out, /straddle auth login[\s\S]*straddle auth set-token --stdin[\s\S]*https:\/\/dashboard\.straddle\.com\/api-keys · Select Sandbox and the matching account in the Dashboard\./);
      assert.doesNotMatch(out, /Enter a Sandbox key|Sign in with Straddle|Wizard program:/, caseOpts.label);
    }
  });

  test('Production resume gates Integration and Add when only the plan is on disk', async () => {
    for (const repo of [
      existingStraddleRepo({ 'straddle-add-plan.md': makeAddPlan('payouts', 'src/payouts.ts', true).text }),
      existingStraddleRepo({ 'straddle-integration-plan.md': APPROVED_PLAN }),
    ]) {
      const result = await runWizard(['resume', '--env', 'production', '--no-input'], { cwd: repo });
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stdout, /blocked in Production/);
      assert.doesNotMatch(result.stdout, /Ready\?|Choose|Wizard program:/);
      assert.equal(loadReceipt(repo).kind, 'none');
    }
  });

  test('Production gating blocks write tasks non-interactively, offers Sandbox switch interactively, and permits Go Live with honest warning copy', { timeout: 30000 }, async (t) => {
    t.after(await acquireRunner(t.signal));
    if (t.signal.aborted) return;
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });

    // Non-interactive blocked task -> exit 1, zero launches.
    {
      const input = new PassThrough();
      const output = new PassThrough();
      let out = '';
      output.on('data', (chunk) => { out += String(chunk); });
      input.end();
      const code = await start('test', {
        repo,
        io: new Prompter(input, output, true),
        exclude: [],
        client: 'claude',
        mode: 'manual',
        env: { HOME: tempDir('prod-block-ni'), STRADDLE_WIZARD_OFFLINE: '1' },
        bundlePath: SKILLS_SOURCE,
        explicitDir: true,
        environment: 'production',
        noInput: true,
        offerLog: false,
      });
      assert.equal(code, 1, out);
      assert.match(out, /blocked in Production/i);
      assert.match(out, /zero Straddle requests/i);
    }

    // Interactive blocked task -> offers Switch to Sandbox / Cancel; choosing Cancel exits 130.
    {
      const { opts, answer, text } = sandboxTerminal(repo, { HOME: tempDir('prod-block-int') });
      const done = start('test', { ...opts, environment: 'production' });
      await answer('Choose [1]:', '2');
      assert.equal(await done, 130, text());
      assert.match(text(), /Switch to Sandbox and continue/);
    }

    // Allowed read-only task (`go-live`) in Production -> prints honest Production warning copy.
    {
      const input = new PassThrough();
      const output = new PassThrough();
      let out = '';
      output.on('data', (chunk) => { out += String(chunk); });
      input.end('1\n2\n');
      const code = await start('go-live', {
        repo,
        io: new Prompter(input, output, true),
        exclude: [],
        client: 'claude',
        mode: 'manual',
        env: { HOME: tempDir('prod-golive'), STRADDLE_WIZARD_OFFLINE: '1' },
        bundlePath: SKILLS_SOURCE,
        explicitDir: true,
        environment: 'production',
        offerLog: false,
      });
      assert.equal(code, 0, out);
      assert.match(out, /Production · live account, read-only\. Your coding agent can still run the Straddle CLI\. Wizard does not sandbox it from the CLI\./);
    }
  });

  test('saved login uses managed MCP only with a compatible bundled CLI and never leaks into Claude launch arguments', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const env = savedLogin();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-integrate': {
        steps: ['01-begin'],
        writes: [{ path: 'straddle-integration-report.md', content: '# Integration report\n\nStatus: complete\n' }],
        text: handoff('straddle-integrate', 'complete'),
      },
    });
    const r = await runWizard(['integrate', '--client', 'claude', '--mode', 'auto', '--yes'], {
      cwd: repo,
      claude,
      env,
      input: ['1', '1'],
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const calls = launches(claude);
    assert.equal(calls.length, 1);
    const args = calls[0]!;
    const cli = bundledCli();
    assert.equal(cli.kind, 'bundled');
    const help = spawnSync(cli.path, ['mcp', 'stdio', '--help'], { env, encoding: 'utf8' });
    if (help.status !== 0 || !/\bmcp stdio\b/i.test(help.stdout)) {
      assert.match(r.stdout, /Upgrade @straddlecom\/wizard.*1\.4\.0/);
      assert.ok(!args.includes('--strict-mcp-config'));
      assert.ok(!args.includes('--mcp-config'));
    } else {
      assert.match(r.stdout, /API MCP\s+Managed by Wizard \(straddle mcp stdio, Sandbox\)/);
      assert.ok(args.includes('--strict-mcp-config'));
      assert.ok(args.includes('--mcp-config'));
      const mcpServers = JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers;
      assert.equal(mcpServers['straddle-api'].type, 'stdio');
      assert.deepEqual(mcpServers['straddle-api'].args, ['mcp', 'stdio', '--config', join(env.HOME, '.config', 'straddle', 'config.toml')]);
      assert.deepEqual(mcpServers['straddle-docs'], { type: 'http', url: 'https://mcp.straddle.com/docs' });
    }
    assert.deepEqual(JSON.parse(readFileSync(join(claude.state, 'sandbox.json'), 'utf8')), {
      keyPresent: false,
      sandbox: true,
    });
    assert.doesNotMatch(
      r.stdout + r.stderr + JSON.stringify(calls) + JSON.stringify(readReceipt(repo)),
      /sk_test_saved_fixture/,
    );
  });

  test('saved CLI login with workspace metadata skips repeating business-model choice in askChoices', async () => {
    const repo = nextRepo();
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    input.end('1\n1\n2\n');
    const code = await start('plan', {
      repo,
      io: new Prompter(input, output, true),
      exclude: [],
      client: 'claude',
      mode: 'manual',
      env: { HOME: tempDir('workspace-seed'), STRADDLE_WIZARD_OFFLINE: '1' },
      sandbox: {
        kind: 'saved',
        access: 'Embed',
        workspace: {
          business_name: 'Acme SaaS',
          workspace_type: 'saas',
          organization_id: null,
          account_id: null,
          platform_id: 'plat_saas_01',
        },
      },
      bundlePath: SKILLS_SOURCE,
      explicitDir: true,
      offerLog: false,
    });
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /How does your business use Straddle\?/);
    assert.match(out, /Using business model from your Straddle CLI login: SaaS\./);
    assert.equal(readReceipt(repo).context.choices?.integrationType, 'SaaS');
    assert.equal(readReceipt(repo).context.choices?.sdk, 'TypeScript');
    assert.equal(readReceipt(repo).context.sdkSource, 'detected');
    assert.equal(readReceipt(repo).context.choices?.notificationPath, 'webhook endpoint');
    assert.equal(readReceipt(repo).context.notificationSource, 'default');
  });

  const choicesDraft = `${PLAN}
## Decisions
| # | Decision | Answer | Source | Why |
| --- | --- | --- | --- | --- |
| 1 | Products | Charges only | developer | checkout |
| 2 | Integration type | Marketplace | developer | onboard sellers |
| 3 | SDK | TypeScript | developer | stack |
| 4 | Notification path | webhook endpoint | developer | public HTTPS |
`;
  const choicesHash = approvalHash(choicesDraft);
  const choicesPlan = choicesDraft.replace('- Plan state: Draft', '- Plan state: Approved')
    .replace('- Approval: none', `- Approval: 2026-12-17, "approved", recorded by straddle-plan, sha256 ${choicesHash}`);

  function plannedJourney(mode: 'auto' | 'manual' = 'auto') {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE, 'straddle-integration-plan.md': choicesPlan });
    const receipt = newReceipt({ repo, program: 'integration', pid: process.pid });
    receipt.client = mode === 'auto' ? 'claude' : null;
    receipt.mode = mode;
    receipt.context.language = { value: 'TypeScript', source: 'detected' };
    receipt.context.choices = { products: 'charges', integrationType: 'marketplace', sdk: 'TypeScript', notificationPath: 'webhook endpoint' };
    receipt.context.sdkSource = 'detected';
    saveReceipt(receipt);
    return repo;
  }

  function plainTerminal(repo: string, answers: string[], env: NodeJS.ProcessEnv = CONFIGURED) {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let text = '';
    output.on('data', chunk => { text += chunk; });
    input.end(answers.join('\n') + '\n');
    const opts: JourneyOptions = {
      repo, env: { HOME: tempDir('plain-home'), ...env }, io: new Prompter(input, output, true), bundlePath: bundleWithoutReview(),
      client: undefined, mode: undefined, exclude: [], offerLog: false, explicitDir: true,
    };
    return { opts, text: () => text };
  }

  test('a Products-only plain edit keeps the approved Python SDK and Marketplace model', async () => {
    const cwd = plannedJourney();
    const pythonPlan = choicesPlan.replace('SDK | TypeScript', 'SDK | Python');
    writeFiles(cwd, { 'straddle-integration-plan.md': pythonPlan.replace(choicesHash, approvalHash(pythonPlan)) });
    const saved = readReceipt(cwd);
    saved.context.choices!.sdk = 'not decided';
    saved.context.choices!.integrationType = 'not decided';
    saveReceipt(saved);
    const claude = fakeClaude();
    const result = await runWizard(['resume', '--plain'], {
      cwd, claude, tty: true, env: CONFIGURED, input: ['1', 'e', '1', '3', '8', '1'],
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const prompt = launches(claude)[0]!.at(-1)!;
    assert.match(prompt, /Revised choices \(update straddle-integration-plan\.md to match\): products charges and payouts\./);
    assert.match(prompt, /Decided in straddle-integration-plan\.md[^\n]*integration type Marketplace; SDK Python/);
    assert.equal(readReceipt(cwd).context.choices?.sdk, 'Python');
  });

  test('a pending Products revision with an undecided receipt model accepts the approved Marketplace Sandbox access', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney('manual');
    const saved = readReceipt(repo);
    saved.context.choices!.products = 'charges and payouts';
    saved.context.choices!.integrationType = 'not decided';
    saved.context.planRevisionFor = choicesHash;
    saveReceipt(saved);
    const { opts, text } = plainTerminal(repo, ['1', '2']);
    assert.equal(await resume({ ...opts, sandbox: { kind: 'saved', access: 'Embed' } }), 0, text());
    assert.match(text(), /Start at straddle-plan\.[\s\S]*products charges and payouts/);
  });

  test('cancelling the agent picker after b keeps the revised answers and pending Plan together', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney('manual');
    const saved = readReceipt(repo);
    saved.mode = null;
    saveReceipt(saved);
    const env = { ...CONFIGURED, PATH: '' };
    const edit = plainTerminal(repo, ['1', 'b', '1', '3', '8', '3'], env);
    assert.equal(await resume(edit.opts), 130, edit.text());
    const revised = readReceipt(repo);
    assert.equal(revised.context.choices?.products, 'charges and payouts');
    assert.equal(revised.context.planRevisionFor, choicesHash);
    const again = plainTerminal(repo, ['1', '1', '2'], env);
    assert.equal(await resume(again.opts), 0, again.text());
    assert.match(again.text(), /Start at straddle-plan\.[\s\S]*products charges and payouts/);
  });

  test('returning from a manual handoff keeps the pending revision of an unchanged migration plan', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney('manual');
    const migration = APPROVED_PLAN.replace('integration plan', 'migration plan').replace('## Status', '## Status\n\n- Notification path: webhook endpoint');
    const migrationHash = approvalHash(migration);
    writeFiles(repo, {
      'straddle-integration-plan.md': APPROVED_PLAN,
      'straddle-migration-plan.md': migration.replace(PLAN_HASH, migrationHash),
      'straddle-migration-report.md': `Status: migrated\nPlan: straddle-migration-plan.md\nPlan hash: ${migrationHash}\n`,
    });
    const saved = readReceipt(repo);
    saved.context.providers = ['plaid'];
    saveReceipt(saved);
    const edit = plainTerminal(repo, ['2', '2', '1', '1']);
    assert.equal(await resume(edit.opts), 0, edit.text());
    assert.match(edit.text(), /Resume at Integrate[\s\S]*Start at straddle-migrate\./);
    assert.equal(readReceipt(repo).context.planRevisionFor, migrationHash);
    const again = plainTerminal(repo, ['1', '2']);
    assert.equal(await resume(again.opts), 0, again.text());
    assert.match(again.text(), /Resume at Migrate/);
  });

  test('b changes to an existing session without a stale agent or mode prompt overwriting the edit', async t => {
    t.after(await acquireRunner(t.signal));
    for (const client of [null, 'claude'] as const) {
      const repo = plannedJourney('manual');
      const saved = readReceipt(repo);
      saved.mode = null;
      saved.client = client;
      saveReceipt(saved);
      const { opts, text } = plainTerminal(repo, ['1', 'b', '6', '1', '8', '2'], { ...CONFIGURED, PATH: '' });
      assert.equal(await resume(opts), 0, text());
      assert.match(text(), /Use an existing coding agent/);
      assert.doesNotMatch(text().slice(text().lastIndexOf('Done editing')), /Where do you want to work\?|How do you want to run the setup\?/);
      const result = readReceipt(repo);
      assert.equal(result.client, null);
      assert.equal(result.mode, 'manual');
    }
  });

  test('switching to Sandbox after a Production launch edit loads the saved login for the revised steps', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney('manual');
    writeFiles(repo, {
      'straddle-integration-report.md': report('complete').replace(PLAN_HASH, choicesHash),
      'straddle-test-evidence.md': EVIDENCE.replace(PLAN_HASH, choicesHash),
    });
    const env = { ...savedLogin(), STRADDLE_ENVIRONMENT: 'production', STRADDLE_API_KEY: 'sk_live_fixture' };
    const { opts, text } = plainTerminal(repo, ['1', 'e', '1', '3', '8', '1', '2'], env);
    assert.equal(await resume({ ...opts, environment: 'production' }), 0, text());
    assert.match(text(), /Using your saved Straddle CLI login for Sandbox/);
    assert.match(text(), /Straddle Wizard program: straddle-plan → straddle-integrate → straddle-test → straddle-go-live\./);
    assert.doesNotMatch(text(), /sk_live_fixture|sk_test_saved_fixture/);
  });

  test('full-screen Resume reopens the integration draft from Start and saves the Products revision before launch', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney();
    const claude = fakeClaude();
    const env = { ...savedLogin(), PATH: [claude.bin, '/usr/bin', '/bin'].join(':'), FAKE_CLAUDE_STATE: claude.state };
    let editing = false;
    let changed = false;
    const workspace = new Workspace({
      release() { },
      show(page, send) {
        if (page.kind === 'busy') return;
        const choose = (label: string) => {
          const index = page.items.findIndex(item => item.label === label);
          assert.notEqual(index, -1, `${page.title}: ${label}`);
          send({ kind: 'choose', index });
        };
        if (page.title === 'Next') return choose('Resume at Integrate');
        if (page.title === 'Start Claude Code here?') {
          if (!editing) {
            editing = true;
            return choose('Change an answer');
          }
          assert.match(page.lines.join('\n'), /Plan → Integrate/);
          return choose('Stop and resume later');
        }
        if (page.title === 'Connect to Sandbox') return choose('Use saved Straddle CLI login');
        if (page.kind === 'review') {
          if (!changed) return send({ kind: 'jump', index: 0 });
          return choose('Check skills and agent');
        }
        if (page.kind === 'edit') {
          changed = true;
          return choose('Charges and payouts');
        }
        if (page.title === 'Check Sandbox access before starting?') return choose('Continue without checking');
        if (page.title === 'Continue with Claude Code?') return choose('Save and review launch');
        assert.fail(page.title);
      },
    }, 'Resume');
    t.after(() => workspace.release());
    const code = await resume({
      repo, env, io: workspace, workspace, bundlePath: bundleWithoutReview(), client: undefined, mode: undefined,
      exclude: [], explicitDir: true, offerLog: false,
    });
    assert.equal(code, 0);
    const saved = readReceipt(repo);
    assert.equal(saved.context.choices?.products, 'charges and payouts');
    assert.equal(saved.context.planRevisionFor, choicesHash);
    assert.deepEqual(launches(claude), []);
  });

  test('c corrects the framework once from the existing integration menu and returns to that menu', async () => {
    const result = await runWizard(['--plain'], { cwd: existingStraddleRepo(), tty: true, input: ['c', '2', 'Fastify', '10'] });
    assert.equal(result.code, 130, result.stdout + result.stderr);
    assert.equal(result.stdout.match(/What should I change\?/g)?.length, 1);
    assert.match(result.stdout, /Fastify[\s\S]*What would you like to do\?/);
    assert.doesNotMatch(result.stdout, /Enter a number/);
  });

  test('editing approved choices at launch sends revisions to Plan, not superseded decisions', async () => {
    const cwd = plannedJourney();
    const claude = fakeClaude();
    const result = await runWizard(['resume', '--plain'], {
      cwd, claude, tty: true, env: CONFIGURED, input: ['1', 'e', '1', '3', '3', '2', '4', '2', '8', '1'],
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const prompt = launches(claude)[0]!.at(-1)!;
    assert.match(prompt, /Start at straddle-plan\./);
    assert.match(prompt, /Revised choices \(update straddle-integration-plan\.md to match\): products charges and payouts; SDK Python; notification path FIFO endpoint\./);
    assert.match(prompt, /which supersedes the Wizard's saved choices: integration type Marketplace\./);
    assert.doesNotMatch(prompt, /products Charges only|SDK TypeScript|notification path webhook endpoint|confirm whether to keep the saved plan/);
  });

  test('plain resume preserves a pending Products revision after stopping before launch', async () => {
    const cwd = plannedJourney();
    const claude = fakeClaude();
    const stopped = await runWizard(['resume', '--plain'], {
      cwd, claude, tty: true, env: CONFIGURED, input: ['1', 'e', '1', '3', '8', '2'],
    });
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    assert.equal(readReceipt(cwd).context.planRevisionFor, choicesHash);
    assert.deepEqual(launches(claude), []);
    const resumed = await runWizard(['resume', '--plain'], { cwd, claude, env: CONFIGURED, input: ['1', '1'] });
    assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
    assert.match(resumed.stdout, /Resume at Plan/);
    assert.match(resumed.stdout, /charges and payouts \(pending revision\)/);
    assert.doesNotMatch(resumed.stdout, /Payment updates now differ/);
    assert.match(launches(claude)[0]!.at(-1)!, /Start at straddle-plan\.[\s\S]*products charges and payouts/);
  });

  test('Production Go Live gates launch and manual handoff edits that would also run Plan', async t => {
    t.after(await acquireRunner(t.signal));
    const cwd = plannedJourney();
    writeFiles(cwd, {
      'straddle-integration-report.md': report('complete').replace(PLAN_HASH, choicesHash),
      'straddle-test-evidence.md': EVIDENCE.replace(PLAN_HASH, choicesHash),
    });
    const claude = fakeClaude();
    const env = { STRADDLE_ENVIRONMENT: 'production', STRADDLE_API_KEY: 'sk_live_fixture' };
    const result = await runWizard(['resume', '--plain', '--env', 'production'], {
      cwd, claude, tty: true, env, input: ['1', 'e', '1', '3', '8', '2'],
    });
    assert.match(result.stdout, /Resume at Go Live/);
    assert.match(result.stdout, /Plan → Integrate → Test → Go Live\) is blocked in Production/);
    assert.equal(result.code, 130);
    assert.deepEqual(launches(claude), []);

    const manualRepo = plannedJourney('manual');
    writeFiles(manualRepo, {
      'straddle-integration-report.md': report('complete').replace(PLAN_HASH, choicesHash),
      'straddle-test-evidence.md': EVIDENCE.replace(PLAN_HASH, choicesHash),
    });
    const { opts, text } = plainTerminal(manualRepo, ['1', 'e', '1', '3', '8', '2'], env);
    const code = await resume({ ...opts, environment: 'production' });
    assert.match(text(), /Resume at Go Live/);
    assert.match(text(), /Plan → Integrate → Test → Go Live\) is blocked in Production/);
    assert.equal(code, 130);
    assert.deepEqual(readReceipt(manualRepo).sessions, []);
  });

  test('resume accepts a Direct Sandbox key for a Marketplace plan only while revising its current approval', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = plannedJourney('manual');
    const edit = plainTerminal(repo, ['1', 'e', '2', '1', '8', '2']);
    assert.equal(await resume(edit.opts), 0, edit.text());
    assert.equal(readReceipt(repo).context.planRevisionFor, choicesHash);
    assert.equal(readReceipt(repo).context.choices?.integrationType, 'direct');

    const sandbox = { kind: 'saved', access: 'Direct' } as const;
    const revising = plainTerminal(repo, ['1', '2']);
    const code = await resume({ ...revising.opts, sandbox });
    assert.equal(code, 0, revising.text());
    assert.match(revising.text(), /Start at straddle-plan\.[\s\S]*Revised choices \(update straddle-integration-plan\.md to match\): integration type direct\./);

    const newer = choicesDraft.replace('checkout', 'online checkout');
    writeFiles(repo, { 'straddle-integration-plan.md': choicesPlan.replace('checkout', 'online checkout').replace(choicesHash, approvalHash(newer)) });
    const stale = plainTerminal(repo, ['1']);
    assert.equal(await resume({ ...stale.opts, sandbox }), 1, stale.text());
    assert.match(readReceipt(repo).stateReason, /business model no longer matches/);
    assert.doesNotMatch(stale.text(), /Straddle Wizard program:/);
  });

  test('interactive plain prompts support onboarding overview, SDK recommendation, b/e revision, non-committing p/d detours, and cancelled SDK fallback', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({});
    const home = tempDir('me2268-plain-rev-home');
    const env: NodeJS.ProcessEnv = {
      ...CONFIGURED,
      HOME: home,
      USERPROFILE: home,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: claude.state,
    };
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    // Ready?: p (Privacy), c (correctContext -> p Privacy, 3 Back), 1 (Continue)
    // Q1 Products: 1 (charges), Q2 Business model: 1 (direct), Mode: 1 (Launch agent)
    // Pre-launch Next: d (Configuration details), p (Privacy), e (Change an answer -> 3 SDK -> 2 Python, 1 Products -> 3 Charges and payouts, 8 Done), 2 (Stop here)
    input.end(['p', 'c', 'p', '3', '1', '1', '1', '1', 'd', 'p', 'e', '3', '2', '1', '3', '8', '2'].join('\n') + '\n');
    const code = await start('integration', {
      repo, env, io: new Prompter(input, output, true),
      bundlePath: SKILLS_SOURCE, client: undefined, mode: undefined, exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(code, 0, out);
    assert.match(out, /What happens next\s+Answer a few setup questions/);
    assert.match(out, /Correct the detected language or framework/);
    assert.match(out, /See what stays local and what gets shared/);
    assert.ok((out.match(/Privacy and data\n\s+I read package\.json/g) ?? []).length >= 3, out);
    const beforeDetails = out.slice(0, out.indexOf('Configuration details\n'));
    assert.doesNotMatch(beforeDetails, /Skill bundle:|Straddle plugin:|API MCP:|Session settings:|Skill bundle\s+|Straddle plugin\s+|API MCP\s+|Session settings\s+/);
    assert.match(out, /Configuration details\n\s+Checking Claude Code/);
    assert.match(out, /Skill bundle: /);
    assert.match(out, /Straddle plugin: /);
    assert.match(out, /API MCP: /);
    assert.match(out, /Session settings: /);
    assert.match(out, /1\) TypeScript\s+Recommended \(Matches your TypeScript project\)/);
    assert.match(out, /Revised scope/);
    assert.match(out, /Changed: Products: Charges → Charges and payouts · SDK: TypeScript → Python/);
    assert.match(out, /Kept: Business model: Direct/);
    assert.match(out, /charge\.created\.v1, charge\.event\.v1, payout\.created\.v1 and payout\.event\.v1/);
    assert.match(out, /Direct pays from your own Straddle account/);
    const receipt = readReceipt(repo);
    assert.deepEqual(receipt.context.choices, {
      products: 'charges and payouts',
      integrationType: 'direct',
      sdk: 'Python',
      notificationPath: 'webhook endpoint',
    });
    assert.equal(receipt.context.sdkSource, 'developer');

    // Cancelling the SDK prompt after language correction clears the stale auto-detected SDK.
    const cancelSdkRepo = nextRepo();
    const cancelIn = Object.assign(new PassThrough(), { isTTY: true });
    const cancelOut = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let cancelText = '';
    cancelOut.on('data', (chunk) => { cancelText += String(chunk); });
    // Ready?: 1, Q1: 1, Q2: 1, Mode: 1, Pre-launch Next: e -> 5 (Language or framework) -> 1 (Language) -> 7 (Other) -> 7 (Cancel SDK) -> 8 (Done editing) -> 2 (Stop here)
    cancelIn.end(['1', '1', '1', '1', 'e', '5', '1', '7', '7', '8', '2'].join('\n') + '\n');
    const cancelCode = await start('integration', {
      repo: cancelSdkRepo, env, io: new Prompter(cancelIn, cancelOut, true),
      bundlePath: SKILLS_SOURCE, client: undefined, mode: undefined, exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(cancelCode, 0, cancelText);
    const cancelReceipt = readReceipt(cancelSdkRepo);
    assert.deepEqual(cancelReceipt.context.language, { value: 'Other', source: 'developer' });
    assert.equal(cancelReceipt.context.choices?.sdk, 'not decided');
    assert.equal(cancelReceipt.context.sdkSource, 'developer');

    // On an unsupported language (Rust), `b` inside askChoices revises Products while keeping valid answers.
    const rustRepo = tempDir('me2268-rust-rev');
    writeFiles(rustRepo, { 'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n' });
    const rustIn = Object.assign(new PassThrough(), { isTTY: true });
    const rustOut = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let rustText = '';
    rustOut.on('data', (chunk) => { rustText += String(chunk); });
    // Ready?: 1, Q1: 1 (charges), Q2: 1 (direct), Q3 SDK: b (Back) -> 1 (Products) -> 3 (Charges and payouts) -> 6 (Done editing) -> 5 (Go), Mode: 1, Next: 2 (Stop here)
    rustIn.end(['1', '1', '1', 'b', '1', '3', '6', '5', '1', '2'].join('\n') + '\n');
    const rustCode = await start('integration', {
      repo: rustRepo, env, io: new Prompter(rustIn, rustOut, true),
      bundlePath: SKILLS_SOURCE, client: undefined, mode: undefined, exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(rustCode, 0, rustText);
    assert.match(rustText, /Revised scope/);
    assert.match(rustText, /Changed: Products: Charges → Charges and payouts/);
    assert.deepEqual(readReceipt(rustRepo).context.choices, {
      products: 'charges and payouts',
      integrationType: 'direct',
      sdk: 'Go',
      notificationPath: 'webhook endpoint',
    });
  });

  test('interactive plain --mode manual supports e answer revision updating the handoff and routing approved plans to Plan', async t => {
    t.after(await acquireRunner(t.signal));
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({});
    const home = tempDir('me2268-manual-rev-home');
    const env: NodeJS.ProcessEnv = {
      ...CONFIGURED,
      HOME: home,
      USERPROFILE: home,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: claude.state,
    };
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    // Ready?: 1, Q1: 1 (charges), Q2: 1 (direct), plugin install: 1, manual Next: e -> 1 (Products) -> 3 (Charges and payouts) -> 8 (Done editing) -> revised handoff Next: 2 (Stop here)
    input.end(['1', '1', '1', '1', 'e', '1', '3', '8', '2'].join('\n') + '\n');
    const code = await start('integration', {
      repo, env, io: new Prompter(input, output, true),
      bundlePath: SKILLS_SOURCE, client: 'claude', mode: 'manual', exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(code, 0, out);
    const firstIdx = out.indexOf('products charges;');
    const revisedIdx = out.indexOf('products charges and payouts;');
    assert.ok(firstIdx > 0 && revisedIdx > firstIdx, out);
    assert.equal(readReceipt(repo).context.choices?.products, 'charges and payouts');
    assert.equal(readReceipt(repo).sessions.length, 1);

    const approvedRepo = plannedJourney('manual');
    const approved = plainTerminal(approvedRepo, ['1', 'e', '1', '3', '8', '2']);
    assert.equal(await resume(approved.opts), 0, approved.text());
    assert.match(approved.text(), /Start at straddle-plan\.[\s\S]*Revised choices \(update straddle-integration-plan\.md to match\): products charges and payouts\./);
    assert.equal(readReceipt(approvedRepo).context.planRevisionFor, choicesHash);
    assert.equal(readReceipt(approvedRepo).sessions.length, 1);
  });

  test('Production printReadinessSummary uses Production-accurate key wording', async t => {
    t.after(await acquireRunner(t.signal));
    const claude = fakeClaude();
    claude.sessions({});
    const basePath = [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':');

    const runCase = async (extraEnv: NodeJS.ProcessEnv, answers: string[]) => {
      const repo = nextRepo();
      const home = tempDir('me2268-prod-readiness-home');
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
      let out = '';
      output.on('data', (chunk) => { out += String(chunk); });
      input.end(answers.join('\n') + '\n');
      const code = await start('go-live', {
        repo,
        env: { HOME: home, USERPROFILE: home, PATH: basePath, FAKE_CLAUDE_STATE: claude.state, STRADDLE_ENVIRONMENT: 'production', ...extraEnv },
        environment: 'production',
        io: new Prompter(input, output, true),
        bundlePath: SKILLS_SOURCE,
        client: 'claude',
        mode: 'auto',
        exclude: [],
        offerLog: false,
        explicitDir: true,
      });
      return { code, out };
    };

    const withLiveKey = await runCase({ STRADDLE_API_KEY: 'sk_live_fixture' }, ['1', 'd', '2']);
    assert.equal(withLiveKey.code, 0, withLiveKey.out);
    assert.match(withLiveKey.out, /Environment\s+Production \(read-only\) · Production key set in shell/);
    assert.doesNotMatch(withLiveKey.out, /use a Sandbox key|Sandbox key set in shell|No Sandbox key|looks like a live key/);
    assert.match(withLiveKey.out, /Straddle key: STRADDLE_API_KEY is set in your shell\n/);

    const missingKey = await runCase({}, ['1', '2']);
    assert.equal(missingKey.code, 0, missingKey.out);
    assert.match(missingKey.out, /Environment\s+Production \(read-only\) · No Production key in shell/);
    assert.doesNotMatch(missingKey.out, /Sandbox key/);

    const sandboxKeyInProd = await runCase({ STRADDLE_API_KEY: 'sk_test_wrong_env' }, ['1', '2']);
    assert.equal(sandboxKeyInProd.code, 0, sandboxKeyInProd.out);
    assert.match(sandboxKeyInProd.out, /Environment\s+Production \(read-only\) · Shell key looks like sk_test_ \(use a Production key\)/);
  });

  test('runSession prints pre-launch and post-exit terminal run status for completed and failed sessions', async () => {
    const okRepo = nextRepo();
    const okClaude = fakeClaude();
    okClaude.sessions(DEFAULT_SESSIONS);
    const ok = await runWizard([], { cwd: okRepo, claude: okClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /Complete: None yet\n  Now: Ready to start Setup in Claude Code\n  Waiting on you: Yes — choose Start to hand control to Claude Code\n  Steps: Setup ▶ [^\n]+\nNext\n\s+1\) Start\n\s+2\) Stop here/);
    assert.match(ok.stdout, /Complete: None yet\n  Now: Starting Setup in Claude Code\n  Waiting on you: No — handing control to Claude Code\n  Steps: Setup ▶ 0\/5 · Plan · Integrate · Test · Go Live/);
    assert.match(ok.stdout, /Session ended \(Claude Code exited with code 0\)[\s\S]*  Complete: Setup, Plan, Integrate, Test, Go Live\n  Now: All steps complete\n  Waiting on you: No — run complete; review the report below\n  Steps: Setup ✓ · Plan ✓ · Integrate ✓ · Test ✓ · Go Live ✓/);

    const failRepo = nextRepo();
    const failClaude = fakeClaude();
    failClaude.sessions({ 'straddle-setup': { exit: 1, text: '' } });
    const failed = await runWizard([], { cwd: failRepo, claude: failClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1', '2'] });
    assert.equal(failed.code, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /Session ended \(Claude Code exited with code 1\)\n  Complete: None yet\n  Now: Session ended \(Claude Code exited with code 1\)\n  Waiting on you: Yes — choose whether to switch to an existing session or stop and resume later\n  Steps: Setup ▶ 0\/5 · Plan · Integrate · Test · Go Live/);
  });

  test('Codex local checklistPage renders formatProgramRunStatus with unknown waiting state and never Waiting on you: No', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-setup.md': SETUP_FILE });
    const dir = tempDir('fake-codex-checklist');
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    const codexHome = join(home, '.codex');
    const pluginCache = join(codexHome, 'plugins', 'cache', 'straddle', 'straddle', SKILLS_PLUGIN_VERSION);
    const releaseFile = join(dir, 'release');
    mkdirSync(bin, { recursive: true });
    mkdirSync(pluginCache, { recursive: true });
    const bundle = bundleWithoutReview();
    spawnSync('cp', ['-R', `${bundle}/.`, pluginCache]);
    const pluginList = JSON.stringify({ installed: [{ pluginId: 'straddle@straddle', version: SKILLS_PLUGIN_VERSION, enabled: true }] });
    const marketList = JSON.stringify({ marketplaces: [{ name: 'straddle', root: bundle }] });
    const mcpList = JSON.stringify([{ name: 'straddle-api', enabled: true, transport: { type: 'streamable_http', url: API_MCP_URL } }]);
    writeFileSync(join(bin, 'codex'), [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "codex-cli 0.130.0"; exit 0;;',
      '  login) echo "Logged in"; exit 0;;',
      '  plugin)',
      `    if [ "$2" = "marketplace" ]; then echo '${marketList}'; else echo '${pluginList}'; fi`,
      '    exit 0;;',
      `  mcp) echo '${mcpList}'; exit 0;;`,
      'esac',
      'i=0',
      `while [ ! -f '${releaseFile}' ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done`,
      'exit 0',
    ].join('\n'));
    chmodSync(join(bin, 'codex'), 0o755);

    const child = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), '--client', 'codex', '--mode', 'auto'], {
      cwd: repo,
      env: {
        ...CONFIGURED,
        PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        HOME: home,
        CODEX_HOME: codexHome,
        NO_COLOR: '1',
        STRADDLE_WIZARD_BUNDLE: bundle,
        STRADDLE_WIZARD_RELEASES: 'http://127.0.0.1:9/releases',
        STRADDLE_WIZARD_OFFLINE: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let fetchedHtml = '';
    let fetched = false;
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!fetched) {
        const match = /Follow the checklist at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(stdout);
        if (match) {
          fetched = true;
          void fetch(match[1]!)
            .then((res) => res.text())
            .then((html) => { fetchedHtml = html; })
            .finally(() => { writeFileSync(releaseFile, 'done'); });
        }
      }
    });
    child.stdin.end(['1', '1', '1', '1', '1'].join('\n') + '\n');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stdout + stderr);
    assert.ok(fetched, `checklist URL not found in stdout:\n${stdout}`);
    assert.match(fetchedHtml, /Complete: None yet/);
    assert.match(fetchedHtml, /Now: Plan/);
    assert.match(fetchedHtml, /Waiting on you: Check Codex for prompts or approvals/);
    assert.doesNotMatch(fetchedHtml, /Waiting on you: (?:No|Yes)/);
    assert.match(fetchedHtml, /Steps: Setup · Plan ▶ 0\/6 · Integrate · Test · Go Live/);
  });


  test('interactive plain blocked Setup leads with Reconnect Sandbox and retry, reveals full report on request, retries without repeating interview with settled RETRIED, and skips reconnect for non-auth stops', async () => {
    const expiredSetup = [
      '# Straddle setup report',
      '',
      'Status: blocked',
      '',
      '## Checks',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| Authenticated request (CLI) | Failed: HTTP 401 Unauthorized (token expired) | straddle accounts list |',
      '',
    ].join('\n');
    const completeSetup = '# Straddle setup report\n\nStatus: complete\nEnvironment: sandbox\n';
    const repo = nextRepo();
    const claude = fakeClaude();
    claude.sessions({
      'straddle-setup': [
        {
          steps: ['01-check'],
          writes: [{ path: 'straddle-setup.md', content: expiredSetup }],
          text: handoff('straddle-setup', 'blocked'),
        },
        {
          steps: ['01-check'],
          writes: [{ path: 'straddle-setup.md', content: completeSetup }],
          text: handoff('straddle-setup', 'ready'),
        },
      ],
    });
    const home = tempDir('me2268-plain-stop-home');
    const env: NodeJS.ProcessEnv = {
      ...CONFIGURED,
      HOME: home,
      USERPROFILE: home,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: claude.state,
    };
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let out = '';
    output.on('data', (chunk) => { out += String(chunk); });
    // Ready?: 1, Products: 1, Model: 1, Start: 1 -> blocked -> recovery menu: 3 (View full report), 2 (Retry Setup) -> Start: 1 -> completes
    input.end(['1', '1', '1', '1', '3', '2', '1'].join('\n') + '\n');
    const code = await start('setup', {
      repo, env, io: new Prompter(input, output, true),
      bundlePath: SKILLS_SOURCE, client: 'claude', mode: 'auto', exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(code, 0, out);
    const firstRecoveryIdx = out.indexOf('1) Reconnect Sandbox and retry Setup');
    const fullReportIdx = out.indexOf('Straddle Wizard report: setup program, blocked');
    assert.ok(firstRecoveryIdx > 0, out);
    assert.ok(fullReportIdx > firstRecoveryIdx, 'full report must stay hidden until View full report is chosen');
    assert.match(out, /Action to unblock:/);
    assert.match(out, /Sign in to: Straddle Sandbox/);
    assert.match(out, /Checks to re-run:/);
    assert.match(out, /2\) Retry Setup/);
    assert.match(out, /3\) View full report/);
    assert.equal(out.split('Ready?').length - 1, 1, 'retry must not repeat welcome/Ready?');
    const calls = launches(claude);
    assert.equal(calls.length, 2);
    const retryPrompt = calls[1]!.at(-1)!;
    assert.match(
      retryPrompt,
      /This step is being retried after an earlier stop\. Retrying is not permission to write: earlier conversational approvals do not count, every Sandbox write requires a fresh preview and explicit yes, and a plan approval counts only as recorded in the plan file with a matching hash\./,
    );

    const nonAuthRepo = nextRepo();
    const nonAuthClaude = fakeClaude();
    nonAuthClaude.sessions({
      'straddle-setup': {
        steps: ['01-check'],
        writes: [{
          path: 'straddle-setup.md',
          content: [
            '# Straddle setup report',
            '',
            'Status: blocked',
            '',
            '## Checks',
            '| Check | Result | Evidence |',
            '| --- | --- | --- |',
            '| Node.js version | Failed: Node 18 found (requires >= 22) | node -v |',
            '| API MCP (straddle-api) | Declined (optional) | Optional MCP declined |',
            '',
          ].join('\n'),
        }],
        text: handoff('straddle-setup', 'blocked'),
      },
    });
    const nonAuthEnv: NodeJS.ProcessEnv = {
      ...CONFIGURED,
      HOME: tempDir('me2268-nonauth-home'),
      PATH: [nonAuthClaude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: nonAuthClaude.state,
    };
    const naIn = Object.assign(new PassThrough(), { isTTY: true });
    const naOut = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let naText = '';
    naOut.on('data', (chunk) => { naText += String(chunk); });
    // Ready?: 1, Products: 1, Model: 1, Start: 1 -> blocked -> recovery menu: 3 (Stop here)
    naIn.end(['1', '1', '1', '1', '3'].join('\n') + '\n');
    const naCode = await start('setup', {
      repo: nonAuthRepo, env: nonAuthEnv, io: new Prompter(naIn, naOut, true),
      bundlePath: SKILLS_SOURCE, client: 'claude', mode: 'auto', exclude: [], offerLog: false, explicitDir: true,
    });
    assert.equal(naCode, 1, naText);
    assert.match(naText, /1\) Retry Setup/);
    assert.doesNotMatch(naText, /Reconnect Sandbox and retry Setup/);
    assert.match(naText, /Node\.js version/);
  });

  test('a pre-launch shell conflict tells the developer to rerun resume instead of retrying the same shell', async () => {
    const claude = fakeClaude();
    const conflictEnv = (home: string): NodeJS.ProcessEnv => ({
      HOME: home,
      USERPROFILE: home,
      PATH: [claude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      FAKE_CLAUDE_STATE: claude.state,
      STRADDLE_API_KEY: 'sk_test_conflict',
      STRADDLE_ENVIRONMENT: 'sandbox',
      STRADDLE_BASE_URL: 'https://api.example.com',
    });

    const interactiveRepo = nextRepo();
    writeFiles(interactiveRepo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const inStream = Object.assign(new PassThrough(), { isTTY: true });
    const outStream = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let interactiveOut = '';
    outStream.on('data', (chunk) => { interactiveOut += String(chunk); });
    inStream.end('1\n1\n2\n');
    const interactiveCode = await start('integrate', {
      repo: interactiveRepo,
      env: conflictEnv(tempDir('me2268-prelaunch-tty-home')),
      io: new Prompter(inStream, outStream, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      offerLog: false,
      explicitDir: true,
    });
    assert.equal(interactiveCode, 1, interactiveOut);
    assert.equal(launches(claude).length, 0);
    assert.match(interactiveOut, /unset STRADDLE_BASE_URL/i);
    assert.match(interactiveOut, /straddle-wizard resume/);
    assert.doesNotMatch(interactiveOut, /Retry Integrate/);
    assert.match(interactiveOut, /Action to unblock: .*STRADDLE_BASE_URL.*straddle-wizard resume/);
    assert.match(interactiveOut, /View full report[\s\S]*Straddle Wizard report: integrate program, blocked/);
    const { recovery } = diagnoseSavedStop(readReceipt(interactiveRepo), { env: conflictEnv(interactiveRepo) });
    assert.equal(recovery.canRetryStep, false);

    const pipedRepo = nextRepo();
    writeFiles(pipedRepo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const pipedIn = new PassThrough();
    const pipedOutStream = new PassThrough();
    let pipedOut = '';
    pipedOutStream.on('data', (chunk) => { pipedOut += String(chunk); });
    pipedIn.end('1\n');
    const pipedCode = await start('integrate', {
      repo: pipedRepo,
      env: conflictEnv(tempDir('me2268-prelaunch-pipe-home')),
      io: new Prompter(pipedIn, pipedOutStream, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      offerLog: false,
      explicitDir: true,
    });
    assert.equal(pipedCode, 1, pipedOut);
    assert.match(pipedOut, /Configuration error:/);
    assert.doesNotMatch(pipedOut, /Retry Integrate|Action to unblock:|Checks to re-run:/);
  });

  test('piped stopped reports forward environment and sandbox so Production and Plan-only never suggest Sandbox sign-in, while Sandbox leads with Action to unblock and Checks to re-run', async () => {
    const expiredSetup = [
      '# Straddle setup report',
      '',
      'Status: blocked',
      '',
      '## Checks',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| Authenticated request (CLI) | Failed: HTTP 401 Unauthorized (token expired) | straddle accounts list |',
      '',
    ].join('\n');

    const sandboxRepo = nextRepo();
    const sandboxClaude = fakeClaude();
    sandboxClaude.sessions({
      'straddle-setup': {
        steps: ['01-check'],
        writes: [{ path: 'straddle-setup.md', content: expiredSetup }],
        text: handoff('straddle-setup', 'blocked'),
      },
    });
    const piped = await runWizard(['setup'], { cwd: sandboxRepo, claude: sandboxClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(piped.code, 1, piped.stdout + piped.stderr);
    const actionIdx = piped.stdout.indexOf('Action to unblock:');
    const recheckIdx = piped.stdout.indexOf('Checks to re-run:');
    const reportIdx = piped.stdout.indexOf('Straddle Wizard report: setup program, blocked');
    assert.ok(actionIdx > 0 && recheckIdx > actionIdx && reportIdx > recheckIdx, piped.stdout);
    assert.match(piped.stdout, /Sign in to: Straddle Sandbox/);
    assert.match(piped.stdout, /Next: fix what stopped the run/);

    const prodRepo = nextRepo();
    writeFiles(prodRepo, { 'straddle-setup.md': expiredSetup });
    const prodClaude = fakeClaude();
    prodClaude.sessions({
      'straddle-go-live': {
        steps: ['01-begin'],
        writes: [{
          path: 'straddle-go-live-report.md',
          content: [
            '# Straddle Go Live review',
            '',
            'Status: not ready (missing webhook secret)',
            '',
            '## Blocking gaps',
            '| Gap | Fix |',
            '| --- | --- |',
            '| Missing Production webhook secret | Configure STRADDLE_WEBHOOK_SECRET in Production |',
            '',
          ].join('\n'),
        }],
        text: handoff('straddle-go-live', 'not_ready'),
      },
    });
    const prodIn = new PassThrough();
    const prodOutStream = new PassThrough();
    let prodOut = '';
    prodOutStream.on('data', (chunk) => { prodOut += String(chunk); });
    prodIn.end(['1', '1'].join('\n') + '\n');
    const prodCode = await start('go-live', {
      repo: prodRepo,
      environment: 'production',
      env: {
        HOME: tempDir('me2268-prod-piped-home'),
        PATH: [prodClaude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        FAKE_CLAUDE_STATE: prodClaude.state,
        STRADDLE_ENVIRONMENT: 'production',
      },
      io: new Prompter(prodIn, prodOutStream, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      offerLog: false,
      explicitDir: true,
    });
    assert.equal(prodCode, 1, prodOut);
    assert.match(prodOut, /Action to unblock:/);
    assert.doesNotMatch(prodOut, /Sign in to: Straddle Sandbox|Reconnect Sandbox|straddle auth login/i);

    const planRepo = nextRepo();
    writeFiles(planRepo, { 'straddle-setup.md': expiredSetup });
    const planClaude = fakeClaude();
    planClaude.sessions({
      'straddle-plan': {
        steps: ['01-begin'],
        text: 'STRADDLE_ABORT {"skill":"straddle-plan","reason":"waiting on architecture decision"}',
      },
    });
    const planIn = new PassThrough();
    const planOutStream = new PassThrough();
    let planOut = '';
    planOutStream.on('data', (chunk) => { planOut += String(chunk); });
    // Start fresh or resume?: 1, Ready?: 1, Products: 1, Model: 1, Start: 1
    planIn.end(['1', '1', '1', '1', '1'].join('\n') + '\n');
    const planCode = await start('integration', {
      repo: planRepo,
      sandbox: { kind: 'plan' },
      env: {
        HOME: tempDir('me2268-plan-piped-home'),
        PATH: [planClaude.bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        FAKE_CLAUDE_STATE: planClaude.state,
      },
      io: new Prompter(planIn, planOutStream, true),
      bundlePath: SKILLS_SOURCE,
      client: 'claude',
      mode: 'auto',
      exclude: [],
      offerLog: false,
      explicitDir: true,
    });
    assert.equal(planCode, 130, planOut);
    const planReport = planOut.slice(planOut.indexOf('Session ended'));
    assert.match(planReport, /Action to unblock:/);
    assert.doesNotMatch(planReport, /Sign in to: Straddle Sandbox|Reconnect Sandbox|straddle auth login/i);
    assert.match(planReport, /Next: .*straddle-wizard plan/);
    assert.doesNotMatch(planReport, /Next: .*straddle-wizard resume/);
  });

  test('retryStep preserves priorSandbox and forwards the explicit target step', async () => {
    const repo = nextRepo();
    writeFiles(repo, { 'straddle-integration-plan.md': APPROVED_PLAN });
    const saved = newReceipt({ repo, program: 'integration', pid: process.pid });
    saved.state = 'blocked';
    saved.stateReason = 'Test blocked.';
    saved.client = null;
    saved.mode = 'manual';
    saved.context.choices = {
      products: 'charges',
      integrationType: 'direct',
      sdk: 'TypeScript',
      notificationPath: 'webhook endpoint',
    };
    saveReceipt(saved);
    let handoffPrompt = '';
    const workspace = new Workspace({
      show(page, send) {
        if (page.kind === 'busy') return;
        queueMicrotask(() => {
          if (page.kind === 'handoff') {
            handoffPrompt = page.lines.join('\n');
            send({ kind: 'choose', index: 2 });
          } else {
            send({ kind: 'choose', index: 0 });
          }
        });
      },
      release() { },
    });
    const retryHome = tempDir('me2268-retry-step-home');
    const retryEnv: NodeJS.ProcessEnv = { HOME: retryHome, USERPROFILE: retryHome, PATH: '/usr/bin:/bin' };
    const savedCli = cliStore(repo, retryEnv).save?.('sk_sandbox_connected_prior_123') === true;
    workspace.project(repo);
    workspace.sandbox = savedCli ? { kind: 'connected', access: 'Direct' } : { kind: 'setup', access: 'Direct' };
    try {
      const code = await retryStep({
        repo,
        env: savedCli ? retryEnv : { ...CONFIGURED, ...retryEnv },
        io: workspace,
        workspace,
        exclude: [],
        offerLog: false,
        client: undefined,
        mode: undefined,
        bundlePath: SKILLS_SOURCE,
      }, { reconnectSandbox: false, step: 'straddle-test' });
      assert.equal(code, 0);
      assert.deepEqual(workspace.sandbox, savedCli ? { kind: 'connected', access: 'Direct' } : { kind: 'setup', access: 'Direct' });
      assert.match(handoffPrompt, /Straddle Wizard program: straddle-test → straddle-go-live\. Start at straddle-test\./);
      assert.match(handoffPrompt, /This step is being retried after an earlier stop\. Retrying is not permission to write: earlier conversational approvals do not count, every Sandbox write requires a fresh preview and explicit yes, and a plan approval counts only as recorded in the plan file with a matching hash\./);
      assert.doesNotMatch(handoffPrompt, /Start at straddle-setup\./);
    } finally {
      workspace.release();
    }
  });

  test('remote OAuth and managed MCP launches persist the connection used for recovery', async () => {
    const mcpRepo = nextRepo();
    const apiMcp401Setup = [
      '# Straddle setup report',
      '',
      'Status: blocked',
      '',
      '## Checks',
      '| Check | Result | Evidence |',
      '| --- | --- | --- |',
      '| API MCP authenticated (straddle-api) | Failed: HTTP 401 Unauthorized (OAuth token expired) | mcp_straddle_api |',
      '',
    ].join('\n');
    const mcpClaude = fakeClaude();
    mcpClaude.sessions({
      'straddle-setup': {
        steps: ['01-check'],
        writes: [{ path: 'straddle-setup.md', content: apiMcp401Setup }],
        text: handoff('straddle-setup', 'blocked'),
      },
    });
    const mcpRun = await runWizard(['setup'], { cwd: mcpRepo, claude: mcpClaude, env: CONFIGURED, input: [...CHOOSE_CONTEXT, '1'] });
    assert.equal(mcpRun.code, 1, mcpRun.stdout + mcpRun.stderr);
    const loadedRemote = loadReceipt(mcpRepo);
    assert.equal(loadedRemote.kind, 'found');
    if (loadedRemote.kind !== 'found') return;
    assert.equal(loadedRemote.receipt.sessions[0]?.managedMcp, false);
    const remoteDiag = diagnoseSavedStop(loadedRemote.receipt, { env: CONFIGURED });
    assert.equal(remoteDiag.recovery.kind, 'mcp-oauth');
    assert.match(remoteDiag.recovery.action, /in your coding agent/);
    assert.equal(remoteDiag.recovery.canReconnectSandbox, false);

    const root = realpathSync(tempDir('managed-wizard'));
    const binary = join(root, 'bin', 'straddle');
    cpSync(join(ROOT, 'src'), join(root, 'src'), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
    writeFiles(root, {
      'node_modules/@straddlecom/cli/resolve.js': `module.exports = { binaryPath: () => ${JSON.stringify(binary)} };`,
      'bin/straddle': `#!/bin/sh
case "$1 $2" in
  "--version ") echo 'straddle 1.4.0' ;;
  "auth status") test -s "$5" && echo '{"authenticated":true,"environment":"sandbox","environments_configured":["sandbox"]}' ;;
  "mcp stdio") test -s "$4" ;;
  *) exit 1 ;;
esac
`,
    });
    chmodSync(binary, 0o755);
    for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
      if (entry !== '@straddlecom') symlinkSync(join(ROOT, 'node_modules', entry), join(root, 'node_modules', entry));
    }
    const managedRepo = nextRepo();
    const env = savedLogin();
    const managed = await runWizard(['setup'], {
      cli: join(root, 'src', 'cli.ts'), cwd: managedRepo, claude: mcpClaude, env, input: [...CHOOSE_CONTEXT, '1'],
    });
    assert.equal(managed.code, 1, managed.stdout + managed.stderr);
    const args = launches(mcpClaude).at(-1)!;
    assert.ok(args.includes('--strict-mcp-config'), managed.stdout);
    assert.ok(args.includes('--mcp-config'), managed.stdout);
    const mcpServers = JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers;
    assert.deepEqual(mcpServers['straddle-api'].args, ['mcp', 'stdio', '--config', join(env.HOME, '.config', 'straddle', 'config.toml')]);
    assert.deepEqual(mcpServers['straddle-docs'], { type: 'http', url: 'https://mcp.straddle.com/docs' });
    const launched = readReceipt(managedRepo);
    assert.equal(launched.sessions[0]?.managedMcp, true);
    const managedDiag = diagnoseSavedStop(launched, { env });
    assert.equal(managedDiag.recovery.kind, 'mcp-oauth');
    assert.equal(managedDiag.recovery.canReconnectSandbox, true);

    const receiptFile = join(mcpRepo, '.straddle-wizard', 'receipt.json');
    const tampered = JSON.parse(readFileSync(receiptFile, 'utf8'));
    tampered.sessions[0].managedMcp = 'yes';
    writeFileSync(receiptFile, JSON.stringify(tampered, null, 2));
    const loadedTampered = loadReceipt(mcpRepo);
    assert.equal(loadedTampered.kind, 'invalid');
    if (loadedTampered.kind === 'invalid') {
      assert.match(loadedTampered.reason, /invalid session managedMcp/);
    }
  });
});

test('wizard upgrade refuses to overwrite a run saved by another window while the Apply menu was open', async () => {
  for (const seedPrior of [false, true]) {
    const repo = existingStraddleRepo({ 'package.json': '{"dependencies":{"@straddlecom/straddle":"0.1.0"}}' });
    let prior: ReturnType<typeof newReceipt> | undefined;
    if (seedPrior) {
      prior = newReceipt({ repo, program: 'plan', pid: process.pid });
      prior.context.choices = { products: 'charges', sdk: 'TypeScript', integrationType: 'direct', notificationPath: 'webhook endpoint' };
      saveReceipt(prior);
    }
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    let injected = false;
    let concurrentRaw = '';
    output.on('data', (chunk) => {
      out += chunk.toString();
      if (!injected && out.includes('Choose [1]: ')) {
        injected = true;
        const other = newReceipt({ repo, program: 'plan', pid: process.pid });
        other.context.choices = { products: 'payouts', sdk: 'TypeScript', integrationType: 'direct', notificationPath: 'webhook endpoint' };
        saveReceipt(other, prior ? { previous: prior, prepare() { } } : undefined);
        concurrentRaw = readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8');
        input.end('1\n');
      }
    });
    await assert.rejects(
      () => upgrade({
        repo,
        io: new Prompter(input, output, true),
        exclude: [],
        client: 'claude',
        mode: 'manual',
        env: { ...process.env, STRADDLE_WIZARD_OFFLINE: '1' },
        bundlePath: SKILLS_SOURCE,
        explicitDir: true,
        offerLog: false,
      }),
      ReceiptConflict,
    );
    assert.equal(readFileSync(join(repo, '.straddle-wizard', 'receipt.json'), 'utf8'), concurrentRaw);
  }
});

test('Use existing session emits session=existing-session readiness handoff and hardened guidance without assuming managed MCP', async () => {
  const repo = nextRepo();
  const env = { ...process.env, HOME: tempDir('existing-session-home'), STRADDLE_API_KEY: 'sk_test_existing_only', STRADDLE_ENVIRONMENT: 'sandbox', STRADDLE_WIZARD_OFFLINE: '1' };
  const res = await runWizard(['setup', '--plain', '--client', 'cursor', '--mode', 'manual'], {
    cwd: repo,
    env,
    input: ['1', '1', '1', '2'],
  });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  assert.match(
    res.stdout,
    /Straddle Wizard readiness: session=existing-session; environment=sandbox; destination=https:\/\/sandbox\.straddle\.com; credentials=env-var; account_scope=unknown; access=unknown; cli_reachability=not-run; cli_auth=not-run; api_mcp=not-run; app_env=not-needed/,
  );
  assert.match(res.stdout, /does not inherit Wizard's environment, PATH, or managed MCP/);
  assert.match(res.stdout, /Use existing session: never assume inherited Wizard environment variables, PATH, or managed MCP/);
  assert.doesNotMatch(res.stdout, /managed-stdio-verified|managed-stdio-configured|sk_test_existing_only/);
  const saved = readReceipt(repo);
  assert.equal(saved.context.readiness?.session, 'existing-session');
  assert.equal(saved.context.readiness?.apiMcp, 'not-run');
});
