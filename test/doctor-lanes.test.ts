// P03 phase 6: what doctor and init do with the agent tools they find (FR-08.02, FR-08.07,
// FR-15.09, FR-15.10, FR-15.13, FR-15.15, FR-15.17, FR-15.18). Tool reports are faked here; the
// real tools run in real-tools.test.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolReport } from '../src/adapters/detect.js';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { ledgerFile } from '../src/home/home.js';
import { setUpFolder } from '../src/home/setup.js';
import {
  laneAdditions,
  stateChanges,
  unconfirmedFills,
  withAdditions,
  withEdits,
} from '../src/lanes/apply.js';
import { parseLanes, readLanes } from '../src/lanes/lanes-file.js';
import { upkeepLanes } from '../src/lanes/upkeep.js';
import { FILE_CHANGED, LANE_STATE, openLedger } from '../src/ledger/ledger.js';
import { tempDir } from './helpers.js';

function report(tool: string, status: ToolReport['status'], models: string[] = []): ToolReport {
  return {
    tool,
    label: `Tool ${tool}`,
    source: 'built-in',
    status,
    models: models.map((model) => ({
      model,
      vendor: 'acme',
      tier: model.startsWith('big') ? 'strong' : model.startsWith('odd') ? 'unconfirmed' : 'cheap',
      ...(model.startsWith('big') ? { efforts: ['low' as const, 'high' as const] } : {}),
      strengths: model.startsWith('big') ? ['coding'] : [],
      pool: `${tool}-plan`,
    })),
    pools: [{ name: `${tool}-plan`, windows: [{ period: '5h', source: 'reported' }] }],
    ...(status === 'ready' ? {} : { fix: `get ${tool} ready` }),
    ms: 1,
  };
}

const READY = [report('alpha', 'ready', ['big', 'small']), report('beta', 'not-installed')];

async function folder(reports?: ToolReport[]) {
  const home = path.join(tempDir(), 'fleet');
  const result = await setUpFolder(home, resolveCaller({}), reports ? { reports } : {});
  return { home, result };
}

async function ledgerRows(home: string, type: string) {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    return { rows: await ledger.history({ type }), states: await ledger.laneStates() };
  } finally {
    await ledger.close();
  }
}

describe('the lanes to add, fill in and enable', () => {
  it('adds a lane per model of each ready tool, and each pool once', () => {
    const file = parseLanes(
      '[lanes."mine"]\ntool = "alpha"\nmodel = "small"\nvendor = "acme"\npool = "p"\ntier = "mid"\n',
    );
    const additions = laneAdditions(file, [...READY, report('gamma', 'ready', ['big'])]);
    expect(additions.lanes.map((lane) => lane.name)).toEqual(['alpha/big', 'gamma/big']);
    expect(additions.lanes[0]?.lane).toEqual({
      tool: 'alpha',
      model: 'big',
      vendor: 'acme',
      pool: 'alpha-plan',
      tier: 'strong',
      efforts: ['low', 'high'],
      weight: 1,
      strengths: ['coding'],
    });
    expect(additions.pools).toEqual([
      {
        name: 'alpha-plan',
        pool: { spare_threshold: 70, windows: [{ period: '5h', source: 'reported' }] },
      },
      {
        name: 'gamma-plan',
        pool: { spare_threshold: 70, windows: [{ period: '5h', source: 'reported' }] },
      },
    ]);
    const text = withAdditions('# my notes\n', additions);
    expect(text.startsWith('# my notes\n\n# Tool alpha\n[lanes."alpha/big"]')).toBe(true);
    expect(Object.keys(parseLanes(text).lanes)).toEqual(['alpha/big', 'gamma/big']);
    expect(text).toContain('tier = "strong"\nefforts = ["low", "high"]\n');
  });

  it('fills in an unconfirmed lane once the table knows its model, and leaves yours alone', () => {
    const text = `[lanes."alpha/big"]
tool = "alpha"
model = "big"
vendor = "unknown"
pool = "alpha-plan"
tier = "unconfirmed"   # until someone knows

[lanes."alpha/small"]
tool = "alpha"
model = "small"
vendor = "acme"
pool = "alpha-plan"
tier = "mid"
`;
    const edits = unconfirmedFills(parseLanes(text), READY);
    expect(edits.map((edit) => [edit.path.join('.'), edit.value])).toEqual([
      ['lanes.alpha/big.tier', 'strong'],
      ['lanes.alpha/big.vendor', 'acme'],
      ['lanes.alpha/big.efforts', ['low', 'high']],
      ['lanes.alpha/big.strengths', ['coding']],
    ]);
    const filled = withEdits(text, edits);
    expect(filled).toContain('tier = "strong"   # until someone knows');
    expect(parseLanes(filled).lanes['alpha/big']?.efforts).toEqual(['low', 'high']);
    expect(parseLanes(filled).lanes['alpha/small']?.tier).toBe('mid');
    expect(unconfirmedFills(parseLanes(text), [report('alpha', 'not-logged-in')])).toEqual([]);
  });

  it('sets whether the tool is installed, a fact apart from pauses and quota (FR-08.08)', () => {
    const file = parseLanes(
      ['alpha/big', 'beta/x', 'gone/y']
        .map((name) => {
          const [tool, model] = name.split('/');
          return `[lanes."${name}"]\ntool = "${tool}"\nmodel = "${model}"\nvendor = "v"\npool = "p"\ntier = "mid"\n`;
        })
        .join('\n'),
    );
    expect(stateChanges(file, READY)).toEqual([
      { lane: 'alpha/big', installed: true },
      { lane: 'beta/x', installed: false, reason: 'Tool beta is not installed' },
      { lane: 'gone/y', installed: false, reason: 'no adapter named gone' },
    ]);
  });
});

