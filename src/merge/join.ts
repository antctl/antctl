// The merge of a task that worked in a copy of the folder as it was, uncommitted work included (P74):
// its commit stands on a commit of your unsaved files, so it never goes to the main branch. Its own
// changes are put into the folder instead, uncommitted, as if they had been made there.
import { shortId } from '../cli/ids.js';
import type { HostDeps, ProjectRepo } from '../host-api/requests.js';
import { MERGE_EVENTS, WORKTREE_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { keptWords } from '../worktrees/aside.js';
import { joinCopies } from '../worktrees/copies.js';
import { git, type GitEnv } from '../worktrees/git.js';
import type { MergeResult } from './merge.js';
import { fixedJobs, mergeStandsOf, toldOfConflict } from './state.js';

interface WorktreeBody {
  path?: string;
  task?: string | null;
  to?: string | null;
  base?: string;
  snapshot?: boolean;
}

/**
 * The commit the changes of a task's copy count from, when it worked in a copy of the folder: also one
 * it took over, and one joined before. It is the newest recorded one that `commit` grew from: a later
 * one (the copy brought up to date over a conflict) would count the others' work as taken out again.
 * Undefined for any other worktree. Read from history, since the copy itself may be gone by now.
 */
export async function copyBase(
  ledger: Ledger,
  task: string,
  at: { git: GitEnv; repo: string; commit: string },
): Promise<string | undefined> {
  const rows = [
    ...(await ledger.history({ type: WORKTREE_EVENTS.created })),
    ...(await ledger.history({ type: WORKTREE_EVENTS.handover })),
  ]
    .sort((one, two) => one.seq - two.seq)
    .map((row) => row.body as WorktreeBody);
  const held = rows.filter((row) => row.task === task || row.to === task).at(-1)?.path;
  const ofPath = rows.filter((row) => row.path === held && held !== undefined);
  if (!ofPath.some((row) => row.snapshot === true)) return undefined;
  const bases = ofPath.flatMap((row) => (typeof row.base === 'string' ? [row.base] : []));
  for (const base of [...bases].reverse()) {
    const args = ['merge-base', '--is-ancestor', base, at.commit];
    if ((await git(at.git, at.repo, args)).code === 0) return base;
  }
  // None it grew from (its history was rewritten): the one the copy was made from.
  return bases[0];
}

/**
 * The commit a task is joined from: `base`; or the commit of it joined before, so that only what is
 * new goes in; or, for a fix, the commit of a job it fixes that is in the folder already, since
 * joining that change again over the fix's edits of it would conflict.
 */
export async function joinBase(
  ledger: Ledger,
  task: string,
  at: { git: GitEnv; repo: string; commit: string },
  base: string,
): Promise<string> {
  const grewFrom = async (one: string, of: string): Promise<boolean> =>
    (await git(at.git, at.repo, ['merge-base', '--is-ancestor', one, of])).code === 0;
  const mergedOf = async (one: string): Promise<string | undefined> =>
    (await mergeStandsOf(ledger, one))
      ? (await ledger.history({ type: MERGE_EVENTS.merged }))
          .map((row) => row.body as { task?: string; commit?: string })
          .filter((body) => body.task === one)
          .at(-1)?.commit
      : undefined;
  // Its own earlier join, unless the copy was brought up to date after it (`base` is newer then).
  const own = await mergedOf(task);
  if (own !== undefined && own !== at.commit) {
    if ((await grewFrom(base, own)) && (await grewFrom(own, at.commit))) return own;
  }
  for (const first of await fixedJobs(ledger, task)) {
    const merged = await mergedOf(first);
    if (merged !== undefined && (await grewFrom(merged, at.commit))) return merged;
  }
  return base;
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
    if (!(await toldOfConflict(deps.ledger, task.id, commit, { folder: repo.path }))) {
      await deps.ledger.recordHarness(
        MERGE_EVENTS.conflict,
        { task: task.id, by, commit, main: 'your folder', folder: repo.path, files: clash.files },
        { project: task.project, tell: 'assigner' },
      );
    }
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
  const left =
    done.kept.length === 0 ? '' : `; ${keptWords(done.kept)} (see them: ${COMMAND} diff ${id})`;
  return {
    status: 'merged',
    task: task.id,
    commit,
    text: `joined task ${id} into ${repo.path}, uncommitted: ${done.files.length === 0 ? 'nothing new in it' : done.files.join(', ')}${left}`,
  };
}
