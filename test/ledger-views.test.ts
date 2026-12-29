// P11 phase 5: the ledger's views, the feed, goal digests and pruning full logs (FR-12.21,
// FR-12.08, FR-12.18; ADR-0008 point 9, ADR-0018; P11 points 0.3, 0.9–0.11). `ledger show` gives a
// task's owner, assigner, state, brief, reports, outputs and requests with its history rows;
// `ledger list` filters as `status` does; `ledger feed --follow` prints rows another process writes
// as they come; a wake run for a goal's events has the goal's digest, or the hidden count on a
// vendor the project leaves out; the daemon's daily job deletes full logs past `full_log_days`
// and keeps action lists, `doctor` says what's due with the daemon off, and `init` deletes it.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCaller, type RunIdentity } from '../src/cli/caller.js';
import { typeMatcher } from '../src/cli/ledger-views.js';
import { Daemon } from '../src/daemon/daemon.js';
import { runDoctor } from '../src/doctor/doctor.js';
import { digestFile } from '../src/goals/digest.js';
import { ModHost } from '../src/host/client.js';
import { LEDGER_DIR } from '../src/home/home.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { dailyPrune, dueFullLogs, PRUNE_CURSOR } from '../src/runs/prune.js';
import { recordReport } from '../src/runs/runner.js';
import { startWake, type StartDeps } from '../src/runs/start.js';
import { tokenForTurn } from '../src/runs/token.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { addGoal, assign, core, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { BIN } from './helpers.js';
import { startFlow } from './p26-helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const one of cleanups.splice(0).reverse()) await one();
});

const YOU_STEP = '[[step]]\nid = "a"\nwho = "you"\nask = "Go on?"\nanswers = ["yes", "no"]\n';
const BRIEF = ['--task', 'Write the notes', '--done-when', 'notes.md exists'];

/** A live `desk` run on `lane` and its session token's environment (ADR-0023 point 3). */
async function deskRun(home: string, lane: string): Promise<NodeJS.ProcessEnv> {
  return withCore(home, async (ledger) => {
    const run = await ledger.startRun({ kind: 'desk', lane, why: 'a test', effort: 'medium' });
    const identity: RunIdentity = {
      run: run.id,
      task: null,
      runKind: 'desk',
      turn: 1,
      agent: null,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { [RUN_TOKEN_ENV]: token };
  });
}

/** A task of ana's with a finished run that handed in a report and asked you something. */
async function reported(home: string): Promise<{ goal: string; task: string; run: string }> {
  const goal = await addGoal(home, ['ship the api']);
  const task = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF]);
  const live = await liveRun(home, 'person:ana', { task });
  await withCore(home, async (ledger) => {
    await ledger
      .as(runCaller(live.identity))
      .raiseRequest({ to: 'you', question: 'Which colour?' });
    await recordReport(
      ledger,
      live.identity,
      {
        status: 'partial',
        summary: 'wrote the notes',
        outputs: [{ type: 'url', value: 'https://example.com/notes' }],
        unsure: 'none',
        next: 'ask bo to review',
      },
      'command',
    );
    await ledger.endRun(live.run, { reason: 'report', task: 'awaiting-assigner' });
  });
  return { goal, task, run: live.run };
}

