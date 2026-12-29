// The stuck watcher (ADR-0021; FR-11.21–FR-11.24; P06 points 0.14, 0.20): part of the daemon's
// core, in its own process and never in the modification host, so it keeps watching while
// modifications reload. It hears each run the daemon serves (`RunWatch`): every turn's agent
// process, every output line (an action), the refusals the adapter read, and the end. Each cycle it
// reads, per live run, the awake time of its last action, and, for the runs with no action for a
// cycle, one read of the process table for all of them. A run is busy while its agent has a child
// process or used 1% CPU or more since the last read; otherwise its quiet time grows, on the awake
// clock, so a sleep adds at most one tick. Its cases, each a row and an alert for the task's
// assigner (you, for a run with no task):
// - waits for input: idle, its last line reads as a prompt (`?`, `:`, `>`, `[y/N]`);
// - a question instead of a report: no valid report after asking again (the run ends `stuck`);
// - refused: the adapter read refusals from a turn (`run.refusal`);
// - quiet: at the threshold (`quiet_minutes` of the task, else of its person or process, else
//   `antctl.toml`), once per quiet stretch; at `quiet_stop_times` times it the run is stopped
//   with its tree and ends `stuck`, its task going to its assigner with its owner kept.
// A turn past its time limit ends `stuck` too, and is recorded the same way. Processes a run
// started that are still alive after it ended are listed in a notice to you.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { agentDir, parsePersonToml, parseProcessToml, SETTINGS_FILES } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import type { Ledger, RunRow, StuckCase } from '../ledger/ledger.js';
import type { EndReason } from '../ledger/states.js';
import { AwakeClock } from '../proc/awake.js';
import { isAlive as realIsAlive, seedStartTimes, type ProcessId } from '../proc/start-time.js';
import { readProcessTable, workUnder, type ProcessTable } from '../proc/table.js';
import type { DoingTracker } from '../runs/doing.js';
import type { RunWatch } from '../runs/runner.js';
import type { Settings } from '../settings/settings.js';

export interface WatcherDeps {
  ledger: Ledger;
  home: string;
  /** The settings in force (read again each cycle). */
  settings: () => Settings;
  /** Stops a run with its tree; it ends `stuck` with `why`. */
  stop: (run: string, why: string) => void;
  log: (line: string) => void;
  /** The awake clock quiet is timed on; for tests. */
  clock?: AwakeClock;
  /** The wall clock CPU shares are measured on (Unix ms); for tests. */
  wall?: () => number;
  /** Reads the process table; for tests. */
  readTable?: () => Promise<ProcessTable>;
  /** Whether a process is still alive (leftovers); for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
}

/** A line that reads as a prompt waiting for an answer. */
const PROMPT = /(\?|:|>|\[[yn]\/[yn]\]|\([yn]\/[yn]\))\s*$/i;

/**
 * How often the process table is read while a run is silent: it counts as quiet only after minutes,
 * and what a read finds (a prompt, work left running) may be up to this much older. A run with a
 * short quiet time has it read ten times in that time, so it isn't told much late.
 */
const TABLE_EVERY_MS = 60_000;

/** Under this share of one CPU since the last read, an agent counts as idle. */
const IDLE_SHARE = 0.01;

/** What the watcher keeps per live run. */
interface Watched {
  run: RunRow;
  agent?: ProcessId;
  /** Awake ms of its last action, and of its last busy read. */
  lastAction: number;
  busyAt: number;
  lastLine: string;
  /** Told once per quiet stretch; a prompt once per stretch. */
  alerted: boolean;
  prompted: boolean;
  stopped: boolean;
  /** CPU ms of the agent and its tree at the last read, and when (wall ms). */
  cpu?: { ms: number; wall: number };
  /** Processes seen under its agent, by pid, with their start times. */
  seen: Map<number, number>;
  thresholdMs?: number;
}

const short = (id: string): string => id.slice(-8);

export class StuckWatcher implements RunWatch {
  private readonly runs = new Map<string, Watched>();
  private readonly clock: AwakeClock;
  /** What each run does, apart from `runs`: following one starts no quiet stretch. */
  private readonly trackers = new Map<string, { run: RunRow; tracker: DoingTracker }>();
  /** Awake ms of the last process-table read (P20 phase 2). */
  private readAt: number | undefined;

