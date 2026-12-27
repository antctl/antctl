// P06 phase 7: lanes and pools for the dispatcher (FR-08.08, FR-08.19, FR-09.16, FR-13.09–FR-13.11,
// FR-13.18; ADR-0017, ADR-0027, ADR-0030; R02 B5–B7): a lane's state worked out from facts kept
// apart, an adapter failure pausing every lane of its tool, a `probing` pool letting exactly one
// run through, and the lane picker skipping what a task can't use.
import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { ledgerFile } from '../src/home/home.js';
import { clearAdapterPauses, pauseForAdapter } from '../src/lanes/healing.js';
import { parseLanes } from '../src/lanes/lanes-file.js';
import { pickLane, taskLanePicker, type PickFacts, type PickRequest } from '../src/lanes/pick.js';
import { PartsLoader } from '../src/mods/loader.js';
import { endTask } from '../src/runs/end.js';
import {
  QUOTA_EVENTS,
  openLedger,
  type LaneStateRow,
  type Ledger,
  type PoolStateRow,
} from '../src/ledger/ledger.js';
import type { HeldLimit } from '../src/limits/check.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, fleet as goalFleet, ok } from './goal-helpers.js';
import { folder, type CliResult } from './work-helpers.js';

async function withLedgerAt<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

async function run(home: string, argv: string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: process.env,
    cwd: home,
    homedir: homedir(),
  });
  return { code, stdout, stderr };
}

describe('lane facts kept apart (FR-08.08, R02 B7)', () => {
  it('a tool uninstalled while its pool is out stays disabled after the reset, and rebuilds the same', async () => {
    const home = await folder();
    await withLedgerAt(home, async (ledger) => {
      await ledger.setLaneStates([{ lane: 'a/x', installed: true }]);
      await ledger.setPool({
        pool: 'p',
        event: QUOTA_EVENTS.threshold,
        state: 'out',
        lanes: ['a/x'],
        until: '2030-01-01T00:00:00.000Z',
      });
      expect((await ledger.laneStates()).get('a/x')?.state).toBe('out-of-quota');
      // Doctor finds the tool gone while the pool is out: its own fact.
      await ledger.setLaneStates([{ lane: 'a/x', installed: false, reason: 'not installed' }]);
      await ledger.setPool({
        pool: 'p',
        event: QUOTA_EVENTS.reset,
        state: 'ready',
        lanes: ['a/x'],
      });
      const after = (await ledger.laneStates()).get('a/x')!;
      expect(after).toMatchObject({ state: 'disabled', installed: false, quota: 'fine' });
      await ledger.rebuildLaneStates();
      expect((await ledger.laneStates()).get('a/x')).toEqual(after);
      // Installed again: it's ready, its pool being fine.
      await ledger.setLaneStates([{ lane: 'a/x', installed: true }]);
      expect((await ledger.laneStates()).get('a/x')?.state).toBe('ready');
    });
  });

  it('a pause holds over the other facts, and lane resume brings back what the facts say', async () => {
    const home = await folder();
    addFakeTool(home);
    await withLedgerAt(home, async (ledger) => {
      await ledger.setLaneStates([{ lane: 'fake/report', installed: true }]);
      await ledger.setPool({
        pool: 'fake-plan',
        event: QUOTA_EVENTS.threshold,
        state: 'out',
        lanes: ['fake/report'],
        until: '2030-01-01T00:00:00.000Z',
      });
    });
    expect((await run(home, ['lane', 'pause', 'fake/report'])).code).toBe(0);
    const resumed = await run(home, ['lane', 'resume', 'fake/report']);
    expect(resumed.stdout).toMatch(/out-of-quota while pool fake-plan is out/);
    await withLedgerAt(home, async (ledger) => {
      expect((await ledger.laneStates()).get('fake/report')?.state).toBe('out-of-quota');
    });
  });
});

