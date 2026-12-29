// P10 phase 3: fallbacks, waiting, escalation and reset checks (FR-13.02, FR-13.10–FR-13.13,
// FR-13.18; ADR-0030 points 6, 8, 10; P10 points 0.8 and 0.9): a run that hits its limit goes on
// on the next fallback by itself, the new run naming the lanes it skipped; a task with no fallback
// shows what it waits for and restarts urgent first; the urgent question asked once and withdrawn;
// the move-up line after two failures, never a higher effort by itself; the daemon's reset checks
// at the back-off steps only, through the tool's quota report where it has one.
import { appendFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { ModHost } from '../src/host/client.js';
import { QUOTA_EVENTS, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { afterPoolRun } from '../src/quota/pools.js';
import { checkReport, type ReportFields } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { agentOfOwner } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { localTime } from '../src/ui/ago.js';
import { addFakeTool, quotaFile } from './fake-adapter.js';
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
import { cli, folder } from './work-helpers.js';

const MINUTE = 60_000;
const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  open.push(ledger);
  return ledger;
}

function settings(startRate = 20): Settings {
  return {
    ...DEFAULT_SETTINGS,
    runs: {
      ...DEFAULT_SETTINGS.runs,
      toolStartRate: startRate,
      turnTimeoutMs: 10_000,
      startTimeoutMs: 5_000,
    },
  };
}

/** Dispatcher deps whose `start` begins a run with no agent tool, as `start.ts` would. */
function stub(home: string, ledger: Ledger, options: { rate?: number; clock?: () => number } = {}) {
  const deps: DispatchDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: settings(options.rate),
    ledger,
    host: {} as never,
    receiver: {} as never,
    loader: new PartsLoader({ home }),
    ...(options.clock ? { clock: options.clock } : {}),
    start: async ({ task, lane, why, probe, skipped }) => {
      const { agent, kind } = agentOfOwner(task.owner!);
      const run = await ledger.startRun({
        task: task.id,
        lane: lane ?? task.lane!,
        kind,
        agent,
        why: why ?? 'test',
        effort: task.effort ?? 'medium',
        ...(probe ? { probe } : {}),
        ...(skipped ? { skipped } : {}),
      });
      return { run, done: Promise.resolve() };
    },
  };
  return deps;
}

describe('fallbacks in full (FR-13.10, FR-13.11)', () => {
  it('goes on on the next fallback with no input, the new run naming the lanes it skipped', async () => {
    const home = await folder();
    addFakeTool(home);
    // A second plan, its lane of the same tier as the one that runs out.
    appendFileSync(
      path.join(home, 'lanes.toml'),
      '\n[lanes."fake/report-b"]\ntool = "fake"\nmodel = "report"\nvendor = "fakeco"\npool = "fake-b"\ntier = "mid"\n',
    );
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/limit']);
    const goal = await addGoal(home, ['fall back']);
    const task = await assign(home, ['ana', '--goal', goal, '--task', 'go', '--done-when', 'gone']);
    const ledger = await harness(home);
    await ledger.setLaneStates([
      { lane: 'fake/limit', installed: true },
      { lane: 'fake/report-b', installed: true },
    ]);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    open.push({ close: () => pipe.stop() }, { close: () => host.stop() });
    const deps: DispatchDeps = { ...stub(home, ledger), host, receiver: pipe };
    delete deps.start;
    const first = await dispatch(deps);
    expect(first.started.map((one) => one.lane)).toEqual(['fake/limit']);
    await Promise.all(first.done);
    // The limit put the task back in the queue, with a lane to go to.
    expect((await ledger.task(task))?.state).toBe('queued');
    const second = await dispatch(deps);
    expect(second.started.map((one) => one.lane)).toEqual(['fake/report-b']);
    await Promise.all(second.done);
    expect((await ledger.task(task))?.state).toBe('done');
    const started = (await ledger.history({ type: WORK_EVENTS.runStarted })).at(-1)!.body as {
      lane: string;
      why: string;
      skipped: { lane: string; why: string }[];
    };
    expect(started.lane).toBe('fake/report-b');
    expect(started.why).toMatch(/^a fallback: fake\/limit it is out-of-quota/);
    expect(started.skipped).toContainEqual({ lane: 'fake/limit', why: 'it is out-of-quota' });
    // Models on the plan that ran out come last, so none of them was tried on the way.
    expect(started.skipped).toHaveLength(1);
  });
});

