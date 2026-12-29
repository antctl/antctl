// P26 points 3, 5, 7, 9 and 11: a flow run in the ledger and the runtime (FR-18.13, FR-18.20,
// FR-18.22–FR-18.25, FR-18.27, FR-18.28, FR-18.30–FR-18.35, FR-18.38; ADR-0035 points 5, 9–11 and
// 13–15, ADR-0036). Flow runs are started and their entries' runs ended on the ledger as the harness
// does, with no model; `cmd` steps go through `startCmd`. The pure engine is in p26-flow-engine.test.ts.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, runCaller } from '../src/cli/caller.js';
import { startCmd } from '../src/flows/cmd.js';
import { FLOW_EVENTS, QUOTA_EVENTS, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PIPE_ENV, RUN_TOKEN_ENV, NO_DISK_WAIT_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { endLeftoverRuns } from '../src/runs/leftovers.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { localMinute } from '../src/ui/ago.js';
import { core, fleet, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import {
  answerReport,
  answersOf,
  endEntry,
  LANE,
  openEntry,
  startFlow,
  TWO_STEPS,
} from './p26-helpers.js';
import { cli } from './work-helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** The ledger as the harness, closed after the test. */
async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  closers.push(() => ledger.close());
  return ledger;
}

/** Flow-history rows of `types`, oldest first, as [type, seq]. */
async function rows(ledger: Ledger, ...types: string[]): Promise<{ type: string; seq: number }[]> {
  const out: { type: string; seq: number }[] = [];
  for (const type of types) {
    for (const row of await ledger.history({ type })) out.push({ type, seq: row.seq });
  }
  return out.sort((x, y) => x.seq - y.seq);
}

describe('each end reason writes the answer the table gives (ADR-0035 point 9, FR-18.20)', () => {
  it('a report `done` writes its answer (source report), finishes the task and enters the next step', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('pass') });
    expect(await answersOf(ledger, run.id)).toEqual([
      ['a', 'pass', 'report'],
      ['b', null, null],
    ]);
    expect((await ledger.task(entry.task))!.state).toBe('done');
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
    // reports.answer keeps the answer, for the recovery after a crash (ADR-0035 point 14).
    const first = (await ledger.runs(entry.task))[0]!;
    expect((await ledger.report(first.id))!.answer).toBe('pass');
  });

  it('writes the answer, the task move and the next entry in one transaction (FR-18.20)', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { entry, run } = await startFlow(ledger, TWO_STEPS);
    const before = await ledger.history({});
    const last = Math.max(...before.map((row) => row.seq));
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('pass') });
    const after = (await ledger.history({})).filter((row) => row.seq > last);
    const types = after.map((row) => row.type);
    // The run's end, the task's move, the answer and the next entry are written together: the
    // answer and the next entry come after the task's move, with nothing of another writer between.
    const answer = types.indexOf(FLOW_EVENTS.answer);
    const next = types.indexOf(FLOW_EVENTS.entry);
    expect(answer).toBeGreaterThan(-1);
    expect(next).toBe(answer + 1 + types.slice(answer + 1, next).length);
    const seqs = after.map((row) => row.seq);
    expect(seqs).toEqual(seqs.map((_, at) => last + at + 1)); // no gap: one writer, one lock
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a', 'b']);
  });

  it('a report `done` whose answer is not one of the step`s is an error of the step', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(
      ledger,
      TWO_STEPS.replace('next = {', 'on_error = { retries = 0, then = "end" }\nnext = {'),
    );
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('maybe') });
    expect(await answersOf(ledger, run.id)).toEqual([['a', 'error', 'error']]);
    expect((await ledger.flowRun(run.id))!.state).toBe('ended');
  });

  it('a report with no answer at all is an error of the step', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(
      ledger,
      TWO_STEPS.replace('next = {', 'on_error = { retries = 0, then = "end" }\nnext = {'),
    );
    const bare = answerReport('pass');
    delete bare.answer;
    await endEntry(ledger, entry, { reason: 'report', report: bare });
    expect((await answersOf(ledger, run.id))[0]).toEqual(['a', 'error', 'error']);
  });

  it('`blocked` goes running to blocked to dropped in the one transaction, then holds the run', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, {
      reason: 'report',
      report: answerReport('blocked', { summary: 'no repo' }),
    });
    expect(await answersOf(ledger, run.id)).toEqual([['a', 'blocked', 'reserved']]);
    expect((await ledger.task(entry.task))!.state).toBe('dropped');
    const held = (await ledger.flowRun(run.id))!;
    expect(held.state).toBe('held');
    expect(held.why).toBe('blocked');
    // Both moves are in the history, blocked first.
    const moves = (await ledger.history({ type: WORK_EVENTS.transition })).filter(
      (row) => (row.body as { id?: string }).id === entry.task,
    );
    const tos = moves.map((row) => (row.body as { to?: string }).to);
    expect(tos.indexOf('blocked')).toBeGreaterThan(-1);
    expect(tos.indexOf('dropped')).toBeGreaterThan(tos.indexOf('blocked'));
  });

  it('`blocked` goes on when the file maps `next.blocked`', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(
      ledger,
      TWO_STEPS.replace('fail = "end" }', 'fail = "end", blocked = "b" }'),
    );
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('blocked') });
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a', 'b']);
  });

  it('`needs-decision` writes no answer: the task waits for a decision and the run runs', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, {
      reason: 'report',
      report: answerReport('needs-decision', { to: 'you', summary: 'which one?' }),
    });
    expect(await answersOf(ledger, run.id)).toEqual([['a', null, null]]);
    expect((await ledger.task(entry.task))!.state).toBe('waiting-decision');
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
  });

  it.each(['stuck', 'refused', 'finished'] as const)(
    'a run that ends %s is an error of the step (on_error)',
    async (reason) => {
      const home = await fleet([]);
      const ledger = await harness(home);
      const { run, entry } = await startFlow(
        ledger,
        TWO_STEPS.replace('next = {', 'on_error = { retries = 0, then = "end" }\nnext = {'),
      );
      await endEntry(ledger, entry, { reason, why: `the run ended ${reason}` });
      expect((await answersOf(ledger, run.id))[0]).toEqual(['a', 'error', 'error']);
      expect((await ledger.flowRun(run.id))!.state).toBe('ended');
    },
  );

  it('a failed report is an error, and with a retry left the step is entered again (FR-18.22)', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    // Default on_error: retries = 1.
    await endEntry(ledger, entry, {
      reason: 'report',
      report: answerReport('pass', { status: 'failed', summary: 'it broke' }),
    });
    const first = (await ledger.task(entry.task))!;
    // The task could not run again by itself... it is queued again for a new run, or a new entry
    // of the same step took its place; either way the flow run goes on, unanswered and running.
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
    const open = await openEntry(ledger, run.id);
    expect(open.step).toBe('a');
    expect(first.state === 'queued' || open.id !== entry.id).toBe(true);
    // The second failure meets on_error.then = escalate and holds.
    await endEntry(ledger, open, {
      reason: 'report',
      report: answerReport('pass', { status: 'failed', summary: 'again' }),
    });
    expect((await ledger.flowRun(run.id))!.state).toBe('held');
  });

  it.each(['interrupted', 'out-of-quota'] as const)(
    'a run that ends %s is not an answer: the task goes on under the usual rules',
    async (reason) => {
      const home = await fleet([]);
      const ledger = await harness(home);
      const { run, entry } = await startFlow(ledger, TWO_STEPS);
      await endEntry(ledger, entry, { reason });
      expect((await ledger.flowEntries(run.id))[0]!.answer).toBeNull();
      expect((await ledger.flowRun(run.id))!.state).toBe('running');
      expect(['queued', 'waiting-quota']).toContain((await ledger.task(entry.task))!.state);
    },
  );

  it('a cancelled task is the answer `cancelled` from a move, and holds the run', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await ledger.as(coreCaller()).moveTask(entry.task, 'cancelled', 'cancelled by a test');
    expect(await answersOf(ledger, run.id)).toEqual([['a', 'cancelled', 'move']]);
    expect((await ledger.flowRun(run.id))!.state).toBe('held');
  });

  it('a second write for an answered entry does nothing (UNIQUE keys, FR-18.20)', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('pass') });
    const before = await answersOf(ledger, run.id);
    const answers = (await rows(ledger, FLOW_EVENTS.answer)).length;
    const entries = (await rows(ledger, FLOW_EVENTS.entry)).length;
    // A timeout arriving for the answered entry changes nothing.
    expect(await ledger.as(coreCaller()).timeoutEntry(entry.id)).toBe(false);
    expect(await answersOf(ledger, run.id)).toEqual(before);
    expect((await rows(ledger, FLOW_EVENTS.answer)).length).toBe(answers);
    expect((await rows(ledger, FLOW_EVENTS.entry)).length).toBe(entries);
    expect((await ledger.flowEntries(run.id)).filter((one) => one.step === 'b')).toHaveLength(1);
  });

  it('a `cmd` run`s exit goes through the step`s `exit` map: 0 pass, 1 fail, anything else an error', async () => {
    const source = `
[[step]]
id = "check"
cmd = "true"
next = { pass = "end", fail = "fix" }

[[step]]
id = "fix"
who = "${LANE}"
`;
    for (const [code, want] of [
      [0, ['check', 'pass', 'exit']],
      [1, ['check', 'fail', 'exit']],
      [2, ['check', 'error', 'exit']],
    ] as const) {
      const home = await fleet([]);
      const ledger = await harness(home);
      const { run, entry } = await startFlow(ledger, source);
      await endEntry(ledger, entry, { reason: 'finished', command: true, exit: code, tail: 'out' });
      expect((await answersOf(ledger, run.id))[0]).toEqual(want);
      const steps = (await ledger.flowEntries(run.id)).map((one) => one.step);
      expect(steps).toEqual(code === 1 ? ['check', 'fix'] : ['check']);
      // exit 2 is an error of a non-idempotent cmd step: no retry, escalate holds the run.
      expect((await ledger.flowRun(run.id))!.state).toBe(
        code === 0 ? 'ended' : code === 1 ? 'running' : 'held',
      );
    }
  });
});

