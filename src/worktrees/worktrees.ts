// Worktrees (ADR-0013 §1–4, FR-06.01–FR-06.05, FR-11.21; P08 point 0.8): a task in a project whose
// path is a git repository, run by an agent with the `worktrees` ability, works in a worktree of
// that repository inside your colony, never in your checkout. Its assigner names which: `fresh`
// (the default), `own` (the task's own, which every later run of the task uses anyway), `on:<task>`
// (another task's, handed over with its uncommitted changes; for a job that fixes that task, made anew
// from its handed-in commit when that copy is gone) or `mine` (the person's reused one,
// one task at a time). The worktree is made at the run's start on the branch
// `antctl/<agent>/<task8>` from the main branch; a worktree holding another task's uncommitted
// changes that weren't handed over refuses the start. A task's own worktree is removed when the
// task is final, trying a few times before leaving it to the cleanup job; a person's stays.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { PROJECT_FILE, projectDir } from '../agents/files.js';
import { parseAgentRef, type AgentRef } from '../agents/names.js';
import { shortId } from '../cli/ids.js';
import { realPath } from '../files/write.js';
import { WORKTREE_EVENTS, type Ledger, type WorktreeRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { BRANCH_PREFIX } from '../name.js';
import type { RunResult } from '../proc/run.js';
import { git, gitFetch, gitOut, gitWhy, type GitEnv } from './git.js';
import { folderKey } from '../files/folders.js';

/** Your colony's folder of worktrees and shared stores (ADR-0013). */
export const WORK_DIR = 'work';

/** How many times a worktree's removal is tried when no count is given (`[disk] remove_tries`). */
export const REMOVE_TRIES = 3;

/** What a task's worktree is (FR-06.01). */
export type WorktreeChoice = 'fresh' | 'copy' | 'own' | 'mine' | `on:${string}`;

/** The choices as text, for help and messages. */
export const WORKTREE_CHOICES =
  'fresh (from the main branch), copy (of the folder as it is now), own, mine or on:<task>';

/** `text` as a worktree choice, or undefined when it isn't one. */
export function parseWorktreeChoice(text: string): WorktreeChoice | undefined {
  if (text === 'fresh' || text === 'copy' || text === 'own' || text === 'mine') return text;
  if (/^on:\S+$/.test(text)) return text as `on:${string}`;
  return undefined;
}

/** The task a choice `on:<task>` names. */
export function handedFrom(choice: WorktreeChoice | undefined): string | undefined {
  return choice?.startsWith('on:') ? choice.slice(3) : undefined;
}

/**
 * The folder a project's new worktrees go in: `<folder>/<project>` for the `worktrees` of its
 * `project.toml` (P58), else `work/<project>` in your colony.
 */
export function worktreeRoot(home: string, project: string): string {
  const own = projectToml(home, project)?.worktrees;
  return typeof own === 'string' && path.isAbsolute(own)
    ? `${own.replace(/\\/g, '/').replace(/\/+$/, '')}/${project}`
    : `${WORK_DIR}/${project}`;
}

/** A task's own worktree in `root`: `<root>/t/<id8>`, with `-<n>` when that one is taken. */
export function taskWorktreePath(root: string, task: string, n = 1): string {
  return `${root}/t/${task.slice(-8)}${n > 1 ? `-${n}` : ''}`;
}

/**
 * A person's reused worktree: the one it has, wherever that is, else a new one's place,
 * `<root>/<person>` (ADR-0013 §1).
 */
export async function personWorktreePath(
  ledger: Ledger,
  home: string,
  project: string,
  name: string,
): Promise<string> {
  const has = (await ledger.worktrees()).find(
    (row) =>
      row.kind === 'person' &&
      row.project === project &&
      row.agent !== null &&
      parseAgentRef(row.agent)?.name === name,
  );
  return has?.path ?? `${worktreeRoot(home, project)}/${name}`;
}

/**
 * The lease a worktree's owner holds while a run works in it (FR-11.21): named by its path, or by a
 * hash of an absolute one, which a lease's name can't hold.
 */
export function worktreeLease(rel: string): string {
  if (!path.isAbsolute(rel)) return `worktree:${rel.slice(WORK_DIR.length + 1)}`;
  return `worktree:at/${createHash('sha256').update(rel).digest('hex').slice(0, 16)}`;
}

/** The folder of a worktree's path (forward slashes): in your colony, or anywhere when it is absolute. */
export function worktreeDir(home: string, rel: string): string {
  return path.isAbsolute(rel) ? path.normalize(rel) : path.join(home, ...rel.split('/'));
}

/** The agent's name as a branch's middle part: a person's or process's name, else `bare`. */
function agentPart(agent: AgentRef): string {
  return parseAgentRef(agent)?.name ?? 'bare';
}

/** The task's branch: `antctl/<agent>/<task8>`, with `-<n>` when that one is taken. */
export function taskBranch(agent: AgentRef, task: string, n = 1): string {
  return `${BRANCH_PREFIX}/${agentPart(agent)}/${task.slice(-8)}${n > 1 ? `-${n}` : ''}`;
}

const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The choice its assigner recorded on a task's `task.created` row; none when it named none. A plan
 * entry's `on:<key>` is the task of its goal with that key.
 */
export async function choiceOf(ledger: Ledger, task: string): Promise<WorktreeChoice | undefined> {
  const body = (await ledger.taskCreated(task))?.body as { worktree?: unknown } | undefined;
  // The copy a step of a flow script made, whoever worked in it last (P74).
  const copy =
    typeof body?.worktree === 'string' ? /^copy-of:([^/]+)\/(.+)$/.exec(body.worktree) : null;
  if (copy !== null) {
    const holder = await ledger.scriptCopyHolder(copy[1]!, copy[2]!);
    return holder === task ? 'own' : `on:${holder ?? copy[2]!}`;
  }
  const choice =
    typeof body?.worktree === 'string' ? parseWorktreeChoice(body.worktree) : undefined;
  const from = handedFrom(choice);
  if (from === undefined || TASK_ID.test(from)) return choice;
  const goal = (await ledger.task(task))?.goal;
  if (!goal) return choice;
  const keyed = (await ledger.tasks({ goal })).find((one) => one.key === from);
  return keyed ? `on:${keyed.id}` : choice;
}

export interface WorktreeDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  home: string;
  git: GitEnv;
  /** Removes a worktree's folder: `git worktree remove --force` by default; tests fake it. */
  remove?: (repo: string, dir: string) => Promise<RunResult>;
  /** Waits between tries of a removal (ms); for tests. */
  wait?: (ms: number) => Promise<void>;
}

