// P05 phase 7: the limit checks for assigning and starting (FR-03.08–FR-03.11, FR-03.13,
// FR-03.15, FR-03.16, FR-08.24, FR-09.17, FR-09.18; ADR-0009 §4–6, §10, ADR-0030 points 3, 9):
// table-driven tests of each pure check, and the ledger readers on a fleet whose runs are fakes.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, type RunIdentity } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { EFFORTS, type Effort } from '../src/lanes/effort.js';
import { QUOTA_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import {
  checkBudget,
  checkCanAssign,
  checkDepth,
  checkEffort,
  checkLane,
  checkParallel,
  weightedAmount,
  type BudgetWindow,
  type HeldLimit,
  type Verdict,
} from '../src/limits/check.js';
import { budgetInput, heldLimits, parallelInput } from '../src/limits/check-data.js';
import { atMost, parseLimit, type LimitValue } from '../src/limits/keys.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

/** A limit set by you on `on`. */
function held(key: string, raw: unknown, on = 'person:ana'): HeldLimit {
  return { key, value: parseLimit(key, raw), on, setter: 'you' };
}

/** What a verdict comes to, for a table: allowed, or what the refusal means and which key. */
function outcome(verdict: Verdict): string {
  return verdict.allowed ? 'allowed' : `${verdict.means} by ${verdict.key} on ${verdict.on}`;
}

describe('the lane check (FR-03.08, FR-03.16, FR-09.17, FR-09.18)', () => {
  const vendorA = held('allowed_lanes', ['claude-code/*'], 'person:boss');
  const cases: {
    name: string;
    lane: string;
    vendor: string;
    assignee?: HeldLimit[];
    assigner?: HeldLimit[];
    project?: HeldLimit[];
    want: string;
  }[] = [
    { name: 'no limits', lane: 'codex/luna', vendor: 'openai', want: 'allowed' },
    {
      name: "a lane in the assignee's list",
      lane: 'claude-code/haiku',
      vendor: 'anthropic',
      assignee: [held('allowed_lanes', ['claude-code/haiku'])],
      want: 'allowed',
    },
    {
      name: "a lane outside the assignee's list",
      lane: 'codex/luna',
      vendor: 'openai',
      assignee: [held('allowed_lanes', ['claude-code/haiku'])],
      want: 'refused by allowed_lanes on person:ana',
    },
    {
      name: 'an assigner limited to vendor A, vendor B for an unlimited assignee',
      lane: 'codex/luna',
      vendor: 'openai',
      assigner: [vendorA],
      want: 'refused by allowed_lanes on person:boss',
    },
    {
      name: "the assigner's own vendor for an unlimited assignee",
      lane: 'claude-code/sonnet',
      vendor: 'anthropic',
      assigner: [vendorA],
      want: 'allowed',
    },
    {
      name: "a vendor the project's allowed_vendors leaves out",
      lane: 'codex/luna',
      vendor: 'openai',
      project: [held('allowed_vendors', ['anthropic'], 'project:web')],
      want: 'refused by allowed_vendors on project:web',
    },
    {
      name: 'a process running as a person: both lists hold',
      lane: 'codex/luna',
      vendor: 'openai',
      assignee: [
        held('allowed_lanes', ['codex/*', 'claude-code/*'], 'process:sweep'),
        held('allowed_lanes', ['claude-code/*'], 'person:ana'),
      ],
      want: 'refused by allowed_lanes on person:ana',
    },
  ];
  for (const one of cases) {
    it(one.name, () => {
      const verdict = checkLane({
        lane: one.lane,
        vendor: one.vendor,
        assignee: one.assignee ?? [],
        ...(one.assigner ? { assigner: one.assigner } : {}),
        ...(one.project ? { project: one.project } : {}),
      });
      expect(outcome(verdict)).toBe(one.want);
    });
  }

  it('says why, with the limit and who set it, and tells the assigner', () => {
    const verdict = checkLane({
      lane: 'codex/luna',
      vendor: 'openai',
      assignee: [],
      assigner: [{ ...vendorA, setter: 'person:owner' }],
    });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) return;
    expect(verdict.why).toBe(
      "lane codex/luna isn't one its assigner may use: " +
        'allowed_lanes = ["claude-code/*"] on person:boss, set by person:owner',
    );
    expect(verdict.tellAssigner).toBe(true);
  });
});

