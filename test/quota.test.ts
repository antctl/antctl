// P04 phase 8: usage and limits (ADR-0030; FR-13.03–FR-13.05, FR-08.08): one usage row per run, a
// limit error putting the whole pool out until its reset, and the pool back after it, through the
// tool's own quota report or the pool's next run; with the fake agent tool.
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { DetectPlanSchema } from '../src/adapters/contract.js';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { RefusedError } from '../src/errors.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import type { Effort } from '../src/lanes/effort.js';
import { QUOTA_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import { PartsLoader, type LoadedPart } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { resolveProgram, type ResolvedProgram } from '../src/proc/resolve.js';
import { backOffMs, resetTime } from '../src/quota/pools.js';
import { runTask, type RunnerDeps } from '../src/runs/runner.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, quotaFile } from './fake-adapter.js';
import { localTime } from '../src/ui/ago.js';
import { cli, folder } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 5_000, startTimeoutMs: 3_000 },
};

/** The fake tool's limit error gives this reset. */
const RESET = '2030-01-01T00:00:00.000Z';
const BEFORE = Date.parse('2029-12-31T23:00:00.000Z');
const AFTER = Date.parse('2030-01-01T01:00:00.000Z');

const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

/** A folder with the fake tool, and a way to run a test task on `fake/<mode>` at a given time. */
async function fleet() {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const part: LoadedPart = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
  const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
  const program: ResolvedProgram = resolveProgram(plan.program, process.env)!;
  const run = async (mode: string, options: { now?: number; effort?: Effort } = {}) => {
    const task = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: `check fake/${mode}`, lane: `fake/${mode}` });
    const deps: RunnerDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: SETTINGS,
      ledger,
      host,
      receiver: pipe,
      clock: () => options.now ?? BEFORE,
    };
    return runTask(deps, {
      task,
      kind: 'check',
      lane: {
        name: `fake/${mode}`,
        tool: 'fake',
        model: mode,
        pool: 'fake-plan',
        efforts: ['low', 'medium'],
      },
      effort: options.effort ?? 'low',
      part,
      program,
      why: 'a test',
      prompt: 'Hand in your report.',
      context: 'You are on a check run.\n',
      goal: 'check',
    });
  };
  /** Every fake lane's state. */
  const lanes = async () =>
    Object.fromEntries([...(await ledger.laneStates())].map(([name, row]) => [name, row]));
  return { home, ledger, run, lanes, quota: quotaFile(sessions) };
}

describe('usage per run (FR-13.03)', () => {
  it('is one row per run with its lane, pool, effort used, amounts and window shares', async () => {
    const { ledger, run } = await fleet();
    const outcome = await run('print-report', { effort: 'medium' });
    expect(await ledger.usage(outcome.run.id)).toMatchObject({
      task: outcome.run.task,
      lane: 'fake/print-report',
      pool: 'fake-plan',
      goal: null,
      effortUsed: 'medium',
      unit: 'tokens',
      source: 'reported',
      amounts: { output: 7 },
    });
    const rows = await ledger.history({ type: QUOTA_EVENTS.usage });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toMatchObject({ effort_used: 'medium' });
    expect((await ledger.poolWindows()).get('fake-plan')).toMatchObject([
      { name: 'five_hour', period: '5h', used: 0.25, resetsAt: '2030-01-01T05:00:00.000Z' },
    ]);
  });

  it("counts a turn whose usage couldn't be read once: the next turn's totals count only what's new (P04 phase 10)", async () => {
    const { ledger, run } = await fleet();
    // Turn 1 shows no usage and is estimated; turn 2 shows the session's running totals, turn 1's
    // real use in them.
    const outcome = await run('totals');
    expect(outcome).toMatchObject({ reason: 'report', turns: 2 });
    // Turn 1's estimate, plus turn 2's difference from the totals moved on by it: the session's
    // totals, with turn 1 not counted twice (ADR-0030 point 1).
    expect(await ledger.usage(outcome.run.id)).toMatchObject({
      source: 'estimated',
      amounts: { input: 1000, output: 500 },
    });
  });
});

