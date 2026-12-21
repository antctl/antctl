// P06 phase 1: goals, tasks and their states (ADR-0022, FR-09.04, FR-09.08, FR-09.11, FR-09.12,
// FR-09.26, FR-13.02; P06 points 0.1, 0.6 and 0.8): the whole end-reason table, one owner per
// task, waits between tasks, goal states worked out from tasks, and `antctl task`.
import { describe, expect, it } from 'vitest';
import { coreCaller, localCaller, type RunIdentity } from '../src/cli/caller.js';
import { resolveId } from '../src/cli/ids.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import {
  CALL_EVENTS,
  WORK_EVENTS,
  openLedger,
  type Ledger,
  type NewGoalTask,
  type TaskOwner,
} from '../src/ledger/ledger.js';
import { allowedMove, findWaitLoop, goalState, type EndReason } from '../src/ledger/states.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import type { Report } from '../src/reports/report.js';
import { endTask, taskAfterEnd, type EndFacts } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { tokenForTurn } from '../src/runs/token.js';
import { cli, folder } from './work-helpers.js';

const LANE = 'claude-code/haiku';

async function open(home: string, caller = localCaller()): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller });
}

/** A folder with persons `names` in the registry, created by you. */
async function fleet(names: string[] = ['ana', 'bo']): Promise<string> {
  const home = await folder();
  const ledger = await open(home);
  try {
    for (const name of names) await ledger.addAgent('person', name);
  } finally {
    await ledger.close();
  }
  return home;
}

async function withLedger<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await open(home);
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

/** A goal of yours with one task for `owner`; returns their ids. */
async function goalWithTask(
  ledger: Ledger,
  owner: TaskOwner = 'person:ana',
  extra: Partial<NewGoalTask> = {},
): Promise<{ goal: string; task: string }> {
  const goal = await ledger.createGoal({ text: 'ship it' });
  const [task] = await ledger.addTasks([
    { goal: goal.id, title: 'do it', owner, lane: LANE, ...extra },
  ]);
  return { goal: goal.id, task: task!.id };
}

/** Starts a run of `task` as the harness would for `agent`. */
async function start(ledger: Ledger, task: string, agent: TaskOwner | 'bare' = 'person:ana') {
  return ledger.as(coreCaller()).startRun({
    task,
    kind: 'task',
    lane: LANE,
    why: 'test',
    effort: 'low',
    agent: agent.startsWith('bare:') ? 'bare' : (agent as 'bare'),
  });
}

function report(status: Report['status'], outputs: Report['outputs'] = []): Report {
  return { status, summary: 's', outputs, unsure: 'none', next: 'none' };
}

/** Runs `task` once and ends it `reason`, its task moved by `endTask`. */
async function runEnding(
  ledger: Ledger,
  task: string,
  reason: EndReason,
  options: { report?: Report; stop?: 'task' | 'all'; why?: string } = {},
): Promise<string | undefined> {
  const core = ledger.as(coreCaller());
  const owner = (await ledger.task(task))!.owner!;
  const run = await start(ledger, task, owner);
  if (options.report) {
    const agent = owner.startsWith('bare:') ? 'bare' : (owner as 'bare');
    await recordReport(
      ledger,
      { run: run.id, task, runKind: 'task', turn: 1, agent },
      options.report,
      'command',
    );
  }
  const state = await endTask(core, run, reason, {
    report: options.report,
    stop: options.stop,
    interruptionsInARow: 2,
  });
  await core.endRun(run.id, {
    reason,
    task: state,
    detail: options.why ? { why: options.why } : {},
  });
  return (await ledger.task(task))?.state;
}

const facts = (reason: EndReason, extra: Partial<EndFacts> = {}): EndFacts => ({
  kind: 'task',
  reason,
  interruptedBefore: 0,
  interruptionsInARow: 2,
  ...extra,
});

