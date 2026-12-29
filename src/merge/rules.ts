// A project's merge rules (ADR-0014 §1, FR-06.13; P08 point 0.12): found out, never configured up
// front. Before a project's first merge, after a refused merge and with `antctl merge rules
// <project>`, they're read from the remote host (the main branch's rules and, where the login may
// read it, its classic protection) and written to the project's `project.toml` under `[merge]`,
// by editing only those lines. A project with no GitHub remote merges locally: its main branch is
// the remote's default or your checkout's branch, with no checks or reviews to wait for.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { PROJECT_FILE, projectDir } from '../agents/files.js';
import { editTomlFile } from '../files/toml-edit.js';
import { readTextFile } from '../files/text.js';
import {
  HOST_CALLS,
  HostError,
  MERGE_METHODS,
  type GitHubRepo,
  type MergeMethod,
} from '../host-api/github.js';
import { hostCall, readRefs, type HostDeps, type ProjectRepo } from '../host-api/requests.js';
import { localMinute } from '../ui/ago.js';
import { mergeMain } from '../worktrees/worktrees.js';

/** The `[merge]` keys (ADR-0014 §1). */
export interface MergeRules {
  main: string;
  required_checks: string[];
  required_reviews: number;
  /** Who may merge: the host's restriction (logins and teams), or empty for anyone with write access. */
  who_may_merge: string[];
  method: MergeMethod;
  read_at: string;
}

/** The rules kept in the project's `project.toml`, when they were read before. */
export async function keptRules(home: string, project: string): Promise<MergeRules | undefined> {
  const file = path.join(projectDir(home, project), PROJECT_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const merge = (parseToml(await readTextFile(file)) as { merge?: Record<string, unknown> })
      .merge;
    if (!merge || typeof merge.main !== 'string' || typeof merge.read_at !== 'string') {
      return undefined;
    }
    const list = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];
    return {
      main: merge.main,
      required_checks: list(merge.required_checks),
      required_reviews: typeof merge.required_reviews === 'number' ? merge.required_reviews : 0,
      who_may_merge: list(merge.who_may_merge),
      method: MERGE_METHODS.includes(String(merge.method))
        ? (merge.method as MergeMethod)
        : 'merge',
      read_at: merge.read_at,
    };
  } catch {
    return undefined;
  }
}

/** Writes the rules under `[merge]` in the project's `project.toml`, line by line. */
export async function writeRules(home: string, project: string, rules: MergeRules): Promise<void> {
  const file = path.join(projectDir(home, project), PROJECT_FILE);
  await editTomlFile(file, [
    { path: ['merge', 'main'], value: rules.main },
    { path: ['merge', 'required_checks'], value: rules.required_checks },
    { path: ['merge', 'required_reviews'], value: rules.required_reviews },
    { path: ['merge', 'who_may_merge'], value: rules.who_may_merge },
    { path: ['merge', 'method'], value: rules.method },
    { path: ['merge', 'read_at'], value: rules.read_at },
  ]);
}

/** A host answer, or `fallback` when the host says it isn't there or may not be read. */
async function readable(deps: HostDeps, args: string[], fallback: unknown): Promise<unknown> {
  try {
    return await hostCall(deps, args);
  } catch (error) {
    if (error instanceof HostError && (error.status === 404 || error.status === 403)) {
      return fallback;
    }
    throw error;
  }
}

/** The main branch's rules on GitHub: the rules API, and classic protection where readable. */
async function githubRules(
  deps: HostDeps,
  github: GitHubRepo,
): Promise<Omit<MergeRules, 'read_at'>> {
  const repo = (await hostCall(deps, HOST_CALLS.repo(github))) as Record<string, unknown>;
  const main = typeof repo.default_branch === 'string' ? repo.default_branch : 'main';
  const checks = new Set<string>();
  let reviews = 0;
  const who: string[] = [];
  const rules = await readable(deps, HOST_CALLS.rules(github, main), []);
  for (const rule of Array.isArray(rules) ? (rules as Record<string, unknown>[]) : []) {
    const parameters = (rule.parameters ?? {}) as Record<string, unknown>;
    if (rule.type === 'required_status_checks') {
      const listed = parameters.required_status_checks;
      for (const one of Array.isArray(listed) ? (listed as Record<string, unknown>[]) : []) {
        if (typeof one.context === 'string') checks.add(one.context);
      }
    } else if (rule.type === 'pull_request') {
      reviews = Math.max(reviews, Number(parameters.required_approving_review_count ?? 0) || 0);
    }
  }
  const protection = (await readable(deps, HOST_CALLS.protection(github, main), null)) as Record<
    string,
    Record<string, unknown> | undefined
  > | null;
  if (protection) {
    const status = protection.required_status_checks;
    for (const context of Array.isArray(status?.contexts) ? (status.contexts as unknown[]) : []) {
      if (typeof context === 'string') checks.add(context);
    }
    const required = protection.required_pull_request_reviews;
    reviews = Math.max(reviews, Number(required?.required_approving_review_count ?? 0) || 0);
    const restrictions = protection.restrictions;
    for (const user of Array.isArray(restrictions?.users)
      ? (restrictions.users as unknown[])
      : []) {
      const login = (user as { login?: unknown }).login;
      if (typeof login === 'string') who.push(login);
    }
    for (const team of Array.isArray(restrictions?.teams)
      ? (restrictions.teams as unknown[])
      : []) {
      const slug = (team as { slug?: unknown }).slug;
      if (typeof slug === 'string') who.push(`team:${slug}`);
    }
  }
  const method: MergeMethod =
    repo.allow_merge_commit !== false
      ? 'merge'
      : repo.allow_squash_merge !== false
        ? 'squash'
        : 'rebase';
  return {
    main,
    required_checks: [...checks].sort(),
    required_reviews: reviews,
    who_may_merge: who,
    method,
  };
}

/** Reads the rules from the host (or the repository, with no GitHub remote) and writes them. */
export async function readRules(
  deps: HostDeps,
  repo: ProjectRepo,
  now: Date = new Date(),
): Promise<MergeRules> {
  let found: Omit<MergeRules, 'read_at'>;
  if (repo.github) {
    found = await githubRules(deps, repo.github);
  } else {
    // With no host to ask: the remote's default branch, else a `main` or `master` branch, else
    // your checkout's branch.
    const refs = await readRefs(deps, repo);
    const known = ['main', 'master'].find((name) => refs.refs[`refs/heads/${name}`] !== undefined);
    const main = mergeMain(deps.home, repo.name) ?? refs.remoteHead ?? known ?? refs.head ?? 'main';
    found = { main, required_checks: [], required_reviews: 0, who_may_merge: [], method: 'merge' };
  }
  const rules = { ...found, read_at: now.toISOString() };
  await writeRules(deps.home, repo.name, rules);
  return rules;
}

/** The `[merge]` rules as lines, for `antctl merge rules`. */
export function rulesText(project: string, rules: MergeRules): string {
  return [
    `merge rules of ${project}, read ${localMinute(rules.read_at)}, written to its project.toml:`,
    `  main: ${rules.main}`,
    `  required checks: ${rules.required_checks.join(', ') || 'none'}`,
    `  required reviews: ${rules.required_reviews}`,
    `  who may merge: ${rules.who_may_merge.join(', ') || 'anyone with write access'}`,
    `  method: ${rules.method}`,
  ].join('\n');
}
