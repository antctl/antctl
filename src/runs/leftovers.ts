// Runs left behind (FR-11.11, FR-11.12, ADR-0020, ADR-0022): a `running` run whose command is gone
// (it crashed, its terminal closed, or a second Ctrl+C didn't wait) is ended `interrupted` at the
// start of the next `check`, `init` or `status`. Its launcher and an agent process it started that
// still run are stopped with everything they started, its token ends, and a test task is given up and its folder
// removed, as the check that started it would have done. A run whose command still runs is left
// alone, also between its turns. A run whose report was stored but which never ended (the command
// went between the two writes) ends `report` with that report, and its task moves as the report
// says instead of being queued again (P20 phase 2); its work is handed in here, as its command would
// have done.
import { existsSync } from 'node:fs';
import { repliesToScript } from '../flows/script/reply.js';
import { RefusedError } from '../errors.js';
import type { Ledger, RunRow } from '../ledger/ledger.js';
import { killTree } from '../proc/kill.js';
import { isAlive, START_TIME_TOLERANCE_MS, type ProcessId } from '../proc/start-time.js';
import { descendantsOf, readProcessTable, type ProcessTable } from '../proc/table.js';
import { removeRunDir } from './folder.js';
import { DEFAULT_SETTINGS, type Settings } from '../settings/settings.js';
import { worktreeDir } from '../worktrees/worktrees.js';
import { BROKEN_WHY, brokeBefore, endTask, type StopKind } from './end.js';
import type { EndReason } from '../ledger/states.js';
import type { ReportStatus } from '../reports/report.js';

export interface LeftoverDeps {
  /** Writes as the harness (`core`). */
  ledger: Ledger;
  home: string;
  /** `[runs] interruptions_in_a_row`; the default when absent. */
  interruptionsInARow?: number;
  /** For the git calls that hand in the work of a run that had reported; the defaults when absent. */
  env?: NodeJS.ProcessEnv;
  settings?: Settings;
  /** How a process's liveness is judged: pid and start time (ADR-0028); for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
  /** Runs left alone: the daemon's own, which it serves itself. */
  except?: (run: RunRow) => boolean;
  /** Told of each process ended with its tree, for the daemon's record (FR-11.12). */
  killed?: (run: RunRow, what: 'launcher' | 'agent', process: ProcessId) => void;
  /**
   * Only this run, which an error broke while its command goes on (P78 R6): it is ended as one left
   * behind, tried once more and then failed.
   */
  broken?: {
    run: string;
    why: string;
    /** A stop asked for, which wins over the error: the run ends stopped. */
    stop?: { reason: EndReason; why: string; stop?: StopKind | undefined } | undefined;
  };
}

/**
 * What a run that had reported hands in (FR-06.21), as at its end: its work as a commit, or why it
 * isn't saved and where it is. Nothing for one that worked in no copy.
 */
async function handIn(
  deps: LeftoverDeps,
  run: string,
  task: string,
): Promise<Record<string, unknown>> {
  const { ledger, home } = deps;
  const row = await ledger.worktreeOf(task);
  const dir = row === undefined ? undefined : worktreeDir(home, row.path);
  if (row === undefined || dir === undefined || !existsSync(dir)) return {};
  try {
    const { handInWork } = await import('./start.js');
    const env = deps.env ?? process.env;
    const settings = deps.settings ?? DEFAULT_SETTINGS;
    return await handInWork(
      { ledger, home, env, settings },
      { row, dir },
      (await ledger.task(task))!,
      run,
    );
  } catch (error) {
    return {
      commit_failed: error instanceof Error ? error.message : String(error),
      saved_in: dir,
    };
  }
}

/** True for a flow's step that should give something and gave nothing. */
async function gaveNothing(ledger: Ledger, task: string): Promise<boolean> {
  const entry = await ledger.flowEntryOfTask(task);
  if (!entry) return false;
  const step = (await ledger.flowSnapshot(entry.run)).steps.find((one) => one.id === entry.step);
  if (!step || (step.gives.length === 0 && !repliesToScript(step))) return false;
  return !(await ledger.flowOutputs(entry.run)).some((one) => one.entry === entry.id);
}

