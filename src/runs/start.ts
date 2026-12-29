// Starting a task's run, and a person's wake run (P06 phase 6; ADR-0019, ADR-0020, ADR-0022,
// ADR-0023, ADR-0027; FR-01.09, FR-09.09, FR-09.18, FR-09.20, FR-10.15, FR-10.19): one way in for
// `task`, `process` and `wake` runs, under the launcher. The run's agent is the task's owner (a
// person, a process, or a bare lane); its start-up context comes from P05's builder, the brief is
// its prompt, and its lane and effort come with why. The limit checks run again at the start, since
// limits change: a start they refuse is a run that ends `refused` before the tool starts, and the
// task goes to its assigner with the reason, once. A run on the same lane as the task's last one
// resumes that session when the brief, `person.md` and every `rules.md` are unchanged, with every
// other file that changed, the repo's included, passed in; otherwise it starts fresh with a summary
// of the earlier runs, built from the ledger. Answers to the task's requests and messages for it go
// in too, and a message that comes while the run is live is its next turn.
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { prepareNeeds } from '../abilities/turn-on.js';
import { prepareBrowser } from '../browser/run.js';
import { copyDir, copyLease, prepareCopy, removeCopy } from '../browser/copies.js';
import { playwrightDriver } from '../browser/driver.js';
import { needKinds, type Needs } from '../abilities/needs.js';
import { DetectPlanSchema, SupportsSchema, type ToolLevel } from '../adapters/contract.js';
import { runCredentials } from '../credentials/run.js';
import { loadAgents, type AgentInfo } from '../agents/load.js';
import { parseAgentRef, type AgentRef } from '../agents/names.js';
import type { RunKind } from '../cli/caller.js';
import { itemText } from '../cli/inbox.js';
import { shortId } from '../cli/ids.js';
import {
  buildContext,
  declaredInstructionFiles,
  renderFile,
  type ContextAgent,
  type LoadedFile,
  type StartupContext,
} from '../context/build.js';
import { noteLine, type Note } from '../context/on-demand.js';
import { repoOfFolder, repoOfWorktree } from '../context/repo.js';
import { effortFor, effortOfTask } from '../agents/effort.js';
import { AppError } from '../errors.js';
import { assignmentProblems } from '../goals/assignment.js';
import { linksOf } from '../goals/assign.js';
import { holds } from '../grants/grants.js';
import { HostCallError, callChecked } from '../host/client.js';
import type { Effort } from '../lanes/effort.js';
import { readLanes, type Lane, type LanesFile } from '../lanes/lanes-file.js';
import {
  WORK_EVENTS,
  type InboxItem,
  type Ledger,
  type KeptRow,
  type RunRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { projectOfItem, Visible } from '../ledger/visible.js';
import { ownForRun } from '../own/for-run.js';
import { beyond, ownNote, skillsSection } from '../own/plan.js';
import { ownSetupOf, staysWithin, type OwnSetup } from '../own/setting.js';
import type { OwnPlan } from '../own/plan.js';
import type { Reviewer } from '../adapters/contract.js';
import { paidUseOf } from '../quota/paid.js';
import { writeGoalDigest } from '../goals/digest.js';
import { isFinalTask, type EndReason } from '../ledger/states.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { NO_PROMPT_ENV, allowedEnvironment } from '../proc/env.js';
import { resolveProgram, type ResolvedProgram } from '../proc/resolve.js';
import type { ProcessId } from '../proc/start-time.js';
import { missingOutputs } from '../outputs/outputs.js';
import { REPORT_USAGE, type Report } from '../reports/report.js';
import { runCheckCommand } from './command.js';
import { loadOutputTypes } from '../reports/types.js';
import { cleanUpTask, removeSessions, type RunToClean } from './cleanup.js';
import { fileListLines } from './file-list.js';
import { newsLines, seeOdd } from './rest.js';
import {
  endKept,
  keptItems,
  keptOfTask,
  keptSession,
  keptSoFar,
  noteRenewal,
  othersOn,
  rulesFiles,
  saveKept,
} from './kept.js';
import { removeRunDir, runDirs } from './folder.js';
import { runTask, type RunOutcome, type RunRequest, type RunnerDeps } from './runner.js';
import { entryPlan, flowReportLines, flowSlimPrompt, raisedToRead } from '../flows/run.js';
import { changedInputs, resumeBrief, resumedEntry } from '../flows/resume.js';
import { repliesToScript, sayText } from '../flows/script/reply.js';
import { BUILT_IN, reviewAsk, reviewLine, type Look } from '../review/builtin.js';
import { jobChange } from '../review/change.js';
import { reviewerOf } from '../review/reviewer.js';
import { INLINE_MAX_BYTES } from '../flows/schema.js';
import {
  askedOf,
  baseFileText,
  hasShell,
  reportLines,
  slimPrompt,
  trimOf,
  usedOf,
  wantedOf,
  type Asked,
} from './slim.js';
import { partsFor, partsSection } from '../flows/script/parts.js';
import type { Settings } from '../settings/settings.js';
import { leftOutWords, notSavedWords, unsavedRepoWords } from '../reports/saved.js';
import { LONG_PATHS_ENV, git as gitRun, gitEnvOf, gitOut, isGitRepo } from '../worktrees/git.js';
import { saveWork } from '../worktrees/save.js';
import { diskUse } from '../disk/measure.js';
import { ChatHistory } from '../desk/history.js';
import { nestDir } from '../home/home.js';
import {
  endFolder,
  filesLine,
  projectFolder,
  projectLeftOut,
  startFolder,
  type FolderStart,
} from '../history/project.js';
import { DISK_EVENTS } from '../ledger/ledger.js';
import { prepareDeps, settleDeps, stopServers, type PreparedDeps } from '../worktrees/deps.js';
import { readRecipe, recipePath, storeTable } from '../worktrees/recipe.js';
import {
  choiceOf,
  flowRunLive,
  handedFrom,
  prepareWorktree,
  removeWorktree,
  uncommitted,
  type PreparedWorktree,
} from '../worktrees/worktrees.js';

/** What starting a run needs: the runner's own, and the parts loader for adapters and abilities. */
export interface StartDeps extends RunnerDeps {
  loader: PartsLoader;
}

export interface TaskStart {
  task: TaskRow;
  /** The lane to run on: the task's own unless the lane picker chose another (FR-13.10). */
  lane?: string | undefined;
  /** Why this lane, when not the task's own (FR-09.09). */
  why?: string | undefined;
  /** On a fallback: the lanes tried before it and why each was skipped (FR-13.10, FR-13.11). */
  skipped?: readonly { lane: string; why: string }[] | undefined;
  /** The pool whose probe the run is, as the lane picker found it (the runner finds it too). */
  probe?: string | undefined;
  /** Told once the run has started, before its first turn (the dispatcher waits for it). */
  onStarted?: ((run: RunRow) => void) | undefined;
}

/** How a start went: the run's outcome, or the refusal that ended it before the tool started. */
export interface StartOutcome {
  run: RunRow;
  outcome?: RunOutcome;
  /** Why the start was refused (FR-09.18). */
  refused?: string;
}

/**
 * Ends a task's start `refused` before the tool starts (FR-09.18, ADR-0027 point 2): a run that
 * starts and ends at once, the task to `awaiting-assigner` with the reason; recorded once.
 */
export async function refuseStart(
  deps: Pick<StartDeps, 'ledger' | 'settings' | 'home'>,
  task: TaskRow,
  why: string,
  options: { lane?: string | undefined; why?: string | undefined } = {},
): Promise<StartOutcome> {
  const { ledger } = deps;
  const { agent, kind } = agentOfOwner(task.owner ?? '');
  const run = await ledger.startRun({
    task: task.id,
    lane: options.lane ?? task.lane ?? '',
    kind,
    agent,
    why: options.why ?? 'the task is queued',
    effort: await effortOfTask(deps.home, task, deps.settings.runs.effort),
  });
  await ledger.endRun(run.id, { reason: 'refused', task: 'awaiting-assigner', detail: { why } });
  return { run: (await ledger.run(run.id))!, refused: why };
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** True for a call of a flow script that an agent wrote: with its start, or as its latest change. */
export async function scriptByAgent(ledger: Ledger, task: TaskRow): Promise<boolean> {
  const entry = task.flowEntry === null ? undefined : await ledger.flowEntry(task.flowEntry);
  const state = entry === undefined ? undefined : await ledger.scriptState(entry.run);
  const changed = state?.edits.findLast((one) => one.patch.to !== undefined);
  return (changed ? changed.patch.byAgent : state?.options.byAgent) === true;
}

/** The run's agent and kind from a task's owner (FR-09.08, FR-09.20). */
export function agentOfOwner(owner: string): { agent: AgentRef; kind: RunKind } {
  if (owner.startsWith('bare:')) return { agent: 'bare', kind: 'task' };
  const ref = parseAgentRef(owner);
  if (!ref) throw new AppError(`a task's owner can't be ${owner}`);
  return { agent: owner as AgentRef, kind: ref.kind === 'process' ? 'process' : 'task' };
}

/** Whose start-up context it is. */
function contextAgent(agent: AgentRef): ContextAgent {
  const ref = parseAgentRef(agent);
  return ref ? { kind: ref.kind, name: ref.name } : { kind: 'bare' };
}

/** The adapter and program of a lane's tool, or why the lane can't run (no adapter, no program). */
export async function toolOf(
  deps: Pick<StartDeps, 'loader' | 'host' | 'settings' | 'env'>,
  lane: Lane,
): Promise<{ part: LoadedPart; program: ResolvedProgram } | string> {
  const resolution = await deps.loader.resolve('adapter', lane.tool);
  if (!resolution) {
    return `there's no adapter named "${lane.tool}"; add the tool with \`${COMMAND} create tool ${lane.tool}\``;
  }
  try {
    const plan = await callChecked(deps.host, resolution.part, 'detect', [], DetectPlanSchema);
    const yours = allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env);
    const program = resolveProgram(plan.program, yours);
    if (!program)
      return `${plan.program.command} isn't found; \`${COMMAND} doctor\` says how to fix it`;
    return { part: resolution.part, program };
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    return `its adapter failed: ${error.message}`;
  }
}

/** The kinds of need `needs` has that the lane's adapter can't turn on (FR-08.16), if any. */
async function unsupportedNeeds(
  deps: StartDeps,
  part: LoadedPart,
  needs: Needs,
): Promise<string | undefined> {
  const kinds = needKinds(needs);
  if (kinds.length === 0) return undefined;
  let supported: string[];
  try {
    supported = await callChecked(deps.host, part, 'supports', [], SupportsSchema);
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    return `its adapter failed: ${error.message}`;
  }
  const missing = kinds.filter((kind) => !supported.includes(kind));
  return missing.length === 0
    ? undefined
    : `its abilities need ${missing.join(', ')}, which ${part.manifest.name}'s adapter can't turn on`;
}

/** Where a task's run works when it has no worktree (DESIGN A3, P16 phase 2, P36 point 1). */
interface InFolder {
  /** Its project's own folder. */
  folder: string;
  /** The folder has version control (a git repository); file history records the run either way. */
  versionControl: boolean;
  /** Why it has no worktree, when its assigner named one (the choice is ignored with a note). */
  note?: string;
}

/**
 * Where a task's run works (P36 point 1): a task of a project with a folder works in that folder
 * itself, version control or not, with other tasks and sessions changing it at the same time. A
 * worktree is made only when the task's worktree choice is set (`fresh`, `own`, `mine`, `on:<task>`)
 * and the folder is a git repository; without version control a choice is ignored with a note. A
 * project with no folder, or whose folder is gone, refuses. Or why it can't start.
 */
export async function worktreeFor(
  deps: StartDeps,
  input: {
    task: TaskRow;
    agent: AgentRef;
    project: string | undefined;
  },
): Promise<{ worktree?: PreparedWorktree; inFolder?: InFolder } | { refused: string }> {
  if (input.project === undefined) return {};
  const folder = await projectFolder(deps.ledger, input.project);
  if (folder === undefined) {
    // A project's task never works in a scratch folder instead.
    const row = await deps.ledger.project(input.project);
    const fix = `\`${COMMAND} project set ${input.project} --path <folder>\` gives it one`;
    return {
      refused: row?.path
        ? `project ${input.project}'s folder ${row.path} isn't there; ${fix}`
        : `project ${input.project} has no folder; ${fix}`,
    };
  }
  const choice = await choiceOf(deps.ledger, input.task.id);
  const git = gitEnvOf(deps);
  const versionControl = await isGitRepo(git, folder);
  if (!versionControl) {
    const note =
      choice === undefined
        ? undefined
        : `project ${input.project}'s folder has no version control, so there's no worktree`;
    return { inFolder: { folder, versionControl, ...(note ? { note } : {}) } };
  }
  if (choice === undefined) return { inFolder: { folder, versionControl } };
  try {
    return await prepareWorktree(
      { ledger: deps.ledger, home: deps.home, git },
      {
        task: input.task.id,
        agent: input.agent,
        project: input.project,
        repo: folder,
        choice,
      },
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { refused: `its worktree couldn't be made: ${error.message}` };
  }
}

/**
 * What a run is told about inputs its brief names (P19 point 6): a suggestion, not a limit. It
 * reports blocked rather than search the disk for what isn't in its folder.
 */
const INPUTS_LINE =
  "If the files your brief names aren't in this folder, don't search elsewhere for them: hand in your report with STATUS blocked and say what is missing.";

/** The same for a step of a flow script, whose whole reply is its answer. */
const SCRIPT_INPUTS_LINE =
  "If the files you were told of aren't in this folder, don't search elsewhere for them: say what is missing and end with the line `ANSWER: blocked`.";

/** What a step of a flow script is told of the copy it works in (P74). */
function copyLines(worktree: PreparedWorktree): string[] {
  return [
    `You work in ${worktree.dir}, a copy of the project's folder as it was when the copy was made. Others may work in copies of their own; what you change here is joined with theirs later.`,
    "Change files only here, never in the project's own folder. Don't commit: what you leave here is taken as it is.",
    SCRIPT_INPUTS_LINE,
  ];
}

/** What a run's prompt says about its worktree. */
function worktreeLines(worktree: PreparedWorktree, from: string | undefined): string[] {
  const { row, base } = worktree;
  return [
    `You work in ${worktree.dir}, a worktree of project ${row.project}, on the branch ${row.branch}${base ? `, made from ${base.branch} at ${base.commit.slice(0, 12)}` : ''}.`,
    ...(worktree.how === 'handed over' && from
      ? [
          `It was handed over to this task from task ${shortId(from)}, with its uncommitted changes.`,
        ]
      : []),
    ...(worktree.how === 'own' ? ['It holds what earlier runs of this task left in it.'] : []),
    'Commit your work on this branch.',
    'When you hand in your report, anything you left uncommitted is committed on this branch for you and handed in with it, so it can be reviewed and merged.',
    INPUTS_LINE,
  ];
}

/**
 * Hands in a run's work as a commit (FR-06.21), as it ends with its report: what it left
 * uncommitted in its worktree is committed on the task's branch with the task's text as the
 * message, and the commit is one more output of its report. A run that committed everything itself
 * gets no extra commit; its branch's head is handed in (unless it's still the base), even when its
 * report named a `commit` or `pr`: the core's own row, branch and full sha, is the one diff, merge
 * and the console trust over an agent's free text. Its git calls run no hooks and sign nothing.
 */
export async function handInWork(
  deps: Pick<StartDeps, 'ledger' | 'home' | 'env' | 'settings' | 'notice'>,
  worktree: Pick<PreparedWorktree, 'row' | 'dir'>,
  task: TaskRow,
  run: string,
): Promise<Record<string, unknown>> {
  const git = gitEnvOf(deps);
  const dir = worktree.dir;
  // Without it git takes a repository the copy lies in for it, such as your own checkout.
  if (!existsSync(path.join(dir, '.git'))) throw new AppError('its .git is gone');
  const branch =
    (await gitOut(git, dir, ['rev-parse', '--abbrev-ref', 'HEAD'])) || worktree.row.branch;
  const title = task.title.trim() || `Task ${shortId(task.id)}`;
  const base = worktree.row.base;
  const saved = await saveWork(git, dir, {
    message: `${title}\n\n${PRODUCT_NAME} task ${task.id}, run ${run}`,
    base,
    identity: async () =>
      (await gitRun(git, dir, ['config', 'user.email'])).code === 0
        ? []
        : ['-c', `user.name=${PRODUCT_NAME}`, '-c', `user.email=${COMMAND}@localhost`],
  });
  const inner = {
    ...(saved.inner.length > 0 ? { inner_repos: saved.inner } : {}),
    ...(saved.unsaved.length > 0 ? { unsaved_repos: saved.unsaved, saved_in: dir } : {}),
    ...(saved.left.length > 0 ? { left_out: saved.left } : {}),
  };
  for (const name of saved.left) {
    deps.notice?.(`note: task ${shortId(task.id)}: ${leftOutWords(name)}`);
  }
  for (const name of saved.unsaved) {
    deps.notice?.(`note: task ${shortId(task.id)}: ${unsavedRepoWords(name, dir)}`);
  }
  if (saved.sha !== undefined) {
    return { commit_output: `${branch} ${saved.sha}`, committed: saved.files, ...inner };
  }
  const head = await gitOut(git, dir, ['rev-parse', 'HEAD']);
  if (base !== null && head === base) return inner;
  return { commit_output: `${branch} ${head}`, ...inner };
}

/** What a run's prompt says about working in its project's folder itself (DESIGN A3). */
function folderLines(project: string, place: InFolder, inputs = INPUTS_LINE): string[] {
  return [
    `You work in project ${project}'s own folder, ${place.folder}${place.note ? ` (${place.note})` : ''}, alongside its owner and other agents, who may change files there at the same time.`,
    ...(place.versionControl
      ? [
          "It has version control, but there's no branch or worktree for you: don't commit unless your brief says so. Every file you change, add or remove is recorded in file history with its earlier content, so it can be undone, and the list is added to your report.",
        ]
      : [
          'It has no version control: work in place. Every file you change, add or remove is recorded in file history with its earlier content, so it can be undone, and the list is added to your report; hand in the files you changed.',
        ]),
    inputs,
  ];
}

/** What a run of a task with no project is told: its scratch folder, and where files for you go. */
function scratchLines(folder: string, inputs = INPUTS_LINE): string[] {
  return [
    `You work in ${folder}, a scratch folder of your own: this task has no project folder.`,
    inputs,
  ];
}

/** The person whose `person.md` and `rules.md` a run of `agent` loads, if any (FR-01.09). */
async function personOf(deps: StartDeps, agent: AgentRef): Promise<string | undefined> {
  const ref = parseAgentRef(agent);
  if (!ref) return undefined;
  if (ref.kind === 'person') return ref.name;
  return (await holds(deps.ledger, agent)).as?.name;
}

/** A loaded file as the `run.context` row keeps it. */
interface KeptFile {
  layer: number;
  path: string;
  from: string;
  hash: string;
  /** Its characters, for the biggest files past the soft limit (P09 point 0.11). */
  chars?: number;
  /** Only listed, for the agent to open (FR-01.12). */
  listed?: true;
}

function keptFiles(context: StartupContext): KeptFile[] {
  const kept = (file: LoadedFile): KeptFile => ({
    layer: file.layer,
    path: file.path,
    from: file.from,
    hash: file.hash,
    chars: file.chars,
  });
  return [
    ...context.files.map(kept),
    ...context.notes.map((note): KeptFile => ({ ...kept(note), listed: true })),
  ];
}

function keptOf(body: Record<string, unknown> | undefined): KeptFile[] {
  const files = body?.files;
  if (!Array.isArray(files)) return [];
  return files.filter(
    (file): file is KeptFile =>
      typeof file === 'object' &&
      file !== null &&
      typeof (file as KeptFile).path === 'string' &&
      typeof (file as KeptFile).hash === 'string',
  );
}

/**
 * The files and notes of `now` that are new or changed since `before` (FR-09.09); undefined when the run
 * starts fresh (P06 point 0.22): the brief changed, or one of these is new, gone or different:
 * everyone's or the project's `rules.md`, the person's `person.md` or `rules.md`, their
 * `rules.md` in the project.
 */
export function changedSince(
  before: Record<string, unknown> | undefined,
  now: { files: readonly LoadedFile[]; notes: readonly Note[]; briefHash: string },
  person: string | undefined,
  project: string | undefined,
  kept = false,
): { files: LoadedFile[]; notes: Note[] } | undefined {
  if (!before || before.brief_hash !== now.briefHash) return undefined;
  const old = new Map(keptOf(before).map((file) => [`${file.from}:${file.path}`, file.hash]));
  for (const file of rulesFiles(person, project)) {
    const was = old.get(`folder:${file}`);
    // A kept conversation that comes to another project gets that project's rules now.
    if (kept && was === undefined) continue;
    const is = now.files.find((one) => one.from === 'folder' && one.path === file)?.hash;
    if (was !== is) return undefined;
  }
  const changed = (file: LoadedFile): boolean => old.get(`${file.from}:${file.path}`) !== file.hash;
  return { files: now.files.filter(changed), notes: now.notes.filter(changed) };
}

/**
 * The files of `before` that aren't among `now`'s (FR-09.09, P09 point 0.9): dropped, shared or
 * promoted lessons, or files left out since, which no longer apply.
 */
export function removedSince(
  before: Record<string, unknown> | undefined,
  now: { files: readonly LoadedFile[]; notes: readonly Note[] },
): KeptFile[] {
  const is = new Set([...now.files, ...now.notes].map((file) => `${file.from}:${file.path}`));
  return keptOf(before).filter((file) => !is.has(`${file.from}:${file.path}`));
}

/** A loaded file as it is now, labelled as the context labels it (P09 point 0.8). */
function fileText(home: string, file: LoadedFile): string {
  try {
    const text = readFileSync(file.abs ?? path.join(home, ...file.path.split('/')), 'utf8');
    return renderFile(file, text.replace(/\r\n/g, '\n'), true);
  } catch {
    return `### ${file.path} (layer ${file.layer})\n\n(it could not be read)`;
  }
}

/** A section of a prompt, or nothing when it has no lines. */
function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`## ${title}`, '', ...lines, ''];
}

