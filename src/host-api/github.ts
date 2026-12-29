// The remote host (ADR-0026, ADR-0014; P08 point 0.11): the harness reaches GitHub only through
// `gh api` with fixed argument arrays built here, never a shell and never an argument an agent or a
// trigger wrote, with your `gh` login, or with a run's host credential (its `GH_TOKEN`) for a run's
// own request. A project's host comes from its `origin` URL as written in its config (not as
// `insteadOf` rewrites it); a project with no GitHub remote gets commit polling only.
import { AppError } from '../errors.js';
import { resolveProgram, type ResolvedProgram } from '../proc/resolve.js';
import { runProgram, type RunResult } from '../proc/run.js';
import { git, type GitEnv } from '../worktrees/git.js';

/** How long one `gh api` call may take. */
export const GH_TIMEOUT_MS = 60_000;

/** A repository on GitHub. */
export interface GitHubRepo {
  owner: string;
  repo: string;
}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** The GitHub repository an `origin` URL names, or undefined for any other host. */
export function githubRepoOf(url: string): GitHubRepo | undefined {
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  if (!match) return undefined;
  const [owner, repo] = [match[1]!, match[2]!];
  return NAME.test(owner) && NAME.test(repo) ? { owner, repo } : undefined;
}

/** The project's `origin` URL as its config holds it, or undefined when it has none. */
export async function originUrl(env: GitEnv, repo: string): Promise<string | undefined> {
  const result = await git(env, repo, ['config', '--get', 'remote.origin.url']);
  const url = result.stdout.trim();
  return result.code === 0 && url !== '' ? url : undefined;
}

/** Why a host call failed, by kind: `gh` missing, no network, no login, or the host's answer. */
export type HostFailure = 'missing' | 'network' | 'login' | 'http';

export class HostError extends AppError {
  constructor(
    message: string,
    readonly failure: HostFailure,
    /** The HTTP status, for `http`. */
    readonly status?: number,
    /** The host's JSON answer, when it gave one. */
    readonly body?: unknown,
  ) {
    super(message);
  }

  /** True when it's not the call's own fault: the trigger backs off (FR-11.29). */
  get unreachable(): boolean {
    return this.failure !== 'http' || (this.status !== undefined && this.status >= 500);
  }
}

/** Runs `gh <args>`; `token` is a run's host credential, else your `gh` login is used. */
export type Gh = (
  args: readonly string[],
  options?: { token?: string; signal?: AbortSignal },
) => Promise<RunResult>;

/**
 * `gh` found on the PATH of `env` (your allow-listed environment), or the program given (tests
 * give a fake). Undefined `program` and none on the PATH: every call fails as `missing`.
 */
