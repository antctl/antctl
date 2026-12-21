// P06 phase 6: running a person's, a bare lane's and a process's task (FR-01.09, FR-09.09,
// FR-09.18, FR-09.20, FR-10.15, FR-10.18; ADR-0019, ADR-0022, ADR-0024, ADR-0027; R02 C8), started
// through `src/runs/start.ts` under the launcher, with the fake agent tool and a small serving
// harness: the start-up context and brief, resume or fresh, usage of a resumed session counted
// once, a bare lane loading no person files and writing none, a process running as a person, a
// request ending the run `waiting`, and a message for a live run as its next turn.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ModHost } from '../src/host/client.js';
import type { Ledger, TaskRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { runDirs } from '../src/runs/folder.js';
import { startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';
import { cli, folder } from './work-helpers.js';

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

interface Fleet {
  home: string;
  sessions: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
}

/** A folder with the fake tool, ana on `fake/report`, a goal, and a serving harness. */
async function fleet(options: { requestStopMs?: number } = {}): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  writePart(home, 'web', { kind: 'ability', entry: null });
  writePart(home, 'scan', { kind: 'ability', entry: null });
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report', '--ability', 'web']);
  writeFileSync(path.join(home, 'persons', 'ana', 'person.md'), 'ANA-PERSON\n');
  writeFileSync(path.join(home, 'persons', 'ana', 'rules.md'), 'ANA-RULES\n');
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
    ...(options.requestStopMs === undefined ? {} : { requestStopMs: options.requestStopMs }),
  };
  return { home, sessions, goal, deps, ledger };
}

/** Gives ana a task on `lane` whose Task part is `text`; the task as the ledger has it. */
async function task(f: Fleet, lane: string, text: string, to = 'ana'): Promise<TaskRow> {
  const id = await assign(f.home, [
    to,
    '--goal',
    f.goal,
    '--lane',
    lane,
    '--task',
    text,
    '--done-when',
    'it is done',
  ]);
  return (await f.ledger.task(id))!;
}

/** Each prompt the fake tool got in `session`, oldest first. */
function inputs(f: Fleet, session: string): { resumed: boolean; input: string }[] {
  const file = path.join(path.dirname(f.sessions), 'fake-inputs', `${session}.jsonl`);
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { resumed: boolean; input: string });
}

async function run(f: Fleet, id: string): Promise<StartOutcome> {
  return startTask(f.deps, { task: (await f.ledger.task(id))! });
}