/** The goal fleet plus a `mid` lane on claude-plan, with dee on it. */
async function midFleet(): Promise<string> {
  const home = await fleet([]);
  appendFileSync(
    path.join(home, 'lanes.toml'),
    '\n[lanes."claude-code/sonnet"]\ntool = "claude-code"\nmodel = "sonnet"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "mid"\n',
  );
  await ok(home, ['create', 'person', 'dee', '--lane', 'claude-code/sonnet']);
  return home;
}

describe('waiting for quota and the urgent question (FR-13.12, FR-13.13)', () => {
  it('shows the pool and reset, never moves to a weaker lane, and restarts urgent first', async () => {
    const home = await midFleet();
    const normal = await addGoal(home, ['normal']);
    const urgent = await addGoal(home, ['urgent', '--priority', 'urgent']);
    const brief = ['--task', 'work', '--done-when', 'worked'];
    const calm = await assign(home, ['dee', '--goal', normal, ...brief]);
    const hot = await assign(home, ['dee', '--goal', urgent, ...brief]);
    const ledger = await harness(home);
    await ledger.setLaneStates(
      ['claude-code/haiku', 'claude-code/sonnet', 'codex/luna'].map((lane) => ({
        lane,
        installed: true,
      })),
    );
    await ledger.setPool({
      pool: 'claude-plan',
      event: QUOTA_EVENTS.threshold,
      state: 'out',
      lanes: ['claude-code/haiku', 'claude-code/sonnet'],
      until: '2999-01-01T00:00:00.000Z',
    });
    const first = await dispatch(stub(home, ledger));
    // codex/luna is ready, but a cheap lane is weaker: the tasks wait.
    expect(first.started).toEqual([]);
    expect(first.waiting.map((one) => one.task).sort()).toEqual([calm, hot].sort());
    expect(first.asked).toHaveLength(1);
    // On your own clock, as `status --lanes` gives the same reset (ADR-0006).
    const reset = `out until ${localTime('2999-01-01T00:00:00.000Z').slice(0, 16)}`;
    const shown = await cli(home, ['task', hot]);
    expect(shown.stdout).toContain(`waits for quota: pool claude-plan ${reset}`);
    expect(shown.stdout).not.toContain(`${reset}Z`);
    expect((await cli(home, ['status', urgent])).stdout).toContain(`pool claude-plan ${reset}`);
    expect((await cli(home, ['status', '--lanes'])).stdout).toContain(reset);
    // Asked once while it waits, answered or not.
    expect((await dispatch(stub(home, ledger))).asked).toEqual([]);
    // The quota comes back before you answer: urgent first, a few a minute, the question withdrawn.
    await ledger.setPool({
      pool: 'claude-plan',
      event: QUOTA_EVENTS.reset,
      state: 'ready',
      lanes: ['claude-code/haiku', 'claude-code/sonnet'],
    });
    const back = await dispatch(stub(home, ledger, { rate: 1 }));
    expect(back.started).toEqual([
      expect.objectContaining({ task: hot, lane: 'claude-code/sonnet' }),
    ]);
    expect((await ledger.request(first.asked[0]!))?.state).toBe('withdrawn');
    expect((await ledger.task(calm))?.state).toBe('waiting-quota');
  });

  it('asks again only in a new stretch of waiting, not after you answered "wait"', async () => {
    const home = await midFleet();
    const urgent = await addGoal(home, ['urgent', '--priority', 'urgent']);
    const hot = await assign(home, ['dee', '--goal', urgent, '--task', 'w', '--done-when', 'w']);
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'claude-code/sonnet', installed: true }]);
    const out = () =>
      ledger.setPool({
        pool: 'claude-plan',
        event: QUOTA_EVENTS.threshold,
        state: 'out',
        lanes: ['claude-code/sonnet'],
        until: '2999-01-01T00:00:00.000Z',
      });
    await out();
    const first = await dispatch(stub(home, ledger));
    expect(first.asked).toHaveLength(1);
    expect((await cli(home, ['decide', first.asked[0]!, 'wait'])).code).toBe(0);
    expect((await dispatch(stub(home, ledger))).asked).toEqual([]);
    // The task runs, the pool goes out again: a new stretch asks again.
    await ledger.setPool({
      pool: 'claude-plan',
      event: QUOTA_EVENTS.reset,
      state: 'ready',
      lanes: ['claude-code/sonnet'],
    });
    const ran = await dispatch(stub(home, ledger));
    expect(ran.started.map((one) => one.task)).toEqual([hot]);
    await ledger.endRun(ran.started[0]!.run, { reason: 'out-of-quota', task: 'queued' });
    await out();
    expect((await dispatch(stub(home, ledger))).asked).toHaveLength(1);
  });

  it("shows a budget's wait as the agent at its share of the window", async () => {
    const home = await fleet(['ana']);
    appendFileSync(
      path.join(home, 'lanes.toml'),
      '\n[pools.claude-plan]\nspare_threshold = 70\n\n[[pools.claude-plan.windows]]\nname = "five_hour"\nperiod = "5h"\nsource = "default"\nquota_estimate = 1000\n',
    );
    await ok(home, ['limit', 'set', 'ana', 'budget', '10']);
    const goal = await addGoal(home, ['spend']);
    const task = await assign(home, ['ana', '--goal', goal, '--task', 's', '--done-when', 's']);
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]);
    const run = await ledger.startRun({
      lane: 'claude-code/haiku',
      kind: 'wake',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: run.id,
        task: null,
        lane: 'claude-code/haiku',
        pool: 'claude-plan',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 150 },
      },
    });
    await ledger.endRun(run.id, { reason: 'finished' });
    expect((await dispatch(stub(home, ledger))).waiting.map((one) => one.task)).toEqual([task]);
    expect((await cli(home, ['task', task])).stdout).toContain(
      'waits for quota: budget: person:ana at its share of five_hour of pool claude-plan',
    );
  });
});

