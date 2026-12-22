// P19 point 10 (cost, FR-13.17, FR-13.22, FR-03.24), as P38 reads it: tokens, the split behind them in
// new, cached and output; the plan's weekly share beside them when the tool reports a seven-day window;
// a project's `budget` holds the next run of its tasks in waiting-quota, naming the project.
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { QUOTA_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { checkBudget } from '../src/limits/check.js';
import { budgetInput } from '../src/limits/check-data.js';
import { PartsLoader } from '../src/mods/loader.js';
import { tokenDetail, type Cost } from '../src/scorecard/run-cost.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { agentOfOwner } from '../src/runs/start.js';
import { assign, core, fleet, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const HAIKU = 'claude-code/haiku';

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

/** The pool the fleet's haiku lane is on, with a five-hour and a weekly window the tool reports. */
function withWindows(home: string, estimate = 10_000): void {
  appendFileSync(
    path.join(home, 'lanes.toml'),
    `
[pools.claude-plan]
spare_threshold = 70

[[pools.claude-plan.windows]]
name = "five_hour"
period = "5h"
source = "reported"
quota_estimate = ${estimate}

[[pools.claude-plan.windows]]
name = "seven_day"
period = "weekly"
source = "reported"
quota_estimate = ${estimate * 10}
`,
  );
}

/** A finished run of `task` with one usage row of `body`. */
async function usedRun(
  ledger: Ledger,
  task: string | null,
  body: Record<string, unknown>,
  kind: 'task' | 'desk' = 'task',
): Promise<string> {
  const run = await ledger.startRun({
    ...(task === null ? {} : { task }),
    lane: HAIKU,
    kind,
    ...(kind === 'task' ? { agent: 'person:ana' as const } : {}),
    why: 'test',
    effort: 'low',
  });
  await ledger.append({
    type: QUOTA_EVENTS.usage,
    body: {
      run: run.id,
      task,
      lane: HAIKU,
      pool: 'claude-plan',
      unit: 'tokens',
      source: 'reported',
      ...body,
    },
  });
  await ledger.endRun(
    run.id,
    kind === 'task' ? { reason: 'report', task: 'done' } : { reason: 'finished' },
  );
  return run.id;
}

const AMOUNTS = { input: 1_000, cache_read_input_tokens: 4_000, output: 300, cost_usd: 0.0125 };

describe('cost: money first, the tokens behind it split (FR-13.22, P19 point 10)', () => {
  it('task <id> gives the tokens, and --json the split as new, cached and output', async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, ['ana', '--task', 'go']);
    await withCore(home, (ledger) => usedRun(ledger, task, { amounts: AMOUNTS }));
    const shown = await ok(home, ['task', task.slice(-8)]);
    expect(shown).toContain('1.3k tokens');
    const json = JSON.parse(await ok(home, ['wait', task.slice(-8), '--json', '--full'])) as {
      cost: Cost;
    };
    expect(json.cost.text).toBe('1.3k tokens');
    expect(json.cost.split).toEqual({ input: 1_000, cached: 4_000, output: 300 });
  });

  it('without a money figure the share or the tokens say it, and the split still shows', () => {
    const none = { tokens: 0, estimated: 0, split: { input: 0, cached: 0, output: 0 } };
    expect(tokenDetail(none)).toBe('');
    expect(tokenDetail({ ...none, tokens: 1_234 })).toBe('1,234 tokens');
    expect(
      tokenDetail({ ...none, tokens: 5_300, split: { input: 1_000, cached: 4_000, output: 300 } }),
    ).toBe('5,300 tokens: 1,000 new, 300 output; 4,000 more read again from a cache');
    expect(
      tokenDetail({ ...none, estimated: 900, split: { input: 900, cached: 0, output: 0 } }),
    ).toBe('900 tokens: 900 new (estimated)');
  });
});

