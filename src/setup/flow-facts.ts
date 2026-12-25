// A flow and its steps in the words of the Setup screen (P56), from the same explanation of the
// file as `flow explain`. Pure: it reads only the parsed flow and the names it is given.
import type { Known } from '../flows/check.js';
import { explainFlow, inlineValue, type ExplainedStep } from '../flows/explain.js';
import type { ParsedFlow } from '../flows/parse.js';
import { LOOP_MAX } from '../flows/schema.js';
import { formOf, headerOf } from '../flows/script/header.js';
import { resolveLane } from '../lanes/resolve.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import { flowSchedule } from '../flows/when.js';
import { scheduleWords } from './starts.js';
import type { ItemId, Piece, SetupStep, SetupWay } from '../ui/setup/types.js';
import { modelWords } from './words.js';

/** What is needed besides the file: the names there are, and each agent's own model in words. */
export interface FlowNames {
  known: Known;
  lanes: LanesFile;
  /** By agent or job. */
  models: ReadonlyMap<string, string>;
}

const times = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const minutesText = (after: string): string => {
  const [, n = '', unit = ''] = /^(\d+)\s*([a-z]+)$/.exec(after.trim()) ?? [];
  const word = { s: 'second', m: 'minute', h: 'hour', d: 'day' }[unit];
  return word === undefined ? after : `${n} ${word}${n === '1' ? '' : 's'}`;
};

/** The model a step names as its actor or in `lane`; as written when there is no such model. */
export function stepModel(text: string, lanes: LanesFile): string | undefined {
  try {
    const full = resolveLane(lanes.lanes, text);
    return lanes.lanes[full] === undefined ? undefined : full;
  } catch {
    return undefined;
  }
}

/** The id of the agent or job a name stands for. */
export function actorId(name: string, known: Known): ItemId | undefined {
  if (known.persons.includes(name)) return `agent:${name}`;
  if (known.processes.includes(name)) return `job:${name}`;
  return undefined;
}

const MAY_USE: ReadonlyMap<string, string> = new Map([
  ['none', 'no tools'],
  ['read', 'tools to read files, changing nothing'],
  ['edit', 'tools to read and edit files, no commands'],
  ['shell', 'tools to read and edit files, and to run commands'],
  ['full', 'every tool it has'],
]);

/** A step before its fallback is known, with the model its own line names. */
export type FlowStep = Omit<SetupStep, 'models'> & { model?: string };

/** Who does a step: short for the flow's line, and with the model for its own page. */
function whoOf(step: ExplainedStep, names: FlowNames): Pick<FlowStep, 'who' | 'whoLong' | 'model'> {
  const { actor } = step;
  const at = step.effort === undefined ? [] : [{ t: `, at ${step.effort} effort` }];
  const same = (t: string): { who: Piece; whoLong: Piece[] } => ({
    who: { t },
    whoLong: [{ t }, ...at],
  });
  if (actor.kind === 'cmd') return same('runs a command');
  if (actor.kind === 'you') return same('you decide');
  if (actor.kind === 'flow') return same(`runs the flow ${actor.text}`);
  if (actor.kind === 'pick') return same(`one of ${actor.text}`);
  if (actor.text.startsWith('session:')) return same('an open session');
  const own = step.lane === undefined ? undefined : stepModel(step.lane, names.lanes);
  const lane = step.lane === undefined ? undefined : own ? modelWords(own, names.lanes) : step.lane;
  const to = actorId(actor.text, names.known);
  if (to === undefined) {
    const full = stepModel(actor.text, names.lanes);
    return full
      ? { ...same(modelWords(full, names.lanes)), model: full }
      : same(`${actor.text} (not found)`);
  }
  const model = lane ?? names.models.get(actor.text);
  return {
    who: { t: actor.text, to },
    whoLong: [{ t: actor.text, to }, ...(model ? [{ t: `, on ${model}` }] : []), ...at],
    ...(own === undefined ? {} : { model: own }),
  };
}

