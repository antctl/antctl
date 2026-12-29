// P12 phase 8: pausing and resuming an agent, and firing a process now (FR-11.32, FR-11.33,
// FR-03.23; P12 point 0.7). A paused person or process gets no new runs while its running run goes
// on to its report; anyone may pause, and resuming one you paused is yours only; a paused process
// doesn't fire, and its missed schedule fires once when it's resumed. `fire` makes one firing with
// no `skip_if`, refused (exit 3, recorded) while one of it runs or waits, or while it's paused.
// Every agent is the fake tool; a daemon a test starts is stopped by the test.
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTime } from '../src/agents/schedule.js';
import { Daemon } from '../src/daemon/daemon.js';
import { fireProcesses, nextFiring, type FireDeps } from '../src/daemon/fire.js';
import { ModHost } from '../src/host/client.js';
import {
  CALL_EVENTS,
  PAUSE_EVENTS,
  PROCESS_EVENTS,
  WORK_EVENTS,
  type Ledger,
} from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import { runDirs } from '../src/runs/folder.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, fleet as personFleet, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const HOUR = 60 * 60_000;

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
  ledger: Ledger;
  deps: FireDeps;
}

/** A folder with the fake tool ready, ana and bo on `fake/wait-go`, and the ledger as the harness. */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/wait-go']);
  await ok(home, ['create', 'person', 'bo', '--lane', 'fake/wait-go']);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  const host = new ModHost({ env: { ...process.env } });
  cleanups.push(() => host.stop());
  const deps: FireDeps = {
    ledger,
    home,
    loader: new PartsLoader({ home }),
    host,
    settings: SETTINGS,
    log: () => undefined,
  };
  return { home, ledger, deps };
}

/** A daemon in this process, stopped after the test. */
async function daemonHere(f: Fleet): Promise<Daemon> {
  const host = new ModHost({ env: { ...process.env } });
  const daemon = await Daemon.start({
    home: f.home,
    homedir: homedir(),
    env: process.env,
    ledger: f.ledger,
    host,
    loader: new PartsLoader({ home: f.home }),
    settings: () => Promise.resolve(SETTINGS),
    log: () => undefined,
  });
  cleanups.push(async () => {
    await daemon.stop('the test ended');
    await host.stop();
  });
  return daemon;
}

/** Makes process `name` with `args`; when it was created (ms). */
async function makeProcess(f: Fleet, name: string, args: string[]): Promise<number> {
  const files = path.join(tempDir(), 'flow');
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, 'process.md'), 'Tidy the inbox.\n');
  await ok(f.home, ['create', 'process', name, '--report-to', 'you', '--files', files, ...args]);
  return Date.parse((await f.ledger.agent(name))!.createdAt);
}

/** Gives `to` a task on `fake/wait-go` under a new goal; its id. */
async function task(f: Fleet, to = 'ana'): Promise<string> {
  const goal = await addGoal(f.home, [`work for ${to}`]);
  return assign(f.home, [to, '--goal', goal, '--task', 'go on', '--done-when', 'done']);
}

