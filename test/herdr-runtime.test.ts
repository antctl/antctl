// P07 phase 3: the launcher in a terminal (ADR-0019, ADR-0020, FR-11.03, FR-11.04, FR-11.28; P07
// points 0.4, 0.5 and 0.7). Against the fake `hc`: a fake agent in a terminal reports, fails, hangs
// and hits a limit with P04's end reasons; the terminal is started with the 0.4 argv, env, name and
// labels; the agent's environment holds nothing of the pane's; the screen shows the actions
// redacted and the OSC 7501 states; a typed line gets its note; a stopped run's terminal stays
// while its task is open and goes once it's final; a launch handle used twice or late is refused.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DetectPlanSchema } from '../src/adapters/contract.js';
import { coreCaller, localCaller } from '../src/cli/caller.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, WORK_EVENTS, type Ledger, type TaskRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { LAUNCH_HANDLE_ENV, SETTINGS_FILE } from '../src/name.js';
import { PIPE_INTERFACE } from '../src/pipe/protocol.js';
import { PipeServer } from '../src/pipe/server.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { RunStop } from '../src/runs/end.js';
import { TERMINAL_FOOTER, TERMINAL_NOTE } from '../src/runs/render.js';
import { runTask, type RunOutcome } from '../src/runs/runner.js';
import { HerdrRuntime, folderLabel, terminalName } from '../src/runtime/herdr/runtime.js';
import { NATIVE_PLACE, type LaunchPlace } from '../src/runtime/native.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { fakeHerdr, type FakeHerdr } from './herdr-helpers.js';
import { cli, folder } from './work-helpers.js';

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 5_000, startTimeoutMs: 5_000 },
};

/** A Herdr runtime that keeps its terminals after the run, so a test can read the screen. */
class KeptHerdr extends HerdrRuntime {
  override release(): Promise<void> {
    return Promise.resolve();
  }
}

interface Setup {
  home: string;
  ledger: Ledger;
  herdr: FakeHerdr;
  run: (
    mode: string,
    options?: { kind?: 'check' | 'task'; runtime?: HerdrRuntime; signal?: AbortSignal },
  ) => Promise<{ task: TaskRow; outcome: RunOutcome }>;
}

/** A folder with the fake tool, a fake Herdr, and runs of `fake/<mode>` in its terminals. */
async function setup(): Promise<Setup> {
  const home = await folder();
  addFakeTool(home);
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push(async () => {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  });
  const herdr = await fakeHerdr();
  const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
  const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
  const program = resolveProgram(plan.program, process.env)!;
  const runtime = new HerdrRuntime(herdr.client, { labels: ['show=beside'], interruptSeconds: 1 });
  return {
    home,
    ledger,
    herdr,
    run: async (mode, options = {}) => {
      const kind = options.kind ?? 'check';
      const task = await ledger.as(localCaller()).createTask({
        kind: kind === 'check' ? 'check' : 'work',
        title: `run fake/${mode}`,
        lane: `fake/${mode}`,
      });
      const outcome = await runTask(
        {
          home,
          homedir: homedir(),
          env: process.env,
          settings: SETTINGS,
          ledger,
          host,
          receiver: pipe,
          runtime: options.runtime ?? runtime,
          signal: options.signal,
        },
        {
          task,
          kind,
          ...(kind === 'task' ? { agent: 'bare' as const } : {}),
          lane: { name: `fake/${mode}`, tool: 'fake', model: mode, pool: 'fake-plan' },
          part,
          program,
          why: 'a test',
          prompt: 'Hand in your report.',
          context: 'You are on a test run.\n',
          goal: 'check',
        },
      );
      return { task, outcome };
    },
  };
}