  constructor(private readonly deps: WatcherDeps) {
    this.clock = deps.clock ?? new AwakeClock();
  }

  follows(run: RunRow, tracker: DoingTracker): void {
    this.trackers.set(run.id, { run, tracker });
  }

  /** The live runs with what each does. */
  followed(): { run: RunRow; tracker: DoingTracker }[] {
    return [...this.trackers.values()];
  }

  private watched(run: RunRow): Watched {
    let found = this.runs.get(run.id);
    if (!found) {
      const now = this.clock.tick();
      found = {
        run,
        lastAction: now,
        busyAt: now,
        lastLine: '',
        alerted: false,
        prompted: false,
        stopped: false,
        seen: new Map(),
      };
      this.runs.set(run.id, found);
    }
    return found;
  }

  /** An action: the quiet stretch, and its alerts, start again. */
  private touch(one: Watched): void {
    one.lastAction = this.clock.tick();
    one.alerted = false;
    one.prompted = false;
  }

  started(run: RunRow, _turn: number, agent: ProcessId, _launcher?: ProcessId): void {
    const one = this.watched(run);
    one.agent = agent;
    one.lastLine = '';
    delete one.cpu;
    this.touch(one);
  }

  line(run: string, line: string): void {
    const one = this.runs.get(run);
    if (!one) return;
    this.touch(one);
    if (line.trim() !== '') one.lastLine = line.trimEnd();
  }

  async turnEnded(run: RunRow, turn: number, refusals: readonly string[]): Promise<void> {
    const one = this.watched(run);
    this.touch(one);
    delete one.agent;
    if (refusals.length === 0) return;
    await this.deps.ledger.recordRunRefusal({ run: run.id, turn, refusals });
    this.deps.log(`run ${short(run.id)} was refused: ${refusals.join('; ')}`);
  }

  async ended(run: RunRow, reason: EndReason, detail: Record<string, unknown>): Promise<void> {
    const one = this.runs.get(run.id);
    this.runs.delete(run.id);
    this.trackers.delete(run.id);
    const { ledger, log } = this.deps;
    if (reason === 'stuck' && (detail.stuck === 'question' || detail.stuck === 'time-limit')) {
      const what = detail.stuck === 'question' ? 'question' : 'time-limit';
      await ledger.recordStuck({
        run: run.id,
        case: what,
        why:
          what === 'question'
            ? `run ${short(run.id)} ended its turn without a report, even when asked again`
            : `run ${short(run.id)} ran past its turn's time limit and was stopped`,
      });
      log(`run ${short(run.id)} is stuck: ${what}`);
    }
    // Leftovers: processes seen under its agent that outlived the run (its tree was ended).
    if (!one || one.seen.size === 0) return;
    const alive = this.deps.isAlive ?? realIsAlive;
    const left: ProcessId[] = [];
    for (const [pid, startedAt] of one.seen) {
      if (await alive({ pid, startedAt }).catch(() => false)) left.push({ pid, startedAt });
    }
    if (left.length === 0) return;
    await ledger.recordLeftovers({ run: run.id, processes: left });
    log(
      `run ${short(run.id)} left ${left.length} process(es) running: ${left.map((p) => p.pid).join(', ')}`,
    );
  }

  /** The run's quiet threshold: its task's, else its person's or process's, else the default. */
  private async threshold(run: RunRow): Promise<number> {
    const settings = this.deps.settings();
    if (run.task !== null) {
      const minutes = (await this.deps.ledger.task(run.task))?.quietMinutes;
      if (minutes) return Math.round(minutes * 60_000);
    }
    const ref = parseAgentRef(run.agent ?? '');
    if (ref) {
      const file = path.join(
        agentDir(this.deps.home, ref.kind, ref.name),
        SETTINGS_FILES[ref.kind],
      );
      try {
        const text = readFileSync(file, 'utf8');
        const minutes =
          ref.kind === 'person'
            ? parsePersonToml(text, file).quiet_minutes
            : parseProcessToml(text, file).quiet_minutes;
        if (minutes) return Math.round(minutes * 60_000);
      } catch {
        // A file that can't be read gives the default.
      }
    }
    return settings.daemon.quietMs;
  }

