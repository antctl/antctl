// P75 part 1: the faster reads give what the reads they replace gave. A run's end is found by its
// time and, when there's no row at that time, searched for; kept rows are read by a range of types;
// lists are read once for every agent or goal, with none, one and many of them, and with more ids
// than a statement takes variables; merge states are read once for a list of tasks.
import path from 'node:path';
// The one test that changes a row behind the ledger's back.
// eslint-disable-next-line no-restricted-imports
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { goalStatuses } from '../src/cli/goals-status.js';
import { FileError } from '../src/files/file-error.js';
import { readTextFile } from '../src/files/text.js';
import { grantsOf, holdingsOf, holds } from '../src/grants/grants.js';
import { ledgerFile } from '../src/home/home.js';
import {
  KEPT_EVENTS,
  MERGE_EVENTS,
  WORK_EVENTS,
  openLedger,
  type Ledger,
} from '../src/ledger/ledger.js';
import { limitsOf, treeLimits, treeLimitsOf } from '../src/limits/limits.js';
import { mergeLookup, mergeStateOf } from '../src/merge/state.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { addGoal, assign } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"
`;

/** More ids than SQLite's variable limit (32766). */
const TOO_MANY = Array.from({ length: 40_000 }, (_, i) => `person:nobody-${i}`);

async function withLedger<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

async function fleet(names: readonly string[]): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  for (const name of names) {
    const made = await cli(home, ['create', 'person', name, '--lane', 'claude-code/haiku']);
    expect(made.stderr).toBe('');
  }
  return home;
}

/** A run of `name`, outside every task, with a context row of `chars` and, when given, ended. */
async function wake(
  ledger: Ledger,
  name: string,
  chars: number,
  options: { credentials?: string[]; files?: string[] } = {},
): Promise<string> {
  const run = await ledger.startRun({
    kind: 'wake',
    agent: `person:${name}`,
    lane: 'claude-code/haiku',
    why: 'a test',
    effort: 'medium',
    ...(options.credentials ? { credentials: options.credentials } : {}),
  });
  await ledger.append({
    type: WORK_EVENTS.runContext,
    body: { run: run.id, size: { chars, tokens: chars / 4 }, files: [{ path: 'a.md' }] },
  });
  if (options.files) {
    await ledger.endRun(run.id, {
      reason: 'finished',
      detail: { files: options.files.map((file) => ({ path: file, change: 'changed' })) },
    });
  }
  return run.id;
}

describe("a run's end row (P75 point 1)", () => {
  it('is found by its time, and searched for when no row is at that time', async () => {
    const home = await fleet(['ana']);
    const [ended, other, live] = await withLedger(home, async (ledger) => [
      await wake(ledger, 'ana', 100, { files: ['one.ts'] }),
      await wake(ledger, 'ana', 100, { files: ['two.ts'] }),
      await wake(ledger, 'ana', 100),
    ]);
    const read = async (run: string) =>
      withLedger(home, async (ledger) => ({
        files: await ledger.runFiles(run),
        ending: await ledger.runEnding(run),
        body: await ledger.runEndBody(run),
      }));
    const before = await read(ended);
    expect(before.files).toEqual([{ path: 'one.ts', change: 'changed' }]);
    expect(before.body).toMatchObject({ run: ended, reason: 'finished' });
    expect((await read(other)).files).toEqual([{ path: 'two.ts', change: 'changed' }]);
    expect(await read(live)).toEqual({ files: undefined, ending: undefined, body: undefined });

    // The run's row says another time than its end row has: the same answers.
    const sql = new DatabaseSync(ledgerFile(home));
    sql.prepare('UPDATE runs SET ended_at = ? WHERE id = ?').run('2001-01-01T00:00:00Z', ended);
    sql.close();
    expect(await read(ended)).toEqual(before);
  });
});

describe('kept conversations (P75 point 2)', () => {
  it('are read from the rows whose type starts with kept., and no other', async () => {
    const home = await fleet(['ana']);
    await withLedger(home, async (ledger) => {
      expect(await ledger.kept()).toEqual([]);
      const { kept } = await ledger.turnOn({
        agent: 'person:ana',
        goal: null,
        project: null,
        until: 'off',
      });
      // Types on either side of the range.
      for (const type of ['kept', 'keptx.on', 'kept-on', 'kepz.on']) {
        await ledger.append({ type, body: { kept: kept.id } });
      }
      expect((await ledger.kept()).map((one) => [one.id, one.agent, one.state])).toEqual([
        [kept.id, 'person:ana', 'on'],
      ]);
      await ledger.sleepKept(kept);
      expect((await ledger.kept())[0]!.state).toBe('sleeping');
      expect((await ledger.history({ type: KEPT_EVENTS.slept })).length).toBe(1);
    });
  });
});

describe('one read for a whole list (P75 point 3)', () => {
  it('gives each agent its latest context and its credentials, with none, one and many', async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    await withLedger(home, async (ledger) => {
      expect(await ledger.latestContexts([])).toEqual(new Map());
      expect(await ledger.credentialUsesOf([])).toEqual(new Map());
      expect(await ledger.latestContext('person:ana')).toBeUndefined();

      await wake(ledger, 'ana', 100, { credentials: ['deploy'] });
      const second = await wake(ledger, 'ana', 200, { credentials: ['deploy', 'npm'] });
      const third = await wake(ledger, 'bo', 300);

      const all = ['person:ana', 'person:bo', 'person:cy'];
      const contexts = await ledger.latestContexts(all);
      expect([...contexts.keys()].sort()).toEqual(['person:ana', 'person:bo']);
      expect(contexts.get('person:ana')).toMatchObject({ run: second, size: { chars: 200 } });
      expect(contexts.get('person:bo')).toMatchObject({ run: third, size: { chars: 300 } });
      for (const agent of all) {
        expect(await ledger.latestContext(agent)).toEqual(contexts.get(agent));
      }

      const uses = await ledger.credentialUsesOf(all);
      expect(uses.get('person:ana')!.map((one) => [one.name, one.run])).toEqual([
        ['deploy', second],
        ['npm', second],
      ]);
      expect(uses.get('person:bo')).toEqual([]);
      expect(uses.get('person:cy')).toEqual([]);
      for (const agent of all) {
        expect(await ledger.credentialUses(agent)).toEqual(uses.get(agent));
      }

      const many = [...TOO_MANY, ...all];
      expect(await ledger.latestContexts(many)).toEqual(contexts);
      const manyUses = await ledger.credentialUsesOf(many);
      expect(manyUses.size).toBe(many.length);
      expect(manyUses.get('person:ana')).toEqual(uses.get('person:ana'));
    });
  });

  it('gives each agent its limits and grants as one read for it alone does', async () => {
    const home = await fleet(['ana', 'bo']);
    expect((await cli(home, ['limit', 'set', 'ana', 'max_effort', 'high'])).code).toBe(0);
    expect((await cli(home, ['grant', 'ana', 'credential', 'deploy'])).stderr).toBe('');
    // What ana creates is below ana: a tree-counted limit of hers holds for it.
    expect((await cli(home, ['limit', 'set', 'ana', 'max_parallel', '3'])).code).toBe(0);
    const asAna = await withLedger(home, async (ledger) => {
      const run = await wake(ledger, 'ana', 1);
      const identity = { run, task: null, runKind: 'wake', turn: 1, agent: 'person:ana' } as const;
      return { [RUN_TOKEN_ENV]: (await tokenForTurn(ledger, identity)).token };
    });
    const made = await cli(home, ['create', 'person', 'dee', '--lane', 'claude-code/haiku'], asAna);
    expect(made.stderr).toBe('');
    await withLedger(home, async (ledger) => {
      const refs = ['person:ana', 'person:bo', 'person:dee'];
      expect(await limitsOf(ledger, [])).toEqual(new Map());
      expect(await grantsOf(ledger, [])).toEqual(new Map());
      expect(await holdingsOf(ledger, [])).toEqual(new Map());
      const limits = await limitsOf(ledger, refs);
      expect(limits.get('person:ana')!.get('max_effort')?.value).toBe('high');

      const many = [...TOO_MANY, ...refs];
      const manyLimits = await limitsOf(ledger, many);
      expect(manyLimits.get('person:ana')).toEqual(limits.get('person:ana'));
      const holdings = await holdingsOf(ledger, many);
      expect(holdings.get('person:ana')!.own.map((one) => one.name)).toEqual(['deploy']);
      for (const ref of refs) expect(holdings.get(ref)).toEqual(await holds(ledger, ref));

      const trees = await treeLimitsOf(ledger, ['ana', 'bo', 'dee']);
      expect(trees.get('dee')!.map((one) => [one.key, one.on])).toEqual([
        ['max_parallel', 'person:ana'],
      ]);
      for (const name of ['ana', 'bo', 'dee']) {
        expect(trees.get(name)).toEqual(await treeLimits(ledger, name));
      }
      expect(await treeLimitsOf(ledger, [])).toEqual(new Map());
    });
  });

  it("gives each goal's tasks and plan version, with no goal, one and many", async () => {
    const home = await fleet(['ana']);
    await withLedger(home, async (ledger) => {
      expect(await ledger.goals()).toEqual([]);
      expect(await goalStatuses(ledger)).toEqual([]);
      expect(await ledger.latestPlanVersions()).toEqual(new Map());
    });
    for (const text of ['one', 'two', 'three']) await addGoal(home, [text]);
    const [first, then] = await withLedger(home, async (ledger) => ledger.goals());
    for (const goal of [first!, then!]) {
      const brief = ['--task', goal.text, '--done-when', 'it is done'];
      await assign(home, ['ana', '--goal', goal.id.slice(-8), ...brief]);
    }
    await withLedger(home, async (ledger) => {
      const [one] = await ledger.goals();
      await ledger.append({ type: 'plan.version', body: { goal: one!.id, version: 1 } });
      await ledger.append({ type: 'plan.version', body: { goal: one!.id, version: 2 } });

      const statuses = await goalStatuses(ledger);
      expect(statuses.map((goal) => [goal.text, goal.tasks, goal.planVersion])).toEqual([
        ['one', 1, 2],
        ['two', 1, null],
        ['three', 0, null],
      ]);
      for (const goal of await ledger.goals()) {
        expect(goal.state).toBe((await ledger.goal(goal.id))!.state);
        const status = statuses.find((each) => each.id === goal.id)!;
        expect(status.tasks).toBe((await ledger.tasks({ goal: goal.id })).length);
        expect(status.planVersion).toBe(
          (await ledger.planVersions(goal.id)).at(-1)?.version ?? null,
        );
      }
    });
  });

  it('gives each task the merge state its own read gives', async () => {
    const home = await fleet([]);
    await withLedger(home, async (ledger) => {
      expect(await mergeLookup(ledger)('t1')).toBeNull();
      const rows: [string, string][] = [
        [MERGE_EVENTS.merged, 't1'],
        [MERGE_EVENTS.merged, 't2'],
        [MERGE_EVENTS.undone, 't2'],
        [MERGE_EVENTS.merged, 't3'],
        [MERGE_EVENTS.undone, 't3'],
        [MERGE_EVENTS.merged, 't3'],
        [MERGE_EVENTS.undone, 't4'],
      ];
      for (const [type, task] of rows) await ledger.append({ type, body: { task } });
      const lookup = mergeLookup(ledger);
      const tasks = ['t1', 't2', 't3', 't4', 't5'];
      const found = await Promise.all(tasks.map(lookup));
      expect(found).toEqual(['merged', 'undone', 'merged', 'undone', null]);
      expect(await Promise.all(tasks.map((task) => mergeStateOf(ledger, task)))).toEqual(found);
    });
  });
});

describe('reading a text file (P75 point 3)', () => {
  it('reads a small and a large file alike, and fails on a folder or a missing one as before', async () => {
    const dir = tempDir();
    const small = path.join(dir, 'small.toml');
    const large = path.join(dir, 'large.toml');
    writeFileSync(small, 'a = 1\r\n');
    writeFileSync(large, 'x\r\n'.repeat(200_000));
    expect(await readTextFile(small)).toBe('a = 1\n');
    expect(await readTextFile(large)).toBe('x\n'.repeat(200_000));
    await expect(readTextFile(dir)).rejects.toMatchObject({ code: 'EISDIR' });
    const missing = readTextFile(path.join(dir, 'none.toml'));
    await expect(missing).rejects.toBeInstanceOf(FileError);
    await expect(missing).rejects.toThrow('the file is missing');
  });

  it.skipIf(process.platform === 'win32')('refuses a pipe without waiting on it', async () => {
    const pipe = path.join(tempDir(), 'pipe');
    execFileSync('mkfifo', [pipe]);
    await expect(readTextFile(pipe)).rejects.toThrow("it isn't a regular file");
    await expect(readTextFile(pipe)).rejects.toBeInstanceOf(FileError);
  });
});

describe('many files read one after another', () => {
  it('let everything else have its turn, so the helper goes on answering', async () => {
    const file = path.join(tempDir(), 'small.toml');
    writeFileSync(file, 'a = 1\n');
    let turns = 0;
    const others = setInterval(() => (turns += 1), 1);
    try {
      for (const until = performance.now() + 200; performance.now() < until;) {
        expect(await readTextFile(file)).toBe('a = 1\n');
      }
    } finally {
      clearInterval(others);
    }
    // Asked for all at once, they let the others in between too.
    let between = 0;
    const more = setInterval(() => (between += 1), 1);
    try {
      await Promise.all(Array.from({ length: 3_000 }, () => readTextFile(file)));
    } finally {
      clearInterval(more);
    }
    expect(between).toBeGreaterThan(1);
    // Every 10 ms or so; far fewer are enough here, for a machine that is busy with other tests.
    expect(turns).toBeGreaterThan(3);
  });
});