describe('the launcher in a terminal (ADR-0019, FR-11.03, P07 point 0.4)', () => {
  it('ends report, adapter-failure, stuck and out-of-quota as natively; each test task’s terminal goes at its end', async () => {
    const s = await setup();
    const reasons: Record<string, string> = {};
    for (const mode of ['print-report', 'fail', 'hang', 'limit']) {
      const { outcome } = await s.run(mode);
      reasons[mode] = outcome.reason;
      expect(outcome.run).toMatchObject({
        runtime: 'herdr',
        terminal: expect.stringMatching(/^t/),
      });
      expect(outcome.run.terminalName).toBe(terminalName(outcome.run, null));
    }
    expect(reasons).toEqual({
      'print-report': 'report',
      fail: 'adapter-failure',
      hang: 'stuck',
      limit: 'out-of-quota',
    });
    // Each started with the 0.4 argv, env, flags and labels, and removed at its end.
    const calls = await s.herdr.calls();
    const runs = calls.filter((call) => call.method === 'terminal.run');
    expect(runs.length).toBe(4);
    const first = runs[0]!.params as {
      argv: string[];
      env: Record<string, string>;
      name: string;
      labels: Record<string, string>;
      no_parent: boolean;
      no_notify: boolean;
    };
    expect(first.argv[0]).toBe(process.execPath);
    expect(first.argv.slice(2, 3)).toEqual(['--pipe']);
    expect(Object.keys(first.env)).toEqual([LAUNCH_HANDLE_ENV]);
    expect(first.argv.join(' ')).not.toContain(first.env[LAUNCH_HANDLE_ENV]!);
    expect(first).toMatchObject({ no_parent: true, no_notify: true });
    expect(first.name).toMatch(/^ac-check-[0-9a-f]{8}$/);
    expect(first.labels).toMatchObject({
      antctl: folderLabel(s.home),
      kind: 'check',
      show: 'beside',
    });
    expect(first.labels.run).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.labels.task).toMatch(/^[0-9a-f]{8}$/);
    expect(calls.filter((call) => call.method === 'terminal.rm').length).toBe(4);
    expect(await s.herdr.client.list({ antctl: folderLabel(s.home) }, true)).toEqual([]);
  }, 90_000);

  it('gives the agent nothing of the pane: no HC_ variable, none of its own', async () => {
    const s = await setup();
    const { outcome } = await s.run('env', {
      runtime: new KeptHerdr(s.herdr.client, { labels: [] }),
    });
    expect(outcome.reason).toBe('report');
    const full = readFileSync(
      path.join(s.home, 'ledger', 'logs', 'check', outcome.run.id, 'full.jsonl'),
      'utf8',
    );
    const line = full
      .split('\n')
      .map((one) => (one === '' ? undefined : (JSON.parse(one) as { line: string })))
      .find((one) => one?.line.includes('ENV '));
    const event = JSON.parse(line!.line) as { text: string };
    const env = JSON.parse(event.text.split('\n')[0]!.slice('ENV '.length)) as Record<
      string,
      string
    >;
    expect(Object.keys(env).filter((name) => /^HC_/i.test(name))).toEqual([]);
    expect(env.FAKE_PANE_SECRET).toBeUndefined();
    expect(Object.keys(env).filter((name) => name.toUpperCase() === LAUNCH_HANDLE_ENV)).toEqual([]);
    // The launcher itself had the handle and the pane's variables; its agent didn't.
    const statuses = (await s.herdr.client.call('fake.statuses', {
      terminal: outcome.run.terminal,
    })) as { env: Record<string, string> };
    expect(Object.keys(statuses.env)).toEqual([LAUNCH_HANDLE_ENV]);
  }, 60_000);

  it('shows the actions redacted, the turns, the run’s end and its OSC 7501 states', async () => {
    const s = await setup();
    const { outcome } = await s.run('secret', {
      runtime: new KeptHerdr(s.herdr.client, { labels: [] }),
    });
    expect(outcome.reason).toBe('report');
    const screen = await s.herdr.client.read(outcome.run.terminal!);
    expect(screen).toContain(`run ${outcome.run.id.slice(-8)}: check, task`);
    expect(screen).toContain('runtime herdr');
    expect(screen).toContain(TERMINAL_FOOTER);
    expect(screen).toContain('── turn 1 started (brief)');
    expect(screen).toMatch(/\$ echo \[redacted/);
    expect(screen).not.toContain(`sk-${'a'.repeat(30)}`);
    expect(screen).not.toMatch(/ant_[A-Za-z0-9]/);
    expect(screen).toContain('── run ended: report');
    const { statuses } = (await s.herdr.client.call('fake.statuses', {
      terminal: outcome.run.terminal,
    })) as { statuses: string[] };
    expect(statuses).toEqual(expect.arrayContaining(['working', 'idle', 'done']));
    expect(statuses.at(-1)).toBe('done');
  }, 60_000);

  it('keeps a stopped run’s terminal while its task is open, notes a typed line, and removes it once final', async () => {
    const s = await setup();
    const stop = new AbortController();
    const running = s.run('hang', { kind: 'task', signal: stop.signal });
    // Its terminal, once its turn has started.
    const terminal = await expect
      .poll(async () => (await s.herdr.client.list({ antctl: folderLabel(s.home) }))[0], {
        timeout: 15_000,
      })
      .toBeDefined()
      .then(async () => (await s.herdr.client.list({ antctl: folderLabel(s.home) }))[0]!);
    await expect
      .poll(() => s.herdr.client.read(terminal.address), { timeout: 15_000 })
      .toContain('turn 1 started');
    await s.herdr.client.call('terminal.send', { terminal: terminal.address, text: 'hello' });
    await expect
      .poll(() => s.herdr.client.read(terminal.address), { timeout: 10_000 })
      .toContain(TERMINAL_NOTE);
    stop.abort(new RunStop('stopped', 'stopped by a test', 'task'));
    const { task, outcome } = await running;
    expect(outcome.reason).toBe('stopped');
    expect((await s.ledger.task(task.id))?.state).toBe('awaiting-assigner');
    // The launcher's pipe closes just before its process exits, so the terminal finishes a moment
    // after the run ends.
    await expect
      .poll(
        async () =>
          (await s.herdr.client.list({ antctl: folderLabel(s.home) }, true)).map((one) => [
            one.address,
            one.state,
          ]),
        { timeout: 10_000 },
      )
      .toEqual([[terminal.address, 'finished']]);
    await s.ledger.as(localCaller()).moveTask(task.id, 'dropped', 'a test drops it');
    const runtime = new HerdrRuntime(s.herdr.client, { labels: [] });
    expect(await runtime.tidy(s.ledger, s.home)).toEqual([terminal.address]);
    expect(await s.herdr.client.list({ antctl: folderLabel(s.home) }, true)).toEqual([]);
  }, 60_000);
});

