// What antctl does by itself never deletes or overwrites work without keeping it and saying so: the
// git parts, on scratch repositories. The undo of a project's file is in no-version-control.test.ts,
// the lint rule that keeps the list of files that may delete in repo-rules.test.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Ledger, WorktreeRow } from '../src/ledger/ledger.js';
import { copyBase } from '../src/merge/join.js';
import { notSavedIn, notSavedWords } from '../src/reports/saved.js';
import { fastForward, keptWords, openAside, restoreAside } from '../src/worktrees/aside.js';
import { commitOfNow, joinCopies, type CopyToJoin } from '../src/worktrees/copies.js';
import { noteCopied } from '../src/worktrees/copied.js';
import type { GitEnv } from '../src/worktrees/git.js';
import { addAll, saveWork } from '../src/worktrees/save.js';
import { removeWorktree, unsavedWork, type WorktreeDeps } from '../src/worktrees/worktrees.js';
import { envWith, tempDir } from './helpers.js';
import { git, scratchRepo as anyRepo } from './repo-helpers.js';

const deps = (): GitEnv => ({ env: envWith({}) as Record<string, string>, noHooks: tempDir() });
const identity = async (): Promise<readonly string[]> => [
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
];

/** A scratch repository that keeps line ends as written, whatever this machine's git does. */
function scratchRepo(files: Record<string, string> = {}) {
  const made = anyRepo(files);
  git(made.repo, 'config', 'core.autocrlf', 'false');
  return made;
}

function put(root: string, name: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), text);
}
const read = (root: string, name: string): string => readFileSync(path.join(root, name), 'utf8');

/** A copy of `repo` on a branch of its own, and its work committed as a run leaves it. */
function copyOf(repo: string, name: string, commit: string) {
  const dir = path.join(tempDir(), name);
  git(repo, 'worktree', 'add', '--quiet', '-b', name, dir, commit);
  const done = (base: string): CopyToJoin => {
    git(dir, 'add', '-A', '-f');
    git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'work');
    return { id: name, dir, base, head: git(dir, 'rev-parse', 'HEAD') };
  };
  return { dir, done };
}

/** A repository inside `root` at `name`, with one commit. */
function innerRepo(root: string, name: string, files: Record<string, string>): void {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet');
  for (const [file, text] of Object.entries(files)) put(dir, file, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'inner');
}

describe('a merge keeps every agent’s work', () => {
  it('counts a copy’s changes only from a base its commit grew from', async () => {
    const { repo, first } = scratchRepo();
    const at = copyOf(repo, 'a', first);
    put(at.dir, 'a.txt', 'a\n');
    const { head } = at.done(first);
    // The folder as it is later, holding another copy's work: A's commit didn't grow from it.
    put(repo, 'b.txt', 'b\n');
    const later = await commitOfNow(deps(), repo);
    const rows = [
      { seq: 1, body: { path: 'p', task: 't', base: first, snapshot: true } },
      { seq: 2, body: { path: 'p', task: 't', base: later, snapshot: true } },
    ];
    const ledger = {
      history: (filter: { type: string }) =>
        Promise.resolve(filter.type.includes('created') ? rows : []),
    } as unknown as Ledger;
    expect(await copyBase(ledger, 't', { git: deps(), repo, commit: head })).toBe(first);
  });

  it('is a conflict when one copy adds a file where another added a folder', async () => {
    const { repo } = scratchRepo();
    const now = await commitOfNow(deps(), repo);
    const [one, two] = [copyOf(repo, 'one', now), copyOf(repo, 'two', now)];
    put(one.dir, 'data/x', 'x\n');
    put(two.dir, 'data', 'a file\n');
    const out = await joinCopies(deps(), repo, [one.done(now), two.done(now)]);
    expect(out.joined.map((each) => each.id)).toEqual(['one']);
    expect(out.conflicts).toMatchObject([{ id: 'two', files: ['data'] }]);
    expect(read(repo, 'data/x')).toBe('x\n');
  });
});

