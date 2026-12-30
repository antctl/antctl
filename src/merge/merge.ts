// Merging the exact commit handed in (ADR-0014, FR-06.04, FR-06.13, FR-06.14; P08 point 0.12): the
// commit is the task's latest `pr` or `commit` output, never a branch name, and a `--commit` that
// differs is refused. One merge at a time per repository, under the merge lease held by the serving
// process, so a merge in progress outlives `stop --all`, and none starts while a hold is in force.
// - On GitHub: the required checks are waited on, a required review your own account can't give is
//   handed to you as a request, and the pull request is merged with its handed-in head as `sha`, so
//   the host refuses a head that moved. A refusal records the host's reason, reads the rules again
//   and tries once more; it never loops.
// - Locally (no GitHub remote): the merge commit is made in a temporary detached worktree under
//   `work/<project>/_merge/`; then the main branch moves with `git update-ref <new> <old>`, or, when
//   your checkout is on it, with `git merge --ff-only` there only if none of the merge's paths has an
//   unsaved edit of yours; anything else is handed to you. A conflict merges nothing and is a
//   `merge.conflict` event for the task's assigner. Its git calls run no hooks, sign nothing, and
//   never touch your checkout's files otherwise.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { shortId } from '../cli/ids.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import {
  HOST_CALLS,
  HostError,
  checkInfos,
  checksVerdict,
  pullInfo,
  pullNumberOf,
  reviewInfos,
} from '../host-api/github.js';
import { fullCommit, handedIn, type HandedIn } from '../host-api/handed-in.js';
import { hostCall, projectRepo, type HostDeps, type ProjectRepo } from '../host-api/requests.js';
import { MERGE_EVENTS, WORKTREE_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { git, gitOut, gitWhy } from '../worktrees/git.js';
import { WORK_DIR } from '../worktrees/worktrees.js';
import { copyBase, joinBase, joinTask } from './join.js';
import { notSavedOf, notSavedWords } from '../reports/saved.js';
import { fastForward, keptWords } from '../worktrees/aside.js';
import { keptRules, readRules, type MergeRules } from './rules.js';
import {
  fixCommands,
  fixedJobs,
  mergeStandings,
  mergeStandsOf,
  mergeStateOf,
  toldOfConflict,
  undoToReapply,
} from './state.js';
import { undoOf } from '../outputs/undo.js';
import { projectFolder } from '../history/project.js';
import { sameFolder } from '../files/folders.js';

/**
 * What a merge came to; `in-place` for a task of a project folder without version control, whose
 * work is in the folder already (DESIGN A3 "A folder without version control").
 */
export type MergeStatus = 'merged' | 'waiting' | 'handed' | 'conflict' | 'refused' | 'in-place';

export interface MergeResult {
  status: MergeStatus;
  task: string;
  /** One line saying what happened, for the caller. */
  text: string;
  /** The commit handed in. */
  commit?: string;
  /** The commit the main branch is at after a merge. */
  mergedAs?: string;
}

export interface MergeInput {
  /** Who asks: you, or the agent of the run that called. */
  by: string;
  /** A task's id (or its end), a pull request's link, or its number. */
  target: string;
  /** The commit the caller means; refused when it isn't the one handed in. */
  commit?: string;
  /** A run's host credential (its `GH_TOKEN`), used for its own request. */
  token?: string;
}

/** The lease one merge of a repository holds (ADR-0014 §2). */
export const mergeLease = (project: string): string => `merge:${project}`;

/** The task `target` names: by id, or by a pull request it handed in. */
export async function targetTask(ledger: Ledger, target: string): Promise<TaskRow> {
  const text = target.trim();
  const number =
    /^#?(\d+)$/.exec(text)?.[1] ??
    (pullNumberOf(text) === undefined ? undefined : String(pullNumberOf(text)));
  if (number !== undefined) {
    const found: TaskRow[] = [];
    for (const task of await ledger.tasks()) {
      const handed = await handedIn(ledger, task.id);
      if (handed?.type !== 'pr' || pullNumberOf(handed.url) !== Number(number)) continue;
      if (text.includes('/') && handed.url.replace(/\/$/, '') !== text.replace(/\/$/, '')) continue;
      found.push(task);
    }
    if (found.length === 1) return found[0]!;
    if (found.length > 1) {
      throw new UsageError(`pull request ${number} was handed in by more than one task`, {
        fix: 'give the task instead',
      });
    }
    if (/^#?\d+$/.test(text) && text.length < 6) {
      throw new AppError(`no task handed in pull request ${number}`);
    }
  }
  const ids = await ledger.idsEndingWith('tasks', text.toLowerCase());
  if (ids.length !== 1 || text.length < 6) {
    throw new AppError(
      ids.length > 1
        ? `"${text}" ends more than one task`
        : `there's no task or handed-in pull request ${text}`,
      { fix: `\`${COMMAND} status\` shows the tasks` },
    );
  }
  return (await ledger.task(ids[0]!))!;
}

/** Records a refusal (ADR-0014 §1) and returns it. */
async function refused(
  ledger: Ledger,
  task: TaskRow,
  by: string,
  why: string,
  extra: Record<string, unknown> = {},
): Promise<MergeResult> {
  await ledger.recordHarness(MERGE_EVENTS.refused, { task: task.id, by, why, ...extra });
  return { status: 'refused', task: task.id, text: `not merged: ${why}` };
}

/** The task's open requests that hand its merge to you. */
async function openMergeRequests(ledger: Ledger, task: string): Promise<string[]> {
  const out: string[] = [];
  for (const request of await ledger.requests({ task, state: 'open' })) {
    if ((await ledger.requestPurpose(request.id)).purpose === 'merge') out.push(request.id);
  }
  return out;
}

/**
 * Hands the merge to you as a request (ADR-0014 §1–2) and returns it. An open one for the same
 * reason and commit is used again; one for another reason is withdrawn.
 */
async function handed(
  ledger: Ledger,
  task: TaskRow,
  commit: string,
  why: string,
  question: string,
): Promise<MergeResult> {
  const rows = await ledger.history({ type: MERGE_EVENTS.handed });
  for (const open of await openMergeRequests(ledger, task.id)) {
    const last = rows.filter((row) => (row.body as { request?: string }).request === open).at(-1);
    const body = last?.body as { why?: string; commit?: string } | undefined;
    if (body?.why === why && body.commit === commit) {
      return {
        status: 'handed',
        task: task.id,
        commit,
        text: `still handed to you as request ${shortId(open)}: ${why}`,
      };
    }
    await ledger.withdrawRequest(open, 'the merge is handed to you for another reason');
  }
  const request = await ledger.handToYou({ task: task.id, question, purpose: 'merge' });
  await ledger.recordHarness(MERGE_EVENTS.handed, { task: task.id, why, request, commit });
  return {
    status: 'handed',
    task: task.id,
    commit,
    text: `handed to you as request ${shortId(request)}: ${why}`,
  };
}

/**
 * Who may merge (FR-06.13): you, or a run whose agent has the `pull-requests` ability. Anyone else
 * is refused and recorded.
 */
export async function mayMerge(
  ledger: Ledger,
  by: string,
  abilities: readonly string[],
  target: string,
): Promise<string | undefined> {
  if (by === 'you' || abilities.includes('pull-requests')) return undefined;
  const why = `${by} hasn't the pull-requests ability, so it may not merge`;
  await ledger.recordHarness(MERGE_EVENTS.refused, { target, by, why });
  return why;
}

/**
 * Why `task` isn't merged by itself: a job that fixes it holds its change too. Undefined when none
 * does, or when its own change was merged or undone before. `alone`: this one's commit was named, which
 * counts only while the fix isn't merged, since after that its change went in, or out, with the fix.
 */
async function fixedElsewhere(
  ledger: Ledger,
  task: string,
  commit: string,
  alone: boolean,
): Promise<string | undefined> {
  const { state, fixedBy } = await mergeStandings(ledger)(task);
  if (state !== null || !fixedBy || (alone && fixedBy.state === null)) return undefined;
  const [first, fix] = [shortId(task), shortId(fixedBy.task)];
  const start = `task ${first} ${fixedBy.done ? 'was fixed' : 'is being fixed'} by task ${fix}`;
  if (fixedBy.state === 'merged') {
    return `${start}: its change was merged with task ${fix}, so there is nothing more to do`;
  }
  if (fixedBy.state === 'undone') {
    return `${start}, whose merge was undone: \`${COMMAND} merge ${fix}\` brings both in again`;
  }
  const only = `(only the first one: \`${COMMAND} merge ${first} --commit ${commit.slice(0, 12)}\`)`;
  if (fixedBy.needs) {
    const { go, drop } = fixCommands(fixedBy);
    const then = `then \`${COMMAND} merge ${fix}\``;
    const way =
      fixedBy.needs === 'answer'
        ? `which waits for an answer: \`${go}\` shows what it asks, ${then}`
        : `which stopped short: \`${go}\`, ${then}${drop ? `; or \`${drop}\`, to be free of it` : ''}`;
    return `${start}, ${way} ${only}`;
  }
  return fixedBy.done
    ? `${start}, which holds its change too: \`${COMMAND} merge ${fix}\` ${only}`
    : `${start}, which isn't done yet: wait for it (\`${COMMAND} wait ${fix}\`), then \`${COMMAND} merge ${fix}\` ${only}`;
}

/**
 * Why a fix can't be merged now: a job it fixes was merged and then undone, so the main branch has
 * that commit in its history but not its change, and merging the fix would leave it out.
 */
async function fixedUndone(ledger: Ledger, task: string): Promise<string | undefined> {
  if (await mergeStandsOf(ledger, task)) return undefined;
  for (const first of await fixedJobs(ledger, task)) {
    if ((await mergeStateOf(ledger, first)) !== 'undone') continue;
    return `task ${shortId(task)} fixes task ${shortId(first)}, whose merge was undone, so this one would leave that change out: \`${COMMAND} merge ${shortId(first)}\` first, then \`${COMMAND} merge ${shortId(task)}\``;
  }
  return undefined;
}

/** Merges what `input.target`'s task handed in (ADR-0014). */
export async function mergeTask(deps: HostDeps, input: MergeInput): Promise<MergeResult> {
  const result = await attemptMerge(deps, input);
  // A merge that went through, or stopped on a conflict, leaves nothing handed to you.
  if (['merged', 'in-place', 'conflict'].includes(result.status)) {
    const why = result.status === 'conflict' ? 'the merge now conflicts' : 'the work is merged now';
    for (const open of await openMergeRequests(deps.ledger, result.task)) {
      await deps.ledger.withdrawRequest(open, why);
    }
  }
  return result;
}

async function attemptMerge(deps: HostDeps, input: MergeInput): Promise<MergeResult> {
  const { ledger } = deps;
  const task = await targetTask(ledger, input.target);
  // The project's repository is looked up once: each lookup is two git processes (P19 point 9).
  let repoLookup: Promise<ProjectRepo | undefined> | undefined;
  const repoOfTask = (): Promise<ProjectRepo | undefined> =>
    (repoLookup ??=
      task.project === null ? Promise.resolve(undefined) : projectRepo(deps, task.project));
  // Nothing to merge in a folder without version control: the work is in place (DESIGN A3).
  if (task.project !== null) {
    const folder = await projectFolder(ledger, task.project);
    if (folder !== undefined && !(await repoOfTask())) {
      return {
        status: 'in-place',
        task: task.id,
        text: `nothing to merge: project ${task.project}'s folder has no version control, so task ${shortId(task.id)}'s work is in place there`,
      };
    }
  }
  const work = await handedIn(ledger, task.id);
  // What an earlier run handed in isn't the job's work when the last one's couldn't be saved.
  const lost = work?.type === 'pr' ? undefined : await notSavedOf(ledger, task.id);
  if (lost)
    return refused(
      ledger,
      task,
      input.by,
      `task ${shortId(task.id)} is ${task.state}, ${notSavedWords(lost)}`,
    );
  if (!work)
    return refused(
      ledger,
      task,
      input.by,
      `task ${shortId(task.id)} handed in no pr or commit output`,
    );
  let commit = work.sha;
  if (commit === undefined) {
    return refused(
      ledger,
      task,
      input.by,
      `the pull request ${work.type === 'pr' ? work.url : ''} was handed in with no commit read`,
    );
  }
  const early = await repoOfTask();
  if (work.type === 'commit' && early) {
    // The handed-in id as a full sha (a short one works); every git call and line below uses it.
    const full = await fullCommit(deps.git, early.path, commit);
    if (!full) {
      return refused(
        ledger,
        task,
        input.by,
        `commit ${commit} isn't a single commit of ${early.path}`,
        {
          commit,
        },
      );
    }
    commit = full;
  }
  // The caller's id as a full sha too, from the same repository, so the two compare as full shas.
  const wanted =
    input.commit !== undefined && input.commit.length >= 7 && early
      ? await fullCommit(deps.git, early.path, input.commit)
      : undefined;
  if (
    input.commit !== undefined &&
    !(wanted !== undefined
      ? wanted === commit
      : input.commit.length >= 7 && commit.startsWith(input.commit.toLowerCase()))
  ) {
    return refused(
      ledger,
      task,
      input.by,
      `commit ${input.commit} isn't the one handed in (${commit})`,
      { commit },
    );
  }
  const elsewhere = await fixedElsewhere(ledger, task.id, commit, input.commit !== undefined);
  const left = elsewhere ?? (await fixedUndone(ledger, task.id));
  if (left !== undefined) return refused(ledger, task, input.by, left, { commit });
  if (await ledger.holdActive()) {
    return refused(
      ledger,
      task,
      input.by,
      `no merge starts while \`${COMMAND} stop --all\` is in force; \`${COMMAND} resume\` lifts it`,
    );
  }
  if (task.project === null)
    return refused(ledger, task, input.by, `task ${shortId(task.id)} has no project`);
  const repo = await repoOfTask();
  if (!repo)
    return refused(
      ledger,
      task,
      input.by,
      `project ${task.project}'s folder isn't a git repository`,
    );
  const lease = await ledger.takeLease(mergeLease(task.project));
  if (!lease.taken) {
    return refused(ledger, task, input.by, `another merge of ${task.project} is in progress`);
  }
  try {
    // One that worked in a copy of the folder as it was is joined into the folder (P74).
    const base =
      work.type === 'commit'
        ? await copyBase(ledger, task.id, { git: deps.git, repo: repo.path, commit })
        : undefined;
    if (base !== undefined) {
      const from = await joinBase(
        ledger,
        task.id,
        { git: deps.git, repo: repo.path, commit },
        base,
      );
      return await joinTask(deps, { task, repo, commit, base: from, by: input.by });
    }
    const rules = (await keptRules(deps.home, task.project)) ?? (await readRules(deps, repo));
    if (work.type === 'pr') {
      if (!repo.github) {
        return await refused(
          ledger,
          task,
          input.by,
          `project ${task.project} has no GitHub remote to merge ${work.url} on`,
        );
      }
      return await onHost(deps, {
        task,
        repo: { ...repo, github: repo.github },
        work,
        commit,
        rules,
        input,
      });
    }
    return await locally(deps, { task, repo, work, commit, rules, by: input.by });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return refused(ledger, task, input.by, error.message);
  } finally {
    await ledger.releaseLease(mergeLease(task.project));
  }
}

interface HostMerge {
  task: TaskRow;
  repo: ProjectRepo & { github: NonNullable<ProjectRepo['github']> };
  work: Extract<HandedIn, { type: 'pr' }>;
  commit: string;
  rules: MergeRules;
  input: MergeInput;
}

/** The merge on GitHub (ADR-0014 §1–2): checks, reviews, then `PUT …/merge` with the sha. */
async function onHost(deps: HostDeps, merge: HostMerge, retried = false): Promise<MergeResult> {
  const { ledger } = deps;
  const { task, repo, work, commit, rules, input } = merge;
  const number = pullNumberOf(work.url, repo.github);
  if (number === undefined)
    return refused(
      ledger,
      task,
      input.by,
      `${work.url} isn't a pull request of ${repo.github.owner}/${repo.github.repo}`,
    );
  const pull = pullInfo(await hostCall(deps, HOST_CALLS.pull(repo.github, number), input.token));
  // Merged at another head: what was handed in after that merge isn't in.
  const head = pull.head.sha.toLowerCase();
  if (pull.merged && head !== '' && !head.startsWith(commit.toLowerCase()))
    return refused(
      ledger,
      task,
      input.by,
      `${work.url} was merged without commit ${commit.slice(0, 12)}: hand that in with a new pull request`,
      { commit },
    );
  if (pull.merged)
    return { status: 'merged', task: task.id, commit, text: `${work.url} is merged already` };
  if (pull.state === 'closed') return refused(ledger, task, input.by, `${work.url} is closed`);
  const verdict = checksVerdict(
    checkInfos(await hostCall(deps, HOST_CALLS.checks(repo.github, commit), input.token)),
    rules.required_checks,
  );
  if (rules.required_checks.length > 0 && verdict.state === 'failure') {
    return refused(ledger, task, input.by, `required checks failed: ${verdict.failed.join(', ')}`, {
      commit,
    });
  }
  if (rules.required_checks.length > 0 && verdict.state !== 'success') {
    return {
      status: 'waiting',
      task: task.id,
      commit,
      text: `not merged yet: waits for the checks ${verdict.waiting.join(', ')}; the pr.checks event wakes the task's assigner when they finish`,
    };
  }
  if (rules.required_reviews > 0) {
    const latest = new Map<string, string>();
    for (const review of reviewInfos(
      await hostCall(deps, HOST_CALLS.reviews(repo.github, number), input.token),
    )) {
      if (review.reviewer && review.state !== 'COMMENTED' && review.state !== 'PENDING')
        latest.set(review.reviewer, review.state);
    }
    const approvals = [...latest.values()].filter((state) => state === 'APPROVED').length;
    if (approvals < rules.required_reviews) {
      const login = ((await hostCall(deps, HOST_CALLS.user(), input.token)) as { login?: unknown })
        .login;
      if (pull.author !== null && pull.author === login) {
        return handed(
          ledger,
          task,
          commit,
          `${work.url} needs ${rules.required_reviews} approving review(s), and it's your own account's, which can't approve it`,
          `Task ${shortId(task.id)}'s pull request ${work.url} needs ${rules.required_reviews} approving review(s) before it merges, and it was opened by your own account, so no one with merge rights can review it but you. Review and merge it on the host, or give agents their own identity on the host.`,
        );
      }
      return {
        status: 'waiting',
        task: task.id,
        commit,
        text: `not merged yet: waits for ${rules.required_reviews - approvals} more approving review(s); the pr.review event wakes the task's assigner`,
      };
    }
  }
  try {
    await hostCall(deps, HOST_CALLS.merge(repo.github, number, commit, rules.method), input.token);
  } catch (error) {
    if (!(error instanceof HostError) || error.unreachable) throw error;
    const why = `the host refused: ${error.message.replace(/^the host said /, '')}`;
    await ledger.recordHarness(MERGE_EVENTS.refused, {
      task: task.id,
      by: input.by,
      why,
      commit,
      pr: work.url,
    });
    if (retried) return { status: 'refused', task: task.id, commit, text: `not merged: ${why}` };
    // The rules again, then one more try on the route they allow (ADR-0014 §1).
    const rules2 = await readRules(deps, repo);
    return onHost(deps, { ...merge, rules: rules2 }, true);
  }
  await ledger.recordHarness(
    MERGE_EVENTS.merged,
    { task: task.id, by: input.by, route: 'host', pr: work.url, commit, method: rules.method },
    { tell: 'assigner' },
  );
  if (task.state === 'in-review')
    await ledger.recordOutcome(task.id, 'merged', { pr: work.url, head: commit });
  return {
    status: 'merged',
    task: task.id,
    commit,
    text: `merged ${work.url} at ${commit.slice(0, 12)} (${rules.method})`,
  };
}

interface LocalMerge {
  task: TaskRow;
  repo: ProjectRepo;
  work: HandedIn;
  commit: string;
  rules: MergeRules;
  by: string;
}

/** Paths with unsaved edits in a checkout, from `git --no-optional-locks status --porcelain`. */
function dirtyPaths(porcelain: string): Set<string> {
  const out = new Set<string>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    for (const one of line.slice(3).split(' -> ')) out.add(one.replace(/^"|"$/g, ''));
  }
  return out;
}

