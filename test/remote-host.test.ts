// P08 phase 8: the remote host and the triggers (FR-06.11, FR-06.12, FR-11.17, FR-11.29; ADR-0026,
// ADR-0014 §4–5; P08 points 0.11, 0.13): the harness reaches GitHub only through fixed `gh api`
// calls; the built-in `repos` trigger writes `repo.commit` events, the `pull-requests` trigger
// follows the pull requests of open tasks and writes their outcomes; a `pr` output's head is read at
// hand-in; a trigger that fails backs off and you're told once; a modification trigger's requests
// are answered on its next poll. Every host here is the fake `gh`; every repository a scratch one
// with a bare repository as its `origin`.
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pollHostTriggers, type HostTriggerDeps } from '../src/daemon/host-triggers.js';
import { pollTriggers } from '../src/daemon/triggers.js';
import {
  checksVerdict,
  ghRunner,
  githubRepoOf,
  pullNumberOf,
  HOST_CALLS,
} from '../src/host-api/github.js';
import { fillPullHeads, handedIn } from '../src/host-api/handed-in.js';
import { answerRequest } from '../src/host-api/requests.js';
import { ModHost } from '../src/host/client.js';
import { TRIGGER_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PIPE_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { endTask } from '../src/runs/end.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, fleet, liveRun, ok, type LiveRun } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { fakeHost, githubRepo, pull, type FakeHost } from './host-helpers.js';
import { writePart } from './part-helpers.js';
import { git as g, scratchRepo } from './repo-helpers.js';
import { folder } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 15_000 },
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

const gitEnv = (home: string): GitEnv => ({
  env: allowedEnvironment(SETTINGS.runs.baseEnvironment, process.env),
  noHooks: noHooksDir(home),
});

async function opened(home: string): Promise<Ledger> {
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  return ledger;
}

function hostDeps(
  home: string,
  ledger: Ledger,
  host: FakeHost,
  log: string[] = [],
): HostTriggerDeps {
  return {
    ledger,
    home,
    git: gitEnv(home),
    gh: host.gh,
    settings: SETTINGS,
    log: (line) => log.push(line),
  };
}

/** Ends `run` with `reason`, its task moved as ADR-0022's table says. */
async function end(ledger: Ledger, run: LiveRun, reason: EndReason): Promise<void> {
  const row = (await ledger.run(run.run))!;
  const reported = await ledger.report(run.run);
  const task = await endTask(ledger, row, reason, {
    report: reported ? { status: reported.status as 'done', outputs: reported.outputs } : undefined,
    interruptionsInARow: 2,
  });
  await ledger.endRun(run.run, { reason, ...(task ? { task } : {}) });
}

/** A folder with project `shop` on "GitHub" (a scratch repo), ana, and a goal in the project. */
async function onGitHub(): Promise<{ home: string; repo: string; first: string; goal: string }> {
  const home = await fleet(['ana']);
  const { repo, first } = githubRepo();
  await ok(home, ['project', 'add', 'shop', repo]);
  const goal = await addGoal(home, ['ship the shop', '--project', 'shop']);
  return { home, repo, first, goal };
}

/** Hands in a `done` report with `outputs` for a new task of ana's, through a pipe with `handIn`. */
async function handInPr(
  home: string,
  goal: string,
  ledger: Ledger,
  host: FakeHost,
  outputs: string,
): Promise<{ task: string; run: LiveRun }> {
  const task = await assign(home, [
    'ana',
    '--goal',
    goal.slice(-8),
    '--task',
    'open a pr',
    '--done-when',
    'merged',
  ]);
  const run = await liveRun(home, 'person:ana', { task });
  const deps = { ledger, home, git: gitEnv(home), gh: host.gh };
  const server = await PipeServer.start({
    ledger,
    handIn: (identity, report) => fillPullHeads(deps, identity, report),
  });
  try {
    server.open(run.token, run.identity);
    await ok(
      home,
      [
        'report',
        '--status',
        'done',
        '--summary',
        'opened it',
        '--outputs',
        outputs,
        '--unsure',
        'none',
        '--next',
        'none',
      ],
      { ...run.env, [PIPE_ENV]: server.address },
    );
  } finally {
    await server.stop();
  }
  await end(ledger, run, 'report');
  return { task, run };
}