export function ghRunner(env: Record<string, string>, program?: ResolvedProgram | null): Gh {
  // Looked for on the first call, not when the runner is made: most commands never call `gh`
  // (P19 point 9).
  let looked: ResolvedProgram | null | undefined = program;
  return async (args, options = {}) => {
    const found = (looked ??= resolveProgram({ command: 'gh' }, env) ?? null);
    if (!found) {
      return {
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: "gh isn't found on the PATH",
        timedOut: false,
        ms: 0,
      };
    }
    return runProgram({
      program: found.program,
      args: [...found.prefix, ...args],
      env: {
        ...env,
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        ...(options.token ? { GH_TOKEN: options.token } : {}),
      },
      cwd: process.cwd(),
      timeoutMs: GH_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  };
}

/** Parses a `gh api` result: its JSON, or a `HostError` saying what failed. */
export function ghAnswer(result: RunResult): unknown {
  if (result.code === null && result.error?.includes("isn't found")) {
    throw new HostError("gh isn't found on the PATH", 'missing');
  }
  const text = result.stdout.trim();
  let body: unknown;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (result.code === 0) {
    if (body === undefined) throw new HostError("gh's answer isn't JSON", 'http');
    return body;
  }
  const said = (result.stderr.trim() || result.error || '').split(/\r?\n/)[0] ?? '';
  const status = /\(HTTP (\d{3})\)/.exec(result.stderr)?.[1];
  if (status) {
    const message =
      (body as { message?: unknown } | undefined)?.message ?? said.replace(/^gh: /, '');
    throw new HostError(
      `the host said ${status}: ${String(message)}`,
      'http',
      Number(status),
      body,
    );
  }
  if (/auth login|not logged|authentication|GH_TOKEN/i.test(said)) {
    throw new HostError(`gh has no login: ${said}`, 'login');
  }
  if (result.code === null && result.error)
    throw new HostError(`gh failed: ${result.error}`, 'network');
  throw new HostError(`gh couldn't reach the host: ${said || `exit ${result.code}`}`, 'network');
}

const SHA = /^[0-9a-f]{7,64}$/i;
const BRANCH = /^(?!.*\.\.)(?!\/)[A-Za-z0-9._/-]{1,200}$/;

function checked<T>(value: T, ok: boolean, what: string): T {
  if (!ok) throw new AppError(`${what} can't be passed to the host`);
  return value;
}

const base = (r: GitHubRepo): string =>
  `repos/${checked(r.owner, NAME.test(r.owner), `"${r.owner}"`)}/${checked(r.repo, NAME.test(r.repo), `"${r.repo}"`)}`;
const num = (n: number): number =>
  checked(n, Number.isSafeInteger(n) && n > 0, `pull request ${n}`);
const sha = (s: string): string => checked(s, SHA.test(s), `commit "${s}"`);
const branch = (b: string): string => checked(b, BRANCH.test(b), `branch "${b}"`);

/** Every `gh api` call the harness makes (ADR-0026, ADR-0014), each a fixed argument array. */
export const HOST_CALLS = {
  user: (): string[] => ['api', 'user'],
  repo: (r: GitHubRepo): string[] => ['api', base(r)],
  pulls: (r: GitHubRepo): string[] => ['api', `${base(r)}/pulls?state=open&per_page=100`],
  pull: (r: GitHubRepo, n: number): string[] => ['api', `${base(r)}/pulls/${num(n)}`],
  checks: (r: GitHubRepo, ref: string): string[] => [
    'api',
    `${base(r)}/commits/${sha(ref)}/check-runs?per_page=100`,
  ],
  reviews: (r: GitHubRepo, n: number): string[] => [
    'api',
    `${base(r)}/pulls/${num(n)}/reviews?per_page=100`,
  ],
  rules: (r: GitHubRepo, b: string): string[] => [
    'api',
    `${base(r)}/rules/branches/${encodeURIComponent(branch(b))}`,
  ],
  protection: (r: GitHubRepo, b: string): string[] => [
    'api',
    `${base(r)}/branches/${encodeURIComponent(branch(b))}/protection`,
  ],
  merge: (r: GitHubRepo, n: number, commit: string, method: MergeMethod): string[] => [
    'api',
    '--method',
    'PUT',
    `${base(r)}/pulls/${num(n)}/merge`,
    '-f',
    `sha=${sha(commit)}`,
    '-f',
    `merge_method=${checked(method, MERGE_METHODS.includes(method), `merge method "${method}"`)}`,
  ],
} as const;

/** How the host merges a pull request. */
export const MERGE_METHODS: readonly string[] = ['merge', 'squash', 'rebase'];
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** A pull request as the harness reads it. */
export interface PullInfo {
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  /** Whether it merges without conflicts; null while the host works it out. */
  mergeable: boolean | null;
  mergeableState: string | null;
  head: { ref: string; sha: string };
  base: string;
  author: string | null;
  title: string;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A pull request from the host's JSON. */
export function pullInfo(raw: unknown): PullInfo {
  const pull = (raw ?? {}) as Record<string, unknown>;
  const head = (pull.head ?? {}) as Record<string, unknown>;
  const base = (pull.base ?? {}) as Record<string, unknown>;
  const user = (pull.user ?? {}) as Record<string, unknown>;
  const number = Number(pull.number);
  if (!Number.isSafeInteger(number))
    throw new HostError('a pull request came without its number', 'http');
  return {
    number,
    url: str(pull.html_url),
    state: pull.state === 'closed' ? 'closed' : 'open',
    merged: pull.merged === true || (typeof pull.merged_at === 'string' && pull.merged_at !== ''),
    mergeable: typeof pull.mergeable === 'boolean' ? pull.mergeable : null,
    mergeableState: typeof pull.mergeable_state === 'string' ? pull.mergeable_state : null,
    head: { ref: str(head.ref), sha: str(head.sha) },
    base: str(base.ref),
    author: typeof user.login === 'string' ? user.login : null,
    title: str(pull.title),
  };
}

/** A check run on a commit. */
export interface CheckInfo {
  name: string;
  status: string;
  conclusion: string | null;
}

export function checkInfos(raw: unknown): CheckInfo[] {
  const runs = ((raw ?? {}) as { check_runs?: unknown }).check_runs;
  return (Array.isArray(runs) ? runs : []).map((one) => {
    const run = (one ?? {}) as Record<string, unknown>;
    return {
      name: str(run.name),
      status: str(run.status),
      conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
    };
  });
}

/** A review of a pull request. */
export interface ReviewInfo {
  id: number;
  state: string;
  reviewer: string | null;
  body: string;
  commit: string;
}

export function reviewInfos(raw: unknown): ReviewInfo[] {
  return (Array.isArray(raw) ? raw : []).map((one) => {
    const review = (one ?? {}) as Record<string, unknown>;
    const user = (review.user ?? {}) as Record<string, unknown>;
    return {
      id: Number(review.id),
      state: str(review.state),
      reviewer: typeof user.login === 'string' ? user.login : null,
      body: str(review.body),
      commit: str(review.commit_id),
    };
  });
}

/** What a commit's checks come to: none, still running, passed, or failed (with which). */
export function checksVerdict(
  checks: readonly CheckInfo[],
  required?: readonly string[],
): { state: 'none' | 'pending' | 'success' | 'failure'; waiting: string[]; failed: string[] } {
  const named = required && required.length > 0;
  const seen = named ? checks.filter((check) => required.includes(check.name)) : checks;
  const missing = named ? required.filter((name) => !checks.some((c) => c.name === name)) : [];
  const waiting = [
    ...missing,
    ...seen.filter((check) => check.status !== 'completed').map((check) => check.name),
  ];
  const failed = seen
    .filter(
      (check) =>
        check.status === 'completed' &&
        !['success', 'neutral', 'skipped'].includes(check.conclusion ?? ''),
    )
    .map((check) => check.name);
  if (seen.length === 0 && missing.length === 0) return { state: 'none', waiting, failed };
  if (failed.length > 0) return { state: 'failure', waiting, failed };
  if (waiting.length > 0) return { state: 'pending', waiting, failed };
  return { state: 'success', waiting, failed };
}

/** The pull request number a `pr` output's link names, when it's one of `repo`'s. */
export function pullNumberOf(url: string, repo?: GitHubRepo): number | undefined {
  const match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(url);
  if (!match) return undefined;
  if (
    repo &&
    (match[1]!.toLowerCase() !== repo.owner.toLowerCase() ||
      match[2]!.toLowerCase() !== repo.repo.toLowerCase())
  ) {
    return undefined;
  }
  return Number(match[3]);
}
