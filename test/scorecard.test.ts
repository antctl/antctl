// P10 phase 4: the scorecard and `antctl rate` (FR-13.14, FR-13.15, FR-03.23; ADR-0030 point 11;
// P10 points 0.10, 0.11 and 0.13): final tasks counted under the lane, effort, person and kind of
// the run that ended them; your rating outweighing everything; a review that asked for changes
// counted against the reviewed task; `rate` yours only; the effort hint printed by `assign` and
// `plan` and carried by the move-up line, shown and never applied.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunIdentity } from '../src/cli/caller.js';
import type { Effort } from '../src/lanes/effort.js';
import { SCORE_EVENTS, type ScoreFact } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { checkReport, type ReportFields } from '../src/reports/report.js';
import { BUILT_IN_OUTPUT_TYPES } from '../src/reports/types.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { tokenForTurn } from '../src/runs/token.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { effortHint, hintBelow, laneHints, passes, scorecard } from '../src/scorecard/scorecard.js';
import { addGoal, assign, fleet, longTaskId, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';

const HAIKU = 'claude-code/haiku';
const LUNA = 'codex/luna';
const SHA = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';

interface Ran {
  run: string;
  identity: RunIdentity;
  env: NodeJS.ProcessEnv;
}

/** A run of `task` by `agent` on `lane` at `effort`, with its token. */
async function startRun(
  home: string,
  task: string,
  options: { lane?: string; effort?: Effort; agent?: `person:${string}` } = {},
): Promise<Ran> {
  return withCore(home, async (ledger) => {
    const agent = options.agent ?? 'person:ana';
    const run = await ledger.startRun({
      task,
      kind: 'task',
      lane: options.lane ?? HAIKU,
      why: 'test',
      effort: options.effort ?? 'low',
      agent,
    });
    const identity: RunIdentity = { run: run.id, task, runKind: 'task', turn: 1, agent };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, identity, env: { [RUN_TOKEN_ENV]: token } };
  });
}

/** Hands in `fields` as the run's report and ends it as ADR-0022's table says. */
async function report(home: string, ran: Ran, fields: ReportFields): Promise<void> {
  const checked = checkReport(
    { summary: 'did it', outputs: 'none', unsure: 'none', next: 'none', ...fields },
    Date.now(),
    BUILT_IN_OUTPUT_TYPES,
  );
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  await withCore(home, async (ledger) => {
    await recordReport(ledger, ran.identity, checked.report, 'command');
    const row = (await ledger.run(ran.run))!;
    const reported = (await ledger.report(ran.run))!;
    const reason: EndReason = 'report';
    const task = await endTask(ledger, row, reason, {
      report: { status: reported.status as 'done', outputs: reported.outputs },
      interruptionsInARow: 2,
    });
    await ledger.endRun(ran.run, { reason, ...(task ? { task } : {}) });
  });
}

/** A new task for ana in `goal`, with `kind` when given, at `effort`. */
async function newTask(
  home: string,
  goal: string,
  options: { kind?: string; effort?: Effort; lane?: string } = {},
): Promise<string> {
  return assign(home, [
    'ana',
    '--goal',
    goal,
    '--task',
    'a task',
    '--done-when',
    'done',
    ...(options.kind ? ['--kind', options.kind] : []),
    ...(options.effort ? ['--effort', options.effort] : []),
    ...(options.lane ? ['--lane', options.lane] : []),
  ]);
}

/** A task run once to `done`, or to `failed` (the run's `failed` report, then your `fail`). */
async function finished(
  home: string,
  goal: string,
  options: { kind?: string; effort?: Effort; lane?: string; pass: boolean },
): Promise<string> {
  const task = await newTask(home, goal, options);
  const ran = await startRun(home, task, options);
  await report(home, ran, { status: options.pass ? 'done' : 'failed' });
  if (!options.pass) await ok(home, ['task', task, 'fail']);
  return task;
}

function fact(overrides: Partial<ScoreFact>): ScoreFact {
  return {
    task: 't',
    kind: 'docs',
    state: 'done',
    goal: null,
    project: null,
    at: '2026-12-10T00:00:00.000Z',
    lane: HAIKU,
    person: 'person:ana',
    effort: 'low',
    rating: null,
    failed: 0,
    changes: 0,
    redos: 0,
    stuck: 0,
    interrupted: 0,
    ms: 0,
    usage: [],
    ...overrides,
  };
}

