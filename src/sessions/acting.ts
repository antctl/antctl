// The session that acts for the owner on limits (P44 point 1, P46 decision 10, FR-03.07): a
// recorded, already open agent tool's session (never a plain shell's) whose recorded process is among
// the caller's own parents, within its project. Nothing here records a session: a call can't make
// its own caller one and skip the typed code in the same breath.
import path from 'node:path';
import { agentDir, parsePersonToml, SETTINGS_FILES } from '../agents/files.js';
import { projectsOf } from '../agents/person-projects.js';
import { readTextFile } from '../files/text.js';
import type { Ledger, SessionRow } from '../ledger/ledger.js';
import { START_TIME_TOLERANCE_MS } from '../proc/start-time.js';
import type { ProcessInfo } from '../proc/tree.js';
import { projectOfFolder } from '../sync/proposals.js';
import { sessionOpen } from './outside.js';

/** A session that may act, and the project it acts in (none: it acts nowhere). */
export interface ActingSession {
  id: string;
  tool: string;
  project: string | null;
}

/** Why no recorded session acts for the owner in this call, in a few words. */
export type NotActing = 'not recorded' | 'left' | 'in no project' | 'out of scope';

/** The recorded open agent-tool sessions whose process is among `chain` (none for a shell's). */
export async function sessionsInChain(
  ledger: Ledger,
  chain: readonly ProcessInfo[],
  // P48 point 7: the caller's sessions that left antctl, for a refusal that says to join first.
  left = false,
): Promise<SessionRow[]> {
  const found: SessionRow[] = [];
  for (const session of await ledger.sessions({ live: true })) {
    if (session.tool === 'shell' || session.pid === null) continue;
    if (left ? session.leftAt === null : !sessionOpen(session)) continue;
    const seen = Date.parse(session.startedAt);
    // A parent that started after the session was recorded is another process on a reused pid.
    const parent = chain.find(
      (one) => one.pid === session.pid && one.startedAt <= seen + START_TIME_TOLERANCE_MS,
    );
    if (parent) found.push(session);
  }
  return found;
}

/** True when the person `name` works in `project` (its folders, or everywhere). */
async function personWorksIn(home: string, name: string, project: string): Promise<boolean> {
  const dir = agentDir(home, 'person', name);
  const file = path.join(dir, SETTINGS_FILES.person);
  let everywhere: boolean | undefined;
  try {
    everywhere = parsePersonToml(await readTextFile(file), file).everywhere;
  } catch {
    // A person file that doesn't parse has no word on it: it counts as no project's.
    return false;
  }
  const own = projectsOf(dir);
  return (
    everywhere === true || own.includes(project) || (everywhere === undefined && own.length === 0)
  );
}

/**
 * True when changing a limit on `target` (`person:<n>`, `process:<n>` or `project:<n>`) is within
 * `project`: the project itself, a person who works in it or everywhere, or a process (which isn't
 * bound to a project).
 */
export async function inScope(home: string, project: string, target: string): Promise<boolean> {
  if (target.startsWith('project:')) return target === `project:${project}`;
  if (target.startsWith('person:'))
    return personWorksIn(home, target.slice('person:'.length), project);
  return target.startsWith('process:');
}

/**
 * The session that acts for the owner on `target`, or why none does. The caller has already been
 * found outside every run; `chain` is its own parents.
 */
export async function actingSession(
  ledger: Ledger,
  home: string,
  chain: readonly ProcessInfo[],
  target: string,
): Promise<{ acting: ActingSession } | { why: NotActing; session?: SessionRow }> {
  const mine = await sessionsInChain(ledger, chain);
  if (mine.length === 0) {
    const gone = await sessionsInChain(ledger, chain, true);
    return gone.length > 0 ? { why: 'left', session: gone[0]! } : { why: 'not recorded' };
  }
  const projects = await ledger.projects();
  let why: NotActing = 'in no project';
  let last: SessionRow | undefined;
  for (const session of mine) {
    last = session;
    const project = projectOfFolder(projects, session.folder);
    if (project === undefined) continue;
    if (await inScope(home, project, target)) {
      return { acting: { id: session.id, tool: session.tool, project } };
    }
    why = 'out of scope';
  }
  return { why, ...(last ? { session: last } : {}) };
}
