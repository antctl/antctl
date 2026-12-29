// The disk cleanup job (ADR-0013 §8, FR-06.08; P08 point 0.10): plain code in the daemon's cycle,
// with no model. Each cycle it removes the worktrees the job may remove (a final task's own, and a
// retired person's reused one once its task moved) and the browser copies of final tasks; at most
// hourly, or when a budget is used up, it also deletes stale build output (the recipe's
// `build_output` folders untouched for `[disk] stale_output_days`), makes git forget its own copies
// whose folder is gone in each project, and deletes the files of flow runs that ended `[disk] flow_files_days` ago
// (`runs/flows/<run>/`) and the file versions in file history's store that nothing names. A
// worktree it can't remove is tried again later, and the first time it's told to a person with the
// `disk-cleanup` ability who works in that project, else to you. It only ever deletes inside
// `work/`, `browser/_tmp/`, `runs/flows/` and `history/blobs/` of your colony.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { agentDir, SETTINGS_FILES } from '../agents/files.js';
import { parsePersonToml } from '../agents/files.js';
import { shortId } from '../cli/ids.js';
import { dropUnnamed } from '../history/store.js';
import { DISK_EVENTS, type Ledger, type Recipient, type WorktreeRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import type { Settings } from '../settings/settings.js';
import type { GitEnv } from '../worktrees/git.js';
import { readRecipe } from '../worktrees/recipe.js';
import {
  pruneWorktrees,
  removableWorktrees,
  removeWorktree,
  worktreeDir,
  type WorktreeDeps,
} from '../worktrees/worktrees.js';
import { BROWSER_COPIES, forgetRemoved } from './measure.js';

/** The ability whose holders are woken when cleanup fails (FR-04.04). */
export const DISK_CLEANUP_ABILITY = 'disk-cleanup';

/** How long a worktree that couldn't be removed waits before the job tries again. */
export const RETRY_MS = 10 * 60_000;

/** How often the full job (stale output, pruning) runs when nothing presses. */
export const FULL_EVERY_MS = 60 * 60_000;

const CURSOR = 'disk:cleanup';

export interface CleanupDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  home: string;
  git: GitEnv;
  settings: Settings;
  /** The time now (ms); for tests. */
  now?: number;
  /** Removes a worktree's folder; tests fake it (`WorktreeDeps.remove`). */
  remove?: WorktreeDeps['remove'];
  /** Waits between tries of a removal; for tests. */
  wait?: WorktreeDeps['wait'];
}

/** What one pass of the job did. */
export interface Cleaned {
  worktrees: string[];
  browser: string[];
  /** Stale build output folders deleted, as `<worktree>/<folder>`. */
  output: string[];
  /** Flow runs whose files were deleted. */
  flows: string[];
  /** How many contents in file history's store were deleted, which nothing names. */
  versions: number;
  /** Projects whose repository's worktree entries were pruned. */
  pruned: string[];
  /** Worktrees it couldn't remove, with why. */
  failed: { path: string; why: string }[];
  /** Who was told about one it couldn't remove: a person or you. */
  told: { path: string; to: Recipient }[];
  /** Bytes freed besides whole worktrees and copies (stale output), as measured before deleting. */
  freed: number;
}

/** The job's bookkeeping: when the full job last ran, and the worktrees it failed to remove. */
interface JobState {
  full: number;
  failing: Record<string, { tries: number; next: number; told: boolean }>;
}

async function readState(ledger: Ledger): Promise<JobState> {
  try {
    const saved = await ledger.cursor(CURSOR);
    const parsed = saved === undefined ? {} : (JSON.parse(saved) as Partial<JobState>);
    return { full: parsed.full ?? 0, failing: parsed.failing ?? {} };
  } catch {
    return { full: 0, failing: {} };
  }
}

/** The newest change time of anything under `dir` (ms), links not followed. */
async function newest(dir: string): Promise<number> {
  let latest = 0;
  const walk = async (at: string): Promise<void> => {
    const stats = await lstat(at).catch(() => undefined);
    if (!stats) return;
    latest = Math.max(latest, stats.mtimeMs);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return;
    for (const name of await readdir(at).catch(() => [] as string[])) {
      await walk(path.join(at, name));
    }
  };
  await walk(dir);
  return latest;
}