describe('the pass rule and the hint (FR-13.14, FR-13.15)', () => {
  it('passes a done task you did not rate bad, and a good-rated one whatever its state', () => {
    expect(passes({ state: 'done', rating: null })).toBe(true);
    expect(passes({ state: 'done', rating: 'bad' })).toBe(false);
    expect(passes({ state: 'failed', rating: 'good' })).toBe(true);
    expect(passes({ state: 'dropped', rating: null })).toBe(false);
  });

  it('counts tokens without cost or cache reads, and groups every combination apart', () => {
    const groups = scorecard(
      [
        fact({
          usage: [
            { lane: HAIKU, unit: 'tokens', amounts: { input: 100, cache_read: 900, cost_usd: 9 } },
          ],
        }),
        fact({ effort: 'medium', state: 'failed', failed: 2 }),
        fact({ kind: null }),
      ],
      ['effort', 'kind'],
    );
    expect(groups.map((group) => [group.key, group.tasks, group.passed, group.quota])).toEqual([
      [{ effort: 'low', kind: 'docs' }, 1, 1, 100],
      [{ effort: 'low', kind: 'none' }, 1, 1, 0],
      [{ effort: 'medium', kind: 'docs' }, 1, 0, 0],
    ]);
    expect(groups[2]).toMatchObject({ failed: 2, passRate: 0 });
  });

  it('shows the lowest effort whose last `streak` tasks all passed, only when lower than asked', () => {
    const three = [1, 2, 3].map(() => fact({}));
    expect(effortHint(three, 'docs', HAIKU, 3)).toBe('low');
    expect(effortHint(three.slice(1), 'docs', HAIKU, 3)).toBeUndefined();
    expect(effortHint([...three, fact({ state: 'failed' })], 'docs', HAIKU, 3)).toBeUndefined();
    // An older failure no longer counts once three passes follow it.
    expect(effortHint([fact({ state: 'failed' }), ...three], 'docs', HAIKU, 3)).toBe('low');
    expect(effortHint(three, null, HAIKU, 3)).toBeUndefined();
    expect(hintBelow(three, { kind: 'docs', lane: HAIKU, asked: 'medium', streak: 3 })).toBe(
      'docs on claude-code/haiku: low has passed the last 3',
    );
    expect(
      hintBelow(three, { kind: 'docs', lane: HAIKU, asked: 'low', streak: 3 }),
    ).toBeUndefined();
    expect(laneHints([...three, fact({ lane: LUNA, kind: 'docs' })], 'docs', 3)).toEqual([
      'docs on claude-code/haiku: low has passed the last 3',
    ]);
  });
});

