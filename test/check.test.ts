// P04 phase 9: `antctl check`, `init` step 3 and healing (ADR-0017, ADR-0022, ADR-0025; FR-04.17,
// FR-15.16, FR-08.08, FR-08.18, FR-08.19, FR-08.23), with the fake agent tool: the test task on
// each tool's cheapest testable lane, a line per result, the task final and its session and folder
// gone after it; an unknown-flag failure pausing its lane until a test passes. P04 phase 10: your
// pause kept apart from an adapter pause, Ctrl+C ending the runs, a throw in one lane's test, and
// the test tasks assigned as the caller the ledger verified.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { QUOTA_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND, RUN_TOKEN_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { runChecks, type CheckResult } from '../src/runs/check.js';
import { RUNS_DIR } from '../src/runs/folder.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { localMinute } from '../src/ui/ago.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { identify, processesGone, tempDir, withoutAgentTools } from './helpers.js';
import { folder, type CliResult } from './work-helpers.js';

/** `antctl <argv> --colony <home>` in this process, with your environment and home folder. */
async function run(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd: home,
    homedir: homedir(),
  });
  return { code, stdout, stderr };
}

async function withLedgerAt<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

/** A folder with the fake tool, `ready` the lanes named (all by default), `disabled` the rest. */
async function fleet(ready: readonly string[] = FAKE_MODES) {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  await withLedgerAt(home, (ledger) =>
    ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({
        lane: `fake/${mode}`,
        state: ready.includes(mode) ? 'ready' : 'disabled',
        reason: 'a test',
      })),
    ),
  );
  return { home, sessions };
}

const laneState = (home: string, lane: string) =>
  withLedgerAt(home, async (ledger) => (await ledger.laneStates()).get(lane)?.state);

const checkTasks = (home: string) =>
  withLedgerAt(home, async (ledger) => {
    const tasks = await ledger.tasks({ kind: 'check' });
    return Promise.all(tasks.map(async (task) => ({ ...task, runs: await ledger.runs(task.id) })));
  });

const runFolders = (home: string) => readdirSync(path.join(home, RUNS_DIR));

