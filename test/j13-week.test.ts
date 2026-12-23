// P11 phase 13: J13 "A week of living with it", compressed, with the fake agent tool and fake clocks
// (FR-12.20, FR-12.22, FR-10.19, FR-14.07, FR-14.08, FR-14.11, FR-03.06, FR-03.11, FR-03.12,
// FR-04.02, FR-04.05, FR-02.10, FR-13.14, FR-13.16, FR-01.08, FR-01.09, FR-11.05, FR-11.19,
// FR-11.20). Persons copied from the examples; a request in "since you last looked"; the analyzer
// kept running, its quiet evening skipped; a researcher's helpers; the planner's max_parallel over
// its creations; a goal planned and run; a new ability; your review; stats; a person and a nightly
// process running as it; the weekend with nothing running; Monday's queued tasks started a few per
// minute and the missed nightly run happening once. No real agent tool starts: runs are the fake
// tool's, and the dispatcher's starts are stubs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { fireProcesses } from '../src/daemon/fire.js';
import { EXAMPLES_DIR } from '../src/example/index.js';
import { editTomlFile } from '../src/files/toml-edit.js';
import { ModHost } from '../src/host/client.js';
import {
  INBOX_EVENTS,
  PROCESS_EVENTS,
  REGISTRY_EVENTS,
  type Ledger,
} from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { checkReport } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { agentOfOwner, startTask } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { core, liveRun } from './goal-helpers.js';
import { tempDir, withoutAgentTools } from './helpers.js';
import { writePart } from './part-helpers.js';
import { folder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

const LANE = 'fake/report';

/** `antctl <argv>` in this process, the agent tools out of reach. */
async function run(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: { ...withoutAgentTools(process.env), ...env },
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

async function ok(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await run(home, argv, env);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** The first line of a command's output: the id it made. */
const first = (text: string): string => text.split('\n')[0]!;

/** `assign --json`'s task id: the long id (the text output starts `task <shortId>:`). */
const idOf = (json: string): string => (JSON.parse(json) as { id: string }).id;

/** `days` from today at `hour`:05, local time: the fake clock processes fire on (day 1 is Monday). */
function at(days: number, hour: number): number {
  const when = new Date();
  when.setDate(when.getDate() + days);
  when.setHours(hour, 5, 0, 0);
  return when.getTime();
}

/** A task's one run on `LANE`, ending with `pass` as `done` or `failed`, as stats counts it. */
async function finishTask(ledger: Ledger, task: string, person: string, pass: boolean) {
  const runRow = await ledger.startRun({
    task,
    kind: 'task',
    lane: LANE,
    why: 'test',
    effort: 'low',
    agent: `person:${person}`,
  });
  const checked = checkReport({
    status: pass ? 'done' : 'failed',
    summary: 'did it',
    outputs: 'none',
    unsure: 'none',
    next: 'none',
  });
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  const identity = {
    run: runRow.id,
    task,
    runKind: 'task' as const,
    turn: 1,
    agent: `person:${person}` as const,
  };
  await recordReport(ledger, identity, checked.report, 'command');
  const row = (await ledger.run(runRow.id))!;
  const state = await endTask(ledger, row, 'report', {
    report: { status: pass ? 'done' : 'failed', outputs: [] },
    interruptionsInARow: 2,
  });
  await ledger.endRun(runRow.id, { reason: 'report', ...(state ? { task: state } : {}) });
}

/** Dispatcher deps whose starts are stubs: a run row, no agent tool (as P06's tests have them). */
function stubDeps(
  home: string,
  ledger: Ledger,
  clock: () => number,
  startRate = DEFAULT_SETTINGS.runs.toolStartRate,
): DispatchDeps {
  return {
    home,
    homedir: homedir(),
    env: process.env,
    settings: { ...DEFAULT_SETTINGS, runs: { ...DEFAULT_SETTINGS.runs, toolStartRate: startRate } },
    ledger,
    host: {} as never,
    receiver: {} as never,
    loader: new PartsLoader({ home }),
    clock,
    start: async ({ task, lane, why }) => {
      const { agent, kind } = agentOfOwner(task.owner!);
      const started = await ledger.startRun({
        task: task.id,
        lane: lane ?? task.lane!,
        kind,
        agent,
        why: why ?? 'test',
        effort: 'low',
      });
      return { run: started, done: Promise.resolve() };
    },
    wake: async ({ person, lane }) => {
      const started = await ledger.startRun({
        kind: 'wake',
        lane: lane ?? LANE,
        agent: `person:${person}`,
        why: 'test',
        effort: 'low',
      });
      return { run: started, done: Promise.resolve() };
    },
  };
}

describe('J13: a week of living with it, compressed', () => {
  it('copies persons from examples, runs a goal, grows the fleet within its limits, and loses nothing over a weekend', async () => {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    await ledger.setLaneStates([
      { lane: 'fake/silent', installed: true },
      { lane: LANE, installed: true },
    ]);
    // The fake tool's reading of the analyzer's flow: nothing to propose this evening.
    writeFileSync(
      path.join(sessions, 'script.json'),
      JSON.stringify([
        {
          when: ['# Analyze how the owner works', 'Fired by'],
          run: [
            ['status', '--json'],
            [
              'report',
              '--status',
              'done',
              '--summary',
              'nothing to propose',
              '--outputs',
              'none',
              '--unsure',
              'none',
              '--next',
              'none',
            ],
          ],
        },
      ]),
    );

    // Three weeks in: persons copied from the app's examples, each recording where it came from.
    const copies: [string, string][] = [
      ['coder', 'coding/coder'],
      ['reviewer', 'coding/reviewer'],
      ['tester', 'core/tester'],
      ['researcher', 'core/researcher'],
      ['planner', 'core/orchestrator'],
    ];
    for (const [name, example] of copies) {
      await ok(home, [
        'create',
        'person',
        name,
        '--lane',
        LANE,
        '--files',
        path.join(EXAMPLES_DIR, ...example.split('/'), 'files'),
      ]);
    }
    const created = await ledger.history({ type: REGISTRY_EVENTS.personCreated });
    expect(created.map((row) => (row.body as { from?: string }).from)).toEqual(
      copies.map(
        ([, example]) => `${example}@${example === 'core/orchestrator' ? '1.1.0' : '1.0.0'}`,
      ),
    );
    await ok(home, ['here']);

    // Monday: a question from the researcher waits for you in "since you last looked", urgent first.
    const urgent = first(
      await ok(home, ['goal', 'add', 'compare ten suppliers', '--priority', 'urgent']),
    );
    const research = idOf(
      await ok(home, [
        'assign',
        'researcher',
        '--goal',
        urgent,
        '--task',
        'compare them',
        '--done-when',
        'a table',
        '--json',
      ]),
    );
    const researcher = await liveRun(home, 'person:researcher', { task: research });
    await ledger
      .as(runCaller(researcher.identity))
      .raiseRequest({ to: 'you', question: 'Which of the two supplier lists counts?' });
    const since = await ok(home, ['here']);
    expect(since).toContain('Which of the two supplier lists counts?');
    const [question] = await ledger.requests({ addressee: 'you', state: 'open' });
    await ok(home, ['decide', question!.id.slice(-8), 'the 2026 one']);
    expect(await ok(home, ['here'])).not.toContain('Which of the two supplier lists');

    // You keep the analyzer running: copied once, ongoing, each evening, skipped when nothing's new.
    const analyze = await ok(home, ['analyze', '--ongoing']);
    expect(analyze).toContain('into processes/analyzer/');
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    cleanups.push(
      () => host.stop(),
      () => pipe.stop(),
    );
    const loader = new PartsLoader({ home });
    const fire = { ledger, home, loader, host, settings: DEFAULT_SETTINGS, log: () => undefined };
    const startDeps = {
      home,
      homedir: tempDir(),
      env: withoutAgentTools(process.env),
      settings: DEFAULT_SETTINGS,
      ledger,
      host,
      receiver: pipe,
      loader,
    };
    const monday = await fireProcesses(fire, at(1, 20));
    expect(monday.fired).toEqual([
      expect.objectContaining({ process: 'analyzer', cause: 'schedule' }),
    ]);
    const evening = await startTask(startDeps, {
      task: (await ledger.task(monday.fired[0]!.task!))!,
    });
    expect(evening.outcome?.reason, evening.refused).toBe('report');
    // The next evening, with nothing new in the ledger since, is skipped: no task, no quota spent.
    const quiet = await fireProcesses(fire, at(2, 20));
    expect(quiet.fired).toEqual([
      expect.objectContaining({
        process: 'analyzer',
        skipped: expect.stringContaining('nothing new'),
      }),
    ]);

    // Tuesday: the researcher creates two helpers on a cheap lane; the ledger shows it as their creator.
    for (const helper of ['supplier-a', 'supplier-b']) {
      await ok(home, ['create', 'person', helper, '--lane', LANE], researcher.env);
    }
    const agents = await ledger.agents();
    for (const helper of ['supplier-a', 'supplier-b']) {
      expect(agents.find((one) => one.name === helper)?.creator).toBe('person:researcher');
    }
    // The planner has max_parallel = 3, set by you; its helper's tasks count toward it.
    await ok(home, ['limit', 'set', 'planner', 'max_parallel', '3']);
    const planner = await liveRun(home, 'person:planner');
    await ok(home, ['create', 'person', 'planner-help', '--lane', LANE], planner.env);
    const busy = first(await ok(home, ['goal', 'add', 'tidy the backlog', '--planner', 'planner']));
    // Two tasks you give the planner, two the planner gives its helper.
    for (const owner of ['planner', 'planner', 'planner-help', 'planner-help']) {
      await ok(
        home,
        ['assign', owner, '--goal', busy, '--task', `tidy for ${owner}`, '--done-when', 'tidy'],
        owner === 'planner' ? {} : planner.env,
      );
    }
    // A wide start rate, so only the limit holds a start back here.
    let now = Date.now();
    const tuesday = await dispatch(stubDeps(home, ledger, () => now, 20));
    const busyTasks = new Set((await ledger.tasks({ goal: busy })).map((task) => task.id));
    expect(tuesday.started.filter((one) => busyTasks.has(one.task))).toHaveLength(3);
    expect(tuesday.held.filter((one) => busyTasks.has(one.task)).map((one) => one.why)).toEqual([
      expect.stringContaining('max_parallel'),
    ]);
    await ledger.closeGoal(busy, 'cancelled', 'done with the test');

    // A goal planned by the planner and run: its plan gives the coder a refactor, done by the fake.
    const feature = first(
      await ok(home, ['goal', 'add', 'speed up the importer', '--planner', 'planner']),
    );
    const planFile = path.join(tempDir(), 'plan.toml');
    writeFileSync(
      planFile,
      '[[task]]\nkey = "refactor"\nto = "coder"\ntask = "Refactor the importer"\ndone_when = "the tests pass"\nkind = "refactor"\n',
    );
    await ok(home, ['plan', feature.slice(-8), '--file', planFile], planner.env);
    const [refactor] = await ledger.tasks({ goal: feature });
    expect(refactor).toMatchObject({
      owner: 'person:coder',
      assigner: 'person:planner',
      kind: 'refactor',
    });
    const ran = await startTask(startDeps, { task: refactor! });
    expect(ran.outcome?.reason, ran.refused).toBe('report');
    expect((await ledger.task(refactor!.id))?.state).toBe('done');

    // Wednesday: the tester writes a new ability (it has no can_create_mods limit) and adds it to
    // its own abilities; it loads, the short index has it at once, and any person can be given it.
    writePart(home, 'phone-screens', { kind: 'ability', entry: null });
    await editTomlFile(path.join(home, 'persons', 'tester', 'person.toml'), [
      { path: ['abilities'], value: ['phone-screens'] },
    ]);
    expect(await ok(home, ['mods', '--index'])).toContain('phone-screens');
    expect(await ok(home, ['status', 'tester'])).toMatch(
      /person tester: ready[\s\S]*abilities: phone-screens/,
    );
    expect(await ok(home, ['history', 'abilities/phone-screens/ability.toml'])).toMatch(/created/);

    // Your review: lessons from two persons; you keep one and drop one.
    const tester = await liveRun(home, 'person:tester');
    const lessons = [
      await ok(
        home,
        ['lesson', 'add', 'Emulator boots slowly', '--text', 'Wait for it.'],
        tester.env,
      ),
      await ok(
        home,
        ['lesson', 'add', 'Suppliers list prices without tax', '--text', 'Add it.'],
        researcher.env,
      ),
    ].map((out) => /wrote lesson (\S+)/.exec(out)![1]!);
    expect(await ok(home, ['review'])).toContain('Emulator boots slowly');
    await ok(home, ['review', 'keep', lessons[0]!]);
    await ok(home, ['review', 'drop', lessons[1]!]);

    // Thursday: stats by kind: the coder's refactors on its lane.
    for (const pass of [true, false, true]) {
      const task = idOf(
        await ok(home, [
          'assign',
          'coder',
          '--goal',
          feature,
          '--task',
          'another refactor',
          '--done-when',
          'green',
          '--kind',
          'refactor',
          '--json',
        ]),
      );
      await finishTask(ledger, task, 'coder', pass);
      if (!pass) await ok(home, ['task', task.slice(-8), 'fail']);
    }
    // The planned refactor ran at the lane's default effort; these three at low.
    const stats = await ok(home, ['stats']);
    expect(stats).toMatch(/fake\/report\s+low\s+person:coder\s+refactor\s+3\s+2\s+67%\s+1/);
    expect(stats).toMatch(/fake\/report\s+medium\s+person:coder\s+refactor\s+1\s+1\s+100%/);

    // Friday: a person from scratch and a nightly process running as it, the grant given as you.
    const files = path.join(tempDir(), 'scribe');
    mkdirSync(files, { recursive: true });
    writeFileSync(
      path.join(files, 'person.md'),
      '# Scribe\n\nLearns how you write, to draft your replies.\n',
    );
    await ok(home, ['create', 'person', 'scribe', '--lane', LANE, '--files', files]);
    const nightly = path.join(tempDir(), 'nightly');
    mkdirSync(nightly, { recursive: true });
    writeFileSync(path.join(nightly, 'process.md'), '# Nightly\n\nLearn how I write.\n');
    await ok(home, [
      'create',
      'process',
      'scribe-nightly',
      '--files',
      nightly,
      '--report-to',
      'scribe',
      '--as',
      'scribe',
      '--mode',
      'ongoing',
      '--schedule',
      '0 2 * * *',
      '--lane',
      LANE,
    ]);
    const friday = await fireProcesses(fire, at(3, 2));
    const night = friday.fired.find((one) => one.process === 'scribe-nightly');
    expect(night?.task).toBeDefined();
    const nightRun = await startTask(startDeps, { task: (await ledger.task(night!.task!))! });
    expect(nightRun.outcome?.reason, nightRun.refused).toBe('report');
    // It runs as the scribe: the scribe's files are in its start-up context.
    expect(nightRun.outcome!.spec.contextText).toContain('# Scribe');
    // When the analyzer next fires, the week's work is new since its quiet evening: no skip.
    expect(friday.fired).toContainEqual(
      expect.objectContaining({ process: 'analyzer', task: expect.any(String) }),
    );

    // The weekend: the PC is off, nothing runs, and nothing is lost.
    const before = (await ledger.history()).map((row) => row.id);

    // Next Monday 09:00: the missed nightly runs happen once, not once per missed night.
    const next = await fireProcesses(fire, at(6, 9));
    expect(next.fired.filter((one) => one.process === 'scribe-nightly')).toHaveLength(1);
    expect(
      (await fireProcesses(fire, at(6, 9))).fired.filter((one) => one.process === 'scribe-nightly'),
    ).toEqual([]);
    const after = new Set((await ledger.history()).map((row) => row.id));
    expect(before.filter((id) => !after.has(id))).toEqual([]);

    // 14 queued tasks start within minutes, a few per minute (the start rate).
    const queued: string[] = [];
    const backlog = first(await ok(home, ['goal', 'add', 'the queued work']));
    for (let n = 0; n < 14; n++) {
      queued.push(
        idOf(
          await ok(home, [
            'assign',
            'coder',
            '--goal',
            backlog,
            '--task',
            `job ${n}`,
            '--done-when',
            'done',
            '--json',
          ]),
        ),
      );
    }
    const startedAt = new Map<string, number>();
    now = Date.now();
    for (let minute = 0; minute < 12 && startedAt.size < queued.length; minute++) {
      const pass = await dispatch(stubDeps(home, ledger, () => now));
      const starts = pass.started.filter((one) => queued.includes(one.task));
      expect(pass.started.length).toBeLessThanOrEqual(DEFAULT_SETTINGS.runs.toolStartRate);
      for (const one of starts) startedAt.set(one.task, minute);
      now += 61_000;
    }
    expect(startedAt.size).toBe(14);
    expect(Math.max(...startedAt.values())).toBeLessThanOrEqual(11);

    // What is recorded: every creation with its creator, your answers, the analyzer's firings and skips.
    expect((await ledger.history({ type: PROCESS_EVENTS.skipped })).length).toBeGreaterThanOrEqual(
      1,
    );
    expect((await ledger.requests({ addressee: 'you' })).every((one) => one.state !== 'open')).toBe(
      true,
    );
    expect(
      (await ledger.history({ type: INBOX_EVENTS.requestRaised })).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      readFileSync(path.join(home, 'processes', 'analyzer', 'process.toml'), 'utf8'),
    ).toContain('no-new-events');
  }, 240_000);
});
