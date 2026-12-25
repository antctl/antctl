// `antctl plan` (FR-09.02, ADR-0022 point 9; P06 points 0.3 and 0.5): a goal's plan as a TOML
// file of `[[task]]` entries, each with a `key` unique in the plan, `to` (a person, or `bare`), its
// lane, effort, kind, waits, quiet minutes, a bare lane's abilities and credentials, and the
// brief's parts by name. A new version replaces the whole list and is matched by key: a new key
// creates a task; a key left out, or changed, drops its task if it never had a run (a changed one
// is created again); a task that has had a run must appear unchanged. Each new task gets the
// assignment checks at once, and a refusal names every bad entry.
import * as v from 'valibot';
import { effortFor } from '../agents/effort.js';
import type { AgentInfo } from '../agents/load.js';
import { agentRef, parseAgentRef } from '../agents/names.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { parseToml, validateToml } from '../files/toml.js';
import { EFFORTS, type Effort } from '../lanes/effort.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import { resolveLane } from '../lanes/resolve.js';
import { canonicalJson } from '../ledger/canonical.js';
import type { GoalRow, Ledger, NewGoalTask, PlanVersion, TaskOwner } from '../ledger/ledger.js';
import { badKind, isFinalTask } from '../ledger/states.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import type { Settings } from '../settings/settings.js';
import { writeBrief } from '../briefs/render.js';
import { checkWorktreeChoice } from './assign.js';
import { assignmentProblems } from './assignment.js';

const text = v.pipe(v.string(), v.minLength(1, "can't be empty"));

const EntrySchema = v.strictObject({
  key: v.pipe(
    v.string(),
    v.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'a key is letters, digits, ".", "_" and "-"'),
  ),
  to: text,
  lane: v.optional(text),
  effort: v.optional(v.picklist(EFFORTS, `must be one of ${EFFORTS.join(', ')}`)),
  kind: v.optional(v.string()),
  waits_for: v.optional(v.array(text)),
  quiet_minutes: v.optional(v.pipe(v.number(), v.minValue(0.001, 'must be more than 0'))),
  abilities: v.optional(v.array(text)),
  credentials: v.optional(v.array(text)),
  // Its worktree (FR-06.01): fresh, own, mine, or on:<key or task>.
  worktree: v.optional(text),
  task: text,
  done_when: text,
  inputs: v.optional(v.string()),
  outputs: v.optional(v.string()),
  parts: v.optional(v.record(v.string(), v.string())),
});

const PlanSchema = v.strictObject({
  task: v.pipe(v.array(EntrySchema), v.minLength(1, 'a plan has at least one [[task]]')),
});

export type PlanEntry = v.InferOutput<typeof EntrySchema>;

/** Parses a plan file; a problem names the file, line and key (exit 1). */
export function parsePlan(content: string, file: string): PlanEntry[] {
  return validateToml(PlanSchema, parseToml(content, file), content, file).task;
}

export interface PlanDeps {
  ledger: Ledger;
  /** Your colony, for the brief template. */
  home: string;
  lanes: LanesFile;
  agents: readonly AgentInfo[];
  loader: PartsLoader;
  settings: Settings;
}

export interface Planned {
  version: PlanVersion;
  kept: string[];
  /** Notes on its entries, e.g. a worktree choice that's ignored (DESIGN A3). */
  notes: string[];
}

/** An entry as versions compare it. */
function entryText(entry: PlanEntry): string {
  return canonicalJson(entry);
}

/** The entry's task text's first line, as the task's title. */
function titleOf(entry: PlanEntry): string {
  return entry.task.trim().split(/\r?\n/)[0]!.trim();
}

/**
 * Writes a new version of `goal`'s plan from `content` (the plan file's text), by its planner or
 * you; anyone else is refused and recorded.
 */
