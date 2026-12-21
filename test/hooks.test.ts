// P11 phase 7: steps after events (FR-04.18; ADR-0011, ADR-0010 point 8, ADR-0009; P11 point 0.13).
// A step registered for `goal.done` runs once after each goal reaches `done`, also for goals done
// while the daemon was off; its message lands in the inbox with the step as its actor; an event its
// action writes is never fed back to it; a project's step sees only its project's rows; a step
// that throws three times in a row is switched off and its maker told; `--safe` runs no step, and
// nothing a step returns can run a command.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Daemon } from '../src/daemon/daemon.js';
import { eventTypeOf, hookStateFile, matchesPattern, runHooks } from '../src/daemon/hooks.js';
import { ModHost } from '../src/host/client.js';
import { INBOX_EVENTS, MOD_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { LedgerGuard } from '../src/mods/guard.js';
import { PartsLoader } from '../src/mods/loader.js';
import { ModUpkeep } from '../src/mods/upkeep.js';
import { projectModsDir } from '../src/mods/loader.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addGoal, core, ok } from './goal-helpers.js';
import { writePart } from './part-helpers.js';
import { folder, projectFolder } from './work-helpers.js';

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
  run: () => ReturnType<typeof runHooks>;
}

async function kit(options: { safe?: boolean } = {}): Promise<Kit> {
  const home = await folder();
  const ledger = await core(home);
  const loader = new PartsLoader({
    home,
    guard: new LedgerGuard(ledger, home),
    ...(options.safe ? { safe: true } : {}),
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
  const run = async () => {
    const result = await runHooks({ ledger, home, loader, host, log: (line) => log.push(line) });
    await upkeep.settled();
    return result;
  };
  return { home, ledger, loader, host, upkeep, log, run };
}

/** A step answering each event with a message to you naming the event's type and goal. */
const TELL = `export function after(event) {
  return { actions: [{ type: 'message', to: 'you', text: 'step saw ' + event.type + ' ' + event.body.id }] };
}
`;

async function messagesFromSteps(ledger: Ledger): Promise<{ text: string; actor: string }[]> {
  return (await ledger.history({ type: INBOX_EVENTS.message }))
    .filter((row) => row.actor.startsWith('mod:hooks/'))
    .map((row) => ({ text: (row.body as { text: string }).text, actor: row.actor }));
}

async function doneGoal(home: string, what: string, argv: string[] = []): Promise<string> {
  const goal = await addGoal(home, [what, ...argv]);
  await ok(home, ['goal', goal, 'done']);
  return goal;
}

describe('event types and patterns (P11 point 0.13)', () => {
  it('a state change is <entity>.<state>, a trigger event its own type, any other row its type', () => {
    expect(eventTypeOf({ type: 'transition', body: { entity: 'goal', to: 'done' } })).toBe(
      'goal.done',
    );
    expect(eventTypeOf({ type: 'trigger.event', body: { type: 'repo.commit' } })).toBe(
      'repo.commit',
    );
    expect(eventTypeOf({ type: 'quota.threshold', body: {} })).toBe('quota.threshold');
    expect(matchesPattern('task.*', 'task.failed')).toBe(true);
    expect(matchesPattern('task.*', 'goal.done')).toBe(false);
    expect(matchesPattern('goal.done', 'goal.done')).toBe(true);
    expect(matchesPattern('*', 'anything.at.all')).toBe(true);
  });

  it('a step needs its [hook] events and its code (ADR-0005)', async () => {
    const { home, loader } = await kit();
    writePart(home, 'no-events', { kind: 'hook', extra: '\n[hook]\nevents = []' });
    writePart(home, 'no-code', { kind: 'hook', entry: null });
    const parts = (await loader.scan('hook'))[0]!;
    expect(parts.find((part) => part.name === 'no-events')?.refused).toMatch(/at least one/);
    expect(parts.find((part) => part.name === 'no-code')?.refused).toMatch(/needs code/);
  });
});

describe('steps after events (FR-04.18, ADR-0011)', () => {
  it('a goal.done step runs once after each goal is done, as mod:hooks/<name>, in your inbox', async () => {
    const { home, ledger, run } = await kit();
    writePart(home, 'tell', { kind: 'hook', code: TELL });
    // A goal done before the step was first loaded isn't fed to it: its cursor starts at loading.
    await doneGoal(home, 'before the step');
    expect((await run()).fed).toBe(0);
    const first = await doneGoal(home, 'first goal');
    const second = await doneGoal(home, 'second goal');
    const result = await run();
    expect(result.ran).toEqual(['hook/tell']);
    expect(result.fed).toBe(2);
    expect(await messagesFromSteps(ledger)).toEqual([
      { text: `step saw goal.done ${first}`, actor: 'mod:hooks/tell' },
      { text: `step saw goal.done ${second}`, actor: 'mod:hooks/tell' },
    ]);
    // Once each: nothing more on the next pass.
    expect((await run()).fed).toBe(0);
    const items = (await ledger.inbox('you')).filter((item) => item.sender === 'mod:hooks/tell');
    expect(items).toHaveLength(2);
  });

  it('a step written as data only: its event is never fed back to it, and its state is kept', async () => {
    const { home, ledger, run } = await kit();
    writePart(home, 'echo', {
      kind: 'hook',
      extra: '\n[hook]\nevents = ["goal.*", "hook.*"]',
      code: `export function after(event, ctx) {
  const count = (ctx.state?.count ?? 0) + 1;
  return { actions: [
    { type: 'event', what: 'seen', payload: { type: event.type, count } },
    { type: 'notice', text: 'noticed ' + event.type },
    { type: 'state', value: { count } },
  ] };
}
`,
    });
    await run();
    await doneGoal(home, 'one goal');
    await run();
    await run();
    // goal.created and goal.done, never its own hook.echo.seen or hook.notice rows.
    const seen = await ledger.history({ type: 'hook.echo.seen' });
    expect(
      seen.map((row) => (row.body as { payload: { type: string } }).payload.type).sort(),
    ).toEqual(['goal.created', 'goal.done']);
    expect(seen.every((row) => row.actor === 'mod:hooks/echo' && row.origin === 'external')).toBe(
      true,
    );
    const notices = (await ledger.inbox('you')).filter((item) => item.kind === 'notice');
    expect(notices.length).toBeGreaterThanOrEqual(2);
    const state = JSON.parse(
      readFileSync(hookStateFile(home, { name: 'echo', project: null }), 'utf8'),
    ) as { count: number };
    expect(state.count).toBe(2);
  });

  it("a project's step sees only rows labelled with its project", async () => {
    const { home, ledger, run } = await kit();
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    await ok(home, ['project', 'add', 'other', projectFolder(home, 'other')]);
    writePart(path.dirname(projectModsDir(home, 'acme', 'hook')), 'acme-tell', {
      kind: 'hook',
      code: TELL,
    });
    await run();
    const acme = await doneGoal(home, 'an acme goal', ['--project', 'acme']);
    await doneGoal(home, 'another goal', ['--project', 'other']);
    await doneGoal(home, 'a goal with no project');
    const result = await run();
    expect(result.ran).toEqual(['acme/hook/acme-tell']);
    expect(await messagesFromSteps(ledger)).toEqual([
      { text: `step saw goal.done ${acme}`, actor: 'mod:hooks/acme-tell' },
    ]);
  });

  it('a step that throws three times in a row is switched off and its maker told (FR-04.16)', async () => {
    const { home, ledger, run, log } = await kit();
    writePart(home, 'broken', {
      kind: 'hook',
      code: "export function after() { throw new Error('the step broke'); }\n",
    });
    await run();
    for (const n of [1, 2, 3]) {
      await doneGoal(home, `goal ${n}`);
      await run();
    }
    const [off] = await ledger.history({ type: MOD_EVENTS.rolledBack });
    expect(off?.body).toMatchObject({ kind: 'hook', name: 'broken', maker: 'you' });
    expect((await ledger.inbox('you')).some((item) => item.kind === 'alert')).toBe(true);
    expect(log.some((line) => line.includes('step hook/broken failed'))).toBe(true);
    // Switched off: the next goal feeds it nothing.
    await doneGoal(home, 'goal 4');
    expect((await run()).fed).toBe(0);
  });

  it('a step can only return data: a command it asks for is refused as a bad result (ADR-0009)', async () => {
    const { home, ledger, run } = await kit();
    writePart(home, 'grabby', {
      kind: 'hook',
      code: `export function after() {
  return { actions: [{ type: 'command', argv: ['limit', 'remove', 'ana', 'max_effort'] }] };
}
`,
    });
    await run();
    await doneGoal(home, 'a goal');
    const result = await run();
    expect(result.failed).toEqual(['hook/grabby']);
    expect(await ledger.history({ type: 'limit.removed' })).toEqual([]);
    expect((await ledger.history({})).filter((row) => row.actor.startsWith('mod:hooks/'))).toEqual(
      [],
    );
  });

  it('--safe runs no step (FR-04.15)', async () => {
    const { home, ledger, run } = await kit({ safe: true });
    writePart(home, 'tell', { kind: 'hook', code: TELL });
    await run();
    await doneGoal(home, 'a goal');
    expect(await run()).toEqual({ ran: [], fed: 0, failed: [] });
    expect(await messagesFromSteps(ledger)).toEqual([]);
    expect(existsSync(path.join(home, 'mods-state', 'hooks', 'tell'))).toBe(false);
  });

  it('the daemon runs steps each cycle, and catches up on goals done while it was off', async () => {
    const home = await folder();
    writePart(home, 'tell', { kind: 'hook', code: TELL });
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 200 },
    };
    const start = async (): Promise<{ daemon: Daemon; ledger: Ledger; host: ModHost }> => {
      const ledger = await core(home);
      const host = new ModHost({ env: { ...process.env } });
      const daemon = await Daemon.start({
        home,
        homedir: homedir(),
        env: process.env,
        ledger,
        host,
        loader: new PartsLoader({ home, guard: new LedgerGuard(ledger, home) }),
        settings: () => Promise.resolve(settings),
        log: () => undefined,
      });
      return { daemon, ledger, host };
    };
    const stop = async (one: { daemon: Daemon; ledger: Ledger; host: ModHost }) => {
      await one.daemon.stop('the test ended');
      await one.host.stop();
      await one.ledger.close();
    };
    const until = async (count: number, ledger: Ledger): Promise<void> => {
      const end = Date.now() + 60_000;
      while ((await messagesFromSteps(ledger)).length < count) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${count} message(s)`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    let running = await start();
    cleanups.push(() => stop(running));
    // The first cycle loads the step and starts its cursor where history is: wait for it, however
    // long a cycle takes under a full test run.
    const end = Date.now() + 60_000;
    while ((await running.ledger.cursor('hook:hook/tell')) === undefined) {
      if (Date.now() > end) throw new Error("timed out waiting for the step's cursor");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const first = await doneGoal(home, 'while it runs');
    running.daemon.poke();
    await until(1, running.ledger);
    await stop(running);
    cleanups.pop();
    const offline = await doneGoal(home, 'while it is off');
    running = await start();
    cleanups.push(() => stop(running));
    await until(2, running.ledger);
    expect((await messagesFromSteps(running.ledger)).map((one) => one.text)).toEqual([
      `step saw goal.done ${first}`,
      `step saw goal.done ${offline}`,
    ]);
  }, 120_000);
});
