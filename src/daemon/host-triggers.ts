// The built-in `repos` and `pull-requests` triggers (ADR-0026, ADR-0014 §4–5; FR-06.11, FR-06.12,
// FR-11.17, FR-11.29; P08 point 0.11): plain code beside the daemon's cycle, polling with the
// harness's own fixed `git` and `gh api` calls.
// - `repos` (every `[polling] repos_seconds`) fetches each project's `origin` and writes a
//   `repo.commit` event for each new commit on the main branch and on open tasks' branches.
// - `pull-requests` (every `[polling] pull_requests_seconds`), for each project on GitHub, watches
//   the pull requests named by open tasks' `pr` outputs or whose head is an open task's branch, and
//   writes `pr.opened`, `pr.checks`, `pr.review`, `pr.conflict`, `pr.merged` and `pr.closed`, each
//   linked to its task and waking its assigner; merged and closed also write the task's outcome,
//   which moves an `in-review` task to `done` or `dropped`. The harness never starts work on its own
//   from one. Text the host gave (a title, a review's words) makes its row `external`.
// Each is a trigger as the others are: events validated and written by the daemon, a failure (no
// network, no `gh`, no login) backing off and told to you once, and never switched off.
import { AppError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import type { Settings } from '../settings/settings.js';
import { git } from '../worktrees/git.js';
import { mergeMain } from '../worktrees/worktrees.js';
import {
  HOST_CALLS,
  HostError,
  checkInfos,
  checksVerdict,
  pullInfo,
  pullNumberOf,
  reviewInfos,
  type PullInfo,
} from '../host-api/github.js';
import { GLOBAL_SCOPE } from '../agents/files.js';
import { handedIn } from '../host-api/handed-in.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { PartsLoader } from '../mods/loader.js';
import {
  fetchOrigin,
  hostCall,
  projectRepo,
  readRefs,
  type HostDeps,
  type ProjectRepo,
} from '../host-api/requests.js';
import {
  PULLS_TRIGGER,
  REPOS_TRIGGER,
  backoff,
  keepTrigger,
  keptTrigger,
  type TriggerState,
} from './triggers.js';

/** At most this many `repo.commit` events per branch and poll; the rest are skipped. */
export const MAX_COMMITS = 20;

export interface HostTriggerDeps extends HostDeps {
  settings: Settings;
  /** Reads the processes, to tell whether one depends on a failing project; without it, one may. */
  loader?: PartsLoader | undefined;
  log: (line: string) => void;
  /** The daemon stops: a call that waits on the network ends, and that is no failure. */
  signal?: AbortSignal;
}

/** A pull request the trigger watches, linked to its task. */
interface Watched {
  project: string;
  number: number;
  task: string;
  url: string;
  head: string;
  /** `<head>:<verdict>` of the checks last told. */
  checks?: string;
  /** The head whose conflict was told. */
  conflict?: string;
  reviews: number[];
}

/** What one pass over the built-in host triggers did. */
export interface HostPoll {
  polled: string[];
  events: number;
  failed: string[];
  nextAt?: number;
}

/** A task's branch, for each live worktree of a task that isn't final, by project. */
async function openBranches(
  ledger: Ledger,
  project: string,
): Promise<Map<string, { task: string; goal: string | null }>> {
  const out = new Map<string, { task: string; goal: string | null }>();
  for (const row of await ledger.worktrees()) {
    if (row.project !== project || row.task === null) continue;
    const task = await ledger.task(row.task);
    if (!task || isFinalTask(task.state)) continue;
    out.set(row.branch, { task: task.id, goal: task.goal });
  }
  return out;
}

/** The projects whose folder is a git repository. */
async function repos(deps: HostDeps): Promise<ProjectRepo[]> {
  const out: ProjectRepo[] = [];
  for (const project of await deps.ledger.projects()) {
    const repo = await projectRepo(deps, project.name).catch(() => undefined);
    if (repo) out.push(repo);
  }
  return out;
}

/**
 * True when something waits on what a trigger reads of `projects` (FR-11.29): an open task of one,
 * or a process an event of that `kind` (`repo`, `pr`) fires there.
 */
async function dependedOn(
  deps: HostTriggerDeps,
  kind: string,
  projects: readonly string[],
): Promise<boolean> {
  for (const task of await deps.ledger.tasks()) {
    if (task.project !== null && projects.includes(task.project) && !isFinalTask(task.state)) {
      return true;
    }
  }
  // With a mistake in lanes.toml nobody can tell: the poll's end must be kept all the same.
  const lanes = await readLanes(deps.home).catch(() => undefined);
  if (!deps.loader || !lanes) return true;
  const { loadAgents } = await import('../agents/load.js');
  const agents = await loadAgents({
    home: deps.home,
    lanes: lanes.file,
    registry: await deps.ledger.agents(),
    projects: new Set((await deps.ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
  });
  return agents.some(
    (info) =>
      info.process !== undefined &&
      info.state === 'ready' &&
      (info.process.when?.events ?? []).some((event) => event.startsWith(`${kind}.`)) &&
      (info.process.scope === GLOBAL_SCOPE || projects.includes(info.process.scope)),
  );
}

/** What a built-in trigger's poll did; `failed` names the projects it couldn't read. */
interface Polled<S> {
  state: S;
  events: number;
  failure?: string;
  failed?: readonly string[];
}

/** Runs one built-in trigger when it's due, with its kept state, backing off on a failure. */
async function runTrigger<S>(
  deps: HostTriggerDeps,
  name: string,
  /** The first word of its events' types. */
  kind: string,
  intervalMs: number,
  now: number,
  out: HostPoll,
  poll: (state: S | null) => Promise<Polled<S>>,
): Promise<void> {
  if (deps.signal?.aborted) return;
  const kept = await keptTrigger(deps.ledger, name);
  if (kept.nextAt > now) {
    out.nextAt = Math.min(out.nextAt ?? Infinity, kept.nextAt);
    return;
  }
  out.polled.push(name);
  let next: TriggerState;
  let result: Polled<S>;
  try {
    result = await poll(kept.state as S | null);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    result = { state: kept.state as S, events: 0, failure: error.message };
  }
  out.events += result.events;
  if (deps.signal?.aborted) {
    // What it told already is kept, so it isn't told twice; the next daemon polls at once.
    await keepTrigger(deps.ledger, name, { ...kept, state: result.state });
    return;
  }
  if (result.failure === undefined) {
    if (kept.failures > 0)
      deps.log(`trigger ${name} works again after ${kept.failures} failure(s)`);
    next = { state: result.state, failures: 0, nextAt: now + intervalMs, told: false };
  } else {
    const failures = kept.failures + 1;
    const wait = Math.max(intervalMs, backoff(failures, deps.settings.daemon.cycleMs));
    out.failed.push(name);
    deps.log(
      `trigger ${name} failed (${failures} in a row), next poll in ${Math.round(wait / 1000)} s: ${result.failure}`,
    );
    // You're told once, when something waits on it; until then `doctor` says it (FR-11.29).
    const tell =
      !kept.told && (result.failed === undefined || (await dependedOn(deps, kind, result.failed)));
    if (tell) {
      await deps.ledger.recordTriggerFailure({
        trigger: name,
        why: `trigger ${name} failed: ${result.failure}; it's polled less often until it works again`,
        failures,
      });
    }
    next = {
      state: result.state,
      failures,
      nextAt: now + wait,
      told: kept.told || tell,
      why: result.failure,
    };
  }
  await keepTrigger(deps.ledger, name, next);
  out.nextAt = Math.min(out.nextAt ?? Infinity, next.nextAt);
}

type ReposState = Record<string, Record<string, string>>;

/** The `repos` trigger: new commits on each project's main branch and open tasks' branches. */
async function pollRepos(
  deps: HostTriggerDeps,
  saved: ReposState | null,
): Promise<Polled<ReposState>> {
  const state: ReposState = { ...(saved ?? {}) };
  let events = 0;
  let failure: string | undefined;
  const failed: string[] = [];
  for (const repo of await repos(deps)) {
    try {
      await fetchOrigin(deps, repo, deps.signal);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failure ??= error.message;
      failed.push(repo.name);
    }
    if (deps.signal?.aborted) break;
    const refs = await readRefs(deps, repo);
    const main = mergeMain(deps.home, repo.name) ?? refs.remoteHead ?? refs.head;
    const tracked = new Map<string, { branch: string; task?: string; goal?: string | null }>();
    if (main !== undefined) {
      const remote = `refs/remotes/origin/${main}`;
      tracked.set(refs.refs[remote] !== undefined ? remote : `refs/heads/${main}`, {
        branch: main,
      });
    }
    for (const [branch, owner] of await openBranches(deps.ledger, repo.name)) {
      tracked.set(`refs/heads/${branch}`, { branch, task: owner.task, goal: owner.goal });
    }
    const before = state[repo.name] ?? {};
    const after: Record<string, string> = {};
    for (const [ref, about] of tracked) {
      const commit = refs.refs[ref];
      if (commit === undefined) continue;
      after[ref] = commit;
      const old = before[ref];
      if (old === undefined || old === commit) continue;
      const listed = await git(deps.git, repo.path, [
        'rev-list',
        '--reverse',
        `--max-count=${MAX_COMMITS}`,
        `${old}..${commit}`,
      ]);
      const commits =
        listed.code === 0 && listed.stdout.trim() !== ''
          ? listed.stdout.trim().split(/\r?\n/)
          : [commit];
      for (const one of commits) {
        await deps.ledger.recordTriggerEvent({
          trigger: REPOS_TRIGGER,
          type: 'repo.commit',
          project: repo.name,
          ...(about.goal ? { goal: about.goal } : {}),
          payload: {
            branch: about.branch,
            commit: one,
            ...(about.task ? { task: about.task } : {}),
          },
          external: false,
        });
        events++;
      }
    }
    state[repo.name] = after;
  }
  return { state, events, ...(failure === undefined ? {} : { failure, failed }) };
}

type PullsState = Record<string, Watched>;

/** Writes one pull request event for its task's assigner. */
async function prEvent(
  deps: HostTriggerDeps,
  watched: Watched,
  type: string,
  payload: Record<string, unknown>,
  options: { external?: boolean; tell?: boolean } = {},
): Promise<void> {
  const task = await deps.ledger.task(watched.task);
  await deps.ledger.recordTriggerEvent({
    trigger: PULLS_TRIGGER,
    type,
    project: watched.project,
    ...(task?.goal ? { goal: task.goal } : {}),
    payload: { task: watched.task, number: watched.number, url: watched.url, ...payload },
    external: options.external ?? false,
    ...(options.tell === false ? {} : { tell: watched.task }),
  });
}

/** Follows one watched pull request; false when it's done with (merged, closed, gone). */
async function follow(
  deps: HostTriggerDeps,
  repo: ProjectRepo & { github: NonNullable<ProjectRepo['github']> },
  watched: Watched,
  open: readonly PullInfo[],
): Promise<{ keep: boolean; events: number }> {
  const task = await deps.ledger.task(watched.task);
  if (!task) return { keep: false, events: 0 };
  let pull = open.find((one) => one.number === watched.number);
  if (!pull) {
    try {
      pull = pullInfo(await hostCall(deps, HOST_CALLS.pull(repo.github, watched.number)));
    } catch (error) {
      if (error instanceof HostError && error.status === 404) return { keep: false, events: 0 };
      throw error;
    }
  }
  if (pull.merged || pull.state === 'closed') {
    const outcome = pull.merged ? 'merged' : 'closed';
    const final = isFinalTask(task.state);
    // An `in-review` task moves on its outcome; any other's assigner is told by the outcome itself.
    await prEvent(
      deps,
      watched,
      pull.merged ? 'pr.merged' : 'pr.closed',
      { head: pull.head.sha },
      { tell: task.state === 'in-review' },
    );
    if (!final) {
      await deps.ledger.recordOutcome(watched.task, outcome, {
        pr: watched.url,
        number: watched.number,
        head: pull.head.sha,
      });
    }
    return { keep: false, events: 1 };
  }
  let events = 0;
  if (pull.head.sha !== '' && pull.head.sha !== watched.head) watched.head = pull.head.sha;
  if (
    (pull.mergeable === false || pull.mergeableState === 'dirty') &&
    watched.conflict !== watched.head
  ) {
    await prEvent(deps, watched, 'pr.conflict', { head: watched.head });
    watched.conflict = watched.head;
    events++;
  }
  if (watched.head !== '') {
    const verdict = checksVerdict(
      checkInfos(await hostCall(deps, HOST_CALLS.checks(repo.github, watched.head))),
    );
    const told = `${watched.head}:${verdict.state}`;
    if ((verdict.state === 'success' || verdict.state === 'failure') && watched.checks !== told) {
      await prEvent(deps, watched, 'pr.checks', {
        head: watched.head,
        conclusion: verdict.state,
        failed: verdict.failed,
      });
      watched.checks = told;
      events++;
    }
  }
  for (const review of reviewInfos(
    await hostCall(deps, HOST_CALLS.reviews(repo.github, watched.number)),
  )) {
    if (!Number.isFinite(review.id) || watched.reviews.includes(review.id)) continue;
    watched.reviews.push(review.id);
    if (review.state === 'PENDING' || review.state === 'DISMISSED') continue;
    await prEvent(
      deps,
      watched,
      'pr.review',
      {
        state: review.state.toLowerCase(),
        reviewer: review.reviewer,
        commit: review.commit,
        text: review.body,
      },
      { external: review.body !== '' },
    );
    events++;
  }
  return { keep: true, events };
}

/** The `pull-requests` trigger: each project on GitHub's pull requests of open tasks. */
async function pollPulls(
  deps: HostTriggerDeps,
  saved: PullsState | null,
): Promise<Polled<PullsState>> {
  const state: PullsState = { ...(saved ?? {}) };
  let events = 0;
  let failure: string | undefined;
  const failed: string[] = [];
  for (const repo of await repos(deps)) {
    const github = repo.github;
    if (!github) continue;
    try {
      const open = ((await hostCall(deps, HOST_CALLS.pulls(github))) as unknown[]).map(pullInfo);
      // Pull requests to watch: named by an open task's `pr` output, or from an open task's branch.
      const links = new Map<number, { task: string; url: string }>();
      for (const task of await deps.ledger.tasks()) {
        if (task.project !== repo.name || isFinalTask(task.state)) continue;
        const handed = await handedIn(deps.ledger, task.id);
        const number = handed?.type === 'pr' ? pullNumberOf(handed.url, github) : undefined;
        if (number !== undefined && handed?.type === 'pr')
          links.set(number, { task: task.id, url: handed.url });
      }
      const branches = await openBranches(deps.ledger, repo.name);
      for (const pull of open) {
        const owner = branches.get(pull.head.ref);
        if (owner && !links.has(pull.number))
          links.set(pull.number, { task: owner.task, url: pull.url });
      }
      for (const [number, link] of [...links].sort((a, b) => a[0] - b[0])) {
        const key = `${repo.name}#${number}`;
        if (state[key]) continue;
        const pull = open.find((one) => one.number === number);
        state[key] = {
          project: repo.name,
          number,
          task: link.task,
          url: pull?.url || link.url,
          head: pull?.head.sha ?? '',
          reviews: [],
        };
        await prEvent(
          deps,
          state[key],
          'pr.opened',
          {
            head: pull?.head.sha ?? null,
            branch: pull?.head.ref ?? null,
            title: pull?.title ?? '',
          },
          { external: (pull?.title ?? '') !== '' },
        );
        events++;
      }
      for (const [key, watched] of Object.entries(state)) {
        if (watched.project !== repo.name) continue;
        const followed = await follow(deps, { ...repo, github }, watched, open);
        events += followed.events;
        if (!followed.keep) delete state[key];
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failure ??= `${repo.name}: ${error.message}`;
      failed.push(repo.name);
    }
    if (deps.signal?.aborted) break;
  }
  return { state, events, ...(failure === undefined ? {} : { failure, failed }) };
}

/** Polls the built-in host triggers that are due (FR-11.17). */
export async function pollHostTriggers(deps: HostTriggerDeps, now: number): Promise<HostPoll> {
  const out: HostPoll = { polled: [], events: 0, failed: [] };
  const { reposMs, pullRequestsMs } = deps.settings.polling;
  await runTrigger(deps, REPOS_TRIGGER, 'repo', reposMs, now, out, (state) =>
    pollRepos(deps, state as ReposState | null),
  );
  await runTrigger(deps, PULLS_TRIGGER, 'pr', pullRequestsMs, now, out, (state) =>
    pollPulls(deps, state as PullsState | null),
  );
  return out;
}
