// P06 phase 4: messages, inboxes and requests (FR-09.21, FR-09.27–FR-09.29, FR-10.15–FR-10.24,
// FR-12.20, FR-14.10; ADR-0024, ADR-0025 point 5, ADR-0026; P06 points 0.9–0.12 and 0.24): inbox
// items written with the rows they're about, messages, requests and answers, reports that wait,
// outcomes, escalations, and what a retire passes on.
import { describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { EXIT } from '../src/errors.js';
import { CALL_EVENTS, INBOX_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { COMMAND, PIPE_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { checkReport, type ReportFields } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import {
  addGoal,
  assign,
  core,
  fleet,
  liveRun,
  ok,
  withCore,
  type LiveRun,
} from './goal-helpers.js';
import { cli } from './work-helpers.js';

const BRIEF = ['--task', 'Write the notes', '--done-when', 'notes.md exists'];

/** Hands in `fields` as `run`'s report, through the command's path. */
async function report(home: string, run: LiveRun, fields: ReportFields): Promise<void> {
  const checked = checkReport({
    summary: 'did it',
    outputs: 'none',
    unsure: 'none',
    next: 'none',
    ...fields,
  });
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  await withCore(home, (ledger) => recordReport(ledger, run.identity, checked.report, 'command'));
}

/** Ends `run` with `reason`, its task moved as ADR-0022's table says. */
async function end(home: string, run: LiveRun, reason: EndReason): Promise<void> {
  await withCore(home, async (ledger) => {
    const row = (await ledger.run(run.run))!;
    const reported = await ledger.report(run.run);
    const task = await endTask(ledger, row, reason, {
      report: reported
        ? { status: reported.status as 'done', outputs: reported.outputs }
        : undefined,
      interruptionsInARow: 2,
    });
    await ledger.endRun(run.run, { reason, ...(task ? { task } : {}) });
  });
}

/** A goal of yours with a task for `to` assigned by `by` (you by default), and a live run of it. */
async function taskRun(
  home: string,
  to: string,
  by?: LiveRun,
): Promise<{ goal: string; task: string; run: LiveRun }> {
  const goal = await addGoal(home, ['ship the api']);
  const task = await assign(home, [to, '--goal', goal.slice(-8), ...BRIEF], by?.env ?? {});
  const run = await liveRun(home, `person:${to}`, { task });
  return { goal, task, run };
}

async function stateOf(home: string, task: string): Promise<string | undefined> {
  return withCore(home, async (ledger) => (await ledger.task(task))?.state);
}

describe('requests (FR-10.18–FR-10.24, P06 point 0.11)', () => {
  it("ends the run's turn, shows in your inbox, and is yours only to answer", async () => {
    const home = await fleet(['ana']);
    const { task, run } = await taskRun(home, 'ana');
    const ledger = await core(home);
    const server = await PipeServer.start({ ledger });
    try {
      server.open(run.token, run.identity);
      const env = { ...run.env, [PIPE_ENV]: server.address };
      const asked = await ok(home, ['request', 'you', 'Which database?'], env);
      expect(asked).toContain('end your turn now');
      expect(server.requested(run.run)).toBeTruthy();
      const late = await cli(
        home,
        [
          'report',
          '--status',
          'done',
          '--summary',
          'x',
          '--outputs',
          'none',
          '--unsure',
          'none',
          '--next',
          'none',
        ],
        env,
      );
      expect(late.code).toBe(EXIT.refused);
      expect(late.stderr).toContain('raised a request');
    } finally {
      await server.stop();
      await ledger.close();
    }
    await end(home, run, 'waiting');
    expect(await stateOf(home, task)).toBe('waiting-decision');
    const inbox = await ok(home, ['inbox']);
    expect(inbox).toContain('request from person:ana');
    expect(inbox).toContain('Which database?');
    const request = await withCore(home, async (l) => (await l.requests({ task }))[0]!);
    expect(inbox).toContain(`${COMMAND} answer ${request.id.slice(-8)}`);
    expect(inbox).not.toContain('decide');
    // A run's decide on your request is refused and recorded.
    const other = await liveRun(home, 'person:ana');
    const refused = await cli(home, ['decide', request.id.slice(-8), 'postgres'], other.env);
    expect(refused.code).toBe(EXIT.refused);
    await withCore(home, async (l) => {
      expect((await l.history({ type: CALL_EVENTS.refused })).at(-1)?.body).toMatchObject({
        command: `decide ${request.id}`,
      });
    });
    // Yours to answer: the task is queued, the answer kept for its next run.
    await ok(home, ['decide', request.id.slice(-8), 'postgres', '--why', 'we run it already']);
    await withCore(home, async (l) => {
      expect((await l.task(task))?.state).toBe('queued');
      const answers = await l.answersFor(task);
      expect(answers.map((one) => [one.answer, one.why, one.answeredBy])).toEqual([
        ['postgres', 'we run it already', 'you'],
      ]);
    });
    expect(await ok(home, ['inbox'])).not.toContain('Which database?');
  });

  it("raises a needs-decision report's request to the assigner, or to whom --to names", async () => {
    const home = await fleet(['ana', 'bo']);
    const bo = await liveRun(home, 'person:bo');
    const first = await taskRun(home, 'ana', bo);
    await report(home, first.run, { status: 'needs-decision', unsure: 'Which port?' });
    await end(home, first.run, 'report');
    expect(await stateOf(home, first.task)).toBe('waiting-decision');
    await withCore(home, async (ledger) => {
      expect(await ledger.requests({ task: first.task })).toMatchObject([
        { addressee: 'person:bo', asker: 'person:ana', question: 'Which port?', state: 'open' },
      ]);
    });
    const boInbox = await ok(home, ['inbox'], (await liveRun(home, 'person:bo')).env);
    expect(boInbox).toContain('request from person:ana');
    const second = await taskRun(home, 'ana', bo);
    await report(home, second.run, {
      status: 'needs-decision',
      unsure: 'none',
      summary: 'Ship now?',
      to: 'you',
    });
    await withCore(home, async (ledger) => {
      expect(await ledger.requests({ task: second.task })).toMatchObject([
        { addressee: 'you', question: 'Ship now?' },
      ]);
    });
  });

  it('withdraws a request when its task is dropped or its goal cancelled', async () => {
    const home = await fleet(['ana']);
    const first = await taskRun(home, 'ana');
    await withCore(home, (ledger) =>
      ledger.as(runCaller(first.run.identity)).raiseRequest({ to: 'you', question: 'Q1?' }),
    );
    await end(home, first.run, 'stuck');
    await ok(home, ['task', first.task.slice(-8), 'drop']);
    const second = await taskRun(home, 'ana');
    await withCore(home, (ledger) =>
      ledger.as(runCaller(second.run.identity)).raiseRequest({ to: 'you', question: 'Q2?' }),
    );
    await end(home, second.run, 'waiting');
    await ok(home, ['goal', second.goal.slice(-8), 'cancel']);
    await withCore(home, async (ledger) => {
      expect((await ledger.requests({ task: first.task }))[0]?.state).toBe('withdrawn');
      expect((await ledger.requests({ task: second.task }))[0]?.state).toBe('withdrawn');
      expect(await ledger.inbox('you')).not.toContainEqual(
        expect.objectContaining({ kind: 'request' }),
      );
    });
  });
});

describe('reports that wait (FR-09.27, FR-09.29, ADR-0025 point 5)', () => {
  it('queues a task blocked on a request when it is answered; one blocked until a time waits', async () => {
    const home = await fleet(['ana', 'bo']);
    const asked = await ok(home, ['request', 'bo', 'Can I deploy?']);
    expect(asked).toContain('its answer comes to your inbox');
    const request = await withCore(
      home,
      async (l) => (await l.requests({ addressee: 'person:bo' }))[0]!,
    );
    const onRequest = await taskRun(home, 'ana');
    await report(home, onRequest.run, {
      status: 'blocked',
      waits_for: `request ${request.id.slice(-8)}`,
    });
    await end(home, onRequest.run, 'report');
    const onTime = await taskRun(home, 'ana');
    await report(home, onTime.run, { status: 'blocked', waits_for: 'time +2h' });
    await end(home, onTime.run, 'report');
    await withCore(home, async (ledger) => {
      expect((await ledger.task(onRequest.task))?.blockedOn).toEqual({
        kind: 'request',
        value: request.id,
      });
      const time = (await ledger.task(onTime.task))?.blockedOn;
      expect(time?.kind).toBe('time');
      expect(Date.parse(time!.value)).toBeGreaterThan(Date.now() + 3_600_000);
    });
    const bo = await liveRun(home, 'person:bo');
    await ok(home, ['decide', request.id.slice(-8), 'yes, after noon'], bo.env);
    expect(await stateOf(home, onRequest.task)).toBe('queued');
    expect(await stateOf(home, onTime.task)).toBe('blocked');
    // You asked outside a task: the answer is in your inbox.
    const inbox = await ok(home, ['inbox']);
    expect(inbox).toContain('answer from person:bo');
    expect(inbox).toContain('yes, after noon');
  });

  it('queues a task blocked on a message when its sender writes to its owner', async () => {
    const home = await fleet(['ana']);
    const { task, run } = await taskRun(home, 'ana');
    await report(home, run, { status: 'blocked', waits_for: 'message you' });
    await end(home, run, 'report');
    expect(await stateOf(home, task)).toBe('blocked');
    await ok(home, ['message', 'ana', 'The key is in the vault', '--task', task.slice(-8)]);
    expect(await stateOf(home, task)).toBe('queued');
    const bad = checkReport({
      status: 'done',
      summary: 's',
      outputs: 'none',
      unsure: 'none',
      next: 'none',
      waits_for: 'time soon',
    });
    expect(bad.ok).toBe(false);
  });

  it('moves an in-review task on merged or closed, and wakes its assigner on anything else', async () => {
    const home = await fleet(['ana']);
    const tasks: string[] = [];
    for (let n = 0; n < 3; n++) {
      const { task, run } = await taskRun(home, 'ana');
      await report(home, run, { status: 'done', outputs: `pr https://example.com/pr/${n}` });
      await end(home, run, 'report');
      expect(await stateOf(home, task)).toBe('in-review');
      tasks.push(task);
    }
    await withCore(home, async (ledger) => {
      await ledger.recordOutcome(tasks[0]!, 'merged');
      await ledger.recordOutcome(tasks[1]!, 'closed');
      await ledger.recordOutcome(tasks[2]!, 'conflict', { pr: 'https://example.com/pr/2' });
      expect((await ledger.task(tasks[0]!))?.state).toBe('done');
      expect((await ledger.task(tasks[1]!))?.state).toBe('dropped');
      expect((await ledger.task(tasks[2]!))?.state).toBe('in-review');
      expect(await ledger.runs(tasks[2]!)).toHaveLength(1);
      const items = (await ledger.inbox('you')).filter((item) => item.task === tasks[2]);
      expect(items.map((item) => item.kind)).toEqual(['report', 'notice']);
    });
    expect(await ok(home, ['inbox'])).toContain('outcome: conflict');
  });
});

describe('inbox items (ADR-0024, ADR-0026, P06 points 0.9 and 0.10)', () => {
  it('writes reports, notices and escalations for the assigner, urgent first', async () => {
    const home = await fleet(['ana']);
    const low = await addGoal(home, ['tidy up', '--priority', 'low']);
    const lowTask = await assign(home, ['ana', '--goal', low.slice(-8), ...BRIEF]);
    const lowRun = await liveRun(home, 'person:ana', { task: lowTask });
    await report(home, lowRun, { status: 'failed', summary: 'could not' });
    await end(home, lowRun, 'report');
    const urgent = await addGoal(home, ['fix prod', '--priority', 'urgent']);
    const urgentTask = await assign(home, ['ana', '--goal', urgent.slice(-8), ...BRIEF]);
    const urgentRun = await liveRun(home, 'person:ana', { task: urgentTask });
    const escalated = await ok(home, ['escalate', 'The prod key is missing'], urgentRun.env);
    expect(escalated).toContain('escalated to you');
    await end(home, urgentRun, 'stuck');
    await withCore(home, async (ledger) => {
      const items = await ledger.inbox('you');
      expect(items.map((item) => [item.kind, item.priority])).toEqual([
        ['escalation', 'urgent'],
        ['notice', 'urgent'],
        ['report', 'low'],
      ]);
    });
    const inbox = await ok(home, ['inbox']);
    expect(inbox).toContain('The prod key is missing');
    expect(inbox).toContain(`task ${urgentTask.slice(-8)} is awaiting-assigner`);
    expect((await cli(home, ['escalate', 'help'])).code).toBe(EXIT.refused);
    // The caches rebuild the same from history.
    const before = await withCore(home, (ledger) => ledger.inbox('you'));
    await ok(home, ['ledger', 'rebuild']);
    expect(await withCore(home, (ledger) => ledger.inbox('you'))).toEqual(before);
  });

  it("tells the planner when its goal's last task is final, and keeps a process's plain done", async () => {
    const home = await fleet(['ana', 'bo']);
    const bo = await liveRun(home, 'person:bo');
    const goal = await addGoal(home, ['ship the api'], bo.env);
    const task = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF], bo.env);
    const run = await liveRun(home, 'person:ana', { task });
    await report(home, run, { status: 'done' });
    await end(home, run, 'report');
    await withCore(home, async (ledger) => {
      const items = await ledger.inbox('person:bo');
      expect(items.map((item) => item.kind)).toEqual(['report', 'notice']);
      expect(items.every((item) => item.goal === goal)).toBe(true);
    });
  });

  it('sends messages to inboxes or with a task, and dismisses all but open requests', async () => {
    const home = await fleet(['ana']);
    const { task, run } = await taskRun(home, 'ana');
    const sent = await ok(home, ['message', 'ana', 'Mind the tests', '--task', task.slice(-8)]);
    expect(sent).toContain(`with task ${task.slice(-8)}'s run`);
    expect(await ok(home, ['message', 'ana', 'Hello'])).toContain("person:ana's inbox");
    await ok(home, ['message', 'you', 'Note to self']);
    await withCore(home, async (ledger) => {
      const items = await ledger.inbox('person:ana');
      expect(items.map((item) => [item.kind, item.route, item.sender])).toEqual([
        ['message', 'task', 'you'],
        ['message', null, 'you'],
      ]);
      const message = (await ledger.history({ type: INBOX_EVENTS.message })).at(-1)?.body;
      expect(message).toMatchObject({ door: 'cli', caller_class: 'local', to: 'you' });
    });
    const fromRun = await ok(home, ['message', 'you', 'Done soon'], run.env);
    expect(fromRun).toContain('your inbox');
    await ok(home, ['request', 'ana', 'Which branch?']);
    const items = await withCore(home, (ledger) => ledger.inbox('you'));
    expect(items.map((item) => item.kind)).toEqual(['message', 'message']);
    const own = await withCore(home, (ledger: Ledger) => ledger.inbox('person:ana'));
    const request = own.find((item) => item.kind === 'request')!;
    const anaRun = await liveRun(home, 'person:ana');
    const open = await cli(home, ['inbox', 'dismiss', request.id.slice(-8)], anaRun.env);
    expect(open.code).toBe(EXIT.refused);
    expect(open.stderr).toContain('open request');
    await ok(home, ['inbox', 'dismiss', items[0]!.id.slice(-8)]);
    expect(await withCore(home, (ledger) => ledger.inbox('you'))).toHaveLength(1);
    const notYours = await cli(home, ['inbox', 'dismiss', items[1]!.id.slice(-8)], anaRun.env);
    expect(notYours.code).toBe(EXIT.refused);
  });
});

describe('retire hands over work (FR-14.10, P06 point 0.24)', () => {
  it('passes what B had to A, its creator: tasks it assigned, goals it plans, requests to it', async () => {
    const home = await fleet(['ana', 'cy']);
    const ana = await liveRun(home, 'person:ana');
    await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku'], ana.env);
    const bo = await liveRun(home, 'person:bo');
    const goal = await addGoal(home, ['ship the api'], bo.env);
    const assigned = await assign(home, ['cy', '--goal', goal.slice(-8), ...BRIEF], bo.env);
    const owned = await assign(home, ['bo', '--goal', goal.slice(-8), ...BRIEF]);
    await ok(home, ['request', 'bo', 'Which port?']);
    await ok(home, ['message', 'bo', 'Hello']);
    await ok(home, ['retire', 'person', 'bo']);
    await withCore(home, async (ledger) => {
      expect((await ledger.task(assigned))?.assigner).toBe('person:ana');
      expect(await ledger.task(owned)).toMatchObject({
        state: 'awaiting-assigner',
        owner: 'person:bo',
      });
      expect((await ledger.goal(goal))?.planner).toBe('person:ana');
      expect((await ledger.requests({ state: 'open' }))[0]?.addressee).toBe('person:ana');
      const items = await ledger.inbox('person:ana');
      expect(items.map((item) => item.kind).sort()).toEqual(['message', 'request']);
      // Its own task went back to its assigner, you.
      expect((await ledger.inbox('you')).map((item) => [item.kind, item.task])).toContainEqual([
        'notice',
        owned,
      ]);
      expect(await ledger.inbox('person:bo')).toEqual([]);
    });
  });
});

describe('a decision answers the stuck reports (R04 M8)', () => {
  async function blockedWithItem(): Promise<{ home: string; task: string }> {
    const home = await fleet(['ana']);
    const { task, run } = await taskRun(home, 'ana');
    await report(home, run, { status: 'blocked', waits_for: 'time +2h' });
    await end(home, run, 'report');
    const reports = await withCore(home, async (ledger) =>
      (await ledger.inbox('you')).filter((item) => item.kind === 'report' && item.task === task),
    );
    expect(reports).toHaveLength(1);
    return { home, task };
  }
  const left = (home: string, task: string) =>
    withCore(home, async (ledger) =>
      (await ledger.inbox('you')).filter((item) => item.kind === 'report' && item.task === task),
    );

  it('retry dismisses the blocked report, and the row stays', async () => {
    const { home, task } = await blockedWithItem();
    await ok(home, ['task', task.slice(-8), 'retry']);
    expect(await left(home, task)).toEqual([]);
  });

  it('drop dismisses it too, and another task keeps its own', async () => {
    const { home, task } = await blockedWithItem();
    const other = await taskRun(home, 'ana');
    await report(home, other.run, { status: 'blocked', waits_for: 'time +2h' });
    await end(home, other.run, 'report');
    await ok(home, ['task', task.slice(-8), 'drop']);
    expect(await left(home, task)).toEqual([]);
    expect(await left(home, other.task)).toHaveLength(1);
  });
});
