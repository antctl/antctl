// P07 phase 5: the daemon's terminals (FR-11.03, FR-11.11, FR-11.12, FR-11.28; ADR-0019, ADR-0026;
// P07 points 0.3 and 0.7). Against the fake `hc`: the dispatcher starts a person's run in a
// terminal labelled with the person and task; a message reaches its next turn with nothing sent to
// the terminal; the daemon stopping ends its runs; killing it leaves no agent, and the next start
// ends the run `interrupted`, removes its terminal and records both, then runs the task again; a
// live terminal with no run is ended and removed at start, one taken over by hand and another
// folder's are never touched; `status` looks at this folder's terminals too.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { Daemon } from '../src/daemon/daemon.js';
import { ModHost } from '../src/host/client.js';
import { DAEMON_EVENTS, WORK_EVENTS, type Ledger, type RunRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { SETTINGS_FILE } from '../src/name.js';
import { killTree } from '../src/proc/kill.js';
import { runDirs } from '../src/runs/folder.js';
import { reconcileColony } from '../src/runs/reconcile.js';
import { folderLabel } from '../src/runtime/herdr/runtime.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { BIN, processesGone, tempDir } from './helpers.js';
import { fakeHerdr, type FakeHerdr } from './herdr-helpers.js';
import { cli, folder } from './work-helpers.js';

/** A daemon in this process, in Herdr: only pokes and run ends wake it, never the clock. */
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runtime: 'herdr',
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 600_000, wakeWindowMs: 0 },
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until<T>(what: string, check: () => Promise<T | undefined | false>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

interface Fleet {
  home: string;
  goal: string;
  ledger: Ledger;
  herdr: FakeHerdr;
}

/** A folder with the fake tool ready, ana on `fake/wait-go`, a goal, and a fake Herdr. */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/wait-go']);
  const goal = await addGoal(home, ['keep going']);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  const herdr = await fakeHerdr();
  return { home, goal, ledger, herdr };
}

/** A daemon in this process that finds the fake `hc`; its log lines. */
async function daemonHere(f: Fleet): Promise<{ daemon: Daemon; log: string[] }> {
  const log: string[] = [];
  const host = new ModHost({ env: { ...process.env } });
  const daemon = await Daemon.start({
    home: f.home,
    homedir: homedir(),
    env: f.herdr.env,
    ledger: f.ledger,
    host,
    loader: new PartsLoader({ home: f.home }),
    settings: () => Promise.resolve(SETTINGS),
    log: (line) => log.push(line),
  });
  cleanups.push(async () => {
    await daemon.stop('the test ended');
    await host.stop();
  });
  return { daemon, log };
}

function task(f: Fleet): Promise<string> {
  return assign(f.home, ['ana', '--goal', f.goal, '--task', 'go on', '--done-when', 'done']);
}

function agentRunning(f: Fleet, id: string): Promise<RunRow> {
  return until(`task ${id}'s agent`, async () =>
    (await f.ledger.runs(id)).find(
      (run) => run.state === 'running' && run.process !== null && run.terminal !== null,
    ),
  );
}

function ended(f: Fleet, run: string): Promise<RunRow> {
  return until(`run ${run}'s end`, async () => {
    const found = await f.ledger.run(run);
    return found?.state === 'ended' ? found : undefined;
  });
}

/** A live terminal holding an idle program, with `labels`. */
function holdTerminal(f: Fleet, name: string, labels: Record<string, string>) {
  return f.herdr.client.run({
    argv: [process.execPath, '-e', 'setTimeout(() => {}, 600000)'],
    cwd: tempDir(),
    env: {},
    name,
    labels,
    noParent: true,
    noNotify: true,
  });
}

