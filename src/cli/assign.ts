// `antctl assign` (FR-09.06–FR-09.08, FR-09.17, FR-09.20, FR-09.30, FR-11.34, FR-15.27; P06
// points 0.4, 0.5 and 0.7):
//   assign <person> --task "…" [--done-when "…"] [brief options]   in a one-off goal of its own
//   assign <person> (--goal <id> | --part-of <task>) --task "…" …   in a goal, or part of a task
//   assign --bare --lane <lane> --task "…" … [--ability <a>] [--credential <c>]
//   assign <reviewer> (--goal | --part-of) … --reviews <task> [--lane]   a review (ADR-0015)
//   assign <person> --task <id> [--lane] [--effort]   moves a task that isn't running
//   assign "<job>"   the first argument names no person and there's no --task: it's the job's text,
//                    a one-off goal on the cheapest allowed lane at low effort (P19 point 3)
// `--task` naming an existing task (by its id or the end of it) moves that task; any other text is
// a new task's. A new task with no `--goal` or `--part-of` gets a one-off goal named after it, in
// the project `--project` names, else the one whose folder holds the current folder (none when no
// project's folder holds it); the goal is done when its task is final. The caller is the assigner;
// refusals exit 3 and are recorded. A process takes a task too, for work of the caller's own: its
// report goes to the caller, and with no `--task` it does its usual job. With no daemon running it says the task waits for one. `--expect <time>` says
// how long the job should take, so its assigner is told when it runs far longer.
import type { OwnSetup } from '../own/value.js';
import type { ModHost } from '../host/client.js';
import { allowedEnvironment } from '../proc/env.js';
import { readLanes } from '../lanes/lanes-file.js';
import { setupPath } from '../files/setup-path.js';
import path from 'node:path';
import { loadAgents } from '../agents/load.js';
import { assignmentProblems } from '../goals/assignment.js';
import { briefFileInput, partKey, type BriefInput } from '../briefs/render.js';
import { TOOL_LEVELS, type Base, BUILT_IN } from '../adapters/contract.js';
import { AppError, UsageError } from '../errors.js';
import {
  BASE_CHOICES,
  baseFileText,
  toolLevelOf,
  toolsRun,
  trimNotes,
  trimOf,
  wantedOf,
  type Asked,
} from '../runs/slim.js';
import { readTextFile } from '../files/text.js';
import { assignTask, moveTask, type AssignDeps, type Assignee } from '../goals/assign.js';
import { EFFORTS, isEffort, type Effort } from '../lanes/effort.js';
import { effortOfTask } from '../agents/effort.js';
import { similarJobsLine } from '../scorecard/similar-jobs.js';
import type { GoalRow, Ledger, TaskRow } from '../ledger/ledger.js';
import { COMMAND, NO_AUTO_DAEMON_ENV, PRODUCT_NAME } from '../name.js';
import { hasVersionControl, projectFolder } from '../history/project.js';
import { parseAgentRef } from '../agents/names.js';
import { firstJobLines, toolsRunInWords } from '../agents/reach.js';
import { helperRuns } from '../daemon/alive.js';
import { daemonStartedLine } from '../daemon/idle.js';
import { isCapped } from '../lanes/caps.js';
import { resolveLane } from '../lanes/resolve.js';
import type { Command } from 'commander';
import { emptiestOrder, readPickFacts } from '../lanes/pick.js';
import { runDirs } from '../runs/folder.js';
import { taskHints } from '../scorecard/scorecard.js';
import { projectName } from '../agents/create.js';
import { addProject } from '../agents/project.js';
import { nestDir } from '../home/home.js';
import { projectOfFolder } from '../sync/proposals.js';
import { WORKTREE_CHOICES, choiceOf, worktreeDir } from '../worktrees/worktrees.js';
import { loadEnv } from './agents-status.js';
import { callingSession } from './session.js';
import { stoppedText } from '../ui/ago.js';
import { openUiNow, uiToOpen, type UiOpen } from '../ui/auto-open.js';
import type { KeptRow } from '../ledger/ledger.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { pokeDaemon, withLedger } from './open.js';
import { folderWithin } from '../files/folders.js';

export interface AssignOptions {
  /** `antctl later` (P55): it waits for spare quota, and `inPlace` keeps it in the project's folder. */
  later?: boolean;
  inPlace?: boolean;
  bare?: boolean;
  goal?: string;
  partOf?: string;
  project?: string;
  task?: string;
  doneWhen?: string;
  inputs?: string;
  outputs?: string;
  part: string[];
  briefFile?: string;
  why?: string;
  lane?: string;
  effort?: string;
  kind?: string;
  waitsFor: string[];
  quietMinutes?: string;
  expect?: string;
  check?: string;
  ability: string[];
  credential: string[];
  worktree?: string;
  fresh?: boolean;
  stay?: boolean;
  reviews?: string;
  review?: string;
  /** `true` for a bare `--fallback`: another company's models may take over. */
  fallback?: boolean | string[];
  paidUse?: boolean;
  ownSetup?: string[];
  tools?: string;
  base?: string;
}

/**
 * `--tools` and `--base` (P22) as the task keeps them: a level, and `slim`, `full` or a file. A file
 * is resolved from the current folder to an absolute path and checked readable now, since the
 * daemon runs elsewhere.
 */
function toolsAndBase(ctx: Context, options: AssignOptions): Asked {
  const asked: Asked = {};
  if (options.tools !== undefined) asked.tools = toolLevelOf(options.tools);
  if (options.base !== undefined) {
    if ((BASE_CHOICES as readonly string[]).includes(options.base)) {
      asked.base = options.base as Base;
    } else {
      const file = setupPath(ctx, options.base, `${COMMAND} assign --base`);
      const text = baseFileText(file);
      if (typeof text !== 'string') {
        throw new UsageError(
          `--base "${options.base}" is neither ${BASE_CHOICES.join(' nor ')} nor a file`,
          {
            fix: `use ${BASE_CHOICES.join(', ')} or the path of a readable text file (${text.problem})`,
          },
        );
      }
      asked.base = 'file';
      asked.baseFile = file;
    }
  }
  return asked;
}

/**
 * Lines for a lane whose tool can't do what the task asked (P22): a warning, never a refusal. The
 * `run.started` row's `honoured` is the record, since the daemon may pick another lane. `canDo` is
 * the level worded as it runs on that lane, with what was asked when the tool can't keep to it (P50).
 */
