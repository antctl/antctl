// P55 phase 2: the backlog. `antctl later`, the plan a job with no model takes, a plan's last hours,
// where such a job works, its order, and the summary.
// Covers FR-09.43, FR-13.25.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { awakeCommand, backlogCanRun } from '../src/daemon/keep-awake.js';
import { backlogLine, openBacklog } from '../src/goals/backlog.js';
import { emptiestOrder, pickLane, type PickFacts, type PickRequest } from '../src/lanes/pick.js';
import type { LanesFile } from '../src/lanes/lanes-file.js';
import { poolView } from '../src/quota/windows.js';
import { fleet, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';
import { tempDir } from './helpers.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2030-01-07T12:00:00Z');

/** A plan whose week resets in `hours`, `used` percent of it used. */
const week = (pool: string, used: number, hours: number, config = {}) =>
  poolView({
    pool,
    config: { spare_threshold: 70, windows: [], ...config },
    reports: [
      {
        pool,
        name: 'week',
        period: 'weekly',
        minutes: null,
        used: used / 100,
        resetsAt: new Date(NOW + hours * HOUR).toISOString(),
        at: new Date(NOW - HOUR).toISOString(),
      },
    ],
    usage: [],
    now: NOW,
  });

describe("a plan's last hours (P55 point 2)", () => {
  it('are spare up to 90%, only for a weekly or monthly window, and both numbers can be set', () => {
    expect(week('a', 74, 100)).toMatchObject({ spare: false, expiring: null });
    expect(week('a', 74, 20)).toMatchObject({ spare: true, expiring: NOW + 20 * HOUR });
    expect(week('a', 91, 20)).toMatchObject({ spare: false, expiring: null });
    expect(week('a', 74, 20, { expiring_threshold: 60 }).spare).toBe(false);
    expect(week('a', 74, 20, { expiring_hours: 10 }).spare).toBe(false);
    const short = poolView({
      pool: 'a',
      config: undefined,
      reports: [
        {
          pool: 'a',
          name: 'now',
          period: '5h',
          minutes: null,
          used: 0.74,
          resetsAt: new Date(NOW + HOUR).toISOString(),
          at: new Date(NOW).toISOString(),
        },
      ],
      usage: [],
      now: NOW,
    });
    expect(short.spare).toBe(false);
  });
});

describe('the emptiest plan (P55 point 3)', () => {
  const lane = (pool: string, tier: string) => ({
    tool: pool,
    model: tier,
    vendor: pool,
    pool,
    tier,
    efforts: [],
    strengths: [],
    weight: 1,
  });
  const facts = (views: ReturnType<typeof week>[]): PickFacts => ({
    lanes: {
      lanes: {
        'a/cheap': lane('a', 'cheap'),
        'a/mid': lane('a', 'mid'),
        'a/strong': lane('a', 'strong'),
        'b/cheap': lane('b', 'cheap'),
      },
      pools: {},
      tools: {},
    } as unknown as LanesFile,
    states: new Map(
      ['a/cheap', 'a/mid', 'a/strong', 'b/cheap'].map((name) => [name, { state: 'ready' }]),
    ) as unknown as PickFacts['states'],
    pools: new Map(),
    windows: new Map(),
    percents: new Map(views.map((view) => [view.pool, view.percent])),
    spare: new Map(views.map((view) => [view.pool, view])),
  });
  const request: PickRequest = {
    lane: 'a/cheap',
    effort: 'medium',
    low: true,
    emptiest: true,
    fallbacks: [],
    assignee: [],
    assigner: [],
    project: [],
    abilities: [],
    abilityParts: new Map(),
  };

  it('takes the plan with the most room, one that expires first, and never a strong model', () => {
    const roomy = facts([week('a', 40, 100), week('b', 5, 100)]);
    expect(emptiestOrder(roomy)).toEqual(['b/cheap', 'a/mid', 'a/cheap']);
    expect(pickLane(roomy, request)).toMatchObject({ lane: 'b/cheap' });
    const expiring = facts([week('a', 80, 10), week('b', 5, 100)]);
    const picked = pickLane(expiring, request);
    expect(picked.lane).toBe('a/mid');
    expect(picked.why).toContain('expires');
    const none = facts([week('a', 80, 100), week('b', 75, 100)]);
    expect(pickLane(none, request).lane).toBeNull();
  });
});

