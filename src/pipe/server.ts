// The local pipe a process opens for the runs it starts (ADR-0012, ADR-0020, ADR-0025): it takes
// their `antctl report` calls, checks each report again, hides every secret it knows (the live
// run tokens it handed out among them), and stores it against the calling run's identity, never a
// task the agent names. It answers only a live token of a run it started, or a call from inside
// the process tree of a run it serves: then it walks the caller's parents itself and answers only
// when the run's current agent process is among them (P05 point 0.3). It takes their `antctl
// request` calls the same way (ADR-0024, P06 point 0.11): recorded as the run's, the turn ends on
// it, and the run hands in no report after it. On the daemon's pipe it also serves consoles: the
// list of its live terminals and attaching to one (ADR-0032 point 2, `terminals/serve.ts`).
import { createHash, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import net from 'node:net';
import * as v from 'valibot';
import { runCaller, type RunIdentity } from '../cli/caller.js';
import { currentBuild } from '../daemon/daemon-file.js';
import { AppError } from '../errors.js';
import { CALL_EVENTS, WORK_EVENTS, tokenHash, type Ledger } from '../ledger/ledger.js';
import { AWAKE_TICK_MS, AwakeClock, AwakeDeadline, whenPassed } from '../proc/awake.js';
import { START_TIME_TOLERANCE_MS, type ProcessId } from '../proc/start-time.js';
import {
  Launcher,
  NATIVE_PLACE,
  type LaunchPlace,
  type StartedLauncher,
} from '../runtime/native.js';
import { processChain, type ProcessInfo } from '../proc/tree.js';
import { SECRET_PATTERNS, valuePatterns } from '../redact/patterns.js';
import { redactJson } from '../redact/redact.js';
import { checkReport, type Report } from '../reports/report.js';
import type { TerminalHost } from '../terminals/host.js';
import { TerminalServer, consoleCallOf } from '../terminals/serve.js';
import type { OutputTypes } from '../reports/types.js';
import { recordReport, type OpenOptions, type ReportReceiver } from '../runs/runner.js';
import {
  MAX_MESSAGE_BYTES,
  MAX_REPLY_BYTES,
  PIPE_INTERFACE,
  CallSchema,
  type CommandCall,
  type DaemonReply,
  type WaitCall,
  LauncherSaysSchema,
  LineReader,
  type LauncherSays,
  type ServerSays,
  type MergeCall,
  type RaiseRequest,
  type ReportRequest,
  newPipeAddress,
  type PipeAddress,
  type PipeReply,
} from './protocol.js';

/** The launcher's program (ADR-0020): the app's own, run by the same Node. */
export const LAUNCHER_ENTRY = path.join(APP_DIR, 'dist', 'launcher.js');

/** The heartbeat's interval, and how long a launcher waits for one in awake time (ADR-0020). */
export const HEARTBEAT_MS = 5_000;
export const HEARTBEAT_TIMEOUT_MS = 60_000;
/** How long a started launcher may take to connect. */
const CONNECT_TIMEOUT_MS = 15_000;

/** A launch handle's hash: all the serving process keeps of it (P07 point 0.4). */
function handleHash(handle: string): string {
  return createHash('sha256').update(handle).digest('hex');
}

/** Serves a run's merge call (P08 point 0.12): what came of it, and a line saying so. */
export type MergeServe = (
  identity: RunIdentity,
  call: { target: string; commit?: string | undefined; rules?: string | undefined },
) => Promise<{
  status: string;
  text: string;
  task?: string;
  commit?: string;
  mergedAs?: string;
}>;

/** Completes a report at hand-in (P08 point 0.13); what it can't complete it leaves as given. */
export type HandIn = (identity: RunIdentity, report: Report) => Promise<Report>;

/** How this pipe starts its launchers; tests shorten the times or stop the heartbeat (0). */
export interface LaunchOptions {
  entry: string;
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  connectTimeoutMs: number;
}

type Hello = Extract<LauncherSays, { type: 'hello' }>;

/** A launcher's `hello`, when `line` is one. */
function helloOf(line: string): Hello | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const message = v.safeParse(LauncherSaysSchema, parsed);
  return message.success && message.output.type === 'hello' ? message.output : undefined;
}

