// P08 phase 7: disk cleanup and budgets (FR-06.08, FR-03.03; ADR-0013 §8–9, ADR-0027 point 5; P08
// point 0.10): the cleanup job, with no model, removes final tasks' worktrees and browser copies and
// stale build output; a worktree it can't remove wakes the project's `disk-cleanup` person, or you;
// disk is measured with each hard-linked file counted once; with no budget nothing is refused for
// disk, and over one a task needing a new worktree stays `queued` with the wait `disk`, its
// assigner told once, until cleanup frees room. Every folder here is the test's own: a scratch
// repository with a bare one as its `origin`, inside a temporary folder.
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { filteredTasks } from '../src/cli/goals-status.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { diskWaits } from '../src/disk/budget.js';
import { cleanUpDisk } from '../src/disk/cleanup.js';
import { diskUse, measureNow } from '../src/disk/measure.js';
import { startFolder } from '../src/history/project.js';
import { blobFile, projectFilePath, putBlob } from '../src/history/store.js';
import { ModHost } from '../src/host/client.js';
import { DISK_EVENTS, WORKTREE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { agentOfOwner, startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, loadSettings, type Settings } from '../src/settings/settings.js';
import { SETTINGS_FILE } from '../src/name.js';
import { noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { answerReport, endEntry, startFlow } from './p26-helpers.js';
import { scratchRepo } from './repo-helpers.js';
import { folder } from './work-helpers.js';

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
  repo: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
  git: GitEnv;
}

/** A folder with the fake tool, project `shop` (a scratch repo), and ana with `worktrees`. */
async function fleet(extra: string[] = []): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  const { repo } = scratchRepo();
  await ok(home, ['project', 'add', 'shop', repo]);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/env', '--ability', 'worktrees']);
  for (const name of extra) {
    await ok(home, ['create', 'person', name, '--lane', 'fake/env', '--ability', 'disk-cleanup']);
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
  return { home, repo, goal, deps, ledger, git };
}

function give(f: Fleet, text: string, extra: string[] = []): Promise<string> {
  // A task works in the project folder unless it picks a worktree (P36); these tests are about worktrees.
  if (!extra.includes('--worktree')) extra = ['--worktree', 'fresh', ...extra];
  return assign(f.home, ['ana', '--goal', f.goal, '--task', text, '--done-when', 'done', ...extra]);
}

/** Runs a task to its end in a worktree that stays (the fake tool reports `failed`). */
async function runFailing(f: Fleet, text: string): Promise<{ id: string; dir: string }> {
  const id = await give(f, `${text} fake:status=failed`);
  const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
  expect(result.outcome?.reason, result.refused).toBe('report');
  const row = (await f.ledger.worktreeOf(id))!;
  return { id, dir: path.join(f.home, ...row.path.split('/')) };
}

/** A dispatcher whose starts only record the run, so nothing else touches the disk. */
function dispatcher(f: Fleet, settings: Settings = SETTINGS, extra: Partial<DispatchDeps> = {}) {
  const deps: DispatchDeps = {
    ...f.deps,
    settings,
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
    ...extra,
  };
  return () => dispatch(deps);
}

describe('the cleanup job (FR-06.08, ADR-0013 §8)', () => {
  it("removes a final task's worktree and browser copy and stale output, with no model call", async () => {
    const f = await fleet();
    const { id, dir } = await runFailing(f, 'one');
    const runsBefore = (await f.ledger.runs(id)).length;
    // A browser copy of the task, and stale build output in a live worktree's recipe folder.
    const copy = path.join(f.home, 'browser', '_tmp', id);
    mkdirSync(copy, { recursive: true });
    writeFileSync(path.join(copy, 'Cookies'), 'x');
    const other = await runFailing(f, 'two');
    writeFileSync(
      path.join(f.home, 'team', 'projects', 'shop', 'setup.toml'),
      'build_output = ["dist"]\n',
    );
    const stale = path.join(other.dir, 'dist');
    mkdirSync(stale);
    writeFileSync(path.join(stale, 'app.js'), 'x'.repeat(1000));
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    utimesSync(path.join(stale, 'app.js'), old, old);
    utimesSync(stale, old, old);
    // Nothing to remove while the task is open.
    const first = await cleanUpDisk({ ...f, settings: SETTINGS }, { full: true });
    expect(first.worktrees).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(first.output).toEqual([`work/shop/t/${other.id.slice(-8)}/dist`]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other.dir)).toBe(true);
    await ok(f.home, ['task', id, 'drop']);
    const cleaned = await cleanUpDisk({ ...f, settings: SETTINGS });
    expect(cleaned.worktrees).toEqual([`work/shop/t/${id.slice(-8)}`]);
    expect(cleaned.browser).toEqual([id]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(copy)).toBe(false);
    const rows = await f.ledger.history({ type: DISK_EVENTS.cleaned });
    expect(rows.at(-1)?.body).toMatchObject({ worktrees: [`work/shop/t/${id.slice(-8)}`] });
    // No run was started for it: the job is plain code.
    expect((await f.ledger.runs(id)).length).toBe(runsBefore);
    expect(await f.ledger.runningRuns()).toEqual([]);
  });

  it("wakes the project's disk-cleanup person when a worktree stays held, or tells you", async () => {
    for (const cleaner of [true, false]) {
      const f = await fleet(cleaner ? ['cy'] : []);
      if (cleaner)
        mkdirSync(path.join(f.home, 'persons', 'cy', 'projects', 'shop'), { recursive: true });
      const { id, dir } = await runFailing(f, 'held');
      await ok(f.home, ['task', id, 'drop']);
      let calls = 0;
      const held = {
        ...f,
        settings: SETTINGS,
        wait: () => Promise.resolve(),
        remove: () => {
          calls++;
          return Promise.resolve({
            code: 1,
            signal: null,
            stdout: '',
            stderr: 'error: EBUSY: resource busy or locked',
            timedOut: false,
            ms: 1,
          });
        },
      };
      const cleaned = await cleanUpDisk(held);
      expect(calls).toBe(3);
      expect(cleaned.failed).toEqual([
        { path: `work/shop/t/${id.slice(-8)}`, why: expect.stringContaining('EBUSY') },
      ]);
      const to = cleaner ? 'person:cy' : 'you';
      expect(cleaned.told).toEqual([{ path: `work/shop/t/${id.slice(-8)}`, to }]);
      const items = await f.ledger.inbox(to);
      expect(items.filter((item) => item.kind === 'alert').length).toBe(1);
      // Told once: the next pass waits, and a forced one tries without telling again.
      expect((await cleanUpDisk(held)).failed).toEqual([]);
      expect((await cleanUpDisk(held, { full: true })).told).toEqual([]);
      expect((await f.ledger.history({ type: DISK_EVENTS.stuck })).length).toBe(1);
      expect(existsSync(dir)).toBe(true);
    }
  });
});

