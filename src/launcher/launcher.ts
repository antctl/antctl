// The launcher (ADR-0019, ADR-0020, FR-11.28; P06 point 0.13): the small program every agent runs
// under. The serving process (the daemon, or `check` and `init`) starts it for a run, with no shell
// and no window, passing its pipe and a one-time handle. It connects with the handle and keeps the
// connection for the run's life: for each turn it gets the program, arguments, environment, folder,
// prompt and time limit, starts the agent from them (never through a shell), reports its pid and
// start time, relays each output line and reports the exit. Logs, redaction and parsing stay in the
// serving process; the launcher never opens the ledger. When the pipe closes, when it's told to, or
// when no heartbeat has come for its timeout of awake time, it ends the agent's whole tree and
// exits, so no agent outlives the process serving it.
//
// In a terminal manager's terminal (ADR-0019, P07 points 0.4 and 0.5) it's run as
// `launcher.js --pipe <pipe>` with its handle in ANTCTL_LAUNCH_HANDLE, which it takes out of its
// own environment before anything else. There it prints what the serving process sends it to show
// (already rendered and redacted, never the agent's raw output) and reports its state with OSC 7501
// (the Program Status Protocol: `state` and `app`). Typing `take` into it takes the terminal over
// by hand (P07 point 0.8): the serving process stops the run, and the launcher closes its pipe and
// starts the tool's own interactive mode on the run's session attached to the terminal. Any other
// line gets a note: messages go through the ledger.
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import * as v from 'valibot';
import {
  LineReader,
  PIPE_INTERFACE,
  ServerSaysSchema,
  type LauncherSays,
  type ServerSays,
} from '../pipe/protocol.js';
import { AwakeClock, AwakeDeadline, whenPassed } from '../proc/awake.js';
import { killTree } from '../proc/kill.js';
import { ownStartTime } from '../proc/start-time.js';
import { COMMAND, LAUNCH_HANDLE_ENV } from '../name.js';
import type { ShownState } from '../pipe/protocol.js';
import { TAKE_WORD, TERMINAL_NOTE } from '../runs/render.js';

type TurnMessage = Extract<ServerSays, { type: 'turn' }>;
type TakeoverMessage = Extract<ServerSays, { type: 'takeover' }>;

/** Splits an agent's stream into lines as chunks arrive; the last partial line waits. */
class StreamLines {
  private rest = '';
  constructor(private readonly emit: (line: string) => void) {}
  push(chunk: string): void {
    const parts = (this.rest + chunk).split('\n');
    this.rest = parts.pop() ?? '';
    for (const part of parts) this.emit(part.replace(/\r$/, ''));
  }
  end(): void {
    if (this.rest !== '') this.emit(this.rest.replace(/\r$/, ''));
    this.rest = '';
  }
}

/** The OSC 7501 report of `state` (the Program Status Protocol, revision 0.4). */
export function statusReport(state: ShownState): string {
  return `\u001b]7501;state=${state}:app=${COMMAND}\u001b\\`;
}

/** The pipe and handle from the arguments, or from `--pipe` and the environment (a terminal). */
export function launchArguments(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): { address: string; handle: string; display: boolean } | undefined {
  if (argv[0] === '--pipe') {
    const handle = env[LAUNCH_HANDLE_ENV];
    if (!argv[1] || !handle) return undefined;
    return { address: argv[1], handle, display: true };
  }
  const [address, handle] = argv;
  return address && handle ? { address, handle, display: false } : undefined;
}

/**
 * Runs the launcher: `<pipe address> <handle>`, or `--pipe <pipe address>` with the handle in
 * the environment. Exits when its run is over.
 */
