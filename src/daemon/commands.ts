// Read commands and `wait` served by the daemon (P25; P20 phase 3), so a caller skips loading the
// app and opening the ledger itself. The daemon answers three calls on its pipe, besides the ones
// its runs make.
//
// Framing (the pipe's own; a caller can speak it without valibot, see `pipe/raw.ts`): one request
// per connection, one JSON object on one line ending in "\n"; the daemon answers with one JSON
// object on one line ending in "\n", then closes. Every object has `v` (the pipe's interface
// version, `PIPE_INTERFACE`). A request is at most 1 MiB; a reply over 8 MiB is sent as `fallback`.
//
//   request  { v, type: 'ping' }
//   reply    { v, ok: true, type: 'pong', build, pid }
//
//   request  { v, type: 'command', argv, cwd, env, tty: { stdout, stderr, columns? }, token?, build }
//   reply    { v, ok: true, type: 'command', stdout, stderr, exitCode, offer?, waits? }
//
//   request  { v, type: 'wait', target, until?, timeoutMs, token?, build }
//   reply    { v, ok: true, type: 'wait', kind: 'task' | 'goal', result, outcome, odd? }
//
//   any call { v, ok: true, type: 'fallback', why }  the caller does the work itself
//
// `argv` is what follows `antctl`. `env` holds the caller's variables a command reads. `tty.stdout`
// is true only when the caller's stdin and stdout are both terminals. `token` is the calling run's.
// `offer` is there when the caller's folder may still be offered its first sync, `waits` when a question waits
// for the owner: the caller then prints its session's banner itself, as only it knows which session it is.
// `build` is the caller's build id: another build than the daemon's answers `fallback`. For `wait`,
// `timeoutMs` 0 means no limit, and `result` and `outcome` are what `wait --json` is made from.
// A wait also ends when a helper of the caller's looks odd (`sessions/taps.ts`): `outcome` is then
// `looks-odd`, `odd` holds the taps and `result` stays the target's own. Of several waits of one
// caller, one gets each tap. The daemon records that the caller let be what it had seen; that it
// saw these taps, the caller records itself.
// Anything other than the expected reply (a refusal, a closed connection, silence) means the same
// as `fallback`.
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { localCaller, runCaller, type Caller } from '../cli/caller.js';
import type { CommandSpec, Io } from '../cli/context.js';
import { readState } from '../checkup/kept.js';
import { InjectedLedgerError } from '../cli/read-ledger.js';
import { spaceOf } from '../desk/space.js';
import type { Result } from '../cli/wait.js';
import { AppError, type ExitCode } from '../errors.js';
import type { Ledger, Tap } from '../ledger/ledger.js';
import { anyClosed } from '../limits/companies.js';
import { allowedEnvironment, envValue } from '../proc/env.js';
import {
  PIPE_INTERFACE,
  type CommandCall,
  type DaemonReply,
  type WaitCall,
} from '../pipe/protocol.js';
import type { Settings } from '../settings/settings.js';
import { leaveSeen, tapCaller, tapsFor } from '../sessions/taps.js';
import { folderOpen } from '../sync/offer.js';
import { currentBuild } from './daemon-file.js';

/** A command running longer than this is written to the daemon's log (P25 question 3). */
const SLOW_MS = 250;
/** Waits are looked at this often at the least, for what no poke or run's end tells (ms). */
const BACKSTOP_MS = 5_000;
/** A tap given to one wait isn't given to another of the same caller for this long (ms). */
const HANDED_MS = 30_000;

export interface CommandDeps {
  /** The colony's folder: calls for another one aren't served. */
  home: string;
  /** Your home folder, as the commands get it. */
  homedir: string;
  /** The daemon's environment: only its few allow-listed variables reach a command. */
  env: NodeJS.ProcessEnv;
  /** The daemon's ledger. A command never gets it: it gets `as(<its caller>)`. */
  ledger: Ledger;
  settings: () => Promise<Settings>;
  log: (line: string) => void;
  /** Called with each command served, by name. */
  served?: (name: string) => void;
  /** This build's id; `currentBuild()` by default. For tests. */
  build?: string;
  /** The log threshold, ms; for tests. */
  slowMs?: number;
}

const fallback = (why: string): DaemonReply => ({
  v: PIPE_INTERFACE,
  ok: true,
  type: 'fallback',
  why,
});

/** Why a call without a token has to say who it is itself: an agent works, and it may be that agent's. */
const RUN_LIVE = 'a run is live: the call walks the process tree itself';

/** The global options a command name can follow; the same ones `dispatch.ts` skips. */
function commandName(argv: readonly string[]): string | undefined {
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--') return undefined;
    if (arg === '--safe' || arg === '--json' || arg === '--debug' || arg.startsWith('--colony=')) {
      continue;
    }
    if (arg === '--colony') {
      at++;
      continue;
    }
    if (arg.startsWith('-')) return undefined;
    return arg;
  }
  return undefined;
}