describe('the files of ended flow runs', () => {
  it('go so many days after the end, never those of an open, a recent, a kept or an unknown run', async () => {
    const f = await fleet();
    const STEP = '[[step]]\nid = "a"\nwho = "claude-code/haiku"\n';
    const dirOf = (id: string): string => {
      const dir = path.join(f.home, 'runs', 'flows', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'out.txt'), 'x'.repeat(100));
      return dir;
    };
    const ended = async (): Promise<string> => {
      const { run, entry } = await startFlow(f.ledger, STEP);
      await endEntry(f.ledger, entry, { reason: 'report', report: answerReport('done') });
      expect((await f.ledger.flowRun(run.id))?.endedAt).not.toBeNull();
      return run.id;
    };
    const old = dirOf(await ended());
    const kept = dirOf(await ended());
    mkdirSync(path.join(kept, 'kept'));
    writeFileSync(path.join(kept, 'kept', 'one.json'), '{}');
    const running = dirOf((await startFlow(f.ledger, STEP)).run.id);
    const unknown = dirOf('not-a-run');
    const day = 24 * 3600_000;
    const pass = (now: number) => cleanUpDisk({ ...f, settings: SETTINGS, now }, { full: true });
    expect((await pass(Date.now() + 29 * day)).flows).toEqual([]);
    expect(existsSync(old)).toBe(true);
    const cleaned = await pass(Date.now() + 31 * day);
    expect(cleaned.flows).toEqual([path.basename(old)]);
    expect(existsSync(old)).toBe(false);
    for (const dir of [kept, running, unknown]) expect(existsSync(dir), dir).toBe(true);
  });
});

describe("file history's store", () => {
  it('loses what no change and no folder names any more, never while a run is on', async () => {
    const f = await fleet();
    const put = (text: string) => putBlob(f.home, Buffer.from(text));
    const nobody = await put('nobody\n');
    const before = await put('before\n');
    await f.ledger.recordFiles([
      {
        path: projectFilePath('shop', 'x.txt'),
        hash: null,
        text: null,
        stat: null,
        kind: 'deleted',
        store: { before, after: null },
        project: 'shop',
      },
    ]);
    const hour = 3600_000;
    const pass = async (hours: number): Promise<number> => {
      const now = Date.now() + hours * hour;
      return (await cleanUpDisk({ ...f, settings: SETTINGS, now }, { full: true })).versions;
    };
    // What the folders hold isn't known before a start has listed one.
    expect(await pass(2)).toBe(0);
    const notes = tempDir();
    writeFileSync(path.join(notes, 'a.txt'), 'now\n');
    utimesSync(path.join(notes, 'a.txt'), new Date(0), new Date(0));
    const { start } = await startFolder(f.home, {
      project: 'notes',
      folder: notes,
      leftOut: { names: [], paths: [] },
      capBytes: 1024,
      budgetBytes: null,
      used: () => Promise.resolve(0),
    });
    const run = await f.ledger.startRun({
      kind: 'wake',
      lane: 'fake/env',
      why: 'test',
      effort: 'low',
      agent: 'person:ana',
    });
    expect(await pass(4)).toBe(0);
    await f.ledger.endRun(run.id, { reason: 'finished' });
    expect(await pass(6)).toBe(1);
    const there = [nobody, before, start.files.get('a.txt')!.hash!].map((hash) =>
      existsSync(blobFile(f.home, hash)),
    );
    expect(there).toEqual([false, true, true]);
  });
});