describe('an adapter failure pauses every lane of its tool (FR-08.19, R02 B5)', () => {
  it('pauses the tool’s other lanes; a passing check clears them all', async () => {
    const home = await folder();
    addFakeTool(home);
    await withLedgerAt(home, async (ledger) => {
      await ledger.setLaneStates(
        FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
      );
    });
    const failed = await run(home, ['check', '--lane', 'fake/fail']);
    expect(failed.stdout).toMatch(/adapter-failure/);
    await withLedgerAt(home, async (ledger) => {
      const states = await ledger.laneStates();
      for (const mode of FAKE_MODES) {
        expect(states.get(`fake/${mode}`)?.pauses, mode).toEqual(['adapter']);
      }
    });
    const passed = await run(home, ['check', '--lane', 'fake/report']);
    expect(passed.code, passed.stdout + passed.stderr).toBe(0);
    await withLedgerAt(home, async (ledger) => {
      const states = await ledger.laneStates();
      for (const mode of FAKE_MODES) expect(states.get(`fake/${mode}`)?.state, mode).toBe('ready');
    });
  });

  it('records the pause once per lane, with the run, and leaves a lane you paused paused', async () => {
    const home = await folder();
    addFakeTool(home);
    await withLedgerAt(home, async (ledger) => {
      await ledger.setLaneStates([
        { lane: 'fake/report', installed: true },
        { lane: 'fake/print-report', installed: true },
        { lane: 'fake/silent', installed: true, pause: 'you' },
      ]);
      const paused = await pauseForAdapter(ledger, home, 'fake/report', 'run-1', 'unknown flag');
      expect(paused).toContain('fake/print-report');
      expect(await pauseForAdapter(ledger, home, 'fake/report', 'run-2', 'again')).toEqual([]);
      const resumed = await clearAdapterPauses(ledger, home, 'fake', 'fake/report');
      expect(resumed).toContain('fake/print-report');
      expect(resumed).not.toContain('fake/silent');
      expect((await ledger.laneStates()).get('fake/silent')?.pauses).toEqual(['you']);
    });
  });
});

describe('a probing pool lets exactly one run through (FR-13.18, R02 B6)', () => {
  it('takes the gate with the run’s start; the others are refused until it ends', async () => {
    const home = await folder();
    await withLedgerAt(home, async (ledger) => {
      await ledger.setPool({
        pool: 'p',
        event: QUOTA_EVENTS.probing,
        state: 'probing',
        lanes: ['a/x'],
      });
      const local = ledger.as((await import('../src/cli/caller.js')).resolveCaller({}));
      const tasks = [];
      for (let i = 0; i < 3; i++) {
        tasks.push(await local.createTask({ kind: 'check', title: `t${i}`, lane: 'a/x' }));
      }
      const start = (task: string) =>
        ledger.startRun({
          task,
          lane: 'a/x',
          kind: 'check',
          why: 'test',
          effort: 'low',
          probe: 'p',
        });
      const first = await start(tasks[0]!.id);
      await expect(start(tasks[1]!.id)).rejects.toThrow(/pool p is probing/);
      await expect(start(tasks[2]!.id)).rejects.toThrow(/pool p is probing/);
      expect((await ledger.poolStates()).get('p')?.probeRun).toBe(first.id);
      // Another run's reset check finding it probing again keeps the gate (R02 E).
      await ledger.setPool({
        pool: 'p',
        event: QUOTA_EVENTS.probing,
        state: 'probing',
        lanes: ['a/x'],
      });
      await expect(start(tasks[1]!.id)).rejects.toThrow(/pool p is probing/);
      expect((await ledger.poolStates()).get('p')?.probeRun).toBe(first.id);
      // The probe ends without telling anything: the gate is free again.
      await ledger.endRun(first.id, { reason: 'interrupted', task: 'awaiting-assigner' });
      expect((await ledger.poolStates()).get('p')).toMatchObject({
        state: 'probing',
        probeRun: null,
      });
      const second = await start(tasks[1]!.id);
      await ledger.rebuildQuota();
      expect((await ledger.poolStates()).get('p')?.probeRun).toBe(second.id);
    });
  });
});

const LANES = parseLanes(`
[lanes."a/cheap"]
tool = "a"
model = "cheap"
vendor = "va"
pool = "pa"
tier = "cheap"

[lanes."b/cheap"]
tool = "b"
model = "cheap"
vendor = "vb"
pool = "pb"
tier = "cheap"

[lanes."a/mid"]
tool = "a"
model = "mid"
vendor = "va"
pool = "pa2"
tier = "mid"

[lanes."b/strong"]
tool = "b"
model = "strong"
vendor = "vb"
pool = "pb2"
tier = "strong"

[lanes."c/new"]
tool = "c"
model = "new"
vendor = "vc"
pool = "pc"
tier = "unconfirmed"

[pools.pb]
spare_threshold = 50
`);