describe("ADR-0022's table in code (FR-09.11, P06 point 0.8)", () => {
  it('gives each end reason its state', () => {
    expect(taskAfterEnd(facts('report', { report: report('done') }))).toBe('done');
    expect(
      taskAfterEnd(facts('report', { report: report('done', [{ type: 'pr', value: 'u' }]) })),
    ).toBe('in-review');
    expect(taskAfterEnd(facts('report', { report: report('failed') }))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('report', { report: report('partial') }))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('report', { report: report('blocked') }))).toBe('blocked');
    expect(taskAfterEnd(facts('report', { report: report('needs-decision') }))).toBe(
      'waiting-decision',
    );
    expect(taskAfterEnd(facts('waiting'))).toBe('waiting-decision');
    expect(taskAfterEnd(facts('out-of-quota'))).toBe('waiting-quota');
    expect(taskAfterEnd(facts('out-of-quota', { laneFound: true }))).toBe('queued');
    expect(taskAfterEnd(facts('adapter-failure'))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('adapter-failure', { laneFound: true }))).toBe('queued');
    expect(taskAfterEnd(facts('interrupted'))).toBe('queued');
    expect(taskAfterEnd(facts('interrupted', { interruptedBefore: 1 }))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('stopped', { stop: 'task' }))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('stopped', { stop: 'all' }))).toBe('queued');
    expect(taskAfterEnd(facts('revoked'))).toBe('queued');
    expect(taskAfterEnd(facts('stuck'))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('refused'))).toBe('awaiting-assigner');
    expect(taskAfterEnd(facts('cancelled'))).toBe('cancelled');
    // A wake run has no task; a test task never moves to another lane.
    expect(taskAfterEnd(facts('finished', { kind: 'wake' }))).toBeUndefined();
    expect(taskAfterEnd(facts('out-of-quota', { kind: 'check', laneFound: true }))).toBe(
      'awaiting-assigner',
    );
  });

  it('allows the added moves and not the dropped one', () => {
    expect(allowedMove('task', 'blocked', 'awaiting-assigner')).toBe(true);
    expect(allowedMove('task', 'awaiting-assigner', 'dropped')).toBe(true);
    expect(allowedMove('task', 'queued', 'waiting-quota')).toBe(true);
    expect(allowedMove('task', 'in-review', 'awaiting-assigner')).toBe(false);
    expect(allowedMove('goal', 'waiting', 'done')).toBe(true);
    expect(allowedMove('goal', 'done', 'cancelled')).toBe(false);
  });

  it('holds for runs that end each way', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const cases: [EndReason, { report?: Report; stop?: 'task' | 'all' }, string][] = [
        ['report', { report: report('done') }, 'done'],
        ['report', { report: report('done', [{ type: 'pr', value: 'https://x/1' }]) }, 'in-review'],
        ['report', { report: report('failed') }, 'awaiting-assigner'],
        ['report', { report: report('partial') }, 'awaiting-assigner'],
        ['report', { report: report('blocked') }, 'blocked'],
        ['report', { report: report('needs-decision') }, 'waiting-decision'],
        ['waiting', {}, 'waiting-decision'],
        ['out-of-quota', {}, 'waiting-quota'],
        ['adapter-failure', {}, 'awaiting-assigner'],
        ['interrupted', {}, 'queued'],
        ['stopped', { stop: 'task' }, 'awaiting-assigner'],
        ['stopped', { stop: 'all' }, 'queued'],
        ['revoked', {}, 'queued'],
        ['stuck', {}, 'awaiting-assigner'],
        ['refused', {}, 'awaiting-assigner'],
        ['cancelled', {}, 'cancelled'],
      ];
      for (const [reason, options, state] of cases) {
        const { task } = await goalWithTask(ledger);
        expect(await runEnding(ledger, task, reason, options), `${reason}`).toBe(state);
      }
    });
  });

  it('sends a second interrupted in a row to the assigner', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const { task } = await goalWithTask(ledger);
      expect(await runEnding(ledger, task, 'interrupted')).toBe('queued');
      expect(await runEnding(ledger, task, 'interrupted')).toBe('awaiting-assigner');
      // A run between them that ended otherwise starts the count again.
      const { task: other } = await goalWithTask(ledger);
      expect(await runEnding(ledger, other, 'interrupted')).toBe('queued');
      expect(await runEnding(ledger, other, 'revoked')).toBe('queued');
      expect(await runEnding(ledger, other, 'interrupted')).toBe('queued');
    });
  });

  it('leaves a refused start in awaiting-assigner with the reason, recorded once', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const { task } = await goalWithTask(ledger);
      const why = 'max_effort on person:ana is low';
      expect(await runEnding(ledger, task, 'refused', { why })).toBe('awaiting-assigner');
      const ended = (await ledger.history({ type: WORK_EVENTS.runEnded })).filter(
        (row) => (row.body as { task?: string }).task === task,
      );
      expect(ended).toHaveLength(1);
      expect(ended[0]!.body).toMatchObject({ reason: 'refused', why });
    });
  });
});

