// `antctl assign` (FR-09.06–FR-09.08, FR-09.17, FR-09.20, FR-09.30; P06 points 0.4, 0.5 and 0.7):
// a new task of a goal, or part of the caller's own task, or in a one-off goal of its own, for a
// person or a bare lane, with its brief written from the template; or a move of a task that isn't
// running to another owner, lane or effort, by its assigner or you. The assigner is the caller. Everything 0.5 can know now is
// checked at once: an assignment it refuses exits 3 and is recorded, each limit as `limit.refused`.
import { effortFor } from '../agents/effort.js';
import { agentRef, parseAgentRef, type CreatorRef } from '../agents/names.js';
import { writeBrief, type BriefInput } from '../briefs/render.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import type { Effort } from '../lanes/effort.js';
import { resolveLane } from '../lanes/resolve.js';
import {
  flowOfAssigner,
  type GoalRow,
  type Ledger,
  type RunFile,
  type TaskOwner,
  type TaskRow,
} from '../ledger/ledger.js';
import { filesLine } from '../history/project.js';
import { COMMAND } from '../name.js';
import { isFinalTask } from '../ledger/states.js';
import type { Settings } from '../settings/settings.js';
import { repoRoot } from '../runs/guard.js';
import {
  WORKTREE_CHOICES,
  choiceOf,
  handedFrom,
  parseWorktreeChoice,
  type WorktreeChoice,
} from '../worktrees/worktrees.js';
import { assignmentProblems, type AssignmentDeps, type AssignmentProblem } from './assignment.js';
import { handedIn } from '../host-api/handed-in.js';
import { heldLimits } from '../limits/check-data.js';
import { MERGE_EVENTS } from '../ledger/ledger.js';
import {
  authorOf,
  hasSpare,
  pickLane,
  pickRequestFor,
  planFull,
  type PickFacts,
  readPickFacts,
  reviewAuthorOf,
  reviewProblem,
  saidFull,
} from '../lanes/pick.js';
import { isCapped } from '../lanes/caps.js';
import { capVerdict } from '../quota/capped.js';
import { outText, planWait } from '../quota/wait.js';
import type { OwnSetup } from '../own/setting.js';
import { askedOf, fallbackSaid, saidOf, type FallbackValue } from '../lanes/fallback.js';
import { reviewLaneLines, reviewLanes, type ReviewLanes } from '../lanes/review.js';

export interface AssignDeps extends AssignmentDeps {
  settings: Settings;
  /** The lane a named process runs on when none is given: its own, or one of its tier. */
  laneOfProcess?: string | undefined;
}

/** Who gets the task: a person by name (or a process as `process:<name>`), or a bare lane. */
export type Assignee = { person: string } | { bare: true };

export interface NewAssignment {
  to: Assignee;
  /** The goal it's in, or the task it's part of (its goal's). */
  goal?: string;
  partOf?: string;
  /**
   * With neither: a new one-off goal named after the task, in this project (none: outside any),
   * `done` when the task is final (FR-09.30). Made only once every check passed.
   */
  oneOff?: { project: string | null };
  /** Another company's equal models may take over, whatever its agent says (bare `--fallback`). */
  anyVendor?: boolean | undefined;
  /** What takes over from its model, as `--fallback` names it. */
  fallback?: FallbackValue | undefined;
  /** The job's own `paid_use`; only you give it. */
  paidUse?: boolean | undefined;
  /** The job's own `own_setup`; anything that adds to a run is only yours to give. */
  ownSetup?: OwnSetup | undefined;
  /** Required for a bare lane; a person's `default_lane` otherwise. */
  lane?: string | undefined;
  effort?: Effort | undefined;
  kind?: string | undefined;
  brief: BriefInput;
  /** Task ids it waits for (FR-09.04). */
  waitsFor?: readonly string[];
  quietMinutes?: number | undefined;
  /** The minutes it is expected to take. */
  expectMinutes?: number | undefined;
  /** The command antctl runs when its agent says done (`--check`, P71). */
  check?: string | undefined;
  /** A bare lane's abilities and credential names (FR-09.20). */
  abilities?: readonly string[];
  credentials?: readonly string[];
  /** Its worktree (FR-06.01): `fresh`, `own`, `mine` or `on:<task id>`; checked here. */
  worktree?: string | undefined;
  /** The tool's own reviewer looks: at the reviewed task's work, else the folder's changes. */
  review?: 'built-in' | undefined;
  /** The task it reviews (ADR-0015 point 3): its lane is picked from the review's list. */
  reviews?: string | undefined;
  /** The task it fixes: with no worktree named, it works on where that one did. */
  fixes?: string | undefined;
  /** It never starts on a used-up plan: refused when none has room, else it waits. */
  needsRoom?: boolean | undefined;
  /** Gets the review's lane list as `assign` prints it. */
  onReviewLanes?: (lines: string[]) => void;
  /** Its tool level and base (P22), kept on its `task.created` row; `file` comes with `baseFile`. */
  /** A separate session, though its person is on (P57). */
  fresh?: boolean | undefined;
  tools?: string | undefined;
  base?: string | undefined;
  baseFile?: string | undefined;
  /** Gets a note, e.g. why a worktree choice is ignored (DESIGN A3). */
  onNote?: (line: string) => void;
  /** Gets the model that takes over at once from a capped one. */
  onTakeover?: (lane: string) => void;
  why?: string | undefined;
  /**
   * A backlog job (P55, `antctl later`), for a one-off: its goal is `low`. `any`: no model was named,
   * so each start takes the emptiest plan's; `own`: the model it names, or its person's.
   */
  backlog?: 'any' | 'own' | undefined;
  /** The session it is started from, for a call from outside every run (P38 point 2, P46 point 1). */
  session?: string | undefined;
}