describe("a person's task run (P06 phase 6, ADR-0027)", () => {
  it('runs with its layers and brief as the prompt, and ends done', async () => {
    const f = await fleet();
    const t = await task(f, 'fake/report', 'BRIEF-MARKER do the thing');
    const result = await run(f, t.id);
    expect(result.outcome?.reason).toBe('report');
    expect((await f.ledger.task(t.id))?.state).toBe('done');
    expect(result.run.kind).toBe('task');
    expect(result.run.agent).toBe('person:ana');
    const context = await f.ledger.runContext(result.run.id);
    const files = (context?.files as { path: string }[]).map((file) => file.path);
    expect(files).toEqual(
      expect.arrayContaining(['persons/ana/person.md', 'persons/ana/rules.md']),
    );
    expect(result.outcome?.spec.contextText).toContain('ANA-PERSON');
    const [first] = inputs(f, result.outcome!.session!);
    expect(first?.resumed).toBe(false);
    expect(first?.input).toContain('BRIEF-MARKER');
    // A final task's folder goes with it.
    expect(existsSync(runDirs(f.home, t.id).dir)).toBe(false);
  });

  it('resumes after a new lesson with it passed in, and starts fresh after a rules.md edit (FR-09.09)', async () => {
    const f = await fleet();
    const t = await task(f, 'fake/report', 'fake:status=partial keep at it');
    const one = await run(f, t.id);
    expect(one.outcome?.taskState).toBe('awaiting-assigner');
    mkdirSync(path.join(f.home, 'persons', 'ana', 'knowledge'), { recursive: true });
    writeFileSync(path.join(f.home, 'persons', 'ana', 'knowledge', 'lesson.md'), 'LESSON-ONE\n');
    await ok(f.home, ['task', t.id, 'retry']);
    const two = await run(f, t.id);
    expect(two.outcome?.session).toBe(one.outcome?.session);
    const resumed = inputs(f, two.outcome!.session!).at(-1)!;
    expect(resumed.resumed).toBe(true);
    expect(resumed.input).toContain('LESSON-ONE');
    expect(resumed.input).not.toContain('ANA-RULES');
    expect((await f.ledger.runContext(two.run.id))?.resumed_from).toBe(one.run.id);

    writeFileSync(path.join(f.home, 'persons', 'ana', 'rules.md'), 'ANA-RULES-2\n');
    await ok(f.home, ['task', t.id, 'retry']);
    const three = await run(f, t.id);
    expect(three.outcome?.session).not.toBe(one.outcome?.session);
    const fresh = inputs(f, three.outcome!.session!);
    expect(fresh[0]?.resumed).toBe(false);
    expect(fresh[0]?.input).toContain('What earlier runs of this task did');
    expect(fresh[0]?.input).toMatch(/on fake\/report .*ended report\n {2}It reported partial/);
    expect((await f.ledger.runContext(three.run.id))?.resumed_from).toBeUndefined();
  });

  it("counts a resumed Codex-like session's usage once (FR-13.03, R02 C8)", async () => {
    const f = await fleet();
    const t = await task(f, 'fake/totals', 'fake:status=partial count me');
    const one = await run(f, t.id);
    expect(one.outcome?.reason).toBe('report');
    await ok(f.home, ['task', t.id, 'retry']);
    const two = await run(f, t.id);
    expect(two.outcome?.session).toBe(one.outcome?.session);
    // The session's totals were 1000 and 500 after the first run, and still are.
    expect((await f.ledger.usage(two.run.id))?.amounts).toEqual({ input: 0, output: 0 });
  });

  it('refuses a start a tightened limit no longer allows, once (FR-09.18)', async () => {
    const f = await fleet();
    const t = await task(f, 'fake/report', 'refuse me');
    await ok(f.home, ['limit', 'set', 'ana', 'allowed_lanes', 'fake/print-report']);
    const result = await run(f, t.id);
    expect(result.refused).toMatch(/lane fake\/report isn't one the assignee may use/);
    expect(result.run.endReason).toBe('refused');
    expect(result.outcome).toBeUndefined();
    const after = (await f.ledger.task(t.id))!;
    expect(after.state).toBe('awaiting-assigner');
    expect(await f.ledger.runs(t.id)).toHaveLength(1);
    // Its assigner (you) hears why.
    const items = await f.ledger.inbox('you');
    expect(items.some((item) => item.task === t.id && item.kind === 'notice')).toBe(true);
  });
});

describe('a bare lane and a process (FR-09.20, FR-01.09)', () => {
  it('a bare run loads no person files, and its write into a person folder is undone', async () => {
    const f = await fleet();
    const id = await assign(f.home, [
      '--bare',
      '--lane',
      'fake/memory',
      '--goal',
      f.goal,
      '--task',
      'note something',
      '--done-when',
      'noted',
    ]);
    const result = await run(f, id);
    expect(result.run.agent).toBe('bare');
    expect(result.outcome?.reason).toBe('report');
    expect((await f.ledger.runContext(result.run.id))?.files).toEqual([]);
    expect(result.outcome?.spec.contextText).not.toContain('ANA-PERSON');
    expect(existsSync(path.join(f.home, 'persons', 'ana', 'memory', 'bare.md'))).toBe(false);
    const refused = await f.ledger.history({ type: 'run.write-refused' });
    expect(refused.map((row) => row.body)).toEqual([
      expect.objectContaining({ run: result.run.id, files: ['persons/ana/memory/bare.md'] }),
    ]);
  });

  it("a process running as a person gets that person's knowledge and its own abilities only", async () => {
    const f = await fleet();
    mkdirSync(path.join(f.home, 'persons', 'ana', 'knowledge'), { recursive: true });
    writeFileSync(path.join(f.home, 'persons', 'ana', 'knowledge', 'k.md'), 'ANA-KNOW\n');
    const files = path.join(tempDir(), 'flow');
    mkdirSync(files, { recursive: true });
    writeFileSync(path.join(files, 'process.md'), 'TIDY-FLOW\n');
    await ok(f.home, [
      'create',
      'process',
      'tidy',
      '--report-to',
      'you',
      '--files',
      files,
      '--messages',
      '--lane',
      'fake/report',
      '--ability',
      'scan',
      '--as',
      'ana',
    ]);
    const [t] = await f.ledger.addTasks(
      [
        {
          goal: f.goal,
          title: 'tidy up',
          owner: 'process:tidy',
          lane: 'fake/report',
          brief: '## Task\n\ntidy up\n',
        },
      ],
      { assigner: 'you' },
    );
    const result = await run(f, t!.id);
    expect(result.run.kind).toBe('process');
    expect(result.outcome?.reason).toBe('report');
    const text = result.outcome!.spec.contextText;
    expect(text).toMatch(/You are the process tidy, running as the person ana\./);
    for (const marker of ['ANA-PERSON', 'ANA-KNOW', 'TIDY-FLOW']) expect(text).toContain(marker);
    expect((await f.ledger.runContext(result.run.id))?.abilities).toEqual(['scan']);
  });
});

describe('requests and messages in a run (FR-10.15, FR-10.18; P06 point 0.11)', () => {
  it('a request ends the run waiting and the task waiting-decision', async () => {
    const f = await fleet();
    const t = await task(f, 'fake/request', 'ask first');
    const result = await run(f, t.id);
    expect(result.outcome?.reason).toBe('waiting');
    expect((await f.ledger.task(t.id))?.state).toBe('waiting-decision');
    const [request] = await f.ledger.requests({ task: t.id });
    expect(request?.state).toBe('open');
    expect(request?.addressee).toBe('you');
  });

  it('stops a turn still going after its request, and still ends waiting', async () => {
    const f = await fleet({ requestStopMs: 500 });
    const t = await task(f, 'fake/request-stay', 'ask and dawdle');
    const started = performance.now();
    const result = await run(f, t.id);
    expect(result.outcome?.reason).toBe('waiting');
    expect(performance.now() - started).toBeLessThan(15_000);
    expect((await f.ledger.task(t.id))?.state).toBe('waiting-decision');
  });

  it('delivers a message for a live run as its next turn, and it is consumed', async () => {
    const f = await fleet();
    const t = await task(f, 'fake/wait-go', 'wait for word');
    const going = run(f, t.id);
    const until = Date.now() + 15_000;
    while (!(await f.ledger.runningRuns()).some((one) => one.process !== null)) {
      if (Date.now() > until) throw new Error('the run never started its turn');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const sent = await cli(f.home, ['message', 'ana', 'HELLO-THERE', '--task', t.id]);
    expect(sent.code, sent.stderr).toBe(0);
    writeFileSync(path.join(runDirs(f.home, t.id).dir, 'go'), '');
    const result = await going;
    expect(result.outcome?.reason).toBe('report');
    expect(result.outcome?.turns).toBe(2);
    const second = inputs(f, result.outcome!.session!).at(-1)!;
    expect(second.resumed).toBe(true);
    expect(second.input).toContain('HELLO-THERE');
    const item = (await f.ledger.history({ type: 'inbox.item' })).find(
      (row) => (row.body as { kind?: string }).kind === 'message',
    );
    const state = await f.ledger.inboxItem((item!.body as { item: string }).item);
    expect(state?.state).toBe('consumed');
    expect(state?.run).toBe(result.run.id);
  });
});
