// The daemon (ADR-0026; FR-11.07–FR-11.12, FR-11.26, FR-11.27; P06 points 0.13, 0.21): plain code
// with no model, one per folder through the `daemon` lease. It opens its pipe (a random name,
// recorded on its `daemon.started` row) for its runs' launchers, their `report` and `request`
// calls, and the pokes of commands that wrote something it acts on, and, found through
// `daemon.json` next to the ledger, the read commands and waits of callers (`commands.ts`, P25);
// reconciles the ledger before
// starting anything (`reconcile.ts`); then cycles: a command's poke runs a light pass that
// dispatches at once (no process-table query, no housekeeping, P20 phase 2); a run's end, and the
// timer's tick every `cycle_seconds` or when a schedule or trigger is due, run the full cycle. Each full cycle reads
// `antctl.toml` again, ends the runs a gone command left `running` and clears the terminals no run
// accounts for (`runs/reconcile.ts`), frees dead holders' leases, checks new rows against the
// checksum chain, takes the day's snapshot, runs the stuck watcher (`watcher.ts`), polls triggers
// (`triggers.ts`), fires processes (`fire.ts`), stops the runs a `run.stop` row, a `stop --all` hold
// or the watcher asks to stop, and calls the dispatcher, which starts every run the daemon serves.
// Stopping it ends its runs `interrupted`; killing it ends
// them too, since each launcher ends its agent when the pipe closes (FR-11.11). It owns the
// terminal host (`terminals/`, ADR-0032): live terminals that the UI attaches to over its pipe, for
// watching only; they end when it stops.
import { ownChecks } from './kept-checks.js';
import { KeepAwake, backlogCanRun } from './keep-awake.js';
import type { BrowserDriver } from '../browser/driver.js';
import { removeStaleCopies } from '../browser/copies.js';
import type { BrowserTool, PinnedBrowser } from '../browser/pinned.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { appVersion } from '../app.js';
import { AppError, RefusedError } from '../errors.js';
import { installFlowLaneResolver, workGoesOn } from '../flows/run.js';
import type { ModHost } from '../host/client.js';
import { LEDGER_DIR, nestDir } from '../home/home.js';
import { localDate } from '../ledger/backups.js';
import { DAEMON_EVENTS, LEASES, type Ledger, type RunRow } from '../ledger/ledger.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { PipeServer, type LaunchOptions } from '../pipe/server.js';
import {
  START_TIME_TOLERANCE_MS,
  isAlive as realIsAlive,
  keepStartTimes,
  ownStartTime,
  type ProcessId,
} from '../proc/start-time.js';
import type { ProcessInfo } from '../proc/tree.js';
import type { AwakeClock } from '../proc/awake.js';
import type { ProcessTable } from '../proc/table.js';
import { RunStop } from '../runs/end.js';
import { NATIVE, NativeRuntime, type Runtime } from '../runtime/runtime.js';
import { Runtimes } from '../runtime/select.js';
import { endLeftoverRuns } from '../runs/leftovers.js';
import { reconcileColony } from '../runs/reconcile.js';
import type { StartDeps } from '../runs/start.js';
import { gitEnvOf } from '../worktrees/git.js';
import type { CredentialValues } from '../credentials/values.js';
import type { RunKind } from '../cli/caller.js';
import { DEFAULT_SETTINGS, type Settings } from '../settings/settings.js';
import {
  dispatch,
  endPicker,
  startThroughRunner,
  cmdThroughRunner,
  wakeThroughRunner,
  type DispatchResult,
} from './dispatch.js';
import { CommandRunner } from './commands.js';
import { currentBuild, removeDaemonFile, writeDaemonFile } from './daemon-file.js';
import { startScheduledFlows } from '../flows/schedule.js';
import { ScriptDriver } from '../flows/script/drive.js';
import { endKeptOf } from '../runs/start.js';
import { fireProcesses } from './fire.js';
import { freeDeadLeases, reconcile, type Reconciled } from './reconcile.js';
import { runHooks } from './hooks.js';
import { noticeQuestions } from './notice.js';
import { deliverToSessions } from '../sessions/deliver.js';
import { refreshNames } from '../sessions/names.js';
import { learnStarts, sessionAlive } from '../sessions/outside.js';
import { pollTriggers } from './triggers.js';
import { OddWatcher } from './odd.js';
import { StuckWatcher } from './watcher.js';
import { cleanUpDisk, type CleanupDeps, type Cleaned } from '../disk/cleanup.js';
import { ghRunner, type Gh } from '../host-api/github.js';
import { fillPullHeads } from '../host-api/handed-in.js';
import { answerRequest, type HostDeps } from '../host-api/requests.js';
import { pollHostTriggers, type HostTriggerDeps } from './host-triggers.js';
import { serveMerge } from '../merge/serve.js';
import { runCheckTurn } from '../quota/check-turn.js';
import { anyUiOpen } from '../ui/presence.js';
import { dropWrongSizes, dropWrongWeights } from '../quota/observe.js';
import { recheckLogins } from '../lanes/logged-out.js';
import { tellNewlyShut } from '../limits/newly-shut.js';
import { tellFallbackNews } from '../lanes/fallback-news.js';
import { refreshLimits, type Refreshed } from '../quota/refresh.js';
import { checkThresholds, readPoolViews, type PoolView } from '../quota/windows.js';
import { readLanes } from '../lanes/lanes-file.js';
import { changeLine, dailyStrengths } from '../scorecard/strengths.js';
import { CheckupWatch } from '../checkup/daily.js';
import { dailyPrune } from '../runs/prune.js';
import { ModUpkeep } from '../mods/upkeep.js';
import { ModFolders } from '../mods/watch.js';
import { recordFolder } from '../history/recorder.js';
import { TerminalHost } from '../terminals/host.js';
import type { KitLoader } from '../terminals/kit.js';
import { sizeText } from '../units.js';

export interface DaemonDeps {
  home: string;
  /** Your home folder, where the tools stop looking for instruction files. */
  homedir: string;
  env: NodeJS.ProcessEnv;
  /** The ledger as the harness. */
  ledger: Ledger;
  host: ModHost;
  loader: PartsLoader;
  /** `antctl.toml`, read again each cycle: a change takes effect from the next one. */
  settings: () => Promise<Settings>;
  /** A line for the daemon's log. */
  log: (line: string) => void;
  /** Starts a flow as `flow start` does, for the flows with a schedule (P63); none in most tests. */
  startFlow?: (
    name: string,
    project: string | null,
    /** Set when it is a part of a script's run (P74). */
    part?: { parentEntry: string; startedBy: string; fromTask: string; input: string },
  ) => Promise<string>;
  /** How a process's liveness is judged (ADR-0028); for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
  /** How the pipe starts launchers; for tests. */
  launch?: Partial<LaunchOptions>;
  /** How the pipe reads a caller's parents; for tests. */
  processChain?: (pid: number) => Promise<ProcessInfo[]>;
  /** The stuck watcher's awake clock and process table; for tests. */
  awake?: AwakeClock;
  readTable?: () => Promise<ProcessTable>;
  /** How each run's runtime is picked (ADR-0019, P07 point 0.3); from `env` by default. */
  runtimes?: Runtimes;
  /**
   * The credential values it serves its runs with and hides in everything it writes (ADR-0012
   * §1): read when it starts, and again after a name is set or granted. None in most tests.
   */
  credentials?: CredentialValues;
  /** How the disk cleanup job removes a worktree (ADR-0013 §8); for tests. */
  disk?: Pick<CleanupDeps, 'remove' | 'wait'>;
  /** A pass that takes this long (ms) is said in the log, 5 s by default; for tests. */
  slowMs?: number;
  /** How `gh` runs for the host's calls (ADR-0026): found on the PATH by default; tests fake it. */
  gh?: Gh;
  /** The pinned browser (ADR-0016 point 2): the app's own by default; tests fake it. */
  browser?: BrowserTool;
  /** Drives the pinned browser for the profile and its task copies (ADR-0016); tests give a fake. */
  browserDriver?: (browser: PinnedBrowser) => BrowserDriver;
  /** How the terminal host loads its packages (ADR-0032); tests give one that fails. */
  terminalKit?: KitLoader;
  /**
   * True for a daemon that `assign` or the console started (`daemon --idle-stop`): it stops itself
   * after `daemon_idle_stop` quiet minutes (P30 point 6). A daemon without it never idles out.
   */
  idleStop?: boolean;
}

