// A task's or goal's result as `task`, `wait` and their `--json` give it (R05 decision 7, M8, M9;
// decision 3 and 5 for the command line): its state and what that means for whoever waits on it
// (done, failed, needs someone, still working, or not starting), the worker's latest report
// (STATUS, SUMMARY, OUTPUTS, UNSURE, NEXT), each run with the lane it actually used, what it cost
// in money (or the plan's share), its outputs and where the result is.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { LanesFile } from '../lanes/lanes-file.js';
import {
  FLOW_YOU_PURPOSE,
  type GoalRow,
  type Ledger,
  type RunRow,
  type TaskRow,
  WORK_EVENTS,
} from '../ledger/ledger.js';
import { SYNC_PROPOSALS } from '../sync/proposals.js';
import { handedIn } from '../host-api/handed-in.js';
import type { NotSaved } from '../reports/saved.js';
import { isFinalTask } from '../ledger/states.js';
import { clashWords, mergeStandings, type Clash, type Standing } from '../merge/state.js';
import type { Visible } from '../ledger/visible.js';
import { listOutputs, workOutputs, type ListedOutput } from '../outputs/outputs.js';
import { cappedWait, quotaWaitText } from '../quota/wait.js';
import { goalStateWord } from '../goals/ended.js';
import type { CardFile } from '../outputs/change.js';
import type { Finding } from '../reports/types.js';
import { outputsDir, runDirs } from '../runs/folder.js';
import { costOf, planShare, runCosts, NO_COST, type Cost } from '../scorecard/run-cost.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import type { GitEnv } from '../worktrees/git.js';
import { worktreeDir } from '../worktrees/worktrees.js';
import { amount } from '../scorecard/cost.js';
import { tokensText } from '../scorecard/tokens.js';
import { checkedOf, checkedWords, type Checked } from '../reports/checked.js';
import { startFailed } from '../runs/start-failed.js';
import { beforeOf, type CheckBefore } from '../runs/check-before.js';
import { shortId } from './ids.js';
import { agentDir, parsePersonToml, SETTINGS_FILES } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import { toolsRunInWords } from '../agents/reach.js';
import { readTextFile } from '../files/text.js';
import { levelOfTools, type ToolLevel } from '../adapters/contract.js';

/**
 * What a task's or goal's state means for whoever waits on it: `done`; `failed` (failed, dropped
 * or cancelled); `needs-you` (a decision, an answer or a review: someone must act); `working`
 * (queued, running, or waiting on its own for quota, a task or a time); `not-starting` (queued,
 * but nothing will start it: no daemon runs, or everything is on hold).
 */
export type Outcome = 'done' | 'failed' | 'needs-you' | 'working' | 'not-starting';

/** One run as a result shows it. */
export interface RunResult {
  run: string;
  /** The lane it actually used. */
  lane: string;
  /** The lane the task asked for, when the run used another. */
  asked?: string;
  /** Why it left the runtime it was to start in, when it did. */
  moved?: string;
  effort: string | null;
  state: string;
  endReason: string | null;
  startedAt: string;
  endedAt: string | null;
  cost: Cost | null;
}

/** The worker's latest report. */
export interface ReportResult {
  run: string;
  status: string | null;
  summary: string | null;
  outputs: { type: string; value: string }[];
  unsure: string | null;
  next: string | null;
  at: string;
  /** `antctl` when the harness wrote the report from the run's work (P19 point 10). */
  by?: typeof COMMAND;
}

/** Where a task's result is. */
export interface Where {
  kind: 'worktree' | 'outputs' | 'folder';
  path: string;
  /** A worktree's branch. */
  branch?: string;
  /** The names of what is in an outputs folder. */
  files?: string[];
  /** False when it was there and is gone (a removed worktree). */
  there: boolean;
}