describe('ledger show and list (FR-12.21)', () => {
  it("shows a task's owner, assigner, state, brief, reports, outputs and requests, with its rows", async () => {
    const home = await fleet(['ana']);
    const { goal, task, run } = await reported(home);
    const shown = await ok(home, ['ledger', 'show', task.slice(-8)]);
    expect(shown).toContain(`task ${task.slice(-8)} (${task}): Write the notes`);
    expect(shown).toContain(
      'awaiting-assigner, owner person:ana, assigned by you, on claude-code/haiku',
    );
    expect(shown).toContain('## Done when');
    expect(shown).toContain('notes.md exists');
    expect(shown).toContain(
      `run ${run.slice(-8)} partial: wrote the notes; next: ask bo to review`,
    );
    expect(shown).toContain('url https://example.com/notes');
    expect(shown).toMatch(/open from person:ana to you: Which colour\?/);
    expect(shown).toContain('task.created');
    expect(shown).toContain('report');
    const json = JSON.parse(await ok(home, ['ledger', 'show', task, '--json'])) as {
      kind: string;
      history: unknown[];
    };
    expect(json.kind).toBe('task');
    expect(json.history.length).toBeGreaterThan(2);

    // A goal, its plan version, a run and a request by the end of their ids.
    expect(await ok(home, ['ledger', 'show', goal.slice(-8)])).toContain('ship the api');
    expect(await ok(home, ['ledger', 'show', run.slice(-8)])).toContain('a task run of person:ana');
    const request = await withCore(home, async (ledger) => (await ledger.requests())[0]!.id);
    expect(await ok(home, ['ledger', 'show', request.slice(-8)])).toContain('Which colour?');
    expect((await cli(home, ['ledger', 'show', 'ffffffff'])).code).toBe(1);
    expect((await cli(home, ['ledger', 'show', 'abc'])).code).toBe(2);
  });

  it("lists goals, tasks, runs and requests with status's filters", async () => {
    const home = await fleet(['ana', 'bo']);
    const { task } = await reported(home);
    const other = await addGoal(home, ['another goal']);
    const bos = await assign(home, ['bo', '--goal', other.slice(-8), ...BRIEF]);
    const goals = await ok(home, ['ledger', 'list', 'goals']);
    expect(goals).toContain('ship the api');
    expect(goals).toContain('another goal');
    const tasks = await ok(home, ['ledger', 'list', 'tasks', '--person', 'bo']);
    expect(tasks).toContain(bos.slice(-8));
    expect(tasks).not.toContain(task.slice(-8));
    const done = await ok(home, ['ledger', 'list', 'tasks', '--state', 'awaiting-assigner']);
    expect(done).toContain(task.slice(-8));
    expect(done).not.toContain(bos.slice(-8));
    const runs = await ok(home, ['ledger', 'list', 'runs', '--state', 'report']);
    expect(runs).toContain('person:ana');
    expect(await ok(home, ['ledger', 'list', 'runs', '--person', 'bo'])).toContain('no runs');
    expect(await ok(home, ['ledger', 'list', 'requests', '--state', 'open'])).toContain(
      'Which colour?',
    );
    expect(await ok(home, ['ledger', 'list', 'requests', '--goal', other.slice(-8)])).toContain(
      'no requests',
    );
    expect((await cli(home, ['ledger', 'list', 'lanes'])).code).toBe(2);
    expect((await cli(home, ['ledger', 'list', 'runs', '--state', 'sleeping'])).code).toBe(2);
  });

  it("hides a restricted project's rows from a desk on another vendor (ADR-0018)", async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    await ok(home, ['limit', 'set', 'acme', 'allowed_vendors', 'anthropic']);
    const goal = await addGoal(home, ['the acme release', '--project', 'acme']);
    const task = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF]);
    const desk = await deskRun(home, 'codex/luna');
    const shown = await ok(home, ['ledger', 'show', task.slice(-8)], desk);
    expect(shown).not.toContain('Write the notes');
    expect(shown).toContain('1 item hidden for project acme');
    const listed = await ok(home, ['ledger', 'list', 'goals'], desk);
    expect(listed).not.toContain('the acme release');
    expect(listed).toContain('1 item hidden for project acme');
    const fed = await cli(home, ['ledger', 'feed', '--type', 'goal.*'], desk);
    expect(fed.stdout).not.toContain('the acme release');
    expect(fed.stderr).toContain('hidden for project acme');
    expect(await ok(home, ['outputs'], desk)).toBe('no outputs yet\n');
    // Nor does `answer`, given its task's id, say whether it asks anything.
    const asked = await cli(home, ['answer', task.slice(-8), 'yes'], desk);
    expect(asked.code).not.toBe(0);
    expect(asked.stderr).toContain('hidden for project acme');
    expect(asked.stderr).not.toContain('asks');
    // Nor does it answer a flow run there, or say who started it.
    const { flow, request } = await withCore(home, async (ledger) => {
      const { run } = await startFlow(ledger, YOU_STEP, { project: 'acme' });
      const asked = (await ledger.requests({ state: 'open' })).find((one) => one.goal === run.goal);
      return { flow: run.id, request: asked!.id };
    });
    const closed = await cli(home, ['answer', flow, 'yes'], desk);
    expect(closed.code).not.toBe(0);
    expect(closed.stderr).toContain('hidden for project acme');
    expect(closed.stderr).not.toContain('starter');
    // Nor by the request's own id, which its lists don't show it.
    for (const command of ['answer', 'decide']) {
      const tried = await cli(home, [command, request, 'yes'], desk);
      expect(tried.code, command).not.toBe(0);
      expect(tried.stderr, command).toContain('hidden for project acme');
    }
    expect((await withCore(home, (ledger) => ledger.request(request)))?.state).toBe('open');
    // From outside every run, everything shows.
    expect(await ok(home, ['ledger', 'show', task.slice(-8)])).toContain('Write the notes');
    expect(await ok(home, ['decide', request, 'yes'])).toContain('is answered');
  });

  it("hides a restricted project's proposed lesson from such a desk's answer", async () => {
    const home = await fleet(['ana']);
    await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
    await ok(home, ['limit', 'set', 'acme', 'allowed_vendors', 'anthropic']);
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'you']);
    const goal = await addGoal(home, ['the acme release', '--project', 'acme']);
    const task = await assign(home, ['ana', '--goal', goal.slice(-8), ...BRIEF]);
    const ana = await liveRun(home, 'person:ana', { task });
    await ok(home, ['lesson', 'add', 'Acme', '--text', 'a secret', '--propose'], ana.env);
    const [request] = await withCore(home, (ledger) => ledger.requests({ state: 'open' }));
    const desk = await deskRun(home, 'codex/luna');
    for (const command of ['answer', 'decide']) {
      const tried = await cli(home, [command, request!.id, 'drop'], desk);
      expect(tried.code, command).not.toBe(0);
      expect(tried.stderr, command).toContain('hidden for project acme');
    }
    expect(await ok(home, ['decide', request!.id, 'drop'])).toContain('is deleted');
  });
});

