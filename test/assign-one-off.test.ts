// R05 decision 1, B3, m1, M9: a task without a goal gets a one-off goal (FR-09.30), done with its
// task; `--task <id>` still moves a task; plain errors for `--bare` without `--lane`; `--json`
// prints one object (FR-15.27); with no daemon, `assign` says the task waits (FR-11.34); and
// `--fallback` lets the task move to another vendor (FR-13.20, FR-09.17).
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { pickRequestFor } from '../src/lanes/pick.js';
import { PartsLoader } from '../src/mods/loader.js';
import { noStore } from './fake-store.js';
import { addGoal, assign, fleet, longTaskId, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

/** `antctl <argv>` run in the folder `cwd`. */
async function inFolder(home: string, cwd: string, argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

describe('assign without a goal (FR-09.30, R05 decision 1)', () => {
  it('makes a one-off goal in the project whose folder holds this one, done when its task is', async () => {
    const home = await fleet(['ana']);
    const shop = path.join(tempDir(), 'shop');
    mkdirSync(path.join(shop, 'src'), { recursive: true });
    await ok(home, ['project', 'add', 'shop', shop]);
    const made = await inFolder(home, path.join(shop, 'src'), [
      'assign',
      '--bare',
      '--lane',
      'claude-code/haiku',
      '--task',
      'summarise notes.md',
    ]);
    expect(made.code, made.stderr).toBe(0);
    const id = await longTaskId(home, made.stdout);
    expect(made.stdout).toMatch(
      /a one-time job in your project "shop": done when the agent reports it's done/,
    );
    // No daemon: it says the task waits, and how to start one (FR-11.34).
    expect(made.stderr).toMatch(
      /note: the background helper isn't running, so task [0-9a-f]{8} is waiting and won't start until it does: start it with `antctl daemon --detach`/,
    );
    await withCore(home, async (ledger) => {
      const task = (await ledger.task(id))!;
      expect(task).toMatchObject({ project: 'shop', owner: 'bare:claude-code/haiku' });
      const goal = (await ledger.goal(task.goal!))!;
      expect(goal).toMatchObject({ text: 'summarise notes.md', project: 'shop', planner: 'you' });
      expect(await ledger.goals()).toHaveLength(1);
      // Its task final: the goal is done, with no planner told (like a one-time process's).
      const run = await ledger.startRun({
        task: id,
        lane: 'claude-code/haiku',
        kind: 'task',
        agent: 'bare',
        why: 'test',
        effort: 'low',
      });
      await ledger.endRun(run.id, { reason: 'report', task: 'done' });
      expect((await ledger.goal(task.goal!))?.state).toBe('done');
      expect((await ledger.inbox('you')).filter((item) => item.goal === task.goal)).toEqual([]);
    });
  });

  it('is outside any project when run inside the colony, or in the one --project names', async () => {
    const home = await fleet(['ana']);
    const outside = await assign(home, ['ana', '--task', 'tidy up']);
    await ok(home, ['project', 'add', 'notes', tempDir()]);
    const named = await assign(home, ['ana', '--task', 'tidy notes', '--project', 'notes']);
    await withCore(home, async (ledger) => {
      expect((await ledger.task(outside))?.project).toBeNull();
      expect((await ledger.task(named))?.project).toBe('notes');
    });
    const unknown = await cli(home, ['assign', 'ana', '--task', 'x', '--project', 'nope']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toMatch(/there's no project nope/);
  });

  it('auto-registers an unregistered folder as a project on one-off assign (FR-09.30, R06 B2)', async () => {
    const home = await fleet(['ana']);
    const shop = path.join(tempDir(), 'unregistered-shop');
    mkdirSync(shop, { recursive: true });
    const made = await inFolder(home, shop, [
      'assign',
      '--bare',
      '--lane',
      'claude-code/haiku',
      '--task',
      'summarise notes.md',
    ]);
    expect(made.code, made.stderr).toBe(0);
    const id = await longTaskId(home, made.stdout);
    await withCore(home, async (ledger) => {
      const task = (await ledger.task(id))!;
      expect(task.project).toBe('unregistered-shop');
      const project = await ledger.project('unregistered-shop');
      expect(project?.path).toBe(path.resolve(shop));
    });
  });

  it('moves a task --task names by its id, with no goal made', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship it']);
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'do it',
      '--done-when',
      'done',
    ]);
    const moved = await cli(home, ['assign', 'bo', '--task', id.slice(-8)]);
    expect(moved.code, moved.stderr).toBe(0);
    await withCore(home, async (ledger) => {
      expect((await ledger.task(id))?.owner).toBe('person:bo');
      expect(await ledger.goals()).toHaveLength(1);
    });
    const mixed = await cli(home, ['assign', 'bo', '--task', id.slice(-8), '--done-when', 'x']);
    expect(mixed.code).toBe(2);
    expect(mixed.stderr).toMatch(/names task [0-9a-f]{8}, and a move changes only its owner/);
  });

  it('says plainly what a bare task without its lane, or no task at all, is missing (R05 m1)', async () => {
    const home = await fleet(['ana']);
    const bare = await cli(home, ['assign', '--bare', '--task', 'summarise it']);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toMatch(
      /a task given to a model directly needs the model; give --lane <lane>/,
    );
    const none = await cli(home, ['assign', 'ana']);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/say what the task is/);
  });

  it('prints one JSON object with the task, its goal, lane, state and the daemon (FR-15.27)', async () => {
    const home = await fleet(['ana']);
    const result = await cli(home, ['assign', 'ana', '--task', 'tidy up', '--json']);
    expect(result.code, result.stderr).toBe(0);
    const json = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(json).toMatchObject({
      lane: 'claude-code/haiku',
      state: 'queued',
      oneOffGoal: true,
      daemonRunning: false,
      daemon: { running: false, start: 'antctl daemon --detach' },
      goal: { oneOff: true, text: 'tidy up', state: 'in-progress' },
    });
    expect(json.id).toBe((json.task as { id: string }).id);
    expect(json.shortId).toBe((json.id as string).slice(-8));
    expect(json.goalId).toBe((json.goal as { id: string }).id);
    for (const old of ['task_id', 'goal_id', 'one_off_goal', 'daemon_running']) {
      expect(json).not.toHaveProperty(old);
    }
    expect(result.stderr).toBe('');
  });

  it('records --fallback, which lets the task move to another vendor where that is off (FR-13.20)', async () => {
    const home = await fleet(['ana']);
    const plain = await assign(home, ['ana', '--task', 'one']);
    const allowed = await assign(home, ['ana', '--task', 'two', '--fallback']);
    await withCore(home, async (ledger) => {
      const deps = { ledger, home, loader: new PartsLoader({ home }) };
      const options = { effort: 'low' as const, low: false };
      const anyVendorOf = async (id: string, anyVendor?: boolean) =>
        (await pickRequestFor({ ...deps, anyVendor }, (await ledger.task(id))!, options)).anyVendor;
      // Nothing said: another company's equal models may take over.
      expect(await anyVendorOf(plain)).toBe(true);
      // The setting keeps work with its own company, but for a task with its own say.
      expect(await anyVendorOf(plain, false)).toBe(false);
      expect(await anyVendorOf(allowed, false)).toBe(true);
    });
  });
});

describe("a lane above its tool's cap (FR-08.27)", () => {
  it('takes the task, says the lane is capped, and no run starts on it', async () => {
    const home = await fleet(['ana']);
    appendFileSync(
      path.join(home, 'lanes.toml'),
      '\n[lanes."claude-code/opus"]\ntool = "claude-code"\nmodel = "opus"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "strong"\n',
    );
    await ok(home, ['lane', 'cap', 'claude-code', 'mid']);
    const given = await cli(home, [
      'assign',
      '--bare',
      '--lane',
      'claude-code/opus',
      '--task',
      'x',
    ]);
    expect(given.code, given.stderr).toBe(0);
    expect(given.stderr).toMatch(
      /note: claude-code\/opus is capped by you, and nothing else can take over: it waits\. Lift it: `antctl lane cap claude-code all`/,
    );
  });
});