/** Hands in `fields` as `run`'s report, then ends it as ADR-0022's table says. */
async function reportAndEnd(home: string, run: LiveRun, fields: ReportFields): Promise<void> {
  const checked = checkReport({
    summary: 'did it',
    outputs: 'none',
    unsure: 'none',
    next: 'none',
    ...fields,
  });
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  await withCore(home, async (ledger) => {
    await recordReport(ledger, run.identity, checked.report, 'command');
    const row = (await ledger.run(run.run))!;
    const reported = await ledger.report(run.run);
    const reason: EndReason = 'report';
    const task = await endTask(ledger, row, reason, {
      report: { status: reported!.status as 'failed', outputs: reported!.outputs },
      interruptionsInARow: 2,
    });
    await ledger.endRun(run.run, { reason, ...(task ? { task } : {}) });
  });
}

describe('escalation after repeated failures (FR-13.02)', () => {
  it('tells the assigner to move it up after the second failure, and never raises the effort', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['hard']);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'hard one',
      '--done-when',
      'done',
      '--effort',
      'low',
    ]);
    const failOnce = async () => {
      const run = await liveRun(home, 'person:ana', { task });
      await reportAndEnd(home, run, { status: 'failed', summary: 'could not' });
    };
    const LINE =
      'failed 2 times on claude-code/haiku at low: retry it at a higher effort or on a stronger model';
    await failOnce();
    expect(await ok(home, ['inbox'])).not.toContain('retry it at a higher effort');
    await ok(home, ['task', task, 'retry']);
    await failOnce();
    expect(await ok(home, ['inbox'])).toContain(`failed: could not (${LINE})`);
    expect(await ok(home, ['task', task])).toContain(LINE);
    // A retry on the same lane and effort says it again and goes ahead, at the effort given.
    const retried = await ok(home, ['task', task, 'retry']);
    expect(retried).toContain('is queued on claude-code/haiku at low');
    expect(retried).toContain(`note: ${LINE}`);
    expect(await withCore(home, async (ledger) => (await ledger.task(task))?.effort)).toBe('low');
    // It fails a third time; a retry at a higher effort the assigner chose has no note.
    await failOnce();
    const higher = await ok(home, ['task', task, 'retry', '--effort', 'high']);
    expect(higher).not.toContain('note:');
  });
});

