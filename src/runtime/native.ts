// The native runtime's turns (ADR-0019, ADR-0020; P06 points 0.13 and 0.14): each run's agent runs
// under a launcher, which the serving process starts as its child and talks to over its pipe. A
// turn is one message to the launcher: a real program and an argument array (never a shell), the
// prompt on stdin, the built environment and nothing else. The launcher reports the agent's pid and
// start time, relays its output line by line, which goes to the run's log and is kept for the
// adapter's readers, and reports its exit. It stops a turn that prints nothing within its start-up
// time or runs past its time limit (both on its awake clock), or that the serving side stops, with
// everything the turn started. The next turn of the same run is the launcher's next message
// (`deliver`). Ending the launcher, or losing the pipe, ends the agent's tree.
import { spawn } from 'node:child_process';
import type net from 'node:net';
import { killTree } from '../proc/kill.js';
import type { ProcessId } from '../proc/start-time.js';
import {
  PIPE_INTERFACE,
  type LauncherSays,
  type ServerSays,
  type ShownState,
} from '../pipe/protocol.js';

/** Output kept per stream for the readers (the log gets every line). */
const MAX_KEPT = 16 * 1024 * 1024;

/** How long an ended launcher may take to go before it's killed. */
const END_GRACE_MS = 10_000;

export interface TurnOptions {
  program: string;
  args: readonly string[];
  /** The whole environment (ADR-0012). */
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  /** The harness's own time limit for the turn, in awake time (ADR-0020). */
  timeoutMs: number;
  /** No output on stdout by then counts as a tool that didn't start (ADR-0017). */
  startTimeoutMs: number;
  /** Each line as it comes, from stdout or stderr. */
  onLine?: (stream: 'out' | 'err', line: string) => void;
  /** Once the process is running: its pid and start time (ADR-0020). */
  onStart?: (pid: number, startedAt: number) => void;
  /** Stops the turn with everything it started, e.g. when the command is stopped (FR-11.11). */
  signal?: AbortSignal | undefined;
  /**
   * The tool's own interactive mode, attached to the launcher's terminal (a desk, P11 point 0.4):
   * your keyboard is its input and its screen its output, nothing is relayed, and no time limit
   * applies.
   */
  attached?: boolean | undefined;
  /** For an attached turn: text printed to the launcher's terminal before the tool starts. */
  print?: string | undefined;
}

export interface TurnResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  /** Stopped at the time limit. */
  timedOut: boolean;
  /** Stopped for printing nothing within the start-up time. */
  silent: boolean;
  /** Why the program couldn't start. */
  error?: string;
  /** The launcher went away during the turn: the turn's agent went with it. */
  lost?: boolean;
  pid?: number;
  startedAt?: number;
  ms: number;
}

/**
 * How a run's launcher is started (ADR-0019): as the serving process's child (the native runtime),
 * or in a terminal manager's terminal. It's given the pipe and the one-time handle.
 */
export interface LaunchPlace {
  start(launch: { pipe: string; handle: string; entry: string }): Promise<StartedLauncher>;
  /** How long the launcher may take to connect, in awake time; the pipe's own default otherwise. */
  connectTimeoutMs?: number;
}

/** A launcher as its place started it, before and after it connected. */
export interface StartedLauncher {
  /** Ends what was started, when the launcher never connected. */
  abandon(): Promise<void>;
  /** Resolves with why, should it end before connecting. */
  exited?: Promise<string>;
  /**
   * Ends a launcher still there after `end`'s grace: a terminal's interrupt, then its kill. Without
   * it, the launcher's tree is killed by its pid.
   */
  force?: () => Promise<void>;
  /** The launcher shows the run on a screen (P07 point 0.5): it's sent `show` lines. */
  display?: boolean;
  /** Its terminal under a terminal manager: address and name. */
  terminal?: { address: string; name: string | null };
}

