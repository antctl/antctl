// P19 point 6 (every task says where it works, FR-06.23, FR-10.25) and the report antctl writes
// (point 10, FR-10.26): `assign`, `task` and `wait` print `works in:` and give `workDir`; the brief
// names the folder and says to report blocked; a run that finished normally with changed files and no
// report gets one by antctl with no second turn, and a run that left nothing is still asked again.
// Runs are the fake tool's, started as the dispatcher starts them.
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { longTaskId, ok, withCore } from './goal-helpers.js';
import { give, prompts, runFleet, runTask } from './p19-r07-helpers.js';
import { cli } from './work-helpers.js';

const same = (a: string, b: string): boolean =>
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** `wait --json` / `task` results as read here. */
interface Waited {
  workDir: string | null;
  state: string;
  report: { by?: string; status: string; summary: string } | null;
}

const waited = async (home: string, id: string): Promise<Waited> =>
  JSON.parse((await cli(home, ['wait', id.slice(-8), '--json', '--full'])).stdout) as Waited;

describe('where a task works (FR-06.23, P19 point 6)', () => {
  it('a project task that picks a worktree works in it: task and wait print it, and --json has workDir', async () => {
    const f = await runFleet({ lane: 'env', git: true });
    const id = await give(f, 'go fake:status=partial fake:touch=w.txt', 'shop', [
      '--worktree',
      'fresh',
    ]);
    const worktree = path.join(f.home, 'work', 'shop', 't', id.slice(-8));
    const result = await runTask(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(existsSync(worktree)).toBe(true);
    const task = await cli(f.home, ['task', id.slice(-8)]);
    expect(task.stdout).toMatch(/^ {2}works in: (.+)$/m);
    expect(same(/works in: (.+)/.exec(task.stdout)![1]!.trim(), worktree)).toBe(true);
    const wait = await cli(f.home, ['wait', id.slice(-8)]);
    expect(wait.stdout).toMatch(/works in: /);
    expect(same(/works in: (.+)/.exec(wait.stdout)![1]!.trim(), worktree)).toBe(true);
    expect(same((await waited(f.home, id)).workDir!, worktree)).toBe(true);
  });

  it('assign names the project folder and how a git task works there (the folder itself, or a copy when it picks one)', async () => {
    const f = await runFleet({ git: true });
    const made = await cli(f.home, ['assign', 'ana', '--task', 'tidy', '--project', 'shop']);
    expect(made.code, made.stderr).toBe(0);
    expect(made.stdout).toContain(`works in: ${f.repo}`);
    expect(made.stdout).toContain('(the folder itself)');
    const json = JSON.parse(
      (
        await cli(f.home, [
          'assign',
          'ana',
          '--task',
          'tidy more',
          '--project',
          'shop',
          '--worktree',
          'fresh',
          '--json',
        ])
      ).stdout,
    ) as { workDir: string; workHow: string };
    expect(json).toMatchObject({
      workDir: f.repo,
      workHow: 'your folder; it gets a separate copy of it when it starts',
    });
  });

  it('a project folder with no version control is where the task works: assign, task and wait say so', async () => {
    const f = await runFleet({ plain: true });
    const made = await cli(f.home, ['assign', 'ana', '--task', 'tidy', '--project', 'notes']);
    expect(made.code, made.stderr).toBe(0);
    expect(made.stdout).toContain(`works in: ${f.notes} (the folder itself)`);
    const id = await longTaskId(f.home, made.stdout);
    expect((await cli(f.home, ['task', id.slice(-8)])).stdout).toContain(`works in: ${f.notes}`);
    expect((await cli(f.home, ['wait', id.slice(-8)])).stdout).toContain(`works in: ${f.notes}`);
    expect((await waited(f.home, id)).workDir).toBe(f.notes);
  });

  it('a task with no project gets a scratch folder of its own, and its outputs name the command that copies them out', async () => {
    const f = await runFleet({ lane: 'silent' });
    const made = await cli(f.home, ['assign', 'ana', '--task', 'write notes fake:doc=notes.md']);
    expect(made.code, made.stderr).toBe(0);
    const id = await longTaskId(f.home, made.stdout);
    const scratch = path.join(f.home, 'runs', id, 'work');
    expect(made.stdout).toContain(`works in: ${scratch} (a scratch folder of its own, no project)`);
    const result = await runTask(f, id);
    expect(result.outcome).toBeDefined();
    expect((await waited(f.home, id)).workDir).toBe(scratch);
    const shown = await cli(f.home, ['task', id.slice(-8)]);
    expect(shown.stdout).toContain(`works in: ${scratch}`);
    expect(shown.stdout).toMatch(/result: outputs folder /);
    expect(shown.stdout).toMatch(/copy them where you want: (xcopy|cp) /);
  });

  it('refuses a project task whose folder is gone, with the project set fix, and makes no task', async () => {
    const f = await runFleet({ plain: true });
    rmSync(f.notes!, { recursive: true, force: true });
    const refused = await cli(f.home, ['assign', 'ana', '--task', 'tidy', '--project', 'notes']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/project notes's folder .* isn't there/);
    expect(refused.stderr).toContain('project set notes --path <folder>');
    await withCore(f.home, async (ledger) => expect(await ledger.tasks()).toHaveLength(0));
  });
});

describe('the brief says where the task works, as a suggestion (FR-10.25)', () => {
  const BLOCKED = /STATUS blocked/;

  it("a git task's brief names its worktree and says to report blocked, not to search elsewhere", async () => {
    const f = await runFleet({ git: true });
    const id = await give(f, 'go', 'shop', ['--worktree', 'fresh']);
    const text = prompts(f, await runTask(f, id));
    expect(text).toContain(
      path.join(f.home, 'work', 'shop', 't', id.slice(-8)).replace(/\\/g, '\\\\'),
    );
    expect(text).toMatch(BLOCKED);
    expect(text).toContain("don't search elsewhere");
  });

  it("a plain-folder task's brief names the project folder and says to report blocked", async () => {
    const f = await runFleet({ plain: true });
    const text = prompts(f, await runTask(f, await give(f, 'go', 'notes')));
    expect(text).toContain(f.notes!.replace(/\\/g, '\\\\'));
    expect(text).toMatch(BLOCKED);
  });

  it("a no-project task's brief names its scratch folder and says to report blocked", async () => {
    const f = await runFleet();
    const id = await give(f, 'go');
    const text = prompts(f, await runTask(f, id));
    expect(text).toContain(path.join(f.home, 'runs', id, 'work').replace(/\\/g, '\\\\'));
    expect(text).toContain('a scratch folder of your own');
    expect(text).toMatch(BLOCKED);
  });

  it('is a suggestion, not a limit: the run is not stopped from writing elsewhere', async () => {
    // No part of the start refuses or confines: the brief only asks. The prompt says "don't search".
    const f = await runFleet({ plain: true });
    const text = prompts(f, await runTask(f, await give(f, 'go', 'notes')));
    expect(text).not.toMatch(/you may not|forbidden|sandbox/i);
  });
});

describe('a report antctl writes (FR-10.26, P19 point 10)', () => {
  it('a run in a plain folder that changed a file and gave no report ends with a report by antctl, in one turn', async () => {
    const f = await runFleet({ plain: true });
    const id = await give(f, 'go fake:touch=new.txt', 'notes');
    const result = await runTask(f, id);
    expect(result.outcome?.reason).toBe('report');
    const run = (await f.ledger.runs(id))[0]!;
    expect(await f.ledger.runTurns(run.id)).toEqual({ turns: 1, followUps: 0 });
    const report = (await f.ledger.report(run.id))!;
    expect(report).toMatchObject({ status: 'done', by: 'antctl', unsure: 'none', next: 'none' });
    expect(report.summary).toContain('antctl wrote this report');
    expect(report.summary).toContain('new.txt');
    expect((await f.ledger.task(id))?.state).toBe('done');
    // `task` says who wrote it, and so does --json.
    expect((await cli(f.home, ['task', id.slice(-8)])).stdout).toContain(
      'report written by antctl',
    );
    expect((await waited(f.home, id)).report).toMatchObject({ by: 'antctl', status: 'done' });
  });

  it('a run in a git worktree that left changes gets one by antctl, committed for it, in one turn', async () => {
    const f = await runFleet({ git: true });
    const id = await give(f, 'go fake:touch=new.txt', 'shop', ['--worktree', 'fresh']);
    expect((await runTask(f, id)).outcome?.reason).toBe('report');
    const run = (await f.ledger.runs(id))[0]!;
    expect(await f.ledger.runTurns(run.id)).toEqual({ turns: 1, followUps: 0 });
    const report = (await f.ledger.report(run.id))!;
    expect(report).toMatchObject({ status: 'done', by: 'antctl' });
    expect(report.summary).toContain(`antctl/ana/${id.slice(-8)}`);
    expect(report.summary).toContain('new.txt');
    expect(report.outputs[0]).toMatchObject({ type: 'commit' });
    expect(report.outputs[0]!.value).toMatch(
      new RegExp(`^antctl/ana/${id.slice(-8)} [0-9a-f]{40}$`),
    );
  });

  it('shows the same in the ledger views of the task and the run', async () => {
    const f = await runFleet({ plain: true });
    const id = await give(f, 'go fake:touch=new.txt', 'notes');
    await runTask(f, id);
    const run = (await f.ledger.runs(id))[0]!;
    expect(await ok(f.home, ['ledger', 'show', id.slice(-8)])).toContain(
      '(report written by antctl)',
    );
    expect(await ok(f.home, ['ledger', 'show', run.id.slice(-8)])).toContain(
      'report written by antctl',
    );
  });

  it('a run that changed nothing is asked for its report again, and gets none by antctl', async () => {
    const f = await runFleet({ plain: true });
    const id = await give(f, 'go', 'notes');
    await runTask(f, id);
    const run = (await f.ledger.runs(id))[0]!;
    expect(await f.ledger.runTurns(run.id)).toEqual({ turns: 2, followUps: 1 });
    expect(await f.ledger.report(run.id)).toBeUndefined();
    expect((await f.ledger.task(id))?.state).toBe('awaiting-assigner');
    expect(
      prompts(f, { outcome: { session: (await f.ledger.run(run.id))!.session! } } as never),
    ).toContain('Your turn ended without a report');
  });

  it('a run that failed gets no report by antctl, even with files changed', async () => {
    const f = await runFleet({ lane: 'fail', plain: true });
    const id = await give(f, 'go fake:touch=new.txt', 'notes');
    await runTask(f, id);
    const run = (await f.ledger.runs(id))[0]!;
    const report = await f.ledger.report(run.id);
    expect(report?.by).not.toBe('antctl');
    expect((await f.ledger.task(id))?.state).not.toBe('done');
  });
});

describe("what counts as this run's work (P19 point 10)", () => {
  it('a plain-folder run whose redo turn writes the file: history and the run end list it (P19 point 10)', async () => {
    const f = await runFleet({ lane: 'redo', plain: true });
    const id = await give(f, 'go fake:late=late.txt', 'notes');
    await runTask(f, id);
    const run = (await f.ledger.runs(id))[0]!;
    expect(await f.ledger.runTurns(run.id)).toEqual({ turns: 2, followUps: 1 });
    expect(await ok(f.home, ['history', path.join(f.notes!, 'late.txt')])).toContain('created');
  });

  it("a reused worktree: an earlier run's commit is not this run's work, so it gets the redo turn (P19 point 10)", async () => {
    const f = await runFleet({ lane: 'redo', git: true });
    const id = await give(f, 'go fake:status=partial fake:late=new.txt', 'shop');
    expect((await runTask(f, id)).outcome?.reason).toBe('report');
    const first = (await f.ledger.runs(id))[0]!;
    expect(await f.ledger.report(first.id)).toMatchObject({ status: 'partial' });
    await ok(f.home, ['task', id.slice(-8), 'retry', '--lane', 'fake/silent']);
    await runTask(f, id);
    const second = (await f.ledger.runs(id)).find((r) => r.id !== first.id)!;
    const report = await f.ledger.report(second.id);
    expect(report?.by, JSON.stringify([report, await f.ledger.runTurns(second.id)])).not.toBe(
      'antctl',
    );
    expect(await f.ledger.runTurns(second.id)).toEqual({ turns: 2, followUps: 1 });
  });
});