describe('pause and resume an agent (FR-11.32)', () => {
  it("a paused agent's running run goes on to its report, and no new run starts until resume", async () => {
    const f = await fleet();
    const daemon = await daemonHere(f);
    const first = await task(f);
    const run = await until('the first run', async () =>
      (await f.ledger.runs(first)).find((one) => one.state === 'running' && one.process !== null),
    );
    expect(await ok(f.home, ['pause', 'ana', '--why', 'a test'])).toMatch(
      new RegExp(
        `^paused person:ana: it gets no new runs until \`${COMMAND} resume ana\`; its running run ends normally \\(row #\\d+\\)\\n$`,
      ),
    );
    const paused = (await f.ledger.history({ type: PAUSE_EVENTS.paused })).at(-1)!;
    expect(paused.actor).toBe('local');
    expect(paused.body).toEqual({ agent: 'person:ana', by: 'you', why: 'a test' });
    const status = JSON.parse(await ok(f.home, ['status', '--full', '--json'])) as {
      agents: { name: string; state: string; paused?: { by: string; why?: string } }[];
    };
    expect(status.agents.find((one) => one.name === 'ana')).toMatchObject({
      state: 'paused',
      paused: { by: 'you', why: 'a test' },
    });
    expect(status.agents.find((one) => one.name === 'bo')?.state).toBe('ready');
    expect(await ok(f.home, ['status', '--all'])).toMatch(/ana: paused by you, .* \(a test\); /);
    expect(await ok(f.home, ['status', 'ana'])).toContain('  paused by you, ');
    // A second pause leaves the first as it is.
    expect(await ok(f.home, ['pause', 'ana'])).toMatch(/is paused already \(by you\)/);

    // Its running run goes on to its report.
    const second = await task(f);
    writeFileSync(path.join(runDirs(f.home, first).dir, 'go'), '');
    const ended = await until('the first run to end', async () => {
      const one = await f.ledger.run(run.id);
      return one?.state === 'ended' ? one : undefined;
    });
    expect(ended.endReason).toBe('report');
    expect((await f.ledger.task(first))?.state).toBe('done');
    // No new run starts for it, whatever pokes the daemon; bo still gets one.
    const bos = await task(f, 'bo');
    await until('bo to start', async () => (await f.ledger.runs(bos)).length > 0);
    daemon.poke();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await f.ledger.runs(second)).toEqual([]);
    expect((await f.ledger.task(second))?.state).toBe('queued');

    expect(await ok(f.home, ['resume', 'ana'])).toMatch(
      /^resumed person:ana: it gets runs again \(the pause by you is lifted, row #\d+\)\n$/,
    );
    const resumed = (await f.ledger.history({ type: PAUSE_EVENTS.resumed })).at(-1)!;
    expect(resumed.body).toEqual({ agent: 'person:ana', by: 'you', paused_by: 'you' });
    await until('a run of the second task', async () => (await f.ledger.runs(second)).length > 0);
    expect(await ok(f.home, ['resume', 'ana'])).toBe(
      "person:ana isn't paused: nothing to resume\n",
    );
  }, 90_000);

  it("anyone may pause; your pause is lifted only by you, an agent's by anyone (FR-03.23)", async () => {
    const home = await personFleet(['ana', 'bo']);
    const bo = await liveRun(home, 'person:bo');
    // An agent's run pauses ana; anyone (bo again) may lift it.
    await ok(home, ['pause', 'ana'], bo.env);
    const byBo = await core(home).then(async (ledger) => {
      try {
        return (await ledger.history({ type: PAUSE_EVENTS.paused })).at(-1)!;
      } finally {
        await ledger.close();
      }
    });
    expect(byBo.actor).toBe(`run:${bo.run}`);
    expect(byBo.origin).toBe('agent');
    expect(byBo.body).toMatchObject({ agent: 'person:ana', by: 'person:bo' });
    await ok(home, ['resume', 'ana'], bo.env);
    // Your pause: the run's resume is refused with exit code 3, and recorded.
    await ok(home, ['pause', 'ana']);
    const refused = await cli(home, ['resume', 'ana'], bo.env);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain(`only you can run \`${COMMAND} resume ana\``);
    const ledger = await core(home);
    try {
      const row = (await ledger.history({ type: CALL_EVENTS.refused })).at(-1)!;
      expect(row.body).toMatchObject({ run: bo.run, command: 'resume ana' });
      expect((await ledger.pauses()).get('person:ana')?.by).toBe('you');
    } finally {
      await ledger.close();
    }
    await ok(home, ['resume', 'ana']);
    // A name that isn't an agent, and a retired one.
    expect((await cli(home, ['pause', 'nobody'])).code).toBe(1);
    await ok(home, ['retire', 'person', 'bo']);
    expect((await cli(home, ['pause', 'bo'])).stderr).toContain('person:bo is retired');
  });

  it("a paused process doesn't fire; its missed schedule fires once when it's resumed", async () => {
    const f = await fleet();
    const created = await makeProcess(f, 'tidy', [
      '--mode',
      'ongoing',
      '--schedule',
      '0 * * * *',
      '--lane',
      'fake/report',
    ]);
    await ok(f.home, ['pause', 'tidy']);
    expect((await fireProcesses(f.deps, created + 3 * HOUR)).fired).toEqual([]);
    // A message to it waits too.
    await ok(f.home, ['message', 'tidy', 'look']);
    expect((await fireProcesses(f.deps, created + 3 * HOUR)).fired).toEqual([]);
    await ok(f.home, ['resume', 'tidy']);
    expect((await fireProcesses(f.deps, created + 3 * HOUR)).fired).toEqual([
      expect.objectContaining({ process: 'tidy', cause: 'schedule' }),
    ]);
  });
});