describe('a limit error (FR-13.05, FR-08.08)', () => {
  it('puts every lane of the pool out until its reset; a paused lane stays paused', async () => {
    const { ledger, run, lanes } = await fleet();
    await ledger.setLaneStates([
      { lane: 'fake/report', state: 'ready' },
      { lane: 'fake/hang', state: 'paused' },
    ]);
    const outcome = await run('limit');
    expect(outcome.reason).toBe('out-of-quota');
    const states = await lanes();
    expect(states['fake/report']).toMatchObject({ state: 'out-of-quota', until: RESET });
    expect(states['fake/silent']).toMatchObject({ state: 'out-of-quota', until: RESET });
    expect(states['fake/limit']).toMatchObject({ state: 'out-of-quota', until: RESET });
    expect(states['fake/hang']?.state).toBe('paused');
    expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
      state: 'out',
      until: RESET,
      attempts: 0,
    });
    // The event, with the pool's usage at that moment: its latest window shares.
    const [event] = await ledger.history({ type: QUOTA_EVENTS.threshold });
    expect(event?.body).toMatchObject({
      pool: 'fake-plan',
      reached: 'limit',
      run: outcome.run.id,
      lane: 'fake/limit',
      until: RESET,
      reset_from: 'error',
      message: "You've hit your limit",
      shares: [{ name: 'five_hour', used: 0.25 }],
    });
  });

  it('without a reset time, takes the reset of the window the tool reports used up', async () => {
    const { ledger, run } = await fleet();
    await run('limit-window');
    expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
      state: 'out',
      until: '2030-01-02T00:00:00.000Z',
    });
    const [event] = await ledger.history({ type: QUOTA_EVENTS.threshold });
    expect(event?.body).toMatchObject({ reset_from: 'window' });
  });

  it('starts no run on the pool before its reset', async () => {
    const { ledger, run } = await fleet();
    await run('limit');
    const refused = run('report');
    await expect(refused).rejects.toThrow(RefusedError);
    await expect(refused).rejects.toThrow(/fake\/report can't run: pool fake-plan is out of quota/);
    // Nothing started: the refused task is still queued, with no run.
    const [task] = await ledger.tasks({ kind: 'check' });
    expect(task?.state).toBe('queued');
    expect(await ledger.runs(task!.id)).toEqual([]);
  });
});

