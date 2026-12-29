// P56 (FR-17.40–FR-17.51): the Setup screen. Which models an agent uses and falls back to, with how
// much of each plan is used; a schedule in words; the list with its groups and what it is in other
// projects; and the facts read from a colony.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Context } from '../src/cli/context.js';
import { parseLanes } from '../src/lanes/lanes-file.js';
import type { LaneStateRow } from '../src/ledger/ledger.js';
import type { HeldLimit } from '../src/limits/check.js';
import type { PlanState } from '../src/quota/plan-words.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { modelLines, type FallbackFacts } from '../src/setup/fallbacks.js';
import { setupReader } from '../src/setup/read.js';
import { atText, scheduleWords, startWords } from '../src/setup/starts.js';
import { listLines } from '../src/ui/setup/draw.js';
import { itemLines } from '../src/ui/setup/pages.js';
import type { DrawnLine, SetupList, SetupRow } from '../src/ui/setup/types.js';
import { LANES, fleet, ok, withCore } from './goal-helpers.js';
import { projectFolder } from './work-helpers.js';

const text = (lines: DrawnLine[]): string[] =>
  lines.map((one) =>
    one.line
      .map((seg) => seg.t)
      .join('')
      .trimEnd(),
  );

const MORE = `${LANES}
[lanes."claude-code/sonnet"]
tool = "claude-code"
model = "sonnet"
vendor = "anthropic"
pool = "claude-plan"
tier = "mid"

[lanes."antigravity/flash"]
tool = "antigravity"
model = "flash"
vendor = "google"
pool = "gemini-plan"
tier = "cheap"
`;

