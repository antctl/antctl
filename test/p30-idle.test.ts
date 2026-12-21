// P30 point 6 (docs/plans/P30-r09-fixes.md): the background helper's life (FR-11.35). A daemon that
// `assign` or the console started (`--idle-stop`) stops by itself after a quiet time; one started
// plain keeps running; a poke on its pipe restarts the clock; `daemon_idle_stop = 0` turns it off;
// and `assign` says it started the helper and when it stops. The daemon runs in this process with a
// tiny idle setting, as test/daemon-stop.test.ts runs it.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import type { Context } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { Daemon } from '../src/daemon/daemon.js';
import { ledgerFile } from '../src/home/home.js';
import { ModHost } from '../src/host/client.js';
import { DAEMON_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { SETTINGS_FILE } from '../src/name.js';
import { pokePipe } from '../src/pipe/client.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { noStore } from './fake-store.js';
import { fleet } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a daemon does within `ms`: `stopped` when it has let go of the folder by then. */
async function stoppedWithin(daemon: Daemon, ms: number): Promise<boolean> {
  return Promise.race([daemon.finished.then(() => true), sleep(ms).then(() => false)]);
}

interface Running {
  daemon: Daemon;
  home: string;
  log: string[];
}

/**
 * A quiet daemon in a fresh folder. `minutes` is its `daemon_idle_stop` (a fraction of a minute, so
 * a test waits seconds, not half an hour); `idleStop` is the flag `assign` and the console pass.
 */
async function startDaemon(options: { idleStop: boolean; minutes: number }): Promise<Running> {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    runtime: 'native',
    daemon: {
      ...DEFAULT_SETTINGS.daemon,
      cycleMs: 150,
      wakeWindowMs: 0,
      idleStopMinutes: options.minutes,
    },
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
    ...(options.idleStop ? { idleStop: true } : {}),
  });
  let stopped = false;
  void daemon.finished.then(() => (stopped = true));
  cleanups.push(async () => {
    if (!stopped) await daemon.stop('the test ended');
    await host.stop();
    await ledger.close();
  });
  return { daemon, home, log };
}

describe('the idle stop of a daemon assign or the console started (FR-11.35, P30 point 6)', () => {
  it('stops by itself after its quiet time, and the stop is recorded as the idle stop', async () => {
    const { daemon, home } = await startDaemon({ idleStop: true, minutes: 0.01 });
    expect(await stoppedWithin(daemon, 20_000)).toBe(true);
    const ledger = await openLedger(ledgerFile(home), {
      caller: coreCaller(),
    });
    try {
      const stopped = (await ledger.history({ type: DAEMON_EVENTS.stopped })).at(-1)!;
      expect((stopped.body as { why: string }).why).toMatch(
        /^idle: no work for 0\.01 quiet minute/,
      );
    } finally {
      await ledger.close();
    }
  }, 40_000);

  it('a daemon started plain keeps running through the same quiet time', async () => {
    const { daemon } = await startDaemon({ idleStop: false, minutes: 0.01 });
    expect(await stoppedWithin(daemon, 3_000)).toBe(false);
  }, 20_000);

  it('daemon_idle_stop = 0 keeps even an idle-stop daemon running', async () => {
    const { daemon } = await startDaemon({ idleStop: true, minutes: 0 });
    expect(await stoppedWithin(daemon, 3_000)).toBe(false);
  }, 20_000);

  it('a poke on its pipe restarts the clock: it does not stop while asked, and stops once quiet again', async () => {
    // Three seconds of quiet is the limit; a poke every 400 ms for four seconds never lets it pass.
    const { daemon } = await startDaemon({ idleStop: true, minutes: 0.05 });
    const end = Date.now() + 4_500;
    while (Date.now() < end) {
      expect(await pokePipe(daemon.pipe.address)).toBe(true);
      await sleep(400);
    }
    expect(await stoppedWithin(daemon, 1)).toBe(false);
    expect(await stoppedWithin(daemon, 20_000)).toBe(true);
  }, 60_000);
});

describe('assign says it started the background helper and when it stops (FR-11.35, FR-09.34, P30 point 6)', () => {
  /** `antctl assign` with a `startDaemon` hook that counts its calls, in a fleet with `idle` set. */
  async function assigned(idle: string | undefined): Promise<{ stderr: string; calls: number }> {
    const home = await fleet(['ana']);
    if (idle !== undefined) {
      const file = path.join(home, SETTINGS_FILE);
      const text = readFileSync(file, 'utf8').replace(
        /^daemon_idle_stop = .*$/m,
        `daemon_idle_stop = ${idle}`,
      );
      expect(text).toContain(`daemon_idle_stop = ${idle}`);
      writeFileSync(file, text);
    }
    let calls = 0;
    let stderr = '';
    const code = await main(['assign', 'ana', '--task', 'tidy up', '--colony', home], {
      stdout: () => undefined,
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
      credentialStore: noStore,
      startDaemon: (_ctx: Context) => {
        calls++;
        return Promise.resolve();
      },
    });
    expect(code, stderr).toBe(0);
    return { stderr, calls };
  }

  it('says "it stops after 30 quiet minutes" by default', async () => {
    const result = await assigned(undefined);
    expect(result.calls).toBe(1);
    expect(result.stderr).toContain(
      'started the background helper; it stops after 30 quiet minutes',
    );
  }, 30_000);

  it('follows daemon_idle_stop in antctl.toml, in the singular too', async () => {
    expect((await assigned('5')).stderr).toContain('it stops after 5 quiet minutes');
    expect((await assigned('1')).stderr).toContain('it stops after 1 quiet minute\n');
  }, 60_000);

  it('with daemon_idle_stop = 0 it says it keeps running until you stop it', async () => {
    expect((await assigned('0')).stderr).toContain(
      'started the background helper; it keeps running until you stop it',
    );
  }, 30_000);
});
