// P33: messages to runs (FR-10.27, FR-12.17; ADR-0024 "Messages to runs"): `message --run` and
// `--all` write one item per run, each with its own delivery state; a live run takes its copy as
// its next turn; a copy for a run that ended goes to its task's next run or wakes its recipient,
// and the sender is told; your inbox leaves out what still goes to a run; a message from a run
// shows that run; `status` lists the live runs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanWakes, wakePrompt } from '../src/daemon/wake.js';
import { EXIT } from '../src/errors.js';
import { ModHost } from '../src/host/client.js';
import { INBOX_EVENTS, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { howToAnswer } from '../src/cli/inbox.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { runDirs } from '../src/runs/folder.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { checkReport } from '../src/reports/report.js';
import { addFakeTool } from './fake-adapter.js';
import {
  addGoal,
  assign,
  core,
  fleet,
  liveRun,
  ok,
  withCore,
  type LiveRun,
} from './goal-helpers.js';
import { cli, folder } from './work-helpers.js';

const short = (id: string): string => id.slice(-8);

/** A goal's task for `to`, titled `title`, and a live run of it. */
async function taskRun(
  home: string,
  to: string,
  goal: string,
  title: string,
): Promise<{ task: string; run: LiveRun }> {
  const task = await assign(home, [
    to,
    '--goal',
    short(goal),
    '--task',
    title,
    '--done-when',
    'it is done',
  ]);
  return { task, run: await liveRun(home, `person:${to}`, { task }) };
}

/** Ends `run` with `reason`, its task moved as ADR-0022's table says. */
async function end(home: string, run: LiveRun, reason: EndReason): Promise<void> {
  await withCore(home, async (ledger) => {
    const row = (await ledger.run(run.run))!;
    const reported = await ledger.report(run.run);
    const task = await endTask(ledger, row, reason, {
      report: reported
        ? { status: reported.status as 'done', outputs: reported.outputs }
        : undefined,
      interruptionsInARow: 2,
    });
    await ledger.endRun(run.run, { reason, ...(task ? { task } : {}) });
  });
}

/** Hands in a `done` report for `run`. */
async function finish(home: string, run: LiveRun): Promise<void> {
  const checked = checkReport({
    status: 'done',
    summary: 'did it',
    outputs: 'none',
    unsure: 'none',
    next: 'none',
  });
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  await withCore(home, (ledger) => recordReport(ledger, run.identity, checked.report, 'command'));
}

/** `message --run <runs> <text>` as `env`'s caller (you by default); its parsed `--json`. */
async function sendTo(
  home: string,
  runs: string[],
  text: string,
  env: NodeJS.ProcessEnv = {},
): Promise<{
  message: string | null;
  copies: { run: string; item: string; route: string | null; passedOn: boolean }[];
}> {
  return JSON.parse(
    await ok(home, ['message', '--run', runs.map(short).join(','), text, '--json'], env),
  ) as never;
}

const sentRows = (home: string): Promise<number> =>
  withCore(home, async (ledger) => (await ledger.history({ type: INBOX_EVENTS.message })).length);

describe('messages to runs (FR-10.27, P33 points 1 and 2)', () => {
  it('--run <a> with two live runs of one person: only run a reads it', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'ana', goal, 'second job');
    const sent = await sendTo(home, [a.run.run], 'hold on');
    expect(sent.copies).toHaveLength(1);
    await withCore(home, async (ledger) => {
      expect((await ledger.itemsForRun(a.run.run)).map((item) => item.id)).toEqual([
        sent.copies[0]!.item,
      ]);
      expect(await ledger.itemsForRun(b.run.run)).toEqual([]);
      // A live run's item isn't its task's to read yet, and no daemon reader takes it.
      expect(await ledger.itemsForTask(a.task)).toEqual([]);
      expect(await ledger.itemGoesWithRun(sent.copies[0]!.item)).toBe(true);
      const item = (await ledger.inboxItem(sent.copies[0]!.item))!;
      expect(item).toMatchObject({
        route: 'run',
        toRun: a.run.run,
        recipient: 'person:ana',
        task: a.task,
      });
    });
    // The plain line names the run, its person and task.
    const text = await ok(home, ['message', '--run', short(b.run.run), 'and you']);
    expect(text).toContain(`to run ${short(b.run.run)} (ana, task ${short(b.task)}): with the run`);
  });

  it("a message from one of a person's runs to another of its runs isn't settled by scanWakes", async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'ana', goal, 'second job');
    const sent = await sendTo(home, [b.run.run], 'ping from a', a.run.env);
    await withCore(home, async (ledger) => {
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      expect(scan.settled).not.toContain(sent.copies[0]!.item);
      expect(scan.ready).toEqual([]);
      expect((await ledger.itemsForRun(b.run.run)).map((item) => item.id)).toEqual([
        sent.copies[0]!.item,
      ]);
    });
  });

  it('--run <a>,<b>,<a>: two items, each with its own state', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'bo', goal, 'second job');
    const out = JSON.parse(
      await ok(home, [
        'message',
        '--run',
        `${short(a.run.run)},${short(b.run.run)},${short(a.run.run)}`,
        'x',
        '--json',
      ]),
    ) as { message: string; copies: { run: string; item: string }[] };
    expect(out.copies.map((copy) => copy.run)).toEqual([a.run.run, b.run.run]);
    expect(new Set(out.copies.map((copy) => copy.item)).size).toBe(2);
    await withCore(home, async (ledger) => {
      await ledger.deliverItems(a.run.run, [out.copies[0]!.item]);
      expect((await ledger.inboxItem(out.copies[0]!.item))?.state).toBe('delivered');
      expect((await ledger.inboxItem(out.copies[1]!.item))?.state).toBe('pending');
      expect(await ledger.itemsForRun(a.run.run)).toEqual([]);
      expect(await ledger.itemsForRun(b.run.run)).toHaveLength(1);
    });
  });

  it('--all --goal g reaches every live run of g, a wake run included, and no other', async () => {
    const home = await fleet(['ana', 'bo', 'cy']);
    const g = await addGoal(home, ['goal g']);
    const other = await addGoal(home, ['another goal']);
    const a = await taskRun(home, 'ana', g, 'in g');
    const b = await taskRun(home, 'bo', g, 'also in g');
    const c = await taskRun(home, 'cy', other, 'elsewhere');
    const wake = await liveRun(home, 'person:ana');
    const elsewhere = await liveRun(home, 'person:bo');
    await withCore(home, async (ledger) => {
      await ledger.append({ type: WORK_EVENTS.runContext, body: { run: wake.run, goal: g } });
      await ledger.append({
        type: WORK_EVENTS.runContext,
        body: { run: elsewhere.run, goal: other },
      });
    });
    const out = JSON.parse(
      await ok(home, ['message', '--all', '--goal', short(g), 'all hands', '--json']),
    ) as { message: string; copies: { run: string }[] };
    expect(out.copies.map((copy) => copy.run).sort()).toEqual(
      [a.run.run, b.run.run, wake.run].sort(),
    );
    expect(out.copies.map((copy) => copy.run)).not.toContain(c.run.run);
    // --person narrows it further.
    const ana = JSON.parse(
      await ok(home, ['message', '--all', '--person', 'ana', 'only ana', '--json']),
    ) as { copies: { run: string }[] };
    expect(ana.copies.map((copy) => copy.run).sort()).toEqual([a.run.run, wake.run].sort());
  });

  it('--all with no live run says so, writes nothing and exits 0; the sending run is skipped', async () => {
    const home = await fleet(['ana']);
    const before = await sentRows(home);
    const none = await cli(home, ['message', '--all', 'anyone?']);
    expect(none.code).toBe(0);
    expect(none.stdout).toContain('no live run matches');
    const json = await cli(home, ['message', '--all', 'anyone?', '--json']);
    expect(JSON.parse(json.stdout)).toEqual({ message: null, copies: [] });
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const self = await cli(home, ['message', '--all', 'me?'], a.run.env);
    expect(self.code).toBe(0);
    expect(self.stdout).toContain('skipped run');
    expect(await sentRows(home)).toBe(before);
  });

  it('--run with an unknown run or a check run writes nothing and names the id', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const check = await withCore(home, async (ledger) => {
      const task = await ledger.createTask({
        kind: 'check',
        title: 'check a/x',
        lane: 'claude-code/haiku',
      });
      return ledger.startRun({
        task: task.id,
        lane: 'claude-code/haiku',
        kind: 'check',
        why: 'test',
        effort: 'low',
      });
    });
    const before = await sentRows(home);
    const unknown = await cli(home, ['message', '--run', `${short(a.run.run)},deadbeefdead`, 'x']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('deadbeefdead');
    const checked = await cli(home, [
      'message',
      '--run',
      `${short(a.run.run)},${short(check.id)}`,
      'x',
    ]);
    expect(checked.code).not.toBe(0);
    expect(checked.stderr).toContain(short(check.id));
    expect(await sentRows(home)).toBe(before);
    // The options that don't go together are refused.
    for (const argv of [
      ['--run', short(a.run.run), '--all'],
      ['--run', short(a.run.run), '--task', short(a.task)],
      ['--person', 'ana'],
    ]) {
      const refused = await cli(home, ['message', ...argv, 'x']);
      expect(refused.code, argv.join(' ')).toBe(EXIT.usage);
    }
    expect(await sentRows(home)).toBe(before);
  });
});