/** The same folder, however each side spelled it. */
function sameFolder(a: string, b: string): boolean {
  const one = path.resolve(a);
  const two = path.resolve(b);
  return process.platform === 'win32' ? one.toLowerCase() === two.toLowerCase() : one === two;
}

/** Thrown inside a command to stop it: the daemon doesn't serve this call. */
class Declined extends Error {}

/**
 * Runs the read commands and answers the waits that reach the daemon (P25). Commands run one at a
 * time; each runs against the daemon's open ledger as its caller, which it never closes.
 */
export class CommandRunner {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Set<{ check: () => Promise<void>; end: (why: string) => void }>();
  private backstop: NodeJS.Timeout | undefined;
  private closed = false;
  /** The taps given out lately, by caller and tap, with when; only here, so none is lost. */
  private readonly handed = new Map<string, number>();

  constructor(private readonly deps: CommandDeps) {}

  private get build(): string {
    return this.deps.build ?? currentBuild();
  }

  /**
   * Who the call is, or why the daemon doesn't serve it. A token is the run it names (a `desk`'s
   * calls are yours), checked against the ledger. Without one it's you, unless a run's agent may
   * be the caller: then the call walks its own process tree (ADR-0023), so the daemon declines.
   */
  private async identify(token: string | undefined): Promise<Caller | string> {
    const { ledger } = this.deps;
    if (token !== undefined && token !== '') {
      const identity = await ledger.verifyToken(token);
      if (!identity) return "the run token isn't valid";
      return identity.runKind === 'desk' ? localCaller(identity.run) : runCaller(identity);
    }
    const live = (await ledger.runningRuns()).filter(
      (run) => run.kind !== 'desk' && (run.process !== null || run.launcher !== null),
    );
    return live.length > 0 ? RUN_LIVE : localCaller();
  }

  /** The daemon's ledger as `caller`, whose `close` does nothing; with `writes`, called for each write, one that only reads. */
  private viewAs(caller: Caller, writes?: () => never): Ledger {
    const { ledger } = this.deps;
    const view = writes ? ledger.readingAs(caller, writes) : ledger.as(caller);
    Object.defineProperty(view, 'close', { value: async () => undefined });
    return view;
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job, job);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Runs `call`'s command and returns what it printed and how it ended, or `fallback`. */
  runCommand(call: CommandCall): Promise<DaemonReply> {
    if (this.closed) return Promise.resolve(fallback('the daemon is stopping'));
    return this.enqueue(async () => {
      try {
        return await this.execute(call);
      } catch (error) {
        return fallback(error instanceof Error ? error.message : String(error));
      }
    });
  }