/** What changed in what the agent was given since `before`, as prompt sections. */
function changeSections(
  home: string,
  before: Record<string, unknown> | undefined,
  context: StartupContext,
  changed: { files: LoadedFile[]; notes: Note[] },
): string[] {
  // Dropped, shared or promoted lessons no longer apply; a moved one is new at its new path.
  const removed = removedSince(before, context);
  return [
    ...section(
      'Files that changed since your last run',
      changed.files.flatMap((file) => [fileText(home, file), '']),
    ),
    ...section(
      'Notes that are new or changed: open the ones your job touches',
      changed.notes.length === 0
        ? []
        : [...changed.notes.map(noteLine), '', `They are in ${home}.`],
    ),
    ...section(
      'Files that no longer apply',
      removed.map((file) => `- no longer applies: ${file.path} (layer ${file.layer})`),
    ),
  ];
}

/** The answers to a task's requests since its last run (FR-10.19), as prompt lines. */
async function answerLines(deps: StartDeps, task: string): Promise<string[]> {
  return (await deps.ledger.answersFor(task)).map(
    (request) =>
      `- You asked ${request.addressee}: ${request.question}\n  The answer (from ${request.answeredBy ?? request.addressee}): ${request.answer ?? ''}`,
  );
}

/**
 * The items a run on `lane` may be handed. One about a project whose companies leave the lane out
 * fails, and its sender hears why; its text goes nowhere.
 */
