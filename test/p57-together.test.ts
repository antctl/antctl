// P57 phase 2: agents together. A parent ends its turn and is queued again by news of its helpers;
// `--stay` lasts until the goal ends; who else is on is said; and two that only talk are stopped.
// Covers FR-09.40, FR-10.32.
import { describe, expect, it } from 'vitest';
import { scanWakes } from '../src/daemon/wake.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { taskAfterEnd } from '../src/runs/end.js';
import { othersOn } from '../src/runs/kept.js';
import { newsLines, restingTask, wakeRested } from '../src/runs/rest.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addGoal, assign, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';

const BRIEF = ['--task', 'x', '--done-when', 'y'];

/** Ends `run` of `task` resting on what it said it waits for, as the runner does. */
async function rest(ledger: Ledger, run: string): Promise<void> {
  const value = (await ledger.restsOf(run)).join(',');
  await ledger.endRun(run, {
    reason: 'waiting',
    task: 'blocked',
    waits: { kind: 'helpers', value },
  });
}

/** A run of `task` that ends with its task given up to its assigner. */
async function stuck(ledger: Ledger, task: string): Promise<void> {
  const run = await ledger.startRun({
    task,
    kind: 'task',
    lane: 'claude-code/haiku',
    why: 'test',
    effort: 'low',
    agent: 'person:bo',
  });
  await ledger.endRun(run.id, { reason: 'stuck', task: 'awaiting-assigner' });
}

describe('antctl wait --end-turn (P57)', () => {
  it('blocks the parent on its helpers, and queues it as soon as one has news', async () => {
    const home = await fleet(['ana', 'bo']);
    const parent = await assign(home, ['ana', '--task', 'lead']);
    const run = await liveRun(home, 'person:ana', { task: parent });
    const helper = await assign(home, ['bo', '--part-of', parent, ...BRIEF], run.env);
    const said = await ok(home, ['wait', helper.slice(-8), '--end-turn'], run.env);
    expect(said).toContain('end your turn now');
    await withCore(home, async (ledger) => {
      expect(await ledger.restsOf(run.run)).toEqual([`task:${helper}`]);
      await rest(ledger, run.run);
      expect((await ledger.task(parent))?.blockedOn?.kind).toBe('helpers');
      // Nothing new: it stays where it is, and costs nothing.
      expect(await wakeRested(ledger)).toEqual([]);
      await stuck(ledger, helper);
      // The helper's end is the parent's to read, not a wake-up of its own.
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      expect(scan.ready).toEqual([]);
      expect(await wakeRested(ledger)).toEqual([parent]);
      expect((await ledger.task(parent))?.state).toBe('queued');
      expect((await newsLines(ledger, [`task:${helper}`], parent))[0]).toContain('your decision');
    });
  });

  it('says so at once when there is news already, and is for agents with a task only', async () => {
    const home = await fleet(['ana', 'bo']);
    const parent = await assign(home, ['ana', '--task', 'lead']);
    const run = await liveRun(home, 'person:ana', { task: parent });
    const helper = await assign(home, ['bo', '--part-of', parent, ...BRIEF], run.env);
    await withCore(home, (ledger) => stuck(ledger, helper));
    expect(await ok(home, ['wait', helper, '--end-turn'], run.env)).toContain('news already');
    expect(await withCore(home, (ledger) => ledger.restsOf(run.run))).toEqual([]);
    expect((await cli(home, ['wait', helper, '--end-turn'])).code).not.toBe(0);
  });

  it("leaves a request's end as it was: a waiting run without helpers waits for a decision", () => {
    const facts = {
      kind: 'task',
      reason: 'waiting',
      interruptedBefore: 0,
      interruptionsInARow: 2,
    } as const;
    expect(taskAfterEnd(facts)).toBe('waiting-decision');
    expect(taskAfterEnd({ ...facts, rests: true })).toBe('blocked');
  });
});

