// P07 phase 6: taking a terminal over by hand (FR-11.03, FR-08.12; ADR-0017, ADR-0019; P07 points
// 0.8 and 0.9). Against the fake `hc` and the fake tool: `take` typed into a person's run's
// terminal ends the run `stopped` with its cause, its task goes to its assigner, the terminal is
// labelled `taken=yes`, and the fake tool's own interactive mode opens there on the same session
// with no run token and the keyboard; reconciliation leaves that terminal alone, the tool's exit
// prints how to hand the task back, and the task's next run resumes the session. Any other line
// gets a note and changes nothing; an adapter with no take-over command only stops the run.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectTool } from '../src/adapters/detect.js';
import { toolFindings } from '../src/cli/doctor.js';
import { ModHost } from '../src/host/client.js';
import { WORK_EVENTS, type Ledger, type TaskRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { runDirs } from '../src/runs/folder.js';
import { TERMINAL_FOOTER, TERMINAL_NOTE, handBackLines } from '../src/runs/render.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { HerdrRuntime, folderLabel } from '../src/runtime/herdr/runtime.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { fakeHerdr, type FakeHerdr } from './herdr-helpers.js';
import { folder } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

interface Fleet {
  home: string;
  sessions: string;
  goal: string;
  ledger: Ledger;
  herdr: FakeHerdr;
  deps: StartDeps;
}

/** ana on `fake/wait-go`, a goal, a fake Herdr, and a serving harness that runs in it. */
async function fleet(options: { takeOver?: boolean } = {}): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home, options);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/wait-go']);
  const goal = await addGoal(home, ['ship it']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push(async () => {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  });
  const herdr = await fakeHerdr();
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
    runtime: new HerdrRuntime(herdr.client, { labels: [], interruptSeconds: 1 }),
  };
  return { home, sessions, goal, ledger, herdr, deps };
}

async function task(f: Fleet): Promise<TaskRow> {
  const id = await assign(f.home, [
    'ana',
    '--goal',
    f.goal,
    '--task',
    'wait for word',
    '--done-when',
    'it is done',
  ]);
  return (await f.ledger.task(id))!;
}

/** The run's terminal once its first turn has started. */
async function liveTerminal(f: Fleet): Promise<string> {
  await expect
    .poll(async () => (await f.herdr.client.list({ antctl: folderLabel(f.home) })).length, {
      timeout: 20_000,
    })
    .toBe(1);
  const [terminal] = await f.herdr.client.list({ antctl: folderLabel(f.home) });
  await expect
    .poll(() => f.herdr.client.read(terminal!.address), { timeout: 20_000 })
    .toContain('turn 1 started');
  return terminal!.address;
}

const type = (f: Fleet, address: string, text: string) =>
  f.herdr.client.call('terminal.send', { terminal: address, text });

/** Each prompt the fake tool got in `session`, oldest first. */
function inputs(f: Fleet, session: string): { resumed: boolean }[] {
  const file = path.join(path.dirname(f.sessions), 'fake-inputs', `${session}.jsonl`);
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { resumed: boolean });
}

