// P10 phase 1: windows, shares and spare quota (ADR-0030 points 2, 3, 7, 9; FR-13.06, FR-13.07,
// FR-13.09, FR-13.19; P10 points 0.1, 0.2, 0.6): each window's span, size and share moved on by
// antctl's usage between the tool's reports, from recorded Claude Code reports; the spare
// threshold's `quota.threshold` and `quota.freed` rows; `low` work only on spare pools; the budget
// against window sizes, a window with none unchecked.
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TurnOutput } from '../src/adapters/contract.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { readLanes } from '../src/lanes/lanes-file.js';
import { pickLane, readPickFacts } from '../src/lanes/pick.js';
import { QUOTA_EVENTS, type Ledger, type PoolWindowRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import {
  checkThresholds,
  pairWindows,
  poolView,
  readPoolViews,
  type PoolUsage,
} from '../src/quota/windows.js';
import { agentOfOwner } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addGoal, assign, core, fleet, ok } from './goal-helpers.js';
import { REPO_DIR } from './helpers.js';
import { cli } from './work-helpers.js';

const HOUR = 3_600_000;
const open: Ledger[] = [];
afterEach(async () => {
  for (const ledger of open.splice(0)) await ledger.close();
});

async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  open.push(ledger);
  return ledger;
}

/** Claude Code's recorded turn, as its adapter reads it (P02's trials). */
function recorded(name: string) {
  const stdout = readFileSync(path.join(REPO_DIR, 'test', 'fixtures', 'runs', name), 'utf8');
  const output: TurnOutput = { stdout, stderr: '', code: 0, signal: null, timedOut: false };
  return claude.parseUsage(output)!.windows!;
}

/** The reported windows as the `pool_windows` cache holds them, reported at `at`. */
function rows(windows: ReturnType<typeof recorded>, at: number): PoolWindowRow[] {
  return windows.map((window) => ({
    pool: 'claude-plan',
    name: window.name,
    period: window.period ?? null,
    minutes: window.minutes ?? null,
    used: window.used,
    resetsAt: window.resetsAt ?? null,
    at: new Date(at).toISOString(),
  }));
}

describe("a window's share (ADR-0030 point 2, P10 point 0.2)", () => {
  const windows = recorded('claude-code-edit.jsonl');
  const fiveHourReset = Date.parse(windows.find((w) => w.name === 'five_hour')!.resetsAt!);
  // The report came an hour before the five-hour window reset.
  const reportAt = fiveHourReset - HOUR;
  const config = {
    spare_threshold: 70,
    windows: [
      {
        name: 'five_hour',
        period: '5h' as const,
        source: 'reported' as const,
        quota_estimate: 10_000,
      },
      {
        name: 'seven_day',
        period: 'weekly' as const,
        source: 'reported' as const,
        quota_estimate: 200_000,
      },
    ],
  };
  const use = (at: number, amount: number): PoolUsage => ({ lane: 'l', agent: null, at, amount });

  it("is the tool's report, moved on by antctl's weighted usage since it", () => {
    const at = (view: ReturnType<typeof poolView>, name: string) =>
      view.windows.find((one) => one.name === name)!;
    const before = poolView({
      pool: 'claude-plan',
      config,
      reports: rows(windows, reportAt),
      usage: [use(reportAt - 60_000, 5_000)],
      now: reportAt + 60_000,
    });
    // Usage before the report is in it already.
    expect(at(before, 'five_hour').used).toBeCloseTo(0.04);
    expect(at(before, 'seven_day').used).toBeCloseTo(0.18);
    const after = poolView({
      pool: 'claude-plan',
      config,
      reports: rows(windows, reportAt),
      usage: [use(reportAt - 60_000, 5_000), use(reportAt + 30_000, 2_000)],
      now: reportAt + 60_000,
    });
    expect(at(after, 'five_hour').used).toBeCloseTo(0.04 + 0.2);
    expect(at(after, 'seven_day').used).toBeCloseTo(0.18 + 0.01);
    expect(after.percent).toBeCloseTo(24);
    expect(after.highest).toBe('five_hour');
    // A fixed window spans its reset less its period.
    expect(at(after, 'five_hour').start).toBe(fiveHourReset - 5 * HOUR);
  });

  it('drops a report once its window has reset, and counts its span from the new one', () => {
    const view = poolView({
      pool: 'claude-plan',
      config,
      reports: rows(windows, reportAt),
      usage: [use(fiveHourReset + 1_000, 1_000)],
      now: fiveHourReset + HOUR,
    });
    const five = view.windows.find((one) => one.name === 'five_hour')!;
    expect(five.reported).toBeNull();
    expect(five.start).toBe(fiveHourReset);
    expect(five.used).toBeCloseTo(0.1);
  });

  it('is unknown, counted as 0%, without a current report or a size', () => {
    const view = poolView({
      pool: 'claude-plan',
      config: {
        spare_threshold: 70,
        windows: [{ name: 'daily', period: 'daily', source: 'default' }],
      },
      reports: [],
      usage: [use(reportAt, 99_999)],
      now: reportAt + 1,
    });
    expect(view.windows[0]).toMatchObject({
      name: 'daily',
      known: false,
      used: 0,
      size: undefined,
    });
    expect(view.spare).toBe(true);
  });

  it("pairs lanes.toml's windows with reports by name, then period, then the first left", () => {
    const reports = rows(windows, reportAt);
    const paired = pairWindows(
      [
        { name: 'seven_day', source: 'reported' },
        { period: '5h', source: 'reported' },
      ],
      reports,
    );
    expect(paired.map((one) => [one.name, one.report?.name])).toEqual([
      ['seven_day', 'seven_day'],
      ['five_hour', 'five_hour'],
    ]);
    // Codex's one window from init, with neither a name nor a period, takes the first report.
    expect(pairWindows([{ source: 'reported' }], reports).map((one) => one.report?.name)).toEqual([
      'five_hour',
      'seven_day',
    ]);
  });
});

