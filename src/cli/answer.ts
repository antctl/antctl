// `antctl answer <id> "<text>" [--why]` and `antctl answer <id> --up` (P38 point 3, FR-10.19,
// FR-10.23, FR-03.23): answers a request, by whoever it is addressed to (one addressed to you only
// by you; a run is refused, and the refusal recorded): a question an agent asked, a flow's step, a
// held flow run, a lesson's or a sync's proposals. The answer is recorded with who gave it and why,
// and reaches the asker: its task goes on with it, the flow run goes on, or it lands in the asker's
// inbox. `--up` passes the question to the answerer's own parent instead (the session at the top),
// the asker unchanged and the answerer added to the question's chain.
import { daemonAlive } from '../daemon/alive.js';
import { AppError, UsageError } from '../errors.js';
import {
  FLOW_HOLD_PURPOSE,
  FLOW_YOU_PURPOSE,
  LESSON_PROPOSAL,
  type Ledger,
} from '../ledger/ledger.js';
import { mustSee, projectOfRequest, visibleFor } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { MIN_PREFIX, resolveId, shortId } from './ids.js';
import { startHelperFor } from './helper.js';
import { withLedger } from './open.js';
import { callingSession } from './session.js';
import { noteOf } from './text-option.js';

interface Answered {
  daemon: { running: boolean; work: boolean };
  lines: string[];
  json: unknown;
  /** The request, when it holds proposals: answering makes them (`answer-proposals.ts`). */
  proposals?: string;
}

/** True when request `id` holds a sync's or a lesson's proposals. */
async function holdsProposals(ledger: Ledger, id: string): Promise<boolean> {
  const { purpose } = await ledger.requestPurpose(id);
  if (purpose === undefined) return false;
  if (purpose === LESSON_PROPOSAL) return true;
  return purpose === (await import('../sync/proposals.js')).SYNC_PROPOSALS;
}

/** True when an answer to `task`'s request left work for the background helper (P42 point 6). */
async function goesOn(ledger: Ledger, task: string): Promise<boolean> {
  const state = (await ledger.task(task))?.state;
  if (state === 'queued' || state === 'blocked') return true;
  const entry = await ledger.flowEntryOfTask(task);
  const flow = entry ? await ledger.flowRun(entry.run) : undefined;
  return flow !== undefined && flow.state !== 'ended' && flow.state !== 'held';
}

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