/** A worktree choice as checked: the choice, and a note when the task can't have one. */
export interface CheckedWorktree {
  choice: WorktreeChoice;
  /**
   * Why the task works in its folder instead (DESIGN A3 "A folder without version control"): no
   * project, or a project folder without version control. The choice is kept and ignored at the
   * run's start.
   */
  note?: string;
}

/**
 * Checks a worktree choice for a new task (FR-06.01, P08 point 0.8): one of the four; `mine` only
 * for a person or process; `on:<task>` a task of the same project. Those are usage errors (exit
 * 2). A task that can't have a worktree (outside any project, a project folder without version
 * control) is accepted with a note: it works in the folder (DESIGN A3, P16 phase 2). Every other
 * task has one, whatever abilities its owner has (FR-06.20).
 */
export async function checkWorktreeChoice(
  deps: Pick<AssignDeps, 'ledger' | 'agents' | 'loader'>,
  input: {
    choice: string;
    owner: TaskOwner;
    project: string | null;
    abilities?: readonly string[] | undefined;
  },
): Promise<CheckedWorktree> {
  const choice = parseWorktreeChoice(input.choice);
  if (!choice) {
    throw new UsageError(`"${input.choice}" isn't a worktree`, { fix: `use ${WORKTREE_CHOICES}` });
  }
  const bare = input.owner.startsWith('bare:');
  if (choice === 'mine' && bare) {
    throw new UsageError('a bare lane has no worktree of its own', {
      fix: 'use fresh or on:<task>',
    });
  }
  const from = handedFrom(choice);
  if (from !== undefined) {
    const task = await deps.ledger.task(from);
    if (!task || task.project !== input.project) {
      throw new UsageError(`on:${from} names no task of project ${input.project ?? '(none)'}`);
    }
  }
  if (input.project === null) {
    return {
      choice,
      note: 'a task outside any project has no worktree: it works in its own folder',
    };
  }
  const project = (await deps.ledger.projects()).find((one) => one.name === input.project);
  if (!project?.path || repoRoot(project.path) === undefined) {
    return {
      choice,
      note: `project ${input.project}'s folder has no version control, so there's no worktree: the task works in the folder`,
    };
  }
  return { choice };
}

/**
 * Where a job that fixes `task` works: in the folder when `task` never had a copy; in its copy
 * while it isn't merged (made anew when it was removed); else in a new one, of your folder when the
 * merge went there.
 */
export async function fixWorktree(ledger: Ledger, task: string): Promise<string | undefined> {
  const { heldCopies } = await import('../outputs/change.js');
  if ((await heldCopies(ledger, task)).length === 0) return undefined;
  const { mergeStateOf } = await import('../merge/state.js');
  if ((await mergeStateOf(ledger, task)) !== 'merged') return `on:${task}`;
  const merged = (await ledger.history({ type: MERGE_EVENTS.merged }))
    .filter((row) => (row.body as { task?: unknown }).task === task)
    .at(-1);
  return (merged?.body as { route?: unknown } | undefined)?.route === 'folder' ? 'copy' : 'fresh';
}

/** A review's lane, picked from its list (ADR-0015 points 3–4). */
interface ReviewChoice {
  task: TaskRow;
  lane: string;
  sameVendor: boolean;
  list: ReviewLanes;
}

/**
 * The lane of a review of `input.reviews` (ADR-0015 points 3–4, P08 point 0.14): the list built
 * from the reviewer's lanes with the picker's filters, the named lane checked against it (one
 * outside it is refused, exit 3, recorded), else the first offered.
 */
