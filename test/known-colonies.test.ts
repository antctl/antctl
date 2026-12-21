// P12 phase 3, P13 phase 3: the nest and the colonies you've opened (FR-15.21, FR-15.23, FR-17.12;
// ADR-0004, ADR-0033 point 7). The nest is `~/.antctl` (or where the nest variable says; every
// test points it at a temp folder, test/isolate-nest.ts); a colony is a name in the nest or a path.
// The list is `colonies.toml` in the nest; a missing or broken file is an empty list and the next
// write rewrites it; the last opened comes first; `init` adds its colony; `status --json` lists
// them with this one marked, and a deleted colony stays listed as missing.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
type StatusData = { colonies: unknown[]; spaces?: unknown[] };
import { EXIT } from '../src/errors.js';
import { colonyDir, colonyName, isColonyName, nestDir, resolveHome } from '../src/home/home.js';
import { colonyKey, coloniesFile, noteColonyOpened, readKnownColonies } from '../src/home/known.js';
import {
  COLONIES_FILE,
  COLONIES_FOLDER,
  COLONY_ENV,
  DEFAULT_COLONY,
  NEST_ENV,
  NEST_FOLDER,
} from '../src/name.js';
import { noStore } from './fake-store.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const at = (iso: string): Date => new Date(iso);

describe('the nest and colonies (ADR-0004)', () => {
  const home = path.resolve('/users/me');
  const cwd = path.resolve('/work');

  it('is ~/.antctl, or where the nest variable points, and holds the list', () => {
    expect(nestDir({}, home, cwd)).toBe(path.join(home, NEST_FOLDER));
    const given = tempDir();
    expect(nestDir({ [NEST_ENV]: given }, home, cwd)).toBe(given);
    expect(nestDir({ [NEST_ENV]: '~/elsewhere' }, home, cwd)).toBe(path.join(home, 'elsewhere'));
    expect(coloniesFile({ [NEST_ENV]: given }, home)).toBe(path.join(given, COLONIES_FILE));
  });

  it('never touches your real nest in a test: the variable points at a temp folder', () => {
    const used = nestDir(process.env, homedir());
    expect(used.startsWith(path.resolve(tmpdir()))).toBe(true);
    expect(used).not.toBe(nestDir({ ...process.env, [NEST_ENV]: '' }, homedir()));
  });

  it('takes a bare name as a colony in the nest and anything else as a path', () => {
    for (const name of ['main', 'shop', 'client-a', 'v2.1']) expect(isColonyName(name)).toBe(true);
    for (const text of [
      '',
      './shop',
      '../shop',
      '.hidden',
      '~',
      '~/x',
      'a/b',
      'a\\b',
      '/abs',
      'C:\\x',
    ]) {
      expect(isColonyName(text), text).toBe(false);
    }
    const io = { env: {}, cwd, homedir: home };
    const nest = path.join(home, NEST_FOLDER);
    expect(colonyDir('shop', io)).toBe(path.join(nest, COLONIES_FOLDER, 'shop'));
    expect(colonyDir('./shop', io)).toBe(path.join(cwd, 'shop'));
    expect(colonyDir('~/fleets/a', io)).toBe(path.join(home, 'fleets', 'a'));
    expect(colonyName(path.join(nest, COLONIES_FOLDER, 'shop'), nest)).toBe('shop');
    expect(colonyName(path.join(cwd, 'shop'), nest)).toBeUndefined();
  });

  it('uses --colony, then the colony variable, then the main colony', () => {
    const nest = path.join(home, NEST_FOLDER);
    const base = { cwd, homedir: home };
    expect(resolveHome({ ...base, env: {} })).toEqual({
      dir: path.join(nest, COLONIES_FOLDER, DEFAULT_COLONY),
      source: 'default',
    });
    expect(resolveHome({ ...base, env: { [COLONY_ENV]: 'shop' } })).toEqual({
      dir: path.join(nest, COLONIES_FOLDER, 'shop'),
      source: 'env',
      given: 'shop',
    });
    expect(resolveHome({ ...base, flag: './here', env: { [COLONY_ENV]: 'shop' } })).toEqual({
      dir: path.join(cwd, 'here'),
      source: 'flag',
      given: './here',
    });
  });
});

