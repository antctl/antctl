// When the UI opens by itself (P38 point 7, P46 point 5). `assign` or `flow start` from outside every
// run (an outside session) that starts work when nothing else of that session is running and no UI
// is open for its project (the open-UI marker counts, whoever opened it) opens `antctl ui <folder>`
// in a window of its own, once, for that session (`(this session)`). The marker
// (src/ui/presence.ts) keeps a UI the person closed from opening again for the same work; a new
// piece of work, once everything of that session has ended, may open it again. Off with
// `ui_auto_open = false`.
import type { Context } from '../cli/context.js';
import type { Ledger, SessionRow, TaskRow } from '../ledger/ledger.js';
import { scopeOf, sessionAt } from '../sessions/outside.js';
import { noteOpenedFor, openedFor, uiOpenFor } from './presence.js';

/** The task states of work that is still going on or waiting to go on. */
const LIVE = ['running', 'queued', 'waiting-quota', 'waiting-decision', 'blocked'];

/** How long a fresh marker counts for even when nothing else runs: the window is still opening. */
const OPENING_MS = 60_000;

/** Whether another task of `session`'s work is live. */
async function otherLiveWork(ledger: Ledger, session: string, except: string): Promise<boolean> {
  const all = await ledger.tasks();
  const byId = new Map(all.map((task) => [task.id, task]));
  const top = (task: TaskRow): TaskRow => {
    const seen = new Set<string>();
    let at = task;
    for (;;) {
      seen.add(at.id);
      const up = at.startedBy ?? at.parent;
      const next = up === null ? undefined : byId.get(up);
      if (!next || seen.has(next.id)) return at;
      at = next;
    }
  };
  return all.some(
    (task) =>
      task.id !== except &&
      task.kind !== 'check' &&
      LIVE.includes(task.state) &&
      top(task).session === session,
  );
}

/** The UI to open: for which folder, and from which session (`(this session)`). */
export interface UiOpen {
  folder: string;
  session: string;
}

/**
 * Decides, once the new task is recorded, whether the UI opens now; when it does, the marker is
 * written. Returns what to open. Never throws.
 */
export async function uiToOpen(
  ctx: Context,
  ledger: Ledger,
  session: SessionRow | undefined,
  task: TaskRow,
): Promise<UiOpen | undefined> {
  try {
    if (!session || ctx.ledger || !ctx.io.openUi) return undefined;
    if (!(await ctx.settings()).uiAutoOpen) return undefined;
    const home = ctx.home.dir;
    // The UI opens where the job runs: its project's folder, else the folder the call came from
    // (P50 point 2), for the session's row of that place.
    const project = task.project === null ? undefined : await ledger.project(task.project);
    const folder = project?.path ?? ctx.io.cwd;
    const place =
      (await sessionAt(ledger, await ledger.sessions({ live: true }), session.key, folder)) ??
      session;
    // No UI open for the project, whoever opened it (P46 point 5).
    if (uiOpenFor(home, folder)) return undefined;
    if ((await scopeOf(ledger, folder)).some((root) => uiOpenFor(home, root))) {
      return undefined;
    }
    if (await otherLiveWork(ledger, session.id, task.id)) return undefined;
    const marked = openedFor(home, folder);
    if (marked?.session === place.id && Date.now() - marked.at < OPENING_MS) return undefined;
    noteOpenedFor(home, folder, place.id);
    return { folder, session: place.id };
  } catch {
    return undefined;
  }
}

/** Asks for the window, without ever failing or waiting long. */
export async function openUiNow(ctx: Context, ui: UiOpen): Promise<void> {
  const open = ctx.io.openUi;
  if (!open) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      open(ctx, ui.folder, ui.session).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2_500);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
