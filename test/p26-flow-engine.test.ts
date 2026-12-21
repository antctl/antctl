// P26 (and P27's resume key): the flow engine's pure moves (FR-18.20–FR-18.24, ADR-0035 points 9
// and 12). `src/flows/engine.ts` has no ledger and no file system, so every case here builds a
// snapshot from a flow file's text and walks entries by hand, the way the ledger would.
import { describe, expect, it } from 'vitest';
import {
  errorMove,
  firstMove,
  MAX_ENTRIES,
  nextMove,
  timeoutMove,
  type AnswerSource,
  type EntryView,
  type FlowSnapshot,
  type Move,
} from '../src/flows/engine.js';
import { snapshotOf } from '../src/flows/version.js';

/** A flow's snapshot from its file's text. */
const flowOf = (source: string): FlowSnapshot => snapshotOf(source, 't');

/** An entry the ledger would hold for `step`, with nothing around it. */
function entry(step: string, extra: Partial<EntryView> = {}): EntryView {
  return { id: `x-${step}`, step, pass: 1, n: 1, fromEntry: '', via: 'start', errors: 0, ...extra };
}

/**
 * A flow run kept by hand: `answer` asks the engine for the move after an entry's answer and applies
 * an `enter` the way the ledger does (a new entry in the pass the engine says, from the entry).
 */
class Run {
  entries: EntryView[] = [];
  constructor(readonly flow: FlowSnapshot) {
    const first = firstMove(flow);
    if (first.kind === 'enter') this.enter(undefined, first);
  }

  enter(from: EntryView | undefined, move: Extract<Move, { kind: 'enter' }>): EntryView {
    const n = this.entries.filter((one) => one.step === move.step).length + 1;
    const made: EntryView = {
      id: `e${this.entries.length + 1}`,
      step: move.step,
      pass: move.pass,
      n,
      fromEntry: from?.id ?? '',
      via: move.via,
      errors: 0,
    };
    this.entries.push(made);
    return made;
  }

  get last(): EntryView {
    return this.entries.at(-1)!;
  }

  /** The move after `from`'s answer; an `enter` is applied. */
  answer(answer: string, source: AnswerSource = 'report', from: EntryView = this.last): Move {
    const move = nextMove(this.flow, this.entries, from, answer, source);
    if (move.kind === 'enter') this.enter(from, move);
    return move;
  }
}

/** The plan's example (FR-18.21): plan, route, revise (back to route), confirm (a `no` goes to plan). */
const EXAMPLE = `
[[step]]
id = "plan"
who = "claude-code/haiku"

[[step]]
id = "route"
who = "claude-code/haiku"
answers = ["ok", "bad"]
next = { ok = "confirm", bad = "revise" }

[[step]]
id = "revise"
who = "claude-code/haiku"
next = "route"
loop = { max = 2, then = "end" }

[[step]]
id = "confirm"
who = "you"
answers = ["yes", "no"]
next = { yes = "end", no = "plan" }
`;

describe('the first move (FR-18.20)', () => {
  it('enters the first step in pass 1, by `start`, not as a back edge', () => {
    expect(firstMove(flowOf(EXAMPLE))).toEqual({
      kind: 'enter',
      step: 'plan',
      pass: 1,
      via: 'start',
      backEdge: false,
    });
  });

  it('holds a flow that has no step or no room for an entry', () => {
    expect(firstMove({ ...flowOf(EXAMPLE), steps: [] })).toEqual({
      kind: 'hold',
      why: 'step-missing',
    });
    expect(firstMove({ ...flowOf(EXAMPLE), maxEntries: 0 })).toEqual({
      kind: 'hold',
      why: 'max-entries',
    });
  });
});

