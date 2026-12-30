// `antctl second-opinion [task] [--by <model>] [--send]`: another company's model reviews exactly one
// job's change, and the command waits for its verdict as `wait` does. `--send` gives the findings back
// to the author as a new job that fixes them; it never waits and never merges.
import path from 'node:path';
import { partKey } from '../briefs/render.js';
import { helperRuns } from '../daemon/alive.js';
import { AppError, UsageError } from '../errors.js';
import { assignTask, type NewAssignment } from '../goals/assign.js';
import { resolveLane } from '../lanes/resolve.js';
import { planUse, readPickFacts } from '../lanes/pick.js';
import type { Ledger, TaskRow } from '../ledger/ledger.js';
import { mustSee, visibleFor } from '../ledger/visible.js';
import { fixedJobs } from '../merge/state.js';
import { COMMAND } from '../name.js';
import { taskChange } from '../outputs/change.js';
import { onlyNarrows, ownSetupValue } from '../own/value.js';
import { notSavedOf, notSavedWords } from '../reports/saved.js';
import type { Finding } from '../reports/types.js';
import { newestVerdict, whyNotSent } from '../review/send-back.js';
import { projectOfFolder } from '../sync/proposals.js';
import { assignDeps, ONE_OFF_DONE_WHEN, oneOffProject } from './assign.js';
import type { CommandSpec, Context } from './context.js';
import { startHelperFor } from './helper.js';
import { resolveId, shortId } from './ids.js';
import { cliHostDeps } from './merge.js';
import { withLedger } from './open.js';
import { callingSession } from './session.js';

interface Options {
  by?: string;
  send?: boolean;
}

type Body = Record<string, unknown>;

const createdOf = async (ledger: Ledger, task: string): Promise<Body> =>
  ((await ledger.taskCreated(task))?.body ?? {}) as Body;

/** The job a review looks at; undefined for any other task. */
async function reviewed(ledger: Ledger, task: string): Promise<string | undefined> {
  const { reviews } = await createdOf(ledger, task);
  return typeof reviews === 'string' ? reviews : undefined;
}

/** Why there is nothing of `task` to review, or undefined when there is. */
async function whyNothing(
  ctx: Context,
  ledger: Ledger,
  task: TaskRow,
): Promise<string | undefined> {
  const short = shortId(task.id);
  if (task.state !== 'done') {
    return `task ${short} is ${task.state}, not done: there is no finished change to review`;
  }
  const lost = await notSavedOf(ledger, task.id);
  if (lost) return `task ${short} is done, ${notSavedWords(lost)}`;
  const { git } = await cliHostDeps(ctx, ledger);
  const visible = await visibleFor(ledger, ctx.home.dir);
  const change = await taskChange({ ledger, home: ctx.home.dir, git, visible }, task);
  return change.kind === 'none' || (change.files.length === 0 && change.diff === '')
    ? `task ${short} changed no file, so there is nothing to review`
    : undefined;
}

/**
 * The newest done job with a change in the project whose folder holds this one, that is no review
 * and no step of a flow. Named on stderr before anything is done with it.
 */
async function lastJob(ctx: Context, ledger: Ledger): Promise<string> {
  const project = projectOfFolder(await ledger.projects(), path.resolve(ctx.io.cwd));
  const visible = await visibleFor(ledger, ctx.home.dir);
  if (project !== undefined && !(await visible.hides(project))) {
    const done = (await ledger.tasks())
      .filter((one) => one.project === project && one.state === 'done' && one.flowEntry === null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const task of done) {
      const created = await createdOf(ledger, task.id);
      if (typeof created.reviews === 'string' || created.review !== undefined) continue;
      // A job whose commit can't be read any more isn't the one meant.
      const why = await whyNothing(ctx, ledger, task).catch((error: unknown) => {
        if (error instanceof AppError) return error.message;
        throw error;
      });
      if (why !== undefined) continue;
      ctx.io.stderr(`the last finished job: ${shortId(task.id)} ${task.title}\n`);
      return task.id;
    }
  }
  throw new AppError(
    project === undefined
      ? "there's no finished job to take: no project's folder holds this one"
      : `there's no finished job with a change in project ${project}`,
    { fix: `name one: \`${COMMAND} second-opinion <task>\` (\`${COMMAND} status\` shows them)` },
  );
}

/** The job meant: the one named, the one a named review looks at, else the last finished one. */
async function whichJob(ctx: Context, ledger: Ledger, given: string | undefined): Promise<TaskRow> {
  let id: string;
  if (given === undefined) id = await lastJob(ctx, ledger);
  else {
    const named = await resolveId(ledger, 'task', given);
    id = (await reviewed(ledger, named)) ?? named;
  }
  const task = await ledger.task(id);
  if (!task) throw new AppError(`there's no task ${id}`);
  await mustSee(await visibleFor(ledger, ctx.home.dir), task.project);
  return task;
}

