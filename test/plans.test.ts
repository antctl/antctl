// P06 phase 2: `goal`, `plan` and `status <goal>` (FR-09.01, FR-09.02, FR-09.12, FR-09.14,
// FR-09.22, FR-12.17; ADR-0022 point 9; P06 points 0.2, 0.3 and 0.5): goals with their planners and
// priorities, plan versions matched by key, the assignment checks at once, and status's goals,
// goal view and filters.
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, type RunIdentity } from '../src/cli/caller.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import {
  CALL_EVENTS,
  LIMIT_EVENTS,
  PLAN_EVENTS,
  openLedger,
  type Ledger,
} from '../src/ledger/ledger.js';
import { itemText } from '../src/cli/inbox.js';
import { wakePrompt } from '../src/daemon/wake.js';
import { COMMAND, RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { tempDir } from './helpers.js';
import { cli, folder, type CliResult, projectFolder } from './work-helpers.js';

const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"

[lanes."codex/luna"]
tool = "codex"
model = "luna"
vendor = "openai"
pool = "codex-plan"
tier = "cheap"
`;

async function ok(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await cli(home, argv, env);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** A folder with two lanes and persons `names` on the first. */
async function fleet(names: string[] = ['ana', 'bo', 'cy']): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  for (const name of names) {
    await ok(home, ['create', 'person', name, '--lane', 'claude-code/haiku']);
  }
  return home;
}

async function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

/** A live wake run of `agent`, and its token's environment. */
async function runOf(home: string, agent: `person:${string}`): Promise<NodeJS.ProcessEnv> {
  const ledger = await core(home);
  try {
    const run = await ledger.startRun({
      kind: 'wake',
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent,
    });
    const identity: RunIdentity = { run: run.id, task: null, runKind: 'wake', turn: 1, agent };
    const { token } = await tokenForTurn(ledger, identity);
    return { [RUN_TOKEN_ENV]: token };
  } finally {
    await ledger.close();
  }
}

/** `goal add`'s goal id: its first line. */
async function addGoal(home: string, argv: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return (await ok(home, ['goal', 'add', ...argv], env)).split('\n')[0]!;
}

function planFile(text: string): string {
  const file = path.join(tempDir(), 'plan.toml');
  writeFileSync(file, text);
  return file;
}

function entry(key: string, to: string, extra = ''): string {
  return `[[task]]\nkey = "${key}"\nto = "${to}"\ntask = "Do ${key}"\ndone_when = "${key} works"\n${extra}\n`;
}

async function plan(
  home: string,
  goal: string,
  text: string,
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  return cli(home, ['plan', goal.slice(-8), '--file', planFile(text)], env);
}

describe('`antctl goal` (FR-09.01, FR-09.14, FR-09.22, P06 point 0.2)', () => {
  it("makes the creator the planner, or the person named within the creator's can_assign", async () => {
    const home = await fleet();
    const ana = await runOf(home, 'person:ana');
    const own = await addGoal(home, ['ship the api'], ana);
    const named = await addGoal(home, ['ship the docs', '--planner', 'bo'], ana);
    const yours = await addGoal(home, ['tidy up', '--priority', 'urgent']);
    const ledger = await core(home);
    try {
      expect(await ledger.goal(own)).toMatchObject({
        planner: 'person:ana',
        creator: 'person:ana',
        priority: 'normal',
        state: 'open',
      });
      expect((await ledger.goal(named))?.planner).toBe('person:bo');
      expect(await ledger.goal(yours)).toMatchObject({ planner: 'you', priority: 'urgent' });
    } finally {
      await ledger.close();
    }
    await ok(home, ['limit', 'set', 'ana', 'can_assign', 'bo']);
    const refused = await cli(home, ['goal', 'add', 'more', '--planner', 'cy'], ana);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain("cy isn't a person its assigner may give work to");
    const check = await core(home);
    try {
      expect((await check.history({ type: LIMIT_EVENTS.refused })).at(-1)?.body).toMatchObject({
        attempted: 'goal add --planner cy',
        key: 'can_assign',
      });
    } finally {
      await check.close();
    }
    expect((await cli(home, ['goal', 'add', 'x', '--planner', 'zed'])).code).toBe(EXIT.failed);
    expect((await cli(home, ['goal', 'add', 'x', '--priority', 'soon'])).code).toBe(EXIT.usage);
  });

  it("gives a process's goal its report_to as planner", async () => {
    const home = await fleet(['ana']);
    const flow = tempDir();
    writeFileSync(path.join(flow, 'process.md'), 'Check the build.\n');
    await ok(home, [
      'create',
      'process',
      'nightly',
      '--report-to',
      'ana',
      '--files',
      flow,
      '--schedule',
      '0 3 * * *',
    ]);
    const ledger = await core(home);
    let env: NodeJS.ProcessEnv;
    try {
      const task = await ledger.createTask({
        kind: 'check',
        title: 't',
        lane: 'claude-code/haiku',
      });
      const run = await ledger.startRun({
        task: task.id,
        kind: 'process',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'process:nightly',
      });
      const identity: RunIdentity = {
        run: run.id,
        task: task.id,
        runKind: 'process',
        turn: 1,
        agent: 'process:nightly',
      };
      env = { [RUN_TOKEN_ENV]: (await tokenForTurn(ledger, identity)).token };
    } finally {
      await ledger.close();
    }
    const goal = await addGoal(home, ['fix the build'], env);
    const check = await core(home);
    try {
      expect(await check.goal(goal)).toMatchObject({
        creator: 'process:nightly',
        planner: 'person:ana',
      });
    } finally {
      await check.close();
    }
  });

  it('wakes a planner other than its creator for the new goal (FR-09.22, FR-09.25)', async () => {
    const home = await fleet(['ana', 'bo']);
    const ana = await runOf(home, 'person:ana');
    const forBo = await addGoal(home, ['ship the docs', '--planner', 'bo']);
    const anas = await addGoal(home, ['ship the api'], ana);
    const yours = await addGoal(home, ['tidy up']);
    const byAna = await addGoal(home, ['write the notes', '--planner', 'bo'], ana);
    const ledger = await core(home);
    try {
      const items = await ledger.inbox('person:bo');
      expect(items.map((item) => item.goal).sort()).toEqual([forBo, byAna].sort());
      expect(items.every((item) => item.kind === 'notice')).toBe(true);
      expect(items.find((item) => item.goal === forBo)?.sender).toBe('you');
      expect(items.find((item) => item.goal === byAna)?.sender).toBe('person:ana');
      // The goal's creator isn't told of its own goal.
      expect(await ledger.inbox('person:ana')).toEqual([]);
      expect((await ledger.inbox('you')).some((item) => [anas, yours].includes(item.goal!))).toBe(
        false,
      );
      const item = items.find((one) => one.goal === forBo)!;
      expect(await itemText(ledger, item)).toBe(
        `new goal ${forBo.slice(-8)} for you to plan: ship the docs (write its plan with \`${COMMAND} plan ${forBo.slice(-8)} --file <plan.toml>\`)`,
      );
      const prompt = await wakePrompt(ledger, {
        person: 'bo',
        goal: (await ledger.goal(forBo))!,
        items: [item],
        priority: 'normal',
        oldest: item.createdAt,
      });
      expect(prompt).toContain(
        `You plan this goal and it has no plan yet. Write one with \`${COMMAND} plan ${forBo.slice(-8)} --file <plan.toml>\`.`,
      );
    } finally {
      await ledger.close();
    }
    // Bo's own items show in its inbox, as an agent reads it.
    const bo = await runOf(home, 'person:bo');
    expect(await ok(home, ['inbox'], bo)).toContain('for you to plan: ship the docs');
  });

  it("keeps another's goal's priority yours only, and closes goals by their rules", async () => {
    const home = await fleet();
    const ana = await runOf(home, 'person:ana');
    const bo = await runOf(home, 'person:bo');
    const goal = await addGoal(home, ['ship it'], ana);
    const short = goal.slice(-8);
    const refused = await cli(home, ['goal', short, 'priority', 'urgent'], bo);
    expect(refused.code).toBe(EXIT.refused);
    expect(await ok(home, ['goal', short, 'priority', 'low'], ana)).toContain('priority low');
    expect(await ok(home, ['goal', short, 'priority', 'urgent'])).toContain('priority urgent');
    const ledger = await core(home);
    try {
      const rows = await ledger.history({ type: CALL_EVENTS.refused });
      expect(rows.at(-1)?.body).toMatchObject({ command: `goal ${goal} priority` });
    } finally {
      await ledger.close();
    }
    // Bo neither plans nor created it.
    expect((await cli(home, ['goal', short, 'cancel'], bo)).code).toBe(EXIT.refused);
    expect(await plan(home, goal, entry('one', 'bo'), ana)).toMatchObject({ code: 0 });
    const done = await cli(home, ['goal', short, 'done'], ana);
    expect(done.code).toBe(EXIT.refused);
    expect(done.stderr).toContain('1 open task');
    const cancelled = await ok(home, ['goal', short, 'cancel', '--why', 'not needed'], ana);
    expect(cancelled).toContain('is cancelled');
    expect(cancelled).toContain('cancelled 1 open task(s)');
    const second = await addGoal(home, ['nothing to do']);
    expect(await ok(home, ['goal', second.slice(-8), 'done'])).toContain('is done');
    expect((await cli(home, ['goal', second.slice(-8), 'cancel'])).code).toBe(EXIT.refused);
  });
});