describe('routing an answer (FR-18.20, FR-18.03)', () => {
  const FLOW = `
[[step]]
id = "a"
who = "x/y"
answers = ["yes", "no", "later"]
next = { yes = "c", no = "end" }

[[step]]
id = "b"
who = "x/y"

[[step]]
id = "c"
who = "x/y"
`;

  it('follows `next`, and an answer it does not map falls through to the following step', () => {
    const flow = flowOf(FLOW);
    expect(nextMove(flow, [], entry('a'), 'yes', 'report')).toMatchObject({
      kind: 'enter',
      step: 'c',
      via: 'yes',
    });
    expect(nextMove(flow, [], entry('a'), 'no', 'report')).toEqual({ kind: 'end' });
    // `later` is listed but unmapped: the step after `a` is `b`.
    expect(nextMove(flow, [], entry('a'), 'later', 'report')).toMatchObject({
      kind: 'enter',
      step: 'b',
    });
  });

  it('falls through from the last step to `end`', () => {
    expect(nextMove(flowOf(FLOW), [], entry('c'), 'done', 'report')).toEqual({ kind: 'end' });
  });

  it('a forward move is a new pass, never a back edge', () => {
    const run = new Run(flowOf(FLOW));
    expect(run.answer('yes')).toMatchObject({ kind: 'enter', step: 'c', pass: 1, backEdge: false });
  });

  it('`blocked` goes to `next.blocked` when mapped, and holds when not', () => {
    const mapped = flowOf(`
[[step]]
id = "a"
who = "x/y"
next = { blocked = "b" }

[[step]]
id = "b"
who = "x/y"
`);
    expect(nextMove(mapped, [], entry('a'), 'blocked', 'reserved')).toMatchObject({
      kind: 'enter',
      step: 'b',
    });
    expect(nextMove(flowOf(FLOW), [], entry('a'), 'blocked', 'reserved')).toEqual({
      kind: 'hold',
      why: 'blocked',
    });
  });

  it('`needs-decision` is not a move: it holds with that why', () => {
    expect(nextMove(flowOf(FLOW), [], entry('a'), 'needs-decision', 'reserved')).toEqual({
      kind: 'hold',
      why: 'needs-decision',
    });
  });

  it('a step the flow no longer has holds with step-missing', () => {
    expect(nextMove(flowOf(FLOW), [], entry('gone'), 'done', 'report')).toEqual({
      kind: 'hold',
      why: 'step-missing',
    });
    const dangling = flowOf(FLOW);
    dangling.steps[0]!.next['yes'] = 'nowhere';
    expect(nextMove(dangling, [], entry('a'), 'yes', 'report')).toEqual({
      kind: 'hold',
      why: 'step-missing',
    });
  });

  it('`escalate` as a target holds the flow run', () => {
    const flow = flowOf(`
[[step]]
id = "a"
who = "x/y"
next = "escalate"
`);
    expect(nextMove(flow, [], entry('a'), 'done', 'report')).toEqual({
      kind: 'hold',
      why: 'escalate',
    });
  });
});

describe("a cmd step's exit (FR-18.27, ADR-0036)", () => {
  const CMD = `
[[step]]
id = "check"
cmd = "true"
next = { pass = "end", fail = "fix" }

[[step]]
id = "fix"
who = "x/y"
`;

  it('an exit mapped to `error` is an error of the step, not a route', () => {
    const flow = flowOf(CMD);
    // retries = 0 for a cmd step that is not idempotent, so the error goes to `then` = escalate.
    expect(flow.steps[0]!.onError.retries).toBe(0);
    expect(nextMove(flow, [], entry('check'), 'error', 'exit')).toEqual({
      kind: 'hold',
      why: 'the command exited with an error code',
    });
  });

  it('an idempotent cmd step retries once on an error exit', () => {
    const flow = flowOf(CMD.replace('cmd = "true"', 'cmd = "true"\nidempotent = true'));
    expect(flow.steps[0]!.onError.retries).toBe(1);
    expect(nextMove(flow, [], entry('check'), 'error', 'exit')).toEqual({ kind: 'retry' });
  });

  it('pass and fail route by `next`', () => {
    const flow = flowOf(CMD);
    expect(nextMove(flow, [], entry('check'), 'pass', 'exit')).toEqual({ kind: 'end' });
    expect(nextMove(flow, [], entry('check'), 'fail', 'exit')).toMatchObject({
      kind: 'enter',
      step: 'fix',
    });
  });

  it('a step that lists `error` among its answers routes it by next', () => {
    const flow = flowOf(`
[[step]]
id = "check"
cmd = "true"
answers = ["pass", "error"]
next = { pass = "end", error = "fix" }

[[step]]
id = "fix"
who = "x/y"
`);
    expect(nextMove(flow, [], entry('check'), 'error', 'exit')).toMatchObject({
      kind: 'enter',
      step: 'fix',
    });
  });
});

