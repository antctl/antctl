// P57 phase 1: a person that stays on. Which kept conversation a task, a message or an answer goes to,
// one thing at a time and nothing asleep, its end with its goal or its person, and the commands.
// Covers FR-09.38, FR-09.39.
import { describe, expect, it } from 'vitest';
import { QUOTA_EVENTS } from '../src/ledger/ledger.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import { endKept, keptOfTask, keptWait } from '../src/runs/kept.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { scanWakes } from '../src/daemon/wake.js';
import { addGoal, assign, fleet, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';

const ANA = 'person:ana' as const;
const BRIEF = ['--task', 'x', '--done-when', 'y'];

describe('antctl on, sleep and off (P57)', () => {
  it('keeps one conversation per person and goal, and one outside goals', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship']);
    expect(await ok(home, ['on', 'ana'])).toContain('ana is on');
    expect(await ok(home, ['on', 'ana'])).toContain('on already');
    await ok(home, ['on', 'ana', '--goal', goal]);
    expect(await withCore(home, (ledger) => ledger.kept())).toHaveLength(2);
    expect(await ok(home, ['status', '--all'])).toMatch(/ana: on, waiting; 0 turns/);
    // Two places: which one has to be said.
    expect((await cli(home, ['off', 'ana'])).code).not.toBe(0);
    await ok(home, ['off', 'ana', '--goal', goal]);
    expect(await ok(home, ['sleep', 'ana'])).toContain('sleeps');
    expect(await ok(home, ['status', '--all'])).toMatch(/ana: sleeps/);
    expect(await ok(home, ['on', 'ana'])).toContain('on again');
    await ok(home, ['off', 'ana']);
    expect(await withCore(home, (ledger) => ledger.kept())).toEqual([]);
    expect((await cli(home, ['off', 'ana'])).stderr).toContain("isn't on");
  });

  it('refuses a process, a retired person and one that is not there', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['retire', 'person', 'ana']);
    expect((await cli(home, ['on', 'ana'])).stderr).toContain('retired');
    expect((await cli(home, ['on', 'nobody'])).code).not.toBe(0);
  });
});

describe('what goes to a kept conversation (P57)', () => {
  it("a goal's tasks to the one of that goal, a one-off task to the one outside goals, a fresh one to none", async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship']);
    await ok(home, ['on', 'ana']);
    const oneOff = await assign(home, ['ana', '--task', 'x']);
    const fresh = await assign(home, ['ana', '--task', 'x', '--fresh']);
    const inGoal = await assign(home, ['ana', '--goal', goal, ...BRIEF]);
    await withCore(home, async (ledger) => {
      const of = async (id: string) => (await keptOfTask(ledger, (await ledger.task(id))!))?.goal;
      expect(await of(oneOff)).toBeNull();
      expect(await of(fresh)).toBeUndefined();
      expect(await of(inGoal)).toBeUndefined();
    });
    await ok(home, ['on', 'ana', '--goal', goal]);
    await withCore(home, async (ledger) => {
      expect((await keptOfTask(ledger, (await ledger.task(inGoal))!))?.goal).toBe(goal);
    });
  });

  it('a message at once, one thing at a time, and nothing while it sleeps', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship']);
    // On only in the goal: a message about no goal goes there too.
    await ok(home, ['on', 'ana', '--goal', goal]);
    await ok(home, ['message', 'ana', 'hello']);
    await ok(home, ['message', 'bo', 'hello']);
    await withCore(home, async (ledger) => {
      const scan = () => scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now());
      // bo isn't on: its window is still open.
      const { ready } = await scan();
      expect(ready.map((one) => one.person)).toEqual(['ana']);
      expect(ready[0]!.kept?.goal).toBe(goal);

      const run = await ledger.startRun({
        kind: 'wake',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: ANA,
      });
      await ledger.keptRun((await ledger.kept())[0]!, run.id);
      expect(await keptWait(ledger, (await ledger.kept())[0]!)).toContain('busy');
      expect((await scan()).ready).toEqual([]);
      await ledger.endRun(run.id, { reason: 'finished' });
      expect((await scan()).ready).toHaveLength(1);
    });
    await ok(home, ['sleep', 'ana']);
    await withCore(home, async (ledger) => {
      const { ready } = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now());
      expect(ready).toEqual([]);
    });
  });
});

