// P03 phase 3: lanes.toml, lane states in the ledger, `antctl lane pause|resume` and the lanes in
// `antctl status` (FR-08.01–FR-08.08, NFR-09; ADR-0017, ADR-0030).
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { ledgerFile } from '../src/home/home.js';
import { setUpFolder } from '../src/home/setup.js';
import {
  appendBlocks,
  laneText,
  parseLanes,
  poolText,
  readLanes,
  type Lane,
} from '../src/lanes/lanes-file.js';
import { LANE_STATE, openLedger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import { tempDir } from './helpers.js';

const SONNET: Lane = {
  tool: 'claude-code',
  model: 'sonnet',
  vendor: 'anthropic',
  pool: 'claude-plan',
  tier: 'mid',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  weight: 1,
  strengths: ['coding', 'review'],
};

const TWO_TOOLS = `# my lanes
[lanes."claude-code/sonnet"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "mid"

[lanes."opencode/anthropic/claude-sonnet"]
tool = "opencode"
model = "anthropic/claude-sonnet"
vendor = "anthropic"
pool = "openrouter"
tier = "mid"
weight = 1.5
strengths = ["coding"]

[pools.claude-plan]
[[pools.claude-plan.windows]]
period = "5h"
source = "reported"

[pools.openrouter]
spare_threshold = 50
[[pools.openrouter.windows]]
period = "daily"
source = "default"
quota_estimate = 2000000
`;

async function folder() {
  const home = path.join(tempDir(), 'fleet');
  await setUpFolder(home, resolveCaller({}));
  return home;
}

async function run(home: string, ...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd: home,
    homedir: tempDir(),
  });
  return { code, stdout, stderr };
}

describe('lanes.toml (FR-08.01–FR-08.06)', () => {
  it('holds one model in two agent tools as two lanes with separate pools', () => {
    const file = parseLanes(TWO_TOOLS);
    expect(Object.keys(file.lanes)).toEqual([
      'claude-code/sonnet',
      'opencode/anthropic/claude-sonnet',
    ]);
    expect(file.lanes['claude-code/sonnet']).toMatchObject({
      pool: 'claude-plan',
      weight: 1,
      strengths: [],
    });
    expect(file.lanes['opencode/anthropic/claude-sonnet']?.pool).toBe('openrouter');
    expect(file.pools['claude-plan']).toEqual({
      spare_threshold: 70,
      windows: [{ period: '5h', source: 'reported' }],
    });
    expect(file.pools.openrouter?.windows[0]?.quota_estimate).toBe(2_000_000);
  });

  it('refuses a bad lane or pool, naming the line and key', () => {
    expect(() => parseLanes(TWO_TOOLS.replace('tier = "mid"', 'tier = "huge"'))).toThrow(
      /line 7, key lanes\.claude-code\/sonnet\.tier: must be one of strong, mid, cheap, unconfirmed/,
    );
    expect(() => parseLanes(TWO_TOOLS.replace('source = "default"', 'source = "guess"'))).toThrow(
      /pools\.openrouter\.windows\.0\.source/,
    );
    expect(() => parseLanes('[pools.x]\n[[pools.x.windows]]\nsource = "default"\n')).toThrow(
      /a default window needs its period/,
    );
  });

  it('writes lanes and pools that read back the same, after the comments already there', () => {
    const start = '# your notes stay\n';
    const pool = {
      spare_threshold: 70,
      windows: [{ period: 'weekly' as const, source: 'reported' as const }],
    };
    const text = appendBlocks(start, [
      laneText('claude-code/sonnet', SONNET),
      poolText('claude-plan', pool),
    ]);
    expect(text.startsWith(start)).toBe(true);
    expect(text).toContain('weight = 1.0\n');
    const file = parseLanes(text);
    expect(file.lanes['claude-code/sonnet']).toEqual(SONNET);
    expect(file.pools['claude-plan']).toEqual(pool);
  });
});