describe("the daemon's runs in terminals (FR-11.03, FR-11.28)", () => {
  it('runs a person’s task in a labelled terminal; a message reaches its next turn with nothing sent to the terminal', async () => {
    const f = await fleet();
    await daemonHere(f);
    const id = await task(f);
    const run = await agentRunning(f, id);
    expect(run.runtime).toBe('herdr');
    const [terminal] = await f.herdr.client.list({ antctl: folderLabel(f.home) });
    expect(terminal?.address).toBe(run.terminal);
    expect(terminal?.name).toBe(`ac-ana-${id.slice(-8)}`);
    expect(terminal?.labels).toMatchObject({
      kind: 'task',
      person: 'ana',
      task: id.slice(-8),
      goal: f.goal.slice(-8),
      run: run.id,
    });
    await ok(f.home, ['message', 'ana', 'HELLO-THERE', '--task', id]);
    writeFileSync(path.join(runDirs(f.home, id).dir, 'go'), '');
    expect((await ended(f, run.id)).endReason).toBe('report');
    const turns = (await f.ledger.history({ type: 'run.turn' }))
      .map((row) => row.body as { run: string; prompt_kind: string; prompt: string })
      .filter((body) => body.run === run.id);
    expect(turns.map((turn) => turn.prompt_kind)).toEqual(['brief', 'message']);
    expect(turns[1]?.prompt).toContain('HELLO-THERE');
    // Nothing was ever typed into a terminal.
    const calls = await f.herdr.calls();
    expect(calls.filter((call) => /^terminal\.(send|keys)$/.test(call.method))).toEqual([]);
    // Its task is done, so its terminal is gone.
    expect((await f.ledger.task(id))?.state).toBe('done');
    await expect
      .poll(() => f.herdr.client.list({ antctl: folderLabel(f.home) }, true), {
        timeout: 10_000,
      })
      .toEqual([]);
  }, 90_000);

  it('stopping the daemon ends each terminal’s run and agent; the terminal stays while its task is open', async () => {
    const f = await fleet();
    const { daemon } = await daemonHere(f);
    const id = await task(f);
    const run = await agentRunning(f, id);
    await daemon.stop('SIGINT');
    expect((await f.ledger.run(run.id))?.endReason).toBe('interrupted');
    expect((await f.ledger.task(id))?.state).toBe('queued');
    expect(await processesGone([run.process!, run.launcher!])).toEqual([]);
    // Its launcher's pipe closes just before its process exits.
    await expect
      .poll(async () => (await f.herdr.client.get(run.terminal!)).state, { timeout: 10_000 })
      .toBe('finished');
  }, 90_000);
});