describe('init step 2 writes the lanes (FR-08.07, FR-15.15, FR-15.18)', () => {
  it('writes lanes only for ready tools, recorded with the file, and sets them ready', async () => {
    const { home, result } = await folder(READY);
    expect(result.lanesAdded).toEqual([
      { tool: 'alpha', name: 'alpha/big' },
      { tool: 'alpha', name: 'alpha/small' },
    ]);
    const { file } = await readLanes(home);
    expect(Object.keys(file.lanes)).toEqual(['alpha/big', 'alpha/small']);
    expect(Object.keys(file.pools)).toEqual(['alpha-plan']);
    expect(result.upkeep?.counts).toEqual({ ready: 2 });
    const { rows, states } = await ledgerRows(home, FILE_CHANGED);
    const lanesRow = rows.find((row) => (row.body as { path: string }).path === 'lanes.toml');
    expect(lanesRow?.body).toMatchObject({ change: 'created' });
    expect([...states.values()].map((s) => [s.lane, s.state, s.actor])).toEqual([
      ['alpha/big', 'ready', 'core'],
      ['alpha/small', 'ready', 'core'],
    ]);
  });

  it('adds lanes for new tools or models again, and keeps a lane you edited as it is', async () => {
    const { home } = await folder(READY);
    const file = path.join(home, 'lanes.toml');
    const edited = readFileSync(file, 'utf8')
      .replace(/(\[lanes\."alpha\/big"\][\s\S]*?)tier = "strong"/, '$1tier = "mid" # I know better')
      .replace('strengths = ["coding"]', 'strengths = ["poetry"]');
    writeFileSync(file, edited);
    const again = await setUpFolder(home, resolveCaller({}), {
      reports: [
        report('alpha', 'ready', ['big', 'small', 'odd-new']),
        report('beta', 'ready', ['b1']),
      ],
    });
    expect(again.lanesAdded.map((lane) => lane.name)).toEqual(['alpha/odd-new', 'beta/b1']);
    const after = readFileSync(file, 'utf8');
    expect(after.startsWith(edited)).toBe(true);
    const lanes = parseLanes(after).lanes;
    expect(lanes['alpha/big']).toMatchObject({ tier: 'mid', strengths: ['poetry'] });
    expect(lanes['alpha/odd-new']?.tier).toBe('unconfirmed');
    const { rows } = await ledgerRows(home, FILE_CHANGED);
    expect(
      rows
        .filter((row) => (row.body as { path: string }).path === 'lanes.toml')
        .map((row) => [row.actor, (row.body as { change: string }).change]),
    ).toEqual([
      ['local', 'created'],
      ['outside', 'changed'],
      // Added by the lane upkeep, as doctor's are (P31).
      ['core', 'changed'],
    ]);
    // Nothing new: nothing written.
    const third = await setUpFolder(home, resolveCaller({}), { reports: READY });
    expect(third.lanesAdded).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(after);
  });

  it("doesn't touch a broken lanes.toml, and says why", async () => {
    const { home } = await folder();
    writeFileSync(path.join(home, 'lanes.toml'), '[lanes.x]\ntool = 3\n');
    const result = await setUpFolder(home, resolveCaller({}), { reports: READY });
    expect(result.lanesError?.message).toMatch(/lanes\.toml, line 2, key lanes\.x\.tool/);
    expect(readFileSync(path.join(home, 'lanes.toml'), 'utf8')).toBe('[lanes.x]\ntool = 3\n');
  });
});