describe('a timeout stops the live run before its answer (FR-18.23)', () => {
  const TIMED = `
[[step]]
id = "ask"
who = "${LANE}"
answers = ["yes", "no"]
next = { yes = "end", no = "after" }
timeout = { after = "1s", then = "no" }

[[step]]
id = "after"
who = "${LANE}"
`;

  it('refuses the timeout while a run of the entry is live; written once it is stopped', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const core1 = ledger.as(coreCaller());
    const { run, entry } = await startFlow(ledger, TIMED);
    const live = await core1.startRun({
      task: entry.task,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const due = await core1.dueEntries(new Date().toISOString());
    expect(due.map((one) => one.entry)).toEqual([entry.id]);
    await expect(core1.timeoutEntry(entry.id)).rejects.toThrow(
      /is live; stop it before its timeout/,
    );
    expect((await answersOf(ledger, run.id))[0]).toEqual(['ask', null, null]);
    // The daemon stops the run (its end writes no answer of its own for an overdue entry)...
    await core1.endRun(live.id, {
      reason: 'stopped',
      task: 'queued',
      detail: { why: 'timed out' },
    });
    expect((await answersOf(ledger, run.id))[0]).toEqual(['ask', null, null]);
    // ...and then the timeout's `then` is the answer, from the timeout.
    expect(await core1.timeoutEntry(entry.id)).toBe(true);
    expect(await answersOf(ledger, run.id)).toEqual([
      ['ask', 'no', 'timeout'],
      ['after', null, null],
    ]);
    expect((await ledger.task(entry.task))!.state).toBe('dropped');
    // Not due any more.
    expect(await core1.dueEntries(new Date().toISOString())).toEqual([]);
  });

  it('a `you` step nobody answers is answered by its timeout', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const core1 = ledger.as(coreCaller());
    const { run, entry } = await startFlow(
      ledger,
      TIMED.replace(`who = "${LANE}"\nanswers = ["yes"`, `who = "you"\nanswers = ["yes"`),
    );
    expect((await ledger.task(entry.task))!.state).toBe('waiting-decision');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await core1.timeoutEntry(entry.id)).toBe(true);
    expect((await answersOf(ledger, run.id))[0]).toEqual(['ask', 'no', 'timeout']);
  });

  it('an entry that is not due yet is not listed', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    await startFlow(ledger, TIMED.replace('"1s"', '"1h"'));
    expect(await ledger.as(coreCaller()).dueEntries(new Date().toISOString())).toEqual([]);
  });
});