async function chooseReviewLane(
  deps: AssignDeps,
  input: {
    caller: CreatorRef;
    owner: TaskOwner;
    /** The lane named with `--lane`, if any. */
    given: string | undefined;
    project: string | null;
    low: boolean;
    effort: Effort;
    reviews: string;
    fallback?: FallbackValue | undefined;
    abilities?: readonly string[] | undefined;
    paidUse: boolean;
    needsRoom?: boolean | undefined;
    command: string;
  },
): Promise<ReviewChoice> {
  const { ledger } = deps;
  const reviewed = await ledger.task(input.reviews);
  if (!reviewed) throw new AppError(`there's no task ${input.reviews}`);
  const bare = input.owner.startsWith('bare:');
  const info = deps.agents.find((agent) => agent.ref === input.owner);
  const own = bare
    ? (input.abilities ?? [])
    : (info?.person?.abilities ?? info?.process?.abilities ?? []);
  const parts = await deps.loader.effective('ability', input.project ?? undefined);
  const facts = await readPickFacts(ledger, deps.home);
  if (input.given !== undefined && !Object.hasOwn(facts.lanes.lanes, input.given)) {
    throw new UsageError(`there's no model ${input.given}`, {
      fix: `\`${COMMAND} status --lanes\` lists the ones on this machine`,
    });
  }
  const author = await authorOf(ledger, facts.lanes, reviewed);
  const projects = [input.project, reviewed.project].filter(
    (one, at, all): one is string => one !== null && all.indexOf(one) === at,
  );
  const projectLimits = [];
  for (const project of projects) {
    projectLimits.push(...(await heldLimits(ledger, `project:${project}`)));
  }
  // With no person and no model named, the list starts from the model that did the work.
  const did =
    bare && input.given === undefined
      ? ((await ledger.runs(reviewed.id)).at(-1)?.lane ?? reviewed.lane ?? '')
      : undefined;
  const list = reviewLanes(
    facts,
    {
      lane: bare
        ? (input.given ?? '')
        : (info?.person?.default_lane ?? input.given ?? deps.laneOfProcess ?? ''),
      effort: input.effort,
      low: input.low,
      paidUse: input.paidUse,
      ...(input.needsRoom === true ? { needsRoom: true } : {}),
      ...askedOf(
        saidOf(input.fallback) ??
          (await fallbackSaid(
            { ledger, home: deps.home },
            {
              agent: bare ? undefined : input.owner,
              project: input.project,
              everywhere: deps.settings.runs.fallback,
            },
          )),
        facts.lanes,
      ),
      // The list is an offer whoever assigns picks a lane from by name: every vendor's is in it.
      anyVendor: true,
      assignee: await heldLimits(ledger, bare ? 'bare' : input.owner),
      assigner: input.caller === 'you' ? [] : await heldLimits(ledger, input.caller),
      project: projectLimits,
      abilities: own,
      abilityParts: parts,
    },
    author,
    input.given,
    did,
  );
  const id = reviewed.id.slice(-8);
  const lane = input.given ?? list.offered[0];
  if (lane === undefined || !list.offered.includes(lane)) {
    const left = list.left.find((one) => one.lane === lane);
    const why =
      lane === undefined
        ? `no model can review task ${id} now: ${await leftText(facts, list.left)}`
        : `lane ${lane} isn't offered for the review of task ${id}${left ? `: ${left.why}` : ''} (offered: ${list.offered.join(', ') || 'none'})`;
    await ledger.recordCommandRefusal({ command: input.command, why });
    throw new RefusedError(`the assignment is refused: ${why}`);
  }
  return { task: reviewed, lane, sameVendor: list.sameVendor, list };
}

/**
 * Why no model can take a review, short: the plans that are used up by name, then the other reasons,
 * each once with its models.
 */
async function leftText(facts: PickFacts, left: ReviewLanes['left']): Promise<string> {
  if (left.length === 0) return 'there are no models';
  const { planName } = await import('../setup/model-facts.js');
  const poolOf = (lane: string): string | undefined => facts.lanes.lanes[lane]?.pool;
  const isFull = ({ why }: { why: string }): boolean =>
    why === 'its plan is used up' || /^pool \S+ is out of quota$/.test(why);
  const plans = unique(
    left.filter(isFull).flatMap(({ lane }) => {
      const pool = poolOf(lane);
      return pool === undefined ? [] : [planName(pool, facts.lanes)];
    }),
  );
  const others = [
    ...Map.groupBy(
      left.filter((one) => !isFull(one)),
      (one) => one.why,
    ),
  ].map(([why, models]) =>
    models.length > 3
      ? `${models.length} models (${why})`
      : `${models.map((one) => one.lane).join(', ')} (${why})`,
  );
  return [...(plans.length > 0 ? [`used-up plans: ${plans.join(' · ')}`] : []), ...others].join(
    '; ',
  );
}

