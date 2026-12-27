// `antctl handoff <person> --lane <lane>` (FR-09.19, NFR-08; P11 point 0.7): moves a person to
// another lane. By you, the person's creator or the person itself; anyone else is refused (exit 3)
// and recorded. The lane must pass the person's checks (FR-09.18): in lanes.toml, within its
// `allowed_lanes` and `max_effort`, and its adapter turning on every ability the person has. Its
// `default_lane` line in `person.toml` is rewritten (that line only, recorded as the caller), so
// its wake runs use the new lane at once; with `--tasks all` (the default) each of its open tasks
// whose lane is the old default moves too, when the task's assigner's `allowed_lanes` and its
// project's `allowed_vendors` allow it; the others keep their lane and are listed. A running run
// finishes where it is, and the next one starts fresh on the new lane (P06 point 0.22).
import path from 'node:path';
import { editTomlFile } from '../files/toml-edit.js';
import { AppError, RefusedError } from '../errors.js';
import { writeRecorded } from '../history/recorder.js';
import type { Effort } from '../lanes/effort.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import { resolveLane } from '../lanes/resolve.js';
import { flowOfAssigner, type Ledger, type RecordedFile, type TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { checkEffort, checkLane } from '../limits/check.js';
import { heldLimits } from '../limits/check-data.js';
import type { PartsLoader } from '../mods/loader.js';
import { holds } from '../grants/grants.js';
import { effortFor } from './effort.js';
import { abilityProblem, type AgentInfo } from './load.js';
import { agentDir, settingsPath, SETTINGS_FILES } from './files.js';

export const HANDOFF_TASKS = ['all', 'none'] as const;
export type HandoffTasks = (typeof HANDOFF_TASKS)[number];

export interface HandoffDeps {
  ledger: Ledger;
  home: string;
  lanes: LanesFile;
  agents: readonly AgentInfo[];
  loader: PartsLoader;
  /** The effort its runs ask for when neither a task nor the person names one (`[runs] effort`). */
  effort: Effort;
}

export interface HandoffInput {
  person: string;
  lane: string;
  tasks?: HandoffTasks;
}

export interface HandoffResult {
  person: string;
  from: string;
  to: string;
  /** Tasks moved to the new lane, running ones among them. */
  moved: TaskRow[];
  /** Tasks on the old default that kept their lane, with why. */
  kept: { task: TaskRow; why: string }[];
  /** Moved tasks that were running: their run finishes on the old lane. */
  running: TaskRow[];
  recorded: RecordedFile[];
}

/** Refuses the handoff, recorded (exit 3). */
async function refuse(ledger: Ledger, command: string, why: string): Promise<never> {
  await ledger.recordCommandRefusal({ command, why });
  throw new RefusedError(`the handoff is refused: ${why}`);
}

/** Moves `person` to `lane` (FR-09.19). */
export async function handOff(deps: HandoffDeps, input: HandoffInput): Promise<HandoffResult> {
  const { ledger, lanes } = deps;
  const command = `handoff ${input.person} --lane ${input.lane}`;
  const row = await ledger.agent(input.person);
  if (!row || row.kind !== 'person') throw new AppError(`there's no person ${input.person}`);
  if (row.retiredAt !== null) throw new RefusedError(`person ${input.person} is retired`);
  const caller = ledger.callerRef();
  const self = `person:${input.person}`;
  // A process running as the person (its `as` grant) acts as it (FR-01.09), e.g. a caretaker.
  const runsAs =
    caller?.startsWith('process:') === true ? (await holds(ledger, caller)).as?.name : undefined;
  if (caller !== 'you' && caller !== self && caller !== row.creator && runsAs !== input.person) {
    await refuse(
      ledger,
      command,
      `only you, ${input.person}'s creator (${row.creator}), ${input.person} itself or a process running as it can hand it off, not ${caller ?? 'this caller'}`,
    );
  }
  const info = deps.agents.find((one) => one.kind === 'person' && one.name === input.person);
  if (!info?.person) {
    throw new AppError(`person ${input.person}'s ${SETTINGS_FILES.person} doesn't load`, {
      fix: `\`${COMMAND} status ${input.person}\` says why`,
    });
  }
  const from = info.person.default_lane;
  input = { ...input, lane: resolveLane(lanes.lanes, input.lane) };
  const lane = lanes.lanes[input.lane];
  if (!lane) await refuse(ledger, command, `there's no lane ${input.lane} in lanes.toml`);
  // The person's own checks (FR-09.18): its limits and abilities on the new lane.
  const own = await heldLimits(ledger, self);
  const problems: string[] = [];
  const verdicts = [
    checkLane({ lane: input.lane, vendor: lane!.vendor, runBy: lane!.run_by, assignee: own }),
    checkEffort({
      lane: input.lane,
      asked: effortFor(undefined, info, deps.effort),
      offered: lane!.efforts as Effort[] | undefined,
      limits: own,
    }),
  ];
  for (const verdict of verdicts) if (!verdict.allowed) problems.push(verdict.why);
  const parts = await deps.loader.effective('ability');
  for (const ability of info.person.abilities) {
    const problem = abilityProblem(parts, ability, lanes, input.lane);
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) await refuse(ledger, command, problems.join('; '));

  // Its tasks on the old default, each checked for its assigner and project.
  const open = (await ledger.tasks()).filter(
    (task) => task.owner === self && task.lane === from && !isFinalTask(task.state),
  );
  const movable: TaskRow[] = [];
  const kept: HandoffResult['kept'] = [];
  if ((input.tasks ?? 'all') === 'all' && from !== input.lane) {
    for (const task of open) {
      const verdict = checkLane({
        lane: input.lane,
        vendor: lane!.vendor,
        runBy: lane!.run_by,
        assignee: own,
        assigner:
          task.assigner === 'you' || flowOfAssigner(task.assigner) !== undefined
            ? []
            : await heldLimits(ledger, task.assigner),
        ...(task.project ? { project: await heldLimits(ledger, `project:${task.project}`) } : {}),
      });
      if (verdict.allowed) movable.push(task);
      else kept.push({ task, why: verdict.why });
    }
  }

  const file = path.join(agentDir(deps.home, 'person', input.person), SETTINGS_FILES.person);
  const recorded =
    from === input.lane
      ? []
      : await writeRecorded(ledger, deps.home, async () => {
          await editTomlFile(file, [{ path: ['default_lane'], value: input.lane }]);
          return [settingsPath('person', input.person)];
        });
  const ids = new Set(
    await ledger.handOffTasks(
      input.person,
      input.lane,
      movable.map((task) => task.id),
    ),
  );
  const moved: TaskRow[] = [];
  for (const task of movable) if (ids.has(task.id)) moved.push((await ledger.task(task.id))!);
  return {
    person: input.person,
    from,
    to: input.lane,
    moved,
    kept,
    running: movable.filter((task) => ids.has(task.id) && task.state === 'running'),
    recorded,
  };
}