export async function answerById(
  ctx: Context,
  idText: string,
  answer: string | undefined,
  options: {
    up: boolean;
    why: string | undefined;
    note: string | undefined;
    /** The command typed, for the refusal that is recorded. */
    as: 'decide' | 'answer';
  },
): Promise<void> {
  // An answer to a flow's `you` step moves its flow run on: the step after it needs its lane.
  (await import('../flows/run.js')).installFlowLaneResolver(ctx.home.dir);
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
    async (ledger): Promise<Answered> => {
      await callingSession(ctx, ledger);
      // A flow run's id answers the `you` step it waits at, as `flow answer` does (P40 point 6).
      if (
        !options.up &&
        (await ledger.idsEndingWith('requests', idText.trim().toLowerCase())).length === 0
      ) {
        const flow = await ledger.flowRun(idText.trim().toLowerCase());
        if (flow) {
          await mustSee(await visibleFor(ledger, ctx.home.dir), flow.project);
          const done = await ledger.answerFlowStep(
            flow.id,
            answer!,
            undefined,
            options.note,
            options.why,
          );
          return {
            // A run that goes on has work for the background helper (P42 point 6).
            daemon: {
              running: (await daemonAlive(ctx.home.dir, ledger)).alive,
              work: done.run.state !== 'ended' && done.run.state !== 'held',
            },
            lines: [
              `answered; flow run ${shortId(done.run.id)} is ${done.run.state}${done.run.why === '' ? '' : ` (${done.run.why})`}`,
            ],
            json: { run: done.run.id, state: done.run.state },
          };
        }
      }
      const id = await questionOf(ctx, ledger, idText);
      await mustSee(
        await visibleFor(ledger, ctx.home.dir),
        await projectOfRequest(ledger, (await ledger.request(id))!),
      );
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
          },
        };
      }
      if (await holdsProposals(ledger, id)) {
        await ledger.mayAnswer(id, options.as);
        return { daemon: { running: true, work: false }, lines: [], json: null, proposals: id };
      }
      const { purpose } = await ledger.requestPurpose(id);
      // A held flow run: the answer is the step to go on at (a script's: go), or end, as
      // `flow answer` takes it. The run's question is withdrawn as it goes on.
      if (purpose === FLOW_HOLD_PURPOSE) {
        const goal = (await ledger.request(id))!.goal;
        const flow = (await ledger.flowRuns({ state: 'held' })).find((one) => one.goal === goal);
        if (flow) {
          await ledger.mayAnswer(id, options.as);
          const done = await ledger.answerFlowStep(
            flow.id,
            answer!,
            undefined,
            options.note,
            options.why,
          );
          const state = done.run.state;
          return {
            daemon: {
              running: (await daemonAlive(ctx.home.dir, ledger)).alive,
              work: state !== 'ended' && state !== 'held',
            },
            lines: [`request ${shortId(id)} is answered; flow run ${shortId(flow.id)} is ${state}`],
            json: {
              request: id,
              state: 'answered',
              answer,
              task: null,
              taskState: null,
              run: flow.id,
              runState: state,
            },
          };
        }
      }
      // A flow's step for you takes one of its answers and hands the note on; an agent that asks, in a
      // flow too, reads both.
      const step = purpose === FLOW_YOU_PURPOSE;
      const whole = step || options.note === undefined ? answer! : `${answer!}\n\n${options.note}`;
      const request = await ledger.answerRequest(
        id,
        whole,
        options.why,
        undefined,
        options.as,
        step ? options.note : undefined,
      );
      const lines = [`request ${shortId(request.id)} is answered`];
      let taskState: string | null = null;
      let work = false;
      if (request.task !== null) {
        const task = await ledger.task(request.task);
        taskState = task?.state ?? null;
        work = await goesOn(ledger, request.task);
        lines.push(
          `task ${shortId(request.task)} is ${task?.state ?? 'gone'}; its next run gets the answer`,
        );
      } else {
        const whose = request.asker === 'you' ? 'your' : `${request.asker}'s`;
        lines.push(`the answer is in ${whose} inbox`);
      }
      return {
        daemon: { running: (await daemonAlive(ctx.home.dir, ledger)).alive, work },
        lines,
        json: {
          request: request.id,
          state: request.state,
          answer: request.answer,
          task: request.task,
          taskState,
        },
      };
    },
    { poke: true },
  );
  if (out.proposals !== undefined) {
    const id = out.proposals;
    const { answerProposals } = await import('./answer-proposals.js');
    await answerProposals(ctx, id, answer!, options);
    const daemon = await withLedger(ctx, async (ledger) => {
      const task = (await ledger.request(id))?.task ?? null;
      return {
        running: (await daemonAlive(ctx.home.dir, ledger)).alive,
        work: task !== null && (await goesOn(ledger, task)),
      };
    });
    await startHelperFor(ctx, daemon);
    return;
  }
  ctx.io.stdout(
    ctx.json ? `${JSON.stringify(out.json)}\n` : out.lines.map((line) => `${line}\n`).join(''),
  );
  await startHelperFor(ctx, out.daemon);
}

export const answerCommand: CommandSpec = {
  name: 'answer',
  summary: 'answer what waits for you, or pass a question up (--up) to who started you',
  needsHome: true,
  configure(command) {
    command
      .argument(
        '<id>',
        "the question's id, that of the task that asks, or a flow run's (6 or more of its last characters)",
      )
      .argument(
        '[answer]',
        "the answer; a held flow run: the step to go on at (a script's: go), or end; a lesson proposal: share, keep or drop; a sync's proposals: all, none or 1,3; leave it out with --up",
      )
      .option('--up', 'pass the question on to the agent that started you (a session at the top)')
      .option('--why <text>', 'why, recorded with the answer')
      .option('--note <text>', "more to say, e.g. what to change: a flow's next step gets it");
  },
  async run(ctx, args, options) {
    await answerById(ctx, String(args[0]), typeof args[1] === 'string' ? args[1] : undefined, {
      up: options.up === true,
      why: typeof options.why === 'string' ? options.why : undefined,
      note: noteOf(options),
      as: 'answer',
    });
  },
};