describe('a killed daemon and startup reconciliation with terminals (FR-11.11, FR-11.12)', () => {
  it('killing the daemon leaves no agent; the next start ends the run, removes its terminal, records both and runs the task again', async () => {
    const f = await fleet();
    const file = path.join(f.home, SETTINGS_FILE);
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replace(/^runtime = "auto"/m, 'runtime = "herdr"')
        .replace(/^cycle_seconds = \d+/m, 'cycle_seconds = 1'),
    );
    const id = await task(f);
    const child = spawn(process.execPath, [BIN, 'daemon', '--colony', f.home], {
      env: f.herdr.env,
      stdio: 'ignore',
      windowsHide: true,
    });
    cleanups.push(() => (child.pid === undefined ? Promise.resolve() : killTree(child.pid)));
    const run = await agentRunning(f, id);
    // Killed outright (TerminateProcess, as `taskkill /F`): its launcher sees the pipe close and
    // ends the agent's tree, and its terminal finishes.
    process.kill(child.pid!, 'SIGKILL');
    expect(await processesGone([run.process!, run.launcher!])).toEqual([]);
    await expect
      .poll(async () => (await f.herdr.client.get(run.terminal!)).state, { timeout: 10_000 })
      .toBe('finished');
    expect((await f.ledger.run(run.id))?.state).toBe('running');

    const { log } = await daemonHere(f);
    expect((await f.ledger.run(run.id))?.endReason).toBe('interrupted');
    const reconciled = (await f.ledger.history({ type: DAEMON_EVENTS.reconciled })).at(-1)!;
    expect(reconciled.body).toMatchObject({
      runs: [run.id],
      terminals: [
        {
          address: run.terminal,
          name: run.terminalName,
          run: run.id,
          what: 'removed',
          why: 'its run ended interrupted',
        },
      ],
    });
    expect(log.some((line) => /1 terminal\(s\) ended or removed/.test(line))).toBe(true);
    await expect(f.herdr.client.get(run.terminal!)).rejects.toMatchObject({ kind: 'not_found' });
    // The task's next run, in a terminal of its own, resumes the session and reports.
    const second = await until('a new run', async () => (await f.ledger.runs(id))[1]);
    expect((await ended(f, second.id)).endReason).toBe('report');
    expect(second.terminal ?? (await f.ledger.run(second.id))?.terminal).not.toBe(run.terminal);
    expect((await f.ledger.task(id))?.state).toBe('done');
  }, 120_000);

  it('ends and removes a live terminal no run accounts for; leaves one taken over and another folder’s', async () => {
    const f = await fleet();
    const other = folderLabel(path.join(tempDir(), 'another-fleet'));
    const stray = await holdTerminal(f, 'ac-stray', {
      antctl: folderLabel(f.home),
      run: '0190a000-0000-7000-8000-000000000000',
    });
    const taken = await holdTerminal(f, 'ac-taken', {
      antctl: folderLabel(f.home),
      taken: 'yes',
    });
    const theirs = await holdTerminal(f, 'ac-theirs', { antctl: other });
    await daemonHere(f);
    const reconciled = (await f.ledger.history({ type: DAEMON_EVENTS.reconciled })).at(-1)!;
    expect((reconciled.body as { terminals: unknown }).terminals).toEqual([
      {
        address: stray.address,
        name: 'ac-stray',
        run: null,
        what: 'killed',
        why: 'no run of this colony accounts for it',
      },
    ]);
    await expect(f.herdr.client.get(stray.address)).rejects.toMatchObject({ kind: 'not_found' });
    expect((await f.herdr.client.get(taken.address)).state).toBe('live');
    expect((await f.herdr.client.get(theirs.address)).state).toBe('live');
    const calls = await f.herdr.calls();
    const touched = calls
      .filter((call) => /^terminal\.(kill|rm|interrupt|label)$/.test(call.method))
      .map((call) => (call.params as { terminal: string }).terminal);
    expect(touched).not.toContain(taken.address);
    expect(touched).not.toContain(theirs.address);
  }, 60_000);
});

describe('reconciling looks at this folder’s terminals (P04 phase 10, FR-11.12, P20 phase 2)', () => {
  it('status leaves them; reconciling ends and removes a live terminal with no run and records it', async () => {
    const f = await fleet();
    const stray = await holdTerminal(f, 'ac-left', { antctl: folderLabel(f.home) });
    const theirs = await holdTerminal(f, 'ac-other', {
      antctl: folderLabel(path.join(tempDir(), 'another-fleet')),
    });
    const status = await cli(f.home, ['status'], f.herdr.env);
    expect(status.code, status.stderr).toBe(0);
    expect((await f.herdr.client.get(stray.address)).state).toBe('live');
    const done = await reconcileColony({
      ledger: f.ledger.as(coreCaller()),
      home: f.home,
      env: f.herdr.env,
      by: 'check',
    });
    expect(done.cleared).toEqual([
      expect.objectContaining({
        address: stray.address,
        name: 'ac-left',
        what: 'killed',
        why: 'no run of this colony accounts for it',
      }),
    ]);
    await expect(f.herdr.client.get(stray.address)).rejects.toMatchObject({ kind: 'not_found' });
    expect((await f.herdr.client.get(theirs.address)).state).toBe('live');
    const [row] = await f.ledger.history({ type: WORK_EVENTS.terminalsCleared });
    expect(row?.body).toMatchObject({
      by: 'check',
      terminals: [{ address: stray.address, what: 'killed' }],
    });
    expect(row?.actor).toBe('core');
  }, 60_000);
});