const refused = (why: string, problems?: string[]): PipeReply => ({
  v: PIPE_INTERFACE,
  ok: false,
  refused: why,
  ...(problems ? { problems } : {}),
});

/** Runs a read command for a caller (P25); the daemon's command runner. */
export type CommandServe = (call: CommandCall) => Promise<DaemonReply>;

/** Answers a `wait` subscription; `gone` aborts when the caller's connection closes first. */
export type WaitServe = (call: WaitCall, gone: AbortSignal) => Promise<DaemonReply>;

const fallback = (why: string): DaemonReply => ({
  v: PIPE_INTERFACE,
  ok: true,
  type: 'fallback',
  why,
});

export class PipeServer implements ReportReceiver {
  /** Live tokens of the turns running now, and whose they are. */
  private readonly live = new Map<string, RunIdentity>();
  /** The output types each live run's reports are read against (FR-10.10). */
  private readonly outputTypes = new Map<string, OutputTypes>();
  /** How each run's reports are taken in, by its latest turn (P71). */
  private readonly takenIn = new Map<string, OpenOptions>();
  /** Each run's report that is being looked at right now: the turn may end meanwhile. */
  private readonly handingIn = new Map<string, Promise<PipeReply>>();
  /** The runs whose report was taken in and isn't stored: their check comes first (P71). */
  private readonly heldRuns = new Set<string>();
  /** Each run's report, once handed in. */
  private readonly reports = new Map<string, Report>();
  /** Each run's request, once raised: its turn ends, and it hands in no report (P06 point 0.11). */
  private readonly requests = new Map<string, string>();
  /** Who waits for each run's request: the runner, to stop a turn that goes on (point 0.11). */
  private readonly onRequest = new Map<string, () => void>();
  /** Launchers started and not yet connected, by their one-time handle's hash (P07 point 0.4). */
  private readonly expected = new Map<
    string,
    { run: string; connected: (socket: net.Socket, hello: Hello) => Launcher }
  >();
  /** Handles no longer valid, by hash: used, or past their time; a second try is refused. */
  private readonly retired = new Map<string, { run: string; why: 'used' | 'late' }>();
  /** Connected launchers. */
  private readonly launchers = new Set<Launcher>();
  /** Who is told of a poke: the daemon, to act now (P06 point 0.21). */
  private pokeListener: (() => void) | undefined;
  /** Who is told of `daemon stop`: the daemon (FR-11.31). */
  private stopListener: (() => void) | undefined;
  /** The consoles of the daemon's terminals (ADR-0032); none on any other pipe. */
  private terminals: TerminalServer | undefined;
  /** Who runs a caller's read command and who answers its `wait`: the daemon (P25). */
  private commandServe: CommandServe | undefined;
  private waitServe: WaitServe | undefined;

  private constructor(
    private readonly server: net.Server,
    private readonly where: PipeAddress,
    private readonly ledger: Ledger,
    private readonly chainOf: (pid: number) => Promise<ProcessInfo[]>,
    private readonly launching: LaunchOptions,
    private readonly handIn?: HandIn,
    private readonly merging?: MergeServe,
  ) {}