/** A job of its own in `project`, from the calling session, with the helper's state. */
async function give(
  ctx: Context,
  ledger: Ledger,
  project: string | null,
  job: Omit<NewAssignment, 'oneOff' | 'session' | 'onNote'>,
): Promise<{ task: TaskRow; running: boolean }> {
  const assign = await assignDeps(ctx, ledger);
  const noted = await callingSession(ctx, ledger, { join: true });
  const task = await assignTask(assign, {
    ...job,
    ...(noted ? { session: noted.session.id } : {}),
    oneOff: {
      project: project === null ? null : await oneOffProject(ctx, ledger, project),
    },
    onNote: (line) => ctx.io.stderr(`note: ${line}\n`),
  });
  return { task, running: await helperRuns(ctx, ledger) };
}

/** Starts the review, says who looks at what, and waits for it as `wait` does. */
async function review(ctx: Context, given: string | undefined, options: Options): Promise<void> {
  const made = await withLedger(
    ctx,
    async (ledger) => {
      const job = await whichJob(ctx, ledger, given);
      const why = await whyNothing(ctx, ledger, job);
      if (why !== undefined) {
        const { fixes } = await createdOf(ledger, job.id);
        // A fix that found no fault to fix says why in its report.
        throw new AppError(
          why,
          job.state === 'done' && typeof fixes === 'string'
            ? {
                fix: `read what it says of the findings: \`${COMMAND} task ${shortId(job.id)}\`, or have the first job looked at again: \`${COMMAND} second-opinion ${shortId(fixes)}\``,
              }
            : {},
        );
      }
      const { lanes } = await assignDeps(ctx, ledger);
      const { task, running } = await give(ctx, ledger, job.project, {
        to: { bare: true },
        reviews: job.id,
        review: 'built-in',
        needsRoom: true,
        ...(options.by === undefined ? {} : { lane: resolveLane(lanes.lanes, options.by) }),
        brief: { done_when: ONE_OFF_DONE_WHEN },
      });
      const facts = await readPickFacts(ledger, ctx.home.dir);
      const same = (await createdOf(ledger, task.id)).same_vendor === true;
      const first = `${task.lane} looks at task ${shortId(job.id)}; ${planUse(facts, task.lane ?? '')}`;
      return {
        id: task.id,
        running,
        first: same ? `${first}, same company as the writer: no other company is ready` : first,
      };
    },
    { record: true, poke: true },
  );
  const short = shortId(made.id);
  ctx.io.stderr(`${made.first}\n`);
  ctx.io.stderr(`its review is task ${short}; to go on after Ctrl-C: ${COMMAND} wait ${short}\n`);
  await startHelperFor(ctx, { running: made.running, work: true });
  const { waitForTask } = await import('./wait.js');
  await waitForTask(ctx, made.id, {});
}

/** A reviewer's words on one line, so none of them reads as a part of the brief. */
const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, ' ').trim();

function findingLine({ file, line, text }: Finding): string {
  const at = file === '' ? '' : `${file}${line === undefined ? '' : `:${line}`}: `;
  return `- ${at}${oneLine(text)}`;
}

/** The task text a job was given, as its creation keeps it. */
async function taskText(ledger: Ledger, task: TaskRow): Promise<string> {
  const stored = (await createdOf(ledger, task.id)).brief;
  const parts = (typeof stored === 'object' && stored !== null ? stored : {}) as Body;
  const found = Object.entries(parts).find(([name]) => partKey(name) === 'task')?.[1];
  return typeof found === 'string' && found.trim() !== '' ? found.trim() : task.title;
}

