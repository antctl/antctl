// P11 phase 4: task outputs (FR-12.18, FR-12.12; ADR-0020; P11 point 0.8). A goal's task gets its
// own `outputs/<task>/` at its first run, named by ANTCTL_OUTPUTS, kept after the task is final
// and left out of file history; the brief's Outputs part says so. `antctl outputs` lists each
// output with where it is: a file in a worktree, a doc in the outputs folder and a pull request's
// link, and a file whose worktree was removed marked gone.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OUTPUTS_LINE } from '../src/briefs/render.js';
import { ModHost } from '../src/host/client.js';
import { isLeftOut } from '../src/history/recorder.js';
import { WORKTREE_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { OUTPUTS_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { outputsDir, runDirs } from '../src/runs/folder.js';
import { recordReport } from '../src/runs/runner.js';
import { startTask, type StartDeps } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { addGoal, assign, core, ok } from './goal-helpers.js';
import { cli, folder } from './work-helpers.js';

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

interface Fleet {
  home: string;
  sessions: string;
  goal: string;
  ledger: Ledger;
  deps: StartDeps;
}

async function fleet(): Promise<Fleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  await ok(home, ['create', 'person', 'ana', '--lane', 'fake/report']);
  const goal = await addGoal(home, ['ship it']);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push(ledger, { close: () => host.stop() }, { close: () => pipe.stop() });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: {
      ...DEFAULT_SETTINGS,
      runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
    },
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  return { home, sessions, goal, ledger, deps };
}

async function task(f: Fleet, lane: string, text: string): Promise<string> {
  return assign(f.home, [
    'ana',
    '--goal',
    f.goal,
    '--lane',
    lane,
    '--task',
    text,
    '--done-when',
    'it is done',
  ]);
}

/**
 * A run of `id` that worked in `cwd` and handed in `outputs`, as the harness and the run record
 * them, without an agent tool: the way a worktree's run leaves its rows.
 */
async function handedIn(
  f: Fleet,
  id: string,
  cwd: string,
  outputs: { type: string; value: string }[],
): Promise<string> {
  const run = await f.ledger.startRun({
    task: id,
    lane: 'fake/report',
    kind: 'task',
    agent: 'person:ana',
    why: 'test',
    effort: 'low',
    cwd,
  });
  await recordReport(
    f.ledger,
    { run: run.id, task: id, runKind: 'task', turn: 1, agent: 'person:ana' },
    { status: 'done', summary: 'did it', outputs, unsure: 'none', next: 'none' },
    'command',
  );
  await f.ledger.endRun(run.id, { reason: 'report', task: 'done' });
  return run.id;
}

/** A worktree of `id` at `work/acme/t/<id8>` in the ledger and on disk, holding `file`. */
async function worktree(f: Fleet, id: string, file: string): Promise<{ dir: string; rel: string }> {
  const rel = `work/acme/t/${id.slice(-8)}`;
  const dir = path.join(f.home, ...rel.split('/'));
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), 'code\n');
  await f.ledger.recordWorktree(WORKTREE_EVENTS.created, {
    path: rel,
    project: 'acme',
    kind: 'task',
    agent: 'person:ana',
    task: id,
    branch: `antctl/ana/${id.slice(-8)}`,
    base: null,
    repo: 'C:/repos/acme',
  });
  return { dir, rel };
}

describe('task outputs (FR-12.18)', () => {
  it('gives a run ANTCTL_OUTPUTS, keeps the folder after the task is done, and lists the doc and the pr', async () => {
    const f = await fleet();
    const id = await task(
      f,
      'fake/report',
      'write notes fake:doc=notes.md\nfake:outputs=doc notes.md; pr https://github.com/o/r/pull/7',
    );
    const brief = (await f.ledger.brief(id))?.text ?? '';
    expect(brief).toContain(`## Outputs\n\nnone\n\n${OUTPUTS_LINE}`);
    expect(OUTPUTS_LINE).toContain(`$${OUTPUTS_ENV}`);
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    expect(result.outcome?.reason).toBe('report');
    const doc = path.join(outputsDir(f.home, id), 'notes.md');
    expect(readFileSync(doc, 'utf8')).toContain('written by');
    // Never in file history.
    expect(isLeftOut(`outputs/${id}/notes.md`)).toBe(true);
    const listed = await ok(f.home, ['outputs', f.goal]);
    expect(listed).toContain(`doc notes.md  task ${id.slice(-8)}`);
    expect(listed).toContain(`at ${doc}`);
    expect(listed).toContain('pr https://github.com/o/r/pull/7');
    expect(listed).toContain('link https://github.com/o/r/pull/7');
    const json = JSON.parse(await ok(f.home, ['outputs', id, '--type', 'pr', '--json'])) as {
      outputs: { type: string; state: string }[];
    };
    expect(json.outputs.map((one) => [one.type, one.state])).toEqual([['pr', 'link']]);
    expect(
      (await f.ledger.history({ type: 'file.changed' })).some((row) =>
        String((row.body as { path?: string }).path).startsWith('outputs/'),
      ),
    ).toBe(false);
  });

  it("gives the variable to the run's tool, and keeps the folder after the task is done", async () => {
    const f = await fleet();
    const sessions = f.sessions;
    const id = await task(f, 'fake/env', 'show the env');
    const result = await startTask(f.deps, { task: (await f.ledger.task(id))! });
    const env = JSON.parse(
      readFileSync(
        path.join(path.dirname(sessions), 'fake-env', `${result.outcome!.session!}.json`),
        'utf8',
      ),
    ) as Record<string, string>;
    expect(env[OUTPUTS_ENV]).toBe(outputsDir(f.home, id));
    // Kept after the task is final, while its run folder goes.
    expect((await f.ledger.task(id))?.state).toBe('done');
    expect(existsSync(outputsDir(f.home, id))).toBe(true);
    expect(existsSync(runDirs(f.home, id).dir)).toBe(false);
  });

  it('lists a file in a worktree where it is, and marks one whose worktree was removed as not in your folder yet', async () => {
    const f = await fleet();
    const kept = await task(f, 'fake/report', 'one');
    const removed = await task(f, 'fake/report', 'two');
    const here = await worktree(f, kept, 'src/app.ts');
    await handedIn(f, kept, here.dir, [{ type: 'file', value: 'src/app.ts' }]);
    const gone = await worktree(f, removed, 'src/old.ts');
    await handedIn(f, removed, gone.dir, [
      { type: 'file', value: 'src/old.ts' },
      { type: 'tests', value: '3 passed' },
    ]);
    rmSync(gone.dir, { recursive: true, force: true });
    await f.ledger.recordWorktree(WORKTREE_EVENTS.removed, { path: gone.rel });
    const listed = await ok(f.home, ['outputs', f.goal]);
    expect(listed).toContain(`file src/app.ts  task ${kept.slice(-8)}`);
    expect(listed).toContain(`at ${path.join(here.dir, 'src', 'app.ts')}`);
    expect(listed).toContain(`file src/old.ts  task ${removed.slice(-8)}`);
    // P30 point 1: never "gone"; a file in a removed worktree is read from its commit.
    expect(listed).not.toContain('gone:');
    expect(listed).toContain(
      `not in your folder yet; \`antctl outputs ${removed.slice(-8)} src/old.ts\` prints it`,
    );
    expect(listed).toContain('tests 3 passed');
    // With no argument, the latest outputs; by type.
    expect(await ok(f.home, ['outputs', '--type', 'tests'])).toMatch(/^tests 3 passed/);
    const nothing = await cli(f.home, ['outputs', 'ffffffff']);
    expect(nothing.code).toBe(1);
  });
});
