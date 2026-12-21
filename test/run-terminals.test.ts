// P12 phase 11: agents watched through the daemon's terminal host (FR-11.02, FR-11.30, FR-17.18;
// ADR-0032 points 1, 2, 4 and 5; R03 decision 3). Under the native runtime each run's launcher runs
// in a pseudo-terminal of the daemon's host, labelled with its run, which shows the run's actions as
// they come; a console attaches to it for watching only, and nothing typed reaches it. The run's
// turns, exit, usage and ledger rows are the same as with the launcher as a hidden child, which is
// what the native runtime does when the host is off. The fake tool runs in a real pseudo-terminal.
import { homedir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { drawScreen } from '../src/ui/screen.js';
import { Daemon } from '../src/daemon/daemon.js';
import { ledgerFile } from '../src/home/home.js';
import { ModHost } from '../src/host/client.js';
import { openLedger, type Ledger, type RunRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PRODUCT_NAME } from '../src/name.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { attachTerminal, consoleCaller, listTerminals } from '../src/terminals/client.js';
import { loadScreenKit, type KitLoader } from '../src/terminals/kit.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, ok, withCore } from './goal-helpers.js';
import { folder } from './work-helpers.js';

const HAS_BINARY = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
].includes(`${process.platform}-${process.arch}`);

const failing: KitLoader = () =>
  Promise.resolve({ on: false, why: 'no binary for this machine (a test)' });

const cleanups: (() => Promise<void> | void)[] = [];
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
  daemon: Daemon;
  log: string[];
  stop: () => Promise<void>;
}

/** A folder with the fake tool's lanes ready, ana on `lane`, and its daemon running here. */
async function fleet(lane: string, kit?: KitLoader): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', lane]);
  await withCore(home, (ledger) =>
    ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true, reason: 'a test' })),
    ),
  );
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    runtime: 'native',
    daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
    runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
  };
  const log: string[] = [];
  const host = new ModHost({ env: { ...process.env } });
  const daemon = await Daemon.start({
    home,
    homedir: homedir(),
    env: process.env,
    ledger,
    host,
    loader: new PartsLoader({ home }),
    settings: () => Promise.resolve(settings),
    log: (line) => log.push(line),
    ...(kit ? { terminalKit: kit } : {}),
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (!stopped) await daemon.stop('the test ended');
    stopped = true;
  };
  cleanups.push(async () => {
    await stop();
    await host.stop();
    await ledger.close();
  });
  return { home, ledger, daemon, log, stop };
}

/** A task for ana under a new goal; its id. */
async function task(home: string, what: string): Promise<string> {
  const goal = await addGoal(home, ['watch it']);
  return assign(home, ['ana', '--goal', goal, '--task', what, '--done-when', 'done']);
}

/** What a run left in the ledger that the runtime must not change: its end, turns and usage. */
async function trace(ledger: Ledger, run: RunRow): Promise<unknown> {
  const ended = (await ledger.run(run.id))!;
  const turns = (await ledger.history({ type: 'run.turn' }))
    .map((row) => row.body as Record<string, unknown>)
    .filter((body) => body.run === run.id)
    .map((body) => ({
      turn: body.turn,
      exit: body.exit,
      timed_out: body.timed_out,
      actions: body.actions,
      writes: body.writes,
      refusals: body.refusals,
      ended: body.ended,
    }));
  const usage = await ledger.usage(run.id);
  return {
    state: ended.state,
    endReason: ended.endReason,
    runtime: ended.runtime,
    turns,
    usage: usage && {
      unit: usage.unit,
      source: usage.source,
      amounts: usage.amounts,
      lane: usage.lane,
      pool: usage.pool,
    },
  };
}

