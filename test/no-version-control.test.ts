// P16 phase 2: version control is never required (DESIGN A3 "A folder without version control",
// A6, B7). A worktree choice for a task that can't have one is taken with a note, and the run works
// in the project's folder itself; one run at a time works there, the others wait `queued` with the
// reason shown; in a folder without version control every file a run changes, adds or removes goes
// into file history with its earlier content (copies in `history/blobs/`, dependency and build
// output folders and files over the size cap left out), `history --run` lists them, and undoing one
// file or the whole run (yours) brings them back; the run's report gets the list; there's nothing
// to merge. Every project folder here is a scratch one the test makes.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { projectLeftOut, startFolder } from '../src/history/project.js';
import { recordFolder } from '../src/history/recorder.js';
import { blobFile, projectFilePath, sha256 } from '../src/history/store.js';
import { answerRequest } from '../src/host-api/requests.js';
import { ModHost } from '../src/host/client.js';
import { FILE_CHANGED, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { agentOfOwner, startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, parseSettingsText, type Settings } from '../src/settings/settings.js';
import { noStore } from './fake-store.js';
import { addFakeTool, type FakeOptions } from './fake-adapter.js';
import { addGoal, assign, core, liveRun, longTaskId, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder, type CliResult } from './work-helpers.js';

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
  // A small cap, so a test file can be over it.
  history: { ...DEFAULT_SETTINGS.history, maxFileBytes: 1024 },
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
  /** Project `notes`'s folder: no version control. */
  notes: string;
  goal: string;
  deps: StartDeps;
  ledger: Ledger;
}

/**
 * A folder with the fake tool; project `notes`, a plain folder with `a.txt`, `b.txt`, a big file
 * and a `node_modules/`; ana with `worktrees`, cy without.
 */
