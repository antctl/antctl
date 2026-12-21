// What a task in `waiting-quota` waits for (FR-13.12, FR-13.19; P10 point 0.9), as `status` and
// `task` show it: the pool and window it waits for and the pool's reset, or the `budget` that
// keeps it: "budget: <agent> at its share of <window>".
import type { Ledger, TaskRow } from '../ledger/ledger.js';

/** A time as `2030-01-01 05:00Z`. */
function minute(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time)
    ? `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')}Z`
    : iso;
}

/** What `task` waits for while it's `waiting-quota`; undefined in any other state. */
export async function quotaWaitText(ledger: Ledger, task: TaskRow): Promise<string | undefined> {
  if (task.state !== 'waiting-quota') return undefined;
  const found = await ledger.quotaWait(task.id);
  const wait = found?.wait ?? {};
  const text = (key: string): string | undefined =>
    typeof wait[key] === 'string' ? (wait[key] as string) : undefined;
  const pool = text('pool');
  const window = text('window');
  const budget = text('budget');
  if (budget !== undefined) {
    return `budget: ${budget} at its share of ${window ?? 'a window'}${pool ? ` of pool ${pool}` : ''}`;
  }
  if (pool === undefined) return found?.why ?? 'quota';
  const state = (await ledger.poolStates()).get(pool);
  const named = `pool ${pool}${window ? ` ${window}` : ''}`;
  if (state?.state === 'out') {
    return state.until === null ? `${named} out` : `${named} out until ${minute(state.until)}`;
  }
  if (state?.state === 'probing') return `${named} probing`;
  return found?.why?.includes('no spare quota') ? `${named}, no spare quota` : named;
}
