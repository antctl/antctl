// P63 (FR-18.51): a flow with a schedule in its file starts by itself: at the schedule's next time
// and never at once, a missed time once, one run at a time, and a start that fails is told once.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Context } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { AppError } from '../src/errors.js';
import { startFlowRun } from '../src/flows/run.js';
import { nextFlowStart, startScheduledFlows } from '../src/flows/schedule.js';
import { flowSchedule } from '../src/flows/when.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { loadSettings } from '../src/settings/settings.js';
import { noStore } from './fake-store.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';
import { startFlow } from './p26-helpers.js';

const MINUTE = 60_000;
/** On the minute, so the next time of `* * * * *` is one minute on. */
const T0 = Math.floor(Date.now() / MINUTE) * MINUTE;
const STEP = '\n[[step]]\nid = "a"\ncmd = "echo hi"\n';

function flow(home: string, name: string, when: string): void {
  mkdirSync(path.join(home, 'flows'), { recursive: true });
  writeFileSync(path.join(home, 'flows', `${name}.toml`), `# A check.\nwhen = ${when}\n${STEP}`);
}

/** The scheduler over `ledger` with starts that are only counted, or that fail. */
function scheduler(ledger: Ledger, home: string, fail?: () => string | undefined) {
  const started: [string, string | null][] = [];
  const at = (now: number): Promise<{ nextAt?: number }> =>
    startScheduledFlows(
      {
        ledger,
        home,
        log: () => undefined,
        start: async (name, project) => {
          const problem = fail?.();
          if (problem !== undefined) throw new AppError(problem);
          started.push([name, project]);
          return (await startFlow(ledger, STEP, { name })).run.id;
        },
      },
      now,
    );
  return { started, at };
}

