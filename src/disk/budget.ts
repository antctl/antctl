// Disk budgets (ADR-0013 §9, ADR-0027 point 5, FR-06.08, FR-03.03; P08 point 0.10): optional, and
// with none set nothing is measured and no worktree is refused for disk. `disk_budget` on an agent
// is a limit counted over its creation tree: the worktrees of the tasks its tree owns (a person's
// reused ones included) and their browser copies. `[disk] disk_budget_gb` in the settings file is
// the total for `work/` and `browser/_tmp/`, shared stores included. A task that needs a new
// worktree while a budget is used up stays `queued` with the wait `disk`, its assigner told once;
// it starts when there's room again.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseAgentRef } from '../agents/names.js';
import { DISK_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { treeInput } from '../limits/check-data.js';
import { bytes } from '../limits/keys.js';
import type { Settings } from '../settings/settings.js';
import { choiceOf, handedFrom, personWorktreePath, worktreeDir } from '../worktrees/worktrees.js';
import type { DiskUse } from './measure.js';
import { sizeText } from '../units.js';

/** A budget that's used up: which, how much, and why in one line. */
export interface DiskOver {
  /** `total`, or the agent the `disk_budget` limit is set on. */
  on: string;
  budget: number;
  used: number;
  why: string;
}

/** The bookkeeping cursor of the tasks waiting for disk, so each assigner is told once. */
const WAITS = 'disk:waits';

/**
 * True when `task`'s next run makes a new worktree (ADR-0013 §2): a task in a project whose folder
 * is a git repository, with no worktree of its own yet, that takes
 * over no other task's, and isn't the person's reused one that's there already.
 */
export async function needsNewWorktree(
  ledger: Ledger,
  home: string,
  task: Pick<TaskRow, 'id' | 'project' | 'owner'>,
  abilities: readonly string[],
): Promise<boolean> {
  // Every task in a folder with version control has one, whatever its abilities (FR-06.20).
  void abilities;
  if (task.project === null) return false;
  const project = await ledger.project(task.project);
  if (!project?.path || !existsSync(path.join(project.path, '.git'))) return false;
  if (await ledger.worktreeOf(task.id)) return false;
  const choice = await choiceOf(ledger, task.id);
  if (handedFrom(choice) !== undefined) return false;
  if (choice === 'mine' && task.owner !== null) {
    const name = parseAgentRef(task.owner)?.name;
    if (name !== undefined) {
      const rel = await personWorktreePath(ledger, home, task.project, name);
      const row = await ledger.worktree(rel);
      if (row && row.removedAt === null && existsSync(worktreeDir(home, rel))) return false;
    }
  }
  return true;
}

/** The `disk_budget` limits holding for `agent` (its own and its creators'), with their trees. */
async function agentBudgets(
  ledger: Ledger,
  agent: string | undefined,
): Promise<{ on: string; budget: number; tree: Set<string> }[]> {
  if (agent === undefined || !parseAgentRef(agent)) return [];
  const input = await treeInput(ledger, agent);
  return input.limits
    .filter((limit) => limit.key === 'disk_budget')
    .map((limit) => ({
      on: limit.on,
      budget: bytes(limit.value),
      tree: new Set([...(input.trees.get(limit.on) ?? [limit.on]), ...input.subjects]),
    }));
}

/** True when any budget holds for `agent`: the total, or a `disk_budget` on it or above it. */
export async function anyBudget(
  ledger: Ledger,
  settings: Settings,
  agent: string | undefined,
): Promise<boolean> {
  return settings.disk.budgetBytes !== null || (await agentBudgets(ledger, agent)).length > 0;
}

/**
 * The first budget `agent`'s new worktree would go over (ADR-0013 §9), or undefined when there's
 * room: the total, then each `disk_budget` holding for the agent over its creation tree.
 */
export async function overBudget(
  ledger: Ledger,
  settings: Settings,
  agent: string | undefined,
  use: DiskUse,
): Promise<DiskOver | undefined> {
  const total = settings.disk.budgetBytes;
  if (total !== null && use.total >= total) {
    return {
      on: 'total',
      budget: total,
      used: use.total,
      why: `the total disk budget (${sizeText(total)}) is used up: ${sizeText(use.total)} in worktrees, stores and browser copies`,
    };
  }
  const budgets = await agentBudgets(ledger, agent);
  if (budgets.length === 0) return undefined;
  // Whose each worktree and browser copy is: its task's owner, else the agent it was made for.
  const owners = new Map<string, string | null>();
  const ownerOf = async (task: string | null): Promise<string | null> => {
    if (task === null) return null;
    if (!owners.has(task)) owners.set(task, (await ledger.task(task))?.owner ?? null);
    return owners.get(task)!;
  };
  const rows = new Map((await ledger.worktrees()).map((row) => [row.path, row]));
  for (const limit of budgets) {
    let used = 0;
    for (const [rel, size] of Object.entries(use.worktrees)) {
      const row = rows.get(rel);
      if (!row) continue;
      const owner = (await ownerOf(row.task)) ?? row.agent;
      if (owner !== null && limit.tree.has(owner)) used += size;
    }
    for (const [task, size] of Object.entries(use.browser)) {
      const owner = await ownerOf(task);
      if (owner !== null && limit.tree.has(owner)) used += size;
    }
    if (used >= limit.budget) {
      return {
        on: limit.on,
        budget: limit.budget,
        used,
        why: `${limit.on}'s disk_budget (${sizeText(limit.budget)}) is used up: its tree's worktrees and browser copies take ${sizeText(used)}`,
      };
    }
  }
  return undefined;
}

/** The tasks waiting for disk now. */
export async function diskWaits(ledger: Ledger): Promise<Set<string>> {
  try {
    const saved = await ledger.cursor(WAITS);
    return new Set(saved === undefined ? [] : (JSON.parse(saved) as string[]));
  } catch {
    return new Set();
  }
}

/**
 * Keeps `task` `queued` with the wait `disk` (ADR-0027 point 5): its assigner is told once, with a
 * `task.disk-wait` row, until it starts.
 */
export async function waitForDisk(ledger: Ledger, task: string, over: DiskOver): Promise<boolean> {
  const waits = await diskWaits(ledger);
  if (waits.has(task)) return false;
  await ledger.recordHarness(
    DISK_EVENTS.wait,
    {
      task,
      on: over.on,
      budget: over.budget,
      used: over.used,
      why: `task waits for disk: ${over.why}; it starts once cleanup frees room or the budget is raised`,
    },
    { tell: 'assigner', kind: 'alert' },
  );
  waits.add(task);
  await ledger.setCursor(WAITS, JSON.stringify([...waits]));
  return true;
}

/** `task` no longer waits for disk: it started, or isn't queued any more. */
export async function endDiskWait(ledger: Ledger, task: string): Promise<void> {
  const waits = await diskWaits(ledger);
  if (!waits.delete(task)) return;
  await ledger.setCursor(WAITS, JSON.stringify([...waits]));
}