/** Ends every `running` run whose command is gone; returns them as they ended. */
export async function endLeftoverRuns(deps: LeftoverDeps): Promise<RunRow[]> {
  const { ledger } = deps;
  const alive = deps.isAlive ?? isAlive;
  const ended: RunRow[] = [];
  let table: ProcessTable | undefined;
  /**
   * Windows: what `parent`, itself gone, left running. A daemon that dies takes the shell of a check with
   * it (P71), not the program that shell started. A process id in use again is another program's.
   */
  const orphansOf = async (parent: ProcessId): Promise<number[]> => {
    table ??= await readProcessTable().catch((): ProcessTable => new Map());
    if (table.has(parent.pid)) return [];
    return descendantsOf(table, parent.pid)
      .filter((row) => row.startedAt >= parent.startedAt - START_TIME_TOLERANCE_MS)
      .map((row) => row.pid);
  };
  const broken = deps.broken === undefined ? undefined : `${BROKEN_WHY}: ${deps.broken.why}`;
  for (const run of await ledger.runningRuns()) {
    if (deps.except?.(run)) continue;
    if (deps.broken) {
      if (run.id !== deps.broken.run) continue;
    } else if (run.holder && (await alive(run.holder))) continue;
    // Its launcher and its agent, each with everything it started (ADR-0020).
    if (run.launcher && (await alive(run.launcher))) {
      await killTree(run.launcher.pid);
      deps.killed?.(run, 'launcher', run.launcher);
    }
    if (run.process && (await alive(run.process))) {
      await killTree(run.process.pid, { group: process.platform !== 'win32' });
      deps.killed?.(run, 'agent', run.process);
    } else if (run.process && process.platform === 'win32' && deps.isAlive === undefined) {
      const left = await orphansOf(run.process);
      for (const pid of left) await killTree(pid);
      if (left.length > 0) deps.killed?.(run, 'agent', run.process);
    }
    const stop = deps.broken?.stop;
    if (stop) {
      try {
        await ledger.revokeTokens(run.id, `run ended: ${stop.reason}`);
        await ledger.endRun(run.id, {
          reason: stop.reason,
          task: await endTask(ledger, run, stop.reason, {
            stop: stop.stop,
            interruptionsInARow:
              deps.interruptionsInARow ?? DEFAULT_SETTINGS.runs.interruptionsInARow,
          }),
          detail: { why: stop.why },
        });
      } catch (error) {
        if (error instanceof RefusedError) continue;
        throw error;
      }
      ended.push((await ledger.run(run.id)) ?? run);
      continue;
    }
    // A flow's `cmd` step the daemon was running when it went (P26 point 7): queued again only if
    // the step is idempotent; otherwise it's an error of the step (its task goes to its assigner,
    // which the flow reads as the error).
    if (run.kind === 'command' && run.task !== null) {
      const entry = await ledger.flowEntryOfTask(run.task);
      const flowRun = entry ? await ledger.flowRun(entry.run) : undefined;
      const step = flowRun
        ? (await ledger.flowSnapshot(flowRun.id)).steps.find((one) => one.id === entry!.step)
        : undefined;
      const why =
        broken ?? `the background helper running it (pid ${run.holder?.pid ?? '?'}) is gone`;
      const failed = broken !== undefined && (await brokeBefore(ledger, run));
      const again = step?.idempotent === true && !failed;
      try {
        await ledger.revokeTokens(run.id, 'run ended: interrupted');
        await ledger.endRun(run.id, {
          reason: 'interrupted',
          task: failed ? 'failed' : again ? 'queued' : 'awaiting-assigner',
          detail: {
            why: again ? `${why}; the step is idempotent, so it runs again` : why,
            found: 'left behind',
          },
        });
      } catch (error) {
        if (error instanceof RefusedError) continue;
        throw error;
      }
      ended.push((await ledger.run(run.id)) ?? run);
      continue;
    }
    // A report stored before the crash ends the run as it would have ended: the command went
    // between the two writes (P20 phase 2). Only a run with a task has one.
    const stored = run.task === null ? undefined : await ledger.report(run.id);
    const reason = stored ? 'report' : 'interrupted';
    await ledger.revokeTokens(run.id, `run ended: ${reason}`);
    const why =
      broken ??
      (run.holder
        ? `the command running it (pid ${run.holder.pid}) is gone`
        : 'no command running it was recorded');
    // Its check may not have run to its end: a report that says done isn't taken as checked.
    const unchecked =
      stored?.status === 'done' &&
      run.task !== null &&
      (await ledger.checkCommand(run.task)) !== undefined;
    // A report handed in by the command comes before what the step gives: without that it isn't done.
    const lost =
      stored?.status === 'done' &&
      stored.via === 'command' &&
      run.task !== null &&
      (await gaveNothing(ledger, run.task));
    const handed = stored && run.task !== null ? await handIn(deps, run.id, run.task) : {};
    try {
      await ledger.endRun(run.id, {
        reason,
        task: lost
          ? 'awaiting-assigner'
          : await endTask(ledger, run, reason, {
              ...(stored
                ? { report: { status: stored.status as ReportStatus, outputs: stored.outputs } }
                : {}),
              interruptionsInARow:
                deps.interruptionsInARow ?? DEFAULT_SETTINGS.runs.interruptionsInARow,
              broke: broken !== undefined,
              checkFailed: unchecked,
            }),
        detail: {
          ...handed,
          why: lost
            ? `${why}; its report came, but not what it gives`
            : unchecked
              ? `${why}; its report says done, but its check didn't end`
              : why,
          found: 'left behind',
          ...(stored ? { report: 'stored' } : {}),
        },
      });
    } catch (error) {
      // Another command ended it meanwhile.
      if (error instanceof RefusedError) continue;
      throw error;
    }
    if (run.kind === 'check' && run.task !== null) {
      // A test task never moves to another lane: given up, then its folder goes (ADR-0022).
      const state = (await ledger.task(run.task))?.state;
      if (state === 'awaiting-assigner') {
        await ledger.moveTask(run.task, 'failed', `the check gave it up: ${why}`);
      }
      await removeRunDir(deps.home, run.task);
    }
    ended.push((await ledger.run(run.id)) ?? run);
  }
  return ended;
}
