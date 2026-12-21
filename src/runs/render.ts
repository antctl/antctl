// A run's actions as lines for people (P07 point 0.5): what a launcher in a terminal shows, and
// what `antctl watch` prints. An action is rendered from the run's log, already redacted: one
// line, its kind as a mark, its text's first line cut to a screen's width, and a failure said.
import { COMMAND } from '../name.js';
import type { LoggedAction } from './logs.js';

/** The widest an action's text is shown. */
const WIDTH = 160;

const MARKS: Record<string, string> = { command: '$', tool: '•', message: '»' };

/** One action as one line: `$ npm test (failed)`. */
export function renderAction(action: LoggedAction): string {
  const text = typeof action.text === 'string' ? action.text : '';
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const cut = [...first].length > WIDTH ? `${[...first].slice(0, WIDTH - 1).join('')}…` : first;
  const more = first !== text.trimEnd() ? ' …' : '';
  const mark = MARKS[typeof action.kind === 'string' ? action.kind : ''] ?? '-';
  return `${mark} ${cut}${more}${action.ok === false ? ' (failed)' : ''}`;
}

/** A line saying a turn started or ended. */
export function turnLine(turn: number, what: string): string {
  return `── turn ${turn} ${what}`;
}

/** What typed into a launcher's terminal takes it over by hand (P07 point 0.8). */
export const TAKE_WORD = 'take';

/** What a launcher's terminal says at its foot (P07 point 0.8). */
export const TERMINAL_FOOTER = `type ${TAKE_WORD} and press Enter to take this over; messages to its agent go through \`${COMMAND} message\``;

/** What a launcher's terminal says to any other line typed into it. */
export const TERMINAL_NOTE = `only "${TAKE_WORD}" is read here: messages to its agent go through \`${COMMAND} message\``;

/** The lines a terminal taken over by hand ends with: how to hand its task back. */
export function handBackLines(task: string | null): string[] {
  if (task === null) return ['── this run had no task: nothing to hand back'];
  const id = task.slice(-8);
  return [
    `── task ${id} waits for its assigner; hand it back with \`${COMMAND} task ${id} retry|accept|fail|drop\``,
    '   (its next run resumes the same session, your turns included)',
  ];
}
