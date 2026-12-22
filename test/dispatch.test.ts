// P06 phase 8: the dispatcher (ADR-0027; FR-03.09, FR-03.11, FR-03.15, FR-09.14–FR-09.18,
// FR-11.05, FR-13.12, FR-13.13, FR-13.18, FR-13.19; P06 points 0.15, 0.16, 0.23): one pass,
// `dispatch(now)`, tested without the daemon loop. Most tests start runs as the dispatcher's
// `start` would, without an agent tool; one goes through `start.ts` with the fake tool.
import { appendFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { ModHost } from '../src/host/client.js';
import { QUOTA_EVENTS, type Ledger, type TaskRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { agentOfOwner } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, fleet, liveRun, ok } from './goal-helpers.js';
import { cli, folder } from './work-helpers.js';

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

function settings(toolStartRate: number): Settings {
  return { ...DEFAULT_SETTINGS, runs: { ...DEFAULT_SETTINGS.runs, toolStartRate } };
}

/** The ledger as the harness, closed after the test. */
async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  open.push(ledger);
  return ledger;
}

/**
 * Dispatcher deps whose `start` begins a run the way `start.ts` would, with no agent tool: the run
 * stays `running`, its pool's gate taken when it's the pool's probe.
 */
function deps(home: string, ledger: Ledger, rate = 20, clock?: () => number): DispatchDeps {
  return {
    home,
    homedir: homedir(),
    env: process.env,
    settings: settings(rate),
    ledger,
    host: {} as never,
    receiver: {} as never,
    loader: new PartsLoader({ home }),
    ...(clock ? { clock } : {}),
    start: async ({ task, lane, why, probe }) => {
      const { agent, kind } = agentOfOwner(task.owner!);
      const run = await ledger.startRun({
        task: task.id,
        lane: lane ?? task.lane!,
        kind,
        agent,
        why: why ?? 'test',
        effort: 'low',
        ...(probe ? { probe } : {}),
      });
      return { run, done: Promise.resolve() };
    },
  };
}

/** Both lanes of the goal fleet found installed. */
async function installed(ledger: Ledger, lanes = ['claude-code/haiku', 'codex/luna']) {
  await ledger.setLaneStates(lanes.map((lane) => ({ lane, installed: true })));
}

/** `n` tasks for `to` in `goal`, oldest first. */
async function tasks(home: string, goal: string, to: string, n: number, lane?: string) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    ids.push(
      await assign(home, [
        to,
        '--goal',
        goal,
        '--task',
        `task ${i}`,
        '--done-when',
        'done',
        ...(lane ? ['--lane', lane] : []),
      ]),
    );
  }
  return ids;
}

describe('the start rate (FR-11.05, P06 point 0.16)', () => {
  it('starts a burst of ten no faster than its tool’s rate, counting a check run from elsewhere', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['burst']);
    await tasks(home, goal, 'ana', 10);
    const ledger = await harness(home);
    await installed(ledger);
    // A test task another process started on the tool a moment ago uses up one of this minute's
    // three; the ones on another tool don't.
    for (const lane of ['claude-code/haiku', 'codex/luna', 'codex/luna']) {
      const check = await ledger.createTask({ kind: 'check', title: 'check', lane });
      await ledger.startRun({ task: check.id, lane, kind: 'check', why: 'check', effort: 'low' });
    }
    let now = Date.now();
    const first = await dispatch(deps(home, ledger, 3, () => now));
    expect(first.started).toHaveLength(2);
    expect(first.held).toHaveLength(8);
    expect(first.held.every((one) => /at most 3/.test(one.why))).toBe(true);
    // The daemon wakes when the oldest start is a minute old.
    expect(first.nextAt).toBeLessThanOrEqual(now + 60_000);
    expect((await dispatch(deps(home, ledger, 3, () => now))).started).toHaveLength(0);
    now += 61_000;
    expect((await dispatch(deps(home, ledger, 3, () => now))).started).toHaveLength(3);
  });
});