describe("the daemon's reset checks (FR-13.18, ADR-0030 point 6)", () => {
  it('makes an out pool with no reset and no quota check probing at 5, 15, 30, then every 60 minutes', async () => {
    const home = await fleet(['ana']);
    const ledger = await harness(home);
    const t0 = Date.now();
    let now = t0;
    const pool = { ledger, home, env: process.env, settings: settings(), host: {} as never };
    const lane = { name: 'claude-code/haiku', pool: 'claude-plan' };
    const limit = (probe: boolean) =>
      afterPoolRun({ ...pool, clock: () => now }, lane, {
        run: 'r',
        reason: 'out-of-quota',
        limit: { limited: true },
        probe,
      });
    await limit(false);
    const probingAt: number[] = [];
    for (let minute = 1; minute <= 180; minute++) {
      now = t0 + minute * MINUTE;
      await dispatch(stub(home, ledger, { clock: () => now }));
      if ((await ledger.poolStates()).get('claude-plan')?.state === 'probing') {
        probingAt.push(minute);
        // Its one run hits the limit again: out until the next step.
        await limit(true);
      }
    }
    expect(probingAt).toEqual([5, 20, 50, 110, 170]);
  }, 60_000);

  it("checks a pool through its tool's quota report at those steps only", async () => {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    const ledger = await harness(home);
    const host = new ModHost({ env: { ...process.env } });
    open.push({ close: () => host.stop() });
    const fake = ['fake/report', 'fake/limit'];
    await ledger.setLaneStates(fake.map((lane) => ({ lane, installed: true })));
    const t0 = Date.now();
    await ledger.setPool({
      pool: 'fake-plan',
      event: QUOTA_EVENTS.threshold,
      state: 'out',
      lanes: fake,
      until: new Date(t0 + 5 * MINUTE).toISOString(),
    });
    writeFileSync(
      quotaFile(sessions),
      JSON.stringify({ windows: [{ name: 'five_hour', period: '5h', used: 1 }] }),
    );
    const checks = async () =>
      (await ledger.history({ type: QUOTA_EVENTS.check })).map((row) =>
        Math.round((Date.parse((row.body as { until: string }).until) - t0) / MINUTE),
      );
    for (const minute of [4, 5, 6, 19, 20, 21, 49, 50, 51, 109, 110, 111]) {
      const deps: DispatchDeps = {
        ...stub(home, ledger, { clock: () => t0 + minute * MINUTE }),
        host,
      };
      await dispatch(deps);
    }
    // Each check found the window used up: out until the next step, checked then and only then.
    expect(await checks()).toEqual([20, 50, 110, 170]);
    expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
      state: 'out',
      attempts: 4,
    });
    // Its report says quota is back: probing, with no model call.
    writeFileSync(
      quotaFile(sessions),
      JSON.stringify({ windows: [{ name: 'five_hour', period: '5h', used: 0.4 }] }),
    );
    await dispatch({ ...stub(home, ledger, { clock: () => t0 + 170 * MINUTE }), host });
    expect((await ledger.poolStates()).get('fake-plan')?.state).toBe('probing');
    // No run started to find the reset (FR-13.18).
    expect(await ledger.history({ type: WORK_EVENTS.runStarted })).toEqual([]);
  }, 60_000);
});