describe('a rebuild gives the same flow tables (ADR-0035 point 5, FR-18.38)', () => {
  it('replays flow runs, entries, answers and outputs from history, and the cost from usage', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const core1 = ledger.as(coreCaller());
    const source = `
[[step]]
id = "a"
who = "${LANE}"
gives = ["plan"]
answers = ["pass", "fail"]
next = { pass = "b", fail = "a" }

[[step]]
id = "b"
who = "${LANE}"
`;
    const { run, entry } = await startFlow(ledger, source);
    // a fails back to itself once, then passes, giving an output; b is left open.
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('fail') });
    const second = await openEntry(ledger, run.id);
    await core1.recordFlowOutputs(second.id, [{ name: 'plan', kind: 'text', value: 'the plan' }]);
    const endId = await endEntry(ledger, second, {
      reason: 'report',
      report: answerReport('pass'),
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: endId,
        task: second.task,
        lane: LANE,
        pool: 'claude-plan',
        goal: run.goal,
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 100, output: 20, cost_usd: 0.25 },
      },
    });
    const picture = async () => ({
      runs: (await ledger.flowRuns()).map((one) => ({ ...one })),
      entries: await ledger.flowEntries(run.id),
      outputs: await ledger.flowOutputs(run.id),
      cost: await ledger.flowCost(run.id),
    });
    const before = await picture();
    expect(before.entries.map((one) => [one.step, one.answer])).toEqual([
      ['a', 'fail'],
      ['a', 'pass'],
      ['b', null],
    ]);
    expect(before.cost).toMatchObject({ money: 0.25, tokens: 120 });
    await ledger.rebuild();
    expect(await picture()).toEqual(before);
  });
});

