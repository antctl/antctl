// Read-only Codex runs on Windows: the sandbox can't start the Microsoft Store's PowerShell, so the
// Store's folders that hold `pwsh.exe` are left out of the run's PATH.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunSpec } from '../src/adapters/contract.js';
import { resumeCommand, startCommand } from '../src/parts/adapters/codex/index.js';
import { buildRunEnvironment } from '../src/runs/env.js';
import { tempDir } from './helpers.js';

const RUN: RunSpec = {
  run: 'r1',
  task: 't1',
  kind: 'task',
  lane: 'codex/luna',
  model: 'luna',
  dir: '/fleet/runs/t1',
  cwd: '/work',
  context: '/fleet/runs/t1/context.md',
  contextText: 'context',
  prompt: 'do it',
  uuid: '00000000-0000-4000-8000-000000000000',
  turn: 1,
  platform: 'win32',
};

const turns = (run: RunSpec) => [startCommand(run), resumeCommand(run, 's1', 'go on')];

describe('which Codex turns leave the Store’s PowerShell out', () => {
  it('read-only levels on Windows do, on a start and on a resume', () => {
    for (const tools of ['read', 'none'] as const) {
      for (const turn of turns({ ...RUN, tools })) expect(turn.notFromStore).toEqual(['pwsh']);
    }
  });

  it('a level that writes, `full` and no level don’t', () => {
    for (const tools of ['edit', 'shell', 'full'] as const) {
      for (const turn of turns({ ...RUN, tools })) expect(turn.notFromStore).toBeUndefined();
    }
    for (const turn of turns(RUN)) expect(turn.notFromStore).toBeUndefined();
  });

  it('no level does on Linux or macOS', () => {
    for (const platform of ['linux', 'darwin']) {
      for (const tools of ['read', 'none', 'edit', 'shell', 'full'] as const) {
        for (const turn of turns({ ...RUN, platform, tools })) {
          expect(turn.notFromStore).toBeUndefined();
        }
      }
    }
  });
});

/** A new folder called `name`, with `pwsh.exe` in it when asked. */
function dirNamed(name: string, pwsh: boolean): string {
  const dir = path.join(tempDir(), name);
  mkdirSync(dir);
  if (pwsh) writeFileSync(path.join(dir, 'pwsh.exe'), '');
  return dir;
}

/** The PATH of a run whose own PATH is `entries`, without the run's `bin`, which must be first. */
function pathOfRun(
  entries: string[],
  platform: NodeJS.Platform,
  notFromStore?: readonly string[],
): string[] {
  const bin = path.join(tempDir(), 'bin');
  const env = buildRunEnvironment({
    base: ['PATH'],
    env: { PATH: entries.join(path.delimiter) },
    token: 'token',
    home: '/fleet',
    pipe: 'pipe-name',
    bin,
    platform,
    notFromStore,
  });
  const [first, ...rest] = env.PATH!.split(path.delimiter);
  expect(first).toBe(bin);
  return rest;
}

describe('the PATH of a run that can’t use Store programs', () => {
  it('loses the Store folders that hold pwsh.exe and keeps the rest in order', () => {
    const store = dirNamed('WindowsApps', true);
    const otherCase = dirNamed('windowsAPPS', true);
    const quoted = `"${dirNamed('WindowsApps', true)}"`;
    const withoutPwsh = dirNamed('WindowsApps', false);
    const otherName = dirNamed('PowerShell', true);
    const plain = tempDir();
    const entries = [plain, store, withoutPwsh, otherCase, otherName, quoted];
    expect(pathOfRun(entries, 'win32', ['pwsh'])).toEqual([plain, withoutPwsh, otherName]);
  });

  it('keeps everything without the value, and on another platform', () => {
    const entries = [dirNamed('WindowsApps', true), tempDir()];
    expect(pathOfRun(entries, 'win32')).toEqual(entries);
    expect(pathOfRun(entries, 'linux', ['pwsh'])).toEqual(entries);
    expect(pathOfRun(entries, 'darwin', ['pwsh'])).toEqual(entries);
  });
});