/** The brief's `Review` part: what's reviewed, where it was written, how to give a verdict. */
async function reviewPart(ledger: Ledger, choice: ReviewChoice, builtIn: boolean): Promise<string> {
  const { task, list } = choice;
  const work = await handedIn(ledger, task.id);
  // Work done in place in a folder without version control: its files, from file history.
  const inPlace = work === undefined ? await changedInPlace(ledger, task.id) : undefined;
  const handed =
    work === undefined
      ? inPlace
        ? `done in place in project ${task.project ?? ''}'s folder, which has no version control: run ${inPlace.run.slice(-8)} changed ${filesLine(inPlace.files)}; review them from \`${COMMAND} history --run ${inPlace.run.slice(-8)}\``
        : 'nothing handed in yet: review its branch or outputs as they are when you start'
      : work.type === 'pr'
        ? `handed in as pull request ${work.url}${work.sha ? ` at commit ${work.sha}` : ''}`
        : `handed in as commit ${work.sha} on branch ${work.branch}`;
  const where = choice.sameVendor
    ? `It was written on ${list.vendors.join(', ')}; no other vendor's lane could take this review, so you review it on another model of the same vendor.`
    : `It was written on ${list.vendors.join(', ') || 'no lane yet'}; you review it on another vendor's model.`;
  // With no commit handed in, the verdict names the task.
  const sha = work?.sha ? '<sha>' : task.id.slice(-8);
  const what = `Review task ${task.id.slice(-8)} (${task.title}), ${handed}. ${where}`;
  const before = await foundBefore(ledger, task.id);
  // A built-in review is told how to answer when it starts.
  if (builtIn) return [what, ...before].join('\n');
  return [
    what,
    ...before,
    'Put findings in your summary, one line each: `- <file>:<line>: <what goes wrong>`.',
    `Give your verdict as an output: \`review ${sha} approve\` or \`review ${sha} changes-requested\`.`,
  ].join('\n');
}

/**
 * For the review of a fix: what the newest review with a verdict found in each job it fixes, the
 * latest round first; and, while it isn't merged, that its copy holds the first job's change too.
 */
async function foundBefore(ledger: Ledger, task: string): Promise<string[]> {
  const { fixedJobs, mergeStateOf } = await import('../merge/state.js');
  const fixed = await fixedJobs(ledger, task);
  if (fixed.length === 0) return [];
  const { verdictOf } = await import('../review/verdict.js');
  const lines: string[] = [];
  const holds =
    (await mergeStateOf(ledger, task)) !== 'merged' &&
    (await choiceOf(ledger, task))?.startsWith('on:') === true;
  if (holds) {
    lines.push(
      `It fixes task ${fixed[0]!.slice(-8)}, and the change holds the change of task ${fixed.at(-1)!.slice(-8)} too.`,
    );
  }
  const found: string[] = [];
  for (const job of fixed) {
    for (const review of await ledger.reviewsOf(job)) {
      const said = await verdictOf(ledger, review);
      if (!said || said.verdict === null) continue;
      for (const { file, line, text } of said.findings) {
        found.push(`- ${file}${line === undefined ? '' : `:${line}`}: ${text}`);
      }
      break;
    }
  }
  if (found.length > 0) {
    lines.push('These were found before: check that they are solved.', ...found);
  }
  return lines;
}

/** The latest run of `task` that changed files in its project's folder in place, with the files. */
async function changedInPlace(
  ledger: Ledger,
  task: string,
): Promise<{ run: string; files: RunFile[] } | undefined> {
  for (const run of [...(await ledger.runs(task))].reverse()) {
    const files = await ledger.runFiles(run.id);
    if (files && files.length > 0) return { run: run.id, files };
  }
  return undefined;
}

const isAgent = (ref: string): boolean => parseAgentRef(ref) !== undefined;

/** The agents in a list once each, in the order first seen. */
function unique(refs: readonly string[]): string[] {
  return [...new Set(refs)];
}

/**
 * The assigners of `task` and its ancestors, from the first agent down (FR-03.10): what
 * `max_depth` counts. You start no chain.
 */
export async function linksOf(ledger: Ledger, task: TaskRow): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (
    let at: TaskRow | undefined = task;
    at && !seen.has(at.id);
    at =
      (at.parent ?? at.startedBy) === null
        ? undefined
        : await ledger.task((at.parent ?? at.startedBy)!)
  ) {
    seen.add(at.id);
    if (isAgent(at.assigner)) out.unshift(at.assigner);
  }
  return out;
}