describe('the checks at the start (ADR-0027 points 2–4)', () => {
  it('a person with max_parallel = 2 and five helpers gets no third run across all six', async () => {
    const home = await fleet(['boss']);
    const asBoss = (await liveRun(home, 'person:boss')).env;
    for (const helper of ['h1', 'h2', 'h3', 'h4', 'h5']) {
      await ok(home, ['create', 'person', helper, '--lane', 'claude-code/haiku'], asBoss);
    }
    await ok(home, ['limit', 'set', 'boss', 'max_parallel', '2']);
    const goal = await addGoal(home, ['team work']);
    for (const name of ['boss', 'h1', 'h2', 'h3', 'h4', 'h5']) await tasks(home, goal, name, 1);
    const ledger = await harness(home);
    await installed(ledger);
    const result = await dispatch(deps(home, ledger));
    expect(result.started).toHaveLength(2);
    expect(result.held).toHaveLength(4);
    expect(result.held[0]?.why).toMatch(/max_parallel/);
    expect((await dispatch(deps(home, ledger))).started).toHaveLength(0);
  });

  it("counts a helper's usage toward its creator's budget; the task waits and its assigner is alerted", async () => {
    const home = await fleet(['boss']);
    appendFileSync(
      path.join(home, 'lanes.toml'),
      '\n[pools.claude-plan]\nspare_threshold = 70\n\n[[pools.claude-plan.windows]]\nperiod = "5h"\nsource = "default"\nquota_estimate = 1000\n',
    );
    const asBoss = (await liveRun(home, 'person:boss')).env;
    await ok(home, ['create', 'person', 'h1', '--lane', 'claude-code/haiku'], asBoss);
    await ok(home, ['limit', 'set', 'boss', 'budget', '40']);
    const goal = await addGoal(home, ['spend']);
    const [earlier, next] = await tasks(home, goal, 'h1', 2);
    const ledger = await harness(home);
    await installed(ledger);
    const run = await ledger.startRun({
      task: earlier!,
      lane: 'claude-code/haiku',
      kind: 'task',
      agent: 'person:h1',
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: run.id,
        task: earlier!,
        lane: 'claude-code/haiku',
        pool: 'claude-plan',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 500 },
      },
    });
    await ledger.endRun(run.id, { reason: 'report', task: 'awaiting-assigner' });
    const result = await dispatch(deps(home, ledger));
    expect(result.started).toEqual([]);
    expect(result.waiting).toEqual([
      { task: next, why: expect.stringMatching(/budget = 40 on person:boss/) as unknown },
    ]);
    expect((await ledger.task(next!))?.state).toBe('waiting-quota');
    const alerts = (await ledger.inbox('you')).filter((item) => item.kind === 'alert');
    expect(alerts.map((item) => item.task)).toEqual([next]);
  });

  it('refuses a start a limit tightened after assign no longer allows, once (FR-09.18)', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['tighten']);
    const [id] = await tasks(home, goal, 'ana', 1);
    await ok(home, ['limit', 'set', 'ana', 'allowed_lanes', 'codex/luna']);
    const ledger = await harness(home);
    await installed(ledger);
    const result = await dispatch(deps(home, ledger));
    expect(result.refused).toEqual([
      {
        task: id,
        why: expect.stringMatching(/claude-code\/haiku isn't one the assignee may use/) as unknown,
      },
    ]);
    expect(result.started).toEqual([]);
    expect((await ledger.task(id!))?.state).toBe('awaiting-assigner');
    const again = await dispatch(deps(home, ledger));
    expect([again.started, again.refused]).toEqual([[], []]);
    expect(await ledger.runs(id!)).toHaveLength(1);
  });

  it('starts nothing while there is nothing to do: no goal, message or due process (NFR-02)', async () => {
    const home = await fleet(['ana', 'bo']);
    const ledger = await harness(home);
    await installed(ledger);
    for (let cycle = 0; cycle < 3; cycle++) {
      expect((await dispatch(deps(home, ledger))).started).toEqual([]);
    }
    expect(await ledger.allRuns()).toEqual([]);
  });

  it('starts nothing under a stop --all hold', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['held']);
    await tasks(home, goal, 'ana', 1);
    const ledger = await harness(home);
    await installed(ledger);
    await ledger.append({ type: 'hold.set', body: { by: 'you' } });
    const result = await dispatch(deps(home, ledger));
    expect(result.hold).toMatch(/stop --all by you/);
    expect(result.started).toEqual([]);
  });
});