describe('its end (P57)', () => {
  it('comes with its goal when it was kept for the goal only, and with its person', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship']);
    await withCore(home, async (ledger) => {
      for (const [agent, until] of [
        ['person:ana', 'goal'],
        ['person:bo', 'off'],
      ] as const) {
        await ledger.turnOn({ agent, goal, project: null, until });
      }
    });
    await ok(home, ['goal', goal, 'cancel', '--why', 'enough']);
    const end = () =>
      withCore(home, (ledger) => endKept({ ledger, home, remove: () => Promise.resolve() }));
    expect(await end()).toEqual(['person:ana: its goal ended']);
    await ok(home, ['retire', 'person', 'bo']);
    expect(await end()).toEqual(['person:bo: the person is retired']);
  });
});

describe('the totals a resumed session counts from (FR-18.47)', () => {
  it('are the newest of its conversation, whichever run left them', async () => {
    const home = await fleet(['ana']);
    await withCore(home, async (ledger) => {
      const turn = async (session: string, input?: number): Promise<string> => {
        const lane = 'claude-code/haiku';
        const run = await ledger.startRun({
          kind: 'wake',
          lane,
          why: 'test',
          effort: 'low',
          agent: ANA,
        });
        await ledger.setRunSession(run.id, session);
        await ledger.append({
          type: QUOTA_EVENTS.usage,
          body: {
            run: run.id,
            lane,
            pool: 'claude-plan',
            unit: 'tokens',
            source: input === undefined ? 'estimated' : 'reported',
            amounts: { input: input ?? 1 },
            ...(input === undefined ? {} : { totals: { input } }),
          },
        });
        await ledger.endRun(run.id, { reason: 'finished' });
        return run.id;
      };
      const first = await turn('one', 100);
      await turn('one', 150);
      await turn('two', 900);
      // Stopped before its tool said what it used.
      const stopped = await turn('one');
      expect(await ledger.usageTotals(first)).toEqual({ input: 150 });
      expect(await ledger.usageTotals(stopped)).toEqual({ input: 150 });
    });
  });
});

describe("Claude Code's use in a resumed session", () => {
  const turn = (own: number[], all: number[], cost: number) => ({
    code: 0,
    stdout: JSON.stringify({
      type: 'result',
      total_cost_usd: cost,
      usage: {
        input_tokens: own[0],
        output_tokens: own[1],
        cache_read_input_tokens: own[2],
        cache_creation_input_tokens: own[3],
      },
      modelUsage: {
        haiku: {
          inputTokens: all[0],
          outputTokens: all[1],
          cacheReadInputTokens: all[2],
          cacheCreationInputTokens: all[3],
        },
      },
    }),
    stderr: '',
    signal: null,
    timedOut: false,
    ms: 1,
  });

  it('counts only the turn when the tool gives the running total of the session', () => {
    const none = { files: [], outputs: {} } as never;
    const first = claude.parseUsage(turn([2, 4, 100, 50], [2, 4, 100, 50], 1), none, null)!;
    expect(first.amounts).toMatchObject({ input: 2, output: 4, cache_read: 100, cache_write: 50 });
    const second = claude.parseUsage(
      turn([2, 8, 150, 5], [4, 12, 250, 55], 1.5),
      none,
      first.totals!,
    )!;
    expect(second.amounts).toEqual({
      input: 2,
      output: 8,
      cache_read: 150,
      cache_write: 5,
      cost_usd: 0.5,
    });
    // A version that gives the turn alone is taken as it is.
    const alone = claude.parseUsage(turn([2, 8, 90, 5], [2, 8, 90, 5], 1), none, first.totals!)!;
    expect(alone.amounts).toMatchObject({ output: 8, cache_read: 90 });
  });
});
