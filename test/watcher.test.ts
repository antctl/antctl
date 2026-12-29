// P06 phase 12: the stuck watcher (ADR-0021; FR-11.21–FR-11.24; P06 points 0.14, 0.20). A run with
// a long silent command isn't quiet; a quiet run is reported to its assigner and keeps running, and
// past three times its threshold ends `stuck` with its task back with its assigner and its owner
// kept; an hour asleep counts as one tick; a run spinning the CPU is stopped at its turn's time
// limit; a run going quiet while modifications reload is still noticed; each of the four cases is
// an alert for the assigner; a run's leftover processes are a notice to you; every prompt and how
// its turn ended are recorded. The unit tests drive the watcher with a fake clock and process
// table; the daemon's use the fake agent tool, and each daemon a test starts is stopped by it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Daemon } from '../src/daemon/daemon.js';
import { StuckWatcher } from '../src/daemon/watcher.js';
import { ModHost } from '../src/host/client.js';
import { WORK_EVENTS, type Ledger, type RunRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { AwakeClock } from '../src/proc/awake.js';
import { killTree } from '../src/proc/kill.js';
import type { ProcessRow } from '../src/proc/table.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, fleet, ok } from './goal-helpers.js';
import { folder } from './work-helpers.js';

const MINUTE = 60_000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Waits until `check` gives something, or fails after `ms`. */
async function until<T>(what: string, check: () => Promise<T | undefined | false>, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The run.stuck rows of `run`, by case. */
async function stuckRows(ledger: Ledger, run: string) {
  return (await ledger.history({ type: WORK_EVENTS.runStuck }))
    .map((row) => row.body as { run: string; case: string; stopped?: boolean; why: string })
    .filter((body) => body.run === run);
}

describe('the watcher on a fake clock and process table (FR-11.22, FR-11.23)', () => {
  const AGENT = { pid: 100, startedAt: 1_000_000 };

  /** A run of ana's task, its assigner `assigner`, watched with a fake clock and table. */
  async function watched(assigner: 'you' | 'person:bo' = 'you') {
    const home = await fleet();
    const goal = await addGoal(home, ['tidy up']);
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    const [task] = await ledger.addTasks(
      [{ goal, title: 'tidy', owner: 'person:ana', lane: 'claude-code/haiku' }],
      { assigner },
    );
    const run = await ledger.startRun({
      task: task!.id,
      lane: 'claude-code/haiku',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'medium',
    });
    let now = 0;
    const clock = new AwakeClock(() => now);
    const table = new Map<number, ProcessRow>([
      [
        AGENT.pid,
        { pid: AGENT.pid, ppid: 1, startedAt: AGENT.startedAt, cpuMs: 50, name: 'node.exe' },
      ],
    ]);
    const stops: string[] = [];
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 15_000 },
    };
    const watcher = new StuckWatcher({
      ledger,
      home,
      settings: () => settings,
      stop: (_run, why) => stops.push(why),
      log: () => undefined,
      clock,
      wall: () => AGENT.startedAt + 60_000 + now,
      readTable: () => Promise.resolve(table),
      isAlive: () => Promise.resolve(false),
    });
    watcher.started(run, 1, AGENT, { pid: 99, startedAt: AGENT.startedAt });
    /** Moves awake time on by `ms` in 5 s ticks, the watcher looking every 15 s. */
    const advance = async (ms: number): Promise<void> => {
      for (let done = 0; done < ms; done += 5_000) {
        now += 5_000;
        clock.tick();
        if (now % 15_000 === 0) await watcher.check();
      }
    };
    return {
      home,
      ledger,
      run,
      watcher,
      table,
      stops,
      advance,
      sleep: (ms: number) => {
        now += ms;
      },
    };
  }

  it('a run whose silent command runs for 20 minutes is not quiet', async () => {
    const w = await watched();
    w.table.set(101, {
      pid: 101,
      ppid: AGENT.pid,
      startedAt: AGENT.startedAt + 1000,
      cpuMs: 0,
      name: 'cargo.exe',
    });
    await w.advance(20 * MINUTE);
    expect(await stuckRows(w.ledger, w.run.id)).toEqual([]);
    expect(w.stops).toEqual([]);
  });

  it('a quiet run is told to its assigner once per stretch and keeps running; at 3 times it is stopped', async () => {
    const w = await watched();
    await w.advance(9.5 * MINUTE);
    expect(await stuckRows(w.ledger, w.run.id)).toEqual([]);
    await w.advance(MINUTE);
    expect(await stuckRows(w.ledger, w.run.id)).toEqual([
      expect.objectContaining({ case: 'quiet', why: expect.stringMatching(/keeps running/) }),
    ]);
    const alerts = (await w.ledger.inbox('you')).filter((item) => item.kind === 'alert');
    expect(alerts).toHaveLength(1);
    expect(w.stops).toEqual([]);
    await w.advance(5 * MINUTE);
    expect(await stuckRows(w.ledger, w.run.id)).toHaveLength(1);
    // An action starts a new stretch: told again after another threshold.
    w.watcher.line(w.run.id, 'working on it');
    // The processes are read once a minute, so it may be told up to a minute later.
    await w.advance(11.5 * MINUTE);
    expect(await stuckRows(w.ledger, w.run.id)).toHaveLength(2);
    await w.advance(20 * MINUTE);
    const rows = await stuckRows(w.ledger, w.run.id);
    expect(rows.at(-1)).toMatchObject({ case: 'quiet', stopped: true });
    expect(w.stops).toEqual([
      expect.stringMatching(/3 times its threshold of 10 min, and is stopped/),
    ]);
  });

  it('an hour asleep counts as one tick: no quiet alert, no stop', async () => {
    const w = await watched();
    await w.advance(5 * MINUTE);
    w.sleep(60 * MINUTE);
    await w.advance(15_000);
    expect(await stuckRows(w.ledger, w.run.id)).toEqual([]);
    expect(w.stops).toEqual([]);
  });

  it('each of the four cases is an alert for the assigner', async () => {
    const w = await watched('person:bo');
    // Waits for input: idle, its last line a prompt.
    w.watcher.line(w.run.id, 'Overwrite config.json? [y/N]');
    await w.advance(30_000);
    // Refused: the adapter read a refusal.
    await w.watcher.turnEnded(w.run, 1, ['Bash: rm -rf build']);
    // Quiet past the threshold.
    w.watcher.started(w.run, 2, AGENT, { pid: 99, startedAt: AGENT.startedAt });
    // The processes are read once a minute, so it may be told up to a minute later.
    await w.advance(11.5 * MINUTE);
    // A question instead of a report: the run ends stuck after the redo.
    await w.watcher.ended(w.run, 'stuck', { stuck: 'question' });
    const cases = (await stuckRows(w.ledger, w.run.id)).map((row) => row.case);
    expect(cases).toEqual(['waits-for-input', 'quiet', 'question']);
    expect(await w.ledger.history({ type: WORK_EVENTS.runRefusal })).toHaveLength(1);
    const items = await w.ledger.inbox('person:bo');
    expect(items.filter((item) => item.kind === 'alert')).toHaveLength(4);
    expect(items.every((item) => item.task === w.run.task)).toBe(true);
  });
});

