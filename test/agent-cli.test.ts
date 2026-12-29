// The command line for agents and people reading results (R05 decision 7, M8, M9, M10, m6):
// `antctl wait` (FR-12.31), `task <id>` with the worker's report, the lane used and the cost
// (FR-09.31, FR-13.22), `--json` on every command (FR-15.27), one inbox item per event with its
// actions as data (FR-12.20, FR-17.30), a code task's outputs (FR-12.18) and a readable `ledger`.
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import type { CommandSpec } from '../src/cli/context.js';
import { COMMANDS } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { LEASES, QUOTA_EVENTS, WORKTREE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { recordReport } from '../src/runs/runner.js';
import { addGoal, assign, fleet, ok, withCore } from './goal-helpers.js';
import { cli, projectFolder } from './work-helpers.js';

const HAIKU = 'claude-code/haiku';

/** An inbox item as `inbox --json` gives it. */
interface Item {
  id: string;
  task: string | null;
  text: string;
  answer: string;
  command: string;
  actions: { id: string; argv: string[] }[];
  folded: string[];
}
const LUNA = 'codex/luna';

/** A bare task asked on haiku, in its own goal; its id and its goal's. */
async function bareTask(
  home: string,
  text = 'write the notes',
): Promise<{ task: string; goal: string }> {
  const goal = await addGoal(home, [`goal for ${text}`]);
  const task = await assign(home, [
    '--bare',
    '--lane',
    HAIKU,
    '--goal',
    goal.slice(-8),
    '--task',
    text,
    '--done-when',
    'it is written',
  ]);
  return { task, goal };
}

/** A run of `task` on `lane` that reports done with SUMMARY.md and spends a cent. */
async function doneRun(ledger: Ledger, task: string, lane: string): Promise<string> {
  const core = ledger.as(coreCaller());
  const run = await core.startRun({
    task,
    lane,
    kind: 'task',
    agent: 'bare',
    why: 'test',
    effort: 'low',
  });
  await recordReport(
    ledger,
    { run: run.id, task, runKind: 'task', turn: 1, agent: 'bare' },
    {
      status: 'done',
      summary: 'wrote the notes',
      outputs: [{ type: 'file', value: 'SUMMARY.md' }],
      unsure: 'none',
      next: 'none',
    },
    'command',
  );
  await core.append({
    type: QUOTA_EVENTS.usage,
    body: {
      run: run.id,
      task,
      lane,
      pool: lane === HAIKU ? 'claude-plan' : 'codex-plan',
      unit: 'tokens',
      source: 'reported',
      amounts: { input: 1_000, output: 200, cost_usd: 0.0123 },
    },
  });
  await core.endRun(run.id, { reason: 'report', task: 'done' });
  return run.id;
}

/** Every command and subcommand, with its path. */
function walk(
  specs: readonly CommandSpec[],
  path: string[] = [],
): { spec: CommandSpec; path: string[] }[] {
  return specs.flatMap((spec) => [
    { spec, path: [...path, spec.name] },
    ...walk(spec.subcommands ?? [], [...path, spec.name]),
  ]);
}

describe('antctl task and wait show the result (FR-09.31, FR-12.31, FR-13.22)', () => {
  it("shows the worker's report, the lane used beside the lane asked, and the tokens", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, (ledger) => doneRun(ledger, task, LUNA));
    const shown = await ok(home, ['task', task.slice(-8)]);
    expect(shown).toContain('STATUS: done');
    expect(shown).toContain('SUMMARY: wrote the notes');
    expect(shown).toContain('file SUMMARY.md');
    expect(shown).toContain('UNSURE: none');
    expect(shown).toContain('NEXT: none');
    expect(shown).toContain(`on ${LUNA} (asked for ${HAIKU})`);
    expect(shown).toContain('1.2k tokens');
    const json = JSON.parse(await ok(home, ['task', task.slice(-8), '--json'])) as {
      outputs: { type: string; value: string }[];
      runs: { cost: { tokens: number } }[];
    };
    expect(json).toMatchObject({
      task,
      state: 'done',
      outcome: 'done',
      lane: HAIKU,
      report: { status: 'done', summary: 'wrote the notes' },
      runs: [{ lane: LUNA, asked: HAIKU }],
      cost: { text: '1.2k tokens' },
    });
    expect(json.outputs[0]).toMatchObject({ type: 'file', value: 'SUMMARY.md' });
    expect(json.runs[0]!.cost.tokens).toBe(1_200);
  });

  it('wait exits 0 on a done task with its state, summary, outputs, lane and cost', async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, (ledger) => doneRun(ledger, task, HAIKU));
    const result = await cli(home, ['wait', task.slice(-8), '--json']);
    expect(result.code).toBe(EXIT.ok);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'done',
      timedOut: false,
      state: 'done',
      summary: 'wrote the notes',
      cost: '1.2k tokens',
      outputs: [{ name: 'SUMMARY.md', where: 'no longer on disk' }],
    });
    // The short result has the id and short id; --full also names the model used (P30 point 7).
    expect(JSON.parse(result.stdout)).toMatchObject({ id: task, shortId: task.slice(-8) });
    const full = await cli(home, ['wait', task.slice(-8), '--json', '--full']);
    expect(JSON.parse(full.stdout)).toMatchObject({
      laneUsed: HAIKU,
      cost: { text: '1.2k tokens' },
      outputs: [{ type: 'file', value: 'SUMMARY.md' }],
    });
    const text = await cli(home, ['wait', task.slice(-8)]);
    expect(text.code).toBe(EXIT.ok);
    expect(text.stdout).toContain('SUMMARY: wrote the notes');
  });

  it("wait on a queued task with no daemon says it won't start at once, and exits 1 (P19 point 12)", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    const started = Date.now();
    const result = await cli(home, [
      'wait',
      task.slice(-8),
      '--timeout',
      '30s',
      '--every',
      '200ms',
      '--json',
    ]);
    // It doesn't sit until the timeout: nothing can run the task, so it fails right away.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.code).toBe(EXIT.failed);
    expect(result.stderr).toContain("won't start: no background helper is running");
    expect(result.stderr).toContain('daemon --detach');
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'not-starting',
      state: 'queued',
    });
  });

  it('wait returns when the task finishes meanwhile, and on a goal when its last task is final', async () => {
    const home = await fleet(['ana']);
    const { task, goal } = await bareTask(home);
    // A daemon is up (its lease is held by this live process), so the queued task isn't stuck.
    await withCore(home, (ledger) => ledger.takeLease(LEASES.daemon));
    const waiting = cli(home, [
      'wait',
      goal.slice(-8),
      '--every',
      '100ms',
      '--timeout',
      '20s',
      '--json',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await withCore(home, (ledger) => doneRun(ledger, task, HAIKU));
    const result = await waiting;
    expect(result.code).toBe(EXIT.ok);
    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'goal',
      outcome: 'done',
      tasks: [{ id: task, state: 'done', summary: 'wrote the notes' }],
    });
  });

  it('wait stops when a task needs its assigner, exiting 1', async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, async (ledger) => {
      const core = ledger.as(coreCaller());
      const run = await core.startRun({
        task,
        lane: HAIKU,
        kind: 'task',
        agent: 'bare',
        why: 't',
        effort: 'low',
      });
      await core.endRun(run.id, { reason: 'stuck', task: 'awaiting-assigner' });
    });
    const result = await cli(home, ['wait', task.slice(-8), '--json']);
    expect(result.code).toBe(EXIT.failed);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'needs-you',
      state: 'awaiting-assigner',
    });
  });
});

