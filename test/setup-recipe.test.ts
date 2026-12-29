// P08 phase 6: dependency stores, the setup recipe and build servers (FR-06.06, FR-06.07, FR-06.09,
// FR-06.10, FR-07.09, FR-07.10; ADR-0013 §5–7, ADR-0012 §5; P08 point 0.9): the recipe read only
// from the project's folder in yours; the brief's `Setup` part; shared stores in the run's
// environment, so a second worktree's install links from the store; a tool's folder shared per
// lockfile; copied local files only for agents granted them, their values hidden; `[servers] env`
// in the run's environment and `[servers] stop` run as it ends. Every repository is a scratch one.
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialValues } from '../src/credentials/values.js';
import { checkStores } from '../src/doctor/stores.js';
import { ModHost } from '../src/host/client.js';
import { WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { prepareDeps, settleDeps } from '../src/worktrees/deps.js';
import { readRecipe } from '../src/worktrees/recipe.js';
import { addFakeTool } from './fake-adapter.js';
import { FakeStore } from './fake-store.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { git as g, scratchRepo } from './repo-helpers.js';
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
  sessions: string;
  repo: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
}

/** A folder with the fake tool, project `shop` with `recipe`, and ana and bo with `worktrees`. */
async function fleet(recipe: string, files: Record<string, string> = {}): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const { repo } = scratchRepo(files);
  await ok(home, ['project', 'add', 'shop', repo]);
  writeFileSync(path.join(home, 'team', 'projects', 'shop', 'setup.toml'), recipe);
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
    credentials: new CredentialValues(new FakeStore(), ledger, home, {}),
  };
  return { home, sessions, repo, goal, deps, ledger };
}

function give(f: Fleet, text: string, extra: string[] = [], to = 'ana'): Promise<string> {
  // A task works in the project folder unless it picks a worktree (P36); these tests are about worktrees.
  if (!extra.includes('--worktree')) extra = ['--worktree', 'fresh', ...extra];
  return assign(f.home, [to, '--goal', f.goal, '--task', text, '--done-when', 'done', ...extra]);
}

async function run(f: Fleet, id: string): Promise<StartOutcome> {
  const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
  expect(result.outcome?.reason, result.refused).toBe('report');
  return result;
}