describe('your ignored files stay', () => {
  it('leaves them when a copy is joined, a folder too, and names them', async () => {
    const { repo } = scratchRepo({ '.gitignore': '.env\ncache\n' });
    put(repo, '.env', 'mine\n');
    put(repo, 'cache/keep.txt', 'mine\n');
    const now = await commitOfNow(deps(), repo);
    const one = copyOf(repo, 'one', now);
    put(one.dir, '.env', 'the job’s\n');
    put(one.dir, 'cache', 'a file of that name\n');
    put(one.dir, 'new.txt', 'new\n');
    const out = await joinCopies(deps(), repo, [one.done(now)]);
    expect(out.conflicts).toEqual([]);
    expect(out.kept).toEqual(['.env', 'cache/']);
    expect(read(repo, '.env')).toBe('mine\n');
    expect(read(repo, 'cache/keep.txt')).toBe('mine\n');
    expect(read(repo, 'new.txt')).toBe('new\n');
    expect(keptWords(out.kept)).toBe(
      "your own .env and cache/ stay as they are, the job's versions of them were left out",
    );
  });

  it('leaves them when your checkout is fast-forwarded over them', async () => {
    const { repo, first } = scratchRepo({ '.gitignore': '.env\n' });
    git(repo, 'checkout', '--quiet', '-b', 'job');
    put(repo, '.env', 'the job’s\n');
    put(repo, 'new.txt', 'new\n');
    git(repo, 'add', '-f', '-A');
    git(repo, 'commit', '--quiet', '-m', 'work');
    const made = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '--quiet', 'main');
    put(repo, '.env', 'mine\n');
    const done = await fastForward(deps(), repo, 'main', first, made);
    expect(done.ff.code, done.ff.stderr).toBe(0);
    expect(done.kept).toEqual(['.env']);
    expect(done.said).toEqual([]);
    expect(read(repo, '.env')).toBe('mine\n');
    expect(read(repo, 'new.txt')).toBe('new\n');
  });

  it('puts back what a process that died had put aside', async () => {
    const { repo } = scratchRepo();
    put(repo, '.env', 'mine\n');
    const aside = await openAside(deps(), repo, repo);
    aside.take(path.join(repo, '.env'), {});
    expect(existsSync(path.join(repo, '.env'))).toBe(false);
    // While the one that put it aside runs, it is left to it.
    expect(await restoreAside(deps(), repo)).toEqual([]);
    expect(existsSync(path.join(repo, '.env'))).toBe(false);
    // As after it died: nobody holds the note.
    const root = path.join(repo, '.git', 'antctl-aside');
    const note = path.join(root, readdirSync(root)[0]!, 'note.json');
    writeFileSync(
      note,
      JSON.stringify({ ...JSON.parse(readFileSync(note, 'utf8')), holder: null }),
    );
    expect(await restoreAside(deps(), repo)).toEqual([]);
    expect(read(repo, '.env')).toBe('mine\n');
  });
});

describe('saving a job’s work', () => {
  it('saves the files of a repository of its own as normal files, leaving it as it was', async () => {
    const { repo, first } = scratchRepo();
    innerRepo(repo, 'tool', { 'main.js': 'x\n', '.gitignore': 'out/\n' });
    put(repo, 'tool/out/built', 'ignored\n');
    const added = await addAll(deps(), repo, first);
    expect(added).toMatchObject({ inner: ['tool'], unsaved: [] });
    expect(git(repo, 'ls-files', 'tool').split('\n')).toEqual(['tool/.gitignore', 'tool/main.js']);
    expect(git(path.join(repo, 'tool'), 'log', '--format=%s')).toBe('inner');
  });

  it('tries a save that failed once more, and gives up after that', async () => {
    const { repo, first } = scratchRepo();
    put(repo, 'a.txt', 'a\n');
    let tries = 0;
    const saved = await saveWork(deps(), repo, {
      message: 'job',
      base: first,
      identity: () => (++tries === 1 ? Promise.reject(new Error('held')) : identity()),
    });
    expect(tries).toBe(2);
    expect(saved.sha).toBe(git(repo, 'rev-parse', 'HEAD'));
    put(repo, 'b.txt', 'b\n');
    tries = 0;
    await expect(
      saveWork(deps(), repo, {
        message: 'job',
        base: first,
        identity: () => (tries++, Promise.reject(new Error('still held'))),
      }),
    ).rejects.toThrow('still held');
    expect(tries).toBe(2);
  });

  it('says where the work of a job that couldn’t be saved is', () => {
    const one = notSavedIn({
      commit_failed: 'git commit failed in C:/copy: index is locked\nmore',
      saved_in: 'C:/copy',
    })!;
    expect(notSavedWords(one)).toBe('not saved: index is locked; its work is in C:/copy');
    expect(notSavedIn({})).toBeUndefined();
  });
});

