// The words of the Setup screen (P56; DESIGN A10 "Setup"): models, limits, dates, problems and the
// first sentence of a description, in plain English. Nothing here writes, and only the adapters'
// names are read.
import { nameOf, shippedFacts, shortName, toolFacts } from '../adapters/facts.js';
import type { AgentProblem } from '../agents/load.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { LimitValue } from '../limits/keys.js';

/**
 * The tool a vendor makes itself: the one whose adapter runs only that vendor's models, a shipped
 * one first, else the first by name; undefined for another vendor.
 */
export function ownTool(vendor: string): string | undefined {
  const shipped = new Set(shippedFacts().map((one) => one.tool));
  return toolFacts()
    .filter((one) => one.runsModels === vendor)
    .map((one) => one.tool)
    .sort((a, b) => Number(shipped.has(b)) - Number(shipped.has(a)) || a.localeCompare(b))[0];
}

/** A tool as people call it. */
export const toolName = (tool: string): string => shortName(tool) ?? cap(tool);

const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The model's own name from a `<tool>/<model>` name, without the tool it runs through. */
export function bareName(model: string): string {
  const id = model.slice(model.lastIndexOf('/') + 1);
  const family = /(opus|sonnet|haiku|fable)/i.exec(id)?.[1];
  if (family) {
    // `claude-haiku-4-5-20251001` is version 4.5: the eight digits are a date.
    const version = id.split('-').filter((part) => /^\d+(\.\d+)?$/.test(part) && part.length < 8);
    return ['Claude', cap(family.toLowerCase()), ...(version.length ? [version.join('.')] : [])]
      .join(' ')
      .trim();
  }
  const words = id.split('-').filter((word) => word !== '' && word !== 'free');
  if (words.length === 0) return model;
  // `gpt-6-luna` is `GPT-6 Luna`: the generation sticks to the family's name.
  if (words[0]!.toLowerCase() === 'gpt' && words.length > 1) {
    return [`GPT-${words[1]}`, ...words.slice(2).map(cap)].join(' ');
  }
  return words.map(cap).join(' ');
}

/** A model's family, with no version: `Claude Haiku`, `GPT Luna`, `Gemini Hydrogen` (P91). */
export function familyName(model: string): string {
  const words = bareName(model)
    .split(' ')
    .filter((word) => !/^v?\d[\d.]*$/i.test(word))
    .map((word) => word.replace(/-v?\d[\d.]*$/i, ''));
  return words.length > 0 ? words.join(' ') : bareName(model);
}

/**
 * A model in full, as `Claude Haiku 4.5`; with `by <Tool>` when the same name is also reached
 * through another tool and this one isn't the vendor's own.
 */
export function modelWords(model: string, lanes: LanesFile): string {
  const name = bareName(model);
  const own = lanes.lanes[model];
  if (!own || ownTool(own.vendor) === own.tool) return name;
  const twice = Object.entries(lanes.lanes).some(
    ([other, entry]) => entry.tool !== own.tool && bareName(other) === name,
  );
  return twice ? `${name} by ${toolName(own.tool)}` : name;
}

/** A model in short, for the list: `Haiku`, `Gemini`, `GPT-6`. */
export function shortModel(model: string): string {
  const words = bareName(model).split(' ');
  return (words[0] === 'Claude' ? words[1] : words[0]) ?? model;
}