describe("doctor's lane upkeep (FR-08.02, FR-15.09, FR-15.10, FR-15.13)", () => {
  async function upkeep(home: string, reports: ToolReport[]) {
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      return await upkeepLanes(ledger, home, reports);
    } finally {
      await ledger.close();
    }
  }

  it("makes a lane added by hand usable, disables a hidden tool's lanes and leaves paused ones", async () => {
    const { home } = await folder(READY);
    writeFileSync(
      path.join(home, 'lanes.toml'),
      `${readFileSync(path.join(home, 'lanes.toml'), 'utf8')}\n[lanes."alpha/by-hand"]\ntool = "alpha"\nmodel = "by-hand"\nvendor = "acme"\npool = "alpha-plan"\ntier = "mid"\n`,
    );
    const first = await upkeep(home, READY);
    expect(first.counts).toEqual({ ready: 3 });
    expect(first.changed.map((row) => (row.body as { lane: string }).lane)).toEqual([
      'alpha/by-hand',
    ]);

    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    await ledger.setLaneStates([{ lane: 'alpha/small', state: 'paused' }]);
    await ledger.close();
    const hidden = await upkeep(home, [report('alpha', 'not-installed'), READY[1]!]);
    expect(hidden.counts).toEqual({ disabled: 2, paused: 1 });
    const { states } = await ledgerRows(home, LANE_STATE);
    expect(states.get('alpha/small')?.state).toBe('paused');
    expect(states.get('alpha/big')?.state).toBe('disabled');
    // Nothing changed since: nothing written.
    expect((await upkeep(home, [report('alpha', 'not-installed')])).changed).toEqual([]);
  });

  it('fills in an unconfirmed lane, recorded as a change by the harness', async () => {
    const { home } = await folder([report('alpha', 'ready', ['odd-one'])]);
    expect((await readLanes(home)).file.lanes['alpha/odd-one']?.tier).toBe('unconfirmed');
    const known = report('alpha', 'ready', ['big']);
    known.models = [{ ...known.models[0]!, model: 'odd-one' }];
    const result = await upkeep(home, [known]);
    expect(result.filled).toEqual(['alpha/odd-one']);
    expect((await readLanes(home)).file.lanes['alpha/odd-one']).toMatchObject({
      tier: 'strong',
      strengths: ['coding'],
    });
    const { rows } = await ledgerRows(home, FILE_CHANGED);
    expect(rows.at(-1)).toMatchObject({
      actor: 'core',
      body: { path: 'lanes.toml', change: 'changed' },
    });
  });

  it('adds a model a ready tool gained, with its pool, and changes no other line (P31, FR-08.07)', async () => {
    const { home } = await folder(READY);
    const file = path.join(home, 'lanes.toml');
    const before = readFileSync(file, 'utf8');
    const gained = await upkeep(home, [
      report('alpha', 'ready', ['big', 'small', 'big-new']),
      report('gamma', 'ready', ['g1']),
    ]);
    expect(gained.added).toEqual([
      { tool: 'alpha', label: 'Tool alpha', name: 'alpha/big-new' },
      { tool: 'gamma', label: 'Tool gamma', name: 'gamma/g1' },
    ]);
    const after = readFileSync(file, 'utf8');
    expect(after.startsWith(before)).toBe(true);
    const lanes = (await readLanes(home)).file;
    expect(Object.keys(lanes.pools)).toEqual(['alpha-plan', 'gamma-plan']);
    expect(gained.counts).toEqual({ ready: 4 });
    const { rows } = await ledgerRows(home, FILE_CHANGED);
    expect(rows.at(-1)).toMatchObject({
      actor: 'core',
      body: { path: 'lanes.toml', change: 'changed' },
    });
    // Nothing new: nothing written.
    expect((await upkeep(home, [report('alpha', 'ready', ['big-new'])])).added).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(after);
  });

  it("starts a gained model paused when you switched its tool off, and with `only` leaves other tools' lanes", async () => {
    const { home } = await folder([...READY, report('gamma', 'ready', ['g1'])]);
    const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    await ledger.setLaneStates(
      ['alpha/big', 'alpha/small'].map((lane) => ({ lane, pause: 'you' as const })),
    );
    await ledger.close();
    const ledger2 = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      // Only alpha checked: gamma isn't in the reports, and stays as it was.
      const result = await upkeepLanes(ledger2, home, [report('alpha', 'ready', ['big', 'new'])], {
        only: ['alpha'],
      });
      expect(result.added.map((lane) => lane.name)).toEqual(['alpha/new']);
    } finally {
      await ledger2.close();
    }
    const { states } = await ledgerRows(home, LANE_STATE);
    expect(states.get('alpha/new')?.state).toBe('paused');
    expect(states.get('gamma/g1')?.state).toBe('ready');
  });

  it('runs in `antctl doctor`: lanes of tools not found are disabled, and it exits 0', async () => {
    const { home } = await folder(READY);
    let stdout = '';
    const code = await main(['doctor', '--verbose', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: home,
      homedir: tempDir(),
    });
    expect(code).toBe(0);
    expect(stdout).toMatch(/^warning +Claude Code: not installed; install Claude Code with/m);
    expect(stdout).toMatch(/^warning +no agent tool is ready, so no lane can get work/m);
    expect(stdout).toMatch(/^ok +lanes: 2 disabled \(2 changed now\)$/m);
    const { states } = await ledgerRows(home, LANE_STATE);
    expect(states.get('alpha/big')).toMatchObject({ state: 'disabled', actor: 'core' });
  });
});