describe('the models it uses (P56)', () => {
  const ready = (lane: string, extra: Partial<LaneStateRow> = {}): [string, LaneStateRow] => [
    lane,
    { lane, installed: true, pauses: [], ...extra } as unknown as LaneStateRow,
  ];
  const plan = (state: string): PlanState => ({ state, resets: '', bad: false, known: true });
  const facts = (extra: Partial<FallbackFacts> = {}): FallbackFacts => ({
    lanes: parseLanes(MORE),
    states: new Map([ready('claude-code/haiku'), ready('claude-code/sonnet'), ready('codex/luna')]),
    plans: new Map([
      ['claude-plan', plan('week 51%')],
      ['codex-plan', plan('week 7%')],
    ]),
    model: 'claude-code/haiku',
    anyVendor: true,
    limits: [],
    ...extra,
  });

  it('shows the fallbacks it names, in order, in one line, without those on its own plan', () => {
    const named = ['claude-code/sonnet', 'antigravity/flash', 'codex/luna'];
    const lines = modelLines(facts({ said: { lanes: named } }));
    expect(lines.map((one) => one.label)).toEqual(['Uses', 'If empty']);
    expect(lines[1]!.value).toMatch(/flash.*, then .*luna/i);
    expect(lines[1]!.value).not.toMatch(/sonnet/i);
    expect(lines[1]!.bad).toBeUndefined();
    expect(modelLines(facts({ said: { lanes: ['claude-code/sonnet'] } }))[1]!.value).toBe(
      'it waits (the models named for it are all on its own plan)',
    );
  });

  it('shows the ones antctl takes by itself when it names none, never "it waits"', () => {
    const [, line] = modelLines(facts());
    expect(line).toMatchObject({ label: 'If empty' });
    expect(line!.value).toMatch(/luna/i);
    expect(line!.value).not.toContain('it waits');
    // Setup gives a label 10 columns and a space; a longer one would push its value aside.
    expect(line!.label.length).toBeLessThanOrEqual(10);
  });

  it('says it waits only when no other model is left, or when none was asked for', () => {
    const off = (lane: string) => ready(lane, { installed: false });
    const states = new Map([
      ready('claude-code/haiku'),
      off('codex/luna'),
      off('antigravity/flash'),
    ]);
    const alone = modelLines(facts({ states }));
    expect(alone[1]!.value).toBe('it waits (no equal model on another plan)');
    expect(modelLines(facts({ said: { none: true } }))[1]!.value).toBe(
      'it waits (fallback is "none")',
    );
  });

  it('names the limit when that is why nothing can take over, and never offers what a limit forbids', () => {
    const held = (key: string, value: string[], on: string) => [
      { key, value, on, setter: 'you' } as unknown as HeldLimit,
    ];
    const says = (limits: HeldLimit[]): string => modelLines(facts({ limits }))[1]!.value;
    expect(says(held('allowed_lanes', ['claude-code/haiku'], 'person:ana'))).toMatch(
      /^it waits \(its limit allowed_lanes leaves out .*luna.*\)$/i,
    );
    expect(says(held('allowed_vendors', ['anthropic'], 'project:shop'))).toMatch(
      /^it waits \(its project's limit allowed_vendors leaves out .*luna.*\)$/i,
    );
    const some = says(held('allowed_vendors', ['anthropic', 'openai'], 'project:shop'));
    expect(some).toMatch(/luna/i);
    expect(some).not.toMatch(/it waits|flash/i);
  });

  it("marks a model that isn't there", () => {
    const line = modelLines(facts({ said: { lanes: ['codex/gone'] } }))[1]!;
    expect(line).toMatchObject({ bad: true });
    expect(line.value).not.toContain('it waits (no equal');
  });
});

describe('when it starts, in words (P56)', () => {
  it('says a schedule short and in full', () => {
    expect(scheduleWords('* * * * *').short).toBe('every minute');
    expect(scheduleWords('0 7 * * *')).toEqual({
      short: 'daily 07:00',
      long: 'every day at 07:00',
    });
    expect(scheduleWords('0 7 * * 1-5').long).toBe('Monday to Friday at 07:00');
    expect(scheduleWords('*/15 * * * *').short).toBe('every 15 min');
    expect(scheduleWords('no').short).toBe('on a schedule');
    expect(startWords({ events: ['repo.commit'], messages: true }).long).toBe(
      'when a commit is made, or when someone asks it',
    );
    expect(startWords({}).short).toBe('never');
  });

  it('says a time as a day near now', () => {
    const now = new Date(2026, 11, 23, 12);
    const at = (day: number): string => atText(new Date(2026, 11, day, 7).toISOString(), now);
    expect(at(23)).toBe('today at 07:00');
    expect(at(24)).toMatch(/^tomorrow, .* at 07:00$/);
    expect(at(22)).toBe('yesterday at 07:00');
  });
});

describe('the list (P56)', () => {
  const row = (kind: 'agent' | 'flow' | 'job', name: string): SetupRow => ({
    id: `${kind}:${name}`,
    name,
    note: 'note',
    wrong: false,
  });
  const list: SetupList = {
    project: 'web',
    byItself: [row('job', 'nightly')],
    agents: [row('agent', 'ana')],
    flows: [row('flow', 'ship')],
    jobs: [row('job', 'check')],
    others: [row('agent', 'zed'), row('agent', 'yan'), row('job', 'far')],
  };

  it('ends the agents and the jobs with their own of other projects', () => {
    const lines = text(listLines(list, 'agent:ana', new Set(), 38));
    const at = (part: string): number => lines.findIndex((one) => one.includes(part));
    expect(at('2 more in other projects')).toBe(at('ana') + 1);
    expect(at('1 more in other projects')).toBe(at('check') + 1);
    expect(at('Runs by itself (1)')).toBe(0);
    expect(lines.join('\n')).not.toContain('zed');
    expect(text(listLines(list, '', new Set(['others:agent']), 38)).join('\n')).toContain('zed');
  });
});

describe("a colony's setup (P56)", () => {
  it('lists what works here, and shows an agent, a flow and a scheduled flow', async () => {
    const home = await fleet(['ana']);
    appendFileSync(path.join(home, 'lanes.toml'), MORE.slice(LANES.length));
    const web = projectFolder(home, 'web');
    await ok(home, ['project', 'add', 'web', web]);
    await ok(home, ['project', 'add', 'api', projectFolder(home, 'api')]);
    await ok(home, ['create', 'person', 'zed', '--lane', 'codex/luna', '--project', 'api']);
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    const step = '\n[[step]]\nid = "look"\nwho = "ana"\ndoes = "Look."\n';
    writeFileSync(path.join(home, 'flows', 'ship.toml'), `# Ships it.${step}`);
    writeFileSync(
      path.join(home, 'flows', 'tick.toml'),
      `# Looks each day.\nwhen = { schedule = "0 7 * * *", project = "web" }\n${step}`,
    );
    await withCore(home, async (ledger) => {
      const ctx = {
        home: { dir: home },
        safe: false,
        settings: () => Promise.resolve(DEFAULT_SETTINGS),
        io: { env: {} },
      } as unknown as Context;
      const setup = setupReader(ctx, ledger, web);
      const list = await setup.list();
      expect(list.project).toBe('web');
      expect(list.agents.map((one) => one.name)).toContain('ana');
      expect(list.others.map((one) => one.id)).toEqual(['agent:zed']);
      expect(list.flows.map((one) => one.name)).toEqual(['ship']);
      expect(list.byItself).toMatchObject([{ id: 'flow:tick', note: 'daily 07:00', wrong: false }]);

      const page = async (id: string): Promise<string> =>
        text(itemLines((await setup.item(id))!, undefined, new Set(), 80)).join('\n');
      expect(await page('agent:ana')).toMatch(/Uses\s+Claude Haiku/);
      expect(await page('flow:ship')).toContain('started by hand');
      const tick = await page('flow:tick');
      expect(tick).toContain('starts every day at 07:00');
      expect(tick).toMatch(/Works in\s+web/);
      expect(await setup.item('agent:nobody')).toBeUndefined();
    });
  });

  it("puts a flow whose model or agent doesn't exist first, marked, and says why (FR-17.46)", async () => {
    const home = await fleet(['ana']);
    const web = projectFolder(home, 'web');
    mkdirSync(path.join(home, 'flows'), { recursive: true });
    const flow = (name: string, who: string, top = ''): void =>
      writeFileSync(
        path.join(home, 'flows', `${name}.toml`),
        `${top}[[step]]\nid = "look"\nwho = "${who}"\ndoes = "Look."\n`,
      );
    flow('a-good-one', 'ana');
    const daily = (hour: number): string =>
      `when = { schedule = "0 ${hour} * * *", project = "web" }\n`;
    await ok(home, ['project', 'add', 'web', web]);
    flow('early', 'ana', daily(1));
    flow('gone', 'claude-code/claude-haiku-3', daily(2));
    flow('soon', 'ana', daily(3));
    appendFileSync(
      path.join(home, 'flows', 'soon.toml'),
      'timeout = { after = "soon", then = "end" }\n',
    );
    flow('b-watched', 'ana', 'watchers = ["nobody"]\n');
    flow('x-model', 'claude-code/claude-haiku-3');
    flow('y-agent', 'nobody');
    await withCore(home, async (ledger) => {
      const ctx = {
        home: { dir: home },
        safe: false,
        settings: () => Promise.resolve(DEFAULT_SETTINGS),
        io: { env: {} },
      } as unknown as Context;
      const setup = setupReader(ctx, ledger, web);
      expect((await setup.list()).flows.map((one) => [one.name, one.wrong])).toEqual([
        ['x-model', true],
        ['y-agent', true],
        ['a-good-one', false],
        ['b-watched', false],
      ]);
      // One that can't run stands first among those that start by themselves too; one with a time
      // limit that can't be read runs, and says how long it waits.
      const byItself = (await setup.list()).byItself.map((one) => [one.name, one.wrong]);
      expect(byItself[0]).toEqual(['gone', true]);
      expect(byItself.slice(1).sort()).toEqual([
        ['early', false],
        ['soon', false],
      ]);
      const page = async (id: string): Promise<string> =>
        text(itemLines((await setup.item(id))!, undefined, new Set(), 120)).join('\n');
      expect(await page('flow:soon')).toContain(
        '! It waits 24 hours at step look: timeout.after = "soon" is no time.',
      );
      expect(await page('flow:soon')).not.toContain("can't run");
      expect(await page('flow:soon')).toMatch(/Next /);
      expect(await page('flow:x-model')).toContain(
        "! It can't run: the model claude-code/claude-haiku-3 doesn't exist (step look, line 3).",
      );
      expect(await page('flow:x-model')).toContain('"fix the flow x-model"');
      expect(await page('flow:y-agent')).toContain("there's no agent or job named nobody");
      expect(await page('flow:b-watched')).not.toContain("can't run");
    });
  });
});
