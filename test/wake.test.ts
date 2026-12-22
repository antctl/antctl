// P06 phase 10: events and wake runs (ADR-0023 §6, ADR-0026, ADR-0027; FR-09.25, FR-10.15,
// FR-11.14, FR-11.15; P06 points 0.9, 0.10, 0.17). Persons' pending items woken in groups, one per
// (person, goal), after the collection window; a live wake run's goal claim; items arriving
// meanwhile left for the next wake run, while other goals' run side by side; what a person's own run
// wrote never waking it; items for you staying in your inbox; and a delivery tried too often failing
// with its sender told. The daemon tests run the fake agent tool; the others a dispatcher pass with
// a stand-in start.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Daemon } from '../src/daemon/daemon.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { ModHost } from '../src/host/client.js';
import { localCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import {
  INBOX_EVENTS,
  QUOTA_EVENTS,
  openLedger,
  type Ledger,
  type RunRow,
} from '../src/ledger/ledger.js';
import { pokePipe } from '../src/pipe/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, fleet, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function settings(wakeWindowMs: number): Settings {
  return {
    ...DEFAULT_SETTINGS,
    daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs },
    runs: {
      ...DEFAULT_SETTINGS.runs,
      toolStartRate: 50,
      turnTimeoutMs: 60_000,
      startTimeoutMs: 15_000,
    },
  };
}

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
  sessions: string;
  ledger: Ledger;
}

/** A folder with the fake tool ready and ana on `lane`. */
async function fakeFleet(lane: string): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', lane]);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  return { home, sessions, ledger };
}

/** A daemon in this process, woken only by pokes, run ends and collection windows. */
async function daemonHere(f: Fleet, wakeWindowMs: number): Promise<string[]> {
  const log: string[] = [];
  const host = new ModHost({ env: { ...process.env } });
  const daemon = await Daemon.start({
    home: f.home,
    homedir: homedir(),
    env: process.env,
    ledger: f.ledger,
    host,
    loader: new PartsLoader({ home: f.home }),
    settings: () => Promise.resolve(settings(wakeWindowMs)),
    log: (line) => log.push(line),
  });
  cleanups.push(async () => {
    await daemon.stop('the test ended');
    await host.stop();
  });
  return log;
}

/** The wake runs, oldest first. */
async function wakeRuns(f: Fleet): Promise<RunRow[]> {
  const out: RunRow[] = [];
  for (const run of await f.ledger.runsServedBy((await f.ledger.daemon())!.pipe!)) {
    if (run.kind === 'wake') out.push(run);
  }
  return out;
}

/** The first prompt the fake tool got in `session`. */
function firstPrompt(f: Fleet, session: string): string {
  const file = path.join(path.dirname(f.sessions), 'fake-inputs', `${session}.jsonl`);
  return (JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!) as { input: string }).input;
}

/** Lets every waiting fake agent (`fake/wait-go`) end its turn. */
function letGo(home: string): void {
  const runs = path.join(home, 'runs');
  for (const dir of readdirSync(runs)) writeFileSync(path.join(runs, dir, 'go'), '');
}

