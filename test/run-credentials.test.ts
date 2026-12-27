// P08 phase 4: credentials in runs (FR-07.05–FR-07.08, FR-07.10–FR-07.12, FR-12.13; ADR-0012 §4,
// §6, §7; P08 point 0.7): a run's environment holds exactly the credentials its agent holds, in
// scope and allowed for the lane's vendor, a bare lane's the names its assignment lists; a held
// credential with no value refuses the start; each use is recorded by name on `run.started`; every
// known value is hidden in logs, rows, reports and file-history versions; a revoke leaves the next
// run without it. Every value comes from a fake store: no test reads your real credentials.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { CredentialValues } from '../src/credentials/values.js';
import { dispatch } from '../src/daemon/dispatch.js';
import { ModHost } from '../src/host/client.js';
import { FILE_CHANGED, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { projectFolderName } from '../src/parts/adapters/claude-code/index.js';
import { PipeServer } from '../src/pipe/server.js';
import { buildRunEnvironment } from '../src/runs/env.js';
import { startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { FakeStore } from './fake-store.js';
import { addGoal, assign, core, fleet as people, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { folder, projectFolder } from './work-helpers.js';

const TOKEN = 'tok-DEPLOY-7f3a9c2e51';
const OTHER = 'tok-OTHER-0b1c2d3e4f';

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
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
  store: FakeStore;
}

/**
 * A folder with the fake tool, ana and bo on `fake/env`, a goal, and a serving harness whose
 * credential values come from a fake store holding `deploy-token` and `other-token`.
 */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  for (const name of ['ana', 'bo']) {
    await ok(home, ['create', 'person', name, '--lane', 'fake/env']);
  }
  const goal = await addGoal(home, ['ship it']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const store = FakeStore.holding({ 'deploy-token': TOKEN, 'other-token': OTHER });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
    credentials: new CredentialValues(store, ledger, home, {}),
  };
  return { home, sessions, goal, deps, ledger, store };
}

/** Gives `to` a task of `goal` on `lane`; its id. */
function give(f: Fleet, to: string, lane: string, text: string, goal = f.goal): Promise<string> {
  return assign(f.home, [
    to,
    '--goal',
    goal,
    '--lane',
    lane,
    '--task',
    text,
    '--done-when',
    'done',
  ]);
}

async function run(f: Fleet, id: string): Promise<StartOutcome> {
  return startTask(f.deps, { task: (await f.ledger.task(id))! });
}

/** The environment the fake tool had in `outcome`'s run. */
function envOf(f: Fleet, outcome: StartOutcome): Record<string, string> {
  const file = path.join(
    path.dirname(f.sessions),
    'fake-env',
    `${outcome.outcome!.session ?? 'none'}.json`,
  );
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

/** Every file under `dir`, but `except`. */
function filesUnder(dir: string, except: readonly string[] = []): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !except.includes(file));
}

/** The files under `dir` holding `value`, as UTF-8 or UTF-16LE. */
function holding(dir: string, value: string, except: readonly string[] = []): string[] {
  return filesUnder(dir, except).filter((file) => {
    const bytes = readFileSync(file);
    return (
      bytes.includes(Buffer.from(value, 'utf8')) || bytes.includes(Buffer.from(value, 'utf16le'))
    );
  });
}