  /**
   * Opens a new pipe; `ledger` writes as the harness. `processChain` reads a pid's parents (the
   * real one by default; tests fake it).
   */
  static async start(
    options: {
      ledger: Ledger;
      processChain?: (pid: number) => Promise<ProcessInfo[]>;
      /** Completes a report's outputs at hand-in, e.g. a pull request's head (P08 point 0.13). */
      handIn?: HandIn;
      /** Serves a run's `antctl merge` (P08 point 0.12); without it the call is refused. */
      merge?: MergeServe;
      /** The daemon's terminal host, whose terminals consoles list and attach to (ADR-0032). */
      terminals?: TerminalHost;
    } & Partial<LaunchOptions>,
  ): Promise<PipeServer> {
    const where = newPipeAddress();
    const server = net.createServer((socket) => self.serve(socket));
    const self = new PipeServer(
      server,
      where,
      options.ledger,
      options.processChain ?? ((pid) => processChain(pid)),
      {
        entry: options.entry ?? LAUNCHER_ENTRY,
        heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
        heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS,
        connectTimeoutMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      },
      options.handIn,
      options.merge,
    );
    if (options.terminals) {
      self.terminals = new TerminalServer(options.terminals, options.ledger, self.chainOf);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(where.address, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      if (where.dir) rmSync(where.dir, { recursive: true, force: true });
      throw error;
    }
    return self;
  }

  get address(): string {
    return this.where.address;
  }

  open(token: string, identity: RunIdentity, options: OpenOptions = {}): void {
    this.live.set(token, identity);
    this.takenIn.set(identity.run, options);
    if (options.outputTypes) this.outputTypes.set(identity.run, options.outputTypes);
  }

  close(token: string): void {
    const run = this.live.get(token)?.run;
    if (run !== undefined) this.takenIn.delete(run);
    this.live.delete(token);
  }

  received(run: string): Report | undefined {
    return this.reports.get(run);
  }

  async settled(run: string): Promise<void> {
    await this.handingIn.get(run)?.catch(() => undefined);
  }

  held(run: string): boolean {
    return this.heldRuns.has(run);
  }

  reopen(run: string): void {
    if (this.heldRuns.delete(run)) this.reports.delete(run);
  }

  requested(run: string): string | undefined {
    return this.requests.get(run);
  }

  /** Calls `listener` on each poke (P06 point 0.21). */
  onPoke(listener: () => void): void {
    this.pokeListener = listener;
  }

  /** Calls `listener` when `antctl daemon stop` asks (FR-11.31); only the daemon's pipe has one. */
  onStop(listener: () => void): void {
    this.stopListener = listener;
  }

  /** Serves `command` and `wait` calls (P25); any other pipe answers them `fallback`. */
  onCommand(command: CommandServe, wait: WaitServe): void {
    this.commandServe = command;
    this.waitServe = wait;
  }

  /** The launchers connected now, by their process (the daemon knows them alive). */
  launcherProcesses(): ProcessId[] {
    return [...this.launchers].map((launcher) => launcher.process);
  }

  whenRequested(run: string, listener: () => void): () => void {
    if (this.requests.has(run)) {
      listener();
      return () => undefined;
    }
    this.onRequest.set(run, listener);
    return () => {
      if (this.onRequest.get(run) === listener) this.onRequest.delete(run);
    };
  }

  /**
   * Starts a launcher for `run` (ADR-0019, ADR-0020; P06 point 0.13, P07 point 0.4) with a one-time
   * handle: 32 random bytes, of which this pipe keeps only the hash, valid once and until the
   * launcher's connect time runs out (awake time). By default it's `launcher.js <pipe> <handle>`
   * with this Node, as a child, with no shell and no window (the native runtime); `place` starts it
   * elsewhere, e.g. in a terminal manager's terminal. Resolves once it has connected.
   */
  launch(run: string, place?: LaunchPlace): Promise<Launcher> {
    const handle = randomBytes(32).toString('hex');
    const hash = handleHash(handle);
    const { connectTimeoutMs, heartbeatMs, heartbeatTimeoutMs } = this.launching;
    const timeoutMs = place?.connectTimeoutMs ?? connectTimeoutMs;
    return new Promise((resolve, reject) => {
      let started: StartedLauncher | undefined;
      let gone = false;
      const fail = (why: string): void => {
        if (!this.expected.delete(hash)) return;
        this.retired.set(hash, { run, why: 'late' });
        cancel();
        gone = true;
        void started?.abandon();
        reject(new AppError(`the launcher for run ${run} didn't connect: ${why}`));
      };
      const cancel = whenPassed(
        new AwakeDeadline(new AwakeClock(), timeoutMs),
        () => fail(`nothing came within ${timeoutMs / 1000} s`),
        Math.min(AWAKE_TICK_MS, timeoutMs),
      );
      this.expected.set(hash, {
        run,
        connected: (socket, hello) => {
          this.expected.delete(hash);
          this.retired.set(hash, { run, why: 'used' });
          cancel();
          const launcher = new Launcher(
            socket,
            { pid: hello.pid, startedAt: hello.startedAt },
            run,
            heartbeatMs,
            started ?? {},
          );
          this.launchers.add(launcher);
          socket.once('close', () => this.launchers.delete(launcher));
          const welcome: ServerSays = {
            v: PIPE_INTERFACE,
            type: 'welcome',
            run,
            heartbeatTimeoutMs,
          };
          socket.write(`${JSON.stringify(welcome)}\n`);
          resolve(launcher);
          return launcher;
        },
      });
      const where = place ?? NATIVE_PLACE;
      where.start({ pipe: this.address, handle, entry: this.launching.entry }).then(
        (one) => {
          started = one;
          if (gone) void one.abandon();
          void one.exited?.then((why) => fail(why));
        },
        (error: unknown) => fail(error instanceof Error ? error.message : String(error)),
      );
    });
  }

  /**
   * A launcher's connection (P06 point 0.13): answered only for a handle this pipe gave out and
   * hasn't seen yet, within its time; a handle used twice, late or unknown is refused and recorded.
   * Then each message it sends goes to its `Launcher`.
   */
  private adopt(socket: net.Socket, hello: Hello, rest: string): void {
    const hash = handleHash(hello.handle);
    const expected = this.expected.get(hash);
    if (!expected) {
      const before = this.retired.get(hash);
      const why =
        before?.why === 'used'
          ? 'that handle was used already'
          : before?.why === 'late'
            ? 'that handle came too late'
            : 'that handle is unknown here';
      const refusal: ServerSays = { v: PIPE_INTERFACE, type: 'refused', why };
      socket.end(`${JSON.stringify(refusal)}\n`);
      void this.ledger
        .append({
          type: WORK_EVENTS.launchRefused,
          body: {
            hash: hash.slice(0, 12),
            ...(before ? { run: before.run } : {}),
            pid: hello.pid,
            why,
          },
        })
        .catch(() => undefined);
      return;
    }
    const launcher = expected.connected(socket, hello);
    const reader = new LineReader((line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      const message = v.safeParse(LauncherSaysSchema, parsed);
      if (message.success) launcher.receive(message.output);
    });
    socket.removeAllListeners('data');
    socket.on('data', (chunk: string) => {
      if (!reader.push(chunk)) socket.destroy();
    });
    if (rest !== '') reader.push(rest);
  }

  /** Closes the pipe, ending every launcher on it; calls on it fail from then on. */
  async stop(): Promise<void> {
    this.live.clear();
    this.terminals?.closeAll('the background helper is stopping');
    await Promise.all([...this.launchers].map((launcher) => launcher.end()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (this.where.dir) rmSync(this.where.dir, { recursive: true, force: true });
  }

  /** Reads one request line, answers it, and closes the connection. */
  private serve(socket: net.Socket): void {
    let buffer = '';
    let done = false;
    const gone = new AbortController();
    const answer = (reply: PipeReply | DaemonReply): void => {
      done = true;
      let text = JSON.stringify(reply);
      // A reply over the limit isn't sent: the caller does the work itself (P25).
      if (Buffer.byteLength(text) > MAX_REPLY_BYTES) {
        text = JSON.stringify(fallback(`the reply is longer than ${MAX_REPLY_BYTES} bytes`));
      }
      socket.end(`${text}\n`);
    };
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.once('close', () => gone.abort());
    socket.on('data', (chunk: string) => {
      if (done) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        answer(refused(`the request is longer than ${MAX_MESSAGE_BYTES} bytes`));
        return;
      }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      done = true;
      const hello = helloOf(buffer.slice(0, end));
      if (hello) {
        this.adopt(socket, hello, buffer.slice(end + 1));
        return;
      }
      const consoleCall = consoleCallOf(buffer.slice(0, end));
      if (consoleCall) {
        if (this.terminals) this.terminals.serve(socket, consoleCall, buffer.slice(end + 1));
        else {
          const why = 'this pipe serves no terminals: only the background helper keeps them';
          socket.end(`${JSON.stringify({ v: PIPE_INTERFACE, type: 'refused', why })}
`);
        }
        return;
      }
      this.handle(buffer.slice(0, end), gone.signal).then(answer, (error: unknown) =>
        answer(refused(error instanceof Error ? error.message : String(error))),
      );
    });
  }

  /**
   * The identity of `run` when it has a turn running on this pipe and `pid`'s parents hold its
   * current agent process; otherwise why not.
   */
  private async inTree(run: string, pid: number): Promise<RunIdentity | string> {
    const identity = [...this.live.values()].find((live) => live.run === run);
    if (!identity) return `run ${run} has no turn running on this pipe`;
    const recorded = await this.ledger.run(run);
    const agent = recorded?.process;
    if (!agent) return `run ${run}'s agent process isn't recorded yet`;
    let chain: ProcessInfo[];
    try {
      chain = await this.chainOf(pid);
    } catch (error) {
      return `couldn't read the parents of pid ${pid}: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Its agent, or the launcher it runs under (ADR-0020).
    const known = [agent, recorded?.launcher].filter((one) => one !== null && one !== undefined);
    const inside = chain.some((parent) =>
      known.some(
        (one) =>
          parent.pid === one.pid &&
          Math.abs(parent.startedAt - one.startedAt) <= START_TIME_TOLERANCE_MS,
      ),
    );
    return inside ? identity : `pid ${pid} isn't inside run ${run}'s process tree`;
  }

  /** The live run a call comes from, by its token or its process tree; or why not. */
  private async callerOf(
    call: ReportRequest | RaiseRequest | MergeCall,
    command: string,
  ): Promise<RunIdentity | PipeReply> {
    if ('token' in call) {
      const { token } = call;
      const identity = this.live.get(token);
      if (!identity) {
        await this.ledger.append({
          type: WORK_EVENTS.tokenRefused,
          body: { hash: tokenHash(token).slice(0, 12), why: 'not live on this pipe' },
        });
        return refused(
          "the run token isn't live here: its turn is over, or its run wasn't started by the process serving this pipe",
        );
      }
      return identity;
    }
    const { run, pid } = call;
    const found = await this.inTree(run, pid);
    if (typeof found === 'string') {
      await this.ledger.append({
        type: CALL_EVENTS.refused,
        body: { run, command, pid, why: found },
      });
      return refused(found);
    }
    return found;
  }

  /** One call: a report or a request from a live run. */
  private async handle(line: string, gone: AbortSignal): Promise<PipeReply | DaemonReply> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return refused("the request isn't JSON");
    }
    const call = v.safeParse(CallSchema, parsed);
    if (!call.success) return refused("the request isn't one this pipe takes");
    if (call.output.type === 'poke') {
      this.pokeListener?.();
      return { v: PIPE_INTERFACE, ok: true };
    }
    if (call.output.type === 'stop') {
      if (!this.stopListener)
        return refused("this pipe isn't the background helper's: nothing here stops");
      // Answered first: the daemon closes this pipe as it stops.
      setImmediate(this.stopListener);
      return { v: PIPE_INTERFACE, ok: true };
    }
    if (call.output.type === 'ping') {
      return { v: PIPE_INTERFACE, ok: true, type: 'pong', build: currentBuild(), pid: process.pid };
    }
    if (call.output.type === 'command') {
      return this.commandServe
        ? this.commandServe(call.output)
        : fallback("this pipe isn't the background helper's: it runs no commands");
    }
    if (call.output.type === 'wait') {
      return this.waitServe
        ? this.waitServe(call.output, gone)
        : fallback("this pipe isn't the background helper's: it answers no waits");
    }
    if (call.output.type === 'request') return this.raise(call.output);
    if (call.output.type === 'merge') return this.merge(call.output);
    return this.report(call.output);
  }

  /** A run's `antctl merge` (P08 point 0.12), served by this process, which holds the lease. */
  private async merge(call: MergeCall): Promise<PipeReply> {
    const identity = await this.callerOf(call, 'merge');
    if ('ok' in identity) return identity;
    if (!this.merging) return refused("the process serving this run doesn't merge");
    const done = await this.merging(identity, {
      target: call.target,
      commit: call.commit,
      rules: call.rules,
    });
    return {
      v: PIPE_INTERFACE,
      ok: true,
      run: identity.run,
      status: done.status,
      text: done.text,
      ...(done.task === undefined ? {} : { task: done.task }),
      ...(done.commit === undefined ? {} : { commit: done.commit }),
      ...(done.mergedAs === undefined ? {} : { mergedAs: done.mergedAs }),
    };
  }

  /**
   * A request from a live run (FR-10.18, P06 point 0.11): recorded as the run's, and its turn ends
   * on it; a run raises one request, and hands in no report after it.
   */
  private async raise(call: RaiseRequest): Promise<PipeReply> {
    const identity = await this.callerOf(call, 'request');
    if ('ok' in identity) return identity;
    if (this.reports.has(identity.run)) {
      return refused('this run has handed in its report; it ends with this turn');
    }
    if (this.requests.has(identity.run)) {
      return refused('this run has raised its request already; end your turn now');
    }
    let id: string;
    try {
      id = (
        await this.ledger.as(runCaller(identity)).raiseRequest({
          ...(call.to === undefined ? {} : { to: call.to }),
          question: call.question,
          ...(call.proposals === undefined ? {} : { proposals: call.proposals }),
        })
      ).id;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return refused(error.message);
    }
    this.requests.set(identity.run, id);
    const listener = this.onRequest.get(identity.run);
    this.onRequest.delete(identity.run);
    listener?.();
    return { v: PIPE_INTERFACE, ok: true, run: identity.run, request: id };
  }

  /** A report from a live run, checked, redacted and stored as that run's. */
  private async report(request: ReportRequest): Promise<PipeReply> {
    const { fields } = request;
    const found = await this.callerOf(request, 'report');
    if ('ok' in found) return found;
    const identity: RunIdentity = found;
    if (this.requests.has(identity.run)) {
      return refused('this run raised a request, so it hands in no report: end your turn now');
    }
    const notTaken = this.takenIn.get(identity.run)?.refuse;
    if (notTaken !== undefined) return refused(notTaken);
    if (identity.task === null) {
      return refused(`a ${identity.runKind} run has no task, so it hands in no report`);
    }
    if (this.reports.has(identity.run)) {
      return refused('this run has handed in its report already; a run hands in one');
    }
    if (this.handingIn.has(identity.run)) {
      return refused('this run is handing in a report right now; wait for its answer');
    }
    // Read before anything is waited for: the turn may end, and `close` forget it, in between.
    const taken = this.takenIn.get(identity.run) ?? {};
    const taking = this.takeIn(identity, identity.task, fields, taken);
    this.handingIn.set(identity.run, taking);
    try {
      return await taking;
    } finally {
      this.handingIn.delete(identity.run);
    }
  }

  /** The rest of `report`, one at a time a run. */
  private async takeIn(
    identity: RunIdentity,
    task: string,
    fields: ReportRequest['fields'],
    { sendBack, hold }: OpenOptions,
  ): Promise<PipeReply> {
    const checked = checkReport(fields, Date.now(), this.outputTypes.get(identity.run));
    if (!checked.ok) return refused("the report isn't valid", checked.problems);
    const tokens = [...this.live.keys()].map((value) => ({ name: 'run-token', value }));
    const redacted = redactJson(checked.report, [
      ...valuePatterns(tokens),
      ...SECRET_PATTERNS,
    ]).value;
    const report = this.handIn
      ? await this.handIn(identity, redacted).catch(() => redacted)
      : redacted;
    const done = report.status === 'done';
    const back = done ? await sendBack?.(report) : undefined;
    if (back !== undefined) return refused(back);
    try {
      if (done && hold === true) this.heldRuns.add(identity.run);
      else await recordReport(this.ledger, identity, report, 'command');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return refused(error.message);
    }
    this.reports.set(identity.run, report);
    return {
      v: PIPE_INTERFACE,
      ok: true,
      run: identity.run,
      task,
      status: report.status,
    };
  }
}
