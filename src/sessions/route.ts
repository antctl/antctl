// Where a question goes (P46 points 2 and 3, DESIGN A10): every agent session is its own, and a
// question for you goes back to the session its work came from: the task's own session, else up its
// starter and parent chain to the session at the top, else the starting session of the goal. When
// that session has closed, or there never was one (a process's firing, a terminal command, work
// from before sessions), it goes to the project's open session that was last active, and then it
// stays pinned there (a `session.routed` row) until that session closes or another one takes it
// over: it is never moved because another session became active. A project is the folder with its
// subfolders and worktrees; outside any project, the exact folder.
import { type Ledger, type RequestRow, type SessionRow, type TaskRow } from '../ledger/ledger.js';
import { sessionFolder } from '../runtime/herdr/space.js';
import { inScope, scopeOf, sessionOpen } from './outside.js';

export { scopeOf, inScope };

/** The folder a sync's task reads, when no session started it (the UI did, FR-17.59). */
async function syncFolderOf(ledger: Ledger, task: TaskRow): Promise<string | undefined> {
  if (!task.owner?.startsWith('process:')) return undefined;
  const { SYNC_EVENTS } = await import('../sync/sources.js');
  const rows = await ledger.history({ type: SYNC_EVENTS.requested });
  const body = rows.map((row) => row.body as Record<string, unknown>);
  const folder = body.find((one) => one.task === task.id)?.folder;
  return typeof folder === 'string' ? folder : undefined;
}

/** The folder a request's work belongs to, as the notice and the delivery find it; undefined if unknown. */
export async function requestFolder(
  ledger: Ledger,
  request: RequestRow,
  runs?: Awaited<ReturnType<Ledger['flowRuns']>>,
): Promise<string | undefined> {
  const task = request.task === null ? undefined : await ledger.task(request.task);
  if (task) {
    const folder = (await sessionFolder(ledger, task)) ?? (await syncFolderOf(ledger, task));
    if (folder !== undefined) return folder;
    if (task.project !== null) return (await ledger.project(task.project))?.path ?? undefined;
  }
  // A held run has no task: the session its run hangs under, else its project's folder.
  if (request.goal !== null) {
    const run = (runs ?? (await ledger.flowRuns())).find((one) => one.goal === request.goal);
    if (run) {
      const hang = (await ledger.flowHangs()).get(run.id);
      if (hang?.session) {
        const folder = (await ledger.session(hang.session))?.folder;
        if (folder !== undefined) return folder;
      }
      if (run.project !== null) return (await ledger.project(run.project))?.path ?? undefined;
    }
    const goal = await ledger.goal(request.goal);
    if (goal?.project) return (await ledger.project(goal.project))?.path ?? undefined;
  }
  return undefined;
}

/** One question for you, with the session it comes from and the one it goes to now. */
export interface Routed {
  request: RequestRow;
  /** The folder its work belongs to; undefined when unknown. */
  folder: string | undefined;
  /** The session its work came from (`session` of its task, up the chain); undefined when none. */
  origin: SessionRow | undefined;
  /** The open session it goes to; undefined while none is open in the project. */
  to: SessionRow | undefined;
}

/** What the routing reads once: every task, session and flow run's hang. */
interface Facts {
  byTask: Map<string, TaskRow>;
  tasks: TaskRow[];
  sessions: SessionRow[];
  byId: Map<string, SessionRow>;
  runs: Awaited<ReturnType<Ledger['flowRuns']>>;
  hangs: Awaited<ReturnType<Ledger['flowHangs']>>;
}

async function factsOf(ledger: Ledger): Promise<Facts> {
  const tasks = await ledger.tasks();
  const sessions = await ledger.sessions();
  return {
    byTask: new Map(tasks.map((one) => [one.id, one])),
    tasks,
    sessions,
    byId: new Map(sessions.map((one) => [one.id, one])),
    runs: await ledger.flowRuns(),
    hangs: await ledger.flowHangs(),
  };
}

/** The session at the top of `task`'s own, starter and parent chain, as recorded. */
function sessionOfTask(task: TaskRow | undefined, facts: Facts): SessionRow | undefined {
  const seen = new Set<string>();
  for (let at = task; at && !seen.has(at.id);) {
    seen.add(at.id);
    if (at.session !== null) return facts.byId.get(at.session);
    const up: string | null = at.startedBy ?? at.parent;
    at = up === null ? undefined : facts.byTask.get(up);
  }
  return undefined;
}

