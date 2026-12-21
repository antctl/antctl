// P04 phase 1: tasks of kind `check`, runs and their transitions in the ledger, the per-task folder,
// and test tasks in `antctl status` (FR-09.09, FR-09.10, FR-11.25; ADR-0022). P04 phase 10: runs a
// command that's gone left behind are ended (FR-11.12), and rebuilds replay in chain order.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { coreCaller, resolveCaller, runCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { QUOTA_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { allowedMove } from '../src/ledger/states.js';
import { RefusedError } from '../src/errors.js';
import { ownStartTime } from '../src/proc/start-time.js';
import { createRunDir, removeRunDir, runDirs } from '../src/runs/folder.js';
import { reconcileColony } from '../src/runs/reconcile.js';
import { tokenForTurn } from '../src/runs/token.js';
import { cli, folder } from './work-helpers.js';

async function withLedgerAt<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

describe("ADR-0022's transitions", () => {
  it('allows the table and nothing else', () => {
    expect(allowedMove('task', null, 'queued')).toBe(true);
    expect(allowedMove('task', null, 'running')).toBe(false);
    expect(allowedMove('task', 'queued', 'running')).toBe(true);
    expect(allowedMove('task', 'running', 'done')).toBe(true);
    expect(allowedMove('task', 'running', 'awaiting-assigner')).toBe(true);
    expect(allowedMove('task', 'awaiting-assigner', 'failed')).toBe(true);
    expect(allowedMove('task', 'queued', 'done')).toBe(false);
    expect(allowedMove('task', 'blocked', 'cancelled')).toBe(true);
    expect(allowedMove('task', 'done', 'cancelled')).toBe(false);
    expect(allowedMove('task', 'done', 'queued')).toBe(false);
    expect(allowedMove('run', null, 'running')).toBe(true);
    expect(allowedMove('run', 'running', 'ended')).toBe(true);
    expect(allowedMove('run', 'ended', 'ended')).toBe(false);
  });
});