/** The main branch and the commit a new worktree starts from (ADR-0013 §2). */
export interface Base {
  branch: string;
  commit: string;
  /** Where the branch's name came from. */
  from: 'merge rules' | 'remote' | 'your checkout';
}

/** A project's `project.toml`; undefined when it isn't there or can't be read. */
function projectToml(home: string, project: string): Record<string, unknown> | undefined {
  try {
    const file = path.join(projectDir(home, project), PROJECT_FILE);
    return existsSync(file) ? parseToml(readFileSync(file, 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

/** The project's `[merge] main`, when its rules were read (ADR-0014). */
export function mergeMain(home: string, project: string): string | undefined {
  const merge = projectToml(home, project)?.merge as { main?: unknown } | undefined;
  return typeof merge?.main === 'string' && merge.main !== '' ? merge.main : undefined;
}

/**
 * The main branch: `[merge] main` when known, else the remote's default branch after a fetch,
 * else your checkout's current branch; and its commit (the remote's after a fetch).
 */
export async function mainBase(deps: WorktreeDeps, repo: string, project: string): Promise<Base> {
  const known = mergeMain(deps.home, project);
  const origin = await git(deps.git, repo, ['remote', 'get-url', 'origin']);
  if (origin.code === 0) {
    const fetched = await gitFetch(deps.git, repo, ['--quiet', 'origin']);
    let branch = known;
    if (branch === undefined && fetched.code === 0) {
      const head = await git(deps.git, repo, ['ls-remote', '--symref', 'origin', 'HEAD']);
      branch = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head.stdout)?.[1];
    }
    if (branch !== undefined) {
      const remote = await git(deps.git, repo, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${branch}^{commit}`,
      ]);
      if (remote.code === 0) {
        return { branch, commit: remote.stdout.trim(), from: known ? 'merge rules' : 'remote' };
      }
      const local = await git(deps.git, repo, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}^{commit}`,
      ]);
      if (local.code === 0) {
        return { branch, commit: local.stdout.trim(), from: known ? 'merge rules' : 'remote' };
      }
    }
  } else if (known !== undefined) {
    const local = await git(deps.git, repo, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${known}^{commit}`,
    ]);
    if (local.code === 0)
      return { branch: known, commit: local.stdout.trim(), from: 'merge rules' };
  }
  const branch = await gitOut(deps.git, repo, ['symbolic-ref', '--short', 'HEAD']);
  const commit = await gitOut(deps.git, repo, ['rev-parse', 'HEAD']);
  return { branch, commit, from: 'your checkout' };
}

/** True when the branch exists in `repo`. */
async function branchExists(deps: WorktreeDeps, repo: string, branch: string): Promise<boolean> {
  return (
    (await git(deps.git, repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]))
      .code === 0
  );
}

/** The first `-<n>` free for both the folder and the branch (ADR-0013 §1: never reused). */
async function freeSlot(
  deps: WorktreeDeps,
  repo: string,
  pathOf: (n: number) => string,
  branchOf: (n: number) => string,
): Promise<{ rel: string; branch: string }> {
  for (let n = 1; ; n++) {
    const rel = pathOf(n);
    if (existsSync(worktreeDir(deps.home, rel)) || (await deps.ledger.worktree(rel))) continue;
    const branch = branchOf(n);
    if (await branchExists(deps, repo, branch)) continue;
    return { rel, branch };
  }
}

/** The uncommitted changes in a worktree, one line each (`git status --porcelain`). */
export async function uncommitted(deps: WorktreeDeps, dir: string): Promise<string[]> {
  const out = await gitOut(deps.git, dir, ['status', '--porcelain']);
  return out === '' ? [] : out.split(/\r?\n/);
}

/** True when `task` has a live run. */
async function isLive(ledger: Ledger, task: string): Promise<boolean> {
  return (await ledger.runs(task)).some((run) => run.state === 'running');
}

export interface WorktreeInput {
  task: string;
  agent: AgentRef;
  project: string;
  /** The project's repository: its path. */
  repo: string;
  /** What its assigner chose; `fresh` when none. */
  choice?: WorktreeChoice | undefined;
}

/** The worktree a run works in, as it starts. */
export interface PreparedWorktree {
  row: WorktreeRow;
  /** Its folder. */
  dir: string;
  /** The lease its run's launcher holds (FR-11.21). */
  lease: string;
  /** How it came to be this run's: made, its own, handed over, or the person's. */
  how: 'made' | 'own' | 'handed over' | 'reused';
  /** The main branch it started from, when it was made or switched now. */
  base?: Base;
}

/** Where a fix starts when the copy of the job it fixes is gone. */
interface FixStart {
  /** The commit to check out: the one that job handed in. */
  startAt: string;
  /** The commit that job's own change counts from, which is what the copy records. */
  base: string;
  /** That job's copy was one of your folder as it was. */
  snapshot: boolean;
}

/** The start of a new copy for a job that fixes `first`, from what `first` handed in; or why not. */
async function fixStart(
  deps: WorktreeDeps,
  repo: string,
  first: string,
): Promise<FixStart | { refused: string }> {
  // Loaded only here: they import from `worktrees/`.
  const { fullCommit, handedIn } = await import('../host-api/handed-in.js');
  const { taskChange } = await import('../outputs/change.js');
  const { copyBase } = await import('../merge/join.js');
  const gone = `task ${shortId(first)} has no worktree to hand over`;
  const row = await deps.ledger.task(first);
  const sha = (await handedIn(deps.ledger, first))?.sha;
  if (!row || !sha) return { refused: `${gone}, and handed in no commit to start from` };
  const startAt = await fullCommit(deps.git, repo, sha);
  if (!startAt) {
    return {
      refused: `${gone}, and its commit ${sha.slice(0, 12)} isn't in the repository any more`,
    };
  }
  const counted = (await taskChange(deps, row)).base;
  const base = counted ?? (await fullCommit(deps.git, repo, `${startAt}^`)) ?? startAt;
  const copied = await copyBase(deps.ledger, first, { git: deps.git, repo, commit: startAt });
  return { startAt, base, snapshot: copied !== undefined };
}

/** Makes a new worktree for the task at a free slot of `pathOf`, on a new branch. */
async function make(
  deps: WorktreeDeps,
  input: WorktreeInput,
  kind: WorktreeRow['kind'],
  pathOf: (n: number) => string,
  fix?: FixStart,
): Promise<PreparedWorktree> {
  const base: Base = fix
    ? {
        branch: `the work of task ${shortId(handedFrom(input.choice)!)}`,
        commit: fix.startAt,
        from: 'your checkout',
      }
    : input.choice === 'copy'
      ? {
          branch: 'the folder as it is now',
          commit: await (await import('./copies.js')).commitOfNow(deps.git, input.repo),
          from: 'your checkout',
        }
      : await mainBase(deps, input.repo, input.project);
  const slot = await freeSlot(deps, input.repo, pathOf, (n) =>
    taskBranch(input.agent, input.task, n),
  );
  const dir = worktreeDir(deps.home, slot.rel);
  await gitOut(deps.git, input.repo, ['worktree', 'add', '-b', slot.branch, dir, base.commit]);
  await deps.ledger.recordWorktree(WORKTREE_EVENTS.created, {
    path: slot.rel,
    project: input.project,
    kind,
    agent: input.agent,
    task: input.task,
    branch: slot.branch,
    base: fix?.base ?? base.commit,
    // Its base holds your unsaved files, so it must never be merged as a branch (P74).
    ...(input.choice === 'copy' || fix?.snapshot ? { snapshot: true } : {}),
    repo: input.repo,
  });
  return {
    row: (await deps.ledger.worktree(slot.rel))!,
    dir,
    lease: worktreeLease(slot.rel),
    how: 'made',
    base,
  };
}

/**
 * True when `dir` is still a git copy. A removal a program was in the way of leaves its folder, and at
 * times its `.git` file too, which then names a git folder that is gone.
 */
function isCopy(dir: string): boolean {
  const dot = path.join(dir, '.git');
  try {
    if (statSync(dot).isDirectory()) return true;
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'))?.[1];
    return link !== undefined && existsSync(path.resolve(dir, link, 'HEAD'));
  } catch {
    // One that is there but can't be read now is no proof that git forgot the copy.
    return existsSync(dot);
  }
}

/**
 * Counts the copy at `dir`, which git no longer knows, as removed, so that its task gets a new one. The
 * cleanup takes the rest away only when nothing unsaved can be in it; else the files stay there.
 */
async function giveUp(
  deps: WorktreeDeps,
  row: WorktreeRow,
  dir: string,
  task: string | null,
): Promise<void> {
  const there = existsSync(dir);
  if (there && readdirSync(dir).every((name) => name === '.git')) {
    await deps.ledger.setCursor(halfCursor(row.path), row.createdAt);
  }
  await deps.ledger.recordWorktree(WORKTREE_EVENTS.removed, {
    path: row.path,
    task,
    why: there ? 'it was half removed at the next run' : 'its folder was gone at the next run',
  });
}

/**
 * The worktree `input.task`'s run works in (FR-06.01–FR-06.03): its own when it has one, else the
 * one its choice names, made, handed over or switched to the task's branch here; or why the run
 * can't start.
 */
export async function prepareWorktree(
  deps: WorktreeDeps,
  input: WorktreeInput,
): Promise<{ worktree: PreparedWorktree } | { refused: string }> {
  const { ledger } = deps;
  // Its own, from an earlier run: every later run works in it (`own`).
  const own = await ledger.worktreeOf(input.task);
  if (own) {
    const dir = worktreeDir(deps.home, own.path);
    if (isCopy(dir)) {
      return { worktree: { row: own, dir, lease: worktreeLease(own.path), how: 'own' } };
    }
    await giveUp(deps, own, dir, input.task);
  }
  const choice = input.choice ?? 'fresh';
  const from = handedFrom(choice);
  if (from !== undefined) {
    const theirs = await ledger.worktreeOf(from);
    // A half-removed copy stays with its job, so that the cleanup still takes the rest away.
    if (!theirs || !isCopy(worktreeDir(deps.home, theirs.path))) {
      const created = (await ledger.taskCreated(input.task))?.body as
        { fixes?: unknown } | undefined;
      if (created?.fixes !== from) {
        return { refused: `task ${shortId(from)} has no worktree to hand over` };
      }
      const fix = await fixStart(deps, input.repo, from);
      if ('refused' in fix) return fix;
      const root = worktreeRoot(deps.home, input.project);
      const at = (n: number): string => taskWorktreePath(root, input.task, n);
      return { worktree: await make(deps, input, 'task', at, fix) };
    }
    if (await isLive(ledger, from)) {
      return { refused: `task ${shortId(from)}'s worktree is in use by its live run` };
    }
    await ledger.recordWorktree(WORKTREE_EVENTS.handover, {
      path: theirs.path,
      from,
      to: input.task,
      why: 'on',
    });
    const row = (await ledger.worktree(theirs.path))!;
    return {
      worktree: {
        row,
        dir: worktreeDir(deps.home, row.path),
        lease: worktreeLease(row.path),
        how: 'handed over',
      },
    };
  }
  if (choice === 'mine') {
    const name = parseAgentRef(input.agent)?.name;
    if (name === undefined) return { refused: 'a bare lane has no worktree of its own' };
    const rel = await personWorktreePath(ledger, deps.home, input.project, name);
    const row = await ledger.worktree(rel);
    const dir = worktreeDir(deps.home, rel);
    if (!row || row.removedAt !== null || !isCopy(dir)) {
      if (row?.removedAt === null) await giveUp(deps, row, dir, row.task);
      // The path of one that went is never used again.
      const at = (n: number): string => (n > 1 ? `${rel}-${n}` : rel);
      return { worktree: await make(deps, input, 'person', at) };
    }
    if (row.task !== null && row.task !== input.task) {
      if (await isLive(ledger, row.task)) {
        return { refused: `${rel} is in use by task ${shortId(row.task)}'s live run` };
      }
      const changes = await uncommitted(deps, dir);
      if (changes.length > 0) {
        return {
          refused: `${rel} holds task ${shortId(row.task)}'s uncommitted changes (${changes.length} file(s)), which weren't handed over`,
        };
      }
    }
    // The person's worktree takes the task's own branch, from the main branch.
    const base = await mainBase(deps, input.repo, input.project);
    let branch = taskBranch(input.agent, input.task);
    for (let n = 2; await branchExists(deps, input.repo, branch); n++) {
      branch = taskBranch(input.agent, input.task, n);
    }
    await gitOut(deps.git, dir, ['checkout', '--quiet', '-b', branch, base.commit]);
    await ledger.recordWorktree(WORKTREE_EVENTS.handover, {
      path: rel,
      from: row.task,
      to: input.task,
      branch,
      base: base.commit,
      why: 'mine',
    });
    return {
      worktree: {
        row: (await ledger.worktree(rel))!,
        dir,
        lease: worktreeLease(rel),
        how: 'reused',
        base,
      },
    };
  }
  const root = worktreeRoot(deps.home, input.project);
  return {
    worktree: await make(deps, input, 'task', (n) => taskWorktreePath(root, input.task, n)),
  };
}

/**
 * Why `task` can't start now for its worktree (P08 point 0.8), or undefined: a person's worktree or
 * a handed-over one in use by another task's live run. The dispatcher keeps the task `queued`.
 */
export async function worktreeWait(
  ledger: Ledger,
  home: string,
  task: { id: string; owner: string | null; project: string | null },
  taken: ReadonlySet<string> = new Set(),
): Promise<{ why: string; key: string } | undefined> {
  if (task.project === null) return undefined;
  const choice = await choiceOf(ledger, task.id);
  if (choice === undefined || (await ledger.worktreeOf(task.id))) return undefined;
  const from = handedFrom(choice);
  if (from !== undefined) {
    const key = `task:${from}`;
    if (taken.has(key) || (await isLive(ledger, from))) {
      return { why: `task ${shortId(from)}, whose worktree it takes over, is running`, key };
    }
    return undefined;
  }
  if (choice !== 'mine' || task.owner === null) return undefined;
  const name = parseAgentRef(task.owner)?.name;
  if (name === undefined) return undefined;
  const rel = await personWorktreePath(ledger, home, task.project, name);
  const row = await ledger.worktree(rel);
  if (
    taken.has(rel) ||
    (row &&
      row.removedAt === null &&
      row.task !== null &&
      row.task !== task.id &&
      (await isLive(ledger, row.task)))
  ) {
    return { why: `${name}'s worktree ${rel} is in use by another of its tasks`, key: rel };
  }
  return undefined;
}

/** The key a started task's worktree takes in a dispatcher pass (see `worktreeWait`). */
export async function worktreeKey(
  ledger: Ledger,
  home: string,
  task: { id: string; owner: string | null; project: string | null },
): Promise<string | undefined> {
  if (task.project === null) return undefined;
  const choice = await choiceOf(ledger, task.id);
  if (choice === 'mine' && task.owner !== null) {
    const name = parseAgentRef(task.owner)?.name;
    return name === undefined
      ? undefined
      : await personWorktreePath(ledger, home, task.project, name);
  }
  return undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a removal did. */
export interface Removal {
  removed: boolean;
  tries: number;
  /** Why the last try failed, when it did. */
  why?: string;
  /** True when it wasn't tried, because the copy holds work that would be lost. */
  kept?: boolean;
}

/** Where why a copy is kept is noted, for `status`; empty once it may go. */
export const keptCursor = (rel: string): string => `worktree:kept:${rel}`;

/**
 * Where it's noted that git took a copy's `.git` and stopped, after nothing unsaved was found in
 * it: when the copy was made, so the note is never taken for a later copy in the same place.
 */
export const halfCursor = (rel: string): string => `worktree:half-removed:${rel}`;

/** The folders of files git tracks in `dir` that have a repository of their own, pointers too. */
async function innerRepos(deps: GitEnv, dir: string): Promise<string[]> {
  const staged = await gitOut(deps, dir, ['ls-files', '-s', '-z']);
  const folders = new Set<string>();
  for (const line of staged.split('\0').filter(Boolean)) {
    const name = line.slice(line.indexOf('\t') + 1);
    // A submodule git knows of is the project's, not work done here.
    if (line.startsWith('160000 ')) continue;
    for (let up = path.posix.dirname(name); up !== '.'; up = path.posix.dirname(up)) {
      folders.add(up);
    }
  }
  const modules = await git(deps, dir, ['config', '-f', '.gitmodules', '--get-regexp', '\\.path$']);
  const named = new Set(modules.stdout.split(/\r?\n/).map((line) => line.replace(/^\S+ /, '')));
  for (const line of staged.split('\0')) {
    const name = line.slice(line.indexOf('\t') + 1);
    if (line.startsWith('160000 ') && !named.has(name)) folders.add(name);
  }
  return [...folders].filter((folder) => existsSync(path.join(dir, folder, '.git'))).sort();
}

/**
 * What of the copy `dir` would be lost with it, in words; undefined when nothing would. When git
 * can't look, it counts as holding work.
 */
export async function unsavedWork(deps: GitEnv, dir: string): Promise<string | undefined> {
  if (!existsSync(dir)) return undefined;
  if (!isCopy(dir)) {
    return 'its .git is gone, so nobody can tell whether it holds unsaved work';
  }
  try {
    // What antctl copied in itself is no work: it goes with the copy.
    const { heldBack } = await import('./copied.js');
    const copied = new Set(await heldBack(deps, dir));
    const status = await gitOut(deps, dir, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '-z',
      '--no-renames',
      // Each file by name, so one of those isn't hidden in its folder's line.
      ...(copied.size > 0 ? ['--untracked-files=all'] : []),
    ]);
    // A link isn't work: the shared dependency folders are links, taken away before the copy goes.
    const changed = status
      .split('\0')
      // The first line's leading blank is trimmed away with the output's.
      .map((line) => line.replace(/^\s*\S{1,2} /, '').replace(/\/$/, ''))
      .filter(Boolean)
      .filter((name) => !copied.has(name))
      .filter(
        (name) => !lstatSync(path.join(dir, name), { throwIfNoEntry: false })?.isSymbolicLink(),
      );
    if (changed.length > 0) {
      const more = changed.length > 3 ? ` and ${changed.length - 3} more` : '';
      return `it has unsaved changes in ${changed.slice(0, 3).join(', ')}${more}`;
    }
    const inner = await innerRepos(deps, dir);
    if (inner.length > 0) {
      return `${inner.map((name) => `${name}/`).join(', ')} has a git repository of its own, with its history`;
    }
    const onBranch = await git(deps, dir, ['symbolic-ref', '--quiet', 'HEAD']);
    if (onBranch.code !== 0) {
      const holds = await gitOut(deps, dir, ['for-each-ref', '--contains', 'HEAD', '--count=1']);
      if (holds === '') return 'it has commits no branch holds';
    }
    return undefined;
  } catch (error) {
    return `git couldn't look for unsaved work in it: ${(error as Error).message.split(/\r?\n/)[0]}`;
  }
}

/** The live copies that stay because they hold unsaved work, each with why. */
export async function keptCopies(
  ledger: Ledger,
  home: string,
): Promise<{ path: string; dir: string; why: string }[]> {
  const kept = [];
  for (const row of await ledger.worktrees()) {
    if (row.removedAt !== null) continue;
    const why = await ledger.cursor(keptCursor(row.path));
    const dir = worktreeDir(home, row.path);
    if (why && existsSync(dir)) kept.push({ path: row.path, dir, why });
  }
  return kept;
}

/**
 * Removes a worktree (ADR-0013 §8): `git worktree remove --force`, retried with a growing wait on a
 * failure (a file held open, e.g. `EBUSY`), at most `tries` times; then git forgets it. Its branch
 * stays: the branches are the only traces in the repo (FR-06.04). A removal that fails is left to
 * the cleanup job. A copy with unsaved work isn't tried at all, unless `evenIfUnsaved`.
 */
export async function removeWorktree(
  deps: WorktreeDeps,
  row: WorktreeRow,
  options: { tries?: number; why: string; evenIfUnsaved?: boolean },
): Promise<Removal> {
  const dir = worktreeDir(deps.home, row.path);
  // Only what this function left half removed itself, or you said to remove, goes without its `.git`.
  let half = !isCopy(dir) && (await deps.ledger.cursor(halfCursor(row.path))) === row.createdAt;
  const held =
    options.evenIfUnsaved === true || half ? undefined : await unsavedWork(deps.git, dir);
  if (held !== undefined || (await deps.ledger.cursor(keptCursor(row.path)))) {
    await deps.ledger.setCursor(keptCursor(row.path), held ?? '');
  }
  if (held !== undefined) return { removed: false, tries: 0, why: held, kept: true };
  const tries = Math.max(1, options.tries ?? REMOVE_TRIES);
  const remove =
    deps.remove ??
    ((repo: string, folder: string) =>
      git(deps.git, repo, ['worktree', 'remove', '--force', folder]));
  // The shared folders' links go first, so nothing reaches into a shared copy (ADR-0013 §5).
  const { unlinkShared } = await import('./deps.js');
  unlinkShared(dir);
  let why: string | undefined;
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (!existsSync(dir)) {
      why = undefined;
      break;
    }
    const whole = isCopy(dir);
    const result = await remove(row.repo, dir);
    // Git on Windows stops at a link whose target it has deleted before (pnpm's packages), with
    // the copy's `.git` gone already, and never takes the rest for a copy again: it's deleted here.
    if (whole && existsSync(dir) && !isCopy(dir)) {
      half = true;
      if (options.evenIfUnsaved !== true) {
        await deps.ledger.setCursor(halfCursor(row.path), row.createdAt);
      }
    }
    const left =
      existsSync(dir) && !isCopy(dir) && (half || options.evenIfUnsaved === true)
        ? await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          )
        : undefined;
    if (!existsSync(dir)) {
      why = undefined;
      break;
    }
    // The first try's reason: what git says of a half-removed copy after it explains nothing.
    why ??= left ?? (result.code === 0 ? 'its folder is still there' : gitWhy(result));
    if (attempt < tries) await (deps.wait ?? sleep)(200 * 2 ** (attempt - 1));
  }
  if (why !== undefined) return { removed: false, tries, why };
  // A folder git left behind (e.g. ignored files) goes too; then git forgets it, and no other one.
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
    () => undefined,
  );
  await git(deps.git, row.repo, ['worktree', 'remove', '--force', dir.replace(/\\/g, '/')]);
  await deps.ledger.recordWorktree(WORKTREE_EVENTS.removed, {
    path: row.path,
    task: row.task,
    why: options.why,
  });
  return { removed: true, tries };
}

