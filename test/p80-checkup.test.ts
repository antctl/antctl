// The setup check-up (P80): each rule and when it stays silent, how a yes edits a file and is
// taken back, how a no holds, where the line shows, and that asking the tools adds no lane.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectTool } from '../src/adapters/detect.js';
import { ModHost } from '../src/host/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import { runProgram } from '../src/proc/run.js';
import { takeBack } from '../src/checkup/apply.js';
import { CheckupWatch } from '../src/checkup/daily.js';
import { setKey } from '../src/checkup/edit.js';
import {
  familyOf,
  findSuggestions,
  measured,
  type AgentFacts,
  type Facts,
  type FlowFacts,
  type Suggestion,
} from '../src/checkup/find.js';
import { checkupAtEnd } from '../src/checkup/session.js';
import { readState, visible, writeState, type Answered } from '../src/checkup/kept.js';
import { takeReports } from '../src/checkup/run.js';
import { resolveCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import type { LanesFile, Tier } from '../src/lanes/lanes-file.js';
import { openLedger, type FlowEntryRow, type Ledger, type StepJob } from '../src/ledger/ledger.js';
import { loadSettings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { ok, withCore, liveRun } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { answerReport, endEntry, openEntry, startFlow } from './p26-helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2030-06-01T00:00:00Z');

const lane = (model: string, tier: Tier, pool = 'p1', tool = 'acme') => ({
  tool,
  model,
  vendor: 'acme',
  pool,
  tier,
  efforts: [],
  weight: 1,
  strengths: [],
});

function lanesOf(...list: ReturnType<typeof lane>[]): LanesFile {
  return {
    lanes: Object.fromEntries(list.map((one) => [`${one.tool}/${one.model}`, one])),
    pools: {},
  };
}

const person = (
  name: string,
  table: Record<string, unknown>,
  more: Partial<AgentFacts> = {},
): AgentFacts => ({
  name,
  kind: 'person',
  file: `persons/${name}/person.toml`,
  table,
  projectSaid: [],
  quiet: false,
  lastStart: new Date(NOW - DAY).toISOString(),
  createdAt: NOW - 100 * DAY,
  ...more,
});

const tool = (...models: string[]) => ({
  label: 'Acme',
  models: models.map((model) => ({
    model,
    vendor: 'acme',
    tier: 'mid' as const,
    strengths: [],
    pool: 'p1',
  })),
  pools: [],
});

function facts(more: Partial<Facts>): Facts {
  const lanes = more.lanes ?? lanesOf();
  return {
    now: NOW,
    known: {},
    offered: {},
    tools: {},
    pausedTools: new Set(),
    similar: {},
    anyVendor: true,
    agents: [],
    flows: [],
    jobs: [],
    numbers: { jobs: 8, unusedDays: 60, strongPass: 0.8 },
    eligible: (name) => name in lanes.lanes,
    ...more,
    lanes,
  };
}

const titles = (list: readonly Suggestion[]): string[] => list.map((one) => one.title);

describe('a model’s family and version', () => {
  it('come from its id alone', () => {
    expect(familyOf('claude-sonnet-5-5')).toEqual({ family: 'claude-sonnet', version: [5, 5] });
    expect(familyOf('gpt-6-luna')).toEqual({ family: 'gpt-luna', version: [6] });
    expect(familyOf('gpt-5-2025-08-07')).toEqual({ family: 'gpt', version: [5] });
    expect(familyOf('claude-haiku-4-5-20251001')).toEqual({
      family: 'claude-haiku',
      version: [4, 5],
    });
    expect(familyOf('opencode/big-pickle-2').family).toBe('opencode/big-pickle');
    expect(familyOf('opus')).toEqual({ family: 'opus', version: [] });
  });
});

describe('the rules for models', () => {
  const lanes = lanesOf(
    lane('sonnet-5', 'mid'),
    lane('sonnet-5-5', 'mid'),
    lane('sonnet-6', 'strong'),
    lane('opus', 'strong'),
  );

  it('suggests a newer one of the same family and level, once per file', () => {
    const found = findSuggestions(
      facts({
        lanes,
        agents: [
          person('a', { default_lane: 'acme/sonnet-5', fallback_lanes: ['acme/sonnet-5'] }),
          person('b', { default_lane: 'acme/opus' }),
          person('c', { default_lane: 'acme/sonnet-5-5' }),
        ],
      }),
    );
    expect(titles(found)).toEqual(['a: use acme/sonnet-5-5 in place of acme/sonnet-5?']);
    expect(found[0]!.edits).toEqual([
      { file: 'persons/a/person.toml', path: ['default_lane'], value: 'acme/sonnet-5-5' },
      { file: 'persons/a/person.toml', path: ['fallback_lanes'], value: ['acme/sonnet-5-5'] },
    ]);
  });

  it('suggests one for a model that is gone, not when the list is short', () => {
    const agents = [person('a', { default_lane: 'acme/sonnet-5-5' })];
    const gone = {
      lanes,
      agents,
      offered: { acme: ['sonnet-5-5', 'sonnet-5'] },
      tools: { acme: tool('sonnet-5') },
    };
    expect(findSuggestions(facts(gone)).filter((one) => one.kind === 'gone')[0]!.title).toBe(
      'a: use acme/sonnet-5 in place of acme/sonnet-5-5?',
    );
    const short = { acme: { ...tool('sonnet-5'), partial: 'no list' } };
    expect(findSuggestions(facts({ ...gone, tools: short }))).toEqual([]);
    // Never seen offered: nothing says it is gone.
    expect(findSuggestions(facts({ ...gone, offered: {} }))).toEqual([]);
  });

  it('says which offered models you do not have, not for a tool you paused', () => {
    const tools = { acme: tool('sonnet-5', 'sonnet-7') };
    const found = findSuggestions(facts({ lanes, tools }));
    expect(titles(found)).toEqual(['add the model Acme offers: sonnet-7?']);
    expect(findSuggestions(facts({ lanes, tools, pausedTools: new Set(['acme']) }))).toEqual([]);
  });

  it('suggests for a group you wrote, not for one you left alone', () => {
    expect(findSuggestions(facts({ lanes }))).toEqual([]);
    const written = findSuggestions(facts({ lanes, similar: { mid: ['acme/sonnet-5'] } }));
    expect(titles(written)).toEqual(['group mid: add acme/sonnet-5-5?']);
    const own = findSuggestions(facts({ lanes, similar: { pictures: ['acme/sonnet-5'] } }));
    expect(titles(own)).toEqual(['group pictures: add acme/sonnet-5-5?']);
    // A `*` holds the newest; the older one it fits is left out on purpose.
    const star = findSuggestions(facts({ lanes, similar: { mid: ['acme/sonnet-*'] } }));
    expect(titles(star)).toEqual([]);
    const other = { mid: [], review: ['acme/sonnet-*'] };
    expect(titles(findSuggestions(facts({ lanes, similar: other })))).toEqual([]);
  });

  it('drops fallbacks on the same plan only when another plan would take over', () => {
    const two = lanesOf(lane('x', 'mid'), lane('y', 'mid'), lane('z', 'mid', 'p2'));
    const table = { default_lane: 'acme/x', fallback_lanes: ['acme/y'], fallback: [] };
    const found = findSuggestions(facts({ lanes: two, agents: [person('a', table)] }));
    expect(titles(found)).toEqual([
      'a: drop its fallbacks, so acme/z takes over when its plan is empty?',
    ]);
    expect(found[0]!.edits).toEqual([
      { file: 'persons/a/person.toml', path: ['fallback_lanes'], value: [] },
    ]);
    const silent = (more: Partial<Facts>, own: Record<string, unknown> = table) =>
      findSuggestions(facts({ lanes: two, agents: [person('a', own)], ...more }));
    expect(silent({ everywhere: { none: true } })).toEqual([]);
    expect(silent({ lanes: lanesOf(lane('x', 'mid'), lane('y', 'mid')) })).toEqual([]);
    expect(silent({}, { default_lane: 'acme/x', fallback: 'none' })).toEqual([]);
    expect(silent({}, { default_lane: 'acme/x', fallback_lanes: ['acme/z'] })).toEqual([]);
  });

  it('notes what was not started for 60 days, with no change to say yes to', () => {
    const old = new Date(NOW - 74 * DAY).toISOString();
    const found = findSuggestions(
      facts({
        lanes,
        agents: [
          person('idle', { default_lane: 'acme/sonnet-5' }, { lastStart: old }),
          person('held', { default_lane: 'acme/opus' }, { lastStart: old, quiet: true }),
          person('young', { default_lane: 'acme/opus' }, { createdAt: NOW - DAY }),
        ],
      }),
    );
    expect(titles(found)).toEqual(['idle: not run for 74 days']);
    expect(found[0]!.edits).toBeUndefined();
    expect(found[0]!.why).toContain('antctl retire person idle');
  });
});

const flow = (steps: Record<string, unknown>[]): FlowFacts => ({
  name: 'f',
  file: 'flows/f.toml',
  steps: steps.map((raw, index) => ({ id: String(raw['id']), index, raw })),
  quiet: false,
  lastStart: new Date(NOW - DAY).toISOString(),
  changedAt: NOW,
});

let entry = 0;
const job = (laneName: string, more: Partial<StepJob> = {}): StepJob => ({
  entry: `e${++entry}`,
  run: `r${entry}`,
  flow: 'f',
  step: 'build',
  fromEntry: '',
  answer: 'pass',
  source: 'report',
  at: new Date(NOW).toISOString(),
  rating: null,
  runs: [{ lane: laneName, failedReport: false, checked: null }],
  ...more,
});

const many = (n: number, make: () => StepJob): StepJob[] => Array.from({ length: n }, make);

describe('what is measured', () => {
  const steps = flow([
    { id: 'build', who: 'acme/big', answers: ['pass', 'fail', 'done'] },
    { id: 'test', cmd: 'npm test' },
  ]);
  const build = steps.steps[0]!;

  it('counts only jobs with a result', () => {
    const judged = job('acme/a', { answer: 'done' });
    const jobs = [
      judged,
      job('acme/a', {
        step: 'test',
        run: judged.run,
        fromEntry: judged.entry,
        answer: 'fail',
        source: 'exit',
      }),
      // An unchecked "done", and a job you stopped.
      job('acme/a', { answer: 'done' }),
      job('acme/a', { answer: 'stopped', source: 'move' }),
      job('acme/a', { rating: 'good', answer: 'done' }),
      // Failed on b, then passed on a.
      job('acme/a', {
        runs: [
          { lane: 'acme/b', failedReport: true, checked: null },
          { lane: 'acme/a', failedReport: false, checked: null },
        ],
      }),
    ];
    expect(Object.fromEntries(measured(steps, build, jobs))).toEqual({
      'acme/a': { n: 3, passed: 2 },
      'acme/b': { n: 1, passed: 0 },
    });
  });

  const lanes = lanesOf(lane('big', 'strong'), lane('small', 'cheap'));
  const run = (jobs: StepJob[]) => findSuggestions(facts({ lanes, flows: [steps], jobs }));

  it('suggests the cheaper model that passed as often, from 8 jobs on each', () => {
    const jobs = [...many(8, () => job('acme/big')), ...many(8, () => job('acme/small'))];
    const found = run(jobs);
    expect(found[0]!.why).toBe(
      'passed 8 of 8 on acme/big, 8 of 8 on the cheaper acme/small (last 60 days)',
    );
    // The step names a model, so `who` is what changes.
    expect(found[0]!.edits![0]!.path).toEqual(['step', 0, 'who']);
    expect(run(jobs.slice(1))).toEqual([]);
  });

  it('suggests another model for a step that fails half the time, only a good one', () => {
    const jobs = [
      ...many(4, () => job('acme/big')),
      ...many(4, () => job('acme/big', { answer: 'fail' })),
      ...many(8, () => job('acme/small')),
    ];
    expect(run(jobs)[0]!.kind).toBe('fails');
    const bad = [...jobs.slice(0, 8), ...many(8, () => job('acme/small', { answer: 'fail' }))];
    expect(run(bad)).toEqual([]);
  });
});

describe('a no', () => {
  const one = (kind: Suggestion['kind'], sig: string): Suggestion => ({
    id: 'abc',
    kind,
    sig,
    title: 't',
    why: 'w',
  });
  const said = (sig: string): Map<string, Answered> =>
    new Map([['abc', { id: 'abc', answer: 'no', kind: 'x', sig, title: 't', at: '' }]]);

  it('holds while what it rests on is the same', () => {
    expect(visible([one('newer', 'm2')], said('m2'), 8)).toEqual([]);
    expect(visible([one('newer', 'm3')], said('m2'), 8)).toHaveLength(1);
    expect(visible([one('cheaper', '23')], said('16'), 8)).toEqual([]);
    expect(visible([one('cheaper', '24')], said('16'), 8)).toHaveLength(1);
  });
});

describe('a change between the quotes', () => {
  const text = `# mine
default_lane = 'a/one' # the model
fallback_lanes = [
  "a/one", # first
  "a/two",
]

[[step]]
who = "a/one"
`;

  it('keeps comments and layout, and goes back byte for byte', () => {
    for (const [at, before, after] of [
      [['default_lane'], 'a/one', 'a/three'],
      [['fallback_lanes'], ['a/one', 'a/two'], ['a/three', 'a/two']],
      [['fallback_lanes'], ['a/one', 'a/two'], ['a/one', 'a/two', 'a/three']],
      [['step', 0, 'who'], 'a/one', 'a/three'],
    ] as const) {
      const changed = setKey(text, [...at], after, 'f.toml');
      expect(changed).toContain('a/three');
      for (const comment of ['# mine', '# the model', '# first'])
        expect(changed).toContain(comment);
      expect(setKey(changed, [...at], before, 'f.toml')).toBe(text);
    }
    const added = setKey(text, ['step', 0, 'lane'], 'a/three', 'f.toml');
    expect(setKey(added, ['step', 0, 'lane'], undefined, 'f.toml')).toBe(text);
  });

  it('takes the last name out again and leaves a comment before it', () => {
    const list = ['fallback_lanes'];
    const without = setKey(text, list, ['a/one'], 'f.toml');
    expect(without).toContain('  "a/one", # first\n]');
    expect(setKey(without, list, ['a/one', 'a/two'], 'f.toml')).toContain('# first');
  });
});

const LANES = `
[lanes."acme/sonnet-5"]
tool = "acme"
model = "sonnet-5"
vendor = "acme"
pool = "p1"
tier = "mid"

[lanes."acme/sonnet-5-5"]
tool = "acme"
model = "sonnet-5-5"
vendor = "acme"
pool = "p1"
tier = "mid"

[lanes."acme/mini"]
tool = "acme"
model = "mini"
vendor = "acme"
pool = "p2"
tier = "cheap"

[pools.p1]
spare_threshold = 70

[pools.p2]
spare_threshold = 70
`;

/** A colony on a tool with no adapter, so no real one is ever asked. */
async function colony(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  await withCore(home, (ledger) =>
    ledger.setLaneStates(
      ['acme/sonnet-5', 'acme/sonnet-5-5', 'acme/mini'].map((name) => ({
        lane: name,
        installed: true,
      })),
    ),
  );
  await ok(home, ['create', 'person', 'ana', '--lane', 'acme/sonnet-5', '--everywhere']);
  return home;
}

/** Runs `fn` on the ledger as you. */
async function asYou(home: string, fn: (ledger: Ledger) => Promise<void>): Promise<void> {
  const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
  try {
    await fn(ledger);
  } finally {
    await ledger.close();
  }
}

/** The entry, with its task given to `lane`, as a fallback would run it. */
async function onLane(ledger: Ledger, entry: FlowEntryRow, lane: string): Promise<FlowEntryRow> {
  const real = ledger.task.bind(ledger);
  ledger.task = async (id) => {
    const task = await real(id);
    ledger.task = real;
    return task && { ...task, lane };
  };
  return entry;
}

const anaFile = (home: string): string => path.join(home, 'persons', 'ana', 'person.toml');
const read = (file: string): string => readFileSync(file, 'utf8');
const idIn = (out: string): string => /^([0-9a-f]{6}) {2}/m.exec(out)![1]!;

describe('antctl checkup', () => {
  it('lists, makes a yes, shows it, and takes it back', async () => {
    const home = await colony();
    writeFileSync(anaFile(home), `# my own note\n${read(anaFile(home))}`);
    const before = read(anaFile(home));
    const listed = await ok(home, ['checkup']);
    expect(listed).toContain('check-up: 1 suggestion for your agents and flows');
    expect(listed).toContain('ana: use acme/sonnet-5-5 in place of acme/sonnet-5?');
    const id = idIn(listed);
    expect(await ok(home, ['status'])).toContain(
      'check-up: 1 suggestion for your agents and flows (`antctl checkup`)',
    );
    expect(await ok(home, ['here'])).toContain('check-up: 1 suggestion');
    expect(JSON.parse(await ok(home, ['status', '--json']))).toMatchObject({ checkup: 1 });

    expect(await ok(home, ['checkup', 'yes', id])).toContain(
      `done: ana now uses acme/sonnet-5-5. Take it back: antctl checkup undo ${id}`,
    );
    expect(read(anaFile(home))).toBe(before.replace('"acme/sonnet-5"', '"acme/sonnet-5-5"'));
    expect(await ok(home, ['status'])).not.toContain('check-up');
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');

    // A later edit elsewhere in the file stays.
    appendFileSync(anaFile(home), '# added later\n');
    expect(await ok(home, ['checkup', 'undo', id])).toContain('taken back: ana: use');
    expect(read(anaFile(home))).toBe(`${before}# added later\n`);
    // A yes taken back counts as a no.
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');
    expect(await ok(home, ['checkup', '--answered'])).toContain(`${id}  undone`);
  });

  it('refuses to take back a key that was changed since', async () => {
    const home = await colony();
    const id = idIn(await ok(home, ['checkup']));
    await ok(home, ['checkup', 'yes', id]);
    writeFileSync(anaFile(home), read(anaFile(home)).replace('acme/sonnet-5-5', 'acme/mini'));
    const result = await cli(home, ['checkup', 'undo', id]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("can't take it back: default_lane");
    expect(read(anaFile(home))).toContain('acme/mini');
  });

  it('keeps a no, and a run can’t answer', async () => {
    const home = await colony();
    const id = idIn(await ok(home, ['checkup']));
    const run = await liveRun(home, 'person:ana');
    for (const word of ['yes', 'no']) {
      expect((await cli(home, ['checkup', word, id], run.env)).code).not.toBe(0);
    }
    expect(await ok(home, ['status'], run.env)).not.toContain('check-up');
    await ok(home, ['checkup', 'no', id]);
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');
    expect(read(anaFile(home))).toContain('"acme/sonnet-5"');
  });

  it('tells a session once, and nothing when delivery is off', async () => {
    const home = await colony();
    await ok(home, ['checkup']);
    const lines: string[] = [];
    const io = {
      env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's-1' },
      cwd: tempDir(),
      stderr: (text: string) => void lines.push(text),
    };
    await checkupAtEnd(['tree', '--colony', home], io);
    await checkupAtEnd(['tree', '--colony', home], io);
    await checkupAtEnd(['status', '--colony', home], io);
    expect(lines).toEqual([
      "antctl: check-up: 1 suggestion for your agents and flows. Say so in one line at the end of your reply; `antctl checkup` lists them. Don't answer for the owner.\n",
    ]);
    const settings = path.join(home, 'antctl.toml');
    const off = read(settings).replace(
      /^#?\s*deliver_questions = true/m,
      'deliver_questions = false',
    );
    expect(off).toContain('deliver_questions = false');
    writeFileSync(settings, off);
    await checkupAtEnd(['tree', '--colony', home], {
      ...io,
      env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's-2' },
    });
    expect(lines).toHaveLength(1);
  });

  it('adds offered models only on a yes, and takes them out again', async () => {
    const home = await colony();
    const lanesFile = path.join(home, 'lanes.toml');
    const before = read(lanesFile);
    const { settings } = await loadSettings(home);
    const report = {
      tool: 'acme',
      label: 'Acme',
      status: 'ready' as const,
      models: tool('sonnet-5', 'sonnet-5-5', 'mini', 'sonnet-6').models,
      pools: [{ name: 'p1', windows: [] }],
      source: 'colony',
      ms: 1,
    };
    await withCore(home, async (ledger) => {
      const state = await readState(ledger);
      takeReports(state, [report]);
      state.asked = new Date().toISOString();
      await writeState(ledger, state);
      const watch = new CheckupWatch({ ledger, home, env: {}, log: () => undefined });
      await watch.pass(settings, Date.now(), 0);
      await watch.stop();
      expect((await readState(ledger)).list.map((one) => one.kind).sort()).toEqual([
        'new',
        'newer',
      ]);
    });
    expect(read(lanesFile)).toBe(before);

    const listed = await ok(home, ['checkup']);
    const id = /^([0-9a-f]{6}) {2}add the model/m.exec(listed)![1]!;
    await ok(home, ['checkup', 'yes', id]);
    expect(read(lanesFile)).toContain('[lanes."acme/sonnet-6"]');
    await ok(home, ['checkup', 'undo', id]);
    expect(read(lanesFile)).toBe(before);
    await asYou(home, async (ledger) => {
      await expect(takeBack({ ledger, home, settings }, id)).rejects.toThrow('no yes to take back');
    });
  });

  it('measures a flow’s step from the ledger and changes its model', async () => {
    const home = await colony();
    const source = `# keep me
[[step]]
id = "a"
who = "acme/sonnet-5-5"
answers = ["pass", "fail"]
`;
    const file = path.join(home, 'flows', 'f.toml');
    writeFileSync(file, source);
    await withCore(home, async (ledger) => {
      for (const on of ['acme/sonnet-5-5', 'acme/mini']) {
        for (let i = 0; i < 8; i++) {
          const { run } = await startFlow(ledger, source);
          const at = await openEntry(ledger, run.id);
          await endEntry(ledger, on === 'acme/mini' ? await onLane(ledger, at, on) : at, {
            reason: 'report',
            report: answerReport('pass'),
          });
        }
      }
    });
    const listed = await ok(home, ['checkup']);
    expect(listed).toContain('flow f, step a: use acme/mini?');
    expect(listed).toContain(
      'passed 8 of 8 on acme/sonnet-5-5, 8 of 8 on the cheaper acme/mini (last 60 days)',
    );
    const id = /^([0-9a-f]{6}) {2}flow f/m.exec(listed)![1]!;
    await ok(home, ['checkup', 'yes', id]);
    expect(read(file)).toBe(source.replace('acme/sonnet-5-5', 'acme/mini'));
    // A step put before it since, with the same model, is left alone.
    const first = '[[step]]\nid = "first"\nwho = "acme/mini"\n\n';
    writeFileSync(file, first + read(file));
    await ok(home, ['checkup', 'undo', id]);
    expect(read(file)).toBe(first + source);
  });
});