function facts(
  overrides: { out?: string[]; probing?: Record<string, string | null> } = {},
): PickFacts {
  const states = new Map<string, LaneStateRow>();
  for (const lane of Object.keys(LANES.lanes)) {
    states.set(lane, {
      lane,
      state: 'ready',
      actor: 'core',
      at: '',
      historyId: '',
      pauses: [],
      installed: true,
      quota: 'fine',
      until: null,
    });
  }
  const pools = new Map<string, PoolStateRow>();
  for (const pool of overrides.out ?? []) {
    pools.set(pool, { pool, state: 'out', until: null, attempts: 0, at: '', probeRun: null });
  }
  for (const [pool, run] of Object.entries(overrides.probing ?? {})) {
    pools.set(pool, { pool, state: 'probing', until: null, attempts: 0, at: '', probeRun: run });
  }
  return { lanes: LANES, states, pools, windows: new Map() };
}

const limit = (key: string, value: string[], on = 'person:boss'): HeldLimit => ({
  key,
  value,
  on,
  setter: { kind: 'you' } as never,
});

function request(over: Partial<PickRequest> = {}): PickRequest {
  return {
    lane: 'a/cheap',
    effort: 'low',
    low: false,
    fallbacks: [],
    assignee: [],
    assigner: [],
    project: [],
    abilities: [],
    abilityParts: new Map(),
    ...over,
  };
}

