// The runtime interface (ADR-0019, FR-11.01; P07 phase 2): how a run's launcher is started, how its
// turns go through it, its status, its stop and its logs, the same for both runtimes. The native
// runtime starts the launcher in a terminal of the daemon's terminal host (ADR-0032 point 1), or as
// the serving process's hidden child where there's no host (`check`, `init`, or the host off); a
// terminal manager's starts it in a live terminal (runtime/herdr/runtime.ts). Either way the
// launcher holds the serving process's pipe, each turn is its next message, and the logs are the
// run's in the ledger, already redacted.
import type { Ledger, RunRow } from '../ledger/ledger.js';
import { LAUNCH_HANDLE_ENV } from '../name.js';
import { isAlive } from '../proc/start-time.js';
import type { HostedTerminal, TerminalHost, TerminalSize } from '../terminals/host.js';
import { terminalLabels } from './herdr/runtime.js';
import { readRunActions, type LoggedAction } from '../runs/logs.js';
import type { RuntimeName } from './names.js';
import type { Launcher, LaunchPlace, TurnOptions, TurnResult } from './native.js';

/** What starts launchers on a pipe: the serving process's (`PipeServer`). */
export interface LauncherHost {
  readonly address: string;
  launch(run: string, place?: LaunchPlace): Promise<Launcher>;
}

/** What starting a run's launcher needs to know of it. */
export interface LaunchRequest {
  run: RunRow;
  /** The run's working folder. */
  cwd: string;
  /** The goal it serves; none for a test task or a wake run outside any goal. */
  goal: string | null;
  /** Your colony. */
  home: string;
  /** The folder its work belongs to (P35): its main session's space, else its project's; none for neither. */
  space?: string | null;
  /** The task that started its task (an explicit parent, or its assigner's live task), for a tree. */
  parent?: string | null;
  /** The session at the top of its task's chain (P47), for a terminal manager's sidebar; none for none. */
  session?: string | null;
}

/** What a terminal taken over by hand gets (P07 point 0.8): the tool to open, and what to say. */
export interface Handover {
  /** The tool's interactive mode on the run's session, in the run's environment minus its token. */
  command?: { program: string; args: string[]; env: Record<string, string>; cwd: string };
  /** Printed before it opens, and after it exits. */
  before: string[];
  after: string[];
}

/** A run as its runtime sees it (ADR-0019 `status`). */
export interface RunStatus {
  runtime: RuntimeName;
  /** Its launcher runs. */
  alive: boolean;
  /** Under a terminal manager: the terminal, and whether it's still there. */
  terminal?: { address: string; name: string | null; there: boolean };
}

export interface Runtime {
  readonly name: RuntimeName;
  /** Starts the run's launcher; resolves once it has connected over the pipe. */
  start(host: LauncherHost, request: LaunchRequest): Promise<Launcher>;
  /** The run's next turn, through its launcher (a message is one, ADR-0024). */
  deliver(launcher: Launcher, turn: TurnOptions): Promise<TurnResult>;
  status(run: RunRow): Promise<RunStatus>;
  /** Ends the launcher and its agent's tree. */
  stop(launcher: Launcher): Promise<void>;
  /** The run's actions from line `from` on, from its log in the ledger. */
  logs(
    home: string,
    goal: string,
    run: RunRow,
    from?: number,
  ): { actions: LoggedAction[]; next: number };
  /**
   * Instead of `stop`, when `take` was typed into the run's terminal (P07 point 0.8): the terminal
   * becomes yours (labelled `taken=yes` when a tool opens in it), and the launcher closes its pipe
   * and starts the tool's interactive mode there. Only a runtime with terminals has it.
   */
  takeOver?(launcher: Launcher, handover: Handover): Promise<void>;
  /** After the run ended: e.g. its terminal removed once its task is final (P07 point 0.7). */
  release?(ledger: Ledger, run: RunRow, home: string): Promise<void>;
}

/** The size a run's terminal in the daemon's host has; a watching console never changes it. */
export const RUN_TERMINAL_SIZE: TerminalSize = { cols: 120, rows: 36 };

/** Where the native runtime starts launchers: the daemon's terminal host, and its environment. */
export interface NativeHosting {
  terminals: TerminalHost;
  /** The daemon's environment, the launcher's (its turns' environments come over the pipe). */
  env: NodeJS.ProcessEnv;
  /** Hears of each run's terminal once it's open. */
  opened?: (run: string, terminal: HostedTerminal) => void;
}

/**
 * A run's launcher in a new terminal of the daemon's host (ADR-0032 points 1 and 2): `launcher.js
 * --pipe <pipe>` with its handle in the environment, as in a terminal manager's terminal, so it
 * prints the run's actions as the serving side sends them (rendered and redacted); labelled with
 * the run, its kind, its agent, task and goal. Nothing typed reaches it (the pipe lets consoles
 * only watch a run's terminal), and it ends with its launcher.
 */
export function hostedPlace(hosting: NativeHosting, request: LaunchRequest): LaunchPlace {
  return {
    start: ({ pipe, handle, entry }) => {
      const terminal = hosting.terminals.open({
        argv: [process.execPath, entry, '--pipe', pipe],
        cwd: request.cwd,
        env: { ...hosting.env, [LAUNCH_HANDLE_ENV]: handle },
        ...RUN_TERMINAL_SIZE,
        kind: 'run',
        labels: terminalLabels(request.run, request, []),
      });
      hosting.opened?.(request.run.id, terminal);
      const kill = async (): Promise<void> => {
        await terminal.kill();
      };
      return Promise.resolve({
        abandon: kill,
        force: kill,
        display: true,
        exited: terminal.exited.then(
          (exit) =>
            `its terminal ended (${exit.code === null ? `signal ${String(exit.signal)}` : `code ${exit.code}`})`,
        ),
      });
    },
  };
}

/**
 * The native runtime (FR-11.02): the launcher runs in a terminal of the daemon's terminal host
 * when it's given one that's on, so consoles can watch the run live; otherwise it's the serving
 * process's hidden child (ADR-0032 point 4). Turns, usage, exits and the ledger's rows are the
 * same either way: the launcher relays them over the pipe as before.
 */
export class NativeRuntime implements Runtime {
  readonly name = 'native' as const;

  constructor(private readonly hosting?: NativeHosting) {}

  start(host: LauncherHost, request: LaunchRequest): Promise<Launcher> {
    if (this.hosting?.terminals.state.on) {
      return host.launch(request.run.id, hostedPlace(this.hosting, request));
    }
    return host.launch(request.run.id);
  }

  deliver(launcher: Launcher, turn: TurnOptions): Promise<TurnResult> {
    return launcher.turn(turn);
  }

  async status(run: RunRow): Promise<RunStatus> {
    return { runtime: this.name, alive: run.launcher !== null && (await isAlive(run.launcher)) };
  }

  stop(launcher: Launcher): Promise<void> {
    return launcher.end();
  }

  logs(
    home: string,
    goal: string,
    run: RunRow,
    from = 0,
  ): { actions: LoggedAction[]; next: number } {
    return readRunActions(home, goal, run.id, from);
  }
}

/** The native runtime with no terminal host: each launcher is a hidden child. */
export const NATIVE: Runtime = new NativeRuntime();