describe('a schedule in a flow (P63)', () => {
  it('is a cron text, or a table with one and a project', () => {
    expect(flowSchedule('0 7 * * *')).toEqual({ schedule: '0 7 * * *', project: null });
    expect(flowSchedule({ schedule: '0 7 * * *', project: 'shop' })).toEqual({
      schedule: '0 7 * * *',
      project: 'shop',
    });
    for (const none of [undefined, 'daily', { schedule: 'x' }, { task_kind: 'A' }, 5]) {
      expect(flowSchedule(none)).toBeUndefined();
    }
  });

  it('starts at the next time, not when first seen, and a missed time once', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"* * * * *"');
    await withCore(home, async (ledger) => {
      const { started, at } = scheduler(ledger, home);
      expect((await at(T0)).nextAt).toBe(T0 + MINUTE);
      expect(started).toEqual([]);
      const one = flowSchedule('* * * * *')!;
      expect(await nextFlowStart(ledger, 'tick', one, T0)).toMatchObject({ due: false });
      // Ten times were missed: it starts once.
      await at(T0 + 10 * MINUTE);
      expect(started).toEqual([['tick', null]]);
    });
  });

  it('waits while the run its schedule started goes on', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"* * * * *"');
    await withCore(home, async (ledger) => {
      const { started, at } = scheduler(ledger, home);
      await at(T0);
      await at(T0 + MINUTE);
      await at(T0 + 2 * MINUTE);
      await at(T0 + 3 * MINUTE);
      expect(started).toHaveLength(1);
    });
  });

  it('counts anew when the schedule changes, and starts nothing without one', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"0 0 1 1 *"');
    flow(home, 'kind', '{ task_kind = "A" }');
    await withCore(home, async (ledger) => {
      const { started, at } = scheduler(ledger, home);
      await at(T0);
      flow(home, 'tick', '{ schedule = "* * * * *", project = "shop" }');
      await at(T0 + 5 * MINUTE);
      expect(started).toEqual([]);
      await at(T0 + 6 * MINUTE);
      expect(started).toEqual([['tick', 'shop']]);
    });
  });

  it('tells you once why a start failed', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"* * * * *"');
    await withCore(home, async (ledger) => {
      const { at } = scheduler(ledger, home, () => 'no project "shop"');
      for (let n = 0; n < 4; n += 1) await at(T0 + n * MINUTE);
    });
    const inbox = await ok(home, ['inbox']);
    expect(inbox.split('no project "shop"')).toHaveLength(2);
  });

  it('goes on with a time limit that can’t be read, as 24 hours, and tells you once', async () => {
    const home = await fleet([]);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    writeFileSync(
      path.join(home, 'flows', 'slow.toml'),
      `when = "0 7 * * *"\n${STEP}timeout = { after = "soon", then = "end" }\n`,
    );
    const ctx = {
      io: { env: {}, cwd: home, homedir: tempDir(), stderr: () => undefined },
      home: { dir: home },
      settings: async () => (await loadSettings(home)).settings,
    } as unknown as Context;
    await withCore(home, async (ledger) => {
      await expect(startFlowRun(ctx, ledger, { name: 'slow' }, null)).rejects.toThrow(/1 error/);
      for (let n = 0; n < 2; n += 1) {
        const { entry } = await startFlowRun(ctx, ledger, { name: 'slow', byItself: true }, null);
        const hours = (Date.parse(entry!.dueAt!) - Date.now()) / 3_600_000;
        expect(hours).toBeGreaterThan(23.9);
        expect(hours).toBeLessThanOrEqual(24);
      }
      expect(await ledger.history({ type: 'flow.told' })).toHaveLength(1);
    });
    expect(await ok(home, ['inbox'])).toContain('"soon" is no time');
  });

  it('refuses a time limit no date can go to, as one that can’t be read', async () => {
    const home = await fleet([]);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    const file = path.join(home, 'flows', 'long.toml');
    writeFileSync(file, `${STEP}timeout = { after = "999999999999999w", then = "end" }\n`);
    const ctx = {
      io: { env: {}, cwd: home, homedir: tempDir(), stderr: () => undefined },
      home: { dir: home },
      settings: async () => (await loadSettings(home)).settings,
    } as unknown as Context;
    await withCore(home, async (ledger) => {
      await expect(startFlowRun(ctx, ledger, { name: 'long' }, null)).rejects.toThrow(/1 error/);
      expect(
        (await startFlowRun(ctx, ledger, { name: 'long', byItself: true }, null)).notes,
      ).toHaveLength(1);
    });
  });

  it('says of a step nobody can do that it stays there, and tells you once', async () => {
    const home = await fleet(['ana']);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    const write = (name: string, who: string): void =>
      writeFileSync(
        path.join(home, 'flows', `${name}.toml`),
        `[[step]]\nid = "look"\nwho = ${who}\n`,
      );
    write('lost', '"nobody"');
    write('second', '{ pick = ["ana", "nobody"] }');
    const ctx = {
      io: { env: {}, cwd: home, homedir: tempDir(), stderr: () => undefined },
      home: { dir: home },
      settings: async () => (await loadSettings(home)).settings,
    } as unknown as Context;
    await withCore(home, async (ledger) => {
      for (let n = 0; n < 2; n += 1) {
        const one = await startFlowRun(ctx, ledger, { name: 'lost', byItself: true }, null);
        expect([one.run.state, one.task?.state, one.task?.owner]).toEqual([
          'running',
          'queued',
          null,
        ]);
        expect(one.notes).toHaveLength(1);
        expect(one.notes![0]).toContain('step `look`: `nobody` is no known person');
        expect(one.notes![0]).toContain('then start the flow again');
      }
      expect(await ledger.history({ type: 'flow.told' })).toHaveLength(1);
      // The first of a pick is who does it, and a person's own start is told on the spot only.
      expect((await startFlowRun(ctx, ledger, { name: 'second' }, null)).notes).toBeUndefined();
      expect((await startFlowRun(ctx, ledger, { name: 'lost' }, null)).notes).toHaveLength(1);
      expect(await ledger.history({ type: 'flow.told' })).toHaveLength(1);
    });
    expect(await ok(home, ['inbox'])).toContain('stops where nobody can go on');
    const typed = await ok(home, ['flow', 'start', 'lost']);
    expect(typed).toContain('note: flow lost stops where nobody can go on');
  });

  it('refuses such a time limit only where a person types the start', async () => {
    const home = await fleet([]);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    writeFileSync(
      path.join(home, 'flows', 'slow.toml'),
      `${STEP}timeout = { after = "soon", then = "end" }\n`,
    );
    const start = async (isTerminal: boolean, env: NodeJS.ProcessEnv = {}) => {
      let said = '';
      const say = (text: string): void => void (said += text);
      const io = { stdout: say, stderr: say, env, cwd: home, homedir: tempDir(), isTerminal };
      const code = await main(['flow', 'start', 'slow', '--colony', home], {
        ...io,
        credentialStore: noStore,
      });
      return { code, said };
    };
    expect((await start(true)).code).toBe(2);
    // A script, and an agent in a terminal of its own.
    for (const one of [await start(false), await start(true, { CLAUDECODE: '1' })]) {
      expect(one.code, one.said).toBe(0);
      expect(one.said).toContain('runs with 24 hours for a time limit');
      expect(one.said).not.toContain('--force');
    }
    await withCore(home, async (ledger) => {
      expect(await ledger.history({ type: 'flow.told' })).toHaveLength(1);
    });
  });

  it('starts the others beside a file that can’t be read, and tells you once', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"* * * * *"');
    // Saved as Windows-1252, and read before the good one.
    const bad = Buffer.from('# caf\xe9\nwhen = "* * * * *"\n', 'latin1');
    writeFileSync(path.join(home, 'flows', 'bad.toml'), bad);
    await withCore(home, async (ledger) => {
      const { started, at } = scheduler(ledger, home);
      expect((await at(T0)).nextAt).toBe(T0 + MINUTE);
      await at(T0 + MINUTE);
      expect(started).toEqual([['tick', null]]);
    });
    const inbox = await ok(home, ['inbox']);
    expect(inbox.split("isn't valid UTF-8")).toHaveLength(2);
  });

  it('starts nothing while everything is held', async () => {
    const home = await fleet([]);
    flow(home, 'tick', '"* * * * *"');
    await withCore(home, async (ledger) => void (await scheduler(ledger, home).at(T0)));
    await ok(home, ['stop', '--all']);
    await withCore(home, async (ledger) => {
      const { started, at } = scheduler(ledger, home);
      await at(T0 + MINUTE);
      expect(started).toEqual([]);
    });
  });

  it('is checked and explained', async () => {
    const home = await fleet([]);
    flow(home, 'good', '{ schedule = "0 7 * * *" }');
    flow(home, 'bad', '{ schedule = "every day" }');
    flow(home, 'kind', '{ task_kind = "A" }');
    expect((await cli(home, ['flow', 'check', 'good'])).stdout).toContain('0 errors, 0 warnings');
    expect((await cli(home, ['flow', 'check', 'bad'])).stdout).toContain('five fields');
    expect((await cli(home, ['flow', 'check', 'kind'])).stdout).toContain('only a schedule starts');
    expect(await ok(home, ['flow', 'explain', 'good'])).toContain('every day at 07:00');
  });
});
