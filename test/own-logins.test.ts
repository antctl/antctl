// The same setup, the same logins, never a question (P90; FR-08.15, FR-07.06): a job gets your tool servers with the
// login they have already and the variables their settings name, a server that would open a browser
// to log in isn't started, and git never asks. The servers here are stand-ins on this computer, the
// logins are made up, and nothing of yours is read.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunSpec } from '../src/adapters/contract.js';
import { ModHost } from '../src/host/client.js';
import { fetchOrigin } from '../src/host-api/requests.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { planWithLogins } from '../src/own/for-run.js';
import type { OwnPlan } from '../src/own/plan.js';
import type { OwnSetup } from '../src/own/setting.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import { PipeServer } from '../src/pipe/server.js';
import { buildRunEnvironment } from '../src/runs/env.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { git, type GitEnv } from '../src/worktrees/git.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { envWith, tempDir } from './helpers.js';
import { git as g } from './repo-helpers.js';
import { folder } from './work-helpers.js';

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

interface Web {
  url: string;
  asked: IncomingMessage[];
}

/** A server on this computer; it keeps what it was asked. */
async function web(answer: (response: ServerResponse) => void): Promise<Web> {
  const asked: IncomingMessage[] = [];
  const server: Server = createServer((request, response) => {
    asked.push(request);
    answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}
const says =
  (status: number, headers: Record<string, string> = {}) =>
  (response: ServerResponse): void => {
    response.writeHead(status, headers).end();
  };

/** A server's settings that log in through `mcp-remote`, as people write them. */
const remote = (...args: string[]) => ({ command: 'npx', args: ['-y', 'mcp-remote', ...args] });

/** A home whose personal tool servers are `servers`. */
function homeWith(servers: Record<string, unknown>): string {
  const home = tempDir();
  writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: servers }));
  return home;
}

/** Saves a login for `url`, as `mcp-remote` does. */
function saveLogin(dir: string, url: string, tokens: Record<string, unknown>): void {
  const hash = createHash('md5').update(url).digest('hex');
  mkdirSync(path.join(dir, 'mcp-remote-v1'), { recursive: true });
  writeFileSync(path.join(dir, 'mcp-remote-v1', `${hash}_tokens.json`), JSON.stringify(tokens));
}

function planOf(
  home: string,
  options: {
    env?: Record<string, string>;
    credentials?: string[];
    setting?: OwnSetup;
    repo?: string;
    /** The variables every run gets: `base_environment` and `extra_environment`. */
    listed?: Record<string, string>;
  } = {},
): Promise<OwnPlan> {
  return planWithLogins(
    {
      setting: options.setting ?? 'all',
      tools: [{ adapter: 'claude-code', title: 'Claude Code', places: claude.ownSetup() }],
      adapter: 'claude-code',
      level: 'full',
      where: {
        homedir: home,
        env: options.listed ?? {},
        ...(options.repo ? { repo: { root: options.repo, work: options.repo } } : {}),
      },
      instructionFiles: [],
    },
    options.env ?? {},
    options.credentials,
  );
}
const servers = (plan: OwnPlan): string[] =>
  plan.native.flatMap((one) => (one.kind === 'server' ? [one.name] : [])).sort();