async function allowedItems(
  ledger: Ledger,
  lane: { name: string; vendor: string; run_by?: string | undefined },
  items: readonly InboxItem[],
): Promise<InboxItem[]> {
  const out: InboxItem[] = [];
  for (const item of items) {
    const project = await projectOfItem(ledger, item);
    const not = project ? outsiders(await allowedCompanies(ledger, project), lane) : [];
    if (not.length === 0) out.push(item);
    else {
      await ledger.failItem(
        item,
        `item ${shortId(item.id)} for ${item.recipient} is about project ${project}, which ${not.join(' and ')} may not see (model ${lane.name})`,
      );
    }
  }
  return out;
}

/** Items for the run as prompt lines, each with its sender. */
async function itemLines(deps: StartDeps, items: readonly InboxItem[]): Promise<string[]> {
  const lines: string[] = [];
  for (const item of items) {
    // A message from a run shows it, so `message --run` can answer (P33 point 3).
    const run = item.kind === 'message' && item.byRun ? ` (run ${shortId(item.byRun)})` : '';
    // A question from an agent you started (P38 point 3): how to answer it comes with it.
    const asked = item.kind === 'request' && item.request !== null ? item.request : undefined;
    const how =
      asked === undefined
        ? ''
        : ` (question ${shortId(asked)}: answer it with \`${COMMAND} answer ${shortId(asked)} "<answer>"\`, or pass it up with \`${COMMAND} answer ${shortId(asked)} --up\`)`;
    lines.push(
      `- From ${item.sender}${run}${how}: ${await itemText(deps.ledger, item, deps.settings)}`,
    );
  }
  return lines;
}

/**
 * A summary of a task's earlier runs (FR-09.09, FR-13.10), built from the ledger with no model
 * call: each run's lane, effort, end reason and report, and the answers and messages it was given.
 */
export async function earlierRuns(deps: StartDeps, task: string): Promise<string[]> {
  const { ledger } = deps;
  const lines: string[] = [];
  for (const run of await ledger.runs(task)) {
    if (run.state !== 'ended') continue;
    const report = await ledger.report(run.id);
    const parts = [
      `- Run ${shortId(run.id)} on ${run.lane}${run.effortUsed ? ` at ${run.effortUsed}` : run.effort ? ` at ${run.effort}` : ''} ended ${run.endReason ?? 'without a reason'}`,
    ];
    if (report) {
      parts.push(`  It reported ${report.status ?? '?'}: ${report.summary ?? ''}`);
      if (report.unsure && report.unsure !== 'none') parts.push(`  Unsure: ${report.unsure}`);
      if (report.next && report.next !== 'none') parts.push(`  Next: ${report.next}`);
    }
    // The files it changed in its project's folder, as the harness listed them (P16 phase 2).
    const files = report?.files ?? (await ledger.runFiles(run.id));
    if (files) parts.push(`  Files it changed: ${filesLine(files)}`);
    lines.push(parts.join('\n'));
  }
  for (const request of (await ledger.requests({ task })).reverse()) {
    if (request.state !== 'answered') continue;
    lines.push(
      `- Asked ${request.addressee}: ${request.question}\n  Answer: ${request.answer ?? ''}`,
    );
  }
  return lines;
}

/** What a later turn ends with; below a shell (P22) the report is the reply's last block. */
function carryOn(level: ToolLevel, flowStep = false): string {
  if (flowStep)
    return 'Carry on with the step, and end your reply with the answer block when it is done.';
  return hasShell(level)
    ? `Carry on with the task, and hand in your report with \`${REPORT_USAGE}\` when it's done.`
    : "Carry on with the task, and end your reply with the report block when it's done.";
}

