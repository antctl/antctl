// What the UI shows while nothing has run in the folder yet: what to do first, with the agent tools
// and the model that are ready on this computer. Pure: lines of coloured pieces.
import { COMMAND } from '../name.js';
import { wrapText } from './lines.js';
import type { Line, Tone } from './model.js';

/** What is ready here to run agents: the tools as people call them, and a small model's family. */
export interface ReadyHere {
  tools: readonly string[];
  /** `Haiku`, as said in the example; none when no ready model has such a name. */
  family?: string;
}

const EXAMPLE_JOB = 'sum up README.md in SUMMARY.md';

const listed = (words: readonly string[]): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

/** The first screen at `width` columns, in at most `height` lines where that can be. */
export function firstScreen(ready: ReadyHere | undefined, width: number, height: number): Line[] {
  const say = (text: string, tone: Tone, indent: string, mark = ''): Line[] =>
    wrapText(text, Math.max(10, width - indent.length - mark.length), {
      tone,
      first: [
        { t: indent, deco: true },
        ...(mark === '' ? [] : [{ t: mark, tone: 'accent' as const, bold: true }]),
      ],
    });
  const gap: Line = [{ t: ' ' }];
  const lines: Line[] = [
    gap,
    gap,
    ...say('Nothing has run in this folder yet.', 'text', '  '),
    gap,
  ];
  if (ready !== undefined && ready.tools.length === 0) {
    lines.push(
      ...say('No agent tool is ready on this computer yet.', 'wait', '  '),
      gap,
      ...say(
        'Install Claude Code, Codex, Antigravity or OpenCode, log in to it, then run:',
        'text',
        '  ',
      ),
      gap,
      ...say(`${COMMAND} doctor`, 'accent', '        '),
      gap,
      ...say(`Another agent tool: ${COMMAND} create tool <name>`, 'muted', '  '),
    );
  } else if (ready !== undefined) {
    const named = [...ready.tools.slice(0, 2), 'your other agent tool'];
    const open = ready.tools.length === 1 ? [ready.tools[0]!, named.at(-1)!] : named;
    lines.push(
      ...say(`Open ${listed(open)} here, in a second window.`, 'text', '  ', '1  '),
      ...say('Tell it, for example:', 'text', '  ', '2  '),
      gap,
      ...say(
        `use ${COMMAND} to let ${ready.family ?? 'a cheap model'} sum up README.md`,
        'accent',
        '        ',
      ),
      gap,
      ...say('Watch it here. It shows up by itself.', 'text', '  ', '3  '),
      gap,
      ...say('Or type it yourself in a second window:', 'text', '  '),
      gap,
      ...say(`${COMMAND} assign "${EXAMPLE_JOB}"`, 'accent', '        '),
      gap,
      ...say(`Ready here: ${ready.tools.join(', ')}`, 'muted', '  '),
    );
  }
  // A low window gives up the blank lines, the first ones first.
  for (let i = 0; lines.length > height && i < lines.length;) {
    if (lines[i] === gap) lines.splice(i, 1);
    else i++;
  }
  return lines;
}
