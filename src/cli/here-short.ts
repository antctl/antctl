// What `antctl here` prints (FR-12.22, FR-14.02): a session pays for every line it reads, so this
// is short. The sessions with their open questions, what runs now, a count of the finished work,
// what changed since the last look, the ready models in one line per plan, and where the rest is
// (`here --full`, `guide`, `--help all`). Every list says how many it left out.
import { NOTHING_NEW, sinceLines, type Since } from '../desk/since.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import type { Visible } from '../ledger/visible.js';
import { FLOWS_LINE } from '../abilities/index.js';
import { partLine, type FlowPart } from '../flows/script/parts.js';
import { COMMAND } from '../name.js';
import type { TreeData, TreeNode } from '../tree/build.js';
import { familyName } from '../setup/words.js';
import { shortId } from './ids.js';

/** At most this many lines of one list; what needs you gets twice as many. */
const SHOWN = 5;
/** At most this many characters of a title. */
const TITLE = 70;

function clip(text: string, max = TITLE): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function capped(lines: readonly string[], max: number, where: string): string[] {
  if (lines.length <= max) return [...lines];
  return [...lines.slice(0, max), `- and ${lines.length - max} more (\`${where}\`)`];
}

/** An agent as a line: who, its id, what it does and on which model. */
function workLine(node: TreeNode): string {
  const why = node.why ? `; ${node.why}` : '';
  return `- ${node.agent} ${shortId(node.id)}: ${clip(node.title)} (${node.model || node.kind}, ${node.state}${why})`;
}

/** What runs or waits here now, then how much ended, as a count. */
export function workLines(data: TreeData): string[] {
  const ended = data.nodes.filter((node) => node.ended !== null);
  const open = data.nodes.filter((node) => node.ended === null);
  const out: string[] = [];
  if (open.length === 0) out.push('nothing runs here now');
  else {
    out.push(`running or waiting here (${open.length}):`);
    out.push(...capped(open.map(workLine), SHOWN * 2, `${COMMAND} tree`));
  }
  const decide = data.toDecide.map((one) => `- ${clip(one.text, 110)}`);
  if (decide.length > 0) {
    out.push(`to decide (${decide.length}):`, ...capped(decide, SHOWN, `${COMMAND} inbox`));
  }
  if (ended.length > 0) {
    out.push(
      `${ended.length} earlier job${ended.length === 1 ? '' : 's'} here ended (\`${COMMAND} tree\` lists them)`,
    );
  }
  return out;
}

/** "Since you last looked", each part cut to its latest few; empty lines left out. */
export function shortSince(since: Since, visible: Visible): string[] {
  const latest = (lines: string[]): string[] =>
    lines.length <= SHOWN
      ? lines
      : [`- ${lines.length - SHOWN} earlier (\`${COMMAND} status\`)`, ...lines.slice(-SHOWN)];
  const lines = sinceLines(
    {
      ...since,
      // Said in the first line already.
      daemonOff: false,
      needsYou: capped(since.needsYou, SHOWN * 2, `${COMMAND} inbox`),
      failed: latest(since.failed),
      finished: latest(since.finished),
      notes: since.notes.length <= 3 ? since.notes : capped(since.notes, 3, `${COMMAND} inbox`),
    },
    visible,
  ).filter((line) => line !== '');
  return lines.length === 1 && lines[0] === NOTHING_NEW
    ? ['since you last looked: nothing new']
    : [since.last ? 'since you last looked:' : 'so far (your first look):', ...lines];
}

const kindOf = (name: string, tool: string): string => `${tool} ${familyName(name)}`;

/** The ready models, one line per plan; a plan that is used up says so. */
export async function modelLines(ledger: Ledger, home: string): Promise<string[]> {
  const { file } = await readLanes(home);
  const states = await ledger.laneStates();
  const pools = await ledger.poolStates();
  const byPool = new Map<string, string[]>();
  // The ones that may get work by themselves first, so a long list never hides them.
  const order = ['cheap', 'mid', 'strong', 'unconfirmed'];
  const lanes = Object.entries(file.lanes).sort(
    ([, a], [, b]) => order.indexOf(a.tier) - order.indexOf(b.tier),
  );
  const usable = lanes.filter(([name]) =>
    ['ready', 'out-of-quota'].includes(states.get(name)?.state ?? ''),
  );
  // A name with no version stands for its newest: the ones with a version say nothing more.
  const plain = new Set(
    usable.filter(([name]) => !/\d/.test(name)).map(([name, lane]) => kindOf(name, lane.tool)),
  );
  for (const [name, lane] of usable) {
    if (/\d/.test(name) && plain.has(kindOf(name, lane.tool))) continue;
    const tier = lane.tier === 'unconfirmed' ? 'no tier' : lane.tier;
    byPool.set(lane.pool, [...(byPool.get(lane.pool) ?? []), `${name} (${tier})`]);
  }
  if (byPool.size === 0) return [`no model is ready: \`${COMMAND} doctor\` says why`];
  const lines = [...byPool].map(([pool, names]) => {
    const out = pools.get(pool)?.state === 'out' ? ', used up for now' : '';
    const more = names.length > SHOWN * 2 ? ` and ${names.length - SHOWN * 2} more` : '';
    return `- ${pool}${out}: ${names.slice(0, SHOWN * 2).join(', ')}${more}`;
  });
  return ['ready models, by plan (`strong` ones only when the user names them):', ...lines];
}

/** The project's ready parts, one line each; none when it has none (P74). */
export function partsLines(parts: readonly FlowPart[]): string[] {
  if (parts.length === 0) return [];
  return [
    `ready ways of working in this project (whether a job needs one is yours to judge; \`${COMMAND} flow start <name> --input "…"\`):`,
    ...parts.slice(0, SHOWN * 2).map(partLine),
    ...(parts.length > SHOWN * 2
      ? [`- and ${parts.length - SHOWN * 2} more: \`${COMMAND} flow parts\``]
      : []),
    '',
  ];
}

/** What a session must know before it acts, and where the rest is. */
export function howLines(): string[] {
  return [
    `Your \`${COMMAND}\` calls are recorded as the user's. Change a limit only when the user asked for it in their own words, never to get past a refusal.`,
    `Work as you normally would; give a job to ${COMMAND} when the user asks for that or names one of its persons or another model:`,
    `  ${COMMAND} assign --bare --lane <model> --task "<what to do>" --done-when "<how to tell it's done>"   (or: ${COMMAND} assign <person> --task "…")`,
    `  ${COMMAND} wait <task>   waits for its result`,
    FLOWS_LINE,
    `More: \`${COMMAND} guide\` (persons, flows and fleets from a request), \`${COMMAND} --help all\` (every command), \`${COMMAND} here --full\` (the whole tree, abilities, examples, persons).`,
  ];
}
