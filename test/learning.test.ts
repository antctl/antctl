// P09 phase 5: the `learning` ability and learning end to end (FR-04.02, FR-04.04, FR-02.03,
// FR-02.07, FR-02.08, FR-02.09; P09 point 0.10), against the fake agent tool: the short index
// lists `learning` with its one line and no context holds its full text; a person learns in a task
// and proposes the lesson, the reviewer its creator named is woken and shares it, and another
// person's next run gets it in the team layer; the same with a lesson from a project closed to a
// vendor, which never reaches a run on that vendor's lane.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { wakePrompt, type WakeCandidate } from '../src/daemon/wake.js';
import { ModHost } from '../src/host/client.js';
import type { Ledger, TaskRow } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, startWake, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 30_000, startTimeoutMs: 15_000 },
};

/** The `learning` ability's line in the short index (its manifest's description). */
const LEARNING_LINE =
  'learning: Writing lessons for your next runs, proposing them for everyone, and reviewing them';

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
  deps: StartDeps;
  ledger: Ledger;
}

/**
 * The fake tool, with one more lane on another vendor (`fake/other`, vendor `otherco`); project
 * acme open to `fakeco` only; ana hired into acme, rev (who shares every proposal it's woken for),
 * bo on `fakeco` and cy on `otherco`; ana's proposals go to rev.
 */
async function fleet(): Promise<Fleet> {
  const home = await folder();
  addFakeTool(home);
  appendFileSync(
    path.join(home, 'lanes.toml'),
    '\n[lanes."fake/other"]\ntool = "fake"\nmodel = "report"\nvendor = "otherco"\npool = "fake-plan"\ntier = "cheap"\n',
  );
  await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
  await ok(home, ['limit', 'set', 'acme', 'allowed_vendors', 'fakeco']);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report', '--project', 'acme']);
  await ok(home, ['create', 'person', 'rev', '--lane', 'fake/report']);
  writeFileSync(path.join(home, 'persons', 'rev', 'person.md'), 'You review. fake:decide=share\n');
  await ok(home, ['create', 'person', 'bo', '--lane', 'fake/report']);
  await ok(home, ['create', 'person', 'cy', '--lane', 'fake/other']);
  await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'rev']);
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
  return { home, deps, ledger };
}

/** Assigns `person` a task on `lane` in a new goal (in `project` when given), and runs it. */
async function runTask(
  f: Fleet,
  person: string,
  lane: string,
  text: string,
  project?: string,
): Promise<{ task: TaskRow; context: string }> {
  const goal = await addGoal(f.home, [
    `goal for ${person}`,
    ...(project === undefined ? [] : ['--project', project]),
  ]);
  const id = await assign(f.home, [
    person,
    '--goal',
    goal,
    '--lane',
    lane,
    '--task',
    text,
    '--done-when',
    'it is done',
  ]);
  const task = (await f.ledger.task(id))!;
  const started = await startTask(f.deps, { task });
  expect(started.outcome?.taskState, JSON.stringify(started.outcome)).toBeDefined();
  return { task, context: started.outcome!.spec.contextText };
}

/** Wakes rev for its pending items, as the daemon would, and lets its run end. */
async function wakeRev(f: Fleet): Promise<void> {
  const items = (await f.ledger.pendingItems()).filter((item) => item.recipient === 'person:rev');
  expect(items.length).toBeGreaterThan(0);
  const wake: WakeCandidate = {
    person: 'rev',
    goal: null,
    items,
    priority: 'normal',
    oldest: items[0]!.createdAt,
  };
  const started = await startWake(f.deps, {
    person: 'rev',
    goal: null,
    prompt: await wakePrompt(f.ledger, wake),
    items: items.map((item) => item.id),
  });
  expect(started.outcome?.spec.contextText).not.toContain('# Learning');
}

describe('the learning ability (FR-04.04, FR-04.02, P09 point 0.10)', () => {
  it('is in the short index with its one line, and mods --index; its full text is in no context', async () => {
    const f = await fleet();
    const index = await cli(f.home, ['mods', '--index']);
    expect(index.stdout).toContain(
      'Writing lessons for your next runs, proposing them for everyone, and reviewing them',
    );
    const { context } = await runTask(f, 'bo', 'fake/report', 'nothing much');
    expect(context).toContain(LEARNING_LINE);
    expect(context).toMatch(/learning: .* \(full text: .*learning[\\/]ability\.md\)/);
    // Its full text stays in its file.
    const full = readFileSync(
      /full text: (\S+learning[\\/]ability\.md)/.exec(context)![1]!,
      'utf8',
    );
    expect(full).toContain('# Learning');
    expect(full).toContain('lesson add');
    expect(context).not.toContain('# Learning');
    expect(context).not.toContain('One fact per lesson');
  }, 60_000);
});

describe('learning end to end (FR-02.03, FR-02.07, FR-02.09)', () => {
  it('learned, proposed, shared by the named reviewer, and in another person’s next run; never on a closed vendor', async () => {
    const f = await fleet();
    // ana learns in a task and proposes it: it goes to rev, who isn't running.
    await runTask(f, 'ana', 'fake/report', 'fake:lesson=SHARED fake:propose work');
    const [lesson] = await f.ledger.lessons({ person: 'ana' });
    expect(lesson).toMatchObject({ status: 'unreviewed', project: null });
    expect(lesson!.path).toMatch(/^persons\/ana\/memory\//);
    const [request] = await f.ledger.requests({ state: 'open' });
    expect(request).toMatchObject({ addressee: 'person:rev', asker: 'core' });
    // bo's run before the share doesn't get it.
    expect((await runTask(f, 'bo', 'fake/report', 'before')).context).not.toContain(
      'marker-SHARED',
    );
    // rev is woken, and shares it.
    await wakeRev(f);
    expect((await f.ledger.request(request!.id))?.answer).toBe('share');
    const shared = (await f.ledger.lesson(lesson!.id))!;
    expect(shared.path).toMatch(/^team\/knowledge\//);
    // bo's next run has it in the team layer, as learned text.
    const after = (await runTask(f, 'bo', 'fake/report', 'after')).context;
    expect(after).toContain('marker-SHARED');
    const label = after.indexOf(`### ${shared.path} (learned, `);
    expect(label).toBeGreaterThan(0);
    expect(after.slice(label)).toMatch(/^[^\n]*: lesson "lesson-SHARED", unreviewed/);
    const section = after.slice(0, label).split('\n## ').at(-1)!;
    expect(section).toMatch(/^Layer 2|team knowledge/i);

    // The same with a lesson learned in acme, which only fakeco may see.
    await runTask(f, 'ana', 'fake/report', 'fake:lesson=CLOSED fake:propose work', 'acme');
    await wakeRev(f);
    const closed = (await f.ledger.lessons()).find((one) => one.title === 'lesson-CLOSED')!;
    expect(closed).toMatchObject({ project: 'acme' });
    expect(closed.path).toMatch(/^team\/knowledge\//);
    expect((await runTask(f, 'bo', 'fake/report', 'fakeco')).context).toContain('marker-CLOSED');
    const other = (await runTask(f, 'cy', 'fake/other', 'otherco')).context;
    expect(other).toContain('marker-SHARED');
    expect(other).not.toContain('marker-CLOSED');
  }, 180_000);
});
