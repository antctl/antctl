// P06 phase 9: the daemon (ADR-0026; FR-11.07–FR-11.12, FR-11.26, FR-11.27, FR-03.23; P06 points
// 0.13, 0.21). One daemon per folder through its lease, a crash mid-run reconciled at the next
// start, no agent left running when the daemon stops or is killed, `stop <task>`, `stop --all`
// and `resume` with who may lift a hold, pokes, and `status` saying whether it runs. Every agent is
// the fake tool; a daemon a test starts is stopped (or killed) by the test.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Daemon, type DaemonDeps } from '../src/daemon/daemon.js';
import { ModHost } from '../src/host/client.js';
import { DAEMON_EVENTS, Ledger, type RunRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { killTree } from '../src/proc/kill.js';
import { SETTINGS_FILE, NO_DISK_WAIT_ENV } from '../src/name.js';
import { endLeftoverRuns } from '../src/runs/leftovers.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, liveRun, ok } from './goal-helpers.js';
import { BIN, identify, processesGone } from './helpers.js';
import { git, scratchRepo } from './repo-helpers.js';
import { cli, folder } from './work-helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

/** Settings for a daemon in this process: only pokes and run ends wake it, never the clock. */
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Waits until `check` gives something, or fails after `ms`. */
async function until<T>(what: string, check: () => Promise<T | undefined | false>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

interface Fleet {
  home: string;
  goal: string;
  ledger: Ledger;
}

/** A folder with the fake tool ready, ana on `lane`, a goal, and the ledger as the harness. */
async function fleet(lane = 'fake/wait-go'): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', lane]);
  await ok(home, ['create', 'person', 'bo', '--lane', lane]);
  const goal = await addGoal(home, ['keep going']);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  return { home, goal, ledger };
}

/** A daemon in this process, stopped after the test; its log lines. */
async function daemonHere(
  f: Fleet,
  extra: Partial<DaemonDeps> = {},
): Promise<{ daemon: Daemon; log: string[] }> {
  const log: string[] = [];
  const host = new ModHost({ env: { ...process.env } });
  const daemon = await Daemon.start({
    home: f.home,
    homedir: homedir(),
    env: process.env,
    ledger: f.ledger,
    host,
    loader: new PartsLoader({ home: f.home }),
    settings: () => Promise.resolve(SETTINGS),
    log: (line) => log.push(line),
    ...extra,
  });
  cleanups.push(async () => {
    await daemon.stop('the test ended');
    await host.stop();
  });
  return { daemon, log };
}

/** Gives ana a task on `lane`; its id. */
function task(f: Fleet, lane = 'fake/wait-go', to = 'ana'): Promise<string> {
  return assign(f.home, [
    to,
    '--goal',
    f.goal,
    '--lane',
    lane,
    '--task',
    'go on',
    '--done-when',
    'done',
  ]);
}

/** The task's run once its agent process is recorded. */
function agentRunning(f: Fleet, id: string): Promise<RunRow> {
  return until(`task ${id}'s agent`, async () =>
    (await f.ledger.runs(id)).find((run) => run.state === 'running' && run.process !== null),
  );
}

/** A run once it has ended. */
function ended(f: Fleet, run: string): Promise<RunRow> {
  return until(`run ${run}'s end`, async () => {
    const found = await f.ledger.run(run);
    return found?.state === 'ended' ? found : undefined;
  });
}

/** `antctl.toml` with the daemon cycling every second, for a daemon in its own process. */
function fastCycle(home: string): void {
  const file = path.join(home, SETTINGS_FILE);
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(/^cycle_seconds = \d+/m, 'cycle_seconds = 1'),
  );
}

