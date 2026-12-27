// Copies of the folder as it is now, and joining their work back into it (FR-18.59, FR-06.02, ADR-0035
// point 25): the git part, on scratch repositories. Who joins and when is in flow-script-runs.test.ts.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitOfNow, joinCopies, type CopyToJoin } from '../src/worktrees/copies.js';
import type { GitEnv } from '../src/worktrees/git.js';
import { envWith, tempDir, TIMEOUT_SCALE } from './helpers.js';
import { git, scratchRepo } from './repo-helpers.js';

const deps = (): GitEnv => ({ env: envWith({}) as Record<string, string>, noHooks: tempDir() });
const lines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');

/** A repository with `files`, and a way to make copies of its folder as it is. */
function shop(files: Record<string, string> = {}, crlf = 'false') {
  const { repo } = scratchRepo(files);
  git(repo, 'config', 'core.autocrlf', crlf);
  /** `git` with the line ends of this repository: the helper's own setting is `false`. */
  const own = (cwd: string, ...args: string[]): string =>
    git(cwd, '-c', `core.autocrlf=${crlf}`, ...args);
  const at = (name: string): string => path.join(repo, name);
  const read = (name: string): string => readFileSync(at(name), 'utf8');
  const write = (name: string, text: string | Buffer): void => writeFileSync(at(name), text);
  const copies = tempDir();
  const copy = (name: string, commit: string): string => {
    const dir = path.join(copies, name);
    own(repo, 'worktree', 'add', '--quiet', '-b', name, dir, commit);
    return dir;
  };
  /** The work in a copy, committed as an agent's run leaves it. */
  const work = (dir: string, base: string): CopyToJoin => {
    own(dir, 'add', '-A');
    own(dir, 'commit', '--quiet', '--allow-empty', '-m', 'work');
    return { id: path.basename(dir), dir, base, head: git(dir, 'rev-parse', 'HEAD') };
  };
  return { repo, at, read, write, copy, work };
}

/** An edit in a copy; the text it replaces must be there. */
function change(dir: string, name: string, from: string | RegExp, to: string): void {
  const text = readFileSync(path.join(dir, name), 'utf8');
  const next = text.replace(from, to);
  expect(next, `${name} holds no ${String(from)}`).not.toBe(text);
  writeFileSync(path.join(dir, name), next);
}

describe('a copy of the folder as it is now', () => {
  it('holds what is uncommitted and new, not what is ignored, and leaves the folder and its index alone', async () => {
    const { repo, write, copy } = shop({ 'a.txt': 'a\n', '.gitignore': 'skip/\n' });
    write('a.txt', 'a, not committed\n');
    write('new å.txt', 'new\n');
    write('staged.txt', 's\n');
    git(repo, 'add', 'staged.txt');
    mkdirSync(path.join(repo, 'skip'));
    write('skip/x', 'x');
    const [status, head] = [git(repo, 'status', '--porcelain'), git(repo, 'rev-parse', 'HEAD')];
    const now = await commitOfNow(deps(), repo);
    expect(git(repo, 'status', '--porcelain')).toBe(status);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    const dir = copy('c', now);
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('a, not committed\n');
    expect(existsSync(path.join(dir, 'new å.txt'))).toBe(true);
    expect(existsSync(path.join(dir, 'staged.txt'))).toBe(true);
    expect(existsSync(path.join(dir, 'skip'))).toBe(false);
  });
});

