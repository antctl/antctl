// How a run's end moves its task (ADR-0022's table, FR-09.11; P06 point 0.8): every end reason
// leads somewhere, so no task is left with no way forward. A test task never moves to another
// lane: `done` or its assigner gives it up.
import type { RunKind } from '../cli/caller.js';
import type { Ledger, RunRow, TaskRow } from '../ledger/ledger.js';
import type { EndReason, TaskState } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import type { Report } from '../reports/report.js';
import { BUILT_IN_OUTPUT_TYPES } from '../reports/types.js';

/** How a stopped run was stopped (FR-11.26, FR-11.27). */
export type StopKind = 'task' | 'all';

/**
 * A served run's stop (FR-11.26, FR-11.27, P06 point 0.21), as the reason its signal is aborted
 * with: the run ends with `reason` instead of `interrupted`.
 */
export class RunStop {
  constructor(
    readonly reason: 'stopped' | 'cancelled' | 'stuck',
    readonly why: string,
    readonly stop?: StopKind,
  ) {}
  toString(): string {
    return this.why;
  }
}

/** How the `why` of a run that an error of antctl's own ended begins (P78 R6). */
export const BROKEN_WHY = `stopped by an error in ${COMMAND}`;

/** True when the task's run right before `run` was ended by such an error too. */
export async function brokeBefore(ledger: Ledger, run: RunRow): Promise<boolean> {
  if (run.task === null) return false;
  const before = (await ledger.runs(run.task)).filter((other) => other.id !== run.id).at(-1);
  if (before?.endReason !== 'interrupted') return false;
  return (await ledger.runEnding(before.id))?.why?.startsWith(BROKEN_WHY) === true;
}

/** What decides the task's state after its run ended. */
export interface EndFacts {
  kind: RunKind;
  reason: EndReason;
  report?: Pick<Report, 'status' | 'outputs'> | undefined;
  /** The task's runs right before this one that ended `interrupted`, in a row. */
  interruptedBefore: number;
  /** How many `interrupted` in a row send the task to its assigner (`antctl.toml`, 2). */
  interruptionsInARow: number;
  /** For `stopped`: `antctl stop <task>` or `stop --all`. */
  stop?: StopKind | undefined;
  /** For `waiting`: it waits for its helpers, not for an answer (P57). */
  rests?: boolean | undefined;
  /** For `report`: it says done, and the job's check failed (P71 point 3): its assigner decides. */
  checkFailed?: boolean | undefined;
  /** For `out-of-quota` and `adapter-failure`: the lane picker found a lane the task can use now. */
  laneFound?: boolean;
}

/**
 * True when a report's outputs wait for an outcome (e.g. an open pull request, FR-09.29): an output
 * its type marked so when it was read (P08 point 0.18), or a built-in type that waits.
 */
export function waitsForOutcome(report: Pick<Report, 'outputs'>): boolean {
  return report.outputs.some(
    (output) => output.outcome === true || BUILT_IN_OUTPUT_TYPES.get(output.type)?.outcome === true,
  );
}

/** The task's state after its run ended (ADR-0022); none for a run without a task. */
export function taskAfterEnd(facts: EndFacts): TaskState | undefined {
  const { kind, reason, report } = facts;
  if (kind === 'wake' || kind === 'desk') return undefined;
  if (kind === 'check') {
    return reason === 'report' && report?.status === 'done' ? 'done' : 'awaiting-assigner';
  }
  switch (reason) {
    case 'report':
      switch (report?.status) {
        case 'done':
          if (facts.checkFailed === true) return 'awaiting-assigner';
          return waitsForOutcome(report) ? 'in-review' : 'done';
        case 'blocked':
          return 'blocked';
        case 'needs-decision':
          return 'waiting-decision';
        default:
          return 'awaiting-assigner';
      }
    case 'waiting':
      return facts.rests === true ? 'blocked' : 'waiting-decision';
    case 'out-of-quota':
      return facts.laneFound ? 'queued' : 'waiting-quota';
    case 'adapter-failure':
      return facts.laneFound ? 'queued' : 'awaiting-assigner';
    case 'interrupted':
      return facts.interruptedBefore + 1 >= facts.interruptionsInARow
        ? 'awaiting-assigner'
        : 'queued';
    case 'stopped':
      return facts.stop === 'all' ? 'queued' : 'awaiting-assigner';
    case 'revoked':
      return 'queued';
    case 'cancelled':
      return 'cancelled';
    case 'finished':
    case 'stuck':
    case 'refused':
      return 'awaiting-assigner';
  }
}

/**
 * Finds a lane the task can use now, after `out-of-quota` or `adapter-failure` (FR-13.09–FR-13.11):
 * the lane, or undefined when none is left. `taskLanePicker` (`lanes/pick.ts`) is the real one;
 * without it none is found.
 */
export type LanePicker = (
  task: TaskRow,
  run: RunRow,
  reason: EndReason,
) => Promise<string | undefined>;

export const NO_LANE: LanePicker = () => Promise.resolve(undefined);

export interface EndOptions {
  report?: Pick<Report, 'status' | 'outputs'> | undefined;
  stop?: StopKind | undefined;
  rests?: boolean | undefined;
  checkFailed?: boolean | undefined;
  /** For `interrupted`: an error of antctl's own ended it. Tried once more, then failed. */
  broke?: boolean | undefined;
  /** For `interrupted`: the tool was logged out. The task stays queued, to go on elsewhere or wait. */
  loggedOut?: boolean | undefined;
  interruptionsInARow: number;
  pickLane?: LanePicker;
}

/**
 * The state `run`'s task goes to when the run ends with `reason`, from the ledger: how many of its
 * runs before this one ended `interrupted` in a row, and the lane picker. Undefined for a run
 * without a task.
 */
export async function endTask(
  ledger: Ledger,
  run: RunRow,
  reason: EndReason,
  options: EndOptions,
): Promise<TaskState | undefined> {
  if (run.task === null) return undefined;
  const own = options.broke === true && options.stop === undefined;
  if (reason === 'interrupted' && own && run.kind !== 'check') {
    if (await brokeBefore(ledger, run)) return 'failed';
  }
  let interruptedBefore = 0;
  // No try is counted against the task for a tool that is logged out: its lanes are off now.
  if (reason === 'interrupted' && options.loggedOut === true && run.kind === 'task')
    return 'queued';
  if (reason === 'interrupted') {
    const before = (await ledger.runs(run.task)).filter((other) => other.id !== run.id);
    for (const other of before.reverse()) {
      if (other.endReason !== 'interrupted') break;
      interruptedBefore++;
    }
  }
  let laneFound = false;
  if (reason === 'out-of-quota' || reason === 'adapter-failure') {
    const task = await ledger.task(run.task);
    laneFound =
      task !== undefined && (await (options.pickLane ?? NO_LANE)(task, run, reason)) !== undefined;
  }
  return taskAfterEnd({
    kind: run.kind,
    reason,
    report: options.report,
    interruptedBefore,
    interruptionsInARow: options.interruptionsInARow,
    stop: options.stop,
    rests: options.rests,
    checkFailed: options.checkFailed,
    laneFound,
  });
}
