// A recipe's copied local file (FR-07.09) goes only to the file the recipe names: where the project has
// a link on the way, nothing is copied, and the run is told why.
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { depsDir, prepareDeps, settleDeps } from '../src/worktrees/deps.js';
import { tempDir } from './helpers.js';

/** Copies `.env` in to `to`; what the run is told. */
function copyTo(worktree: string, to: string): string[] {
  const repo = tempDir();
  writeFileSync(path.join(repo, '.env'), 'KEY=value\n');
  return prepareDeps({
    home: tempDir(),
    project: 'shop',
    repo,
    worktree,
    recipe: { copy: [{ credential: 'dotenv', to }] },
    table: new Map(),
    given: [{ name: 'dotenv', source: '.env' }],
    sources: new Map([['dotenv', '.env']]),
  }).lines;
}

describe('a copied local file and a link in the project (FR-07.09)', () => {
  // Windows gives an ordinary user no right to link a file.
  it.skipIf(process.platform === 'win32')('is not written through a link of its own name', () => {
    const worktree = tempDir();
    symlinkSync('notes.txt', path.join(worktree, '.env'));
    expect(copyTo(worktree, '.env').join('\n')).toContain(".env isn't copied: .env is a link");
    expect(existsSync(path.join(worktree, 'notes.txt'))).toBe(false);
  });

  it('is not written through a linked folder, and is where there is none', () => {
    const worktree = tempDir();
    mkdirSync(path.join(worktree, 'real'));
    symlinkSync(path.join(worktree, 'real'), path.join(worktree, 'config'), 'junction');
    expect(copyTo(worktree, 'config/.env').join('\n')).toContain('config is a link');
    expect(existsSync(path.join(worktree, 'real', '.env'))).toBe(false);
    expect(copyTo(worktree, 'real/.env').join('\n')).toContain('real/.env is a copy');
    expect(existsSync(path.join(worktree, 'real', '.env'))).toBe(true);
  });

  it('is never shared with the folder of packages it is copied into', () => {
    const [home, worktree, repo] = [tempDir(), tempDir(), tempDir()];
    writeFileSync(path.join(repo, '.env'), 'KEY=value\n');
    writeFileSync(path.join(worktree, 'Gemfile.lock'), 'rake 13\n');
    const prepared = prepareDeps({
      home,
      project: 'shop',
      repo,
      worktree,
      recipe: {
        deps: [{ tool: 'bundler', folder: 'vendor', lockfile: 'Gemfile.lock' }],
        copy: [{ credential: 'dotenv', to: 'vendor/.env' }],
      },
      table: new Map(),
      given: [{ name: 'dotenv', source: '.env' }],
      sources: new Map([['dotenv', '.env']]),
    });
    expect(prepared.lines.join('\n')).toContain(
      "vendor isn't shared: vendor/.env is copied into it",
    );
    expect(existsSync(path.join(worktree, 'vendor', '.env'))).toBe(true);
    expect(settleDeps(prepared, true)).toEqual([]);
    expect(lstatSync(path.join(worktree, 'vendor')).isSymbolicLink()).toBe(false);
    expect(existsSync(depsDir(home, 'shop'))).toBe(false);
  });
});
