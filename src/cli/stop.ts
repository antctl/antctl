// `antctl stop <task>`, `stop --all` and `resume` (FR-11.26, FR-11.27, FR-03.23; ADR-0026; P06
// point 0.21). Anyone may stop, you or any agent: stopping is always safe, and each call is recorded
// with who ran it. `stop <task>` writes a `run.stop` row for its live run, which the daemon ends
// `stopped`, the task going to its assigner; a task that never had a run is dropped at once, and
// another one waiting to start goes to its assigner at once.
// A flow's step goes to no assigner: its flow run holds and asks you where to go on.
// Stopping goes down the whole branch (P38 point 8): every task under it, as recorded (who started
// whom, `assign --part-of` too), stops first, deepest first, then the task, which goes to its
// assigner; the run of the agent that started it is told in a message, unless that run is the one
// stopping it.
// `stop --all` writes a `hold.set` row: the daemon stops every run of a person or process (their
// tasks go back to `queued`) and starts none until `resume` lifts it. A hold you set is lifted only
// by you; an agent's by anyone. Each pokes the daemon, which does the stopping.
import { RefusedError, UsageError } from '../errors.js';
import type { Ledger, TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';
import { resumeAgent } from './pause.js';
import { callingSession } from './session.js';

/** The tasks under `id` as recorded, deepest first; a task is listed once. */
function branchOf(all: readonly TaskRow[], id: string): TaskRow[] {
  const kids = new Map<string, TaskRow[]>();
  for (const task of all) {
    const up = task.startedBy ?? task.parent;
    if (up !== null) kids.set(up, [...(kids.get(up) ?? []), task]);
  }
  const out: TaskRow[] = [];
  const seen = new Set([id]);
  const walk = (at: string): void => {
    for (const kid of kids.get(at) ?? []) {
      if (seen.has(kid.id)) continue;
      seen.add(kid.id);
      walk(kid.id);
      out.push(kid);
    }
  };
  walk(id);
  return out;
}

/**
 * The tasks in their order, but each before those it waits for: dropping one that others wait for
 * would hand those to their assigner before they are stopped.
 */
function waitersFirst(tasks: readonly TaskRow[]): TaskRow[] {
  const left = [...tasks];
  const out: TaskRow[] = [];
  while (left.length > 0) {
    const free = left.findIndex((one) => !left.some((other) => other.waitsFor.includes(one.id)));
    out.push(...left.splice(Math.max(free, 0), 1));
  }
  return out;
}

/** The task states a stop can end: not started, running, or waiting on a question or its parts. */
const STOPPABLE = ['running', 'queued', 'waiting-quota', 'waiting-decision', 'blocked'];

/**
 * Tells the live run of the agent that started `task` that its branch was stopped; never throws.
 * That agent isn't told of its own stop: the message would only cost it a turn.
 */
async function tellParent(ledger: Ledger, task: TaskRow, stopped: number): Promise<void> {
  const up = task.startedBy ?? task.parent;
  if (up === null) return;
  const caller = ledger.verifiedCaller;
  if (caller.kind === 'run' && caller.task === up) return;
  try {
    const live = (await ledger.runs(up)).find((run) => run.state === 'running');
    if (!live) return;
    const under =
      stopped === 0 ? '' : ` and the ${stopped} task${stopped === 1 ? '' : 's'} under it`;
    await ledger.sendToRuns({
      runs: [live.id],
      text: `Task ${shortId(task.id)} (${task.title.split(/\r?\n/)[0]}) was stopped${under}. It is no longer running; decide what to do about it.`,
    });
  } catch {
    // The message is a courtesy: the stop stands without it.
  }
}

async function stop(
  ctx: Context,
  taskText: string | undefined,
  options: { all?: boolean; why?: string },
): Promise<void> {
  if (options.all === true && taskText !== undefined) {
    throw new UsageError('give a task or --all, not both');
  }
  if (options.all !== true && taskText === undefined) {
    throw new UsageError('say what to stop', {
      fix: `\`${COMMAND} stop <task>\`, or \`${COMMAND} stop --all\``,
    });
  }
  const lines = await withLedger(
    ctx,
    async (ledger) => {
      if (options.all === true) {
        const { hold, already } = await ledger.setHold(options.why);
        const running = (await ledger.runningRuns()).filter((run) =>
          ['task', 'process', 'wake'].includes(run.kind),
        ).length;
        return already
          ? [`everything is stopped already (by ${hold.by}); \`${COMMAND} resume\` starts it again`]
          : [
              `stopped everything: ${running} run(s) end stopped and no run starts until \`${COMMAND} resume\``,
            ];
      }
      const id = await resolveId(ledger, 'task', taskText!);
      await callingSession(ctx, ledger);
      return stopBranch(ledger, id, options.why);
    },
    { poke: true },
  );
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

/**
 * Stops the task `id` and every task under it, deepest first, and tells the run that started it:
 * what `antctl stop <task>` does, and what the UI's Stop does. The lines say what happened.
 */
export async function stopBranch(ledger: Ledger, id: string, why?: string): Promise<string[]> {
  // Everything under the task stops first, deepest first, then the task itself.
  const task = await ledger.task(id);
  const branch = branchOf(await ledger.tasks(), id).filter(
    (one) => !isFinalTask(one.state) && STOPPABLE.includes(one.state),
  );
  const partLines: string[] = [];
  const unstopped: string[] = [];
  for (const part of waitersFirst(branch)) {
    // The task is read again: a stop of a task above may have moved it.
    const now = await ledger.task(part.id);
    if (!now || !STOPPABLE.includes(now.state)) continue;
    try {
      const done = await ledger.stopTask(part.id, why);
      partLines.push(
        done.state
          ? `task ${shortId(part.id)} under it is ${done.state}`
          : `task ${shortId(part.id)} under it: its run ${done.runs.map(shortId).join(', ')} ends stopped`,
      );
    } catch (error) {
      // A task that has nothing to stop (e.g. blocked on a time) stays as it is, and is listed.
      if (!(error instanceof RefusedError)) throw error;
      unstopped.push(`couldn't stop ${part.owner ?? 'task'} ${shortId(part.id)}: ${error.message}`);
    }
  }
  // A step of a running flow: the flow holds, and no run is told.
  const entry = task?.flowEntry == null ? undefined : await ledger.flowEntry(task.flowEntry);
  const flow = entry ? await ledger.flowRun(entry.run) : undefined;
  const held =
    entry && flow?.state === 'running'
      ? `flow run ${flow.id} holds at step ${entry.step}; \`${COMMAND} answer ${flow.id} <step>\` goes on`
      : undefined;
  // Dropping a part it waited for may have handed the task to its assigner already.
  const now = await ledger.task(id);
  const moved =
    task !== undefined && STOPPABLE.includes(task.state) && now?.state === 'awaiting-assigner';
  const stopped: Awaited<ReturnType<Ledger['stopTask']>> = moved
    ? { runs: [], state: 'awaiting-assigner' }
    : await ledger.stopTask(id, why);
  if (task && held === undefined) await tellParent(ledger, task, partLines.length);
  const after = held ?? 'the task goes to its assigner';
  if (partLines.length > 0) {
    return [
      ...partLines,
      stopped.state
        ? `task ${shortId(id)} is ${stopped.state}${held === undefined ? '' : `; ${held}`}`
        : `task ${shortId(id)}'s run ${stopped.runs.map(shortId).join(', ')} ends stopped; ${after}`,
      ...unstopped,
    ];
  }
  return [
    stopped.state
      ? `task ${shortId(id)} ${stopped.state === 'dropped' ? "hadn't started" : "wasn't running"}; it is ${stopped.state}${held === undefined ? '' : `; ${held}`}`
      : `task ${shortId(id)}'s run ${stopped.runs.map(shortId).join(', ')} ends stopped; ${after}`,
    ...unstopped,
  ];
}

async function resume(ctx: Context, options: { why?: string }): Promise<void> {
  const lifted = await withLedger(ctx, (ledger) => ledger.liftHold(options.why), { poke: true });
  ctx.io.stdout(
    lifted
      ? `resumed: runs start again (the stop --all by ${lifted.by} is lifted)\n`
      : 'nothing was stopped with stop --all; nothing to resume\n',
  );
}

export const stopCommand: CommandSpec = {
  name: 'stop',
  summary: 'stop a task and every task under it, or everything with --all (any agent or you)',
  needsHome: true,
  configure(command) {
    command
      .argument('[task]', 'the task whose run to stop: its id, or 6 or more of its last characters')
      .option('--all', 'stop every running person and process; nothing starts until resume')
      .option('--why <text>', 'why, recorded with the stop');
  },
  async run(ctx, args, options) {
    await stop(
      ctx,
      typeof args[0] === 'string' ? args[0] : undefined,
      options as { all?: boolean; why?: string },
    );
  },
};

export const resumeCommand: CommandSpec = {
  name: 'resume',
  summary:
    'start things again after stop --all, or let a paused agent run (yours only after your own)',
  needsHome: true,
  configure(command) {
    command
      .argument('[agent]', 'a paused person or process to let run again, e.g. coder')
      .option('--why <text>', 'why, recorded with the resume')
      .addHelpText(
        'after',
        `\nExamples:\n  ${COMMAND} resume              after \`${COMMAND} stop --all\`\n  ${COMMAND} resume coder        after \`${COMMAND} pause coder\``,
      );
  },
  async run(ctx, args, options) {
    const why = (options as { why?: string }).why;
    if (typeof args[0] === 'string') await resumeAgent(ctx, args[0], why);
    else await resume(ctx, options as { why?: string });
  },
};
