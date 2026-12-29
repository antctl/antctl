// A flow's version (core-design section 5, P26 point 10): the hash of its text, and the snapshot a
// run is pinned to, with every default applied. Pure.
import { createHash } from 'node:crypto';
import { levelOfTools } from '../adapters/tool-list.js';
import { isEffort } from '../lanes/effort.js';
import type { ParsedStep } from './parse.js';
import { parseFlow } from './parse.js';
import { answersOf } from './check.js';
import { EXIT_DEFAULT, LOOP_MAX, ON_ERROR_DEFAULT } from './schema.js';
import { MAX_ENTRIES, type FlowSnapshot, type SnapStep } from './engine.js';
import { MAX_SCRIPT_ENTRIES, stepOfCall, type ScriptCall } from './script/calls.js';

export { labelOf, MAX_SCRIPT_ENTRIES, stepName } from './script/calls.js';
// How tokens are counted, for the ledger's sums of a flow run.
export { tokensText, usageTokens } from '../scorecard/tokens.js';

/** The sha256 of the file's text with line endings normalised to LF, as hex. */
export function flowVersionHash(source: string): string {
  return createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
}

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** `30s`, `15m`, `24h`, `2d`, `1w` as milliseconds; undefined for anything else. */
function durationMs(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(value.trim());
  return match === null ? undefined : Number(match[1]) * (UNIT_MS[match[2]!.toLowerCase()] ?? 0);
}

/** A step's actor: `you`, `session:<id>`, a command, `person:`/`process:` prefixed, a lane (has a `/`), else a person. */
function actorOf(raw: Table): SnapStep['actor'] {
  if (typeof raw['cmd'] === 'string') return { kind: 'cmd', command: raw['cmd'] };
  let who = raw['who'];
  if (isTable(who)) who = strings(who['pick'])[0];
  if (typeof who !== 'string') {
    return { kind: 'process', name: typeof raw['flow'] === 'string' ? raw['flow'] : '' };
  }
  if (who === 'you') return { kind: 'you' };
  if (who.startsWith('session:')) return { kind: 'session', id: who.slice('session:'.length) };
  if (who.startsWith('person:')) return { kind: 'person', name: who.slice('person:'.length) };
  if (who.startsWith('process:')) return { kind: 'process', name: who.slice('process:'.length) };
  return who.includes('/') ? { kind: 'lane', name: who } : { kind: 'person', name: who };
}

/** `answer -> target`, every listed answer mapped, unmapped ones to the following step. */
function nextOf(raw: Table, answers: string[], following: string): Record<string, string> {
  const next = raw['next'];
  const out: Record<string, string> = {};
  if (typeof next === 'string') {
    for (const answer of answers) out[answer] = next;
  } else if (Array.isArray(next)) {
    // Parallel branches are a sketch in the first engine: the first one is followed.
    for (const answer of answers) out[answer] = strings(next)[0] ?? following;
  } else if (isTable(next)) {
    for (const answer of answers) out[answer] = text(next[answer]) ?? following;
    for (const [answer, to] of Object.entries(next)) if (typeof to === 'string') out[answer] = to;
  } else {
    for (const answer of answers) out[answer] = following;
  }
  return out;
}

