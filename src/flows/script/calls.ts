// What a flow script asks for (P74): one call is one step of the flow run, with its entry and its
// task like any other step's. A call is known by what it asks (its text and options) and which time
// it is asked, so a replay of the script finds what is finished and asks for nothing twice. Pure.
import type { SnapStep } from '../engine.js';
import type { Effort } from '../../lanes/effort.js';
import type { Shape } from './shape.js';
import { readSpan } from '../../units.js';

/** The options each call takes; another one is a mistake worth saying, before a run and in one. */
export const OPTIONS: Record<string, readonly string[]> = {
  agent: [
    'who',
    'tools',
    'gives',
    'effort',
    'fallback',
    'own_setup',
    'label',
    'shared',
    'copy',
    'in',
    'changes',
    'review',
  ],
  open: [
    'tools',
    'gives',
    'effort',
    'fallback',
    'own_setup',
    'label',
    'shared',
    'copy',
    'in',
    'does',
  ],
  cmd: ['label', 'shared', 'in'],
  ask: ['answers', 'after', 'then', 'label'],
  wait: ['label'],
  part: ['label', 'shared', 'in'],
  merge: ['label'],
};

/** `lead` and `check` are the harness's own calls: a script never makes them. */
export const CALL_KINDS = [
  'agent',
  'say',
  'cmd',
  'ask',
  'wait',
  'part',
  'flow',
  'merge',
  'lead',
  'check',
] as const;
export type CallKind = (typeof CALL_KINDS)[number];

/** The calls the harness adds itself; the script is not given their results. */
export const OWN_KINDS: ReadonlySet<CallKind> = new Set(['lead', 'check']);

/** One call as the worker gives it and the ledger keeps it (the entry's `call`). */
export interface ScriptCall {
  /** What it is known by: `<hash>:<which time>`. */
  id: string;
  kind: CallKind;
  /** Its step's name before the number that makes it one of its own. */
  label: string;
  /** What it asks: an agent's job, a command, a question, a part's name, how long a `wait` is. */
  text: string;
  who?: string;
  tools?: string;
  effort?: string;
  fallback?: string | string[];
  own_setup?: string | string[];
  /** Its tool's own reviewer looks at what the flow changed. */
  review?: 'built-in';
  gives?: Shape;
  /** Works beside others in the folder, though it may write. */
  shared?: boolean;
  /** Works in a copy of its own. */
  copy?: boolean;
  /** Works in the copy another call made: that call's step. */
  in?: string;
  /** Gets what the flow run changed so far. */
  changes?: boolean;
  /** A `say`: the conversation it is a turn of, and what `open` told the agent. */
  talk?: string;
  /** Which turn of it, from 1. */
  turn?: number;
  does?: string;
  /** An `ask`: the answers it takes (none: any words), and what it takes when nobody answers in time. */
  answers?: string[];
  after?: string;
  then?: string;
  /** The heading it is shown under. */
  group?: string;
  /** What a part or a flow is given, by name. */
  inputs?: Record<string, string>;
  /** A part that is one step of a flow: that step, as its flow's file has it. */
  step?: Record<string, unknown>;
  /** A `merge`: the steps whose copies are joined. */
  copies?: string[];
}

/** The name of what an agent's call gives, and of what a command prints. */
export const ANSWER_OUTPUT = 'answer';
export const PRINTED_OUTPUT = 'printed';
/** Why an agent thinks the flow's plan is wrong (P74 phase 3). */
export const DOUBT_OUTPUT = 'doubt';

/** Entries a script run may make before it holds: a stop for a script that never ends. */
export const MAX_SCRIPT_ENTRIES = 1000;

/** A label as part of a step's name: letters, digits, `.`, `_` and `-`, at most 40. */
export function labelOf(text: string): string {
  const clean = text
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .slice(0, 40)
    .replace(/^[-.]+|[-.]+$/g, '');
  return clean === '' ? 'step' : clean;
}

/** The first name for `label` no step has: `build`, then `build-2`. */
export function stepName(label: string, taken: ReadonlySet<string>): string {
  if (!taken.has(label) && label !== 'end' && label !== 'escalate') return label;
  for (let n = 2; ; n++) if (!taken.has(`${label}-${n}`)) return `${label}-${n}`;
}

/** `waits until 14:20`, in this computer's time; with the date when that isn't today. */
export function waitsUntil(dueAt: string, now = new Date()): string {
  const at = new Date(dueAt);
  const two = (n: number): string => String(n).padStart(2, '0');
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `waits until ${at.toDateString() === now.toDateString() ? time : `${day} ${time}`}`;
}

/** A wait that was dropped is no result: asked again, it waits anew. */
export const isDroppedWait = (one: { call: ScriptCall; answer: string | null }): boolean =>
  one.call.kind === 'wait' && one.answer === 'dropped';

/** Who a script's `who` names, as a flow file reads it: `you` isn't one, that is `ask`. */
export function actorOfWho(who: string): SnapStep['actor'] {
  if (who.startsWith('person:')) return { kind: 'person', name: who.slice('person:'.length) };
  if (who.startsWith('process:')) return { kind: 'process', name: who.slice('process:'.length) };
  return who.includes('/') ? { kind: 'lane', name: who } : { kind: 'person', name: who };
}

