// Shared by the P26 and P27 flow tests: a folder with lanes, a flow run started on the ledger as the
// harness, and an entry's run ended by hand the way the runner would end it (report, exit, a stop).
import { coreCaller } from '../src/cli/caller.js';
import type { FlowEntryRow, FlowRunRow, Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import type { Report } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';

export const LANE = 'claude-code/haiku';

/** A report as an agent's `report --answer` hands it in. */
export function answerReport(
  answer: string,
  extra: Partial<Report> & { status?: Report['status'] } = {},
): Report {
  const status =
    extra.status ??
    (answer === 'blocked' ? 'blocked' : answer === 'needs-decision' ? 'needs-decision' : 'done');
  return {
    status,
    summary: `answer: ${answer}`,
    outputs: [],
    unsure: 'none',
    next: 'none',
    answer,
    ...extra,
  };
}

/** A two-step flow: `a` answers pass or fail (fail ends), then `b`. Every step runs on a lane. */
export const TWO_STEPS = `
[[step]]
id = "a"
who = "${LANE}"
answers = ["pass", "fail"]
next = { pass = "b", fail = "end" }

[[step]]
id = "b"
who = "${LANE}"
`;

/** Starts a flow run of `source` as the harness; its first entry. */
export async function startFlow(
  ledger: Ledger,
  source: string,
  options: {
    name?: string;
    input?: string;
    project?: string | null;
    /** What `flow start` records of the folder, for `changes` with no worktree (P42). */
    changesBase?: { commit: string; files: string[] };
  } = {},
): Promise<{ run: FlowRunRow; entry: FlowEntryRow }> {
  const started = await ledger.as(coreCaller()).startFlow({
    flow: options.name ?? 'f',
    source,
    input: options.input ?? 'go',
    project: options.project ?? null,
    ...(options.changesBase === undefined ? {} : { changesBase: options.changesBase }),
  });
  return { run: started.run, entry: started.entry! };
}

/** The entry of `run` that has not been answered yet and is not waiting for you; the latest. */
export async function openEntry(ledger: Ledger, run: string): Promise<FlowEntryRow> {
  const entries = (await ledger.flowEntries(run)).filter((one) => one.answer === null);
  const open = entries.at(-1);
  if (open === undefined) throw new Error('the flow run has no open entry');
  return open;
}

export interface HowItEnds {
  reason: EndReason;
  report?: Report;
  /** For a flow's command run: its exit code. */
  exit?: number;
  tail?: string;
  stop?: 'task' | 'all';
  why?: string;
  /** The kind of run: a `command` run on the cmd lane, else a `task` run of a lane. */
  command?: boolean;
  holder?: { pid: number; startedAt: number };
}

/**
 * Starts a run of the entry's task and ends it as `how` says, as the runner and `startCmd` do: a
 * report stored first, the task's state from `endTask`, then the one `endRun` that writes the
 * answer and moves the flow run on.
 */
export async function endEntry(
  ledger: Ledger,
  entry: FlowEntryRow,
  how: HowItEnds,
): Promise<string> {
  const core = ledger.as(coreCaller());
  const task = (await ledger.task(entry.task))!;
  const run = await core.startRun({
    task: task.id,
    kind: how.command === true ? 'command' : 'task',
    lane: how.command === true ? 'cmd/local' : (task.lane ?? LANE),
    why: 'test',
    effort: 'low',
    agent: 'bare',
    ...(how.holder === undefined ? {} : { holder: how.holder }),
  });
  if (how.report) {
    await recordReport(
      ledger,
      { run: run.id, task: task.id, runKind: 'task', turn: 1, agent: 'bare' },
      how.report,
      'command',
    );
  }
  if (how.exit !== undefined) {
    await core.endRun(run.id, {
      reason: 'finished',
      task: 'awaiting-assigner',
      exit: how.exit,
      ...(how.tail === undefined ? {} : { tail: how.tail }),
      detail: { why: `exit ${how.exit}` },
    });
    return run.id;
  }
  const state = await endTask(core, run, how.reason, {
    report: how.report,
    stop: how.stop,
    interruptionsInARow: 2,
  });
  await core.endRun(run.id, {
    reason: how.reason,
    ...(state === undefined ? {} : { task: state }),
    detail: how.why === undefined ? {} : { why: how.why },
  });
  return run.id;
}

/** The answers of a flow run's entries, in order: [step, answer, source]. */
export async function answersOf(
  ledger: Ledger,
  run: string,
): Promise<[string, string | null, string | null][]> {
  return (await ledger.flowEntries(run)).map((one) => [one.step, one.answer, one.source]);
}