/**
 * Whether two paths are one checkout: the same folder on the disk, which knows better than their
 * names whether case, a space at the end or a link makes a difference.
 */
export function sameCheckout(a: string, b: string): boolean {
  try {
    const [one, other] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    if (one.ino !== 0n && other.ino !== 0n) return one.dev === other.dev && one.ino === other.ino;
  } catch {
    // One is gone: their names then.
  }
  return sameFolder(a, b);
}

/** Where `branch` is checked out: the worktrees `git worktree list` names on it. */
async function checkedOut(deps: HostDeps, repo: string, branch: string): Promise<string[]> {
  const listed = await gitOut(deps.git, repo, ['worktree', 'list', '--porcelain']);
  const out: string[] = [];
  let at: string | undefined;
  for (const line of listed.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) at = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && at) out.push(at);
  }
  return out;
}

/**
 * Removes the temporary worktree; `worktree remove` already forgets it, so it runs again only when
 * the folder had to be deleted by hand (P19 point 9).
 */
async function removeTemp(deps: HostDeps, repo: string, temp: string): Promise<void> {
  const forget = ['worktree', 'remove', '--force', temp.replace(/\\/g, '/')];
  await git(deps.git, repo, forget).catch(() => undefined);
  if (!existsSync(temp)) return;
  await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  await git(deps.git, repo, forget).catch(() => undefined);
}

