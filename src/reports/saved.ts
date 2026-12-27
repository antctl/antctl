// A job whose work couldn't be saved as a commit (P77 has it said wherever the job is): its copy
// holds the work, and everything that names the job names that too.
import type { Ledger } from '../ledger/ledger.js';

export interface NotSaved {
  why: string;
  /** The copy that holds the work. */
  dir: string;
}

/** What a run's end row records of a save that failed. */
export function notSavedIn(
  end: Readonly<Record<string, unknown>> | undefined,
): NotSaved | undefined {
  const why = end?.commit_failed;
  if (typeof why !== 'string') return undefined;
  return {
    // The folder is named after it, so git's own words are enough here.
    why: why.split(/\r?\n/)[0]!.replace(/^git .*? failed in .*?: (?=\S)/, ''),
    dir: typeof end?.saved_in === 'string' ? end.saved_in : 'its copy',
  };
}

export const notSavedWords = (one: NotSaved): string =>
  `not saved: ${one.why}; its work is in ${one.dir}`;

export const unsavedRepoWords = (name: string, dir: string): string =>
  `${name}/ is a git repository of its own and couldn't be saved with the rest; it is in ${dir}`;

/** What a run's end row says of inner repositories that couldn't be saved, one line each. */
export function unsavedReposIn(end: Readonly<Record<string, unknown>> | undefined): string[] {
  const names = end?.unsaved_repos;
  if (!Array.isArray(names)) return [];
  const dir = typeof end?.saved_in === 'string' ? end.saved_in : 'its copy';
  return names.map((name) => unsavedRepoWords(String(name), dir));
}

/** Of the last run of `task` that reported: a later run that saved it clears an earlier failure. */
export async function notSavedOf(ledger: Ledger, task: string): Promise<NotSaved | undefined> {
  for (const run of [...(await ledger.runs(task))].reverse()) {
    if (!(await ledger.report(run.id))) continue;
    return notSavedIn(await ledger.runEndBody(run.id));
  }
  return undefined;
}