/** A run the daemon serves: its own stop, and its end. */
interface Served {
  kind: RunKind;
  controller: AbortController;
  done: Promise<unknown>;
}

/** The daemon's log file for `now`: `ledger/logs/daemon/<date>.log`. */
export function daemonLogFile(home: string, now: Date = new Date()): string {
  return path.join(home, LEDGER_DIR, 'logs', 'daemon', `${localDate(now)}.log`);
}

/** Writes each line, with its time, to the day's log file, and to `echo` (its terminal). */
export function daemonLog(home: string, echo?: (text: string) => void): (line: string) => void {
  return (line) => {
    const now = new Date();
    const text = `${now.toISOString()} ${line}\n`;
    try {
      const file = daemonLogFile(home, now);
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, text);
    } catch {
      // A log that can't be written doesn't stop the daemon.
    }
    echo?.(text);
  };
}

const short = (id: string): string => id.slice(-8);
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
/** An error for the helper's log: with its stack, when it has one. */
export const traceOf = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

/**
 * How long the daemon keeps a process's start time (P20 phase 2): a liveness check probes the pid
 * each time, and asks the OS for its start time (a new process on Windows) only after this long.
 */
const START_TIMES_MS = 60_000;

/** A pass of the daemon that takes this long is said in the log. */
const SLOW_MS = 5_000;

/** The terminals are looked at this often, or when a run just ended (P20 phase 2). */
const TERMINALS_EVERY_MS = 60_000;

/** How the daemon reaches the projects' repositories and the remote host (ADR-0026). */
function hostDepsOf(deps: DaemonDeps, settings: Settings): HostDeps {
  const git = gitEnvOf({ home: deps.home, env: deps.env, settings });
  return { ledger: deps.ledger, home: deps.home, git, gh: deps.gh ?? ghRunner(git.env) };
}

/** What a pass of the disk cleanup job did, a line for each kind of thing. */
function cleanedLines(cleaned: Cleaned): string[] {
  return [
    ...(cleaned.worktrees.length > 0
      ? [`disk cleanup removed worktree(s): ${cleaned.worktrees.join(', ')}`]
      : []),
    ...(cleaned.browser.length > 0
      ? [
          `disk cleanup removed browser cop(ies) of task(s): ${cleaned.browser.map(short).join(', ')}`,
        ]
      : []),
    ...(cleaned.output.length > 0
      ? [`disk cleanup deleted stale build output: ${cleaned.output.join(', ')}`]
      : []),
    ...(cleaned.versions > 0
      ? [`disk cleanup deleted ${cleaned.versions} file version(s) no change needs`]
      : []),
    ...cleaned.failed.map((one) => `disk cleanup couldn't remove ${one.path}: ${one.why}`),
    ...cleaned.told.map((one) => `told ${one.to} that ${one.path} couldn't be removed`),
  ];
}

/** What the limit checks did, a line for each whose outcome isn't the one `said` last. */
export function limitLines(done: readonly Refreshed[], said: Map<string, string>): string[] {
  return done.flatMap((one) => {
    const what = one.via === 'turn' ? 'a one-word check turn' : "the tool's own report";
    const line =
      one.failed === undefined
        ? `limits of ${one.tool} checked through ${what}: ${one.windows} window(s)`
        : `note: the limits of ${one.tool} weren't read through ${what}: ${one.failed}`;
    const key = `${one.tool} ${one.via}`;
    if (said.get(key) === line) return [];
    said.set(key, line);
    return [line];
  });
}

/** What startup reconciliation did, in one line. */
function reconciledLine(done: Reconciled): string {
  const parts = [
    `${done.runs.length} run(s) ended interrupted`,
    `${done.processes.length} process(es) ended`,
    ...(done.terminals.length > 0 ? [`${done.terminals.length} terminal(s) ended or removed`] : []),
    ...(done.terminalsError ? [`terminals not looked at: ${done.terminalsError}`] : []),
    `${done.leases.length} dead lease(s) freed`,
    `${done.pending} item(s) to hand out`,
    `checksum chain ${done.chain}`,
    ...(done.snapshot ? [`snapshot ${done.snapshot} taken`] : []),
  ];
  return `reconciled: ${parts.join(', ')}`;
}

export class Daemon {
  /** Aborted when the daemon stops: its runs end `interrupted` (FR-11.11). */
  private readonly abort = new AbortController();
  private readonly served = new Map<string, Served>();
  private settings: Settings | undefined;
  private stopping = false;
  private stopped: Promise<void> | undefined;
  private poked = false;
  /** When the next full cycle is due (ms): a poke before it runs the light pass only. */
  private fullAt = 0;
  /** True once a full cycle has run: the light pass goes on from what it read. */
  private cycled = false;
  /** When the terminals were last looked at (ms). */
  private terminalsAt = 0;
  private wake: (() => void) | undefined;
  private loopDone: Promise<void> = Promise.resolve();
  private toldBreak = false;
  /** What took long in the pass going on now, each with its time. */
  private slow: string[] = [];
  /** The poll of repos and pull requests going on beside the cycle, if one is. */
  private pollingHosts: Promise<void> | undefined;
  /** When the next one is due (ms), as the last one said. */
  private hostsNextAt: number | undefined;
  /** The delivery to sessions going on beside the cycle (P42 point 4), if one is. */
  private delivering: Promise<void> | undefined;
  /** The sessions a delivery is going to now: never two at once for one. */
  private readonly deliveries = new Set<string>();
  /** When the daemon last had work or was asked for something (ms): the idle stop's clock (P30 point 6). */
  private lastActive = Date.now();
  /** Told you once that a forced terminal manager isn't running, until it runs (P07 point 0.3). */
  private toldRuntime = false;
  /** Picks each run's runtime, and holds the terminal manager's client its runs share. */
  private readonly runtimes: Runtimes;
  /** The native runtime, its launchers in this daemon's terminal host when it's on. */
  private readonly native: Runtime;
  /** When a group of items still collecting is due (ms): the daemon wakes for it. */
  private nextAt: number | undefined;
  /** A job or a flow has a schedule: the idle stop would keep it from starting. */
  private scheduled = false;
  /** When this daemon started (ISO-8601): a `daemon stop` asked of its pid since is for it. */
  private startedAt = new Date().toISOString();
  private resolveFinished!: () => void;
  /** The stuck watcher, in the daemon's own process (ADR-0021). */
  readonly watcher: StuckWatcher;
  /** Tells who started a helper when its run looks odd. */
  private readonly odd: OddWatcher;
  /** Every call to a part counted, and a part that keeps failing switched off (ADR-0010 point 8). */
  readonly upkeep: ModUpkeep;
  /** The modification folders as the last cycle saw them (ADR-0010 point 3). */
  private readonly mods: ModFolders;
  /** Tells the terminal host a new `[console] scrollback`, for terminals opened after it. */
  private scrollback: (lines: number) => void = () => undefined;
  /** Runs the read commands and answers the waits that reach this daemon's pipe (P25). */
  readonly commands: CommandRunner;
  /** Resolves once the daemon has stopped. */
  readonly finished: Promise<void> = new Promise((resolve) => (this.resolveFinished = resolve));