/** The local merge (ADR-0014 §2): a temporary worktree, then `update-ref` or a fast-forward. */
async function locally(deps: HostDeps, merge: LocalMerge): Promise<MergeResult> {
  const { ledger } = deps;
  const { task, repo, commit, rules, by } = merge;
  const main = rules.main;
  // The commit and the main branch's tip in one call; the other lookups run beside it, since each
  // git call is a process start (P19 point 9).
  const [tips, ancestry, identityKnown] = await Promise.all([
    git(deps.git, repo.path, ['rev-parse', `${commit}^{commit}`, `refs/heads/${main}^{commit}`]),
    git(deps.git, repo.path, ['merge-base', '--is-ancestor', commit, `refs/heads/${main}`]),
    git(deps.git, repo.path, ['config', 'user.email']),
  ]);
  const [, old = ''] = tips.stdout.trim().split(/\r?\n/);
  if (tips.code !== 0 || old === '') {
    if ((await git(deps.git, repo.path, ['cat-file', '-e', `${commit}^{commit}`])).code !== 0) {
      return refused(ledger, task, by, `commit ${commit} isn't in ${repo.name}'s repository`, {
        commit,
      });
    }
    throw new AppError(`${main} isn't a branch of ${repo.name}: ${gitWhy(tips)}`);
  }
  // After an undo the commit is still in the main branch's history, so the ancestor check is skipped
  // and the undo is reverted instead (P30 point 2).
  const reapply = await undoToReapply(ledger, task.id);
  if (ancestry.code === 0 && !reapply) {
    // The rest came in some other way: record it, or the task stays at "only a part".
    if ((await mergeStandings(ledger)(task.id)).part) {
      await ledger.recordHarness(
        MERGE_EVENTS.merged,
        { task: task.id, by, route: 'found', commit, main },
        { tell: 'assigner' },
      );
    }
    return {
      status: 'merged',
      task: task.id,
      commit,
      mergedAs: old,
      text: `${commit.slice(0, 12)} is in ${main} already`,
    };
  }
  // The merge commit, made in a temporary detached worktree (every git version has this route).
  const temp = path.join(deps.home, WORK_DIR, repo.name, '_merge', randomBytes(4).toString('hex'));
  mkdirSync(path.dirname(temp), { recursive: true });
  await gitOut(deps.git, repo.path, ['worktree', 'add', '--detach', '--quiet', temp, old]);
  let made: string;
  /** The commit that undid the undo, when the newer commit was merged on top of it. */
  let reappliedAs: string | undefined;
  try {
    const identity =
      identityKnown.code === 0
        ? []
        : ['-c', `user.name=${PRODUCT_NAME}`, '-c', `user.email=${COMMAND}@localhost`];
    const run = (args: string[]) =>
      git(deps.git, temp, [...identity, '-c', 'commit.gpgsign=false', ...args]);
    let step: 'revert' | 'merge' = reapply ? 'revert' : 'merge';
    let merged = reapply ? await run(['revert', '--no-edit', reapply.revertedAs]) : undefined;
    // Reverting the undo brings back only what was merged before: a newer commit is merged too.
    if (!merged || (merged.code === 0 && ancestry.code !== 0)) {
      if (merged) reappliedAs = await gitOut(deps.git, temp, ['rev-parse', 'HEAD']);
      step = 'merge';
      merged = await run([
        'merge',
        '--no-ff',
        '--no-edit',
        '-m',
        `Merge task ${shortId(task.id)}${merge.work.type === 'commit' ? ` (${merge.work.branch})` : ''}`,
        commit,
      ]);
    }
    if (merged.code !== 0) {
      // Which files, when git tells: read before the abort.
      const unmerged = await git(deps.git, temp, ['diff', '--name-only', '--diff-filter=U']);
      const files = unmerged.code === 0 ? unmerged.stdout.split(/\r?\n/).filter(Boolean) : [];
      await git(deps.git, temp, [step, '--abort']);
      const where = files.length > 0 ? ` in ${files.join(', ')}` : '';
      const told = await toldOfConflict(ledger, task.id, commit, { tip: old });
      if (!told) {
        await ledger.recordHarness(
          MERGE_EVENTS.conflict,
          {
            task: task.id,
            by,
            commit,
            main,
            tip: old,
            files,
            why: `not merged: it conflicts with ${main}${where || `: ${gitWhy(merged)}`}`,
          },
          { tell: 'assigner', kind: 'notice' },
        );
      }
      return {
        status: 'conflict',
        task: task.id,
        commit,
        text: `not merged: ${commit.slice(0, 12)} conflicts with ${main}${where}; the task's assigner ${told ? 'was told already' : 'is told'}`,
      };
    }
    made = await gitOut(deps.git, temp, ['rev-parse', 'HEAD']);
  } finally {
    await removeTemp(deps, repo.path, temp);
  }
  // Moving the main branch: where is it checked out? Not read before the merge was made, which takes
  // long enough in a large repository to switch branches meanwhile.
  const holders = await checkedOut(deps, repo.path, main);
  let left = '';
  if (holders.length === 0) {
    const moved = await git(deps.git, repo.path, ['update-ref', `refs/heads/${main}`, made, old]);
    if (moved.code !== 0)
      return refused(ledger, task, by, `${main} moved meanwhile: ${gitWhy(moved)}`, { commit });
  } else if (holders.length === 1 && sameCheckout(holders[0]!, repo.path)) {
    // Your checkout is on the main branch: a fast-forward there, only with no unsaved edit in its way.
    const touched = (await gitOut(deps.git, repo.path, ['diff', '--name-only', old, made]))
      .split(/\r?\n/)
      .filter(Boolean);
    const dirty = dirtyPaths(
      (await git(deps.git, repo.path, ['--no-optional-locks', 'status', '--porcelain'])).stdout,
    );
    const blocked = touched.filter((file) => dirty.has(file));
    if (blocked.length > 0) {
      return handed(
        ledger,
        task,
        commit,
        `your checkout of ${repo.name} is on ${main} with unsaved edits in ${blocked.join(', ')}, which the merge changes`,
        `Task ${shortId(task.id)}'s commit ${commit.slice(0, 12)} is ready to merge into ${main} of ${repo.name} (as ${made.slice(0, 12)}), but your checkout is on ${main} with unsaved edits in ${blocked.join(', ')}, which the merge changes. Save or put them aside, then run \`${COMMAND} merge ${shortId(task.id)}\` again, or merge it yourself.`,
      );
    }
    const { ff, kept, said } = await fastForward(deps.git, repo.path, main, old, made);
    const stuck = said.map((line) => `; ${line}`).join('');
    if (ff.code !== 0) {
      return handed(
        ledger,
        task,
        commit,
        `the fast-forward in your checkout failed: ${gitWhy(ff)}${stuck}`,
        `Task ${shortId(task.id)}'s merge into ${main} of ${repo.name} (as ${made.slice(0, 12)}) couldn't fast-forward your checkout: ${gitWhy(ff)}${stuck}. Run \`${COMMAND} merge ${shortId(task.id)}\` again once it's clear, or merge it yourself.`,
      );
    }
    if (kept.length > 0) {
      left = `; ${keptWords(kept)} (see them: ${COMMAND} diff ${shortId(task.id)})`;
    }
    left += stuck;
  } else {
    return handed(
      ledger,
      task,
      commit,
      `${main} is checked out in ${holders.join(', ')}`,
      `Task ${shortId(task.id)}'s commit ${commit.slice(0, 12)} is ready to merge into ${main} of ${repo.name}, but ${main} is checked out in ${holders.join(', ')}. Switch it away, then run \`${COMMAND} merge ${shortId(task.id)}\` again.`,
    );
  }
  await ledger.recordHarness(
    MERGE_EVENTS.merged,
    {
      task: task.id,
      by,
      route: 'local',
      commit,
      merged_as: made,
      main,
      ...(reapply ? { reapplied: true } : {}),
      ...(reappliedAs ? { reapplied_as: reappliedAs } : {}),
    },
    { tell: 'assigner' },
  );
  if (task.state === 'in-review')
    await ledger.recordOutcome(task.id, 'merged', { commit, merged_as: made });
  return {
    status: 'merged',
    task: task.id,
    commit,
    mergedAs: made,
    text: `${
      reapply
        ? `merged ${commit.slice(0, 12)} into ${main} again, by undoing the undo${reappliedAs ? ' and merging what is new' : ''}, as ${made.slice(0, 12)}`
        : `merged ${commit.slice(0, 12)} into ${main} as ${made.slice(0, 12)}`
    }${left}`,
  };
}