describe('check in terminals (P07 phase 3)', () => {
  it('runs its test task in a terminal labelled kind=check, removed when the check ends', async () => {
    const home = await folder();
    addFakeTool(home);
    writeFileSync(path.join(home, SETTINGS_FILE), 'runtime = "herdr"\n');
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    await ledger.close();
    const herdr = await fakeHerdr();
    const result = await cli(home, ['check', '--lane', 'fake/report'], herdr.env);
    expect(result.stdout, result.stderr).toMatch(/passed +fake\/report/);
    const calls = await herdr.calls();
    const run = calls.find((call) => call.method === 'terminal.run');
    expect(run?.params).toMatchObject({ labels: { kind: 'check', antctl: folderLabel(home) } });
    expect(calls.some((call) => call.method === 'terminal.rm')).toBe(true);
    expect(await herdr.client.list({ antctl: folderLabel(home) }, true)).toEqual([]);
  }, 60_000);
});

describe('the launch handle (ADR-0020, P07 point 0.4)', () => {
  /** A raw `hello` with `handle` on `pipe`; the pipe's answer. */
  function hello(pipe: PipeServer, handle: string): Promise<{ type: string; why?: string }> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(pipe.address, () =>
        socket.write(
          `${JSON.stringify({ v: PIPE_INTERFACE, type: 'hello', handle, pid: process.pid, startedAt: Date.now() })}\n`,
        ),
      );
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (text += chunk));
      socket.on('close', () => resolve(JSON.parse(text) as { type: string; why?: string }));
      socket.on('error', reject);
    });
  }

  it('is refused and recorded when used twice or late', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const pipe = await PipeServer.start({ ledger });
    open.push(async () => {
      await pipe.stop();
      await ledger.close();
    });
    let used = '';
    const capture: LaunchPlace = {
      start: (launch) => {
        used = launch.handle;
        return NATIVE_PLACE.start(launch);
      },
    };
    const launcher = await pipe.launch('a-run', capture);
    expect(used).toMatch(/^[0-9a-f]{64}$/);
    expect(await hello(pipe, used)).toMatchObject({
      type: 'refused',
      why: 'that handle was used already',
    });
    let late = '';
    const never: LaunchPlace = {
      connectTimeoutMs: 300,
      start: (launch) => {
        late = launch.handle;
        return Promise.resolve({ abandon: () => Promise.resolve() });
      },
    };
    await expect(pipe.launch('b-run', never)).rejects.toThrow(/didn't connect/);
    expect(await hello(pipe, late)).toMatchObject({
      type: 'refused',
      why: 'that handle came too late',
    });
    await expect
      .poll(async () => (await ledger.history({ type: WORK_EVENTS.launchRefused })).length)
      .toBe(2);
    const rows = await ledger.history({ type: WORK_EVENTS.launchRefused });
    expect(rows.map((row) => (row.body as { run: string }).run)).toEqual(['a-run', 'b-run']);
    expect(JSON.stringify(rows)).not.toContain(used);
    await launcher.end();
  }, 30_000);
});