describe('fire <process> (FR-11.33)', () => {
  it('fires a process its skip_if would skip, once; refuses while that firing waits, or while it is paused', async () => {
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
    // Its first firing saves the check's state; then the check holds: it would skip.
    const first = await fireProcesses(f.deps, created + 2 * 60_000);
    await ok(f.home, ['stop', first.fired[0]!.task!]);
    await ok(f.home, ['task', first.fired[0]!.task!, 'drop']);
    expect((await fireProcesses(f.deps, created + 4 * 60_000)).fired[0]?.skipped).toBeDefined();
    const skips = (await f.ledger.history({ type: PROCESS_EVENTS.skipped })).length;

    const out = await ok(f.home, ['fire', 'tidy']);
    expect(out).toMatch(
      new RegExp(
        `^fired process tidy: task [0-9a-f]{8} on fake/report; it starts once the background helper runs \\(\`${COMMAND} daemon --detach\`\\)\\n$`,
      ),
    );
    const fired = (await f.ledger.history({ type: PROCESS_EVENTS.fired })).at(-1)!;
    expect(fired.body).toMatchObject({ process: 'tidy', cause: 'command', by: 'you' });
    expect((fired.body as { check?: unknown }).check).toBeUndefined();
    expect((await f.ledger.history({ type: PROCESS_EVENTS.skipped })).length).toBe(skips);
    const taskId = (fired.body as { task: string }).task;
    expect(await f.ledger.task(taskId)).toMatchObject({ owner: 'process:tidy', state: 'queued' });

    // A second fire while that firing waits to start: refused, exit 3, recorded with who.
    const again = await cli(f.home, ['fire', 'tidy']);
    expect(again.code).toBe(3);
    expect(again.stderr).toContain(
      `a firing of process tidy is waiting to start (task ${taskId.slice(-8)})`,
    );
    const refusal = (await f.ledger.history({ type: CALL_EVENTS.refused })).at(-1)!;
    expect(refusal.body).toMatchObject({ command: 'fire tidy', by: 'local' });
    expect((await f.ledger.history({ type: PROCESS_EVENTS.fired })).at(-1)!.id).toBe(fired.id);

    // Paused: refused too.
    await ok(f.home, ['stop', taskId]);
    await ok(f.home, ['task', taskId, 'drop']);
    await ok(f.home, ['pause', 'tidy']);
    const paused = await cli(f.home, ['fire', 'tidy']);
    expect(paused.code).toBe(3);
    expect(paused.stderr).toContain('process tidy is paused (by you)');
    await ok(f.home, ['resume', 'tidy']);
    // Not a process, or no such agent.
    expect((await cli(f.home, ['fire', 'ana'])).code).toBe(1);
    expect((await cli(f.home, ['fire', 'nobody'])).stderr).toContain(`there's no process "nobody"`);
  });

  it("an agent's run may fire a process, and the daemon runs the firing to its report", async () => {
    const f = await fleet();
    await makeProcess(f, 'tidy', ['--mode', 'ongoing', '--messages', '--lane', 'fake/report']);
    await daemonHere(f);
    const ana = await liveRun(f.home, 'person:ana');
    expect(await ok(f.home, ['fire', 'tidy'], ana.env)).toMatch(
      /; the background helper starts it\n$/,
    );
    const fired = (await f.ledger.history({ type: PROCESS_EVENTS.fired })).at(-1)!;
    expect(fired.body).toMatchObject({ cause: 'command', by: 'person:ana' });
    const taskId = (fired.body as { task: string }).task;
    const done = await until('the firing to be done', async () => {
      const one = await f.ledger.task(taskId);
      return one?.state === 'done' ? one : undefined;
    });
    expect(done.owner).toBe('process:tidy');
    const runs = await f.ledger.runs(taskId);
    expect(runs.map((one) => one.endReason)).toEqual(['report']);
    expect((await f.ledger.history({ type: WORK_EVENTS.runStarted })).length).toBeGreaterThan(0);
  }, 60_000);

  it('works out the next firing as the daemon does, due once its time has passed', async () => {
    const f = await fleet();
    const created = await makeProcess(f, 'tidy', ['--mode', 'ongoing', '--schedule', '0 * * * *']);
    const createdAt = new Date(created).toISOString();
    const expected = nextTime('0 * * * *', new Date(created))!;
    expect(await nextFiring(f.ledger, 'tidy', '0 * * * *', createdAt, created)).toEqual({
      at: expected.toISOString(),
      due: false,
    });
    expect(await nextFiring(f.ledger, 'tidy', '0 * * * *', createdAt, created + 5 * HOUR)).toEqual({
      at: expected.toISOString(),
      due: true,
    });
    expect(await nextFiring(f.ledger, 'tidy', undefined, createdAt)).toBeUndefined();
    // After a scheduled firing, it counts from that firing.
    const fired = await fireProcesses(f.deps, created + 5 * HOUR);
    expect(fired.fired).toHaveLength(1);
    const at = (await f.ledger.history({ type: PROCESS_EVENTS.fired })).at(-1)!.at;
    expect((await nextFiring(f.ledger, 'tidy', '0 * * * *', createdAt))?.at).toBe(
      nextTime('0 * * * *', new Date(at))!.toISOString(),
    );
  });
});