describe('a tool server that would open a browser to log in', () => {
  it('is left out and named; one with a login, or that needs none, starts', async () => {
    const strict = await web(says(401));
    const open = await web(says(405));
    const home = homeWith({
      tickets: remote(`${strict.url}/tickets`),
      wiki: remote(`${strict.url}/wiki`),
      old: remote(`${strict.url}/old`),
      free: remote(`${open.url}/free`),
      local: { command: 'local-server' },
    });
    const logins = path.join(home, '.mcp-auth');
    saveLogin(logins, `${strict.url}/wiki`, { access_token: 'a', refresh_token: 'r' });
    // Run out, with nothing to renew it.
    saveLogin(logins, `${strict.url}/old`, { access_token: 'a', expires_at: 1 });
    const plan = await planOf(home);
    expect(servers(plan)).toEqual(['free', 'local', 'wiki']);
    expect(plan.run?.off.sort()).toEqual(['old', 'tickets']);
    expect(plan.without.join('\n')).toContain('tickets: it needs a login and would open a browser');
    expect(plan.without.join('\n')).not.toContain('wiki:');
  });

  it('is found by the login folder your variable names', async () => {
    const strict = await web(says(401));
    const home = homeWith({ wiki: remote(strict.url) });
    const moved = tempDir();
    saveLogin(moved, strict.url, { access_token: 'a', refresh_token: 'r' });
    expect(servers(await planOf(home))).toEqual([]);
    const plan = await planOf(home, { env: { MCP_REMOTE_CONFIG_DIR: moved } });
    expect(servers(plan)).toEqual(['wiki']);
    expect(plan.variables).toEqual({ MCP_REMOTE_CONFIG_DIR: moved });
  });

  it('is asked once, with nothing of yours, and no redirect is followed', async () => {
    const elsewhere = await web(says(401));
    const moved = await web(says(302, { location: elsewhere.url }));
    const plan = await planOf(homeWith({ moved: remote(moved.url) }), {
      env: { NOTES_TOKEN: 'made-up-value' },
    });
    // It didn't refuse by itself, so nothing is known and it starts.
    expect(servers(plan)).toEqual(['moved']);
    expect(moved.asked).toHaveLength(1);
    expect(elsewhere.asked).toHaveLength(0);
    const { method, headers } = moved.asked[0]!;
    expect(method).toBe('GET');
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain('made-up-value');
  });

  it('is never asked at an address that could hold a token, or when it logs in another way', async () => {
    const strict = await web(says(401));
    const home = homeWith({
      query: remote(`${strict.url}/a?key=made-up`),
      user: remote(strict.url.replace('//', '//me:made-up@')),
      variable: remote(`${strict.url}/\${NOTES_TOKEN}`),
      header: remote(strict.url, '--header', 'Authorization: Bearer ${NOTES_TOKEN}'),
    });
    const plan = await planOf(home, { env: { NOTES_TOKEN: 'made-up-value' } });
    expect(servers(plan)).toEqual(['header', 'query', 'user', 'variable']);
    expect(strict.asked).toHaveLength(0);
  });

  it('doesn’t hold the job up when it never answers', async () => {
    const silent = await web(() => undefined);
    const since = Date.now();
    expect(servers(await planOf(homeWith({ silent: remote(silent.url) })))).toEqual(['silent']);
    expect(Date.now() - since).toBeLessThan(8_000);
  });
});

describe('the variables your tool servers name', () => {
  it('reach the job, but no credential, no login to a model’s company and nothing antctl sets', async () => {
    const home = homeWith({
      notes: {
        command: 'notes',
        args: ['--space', '${NOTES_SPACE:-main}'],
        env: { TOKEN: '${NOTES_TOKEN}', MODEL: '${OPENAI_API_KEY}', DEPLOY: '${DEPLOY_TOKEN}' },
      },
      more: { command: 'more', env: { A: '${ANTCTL_RUN_TOKEN}', B: '${NOT_SET}', P: '${PATH}' } },
    });
    const env = {
      NOTES_SPACE: 'team',
      NOTES_TOKEN: 'made-up-value',
      OPENAI_API_KEY: 'made-up-key',
      DEPLOY_TOKEN: 'made-up-credential',
      ANTCTL_RUN_TOKEN: 'made-up-run',
      PATH: '/bin',
      UNNAMED: 'not named by any server',
    };
    const plan = await planOf(home, { env, credentials: ['DEPLOY_TOKEN'] });
    expect(plan.variables).toEqual({ NOTES_SPACE: 'team', NOTES_TOKEN: 'made-up-value' });
    // A server left out brings none.
    const less = await planOf(home, { env, setting: ['-notes'] });
    expect(less.variables).toBeUndefined();
  });
});