describe('the daily ask', () => {
  it('asks a tool for its models and adds no lane', async () => {
    const home = await folder();
    addFakeTool(home);
    // Its lanes, all but one.
    const lanesFile = path.join(home, 'lanes.toml');
    writeFileSync(
      lanesFile,
      read(lanesFile).replace(
        /\[lanes\."fake\/spin"\][^[]*(\[[^\]\n]*\]\n[^[]*)*?(?=\[lanes|\[pools|$)/,
        '',
      ),
    );
    expect(read(lanesFile)).not.toContain('fake/spin');
    const before = read(path.join(home, 'lanes.toml'));
    const { settings } = await loadSettings(home);
    await withCore(home, async (ledger) => {
      const log: string[] = [];
      const env = { ...process.env };
      const watch = new CheckupWatch({ ledger, home, env, log: (line) => void log.push(line) });
      // Too soon after the daemon's start: nothing is asked.
      await watch.pass(settings, Date.now());
      expect((await readState(ledger)).asked).toBeUndefined();
      await watch.pass(settings, Date.now(), 0);
      await watch.stop();
      const state = await readState(ledger);
      expect(state.tools['fake']!.models.length).toBeGreaterThan(5);
      expect(state.list.map((one) => one.kind)).toEqual(['new']);
      expect(log).toEqual(['the check-up has 1 suggestion(s)']);
    });
    expect(read(path.join(home, 'lanes.toml'))).toBe(before);
  });
});

/** A ready tool's answer with these models. */
const answer = (...models: string[]) => ({
  tool: 'acme',
  label: 'Acme',
  status: 'ready' as const,
  models: tool(...models).models,
  pools: [{ name: 'p1', windows: [] }],
  source: 'colony',
  ms: 1,
});

async function tellState(home: string, ...reports: ReturnType<typeof answer>[]): Promise<void> {
  await withCore(home, async (ledger) => {
    const state = await readState(ledger);
    for (const report of reports) takeReports(state, [report]);
    state.asked = new Date().toISOString();
    await writeState(ledger, state);
  });
}

describe('what Antigravity found in the second round', () => {
  it('holds a suggested model to the companies of every project the agent serves', async () => {
    const home = await colony();
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    expect(await ok(home, ['checkup'])).toContain('ana: use acme/sonnet-5-5');
    // Narrowing needs no confirmation.
    await ok(home, ['limit', 'set', 'shop', 'allowed_vendors', 'other']);
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');
  });

  it('suggests no model without a level under the agent’s max_effort', async () => {
    const home = await colony();
    const lanes = path.join(home, 'lanes.toml');
    const newer = 'model = "sonnet-5-5"\n';
    writeFileSync(lanes, read(lanes).replace(newer, `${newer}efforts = ["low", "high"]\n`));
    await ok(home, ['limit', 'set', 'ana', 'max_effort', 'medium']);
    expect(await ok(home, ['checkup'])).toContain('ana: use acme/sonnet-5-5');
    writeFileSync(lanes, read(lanes).replace('["low", "high"]', '["high"]'));
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');
  });

  it('suggests no model its tool no longer offers', async () => {
    const home = await colony();
    await tellState(home, answer('sonnet-5', 'sonnet-5-5', 'mini'), answer('sonnet-5', 'mini'));
    expect(await ok(home, ['checkup'])).toBe('check-up: nothing to suggest\n');
  });

  it('leaves a step alone whose agent may not use the newer model', () => {
    const lanes = lanesOf(lane('sonnet-5', 'mid'), lane('sonnet-5-5', 'mid'));
    const steps = flow([
      { id: 'write', who: 'writer', lane: 'acme/sonnet-5' },
      { id: 'audit', who: 'auditor', lane: 'acme/sonnet-5' },
    ]);
    const found = findSuggestions(
      facts({
        lanes,
        flows: [steps],
        agents: [person('writer', {}), person('auditor', {})],
        eligible: (name, agent) => agent !== 'auditor' || name === 'acme/sonnet-5',
      }),
    );
    expect(found[0]!.edits).toEqual([
      { file: 'flows/f.toml', path: ['step', 0, 'lane'], value: 'acme/sonnet-5-5' },
    ]);
    expect(found[0]!.why).toContain('keeps its model');
  });

  it('keeps added models that something was written under, or that a file names', async () => {
    const home = await colony();
    const lanesFile = path.join(home, 'lanes.toml');
    await tellState(home, answer('sonnet-5', 'sonnet-5-5', 'mini', 'mini+v2'));
    const listed = await ok(home, ['checkup']);
    const id = /^([0-9a-f]{6}) {2}add the model/m.exec(listed)![1]!;
    await ok(home, ['checkup', 'yes', id]);
    const added = read(lanesFile);

    appendFileSync(lanesFile, 'run_by = "other"\n');
    const written = await cli(home, ['checkup', 'undo', id]);
    expect(written.stderr).toContain('was changed since');
    expect(read(lanesFile)).toBe(`${added}run_by = "other"\n`);

    writeFileSync(lanesFile, added);
    await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
    const project = path.join(home, 'team', 'projects', 'shop', 'project.toml');
    appendFileSync(project, '\nfallback = ["acme/mini+v2"]\n');
    const named = await cli(home, ['checkup', 'undo', id]);
    expect(named.stderr).toContain('team/projects/shop/project.toml names acme/mini+v2 now');
    expect(read(lanesFile)).toBe(added);
  });

  it('knows a session by its tool’s process or terminal, else says nothing', async () => {
    const home = await colony();
    await ok(home, ['checkup']);
    const lines: string[] = [];
    const say = (env: NodeJS.ProcessEnv, chain: { pid: number; name: string }[]) =>
      checkupAtEnd(['tree', '--colony', home], {
        env: { CLAUDECODE: '1', ...env },
        cwd: tempDir(),
        stderr: (text) => void lines.push(text),
        processChain: () => Promise.resolve(chain),
      });
    await say({}, []);
    expect(lines).toHaveLength(0);
    for (let i = 0; i < 2; i++) await say({}, [{ pid: 4242, name: 'claude.exe' }]);
    expect(lines).toHaveLength(1);
    for (let i = 0; i < 2; i++) await say({ HC_TERMINAL_ID: 't1' }, []);
    expect(lines).toHaveLength(2);
    // What it was told stays told while that is off the list.
    const cursor = 'checkup-told:claude:4242';
    await withCore(home, async (ledger) => {
      await ledger.setCursor(cursor, `${await ledger.cursor(cursor)} gone01`);
    });
    await say({}, [{ pid: 4242, name: 'claude.exe' }]);
    await withCore(home, async (ledger) => {
      expect(await ledger.cursor(cursor)).toContain('gone01');
    });
  });

  it('stops at once, with its commands killed and no call after', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const started = Date.now();
    const result = await runProgram({
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
      env: {},
      cwd: tempDir(),
      timeoutMs: 60_000,
      signal: abort.signal,
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.code).not.toBe(0);

    const home = await folder();
    addFakeTool(home);
    const host = new ModHost({ env: {}, callTimeoutMs: 10_000 });
    const part = (await new PartsLoader({ home }).effective('adapter')).get('fake')!.part;
    const report = await detectTool('fake', part, {
      host,
      env: {},
      baseEnvironment: [],
      signal: abort.signal,
    });
    expect(report).toMatchObject({ status: 'error', message: 'fake: it was stopped' });
    await host.stop();

    const { settings } = await loadSettings(home);
    await withCore(home, async (ledger) => {
      const watch = new CheckupWatch({ ledger, home, env: {}, log: () => undefined });
      const pass = watch.pass(settings, Date.now(), 0);
      await watch.stop();
      await pass;
      expect((await readState(ledger)).asked).toBeUndefined();
    });
  });
});
