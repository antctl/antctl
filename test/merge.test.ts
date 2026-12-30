// P08 phase 9: merging (FR-06.04, FR-06.13, FR-06.14; ADR-0014; P08 point 0.12): `antctl merge`
// merges exactly the commit a task handed in, on the host by its sha or locally without touching
// your unsaved edits; the rules are found out and written under `[merge]`; a review your own
// account can't give, and a merge into a checkout with your edits in its way, come to you as a
// request; a conflict is an event for the assigner; only you or a run with `pull-requests` may
// merge; a merge started before `stop --all` finishes. Every host is the fake `gh`, every
// repository a scratch one in the test's own temporary folder.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import type { Gh } from '../src/host-api/github.js';
import { MERGE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { mergeLease, mergeTask, sameCheckout } from '../src/merge/merge.js';
import { serveMerge } from '../src/merge/serve.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PIPE_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { loadOutputTypes } from '../src/reports/types.js';
import { endTask } from '../src/runs/end.js';
import { fillPullHeads } from '../src/host-api/handed-in.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { caseless } from '../src/tool-history/places.js';
import { noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import { noStore } from './fake-store.js';
import { addGoal, assign, core, fleet, liveRun, ok, type LiveRun } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { fakeHost, githubRepo, pull, type FakeHost } from './host-helpers.js';
import { git as g, scratchRepo } from './repo-helpers.js';

/** What you do while a merge is made: run once, as its temporary worktree is added. */
const meanwhile = vi.hoisted(() => ({ does: undefined as (() => void) | undefined }));
vi.mock('../src/worktrees/git.js', async (original) => {
  const real = await original<typeof import('../src/worktrees/git.js')>();
  const gitOut: typeof real.gitOut = (deps, cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'add') {
      const { does } = meanwhile;
      meanwhile.does = undefined;
      does?.();
    }
    return real.gitOut(deps, cwd, args, options);
  };
  return { ...real, gitOut };
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

const gitEnv = (home: string): GitEnv => ({
  env: allowedEnvironment(DEFAULT_SETTINGS.runs.baseEnvironment, process.env),
  noHooks: noHooksDir(home),
});

async function opened(home: string): Promise<Ledger> {
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  return ledger;
}

/** `antctl <argv>` in this process, with the fake `gh`. */
async function run(
  home: string,
  argv: string[],
  gh: Gh,
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    // git is found on your PATH, as the harness's own calls find it.
    env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', ...env },
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    gh,
  });
  return { code, stdout, stderr };
}

/** A folder with persons ana and bo (bo with `pull-requests`), project shop at `repo`, a goal. */
async function setUp(repo: string): Promise<{ home: string; goal: string }> {
  const home = await fleet(['ana']);
  await ok(home, [
    'create',
    'person',
    'bo',
    '--lane',
    'claude-code/haiku',
    '--ability',
    'pull-requests',
  ]);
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
  host?: FakeHost,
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
    gh: host?.gh ?? (() => Promise.reject(new Error('no host'))),
  };
  const server = await PipeServer.start({
    ledger,
    handIn: (identity, report) => fillPullHeads(deps, identity, report),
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
  await end(ledger, live, 'report');
  return task;
}

async function end(ledger: Ledger, live: LiveRun, reason: EndReason): Promise<void> {
  const row = (await ledger.run(live.run))!;
  const reported = await ledger.report(live.run);
  const task = await endTask(ledger, row, reason, {
    report: reported ? { status: reported.status as 'done', outputs: reported.outputs } : undefined,
    interruptionsInARow: 2,
  });
  await ledger.endRun(live.run, { reason, ...(task ? { task } : {}) });
}

const PR7 = 'pr https://github.com/acme/shop/pull/7';

describe('merging on the host by the commit handed in (FR-06.13, FR-06.14)', () => {
  it('refuses a head pushed after the hand-in, records why, and retries once', async () => {
    const { repo } = githubRepo();
    const f = await setUp(repo);
    const host = fakeHost({ repos: { 'acme/shop': { pulls: { '7': pull(7, 'feature/a', A) } } } });
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, PR7, host);
    // Someone pushes to the pull request's branch after the hand-in.
    host.change((state) => {
      state.repos['acme/shop']!.pulls!['7']!.head.sha = B;
    });
    const merged = await run(f.home, ['merge', task.slice(-8)], host.gh);
    expect(merged.code, merged.stdout).toBe(3);
    expect(merged.stderr).toMatch(/Head branch was modified/);
    const puts = host.calls().filter((call) => call.args.includes('PUT'));
    expect(puts.map((call) => call.args.find((arg) => arg.startsWith('sha=')))).toEqual([
      `sha=${A}`,
      `sha=${A}`,
    ]);
    expect(host.read().repos['acme/shop']!.pulls!['7']!.merged).toBe(false);
    const refusals = await ledger.history({ type: MERGE_EVENTS.refused });
    expect(refusals.map((row) => (row.body as { by: string }).by)).toEqual(['you', 'you']);
    expect((await ledger.task(task))?.state).toBe('in-review');
    // A --commit other than the one handed in is refused before anything is asked of the host.
    const other = await run(f.home, ['merge', task.slice(-8), '--commit', B], host.gh);
    expect(other.code).toBe(3);
    expect(other.stderr).toContain(`isn't the one handed in (${A})`);
  });

  it('writes [merge] with your comments kept, waits for checks, then merges', async () => {
    const { repo } = githubRepo();
    const f = await setUp(repo);
    const file = path.join(f.home, 'team', 'projects', 'shop', 'project.toml');
    appendFileSync(file, '# my own note about shop\n');
    const host = fakeHost({
      repos: {
        'acme/shop': {
          allow_merge_commit: false,
          pulls: { '7': pull(7, 'feature/a', A) },
          rules: {
            main: [
              {
                type: 'required_status_checks',
                parameters: { required_status_checks: [{ context: 'ci' }] },
              },
            ],
          },
          checks: { [A]: [{ name: 'ci', status: 'in_progress', conclusion: null }] },
        },
      },
    });
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, PR7, host);
    const waiting = await run(f.home, ['merge', '#7'], host.gh);
    expect(waiting.code, waiting.stderr).toBe(0);
    expect(waiting.stdout).toContain('waits for the checks ci');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# my own note about shop');
    expect(text).toMatch(
      /\[merge\]\nmain = "main"\nrequired_checks = \["ci"\]\nrequired_reviews = 0\nwho_may_merge = \[\]\nmethod = "squash"\nread_at = "/,
    );
    host.change((state) => {
      state.repos['acme/shop']!.checks![A] = [
        { name: 'ci', status: 'completed', conclusion: 'success' },
      ];
    });
    const merged = await run(f.home, ['merge', 'https://github.com/acme/shop/pull/7'], host.gh);
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stdout).toContain(
      `merged https://github.com/acme/shop/pull/7 at ${A.slice(0, 12)} (squash)`,
    );
    expect(host.read().repos['acme/shop']!.pulls!['7']!.merged).toBe(true);
    expect((await ledger.task(task))?.state).toBe('done');
    expect((await ledger.history({ type: MERGE_EVENTS.merged })).at(-1)?.body).toMatchObject({
      task,
      route: 'host',
      commit: A,
    });
    // `merge rules` reads them again.
    const rules = await run(f.home, ['merge', 'rules', 'shop'], host.gh);
    expect(rules.stdout).toContain('required checks: ci');
  });

  it('hands you a merge that needs a review your own account can’t give', async () => {
    const { repo } = githubRepo();
    const f = await setUp(repo);
    const host = fakeHost({
      user: 'me',
      repos: {
        'acme/shop': {
          pulls: { '7': pull(7, 'feature/a', A, { user: { login: 'me' } }) },
          rules: {
            main: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
          },
        },
      },
    });
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, PR7, host);
    const handed = await run(f.home, ['merge', task.slice(-8)], host.gh);
    // Nothing was merged, so the command fails (P92).
    expect(handed.code, handed.stderr).toBe(1);
    expect(handed.stdout).toMatch(/handed to you as request/);
    const requests = (await ledger.inbox('you')).filter(
      (item) => item.kind === 'request' && item.task === task,
    );
    expect(requests).toHaveLength(1);
    expect(host.read().repos['acme/shop']!.pulls!['7']!.merged).toBe(false);
  });
});