describe('a copy for a run that ends or has ended (ADR-0024, P33 point 1)', () => {
  it("goes to its task's next run when the run ends before taking it, and the sender is told", async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const bo = await liveRun(home, 'person:bo');
    const sent = await sendTo(home, [a.run.run], 'late word', bo.env);
    await end(home, a.run, 'interrupted');
    await withCore(home, async (ledger) => {
      expect((await ledger.task(a.task))?.state).not.toBe('done');
      // Ended with its task open: the task's next run reads it, nothing wakes ana.
      expect((await ledger.itemsForTask(a.task)).map((item) => item.id)).toEqual([
        sent.copies[0]!.item,
      ]);
      expect(await ledger.itemGoesWithRun(sent.copies[0]!.item)).toBe(true);
      const told = (await ledger.inbox('person:bo')).filter((item) => item.kind === 'notice');
      expect(told).toHaveLength(1);
      const row = (await ledger.row(told[0]!.about))!;
      expect(row.type).toBe(INBOX_EVENTS.passedOn);
      expect((row.body as { text: string }).text).toContain(`task ${short(a.task)}'s next run`);
      expect((row.body as { text: string }).text).toContain(short(a.run.run));
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      expect(scan.ready.filter((one) => one.person === 'ana')).toEqual([]);
    });
  });

  it('one handed to the run and put back on interrupted gives no notice', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const bo = await liveRun(home, 'person:bo');
    const sent = await sendTo(home, [a.run.run], 'taken word', bo.env);
    await withCore(home, (ledger) => ledger.deliverItems(a.run.run, [sent.copies[0]!.item]));
    await end(home, a.run, 'interrupted');
    await withCore(home, async (ledger) => {
      expect(await ledger.history({ type: INBOX_EVENTS.passedOn })).toEqual([]);
      expect((await ledger.inbox('person:bo')).filter((item) => item.kind === 'notice')).toEqual(
        [],
      );
      expect((await ledger.itemsForTask(a.task)).map((item) => item.id)).toEqual([
        sent.copies[0]!.item,
      ]);
    });
  });

  it("wakes its person when the run's task ends done, and tells the sender", async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const bo = await liveRun(home, 'person:bo');
    const sent = await sendTo(home, [a.run.run], 'too late', bo.env);
    await finish(home, a.run);
    await end(home, a.run, 'report');
    await withCore(home, async (ledger) => {
      expect((await ledger.task(a.task))?.state).toBe('done');
      expect(await ledger.itemGoesWithRun(sent.copies[0]!.item)).toBe(false);
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      const wake = scan.ready.find((one) => one.person === 'ana');
      expect(wake?.items.map((item) => item.id)).toContain(sent.copies[0]!.item);
      const told = (await ledger.inbox('person:bo')).find((item) => item.kind === 'notice');
      const text = ((await ledger.row(told!.about))!.body as { text: string }).text;
      expect(text).toContain("person:ana's inbox");
    });
  });

  it('a run already ended with no task: its copy wakes its person, listed back as passed on', async () => {
    const home = await fleet(['ana']);
    const wake = await liveRun(home, 'person:ana');
    await withCore(home, (ledger) => ledger.endRun(wake.run, { reason: 'finished' }));
    const out = await ok(home, ['message', '--run', short(wake.run), 'anyone home?']);
    expect(out).toContain(`to run ${short(wake.run)} ended: goes to person:ana's inbox`);
    const json = JSON.parse(
      await ok(home, ['message', '--run', short(wake.run), 'again', '--json']),
    ) as { copies: { passedOn: boolean; route: string | null }[] };
    expect(json.copies[0]).toMatchObject({ passedOn: true, route: null });
    await withCore(home, async (ledger) => {
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      expect(scan.ready.find((one) => one.person === 'ana')?.items).toHaveLength(2);
    });
  });
});