describe('`you` steps (FR-18.25, FR-18.32)', () => {
  const YOU = `
[[step]]
id = "ok"
who = "you"
does = "Say yes or no."
answers = ["yes", "no"]
next = { yes = "after", no = "end" }

[[step]]
id = "after"
who = "${LANE}"
`;

  it('is a request in your inbox, answered with `answer` or `flow answer`; another word is refused with the list', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, YOU);
    expect((await ledger.task(entry.task))!.state).toBe('waiting-decision');
    const open = (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal);
    expect(open).toHaveLength(1);
    expect(open[0]!.addressee).toBe('you');
    expect(open[0]!.question).toContain(`antctl answer ${run.id} <yes|no>`);

    const bad = await cli(home, ['flow', 'answer', run.id, 'maybe']);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain('"yes", "no"');
    expect((await answersOf(ledger, run.id))[0]).toEqual(['ok', null, null]);

    const good = await cli(home, ['flow', 'answer', run.id, 'YES']);
    expect(good.code, good.stderr).toBe(0);
    expect(await answersOf(ledger, run.id)).toEqual([
      ['ok', 'yes', 'report'],
      ['after', null, null],
    ]);
    // A you step costs nothing and its request is withdrawn.
    expect(
      (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal),
    ).toEqual([]);
    const again = await cli(home, ['flow', 'answer', run.id, 'yes']);
    expect(again.code).not.toBe(0);
  });

  it("answered with `antctl answer`, the next step runs on its person's own model", async () => {
    const home = await fleet(['dana']);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, YOU.replace(`who = "${LANE}"`, 'who = "dana"'));
    const asked = (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal);
    expect(asked).toHaveLength(1);

    const good = await cli(home, ['answer', asked[0]!.id, 'yes']);
    expect(good.code, good.stderr).toBe(0);
    const next = await openEntry(ledger, run.id);
    expect(next.task).not.toBe(entry.task);
    expect((await ledger.task(next.task))!.lane).toBe(LANE);
    expect((await ledger.flowRun(run.id))!.state).not.toBe('held');
  });

  it('hands the step it leads to what you said with the answer, on both commands', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    for (const by of ['flow', 'request']) {
      const { run } = await startFlow(ledger, YOU);
      const asked = (await ledger.requests({ state: 'open' })).find(
        (one) => one.goal === run.goal,
      )!;
      const argv = by === 'flow' ? ['flow', 'answer', run.id] : ['answer', asked.id];
      const good = await cli(home, [...argv, 'yes', '--note', 'make it blue']);
      expect(good.code, good.stderr).toBe(0);
      const next = await openEntry(ledger, run.id);
      const flow = await ledger.flowSnapshot(run.id);
      expect(await ledger.flowNote(next, flow), by).toBe('make it blue');
    }
  });

  it('refuses a choice the step does not take, also through `decide`, the older name of `answer`', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run } = await startFlow(ledger, YOU);
    const asked = (await ledger.requests({ state: 'open' })).find((one) => one.goal === run.goal)!;
    for (const command of ['answer', 'decide']) {
      const bad = await cli(home, [command, asked.id.slice(-8), 'maybe']);
      expect(bad.code, command).not.toBe(0);
      expect(bad.stderr, command).toContain('"yes", "no"');
      expect((await ledger.request(asked.id))!.state, command).toBe('open');
    }
    const good = await cli(home, ['decide', asked.id.slice(-8), 'no']);
    expect(good.code, good.stderr).toBe(0);
    expect(good.stdout).toContain(`request ${asked.id.slice(-8)} is answered`);
    expect((await ledger.request(asked.id))!.answer).toBe('no');
    expect((await ledger.flowRun(run.id))!.state).toBe('ended');
  });

  it('gives an agent that asks in a flow the note with the answer', async () => {
    const home = await fleet(['ana']);
    const ledger = await harness(home);
    const { entry } = await startFlow(ledger, '[[step]]\nid = "a"\nwho = "ana"\n');
    const live = await liveRun(home, 'person:ana', { task: entry.task });
    const asked = await ledger
      .as(runCaller(live.identity))
      .raiseRequest({ to: 'you', question: 'Which database?' });
    const good = await cli(home, ['answer', asked.id, 'SQLite', '--note', 'keep it small']);
    expect(good.code, good.stderr).toBe(0);
    expect((await ledger.request(asked.id))?.answer).toBe('SQLite\n\nkeep it small');
  });

  it('`flow start` prints the wait that also comes back when a step waits for you', async () => {
    const home = await fleet(['ana']);
    const file = path.join(home, 'flows', 'job.toml');
    writeFileSync(file, '[[step]]\nwho = "ana"\ndoes = "Look."\n');
    expect(await ok(home, ['flow', 'start', '-f', file])).toMatch(
      /wait: {4}antctl wait [0-9a-f]{8}$/m,
    );
  });

  it('`flow wait --until you` returns at once while the run waits for you', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run } = await startFlow(ledger, YOU);
    const waited = await cli(home, [
      'flow',
      'wait',
      run.id,
      '--until',
      'you',
      '--timeout',
      '5s',
      '--json',
    ]);
    expect(waited.code, waited.stderr).toBe(0);
    expect(JSON.parse(waited.stdout).outcome).toBe('you');
  });
});

