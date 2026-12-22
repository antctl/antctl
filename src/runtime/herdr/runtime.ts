// The terminal-manager runtime on Herdr (ADR-0019, FR-11.03; P07 points 0.4, 0.5 and 0.7): each run's
// launcher in a live terminal, started through Herdr's API with no parent and no notes: argv of the
// Node and app serving the run (never a PATH lookup), the run's working folder, and an environment
// holding only the one-time handle. The terminal is named after the run's agent and task and
// labelled with this colony, the run, its kind, agent, task, goal and space, plus your extra
// labels. A stop is the launcher's `end`, then the terminal's interrupt and kill; a finished terminal
// stays while its task is open and is removed once it's final (a wake run's when it ends, a test
// task's at once). The turns, status, logs and messages are the native runtime's: they go through
// the launcher's pipe, never through the terminal. A start Herdr leaves unanswered fails with the
// client's `timeout` or `cut-off` as its error, so the run can go natively under `auto`.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseAgentRef } from '../../agents/names.js';
import { isFinalTask } from '../../ledger/states.js';
import type { Ledger, RunRow } from '../../ledger/ledger.js';
import { LAUNCH_HANDLE_ENV, TERMINAL_LABEL, TERMINAL_PREFIX } from '../../name.js';
import { isAlive } from '../../proc/start-time.js';
import { readRunActions, type LoggedAction } from '../../runs/logs.js';
import type { Handover, LaunchRequest, LauncherHost, RunStatus, Runtime } from '../runtime.js';
import type { Launcher, LaunchPlace, StartedLauncher, TurnOptions, TurnResult } from '../native.js';
import { HerdrError, type HerdrClient, type HerdrTerminal } from './client.js';

/** How long a launcher in a terminal may take to connect: its handle's life (P07 point 0.4). */
export const HANDLE_LIFE_MS = 60_000;

/** The longest name Herdr takes. */
const NAME_MAX = 32;

/** The 8 hex of a folder's path that label its terminals, so two folders never touch each other's. */
export function folderLabel(home: string): string {
  const resolved = path.resolve(home);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
}

/** The last 8 characters of an id, as output shows ids (P06 point 0.1). */
const short = (id: string): string => id.slice(-8);

/** Lowercase, and only what Herdr takes in a name: a-z 0-9 - _. */
const nameSafe = (text: string): string => text.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');

/**
 * The run's terminal name (P07 point 0.4): `ac-<agent>-<task8>`, a wake run's
 * `ac-<person>-wake-<goal8>`, a test task's `ac-check-<task8>`, cut to 32 characters.
 */
export function terminalName(run: RunRow, goal: string | null): string {
  const agent =
    run.agent === null
      ? run.kind
      : run.agent === 'bare'
        ? 'bare'
        : (parseAgentRef(run.agent)?.name ?? 'agent');
  const tail =
    run.task !== null ? short(run.task) : `wake-${goal === null ? 'inbox' : short(goal)}`;
  const base = nameSafe(`${TERMINAL_PREFIX}-${run.kind === 'check' ? 'check' : agent}`);
  const end = nameSafe(tail);
  return `${base.slice(0, NAME_MAX - end.length - 1)}-${end}`;
}

/** `name` with `-n` at its end, still within 32 characters. */
function numbered(name: string, n: number): string {
  const suffix = `-${n}`;
  return `${name.slice(0, NAME_MAX - suffix.length)}${suffix}`;
}

/** The run's terminal labels (P07 point 0.4): yours first, so antctl's own win. */
export function terminalLabels(
  run: RunRow,
  request: {
    home: string;
    goal: string | null;
    space?: string | null;
    parent?: string | null;
    session?: string | null;
  },
  extra: readonly string[],
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const pair of extra) {
    const at = pair.indexOf('=');
    if (at > 0) labels[pair.slice(0, at)] = pair.slice(at + 1);
  }
  labels[TERMINAL_LABEL] = folderLabel(request.home);
  labels.run = run.id;
  labels.kind = run.kind;
  const agent = run.agent === null ? undefined : parseAgentRef(run.agent);
  if (run.agent === 'bare') labels.bare = run.lane;
  else if (agent) labels[agent.kind] = agent.name;
  if (run.task !== null) labels.task = short(run.task);
  if (request.goal !== null) labels.goal = short(request.goal);
  // The folder its work belongs to, exactly as stored, for Herdr's sidebar (P35).
  if (request.space) labels.space = request.space;
  // The task that started this one, so Herdr's sidebar can show the tree.
  if (request.parent) labels.parent = short(request.parent);
  // The session at the top of its task's chain, so the sidebar groups runs under it (P47).
  if (request.session) labels.session = request.session;
  return labels;
}

