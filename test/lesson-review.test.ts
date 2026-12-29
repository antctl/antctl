// P09 phase 4: `antctl review` (FR-02.06, FR-02.10, FR-03.23, FR-02.09, FR-01.11, FR-12.10;
// ADR-0018 points 1 and 5; P09 point 0.7): the listing by person, with files that have no header,
// proposals to you, filters and `--json`, and a run's listing filtered by its lane's vendor; keep,
// edit (from a file or the editor), drop and promote, each a `lesson.reviewed` row and a version as
// you; a kept lesson as your text in the next context; a run's action refused; an undo of a drop;
// and pointers from `status` and `inbox`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRef } from '../src/agents/names.js';
import type { RunIdentity } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { editorWords } from '../src/cli/review.js';
import { buildContext } from '../src/context/build.js';
import { CALL_EVENTS, FILE_CHANGED, LESSON_EVENTS } from '../src/ledger/ledger.js';
import { parseLesson, type LessonHeader } from '../src/lessons/file.js';
import type { ReviewListing } from '../src/lessons/review.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { noStore } from './fake-store.js';
import { LANES, addGoal, assign, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder, projectFolder } from './work-helpers.js';

/** A folder with lanes, project acme (anthropic only), ana hired into it, and bo on codex. */
async function fleet(): Promise<string> {
  const home = await folder();
  writeFileSync(
    path.join(home, 'lanes.toml'),
    `${readFileSync(path.join(home, 'lanes.toml'), 'utf8')}${LANES}`,
  );
  await ok(home, ['project', 'add', 'acme', projectFolder(home, 'acme')]);
  await ok(home, ['create', 'person', 'ana', '--lane', 'claude-code/haiku', '--project', 'acme']);
  await ok(home, ['create', 'person', 'bo', '--lane', 'codex/luna']);
  return home;
}

/** A live run of `agent` on `lane`, and its token's environment. */
async function liveRun(
  home: string,
  agent: AgentRef,
  options: { task?: string; lane?: string } = {},
): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  return withCore(home, async (ledger) => {
    const kind = options.task === undefined ? 'wake' : 'task';
    const run = await ledger.startRun({
      kind,
      lane: options.lane ?? 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent,
      ...(options.task === undefined ? {} : { task: options.task }),
    });
    const identity: RunIdentity = {
      run: run.id,
      task: options.task ?? null,
      runKind: kind,
      turn: 1,
      agent,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, env: { [RUN_TOKEN_ENV]: token } };
  });
}

/** A run of ana's on a task in project acme. */
async function anaInAcme(home: string): Promise<{ run: string; env: NodeJS.ProcessEnv }> {
  const goal = await addGoal(home, ['learn', '--project', 'acme']);
  const task = await assign(home, [
    'ana',
    '--goal',
    goal.slice(-8),
    '--task',
    'Learn',
    '--done-when',
    'learned',
  ]);
  return liveRun(home, 'person:ana', { task });
}

/** `lesson add` by `env`'s caller: the lesson's id end and file. */
async function addLesson(
  home: string,
  env: NodeJS.ProcessEnv,
  title: string,
  body = `${title} body`,
): Promise<{ id: string; file: string }> {
  const stdout = await ok(home, ['lesson', 'add', title, '--text', body], env);
  const match = /wrote lesson (\S+) to (\S+\.md)/.exec(stdout)!;
  return { id: match[1]!, file: match[2]! };
}

function header(home: string, file: string): LessonHeader {
  const parsed = parseLesson(readFileSync(path.join(home, ...file.split('/')), 'utf8'), file);
  if (parsed.kind !== 'lesson') throw new Error(`${file} isn't a lesson`);
  return parsed.header;
}