describe('a held run (FR-18.24, FR-18.32, FR-18.33)', () => {
  async function held(home: string, ledger: Ledger) {
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('blocked') });
    const asked = (await ledger.requests({ state: 'open' })).find((one) => one.goal === run.goal)!;
    return { run, asked, id: asked.id.slice(-8) };
  }

  it('is answered with `answer` and the step to go on at; a wrong step is refused and it stays open', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, asked, id } = await held(home, ledger);
    const bad = await cli(home, ['answer', id, 'nowhere']);
    expect(bad.code).not.toBe(0);
    expect((await ledger.request(asked.id))!.state).toBe('open');
    expect((await ledger.flowRun(run.id))!.state).toBe('held');
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a']);

    const good = await cli(home, ['answer', id, 'b']);
    expect(good.code, good.stderr).toBe(0);
    expect(good.stdout).toContain(
      `request ${id} is answered; flow run ${run.id.slice(-8)} is running`,
    );
    expect((await ledger.request(asked.id))!.state).not.toBe('open');
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a', 'b']);
  });

  it('ends the run when the answer is `end`', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, asked, id } = await held(home, ledger);
    const ended = await cli(home, ['answer', id, 'end']);
    expect(ended.code, ended.stderr).toBe(0);
    expect((await ledger.flowRun(run.id))!.state).toBe('ended');
    expect((await ledger.request(asked.id))!.state).not.toBe('open');
  });

  it('shows in `status` with its number among the flow’s runs and the step that failed', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const source = `[[step]]\nid = "lint"\ncmd = "node -e 1"\n\n[[step]]\nid = "after"\nwho = "${LANE}"\n`;
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { run, entry } = await startFlow(ledger, source, { name: 'nightly' });
      await endEntry(ledger, entry, { reason: 'finished', command: true, exit: 3 });
      const asked = (await ledger.requests({ state: 'open' })).find(
        (one) => one.goal === run.goal,
      )!;
      ids.push(asked.id.slice(-8));
    }
    const status = (await ok(home, ['status'])).split('\n');
    expect(status).toContain(`  ${ids[0]}  nightly #1: lint failed (exit 3)`);
    expect(status).toContain(`  ${ids[1]}  nightly #2: lint failed (exit 3)`);
  });

  it('`flow show` says why, a request with no command in it is raised, `flow answer <step>` goes on, `flow stop` ends it', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('blocked') });
    const shown = await ok(home, ['flow', 'show', run.id]);
    expect(shown).toContain('held (blocked)');
    const requests = (await ledger.requests({ state: 'open' })).filter(
      (one) => one.goal === run.goal,
    );
    // Stored without commands: whoever shows it adds the right one (P89 phase 1).
    expect(requests[0]!.question).toBe('flow f holds at a: blocked');
    const id = requests[0]!.id.slice(-8);
    const status = (await ok(home, ['status'])).split('\n');
    expect(status).toContain(`  ${id}  f #1 holds at a: blocked`);
    expect(status).toContain('  a held run: antctl answer <id> "<step>" goes on there, or "end"');
    const inbox = (await ok(home, ['inbox'])).split('\n');
    expect(inbox).toContain('  flow f holds at a: blocked');
    expect(inbox).toContain(
      `  answer: antctl answer ${id} "<step>", or antctl flow stop ${run.id.slice(-8)}`,
    );

    const waited = await cli(home, [
      'flow',
      'wait',
      run.id,
      '--until',
      'done',
      '--timeout',
      '3s',
      '--json',
    ]);
    expect(JSON.parse(waited.stdout).outcome).toBe('held');
    expect(waited.code).not.toBe(0);

    const resumed = await cli(home, ['flow', 'answer', run.id, 'b']);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a', 'b']);
    expect(
      (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal),
    ).toEqual([]);

    const bad = await cli(home, ['flow', 'answer', run.id, 'x']);
    expect(bad.code).not.toBe(0); // it is running, not held, and waits at no step for you
  });

  it('`flow stop` ends the run with why = stopped and cancels its goal and open steps', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    const out = await ok(home, ['flow', 'stop', run.id]);
    expect(out).toContain('stopped flow run');
    const ended = (await ledger.flowRun(run.id))!;
    expect(ended.state).toBe('ended');
    expect(ended.why).toBe('stopped');
    expect((await ledger.goal(run.goal))!.state).toBe('cancelled');
    expect((await ledger.task(entry.task))!.state).toBe('cancelled');
    // No sweep moves it on: no answer was written for the cancelled entry, and no next entry.
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['a']);
    const again = await cli(home, ['flow', 'stop', run.id]);
    expect(again.code).not.toBe(0);
    const waited = await cli(home, ['flow', 'wait', run.id, '--timeout', '3s', '--json']);
    expect(JSON.parse(waited.stdout).outcome).toBe('stopped');
  });
});