describe('antctl later (P55)', () => {
  /** A colony, and a project with git in it. */
  async function setUp(git = true): Promise<string> {
    const home = await fleet(['ana']);
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    if (git) execFileSync('git', ['init', '-q'], { cwd: dir });
    await ok(home, ['project', 'add', 'shop', dir]);
    return home;
  }

  it('adds low jobs in a copy of the folder, lists, reorders and drops them', async () => {
    const home = await setUp();
    expect(await ok(home, ['later'])).toContain('nothing is left for later');
    const said = await ok(home, ['later', 'tidy up the old tests', '--project', 'shop']);
    expect(said).toContain('quota to spare');
    await ok(home, ['later', 'ana', '--task', 'read the docs again', '--project', 'shop']);
    const [one, two] = await withCore(home, openBacklog);
    await withCore(home, async (ledger) => {
      const body = async (id: string) => (await ledger.taskCreated(id))?.body;
      expect(await body(one!.id)).toMatchObject({ backlog: 'any', worktree: 'fresh' });
      expect(await body(two!.id)).toMatchObject({ backlog: 'own', worktree: 'fresh' });
      expect((await ledger.goal(one!.goal!))?.priority).toBe('low');
    });
    await ok(home, ['later', 'first', two!.id.slice(-8)]);
    const list = await ok(home, ['later']);
    expect(list).toMatch(/1\. \w+ {2}read the docs again[\s\S]*2\. \w+ {2}tidy up/);
    expect(list).toContain('any model with room');
    expect(await ok(home, ['status'])).toContain('backlog, last 24 hours: 2 left');
    await ok(home, ['later', 'drop', one!.id.slice(-8)]);
    expect((await withCore(home, openBacklog)).map((task) => task.id)).toEqual([two!.id]);
    expect(await withCore(home, (ledger) => backlogLine(ledger))).toContain('1 dropped or failed');
  });

  it('asks how to work in a folder without git', async () => {
    const home = await setUp(false);
    const job = ['later', 'tidy up the notes', '--project', 'shop'];
    expect((await cli(home, job)).stderr).toContain('--in-place');
    expect(await withCore(home, openBacklog)).toEqual([]);
    await ok(home, [...job, '--tools', 'read']);
    await ok(home, [...job, '--in-place']);
    expect(await withCore(home, openBacklog)).toHaveLength(2);
  });

  it('refuses a goal, and a job in more than one piece', async () => {
    const home = await setUp();
    expect((await cli(home, ['later', 'ana', '--task', 'x', '--goal', 'abcdef'])).code).not.toBe(0);
    expect((await cli(home, ['later', 'tidy', 'up'])).code).not.toBe(0);
  });

  it('keeps the computer awake only while a job can run soon', async () => {
    const home = await setUp();
    const can = (views: ReturnType<typeof week>[]) =>
      withCore(home, (ledger) => backlogCanRun(ledger, () => Promise.resolve(views), NOW));
    expect(await can([])).toBe(false);
    await ok(home, ['later', 'tidy up the old tests', '--project', 'shop']);
    expect(await can([])).toBe(true);
    await withCore(home, async (ledger) => {
      const [job] = await openBacklog(ledger);
      await ledger.waitForQuota(job!.id, 'no spare quota', false, {});
    });
    expect(await can([week('a', 95, 100)])).toBe(false);
    expect(await can([week('a', 95, 5)])).toBe(true);
    expect(awakeCommand('darwin', 7)?.args).toContain('7');
  });
});