function seen(f: Fleet, outcome: StartOutcome): Record<string, string> {
  const file = path.join(path.dirname(f.sessions), 'fake-env', `${outcome.outcome!.session}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

/** The task's worktree folder. */
async function worktreeOf(f: Fleet, task: string): Promise<string> {
  return path.join(f.home, (await f.ledger.worktreeOf(task))!.path);
}

/** Bytes under `dir` in files no other path shares (a hard link to a store counts nothing). */
function ownBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const stat = statSync(path.join(entry.parentPath, entry.name));
    if (stat.nlink === 1) total += stat.size;
  }
  return total;
}

/** True while process `pid` runs. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const deps = (home: string): string => path.join(home, 'work', 'shop', '_deps');

describe('shared dependency stores (FR-06.06)', () => {
  it("gives each run the store's variable, so a second worktree adds little disk (measured)", async () => {
    const f = await fleet('[[deps]]\ntool = "pnpm"\n');
    const first = await run(
      f,
      await give(f, 'one fake:install=npm_config_store_dir fake:status=failed'),
    );
    const second = await run(
      f,
      await give(f, 'two fake:install=npm_config_store_dir fake:status=failed'),
    );
    const store = path.join(deps(f.home), 'pnpm');
    expect(seen(f, first).npm_config_store_dir).toBe(store);
    expect(seen(f, second).npm_config_store_dir).toBe(store);
    // The package is in the store once; each worktree's copy is a link to it.
    const tasks = await f.ledger.tasks({ goal: f.goal });
    const [a, b] = await Promise.all(tasks.map((task) => worktreeOf(f, task.id)));
    expect(statSync(path.join(store, 'pkg', 'data.bin')).nlink).toBe(3);
    expect(ownBytes(path.join(a!, 'node_modules'))).toBe(0);
    expect(ownBytes(path.join(b!, 'node_modules'))).toBe(0);
    // The prompt says where the store is.
    expect(
      readFileSync(
        path.join(path.dirname(f.sessions), 'fake-inputs', `${second.outcome!.session}.jsonl`),
        'utf8',
      ),
    ).toContain("pnpm's shared store is");
  }, 90_000);

  it("links a tool's folder from one shared copy per lockfile, and makes a new one when it changes (FR-06.07)", async () => {
    const f = await fleet(
      '[[deps]]\ntool = "bundler"\nfolder = "vendor"\nlockfile = "Gemfile.lock"\n',
      {
        'Gemfile.lock': 'rake 13\n',
      },
    );
    const one = await give(f, 'one fake:mkdir=vendor fake:status=failed');
    await run(f, one);
    const shared = readdirSync(deps(f.home)).filter((name) => name.startsWith('bundler-'));
    expect(shared).toHaveLength(1);
    const copy = path.join(deps(f.home), shared[0]!);
    expect(readFileSync(path.join(copy, 'x.txt'), 'utf8')).toMatch(/^made by /);
    expect(lstatSync(path.join(await worktreeOf(f, one), 'vendor')).isSymbolicLink()).toBe(true);
    // The next worktree finds it linked before its run, and makes no copy of its own.
    const two = await give(f, 'two fake:mkdir=vendor fake:status=failed');
    await run(f, two);
    const linked = path.join(await worktreeOf(f, two), 'vendor');
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(linked, 'x.txt'), 'utf8')).toBe(
      readFileSync(path.join(copy, 'x.txt'), 'utf8'),
    );
    // A changed lockfile on the main branch: the next worktree makes a new shared copy.
    writeFileSync(path.join(f.repo, 'Gemfile.lock'), 'rake 14\n');
    g(f.repo, 'commit', '--quiet', '-am', 'rake 14');
    g(f.repo, 'push', '--quiet');
    await run(f, await give(f, 'three fake:mkdir=vendor fake:status=failed'));
    expect(readdirSync(deps(f.home)).filter((name) => name.startsWith('bundler-'))).toHaveLength(2);
    // A worktree removed with its task leaves the shared copy whole.
    const done = await give(f, 'four');
    await run(f, done);
    expect((await f.ledger.task(done))?.state).toBe('done');
    expect(existsSync(path.join(copy, 'x.txt'))).toBe(true);
  }, 60_000);
});

describe('a shared folder after the run (FR-06.07)', () => {
  it('goes under the lockfile the run left, and not after a run that was cut off', () => {
    const home = tempDir();
    const worktree = tempDir();
    const lockfile = path.join(worktree, 'Gemfile.lock');
    const input = {
      home,
      project: 'shop',
      repo: worktree,
      worktree,
      recipe: { deps: [{ tool: 'bundler', folder: 'vendor', lockfile: 'Gemfile.lock' }] },
      table: new Map(),
      given: [],
      sources: new Map(),
    };
    writeFileSync(lockfile, 'rake 13\n');
    const prepared = prepareDeps(input);
    mkdirSync(path.join(worktree, 'vendor'));
    writeFileSync(lockfile, 'rake 14\n');
    expect(settleDeps(prepared, false)).toEqual([]);
    expect(existsSync(deps(home))).toBe(false);
    expect(settleDeps(prepared, true)).toEqual([]);
    const hash = createHash('sha256').update('rake 14\n').digest('hex').slice(0, 12);
    expect(readdirSync(deps(home))).toEqual([`bundler-${hash}`]);
  });
});

describe('copied local files (FR-07.09, ADR-0012 §5)', () => {
  it('are copied in only for a person granted them, and their values are hidden', async () => {
    const f = await fleet('[[copy]]\ncredential = "dotenv"\nto = ".env"\n', {
      '.gitignore': '.env\n',
    });
    writeFileSync(path.join(f.repo, '.env'), 'API_KEY="file-secret-7f3a9c2e"\nDEBUG=1\n');
    writeFileSync(
      path.join(f.home, 'credentials.toml'),
      '[dotenv]\nkind = "file"\nsource = ".env"\n',
    );
    await ok(f.home, ['grant', 'ana', 'credential', 'dotenv']);
    const granted = await give(f, 'read it fake:cat=.env fake:status=failed');
    await run(f, granted);
    const anaTree = await worktreeOf(f, granted);
    expect(readFileSync(path.join(anaTree, '.env'), 'utf8')).toContain('file-secret-7f3a9c2e');
    // Its value is hidden in what's stored: the run's logs hold the name, not the value.
    const logs = path.join(f.home, 'ledger', 'logs');
    const logged = readdirSync(logs, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
      .join('\n');
    expect(logged).toContain('[redacted:dotenv]');
    expect(logged).not.toContain('file-secret-7f3a9c2e');
    // bo isn't granted it: no copy in its worktree, nor in one handed over from ana's task.
    const other = await give(f, 'no file fake:status=failed', [], 'bo');
    await run(f, other);
    expect(existsSync(path.join(await worktreeOf(f, other), '.env'))).toBe(false);
    const handed = await give(
      f,
      'take over fake:status=failed',
      ['--worktree', `on:${granted}`],
      'bo',
    );
    await run(f, handed);
    expect(existsSync(path.join(anaTree, '.env'))).toBe(false);
  });
});

describe('background build servers (FR-06.10, ADR-0013 §7)', () => {
  it('are turned off in the run’s environment, and one left running is stopped as the run ends', async () => {
    const stopper = path.join(REPO_DIR, 'test', 'fixtures', 'stop-server.mjs');
    const f = await fleet('');
    const pidFile = path.join(path.dirname(f.sessions), 'server.pid');
    writeFileSync(
      path.join(f.home, 'team', 'projects', 'shop', 'setup.toml'),
      `[servers]\nenv = { GRADLE_OPTS = "-Dorg.gradle.daemon=false" }\nstop = [${JSON.stringify(process.execPath)}, ${JSON.stringify(stopper)}, ${JSON.stringify(pidFile)}]\n`,
    );
    const result = await run(f, await give(f, 'build fake:server fake:status=failed'));
    expect(seen(f, result).GRADLE_OPTS).toBe('-Dorg.gradle.daemon=false');
    const left = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined;
    if (left !== undefined && running(left)) process.kill(left);
    const pid = Number(readFileSync(`${pidFile}.stopped`, 'utf8'));
    expect(running(pid)).toBe(false);
    const ended = (await f.ledger.history({ type: WORK_EVENTS.runEnded })).at(-1)!.body as {
      servers_stop?: { exit: number };
    };
    expect(ended.servers_stop?.exit).toBe(0);
  });
});

describe('the setup recipe (FR-06.09, ADR-0013 §6)', () => {
  it("is named in the brief's Setup part, and one that doesn't parse is said so and left out", async () => {
    const f = await fleet('setup = ["pnpm", "install", "--frozen-lockfile"]\n');
    const id = await give(f, 'go');
    expect((await f.ledger.brief(id))?.text).toContain(
      '## Setup\n\nRun `pnpm install --frozen-lockfile` in your worktree before anything else',
    );
    writeFileSync(path.join(f.home, 'team', 'projects', 'shop', 'setup.toml'), 'setup = 3\n');
    expect(await readRecipe(f.home, 'shop')).toMatchObject({
      problem: expect.stringContaining('setup.toml'),
    });
    const broken = await give(f, 'go fake:status=failed');
    expect((await f.ledger.brief(broken))?.text).toMatch(
      /## Setup\n\nThe project's setup recipe \(team\/projects\/shop\/setup.toml\) doesn't parse/,
    );
    const result = await run(f, broken);
    expect(result.outcome?.reason).toBe('report');
  });

  it('is read only from your colony: a recipe in the worktree is ignored', async () => {
    const f = await fleet('', { 'setup.toml': '[servers]\nenv = { FROM_THE_REPO = "1" }\n' });
    const result = await run(f, await give(f, 'go fake:status=failed'));
    expect(
      existsSync(
        path.join(
          await worktreeOf(f, (await f.ledger.tasks({ goal: f.goal }))[0]!.id),
          'setup.toml',
        ),
      ),
    ).toBe(true);
    expect(seen(f, result).FROM_THE_REPO).toBeUndefined();
  });
});

describe("doctor's stores check (FR-06.06)", () => {
  it('warns about a store on another drive from work/', async () => {
    const home = await folder();
    const store = path.join(home, 'work', 'shop', '_deps', 'pnpm');
    mkdirSync(store, { recursive: true });
    const findings = checkStores(home, (dir) => (dir === path.join(home, 'work') ? 1 : 2));
    expect(findings).toEqual([
      expect.objectContaining({
        check: 'stores',
        level: 'warning',
        message: expect.stringContaining('another drive'),
      }),
    ]);
    expect(checkStores(home, () => 1)).toEqual([]);
  });
});
