// P10 phase 5: `antctl stats [--cost]` and the cheap-work rule (FR-13.14, FR-13.17, FR-13.01,
// FR-13.03; ADR-0030 point 11, ADR-0008 point 8; P10 points 0.14 and 0.15): the scorecard per lane,
// effort, person and kind with its filters and `--by`, each agent's start-up context size, usage
// per lane, person, goal and pool with estimates marked, a wake run under the goal it handled and a
// desk run under "desk", the pool's window shares; the rule at the head of the abilities' index.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHEAP_WORK_RULE } from '../src/abilities/index.js';
import { coreCaller } from '../src/cli/caller.js';
import { shortId } from '../src/cli/ids.js';
import { buildContext } from '../src/context/build.js';
import { ledgerFile } from '../src/home/home.js';
import type { Effort } from '../src/lanes/effort.js';
import { QUOTA_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { PartsLoader } from '../src/mods/loader.js';
import { checkReport } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { addGoal, assign, fleet, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const HAIKU = 'claude-code/haiku';
const LUNA = 'codex/luna';

/** A task for `person` in `goal` run once on `lane` at `effort`, ending `done` or `failed`. */
async function finished(
  home: string,
  goal: string,
  options: { person?: string; kind?: string; effort?: Effort; lane?: string; pass: boolean },
): Promise<string> {
  const person = options.person ?? 'ana';
  const task = await assign(home, [
    person,
    '--goal',
    goal,
    '--task',
    'a task',
    '--done-when',
    'done',
    ...(options.kind ? ['--kind', options.kind] : []),
  ]);
  await withCore(home, async (ledger) => {
    const run = await ledger.startRun({
      task,
      kind: 'task',
      lane: options.lane ?? HAIKU,
      why: 'test',
      effort: options.effort ?? 'low',
      agent: `person:${person}`,
    });
    const checked = checkReport({
      status: options.pass ? 'done' : 'failed',
      summary: 'did it',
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
      agent: `person:${person}` as const,
    };
    await recordReport(ledger, identity, checked.report, 'command');
    const reason: EndReason = 'report';
    const row = (await ledger.run(run.id))!;
    const after = await endTask(ledger, row, reason, {
      report: { status: options.pass ? 'done' : 'failed', outputs: [] },
      interruptionsInARow: 2,
    });
    await ledger.endRun(run.id, { reason, ...(after ? { task: after } : {}) });
  });
  if (!options.pass) await ok(home, ['task', task, 'fail']);
  return task;
}

interface Group {
  key: Record<string, string>;
  tasks: number;
  passed: number;
}

describe('antctl stats (FR-13.14, FR-09.23, P10 point 0.14)', () => {
  it('shows the scorecard per lane, effort, person and kind with the right counts, and --by project regroups it', async () => {
    const home = await fleet(['ana', 'bo']);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    const shop = await addGoal(home, ['shop work', '--project', 'shop']);
    const other = await addGoal(home, ['other work']);
    await finished(home, shop, { kind: 'docs', pass: true });
    await finished(home, shop, { kind: 'docs', pass: true });
    await finished(home, shop, { kind: 'docs', effort: 'high', pass: false });
    await finished(home, other, { person: 'bo', kind: 'refactor', lane: LUNA, pass: true });
    await finished(home, other, { person: 'bo', pass: false });

    const text = await ok(home, ['stats']);
    expect(text).toContain('by lane, effort, person, kind');
    expect(text).toMatch(/lane\s+effort\s+person\s+kind\s+tasks\s+passed\s+pass rate/);
    expect(text).toMatch(/claude-code\/haiku\s+low\s+person:ana\s+docs\s+2\s+2\s+100%/);
    expect(text).toMatch(/claude-code\/haiku\s+high\s+person:ana\s+docs\s+1\s+0\s+0%\s+1/);
    expect(text).toMatch(/codex\/luna\s+low\s+person:bo\s+refactor\s+1\s+1\s+100%/);
    expect(text).toMatch(/claude-code\/haiku\s+low\s+person:bo\s+none\s+1\s+0\s+0%/);

    const byProject = JSON.parse(await ok(home, ['stats', '--by', 'project', '--json'])) as {
      groups: Group[];
    };
    expect(byProject.groups.map((group) => [group.key, group.tasks, group.passed])).toEqual([
      [{ project: 'none' }, 2, 1],
      [{ project: 'shop' }, 3, 2],
    ]);
    // The filters.
    const docs = JSON.parse(
      await ok(home, ['stats', '--by', 'lane,kind', '--kind', 'docs', '--json']),
    ) as { groups: Group[] };
    expect(docs.groups.map((group) => [group.key, group.tasks])).toEqual([
      [{ lane: HAIKU, kind: 'docs' }, 3],
    ]);
    const bo = JSON.parse(await ok(home, ['stats', '--by', 'person', '--person', 'bo', '--json']))
      .groups as Group[];
    expect(bo.map((group) => [group.key, group.tasks])).toEqual([[{ person: 'person:bo' }, 2]]);
    const goal = JSON.parse(await ok(home, ['stats', '--by', 'kind', '--goal', other, '--json']))
      .groups as Group[];
    expect(goal.map((group) => group.key.kind)).toEqual(['none', 'refactor']);
    // Nothing since a time to come.
    expect(await ok(home, ['stats', '--since', '2999-01-01'])).toContain(
      'no final task in this span',
    );
    expect((await cli(home, ['stats', '--by', 'colour'])).code).toBe(2);
  });

  it("shows each agent's latest start-up context size", async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['context']);
    const task = await finished(home, goal, { kind: 'docs', pass: true });
    await withCore(home, async (ledger) => {
      const [run] = await ledger.runs(task);
      await ledger.append({
        type: WORK_EVENTS.runContext,
        body: { run: run!.id, task, files: [], size: { chars: 40_000, tokens: 12_345 } },
      });
    });
    const text = await ok(home, ['stats']);
    expect(text).toMatch(/person:ana\s+12,345 tokens\s+\d{4}-\d\d-\d\d/);
    expect(text).toMatch(/person:bo\s+no run yet/);
  });
});

describe('antctl stats --tokens (FR-13.17, FR-13.03)', () => {
  it('shows usage per lane, person, goal and pool, estimates marked, a wake run under its goal and a desk run apart', async () => {
    const home = await fleet(['ana']);
    writeFileSync(
      path.join(home, 'lanes.toml'),
      `${readFileSync(path.join(home, 'lanes.toml'), 'utf8')}
[pools.claude-plan]
spare_threshold = 70

[[pools.claude-plan.windows]]
name = "five_hour"
period = "5h"
source = "reported"
quota_estimate = 10000
`,
    );
    const goal = await addGoal(home, ['ship it']);
    const task = await assign(home, ['ana', '--goal', goal, '--task', 'go', '--done-when', 'gone']);
    const resetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await withCore(home, async (ledger) => {
      const usage = async (
        run: { lane?: string; kind: 'task' | 'wake' | 'desk'; agent?: 'person:ana' },
        body: Record<string, unknown>,
      ) => {
        const lane = run.lane ?? HAIKU;
        const started = await ledger.startRun({
          lane,
          kind: run.kind,
          why: 'test',
          effort: 'low',
          ...(run.agent ? { agent: run.agent } : {}),
          ...(run.kind === 'task' ? { task } : {}),
        });
        await ledger.append({
          type: QUOTA_EVENTS.usage,
          body: {
            run: started.id,
            task: run.kind === 'task' ? task : null,
            lane,
            pool: lane === HAIKU ? 'claude-plan' : 'codex-plan',
            ...body,
          },
        });
        await ledger.endRun(started.id, { reason: 'finished' });
      };
      // The task's run, reported by the tool with its money figure and its window's share.
      await usage(
        { kind: 'task', agent: 'person:ana' },
        {
          goal,
          unit: 'tokens',
          source: 'reported',
          amounts: { input: 1_000, output: 500, cost_usd: 0.0125 },
          windows: [{ name: 'five_hour', period: '5h', used: 0.35, resetsAt }],
        },
      );
      // A wake run that handled the goal's events, counted only by antctl.
      await usage(
        { kind: 'wake', agent: 'person:ana', lane: LUNA },
        { goal, unit: 'tokens', source: 'estimated', amounts: { input: 2_000 } },
      );
      // A desk run, with no token count at all.
      await usage(
        { kind: 'desk' },
        { goal: null, unit: 'runs', source: 'estimated', amounts: { runs: 1 } },
      );
    });
    // The compact view: tokens per model, the split and the plans' windows behind `--full`.
    const compact = await ok(home, ['stats', '--tokens']);
    expect(compact).toMatch(/haiku\s+2\s+1\.5k/);
    expect(compact).not.toMatch(/cent|\$/);
    const text = await ok(home, ['stats', '--tokens', '--full']);
    // By lane: reported and estimated apart, then input, cached and output (P22), the money
    // figure in dollars.
    expect(text).toMatch(
      /claude-code\/haiku\s+2\s+1\.5k\s+1,500\s+-\s+1,000\s+-\s+500\s+1\s+1,501/,
    );
    expect(text).toMatch(
      /codex\/luna\s+1\s+2k\s+-\s+~2,000 \(estimate\)\s+2,000\s+-\s+-\s+-\s+2,000/,
    );
    // By person and by goal: the wake run under the goal it handled, the desk run apart.
    expect(text).toMatch(/person:ana\s+2\s+3\.5k\s+1,500\s+~2,000 \(estimate\)/);
    expect(text).toMatch(/desk\s+1\s+-\s+-\s+-\s+-\s+-\s+-\s+1\s+1/);
    expect(text).toMatch(
      new RegExp(`${shortId(goal)} \\(ship it\\)\\s+2\\s+3\\.5k\\s+1,500\\s+~2,000 \\(estimate\\)`),
    );
    // By pool, and the pool's window: antctl's share of it, and the tool's own report.
    expect(text).toMatch(/claude-plan\s+2\s+1\.5k\s+1,500/);
    expect(text).toContain('pool claude-plan:');
    expect(text).toMatch(
      /five_hour: antctl used 15% of 10,000; the tool reported 35% at .+; 35% used now/,
    );
    const json = JSON.parse(await ok(home, ['stats', '--tokens', '--full', '--json'])) as {
      goals: { key: string; runs: number }[];
    };
    expect(json.goals.map((one) => [one.key, one.runs])).toEqual(
      [
        [goal, 2],
        ['desk', 1],
      ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    );
    // Filtered to one lane, only its pool.
    const luna = await ok(home, ['stats', '--tokens', '--full', '--lane', LUNA]);
    expect(luna).toContain('pool codex-plan:');
    expect(luna).not.toContain('pool claude-plan:');
  });
});

describe('the cheap-work rule (FR-13.01, P10 point 0.15)', () => {
  it('heads the abilities index in mods --index and in every start-up context', async () => {
    const home = await fleet(['ana']);
    const printed = await ok(home, ['mods', '--index']);
    expect(printed).toMatch(
      /^## Abilities\n\nGiving out work:\n- How many agents a job takes, .* is yours to judge from the job\. .*\n- Give each piece of work to the cheapest lane/,
    );
    expect(printed.indexOf('lowest effort that does it well')).toBeLessThan(
      printed.indexOf('- channels:'),
    );
    expect(printed).toContain('`antctl stats` shows how each lane');
    const ledger: Ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const loader = new PartsLoader({ home });
      const context = await buildContext(ledger, {
        home,
        agent: { kind: 'person', name: 'ana' },
        brief: 'B',
        lane: { name: HAIKU, vendor: 'anthropic' },
        instructionFiles: [],
        abilities: { parts: await loader.effective('ability'), own: [] },
      });
      for (const line of CHEAP_WORK_RULE) expect(context.text).toContain(line);
    } finally {
      await ledger.close();
    }
  });
});

describe('money in plain form (R04 m3)', () => {
  it('rounds to cents, with a dollar sign for dollars', async () => {
    const { moneyText, costGroups } = await import('../src/scorecard/cost.js');
    expect(moneyText({ currency: 'USD', amount: 1.9643323599999996 })).toBe('$1.96');
    expect(moneyText({ currency: 'EUR', amount: 2 })).toBe('2.00 EUR');
    expect(moneyText({ currency: 'USD', amount: 0.004 })).toBe('less than 1 cent');
    const entry = (cost: number) =>
      ({
        lane: 'claude-code/haiku',
        unit: 'tokens',
        source: 'reported',
        goal: null,
        person: null,
        amounts: { input: 1, cost_usd: cost },
      }) as never;
    const [group] = costGroups([entry(0.1), entry(0.2), entry(1.66433235999999)], 'lane', {
      lanes: {},
      pools: {},
    } as never);
    expect(group!.money[0]!.amount).toBe(1.96);
  });
});