describe('`antctl plan` (FR-09.02, ADR-0022 point 9, P06 points 0.3 and 0.5)', () => {
  it('creates the tasks, assigned by the planner, and matches later versions by key', async () => {
    const home = await fleet();
    const ana = await runOf(home, 'person:ana');
    const goal = await addGoal(home, ['ship the api'], ana);
    const first = await plan(
      home,
      goal,
      [
        entry('db', 'bo', 'kind = "schema"'),
        entry('api', 'cy', 'waits_for = ["db"]\neffort = "high"'),
        entry('docs', 'bare', 'lane = "codex/luna"\n[task.parts]\nAudience = "users"'),
      ].join(''),
      ana,
    );
    expect(first.stderr).toBe('');
    expect(first.stdout).toContain('plan version 1 of goal');
    const ledger = await core(home);
    let ids: Record<string, string>;
    try {
      const tasks = await ledger.tasks({ goal });
      expect(tasks).toHaveLength(3);
      expect(new Set(tasks.map((task) => task.assigner))).toEqual(new Set(['person:ana']));
      const version = (await ledger.planVersions(goal))[0]!;
      ids = version.tasks;
      expect(await ledger.task(ids.api!)).toMatchObject({
        owner: 'person:cy',
        lane: 'claude-code/haiku',
        effort: 'high',
        waitsFor: [ids.db],
        chain: ['person:ana'],
        key: 'api',
      });
      expect(await ledger.task(ids.docs!)).toMatchObject({ owner: 'bare:codex/luna' });
      expect((await ledger.task(ids.db!))?.kind).toBe('schema');
      const created = (await ledger.history({ type: 'task.created' })).find(
        (row) => (row.body as { task: string }).task === ids.docs,
      );
      expect(created?.body).toMatchObject({
        brief: { task: 'Do docs', done_when: 'docs works', parts: { Audience: 'users' } },
      });
      expect((await ledger.goal(goal))?.state).toBe('in-progress');
      // db runs; then a version leaves out docs (never ran) and keeps the rest.
      const run = await ledger.startRun({
        task: ids.db!,
        kind: 'task',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'person:bo',
      });
      await ledger.endRun(run.id, { reason: 'stuck', task: 'awaiting-assigner' });
    } finally {
      await ledger.close();
    }
    const second = await plan(
      home,
      goal,
      [
        entry('db', 'bo', 'kind = "schema"'),
        entry('api', 'cy', 'waits_for = ["db"]\neffort = "high"'),
      ].join(''),
      ana,
    );
    expect(second.stderr).toBe('');
    expect(second.stdout).toContain('plan version 2');
    expect(second.stdout).toContain('dropped docs');
    expect(second.stdout).toContain('kept db, api');
    expect(second.stdout).not.toContain('added');
    // Changing db, which ran, is refused, naming every bad entry.
    const third = await plan(
      home,
      goal,
      [
        entry('db', 'cy'),
        entry('api', 'cy', 'waits_for = ["db"]\neffort = "max"\nlane = "nowhere"'),
      ].join(''),
      ana,
    );
    expect(third.code).toBe(EXIT.refused);
    expect(third.stderr).toContain('task db: it has had a run, so it must appear unchanged');
    expect(third.stderr).toContain("task api: there's no lane nowhere in lanes.toml");
    // Changing api, which never ran, makes it again.
    const fourth = await plan(
      home,
      goal,
      [entry('db', 'bo', 'kind = "schema"'), entry('api', 'nobody', 'waits_for = ["db"]')].join(''),
      ana,
    );
    expect(fourth.code).toBe(EXIT.refused);
    expect(fourth.stderr).toContain("there's no person nobody");
    const fifth = await plan(
      home,
      goal,
      [entry('db', 'bo', 'kind = "schema"'), entry('api', 'bo', 'waits_for = ["db"]')].join(''),
      ana,
    );
    expect(fifth.stdout).toContain('plan version 3');
    expect(fifth.stdout).toContain('added api');
    expect(fifth.stdout).toContain('dropped api');
    const after = await core(home);
    try {
      expect((await after.task(ids.docs!))?.state).toBe('dropped');
      expect((await after.task(ids.api!))?.state).toBe('dropped');
      const versions = await after.planVersions(goal);
      expect(versions.map((one) => one.version)).toEqual([1, 2, 3]);
      expect(versions[0]!.text).toContain('key = "docs"');
      expect((await after.task(versions[2]!.tasks.api!))?.owner).toBe('person:bo');
      const refused = await after.history({ type: CALL_EVENTS.refused });
      expect(refused.at(-1)?.body).toMatchObject({ command: `plan ${goal}` });
      expect((await after.history({ type: PLAN_EVENTS.version })).length).toBe(3);
    } finally {
      await after.close();
    }
  });

  it("refuses a loop, someone else's plan, and a limit, recorded", async () => {
    const home = await fleet();
    const ana = await runOf(home, 'person:ana');
    const bo = await runOf(home, 'person:bo');
    const goal = await addGoal(home, ['g'], ana);
    const loop = await plan(
      home,
      goal,
      entry('a', 'bo', 'waits_for = ["b"]') + entry('b', 'cy', 'waits_for = ["a"]'),
      ana,
    );
    expect(loop.code).toBe(EXIT.refused);
    expect(loop.stderr).toContain('a waits for b waits for a');
    const other = await plan(home, goal, entry('a', 'cy'), bo);
    expect(other.code).toBe(EXIT.refused);
    expect(other.stderr).toContain('only goal');
    await ok(home, ['limit', 'set', 'cy', 'allowed_lanes', 'claude-code/*']);
    const lane = await plan(home, goal, entry('a', 'cy', 'lane = "codex/luna"'), ana);
    expect(lane.code).toBe(EXIT.refused);
    expect(lane.stderr).toContain("lane codex/luna isn't one the assignee may use");
    const bad = await plan(home, goal, '[[task]]\nkey = "a"\nto = "bo"\ntask = "x"\n');
    expect(bad.code).toBe(EXIT.failed);
    expect(bad.stderr).toContain('done_when');
    // You may write the plan of a goal someone else plans; its planner is still the assigner.
    expect((await plan(home, goal, entry('a', 'bo'))).code).toBe(0);
    const ledger = await core(home);
    try {
      expect((await ledger.tasks({ goal }))[0]?.assigner).toBe('person:ana');
      const limits = await ledger.history({ type: LIMIT_EVENTS.refused });
      expect(limits.at(-1)?.body).toMatchObject({
        key: 'allowed_lanes',
        attempted: `plan ${goal} task a`,
      });
    } finally {
      await ledger.close();
    }
  });
});