describe('loops are counted per pass, on back edges only (FR-18.21)', () => {
  it('`route` counts only the entries that came back to it from `revise`', () => {
    const run = new Run(flowOf(EXAMPLE));
    run.answer('done'); // plan -> route
    expect(run.last).toMatchObject({ step: 'route', pass: 1 });
    run.answer('bad'); // route -> revise (forward)
    expect(run.answer('done')).toMatchObject({ step: 'route', pass: 1, backEdge: true });
    run.answer('bad');
    expect(run.answer('done')).toMatchObject({ step: 'route', pass: 1, backEdge: true });
    // route has now two entries that came back; loop.max = 2 of `revise` is used up.
    run.answer('bad');
    expect(run.answer('done')).toEqual({ kind: 'end' });
  });

  it('a back edge keeps the target in its pass; going forward again starts a fresh pass and count', () => {
    const run = new Run(flowOf(EXAMPLE));
    run.answer('done'); // plan -> route
    run.answer('bad'); // route -> revise
    run.answer('done'); // revise -> route (back), pass 1
    expect(run.entries.filter((one) => one.step === 'route').map((one) => one.pass)).toEqual([
      1, 1,
    ]);
    run.answer('ok'); // route -> confirm
    // confirm -> plan is a back edge to plan, in plan's pass 1.
    expect(run.answer('no')).toMatchObject({
      kind: 'enter',
      step: 'plan',
      pass: 1,
      backEdge: true,
    });
    // plan -> route is forward again: route starts pass 2, with a fresh count.
    expect(run.answer('done')).toMatchObject({
      kind: 'enter',
      step: 'route',
      pass: 2,
      backEdge: false,
    });
    run.answer('bad');
    run.answer('done'); // back edge 1 of pass 2
    run.answer('bad');
    run.answer('done'); // back edge 2 of pass 2
    run.answer('bad');
    expect(run.answer('done')).toEqual({ kind: 'end' });
  });

  it('the first entry of a step is no back edge and is not counted', () => {
    const run = new Run(flowOf(EXAMPLE));
    run.answer('done');
    run.answer('bad');
    expect(run.entries.filter((one) => one.step === 'revise')).toHaveLength(1);
    expect(run.last).toMatchObject({ step: 'revise', pass: 1, via: 'bad' });
  });

  it('uses the default max (loop_max = 3) when the step has no `loop`', () => {
    const run = new Run(
      flowOf(`
[[step]]
id = "work"
who = "x/y"

[[step]]
id = "test"
cmd = "true"
next = { pass = "end", fail = "work" }
`),
    );
    for (let at = 0; at < 3; at += 1) {
      run.answer('done'); // work -> test
      expect(run.answer('fail', 'exit')).toMatchObject({ kind: 'enter', step: 'work' });
    }
    run.answer('done');
    expect(run.answer('fail', 'exit')).toEqual({ kind: 'hold', why: 'loop-max' });
  });
});

