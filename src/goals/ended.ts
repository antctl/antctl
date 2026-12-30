// How a goal's state reads to people: a one-off goal is closed once its job is final, so one whose
// job was dropped or failed before anything of it was done says that, whatever is stored.
import type { GoalRow, Ledger } from '../ledger/ledger.js';

/** `dropped` or `failed` for such a goal, else the goal's state. */
export async function goalStateWord(ledger: Ledger, goal: GoalRow): Promise<string> {
  if (goal.state !== 'done' && goal.state !== 'cancelled') return goal.state;
  if (!(await ledger.oneOffGoal(goal.id))) return goal.state;
  const tasks = await ledger.tasks({ goal: goal.id });
  const dropped =
    tasks.length > 0 &&
    tasks.every((task) => task.state === 'dropped' || task.state === 'cancelled');
  if (dropped) return 'dropped';
  const failed =
    tasks.some((task) => task.state === 'failed') && !tasks.some((task) => task.state === 'done');
  return failed ? 'failed' : goal.state;
}
