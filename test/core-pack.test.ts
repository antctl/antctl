// P11 phase 9: the core pack (FR-16.09–FR-16.14, FR-16.18, FR-16.19, FR-16.02–FR-16.04; DESIGN
// Part B, B1–B6, B10, B11; P11 point 0.16). Lints on every example of the pack: each manifest
// valid, every `antctl …` line in its text parsing against the real command definitions, every
// ability, event type and check it names existing in the app, and each person and process copying
// cleanly with `create … --files` and loading as valid. Then, with the fake tool following a
// scripted reading of the flows: the orchestrator splits a goal into a plan; its caretaker hands it
// to a backup lane on `quota.threshold` and back on `quota.freed`; the rich inbox's step adds the
// evidence to a request to you; the settings watch fires on an `agent.mismatch` row.
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCaller } from '../src/cli/caller.js';
import { Daemon } from '../src/daemon/daemon.js';
import { fireProcesses } from '../src/daemon/fire.js';
import { eventTypeOf, runHooks } from '../src/daemon/hooks.js';
import { EXAMPLES_DIR } from '../src/example/index.js';
import { ModHost } from '../src/host/client.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { kindOfFolder } from '../src/mods/kinds.js';
import { COMMAND, ENV_PREFIX } from '../src/name.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, core, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { describePackLints, packExamples } from './pack-lints.js';
import { folder } from './work-helpers.js';

const PACK = path.join(EXAMPLES_DIR, 'core');

describePackLints('core', {
  examples: [
    'core/approvals',
    'core/caretaker',
    'core/defaults',
    'core/hiring',
    'core/interviewer',
    'core/lesson-cleanup',
    'core/lesson-review',
    'core/monitor',
    'core/orchestrator',
    'core/researcher',
    'core/rich-inbox',
    'core/settings-watch',
    'core/tester',
  ],
  hooks: ['caretaker-watch', 'rich-inbox-step', 'settings-watch-step'],
  commands: 30,
});

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 300, wakeWindowMs: 0 },
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 60_000, startTimeoutMs: 15_000 },
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

interface Fleet {
  home: string;
  ledger: Ledger;
  sessions: string;
  host: ModHost;
  loader: PartsLoader;
}

/** A folder with the fake tool's lanes ready, the ledger as the harness, and a host. */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const ledger = await core(home);
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  const host = new ModHost({ env: { ...process.env } });
  cleanups.push(
    () => ledger.close(),
    () => host.stop(),
  );
  return { home, ledger, sessions, host, loader: new PartsLoader({ home }) };
}

/** The fake tool's scripted reading: each rule's calls run when all its texts are in what it reads. */
function script(f: Fleet, rules: { when: string[]; run: string[][] }[]): void {
  writeFileSync(path.join(f.sessions, 'script.json'), JSON.stringify(rules));
}

/** Copies an example's person or process with `create … --files`, and its parts by hand. */
async function copy(f: Fleet, name: string, args: string[]): Promise<void> {
  const files = path.join(PACK, name, 'files');
  const kind = (await packExamples('core')).find((one) => one.name === `core/${name}`)!.manifest!
    .kind;
  await ok(f.home, ['create', kind, name, ...args, '--files', files]);
  for (const kindFolder of readdirSync(files).filter((one) => kindOfFolder(one))) {
    cpSync(path.join(files, kindFolder), path.join(f.home, kindFolder), { recursive: true });
  }
}

/** The last daemon's log, shown when a wait times out. */
let daemonLog: string[] = [];

async function daemon(f: Fleet): Promise<Daemon> {
  daemonLog = [];
  const running = await Daemon.start({
    home: f.home,
    homedir: homedir(),
    env: process.env,
    ledger: f.ledger,
    host: f.host,
    loader: f.loader,
    settings: () => Promise.resolve(SETTINGS),
    log: (line) => void daemonLog.push(line),
  });
  cleanups.push(() => running.stop('the test ended'));
  return running;
}