describe("the pool's reset (ADR-0030 point 6)", () => {
  it('after the reset, the next run is the probe; a report brings the pool back', async () => {
    const { ledger, run, lanes } = await fleet();
    await run('limit');
    const probe = await run('report', { now: AFTER });
    expect(probe.reason).toBe('report');
    expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
      state: 'ready',
      until: null,
    });
    const states = await lanes();
    // Lanes doctor never looked at have their pool back, and still get no work (FR-08.08).
    expect(states['fake/report']).toMatchObject({ state: 'disabled', quota: 'fine' });
    expect(states['fake/silent']).toMatchObject({ state: 'disabled', quota: 'fine' });
    const [reset] = await ledger.history({ type: QUOTA_EVENTS.reset });
    expect(reset?.body).toMatchObject({ pool: 'fake-plan', via: 'run', run: probe.run.id });
  });

  it('a probe that hits the limit again keeps the pool out, backing off when nothing says when', async () => {
    const { ledger, run } = await fleet();
    await run('limit');
    // The error's reset is past now, its window isn't used up and lanes.toml's 5-hour window is
    // reported: the first back-off step after one failed check.
    await run('limit', { now: AFTER });
    const state = (await ledger.poolStates()).get('fake-plan');
    expect(state).toMatchObject({ state: 'out', attempts: 1 });
    expect(Date.parse(state!.until!)).toBe(AFTER + 15 * 60_000);
    // No run starts before that.
    await expect(run('report', { now: AFTER })).rejects.toThrow(/out of quota until/);
  });

  it("is the tool's own quota report where it gives one, with no run", async () => {
    const { ledger, run, quota } = await fleet();
    await run('limit');
    const later = '2030-01-01T06:00:00.000Z';
    writeFileSync(
      quota,
      JSON.stringify({ windows: [{ name: 'five_hour', used: 1, resetsAt: later }] }),
    );
    await expect(run('report', { now: AFTER })).rejects.toThrow(/out of quota until 2030-01-01T06/);
    const [check] = await ledger.history({ type: QUOTA_EVENTS.check });
    expect(check?.body).toMatchObject({
      pool: 'fake-plan',
      via: 'report',
      state: 'out',
      until: later,
      attempts: 1,
      reset_from: 'window',
    });
    // The report shows room again: the pool is `probing`, and the run is its one run (FR-13.18).
    writeFileSync(quota, JSON.stringify({ windows: [{ name: 'five_hour', used: 0.1 }] }));
    const outcome = await run('report', { now: Date.parse(later) + 60_000 });
    expect(outcome.reason).toBe('report');
    const resets = await ledger.history({ type: QUOTA_EVENTS.reset });
    expect(resets).toHaveLength(1);
    const [probing] = await ledger.history({ type: QUOTA_EVENTS.probing });
    expect(probing?.body).toMatchObject({ via: 'report', state: 'probing' });
    expect(resets[0]?.body).toMatchObject({ via: 'run', run: outcome.run.id });
    expect((await ledger.poolStates()).get('fake-plan')?.state).toBe('ready');
  });

  it('a failed run that tells nothing leaves the pool probing, and the next run probes again', async () => {
    const { ledger, run } = await fleet();
    await run('limit');
    const failed = await run('fail', { now: AFTER });
    expect(failed.reason).toBe('adapter-failure');
    expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
      state: 'probing',
      probeRun: null,
    });
    expect((await run('print-report', { now: AFTER })).reason).toBe('report');
    expect((await ledger.poolStates()).get('fake-plan')?.state).toBe('ready');
  });
});

describe("a pool's reset time (ADR-0030 point 5)", () => {
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const steps = DEFAULT_SETTINGS.quota.resetCheckMinutes;
  const base = { reported: [], windows: [], attempts: 0, steps, now };

  it("is the error's when it gives one in the future", () => {
    const limit = { limited: true, resetAt: '2030-01-01T03:00:00.000Z' };
    expect(resetTime({ ...base, limit })).toEqual({ until: limit.resetAt, from: 'error' });
  });

  it("else the latest used-up window's, else the shortest unreported window", () => {
    const reported = [
      { name: 'a', used: 1, resetsAt: '2030-01-01T02:00:00.000Z' },
      { name: 'b', used: 1.2, resetsAt: '2030-01-03T00:00:00.000Z' },
      { name: 'c', used: 0.5, resetsAt: '2030-01-05T00:00:00.000Z' },
    ];
    expect(resetTime({ ...base, reported })).toEqual({
      until: '2030-01-03T00:00:00.000Z',
      from: 'window',
    });
    const windows = [
      { period: '5h' as const, source: 'reported' as const },
      { period: 'weekly' as const, source: 'default' as const },
      { source: 'reported' as const },
    ];
    expect(
      resetTime({ ...base, windows, reported: [{ name: 'five_hour', period: '5h', used: 0.4 }] }),
    ).toEqual({ until: '2030-01-08T00:00:00.000Z', from: 'period' });
  });

  it('else backs off: 5, 15 and 30 minutes, then hourly', () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => backOffMs(steps, n) / 60_000)).toEqual([
      5, 15, 30, 60, 60, 60,
    ]);
    expect(resetTime({ ...base, attempts: 2 })).toEqual({
      until: '2030-01-01T00:30:00.000Z',
      from: 'back-off',
    });
  });
});