  private async execute(call: CommandCall): Promise<DaemonReply> {
    if (call.build !== this.build) return fallback("the daemon's build isn't the caller's");
    const { argv } = call;
    const name = commandName(argv);
    if (name === undefined) return fallback('no command named');
    if (argv.some((arg) => ['-h', '--help', '-V', '--version', '--safe', '-'].includes(arg))) {
      return fallback('help, version, --safe or stdin: the caller runs it');
    }
    const who = await this.identify(call.token);
    // Who asks isn't looked for where the answer is the same for everybody (ADR-0023): finding out
    // takes seconds on Windows, and an agent works for hours.
    const unsure = who === RUN_LIVE && !(await anyClosed(this.deps.ledger));
    if (typeof who === 'string' && !unsure) return fallback(who);
    // Only the asked command's module, so the daemon never loads the console's or every command.
    const { loadCommand } = await import('../cli/dispatch.js');
    const { runMain } = await import('../cli/run.js');
    const spec = await loadCommand(name);
    if (!spec) return fallback(`no command ${name}`);

    const refused: { why?: string } = {};
    const caller = typeof who === 'string' ? localCaller() : who;
    // Some reads also note what changed, e.g. before a part of yours loads, and who asks counts
    // there: such a call is handed back at its first write, before anything of it holds.
    const wrote = (): never => {
      refused.why = RUN_LIVE;
      throw new Declined(RUN_LIVE);
    };
    const ledger = this.viewAs(caller, unsure ? wrote : undefined);
    // What the log calls it: with its subcommand, as far as one ran; never an argument.
    let ran = name;
    const wrap = (one: CommandSpec, path: string): CommandSpec => ({
      ...one,
      // The colony is the daemon's own; nothing here sets one up.
      needsHome: false,
      ...(one.subcommands
        ? { subcommands: one.subcommands.map((sub) => wrap(sub, `${path} ${sub.name}`)) }
        : {}),
      run: async (ctx, args, options, command) => {
        ran = path;
        const decline = (why: string): never => {
          refused.why = why;
          throw new Declined(why);
        };
        const reads = typeof one.reads === 'function' ? one.reads(args, options) : one.reads;
        if (reads !== true) decline('not a read');
        if (unsure && one.sameForAll !== true) decline(RUN_LIVE);
        const need =
          typeof one.terminal === 'function' ? one.terminal(args, options) : one.terminal;
        if (need) decline('it needs the terminal');
        if (!sameFolder(ctx.home.dir, this.deps.home)) decline("another colony than the daemon's");
        try {
          await one.run({ ...ctx, ledger, caller: () => caller }, args, options, command);
        } catch (error) {
          if (error instanceof InjectedLedgerError) decline(error.message);
          throw error;
        }
      },
    });

    const settings = await this.deps.settings();
    const env: NodeJS.ProcessEnv = {
      ...allowedEnvironment(settings.runs.baseEnvironment, this.deps.env),
      ...call.env,
    };
    // One that is empty or no width counts as none, as it does without the helper.
    const told = Number(envValue(env, 'COLUMNS'));
    if (call.tty.columns !== undefined && !(Number.isInteger(told) && told > 0)) {
      for (const name of Object.keys(env)) if (/^columns$/i.test(name)) delete env[name];
      env.COLUMNS = String(call.tty.columns);
    }
    let stdout = '';
    let stderr = '';
    const io: Io = {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      env,
      cwd: call.cwd,
      homedir: this.deps.homedir,
      isTerminal: call.tty.stdout,
    };
    const started = performance.now();
    // No command sets the process's exit code, but this process's is never the caller's.
    const exitCode = process.exitCode;
    let code: ExitCode;
    try {
      code = await runMain(argv, io, [wrap(spec, name)]);
    } finally {
      process.exitCode = exitCode;
    }
    const ms = Math.round(performance.now() - started);
    if (ms > (this.deps.slowMs ?? SLOW_MS)) this.deps.log(`command ${ran} took ${ms} ms`);
    // A project closed while it was read: the answer may hold what the caller may not see.
    if (unsure && (await anyClosed(this.deps.ledger))) refused.why ??= RUN_LIVE;
    if (refused.why !== undefined) {
      if (refused.why !== 'not a read' && refused.why !== RUN_LIVE) {
        this.deps.log(`command ${ran} not served: ${refused.why}`);
      }
      return fallback(refused.why);
    }
    this.deps.served?.(name);
    // What the caller may be told besides it finds out who asks: not for a hint that can wait for the
    // next command, but for a question that waits for you.
    const offer = !unsure && (await this.mayOffer(call.cwd, caller));
    const waits = await this.somethingWaits(caller);
    const checkup = !unsure && (await this.hasCheckup(caller));
    return {
      v: PIPE_INTERFACE,
      ok: true,
      type: 'command',
      stdout,
      stderr,
      exitCode: code,
      ...(offer ? { offer: true } : {}),
      ...(waits ? { waits: true } : {}),
      ...(checkup ? { checkup: true } : {}),
    };
  }

  /** Whether the check-up may have a line for the caller's session; unknown counts as no. */
  private async hasCheckup(caller: Caller): Promise<boolean> {
    if (caller.kind !== 'local' || caller.desk !== undefined) return false;
    try {
      return (await readState(this.deps.ledger)).list.length > 0;
    } catch {
      return false;
    }
  }

  /** Whether a question is open for the owner, for a caller outside every run; unknown counts as no. */
  private async somethingWaits(caller: Caller): Promise<boolean> {
    if (caller.kind !== 'local' || caller.desk !== undefined) return false;
    try {
      const open = await this.deps.ledger.requests({ addressee: 'you', state: 'open' });
      return open.length > 0;
    } catch {
      return false;
    }
  }

  /** Whether the caller's end-of-command offer may be due; unknown counts as no. */
  private async mayOffer(cwd: string, caller: Caller): Promise<boolean> {
    if (caller.kind !== 'local' || caller.desk !== undefined) return false;
    try {
      return await folderOpen(this.deps.ledger, spaceOf(cwd));
    } catch {
      return false;
    }
  }

  /** Those of `taps` that no other wait of `by` was just given; they count as given now. */
  private handOut(by: string, taps: readonly Tap[]): Tap[] {
    const now = performance.now();
    for (const [key, at] of this.handed) {
      if (now - at >= HANDED_MS) this.handed.delete(key);
    }
    return taps.filter((tap) => {
      const key = `${by} ${tap.id}`;
      if (this.handed.has(key)) return false;
      this.handed.set(key, now);
      return true;
    });
  }