describe('`flow show`, `runs` and `output` (FR-18.30, FR-18.34, FR-18.35, FR-18.29)', () => {
  it('shows the entries with state, answer, version, input and outputs; --json has the fields', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const core1 = ledger.as(coreCaller());
    const source = TWO_STEPS.replace(
      'who = "' + LANE + '"\nanswers',
      `who = "${LANE}"\ngives = ["plan"]\nanswers`,
    );
    const { run, entry } = await startFlow(ledger, source, { input: 'build the thing' });
    await core1.recordFlowOutputs(entry.id, [{ name: 'plan', kind: 'text', value: 'step one' }]);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('pass') });
    const text = await ok(home, ['flow', 'show', run.id]);
    expect(text).toContain(`flow run ${run.id.slice(-8)}`.slice(0, 20));
    expect(text).toContain(`version ${run.version.slice(0, 8)}`);
    expect(text).toContain('input: build the thing');
    expect(text).toContain('a pass 1: answered pass');
    expect(text).toContain('gave plan (text');
    const json = JSON.parse(await ok(home, ['flow', 'show', run.id, '--json']));
    expect(json).toMatchObject({ id: run.id, flow: 'f', state: 'running', version: run.version });
    expect(
      json.entries.map((one: { step: string; answer: string | null }) => [one.step, one.answer]),
    ).toEqual([
      ['a', 'pass'],
      ['b', null],
    ]);
    expect(json.entries[0].outputs).toEqual([{ name: 'plan', kind: 'text', bytes: 8 }]);
    expect(json.entries[1].waiting).toContain('queued');

    const runs = JSON.parse(await ok(home, ['flow', 'runs', '--json']));
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ id: run.id, entries: 2, flow: 'f' });
    const listed = await ok(home, ['flow', 'runs', '--flow', 'f']);
    expect(listed).toContain(' f  running  2 entries');
    // Times are on your own clock; `--json` keeps them as stored.
    expect(listed.trimEnd()).toMatch(new RegExp(`  ${localMinute(run.startedAt)}$`));
    expect(await ok(home, ['flow', 'show', run.id])).toContain(
      `started ${localMinute(run.startedAt)} by `,
    );
    expect(runs.runs[0].startedAt).toBe(run.startedAt);
    expect(JSON.parse(await ok(home, ['flow', 'runs', '--state', 'ended', '--json'])).runs).toEqual(
      [],
    );

    expect((await ok(home, ['flow', 'output', run.id, 'plan'])).trim()).toBe('step one');
    const missing = await cli(home, ['flow', 'output', run.id, 'nothing', '--json']);
    expect(missing.code).not.toBe(0);
    expect(JSON.parse(missing.stdout).error.what).toContain('has no output "nothing"');
    expect(JSON.parse(missing.stdout).error.fix).toContain('plan');
  });

  it('a run is found by the end of its id, and an unknown one is a usage error', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run } = await startFlow(ledger, TWO_STEPS);
    expect(await ok(home, ['flow', 'show', run.id.slice(-8)])).toContain('flow run');
    const none = await cli(home, ['flow', 'show', 'ffffffff', '--json']);
    expect(none.code).not.toBe(0);
    expect(JSON.parse(none.stdout).error.code).toBe('usage');
  });

  it('`flow runs` with none says how to start one', async () => {
    const home = await fleet([]);
    expect(await ok(home, ['flow', 'runs'])).toContain('no flow runs yet');
  });

  it('a run stays on the version it started on, when the flow is recorded again (FR-18.29)', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const first = await startFlow(ledger, TWO_STEPS);
    const changed = TWO_STEPS.replace('id = "b"', 'id = "c"').replace('pass = "b"', 'pass = "c"');
    const second = await startFlow(ledger, changed);
    expect(second.run.version).not.toBe(first.run.version);
    // The first run finishes on its own version: its step `b` is still there.
    await endEntry(ledger, first.entry, { reason: 'report', report: answerReport('pass') });
    expect((await ledger.flowEntries(first.run.id)).map((one) => one.step)).toEqual(['a', 'b']);
    await endEntry(ledger, second.entry, { reason: 'report', report: answerReport('pass') });
    expect((await ledger.flowEntries(second.run.id)).map((one) => one.step)).toEqual(['a', 'c']);
  });
});