describe('queue order (ADR-0027, P06 point 0.15)', () => {
  it('starts an urgent task before an older normal one', async () => {
    const home = await fleet(['ana']);
    const normal = await addGoal(home, ['normal work']);
    const urgent = await addGoal(home, ['urgent work', '--priority', 'urgent']);
    await tasks(home, normal, 'ana', 1);
    const [first] = await tasks(home, urgent, 'ana', 1);
    const ledger = await harness(home);
    await installed(ledger);
    const result = await dispatch(deps(home, ledger, 1));
    expect(result.started.map((one) => one.task)).toEqual([first]);
  });

  it('lets two goals of one priority take turns', async () => {
    const home = await fleet(['ana']);
    const a = await addGoal(home, ['goal a']);
    const b = await addGoal(home, ['goal b']);
    const [a1, a2] = await tasks(home, a, 'ana', 2);
    const [b1, b2] = await tasks(home, b, 'ana', 2);
    const ledger = await harness(home);
    await installed(ledger);
    const result = await dispatch(deps(home, ledger, 4));
    expect(result.started.map((one) => one.task)).toEqual([a1, b1, a2, b2]);
  });

  it('queues a blocked task whose time has come, and starts it', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['later']);
    const [id] = await tasks(home, goal, 'ana', 1);
    const ledger = await harness(home);
    await installed(ledger);
    const run = await ledger.startRun({
      task: id!,
      lane: 'claude-code/haiku',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
    });
    await ledger.endRun(run.id, {
      reason: 'report',
      task: 'blocked',
      waits: { kind: 'time', value: '2000-01-01T00:00:00.000Z' },
    });
    const result = await dispatch(deps(home, ledger));
    expect(result.started.map((one) => one.task)).toEqual([id]);
  });
});

