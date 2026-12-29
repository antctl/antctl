// Requests (ADR-0026; P08 point 0.11): a trigger never runs a program; it asks the harness, which
// runs `git` or `gh` itself with fixed arguments and hands the answer to the trigger's next poll.
// The requests are `git.fetch`, `git.refs`, `host.repo`, `host.pulls`, `host.pull`, `host.checks`
// and `host.reviews`, each about one project the ledger knows. The built-in `repos` and
// `pull-requests` triggers use the same calls.
import { existsSync } from 'node:fs';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import { PRODUCT_NAME } from '../name.js';
import { git, gitFetch, gitNeedsLogin, gitWhy, type GitEnv } from '../worktrees/git.js';
import {
  HOST_CALLS,
  checkInfos,
  ghAnswer,
  githubRepoOf,
  originUrl,
  pullInfo,
  reviewInfos,
  type Gh,
  type GitHubRepo,
} from './github.js';

/** What a host call needs: the ledger, your colony, and how git and `gh` run. */
export interface HostDeps {
  ledger: Ledger;
  home: string;
  git: GitEnv;
  gh: Gh;
}

/** A project's repository: its folder, its `origin` and, on GitHub, which repository. */
export interface ProjectRepo {
  name: string;
  path: string;
  origin?: string;
  github?: GitHubRepo;
}

/** The project's repository, or undefined when its folder isn't a git repository. */
export async function projectRepo(
  deps: Pick<HostDeps, 'ledger' | 'git'>,
  project: string,
): Promise<ProjectRepo | undefined> {
  const row = await deps.ledger.project(project);
  if (!row?.path || !existsSync(row.path)) return undefined;
  // The two git calls side by side: each costs a process start (P19 point 9).
  const [inside, origin] = await Promise.all([
    git(deps.git, row.path, ['rev-parse', '--is-inside-work-tree']).catch(() => undefined),
    originUrl(deps.git, row.path).catch(() => undefined),
  ]);
  if (inside?.stdout.trim() !== 'true') return undefined;
  const github = origin === undefined ? undefined : githubRepoOf(origin);
  return {
    name: project,
    path: row.path,
    ...(origin === undefined ? {} : { origin }),
    ...(github ? { github } : {}),
  };
}

/** Calls the host: the parsed answer, or a `HostError`. */
export async function hostCall(
  deps: Pick<HostDeps, 'gh'>,
  args: readonly string[],
  token?: string,
): Promise<unknown> {
  return ghAnswer(await deps.gh(args, token === undefined ? {} : { token }));
}

/** `git fetch` of the project's `origin`; throws with what git said. */
export async function fetchOrigin(
  deps: Pick<HostDeps, 'git'>,
  repo: ProjectRepo,
  signal?: AbortSignal,
): Promise<void> {
  if (repo.origin === undefined) return;
  const result = await gitFetch(deps.git, repo.path, ['--quiet', '--prune', 'origin'], {
    timeoutMs: 120_000,
    signal,
  });
  if (result.code === 0) return;
  if (gitNeedsLogin(result)) {
    const host = /^https?:\/\/(?:[^/@]*@)?([^/]+)/i.exec(repo.origin)?.[1] ?? 'github.com';
    throw new AppError(
      `git fetch in ${repo.name} failed: git needs you to log in or pick an account, and ${PRODUCT_NAME} opens no window for it; run \`git fetch\` once in ${repo.path}, and if it asks which account, keep yours with \`git config credential.https://${host}.username <your user name>\``,
    );
  }
  throw new AppError(`git fetch in ${repo.name} failed: ${gitWhy(result)}`);
}

/** The project's refs: its branches and `origin`'s, each with its commit; and what HEADs point at. */
export interface Refs {
  refs: Record<string, string>;
  /** `origin`'s default branch, from `refs/remotes/origin/HEAD`, when known. */
  remoteHead?: string;
  /** Your checkout's current branch, when it's on one. */
  head?: string;
}

export async function readRefs(deps: Pick<HostDeps, 'git'>, repo: ProjectRepo): Promise<Refs> {
  const result = await git(deps.git, repo.path, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(symref)',
    'refs/heads',
    'refs/remotes/origin',
  ]);
  if (result.code !== 0)
    throw new AppError(`git for-each-ref in ${repo.name} failed: ${gitWhy(result)}`);
  const out: Refs = { refs: {} };
  for (const line of result.stdout.split(/\r?\n/)) {
    const [name, commit, symref] = line.split('\t');
    if (!name || !commit) continue;
    if (name === 'refs/remotes/origin/HEAD') {
      if (symref?.startsWith('refs/remotes/origin/')) {
        out.remoteHead = symref.slice('refs/remotes/origin/'.length);
      }
      continue;
    }
    out.refs[name] = commit;
  }
  const head = await git(deps.git, repo.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head.code === 0 && head.stdout.trim() !== '') out.head = head.stdout.trim();
  return out;
}