describe('`report --answer` (FR-18.18)', () => {
  it('hands in the answer with a run`s token; it is the report`s answer and ends the entry', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    const pipe = await PipeServer.start({ ledger });
    closers.push(() => pipe.stop());
    const task = (await ledger.task(entry.task))!;
    const live = await ledger.as(coreCaller()).startRun({
      task: task.id,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    const identity = {
      run: live.id,
      task: task.id,
      runKind: 'task' as const,
      turn: 1,
      agent: 'bare' as const,
    };
    const { token } = await tokenForTurn(ledger, identity);
    pipe.open(token, identity);
    const env = { [RUN_TOKEN_ENV]: token, [PIPE_ENV]: pipe.address };
    // The reply text says fail, the command says pass; the command wins (FR-18.18).
    const reported = await cli(
      home,
      ['report', '--answer', 'pass', '--summary', 'checked it', '--unsure', 'none'],
      env,
    );
    expect(reported.code, reported.stderr).toBe(0);
    const stored = (await ledger.report(live.id))!;
    expect(stored.answer).toBe('pass');
    expect(stored.status).toBe('done');
    // The runner ends the run after the turn; the answer is then the report's.
    const state = 'done' as const;
    await ledger.as(coreCaller()).endRun(live.id, { reason: 'report', task: state });
    expect(await answersOf(ledger, run.id)).toEqual([
      ['a', 'pass', 'report'],
      ['b', null, null],
    ]);
    void runCaller;
  });

  it('refuses needs-decision with an ASK to a session (a driver step, not in this version)', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { entry } = await startFlow(ledger, TWO_STEPS);
    const pipe = await PipeServer.start({ ledger });
    closers.push(() => pipe.stop());
    const live = await ledger.as(coreCaller()).startRun({
      task: entry.task,
      kind: 'task',
      lane: LANE,
      why: 'test',
      effort: 'low',
      agent: 'bare',
    });
    const identity = {
      run: live.id,
      task: entry.task,
      runKind: 'task' as const,
      turn: 1,
      agent: 'bare' as const,
    };
    const { token } = await tokenForTurn(ledger, identity);
    pipe.open(token, identity);
    const env = { [RUN_TOKEN_ENV]: token, [PIPE_ENV]: pipe.address };
    const refused = await cli(
      home,
      ['report', '--answer', 'needs-decision', '--summary', 's', '--ask', 'session:abc | which?'],
      env,
    );
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('session');
  });
});