describe('ledger feed (FR-12.21)', () => {
  it('matches types by glob', () => {
    expect(typeMatcher('task.*')('task.moved')).toBe(true);
    expect(typeMatcher('task.*')('goal.created')).toBe(false);
    expect(typeMatcher('goal.created')('goal.created')).toBe(true);
    expect(typeMatcher(undefined)('anything')).toBe(true);
  });

  it("lists the latest rows, a goal's rows and the rows since a time", async () => {
    const home = await fleet(['ana']);
    const { goal, task } = await reported(home);
    const other = await addGoal(home, ['another goal']);
    const all = await ok(home, ['ledger', 'feed']);
    expect(all.trim().split('\n').length).toBeLessThanOrEqual(20);
    expect(all).toContain('goal.created');
    const mine = await ok(home, ['ledger', 'feed', '--goal', goal.slice(-8), '--since', '1d']);
    expect(mine).toContain(task);
    expect(mine).not.toContain(other);
    const typed = await ok(home, ['ledger', 'feed', '--type', 'goal.*', '--json']);
    // Without --follow, one JSON value: the rows (FR-15.27).
    const types = (JSON.parse(typed) as { type: string }[]).map((row) => row.type);
    expect(types.length).toBeGreaterThan(0);
    expect(types.every((type) => type.startsWith('goal.'))).toBe(true);
  });

  it('with --follow prints rows another process writes, as they are written', async () => {
    const home = await fleet(['ana']);
    const child: ChildProcess = spawn(
      process.execPath,
      [BIN, '--colony', home, 'ledger', 'feed', '--follow', '--type', 'goal.created'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve();
          child.once('exit', () => resolve());
          child.kill();
        }),
    );
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    const until = async (what: string, test: () => boolean): Promise<void> => {
      const end = Date.now() + 15_000;
      while (!test()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${out}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    // The feed has started once its first look is printed (none yet), so wait for a first row.
    await addGoal(home, ['FIRST-GOAL']);
    await until('the first goal', () => out.includes('FIRST-GOAL'));
    await addGoal(home, ['SECOND-GOAL']);
    await until('the second goal', () => out.includes('SECOND-GOAL'));
    expect(out.match(/goal\.created/g)?.length).toBe(2);
  });
});

describe("a goal's digest for its wake runs (ADR-0008 point 9)", () => {
  async function wakeFleet(): Promise<{
    home: string;
    sessions: string;
    deps: StartDeps;
    ledger: Ledger;
  }> {
    const home = await folder();
    const { sessions } = addFakeTool(home);
    await ok(home, ['create', 'person', 'ana', '--lane', 'fake/silent']);
    await ok(home, ['create', 'person', 'bo', '--lane', 'fake/silent']);
    const ledger = await core(home);
    const host = new ModHost({ env: { ...process.env } });
    const pipe = await PipeServer.start({ ledger });
    cleanups.push(
      () => ledger.close(),
      () => host.stop(),
      () => pipe.stop(),
    );
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
    };
    return {
      home,
      sessions,
      ledger,
      deps: {
        home,
        homedir: homedir(),
        env: process.env,
        settings,
        ledger,
        host,
        receiver: pipe,
        loader: new PartsLoader({ home }),
      },
    };
  }

  /** The prompts the fake tool got in its last session. */
  function lastPrompt(sessions: string, session: string): string {
    const file = path.join(path.dirname(sessions), 'fake-inputs', `${session}.jsonl`);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    return (JSON.parse(lines.at(-1)!) as { input: string }).input;
  }

  it("gives the planner's wake run each task's state and last summary, written to ledger/digests", async () => {
    const f = await wakeFleet();
    const goal = await addGoal(f.home, ['ship the api', '--planner', 'ana']);
    const task = await assign(f.home, ['bo', '--goal', goal.slice(-8), ...BRIEF]);
    await withCore(f.home, async (ledger) => {
      const run = await ledger.startRun({
        task,
        lane: 'fake/silent',
        kind: 'task',
        agent: 'person:bo',
        why: 'test',
        effort: 'low',
      });
      await recordReport(
        ledger,
        { run: run.id, task, runKind: 'task', turn: 1, agent: 'person:bo' },
        {
          status: 'partial',
          summary: 'SUMMARY-MARK half of it',
          outputs: [],
          unsure: 'none',
          next: 'NEXT-MARK the rest',
        },
        'command',
      );
      await ledger.endRun(run.id, { reason: 'report', task: 'awaiting-assigner' });
    });
    const woken = await startWake(f.deps, {
      person: 'ana',
      goal,
      prompt: 'EVENTS: task done',
      items: [],
    });
    const prompt = lastPrompt(f.sessions, woken.outcome!.session!);
    expect(prompt).toContain('EVENTS: task done');
    expect(prompt).toContain(`# Digest of goal ${goal.slice(-8)}`);
    expect(prompt).toContain(
      `- ${task.slice(-8)} Write the notes: person:bo, awaiting-assigner, on fake/silent`,
    );
    expect(prompt).toContain('last report (partial): SUMMARY-MARK half of it');
    expect(prompt).toContain('next: NEXT-MARK the rest');
    const file = readFileSync(digestFile(f.home, goal), 'utf8');
    expect(file).toContain('SUMMARY-MARK');
  });

  it("gives a wake run on a vendor the goal's project leaves out only the hidden count", async () => {
    const f = await wakeFleet();
    await ok(f.home, ['project', 'add', 'acme', projectFolder(f.home, 'acme')]);
    const goal = await addGoal(f.home, ['SECRET-GOAL', '--project', 'acme', '--planner', 'ana']);
    await assign(f.home, [
      'bo',
      '--goal',
      goal.slice(-8),
      '--task',
      'SECRET-TASK',
      '--done-when',
      'x',
    ]);
    // Limited after the task was given: the wake lane's vendor may no longer see the project.
    await ok(f.home, ['limit', 'set', 'acme', 'allowed_vendors', 'anthropic']);
    const woken = await startWake(f.deps, { person: 'ana', goal, prompt: 'EVENTS', items: [] });
    const prompt = lastPrompt(f.sessions, woken.outcome!.session!);
    expect(prompt).toContain('a goal in a restricted project');
    expect(prompt).toContain('1 item hidden for project acme');
    expect(prompt).not.toContain('SECRET-TASK');
    expect(readFileSync(digestFile(f.home, goal), 'utf8')).not.toContain('SECRET');
  });
});