describe('quota (FR-13.12, FR-13.13, FR-13.18)', () => {
  it('a probing pool starts one run, urgent first; the others wait for it', async () => {
    const home = await fleet(['ana']);
    const normal = await addGoal(home, ['normal']);
    const urgent = await addGoal(home, ['urgent', '--priority', 'urgent']);
    const older = await tasks(home, normal, 'ana', 2);
    const [hot] = await tasks(home, urgent, 'ana', 1);
    const ledger = await harness(home);
    await ledger.setLaneStates([
      { lane: 'claude-code/haiku', installed: true },
      { lane: 'codex/luna', installed: false },
    ]);
    await ledger.setPool({
      pool: 'claude-plan',
      event: QUOTA_EVENTS.threshold,
      state: 'out',
      lanes: ['claude-code/haiku'],
      until: '2000-01-01T00:00:00.000Z',
    });
    const result = await dispatch(deps(home, ledger));
    expect(result.started.map((one) => one.task)).toEqual([hot]);
    expect((await ledger.poolStates()).get('claude-plan')).toMatchObject({
      state: 'probing',
      probeRun: result.started[0]!.run,
    });
    expect(result.held.map((one) => one.task).sort()).toEqual([...older].sort());
    for (const id of older) expect((await ledger.task(id))?.state).toBe('queued');
  });

  it('an urgent task with no lane left asks you, and decide … use <lane> starts it there', async () => {
    const home = await fleet([]);
    appendFileSync(
      path.join(home, 'lanes.toml'),
      '\n[lanes."x/strong"]\ntool = "x"\nmodel = "strong"\nvendor = "xco"\npool = "x-plan"\ntier = "strong"\n',
    );
    await ok(home, ['create', 'person', 'dee', '--lane', 'x/strong']);
    const goal = await addGoal(home, ['now', '--priority', 'urgent']);
    const [id] = await tasks(home, goal, 'dee', 1);
    const ledger = await harness(home);
    await installed(ledger, ['claude-code/haiku', 'codex/luna', 'x/strong']);
    await ledger.setPool({
      pool: 'x-plan',
      event: QUOTA_EVENTS.threshold,
      state: 'out',
      lanes: ['x/strong'],
      until: '2999-01-01T00:00:00.000Z',
    });
    const first = await dispatch(deps(home, ledger));
    expect(first.waiting.map((one) => one.task)).toEqual([id]);
    expect(first.asked).toHaveLength(1);
    const request = (await ledger.request(first.asked[0]!))!;
    expect(request.addressee).toBe('you');
    expect(request.question).toMatch(/"use claude-code\/haiku", "use codex\/luna"/);
    // Asked once while it waits.
    expect((await dispatch(deps(home, ledger))).asked).toEqual([]);
    const decided = await cli(home, ['decide', request.id, 'use codex/luna']);
    expect(decided.code, decided.stderr).toBe(0);
    const task = (await ledger.task(id!)) as TaskRow;
    expect([task.state, task.lane]).toEqual(['queued', 'codex/luna']);
    const second = await dispatch(deps(home, ledger));
    expect(second.started).toEqual([expect.objectContaining({ task: id, lane: 'codex/luna' })]);
  });

  it('puts a task with no lane left in waiting-quota, and queues it again when quota is back', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['wait']);
    const [id] = await tasks(home, goal, 'ana', 1);
    const ledger = await harness(home);
    await ledger.setLaneStates([
      { lane: 'claude-code/haiku', installed: true },
      { lane: 'codex/luna', installed: false },
    ]);
    const out = (until: string) =>
      ledger.setPool({
        pool: 'claude-plan',
        event: QUOTA_EVENTS.threshold,
        state: 'out',
        lanes: ['claude-code/haiku'],
        until,
      });
    await out('2999-01-01T00:00:00.000Z');
    const first = await dispatch(deps(home, ledger));
    expect(first.waiting.map((one) => one.task)).toEqual([id]);
    expect(first.asked).toEqual([]);
    expect((await ledger.task(id!))?.state).toBe('waiting-quota');
    await ledger.setPool({
      pool: 'claude-plan',
      event: QUOTA_EVENTS.reset,
      state: 'ready',
      lanes: ['claude-code/haiku'],
    });
    const second = await dispatch(deps(home, ledger));
    expect(second.started.map((one) => one.task)).toEqual([id]);
  });
});

describe('through start.ts (P06 phases 6 and 8)', () => {
  const servers: { pipe: PipeServer; host: ModHost }[] = [];
  afterEach(async () => {
    for (const { pipe, host } of servers.splice(0)) {
      await pipe.stop();
      await host.stop();
    }
  });

  it("starts a person's queued task with the fake tool, which ends done", async () => {
    const home = await folder();
    addFakeTool(home);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['real start']);
    const [id] = await tasks(home, goal, 'ana', 1);
    writeFileSync(path.join(home, 'persons', 'ana', 'person.md'), 'ANA\n');
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'fake/report', installed: true }]);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    servers.push({ pipe, host });
    const real: DispatchDeps = { ...deps(home, ledger), host, receiver: pipe };
    delete real.start;
    const result = await dispatch(real);
    expect(result.started.map((one) => one.task)).toEqual([id]);
    await Promise.all(result.done);
    expect((await ledger.task(id!))?.state).toBe('done');
  });
});
