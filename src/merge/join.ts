// The merge of a task that worked in a copy of the folder as it was, uncommitted work included (P74):
// its commit stands on a commit of your unsaved files, so it never goes to the main branch. Its own
// changes are put into the folder instead, uncommitted, as if they had been made there.
import { shortId } from '../cli/ids.js';
import type { HostDeps, ProjectRepo } from '../host-api/requests.js';
import { MERGE_EVENTS, WORKTREE_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { joinCopies } from '../worktrees/copies.js';
import type { MergeResult } from './merge.js';

interface WorktreeBody {
  path?: string;
  task?: string | null;
  to?: string | null;
  base?: string;
  snapshot?: boolean;
}

/**
 * The commit the changes of a task's copy count from, when it worked in a copy of the folder: also one
 * it took over, and one joined before. Undefined for any other worktree. Read from history, since the
 * copy itself may be gone by now.
 */
export async function copyBase(ledger: Ledger, task: string): Promise<string | undefined> {
  const rows = [
    ...(await ledger.history({ type: WORKTREE_EVENTS.created })),
    ...(await ledger.history({ type: WORKTREE_EVENTS.handover })),
  ]
    .sort((one, two) => one.seq - two.seq)
    .map((row) => row.body as WorktreeBody);
  const held = rows.filter((row) => row.task === task || row.to === task).at(-1)?.path;
  const ofPath = rows.filter((row) => row.path === held && held !== undefined);
  if (!ofPath.some((row) => row.snapshot === true)) return undefined;
  return ofPath.filter((row) => typeof row.base === 'string').at(-1)?.base;
}

/** Joins the work of `task` into the project's folder. */
export async function joinTask(
  deps: HostDeps,
  input: { task: TaskRow; repo: ProjectRepo; commit: string; base: string; by: string },
): Promise<MergeResult> {
  const { task, repo, commit, base, by } = input;
  const id = shortId(task.id);
  const done = await joinCopies(deps.git, repo.path, [{ id, base, head: commit }]);
  const clash = done.conflicts[0];
  if (clash !== undefined) {
    await deps.ledger.recordHarness(
      MERGE_EVENTS.conflict,
      { task: task.id, by, commit, main: 'the folder' },
      { project: task.project, tell: 'assigner' },
    );
    return {
      status: 'conflict',
      task: task.id,
      commit,
      text: `task ${id} isn't joined, nothing changed: ${clash.how.join('; ')}. Give it to an agent: \`${COMMAND} assign <who> --worktree copy --task "Put the changes of git commit ${commit.slice(0, 12)} (from ${base.slice(0, 12)}) into this folder and solve what conflicts"\``,
    };
  }
  await deps.ledger.recordHarness(
    MERGE_EVENTS.merged,
    { task: task.id, by, route: 'folder', commit, files: done.files.length },
    { project: task.project },
  );
  return {
    status: 'merged',
    task: task.id,
    commit,
    text: `joined task ${id} into ${repo.path}, uncommitted: ${done.files.length === 0 ? 'nothing new in it' : done.files.join(', ')}`,
  };
}