describe('the list (FR-15.21)', () => {
  it('reads a missing file as an empty list, and the first opened colony writes it', async () => {
    const file = path.join(tempDir(), 'nest', COLONIES_FILE);
    expect(await readKnownColonies(file)).toEqual({ colonies: [] });
    const home = tempDir();
    await noteColonyOpened(file, home, at('2030-01-01T00:00:00.000Z'));
    expect(readFileSync(file, 'utf8')).toContain('[[colony]]');
    expect(await readKnownColonies(file)).toEqual({
      colonies: [{ path: colonyKey(home), lastOpened: '2030-01-01T00:00:00.000Z' }],
    });
  });

  it('reads a broken file as an empty list, and the next write rewrites it whole', async () => {
    const dir = tempDir();
    const file = path.join(dir, COLONIES_FILE);
    writeFileSync(file, '[[colony]\npath = "unclosed');
    const broken = await readKnownColonies(file);
    expect(broken.colonies).toEqual([]);
    expect(broken.broken).toBeTruthy();
    writeFileSync(file, 'colony = "not a list"\n');
    expect((await readKnownColonies(file)).colonies).toEqual([]);
    const home = tempDir();
    await noteColonyOpened(file, home);
    expect((await readKnownColonies(file)).colonies.map((one) => one.path)).toEqual([
      colonyKey(home),
    ]);
    // Written atomically: no temp file is left beside it.
    expect(readdirSync(dir)).toEqual([COLONIES_FILE]);
  });

  it('keeps the last opened first, one entry per colony however it was typed', async () => {
    const file = path.join(tempDir(), COLONIES_FILE);
    const [a, b, c] = [tempDir(), tempDir(), tempDir()];
    await noteColonyOpened(file, a, at('2030-01-01T01:00:00.000Z'));
    await noteColonyOpened(file, b, at('2030-01-01T02:00:00.000Z'));
    await noteColonyOpened(file, c, at('2030-01-01T03:00:00.000Z'));
    const paths = async () => (await readKnownColonies(file)).colonies.map((one) => one.path);
    expect(await paths()).toEqual([c, b, a].map(colonyKey));
    // Opened again (typed with a trailing separator, and upper-cased on Windows): moved to the top.
    const typed =
      process.platform === 'win32' ? `${a.toUpperCase()}${path.sep}` : `${a}${path.sep}`;
    await noteColonyOpened(file, typed, at('2030-01-01T04:00:00.000Z'));
    expect(await paths()).toEqual([a, c, b].map(colonyKey));
    // A list written by hand in another order is read newest first.
    writeFileSync(
      file,
      [
        '[[colony]]',
        `path = ${JSON.stringify(b)}`,
        'last_opened = "2030-01-01T01:00:00.000Z"',
        '[[colony]]',
        `path = ${JSON.stringify(c)}`,
        'last_opened = 2030-01-02T00:00:00Z',
        '',
      ].join('\n'),
    );
    expect(await paths()).toEqual([c, b]);
  });
});

describe('init and status (FR-15.21, FR-17.12)', () => {
  it('init adds its colony; status --json lists them with this one marked, and a deleted one stays listed as missing', async () => {
    const nest = tempDir();
    const env = { [NEST_ENV]: nest };
    const base = tempDir();
    const run = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await main(argv, {
        stdout: (text) => void (stdout += text),
        stderr: (text) => void (stderr += text),
        env,
        cwd: base,
        homedir: tempDir(),
        credentialStore: noStore,
      });
      return { code, stdout, stderr };
    };
    const one = path.join(base, 'one');
    const two = path.join(base, 'two');
    expect((await run(['init', '--colony', one, '--no-check'])).code).toBe(EXIT.ok);
    expect((await run(['init', '--colony', two, '--no-check'])).code).toBe(EXIT.ok);
    const file = path.join(nest, COLONIES_FILE);
    expect((await readKnownColonies(file)).colonies.map((entry) => entry.path)).toEqual([
      colonyKey(two),
      colonyKey(one),
    ]);

    const listed = async () => {
      const result = await run(['status', '--full', '--json', '--colony', one]);
      expect(result.code, result.stderr).toBe(EXIT.ok);
      return (JSON.parse(result.stdout) as StatusData).colonies;
    };
    expect(await listed()).toEqual([
      expect.objectContaining({ path: colonyKey(two), current: false, missing: false }),
      expect.objectContaining({ path: colonyKey(one), current: true, missing: false }),
    ]);

    // Deleting one colony leaves the list, and the other colony on it, in place.
    rmSync(two, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    expect(await listed()).toEqual([
      expect.objectContaining({ path: colonyKey(two), missing: true }),
      expect.objectContaining({ path: colonyKey(one), current: true, missing: false }),
    ]);
  });

  it('status lists no spaces for a colony no desk has run in, and with no list file, no colonies', async () => {
    const home = await folder();
    const result = await cli(home, ['status', '--full', '--json'], { [NEST_ENV]: tempDir() });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    const data = JSON.parse(result.stdout) as StatusData;
    expect(data.spaces).toEqual([]);
    expect(data.colonies).toEqual([]);
  });
});
