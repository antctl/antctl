// `antctl goal add "<what>" [--project] [--priority] [--planner]`, `goal <id> priority <p>`,
// `goal <id> cancel [--why]` and `goal <id> done [--why]` (FR-09.01, FR-09.12, FR-09.14, FR-09.22;
// P06 point 0.2). The planner is the creator: a run's agent, or you; a process's goal gets its
// `report_to`; `--planner` names a current person the creator may give work to (its `can_assign`).
// Another's goal's priority is yours only; cancelling is its planner's, its creator's or yours;
// closing it as done is its planner's or yours, once none of its tasks is open.
import path from 'node:path';
import { agentDir, parseProcessToml, REPORT_TO_YOU, SETTINGS_FILES } from '../agents/files.js';
import { parseAgentRef, type CreatorRef } from '../agents/names.js';
import { RefusedError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { plannerRef } from '../goals/plan.js';
import type { GoalRow, Ledger } from '../ledger/ledger.js';
import { PRIORITIES, type Priority } from '../ledger/states.js';
import { checkCanAssign } from '../limits/check.js';
import { heldLimits } from '../limits/check-data.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

interface GoalOptions {
  project?: string;
  priority?: string;
  planner?: string;
  why?: string;
}

function priorityOf(text: string | undefined): Priority | undefined {
  if (text === undefined) return undefined;
  if (!(PRIORITIES as readonly string[]).includes(text)) {
    throw new UsageError(`"${text}" isn't a priority`, { fix: `use ${PRIORITIES.join(', ')}` });
  }
  return text as Priority;
}

/** A process's `report_to` as a planner: you, or the person it names. */
async function reportTo(home: string, name: string): Promise<CreatorRef> {
  const file = path.join(agentDir(home, 'process', name), SETTINGS_FILES.process);
  const to = parseProcessToml(await readTextFile(file), file).report_to;
  return to === undefined || to === REPORT_TO_YOU ? 'you' : `person:${to}`;
}

/** The new goal's planner (P06 point 0.2). */
async function plannerFor(
  ctx: Context,
  ledger: Ledger,
  named: string | undefined,
): Promise<CreatorRef | undefined> {
  const creator = ledger.callerRef();
  if (named === undefined) {
    const process = creator === undefined ? undefined : parseAgentRef(creator);
    return process?.kind === 'process' ? reportTo(ctx.home.dir, process.name) : undefined;
  }
  const planner = await plannerRef(ledger, named);
  if (creator !== undefined && creator !== 'you' && creator !== planner) {
    const verdict = checkCanAssign({
      assigner: await heldLimits(ledger, creator),
      assignee: planner.slice('person:'.length),
    });
    if (!verdict.allowed) {
      await ledger.recordLimitRefusal({
        attempted: `goal add --planner ${named}`,
        key: verdict.key,
        on: verdict.on,
        why: verdict.why,
      });
      throw new RefusedError(verdict.why);
    }
  }
  return planner;
}

function goalLine(goal: GoalRow): string {
  return `goal ${shortId(goal.id)} is ${goal.state} (priority ${goal.priority}, planner ${goal.planner})`;
}

async function add(ctx: Context, text: string | undefined, options: GoalOptions): Promise<void> {
  if (text === undefined || text.trim() === '') {
    throw new UsageError('say what the goal is', { fix: `\`${COMMAND} goal add "<what>"\`` });
  }
  const priority = priorityOf(options.priority);
  const goal = await withLedger(
    ctx,
    async (ledger) => {
      const planner = await plannerFor(ctx, ledger, options.planner);
      return ledger.createGoal({
        text,
        ...(options.project === undefined ? {} : { project: options.project }),
        ...(priority === undefined ? {} : { priority }),
        ...(planner === undefined ? {} : { planner }),
      });
    },
    { poke: true },
  );
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify(goal, null, 2)}\n`
      : `${goal.id}\nadded goal ${shortId(goal.id)}: planner ${goal.planner}, priority ${goal.priority}${goal.project ? `, project ${goal.project}` : ''}\n`,
  );
}

async function change(
  ctx: Context,
  idText: string,
  action: string | undefined,
  value: string | undefined,
  options: GoalOptions,
): Promise<void> {
  let changed: GoalRow | undefined;
  let extra: Record<string, unknown> = {};
  const lines = await withLedger(
    ctx,
    async (ledger) => {
      const id = await resolveId(ledger, 'goal', idText);
      switch (action) {
        case 'priority': {
          const priority = priorityOf(value);
          if (priority === undefined) {
            throw new UsageError('give the priority', { fix: `use ${PRIORITIES.join(', ')}` });
          }
          changed = await ledger.setGoalPriority(id, priority);
          return [goalLine(changed)];
        }
        case 'cancel': {
          const closed = await ledger.closeGoal(id, 'cancelled', options.why);
          changed = closed.goal;
          extra = { cancelled: closed.cancelled, stopping: closed.stopping };
          return [
            goalLine(closed.goal),
            ...(closed.cancelled.length > 0
              ? [
                  `  cancelled ${closed.cancelled.length} open task(s): ${closed.cancelled.map(shortId).join(', ')}`,
                ]
              : []),
            ...(closed.stopping.length > 0
              ? [
                  `  the daemon ends the runs of ${closed.stopping.map(shortId).join(', ')}, which then are cancelled`,
                ]
              : []),
          ];
        }
        case 'done':
          changed = (await ledger.closeGoal(id, 'done', options.why)).goal;
          return [goalLine(changed)];
        default:
          throw new UsageError(`say what to do with goal ${idText}`, {
            fix: `\`${COMMAND} goal ${idText} priority <p>\`, \`… cancel\` or \`… done\``,
          });
      }
    },
    { poke: true },
  );
  // `--json`: the goal as it is now (FR-15.27).
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify({ ...changed, ...extra }, null, 2)}\n`
      : lines.map((line) => `${line}\n`).join(''),
  );
}

export const goalCommand: CommandSpec = {
  name: 'goal',
  // A priority is yours only on a goal someone else created; whose goal isn't known up front.
  yours: (args) => args[1] === 'priority',
  hardToUndo: (args) => args[1] === 'cancel',
  summary: 'add a goal, set its priority, cancel it or close it as done',
  needsHome: true,
  configure(command) {
    command
      .argument('<add-or-id>', "`add`, or a goal's id (6 or more of its last characters)")
      .argument('[what-or-action]', 'with add: the goal; with an id: priority, cancel or done')
      .argument('[priority]', `with priority: ${PRIORITIES.join(', ')}`)
      .option('--project <project>', 'with add: the project its tasks are for')
      .option('--priority <priority>', `with add: ${PRIORITIES.join(', ')} (default normal)`)
      .option(
        '--planner <person>',
        'with add: the person who plans it (default: you, or the agent adding it)',
      )
      .option('--why <text>', 'with cancel or done: why, recorded with it');
  },
  async run(ctx, args, options) {
    const [first, second, third] = args.map((arg) => (arg === undefined ? undefined : String(arg)));
    if (first === 'add') await add(ctx, second, options as GoalOptions);
    else await change(ctx, first!, second, third, options as GoalOptions);
  },
};
