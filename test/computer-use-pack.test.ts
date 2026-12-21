// P11 phase 10: the computer-use pack (FR-16.16, FR-16.11, FR-16.02–FR-16.04; DESIGN Part B, B8;
// J07; P11 point 0.16). The pack lints; then J07's morning check: the process copies, loads, runs
// as the computer user on a cheap lane, fires on its weekday schedule with the fake tool (a missed
// morning once, not once per missed day), and a quiet "all green" report isn't delivered to you.
// The browser is a fake pinned one: nothing opens a browser or drives the screen.
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fireProcesses } from '../src/daemon/fire.js';
import { ModHost } from '../src/host/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { fakeBrowserTool, fakePinned } from './browser-helpers.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { core, ok } from './goal-helpers.js';
import { describePackLints, packExamples } from './pack-lints.js';
import { folder } from './work-helpers.js';

describePackLints('computer-use', {
  examples: ['computer-use/computer-user', 'computer-use/morning-check'],
  hooks: [],
  commands: 5,
  fake: { browser: true },
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

/** The first weekday at 08:05, local time, `days` or more days after `from`. */
function weekdayMorning(from: number, days: number): number {
  const at = new Date(from);
  at.setDate(at.getDate() + days);
  while (at.getDay() === 0 || at.getDay() === 6) at.setDate(at.getDate() + 1);
  at.setHours(8, 5, 0, 0);
  return at.getTime();
}

describe('the computer-use pack at work (B8, J07)', () => {
  it('the morning check copies, loads and fires on its weekday schedule, running as the computer user (FR-16.16)', async () => {
    const home = await folder();
    addFakeTool(home, { browser: true });
    const ledger = await core(home);
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    cleanups.push(
      () => ledger.close(),
      () => host.stop(),
      () => pipe.stop(),
    );
    const examples = await packExamples('computer-use');
    const files = (name: string): string =>
      path.join(examples.find((one) => one.name === `computer-use/${name}`)!.folder, 'files');
    // As its example says: the person on its lane with both abilities, then the process as J07 has
    // it, on a cheap lane with the browser ability of its own, running as the person.
    await ok(home, [
      'create',
      'person',
      'computer-user',
      '--lane',
      'fake/report',
      '--ability',
      'browser',
      '--ability',
      'computer-use',
      '--files',
      files('computer-user'),
    ]);
    await ok(home, [
      'create',
      'process',
      'morning-check',
      '--report-to',
      'you',
      '--mode',
      'ongoing',
      '--schedule',
      '0 8 * * 1-5',
      '--tier',
      'cheap',
      '--ability',
      'browser',
      '--as',
      'computer-user',
      '--files',
      files('morning-check'),
    ]);
    const loader = new PartsLoader({ home });
    const fire = { ledger, home, loader, host, settings: DEFAULT_SETTINGS, log: () => undefined };

    // The next weekday morning: one firing, its task on the cheapest ready lane of tier cheap.
    const monday = weekdayMorning(Date.now(), 1);
    const first = await fireProcesses(fire, monday);
    expect(first.fired).toEqual([
      expect.objectContaining({ process: 'morning-check', cause: 'schedule' }),
    ]);
    const task = (await ledger.task(first.fired[0]!.task!))!;
    expect(task).toMatchObject({ owner: 'process:morning-check', lane: 'fake/report' });
    expect((await fireProcesses(fire, monday)).fired).toEqual([]);

    // Its run: as the computer user (its files in the context), with the browser on, "all green".
    const deps: StartDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: DEFAULT_SETTINGS,
      ledger,
      host,
      receiver: pipe,
      loader,
      browser: fakeBrowserTool(fakePinned()),
    };
    const result = await startTask(deps, { task });
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(result.outcome!.spec.contextText).toContain('# Computer user');
    expect(result.outcome!.spec.contextText).toContain('# Check the morning status page');
    expect(result.outcome!.spec.needs!.servers.map((server) => server.name)).toEqual(['browser']);
    expect((await ledger.task(task.id))?.state).toBe('done');
    // A plain `done` with NEXT none is recorded, not delivered to you (J07).
    expect((await ledger.inbox('you')).filter((item) => item.kind === 'report')).toEqual([]);

    // The PC was off for three mornings: the missed run happens once, not once per morning.
    const later = weekdayMorning(monday, 4) + 70 * 60_000;
    expect((await fireProcesses(fire, later)).fired).toHaveLength(1);
    expect((await fireProcesses(fire, later)).fired).toEqual([]);
  }, 60_000);
});
