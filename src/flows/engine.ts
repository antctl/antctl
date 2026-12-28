// The flow engine (core-design sections 3 and 5, P26 point 4): given a flow's version snapshot, the
// run's entries and the answer just written, the next move. Pure: no ledger, no file system, no
// process. The ledger reads the move and writes the entry, its task and the history rows.

import type { Effort } from '../lanes/effort.js';
import type { ScriptCall } from './script/calls.js';

/** Entries a flow run may make before it holds (`flow_max_entries`). */
export const MAX_ENTRIES = 100;

/** A flow as a run holds it: parsed once, defaults applied, pinned by its hash. */
export interface FlowSnapshot {
  name: string;
  hash: string;
  steps: SnapStep[];
  /** Back-edge entries a pass may make when a step has no `loop`. */
  loopMax: number;
  maxEntries: number;
}

/** One step with every default applied. */
export interface SnapStep {
  id: string;
  /** Position in the file, from 0. */
  index: number;
  actor:
    | { kind: 'you' }
    | { kind: 'person' | 'process' | 'lane'; name: string }
    | { kind: 'cmd'; command: string }
    | { kind: 'session'; id: string }
    /** What the harness does itself for a script: another flow's run, joining copies, or a wait. */
    | { kind: 'harness'; what: 'flow' | 'merge' | 'wait' };
  does?: string;
  gets: string[];
  gives: string[];
  tools?: string;
  base?: string;
  lane?: string;
  /** The effort the step names (P69); its actor's own or the settings' when none. */
  effort?: Effort;
  /** Its `fallback`: what takes over from its model; the nearer saying when none. */
  fallback?: string | string[];
  /** Its `paid_use`: whether it may go on for money; the nearer saying when none. */
  paidUse?: boolean;
  /** Its tool's own reviewer looks at the change (`review = "built-in"`). */
  review?: 'built-in';
  /** Its `own_setup`: how much of the owner's setup it gets; the nearer saying when none. */
  ownSetup?: string | string[];
  cwd?: string;
  /** Defaults applied: `["done"]`, `["pass","fail"]` for a cmd step. */
  answers: string[];
  /**
   * Answer to target (a step id, `end` or `escalate`). Every answer the step lists has one: an
   * unmapped answer falls through to the following step, then `end` (the P24 rule). The reserved
   * answers `blocked` and `needs-decision` are here only when the file maps them.
   */
  next: Record<string, string>;
  loop?: { max: number; then: string };
  timeout?: { after: string; afterMs: number; then: string };
  onError: { retries: number; then: string };
  /** A cmd step's exit code (or `other`) to answer; empty for any other step. */
  exit: Record<string, string>;
  idempotent: boolean;
  /** A loop back resumes the step's earlier session (P27 point 5); default false. */
  resume: boolean;
  /** A script's step: the call it was made for (P74). */
  call?: ScriptCall;
}

/** An entry of a flow run, as the ledger holds it. */
export interface EntryView {
  id: string;
  step: string;
  /** The step's pass: it begins each time the step is entered through a forward edge. */
  pass: number;
  /** This entry's number among the step's entries in the run, from 1. */
  n: number;
  /** The entry it came from; `''` for the first. */
  fromEntry: string;
  via: string;
  answer?: string;
  source?: AnswerSource;
  /** Errors this entry's step has had so far, before the one being handled. */
  errors: number;
}

export type AnswerSource = 'report' | 'exit' | 'timeout' | 'reserved' | 'error' | 'move';

export type Move =
  | { kind: 'enter'; step: string; pass: number; via: string; backEdge: boolean }
  | { kind: 'retry' } // on_error: a new run of the same entry's step
  | { kind: 'end' }
  | { kind: 'hold'; why: string }; // escalate, loop-max, max-entries, step-missing, blocked

const hold = (why: string): Move => ({ kind: 'hold', why });

function stepOf(flow: FlowSnapshot, id: string): SnapStep | undefined {
  return flow.steps.find((step) => step.id === id);
}

/** The step after this one, or `end`. */
function following(flow: FlowSnapshot, step: SnapStep): string {
  return flow.steps[step.index + 1]?.id ?? 'end';
}

/** True when `entry` reached its step through a back edge. */
function enteredBack(
  entry: EntryView,
  byId: ReadonlyMap<string, EntryView>,
  flow: FlowSnapshot,
): boolean {
  // An `on_error` retry enters the same step again, and is no loop.
  if (entry.via === 'retry') return false;
  const own = stepOf(flow, entry.step);
  const source = byId.get(entry.fromEntry);
  const before = source === undefined ? undefined : stepOf(flow, source.step);
  return own !== undefined && before !== undefined && own.index <= before.index;
}

