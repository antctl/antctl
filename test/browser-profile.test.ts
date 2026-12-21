// P08 phase 12: antctl's profile and task copies (FR-05.01–FR-05.05, FR-05.07, FR-05.12,
// FR-12.12, FR-12.25; ADR-0016 points 3–5 and 8): `browser open` on the main profile under its
// lease, a copy per browser task trimmed to its agent's granted sites (a leftover cookie refuses
// the start and deletes it), kept across the task's runs and trimmed after a revoke, gone when the
// task is final; a login made in a task's copy kept for later tasks with `y`; the task's request
// to you answered by closing the window. A fake driver stands in for the browser: its "profile" is
// a JSON file of cookies and local storage, and no test opens a window.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  copyDir,
  copyWait,
  MAIN_LEASE,
  mainProfile,
  prepareCopy,
  removeStaleCopies,
} from '../src/browser/copies.js';
import type { BrowserDriver, Cookie, StorageState } from '../src/browser/driver.js';
import { stateOfSite } from '../src/browser/driver.js';
import type { CliResult } from './work-helpers.js';
import { main } from '../src/cli/main.js';
import { LEFT_OUT } from '../src/history/recorder.js';
import { ModHost } from '../src/host/client.js';
import { BROWSER_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { fakeBrowserTool, fakePinned } from './browser-helpers.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

const STATE = 'fake-state.json';

function cookie(domain: string, name = 'session'): Cookie {
  return {
    name,
    value: `${name}-of-${domain}`,
    domain,
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
  };
}

/** The fake profile's state. */
function stateOf(profile: string): StorageState {
  const file = path.join(profile, STATE);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as StorageState)
    : { cookies: [], origins: [] };
}

function writeState(profile: string, state: StorageState): void {
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(profile, STATE), JSON.stringify(state));
}

const covers = (site: string, host: string): boolean =>
  host.replace(/^\./, '') === site || host.endsWith(`.${site}`);

/**
 * A fake driver: `trim` keeps the cookies and origins of the sites kept (but any of `stubborn`),
 * `window` logs in to the site its URL names, `addState` merges.
 */
function fakeDriver(options: { stubborn?: string[] } = {}): BrowserDriver & { windows: string[] } {
  const driver = {
    windows: [] as string[],
    async trim({ profile, keep }: { profile: string; keep: readonly string[] }) {
      const state = stateOf(profile);
      const kept = (host: string): boolean => keep.some((site) => covers(site, host));
      const cleared = [
        ...new Set([
          ...state.cookies
            .filter((c) => !kept(c.domain))
            .map((c) => `https://${c.domain.replace(/^\./, '')}`),
          ...state.origins.filter((o) => !kept(new URL(o.origin).hostname)).map((o) => o.origin),
        ]),
      ].sort();
      const next: StorageState = {
        cookies: state.cookies.filter(
          (c) => kept(c.domain) || (options.stubborn ?? []).includes(c.domain),
        ),
        origins: state.origins.filter((o) => kept(new URL(o.origin).hostname)),
      };
      writeState(profile, next);
      return {
        cleared,
        left: [...new Set(next.cookies.filter((c) => !kept(c.domain)).map((c) => c.domain))],
      };
    },
    async window({
      profile,
      url,
      onCapture,
    }: {
      profile: string;
      url?: string | undefined;
      onCapture: (state: StorageState) => void;
    }) {
      driver.windows.push(profile);
      if (url !== undefined) {
        const host = new URL(url).hostname;
        const state = stateOf(profile);
        state.cookies.push(cookie(host, 'fresh'));
        state.origins.push({
          origin: `https://${host}`,
          localStorage: [{ name: 'k', value: 'v' }],
        });
        writeState(profile, state);
      }
      onCapture(stateOf(profile));
    },
    async addState({ profile, state }: { profile: string; state: StorageState }) {
      const current = stateOf(profile);
      writeState(profile, {
        cookies: [...current.cookies, ...state.cookies],
        origins: [...current.origins, ...state.origins],
      });
    },
  };
  return driver;
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

interface Fixture {
  home: string;
  goal: string;
  ledger: Ledger;
  deps: StartDeps;
  driver: ReturnType<typeof fakeDriver>;
}

/** A folder whose main profile holds logins for a.test and b.test; ana is granted a.test. */
async function browserFleet(options: { stubborn?: string[] } = {}): Promise<Fixture> {
  const home = await folder();
  addFakeTool(home, { browser: true });
  const goal = await addGoal(home, ['surf']);
  for (const name of ['ana', 'bo']) {
    await ok(home, ['create', 'person', name, '--lane', 'fake/report', '--ability', 'browser']);
  }
  await ok(home, ['grant', 'ana', 'site', 'a.test']);
  writeState(mainProfile(home), {
    cookies: [cookie('a.test'), cookie('.b.test')],
    origins: [
      { origin: 'https://a.test', localStorage: [{ name: 'token', value: 'a' }] },
      { origin: 'https://b.test', localStorage: [{ name: 'token', value: 'b' }] },
    ],
  });
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push(
    () => ledger.close(),
    () => host.stop(),
    () => pipe.stop(),
  );
  const driver = fakeDriver(options);
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: DEFAULT_SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
    browser: fakeBrowserTool(fakePinned()),
    browserDriver: () => driver,
  };
  return { home, goal, ledger, deps, driver };
}