describe('one owner per task (FR-09.08)', () => {
  it("refuses a run of anyone but the task's owner, and keeps the owner while it waits", async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const { task } = await goalWithTask(ledger);
      await expect(start(ledger, task, 'person:bo')).rejects.toThrow(/person:ana's/);
      const refused = await ledger.history({ type: WORK_EVENTS.refusedTransition });
      expect(refused.at(-1)?.body).toMatchObject({ entity: 'task', id: task, to: 'running' });
      for (const [reason, options] of [
        ['waiting', {}],
        ['report', { report: report('blocked') }],
      ] as const) {
        const { task: other } = await goalWithTask(ledger);
        await runEnding(ledger, other, reason, options);
        expect((await ledger.task(other))?.owner).toBe('person:ana');
      }
      // A bare lane's task is claimed by a bare run.
      const { task: bare } = await goalWithTask(ledger, `bare:${LANE}`);
      await expect(start(ledger, bare, 'person:ana')).rejects.toThrow(/bare:/);
      expect((await start(ledger, bare, `bare:${LANE}`)).state).toBe('running');
    });
  });

  it('gives a task only to a current person', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const goal = await ledger.createGoal({ text: 'g' });
      await expect(
        ledger.addTasks([{ goal: goal.id, title: 't', owner: 'person:zed', lane: LANE }]),
      ).rejects.toThrow(/no person zed/);
      await ledger.retireAgent('bo');
      await expect(
        ledger.addTasks([{ goal: goal.id, title: 't', owner: 'person:bo', lane: LANE }]),
      ).rejects.toThrow(/retired/);
      await expect(
        ledger.addTasks([
          { goal: goal.id, title: 't', owner: 'person:ana', lane: LANE, kind: 'check' },
        ]),
      ).rejects.toThrow(/kept for test tasks/);
      await expect(
        ledger.addTasks([
          { goal: goal.id, title: 't', owner: 'person:ana', lane: LANE, kind: 'x'.repeat(129) },
        ]),
      ).rejects.toThrow(/at most 128/);
    });
  });
});

describe('waits between tasks (FR-09.04)', () => {
  it('refuses a loop', async () => {
    expect(
      findWaitLoop(
        new Map([
          ['a', ['b']],
          ['b', ['a']],
        ]),
      ),
    ).toEqual(['a', 'b', 'a']);
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const goal = await ledger.createGoal({ text: 'g' });
      const task = (key: string, waits: string[]): NewGoalTask => ({
        key,
        goal: goal.id,
        title: key,
        owner: 'person:ana',
        lane: LANE,
        waitsFor: waits,
      });
      await expect(ledger.addTasks([task('A', ['B']), task('B', ['A'])])).rejects.toThrow(
        /loop: A waits for B waits for A/,
      );
      expect(await ledger.tasks({ goal: goal.id })).toHaveLength(0);
      await expect(ledger.addTasks([task('A', ['A'])])).rejects.toThrow(/loop/);
      const [a, b] = await ledger.addTasks([task('A', []), task('B', ['A'])]);
      expect(b!.waitsFor).toEqual([a!.id]);
    });
  });

  it("sends a waiting task to its assigner when what it waits for can't come", async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const goal = await ledger.createGoal({ text: 'g' });
      const [a, b] = await ledger.addTasks([
        { key: 'a', goal: goal.id, title: 'a', owner: 'person:ana', lane: LANE },
        { key: 'b', goal: goal.id, title: 'b', owner: 'person:bo', lane: LANE, waitsFor: ['a'] },
      ]);
      expect(await runEnding(ledger, a!.id, 'report', { report: report('failed') })).toBe(
        'awaiting-assigner',
      );
      expect((await ledger.task(b!.id))?.state).toBe('queued');
      await ledger.decideTask(a!.id, 'drop');
      expect((await ledger.task(b!.id))?.state).toBe('awaiting-assigner');
      // A new task can't wait for one that can't be done any more.
      await expect(
        ledger.addTasks([
          { goal: goal.id, title: 'c', owner: 'person:ana', lane: LANE, waitsFor: [a!.id] },
        ]),
      ).rejects.toThrow(/ended dropped/);
    });
  });

  it('queues a task blocked on another task when that one is done, else sends it back', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const core = ledger.as(coreCaller());
      const { task: first } = await goalWithTask(ledger);
      const { task: second } = await goalWithTask(ledger);
      const { task: blocked } = await goalWithTask(ledger, 'person:bo');
      const run = await start(ledger, blocked, 'person:bo');
      await core.endRun(run.id, {
        reason: 'report',
        task: 'blocked',
        waits: { kind: 'task', value: first },
      });
      expect((await ledger.task(blocked))?.blockedOn).toEqual({ kind: 'task', value: first });
      expect(await runEnding(ledger, first, 'report', { report: report('done') })).toBe('done');
      const queued = await ledger.task(blocked);
      expect(queued).toMatchObject({ state: 'queued', blockedOn: null });
      const again = await start(ledger, blocked, 'person:bo');
      await core.endRun(again.id, {
        reason: 'report',
        task: 'blocked',
        waits: { kind: 'task', value: second },
      });
      await runEnding(ledger, second, 'report', { report: report('failed') });
      await ledger.decideTask(second, 'fail');
      expect((await ledger.task(blocked))?.state).toBe('awaiting-assigner');
    });
  });
});