describe('the scorecard from the ledger (FR-13.14, ADR-0030 point 11)', () => {
  it('counts runs at different efforts apart, kinds apart, and a task with no kind under none', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['score']);
    await finished(home, goal, { kind: 'docs', effort: 'low', pass: true });
    await finished(home, goal, { kind: 'docs', effort: 'medium', pass: true });
    await finished(home, goal, { kind: 'docs', effort: 'medium', pass: false });
    await finished(home, goal, { kind: 'refactor', effort: 'low', pass: true });
    await finished(home, goal, { effort: 'low', pass: false });
    // A task still open isn't counted.
    await newTask(home, goal, { kind: 'docs' });
    const facts = await withCore(home, (ledger) => ledger.scoreFacts());
    expect(facts).toHaveLength(5);
    const groups = scorecard(facts, ['lane', 'effort', 'person', 'kind']);
    expect(
      groups.map((group) => [
        group.key.effort,
        group.key.kind,
        group.key.person,
        group.tasks,
        group.passed,
        group.failed,
      ]),
    ).toEqual([
      ['low', 'docs', 'person:ana', 1, 1, 0],
      ['low', 'none', 'person:ana', 1, 0, 1],
      ['low', 'refactor', 'person:ana', 1, 1, 0],
      ['medium', 'docs', 'person:ana', 2, 1, 1],
    ]);
  });

  it('counts a task under the run that ended it, with its redo turns and turn time', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['score']);
    const task = await newTask(home, goal, { kind: 'docs' });
    const first = await startRun(home, task, { lane: HAIKU, effort: 'low' });
    await withCore(home, async (ledger) => {
      await ledger.append({
        type: 'run.turn',
        body: { run: first.run, task, turn: 1, ms: 1200, prompt_kind: 'brief' },
      });
      await ledger.append({
        type: 'run.turn',
        body: { run: first.run, task, turn: 2, ms: 300, prompt_kind: 'redo' },
      });
      await ledger.endRun(first.run, { reason: 'stuck', task: 'awaiting-assigner' });
    });
    await ok(home, ['task', task, 'retry', '--lane', LUNA, '--effort', 'high']);
    const second = await startRun(home, task, { lane: LUNA, effort: 'high' });
    await report(home, second, { status: 'done' });
    const [counted] = await withCore(home, (ledger) => ledger.scoreFacts());
    expect(counted).toMatchObject({
      task,
      lane: LUNA,
      effort: 'high',
      state: 'done',
      redos: 1,
      ms: 1500,
      stuck: 1,
    });
  });

  it('counts a review that asked for changes against the reviewed task', async () => {
    const home = await fleet(['ana']);
    await ok(home, [
      'create',
      'person',
      'rev',
      '--lane',
      HAIKU,
      '--ability',
      'other-vendor-review',
    ]);
    await withCore(home, (ledger) =>
      ledger.setLaneStates([HAIKU, LUNA].map((lane) => ({ lane, installed: true }))),
    );
    const goal = await addGoal(home, ['reviewed']);
    const authored = await finished(home, goal, { kind: 'docs', pass: true });
    const review = await assign(home, [
      'rev',
      '--goal',
      goal,
      '--task',
      'review it',
      '--done-when',
      'a verdict',
      '--reviews',
      authored,
    ]);
    const ran = await startRun(home, review, { lane: LUNA, agent: 'person:rev' });
    await report(home, ran, { status: 'done', outputs: `review ${SHA} changes-requested` });
    const facts = await withCore(home, (ledger) => ledger.scoreFacts());
    expect(facts.find((one) => one.task === authored)).toMatchObject({ lane: HAIKU, changes: 1 });
    expect(facts.find((one) => one.task === review)).toMatchObject({ lane: LUNA, changes: 0 });
  });
});

describe('antctl rate (FR-13.15, FR-03.23)', () => {
  it('a done task rated bad does not pass, a failed one rated good does; a later rating replaces', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['rated']);
    const good = await finished(home, goal, { kind: 'docs', pass: true });
    const bad = await finished(home, goal, { kind: 'docs', pass: false });
    expect(await ok(home, ['rate', good, 'bad', '--why', 'wrong file'])).toContain('rated bad');
    expect(await ok(home, ['rate', bad, 'good'])).toContain('rated good');
    const passing = async () =>
      Object.fromEntries(
        (await withCore(home, (ledger) => ledger.scoreFacts())).map((one) => [
          one.task,
          passes(one),
        ]),
      );
    expect(await passing()).toEqual({ [good]: false, [bad]: true });
    expect(await ok(home, ['rate', good, 'good'])).toContain('rated good (was bad)');
    expect(await passing()).toEqual({ [good]: true, [bad]: true });
    // The cache rebuilds the same from the rows.
    await ok(home, ['ledger', 'rebuild']);
    expect(await passing()).toEqual({ [good]: true, [bad]: true });
    const rows = await withCore(home, (ledger) => ledger.history({ type: SCORE_EVENTS.rated }));
    expect(rows.map((row) => row.body)).toEqual([
      { task: good, rating: 'bad', by: 'you', why: 'wrong file' },
      { task: bad, rating: 'good', by: 'you' },
      { task: good, rating: 'good', by: 'you', previous: 'bad' },
    ]);
  });

  it('rates a task that is not final yet, counted once it is', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['later']);
    const task = await newTask(home, goal, { kind: 'docs' });
    expect(await ok(home, ['rate', task, 'bad'])).toContain(
      "it's queued: the scorecard counts it once it's final",
    );
    expect(await withCore(home, (ledger) => ledger.scoreFacts())).toEqual([]);
    await report(home, await startRun(home, task), { status: 'done' });
    const [counted] = await withCore(home, (ledger) => ledger.scoreFacts());
    expect(counted).toMatchObject({ task, state: 'done', rating: 'bad' });
    expect(passes(counted!)).toBe(false);
  });

  it("refuses a run's rate (exit 3) and records the refusal", async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['no']);
    const task = await newTask(home, goal);
    const ran = await startRun(home, task);
    const refused = await cli(home, ['rate', task, 'good'], ran.env);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('only you can run `antctl rate`');
    await withCore(home, async (ledger) => {
      expect((await ledger.history({ type: 'command.refused' })).at(-1)?.body).toMatchObject({
        run: ran.run,
        command: 'rate',
      });
      expect(await ledger.history({ type: SCORE_EVENTS.rated })).toEqual([]);
    });
    const wrong = await cli(home, ['rate', task, 'fine']);
    expect(wrong.code).toBe(2);
  });
});