describe('lane states in the ledger (FR-08.08)', () => {
  it('records each change with who made it, and keeps the current state as a cache', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      await ledger.setLaneStates([
        { lane: 'a/x', state: 'ready' },
        { lane: 'b/y', state: 'disabled', reason: 'not installed' },
      ]);
      // Unchanged states write nothing; `unless` leaves a lane alone.
      expect(await ledger.setLaneStates([{ lane: 'a/x', state: 'ready' }])).toEqual([]);
      await ledger.as(resolveCaller({})).setLaneStates([{ lane: 'a/x', state: 'paused' }]);
      expect(
        await ledger.setLaneStates([
          { lane: 'a/x', state: 'ready', unless: ['paused', 'out-of-quota'] },
        ]),
      ).toEqual([]);
      const states = await ledger.laneStates();
      expect([...states.values()].map((s) => [s.lane, s.state, s.actor])).toEqual([
        ['a/x', 'paused', 'local'],
        ['b/y', 'disabled', 'core'],
      ]);
      const rows = await ledger.history({ type: LANE_STATE });
      expect(rows.map((row) => row.body)).toEqual([
        { lane: 'a/x', state: 'ready', previous: null, installed: true, quota: 'fine' },
        {
          lane: 'b/y',
          state: 'disabled',
          previous: null,
          reason: 'not installed',
          installed: false,
          quota: 'fine',
        },
        {
          lane: 'a/x',
          state: 'paused',
          previous: 'ready',
          installed: true,
          quota: 'fine',
          pauses: ['you'],
        },
      ]);
      await expect(ledger.setLaneStates([{ lane: 'a/x', state: 'gone' as never }])).rejects.toThrow(
        /bad lane state/,
      );
    } finally {
      await ledger.close();
    }
  });

  it('keeps your pause and an adapter pause apart, and rebuilds them from history (P04 phase 10)', async () => {
    const home = await folder();
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const local = ledger.as(resolveCaller({}));
      await ledger.setLaneStates([{ lane: 'a/x', state: 'ready' }]);
      const [adapter] = await ledger.setLaneStates([
        { lane: 'a/x', state: 'paused', pause: 'adapter', run: 'run-1', reason: 'unknown flag' },
      ]);
      // Recorded by the harness as what it is, with its run (ADR-0017).
      expect(adapter).toMatchObject({
        actor: 'core',
        body: { state: 'paused', pauses: ['adapter'], cause: 'adapter-failure', run: 'run-1' },
      });
      // Your pause is written over it (FR-08.08), and a second one is nothing new.
      expect(await local.setLaneStates([{ lane: 'a/x', state: 'paused' }])).toHaveLength(1);
      expect(await local.setLaneStates([{ lane: 'a/x', state: 'paused' }])).toEqual([]);
      expect((await ledger.laneStates()).get('a/x')?.pauses).toEqual(['you', 'adapter']);
      // A change that doesn't clear your pause leaves the lane paused.
      expect(await ledger.setLaneStates([{ lane: 'a/x', state: 'ready' }])).toEqual([]);
      await ledger.setLaneStates([{ lane: 'a/x', state: 'ready', clears: ['adapter'] }]);
      const after = (await ledger.laneStates()).get('a/x');
      expect([after?.state, after?.pauses]).toEqual(['paused', ['you']]);
      await ledger.rebuildLaneStates();
      expect((await ledger.laneStates()).get('a/x')).toEqual(after);
      await local.setLaneStates([{ lane: 'a/x', state: 'ready', clears: ['you', 'adapter'] }]);
      expect((await ledger.laneStates()).get('a/x')).toMatchObject({ state: 'ready', pauses: [] });
      await expect(
        ledger.setLaneStates([{ lane: 'b/y', state: 'paused', pause: 'adapter' }]),
      ).rejects.toThrow(/names its run/);
    } finally {
      await ledger.close();
    }
  });

  it('rebuilds the cache from history, also when an older ledger is migrated', async () => {
    const home = await folder();
    const file = ledgerFile(home);
    const ledger = await openLedger(file, { caller: coreCaller() });
    await ledger.setLaneStates([{ lane: 'a/x', state: 'ready' }]);
    await ledger.setLaneStates([{ lane: 'a/x', state: 'disabled' }]);
    await ledger.close();
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(file);
    db.exec(
      "DROP TABLE lane_states; DROP TABLE tasks; DROP TABLE runs; DROP TABLE run_tokens; DROP TABLE reports; DROP TABLE report_outputs; DROP TABLE usage; DROP TABLE pool_windows; DROP TABLE pool_states; DROP TABLE session_told; DROP TABLE flow_runs; DROP TABLE flow_cost; DROP TABLE flow_versions; DROP TABLE flow_edits; DROP TABLE flow_entries; DROP TABLE flow_answers; DROP TABLE flow_outputs; DROP INDEX goals_flow_run; ALTER TABLE goals DROP COLUMN flow_run; UPDATE meta SET value = '2' WHERE key = 'schema_version'",
    );
    db.close();
    const again = await openLedger(file, { caller: coreCaller() });
    try {
      expect((await again.laneStates()).get('a/x')?.state).toBe('disabled');
      await again.rebuildLaneStates();
      expect((await again.laneStates()).get('a/x')?.state).toBe('disabled');
    } finally {
      await again.close();
    }
  });
});