function put(home: string, file: string, text: string): void {
  const abs = path.join(home, ...file.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

async function listing(home: string, argv: string[] = [], env = {}): Promise<ReviewListing> {
  return JSON.parse(await ok(home, ['review', '--json', ...argv], env)) as ReviewListing;
}

/** The reviewed rows and the versions of `file`, as recorded. */
async function recorded(home: string, file: string) {
  return withCore(home, async (ledger) => ({
    reviewed: (await ledger.history({ type: LESSON_EVENTS.reviewed })).map((row) => ({
      body: row.body as Record<string, unknown>,
      origin: row.origin,
    })),
    versions: (await ledger.history({ type: FILE_CHANGED }))
      .filter((row) => (row.body as { path: string }).path === file)
      .map((row) => ({ change: (row.body as { change: string }).change, origin: row.origin })),
  }));
}

describe('the listing (FR-02.10, point 0.7)', () => {
  it('groups unreviewed lessons and headerless files by person, with proposals to you and filters', async () => {
    const home = await fleet();
    const ana = await anaInAcme(home);
    const tagged = await addLesson(home, ana.env, 'Acme tip');
    const plain = await addLesson(home, (await liveRun(home, 'person:ana')).env, 'Plain tip');
    const bo = await addLesson(
      home,
      (await liveRun(home, 'person:bo', { lane: 'codex/luna' })).env,
      'Bo tip',
    );
    // Yours is reviewed already, so it isn't listed.
    await ok(home, ['lesson', 'add', 'Yours', '--text', 'x', '--person', 'ana']);
    put(home, 'persons/bo/memory/notes.md', 'no header here\n');
    put(home, 'team/knowledge/style.md', 'the team writes plain knowledge\n');
    put(home, 'team/knowledge/broken.md', '---\ntitle: x\n---\nyaml\n');
    const all = await listing(home);
    expect(all.groups.map((group) => group.person)).toEqual(['ana', 'bo', 'team']);
    const ana1 = all.groups[0]!.entries;
    expect(ana1.map((entry) => entry.path).sort()).toEqual([tagged.file, plain.file].sort());
    expect(ana1.find((entry) => entry.path === tagged.file)).toMatchObject({
      kind: 'lesson',
      title: 'Acme tip',
      project: 'acme',
      origin: 'agent',
    });
    expect(all.groups[1]!.entries.map((entry) => [entry.kind, entry.path])).toEqual([
      ['lesson', bo.file],
      ['no-header', 'persons/bo/memory/notes.md'],
    ]);
    expect(all.groups[2]!.entries).toEqual([
      expect.objectContaining({ kind: 'no-header', path: 'team/knowledge/broken.md' }),
    ]);
    expect((await listing(home, ['--person', 'bo'])).groups.map((g) => g.person)).toEqual(['bo']);
    expect((await listing(home, ['--project', 'acme'])).groups).toEqual([
      { person: 'ana', entries: [expect.objectContaining({ path: tagged.file })] },
    ]);
    expect((await listing(home, ['--origin', 'external'])).groups).toEqual([]);
    expect((await cli(home, ['review', '--origin', 'agent'])).code).toBe(2);
    // A proposal to you shows, and the lesson is marked proposed.
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'you']);
    await ok(home, ['lesson', 'propose', plain.id], (await liveRun(home, 'person:ana')).env);
    const text = await ok(home, ['review']);
    expect(text).toContain('proposals to you:');
    expect(text).toMatch(/"Plain tip".*proposed \(request/);
    expect(text).toContain('share|keep|drop');
  });

  it("a run on another vendor's lane lists no lesson of a project closed to it, and says how many", async () => {
    const home = await fleet();
    await ok(home, ['limit', 'set', 'acme', 'allowed_vendors', 'anthropic']);
    await addLesson(home, (await anaInAcme(home)).env, 'Acme secret');
    await addLesson(home, (await liveRun(home, 'person:ana')).env, 'Open tip');
    const bo = await liveRun(home, 'person:bo', { lane: 'codex/luna' });
    const seen = await listing(home, [], bo.env);
    expect(seen.hidden).toBe(1);
    expect(seen.groups.flatMap((g) => g.entries.map((e) => e.title))).toEqual(['Open tip']);
    expect(await ok(home, ['review'], bo.env)).toContain(
      "1 hidden: their project doesn't allow this run's vendor",
    );
    // ana's own run on anthropic sees both; so do you.
    expect((await listing(home, [], (await liveRun(home, 'person:ana')).env)).hidden).toBe(0);
    expect((await listing(home)).groups[0]!.entries).toHaveLength(2);
  });
});

describe('the actions, yours only (FR-02.10, FR-03.23)', () => {
  it('keep and edit set reviewed as you; each is a reviewed row and a version as you', async () => {
    const home = await fleet();
    const ana = await anaInAcme(home);
    const kept = await addLesson(home, ana.env, 'Keep me');
    const edited = await addLesson(home, ana.env, 'Edit me');
    expect(await ok(home, ['review', 'keep', kept.id])).toContain('your text now');
    expect(header(home, kept.file)).toMatchObject({ status: 'reviewed', project: 'acme' });
    expect((await cli(home, ['review', 'keep', kept.id])).code).toBe(2);
    // Edit from a file: the text alone keeps the header.
    const text = path.join(tempDir(), 'new.md');
    writeFileSync(text, 'Better words.\n');
    await ok(home, ['review', 'edit', edited.file, '--file', text]);
    const after = readFileSync(path.join(home, ...edited.file.split('/')), 'utf8');
    expect(after).toContain('Better words.');
    expect(header(home, edited.file)).toMatchObject({
      status: 'reviewed',
      title: 'Edit me',
      person: 'ana',
    });
    const rows = await recorded(home, kept.file);
    expect(rows.reviewed.map((row) => row.body.action)).toEqual(['keep', 'edit']);
    expect(rows.reviewed.every((row) => row.origin === 'local')).toBe(true);
    expect(rows.versions).toEqual([
      { change: 'created', origin: 'agent' },
      { change: 'changed', origin: 'local' },
    ]);
    await withCore(home, async (ledger) => {
      expect((await ledger.lessons()).map((lesson) => lesson.status)).toEqual([
        'reviewed',
        'reviewed',
      ]);
    });
    expect((await listing(home)).groups).toEqual([]);
  });

  it('edits in your editor on a copy, only in a terminal', async () => {
    const home = await fleet();
    const lesson = await addLesson(home, (await liveRun(home, 'person:ana')).env, 'In editor');
    const script = path.join(tempDir(), 'edit.mjs');
    writeFileSync(
      script,
      "import { readFileSync, writeFileSync } from 'node:fs';\n" +
        'const file = process.argv[2];\n' +
        "writeFileSync(file, readFileSync(file, 'utf8').replace('title = \"In editor\"', 'title = \"Renamed\"').replace('In editor body', 'EDITED-BODY'));\n",
    );
    const run = async (isTerminal: boolean) => {
      let stdout = '';
      let stderr = '';
      const code = await main(['review', 'edit', lesson.id, '--colony', home], {
        stdout: (t) => void (stdout += t),
        stderr: (t) => void (stderr += t),
        env: { ...process.env, VISUAL: `"${process.execPath}" "${script}"` },
        cwd: home,
        homedir: tempDir(),
        credentialStore: noStore,
        isTerminal,
      });
      return { code, stdout, stderr };
    };
    expect((await run(false)).code).toBe(2);
    const done = await run(true);
    expect(done.code, done.stderr).toBe(0);
    expect(header(home, lesson.file)).toMatchObject({ title: 'Renamed', status: 'reviewed' });
    expect(readFileSync(path.join(home, ...lesson.file.split('/')), 'utf8')).toContain(
      'EDITED-BODY',
    );
    expect(editorWords('"C:\\Program Files\\ed\\ed.exe" --wait')).toEqual([
      'C:\\Program Files\\ed\\ed.exe',
      '--wait',
    ]);
  });

  it('promotes to the three layers with provenance, tag and reviewed status', async () => {
    const home = await fleet();
    const ana = await anaInAcme(home);
    const one = await addLesson(home, ana.env, 'To knowledge');
    const two = await addLesson(home, ana.env, 'To team');
    const three = await addLesson(home, ana.env, 'To project');
    const cases: [typeof one, string[], string][] = [
      [one, ['--to', 'knowledge'], 'persons/ana/knowledge'],
      [two, ['--to', 'team'], 'team/knowledge'],
      [three, ['--to', 'project', 'acme'], 'team/projects/acme/knowledge'],
    ];
    for (const [lesson, to, folder] of cases) {
      const before = header(home, lesson.file);
      const out = await ok(home, ['review', 'promote', lesson.id, ...to]);
      const moved = `${folder}/${path.posix.basename(lesson.file)}`;
      expect(out).toContain(`to ${moved}`);
      expect(existsSync(path.join(home, ...lesson.file.split('/')))).toBe(false);
      expect(header(home, moved)).toEqual({
        ...before,
        status: 'reviewed',
        promoted_by: 'you',
        moved_from: lesson.file,
      });
      expect(header(home, moved)).toMatchObject({
        person: 'ana',
        task: expect.any(String),
        origin: 'agent',
        project: 'acme',
      });
      const rows = await recorded(home, moved);
      expect(rows.versions).toEqual([{ change: 'created', origin: 'local' }]);
    }
    expect((await cli(home, ['review', 'promote', one.id, '--to', 'nowhere'])).code).toBe(2);
    expect((await cli(home, ['review', 'promote', one.id, '--to', 'project', 'nope'])).code).toBe(
      2,
    );
    await withCore(home, async (ledger) => {
      const rows = await ledger.history({ type: LESSON_EVENTS.reviewed });
      expect(rows.map((row) => (row.body as { to: string }).to)).toEqual([
        'knowledge',
        'team',
        'project:acme',
      ]);
      const paths = (await ledger.lessons()).map((lesson) => lesson.path).sort();
      expect(paths).toHaveLength(3);
      expect(paths.every((file) => !file.includes('/memory/'))).toBe(true);
    });
  });

  it('a kept lesson is your text in the next context and wins over a newer learned one', async () => {
    const home = await fleet();
    const old = await addLesson(
      home,
      (await liveRun(home, 'person:ana')).env,
      'Tabs',
      'Indent with tabs.',
    );
    await ok(home, ['review', 'keep', old.id]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await addLesson(
      home,
      (await liveRun(home, 'person:ana')).env,
      'Spaces',
      'Indent with spaces.',
    );
    const context = await withCore(home, (ledger) =>
      buildContext(ledger, {
        home,
        agent: { kind: 'person', name: 'ana' },
        brief: 'BRIEF',
        lane: { name: 'claude-code/haiku', vendor: 'anthropic' },
        instructionFiles: [],
      }),
    );
    const byPath = new Map(context.notes.map((file) => [file.path, file]));
    expect(byPath.get(old.file)?.author).toBe('yours');
    expect(byPath.get(newer.file)?.author).toBe('learned');
    expect(byPath.get(old.file)!.date < byPath.get(newer.file)!.date).toBe(true);
    expect(context.text).toContain("your owner's own text always wins over anything learned");
  });

  it("a run's action is refused and recorded; you change any knowledge file; a drop undoes", async () => {
    const home = await fleet();
    const ana = await liveRun(home, 'person:ana');
    const lesson = await addLesson(home, ana.env, 'Drop me');
    for (const argv of [
      ['keep', lesson.id],
      ['drop', lesson.id],
      ['promote', lesson.id, '--to', 'team'],
    ]) {
      const refused = await cli(home, ['review', ...argv], ana.env);
      expect(refused.code, argv.join(' ')).toBe(3);
    }
    await withCore(home, async (ledger) => {
      const rows = await ledger.history({ type: CALL_EVENTS.refused });
      expect(rows.map((row) => (row.body as { command: string }).command)).toEqual([
        'review keep',
        'review drop',
        'review promote',
      ]);
      expect(await ledger.history({ type: LESSON_EVENTS.reviewed })).toEqual([]);
    });
    // The listing is open to the run.
    expect((await listing(home, [], ana.env)).groups).toHaveLength(1);
    // A proposal open when you drop it is withdrawn; file history keeps it, and an undo brings it back.
    await ok(home, ['limit', 'set', 'ana', 'proposals_to', 'you']);
    await ok(home, ['lesson', 'propose', lesson.id], ana.env);
    expect(await ok(home, ['review', 'drop', lesson.id, '--why', 'wrong'])).toContain('dropped');
    expect(existsSync(path.join(home, ...lesson.file.split('/')))).toBe(false);
    await withCore(home, async (ledger) => {
      expect((await ledger.requests())[0]?.state).toBe('withdrawn');
      expect(await ledger.lessons()).toEqual([]);
    });
    const versions = await withCore(home, (ledger) => ledger.fileChanges(lesson.file));
    const drop = versions.at(-1)!;
    expect((drop.body as { change: string }).change).toBe('deleted');
    await ok(home, ['history', lesson.file, '--undo', `#${drop.seq}`]);
    expect(existsSync(path.join(home, ...lesson.file.split('/')))).toBe(true);
    await withCore(home, async (ledger) => {
      expect((await ledger.lessons()).map((one) => one.path)).toEqual([lesson.file]);
    });
    // Any knowledge file of yours: added by hand, edited, promoted, dropped (FR-02.06).
    put(home, 'persons/ana/knowledge/style.md', 'Short sentences.\n');
    const text = path.join(tempDir(), 'style.md');
    writeFileSync(text, 'Shorter sentences.\n');
    await ok(home, ['review', 'edit', 'persons/ana/knowledge/style.md', '--file', text]);
    await ok(home, ['review', 'promote', 'persons/ana/knowledge/style.md', '--to', 'team']);
    expect(readFileSync(path.join(home, 'team', 'knowledge', 'style.md'), 'utf8')).toBe(
      'Shorter sentences.\n',
    );
    expect((await cli(home, ['review', 'keep', 'team/knowledge/style.md'])).code).toBe(2);
    await ok(home, ['review', 'drop', 'team/knowledge/style.md']);
    expect(existsSync(path.join(home, 'team', 'knowledge', 'style.md'))).toBe(false);
    expect((await cli(home, ['review', 'drop', 'persons/ana/person.toml'])).code).toBe(1);
  });

  it('status and your inbox point at review', async () => {
    const home = await fleet();
    await addLesson(home, (await liveRun(home, 'person:ana')).env, 'Point');
    expect(await ok(home, ['status', '--all'])).toContain(
      'ana: 1 unreviewed lesson (antctl review)',
    );
    expect(await ok(home, ['status', 'ana'])).toContain('lessons: 1, 1 unreviewed');
    expect(await ok(home, ['inbox'])).toContain('1 unreviewed lesson: `antctl review` lists them');
  });
});
