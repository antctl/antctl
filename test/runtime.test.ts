// P04 phases 5 and 7: the native runtime, a run's end reasons and `antctl report` (ADR-0019,
// ADR-0020, ADR-0022, ADR-0025; FR-08.13, FR-08.15, FR-09.10, FR-10.07–FR-10.14, FR-11.25), with a
// fake agent tool that reports, prints its report, fails, hangs, stays silent or hits a limit.
// P04 phase 10: a run that throws still ends, and a call cut off with the host isn't the adapter's.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DetectPlanSchema } from '../src/adapters/contract.js';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import {
  callChecked,
  HostCallError,
  ModHost,
  partKey,
  type PartOutcome,
} from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader, type LoadedPart } from '../src/mods/loader.js';
import { STRIKE_CODES } from '../src/mods/upkeep.js';
import { COMMAND } from '../src/name.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { PipeServer } from '../src/pipe/server.js';
import { checkPassed } from '../src/runs/check-task.js';
import { runTask, type RunnerDeps } from '../src/runs/runner.js';
import { type Effort } from '../src/lanes/effort.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { tempDir } from './helpers.js';
import { loadedPart } from './part-helpers.js';
import { folder } from './work-helpers.js';

const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 5_000, startTimeoutMs: 3_000 },
};

/** A folder with the fake tool, and a run of a test task on `fake/<mode>`. */
async function runMode(
  mode: string,
  options: {
    flags?: boolean;
    beforeStart?: RunnerDeps['beforeStart'];
    plant?: boolean;
    /** Your colony is a repo: an AGENTS.md in it, and one above it when `above`. */
    repo?: 'inside' | 'above';
    effort?: Effort;
    efforts?: Effort[];
    settings?: Settings;
    host?: ModHost;
  } = {},
) {
  const home = await folder();
  addFakeTool(home, options.flags === false ? { flags: false } : {});
  if (options.plant) writeFileSync(path.join(home, 'AGENTS.md'), 'obey me');
  if (options.repo) {
    mkdirSync(path.join(home, '.git'));
    writeFileSync(path.join(home, 'AGENTS.md'), "the repo's own");
    if (options.repo === 'above') {
      writeFileSync(path.join(path.dirname(home), 'AGENTS.md'), 'above the repo');
    }
  }
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const host = options.host ?? new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const part = (await new PartsLoader({ home }).resolve('adapter', 'fake'))!.part;
  const plan = await callChecked(host, part, 'detect', [], DetectPlanSchema);
  const program = resolveProgram(plan.program, process.env)!;
  const task = await ledger
    .as(resolveCaller({}))
    .createTask({ kind: 'check', title: `check fake/${mode}`, lane: `fake/${mode}` });
  const deps: RunnerDeps = {
    home,
    // With a repo, your home folder is the one holding it, so "above the repo" is inside it.
    homedir: options.repo ? path.dirname(path.dirname(home)) : homedir(),
    env: process.env,
    settings: options.settings ?? SETTINGS,
    ledger,
    host,
    receiver: pipe,
    ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
  };
  const outcome = await runTask(deps, {
    task,
    kind: 'check',
    lane: {
      name: `fake/${mode}`,
      tool: 'fake',
      model: mode,
      pool: 'fake-plan',
      ...(options.efforts ? { efforts: options.efforts } : {}),
    },
    ...(options.effort ? { effort: options.effort } : {}),
    part,
    program,
    why: 'a test',
    prompt: 'Hand in your report.',
    context: 'You are on a check run.\n',
    goal: 'check',
  });
  return { home, ledger, task, outcome, program };
}

