// The pure parts of the ready setups: picking a model per slot, checking a setup, and filling it in
// with new names for its parts (FR-16.20 to FR-16.24).
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SetupTable } from '../src/example/manifest.js';
import type { PickFacts } from '../src/lanes/pick.js';
import { checkSetup } from '../src/setups/check.js';
import { fillSetup, partNames } from '../src/setups/fill.js';
import { pickModels } from '../src/setups/pick.js';
import { readSetups, type Setup } from '../src/setups/read.js';
import { REPO_DIR } from './helpers.js';

interface TestLane {
  vendor?: string;
  tier?: string;
  weight?: number;
  tool?: string;
  pool?: string;
  state?: string;
}

/** Facts with the lanes in this order, each ready, cheap and of vendor `v1` unless said. */
function facts(
  lanes: Record<string, TestLane>,
  options: { pools?: Record<string, string>; caps?: Record<string, string> } = {},
): PickFacts {
  const entries = Object.entries(lanes);
  return {
    lanes: {
      lanes: Object.fromEntries(
        entries.map(([name, lane]) => [
          name,
          {
            tool: lane.tool ?? 't',
            model: name,
            vendor: lane.vendor ?? 'v1',
            pool: lane.pool ?? 'p',
            tier: lane.tier ?? 'cheap',
            weight: lane.weight ?? 1,
          },
        ]),
      ),
      pools: {},
      tools: Object.fromEntries(
        Object.entries(options.caps ?? {}).map(([tool, cap]) => [tool, { cap }]),
      ),
    },
    states: new Map(entries.map(([name, lane]) => [name, { state: lane.state ?? 'ready' }])),
    pools: new Map(Object.entries(options.pools ?? {}).map(([pool, state]) => [pool, { state }])),
    windows: new Map(),
  } as unknown as PickFacts;
}

type Slots = SetupTable['models'];
const slot = (tier: 'cheap' | 'mid' | 'strong' = 'cheap', other?: string): Slots[string] => ({
  tier,
  for: 'does it',
  ...(other === undefined ? {} : { other_vendor_than: other }),
});