describe('--json on every command (FR-15.27)', () => {
  it("every read command's --json parses, and so does a failure's", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, (ledger) => doneRun(ledger, task, HAIKU));
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    const reads = walk(COMMANDS).filter(({ spec }) =>
      typeof spec.reads === 'function' ? spec.reads([], {}) : spec.reads === true,
    );
    expect(reads.length).toBeGreaterThan(8);
    const bad: string[] = [];
    for (const { path } of reads) {
      const argv = path.join(' ') === 'project show' ? [...path, 'acme'] : path;
      const result = await cli(home, [...argv, '--json']);
      try {
        JSON.parse(result.stdout);
      } catch {
        bad.push(`${argv.join(' ')} (exit ${result.code}): ${result.stdout.slice(0, 120)}`);
      }
    }
    expect(bad).toEqual([]);
    // The commands people read results with, with their arguments.
    for (const argv of [
      ['task', task.slice(-8)],
      ['outputs', task.slice(-8)],
      ['watch', task.slice(-8), '--last', '5'],
      ['history'],
      ['stats', '--tokens'],
      ['message', 'ana', 'hello'],
      ['goal', 'add', 'another goal'],
    ]) {
      const result = await cli(home, [...argv, '--json']);
      expect(() => JSON.parse(result.stdout), `${argv.join(' ')}: ${result.stdout}`).not.toThrow();
    }
    const failed = await cli(home, ['task', 'nosuchtask', '--json']);
    expect(failed.code).toBe(EXIT.failed);
    expect(JSON.parse(failed.stdout)).toMatchObject({ error: 'failed', exit: EXIT.failed });
    const usage = await cli(home, ['task', '--json']);
    expect(usage.code).toBe(EXIT.usage);
    expect(JSON.parse(usage.stdout)).toMatchObject({ error: 'usage', exit: EXIT.usage });
  });
});