function stepOf(step: ParsedStep, ids: string[]): SnapStep {
  const raw = step.raw;
  const isCmd = typeof raw['cmd'] === 'string';
  const answers = answersOf(raw);
  const idempotent = raw['idempotent'] === true;
  const out: SnapStep = {
    id: step.id,
    index: step.index,
    actor: actorOf(raw),
    gets: strings(raw['gets']),
    gives: strings(raw['gives']),
    answers,
    next: nextOf(raw, answers, ids[step.index + 1] ?? 'end'),
    onError: {
      // A cmd step doesn't retry unless it may run again (core-design section 3).
      retries: isCmd && !idempotent ? 0 : ON_ERROR_DEFAULT.retries,
      then: ON_ERROR_DEFAULT.then,
    },
    exit: {},
    idempotent,
    resume: raw['resume'] === true,
  };
  const does = text(raw['does']);
  if (does !== undefined) out.does = does;
  const tools = raw['tools'];
  if (typeof tools === 'string') out.tools = tools;
  // A list no level covers stays as written, and the step's start is refused with it.
  else if (Array.isArray(tools)) out.tools = levelOfTools(tools) ?? strings(tools).join(',');
  for (const key of ['base', 'lane', 'cwd'] as const) {
    const value = text(raw[key]);
    if (value !== undefined) out[key] = value;
  }
  if (isEffort(raw['effort'])) out.effort = raw['effort'];
  if (typeof raw['paid_use'] === 'boolean') out.paidUse = raw['paid_use'];
  const ownSetup = raw['own_setup'];
  if (typeof ownSetup === 'string') out.ownSetup = ownSetup;
  else if (Array.isArray(ownSetup)) out.ownSetup = strings(ownSetup);
  const fallback = raw['fallback'];
  if (typeof fallback === 'string') out.fallback = fallback;
  else if (Array.isArray(fallback)) out.fallback = strings(fallback);
  const loop = raw['loop'];
  if (isTable(loop)) {
    out.loop = {
      max: typeof loop['max'] === 'number' ? loop['max'] : LOOP_MAX,
      then: text(loop['then']) ?? 'escalate',
    };
  }
  const timeout = raw['timeout'];
  if (isTable(timeout)) {
    const after = text(timeout['after']) ?? '24h';
    out.timeout = {
      after,
      afterMs: durationMs(after) ?? UNIT_MS['h']! * 24,
      then: text(timeout['then']) ?? 'escalate',
    };
  }
  const onError = raw['on_error'];
  if (isTable(onError)) {
    if (typeof onError['retries'] === 'number') out.onError.retries = onError['retries'];
    const then = text(onError['then']);
    if (then !== undefined) out.onError.then = then;
  }
  if (isCmd) {
    out.exit = { ...EXIT_DEFAULT };
    const exit = raw['exit'];
    if (isTable(exit)) {
      for (const [code, answer] of Object.entries(exit)) {
        if (typeof answer === 'string') out.exit[code] = answer;
      }
    }
  }
  if (raw['review'] === 'built-in' && !isCmd) {
    out.review = 'built-in';
    if (!out.gets.includes('changes')) out.gets = [...out.gets, 'changes'];
    if (out.gives.length === 0) out.gives = ['review'];
    out.tools = 'read';
  }
  return out;
}

/**
 * The snapshot of a flow file's text, defaults applied. Throws an Error with the file's first
 * problem when the text isn't valid TOML (the flow must have passed `flow check` before it runs).
 */
export function snapshotOf(source: string, name: string): FlowSnapshot {
  const parsed = parseFlow(source, name);
  if (parsed.syntax !== undefined) {
    throw new Error(`${parsed.syntax.what}: ${parsed.syntax.fix}`);
  }
  const ids = parsed.steps.map((step) => step.id);
  return {
    name,
    hash: flowVersionHash(source),
    steps: parsed.steps.map((step) => stepOf(step, ids)),
    loopMax: LOOP_MAX,
    maxEntries: MAX_ENTRIES,
  };
}

/**
 * The steps of a script's run (P74): one for each call it has made so far. The rest of antctl reads
 * a run's steps from here, whether a file lists them or a script asks for them as it goes.
 */
export function scriptSnapshot(
  name: string,
  hash: string,
  calls: readonly { step: string; call: ScriptCall }[],
): FlowSnapshot {
  return {
    name,
    hash,
    steps: calls.map((one, index) => scriptStep(one.call, one.step, index)),
    loopMax: LOOP_MAX,
    maxEntries: MAX_SCRIPT_ENTRIES,
  };
}

/** One call as a step; a part's step is read as its flow's file has it. */
export function scriptStep(call: ScriptCall, id: string, index: number): SnapStep {
  return stepOfCall(call, id, index, (raw) => stepOf({ id, index, idDefaulted: false, raw }, []));
}