async function trimWarnings(
  host: ModHost,
  assign: AssignDeps,
  task: TaskRow,
  asked: Asked,
): Promise<{ notes: string[]; canDo: string }> {
  const person = assign.agents.find((one) => one.ref === task.owner)?.person?.tools;
  const wanted = wantedOf(asked, person, assign.settings.runs.tools);
  const said = { notes: [] as string[], canDo: toolsRunInWords(wanted.tools, wanted.tools) };
  const lane = task.lane === null ? undefined : assign.lanes.lanes[task.lane];
  if (!lane) return said;
  if (wanted.tools === 'full' && wanted.base === 'full') return said;
  const resolution = await assign.loader.resolve('adapter', lane.tool);
  if (!resolution) return said;
  const trim = await trimOf(host, resolution.part);
  const run = toolsRun(lane.tool, wanted, trim);
  return {
    notes: trimNotes(lane.tool, wanted, trim),
    canDo: toolsRunInWords(wanted.tools, run.level, run.limit),
  };
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** How `antctl assign` starts the daemon's work when none runs (FR-11.34). */
export const START_DAEMON = `${COMMAND} daemon --detach`;

/** `--brief-file`'s text: stdin for `-`, else a file from the colony or a temporary folder (FR-14.20). */
async function briefText(ctx: Context, file: string): Promise<string> {
  if (file !== '-') return readTextFile(setupPath(ctx, file, `${COMMAND} assign --brief-file`));
  if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
  return ctx.io.readAll();
}

/** The brief's parts from `--brief-file`, then the options, which win. */
async function briefOf(ctx: Context, options: AssignOptions): Promise<BriefInput> {
  const input: BriefInput = options.briefFile
    ? briefFileInput(await briefText(ctx, options.briefFile))
    : {};
  for (const part of options.part) {
    const at = part.indexOf('=');
    if (at <= 0) {
      throw new UsageError(`--part "${part}" isn't "<name>=<text>"`, {
        fix: 'e.g. --part "Repo notes=use pnpm"',
      });
    }
    // By its key, so "Done when" and --done-when are one part, whichever is read later.
    input[partKey(part.slice(0, at))] = part.slice(at + 1);
  }
  const named: Record<string, string | undefined> = {
    task: options.task,
    done_when: options.doneWhen,
    inputs: options.inputs,
    outputs: options.outputs,
  };
  for (const [key, text] of Object.entries(named)) if (text !== undefined) input[key] = text;
  return input;
}

/**
 * A one-off task's brief (FR-09.30): its Done when, when none is given, is that what its Task asks
 * is done, so `assign --task "…"` alone is a whole brief.
 */
export const ONE_OFF_DONE_WHEN =
  'What the Task asks for is done, and your report says how you checked it.';

function oneOffBrief(brief: BriefInput, oneOff: boolean): BriefInput {
  return oneOff && brief.done_when === undefined
    ? { ...brief, done_when: ONE_OFF_DONE_WHEN }
    : brief;
}

/**
 * The brief with its check named under Done when (P71). It says who runs it: an agent that can only read
 * would else report partial, since it can't see the check pass.
 */
function withCheck(brief: BriefInput, check: string | undefined): BriefInput {
  if (check === undefined) return brief;
  const line = `After you report done, ${PRODUCT_NAME} itself runs \`${check}\` and sends a failure back to you. You don't have to run it, and not having run it is no reason to report anything but done.`;
  const given = typeof brief.done_when === 'string' ? brief.done_when.trim() : '';
  return { ...brief, done_when: given === '' ? line : `${given}\n${line}` };
}

/** The sentence that says when a one-time job is done, finished either way (P30 point 3). */
function doneWhenText(options: AssignOptions): string {
  const check = options.check?.trim();
  const passes = check ? ` and its check passes: \`${check}\`` : '';
  return `${doneWhenWords(options)}${passes}`;
}

function doneWhenWords(options: AssignOptions): string {
  const given = options.doneWhen?.trim();
  if (given) return `done when ${given.replace(/[.\s]+$/, '')}`;
  return options.briefFile
    ? "done when its brief's Done when part is met"
    : "done when the agent reports it's done";
}

function effortOf(text: string | undefined): Effort | undefined {
  if (text === undefined) return undefined;
  if (!isEffort(text)) {
    throw new UsageError(`"${text}" isn't an effort`, { fix: `use one of ${EFFORTS.join(', ')}` });
  }
  return text;
}

/**
 * Who has the task, in plain words (P30 point 3): a person's name, or "no person" for a task given
 * to a model directly.
 */
function whoText(task: TaskRow): string {
  if (task.owner === null) return 'no one';
  if (task.owner.startsWith('person:')) return task.owner.slice('person:'.length);
  return task.owner.startsWith('bare:') ? 'no person' : task.owner;
}

/**
 * The task's lines, with the scorecard's effort hint for it when there is one (P10 point 0.11). The
 * short id is the only id a screen shows (P30 point 3); the long one is `--json`'s `id`.
 */
function taskLines(task: TaskRow, hints: readonly string[]): string[] {
  const who = whoText(task);
  const model = `the model ${task.lane ?? 'to be picked'}${task.effort ? ` at ${task.effort} effort` : ''}`;
  return [
    `task ${shortId(task.id)}: ${task.state}`,
    `  ${who === 'no person' ? `${model} (no person)` : `${who}, on ${model}`}, given by ${task.assigner}`,
    ...hints.map((hint) => `  hint: ${hint}`),
  ];
}

export async function assignDeps(ctx: Context, ledger: Ledger): Promise<AssignDeps> {
  const env = await loadEnv(ctx, ledger);
  return {
    ledger,
    home: ctx.home.dir,
    lanes: env.lanes,
    agents: await loadAgents(env),
    loader: env.loader,
    settings: await ctx.settings(),
  };
}

/** `--worktree`, with `on:<task>` naming the task by a short id too. */
async function worktreeOption(ledger: Ledger, text: string): Promise<string> {
  return text.startsWith('on:') ? `on:${await resolveId(ledger, 'task', text.slice(3))}` : text;
}

/** The task `text` names by its id or the end of it, when it names exactly one (FR-09.30). */
async function namedTask(ledger: Ledger, text: string): Promise<string | undefined> {
  const end = text.trim().toLowerCase();
  if (!/^[0-9a-f-]{6,}$/.test(end)) return undefined;
  const ids = await ledger.idsEndingWith('tasks', end);
  return ids.length === 1 ? ids[0] : undefined;
}

/**
 * Refuses a task for project `name` when the project has no folder or its folder isn't there: its
 * run would have nowhere to work (P23 point 3).
 */
async function needsFolder(ledger: Ledger, name: string | null | undefined): Promise<void> {
  if (!name || (await projectFolder(ledger, name)) !== undefined) return;
  const project = await ledger.project(name);
  if (!project) return;
  throw new AppError(
    project.path === null
      ? `project ${name} has no folder`
      : `project ${name}'s folder ${project.path} isn't there`,
    { fix: `\`${COMMAND} project set ${name} --path <folder>\`` },
  );
}

/**
 * The project of a one-off goal (FR-09.30, R06 B2): `--project`, else the calling run's task's,
 * else the one whose folder holds the current folder; when no project holds the current folder
 * (and it isn't inside the colony or nest), adds it as a project so tasks never run in an empty
 * run folder.
 */
export async function oneOffProject(
  ctx: Context,
  ledger: Ledger,
  named: string | undefined,
): Promise<string | null> {
  if (named !== undefined) {
    if (!(await ledger.project(named))) {
      throw new UsageError(`there's no project ${named}`, {
        fix: `\`${COMMAND} project add ${named} <folder>\` adds it`,
      });
    }
    await needsFolder(ledger, named);
    return named;
  }
  const caller = ledger.verifiedCaller;
  if (caller.kind === 'run' && caller.task !== null) {
    const project = (await ledger.task(caller.task))?.project;
    if (project) {
      await needsFolder(ledger, project);
      return project;
    }
  }
  const folder = path.resolve(ctx.io.cwd);
  const projects = await ledger.projects();
  const found = projectOfFolder(projects, folder);
  if (found !== undefined) {
    await needsFolder(ledger, found);
    return found;
  }
  const nest = nestDir(ctx.io.env, ctx.io.homedir, ctx.io.cwd);
  if (folderWithin(folder, ctx.home.dir) || folderWithin(folder, nest)) return null;
  const name = projectName(folder, new Set(projects.map((one) => one.name)));
  await addProject(ledger, ctx.home.dir, name, folder, ctx.io.cwd);
  return name;
}

/** What a process is told when its assigner says nothing more. */
const USUAL_JOB = 'Do your job, as your own steps say.';

/** True when `text` names a person: `ana` or `person:ana` (P19 point 3). */
function isPerson(agents: AssignDeps['agents'], text: string): boolean {
  const ref = parseAgentRef(text);
  return agents.some((one) =>
    ref
      ? one.kind === ref.kind && one.name === ref.name
      : one.kind === 'person' && one.name === text,
  );
}

/** The process `text` names, `triage` or `process:triage`; a person of that name wins. */
function processNamed(agents: AssignDeps['agents'], text: string) {
  const ref = parseAgentRef(text);
  if (ref?.kind === 'person' || agents.some((one) => one.ref === `person:${text}`))
    return undefined;
  return agents.find((one) => one.kind === 'process' && one.name === (ref?.name ?? text));
}

/**
 * The project a plain job would be in, looked up without adding anything: `--project`, else the
 * calling run's task's, else the one whose folder holds the current folder (see `oneOffProject`).
 */
async function projectToBe(
  ctx: Context,
  ledger: Ledger,
  named: string | undefined,
): Promise<string | null> {
  if (named !== undefined) return named;
  const caller = ledger.verifiedCaller;
  if (caller.kind === 'run' && caller.task !== null) {
    const project = (await ledger.task(caller.task))?.project;
    if (project) return project;
  }
  return projectOfFolder(await ledger.projects(), path.resolve(ctx.io.cwd)) ?? null;
}

/**
 * The lane a plain job runs on (P19 point 3, point 13): the first lane, cheap tier before mid and never
 * a strong one or one with no tier (FR-13.21), that no cap closes and that passes the checks an assignment gets (the caller's and the
 * project's allowed lanes and vendors); a ready one first. A disabled or paused lane is never taken,
 * and when none can run the job is refused with the fix.
 */
async function cheapestLane(
  ctx: Context,
  ledger: Ledger,
  assign: AssignDeps,
  options: { project: string | undefined; effort: Effort; emptiest: boolean },
): Promise<string> {
  const facts = await readPickFacts(ledger, ctx.home.dir);
  const order = ['cheap', 'mid'];
  const project = await projectToBe(ctx, ledger, options.project);
  const assigner = ledger.callerRef() ?? 'you';
  const open: string[] = [];
  const refused: string[] = [];
  const byTier = Object.entries(facts.lanes.lanes)
    .filter(([name, lane]) => order.includes(lane.tier) && !isCapped(facts.lanes, name))
    .filter(([name]) => {
      const state = facts.states.get(name)?.state;
      return state === undefined || state === 'ready';
    })
    .sort(([, a], [, b]) => order.indexOf(a.tier) - order.indexOf(b.tier));
  const may = new Set(byTier.map(([name]) => name));
  const names = options.emptiest ? emptiestOrder(facts).filter((name) => may.has(name)) : [...may];
  for (const name of names) {
    const problems = await assignmentProblems(assign, {
      assigner,
      chain: [],
      links: [],
      owner: `bare:${name}`,
      lane: name,
      effort: options.effort,
      project,
    });
    if (problems.length === 0) open.push(name);
    else refused.push(`${name}: ${problems[0]!.why}`);
  }
  const found = open.find((name) => facts.states.get(name)?.state === 'ready') ?? open[0];
  if (found === undefined) {
    const why = refused.length > 0 ? `${refused.join('; ')}; ` : '';
    throw new AppError('no model can take the job', {
      fix: `${why}a job with no model named takes a cheap or mid one that is ready; name any other with --lane (\`${COMMAND} status --lanes\` lists them)`,
    });
  }
  return found;
}

/**
 * Where a new task will work (P19 point 6): its project's folder itself (a copy of it only when its
 * worktree choice is set), else a scratch folder of its own. Once the task's copy exists, its folder (P30 point 3).
 */
async function workDirOf(
  ledger: Ledger,
  home: string,
  task: TaskRow,
): Promise<{ dir: string; how: string }> {
  if (task.project === null) {
    return { dir: runDirs(home, task.id).work, how: 'a scratch folder of its own, no project' };
  }
  const made = await ledger.worktreeOf(task.id);
  if (made) return { dir: worktreeDir(home, made.path), how: 'its own copy of your folder' };
  const dir = (await ledger.project(task.project))?.path ?? '';
  return {
    dir,
    how:
      hasVersionControl(dir) && (await choiceOf(ledger, task.id)) !== undefined
        ? 'your folder; it gets a separate copy of it when it starts'
        : 'the folder itself',
  };
}

/** `workDir` and `workHow` of a result. */
async function workPlace(
  ledger: Ledger,
  home: string,
  task: TaskRow,
): Promise<{ workDir: string; workHow: string }> {
  const { dir, how } = await workDirOf(ledger, home, task);
  return { workDir: dir, workHow: how };
}

/** What `assign` did, as `--json` prints it (FR-15.27, FR-11.34). */
interface AssignResult {
  task: TaskRow;
  /** The task's goal; `oneOff` when this call made it (FR-09.30). */
  goal: {
    id: string;
    state: string;
    project: string | null;
    text: string;
    oneOff: boolean;
  } | null;
  /** True when this call moved an existing task instead of giving a new one. */
  moved: boolean;
  daemon: { running: boolean; start?: string };
  /** Where the task works (P19 point 6), with how. */
  workDir: string;
  workHow: string;
  notes: string[];
  hints: string[];
  review?: string[];
  /** What the task's agent may touch, in plain words (P30 point 5). */
  canDo?: string;
  /** What finished jobs like it used here, when enough of them are known. */
  likeThis?: string;
}

function goalOf(goal: GoalRow | undefined, oneOff: boolean): AssignResult['goal'] {
  return goal
    ? {
        id: goal.id,
        state: goal.state,
        project: goal.project,
        text: goal.text,
        oneOff,
      }
    : null;
}

/**
 * `--fallback` takes a value or none, so a bare one before the job or the person swallows it: a last
 * word that names no model and no group, with nothing else given as the job, is that one.
 */
export async function bareFallback(
  ctx: Context,
  person: string | undefined,
  options: AssignOptions,
): Promise<{ person: string | undefined; options: AssignOptions }> {
  const typed = options.fallback;
  if (person !== undefined || !Array.isArray(typed)) return { person, options };
  const lanes = (await readLanes(ctx.home.dir)).file;
  const { similar } = await ctx.settings();
  const last = typed.at(-1)!;
  const { fallbackValue } = await import('../lanes/fallback-option.js');
  if (fallbackValue(lanes, similar, [last]) !== undefined) return { person, options };
  const rest = typed.slice(0, -1);
  return { person: last, options: { ...options, fallback: rest.length > 0 ? rest : true } };
}

export async function assignWith(
  ctx: Context,
  person: string | undefined,
  options: AssignOptions,
): Promise<void> {
  if (options.later && (options.goal ?? options.partOf ?? options.stay) !== undefined) {
    throw new UsageError(
      "a job for later is one of its own: --goal, --part-of and --stay don't go with it",
    );
  }
  if (options.bare && person !== undefined) {
    // `assign --bare --lane <model> "<job>"`: words are the job, a single one may be a person's name.
    if (options.task === undefined && options.goal === undefined && /\s/.test(person.trim())) {
      options = { ...options, task: person };
      person = undefined;
    } else {
      throw new UsageError('a task goes to a person or straight to a model, not both', {
        fix: `\`${COMMAND} assign <person> …\`, or \`${COMMAND} assign --bare --lane <model> "<the job>"\``,
      });
    }
  }
  // `assign "<job>"` (P19 point 3): with no `--task`, `--goal` or `--part-of`, a first argument that
  // names no person is the job's text. Decided below, once the people are known.
  const mayBeJob =
    !options.bare &&
    person !== undefined &&
    options.task === undefined &&
    options.goal === undefined &&
    options.partOf === undefined;
  if (!options.bare && person === undefined) {
    throw new UsageError('say who gets the task', {
      fix: `\`${COMMAND} assign <person> …\`, or \`--bare --lane <lane>\``,
    });
  }
  if (options.goal !== undefined && options.partOf !== undefined) {
    throw new UsageError('give the goal or the task it is part of, not both', {
      fix: 'use --goal <id> or --part-of <task>',
    });
  }
  if (options.project !== undefined && (options.goal ?? options.partOf) !== undefined) {
    throw new UsageError(
      "--project is for a one-time job: a task in a goal is in its goal's project",
      {
        fix: 'leave --project out, or --goal and --part-of',
      },
    );
  }
  let to: Assignee = options.bare ? { bare: true } : { person: person! };
  let effort = effortOf(options.effort);
  /** True when the first argument turned out to be the job's text. */
  let plainJob = false;
  /** A job for later that names no model: each start takes the plan with the most room. */
  let anyModel = false;
  const asked = toolsAndBase(ctx, options);
  let quietMinutes: number | undefined;
  if (options.quietMinutes !== undefined) {
    quietMinutes = Number(options.quietMinutes);
    if (!Number.isFinite(quietMinutes) || quietMinutes <= 0) {
      throw new UsageError('--quiet-minutes is a number of minutes more than 0');
    }
  }
  let expectMinutes: number | undefined;
  if (options.expect !== undefined) {
    const { spanMs } = await import('./wait.js');
    expectMinutes = spanMs(options.expect, '--expect') / 60_000;
  }
  const check = options.check?.trim();
  if (check === '' || (check !== undefined && /[\r\n]/.test(check))) {
    throw new UsageError('--check is one command, on one line', {
      fix: 'e.g. --check "npm test"; for several, put them in a script and name that',
    });
  }
  const inGoal = options.goal !== undefined || options.partOf !== undefined;
  const needsTask = (): never => {
    throw new UsageError('say what the task is', {
      fix: `give --task "<what to do>" (in a goal: --goal <id> or --part-of <task>; to move a task: --task <its id>)`,
    });
  };
  // With a brief file, its Task part counts; it is checked once the file is read.
  const fromFile = options.briefFile !== undefined && options.task === undefined;
  // A review with no text is named after what it reviews.
  const reviewing = options.reviews !== undefined;
  if (!inGoal && options.task === undefined && !mayBeJob && !fromFile && !reviewing) needsTask();
  const notes: string[] = [];
  // The folder to open the UI for, when this session starts work and no UI is open for its project (P46 point 5).
  let uiFolder: UiOpen | undefined;
  const result = await withLedger(
    ctx,
    async (ledger): Promise<AssignResult> => {
      // Spending money is yours to allow, never an agent's.
      if (options.paidUse === true) ledger.onlyYou('assign --paid-use');
      // So is what the job gets of your own setup, but for taking some of it away.
      let ownSetup: OwnSetup | undefined;
      if (options.ownSetup !== undefined) {
        const { onlyNarrows, ownSetupOption } = await import('../own/setting.js');
        ownSetup = ownSetupOption(options.ownSetup);
        if (!onlyNarrows(ownSetup)) ledger.onlyYou('assign --own-setup');
      }
      if (options.review !== undefined && options.review !== BUILT_IN) {
        throw new UsageError(`--review ${options.review} isn't a reviewer`, {
          fix: `give --review ${BUILT_IN}; a reviewer of your own is a person, a skill named with --own-setup, or a flow's cmd step`,
        });
      }
      const assign = await assignDeps(ctx, ledger);
      const found =
        options.bare || person === undefined ? undefined : processNamed(assign.agents, person);
      if (found !== undefined) {
        const { name } = found;
        if (found.state === 'retired') {
          throw new UsageError(`${name} is a process, and it is retired`, {
            fix: 'give the job to a person or a model',
          });
        }
        to = { person: found.ref };
        // With nothing said, it does what its own steps say.
        if (options.task === undefined && !fromFile) options = { ...options, task: USUAL_JOB };
        if (options.lane === undefined && found.process !== undefined) {
          const { processLane } = await import('../daemon/fire.js');
          const lane = processLane(found, await readPickFacts(ledger, ctx.home.dir))?.lane;
          assign.laneOfProcess = lane;
        }
      }
      // A short form of a lane's name is the full name from here on (P50).
      if (options.lane !== undefined) {
        options = { ...options, lane: resolveLane(assign.lanes.lanes, options.lane) };
      }
      // A job in words and `--task` together: the words aren't a person (P30 point 3).
      if (
        !options.bare &&
        person !== undefined &&
        options.task !== undefined &&
        /\s/.test(person.trim()) &&
        !isPerson(assign.agents, person)
      ) {
        throw new UsageError("a job in words and --task can't be used together", {
          fix: `give the job as plain text (\`${COMMAND} assign "<job>"\`), or name a person with --task (\`${COMMAND} assign <person> --task "<job>"\`)`,
        });
      }
      if (mayBeJob && found === undefined) {
        if (isPerson(assign.agents, person!)) {
          if (!fromFile && !reviewing) needsTask();
        } else {
          // One word close to a person's name is a typo of it, not a job.
          if (!/\s/.test(person!.trim())) {
            const { nearest, editDistance } = await import('../files/nearest.js');
            const persons = assign.agents
              .filter((one) => one.kind === 'person')
              .map((one) => one.name);
            // A short word is a typo of a name only one edit away (`fix` is not `max`).
            const near = nearest(
              person!,
              person!.length <= 5
                ? persons.filter(
                    (one) => editDistance(person!.toLowerCase(), one.toLowerCase()) <= 1,
                  )
                : persons,
            );
            if (near !== undefined) {
              throw new UsageError(`there's no person "${person!}"`, {
                fix: `did you mean ${near}? (\`${COMMAND} assign ${near} --task "<what to do>"\`; a job in plain words is a sentence)`,
              });
            }
          }
          // The job's text: the cheapest allowed lane, low effort, unless given (P19 point 3).
          plainJob = true;
          const later = options.later === true;
          effort ??= later ? assign.settings.runs.effort : 'low';
          if (options.lane === undefined) anyModel = later;
          const lane =
            options.lane ??
            (await cheapestLane(ctx, ledger, assign, {
              project: options.project,
              effort,
              emptiest: later,
            }));
          options = { ...options, task: person!, lane };
          to = { bare: true };
          if (!later) {
            notes.push(
              `"${person!}" names no person, so it's the job itself: given to the model ${lane} at ${effort} effort`,
            );
          }
        }
      }
      // Read once, here: stdin can't be read again.
      let fileBrief: BriefInput | undefined;
      if (options.briefFile !== undefined && options.task === undefined && !plainJob) {
        fileBrief = await briefOf(ctx, options);
        const task = Object.entries(fileBrief).find(([name]) => partKey(name) === 'task')?.[1];
        if (!task?.trim()) {
          const file = options.briefFile === '-' ? 'on stdin' : options.briefFile;
          throw new UsageError(`the brief file ${file} has no Task`, {
            fix: 'give it a "## Task" heading with what to do under it, or give --task "<what to do>"',
          });
        }
      }
      // `--task` naming an existing task moves it (FR-09.08); other text is a new task's (FR-09.30).
      const moving =
        inGoal || plainJob || options.task === undefined
          ? undefined
          : await namedTask(ledger, options.task);
      if (moving !== undefined && options.later) {
        throw new UsageError(`task ${shortId(moving)} is there already`, {
          fix: `\`${COMMAND} later "<job>"\` adds a new job`,
        });
      }
      if (moving !== undefined) {
        const briefOptions = [options.doneWhen, options.inputs, options.outputs, options.briefFile];
        if (
          briefOptions.some((one) => one !== undefined) ||
          options.part.length > 0 ||
          options.kind !== undefined ||
          options.waitsFor.length > 0 ||
          options.worktree !== undefined ||
          options.reviews !== undefined ||
          options.project !== undefined ||
          options.fallback !== undefined ||
          options.paidUse !== undefined ||
          options.ownSetup !== undefined ||
          options.review !== undefined ||
          options.tools !== undefined ||
          options.base !== undefined ||
          quietMinutes !== undefined ||
          expectMinutes !== undefined ||
          check !== undefined
        ) {
          throw new UsageError(
            `--task ${options.task!} names task ${shortId(moving)}, and a move changes only its owner, lane and effort`,
            { fix: 'for a new task, give its text, or --goal <id> or --part-of <task>' },
          );
        }
        const task = await moveTask(assign, moving, {
          to,
          lane: options.lane,
          effort,
          why: options.why,
        });
        const moved = {
          task,
          goal: goalOf(task.goal === null ? undefined : await ledger.goal(task.goal), false),
          moved: true,
          daemon: { running: await helperRuns(ctx, ledger) },
          ...(await workPlace(ledger, ctx.home.dir, task)),
          notes,
          hints: await taskHints(ledger, [task], assign.lanes, assign.settings),
        };
        await pokeDaemon(ledger);
        return moved;
      }
      // A review's model is picked from its list when none is named.
      if (options.bare && options.lane === undefined && !reviewing) {
        throw new UsageError('a task given to a model directly needs the model', {
          fix: 'give --lane <lane>',
        });
      }
      // A task in a goal, or part of a task, is in that goal's or task's project.
      if (options.goal !== undefined) {
        const goal = await ledger.goal(await resolveId(ledger, 'goal', options.goal));
        await needsFolder(ledger, goal?.project);
      } else if (options.partOf !== undefined) {
        const parent = await ledger.task(await resolveId(ledger, 'task', options.partOf));
        await needsFolder(ledger, parent?.project);
      }
      if (options.later && !inGoal && options.worktree === undefined) {
        const worktree = await laterWorktree(ctx, ledger, assign, to, options, asked);
        if (worktree !== undefined) options = { ...options, worktree };
      }
      const fallbacks = Array.isArray(options.fallback)
        ? (await import('../lanes/fallback-option.js')).fallbackOption(
            assign.lanes,
            assign.settings.similar,
            options.fallback,
          )
        : undefined;
      const reviewLines: string[] = [];
      let takeover: string | undefined;
      const waitsFor: string[] = [];
      for (const wait of options.waitsFor) waitsFor.push(await resolveId(ledger, 'task', wait));
      // From outside every run, the task belongs to the calling session (P38 point 2, P46 point 1).
      const noted = await callingSession(ctx, ledger, { join: true });
      const stays =
        options.stay === true
          ? await stayOn(ledger, to, options, notes, assign.settings.on.endsWithGoal)
          : undefined;
      const task = await assignTask(assign, {
        to,
        ...(noted ? { session: noted.session.id } : {}),
        ...(options.goal === undefined
          ? {}
          : { goal: await resolveId(ledger, 'goal', options.goal) }),
        ...(options.partOf === undefined
          ? {}
          : { partOf: await resolveId(ledger, 'task', options.partOf) }),
        ...(inGoal
          ? {}
          : { oneOff: { project: await oneOffProject(ctx, ledger, options.project) } }),
        lane: options.lane,
        effort,
        kind: options.kind,
        brief: withCheck(oneOffBrief(fileBrief ?? (await briefOf(ctx, options)), !inGoal), check),
        waitsFor,
        quietMinutes,
        expectMinutes,
        check,
        ...(options.fallback === true ? { anyVendor: true } : {}),
        ...(fallbacks === undefined ? {} : { fallback: fallbacks }),
        ...(options.paidUse === undefined ? {} : { paidUse: options.paidUse }),
        ...(ownSetup === undefined ? {} : { ownSetup }),
        ...(options.review === undefined ? {} : { review: BUILT_IN }),
        ...(asked.tools === undefined ? {} : { tools: asked.tools }),
        ...(asked.base === undefined ? {} : { base: asked.base }),
        ...(asked.baseFile === undefined ? {} : { baseFile: asked.baseFile }),
        ...(options.ability.length > 0 ? { abilities: options.ability } : {}),
        ...(options.credential.length > 0 ? { credentials: options.credential } : {}),
        ...(options.worktree === undefined
          ? {}
          : { worktree: await worktreeOption(ledger, options.worktree) }),
        ...(options.fresh === true ? { fresh: true } : {}),
        ...(options.later ? { backlog: anyModel ? ('any' as const) : ('own' as const) } : {}),
        ...(options.reviews === undefined
          ? {}
          : {
              reviews: await resolveId(ledger, 'task', options.reviews),
              onReviewLanes: (lines: string[]) => reviewLines.push(...lines),
            }),
        onNote: (line: string) => notes.push(line),
        onTakeover: (lane: string) => (takeover = lane),
        why: options.why,
      }).catch(async (error: unknown) => {
        // The task wasn't given, so nobody stays on for it.
        if (stays) await ledger.turnOff(stays, 'its task was refused');
        throw error;
      });
      uiFolder = await uiToOpen(ctx, ledger, noted?.session, task);
      // The first job in a folder says what agents can reach, once, naming its tool (P30 point 5): the
      // project's folder, else the folder you gave it from (each job without a project has its own
      // scratch folder, which would say it every time).
      const projectRow = task.project === null ? undefined : await ledger.project(task.project);
      const { rulesAboveOf } = await import('./project.js');
      // A capped model's job is described on the model that takes it over.
      const runsAs: TaskRow = takeover === undefined ? task : { ...task, lane: takeover };
      const jobLane = assign.lanes.lanes[runsAs.lane ?? ''];
      const reach = await firstJobLines(ledger, {
        folder: projectRow?.path ?? ctx.io.cwd,
        tool: jobLane?.tool,
        project: task.project ?? undefined,
        budgetHolds: async () => {
          if (!jobLane) return false;
          const { budgetHolds, canHold } = await import('../quota/estimate.js');
          return (await budgetHolds(ledger, assign.lanes, [jobLane.pool])).some(canHold);
        },
        rulesAbove: () => rulesAboveOf(ctx, ledger, projectRow?.path),
      });
      const running = await helperRuns(ctx, ledger);
      const hold = await ledger.hold();
      // Read before the helper is woken: it may start the job while the notes below are worked out.
      const written = {
        task,
        goal: goalOf(task.goal === null ? undefined : await ledger.goal(task.goal), !inGoal),
        moved: false,
        daemon: running ? { running } : { running, start: START_DAEMON },
        ...(await workPlace(ledger, ctx.home.dir, task)),
        hints: await taskHints(ledger, [task], assign.lanes, assign.settings),
      };
      await pokeDaemon(ledger);
      // What the job goes without, with one modification host for all of it, started only when one
      // of these asks it something.
      const { withHost } = await import('./host.js');
      let likeThis: string | undefined;
      // A built-in review only reads, whatever level was asked (`assignTask` stores it so), and
      // what is said about the job goes by that.
      const runsWith: Asked = options.review === undefined ? asked : { ...asked, tools: 'read' };
      const canDo = await withHost(
        ctx,
        async (host) => {
          if (!anyModel) {
            likeThis = await likeThisLine(host, assign, task, runsAs.lane, runsWith);
          }
          // The tool can't do what was asked (P22): said now, from the lane known now.
          const trimmed = await trimWarnings(host, assign, runsAs, runsWith);
          notes.push(...trimmed.notes);
          notes.push(...(await ownWarnings(ctx, host, ledger, assign, runsAs)));
          if (options.review !== undefined) {
            notes.push(...(await reviewerNotes(host, assign, runsAs)));
          }
          return trimmed.canDo;
        },
        assign.settings,
      );
      notes.push(...reach);
      if (hold) notes.push(stoppedText(hold));
      return {
        ...written,
        notes,
        ...(reviewLines.length > 0 ? { review: reviewLines } : {}),
        canDo,
        ...(likeThis === undefined ? {} : { likeThis }),
      };
    },
    { record: true },
  );
  // Opening the UI never fails or slows `assign` (P38 point 7).
  if (uiFolder !== undefined) await openUiNow(ctx, uiFolder);
  // Work only the daemon starts waits without one (FR-11.34), so `assign` starts it as the console
  // does (P19 point 13): through the io's hook, which tests leave unset, unless it's turned off.
  const queued = result.task.state === 'queued' || result.task.state === 'blocked';
  if (!result.daemon.running && queued && ctx.io.startDaemon && !ctx.io.env[NO_AUTO_DAEMON_ENV]) {
    try {
      await ctx.io.startDaemon(ctx);
      result.daemon = { running: true };
      notes.push(daemonStartedLine((await ctx.settings()).daemon.idleStopMinutes));
    } catch (error) {
      notes.push(
        `couldn't start the background helper: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!result.daemon.running && queued) {
    notes.push(
      `the background helper isn't running, so task ${shortId(result.task.id)} is waiting and won't start until it does: start it with \`${START_DAEMON}\``,
    );
  }
  if (ctx.json) {
    // The summary first (FR-15.27), then the whole task, goal and notes.
    // One spelling per field, camelCase (P30 point 7); the long id is only here, as `id` with
    // `shortId` (P30 point 3).
    const summary = {
      id: result.task.id,
      shortId: shortId(result.task.id),
      goalId: result.task.goal,
      oneOffGoal: result.goal?.oneOff === true,
      lane: result.task.lane,
      effort: result.task.effort,
      state: result.task.state,
      daemonRunning: result.daemon.running,
      workDir: result.workDir,
    };
    ctx.io.stdout(`${JSON.stringify({ ...summary, ...result }, null, 2)}\n`);
    return;
  }
  for (const line of notes) ctx.io.stderr(`note: ${line}\n`);
  const lines = [
    ...taskLines(result.task, result.hints),
    ...(result.likeThis === undefined ? [] : [`  ${result.likeThis}`]),
    ...(options.later
      ? [
          `  for later: it starts when a plan has quota to spare${anyModel ? ', on the model of the plan with the most room then' : ''}`,
        ]
      : []),
    `  works in: ${result.workDir} (${result.workHow})`,
    ...(result.goal?.oneOff
      ? [
          `  a one-time job ${result.goal.project ? `in your project "${result.goal.project}"` : 'outside any project'}: ${doneWhenText(options)}`,
        ]
      : []),
    ...(result.canDo === undefined ? [] : [`  the agent ${result.canDo}`]),
    ...(result.review ?? []),
    options.later
      ? `next: ${COMMAND} later   lists what is left`
      : `next: ${COMMAND} wait ${shortId(result.task.id)}`,
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

/**
 * What jobs like this one used before, on the model that will do it. Only a hint: an error says
 * nothing.
 */
async function likeThisLine(
  host: ModHost,
  assign: AssignDeps,
  task: TaskRow,
  lane: string | null,
  asked: Asked,
): Promise<string | undefined> {
  if (task.project === null || lane === null) return undefined;
  try {
    const person = assign.agents.find((one) => one.ref === task.owner)?.person?.tools;
    const wanted = wantedOf(asked, person, assign.settings.runs.tools);
    let tools = wanted.tools;
    const tool = assign.lanes.lanes[lane]?.tool;
    if (tool !== undefined && (wanted.tools !== 'full' || wanted.base !== 'full')) {
      const resolution = await assign.loader.resolve('adapter', tool);
      if (resolution) tools = toolsRun(tool, wanted, await trimOf(host, resolution.part)).level;
    }
    const effort = await effortOfTask(assign.home, task, assign.settings.runs.effort);
    return await similarJobsLine(assign.ledger, { project: task.project, lane, effort, tools });
  } catch {
    return undefined;
  }
}

/** Who reviews a `--review built-in` job, said before it starts. */
async function reviewerNotes(
  host: ModHost,
  assign: Parameters<typeof assignTask>[0],
  task: TaskRow,
): Promise<string[]> {
  const lane = assign.lanes.lanes[task.lane ?? ''];
  const part = lane && (await assign.loader.effective('adapter')).get(lane.tool)?.part;
  if (!part) return [];
  const title = (part.manifest.sections.adapter as { tool?: string } | undefined)?.tool;
  const { reviewerOf } = await import('../review/reviewer.js');
  const { reviewLine } = await import('../review/builtin.js');
  const found = await reviewerOf({ host }, { part });
  return [`${reviewLine(title ?? lane.tool, found)} It only reads and changes no file.`];
}

/**
 * What a job given names goes without on the tool of its lane, said before it starts; nothing for
 * a job that asks for no names, since it gets what there is.
 */
async function ownWarnings(
  ctx: Context,
  host: ModHost,
  ledger: Ledger,
  assign: Parameters<typeof assignTask>[0],
  task: TaskRow,
): Promise<string[]> {
  const lane = assign.lanes.lanes[task.lane ?? ''];
  const project = task.project ?? undefined;
  const { ownSetupOf } = await import('../own/setting.js');
  const setting = await ownSetupOf(
    { ledger, home: ctx.home.dir },
    {
      task: task.id,
      agent: task.owner,
      project,
      everywhere: assign.settings.runs.ownSetup,
    },
  );
  if (!lane || !Array.isArray(setting)) return [];
  const folder = project === undefined ? undefined : (await ledger.project(project))?.path;
  const { ownForRun } = await import('../own/for-run.js');
  const { repoOfFolder } = await import('../context/repo.js');
  const plan = await ownForRun({
    host,
    loader: assign.loader,
    ledger,
    setting,
    adapter: lane.tool,
    level: 'full',
    homedir: ctx.io.homedir,
    env: allowedEnvironment(assign.settings.runs.baseEnvironment, ctx.io.env),
    ...(folder ? { repo: repoOfFolder(folder) } : {}),
    project,
    lane,
  });
  return [...plan.without, ...plan.stays];
}

/**
 * `assign --help`'s examples and the models' names (P30 point 3): a job in plain words, a person
 * and a model. A model is named `<tool>/<model>`; the ones on this machine are in `status --lanes`.
 */
const ASSIGN_EXAMPLES = [
  '',
  'Examples:',
  `  ${COMMAND} assign "sum up notes.md in SUMMARY.md"    a job in plain words`,
  `  ${COMMAND} assign ana --task "fix the login bug"      give it to a person`,
  `  ${COMMAND} assign look-check --task "check the new page"   give it to a process; you get the report`,
  `  ${COMMAND} assign --bare --lane claude-code/haiku --task "list the TODOs"    give it to a model`,
  '',
  'Models are named <tool>/<model>, for example claude-code/haiku, claude-code/sonnet or',
  `claude-code/opus; \`${COMMAND} status --lanes\` lists the ones on this machine.`,
  `Then \`${COMMAND} wait <id>\` waits for the result.`,
].join('\n');

/**
 * `--stay` (P57): turns the person on before its task, so the task is its conversation's next turn.
 * Returns the conversation when it's new, to end it should the task be refused.
 */
async function stayOn(
  ledger: Ledger,
  to: Parameters<typeof assignTask>[1]['to'],
  options: AssignOptions,
  notes: string[],
  endsWithGoal: boolean,
): Promise<KeptRow | undefined> {
  const found = 'person' in to ? await ledger.agent(to.person.replace(/^\w+:/, '')) : undefined;
  const agent = found?.ref;
  if (agent === undefined || found?.kind !== 'person') {
    throw new UsageError('--stay is for a person: a model or a process keeps no conversation');
  }
  if (options.fresh === true) throw new UsageError("--stay can't be used with --fresh");
  const goal =
    options.goal !== undefined
      ? await resolveId(ledger, 'goal', options.goal)
      : options.partOf !== undefined
        ? ((await ledger.task(await resolveId(ledger, 'task', options.partOf)))?.goal ?? null)
        : null;
  const project =
    goal === null ? (options.project ?? null) : ((await ledger.goal(goal))?.project ?? null);
  const until = goal !== null && endsWithGoal ? 'goal' : 'off';
  const { kept, was } = await ledger.turnOn({ agent, goal, project, until });
  const name = agent.slice('person:'.length);
  notes.push(
    `${name} stays on after it, until ${until === 'goal' ? 'the goal ends' : `\`${COMMAND} off ${name}\``}`,
  );
  return was === 'new' ? kept : undefined;
}

export const assignCommand: CommandSpec = {
  name: 'assign',
  summary: 'give a job to an agent: in plain words, to a person or to a model; or move a task',
  needsHome: true,
  configure(command) {
    configureAssign(command);
    command.addHelpText('after', ASSIGN_EXAMPLES);
  },
  async run(ctx, args, options) {
    const given = await bareFallback(
      ctx,
      args[0] === undefined ? undefined : String(args[0]),
      options as unknown as AssignOptions,
    );
    await assignWith(ctx, given.person, given.options);
  },
};

/** The arguments and options `assign` and `later` share. */
export function configureAssign(command: Command): void {
  command
    .argument('[person-or-job]', 'the person who gets it, or the job itself in plain words')
    .option('--bare', 'give it to a model directly, with no person (needs --lane, or --reviews)')
    .option('--goal <id>', 'the goal the new task is in (none: a one-time job of its own)')
    .option('--part-of <task>', 'the task (your own) the new task is part of; its goal')
    .option(
      '--project <name>',
      "a one-time job's project (default: the project whose folder holds this one)",
    )
    .option('--task <text>', "the brief's Task; a task's id instead moves that task")
    .option('--done-when <text>', "the brief's Done when")
    .option('--inputs <text>', "the brief's Inputs")
    .option('--outputs <text>', "the brief's Outputs")
    .option('--part <name=text>', 'another part of the brief (repeatable)', collect, [])
    .option(
      '--brief-file <md>',
      "the brief's parts under the template's ## headings; - reads stdin",
    )
    .option('--why <text>', 'why, recorded with the assignment')
    .option(
      '--lane <model>',
      "the model, e.g. claude-code/haiku (a person's usual model unless given)",
    )
    .option('--effort <level>', `the effort (${EFFORTS.join(', ')})`)
    .option(
      '--tools <level>',
      `the tools the run gets (${TOOL_LEVELS.join(', ')}; default: its person's, else full)`,
    )
    .option(
      '--base <which>',
      "its base prompt: slim (the default below full), full (the tool's own) or a text file that replaces the slim one",
    )
    .option(
      '--fallback [what]',
      'what takes over when its model can\'t be used: models (repeatable), a group, or "none" to wait; bare, another company\'s equal models may',
      (value: string, previous: unknown) =>
        Array.isArray(previous) ? [...previous, value] : [value],
    )
    .option('--paid-use', 'let it go on for money once its plan is used up (only you)')
    .option('--no-paid-use', 'never go on for money, whatever its agent or project says')
    .option(
      '--own-setup <what>',
      'how much of your own setup it gets: all (the default), project, skills, none, or names (repeatable)',
      collect,
    )
    .option('--kind <label>', 'a short label for the task')
    .option('--waits-for <task>', 'a task it waits for (repeatable)', collect, [])
    .option('--quiet-minutes <n>', 'minutes without action before its assigner is told')
    .option(
      '--expect <time>',
      'how long it should take, e.g. 10m: you are told when it runs far longer',
    )
    .option(
      '--check <command>',
      `a command ${PRODUCT_NAME} runs when the agent says done, e.g. "npm test": a failure goes back to it once, then to you (the agent can edit what the command runs, so it isn't proof)`,
    )
    .option(
      '--ability <name>',
      'an ability for a task given to a model directly (repeatable)',
      collect,
      [],
    )
    .option(
      '--worktree <which>',
      `a separate copy of your folder to work in instead: ${WORKTREE_CHOICES} (by default it works in the project's folder itself)`,
    )
    .option(
      '--stay',
      'the person stays on after the task, with its conversation: until its goal ends, or until `off` when it is for no goal',
    )
    .option(
      '--fresh',
      'a conversation of its own, for a person that is on: e.g. for work beside it',
    )
    .option(
      '--reviews <task>',
      "the task it reviews: its model is picked from the review's list (another company's first); --task may be left out",
    )
    .option(
      '--review <who>',
      `${BUILT_IN}: the tool's own reviewer looks, only reading, at the work of the task --reviews names, else at what isn't committed in the folder`,
    )
    .option(
      '--credential <name>',
      'a credential for a task given to a model directly, one you hold (repeatable)',
      collect,
      [],
    );
}

/**
 * Where a job for later works (P55): in a copy of its own when it may change files, so what you work
 * on stays as it is. A folder without version control can't be copied, so that has to be said.
 */
async function laterWorktree(
  ctx: Context,
  ledger: Ledger,
  assign: AssignDeps,
  to: Assignee,
  options: AssignOptions,
  asked: Asked,
): Promise<string | undefined> {
  if (options.inPlace) return undefined;
  const ref = 'person' in to ? to.person.replace(/^person:/, '') : undefined;
  const person = assign.agents.find((one) => one.kind === 'person' && one.name === ref)?.person;
  const level = wantedOf(asked, person?.tools, assign.settings.runs.tools).tools;
  if (level === 'none' || level === 'read') return undefined;
  const project = await oneOffProject(ctx, ledger, options.project);
  if (project === null) return undefined;
  const folder = await projectFolder(ledger, project);
  if (folder !== undefined && hasVersionControl(folder)) return 'fresh';
  throw new UsageError(
    `${project}'s folder has no version control, so a job for later can't get a copy of its own`,
    { fix: 'let it only read with --tools read, or work in the folder itself with --in-place' },
  );
}