  /**
   * Answers `call`'s wait when its target is settled (or a helper of the caller's looks odd, or its
   * time is out), looking again at each `notify` (a poke, a run's end, a cycle) and every few
   * seconds. `gone` aborts when the caller's
   * connection closes. It sees what the caller may see (ADR-0018), as the caller's own `wait`.
   */
  async wait(call: WaitCall, gone: AbortSignal): Promise<DaemonReply> {
    if (this.closed) return fallback('the daemon is stopping');
    if (call.build !== this.build) return fallback("the daemon's build isn't the caller's");
    const since = new Date().toISOString();
    try {
      const who = await this.identify(call.token);
      if (typeof who === 'string') return fallback(who);
      const ledger = this.viewAs(who);
      const by = tapCaller(who);
      const { taskOrGoal } = await import('../cli/outputs.js');
      const { RECHECK_MS, resultOf, settled } = await import('../cli/wait.js');
      const { readLanes } = await import('../lanes/lanes-file.js');
      const { visibleFor } = await import('../ledger/visible.js');
      const { gitEnvOf } = await import('../worktrees/git.js');
      const settings = await this.deps.settings();
      const which = await taskOrGoal(ledger, call.target);
      const { file: lanes } = await readLanes(this.deps.home);
      const deps = {
        ledger,
        home: this.deps.home,
        lanes,
        visible: await visibleFor(ledger, this.deps.home),
        git: gitEnvOf({ home: this.deps.home, env: this.deps.env, settings }),
        defaultTools: settings.runs.tools,
      };
      const until = call.until ?? 'settled';
      // Waiting again is the answer to the taps seen before: those helpers are let be.
      await leaveSeen(ledger, by, since).catch((error: unknown) => {
        this.deps.log(`wait: ${error instanceof Error ? error.message : String(error)}`);
      });
      const handOut = (taps: readonly Tap[]): Tap[] => this.handOut(by, taps);
      return await new Promise<DaemonReply>((resolve) => {
        let seen = -1;
        let computedAt = 0;
        let current: Result | undefined;
        let finished = false;
        let checking = false;
        let again = false;
        let timer: NodeJS.Timeout | undefined;
        const waiter = { check, end: (why: string) => done(fallback(why)) };
        const done = (reply: DaemonReply): void => {
          if (finished) return;
          finished = true;
          if (timer) clearTimeout(timer);
          gone.removeEventListener('abort', onGone);
          this.waiters.delete(waiter);
          if (this.waiters.size === 0 && this.backstop) {
            clearInterval(this.backstop);
            this.backstop = undefined;
          }
          resolve(reply);
        };
        const answer = (result: Result, outcome: string, odd?: Tap[]): DaemonReply => ({
          v: PIPE_INTERFACE,
          ok: true,
          type: 'wait',
          kind: result.kind,
          result: result.result,
          outcome,
          ...(odd ? { odd } : {}),
        });
        const refresh = async (): Promise<Result> => {
          current = await resultOf(ledger, deps, which);
          return current;
        };
        async function check(): Promise<void> {
          if (finished) return;
          if (checking) {
            again = true;
            return;
          }
          checking = true;
          try {
            do {
              again = false;
              const end = await ledger.historyEnd();
              if (end !== seen || Date.now() - computedAt >= RECHECK_MS || !current) {
                seen = end;
                computedAt = Date.now();
                const result = await refresh();
                if (settled(result, until)) {
                  done(answer(result, result.result.outcome));
                  return;
                }
              }
              // At every look, also when the history didn't move.
              const taps = await tapsFor(ledger, by, which);
              if (finished) return;
              const odd = handOut(taps);
              if (odd.length > 0 && current) {
                done(answer(current, 'looks-odd', odd));
                return;
              }
            } while (again && !finished);
          } catch (error) {
            done(fallback(error instanceof Error ? error.message : String(error)));
          } finally {
            checking = false;
          }
        }
        const onGone = (): void => done(fallback('the caller went away'));
        gone.addEventListener('abort', onGone, { once: true });
        if (gone.aborted) return onGone();
        if (call.timeoutMs > 0) {
          timer = setTimeout(() => {
            void refresh().then(
              (result) =>
                done(answer(result, settled(result, until) ? result.result.outcome : 'timeout')),
              (error: unknown) =>
                done(fallback(error instanceof Error ? error.message : String(error))),
            );
          }, call.timeoutMs);
        }
        this.waiters.add(waiter);
        this.backstop ??= setInterval(() => this.notify(), BACKSTOP_MS).unref();
        void check();
      });
    } catch (error) {
      // A target that isn't one, or that can't be seen: the caller's own wait says so.
      return fallback(error instanceof AppError ? error.message : String(error));
    }
  }

  /** Looks at every wait now: a poke arrived, a run ended, or a cycle finished. */
  notify(): void {
    for (const waiter of [...this.waiters]) void waiter.check();
  }

  /** The daemon is stopping: waits are answered `fallback` (their callers poll), and no new call is served. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.end('the daemon is stopping');
  }
}