describe('waking a person for its events (FR-11.14, FR-11.15, FR-09.25)', () => {
  it('three events for one goal within the window cause one wake run, and a sleeping person gets its message', async () => {
    const f = await fakeFleet('fake/silent');
    const goal = await addGoal(f.home, ['tidy up']);
    await daemonHere(f, 3_000);
    // Three messages from you at once (a command each would be as good, but slower under load),
    // then the poke each command sends.
    const yours = await openLedger(ledgerFile(f.home), { caller: localCaller() });
    try {
      for (const text of ['FIRST-NOTE', 'SECOND-NOTE', 'THIRD-NOTE']) {
        await yours.sendMessage({ to: 'person:ana', text, goal });
      }
    } finally {
      await yours.close();
    }
    await pokePipe((await f.ledger.daemon())!.pipe!);
    // Nothing wakes ana before the window passes.
    expect(await f.ledger.runningRuns()).toEqual([]);
    const [wake] = await until('a wake run', async () => {
      const runs = await wakeRuns(f);
      return runs.length > 0 && runs.every((run) => run.state === 'ended') && runs;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await wakeRuns(f)).toHaveLength(1);
    expect(wake!.endReason).toBe('finished');
    expect(wake!.agent).toBe('person:ana');
    const prompt = firstPrompt(f, wake!.session!);
    for (const text of ['FIRST-NOTE', 'SECOND-NOTE', 'THIRD-NOTE']) expect(prompt).toContain(text);
    expect(prompt).toContain(`about goal ${goal.slice(-8)}`);
    expect(await f.ledger.inbox('person:ana')).toEqual([]);
    // Its usage counts against the goal.
    const usage = (await f.ledger.history({ type: QUOTA_EVENTS.usage })).find(
      (row) => (row.body as { run?: string }).run === wake!.id,
    );
    expect(usage?.body).toMatchObject({ goal });
  });

  it('ends waiting after a request, its items handled, and the answer wakes it again (FR-10.18)', async () => {
    const f = await fakeFleet('fake/request');
    await daemonHere(f, 0);
    await ok(f.home, ['message', 'ana', 'pick a colour']);
    const [first] = await until('the first wake run to end', async () => {
      const runs = await wakeRuns(f);
      return runs[0]?.state === 'ended' && runs;
    });
    expect(first!.endReason).toBe('waiting');
    expect(await f.ledger.inbox('person:ana')).toEqual([]);
    const [request] = await f.ledger.requests({ state: 'open' });
    expect(request).toMatchObject({ asker: 'person:ana', addressee: 'you', task: null });
    await ok(f.home, ['decide', request!.id, 'BLUE-ANSWER']);
    const second = await until('the next wake run', async () => (await wakeRuns(f))[1]);
    const context = await until('its context', async () => f.ledger.runContext(second.id));
    const [answer] = context.items as string[];
    expect((await f.ledger.inboxItem(answer!))?.kind).toBe('answer');
    const session = await until(
      'its session',
      async () => (await f.ledger.run(second.id))?.session,
    );
    const prompt = await until('its prompt', () => {
      try {
        return Promise.resolve(firstPrompt(f, session));
      } catch {
        return Promise.resolve(undefined);
      }
    });
    expect(prompt).toContain('BLUE-ANSWER');
  });

  it("leaves a goal's new events for the next wake run while another goal's runs beside it, holding the claim", async () => {
    const f = await fakeFleet('fake/wait-go');
    const g = await addGoal(f.home, ['goal g']);
    const h = await addGoal(f.home, ['goal h']);
    await daemonHere(f, 0);
    await ok(f.home, ['message', 'ana', 'G-ONE', '--goal', g]);
    const first = await until('the wake run for g', async () =>
      (await f.ledger.liveWakes()).find((wake) => wake.goal === g),
    );
    const launcher = await until(
      'its launcher',
      async () => (await f.ledger.run(first.run))?.launcher,
    );
    // It holds g's claim, with its launcher as the holder.
    expect((await f.ledger.lease(`goal:${g}`))?.holder.pid).toBe(launcher.pid);
    await ok(f.home, ['message', 'ana', 'G-TWO', '--goal', g]);
    await ok(f.home, ['message', 'ana', 'H-ONE', '--goal', h]);
    const other = await until('the wake run for h', async () =>
      (await f.ledger.liveWakes()).find((wake) => wake.goal === h),
    );
    expect(other.run).not.toBe(first.run);
    expect((await f.ledger.liveWakes()).filter((wake) => wake.goal === g)).toHaveLength(1);
    const waiting = (await f.ledger.inbox('person:ana')).filter((item) => item.state === 'pending');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.goal).toBe(g);

    letGo(f.home);
    // g's next wake run takes what came meanwhile.
    const next = await until('the next wake run for g', async () =>
      (await f.ledger.liveWakes()).find((wake) => wake.goal === g && wake.run !== first.run),
    );
    expect((await f.ledger.runContext(next.run))?.items).toEqual([waiting[0]!.id]);
    expect((await f.ledger.run(first.run))?.endReason).toBe('finished');
    letGo(f.home);
    await until('every wake run to end', async () => (await f.ledger.liveWakes()).length === 0);
    await until('g released', async () => (await f.ledger.lease(`goal:${g}`)) === undefined);
    expect(await f.ledger.inbox('person:ana')).toEqual([]);
  });
});

