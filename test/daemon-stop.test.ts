// P12 phase 8: `antctl daemon stop` (FR-11.31, FR-11.30, FR-11.11; ADR-0026, ADR-0032 point 5;
// P12 point 0.7). The command writes who asked, tells the daemon on its pipe and waits until it has
// let go of the folder: its runs end `interrupted`, and the daemon's `daemon.stopped` row names who asked.
// With no daemon there's nothing to stop. End to end, the built `antctl` stops a detached
// daemon.
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { Daemon } from '../src/daemon/daemon.js';
import { ledgerFile } from '../src/home/home.js';
import { ModHost } from '../src/host/client.js';
import { DAEMON_EVENTS, LEASES, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import { isAlive } from '../src/proc/start-time.js';
import { stopPipe } from '../src/pipe/client.js';
import { PipeServer } from '../src/pipe/server.js';
import { runDirs } from '../src/runs/folder.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, ok, withCore } from './goal-helpers.js';
import { identify, processesGone, runNode } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const HAS_BINARY = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
].includes(`${process.platform}-${process.arch}`);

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
}

/** A folder with the fake tool's lanes ready, ana on `fake/wait-go`, and its daemon running here. */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/wait-go']);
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
  });
  let stopped = false;
  void daemon.finished.then(() => (stopped = true));
  cleanups.push(async () => {
    if (!stopped) await daemon.stop('the test ended');
    await host.stop();
    await ledger.close();
  });
  return { home, ledger, daemon, log };
}

describe('daemon stop (FR-11.31)', () => {
  it.skipIf(!HAS_BINARY)(
    "stops the folder's daemon: a running run ends interrupted, its terminals close, and who asked is recorded",
    async () => {
      const f = await fleet();
      // A running run of ana's.
      const goal = await addGoal(f.home, ['keep going']);
      const task = await assign(f.home, [
        'ana',
        '--goal',
        goal,
        '--task',
        'go on',
        '--done-when',
        'done',
      ]);
      const run = await until('ana to run', async () =>
        (await f.ledger.runs(task)).find((one) => one.state === 'running' && one.process !== null),
      );
      const agent = run.process!;
      const pids = await identify([process.pid]);

      const out = await ok(f.home, ['daemon', 'stop', '--why', 'a test']);
      expect(out).toMatch(
        new RegExp(
          `^stopped the background helper \\(pid ${process.pid}\\): [12] run\\(s\\) it served ended interrupted; \`${COMMAND} daemon --detach\` starts it again\\n$`,
        ),
      );
      await f.daemon.finished;
      // Who asked, and the daemon's own row naming it.
      const asked = (await f.ledger.history({ type: DAEMON_EVENTS.stopAsked })).at(-1)!;
      expect(asked.actor).toBe('local');
      expect(asked.body).toEqual({ pid: process.pid, by: 'you', why: 'a test' });
      const stopped = (await f.ledger.history({ type: DAEMON_EVENTS.stopped })).at(-1)!;
      expect((stopped.body as { why: string }).why).toBe(
        `\`${COMMAND} daemon stop\` by you: a test`,
      );
      // Its run ended interrupted; its terminals and the agent are gone.
      expect(await f.ledger.run(run.id)).toMatchObject({
        state: 'ended',
        endReason: 'interrupted',
      });
      expect(f.daemon.terminals.list()).toEqual([]);
      expect(await processesGone([agent])).toEqual([]);
      expect(await f.ledger.lease(LEASES.daemon)).toBeUndefined();
      expect(await ok(f.home, ['status'])).toMatch(/^fleet · .* · helper off$/m);
      // This process is still here: the daemon stopped, nothing was killed.
      expect(await isAlive(pids[0]!)).toBe(true);
      // Nothing left to stop.
      expect(await ok(f.home, ['daemon', 'stop'])).toBe(
        "the background helper isn't running: nothing to stop\n",
      );
      // The task gets a new run at the next start; let it end then.
      writeFileSync(`${runDirs(f.home, task).dir}/go`, '');
    },
    120_000,
  );

  it("only the daemon's pipe takes a stop", async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const pipe = await PipeServer.start({ ledger });
    try {
      expect(await stopPipe(pipe.address)).toBe(false);
      let asked = 0;
      pipe.onStop(() => (asked += 1));
      expect(await stopPipe(pipe.address)).toBe(true);
      await until('the stop listener', () => Promise.resolve(asked === 1));
    } finally {
      await pipe.stop();
      await ledger.close();
    }
  });

  it('with no daemon there is nothing to stop', async () => {
    const home = await folder();
    const result = await cli(home, ['daemon', 'stop']);
    expect(result).toMatchObject({
      code: 0,
      stdout: "the background helper isn't running: nothing to stop\n",
    });
  });

  it('the built command stops a detached daemon, which is then gone', async () => {
    const home = await folder();
    const started = runNode(['--colony', home, 'daemon', '--detach']);
    expect(started.code, started.stderr).toBe(0);
    const pid = Number(/pid (\d+)/.exec(started.stdout)?.[1]);
    expect(pid).toBeGreaterThan(0);
    const [daemon] = await identify([pid]);
    cleanups.push(() => {
      try {
        process.kill(pid);
      } catch {
        // Gone already.
      }
    });
    const stopped = runNode(['--colony', home, 'daemon', 'stop']);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toMatch(new RegExp(`^stopped the background helper \\(pid ${pid}\\)`));
    expect(await processesGone([daemon!])).toEqual([]);
    // Nothing waits for it, so a stopped helper is only named in the first line (P89 question a).
    const status = runNode(['--colony', home, 'status']).stdout;
    expect(status).toMatch(/ · helper off$/m);
    expect(status).not.toContain('background helper is stopped');
  }, 60_000);
});