describe('desk and bare runs, and your inbox (P33 points 1 and 2)', () => {
  it('a copy to a desk run lands in your inbox', async () => {
    const home = await fleet(['ana']);
    const desk = await withCore(home, (ledger) =>
      ledger.startRun({ kind: 'desk', lane: 'claude-code/haiku', why: 'test', effort: 'low' }),
    );
    const out = await ok(home, ['message', '--run', short(desk.id), 'for the main session']);
    expect(out).toContain('your session');
    const inbox = await ok(home, ['inbox']);
    expect(inbox).toContain('for the main session');
  });

  it("a copy to a bare run goes to its task's assigner, and stays out of your inbox before and after the run takes it", async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, [
      '--bare',
      '--lane',
      'claude-code/haiku',
      '--task',
      'list the TODOs',
    ]);
    const run = await withCore(home, (ledger) =>
      ledger.startRun({
        task,
        lane: 'claude-code/haiku',
        kind: 'task',
        agent: 'bare',
        why: 'test',
        effort: 'low',
      }),
    );
    const sent = JSON.parse(
      await ok(home, ['message', '--run', short(run.id), 'mind the tests', '--json']),
    ) as { copies: { item: string; route: string }[] };
    expect(sent.copies[0]!.route).toBe('run');
    const needs = async (): Promise<unknown> =>
      (JSON.parse(await ok(home, ['status', '--json'])) as { needsYou: unknown }).needsYou;
    await withCore(home, async (ledger) => {
      const item = (await ledger.inboxItem(sent.copies[0]!.item))!;
      expect(item.recipient).toBe('you');
      expect(item.toRun).toBe(run.id);
    });
    expect(await ok(home, ['inbox'])).not.toContain('mind the tests');
    expect(await needs()).toBe(0);
    // The run takes it and ends: consumed, still not yours.
    await withCore(home, async (ledger) => {
      await ledger.deliverItems(run.id, [sent.copies[0]!.item]);
      await ledger.endRun(run.id, { reason: 'report', task: 'done' });
      expect((await ledger.inboxItem(sent.copies[0]!.item))?.state).toBe('consumed');
    });
    expect(await ok(home, ['inbox'])).not.toContain('mind the tests');
    expect(await needs()).toBe(0);
  });

  it('a copy a run never took shows in your inbox once its task is final', async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, [
      '--bare',
      '--lane',
      'claude-code/haiku',
      '--task',
      'list the TODOs',
    ]);
    const run = await withCore(home, (ledger) =>
      ledger.startRun({
        task,
        lane: 'claude-code/haiku',
        kind: 'task',
        agent: 'bare',
        why: 'test',
        effort: 'low',
      }),
    );
    await ok(home, ['message', '--run', short(run.id), 'too late for this one']);
    await withCore(home, (ledger) => ledger.endRun(run.id, { reason: 'report', task: 'done' }));
    expect(await ok(home, ['inbox'])).toContain('too late for this one');
  });
});