/** The steps of a flow, as its page and theirs show them. */
export function flowSteps(parsed: ParsedFlow, names: FlowNames): FlowStep[] {
  const explained = explainFlow(parsed);
  const ids = explained.steps.map((step) => step.id);
  const named = (at: number): string => `step ${at + 1}, ${ids[at]}`;
  return explained.steps.map((step, index): FlowStep => {
    const raw = parsed.steps[index]!.raw;
    const max = step.loop?.max.value ?? LOOP_MAX;
    /** Where something goes when it stops going its normal way. */
    const target = (to: string, short: boolean): { text: string; step?: number } => {
      if (to === 'end') return { text: 'ends' };
      if (to === 'escalate') return { text: 'asks you' };
      if (to === 'another') return { text: 'tries another model' };
      const at = ids.indexOf(to);
      if (at < 0) return { text: `answers ${to}` };
      return { text: short ? `to ${at + 1}` : named(at), step: at };
    };
    // Answers that go the same way are said together.
    const ways = new Map<string, string[]>();
    for (const route of step.routes) {
      ways.set(route.to, [...(ways.get(route.to) ?? []), ...(route.answer ? [route.answer] : [])]);
    }
    const back = (to: string): boolean => ids.includes(to) && ids.indexOf(to) <= index;
    const on = ids[index + 1] ?? 'end';
    const after = step.loop?.then.value ?? 'escalate';
    const then = [...ways].map(([to, answers]): SetupWay => {
      const { text, step: at } = target(to, false);
      const again = back(to)
        ? `${to === step.id ? 'does it again' : `back to ${text}`}, ${times(max)}, then ${target(after, false).text}`
        : text;
      return {
        // With one way only, the answer says nothing.
        when: ways.size === 1 || step.parallel ? '' : answers.join(' or ') || 'else',
        text: again,
        ...(at === undefined ? {} : { step: at }),
      };
    });
    const shortWays = [...ways]
      .filter(([to]) => to !== on)
      .map(([to, answers]) => {
        const { text } = target(to, true);
        const where = !back(to)
          ? ids.includes(to)
            ? `goes ${text}`
            : text
          : to === step.id
            ? `again, ${times(max)}`
            : `back ${text}, ${times(max)}`;
        const said = answers.join(', ') || (ways.size > 1 ? 'else' : '');
        return said === '' ? where : `${said} → ${where}`;
      });
    const tries = (retries: number, end: string): string => {
      const { text } = target(end, false);
      return retries === 0
        ? text
        : `tries ${retries === 1 ? 'once' : `${retries} times`} more, then ${text}`;
    };
    const trouble: SetupStep['trouble'] = [];
    if (step.timeout?.after !== undefined) {
      trouble.push({
        label: `If it takes over ${minutesText(step.timeout.after)}`,
        value: tries(step.timeout.retries ?? 0, step.timeout.then ?? 'escalate'),
      });
    }
    if (step.actor.kind !== 'you') {
      trouble.push({
        label: 'If it breaks',
        value: tries(step.on_error.retries.value, step.on_error.then.value),
      });
    }
    const model = step.actor.kind === 'who' || step.actor.kind === 'pick';
    const level = step.tools.value;
    // Branches that start together, written as one way.
    const forks = step.routes.map((route) => target(route.to, true).text.replace(/^to /, ''));
    return {
      id: step.id,
      ...whoOf(step, names),
      ways: step.parallel ? `goes to ${forks.join(' and ')} at once` : shortWays.join('; '),
      does:
        step.actor.kind === 'cmd'
          ? step.actor.text
          : typeof raw['does'] === 'string'
            ? raw['does'].trim()
            : '',
      doesLabel:
        step.actor.kind === 'cmd' ? 'Runs' : step.actor.kind === 'you' ? 'Asks you' : 'Does',
      gets: step.gets,
      gives: step.gives,
      mayUse: !model || step.tools.default ? '' : (MAY_USE.get(level) ?? `only ${level}`),
      then,
      trouble,
    };
  });
}

/** What a flow starts from when a start gives nothing. */
export const inputText = (parsed: ParsedFlow): string => {
  const input = parsed.flow['input'];
  if (input === undefined) return '';
  return typeof input === 'string' ? input.trim() : inlineValue(input);
};

/** How a flow is started. */
export function flowStarts(parsed: ParsedFlow): string {
  const one = flowSchedule(parsed.flow['when']);
  return one === undefined ? 'started by hand' : `starts ${scheduleWords(one.schedule).long}`;
}

/** A flow written as a script, for what only reads its head: when it starts, and its input (P74). */
export function scriptAsFlow(source: string, origin: string): ParsedFlow {
  const { header } = headerOf(source);
  return {
    origin,
    flow: {
      ...(header.starts === undefined ? {} : { when: header.starts }),
      ...(header.input === undefined ? {} : { input: header.input }),
    },
    steps: [],
    lineOf: () => undefined,
  };
}

/** What a flow's file says it does: its `for` line when a script has one, else its first comment line. */
export const flowAbout = (source: string): string => {
  if (formOf(source) === 'script') {
    const { header } = headerOf(source);
    const said = header.for ?? /^\s*\/\/\s*(.+)$/m.exec(source)?.[1]?.trim() ?? '';
    return `${said}${said === '' || /[.!?]$/.test(said) ? '' : '.'} A script: its steps are decided while it runs.`.trim();
  }
  const first = source.replace(/^\ufeff/, '').split(/\r?\n/, 1)[0] ?? '';
  return first.startsWith('#') ? first.replace(/^#+\s*/, '').trim() : '';
};