async function task(f: Fixture, who: string, lane = 'fake/report'): Promise<string> {
  return assign(f.home, [
    who,
    '--goal',
    f.goal,
    '--lane',
    lane,
    '--task',
    'surf',
    '--done-when',
    'done',
  ]);
}

/** `antctl <argv>` in your terminal, answering `answers` to its questions. */
async function inTerminal(
  f: Fixture,
  argv: string[],
  answers: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', f.home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd: f.home,
    homedir: tempDir(),
    isTerminal: true,
    readLine: async () => answers.shift(),
    browser: f.deps.browser,
    browserDriver: () => f.driver,
  });
  return { code, stdout, stderr };
}

const hosts = (state: StorageState): string[] =>
  [...new Set(state.cookies.map((c) => c.domain.replace(/^\./, '')))].sort();

describe('a copy per browser task (FR-05.03, FR-05.07, ADR-0016 point 4)', () => {
  it("holds only the granted site's logins; an agent granted none gets the clean browser", async () => {
    const f = await browserFleet();
    const id = await task(f, 'ana');
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason, result.refused).toBe('report');
    const copy = copyDir(f.home, id);
    expect(result.outcome!.spec.needs!.servers[0]!.args).toEqual(
      expect.arrayContaining(['--user-data-dir', copy]),
    );
    // The task is final, so its copy went with it; the copy's row says what it held.
    expect(existsSync(copy)).toBe(false);
    const [row] = await f.ledger.history({ type: BROWSER_EVENTS.copied });
    expect(row?.body).toMatchObject({ task: id, sites: ['a.test'], cleared: ['https://b.test'] });
    // bo, granted no site: the clean browser and no copy.
    const other = await task(f, 'bo');
    const clean = await startTask(f.deps, { task: (await f.ledger.task(other))! });
    expect(clean.outcome!.spec.needs!.servers[0]!.args).toContain('--isolated');
    expect(existsSync(copyDir(f.home, other))).toBe(false);
  });

  it('gives two browser tasks at once two copies, each with only that login', async () => {
    const f = await browserFleet();
    const [one, two] = [await task(f, 'ana'), await task(f, 'ana')];
    const deps = { ledger: f.ledger, home: f.home, driver: f.driver, browser: fakePinned() };
    const [a, b] = await Promise.all([
      prepareCopy(deps, { task: one, sites: ['a.test'] }),
      prepareCopy(deps, { task: two, sites: ['a.test'] }),
    ]);
    expect([a, b]).toEqual([{ profile: copyDir(f.home, one) }, { profile: copyDir(f.home, two) }]);
    for (const id of [one, two]) {
      expect(hosts(stateOf(copyDir(f.home, id)))).toEqual(['a.test']);
      expect(stateOf(copyDir(f.home, id)).origins.map((o) => o.origin)).toEqual(['https://a.test']);
    }
    // The main profile keeps both logins.
    expect(hosts(stateOf(mainProfile(f.home)))).toEqual(['a.test', 'b.test']);
  });

  it('a cookie of another site left after the trim deletes the copy and refuses the start', async () => {
    const f = await browserFleet({ stubborn: ['.b.test'] });
    const id = await task(f, 'ana');
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.refused).toMatch(/still held cookies of b\.test after it was trimmed to a\.test/);
    expect(existsSync(copyDir(f.home, id))).toBe(false);
    expect((await f.ledger.history({ type: BROWSER_EVENTS.refused }))[0]?.body).toMatchObject({
      task: id,
      left: ['b.test'],
    });
  });

  it('trims a site taken back from the copy before the next run', async () => {
    const f = await browserFleet();
    await ok(f.home, ['grant', 'ana', 'site', 'b.test']);
    const id = await task(f, 'ana');
    const deps = { ledger: f.ledger, home: f.home, driver: f.driver, browser: fakePinned() };
    await prepareCopy(deps, { task: id, sites: ['a.test', 'b.test'] });
    expect(hosts(stateOf(copyDir(f.home, id)))).toEqual(['a.test', 'b.test']);
    await ok(f.home, ['revoke', 'ana', 'site', 'b.test']);
    await prepareCopy(deps, { task: id, sites: ['a.test'] });
    expect(hosts(stateOf(copyDir(f.home, id)))).toEqual(['a.test']);
    expect((await f.ledger.history({ type: BROWSER_EVENTS.trimmed }))[0]?.body).toMatchObject({
      task: id,
      sites: ['a.test'],
      removed: ['b.test'],
    });
    // A site granted after the copy was made isn't added to it.
    await ok(f.home, ['grant', 'ana', 'site', 'b.test']);
    await prepareCopy(deps, { task: id, sites: ['a.test', 'b.test'] });
    expect(hosts(stateOf(copyDir(f.home, id)))).toEqual(['a.test']);
  });
});