/**
 * A desk's place (P11 point 0.4): `launcher.js <pipe> <handle>` with this Node, as a child attached
 * to this command's terminal, so the tool it starts is too.
 */
export const ATTACHED_PLACE: LaunchPlace = {
  start: ({ pipe, handle, entry }) => {
    const child = spawn(process.execPath, [entry, pipe, handle], { stdio: 'inherit' });
    const exited = new Promise<string>((resolve) => {
      child.once('error', (error) => resolve(error.message));
      child.once('exit', (code) => resolve(`it exited (code ${String(code)})`));
    });
    return Promise.resolve({
      abandon: async () => {
        if (child.pid !== undefined && child.exitCode === null) await killTree(child.pid);
      },
      exited,
    });
  },
};

/** The native runtime's place: `launcher.js <pipe> <handle>` with this Node, as a hidden child. */
export const NATIVE_PLACE: LaunchPlace = {
  start: ({ pipe, handle, entry }) => {
    const child = spawn(process.execPath, [entry, pipe, handle], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const exited = new Promise<string>((resolve) => {
      child.once('error', (error) => resolve(error.message));
      child.once('exit', (code) => resolve(`it exited (code ${String(code)})`));
    });
    return Promise.resolve({
      abandon: async () => {
        if (child.pid !== undefined && child.exitCode === null) await killTree(child.pid);
      },
      exited,
    });
  },
};

interface Pending {
  turn: number;
  options: TurnOptions;
  stdout: string;
  stderr: string;
  pid?: number;
  startedAt?: number;
  resolve: (result: TurnResult) => void;
  abort?: () => void;
}

/** A run's launcher, as its serving process holds it: one connection for the run's life. */
export class Launcher {
  private turns = 0;
  private pending: Pending | undefined;
  private closed = false;
  private readonly gone: Promise<void>;
  private ping: NodeJS.Timeout | undefined;

  constructor(
    private readonly socket: net.Socket,
    /** The launcher's own process (ADR-0020): the tree walk and leftovers look for it. */
    readonly process: ProcessId,
    readonly run: string,
    heartbeatMs: number,
    /** What its place says of it: a terminal, a display, how to force it to end. */
    readonly place: Partial<StartedLauncher> = {},
  ) {
    this.gone = new Promise((resolve) => {
      socket.once('close', () => {
        this.closed = true;
        if (this.ping) clearInterval(this.ping);
        const pending = this.pending;
        this.pending = undefined;
        if (pending) {
          pending.abort?.();
          pending.resolve(this.result(pending, { lost: true, error: 'the launcher went away' }));
        }
        resolve();
      });
    });
    if (heartbeatMs > 0) {
      this.ping = setInterval(() => this.send({ v: PIPE_INTERFACE, type: 'ping' }), heartbeatMs);
      this.ping.unref();
    }
  }

  get alive(): boolean {
    return !this.closed;
  }

  private send(message: ServerSays): void {
    if (!this.closed && !this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  private result(pending: Pending, rest: Partial<TurnResult> & { ms?: number }): TurnResult {
    return {
      stdout: pending.stdout,
      stderr: pending.stderr,
      code: null,
      signal: null,
      timedOut: false,
      silent: false,
      ms: 0,
      ...(pending.pid === undefined ? {} : { pid: pending.pid }),
      ...(pending.startedAt === undefined ? {} : { startedAt: pending.startedAt }),
      ...rest,
    };
  }

  /** Called when `take` is typed into the launcher's terminal (P07 point 0.8). */
  onTake: (() => void) | undefined;

  /** One message from the launcher. */
  receive(message: LauncherSays): void {
    if (message.type === 'take') {
      if (this.place.display) this.onTake?.();
      return;
    }
    const pending = this.pending;
    if (!pending || message.type === 'hello' || message.turn !== pending.turn) return;
    switch (message.type) {
      case 'started':
        pending.pid = message.pid;
        pending.startedAt = message.startedAt;
        pending.options.onStart?.(message.pid, message.startedAt);
        break;
      case 'line': {
        const kept = message.stream === 'out' ? pending.stdout : pending.stderr;
        if (kept.length < MAX_KEPT) {
          if (message.stream === 'out') pending.stdout += `${message.line}\n`;
          else pending.stderr += `${message.line}\n`;
        }
        pending.options.onLine?.(message.stream, message.line);
        break;
      }
      case 'exited':
        this.pending = undefined;
        pending.abort?.();
        pending.resolve(
          this.result(pending, {
            code: message.code,
            signal: message.signal,
            timedOut: message.timedOut,
            silent: message.silent,
            ms: message.ms,
            ...(message.error === undefined ? {} : { error: message.error }),
          }),
        );
        break;
    }
  }

  /**
   * Lines for a launcher in a terminal to print, already rendered and redacted, with the state it
   * reports (P07 point 0.5); nothing for a launcher with no screen.
   */
  show(lines: readonly string[], status?: ShownState): void {
    if (!this.place.display) return;
    this.send({
      v: PIPE_INTERFACE,
      type: 'show',
      lines: [...lines],
      ...(status ? { status } : {}),
    });
  }

  /** Runs one turn under the launcher; it resolves when the turn's agent has exited. */
  turn(options: TurnOptions): Promise<TurnResult> {
    if (this.pending) throw new Error(`run ${this.run} has a turn going already`);
    const turn = ++this.turns;
    return new Promise((resolve) => {
      const pending: Pending = { turn, options, stdout: '', stderr: '', resolve };
      if (this.closed) {
        resolve(this.result(pending, { lost: true, error: 'the launcher went away' }));
        return;
      }
      this.pending = pending;
      const stop = (): void => this.send({ v: PIPE_INTERFACE, type: 'stop', turn });
      if (options.signal) {
        options.signal.addEventListener('abort', stop, { once: true });
        pending.abort = () => options.signal?.removeEventListener('abort', stop);
      }
      this.send({
        v: PIPE_INTERFACE,
        type: 'turn',
        turn,
        program: options.program,
        args: [...options.args],
        env: options.env,
        cwd: options.cwd,
        stdin: options.stdin,
        timeoutMs: options.timeoutMs,
        startTimeoutMs: options.startTimeoutMs,
        ...(options.attached ? { attached: true } : {}),
        ...(options.attached && options.print ? { print: options.print } : {}),
      });
      if (options.signal?.aborted) stop();
    });
  }

  /**
   * Hands the launcher's terminal over (P07 point 0.8): it closes its pipe and starts `command`
   * attached to the terminal, printing `before` and `after`; resolves once the pipe is closed. One
   * that doesn't close it in time is ended as `end` would.
   */
  takeOver(handover: {
    command?: { program: string; args: string[]; env: Record<string, string>; cwd: string };
    before: string[];
    after: string[];
  }): Promise<void> {
    return this.leave({
      v: PIPE_INTERFACE,
      type: 'takeover',
      ...(handover.command ? { command: handover.command } : {}),
      before: handover.before,
      after: handover.after,
    });
  }

  /**
   * Tells the launcher to end (its agent's tree goes with it) and waits for it to go; one that
   * doesn't go in time is killed with its tree.
   */
  end(): Promise<void> {
    return this.leave({ v: PIPE_INTERFACE, type: 'end' });
  }

  /** Sends `message`, after which the launcher closes its pipe, and waits for it to. */
  private async leave(message: ServerSays): Promise<void> {
    if (this.closed) return;
    this.send(message);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), END_GRACE_MS);
    });
    const outcome = await Promise.race([this.gone, late]);
    clearTimeout(timer);
    if (outcome === 'late') {
      if (this.place.force) await this.place.force().catch(() => killTree(this.process.pid));
      else await killTree(this.process.pid);
      this.socket.destroy();
    }
  }
}