describe('test tasks and their runs (FR-09.09, FR-09.10)', () => {
  it('records a task, its run with its lane and why, and exactly one end reason', async () => {
    const home = await folder();
    await withLedgerAt(home, async (ledger) => {
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      expect(task).toMatchObject({ kind: 'check', state: 'queued', assigner: 'local' });
      const core = ledger.as(coreCaller());
      const run = await core.startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'cheapest lane',
        effort: 'max',
        effortUsed: 'xhigh',
      });
      expect(run).toMatchObject({
        state: 'running',
        lane: 'a/x',
        endReason: null,
        effort: 'max',
        effortUsed: 'xhigh',
      });
      expect((await ledger.task(task.id))?.state).toBe('running');
      await core.setRunSession(run.id, 'ses_1');
      await core.endRun(run.id, { reason: 'report', task: 'done' });
      expect(await ledger.run(run.id)).toMatchObject({
        state: 'ended',
        endReason: 'report',
        session: 'ses_1',
      });
      expect((await ledger.task(task.id))?.state).toBe('done');
      await expect(core.endRun(run.id, { reason: 'stuck' })).rejects.toThrow(RefusedError);
      const started = await ledger.history({ type: WORK_EVENTS.runStarted });
      expect(started[0]?.body).toMatchObject({ lane: 'a/x', why: 'cheapest lane' });
      const ends = await ledger.history({ type: WORK_EVENTS.runEnded });
      expect(ends.map((row) => (row.body as { reason: string }).reason)).toEqual(['report']);
    });
  });

  it('refuses a move the table forbids, records it as refused, and changes nothing', async () => {
    const home = await folder();
    await withLedgerAt(home, async (ledger) => {
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const before = (await ledger.history()).length;
      await expect(ledger.moveTask(task.id, 'done', 'a guess')).rejects.toThrow(
        /can't move queued → done/,
      );
      const rows = await ledger.history();
      expect(rows.length).toBe(before + 1);
      expect(rows.at(-1)).toMatchObject({
        type: WORK_EVENTS.refusedTransition,
        actor: 'local',
        body: { entity: 'task', id: task.id, from: 'queued', to: 'done', cause: 'a guess' },
      });
      expect((await ledger.task(task.id))?.state).toBe('queued');
      // A final task never gets a new run.
      await ledger.moveTask(task.id, 'cancelled', 'not needed');
      await expect(
        ledger
          .as(coreCaller())
          .startRun({ task: task.id, lane: 'a/x', kind: 'check', why: 'again', effort: 'low' }),
      ).rejects.toThrow(/it is final/);
      expect(await ledger.runs(task.id)).toEqual([]);
    });
  });

  it('rebuilds the same tasks and runs from history (`antctl ledger rebuild`)', async () => {
    const home = await folder();
    const before = await withLedgerAt(home, async (ledger) => {
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const run = await ledger.as(coreCaller()).startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'w',
        effort: 'high',
        effortUsed: 'high',
      });
      await ledger.setRunSession(run.id, 'thread-1');
      await ledger.endRun(run.id, { reason: 'stuck', task: 'awaiting-assigner' });
      await ledger.moveTask(task.id, 'failed', 'check gave up');
      return { task: await ledger.task(task.id), runs: await ledger.runs(task.id) };
    });
    const result = await cli(home, ['ledger', 'rebuild']);
    expect(result.stdout).toMatch(/rebuilt lane states, tasks, runs/);
    await withLedgerAt(home, async (ledger) => {
      expect(await ledger.task(before.task!.id)).toEqual(before.task);
      expect(await ledger.runs(before.task!.id)).toEqual(before.runs);
    });
  });

  it('rebuilds the same caches in chain order, also when the clock stepped back (ADR-0028; P04 phase 10)', async () => {
    const home = await folder();
    // This process serves the run; taken before the clock is faked.
    const holder = { pid: process.pid, startedAt: ownStartTime() };
    // Each row's time is a second before the last one's, as after a clock stepped back.
    let now = Date.parse('2026-12-10T12:00:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now -= 1_000));
    try {
      await withLedgerAt(home, async (ledger) => {
        const core = ledger.as(coreCaller());
        const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
        const run = await core.startRun({
          task: task.id,
          lane: 'a/x',
          kind: 'check',
          why: 'w',
          effort: 'low',
          holder,
        });
        const identity = { run: run.id, task: task.id, runKind: 'check' as const, turn: 1 };
        await tokenForTurn(core, identity);
        const { token } = await tokenForTurn(core, { ...identity, turn: 2 });
        await core.setRunSession(run.id, 'thread-1');
        await core.recordProcess(run.id, 2, holder);
        await ledger.as(runCaller(identity)).append({
          type: WORK_EVENTS.report,
          body: { run: run.id, task: task.id, via: 'command', status: 'blocked', summary: 's' },
        });
        await core.append({
          type: QUOTA_EVENTS.usage,
          body: { run: run.id, task: task.id, lane: 'a/x', pool: 'p', amounts: { runs: 1 } },
        });
        await core.revokeTokens(run.id, 'run ended: report');
        await core.endRun(run.id, { reason: 'report', task: 'awaiting-assigner' });
        await ledger.moveTask(task.id, 'failed', 'given up');
        await core.setLaneStates([{ lane: 'a/x', state: 'paused', run: run.id, reason: 'r' }]);
        await core.setPool({ pool: 'p', event: 'quota.threshold', state: 'out', lanes: ['b/y'] });
        await core.setPool({ pool: 'p', event: 'quota.reset', state: 'ready', lanes: ['b/y'] });
        const caches = async () => ({
          task: await ledger.task(task.id),
          runs: await ledger.runs(task.id),
          token: await ledger.verifyToken(token),
          report: await ledger.report(run.id),
          usage: await ledger.usage(run.id),
          lanes: await ledger.laneStates(),
          pools: await ledger.poolStates(),
        });
        const written = await caches();
        expect(written).toMatchObject({ task: { state: 'failed' }, token: undefined });
        await ledger.rebuild();
        expect(await caches()).toEqual(written);
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe('runs left behind (FR-11.12, FR-09.10; P04 phase 10)', () => {
  it('never makes a task final while one of its runs is running', async () => {
    const home = await folder();
    await withLedgerAt(home, async (ledger) => {
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const run = await ledger.as(coreCaller()).startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'w',
        effort: 'low',
      });
      await expect(ledger.moveTask(task.id, 'done', 'a guess')).rejects.toThrow(
        `task ${task.id} can't be done while its run ${run.id} is running`,
      );
      expect((await ledger.task(task.id))?.state).toBe('running');
    });
  });

  it('are ended interrupted at the next reconcile, not by status, their agent stopped and token ended; a live one stays', async () => {
    const home = await folder();
    // A command that's gone, and an agent process it started that still runs.
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    const agent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => agent.once('exit', resolve));
    const { left, live, token } = await withLedgerAt(home, async (ledger) => {
      const core = ledger.as(coreCaller());
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const left = await core.startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'w',
        effort: 'low',
        holder: { pid: gone, startedAt: Date.now() },
      });
      await core.recordProcess(left.id, 1, { pid: agent.pid!, startedAt: Date.now() });
      const identity = { run: left.id, task: task.id, runKind: 'check' as const, turn: 1 };
      const { token } = await tokenForTurn(core, identity);
      createRunDir(home, task.id);
      // One whose command still runs: this process.
      const other = await ledger.createTask({ kind: 'check', title: 'check b/y', lane: 'b/y' });
      const live = await core.startRun({
        task: other.id,
        lane: 'b/y',
        kind: 'check',
        why: 'w',
        effort: 'low',
      });
      return { left, live, token };
    });
    // `status` only reads (P20 phase 2): the reconcile part, the daemon's or `check`'s, ends it.
    const status = await cli(home, ['status']);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stderr).toBe('');
    const ended = await withLedgerAt(home, (ledger) =>
      reconcileColony({ ledger: ledger.as(coreCaller()), home, env: {}, by: 'check' }),
    );
    expect(ended.ended.map((run) => [run.id, run.endReason])).toEqual([[left.id, 'interrupted']]);
    await exited;
    await withLedgerAt(home, async (ledger) => {
      expect(await ledger.run(left.id)).toMatchObject({ state: 'ended', endReason: 'interrupted' });
      expect((await ledger.task(left.task!))?.state).toBe('failed');
      expect(await ledger.verifyToken(token)).toBeUndefined();
      const revoked = await ledger.history({ type: WORK_EVENTS.tokenRevoked });
      expect(revoked.map((row) => (row.body as { run: string }).run)).toEqual([left.id]);
      expect((await ledger.run(live.id))?.state).toBe('running');
    });
    expect(existsSync(runDirs(home, left.task!).dir)).toBe(false);
    // Nothing more to end the next time.
    const again = await withLedgerAt(home, (ledger) =>
      reconcileColony({ ledger: ledger.as(coreCaller()), home, env: {}, by: 'check' }),
    );
    expect(again.ended).toEqual([]);
  });
});