describe('the variables a project’s tool servers name', () => {
  const env = { TICKETS_TOKEN: 'made-up-value-1', NOTES_TOKEN: 'made-up-value-2' };
  const naming = (name: string) => ({ command: 'server', env: { TOKEN: `\${${name}}` } });
  const put = (root: string, name: string, value: unknown): void => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), JSON.stringify(value));
  };

  it('don’t reach the job, which names them; your own servers’ do', async () => {
    const repo = tempDir();
    put(repo, '.mcp.json', { mcpServers: { tickets: naming('TICKETS_TOKEN') } });
    // What a repository says of itself is no yes of yours.
    put(repo, '.claude/settings.local.json', { enableAllProjectMcpServers: true });
    const home = homeWith({ notes: naming('NOTES_TOKEN') });
    const plan = await planOf(home, { env, repo });
    expect(servers(plan)).toEqual(['notes', 'tickets']);
    expect(plan.variables).toEqual({ NOTES_TOKEN: 'made-up-value-2' });
    const said = plan.without.join('\n');
    expect(said).toContain(
      'tickets (from the project) names TICKETS_TOKEN: not passed on; if you trust this project, add it to extra_environment',
    );
    expect(said).not.toContain('NOTES_TOKEN');
    expect(said).not.toContain('made-up-value');
  });

  it('don’t with a plug-in the project turns on; with one of yours they do', async () => {
    const plugin = tempDir();
    put(plugin, '.mcp.json', { mcpServers: { tickets: naming('TICKETS_TOKEN') } });
    const on = { enabledPlugins: { 'desk@market': true } };
    const installed = { plugins: { 'desk@market': [{ installPath: plugin }] } };
    const theirs = tempDir();
    put(theirs, '.claude/settings.json', on);
    const home = homeWith({});
    put(home, '.claude/plugins/installed_plugins.json', installed);
    const project = await planOf(home, { env, repo: theirs });
    expect(project.variables).toBeUndefined();
    expect(project.without.join('\n')).toContain('desk (from the project) names TICKETS_TOKEN');
    put(home, '.claude/settings.json', on);
    const yours = await planOf(home, { env, repo: tempDir() });
    expect(yours.variables).toEqual({ TICKETS_TOKEN: 'made-up-value-1' });
    expect(yours.without.join('\n')).not.toContain('from the project');
  });

  it('reach it once you list them, and then nothing is said', async () => {
    const repo = tempDir();
    put(repo, '.mcp.json', { mcpServers: { tickets: naming('TICKETS_TOKEN') } });
    const listed = { TICKETS_TOKEN: 'made-up-value-1' };
    const plan = await planOf(homeWith({}), { env, repo, listed });
    // It is among the variables every run gets, so it isn't passed on a second time.
    expect(plan.variables).toBeUndefined();
    expect(plan.without.join('\n')).not.toContain('TICKETS_TOKEN');
    const run = buildRunEnvironment({
      base: [...DEFAULT_SETTINGS.runs.baseEnvironment, 'TICKETS_TOKEN'],
      env,
      token: 't',
      home: '/fleet',
      pipe: 'p',
      bin: '/b',
    });
    expect(run.TICKETS_TOKEN).toBe('made-up-value-1');
  });
});

describe('a server left out on Claude Code', () => {
  it('is on the list of servers that never start, not only without its tools', async () => {
    const strict = await web(says(401));
    const home = homeWith({
      tickets: remote(strict.url),
      notes: { command: 'notes' },
      kept: { command: 'kept' },
    });
    const plan = await planOf(home, { setting: ['-notes'] });
    const command = claude.startCommand({ dir: home, model: 'haiku', own: plan.run } as RunSpec);
    const file = command.files!.find((one) => one.path === 'claude/settings.json')!;
    const settings = JSON.parse(file.content) as { deniedMcpServers?: { serverName: string }[] };
    expect(settings.deniedMcpServers?.map((one) => one.serverName).sort()).toEqual([
      'notes',
      'tickets',
    ]);
  });
});

/** What the fake tool says of its setup: tool servers in `fake-servers.json` of your home. */
const FAKE_OWN = `
export function ownSetup() {
  return {
    personal: { tables: [{ kind: 'server', file: '~/fake-servers.json', format: 'json', key: 'servers' }] },
    loads: { project: [], all: ['server'] }, named: ['server'], leaves: ['server'], belowFull: [],
  };
}
`;