/** `antctl merge rules <project>`: the rules read again from the host and written. */
export async function refreshRules(deps: HostDeps, project: string): Promise<MergeRules> {
  if (!(await deps.ledger.project(project))) throw new AppError(`there's no project ${project}`);
  const repo = await projectRepo(deps, project);
  if (!repo) throw new RefusedError(`project ${project}'s folder isn't a git repository`);
  return readRules(deps, repo);
}

export interface UndoMergeResult {
  task: string;
  commit: string;
  revertedAs: string;
  main: string;
  text: string;
}

/** Says so when `task`'s work never went through a merge: a joined copy, or the folder itself. */
async function refuseNothingToUndo(ledger: Ledger, task: TaskRow): Promise<void> {
  const merged = (await ledger.history({ type: MERGE_EVENTS.merged })).filter(
    (row) => (row.body as { task?: string }).task === task.id,
  );
  const route = (merged.at(-1)?.body as { route?: string } | undefined)?.route;
  if (route === 'folder') throw new AppError('a joined copy has no undo');
  if (merged.length > 0) return;
  const rows = [
    ...(await ledger.history({ type: WORKTREE_EVENTS.created })),
    ...(await ledger.history({ type: WORKTREE_EVENTS.handover })),
  ];
  const hadCopy = rows.some((row) => {
    const body = row.body as { task?: string | null; to?: string | null };
    return body.task === task.id || body.to === task.id;
  });
  if (hadCopy) return;
  const undo = await undoOf(ledger, task);
  const fix = undo.commands.length > 0 ? undo.commands.join(' and then ') : undo.none;
  throw new AppError(
    `task ${shortId(task.id)} worked in your folder itself, so there is no merge to undo`,
    fix === undefined ? {} : { fix },
  );
}