describe('a message from a run shows that run (P33 point 3)', () => {
  it("shows run <r> in the recipient's inbox, the wake prompt and the answer command", async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'bo', goal, 'second job');
    const sent = await sendTo(home, [b.run.run], 'status please', a.run.env);
    const inbox = await ok(home, ['inbox'], b.run.env);
    expect(inbox).toContain(`(run ${short(a.run.run)})`);
    expect(inbox).toContain(`message --run ${short(a.run.run)}`);
    await withCore(home, async (ledger) => {
      const item = (await ledger.inboxItem(sent.copies[0]!.item))!;
      expect(item.byRun).toBe(a.run.run);
      expect(howToAnswer(item)).toContain(`message --run ${short(a.run.run)}`);
      const prompt = await wakePrompt(ledger, {
        person: 'bo',
        goal: null,
        items: [item],
        priority: 'normal',
        oldest: item.createdAt,
      });
      expect(prompt).toContain(`(run ${short(a.run.run)})`);
    });
  });
});

describe('status lists the live runs (P33 point 5)', () => {
  it('two live runs with their ids, person, task and time; your session for a desk', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'bo', goal, 'second job');
    await withCore(home, (ledger) =>
      ledger.startRun({ kind: 'desk', lane: 'claude-code/haiku', why: 'test', effort: 'low' }),
    );
    // The everyday view shows the jobs at work, by the task's id.
    const now = await ok(home, ['status']);
    expect(now).toMatch(new RegExp(`^  ${short(a.task)}  ana: first job +\\d+s$`, 'm'));
    expect(now).toMatch(new RegExp(`^  ${short(b.task)}  bo: second job +\\d+s$`, 'm'));
    // The run ids, to message one, are in --lanes (FR-12.17).
    const text = await ok(home, ['status', '--lanes']);
    for (const run of [a, b]) {
      expect(text).toContain(short(run.run.run));
      expect(text).toContain(short(run.task));
    }
    expect(text).toContain('first job');
    expect(text).toContain('your session');
    const json = JSON.parse(await ok(home, ['status', '--json'])) as {
      running: { id: string; goal: string | null; project: string | null }[];
    };
    expect(json.running.find((run) => run.id === a.run.run)?.goal).toBe(goal);
    const full = JSON.parse(await ok(home, ['status', '--json', '--full'])) as {
      live: { id: string; goal: string | null }[];
    };
    expect(full.live.find((run) => run.id === b.run.run)?.goal).toBe(goal);
  });
});

