// What the limit checks read from the ledger and lanes.toml (P05 phase 7; ADR-0009 §4, §5, §10;
// ADR-0030 points 2–4, 9): the limits holding for an agent and where each is set, the creation
// trees the tree-counted ones cover, the running tasks, and the pool's windows and usage. Every
// limit is read from its checked rows (FR-12.14).
import { outerProjects } from './companies.js';
import { parseAgentRef } from '../agents/names.js';
import { holds } from '../grants/grants.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger, TaskRow } from '../ledger/ledger.js';
import { readPoolViews } from '../quota/windows.js';
import {
  type BudgetCheck,
  type BudgetWindow,
  type HeldLimit,
  type ParallelCheck,
  type TreeInput,
} from './check.js';
import { keyInherit } from './keys.js';
import { currentLimits, treeLimits } from './limits.js';

/** The person a process runs as, when it holds an `as` grant. */
async function runsAs(ledger: Ledger, ref: string): Promise<string | undefined> {
  if (parseAgentRef(ref)?.kind !== 'process') return undefined;
  const as = (await holds(ledger, ref)).as;
  return as ? `person:${as.name}` : undefined;
}

/**
 * The limits holding for `ref` (`person:<name>`, `process:<name>` or `project:<name>`; none for
 * `bare` or you): its own; the tree-counted ones set on its creators above (ADR-0009 §5); and for
 * a process running as a person, the person's too (ADR-0009 §4).
 */
export async function heldLimits(ledger: Ledger, ref: string): Promise<HeldLimit[]> {
  if (ref === 'bare' || ref === 'you') return [];
  const out: HeldLimit[] = [...(await currentLimits(ledger, ref)).values()].map((entry) => ({
    key: entry.key,
    value: entry.value,
    on: ref,
    setter: entry.setter,
  }));
  // A project inside another is held by the outer one's companies too.
  if (ref.startsWith('project:')) {
    for (const outer of await outerProjects(ledger, ref.slice('project:'.length))) {
      const limit = (await currentLimits(ledger, `project:${outer}`)).get('allowed_vendors');
      if (!limit) continue;
      out.push({
        key: limit.key,
        value: limit.value,
        on: `project:${outer}`,
        setter: limit.setter,
      });
    }
  }
  const agent = parseAgentRef(ref);
  if (!agent) return out;
  for (const tree of await treeLimits(ledger, agent.name)) {
    out.push({ key: tree.key, value: tree.value, on: tree.on, setter: tree.setter });
  }
  const person = await runsAs(ledger, ref);
  if (person) out.push(...(await heldLimits(ledger, person)));
  return out;
}

/**
 * Whose run it is and the trees its tree-counted limits cover (FR-03.15): each agent such a limit
 * is set on, with everything it created, directly or through its creations.
 */
export async function treeInput(ledger: Ledger, ref: string): Promise<TreeInput> {
  const limits = await heldLimits(ledger, ref);
  const person = await runsAs(ledger, ref);
  const trees = new Map<string, Set<string>>();
  for (const limit of limits) {
    const agent = parseAgentRef(limit.on);
    if (!agent || keyInherit(limit.key) !== 'tree' || trees.has(limit.on)) continue;
    const below = await ledger.creationTree(agent.name);
    trees.set(limit.on, new Set([limit.on, ...below.map((one) => one.ref)]));
  }
  return { subjects: person ? [ref, person] : [ref], limits, trees };
}

/**
 * The agents that assigned `task` and every task above it (the one it is part of, or whose run
 * started it), nearest the top first, and those tasks' ids (P44 point 4): what an assigner's
 * `max_parallel` and `budget` count besides its creation tree.
 */
async function handedOnThrough(
  ledger: Ledger,
  task: TaskRow | undefined,
): Promise<{ assigners: string[]; tasks: string[] }> {
  const assigners: string[] = [];
  const tasks: string[] = [];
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
    tasks.push(at.id);
    // A flow's step was given out by whoever started the flow (P74).
    const by = await ledger.assignedBy(at);
    if (parseAgentRef(by)) assigners.unshift(by);
  }
  return { assigners, tasks };
}

/** The input of `checkParallel` for a run of `task` by `ref`; `handedOn` leaves out the task's own chain. */
export async function parallelInput(
  ledger: Ledger,
  ref: string,
  task?: string,
  handedOn = false,
): Promise<ParallelCheck> {
  const tree = await treeInput(ledger, ref);
  const counts = tree.limits.some((limit) => limit.key === 'max_parallel');
  // Each running task's assigners, so work handed on counts against whoever handed it (P44 point 4).
  const running = [];
  for (const run of await ledger.runningRuns()) {
    const links =
      counts && run.task !== null
        ? (await handedOnThrough(ledger, await ledger.task(run.task))).assigners
        : [];
    running.push({ task: run.task, agent: run.agent, links });
  }
  const above =
    handedOn && task !== undefined
      ? (await handedOnThrough(ledger, await ledger.task(task))).tasks
      : [];
  return {
    ...tree,
    running,
    ...(task === undefined ? {} : { task }),
    ...(above.length > 0 ? { except: above } : {}),
  };
}

/**
 * The input of `checkBudget` for a run of `ref` on `lane` (FR-03.09, FR-13.19, ADR-0030 point 9):
 * the lane's pool, its windows now (each its span and its size, P10 point 0.2), and every run's
 * usage on it in them, weighted by its lane. A lane lanes.toml doesn't list has no pool to check.
 */
export async function budgetInput(
  ledger: Ledger,
  home: string,
  ref: string,
  lane: string,
  now = Date.now(),
  /** The run's task's project, whose `budget` counts too (FR-03.24, P19 point 10). */
  project?: string,
): Promise<BudgetCheck | undefined> {
  const { file } = await readLanes(home);
  const pool = file.lanes[lane]?.pool;
  if (pool === undefined) return undefined;
  const view = (await readPoolViews(ledger, file, now, [pool])).get(pool)!;
  const tree = await treeInput(ledger, ref);
  // Each run's assigners, so work handed on counts against whoever handed it (P44 point 4).
  const counts = tree.limits.some((limit) => limit.key === 'budget');
  const projectLimits = project === undefined ? [] : await heldLimits(ledger, `project:${project}`);
  // A window with no size is held to its estimate (FR-13.19), worked out only for a budget.
  const estimates =
    counts || projectLimits.some((limit) => limit.key === 'budget')
      ? await (await import('../quota/estimate.js')).sizeEstimates(ledger, file, pool)
      : new Map<string, number>();
  const windows: BudgetWindow[] = view.windows
    .filter((window) => window.start !== null)
    .map((window) => ({
      name: window.name,
      start: window.start!,
      size: window.size ?? estimates.get(window.name),
      ...(window.size === undefined ? { estimated: true } : {}),
    }));
  const linksOf = new Map<string, string[]>();
  const usage = [];
  for (const one of view.usage) {
    let links: string[] = [];
    if (counts && one.task != null) {
      if (!linksOf.has(one.task)) {
        linksOf.set(
          one.task,
          (await handedOnThrough(ledger, await ledger.task(one.task))).assigners,
        );
      }
      links = linksOf.get(one.task)!;
    }
    usage.push({
      agent: one.agent,
      project: one.project ?? null,
      links,
      at: one.at,
      amount: one.amount,
    });
  }
  if (project === undefined) return { ...tree, pool, windows, usage };
  return { ...tree, pool, windows, usage, project: { name: project, limits: projectLimits } };
}