describe('goal states (FR-09.12)', () => {
  it('works them out from the tasks', async () => {
    expect(goalState(null, [])).toBe('open');
    expect(goalState(null, ['queued', 'blocked'])).toBe('in-progress');
    expect(goalState(null, ['waiting-decision', 'done'])).toBe('waiting');
    expect(goalState('cancelled', ['queued'])).toBe('cancelled');
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const empty = await ledger.createGoal({ text: 'g' });
      expect(empty.state).toBe('open');
      const asking = await goalWithTask(ledger);
      expect((await ledger.goal(asking.goal))?.state).toBe('in-progress');
      await runEnding(ledger, asking.task, 'waiting');
      expect((await ledger.goal(asking.goal))?.state).toBe('waiting');
      const review = await goalWithTask(ledger);
      await runEnding(ledger, review.task, 'report', {
        report: report('done', [{ type: 'pr', value: 'https://x/2' }]),
      });
      expect((await ledger.goal(review.goal))?.state).toBe('waiting');
    });
  });

  it('closes a goal as done only with no open task, and cancels its open tasks', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const { goal, task } = await goalWithTask(ledger);
      await expect(ledger.closeGoal(goal, 'done')).rejects.toThrow(/1 open task/);
      const running = (
        await ledger.addTasks([{ goal, title: 'live', owner: 'person:bo', lane: LANE }])
      )[0]!;
      const run = await start(ledger, running.id, 'person:bo');
      const closed = await ledger.closeGoal(goal, 'cancelled', 'not needed');
      expect(closed.goal.state).toBe('cancelled');
      expect(closed.cancelled).toEqual([task]);
      expect(closed.stopping).toEqual([running.id]);
      expect((await ledger.task(task))?.state).toBe('cancelled');
      const stop = await ledger.history({ type: WORK_EVENTS.runStop });
      expect(stop.at(-1)?.body).toMatchObject({ run: run.id, reason: 'cancelled' });
      await expect(ledger.closeGoal(goal, 'done')).rejects.toThrow(/cancelled already/);
    });
  });
});

/** A live `task` run of `agent` on a task it owns, and its token's environment. */
async function runOf(
  home: string,
  agent: `person:${string}`,
): Promise<{ env: NodeJS.ProcessEnv; run: string }> {
  const ledger = await open(home);
  try {
    const { task } = await goalWithTask(ledger, agent);
    const run = await start(ledger, task, agent);
    const identity: RunIdentity = { run: run.id, task, runKind: 'task', turn: 1, agent };
    const { token } = await tokenForTurn(ledger.as(coreCaller()), identity);
    return { env: { [RUN_TOKEN_ENV]: token }, run: run.id };
  } finally {
    await ledger.close();
  }
}

