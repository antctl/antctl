// P06 phase 11: processes and triggers (ADR-0026; FR-01.08, FR-01.13, FR-11.16, FR-11.17,
// FR-11.19, FR-11.20, FR-11.29; P06 points 0.18, 0.19). A schedule missed while the daemon was off
// fires once; `skip_if` runs as a check in the modification host, never as a command; a message
// fires a process once; a plain `done` isn't delivered and a `failed` one reaches `report_to`; a
// retired process doesn't fire; a one-time process's goal is done with its task; built-in and
// trigger events fire the processes that name them; a trigger that keeps failing backs off and
// tells you once. Every agent is the fake tool; a daemon a test starts is stopped by the test.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Daemon } from '../src/daemon/daemon.js';
import { fireProcesses, type FireDeps } from '../src/daemon/fire.js';
import { backoff, MAX_BACKOFF_MS, pollTriggers } from '../src/daemon/triggers.js';
import { ModHost } from '../src/host/client.js';
import { PROCESS_EVENTS, TRIGGER_EVENTS, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { core, longTaskId, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { folder } from './work-helpers.js';

const HOUR = 60 * 60_000;

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Fleet {
  home: string;
  ledger: Ledger;
  deps: FireDeps;
  log: string[];
}

/** A folder with the fake tool ready and the ledger as the harness. */
async function fleet(settings: Settings = SETTINGS): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  const host = new ModHost({ env: { ...process.env } });
  cleanups.push(() => host.stop());
  const log: string[] = [];
  const deps: FireDeps = {
    ledger,
    home,
    loader: new PartsLoader({ home }),
    host,
    settings,
    log: (line) => log.push(line),
  };
  return { home, ledger, deps, log };
}

/** Makes process `name` with `flow` as its `process.md`; when it was created (ms). */
async function makeProcess(
  f: Fleet,
  name: string,
  args: string[],
  flow = 'Tidy the inbox.\n',
): Promise<number> {
  const files = path.join(tempDir(), 'flow');
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, 'process.md'), flow);
  await ok(f.home, ['create', 'process', name, '--report-to', 'you', '--files', files, ...args]);
  return Date.parse((await f.ledger.agent(name))!.createdAt);
}

/** The process's firings and skips. */
async function firings(f: Fleet, name: string) {
  const fired = (await f.ledger.history({ type: PROCESS_EVENTS.fired })).filter(
    (row) => (row.body as { process?: string }).process === name,
  );
  const skipped = (await f.ledger.history({ type: PROCESS_EVENTS.skipped })).filter(
    (row) => (row.body as { process?: string }).process === name,
  );
  return { fired, skipped };
}

/** Moves a firing's task out of the way: stopped before it ran, it is dropped (P92). */
async function drop(f: Fleet, task: string): Promise<void> {
  await ok(f.home, ['stop', task]);
  expect((await f.ledger.task(task))?.state).toBe('dropped');
}