/**
 * Enters `target` from `from` (none for the first step): `end` and `escalate` are not steps; a
 * missing step holds; a forward entry begins a new pass; a back-edge entry counts toward the
 * from-step's `loop.max` in the target's pass, and at the max `loop.then` applies.
 */
function enter(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  from: SnapStep | undefined,
  target: string,
  via: string,
  applyLoop: boolean,
): Move {
  if (target === 'end') return { kind: 'end' };
  if (target === 'escalate') return hold('escalate');
  const step = stepOf(flow, target);
  if (step === undefined) return hold('step-missing');
  const own = entries.filter((entry) => entry.step === step.id);
  const latest = own.reduce((top, entry) => Math.max(top, entry.pass), 0);
  const backEdge = from !== undefined && step.index <= from.index;
  let pass = latest + 1;
  if (backEdge) {
    pass = latest === 0 ? 1 : latest;
    if (applyLoop) {
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const used = own.filter(
        (entry) => entry.pass === pass && enteredBack(entry, byId, flow),
      ).length;
      const max = from.loop?.max ?? flow.loopMax;
      if (used >= max) {
        const then = from.loop?.then ?? 'escalate';
        if (then === 'escalate') return hold('loop-max');
        if (stepOf(flow, then) !== undefined || then === 'end') {
          return enter(flow, entries, from, then, via, false);
        }
        const mapped = from.answers.includes(then)
          ? (from.next[then] ?? following(flow, from))
          : then;
        return enter(flow, entries, from, mapped, via, false);
      }
    }
  }
  if (entries.length >= flow.maxEntries) return hold('max-entries');
  return { kind: 'enter', step: step.id, pass, via, backEdge };
}

/** The first move of a run: the first step, pass 1. */
export function firstMove(flow: FlowSnapshot): Move {
  const first = flow.steps[0];
  if (first === undefined) return hold('step-missing');
  if (flow.maxEntries < 1) return hold('max-entries');
  return { kind: 'enter', step: first.id, pass: 1, via: 'start', backEdge: false };
}

/** Where `answer` goes from `step`: its mapped target, else the following step. */
function route(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  step: SnapStep,
  answer: string,
  applyLoop: boolean,
): Move {
  const target = step.next[answer] ?? following(flow, step);
  return enter(flow, entries, step, target, answer, applyLoop);
}

/**
 * The move after an entry's answer. Never called with `needs-decision`, which is not a move (the
 * caller waits for the decision); if it is, it holds with that why. `blocked` goes to `next.blocked`
 * when the file maps it, else holds. A cmd exit that maps to `error` (not one of the step's answers)
 * is an error of the step.
 */
export function nextMove(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  from: EntryView,
  answer: string,
  source: AnswerSource,
): Move {
  const step = stepOf(flow, from.step);
  if (step === undefined) return hold('step-missing');
  if (answer === 'needs-decision') return hold('needs-decision');
  if (answer === 'blocked') {
    const target = step.next['blocked'];
    return target === undefined
      ? hold('blocked')
      : enter(flow, entries, step, target, answer, true);
  }
  if (source === 'exit' && answer === 'error' && !step.answers.includes('error')) {
    return errorMove(flow, entries, from, 'the command exited with an error code');
  }
  return route(flow, entries, step, answer, true);
}

/** A `then` (of `timeout` or `on_error`): `another`, `escalate`, `end`, a step, or one of the step's answers. */
function thenMove(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  step: SnapStep,
  then: string,
  why: string,
): Move {
  if (then === 'another') return { kind: 'retry' };
  if (then === 'escalate') return hold(why);
  if (then === 'end') return { kind: 'end' };
  if (stepOf(flow, then) !== undefined) return enter(flow, entries, step, then, then, true);
  if (step.answers.includes(then)) return route(flow, entries, step, then, true);
  return hold('step-missing');
}

/**
 * The move after an error of the entry's step. `from.errors` counts the errors before this one: with
 * retries left it is a `retry`; then `onError.then` applies (an answer, a step, `end`, `another` =
 * retry, `escalate` = hold with `why`). Only errors count.
 */
export function errorMove(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  from: EntryView,
  why: string,
): Move {
  const step = stepOf(flow, from.step);
  if (step === undefined) return hold('step-missing');
  if (from.errors < step.onError.retries) return { kind: 'retry' };
  return thenMove(flow, entries, step, step.onError.then, why);
}

/** The move after a step's `timeout`: its `then`, or a hold when the step has none. */
export function timeoutMove(
  flow: FlowSnapshot,
  entries: readonly EntryView[],
  from: EntryView,
): Move {
  const step = stepOf(flow, from.step);
  if (step === undefined) return hold('step-missing');
  return thenMove(flow, entries, step, step.timeout?.then ?? 'escalate', 'timeout');
}