describe('antctl check (FR-04.17, FR-15.16)', () => {
  it("tests the tool's cheapest lane, records the task, and leaves no session or folder behind", async () => {
    const { home, sessions } = await fleet();
    // Something of yours in the tool's folder stays.
    writeFileSync(path.join(sessions, 'yours.json'), '{}');
    const result = await run(home, ['check']);
    expect(result.code, result.stderr).toBe(EXIT.ok);
    const lines = result.stdout.trim().split('\n');
    // The fake lanes list no effort levels, so the test asks for low and uses none.
    expect(lines).toEqual([
      'testing 1 lane(s) with a tiny test task: fake/report',
      expect.stringMatching(
        /^passed {3}fake\/report: check passed in \d+ s, low effort \(used none\)$/,
      ),
    ]);
    const [task] = await checkTasks(home);
    expect(task).toMatchObject({ kind: 'check', lane: 'fake/report', state: 'done' });
    expect(task?.assigner).toBe('local');
    // A check's test task is the one kind of task that belongs to no goal (FR-09.03).
    expect(task?.goal).toBeNull();
    expect(task?.runs).toEqual([
      expect.objectContaining({ kind: 'check', endReason: 'report', effort: 'low' }),
    ]);
    // Final: its folder is gone, and only its own session left the tool's folder.
    expect(runFolders(home)).toEqual([]);
    expect(readdirSync(sessions)).toEqual(['yours.json']);
  });

  it('prints JSON with --json, asks for another effort with --effort, and refuses a bad one', async () => {
    const { home } = await fleet();
    const result = await run(home, ['check', '--effort', 'high', '--json']);
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(JSON.parse(result.stdout)).toEqual([
      expect.objectContaining({
        tool: 'fake',
        lane: 'fake/report',
        result: 'passed',
        effort: 'high',
        effortUsed: null,
      }),
    ]);
    const [task] = await checkTasks(home);
    expect(task?.runs[0]?.effort).toBe('high');
    const bad = await run(home, ['check', '--effort', 'huge']);
    expect(bad.code).toBe(EXIT.usage);
    expect(bad.stderr).toMatch(/--effort huge isn't a level; use one of low, medium/);
    const both = await run(home, ['check', '--lane', 'fake/report', '--all-lanes']);
    expect(both.code).toBe(EXIT.usage);
  });

  it('tests the lane asked for, or every testable lane; a printed report fails the check', async () => {
    const { home } = await fleet(['report', 'print-report']);
    const one = await run(home, ['check', '--lane', 'fake/print-report']);
    expect(one.code).toBe(EXIT.failed);
    expect(one.stdout).toMatch(
      /^failed {3}fake\/print-report: the report was only printed, not handed in with `antctl report`$/m,
    );
    expect(one.stderr).toMatch(/^error: check: 1 failed; see why on each line/);
    const all = await run(home, ['check', '--all-lanes']);
    expect(all.stdout).toMatch(
      /^testing 2 lane\(s\) with a tiny test task: fake\/report, fake\/print-report$/m,
    );
    expect(all.stdout).toMatch(/^passed {3}fake\/report: /m);
    expect(all.stdout).toMatch(/^failed {3}fake\/print-report: /m);
    // Every check task is final; a printed `done` report makes the task done, yet fails the check.
    expect((await checkTasks(home)).map((task) => task.state)).toEqual(['done', 'done', 'done']);
    const unknown = await run(home, ['check', '--lane', 'fake/nope']);
    expect(unknown.code).toBe(EXIT.failed);
    expect(unknown.stderr).toMatch(/there's no lane named "fake\/nope"/);
  });

  it('skips a tool with no lane ready, and a lane whose pool is out of quota, with the reset time', async () => {
    const { home } = await fleet(['limit']);
    // On your own clock, whatever the machine's zone.
    const reset = `pool fake-plan is out of quota until ${localMinute('2030-01-01T00:00:00Z')}`;
    const limited = await run(home, ['check']);
    expect(limited.code, limited.stderr).toBe(EXIT.ok);
    expect(limited.stdout.split('\n')).toContain(
      `skipped  fake/limit: lane not ready: it hit its limit (You've hit your limit); ${reset}`,
    );
    const again = await run(home, ['check']);
    expect(again.stdout.trim()).toBe(`skipped  fake/limit: lane not ready: ${reset}`);
    const none = await fleet([]);
    const disabled = await run(none.home, ['check']);
    expect(disabled.stdout.trim()).toMatch(/^skipped {2}fake\/report: lane not ready: disabled/);
    expect(await checkTasks(none.home)).toEqual([]);
  });

  it('--all-lanes on an out pool past its reset starts one probe, not one per lane (FR-13.18, FR-04.17, R02 E)', async () => {
    const { home } = await fleet(['report', 'print-report', 'secret']);
    // The pool went out, and its reset has passed; the tool gives no quota report of its own.
    await withLedgerAt(home, (ledger) =>
      ledger.setPool({
        pool: 'fake-plan',
        event: QUOTA_EVENTS.threshold,
        state: 'out',
        lanes: FAKE_MODES.map((mode) => `fake/${mode}`),
        until: '2000-01-01T00:00:00.000Z',
      }),
    );
    expect(await laneState(home, 'fake/report')).toBe('out-of-quota');
    const result = await run(home, ['check', '--all-lanes', '--json']);
    const results = JSON.parse(result.stdout) as CheckResult[];
    expect(results).toHaveLength(3);
    // One run went through as the pool's probe; the other lanes waited for it, with the reason.
    const probed = results.filter((one) => one.run !== undefined);
    expect(probed).toHaveLength(1);
    const probe = probed[0]!;
    const others = results.filter((one) => one !== probe);
    for (const other of others) {
      expect(other).toMatchObject({ result: 'skipped' });
      expect(other.why).toMatch(
        new RegExp(
          `^lane not ready: .*pool fake-plan is probing, and run ${probe.run} is its one run`,
        ),
      );
    }
    const tasks = await checkTasks(home);
    expect(tasks).toHaveLength(3);
    expect(tasks.flatMap((task) => task.runs).map((one) => one.id)).toEqual([probe.run]);
    // Each task is final, and no folder is left behind.
    for (const task of tasks) expect(['done', 'failed']).toContain(task.state);
    expect(runFolders(home)).toEqual([]);
    // The probe worked: the pool is back, and so are its lanes.
    await withLedgerAt(home, async (ledger) => {
      expect((await ledger.poolStates()).get('fake-plan')).toMatchObject({
        state: 'ready',
        probeRun: null,
      });
      const [reset] = await ledger.history({ type: QUOTA_EVENTS.reset });
      expect(reset?.body).toMatchObject({ pool: 'fake-plan', via: 'run', run: probe.run });
      const probings = await ledger.history({ type: QUOTA_EVENTS.probing });
      expect(probings.length).toBeGreaterThanOrEqual(1);
    });
    for (const mode of ['report', 'print-report', 'secret']) {
      expect(await laneState(home, `fake/${mode}`)).toBe('ready');
    }
  });

  it('starts at most tool_start_rate tests a minute', async () => {
    const { home } = await fleet(['report', 'print-report', 'silent']);
    let now = Date.parse('2026-12-09T12:00:00.000Z');
    const waits: number[] = [];
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    try {
      const results = await runChecks(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: {
            ...DEFAULT_SETTINGS,
            runs: { ...DEFAULT_SETTINGS.runs, toolStartRate: 2, reportRedos: 0 },
          },
          ledger,
          host,
          receiver: pipe,
          loader: new PartsLoader({ home }),
          caller: resolveCaller({}),
          clock: () => now,
          sleep: (ms) => {
            waits.push(ms);
            now += ms;
            return Promise.resolve();
          },
        },
        { allLanes: true },
      );
      expect(results).toHaveLength(3);
      expect(waits).toEqual([60_000]);
    } finally {
      await pipe.stop();
      await host.stop();
      await ledger.close();
    }
  });

  it('assigns its test tasks as the caller the ledger verified: a run calling it is refused as that run (P04 phase 10)', async () => {
    const { home } = await fleet(['report']);
    // A run on its turn, which this process serves.
    const { token, running } = await withLedgerAt(home, async (ledger) => {
      const task = await ledger
        .as(resolveCaller({}))
        .createTask({ kind: 'check', title: 'check fake/report', lane: 'fake/report' });
      const started = await ledger.startRun({
        task: task.id,
        lane: 'fake/report',
        kind: 'check',
        why: 'w',
        effort: 'low',
      });
      const identity = { run: started.id, task: task.id, runKind: 'check' as const, turn: 1 };
      return { ...(await tokenForTurn(ledger, identity)), running: started.id };
    });
    const result = await run(home, ['check'], { ...process.env, [RUN_TOKEN_ENV]: token });
    expect(result.code).toBe(EXIT.failed);
    expect(result.stdout).toMatch(
      /^failed {3}fake\/report: the test failed: a check run can't create a task$/m,
    );
    await withLedgerAt(home, async (ledger) => {
      const [refused] = await ledger.history({ type: WORK_EVENTS.runRefused });
      expect(refused).toMatchObject({
        actor: 'core',
        body: { run: running, attempted: 'create a task' },
      });
      // No test task was made: the run's own task is the only one.
      expect(await ledger.tasks({ kind: 'check' })).toHaveLength(1);
    });
  });
});

describe('healing (FR-08.18, FR-08.19)', () => {
  it('pauses a lane on an unknown flag; a passing test on any lane of the tool turns it back on', async () => {
    const { home } = await fleet();
    const failed = await run(home, ['check', '--lane', 'fake/fail']);
    expect(failed.code).toBe(EXIT.failed);
    expect(failed.stdout).toMatch(
      /^failed {3}fake\/fail: adapter-failure: error: unexpected argument '--frob' found; the lane is paused until a test/m,
    );
    expect(await laneState(home, 'fake/fail')).toBe('paused');
    // Every lane of its tool, since they share its adapter (R02 B5).
    expect(await laneState(home, 'fake/report')).toBe('paused');
    expect(runFolders(home)).toEqual([]);
    // A lane you paused stays paused.
    expect((await run(home, ['lane', 'pause', 'fake/hang'])).code).toBe(EXIT.ok);
    const status = await run(home, ['status', '--lanes']);
    expect(status.stdout).toMatch(/fake\/fail +paused/);

    const passed = await run(home, ['check']);
    expect(passed.code, passed.stderr).toBe(EXIT.ok);
    expect(passed.stdout).toMatch(
      /^passed {3}fake\/report: check passed in \d+ s, .*; turned back on: .*fake\/fail/m,
    );
    expect(await laneState(home, 'fake/fail')).toBe('ready');
    expect(await laneState(home, 'fake/hang')).toBe('paused');
  });

  it('tests a lane an adapter failure paused, and leaves one you paused out', async () => {
    const { home } = await fleet(['fail']);
    await run(home, ['check']);
    expect(await laneState(home, 'fake/fail')).toBe('paused');
    // Still testable: the check runs it again (and it fails again).
    const again = await run(home, ['check']);
    expect(again.stdout).toMatch(/^failed {3}fake\/fail: adapter-failure/m);
    expect((await run(home, ['lane', 'resume', 'fake/fail'])).code).toBe(EXIT.ok);
    expect((await run(home, ['lane', 'pause', 'fake/fail'])).code).toBe(EXIT.ok);
    const yours = await run(home, ['check', '--lane', 'fake/fail']);
    expect(yours.stdout).toMatch(
      new RegExp(
        `^skipped {2}fake/fail: lane not ready: paused with \`${COMMAND} lane pause\``,
        'm',
      ),
    );
  });
});

describe('your pause over an adapter pause (FR-08.08, P04 phase 10)', () => {
  it('is recorded, survives a passing check, and goes only with lane resume', async () => {
    const { home } = await fleet();
    await run(home, ['check', '--lane', 'fake/fail']);
    expect(await laneState(home, 'fake/fail')).toBe('paused');
    // Your pause is written although an adapter failure paused the lane already.
    expect((await run(home, ['lane', 'pause', 'fake/fail'])).stdout).toMatch(
      /^paused fake\/fail: /,
    );
    const skipped = await run(home, ['check', '--lane', 'fake/fail']);
    expect(skipped.stdout).toMatch(/^skipped {2}fake\/fail: lane not ready: paused with /m);
    const passed = await run(home, ['check']);
    expect(passed.code, passed.stderr).toBe(EXIT.ok);
    expect(passed.stdout).not.toMatch(/turned back on: .*fake\/fail/);
    expect(await laneState(home, 'fake/fail')).toBe('paused');
    const pauses = await withLedgerAt(
      home,
      async (ledger) => (await ledger.laneStates()).get('fake/fail')?.pauses,
    );
    expect(pauses).toEqual(['you']);
    expect((await run(home, ['lane', 'resume', 'fake/fail'])).stdout).toMatch(/it is ready again/);
    expect(await laneState(home, 'fake/fail')).toBe('ready');
  });
});

/** Waits until `found` gives something, for up to 15 s. */
async function until<T>(found: () => T | undefined): Promise<T> {
  // Up to 40 s: under a full test run the hanging tool can take long to start.
  for (let tries = 0; tries < 400; tries++) {
    const value = found();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('waited 40 s for it');
}

describe('stopping and throwing (FR-11.11, FR-04.17, FR-09.10; P04 phase 10)', () => {
  it('Ctrl+C during check kills the turn, ends its run interrupted with its token, and cleans up', async () => {
    const { home, sessions } = await fleet(['hang']);
    let stop: ((signal: NodeJS.Signals) => void) | undefined;
    let stdout = '';
    let stderr = '';
    const checking = main(['check', '--lane', 'fake/hang', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: process.env,
      cwd: home,
      homedir: homedir(),
      signals: (handler) => {
        stop = handler;
        return () => (stop = undefined);
      },
    });
    // The hanging tool has started a child of its own, and written its pid in the task's folder.
    const grandchild = await until(() => {
      for (const task of existsSync(path.join(home, RUNS_DIR)) ? runFolders(home) : []) {
        const file = path.join(home, RUNS_DIR, task, 'grandchild.pid');
        if (existsSync(file)) return Number(readFileSync(file, 'utf8'));
      }
      return undefined;
    });
    expect(readdirSync(sessions)).toHaveLength(1);
    const [tree] = await identify([grandchild]);
    stop!('SIGINT');
    const code = await checking;
    expect(code, stderr).toBe(EXIT.interrupted);
    expect(stdout).toMatch(
      /^skipped {2}fake\/hang: the check was stopped; the run ended interrupted$/m,
    );
    expect(stderr).toMatch(/^stopping \(SIGINT\): ending the test tasks' runs and cleaning up$/m);
    expect(stderr).toMatch(/error: stopped \(SIGINT\) before the check finished/);
    expect(stop).toBeUndefined();
    const [task] = await checkTasks(home);
    expect(task?.state).toBe('failed');
    expect(task?.runs).toEqual([expect.objectContaining({ endReason: 'interrupted' })]);
    // Its token ended with it, its lane isn't blamed, and nothing is left behind.
    const live = await withLedgerAt(home, async (ledger) => {
      const issued = await ledger.history({ type: WORK_EVENTS.tokenIssued });
      const revoked = await ledger.history({ type: WORK_EVENTS.tokenRevoked });
      return issued.length - revoked.length;
    });
    expect(live).toBe(0);
    expect(await laneState(home, 'fake/hang')).toBe('ready');
    expect(runFolders(home)).toEqual([]);
    expect(readdirSync(sessions)).toEqual([]);
    expect(await processesGone([tree!], 40_000)).toEqual([]);
  }, 90_000);

  it('starts no test still waiting for its turn once stopped', async () => {
    // In lanes.toml's order: the hanging lane starts first, the other waits for its turn.
    const { home } = await fleet(['hang', 'env']);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    const stop = new AbortController();
    try {
      const checking = runChecks(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: { ...DEFAULT_SETTINGS, runs: { ...DEFAULT_SETTINGS.runs, toolStartRate: 1 } },
          ledger,
          host,
          receiver: pipe,
          loader: new PartsLoader({ home }),
          caller: resolveCaller({}),
          signal: stop.signal,
          // The second test waits a minute for its turn, or until the check is stopped.
          sleep: () =>
            new Promise((resolve) => stop.signal.addEventListener('abort', () => resolve())),
        },
        { allLanes: true },
      );
      await until(() => {
        for (const task of existsSync(path.join(home, RUNS_DIR)) ? runFolders(home) : []) {
          if (existsSync(path.join(home, RUNS_DIR, task, 'grandchild.pid'))) return true;
        }
        return undefined;
      });
      stop.abort('SIGINT');
      const results = await checking;
      expect(results.map((result) => [result.lane, result.result, result.why])).toEqual([
        ['fake/env', 'skipped', 'the check was stopped before this test started'],
        ['fake/hang', 'skipped', 'the check was stopped; the run ended interrupted'],
      ]);
      expect((await ledger.tasks({ kind: 'check' })).map((task) => task.lane)).toEqual([
        'fake/hang',
      ]);
    } finally {
      await pipe.stop();
      await host.stop();
      await ledger.close();
    }
  });

  it("goes on with the other lanes when one lane's test throws, and pauses none", async () => {
    const { home } = await fleet(['report', 'print-report']);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    try {
      const results = await runChecks(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: DEFAULT_SETTINGS,
          ledger,
          host,
          receiver: pipe,
          loader: new PartsLoader({ home }),
          caller: resolveCaller({}),
          // A fault nobody planned for, in one lane's run only.
          beforeStart: async (dirs) => {
            const task = await ledger.task(path.basename(dirs.dir));
            if (task?.lane === 'fake/print-report') throw new Error('the disk is full');
          },
        },
        { allLanes: true },
      );
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ lane: 'fake/report', result: 'passed' }),
          expect.objectContaining({
            lane: 'fake/print-report',
            result: 'failed',
            why: 'the test failed: the disk is full',
          }),
        ]),
      );
      // Its run ended all the same, its task is final, and no lane was paused.
      const tasks = await ledger.tasks({ kind: 'check' });
      const thrown = tasks.find((task) => task.lane === 'fake/print-report')!;
      expect(thrown.state).toBe('failed');
      expect(await ledger.runs(thrown.id)).toEqual([
        expect.objectContaining({ state: 'ended', endReason: 'interrupted' }),
      ]);
      const states = await ledger.laneStates();
      expect([states.get('fake/report')?.state, states.get('fake/print-report')?.state]).toEqual([
        'ready',
        'ready',
      ]);
      expect(runFolders(home)).toEqual([]);
    } finally {
      await pipe.stop();
      await host.stop();
      await ledger.close();
    }
  });
});

