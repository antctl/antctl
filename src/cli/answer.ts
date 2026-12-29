// `antctl answer <id> "<text>" [--why]` and `antctl answer <id> --up` (P38 point 3): answers a
// question an agent asked, by the agent that started it, or by a session for one that
// reached the top. The answer resumes the asker the way `decide` does. `--up` passes the question
// to the answerer's own parent instead (the session at the top), the asker unchanged and the
// answerer added to the question's chain. `decide` stays for the items that wait for you.
import { daemonAlive } from '../daemon/alive.js';
import { AppError, UsageError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import { mustSee, visibleFor } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { MIN_PREFIX, resolveId, shortId } from './ids.js';
import { startHelperFor } from './helper.js';
import { withLedger } from './open.js';
import { callingSession } from './session.js';
import { noteOf } from './text-option.js';

/**
 * The question `text` names: by its own id, or by the id of the task that asked it, which is the
 * one the UI shows, when that task has one open question.
 */
async function questionOf(ctx: Context, ledger: Ledger, text: string): Promise<string> {
  const end = text.trim().toLowerCase();
  if (end.length < MIN_PREFIX || (await ledger.idsEndingWith('requests', end)).length > 0) {
    return resolveId(ledger, 'request', text);
  }
  const [task, ...more] = await ledger.idsEndingWith('tasks', end);
  if (task === undefined || more.length > 0) return resolveId(ledger, 'request', text);
  await mustSee(await visibleFor(ledger, ctx.home.dir), (await ledger.task(task))?.project);
  const open = await ledger.requests({ task, state: 'open' });
  if (open.length === 1) return open[0]!.id;
  if (open.length === 0) {
    throw new AppError(`task ${shortId(task)} asks nothing now`, {
      fix: `\`${COMMAND} inbox\` shows what waits for an answer`,
    });
  }
  throw new UsageError(
    `task ${shortId(task)} asks ${open.length} things: ${open.map((one) => shortId(one.id)).join(', ')}`,
    { fix: 'answer each by its own id' },
  );
}

async function run(
  ctx: Context,
  idText: string,
  answer: string | undefined,
  options: { up: boolean; why: string | undefined; note: string | undefined },
): Promise<void> {
  if (options.up && answer !== undefined) {
    throw new UsageError('--up passes the question on; it takes no answer', {
      fix: `use \`${COMMAND} answer <id> --up\`, or \`${COMMAND} answer <id> "<answer>"\``,
    });
  }
  if (!options.up && (answer === undefined || answer.trim() === '')) {
    throw new UsageError('an answer needs its text', {
      fix: `use \`${COMMAND} answer <id> "<answer>"\`, or --up to pass the question on`,
    });
  }
  const out = await withLedger(
    ctx,
    async (ledger) => {
      await callingSession(ctx, ledger);
      // A flow run's id answers the `you` step it waits at, as `flow answer` does (P40 point 6).
      if (
        !options.up &&
        (await ledger.idsEndingWith('requests', idText.trim().toLowerCase())).length === 0
      ) {
        const flow = await ledger.flowRun(idText.trim().toLowerCase());
        if (flow) {
          await mustSee(await visibleFor(ledger, ctx.home.dir), flow.project);
          const done = await ledger.answerFlowStep(flow.id, answer!, undefined, options.note);
          return {
            // A run that goes on has work for the background helper (P42 point 6).
            daemon: {
              running: (await daemonAlive(ctx.home.dir, ledger)).alive,
              work: done.run.state !== 'ended' && done.run.state !== 'held',
            },
            lines: [
              `answered; flow run ${shortId(done.run.id)} is ${done.run.state}${done.run.why === '' ? '' : ` (${done.run.why})`}`,
            ],
            json: { run: done.run.id, state: done.run.state } as unknown,
          };
        }
      }
      const id = await questionOf(ctx, ledger, idText);
      if (options.up) {
        const passed = await ledger.passRequestUp(id);
        const where =
          passed.toTask === undefined
            ? 'the session at the top'
            : `the agent that started task ${shortId(passed.toTask)}`;
        return {
          daemon: { running: true, work: false },
          lines: [`request ${shortId(id)} went up to ${where}`],
          json: {
            request: id,
            state: passed.request.state,
            to: passed.toTask ?? 'main',
            chain: passed.request.chain,
          } as unknown,
        };
      }
      // A flow's step takes one of its answers and hands the note on; another asker reads both.
      const asked = (await ledger.request(id))?.task;
      const step = asked ? await ledger.flowEntryOfTask(asked) : undefined;
      const whole = step || options.note === undefined ? answer! : `${answer!}\n\n${options.note}`;
      const request = await ledger.answerRequest(
        id,
        whole,
        options.why,
        undefined,
        'answer',
        step ? options.note : undefined,
      );
      const lines = [`request ${shortId(request.id)} is answered`];
      let taskState: string | null = null;
      let goesOn = false;
      if (request.task !== null) {
        const task = await ledger.task(request.task);
        taskState = task?.state ?? null;
        // A queued task, or the flow run this step belongs to going on, needs the helper (P42 point 6).
        const entry = await ledger.flowEntryOfTask(request.task);
        const flow = entry ? await ledger.flowRun(entry.run) : undefined;
        goesOn =
          taskState === 'queued' ||
          taskState === 'blocked' ||
          (flow !== undefined && flow.state !== 'ended' && flow.state !== 'held');
        lines.push(
          `task ${shortId(request.task)} is ${task?.state ?? 'gone'}; its next run gets the answer`,
        );
      }
      return {
        daemon: { running: (await daemonAlive(ctx.home.dir, ledger)).alive, work: goesOn },
        lines,
        json: {
          request: request.id,
          state: request.state,
          answer: request.answer,
          task: request.task,
          taskState,
        } as unknown,
      };
    },
    { poke: true },
  );
  ctx.io.stdout(
    ctx.json ? `${JSON.stringify(out.json)}\n` : out.lines.map((line) => `${line}\n`).join(''),
  );
  await startHelperFor(ctx, out.daemon);
}

export const answerCommand: CommandSpec = {
  name: 'answer',
  summary: 'answer a question an agent asked you, or pass it up (--up) to who started you',
  needsHome: true,
  configure(command) {
    command
      .argument(
        '<id>',
        "the question's id, or that of the task that asks (6 or more of its last characters)",
      )
      .argument('[answer]', 'the answer; leave it out with --up')
      .option('--up', 'pass the question on to the agent that started you (a session at the top)')
      .option('--why <text>', 'why, recorded with the answer')
      .option('--note <text>', "more to say, e.g. what to change: a flow's next step gets it");
  },
  async run(ctx, args, options) {
    // An answer to a flow's `you` step moves its flow run on: the step after it needs its lane.
    (await import('../flows/run.js')).installFlowLaneResolver(ctx.home.dir);
    await run(ctx, String(args[0]), typeof args[1] === 'string' ? args[1] : undefined, {
      up: options.up === true,
      why: typeof options.why === 'string' ? options.why : undefined,
      note: noteOf(options),
    });
  },
};
