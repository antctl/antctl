// What the lead of a flow is asked when its plan turns out wrong while it runs (P74 phase 3), and how
// its decision is read: go on, stop, or a new script. Pure.
import { OWN_KINDS } from './calls.js';
import { API_TEXT } from './guide.js';

export interface Decision {
  what: 'go on' | 'stop' | 'new script';
  why: string;
  script?: string;
  /** What becomes of the agents still at work, before the new script starts. */
  open: 'finish' | 'stop';
}

export interface Done {
  step: string;
  kind: string;
  asked: string;
  gave: string;
}

const short = (text: string, most: number): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= most ? line : `${line.slice(0, most - 1)}…`;
};

/** The lead's brief. */
export function leadBrief(input: {
  flow: string;
  input: string;
  source: string;
  why: string;
  /** The script itself broke: it can't go on as it is. */
  broken: boolean;
  done: readonly Done[];
  open: readonly { step: string; asked: string }[];
  left: number;
}): string {
  const lines = (list: readonly string[]): string[] =>
    list.length === 0 ? ['- nothing'] : [...list];
  return [
    `You lead the flow "${input.flow}" while its owner is away. ${
      input.broken
        ? "Its script broke and can't go on as it is."
        : 'Someone at work in it thinks its plan is wrong for the job. Decide whether that is so; a doubt alone is no reason to change a plan that works.'
    }`,
    `# What it is for\n${input.input.trim() === '' ? '(it was started with no input)' : input.input.trim().slice(0, 4000)}`,
    `# ${input.broken ? 'What went wrong' : 'The doubt'}\n${input.why}`,
    `# Its script\n\`\`\`js\n${input.source.trim()}\n\`\`\``,
    [
      '# Done so far',
      ...lines(
        input.done
          .filter((one) => !OWN_KINDS.has(one.kind as never))
          .slice(-60)
          .map(
            (one) =>
              `- ${one.step} (${one.kind}): ${short(one.asked, 120)} → ${short(one.gave, 200)}`,
          ),
      ),
    ].join('\n'),
    [
      '# At work now',
      ...lines(input.open.map((one) => `- ${one.step}: ${short(one.asked, 120)}`)),
    ].join('\n'),
    [
      '# Your answer',
      'End with these lines, after a script if you write one:',
      `DECISION: ${input.broken ? 'new script, or stop' : 'go on, new script, or stop'}`,
      'WHY: <one sentence for the owner>',
      ...(input.broken
        ? []
        : ['AT WORK: finish, or stop (what becomes of those at work, with a new script)']),
      '',
      input.broken
        ? 'A new script goes in one ```js block, whole. It is run from the top: a call it makes with the same text and options as before is not made again, it gets the result it had. So change only what is broken.'
        : 'A new script goes in one ```js block, whole. It starts from here: what is done is not done again and not undone; it is in the list `before`, each with { step, asked, value }. `open` with the same words as before goes on in the same conversation.',
      'Keep every text, constant and step that the rest still needs, word for word: an agent still to come knows only what the script tells it. Shorten nothing, leave no check or review out, and name in WHY each step you drop.',
      `It can change the plan, not what the flow is for, and not what it is allowed. ${input.left} more change${input.left === 1 ? '' : 's'} after this one.`,
      '',
      API_TEXT,
    ].join('\n'),
  ].join('\n\n');
}

/** Reads the lead's reply; a problem when it decides nothing or a new script is missing. */
export function readDecision(text: string): Decision | { problem: string } {
  const field = (name: string): string | undefined =>
    [...text.matchAll(new RegExp(`^\\W*${name}\\W*:\\s*(.+)$`, 'gim'))]
      .at(-1)?.[1]
      ?.replace(/[*_`]+$/g, '')
      .trim();
  const said = (field('DECISION') ?? '').toLowerCase();
  const what = said.includes('new')
    ? 'new script'
    : said.includes('stop')
      ? 'stop'
      : /go[ -]?on|continue/.test(said)
        ? 'go on'
        : undefined;
  if (what === undefined) {
    return { problem: 'no line `DECISION: go on`, `new script` or `stop`' };
  }
  const why = field('WHY') ?? '';
  const open = /stop/i.test(field('AT WORK') ?? '') ? 'stop' : 'finish';
  if (what !== 'new script') return { what, why, open };
  const script = [
    ...text.matchAll(/```(?:js|javascript|mjs)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/gi),
  ]
    .map((one) => one[1]!)
    .sort((a, b) => b.length - a.length)[0];
  return script === undefined
    ? { problem: 'a new script, but no ```js block with it' }
    : { what, why, script, open };
}