describe('the host calls (ADR-0026, ADR-0014)', () => {
  it("reads a project's GitHub repository from origin, and builds only fixed calls", () => {
    for (const url of [
      'https://github.com/acme/shop.git',
      'https://github.com/acme/shop',
      'git@github.com:acme/shop.git',
      'ssh://git@github.com/acme/shop.git',
      'https://token@github.com/acme/shop.git',
    ]) {
      expect(githubRepoOf(url)).toEqual({ owner: 'acme', repo: 'shop' });
    }
    expect(githubRepoOf('https://gitlab.com/acme/shop.git')).toBeUndefined();
    expect(githubRepoOf('C:/x/origin.git')).toBeUndefined();
    expect(pullNumberOf('https://github.com/acme/shop/pull/7')).toBe(7);
    expect(
      pullNumberOf('https://github.com/acme/shop/pull/7', { owner: 'acme', repo: 'other' }),
    ).toBeUndefined();
    const r = { owner: 'acme', repo: 'shop' };
    expect(HOST_CALLS.merge(r, 7, 'a'.repeat(40), 'squash')).toEqual([
      'api',
      '--method',
      'PUT',
      'repos/acme/shop/pulls/7/merge',
      '-f',
      `sha=${'a'.repeat(40)}`,
      '-f',
      'merge_method=squash',
    ]);
    expect(() => HOST_CALLS.checks(r, 'main; rm -rf /')).toThrow(/can't be passed/);
    expect(() => HOST_CALLS.rules(r, '../x')).toThrow(/can't be passed/);
    expect(
      checksVerdict(
        [
          { name: 'ci', status: 'completed', conclusion: 'success' },
          { name: 'lint', status: 'in_progress', conclusion: null },
        ],
        ['ci', 'lint', 'e2e'],
      ),
    ).toEqual({ state: 'pending', waiting: ['e2e', 'lint'], failed: [] });
  });
});

describe('pull requests and their outcomes (FR-06.11, FR-06.12)', () => {
  it('reads the head at hand-in, and moves an in-review task to done or dropped', async () => {
    const f = await onGitHub();
    const host = fakeHost({
      repos: {
        'acme/shop': {
          pulls: {
            '7': pull(7, 'feature/a', 'a'.repeat(40)),
            '8': pull(8, 'feature/b', 'b'.repeat(40)),
          },
        },
      },
    });
    const ledger = await opened(f.home);
    const merged = await handInPr(
      f.home,
      f.goal,
      ledger,
      host,
      'pr https://github.com/acme/shop/pull/7',
    );
    const closed = await handInPr(
      f.home,
      f.goal,
      ledger,
      host,
      'pr https://github.com/acme/shop/pull/8',
    );
    expect((await ledger.task(merged.task))?.state).toBe('in-review');
    // The head was read at hand-in and stored with the link (P08 point 0.13).
    expect(await handedIn(ledger, merged.task)).toMatchObject({
      type: 'pr',
      url: 'https://github.com/acme/shop/pull/7',
      sha: 'a'.repeat(40),
    });
    const deps = hostDeps(f.home, ledger, host);
    const now = Date.now();
    const first = await pollHostTriggers(deps, now);
    expect(first.polled).toEqual(['repos', 'pull-requests']);
    expect(first.failed).toEqual([]);
    const opened2 = await ledger.history({ type: TRIGGER_EVENTS.event });
    expect(
      opened2
        .filter((row) => (row.body as { type: string }).type === 'pr.opened')
        .map((row) => (row.body as { payload: { number: number } }).payload.number),
    ).toEqual([7, 8]);
    host.change((state) => {
      Object.assign(state.repos['acme/shop']!.pulls!['7']!, { state: 'closed', merged: true });
      Object.assign(state.repos['acme/shop']!.pulls!['8']!, { state: 'closed', merged: false });
    });
    // Not due before its interval; then the outcomes.
    expect((await pollHostTriggers(deps, now + 1000)).polled).toEqual([]);
    await pollHostTriggers(deps, now + SETTINGS.polling.pullRequestsMs);
    expect((await ledger.task(merged.task))?.state).toBe('done');
    expect((await ledger.task(closed.task))?.state).toBe('dropped');
    const types = (await ledger.history({ type: TRIGGER_EVENTS.event })).map(
      (row) => (row.body as { type: string }).type,
    );
    expect(types.filter((type) => type.startsWith('pr.'))).toEqual([
      'pr.opened',
      'pr.opened',
      'pr.merged',
      'pr.closed',
    ]);
    const outcomes = await ledger.history({ type: 'task.outcome' });
    expect(outcomes.map((row) => [row.origin, (row.body as { outcome: string }).outcome])).toEqual([
      ['core', 'merged'],
      ['core', 'closed'],
    ]);
    // Only reads were made: no call wrote anything on the host.
    expect(host.calls().every((call) => !call.args.includes('PUT'))).toBe(true);
  });

  it('wakes the assigner on a conflict, and starts no run until the assigner decides', async () => {
    const f = await onGitHub();
    const host = fakeHost({
      repos: {
        'acme/shop': {
          pulls: { '7': pull(7, 'feature/a', 'a'.repeat(40)) },
          checks: {
            ['a'.repeat(40)]: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
          },
          reviews: {
            '7': [
              {
                id: 1,
                state: 'CHANGES_REQUESTED',
                user: { login: 'bo' },
                body: 'please split it',
                commit_id: 'a'.repeat(40),
              },
            ],
          },
        },
      },
    });
    const ledger = await opened(f.home);
    const { task } = await handInPr(
      f.home,
      f.goal,
      ledger,
      host,
      'pr https://github.com/acme/shop/pull/7',
    );
    const deps = hostDeps(f.home, ledger, host);
    const now = Date.now();
    await pollHostTriggers(deps, now);
    host.change((state) => {
      Object.assign(state.repos['acme/shop']!.pulls!['7']!, {
        mergeable: false,
        mergeable_state: 'dirty',
      });
    });
    await pollHostTriggers(deps, now + SETTINGS.polling.pullRequestsMs);
    // Told once each, not again on the next poll.
    await pollHostTriggers(deps, now + 2 * SETTINGS.polling.pullRequestsMs);
    const rows = await ledger.history({ type: TRIGGER_EVENTS.event });
    const pr = rows.filter((row) => (row.body as { type: string }).type.startsWith('pr.'));
    expect(pr.map((row) => [(row.body as { type: string }).type, row.origin])).toEqual([
      ['pr.opened', 'external'],
      ['pr.checks', 'core'],
      ['pr.review', 'external'],
      ['pr.conflict', 'core'],
    ]);
    expect((pr[1]!.body as { payload: unknown }).payload).toMatchObject({
      conclusion: 'failure',
      failed: ['ci'],
    });
    const items = (await ledger.inbox('you')).filter(
      (item) => item.task === task && item.kind === 'notice',
    );
    expect(items.length).toBe(4);
    expect((await ledger.task(task))?.state).toBe('in-review');
    expect(await ledger.runs(task)).toHaveLength(1);
    // The assigner decides: a retry queues the task for a new run on the same branch.
    await ok(f.home, ['task', task.slice(-8), 'retry']);
    expect((await ledger.task(task))?.state).toBe('queued');
  });

  it("links a pull request whose head is an open task's branch before any report names it", async () => {
    const home = await folder();
    addFakeTool(home);
    const { repo } = githubRepo();
    await ok(home, ['project', 'add', 'shop', repo]);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/env', '--ability', 'worktrees']);
    const goal = await addGoal(home, ['ship the shop', '--project', 'shop']);
    const ledger = await opened(home);
    const mods = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    cleanups.push(async () => {
      await pipe.stop();
      await mods.stop();
    });
    const deps: StartDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: SETTINGS,
      ledger,
      host: mods,
      receiver: pipe,
      loader: new PartsLoader({ home }),
    };
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'work fake:status=failed',
      '--worktree',
      'fresh',
      '--done-when',
      'done',
    ]);
    const started = await startTask(deps, { task: (await ledger.task(id))! });
    expect(started.outcome?.reason, started.refused).toBe('report');
    const branch = (await ledger.worktreeOf(id))!.branch;
    const host = fakeHost({
      repos: { 'acme/shop': { pulls: { '12': pull(12, branch, 'c'.repeat(40)) } } },
    });
    await pollHostTriggers(hostDeps(home, ledger, host), Date.now());
    const [openedRow] = (await ledger.history({ type: TRIGGER_EVENTS.event })).filter(
      (row) => (row.body as { type: string }).type === 'pr.opened',
    );
    expect((openedRow!.body as { payload: unknown }).payload).toMatchObject({
      task: id,
      number: 12,
      branch,
    });
    expect(await handedIn(ledger, id)).toBeUndefined();
  });
});

