// Opening the UI in a window of its own (P38 point 7). Inside Herdr (`HC_TERMINAL_ID` set) it is
// opened as a new Herdr tab, the way Herdr's own + menu opens antctl: `herdr-app do tab.new` with the
// program's argv, in the space of the terminal the call came from, and never shown over the
// session (`--focus false`: it is added last in its space and keeps the shown space and tab), never
// a pane beside it. Elsewhere it is a new terminal window: on Windows `Start-Process` of a new
// PowerShell window running `antctl ui <folder>`; on macOS Terminal.app through `osascript`; on
// Linux the desktop's `x-terminal-emulator` (best effort: with none found it is skipped).
// Everything here is best effort and silent: the caller never waits for it and never fails by it.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { runProgram } from '../proc/run.js';
import { resolveProgram } from '../proc/resolve.js';
import { systemProgram } from '../proc/env.js';
import { COMMAND } from '../name.js';

/**
 * What opens `antctl ui <folder>`: this program and its script, then the colony and the folder, and
 * the session it opens for (`--session`, P46 point 5) so `(this session)` marks the right one.
 */
export function uiArgv(home: string, folder: string, session?: string): string[] {
  const script = process.argv[1];
  return [
    process.execPath,
    ...(script ? [script] : []),
    '--colony',
    home,
    'ui',
    path.resolve(folder),
    ...(session === undefined ? [] : ['--session', session]),
  ];
}

/** The longest the caller waits for the program that makes the window. */
const WAIT_MS = 4_000;

export type Opened = 'herdr' | 'window' | 'skipped';

const clean = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((one): one is [string, string] => one[1] !== undefined),
  );

/** A word quoted for PowerShell: single quotes, doubled inside. */
const psQuote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** The PowerShell script that runs `argv` (the window stays only when it ends with an error). */
export function powershellScript(argv: readonly string[]): string {
  const [program = '', ...rest] = argv;
  return `& ${psQuote(program)} ${rest.map(psQuote).join(' ')}; if ($LASTEXITCODE -ne 0) { Read-Host '${COMMAND} ui stopped with an error; press Enter to close' }`;
}

/**
 * Starts `program` with its output dropped. With `wait`, it resolves when the program exits (at
 * most `WAIT_MS`): the PowerShell that runs `Start-Process` must live until the window is
 * made, which the caller's own exit would otherwise cut short. Without it, when it has started.
 */
function detached(program: string, args: string[], cwd: string, wait: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(systemProgram(program), args, {
        cwd,
        // On Windows a detached process has no console, and the window it opens then fails to start.
        detached: process.platform !== 'win32',
        stdio: 'ignore',
        windowsHide: false,
      });
      let timer: NodeJS.Timeout | undefined;
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        if (!wait) {
          child.unref();
          return resolve(true);
        }
        timer = setTimeout(() => resolve(true), WAIT_MS);
      });
      child.once('exit', (code) => {
        if (timer) clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Opens the UI as a Herdr tab; false when Herdr's app command isn't there or refuses. */
async function inHerdr(argv: string[], folder: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const app = resolveProgram({ command: 'herdr-app' }, env);
  if (!app) return false;
  const all = clean(env);
  // The space of the terminal the call came from: its `herdr.space` label (what the + menu passes).
  let space: string | undefined;
  const hc = resolveProgram({ command: 'hc' }, env);
  const terminal = env.HC_TERMINAL_ID;
  if (hc && terminal) {
    const got = await runProgram({
      program: hc.program,
      args: [...hc.prefix, 'get', terminal, '--json'],
      env: all,
      cwd: folder,
      timeoutMs: 4_000,
    });
    try {
      const labels = (JSON.parse(got.stdout) as { labels?: Record<string, string> }).labels;
      space = labels?.['herdr.space'];
    } catch {
      // Without it the tab goes to the shown space, as `tab.new` does by default.
    }
  }
  const made = await runProgram({
    program: app.program,
    args: [
      ...app.prefix,
      'do',
      'tab.new',
      '--argv',
      JSON.stringify(argv),
      '--folder',
      folder,
      ...(space ? ['--space', space] : []),
      '--focus',
      'false',
    ],
    env: all,
    cwd: folder,
    timeoutMs: 8_000,
  });
  return made.code === 0 && !made.error && !made.timedOut;
}

/** Opens `antctl ui <folder>` in a window of its own; resolves once it was asked for. */
export async function openUiWindow(options: {
  home: string;
  folder: string;
  env: NodeJS.ProcessEnv;
  /** The session it opens for (P46 point 5). */
  session?: string | undefined;
  platform?: NodeJS.Platform;
}): Promise<Opened> {
  const { env, folder } = options;
  const platform = options.platform ?? process.platform;
  const argv = uiArgv(options.home, folder, options.session);
  if (env.HC_TERMINAL_ID && (await inHerdr(argv, folder, env).catch(() => false))) return 'herdr';
  if (platform === 'win32') {
    // Start-Process of a new PowerShell window; the script travels encoded, so no quoting reaches it.
    const encoded = Buffer.from(powershellScript(argv), 'utf16le').toString('base64');
    const outer = `Start-Process -FilePath ${psQuote(systemProgram('powershell.exe', env))} -WorkingDirectory ${psQuote(folder)} -ArgumentList '-NoLogo','-EncodedCommand','${encoded}'`;
    const ok = await detached(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', outer],
      folder,
      true,
    );
    return ok ? 'window' : 'skipped';
  }
  const line = argv.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(' ');
  if (platform === 'darwin') {
    const script = `tell application "Terminal" to do script "cd ${folder.replaceAll('\\', '\\\\').replaceAll('"', '\\"')} && ${line.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    return (await detached('osascript', ['-e', script], folder, true)) ? 'window' : 'skipped';
  }
  const terminal = resolveProgram({ command: 'x-terminal-emulator' }, env);
  if (!terminal) return 'skipped';
  const ok = await detached(terminal.program, [...terminal.prefix, '-e', ...argv], folder, false);
  return ok ? 'window' : 'skipped';
}