describe('the effort check (FR-03.13, FR-08.24, R02 C7)', () => {
  const all = [...EFFORTS];
  const cases: {
    asked: Effort;
    offered: Effort[];
    cap?: Effort;
    want: string;
  }[] = [
    // max_effort = "high" on a lane offering low to max: max is refused, high and below run.
    { asked: 'max', offered: all, cap: 'high', want: 'refused' },
    { asked: 'xhigh', offered: all, cap: 'high', want: 'refused' },
    { asked: 'high', offered: all, cap: 'high', want: 'high' },
    { asked: 'medium', offered: all, cap: 'high', want: 'medium' },
    // The nearest level would round up above the cap: the highest at or below it is used.
    { asked: 'high', offered: ['low', 'xhigh'], cap: 'high', want: 'low' },
    { asked: 'medium', offered: ['high', 'max'], cap: 'high', want: 'high' },
    // No level at or below the cap: the lane can't run it.
    { asked: 'low', offered: ['high', 'max'], cap: 'medium', want: 'refused' },
    // A lane listing no levels ignores the effort, but a run asked for more is still refused.
    { asked: 'high', offered: [], cap: 'high', want: 'none' },
    { asked: 'max', offered: [], cap: 'high', want: 'refused' },
    // No cap: the nearest level, as before.
    { asked: 'max', offered: ['low', 'xhigh'], want: 'xhigh' },
  ];
  for (const one of cases) {
    it(`${one.asked} on [${one.offered.join(', ')}] under ${one.cap ?? 'no cap'}: ${one.want}`, () => {
      const verdict = checkEffort({
        lane: 'a/x',
        asked: one.asked,
        offered: one.offered,
        limits: one.cap ? [held('max_effort', one.cap)] : [],
      });
      const got = verdict.allowed ? (verdict.used ?? 'none') : verdict.means;
      expect(got).toBe(one.want);
    });
  }

  it('never uses a level above max_effort, for every level asked and every lane', () => {
    const lanes: Effort[][] = [all, ['low', 'xhigh'], ['medium', 'max'], ['max'], ['low']];
    for (const cap of EFFORTS) {
      for (const asked of EFFORTS) {
        for (const offered of lanes) {
          const verdict = checkEffort({
            lane: 'a/x',
            asked,
            offered,
            limits: [held('max_effort', cap)],
          });
          if (verdict.allowed && verdict.used !== null) {
            expect(EFFORTS.indexOf(verdict.used)).toBeLessThanOrEqual(EFFORTS.indexOf(cap));
          }
        }
      }
    }
  });

  it('takes the tightest of two caps (a process running as a person)', () => {
    const verdict = checkEffort({
      lane: 'a/x',
      asked: 'high',
      offered: all,
      limits: [held('max_effort', 'xhigh', 'process:sweep'), held('max_effort', 'medium')],
    });
    expect(outcome(verdict)).toBe('refused by max_effort on person:ana');
  });
});

describe('can_assign and max_depth (FR-03.08, FR-03.10)', () => {
  it('refuses an assignment to a person outside can_assign', () => {
    const assigner = [held('can_assign', ['bo', 'cy'], 'person:ana')];
    expect(outcome(checkCanAssign({ assigner, assignee: 'bo' }))).toBe('allowed');
    expect(outcome(checkCanAssign({ assigner, assignee: 'di' }))).toBe(
      'refused by can_assign on person:ana',
    );
    expect(outcome(checkCanAssign({ assigner: [], assignee: 'di' }))).toBe('allowed');
  });

  const depth = (agent: string, value?: number): { agent: string; limits: HeldLimit[] } => ({
    agent,
    limits: value === undefined ? [] : [held('max_depth', value, `person:${agent}`)],
  });
  const cases: { chain: { agent: string; limits: HeldLimit[] }[]; want: string }[] = [
    // max_depth = 2 on a: a → b and b → c are allowed, c → d (a third hop) is refused.
    { chain: [depth('a', 2)], want: 'allowed' },
    { chain: [depth('a', 2), depth('b')], want: 'allowed' },
    { chain: [depth('a', 2), depth('b'), depth('c')], want: 'refused by max_depth on person:a' },
    // A limit lower down counts from its own agent.
    { chain: [depth('a'), depth('b', 1), depth('c')], want: 'refused by max_depth on person:b' },
    { chain: [depth('a'), depth('b', 1)], want: 'allowed' },
    // 0 hops: it can't assign at all.
    { chain: [depth('a', 0)], want: 'refused by max_depth on person:a' },
    { chain: [depth('a'), depth('b'), depth('c'), depth('d')], want: 'allowed' },
  ];
  for (const [at, one] of cases.entries()) {
    it(`chain ${at + 1}: ${one.chain.map((link) => link.agent).join(' → ')}: ${one.want}`, () => {
      expect(outcome(checkDepth(one.chain))).toBe(one.want);
    });
  }
});