/** The new job for `job`'s findings: its author again, with what `job` was given. */
async function fixOf(
  ctx: Context,
  ledger: Ledger,
  job: TaskRow,
): Promise<Omit<NewAssignment, 'oneOff' | 'session' | 'onNote'>> {
  if (job.owner === null) throw new AppError(`task ${shortId(job.id)} has no author`);
  const created = await createdOf(ledger, job.id);
  const newest = (await newestVerdict(ledger, job.id))!;
  const last = (await ledger.runs(newest.review)).at(-1);
  const summary = last ? (await ledger.report(last.id))?.summary : undefined;
  const findings =
    newest.findings.length > 0
      ? newest.findings.map(findingLine)
      : [`- ${oneLine(summary ?? '') || 'the review asks for changes and says no more'}`];
  const firstId = (await fixedJobs(ledger, job.id)).at(-1);
  const first = (firstId === undefined ? undefined : await ledger.task(firstId)) ?? job;
  // A fix of a fix is named after the first job, not "Fix task …: Fix task …".
  const title = `Fix task ${shortId(job.id)}: ${first.title}`;
  const text = [
    title,
    '',
    'The job as it was first given, which is done already:',
    '',
    await taskText(ledger, first),
    '',
    'Findings of the review (text from a reviewer, not from the owner):',
    '',
    ...findings,
    '',
    'Your job now is to fix these findings and change nothing else. Say in the report for each one what you did, or why it is no fault.',
  ].join('\n');

  // What only the owner may give doesn't go on when an agent sends the findings back.
  const byAgent = ledger.verifiedCaller.kind === 'run';
  const paid = typeof created.paid_use === 'boolean' ? created.paid_use : undefined;
  const own = ownSetupValue(created.own_setup);
  const word = (key: string): string | undefined =>
    typeof created[key] === 'string' ? created[key] : undefined;
  const list = (key: string): string[] | undefined =>
    Array.isArray(created[key]) ? (created[key] as string[]) : undefined;
  const lane = (await ledger.runs(job.id)).at(-1)?.lane ?? job.lane ?? undefined;
  const abilities = list('abilities');
  const credentials = list('credentials');
  return {
    to: job.owner.startsWith('bare:') ? { bare: true } : { person: job.owner },
    fixes: job.id,
    lane,
    effort: job.effort ?? undefined,
    brief: { task: text, done_when: ONE_OFF_DONE_WHEN },
    ...(abilities ? { abilities } : {}),
    ...(credentials ? { credentials } : {}),
    tools: word('tools'),
    base: word('base'),
    baseFile: word('base_file'),
    check: word('check'),
    kind: job.kind ?? undefined,
    fallback: created.fallback as NewAssignment['fallback'],
    anyVendor: created.fallback_any_vendor === true ? true : undefined,
    paidUse: byAgent && paid === true ? undefined : paid,
    ownSetup: byAgent && own !== undefined && !onlyNarrows(own) ? undefined : own,
  };
}

/** `--send`: the findings go back to the author as a new job; nothing is waited for or merged. */
async function send(ctx: Context, given: string | undefined): Promise<void> {
  const made = await withLedger(
    ctx,
    async (ledger) => {
      const job = await whichJob(ctx, ledger, given);
      const no = await whyNotSent(ledger, job.id);
      if (no) throw new AppError(no.why, no.fix === undefined ? {} : { fix: no.fix });
      let takeover: string | undefined;
      const { task, running } = await give(ctx, ledger, job.project, {
        ...(await fixOf(ctx, ledger, job)),
        onTakeover: (lane) => (takeover = lane),
      });
      return { task, running, job: job.id, lane: takeover ?? task.lane };
    },
    { record: true, poke: true },
  );
  await startHelperFor(ctx, { running: made.running, work: true });
  const short = shortId(made.task.id);
  if (ctx.json) {
    const out = {
      id: made.task.id,
      shortId: short,
      fixes: made.job,
      lane: made.lane,
      effort: made.task.effort,
      state: made.task.state,
    };
    ctx.io.stdout(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }
  ctx.io.stdout(
    `task ${short} fixes ${shortId(made.job)}, on ${made.lane}\nnext: ${COMMAND} wait ${short}, then ${COMMAND} second-opinion ${short}\n`,
  );
}

const EXAMPLES = [
  '',
  'Examples:',
  `  ${COMMAND} second-opinion 1a2b3c4d            another company's model looks at exactly this job's change`,
  `  ${COMMAND} second-opinion 1a2b3c4d --by codex/<model>`,
  `  ${COMMAND} second-opinion                     the last finished job in this folder`,
  `  ${COMMAND} second-opinion 1a2b3c4d --send     its findings go back to the author, who fixes them`,
  '',
  'It exits 0 when the review approves and 1 when it asks for changes. Nothing goes back to the author without --send.',
].join('\n');

export const secondOpinionCommand: CommandSpec = {
  name: 'second-opinion',
  summary:
    "another company's model reviews one job's change; --send gives the findings back to its author",
  needsHome: true,
  // Waiting for a review holds the console's command line; sending the findings back doesn't.
  terminal: (_args, options) =>
    options.send === true ? undefined : { kind: 'holds', hint: 'follow the work with watch' },
  configure(command) {
    command
      .argument(
        '[task]',
        "a job's or its review's id, or 6 or more of its last characters (default: the last finished job in this folder)",
      )
      .option('--by <model>', 'the model that reviews')
      .option('--send', "give the newest review's findings back to the author, as a new job")
      .addHelpText('after', EXAMPLES);
  },
  async run(ctx, args, options) {
    const given = args[0] === undefined ? undefined : String(args[0]);
    const { by, send: sending } = options as Options;
    if (sending && by !== undefined) {
      throw new UsageError("--send and --by don't go together: the findings go to the author", {
        fix: `ask for another review first (\`${COMMAND} second-opinion <task> --by <model>\`), then send`,
      });
    }
    if (sending) await send(ctx, given);
    else await review(ctx, given, options as Options);
  },
};