/** The goal fleet with claude-plan holding one rolling 5-hour window of 1,000. */
async function spareFleet(
  window = 'period = "5h"\nsource = "default"\nquota_estimate = 1000',
): Promise<string> {
  const home = await fleet(['ana']);
  appendFileSync(
    path.join(home, 'lanes.toml'),
    `\n[pools.claude-plan]\nspare_threshold = 70\n\n[[pools.claude-plan.windows]]\n${window}\n`,
  );
  return home;
}

/** One finished wake run of `agent`'s on claude-code/haiku that used `tokens`. */
async function used(ledger: Ledger, tokens: number, agent = 'person:ana'): Promise<void> {
  const run = await ledger.startRun({
    lane: 'claude-code/haiku',
    kind: 'wake',
    agent: agent as `person:${string}`,
    why: 'test',
    effort: 'low',
  });
  await ledger.append({
    type: QUOTA_EVENTS.usage,
    body: {
      run: run.id,
      task: null,
      lane: 'claude-code/haiku',
      pool: 'claude-plan',
      unit: 'tokens',
      source: 'reported',
      amounts: { input: tokens },
    },
  });
  await ledger.endRun(run.id, { reason: 'finished' });
}

describe('the spare threshold (FR-13.09, ADR-0030 point 7)', () => {
  it('crossing 70% writes one quota.threshold; a rolling window shedding usage one quota.freed', async () => {
    const home = await spareFleet();
    const ledger = await harness(home);
    const rowsOf = async (type: string) =>
      (await ledger.history({ type })).filter(
        (row) => (row.body as { pool?: string }).pool === 'claude-plan',
      );
    await used(ledger, 400);
    expect(await checkThresholds({ ledger, home })).toEqual([]);
    await used(ledger, 310);
    expect(await checkThresholds({ ledger, home })).toMatchObject([
      { pool: 'claude-plan', to: 'above' },
    ]);
    expect(await checkThresholds({ ledger, home })).toEqual([]);
    const above = await rowsOf(QUOTA_EVENTS.threshold);
    expect(above).toHaveLength(1);
    expect(above[0]!.body).toMatchObject({
      reason: 'spare',
      window: '5h',
      percent: 71,
      threshold: 70,
    });
    // Six hours on, the rolling window has shed it: one `quota.freed` on the next cycle.
    const later = () => Date.now() + 6 * HOUR;
    expect(await checkThresholds({ ledger, home, clock: later })).toMatchObject([
      { pool: 'claude-plan', to: 'below' },
    ]);
    expect(await checkThresholds({ ledger, home, clock: later })).toEqual([]);
    expect(await rowsOf(QUOTA_EVENTS.freed)).toHaveLength(1);
    expect(await ledger.lastCrossing('claude-plan')).toBe('below');
  });

  it("starts a low task on none of a 71% pool's lanes, cheap ones included (FR-13.09)", async () => {
    const home = await spareFleet();
    const goal = await addGoal(home, ['tidy up', '--priority', 'low']);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'tidy',
      '--done-when',
      'tidy',
    ]);
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]);
    await used(ledger, 710);
    const facts = await readPickFacts(ledger, home);
    expect(facts.percents?.get('claude-plan')).toBeCloseTo(71);
    const deps: DispatchDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: DEFAULT_SETTINGS,
      ledger,
      host: {} as never,
      receiver: {} as never,
      loader: new PartsLoader({ home }),
      start: async ({ task: row, lane }) => {
        const { agent, kind } = agentOfOwner(row.owner!);
        const run = await ledger.startRun({
          task: row.id,
          lane: lane ?? row.lane!,
          kind,
          agent,
          why: 'test',
          effort: 'low',
        });
        return { run, done: Promise.resolve() };
      },
    };
    const result = await dispatch(deps);
    expect(result.started).toEqual([]);
    expect(result.waiting).toEqual([
      {
        task,
        why: expect.stringMatching(/pool claude-plan has no spare quota for low work/) as unknown,
      },
    ]);
    // Normal work still runs there.
    const request = {
      lane: 'claude-code/haiku',
      effort: 'low' as const,
      low: false,
      fallbacks: [],
      assignee: [],
      assigner: [],
      project: [],
      abilities: [],
      abilityParts: new Map(),
    };
    expect(pickLane(facts, request).lane).toBe('claude-code/haiku');
  });
});