describe('`antctl status` and rebuilding (FR-13.04)', () => {
  it("shows a pool's quota state and window shares, and rebuilds the same caches from history", async () => {
    const { home, ledger, run } = await fleet();
    const outcome = await run('limit');
    const before = {
      usage: await ledger.usage(outcome.run.id),
      states: await ledger.poolStates(),
      windows: await ledger.poolWindows(),
    };
    const status = await cli(home, ['status', '--lanes']);
    // Times on your own clock, whatever the machine's zone.
    const own = (iso: string): string => localTime(iso).slice(0, 16);
    expect(status.stdout.split('\n').map((line) => line.replace(/ {2,}/g, '  '))).toContain(
      `fake-plan  out until ${own('2030-01-01T00:00:00Z')}  five_hour 25% (resets ${own('2030-01-01T05:00:00Z')})`,
    );
    const json = JSON.parse((await cli(home, ['status', '--full', '--json'])).stdout) as {
      pools: unknown[];
    };
    expect(json.pools).toContainEqual(
      expect.objectContaining({
        pool: 'fake-plan',
        state: 'out',
        until: RESET,
        windows: [expect.objectContaining({ name: 'five_hour', used: 0.25 })],
      }),
    );
    await ledger.rebuild();
    expect(await ledger.usage(outcome.run.id)).toEqual(before.usage);
    expect(await ledger.poolStates()).toEqual(before.states);
    expect(await ledger.poolWindows()).toEqual(before.windows);
  });

  it('fills the caches when an older ledger is migrated, taking the effort from its run', async () => {
    const home = await folder();
    const file = ledgerFile(home);
    const ledger = await openLedger(file, { caller: coreCaller() });
    const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const started = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'max',
      effortUsed: 'high',
    });
    // A usage row as runs before this phase wrote it: no effort.
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: started.id,
        task: task.id,
        lane: 'a/x',
        pool: 'a-plan',
        goal: null,
        unit: 'runs',
        source: 'estimated',
        amounts: { runs: 1 },
        windows: [{ name: 'weekly', period: 'weekly', used: 0.5 }],
      },
    });
    await ledger.close();
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(file);
    db.exec(
      "DROP TABLE usage; DROP TABLE pool_windows; DROP TABLE pool_states; ALTER TABLE runs DROP COLUMN holder_pid; ALTER TABLE runs DROP COLUMN holder_started_at; ALTER TABLE runs DROP COLUMN pid; ALTER TABLE runs DROP COLUMN pid_started_at; ALTER TABLE lane_states DROP COLUMN paused_by_you; ALTER TABLE lane_states DROP COLUMN paused_by_adapter; ALTER TABLE lane_states DROP COLUMN installed; ALTER TABLE lane_states DROP COLUMN quota; DROP TABLE session_told; DROP TABLE flow_runs; DROP TABLE flow_cost; DROP TABLE flow_versions; DROP TABLE flow_edits; DROP TABLE flow_entries; DROP TABLE flow_answers; DROP TABLE flow_outputs; DROP INDEX tasks_flow_entry; DROP INDEX goals_flow_run; ALTER TABLE tasks DROP COLUMN flow_entry; ALTER TABLE goals DROP COLUMN flow_run; ALTER TABLE reports DROP COLUMN answer; UPDATE meta SET value = '6' WHERE key = 'schema_version'",
    );
    db.close();
    const again = await openLedger(file, { caller: coreCaller() });
    try {
      expect(await again.usage(started.id)).toMatchObject({
        pool: 'a-plan',
        effortUsed: 'high',
        amounts: { runs: 1 },
      });
      expect((await again.poolWindows()).get('a-plan')).toMatchObject([
        { name: 'weekly', used: 0.5 },
      ]);
    } finally {
      await again.close();
    }
  });
});