describe('one daemon per folder (FR-11.09)', () => {
  it('a second daemon exits naming the first, and status says it runs', async () => {
    const f = await fleet();
    expect(await ok(f.home, ['status'])).toMatch(/ · helper off$/m);
    expect(await ok(f.home, ['status', '--lanes'])).toMatch(
      /^background helper: not running; work waits until `antctl daemon --detach` starts it$/m,
    );
    await daemonHere(f);
    const second = await cli(f.home, ['daemon']);
    expect(second.code).toBe(1);
    expect(second.stderr).toMatch(
      new RegExp(`a background helper already runs for this colony \\(pid ${process.pid}, since `),
    );
    expect(await ok(f.home, ['status'])).toMatch(/ · helper on$/m);
    expect(await ok(f.home, ['status', '--lanes'])).toMatch(
      new RegExp(`^background helper: running \\(pid ${process.pid}, since `, 'm'),
    );
    const started = await f.ledger.history({ type: DAEMON_EVENTS.started });
    expect(started.at(-1)?.body).toMatchObject({ pid: process.pid });
    expect((await f.ledger.history({ type: DAEMON_EVENTS.reconciled })).length).toBe(1);
  });
});

describe('an error of antctl’s own stays in its job', () => {
  it('tries the broken job once more, then fails it, while the one beside it goes on', async () => {
    const f = await fleet('fake/print-report');
    const broken = await task(f, 'fake/print-report', 'ana');
    const fine = await task(f, 'fake/print-report', 'bo');
    const real = Ledger.prototype.setRunSession;
    const spy = vi.spyOn(Ledger.prototype, 'setRunSession').mockImplementation(async function (
      this: Ledger,
      run,
      session,
    ) {
      if ((await this.run(run))?.task === broken) throw new Error('the disk is gone');
      return real.call(this, run, session);
    });
    cleanups.push(async () => spy.mockRestore());
    const { log } = await daemonHere(f);
    await until('both tasks', async () => {
      const [a, b] = [await f.ledger.task(broken), await f.ledger.task(fine)];
      return a?.state === 'failed' && b?.state === 'done';
    });
    const runs = await f.ledger.runs(broken);
    expect(runs.map((run) => run.endReason)).toEqual(['interrupted', 'interrupted']);
    expect((await f.ledger.runEnding(runs[1]!.id))?.why).toContain('the disk is gone');
    expect(await f.ledger.runs(fine)).toHaveLength(1);
    expect(log.join('\n')).toContain('the disk is gone');
  }, 60_000);

  it('ends the run as stopped when a stop was asked for', async () => {
    const f = await fleet();
    const id = await task(f);
    const run = await f.ledger.startRun({
      task: id,
      lane: 'fake/wait-go',
      kind: 'task',
      agent: 'person:ana',
      why: 'a test',
      effort: 'low',
    });
    await endLeftoverRuns({
      ledger: f.ledger,
      home: f.home,
      broken: {
        run: run.id,
        why: 'the disk is gone',
        stop: { reason: 'stopped', why: 'not now', stop: 'task' },
      },
    });
    expect((await f.ledger.run(run.id))?.endReason).toBe('stopped');
    expect((await f.ledger.task(id))?.state).toBe('awaiting-assigner');
  });
});