export interface TaskResult {
  task: string;
  title: string;
  state: string;
  outcome: Outcome;
  /** Why it's `needs-you`, `working` on its own, or `not-starting`, in plain words. */
  why?: string;
  goal: string | null;
  project: string | null;
  /**
   * The folder its runs work in (P19 point 6): its worktree, else its project's folder; only a task
   * with no project works in a scratch folder of its own.
   */
  workDir: string | null;
  owner: string | null;
  assigner: string;
  /** The lane the task asked for, if it named one. */
  lane: string | null;
  runs: RunResult[];
  report: ReportResult | null;
  /** What was checked of work that says it's done (P71); null before that, and for a flow's step. */
  checked: Checked | null;
  /** What its check gave as the job started, when it was tried then (P93). */
  checkBefore?: CheckBefore;
  /** Why its work isn't saved as a commit and where it is; left out when it is saved. */
  notSaved?: NotSaved & { words: string };
  /** Folders with a repository of their own whose files were saved as normal files. */
  innerRepos?: string[];
  /** Folders with a repository of their own that couldn't be saved, a line for each. */
  unsavedRepos?: string[];
  outputs: ListedOutput[];
  where: Where[];
  cost: Cost;
  /** `merged`, or `undone` after a merge was undone; none before any merge (P30 point 2). */
  merge: 'merged' | 'undone' | null;
  /** The commit it handed in, with its branch and the project's folder, when it handed one in. */
  commit: { branch: string; sha: string; repo: string | null; part?: true } | null;
  /**
   * The commands that bring finished, unmerged work in, as one line (P30 point 1); empty when there
   * is none or it's merged.
   */
  next: string;
  /** Where the tokens went, one line: the start-up context, the actions, the cached re-reads; empty when unknown. */
  spend: string;
  /** What the last run got of your own setup, and what it went without; empty when none ran. */
  ownSetup: string[];
  /** What its agent may touch, in plain words: "can read", "can edit files" (FR-09.35). */
  canDo: string;
  /** The model of the last run; null when none ran. */
  by: string | null;
  /** The model the job asked for, when the last run used another. */
  insteadOf: string | null;
  /** Why it used another, in short. */
  because: string | null;
  /** The files it changed in its project. */
  changed: CardFile[];
  /** The files it wrote outside the project, as full paths. */
  outside: string[];
  /** True when its change is in your folder by a merge: its own, or its fix's. */
  merged: boolean;
  /** True when only an earlier commit of it is merged: it handed in another since. */
  part?: true;
  /** Its last merge stopped on a conflict: with what, and in which files. */
  conflict?: Clash;
  /** The job this one fixes. */
  fixes: string | null;
  /** The newest job that fixes this one; `undone` when that one's merge was taken back. */
  fixedBy: {
    task: string;
    done: boolean;
    merged: boolean;
    undone?: true;
    /** It waits for a decision or an answer; `noDrop` when the decision can't be to drop it. */
    needs?: 'decision' | 'answer';
    noDrop?: true;
  } | null;
  /** Its newest fix, when that one ended done and changed nothing: it doesn't count as a fix. */
  noChangeFix: string | null;
  /** The command that sends a review's findings back to the author, while that can be done. */
  sendBack: string | null;
  /** The commands that take its change back. */
  undo: string[];
  /** Why there is none though your folder was changed. */
  noUndo: string | null;
  /** True when work in your folder itself was taken back already. */
  undone?: true;
  /** A review's verdict; null when there is none or it isn't a review. */
  verdict: 'approve' | 'changes-requested' | null;
  findings: Finding[];
  isReview: boolean;
  /** True when its agent could change files of a project you see. */
  mayEdit: boolean;
  /** The command that lifts your cap, while only that keeps it waiting. */
  lift?: string;
  /** True while it is blocked on a question. */
  blockedForAnswer?: true;
}

export interface GoalResult {
  goal: string;
  text: string;
  state: string;
  outcome: Outcome;
  why?: string;
  project: string | null;
  tasks: TaskResult[];
  cost: Cost;
}

/** What a result needs beyond the ledger. */
export interface ResultDeps {
  ledger: Ledger;
  home: string;
  lanes: LanesFile;
  visible: Visible;
  git?: GitEnv;
  /** The settings' tool level, for a task and person that name none; `full` when left out. */
  defaultTools?: ToolLevel;
}

/** What `whyNotStarting` says after a `stop --all`, and with the background helper off. */
export const ON_HOLD = 'everything is on hold';
export const NO_DAEMON = 'no background helper is running';

/** Why queued work won't start now, or undefined when something will start it. */
export async function whyNotStarting(ledger: Ledger): Promise<string | undefined> {
  const hold = await ledger.holdActive();
  const daemon = await ledger.daemon();
  const off = !daemon || !(await ledger.holderAlive(daemon.holder));
  if (hold) return `${ON_HOLD} (${hold})${off ? `, and ${NO_DAEMON}` : ''}`;
  return off ? `${NO_DAEMON}, so queued work waits until one starts` : undefined;
}

/** The lane a task asked for: its own, or a bare owner's. */
function askedLane(task: TaskRow): string | null {
  if (task.lane) return task.lane;
  if (task.owner?.startsWith('bare:')) return task.owner.slice('bare:'.length);
  return null;
}

