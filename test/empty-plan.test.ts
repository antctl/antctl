// An empty plan never stops the work: which models take over (pure), a project's companies going by
// who makes a model and who runs it, windows that belong to another plan, a tool that is logged out,
// and paid use.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModHost } from '../src/host/client.js';
import type { LaneStateRow, PoolStateRow } from '../src/ledger/ledger.js';
import { uselessList } from '../src/lanes/fallback.js';
import { parseLanes } from '../src/lanes/lanes-file.js';
import { loggedOutLanes, markLoggedOut, recheckLogins } from '../src/lanes/logged-out.js';
import { pickLane, type PickFacts, type PickRequest } from '../src/lanes/pick.js';
import type { HeldLimit } from '../src/limits/check.js';
import { companiesOf, outsiders } from '../src/limits/companies.js';
import { PartsLoader } from '../src/mods/loader.js';
import { ownWindows, repairWindows } from '../src/quota/own-windows.js';
import { paidCursor, paidPools, paidUseOf } from '../src/quota/paid.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { core, fleet, ok } from './goal-helpers.js';
import { folder } from './work-helpers.js';

const lane = (name: string, vendor: string, pool: string, tier: string, runBy?: string): string => {
  const [tool, model] = name.split('/');
  return `[lanes."${name}"]\ntool = "${tool}"\nmodel = "${model}"\nvendor = "${vendor}"\npool = "${pool}"\ntier = "${tier}"\n${runBy ? `run_by = "${runBy}"\n` : ''}\n`;
};

const LANES = parseLanes(
  [
    lane('claude-code/opus', 'anthropic', 'claude-plan', 'strong'),
    lane('claude-code/sonnet', 'anthropic', 'claude-plan', 'mid'),
    lane('claude-code/haiku', 'anthropic', 'claude-plan', 'cheap'),
    lane('antigravity/gemini-4-neon', 'google', 'gemini', 'strong'),
    lane('antigravity/gemini-4-hydrogen', 'google', 'gemini', 'cheap'),
    lane('antigravity/claude-opus-5-5', 'anthropic', 'others', 'strong', 'google'),
    lane('antigravity/claude-sonnet-5-5', 'anthropic', 'others', 'mid', 'google'),
    lane('codex/gpt-6-luna', 'openai', 'chatgpt', 'cheap'),
  ].join(''),
);