/** True while the flow run an entry belongs to hasn't ended (its worktree is the run's, not the task's). */
export async function flowRunLive(ledger: Ledger, entry: string): Promise<boolean> {
  const found = await ledger.flowEntry(entry);
  if (!found) return false;
  const run = await ledger.flowRun(found.run);
  return run !== undefined && run.state !== 'ended';
}

/**
 * The worktrees the cleanup job may remove (ADR-0013 §8): a task's own once that task is final,
 * and a retired person's reused one once its task is final or another's.
 */
export async function removableWorktrees(ledger: Ledger): Promise<WorktreeRow[]> {
  const out: WorktreeRow[] = [];
  for (const row of await ledger.worktrees()) {
    const task = row.task === null ? undefined : await ledger.task(row.task);
    const done = task === undefined || isFinalTask(task.state);
    // A flow run's one branch lives on between its entries, until the flow run ends (P26 point 3).
    if (task?.flowEntry != null && (await flowRunLive(ledger, task.flowEntry))) continue;
    if (row.kind === 'task') {
      if (done) out.push(row);
      continue;
    }
    const name = row.agent === null ? undefined : parseAgentRef(row.agent)?.name;
    const agent = name === undefined ? undefined : await ledger.agent(name);
    if (agent?.retiredAt === null || agent === undefined) continue;
    if (done || task?.owner !== row.agent) out.push(row);
  }
  return out;
}

