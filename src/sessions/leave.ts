// Leaving and joining antctl (P48): a session takes itself out of antctl without closing, and
// comes back with `join` or by starting new work. Leaving moves the open questions that went to it
// to another open session of the project, as a closed session's do (P46 point 2), and says what
// moved; joining says which open questions are now its own.
import type { Ledger, SessionRow } from '../ledger/ledger.js';
import { sessionName } from './names.js';
import { routedQuestions, type Routed } from './route.js';

/** Where the questions of a session that left went. */
export interface Left {
  /** The questions that moved, with the open session each went to (none: no other session is open). */
  moved: Routed[];
}

/** `hh:mm` of a moment, in the local time zone. */
export function clockOf(iso: string): string {
  const at = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(at.getHours())}:${two(at.getMinutes())}`;
}

/**
 * Marks `session` as left (P48 point 1, 9) and moves its open questions: the ones that went to it
 * now go to the project's open session last active, pinned there (they stay when it joins again).
 */
export async function leave(ledger: Ledger, session: SessionRow): Promise<Left> {
  const mine = new Set(
    (await routedQuestions(ledger, { pin: false }))
      .filter((one) => one.to?.id === session.id)
      .map((one) => one.request.id),
  );
  await ledger.leaveSession(session.id);
  const after = await routedQuestions(ledger, { pin: true });
  return { moved: after.filter((one) => mine.has(one.request.id)) };
}

/** The lines `leave` prints about the questions that moved: to whom, or that none is open to take them. */
export function movedLines(left: Left): string[] {
  if (left.moved.length === 0) return [];
  const to = new Map<string, { name: string; count: number }>();
  let waiting = 0;
  for (const one of left.moved) {
    if (!one.to) {
      waiting += 1;
      continue;
    }
    const seen = to.get(one.to.id) ?? { name: sessionName(one.to), count: 0 };
    seen.count += 1;
    to.set(one.to.id, seen);
  }
  const lines = [...to.values()].map(
    (one) => `moved ${one.count} open question${one.count === 1 ? '' : 's'} to '${one.name}'`,
  );
  if (waiting > 0) {
    lines.push(
      `no other session is open in this project, so ${waiting} open question${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''} until one is`,
    );
  }
  return lines;
}

/** The open questions that go to `session` now (P48 point 9), after it joined. */
export async function ownQuestions(ledger: Ledger, session: SessionRow): Promise<Routed[]> {
  return (await routedQuestions(ledger, { pin: false })).filter((one) => one.to?.id === session.id);
}