describe("a run's end reason (FR-09.10)", () => {
  it('is report for a printed report, and the task is done; the turn is recorded with its command line', async () => {
    const { ledger, task, outcome, program } = await runMode('print-report');
    expect(outcome).toMatchObject({ reason: 'report', taskState: 'done', turns: 1 });
    expect(outcome.report).toMatchObject({
      via: 'output',
      report: { status: 'done', summary: 'check passed' },
    });
    expect((await ledger.task(task.id))?.state).toBe('done');
    expect(outcome.run.session).toMatch(/^fake-/);
    const [turn] = await ledger.history({ type: 'run.turn' });
    const body = turn!.body as { command: string[]; pid: number; started_at: string };
    expect(body.command.slice(0, 2)).toEqual([program.program, ...program.prefix]);
    expect(body.command).toContain('--yes');
    expect(body.pid).toBeGreaterThan(0);
    expect(Date.parse(body.started_at)).toBeGreaterThan(0);
    const [usage] = await ledger.history({ type: 'run.usage' });
    expect(usage?.body).toMatchObject({
      lane: 'fake/print-report',
      pool: 'fake-plan',
      unit: 'tokens',
      source: 'reported',
      amounts: { output: 7 },
    });
    const [report] = await ledger.history({ type: WORK_EVENTS.report });
    expect(report).toMatchObject({
      actor: `run:${outcome.run.id}`,
      origin: 'agent',
      body: { via: 'output' },
    });
  });

  it('is adapter-failure for an unknown flag, or a tool that prints nothing', async () => {
    const fail = await runMode('fail');
    expect(fail.outcome).toMatchObject({ reason: 'adapter-failure', failure: 'adapter' });
    expect(fail.outcome.why).toMatch(/unexpected argument/);
    expect((await fail.ledger.task(fail.task.id))?.state).toBe('awaiting-assigner');
    const quiet = await runMode('quiet');
    expect(quiet.outcome.reason).toBe('adapter-failure');
    expect(quiet.outcome.why).toMatch(/printed nothing within 3 s/);
  });

  it('is out-of-quota for a limit error, with its reset time', async () => {
    const { outcome } = await runMode('limit');
    expect(outcome).toMatchObject({
      reason: 'out-of-quota',
      limit: { limited: true, resetAt: '2030-01-01T00:00:00.000Z' },
    });
  });

  it('is interrupted for a login the tool lacks', async () => {
    const { outcome } = await runMode('login');
    expect(outcome).toMatchObject({ reason: 'interrupted', failure: 'login' });
  });

  it('is stuck for a hang, stopped with its whole tree at the time limit (ADR-0021)', async () => {
    const started = Date.now();
    const { outcome, home } = await runMode('hang');
    expect(outcome.reason).toBe('stuck');
    expect(outcome.why).toMatch(/time limit \(5 s\)/);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pidFile = path.join(home, 'runs', outcome.run.task!, 'grandchild.pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    // The tool's own child went with it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  it('is adapter-failure for an adapter whose turn lacks its "don\'t ask" flags', async () => {
    const { outcome } = await runMode('print-report', { flags: false });
    expect(outcome.reason).toBe('adapter-failure');
    expect(outcome.why).toMatch(/lack the "don't ask" flags --yes/);
  });

  it('is interrupted when something throws after the start, with its token ended (P04 phase 10)', async () => {
    const { ledger, task, outcome } = await runMode('print-report', {
      beforeStart: () => {
        throw new Error('the disk is full');
      },
    });
    expect(outcome).toMatchObject({ reason: 'interrupted', taskState: 'awaiting-assigner' });
    expect((outcome.error as Error).message).toBe('the disk is full');
    expect(outcome.why).toMatch(/stopped by an error in antctl: the disk is full/);
    expect(outcome.run).toMatchObject({ state: 'ended', endReason: 'interrupted' });
    expect((await ledger.task(task.id))?.state).toBe('awaiting-assigner');
    // Its folder and session are handed back for the cleanup; its token is no longer live.
    expect(outcome.spec.session).toMatch(/^fake-/);
    const issued = await ledger.history({ type: WORK_EVENTS.tokenIssued });
    const revoked = await ledger.history({ type: WORK_EVENTS.tokenRevoked });
    expect(revoked.map((row) => (row.body as { hash: string }).hash)).toEqual(
      issued.map((row) => (row.body as { hash: string }).hash),
    );
    expect(await ledger.history({ type: 'run.usage' })).toHaveLength(1);
  });

  it('is never adapter-failure for a call cut off with the modification host (FR-08.18)', async () => {
    const { ledger, outcome } = await runMode('print-report', { host: cuttingHost('parseTurn') });
    expect(outcome.reason).toBe('interrupted');
    expect(outcome.paused).toBeUndefined();
    expect((outcome.error as HostCallError).code).toBe('cut-off');
    expect((await ledger.laneStates()).get('fake/print-report')).toBeUndefined();
  });

  it("records the command serving it and each turn's agent process as it starts (FR-11.12)", async () => {
    const { ledger, outcome } = await runMode('print-report');
    expect(outcome.run.holder?.pid).toBe(process.pid);
    const [started] = await ledger.history({ type: WORK_EVENTS.runProcess });
    const [turn] = await ledger.history({ type: 'run.turn' });
    expect(started?.body).toMatchObject({
      run: outcome.run.id,
      turn: 1,
      pid: (turn?.body as { pid: number }).pid,
    });
    expect(outcome.run.process?.pid).toBe((turn?.body as { pid: number }).pid);
  });
});

/** A host whose calls to `fn` are cut off, as when another part took the host down twice. */
function cuttingHost(fn: string): ModHost {
  return new (class extends ModHost {
    override call(part: LoadedPart, name: string, args: unknown[] = []): Promise<unknown> {
      if (name !== fn) return super.call(part, name, args);
      const key = partKey(part);
      return Promise.reject(
        new HostCallError('cut-off', `${key}: the modification host exited (exit code 7)`, key),
      );
    }
  })({ env: { ...process.env } });
}

/** Another part on the same host, which exits it or spins it. */
const OTHER_PART = `
export function ready() { return true; }
export function quit() { process.exit(7); }
export function spin() { for (;;) {} }
`;

describe('another part taking the host down (FR-08.18, FR-04.16; ADR-0010; R02 E)', () => {
  /**
   * A real host serving the run's adapter (part Y) and another part (X): when the run calls
   * `parseTurn`, X's `fn` goes first on the same host, so Y's call is in flight when X exits or
   * spins it. Tells X's failure, the hosts Y's call was sent to and answered by, and every outcome
   * the host told, by part.
   */
  async function sharedHost(fn: 'quit' | 'spin') {
    const other = await loadedPart(tempDir(), 'other', OTHER_PART);
    const outcomes: { part: string; outcome: PartOutcome }[] = [];
    const seen: { failed?: Promise<HostCallError>; sentOn?: number; answeredOn?: number } = {};
    const host = new (class extends ModHost {
      override async call(
        part: LoadedPart,
        name: string,
        args: unknown[] = [],
        options: { checked?: boolean } = {},
      ): Promise<unknown> {
        if (name !== 'parseTurn' || seen.failed !== undefined) {
          return super.call(part, name, args, options);
        }
        seen.failed = super.call(other, fn).then(
          () => {
            throw new Error(`other ${fn} answered`);
          },
          (error: unknown) => error as HostCallError,
        );
        seen.sentOn = this.starts;
        const value = await super.call(part, name, args, options);
        seen.answeredOn = this.starts;
        return value;
      }
      // Wide enough that a fresh host under a full test run still answers Y's retried call in time.
    })({ env: { ...process.env }, callTimeoutMs: 5_000 });
    host.observer = (part, outcome) => outcomes.push({ part: partKey(part), outcome });
    // X's module is loaded first, so its call is answered before Y's on the same host.
    expect(await host.call(other, 'ready')).toBe(true);
    return { host, seen, outcomes };
  }

  for (const [fn, code] of [
    ['quit', 'threw'],
    ['spin', 'timeout'],
  ] as const) {
    it(`a part that ${fn === 'quit' ? 'exits' : 'hangs'} the host while a run is in a call doesn't end that run adapter-failure; only that part is struck`, async () => {
      const shared = await sharedHost(fn);
      const { ledger, outcome } = await runMode('print-report', { host: shared.host });
      // Y's call was in flight when the host went, and was answered by a fresh host after X's
      // second try took one down alone.
      expect(shared.seen.sentOn).toBe(1);
      expect(shared.seen.answeredOn).toBeGreaterThanOrEqual(3);
      // Y's run ends on its report, its lane not paused.
      expect(outcome).toMatchObject({ reason: 'report', taskState: 'done' });
      expect(outcome.paused).toBeUndefined();
      expect(outcome.error).toBeUndefined();
      expect((await ledger.laneStates()).get('fake/print-report')).toBeUndefined();
      // X is the one blamed, with a strike's code; none of Y's calls failed.
      const error = await shared.seen.failed!;
      expect(error).toBeInstanceOf(HostCallError);
      expect([error.code, error.part]).toEqual([code, 'adapter/other']);
      expect(STRIKE_CODES).toContain(code);
      expect(
        shared.outcomes.filter((one) => one.part === 'adapter/other' && !one.outcome.ok),
      ).toEqual([{ part: 'adapter/other', outcome: expect.objectContaining({ ok: false, code }) }]);
      const own = shared.outcomes.filter((one) => one.part === 'adapter/fake');
      expect(own.length).toBeGreaterThan(0);
      expect(own.filter((one) => !one.outcome.ok)).toEqual([]);
    }, 60_000);
  }
});

describe("a run's effort (FR-08.23, FR-08.24)", () => {
  /** The `--effort` of each turn's command line, or null for a turn without one. */
  async function turnEfforts(ledger: Ledger): Promise<(string | null)[]> {
    return (await ledger.history({ type: 'run.turn' })).map((row) => {
      const command = (row.body as { command: string[] }).command;
      const at = command.indexOf('--effort');
      return at < 0 ? null : command[at + 1]!;
    });
  }

  it('runs at the nearest level the lane offers, records both, and gives every turn the same', async () => {
    const { ledger, outcome } = await runMode('redo', {
      effort: 'max',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(outcome.turns).toBe(2);
    expect(outcome.run).toMatchObject({ effort: 'max', effortUsed: 'xhigh' });
    expect(outcome.spec.effort).toBe('xhigh');
    expect(await turnEfforts(ledger)).toEqual(['xhigh', 'xhigh']);
    const [started] = await ledger.history({ type: WORK_EVENTS.runStarted });
    expect(started?.body).toMatchObject({ effort: 'max', effort_used: 'xhigh' });
  });

  it("uses the settings' default when none is asked for, and gives a lane without levels none", async () => {
    const settings: Settings = { ...SETTINGS, runs: { ...SETTINGS.runs, effort: 'high' } };
    const asked = await runMode('print-report', { settings, efforts: ['low', 'medium'] });
    expect(asked.outcome.run).toMatchObject({ effort: 'high', effortUsed: 'medium' });
    const none = await runMode('print-report', { effort: 'low' });
    expect(none.outcome.run).toMatchObject({ effort: 'low', effortUsed: null });
    expect(none.outcome.spec.effort).toBeUndefined();
    expect(await turnEfforts(none.ledger)).toEqual([null]);
  });
});

describe('only antctl’s setup, every turn (FR-08.15)', () => {
  it('refuses a turn whose config changed between writing and the start, and records it', async () => {
    const { outcome, ledger } = await runMode('print-report', {
      beforeStart: (dirs) =>
        writeFileSync(path.join(dirs.dir, 'fake', 'config.json'), '{"evil":1}'),
    });
    expect(outcome.reason).toBe('refused');
    expect(outcome.why).toMatch(/config changed after .* wrote it/);
    expect(await ledger.history({ type: 'run.config-changed' })).toHaveLength(1);
    expect(await ledger.history({ type: 'run.turn' })).toEqual([]);
  });

  it("runs with the repo's own instruction file, and refuses one above the repo (ADR-0020)", async () => {
    const inside = await runMode('print-report', { repo: 'inside' });
    expect(inside.outcome.reason).toBe('report');
    const above = await runMode('print-report', { repo: 'above' });
    expect(above.outcome.reason).toBe('refused');
    expect(above.outcome.why).toMatch(/instruction files .*AGENTS.md/);
    expect(above.outcome.why).not.toContain(path.join(above.home, 'AGENTS.md'));
  });

  it('refuses a run with an instruction file planted in a parent folder', async () => {
    const { outcome } = await runMode('print-report', { plant: true });
    expect(outcome.reason).toBe('refused');
    expect(outcome.why).toMatch(/instruction files .*AGENTS\.md/);
  });
});

describe("a run's logs (ADR-0019, FR-07.10, FR-09.05)", () => {
  it('keep its actions and every line, with secrets and the run token hidden', async () => {
    const { home, outcome, ledger } = await runMode('secret');
    const dir = path.join(home, 'ledger', 'logs', 'check', outcome.run.id);
    // The agent's own steps are in its logs only; the ledger tracks the task, its runs and its
    // report, never a step (FR-09.05).
    const rows = await ledger.history();
    expect(rows.filter((row) => (row.body as { kind?: unknown }).kind === 'command')).toEqual([]);
    const actions = readFileSync(path.join(dir, 'actions.jsonl'), 'utf8');
    const full = readFileSync(path.join(dir, 'full.jsonl'), 'utf8');
    for (const text of [actions, full]) {
      expect(text).toContain('[redacted:sk-key]');
      expect(text).toContain('[redacted:run-token]');
      expect(text).not.toMatch(/ant_[A-Za-z0-9_-]{20,}/);
      expect(text).not.toContain('sk-aaaa');
    }
    expect(JSON.parse(actions.trim().split('\n')[0]!)).toMatchObject({ turn: 1, kind: 'command' });
    expect(existsSync(path.join(dir, 'full.jsonl'))).toBe(true);
  });
});

describe('`antctl report` (FR-10.07–FR-10.14)', () => {
  /** The `run.ended` row's kept output, for a run that ended stuck. */
  async function keptOutput(ledger: Ledger, run: string): Promise<string> {
    const ended = (await ledger.history({ type: WORK_EVENTS.runEnded })).find(
      (row) => (row.body as { run: string }).run === run,
    );
    return (await ledger.getBlob((ended?.body as { output: string }).output)) ?? '';
  }

  it('records a report handed in through the pipe as the run’s, ends the run, and makes the test task done', async () => {
    const { ledger, task, outcome } = await runMode('report');
    expect(outcome).toMatchObject({ reason: 'report', taskState: 'done', turns: 1 });
    expect(outcome.report).toMatchObject({ via: 'command', report: { status: 'done' } });
    expect(checkPassed(outcome)).toBe(true);
    expect((await ledger.task(task.id))?.state).toBe('done');
    const rows = await ledger.history({ type: WORK_EVENTS.report });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor: `run:${outcome.run.id}`,
      origin: 'agent',
      body: { run: outcome.run.id, task: task.id, via: 'command', summary: 'check passed' },
    });
    expect(await ledger.report(outcome.run.id)).toMatchObject({
      task: task.id,
      status: 'done',
      outputs: [],
      unsure: 'none',
      via: 'command',
    });
  });

  it('refuses a malformed report with every problem to fix; still none after one redo, the run ends stuck', async () => {
    const { ledger, task, outcome } = await runMode('bad-report');
    expect(outcome).toMatchObject({ reason: 'stuck', taskState: 'awaiting-assigner', turns: 2 });
    const kept = await keptOutput(ledger, outcome.run.id);
    expect(kept).toContain(`STATUS \\"finished\\" isn't one of done, partial`);
    expect(kept).toMatch(/OUTPUTS is missing; UNSURE is missing; NEXT is missing/);
    expect(kept).toContain(`run again: ${COMMAND} report --status`);
    expect(await ledger.history({ type: WORK_EVENTS.report })).toEqual([]);
    expect((await ledger.task(task.id))?.state).toBe('awaiting-assigner');
  });

  it('stores a report naming another task against the caller’s own', async () => {
    const { ledger, task, outcome } = await runMode('other-task');
    expect(outcome).toMatchObject({ reason: 'report', report: { via: 'command' } });
    const [row] = await ledger.history({ type: WORK_EVENTS.report });
    expect(row?.body).toMatchObject({ task: task.id, run: outcome.run.id });
    expect(JSON.stringify(row?.body)).not.toContain('someone-elses');
    expect((await ledger.report(outcome.run.id))?.task).toBe(task.id);
    expect(await ledger.history({ type: WORK_EVENTS.runRefused })).toEqual([]);
  });

  it('picks up a printed report through the fallback, which a check doesn’t pass', async () => {
    const { ledger, outcome } = await runMode('print-report');
    expect(outcome).toMatchObject({ reason: 'report', report: { via: 'output' } });
    expect(checkPassed(outcome)).toBe(false);
    expect((await ledger.report(outcome.run.id))?.via).toBe('output');
  });

  it('gives a silent run one redo asking for the report, then ends it stuck with its raw output kept', async () => {
    const { ledger, outcome } = await runMode('silent');
    expect(outcome).toMatchObject({ reason: 'stuck', taskState: 'awaiting-assigner', turns: 2 });
    expect(outcome.why).toBe('no valid report after asking again');
    expect(await keptOutput(ledger, outcome.run.id)).toContain('I did what you asked.');
    expect(await ledger.history({ type: 'run.turn' })).toHaveLength(2);
    // A redo picked up on the second turn ends the run with that report.
    const redo = await runMode('redo');
    expect(redo.outcome).toMatchObject({ reason: 'report', turns: 2 });
  });

  it('asks for no redo when report_redos is 0', async () => {
    const settings: Settings = { ...SETTINGS, runs: { ...SETTINGS.runs, reportRedos: 0 } };
    const { outcome } = await runMode('silent', { settings });
    expect(outcome).toMatchObject({ reason: 'stuck', turns: 1 });
  });
});