/**
 * Makes git forget the worktrees made here whose folder is gone, in every project's repository
 * (ADR-0013: after a crash), after putting back what a process that died had put aside there. Never
 * `git worktree prune`: it forgets yours too, when one is on a drive that isn't there just now.
 */
export async function pruneWorktrees(deps: WorktreeDeps): Promise<string[]> {
  const pruned: string[] = [];
  const { restoreAside } = await import('./aside.js');
  const own = new Set<string>();
  for (const row of await deps.ledger.worktrees({ all: true })) {
    const dir = worktreeDir(deps.home, row.path);
    // Git names it with links resolved.
    if (!existsSync(dir)) own.add(folderKey(dir)).add(folderKey(realPath(dir)));
    // What is left of a half-removed copy whose task got a new one: nothing unsaved was in it.
    else if (
      row.removedAt !== null &&
      !isCopy(dir) &&
      (await deps.ledger.cursor(halfCursor(row.path))) === row.createdAt
    ) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  for (const project of await deps.ledger.projects()) {
    if (project.path === null || !existsSync(project.path)) continue;
    // A folder with no version control has nothing aside; git says so below.
    await restoreAside(deps.git, project.path).catch(() => []);
    const listed = await git(deps.git, project.path, ['worktree', 'list', '--porcelain']);
    if (listed.code !== 0) continue;
    for (const line of listed.stdout.split(/\r?\n/)) {
      const at = line.startsWith('worktree ') ? line.slice('worktree '.length) : undefined;
      if (at === undefined || existsSync(at)) continue;
      // The ones a merge is made in are in no row of the ledger.
      const merging = at.replace(/\\/g, '/').includes(`/${WORK_DIR}/${project.name}/_merge/`);
      if (!merging && !own.has(folderKey(at))) continue;
      await git(deps.git, project.path, ['worktree', 'remove', '--force', at]);
    }
    pruned.push(project.name);
  }
  return pruned;
}