describe('`loop.then` at the max (FR-18.21, FR-18.24)', () => {
  const sendBack = (loop: string, more = ''): string => `
[[step]]
id = "build"
who = "x/y"

[[step]]
id = "test"
who = "x/y"
answers = ["pass", "fail"]
next = { pass = "end", fail = "build" }
loop = ${loop}
${more}
`;

  /** Runs build, test (fail, back to build), build, test: the second fail meets the max of 1. */
  function atMax(source: string): Move {
    const run = new Run(flowOf(source));
    run.answer('done');
    expect(run.answer('fail')).toMatchObject({ kind: 'enter', step: 'build' });
    run.answer('done');
    return run.answer('fail');
  }

  it('escalate (the default) holds the run with `loop-max`', () => {
    expect(atMax(sendBack('{ max = 1, then = "escalate" }'))).toEqual({
      kind: 'hold',
      why: 'loop-max',
    });
    expect(atMax(sendBack('{ max = 1 }'))).toEqual({ kind: 'hold', why: 'loop-max' });
  });

  it('then = end ends the flow', () => {
    expect(atMax(sendBack('{ max = 1, then = "end" }'))).toEqual({ kind: 'end' });
  });

  it('then = a step enters that step', () => {
    const source = sendBack(
      '{ max = 1, then = "wrap" }',
      `[[step]]
id = "wrap"
who = "x/y"
`,
    );
    expect(atMax(source)).toMatchObject({ kind: 'enter', step: 'wrap' });
  });

  it('then = an answer of the step goes where that answer goes', () => {
    // `pass` goes to `end`.
    expect(atMax(sendBack('{ max = 1, then = "pass" }'))).toEqual({ kind: 'end' });
  });
});

describe('an `on_error` retry is not a loop back edge (FR-18.21, FR-18.22)', () => {
  const FLOW = `
[[step]]
id = "build"
who = "x/y"

[[step]]
id = "test"
who = "x/y"
answers = ["pass", "fail"]
next = { pass = "end", fail = "build" }
loop = { max = 2, then = "end" }
`;

  it('a retry entry of the step the loop goes back to is left out of the count', () => {
    const run = new Run(flowOf(FLOW));
    run.answer('done'); // build -> test
    run.answer('fail'); // test -> build: back edge 1
    const build = run.last;
    // `build` errors and the ledger enters it again from itself, as a retry: its step index is not
    // after the step it came from, which would read as a back edge if `via` didn't say `retry`.
    const retry: EntryView = {
      id: 'retry',
      step: 'build',
      pass: build.pass,
      n: 3,
      fromEntry: build.id,
      via: 'retry',
      errors: 1,
    };
    run.entries.push(retry);
    run.answer('done', 'report', retry); // build -> test
    // Back edge 2 is still within max = 2 (the retry made no third one).
    expect(run.answer('fail')).toMatchObject({ kind: 'enter', step: 'build' });
    run.answer('done');
    // Now two real back edges are used.
    expect(run.answer('fail')).toEqual({ kind: 'end' });
  });
});

describe('errors and retries (FR-18.22)', () => {
  const FLOW = (onError: string): string => `
[[step]]
id = "a"
who = "x/y"
${onError}

[[step]]
id = "b"
who = "x/y"
`;

  it('retries while errors < retries, then applies `then` (default escalate)', () => {
    const flow = flowOf(FLOW(''));
    // default: retries = 1, then = escalate
    expect(errorMove(flow, [], entry('a', { errors: 0 }), 'broke')).toEqual({ kind: 'retry' });
    expect(errorMove(flow, [], entry('a', { errors: 1 }), 'broke')).toEqual({
      kind: 'hold',
      why: 'broke',
    });
  });

  it('retries = 0 goes straight to `then`', () => {
    const flow = flowOf(FLOW('on_error = { retries = 0, then = "end" }'));
    expect(errorMove(flow, [], entry('a'), 'broke')).toEqual({ kind: 'end' });
  });

  it('then may be a step, an answer of the step, `another` or `escalate`', () => {
    const asStep = flowOf(FLOW('on_error = { retries = 0, then = "b" }'));
    expect(errorMove(asStep, [], entry('a'), 'broke')).toMatchObject({ kind: 'enter', step: 'b' });
    const asAnswer = flowOf(`
[[step]]
id = "a"
who = "x/y"
answers = ["yes", "no"]
next = { yes = "end", no = "b" }
on_error = { retries = 0, then = "no" }

[[step]]
id = "b"
who = "x/y"
`);
    expect(errorMove(asAnswer, [], entry('a'), 'broke')).toMatchObject({
      kind: 'enter',
      step: 'b',
      via: 'no',
    });
    const another = flowOf(FLOW('on_error = { retries = 0, then = "another" }'));
    expect(errorMove(another, [], entry('a'), 'broke')).toEqual({ kind: 'retry' });
    const escalate = flowOf(FLOW('on_error = { retries = 0, then = "escalate" }'));
    expect(errorMove(escalate, [], entry('a'), 'why')).toEqual({ kind: 'hold', why: 'why' });
  });

  it('an unknown `then` holds rather than guessing', () => {
    const flow = flowOf(FLOW('on_error = { retries = 0, then = "nowhere" }'));
    expect(errorMove(flow, [], entry('a'), 'x')).toEqual({ kind: 'hold', why: 'step-missing' });
  });

  it('a step that is gone holds', () => {
    expect(errorMove(flowOf(FLOW('')), [], entry('zzz'), 'x')).toEqual({
      kind: 'hold',
      why: 'step-missing',
    });
  });
});