describe('measuring disk (ADR-0013 §9)', () => {
  it('counts a hard-linked store file once, toward the stores only', async () => {
    const f = await fleet();
    const a = await runFailing(f, 'a');
    const b = await runFailing(f, 'b');
    const store = path.join(f.home, 'work', 'shop', '_deps', 'pnpm');
    mkdirSync(store, { recursive: true });
    const stored = path.join(store, 'pkg.bin');
    writeFileSync(stored, Buffer.alloc(100_000, 1));
    for (const one of [a, b]) {
      mkdirSync(path.join(one.dir, 'node_modules'));
      linkSync(stored, path.join(one.dir, 'node_modules', 'pkg.bin'));
    }
    writeFileSync(path.join(a.dir, 'own.bin'), Buffer.alloc(5_000, 2));
    const use = await measureNow(f.ledger, f.home, Date.now());
    expect(use.stores).toBe(100_000);
    const relA = `work/shop/t/${a.id.slice(-8)}`;
    const relB = `work/shop/t/${b.id.slice(-8)}`;
    // Each worktree holds its checkout (the README) and its own files; the store's bytes once.
    expect(use.worktrees[relA]! - use.worktrees[relB]!).toBe(5_000);
    expect(use.worktrees[relB]!).toBeLessThan(10_000);
    expect(use.total).toBeGreaterThanOrEqual(100_000 + 5_000);
    expect(use.total).toBeLessThan(2 * 100_000);
    // Kept, and reused under an hour; a removed worktree's room shows at once.
    const kept = await diskUse(f.ledger, f.home);
    expect(kept.at).toBeGreaterThan(0);
  });
});

describe('disk budgets (FR-06.08, FR-03.03, ADR-0027 point 5)', () => {
  it('refuses no worktree for disk when no budget is set', async () => {
    const f = await fleet();
    const { dir } = await runFailing(f, 'big');
    writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(200_000, 3));
    const id = await give(f, 'next');
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    const pass = await dispatcher(f)();
    expect(pass.started.map((one) => one.task)).toEqual([id]);
    expect(await f.ledger.cursor('disk:measure')).toBeUndefined();
  });

  it('keeps a task over its disk_budget queued with disk shown, then starts it after cleanup', async () => {
    const f = await fleet();
    const old = await runFailing(f, 'old');
    // Ignored by git, so the copy holds no unsaved work and cleanup may remove it.
    appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), 'big.bin\n');
    writeFileSync(path.join(old.dir, 'big.bin'), Buffer.alloc(64 * 1024, 3));
    await ok(f.home, ['limit', 'set', 'ana', 'disk_budget', '32KB']);
    const id = await give(f, 'new');
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    const pass = dispatcher(f);
    const first = await pass();
    expect(first.started).toEqual([]);
    expect(first.held).toEqual([
      {
        task: id,
        why: expect.stringMatching(/^disk: person:ana's disk_budget \(32 KB\) is used up/),
      },
    ]);
    expect((await f.ledger.task(id))?.state).toBe('queued');
    expect(await diskWaits(f.ledger)).toEqual(new Set([id]));
    const tasks = await filteredTasks(f.ledger, { goal: f.goal });
    expect(tasks.find((one) => one.id === id)?.waits).toEqual(['disk']);
    // Its assigner (you) is told once, not on every pass.
    await pass();
    expect((await f.ledger.history({ type: DISK_EVENTS.wait })).length).toBe(1);
    const alerts = (await f.ledger.inbox('you')).filter((item) => item.kind === 'alert');
    expect(alerts.length).toBe(1);
    // The old task is dropped: the next pass's cleanup removes its worktree, and the task starts.
    await ok(f.home, ['task', old.id, 'drop']);
    const after = await pass();
    expect(existsSync(old.dir)).toBe(false);
    expect(after.started.map((one) => one.task)).toEqual([id]);
    expect(await diskWaits(f.ledger)).toEqual(new Set());
    expect(
      (await f.ledger.history({ type: WORKTREE_EVENTS.removed })).map(
        (row) => (row.body as { path: string }).path,
      ),
    ).toEqual([`work/shop/t/${old.id.slice(-8)}`]);
  });

  it('holds new worktrees over the total budget in the settings file', async () => {
    const f = await fleet();
    const { dir } = await runFailing(f, 'big');
    writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 3));
    const file = path.join(f.home, SETTINGS_FILE);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('# disk_budget_gb = 200', 'disk_budget_gb = 0.001'),
    );
    const settings = (await loadSettings(f.home)).settings;
    expect(settings.disk.budgetBytes).toBe(Math.round(0.001 * 1024 ** 3));
    const id = await give(f, 'new');
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    let cleanups = 0;
    const first = await dispatcher(f, settings, {
      cleanUp: () => {
        cleanups++;
        return Promise.resolve();
      },
    })();
    expect(cleanups).toBe(1);
    expect(first.held).toEqual([
      { task: id, why: expect.stringMatching(/^disk: the total disk budget/) },
    ]);
  });
});