describe('the watcher in the daemon (FR-11.21–FR-11.24)', () => {
  /** A folder with the fake tool and ana on it, and a daemon with `settings`, stopped after the test. */
  async function daemonWith(
    daemon: Partial<Settings['daemon']>,
    runs: Partial<Settings['runs']> = {},
  ) {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['keep going']);
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 300, wakeWindowMs: 0, ...daemon },
      runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000, ...runs },
    };
    const host = new ModHost({ env: { ...process.env } });
    const log: string[] = [];
    const d = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: () => Promise.resolve(settings),
      log: (line) => log.push(line),
    });
    cleanups.push(async () => {
      await d.stop('the test ended');
      await host.stop();
    });
    const task = (lane: string): Promise<string> =>
      assign(home, [
        'ana',
        '--goal',
        goal,
        '--lane',
        lane,
        '--task',
        'go on',
        '--done-when',
        'done',
      ]);
    const runOf = (id: string): Promise<RunRow> =>
      until(`task ${id}'s run`, async () => (await ledger.runs(id))[0]);
    const ended = (id: string): Promise<RunRow> =>
      until(`run ${id}'s end`, async () => {
        const found = await ledger.run(id);
        return found?.state === 'ended' ? found : undefined;
      });
    return { home, sessions, ledger, host, log, task, runOf, ended };
  }

  it('a quiet run is told, keeps running, and past 3 times ends stuck, even while modifications reload', async () => {
    // Long enough that a watcher pass delayed under a full test run still sees it quiet first; the
    // quiet tool never prints, so its start timeout must outlast the stop.
    const d = await daemonWith({ quietMs: 4_000, quietStopTimes: 3 }, { startTimeoutMs: 60_000 });
    const id = await d.task('fake/quiet');
    const run = await until('its agent', async () =>
      (await d.ledger.runs(id)).find((one) => one.process !== null),
    );
    // The modification host goes away, as in a reload: the watcher doesn't use it.
    await d.host.stop();
    const told = await until('the quiet alert', async () => (await stuckRows(d.ledger, run.id))[0]);
    expect(told).toMatchObject({ case: 'quiet' });
    expect(told.stopped).toBeUndefined();
    const end = await d.ended(run.id);
    expect(end.endReason).toBe('stuck');
    const task = (await d.ledger.task(id))!;
    expect(task).toMatchObject({ state: 'awaiting-assigner', owner: 'person:ana' });
    expect((await stuckRows(d.ledger, run.id)).at(-1)).toMatchObject({ stopped: true });
    const alerts = (await d.ledger.inbox('you')).filter((item) => item.kind === 'alert');
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    // Its leases are freed with it.
    expect((await d.ledger.leases()).filter((lease) => lease.name !== 'daemon')).toEqual([]);
  }, 90_000);

  it('a run spinning the CPU without output is never quiet and is stopped at its time limit', async () => {
    const d = await daemonWith({ quietMs: 1_000 }, { turnTimeoutMs: 5_000 });
    const id = await d.task('fake/spin');
    const end = await d.ended((await d.runOf(id)).id);
    expect(end.endReason).toBe('stuck');
    const cases = (await stuckRows(d.ledger, end.id)).map((row) => row.case);
    expect(cases).toEqual(['time-limit']);
    expect((await d.ledger.task(id))?.state).toBe('awaiting-assigner');
  }, 90_000);

  it('a question, a refusal and a leftover process are each told; every prompt is recorded', async () => {
    const d = await daemonWith({ quietMs: 10 * MINUTE });
    const silent = await d.task('fake/silent');
    const refuse = await d.task('fake/refuse');
    const leftover = await d.task('fake/leftover');
    const [a, b, c] = await Promise.all(
      [silent, refuse, leftover].map(async (id) => d.ended((await d.runOf(id)).id)),
    );
    const pidFile = path.join(path.dirname(d.sessions), 'leftover.pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    cleanups.push(() => killTree(pid).catch(() => undefined));
    // A question instead of a report: stuck after the redo.
    expect(a!.endReason).toBe('stuck');
    expect((await stuckRows(d.ledger, a!.id)).map((row) => row.case)).toEqual(['question']);
    // A refusal the adapter read: recorded and told; the run still reported.
    expect(b!.endReason).toBe('report');
    const [refusal] = await d.ledger.history({ type: WORK_EVENTS.runRefusal });
    expect(refusal?.body).toMatchObject({ run: b!.id, refusals: ['Bash: rm -rf build (denied)'] });
    // A process it left running: a notice for you.
    expect(c!.endReason).toBe('report');
    const [left] = await until('the leftover notice', async () => {
      const rows = await d.ledger.history({ type: WORK_EVENTS.runLeftovers });
      return rows.length > 0 ? rows : undefined;
    });
    expect(left?.body).toMatchObject({ run: c!.id, processes: [expect.objectContaining({ pid })] });
    const yours = await d.ledger.inbox('you');
    expect(
      yours
        .filter((item) => item.kind === 'alert')
        .map((item) => item.task)
        .sort(),
    ).toEqual([silent, refuse].sort());
    expect(yours.some((item) => item.kind === 'notice' && item.task === leftover)).toBe(true);
    // Every prompt and how its turn ended (FR-11.24): the brief, then the redo.
    const turns = (await d.ledger.history({ type: 'run.turn' }))
      .map((row) => row.body as { run: string; prompt_kind: string; prompt: string; ended: string })
      .filter((body) => body.run === a!.id);
    expect(turns.map((turn) => [turn.prompt_kind, turn.ended])).toEqual([
      ['brief', 'no report (exit 0)'],
      ['redo', 'no report (exit 0)'],
    ]);
    expect(turns[0]!.prompt).toContain('go on');
    expect(turns[1]!.prompt).toMatch(/Your turn ended without a report/);
  }, 90_000);
});