/** The kinds of request a trigger may make (ADR-0026). */
export const REQUEST_KINDS = [
  'git.fetch',
  'git.refs',
  'host.repo',
  'host.pulls',
  'host.pull',
  'host.checks',
  'host.reviews',
] as const;

const project = v.pipe(v.string(), v.minLength(1));
const number = v.pipe(v.number(), v.integer(), v.minValue(1));

export const TriggerRequestSchema = v.variant('kind', [
  v.object({ kind: v.literal('git.fetch'), project }),
  v.object({ kind: v.literal('git.refs'), project }),
  v.object({ kind: v.literal('host.repo'), project }),
  v.object({ kind: v.literal('host.pulls'), project }),
  v.object({ kind: v.literal('host.pull'), project, number }),
  v.object({
    kind: v.literal('host.checks'),
    project,
    ref: v.pipe(v.string(), v.regex(/^[0-9a-f]{7,64}$/i, 'must be a commit')),
  }),
  v.object({ kind: v.literal('host.reviews'), project, number }),
]);
export type TriggerRequest = v.InferOutput<typeof TriggerRequestSchema>;

/** A request's answer, as the trigger's next poll gets it. */
export type RequestAnswer =
  | { request: TriggerRequest; ok: true; data: unknown }
  | { request: unknown; ok: false; why: string };

/** At most this many requests are answered per poll; the rest are refused with why. */
export const MAX_REQUESTS = 20;

/** The GitHub repository of a request's project, or why there's none. */
async function githubOf(
  deps: HostDeps,
  name: string,
): Promise<{ repo: ProjectRepo; github: GitHubRepo }> {
  const repo = await projectRepo(deps, name);
  if (!repo) throw new AppError(`project ${name} has no git repository`);
  if (!repo.github) throw new AppError(`project ${name} has no GitHub remote`);
  return { repo, github: repo.github };
}

/** Answers one request a trigger made (ADR-0026). */
export async function answerRequest(deps: HostDeps, raw: unknown): Promise<RequestAnswer> {
  const parsed = v.safeParse(TriggerRequestSchema, raw);
  if (!parsed.success) {
    return {
      request: raw,
      ok: false,
      why: `not a request the harness answers: one of ${REQUEST_KINDS.join(', ')}, each with its project`,
    };
  }
  const request = parsed.output;
  try {
    if (!(await deps.ledger.project(request.project))) {
      throw new AppError(`there's no project ${request.project}`);
    }
    switch (request.kind) {
      case 'git.fetch':
      case 'git.refs': {
        const repo = await projectRepo(deps, request.project);
        // Version control is never required (DESIGN A3): a folder without it has no refs to fetch.
        if (!repo) {
          return {
            request,
            ok: true,
            data:
              request.kind === 'git.fetch'
                ? { fetched: false, version_control: false }
                : { refs: {}, version_control: false },
          };
        }
        if (request.kind === 'git.fetch') {
          await fetchOrigin(deps, repo);
          return { request, ok: true, data: { fetched: repo.origin !== undefined } };
        }
        return { request, ok: true, data: await readRefs(deps, repo) };
      }
      case 'host.repo': {
        const { github } = await githubOf(deps, request.project);
        const raw = (await hostCall(deps, HOST_CALLS.repo(github))) as Record<string, unknown>;
        return {
          request,
          ok: true,
          data: { default_branch: raw.default_branch ?? null, full_name: raw.full_name ?? null },
        };
      }
      case 'host.pulls': {
        const { github } = await githubOf(deps, request.project);
        const raw = await hostCall(deps, HOST_CALLS.pulls(github));
        return { request, ok: true, data: (Array.isArray(raw) ? raw : []).map(pullInfo) };
      }
      case 'host.pull': {
        const { github } = await githubOf(deps, request.project);
        return {
          request,
          ok: true,
          data: pullInfo(await hostCall(deps, HOST_CALLS.pull(github, request.number))),
        };
      }
      case 'host.checks': {
        const { github } = await githubOf(deps, request.project);
        return {
          request,
          ok: true,
          data: checkInfos(await hostCall(deps, HOST_CALLS.checks(github, request.ref))),
        };
      }
      case 'host.reviews': {
        const { github } = await githubOf(deps, request.project);
        return {
          request,
          ok: true,
          data: reviewInfos(await hostCall(deps, HOST_CALLS.reviews(github, request.number))),
        };
      }
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { request, ok: false, why: error.message };
  }
}
