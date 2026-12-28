// How much of a plan is used, in the words the UI shows (P56): on the Setup screen's models and
// plans, beside each model of an agent, and in the head of a running agent.
import type { LanesFile } from '../lanes/lanes-file.js';
import type { Ledger, LaneStateRow } from '../ledger/ledger.js';
import { atText, weekdayText } from '../setup/starts.js';
import { readPoolViews, type WindowState } from './windows.js';

const PERIODS: readonly [string, string][] = [
  ['5h', '5 hours'],
  ['daily', 'day'],
  ['weekly', 'week'],
  ['monthly', 'month'],
];

/** A plan's use: one share per length of window, the fullest one of each; empty when not known. */
function usageWords(windows: readonly WindowState[], now: Date): { used: string; resets: string } {
  const known = windows.filter((window) => window.known);
  const parts: string[] = [];
  let resets = '';
  for (const [period, word] of PERIODS) {
    const same = known.filter((window) => window.period === period);
    if (same.length === 0) continue;
    parts.push(`${word} ${Math.round(Math.max(...same.map((window) => window.used)) * 100)}%`);
    const at = Math.max(...same.map((window) => window.resetsAt ?? 0));
    if (at > now.getTime()) {
      const iso = new Date(at).toISOString();
      resets = `resets ${period === '5h' ? atText(iso, now) : weekdayText(new Date(at))}`;
    }
  }
  return { used: parts.join(' · '), resets };
}

/** What a plan is like now. */
export interface PlanState {
  /** `5 hours 24% · week 51%`, `used up until 14:00`, or why it can't be used. */
  state: string;
  resets: string;
  /** It gives no work now. */
  bad: boolean;
  /** How much is used is known. */
  known: boolean;
}

/** The state of each plan asked for, or of every one. */
export async function readPlanStates(
  ledger: Ledger,
  lanes: LanesFile,
  only?: readonly string[],
  now = new Date(),
): Promise<Map<string, PlanState>> {
  const pools = only ?? [...new Set(Object.values(lanes.lanes).map((lane) => lane.pool))];
  const views = await readPoolViews(ledger, lanes, now.getTime(), pools);
  const states = await ledger.laneStates();
  const gone = await ledger.poolStates();
  const out = new Map<string, PlanState>();
  for (const pool of pools) {
    const rows = Object.keys(lanes.lanes)
      .filter((name) => lanes.lanes[name]!.pool === pool)
      .map((name) => states.get(name));
    const every = (test: (row: LaneStateRow) => boolean): boolean =>
      rows.length > 0 && rows.every((row) => row !== undefined && test(row));
    const { used, resets } = usageWords(views.get(pool)?.windows ?? [], now);
    const quota = gone.get(pool);
    const bad = (state: string): PlanState => ({ state, resets: '', bad: true, known: false });
    if (every((row) => row.pauses.length > 0)) out.set(pool, bad('off (paused)'));
    else if (every((row) => row.installed === false)) {
      out.set(pool, bad('not ready: its tool or login is missing, or its adapter fails'));
    } else if (quota?.state === 'out') {
      const until = quota.until ? ` until ${atText(quota.until, now)}` : '';
      out.set(pool, bad(`used up${until}`));
    } else {
      const state = used === '' ? 'how much is used isn’t known yet' : used;
      out.set(pool, { state, resets, bad: false, known: used !== '' });
    }
  }
  return out;
}

/** A plan's state beside a model, short: `5 hours 24% · week 51% used`; empty when not known. */
export const planShort = (plan: PlanState | undefined): string =>
  plan === undefined ? '' : plan.bad ? plan.state : plan.known ? `${plan.state} used` : '';