/** A person by name, as an owner. */
function personOwner(name: string): TaskOwner {
  const ref = parseAgentRef(name);
  return ref ? agentRef(ref.kind, ref.name) : agentRef('person', name);
}

/** The owner and lane of an assignee: a person's `default_lane` unless a lane is given. */
function ownerAndLane(
  deps: AssignDeps,
  to: Assignee,
  given: string | undefined,
  /** A review picks a bare job's lane later, from its list; the owner is named then. */
  picksLane = false,
): { owner: TaskOwner; lane: string } {
  // A short form of a lane's name is the full name from here on (P50).
  const lane = given === undefined ? undefined : resolveLane(deps.lanes.lanes, given);
  if ('bare' in to) {
    if (lane === undefined) {
      if (picksLane) return { owner: 'bare:', lane: '' };
      throw new UsageError('a bare lane needs its lane', { fix: 'give --lane <lane>' });
    }
    return { owner: `bare:${lane}`, lane };
  }
  const owner = personOwner(to.person);
  const name = owner.slice(owner.indexOf(':') + 1);
  const chosen =
    lane ??
    (owner.startsWith('process:')
      ? deps.laneOfProcess
      : deps.agents.find((agent) => agent.name === name)?.person?.default_lane);
  // An unknown person has no lane; the checks refuse it before the lane matters.
  return { owner, lane: chosen ?? '' };
}

/** Records every problem (limits as `limit.refused`, then the command) and refuses (exit 3). */
async function refuse(
  ledger: Ledger,
  command: string,
  problems: readonly AssignmentProblem[],
): Promise<never> {
  for (const problem of problems) {
    if (!problem.limit) continue;
    await ledger.recordLimitRefusal({
      attempted: command,
      key: problem.limit.key,
      on: problem.limit.on,
      why: problem.limit.why,
    });
  }
  const why = problems.map((problem) => problem.why).join('; ');
  await ledger.recordCommandRefusal({ command, why });
  throw new RefusedError(`the assignment is refused: ${why}`);
}

/** A goal that takes a new task: it exists and isn't closed. */
async function existingGoal(ledger: Ledger, id: string): Promise<GoalRow> {
  const goal = await ledger.goal(id);
  if (!goal) throw new AppError(`there's no goal ${id}`);
  if (goal.state === 'done' || goal.state === 'cancelled') {
    throw new RefusedError(`goal ${goal.id} is ${goal.state}; it takes no new task`);
  }
  return goal;
}