/** Stretched like the test time limits on a slower machine (vitest.config.ts). */
const SCALE = Number(process.env[`${ENV_PREFIX}TEST_TIMEOUT_SCALE`]) || 1;

async function until(
  what: string,
  test: () => Promise<boolean>,
  ms = 60_000 * SCALE,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) {
      const log = daemonLog.slice(-40).join('\n');
      throw new Error(`timed out waiting for ${what}; the daemon's log:\n${log}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function defaultLane(home: string, person: string): string | undefined {
  const text = readFileSync(path.join(home, 'persons', person, 'person.toml'), 'utf8');
  return /^default_lane = "([^"]+)"/m.exec(text)?.[1];
}

describe('the core pack at work, with the fake tool (B1, B5, B10)', () => {
  it(
    'the orchestrator, woken for a goal it plans, splits it into a plan (FR-16.09)',
    async () => {
      const f = await fleet();
      await copy(f, 'orchestrator', ['--lane', 'fake/print-report']);
      await copy(f, 'researcher', ['--lane', 'fake/report']);
      const goal = await addGoal(f.home, [
        'Compare three static site tools',
        '--planner',
        'orchestrator',
      ]);
      const plan = path.join(tempDir(), 'plan.toml');
      writeFileSync(
        plan,
        [
          '[[task]]',
          'key = "research"',
          'to = "researcher"',
          'task = "Find three static site tools and compare them"',
          'done_when = "A doc compares three tools with a source each"',
          '',
        ].join('\n'),
      );
      // Named its planner, it's woken by the goal's creation (FR-09.22); its flow says to plan a
      // goal with `antctl plan`, and the fake reads it and does so.
      script(f, [
        {
          when: ['# Plan a goal', 'Compare three static site tools'],
          run: [['plan', goal, '--file', plan, '--why', 'first plan']],
        },
      ]);
      await daemon(f);
      await until('the plan', async () => (await f.ledger.planVersions(goal)).length > 0).catch(
        async (error: Error) => {
          // What happened instead, for a failure on a machine you can't look at (CI).
          const runs = (await f.ledger.allRuns()).map((one) => [
            one.state,
            one.endReason,
            one.lane,
          ]);
          const sessions = readdirSync(f.sessions);
          const logs = readdirSync(f.home, { recursive: true, encoding: 'utf8' })
            .filter((one) => one.endsWith('full.jsonl'))
            .map((one) => readFileSync(path.join(f.home, one), 'utf8').slice(-4000));
          throw new Error(
            [
              error.message,
              `runs: ${JSON.stringify(runs)}`,
              `sessions: ${sessions.join(', ')}`,
              'logs:',
              ...logs,
            ].join('\n'),
          );
        },
      );
      const [version] = await f.ledger.planVersions(goal);
      const task = await f.ledger.task(Object.values(version!.tasks)[0]!);
      expect(task).toMatchObject({ owner: 'person:researcher', goal });
      expect(version!.by).toBe('person:orchestrator');
    },
    120_000 * SCALE,
  );

  it(
    'the caretaker hands the orchestrator to a backup lane on quota.threshold, and back on quota.freed (FR-16.09)',
    async () => {
      const f = await fleet();
      await copy(f, 'orchestrator', ['--lane', 'fake/print-report']);
      await copy(f, 'caretaker', [
        '--report-to',
        'you',
        '--mode',
        'ongoing',
        '--messages',
        '--lane',
        'fake/report',
        '--as',
        'orchestrator',
      ]);
      script(f, [
        {
          when: [
            '# Keep the orchestrator on a lane with quota',
            'quota.threshold for pool other-plan',
          ],
          run: [['handoff', 'orchestrator', '--lane', 'fake/silent']],
        },
        {
          when: ['# Keep the orchestrator on a lane with quota', 'quota.freed for pool other-plan'],
          run: [['handoff', 'orchestrator', '--lane', 'fake/print-report']],
        },
      ]);
      const running = await daemon(f);
      // The first cycle loads the step and starts its cursor.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await f.ledger.append({
        type: 'quota.threshold',
        body: { pool: 'other-plan', reason: 'spare', percent: 82, threshold: 70 },
      });
      running.poke();
      await until(
        'the hand-over',
        async () => defaultLane(f.home, 'orchestrator') === 'fake/silent',
      );
      await until('its firing to end', async () =>
        (await f.ledger.tasks()).every((task) => task.state === 'done'),
      );
      await f.ledger.append({
        type: 'quota.freed',
        body: { pool: 'other-plan', percent: 40, threshold: 70 },
      });
      running.poke();
      await until(
        'the hand-back',
        async () => defaultLane(f.home, 'orchestrator') === 'fake/print-report',
      );
      const handoffs = (await f.ledger.history({})).filter(
        (row) =>
          row.type === 'file.changed' &&
          (row.body as { path?: string }).path === 'persons/orchestrator/person.toml',
      );
      expect(handoffs.length).toBeGreaterThanOrEqual(2);
    },
    120_000 * SCALE,
  );

  it("the rich inbox's step adds the ledger's evidence to a request raised to you (FR-16.18)", async () => {
    const f = await fleet();
    await ok(f.home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const files = path.join(PACK, 'rich-inbox', 'files');
    cpSync(path.join(files, 'hooks'), path.join(f.home, 'hooks'), { recursive: true });
    const deps = {
      ledger: f.ledger,
      home: f.home,
      loader: f.loader,
      host: f.host,
      log: () => undefined,
    };
    await runHooks(deps);
    const goal = await addGoal(f.home, ['Pick a color']);
    const task = (
      JSON.parse(
        await ok(f.home, [
          'assign',
          'ana',
          '--goal',
          goal,
          '--task',
          'Pick it',
          '--done-when',
          'picked',
          '--json',
        ]),
      ) as { id: string }
    ).id;
    const run = await liveRun(f.home, 'person:ana', { task });
    const request = await f.ledger
      .as(runCaller(run.identity))
      .raiseRequest({ to: 'you', question: 'Blue or green?' });
    const result = await runHooks(deps);
    expect(result.ran).toEqual(['hook/rich-inbox-step']);
    const notices = (await f.ledger.inbox('you')).filter(
      (item) => item.kind === 'notice' && item.sender === 'mod:hooks/rich-inbox-step',
    );
    expect(notices).toHaveLength(1);
    const row = await f.ledger.row(notices[0]!.about);
    const text = (row!.body as { text: string }).text;
    expect(text).toContain(`Request ${request.id.slice(-8)} from person:ana: Blue or green?`);
    expect(text).toContain(`\`${COMMAND} ledger show ${task.slice(-8)}\``);
    expect(text).toContain(`\`${COMMAND} decide ${request.id.slice(-8)} <answer> --why <why>\``);
    expect(eventTypeOf(row!)).toBe('hook.notice');
  });

  it('the settings watch fires on an agent.mismatch row (FR-16.13)', async () => {
    const f = await fleet();
    await copy(f, 'settings-watch', [
      '--report-to',
      'you',
      '--mode',
      'ongoing',
      '--messages',
      '--lane',
      'fake/report',
    ]);
    const deps = {
      ledger: f.ledger,
      home: f.home,
      loader: f.loader,
      host: f.host,
      log: () => undefined,
    };
    await runHooks(deps);
    await f.ledger.recordMismatch({
      target: 'person:ana',
      file: 'persons/ana/person.toml',
      differences: ['max_effort'],
    });
    expect((await runHooks(deps)).ran).toEqual(['hook/settings-watch-step']);
    const fired = await fireProcesses({ ...deps, settings: SETTINGS }, Date.now());
    expect(fired.fired).toEqual([
      expect.objectContaining({ process: 'settings-watch', cause: 'message' }),
    ]);
    const task = await f.ledger.task(fired.fired[0]!.task!);
    expect(task?.owner).toBe('process:settings-watch');
  });
});
