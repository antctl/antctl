// P10 phase 2: learning windows and weights (ADR-0030 point 4; FR-13.06–FR-13.08; P10 points
// 0.3–0.5 and 0.7): the solver as table tests, then observations from synthetic window reports
// and limit errors in a real ledger, the values written into lanes.toml once two solutions agree,
// a value you set by hand kept, and the default windows OpenCode's pools start from.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CommandOutput, DetectResult } from '../src/adapters/contract.js';
import type { ToolReport } from '../src/adapters/detect.js';
import { laneAdditions, withAdditions } from '../src/lanes/apply.js';
import { lanesPath, parseLanes, readLanes } from '../src/lanes/lanes-file.js';
import { QUOTA_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import {
  isOutlier,
  periodCovering,
  periodFromResets,
  settled,
  solve,
  type Observation,
} from '../src/quota/learn.js';
import {
  dropWrongSizes,
  dropWrongWeights,
  learnFromLimit,
  learnFromReports,
  yoursAgainstLearned,
} from '../src/quota/observe.js';
import { poolView, readPoolViews } from '../src/quota/windows.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { core } from './goal-helpers.js';
import { REPO_DIR } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const HOUR = 3_600_000;
const open: Ledger[] = [];
afterEach(async () => {
  for (const ledger of open.splice(0)) await ledger.close();
});

describe('the solver (P10 point 0.3, FR-13.08)', () => {
  const none = { sizes: {}, weights: {} };
  // A window of 10,000; lane b costs three times lane a.
  const obs = (a: number, b: number): Observation => ({
    window: 'five_hour',
    delta: (a + 3 * b) / 10_000,
    tokens: { a, b },
  });

  it("solves a pool's window size and a lane's weight against its first lane", () => {
    expect(solve([obs(300, 0), obs(0, 100), obs(200, 100)], 'a', none)).toEqual({
      sizes: { five_hour: 10_000 },
      weights: { b: 3 },
    });
  });

  it('waits for more observations than unknowns', () => {
    expect(solve([obs(300, 0), obs(0, 100)], 'a', none)).toBeNull();
  });

  it("solves only sizes when the first lane hasn't run, keeping the weights", () => {
    const only = [obs(0, 100), obs(0, 200)];
    expect(solve(only, 'a', { sizes: {}, weights: { b: 3 } })).toEqual({
      sizes: { five_hour: 10_000 },
      weights: {},
    });
  });

  it('leaves out an observation more than 3 times what the current values predict', () => {
    const current = { sizes: { five_hour: 10_000 }, weights: { a: 1, b: 3 } };
    expect(isOutlier(obs(300, 0), current)).toBe(false);
    expect(isOutlier({ ...obs(300, 0), delta: 0.4 }, current)).toBe(true);
    // With no size yet there's nothing to predict from.
    expect(isOutlier({ ...obs(300, 0), delta: 0.4 }, none)).toBe(false);
  });

  it('settles a value once the last two solutions agree within 25%, and it differs from now', () => {
    expect(settled([3], undefined, 2, 0.25)).toBeUndefined();
    expect(settled([3, 2.9], 1, 2, 0.25)).toBe(2.9);
    expect(settled([3, 1.5], 1, 2, 0.25)).toBeUndefined();
    expect(settled([3, 2.9], 2.8, 2, 0.25)).toBeUndefined();
    expect(settled([3, undefined, 3.1], 1, 2, 0.25)).toBe(3.1);
  });

  it('finds a period from two resets a period apart, and the period a wait implies', () => {
    const reset = Date.parse('2026-12-10T05:00:00Z');
    expect(periodFromResets([reset, reset, reset + 5 * HOUR])).toBe('5h');
    expect(periodFromResets([reset, reset + 7 * 24 * HOUR])).toBe('weekly');
    expect(periodFromResets([reset])).toBeUndefined();
    expect(periodCovering(3 * HOUR)).toBe('5h');
    expect(periodCovering(20 * HOUR)).toBe('daily');
  });
});

const LANES = `# Our pool: haiku first, so its weight is 1.
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
weight = 1.0

[lanes."claude-code/opus"]
tool = "claude-code"
model = "opus"
vendor = "anthropic"
pool = "claude-plan"
tier = "strong"
weight = 1.0 # learned

[pools.claude-plan]
spare_threshold = 70

[[pools.claude-plan.windows]]
name = "five_hour"
period = "5h"
source = "reported" # the tool reports it every turn
`;

/** A folder with the pool above, and a way to record a run's usage with the tool's report. */
async function pool(text = LANES) {
  const home = await folder();
  writeFileSync(lanesPath(home), text);
  const ledger = await core(home);
  open.push(ledger);
  const deps = { ledger, home, settings: DEFAULT_SETTINGS };
  const resetsAt = new Date(Date.now() + 4 * HOUR).toISOString();
  /** A finished run on `lane` that used `tokens`, its usage row carrying `used` of five_hour. */
  const run = async (lane: string, tokens: number, used?: number) => {
    const started = await ledger.startRun({
      lane,
      kind: 'wake',
      agent: 'person:ana' as const,
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: started.id,
        task: null,
        lane,
        pool: 'claude-plan',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: tokens },
        ...(used === undefined
          ? {}
          : { windows: [{ name: 'five_hour', period: '5h', used, resetsAt }] }),
      },
    });
    await ledger.endRun(started.id, { reason: 'finished' });
    return learnFromReports(deps, 'claude-plan');
  };
  const rows = (type: string) => ledger.history({ type });
  return { home, ledger, deps, run, rows };
}