  /**
   * One look at every live run (each full daemon cycle, never a poke's light pass). The process
   * table is read at most once a minute of awake time (sooner for a short quiet time, never more
   * than once each `cycle_ms`), and what it holds of start times is kept for the liveness checks
   * that follow (P20 phase 2). A run is stopped only on a read made then.
   */
  async check(): Promise<void> {
    const settings = this.deps.settings();
    const now = this.clock.tick();
    const cycle = settings.daemon.cycleMs;
    if (this.readAt !== undefined && now - this.readAt < cycle) return;
    const due = [...this.runs.values()]
      .filter((one) => one.agent && !one.stopped && now - one.lastAction >= settings.daemon.cycleMs)
      .map((one) => ({ one, agent: one.agent! }));
    if (due.length === 0) return;
    let every = TABLE_EVERY_MS;
    for (const { one } of due) {
      // Its first silence is looked at now: what it started is known even when it ends soon after.
      if (one.cpu === undefined) every = 0;
      one.thresholdMs ??= await this.threshold(one.run);
      every = Math.min(every, one.thresholdMs / 10);
    }
    // Half a cycle early is this cycle, not the next one.
    if (this.readAt !== undefined && now - this.readAt < Math.max(cycle, every - cycle / 2)) return;
    const table = await (this.deps.readTable ?? (() => readProcessTable()))();
    this.readAt = now;
    seedStartTimes(
      [...table.values()]
        .filter((row) => row.startedAt > 0)
        .map((row) => [row.pid, row.startedAt] as const),
    );
    const wall = (this.deps.wall ?? Date.now)();
    for (const { one, agent } of due) {
      // Between two turns, or a turn ended meanwhile: nothing to read.
      if (!table.has(agent.pid) || one.agent !== agent) continue;
      // The tool's own process (through a shim) and the work under it, its console's helpers aside.
      const { agent: tool, work: below } = workUnder(table, agent.pid);
      for (const child of below) one.seen.set(child.pid, child.startedAt);
      const cpuMs = table.get(tool)!.cpuMs + below.reduce((sum, child) => sum + child.cpuMs, 0);
      const since = one.cpu ?? { ms: 0, wall: agent.startedAt };
      const share = wall > since.wall ? (cpuMs - since.ms) / (wall - since.wall) : 0;
      one.cpu = { ms: cpuMs, wall };
      if (below.length > 0 || share >= IDLE_SHARE) {
        one.busyAt = now;
        one.alerted = false;
        continue;
      }
      const quietMs = now - Math.max(one.lastAction, one.busyAt);
      one.thresholdMs ??= await this.threshold(one.run);
      const threshold = one.thresholdMs;
      const minutes = (ms: number): string => `${Math.round((ms / 60_000) * 10) / 10} min`;
      if (quietMs >= threshold * settings.daemon.quietStopTimes) {
        one.stopped = true;
        const why = `was quiet for ${minutes(quietMs)}, ${settings.daemon.quietStopTimes} times its threshold of ${minutes(threshold)}, and is stopped`;
        await this.record(one, 'quiet', why, {
          quiet_ms: quietMs,
          threshold_ms: threshold,
          stopped: true,
        });
        this.deps.stop(one.run.id, `run ${short(one.run.id)} ${why}`);
        continue;
      }
      if (quietMs >= threshold && !one.alerted) {
        one.alerted = true;
        const why = `is quiet for ${minutes(quietMs)} (its threshold is ${minutes(threshold)}): no action, no running command, no CPU use; it keeps running`;
        await this.record(one, 'quiet', why, { quiet_ms: quietMs, threshold_ms: threshold });
        continue;
      }
      if (!one.prompted && PROMPT.test(one.lastLine)) {
        one.prompted = true;
        await this.record(
          one,
          'waits-for-input',
          `seems to wait for input: "${one.lastLine.slice(-200)}"`,
          {
            quiet_ms: quietMs,
          },
        );
      }
    }
  }

  private async record(
    one: Watched,
    what: StuckCase,
    why: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.ledger.recordStuck({
      run: one.run.id,
      case: what,
      why: `run ${short(one.run.id)} ${why}`,
      detail,
    });
    this.deps.log(`run ${short(one.run.id)}: ${what}: ${why}`);
  }
}