/** A terminal reconciliation ended or removed (FR-11.12), as its record says. */
export interface TerminalCleared {
  address: string;
  name: string | null;
  /** The run its label names, when the ledger knows it. */
  run: string | null;
  /** `killed`: it was live, and was ended and removed; `removed`: it had finished. */
  what: 'killed' | 'removed';
  why: string;
}

export interface HerdrRuntimeOptions {
  /** `[terminal_manager] labels` from the settings file. */
  labels: readonly string[];
  /** The interrupt's wait before the kill, in seconds. */
  interruptSeconds?: number;
}

export class HerdrRuntime implements Runtime {
  readonly name = 'herdr' as const;

  constructor(
    readonly client: HerdrClient,
    private readonly options: HerdrRuntimeOptions,
  ) {}

  /** Starts a terminal, numbering its name while Herdr says it's taken. */
  private async run(
    argv: string[],
    request: LaunchRequest,
    env: Record<string, string>,
  ): Promise<HerdrTerminal> {
    const base = terminalName(request.run, request.goal);
    const labels = terminalLabels(request.run, request, this.options.labels);
    for (let n = 1; ; n++) {
      try {
        return await this.client.run({
          argv,
          cwd: request.cwd,
          env,
          name: n === 1 ? base : numbered(base, n),
          labels,
          noParent: true,
          noNotify: true,
        });
      } catch (error) {
        if (!(error instanceof HerdrError && error.kind === 'name_taken') || n >= 99) throw error;
      }
    }
  }

  /** Ends a terminal's program: the stop key first, which never escalates, then its kill. */
  private async force(address: string): Promise<void> {
    try {
      await this.client.interrupt(address, this.options.interruptSeconds ?? 2);
    } catch (error) {
      if (error instanceof HerdrError && (error.kind === 'finished' || error.kind === 'not_found'))
        return;
    }
    try {
      await this.client.kill(address);
    } catch (error) {
      // Finished: e.g. a repeated kill, whose first one worked.
      if (!(error instanceof HerdrError && ['not_found', 'finished'].includes(error.kind)))
        throw error;
    }
  }

  /** Ends a terminal if it's live, and removes it. */
  private async remove(address: string): Promise<void> {
    try {
      const terminal = await this.client.get(address);
      if (terminal.state === 'live') await this.client.kill(address);
      await this.client.rm(address);
    } catch (error) {
      if (!(error instanceof HerdrError && error.kind === 'not_found')) throw error;
    }
  }

  async start(host: LauncherHost, request: LaunchRequest): Promise<Launcher> {
    let starting: Promise<StartedLauncher> | undefined;
    let unanswered: HerdrError | undefined;
    const open = async (argv: string[], handle: string): Promise<StartedLauncher> => {
      // Only the handle: the turns' environment comes over the pipe, built from scratch.
      const terminal = await this.run(argv, request, { [LAUNCH_HANDLE_ENV]: handle });
      return {
        // A terminal that can't be removed now is left to reconciliation: its handle is dead.
        abandon: () => this.remove(terminal.address).catch(() => undefined),
        force: () => this.force(terminal.address),
        display: true,
        terminal: { address: terminal.address, name: terminal.name },
      };
    };
    const place: LaunchPlace = {
      connectTimeoutMs: HANDLE_LIFE_MS,
      start: ({ pipe, handle, entry }) => {
        starting = open([process.execPath, entry, '--pipe', pipe], handle);
        starting.catch((error: unknown) => {
          if (error instanceof HerdrError && ['timeout', 'cut-off'].includes(error.kind)) {
            unanswered = error;
          }
        });
        return starting;
      },
    };
    let launcher: Launcher;
    try {
      // A start that fails retires the handle, so a terminal that turns up late runs nothing.
      launcher = await host.launch(request.run.id, place);
    } catch (error) {
      throw unanswered ?? error;
    }
    // The launcher may connect before Herdr's answer is here; its place then lacks the terminal.
    // One that never gets an answer still runs, and reconciliation knows its terminal by label.
    const started = await starting?.catch(() => undefined);
    if (started) Object.assign(launcher.place, started);
    return launcher;
  }

  deliver(launcher: Launcher, turn: TurnOptions): Promise<TurnResult> {
    return launcher.turn(turn);
  }

  async status(run: RunRow): Promise<RunStatus> {
    const alive = run.launcher !== null && (await isAlive(run.launcher));
    if (run.terminal === null) return { runtime: this.name, alive };
    let there = false;
    try {
      there = (await this.client.get(run.terminal)).state === 'live';
    } catch (error) {
      if (!(error instanceof HerdrError)) throw error;
    }
    return {
      runtime: this.name,
      alive,
      terminal: { address: run.terminal, name: run.terminalName, there },
    };
  }