describe("agents' runs in the daemon's terminal host (FR-11.02; ADR-0032 points 1, 2 and 4)", () => {
  it.skipIf(!HAS_BINARY)(
    "a native run's launcher runs in a labelled terminal; a console watches it live, and nothing typed reaches it",
    async () => {
      const f = await fleet('fake/wait-go');
      const id = await task(f.home, 'wait for go');
      const run = await until('ana to run', async () =>
        (await f.ledger.runs(id)).find((one) => one.state === 'running' && one.process !== null),
      );
      // The run's terminal, labelled with the run, its kind and its agent.
      const terminal = await until('its terminal', () =>
        Promise.resolve(
          f.daemon.terminals.list().find((one) => one.kind === 'run' && one.labels.run === run.id),
        ),
      );
      expect(terminal.labels).toMatchObject({ run: run.id, kind: 'task', person: 'ana' });
      expect(terminal.program).toBe(process.execPath);
      // The launcher the ledger knows is the terminal's program.
      const launcher = await until(
        'its launcher',
        async () => (await f.ledger.run(run.id))!.launcher,
      );
      expect(launcher.pid).toBe(terminal.pid);
      // A console outside every run sees it listed for watching only.
      const pipe = f.daemon.pipe.address;
      const caller = consoleCaller({});
      const listed = await listTerminals(pipe, caller, 5_000);
      expect(listed.terminals.find((one) => one.id === terminal.id)?.access).toBe('watch');
      // Attached, it shows the run as the launcher prints it.
      const kit = await loadScreenKit();
      if (!kit.on) throw new Error(kit.why);
      const attached = await attachTerminal(pipe, {
        terminal: terminal.id,
        caller,
        cols: 80,
        rows: 24,
      });
      expect(attached.typing).toBe(false);
      const copy = kit.screen({ cols: attached.screen.cols, rows: attached.screen.rows });
      copy.write(attached.screen.data);
      attached.on('output', (data) => copy.write(data));
      const text = (): string =>
        drawScreen(copy, copy.cols, copy.rows)
          .lines.map((line) => line.trimEnd())
          .join('\n');
      await until('the run on its screen', () =>
        Promise.resolve(
          text().includes(`${PRODUCT_NAME} run ${run.id.slice(-8)}: person:ana`) &&
            text().includes('runtime native') &&
            /turn 1 .*started/.test(text()),
        ),
      );
      // Typing is refused, and the run goes on untouched.
      const denied = new Promise<string>((resolve) => attached.on('denied', resolve));
      attached.input('take\r');
      expect(await denied).toMatch(/watching only|nothing typed/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await f.ledger.run(run.id))!.state).toBe('running');
      expect(text()).not.toContain('taking this over');
      // The daemon stopping ends the run, and its terminal with it (ADR-0032 point 5).
      const ended = new Promise<unknown>((resolve) => attached.on('end', resolve));
      await f.stop();
      expect(await ended).toMatchObject({ exit: expect.anything() });
      expect((await f.ledger.run(run.id))!.endReason).toBe('interrupted');
      expect(f.daemon.terminals.list()).toEqual([]);
      copy.dispose();
    },
    120_000,
  );

  it.skipIf(!HAS_BINARY)(
    "a run's end, turns and usage are the same in the host and as a hidden child with the host off",
    async () => {
      const finished = async (kit?: KitLoader): Promise<{ trace: unknown; f: Fleet }> => {
        const f = await fleet('fake/report', kit);
        const id = await task(f.home, 'report at once');
        const run = await until(
          'the run to end',
          async () => (await f.ledger.runs(id)).find((one) => one.state === 'ended'),
          60_000,
        );
        return { trace: await trace(f.ledger, run), f };
      };
      const hosted = await finished();
      const plain = await finished(failing);
      expect(plain.f.daemon.terminals.state.on).toBe(false);
      expect(hosted.trace).toEqual(plain.trace);
      expect(hosted.trace).toMatchObject({
        state: 'ended',
        endReason: 'report',
        runtime: 'native',
        turns: [{ turn: 1, exit: 0, ended: 'report' }],
        usage: { source: 'reported' },
      });
      // Hosted, the terminal goes with its launcher, a moment after the run ends; off, there was none.
      await until(
        'the terminal to go',
        async () => hosted.f.daemon.terminals.list().length === 0,
        10_000,
      );
      expect(hosted.f.daemon.terminals.list()).toEqual([]);
      expect(hosted.f.log.some((line) => line.startsWith('terminal host on'))).toBe(true);
      expect(plain.f.log.some((line) => line.startsWith('terminal host off'))).toBe(true);
    },
    120_000,
  );
});