async function fleet(settings: Settings = SETTINGS, tool: FakeOptions = {}): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home, tool);
  const notes = tempDir();
  writeFileSync(path.join(notes, 'a.txt'), 'first a\n');
  writeFileSync(path.join(notes, 'b.txt'), 'first b\n');
  writeFileSync(path.join(notes, 'big.bin'), Buffer.alloc(4096, 1));
  mkdirSync(path.join(notes, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(path.join(notes, 'node_modules', 'pkg', 'index.js'), 'dep\n');
  await ok(home, ['project', 'add', 'notes', notes]);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/env', '--ability', 'worktrees']);
  await ok(home, ['create', 'person', 'cy', '--lane', 'fake/env']);
  const goal = await addGoal(home, ['write the notes', '--project', 'notes']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  return { home, sessions, notes, goal, deps, ledger };
}

/** Gives `to` a task of the notes goal whose prompt carries `text`; its id. */
function give(f: Fleet, text: string, extra: string[] = [], to = 'ana'): Promise<string> {
  return assign(f.home, [to, '--goal', f.goal, '--task', text, '--done-when', 'done', ...extra]);
}

async function run(f: Fleet, id: string): Promise<StartOutcome> {
  return startTask(f.deps, { task: (await f.ledger.task(id))! });
}

/** The environment and working folder the fake tool had in `outcome`'s run. */
function seen(f: Fleet, outcome: StartOutcome): Record<string, string> {
  const file = path.join(path.dirname(f.sessions), 'fake-env', `${outcome.outcome!.session}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

/** Every prompt the fake tool got in `outcome`'s run, joined. */
function prompts(f: Fleet, outcome: StartOutcome): string {
  const file = path.join(
    path.dirname(f.sessions),
    'fake-inputs',
    `${outcome.outcome!.session}.jsonl`,
  );
  return readFileSync(file, 'utf8');
}

const same = (a: string, b: string): boolean =>
  path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** `antctl <argv>` run from `cwd`. */
async function cliIn(home: string, cwd: string, argv: string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

const read = (f: Fleet, file: string): string => readFileSync(path.join(f.notes, file), 'utf8');

describe("a worktree choice for a task that can't have one (FR-06.17, DESIGN A3, P16 phase 2)", () => {
  it('is taken with a note, and the run works in the folder itself', async () => {
    const f = await fleet();
    const given = await cli(f.home, [
      'assign',
      'ana',
      '--goal',
      f.goal,
      '--task',
      'go fake:status=failed',
      '--done-when',
      'done',
      '--worktree',
      'fresh',
    ]);
    expect(given.code, given.stderr).toBe(0);
    expect(given.stderr).toContain(
      "note: project notes's folder has no version control, so there's no worktree: the task works in the folder",
    );
    const id = await longTaskId(f.home, given.stdout);
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(same(seen(f, result).FAKE_CWD!, f.notes)).toBe(true);
    // Its prompt says where it works and what that means.
    const prompt = prompts(f, result);
    expect(prompt).toContain('## Your folder');
    expect(prompt).toContain("You work in project notes's own folder");
    expect(prompt).toContain('It has no version control: work in place.');
    // No worktree was made.
    expect(await f.ledger.worktreeOf(id)).toBeUndefined();
    expect(existsSync(path.join(f.home, 'work', 'notes'))).toBe(false);
  });

  it("takes a plan entry's choice with a note too", async () => {
    const f = await fleet();
    mkdirSync(path.join(f.home, 'plans'), { recursive: true });
    const plan = path.join(f.home, 'plans', 'p.toml');
    writeFileSync(
      plan,
      '[[task]]\nkey = "a"\nto = "cy"\ntask = "a"\ndone_when = "a"\nworktree = "fresh"\n',
    );
    const planned = await cli(f.home, ['plan', f.goal, '--file', plan]);
    expect(planned.code, planned.stderr).toBe(0);
    expect(planned.stderr).toContain(
      "note: task a: project notes's folder has no version control, so there's no worktree",
    );
  });
});

describe('file history of a run in a folder without version control (FR-12.29, FR-12.30, DESIGN A6, P16 phase 2)', () => {
  it('records what it changed, added and removed, lists it, and adds it to its report', async () => {
    const f = await fleet();
    const id = await give(f, 'go fake:status=done fake:touch=a.txt fake:rm=b.txt fake:mkdir=docs');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const runId = result.run.id;
    // Each content once in the store: a.txt and b.txt as they were, a.txt and docs/x.txt now.
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('first a\n'))))).toBe(true);
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('first b\n'))))).toBe(true);
    // Left out: node_modules (by name), and big.bin's content (over the cap).
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('dep\n'))))).toBe(false);
    expect(existsSync(blobFile(f.home, sha256(Buffer.alloc(4096, 1))))).toBe(false);
    // The run's changes, as the run's.
    const rows = await f.ledger.runFileChanges(runId);
    expect(
      rows.map((row) => [
        (row.body as { path: string }).path,
        (row.body as { change: string }).change,
      ]),
    ).toEqual([
      ['project:notes/a.txt', 'changed'],
      ['project:notes/docs/x.txt', 'created'],
      ['project:notes/b.txt', 'deleted'],
    ]);
    expect(rows.every((row) => row.actor === `run:${runId}`)).toBe(true);
    expect(rows.every((row) => row.project === 'notes')).toBe(true);
    // `history --run` lists them with the lines each added and removed.
    const listed = await ok(f.home, ['history', '--run', runId.slice(-8)]);
    expect(listed).toMatch(/changed {2}project:notes\/a\.txt {2}\+1 −1/);
    expect(listed).toMatch(/created {2}project:notes\/docs\/x\.txt {2}\+1 −0/);
    expect(listed).toMatch(/deleted {2}project:notes\/b\.txt {2}\+0 −1/);
    // `diff <task>` shows the lines, the same as `diff --run` of its one run.
    const diff = await ok(f.home, ['diff', id.slice(-8)]);
    expect(diff).toContain('-first a\n');
    expect(diff).toContain('-first b\n');
    expect(diff).toContain('+++ b/docs/x.txt');
    expect(diff).toBe(await ok(f.home, ['diff', '--run', runId.slice(-8)]));
    const json = JSON.parse(await ok(f.home, ['diff', id.slice(-8), '--json'])) as unknown;
    expect(json).toMatchObject({
      kind: 'files',
      task: id,
      files: [
        { path: 'project:notes/a.txt', added: 1, removed: 1 },
        { path: 'project:notes/b.txt', added: 0, removed: 1 },
        { path: 'project:notes/docs/x.txt', added: 1, removed: 0 },
      ],
    });
    // A file's own history, by its name in file history or its path in the folder.
    expect(await ok(f.home, ['history', 'project:notes/a.txt'])).toMatch(/changed {2}\+1 −1/);
    const fromFolder = await cliIn(f.home, f.notes, [
      'history',
      'a.txt',
      '--compare',
      String(rows[0]!.seq),
    ]);
    expect(fromFolder.code, fromFolder.stderr).toBe(0);
    expect(fromFolder.stdout).toContain('-first a');
    expect(fromFolder.stdout).toContain(`+written by ${result.outcome!.session}`);
    // The report gets the list, added by the harness.
    const report = await f.ledger.report(runId);
    expect(report?.files).toEqual([
      { path: 'a.txt', change: 'changed', undoable: true },
      { path: 'b.txt', change: 'deleted', undoable: true },
      { path: 'docs/x.txt', change: 'created', undoable: true },
    ]);
    const shown = await ok(f.home, ['ledger', 'show', id]);
    expect(shown).toContain(
      'files changed: a.txt (changed), b.txt (deleted), docs/x.txt (created)',
    );
    // Your colony's recorder neither takes the store as yours nor the folder's files as deleted.
    const recorded = await recordFolder(f.ledger, f.home);
    expect(recorded.recorded.filter((one) => /^(history|project:)/.test(one.path))).toEqual([]);
  });

  it("leaves out a repository's own files, inside it or already recorded", async () => {
    const f = await fleet();
    const head = path.join(f.notes, 'inner', '.git', 'HEAD');
    mkdirSync(path.dirname(head), { recursive: true });
    writeFileSync(head, 'ref: refs/heads/main\n');
    const id = await give(f, 'go fake:status=done fake:touch=a.txt fake:touch=inner/.git/HEAD');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(read(f, 'inner/.git/HEAD')).toMatch(/^written by /);
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('ref: refs/heads/main\n'))))).toBe(false);
    expect((await f.ledger.report(result.run.id))?.files).toEqual([
      { path: 'a.txt', change: 'changed', undoable: true },
    ]);
    const file = projectFilePath('notes', 'inner/.git/HEAD');
    const [old] = await f.ledger.recordFiles([
      {
        path: file,
        hash: sha256(Buffer.from('new')),
        text: null,
        stat: null,
        kind: 'created',
        store: { before: null, after: false },
        project: 'notes',
      },
    ]);
    const undo = await cli(f.home, ['history', file, '--undo', String(old!.row.seq)]);
    expect(undo.code).toBe(1);
    expect(undo.stderr).toContain("is git's own");
    expect(existsSync(head)).toBe(true);
  });

  it('reads at a start only the files not as the last start found them', async () => {
    const [home, notes] = [tempDir(), tempDir()];
    const file = path.join(notes, 'a.txt');
    // The same size and time whatever is in it, as a copy that keeps a file's time has.
    const write = (text: string): void => {
      writeFileSync(file, text);
      utimesSync(file, new Date('2030-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    };
    const found = async (): Promise<string | undefined> => {
      const { start } = await startFolder(home, {
        project: 'notes',
        folder: notes,
        leftOut: { names: [], paths: [] },
        capBytes: 1024,
        budgetBytes: null,
        used: () => Promise.resolve(0),
      });
      return start.files.get('a.txt')?.hash;
    };
    const [one, two] = ['one\n', 'two\n'].map((text) => sha256(Buffer.from(text)));
    write('one\n');
    expect(await found()).toBe(one);
    write('two\n');
    expect(await found()).toBe(two);
    // What the last start noted is taken as it is: here the other content's name.
    write('one\n');
    expect(await found()).toBe(one);
    const lists = path.join(home, 'history', 'seen');
    const list = path.join(lists, readdirSync(lists)[0]!);
    writeFileSync(list, readFileSync(list, 'utf8').replace(one!, two!));
    expect(await found()).toBe(two);
    // Nothing is trusted whose content isn't there to go back to.
    rmSync(blobFile(home, two!));
    expect(await found()).toBe(one);
  });

  it('undoes one file of a run, then the whole run, yours only, each undo a change', async () => {
    const f = await fleet();
    // The fake tool shows no action for what it writes: its report names the files.
    const id = await give(
      f,
      'go fake:status=done fake:touch=a.txt fake:rm=b.txt fake:touch=c.txt\nfake:outputs=file a.txt; file b.txt (removed); file c.txt',
    );
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const runId = result.run.id.slice(-8);
    // A run may not undo (FR-12.28).
    const agent = await liveRun(f.home, 'person:ana');
    const refused = await cli(f.home, ['history', '--run', runId, '--undo'], agent.env);
    expect(refused.code).toBe(3);
    expect(read(f, 'a.txt')).not.toBe('first a\n');
    await f.ledger.endRun(agent.run, { reason: 'report', detail: {} });
    // One file, by its path in the folder.
    const one = await ok(f.home, ['history', '--run', runId, '--undo', 'b.txt']);
    expect(one).toMatch(
      /undid #\d+: project:notes\/b\.txt is back to its content from before #\d+/,
    );
    expect(read(f, 'b.txt')).toBe('first b\n');
    expect(existsSync(path.join(f.notes, 'c.txt'))).toBe(true);
    // The whole run: what's done already says so.
    const all = await ok(f.home, ['history', '--run', runId, '--undo']);
    expect(all).toContain('project:notes/a.txt is back to its content from before');
    expect(all).toContain('project:notes/b.txt already has its content from before');
    expect(all).toMatch(/removed project:notes\/c\.txt, which #\d+ created/);
    expect(read(f, 'a.txt')).toBe('first a\n');
    expect(existsSync(path.join(f.notes, 'c.txt'))).toBe(false);
    // Each undo is a change of its own, yours, and can itself be undone.
    const history = await f.ledger.fileChanges(projectFilePath('notes', 'a.txt'));
    expect(history.at(-1)).toMatchObject({ actor: 'local' });
    expect((history.at(-1)!.body as { undo_of?: number }).undo_of).toBe(history[0]!.seq);
    const again = await ok(f.home, [
      'history',
      'project:notes/a.txt',
      '--undo',
      String(history.at(-1)!.seq),
    ]);
    expect(again).toContain('is back to its content from before');
    expect(read(f, 'a.txt')).toMatch(/^written by /);
  });

  it('says once, and refuses nothing, when an agent works in the folder now', async () => {
    const f = await fleet();
    const id = await give(
      f,
      'go fake:status=done fake:touch=a.txt fake:touch=c.txt\nfake:outputs=file a.txt; file c.txt',
    );
    const result = await run(f, id);
    const runId = result.run.id.slice(-8);
    const start = async (cwd: string): Promise<{ task: string; run: string }> => {
      const task = await give(f, 'more');
      const agent = 'person:ana' as const;
      const lane = 'claude-code/haiku';
      const started = await f.ledger.startRun({
        ...{ task, lane, kind: 'task', agent, why: 'test', effort: 'low', cwd },
      });
      return { task: task.slice(-8), run: started.id };
    };
    // One works in the folder, the other in a copy of its own.
    const here = await start(f.notes);
    const away = await start(path.join(f.home, 'work', 'copy'));
    const undone = await cli(f.home, ['history', '--run', runId, '--undo']);
    expect(undone.code, undone.stderr).toBe(0);
    expect(read(f, 'a.txt')).toBe('first a\n');
    expect(undone.stderr).toBe(`note: task ${here.task} works in project notes's folder now\n`);
    expect(undone.stderr).not.toContain(away.task);
    await f.ledger.endRun(here.run, { reason: 'report', detail: {} });
    const last = (await f.ledger.fileChanges(projectFilePath('notes', 'a.txt'))).at(-1)!;
    const quiet = await cli(f.home, ['history', 'project:notes/a.txt', '--undo', String(last.seq)]);
    expect(quiet.code, quiet.stderr).toBe(0);
    expect(quiet.stderr).toBe('');
  });

  it('leaves a file you edited since the run, and undoes it with --over-my-edits', async () => {
    const f = await fleet();
    const id = await give(
      f,
      'go fake:status=done fake:touch=a.txt fake:rm=b.txt\nfake:outputs=file a.txt; file b.txt (removed)',
    );
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    const runId = result.run.id.slice(-8);
    writeFileSync(path.join(f.notes, 'a.txt'), 'my later edit\n');
    const all = await cli(f.home, ['history', '--run', runId, '--undo']);
    expect(all.stderr + all.stdout).toContain(
      "project:notes/a.txt was edited since the job, so it's left as it is",
    );
    expect(all.stderr + all.stdout).toContain('--over-my-edits');
    expect(read(f, 'b.txt')).toBe('first b\n');
    expect(read(f, 'a.txt')).toBe('my later edit\n');
    const over = await ok(f.home, ['history', '--run', runId, '--undo', '--over-my-edits']);
    expect(over).toContain('project:notes/a.txt is back to its content from before');
    expect(read(f, 'a.txt')).toBe('first a\n');
    // Your version is in the history, to go back to.
    const last = (await f.ledger.fileChanges(projectFilePath('notes', 'a.txt'))).at(-1)!;
    await ok(f.home, ['history', 'project:notes/a.txt', '--undo', String(last.seq)]);
    expect(read(f, 'a.txt')).toBe('my later edit\n');
  });

  it("lists a file over the size cap but can't undo it", async () => {
    const f = await fleet();
    const id = await give(
      f,
      'go fake:status=done fake:rm=big.bin\nfake:outputs=file big.bin (removed)',
    );
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect((await f.ledger.report(result.run.id))?.files).toEqual([
      { path: 'big.bin', change: 'deleted', undoable: false },
    ]);
    const listed = await ok(f.home, ['history', '--run', result.run.id.slice(-8)]);
    expect(listed).toContain("its earlier content wasn't copied: it can't be undone");
    const undo = await cli(f.home, ['history', '--run', result.run.id.slice(-8), '--undo']);
    expect(undo.code).toBe(1);
    expect(undo.stderr).toContain("wasn't copied (over the size cap or the disk budget)");
  });

  it('records a folder over the disk budget without the copy, with a notice', async () => {
    const f = await fleet({ ...SETTINGS, disk: { ...SETTINGS.disk, budgetBytes: 4 } });
    const notices: string[] = [];
    f.deps.notice = (line) => notices.push(line);
    const id = await give(f, 'go fake:status=done fake:touch=a.txt');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(notices.join('\n')).toMatch(
      /over the disk budget .*listed in file history but not copied/,
    );
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('first a\n'))))).toBe(false);
    expect((await f.ledger.report(result.run.id))?.files).toEqual([
      { path: 'a.txt', change: 'changed', undoable: false },
    ]);
    // You're told.
    const inbox = await ok(f.home, ['inbox']);
    expect(inbox).toContain('over the disk budget');
  });

  it('says so when what the adapter asks to read after a turn is refused', async () => {
    const f = await fleet(SETTINGS, { badSteps: true });
    const notices: string[] = [];
    f.deps.notice = (line) => notices.push(line);
    const result = await run(f, await give(f, 'go fake:status=done'));
    expect(result.outcome?.reason, result.refused).toBe('report');
    expect(notices.join('\n')).toContain(
      "what the tool kept of the turn couldn't be read, so its usage is estimated",
    );
  });

  it("leaves out the setup recipe's folders when it names some, instead of the usual names", async () => {
    const f = await fleet();
    writeFileSync(
      path.join(f.home, 'team', 'projects', 'notes', 'setup.toml'),
      'build_output = ["gen"]\n',
    );
    expect(await projectLeftOut(f.home, 'notes', SETTINGS)).toEqual({ names: [], paths: ['gen'] });
    mkdirSync(path.join(f.notes, 'gen'));
    writeFileSync(path.join(f.notes, 'gen', 'out.txt'), 'generated\n');
    const id = await give(f, 'go fake:status=done fake:mkdir=gen fake:touch=a.txt');
    const result = await run(f, id);
    expect(result.outcome?.reason, result.refused).toBe('report');
    // node_modules is no longer left out by name; gen is, by the recipe.
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('dep\n'))))).toBe(true);
    expect(existsSync(blobFile(f.home, sha256(Buffer.from('generated\n'))))).toBe(false);
  });
});