describe("a run's credentials (FR-07.05, FR-07.06, FR-07.11)", () => {
  it('gives a held credential under its variable, and none to a person not granted it', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    writeFileSync(path.join(f.home, 'credentials.toml'), '[deploy-token]\nenv = "DEPLOY_TOKEN"\n');
    const anaRun = await run(f, await give(f, 'ana', 'fake/env', 'go'));
    expect(anaRun.outcome?.reason, anaRun.refused).toBe('report');
    const anaEnv = envOf(f, anaRun);
    expect(anaEnv.DEPLOY_TOKEN).toBe(TOKEN);
    expect(Object.values(anaEnv)).not.toContain(OTHER);
    const boRun = await run(f, await give(f, 'bo', 'fake/env', 'go'));
    expect(boRun.outcome?.reason).toBe('report');
    expect(Object.values(envOf(f, boRun))).not.toContain(TOKEN);
    // The use, by name, on the run's start row (ADR-0012 §7).
    expect(anaRun.run.credentials).toEqual(['deploy-token']);
    expect(boRun.run.credentials).toEqual([]);
    const started = (await f.ledger.history({ type: WORK_EVENTS.runStarted })).map(
      (row) => (row.body as { credentials?: string[] }).credentials ?? [],
    );
    expect(started).toEqual([['deploy-token'], []]);
    // `status <person>` and the goal show the names used.
    const status = await ok(f.home, ['status', 'ana']);
    expect(status).toMatch(
      new RegExp(`used credential deploy-token: last by run ${anaRun.run.id.slice(-8)}`),
    );
    expect(await ok(f.home, ['status', 'bo'])).not.toContain('used credential');
    expect(await ok(f.home, ['status', f.goal])).toContain('report [deploy-token]');
  });

  it("gives an identity on the remote host as a credential under the host tool's variable (FR-06.16)", async () => {
    // The coding pack's host identity (B7): `credential set host-coder --env GH_TOKEN`, then a grant.
    const f = await fleet();
    writeFileSync(path.join(f.home, 'credentials.toml'), '[other-token]\nenv = "GH_TOKEN"\n');
    await ok(f.home, ['grant', 'ana', 'credential', 'other-token']);
    const anaRun = await run(f, await give(f, 'ana', 'fake/env', 'open the pull request'));
    expect(anaRun.outcome?.reason, anaRun.refused).toBe('report');
    expect(envOf(f, anaRun).GH_TOKEN).toBe(OTHER);
    const boRun = await run(f, await give(f, 'bo', 'fake/env', 'open the pull request'));
    expect(envOf(f, boRun).GH_TOKEN).not.toBe(OTHER);
  });

  it('refuses the start of a run holding a credential with no value, saying how to set it', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'missing-token']);
    const id = await give(f, 'ana', 'fake/env', 'go');
    const result = await run(f, id);
    expect(result.run.endReason).toBe('refused');
    expect(result.refused).toBe(
      'ana holds missing-token, which has no value: run `antctl credential set missing-token`',
    );
    expect((await f.ledger.task(id))?.state).toBe('awaiting-assigner');
  });

  it("keeps a credential to its scope's projects and from a vendor its project leaves out (FR-07.07)", async () => {
    const f = await fleet();
    for (const project of ['shop', 'tools', 'web'])
      await ok(f.home, ['project', 'add', project, projectFolder(f.home, project)]);
    // shop's tasks may go only to anthropic's lanes; the fake lanes are fakeco's.
    await ok(f.home, ['limit', 'set', 'shop', 'allowed_vendors', 'anthropic']);
    writeFileSync(
      path.join(f.home, 'credentials.toml'),
      '[deploy-token]\nprojects = ["shop", "tools"]\n\n[other-token]\nprojects = ["web"]\n',
    );
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    await ok(f.home, ['grant', 'ana', 'credential', 'other-token']);
    const inTools = await addGoal(f.home, ['tools work', '--project', 'tools']);
    const inWeb = await addGoal(f.home, ['web work', '--project', 'web']);
    // deploy-token is shop's too, so a run on fakeco's lane doesn't get it even in tools.
    const tools = await run(f, await give(f, 'ana', 'fake/env', 'go', inTools));
    expect(tools.outcome?.reason, tools.refused).toBe('report');
    expect(Object.values(envOf(f, tools))).not.toContain(TOKEN);
    expect(Object.values(envOf(f, tools))).not.toContain(OTHER);
    const web = await run(f, await give(f, 'ana', 'fake/env', 'go', inWeb));
    expect(envOf(f, web)['other-token']).toBe(OTHER);
    expect(Object.values(envOf(f, web))).not.toContain(TOKEN);
    // Outside any project, neither scoped credential goes.
    const none = await run(f, await give(f, 'ana', 'fake/env', 'go'));
    expect(none.run.credentials).toEqual([]);
  });

  it('gives a bare lane only the names its assignment lists (FR-07.08)', async () => {
    const f = await fleet();
    const id = await assign(f.home, [
      '--bare',
      '--lane',
      'fake/env',
      '--goal',
      f.goal,
      '--task',
      'go',
      '--done-when',
      'done',
      '--credential',
      'deploy-token',
    ]);
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const env = envOf(f, result);
    expect(env['deploy-token']).toBe(TOKEN);
    expect(Object.values(env)).not.toContain(OTHER);
    expect(result.run.credentials).toEqual(['deploy-token']);
  });

  it('builds the next run without a credential taken back (FR-07.12)', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    const first = await run(f, await give(f, 'ana', 'fake/env', 'go'));
    expect(envOf(f, first)['deploy-token']).toBe(TOKEN);
    await ok(f.home, ['revoke', 'ana', 'credential', 'deploy-token']);
    const next = await run(f, await give(f, 'ana', 'fake/env', 'again'));
    expect(next.outcome?.reason, next.refused).toBe('report');
    expect(Object.values(envOf(f, next))).not.toContain(TOKEN);
    expect(next.run.credentials).toEqual([]);
  });
});

