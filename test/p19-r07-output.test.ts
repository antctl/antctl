// P19 points 4 and 12: the inbox offers no merge for work that is merged (FR-12.20, FR-06.22) and does
// again after `merge --undo`; `status --json` is short by default, `--full` is the whole object and
// `--lanes` adds each lane's canTrim and asks (FR-15.29); `project add`, `daemon --detach`, `daemon stop`,
// `merge` and `merge --undo` give camelCase fields and no `lines` (FR-15.29); `wait` fails at once with the
// fix when nothing can run the task, locally and through the daemon (FR-12.31).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import { howToAnswer, taskMerged } from '../src/cli/inbox.js';
import { settled, type Result } from '../src/cli/wait.js';
import { CommandRunner } from '../src/daemon/commands.js';
import { MERGE_EVENTS, type InboxItem } from '../src/ledger/ledger.js';
import { PIPE_INTERFACE } from '../src/pipe/raw.js';
import { recordReport } from '../src/runs/runner.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import type { TaskResult } from '../src/cli/task-result.js';
import { addGoal, assign, core, fleet, ok, withCore } from './goal-helpers.js';
import { identify, processesGone, runNode, tempDir } from './helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A finished task of a git project whose handed-in commit is on a branch, not yet merged. */
async function handedIn(): Promise<{ home: string; repo: string; task: string; sha: string }> {
  const home = await fleet(['ana']);
  const repo = path.join(tempDir(), 'shop');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(path.join(repo, 'price.js'), 'old\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  const main = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  await ok(home, ['project', 'add', 'shop', repo]);
  const goal = await addGoal(home, ['Fix the price', '--project', 'shop']);
  const task = await assign(home, [
    'ana',
    '--goal',
    goal,
    '--task',
    'Fix price.js',
    '--done-when',
    'it is fixed',
  ]);
  const branch = `antctl/ana/${task.slice(-8)}`;
  git(repo, ['checkout', '-qb', branch]);
  writeFileSync(path.join(repo, 'price.js'), 'new\n');
  git(repo, ['add', 'price.js']);
  git(repo, ['commit', '-qm', 'Fix']);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', main]);
  await withCore(home, async (ledger) => {
    const run = await ledger.startRun({
      task,
      lane: 'claude-code/haiku',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
    });
    await recordReport(
      ledger,
      { run: run.id, task, runKind: 'task', turn: 1, agent: 'person:ana' },
      {
        status: 'done',
        summary: 'Fixed it',
        outputs: [{ type: 'commit', value: `${branch} ${sha}` }],
        unsure: 'none',
        next: 'none',
      },
      'command',
    );
    await ledger.endRun(run.id, { reason: 'report', task: 'done' });
  });
  return { home, repo, task, sha };
}

/** `antctl <argv>` with your PATH, so the merge finds git. */
const withGit = (home: string, argv: string[]) => cli(home, argv, process.env);

describe('no merge offered for merged work (FR-12.20, FR-06.22, P19 point 4)', () => {
  it('the inbox offers the merge until the task is merged, not after, and again after merge --undo', async () => {
    const { home, task } = await handedIn();
    const commands = async (): Promise<string[]> =>
      (
        JSON.parse((await withGit(home, ['inbox', '--json'])).stdout) as {
          command: string;
        }[]
      ).map((item) => item.command);
    expect((await commands()).every((one) => one.includes(`antctl merge ${task.slice(-8)}`))).toBe(
      true,
    );

    const merged = await withGit(home, ['merge', task.slice(-8)]);
    expect(merged.code, merged.stderr).toBe(0);
    // P30 point 2: a merge clears its task's items, so nothing offers the merge again.
    expect(await commands()).toEqual([]);

    const undone = await withGit(home, ['merge', '--undo', task.slice(-8)]);
    expect(undone.code, undone.stderr).toBe(0);
    expect((await commands()).length).toBeGreaterThan(0);
    expect((await commands()).every((one) => one.includes(`antctl merge ${task.slice(-8)}`))).toBe(
      true,
    );
  });

  it('taskMerged is a merge row with no later undo; the same words feed "Since you last looked"', async () => {
    const { home, task, sha } = await handedIn();
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    expect(await taskMerged(ledger, task)).toBe(false);
    await ledger.append({
      type: MERGE_EVENTS.merged,
      body: {
        task,
        by: 'you',
        route: 'local',
        commit: sha,
        merged_as: 'b'.repeat(40),
        main: 'main',
      },
    });
    expect(await taskMerged(ledger, task)).toBe(true);
    // Another task's merge doesn't count.
    expect(await taskMerged(ledger, `${task.slice(0, -4)}ffff`)).toBe(false);
    await ledger.append({
      type: MERGE_EVENTS.undone,
      body: { task, by: 'you', commit: 'b'.repeat(40), reverted_as: 'c'.repeat(40), main: 'main' },
    });
    expect(await taskMerged(ledger, task)).toBe(false);
    await ledger.append({
      type: MERGE_EVENTS.merged,
      body: {
        task,
        by: 'you',
        route: 'local',
        commit: sha,
        merged_as: 'd'.repeat(40),
        main: 'main',
      },
    });
    expect(await taskMerged(ledger, task)).toBe(true);
  });

  it('howToAnswer leaves the merge out for a merged done task, and keeps it otherwise', () => {
    const item = {
      id: 'a'.repeat(36),
      task: 'b'.repeat(36),
      kind: 'alert',
      sender: 'core',
    } as InboxItem;
    expect(howToAnswer(item, 'done', false)).toMatch(/antctl diff .* \/ antctl merge /);
    const merged = howToAnswer(item, 'done', true);
    expect(merged).toMatch(/^antctl diff /);
    expect(merged).not.toContain('antctl merge');
  });
});

describe('--json shapes (FR-15.29, P19 point 12)', () => {
  /** Keys of an object, sorted. */
  const keysOf = (value: unknown): string[] => Object.keys(value as object).sort();
  /** No key anywhere is snake_case or `lines`. */
  function camelCase(value: unknown, where = ''): string[] {
    if (Array.isArray(value)) return value.flatMap((one, at) => camelCase(one, `${where}[${at}]`));
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, one]) => [
      ...(/_/.test(key) || key === 'lines' ? [`${where}.${key}`] : []),
      ...camelCase(one, `${where}.${key}`),
    ]);
  }

  it('status --json is short: the daemon, what runs, what needs you, counts, and where to get more', async () => {
    const home = await fleet(['ana', 'bo']);
    await assign(home, ['ana', '--task', 'go']);
    const short = JSON.parse(await ok(home, ['status', '--json'])) as Record<string, unknown>;
    expect(keysOf(short)).toEqual([
      'checkup',
      'counts',
      'daemon',
      'limitChanges',
      'more',
      'needsYou',
      'running',
    ]);
    expect(short).toMatchObject({
      daemon: { running: false },
      running: [],
      counts: { running: 0, lanes: 2, people: 2, goals: 1 },
    });
    expect(short.more).toContain('status --json --full');
    expect(JSON.stringify(short).length).toBeLessThan(1_500);
  });

  it('status --json --full is the whole object, without each lane catalogue extra', async () => {
    const home = await fleet(['ana']);
    const full = JSON.parse(await ok(home, ['status', '--json', '--full'])) as {
      lanes: Record<string, unknown>[];
    } & Record<string, unknown>;
    for (const key of [
      'daemon',
      'runtime',
      'lanes',
      'pools',
      'agents',
      'projects',
      'goals',
      'live',
      'tasks',
      'needsYou',
    ]) {
      expect(Object.keys(full), key).toContain(key);
    }
    expect(full.lanes.length).toBe(2);
    expect(full.lanes[0]).not.toHaveProperty('canTrim');
    expect(full.lanes[0]).not.toHaveProperty('asks');
    expect(full).not.toHaveProperty('counts');
  });

  it("status --lanes --json adds each lane's canTrim and asks", async () => {
    const home = await fleet(['ana']);
    const lanes = JSON.parse(await ok(home, ['status', '--lanes', '--json'])) as {
      lanes: { lane: string; canTrim?: { base: boolean; tools: string }; asks?: boolean }[];
    };
    expect(lanes.lanes.length).toBe(2);
    for (const lane of lanes.lanes) {
      expect(typeof lane.asks, lane.lane).toBe('boolean');
      expect(lane.canTrim, lane.lane).toMatchObject({ base: expect.any(Boolean) as unknown });
    }
    expect(lanes).toHaveProperty('agents');
  });

  it('project add --json gives fields in camelCase and no lines', async () => {
    const home = await folder();
    const dir = projectFolder(home, 'shop');
    const added = JSON.parse(await ok(home, ['project', 'add', 'shop', dir, '--json'])) as Record<
      string,
      unknown
    >;
    expect(keysOf(added)).toEqual(['dir', 'kept', 'madeFolders', 'name', 'path', 'wrote']);
    expect(added).toMatchObject({ name: 'shop', path: dir });
    expect(added.wrote).toEqual(expect.arrayContaining(['team/projects/shop/project.toml']));
    expect(camelCase(added)).toEqual([]);
    expect(added).not.toHaveProperty('lines');
  });

  it('merge --json and merge --undo --json give fields in camelCase and no lines', async () => {
    const { home, task } = await handedIn();
    const merged = JSON.parse(
      (await withGit(home, ['merge', task.slice(-8), '--json'])).stdout,
    ) as Record<string, unknown>;
    expect(merged).toMatchObject({ task, status: 'merged', merged: true });
    expect(merged.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(merged.mergedAs).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof merged.text).toBe('string');
    expect(camelCase(merged)).toEqual([]);
    expect(merged).not.toHaveProperty('lines');
    const undone = JSON.parse(
      (await withGit(home, ['merge', '--undo', task.slice(-8), '--json'])).stdout,
    ) as Record<string, unknown>;
    expect(undone).toMatchObject({ task, undone: true });
    expect(undone.revertedAs).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof undone.main).toBe('string');
    expect(camelCase(undone)).toEqual([]);
    expect(undone).not.toHaveProperty('lines');
  });

  it('daemon --detach --json and daemon stop --json give fields, and stop with none says so', async () => {
    const home = await folder();
    const none = JSON.parse(
      runNode(['--colony', home, 'daemon', 'stop', '--json']).stdout,
    ) as Record<string, unknown>;
    expect(none).toEqual({ stopped: false, wasRunning: false });

    const started = runNode(['--colony', home, 'daemon', '--detach', '--json']);
    expect(started.code, started.stderr).toBe(0);
    const up = JSON.parse(started.stdout) as Record<string, unknown>;
    expect(keysOf(up)).toEqual(['log', 'pid', 'since', 'started']);
    expect(up).toMatchObject({ started: true });
    const pid = up.pid as number;
    expect(pid).toBeGreaterThan(0);
    const [daemon] = await identify([pid]);
    cleanups.push(() => {
      try {
        process.kill(pid);
      } catch {
        // Gone already.
      }
    });
    expect(camelCase(up)).toEqual([]);
    expect(up).not.toHaveProperty('lines');

    const stopped = runNode(['--colony', home, 'daemon', 'stop', '--json']);
    expect(stopped.code, stopped.stderr).toBe(0);
    const down = JSON.parse(stopped.stdout) as Record<string, unknown>;
    expect(down).toMatchObject({ stopped: true, wasRunning: true, pid, endedOutright: false });
    expect(typeof down.endedRuns).toBe('number');
    expect(camelCase(down)).toEqual([]);
    expect(down).not.toHaveProperty('lines');
    expect(await processesGone([daemon!])).toEqual([]);
  }, 90_000);
});