describe('antctl watch under Herdr (FR-12.19, P07 point 0.11)', () => {
  it('names the terminal and hc attach first, and shows the actions redacted', async () => {
    const s = await setup();
    const { task, outcome } = await s.run('secret');
    expect(outcome.reason).toBe('report');
    const watched = await cli(s.home, ['watch', task.id.slice(-8)]);
    expect(watched.code, watched.stderr).toBe(0);
    const lines = watched.stdout.split('\n');
    expect(lines[0]).toBe(
      `terminal ${outcome.run.terminal} (${outcome.run.terminalName}): attach with \`hc attach ${outcome.run.terminal}\``,
    );
    expect(lines[1]).toMatch(/runtime herdr$/);
    expect(watched.stdout).toMatch(/\$ echo \[redacted/);
    expect(watched.stdout).not.toContain(`sk-${'a'.repeat(30)}`);
    expect(watched.stdout).not.toMatch(/ant_[A-Za-z0-9]/);
    expect(lines).toContain(`── run ${outcome.run.id.slice(-8)} ended: report`);
  }, 60_000);
});

describe('a test task’s terminal taken over by hand (P07 point 0.8)', () => {
  it('is kept at the run’s end, though a test task’s terminal goes otherwise', async () => {
    const s = await setup();
    const running = s.run('hang');
    const terminal = await expect
      .poll(async () => (await s.herdr.client.list({ antctl: folderLabel(s.home) }))[0], {
        timeout: 15_000,
      })
      .toBeDefined()
      .then(async () => (await s.herdr.client.list({ antctl: folderLabel(s.home) }))[0]!);
    await expect
      .poll(() => s.herdr.client.read(terminal.address), { timeout: 15_000 })
      .toContain('turn 1 started');
    await s.herdr.client.call('terminal.send', { terminal: terminal.address, text: 'take' });
    const { outcome } = await running;
    expect(outcome.reason).toBe('stopped');
    await expect
      .poll(() => s.herdr.client.read(terminal.address), { timeout: 15_000 })
      .toContain('TAKEOVER session=');
    expect(await s.herdr.client.get(terminal.address)).toMatchObject({
      state: 'live',
      labels: { taken: 'yes' },
    });
    await s.herdr.client.call('terminal.send', { terminal: terminal.address, text: 'bye' });
    await expect
      .poll(async () => (await s.herdr.client.get(terminal.address)).state, { timeout: 10_000 })
      .toBe('finished');
  }, 60_000);
});
