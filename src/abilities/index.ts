// The abilities' short index (FR-04.02, ADR-0008 point 1, P08 point 0.3): one line per ability the
// run can see (the built-in ones, yours and the project's), its name and its manifest's
// description, the agent's own marked, with the path of its full text. It's built from what the
// parts loader sees each time a start-up context is built, so it's never stale and needs no stored
// file; no ability's full text goes into the context. The cheap-work rule (FR-13.01, DESIGN A7; P10
// point 0.15) heads it: a few lines of text given to whoever gives out work, not a rule the harness
// applies, naming `stats` as where the numbers are.
import path from 'node:path';
import type { Resolution } from '../mods/loader.js';
import { ABILITY_TEXT } from '../mods/manifest.js';
import { COMMAND } from '../name.js';
import { resolveNeeds } from './needs.js';

/** The line every index starts with. */
export const INDEX_RULE = "Read an ability's full text only when you're about to use it.";

/** That a flow can be written on the spot (P74): what there is, not when to use it. */
export const FLOWS_LINE = `When the steps, or how many agents, come out of the work itself: a flow written as a script, also one you write on the spot (\`${COMMAND} guide\`, "A flow written as a script"). One agent, several, or none is yours to judge from the job.`;

/** What more agents cost and give (P70 point 4, P74): facts, here and in `guide`; the shape is the doer's to judge. */
export const SHAPE_FACTS =
  'How many agents a job takes, and how they work together, is yours to judge from the job. Each one more reads the project anew; parts that need the same files wait for each other; a second look finds what the first one missed.';

/**
 * The cheap-work rule (FR-13.01, DESIGN A7): how to give out work, at the head of the index so it
 * reaches every start-up context and the main session's. Text, not code: the harness applies only
 * the parts DESIGN A7 makes rules (moving up is shown, `low` work waits for spare quota).
 */
export const CHEAP_WORK_RULE: readonly string[] = [
  'Giving out work:',
  `- ${SHAPE_FACTS}`,
  '- Give each piece of work to the cheapest lane that can do it well, at the lowest effort that does it well. A large volume of work with a detailed brief goes to cheap lanes, several in parallel, at low effort; an unclear task, design choices or a tricky problem goes to a strong lane or a higher effort.',
  '- A higher effort on the same lane is often cheaper than a stronger lane: try it first.',
  '- Write briefs detailed enough for a cheap lane.',
  '- A task that failed twice on one lane moves up, to a higher effort or a stronger lane, as its assigner chooses; nothing raises it by itself.',
  '- `low` work runs only on lanes whose pool has spare quota.',
  `- \`${COMMAND} stats\` shows how each lane, effort and kind of task has done and the lowest effort that kept passing; \`${COMMAND} stats --tokens\` shows the tokens used.`,
];

/** One ability as the index shows it. */
export interface IndexEntry {
  name: string;
  description: string;
  /** Its `ability.md`. */
  text: string;
  /** Turned on for this agent: given to it, or needed by one that is. */
  own: boolean;
}

/** The index's entries, by name: `own` and the abilities they need are marked. */
export function indexEntries(
  abilities: ReadonlyMap<string, Resolution>,
  own: readonly string[] = [],
): IndexEntry[] {
  const resolved = resolveNeeds(abilities, own);
  const mine = new Set('needs' in resolved ? resolved.needs.abilities : own);
  return [...abilities.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, resolution]) => ({
      name,
      description: resolution.part.manifest.description,
      text: path.join(resolution.part.dir, ABILITY_TEXT),
      own: mine.has(name),
    }));
}

/**
 * The index as a start-up context's section (Markdown), the cheap-work rule first; empty when there
 * are no abilities. An agent that can't give out work (`givesOut` false) gets no rule for it. The
 * folders that hold the abilities are named once each, not on every line.
 */
export function indexText(entries: readonly IndexEntry[], givesOut = true): string {
  if (entries.length === 0) return '';
  const folders = new Map<string, string[]>();
  for (const entry of entries) {
    const own = path.dirname(entry.text);
    // Every ability is `<name>/ability.md`; one that isn't keeps its whole path.
    const usual = path.basename(own) === entry.name;
    const folder = usual ? path.dirname(own) : '';
    const line = `- ${entry.name}${entry.own ? ' (given to you)' : ''}: ${entry.description}${usual ? '' : ` (full text: ${entry.text})`}`;
    folders.set(folder, [...(folders.get(folder) ?? []), line]);
  }
  return [
    '## Abilities',
    '',
    ...(givesOut ? [...CHEAP_WORK_RULE, ''] : []),
    `Every ability you can be given, one line each; those marked "given to you" are on for you. ${INDEX_RULE} It is in \`<name>/${ABILITY_TEXT}\` under the folder its line is listed under.`,
    ...[...folders].flatMap(([folder, lines]) => [
      '',
      ...(folder === '' ? [] : [`In ${folder}:`]),
      ...lines,
    ]),
  ].join('\n');
}