/** A task's outcome, and why, from its state. */
async function taskOutcome(
  ledger: Ledger,
  task: TaskRow,
  notStarting: () => Promise<string | undefined>,
  checked: Checked | null,
): Promise<{ outcome: Outcome; why?: string }> {
  switch (task.state) {
    case 'done':
      return { outcome: 'done' };
    case 'failed':
    case 'dropped':
    case 'cancelled':
      return { outcome: 'failed' };
    case 'awaiting-assigner': {
      const last = (await ledger.runs(task.id)).at(-1);
      const reported = last ? await ledger.report(last.id) : undefined;
      const partial = reported?.status === 'partial';
      // Why the run ended with no report, as it was recorded (P70 point 3).
      const ending = last && !reported ? (await ledger.runEnding(last.id))?.why?.trim() : undefined;
      const how = partial
        ? 'it reported partial'
        : checked?.state === 'failed'
          ? `it says done, but its ${checkedWords(checked)}`
          : `it stopped short${ending ? `: ${ending.split(/\r?\n/)[0]}` : ''}`;
      const choices = `accept it, retry it or drop it: \`${COMMAND} task ${shortId(task.id)} accept|retry|drop\``;
      const you = task.assigner === 'you' || !parseAgentRef(task.assigner);
      // The agent that gave it out is told the decision is its own, not passed on (P38).
      const mine = !you && ledger.callerRef() === task.assigner;
      return {
        outcome: 'needs-you',
        why: you
          ? `${how}; ${choices}`
          : mine
            ? `${how}; you gave it out, so the decision is yours: ${choices}`
            : `${how}; its assigner (${task.assigner}) decides what's next; if it can't, the decision goes up to whoever started it, and to you at the top, to ${choices}`,
      };
    }
    case 'waiting-decision': {
      // The agent's question as it asked it; what it is about is never inferred (P30 point 2).
      const open = (await ledger.requests({ task: task.id, state: 'open' })).at(0);
      // A question to the agent that started it is that agent's to answer, not the main session's
      // (P38 point 3): `needs-you` means a question for the main session, or for the one who waits.
      if (open?.toTask != null) {
        if (ledger.callerTask() !== open.toTask) {
          return { outcome: 'working', why: 'it waits for the agent that started it to answer' };
        }
        const text = open.question.trim().split(/\r?\n/)[0] ?? '';
        return {
          outcome: 'needs-you',
          why: `it asks you: ${text}; \`${COMMAND} answer ${shortId(open.id)} "<answer>"\` answers it`,
        };
      }
      const first = open?.question.trim().split(/\r?\n/)[0] ?? '';
      const purpose = open ? (await ledger.requestPurpose(open.id)).purpose : undefined;
      // A sync's proposals are shown whole, to the session that started it.
      if (open && purpose === SYNC_PROPOSALS) {
        const lines = open.question.trim().split(/\r?\n/);
        // Only the last line's `<id>`: a proposal's own text may hold one.
        const last = lines.pop()!;
        lines.push(
          last.replace(
            new RegExp(`${COMMAND} (?:decide|answer) <id> all`),
            `${COMMAND} answer ${shortId(open.id)} all`,
          ),
        );
        return { outcome: 'needs-you', why: lines.join('\n') };
      }
      // A flow's `you` step is a question like any other (P40 point 6): `answer` takes its id.
      if (open && purpose === FLOW_YOU_PURPOSE) {
        return {
          outcome: 'needs-you',
          why: `it asks you: ${first}; \`${COMMAND} answer ${shortId(open.id)} "<answer>"\` answers it`,
        };
      }
      return {
        outcome: 'needs-you',
        why: first
          ? `it asks: ${first}; \`${COMMAND} answer ${shortId(open!.id)} "<answer>"\` answers it`
          : 'it waits for a decision',
      };
    }
    case 'in-review':
      return { outcome: 'needs-you', why: 'it waits for a review' };
    case 'blocked': {
      const on = task.blockedOn;
      if (on?.kind === 'helpers') return { outcome: 'working', why: 'it waits for its helpers' };
      if (on?.kind === 'task' || on?.kind === 'time') {
        return { outcome: 'working', why: `it waits for ${on.kind} ${on.value}` };
      }
      if (on?.kind === 'request') {
        const asked = await ledger.request(on.value);
        if (asked?.toTask != null && ledger.callerTask() !== asked.toTask) {
          return { outcome: 'working', why: 'it waits for the agent that started it to answer' };
        }
      }
      return {
        outcome: 'needs-you',
        why: on
          ? `it waits for ${on.kind === 'request' ? 'an answer' : 'a message'}`
          : `it is blocked, and nothing will start it again by itself; retry it or drop it: \`${COMMAND} task ${shortId(task.id)} retry|drop\``,
      };
    }
    case 'waiting-quota': {
      // Only your cap keeps it: nothing starts it by itself.
      const capped = await cappedWait(ledger, task);
      if (capped) {
        return { outcome: 'not-starting', why: `${capped.why}; lift it: \`${capped.lift}\`` };
      }
      const quota = await quotaWaitText(ledger, task);
      return { outcome: 'working', why: `it waits for quota${quota ? `: ${quota}` : ''}` };
    }
    case 'queued': {
      const why = await notStarting();
      if (why) return { outcome: 'not-starting', why };
      const failed = await startFailed(ledger, task);
      return failed === undefined
        ? { outcome: 'working' }
        : { outcome: 'working', why: `it couldn't start: ${failed}; it is tried again by itself` };
    }
    case 'running': {
      const before = await beforeOf(ledger, task.id);
      return before?.state === 'cant-run'
        ? { outcome: 'working', why: `its check can't run: ${before.why}` }
        : { outcome: 'working' };
    }
    default:
      return { outcome: 'working' };
  }
}

/** Where a task's result is: its worktree, its outputs folder, the folder its runs changed. */
async function whereOf(deps: ResultDeps, task: TaskRow, changedFolder: boolean): Promise<Where[]> {
  const out: Where[] = [];
  const worktrees = (await deps.ledger.worktrees({ all: true })).filter(
    (one) => one.task === task.id,
  );
  const worktree = worktrees.find((one) => one.removedAt === null) ?? worktrees.at(-1);
  if (worktree) {
    const dir = worktreeDir(deps.home, worktree.path);
    out.push({
      kind: 'worktree',
      path: dir,
      branch: worktree.branch,
      there: worktree.removedAt === null && existsSync(dir),
    });
  }
  if (task.goal !== null) {
    try {
      const dir = outputsDir(deps.home, task.id);
      if (existsSync(dir) && readdirSync(dir).length > 0) {
        out.push({ kind: 'outputs', path: dir, there: true, files: readdirSync(dir).sort() });
      }
    } catch {
      // A task id the outputs folder can't name has none.
    }
  }
  if (changedFolder && task.project) {
    const folder = (await deps.ledger.project(task.project))?.path;
    if (folder) out.push({ kind: 'folder', path: folder, there: existsSync(folder) });
  }
  return out;
}