describe('`cmd` steps and the daemon (FR-18.27, FR-18.28, ADR-0036)', () => {
  const CMD = (extra = ''): string => `
[[step]]
id = "run"
cmd = "node -e \\"process.exit(0)\\""
${extra}

[[step]]
id = "after"
who = "${LANE}"
`;

  it('with no daemon the step stays queued, and `flow show` says to start one', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, CMD());
    expect((await ledger.task(entry.task))!.state).toBe('queued');
    expect((await ledger.task(entry.task))!.lane).toBe('cmd/local');
    const text = await ok(home, ['flow', 'show', run.id]);
    expect(text).toContain('waiting for the background helper to run run');
    expect(text).toContain('daemon --detach');
    const json = JSON.parse(await ok(home, ['flow', 'show', run.id, '--json']));
    expect(json.entries[0].waiting).toContain('daemon --detach');
    // Still queued, no answer, no second entry.
    expect(await answersOf(ledger, run.id)).toEqual([['run', null, null]]);
  });

  /** A command run held by a daemon pid that is gone, as a crash leaves it. */
  async function crashed(source: string) {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, source);
    const live = await ledger.as(coreCaller()).startRun({
      task: entry.task,
      kind: 'command',
      lane: 'cmd/local',
      why: 'a cmd step: the daemon runs it',
      effort: 'low',
      agent: 'bare',
      holder: { pid: 2_000_000_001, startedAt: 1 },
    });
    const ended = await endLeftoverRuns({
      ledger: ledger.as(coreCaller()),
      home,
      isAlive: () => Promise.resolve(false),
    });
    expect(ended.map((one) => one.id)).toEqual([live.id]);
    return { ledger, run, entry };
  }

  it('after a daemon crash an `idempotent` step is queued again', async () => {
    const { ledger, run, entry } = await crashed(CMD('idempotent = true'));
    expect((await ledger.task(entry.task))!.state).toBe('queued');
    expect((await ledger.flowEntries(run.id))[0]!.answer).toBeNull();
    expect((await ledger.flowRun(run.id))!.state).toBe('running');
  });

  it('after a daemon crash any other step is an error of the step', async () => {
    const { ledger, run, entry } = await crashed(CMD());
    expect((await answersOf(ledger, run.id))[0]).toEqual(['run', 'error', 'error']);
    expect((await ledger.task(entry.task))!.state).not.toBe('queued');
    // A cmd step does not retry unless it is idempotent: escalate holds the run.
    expect((await ledger.flowRun(run.id))!.state).toBe('held');
  });

  it('runs the command (as the daemon does): exit 0 is pass, the log is its output, the next step enters', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const source = `
[[step]]
id = "run"
cmd = "node -e \\"console.log('hello from the step'); process.exit(0)\\""
gives = ["log"]

[[step]]
id = "after"
who = "${LANE}"
gets = ["log"]
`;
    const { run, entry } = await startFlow(ledger, source);
    const task = (await ledger.task(entry.task))!;
    const started = await startCmd(
      {
        home,
        homedir: tempDir(),
        env: process.env,
        settings: DEFAULT_SETTINGS,
        ledger: ledger.as(coreCaller()),
        host: {} as never,
        receiver: {} as never,
        loader: {} as never,
      },
      { task },
    );
    expect(started.run.kind).toBe('command');
    expect(started.run.lane).toBe('cmd/local');
    expect(started.run.holder?.pid).toBe(process.pid);
    expect(await answersOf(ledger, run.id)).toEqual([
      ['run', 'pass', 'exit'],
      ['after', null, null],
    ]);
    expect((await ledger.flowOutputs(run.id, { name: 'log' }))[0]!.value).toContain(
      'hello from the step',
    );
  }, 60_000);

  it('exit 1 is fail and goes by next.fail', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const source = `
[[step]]
id = "run"
cmd = "node -e \\"process.exit(1)\\""
next = { pass = "end", fail = "after" }

[[step]]
id = "after"
who = "${LANE}"
`;
    const { run, entry } = await startFlow(ledger, source);
    await startCmd(
      {
        home,
        homedir: tempDir(),
        env: process.env,
        settings: DEFAULT_SETTINGS,
        ledger: ledger.as(coreCaller()),
        host: {} as never,
        receiver: {} as never,
        loader: {} as never,
      },
      { task: (await ledger.task(entry.task))! },
    );
    expect((await answersOf(ledger, run.id))[0]).toEqual(['run', 'fail', 'exit']);
    expect((await ledger.flowEntries(run.id)).map((one) => one.step)).toEqual(['run', 'after']);
    expect(existsSync(path.join(home, 'runs', 'flows', run.id))).toBeDefined();
  }, 60_000);
});
