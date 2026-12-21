// What an agent's run printed, read from its log in the ledger: the whole of an ended agent's
// terminal, and the stand-in for a live one whose terminal can't be watched.
import { readRunLog, runLogGoal, type LoggedAction } from '../runs/logs.js';
import { renderAction } from '../runs/render.js';
import { readableStream } from './stream-text.js';

/** The most lines kept. */
export const LOG_LINES = 3000;

/** A run's lines as its terminal showed them: every line it printed, else its actions. */
export function runLogLines(home: string, run: string): string[] {
  const goal = runLogGoal(home, run);
  if (goal === undefined) return [];
  const full = readRunLog(home, goal, run, 'full').entries.map((entry) => {
    const text = typeof entry.line === 'string' ? entry.line : '';
    return entry.stream === 'err' ? `! ${text}` : text;
  });
  const lines =
    full.length > 0
      ? full
      : readRunLog(home, goal, run, 'actions').entries.map((entry) =>
          renderAction(entry as unknown as LoggedAction),
        );
  // The log keeps the agent tool's JSON events as they came; they're shown as what it said and did
  // (P38), the same as a live terminal.
  const readable = full.length > 0 ? readableStream(full.join('\n'), { color: false }) : undefined;
  const shown = readable === undefined ? lines : [readable];
  return shown.flatMap((line) => line.split(/\r?\n/)).slice(-LOG_LINES);
}