/** Says so when `task`'s change went in only with a job that fixes it, so the undo is that one's. */
async function refuseMergedWithFix(ledger: Ledger, task: TaskRow): Promise<void> {
  const { state, part, fixedBy } = await mergeStandings(ledger)(task.id);
  if (state !== null || !fixedBy || (fixedBy.state === null && !fixedBy.part)) return;
  // With a part of its own merged, its own undo is there unless the fix's merge stands.
  if (part && fixedBy.state === 'undone') return;
  const fix = shortId(fixedBy.task);
  const start = `task ${shortId(task.id)}'s change was merged with task ${fix}`;
  if (fixedBy.state === 'undone') throw new AppError(`${start}, and that merge was undone already`);
  const merged = (await ledger.history({ type: MERGE_EVENTS.merged }))
    .map((row) => row.body as { task?: string; route?: string })
    .filter((body) => body.task === fixedBy.task)
    .at(-1);
  if (merged?.route === 'folder') throw new AppError(`${start}; a joined copy has no undo`);
  throw new AppError(start, { fix: `\`${COMMAND} merge ${fix} --undo\`` });
}

/**
 * Reverts the local merge commit made for `target`'s task (FR-06.22, P18 phase 2, R06 M5):
 * creates a revert commit in a temporary detached worktree, moves the main branch cleanly, and
 * records `merge.undone` in the ledger.
 */