/** The bytes under `dir`, links not followed; for what deleting it freed. */
async function bytesUnder(dir: string): Promise<number> {
  const stats = await lstat(dir).catch(() => undefined);
  if (!stats || stats.isSymbolicLink()) return 0;
  if (!stats.isDirectory()) return stats.size;
  let sum = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    sum += await bytesUnder(path.join(dir, name));
  }
  return sum;
}

/**
 * A person with `disk-cleanup` who works in `project`: one with the project's folder in its own
 * folder (FR-01.05), else one that owns a task in it; none when there's no such person.
 */
export async function cleanupPerson(
  ledger: Ledger,
  home: string,
  project: string,
): Promise<string | undefined> {
  const holders: { name: string; projects: string[] }[] = [];
  for (const agent of await ledger.agents()) {
    if (agent.kind !== 'person' || agent.retiredAt !== null) continue;
    const dir = agentDir(home, 'person', agent.name);
    const file = path.join(dir, SETTINGS_FILES.person);
    try {
      const settings = parsePersonToml(readFileSync(file, 'utf8'), file);
      if (!settings.abilities.includes(DISK_CLEANUP_ABILITY)) continue;
    } catch {
      continue;
    }
    const projects = existsSync(path.join(dir, 'projects'))
      ? readdirSync(path.join(dir, 'projects'), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : [];
    holders.push({ name: agent.name, projects });
  }
  const own = holders.find((one) => one.projects.includes(project));
  if (own) return own.name;
  const tasks = await ledger.tasks({});
  return holders.find((one) =>
    tasks.some((task) => task.project === project && task.owner === `person:${one.name}`),
  )?.name;
}

/** Tells someone a worktree couldn't be removed (ADR-0013 §8): the project's cleaner, else you. */
async function tellStuck(
  deps: CleanupDeps,
  row: WorktreeRow,
  why: string,
  tries: number,
): Promise<Recipient> {
  const person = await cleanupPerson(deps.ledger, deps.home, row.project);
  const to: Recipient = person ? `person:${person}` : 'you';
  await deps.ledger.recordHarness(
    DISK_EVENTS.stuck,
    {
      path: row.path,
      project: row.project,
      ...(row.task === null ? {} : { task: row.task }),
      to,
      tries,
      why: `worktree ${row.path} couldn't be removed after ${tries} tries (${why}); something may hold a file in it open`,
    },
    { project: row.project, tell: to, kind: 'alert' },
  );
  return to;
}

/** Deletes the build output untouched for longer than the setting in each worktree that's there. */
async function staleOutput(deps: CleanupDeps, now: number, out: Cleaned): Promise<void> {
  const recipes = new Map<string, string[]>();
  for (const row of await deps.ledger.worktrees()) {
    if (!recipes.has(row.project)) {
      const read = await readRecipe(deps.home, row.project);
      recipes.set(row.project, read && 'recipe' in read ? (read.recipe.build_output ?? []) : []);
    }
    for (const folder of recipes.get(row.project)!) {
      const dir = path.join(worktreeDir(deps.home, row.path), ...folder.split(/[\\/]/));
      if (!existsSync(dir)) continue;
      if (now - (await newest(dir)) < deps.settings.disk.staleOutputMs) continue;
      const bytes = await bytesUnder(dir);
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        out.output.push(`${row.path}/${folder.replace(/\\/g, '/')}`);
        out.freed += bytes;
      } catch {
        // A file held open: the next full pass tries again.
      }
    }
  }
}

/**
 * Deletes the files of each flow run that ended longer ago than the setting. One whose sessions are
 * still to be cleaned (`kept/`) stays until they are; one the ledger doesn't know isn't touched.
 */
async function oldFlowFiles(deps: CleanupDeps, now: number, out: Cleaned): Promise<void> {
  const root = path.join(deps.home, 'runs', 'flows');
  for (const id of await readdir(root).catch(() => [] as string[])) {
    const run = await deps.ledger.flowRun(id);
    if (run?.id !== id || run.endedAt === null) continue;
    if (now - Date.parse(run.endedAt) < deps.settings.disk.flowFilesMs) continue;
    const dir = path.join(root, id);
    if ((await readdir(path.join(dir, 'kept')).catch(() => [])).length > 0) continue;
    const bytes = await bytesUnder(dir);
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      out.flows.push(id);
      out.freed += bytes;
    } catch {
      // A file held open: the next full pass tries again.
    }
  }
}