/** Gives a new task to a person or a bare lane (FR-09.06); the caller is its assigner. */
export async function assignTask(deps: AssignDeps, input: NewAssignment): Promise<TaskRow> {
  const { ledger } = deps;
  const bare = await bareAssigner(ledger);
  const caller = ledger.callerRef() ?? bare;
  if (caller === undefined) {
    throw new RefusedError('only you, a person, a process or a bare run assigns work');
  }
  const given = [input.goal, input.partOf, input.oneOff].filter((one) => one !== undefined);
  if (given.length !== 1) {
    throw new UsageError('give the goal or the task it is part of', {
      fix: 'use --goal <id> or --part-of <task>, or neither for a one-off goal',
    });
  }
  // A review needs no text of its own: it is named after what it reviews.
  let asked = input.brief;
  if (input.reviews !== undefined && !asked.task?.trim()) {
    const of = await ledger.task(input.reviews);
    if (of) asked = { ...asked, task: `Review task ${of.id.slice(-8)}: ${of.title}` };
  }
  const title = (asked.task ?? '').trim().split(/\r?\n/)[0]!.trim();
  if (input.oneOff && title === '') {
    throw new UsageError('say what the task is', { fix: 'give --task "<what to do>"' });
  }
  let goalId = input.goal;
  let parent: TaskRow | undefined;
  if (input.partOf !== undefined) {
    parent = await ledger.task(input.partOf);
    if (!parent) throw new AppError(`there's no task ${input.partOf}`);
    if (parent.goal === null) throw new RefusedError(`task ${parent.id} is a test task`);
    if (caller !== 'you' && parent.owner !== caller) {
      const why = `task ${parent.id} is ${parent.owner ?? 'no one'}'s; an agent hands on part of its own task only`;
      await ledger.recordCommandRefusal({ command: `assign --part-of ${parent.id}`, why });
      throw new RefusedError(why);
    }
    goalId = parent.goal;
  }
  // A one-off goal is made once the checks pass; until then, what it will be.
  const goal: { id: string; text: string; project: string | null; priority: string } = input.oneOff
    ? {
        id: '',
        text: title,
        project: input.oneOff.project,
        priority: input.backlog ? 'low' : 'normal',
      }
    : await existingGoal(ledger, goalId!);
  const chosen = ownerAndLane(deps, input.to, input.lane, input.reviews !== undefined);
  let { owner } = chosen;
  let lane = chosen.lane;
  const own = bare === undefined && isAgent(caller) ? [caller] : [];
  // What the new task hangs under for its chain and depth: the task it is part of, else the task
  // whose run starts it (P38 point 2), so `max_depth` counts every level of agents.
  const startedTask = ledger.callerTask();
  const up = parent ?? (startedTask === undefined ? undefined : await ledger.task(startedTask));
  const chain = up
    ? unique([
        ...up.chain,
        ...(isAgent(up.assigner) ? [up.assigner] : []),
        ...(up.owner && isAgent(up.owner) ? [up.owner] : []),
        ...own,
      ])
    : own;
  const links = up ? [...(await linksOf(ledger, up)), ...own] : own;
  const effort = effortFor(
    input.effort,
    deps.agents.find((agent) => agent.ref === owner),
    deps.settings.runs.effort,
  );
  const commandOn = (on: string): string =>
    `assign ${'bare' in input.to ? `--bare${on === '' ? '' : ` --lane ${on}`}` : input.to.person}`;
  let command = commandOn(lane);
  // Whether it may go on for money, as its run will be asked.
  const paidUse =
    input.paidUse ??
    (await (
      await import('../quota/paid.js')
    ).paidUseOf(
      { ledger, home: deps.home },
      {
        agent: 'bare' in input.to ? undefined : owner,
        project: goal.project,
        everywhere: deps.settings.runs.paidUse === true,
      },
    ));
  const review =
    input.reviews === undefined
      ? undefined
      : await chooseReviewLane(deps, {
          caller,
          owner,
          given: input.lane,
          project: goal.project,
          low: goal.priority === 'low',
          effort,
          reviews: input.reviews,
          fallback: input.fallback,
          abilities: input.abilities,
          paidUse,
          needsRoom: input.needsRoom,
          command: `${command} --reviews ${input.reviews}`,
        });
  if (review) {
    lane = review.lane;
    if ('bare' in input.to) {
      owner = `bare:${lane}`;
      command = commandOn(lane);
    }
    input.onReviewLanes?.(reviewLaneLines(review.task.id.slice(-8), review.list, lane));
  }
  // Whether the assigner picked the lane: `--lane` or its review choice; a person's own default
  // lane is the assignee's (P44 point 4).
  const lanePicked = 'bare' in input.to || input.lane !== undefined || review !== undefined;
  const problems = await assignmentProblems(deps, {
    assigner: caller,
    chain,
    links,
    owner,
    lane,
    laneByAssigner: lanePicked,
    effort,
    project: goal.project,
    ...(input.abilities ? { abilities: input.abilities } : {}),
    ...(input.credentials ? { credentials: input.credentials } : {}),
  });
  if (problems.length === 0 && lane === '') {
    throw new UsageError(`${owner} has no default lane`, { fix: 'give --lane <lane>' });
  }
  if (problems.length > 0) await refuse(ledger, command, problems);
  // A review's list has left the used-up plans out already.
  if (input.needsRoom === true && !review) {
    const facts = await readPickFacts(ledger, deps.home);
    const full = (name: string): boolean => planFull(facts, name, paidUse);
    const all = Object.entries(facts.lanes.lanes);
    if (full(lane) && all.every(([name]) => full(name))) {
      const plans = unique(all.map(([, one]) => one.pool)).join(', ');
      await refuse(ledger, command, [{ why: `every plan is used up: ${plans}` }]);
    }
    if (full(lane) && input.lane !== undefined) {
      await refuse(ledger, command, [{ why: `lane ${lane}: its plan is used up` }]);
    }
  }
  const choice =
    input.worktree ??
    (input.fixes === undefined ? undefined : await fixWorktree(ledger, input.fixes));
  const checked =
    choice === undefined
      ? undefined
      : await checkWorktreeChoice(deps, {
          choice,
          owner,
          project: goal.project,
          abilities: input.abilities,
        });
  if (checked?.note) input.onNote?.(checked.note);
  const worktree = checked?.choice;
  const briefInput =
    review && asked.review === undefined
      ? { ...asked, review: await reviewPart(ledger, review, input.review !== undefined) }
      : asked;
  const brief = await writeBrief(ledger, deps.home, {
    owner,
    project: goal.project,
    // A part of a job gets only its own task: the goal's text names the whole job (and so the
    // sibling parts), so it is the `Why` only for a task that isn't a part (issue 22).
    goal: parent ? '' : goal.text,
    input: briefInput,
  });
  if (input.oneOff) {
    goal.id = (
      await ledger.createGoal({
        text: title,
        project: input.oneOff.project,
        oneOff: true,
        ...(input.backlog ? { priority: 'low' } : {}),
      })
    ).id;
  }
  const [task] = await ledger.addTasks(
    [
      {
        goal: goal.id,
        ...(input.session === undefined ? {} : { session: input.session }),
        title,
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        owner,
        lane,
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(parent ? { parent: parent.id } : {}),
        chain,
        waitsFor: [...(input.waitsFor ?? [])],
        ...(input.quietMinutes === undefined ? {} : { quietMinutes: input.quietMinutes }),
        ...(input.expectMinutes === undefined ? {} : { expectMinutes: input.expectMinutes }),
        ...(input.check === undefined ? {} : { check: input.check }),
        detail: {
          brief: Object.fromEntries(Object.entries(asked).filter(([, text]) => text !== undefined)),
          ...(input.why === undefined ? {} : { why: input.why }),
          ...(input.anyVendor === true ? { fallback_any_vendor: true } : {}),
          ...(input.fallback === undefined ? {} : { fallback: input.fallback }),
          ...(review && input.lane !== undefined ? { lane_named: true } : {}),
          ...(input.paidUse === undefined ? {} : { paid_use: input.paidUse }),
          ...(input.ownSetup === undefined ? {} : { own_setup: input.ownSetup }),
          ...(input.review === undefined ? {} : { review: input.review }),
          // Whether its assigner picked the lane: when it did, the assigner's `allowed_lanes`
          // hold at dispatch and on fallbacks (P44 point 4).
          lane_picked: lanePicked,
          ...(input.abilities ? { abilities: [...input.abilities] } : {}),
          ...(input.credentials ? { credentials: [...input.credentials] } : {}),
          ...(worktree ? { worktree } : {}),
          ...(input.fresh === true ? { fresh: true } : {}),
          ...(input.backlog === undefined ? {} : { backlog: input.backlog }),
          ...(input.fixes === undefined ? {} : { fixes: input.fixes }),
          ...(input.needsRoom === true ? { needs_room: true } : {}),
          // A built-in review only reads, whatever was asked for.
          ...(input.review !== undefined
            ? { tools: 'read' as const }
            : input.tools === undefined
              ? {}
              : { tools: input.tools }),
          ...(input.base === undefined ? {} : { base: input.base }),
          ...(input.baseFile === undefined ? {} : { base_file: input.baseFile }),
          // The worktree it can't have, with why: it works in the folder (FR-06.17).
          ...(checked?.note ? { worktree_skipped: checked.note } : {}),
          ...(review
            ? { reviews: review.task.id, ...(review.sameVendor ? { same_vendor: true } : {}) }
            : {}),
        },
        brief,
      },
    ],
    bare === undefined ? {} : { assigner: bare },
  );
  // A lane above its tool's cap takes the task, but no run starts on it (FR-08.27).
  if (isCapped(deps.lanes, lane)) {
    const low = goal.priority === 'low';
    const said = await whoTakesOver(deps, task!, { lane, effort, low });
    input.onNote?.(said.note);
    if (said.takes !== undefined) input.onTakeover?.(said.takes);
  }
  return task!;
}