describe('timeouts (FR-18.23)', () => {
  const FLOW = `
[[step]]
id = "ask"
who = "you"
answers = ["yes", "no"]
next = { yes = "end", no = "after" }
timeout = { after = "5s", then = "no" }

[[step]]
id = "after"
cmd = "true"

[[step]]
id = "plain"
who = "x/y"
`;

  it("takes the timeout's `then` as the answer, routed by `next`", () => {
    const flow = flowOf(FLOW);
    expect(flow.steps[0]!.timeout).toMatchObject({ after: '5s', afterMs: 5000, then: 'no' });
    expect(timeoutMove(flow, [], entry('ask'))).toMatchObject({
      kind: 'enter',
      step: 'after',
      via: 'no',
    });
  });

  it('holds when the step has no timeout (escalate)', () => {
    expect(timeoutMove(flowOf(FLOW), [], entry('plain'))).toEqual({
      kind: 'hold',
      why: 'timeout',
    });
  });

  it('then = another is a retry; then = end ends', () => {
    expect(
      timeoutMove(flowOf(FLOW.replace('then = "no"', 'then = "another"')), [], entry('ask')),
    ).toEqual({ kind: 'retry' });
    expect(
      timeoutMove(flowOf(FLOW.replace('then = "no"', 'then = "end"')), [], entry('ask')),
    ).toEqual({ kind: 'end' });
  });
});

describe('`flow_max_entries` holds the run (FR-18.24)', () => {
  it('holds when the next entry would pass the maximum', () => {
    const run = new Run({ ...flowOf(EXAMPLE), maxEntries: 2 });
    expect(run.answer('done')).toMatchObject({ kind: 'enter', step: 'route' });
    expect(run.entries).toHaveLength(2);
    expect(run.answer('ok')).toEqual({ kind: 'hold', why: 'max-entries' });
  });

  it('the default is 100', () => {
    expect(MAX_ENTRIES).toBe(100);
    expect(flowOf(EXAMPLE).maxEntries).toBe(100);
  });

  it('holds a back edge past the maximum too', () => {
    const run = new Run({
      ...flowOf(`
[[step]]
id = "a"
who = "x/y"

[[step]]
id = "b"
who = "x/y"
next = "a"
loop = { max = 50, then = "end" }
`),
      maxEntries: 4,
    });
    run.answer('done');
    run.answer('done');
    run.answer('done');
    expect(run.entries).toHaveLength(4);
    expect(run.answer('done')).toEqual({ kind: 'hold', why: 'max-entries' });
  });
});

describe("the snapshot's defaults (FR-18.03, P27 point 5)", () => {
  it('`resume` is off unless a step turns it on', () => {
    const flow = flowOf(`
[[step]]
id = "a"
who = "x/y"

[[step]]
id = "b"
who = "x/y"
resume = true
`);
    expect(flow.steps.map((step) => step.resume)).toEqual([false, true]);
  });

  it('a one-answer step has `done`, a cmd step pass and fail', () => {
    const flow = flowOf(`
[[step]]
id = "a"
who = "x/y"

[[step]]
id = "b"
cmd = "true"
`);
    expect(flow.steps[0]!.answers).toEqual(['done']);
    expect(flow.steps[1]!.answers).toEqual(['pass', 'fail']);
    expect(flow.steps[1]!.exit).toEqual({ '0': 'pass', '1': 'fail', other: 'error' });
  });
});
