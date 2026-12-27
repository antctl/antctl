// P11 phase 6: modifications live at once, and automatic rollback (FR-04.13, FR-04.14, FR-04.16,
// FR-04.22; ADR-0010 points 3, 5, 8 and 9; P11 point 0.12). A trigger dropped into `triggers/` or
// changed there works without a daemon restart, its events written as `mod:trigger/<name>`; every
// call to a part is counted; a part of yours that fails three calls in a row, fails to load, or
// fails `antctl check` with an adapter failure through an override is switched off, its maker
// told, and the next part in the lookup order used until a change to its files; a missing network,
// login or quota, or a call cut off by another part, counts against nobody; an ability switched off
// holds its persons' waiting tasks; a built-in part is never switched off.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adapterSupports } from '../src/abilities/supports.js';
import { listMods, modsLines, withUpkeep } from '../src/cli/mods.js';
import { Daemon } from '../src/daemon/daemon.js';
import { pollTriggers } from '../src/daemon/triggers.js';
import { HostCallError, ModHost } from '../src/host/client.js';
import { MOD_EVENTS, TRIGGER_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { LedgerGuard } from '../src/mods/guard.js';
import { PartsLoader } from '../src/mods/loader.js';
import { ModUpkeep, readBooks } from '../src/mods/upkeep.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { cli, folder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

interface Kit {
  home: string;
  ledger: Ledger;
  loader: PartsLoader;
  host: ModHost;
  upkeep: ModUpkeep;
  log: string[];
}

/** A set-up folder, its ledger as the harness, a guarded loader, and a host whose calls are counted. */
async function kit(options: { builtInDir?: string; home?: string } = {}): Promise<Kit> {
  const home = options.home ?? (await folder());
  const ledger = await core(home);
  const loader = new PartsLoader({
    home,
    guard: new LedgerGuard(ledger, home),
    ...(options.builtInDir ? { builtInDir: options.builtInDir } : {}),
  });
  const host = new ModHost({ env: { ...process.env }, callTimeoutMs: 15_000 });
  const log: string[] = [];
  const upkeep = new ModUpkeep({
    ledger,
    home,
    loader,
    rollbackAfter: () => 3,
    log: (line) => log.push(line),
  });
  upkeep.attach(host);
  cleanups.push(
    () => ledger.close(),
    () => host.stop(),
  );
  return { home, ledger, loader, host, upkeep, log };
}

/** Waits for `test` to hold, up to `ms`. */
async function until(what: string, test: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const SUPPORTS = "export function supports() { return ['program']; }\n";

describe('live at once (FR-04.13, ADR-0010 point 3)', () => {
  it('a trigger dropped into triggers/, then changed, works without a daemon restart', async () => {
    const home = await folder();
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const log: string[] = [];
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 300 },
    };
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home, guard: new LedgerGuard(ledger, home) }),
      settings: () => Promise.resolve(settings),
      log: (line) => log.push(line),
    });
    cleanups.push(
      () => ledger.close(),
      () => host.stop(),
      () => daemon.stop('the test ended'),
    );
    const events = async (type: string) =>
      (await ledger.history({ type: TRIGGER_EVENTS.event })).filter(
        (row) => (row.body as { type: string }).type === type,
      );
    const trigger = (type: string): string =>
      `export function poll() { return { events: [{ type: '${type}' }], requests: [], state: null }; }\n`;
    writePart(home, 'ticker', {
      kind: 'trigger',
      extra: '\n[trigger]\npoll_seconds = 0.2',
      code: trigger('ticker.one'),
    });
    daemon.poke();
    await until('the new trigger’s event', async () => (await events('ticker.one')).length > 0);
    const [first] = await events('ticker.one');
    // Its own action (ADR-0010 point 5).
    expect(first?.actor).toBe('mod:trigger/ticker');
    // Changed in place: the next host loads the new code.
    writeFileSync(path.join(home, 'triggers', 'ticker', 'index.js'), trigger('ticker.two.changed'));
    daemon.poke();
    await until(
      'the changed trigger’s event',
      async () => (await events('ticker.two.changed')).length > 0,
    );
    expect(log.some((line) => line.startsWith('modifications changed (triggers/ticker/'))).toBe(
      true,
    );
    // The change is in file history (FR-04.14).
    expect((await ledger.fileChanges('triggers/ticker/index.js')).length).toBeGreaterThanOrEqual(2);
  });

  it("a renewed host finishes the old one's calls in flight while new calls go to a fresh one", async () => {
    const k = await kit();
    writePart(k.home, 'slow', {
      code: `${SUPPORTS}export const wait = (ms) => new Promise((r) => setTimeout(() => r(process.pid), ms));\n`,
    });
    const part = (await k.loader.resolve('adapter', 'slow'))!.part;
    const old = k.host.call(part, 'wait', [800]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    k.host.renew();
    const fresh = (await k.host.call(part, 'wait', [0])) as number;
    const finished = (await old) as number;
    expect(fresh).not.toBe(finished);
    expect(k.host.starts).toBe(2);
  });
});