describe('taking a terminal over by hand (FR-11.03, ADR-0019, P07 point 0.8)', () => {
  it('stops the run, opens the tool on its session without the token, and the next run resumes it', async () => {
    const f = await fleet();
    const t = await task(f);
    const going = startTask(f.deps, { task: t });
    const address = await liveTerminal(f);
    expect(await f.herdr.client.read(address)).toContain(TERMINAL_FOOTER);
    // Any other line gets the note and changes nothing.
    await type(f, address, 'hello there');
    await expect
      .poll(() => f.herdr.client.read(address), { timeout: 10_000 })
      .toContain(TERMINAL_NOTE);
    expect((await f.ledger.runningRuns()).map((run) => run.task)).toEqual([t.id]);

    await type(f, address, 'take');
    const result = await going;
    expect(result.outcome?.reason).toBe('stopped');
    const session = result.outcome!.session!;
    expect((await f.ledger.task(t.id))?.state).toBe('awaiting-assigner');
    const ended = (await f.ledger.history({ type: WORK_EVENTS.runEnded })).find(
      (row) => (row.body as { run: string }).run === result.run.id,
    )!;
    expect(ended.actor).toBe('core');
    expect(ended.body).toMatchObject({
      reason: 'stopped',
      why: `taken over in terminal ${address}`,
      taken: address,
    });
    // The tool's own mode, on the same session, in the run's folder, without the run's token.
    await expect
      .poll(() => f.herdr.client.read(address), { timeout: 15_000 })
      .toContain(`TAKEOVER session=${session} token=none setting=on`);
    const screen = await f.herdr.client.read(address);
    expect(screen).toContain(`cwd=${runDirs(f.home, t.id).work}`);
    expect(screen).toContain(`taken over: fake opens session ${session} here`);
    const terminal = await f.herdr.client.get(address);
    expect(terminal.state).toBe('live');
    expect(terminal.labels).toMatchObject({ taken: 'yes', run: result.run.id });
    // It's yours: reconciliation and the removal of finished terminals leave it alone.
    const runtime = new HerdrRuntime(f.herdr.client, { labels: [] });
    expect(await runtime.reconcile(f.ledger, f.home)).toEqual([]);
    expect(await runtime.tidy(f.ledger, f.home)).toEqual([]);
    // The keyboard is the tool's; when it exits, how to hand the task back.
    await type(f, address, 'ping');
    await expect
      .poll(() => f.herdr.client.read(address), { timeout: 10_000 })
      .toContain('TOOL GOT ping');
    await type(f, address, 'bye');
    await expect
      .poll(async () => (await f.herdr.client.get(address)).state, { timeout: 10_000 })
      .toBe('finished');
    expect(await f.herdr.client.read(address)).toContain(handBackLines(t.id)[0]);
    expect(await runtime.reconcile(f.ledger, f.home)).toEqual([]);
    // Handed back, the task's next run resumes the same session.
    await ok(f.home, ['task', t.id, 'retry']);
    const next = await startTask(f.deps, { task: (await f.ledger.task(t.id))! });
    expect(next.outcome?.reason).toBe('report');
    expect(next.run.session).toBe(session);
    expect(inputs(f, session).at(-1)?.resumed).toBe(true);
  }, 120_000);

  it('only stops the run, and says so, when the adapter has no take-over command', async () => {
    const f = await fleet({ takeOver: false });
    const t = await task(f);
    const going = startTask(f.deps, { task: t });
    const address = await liveTerminal(f);
    await type(f, address, 'take');
    const result = await going;
    expect(result.outcome?.reason).toBe('stopped');
    expect((await f.ledger.task(t.id))?.state).toBe('awaiting-assigner');
    await expect
      .poll(async () => (await f.herdr.client.get(address)).state, { timeout: 10_000 })
      .toBe('finished');
    const screen = await f.herdr.client.read(address);
    expect(screen).toContain("fake can't be taken over (its adapter has no take-over command)");
    expect(screen).toContain(handBackLines(t.id)[0]);
    expect(screen).not.toContain('TAKEOVER');
    expect((await f.herdr.client.get(address)).labels.taken).toBeUndefined();
    // A finished terminal of an open task stays readable.
    expect(
      await new HerdrRuntime(f.herdr.client, { labels: [] }).reconcile(f.ledger, f.home),
    ).toEqual([]);
  }, 120_000);
});

describe('doctor names the tools that can’t be taken over (FR-15.12, P07 point 0.9)', () => {
  it('lists a ready tool whose adapter has no take-over command, and not one that has', async () => {
    const report = async (takeOver: boolean) => {
      const home = await folder();
      addFakeTool(home, { takeOver });
      const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
      const host = new ModHost({ env: { ...process.env } });
      try {
        return await detectTool('fake', part, {
          host,
          env: process.env,
          baseEnvironment: DEFAULT_SETTINGS.runs.baseEnvironment,
        });
      } finally {
        await host.stop();
      }
    };
    const without = await report(false);
    expect(without.status).toBe('ready');
    expect(without.noTakeOver).toBe('its adapter has no take-over command');
    expect(toolFindings([without])).toContainEqual(
      expect.objectContaining({
        level: 'note',
        message: expect.stringMatching(
          /^`take` in a terminal only stops the runs of .+ \(its adapter has no take-over command\)$/,
        ),
      }),
    );
    const withOne = await report(true);
    expect(withOne.noTakeOver).toBeUndefined();
    expect(
      toolFindings([withOne])
        .map((finding) => finding.message)
        .join('\n'),
    ).not.toMatch(/only stops the runs/);
  }, 60_000);
});