function facts(out: string[] = [], more: Partial<PickFacts> = {}): PickFacts {
  const states = new Map<string, LaneStateRow>();
  for (const name of Object.keys(LANES.lanes)) {
    states.set(name, {
      lane: name,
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
  for (const pool of out) {
    pools.set(pool, { pool, state: 'out', until: null, attempts: 0, at: '', probeRun: null });
  }
  return { lanes: LANES, states, pools, windows: new Map(), ...more };
}

const request = (over: Partial<PickRequest> = {}): PickRequest => ({
  lane: 'claude-code/opus',
  effort: 'low',
  low: false,
  fallbacks: [],
  assignee: [],
  assigner: [],
  project: [],
  abilities: [],
  abilityParts: new Map(),
  ...over,
});

const picked = (out: string[], over: Partial<PickRequest> = {}) =>
  pickLane(facts(out), request(over)).lane;

describe('a job whose plan is empty', () => {
  it('goes on with an equal model of its own level, of any company', () => {
    // The same model through another tool first.
    expect(picked(['claude-plan'])).toBe('antigravity/claude-opus-5-5');
    expect(picked(['claude-plan', 'others'])).toBe('antigravity/gemini-4-neon');
    expect(picked(['claude-plan'], { lane: 'claude-code/sonnet' })).toBe(
      'antigravity/claude-sonnet-5-5',
    );
    expect(picked(['claude-plan'], { lane: 'claude-code/haiku' })).toBe(
      'antigravity/gemini-4-hydrogen',
    );
    expect(picked(['claude-plan', 'gemini'], { lane: 'claude-code/haiku' })).toBe(
      'codex/gpt-6-luna',
    );
    // Never up or down by itself.
    expect(picked(['claude-plan', 'others'], { lane: 'claude-code/sonnet' })).toBeNull();
  });

  it('keeps to the models or the group named, and to its own plan with "none"', () => {
    const empty = ['claude-plan'];
    const named = { fallbacks: ['codex/gpt-6-luna'] };
    expect(picked(empty, named)).toBe('codex/gpt-6-luna');
    expect(picked([...empty, 'chatgpt'], named)).toBeNull();
    const none = pickLane(facts(empty), request({ none: true }));
    expect(none.lane).toBeNull();
    expect(none.why).toContain('its fallback is "none"');
    const similar = { pictures: ['codex/gpt-6-luna', 'claude-code/opus'] };
    expect(pickLane(facts(empty, { similar }), request({ group: 'pictures' })).lane).toBe(
      'codex/gpt-6-luna',
    );
    expect(pickLane(facts(empty), request({ group: 'pictures' })).why).toContain(
      'there\'s no group "pictures"',
    );
    // A group of a level written by you replaces the shipped one.
    const strong = { strong: ['antigravity/claude-opus-5-5'] };
    expect(pickLane(facts(empty, { similar: strong }), request()).lane).toBe(
      'antigravity/claude-opus-5-5',
    );
  });

  it('stays with its own company where other companies are off', () => {
    expect(picked(['claude-plan'], { anyVendor: false })).toBe('antigravity/claude-opus-5-5');
    const waits = pickLane(facts(['claude-plan', 'others']), request({ anyVendor: false }));
    expect(waits.lane).toBeNull();
    expect(waits.why).toContain('fallback_any_vendor = false keeps it with its own');
  });

  it('is looked at by the writer’s company when no other has room, and that is said', () => {
    const review = {
      task: 't',
      vendors: ['anthropic'],
      models: ['sonnet'],
      sameVendor: false,
    };
    const other = pickLane(facts(), request({ lane: 'antigravity/gemini-4-neon', review }));
    expect(other).toMatchObject({ lane: 'antigravity/gemini-4-neon' });
    expect(other).not.toHaveProperty('sameCompany');
    const own = pickLane(facts(['gemini']), request({ lane: 'antigravity/gemini-4-neon', review }));
    expect(own).toMatchObject({ lane: 'claude-code/opus', sameCompany: true });
    expect(own.why).toContain("the writer's company");
    // A company you named is never replaced.
    expect(
      picked(['gemini'], { lane: 'antigravity/gemini-4-neon', review, namedLane: true }),
    ).toBeNull();
  });
});

describe('a list of fallbacks that can’t help', () => {
  it('is one whose models are all on the plan of the agent’s own', () => {
    expect(uselessList(LANES, 'claude-code/opus', ['claude-code/sonnet'])).toContain(
      'all on the plan of its own model',
    );
    expect(uselessList(LANES, 'claude-code/opus', ['codex/gpt-6-luna'])).toBeUndefined();
    expect(uselessList(LANES, 'claude-code/opus', [])).toBeUndefined();
  });
});

describe('a project’s companies', () => {
  it('limit who makes a model and who runs it', () => {
    const claudeByGoogle = LANES.lanes['antigravity/claude-opus-5-5']!;
    expect(companiesOf(claudeByGoogle)).toEqual(['anthropic', 'google']);
    expect(outsiders(['anthropic'], claudeByGoogle)).toEqual(['google']);
    expect(outsiders(['anthropic', 'google'], claudeByGoogle)).toEqual([]);
    const only: HeldLimit = {
      key: 'allowed_vendors',
      value: ['anthropic'],
      on: 'project:shop',
      setter: { kind: 'you' } as never,
    };
    expect(picked(['claude-plan'], { project: [only] })).toBeNull();
    const own = pickLane(
      facts(),
      request({ lane: 'antigravity/claude-opus-5-5', project: [only], fallbacks: [] }),
    );
    expect(own.lane).toBe('claude-code/opus');
    expect(own.lane === null ? '' : own.skipped[0]?.why).toContain('is run by google');
  });
});

describe('a limit window of another plan', () => {
  const windows = [
    { name: 'five-hour', pool: 'claude-plan' },
    { name: 'gemini-day', pool: 'gemini' },
  ];

  it('is not counted on this one', () => {
    expect(ownWindows(LANES, 'gemini', windows as never).map((one) => one.name)).toEqual([
      'gemini-day',
    ]);
  });

  it('is taken out of lanes.toml where it was learned, and you are told once', async () => {
    const home = await fleet([]);
    const file = path.join(home, 'lanes.toml');
    writeFileSync(file, '');
    appendFileSync(
      file,
      [
        lane('antigravity/gemini-4-neon', 'google', 'gemini', 'strong'),
        lane('antigravity/claude-opus-5-5', 'anthropic', 'others', 'strong'),
        '[[pools.gemini.windows]]\nname = "five-hour"\nsource = "reported"\n\n[[pools.gemini.windows]]\nname = "gemini-day"\nsource = "reported"\n',
      ].join(''),
    );
    const ledger = await core(home);
    try {
      const report = [
        { name: 'five-hour', pool: 'others' },
        { name: 'gemini-day', pool: 'gemini' },
      ];
      expect(await repairWindows({ ledger, home }, 'antigravity', report)).toEqual([
        { pool: 'gemini', windows: ['five-hour'] },
      ]);
      expect(readFileSync(file, 'utf8')).not.toContain('five-hour');
      expect(readFileSync(file, 'utf8')).toContain('gemini-day');
      expect(await repairWindows({ ledger, home }, 'antigravity', report)).toEqual([]);
    } finally {
      await ledger.close();
    }
  });
});

describe('a tool that is logged out', () => {
  it('gets no work until a check sees the login again', async () => {
    const home = await folder();
    addFakeTool(home);
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    try {
      const loader = new PartsLoader({ home });
      const part = (await loader.effective('adapter')).get('fake')!.part!;
      await ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
      await markLoggedOut({ ledger, home }, 'fake/env', part);
      expect((await loggedOutLanes(ledger)).get('fake/env')).toContain('is logged out');
      expect((await ledger.laneStates()).get('fake/env')?.installed).toBe(false);
      const deps = {
        ledger,
        loader,
        host,
        env: process.env,
        baseEnvironment: DEFAULT_SETTINGS.runs.baseEnvironment,
      };
      // Not before its wait has passed.
      expect(await recheckLogins(deps)).toEqual([]);
      const back = await recheckLogins({ ...deps, clock: () => Date.now() + 6 * 60_000 });
      expect(back).toHaveLength(1);
      expect((await loggedOutLanes(ledger)).size).toBe(0);
      expect((await ledger.laneStates()).get('fake/env')?.installed).toBe(true);
    } finally {
      await host.stop();
      await ledger.close();
    }
  });
});

describe('paid use', () => {
  it('is off unless somebody allowed it, the nearest saying winning', async () => {
    const home = await fleet(['ana']);
    const ledger = await core(home);
    try {
      const deps = { ledger, home };
      const of = (everywhere: boolean) => paidUseOf(deps, { agent: 'person:ana', everywhere });
      expect(await of(DEFAULT_SETTINGS.runs.paidUse)).toBe(false);
      expect(await of(true)).toBe(true);
      await ok(home, ['person', 'set', 'ana', '--no-paid-use']);
      expect(await of(true)).toBe(false);
      // A plan that is empty only because it would go on for money is used by those allowed.
      const until = '2030-01-01T00:00:00.000Z';
      await ledger.setCursor(paidCursor('claude-plan'), until);
      const out = facts(['claude-plan']);
      out.pools.get('claude-plan')!.until = until;
      const paid = await paidPools(ledger, out.pools);
      expect([...paid]).toEqual(['claude-plan']);
      const withPaid = { ...out, paidPools: paid };
      expect(pickLane(withPaid, request({ paidUse: true })).lane).toBe('claude-code/opus');
      expect(pickLane(withPaid, request()).lane).toBe('antigravity/claude-opus-5-5');
    } finally {
      await ledger.close();
    }
  });
});
