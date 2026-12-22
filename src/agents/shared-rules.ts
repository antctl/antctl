// The rules that aren't one person's (FR-14.23): everyone's, in `team/rules.md`, and a project's, in
// `team/projects/<name>/rules.md`. Anyone may read them; only you change them, and anyone else is
// refused (exit 3) and recorded.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { RefusedError, UsageError } from '../errors.js';
import { decodeText } from '../files/text.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger, RecordedFile } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';

/** Whose shared rules: every agent's, or those of everyone in one project. */
export type SharedTarget = { everyone: true } | { project: string };

const PROJECT_PREFIX = 'project:';

/** `everyone` or `project:<name>`; undefined for anything else, which names a person. */
export function sharedTarget(who: string): SharedTarget | undefined {
  if (who === 'everyone') return { everyone: true };
  if (!who.startsWith(PROJECT_PREFIX)) return undefined;
  const project = who.slice(PROJECT_PREFIX.length);
  if (project === '') {
    throw new UsageError(`"${PROJECT_PREFIX}" needs a project's name`, {
      fix: `write \`${PROJECT_PREFIX}<name>\`; see the projects with \`${COMMAND} project list\``,
    });
  }
  return { project };
}

/** The rules in words, as messages name them. */
export function sharedLabel(target: SharedTarget): string {
  return 'project' in target ? `the rules of project ${target.project}` : 'the rules for everyone';
}

/** The rules file, from your colony, forward slashes; refuses a project that wasn't added. */
async function sharedFile(ledger: Ledger, target: SharedTarget): Promise<string> {
  if (!('project' in target)) return 'team/rules.md';
  if (!(await ledger.project(target.project))) {
    throw new UsageError(`there's no project "${target.project}"`, {
      fix: `see the projects with \`${COMMAND} project list\``,
    });
  }
  return `team/projects/${target.project}/rules.md`;
}

/** The file's text; empty when there's no file yet. */
async function textOf(file: string): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  return decodeText(bytes, file);
}

export async function readSharedRules(
  ledger: Ledger,
  home: string,
  target: SharedTarget,
): Promise<string> {
  const file = await sharedFile(ledger, target);
  return textOf(path.join(home, ...file.split('/')));
}

/**
 * Changes the shared rules with `change` and records the file; only you may. The file is read,
 * changed and written under the file-history lease, so two changes at once keep both.
 */
export async function changeSharedRules(
  ledger: Ledger,
  home: string,
  target: SharedTarget,
  command: string,
  change: (text: string) => string,
): Promise<{ wrote: string[]; recorded: RecordedFile[] }> {
  const file = await sharedFile(ledger, target);
  const caller = ledger.callerRef();
  if (caller !== 'you') {
    const why = `only you can change ${sharedLabel(target)}, not ${caller ?? 'this caller'}`;
    await ledger.recordCommandRefusal({ command, why });
    throw new RefusedError(why);
  }
  const abs = path.join(home, ...file.split('/'));
  const recorded = await writeRecorded(
    ledger,
    home,
    async () => {
      await writeTextFile(abs, change(await textOf(abs)));
      return [file];
    },
    { project: 'project' in target ? target.project : undefined },
  );
  return { wrote: [file], recorded };
}