describe('every known value is hidden (FR-07.10, FR-12.13, ADR-0012 §6)', () => {
  it('in the report, the logs and the file-history version of a file the run wrote', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    // A value the run wasn't given is hidden too: every known one is.
    await ok(f.home, ['grant', 'bo', 'credential', 'other-token']);
    const id = await give(f, 'ana', 'fake/leak', 'echo it fake:leak=deploy-token');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const report = await f.ledger.report(result.run.id);
    expect(report?.summary).toBe('the value is [redacted:deploy-token]');
    const leak = path.join(f.home, 'team', 'knowledge', 'leak.md');
    // The file itself still has it: only what the harness stores is hidden.
    expect(readFileSync(leak, 'utf8')).toContain(TOKEN);
    const version = (await f.ledger.history({ type: FILE_CHANGED }))
      .map((row) => row.body as { path?: string; content?: string })
      .find((body) => body.path === 'team/knowledge/leak.md');
    expect(await f.ledger.getBlob(version!.content!)).toBe('the value: [redacted:deploy-token]\n');
    // Nothing in the folder holds it but the file the run wrote: the ledger, its logs, the rows.
    expect(holding(f.home, TOKEN, [leak])).toEqual([]);
    const logs = path.join(f.home, 'ledger', 'logs');
    expect(
      filesUnder(logs).some((file) =>
        readFileSync(file, 'utf8').includes('[redacted:deploy-token]'),
      ),
    ).toBe(true);
  });

  it('in what a command of yours writes with no daemon, and in what a run’s command writes', async () => {
    const home = await people(['ana']);
    await ok(home, ['grant', 'ana', 'credential', 'deploy-token']);
    const store = FakeStore.holding({ 'deploy-token': TOKEN });
    let stderr = '';
    const io = (env: NodeJS.ProcessEnv): Io => ({
      stdout: () => undefined,
      stderr: (text) => void (stderr += text),
      env,
      cwd: home,
      homedir: tempDir(),
      credentialStore: () => Promise.resolve(store),
    });
    // Yours: the CLI reads the known values from the store itself before it writes.
    expect(await main(['goal', 'add', `deploy with ${TOKEN}`, '--colony', home], io({}))).toBe(0);
    expect(store.reads).toHaveLength(1);
    const ledger = await core(home);
    try {
      const goals = await ledger.goals();
      expect(goals.map((goal) => goal.text)).toEqual(['deploy with [redacted:deploy-token]']);
      // A run's: the values of the known credentials its environment holds, with no store call.
      const goal = goals[0]!.id;
      const task = await assign(home, ['ana', '--goal', goal, '--task', 'go', '--done-when', 'x']);
      const live = await liveRun(home, 'person:ana', { task });
      const code = await main(
        ['message', 'you', `here: ${TOKEN}`, '--colony', home],
        io({ ...live.env, 'deploy-token': TOKEN }),
      );
      expect(code, stderr).toBe(0);
      expect(store.reads).toHaveLength(1);
      const messages = await ledger.history({ type: 'message.sent' });
      expect(JSON.stringify(messages.at(-1)?.body)).toContain('[redacted:deploy-token]');
      expect(holding(home, TOKEN)).toEqual([]);
    } finally {
      await ledger.close();
    }
  });
});

