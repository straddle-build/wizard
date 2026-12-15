import { spawnSync } from 'node:child_process';
import { resolveExecutable, safeSubprocessEnv } from './exec-path.ts';

interface LaunchRequest {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  repo: string;
  nodeExec: string;
  cliEntry: string;
  runId: string;
}

const appleActions = {
  ghostty: `tell application "Ghostty"
    set cfg to new surface configuration
    set command of cfg to cmd
    split (focused terminal of selected tab of front window) direction right with configuration cfg
  end tell`,
  iterm2: `tell application "iTerm2"
    tell current session of current window to split vertically with default profile command cmd
  end tell`,
  'terminal-app': 'tell application "Terminal" to do script cmd',
};

interface TerminalLaunch {
  terminal: 'tmux' | 'zellij' | 'tern' | 'kitty' | 'wezterm' | 'windows-terminal' | keyof typeof appleActions;
  bin: string;
  args: string[];
}

export const COMPANION_RUN_ID = /^[a-f0-9]{32}$/;

export function planTerminalLaunch({ env, platform, repo, nodeExec, cliEntry, runId }: LaunchRequest): TerminalLaunch | null {
  if (!COMPANION_RUN_ID.test(runId) || !cliEntry) return null;
  const command = [nodeExec, cliEntry, 'companion', '--run', runId];
  if (env.TMUX) {
    // tmux treats a trailing semicolon as a command separator even in argv mode.
    const args = ['split-window', '-h', '-c', repo, '--', ...command].map(arg => arg.replace(/;$/, '\\;'));
    return { terminal: 'tmux', bin: 'tmux', args };
  }
  const args = ['--cwd', repo, '--', ...command];
  if (env.ZELLIJ || env.ZELLIJ_SESSION_NAME) {
    return { terminal: 'zellij', bin: 'zellij', args: ['action', 'new-pane', '--direction', 'right', ...args] };
  }
  if (env.TERN_PANE && !env.TERN_PANE.startsWith('-')) {
    return { terminal: 'tern', bin: 'tern', args: ['split', env.TERN_PANE, 'right', ...args] };
  }
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') {
    return { terminal: 'kitty', bin: 'kitty', args: ['@', 'launch', '--type=window', '--location=vsplit', ...args] };
  }
  if (env.WEZTERM_PANE) return { terminal: 'wezterm', bin: 'wezterm', args: ['cli', 'split-pane', '--right', ...args] };
  if (platform === 'win32' && env.WT_SESSION) {
    const args = ['-w', '0', 'split-pane', '-V', '-d', repo, '--', ...command].map(arg => arg.replaceAll(';', '\\;'));
    return { terminal: 'windows-terminal', bin: 'wt.exe', args };
  }
  if (platform !== 'darwin') return null;
  const terminal = env.TERM_PROGRAM === 'ghostty' || env.GHOSTTY_RESOURCES_DIR ? 'ghostty'
    : env.TERM_PROGRAM === 'iTerm.app' ? 'iterm2' : env.TERM_PROGRAM === 'Apple_Terminal' ? 'terminal-app' : null;
  if (!terminal) return null;
  const script = `on run argv
  set cmd to ""
  repeat with arg in argv
    if cmd is not "" then set cmd to cmd & " "
    set cmd to cmd & quoted form of (arg as text)
  end repeat
  ${appleActions[terminal]}
end run`;
  return { terminal, bin: 'osascript', args: ['-e', script, ...command] };
}

export function launchTerminalPane(request: LaunchRequest): boolean {
  const plan = planTerminalLaunch(request);
  if (!plan) return false;
  const opts = { cwd: request.repo, platform: request.platform };
  const env = safeSubprocessEnv(request.env, opts);
  delete env.KITTY_LISTEN_ON;
  const exe = resolveExecutable(plan.bin, env, opts);
  if (!exe) return false;
  const child = spawnSync(exe, plan.args, {
    cwd: request.repo, env, stdio: 'ignore', windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
  });
  return !child.error && child.status === 0;
}