/**
 * The folder a task works in (P19 point 6): its live worktree, else its project's folder (the one
 * with file history when it has no version control); a task with no project works in a scratch
 * folder of its own, which goes when the task is final.
 */
async function workDirOf(deps: ResultDeps, task: TaskRow): Promise<string | null> {
  const worktrees = (await deps.ledger.worktrees({ all: true })).filter(
    (one) => one.task === task.id,
  );
  // Its copy, live or since removed: what it worked in, not the project's folder.
  const live = worktrees.find((one) => one.removedAt === null) ?? worktrees.at(-1);
  if (live) return worktreeDir(deps.home, live.path);
  if (task.project) return (await deps.ledger.project(task.project))?.path ?? null;
  try {
    return runDirs(deps.home, task.id).work;
  } catch {
    return null;
  }
}

/** The command that copies a scratch task's outputs to a folder of yours. */
export function copyOutCommand(from: string): string {
  return process.platform === 'win32'
    ? `xcopy "${from}" "<folder>" /E /I`
    : `cp -r "${from}/." "<folder>"`;
}

/** Why each run of `task` that left the runtime it was to start in did so, by run id. */
export async function runtimeMoves(ledger: Ledger, task: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const row of await ledger.history({ type: WORK_EVENTS.runRuntime })) {
    const { run, why, task: of } = row.body as { run?: unknown; why?: unknown; task?: unknown };
    if (of !== task) continue;
    if (typeof run === 'string' && typeof why === 'string') out.set(run, why);
  }
  return out;
}

function runResult(
  run: RunRow,
  asked: string | null,
  cost: Cost | undefined,
  moved: string | undefined,
): RunResult {
  return {
    run: run.id,
    lane: run.lane,
    ...(asked !== null && asked !== run.lane ? { asked } : {}),
    ...(moved === undefined ? {} : { moved }),
    effort: run.effortUsed ?? run.effort,
    state: run.state,
    endReason: run.endReason,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    cost: cost ?? null,
  };
}