describe('learning from reports (FR-13.06–FR-13.08, ADR-0030 point 4)', () => {
  it('writes a weight of 3 after two agreeing solutions, not after one, as one line each', async () => {
    const { home, ledger, run, rows } = await pool();
    const before = readFileSync(lanesPath(home), 'utf8');
    // A window of 10,000 the share of which starts at 10% from your own use; opus costs 3.
    expect((await run('claude-code/haiku', 300, 0.13)).written).toEqual([]); // the anchor
    await run('claude-code/opus', 100, 0.16);
    await run('claude-code/haiku', 300, 0.19);
    // Three observations, two unknowns: the first solution, and nothing written yet.
    expect((await run('claude-code/opus', 200, 0.25)).written).toEqual([]);
    expect((await rows(QUOTA_EVENTS.observation)).map((row) => row.body)).toMatchObject([
      { window: 'five_hour', kind: 'report', tokens: { 'claude-code/opus': 100 } },
      { tokens: { 'claude-code/haiku': 300 } },
      { solution: { sizes: { five_hour: 10_000 }, weights: { 'claude-code/opus': 3 } } },
    ]);
    expect(readFileSync(lanesPath(home), 'utf8')).toBe(before);
    // The fourth observation's solution agrees: both values are written.
    const learned = await run('claude-code/haiku', 600, 0.31);
    expect(learned.written).toEqual([
      { key: 'size:five_hour', value: 10_000, previous: null },
      { key: 'weight:claude-code/opus', value: 3, previous: 1 },
    ]);
    const after = readFileSync(lanesPath(home), 'utf8');
    // Only those lines changed, the comments kept.
    expect(after).toContain('weight = 3 # learned');
    expect(after).toContain(
      'source = "reported" # the tool reports it every turn\nquota_estimate = 10000',
    );
    const lines = (text: string) => text.split('\n');
    expect(lines(after).filter((line) => !lines(before).includes(line))).toEqual([
      'weight = 3 # learned',
      'quota_estimate = 10000',
    ]);
    expect(lines(before).filter((line) => !lines(after).includes(line))).toEqual([
      'weight = 1.0 # learned',
    ]);
    const written = (await rows(QUOTA_EVENTS.learned)).map((row) => row.body);
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({
      pool: 'claude-plan',
      lane: 'claude-code/opus',
      key: 'weight:claude-code/opus',
      value: 3,
      previous: 1,
      observations: (await rows(QUOTA_EVENTS.observation)).slice(-2).map((row) => row.id),
    });
    // A recorded change of lanes.toml, as the harness.
    expect((await ledger.fileChanges('lanes.toml')).at(-1)).toMatchObject({ actor: 'core' });
    // The pool's usage is each run's tokens times its lane's weight (FR-13.07).
    const { file } = await readLanes(home);
    const view = (await readPoolViews(ledger, file, Date.now())).get('claude-plan')!;
    expect(view.usage.map((one) => [one.lane, one.amount])).toContainEqual([
      'claude-code/opus',
      600,
    ]);
    // Nothing changes while the solutions keep agreeing with lanes.toml.
    expect((await run('claude-code/opus', 100, 0.34)).written).toEqual([]);
  });

  it('keeps a weight you edited by hand, and status shows both values', async () => {
    const { home, run } = await pool();
    for (const [lane, tokens, used] of [
      ['claude-code/haiku', 300, 0.13],
      ['claude-code/opus', 100, 0.16],
      ['claude-code/haiku', 300, 0.19],
      ['claude-code/opus', 200, 0.25],
      ['claude-code/haiku', 600, 0.31],
    ] as const) {
      await run(lane, tokens, used);
    }
    const text = readFileSync(lanesPath(home), 'utf8');
    writeFileSync(lanesPath(home), text.replace('weight = 3 # learned', 'weight = 2 # mine'));
    const later = await run('claude-code/opus', 100, 0.34);
    expect(later.written).toEqual([]);
    expect(later.yours).toEqual([{ key: 'weight:claude-code/opus', learned: 3, yours: 2 }]);
    expect(readFileSync(lanesPath(home), 'utf8')).toContain('weight = 2 # mine');
    const status = await cli(home, ['status', '--lanes']);
    expect(status.stdout).toContain('claude-plan: weight of claude-code/opus learned 3, yours 2');
    // stats --tokens shows both too, with what was learned and the observations behind it (P10 phase 5).
    const cost = await cli(home, ['stats', '--tokens', '--full']);
    expect(cost.stdout).toContain('weight of claude-code/opus: learned 3, yours 2 (yours stays)');
    expect(cost.stdout).toMatch(
      /learned weight of claude-code\/opus: 3 \(.+, from 2 observations; was 1\)/,
    );
  });

  it('leaves out an observation spoilt by outside use', async () => {
    const { run, rows } = await pool();
    for (const [lane, tokens, used] of [
      ['claude-code/haiku', 300, 0.13],
      ['claude-code/opus', 100, 0.16],
      ['claude-code/haiku', 300, 0.19],
      ['claude-code/opus', 200, 0.25],
      ['claude-code/haiku', 600, 0.31],
    ] as const) {
      await run(lane, tokens, used);
    }
    // 100 haiku tokens are 1% of the window; the share jumped 30 points: you used the tool.
    await run('claude-code/haiku', 100, 0.61);
    const last = (await rows(QUOTA_EVENTS.observation)).at(-1)!.body;
    expect(last).toMatchObject({
      left_out: true,
      solution: { sizes: { five_hour: 10_000 }, weights: { 'claude-code/opus': 3 } },
    });
  });

  it("adds a reported window lanes.toml lacks, and a window's period from its report", async () => {
    const { home, ledger, deps } = await pool(
      LANES.replace('name = "five_hour"\nperiod = "5h"\n', 'name = "five_hour"\n'),
    );
    const started = await ledger.startRun({
      lane: 'claude-code/haiku',
      kind: 'wake',
      agent: 'person:ana' as const,
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: started.id,
        task: null,
        lane: 'claude-code/haiku',
        pool: 'claude-plan',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 10 },
        windows: [
          { name: 'five_hour', period: '5h', used: 0.1 },
          { name: 'seven_day', minutes: 10_080, used: 0.2 },
        ],
      },
    });
    await ledger.endRun(started.id, { reason: 'finished' });
    const learned = await learnFromReports(deps, 'claude-plan');
    expect(learned.written.map((one) => one.key)).toEqual(['window:seven_day', 'period:five_hour']);
    const { file } = await readLanes(home);
    expect(file.pools['claude-plan']?.windows).toEqual([
      { name: 'five_hour', period: '5h', source: 'reported' },
      { name: 'seven_day', period: 'weekly', source: 'reported' },
    ]);
  });
});

