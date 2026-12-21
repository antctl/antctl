// Ids on the command line (P06 point 0.1): goals, tasks, requests, messages and lessons keep their
// UUIDv7 ids. A UUIDv7 starts with its creation time, the same for every id made in the same
// minute, so output shows its last 8 characters, and commands take the id or any unique end of it
// of 6 or more. An ambiguous end is a usage error (exit 2) listing the matches.
import { AppError, UsageError } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';

/** How much of an id output shows. */
export const SHORT_ID = 8;
/** The shortest prefix a command takes. */
export const MIN_PREFIX = 6;

export function shortId(id: string): string {
  return id.slice(-SHORT_ID);
}

const TABLES = {
  task: 'tasks',
  goal: 'goals',
  request: 'requests',
  item: 'inbox',
  lesson: 'lessons',
  run: 'runs',
} as const;

/** The full id of the goal, task, request, inbox item, lesson or run `text` ends, or a usage error. */
export async function resolveId(
  ledger: Ledger,
  what: keyof typeof TABLES,
  text: string,
): Promise<string> {
  const end = text.trim().toLowerCase();
  const lister =
    what === 'task' || what === 'goal' || what === 'run'
      ? 'status'
      : what === 'lesson'
        ? 'review'
        : 'inbox';
  const fix = `\`${COMMAND} ${lister}\` shows them`;
  if (end.length < MIN_PREFIX) {
    throw new UsageError(
      `give at least ${MIN_PREFIX} characters of a ${what}'s id, not "${text}"`,
      { fix },
    );
  }
  const ids = await ledger.idsEndingWith(TABLES[what], end);
  if (ids.length === 0) throw new AppError(`there's no ${what} ${text}`, { fix });
  if (ids.length > 1) {
    throw new UsageError(`"${text}" ends more than one ${what}: ${ids.join(', ')}`, {
      fix: 'give more of the id',
    });
  }
  return ids[0]!;
}