describe('a login during a task (FR-05.04, FR-05.05, ADR-0016 point 5)', () => {
  it('keeps the copy while the task waits, and a login kept with y reaches the next task granted that site', async () => {
    const f = await browserFleet();
    await ok(f.home, ['grant', 'bo', 'site', 'b.test']);
    const id = await task(f, 'ana', 'fake/request');
    const first = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(first.outcome?.reason, first.refused).toBeDefined();
    expect((await f.ledger.task(id))?.state).toBe('waiting-decision');
    expect(existsSync(copyDir(f.home, id))).toBe(true);
    const [request] = await f.ledger.requests({ task: id, state: 'open' });
    expect(request?.question).toContain(`browser open --task ${id.slice(-8)}`);
    // Not while one of its runs is live, nor from a run, nor without your terminal.
    const other = await task(f, 'ana');
    writeState(copyDir(f.home, other), { cookies: [], origins: [] });
    const run = await liveRun(f.home, 'person:ana', { task: other });
    const live = await inTerminal(f, ['browser', 'open', '--task', other]);
    expect([live.code, live.stderr]).toEqual([
      3,
      expect.stringMatching(/a run of task \w{8} is live/),
    ]);
    const fromRun = await inTerminal(f, ['browser', 'open', '--task', id], [], {
      [RUN_TOKEN_ENV]: run.token,
    });
    expect([fromRun.code, fromRun.stderr]).toEqual([
      3,
      expect.stringMatching(/only you open the browser's window/),
    ]);
    const piped = await main(['browser', 'open', '--colony', f.home], {
      stdout: () => undefined,
      stderr: () => undefined,
      env: {},
      cwd: f.home,
      homedir: tempDir(),
    });
    expect(piped).toBe(2);
    // You log in to c.test in the task's copy and keep it.
    const opened = await inTerminal(f, ['browser', 'open', '--task', id, 'c.test'], ['y']);
    expect(opened.code, opened.stderr).toBe(0);
    expect(opened.stdout).toContain('keep c.test login for later tasks? [y/N]');
    expect(opened.stdout).toMatch(/kept c\.test's login/);
    expect(f.driver.windows).toEqual([copyDir(f.home, id)]);
    expect(hosts(stateOf(mainProfile(f.home)))).toEqual(['a.test', 'b.test', 'c.test']);
    expect((await f.ledger.history({ type: BROWSER_EVENTS.kept }))[0]?.body).toMatchObject({
      task: id,
      site: 'c.test',
    });
    // Closing the window answered the request: the task is queued for a new run.
    expect((await f.ledger.request(request!.id))?.state).toBe('answered');
    expect((await f.ledger.task(id))?.state).toBe('queued');
    // A later task of an agent granted c.test gets it; one of an agent that isn't doesn't.
    await ok(f.home, ['grant', 'bo', 'site', 'c.test']);
    const deps = { ledger: f.ledger, home: f.home, driver: f.driver, browser: fakePinned() };
    const bos = await task(f, 'bo');
    await prepareCopy(deps, { task: bos, sites: ['b.test', 'c.test'] });
    expect(hosts(stateOf(copyDir(f.home, bos)))).toEqual(['b.test', 'c.test']);
    const anas = await task(f, 'ana');
    await prepareCopy(deps, { task: anas, sites: ['a.test'] });
    expect(hosts(stateOf(copyDir(f.home, anas)))).toEqual(['a.test']);
    // The task runs again and is done: its copy is gone.
    await ok(f.home, ['assign', 'ana', '--task', id, '--lane', 'fake/report']);
    const again = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(again.outcome?.reason, again.refused).toBe('report');
    expect(existsSync(copyDir(f.home, id))).toBe(false);
  });

  it('opens the main profile one window at a time; no copy is made meanwhile', async () => {
    const f = await browserFleet();
    const first = await inTerminal(f, ['browser', 'open', 'a.test']);
    expect(first.code, first.stderr).toBe(0);
    expect(f.driver.windows).toEqual([mainProfile(f.home)]);
    // Held by another live process: refused, and a new copy waits.
    await f.ledger.takeLease(MAIN_LEASE);
    expect((await inTerminal(f, ['browser', 'open'])).code).toBe(3);
    const id = await task(f, 'ana');
    const parts = await new PartsLoader({ home: f.home }).effective('ability');
    expect(
      await copyWait(f.ledger, f.home, (await f.ledger.task(id))!, ['browser'], parts),
    ).toMatch(/the main browser profile is open/);
    await f.ledger.releaseLease(MAIN_LEASE);
    expect(await copyWait(f.ledger, f.home, (await f.ledger.task(id))!, ['browser'], parts)).toBe(
      undefined,
    );
  });
});

describe('cleanup and backups (ADR-0016 point 8, FR-12.12, FR-12.25)', () => {
  it("deletes at the daemon's start the copies of final or unknown tasks, and keeps a waiting one's", async () => {
    const f = await browserFleet();
    const waiting = await task(f, 'ana');
    const done = await task(f, 'ana');
    await f.ledger.moveTask(done, 'dropped', 'test');
    for (const id of [waiting, done, '01930000-0000-7000-8000-00000000dead']) {
      writeState(copyDir(f.home, id), { cookies: [], origins: [] });
    }
    expect((await removeStaleCopies(f.ledger, f.home)).sort()).toEqual(
      [done, '01930000-0000-7000-8000-00000000dead'].sort(),
    );
    expect(existsSync(copyDir(f.home, waiting))).toBe(true);
  });

  it('keeps browser/ out of file history', () => {
    expect(LEFT_OUT).toContain('browser');
  });

  it('filters a capture to one site and its subdomains', () => {
    const state: StorageState = {
      cookies: [cookie('.a.test'), cookie('login.a.test'), cookie('b.test'), cookie('xa.test')],
      origins: [
        { origin: 'https://www.a.test', localStorage: [] },
        { origin: 'https://b.test', localStorage: [] },
      ],
    };
    const only = stateOfSite(state, 'a.test');
    expect(only.cookies.map((c) => c.domain)).toEqual(['.a.test', 'login.a.test']);
    expect(only.origins.map((o) => o.origin)).toEqual(['https://www.a.test']);
  });
});