describe('`antctl task` (FR-09.26, FR-13.02, P06 point 0.1)', () => {
  it('gives each decision its state, from you, by the end of the id', async () => {
    const home = await fleet();
    const ids = await withLedger(home, async (ledger) => {
      const ids: string[] = [];
      for (let n = 0; n < 4; n++) {
        const { task } = await goalWithTask(ledger);
        await runEnding(ledger, task, 'report', { report: report('failed') });
        ids.push(task);
      }
      return ids;
    });
    const expected = ['queued', 'done', 'failed', 'dropped'];
    for (const [n, choice] of ['retry', 'accept', 'fail', 'drop'].entries()) {
      const result = await cli(home, ['task', ids[n]!.slice(-8), choice]);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain(`is ${expected[n]}`);
    }
    const shown = await cli(home, ['task', ids[0]!.slice(-6)]);
    expect(shown.stdout).toContain(`task ${ids[0]!.slice(-8)}: do it`);
    expect(shown.stdout).toContain('owner: person:ana');
    expect(shown.stdout).toContain(`failed reports on the model ${LANE}: 1`);
    // The full id works; too short, or unknown, doesn't.
    expect((await cli(home, ['task', ids[1]!])).stdout).toContain('state: done');
    expect((await cli(home, ['task', 'abc'])).code).toBe(EXIT.usage);
    expect((await cli(home, ['task', 'ffffff'])).code).toBe(EXIT.failed);
    // An end that more than one id has is a usage error listing them.
    const two = { idsEndingWith: async () => ['x-aaaaaa', 'y-aaaaaa'] } as unknown as Ledger;
    await expect(resolveId(two, 'task', 'aaaaaa')).rejects.toThrow(/x-aaaaaa, y-aaaaaa/);
  });

  it('retries on another lane and effort, recorded as a move', async () => {
    const home = await fleet();
    const task = await withLedger(home, async (ledger) => {
      const { task } = await goalWithTask(ledger);
      await runEnding(ledger, task, 'stuck');
      return task;
    });
    const bad = await cli(home, ['task', task, 'accept', '--effort', 'high']);
    expect(bad.code).toBe(EXIT.usage);
    const result = await cli(home, ['task', task, 'retry', '--effort', 'high', '--why', 'harder']);
    expect(result.stdout).toContain(`is queued on ${LANE} at high`);
    await withLedger(home, async (ledger) => {
      expect((await ledger.task(task))?.effort).toBe('high');
      const moved = await ledger.history({ type: WORK_EVENTS.taskMoved });
      expect(moved.at(-1)?.body).toMatchObject({ task, effort: 'high', by: 'you', why: 'harder' });
    });
  });

  it("refuses a run of anyone but the assigner, and takes the assigner's", async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    // Bo assigns a task to Cy from Bo's own run.
    const bo = await runOf(home, 'person:bo');
    const task = await withLedger(home, async (ledger) => {
      const goal = await ledger.createGoal({ text: 'g' });
      const [task] = await ledger.addTasks(
        [{ goal: goal.id, title: 'x', owner: 'person:cy', lane: LANE }],
        { assigner: 'person:bo' },
      );
      await runEnding(ledger, task!.id, 'stuck');
      return task!.id;
    });
    const ana = await runOf(home, 'person:ana');
    const refused = await cli(home, ['task', task, 'accept'], ana.env);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain("only the task's assigner (person:bo) or you");
    await withLedger(home, async (ledger) => {
      expect((await ledger.task(task))?.state).toBe('awaiting-assigner');
      const rows = await ledger.history({ type: CALL_EVENTS.refused });
      expect(rows.at(-1)?.body).toMatchObject({ run: ana.run, command: `task ${task} accept` });
    });
    const accepted = await cli(home, ['task', task, 'accept'], bo.env);
    expect(accepted.stderr).toBe('');
    expect(accepted.stdout).toContain('is done');
    // A state the decision doesn't take is refused and recorded.
    const again = await cli(home, ['task', task, 'retry']);
    expect(again.code).toBe(EXIT.refused);
    expect(again.stderr).toContain('is done');
  });
});

describe('the caches (ADR-0022 point 3, FR-12.27)', () => {
  it('rebuild the same from history', async () => {
    const home = await fleet();
    await withLedger(home, async (ledger) => {
      const { goal, task } = await goalWithTask(ledger, 'person:ana', { kind: 'bug fix' });
      await ledger.addTasks([
        { goal, title: 'next', owner: 'person:bo', lane: LANE, waitsFor: [task], effort: 'high' },
      ]);
      await ledger.setGoalPriority(goal, 'urgent');
      await runEnding(ledger, task, 'stuck');
      await ledger.decideTask(task, 'retry', { effort: 'max' });
      const other = await goalWithTask(ledger);
      await ledger.closeGoal(other.goal, 'cancelled');
      const state = async () => ({
        goals: await ledger.goals(),
        tasks: await ledger.tasks(),
        runs: await ledger.allRuns(),
      });
      const before = await state();
      expect(before.goals.find((g) => g.id === goal)?.priority).toBe('urgent');
      expect(before.runs.length).toBeGreaterThan(0);
      // Every task belongs to one goal and has one owner (FR-09.03).
      expect(before.tasks.every((t) => t.goal !== null && t.owner !== null)).toBe(true);
      await ledger.as(coreCaller()).rebuild();
      expect(await state()).toEqual(before);
    });
  });
});