/** A local-only project (no remote) with a branch `feat` holding one commit; that commit. */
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

describe('merging locally (FR-06.04, ADR-0014 §2)', () => {
  it('moves main to a merge of the handed-in commit, your other branch and edits untouched', async () => {
    const { repo, old, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    // Your checkout is on another branch, with an unsaved edit.
    g(repo, 'checkout', '--quiet', '-b', 'mine');
    writeFileSync(path.join(repo, 'README.md'), 'my edit\n');
    const merged = await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    expect(merged.code, merged.stderr).toBe(0);
    const head = g(repo, 'rev-parse', 'main');
    expect(g(repo, 'rev-list', '--parents', '-n', '1', 'main').split(' ')).toEqual([
      head,
      old,
      commit,
    ]);
    expect(g(repo, 'diff', '--name-only', old, head)).toBe('feature.txt');
    expect(g(repo, 'branch', '--show-current')).toBe('mine');
    expect(readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('my edit\n');
    expect(readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('old\n');
    // The temporary worktree is gone.
    expect(g(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(existsSync(path.join(f.home, 'work', 'shop', '_merge'))).toBe(true);
    expect((await ledger.history({ type: MERGE_EVENTS.merged })).at(-1)?.body).toMatchObject({
      route: 'local',
      commit,
      merged_as: head,
    });
  });

  it('fast-forwards your checkout on main around your edits, or hands it to you when they’re in the way', async () => {
    const { repo, old, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    // An unsaved edit in the file the merge changes: handed to you, nothing moved.
    writeFileSync(path.join(repo, 'feature.txt'), 'my unsaved edit\n');
    const handed = await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    expect(handed.code, handed.stderr).toBe(1);
    expect(handed.stdout).toMatch(/handed to you as request .*unsaved edits in feature\.txt/);
    expect(readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('my unsaved edit\n');
    expect(g(repo, 'rev-parse', 'main')).toBe(old);
    expect(
      (await ledger.inbox('you')).some((item) => item.kind === 'request' && item.task === task),
    ).toBe(true);
    // An edit elsewhere only: a fast-forward in your checkout, your edit kept.
    g(repo, 'checkout', '--quiet', '--', 'feature.txt');
    writeFileSync(path.join(repo, 'README.md'), 'my edit\n');
    const merged = await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    expect(merged.code, merged.stderr).toBe(0);
    expect(g(repo, 'rev-parse', 'HEAD')).not.toBe(old);
    // Written as your checkout's own line-ending setting says (e.g. CRLF with core.autocrlf).
    expect(readFileSync(path.join(repo, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'new\n',
    );
    expect(readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('my edit\n');
  });

  it('moves main and no other branch when you switch branches while it is made', async () => {
    const { repo, old, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    const merge = async (...more: string[]): Promise<string> => {
      const done = await run(f.home, ['merge', task.slice(-8), ...more], fakeHost().gh);
      expect(done.code, done.stderr).toBe(0);
      return g(repo, 'rev-parse', 'main');
    };
    // From main to another one: that one stays where it was.
    meanwhile.does = () => void g(repo, 'checkout', '--quiet', '-b', 'mine');
    const merged = await merge();
    expect(merged).not.toBe(old);
    expect(g(repo, 'rev-parse', 'mine')).toBe(old);
    // From another one to main: your checkout goes with it.
    meanwhile.does = () => void g(repo, 'checkout', '--quiet', 'main');
    expect(await merge('--undo')).not.toBe(merged);
    // Written as your checkout's own line-ending setting says, which `g` turns off: not an edit.
    expect(g(repo, '-c', 'core.autocrlf=true', 'status', '--porcelain')).toBe('');
    expect(readFileSync(path.join(repo, 'feature.txt'), 'utf8').trim()).toBe('old');
  });

  it('knows a checkout by its folder on the disk, not by how its path is written', () => {
    const dir = tempDir();
    const [one, other, link] = ['one', 'other', 'link'].map((name) => path.join(dir, name)) as [
      string,
      string,
      string,
    ];
    mkdirSync(one);
    mkdirSync(other);
    symlinkSync(one, link, 'junction');
    expect(sameCheckout(one, link)).toBe(true);
    expect(sameCheckout(one, path.relative(process.cwd(), one))).toBe(true);
    expect(sameCheckout(one, other)).toBe(false);
    expect(sameCheckout(one, one.toUpperCase())).toBe(caseless());
    // Neither is there: their names.
    expect(sameCheckout(path.join(dir, 'gone'), path.join(dir, 'x', '..', 'gone'))).toBe(true);
  });

  it.skipIf(caseless())('tells a checkout from one whose path differs only in case', async () => {
    const { repo, old, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    // The project's folder is on another branch, with edits; the main branch is in its near namesake.
    const other = path.join(path.dirname(repo), path.basename(repo).toUpperCase());
    expect(other).not.toBe(repo);
    g(repo, 'checkout', '--quiet', '-b', 'mine');
    g(repo, 'worktree', 'add', '--quiet', other, 'main');
    writeFileSync(path.join(repo, 'feature.txt'), 'my unsaved edit\n');
    const handed = await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    // Nothing was merged, so the command fails (P92).
    expect(handed.code, handed.stderr).toBe(1);
    expect(handed.stdout).toContain(`main is checked out in ${other}`);
    expect(g(repo, 'rev-parse', 'main')).toBe(old);
  });

  it('leaves main where you put it back while the merge is made', async () => {
    const { repo, old, commit } = localRepo();
    writeFileSync(path.join(repo, 'other.txt'), 'other\n');
    g(repo, 'add', '--all');
    g(repo, 'commit', '--quiet', '-m', 'other');
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    meanwhile.does = () => void g(repo, 'reset', '--quiet', '--hard', old);
    await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    expect(g(repo, 'rev-parse', 'main')).toBe(old);
    expect(g(repo, 'status', '--porcelain')).toBe('');
  });

  it('merges nothing on a conflict, and tells the assigner', async () => {
    const { repo, old, commit } = localRepo();
    // main changes the same line meanwhile.
    writeFileSync(path.join(repo, 'feature.txt'), 'other\n');
    g(repo, 'commit', '--quiet', '-am', 'other');
    const mainHead = g(repo, 'rev-parse', 'main');
    expect(mainHead).not.toBe(old);
    g(repo, 'checkout', '--quiet', '--detach');
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    const result = await run(f.home, ['merge', task.slice(-8)], fakeHost().gh);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toContain('conflicts with main');
    expect(g(repo, 'rev-parse', 'main')).toBe(mainHead);
    expect(g(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(await ledger.history({ type: MERGE_EVENTS.conflict })).toHaveLength(1);
    const notices = (await ledger.inbox('you')).filter(
      (item) => item.task === task && item.kind === 'notice',
    );
    expect(notices.length).toBeGreaterThanOrEqual(1);
  });
});

describe('who may merge, and stop --all (FR-06.13, FR-11.27)', () => {
  it("refuses a run whose agent hasn't pull-requests, and serves one that has", async () => {
    const { repo, commit } = localRepo();
    const f = await setUp(repo);
    const ledger = await opened(f.home);
    const task = await handIn(f.home, f.goal, ledger, `commit feat ${commit}`);
    const host = fakeHost();
    const deps = {
      ledger,
      home: f.home,
      git: gitEnv(f.home),
      gh: host.gh,
      loader: new PartsLoader({ home: f.home }),
    };
    const server = await PipeServer.start({
      ledger,
      merge: (identity, call) =>
        serveMerge(deps, identity, {
          target: call.target,
          ...(call.commit === undefined ? {} : { commit: call.commit }),
        }),
    });
    cleanups.push(() => server.stop());
    const ana = await liveRun(f.home, 'person:ana', { kind: 'wake' });
    server.open(ana.token, ana.identity);
    const refused = await run(f.home, ['merge', task.slice(-8)], host.gh, {
      ...ana.env,
      [PIPE_ENV]: server.address,
    });
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("person:ana hasn't the pull-requests ability");
    expect((await ledger.history({ type: MERGE_EVENTS.refused })).at(-1)?.body).toMatchObject({
      by: 'person:ana',
    });
    const bo = await liveRun(f.home, 'person:bo', { kind: 'wake' });
    server.open(bo.token, bo.identity);
    const merged = await run(f.home, ['merge', task.slice(-8)], host.gh, {
      ...bo.env,
      [PIPE_ENV]: server.address,
    });
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stdout).toContain(`merged ${commit.slice(0, 12)} into main`);
    expect((await ledger.history({ type: MERGE_EVENTS.merged })).at(-1)?.body).toMatchObject({
      by: 'person:bo',
    });
    // `--json` through the pipe has the fields of a local merge (P19 point 9).
    const again = await run(f.home, ['merge', task.slice(-8), '--json'], host.gh, {
      ...bo.env,
      [PIPE_ENV]: server.address,
    });
    const fields = JSON.parse(again.stdout) as Record<string, unknown>;
    expect(fields).toHaveProperty('task');
    expect(fields).toHaveProperty('merged');
    expect(fields).toHaveProperty('status');
  });

  it('lets a merge started before stop --all finish, and starts none after it', async () => {
    const { repo } = githubRepo();
    const f = await setUp(repo);
    const host = fakeHost({
      repos: { 'acme/shop': { pulls: { '7': pull(7, 'a', A), '8': pull(8, 'b', B) } } },
    });
    const ledger = await opened(f.home);
    const first = await handIn(f.home, f.goal, ledger, PR7, host);
    const second = await handIn(
      f.home,
      f.goal,
      ledger,
      'pr https://github.com/acme/shop/pull/8',
      host,
    );
    host.change((state) => {
      state.delayMs = 700;
    });
    const deps = {
      ledger: ledger.as(coreCaller()),
      home: f.home,
      git: gitEnv(f.home),
      gh: host.gh,
    };
    const merging = mergeTask(deps, { by: 'you', target: first });
    // `stop --all` once the merge holds its lease, i.e. has started.
    const until = Date.now() + 30_000;
    while (!(await ledger.lease(mergeLease('shop'))) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await ok(f.home, ['stop', '--all']);
    expect(await ledger.lease(mergeLease('shop'))).toBeDefined();
    const done = await merging;
    expect(done.status, done.text).toBe('merged');
    expect(host.read().repos['acme/shop']!.pulls!['7']!.merged).toBe(true);
    const after = await mergeTask(deps, { by: 'you', target: second });
    expect(after).toMatchObject({ status: 'refused' });
    expect(after.text).toContain('stop --all');
    expect(host.read().repos['acme/shop']!.pulls!['8']!.merged).toBe(false);
  });
});
