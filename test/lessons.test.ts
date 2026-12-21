// P09 phase 1: lesson files and `antctl lesson add` (FR-02.02–FR-02.04, FR-01.06, FR-05.10,
// FR-09.20, FR-12.02, FR-12.10; ADR-0005 point 4, ADR-0018 point 2; P09 points 0.1–0.4): the file
// and its header, who may write a lesson for whom, its origin and project tag from the ledger, the
// `lesson.added` row and its cache, refusals, and nothing written outside your colony.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRef } from '../src/agents/names.js';
import { resolveCaller, type RunIdentity, type RunKind } from '../src/cli/caller.js';
import { recordFolder } from '../src/history/recorder.js';
import { LESSON_EVENTS, FILE_CHANGED } from '../src/ledger/ledger.js';
import {
  formatLesson,
  isMemoryPath,
  lessonFile,
  parseLesson,
  slugOf,
  type LessonHeader,
} from '../src/lessons/file.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { LANES, addGoal, assign, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

/** A folder with lanes, projects acme and shop, ana hired into both, and bo. */
async function fleet(): Promise<string> {
  const home = await folder();
  writeFileSync(
    path.join(home, 'lanes.toml'),
    `${readFileSync(path.join(home, 'lanes.toml'), 'utf8')}${LANES}`,
  );
  await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
  await ok(home, ['project', 'add', 'shop', projectFolder(home, 'shop')]);
  await ok(home, [
    'create',
    'person',
    'ana',
    '--lane',
    'claude-code/haiku',
    '--project',
    'acme',
    '--project',
    'shop',
  ]);
  await ok(home, ['create', 'person', 'bo', '--lane', 'claude-code/haiku']);
  return home;
}

/** A live run of `agent` with its token's environment; `external` as a run with web abilities. */
async function liveRun(
  home: string,
  agent: AgentRef | undefined,
  options: { task?: string; kind?: RunKind; external?: boolean } = {},
): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  return withCore(home, async (ledger) => {
    const kind = options.kind ?? (options.task === undefined ? 'wake' : 'task');
    const run = await ledger.startRun({
      kind,
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      ...(agent === undefined ? {} : { agent }),
      ...(options.task === undefined ? {} : { task: options.task }),
      ...(options.external ? { external: true } : {}),
    });
    const identity: RunIdentity = {
      run: run.id,
      task: options.task ?? null,
      runKind: kind,
      turn: 1,
      agent: agent ?? null,
      ...(options.external ? { external: true } : {}),
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, env: { [RUN_TOKEN_ENV]: token } };
  });
}

/** A task of ana's in a goal of `project` (none for no project). */
async function anaTask(home: string, project?: string): Promise<string> {
  const goal = await addGoal(home, [
    'learn things',
    ...(project === undefined ? [] : ['--project', project]),
  ]);
  return assign(home, [
    'ana',
    '--goal',
    goal.slice(-8),
    '--task',
    'Learn',
    '--done-when',
    'learned',
  ]);
}

/** The lesson file `lesson add` printed it wrote, parsed. */
function written(
  home: string,
  stdout: string,
): { file: string; header: LessonHeader; body: string } {
  const file = /to (\S+\.md)/.exec(stdout)?.[1];
  expect(file, stdout).toBeDefined();
  const parsed = parseLesson(readFileSync(path.join(home, ...file!.split('/')), 'utf8'), file!);
  expect(parsed.kind).toBe('lesson');
  if (parsed.kind !== 'lesson') throw new Error('not a lesson');
  return { file: file!, header: parsed.header, body: parsed.body };
}

/** The refusals recorded for `lesson` commands. */
async function refusals(home: string): Promise<Record<string, unknown>[]> {
  return withCore(home, async (ledger) =>
    (await ledger.history({ type: LESSON_EVENTS.refused })).map(
      (row) => row.body as Record<string, unknown>,
    ),
  );
}

