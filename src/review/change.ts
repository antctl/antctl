// The change a job's built-in review looks at: the work of the task it reviews (`--reviews`), else
// what isn't committed in its project's folder.
import { existsSync } from 'node:fs';
import { AppError } from '../errors.js';
import { changesBaseOf, changesSince } from '../flows/changes.js';
import type { Ledger, TaskRow } from '../ledger/ledger.js';
import { taskChange } from '../outputs/change.js';
import { redactText } from '../redact/redact.js';
import type { GitEnv } from '../worktrees/git.js';

export interface Change {
  /** The diff; empty when there is none. */
  diff: string;
  /** The commits a verdict is given for. */
  shas: string[];
}

/** What isn't committed in `folder`, new files too. */
async function unsaved(git: GitEnv, folder: string): Promise<string> {
  const base = await changesBaseOf(git, folder);
  if (base === undefined) return '';
  return (await changesSince(git, folder, { commit: base.commit, files: [] })) ?? '';
}

export async function jobChange(
  deps: { ledger: Ledger; home: string; git: GitEnv },
  task: TaskRow,
): Promise<Change> {
  const { ledger, git } = deps;
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  if (typeof created.reviews === 'string') {
    // Only the reviewed task's own change: never what else lies unsaved in the folder.
    const reviewed = await ledger.task(created.reviews);
    if (!reviewed) return { diff: '', shas: [] };
    try {
      const change = await taskChange(deps, reviewed);
      return {
        diff: redactText(change.diff.trim()).value,
        shas: change.commit && change.diff !== '' ? [change.commit] : [],
      };
    } catch (error) {
      // A commit that can't be read leaves nothing to review.
      if (!(error instanceof AppError)) throw error;
      return { diff: '', shas: [] };
    }
  }
  const folder =
    task.project === null ? undefined : ((await ledger.project(task.project))?.path ?? undefined);
  return {
    diff: folder === undefined || !existsSync(folder) ? '' : await unsaved(git, folder),
    shas: [],
  };
}