describe('a stored password never goes to a model', () => {
  /** What the fake tool was given in `outcome`'s run. */
  function inputOf(f: Fleet, outcome: StartOutcome): string {
    const session = outcome.outcome!.session!;
    return readFileSync(
      path.join(path.dirname(f.sessions), 'fake-inputs', `${session}.jsonl`),
      'utf8',
    );
  }

  it('is hidden in a job’s text, and the job goes on', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    // bo doesn't hold it: any stored password is hidden, whoever the job is for.
    const result = await run(f, await give(f, 'bo', 'fake/env', `deploy with ${TOKEN}`));
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(inputOf(f, result)).toContain('deploy with [hidden: deploy-token]');
    expect(inputOf(f, result)).not.toContain(TOKEN);
  });

  it('keeps a job waiting, nothing sent, while the store can’t be read', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    const id = await give(f, 'bo', 'fake/env', `deploy with ${TOKEN}`);
    f.store.read = () => Promise.reject(new Error('the store is locked'));
    const result = await dispatch(f.deps);
    expect(result.started).toEqual([]);
    expect(result.held).toMatchObject([{ task: id }]);
    expect(result.held[0]!.why).toContain("your stored passwords can't be read");
    expect(result.held[0]!.why).toContain('the store is locked');
    expect((await f.ledger.task(id))?.state).toBe('queued');
    expect(existsSync(path.join(path.dirname(f.sessions), 'fake-inputs'))).toBe(false);
  });

  /** A command of yours in this process, reading the fleet's store. */
  async function yours(f: Fleet, argv: string[], userHome = tempDir()) {
    let stdout = '';
    let stderr = '';
    const code = await main([...argv, '--colony', f.home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: { HOME: userHome, USERPROFILE: userHome },
      cwd: f.home,
      homedir: userHome,
      credentialStore: () => Promise.resolve(f.store),
    });
    return { code, stdout, stderr };
  }

  it('is hidden in a fleet to share, printed too, and nothing is printed with a locked store', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    writeFileSync(path.join(f.home, 'persons', 'ana', 'rules.md'), `The token is ${TOKEN}.\n`);
    const shared = await yours(f, ['fleet', 'save', 'team', '--share', '-o', '-']);
    expect(shared.code, shared.stderr).toBe(0);
    expect(shared.stdout).toContain('[hidden: deploy-token]');
    expect(shared.stdout).not.toContain(TOKEN);
    expect(shared.stderr).toContain('hid 1 stored password(s)');
    f.store.read = () => Promise.reject(new Error('the store is locked'));
    const locked = await yours(f, ['fleet', 'save', 'team', '--share', '-o', '-']);
    expect(locked.code).toBe(3);
    expect(locked.stderr).toContain("couldn't be hidden and nothing was sent");
    expect(locked.stdout).toBe('');
  });

  it('is hidden in what sync shows of a past session', async () => {
    const f = await fleet();
    await ok(f.home, ['grant', 'ana', 'credential', 'deploy-token']);
    const userHome = tempDir();
    const dir = path.join(userHome, '.claude', 'projects', projectFolderName(f.home));
    mkdirSync(dir, { recursive: true });
    const line = (type: 'user' | 'assistant', content: unknown) =>
      JSON.stringify({
        type,
        sessionId: 's-token',
        cwd: f.home,
        timestamp: new Date().toISOString(),
        message: { role: type, content },
      });
    writeFileSync(
      path.join(dir, 's-token.jsonl'),
      `${line('user', `use ${TOKEN}`)}\n${line('assistant', [{ type: 'text', text: 'done' }])}\n`,
    );
    const shown = await yours(f, ['sync', '--show', 'claude-code', 's-token'], userHome);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('use [hidden: deploy-token]');
    expect(shown.stdout).not.toContain(TOKEN);
  });
});

