// P06 phase 5: the launcher (ADR-0019, ADR-0020, FR-11.11, FR-11.28; P06 points 0.13 and 0.14):
// every agent runs under a launcher holding a pipe to its serving process, which ends the agent's
// tree when the pipe closes or the heartbeat stops; the awake clock; the launcher recorded with the
// run, for the tree walk and the leftovers. The runner's own end reasons under the launcher are
// runtime.test.ts's, unchanged.
import { execFile, spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, localCaller, type RunIdentity } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { CALL_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { PIPE_INTERFACE } from '../src/pipe/protocol.js';
import { PipeServer } from '../src/pipe/server.js';
import { AwakeClock, AwakeDeadline } from '../src/proc/awake.js';
import { endLeftoverRuns } from '../src/runs/leftovers.js';
import { tokenForTurn } from '../src/runs/token.js';
import { BIN, REPO_DIR, identify, processesGone, tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

const FIXTURES = path.join(REPO_DIR, 'test', 'fixtures');
const HANG = path.join(FIXTURES, 'hang-tree.mjs');

const open: { ledger: Ledger; pipe?: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, pipe } of open.splice(0)) {
    await pipe?.stop();
    await ledger.close();
  }
});

async function served(
  options: Parameters<typeof PipeServer.start>[0] extends infer O ? Partial<O> : never = {},
) {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const pipe = await PipeServer.start({ ledger, ...options });
  open.push({ ledger, pipe });
  return { home, ledger, pipe };
}

describe('the awake clock (P06 point 0.14, FR-11.23)', () => {
  it('adds at most one 15 s tick for an hour asleep, so a turn keeps its time limit', () => {
    let now = 0;
    const clock = new AwakeClock(() => now);
    now += 4_000;
    expect(clock.tick()).toBe(4_000);
    const limit = new AwakeDeadline(clock, 60_000);
    now += 3_600_000;
    expect(clock.tick()).toBe(19_000);
    expect(limit.left()).toBe(45_000);
    for (let n = 0; n < 9; n++) {
      now += 5_000;
      clock.tick();
    }
    expect(limit.left()).toBe(0);
    limit.renew();
    expect(limit.left()).toBe(60_000);
  });
});