describe('the effort hint (FR-13.14, P10 point 0.11)', () => {
  it('after three passes at low for docs, assign at medium prints it; after a failure at low it does not', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['docs']);
    for (let n = 0; n < 3; n++)
      await finished(home, goal, { kind: 'docs', effort: 'low', pass: true });
    const HINT = 'hint: docs on claude-code/haiku: low has passed the last 3';
    const medium = await ok(home, [
      'assign',
      'ana',
      '--goal',
      goal,
      '--task',
      'more docs',
      '--done-when',
      'done',
      '--kind',
      'docs',
      '--effort',
      'medium',
    ]);
    expect(medium).toContain(HINT);
    // Shown, never applied: the task keeps the effort asked.
    const id = await longTaskId(home, medium);
    expect(await withCore(home, async (ledger) => (await ledger.task(id))?.effort)).toBe('medium');
    // At low, or for another kind, or on another lane, there's nothing lower to show.
    expect(
      await ok(home, [
        'assign',
        'ana',
        '--goal',
        goal,
        '--task',
        'x',
        '--done-when',
        'y',
        '--kind',
        'docs',
        '--effort',
        'low',
      ]),
    ).not.toContain('hint:');
    expect(
      await ok(home, [
        'assign',
        'ana',
        '--goal',
        goal,
        '--task',
        'x',
        '--done-when',
        'y',
        '--kind',
        'tests',
        '--effort',
        'high',
      ]),
    ).not.toContain('hint:');
    // `plan` prints it beside each new task.
    const planFile = path.join(home, 'plan.toml');
    writeFileSync(
      planFile,
      '[[task]]\nkey = "readme"\nto = "ana"\nkind = "docs"\neffort = "high"\ntask = "write it"\ndone_when = "written"\n',
    );
    const planned = await ok(home, ['plan', goal, '--file', planFile]);
    expect(planned).toContain(HINT);
    // A failure at low ends the streak.
    await finished(home, goal, { kind: 'docs', effort: 'low', pass: false });
    expect(
      await ok(home, [
        'assign',
        'ana',
        '--goal',
        goal,
        '--task',
        'x',
        '--done-when',
        'y',
        '--kind',
        'docs',
        '--effort',
        'medium',
      ]),
    ).not.toContain('hint:');
  });

  it("is carried by the move-up line in the assigner's item", async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['hard']);
    for (let n = 0; n < 3; n++) {
      await finished(home, goal, { kind: 'docs', effort: 'high', lane: LUNA, pass: true });
    }
    const task = await newTask(home, goal, { kind: 'docs', effort: 'low' });
    for (let n = 0; n < 2; n++) {
      await report(home, await startRun(home, task), { status: 'failed', summary: 'could not' });
      if (n === 0) await ok(home, ['task', task, 'retry']);
    }
    // The whole item, as the inbox's --json and a wake run's prompt carry it.
    const inbox = await ok(home, ['inbox', '--json']);
    expect(inbox).toContain(
      'failed: could not (failed 2 times on claude-code/haiku at low: retry it at a higher effort or on a stronger model; docs on codex/luna: high has passed the last 3)',
    );
    expect(await ok(home, ['task', task])).toContain(
      'hint: docs on codex/luna: high has passed the last 3',
    );
  });
});