describe('automatic rollback (FR-04.16, ADR-0010 point 8)', () => {
  it('switches a broken adapter override off after three failures, uses the built-in again, and loads it after an edit', async () => {
    const k = await kit();
    const dir = writePart(k.home, 'claude-code', {
      code: "export function supports() { throw new Error('broken override'); }\n",
    });
    expect((await k.loader.resolve('adapter', 'claude-code'))?.part.layer.kind).toBe('folder');
    for (let i = 0; i < 3; i++) {
      await adapterSupports(k.host, k.loader);
      await k.upkeep.settled();
    }
    const [row] = await k.ledger.history({ type: MOD_EVENTS.rolledBack });
    expect(row?.body).toMatchObject({
      part: 'adapters/claude-code',
      kind: 'adapter',
      maker: 'you',
      why: 'it failed or hung on 3 calls in a row',
    });
    expect((row?.body as { errors: string[] }).errors).toHaveLength(3);
    // Its maker (you) is told.
    expect(
      (await k.ledger.inbox('you')).some((item) => item.kind === 'alert' && item.about === row?.id),
    ).toBe(true);
    // The built-in adapter is used again.
    expect((await k.loader.resolve('adapter', 'claude-code'))?.part.layer.kind).toBe('built-in');
    const listing = await withUpkeep(await listMods(k.loader), k.ledger, k.home);
    const lines = modsLines(listing, false).join('\n');
    expect(lines).toMatch(/adapter\/claude-code.*not loaded: switched off: it failed or hung on 3/);
    expect(lines).toContain('made by you');
    expect(lines).toContain('antctl history adapters/claude-code/');
    // Editing it loads it again: a new version of its files clears the switch.
    writeFileSync(path.join(dir, 'index.js'), SUPPORTS);
    k.loader.guard?.forget?.();
    expect((await k.loader.resolve('adapter', 'claude-code'))?.part.layer.kind).toBe('folder');
    // Every change to it is in file history, with who and the version before (FR-04.14).
    const history = await cli(k.home, ['history', 'adapters/claude-code/index.js']);
    expect(history.stdout.match(/\b(created|changed)\b/g)?.length).toBe(2);
  });

  it("a missing network counts against no part; a success clears a part's strikes", async () => {
    const k = await kit();
    writePart(k.home, 'netty', {
      code: `${SUPPORTS}let n = 0;
export function fetchy() { throw Object.assign(new Error('getaddrinfo ENOTFOUND example.com'), { code: 'ENOTFOUND' }); }
export function flaky() { n++; if (n % 3 === 0) return 'ok'; throw new Error('flake ' + n); }\n`,
    });
    const part = (await k.loader.resolve('adapter', 'netty'))!.part;
    for (let i = 0; i < 4; i++) {
      const error = await k.host.call(part, 'fetchy').catch((e: unknown) => e);
      expect((error as HostCallError).code).toBe('unavailable');
    }
    for (let i = 0; i < 6; i++) await k.host.call(part, 'flaky').catch(() => undefined);
    await k.upkeep.settled();
    const book = (await readBooks(k.ledger)).get('adapters/netty');
    expect(book).toMatchObject({ calls: 10, failures: 8, strikes: 0 });
    expect(await k.ledger.history({ type: MOD_EVENTS.rolledBack })).toEqual([]);
  });

  it('a call cut off because another part crashed the host counts against only that part', async () => {
    const k = await kit();
    writePart(k.home, 'calm', {
      code: `${SUPPORTS}export const slow = (ms) => new Promise((r) => setTimeout(() => r('answered'), ms));\n`,
    });
    writePart(k.home, 'crash', {
      code: `${SUPPORTS}export function quit() { process.exit(7); }\n`,
    });
    const calm = (await k.loader.resolve('adapter', 'calm'))!.part;
    const crash = (await k.loader.resolve('adapter', 'crash'))!.part;
    const slow = k.host.call(calm, 'slow', [500]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const quit = k.host.call(crash, 'quit').catch((e: unknown) => e);
    expect(await slow).toBe('answered');
    expect(((await quit) as HostCallError).code).toBe('threw');
    await k.upkeep.settled();
    const books = await readBooks(k.ledger);
    expect(books.get('adapters/calm')).toMatchObject({ failures: 0, strikes: 0 });
    expect(books.get('adapters/crash')).toMatchObject({ strikes: 1 });
  });

  it('an antctl check failing for a login or quota counts against no part; an adapter failure through an override switches it off', async () => {
    const home = await folder();
    // The fake tool as your override of the built-in codex adapter.
    addFakeTool(home, { tool: 'codex' });
    // `fake/limit` in a pool of its own, so its limit leaves the others' pool alone.
    const lanesFile = path.join(home, 'lanes.toml');
    writeFileSync(
      lanesFile,
      `${readFileSync(lanesFile, 'utf8').replace(
        /(\[lanes\."fake\/limit"\][^[]*?)pool = "fake-plan"/u,
        '$1pool = "limit-plan"',
      )}\n[pools.limit-plan]\n`,
    );
    const ledger = await core(home);
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, state: 'ready', reason: 'a test' })),
    );
    await ledger.close();
    for (const lane of ['fake/login', 'fake/limit']) {
      await cli(home, ['check', '--lane', lane], process.env);
    }
    const k = await kit({ home });
    expect(await k.ledger.history({ type: MOD_EVENTS.rolledBack })).toEqual([]);
    expect((await readBooks(k.ledger)).get('adapters/codex')?.strikes ?? 0).toBe(0);
    // The failed login marked the tool logged out; this check is about the adapter, so ready again.
    await k.ledger.setLaneStates([{ lane: 'fake/fail', installed: true }]);
    const failed = await cli(home, ['check', '--lane', 'fake/fail'], process.env);
    expect(failed.stdout).toMatch(/adapter-failure.*your adapter codex was switched off/);
    const [row] = await k.ledger.history({ type: MOD_EVENTS.rolledBack });
    expect(row?.body).toMatchObject({ part: 'adapters/codex' });
    expect((row?.body as { why: string }).why).toMatch(/check` failed with an adapter failure/);
    k.loader.guard?.forget?.();
    expect((await k.loader.resolve('adapter', 'codex'))?.part.layer.kind).toBe('built-in');
    expect(await ok(home, ['mods'])).toMatch(/adapter\/codex.*not loaded: switched off/);
  });

  it("an ability that fails to load is switched off at once, and its persons' queued tasks wait in awaiting-assigner", async () => {
    const home = await folder();
    addFakeTool(home);
    writePart(home, 'scan', { kind: 'ability', code: "throw new Error('broken ability');\n" });
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report', '--ability', 'scan']);
    await ok(home, ['create', 'person', 'bo', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['ship it']);
    const brief = ['--task', 'do it', '--done-when', 'done'];
    const one = await assign(home, ['ana', '--goal', goal, ...brief]);
    const two = await assign(home, ['ana', '--goal', goal, ...brief]);
    const bos = await assign(home, ['bo', '--goal', goal, ...brief]);
    const k = await kit({ home });
    const scan = (await k.loader.resolve('ability', 'scan'))!.part;
    const error = await k.host.call(scan, 'turnOn').catch((e: unknown) => e);
    expect((error as HostCallError).loading).toBe(true);
    await k.upkeep.settled();
    const [row] = await k.ledger.history({ type: MOD_EVENTS.rolledBack });
    expect((row?.body as { why: string }).why).toMatch(/failed to load/);
    for (const id of [one, two]) {
      const task = (await k.ledger.task(id))!;
      expect(task.state).toBe('awaiting-assigner');
    }
    const moves = (await k.ledger.history({ type: 'transition' })).filter(
      (one) => (one.body as { id: string }).id === two,
    );
    expect((moves.at(-1)?.body as { cause: string }).cause).toMatch(
      /its ability scan was switched off/,
    );
    expect((await k.ledger.task(bos))?.state).toBe('queued');
    // A retry starts no run: the start is refused the same way.
    await ok(home, ['task', one, 'retry']);
    const pipe = await PipeServer.start({ ledger: k.ledger });
    cleanups.push(() => pipe.stop());
    const started = await startTask(
      {
        home,
        homedir: homedir(),
        env: process.env,
        settings: DEFAULT_SETTINGS,
        ledger: k.ledger,
        host: k.host,
        receiver: pipe,
        loader: k.loader,
      },
      { task: (await k.ledger.task(one))! },
    );
    expect(started.run.endReason).toBe('refused');
    expect((await k.ledger.task(one))?.state).toBe('awaiting-assigner');
  });
});

describe('built-in parts are never switched off (FR-04.22, ADR-0010 point 9)', () => {
  it('a built-in trigger failing many times is still on, retried at growing intervals, and you are told once', async () => {
    const builtIn = path.join(tempDir(), 'built-in');
    writePart(builtIn, 'beat', {
      kind: 'trigger',
      code: "export function poll() { throw new Error('no network today'); }\n",
    });
    const k = await kit({ builtInDir: builtIn });
    const deps = {
      ledger: k.ledger,
      loader: k.loader,
      host: k.host,
      settings: { ...DEFAULT_SETTINGS, daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 1_000 } },
      log: (line: string) => k.log.push(line),
    };
    let now = Date.now();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const polled = await pollTriggers(deps, now);
      expect(polled.failed).toEqual(['trigger/beat']);
      waits.push(polled.nextAt! - now);
      now = polled.nextAt!;
    }
    await k.upkeep.settled();
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000]);
    expect(await k.ledger.history({ type: MOD_EVENTS.rolledBack })).toEqual([]);
    expect(await k.ledger.history({ type: TRIGGER_EVENTS.failed })).toHaveLength(1);
    expect((await readBooks(k.ledger)).get('built-in/trigger/beat')).toMatchObject({
      calls: 6,
      failures: 6,
    });
    const lines = modsLines(await withUpkeep(await listMods(k.loader), k.ledger, k.home), false);
    expect(lines.join('\n')).toContain(
      "built-in trigger/beat: 6 call(s), 6 failure(s), last error: threw: trigger/beat poll threw: no network today; it's never switched off",
    );
  });
});