describe('antctl lane pause|resume and status (FR-08.08)', () => {
  it('pauses and resumes a lane, recorded with who did it, and status shows each state', async () => {
    const home = await folder();
    appendFileSync(path.join(home, 'lanes.toml'), `\n${TWO_TOOLS}`);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    await ledger.setLaneStates([{ lane: 'claude-code/sonnet', state: 'ready' }]);
    await ledger.close();

    const paused = await run(home, 'lane', 'pause', 'claude-code/sonnet');
    expect(paused.code).toBe(0);
    expect(paused.stdout).toMatch(/^paused claude-code\/sonnet: it gets no new runs/);
    expect((await run(home, 'lane', 'pause', 'claude-code/sonnet')).stdout).toMatch(
      /already paused/,
    );

    const status = await run(home, 'status', '--lanes');
    expect(status.stdout.split('\n')).toEqual([
      'background helper: not running; work waits until `antctl daemon --detach` starts it',
      'lane                              state      tier  vendor     pool         can_trim    why',
      'claude-code/sonnet                paused     mid   anthropic  claude-plan  base+tools  paused by you',
      'opencode/anthropic/claude-sonnet  unchecked  mid   anthropic  openrouter   tools       doctor has not looked yet',
      '2 lane(s): 1 paused, 1 unchecked',
      // A lane's strengths, guessed until the scorecard corrects them (P10 phase 6).
      'opencode/anthropic/claude-sonnet strengths: coding',
      '',
      // A window with no report and no size is `unknown` (P10 point 0.2).
      'pool         quota  windows',
      'claude-plan  ready  5h unknown',
      'openrouter   ready  daily 0%',
      '',
    ]);
    // With --all and without --lanes: one line per tool in plain words, the tables behind --lanes (R05 m6).
    const short = (await run(home, 'status', '--all')).stdout;
    expect(short).toContain(
      'models by agent tool:\n  claude-code: 1 off\n  opencode: 1 not checked yet\n',
    );
    expect(short).not.toMatch(/^lane +state/m);
    expect(short).toContain('`antctl status --lanes` lists every model');

    const resumed = await run(home, 'lane', 'resume', 'claude-code/sonnet');
    expect(resumed.stdout).toMatch(/^resumed claude-code\/sonnet: it is ready again/);
    expect((await run(home, 'lane', 'resume', 'claude-code/sonnet')).stdout).toMatch(
      /isn't paused \(ready\)/,
    );

    const check = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const rows = await check.history({ type: LANE_STATE });
    await check.close();
    expect(rows.map((row) => [row.actor, (row.body as { state: string }).state])).toEqual([
      ['core', 'ready'],
      ['local', 'paused'],
      ['local', 'ready'],
    ]);

    const json = JSON.parse((await run(home, '--json', 'status', '--lanes')).stdout) as {
      lanes: { lane: string; state: string; setBy?: string }[];
    };
    expect(json.lanes[0]).toMatchObject({
      lane: 'claude-code/sonnet',
      state: 'ready',
      setBy: 'local',
    });
  });

  it("resumes a lane to its pool's state now, not the one it had when paused (FR-08.08, ADR-0030)", async () => {
    const home = await folder();
    appendFileSync(path.join(home, 'lanes.toml'), `\n${TWO_TOOLS}`);
    const lane = 'claude-code/sonnet';
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const until = '2099-01-01T00:00:00.000Z';
    await ledger.setLaneStates([{ lane, state: 'ready' }]);
    await ledger.setPool({
      pool: 'claude-plan',
      event: 'quota.threshold',
      state: 'out',
      lanes: [lane],
      until,
    });
    await ledger.close();
    expect((await run(home, 'lane', 'pause', lane)).code).toBe(0);
    // Still out: the lane comes back out of quota until the reset.
    expect((await run(home, 'lane', 'resume', lane)).stdout).toMatch(
      `resumed ${lane}: it is out-of-quota while pool claude-plan is out (until ${until})`,
    );
    expect((await run(home, 'lane', 'pause', lane)).code).toBe(0);
    // The pool came back while the lane was paused (a reset touches only out-of-quota lanes).
    const again = await openLedger(ledgerFile(home), { caller: coreCaller() });
    await again.setPool({
      pool: 'claude-plan',
      event: 'quota.reset',
      state: 'ready',
      lanes: [lane],
    });
    expect((await again.laneStates()).get(lane)?.state).toBe('paused');
    await again.close();
    expect((await run(home, 'lane', 'resume', lane)).stdout).toMatch(
      /^resumed claude-code\/sonnet: it is ready again/,
    );
    const check = await openLedger(ledgerFile(home), { caller: coreCaller() });
    expect((await check.laneStates()).get(lane)).toMatchObject({ state: 'ready', pauses: [] });
    await check.close();
  });

  it('resumes a lane paused before any check as disabled, and refuses an unknown lane', async () => {
    const home = await folder();
    appendFileSync(path.join(home, 'lanes.toml'), `\n${TWO_TOOLS}`);
    await run(home, 'lane', 'pause', 'claude-code/sonnet');
    const resumed = await run(home, 'lane', 'resume', 'claude-code/sonnet');
    expect(resumed.stdout).toMatch(
      /it is disabled again; `\S+ doctor` checks whether it can be ready/,
    );
    const unknown = await run(home, 'lane', 'pause', 'nope/nothing');
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/there's no model or tool named "nope\/nothing" in lanes\.toml/);
    const typo = await run(home, 'lane', 'pause', 'claude/sonnet');
    expect(typo.stderr).toContain('did you mean `claude-code/sonnet`?');
    expect(typo.stderr).not.toContain('create tool');
    expect((await run(home, 'lane')).code).toBe(2);
  });

  it("caps a tool's lanes by tier, in lanes.toml and the ledger with who did it (FR-08.27)", async () => {
    const home = await folder();
    appendFileSync(path.join(home, 'lanes.toml'), `\n${TWO_TOOLS}`);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    await ledger.setLaneStates([{ lane: 'claude-code/sonnet', state: 'ready' }]);
    await ledger.close();
    const capped = await run(home, 'lane', 'cap', 'claude-code', 'cheap');
    expect(capped.stdout).toBe(
      'claude-code is cheap now (was all); capped, no new runs: claude-code/sonnet\n',
    );
    expect(readFileSync(path.join(home, 'lanes.toml'), 'utf8')).toMatch(
      /\[tools\.claude-code\]\ncap = "cheap"/,
    );
    expect((await readLanes(home)).file.tools).toEqual({ 'claude-code': { cap: 'cheap' } });
    expect((await run(home, 'status', '--lanes')).stdout).toMatch(/claude-code\/sonnet +capped/);
    expect((await run(home, 'lane', 'cap')).stdout).toBe(
      'claude-code: cheap (cheap only)\nopencode: all (all)\n',
    );
    const read = await openLedger(ledgerFile(home), { caller: coreCaller() });
    expect((await read.laneStates()).get('claude-code/sonnet')?.state).toBe('capped');
    const [row] = await read.history({ type: 'lane.cap' });
    expect(row).toMatchObject({
      actor: 'local',
      body: { tool: 'claude-code', cap: 'cheap', previous: 'all' },
    });
    await read.close();
    expect((await run(home, 'lane', 'cap', 'claude-code', 'all')).stdout).toMatch(
      /^claude-code is all now \(was cheap\); all its models may get work/,
    );
    const back = await openLedger(ledgerFile(home), { caller: coreCaller() });
    expect((await back.laneStates()).get('claude-code/sonnet')?.state).toBe('ready');
    await back.close();
    expect((await run(home, 'lane', 'cap', 'claude-code', 'strong')).code).toBe(2);
    expect((await run(home, 'lane', 'cap', 'nope', 'mid')).code).toBe(1);
  });

  it('says so when there are no lanes, and reports a broken lanes.toml', async () => {
    const home = await folder();
    expect((await run(home, 'status', '--lanes')).stdout).toMatch(
      /^background helper: not running; .*\nno lanes in lanes\.toml\n$/,
    );
    appendFileSync(path.join(home, 'lanes.toml'), '\n[lanes.x]\ntool = 3\n');
    const broken = await run(home, 'status');
    expect(broken.code).toBe(1);
    expect(broken.stderr).toMatch(/lanes\.toml, line \d+, key lanes\.x\.tool/);
    expect((await readLanes(tempDir())).file.lanes).toEqual({});
    expect(readFileSync(path.join(home, 'lanes.toml'), 'utf8')).toContain('[lanes.x]');
  });
});