describe('`antctl status` for goals (FR-12.17)', () => {
  it('lists goals, shows one with its plan versions, and filters tasks', async () => {
    const home = await fleet();
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    const acme = await addGoal(home, ['ship acme', '--project', 'acme', '--priority', 'urgent']);
    const other = await addGoal(home, ['something else']);
    expect((await plan(home, acme, entry('one', 'ana') + entry('two', 'bo'))).code).toBe(0);
    expect((await plan(home, other, entry('three', 'cy'))).code).toBe(0);
    const ledger = await core(home);
    let one: string;
    try {
      const tasks = await ledger.tasks({ goal: acme });
      one = tasks.find((task) => task.key === 'one')!.id;
      const run = await ledger.startRun({
        task: one,
        kind: 'task',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'person:ana',
      });
      await ledger.endRun(run.id, { reason: 'waiting', task: 'waiting-decision' });
      const three = (await ledger.tasks({ goal: other }))[0]!;
      const run3 = await ledger.startRun({
        task: three.id,
        kind: 'task',
        lane: 'claude-code/haiku',
        why: 'test',
        effort: 'low',
        agent: 'person:cy',
      });
      await ledger.endRun(run3.id, { reason: 'waiting', task: 'waiting-decision' });
    } finally {
      await ledger.close();
    }
    const overview = await ok(home, ['status', '--all']);
    // Priority and planner are behind --lanes (P30 point 3); --all adds when it was given.
    expect(overview).toMatch(new RegExp(`${acme.slice(-8)}\\s+in-progress\\s+acme\\s+2 of 2`));
    expect(await ok(home, ['status', '--lanes'])).toMatch(
      new RegExp(`${acme.slice(-8)}\\s+in-progress\\s+urgent\\s+you\\s+acme\\s+2 of 2`),
    );
    const filtered = await ok(home, ['status', '--project', 'acme', '--state', 'waiting-decision']);
    expect(filtered).toContain(one.slice(-8));
    expect(filtered).toContain('1 task(s)');
    expect(await ok(home, ['status', '--person', 'bo', '--state', 'queued'])).toContain(
      '1 task(s)',
    );
    expect(await ok(home, ['status', '--since', '1d', '--goal', other.slice(-8)])).toContain(
      '1 task(s)',
    );
    expect(await ok(home, ['status', '--since', '2999-01-01'])).toContain('no task matches');
    expect((await cli(home, ['status', '--state', 'sleeping'])).code).toBe(EXIT.usage);
    // A second version, and the first still readable.
    expect((await plan(home, acme, entry('one', 'ana'))).code).toBe(0);
    const view = await ok(home, ['status', acme.slice(-8)]);
    expect(view).toContain('plan version 2, the current one');
    expect(view).toContain('dropped two');
    expect(view).toMatch(/one\s+\S+\s+person:ana\s+waiting-decision/);
    const earlier = await ok(home, ['status', acme.slice(-8), '--plan-version', '1']);
    expect(earlier).toContain('plan version 1 of 2');
    expect(earlier).toMatch(/two\s+\S+\s+person:bo\s+dropped/);
    expect((await cli(home, ['status', acme.slice(-8), '--plan-version', '3'])).code).toBe(
      EXIT.usage,
    );
    const json = JSON.parse(await ok(home, ['status', '--full', '--json'])) as { goals: unknown[] };
    expect(json.goals).toHaveLength(2);
  });
});