describe('the lesson file (ADR-0005 point 4, P09 point 0.1)', () => {
  it('writes its header in order and reads it back', () => {
    const header: LessonHeader = {
      id: '0193b2a1-0000-7000-8000-000000000001',
      title: 'Run "pnpm check" first',
      status: 'unreviewed',
      person: 'ana',
      task: '',
      run: 'r1',
      date: new Date('2026-12-10T12:34:56.789Z'),
      origin: 'agent',
      project: 'acme',
    };
    const text = formatLesson(header, '\r\nThe body.\r\n\r\n');
    expect(text).toBe(
      [
        '+++',
        'id = "0193b2a1-0000-7000-8000-000000000001"',
        'title = "Run \\"pnpm check\\" first"',
        'status = "unreviewed"',
        'person = "ana"',
        'task = ""',
        'run = "r1"',
        'date = 2026-12-10T12:34:56Z',
        'origin = "agent"',
        'project = "acme"',
        '+++',
        'The body.',
        '',
      ].join('\n'),
    );
    const parsed = parseLesson(text, 'x.md');
    expect(parsed).toMatchObject({ kind: 'lesson', body: 'The body.\n' });
    if (parsed.kind === 'lesson') {
      expect(parsed.header.date.toISOString()).toBe('2026-12-10T12:34:56.000Z');
      expect(parsed.header.title).toBe('Run "pnpm check" first');
    }
  });

  it('reports a broken header with its line, never throws, and keeps the text', () => {
    const yaml = parseLesson('---\ntitle: x\n---\nbody\n', 'm/y.md');
    expect(yaml).toMatchObject({ kind: 'broken', line: 1 });
    if (yaml.kind === 'broken') expect(yaml.problem).toMatch(/YAML/);
    const bad = parseLesson('+++\ntitle = \n+++\nbody\n', 'm/b.md');
    expect(bad).toMatchObject({ kind: 'broken', line: 2 });
    // Lesson keys that don't check: broken, naming the key. Your knowledge file's `project`
    // tag alone is plain text with a header (ADR-0018 point 3).
    const partial = parseLesson('+++\nproject = "acme"\nstatus = "maybe"\n+++\nbody\n', 'm/p.md');
    expect(partial).toMatchObject({ kind: 'broken', problem: expect.stringMatching(/key id/) });
    if (partial.kind === 'broken') expect(partial.body).toContain('body');
    expect(parseLesson('+++\nproject = "acme"\n+++\nbody\n', 'm/k.md').kind).toBe('plain');
    expect(parseLesson('just text\n', 'm/t.md')).toEqual({ kind: 'plain', body: 'just text\n' });
  });

  it('slugs a title, at most 50 characters, and adds -2, -3 when a name is taken', () => {
    expect(slugOf('Run `pnpm check` before   you commit!')).toBe(
      'run-pnpm-check-before-you-commit',
    );
    expect(slugOf('Café déjà vu')).toBe('cafe-deja-vu');
    expect(slugOf('Ω')).toBe('lesson');
    const long = slugOf('a'.repeat(30) + ' ' + 'b'.repeat(30));
    expect(long.length).toBeLessThanOrEqual(50);
    expect(long.endsWith('-')).toBe(false);
    const home = tempDir();
    const date = new Date('2026-12-10T10:00:00Z');
    const first = lessonFile(home, 'persons/ana/memory', date, 'Same');
    expect(first).toBe('persons/ana/memory/2026-12-10-same.md');
    mkdirSync(path.join(home, 'persons', 'ana', 'memory'), { recursive: true });
    writeFileSync(path.join(home, ...first.split('/')), 'x');
    expect(lessonFile(home, 'persons/ana/memory', date, 'Same')).toBe(
      'persons/ana/memory/2026-12-10-same-2.md',
    );
    expect(isMemoryPath('persons/ana/memory/a.md')).toBe(true);
    expect(isMemoryPath('persons/ana/projects/acme/memory/a.md')).toBe(true);
    expect(isMemoryPath('persons/ana/knowledge/a.md')).toBe(false);
  });
});