describe('the per-task folder (FR-11.25)', () => {
  it('is made at the first run and gone once the task is final', async () => {
    const home = await folder();
    const task = '01930000-0000-7000-8000-000000000001';
    expect(createRunDir(home, task)).toBe(true);
    expect(createRunDir(home, task)).toBe(false);
    const dirs = runDirs(home, task);
    expect(existsSync(dirs.work) && existsSync(dirs.bin)).toBe(true);
    await removeRunDir(home, task);
    expect(existsSync(dirs.dir)).toBe(false);
    expect(() => runDirs(home, '../etc')).toThrow(/bad task id/);
  });
});

describe('antctl status shows test tasks (FR-09.09)', () => {
  it('lists each test task with its runs, their end reasons and efforts (FR-08.24)', async () => {
    const home = await folder();
    const id = await withLedgerAt(home, async (ledger) => {
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const core = ledger.as(coreCaller());
      const first = await core.startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'w',
        effort: 'max',
        effortUsed: 'xhigh',
      });
      await core.endRun(first.id, { reason: 'adapter-failure', task: 'awaiting-assigner' });
      await ledger.moveTask(task.id, 'failed', 'check gave up');
      return task.id;
    });
    const text = await cli(home, ['status', '--lanes']);
    expect(text.stdout).toMatch(
      new RegExp(`^${id.slice(-8)} +a/x +failed +adapter-failure \\(max, used xhigh\\)$`, 'm'),
    );
    const json = JSON.parse((await cli(home, ['status', '--full', '--json'])).stdout) as {
      tasks: { id: string; state: string; runs: { endReason: string }[] }[];
    };
    expect(json.tasks).toEqual([
      expect.objectContaining({
        id,
        state: 'failed',
        runs: [
          expect.objectContaining({
            endReason: 'adapter-failure',
            effort: 'max',
            effortUsed: 'xhigh',
          }),
        ],
      }),
    ]);
  });
});
