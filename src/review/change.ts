// The change a job's built-in review looks at: the work of the task it reviews (`--reviews`), else
// what isn't committed in its project's folder.
import { existsSync } from 'node:fs';
import { changesBaseOf, changesSince } from '../flows/changes.js';
import { handedIn } from '../host-api/handed-in.js';
import type { Ledger, TaskRow } from '../ledger/ledger.js';
import { redactText } from '../redact/redact.js';
import { git as gitRun, type GitEnv } from '../worktrees/git.js';
import { worktreeDir } from '../worktrees/worktrees.js';

export interface Change {
  /** The diff; empty when there is none. */
  diff: string;
  /** The commits a verdict is given for. */
  shas: string[];
}

async function diffOf(git: GitEnv, dir: string, range: string[]): Promise<string> {
  const out = await gitRun(git, dir, ['diff', '--no-color', '--no-ext-diff', ...range]);
  return out.code === 0 ? redactText(out.stdout.trim()).value : '';
}

/** What isn't committed in `folder`, new files too. */
async function unsaved(git: GitEnv, folder: string): Promise<string> {
  const base = await changesBaseOf(git, folder);
  if (base === undefined) return '';
  return (await changesSince(git, folder, { commit: base.commit, files: [] })) ?? '';
}

export async function jobChange(
  deps: { ledger: Ledger; home: string; git: GitEnv },
  task: TaskRow,
): Promise<Change> {
  const { ledger, git } = deps;
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  const reviewed =
    typeof created.reviews === 'string' ? await ledger.task(created.reviews) : undefined;
  const project = (reviewed ?? task).project;
  const folder =
    project === null ? undefined : ((await ledger.project(project))?.path ?? undefined);
  if (reviewed) {
    const work = await handedIn(ledger, reviewed.id);
    const sha = work?.sha ?? '';
    const row = await ledger.worktreeOf(reviewed.id);
    const made = row ? worktreeDir(deps.home, row.path) : undefined;
    const dir = made !== undefined && existsSync(made) ? made : folder;
    if (dir !== undefined && existsSync(dir)) {
      const diff = row?.base
        ? await diffOf(git, dir, [`${row.base}..${sha || 'HEAD'}`])
        : sha
          ? await diffOf(git, dir, [`${sha}~1..${sha}`])
          : '';
      if (diff !== '') return { diff, shas: sha ? [sha] : [] };
      if (sha) return { diff: '', shas: [] };
    }
  }
  return {
    diff: folder === undefined || !existsSync(folder) ? '' : await unsaved(git, folder),
    shas: [],
  };
}