  private constructor(
    private readonly deps: DaemonDeps,
    /** The pipe its runs, pokes and consoles come in on. */
    readonly pipe: PipeServer,
    /** Its live terminals (ADR-0032); off, with why, where the pseudo-terminal can't load. */
    readonly terminals: TerminalHost,
  ) {
    this.commands = new CommandRunner({
      home: deps.home,
      homedir: deps.homedir,
      env: deps.env,
      ledger: deps.ledger,
      settings: () => (this.settings ? Promise.resolve(this.settings) : deps.settings()),
      log: deps.log,
      served: (name) => {
        if (name === 'status') this.statusAsked = true;
      },
    });
    this.runtimes = deps.runtimes ?? new Runtimes({ env: deps.env });
    this.native = terminals.state.on ? new NativeRuntime({ terminals, env: deps.env }) : NATIVE;
    this.checkup = new CheckupWatch({
      ledger: deps.ledger,
      home: deps.home,
      env: deps.env,
      log: deps.log,
    });
    this.scripts = new ScriptDriver({
      ledger: deps.ledger,
      home: deps.home,
      log: deps.log,
      poke: () => {
        this.lastActive = Date.now();
        this.poke();
      },
      settings: () => this.settings!,
      git: () => gitEnvOf({ home: deps.home, env: deps.env, settings: this.settings! }),
      clean: async (run) => {
        const settings = this.settings!;
        const { cleanFlowKept } = await import('../runs/start.js');
        await cleanFlowKept(this.startDeps(settings), run);
        const { cleanScriptCopies } = await import('../flows/script/merge.js');
        const git = gitEnvOf({ home: deps.home, env: deps.env, settings });
        await cleanScriptCopies({ ledger: deps.ledger, home: deps.home, git: () => git }, run);
      },
      start: (name, project, part) => {
        if (deps.startFlow === undefined) throw new RefusedError('no flow can be started here');
        return deps.startFlow(name, project, part);
      },
    });
    this.upkeep = new ModUpkeep({
      ledger: deps.ledger,
      home: deps.home,
      loader: deps.loader,
      rollbackAfter: () =>
        this.settings?.modifications.rollbackAfter ?? DEFAULT_SETTINGS.modifications.rollbackAfter,
      log: deps.log,
    });
    this.upkeep.attach(deps.host);
    this.mods = new ModFolders(deps.home);
    this.mods.changed();
    // A step's lane when the flow file names none, for the entries the daemon's writes make.
    installFlowLaneResolver(deps.home);
    this.watcher = new StuckWatcher({
      ledger: deps.ledger,
      home: deps.home,
      settings: () => this.settings!,
      stop: (run, why) => {
        const served = this.served.get(run);
        if (served && !served.controller.signal.aborted) {
          served.controller.abort(new RunStop('stuck', why));
        }
      },
      log: deps.log,
      ...(deps.awake ? { clock: deps.awake } : {}),
      ...(deps.readTable ? { readTable: deps.readTable } : {}),
      ...(deps.isAlive ? { isAlive: deps.isAlive } : {}),
    });
    this.odd = new OddWatcher({
      ledger: deps.ledger,
      settings: () => this.settings!,
      followed: () => this.watcher.followed(),
      log: deps.log,
    });
  }