/**
 * A call as the step the rest of antctl reads (the brief, the command step, `flow show`, the tree).
 * `part` is the step's own reading from its flow file, for a part.
 */
export function stepOfCall(
  call: ScriptCall,
  id: string,
  index: number,
  part?: (raw: Record<string, unknown>) => SnapStep,
): SnapStep {
  const base: SnapStep = {
    id,
    index,
    actor: { kind: 'you' },
    does: call.text,
    gets: call.changes === true ? ['changes'] : [],
    gives: [ANSWER_OUTPUT],
    answers: ['done'],
    next: {},
    // One more try, then the script gets `null`.
    onError: { retries: 1, then: 'end' },
    exit: {},
    idempotent: false,
    resume: false,
    call,
  };
  switch (call.kind) {
    case 'cmd':
    case 'check':
      return {
        ...base,
        actor: { kind: 'cmd', command: call.text },
        gives: [PRINTED_OUTPUT],
        answers: ['pass', 'fail'],
        exit: { '0': 'pass', other: 'fail' },
        onError: { retries: 0, then: 'end' },
      };
    case 'ask': {
      const afterMs = call.after === undefined ? undefined : readSpan(call.after);
      return {
        ...base,
        gives: [],
        answers: call.answers ?? [],
        ...(afterMs === undefined
          ? {}
          : { timeout: { after: call.after!, afterMs, then: call.then ?? '' } }),
      };
    }
    case 'wait':
      // Nobody does it: its time, fixed when the step is entered, answers it.
      return {
        ...base,
        actor: { kind: 'harness', what: 'wait' },
        gives: [],
        onError: { retries: 0, then: 'end' },
        timeout: { after: call.text, afterMs: readSpan(call.text)!, then: 'done' },
      };
    case 'flow':
    case 'merge':
      return {
        ...base,
        actor: { kind: 'harness', what: call.kind },
        onError: { retries: 0, then: 'end' },
      };
    case 'part': {
      const step = part?.(call.step ?? {}) ?? base;
      return { ...step, id, index, next: {}, resume: false, call, onError: base.onError };
    }
    default: {
      const actor = actorOfWho(call.who ?? '');
      const tools = call.tools ?? (actor.kind === 'lane' ? 'read' : undefined);
      return {
        ...base,
        actor,
        ...(tools === undefined ? {} : { tools }),
        ...(call.effort === undefined ? {} : { effort: call.effort as Effort }),
        ...(call.fallback === undefined ? {} : { fallback: call.fallback }),
        ...(call.own_setup === undefined ? {} : { ownSetup: call.own_setup }),
        ...(call.review === undefined ? {} : { review: call.review, gets: ['changes'] }),
        // A conversation's session stays until the flow run ends.
        resume: call.kind === 'say',
      };
    }
  }
}

/** One finished call as the ledger holds it: its answer, and what its step gave. */
export interface FinishedCall {
  call: ScriptCall;
  step: string;
  answer: string;
  source: string;
  raw: string;
  outputs: { name: string; kind: 'text' | 'file'; value: string }[];
}

/** Whether a call's step ended well: an agent's answer, not an error, a stop or `blocked`. */
const went = (one: FinishedCall): boolean =>
  one.source === 'report' || one.source === 'exit' || one.source === 'timeout';

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** What a finished call gives its script. */
export function valueOf(one: FinishedCall): unknown {
  const { call } = one;
  const given = (name: string): string | undefined =>
    one.outputs.filter((output) => output.name === name).at(-1)?.value;
  const everything = (): Record<string, unknown> =>
    Object.fromEntries(one.outputs.map((output) => [output.name, output.value]));
  switch (call.kind) {
    case 'cmd':
    case 'check': {
      const code = /^exit (-?\d+)/.exec(one.raw);
      return {
        ok: one.answer === 'pass',
        exit: code === null ? null : Number(code[1]),
        text: given(PRINTED_OUTPUT) ?? '',
      };
    }
    case 'wait':
      // Never nothing, so that `first` takes it as a time limit; one stopped before its time waited
      // for nothing, and wins no `first`.
      return one.answer === 'done' ? { waited: call.text } : null;
    case 'ask':
      if (one.source === 'timeout') return { answer: one.answer, note: null, byItself: true };
      if (!went(one)) return null;
      return { answer: given(ANSWER_OUTPUT) ?? one.answer, note: given('note') ?? null };
    case 'part':
    case 'flow':
      if (!went(one) || one.answer === 'error') return null;
      return {
        answer: one.answer,
        gave: Object.fromEntries(
          Object.entries(everything()).map(([name, value]) => [
            name,
            name === 'result' ? parsed(String(value)) : value,
          ]),
        ),
      };
    case 'merge': {
      const text = given(ANSWER_OUTPUT);
      return text === undefined ? null : parsed(text);
    }
    default: {
      if (one.answer !== 'done') return null;
      const text = given(ANSWER_OUTPUT) ?? '';
      const value = call.gives === undefined || call.gives === 'text' ? text : parsed(text);
      if (call.copy !== true && call.in === undefined) return value;
      const copy = given('copy');
      return { answer: value, copy: copy === undefined || copy === '' ? null : copy };
    }
  }
}