describe('the serving process reads the values (ADR-0012 §1)', () => {
  it('in one store call, again only after a name is set or granted', async () => {
    const home = await people(['ana']);
    const ledger = await core(home);
    try {
      const store = FakeStore.holding({ 'deploy-token': TOKEN, 'other-token': OTHER });
      const values = new CredentialValues(store, ledger, home, {});
      await values.load();
      // No name known: the store isn't asked.
      expect(store.reads).toHaveLength(0);
      await ok(home, ['grant', 'ana', 'credential', 'deploy-token']);
      await values.refresh();
      expect(store.reads.map((read) => read.map((one) => one.name))).toEqual([['deploy-token']]);
      await values.refresh();
      expect(store.reads).toHaveLength(1);
      expect(ledger.hiddenValues()).toEqual([{ name: 'deploy-token', value: TOKEN }]);
      await ok(home, ['grant', 'ana', 'credential', 'other-token']);
      await values.refresh();
      expect(store.reads.at(-1)?.map((one) => one.name)).toEqual(['deploy-token', 'other-token']);
    } finally {
      await ledger.close();
    }
  });
});

describe("a run's environment and the credentials' variables (ADR-0012 §4)", () => {
  const base = {
    base: ['PATH', 'DEPLOY_TOKEN', 'LANG'],
    env: { PATH: 'C:\\bin', DEPLOY_TOKEN: 'yours', LANG: 'en' },
    token: 'ant_x',
    home: 'C:\\fleet',
    pipe: '\\\\.\\pipe\\p',
    bin: 'C:\\fleet\\runs\\t\\bin',
    platform: 'linux' as const,
  };

  it('keeps a credential variable on the base list out unless the run was given it', () => {
    const without = buildRunEnvironment({ ...base, credentialNames: ['DEPLOY_TOKEN'] });
    expect(without.DEPLOY_TOKEN).toBeUndefined();
    expect(without.LANG).toBe('en');
    const given = buildRunEnvironment({
      ...base,
      credentials: { DEPLOY_TOKEN: TOKEN },
      credentialNames: ['DEPLOY_TOKEN'],
    });
    expect(given.DEPLOY_TOKEN).toBe(TOKEN);
  });

  it("refuses an adapter's setting variable that is a credential's", () => {
    expect(() =>
      buildRunEnvironment({
        ...base,
        adapter: { DEPLOY_TOKEN: 'x' },
        credentialNames: ['DEPLOY_TOKEN'],
      }),
    ).toThrow(/the adapter tried to set DEPLOY_TOKEN, a credential's variable/);
    expect(() => buildRunEnvironment({ ...base, credentials: { [RUN_TOKEN_ENV]: 'x' } })).toThrow(
      /a credential can't be passed as/,
    );
  });

  it('says a short value is hidden only by the patterns', async () => {
    const home = await folder();
    const store = new FakeStore();
    let stderr = '';
    const code = await main(['credential', 'set', 'pin', '--colony', home], {
      stdout: () => undefined,
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
      isTerminal: true,
      readSecret: () => Promise.resolve('1234'),
      credentialStore: () => Promise.resolve(store),
    });
    expect(code).toBe(0);
    expect(stderr).toContain("a value shorter than 6 characters isn't hidden as itself");
  });
});