describe('antctl lesson add (FR-02.03, FR-02.04, P09 point 0.2)', () => {
  it("from a person's run: every header field, a lesson.added row, and the run's file version", async () => {
    const home = await fleet();
    const task = await anaTask(home);
    const { run, env } = await liveRun(home, 'person:ana', { task });
    const out = await ok(
      home,
      ['lesson', 'add', 'Check the lockfile', '--text', 'Run it first.'],
      env,
    );
    expect(out).toMatch(/applies from ana's next run/);
    const { file, header, body } = written(home, out);
    expect(file).toMatch(/^persons\/ana\/memory\/\d{4}-\d{2}-\d{2}-check-the-lockfile\.md$/);
    expect(header).toMatchObject({
      title: 'Check the lockfile',
      status: 'unreviewed',
      person: 'ana',
      task,
      run,
      origin: 'agent',
    });
    expect(header.project).toBeUndefined();
    expect(Math.abs(header.date.getTime() - Date.now())).toBeLessThan(60_000);
    expect(header.date.getUTCMilliseconds()).toBe(0);
    expect(body).toBe('Run it first.\n');
    await withCore(home, async (ledger) => {
      const [row] = await ledger.history({ type: LESSON_EVENTS.added });
      expect(row).toMatchObject({ actor: `run:${run}`, origin: 'agent' });
      expect(row?.body).toMatchObject({ id: header.id, path: file, person: 'ana', task, run });
      expect(await ledger.lesson(header.id)).toMatchObject({
        path: file,
        person: 'ana',
        status: 'unreviewed',
        origin: 'agent',
        task,
        run,
        goneAt: null,
      });
      // FR-12.10: the file's history version is the run's.
      const versions = await ledger.fileChanges(file);
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ actor: `run:${run}`, origin: 'agent' });
      expect((await ledger.fileAuthor(file))?.runs).toEqual([run]);
    });
  });

  it('from a run that had web-search: origin external, in the header and the ledger (FR-05.10)', async () => {
    const home = await fleet();
    const task = await anaTask(home);
    const { env } = await liveRun(home, 'person:ana', { task, external: true });
    const out = await ok(home, ['lesson', 'add', 'A web fact', '--text', 'Seen online.'], env);
    const { file, header } = written(home, out);
    expect(header.origin).toBe('external');
    await withCore(home, async (ledger) => {
      const lesson = (await ledger.lesson(header.id))!;
      expect(lesson.origin).toBe('external');
      expect(await ledger.lessonOrigin(lesson)).toBe('external');
      expect((await ledger.fileChanges(file))[0]?.origin).toBe('external');
    });
  });

  it('counts a lesson external when an external run edited it later, whatever its header says (P09 point 0.4)', async () => {
    const home = await fleet();
    const out = await ok(home, ['lesson', 'add', 'Plain', '--text', 'x', '--person', 'ana']);
    const { file, header } = written(home, out);
    const { run } = await liveRun(home, 'person:ana', { external: true });
    await withCore(home, async (ledger) => {
      const lesson = (await ledger.lesson(header.id))!;
      expect(await ledger.lessonOrigin(lesson)).toBe('local');
      // The run rewrites the file, keeping a header that says `local`.
      await ledger.recordFiles([
        { path: file, hash: 'b'.repeat(64), text: 'changed', runs: [{ run, turn: 1 }] },
      ]);
      expect(await ledger.lessonOrigin(lesson)).toBe('external');
    });
  });

  it('tags a lesson from a task in a project, with and without allowed_vendors (P09 point 0.3)', async () => {
    const home = await fleet();
    const plain = await anaTask(home, 'acme');
    const first = await liveRun(home, 'person:ana', { task: plain });
    const one = written(
      home,
      await ok(home, ['lesson', 'add', 'In acme', '--text', 'a'], first.env),
    );
    expect(one.header.project).toBe('acme');
    expect(one.file).toMatch(/^persons\/ana\/memory\//);
    await ok(home, ['limit', 'set', 'acme', 'allowed_vendors', 'anthropic']);
    const limited = await anaTask(home, 'acme');
    const second = await liveRun(home, 'person:ana', { task: limited });
    const two = written(
      home,
      await ok(
        home,
        ['lesson', 'add', 'Still acme', '--text', 'b', '--project', 'acme'],
        second.env,
      ),
    );
    expect(two.header.project).toBe('acme');
    expect(two.file).toMatch(/^persons\/ana\/projects\/acme\/memory\//);
    await withCore(home, async (ledger) => {
      const rows = await ledger.history({ type: LESSON_EVENTS.added });
      expect(rows.map((row) => row.project)).toEqual(['acme', 'acme']);
      // The file's version carries the label too (ADR-0018 point 1).
      expect((await ledger.fileAuthor(two.file))?.project).toBe('acme');
    });
  });

  it("tags a wake run's lesson with its goal's project", async () => {
    const home = await fleet();
    const goal = await addGoal(home, ['plan acme', '--project', 'acme']);
    const wake = await liveRun(home, 'person:ana');
    await withCore(home, async (ledger) => {
      const full = (await ledger.goals()).find((one) => one.id.endsWith(goal.slice(-8)))!.id;
      await ledger.append({
        type: 'run.context',
        body: { run: wake.run, files: [], brief_hash: 'x', goal: full },
      });
    });
    const { header } = written(
      home,
      await ok(home, ['lesson', 'add', 'W', '--text', 'w'], wake.env),
    );
    expect(header).toMatchObject({ task: '', project: 'acme' });
  });

  it("refuses a run in one project writing another's lesson, and --person from a run", async () => {
    const home = await fleet();
    const task = await anaTask(home, 'acme');
    const { env } = await liveRun(home, 'person:ana', { task });
    const other = await cli(home, ['lesson', 'add', 'X', '--text', 'x', '--project', 'shop'], env);
    expect(other.code, other.stderr).toBe(3);
    expect(other.stderr).toMatch(/a run in project acme writes no lesson for project shop/);
    const named = await cli(home, ['lesson', 'add', 'X', '--text', 'x', '--person', 'bo'], env);
    expect(named.code, named.stderr).toBe(3);
    expect(await refusals(home)).toEqual([
      expect.objectContaining({
        command: 'lesson add',
        project: 'shop',
        by: expect.stringMatching(/^run:/),
      }),
      expect.objectContaining({ command: 'lesson add', person: 'bo' }),
    ]);
    expect(readdirSync(path.join(home, 'persons', 'ana', 'projects', 'shop', 'memory'))).toEqual(
      [],
    );
    expect(readdirSync(path.join(home, 'persons', 'bo', 'memory'))).toEqual([]);
  });

  it("refuses a bare lane's and a plain process's run, and records it (FR-09.20)", async () => {
    const home = await fleet();
    const goal = await addGoal(home, ['bare work']);
    const bareTask = await assign(home, [
      '--bare',
      '--lane',
      'claude-code/haiku',
      '--goal',
      goal.slice(-8),
      '--task',
      'Do it',
      '--done-when',
      'done',
    ]);
    const bare = await liveRun(home, 'bare', { task: bareTask });
    const fromBare = await cli(home, ['lesson', 'add', 'X', '--text', 'x'], bare.env);
    expect(fromBare.code, fromBare.stderr).toBe(3);
    expect(fromBare.stderr).toMatch(/a bare lane acts for no person, so it writes no memory/);

    const files = path.join(tempDir(), 'flow');
    mkdirSync(files);
    writeFileSync(path.join(files, 'process.md'), 'Sweep.\n');
    const make = (name: string, extra: string[]) =>
      ok(home, [
        'create',
        'process',
        name,
        '--report-to',
        'you',
        '--files',
        files,
        '--messages',
        '--lane',
        'claude-code/haiku',
        ...extra,
      ]);
    await make('sweep', []);
    await make('tidy', ['--as', 'ana']);
    const processRun = async (name: string) => {
      const task = await withCore(
        home,
        async (ledger) =>
          (
            await ledger
              .as(resolveCaller({}))
              .createTask({ kind: 'check', title: name, lane: 'claude-code/haiku' })
          ).id,
      );
      return liveRun(home, `process:${name}`, { task, kind: 'process' });
    };
    const sweep = await processRun('sweep');
    const fromSweep = await cli(home, ['lesson', 'add', 'X', '--text', 'x'], sweep.env);
    expect(fromSweep.code, fromSweep.stderr).toBe(3);
    expect(fromSweep.stderr).toMatch(/process sweep runs as no person/);
    expect((await refusals(home)).map((one) => one.command)).toEqual(['lesson add', 'lesson add']);

    // A process with an `as` grant writes into that person's memory.
    const tidy = await processRun('tidy');
    const { file, header } = written(
      home,
      await ok(home, ['lesson', 'add', 'Tidy', '--text', 't'], tidy.env),
    );
    expect(file).toMatch(/^persons\/ana\/memory\//);
    expect(header.person).toBe('ana');
  });

  it('writes yours reviewed, with origin local, for the person you name', async () => {
    const home = await fleet();
    const out = await ok(home, ['lesson', 'add', 'Yours', '--text', 'Mine.', '--person', 'ana']);
    const { header } = written(home, out);
    expect(header).toMatchObject({
      status: 'reviewed',
      origin: 'local',
      task: '',
      run: '',
      person: 'ana',
    });
    await withCore(home, async (ledger) => {
      const [row] = await ledger.history({ type: LESSON_EVENTS.added });
      expect(row).toMatchObject({ actor: 'local', origin: 'local' });
    });
    const shop = written(
      home,
      await ok(home, [
        'lesson',
        'add',
        'Shop',
        '--text',
        's',
        '--person',
        'ana',
        '--project',
        'shop',
      ]),
    );
    expect(shop.file).toMatch(/^persons\/ana\/projects\/shop\/memory\//);
    expect(shop.header.project).toBe('shop');
    // Usage: no person, an unknown one, a project the person isn't hired into.
    expect((await cli(home, ['lesson', 'add', 'X', '--text', 'x'])).code).toBe(2);
    expect((await cli(home, ['lesson', 'add', 'X', '--text', 'x', '--person', 'zed'])).code).toBe(
      2,
    );
    const notHired = await cli(home, [
      'lesson',
      'add',
      'X',
      '--text',
      'x',
      '--person',
      'bo',
      '--project',
      'acme',
    ]);
    expect(notHired.code).toBe(2);
    expect(notHired.stderr).toMatch(/bo isn't hired into project acme/);
  });

  it('takes its text from --file or stdin, one way only, without a header of its own', async () => {
    const home = await fleet();
    const file = path.join(tempDir(), 'lesson.md');
    writeFileSync(file, 'From a file.\r\n');
    const fromFile = written(
      home,
      await ok(home, ['lesson', 'add', 'F', '--file', file, '--person', 'ana']),
    );
    expect(fromFile.body).toBe('From a file.\n');
    let stdout = '';
    const { main } = await import('../src/cli/main.js');
    const code = await main(['lesson', 'add', 'S', '-', '--person', 'ana', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: home,
      homedir: tempDir(),
      readAll: () => Promise.resolve('From stdin.\n'),
    });
    expect(code).toBe(0);
    expect(written(home, stdout).body).toBe('From stdin.\n');
    expect((await cli(home, ['lesson', 'add', 'X', '--person', 'ana'])).code).toBe(2);
    expect(
      (await cli(home, ['lesson', 'add', 'X', '--text', 'a', '--file', file, '--person', 'ana']))
        .code,
    ).toBe(2);
    const headed = await cli(home, [
      'lesson',
      'add',
      'X',
      '--text',
      '+++\na = 1\n+++\nx',
      '--person',
      'ana',
    ]);
    expect(headed.code).toBe(2);
    expect(headed.stderr).toMatch(/without a header/);
  });

  it('gives two lessons with one title on one day -2', async () => {
    const home = await fleet();
    const first = written(
      home,
      await ok(home, ['lesson', 'add', 'Same title', '--text', '1', '--person', 'ana']),
    );
    const second = written(
      home,
      await ok(home, ['lesson', 'add', 'Same title', '--text', '2', '--person', 'ana']),
    );
    expect(second.file).toBe(first.file.replace(/\.md$/, '-2.md'));
    expect(second.header.id).not.toBe(first.header.id);
  });

  it('writes nothing outside your colony (FR-02.02)', async () => {
    const home = await fleet();
    const outside = tempDir();
    const task = await anaTask(home);
    const { env } = await liveRun(home, 'person:ana', { task });
    await ok(home, ['lesson', 'add', 'Here', '--text', 'h'], env);
    await ok(home, [
      'lesson',
      'add',
      'There',
      '--text',
      't',
      '--person',
      'ana',
      '--project',
      'acme',
    ]);
    // A traversal in a name is no person or project.
    expect(
      (await cli(home, ['lesson', 'add', 'X', '--text', 'x', '--person', '../ana'])).code,
    ).toBe(2);
    expect(
      (
        await cli(home, [
          'lesson',
          'add',
          'X',
          '--text',
          'x',
          '--person',
          'ana',
          '--project',
          '../../x',
        ])
      ).code,
    ).toBe(2);
    expect(readdirSync(outside)).toEqual([]);
    await withCore(home, async (ledger) => {
      for (const row of await ledger.history({ type: LESSON_EVENTS.added })) {
        const file = (row.body as { path: string }).path;
        expect(file.startsWith('persons/ana/')).toBe(true);
        expect(existsSync(path.join(home, ...file.split('/')))).toBe(true);
      }
      const changed = (await ledger.history({ type: FILE_CHANGED })).map(
        (row) => (row.body as { path: string }).path,
      );
      expect(changed.every((file) => !file.startsWith('..') && !path.isAbsolute(file))).toBe(true);
    });
  });

  it('rebuilds the lessons cache from the lesson rows and file history', async () => {
    const home = await fleet();
    const kept = written(
      home,
      await ok(home, ['lesson', 'add', 'Kept', '--text', 'k', '--person', 'ana']),
    );
    const gone = written(
      home,
      await ok(home, ['lesson', 'add', 'Gone', '--text', 'g', '--person', 'ana']),
    );
    const { rmSync } = await import('node:fs');
    rmSync(path.join(home, ...gone.file.split('/')));
    await withCore(home, async (ledger) => {
      await recordFolder(ledger, home);
      expect((await ledger.lessons({ person: 'ana' })).map((one) => one.id)).toEqual([
        kept.header.id,
      ]);
      expect((await ledger.lesson(gone.header.id))?.goneAt).not.toBeNull();
    });
    await ok(home, ['ledger', 'rebuild']);
    await withCore(home, async (ledger) => {
      expect((await ledger.lessons()).map((one) => one.id)).toEqual([kept.header.id]);
      expect((await ledger.lesson(gone.header.id))?.goneAt).not.toBeNull();
      expect(await ledger.lesson(kept.header.id)).toMatchObject({
        status: 'reviewed',
        origin: 'local',
      });
    });
  });
});