describe("the plan's weekly share next to the money (FR-13.22, P19 point 10)", () => {
  const week = (used: number) => ({
    windows: [
      {
        name: 'seven_day',
        period: 'weekly',
        used,
        resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      },
    ],
  });

  it('shows the weekly limit with the money when usage has a seven_day window', async () => {
    const home = await fleet(['ana']);
    withWindows(home);
    const task = await assign(home, ['ana', '--task', 'go']);
    await withCore(home, (ledger) => usedRun(ledger, task, { amounts: AMOUNTS, ...week(0.12) }));
    const json = JSON.parse(await ok(home, ['wait', task.slice(-8), '--json', '--full'])) as {
      cost: Cost;
    };
    expect(json.cost.weekly).toMatchObject({ pool: 'claude-plan', used: 0.12 });
    // The cost text is tokens only; the plan's share is its own line.
    expect(json.cost.text).toBe('1.3k tokens');
    const shown = await ok(home, ['task', task.slice(-8)]);
    expect(shown).toContain('1.3k tokens');
    expect(shown).toMatch(/^ {2}your Claude plan this week: 12% used$/m);
  });

  it('shows no weekly share when the tool reports only a five-hour window', async () => {
    const home = await fleet(['ana']);
    withWindows(home);
    const task = await assign(home, ['ana', '--task', 'go']);
    await withCore(home, (ledger) =>
      usedRun(ledger, task, {
        amounts: AMOUNTS,
        windows: [
          {
            name: 'five_hour',
            period: '5h',
            used: 0.3,
            resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      }),
    );
    const json = JSON.parse(await ok(home, ['wait', task.slice(-8), '--json', '--full'])) as {
      cost: Cost;
    };
    expect(json.cost.weekly).toBeUndefined();
    expect(json.cost.text).toBe('1.3k tokens');
  });
});

describe("a project's budget holds the next run of its tasks (FR-03.24, P19 point 10)", () => {
  /** Dispatcher deps that begin a run without an agent tool, as dispatch.test.ts does. */
  function deps(home: string, ledger: Ledger): DispatchDeps {
    return {
      home,
      homedir: homedir(),
      env: process.env,
      settings: { ...DEFAULT_SETTINGS, runs: { ...DEFAULT_SETTINGS.runs, toolStartRate: 20 } },
      ledger,
      host: {} as never,
      receiver: {} as never,
      loader: new PartsLoader({ home }),
      start: async ({ task, lane, why }) => {
        const { agent, kind } = agentOfOwner(task.owner!);
        const run = await ledger.startRun({
          task: task.id,
          lane: lane ?? task.lane!,
          kind,
          agent,
          why: why ?? 'test',
          effort: 'low',
        });
        return { run, done: Promise.resolve() };
      },
    };
  }

  async function spent(home: string, project: string | null, amount: number): Promise<Ledger> {
    const ledger = await core(home);
    open.push(ledger);
    await ledger.setLaneStates([{ lane: HAIKU, installed: true }]);
    const first = await assign(home, [
      'ana',
      '--task',
      'earlier',
      ...(project ? ['--project', project] : []),
    ]);
    await usedRun(ledger, first, { amounts: { input: amount } });
    return ledger;
  }

  it('waits in waiting-quota with a reason that names the project, and tells the assigner', async () => {
    const home = await fleet(['ana']);
    withWindows(home, 1_000);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    await ok(home, ['limit', 'set', 'shop', 'budget', '40']);
    const ledger = await spent(home, 'shop', 500);
    const next = await assign(home, ['ana', '--task', 'next', '--project', 'shop']);
    const result = await dispatch(deps(home, ledger));
    expect(result.started).toEqual([]);
    expect(result.waiting).toEqual([
      {
        task: next,
        why: expect.stringMatching(
          /project shop's tasks have used 50% of pool claude-plan/,
        ) as unknown,
      },
    ]);
    expect((await ledger.task(next))?.state).toBe('waiting-quota');
    expect(
      (await ledger.inbox('you')).filter((item) => item.kind === 'alert').map((i) => i.task),
    ).toEqual([next]);
  });

  it("leaves another project's tasks, and a task of no project, alone", async () => {
    const home = await fleet(['ana']);
    withWindows(home, 1_000);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    await ok(home, ['project', 'add', 'blog', projectFolder(home, 'blog')]);
    await ok(home, ['limit', 'set', 'shop', 'budget', '40']);
    const ledger = await spent(home, 'shop', 500);
    const other = await assign(home, ['ana', '--task', 'blog post', '--project', 'blog']);
    const result = await dispatch(deps(home, ledger));
    expect(result.started.map((one) => (one as { task?: string }).task ?? one)).toContain(other);
    expect((await ledger.task(other))?.state).not.toBe('waiting-quota');
  });

  it('a project with no budget is never held back', async () => {
    const home = await fleet(['ana']);
    withWindows(home, 1_000);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    const ledger = await spent(home, 'shop', 900);
    const next = await assign(home, ['ana', '--task', 'next', '--project', 'shop']);
    const result = await dispatch(deps(home, ledger));
    expect(result.waiting).toEqual([]);
    expect((await ledger.task(next))?.state).not.toBe('waiting-quota');
  });

  it('is the pure check too: the usage of the project, not of other tasks, counts', async () => {
    const home = await fleet(['ana']);
    withWindows(home, 1_000);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    await ok(home, ['limit', 'set', 'shop', 'budget', '40']);
    const ledger = await spent(home, 'shop', 500);
    const verdict = async (project?: string) => {
      const input = await budgetInput(ledger, home, 'person:ana', HAIKU, Date.now(), project);
      return checkBudget(input!);
    };
    expect(await verdict('shop')).toMatchObject({
      allowed: false,
      means: 'waiting-quota',
      key: 'budget',
    });
    expect(await verdict()).toMatchObject({ allowed: true });
    expect(await verdict('other')).toMatchObject({ allowed: true });
  });

  it('limit set accepts budget on a project, and the project shows it', async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    const set = await cli(home, ['limit', 'set', 'shop', 'budget', '25%']);
    expect(set.code, set.stderr).toBe(0);
    expect(await ok(home, ['project', 'show', 'shop'])).toMatch(/budget/);
  });
});