/** `Dec 20`, local, with the year when it isn't this one. */
export function dayText(iso: string, now = new Date()): string {
  const at = new Date(iso);
  return at.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** How often an agent ran: `never`, `1 time, on Dec 20`, `34 times, last on Dec 20`. */
export function usedWords(used: { count: number; last: string } | undefined): string {
  if (!used || used.count === 0) return 'never';
  return used.count === 1
    ? `1 time, on ${dayText(used.last)}`
    : `${used.count} times, last on ${dayText(used.last)}`;
}

/** A pattern of models (`claude-code/*`) or one model, in words. */
function allowedWords(pattern: string, lanes: LanesFile): string {
  if (!pattern.endsWith('/*')) return modelWords(pattern, lanes);
  const tool = pattern.slice(0, -2);
  return `every ${nameOf(tool)} model`;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** One limit in plain words; a key without words of its own is shown as it is. */
export function limitWords(key: string, value: LimitValue, lanes: LanesFile): string {
  const list = Array.isArray(value) ? value : [];
  switch (key) {
    case 'allowed_lanes':
      return list.length === 0
        ? 'no model at all'
        : `only ${count(list.length, 'model')}: ${list.map((one) => allowedWords(one, lanes)).join(', ')}`;
    case 'max_effort':
      return `effort at most ${String(value)}`;
    case 'can_assign':
      return list.length === 0 ? 'gives work to nobody' : `gives work only to ${list.join(', ')}`;
    case 'budget':
      return Object.entries(value as Record<string, number>)
        .map(([plan, share]) =>
          plan === '*'
            ? `at most ${share}% of each usage window`
            : `at most ${share}% of the usage window of ${plan}`,
        )
        .join(', ');
    case 'max_depth':
      return value === 0
        ? 'passes no work on'
        : `passes work on at most ${count(Number(value), 'step')} deep`;
    case 'max_parallel':
      return `at most ${count(Number(value), 'task')} at once`;
    case 'can_create_persons':
      return value ? 'may create agents' : "can't create agents";
    case 'can_create_mods':
      return value ? 'may change modifications' : "can't change modifications";
    case 'disk_budget':
      return `at most ${String(value)} of disk`;
    case 'allowed_sites':
      return list.length === 0 ? 'no websites' : `only these websites: ${list.join(', ')}`;
    case 'proposals_to':
      return `its lesson proposals go to ${String(value)}`;
    case 'allowed_vendors':
      return list.length === 0 ? 'no vendor at all' : `only these vendors: ${list.join(', ')}`;
    default:
      return `${key} = ${JSON.stringify(value)}`;
  }
}

/** A strength of model a job asks for, in words: it takes the cheapest ready one of it. */
export function tierWords(tier: string): string {
  if (tier === 'cheap') return 'the cheapest ready model';
  if (tier === 'mid') return 'the cheapest ready model of middle strength';
  if (tier === 'strong') return 'the cheapest ready strong model';
  return tier;
}

/** Words whose period doesn't end a sentence. */
const SHORTENED = /(?:^|[\s(])(?:e\.g|i\.e|vs|cf)\.$/i;

/**
 * The first sentence of a description: headings and blank lines are skipped, and the sentence may
 * run over the lines of its paragraph.
 */
export function firstSentence(text: string): string {
  const paragraph: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const bare = line.trim();
    if (bare === '' || /^#{1,6}(\s|$)/.test(bare)) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (paragraph.length > 0 && /^([-*]|\d+\.)\s/.test(bare)) break;
    paragraph.push(bare);
  }
  const whole = paragraph.join(' ');
  for (const end of whole.matchAll(/[.!?](?=\s|$)/g)) {
    const upTo = whole.slice(0, end.index + 1);
    if (SHORTENED.test(upTo)) continue;
    // `etc.` ends a sentence only when the next one doesn't go on in lower case.
    if (/\betc\.$/.test(upTo) && /^\s+[a-z]/.test(whole.slice(upTo.length))) continue;
    return upTo;
  }
  return whole;
}

/**
 * What a job is for: the first sentence of its steps, and the next one too when the first is only a
 * word or two (`Read-only.`).
 */
export function jobAbout(steps: string): string {
  const first = firstSentence(steps);
  if (first === '' || first.split(' ').length > 2) return first;
  const at = steps.indexOf(first);
  const next = at < 0 ? '' : firstSentence(steps.slice(at + first.length));
  return `${first} ${next}`.trim();
}

/** Why a flow can't run, from the check's finding; who or what doesn't exist in plain words. */
export function flowProblemWords(finding: { what: string }): string {
  const missing = /^`(.+)` is no known person, process or lane$/.exec(finding.what)?.[1];
  if (missing === undefined) return finding.what.replace(/`/g, '');
  return missing.includes('/')
    ? `the model ${missing} doesn't exist`
    : `there's no agent or job named ${missing}`;
}

/** A problem as the screen says it, with what to tell your session. */
export function problemWords(
  name: string,
  problem: AgentProblem,
  settingsRead: boolean,
  settingsFile: string,
  lanes: LanesFile,
): { text: string; tell: string } {
  const cant = (why: string, what: string): { text: string; tell: string } => ({
    text: `It can't run: ${why}`,
    tell: `fix ${name}'s ${what}`,
  });
  const { why, key } = problem;
  const missing = /^there's no lane "(.+)" in lanes\.toml(?:;|$)/.exec(why)?.[1];
  if (missing !== undefined) {
    return key === 'fallback_lanes' || key === 'fallback'
      ? cant(`one of its other models, ${missing}, doesn't exist.`, 'model')
      : cant(`its model ${missing} doesn't exist.`, 'model');
  }
  const needed = /^ability "(.+?)" needs "(.+?)", and there's no such ability/.exec(why);
  if (needed)
    return cant(`the ability ${needed[1]} needs ${needed[2]}, which doesn't exist.`, 'abilities');
  const ability = /^there's no ability "(.+?)"/.exec(why)?.[1];
  if (ability !== undefined) return cant(`the ability ${ability} doesn't exist.`, 'abilities');
  const unusable = /^ability "(.+?)" (?:says how .*|needs .* can't turn on) \(model (.+)\)$/.exec(
    why,
  );
  if (unusable) {
    return cant(
      `its model ${modelWords(unusable[2]!, lanes)} can't use the ability ${unusable[1]}.`,
      'abilities',
    );
  }
  const project =
    /^there's no project "(.+?)"/.exec(why)?.[1] ??
    /^"(.+?)" is neither "global" nor a project/.exec(why)?.[1];
  if (project !== undefined) return cant(`the project ${project} doesn't exist.`, 'projects');
  if (!settingsRead && problem.file === settingsFile && problem.line !== undefined) {
    const at = key === undefined ? '' : `"${key}" `;
    return {
      text: `Its settings file can't be read: ${at}${why.replace(/\.$/, '')}, line ${problem.line}.`,
      tell: `fix ${name}'s settings`,
    };
  }
  if (/^a process needs its flow/.test(why)) {
    return cant('what it should do is missing.', 'steps');
  }
  if (/^a process needs a trigger/.test(why)) {
    return cant('nothing starts it, no schedule, no event and nobody who asks.', 'start');
  }
  if (/^a process needs report_to/.test(why)) {
    return cant("it doesn't say who it reports to.", 'reports');
  }
  const boss = /^"(.+?)" is neither "you" nor a current person/.exec(why)?.[1];
  if (boss !== undefined) return cant(`it reports to ${boss}, who doesn't exist.`, 'reports');
  if (/^the ledger doesn't know this /.test(why)) {
    return {
      text: "It can't run: it was never created, only its folder is there.",
      tell: `create ${name}`,
    };
  }
  return { text: `It can't run: ${why.replace(/\.$/, '')}.`, tell: `fix ${name}` };
}
