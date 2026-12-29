// P75: a small text file is opened once and its text kept while the file is unchanged. Every way a
// file can change must be seen, also one that leaves its size and its time as they were.
import * as fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTextFile, readTextFileNow } from '../src/files/text.js';
import { writeTextFile } from '../src/files/write.js';
import { loadSettings } from '../src/settings/settings.js';
import { tempDir } from './helpers.js';

const opened = vi.hoisted(() => ({
  files: [] as string[],
  /** Called right before a file is opened, as another program may act between a look and a read. */
  meanwhile: undefined as (() => void) | undefined,
  /** As on a disk that has no time of change: Windows gives the year 1601. */
  noChangeTime: false,
}));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const openSync = ((file: string, flags: number) => {
    opened.files.push(String(file));
    const act = opened.meanwhile;
    opened.meanwhile = undefined;
    act?.();
    return real.openSync(file, flags);
  }) as typeof real.openSync;
  const faked =
    (look: (...args: never[]) => unknown) =>
    (...args: never[]): unknown => {
      const stats = look(...args);
      if (!opened.noChangeTime) return stats;
      return Object.assign(stats as object, { dev: 77n, ctimeNs: -11_644_473_600_000_000_000n });
    };
  const over = { openSync, statSync: faked(real.statSync), fstatSync: faked(real.fstatSync) };
  return { ...real, ...over, default: { ...real, ...over } };
});

/** How often `file` was opened since the test began. */
const opens = (file: string): number => opened.files.filter((one) => one === file).length;

let file = '';
beforeEach(async () => {
  file = path.join(await tempDir(), 'one.toml');
  opened.files = [];
  opened.meanwhile = undefined;
  opened.noChangeTime = false;
  // A file whose time was set shows that this disk has a time of change of its own.
  const other = path.join(path.dirname(file), 'other.toml');
  fs.writeFileSync(other, 'b = 1\n');
  fs.utimesSync(other, 1_700_000_000, 1_700_000_000);
  readTextFileNow(other);
});
afterEach(() => vi.restoreAllMocks());

/** As if the file had been written a minute ago: what was just written isn't kept. */
function aMinuteLater(): void {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now + 60_000);
}

describe('the texts kept', () => {
  it('open an unchanged file once, for both ways of reading', async () => {
    fs.writeFileSync(file, 'a = 1\r\n');
    aMinuteLater();
    expect(await readTextFile(file)).toBe('a = 1\n');
    expect(await readTextFile(file)).toBe('a = 1\n');
    expect(readTextFileNow(file)).toBe('a = 1\n');
    expect(opens(file)).toBe(1);
  });

  it('see a change that leaves the size and the time of the file as they were', async () => {
    fs.writeFileSync(file, 'a = 1\n');
    const { atime, mtime } = fs.statSync(file);
    aMinuteLater();
    expect(await readTextFile(file)).toBe('a = 1\n');
    await new Promise((resolve) => setTimeout(resolve, 30));
    fs.writeFileSync(file, 'a = 2\n');
    fs.utimesSync(file, atime, mtime);
    expect(await readTextFile(file)).toBe('a = 2\n');
  });

  it('see another file put in its place', async () => {
    fs.writeFileSync(file, 'a = 1\n');
    const other = `${file}.new`;
    fs.writeFileSync(other, 'a = 3\n');
    aMinuteLater();
    expect(await readTextFile(file)).toBe('a = 1\n');
    fs.renameSync(other, file);
    expect(await readTextFile(file)).toBe('a = 3\n');
  });

  it("don't remember a file under the looks of another it was swapped with", async () => {
    // Two folders with a file each, and a link to one of them: turning the link changes no file.
    const dir = path.dirname(file);
    const link = path.join(dir, 'link');
    for (const [name, text] of [
      ['one', 'a = 1\n'],
      ['two', 'a = 2\n'],
    ] as const) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'x.toml'), text);
    }
    const turnTo = (name: string): void => {
      fs.rmSync(link, { force: true, recursive: false });
      fs.symlinkSync(path.join(dir, name), link, 'junction');
    };
    turnTo('one');
    aMinuteLater();
    // Between the look and the read, the link turns to the other folder.
    opened.meanwhile = () => turnTo('two');
    expect(await readTextFile(path.join(link, 'x.toml'))).toBe('a = 2\n');
    turnTo('one');
    expect(await readTextFile(path.join(link, 'x.toml'))).toBe('a = 1\n');
  });

  it('see what antctl itself writes, at once and each time', async () => {
    aMinuteLater();
    for (const text of ['a = 1\n', 'a = 2\n', 'a = 3\n', 'a = 4\n']) {
      await writeTextFile(file, text);
      expect(await readTextFile(file)).toBe(text);
      expect(readTextFileNow(file)).toBe(text);
    }
  });

  it('never give an old setting, also when the new one is as long and as old', async () => {
    const home = path.dirname(file);
    const settings = path.join(home, 'antctl.toml');
    const idle = async (): Promise<number> =>
      (await loadSettings(home)).settings.daemon.idleStopMinutes;
    fs.writeFileSync(settings, 'daemon_idle_stop = 41\n');
    const { atime, mtime } = fs.statSync(settings);
    aMinuteLater();
    expect(await idle()).toBe(41);
    expect(await idle()).toBe(41);
    expect(opens(settings)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    fs.writeFileSync(settings, 'daemon_idle_stop = 42\n');
    fs.utimesSync(settings, atime, mtime);
    expect(await idle()).toBe(42);
    await writeTextFile(settings, 'daemon_idle_stop = 43\n');
    expect(await idle()).toBe(43);
    fs.rmSync(settings);
    expect(await idle()).not.toBe(43);
  });

  it("don't hold a file that was only just written", async () => {
    fs.writeFileSync(file, 'a = 1\n');
    await readTextFile(file);
    await readTextFile(file);
    expect(opens(file)).toBe(2);
  });

  it('say a removed file is missing, and a broken one is broken each time', async () => {
    fs.writeFileSync(file, 'a = 1\n');
    aMinuteLater();
    await readTextFile(file);
    fs.rmSync(file);
    await expect(readTextFile(file)).rejects.toThrow('the file is missing');
    fs.writeFileSync(file, Buffer.from([0x61, 0x00, 0x62]));
    await expect(readTextFile(file)).rejects.toThrow('NUL bytes');
    await expect(readTextFile(file)).rejects.toThrow('NUL bytes');
  });

  it("don't hold a file on a disk that can't tell a change", async () => {
    fs.writeFileSync(file, 'a = 1\n');
    aMinuteLater();
    opened.noChangeTime = true;
    await readTextFile(file);
    await readTextFile(file);
    expect(opens(file)).toBe(2);
  });

  it("don't hold a large file", async () => {
    fs.writeFileSync(file, 'x'.repeat(40_000));
    aMinuteLater();
    await readTextFile(file);
    expect((await readTextFile(file)).length).toBe(40_000);
    expect(opens(file)).toBe(2);
  });
});
