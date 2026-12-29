// P11 phase 11: the analyzer (FR-14.11, FR-16.01, FR-16.04, FR-16.05; ADR-0026, ADR-0031; P11
// point 0.17). A fresh folder has no analyzer; the first `antctl analyze` copies it from the app's
// examples, with where it came from, and later runs use that copy; after it's retired, the next one
// is `analyzer-2`. With the fake tool following a scripted reading of its flow, its run reads the
// ledger, writes a proposal and asks you; nothing is created before your answer, and `decide <id> 1`
// starts the run that creates it. Ongoing, an evening with nothing new in the ledger is skipped with
// no run (the built-in `no-new-events` check), and one after a new goal fires.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANALYZE_SCHEDULE } from '../src/cli/analyze.js';
import { main } from '../src/cli/main.js';
import { Daemon } from '../src/daemon/daemon.js';
import { fireProcesses } from '../src/daemon/fire.js';
import { EXAMPLES_DIR } from '../src/example/index.js';
import { checkExample } from '../src/example/manifest.js';
import { ModHost } from '../src/host/client.js';
import { PROCESS_EVENTS, REGISTRY_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { noStore } from './fake-store.js';
import { addGoal, core } from './goal-helpers.js';
import { tempDir, withoutAgentTools } from './helpers.js';
import { commandLines, unparsed } from './pack-lints.js';
import { folder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

const FLOW = '# Analyze how the owner works';

/** `antctl <argv>` in this process, the agent tools out of reach, the examples given. */
async function run(
  home: string,
  argv: string[],
  examplesDir = EXAMPLES_DIR,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: withoutAgentTools(process.env),
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    examplesDir,
  });
  return { code, stdout, stderr };
}

/** A folder whose only ready mid lane is `fake/silent`, the analyzer's tier; the ledger. */
async function fleet(): Promise<{ home: string; sessions: string; ledger: Ledger }> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  await ledger.setLaneStates([
    { lane: 'fake/silent', installed: true },
    { lane: 'fake/report', installed: true },
  ]);
  return { home, sessions, ledger };
}

/** The fake tool's scripted reading of the analyzer's flow. */
function script(sessions: string, rules: object[]): void {
  writeFileSync(path.join(sessions, 'script.json'), JSON.stringify(rules));
}

/** Its first run proposes one person and asks you; the run your answer starts creates it. */
const PROPOSE = [
  {
    when: [FLOW, 'Fired by'],
    unless: ['Answers to your requests'],
    write: [
      [
        'proposals/1/proposal.md',
        `# 1. A reviewer for the morning pull requests\n\nYou reviewed one five times.\n\n\`${COMMAND} create person pr-reviewer --lane fake/report --files {outputs}/proposals/1/files\`\n`,
      ],
      ['proposals/1/files/person.md', '# PR reviewer\n\nReviews the morning pull requests.\n'],
    ],
    run: [
      ['status', '--json'],
      ['stats', '--json'],
      ['ledger', 'feed', '--since', '30d', '--json'],
      [
        'request',
        'you',
        '1 proposals in {outputs}/proposals: 1. A reviewer for the morning pull requests. Answer with the numbers to create (e.g. 1,3), or none.',
      ],
    ],
  },
  {
    when: ['Answers to your requests'],
    run: [
      [
        'create',
        'person',
        'pr-reviewer',
        '--lane',
        'fake/report',
        '--files',
        '{outputs}/proposals/1/files',
      ],
      [
        'report',
        '--status',
        'done',
        '--summary',
        'created pr-reviewer',
        '--outputs',
        'none',
        '--unsure',
        'none',
        '--next',
        'none',
      ],
    ],
  },
];

