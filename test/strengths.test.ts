// P10 phase 6: strengths from the scorecard (FR-13.16, ADR-0030 point 11; P10 point 0.12): once a
// day in the daemon cycle and after each `antctl rate`, a kind passed at 80% or more over at
// least 5 tasks is added to a lane's strengths and one passed below 50% removed; 4 tasks change
// nothing; each change is one line in lanes.toml with a `lane.learned` row giving the numbers, and
// a file-history version as `core`; your own entries stay as you left them; a guessed strength
// naming no kind stays; no model is called.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lanesPath, readLanes } from '../src/lanes/lanes-file.js';
import { SCORE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { checkReport } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import {
  STRENGTHS_CURSOR,
  correctStrengths,
  dailyStrengths,
  kindStats,
  strengthChanges,
} from '../src/scorecard/strengths.js';
import { addGoal, ok, withCore } from './goal-helpers.js';
import { folder } from './work-helpers.js';

const LUNA = 'codex/luna';
const HAIKU = 'claude-code/haiku';
const SONNET = 'claude-code/sonnet';

// haiku's strengths are init's guesses: `refactor` a kind, `reasoning` naming no kind.
const LANES = `
[lanes."${HAIKU}"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
strengths = ["refactor", "reasoning"] # guessed

[lanes."${LUNA}"]
tool = "codex"
model = "luna"
vendor = "openai"
pool = "codex-plan"
tier = "cheap"

[lanes."${SONNET}"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "mid"
`;

/** A folder with the lanes above recorded as its first version, and ana. */
async function fleet(): Promise<string> {
  const home = await folder();
  writeFileSync(lanesPath(home), LANES);
  await ok(home, ['create', 'person', 'ana', '--lane', HAIKU]);
  return home;
}

/** `passed` and `failed` final `refactor` tasks on `lane`, made with one plan. */
async function tasksOn(
  home: string,
  lane: string,
  passed: number,
  failed: number,
): Promise<string[]> {
  const goal = await addGoal(home, [`refactor on ${lane}`]);
  const count = passed + failed;
  const plan = path.join(home, `plan-${lane.replace('/', '-')}.toml`);
  writeFileSync(
    plan,
    Array.from(
      { length: count },
      (_, n) =>
        `[[task]]\nkey = "t${n}"\nto = "ana"\nlane = "${lane}"\nkind = "refactor"\ntask = "x"\ndone_when = "y"\n`,
    ).join('\n'),
  );
  await ok(home, ['plan', goal, '--file', plan]);
  return withCore(home, async (ledger) => {
    const tasks = await ledger.tasks({ goal });
    for (const [n, task] of tasks.entries()) await finish(ledger, task.id, lane, n < passed);
    return tasks.map((task) => task.id);
  });
}

async function finish(ledger: Ledger, task: string, lane: string, pass: boolean): Promise<void> {
  const run = await ledger.startRun({
    task,
    kind: 'task',
    lane,
    why: 'test',
    effort: 'low',
    agent: 'person:ana',
  });
  const status = pass ? 'done' : 'failed';
  const checked = checkReport({
    status,
    summary: 's',
    outputs: 'none',
    unsure: 'none',
    next: 'none',
  });
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  const identity = {
    run: run.id,
    task,
    runKind: 'task' as const,
    turn: 1,
    agent: 'person:ana' as const,
  };
  await recordReport(ledger, identity, checked.report, 'command');
  const after = await endTask(ledger, (await ledger.run(run.id))!, 'report', {
    report: { status, outputs: [] },
    interruptionsInARow: 2,
  });
  await ledger.endRun(run.id, { reason: 'report', ...(after ? { task: after } : {}) });
  if (!pass) await ledger.decideTask(task, 'fail');
}

const deps = (home: string, ledger: Ledger) => ({ ledger, home, settings: DEFAULT_SETTINGS });

const strengthsOf = async (home: string, lane: string) =>
  (await readLanes(home)).file.lanes[lane]!.strengths;

describe('the rule (FR-13.16)', () => {
  it('adds at 80% over 5 or more tasks, removes below 50%, and leaves fewer tasks alone', () => {
    const stat = (lane: string, tasks: number, passed: number) => ({
      lane,
      kind: 'refactor',
      tasks,
      passed,
      rate: passed / tasks,
    });
    const lanes = {
      lanes: {
        a: { strengths: [] },
        b: { strengths: ['refactor'] },
        c: { strengths: [] },
        d: { strengths: ['refactor'] },
      },
      pools: {},
    } as never;
    const rules = DEFAULT_SETTINGS.scorecard;
    const found = strengthChanges(
      [stat('a', 9, 9), stat('b', 9, 4), stat('c', 4, 4), stat('d', 10, 5)],
      lanes,
      rules,
    );
    expect(found.changes.map((one) => [one.lane, one.change])).toEqual([
      ['a', 'added'],
      ['b', 'removed'],
    ]);
    // Exactly 80% adds; exactly 50% keeps.
    expect(strengthChanges([stat('a', 5, 4)], lanes, rules).changes).toHaveLength(1);
    // 5 of 9 (56%) is between the two: kept, not added.
    expect(strengthChanges([stat('b', 9, 5), stat('a', 9, 5)], lanes, rules).changes).toEqual([]);
    expect(strengthChanges([stat('d', 10, 5)], lanes, rules).changes).toHaveLength(0);
    // An entry you set is left to you.
    expect(strengthChanges([stat('a', 9, 9)], lanes, rules, () => true)).toMatchObject({
      changes: [],
      yours: [{ lane: 'a', change: 'added' }],
    });
    expect(kindStats([])).toEqual([]);
  });
});

describe('strengths corrected from the scorecard (FR-13.16, ADR-0030 point 11)', () => {
  it('adds refactor after 9 of 9, removes it after 4 of 9, leaves 4 tasks alone, one line and one row each', async () => {
    const home = await fleet();
    await tasksOn(home, LUNA, 9, 0);
    await tasksOn(home, HAIKU, 4, 5);
    await tasksOn(home, SONNET, 4, 0);
    const before = readFileSync(lanesPath(home), 'utf8');
    const result = await withCore(home, (ledger) => correctStrengths(deps(home, ledger)));
    expect(result.changes.map((one) => [one.lane, one.change, one.passed, one.tasks])).toEqual([
      [HAIKU, 'removed', 4, 9],
      [LUNA, 'added', 9, 9],
    ]);
    expect(await strengthsOf(home, LUNA)).toEqual(['refactor']);
    // The guess that names no kind stays.
    expect(await strengthsOf(home, HAIKU)).toEqual(['reasoning']);
    expect(await strengthsOf(home, SONNET)).toEqual([]);
    // One line each, the comment kept.
    const after = readFileSync(lanesPath(home), 'utf8');
    const lines = (text: string) => text.split('\n');
    expect(lines(after).filter((line) => !lines(before).includes(line))).toEqual([
      'strengths = ["reasoning"] # guessed',
      'strengths = ["refactor"]',
    ]);
    await withCore(home, async (ledger) => {
      const rows = await ledger.history({ type: SCORE_EVENTS.laneLearned });
      expect(rows.map((row) => row.body)).toEqual([
        expect.objectContaining({
          lane: HAIKU,
          key: 'strengths',
          kind: 'refactor',
          change: 'removed',
          tasks: 9,
          passed: 4,
          rate: 0.444,
          value: ['reasoning'],
          previous: ['refactor', 'reasoning'],
        }),
        expect.objectContaining({ lane: LUNA, change: 'added', tasks: 9, passed: 9, rate: 1 }),
      ]);
      expect(rows.every((row) => row.actor === 'core')).toBe(true);
      expect((await ledger.fileChanges('lanes.toml')).at(-1)).toMatchObject({ actor: 'core' });
      // No model was called: no run started by the correction.
      expect(await ledger.history({ type: 'run.started', since: rows[0]!.at })).toEqual([]);
    });
    // Nothing more to do the second time.
    expect(
      (await withCore(home, (ledger) => correctStrengths(deps(home, ledger)))).changes,
    ).toEqual([]);
    // status shows which were learned, and when.
    const status = await ok(home, ['status', '--lanes']);
    expect(status).toMatch(
      /codex\/luna strengths: refactor \(learned \d{4}-\d\d-\d\d \d\d:\d\dZ\)/,
    );
    expect(status).toContain('claude-code/haiku strengths: reasoning\n');
    const json = JSON.parse(await ok(home, ['status', '--full', '--json'])) as {
      lanes: { lane: string; strengths: { kind: string; learned: string | null }[] }[];
    };
    expect(json.lanes.find((lane) => lane.lane === LUNA)?.strengths).toEqual([
      { kind: 'refactor', learned: expect.any(String) },
    ]);
  });

  it("doesn't add back a strength you removed by hand, nor remove one you added", async () => {
    const home = await fleet();
    await tasksOn(home, LUNA, 9, 0);
    await withCore(home, (ledger) => correctStrengths(deps(home, ledger)));
    expect(await strengthsOf(home, LUNA)).toEqual(['refactor']);
    // You take it out, and add one to sonnet, which does badly at it.
    const text = readFileSync(lanesPath(home), 'utf8');
    writeFileSync(
      lanesPath(home),
      text
        .replace('strengths = ["refactor"]', 'strengths = [] # not for us')
        .replace('tier = "mid"\n', 'tier = "mid"\nstrengths = ["refactor"]\n'),
    );
    await ok(home, ['status']);
    await tasksOn(home, SONNET, 1, 5);
    const again = await withCore(home, (ledger) => correctStrengths(deps(home, ledger)));
    expect(again.changes).toEqual([]);
    expect(again.yours.map((one) => [one.lane, one.change])).toEqual([
      [SONNET, 'removed'],
      [LUNA, 'added'],
    ]);
    expect(await strengthsOf(home, LUNA)).toEqual([]);
    expect(await strengthsOf(home, SONNET)).toEqual(['refactor']);
  });

  it('runs once a day in the daemon cycle, and after each rating', async () => {
    const home = await fleet();
    const tasks = await tasksOn(home, LUNA, 4, 0);
    let now = Date.now();
    const daily = () =>
      withCore(home, (ledger) => dailyStrengths({ ...deps(home, ledger), clock: () => now }));
    // Four tasks: nothing to change, and the day's check is done.
    expect((await daily())?.changes).toEqual([]);
    expect(await withCore(home, (ledger) => ledger.cursor(STRENGTHS_CURSOR))).toBeDefined();
    await tasksOn(home, LUNA, 1, 0);
    // Not due again within the day.
    now += 60 * 60_000;
    expect(await daily()).toBeUndefined();
    now += 24 * 60 * 60_000;
    expect((await daily())?.changes.map((one) => one.lane)).toEqual([LUNA]);
    // A rating corrects them at once: one bad rating leaves 4 of 5 passing (80%), a second 3 of 5,
    // between the two thresholds; a third takes it below 50% and removes it.
    expect(await ok(home, ['rate', tasks[0]!, 'bad'])).not.toContain('strengths');
    await ok(home, ['rate', tasks[1]!, 'bad']);
    const third = await ok(home, ['rate', tasks[2]!, 'bad']);
    expect(third).toContain("refactor removed from codex/luna's strengths (2 of 5 passed)");
    expect(await strengthsOf(home, LUNA)).toEqual([]);
  });
});