/**
 * One pass of the job: the removable worktrees and final tasks' browser copies always, the full job
 * (stale output, pruning) when `full` or an hour has passed. Records what it removed.
 */
export async function cleanUpDisk(
  deps: CleanupDeps,
  options: { full?: boolean } = {},
): Promise<Cleaned> {
  const { ledger } = deps;
  const now = deps.now ?? Date.now();
  const state = await readState(ledger);
  const before = JSON.stringify(state);
  const out: Cleaned = {
    worktrees: [],
    browser: [],
    output: [],
    flows: [],
    versions: 0,
    pruned: [],
    failed: [],
    told: [],
    freed: 0,
  };
  const removable = await removableWorktrees(ledger);
  const paths = new Set(removable.map((row) => row.path));
  for (const known of Object.keys(state.failing)) {
    if (!paths.has(known)) delete state.failing[known];
  }
  for (const row of removable) {
    const failing = state.failing[row.path];
    if (failing && failing.next > now && !options.full) continue;
    const removal = await removeWorktree(
      {
        ledger,
        home: deps.home,
        git: deps.git,
        ...(deps.remove ? { remove: deps.remove } : {}),
        ...(deps.wait ? { wait: deps.wait } : {}),
      },
      row,
      {
        tries: deps.settings.disk.removeTries,
        why: row.task === null ? 'cleanup' : `cleanup: task ${shortId(row.task)} is done with it`,
      },
    ).catch((error: unknown) => ({
      removed: false,
      tries: 0,
      why: error instanceof Error ? error.message : String(error),
    }));
    if (removal.removed) {
      out.worktrees.push(row.path);
      delete state.failing[row.path];
      continue;
    }
    if ('kept' in removal && removal.kept === true) {
      // Kept for its unsaved work, which `status` says: not a failure, and looked at again later.
      state.failing[row.path] = { tries: 0, next: now + RETRY_MS, told: false };
      continue;
    }
    const why = removal.why ?? '?';
    const tries = (failing?.tries ?? 0) + removal.tries;
    out.failed.push({ path: row.path, why });
    let told = failing?.told ?? false;
    if (!told) {
      out.told.push({ path: row.path, to: await tellStuck(deps, row, why, tries) });
      told = true;
    }
    state.failing[row.path] = { tries, next: now + RETRY_MS, told };
  }
  // The browser copies of final tasks (ADR-0016); one whose task isn't known goes at the
  // daemon's start (removeStaleCopies), never while the daemon runs.
  const copies = path.join(deps.home, BROWSER_COPIES);
  if (existsSync(copies)) {
    for (const entry of readdirSync(copies, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const task = await ledger.task(entry.name);
      if (!task || !isFinalTask(task.state)) continue;
      try {
        await rm(path.join(copies, entry.name), {
          recursive: true,
          force: true,
          maxRetries: 2,
          retryDelay: 100,
        });
        out.browser.push(entry.name);
      } catch {
        // Held open: the next pass tries again.
      }
    }
  }
  // Asked for (a budget is used up), at most once a minute; else hourly.
  if ((options.full && now - state.full >= 60_000) || now - state.full >= FULL_EVERY_MS) {
    state.full = now;
    await staleOutput(deps, now, out);
    await oldFlowFiles(deps, now, out);
    const busy = async (): Promise<boolean> => (await ledger.runningRuns()).length > 0;
    if (!(await busy())) {
      const named = await ledger.storedVersions();
      out.versions = await dropUnnamed(deps.home, named, busy, now).catch(() => 0);
    }
    out.pruned = await pruneWorktrees({ ledger, home: deps.home, git: deps.git }).catch(() => []);
  }
  if (JSON.stringify(state) !== before) await ledger.setCursor(CURSOR, JSON.stringify(state));
  if (out.worktrees.length + out.browser.length + out.output.length + out.flows.length > 0) {
    await ledger.recordHarness(DISK_EVENTS.cleaned, {
      worktrees: out.worktrees,
      browser: out.browser,
      output: out.output,
      flows: out.flows,
      pruned: out.pruned,
      freed: out.freed,
    });
    await forgetRemoved(ledger, {
      worktrees: out.worktrees,
      browser: out.browser,
      bytes: out.freed,
    });
  }
  return out;
}
