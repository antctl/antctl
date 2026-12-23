// The schedule in a flow's `when` (P63), read from its file. Pure.
import { scheduleProblem } from '../agents/schedule.js';

/** When a flow starts by itself, and the project it works in; none works outside every project. */
export interface FlowSchedule {
  schedule: string;
  project: string | null;
}

/** The schedule in a flow's `when`: a cron text, or a table with one; undefined for anything else. */
export function flowSchedule(when: unknown): FlowSchedule | undefined {
  const table = typeof when === 'string' ? { schedule: when } : when;
  if (typeof table !== 'object' || table === null) return undefined;
  const { schedule, project } = table as { schedule?: unknown; project?: unknown };
  if (typeof schedule !== 'string' || scheduleProblem(schedule) !== undefined) return undefined;
  return { schedule, project: typeof project === 'string' ? project : null };
}