describe('the lane picker (FR-13.09–FR-13.11, FR-09.16)', () => {
  it("is the task's lane when it can run, and the pool's probe when probing", () => {
    expect(pickLane(facts(), request())).toMatchObject({ lane: 'a/cheap', probe: false });
    expect(pickLane(facts({ probing: { pa: null } }), request())).toMatchObject({
      lane: 'a/cheap',
      probe: true,
    });
  });

  it('falls back to an equal model of another company, never up, never to an unconfirmed lane', () => {
    const picked = pickLane(facts({ out: ['pa'] }), request());
    expect(picked).toMatchObject({ lane: 'b/cheap' });
    expect(picked.why).toMatch(/a fallback: a\/cheap pool pa is out of quota/);
    const none = pickLane(facts({ out: ['pa', 'pb'] }), request());
    expect(none.lane).toBeNull();
    expect(none.why).not.toContain('c/new');
    expect(none.why).not.toContain('a/mid');
  });

  it('stays with its company where other companies are off, and says so while it waits (FR-13.20, FR-13.12)', () => {
    const waits = pickLane(facts({ out: ['pa'] }), request({ anyVendor: false }));
    expect(waits.lane).toBeNull();
    expect(waits.skipped.map((one) => one.lane)).toEqual(['a/cheap']);
    expect(waits.why).toMatch(/fallback_any_vendor = false keeps it with its own/);
    expect(waits.why).toMatch(/assign --fallback/);
    expect(pickLane(facts({ out: ['pa'] }), request())).toMatchObject({ lane: 'b/cheap' });
    // A lane named in fallback_lanes counts as allowed.
    expect(
      pickLane(facts({ out: ['pa'] }), request({ anyVendor: false, fallbacks: ['b/cheap'] })),
    ).toMatchObject({ lane: 'b/cheap' });
    // With no other company's lane ready, the waiting task says nothing of switching.
    expect(pickLane(facts({ out: ['pa', 'pb'] }), request({ anyVendor: false })).why).not.toMatch(
      /fallback_any_vendor/,
    );
  });

  it('never falls back to a strong lane by itself, only to one named (FR-13.21)', () => {
    const mid = pickLane(facts({ out: ['pa2'] }), request({ lane: 'a/mid' }));
    expect(mid.lane).toBeNull();
    expect(mid.skipped.map((one) => one.lane)).toEqual(['a/mid']);
    const named = pickLane(
      facts({ out: ['pa2'] }),
      request({ lane: 'a/mid', fallbacks: ['b/strong'] }),
    );
    expect(named.lane).toBe('b/strong');
  });

  it("skips a lane above its tool's cap, even the task's own; unconfirmed counts as strong (FR-08.27)", () => {
    const lanes = {
      ...LANES,
      tools: { a: { cap: 'cheap' as const }, c: { cap: 'mid' as const } },
    };
    const f = { ...facts(), lanes };
    const own = pickLane(f, request({ lane: 'a/mid' }));
    expect(own.lane).toBeNull();
    expect(own.why).toMatch(/a\/mid \(it is capped: a is set to cheap only and this lane is mid/);
    expect(pickLane(f, request({ lane: 'c/new' })).why).toMatch(
      /unconfirmed tier, which counts as strong/,
    );
    expect(pickLane(f, request()).lane).toBe('a/cheap');
  });

  it("skips a fallback outside the assigner's allowed_lanes, and doesn't refuse", () => {
    const picked = pickLane(
      facts({ out: ['pa'] }),
      request({
        fallbacks: ['b/cheap', 'a/mid'],
        assigner: [limit('allowed_lanes', ['a/*'])],
      }),
    );
    expect(picked).toMatchObject({ lane: 'a/mid' });
    if (picked.lane === null) throw new Error('none');
    expect(picked.why).toMatch(/fallback/);
  });

  it('never moves low work to a higher tier, even one in fallback_lanes', () => {
    const picked = pickLane(
      facts({ out: ['pa', 'pb'] }),
      request({ low: true, fallbacks: ['b/strong', 'a/mid', 'b/cheap'] }),
    );
    expect(picked.lane).toBeNull();
    if (picked.lane !== null) throw new Error('picked');
    expect(picked.skipped.map((one) => one.lane)).toEqual([
      'a/cheap',
      'b/strong',
      'a/mid',
      'b/cheap',
    ]);
    expect(picked.why).toMatch(/b\/strong \(low work never moves to a higher tier/);
  });

  it('runs low work only on a pool with spare quota (FR-13.09)', () => {
    const f = facts();
    (f.windows as Map<string, unknown>).set('pb', [{ pool: 'pb', name: 'w', used: 0.5 }]);
    (f.windows as Map<string, unknown>).set('pa', [{ pool: 'pa', name: 'w', used: 0.6 }]);
    expect(pickLane(f, request({ low: true })).lane).toBe('a/cheap');
    const low = pickLane(f, request({ low: true, lane: 'b/cheap', anyVendor: true }));
    expect(low.lane).toBe('a/cheap');
    expect(pickLane(f, request({ lane: 'b/cheap' })).lane).toBe('b/cheap');
  });

  it('waits (busy) when a probing pool’s one run is going and nothing else fits', () => {
    const picked = pickLane(
      facts({ probing: { pa: 'run-1' }, out: ['pb', 'pa2', 'pb2'] }),
      request(),
    );
    expect(picked).toMatchObject({ lane: null, busy: true });
  });
});

describe("a run's end asks the picker (FR-13.10, FR-08.19, P06 point 0.8)", () => {
  it('queues a task out of quota when another pool can take it, else it waits', async () => {
    const home = await fleetOfTwo();
    const goal = await addGoal(home, ['ship it']);
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'do it',
      '--done-when',
      'done',
    ]);
    await withLedgerAt(home, async (ledger) => {
      await ledger.setLaneStates([
        { lane: 'claude-code/haiku', installed: true },
        { lane: 'codex/luna', installed: true },
      ]);
      const run = { lane: 'claude-code/haiku' };
      // Another company's lane only where that isn't turned off (FR-13.20).
      const own = taskLanePicker({
        ledger,
        home,
        loader: new PartsLoader({ home }),
        effort: 'low',
        anyVendor: false,
      });
      expect(await own((await ledger.task(id))!, run, 'out-of-quota')).toBeUndefined();
      const picker = taskLanePicker({
        ledger,
        home,
        loader: new PartsLoader({ home }),
        effort: 'low',
        anyVendor: true,
      });
      const task = (await ledger.task(id))!;
      expect(await picker(task, run, 'out-of-quota')).toBe('codex/luna');
      const started = await ledger.startRun({
        task: id,
        lane: 'claude-code/haiku',
        kind: 'task',
        agent: 'person:ana',
        why: 'test',
        effort: 'low',
      });
      expect(
        await endTask(ledger, started, 'out-of-quota', {
          interruptionsInARow: 2,
          pickLane: picker,
        }),
      ).toBe('queued');
    });
    // Limited to its own tool's lanes, ana has no lane left: the task would wait.
    await ok(home, ['limit', 'set', 'ana', 'allowed_lanes', 'claude-code/*']);
    await withLedgerAt(home, async (ledger) => {
      const picker = taskLanePicker({
        ledger,
        home,
        loader: new PartsLoader({ home }),
        effort: 'low',
        anyVendor: true,
      });
      const task = (await ledger.task(id))!;
      expect(await picker(task, { lane: 'claude-code/haiku' }, 'out-of-quota')).toBeUndefined();
    });
  });
});

describe('status shows a probing pool (FR-13.04)', () => {
  it('lists the pool as probing', async () => {
    const home = await folder();
    await withLedgerAt(home, (ledger) =>
      ledger.setPool({ pool: 'p', event: QUOTA_EVENTS.probing, state: 'probing', lanes: [] }),
    );
    expect((await run(home, ['status', '--lanes'])).stdout).toMatch(/^p +probing +-$/m);
  });
});

async function fleetOfTwo(): Promise<string> {
  return goalFleet(['ana']);
}