describe('agents that are on together (P57)', () => {
  it('stay until the goal ends, and are told of each other', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship']);
    for (const name of ['ana', 'bo']) {
      await ok(home, ['assign', name, '--goal', goal, '--stay', ...BRIEF]);
    }
    await withCore(home, async (ledger) => {
      const kept = await ledger.kept();
      expect(kept.map((one) => [one.agent, one.goal, one.until])).toEqual([
        ['person:ana', goal, 'goal'],
        ['person:bo', goal, 'goal'],
      ]);
      const others = (await othersOn(ledger, kept[0]!)).join('\n');
      expect(others).toContain('- bo');
      expect(others).toContain(`--goal ${goal.slice(-8)}`);
    });
    // Turned on by hand, it stays: the goal's end no longer ends it.
    await ok(home, ['on', 'ana', '--goal', goal]);
    expect((await withCore(home, (ledger) => ledger.kept()))[0]?.until).toBe('off');
  });

  it('refuses --stay for a model, a process or with --fresh, and leaves nobody on', async () => {
    const home = await fleet(['ana']);
    const bare = ['assign', '--bare', '--lane', 'claude-code/haiku', '--stay', '--task', 'x'];
    expect((await cli(home, bare)).code).not.toBe(0);
    expect((await cli(home, ['assign', 'ana', '--stay', '--fresh', '--task', 'x'])).code).not.toBe(
      0,
    );
    expect(await withCore(home, (ledger) => ledger.kept())).toEqual([]);
  });

  it('waits for an answer: the answer comes with its next run, not as a wake-up', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship']);
    const task = await assign(home, ['ana', '--goal', goal, '--stay', ...BRIEF]);
    await ok(home, ['on', 'bo', '--goal', goal]);
    const ana = await liveRun(home, 'person:ana', { task });
    await ok(home, ['message', 'bo', 'which one?', '--goal', goal, '--end-turn'], ana.env);
    const bo = await liveRun(home, 'person:bo');
    await withCore(home, async (ledger) => {
      expect(await ledger.restsOf(ana.run)).toEqual(['from:person:bo']);
      await ledger.keptRun((await ledger.kept())[0]!, ana.run);
      await rest(ledger, ana.run);
      expect(await wakeRested(ledger)).toEqual([]);
    });
    await ok(home, ['message', 'ana', 'the blue one', '--goal', goal], bo.env);
    await withCore(home, async (ledger) => {
      const kept = (await ledger.kept())[0]!;
      expect(await restingTask(ledger, kept)).toBe(task);
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now());
      expect(scan.ready.map((one) => one.person)).not.toContain('ana');
      expect(await wakeRested(ledger)).toEqual([task]);
    });
  });

  it('are stopped, and you are asked, after too many messages with nothing done', async () => {
    const home = await fleet(['ana', 'bo']);
    await ok(home, ['on', 'ana']);
    await ok(home, ['on', 'bo']);
    const ana = await liveRun(home, 'person:ana');
    const bo = await liveRun(home, 'person:bo');
    const settings = { ...DEFAULT_SETTINGS, watch: { ...DEFAULT_SETTINGS.watch, talkTurns: 4 } };
    const talk = async (): Promise<void> => {
      await ok(home, ['message', 'bo', 'hm'], ana.env);
      await ok(home, ['message', 'ana', 'hm'], bo.env);
    };
    const states = () =>
      withCore(home, async (ledger) => {
        await scanWakes({ ledger, settings }, Date.now());
        return (await ledger.kept()).map((one) => one.state);
      });
    await talk();
    await talk();
    expect(await states()).toEqual(['on', 'on']);
    await talk();
    expect(await states()).toEqual(['sleeping', 'sleeping']);
    expect(await ok(home, ['inbox'])).toContain('6 messages with no task, report or file change');
    // On again, it counts from anew.
    await ok(home, ['on', 'ana']);
    await ok(home, ['on', 'bo']);
    expect(await states()).toEqual(['on', 'on']);
  });
});