describe('several runs at once in a project folder (FR-06.18, P36 point 1)', () => {
  it('starts a second task while one works in the same folder', async () => {
    const f = await fleet();
    const one = await give(f, 'one');
    const two = await give(f, 'two', [], 'cy');
    await f.ledger.setLaneStates([{ lane: 'fake/env', installed: true }]);
    const deps: DispatchDeps = {
      ...f.deps,
      host: {
        call: () => Promise.resolve(['program', 'tool-server', 'credential', 'web']),
      } as never,
      start: async ({ task, lane, why }) => {
        const { agent, kind } = agentOfOwner(task.owner!);
        const started = await f.ledger.startRun({
          task: task.id,
          lane: lane ?? task.lane!,
          kind,
          agent,
          why: why ?? 'test',
          effort: 'low',
        });
        return { run: started, done: Promise.resolve() };
      },
    };
    const pass = await dispatch(deps);
    expect(pass.started.map((started) => started.task).sort()).toEqual([one, two].sort());
    expect(pass.held).toEqual([]);
  }, 60_000);
});

describe('nothing to merge without version control (FR-06.19, DESIGN A3, P16 phase 2)', () => {
  it('says the work is in place', async () => {
    const f = await fleet();
    const id = await give(f, 'go fake:status=done fake:touch=a.txt');
    await run(f, id);
    const merged = await cli(f.home, ['merge', id.slice(-8)]);
    expect(merged.code, merged.stderr).toBe(0);
    expect(merged.stdout).toContain(
      "nothing to merge: project notes's folder has no version control, so task",
    );
    expect(merged.stdout).toContain('work is in place there');
  });

  it("answers a trigger's git requests for it with no refs", async () => {
    const f = await fleet();
    const deps = {
      ledger: f.ledger,
      git: { env: process.env, noHooks: tempDir() },
      gh: () => Promise.reject(new Error('no host')),
    } as never;
    expect(await answerRequest(deps, { kind: 'git.fetch', project: 'notes' })).toMatchObject({
      ok: true,
      data: { fetched: false, version_control: false },
    });
    expect(await answerRequest(deps, { kind: 'git.refs', project: 'notes' })).toMatchObject({
      ok: true,
      data: { refs: {}, version_control: false },
    });
  });
});

describe('the settings for project files in file history (DESIGN A9, P16 phase 2)', () => {
  it('reads the size cap in MB and the folder names', () => {
    const settings = parseSettingsText({
      history: { max_file_mb: 2, skip_folders: ['vendor'] },
    });
    expect(settings.history.maxFileBytes).toBe(2 * 1024 ** 2);
    expect(settings.history.skipFolders).toEqual(['vendor']);
    expect(DEFAULT_SETTINGS.history.maxFileBytes).toBe(5 * 1024 ** 2);
    expect(DEFAULT_SETTINGS.history.skipFolders).toContain('node_modules');
    expect(() => parseSettingsText({ history: { skip_folders: ['a/b'] } })).toThrow(/folder name/);
  });

  it("keeps every row of the store out of your colony's own history", async () => {
    const f = await fleet();
    const id = await give(f, 'go fake:status=done fake:touch=a.txt');
    await run(f, id);
    const rows = await f.ledger.history({ type: FILE_CHANGED });
    expect(rows.some((row) => (row.body as { path: string }).path.startsWith('history/'))).toBe(
      false,
    );
    expect(readdirSync(path.join(f.home, 'history', 'blobs')).length).toBeGreaterThan(0);
  });
});