// A real run: the fake tool waits for a file, so the message reaches it mid-run (as start.test.ts).
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};
const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

describe('a live run takes its copy as its next turn (P33 point 3)', () => {
  it('delivers a message to the run, and it is consumed', async () => {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
    const goal = await addGoal(home, ['ship it']);
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    open.push({ ledger, host, pipe });
    const deps: StartDeps = {
      home,
      homedir: homedir(),
      env: process.env,
      settings: SETTINGS,
      ledger,
      host,
      receiver: pipe,
      loader: new PartsLoader({ home }),
    };
    const id = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--lane',
      'fake/wait-go',
      '--task',
      'wait for word',
      '--done-when',
      'it is done',
    ]);
    const going = startTask(deps, { task: (await ledger.task(id))! });
    const until = Date.now() + 15_000;
    let live;
    while (!(live = (await ledger.runningRuns()).find((one) => one.process !== null))) {
      if (Date.now() > until) throw new Error('the run never started its turn');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const sent = await cli(home, ['message', '--run', short(live.id), 'HELLO-RUN']);
    expect(sent.code, sent.stderr).toBe(0);
    writeFileSync(path.join(runDirs(home, id).dir, 'go'), '');
    const result = await going;
    expect(result.outcome?.reason).toBe('report');
    expect(result.outcome?.turns).toBe(2);
    const file = path.join(
      path.dirname(sessions),
      'fake-inputs',
      `${result.outcome!.session!}.jsonl`,
    );
    expect(existsSync(file)).toBe(true);
    const inputs = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { input: string });
    expect(inputs.at(-1)!.input).toContain('HELLO-RUN');
    const item = (await ledger.history({ type: INBOX_EVENTS.item })).find(
      (row) => (row.body as { kind?: string }).kind === 'message',
    );
    const state = await ledger.inboxItem((item!.body as { item: string }).item);
    expect(state?.state).toBe('consumed');
    expect(state?.run).toBe(result.run.id);
  });
});

describe('review fixes (P33)', () => {
  it("a person's run messaging its ended run of another open task isn't settled by scanWakes", async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const b = await taskRun(home, 'ana', goal, 'second job');
    await end(home, b.run, 'interrupted');
    const sent = await sendTo(home, [b.run.run], 'for your next run', a.run.env);
    expect(sent.copies[0]!.route).toBe('task');
    await withCore(home, async (ledger) => {
      const scan = await scanWakes({ ledger, settings: DEFAULT_SETTINGS }, Date.now() + 3_600_000);
      expect(scan.settled).not.toContain(sent.copies[0]!.item);
      expect((await ledger.itemsForTask(b.task)).map((item) => item.id)).toEqual([
        sent.copies[0]!.item,
      ]);
    });
  });

  it('the notice for a copy that goes to you says "your inbox"', async () => {
    const home = await fleet(['ana']);
    const task = await assign(home, ['--bare', '--lane', 'claude-code/haiku', '--task', 'list']);
    const run = await liveRun(home, 'bare', { task });
    await ok(home, ['message', '--run', short(run.run), 'late word']);
    await finish(home, run);
    await end(home, run, 'report');
    await withCore(home, async (ledger) => {
      const rows = await ledger.history({ type: INBOX_EVENTS.passedOn });
      expect(rows).toHaveLength(1);
      const text = (rows[0]!.body as { text: string }).text;
      expect(text).toContain('your inbox');
      expect(text).not.toContain("you's inbox");
    });
  });

  it('a message from a bare run is answered to that run', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship the api']);
    const a = await taskRun(home, 'ana', goal, 'first job');
    const task = await assign(home, ['--bare', '--lane', 'claude-code/haiku', '--task', 'list']);
    const bare = await liveRun(home, 'bare', { task });
    const sent = await sendTo(home, [a.run.run], 'from the bare one', bare.env);
    await withCore(home, async (ledger) => {
      const item = (await ledger.inboxItem(sent.copies[0]!.item))!;
      expect(howToAnswer(item)).toContain(`message --run ${short(bare.run)}`);
    });
  });
});
