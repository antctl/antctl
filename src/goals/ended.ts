// How a goal's state reads to people: a one-off goal whose job was dropped before anything of it was
// done says so, whatever is stored.
import type { GoalRow, Ledger } from '../ledger/ledger.js';

/** `dropped` for such a goal, else the goal's state. */
export async function goalStateWord(ledger: Ledger, goal: GoalRow): Promise<string> {
  if (goal.state !== 'done' && goal.state !== 'cancelled') return goal.state;
  if (!(await ledger.oneOffGoal(goal.id))) return goal.state;
  const tasks = await ledger.tasks({ goal: goal.id });
  const dropped =
    tasks.length > 0 &&
    tasks.every((task) => task.state === 'dropped' || task.state === 'cancelled');
  return dropped ? 'dropped' : goal.state;
}