describe('the repos trigger (FR-11.17)', () => {
  it('writes a repo.commit event for each new commit on main', async () => {
    const home = await fleet(['ana']);
    const { repo, origin } = scratchRepo();
    await ok(home, ['project', 'add', 'shop', repo]);
    const ledger = await opened(home);
    const host = fakeHost();
    const deps = hostDeps(home, ledger, host);
    const now = Date.now();
    await pollHostTriggers(deps, now);
    expect(await ledger.history({ type: TRIGGER_EVENTS.event })).toEqual([]);
    // Someone pushes two commits to origin's main.
    const other = path.join(tempDir(), 'other');
    g(path.dirname(other), 'clone', '--quiet', origin, other);
    const commits: string[] = [];
    for (const name of ['a.txt', 'b.txt']) {
      writeFileSync(path.join(other, name), name);
      g(other, 'add', name);
      g(other, 'commit', '--quiet', '-m', name);
      commits.push(g(other, 'rev-parse', 'HEAD'));
    }
    g(other, 'push', '--quiet', 'origin', 'HEAD:main');
    await pollHostTriggers(deps, now + SETTINGS.polling.reposMs);
    const events = await ledger.history({ type: TRIGGER_EVENTS.event });
    expect(
      events.map((row) => [
        row.project,
        row.origin,
        (row.body as { type: string }).type,
        (row.body as { payload: unknown }).payload,
      ]),
    ).toEqual(commits.map((commit) => ['shop', 'core', 'repo.commit', { branch: 'main', commit }]));
    // A project with no GitHub remote gets commit polling only: gh was never called.
    expect(host.calls()).toEqual([]);
  });
});