describe('budget against window sizes (FR-13.19, FR-03.09)', () => {
  it("shows a window with no size as unknown and doesn't block on it", async () => {
    const home = await spareFleet('name = "five_hour"\nperiod = "5h"\nsource = "reported"');
    await ok(home, ['limit', 'set', 'ana', 'budget', '1']);
    const goal = await addGoal(home, ['spend']);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'spend',
      '--done-when',
      'spent',
    ]);
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]);
    await used(ledger, 50_000);
    const { file } = await readLanes(home);
    const view = (await readPoolViews(ledger, file, Date.now())).get('claude-plan')!;
    expect(view.windows).toMatchObject([{ name: 'five_hour', known: false, size: undefined }]);
    const status = await cli(home, ['status', '--lanes']);
    expect(status.stdout).toMatch(/^claude-plan +ready +five_hour unknown$/m);
    const deps: DispatchDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: DEFAULT_SETTINGS,
      ledger,
      host: {} as never,
      receiver: {} as never,
      loader: new PartsLoader({ home }),
      start: async ({ task: row, lane }) => {
        const run = await ledger.startRun({
          task: row.id,
          lane: lane ?? row.lane!,
          kind: 'task',
          agent: 'person:ana',
          why: 'test',
          effort: 'low',
        });
        return { run, done: Promise.resolve() };
      },
    };
    expect((await dispatch(deps)).started.map((one) => one.task)).toEqual([task]);
  });

  it('keeps an agent that used its 20% of a sized window from a new run; its assigner is told', async () => {
    const home = await spareFleet();
    await ok(home, ['limit', 'set', 'ana', 'budget', '20']);
    const goal = await addGoal(home, ['spend']);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'spend',
      '--done-when',
      'spent',
    ]);
    const ledger = await harness(home);
    await ledger.setLaneStates([{ lane: 'claude-code/haiku', installed: true }]);
    await used(ledger, 200);
    const status = await cli(home, ['status', '--lanes']);
    expect(status.stdout).toMatch(/^claude-plan +ready +5h 20%$/m);
    const result = await dispatch({
      home,
      homedir: homedir(),
      env: process.env,
      settings: DEFAULT_SETTINGS,
      ledger,
      host: {} as never,
      receiver: {} as never,
      loader: new PartsLoader({ home }),
      start: () => Promise.reject(new Error('no run should start')),
    });
    expect(result.waiting).toEqual([
      {
        task,
        why: expect.stringMatching(/used 20% of pool claude-plan's 5h window/) as unknown,
      },
    ]);
    expect((await ledger.task(task))?.state).toBe('waiting-quota');
    expect((await ledger.inbox('you')).filter((item) => item.kind === 'alert')).toHaveLength(1);
  });
});
