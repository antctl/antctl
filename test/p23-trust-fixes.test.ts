// P23 (trust fixes) checks: results that open from their commit (git references, short shas),
// the core's own commit trusted over an agent's line (FR-06.21), a project always having a folder
// (FR-15.19, FR-15.28), and the main session's edits in file history (FR-12.30, FR-12.32). Every
// repository is a scratch one in the test's own temporary folder; no model is called.
// Covers FR-15.20.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatHistory } from '../src/desk/history.js';
import { coreCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { fullCommit, handedIn } from '../src/host-api/handed-in.js';
import { ModHost } from '../src/host/client.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { fillPullHeads } from '../src/host-api/handed-in.js';
import { loadOutputTypes } from '../src/reports/types.js';
import { endTask } from '../src/runs/end.js';
import { handInWork, startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { localMinute } from '../src/ui/ago.js';
import { noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import { PIPE_ENV } from '../src/name.js';
import { addFakeTool } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { addGoal, assign, core, liveRun, ok, type LiveRun } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { git as g, scratchRepo } from './repo-helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';
import type { EndReason } from '../src/ledger/states.js';

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

async function opened(home: string): Promise<Ledger> {
  const ledger = await core(home);
  open.push(() => ledger.close());
  return ledger;
}

/** `antctl <argv>` in this process, run from `cwd` (the colony itself by default). */
async function runIn(
  home: string,
  cwd: string,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    cwd,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

// ---------------------------------------------------------------------------------------------
const gitEnv = (home: string): GitEnv => ({
  env: allowedEnvironment(DEFAULT_SETTINGS.runs.baseEnvironment, process.env),
  noHooks: noHooksDir(home),
});

describe('the core’s commit is the one trusted (P23 point 1, FR-06.21)', () => {
  it('resolves a short sha to a full one, and refuses one it can’t resolve', async () => {
    const { repo, first } = scratchRepo();
    const env = gitEnv(await folder());
    expect(await fullCommit(env, repo, first.slice(0, 7))).toBe(first);
    expect(await fullCommit(env, repo, 'deadbee')).toBeUndefined();
    expect(await fullCommit(env, repo, 'zzzz')).toBeUndefined();
  });

  it('handInWork records the head even when the work is already committed (not only the base)', async () => {
    const { repo, first } = scratchRepo();
    g(repo, 'checkout', '--quiet', '-b', 'feat');
    const home = await folder();
    const ledger = await opened(home);
    const deps = { ledger, home, env: process.env, settings: DEFAULT_SETTINGS };
    const worktree = { dir: repo, row: { branch: 'feat', base: first } } as never;
    const task = { id: 'task-x', title: 'make it' } as never;
    // Still the base: nothing to hand in.
    expect(await handInWork(deps, worktree, task, 'run-1')).toEqual({});
    // The agent committed itself: the core still records the head as its own commit output.
    writeFileSync(path.join(repo, 'f.txt'), 'x\n');
    g(repo, 'add', '-A');
    g(repo, 'commit', '--quiet', '-m', 'by the agent');
    const head = g(repo, 'rev-parse', 'HEAD');
    expect(await handInWork(deps, worktree, task, 'run-1')).toEqual({
      commit_output: `feat ${head}`,
    });
  });

  it('commits nothing for a copy whose .git is gone, also when it lies in a repository of yours', async () => {
    const { repo, first } = scratchRepo();
    const dir = path.join(repo, 'copies', 'one');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'f.txt'), 'x\n');
    const home = await folder();
    const deps = {
      ledger: await opened(home),
      home,
      env: process.env,
      settings: DEFAULT_SETTINGS,
    };
    const worktree = { dir, row: { branch: 'feat', base: first } } as never;
    const task = { id: 'task-x', title: 'make it' } as never;
    await expect(handInWork(deps, worktree, task, 'run-1')).rejects.toThrow('.git is gone');
    expect(g(repo, 'rev-parse', 'HEAD')).toBe(first);
  });
});

// A project in a local repo with a branch `feat` holding one commit, handed in as a task's work.
function localRepo(): { repo: string; old: string; commit: string } {
  const { repo } = scratchRepo({ 'feature.txt': 'old\n' });
  g(repo, 'remote', 'remove', 'origin');
  g(repo, 'checkout', '--quiet', '-b', 'feat');
  writeFileSync(path.join(repo, 'feature.txt'), 'new\n');
  g(repo, 'commit', '--quiet', '-am', 'feature');
  const commit = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'checkout', '--quiet', 'main');
  return { repo, old: g(repo, 'rev-parse', 'main'), commit };
}

async function setUp(repo: string): Promise<{ home: string; goal: string }> {
  const home = await folder();
  const { appendFileSync } = await import('node:fs');
  appendFileSync(
    path.join(home, 'lanes.toml'),
    `\n[lanes."claude-code/haiku"]\ntool = "claude-code"\nmodel = "haiku"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "cheap"\n`,
  );
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--everywhere']);
  await ok(home, ['project', 'add', 'shop', repo]);
  const goal = await addGoal(home, ['ship the shop', '--project', 'shop']);
  return { home, goal };
}

/** Hands in a `done` report with `outputs` for a new task of ana's; the task's id. */
async function handIn(
  home: string,
  goal: string,
  ledger: Ledger,
  outputs: string,
): Promise<string> {
  const task = await assign(home, [
    'ana',
    '--goal',
    goal.slice(-8),
    '--task',
    'make it',
    '--done-when',
    'merged',
  ]);
  const live = await liveRun(home, 'person:ana', { task });
  const deps = {
    ledger,
    home,
    git: gitEnv(home),
    gh: () => Promise.reject(new Error('no host')),
  };
  const server = await PipeServer.start({
    ledger,
    handIn: (identity, report) => fillPullHeads(deps as never, identity, report),
  });
  try {
    server.open(live.token, live.identity, {
      outputTypes: await loadOutputTypes(new PartsLoader({ home }), 'shop'),
    });
    await ok(
      home,
      [
        'report',
        '--status',
        'done',
        '--summary',
        'made it',
        '--outputs',
        outputs,
        '--unsure',
        'none',
        '--next',
        'none',
      ],
      { ...live.env, [PIPE_ENV]: server.address },
    );
  } finally {
    await server.stop();
  }
  await endRun(ledger, live, 'report');
  return task;
}

async function endRun(ledger: Ledger, live: LiveRun, reason: EndReason): Promise<void> {
  const row = (await ledger.run(live.run))!;
  const reported = await ledger.report(live.run);
  const task = await endTask(ledger, row, reason, {
    report: reported ? { status: reported.status as 'done', outputs: reported.outputs } : undefined,
    interruptionsInARow: 2,
  });
  await ledger.endRun(live.run, { reason, ...(task ? { task } : {}) });
}

describe('which commit a task handed in (P23 point 1)', () => {
  it('prefers the run’s last commit output (the core’s) over an agent’s earlier commit line', async () => {
    const { repo, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    // The agent's own line first (a short, invented id), then the core's, which is appended last.
    const task = await handIn(
      f.home,
      f.goal,
      ledger,
      `commit feat abc1234; commit antctl/ana/xyz ${commit}`,
    );
    expect(await handedIn(ledger, task)).toMatchObject({
      type: 'commit',
      branch: 'antctl/ana/xyz',
      sha: commit,
    });
  });

  it('merges by a short commit id, and refuses one that is not the handed-in commit', async () => {
    const { repo, old, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    const other = await runIn(f.home, f.home, ['merge', task.slice(-8), '--commit', 'b'.repeat(7)]);
    expect(other.code).not.toBe(0);
    expect(g(repo, 'rev-parse', 'main')).toBe(old);
    const merged = await runIn(f.home, f.home, [
      'merge',
      task.slice(-8),
      '--commit',
      commit.slice(0, 7),
    ]);
    expect(merged.code, merged.stderr).toBe(0);
    expect(g(repo, 'rev-parse', 'main')).not.toBe(old);
    expect(g(repo, 'show', 'main:feature.txt').trim()).toBe('new');
  });

  it('diffs a task whose handed-in commit is a short id, and says so when it does not resolve', async () => {
    const { repo, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const good = await handIn(f.home, f.goal, ledger, `commit feat ${commit.slice(0, 9)}`);
    const shown = await runIn(f.home, f.home, ['diff', good.slice(-8)]);
    expect(shown.code, shown.stderr).toBe(0);
    const json = await runIn(f.home, f.home, ['diff', good.slice(-8), '--json']);
    expect((JSON.parse(json.stdout) as { commit: string }).commit).toBe(commit);
    expect(shown.stdout).toMatch(/feature\.txt/);
    const bad = await handIn(f.home, f.goal, ledger, 'commit feat deadbee');
    const missing = await runIn(f.home, f.home, ['diff', bad.slice(-8)]);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toMatch(/commit deadbee isn't a single commit/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('a project always has a folder (P23 point 3, FR-15.19, FR-15.28)', () => {
  it('`project add <name>` with no path records the folder you are in, and prints it', async () => {
    const home = await folder();
    const here = projectFolder(home, 'here');
    const added = await runIn(home, here, ['project', 'add', 'here']);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).toContain(here);
    const listed = JSON.parse((await runIn(home, here, ['project', 'list', '--json'])).stdout) as {
      projects: { name: string; path: string | null }[];
    };
    const row = listed.projects.find((one) => one.name === 'here');
    expect(row?.path?.toLowerCase()).toBe(here.toLowerCase());
  });

  it('refuses a folder in the colony, a folder another project has, and a taken name', async () => {
    const home = await folder();
    mkdirSync(path.join(home, 'sub'), { recursive: true });
    const inside = await runIn(home, path.join(home, 'sub'), ['project', 'add', 'inside']);
    expect(inside.code).not.toBe(0);
    expect(inside.stderr).toMatch(/is your colony or inside it/);
    const colony = await runIn(home, home, ['project', 'add', 'inside']);
    expect(colony.code).not.toBe(0);

    const dir = projectFolder(home, 'one');
    await ok(home, ['project', 'add', 'one', dir]);
    const same = await cli(home, ['project', 'add', 'two', dir]);
    expect(same.code).not.toBe(0);
    expect(same.stderr).toMatch(/project one works in .* already/);
    const taken = await cli(home, ['project', 'add', 'one', projectFolder(home, 'other')]);
    expect(taken.code).not.toBe(0);
    expect(taken.stderr).toMatch(/project set/);
    expect(taken.stderr).toMatch(/project remove/);
  });

  it('`project set --path` changes the folder, with the same checks', async () => {
    const home = await folder();
    await ok(home, ['project', 'add', 'one', projectFolder(home, 'one')]);
    await ok(home, ['project', 'add', 'two', projectFolder(home, 'two')]);
    const moved = projectFolder(home, 'moved');
    const set = await cli(home, ['project', 'set', 'one', '--path', moved]);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toContain(moved);
    const shown = JSON.parse(await ok(home, ['project', 'show', 'one', '--json'])) as {
      path: string;
      addedAt: string;
    };
    expect(shown.path.toLowerCase()).toBe(moved.toLowerCase());
    // When it was added is on your own clock, and in UTC for programs.
    expect(shown.addedAt).toMatch(/Z$/);
    expect((await ok(home, ['project', 'show', 'one'])).split('\n')).toContain(
      `  added by you, ${localMinute(shown.addedAt)}`,
    );
    expect(
      readFileSync(path.join(home, 'team', 'projects', 'one', 'project.toml'), 'utf8'),
    ).toContain('path = ');
    // Refusals: a folder another project has, one inside the colony, an unknown project.
    const dup = await cli(home, ['project', 'set', 'one', '--path', projectFolder(home, 'two')]);
    expect(dup.code).not.toBe(0);
    expect(dup.stderr).toMatch(/project two works in/);
    const inside = await cli(home, ['project', 'set', 'one', '--path', home]);
    expect(inside.code).not.toBe(0);
    expect(inside.stderr).toMatch(/colony or inside it/);
    const unknown = await cli(home, ['project', 'set', 'nope', '--path', moved]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toMatch(/there's no project "nope"/);
  });

  it('`project remove` removes it, keeps its files, lets the name be added again, and refuses an unknown one', async () => {
    const home = await folder();
    const dir = projectFolder(home, 'one');
    await ok(home, ['project', 'add', 'one', dir]);
    const removed = await cli(home, ['project', 'remove', 'one']);
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stdout).toContain('team/projects/one/');
    expect(existsSync(path.join(home, 'team', 'projects', 'one'))).toBe(true);
    expect((await cli(home, ['project', 'show', 'one'])).code).not.toBe(0);
    const again = await cli(home, ['project', 'add', 'one', projectFolder(home, 'again')]);
    expect(again.code, again.stderr).toBe(0);
    const shown = JSON.parse(await ok(home, ['project', 'show', 'one', '--json'])) as {
      path: string;
    };
    expect(shown.path.toLowerCase()).toContain('project-again');
    const unknown = await cli(home, ['project', 'remove', 'nope']);
    expect(unknown.code).not.toBe(0);
  });

  it('`project remove` is refused while the project has a task not finished', async () => {
    const f = await setUp(scratchRepo().repo);
    await assign(f.home, ['ana', '--goal', f.goal.slice(-8), '--task', 'x', '--done-when', 'y']);
    const refused = await cli(f.home, ['project', 'remove', 'shop']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/project shop has a task not finished/);
    expect(refused.stderr).toMatch(/finish or stop them first/);
  });

  it('`assign` to a project whose folder is gone is refused with the fix', async () => {
    const f = await setUp(projectFolder(await folder(), 'gone'));
    // setUp's project is the folder above; remove it and ask again.
    const shown = JSON.parse(await ok(f.home, ['project', 'show', 'shop', '--json'])) as {
      path: string;
    };
    rmSync(shown.path, { recursive: true, force: true });
    const refused = await cli(f.home, [
      'assign',
      'ana',
      '--goal',
      f.goal.slice(-8),
      '--task',
      'x',
      '--done-when',
      'y',
    ]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/project shop's folder .* isn't there/);
    expect(refused.stderr).toMatch(/project set shop --path <folder>/);
    // `project list` marks it too.
    expect(await ok(f.home, ['project', 'list'])).toMatch(/shop/);
  });
});

// ---------------------------------------------------------------------------------------------
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};

describe('a queued task whose folder is gone does not run in a scratch folder (P23 point 3)', () => {
  it('ends the run refused with the fix, and the task waits for its assigner', async () => {
    const home = await folder();
    addFakeTool(home);
    const dir = projectFolder(home, 'notes');
    await ok(home, ['project', 'add', 'notes', dir]);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/env', '--everywhere']);
    const goal = await addGoal(home, ['write notes', '--project', 'notes']);
    const id = await assign(home, [
      'ana',
      '--goal',
      goal.slice(-8),
      '--task',
      'go fake:touch=a.txt',
      '--done-when',
      'done',
    ]);
    const ledger = await opened(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    open.push(async () => {
      await pipe.stop();
      await host.stop();
    });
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
    rmSync(dir, { recursive: true, force: true });
    const outcome = await startTask(deps, { task: (await ledger.task(id))! });
    expect(outcome.refused).toMatch(/project notes's folder .* isn't there/);
    expect(outcome.refused).toMatch(/project set notes --path <folder>/);
    expect(outcome.run.endReason).toBe('refused');
    expect((await ledger.task(id))?.state).toBe('awaiting-assigner');
    // Nothing was made in a scratch folder instead.
    expect(existsSync(path.join(dir, 'a.txt'))).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
describe('a space inside the colony is left to the colony’s own recorder (P23 point 4)', () => {
  it('looks at nothing', async () => {
    const home = await folder();
    const ledger = await opened(home);
    const space = path.join(home, 'persons');
    const run = await ledger
      .as(coreCaller())
      .startRun({ kind: 'desk', lane: 'fake/env', why: 'a main session', effort: 'low', space });
    const history = new ChatHistory({
      ledger,
      home,
      nest: tempDir(),
      env: process.env,
      run: run.id,
      space,
      settings: () => DEFAULT_SETTINGS,
      log: () => undefined,
    });
    expect(history.skipped).toBe(true);
    await history.baseline();
    writeFileSync(path.join(space, 'x.md'), 'x\n');
    await history.final(0);
    expect(await ledger.runFileChanges(run.id)).toEqual([]);
  });
});