  stop(launcher: Launcher): Promise<void> {
    return launcher.end();
  }

  /**
   * Hands the run's terminal over by hand (P07 point 0.8): labelled `taken=yes` first when a tool
   * opens in it, so reconciliation and the removal of finished terminals leave it alone, then the
   * launcher closes its pipe and opens the tool there.
   */
  async takeOver(launcher: Launcher, handover: Handover): Promise<void> {
    const address = launcher.place.terminal?.address;
    if (address !== undefined && handover.command) {
      await this.client.label(address, { taken: 'yes' });
    }
    await launcher.takeOver(handover);
  }

  logs(
    home: string,
    goal: string,
    run: RunRow,
    from = 0,
  ): { actions: LoggedAction[]; next: number } {
    return readRunActions(home, goal, run.id, from);
  }

  /**
   * After a run ended (P07 point 0.7): its terminal goes when its task is final, when it has no
   * task (a wake run) or when it's a test task's; and so do this folder's other finished terminals
   * whose task is final. A terminal taken over by hand is yours and stays.
   */
  async release(ledger: Ledger, run: RunRow, home: string): Promise<void> {
    const task = run.task === null ? undefined : await ledger.task(run.task);
    if (run.terminal !== null && (run.kind === 'check' || !task || isFinalTask(task.state))) {
      if (!(await this.takenOver(run.terminal))) await this.remove(run.terminal);
    }
    await this.tidy(ledger, home);
  }

  /** True when the terminal was taken over by hand (`taken=yes`): it's yours. */
  private async takenOver(address: string): Promise<boolean> {
    try {
      return (await this.client.get(address)).labels.taken === 'yes';
    } catch (error) {
      if (error instanceof HerdrError && error.kind === 'not_found') return false;
      throw error;
    }
  }

  /**
   * This folder's terminals brought in line with the ledger (FR-11.12, P07 point 0.7): a live one
   * that no `running` run accounts for is ended and removed; a finished one goes when its run is
   * among `ended` (ended `interrupted` just now: its task's next run gets a terminal of its own),
   * is a test task's or has no task, or its task is final or unknown. One taken over by hand
   * (`taken=yes`) is yours and stays, and so does a finished one of an open task. Returns what it
   * did, for the record.
   */
  async reconcile(
    ledger: Ledger,
    home: string,
    ended: ReadonlySet<string> = new Set(),
  ): Promise<TerminalCleared[]> {
    const done: TerminalCleared[] = [];
    const terminals = await this.client.list({ [TERMINAL_LABEL]: folderLabel(home) }, true);
    for (const terminal of terminals) {
      if (terminal.labels.taken === 'yes') continue;
      const runId = terminal.labels.run;
      const run = runId === undefined ? undefined : await ledger.run(runId);
      const entry = { address: terminal.address, name: terminal.name, run: run?.id ?? null };
      if (terminal.state === 'live') {
        if (run?.state === 'running') continue;
        await this.remove(terminal.address);
        done.push({
          ...entry,
          what: 'killed',
          why: run
            ? `its run ended ${run.endReason ?? 'without a reason'}`
            : 'no run of this colony accounts for it',
        });
        continue;
      }
      if (run?.state === 'running') continue;
      const task = run?.task ? await ledger.task(run.task) : undefined;
      let why: string | undefined;
      if (!run) why = 'no run of this colony accounts for it';
      else if (ended.has(run.id)) why = `its run ended ${run.endReason ?? 'interrupted'}`;
      else if (run.kind === 'check') why = "it was a test task's";
      else if (!task) why = run.task === null ? 'its run had no task' : 'its task is unknown';
      else if (isFinalTask(task.state)) why = `its task is ${task.state}`;
      if (why === undefined) continue;
      await this.remove(terminal.address);
      done.push({ ...entry, what: 'removed', why });
    }
    return done;
  }

  /** Removes this folder's finished terminals whose task is final, or that have no task. */
  async tidy(ledger: Ledger, home: string): Promise<string[]> {
    const removed: string[] = [];
    const terminals = await this.client.list({ [TERMINAL_LABEL]: folderLabel(home) }, true);
    for (const terminal of terminals) {
      if (terminal.state === 'live' || terminal.labels.taken === 'yes') continue;
      const runId = terminal.labels.run;
      const run = runId === undefined ? undefined : await ledger.run(runId);
      const task = run?.task ? await ledger.task(run.task) : undefined;
      if (run?.kind === 'check' || !task || isFinalTask(task.state)) {
        await this.remove(terminal.address);
        removed.push(terminal.address);
      }
    }
    return removed;
  }
}