  /**
   * Starts the daemon: takes the `daemon` lease (a second one is refused, naming the first),
   * opens its pipe, writes `daemon.started`, reconciles, and starts cycling.
   */
  static async start(deps: DaemonDeps): Promise<Daemon> {
    const { ledger } = deps;
    // A `daemon stop` asked of this pid from here on is for this daemon.
    const since = new Date().toISOString();
    const taken = await ledger.takeLease(LEASES.daemon);
    if (!taken.taken) {
      const { holder, takenAt } = taken.lease;
      throw new AppError(
        `a background helper already runs for this colony (pid ${holder.pid}, since ${takenAt})`,
        { fix: `it serves this colony already; \`${COMMAND} status\` shows it` },
      );
    }
    let pipe: PipeServer | undefined;
    let terminals: TerminalHost | undefined;
    keepStartTimes(START_TIMES_MS);
    try {
      const settings = await deps.settings();
      let scrollback = settings.ui.scrollback;
      terminals = await TerminalHost.start({
        ...(deps.terminalKit ? { loader: deps.terminalKit } : {}),
        scrollback: () => scrollback,
      });
      // The daemon before this one, for its runs' processes that may have outlived it.
      const previous = await ledger.lastDaemonStart();
      const host = hostDepsOf(deps, settings);
      pipe = await PipeServer.start({
        ledger,
        ...deps.launch,
        ...(deps.processChain ? { processChain: deps.processChain } : {}),
        terminals,
        handIn: (identity, report) => fillPullHeads(host, identity, report),
        // A run's merge, by this process under the merge lease, so it outlives `stop --all`.
        merge: (identity, call) =>
          serveMerge(
            {
              ...host,
              loader: deps.loader,
              ...(deps.credentials ? { credentials: deps.credentials } : {}),
            },
            identity,
            {
              target: call.target,
              ...(call.commit === undefined ? {} : { commit: call.commit }),
              ...(call.rules === undefined ? {} : { rules: call.rules }),
            },
          ),
      });
      await ledger.recordDaemon(DAEMON_EVENTS.started, {
        pid: process.pid,
        started_at: new Date(ownStartTime()).toISOString(),
        pipe: pipe.address,
        version: appVersion(),
      });
      deps.log(`started (pid ${process.pid}), pipe ${pipe.address}`);
      const state = terminals.state;
      deps.log(
        state.on
          ? `terminal host on: ${state.describe}`
          : `terminal host off: ${state.why}; the UI shows an agent's log instead of its terminal`,
      );
      const daemon = new Daemon(deps, pipe, terminals);
      daemon.startedAt = since;
      daemon.settings = settings;
      daemon.scrollback = (lines) => (scrollback = lines);
      await daemon.loadCredentials('read');
      deps.log(
        reconciledLine(
          await reconcile(
            {
              ledger,
              home: deps.home,
              settings,
              env: deps.env,
              ...(deps.isAlive ? { isAlive: deps.isAlive } : {}),
              terminals: (ended) => daemon.runtimes.reconcileTerminals(ledger, deps.home, ended),
              git: gitEnvOf({ home: deps.home, env: deps.env, settings }),
            },
            previous,
          ),
        ),
      );
      // Browser copies of final or unknown tasks go; a waiting task keeps its own (ADR-0016 §8).
      const copies = await removeStaleCopies(ledger, deps.home);
      if (copies.length > 0) {
        deps.log(`removed the browser copies of ${copies.length} final or unknown task(s)`);
      }
      daemon.terminalsAt = Date.now();
      // Any poke or command on the pipe restarts the idle clock (P30 point 6).
      pipe.onPoke(() => {
        daemon.lastActive = Date.now();
        daemon.poke();
        daemon.commands.notify();
      });
      pipe.onCommand(
        (call) => {
          daemon.lastActive = Date.now();
          return daemon.commands.runCommand(call);
        },
        (call, gone) => {
          daemon.lastActive = Date.now();
          return daemon.commands.wait(call, gone);
        },
      );
      // Callers find the pipe here, now that it serves reads (P25); it goes when the daemon stops.
      try {
        writeDaemonFile(deps.home, {
          pipe: pipe.address,
          pid: process.pid,
          build: currentBuild(),
          startedAt: new Date(ownStartTime()).toISOString(),
          ...(deps.idleStop ? { idleStop: true } : {}),
        });
      } catch (error) {
        deps.log(
          `daemon.json not written, so callers run their reads themselves: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // `antctl daemon stop` (FR-11.31): stopped as Ctrl+C stops it, naming who asked.
      pipe.onStop(() => void daemon.stopAsked());
      daemon.loopDone = daemon.loop();
      return daemon;
    } catch (error) {
      keepStartTimes(0);
      removeDaemonFile(deps.home, process.pid);
      await terminals?.close();
      await pipe?.stop();
      await ledger.releaseLease(LEASES.daemon);
      throw error;
    }
  }

  /**
   * Reads the credential values (ADR-0012 §1): every known name in one store call, or, on a
   * `refresh`, only when a name was set or granted since. A store that fails is logged; the runs
   * holding a credential are refused until it works.
   */
  async loadCredentials(how: 'read' | 'refresh'): Promise<void> {
    const values = this.deps.credentials;
    if (!values) return;
    try {
      if (how === 'read') await values.load();
      else await values.refresh();
    } catch (error) {
      this.deps.log(
        `reading the credentials failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Acts at once: after a command's write, or a run's end (P06 point 0.21). A command's poke runs
   * the light pass; a run's end asks for the full cycle, so its steps after events run now.
   */
  poke(full = false): void {
    if (full) this.fullAt = 0;
    this.poked = true;
    this.wake?.();
  }

  /**
   * Stops when `antctl daemon stop` asked (FR-11.31): the `daemon.stop-asked` row naming this
   * process since it started says who, and the stop is recorded with it. False when none asked.
   */
  async stopAsked(): Promise<boolean> {
    const asked = await this.deps.ledger.stopAsked(process.pid, this.startedAt);
    if (!asked) return false;
    void this.stop(`\`${COMMAND} daemon stop\` by ${asked.by}${asked.why ? `: ${asked.why}` : ''}`);
    return true;
  }

  /**
   * Stops the daemon (Ctrl+C, a stop signal): its runs end `interrupted` with their tokens, and it
   * records that it stopped and frees its lease.
   */
  stop(why: string): Promise<void> {
    this.stopped ??= this.shutDown(why);
    return this.stopped;
  }

  private async shutDown(why: string): Promise<void> {
    const { ledger, log } = this.deps;
    this.stopping = true;
    log(`stopping (${why}): its runs end interrupted`);
    this.abort.abort(why);
    this.wake?.();
    // Callers stop using the pipe, and the waits on it poll instead (P25).
    removeDaemonFile(this.deps.home, process.pid);
    this.commands.close();
    try {
      await this.loopDone;
      await Promise.allSettled([...this.served.values()].map((one) => one.done));
      await this.checkingLimits;
      await this.pollingHosts;
      await this.checkup.stop();
      await this.scripts.settled();
      await ledger.recordDaemon(DAEMON_EVENTS.stopped, { pid: process.pid, why });
      await this.upkeep.settled();
    } finally {
      // Its terminals end with it (ADR-0032 point 5), and their consoles are told.
      await this.terminals.close();
      await this.pipe.stop();
      await this.runtimes.close();
      keepStartTimes(0);
      await ledger.releaseLease(LEASES.daemon);
      log('stopped');
      this.resolveFinished();
    }
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      // A poke before the next full cycle is due runs the light pass: dispatch at once, nothing
      // that reads the process table or housekeeping (P20 phase 2). The timer's tick runs it all.
      const full = !this.poked || Date.now() >= this.fullAt;
      this.poked = false;
      const begun = Date.now();
      this.slow = [];
      try {
        await (full ? this.cycle() : this.light());
      } catch (error) {
        this.deps.log(
          `a ${full ? 'cycle' : 'dispatch pass'} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const took = Date.now() - begun;
      if (took >= this.slowMs) {
        this.deps.log(
          `note: a ${full ? 'cycle' : 'dispatch pass'} took ${seconds(took)}${this.slow.length > 0 ? `: ${this.slow.join(', ')}` : ''}`,
        );
      }
      // The waits on the pipe look at what the pass wrote (P25).
      this.commands.notify();
      if (this.stopping) break;
      if (await this.idleExpired()) break;
      if (this.poked) continue;
      const wait = Math.max(50, this.fullAt - Date.now());
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), wait);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  private get slowMs(): number {
    return this.deps.slowMs ?? SLOW_MS;
  }

  /** Keeps a part of the pass that began at `since` for the log, when it took long. */
  private noteSlow(what: string, since: number): void {
    const took = Date.now() - since;
    if (took >= this.slowMs) this.slow.push(`${what} ${seconds(took)}`);
  }

  /**
   * The idle stop (P30 point 6): true, after stopping the daemon, when it was started with
   * `idleStop` and has been quiet for `daemon_idle_stop` minutes. Quiet means no running run (main sessions
   * included), no queued or starting task, no open flow run, no schedule and no live terminal; any of those, a
   * poke, a command on the pipe or a dispatch restarts the clock.
   */
  private async idleExpired(): Promise<boolean> {
    const minutes = this.deps.idleStop ? (this.settings?.daemon.idleStopMinutes ?? 0) : 0;
    if (minutes <= 0) return false;
    try {
      if (!(await this.quiet())) {
        this.lastActive = Date.now();
        return false;
      }
    } catch {
      // A ledger that can't be read now doesn't stop the daemon.
      return false;
    }
    if (Date.now() - this.lastActive < minutes * 60_000) return false;
    void this.stop(`idle: no work for ${minutes} quiet minute(s) (daemon_idle_stop)`);
    return true;
  }

  /** True when nothing runs, waits to start, flows, has a schedule or holds a live terminal. */
  private async quiet(): Promise<boolean> {
    const { ledger } = this.deps;
    if (this.scheduled) return false;
    // One that is on waits for what comes next; one that sleeps doesn't need the helper (P57).
    if ((await ledger.kept()).some((one) => one.state === 'on')) return false;
    if (this.served.size > 0 || this.terminals.list().length > 0) return false;
    if ((await ledger.runningRuns()).length > 0) return false;
    if ((await ledger.tasksIn(['queued', 'running', 'waiting-quota'])).length > 0) return false;
    for (const state of ['starting', 'running', 'held', 'draining'] as const) {
      if ((await ledger.flowRuns({ state })).length > 0) return false;
    }
    return true;
  }

  /** One cycle (ADR-0026); the steps of later phases have their places marked. */
  async cycle(): Promise<DispatchResult | undefined> {
    const { ledger, home, log } = this.deps;
    // The next full cycle, unless this one finds work due sooner; a failure here waits the same.
    this.fullAt = Date.now() + (this.settings?.daemon.cycleMs ?? 15_000);
    const settings = (this.settings = await this.deps.settings());
    this.scrollback(settings.ui.scrollback);
    // A `daemon stop` whose call on the pipe didn't arrive is found here (FR-11.31).
    if (await this.stopAsked()) return undefined;
    const alive = this.deps.isAlive ?? realIsAlive;
    // A credential set or granted since the last cycle is read before anything is written.
    await this.loadCredentials('refresh');
    // 1. Runs whose serving command is gone; the daemon's own end through their runners. The
    // terminals no run accounts for are cleared with them, now and then (P20 phase 2: read
    // commands no longer do it).
    const reconciling = Date.now();
    /** A run in a terminal manager's terminal that this helper doesn't serve itself. */
    const herdrRuns = (await ledger.runningRuns()).some(
      (run) => run.terminal !== null && run.runtime !== 'native' && run.pipe !== this.pipe.address,
    );
    const reconciled = await reconcileColony({
      ledger,
      home,
      env: this.deps.env,
      by: 'daemon',
      settings,
      interruptionsInARow: settings.runs.interruptionsInARow,
      isAlive: alive,
      except: (run) => run.pipe === this.pipe.address,
      terminals: (ended) => this.runtimes.reconcileTerminals(ledger, home, ended),
      lookAtTerminals: (ended) => {
        if (ended.length === 0) {
          // Idle, only an open connection is asked: it starts no program. Without one, the
          // terminals are looked at again when a run ends or starts.
          if (!this.runtimes.connected && !herdrRuns) return false;
          if (Date.now() - this.terminalsAt < TERMINALS_EVERY_MS) return false;
        }
        this.terminalsAt = Date.now();
        return true;
      },
    });
    this.noteSlow('reconciling', reconciling);
    for (const run of reconciled.ended) {
      log(
        run.endReason === 'report'
          ? `run ${short(run.id)} ended with its stored report: the command serving it is gone`
          : `run ${short(run.id)} ended interrupted: the command serving it is gone`,
      );
    }
    for (const one of reconciled.cleared) {
      log(
        `${one.what === 'killed' ? 'ended and removed' : 'removed'} terminal ${one.address}${one.name ? ` (${one.name})` : ''}: ${one.why}`,
      );
    }
    if (reconciled.terminalsError !== undefined) {
      log(`terminals not looked at: ${reconciled.terminalsError}`);
    }
    // Work waiting on an agent or process that can't decide any more (its runs are over) climbs one
    // level, to the starter's starter or to you at the top, so nothing waits forever (issues 1, 9).
    try {
      for (const agent of await ledger.orphanedAssigners(5 * 60_000)) {
        const passed = await ledger.passUpStuckChildren(agent);
        if (passed.length > 0) {
          log(`passed ${passed.map(short).join(', ')} up a level: ${agent} can't decide on them`);
        }
      }
    } catch (error) {
      log(`stuck tasks not passed up: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 2. Dead holders' leases; the launchers it's connected to are alive.
    const launchers = this.pipe.launcherProcesses();
    const freed = await freeDeadLeases(ledger, alive, (holder) =>
      launchers.some(
        (one) =>
          one.pid === holder.pid &&
          Math.abs(one.startedAt - holder.startedAt) <= START_TIME_TOLERANCE_MS,
      ),
    );
    if (freed.length > 0) log(`freed dead lease(s): ${freed.join(', ')}`);
    // 3. New rows against the checksum chain; a break is told once.
    const verifying = Date.now();
    const verified = await ledger.verify();
    this.noteSlow('checking the ledger', verifying);
    if (!verified.ok && !this.toldBreak) {
      this.toldBreak = true;
      const why = `the ledger's checksum chain is broken at row #${verified.firstBad?.seq ?? '?'} (${verified.firstBad?.kind ?? 'changed'}); \`${COMMAND} ledger verify\` shows where`;
      await ledger.recordDaemon(DAEMON_EVENTS.alert, { why }, 'alert');
      log(why);
    }
    // The day's snapshot: read commands no longer take it (P20 phase 2), so the daemon does, once
    // a day; the call does nothing when today's exists.
    const taking = Date.now();
    try {
      const snapshot = await ledger.snapshot({
        replace: false,
        keep: settings.ledger.snapshots,
      });
      if (snapshot.taken) log(`snapshot ${snapshot.name} taken`);
    } catch (error) {
      log(`taking the snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.noteSlow('taking the snapshot', taking);
    // 6. The stuck watcher, before anything that calls the modification host (ADR-0021).
    const watching = Date.now();
    try {
      await this.watcher.check();
    } catch (error) {
      log(`watching runs failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await this.odd.check();
    } catch (error) {
      log(`looking for odd runs failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.noteSlow('watching runs', watching);
    // 4–5, 7. Trigger events, steps after events, then firings: schedules, events and messages
    // (ADR-0026, ADR-0011); a step's message to a process fires it in the same cycle.
    const now = Date.now();
    let due: number | undefined;
    const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
      const since = Date.now();
      try {
        return await fn();
      } catch (error) {
        log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      } finally {
        this.noteSlow(what, since);
      }
    };
    // A modification changed since the last cycle: recorded, loaded again, and new calls go to a
    // fresh modification host while the old one finishes its calls (FR-04.13, ADR-0010 point 3).
    const changed = this.mods.changed();
    if (changed.length > 0) {
      await step('recording modifications', () => recordFolder(ledger, home));
      this.deps.loader.guard?.forget?.();
      this.deps.host.renew();
      log(
        `modifications changed (${changed.length > 5 ? `${changed.slice(0, 5).join(', ')} and ${changed.length - 5} more` : changed.join(', ')}): loaded again, new calls go to a fresh modification host`,
      );
    }
    const hostDeps = hostDepsOf(this.deps, settings);
    const parts = { ledger, loader: this.deps.loader, host: this.deps.host, settings, log };
    const polled = await step('polling triggers', () =>
      pollTriggers({ ...parts, answer: (request) => answerRequest(hostDeps, request) }, now),
    );
    // The built-in `repos` and `pull-requests` triggers (FR-11.17, FR-06.11), beside the cycle.
    this.pollHosts({ ...hostDeps, settings, log, loader: parts.loader }, now);
    // A question with no open session to go to is told once (P38 point 4, P46 point 3).
    const noticed = await step('telling about questions', () =>
      noticeQuestions(ledger, { deliver: settings.deliverQuestions }),
    );
    this.deliver(settings);
    this.refreshSessionNames(now);
    this.endGoneSessions(now);
    for (const notice of noticed ?? []) log(`notice: ${notice.text}`);
    const hooked = await step('running steps after events', () => runHooks({ ...parts, home }));
    if (hooked && hooked.fed > 0) {
      log(`fed ${hooked.fed} event(s) to step(s) ${hooked.ran.join(', ')}`);
    }
    const fired = await step('firing processes', () => fireProcesses({ ...parts, home }, now));
    // The flows whose schedule's time has come (P63).
    const { startFlow } = this.deps;
    const flows = startFlow
      ? await step('starting scheduled flows', () =>
          startScheduledFlows({ ledger, home, log, start: startFlow }, now),
        )
      : undefined;
    this.scheduled = (fired?.nextAt ?? flows?.nextAt) !== undefined;
    const hostsNextAt = this.pollingHosts ? undefined : this.hostsNextAt;
    for (const at of [polled?.nextAt, hostsNextAt, fired?.nextAt, flows?.nextAt]) {
      if (at !== undefined) due = Math.min(due ?? Infinity, at);
    }
    const keptOver = await step('ending kept conversations', () => endKeptOf(this.deps, settings));
    for (const line of keptOver ?? []) log(`turned off ${line}`);
    // What persons that are on do by themselves (P57).
    const own = await step('checks of persons that are on', () =>
      ownChecks(
        {
          ledger,
          settings,
          env: this.deps.env,
          asking: this.askingKept,
          done: () => this.poke(),
          log,
        },
        now,
      ),
    );
    if (own?.nextAt !== undefined) due = Math.min(due ?? Infinity, own.nextAt);
    // The computer stays awake for the backlog, when that is wanted (P55).
    await step('keeping the computer awake', async () => {
      const views = async (): Promise<Iterable<PoolView>> =>
        (await readPoolViews(ledger, (await readLanes(home)).file, now)).values();
      this.awake.set(settings.later.keepAwake && (await backlogCanRun(ledger, views, now)));
    });
    // Finished terminals whose task has become final (P07 point 0.7).
    const tidied = await step('removing finished terminals', () =>
      this.runtimes.tidy(ledger, home),
    );
    if (tidied && tidied.length > 0) log(`removed finished terminal(s): ${tidied.join(', ')}`);
    // The disk cleanup job, with no model (ADR-0013 §8, FR-06.08).
    const cleanUp = (full: boolean): Promise<Cleaned> => this.cleanUp(settings, full);
    const cleaned = await step('cleaning up disk', () => cleanUp(false));
    if (cleaned) for (const line of cleanedLines(cleaned)) log(line);
    // Each pool's percentage again: rolling windows shed old usage with no run (ADR-0030 point 7).
    const crossed = await step('working out the pools', () => checkThresholds({ ledger, home }));
    for (const one of crossed ?? []) {
      log(
        `pool ${one.pool} ${one.to === 'above' ? 'crossed' : 'dropped below'} its spare threshold (${Math.round(one.percent)}%)`,
      );
    }
    // Each ready tool's limits again when its latest report is old: with no model call where the
    // tool allows it, else a one-word check turn at a longer interval (P32, ADR-0030 point 13). Made
    // beside the cycle, so a slow tool or a turn never holds the dispatch; one at a time.
    this.checkLimits(settings, now);
    // Once a day, npm asked for a newer antctl, beside the cycle (P53, ADR-0039 point 1).
    this.checkUpdate(settings);
    // The check-up, beside the cycle: the tools' models once a day, and what no longer holds.
    this.checkup.tick(settings);
    // Once a day, the lanes' strengths corrected from the scorecard, with no model (FR-13.16).
    const strengths = await step('correcting strengths', () =>
      dailyStrengths({ ledger, home, settings }),
    );
    for (const change of strengths?.changes ?? []) log(changeLine(change));
    // Once a day, full logs past `[logs] full_log_days` deleted; action lists stay (FR-12.08).
    const pruned = await step('pruning full logs', () =>
      dailyPrune({ ledger, home, days: settings.logs.fullLogDays }),
    );
    if (pruned && pruned.files.length > 0) {
      log(
        `deleted ${pruned.files.length} full log(s) older than ${settings.logs.fullLogDays} days (${sizeText(pruned.bytes)})`,
      );
    }
    // Stops asked for: `run.stop` rows and a `stop --all` hold (FR-11.26, FR-11.27).
    await this.applyStops();
    if (this.stopping) return undefined;
    // A flow step whose `timeout` ran out: its live run stopped first, then its answer (P26 point 9).
    await step('timing out flow steps', () => this.applyTimeouts());
    // The scripts of flows something is new for (P74), beside this pass; each pokes when it moved.
    await step('moving flow scripts on', () => this.scripts.pass());
    // 8. Ready work to the dispatcher, in the runtime picked for the runs it starts now.
    this.cycled = true;
    const result = await this.dispatchPass(settings);
    this.nextAt =
      result.nextAt === undefined
        ? due
        : due === undefined
          ? result.nextAt
          : Math.min(due, result.nextAt);
    this.fullAt = Math.min(
      this.fullAt,
      Date.now() + (this.nextAt === undefined ? Infinity : Math.max(50, this.nextAt - Date.now())),
    );
    this.logDispatched(result);
    return result;
  }

  /** Looks over your agents and flows; made in the constructor. */
  private readonly checkup: CheckupWatch;

  /** Moves the runs of flow scripts on (P74). */
  private readonly scripts: ScriptDriver;

  /** Keeps the computer awake for the backlog (P55). */
  private readonly awake = new KeepAwake((line) => this.deps.log(line));

  /** The kept conversations whose `--check-if` command runs now (P57). */
  private readonly askingKept = new Set<string>();

  /**
   * Polls the projects' repositories and pull requests when it's time, beside the cycle: a network
   * that doesn't answer never holds the dispatch. One at a time; what it found wakes the full
   * cycle, which runs the steps and processes waiting for it.
   */
  private pollHosts(deps: HostTriggerDeps, now: number): void {
    if (this.pollingHosts || this.stopping) return;
    // A stop ends its calls: the daemon would wait minutes for a remote that doesn't answer.
    const { signal } = this.abort;
    const gh: Gh = (args, options) => deps.gh(args, { ...options, signal });
    this.pollingHosts = pollHostTriggers({ ...deps, gh, signal }, now)
      .then((done) => {
        this.hostsNextAt = done.nextAt;
        if (done.polled.length === 0) return;
        this.fullAt = Math.min(this.fullAt, done.nextAt ?? Infinity);
        // Woken also for nothing new, so the loop's timer takes the next poll's time.
        this.poke(done.events > 0);
      })
      .catch((error: unknown) => {
        this.hostsNextAt = undefined;
        deps.log(
          `polling repos and pull requests failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.pollingHosts = undefined;
      });
  }

  /** What the log last said of each tool's limit checks. */
  private readonly limitsSaid = new Map<string, string>();

  /** The limit check going now, if one is (P32); the next waits for it. */
  private checkingLimits: Promise<void> | undefined;

  /** The update ask going now, if one is (P53): at most one at a time. */
  private checkingUpdate: Promise<void> | undefined;

  /**
   * Asks npm for antctl's latest version when the last ask in the nest is a day old (P53, ADR-0039
   * point 1), beside the cycle so it never holds the dispatch. Off with `update_check = false`,
   * `NO_UPDATE_NOTIFIER` or in CI; a failure is one line in the log and waits a day.
   */
  private checkUpdate(settings: Settings): void {
    if (this.checkingUpdate || this.stopping || !settings.updateCheck) return;
    const { env, homedir, log } = this.deps;
    const nest = nestDir(env, homedir);
    this.checkingUpdate = import('../update/check.js')
      .then(async ({ checkForUpdate, colonyOfNest }) => {
        // Only a colony of the nest it found writes there: a helper started without its caller's
        // variables for a throwaway nest (a test's) would otherwise write yours.
        if (!(await colonyOfNest(this.deps.home, nest))) return;
        const done = await checkForUpdate({ nest, env, enabled: settings.updateCheck });
        if (done.kind === 'checked') log(`npm's latest ${COMMAND} is ${done.latest}`);
        if (done.kind === 'failed') log(`note: npm wasn't asked for a new ${COMMAND}: ${done.why}`);
      })
      .catch(() => undefined)
      .finally(() => {
        this.checkingUpdate = undefined;
      });
  }

  /**
   * Tells the open sessions the questions that went to them, beside the cycle (P42 point 4, P46
   * point 3): a delivery may wait on a person's draft, so it never holds the dispatch; one pass at
   * a time, and each session's at most once at a time. A refused delivery is tried again on the
   * next cycle.
   */
  private deliver(settings: Settings): void {
    if (this.delivering || this.stopping || !settings.deliverQuestions) return;
    const { ledger, log } = this.deps;
    this.delivering = deliverToSessions(
      {
        ledger,
        client: () => this.runtimes.herdrClient(),
        enabled: settings.deliverQuestions,
        remindMs: settings.remindMs,
      },
      this.deliveries,
      log,
    )
      .then((sent) => {
        for (const one of sent) {
          log(`told session ${one.session} of ${one.items} waiting item(s)`);
        }
      })
      .catch((error: unknown) => {
        log(
          `telling the sessions failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.delivering = undefined;
      });
  }

  /** When the sessions' names were last read from the terminal manager, in ms. */
  private namesAt = 0;
  private naming: Promise<void> | undefined;
  /** Left sessions whose terminal labels were cleared already (P48 point 8). */
  private readonly labelsCleared = new Set<string>();

  /**
   * Reads the open sessions' titles from the terminal manager and records the ones that changed
   * (P46 point 4), at most every ten seconds, beside the cycle. It asks nothing when no terminal
   * manager runs, and never fails a cycle.
   */
  private refreshSessionNames(now: number): void {
    if (this.naming || this.stopping || now - this.namesAt < 10_000) return;
    this.namesAt = now;
    const { ledger, log } = this.deps;
    this.naming = (async () => {
      // With no session in a terminal there's no name to read, and nothing to ask.
      const named = (await ledger.sessions({ live: true })).some(
        (one) =>
          one.terminal !== null &&
          one.tool !== 'shell' &&
          sessionAlive(one) &&
          !(one.leftAt !== null && this.labelsCleared.has(`${one.id}@${one.leftAt}`)),
      );
      if (!named) return;
      const client = await this.runtimes.herdrClient();
      if (client) await refreshNames(ledger, client, this.labelsCleared);
    })()
      .catch((error: unknown) => {
        log(
          `reading session names failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.naming = undefined;
      });
  }

  /** When the sessions' processes were last looked at, in ms. */
  private goneAt = 0;
  private endingGone: Promise<void> | undefined;

  /**
   * Ends the sessions whose process is gone, or whose process number a newer process has, at most
   * once a minute, beside the cycle. It never fails a cycle.
   */
  private endGoneSessions(now: number): void {
    if (this.endingGone || this.stopping || now - this.goneAt < 60_000) return;
    this.goneAt = now;
    const { ledger, log } = this.deps;
    this.endingGone = (async () => {
      const live = await ledger.sessions({ live: true });
      await learnStarts(live);
      for (const one of live) {
        if (this.stopping) return;
        if (!sessionAlive(one)) await ledger.endSession(one.id, 'closed');
      }
    })()
      .catch((error: unknown) => {
        log(
          `ending closed sessions failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.endingGone = undefined;
      });
  }

  /** Whether this daemon looked for wrongly learned window sizes yet: once is enough. */
  private sizesChecked = false;

  /** True while work is queued, waits for quota or runs, or a UI is open (FR-13.24). */
  private async limitsMatter(): Promise<boolean> {
    const { ledger, home } = this.deps;
    if ((await ledger.runningRuns()).length > 0) return true;
    // A flow that only waits uses no limits, however long.
    if (await workGoesOn(ledger)) return true;
    return anyUiOpen(home);
  }

  /**
   * True after `status` was shown: someone looks at the limits, so the next pass checks the stale
   * ones, by the ways that need no model only (FR-13.24).
   */
  private statusAsked = false;

  /** Starts the limit checks (P32) unless they're going; what they did is told in the log. */
  private checkLimits(settings: Settings, now: number): void {
    if (this.checkingLimits || this.stopping) return;
    const { ledger, home, log } = this.deps;
    const run = async (): Promise<void> => {
      if (!this.sizesChecked) {
        this.sizesChecked = true;
        for (const why of await tellNewlyShut(ledger, home)) log(why);
        for (const why of await tellFallbackNews(ledger, home)) log(why);
        for (const one of await dropWrongSizes({ ledger, home, settings })) {
          log(
            `took back the learned size of ${one.pool}'s ${one.window} window: ${one.size} is less than one run used (${one.largest})`,
          );
        }
        for (const one of await dropWrongWeights({ ledger, home, settings })) {
          log(
            `set the learned weight of ${one.lane} back from ${one.weight} to 1: a cheaper model never weighs more than a stronger one`,
          );
        }
      }
      // A tool that was logged out is ready again by itself once a check sees the login.
      for (const label of await recheckLogins({
        ...this.startDeps(settings),
        baseEnvironment: settings.runs.baseEnvironment,
      })) {
        log(`${label} is logged in again: its models get work`);
      }
      // Only when it matters (FR-13.24): something may use the limits, or someone looks at them.
      const asked = this.statusAsked;
      this.statusAsked = false;
      const matter = await this.limitsMatter();
      if (!matter && !asked) return;
      // A check turn costs a sliver of the limit, so it never runs while `stop --all` holds the fleet.
      const held = (await ledger.hold()) !== undefined;
      const start = this.startDeps(settings);
      const done = await refreshLimits(
        { ...start, clock: () => now },
        {
          ...(held || !matter
            ? {}
            : { turn: (pick) => runCheckTurn({ ...start, signal: this.abort.signal }, pick) }),
        },
      );
      for (const line of limitLines(done, this.limitsSaid)) log(line);
    };
    this.checkingLimits = run()
      .catch((error: unknown) => {
        log(`checking limits failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.checkingLimits = undefined;
      });
  }

  /**
   * The light pass a poke runs (P20 phase 2): stops asked for, then ready work to the dispatcher,
   * at once. It reads no process table and asks no liveness, so a hand-off costs the ledger reads
   * and the run's own start.
   */
  async light(): Promise<DispatchResult | undefined> {
    const settings = this.settings;
    // Before the first full cycle there's nothing to dispatch with; the cycle follows at once.
    if (!settings || !this.cycled) return this.cycle();
    if (await this.stopAsked()) return undefined;
    await this.loadCredentials('refresh');
    await this.applyStops();
    if (this.stopping) return undefined;
    try {
      await this.applyTimeouts();
    } catch (error) {
      this.deps.log(
        `timing out flow steps failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await this.scripts.pass();
    } catch (error) {
      this.deps.log(
        `moving flow scripts on failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const result = await this.dispatchPass(settings);
    if (result.nextAt !== undefined) {
      this.nextAt =
        this.nextAt === undefined ? result.nextAt : Math.min(this.nextAt, result.nextAt);
      this.fullAt = Math.min(this.fullAt, Math.max(Date.now() + 50, result.nextAt));
    }
    this.logDispatched(result);
    return result;
  }

  /** The disk cleanup job, with no model (ADR-0013 §8, FR-06.08). */
  private cleanUp(settings: Settings, full: boolean): Promise<Cleaned> {
    const { ledger, home } = this.deps;
    return cleanUpDisk(
      {
        ledger,
        home,
        git: gitEnvOf({ home, env: this.deps.env, settings }),
        settings,
        ...this.deps.disk,
      },
      { full },
    );
  }

  /**
   * Gives the dispatcher the ready work (ADR-0019). The runtime is picked only when a run is about
   * to start, so a pass with nothing to start asks the terminal manager nothing, and one that
   * started meanwhile is found by the next run.
   */
  private async dispatchPass(settings: Settings): Promise<DispatchResult> {
    const { ledger, log } = this.deps;
    let asked: ReturnType<Runtimes['pick']> | undefined;
    // Under the native runtime each run's launcher runs in a terminal of this daemon's host, so a
    // console can watch it (ADR-0032 point 1); with the host off, as a hidden child (point 4).
    const runtime = async (): Promise<Runtime | undefined> => {
      const pick = await (asked ??= this.runtimes.pick(settings));
      return (pick.runtime === NATIVE ? this.native : pick.runtime) ?? undefined;
    };
    /** Why nothing starts: only a forced terminal manager that isn't running. */
    const down = async (): Promise<string | undefined> => {
      if (settings.runtime !== 'herdr') return undefined;
      const pick = await (asked ??= this.runtimes.pick(settings));
      if (pick.runtime !== null) {
        this.toldRuntime = false;
        return undefined;
      }
      if (!this.toldRuntime) {
        this.toldRuntime = true;
        await ledger.recordDaemon(
          DAEMON_EVENTS.alert,
          { why: `no run starts: ${pick.why}`, runtime: settings.runtime },
          'notice',
        );
        log(`no run starts: ${pick.why}`);
      }
      return pick.why;
    };
    const startDeps = this.startDeps(settings);
    const dispatching = Date.now();
    const result = await dispatch({
      ...startDeps,
      cleanUp: async () => {
        for (const line of cleanedLines(await this.cleanUp(settings, true))) log(line);
      },
      runtimeDown: down,
      start: (input) =>
        this.serve(async (deps) =>
          startThroughRunner({ ...deps, runtime: await runtime() })(input),
        ),
      wake: (input) =>
        this.serve(async (deps) => wakeThroughRunner({ ...deps, runtime: await runtime() })(input)),
      // A flow's `cmd` step: the daemon runs it, with a stop of its own like any served run.
      cmd: (input) => this.serve((deps) => cmdThroughRunner(deps)(input)),
    });
    this.noteSlow('starting work', dispatching);
    return result;
  }

  private logDispatched(result: DispatchResult): void {
    const { log } = this.deps;
    for (const one of result.renewing) {
      log(`${one.agent} writes a note for its new session: ${one.why} (run ${short(one.run)})`);
    }
    for (const one of result.woken) {
      log(
        `woke ${one.person}${one.goal ? ` for goal ${short(one.goal)}` : ''}: run ${short(one.run)} on ${one.lane}, ${one.items.length} item(s)`,
      );
    }
    for (const one of result.started)
      log(`started run ${short(one.run)} of task ${short(one.task)} on ${one.lane}`);
    for (const one of result.refused) log(`task ${short(one.task)} refused: ${one.why}`);
    for (const one of result.waiting) log(`task ${short(one.task)} waits for quota: ${one.why}`);
    for (const id of result.asked) log(`asked you about a lane: request ${short(id)}`);
  }

  /** What starting a run needs, with the daemon's pipe and stop signal. */
  private startDeps(settings: Settings): StartDeps {
    const deps = this.deps;
    return {
      native: this.native,
      home: deps.home,
      homedir: deps.homedir,
      env: deps.env,
      settings,
      ledger: deps.ledger,
      host: deps.host,
      receiver: this.pipe,
      loader: deps.loader,
      signal: this.abort.signal,
      notice: (line) => deps.log(line),
      watch: this.watcher,
      ...(deps.credentials ? { credentials: deps.credentials } : {}),
      ...(deps.browser ? { browser: deps.browser } : {}),
      ...(deps.browserDriver ? { browserDriver: deps.browserDriver } : {}),
    };
  }

  /**
   * An error that came out of one run stays with it (P78 R6): logged, and the run, if it is still
   * `running`, ended with the reason, to be tried once more.
   */
  private async broke(run: string, error: unknown, signal: AbortSignal): Promise<void> {
    const { ledger, home, log } = this.deps;
    log(`run ${short(run)} failed: ${traceOf(error)}`);
    try {
      const served =
        signal.reason instanceof RunStop
          ? signal.reason
          : (await ledger.pendingStops()).find((one) => one.run === run);
      await endLeftoverRuns({
        ledger,
        home,
        env: this.deps.env,
        settings: this.settings!,
        interruptionsInARow: this.settings!.runs.interruptionsInARow,
        broken: {
          run,
          why: error instanceof Error ? error.message : String(error),
          ...(served
            ? { stop: { reason: served.reason, why: served.why, stop: served.stop } }
            : {}),
        },
      });
    } catch (again) {
      log(`run ${short(run)} couldn't be ended: ${traceOf(again)}`);
    }
  }

  /**
   * Starts a run for the dispatcher (a task's or a wake run), with a stop of its own beside the
   * daemon's, and keeps it until it ends; its end pokes the daemon.
   */
  private async serve(
    begin: (deps: StartDeps) => Promise<{ run: RunRow; done: Promise<unknown> }>,
  ): Promise<{ run: RunRow; done: Promise<unknown> }> {
    const controller = new AbortController();
    const base = this.startDeps(this.settings!);
    const deps: StartDeps = {
      ...base,
      signal: AbortSignal.any([this.abort.signal, controller.signal]),
    };
    // This start's own run, so another's is never taken for it.
    let recorded: RunRow | undefined;
    let started: { run: RunRow; done: Promise<unknown> };
    try {
      started = await begin({
        ...deps,
        pickLane: endPicker(deps),
        recorded: (run) => {
          recorded = run;
        },
      });
    } catch (error) {
      // A run that was recorded before the error must not stay `running`.
      if (recorded) await this.broke(recorded.id, error, deps.signal!);
      throw error;
    }
    const { run, done } = started;
    this.lastActive = Date.now();
    const settled = done.then(
      (result) => {
        const { run: ended, outcome } = result as {
          run?: { endReason?: string | null };
          outcome?: { error?: unknown };
        };
        if (outcome?.error !== undefined) {
          this.deps.log(`run ${short(run.id)} hit an error: ${traceOf(outcome.error)}`);
        }
        this.deps.log(`run ${short(run.id)} ended ${ended?.endReason ?? 'without a reason'}`);
      },
      (error: unknown) => this.broke(run.id, error, deps.signal!),
    );
    if (run.state === 'running') {
      this.served.set(run.id, { kind: run.kind, controller, done: settled });
      void settled.finally(() => {
        this.served.delete(run.id);
        this.lastActive = Date.now();
        this.poke(true);
        this.commands.notify();
      });
    }
    return started;
  }

  /**
   * The flow steps whose `timeout` has run out (P26 point 9): each one's live run is stopped first (a
   * run this daemon serves is aborted and awaited; any other gets a stop row, and the step times out
   * at a later pass), then the ledger writes the timeout's answer and moves the flow run on.
   */
  private async applyTimeouts(): Promise<void> {
    const { ledger, log } = this.deps;
    installFlowLaneResolver(this.deps.home);
    for (const due of await ledger.dueEntries(new Date().toISOString())) {
      const live = (await ledger.runningRuns()).filter((run) => run.task === due.task);
      let waiting = false;
      for (const run of live) {
        const served = this.served.get(run.id);
        if (served === undefined) {
          await ledger.stopTask(due.task, `step ${due.step} timed out`);
          waiting = true;
          continue;
        }
        if (!served.controller.signal.aborted) {
          log(`stopping run ${short(run.id)}: step ${due.step} timed out`);
          served.controller.abort(new RunStop('stopped', `step ${due.step} timed out`, 'task'));
        }
        await Promise.race([served.done, new Promise((resolve) => setTimeout(resolve, 10_000))]);
        if ((await ledger.run(run.id))?.state === 'running') waiting = true;
      }
      if (waiting) continue;
      try {
        if (await ledger.timeoutEntry(due.entry)) {
          log(`time is up for step ${due.step} of flow run ${short(due.run)}`);
        }
      } catch (error) {
        if (!(error instanceof RefusedError)) throw error;
      }
    }
  }

  /** Stops the runs a `run.stop` row or a `stop --all` hold asks to stop (P06 point 0.21). */
  private async applyStops(): Promise<void> {
    const { ledger, log } = this.deps;
    const hold = await ledger.hold();
    if (hold) {
      for (const [id, served] of this.served) {
        if (served.controller.signal.aborted) continue;
        log(`stopping run ${short(id)}: ${COMMAND} stop --all by ${hold.by}`);
        served.controller.abort(
          new RunStop('stopped', `stopped by \`${COMMAND} stop --all\` (${hold.by})`, 'all'),
        );
      }
    }
    for (const stop of await ledger.pendingStops()) {
      const served = this.served.get(stop.run);
      if (!served || served.controller.signal.aborted) continue;
      log(`stopping run ${short(stop.run)} (${stop.reason}): ${stop.why}`);
      served.controller.abort(new RunStop(stop.reason, stop.why, stop.stop));
    }
  }
}