describe('wait fails at once when nothing can run the task (FR-12.31, P19 point 12)', () => {
  it('settled() ends a wait on work that is not starting, for a task and a goal, either way of asking', () => {
    const base = { goal: null, project: null, workDir: null, runs: [] };
    const task = (outcome: string) =>
      ({ kind: 'task', result: { ...base, outcome } as unknown as TaskResult }) as Result;
    const goal = (outcome: string) =>
      ({ kind: 'goal', result: { ...base, outcome, tasks: [] } as never }) as Result;
    for (const until of ['settled', 'final'] as const) {
      expect(settled(task('not-starting'), until)).toBe(true);
      expect(settled(goal('not-starting'), until)).toBe(true);
      expect(settled(task('working'), until)).toBe(false);
    }
    expect(settled(task('needs-you'), 'settled')).toBe(true);
    expect(settled(task('needs-you'), 'final')).toBe(false);
  });

  it("the daemon's wait answers not-starting at once for a queued task nothing will start", async () => {
    const home = await folder();
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    const commands = new CommandRunner({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: () => undefined,
      build: 'b',
    });
    const task = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const gone = new AbortController();
    const started = Date.now();
    // No time limit: it still answers at once, since no daemon holds the lease.
    const answer = await Promise.race([
      commands.wait(
        { v: PIPE_INTERFACE, type: 'wait', target: task.id, timeoutMs: 0, build: 'b' },
        gone.signal,
      ),
      new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), 10_000)),
    ]);
    gone.abort();
    expect(answer).toMatchObject({ type: 'wait', kind: 'task', outcome: 'not-starting' });
    expect(Date.now() - started).toBeLessThan(8_000);
    expect((answer as { result: { why: string } }).result.why).toContain(
      'no background helper is running',
    );
  });

  it('the local wait exits 1 at once with the fix, in text and in --json', async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, ['ana', '--task', 'go']);
    const started = Date.now();
    const text = await cli(home, ['wait', task.slice(-8), '--timeout', '60s']);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('not-starting: no background helper is running');
    expect(text.stderr).toContain("the work won't start: no background helper is running");
    expect(text.stderr).toContain('antctl daemon --detach');
    const json = await cli(home, ['wait', task.slice(-8), '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      outcome: 'not-starting',
      exit: 1,
      timedOut: false,
    });
  });

  it('also fails at once when everything is on hold, naming the hold', async () => {
    const home = await fleet(['ana']);
    await withCore(home, (ledger) => ledger.takeLease('daemon'));
    const task = await assign(home, ['ana', '--task', 'go']);
    expect((await cli(home, ['stop', '--all'])).code).toBe(0);
    const result = await cli(home, ['wait', task.slice(-8), '--timeout', '60s']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('everything is on hold');
    // The helper runs, so the way on is `resume`, not to start it.
    expect(result.stderr).toContain('antctl resume');
    expect(result.stderr).not.toContain('daemon --detach');
    // With the helper off as well, `resume` alone wouldn't start it.
    await withCore(home, (ledger) => ledger.releaseLease('daemon'));
    const both = await cli(home, ['wait', task.slice(-8), '--timeout', '60s']);
    expect(both.stderr).toContain('everything is on hold');
    expect(both.stderr).toContain('`antctl resume` and `antctl daemon --detach`');
  });

  it('assign, flow start and status say that everything is stopped, until resume', async () => {
    const home = await fleet(['ana']);
    await withCore(home, (ledger) => ledger.takeLease('daemon'));
    const file = path.join(home, 'flows', 'job.toml');
    writeFileSync(file, '[[step]]\nwho = "ana"\ndoes = "Look."\n');
    // The line may wrap to the terminal's width, but never inside the command.
    const stopped = /everything is stopped \(by you, .+\).*\s+`antctl resume`/;
    const all = async (): Promise<string[]> => {
      const given = await cli(home, ['assign', 'ana', '--task', 'go']);
      const flow = await cli(home, ['flow', 'start', '-f', file]);
      expect(flow.code, flow.stderr).toBe(0);
      const status = await cli(home, ['status']);
      const lanes = await cli(home, ['status', '--lanes']);
      return [given, flow, status, lanes].map((one) => one.stdout + one.stderr);
    };
    for (const text of await all()) expect(text).not.toMatch(stopped);
    expect((await cli(home, ['stop', '--all'])).code).toBe(0);
    for (const text of await all()) expect(text).toMatch(stopped);
    // As plain words for a program: their place on the screen is the text output's own.
    const lost = path.join(home, 'flows', 'lost.toml');
    writeFileSync(lost, '[[step]]\nid = "a"\nwho = "nobody"\n');
    const { notes } = JSON.parse(await ok(home, ['flow', 'start', '-f', lost, '--json'])) as {
      notes: string[];
    };
    expect(notes[0]).toMatch(/^flow lost stops where nobody can go on/);
    expect(notes[1]).toMatch(/^everything is stopped/);
    // `--json` has it too, short and full.
    const held = async (...more: string[]): Promise<unknown> =>
      (JSON.parse(await ok(home, ['status', '--json', ...more])) as { hold: unknown }).hold;
    expect(await held()).toMatchObject({ by: 'you' });
    expect(await held('--full')).toMatchObject({ by: 'you' });
    expect((await cli(home, ['resume'])).code).toBe(0);
    for (const text of await all()) expect(text).not.toMatch(stopped);
    expect(await held()).toBeUndefined();
  });
});