describe('schedules (FR-01.08, FR-11.19)', () => {
  it('an hourly process whose daemon was off for five hours fires once at start', async () => {
    const f = await fleet();
    const created = await makeProcess(f, 'tidy', [
      '--mode',
      'ongoing',
      '--schedule',
      '0 * * * *',
      '--lane',
      'fake/report',
    ]);
    const now = created + 5 * HOUR;
    const first = await fireProcesses(f.deps, now);
    expect(first.fired).toEqual([expect.objectContaining({ process: 'tidy', cause: 'schedule' })]);
    const task = (await f.ledger.task(first.fired[0]!.task!))!;
    expect(task).toMatchObject({ owner: 'process:tidy', assigner: 'you', state: 'queued' });
    expect(task.lane).toBe('fake/report');
    const goal = (await f.ledger.goal(task.goal!))!;
    expect(goal).toMatchObject({ process: 'tidy', processMode: 'ongoing', planner: 'you' });
    expect(goal.creator).toBe('process:tidy');
    // Its brief is process.md, with the firing as its inputs.
    const brief = (await f.ledger.brief(task.id))!.text;
    expect(brief).toContain('Tidy the inbox.');
    expect(brief).toMatch(/## Inputs\n\nFired by its schedule \(0 \* \* \* \*\), due /);
    // The next hour comes, but the firing still waits: the schedule adds none.
    expect((await fireProcesses(f.deps, now + HOUR)).fired).toEqual([]);
    expect(first.nextAt).toBeGreaterThan(now);
    // Once it's out of the way, the next time fires once more, under the same standing goal.
    await drop(f, task.id);
    const again = await fireProcesses(f.deps, now + 3 * HOUR);
    expect(again.fired).toHaveLength(1);
    expect((await f.ledger.task(again.fired[0]!.task!))?.goal).toBe(goal.id);
  });

  it("a retired process's schedule starts nothing", async () => {
    const f = await fleet();
    const created = await makeProcess(f, 'tidy', ['--schedule', '0 * * * *', '--mode', 'ongoing']);
    await ok(f.home, ['retire', 'process', 'tidy']);
    expect((await fireProcesses(f.deps, created + 5 * HOUR)).fired).toEqual([]);
    expect((await firings(f, 'tidy')).fired).toEqual([]);
  });

  it('nothing fires under a stop --all hold; resume lets the missed time fire once', async () => {
    const f = await fleet();
    const created = await makeProcess(f, 'tidy', ['--schedule', '0 * * * *', '--mode', 'ongoing']);
    await ok(f.home, ['stop', '--all']);
    expect((await fireProcesses(f.deps, created + 3 * HOUR)).fired).toEqual([]);
    await ok(f.home, ['resume']);
    expect((await fireProcesses(f.deps, created + 3 * HOUR)).fired).toHaveLength(1);
  });
});

describe('skip_if (FR-01.08, FR-04.06)', () => {
  it('a firing its check holds for starts no run, and no command line from skip_if is ever run', async () => {
    const f = await fleet();
    const watched = path.join(f.home, 'watched');
    mkdirSync(watched, { recursive: true });
    writeFileSync(path.join(watched, 'a.txt'), 'one\n');
    const created = await makeProcess(f, 'tidy', [
      '--mode',
      'ongoing',
      '--schedule',
      '* * * * *',
      '--lane',
      'fake/report',
      '--skip-if',
      'unchanged',
      '--skip-arg',
      'path=watched',
    ]);
    // First look: nothing saved yet, so it runs.
    const first = await fireProcesses(f.deps, created + 2 * 60_000);
    expect(first.fired[0]?.task).toBeDefined();
    await drop(f, first.fired[0]!.task!);
    // Unchanged since: skipped, with no task and no run.
    const tasksBefore = (await f.ledger.tasks()).length;
    const second = await fireProcesses(f.deps, created + 4 * 60_000);
    expect(second.fired).toEqual([
      expect.objectContaining({
        cause: 'schedule',
        skipped: 'watched is unchanged since the last run',
      }),
    ]);
    expect((await f.ledger.tasks()).length).toBe(tasksBefore);
    const { fired, skipped } = await firings(f, 'tidy');
    expect(skipped).toHaveLength(1);
    expect(fired.at(-1)?.body).toMatchObject({ check: { name: 'unchanged', result: 'skip' } });
    expect(await f.ledger.history({ type: WORK_EVENTS.runStarted })).toEqual([]);
    // A change: it runs again.
    writeFileSync(path.join(watched, 'b.txt'), 'two\n');
    const third = await fireProcesses(f.deps, created + 6 * 60_000);
    expect(third.fired[0]?.task).toBeDefined();

    // A skip_if naming a command line is no check: the process is invalid and never fires, and the
    // command never runs.
    const proof = path.join(f.home, 'ran.txt');
    const evil = await makeProcess(f, 'evil', ['--mode', 'ongoing', '--schedule', '* * * * *']);
    const toml = path.join(f.home, 'processes', 'evil', 'process.toml');
    const command = `node -e "require('fs').writeFileSync('${proof.replaceAll('\\', '/')}', 'x')"`;
    writeFileSync(
      toml,
      readFileSync(toml, 'utf8').replace(
        'scope = "global"\n',
        `scope = "global"\nskip_if = ${JSON.stringify(command)}\n`,
      ),
    );
    expect(readFileSync(toml, 'utf8')).toContain('skip_if = "node -e');
    expect((await fireProcesses(f.deps, evil + 5 * 60_000)).fired).toEqual([]);
    expect((await firings(f, 'evil')).fired).toEqual([]);
    expect(existsSync(proof)).toBe(false);
  });
});

describe('messages and events (FR-01.08, FR-11.17)', () => {
  it('a message to a process fires it once, with the message as its input', async () => {
    const f = await fleet();
    await makeProcess(f, 'tidy', ['--mode', 'ongoing', '--messages', '--lane', 'fake/report']);
    await ok(f.home, ['message', 'tidy', 'please tidy the drafts']);
    const now = Date.now();
    const first = await fireProcesses(f.deps, now);
    expect(first.fired).toEqual([expect.objectContaining({ cause: 'message' })]);
    const brief = (await f.ledger.brief(first.fired[0]!.task!))!.text;
    expect(brief).toContain('message from you: please tidy the drafts');
    expect((await fireProcesses(f.deps, now)).fired).toEqual([]);
    expect(await f.ledger.pendingItems()).toEqual([]);
  });

  it("a built-in event fires the process that names it, never for the process's own task", async () => {
    const f = await fleet();
    await makeProcess(f, 'watcher', [
      '--mode',
      'ongoing',
      '--event',
      'task.done',
      '--lane',
      'fake/report',
    ]);
    await fireProcesses(f.deps, Date.now()); // the scan starts from here
    await ok(f.home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = (await ok(f.home, ['goal', 'add', 'ship it'])).split('\n')[0]!.trim();
    const id = await longTaskId(
      f.home,
      await ok(f.home, [
        'assign',
        'ana',
        '--goal',
        goal,
        '--task',
        'ship',
        '--done-when',
        'shipped',
      ]),
    );
    const run = await f.ledger.startRun({
      task: id,
      lane: 'fake/report',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'medium',
    });
    await f.ledger.endRun(run.id, { reason: 'report', task: 'done' });
    // A mistake in lanes.toml at that moment loses no event.
    const lanes = path.join(f.home, 'lanes.toml');
    const good = readFileSync(lanes, 'utf8');
    writeFileSync(lanes, `${good}\n[lanes`);
    await expect(fireProcesses(f.deps, Date.now())).rejects.toThrow('lanes.toml');
    writeFileSync(lanes, good);
    const fired = await fireProcesses(f.deps, Date.now());
    expect(fired.fired).toEqual([expect.objectContaining({ process: 'watcher', cause: 'event' })]);
    const own = fired.fired[0]!.task!;
    expect((await firings(f, 'watcher')).fired[0]?.body).toMatchObject({
      type: 'task.done',
      trigger: 'built-in',
      event_task: id,
    });
    // Its own task finishing fires nothing.
    const ownRun = await f.ledger.startRun({
      task: own,
      lane: 'fake/report',
      kind: 'process',
      agent: 'process:watcher',
      why: 'test',
      effort: 'medium',
    });
    await f.ledger.endRun(ownRun.id, { reason: 'report', task: 'done' });
    expect((await fireProcesses(f.deps, Date.now())).fired).toEqual([]);
  });
});

describe('a process with no model it may use', () => {
  it('keeps no other one from firing, and you are told once', async () => {
    const f = await fleet();
    await makeProcess(f, 'audit', ['--mode', 'ongoing', '--messages']);
    await makeProcess(f, 'tidy', ['--mode', 'ongoing', '--messages', '--lane', 'fake/report']);
    const lanes = path.join(f.home, 'lanes.toml');
    const strong = readFileSync(lanes, 'utf8').replace(/tier = "(cheap|mid)"/g, 'tier = "strong"');
    writeFileSync(lanes, strong);
    for (const name of ['audit', 'tidy']) await ok(f.home, ['message', name, 'go']);
    const fired = await fireProcesses(f.deps, Date.now());
    expect(fired.fired).toEqual([expect.objectContaining({ process: 'tidy' })]);
    expect((await fireProcesses(f.deps, Date.now())).fired).toEqual([]);
    expect(f.log.filter((line) => line.startsWith("process audit didn't fire"))).toHaveLength(1);
    expect(await f.ledger.history({ type: PROCESS_EVENTS.notFired })).toHaveLength(1);
    // Its message waits for a model.
    expect((await f.ledger.pendingItems()).map((one) => one.recipient)).toContain('process:audit');
  });
});

describe('one-time processes (FR-11.19)', () => {
  it("a once process's goal is done when its task is, and it fires no more", async () => {
    const f = await fleet();
    await makeProcess(f, 'setup', ['--messages', '--lane', 'fake/report']);
    await ok(f.home, ['message', 'setup', 'go']);
    const fired = await fireProcesses(f.deps, Date.now());
    const task = (await f.ledger.task(fired.fired[0]!.task!))!;
    const goal = task.goal!;
    expect((await f.ledger.goal(goal))?.processMode).toBe('once');
    const run = await f.ledger.startRun({
      task: task.id,
      lane: 'fake/report',
      kind: 'process',
      agent: 'process:setup',
      why: 'test',
      effort: 'medium',
    });
    await f.ledger.endRun(run.id, { reason: 'report', task: 'done' });
    expect((await f.ledger.goal(goal))?.state).toBe('done');
    // Nothing tells its planner: the goal closed itself.
    expect((await f.ledger.inbox('you')).filter((item) => item.goal === goal)).toEqual([]);
    await ok(f.home, ['message', 'setup', 'again']);
    expect((await fireProcesses(f.deps, Date.now())).fired).toEqual([]);
  });
});

describe('reports of processes (FR-01.13, FR-11.19)', () => {
  it("a plain done isn't delivered, a failed one reaches report_to; one firing runs at a time", async () => {
    const f = await fleet();
    await makeProcess(f, 'tidy', ['--mode', 'ongoing', '--messages', '--lane', 'fake/report']);
    await makeProcess(
      f,
      'audit',
      ['--mode', 'ongoing', '--messages', '--lane', 'fake/report'],
      'Audit the logs. fake:status=failed\n',
    );
    // Two messages to tidy: two firings, run one after the other. Sent before the daemon starts, so
    // its first cycle finds them: a poke alone runs the light pass, which fires no process.
    await ok(f.home, ['message', 'tidy', 'first']);
    await ok(f.home, ['message', 'tidy', 'second']);
    await ok(f.home, ['message', 'audit', 'look']);
    const host = new ModHost({ env: { ...process.env } });
    const daemon = await Daemon.start({
      home: f.home,
      homedir: homedir(),
      env: process.env,
      ledger: f.ledger,
      host,
      loader: new PartsLoader({ home: f.home }),
      settings: () => Promise.resolve(SETTINGS),
      log: (line) => f.log.push(line),
    });
    cleanups.push(async () => {
      await daemon.stop('the test ended');
      await host.stop();
    });
    const end = Date.now() + 60_000;
    let tasks = await f.ledger.tasks();
    while (
      Date.now() < end &&
      (tasks.length < 3 ||
        tasks.some((task) => task.state !== 'done' && task.state !== 'awaiting-assigner'))
    ) {
      daemon.poke();
      await new Promise((resolve) => setTimeout(resolve, 200));
      tasks = await f.ledger.tasks();
    }
    const tidy = tasks.filter((task) => task.owner === 'process:tidy');
    const audit = tasks.filter((task) => task.owner === 'process:audit');
    expect(tidy.map((task) => task.state)).toEqual(['done', 'done']);
    expect(audit.map((task) => task.state)).toEqual(['awaiting-assigner']);
    // The two firings of tidy never ran side by side.
    const [a, b] = await Promise.all(tidy.map(async (task) => (await f.ledger.runs(task.id))[0]!));
    expect(a!.endedAt! <= b!.startedAt || b!.endedAt! <= a!.startedAt).toBe(true);
    const yours = await f.ledger.inbox('you');
    expect(yours.filter((item) => item.kind === 'report').map((item) => item.task)).toEqual([
      audit[0]!.id,
    ]);
    // The plain reports are recorded all the same.
    for (const task of tidy) {
      expect(await f.ledger.report((await f.ledger.runs(task.id))[0]!.id)).toBeDefined();
    }
  });
});

describe('triggers (FR-11.16, FR-11.29)', () => {
  it("a trigger's events are written as external and fire the process that names them", async () => {
    const f = await fleet();
    writePart(f.home, 'ticker', {
      kind: 'trigger',
      extra: '\n[trigger]\npoll_seconds = 30',
      code: `export function poll(state) {
  const n = ((state && state.n) || 0) + 1;
  return { events: [{ type: 'ticker.ticked', payload: { n } }, { type: 'Bad Type' }], requests: [], state: { n } };
}\n`,
    });
    await makeProcess(f, 'tock', [
      '--mode',
      'ongoing',
      '--event',
      'ticker.ticked',
      '--lane',
      'fake/report',
    ]);
    const now = Date.now();
    await fireProcesses(f.deps, now);
    const polled = await pollTriggers(f.deps, now);
    expect(polled).toMatchObject({ polled: ['trigger/ticker'], events: 1, failed: [] });
    expect(polled.nextAt).toBe(now + 30_000);
    const [event] = await f.ledger.history({ type: TRIGGER_EVENTS.event });
    expect(event).toMatchObject({
      origin: 'external',
      body: { type: 'ticker.ticked', payload: { n: 1 } },
    });
    expect(f.log.join('\n')).toMatch(/an event was left out: "Bad Type" isn't an event type/);
    // Not due again until its interval has passed; its state was kept.
    expect((await pollTriggers(f.deps, now + 1000)).polled).toEqual([]);
    await pollTriggers(f.deps, now + 30_000);
    expect((await f.ledger.history({ type: TRIGGER_EVENTS.event })).at(-1)?.body).toMatchObject({
      payload: { n: 2 },
    });
    const fired = await fireProcesses(f.deps, now + 30_000);
    expect(fired.fired.map((one) => one.cause)).toEqual(['event', 'event']);
  });

  it('a trigger that throws ten times is still polled, less often, and you were told once', async () => {
    const f = await fleet({ ...SETTINGS, daemon: { ...SETTINGS.daemon, cycleMs: 15_000 } });
    writePart(f.home, 'boom', {
      kind: 'trigger',
      code: "export function poll() { throw new Error('no network'); }\n",
    });
    let now = Date.now();
    const waits: number[] = [];
    for (let i = 0; i < 10; i++) {
      const polled = await pollTriggers(f.deps, now);
      expect(polled.polled).toEqual(['trigger/boom']);
      expect(polled.failed).toEqual(['trigger/boom']);
      waits.push(polled.nextAt! - now);
      // Not polled before its wait is over.
      expect((await pollTriggers(f.deps, now + 1)).polled).toEqual([]);
      now = polled.nextAt!;
    }
    expect(waits).toEqual(Array.from({ length: 10 }, (_, i) => backoff(i + 1, 15_000)));
    expect(waits.slice(0, 3)).toEqual([30_000, 60_000, 120_000]);
    expect(waits.at(-1)).toBe(MAX_BACKOFF_MS);
    expect(await f.ledger.history({ type: TRIGGER_EVENTS.failed })).toHaveLength(1);
    const alerts = (await f.ledger.inbox('you')).filter((item) => item.kind === 'alert');
    expect(alerts).toHaveLength(1);
  });
});
