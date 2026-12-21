// What a task handed in (ADR-0014 §2, ADR-0025; P08 points 0.12, 0.13): its latest `pr` or
// `commit` output, the commit a merge takes. A `pr` output given without a sha gets the pull
// request's head as the serving process reads it at hand-in, so the commit is fixed then.
import type { RunIdentity } from '../cli/caller.js';
import { AppError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import type { Report } from '../reports/report.js';
import { HOST_CALLS, pullInfo, pullNumberOf } from './github.js';
import { git, type GitEnv } from '../worktrees/git.js';
import { hostCall, projectRepo, type HostDeps } from './requests.js';

/** A task's handed-in work: a pull request (with its head) or a commit on a branch. */
export type HandedIn =
  | { type: 'pr'; url: string; sha?: string; run: string }
  | { type: 'commit'; branch: string; sha: string; run: string };

/** A `pr` output's value: its link, and the sha after it when there's one. */
export function parsePr(value: string): { url: string; sha?: string } {
  const [url, sha] = value.trim().split(/\s+/);
  return { url: url ?? '', ...(sha ? { sha } : {}) };
}

/** A `commit` output's value, `<branch> <sha>`; undefined when it isn't that. */
export function parseCommitOutput(value: string): { branch: string; sha: string } | undefined {
  const [branch, sha] = value.trim().split(/\s+/);
  return branch && sha ? { branch, sha } : undefined;
}

/**
 * The full commit `sha` names in `repo`; undefined when it doesn't resolve to one commit (a short
 * id that several commits share, or one the repository hasn't).
 */
export async function fullCommit(
  deps: GitEnv,
  repo: string,
  sha: string,
): Promise<string | undefined> {
  const ran = await git(deps, repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  const full = ran.stdout.trim();
  return ran.code === 0 && /^[0-9a-f]{40,64}$/i.test(full) ? full.toLowerCase() : undefined;
}

/**
 * What `task`'s reports handed in, newest run first. Per run, a `pr` wins; else the run's last
 * `commit` output, which is the core's own (recorded after the report); only then an earlier
 * commit line the agent wrote.
 */
export async function handedIn(ledger: Ledger, task: string): Promise<HandedIn | undefined> {
  const runs = await ledger.runs(task);
  for (const run of [...runs].reverse()) {
    const report = await ledger.report(run.id);
    if (!report) continue;
    const outputs = [...report.outputs].reverse();
    const pr = outputs.find((output) => output.type === 'pr');
    if (pr) return { type: 'pr', ...parsePr(pr.value), run: run.id };
    for (const output of outputs) {
      if (output.type !== 'commit') continue;
      const parsed = parseCommitOutput(output.value);
      if (parsed) return { type: 'commit', ...parsed, run: run.id };
    }
  }
  return undefined;
}

/**
 * Fills in each `pr` output's head at hand-in (P08 point 0.13): for a task in a project on GitHub,
 * a `pr` of that repository given without a sha gets the pull request's head now. One the host
 * can't tell is stored as given.
 */
export async function fillPullHeads(
  deps: HostDeps,
  identity: Pick<RunIdentity, 'task'>,
  report: Report,
): Promise<Report> {
  if (identity.task === null) return report;
  const bare = report.outputs.filter(
    (output) => output.type === 'pr' && !parsePr(output.value).sha,
  );
  if (bare.length === 0) return report;
  const project = (await deps.ledger.task(identity.task))?.project;
  const repo = project ? await projectRepo(deps, project) : undefined;
  if (!repo?.github) return report;
  const outputs = [];
  for (const output of report.outputs) {
    const number =
      output.type === 'pr' && bare.includes(output)
        ? pullNumberOf(parsePr(output.value).url, repo.github)
        : undefined;
    if (number === undefined) {
      outputs.push(output);
      continue;
    }
    try {
      const pull = pullInfo(await hostCall(deps, HOST_CALLS.pull(repo.github, number)));
      outputs.push(
        pull.head.sha ? { ...output, value: `${output.value.trim()} ${pull.head.sha}` } : output,
      );
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      outputs.push(output);
    }
  }
  return { ...report, outputs };
}