describe('pickModels', () => {
  it('skips capped, not ready, out of quota and unconfirmed lanes', () => {
    const found = facts(
      {
        capped: { tool: 'c', tier: 'mid' },
        paused: { state: 'paused', tier: 'mid' },
        spent: { pool: 'empty', tier: 'mid' },
        probing: { pool: 'asking', tier: 'mid' },
        unsure: { tier: 'unconfirmed' },
        fine: { tier: 'mid' },
      },
      { pools: { empty: 'out', asking: 'probing' }, caps: { c: 'cheap' } },
    );
    expect(pickModels(found, { a: slot('mid') }, {}).models).toEqual({ a: 'fine' });
    // Named by hand, each is still refused, with why.
    for (const [name, why] of [
      ['capped', 'it is capped'],
      ['paused', 'it is paused'],
      ['spent', 'out of quota'],
      ['probing', 'still being checked'],
      ['unsure', 'unconfirmed'],
    ] as const) {
      const picked = pickModels(found, { a: slot('mid') }, { a: name });
      expect(picked.models, name).toEqual({});
      expect(picked.missing[0]!.what).toContain(why);
    }
  });

  it('names the cap when it is what leaves a slot empty, and how to lift it', () => {
    const lanes = { small: { tool: 'c' }, middle: { tool: 'c', tier: 'mid' } };
    const none = pickModels(facts(lanes, { caps: { c: 'cheap' } }), { w: slot('mid') }, {});
    expect(none.missing[0]!.what).toBe(
      'no mid model is ready for the w (does it): your cap leaves them out (c is set to cheap only)',
    );
    expect(none.missing[0]!.fix).toBe(
      'lift the cap: `antctl lane cap c all`, or name a model it allows: --model w=<model>, e.g. small',
    );
    // Capped on two tools: one command lifts both.
    const both = pickModels(
      facts({ ...lanes, other: { tool: 'd', tier: 'mid' } }, { caps: { c: 'cheap', d: 'cheap' } }),
      { w: slot('mid') },
      {},
    );
    expect(both.missing[0]!.fix).toContain('`antctl lane cap all all`');
    // Lifting the cap wouldn't help: the lane is paused, its plan is used up, or it is of the
    // writer's own vendor.
    const caps = { c: 'cheap' };
    for (const [why, found] of [
      ['paused', facts({ m: { tool: 'c', tier: 'mid', state: 'paused' } }, { caps })],
      ['out', facts({ m: { tool: 'c', tier: 'mid' } }, { caps, pools: { p: 'out' } })],
      ['unsure', facts({ m: { tool: 'c', tier: 'unconfirmed' } }, { caps })],
    ] as const) {
      expect(pickModels(found, { w: slot('mid') }, {}).missing[0]!.what, why).not.toContain('cap');
    }
    const same = pickModels(facts(lanes, { caps }), { w: slot(), r: slot('cheap', 'w') }, {});
    expect(same.models).toEqual({ w: 'small' });
    expect(same.missing[0]!.what).not.toContain('cap');
    // No cap in the way: it says what it said.
    const off = pickModels(facts({ small: {} }), { w: slot('mid') }, {});
    expect(off.missing[0]!.what).toBe('no mid model is ready for the w (does it)');
    expect(off.missing[0]!.fix).toContain('antctl doctor');
  });

  it('orders by tier, then weight, then the file, and never gives strong unasked', () => {
    const slots = { a: slot('cheap') };
    const pick = (lanes: Record<string, TestLane>): string | undefined =>
      pickModels(facts(lanes), slots, {}).models['a'];
    expect(pick({ mid: { tier: 'mid', weight: 0 }, cheap: { weight: 5 } })).toBe('cheap');
    expect(pick({ heavy: { weight: 2 }, light: { weight: 1 } })).toBe('light');
    expect(pick({ first: {}, second: {} })).toBe('first');
    expect(pick({ strong: { tier: 'strong' } })).toBeUndefined();
    expect(pick({ mid: { tier: 'mid' } })).toBe('mid');
  });

  it('never fills a slot compared by vendor with an unknown vendor', () => {
    const lanes = facts({ u: { vendor: 'unknown' }, a: { vendor: 'v1' }, b: { vendor: 'v2' } });
    const slots = { w: slot(), r: slot('cheap', 'w') };
    expect(pickModels(lanes, slots, {}).models).toEqual({ w: 'a', r: 'b' });
    expect(pickModels(lanes, { only: slot() }, {}).models).toEqual({ only: 'u' });
    const named = pickModels(lanes, slots, { w: 'u' });
    expect(named.models['w']).toBeUndefined();
    expect(named.missing[0]!.what).toContain('its vendor is unknown');
  });

  it('tries another model for an earlier slot when a later one finds none', () => {
    const lanes = facts({
      a: { vendor: 'v1', tier: 'mid' },
      b: { vendor: 'v2', tier: 'mid' },
      // Cheap comes first, but it is of the writer's vendor, so the reviewer gets the next one up.
      c: { vendor: 'v1' },
    });
    const picked = pickModels(lanes, { w: slot('mid'), r: slot('cheap', 'w') }, {});
    expect(picked.missing).toEqual([]);
    expect(picked.models).toEqual({ w: 'a', r: 'b' });
    // `strong` can only be v1, so the writer before it moves to v2.
    const other = facts({ a: { vendor: 'v1', tier: 'mid' }, b: { vendor: 'v2', tier: 'mid' } });
    const strong = facts({
      a: { vendor: 'v1', tier: 'mid' },
      b: { vendor: 'v2', tier: 'mid' },
      s: { vendor: 'v1', tier: 'strong' },
    });
    const slots = { w: slot('mid'), r: slot('strong', 'w') };
    expect(pickModels(strong, slots, {}).models).toEqual({ w: 'b', r: 's' });
    expect(pickModels(other, slots, {}).models).toEqual({ w: 'a' });
  });
});

const table = (over: Partial<SetupTable> = {}): SetupTable => ({
  fits: 'fits',
  needs: {},
  start: 'run it',
  models: {},
  blanks: {},
  ...over,
});

const PERSON = `
[[person]]
name = "ana"
lane = {{model:a}}
`;
const ONE = { a: slot() };

