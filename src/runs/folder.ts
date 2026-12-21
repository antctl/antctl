// A task's own folder, `runs/<task-id>/` (ADR-0020, FR-11.25): created when the task gets its first
// run, holding the agent-tool config antctl writes for each turn, the start-up context, the
// working folder of a task that has no worktree, and the `antctl` launcher; deleted when the task
// is final. Nothing in it is in file history (ADR-0029).
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';

/** The folder holding every task's folder. */
export const RUNS_DIR = 'runs';

/** Task ids are UUIDs; anything else can't name a folder here. */
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What's inside a task's folder. */
export interface RunDirs {
  /** `runs/<task-id>/` */
  dir: string;
  /** The working folder of a task with no worktree (a test task). */
  work: string;
  /** Holds the `antctl` launcher, first on the run's PATH. */
  bin: string;
  /** The start-up context file (ADR-0008). */
  context: string;
}

export function runDirs(home: string, task: string): RunDirs {
  if (!TASK_ID.test(task)) throw new Error(`bad task id ${JSON.stringify(task)}`);
  const dir = path.join(home, RUNS_DIR, task);
  return {
    dir,
    work: path.join(dir, 'work'),
    bin: path.join(dir, 'bin'),
    context: path.join(dir, 'context.md'),
  };
}

/** Creates the task's folder and its working and launcher folders; true when it was new. */
export function createRunDir(home: string, task: string): boolean {
  const dirs = runDirs(home, task);
  const created = !existsSync(dirs.dir);
  for (const dir of [dirs.dir, dirs.work, dirs.bin]) mkdirSync(dir, { recursive: true });
  return created;
}

/** Deletes the task's folder and everything in it (a tool's whole home where it lives there). */
export async function removeRunDir(home: string, task: string): Promise<void> {
  // Windows may hold a file a moment after the process that used it exits.
  await rm(runDirs(home, task).dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}

/** The folder holding every task's outputs folder (ADR-0020, FR-12.18). */
export const OUTPUTS_DIR = 'outputs';

/**
 * A task's outputs folder, `outputs/<task-id>/` (P11 point 0.8): made at its first run and given
 * to its runs as `ANTCTL_OUTPUTS`, for files that belong to no repo. Unlike its run folder it's
 * kept after the task is final, until you delete it; file history and backups leave it out.
 */
export function outputsDir(home: string, task: string): string {
  if (!TASK_ID.test(task)) throw new Error(`bad task id ${JSON.stringify(task)}`);
  return path.join(home, OUTPUTS_DIR, task);
}