/** Starts a run of `input.task` and runs it to its end (P06 phase 6). */
export async function startTask(deps: StartDeps, input: TaskStart): Promise<StartOutcome> {
  const { ledger, settings } = deps;
  const task = input.task;
  if (task.owner === null || task.goal === null) {
    throw new AppError(`task ${task.id} isn't a goal's task with an owner`);
  }
  const { agent, kind } = agentOfOwner(task.owner);
  const laneName = input.lane ?? task.lane ?? '';
  const effort: Effort = await effortOfTask(deps.home, task, settings.runs.effort);
  let lanes: LanesFile;
  try {
    lanes = (await readLanes(deps.home)).file;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    lanes = { lanes: {}, pools: {} };
  }
  const lane = lanes.lanes[laneName];

  const refuse = async (why: string): Promise<StartOutcome> => {
    const result = await refuseStart(deps, task, why, { lane: laneName, why: input.why });
    input.onStarted?.(result.run);
    return result;
  };

  const registry = await ledger.agents();
  const projects = new Set((await ledger.projects()).map((project) => project.name));
  const agents: AgentInfo[] = await loadAgents({
    home: deps.home,
    lanes,
    registry,
    projects,
    loader: deps.loader,
  });
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  const named = (key: 'abilities' | 'credentials'): string[] | undefined => {
    const own = created[key];
    const inBrief = (created.brief as Record<string, unknown> | undefined)?.[key];
    const value = Array.isArray(own) ? own : Array.isArray(inBrief) ? inBrief : undefined;
    return value?.filter((one): one is string => typeof one === 'string');
  };
  const abilities = named('abilities');
  const credentials = named('credentials');
  // The tool level and base (P22): the task's own, else its person's, else the settings'; then
  // what the lane's tool can trim. `used` is what the run gets, `honoured` whether it was honoured.
  // A list no level covers is refused, never run with more than was asked.
  let asked: Asked;
  try {
    asked = askedOf(created);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  let wanted = wantedOf(
    asked,
    agents.find((one) => one.ref === agent)?.person?.tools,
    settings.runs.tools,
  );
  // The checks of point 0.5 again, since limits change (ADR-0027 point 2).
  const problems = await assignmentProblems(
    { ledger, home: deps.home, lanes, agents, loader: deps.loader },
    {
      // A flow's step is given out by whoever started the flow, with that one's limits (P74).
      assigner: await ledger.assignedBy(task),
      chain: task.chain,
      links: await linksOf(ledger, task),
      laneByAssigner: await ledger.taskLanePicked(task.id),
      owner: task.owner,
      lane: laneName,
      effort,
      project: task.project,
      ...(agent === 'bare' && abilities ? { abilities } : {}),
      ...(agent === 'bare' && credentials ? { credentials } : {}),
    },
  );
  if (problems.length > 0) return refuse(problems.map((problem) => problem.why).join('; '));
  const tool = await toolOf(deps, lane!);
  if (typeof tool === 'string') return refuse(`lane ${laneName} can't run: ${tool}`);
  const trim = await trimOf(deps.host, tool.part);
  const toolTitle =
    (tool.part.manifest.sections.adapter as { tool?: string } | undefined)?.tool ?? lane!.tool;
  // A built-in review (`review = "built-in"`): the tool's own reviewer, asked for only when one is.
  let reviewer: Reviewer | undefined;
  const reviewerHere = async (): Promise<Reviewer> => (reviewer ??= await reviewerOf(deps, tool));
  // A flow's entry task: its step's brief, its inputs and its answer block (P26 point 3).
  const plan = await entryPlan(ledger, deps.home, task, {
    git: gitEnvOf(deps),
    review: async (step, file, empty) => {
      const found = await reviewerHere();
      const form = repliesToScript(step) ? 'script' : 'flow';
      return {
        ask: reviewAsk({ reviewer: found, file, empty, effort, form }),
        reads: found?.reads === true,
      };
    },
  });
  const builtIn = plan ? plan.step.review !== undefined : created.review === BUILT_IN;
  /** What the review run is, and a job's own part of the brief. */
  let look: Look | undefined;
  let jobAsk = '';
  if (builtIn) {
    const found = await reviewerHere();
    let empty = plan?.emptyChange === true;
    let shas: string[] = [];
    const form = !plan ? 'job' : repliesToScript(plan.step) ? 'script' : 'flow';
    if (!plan) {
      const change = await jobChange({ ledger, home: deps.home, git: gitEnvOf(deps) }, task);
      const dir = runDirs(deps.home, task.id).dir;
      const file = path.join(dir, 'changes.diff');
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `${change.diff}\n`, 'utf8');
      empty = change.diff === '';
      shas = change.shas;
      jobAsk = reviewAsk({ reviewer: found, file, empty, effort, form });
    }
    look = {
      line: reviewLine(toolTitle, found),
      form,
      reads: found?.reads === true,
      empty,
      shas,
    };
    // It only reads, whatever the step or person may do; said, so nobody is surprised.
    if (wanted.tools !== 'read') {
      deps.notice?.(
        wanted.tools === 'none'
          ? 'note: a built-in review has to read, so its tools are raised from none to read'
          : `note: a built-in review changes no file, so its tools are read, not ${wanted.tools}`,
      );
    }
    wanted = { ...wanted, tools: 'read', ...(found?.reads ? { base: 'full' as const } : {}) };
    deps.notice?.(`note: ${look.line}`);
  }
  let used = usedOf(wanted, trim);
  if (look && used.tools !== 'read') {
    deps.notice?.(
      `note: ${toolTitle} can't limit its tools, so nothing stops this reviewer from changing files`,
    );
  }
  // A step given its inputs as files must be able to read them: raised to read (P26 point 4).
  if (plan?.brief.raisedToRead === true && raisedToRead(used.tools) !== used.tools) {
    used = { ...used, tools: raisedToRead(used.tools) };
  }
  const slim = used.base === 'slim';
  // The slim prompt, or a `--base` file's text in its place (P22); a file that vanished since
  // `assign` checked it falls back to the slim prompt, with a notice.
  let baseBody: string | undefined;
  // Only the built-in slim prompt holds the report block; a file of yours may not, so its run gets
  // the whole block in its first prompt.
  let builtInSlim = false;
  if (slim) {
    const file = wanted.baseFile === undefined ? undefined : baseFileText(wanted.baseFile);
    if (typeof file === 'string') baseBody = file;
    else {
      builtInSlim = true;
      if (file)
        deps.notice?.(
          `note: base file ${wanted.baseFile} can't be read (${file.problem}); using the slim prompt`,
        );
      baseBody = plan ? flowSlimPrompt(used.tools, plan.step) : slimPrompt(used.tools);
    }
  }

  const taskBrief = plan ? plan.brief.text : ((await ledger.brief(task.id))?.text ?? task.title);
  const brief = jobAsk === '' ? taskBrief : `${taskBrief.trimEnd()}\n\n${jobAsk}`;
  const briefHash = sha256(brief);
  const runAbilities =
    agent === 'bare'
      ? (abilities ?? [])
      : (agents.find((one) => one.ref === agent)?.[kind === 'process' ? 'process' : 'person']
          ?.abilities ?? []);
  const project = task.project ?? undefined;
  // Its abilities turned on (P08 point 0.4): a missing program or required credential refuses.
  const needs = await prepareNeeds(
    {
      ledger,
      loader: deps.loader,
      env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
    },
    {
      agent,
      abilities: runAbilities,
      project,
      ...(agent === 'bare' ? { credentials: credentials ?? [] } : {}),
    },
  );
  if ('refused' in needs) return refuse(needs.refused);
  const unsupported = await unsupportedNeeds(deps, tool.part, needs.prepared.needs);
  if (unsupported) return refuse(`lane ${laneName} can't run it: ${unsupported}`);
  // Its browser (ADR-0016): the pinned one, clean or with the sites its agent is granted.
  /** Its browser copy's lease, when it works in one. */
  let copyHeld: string | undefined;
  if (needs.prepared.needs.browser) {
    const browser = await prepareBrowser(deps, {
      agent,
      needs: needs.prepared.needs,
      task: task.id,
    });
    if ('refused' in browser) return refuse(browser.refused);
    needs.prepared.browser = browser.browser;
    // A granted agent's task works in its own copy of the profile, holding only those logins.
    if (browser.browser.sites.length > 0) {
      const pinned = browser.browser.browser;
      const copy = await prepareCopy(
        {
          ledger,
          home: deps.home,
          driver: (deps.browserDriver ?? ((one) => playwrightDriver(one.core)))(pinned),
          browser: pinned,
        },
        { task: task.id, sites: browser.browser.sites },
      );
      if ('refused' in copy) return refuse(copy.refused);
      copyHeld = copyLease(task.id);
    }
  }
  // Its credentials (P08 point 0.7): held, in scope, allowed for the lane's vendor, with a value.
  await deps.credentials?.refresh();
  const given = await runCredentials(
    { ledger, home: deps.home, values: deps.credentials },
    {
      agent,
      project,
      vendor: lane!.vendor,
      runBy: lane!.run_by,
      ...(agent === 'bare' ? { named: credentials ?? [] } : {}),
    },
  );
  if ('refused' in given) return refuse(given.refused);
  // Its worktree (P08 point 0.8): made, its own, handed over, or the person's.
  const place = await worktreeFor(deps, { task, agent, project });
  if ('refused' in place) return refuse(place.refused);
  const worktree = place.worktree;
  const inFolder = place.inFolder;
  // The project's setup recipe for its worktree (P08 point 0.9): stores, shared folders, copies.
  const recipe = worktree ? await readRecipe(deps.home, worktree.row.project) : undefined;
  let made: PreparedDeps | undefined;
  const madeLines: string[] = [];
  if (worktree && recipe && 'recipe' in recipe) {
    try {
      made = prepareDeps({
        home: deps.home,
        project: worktree.row.project,
        repo: worktree.row.repo,
        worktree: worktree.dir,
        recipe: recipe.recipe,
        table: await storeTable(deps.loader, project),
        given: given.credentials.files,
        sources: given.credentials.sources,
      });
    } catch (error) {
      // A link or copy the file system refused: the run goes on without it, told why.
      madeLines.push(
        `the setup recipe couldn't be applied in full: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const recipeLines =
    recipe && 'problem' in recipe
      ? [
          `The project's setup recipe (${recipePath(worktree!.row.project)}) doesn't parse, so it was left out: ${recipe.problem}`,
        ]
      : [...(made?.lines ?? []), ...madeLines];
  const serversStop = recipe && 'recipe' in recipe ? recipe.recipe.servers?.stop : undefined;
  const repo = worktree
    ? repoOfWorktree(worktree)
    : inFolder
      ? repoOfFolder(inFolder.folder)
      : undefined;
  // What it gets of your own setup (`own_setup`): the job's, the agent's, the project's, everyone's.
  const reach = used.tools === 'none' ? 'none' : hasShell(used.tools) ? 'commands' : 'files';
  const ownOf = async (setting: OwnSetup): Promise<OwnPlan> =>
    ownForRun({
      host: deps.host,
      loader: deps.loader,
      ledger,
      setting,
      adapter: lane!.tool,
      level: used.tools,
      homedir: deps.homedir,
      env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
      yours: deps.env,
      credentials: given.credentials.known,
      repo,
      project,
      lane: lane!,
    });
  const inForce = { agent: task.owner, project, everywhere: settings.runs.ownSetup };
  const said = await ownSetupOf(deps, { ...inForce, task: task.id });
  let own = await ownOf(said);
  // A script an agent gave can take from it, not add to it: the job goes on with what is in force.
  const now = await ownSetupOf(deps, inForce);
  if (!staysWithin(said, now) && (await scriptByAgent(ledger, task))) {
    const plan = await ownOf(now);
    const more = beyond(own, plan);
    if (more.length > 0) {
      const named = more.length > 5 ? [...more.slice(0, 5), `${more.length - 5} more`] : more;
      const why = `${named.join(', ')}: an agent wrote this flow, and only you can add to what a job gets of your own setup`;
      own = { ...plan, without: [...plan.without, why] };
    }
  }
  // A skill of yours with the built-in reviewer's name would stand in for it.
  const reviewSkill = look ? reviewer?.skill : undefined;
  if (
    reviewSkill !== undefined &&
    [...own.skills, ...own.native].some((one) => one.name.toLowerCase() === reviewSkill)
  ) {
    deps.notice?.(
      `note: you have a ${reviewSkill} of your own, which would stand in for the built-in one, so this review runs without your setup`,
    );
    own = await ownOf('none');
  }
  for (const line of [...own.without, ...own.stays]) deps.notice?.(`note: ${line}`);
  const context = await buildContext(ledger, {
    home: deps.home,
    agent: contextAgent(agent),
    ...(project === undefined ? {} : { project }),
    brief,
    own: {
      skills: skillsSection(own.skills, settings.context.listLines),
      note: ownNote(own),
      toolReads: own.toolReads,
    },
    lane: { name: laneName, vendor: lane!.vendor, run_by: lane!.run_by },
    ...(repo ? { repo } : {}),
    instructionFiles: await declaredInstructionFiles(deps.loader),
    abilities: { parts: await deps.loader.effective('ability', project), own: runAbilities },
    reach,
    listLines: settings.context.listLines,
  });

  // Resume or fresh (FR-09.09, P06 point 0.22). A review always looks afresh.
  const previous = look
    ? undefined
    : (await ledger.runs(task.id)).filter((run) => run.state === 'ended').at(-1);
  let resume: RunRequest['resume'];
  let resumedFrom: string | undefined;
  /** The folder a flow entry's resumed session lives in, when it isn't the task's own (P27 point 5). */
  let resumeFolder: string | undefined;
  // A person that is on takes the task in its kept conversation (P57), as that session's next turn.
  const kept = look ? undefined : await keptOfTask(ledger, task);
  /** What came for the task, and for the conversation it goes on in. */
  const waiting = async (): Promise<InboxItem[]> =>
    allowedItems(ledger, { ...lane!, name: laneName }, [
      ...(await ledger.itemsForTask(task.id)),
      ...(kept ? await keptItems(ledger, kept) : []),
    ]);
  const items = await waiting();
  const answers = await answerLines(deps, task.id);
  const messages = await itemLines(deps, items);
  const rested = previous ? await ledger.restsOf(previous.id) : [];
  const news = await newsLines(ledger, rested, task.id);
  await seeOdd(ledger, rested, task.id);
  const goesOn = kept ? await keptSession(ledger, deps.home, kept, laneName) : undefined;
  /** Another task's turn in the same conversation: it gets this task's whole brief. */
  const newTask = goesOn !== undefined && 'run' in goesOn && previous?.id !== goesOn.run;
  if (
    !newTask &&
    !(goesOn && 'fresh' in goesOn) &&
    previous?.session &&
    previous.lane === laneName
  ) {
    const before = await ledger.runContext(previous.id);
    const changed = changedSince(
      before,
      { files: context.files, notes: context.notes, briefHash },
      await personOf(deps, agent),
      project,
    );
    if (changed) {
      resumedFrom = previous.id;
      // A retry of a flow entry that itself resumed a session keeps that session's folder.
      if (plan && typeof before?.folder === 'string' && before.folder !== task.id) {
        resumeFolder = before.folder;
      }
      resume = {
        session: previous.session,
        totals: await ledger.usageTotals(previous.id),
        message: [
          'Your task goes on in this session; your brief is unchanged.',
          '',
          ...section('News of your helpers', news),
          ...changeSections(deps.home, before, context, changed),
          ...section('Answers to your requests', answers),
          ...section('Messages for you', messages),
          carryOn(used.tools, plan !== undefined),
        ].join('\n'),
      };
    }
  }
  // A loop back into a flow step resumes the step's earlier session, in that run's kept folder
  // (P27 point 5); when it can't, the step starts fresh with its full brief, and says so.
  let freshWhy: string | undefined;
  if (!resume && plan && !look) {
    const entries = await ledger.flowEntries(plan.run.id);
    // A turn of a script's conversation goes on in the session of the turn before (P74).
    const saying = plan.step.call?.kind === 'say' ? plan.step.call : undefined;
    const back =
      saying === undefined
        ? resumedEntry(plan.flow, entries, plan.entry)
        : entries.find((one) => one.id === plan.entry.carriedFrom);
    if (back) {
      const last = (await ledger.runs(back.task)).filter((run) => run.state === 'ended').at(-1);
      const before = last ? await ledger.runContext(last.id) : undefined;
      const folder = typeof before?.folder === 'string' ? before.folder : back.task;
      if (!last?.session) freshWhy = 'the earlier entry has no session';
      else if (last.lane !== laneName) freshWhy = `the earlier entry ran on lane ${last.lane}`;
      else if (!existsSync(runDirs(deps.home, folder).dir)) {
        freshWhy = "the earlier entry's folder is gone";
      } else {
        const was = (before?.flow_inputs ?? {}) as Record<string, string>;
        // Its brief always differs, so only the files count (as for a retried task).
        const given = String(before?.brief_hash);
        const changed = changedSince(
          before,
          { files: context.files, notes: context.notes, briefHash: given },
          await personOf(deps, agent),
          project,
        );
        if (changed === undefined) freshWhy = 'its rules changed since the earlier entry';
        else {
          resumeFolder = folder;
          resumedFrom = last.id;
          resume = {
            session: last.session,
            totals: await ledger.usageTotals(last.id),
            message:
              saying !== undefined
                ? [
                    sayText(saying, { doubts: plan.doubts }),
                    ...changeSections(deps.home, before, context, changed),
                  ]
                    .join('\n')
                    .trim()
                : resumeBrief({
                    step: plan.step,
                    changed: changedInputs(plan.inputs, plan.hashes, was),
                    inlineMax: INLINE_MAX_BYTES,
                    files: changeSections(deps.home, before, context, changed).join('\n').trim(),
                    reportLines: flowReportLines(used.tools, plan.step),
                  }),
          };
        }
      }
    }
  }
  if (freshWhy !== undefined) {
    deps.notice?.(`note: step ${plan?.step.id ?? ''} starts fresh, not resumed: ${freshWhy}`);
  }
  const earlier = await earlierRuns(deps, task.id);
  let keptBefore: Record<string, unknown> | undefined;
  let keptChanged: ReturnType<typeof changedSince>;
  if (kept && goesOn && 'run' in goesOn && newTask) {
    keptBefore = await ledger.runContext(goesOn.run);
    // The brief is another one each time, so only the files count.
    const given = String(keptBefore?.brief_hash);
    keptChanged = changedSince(
      keptBefore,
      { files: context.files, notes: context.notes, briefHash: given },
      await personOf(deps, agent),
      project,
      true,
    );
    if (keptChanged === undefined) freshWhy = 'its rules changed';
  } else if (goesOn && 'fresh' in goesOn && !resume) freshWhy = goesOn.fresh;
  /** What a new session of a kept conversation is told of the one before it. */
  const soFar = kept && !resume && keptChanged === undefined ? await keptSoFar(ledger, kept) : [];
  const files =
    trim.lists === false && (used.tools === 'read' || used.tools === 'edit') && project
      ? await fileListLines(gitEnvOf(deps), worktree?.dir ?? inFolder?.folder ?? '')
      : [];
  // The owner's ready ways of working, for a job of its own (P74); a flow says itself what it takes in.
  const ready =
    plan === undefined && kind === 'task' && task.kind !== 'ask' && project !== undefined
      ? partsSection(partsFor(deps.home, project), hasShell(used.tools))
      : [];
  /** The first prompt: of a resumed session, without what that session holds. */
  const promptFor = async (resumed: boolean): Promise<string> =>
    `${[
      brief.trimEnd(),
      '',
      ...section('What you did so far, in an earlier session', resumed ? [] : soFar),
      ...section('Who else is on', kept ? await othersOn(ledger, kept) : []),
      ...section('What earlier runs of this task did', resumed ? [] : earlier),
      ...section('News of your helpers', resumed ? [] : news),
      ...section('Answers to your requests', resumed ? [] : answers),
      ...section('Messages for you', resumed ? [] : messages),
      ...section(
        'Your worktree',
        worktree && !resumed
          ? [
              ...(plan?.step.call !== undefined
                ? copyLines(worktree)
                : worktreeLines(worktree, handedFrom(await choiceOf(ledger, task.id)))),
              ...recipeLines,
            ]
          : [],
      ),
      ...section(
        'Your folder',
        resumed
          ? []
          : inFolder && project
            ? folderLines(project, inFolder, plan?.step.call && SCRIPT_INPUTS_LINE)
            : !worktree && project === undefined
              ? scratchLines(
                  runDirs(deps.home, task.id).work,
                  plan?.step.call && SCRIPT_INPUTS_LINE,
                )
              : [],
      ),
      ...section('The files', resumed ? [] : files),
      ...section('Ready parts', resumed ? [] : ready),
      // How to end, on every first prompt at every level and base (P22).
      ...section(
        'How to report',
        // antctl reads this reviewer's answer itself: there is nothing for it to hand in.
        look?.reads
          ? []
          : plan
            ? flowReportLines(used.tools, plan.step)
            : reportLines(used.tools, builtInSlim),
      ),
    ]
      .join('\n')
      .trimEnd()}\n`;
  const prompt = await promptFor(resume !== undefined);
  if (resume) resume.prompt = await promptFor(false);
  if (kept && goesOn && 'run' in goesOn && keptChanged) {
    resumedFrom = goesOn.run;
    resume = {
      session: goesOn.session,
      totals: await ledger.usageTotals(goesOn.run),
      message: [
        'A new task for you. What was said before in this conversation still holds; this task has its own brief, folder and report.',
        '',
        ...changeSections(deps.home, keptBefore, context, keptChanged),
        prompt,
      ].join('\n'),
      prompt,
    };
  }
  if (kept) resumeFolder = kept.id;

  let started: RunRow | undefined;
  // The worktree's owner lease, held by the run's launcher while it works there (FR-11.21).
  let leaseHolder: ProcessId | undefined;
  // The folder as the run found it, when file history records the run (no version control).
  let folderStart: FolderStart | undefined;
  // The looks at a version-controlled folder, as a main session's are (P36 point 1): when the run
  // starts, after each turn and when it ends.
  let folderLook: ChatHistory | undefined;
  const startLook = async (run: RunRow): Promise<void> => {
    folderLook = new ChatHistory({
      ledger,
      home: deps.home,
      nest: nestDir(deps.env, deps.homedir, inFolder!.folder),
      env: deps.env,
      run: run.id,
      space: inFolder!.folder,
      settings: () => settings,
      log: (line) => deps.notice?.(`note: ${line}`),
    });
    await folderLook.baseline();
  };
  /** Copies the folder into file history's store as the run starts (P16 phase 2). */
  const startHistory = async (run: RunRow): Promise<void> => {
    const begun = await startFolder(deps.home, {
      project: project!,
      folder: inFolder!.folder,
      leftOut: await projectLeftOut(deps.home, project!, settings),
      capBytes: settings.history.maxFileBytes,
      budgetBytes: settings.disk.budgetBytes,
      used: async () => (await diskUse(ledger, deps.home)).total,
    });
    folderStart = begun.start;
    if (begun.notice) {
      deps.notice?.(`note: ${begun.notice}`);
      await ledger.recordHarness(
        DISK_EVENTS.notCopied,
        {
          task: task.id,
          run: run.id,
          project,
          budget: settings.disk.budgetBytes,
          why: begun.notice,
        },
        { tell: 'you', kind: 'notice' },
      );
    }
  };
  // What a folder without version control changed, read once: the run's end records it (P16), and
  // a missing report is written from it (P19 point 10).
  let folderFiles: { turns: number; files: Awaited<ReturnType<typeof endFolder>> } | undefined;
  // Kept only for the turn it was read after: a later turn, e.g. after a redo (P19 point 10) or a failed
  // check (P71), has the folder read again.
  const endedFolder = async (
    run: RunRow,
    turns: number,
  ): Promise<Awaited<ReturnType<typeof endFolder>>> =>
    folderFiles?.turns === turns
      ? folderFiles.files
      : endFolder(ledger, deps.home, folderStart!, { run: run.id, turn: turns });
  // The worktree's HEAD as this run starts: earlier runs' commits in a reused worktree aren't its work.
  let headAtStart: string | undefined;
  const noteStartHead = async (): Promise<void> => {
    if (worktree) headAtStart = await gitOut(gitEnvOf(deps), worktree.dir, ['rev-parse', 'HEAD']);
  };
  /**
   * What the run left behind when it gave no report (P19 point 10): in a worktree its commit or its
   * uncommitted changes (the hand-in commits them), in a folder without version control its changed
   * files. Undefined when there is none, and the run is asked for its report as before.
   */
  const workSeen = async (run: RunRow, turns: number): Promise<string | undefined> => {
    if (worktree) {
      const git = gitEnvOf(deps);
      const changes = await uncommitted({ ledger, home: deps.home, git }, worktree.dir);
      const branch =
        (await gitOut(git, worktree.dir, ['rev-parse', '--abbrev-ref', 'HEAD'])) ||
        worktree.row.branch;
      const head = await gitOut(git, worktree.dir, ['rev-parse', 'HEAD']);
      const base = headAtStart || worktree.row.base;
      const committedFiles =
        base !== null && head !== '' && head !== base
          ? (await gitOut(git, worktree.dir, ['diff', '--name-only', base, head]))
              .split(/\r?\n/)
              .filter((line) => line !== '')
          : [];
      const dirty = changes
        .map((line) => line.replace(/^\s*\S{1,2}\s+/, '').trim())
        .filter((line) => line !== '');
      const files = [...new Set([...committedFiles, ...dirty])];
      if (files.length === 0) return undefined;
      const listed = files.slice(0, 20).join(', ');
      const more = files.length > 20 ? `, and ${files.length - 20} more` : '';
      return (
        `${PRODUCT_NAME} wrote this report: the run ended its turn without one. Its work is on branch ${branch}` +
        `${committedFiles.length > 0 ? ` (committed ${head.slice(0, 12)})` : ''}` +
        `${changes.length > 0 ? `; what it left uncommitted is committed for it` : ''}. ` +
        `Files changed: ${listed}${more}.`
      );
    }
    if (folderLook) {
      await folderLook.look(turns);
      const files = folderLook.recorded();
      if (files.length === 0) return undefined;
      return (
        `${PRODUCT_NAME} wrote this report: the run ended its turn without one. ` +
        `Files changed in the shared folder while it ran (may not be this agent's): ${filesLine(files)}.`
      );
    }
    if (folderStart) {
      const files = await endedFolder(run, turns);
      if (files.length === 0) return undefined;
      folderFiles = { turns, files };
      return (
        `${PRODUCT_NAME} wrote this report: the run ended its turn without one. ` +
        `Files changed in the shared folder while it ran (may not be this agent's): ${filesLine(files)}.`
      );
    }
    return undefined;
  };
  const atEnd = async (ended: {
    run: RunRow;
    turns: number;
    reason: EndReason;
  }): Promise<Record<string, unknown>> => {
    const out: Record<string, unknown> = {};
    // Its work handed in as a commit with its report (FR-06.21); without one, the changes stay in
    // the worktree for the task's next run. A commit that fails is said, never fails the run.
    if (worktree && ended.reason === 'report') {
      try {
        Object.assign(out, await handInWork(deps, worktree, task, ended.run.id));
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        out.commit_failed = why;
        out.saved_in = worktree.dir;
        deps.notice?.(
          `note: task ${shortId(task.id)}'s work is ${notSavedWords({ why, dir: worktree.dir })}`,
        );
      }
    }
    // The recipe's `[servers] stop` as the run ends, in its worktree, with no shell (ADR-0013 §7).
    if (worktree && serversStop) {
      out.servers_stop = await stopServers(serversStop, worktree.dir, {
        ...NO_PROMPT_ENV,
        ...allowedEnvironment(settings.runs.baseEnvironment, deps.env),
        ...LONG_PATHS_ENV,
        ...made?.env,
      });
    }
    // What it changed in its project's folder: recorded as its, listed for its report.
    if (folderLook) {
      await folderLook.final(ended.turns);
      out.files = folderLook.recorded();
    }
    if (folderStart) {
      out.files = await endedFolder(ended.run, ended.turns);
    }
    return out;
  };
  const check = await ledger.checkCommand(task.id);
  const noteLease = (error: unknown): void => {
    deps.notice?.(
      `note: a lease wasn't released: ${error instanceof Error ? error.message : String(error)}`,
    );
  };
  let outcome: RunOutcome;
  try {
    await noteStartHead();
    outcome = await runTask(deps, {
      paidUse: await paidUseOf(deps, {
        task: task.id,
        agent: task.owner,
        project,
        everywhere: settings.runs.paidUse,
      }),
      task,
      kind,
      agent,
      lane: {
        name: laneName,
        tool: lane!.tool,
        model: lane!.model,
        pool: lane!.pool,
        efforts: lane!.efforts,
      },
      effort,
      part: tool.part,
      program: tool.program,
      why: input.why ?? `the task's lane, as its assigner ${task.assigner} chose it`,
      ...(input.skipped?.length ? { skipped: input.skipped } : {}),
      prompt,
      context: context.text,
      goal: task.goal,
      outputTypes: await loadOutputTypes(deps.loader, project),
      needs: needs.prepared,
      credentials: given.credentials,
      own: own.run,
      ...(own.variables ? { ownVariables: own.variables } : {}),
      ownOutside: own.outside,
      ...(look ? { look, review: reviewer !== null && reviewer !== undefined } : {}),
      tools: used.tools,
      base: used.base,
      ...(baseBody === undefined ? {} : { baseBody }),
      honoured: used.honoured,
      ...(plan ? { flow: { entry: plan.entry.id, step: plan.step } } : {}),
      ...(worktree ? { cwd: worktree.dir, env: { ...LONG_PATHS_ENV, ...made?.env } } : {}),
      ...(inFolder ? { cwd: inFolder.folder } : {}),
      ...(worktree || inFolder ? { atEnd, workSeen } : {}),
      ...(task.kind === 'ask' ? { readReply: true } : {}),
      // A report that says done is looked at before the run ends (P71); a flow has its own steps.
      ...(plan || (kind !== 'task' && kind !== 'process') || task.kind === 'ask'
        ? {}
        : {
            doneLook: {
              missing: (run: RunRow, report: Report) =>
                missingOutputs(ledger, deps.home, { run: run.id, task: task.id }, report.outputs),
              ...(check === undefined
                ? {}
                : {
                    check: {
                      command: check,
                      run: (cwd, signal, onStart) =>
                        runCheckCommand(check, {
                          cwd,
                          signal,
                          onStart,
                          timeoutMs: settings.runs.turnTimeoutMs,
                          env: {
                            ...NO_PROMPT_ENV,
                            ...allowedEnvironment(settings.runs.baseEnvironment, deps.env),
                            ...LONG_PATHS_ENV,
                            ...made?.env,
                          },
                        }),
                    },
                  }),
            },
          }),
      ...(inFolder?.versionControl
        ? {
            afterTurn: async (_run: RunRow, turn: number) => {
              await folderLook?.look(turn);
            },
          }
        : {}),
      ...(worktree || copyHeld || inFolder
        ? {
            launched: async (run: RunRow, launcher: ProcessId) => {
              if (worktree) {
                let taken = await ledger.takeLease(worktree.lease, { holder: launcher });
                // The run before it on a flow run's branch may still be letting go of the lease, a
                // moment after its end; a few short tries are enough.
                for (
                  let again = 0;
                  !taken.taken && task.flowEntry !== null && again < 20;
                  again++
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 100));
                  taken = await ledger.takeLease(worktree.lease, { holder: launcher });
                }
                if (!taken.taken) {
                  throw new AppError(
                    `its worktree ${worktree.row.path} is in use (pid ${taken.lease.holder.pid})`,
                  );
                }
              }
              leaseHolder = launcher;
              // Its project's folder (P36 point 1): shared, no lease; file history looks at it.
              if (inFolder && project) {
                if (inFolder.versionControl) await startLook(run);
                else {
                  // A copy that fails (a full disk, a file it can't read) doesn't stop the run.
                  await startHistory(run).catch((error: unknown) => {
                    deps.notice?.(
                      `note: project ${project}'s folder wasn't copied into file history: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  });
                }
              }
              // Its browser copy's lease (ADR-0016 point 4): no window on it while the run is live.
              if (copyHeld) {
                const taken = await ledger.takeLease(copyHeld, { holder: launcher });
                if (!taken.taken) {
                  throw new AppError(
                    `its browser copy is open in \`${COMMAND} browser open --task\` (pid ${taken.lease.holder.pid})`,
                  );
                }
              }
            },
          }
        : {}),
      ...(resume ? { resume } : {}),
      ...(resumeFolder === undefined ? {} : { folder: resumeFolder }),
      started: async (run) => {
        started = run;
        if (kept) await ledger.keptRun(kept, run.id);
        await ledger.append({
          type: WORK_EVENTS.runContext,
          body: {
            run: run.id,
            task: task.id,
            ...(kept ? { kept: kept.id } : {}),
            files: keptFiles(context),
            brief_hash: briefHash,
            abilities: runAbilities,
            size: context.size,
            own: { line: own.line, without: own.without },
            items: items.map((item) => item.id),
            ...(resumedFrom ? { resumed_from: resumedFrom, session: resume!.session } : {}),
            // A flow entry's inputs as hashes and the folder its session lives in (P27 point 5).
            ...(plan
              ? {
                  flow_inputs: plan.hashes,
                  folder: resumeFolder ?? task.id,
                  ...(freshWhy === undefined ? {} : { resume_skipped: freshWhy }),
                }
              : {}),
          },
        });
        await ledger.deliverItems(
          run.id,
          items.map((item) => item.id),
        );
        input.onStarted?.(run);
      },
      nextMessage: async () => {
        if (!started) return undefined;
        // The task's own items and those sent to this run (P33 point 3).
        const sent = await ledger.itemsForRun(started.id);
        const more = [
          ...(await waiting()),
          ...(await allowedItems(ledger, { ...lane!, name: laneName }, sent)),
        ];
        if (more.length === 0) return undefined;
        await ledger.deliverItems(
          started.id,
          more.map((item) => item.id),
        );
        return [
          ...section('Messages for you', await itemLines(deps, more)),
          carryOn(used.tools, plan !== undefined),
        ].join('\n');
      },
    });
  } finally {
    if (worktree && leaseHolder)
      await ledger.releaseLease(worktree.lease, { holder: leaseHolder }).catch(noteLease);
    if (copyHeld && leaseHolder) {
      await ledger.releaseLease(copyHeld, { holder: leaseHolder }).catch(noteLease);
    }
  }
  /** What is left of a run that is over: shared folders, its session, its copies. */
  const cleanAfter = async (): Promise<void> => {
    // A folder the run made with no shared copy yet is shared now (ADR-0013 §5).
    if (made) {
      const lines = settleDeps(made, outcome.reason === 'report');
      for (const line of lines) deps.notice?.(`note: ${line}`);
    }
    // A kept conversation outlives its tasks (P57): what its end needs is noted.
    if (kept) {
      saveKept(deps.home, kept.id, {
        lane: laneName,
        spec: outcome.spec,
        toolEnv: outcome.toolEnv,
      });
    }
    // A final task's folder and session leave with it (ADR-0020, FR-11.25).
    if (outcome.taskState !== null && isFinalTask(outcome.taskState)) {
      // A `resume` step's session and folder stay while its flow run is live, for a loop back to resume
      // (P27 point 5); they're cleaned when it ends, here or by `cleanFlowKept`.
      const flowKeeps = task.flowEntry !== null && (await flowRunLive(ledger, task.flowEntry));
      if (flowKeeps && plan?.step.resume === true) {
        keepForFlow(deps.home, plan.run.id, {
          run: outcome.run.id,
          lane: laneName,
          folder: resumeFolder ?? task.id,
          spec: { ...outcome.spec, prompt: '', contextText: '' },
          toolEnv: outcome.toolEnv,
        });
      } else if (kept) {
        await removeRunDir(deps.home, task.id);
      } else {
        await cleanUpTask(
          {
            home: deps.home,
            host: deps.host,
            env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
          },
          task.id,
          [{ spec: outcome.spec, toolEnv: outcome.toolEnv }],
          tool.part,
          tool.program,
        );
        // The flow's kept sessions go only once it has ended: other steps may still resume theirs.
        if (plan && !flowKeeps) await cleanFlowKept(deps, plan.run.id, resumeFolder);
      }
      // Its browser copy (ADR-0016 point 4); one held open is the cleanup job's.
      if (existsSync(copyDir(deps.home, task.id)) && !(await removeCopy(deps.home, task.id))) {
        deps.notice?.(
          `note: task ${shortId(task.id)}'s browser copy wasn't removed; the cleanup job tries again`,
        );
      }
      // Its own worktree too, a few tries, then it's the cleanup job's (ADR-0013 §8).
      const own = await ledger.worktreeOf(task.id);
      // A flow run's branch goes on to its next entry: it's removed only once the flow run has ended.
      if (own?.kind === 'task' && !flowKeeps) {
        const removal = await removeWorktree(
          { ledger, home: deps.home, git: gitEnvOf(deps) },
          own,
          {
            tries: settings.disk.removeTries,
            why: `task ${shortId(task.id)} is ${outcome.taskState}`,
          },
        ).catch((error: unknown) => {
          if (!(error instanceof AppError)) throw error;
          return { removed: false, tries: 0, why: error.message };
        });
        if (!removal.removed) {
          deps.notice?.(
            'kept' in removal && removal.kept === true
              ? `note: worktree ${own.path} is kept: ${removal.why ?? '?'}`
              : `note: worktree ${own.path} wasn't removed after ${removal.tries} tries (${removal.why ?? '?'}); the cleanup job tries again`,
          );
        }
      }
    }
  };
  // The run is over: what is cleaned up after it may fail without ending anything (P78 R6).
  try {
    await cleanAfter();
  } catch (error) {
    deps.notice?.(
      `note: cleaning up after run ${outcome.run.id.slice(-8)} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  }
  return { run: outcome.run, outcome };
}

/** What a flow run keeps of an entry's run until the flow run ends: what its cleanup needs. */
interface KeptRun {
  run: string;
  lane: string;
  /** The key of the folder its session lives in. */
  folder: string;
  spec: RunToClean['spec'];
  toolEnv: Record<string, string>;
}

/** The folder a flow run's kept runs are listed in. */
const keptDir = (home: string, flowRun: string): string =>
  path.join(home, 'runs', 'flows', flowRun, 'kept');

/** Notes a final entry run whose session and folder stay for a loop back (P27 point 5). */
function keepForFlow(home: string, flowRun: string, kept: KeptRun): void {
  const dir = keptDir(home, flowRun);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${kept.run}.json`), JSON.stringify(kept), 'utf8');
}

/**
 * Cleans what a flow run's entries kept (P27 point 5), once the flow run has ended: each kept
 * run's session leaves its tool and each kept folder goes, the same cleanup `cleanUpTask` does
 * for a final task. `also` is a folder of the run that just ended. Safe to call again.
 */
export async function cleanFlowKept(
  deps: StartDeps,
  flowRun: string,
  also?: string | undefined,
): Promise<void> {
  const dir = keptDir(deps.home, flowRun);
  const kept: KeptRun[] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      try {
        kept.push(JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as KeptRun);
      } catch {
        // An unreadable note leaves its folder to the cleanup job.
      }
    }
  }
  const cleanup = {
    home: deps.home,
    host: deps.host,
    env: allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env),
  };
  let lanes: LanesFile = { lanes: {}, pools: {} };
  try {
    lanes = (await readLanes(deps.home)).file;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  for (const one of kept) {
    const lane = lanes.lanes[one.lane];
    const tool = lane === undefined ? undefined : await toolOf(deps, lane);
    if (tool !== undefined && typeof tool !== 'string') {
      await removeSessions(
        cleanup,
        [{ spec: one.spec, toolEnv: one.toolEnv }],
        tool.part,
        tool.program,
      );
    }
  }
  for (const folder of new Set([...kept.map((one) => one.folder), ...(also ? [also] : [])])) {
    await removeRunDir(deps.home, folder);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** Ends the kept conversations that are over, with their sessions and folders (P57). */
export async function endKeptOf(
  deps: Pick<StartDeps, 'ledger' | 'home' | 'host' | 'env' | 'loader'>,
  settings: Settings,
): Promise<string[]> {
  return endKept({
    ledger: deps.ledger,
    home: deps.home,
    remove: async ({ lane, spec, toolEnv }) => {
      const known = (await readLanes(deps.home)).file.lanes[lane];
      const tool = known === undefined ? undefined : await toolOf({ ...deps, settings }, known);
      if (tool === undefined || typeof tool === 'string') return;
      const env = allowedEnvironment(settings.runs.baseEnvironment, deps.env);
      await removeSessions(
        { home: deps.home, host: deps.host, env },
        [{ spec, toolEnv }],
        tool.part,
        tool.program,
      );
    },
  });
}

/** The logs folder of a wake run for events outside any goal (ADR-0019). */
export const NO_GOAL = 'inbox';

export interface WakeStart {
  person: string;
  /** The goal whose events it handles; none for events outside any goal (FR-09.25). */
  goal: string | null;
  /** The items it handles, and how to act on each. */
  prompt: string;
  /** The items handed to it: consumed when it ends `finished` or `waiting`. */
  items: readonly string[];
  /** The person's `default_lane` unless the lane picker chose another. */
  lane?: string | undefined;
  why?: string | undefined;
  /** The kept conversation it goes on in, for a person that is on (P57). */
  kept?: KeptRow | undefined;
  /** Why that conversation starts anew after this run, which only writes its handover note. */
  handover?: string | undefined;
  onStarted?: ((run: RunRow) => void) | undefined;
}

/**
 * Starts a person's wake run (FR-09.25, P06 point 0.17): no task, on its default lane (or the lane
 * the dispatcher picked) at its own effort or the default, with its layers and the goal's project, its items
 * and how to act on each as its prompt. A goal's wake run holds the goal's claim, its launcher the
 * holder, until it ends. It ends `finished` when its turn ends without a request, and its folder
 * and session leave with it.
 */
export async function startWake(deps: StartDeps, input: WakeStart): Promise<StartOutcome> {
  const { ledger, settings } = deps;
  const lanes = (await readLanes(deps.home)).file;
  const agents = await loadAgents({
    home: deps.home,
    lanes,
    registry: await ledger.agents(),
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
  });
  const info = agents.find((one) => one.kind === 'person' && one.name === input.person);
  if (!info?.person || info.state !== 'ready') {
    throw new AppError(`person ${input.person} can't be woken: it isn't a ready person`);
  }
  const laneName = input.lane ?? info.person.default_lane;
  const lane = lanes.lanes[laneName];
  if (!lane) throw new AppError(`there's no lane ${laneName} in lanes.toml`);
  const tool = await toolOf(deps, lane);
  if (typeof tool === 'string') throw new AppError(`lane ${laneName} can't run: ${tool}`);
  const goal = input.goal === null ? undefined : await ledger.goal(input.goal);
  const kept = input.kept;
  const project = goal?.project ?? kept?.project ?? undefined;
  const needs = await prepareNeeds(
    {
      ledger,
      loader: deps.loader,
      env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
    },
    { agent: info.ref, abilities: info.person.abilities, project },
  );
  if ('refused' in needs) throw new AppError(`${input.person} can't be woken: ${needs.refused}`);
  // A wake run has no task, so no copy of the profile: its browser is the clean one.
  if (needs.prepared.needs.browser) {
    const browser = await prepareBrowser(deps, {
      agent: info.ref,
      needs: needs.prepared.needs,
      task: null,
    });
    if ('refused' in browser)
      throw new AppError(`${input.person} can't be woken: ${browser.refused}`);
    needs.prepared.browser = browser.browser;
  }
  await deps.credentials?.refresh();
  const given = await runCredentials(
    { ledger, home: deps.home, values: deps.credentials },
    { agent: info.ref, project, vendor: lane.vendor, runBy: lane.run_by },
  );
  if ('refused' in given) throw new AppError(`${input.person} can't be woken: ${given.refused}`);
  // A goal's events come with the goal's digest, filtered by the lane's vendor (ADR-0008 point 9).
  const digest =
    goal && !input.handover
      ? await writeGoalDigest(
          ledger,
          deps.home,
          goal,
          new Visible(ledger, lane.vendor.toLowerCase(), undefined, lane.run_by),
        )
      : undefined;
  const asked = digest ? `${input.prompt.trimEnd()}\n\n${digest}` : input.prompt;
  const folder = project === undefined ? undefined : await projectFolder(ledger, project);
  const own = await ownForRun({
    host: deps.host,
    loader: deps.loader,
    ledger,
    setting: await ownSetupOf(deps, {
      agent: info.ref,
      project,
      everywhere: settings.runs.ownSetup,
    }),
    adapter: lane.tool,
    level: 'full',
    homedir: deps.homedir,
    env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
    yours: deps.env,
    credentials: given.credentials.known,
    ...(folder === undefined ? {} : { repo: repoOfFolder(folder) }),
    project,
    lane,
  });
  const context = await buildContext(ledger, {
    home: deps.home,
    agent: { kind: 'person', name: input.person },
    own: {
      skills: skillsSection(own.skills, deps.settings.context.listLines),
      note: ownNote(own),
      toolReads: own.toolReads,
    },
    ...(folder === undefined ? {} : { repo: repoOfFolder(folder) }),
    ...(project === undefined ? {} : { project }),
    brief: asked,
    lane: { name: laneName, vendor: lane.vendor, run_by: lane.run_by },
    instructionFiles: await declaredInstructionFiles(deps.loader),
    abilities: {
      parts: await deps.loader.effective('ability', project),
      own: info.person.abilities,
    },
    listLines: deps.settings.context.listLines,
  });
  // A person that is on goes on in its kept conversation (P57), else starts one that stays.
  const goesOn = kept ? await keptSession(ledger, deps.home, kept, laneName) : undefined;
  let resume: RunRequest['resume'];
  let resumedFrom: string | undefined;
  let prompt = asked;
  if (kept && goesOn) {
    if ('run' in goesOn) {
      const before = await ledger.runContext(goesOn.run);
      const changed = changedSince(
        before,
        { files: context.files, notes: context.notes, briefHash: String(before?.brief_hash) },
        input.person,
        project,
        true,
      );
      if (changed || input.handover) {
        resumedFrom = goesOn.run;
        const news =
          changed && !input.handover ? changeSections(deps.home, before, context, changed) : [];
        resume = {
          session: goesOn.session,
          totals: await ledger.usageTotals(goesOn.run),
          message: [...news, asked].join('\n'),
        };
      }
    }
    prompt = [
      ...section('What you did so far, in an earlier session', await keptSoFar(ledger, kept)),
      ...section('Who else is on', await othersOn(ledger, kept)),
      asked,
    ].join('\n');
    // A session that is gone has nothing to hand over.
    if (resume) resume.prompt = input.handover ? 'Reply with only the word NONE.\n' : prompt;
  }
  if (input.handover && !resume) throw new AppError('there is no session to write a note');
  // A goal's wake run holds the goal's claim, its launcher the holder, so two never plan one goal
  // at once (ADR-0028, P06 point 0.17). One that is on and plans nothing there holds none.
  const plans = !input.handover && (kept === undefined || goal?.planner === info.ref);
  const claim = input.goal === null || !plans ? undefined : `goal:${input.goal}`;
  let holder: ProcessId | undefined;
  let started: RunRow | undefined;
  try {
    const outcome = await runTask(deps, {
      paidUse: await paidUseOf(deps, {
        agent: info.ref,
        project,
        everywhere: settings.runs.paidUse,
      }),
      task: null,
      kind: 'wake',
      agent: info.ref,
      lane: {
        name: laneName,
        tool: lane.tool,
        model: lane.model,
        pool: lane.pool,
        efforts: lane.efforts,
      },
      effort: input.handover ? 'low' : effortFor(undefined, info, settings.runs.effort),
      ...(input.handover ? { readReply: true } : {}),
      part: tool.part,
      program: tool.program,
      why: input.why ?? `${input.person}'s default lane`,
      prompt,
      context: context.text,
      goal: input.goal ?? NO_GOAL,
      ...(resume ? { resume } : {}),
      ...(kept ? { folder: kept.id } : {}),
      ...(kept && folder !== undefined ? { cwd: folder } : {}),
      needs: needs.prepared,
      credentials: given.credentials,
      own: own.run,
      ...(own.variables ? { ownVariables: own.variables } : {}),
      ownOutside: own.outside,
      started: async (run) => {
        started = run;
        if (kept) await ledger.keptRun(kept, run.id);
        await ledger.append({
          type: WORK_EVENTS.runContext,
          body: {
            run: run.id,
            ...(kept ? { kept: kept.id } : {}),
            ...(resumedFrom ? { resumed_from: resumedFrom, session: resume!.session } : {}),
            files: keptFiles(context),
            brief_hash: sha256(prompt),
            abilities: info.person?.abilities ?? [],
            own: { line: own.line, without: own.without },
            size: context.size,
            items: [...input.items],
            goal: input.goal,
          },
        });
        await ledger.deliverItems(run.id, input.items);
        input.onStarted?.(run);
      },
      // Messages sent to this run while it works are its next turn (P33 point 3); a wake run
      // hands in no report, so it is told to handle them, not to carry on a task.
      nextMessage: async () => {
        if (!started || input.handover) return undefined;
        const more = await allowedItems(ledger, { ...lane, name: laneName }, [
          ...(await ledger.itemsForRun(started.id)),
          ...(kept ? await keptItems(ledger, kept) : []),
        ]);
        if (more.length === 0) return undefined;
        await ledger.deliverItems(
          started.id,
          more.map((item) => item.id),
        );
        return [
          ...section('Messages for you', await itemLines(deps, more)),
          'Handle them, then end your turn.',
        ].join('\n');
      },
      ...(claim
        ? {
            launched: async (_run, launcher) => {
              const taken = await ledger.takeLease(claim, { holder: launcher });
              if (!taken.taken) {
                throw new AppError(
                  `goal ${input.goal} is claimed already (pid ${taken.lease.holder.pid})`,
                );
              }
              holder = launcher;
            },
          }
        : {}),
    });
    if (kept) {
      saveKept(deps.home, kept.id, {
        lane: laneName,
        spec: outcome.spec,
        toolEnv: outcome.toolEnv,
      });
      if (input.handover) {
        const note = outcome.reason === 'finished' ? (outcome.reply ?? '').trim() : '';
        await noteRenewal(ledger, kept, outcome.run.id, input.handover, note);
      }
      return { run: outcome.run, outcome };
    }
    // A wake run starts fresh each time: its folder and session leave with it (ADR-0020).
    await cleanUpTask(
      {
        home: deps.home,
        host: deps.host,
        env: allowedEnvironment(settings.runs.baseEnvironment, deps.env),
      },
      path.basename(outcome.spec.dir),
      [{ spec: outcome.spec, toolEnv: outcome.toolEnv }],
      tool.part,
      tool.program,
    );
    return { run: outcome.run, outcome };
  } finally {
    if (claim && holder) await ledger.releaseLease(claim, { holder });
  }
}