/** Dispatcher deps with stand-in starts that record each wake. */
function deps(home: string, ledger: Ledger, woken: string[][]): DispatchDeps {
  return {
    home,
    homedir: homedir(),
    env: process.env,
    settings: settings(0),
    ledger,
    host: {} as never,
    receiver: {} as never,
    loader: new PartsLoader({ home }),
    start: () => Promise.reject(new Error('no task should start')),
    wake: async ({ person, items }) => {
      woken.push([person, ...items]);
      const run = await ledger.startRun({
        kind: 'wake',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: `person:${person}`,
      });
      await ledger.deliverItems(run.id, items);
      await ledger.endRun(run.id, { reason: 'finished' });
      return { run, done: Promise.resolve() };
    },
  };
}

async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(
    ['claude-code/haiku', 'codex/luna'].map((lane) => ({ lane, installed: true })),
  );
  return ledger;
}

function planFile(text: string): string {
  const file = path.join(tempDir(), 'plan.toml');
  writeFileSync(file, text);
  return file;
}

describe('what wakes no one (P06 points 0.9, 0.10)', () => {
  it("a planner's own wake run that plans, stops and drops its goal's task isn't woken by it", async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['plan it', '--planner', 'ana']);
    const ledger = await harness(home);
    // The goal's creation woke ana (FR-09.22): this wake run handles that notice.
    const created = await ledger.inbox('person:ana');
    expect(created.map((item) => item.kind)).toEqual(['notice']);
    await ledger.consumeItems(created.map((item) => item.id));
    const ana = await liveRun(home, 'person:ana');
    const plan = planFile('[[task]]\nkey = "a"\nto = "bo"\ntask = "Do a"\ndone_when = "a works"\n');
    await ok(home, ['plan', goal, '--file', plan], ana.env);
    const [task] = await ledger.tasks({ goal });
    await ok(home, ['stop', task!.id], ana.env);
    await ok(home, ['task', task!.id, 'drop'], ana.env);
    // The notices for the task's assigner and the goal's planner are ana's, from ana's own run.
    const items = await ledger.inbox('person:ana');
    expect(items.map((item) => item.kind)).toEqual(['notice', 'notice']);
    expect(items.every((item) => item.byRun === ana.run)).toBe(true);
    await ledger.endRun(ana.run, { reason: 'finished' });
    const woken: string[][] = [];
    const result = await dispatch(deps(home, ledger, woken));
    expect(result.woken).toEqual([]);
    expect(woken).toEqual([]);
    expect(await ledger.inbox('person:ana')).toEqual([]);
    // A message from you does wake ana.
    await ok(home, ['message', 'ana', 'and now?', '--goal', goal]);
    expect((await dispatch(deps(home, ledger, woken))).woken).toHaveLength(1);
    expect(woken[0]?.[0]).toBe('ana');
  });

  it('an event for a goal you plan waits in your inbox and wakes no one', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['yours']);
    const ledger = await harness(home);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'do it',
      '--done-when',
      'done',
    ]);
    await ok(home, ['stop', '--all']);
    await ok(home, ['stop', task]);
    await ok(home, ['resume']);
    const woken: string[][] = [];
    const result = await dispatch(deps(home, ledger, woken));
    expect(result.woken).toEqual([]);
    const inbox = await cli(home, ['inbox']);
    expect(inbox.stdout).toMatch(new RegExp(`task ${task.slice(-8)} is awaiting-assigner`));
  });
});

describe('delivery attempts (FR-10.15)', () => {
  it('an item handed out three times without being handled fails, and its sender is told', async () => {
    const home = await fleet(['ana']);
    const ledger = await harness(home);
    await ok(home, ['message', 'ana', 'are you there?']);
    const [item] = await ledger.inbox('person:ana');
    for (let attempt = 0; attempt < 3; attempt++) {
      const run = await liveRun(home, 'person:ana');
      await ledger.deliverItems(run.run, [item!.id]);
      await ledger.endRun(run.run, { reason: 'interrupted' });
    }
    expect(await ledger.inboxItem(item!.id)).toMatchObject({ state: 'pending', attempts: 3 });
    const woken: string[][] = [];
    await dispatch(deps(home, ledger, woken));
    expect(woken).toEqual([]);
    expect((await ledger.inboxItem(item!.id))?.state).toBe('failed');
    const failed = (await ledger.history({ type: INBOX_EVENTS.failed })).at(-1)!;
    expect(failed.body).toMatchObject({ item: item!.id, to: 'person:ana', attempts: 3 });
    const told = (await ledger.inbox('you')).find((one) => one.about === failed.id);
    expect(told?.kind).toBe('notice');
    expect((await cli(home, ['inbox'])).stdout).toMatch(/handed out 3 times and never handled/);
  });
});