export function runLauncher(argv: readonly string[]): void {
  const found = launchArguments(argv, process.env);
  // The handle is valid once; nothing the launcher starts sees it.
  delete process.env[LAUNCH_HANDLE_ENV];
  if (!found) {
    process.stderr.write(
      `usage: launcher <pipe> <handle>, or --pipe <pipe> with ${LAUNCH_HANDLE_ENV}\n`,
    );
    process.exit(2);
  }
  const { address, handle, display } = found;
  const clock = new AwakeClock();
  const group = process.platform !== 'win32';
  let current: { turn: number; child: ChildProcess; attached?: boolean } | undefined;
  let heartbeat: AwakeDeadline | undefined;
  let cancelHeartbeat: (() => void) | undefined;
  let ending = false;
  /** `take` was typed and sent; the run is being stopped. */
  let taking = false;
  /** The run is over and the terminal is yours: the pipe is closed on purpose. */
  let takenOver = false;
  /** The tool's own interactive mode, once the terminal is taken over. */
  let tool: ChildProcess | undefined;

  const socket = net.createConnection(address);
  const send = (message: LauncherSays): void => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  };

  /** Ends the agent's tree (or, taken over, the tool's), if one runs, and exits. */
  const shutdown = (): void => {
    if (ending) return;
    ending = true;
    const pid = takenOver ? tool?.pid : current?.child.pid;
    const done = (): void => {
      socket.destroy();
      // What it was shown last reaches the screen before it goes.
      process.stdout.write('', () => process.exit(0));
    };
    if (pid === undefined) done();
    else
      void killTree(pid, { group: group && !takenOver && current?.attached !== true }).then(
        done,
        done,
      );
  };

  /**
   * Hands the terminal over (P07 point 0.8): the pipe closes, the turn's agent is gone, and the
   * tool's own interactive mode starts attached to the terminal, its keyboard included; once it
   * exits, how to hand the task back, and the launcher exits.
   */
  const takeOver = (message: TakeoverMessage): void => {
    if (takenOver || ending) return;
    takenOver = true;
    cancelHeartbeat?.();
    socket.destroy();
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      for (const line of message.after) process.stdout.write(`${line}\n`);
      process.stdout.write('', () => process.exit(0));
    };
    const begin = (): void => {
      for (const line of message.before) process.stdout.write(`${line}\n`);
      const command = message.command;
      if (!command) {
        finish();
        return;
      }
      // The keyboard is the tool's now.
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      try {
        // Never through a shell; its own window is this terminal.
        tool = spawn(command.program, command.args, {
          cwd: command.cwd,
          env: command.env,
          stdio: 'inherit',
        });
      } catch (error) {
        process.stdout.write(`── it didn't start: ${(error as Error).message}\n`);
        finish();
        return;
      }
      tool.once('error', (error) => {
        process.stdout.write(`── it didn't start: ${error.message}\n`);
        finish();
      });
      tool.once('exit', finish);
    };
    const pid = current?.child.pid;
    if (pid === undefined) begin();
    else void killTree(pid, { group }).then(begin, begin);
  };

  /**
   * A desk's turn (P11 point 0.4): the tool's own interactive mode attached to this terminal, in
   * the terminal's process group so the keyboard and the stop key reach it; nothing is relayed
   * and no time limit applies. The stop key is the tool's: the launcher ignores it.
   */
  const attachTurn = (message: TurnMessage): void => {
    const started = performance.now();
    const { turn } = message;
    // What comes first on the screen (a desk's "since you last looked"), each line from its start.
    if (message.print) process.stdout.write(message.print.replace(/\r?\n/g, '\r\n'));
    let child: ChildProcess;
    try {
      child = spawn(message.program, message.args, {
        cwd: message.cwd,
        env: message.env,
        stdio: 'inherit',
      });
    } catch (thrown) {
      send({
        v: PIPE_INTERFACE,
        type: 'exited',
        turn,
        code: null,
        signal: null,
        timedOut: false,
        silent: false,
        error: (thrown as Error).message,
        ms: 0,
      });
      return;
    }
    current = { turn, child, attached: true };
    if (child.pid !== undefined)
      send({ v: PIPE_INTERFACE, type: 'started', turn, pid: child.pid, startedAt: Date.now() });
    let error: string | undefined;
    child.on('error', (thrown) => {
      error = thrown.message;
    });
    child.on('close', (code, signal) => {
      current = undefined;
      send({
        v: PIPE_INTERFACE,
        type: 'exited',
        turn,
        code,
        signal,
        timedOut: false,
        silent: false,
        ...(error === undefined ? {} : { error }),
        ms: Math.round(performance.now() - started),
      });
    });
  };

  const startTurn = (message: TurnMessage): void => {
    if (current) return;
    if (message.attached) {
      attachTurn(message);
      return;
    }
    const started = performance.now();
    const child = spawn(message.program, message.args, {
      cwd: message.cwd,
      env: message.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group off Windows, so stopping it stops everything it started.
      detached: group,
    });
    current = { turn: message.turn, child };
    const { turn } = message;
    if (child.pid !== undefined)
      send({ v: PIPE_INTERFACE, type: 'started', turn, pid: child.pid, startedAt: Date.now() });
    let timedOut = false;
    let silent = false;
    let error: string | undefined;
    const stop = (): void => {
      if (child.pid !== undefined) void killTree(child.pid, { group });
    };
    const cancelLimit = whenPassed(new AwakeDeadline(clock, message.timeoutMs), () => {
      timedOut = true;
      stop();
    });
    let cancelQuiet: (() => void) | undefined = whenPassed(
      new AwakeDeadline(clock, message.startTimeoutMs),
      () => {
        silent = true;
        stop();
      },
    );
    const out = new StreamLines((line) =>
      send({ v: PIPE_INTERFACE, type: 'line', turn, stream: 'out', line }),
    );
    const err = new StreamLines((line) =>
      send({ v: PIPE_INTERFACE, type: 'line', turn, stream: 'err', line }),
    );
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      cancelQuiet?.();
      cancelQuiet = undefined;
      out.push(chunk);
    });
    child.stderr!.on('data', (chunk: string) => err.push(chunk));
    child.on('error', (thrown) => {
      error = thrown.message;
    });
    child.on('close', (code, signal) => {
      cancelLimit();
      cancelQuiet?.();
      out.end();
      err.end();
      current = undefined;
      send({
        v: PIPE_INTERFACE,
        type: 'exited',
        turn,
        code,
        signal,
        timedOut,
        silent,
        ...(error === undefined ? {} : { error }),
        ms: Math.round(performance.now() - started),
      });
    });
    // A tool that exits without reading its input closes the pipe; that's not an error here.
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(message.stdin);
  };

  const handleMessage = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const checked = v.safeParse(ServerSaysSchema, parsed);
    if (!checked.success) return;
    const message = checked.output;
    switch (message.type) {
      case 'welcome':
        heartbeat = new AwakeDeadline(clock, message.heartbeatTimeoutMs);
        cancelHeartbeat = whenPassed(heartbeat, shutdown);
        break;
      case 'refused':
      case 'end':
        shutdown();
        break;
      case 'ping':
        heartbeat?.renew();
        break;
      case 'turn':
        startTurn(message);
        break;
      case 'stop':
        if (current?.turn === message.turn && current.child.pid !== undefined) {
          void killTree(current.child.pid, { group: group && current.attached !== true });
        }
        break;
      case 'show':
        if (!display) break;
        if (message.status) process.stdout.write(statusReport(message.status));
        for (const line of message.lines) process.stdout.write(`${line}\n`);
        break;
      case 'takeover':
        if (display) takeOver(message);
        else shutdown();
        break;
    }
  };

  const reader = new LineReader(handleMessage);
  socket.setEncoding('utf8');
  socket.on('connect', () =>
    send({ v: PIPE_INTERFACE, type: 'hello', handle, pid: process.pid, startedAt: ownStartTime() }),
  );
  socket.on('data', (chunk: string) => {
    if (!reader.push(chunk)) shutdown();
  });
  // The serving process stopped or died (the OS closes a dead process's pipes); a terminal taken
  // over closes it on purpose.
  socket.on('close', () => {
    if (!takenOver) shutdown();
  });
  socket.on('error', () => undefined);
  // In a terminal, its stdin is the keyboard: `take` takes the terminal over (P07 point 0.8), and
  // any other line gets a note.
  if (display) {
    const typed = new StreamLines((line) => {
      const word = line.trim();
      if (word === '' || taking || takenOver) return;
      if (word === TAKE_WORD) {
        taking = true;
        process.stdout.write('── taking this over: the run stops first\n');
        send({ v: PIPE_INTERFACE, type: 'take' });
      } else {
        process.stdout.write(`${TERMINAL_NOTE}\n`);
      }
    });
    process.stdin.setEncoding('utf8');
    // The stop key (Ctrl+C, 0x03) isn't a line.
    process.stdin.on('data', (chunk: string) =>
      typed.push(chunk.split(String.fromCharCode(3)).join('')),
    );
    process.stdin.on('error', () => undefined);
  }
  // Ctrl+C reaches the whole console; the serving process decides what it means.
  process.on('SIGINT', () => undefined);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}
