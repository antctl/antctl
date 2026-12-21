// P07 phase 2: choosing the runtime (ADR-0019, FR-11.01, FR-11.03, FR-15.04, FR-15.12; P07 points
// 0.3 and 0.12): `auto` picks Herdr only when hc is on the PATH and its core runs; a typo in
// `runtime` names the allowed values; a forced Herdr with no core leaves tasks queued with one
// notice and skips check's lanes; a run records its runtime and terminal, and status shows them;
// doctor's runtime section. Herdr is the fake `hc`.
import { appendFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localCaller } from '../src/cli/caller.js';
import { Daemon } from '../src/daemon/daemon.js';
import { checkRuntime } from '../src/doctor/runtime.js';
import { ModHost } from '../src/host/client.js';
import { INBOX_EVENTS } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { SETTINGS_FILE } from '../src/name.js';
import { detectHerdr } from '../src/runtime/herdr/detect.js';
import { NATIVE, type Runtime } from '../src/runtime/runtime.js';
import { chooseRuntime, Runtimes } from '../src/runtime/select.js';
import { DEFAULT_SETTINGS, loadSettings, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { fakeHcWithoutCore, fakeHerdr } from './herdr-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const settingsWith = (runtime: Settings['runtime']): Settings => ({ ...DEFAULT_SETTINGS, runtime });

/** A stand-in for Phase 3's Herdr runtime: only its name. */
const herdrStandIn = (): Runtime => ({ ...NATIVE, name: 'herdr' }) as Runtime;

describe('choosing the runtime (ADR-0019, P07 point 0.3)', () => {
  it('auto picks native with no hc, native with hc but no core, and Herdr with a core', async () => {
    const pick = (env: NodeJS.ProcessEnv) =>
      new Runtimes({ env, herdr: herdrStandIn }).pick(settingsWith('auto'));
    const none = await pick({ PATH: tempDir() });
    expect(none.runtime?.name).toBe('native');
    expect(none.why).toContain("hc isn't on the PATH");
    const { env } = fakeHcWithoutCore();
    const noCore = await pick(env);
    expect(noCore.runtime?.name).toBe('native');
    expect(noCore.why).toContain("core isn't running");
    const herdr = await fakeHerdr();
    const runtimes = new Runtimes({ env: herdr.env, herdr: herdrStandIn });
    cleanups.push(() => runtimes.close());
    const withCore = await runtimes.pick(settingsWith('auto'));
    expect(withCore.runtime?.name).toBe('herdr');
    expect(withCore.why).toContain('core runs');
  });

  it('native is native without looking; a forced herdr with no core picks nothing, saying why', async () => {
    let looked = false;
    const native = await chooseRuntime('native', () => {
      looked = true;
      return Promise.resolve({ installed: false });
    });
    expect(native).toEqual({ name: 'native', why: 'runtime = "native"' });
    expect(looked).toBe(false);
    const { env } = fakeHcWithoutCore();
    const forced = await chooseRuntime('herdr', () => detectHerdr(env));
    expect(forced.name).toBeNull();
    expect(forced.why).toMatch(/^terminal manager not running: /);
  });

  it('reports a typo in runtime with the allowed values, and a label that is not key=value', async () => {
    const home = await folder();
    appendFileSync(path.join(home, SETTINGS_FILE), '');
    writeFileSync(path.join(home, SETTINGS_FILE), 'runtime = "herd"\n');
    const typo = await loadSettings(home);
    expect(typo.error?.message).toContain('"auto", "native", "herdr"');
    writeFileSync(
      path.join(home, SETTINGS_FILE),
      'runtime = "native"\n[terminal_manager]\nlabels = ["show beside"]\n',
    );
    expect((await loadSettings(home)).error?.message).toContain('key=value');
    writeFileSync(
      path.join(home, SETTINGS_FILE),
      'runtime = "herdr"\n[terminal_manager]\nlabels = ["show=beside"]\n',
    );
    const good = await loadSettings(home);
    expect(good.error).toBeUndefined();
    expect(good.settings).toMatchObject({
      runtime: 'herdr',
      terminalManager: { labels: ['show=beside'] },
    });
  });
});

describe("a forced terminal manager that isn't running (P07 point 0.3)", () => {
  it('leaves a queued task queued with one notice, and check skips its lane', async () => {
    const home = await folder();
    addFakeTool(home);
    writeFileSync(path.join(home, SETTINGS_FILE), 'runtime = "herdr"\n');
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['keep going']);
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--lane',
      'fake/report',
      '--task',
      'go on',
      '--done-when',
      'done',
    ]);
    const { env } = fakeHcWithoutCore();
    const host = new ModHost({ env: { ...process.env } });
    const log: string[] = [];
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: () =>
        Promise.resolve({
          ...settingsWith('herdr'),
          daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
        }),
      log: (line) => log.push(line),
    });
    cleanups.push(async () => {
      await daemon.stop('the test ended');
      await host.stop();
    });
    // Its first cycle tells you; the next ones, poked, start nothing and say nothing more.
    await expect
      .poll(() => log.some((line) => line.startsWith('no run starts')), { timeout: 15_000 })
      .toBe(true);
    for (let n = 0; n < 2; n++) {
      daemon.poke();
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(log.find((line) => line.startsWith('no run starts'))).toMatch(
      /terminal manager not running/,
    );
    expect((await ledger.task(id))?.state).toBe('queued');
    expect(await ledger.runs(id)).toEqual([]);
    const notices = (await ledger.history({ type: INBOX_EVENTS.item })).filter(
      (row) => (row.body as { kind?: string }).kind === 'notice',
    );
    expect(notices.length).toBe(1);
    expect(log.filter((line) => line.startsWith('no run starts')).length).toBe(1);

    const check = await cli(home, ['check'], env);
    expect(check.stdout).toMatch(/skipped +fake\/report: terminal manager not running/);
  });
});