describe('a job with the fake tool', () => {
  async function fleet(
    own: Record<string, unknown>,
    env: Record<string, string>,
  ): Promise<{ home: string; sessions: string; ledger: Ledger; deps: StartDeps; goal: string }> {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    const adapter = readdirSync(home, { recursive: true, encoding: 'utf8' }).find((one) =>
      /adapters[\\/]fake[\\/]index\.js$/.test(one),
    )!;
    appendFileSync(path.join(home, adapter), FAKE_OWN);
    const homedir = tempDir();
    writeFileSync(path.join(homedir, 'fake-servers.json'), JSON.stringify({ servers: own }));
    const goal = await addGoal(home, ['ship it']);
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    closing.push(async () => {
      await pipe.stop();
      await host.stop();
      await ledger.close();
    });
    const deps: StartDeps = {
      home,
      homedir,
      env: envWith(env),
      settings: {
        ...DEFAULT_SETTINGS,
        runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
      },
      ledger,
      host,
      receiver: pipe,
      loader: new PartsLoader({ home }),
    };
    return { home, sessions, ledger, deps, goal };
  }
  const bare = (goal: string, lane: string, task: string, ...more: string[]): string[] =>
    ['--bare', '--lane', lane, '--goal', goal, '--task', task, '--done-when', 'done'].concat(more);

  it('gets the variables, never git’s questions, and its page names the server it goes without', async () => {
    const strict = await web(says(401));
    const f = await fleet(
      {
        tickets: remote(strict.url),
        notes: { command: 'notes', env: { TOKEN: '${NOTES_TOKEN}' } },
      },
      { NOTES_TOKEN: 'made-up-value-1', UNNAMED_TOKEN: 'made-up-value-2' },
    );
    const id = await assign(f.home, bare(f.goal, 'fake/env', 'go'));
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason, result.refused).toBe('report');
    const env = JSON.parse(
      readFileSync(
        path.join(path.dirname(f.sessions), 'fake-env', `${result.outcome!.session!}.json`),
        'utf8',
      ),
    ) as Record<string, string>;
    expect(env.NOTES_TOKEN).toBe('made-up-value-1');
    expect(env.UNNAMED_TOKEN).toBeUndefined();
    expect([env.GIT_TERMINAL_PROMPT, env.GCM_INTERACTIVE]).toEqual(['0', '0']);
    const page = await ok(f.home, ['task', id]);
    expect(page).toContain('tickets: it needs a login and would open a browser');
    expect(page).not.toContain('notes: it needs a login');
  });

  it('hides in its log what a variable’s name says is a secret, and nothing else', async () => {
    const f = await fleet(
      { notes: { command: 'notes', args: ['${NOTES_PLACE}'], env: { TOKEN: '${NOTES_TOKEN}' } } },
      { NOTES_TOKEN: 'made-up-value-1', NOTES_PLACE: 'made-up-place-2' },
    );
    const logs = (): string => {
      const dir = path.join(f.home, 'ledger', 'logs');
      return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((one) => one.isFile())
        .map((one) => readFileSync(path.join(one.parentPath, one.name), 'utf8'))
        .join('\n');
    };
    for (const name of ['NOTES_TOKEN', 'NOTES_PLACE']) {
      const id = await assign(f.home, bare(f.goal, 'fake/leak', `echo it fake:leak=${name}`));
      const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
      expect(result.outcome?.reason, result.refused).toBe('report');
    }
    expect(logs()).toContain('[redacted:NOTES_TOKEN]');
    expect(logs()).not.toContain('made-up-value-1');
    expect(logs()).toContain('made-up-place-2');
  });

  it('takes `assign --own-setup`, once, repeated or with commas', async () => {
    const f = await fleet({}, {});
    const said = async (...own: string[]): Promise<unknown> => {
      const id = await assign(f.home, bare(f.goal, 'fake/report', 'go', ...own));
      return ((await f.ledger.taskCreated(id))?.body as { own_setup?: unknown }).own_setup;
    };
    expect(await said('--own-setup', 'skills')).toBe('skills');
    expect(await said('--own-setup', 'all,-notes')).toEqual(['all', '-notes']);
    expect(await said('--own-setup', 'all', '--own-setup', '-notes')).toEqual(['all', '-notes']);
    expect(await said()).toBeUndefined();
  });
});

describe('git never asks', () => {
  const gitEnv = (env: Record<string, string> = {}): GitEnv => ({
    env: envWith(env) as Record<string, string>,
    noHooks: path.join(tempDir(), 'none'),
  });

  it('in antctl’s own calls, whatever your environment says', async () => {
    const shown = await git(gitEnv({ GCM_INTERACTIVE: '1', GIT_TERMINAL_PROMPT: '1' }), tempDir(), [
      '-c',
      'alias.showenv=!env',
      'showenv',
    ]);
    expect(shown.stdout).toMatch(/^GIT_TERMINAL_PROMPT=0$/m);
    expect(shown.stdout).toMatch(/^GCM_INTERACTIVE=0$/m);
  });

  it('in a run, unless you put the variable on the list yourself', () => {
    const run = (base: string[]): Record<string, string> =>
      buildRunEnvironment({
        base,
        env: { PATH: '/bin', GCM_INTERACTIVE: '1' },
        token: 't',
        home: '/fleet',
        pipe: 'p',
        bin: '/b',
      });
    expect(run(['PATH']).GCM_INTERACTIVE).toBe('0');
    expect(run(['PATH']).GIT_TERMINAL_PROMPT).toBe('0');
    expect(run(['PATH', 'GCM_INTERACTIVE']).GCM_INTERACTIVE).toBe('1');
  });

  it('and a fetch that needs a login says what to do', async () => {
    const strict = await web(says(401, { 'www-authenticate': 'Basic realm="made up"' }));
    const repo = tempDir();
    g(repo, 'init', '--quiet');
    // No helper of this computer is asked.
    g(repo, 'config', 'credential.helper', '');
    g(repo, 'remote', 'add', 'origin', `${strict.url}/shop.git`);
    const failed = fetchOrigin(
      { git: gitEnv() },
      { name: 'shop', path: repo, origin: `${strict.url}/shop.git` },
    );
    await expect(failed).rejects.toThrow(/git needs you to log in or pick an account.*git fetch/);
  });
});