describe('max_parallel over the creation tree (FR-03.11, FR-03.15)', () => {
  const tree = new Map([['person:ana', new Set(['person:ana', 'person:h1', 'person:h2'])]]);
  const limit = held('max_parallel', 2, 'person:ana');
  const run = (task: string, agent: string): { task: string; agent: string } => ({ task, agent });
  const cases: {
    name: string;
    subject: string;
    running: { task: string | null; agent: string | null }[];
    task?: string;
    want: string;
  }[] = [
    { name: 'nothing running', subject: 'person:h1', running: [], want: 'allowed' },
    {
      name: 'one running in the tree',
      subject: 'person:h1',
      running: [run('t1', 'person:h2')],
      want: 'allowed',
    },
    {
      name: 'two running across the tree',
      subject: 'person:h1',
      running: [run('t1', 'person:h2'), run('t2', 'person:ana')],
      want: 'queued by max_parallel on person:ana',
    },
    {
      name: 'two running, one outside the tree',
      subject: 'person:h1',
      running: [run('t1', 'person:h2'), run('t2', 'person:bob')],
      want: 'allowed',
    },
    {
      name: 'a run without a task (a wake run) is no task',
      subject: 'person:h1',
      running: [run('t1', 'person:h2'), { task: null, agent: 'person:ana' }],
      want: 'allowed',
    },
    {
      name: 'a new run of a task already running is no new task',
      subject: 'person:h1',
      running: [run('t1', 'person:h2'), run('t2', 'person:h1')],
      task: 't2',
      want: 'allowed',
    },
  ];
  for (const one of cases) {
    it(one.name, () => {
      const verdict = checkParallel({
        subjects: [one.subject],
        limits: [limit],
        trees: tree,
        running: one.running,
        ...(one.task ? { task: one.task } : {}),
      });
      expect(outcome(verdict)).toBe(one.want);
      if (!verdict.allowed) expect(verdict.tellAssigner).toBe(false);
    });
  }
});

describe('budget over the creation tree (FR-03.09, FR-03.15, ADR-0030 points 3, 9)', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const hour = 3_600_000;
  const tree = new Map([['person:ana', new Set(['person:ana', 'person:h1'])]]);
  const window = { name: '5h', start: now - 5 * hour, size: 1000 };
  const use = (
    agent: string,
    amount: number,
    ago = hour,
  ): { agent: string; at: number; amount: number } => ({
    agent,
    at: now - ago,
    amount,
  });
  const check = (
    limits: HeldLimit[],
    usage: { agent: string | null; at: number; amount: number }[],
    windows: BudgetWindow[] = [window],
  ): string =>
    outcome(
      checkBudget({
        subjects: ['person:h1'],
        limits,
        trees: tree,
        pool: 'claude-plan',
        windows,
        usage,
      }),
    );
  const twenty = held('budget', 20, 'person:ana');

  it("a helper's usage counts toward its creator's budget", () => {
    expect(check([twenty], [use('person:h1', 150)])).toBe('allowed');
    expect(check([twenty], [use('person:h1', 150), use('person:ana', 50)])).toBe(
      'waiting-quota by budget on person:ana',
    );
    // Someone outside the tree doesn't count.
    expect(check([twenty], [use('person:h1', 150), use('person:bob', 500)])).toBe('allowed');
  });

  it('counts only the window since it started', () => {
    expect(check([twenty], [use('person:h1', 150), use('person:h1', 500, 6 * hour)])).toBe(
      'allowed',
    );
  });

  it('a table names pools; another pool is unlimited', () => {
    const other = held('budget', { 'codex-plan': 5 }, 'person:ana');
    expect(check([other], [use('person:h1', 900)])).toBe('allowed');
    const own = held('budget', { 'claude-plan': 5 }, 'person:ana');
    expect(check([own], [use('person:h1', 60)])).toBe('waiting-quota by budget on person:ana');
  });

  it('checks a window against its size, and skips one with none (FR-13.19)', () => {
    const usage = [use('person:h1', 50), use('person:bob', 150)];
    // h1's tree used 50 of 400: 12.5%; bob's use isn't the tree's.
    const sized = { name: 'five_hour', start: now - 5 * hour, size: 400 };
    expect(check([held('budget', 12, 'person:ana')], usage, [sized])).toBe(
      'waiting-quota by budget on person:ana',
    );
    expect(check([held('budget', 13, 'person:ana')], usage, [sized])).toBe('allowed');
    const unknown = { name: 'weekly', start: now - 7 * 24 * hour };
    expect(check([held('budget', 0, 'person:ana')], usage, [unknown])).toBe('allowed');
  });

  it('weights a run by its lane and counts tokens, not cost, cache reads at a fraction', () => {
    const tokens = { input: 100, output: 50, cache_read: 10, cost_usd: 3 };
    expect(weightedAmount({ unit: 'tokens', amounts: tokens }, 2, 0.1)).toBe(302);
    expect(weightedAmount({ unit: 'tokens', amounts: tokens }, 2, 1)).toBe(320);
    expect(weightedAmount({ unit: 'runs', amounts: { runs: 1 } }, 0.5, 0.1)).toBe(0.5);
  });
});

