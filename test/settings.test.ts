// The settings file is read (FR-15.04, ADR-0004, ADR-0005): the values P01 kept as constants come
// from it, a missing key acts like the shipped default, and a broken file falls back to the
// defaults with the reason.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { setUpFolder } from '../src/home/setup.js';
import { NEST_ENV, SETTINGS_FILE, NO_DISK_WAIT_ENV } from '../src/name.js';
import { DEFAULT_SETTINGS, loadSettings } from '../src/settings/settings.js';
import { synchronousMode } from '../src/ledger/db.js';
import { readSpan } from '../src/units.js';
import { tempDir } from './helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

async function folder() {
  const home = path.join(tempDir(), 'fleet');
  await setUpFolder(home, resolveCaller({}));
  return home;
}

function edit(home: string, from: string, to: string): void {
  const file = path.join(home, SETTINGS_FILE);
  const text = readFileSync(file, 'utf8');
  expect(text).toContain(from);
  writeFileSync(file, text.replace(from, to));
}

describe('one reader of lengths of time', () => {
  it('takes ms, s, m, h, d and w, and a bare number as seconds', () => {
    expect(['500ms', '30s', '20m', '2h', '1.5d', '1w', '45', ' 2H '].map(readSpan)).toEqual([
      500, 30_000, 1_200_000, 7_200_000, 129_600_000, 604_800_000, 45_000, 7_200_000,
    ]);
    for (const bad of ['', 'm', '-1m', '1y', '1h 5m', 'soon']) {
      expect(readSpan(bad), bad).toBeUndefined();
    }
  });
});

describe('the tests’ switch for not waiting for the disk', () => {
  it('works only with the nest and the ledger both in the system’s temp folder', () => {
    const nest = tempDir();
    const file = path.join(nest, 'colony', 'ledger.db');
    const env = { [NO_DISK_WAIT_ENV]: '1', [NEST_ENV]: nest };
    expect(synchronousMode(file, env)).toBe('OFF');
    const kept = path.resolve('/', 'somewhere', 'nest');
    expect(synchronousMode(file, { ...env, [NEST_ENV]: kept })).toBe('FULL');
    expect(synchronousMode(path.join(kept, 'ledger.db'), env)).toBe('FULL');
    expect(synchronousMode(file, { [NEST_ENV]: nest })).toBe('FULL');
    expect(synchronousMode(file, { [NO_DISK_WAIT_ENV]: '1' })).toBe('FULL');
  });
});

describe('reading the settings file', () => {
  it('gives the defaults for the file as init wrote it, and for no file', async () => {
    const home = await folder();
    expect((await loadSettings(home)).settings).toEqual(DEFAULT_SETTINGS);
    expect((await loadSettings(tempDir())).settings).toEqual(DEFAULT_SETTINGS);
  });

  it('reads changed values in the code units', async () => {
    const home = await folder();
    edit(home, 'busy_timeout_seconds = 15', 'busy_timeout_seconds = 2.5');
    edit(home, 'snapshots = 14', 'snapshots = 3');
    edit(home, 'call_timeout_seconds = 10', 'call_timeout_seconds = 4');
    const { settings, error } = await loadSettings(home);
    expect(error).toBeUndefined();
    expect(settings.ledger).toMatchObject({ busyTimeoutMs: 2500, snapshots: 3 });
    expect(settings.modifications.callTimeoutMs).toBe(4000);
  });

  it("reads the terminals' scrollback, 5,000 lines unless set (P12 phase 1, ADR-0032)", async () => {
    const home = await folder();
    expect((await loadSettings(home)).settings.ui.scrollback).toBe(5_000);
    edit(home, 'scrollback = 5000', 'scrollback = 200');
    expect((await loadSettings(home)).settings.ui.scrollback).toBe(200);
    edit(home, 'scrollback = 200', 'scrollback = -1');
    expect((await loadSettings(home)).error?.message).toMatch(/key ui.scrollback: /);
  });

  it('adds `extra_environment` to the variables every agent gets', async () => {
    const home = await folder();
    edit(home, '# extra_environment = ["NOTES_HOME"]', 'extra_environment = ["NOTES_HOME"]');
    const { settings, error } = await loadSettings(home);
    expect(error).toBeUndefined();
    expect(settings.runs.baseEnvironment).toEqual([
      ...DEFAULT_SETTINGS.runs.baseEnvironment,
      'NOTES_HOME',
    ]);
  });

  it('falls back to the defaults with the file, line and key of a problem', async () => {
    const home = await folder();
    edit(home, 'snapshots = 14', 'snapshots = "many"');
    const { settings, error } = await loadSettings(home);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(error?.message).toMatch(/line \d+, key ledger\.snapshots: /);
  });

  it('keeps as many snapshots as the file says when a command takes one', async () => {
    const home = await folder();
    edit(home, 'snapshots = 14', 'snapshots = 1');
    const backups = path.join(home, 'ledger', 'backups');
    writeFileSync(path.join(backups, '2020-01-01.db'), '');
    writeFileSync(path.join(backups, '2020-01-02.db'), '');
    let stdout = '';
    const code = await main(['ledger', 'snapshot', '--colony', home], {
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: home,
      homedir: tempDir(),
    });
    expect(code).toBe(0);
    expect(stdout).toMatch(/removed older snapshots: .*2020-01-01\.db, 2020-01-02\.db/);
  });

  it('warns on stderr when a command reads a broken file', async () => {
    const home = await folder();
    edit(home, 'snapshots = 14', 'snapshots = 0');
    let stderr = '';
    await main(['ledger', 'snapshot', '--colony', home], {
      stdout: () => undefined,
      stderr: (text) => void (stderr += text),
      env: {},
      cwd: home,
      homedir: tempDir(),
    });
    expect(stderr).toMatch(
      /^warning: using the default settings: .*key ledger\.snapshots: must be 1 or more/,
    );
  });
});
