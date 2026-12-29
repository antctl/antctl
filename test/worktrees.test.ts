// P08 phase 5: worktrees (FR-06.01–FR-06.05, FR-11.21, FR-12.12, FR-14.10; ADR-0013 §1–4, §8;
// P08 point 0.8): a task in a git project, run by a person with `worktrees`, works in
// `work/<project>/t/<id8>/` on `antctl/<agent>/<task8>` from the main branch, never in your
// checkout; later runs use the same one; `on:<task>` hands one over with its changes; `mine` reuses
// the person's one task at a time; another task's uncommitted changes refuse the start; a final
// task's worktree is removed, an `EBUSY` retried and then left to the cleanup job. Every repository
// here is a scratch one the test makes, with a bare repository as its `origin`.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { checkGit } from '../src/doctor/git.js';
import { recordFolder } from '../src/history/recorder.js';
import { handedIn } from '../src/host-api/handed-in.js';
import { ModHost } from '../src/host/client.js';
import { mergeTask } from '../src/merge/merge.js';
import { WORKTREE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { parseOutputs } from '../src/reports/report.js';
import { loadOutputTypes } from '../src/reports/types.js';
import { endLeftoverRuns } from '../src/runs/leftovers.js';
import { recordReport } from '../src/runs/runner.js';
import { agentOfOwner, startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { gitFetch, noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import {
  choiceOf,
  halfCursor,
  keptCopies,
  prepareWorktree,
  pruneWorktrees,
  removableWorktrees,
  removeWorktree,
  worktreeWait,
  type WorktreeDeps,
} from '../src/worktrees/worktrees.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { git as g, scratchRepo } from './repo-helpers.js';
import { cli, folder } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};

const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

interface Fleet {
  home: string;
  sessions: string;
  repo: string;
  first: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
  git: GitEnv;
}

/** A folder with the fake tool, project `shop` (a scratch repo), ana and bo with `worktrees`. */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const { repo, first } = scratchRepo();
  await ok(home, ['project', 'add', 'shop', repo]);
  for (const name of ['ana', 'bo']) {
    await ok(home, ['create', 'person', name, '--lane', 'fake/env', '--ability', 'worktrees']);
  }
  const goal = await addGoal(home, ['ship the shop', '--project', 'shop']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  const git: GitEnv = {
    env: allowedEnvironment(SETTINGS.runs.baseEnvironment, process.env),
    noHooks: noHooksDir(home),
  };
  return { home, sessions, repo, first, goal, deps, ledger, git };
}

/** Gives `to` a task of the shop goal whose prompt carries `text`; its id. */
function give(f: Fleet, text: string, extra: string[] = [], to = 'ana'): Promise<string> {
  // A task works in the project folder unless it picks a worktree (P36); these tests are about worktrees.
  if (!extra.includes('--worktree')) extra = ['--worktree', 'fresh', ...extra];
  return assign(f.home, [to, '--goal', f.goal, '--task', text, '--done-when', 'done', ...extra]);
}

async function run(f: Fleet, id: string): Promise<StartOutcome> {
  return startTask(f.deps, { task: (await f.ledger.task(id))! });
}

/** The environment and working folder the fake tool had in `outcome`'s run. */
function seen(f: Fleet, outcome: StartOutcome): Record<string, string> {
  const file = path.join(path.dirname(f.sessions), 'fake-env', `${outcome.outcome!.session}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

const same = (a: string, b: string): boolean =>
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

describe('a fresh worktree for a task (FR-06.01, FR-06.02, FR-06.04, NFR-14)', () => {
  it('works in work/<project>/t/<id8>/ on its own branch, your checkout untouched', async () => {
    const f = await fleet();
    // Your checkout has an edit of yours and is on main.
    writeFileSync(path.join(f.repo, 'README.md'), 'my own edit\n');
    const id = await give(f, 'go fake:status=failed fake:touch=work.txt');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const rel = `work/shop/t/${id.slice(-8)}`;
    const dir = path.join(f.home, ...rel.split('/'));
    const env = seen(f, result);
    expect(same(env.FAKE_CWD!, dir)).toBe(true);
    // Long paths for the run's own git calls (ADR-0013 §4).
    expect([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual([
      '1',
      'core.longpaths',
      'true',
    ]);
    expect(g(dir, 'branch', '--show-current')).toBe(`antctl/ana/${id.slice(-8)}`);
    expect(existsSync(path.join(dir, 'work.txt'))).toBe(true);
    // What it left uncommitted was committed as it reported, and handed in (FR-06.21).
    const head = g(dir, 'rev-parse', 'HEAD');
    expect(g(dir, 'rev-parse', 'HEAD~1')).toBe(f.first);
    expect(g(dir, 'status', '--porcelain')).toBe('');
    expect(g(dir, 'show', '--name-only', '--format=%s', 'HEAD').split('\n')).toEqual([
      'go fake:status=failed fake:touch=work.txt',
      '',
      'work.txt',
    ]);
    expect((await f.ledger.report(result.run.id))?.outputs).toContainEqual({
      type: 'commit',
      value: `antctl/ana/${id.slice(-8)} ${head}`,
    });
    expect(await handedIn(f.ledger, id)).toMatchObject({
      type: 'commit',
      branch: `antctl/ana/${id.slice(-8)}`,
      sha: head,
    });
    // Your checkout: same branch, your edit as it was, nothing of the run's.
    expect(g(f.repo, 'branch', '--show-current')).toBe('main');
    expect(readFileSync(path.join(f.repo, 'README.md'), 'utf8')).toBe('my own edit\n');
    expect(existsSync(path.join(f.repo, 'work.txt'))).toBe(false);
    const row = await f.ledger.worktreeOf(id);
    expect(row).toMatchObject({
      path: rel,
      project: 'shop',
      kind: 'task',
      agent: 'person:ana',
      task: id,
      branch: `antctl/ana/${id.slice(-8)}`,
      base: f.first,
    });
    const created = await f.ledger.history({ type: WORKTREE_EVENTS.created });
    expect(created.map((one) => one.body)).toEqual([
      expect.objectContaining({ path: rel, task: id, base: f.first }),
    ]);
    // The lease was the run's launcher's and is free again (FR-11.21).
    expect(await f.ledger.lease(`worktree:shop/t/${id.slice(-8)}`)).toBeUndefined();
    // Worktrees stay out of file history (FR-06.05, FR-12.12).
    const recorded = await recordFolder(f.ledger, f.home);
    expect(recorded.recorded.map((one) => one.path).filter((p) => p.startsWith('work/'))).toEqual(
      [],
    );
  });

  it('gives a bare lane a worktree too, hands its work in as a commit, and merges it (FR-06.20, FR-06.21, R05 B1)', async () => {
    const f = await fleet();
    const id = await assign(f.home, [
      '--bare',
      '--lane',
      'fake/env',
      '--goal',
      f.goal,
      '--task',
      'note it fake:touch=note.txt',
      '--worktree',
      'fresh',
      '--done-when',
      'noted',
    ]);
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const dir = path.join(f.home, 'work', 'shop', 't', id.slice(-8));
    expect(same(seen(f, result).FAKE_CWD!, dir)).toBe(true);
    // Your checkout never saw it.
    expect(existsSync(path.join(f.repo, 'note.txt'))).toBe(false);
    const work = await handedIn(f.ledger, id);
    expect(work).toMatchObject({ type: 'commit', branch: `antctl/bare/${id.slice(-8)}` });
    // The task is done and its worktree gone; the branch and its commit stay, and merge takes it.
    expect((await f.ledger.task(id))?.state).toBe('done');
    const merged = await mergeTask(
      {
        ledger: f.ledger,
        home: f.home,
        git: f.git,
        gh: () => Promise.reject(new Error('no host')),
      },
      { by: 'you', target: id.slice(-8) },
    );
    expect(merged).toMatchObject({ status: 'merged', commit: work!.sha });
    expect(g(f.repo, 'ls-tree', '-r', '--name-only', 'main')).toMatch(/^note.txt$/m);
  });

  it('runs two tasks of one person side by side in two worktrees', async () => {
    const f = await fleet();
    const one = await give(f, 'one fake:status=failed fake:touch=one.txt');
    const two = await give(f, 'two fake:status=failed fake:touch=two.txt');
    const [a, b] = await Promise.all([run(f, one), run(f, two)]);
    expect([a.outcome?.reason, b.outcome?.reason]).toEqual(['report', 'report']);
    const [wa, wb] = [await f.ledger.worktreeOf(one), await f.ledger.worktreeOf(two)];
    expect(wa!.path).not.toBe(wb!.path);
    expect(existsSync(path.join(f.home, wa!.path, 'one.txt'))).toBe(true);
    expect(existsSync(path.join(f.home, wa!.path, 'two.txt'))).toBe(false);
    expect(existsSync(path.join(f.home, wb!.path, 'two.txt'))).toBe(true);
  });

  it('works where it did before on a later run (own), and removes it when the task is final', async () => {
    const f = await fleet();
    const id = await give(f, 'go fake:status=failed fake:touch=draft.txt');
    await run(f, id);
    const first = (await f.ledger.worktreeOf(id))!;
    await ok(f.home, ['task', id, 'retry']);
    const again = await run(f, id);
    expect(same(seen(f, again).FAKE_CWD!, path.join(f.home, first.path))).toBe(true);
    expect((await f.ledger.history({ type: WORKTREE_EVENTS.created })).length).toBe(1);
    // A run that reports done ends the task: its worktree goes, its branch stays.
    const done = await give(f, 'finish');
    const finished = await run(f, done);
    expect((await f.ledger.task(done))?.state).toBe('done');
    const row = (await f.ledger.worktrees({ all: true })).find((one) => one.task === done)!;
    expect(row.removedAt).not.toBeNull();
    expect(existsSync(path.join(f.home, row.path))).toBe(false);
    expect(g(f.repo, 'branch', '--list', row.branch)).toContain(row.branch);
    expect(finished.outcome?.reason).toBe('report');
  });
});

describe('handing over and reusing a worktree (FR-06.01, FR-06.03)', () => {
  it('hands a task’s worktree to another with its changes, and gives the first a fresh one later', async () => {
    const f = await fleet();
    const first = await give(f, 'start fake:status=failed fake:touch=half.txt');
    await run(f, first);
    const theirs = (await f.ledger.worktreeOf(first))!;
    const next = await give(f, 'finish it fake:status=failed', ['--worktree', `on:${first}`], 'bo');
    const result = await run(f, next);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(same(seen(f, result).FAKE_CWD!, path.join(f.home, theirs.path))).toBe(true);
    expect(existsSync(path.join(f.home, theirs.path, 'half.txt'))).toBe(true);
    expect((await f.ledger.worktreeOf(next))?.path).toBe(theirs.path);
    expect(await f.ledger.worktreeOf(first)).toBeUndefined();
    expect(
      (await f.ledger.history({ type: WORKTREE_EVENTS.handover })).map((row) => row.body),
    ).toEqual([expect.objectContaining({ path: theirs.path, from: first, to: next })]);
    // Reworked, the first task gets a fresh worktree on a branch of its own.
    await ok(f.home, ['task', first, 'retry']);
    await run(f, first);
    const fresh = (await f.ledger.worktreeOf(first))!;
    expect(fresh.path).toBe(`work/shop/t/${first.slice(-8)}-2`);
    expect(fresh.branch).toBe(`antctl/ana/${first.slice(-8)}-2`);
  });

  it('reuses the person’s worktree (mine), refusing a start over another task’s changes', async () => {
    const f = await fleet();
    const one = await give(f, 'one fake:status=failed fake:touch=left.txt', ['--worktree', 'mine']);
    await run(f, one);
    expect((await f.ledger.worktreeOf(one))?.path).toBe('work/shop/ana');
    // Its report's work was committed (FR-06.21); a change made after it wasn't.
    const dir = path.join(f.home, 'work', 'shop', 'ana');
    writeFileSync(path.join(dir, 'later.txt'), 'later\n');
    const two = await give(f, 'two', ['--worktree', 'mine']);
    const refused = await run(f, two);
    expect(refused.run.endReason).toBe('refused');
    expect(refused.refused).toMatch(
      new RegExp(
        `work/shop/ana holds task ${one.slice(-8)}'s uncommitted changes .*which weren't handed over`,
      ),
    );
    expect((await f.ledger.task(two))?.state).toBe('awaiting-assigner');
    // Once they're committed, the next task takes it on its own branch.
    g(dir, 'add', '-A');
    g(dir, 'commit', '--quiet', '-m', 'one');
    await ok(f.home, ['task', two, 'retry']);
    const reused = await run(f, two);
    expect(reused.outcome?.reason, reused.refused).toBe('report');
    expect(same(seen(f, reused).FAKE_CWD!, dir)).toBe(true);
    expect(g(dir, 'branch', '--show-current')).toBe(`antctl/ana/${two.slice(-8)}`);
  });

  it('keeps a second task of the person queued while the first runs in its worktree', async () => {
    const f = await fleet();
    const one = await give(f, 'one', ['--worktree', 'mine']);
    const two = await give(f, 'two', ['--worktree', 'mine']);
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    const deps: DispatchDeps = {
      ...f.deps,
      host: {
        call: () => Promise.resolve(['program', 'tool-server', 'credential', 'web']),
      } as never,
      start: async ({ task, lane, why }) => {
        const { agent, kind } = agentOfOwner(task.owner!);
        const started = await f.ledger.startRun({
          task: task.id,
          lane: lane ?? task.lane!,
          kind,
          agent,
          why: why ?? 'test',
          effort: 'low',
        });
        return { run: started, done: Promise.resolve() };
      },
    };
    const pass = await dispatch(deps);
    expect(pass.started.map((one) => one.task)).toEqual([one]);
    expect(pass.held).toEqual([
      { task: two, why: "ana's worktree work/shop/ana is in use by another of its tasks" },
    ]);
    // The first task's run in the worktree, as the ledger sees it from now on.
    await f.ledger.recordWorktree(WORKTREE_EVENTS.created, {
      path: 'work/shop/ana',
      project: 'shop',
      kind: 'person',
      agent: 'person:ana',
      task: one,
      branch: 'antctl/ana/x',
      base: f.first,
      repo: f.repo,
    });
    expect(await worktreeWait(f.ledger, f.home, (await f.ledger.task(two))!)).toMatchObject({
      why: "ana's worktree work/shop/ana is in use by another of its tasks",
    });
  });
});

describe('a run that had reported when its command went', () => {
  it('has its work handed in as its report says, not only called done', async () => {
    const f = await fleet();
    const id = await give(f, 'make it');
    const prepared = await prepareWorktree(
      { ledger: f.ledger, home: f.home, git: f.git },
      { task: id, agent: 'person:ana', project: 'shop', repo: f.repo },
    );
    if ('refused' in prepared) throw new Error(prepared.refused);
    const { dir, row } = prepared.worktree;
    const left = await f.ledger.startRun({
      task: id,
      lane: 'fake/env',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
      holder: { pid: 2_000_000_001, startedAt: 1 },
    });
    writeFileSync(path.join(dir, 'made.txt'), 'made\n');
    await recordReport(
      f.ledger,
      { run: left.id, task: id, runKind: 'task', turn: 1, agent: 'person:ana' },
      { status: 'done', summary: 'made it', outputs: [], unsure: 'none', next: 'none' },
      'command',
    );
    await endLeftoverRuns({
      ledger: f.ledger,
      home: f.home,
      isAlive: () => Promise.resolve(false),
    });
    expect((await f.ledger.task(id))!.state).toBe('done');
    expect((await f.ledger.report(left.id))!.outputs).toEqual([
      { type: 'commit', value: `${row.branch} ${g(dir, 'rev-parse', 'HEAD')}` },
    ]);
    expect(g(dir, 'show', '--name-only', '--format=', 'HEAD')).toBe('made.txt');
  });

  it('is not called done when its check may not have ended', async () => {
    const f = await fleet();
    const id = await give(f, 'make it');
    f.ledger.checkCommand = () => Promise.resolve('npm test');
    const left = await f.ledger.startRun({
      task: id,
      lane: 'fake/env',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
      holder: { pid: 2_000_000_001, startedAt: 1 },
    });
    await recordReport(
      f.ledger,
      { run: left.id, task: id, runKind: 'task', turn: 1, agent: 'person:ana' },
      { status: 'done', summary: 'made it', outputs: [], unsure: 'none', next: 'none' },
      'command',
    );
    const isAlive = () => Promise.resolve(false);
    await endLeftoverRuns({ ledger: f.ledger, home: f.home, isAlive });
    expect((await f.ledger.task(id))!.state).toBe('awaiting-assigner');
    expect((await f.ledger.runEnding(left.id))!.why).toContain("its check didn't end");
  });
});

describe('removing a worktree (ADR-0013 §8, FR-14.10)', () => {
  it('retries a removal that fails, then leaves it to the cleanup job', async () => {
    const f = await fleet();
    const id = await give(f, 'go fake:status=failed');
    await run(f, id);
    const row = (await f.ledger.worktreeOf(id))!;
    const waits: number[] = [];
    let calls = 0;
    const deps: WorktreeDeps = {
      ledger: f.ledger,
      home: f.home,
      git: f.git,
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      remove: () => {
        calls++;
        return Promise.resolve({
          code: 1,
          signal: null,
          stdout: '',
          stderr: `error: EBUSY: resource busy or locked, rmdir '${row.path}'`,
          timedOut: false,
          ms: 1,
        });
      },
    };
    const removal = await removeWorktree(deps, row, { why: 'its task is final' });
    expect(removal).toEqual({ removed: false, tries: 3, why: expect.stringContaining('EBUSY') });
    expect(calls).toBe(3);
    expect(waits).toEqual([200, 400]);
    expect((await f.ledger.worktreeOf(id))?.removedAt).toBeNull();
    // Its task final: the cleanup job's list has it, and a removal that works records it.
    await ok(f.home, ['task', id, 'drop']);
    expect((await removableWorktrees(f.ledger)).map((one) => one.path)).toEqual([row.path]);
    const removed = await removeWorktree({ ledger: f.ledger, home: f.home, git: f.git }, row, {
      why: 'its task is final',
    });
    expect(removed.removed).toBe(true);
    expect(existsSync(path.join(f.home, row.path))).toBe(false);
    expect(g(f.repo, 'worktree', 'list')).not.toContain(id.slice(-8));
  });

  it('makes git forget its own whose folder is gone, never one of yours', async () => {
    const f = await fleet();
    // Yours, on a drive that isn't there for a while, with a staged file.
    const mine = path.join(tempDir(), 'mine');
    g(f.repo, 'worktree', 'add', '--quiet', '--detach', mine);
    writeFileSync(path.join(mine, 'staged.txt'), 'x\n');
    g(mine, 'add', '-A');
    renameSync(mine, `${mine}-away`);
    const pruned = await give(f, 'go fake:status=failed');
    const removed = await give(f, 'go fake:status=failed');
    for (const id of [pruned, removed]) await run(f, id);
    const row = (await f.ledger.worktreeOf(removed))!;
    const merging = path.join(f.home, 'work', 'shop', '_merge', 'ab12');
    g(f.repo, 'worktree', 'add', '--quiet', '--detach', merging);
    const copyOf = (id: string): string => path.join(f.home, 'work', 'shop', 't', id.slice(-8));
    for (const dir of [merging, copyOf(pruned), copyOf(removed)]) {
      rmSync(dir, { recursive: true, force: true });
    }
    const deps: WorktreeDeps = { ledger: f.ledger, home: f.home, git: f.git };
    expect((await removeWorktree(deps, row, { why: 'gone' })).removed).toBe(true);
    expect(g(f.repo, 'worktree', 'list')).not.toContain(removed.slice(-8));
    expect(g(f.repo, 'worktree', 'list')).toContain(pruned.slice(-8));
    expect(await pruneWorktrees(deps)).toEqual(['shop']);
    // Only your checkout and yours are left.
    expect(g(f.repo, 'worktree', 'list').split('\n')).toHaveLength(2);
    renameSync(`${mine}-away`, mine);
    expect(g(mine, 'status', '--porcelain')).toBe('A  staged.txt');
  });

  it("deletes what git leaves of a copy after it took the copy's .git, never what a link in it points to", async () => {
    const f = await fleet();
    appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), 'node_modules/\n');
    const id = await give(f, 'go fake:status=failed');
    await run(f, id);
    const row = (await f.ledger.worktreeOf(id))!;
    const dir = path.join(f.home, row.path);
    // Deeper than the shared folders' links, as pnpm's are.
    const deep = path.join(dir, 'node_modules', '.pnpm', 'b', 'node_modules');
    const target = path.join(dir, 'node_modules', '.pnpm', 'a');
    const outside = tempDir();
    writeFileSync(path.join(outside, 'kept.txt'), 'kept');
    mkdirSync(deep, { recursive: true });
    mkdirSync(target);
    symlinkSync(target, path.join(deep, 'gone'), 'junction');
    symlinkSync(outside, path.join(deep, 'outside'), 'junction');
    const deps: WorktreeDeps = {
      ledger: f.ledger,
      home: f.home,
      git: f.git,
      wait: () => Promise.resolve(),
      // As git 2.36 on Windows: it stops at the link whose target it deleted, its `.git` gone.
      remove: () => {
        rmSync(target, { recursive: true });
        rmSync(path.join(dir, '.git'));
        return Promise.resolve({
          code: 255,
          signal: null,
          stdout: '',
          stderr: `error: failed to delete '${dir}': Directory not empty`,
          timedOut: false,
          ms: 1,
        });
      },
    };
    const removal = await removeWorktree(deps, row, { why: 'test' });
    expect(removal.removed, removal.why).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(path.join(outside, 'kept.txt'), 'utf8')).toBe('kept');
    expect(await f.ledger.worktreeOf(id)).toBeUndefined();
  });

  it('keeps and names a copy whose .git was gone before, until you remove it or its own half removal is noted', async () => {
    const f = await fleet();
    const deps: WorktreeDeps = { ledger: f.ledger, home: f.home, git: f.git };
    const copy = async () => {
      const id = await give(f, 'go fake:status=failed');
      await run(f, id);
      const row = (await f.ledger.worktreeOf(id))!;
      const dir = path.join(f.home, row.path);
      rmSync(path.join(dir, '.git'));
      writeFileSync(path.join(dir, 'mine.txt'), 'mine\n');
      return { row, dir };
    };
    const [yours, noted] = [await copy(), await copy()];
    for (const { row, dir } of [yours, noted]) {
      const kept = await removeWorktree(deps, row, { why: 'its task is final' });
      expect(kept).toMatchObject({ removed: false, kept: true, tries: 0 });
      expect(kept.why).toContain('its .git is gone');
      expect(readFileSync(path.join(dir, 'mine.txt'), 'utf8')).toBe('mine\n');
    }
    expect((await keptCopies(f.ledger, f.home)).map((one) => one.path)).toEqual(
      expect.arrayContaining([yours.row.path, noted.row.path]),
    );
    const byYou = await removeWorktree(deps, yours.row, { why: 'you', evenIfUnsaved: true });
    expect(byYou.removed, byYou.why).toBe(true);
    // A note of an earlier copy in the same place counts for nothing.
    await f.ledger.setCursor(halfCursor(noted.row.path), '2020-01-01T00:00:00.000Z');
    expect((await removeWorktree(deps, noted.row, { why: 'again' })).kept).toBe(true);
    await f.ledger.setCursor(halfCursor(noted.row.path), noted.row.createdAt);
    expect((await removeWorktree(deps, noted.row, { why: 'again' })).removed).toBe(true);
    expect(existsSync(noted.dir)).toBe(false);
  });

  it("lists a retired person's reused worktree once its task is final", async () => {
    const f = await fleet();
    const id = await give(f, 'one fake:status=failed', ['--worktree', 'mine']);
    await run(f, id);
    expect(await removableWorktrees(f.ledger)).toEqual([]);
    await ok(f.home, ['task', id, 'drop']);
    // Its own person's worktree stays while the person is there.
    expect(await removableWorktrees(f.ledger)).toEqual([]);
    const retired = await cli(f.home, ['retire', 'person', 'ana'], process.env);
    expect(retired.code, retired.stderr).toBe(0);
    expect(retired.stdout).toContain('work/shop/ana');
    expect(existsSync(path.join(f.home, 'work', 'shop', 'ana'))).toBe(false);
  });
});

describe('a fetch beside another one of the same repository', () => {
  it('is made once more when a lock was in its way', async () => {
    const { repo, first } = scratchRepo();
    g(repo, 'commit', '--quiet', '--allow-empty', '-m', 'second');
    g(repo, 'push', '--quiet');
    const head = g(repo, 'rev-parse', 'HEAD');
    g(repo, 'update-ref', 'refs/remotes/origin/main', first);
    // The first fetch finds the ref locked, the second takes the lock away.
    const lock = path.join(repo, '.git/refs/remotes/origin/main.lock').replace(/\\/g, '/');
    g(
      repo,
      'config',
      'remote.origin.uploadpack',
      `f() { if [ -e '${lock}' ]; then rm '${lock}'; else : > '${lock}'; fi; git upload-pack "$@"; }; f`,
    );
    const env = allowedEnvironment(SETTINGS.runs.baseEnvironment, process.env);
    const fetched = await gitFetch({ env, noHooks: tempDir() }, repo, ['--quiet', 'origin']);
    expect(fetched.code, fetched.stderr).toBe(0);
    expect(g(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(head);
  });
});

describe('choosing a worktree (FR-06.01)', () => {
  it("refuses a choice that isn't one, and takes one that can't act with a note (P16 phase 2)", async () => {
    const f = await fleet();
    await ok(f.home, ['create', 'person', 'cy', '--lane', 'fake/env']);
    const noAbility = await cli(f.home, [
      'assign',
      'cy',
      '--goal',
      f.goal,
      '--task',
      'x',
      '--done-when',
      'y',
      '--worktree',
      'fresh',
    ]);
    // A person without the worktrees ability gets a worktree too (FR-06.20): no note.
    expect(noAbility.code, noAbility.stderr).toBe(0);
    expect(noAbility.stderr).not.toMatch(/worktree/);
    const bad = await cli(f.home, [
      'assign',
      'ana',
      '--goal',
      f.goal,
      '--task',
      'x',
      '--done-when',
      'y',
      '--worktree',
      'elsewhere',
    ]);
    expect(bad.code).toBe(2);
    await ok(f.home, ['project', 'add', 'notes', tempDir()]);
    const plain = await addGoal(f.home, ['notes', '--project', 'notes']);
    const notGit = await cli(f.home, [
      'assign',
      'ana',
      '--goal',
      plain,
      '--task',
      'x',
      '--done-when',
      'y',
      '--worktree',
      'mine',
    ]);
    expect(notGit.code, notGit.stderr).toBe(0);
    expect(notGit.stderr).toMatch(
      /note: project notes's folder has no version control, so there's no worktree: the task works in the folder/,
    );
    // A plan entry takes one too, and the task records it.
    mkdirSync(path.join(f.home, 'plans'), { recursive: true });
    const plan = path.join(f.home, 'plans', 'p.toml');
    writeFileSync(
      plan,
      '[[task]]\nkey = "a"\nto = "ana"\ntask = "a"\ndone_when = "a"\n\n[[task]]\nkey = "b"\nto = "bo"\ntask = "b"\ndone_when = "b"\nworktree = "on:a"\n',
    );
    await ok(f.home, ['plan', f.goal, '--file', plan]);
    const tasks = await f.ledger.tasks({ goal: f.goal });
    const a = tasks.find((one) => one.key === 'a')!;
    const b = tasks.find((one) => one.key === 'b')!;
    expect(await choiceOf(f.ledger, b.id)).toBe(`on:${a.id}`);
  });

  it('reads `commit <branch> <sha>` as the commit output type, which waits for nothing', async () => {
    const home = await folder();
    const types = await loadOutputTypes(new PartsLoader({ home }));
    expect(types.get('commit')).toMatchObject({ value: 'text', outcome: false });
    const sha = 'a'.repeat(40);
    expect(parseOutputs(`commit antctl/ana/1a2b3c4d ${sha}`, types)).toEqual({
      outputs: [{ type: 'commit', value: `antctl/ana/1a2b3c4d ${sha}` }],
    });
    // The worktrees ability brings it.
    const ability = (await new PartsLoader({ home }).effective('ability')).get('worktrees')!;
    expect(ability.part.manifest.adds).toEqual([{ kind: 'output-type', name: 'commit' }]);
  });
});

describe("doctor's git checks (FR-15.12, ADR-0013 §4)", () => {
  it('warns when git is missing, when long paths are off for git, and when Windows has them off', async () => {
    const findings = await checkGit({
      platform: 'win32',
      version: () => Promise.resolve('git version 2.36.0.windows.1'),
      longPaths: () => Promise.resolve(false),
      gitLongPaths: () => Promise.resolve(undefined),
    });
    expect(findings).toEqual([
      { check: 'git', level: 'ok', message: 'git: git version 2.36.0.windows.1' },
      expect.objectContaining({
        check: 'git',
        level: 'warning',
        message: expect.stringMatching(/LongPathsEnabled is off/),
      }),
      expect.objectContaining({
        check: 'git',
        level: 'warning',
        message: expect.stringMatching(/core.longpaths isn't set/),
      }),
    ]);
    const missing = await checkGit({
      platform: 'linux',
      version: () => Promise.resolve(undefined),
    });
    expect(missing).toEqual([
      expect.objectContaining({
        check: 'git',
        level: 'warning',
        message: expect.stringMatching(/git isn't found/),
      }),
    ]);
  });
});