describe('`antctl analyze` (FR-14.11)', () => {
  it('copies the analyzer on first use, proposes, and creates only what you answer', async () => {
    const f = await fleet();
    expect(existsSync(path.join(f.home, 'processes', 'analyzer'))).toBe(false);
    script(f.sessions, PROPOSE);

    const first = await run(f.home, ['analyze']);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain('into processes/analyzer/');
    expect(first.stdout).toContain('is waiting-decision');
    expect(first.stdout).toContain('1. A reviewer for the morning pull requests');
    const [request] = await f.ledger.requests({ addressee: 'you', state: 'open' });
    expect(first.stdout).toContain(
      `answer with: ${COMMAND} answer ${request!.id.slice(-8)} "<numbers, or none>"`,
    );
    // The copy is the example's process.md, records where it came from, and has no abilities.
    expect(readFileSync(path.join(f.home, 'processes', 'analyzer', 'process.md'), 'utf8')).toBe(
      readFileSync(path.join(EXAMPLES_DIR, 'analyzer', 'files', 'process.md'), 'utf8'),
    );
    const created = (await f.ledger.history({ type: REGISTRY_EVENTS.processCreated }))[0]!;
    expect(created.body).toMatchObject({
      name: 'analyzer',
      creator: 'you',
      from: expect.stringMatching(/^analyzer@[0-9]+[.][0-9]+[.][0-9]+$/),
    });
    expect(
      readFileSync(path.join(f.home, 'processes', 'analyzer', 'process.toml'), 'utf8'),
    ).toMatch(/^abilities = \[\]$/m);
    // Fired by you, once; the run read the ledger and created nothing before the answer.
    const fired = await f.ledger.history({ type: PROCESS_EVENTS.fired });
    expect(fired.map((row) => row.body)).toEqual([
      expect.objectContaining({ process: 'analyzer', cause: 'command', by: 'you' }),
    ]);
    expect((await f.ledger.agents()).map((agent) => agent.ref)).toEqual(['process:analyzer']);

    // Your answer: the next `analyze` continues the task, whose run creates the proposal.
    expect((await run(f.home, ['decide', request!.id.slice(-8), '1'])).code).toBe(0);
    const second = await run(f.home, ['analyze']);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stderr).toContain("continuing analyzer's open task");
    expect(second.stdout).toContain('it reported done: created pr-reviewer');
    const agents = await f.ledger.agents();
    expect(agents.map((agent) => [agent.ref, agent.creator])).toEqual([
      ['process:analyzer', 'you'],
      ['person:pr-reviewer', 'process:analyzer'],
    ]);
    expect(await f.ledger.history({ type: PROCESS_EVENTS.fired })).toHaveLength(1);
  }, 120_000);

  it('uses your copy later, and copies analyzer-2 once yours is retired', async () => {
    const f = await fleet();
    script(f.sessions, [
      {
        when: [FLOW, 'Fired by'],
        run: [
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
    ]);
    expect((await run(f.home, ['analyze'])).code).toBe(0);
    const again = await run(f.home, ['analyze', '--once']);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).not.toContain('copied the analyzer');
    expect(again.stdout).toContain('it reported done: nothing to propose');
    expect(await f.ledger.history({ type: PROCESS_EVENTS.fired })).toHaveLength(2);
    expect((await run(f.home, ['retire', 'process', 'analyzer'])).code).toBe(0);
    const fresh = await run(f.home, ['analyze']);
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(fresh.stdout).toContain('into processes/analyzer-2/');
    const names = (await f.ledger.history({ type: REGISTRY_EVENTS.processCreated })).map(
      (row) => (row.body as { name: string; from: string }).name,
    );
    expect(names).toEqual(['analyzer', 'analyzer-2']);
  }, 120_000);

  it("says it's missing when the app has no examples, and refuses a run or both modes", async () => {
    const f = await fleet();
    const missing = await run(f.home, ['analyze'], path.join(tempDir(), 'no-examples'));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("the analyzer isn't installed with this app");
    expect((await run(f.home, ['analyze', '--once', '--ongoing'])).code).toBe(2);
    expect((await run(f.home, ['analyze', '--schedule', '0 20 * * *'])).code).toBe(2);
    expect((await run(f.home, ['analyze', '--ongoing', '--schedule', 'soon'])).code).toBe(2);
    expect(await f.ledger.agents()).toEqual([]);
  });

  it('ongoing: skips an evening with nothing new, with no run, and fires after a new goal (no-new-events)', async () => {
    const f = await fleet();
    script(f.sessions, [
      {
        when: [FLOW, 'Fired by'],
        run: [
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
    ]);
    const ongoing = await run(f.home, ['analyze', '--ongoing']);
    expect(ongoing.code, ongoing.stderr).toBe(0);
    expect(ongoing.stdout).toContain(`analyzer runs on "${ANALYZE_SCHEDULE}"`);
    const toml = readFileSync(path.join(f.home, 'processes', 'analyzer', 'process.toml'), 'utf8');
    expect(toml).toMatch(/^mode = "ongoing"$/m);
    expect(toml).toMatch(/^skip_if = "no-new-events"$/m);
    expect(toml).toMatch(/^schedule = "0 20 \* \* \*"$/m);
    expect(await f.ledger.tasks({})).toEqual([]);

    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger: f.ledger });
    cleanups.push(
      () => host.stop(),
      () => pipe.stop(),
    );
    const loader = new PartsLoader({ home: f.home });
    const deps = {
      ledger: f.ledger,
      home: f.home,
      loader,
      host,
      settings: DEFAULT_SETTINGS,
      log: () => undefined,
    };
    const evening = (days: number): number => {
      const at = new Date();
      at.setDate(at.getDate() + days);
      at.setHours(20, 5, 0, 0);
      return at.getTime();
    };
    // The first evening runs: nothing fired before.
    const first = await fireProcesses(deps, evening(1));
    expect(first.fired).toEqual([
      expect.objectContaining({ process: 'analyzer', cause: 'schedule' }),
    ]);
    const task = (await f.ledger.task(first.fired[0]!.task!))!;
    const started = await startTask(
      {
        home: f.home,
        homedir: tempDir(),
        env: withoutAgentTools(process.env),
        settings: DEFAULT_SETTINGS,
        ledger: f.ledger,
        host,
        receiver: pipe,
        loader,
      },
      { task },
    );
    expect(started.outcome?.reason, started.refused).toBe('report');
    // Only bookkeeping since: the next evening is skipped, with no task and no run.
    await f.ledger.append({
      type: 'quota.observation',
      body: { pool: 'fake-plan', windows: [] },
    });
    const quiet = await fireProcesses(deps, evening(2));
    expect(quiet.fired).toEqual([
      expect.objectContaining({
        process: 'analyzer',
        skipped: expect.stringContaining('nothing new'),
      }),
    ]);
    expect(await f.ledger.tasks({})).toHaveLength(1);
    expect(await f.ledger.history({ type: PROCESS_EVENTS.skipped })).toHaveLength(1);
    // A new goal: the evening after fires.
    await addGoal(f.home, ['Tidy the docs']);
    const busy = await fireProcesses(deps, evening(3));
    expect(busy.fired).toEqual([
      expect.objectContaining({ process: 'analyzer', task: expect.any(String) }),
    ]);
    expect(busy.fired[0]!.skipped).toBeUndefined();

    // `--once` sets it back, and runs the firing that waits.
    const once = await run(f.home, ['analyze', '--once']);
    expect(once.code, once.stderr).toBe(0);
    expect(once.stdout).toContain('it reported done: nothing to propose');
    const back = readFileSync(path.join(f.home, 'processes', 'analyzer', 'process.toml'), 'utf8');
    expect(back).toMatch(/^mode = "once"$/m);
    expect(back).not.toMatch(/^skip_if =/m);
    expect(back).not.toMatch(/^schedule =/m);
  }, 120_000);
});

