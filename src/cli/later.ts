// `antctl later "<job>"` (P55): a job for when there is quota to spare. It is an `assign` whose goal is
// `low`; with no model named each start takes the plan with the most room. Alone it lists the backlog
// in order, with why each job waits; `later first <id>` and `later drop <id>` change it.
import { daemonAlive } from '../daemon/alive.js';
import { AppError, UsageError } from '../errors.js';
import { backlogLine, backlogWhy, openBacklog } from '../goals/backlog.js';
import { COMMAND } from '../name.js';
import { assignWith, bareFallback, configureAssign, type AssignOptions } from './assign.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

async function list(ctx: Context): Promise<void> {
  const { jobs, line, running } = await withLedger(ctx, async (ledger) => ({
    jobs: await Promise.all(
      (await openBacklog(ledger)).map(async (task) => ({
        id: task.id,
        shortId: shortId(task.id),
        title: task.title,
        state: task.state,
        model: (await ledger.taskCreated(task.id))?.body as { backlog?: unknown } | undefined,
        lane: task.lane,
        why: await backlogWhy(ledger, task),
      })),
    ),
    line: await backlogLine(ledger),
    running: (await daemonAlive(ctx.home.dir, ledger)).alive,
  }));
  const rows = jobs.map(({ model, lane, ...job }) => ({
    ...job,
    model: model?.backlog === 'any' && job.state !== 'running' ? null : lane,
  }));
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ jobs: rows, summary: line ?? null }, null, 2)}\n`);
    return;
  }
  const out = [
    ...(line === undefined ? [] : [line]),
    ...(rows.length === 0
      ? [`nothing is left for later; \`${COMMAND} later "<job>"\` adds a job`]
      : rows.map(
          (job, at) =>
            `${at + 1}. ${job.shortId}  ${job.title}\n     ${job.model ?? 'any model with room'} · ${job.why}`,
        )),
    ...(running || rows.length === 0
      ? []
      : [`the background helper is off, so nothing starts: \`${COMMAND} daemon --detach\``]),
  ];
  ctx.io.stdout(`${out.join('\n')}\n`);
}

/** `later first <id>` and `later drop <id>`. */
async function change(ctx: Context, what: 'first' | 'drop', given: string): Promise<void> {
  const line = await withLedger(
    ctx,
    async (ledger) => {
      const id = await resolveId(ledger, 'task', given);
      const task = (await openBacklog(ledger)).find((one) => one.id === id);
      if (!task) {
        throw new AppError(`task ${given} isn't in the backlog`, {
          fix: `\`${COMMAND} later\` lists it`,
        });
      }
      if (what === 'first') {
        await ledger.backlogFirst(id);
        return `${shortId(id)} starts first`;
      }
      if (task.state === 'running') {
        throw new AppError(`${shortId(id)} runs now`, {
          fix: `\`${COMMAND} stop ${shortId(id)}\` stops it`,
        });
      }
      await ledger.decideTask(id, 'drop', {});
      return `${shortId(id)} is dropped`;
    },
    { poke: true },
  );
  ctx.io.stdout(`${line}\n`);
}

export const laterCommand: CommandSpec = {
  name: 'later',
  summary: 'leave a job for when there is quota to spare; alone, list what is left',
  needsHome: true,
  configure(command) {
    configureAssign(command);
    command
      .argument('[id]', 'with `first` or `drop`: the job')
      .option('--in-place', "it works in the project's folder itself, not in a copy of its own")
      .addHelpText(
        'after',
        `\nThe backlog:\n  ${COMMAND} later "tidy up the old tests"    adds a job\n  ${COMMAND} later                            lists the jobs, and why each waits\n  ${COMMAND} later first <id>                 this one next\n  ${COMMAND} later drop <id>                  not any more`,
      );
  },
  async run(ctx, args, options) {
    const [first, id] = args.map((one) => (one === undefined ? undefined : String(one)));
    const { person: what, options: given } = await bareFallback(
      ctx,
      first,
      options as unknown as AssignOptions,
    );
    if (id !== undefined) {
      if (what === 'first' || what === 'drop') return change(ctx, what, id);
      throw new UsageError('give the job in one piece, in quotes', {
        fix: `\`${COMMAND} later "<job>"\``,
      });
    }
    if (what === 'first' || what === 'drop') {
      throw new UsageError(`say which job: \`${COMMAND} later ${what} <id>\``);
    }
    const nothing =
      what === undefined &&
      !given.bare &&
      given.task === undefined &&
      given.briefFile === undefined;
    if (nothing) return list(ctx);
    await assignWith(ctx, what, { ...given, later: true });
  },
};
