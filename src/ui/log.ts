// What an agent's run did, read from the logs in the ledger: its chat from the full log, or its short
// action list when the full log is gone (it is kept 30 days).
import { existsSync } from 'node:fs';
import { readRunLog, runLogFile, runLogGoal, type LoggedAction } from '../runs/logs.js';
import { renderAction } from '../runs/render.js';

/** The most lines kept. */
export const LOG_LINES = 3000;

/** The run's full log; also before its first line, while the run is `running`. */
export function runChatFile(home: string, run: string, running: boolean): string | undefined {
  const goal = runLogGoal(home, run);
  if (goal === undefined) return undefined;
  const file = runLogFile(home, goal, run, 'full');
  return running || existsSync(file) ? file : undefined;
}

/** A run's actions, one line each. */
export function runLogLines(home: string, run: string): string[] {
  const goal = runLogGoal(home, run);
  if (goal === undefined) return [];
  return readRunLog(home, goal, run, 'actions')
    .entries.map((entry) => renderAction(entry as unknown as LoggedAction))
    .slice(-LOG_LINES);
}