/** The session a question's work came from (P46 point 2): its task's chain, else its goal's start. */
function originOf(request: RequestRow, facts: Facts): SessionRow | undefined {
  const own = sessionOfTask(
    request.task === null ? undefined : facts.byTask.get(request.task),
    facts,
  );
  if (own || request.goal === null) return own;
  // A flow run: the session it hangs under, else the task that started it.
  const run = facts.runs.find((one) => one.goal === request.goal);
  const hang = run ? facts.hangs.get(run.id) : undefined;
  if (hang?.session) return facts.byId.get(hang.session);
  if (hang?.task) return sessionOfTask(facts.byTask.get(hang.task), facts);
  // A goal's starting session: the first of its tasks that came from one.
  for (const task of facts.tasks.filter((one) => one.goal === request.goal).reverse()) {
    const found = sessionOfTask(task, facts);
    if (found) return found;
  }
  return undefined;
}

/**
 * The open session of the project last active (P46 point 2): an agent tool's before a plain
 * shell's, then the most recent call.
 */
export function lastActive(
  sessions: readonly SessionRow[],
  scope: readonly string[],
): SessionRow | undefined {
  return sessions
    .filter((one) => sessionOpen(one) && inScope(scope, one.folder))
    .sort(
      (a, b) =>
        Number(a.tool === 'shell') - Number(b.tool === 'shell') ||
        b.lastActiveAt.localeCompare(a.lastActiveAt) ||
        b.startedAt.localeCompare(a.startedAt),
    )[0];
}

/** The agent session of `folder`'s project that was last active; none when none is open there. */
export async function projectSession(
  ledger: Ledger,
  folder: string,
): Promise<SessionRow | undefined> {
  const found = lastActive(await ledger.sessions(), await scopeOf(ledger, folder));
  return found?.tool === 'shell' ? undefined : found;
}

/**
 * Every open question for you and where it goes now. A question pinned to an open session stays
 * there; one whose own session is open goes to it; any other goes to the project's open session
 * last active. With `pin`, a question sent that way is recorded as pinned (the caller may write).
 */
export async function routedQuestions(
  ledger: Ledger,
  options: { pin: boolean },
): Promise<Routed[]> {
  const requests = await ledger.mainQuestions();
  if (requests.length === 0) return [];
  const facts = await factsOf(ledger);
  const out: Routed[] = [];
  const pins = new Map<string, string[]>();
  const scopes = new Map<string, string[]>();
  for (const request of [...requests].reverse()) {
    const origin = originOf(request, facts);
    const folder = origin?.folder ?? (await requestFolder(ledger, request, facts.runs));
    const pinned = request.routedTo === null ? undefined : facts.byId.get(request.routedTo);
    let to: SessionRow | undefined;
    if (pinned && sessionOpen(pinned)) to = pinned;
    else if (origin && sessionOpen(origin)) to = origin;
    else if (folder !== undefined) {
      let scope = scopes.get(folder);
      if (!scope) scopes.set(folder, (scope = await scopeOf(ledger, folder)));
      to = lastActive(facts.sessions, scope);
      if (to && options.pin) pins.set(to.id, [...(pins.get(to.id) ?? []), request.id]);
    }
    out.push({ request, folder, origin, to });
  }
  for (const [session, ids] of pins) await ledger.routeRequests(session, ids);
  return out;
}

/** Whether the work of `routed` has no open session of its own: it is closed, or there never was one. */
export const orphaned = (routed: Routed): boolean =>
  routed.origin === undefined || !sessionOpen(routed.origin);

/**
 * `antctl takeover` (P46 point 2): pins to `caller` the open questions of the project whose own
 * session has closed (or that had none), or, with `only`, those that go to that session now. Returns
 * them.
 */
export async function takeOver(
  ledger: Ledger,
  caller: SessionRow,
  only?: SessionRow,
): Promise<Routed[]> {
  const scope = await scopeOf(ledger, caller.folder);
  const taken = (await routedQuestions(ledger, { pin: false })).filter(
    (one) =>
      one.folder !== undefined &&
      inScope(scope, one.folder) &&
      one.to?.id !== caller.id &&
      (only === undefined
        ? orphaned(one)
        : one.to?.id === only.id || one.origin?.id === only.id || one.request.routedTo === only.id),
  );
  await ledger.routeRequests(
    caller.id,
    taken.map((one) => one.request.id),
  );
  return taken.map((one) => ({ ...one, to: caller }));
}