describe('built-in triggers keep going (FR-11.29)', () => {
  it('backs off with gh missing, stays on, tells you once, and works again', async () => {
    const f = await onGitHub();
    const ledger = await opened(f.home);
    const missing = { ...hostDeps(f.home, ledger, fakeHost()), gh: ghRunner({}, null) };
    let now = Date.now();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const polled = await pollHostTriggers(missing, now);
      expect(polled.failed).toEqual(['pull-requests']);
      const kept = JSON.parse((await ledger.cursor('trigger:pull-requests'))!) as {
        nextAt: number;
        failures: number;
      };
      expect(kept.failures).toBe(i + 1);
      waits.push(kept.nextAt - now);
      now = kept.nextAt;
    }
    expect(waits.slice(0, 4)).toEqual([120_000, 120_000, 120_000, 240_000]);
    expect(waits.at(-1)).toBe(960_000);
    expect(await ledger.history({ type: TRIGGER_EVENTS.failed })).toHaveLength(1);
    expect((await ledger.inbox('you')).filter((item) => item.kind === 'alert')).toHaveLength(1);
    // gh is back: the next poll works, and the count starts again.
    const back = await pollHostTriggers(hostDeps(f.home, ledger, fakeHost()), now);
    expect(back.failed).toEqual([]);
    const kept = JSON.parse((await ledger.cursor('trigger:pull-requests'))!) as {
      failures: number;
    };
    expect(kept.failures).toBe(0);
  });
});

describe("a modification trigger's requests (ADR-0026)", () => {
  it('are answered with fixed calls and handed to its next poll', async () => {
    const f = await onGitHub();
    const ledger = await opened(f.home);
    const host = fakeHost({
      repos: { 'acme/shop': { pulls: { '3': pull(3, 'x', 'd'.repeat(40)) } } },
    });
    writePart(f.home, 'asker', {
      kind: 'trigger',
      code: `export function poll(state, settings, answers) {
  if (!state) return { events: [], requests: [{ kind: 'host.pulls', project: 'shop' }, { kind: 'git.refs', project: 'shop' }, { kind: 'shell', run: 'rm -rf /' }], state: { asked: true } };
  const pulls = answers.find((a) => a.ok && a.request.kind === 'host.pulls');
  const refused = answers.filter((a) => !a.ok).length;
  return { events: [{ type: 'asker.seen', project: 'shop', payload: { pulls: pulls.data.map((p) => p.number), refused } }], requests: [], state };
}\n`,
    });
    const mods = new ModHost({ env: { ...process.env } });
    cleanups.push(() => mods.stop());
    const parts = {
      ledger,
      loader: new PartsLoader({ home: f.home }),
      host: mods,
      settings: SETTINGS,
      log: () => undefined,
      answer: (request: unknown) =>
        answerRequest({ ledger, home: f.home, git: gitEnv(f.home), gh: host.gh }, request),
    };
    const now = Date.now();
    await pollTriggers(parts, now);
    await pollTriggers(parts, now + SETTINGS.daemon.cycleMs);
    const [seen] = await ledger.history({ type: TRIGGER_EVENTS.event });
    expect((seen!.body as { payload: unknown }).payload).toEqual({ pulls: [3], refused: 1 });
  });
});