// The readers, on a fleet whose runs are fakes started through the ledger as `core`.

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"

[pools."claude-plan"]
windows = [{ period = "5h", source = "default", quota_estimate = 1000 }]
`;

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

async function ok(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  const result = await cli(home, argv, env);
  expect(result.code, result.stderr).toBe(0);
}

/** A live wake run of person `name`, and the token its calls carry. */
async function runOf(home: string, name: string): Promise<NodeJS.ProcessEnv> {
  const ledger = await core(home);
  try {
    const run = await ledger.startRun({
      kind: 'wake',
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent: `person:${name}`,
    });
    const identity: RunIdentity = {
      run: run.id,
      task: null,
      runKind: 'wake',
      turn: 1,
      agent: `person:${name}`,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { [RUN_TOKEN_ENV]: token };
  } finally {
    await ledger.close();
  }
}

/** ana, created by you, and five helpers ana created. */
async function anaAndHelpers(): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
  const asAna = await runOf(home, 'ana');
  for (const helper of ['h1', 'h2', 'h3', 'h4', 'h5']) {
    await ok(home, ['create', 'person', helper, '--lane', 'claude-code/haiku'], asAna);
  }
  await ok(home, ['create', 'person', 'bob', '--lane', 'claude-code/haiku']);
  return home;
}

/** Starts a task run of `agent` on a new test task, as the dispatcher will. */
async function taskRun(ledger: Ledger, agent: string): Promise<string> {
  const task = await ledger.createTask({ kind: 'check', title: `work of ${agent}` });
  await ledger.startRun({
    task: task.id,
    kind: 'task',
    lane: 'claude-code/haiku',
    why: 'test',
    effort: 'low',
    agent: agent as `person:${string}`,
  });
  return task.id;
}

describe('the readers (FR-03.15, ADR-0009 §4, §5)', () => {
  it('a person with max_parallel = 2 and five helpers gets a third task refused across all six', async () => {
    const home = await anaAndHelpers();
    await ok(home, ['limit', 'set', 'ana', 'max_parallel', '2']);
    const ledger = await core(home);
    try {
      // The wake run that created the helpers is ana's, but has no task.
      await taskRun(ledger, 'person:h1');
      expect(outcome(checkParallel(await parallelInput(ledger, 'person:h4')))).toBe('allowed');
      await taskRun(ledger, 'person:h3');
      for (const name of ['ana', 'h1', 'h2', 'h3', 'h4', 'h5']) {
        expect(outcome(checkParallel(await parallelInput(ledger, `person:${name}`)))).toBe(
          'queued by max_parallel on person:ana',
        );
      }
      expect(outcome(checkParallel(await parallelInput(ledger, 'person:bob')))).toBe('allowed');
    } finally {
      await ledger.close();
    }
  });

  it("a helper's usage counts toward its creator's budget, wake runs included", async () => {
    const home = await anaAndHelpers();
    await ok(home, ['limit', 'set', 'ana', 'budget', '20']);
    const ledger = await core(home);
    try {
      const usage = async (agent: string, tokens: number, kind: 'task' | 'wake'): Promise<void> => {
        const task =
          kind === 'task' ? await ledger.createTask({ kind: 'check', title: 'w' }) : null;
        const run = await ledger.startRun({
          ...(task ? { task: task.id } : {}),
          kind,
          lane: 'claude-code/haiku',
          why: 'test',
          effort: 'low',
          agent: agent as `person:${string}`,
        });
        await ledger.append({
          type: QUOTA_EVENTS.usage,
          body: {
            run: run.id,
            task: task?.id ?? null,
            lane: 'claude-code/haiku',
            pool: 'claude-plan',
            unit: 'tokens',
            source: 'reported',
            amounts: { input: tokens },
          },
        });
      };
      const verdict = async (agent: string): Promise<string> =>
        outcome(checkBudget((await budgetInput(ledger, home, agent, 'claude-code/haiku'))!));
      await usage('person:h2', 120, 'task');
      expect(await verdict('person:h2')).toBe('allowed');
      await usage('person:bob', 900, 'task');
      expect(await verdict('person:ana')).toBe('allowed');
      await usage('person:h5', 80, 'wake');
      expect(await verdict('person:h1')).toBe('waiting-quota by budget on person:ana');
      expect(await verdict('person:bob')).toBe('allowed');
      // A lane lanes.toml doesn't list has no pool to check.
      expect(await budgetInput(ledger, home, 'person:h1', 'nowhere/x')).toBeUndefined();
    } finally {
      await ledger.close();
    }
  });

  it("a process running as a person is held to both agents' limits", async () => {
    const home = await folder();
    appendFileSync(path.join(home, 'lanes.toml'), LANES);
    await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku']);
    const files = path.join(tempDir(), 'files');
    mkdirSync(files, { recursive: true });
    writeFileSync(path.join(files, 'process.md'), '# Sweep\n');
    await ok(home, [
      'create',
      'process',
      'sweep',
      '--report-to',
      'you',
      '--messages',
      '--files',
      files,
      '--as',
      'ana',
    ]);
    await ok(home, ['limit', 'set', 'ana', 'allowed_lanes', 'claude-code/*']);
    await ok(home, ['limit', 'set', 'sweep', 'max_effort', 'medium']);
    const ledger = await core(home);
    try {
      const limits = await heldLimits(ledger, 'process:sweep');
      const keys = limits.map((limit): [string, string, LimitValue] => [
        limit.key,
        limit.on,
        limit.value,
      ]);
      expect(keys).toEqual([
        ['max_effort', 'process:sweep', 'medium'],
        ['allowed_lanes', 'person:ana', ['claude-code/*']],
      ]);
      const lane = checkLane({ lane: 'codex/luna', vendor: 'openai', assignee: limits });
      expect(outcome(lane)).toBe('refused by allowed_lanes on person:ana');
      expect(await heldLimits(ledger, 'bare')).toEqual([]);
    } finally {
      await ledger.close();
    }
  });
});

describe('every limit is opt-in (NFR-05, ADR-0009 §1)', () => {
  it('with no limit set, every check allows and a missing value is the loosest of all', () => {
    expect(
      checkLane({ lane: 'codex/luna', vendor: 'openai', assignee: [], assigner: [], project: [] }),
    ).toMatchObject({ allowed: true });
    expect(
      checkEffort({
        lane: 'codex/luna',
        asked: 'max',
        offered: ['low', 'high', 'max'],
        limits: [],
      }),
    ).toEqual({ allowed: true, used: 'max' });
    expect(checkCanAssign({ assigner: [], assignee: 'anyone' }).allowed).toBe(true);
    const chain = Array.from({ length: 40 }, (_, at) => ({ agent: `person:p${at}`, limits: [] }));
    expect(checkDepth(chain).allowed).toBe(true);
    const tree = new Map([['person:ana', new Set(['person:ana'])]]);
    const running = Array.from({ length: 50 }, (_, at) => ({
      task: `t${at}`,
      agent: 'person:ana',
    }));
    expect(
      checkParallel({ subjects: ['person:ana'], limits: [], trees: tree, running }).allowed,
    ).toBe(true);
    const budget = checkBudget({
      subjects: ['person:ana'],
      limits: [],
      trees: tree,
      pool: 'claude-plan',
      windows: [{ name: '5h', start: 0, size: 10 }],
      usage: [{ agent: 'person:ana', at: 1, amount: 1_000_000 }],
    });
    expect(budget.allowed).toBe(true);
    // Every key: no value is looser than any value it can take, so an empty key never narrows.
    const samples: [string, unknown][] = [
      ['allowed_lanes', ['claude-code/haiku']],
      ['max_effort', 'low'],
      ['can_assign', ['ana']],
      ['budget', 1],
      ['max_depth', 0],
      ['max_parallel', 1],
      ['can_create_persons', false],
      ['can_create_mods', false],
      ['disk_budget', '1MB'],
      ['allowed_sites', ['a.com']],
      ['allowed_vendors', ['openai']],
    ];
    for (const [key, raw] of samples) {
      const value = parseLimit(key, raw);
      expect(atMost(key, value, undefined), key).toBe(true);
      expect(atMost(key, undefined, value), key).toBe(false);
    }
  });
});