describe('a run records its runtime and terminal, and status shows them (P07 phase 2)', () => {
  it('shows a live run with its runtime and terminal, and --json gives them', async () => {
    const home = await folder();
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    const task = await ledger
      .as(localCaller())
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const run = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
      runtime: 'herdr',
    });
    expect(run.runtime).toBe('herdr');
    await ledger.recordTerminal(run.id, {
      runtime: 'herdr',
      address: 't7',
      name: 'ac-check-1234abcd',
    });
    expect(await ledger.run(run.id)).toMatchObject({
      terminal: 't7',
      terminalName: 'ac-check-1234abcd',
    });
    const shown = await cli(home, ['status', '--lanes']);
    expect(shown.stdout).toMatch(
      /running +kind +person +task +state +for +lane +runtime +terminal/,
    );
    expect(shown.stdout).toContain('herdr    t7 (ac-check-1234abcd)');
    const json = JSON.parse((await cli(home, ['status', '--full', '--json'])).stdout) as {
      live: { id: string; runtime: string; terminal: string; terminalName: string }[];
    };
    expect(json.live).toEqual([
      expect.objectContaining({
        id: run.id,
        runtime: 'herdr',
        terminal: 't7',
        terminalName: 'ac-check-1234abcd',
      }),
    ]);
  });
});

describe("doctor's runtime section (P07 point 0.12)", () => {
  it('says what auto picks and why, and Herdr with its core', async () => {
    const none = await checkRuntime('auto', { PATH: tempDir() });
    expect(none).toEqual([
      expect.objectContaining({
        level: 'ok',
        message: expect.stringContaining('runs start natively'),
      }),
    ]);
    const herdr = await fakeHerdr();
    const found = await checkRuntime('auto', herdr.env);
    expect(found.map((one) => one.level)).toEqual(['ok', 'ok']);
    expect(found[0]?.message).toContain('in herdr');
    expect(found[1]?.message).toContain('runs and answers');
  });

  it('is a problem with its fix for a forced herdr with no core, or a core of another generation', async () => {
    const { env } = fakeHcWithoutCore();
    const [forced] = await checkRuntime('herdr', env);
    expect(forced).toMatchObject({ level: 'problem', fix: expect.stringContaining('open Herdr') });
    const other = await fakeHerdr({ generation: 2 });
    const found = await checkRuntime('auto', other.env);
    expect(found.at(-1)).toMatchObject({
      level: 'problem',
      fix: expect.stringContaining('runtime to "native"'),
    });
  });
});