describe('pruning full logs (FR-12.08)', () => {
  /** A run's two records in ledger/logs, its full log `days` days old. */
  function runLogs(home: string, run: string, days: number): { full: string; actions: string } {
    const dir = path.join(home, LEDGER_DIR, 'logs', 'g-test', run);
    mkdirSync(dir, { recursive: true });
    const full = path.join(dir, 'full.jsonl');
    const actions = path.join(dir, 'actions.jsonl');
    writeFileSync(full, '{"line":"x"}\n'.repeat(100));
    writeFileSync(actions, '{"text":"y"}\n');
    const when = (Date.now() - days * 86_400_000) / 1000;
    utimesSync(full, when, when);
    utimesSync(actions, when, when);
    return { full, actions };
  }

  it("deletes a 31-day-old run's full log in the daemon's daily job and keeps its action list", async () => {
    const home = await folder();
    addFakeTool(home);
    const old = runLogs(home, 'run-old', 31);
    const recent = runLogs(home, 'run-new', 2);
    // With the daemon off, doctor says what's due.
    const due = await runDoctor({ home, env: {}, homedir: homedir(), fullLogDays: 30 });
    const logs = due.find((finding) => finding.check === 'logs');
    expect(logs?.level).toBe('warning');
    expect(logs?.message).toMatch(/^1 full log\(s\) older than 30 days/);
    const ledger = await core(home);
    cleanups.push(() => ledger.close());
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })),
    );
    const host = new ModHost({ env: { ...process.env } });
    const log: string[] = [];
    const daemon = await Daemon.start({
      home,
      homedir: homedir(),
      env: process.env,
      ledger,
      host,
      loader: new PartsLoader({ home }),
      settings: () => Promise.resolve(DEFAULT_SETTINGS),
      log: (line) => log.push(line),
    });
    cleanups.push(async () => {
      await daemon.stop('the test ended');
      await host.stop();
    });
    const end = Date.now() + 15_000;
    while (!log.some((line) => line.startsWith('deleted 1 full log(s)'))) {
      if (Date.now() > end) throw new Error(`no prune in the daemon's log: ${log.join('\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(old.full)).toBe(false);
    expect(existsSync(old.actions)).toBe(true);
    expect(existsSync(recent.full)).toBe(true);
    // Once a day: a second pass the same day does nothing.
    expect(await ledger.cursor(PRUNE_CURSOR)).toBeDefined();
    runLogs(home, 'run-old-2', 40);
    expect(await dailyPrune({ ledger, home, days: 30 })).toBeUndefined();
    expect(
      await dailyPrune({ ledger, home, days: 30, clock: () => Date.now() + 86_400_000 + 1 }),
    ).toMatchObject({ files: [expect.stringContaining('run-old-2')] });
  });

  it('init deletes the full logs that are due when the daemon is off', async () => {
    const home = await folder();
    const old = runLogs(home, 'run-old', 45);
    expect(dueFullLogs(home, 30).files).toEqual([old.full]);
    const out = await ok(home, ['init', '--no-check']);
    expect(out).toContain('deleted 1 full log(s) older than 30 days');
    expect(existsSync(old.full)).toBe(false);
    expect(existsSync(old.actions)).toBe(true);
  });
});
