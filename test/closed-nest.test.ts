// The nest is closed to other users of the computer (ADR-0004, ADR-0006): one made now is made so,
// and one that stood open is closed once, with a line that says so. Windows has no such rights.
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeNest } from '../src/home/private.js';
import { NEST_ENV, NEST_FOLDER } from '../src/name.js';
import { tempDir } from './helpers.js';

const rights = (dir: string): number => statSync(dir).mode & 0o777;

describe.skipIf(process.platform === 'win32')('the nest and other users', () => {
  it('is made for you alone', () => {
    const homedir = tempDir();
    expect(closeNest({ env: {}, homedir, cwd: homedir })).toBeUndefined();
    expect(rights(path.join(homedir, NEST_FOLDER))).toBe(0o700);
  });

  it('that stood open is closed once, and stays open when you open it again', () => {
    const homedir = tempDir();
    const nest = path.join(homedir, NEST_FOLDER);
    mkdirSync(nest);
    chmodSync(nest, 0o755);
    expect(closeNest({ env: {}, homedir, cwd: homedir })).toContain('closed to them now');
    expect(rights(nest)).toBe(0o700);
    chmodSync(nest, 0o755);
    expect(closeNest({ env: {}, homedir, cwd: homedir })).toBeUndefined();
    expect(rights(nest)).toBe(0o755);
  });

  it('that you placed yourself is left as it is', () => {
    const homedir = tempDir();
    const placed = path.join(tempDir(), 'shared');
    mkdirSync(placed);
    chmodSync(placed, 0o755);
    expect(closeNest({ env: { [NEST_ENV]: placed }, homedir, cwd: homedir })).toBeUndefined();
    expect(rights(placed)).toBe(0o755);
    expect(existsSync(path.join(homedir, NEST_FOLDER))).toBe(false);
  });
});