/** Who does a job whose own model is capped, as things stand now; it never fails. */
async function whoTakesOver(
  deps: AssignDeps,
  task: TaskRow,
  job: { lane: string; effort: Effort; low: boolean },
): Promise<{ note: string; takes?: string }> {
  const own = `${job.lane} is capped by you`;
  const lift = `Lift it: \`${COMMAND} lane cap ${deps.lanes.lanes[job.lane]!.tool} all\``;
  try {
    const facts = await readPickFacts(deps.ledger, deps.home);
    const { runs } = deps.settings;
    const request = await pickRequestFor(
      {
        ledger: deps.ledger,
        home: deps.home,
        loader: deps.loader,
        anyVendor: runs.fallbackAnyVendor,
        fallback: runs.fallback,
        paidUse: runs.paidUse,
      },
      task,
      { effort: job.effort, low: job.low },
    );
    const picked = pickLane(facts, request);
    const full = picked.lane !== null && saidFull(facts, facts.lanes.lanes[picked.lane]!.pool);
    if (picked.lane !== null && (!full || request.paidUse === true)) {
      return { note: `${own}, so it goes to ${picked.lane}`, takes: picked.lane };
    }
    const cap = capVerdict(facts, request, picked);
    // The only one left is on a plan that is said to be used up: it is tried, then it waits.
    const back = picked.lane ?? cap?.back[0];
    if (back === undefined) {
      return { note: `${own}, and nothing else can take over: it waits. ${lift}` };
    }
    const wait = planWait(facts, back);
    const state = facts.pools.get(String(wait.pool));
    const noSpare = job.low && !hasSpare(facts, String(wait.pool));
    return { note: `${own}, and ${outText(wait, state, noSpare)}: it waits` };
  } catch {
    return { note: `${own}. ${lift}` };
  }
}