describe('the launcher (ADR-0020, FR-11.28, P06 point 0.13)', () => {
  it('answers only a handle its pipe gave out', async () => {
    const { pipe } = await served();
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(pipe.address, () => {
        socket.write(
          `${JSON.stringify({ v: PIPE_INTERFACE, type: 'hello', handle: 'made-up', pid: process.pid, startedAt: Date.now() })}\n`,
        );
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (text += chunk));
      socket.on('close', () => resolve(text));
      socket.on('error', reject);
    });
    expect(JSON.parse(reply)).toMatchObject({ type: 'refused' });
  });

  it('runs turns as told, relays their lines, and ends with its agent when told to', async () => {
    const { pipe } = await served();
    const launcher = await pipe.launch('a-run');
    const lines: string[] = [];
    const first = await launcher.turn({
      program: process.execPath,
      args: ['-e', 'console.log("one"); console.error("two"); process.exit(3)'],
      env: { ...process.env } as Record<string, string>,
      cwd: tempDir(),
      stdin: '',
      timeoutMs: 10_000,
      startTimeoutMs: 10_000,
      onLine: (stream, line) => lines.push(`${stream}:${line}`),
    });
    expect(first).toMatchObject({ code: 3, stdout: 'one\n', stderr: 'two\n', timedOut: false });
    expect(first.pid).toBeGreaterThan(0);
    expect(lines).toEqual(['out:one', 'err:two']);
    // The next turn of the same run is its next message.
    const second = await launcher.turn({
      program: process.execPath,
      args: ['-e', 'process.stdin.pipe(process.stdout)'],
      env: { ...process.env } as Record<string, string>,
      cwd: tempDir(),
      stdin: 'hello again\n',
      timeoutMs: 10_000,
      startTimeoutMs: 10_000,
    });
    expect(second).toMatchObject({ code: 0, stdout: 'hello again\n' });
    let child = 0;
    const hanging = launcher.turn({
      program: process.execPath,
      args: [HANG],
      env: { ...process.env } as Record<string, string>,
      cwd: tempDir(),
      stdin: '',
      timeoutMs: 60_000,
      startTimeoutMs: 10_000,
      onLine: (_stream, line) => (child = (JSON.parse(line) as { child: number }).child),
    });
    await expect.poll(() => child, { timeout: 10_000 }).toBeGreaterThan(0);
    const tree = await identify([child, launcher.process.pid]);
    await launcher.end();
    // The turn ends with the launcher: its exit is reported, or the launcher is gone first.
    const result = await hanging;
    expect(result.lost === true || result.code !== 0).toBe(true);
    expect(await processesGone(tree)).toEqual([]);
  }, 30_000);

  it('ends its agent and the agent’s child when its heartbeat stops', async () => {
    const { pipe } = await served({ heartbeatMs: 0, heartbeatTimeoutMs: 1_500 });
    const launcher = await pipe.launch('a-run');
    let child = 0;
    let agent = 0;
    const turn = launcher.turn({
      program: process.execPath,
      args: [HANG],
      env: { ...process.env } as Record<string, string>,
      cwd: tempDir(),
      stdin: '',
      timeoutMs: 60_000,
      startTimeoutMs: 10_000,
      onStart: (pid) => (agent = pid),
      onLine: (_stream, line) => (child = (JSON.parse(line) as { child: number }).child),
    });
    await expect.poll(() => child, { timeout: 10_000 }).toBeGreaterThan(0);
    const tree = await identify([agent, child, launcher.process.pid]);
    const result = await turn;
    expect(result.lost === true || result.code !== 0).toBe(true);
    expect(await processesGone(tree)).toEqual([]);
  }, 30_000);

  it('ends the agent’s tree within seconds when its serving process is killed', async () => {
    const dir = tempDir();
    const serving = spawn(process.execPath, [path.join(FIXTURES, 'serving.mjs'), dir, HANG], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const facts: Record<string, number> = {};
    const lines = createInterface({ input: serving.stdout });
    lines.on('line', (line) => Object.assign(facts, JSON.parse(line) as Record<string, number>));
    await expect
      .poll(() => facts.child !== undefined && facts.agent !== undefined, { timeout: 15_000 })
      .toBe(true);
    const tree = await identify([facts.launcher!, facts.agent!, facts.child!]);
    expect(tree.every((one) => Number.isFinite(one.startedAt))).toBe(true);
    // Killed outright: nothing of it runs to clean up; the OS closes its pipe.
    if (process.platform === 'win32') {
      await new Promise((resolve) =>
        execFile('taskkill', ['/F', '/PID', String(serving.pid)], { windowsHide: true }, resolve),
      );
    } else {
      serving.kill('SIGKILL');
    }
    expect(await processesGone(tree, 10_000)).toEqual([]);
  }, 40_000);

  it('is recorded with the run; a tokenless call from under it is the run’s, and leftovers end it', async () => {
    const { home, ledger, pipe } = await served();
    const task = await ledger
      .as(localCaller())
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const run = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
      pipe: pipe.address,
      // A command that is gone, so the run is left behind once the call is done (`status` would
      // end it at once, so the call is `task`).
      holder: { pid: 999_999, startedAt: 1 },
    });
    const identity: RunIdentity = { run: run.id, task: task.id, runKind: 'check', turn: 1 };
    const { token } = await tokenForTurn(ledger, identity);
    pipe.open(token, identity);
    const launcher = await pipe.launch(run.id);
    const env = { ...process.env } as Record<string, string>;
    for (const name of Object.keys(env)) if (name.toUpperCase() === RUN_TOKEN_ENV) delete env[name];
    let recording: Promise<unknown> | undefined;
    const result = await launcher.turn({
      program: process.execPath,
      args: [path.join(FIXTURES, 'fake-agent.mjs'), BIN],
      env,
      cwd: home,
      stdin: `${JSON.stringify({ calls: [['task', task.id, '--debug', '--colony', home]], env })}\n`,
      timeoutMs: 60_000,
      startTimeoutMs: 30_000,
      onStart: (pid, startedAt) => {
        recording = ledger.recordProcess(run.id, 1, { pid, startedAt }, launcher.process);
      },
    });
    await recording;
    const [status] = JSON.parse(result.stdout) as { code: number; stderr: string }[];
    expect(status?.code, status?.stderr).toBe(0);
    expect(status?.stderr).toContain(`run ${run.id}'s agent process`);
    // A read knows it's the run's call and writes nothing (P20 phase 2).
    expect(await ledger.history({ type: CALL_EVENTS.attributed })).toEqual([]);
    expect((await ledger.run(run.id))?.launcher).toMatchObject({ pid: launcher.process.pid });
    // The launcher's still there; the run's command is gone, so the leftovers end both.
    const [running] = await identify([launcher.process.pid]);
    expect(Number.isFinite(running!.startedAt)).toBe(true);
    const ended = await endLeftoverRuns({ ledger, home });
    expect(ended.map((one) => one.id)).toEqual([run.id]);
    expect(await processesGone([running!])).toEqual([]);
  }, 60_000);
});