describe('a file antctl copied into the copy itself', () => {
  it('is never committed, and is not work that would be lost', async () => {
    const { repo, first } = scratchRepo({ 'kept.env': 'the project’s\n' });
    const { dir } = copyOf(repo, 'one', first);
    put(dir, '.env', 'secret\n');
    noteCopied(dir, '.env', false);
    // Copied over a file of the project with the same text: that one stays the project's.
    noteCopied(dir, 'kept.env', true);
    expect(await unsavedWork(deps(), dir)).toBeUndefined();
    put(dir, 'new.txt', 'new\n');
    const added = await addAll(deps(), dir, first);
    expect(added.left).toEqual(['.env']);
    expect(git(dir, 'diff', '--cached', '--name-only')).toBe('new.txt');
    expect(read(dir, '.env')).toBe('secret\n');
  });
});

describe('a copy with unsaved work', () => {
  it('is never removed by itself; said why, and removed when you say so', async () => {
    const { repo, first } = scratchRepo();
    const { dir } = copyOf(repo, 'one', first);
    expect(await unsavedWork(deps(), dir)).toBeUndefined();
    put(dir, 'new.txt', 'new\n');
    const cursors = new Map<string, string>();
    const removed: string[] = [];
    const worktrees = {
      home: tempDir(),
      git: deps(),
      ledger: {
        cursor: (name: string) => Promise.resolve(cursors.get(name)),
        setCursor: (name: string, value: string) => Promise.resolve(void cursors.set(name, value)),
        worktreeRemoved: () => Promise.resolve(void removed.push('row')),
        projects: () => Promise.resolve([]),
        project: () => Promise.resolve(undefined),
      },
    } as unknown as WorktreeDeps;
    // `worktreeDir` takes an absolute path as it is.
    const row = { path: dir, project: 'shop', branch: 'one', task: null } as WorktreeRow;
    const kept = await removeWorktree(worktrees, row, { why: 'the task ended' });
    expect(kept).toMatchObject({ removed: false, kept: true, tries: 0 });
    expect(kept.why).toBe('it has unsaved changes in new.txt');
    expect([...cursors.values()]).toEqual([kept.why]);
    expect(existsSync(path.join(dir, 'new.txt'))).toBe(true);
    expect(removed).toEqual([]);
  });

  it('is one with a repository of its own inside, or commits no branch holds', async () => {
    const { repo, first } = scratchRepo();
    const { dir } = copyOf(repo, 'one', first);
    git(dir, 'checkout', '--quiet', '--detach');
    git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'loose');
    expect(await unsavedWork(deps(), dir)).toBe('it has commits no branch holds');
    git(dir, 'checkout', '--quiet', 'one');
    innerRepo(dir, 'tool', { 'main.js': 'x\n' });
    await addAll(deps(), dir, first);
    git(dir, 'commit', '--quiet', '-m', 'work');
    expect(await unsavedWork(deps(), dir)).toBe(
      'tool/ has a git repository of its own, with its history',
    );
  });
});