/**
 * The assigner a bare run stands in as (P38 point 2): its own task's assigner, so a bare run may
 * start agents with the rights of whoever gave it its task; `max_depth` still counts the level.
 * Undefined for any other caller.
 */
async function bareAssigner(ledger: Ledger): Promise<CreatorRef | undefined> {
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'run' || caller.agent !== 'bare' || caller.task === null) return undefined;
  const task = await ledger.task(caller.task);
  if (task && (task.assigner === 'you' || parseAgentRef(task.assigner))) {
    return task.assigner as CreatorRef;
  }
  return undefined;
}

export interface Move {
  to: Assignee;
  lane?: string | undefined;
  effort?: Effort | undefined;
  why?: string | undefined;
}

/**
 * Moves a task that isn't running to another person or a bare lane (FR-09.08), by its assigner or
 * you: the checks again for its new owner, lane and effort, and a new brief.
 */
export async function moveTask(deps: AssignDeps, id: string, move: Move): Promise<TaskRow> {
  const { ledger } = deps;
  const task = await ledger.task(id);
  if (!task) throw new AppError(`there's no task ${id}`);
  if (task.goal === null) throw new RefusedError(`task ${id} is a test task`);
  const goal = (await ledger.goal(task.goal))!;
  const chosen = ownerAndLane(
    deps,
    move.to,
    move.lane ?? ('bare' in move.to ? (task.lane ?? undefined) : undefined),
  );
  const owner = chosen.owner;
  // A person's default lane, else the task's own.
  const lane = chosen.lane === '' ? (task.lane ?? '') : chosen.lane;
  // A bare lane, or a lane named with the move, is the assigner's pick; a task kept on its own lane
  // keeps what it was (P44 point 4).
  const lanePicked =
    'bare' in move.to ||
    move.lane !== undefined ||
    (chosen.lane === '' && (await ledger.taskLanePicked(id)));
  const effort = effortFor(
    move.effort ?? task.effort,
    deps.agents.find((agent) => agent.ref === owner),
    deps.settings.runs.effort,
  );
  const brief = (await ledger.taskCreated(id))?.body as { brief?: Record<string, unknown> };
  const by = ledger.callerRef();
  // Only its assigner or you move it, and only while it isn't running or final: the ledger refuses
  // the rest, recorded, before any check.
  if (
    (by !== 'you' && by !== task.assigner) ||
    task.state === 'running' ||
    isFinalTask(task.state)
  ) {
    return ledger.moveTaskTo(id, { owner, lane, effort, lanePicked });
  }
  const problems = await assignmentProblems(deps, {
    assigner: (flowOfAssigner(task.assigner) === undefined ? task.assigner : 'you') as CreatorRef,
    chain: task.chain,
    links: await linksOf(ledger, task),
    owner,
    lane,
    laneByAssigner: lanePicked,
    effort,
    project: task.project,
  });
  // A review keeps away from its author's vendor (or model) when it's moved (ADR-0015).
  const author = await reviewAuthorOf(ledger, deps.home, task);
  const moved = deps.lanes.lanes[lane];
  const reviewWhy = author && moved ? reviewProblem(moved, author) : null;
  if (reviewWhy) problems.push({ why: `lane ${lane} can't take this review: ${reviewWhy}` });
  if (problems.length > 0) await refuse(ledger, `assign --task ${id}`, problems);
  const text = brief?.brief
    ? await writeBrief(ledger, deps.home, {
        owner,
        project: task.project,
        goal: goal.text,
        input: briefInputOf(brief.brief),
      })
    : undefined;
  return ledger.moveTaskTo(
    id,
    { owner, lane, ...(move.effort === undefined ? {} : { effort }), why: move.why, lanePicked },
    text,
  );
}

/** A stored brief's parts as the renderer takes them (a plan entry keeps its own under `parts`). */
function briefInputOf(stored: Record<string, unknown>): BriefInput {
  const out: BriefInput = {};
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value === 'string') out[key] = value;
    else if (key === 'parts' && typeof value === 'object' && value !== null) {
      for (const [name, text] of Object.entries(value)) {
        if (typeof text === 'string') out[name] = text;
      }
    }
  }
  return out;
}