describe('init step 3 (FR-15.16; R05 decision 4)', () => {
  it('runs no test task without a yes: none with no terminal, one with --check, none with --no-check', async () => {
    const home = path.join(tempDir(), 'fleet');
    // The fake adapter is the only agent tool init can find.
    mkdirSync(home);
    const { sessions } = addFakeTool(home);
    rmSync(path.join(home, 'lanes.toml'));
    const env = withoutAgentTools(process.env);
    const first = await run(home, ['init'], env);
    expect(first.code, first.stderr).toBe(EXIT.ok);
    expect(first.stdout).not.toMatch(/test task/);
    expect(first.stdout).toMatch(/^ready: `antctl` opens the UI/m);
    expect(await checkTasks(home)).toHaveLength(0);

    const result = await run(home, ['init', '--check'], env);
    expect(result.code, result.stderr).toBe(EXIT.ok);
    const lines = result.stdout.trim().split('\n');
    expect(lines.slice(-3)).toEqual([
      'testing 1 lane(s) with a tiny test task: fake/report',
      expect.stringMatching(/^passed {3}fake\/report: check passed in \d+ s, low effort/),
      'test tasks: 1 passed',
    ]);
    expect(existsSync(path.join(home, RUNS_DIR))).toBe(true);
    expect(runFolders(home)).toEqual([]);
    expect(readdirSync(sessions)).toEqual([]);

    const quiet = await run(home, ['init', '--no-check'], env);
    expect(quiet.code, quiet.stderr).toBe(EXIT.ok);
    expect(quiet.stdout).toMatch(/^no test task run; `antctl check` runs one on each agent tool$/m);
    expect(await checkTasks(home)).toHaveLength(1);
  }, 120_000);

  it('in your terminal asks which tools you use, switches the others off, and tests only on a yes (R05 M1)', async () => {
    const home = path.join(tempDir(), 'fleet');
    mkdirSync(home);
    addFakeTool(home);
    addFakeTool(home, { tool: 'other' });
    rmSync(path.join(home, 'lanes.toml'));
    const env = withoutAgentTools(process.env);
    const answers = ['2', 'y'];
    let stdout = '';
    let stderr = '';
    const code = await main(['init', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env,
      cwd: home,
      homedir: homedir(),
      isTerminal: true,
      readLine: () => Promise.resolve(answers.shift()),
    });
    expect(code, stderr).toBe(EXIT.ok);
    expect(stdout.split('\n').slice(0, 3)).toEqual([
      'checking this machine… ok',
      'checking your agent tools… 2 found: Tool fake and Tool other',
      `setting up ${home}… done (${FAKE_MODES.length * 2} models)`,
    ]);
    expect(stderr).toContain('Which of these agent tools do you use? Only those get work.');
    expect(stderr).toMatch(
      /Run a tiny test task on it to see it work\? It uses a little of your plan\. \[y\/N\]/,
    );
    expect(stdout).toContain(
      'switched off: Tool fake (`antctl lane resume <tool>` switches one on)',
    );
    expect(stdout).toContain('testing 1 lane(s) with a tiny test task: other/report');
    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    try {
      const states = await ledger.laneStates();
      expect(states.get('fake/report')?.state).toBe('paused');
      expect(states.get('other/report')?.state).toBe('ready');
    } finally {
      await ledger.close();
    }
    expect(await checkTasks(home)).toHaveLength(1);

    // No to the test: none runs. `--tools all` switches every tool back on.
    const again = await main(['init', '--colony', home, '--tools', 'all'], {
      stdout: () => undefined,
      stderr: () => undefined,
      env,
      cwd: home,
      homedir: homedir(),
      isTerminal: true,
      readLine: () => Promise.resolve('n'),
    });
    expect(again).toBe(EXIT.ok);
    expect(await checkTasks(home)).toHaveLength(1);
    const after = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    try {
      expect((await after.laneStates()).get('fake/report')?.state).toBe('ready');
    } finally {
      await after.close();
    }

    // A tool that became ready since is asked about alone (FR-15.25); --json asks nothing and
    // prints one object (FR-15.27).
    // Only its adapter: made in another folder, then copied in.
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, 'lanes.toml'), '');
    addFakeTool(elsewhere, { tool: 'third' });
    cpSync(path.join(elsewhere, 'adapters', 'third'), path.join(home, 'adapters', 'third'), {
      recursive: true,
    });
    let asked = '';
    const third = await main(['init', '--colony', home, '--no-check'], {
      stdout: () => undefined,
      stderr: (text) => void (asked += text),
      env,
      cwd: home,
      homedir: homedir(),
      isTerminal: true,
      readLine: () => Promise.resolve('n'),
    });
    expect(third).toBe(EXIT.ok);
    expect(asked).toContain('Tool third is ready now. Do you use it?');
    expect(asked).not.toContain('Which of these');
    let printed = '';
    const json = await main(['init', '--colony', home, '--json'], {
      stdout: (text) => void (printed += text),
      stderr: () => undefined,
      env,
      cwd: home,
      homedir: homedir(),
      isTerminal: true,
      readLine: () => Promise.reject(new Error('asked')),
    });
    expect(json).toBe(EXIT.ok);
    const shown = JSON.parse(printed) as { tools: { tool: string; on: boolean }[]; tests: null };
    expect(shown.tests).toBeNull();
    expect(shown.tools.filter((tool) => tool.tool.match(/^(fake|other|third)$/))).toEqual([
      expect.objectContaining({ tool: 'fake', on: true }),
      expect.objectContaining({ tool: 'other', on: true }),
      expect.objectContaining({ tool: 'third', on: false }),
    ]);
  }, 120_000);
});