describe('the cycle, pokes and stopping (ADR-0026, FR-11.26, FR-11.27)', () => {
  it('starts a task when assign pokes it; stop --all stops it and holds until resume', async () => {
    const f = await fleet();
    await daemonHere(f);
    const id = await task(f);
    // Only the poke wakes the daemon: its cycle is ten minutes.
    const first = await agentRunning(f, id);
    const agent = first.process!;
    await ok(f.home, ['stop', '--all']);
    const stopped = await ended(f, first.id);
    expect(stopped.endReason).toBe('stopped');
    expect((await f.ledger.task(id))?.state).toBe('queued');
    expect(await processesGone([agent])).toEqual([]);
    // Nothing starts while the hold is on, whatever pokes the daemon.
    await ok(f.home, ['message', 'you', 'hello']);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await f.ledger.runs(id)).toHaveLength(1);
    await ok(f.home, ['resume']);
    const second = await until('a new run', async () => (await f.ledger.runs(id))[1]);
    // The new run resumes the session, and the fake tool reports when resumed.
    expect((await ended(f, second.id)).endReason).toBe('report');
    expect((await f.ledger.task(id))?.state).toBe('done');
  }, 60_000);

  it("starts work while a project's remote doesn't answer, and logs what took long in a pass", async () => {
    const f = await fleet('fake/print-report');
    const { repo } = scratchRepo();
    await ok(f.home, ['project', 'add', 'shop', repo]);
    // It takes the fetch's call and never says a word.
    const calls: Socket[] = [];
    const remote = createServer((socket) => {
      calls.push(socket.on('error', () => undefined));
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    const { port } = remote.address() as AddressInfo;
    git(repo, 'remote', 'set-url', 'origin', `git://127.0.0.1:${port}/shop`);
    const id = await task(f, 'fake/print-report');
    const { daemon, log } = await daemonHere(f, { slowMs: 0 });
    cleanups.push(async () => {
      for (const call of calls) call.destroy();
      remote.close();
    });
    await until('the fetch', async () => calls.length > 0);
    await until('the task', async () => (await f.ledger.task(id))?.state === 'done');
    expect(calls.map((call) => call.destroyed)).toEqual([false]);
    await until('the log line', async () =>
      log.some((line) => /^note: a cycle took [\d.]+ s: .*starting work [\d.]+ s/.test(line)),
    );
    // A stop doesn't wait for the remote, and that is no failure to tell you of.
    await daemon.stop('the test');
    expect(log.filter((line) => line.startsWith('trigger repos failed'))).toEqual([]);
  }, 60_000);

  it('stop <task> ends its run stopped and sends it to its assigner, recorded with who ran it', async () => {
    const f = await fleet();
    await daemonHere(f);
    const id = await task(f);
    const run = await agentRunning(f, id);
    await ok(f.home, ['stop', id, '--why', 'not now']);
    expect((await ended(f, run.id)).endReason).toBe('stopped');
    const after = (await f.ledger.task(id))!;
    expect(after.state).toBe('awaiting-assigner');
    expect(after.owner).toBe('person:ana');
    const stop = (await f.ledger.history({ type: 'run.stop' })).at(-1)!;
    expect(stop.actor).toBe('local');
    expect(stop.body).toMatchObject({ run: run.id, reason: 'stopped', stop: 'task', by: 'you' });
    expect((await f.ledger.inbox('you')).some((item) => item.task === id)).toBe(true);
    // A task that hasn't started has nothing to decide: it is dropped (P92).
    await ok(f.home, ['stop', '--all']);
    const waiting = await task(f);
    expect(await ok(f.home, ['stop', waiting])).toMatch(/hadn't started; it is dropped/);
    await ok(f.home, ['resume']);
  });

  it("a cancelled goal's live run ends cancelled, and so does its task (FR-09.12)", async () => {
    const f = await fleet();
    await daemonHere(f);
    const id = await task(f);
    const run = await agentRunning(f, id);
    await ok(f.home, ['goal', f.goal, 'cancel', '--why', 'not needed']);
    expect((await ended(f, run.id)).endReason).toBe('cancelled');
    expect((await f.ledger.task(id))?.state).toBe('cancelled');
  });

  it('stopping the daemon ends its runs interrupted and leaves no agent running (FR-11.11)', async () => {
    const f = await fleet();
    const { daemon } = await daemonHere(f);
    const id = await task(f);
    const run = await agentRunning(f, id);
    await daemon.stop('SIGINT');
    const after = (await f.ledger.run(run.id))!;
    expect(after.endReason).toBe('interrupted');
    expect((await f.ledger.task(id))?.state).toBe('queued');
    expect(await processesGone([run.process!, run.launcher!])).toEqual([]);
    expect((await f.ledger.history({ type: DAEMON_EVENTS.stopped })).at(-1)?.body).toMatchObject({
      why: 'SIGINT',
    });
    expect(await f.ledger.daemon()).toBeUndefined();
  });
});

describe('who may resume (FR-11.27, FR-03.23)', () => {
  it("an agent's stop --all can be resumed by anyone; yours only by you", async () => {
    const f = await fleet();
    const ana = await liveRun(f.home, 'person:ana');
    const bo = await liveRun(f.home, 'person:bo');
    expect((await cli(f.home, ['stop', '--all'], ana.env)).code).toBe(0);
    expect((await f.ledger.hold())?.by).toBe('person:ana');
    expect((await f.ledger.history({ type: 'hold.set' })).at(-1)?.actor).toBe(`run:${ana.run}`);
    expect((await cli(f.home, ['resume'], bo.env)).code).toBe(0);
    expect(await f.ledger.hold()).toBeUndefined();

    await ok(f.home, ['stop', '--all']);
    const refused = await cli(f.home, ['resume'], ana.env);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toMatch(/only you can run `antctl resume`/);
    expect(
      (await f.ledger.history({ type: 'command.refused' })).some(
        (row) => (row.body as { command?: string }).command === 'resume',
      ),
    ).toBe(true);
    expect(await f.ledger.hold()).toMatchObject({ by: 'you' });
    await ok(f.home, ['resume']);
    expect(await f.ledger.hold()).toBeUndefined();
  });
});

describe('a daemon in its own process (FR-11.08, FR-11.11, FR-11.12)', () => {
  it('--detach returns once it runs; killing it leaves no agent it started running', async () => {
    const f = await fleet();
    fastCycle(f.home);
    const id = await task(f);
    const started = await cli(f.home, ['daemon', '--detach'], process.env);
    expect(started.code, started.stderr).toBe(0);
    const pid = Number(/\(pid (\d+),/.exec(started.stdout)?.[1]);
    cleanups.push(() => killTree(pid));
    const run = await agentRunning(f, id);
    expect(run.pipe).toBe((await f.ledger.daemon())?.pipe);
    // Killed outright: its launcher sees the pipe close and ends the agent's tree.
    process.kill(pid, 'SIGKILL');
    expect(await processesGone([run.process!, run.launcher!])).toEqual([]);
  });

  it('after a crash mid-run, the next start ends that run and its agent, records both, and runs the task again', async () => {
    const f = await fleet();
    fastCycle(f.home);
    const id = await task(f);
    const child = spawn(process.execPath, [BIN, 'daemon', '--colony', f.home], {
      env: process.env,
      stdio: 'ignore',
      windowsHide: true,
    });
    cleanups.push(() => (child.pid === undefined ? Promise.resolve() : killTree(child.pid)));
    const run = await agentRunning(f, id);
    // The daemon crashes: killed outright, its run stays `running` in the ledger. Its launcher
    // ends the agent as the pipe closes (on Windows the OS would take it anyway), so an agent left
    // alive is a stand-in process, recorded as the run's agent for a later turn.
    process.kill(child.pid!, 'SIGKILL');
    expect(await processesGone([run.process!, run.launcher!])).toEqual([]);
    const standIn = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    standIn.unref();
    cleanups.push(() => killTree(standIn.pid!));
    const [agent] = await identify([standIn.pid!]);
    await f.ledger.recordProcess(run.id, 2, agent!);
    expect((await f.ledger.run(run.id))?.state).toBe('running');

    const { log } = await daemonHere(f);
    const first = (await f.ledger.run(run.id))!;
    expect(first.endReason).toBe('interrupted');
    expect(await processesGone([agent!])).toEqual([]);
    const reconciled = (await f.ledger.history({ type: DAEMON_EVENTS.reconciled })).at(-1)!;
    expect(reconciled.body).toMatchObject({
      runs: [run.id],
      processes: [{ run: run.id, what: 'agent', pid: agent!.pid }],
      chain: 'ok',
    });
    expect(log.some((line) => /^reconciled: 1 run\(s\) ended interrupted/.test(line))).toBe(true);
    // Its task gets a new run, which resumes the session and reports.
    const second = await until('a new run', async () => (await f.ledger.runs(id))[1]);
    expect((await ended(f, second.id)).endReason).toBe('report');
    expect((await f.ledger.task(id))?.state).toBe('done');
  }, 60_000);
});
