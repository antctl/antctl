// Where a run's repo instruction files are (ADR-0008 point 2): the root they're read from, the
// working folder they're read down to, and for a worktree the project's own checkout, which holds
// the files git doesn't, such as ignored ones.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../runs/guard.js';
import type { PreparedWorktree } from '../worktrees/worktrees.js';

export interface RepoPlace {
  /** The root of what the run works in. */
  root: string;
  /** The run's working folder, `root` or a folder below it. */
  work: string;
  /**
   * A worktree's, antctl's own or one made by hand: the root of the checkout it belongs to, for a
   * file the worktree lacks.
   */
  fallbackRoot?: string;
}

/**
 * A run that works in `folder`: from the root of its repo, or the folder alone without git. When
 * that repo is a git worktree, the main checkout is the fallback.
 */
export function repoOfFolder(folder: string): RepoPlace {
  const work = path.resolve(folder);
  const root = repoRoot(work) ?? work;
  const main = mainCheckout(root);
  return { root, work, ...(main === undefined ? {} : { fallbackRoot: main }) };
}

/**
 * The main checkout of the worktree at `root`, read from git's own files without calling git.
 * Undefined when `root` isn't a worktree, or its repo is bare or a submodule, or a file can't be
 * read: a `.git` folder can't be read as a file, and a submodule's git folder has no `commondir`.
 */
function mainCheckout(root: string): string | undefined {
  try {
    const link = /^gitdir: (.+)/.exec(readFileSync(path.join(root, '.git'), 'utf8'));
    if (!link) return undefined;
    const gitDir = path.resolve(root, link[1]!.trim());
    const common = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    const shared = path.resolve(gitDir, common);
    // A bare repo's folder, or a submodule's under `.git/modules`, isn't named `.git`.
    if (path.basename(shared) !== '.git') return undefined;
    const config = readFileSync(path.join(shared, 'config'), 'utf8');
    return /^\s*bare\s*=\s*true\b/im.test(config) ? undefined : path.dirname(shared);
  } catch {
    return undefined;
  }
}

/**
 * A run that works in a worktree: at the folder in it that matches the project's folder, which may
 * be a subfolder of its repo.
 */
export function repoOfWorktree(worktree: Pick<PreparedWorktree, 'dir' | 'row'>): RepoPlace {
  const root = path.resolve(worktree.dir);
  const project = path.resolve(worktree.row.repo);
  const main = repoRoot(project);
  if (main === undefined) return { root, work: root };
  // `main` is found upward from `project`, so both are spelled alike and the step never goes up.
  return { root, work: path.join(root, path.relative(main, project)), fallbackRoot: main };
}
