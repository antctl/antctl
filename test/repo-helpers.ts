// Scratch git repositories for the worktree tests (P08 phases 5 and 6): each one the test makes in a
// temporary folder, with a bare repository as its `origin`. No test touches another repository.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

/** `git <args>` in `cwd` for a test's own set-up, as a fixed author; its trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * A scratch repository on `main` with one commit holding a README and `files`, pushed to its
 * `origin`, a bare repository beside it.
 */
export function scratchRepo(files: Record<string, string> = {}): {
  repo: string;
  origin: string;
  first: string;
} {
  const root = tempDir();
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'shop');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, repo);
  git(repo, 'checkout', '--quiet', '-B', 'main');
  writeFileSync(path.join(repo, 'README.md'), 'shop\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(repo, name), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'first');
  git(repo, 'push', '--quiet', '-u', 'origin', 'main');
  return { repo, origin, first: git(repo, 'rev-parse', 'HEAD') };
}
