// `antctl task <id> [retry|accept|fail|drop]` (FR-09.26, ADR-0022; P06 phase 1): the assigner's,
// or your, decision on a task in `awaiting-assigner`, `blocked` or `in-review`; `retry` may change
// the lane and the effort. Anyone else is refused, and the refusal recorded. Without a decision it
// shows the task, with its runs and its `failed` reports per lane (FR-13.02), the worker's report,
// the lane each run actually used, the cost and where the result is (R05 M8, M9; decisions 3, 5
// and 7); `--json` gives the same as one object. It also shows how long the job was expected to take
// and, while its latest run is running, what that run does now and did last.
import { UsageError } from '../errors.js';
import { effortOfTask } from '../agents/effort.js';
import { plainText } from '../files/text.js';
import { isEffort, EFFORTS, type Effort } from '../lanes/effort.js';
import { readLanes, type LanesFile } from '../lanes/lanes-file.js';
import { resolveLane } from '../lanes/resolve.js';
import { reviewStatus, reviewText } from '../lanes/review.js';
import { TASK_CHOICES, type Ledger, type TaskChoice, type TaskRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { quotaWaitText } from '../quota/wait.js';
import { lastText, nowText, readDoing } from '../runs/doing.js';
import { moveUpHints, moveUpLine, moveUpLines } from '../runs/escalation.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { cardLines } from './result-card.js';
import { withReadLedger } from './read-ledger.js';
import { visibleFor } from '../ledger/visible.js';
import { gitEnvOf } from '../worktrees/git.js';
import { resultLines, runLine, stateWords, taskResult, type TaskResult } from './task-result.js';
import { durationText } from '../units.js';

interface TaskOptions {
  lane?: string;
  effort?: string;
  why?: string;
}

/**
 * The items about a task in the decider's inbox that a decision on it clears (FR-12.20,
 * FR-17.30): its reports, notices and alerts, so nothing is left to dismiss; requests and
 * messages stay. An item the decider's own run wrote is left to that run's end, which settles it.
 */
async function itemsToClear(ledger: Ledger, task: string): Promise<string[]> {
  const recipient = ledger.callerRef();
  if (recipient === undefined) return [];
  const caller = ledger.verifiedCaller;
  const ownRun = caller.kind === 'run' ? caller.run : undefined;
  return (await ledger.inbox(recipient))
    .filter((item) => item.task === task && ['report', 'notice', 'alert'].includes(item.kind))
    .filter((item) => ownRun === undefined || item.byRun !== ownRun)
    .map((item) => item.id);
}

/** The task as `antctl task <id> --json` gives it: its result and the rest of what it shows. */
export type TaskView = TaskResult & {
  kind: string | null;
  effort: string | null;
  key: string | null;
  waitsFor: string[];
  blockedOn: TaskRow['blockedOn'];
  createdAt: string;
  updatedAt: string;
  notes: string[];
  /** The minutes `assign --expect` gave it. */
  expectMinutes: number | null;
  /** What its running run does now and did last; null when none is running or it can't be read. */
  doing: { now: string | null; last: string | null } | null;
};

/** What `run` does now and did last, each on one line without control characters. */
async function doingNow(home: string, run: string): Promise<TaskView['doing']> {
  const doing = await readDoing(home, run);
  if (!doing) return null;
  const plain = (text: string | null): string | null =>
    text === null ? null : text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
  return { now: plain(nowText(doing)), last: plain(lastText(doing)) };
}

/** The task's lines for `antctl task <id>`, and its view for `--json`. */
async function describe(
  ctx: Context,
  ledger: Ledger,
  lanes: LanesFile,
  task: TaskRow,
  moveUpAfter: number,
  streak: number,
): Promise<{ lines: string[]; view: TaskView }> {
  const home = ctx.home.dir;
  const result = await taskResult(
    {
      ledger,
      home,
      lanes,
      visible: await visibleFor(ledger, home),
      git: gitEnvOf({ home, env: ctx.io.env, settings: await ctx.settings() }),
      defaultTools: (await ctx.settings()).runs.tools,
    },
    task,
  );
  const notes: string[] = [];
  const lines = [
    ...cardLines(result),
    '',
    `task ${shortId(task.id)}: ${task.title}`,
    `  state: ${stateWords(result)}${task.blockedOn ? ` (waits for ${task.blockedOn.kind === 'helpers' ? 'its helpers' : `${task.blockedOn.kind} ${task.blockedOn.value}`})` : ''}`,
  ];
  if (task.goal) lines.push(`  goal: ${shortId(task.goal)}${task.key ? ` (key ${task.key})` : ''}`);
  if (task.owner) lines.push(`  owner: ${task.owner}`);
  lines.push(`  assigner: ${task.assigner}`);
  if (task.kind) lines.push(`  kind: ${task.kind}`);
  if (result.lane) {
    lines.push(`  model: ${result.lane}${task.effort ? `, effort ${task.effort}` : ''}`);
  }
  if (task.project) lines.push(`  project: ${task.project}`);
  const expectMinutes = await ledger.expectMinutes(task.id);
  if (expectMinutes !== null) lines.push(`  expected: ${durationText(expectMinutes * 60_000)}`);
  // A worktree choice it can't have, taken with a note (FR-06.17): it works in the folder.
  const skipped = ((await ledger.taskCreated(task.id))?.body as { worktree_skipped?: unknown })
    ?.worktree_skipped;
  if (typeof skipped === 'string') {
    notes.push(`own copy of your folder: none, works in the folder itself (${skipped})`);
    lines.push(`  own copy of your folder: none, works in the folder itself (${skipped})`);
  }
  if (task.waitsFor.length > 0) {
    lines.push(`  waits for: ${task.waitsFor.map(shortId).join(', ')}`);
  }
  // What it waits for while it waits for quota: the pool and its reset, or a budget (FR-13.12).
  const quota = await quotaWaitText(ledger, task);
  if (quota) lines.push(`  waits for the plan: ${quota}`);
  const runs = await ledger.runs(task.id);
  for (const [at, run] of runs.entries()) {
    const given = run.credentials.length > 0 ? `, given ${run.credentials.join(', ')}` : '';
    lines.push(`  ${runLine(result.runs[at]!)}${given}`);
    // Which model did it, and why not the job's own.
    const why = run.lane === task.lane ? undefined : await ledger.runWhy(run.id);
    if (why !== undefined) lines.push(`    ${why}`);
  }
  const latest = runs.at(-1);
  const doing = latest?.state === 'running' ? await doingNow(home, latest.id) : null;
  if (doing?.now) lines.push(`  now: ${doing.now}`);
  if (doing?.last) lines.push(`  last: ${doing.last}`);
  const review = await reviewStatus(ledger, task.id);
  if (review) lines.push(`  ${reviewText(review, shortId)}`);
  const failed = await ledger.failedReports(task.id);
  for (const [lane, count] of failed) {
    lines.push(`  failed reports on the model ${lane}: ${count}`);
  }
  const moveUp = await moveUpLines(ledger, task.id, moveUpAfter);
  for (const line of moveUp) lines.push(`  ${line}`);
  notes.push(...moveUp);
  // With the scorecard's effort hints for its kind, so its assigner can pick (P10 point 0.11).
  if (moveUp.length > 0) {
    for (const hint of await moveUpHints(ledger, task.id, streak)) {
      lines.push(`  hint: ${hint}`);
      notes.push(`hint: ${hint}`);
    }
  }
  if (quota) notes.push(`waits for the plan: ${quota}`);
  if (review) notes.push(reviewText(review, shortId));
  lines.push(...resultLines(result));
  return {
    lines,
    view: {
      ...result,
      kind: task.kind,
      effort: task.effort,
      key: task.key,
      waitsFor: task.waitsFor,
      blockedOn: task.blockedOn,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      notes,
      expectMinutes,
      doing,
    },
  };
}

async function run(
  ctx: Context,
  idText: string,
  choiceText: string | undefined,
  options: TaskOptions,
): Promise<void> {
  if (choiceText !== undefined && !(TASK_CHOICES as readonly string[]).includes(choiceText)) {
    throw new UsageError(`"${choiceText}" isn't a decision on a task`, {
      fix: `use one of ${TASK_CHOICES.join(', ')}`,
    });
  }
  if (options.effort !== undefined && !isEffort(options.effort)) {
    throw new UsageError(`"${options.effort}" isn't an effort`, {
      fix: `use one of ${EFFORTS.join(', ')}`,
    });
  }
  if (options.lane !== undefined) {
    const { file } = await readLanes(ctx.home.dir);
    options.lane = resolveLane(file.lanes, options.lane);
    if (!(options.lane in file.lanes)) {
      throw new UsageError(`there's no model ${options.lane} in lanes.toml`, {
        fix: `\`${COMMAND} status\` lists the models`,
      });
    }
  }
  const settings = await ctx.settings();
  const moveUpAfter = settings.runs.failuresToMoveUp;
  const { file: lanes } = await readLanes(ctx.home.dir);
  const act = async (ledger: Ledger): Promise<{ lines: string[]; json: unknown }> => {
    const id = await resolveId(ledger, 'task', idText);
    if (choiceText === undefined) {
      const { lines, view } = await describe(
        ctx,
        ledger,
        lanes,
        (await ledger.task(id))!,
        moveUpAfter,
        settings.scorecard.streak,
      );
      return { lines, json: view };
    }
    const choice = choiceText as TaskChoice;
    // Accepting a task that ended done is a harmless no-op: a good result needs no review step,
    // and an assigner whose rules say "accept every task" is told it counts (issue 18).
    const before = await ledger.task(id);
    if (choice === 'accept' && before?.state === 'done') {
      return {
        lines: [`task ${shortId(id)} is already done; accepted, nothing more to do`],
        json: { task: id, state: 'done', accepted: true, already: true },
      };
    }
    const task = await ledger.decideTask(id, choice, {
      ...(options.lane === undefined ? {} : { lane: options.lane }),
      ...(options.effort === undefined ? {} : { effort: options.effort as Effort }),
      ...(options.why === undefined ? {} : { why: options.why }),
    });
    // Deciding clears the task's items, those it caused too: nothing is left to dismiss.
    const cleared: string[] = [];
    for (const item of await itemsToClear(ledger, task.id)) {
      cleared.push((await ledger.dismissItem(item)).id);
    }
    const where =
      choice === 'retry' && task.lane
        ? ` on ${task.lane}${task.effort ? ` at ${task.effort}` : ''}`
        : '';
    // A retry where it failed already says so and goes ahead: the assigner chooses (FR-13.02).
    const again =
      choice === 'retry' && task.lane
        ? await moveUpLine(
            ledger,
            task.id,
            task.lane,
            await effortOfTask(ctx.home.dir, task, settings.runs.effort),
            moveUpAfter,
          )
        : undefined;
    return {
      lines: [
        `task ${shortId(task.id)} is ${task.state}${where}`,
        ...(again ? [`note: ${again}`] : []),
      ],
      json: {
        id: task.id,
        shortId: shortId(task.id),
        decision: choice,
        state: task.state,
        lane: task.lane,
        effort: task.effort,
        cleared,
        ...(again ? { note: again } : {}),
      },
    };
  };
  // Showing a task only reads (P20 phase 2); a decision changes it, so it takes the full open.
  const out =
    choiceText === undefined
      ? await withReadLedger(ctx, act)
      : await (await import('./open.js')).withLedger(ctx, act, { poke: true });
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify(out.json, null, 2)}\n`
      : out.lines.map((line) => `${plainText(line)}\n`).join(''),
  );
}

export const taskCommand: CommandSpec = {
  name: 'task',
  // Showing a task only reads; a decision changes it.
  reads: (args) => args[1] === undefined,
  readsSpec: { maxArgs: 1 },
  summary: "show a task, or decide on one: retry, accept, fail or drop (its assigner's or yours)",
  needsHome: true,
  configure(command) {
    command
      .argument('<id>', "the task's id, or 6 or more of its last characters")
      .argument('[decision]', TASK_CHOICES.join(' | '))
      .option('--lane <model>', 'with retry: the model of the new run')
      .option('--effort <level>', `with retry: the effort (${EFFORTS.join(', ')})`)
      .option('--why <text>', 'why, recorded with the decision');
  },
  async run(ctx, args, options) {
    await run(
      ctx,
      String(args[0]),
      args[1] === undefined ? undefined : String(args[1]),
      options as TaskOptions,
    );
  },
};
