// A tool that is logged out. A run that fails for this marks the lanes of its tool (those run by the
// same company: OpenCode's providers are logged in one by one) as not logged in, so they get no
// work, and you're told once how to log in. They're checked again with no model call, and are ready
// again by themselves once the check sees the login. A check can't see every expired login, so one
// that fails again soon after doubles the wait to the next check, up to an hour.
import type { ModHost } from '../host/client.js';
import { DAEMON_EVENTS, type Ledger } from '../ledger/ledger.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { readLanes } from './lanes-file.js';

const CURSOR = 'logged-out';
const FIRST_WAIT_MS = 5 * 60_000;
const MOST_WAIT_MS = 60 * 60_000;

/** One tool's login (or one provider's) that failed. */
export interface LoggedOut {
  tool: string;
  label: string;
  lanes: string[];
  /** How to log in, from the adapter. */
  hint: string;
  out: boolean;
  /** When it was last found out, or checked (ms). */
  checkedAt: number;
  waitMs: number;
  /** When a check last saw the login again (ms). */
  backAt?: number;
}

async function entries(ledger: Ledger): Promise<Record<string, LoggedOut>> {
  const stored = await ledger.cursor(CURSOR);
  return stored === undefined ? {} : (JSON.parse(stored) as Record<string, LoggedOut>);
}

/** Why each logged-out lane gets no work, by lane. */
export async function loggedOutLanes(ledger: Ledger): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const one of Object.values(await entries(ledger))) {
    if (!one.out) continue;
    for (const lane of one.lanes) out.set(lane, `${one.label} is logged out: ${one.hint}`);
  }
  return out;
}

/** Marks the lanes that share `lane`'s login as logged out, as the harness. */
export async function markLoggedOut(
  deps: { ledger: Ledger; home: string; clock?: (() => number) | undefined },
  lane: string,
  part: LoadedPart,
): Promise<void> {
  const { ledger } = deps;
  const { lanes } = (await readLanes(deps.home)).file;
  const failed = lanes[lane];
  if (!failed) return;
  const names = Object.entries(lanes)
    .filter(([, one]) => one.tool === failed.tool && one.run_by === failed.run_by)
    .map(([name]) => name);
  const section = (part.manifest.sections.adapter ?? {}) as { tool?: string; login?: string };
  const label = section.tool ?? failed.tool;
  const hint = section.login ?? `log in again (\`${COMMAND} doctor\` says how)`;
  const now = deps.clock?.() ?? Date.now();
  const all = await entries(ledger);
  const key = `${failed.tool}|${failed.run_by ?? ''}`;
  const before = all[key];
  // Back a moment ago and out again: the check saw a login that doesn't work.
  const again =
    before !== undefined &&
    (before.out || (before.backAt !== undefined && now - before.backAt < MOST_WAIT_MS));
  all[key] = {
    tool: failed.tool,
    label,
    lanes: names,
    hint,
    out: true,
    checkedAt: now,
    waitMs: again && !before.out ? Math.min(before.waitMs * 2, MOST_WAIT_MS) : FIRST_WAIT_MS,
  };
  await ledger.setCursor(CURSOR, JSON.stringify(all));
  await ledger.setLaneStates(
    names.map((name) => ({ lane: name, installed: false, reason: `${label} is logged out` })),
  );
  if (again) return;
  await ledger.recordDaemon(
    DAEMON_EVENTS.alert,
    {
      why: `${label} is logged out: ${hint}. Its models get no work until then (${names.join(', ')}); jobs go on elsewhere where they may, else they wait`,
    },
    'alert',
  );
}

/** What checking a login again needs. */
export interface RecheckDeps {
  ledger: Ledger;
  loader: PartsLoader;
  host: ModHost;
  env: NodeJS.ProcessEnv;
  baseEnvironment: readonly string[];
  clock?: (() => number) | undefined;
}

/**
 * Checks each logged-out tool whose wait has passed, with no model call (the adapter's `detect`);
 * one that is logged in again has its lanes ready again. Returns their names.
 */
export async function recheckLogins(deps: RecheckDeps): Promise<string[]> {
  const { ledger } = deps;
  const all = await entries(ledger);
  const now = deps.clock?.() ?? Date.now();
  const due = Object.entries(all).filter(([, one]) => one.out && now - one.checkedAt >= one.waitMs);
  if (due.length === 0) return [];
  // Loaded only when a check is due: the picker reads this module for every look at the lanes.
  const { detectTool } = await import('../adapters/detect.js');
  const adapters = await deps.loader.effective('adapter');
  const states = await ledger.laneStates();
  const back: string[] = [];
  for (const [key, one] of due) {
    // Doctor may have found the login meanwhile, and set them ready.
    const already = one.lanes.every((lane) => states.get(lane)?.installed !== false);
    const part = adapters.get(one.tool)?.part;
    const ready =
      already ||
      (part !== undefined &&
        (
          await detectTool(one.tool, part, {
            host: deps.host,
            env: deps.env,
            baseEnvironment: deps.baseEnvironment,
          })
        ).status === 'ready');
    all[key] = { ...one, out: !ready, checkedAt: now, ...(ready ? { backAt: now } : {}) };
    if (!ready) continue;
    await ledger.setLaneStates(one.lanes.map((lane) => ({ lane, installed: true })));
    back.push(one.label);
  }
  await ledger.setCursor(CURSOR, JSON.stringify(all));
  return back;
}
