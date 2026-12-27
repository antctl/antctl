// A job whose work couldn't be saved as a commit (P77 has it said wherever the job is): its copy
// holds the work, and everything that names the job names that too.
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';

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

export const leftOutWords = (name: string): string =>
  `${name} was copied in by ${COMMAND} itself, so it isn't committed`;

export const hiddenWords = (count: number): string =>
  `${count} stored password(s) were hidden in what its agent was sent; each shows as [hidden: <name>]`;

/**
 * What a run's end row says is not in its commit, one line each: inner repositories that couldn't
 * be saved, and files antctl copied in itself. And what was hidden from its agent.
 */
export function unsavedReposIn(end: Readonly<Record<string, unknown>> | undefined): string[] {
  const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
  const dir = typeof end?.saved_in === 'string' ? end.saved_in : 'its copy';
  return [
    ...names(end?.unsaved_repos).map((name) => unsavedRepoWords(name, dir)),
    ...names(end?.left_out).map(leftOutWords),
    ...(typeof end?.hidden_values === 'number' ? [hiddenWords(end.hidden_values)] : []),
  ];
}

/** Of the last run of `task` that reported: a later run that saved it clears an earlier failure. */
export async function notSavedOf(ledger: Ledger, task: string): Promise<NotSaved | undefined> {
  for (const run of [...(await ledger.runs(task))].reverse()) {
    if (!(await ledger.report(run.id))) continue;
    return notSavedIn(await ledger.runEndBody(run.id));
  }
  return undefined;
}
