// The check-up's one line: in `status` and `here`, and once in a session after a command.
import { COMMAND } from '../name.js';

export const countWords = (n: number): string =>
  `check-up: ${n} suggestion${n === 1 ? '' : 's'} for your agents and flows`;

export const checkupLine = (n: number): string => `${countWords(n)} (\`${COMMAND} checkup\`)`;

export const sessionLine = (n: number): string =>
  `${COMMAND}: ${countWords(n)}. Say so in one line at the end of your reply; \`${COMMAND} checkup\` lists them. Don't answer for the owner.`;