function out(stdout: string): CommandOutput {
  return { code: 0, signal: null, stdout, stderr: '', timedOut: false, ms: 1 };
}

/** What init writes into lanes.toml for an adapter's detection. */
function initText(tool: string, result: DetectResult): string {
  const report = { tool, label: tool, source: 'built-in', ms: 1, ...result } as ToolReport;
  return withAdditions('', laneAdditions({ lanes: {}, pools: {} }, [report]));
}

const adapterFixture = (name: string): string =>
  readFileSync(path.join(REPO_DIR, 'test', 'fixtures', 'adapters', name), 'utf8');

describe('windows after init, and from limit errors (FR-13.06, P10 point 0.7)', () => {
  it('lists the windows a tool reports as reported, with no estimate, and unknown', () => {
    const result = claude.parseDetect({
      found: true,
      program: 'claude',
      outputs: {
        auth: out(adapterFixture('claude-code-auth.json')),
        models: out(adapterFixture('claude-code-initialize.jsonl')),
      },
    });
    const file = parseLanes(initText('claude-code', result));
    expect(file.pools['claude-plan']?.windows).toEqual([
      { name: 'five_hour', period: '5h', source: 'reported' },
      { name: 'seven_day', period: 'weekly', source: 'reported' },
    ]);
    const view = poolView({
      pool: 'claude-plan',
      config: file.pools['claude-plan'],
      reports: [],
      usage: [],
      now: Date.now(),
    });
    expect(view.windows.map((one) => [one.name, one.known])).toEqual([
      ['five_hour', false],
      ['seven_day', false],
    ]);
  });

  it("gives an OpenCode free model's pool its daily window, and its size once two limit errors agree", async () => {
    const result = opencode.parseDetect({
      found: true,
      program: 'opencode',
      outputs: {
        version: out(adapterFixture('opencode-version.txt')),
        models: out(adapterFixture('opencode-models.txt')),
      },
    });
    const text = initText('opencode', result);
    expect(parseLanes(text).pools['opencode-zen']?.windows).toEqual([
      { name: 'daily', period: 'daily', source: 'default' },
    ]);
    expect(opencode.defaultWindows('openrouter/some-model')).toEqual([]);
    const home = await folder();
    writeFileSync(lanesPath(home), text);
    const ledger = await core(home);
    open.push(ledger);
    const lane = 'opencode/deepseek-v4.1-flash-free';
    const started = await ledger.startRun({
      lane,
      kind: 'wake',
      agent: 'person:ana' as const,
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: started.id,
        task: null,
        lane,
        pool: 'opencode-zen',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 40_000, output: 2_000 },
      },
    });
    await ledger.endRun(started.id, { reason: 'out-of-quota' });
    // The free limit resets at 00:00 UTC.
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    const learned = await learnFromLimit(
      { ledger, home, settings: DEFAULT_SETTINGS },
      'opencode-zen',
      {
        resetAt: midnight.toISOString(),
        usedUp: false,
      },
    );
    expect(learned.written).toEqual([]);
    expect((await readLanes(home)).file.pools['opencode-zen']?.windows).toEqual([
      { name: 'daily', period: 'daily', source: 'default' },
    ]);
    expect((await ledger.history({ type: QUOTA_EVENTS.observation }))[0]?.body).toMatchObject({
      pool: 'opencode-zen',
      window: 'daily',
      kind: 'limit',
      delta: 1,
      tokens: { [lane]: 42_000 },
    });
    // A second limit error that agrees sets it.
    const again = await learnFromLimit(
      { ledger, home, settings: DEFAULT_SETTINGS },
      'opencode-zen',
      { resetAt: midnight.toISOString(), usedUp: false },
    );
    expect(again.written).toEqual([{ key: 'size:daily', value: 42_000, previous: null }]);
  });

  it('takes back a size it wrote that is below the largest single run, never one you set', async () => {
    const home = await folder();
    const lanes = (size: number) =>
      `[lanes."opencode/m"]\ntool = "opencode"\nmodel = "m"\nvendor = "acme"\npool = "zen"\ntier = "mid"\n\n[pools.zen]\nspare_threshold = 70\n\n[[pools.zen.windows]]\nname = "daily"\nperiod = "daily"\nsource = "default"\nquota_estimate = ${size}\n`;
    writeFileSync(lanesPath(home), lanes(239));
    const ledger = await core(home);
    open.push(ledger);
    const deps = { ledger, home, settings: DEFAULT_SETTINGS };
    const run = await ledger.startRun({
      lane: 'opencode/m',
      kind: 'wake',
      agent: 'person:ana' as const,
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: run.id,
        task: null,
        lane: 'opencode/m',
        pool: 'zen',
        unit: 'tokens',
        source: 'reported',
        amounts: { input: 395 },
      },
    });
    await ledger.endRun(run.id, { reason: 'report' });
    // Set by hand: no learned row says antctl wrote it.
    expect(await dropWrongSizes(deps)).toEqual([]);
    await ledger.append({
      type: QUOTA_EVENTS.learned,
      body: { pool: 'zen', window: 'daily', key: 'size:daily', value: 239, previous: null },
    });
    expect(await dropWrongSizes(deps)).toEqual([
      { pool: 'zen', window: 'daily', size: 239, largest: 395 },
    ]);
    expect((await readLanes(home)).file.pools.zen?.windows[0]?.quota_estimate).toBeUndefined();
    expect(await dropWrongSizes(deps)).toEqual([]);
  });

  it('sets back a learned weight that makes a cheaper model heavier than a stronger one, not one of yours', async () => {
    const home = await folder();
    const lane = (name: string, tier: string, weight: number): string =>
      `[lanes."claude-code/${name}"]\ntool = "claude-code"\nmodel = "${name}"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "${tier}"\nweight = ${weight}\n`;
    writeFileSync(
      lanesPath(home),
      [lane('haiku', 'cheap', 64.57), lane('opus', 'strong', 1)].join('\n'),
    );
    const ledger = await core(home);
    open.push(ledger);
    const deps = { ledger, home, settings: DEFAULT_SETTINGS };
    // Set by hand: no learned row says antctl wrote it.
    expect(await dropWrongWeights(deps)).toEqual([]);
    await ledger.append({
      type: QUOTA_EVENTS.learned,
      body: {
        pool: 'claude-plan',
        lane: 'claude-code/haiku',
        key: 'weight:claude-code/haiku',
        value: 64.57,
        previous: 1,
      },
    });
    expect(await dropWrongWeights(deps)).toMatchObject([
      { lane: 'claude-code/haiku', weight: 64.57 },
    ]);
    expect((await readLanes(home)).file.lanes['claude-code/haiku']?.weight).toBe(1);
    expect(await dropWrongWeights(deps)).toEqual([]);
  });

  it('adds a window to a pool with none at its first limit error, of the period its reset implies', async () => {
    const home = await folder();
    writeFileSync(
      lanesPath(home),
      '[lanes."opencode/router-model"]\ntool = "opencode"\nmodel = "router-model"\nvendor = "acme"\npool = "openrouter"\ntier = "mid"\n',
    );
    const ledger = await core(home);
    open.push(ledger);
    const started = await ledger.startRun({
      lane: 'opencode/router-model',
      kind: 'wake',
      agent: 'person:ana' as const,
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: {
        run: started.id,
        task: null,
        lane: 'opencode/router-model',
        pool: 'openrouter',
        unit: 'tokens',
        source: 'estimated',
        amounts: { input: 900 },
      },
    });
    await ledger.endRun(started.id, { reason: 'out-of-quota' });
    const learned = await learnFromLimit(
      { ledger, home, settings: DEFAULT_SETTINGS },
      'openrouter',
      {
        resetAt: new Date(Date.now() + 3 * HOUR).toISOString(),
        usedUp: false,
      },
    );
    expect(learned.written.map((one) => one.key)).toEqual(['window:5h']);
    expect((await readLanes(home)).file.pools.openrouter?.windows).toEqual([
      { name: '5h', period: '5h', source: 'default' },
    ]);
    expect(
      await yoursAgainstLearned({ ledger, home, settings: DEFAULT_SETTINGS }, 'openrouter'),
    ).toEqual([]);
  });
});