describe('`antctl analyze` with the daemon on (FR-14.11)', () => {
  it('fires the analyzer, waits for the daemon to run it, and prints the proposals', async () => {
    const f = await fleet();
    script(f.sessions, PROPOSE);
    const host = new ModHost({ env: { ...process.env } });
    const daemon = await Daemon.start({
      home: f.home,
      homedir: tempDir(),
      env: withoutAgentTools(process.env),
      ledger: f.ledger,
      host,
      loader: new PartsLoader({ home: f.home }),
      settings: () =>
        Promise.resolve({
          ...DEFAULT_SETTINGS,
          daemon: { ...DEFAULT_SETTINGS.daemon, cycleMs: 300, wakeWindowMs: 0 },
        }),
      log: () => undefined,
    });
    cleanups.push(
      () => host.stop(),
      () => daemon.stop('the test ended'),
    );
    const analyzed = await run(f.home, ['analyze']);
    expect(analyzed.code, analyzed.stderr).toBe(0);
    expect(analyzed.stderr).toContain('the background helper runs task');
    expect(analyzed.stdout).toContain('is waiting-decision');
    expect(analyzed.stdout).toContain('1. A reviewer for the morning pull requests');
    expect((await f.ledger.agents()).map((agent) => agent.ref)).toEqual(['process:analyzer']);
  }, 120_000);
});

describe('the analyzer example (FR-14.11, FR-16.02–FR-16.04)', () => {
  it('loads, holds only its process.md, suggests the shipped check, and names only real commands', async () => {
    const folder = path.join(EXAMPLES_DIR, 'analyzer');
    const example = await checkExample(folder, 'analyzer');
    expect(example.problems).toEqual([]);
    expect(example.manifest).toMatchObject({
      kind: 'process',
      suggests: { tier: 'mid', mode: 'once', skip_if: 'no-new-events' },
    });
    expect(example.manifest!.suggests!.abilities).toBeUndefined();
    expect(readdirSync(path.join(folder, 'files'))).toEqual(['process.md']);
    const text = readFileSync(path.join(folder, 'files', 'process.md'), 'utf8');
    const lines = commandLines(text).map((line) => ({ where: 'process.md', line }));
    expect(lines.length).toBeGreaterThan(5);
    expect(await unparsed(lines)).toEqual([]);
  });
});