describe('the inbox: one item per event, its actions as data (FR-12.20, FR-17.30)', () => {
  it("folds a task's notice into its report, offers its decisions, and a decision clears it", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, async (ledger) => {
      const core = ledger.as(coreCaller());
      const run = await core.startRun({
        task,
        lane: HAIKU,
        kind: 'task',
        agent: 'bare',
        why: 't',
        effort: 'low',
      });
      await recordReport(
        ledger,
        { run: run.id, task, runKind: 'task', turn: 1, agent: 'bare' },
        { status: 'failed', summary: 'could not', outputs: [], unsure: 'none', next: 'none' },
        'command',
      );
      await core.endRun(run.id, { reason: 'report', task: 'awaiting-assigner' });
    });
    const items = JSON.parse(await ok(home, ['inbox', '--json'])) as Item[];
    const mine = items.filter((one) => one.task === task);
    expect(mine).toHaveLength(1);
    const item = mine[0]!;
    expect(item.text).not.toMatch(/antctl/);
    expect(item.answer).not.toMatch(/antctl/);
    expect(item.command).toContain(`task ${task.slice(-8)}`);
    expect(item.actions.map((one: { id: string }) => one.id)).toEqual([
      'retry',
      'accept',
      'fail',
      'drop',
      'show',
      'dismiss',
    ]);
    expect(item.actions[0]!.argv).toEqual(['task', task, 'retry']);
    await ok(home, ['task', task.slice(-8), 'accept']);
    const after = JSON.parse(await ok(home, ['inbox', '--json'])) as Item[];
    expect(after.filter((one) => one.task === task)).toEqual([]);
  });

  it("shows a done task's report and the notice that its goal has no open task as one item", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, (ledger) => doneRun(ledger, task, HAIKU));
    const all = await withCore(home, async (ledger) =>
      (await ledger.inbox('you')).filter((one) => one.task === task),
    );
    expect(all.length).toBeGreaterThan(1);
    const items = JSON.parse(await ok(home, ['inbox', '--json'])) as Item[];
    const mine = items.filter((one) => one.task === task);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.folded.length).toBe(all.length - 1);
    await ok(home, ['inbox', 'dismiss', mine[0]!.id.slice(-8)]);
    const left = await withCore(home, async (ledger) =>
      (await ledger.inbox('you')).filter((one) => one.task === task),
    );
    expect(left).toEqual([]);
  });
});

describe("a code task's outputs and a readable ledger (FR-12.18, R05 m6)", () => {
  it("lists a task's worktree and branch, never nothing", async () => {
    const home = await fleet(['ana']);
    const { task } = await bareTask(home);
    await withCore(home, async (ledger) => {
      const core = ledger.as(coreCaller());
      await core.recordWorktree(WORKTREE_EVENTS.created, {
        path: `work/acme/t/${task.slice(-8)}`,
        project: 'acme',
        kind: 'task',
        agent: 'bare',
        task,
        branch: `antctl/bare/${task.slice(-8)}`,
        base: null,
        repo: home,
      });
      const run = await core.startRun({
        task,
        lane: HAIKU,
        kind: 'task',
        agent: 'bare',
        why: 't',
        effort: 'low',
      });
      await core.endRun(run.id, { reason: 'finished', task: 'awaiting-assigner' });
    });
    const listed = await ok(home, ['outputs', task.slice(-8)]);
    expect(listed).not.toContain('no outputs');
    expect(listed).toContain(`worktree work/acme/t/${task.slice(-8)}`);
    expect(listed).toContain(`branch antctl/bare/${task.slice(-8)}`);
  });

  it('prints one plain line per row by default, the rows whole with --json', async () => {
    const home = await fleet(['ana']);
    await addGoal(home, [
      'a goal with a long text that goes on and on and on, well past what a line holds',
    ]);
    const text = await ok(home, ['ledger', '--type', 'goal.created']);
    expect(text).not.toContain('{"');
    expect(text).toMatch(/goal\.created .*text="a goal with a long text.*…"/);
    const rows = JSON.parse(
      await ok(home, ['ledger', '--type', 'goal.created', '--json']),
    ) as unknown[];
    expect(rows).toHaveLength(1);
  });
});