export async function writePlan(
  deps: PlanDeps,
  goal: GoalRow,
  content: string,
  file: string,
  why?: string,
): Promise<Planned> {
  const { ledger } = deps;
  const caller = ledger.callerRef();
  if (caller !== 'you' && caller !== goal.planner) {
    const reason = `only goal ${goal.id}'s planner (${goal.planner}) or you can write its plan`;
    await ledger.recordCommandRefusal({ command: `plan ${goal.id}`, why: reason });
    throw new RefusedError(reason);
  }
  if (goal.state === 'done' || goal.state === 'cancelled') {
    throw new RefusedError(`goal ${goal.id} is ${goal.state}; it takes no new plan`);
  }
  const entries = parsePlan(content, file);
  const problems: string[] = [];
  const notes: string[] = [];
  const keys = new Set<string>();
  for (const entry of entries) {
    if (keys.has(entry.key)) problems.push(`task ${entry.key}: the key is used twice`);
    keys.add(entry.key);
  }
  if (problems.length > 0)
    throw new UsageError(`the plan has problems:\n  ${problems.join('\n  ')}`);

  const versions = await ledger.planVersions(goal.id);
  const previous = versions.at(-1);
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const hadRun = async (task: string): Promise<boolean> => (await ledger.runs(task)).length > 0;
  const keep: Record<string, string> = {};
  const replace = new Set<string>();
  const drop: { key: string; id: string }[] = [];
  const ran = (key: string): string =>
    `task ${key}: it has had a run, so it must appear unchanged (change it with \`${COMMAND} task\` or \`${COMMAND} assign --task\`)`;
  for (const [key, id] of Object.entries(previous?.tasks ?? {})) {
    const task = await ledger.task(id);
    if (!task || (task.state === 'dropped' && !(await hadRun(id)))) continue;
    const entry = byKey.get(key);
    if (!entry || previous!.entries[key] === entryText(entry)) {
      // Unchanged; a key left out is settled below.
      keep[key] = id;
    } else if (await hadRun(id)) {
      problems.push(ran(key));
      keep[key] = id;
    } else {
      drop.push({ key, id });
      if (entry) replace.add(key);
    }
  }
  // A kept task waiting for one made again is made again too: it never ran, since what it waits
  // for never did.
  for (let changed = true; changed;) {
    changed = false;
    for (const [key, id] of Object.entries(keep)) {
      const waits = byKey.get(key)?.waits_for ?? [];
      if (!waits.some((wait) => replace.has(wait))) continue;
      if (await hadRun(id)) {
        problems.push(ran(key));
        continue;
      }
      delete keep[key];
      drop.push({ key, id });
      replace.add(key);
      changed = true;
    }
  }

  const goalTasks = await ledger.tasks({ goal: goal.id });
  const resolveWait = (wait: string): string | undefined => {
    if (byKey.has(wait)) return keep[wait] ?? wait;
    const matches = goalTasks.filter((task) => task.id === wait || task.id.endsWith(wait));
    return wait.length >= 6 && matches.length === 1 ? matches[0]!.id : undefined;
  };
  const create: NewGoalTask[] = [];
  for (const entry of entries) {
    if (keep[entry.key] !== undefined) continue;
    const problem = (why: string): void => void problems.push(`task ${entry.key}: ${why}`);
    let owner: TaskOwner | undefined;
    let lane = entry.lane === undefined ? undefined : resolveLane(deps.lanes.lanes, entry.lane);
    if (entry.to === 'bare') {
      if (lane === undefined) problem('a bare lane needs its `lane`');
      else owner = `bare:${lane}`;
    } else {
      const row = await ledger.agent(entry.to);
      if (!row || row.kind !== 'person') {
        problem(`there's no person ${entry.to}`);
      } else if (row.retiredAt !== null) {
        problem(`person ${entry.to} is retired`);
      } else {
        owner = agentRef('person', entry.to);
        lane ??= deps.agents.find((agent) => agent.name === entry.to)?.person?.default_lane;
        if (lane === undefined)
          problem(`person ${entry.to} has no default lane; give its \`lane\``);
      }
      if (entry.abilities || entry.credentials) {
        problem('`abilities` and `credentials` are for a bare lane; a person has its own');
      }
    }
    if (entry.kind !== undefined) {
      const bad = badKind(entry.kind);
      if (bad) problem(`its kind "${entry.kind}": ${bad}`);
    }
    const waitsFor: string[] = [];
    for (const wait of entry.waits_for ?? []) {
      const resolved = resolveWait(wait);
      if (resolved === undefined)
        problem(`it waits for "${wait}", which is no key of the plan or task of the goal`);
      else waitsFor.push(resolved);
    }
    if (owner === undefined || lane === undefined) continue;
    let worktree: string | undefined;
    let skipped: string | undefined;
    if (entry.worktree !== undefined) {
      // `on:<key>` names another entry of the plan, kept or new, or a task of the goal.
      const from = entry.worktree.startsWith('on:') ? entry.worktree.slice(3) : undefined;
      const resolved = from === undefined ? undefined : resolveWait(from);
      if (from !== undefined && resolved === undefined) {
        problem(`its worktree on:${from} names no key of the plan or task of the goal`);
      }
      try {
        const checked = await checkWorktreeChoice(deps, {
          choice: from === undefined ? entry.worktree : 'fresh',
          owner,
          project: goal.project,
          abilities: entry.abilities,
        });
        if (checked.note) {
          notes.push(`task ${entry.key}: ${checked.note}`);
          skipped = checked.note;
        }
        worktree = from === undefined ? entry.worktree : `on:${resolved ?? from}`;
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        problem(`its worktree: ${error.message}`);
      }
    }
    const effort: Effort = effortFor(
      entry.effort,
      deps.agents.find((agent) => agent.ref === owner),
      deps.settings.runs.effort,
    );
    const chain = goal.planner === 'you' ? [] : [goal.planner];
    for (const found of await assignmentProblems(deps, {
      assigner: goal.planner,
      chain,
      links: chain,
      owner,
      lane,
      effort,
      project: goal.project,
      ...(entry.abilities ? { abilities: entry.abilities } : {}),
      ...(entry.credentials ? { credentials: entry.credentials } : {}),
    })) {
      problem(found.why);
      if (found.limit) {
        await ledger.recordLimitRefusal({
          attempted: `plan ${goal.id} task ${entry.key}`,
          key: found.limit.key,
          on: found.limit.on,
          why: found.limit.why,
        });
      }
    }
    const brief: Record<string, unknown> = { task: entry.task, done_when: entry.done_when };
    if (entry.inputs !== undefined) brief.inputs = entry.inputs;
    if (entry.outputs !== undefined) brief.outputs = entry.outputs;
    if (entry.parts !== undefined) brief.parts = entry.parts;
    const text = await writeBrief(ledger, deps.home, {
      owner,
      project: goal.project,
      goal: goal.text,
      input: {
        ...entry.parts,
        task: entry.task,
        done_when: entry.done_when,
        inputs: entry.inputs,
        outputs: entry.outputs,
      },
    });
    create.push({
      brief: text,
      key: entry.key,
      goal: goal.id,
      title: titleOf(entry),
      ...(entry.kind === undefined ? {} : { kind: entry.kind }),
      owner,
      lane,
      ...(entry.effort === undefined ? {} : { effort: entry.effort }),
      chain,
      waitsFor,
      ...(entry.quiet_minutes === undefined ? {} : { quietMinutes: entry.quiet_minutes }),
      detail: {
        brief,
        ...(entry.abilities ? { abilities: entry.abilities } : {}),
        ...(entry.credentials ? { credentials: entry.credentials } : {}),
        ...(worktree ? { worktree } : {}),
        // The worktree it can't have, with why: it works in the folder (FR-06.17).
        ...(skipped ? { worktree_skipped: skipped } : {}),
      },
    });
  }
  // A key left out drops its task when it never had a run; a final task just leaves the plan.
  for (const [key, id] of Object.entries(keep)) {
    if (byKey.has(key)) continue;
    delete keep[key];
    if (!(await hadRun(id))) drop.push({ key, id });
    else if (!isFinalTask((await ledger.task(id))!.state)) problems.push(ran(key));
  }
  if (problems.length > 0) {
    const reason = `plan version ${versions.length + 1} of goal ${goal.id} is refused:\n  ${problems.join('\n  ')}`;
    await ledger.recordCommandRefusal({ command: `plan ${goal.id}`, why: reason });
    throw new RefusedError(reason);
  }
  const order: { key: string; id: string }[] = [];
  const left = [...drop];
  const waitsOf = new Map(
    await Promise.all(
      left.map(async (one) => [one.id, (await ledger.task(one.id))!.waitsFor] as const),
    ),
  );
  while (left.length > 0) {
    const next = left.findIndex(
      (one) => !left.some((other) => waitsOf.get(other.id)!.includes(one.id)),
    );
    order.push(...left.splice(next < 0 ? 0 : next, 1));
  }
  const version = await ledger.writePlan({
    goal: goal.id,
    text: content,
    ...(why === undefined ? {} : { why }),
    entries: Object.fromEntries(entries.map((entry) => [entry.key, entryText(entry)])),
    keep,
    drop: order.map((one) => one.id),
    dropKeys: order.map((one) => one.key),
    create,
  });
  return {
    version,
    kept: entries.map((entry) => entry.key).filter((key) => key in keep),
    notes,
  };
}

/** A person named on the command line as a planner: `person:<name>`, a current person. */
export async function plannerRef(ledger: Ledger, name: string): Promise<`person:${string}`> {
  const ref = parseAgentRef(name) ?? { kind: 'person' as const, name };
  const row = await ledger.agent(ref.name);
  if (!row || row.kind !== 'person') throw new AppError(`there's no person ${ref.name}`);
  if (row.retiredAt !== null) throw new RefusedError(`person ${ref.name} is retired`);
  return `person:${ref.name}`;
}