/** The tools level a task's runs get: its own, else its person's, else the settings'. */
async function toolsLevelOf(deps: ResultDeps, task: TaskRow): Promise<ToolLevel> {
  const created = ((await deps.ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  const own = levelOfTools(created.tools);
  if (own !== undefined) return own;
  const ref = task.owner ? parseAgentRef(task.owner) : undefined;
  if (ref?.kind === 'person') {
    try {
      const file = path.join(agentDir(deps.home, 'person', ref.name), SETTINGS_FILES.person);
      const person = parsePersonToml(await readTextFile(file), file);
      if (person.tools) return person.tools;
    } catch {
      // An unreadable person file falls back to the settings' level.
    }
  }
  return deps.defaultTools ?? 'full';
}

/**
 * What a task's agent can do, as its latest run had it (P50): the level used, with what was asked
 * when its tool couldn't keep to it; the level asked for before any run started.
 */
async function canDoOf(deps: ResultDeps, task: TaskRow, runs: RunRow[]): Promise<string> {
  const asked = await toolsLevelOf(deps, task);
  const last = runs.at(-1);
  const used = last ? await deps.ledger.runTools(last.id) : undefined;
  if (!last || !used || used.honoured) return toolsRunInWords(asked, asked);
  const tool = deps.lanes.lanes[last.lane]?.tool;
  const name = tool === undefined ? 'its tool' : (await import('../runs/slim.js')).toolName(tool);
  return toolsRunInWords(asked, 'full', `${name} can't limit its tools`);
}

/**
 * Where a task's tokens went, as one line: the size of the start-up context antctl sent, the tool
 * actions (each one re-reads the whole conversation), and the share that was cached re-reads.
 */
async function spendLine(
  ledger: Ledger,
  runs: RunRow[],
  usage: { amounts: Record<string, number> }[],
): Promise<string> {
  let startup = 0;
  let actions = 0;
  for (const run of runs) {
    const size = (await ledger.runContext(run.id))?.size as { tokens?: unknown } | undefined;
    if (typeof size?.tokens === 'number') startup = Math.max(startup, size.tokens);
    actions += await ledger.runActions(run.id);
  }
  let cached = 0;
  let total = 0;
  for (const one of usage) {
    for (const [name, value] of Object.entries(one.amounts)) {
      if (name === 'cost_usd') continue;
      total += value;
      if (name === 'cache_read') cached += value;
    }
  }
  const parts = [
    ...(startup > 0 ? [`${PRODUCT_NAME} start-up context ~${amount(startup)} tokens`] : []),
    ...(actions > 0 ? [`${amount(actions)} tool actions`] : []),
    ...(cached > 0 && total > 0
      ? [`${Math.round((cached / total) * 100)}% cached re-reads of the whole conversation`]
      : []),
  ];
  return parts.join(', ');
}

/** The last run's own setup in words: what it got, then each thing it went without. */
async function ownLines(ledger: Ledger, runs: RunRow[]): Promise<string[]> {
  const last = runs.at(-1);
  const own = (last ? (await ledger.runContext(last.id))?.own : undefined) as
    { line?: unknown; without?: unknown } | undefined;
  if (typeof own?.line !== 'string') return [];
  const without = Array.isArray(own.without) ? own.without.map(String) : [];
  return [own.line, ...without.map((one) => `  ${one}`)];
}

/** What was checked of a task whose last run reported done (P71): none for a flow's step or a question. */
async function checkedOfTask(
  ledger: Ledger,
  task: TaskRow,
  last: RunRow | undefined,
  report: ReportResult | null,
): Promise<Checked | null> {
  if (task.flowEntry !== null || task.kind === 'ask' || last === undefined) return null;
  if (report === null || report.run !== last.id || report.status !== 'done') return null;
  if (last.endedAt === null) return null;
  return checkedOf(await ledger.runEndBody(last.id), report.by);
}

/** A task's state in words: `done, check passed: npm test`, `done, not checked` (P71 point 4). */
export function stateWords(result: Pick<TaskResult, 'state' | 'checked' | 'notSaved'>): string {
  if (result.notSaved) return `${result.state}, ${result.notSaved.words}`;
  return result.state === 'done' && result.checked !== null
    ? `done, ${checkedWords(result.checked)}`
    : result.state;
}

/** Why a run used another model than the one asked, from what was recorded of it. */
function becauseOf(
  asked: string,
  why: string | undefined,
  moved: string | undefined,
): string | null {
  // The task's own model, as it was then: nothing took over.
  const told = why === undefined || why.startsWith("the task's lane") ? moved : why;
  if (told === undefined) return null;
  let rest = told.replace(/^a fallback: /, '');
  if (rest.startsWith(`${asked} `)) rest = rest.slice(asked.length + 1);
  if (rest.includes('it is capped:')) return `${asked} is capped by you`;
  if (/out[ -]of[ -]quota|used up/.test(rest)) return `${asked}'s plan is used up`;
  const short = rest.split(/\r?\n|;| \(/)[0]!.trim();
  return short.length > 60 ? `${short.slice(0, 57)}...` : short;
}

/** The model that did `task` in place of the one it was given to, and why; none when that one did it. */
export async function takenOver(
  ledger: Ledger,
  task: TaskRow,
  last: RunRow | undefined,
): Promise<{ by: string; insteadOf: string; because: string | null } | undefined> {
  if (last === undefined) return undefined;
  const insteadOf = askedLane(task) ?? (await ledger.runPassedOver(last.id));
  if (insteadOf === undefined || insteadOf === last.lane) return undefined;
  const why = await ledger.runWhy(last.id);
  const moved = (await runtimeMoves(ledger, task.id)).get(last.id);
  return { by: last.lane, insteadOf, because: becauseOf(insteadOf, why, moved) };
}

/** What the result card needs beyond the rest of the result. */
async function cardOf(
  deps: ResultDeps,
  task: TaskRow,
  runs: RunRow[],
  asked: string | null,
  moves: Map<string, string>,
  standing: Standing,
) {
  const { ledger } = deps;
  const last = runs.at(-1);
  const insteadOf = last && asked !== null && asked !== last.lane ? asked : null;
  const flowRunning = task.flowEntry !== null && task.state === 'running';
  const [files, undo, review, why, level, used, hidden, before] = await Promise.all([
    last && !flowRunning && deps.git
      ? import('../outputs/change.js').then(({ cardFiles }) =>
          cardFiles({ ledger, home: deps.home, git: deps.git!, visible: deps.visible }, task),
        )
      : { changed: [], outside: [] },
    last ? import('../outputs/undo.js').then(({ undoOf }) => undoOf(ledger, task)) : undefined,
    import('../review/verdict.js').then(({ verdictOf }) => verdictOf(ledger, task.id)),
    insteadOf === null ? undefined : ledger.runWhy(last!.id),
    toolsLevelOf(deps, task),
    last ? ledger.runTools(last.id) : undefined,
    deps.visible.hides(task.project),
    last ? beforeOf(ledger, task.id) : undefined,
  ]);
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  const fix = standing.fixedBy;
  let sendBack: string | null = null;
  if (
    review?.verdict === 'changes-requested' &&
    typeof created.reviews === 'string' &&
    ['done', 'failed', 'awaiting-assigner'].includes(task.state)
  ) {
    const { whyNotSent } = await import('../review/send-back.js');
    if (!(await whyNotSent(ledger, created.reviews))) {
      sendBack = `${COMMAND} second-opinion ${shortId(created.reviews)} --send`;
    }
  }
  const edits = (used && !used.honoured) || (level !== 'none' && level !== 'read');
  return {
    by: last?.lane ?? null,
    insteadOf,
    because: insteadOf === null ? null : becauseOf(insteadOf, why, moves.get(last!.id)),
    changed: files.changed,
    outside: files.outside,
    ...(before ? { checkBefore: before } : {}),
    merged: standing.state === 'merged' || fix?.state === 'merged',
    ...(standing.part && fix?.state !== 'merged' ? { part: true as const } : {}),
    ...(standing.clash ? { conflict: standing.clash } : {}),
    fixes: typeof created.fixes === 'string' ? created.fixes : null,
    fixedBy: fix
      ? {
          task: fix.task,
          done: fix.done,
          merged: fix.state === 'merged',
          ...(fix.state === 'undone' ? { undone: true as const } : {}),
          ...(fix.needs ? { needs: fix.needs } : {}),
          ...(fix.noDrop ? { noDrop: fix.noDrop } : {}),
        }
      : null,
    noChangeFix: standing.noChange ?? null,
    sendBack,
    undo: undo && undo.commands.length > 0 ? [`${COMMAND} undo ${shortId(task.id)}`] : [],
    noUndo: undo?.none ?? null,
    ...(undo?.undone ? { undone: true as const } : {}),
    verdict: review?.verdict ?? null,
    findings: review?.findings ?? [],
    isReview: review !== undefined,
    mayEdit: last !== undefined && task.project !== null && !hidden && edits,
  };
}

/** A task's result. */
export async function taskResult(
  deps: ResultDeps,
  task: TaskRow,
  notStarting: () => Promise<string | undefined> = () => whyNotStarting(deps.ledger),
): Promise<TaskResult> {
  const { ledger } = deps;
  const runs = await ledger.runs(task.id);
  const costs = await runCosts(
    ledger,
    deps.lanes,
    runs.map((run) => run.id),
  );
  const asked = askedLane(task);
  const moves = await runtimeMoves(ledger, task.id);
  let report: ReportResult | null = null;
  let changedFolder = false;
  for (const run of runs) {
    const stored = await ledger.report(run.id);
    if (!stored) continue;
    if ((stored.files?.length ?? 0) > 0) changedFolder = true;
    report = {
      run: stored.run,
      status: stored.status,
      summary: stored.summary,
      outputs: stored.outputs,
      unsure: stored.unsure,
      next: stored.next,
      at: stored.at,
      ...(stored.by ? { by: stored.by } : {}),
    };
  }
  const reported = await listOutputs(ledger, deps.home, deps.visible, { task: task.id });
  const work = await workOutputs(ledger, deps.home, task.id, {
    ...(deps.git ? { git: deps.git } : {}),
    reported,
  });
  const usage = [];
  for (const run of runs) {
    const one = await ledger.usage(run.id);
    if (one) usage.push(one);
  }
  const checked = await checkedOfTask(ledger, task, runs.at(-1), report);
  const { outcome, why } = await taskOutcome(ledger, task, notStarting, checked);
  const handed = await handedIn(ledger, task.id);
  const standing = await mergeStandings(ledger)(task.id);
  const merge = standing.state;
  const repo = task.project ? ((await ledger.project(task.project))?.path ?? null) : null;
  const short = shortId(task.id);
  // Loaded only for a task that is there: the commands' own start stays small (P28).
  const { notSavedOf, notSavedWords, unsavedReposIn } = await import('../reports/saved.js');
  const notSaved = await notSavedOf(ledger, task.id);
  const inner = new Set<string>();
  // Of the last run that saved: a later one may have got what an earlier one couldn't.
  let unsaved: string[] = [];
  for (const run of runs) {
    const end = await ledger.runEndBody(run.id);
    if (Array.isArray(end?.inner_repos)) for (const one of end.inner_repos) inner.add(String(one));
    if (end !== undefined) unsaved = unsavedReposIn(end);
  }
  const card = await cardOf(deps, task, runs, asked, moves, standing);
  // What brings it in: its fix, which holds both changes, when it has one.
  const fix = card.fixedBy;
  const bring = fix ? (fix.done ? shortId(fix.task) : undefined) : notSaved ? undefined : short;
  const capped = await cappedWait(ledger, task);
  const blockedForAnswer = task.state === 'blocked' && task.blockedOn?.kind === 'request';
  return {
    ...card,
    ...(capped ? { lift: capped.lift } : {}),
    ...(blockedForAnswer ? { blockedForAnswer: true as const } : {}),
    ...(notSaved ? { notSaved: { ...notSaved, words: notSavedWords(notSaved) } } : {}),
    ...(inner.size > 0 ? { innerRepos: [...inner] } : {}),
    ...(unsaved.length > 0 ? { unsavedRepos: unsaved } : {}),
    merge,
    spend: await spendLine(ledger, runs, usage),
    ownSetup: await ownLines(ledger, runs),
    canDo: await canDoOf(deps, task, runs),
    commit:
      handed?.type === 'commit'
        ? {
            branch: handed.branch,
            sha: handed.sha,
            repo,
            ...(card.part ? { part: true as const } : {}),
          }
        : null,
    next:
      task.state === 'done' && !card.merged && handed && bring
        ? `${COMMAND} diff ${bring} · ${COMMAND} merge ${bring}`
        : '',
    task: task.id,
    title: task.title,
    state: task.state,
    outcome,
    ...(why ? { why } : {}),
    goal: task.goal,
    project: task.project,
    workDir: await workDirOf(deps, task),
    owner: task.owner,
    assigner: task.assigner,
    lane: asked,
    runs: runs.map((run) => runResult(run, asked, costs.get(run.id), moves.get(run.id))),
    report,
    checked,
    outputs: [...reported, ...work],
    where: await whereOf(deps, task, changedFolder),
    cost: usage.length > 0 ? await costOf(ledger, deps.lanes, usage) : NO_COST,
  };
}

/**
 * A goal's result: closed, it's its state; with every task final, `done` when all are done, else
 * `failed`; with a task that needs someone, `needs-you`; with queued work nothing will start,
 * `not-starting`; else `working`.
 */
export async function goalResult(deps: ResultDeps, goal: GoalRow): Promise<GoalResult> {
  const { ledger } = deps;
  let notStarting: string | undefined | null = null;
  const once = async (): Promise<string | undefined> =>
    notStarting === null ? (notStarting = await whyNotStarting(ledger)) : notStarting;
  const rows = (await ledger.tasks({ goal: goal.id })).reverse();
  const tasks: TaskResult[] = [];
  for (const row of rows) tasks.push(await taskResult(deps, row, once));
  const usage = [];
  for (const task of tasks) {
    for (const run of task.runs) {
      const one = await ledger.usage(run.run);
      if (one) usage.push(one);
    }
  }
  // A goal whose only task is done and merged is done (P30 point 2).
  const onlyMerged = tasks.length === 1 && tasks[0]!.state === 'done' && tasks[0]!.merged;
  const state =
    goal.state !== 'cancelled' && onlyMerged ? 'done' : await goalStateWord(ledger, goal);
  const settle = (): { outcome: Outcome; why?: string } => {
    if (tasks.length === 1 && tasks[0]!.state === 'dropped') {
      return { outcome: 'failed', why: 'its job was dropped' };
    }
    if (state === 'done') return { outcome: 'done' };
    if (goal.state === 'cancelled') return { outcome: 'failed', why: 'the goal was cancelled' };
    if (tasks.length === 0) return { outcome: 'needs-you', why: 'it has no task yet' };
    const needs = tasks.find((one) => one.outcome === 'needs-you');
    if (needs) return { outcome: 'needs-you', why: `task ${shortId(needs.task)}: ${needs.why}` };
    if (tasks.every((one) => isFinalTask(one.state))) {
      const failed = tasks.filter((one) => one.outcome === 'failed');
      return failed.length === 0
        ? { outcome: 'done' }
        : {
            outcome: 'failed',
            why: `${failed.length} of ${tasks.length} tasks ended without being done`,
          };
    }
    if (tasks.some((one) => one.outcome === 'working')) return { outcome: 'working' };
    const stuck = tasks.find((one) => one.outcome === 'not-starting');
    return stuck ? { outcome: 'not-starting', why: stuck.why! } : { outcome: 'working' };
  };
  const { outcome, why } = settle();
  return {
    goal: goal.id,
    text: goal.text,
    state,
    outcome,
    ...(why ? { why } : {}),
    project: goal.project,
    tasks,
    cost: usage.length > 0 ? await costOf(ledger, deps.lanes, usage) : NO_COST,
  };
}

/** A multi-line value, indented under its label. */
export function block(label: string, text: string | null, indent: string): string[] {
  const lines = (text ?? '').trim().split(/\r?\n/);
  if (lines.length === 1) return [`${indent}${label}: ${lines[0] || '-'}`];
  return [`${indent}${label}:`, ...lines.map((line) => `${indent}  ${line}`)];
}

/** One output as a short phrase. */
export function outputText(
  output: ListedOutput,
  commit: TaskResult['commit'],
  merged = false,
): string {
  // A file whose copy of the folder is removed is on the branch it was committed to (P30 point 1),
  // and in your folder once merged.
  const gone = commit
    ? ` (on branch ${commit.branch}, ${merged ? 'merged into your folder' : commit.part ? 'only a part in your folder' : 'not in your folder yet'})`
    : ' (no longer in your folder)';
  const where =
    output.state === 'here' ? ` (at ${output.where})` : output.state === 'gone' ? gone : '';
  const named =
    output.state === 'gone' && (output.type === 'file' || output.type === 'doc')
      ? relInRepo(output)
      : output.value;
  return `${output.type} ${named}${where}`;
}

/** A file output's path inside its repository: its name under the removed copy of the folder. */
export function relInRepo(output: Pick<ListedOutput, 'where' | 'value'>): string {
  const copy = /[\\/]work[\\/][^\\/]+[\\/]t[\\/][0-9a-f]+[\\/](.+)$/i.exec(
    output.where || output.value,
  );
  const rel =
    copy?.[1] ?? (path.isAbsolute(output.value) ? path.basename(output.value) : output.value);
  return rel.replace(/\\/g, '/');
}

/** A run's line: its lane, the lane asked when it used another, how it ended and its cost. */
export function runLine(run: RunResult): string {
  const asked = run.asked ? ` (asked for ${run.asked})` : '';
  const how = run.state === 'running' ? 'running' : `ended ${run.endReason ?? ''}`.trim();
  const cost = run.cost ? `, ${run.cost.text}` : '';
  return `run ${shortId(run.run)} on ${run.lane}${asked}: ${how}${cost}${run.moved ? `; ${run.moved}` : ''}`;
}

/** How many lines of a failed check's output a result shows. */
const CHECK_TAIL_LINES = 15;

/** What a result waits for and the command for it, under its label. */
export function whyLines(result: TaskResult, indent: string): string[] {
  if (!result.why) return [];
  // An agent waiting on work it gave out reads that the decision is its own, not "needs-you".
  const label =
    result.outcome === 'needs-you' && result.why.includes('you gave it out')
      ? 'decide'
      : result.outcome === 'needs-you'
        ? 'waits for you'
        : result.outcome;
  return block(label, result.why, indent);
}

/** The end of what a failed check printed. */
export function checkTail(result: TaskResult, indent: string): string[] {
  if (result.checked?.state !== 'failed' || !result.checked.tail) return [];
  const tail = result.checked.tail.trim().split(/\r?\n/).slice(-CHECK_TAIL_LINES).join('\n');
  return block("the end of the check's output", tail, indent);
}

/** The lines of a result's report, cost and where, indented by `indent`. */
export function resultLines(result: TaskResult, indent = '  '): string[] {
  const lines: string[] = [];
  if (result.workDir) lines.push(`${indent}works in: ${result.workDir}`);
  if (result.canDo) lines.push(`${indent}the agent ${result.canDo}`);
  for (const line of result.unsavedRepos ?? []) lines.push(`${indent}${line}`);
  if (result.innerRepos) {
    const names = result.innerRepos.map((one) => `${one}/`).join(', ');
    lines.push(
      `${indent}${names} had a git repository of its own: the files are saved as normal files, and the copy with that history is kept`,
    );
  }
  lines.push(...whyLines(result, indent));
  if (result.report) {
    const report = result.report;
    lines.push(
      `${indent}report (run ${shortId(report.run)})${report.by === COMMAND ? `, report written by ${COMMAND}` : ''}:`,
    );
    const inner = `${indent}  `;
    lines.push(`${inner}STATUS: ${report.status ?? '-'}`);
    lines.push(...block('SUMMARY', report.summary, inner));
    const outputs = result.outputs.filter((one) => one.run === report.run && !one.found);
    if (outputs.length === 0) lines.push(`${inner}OUTPUTS: none`);
    else {
      lines.push(`${inner}OUTPUTS:`);
      for (const output of outputs)
        lines.push(`${inner}  ${outputText(output, result.commit, result.merged)}`);
    }
    lines.push(...checkTail(result, inner));
    lines.push(...block('UNSURE', report.unsure, inner));
    lines.push(...block('NEXT', report.next, inner));
  } else if (result.runs.length > 0) {
    lines.push(`${indent}report: none yet`);
  }
  // The worktree and its branch are on the `result:` line.
  const work = result.outputs.filter(
    (one) => one.found && one.type !== 'worktree' && one.type !== 'branch',
  );
  for (const output of work) {
    const text = outputText(output, result.commit, result.merged);
    lines.push(
      output.maybe
        ? `${indent}changed while it ran (may not be this agent): ${text}`
        : `${indent}made: ${text}`,
    );
  }
  for (const where of result.where) {
    // A removed copy of the folder isn't "gone": its work is on its branch (P30 point 1).
    if (where.kind === 'worktree' && !where.there) {
      lines.push(
        result.commit
          ? `${indent}result: on branch ${result.commit.branch}, ${result.merged ? 'merged into your folder' : result.commit.part ? 'only a part in your folder' : 'not in your folder yet'}`
          : `${indent}result: ${where.path}, no longer on disk`,
      );
      continue;
    }
    const what =
      where.kind === 'worktree'
        ? `copy of your folder ${where.path}${where.branch ? ` (branch ${where.branch})` : ''}`
        : where.kind === 'outputs'
          ? `outputs folder ${where.path}`
          : `the project's folder ${where.path}`;
    lines.push(`${indent}result: ${what}${where.there ? '' : ', no longer on disk'}`);
    // A task with no project has no folder of yours: its outputs are copied out by hand.
    if (where.kind === 'outputs' && result.project === null && where.there) {
      lines.push(`${indent}copy them where you want: ${copyOutCommand(where.path)}`);
    }
  }
  if (result.runs.length > 0) {
    // Tokens, never money (P38 point 9): `tokens: 41k`.
    lines.push(
      `${indent}tokens: ${result.cost.count > 0 ? tokensText(result.cost.count) : result.cost.text}`,
    );
    if (result.spend) lines.push(`${indent}where the tokens went: ${result.spend}`);
    for (const line of result.ownSetup) lines.push(`${indent}${line}`);
    // The plan's share is its own line, never beside the task's cost (P30 point 5).
    const share = planShare(result.cost);
    if (share !== '') lines.push(`${indent}${share}`);
  }
  if (result.conflict) lines.push(`${indent}merge: ${clashWords(result.conflict)}`);
  else if (result.merge === 'merged') lines.push(`${indent}merge: merged`);
  else if (result.merged) {
    lines.push(`${indent}merge: merged with ${shortId(result.fixedBy!.task)}`);
  } else if (result.part) {
    lines.push(`${indent}merge: only a part merged`);
  } else if (result.merge === 'undone' || result.fixedBy?.undone) {
    lines.push(`${indent}merge: undone`);
  }
  if (result.next) lines.push(`${indent}next: ${result.next}`);
  return lines;
}