describe('joining copies into the folder', () => {
  it('puts together changes to one file, takes over deleted, new and binary files, and commits nothing', async () => {
    const { repo, at, read, write, copy, work } = shop({ 'a.txt': lines(20), 'gone.txt': 'x\n' });
    const now = await commitOfNow(deps(), repo);
    const [one, two] = [copy('one', now), copy('two', now)];
    change(one, 'a.txt', 'line 2\n', 'line two\n');
    rmSync(path.join(one, 'gone.txt'));
    change(two, 'a.txt', 'line 19\n', 'line nineteen\n');
    writeFileSync(path.join(two, 'bin.dat'), Buffer.from([9, 0, 255, 13, 10]));
    // You go on in the folder meanwhile.
    write('yours.txt', 'yours\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    const out = await joinCopies(deps(), repo, [work(one, now), work(two, now)]);
    expect(out.conflicts).toEqual([]);
    expect(out.joined.map((each) => each.id)).toEqual(['one', 'two']);
    expect([...out.files].sort()).toEqual(['a.txt', 'bin.dat', 'gone.txt']);
    expect(read('a.txt')).toContain('line two\n');
    expect(read('a.txt')).toContain('line nineteen\n');
    expect(existsSync(at('gone.txt'))).toBe(false);
    expect([...readFileSync(at('bin.dat'))]).toEqual([9, 0, 255, 13, 10]);
    expect(read('yours.txt')).toBe('yours\n');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('keeps the line ends of the folder', async () => {
    const { repo, read, copy, work } = shop({ 'a.txt': 'x\n' }, 'true');
    writeFileSync(path.join(repo, 'a.txt'), lines(5).replaceAll('\n', '\r\n'));
    const now = await commitOfNow(deps(), repo);
    const one = copy('one', now);
    change(one, 'a.txt', 'line 2\r\n', 'line two\r\n');
    await joinCopies(deps(), repo, [work(one, now)]);
    expect(read('a.txt')).toBe(lines(5).replace('line 2\n', 'line two\n').replaceAll('\n', '\r\n'));
  });

  it(
    'leaves a copy that conflicts out whole, marks it there, and joins it once it is solved',
    async () => {
      const { repo, at, read, copy, work } = shop({ 'a.txt': lines(5) });
      const now = await commitOfNow(deps(), repo);
      const [one, two] = [copy('one', now), copy('two', now)];
      change(one, 'a.txt', 'line 2\n', 'line two\n');
      change(two, 'a.txt', 'line 2\n', 'line zwei\n');
      writeFileSync(path.join(two, 'more.txt'), 'more\n');
      const out = await joinCopies(deps(), repo, [work(one, now), work(two, now)]);
      expect(out.joined.map((each) => each.id)).toEqual(['one']);
      expect(out.conflicts).toMatchObject([{ id: 'two', files: ['a.txt'] }]);
      expect(read('a.txt')).toContain('line two\n');
      expect(existsSync(at('more.txt'))).toBe(false);
      const marked = readFileSync(path.join(two, 'a.txt'), 'utf8');
      expect(marked).toMatch(/<<<<<<< the folder\nline two\n=======\nline zwei\n>>>>>>> this copy/);

      const { base } = out.conflicts[0]!;
      // With the marks still in it, it stays out.
      const still = await joinCopies(deps(), repo, [{ ...work(two, base!), marked: ['a.txt'] }]);
      expect(still.joined).toEqual([]);
      expect(still.conflicts).toMatchObject([{ id: 'two', files: ['a.txt'] }]);
      expect(read('a.txt')).not.toContain('<<<<');

      change(two, 'a.txt', /<<<<<<<[\s\S]*?>>>>>>> this copy/, 'line two, zwei');
      const solved = await joinCopies(deps(), repo, [{ ...work(two, base!), marked: ['a.txt'] }]);
      expect(solved.conflicts).toEqual([]);
      expect(read('a.txt')).toContain('line two, zwei\n');
      expect(existsSync(at('more.txt'))).toBe(true);
    },
    60_000 * TIMEOUT_SCALE,
  );

  it('is a conflict when one deletes what another changed', async () => {
    const { repo, copy, work } = shop({ 'a.txt': 'a\n' });
    const now = await commitOfNow(deps(), repo);
    const [one, two] = [copy('one', now), copy('two', now)];
    rmSync(path.join(one, 'a.txt'));
    writeFileSync(path.join(two, 'a.txt'), 'changed\n');
    const out = await joinCopies(deps(), repo, [work(one, now), work(two, now)]);
    expect(out.conflicts).toMatchObject([{ id: 'two', files: ['a.txt'] }]);
  });

  it('takes a file that becomes a folder, a folder that becomes a file, and a new case of a name', async () => {
    const { repo, at, read, copy, work } = shop({ 'Foo.txt': 'foo\n', a: 'a\n' });
    mkdirSync(at('d'));
    writeFileSync(at('d/x'), 'x\n');
    const now = await commitOfNow(deps(), repo);
    const one = copy('one', now);
    git(one, 'mv', 'Foo.txt', 'tmp');
    git(one, 'mv', 'tmp', 'foo.txt');
    rmSync(path.join(one, 'a'));
    mkdirSync(path.join(one, 'a'));
    writeFileSync(path.join(one, 'a/b'), 'b\n');
    rmSync(path.join(one, 'd'), { recursive: true });
    writeFileSync(path.join(one, 'd'), 'a file now\n');
    const out = await joinCopies(deps(), repo, [work(one, now)]);
    expect(out.conflicts).toEqual([]);
    expect([read('foo.txt'), read('a/b'), read('d')]).toEqual(['foo\n', 'b\n', 'a file now\n']);
  });

  it('never writes over a file git ignores: yours stays, the rest goes in, and it is named', async () => {
    const { repo, read, write, copy, work } = shop({ '.gitignore': '.env\n' });
    write('.env', 'yours');
    const now = await commitOfNow(deps(), repo);
    const one = copy('one', now);
    writeFileSync(path.join(one, '.env'), 'other');
    writeFileSync(path.join(one, 'new.txt'), 'new\n');
    git(one, 'add', '-f', '.env');
    const out = await joinCopies(deps(), repo, [work(one, now)]);
    expect(out.conflicts).toEqual([]);
    expect(out.files).toEqual(['new.txt']);
    expect(out.kept).toEqual(['.env']);
    expect(read('.env')).toBe('yours');
  });
});