describe('checkSetup', () => {
  it('says nothing about each of the five shipped setups', async () => {
    const setups = await readSetups(path.join(REPO_DIR, 'dist', 'examples', 'setups'));
    expect(setups.map((one) => one.name).sort()).toEqual([
      'nightly-check',
      'parallel-agents',
      'plan-build-review',
      'reviewer',
      'second-opinion',
    ]);
    for (const one of setups) {
      expect(checkSetup(one.fullName, one.setup, one.source), one.name).toEqual([]);
    }
  });

  it('accepts the small setup the cases below are made from', () => {
    expect(checkSetup('s', table({ models: ONE }), PERSON)).toEqual([]);
  });

  const cases: [string, Partial<SetupTable>, string, string][] = [
    [
      'a model named directly',
      {},
      '[[person]]\nname = "ana"\nlane = "codex/luna"\n',
      'names the model codex/luna',
    ],
    [
      'an unused slot',
      { models: { a: slot(), b: slot() } },
      PERSON,
      '[setup.models.b]: nothing uses',
    ],
    [
      'an unused blank',
      { models: ONE, blanks: { q: { ask: 'q?' } } },
      PERSON,
      '[setup.blanks.q]: nothing uses',
    ],
    ['an undeclared slot', {}, PERSON, "{{model:a}} isn't declared"],
    [
      'an undeclared blank',
      { models: ONE },
      `${PERSON}text = {{blank:q}}\n`,
      "{{blank:q}} isn't declared",
    ],
    [
      'an unknown placeholder',
      { models: ONE },
      `${PERSON}text = {{other}}\n`,
      'unknown placeholder {{other}}',
    ],
    [
      'a placeholder inside quotes',
      { models: ONE },
      '[[person]]\nname = "ana"\nlane = "{{model:a}}"\n',
      'must stand where a whole value goes',
    ],
    [
      '[settings]',
      { models: ONE },
      `${PERSON}\n[settings.runs]\ntools = "read"\n`,
      "doesn't change your settings",
    ],
    ['a setup that makes nothing', {}, 'name = "empty"\n', 'it makes nothing'],
    [
      'other_vendor_than naming no earlier slot',
      { needs: { vendors: 2 }, models: { a: slot('cheap', 'b'), b: slot() } },
      `${PERSON}\n[[person]]\nname = "bo"\nlane = {{model:b}}\n`,
      'other_vendor_than = "b" isn\'t an earlier slot',
    ],
  ];
  it.each(cases)('reports %s', (_, over, source, says) => {
    expect(checkSetup('s', table(over), source).join('\n')).toContain(says);
  });
});

const TEAM = `
[[person]]
name = "ana"
lane = {{model:a}}
limits = { can_assign = ["person:bo"] }

[[person]]
name = "bo"
lane = {{model:a}}

[[process]]
name = "tick"
report_to = "ana"
as = "bo"
schedule = "0 3 * * *"

[[flow]]
name = "ship"

[[flow.step]]
id = "build"
who = "ana"
does = "builds"

[[flow.step]]
id = "look"
who = { pick = ["person:ana", "bo"] }
does = "looks"
`;

const team: Setup = {
  name: 'team',
  fullName: 'setups/team',
  version: '1.0.0',
  description: 'a team',
  folder: '.',
  setup: table({
    start: 'go {{name:ana}} {{name:bo}} {{name:tick}} {{name:ship}}',
    models: ONE,
  }),
  source: TEAM,
};

describe('fillSetup and partNames', () => {
  const names = { ana: 'eve', bo: 'max', ship: 'sail' };

  it('renames a part everywhere it is mentioned, and in the start line', () => {
    const { fleet, start } = fillSetup(team, { models: { a: 'x/y' }, blanks: {}, names });
    expect(start).toBe('go eve max tick sail');
    expect(fleet.persons.map((one) => one.value.name)).toEqual(['eve', 'max']);
    expect(fleet.persons[0]!.value.limits).toEqual({ can_assign: ['person:max'] });
    expect(fleet.processes[0]!.value).toMatchObject({ name: 'tick', reportTo: 'eve', as: 'max' });
    const flow = fleet.flows[0]!;
    expect(flow.table['name']).toBe('sail');
    const who = (flow.table['step'] as Record<string, unknown>[]).map((one) => one['who']);
    expect(who).toEqual(['eve', { pick: ['person:eve', 'max'] }]);
    expect(partNames(team, names)).toEqual({
      persons: ['eve', 'max'],
      processes: ['tick'],
      flows: ['sail'],
    });
  });

  it('refuses two parts that would end up with one name', () => {
    const clashes: Record<string, string>[] = [{ ana: 'bo' }, { tick: 'ana' }];
    for (const clash of clashes) {
      expect(() => partNames(team, clash)).toThrow(/would be named/);
      expect(() => fillSetup(team, { models: { a: 'x/y' }, blanks: {}, names: clash })).toThrow(
        /would be named/,
      );
    }
  });
});