export async function undoMerge(deps: HostDeps, target: string): Promise<UndoMergeResult> {
  const { ledger } = deps;
  const task = await targetTask(ledger, target);
  if (!task.project) throw new AppError(`task ${shortId(task.id)} belongs to no project`);
  await refuseMergedWithFix(ledger, task);
  await refuseNothingToUndo(ledger, task);
  const repo = await projectRepo(deps, task.project);
  if (!repo) throw new RefusedError(`${task.project}'s folder isn't a git repository`);
  const mergedRows = await ledger.history({ type: MERGE_EVENTS.merged });
  const undoneRows = await ledger.history({ type: MERGE_EVENTS.undone });
  const local = mergedRows.filter(
    (row) =>
      (row.body as { task?: string }).task === task.id &&
      (row.body as { route?: string }).route === 'local',
  );
  if (local.length === 0) {
    throw new AppError(`task ${shortId(task.id)} has no local merge to undo`, {
      fix: `only merges made locally with \`${COMMAND} merge\` can be undone here`,
    });
  }
  const lastUndone =
    undoneRows.filter((row) => (row.body as { task?: string }).task === task.id).at(-1)?.seq ?? -1;
  // Every merge of it that still stands, newest first: all of them are taken back.
  const standing = local.filter((row) => row.seq > lastUndone).reverse();
  if (standing.length === 0) {
    throw new AppError(`task ${shortId(task.id)}'s merge was already undone`);
  }
  type Merged = { merged_as?: string; reapplied_as?: string; main?: string };
  const commits = standing.flatMap((row) => {
    const body = row.body as Merged;
    if (!body.merged_as) {
      throw new AppError(`task ${shortId(task.id)}'s merge record has no commit sha`);
    }
    return [body.merged_as, ...(body.reapplied_as ? [body.reapplied_as] : [])];
  });
  const mergedAs = commits[0]!;
  const main = (standing[0]!.body as Merged).main ?? 'main';
  // The lookups side by side: each git call is a process start (P19 point 9).
  const [old, identityKnown, parentLines] = await Promise.all([
    gitOut(deps.git, repo.path, ['rev-parse', '--verify', `refs/heads/${main}^{commit}`]),
    git(deps.git, repo.path, ['config', 'user.email']),
    Promise.all(
      commits.map((one) => gitOut(deps.git, repo.path, ['rev-list', '--parents', '-n', '1', one])),
    ),
  ]);
  const temp = path.join(deps.home, WORK_DIR, repo.name, '_merge', randomBytes(4).toString('hex'));
  mkdirSync(path.dirname(temp), { recursive: true });
  await gitOut(deps.git, repo.path, ['worktree', 'add', '--detach', '--quiet', temp, old]);
  let reverted: string;
  try {
    const identity =
      identityKnown.code === 0
        ? []
        : ['-c', `user.name=${PRODUCT_NAME}`, '-c', `user.email=${COMMAND}@localhost`];
    const run = async (args: string[], of: string): Promise<void> => {
      const ran = await git(deps.git, temp, [...identity, '-c', 'commit.gpgsign=false', ...args]);
      if (ran.code === 0) return;
      await git(deps.git, temp, ['revert', '--abort']).catch(() => undefined);
      // A fix merged on top of it holds the same lines: that one goes back first.
      const { commands } = await undoOf(ledger, task);
      throw new AppError(`couldn't revert merge ${of.slice(0, 12)}: ${gitWhy(ran)}`, {
        fix:
          commands.length > 1
            ? `its fix was merged after it, so take that back first: ${commands.map((one) => `\`${one}\``).join(', then ')}`
            : `revert it by hand in ${repo.path}`,
      });
    };
    // Several merges go back in one commit, so that merging again brings all of them back.
    const one = commits.length === 1;
    for (const [at, commit] of commits.entries()) {
      const parents = parentLines[at]!.trim().split(/\s+/);
      await run(
        [
          'revert',
          one ? '--no-edit' : '--no-commit',
          ...(parents.length > 2 ? ['-m', '1'] : []),
          commit,
        ],
        commit,
      );
    }
    if (!one)
      await run(['commit', '-m', `Revert the merges of task ${shortId(task.id)}`], mergedAs);
    reverted = await gitOut(deps.git, temp, ['rev-parse', 'HEAD']);
  } finally {
    await removeTemp(deps, repo.path, temp);
  }
  const holders = await checkedOut(deps, repo.path, main);
  let left = '';
  if (holders.length === 0) {
    const moved = await git(deps.git, repo.path, [
      'update-ref',
      `refs/heads/${main}`,
      reverted,
      old,
    ]);
    if (moved.code !== 0) {
      throw new AppError(`${main} moved meanwhile: ${gitWhy(moved)}`);
    }
  } else if (holders.length === 1 && sameCheckout(holders[0]!, repo.path)) {
    const touched = (await gitOut(deps.git, repo.path, ['diff', '--name-only', old, reverted]))
      .split(/\r?\n/)
      .filter(Boolean);
    const dirty = dirtyPaths(
      (await git(deps.git, repo.path, ['--no-optional-locks', 'status', '--porcelain'])).stdout,
    );
    const blocked = touched.filter((file) => dirty.has(file));
    if (blocked.length > 0) {
      throw new AppError(
        `your checkout of ${repo.name} has unsaved edits in ${blocked.join(', ')}, which undoing the merge changes`,
        { fix: 'save or put them aside, then run again' },
      );
    }
    const { ff, kept, said } = await fastForward(deps.git, repo.path, main, old, reverted);
    const stuck = said.map((line) => `; ${line}`).join('');
    if (ff.code !== 0) {
      throw new AppError(`couldn't update your checkout of ${repo.name}: ${gitWhy(ff)}${stuck}`);
    }
    if (kept.length > 0) left = `; ${keptWords(kept).replace("the job's", "the undo's")}`;
    left += stuck;
  } else {
    throw new AppError(`${main} is checked out in ${holders.join(', ')}`);
  }
  await ledger.recordHarness(MERGE_EVENTS.undone, {
    task: task.id,
    by: 'you',
    commit: mergedAs,
    reverted_as: reverted,
    main,
  });
  return {
    task: task.id,
    commit: mergedAs,
    revertedAs: reverted,
    main,
    text: `undid merge ${commits.map((one) => one.slice(0, 12)).join(' and ')} on ${main} as ${reverted.slice(0, 12)}${left}`,
  };
}
