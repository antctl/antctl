// Phase 3: antctl's files (FR-15.01, FR-15.04, FR-04.07, NFR-12, NFR-18; ADR-0004, ADR-0005).
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { APP_DIR } from '../src/app.js';
import { EXIT, RefusedError } from '../src/errors.js';
import { FileError } from '../src/files/file-error.js';
import { LastValid, tomlFile } from '../src/files/last-valid.js';
import {
  formatMarkdown,
  parseMarkdown,
  readMarkdownFile,
  writeMarkdownFile,
} from '../src/files/markdown.js';
import { decodeText, readTextFile } from '../src/files/text.js';
import { loadTomlFile, parseToml } from '../src/files/toml.js';
import { editTomlFile, setTomlValue } from '../src/files/toml-edit.js';
import { scanTomlLines } from '../src/files/toml-lines.js';
import { assertWritable, renameWithRetry, writeTextFile } from '../src/files/write.js';
import { tempDir } from './helpers.js';

const LaneSchema = v.object({
  name: v.string(),
  max_parallel: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), 1),
});
const SettingsSchema = v.object({
  quiet_minutes: v.number(),
  ledger: v.optional(v.object({ busy_timeout_ms: v.number() }), { busy_timeout_ms: 15000 }),
  lanes: v.optional(v.array(LaneSchema), []),
});

const GOOD = `# Global settings
quiet_minutes = 10   # minutes before a run counts as quiet

[ledger]
busy_timeout_ms = 15000

[[lanes]]
name = "fast"
max_parallel = 2

[[lanes]]
name = "deep"
`;

function write(dir: string, name: string, content: string | Uint8Array): string {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

/** Runs `fn` and returns the FileError it throws. */
async function fileError(fn: () => unknown): Promise<FileError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof FileError) return error;
    throw error;
  }
  throw new Error('expected a FileError');
}

describe('TOML files with a schema (ADR-0005)', () => {
  it('loads a good file', async () => {
    const file = write(tempDir(), 'antctl.toml', GOOD);
    expect(await loadTomlFile(file, SettingsSchema)).toEqual({
      quiet_minutes: 10,
      ledger: { busy_timeout_ms: 15000 },
      lanes: [
        { name: 'fast', max_parallel: 2 },
        { name: 'deep', max_parallel: 1 },
      ],
    });
  });

  it('reads TOML 1.0 dates and inline tables', () => {
    const data = parseToml('at = 1979-05-27T07:32:00Z\nday = 1979-05-27\np = { x = 1 }\n', 'f');
    expect((data.at as Date).toISOString()).toBe('1979-05-27T07:32:00.000Z');
    expect((data.day as Date).toISOString()).toBe('1979-05-27');
    expect(data.p).toEqual({ x: 1 });
  });

  it('names the file, line and key of a syntax error', async () => {
    const file = write(tempDir(), 'lanes.toml', 'a = 1\nb = = 2\n');
    const error = await fileError(() => loadTomlFile(file, v.any()));
    expect(error).toMatchObject({ file, line: 2, key: 'b' });
    expect(error.message).toBe(`${file}, line 2, key b: invalid value`);
  });

  it('names the line and key of a duplicate key', async () => {
    const error = await fileError(() => parseToml('a = 1\n[t]\nx = 1\nx = 2\n', 'f.toml'));
    expect(error).toMatchObject({ line: 4, key: 't.x' });
  });

  it('names the file, line and key of a schema error, inside an array of tables', async () => {
    const file = write(
      tempDir(),
      'antctl.toml',
      GOOD.replace('max_parallel = 2', 'max_parallel = "2"'),
    );
    const error = await fileError(() => loadTomlFile(file, SettingsSchema));
    expect(error).toMatchObject({ file, line: 9, key: 'lanes.0.max_parallel' });
    expect(error.message).toContain(`${file}, line 9, key lanes.0.max_parallel: Invalid type`);
  });

  it('points a missing key at its table, and counts the other problems', async () => {
    const broken = GOOD.replace('name = "deep"', 'max_parallel = 0').replace(
      'quiet_minutes = 10',
      '',
    );
    const file = write(tempDir(), 'antctl.toml', broken);
    const error = await fileError(() => loadTomlFile(file, SettingsSchema));
    // quiet_minutes is missing at the top level: no line to point at.
    expect(error).toMatchObject({ line: undefined, key: 'quiet_minutes' });
    expect(error.message).toMatch(/\(and 2 more\)$/);

    const lanes = write(
      tempDir(),
      'x.toml',
      'quiet_minutes = 1\n[[lanes]]\nname = "a"\n[[lanes]]\nmax_parallel = 3\n',
    );
    expect(await fileError(() => loadTomlFile(lanes, SettingsSchema))).toMatchObject({
      line: 4,
      key: 'lanes.1.name',
    });
  });

  it('finds lines past multi-line strings and arrays', () => {
    const text = [
      'notes = """', // 1
      'fake = 1', // 2
      '[not_a_table]', // 3
      '"""', // 4
      'list = [', // 5
      '  "a", # comment', // 6
      '  "b",', // 7
      ']', // 8
      'a.b."c d" = 1', // 9
      "[t.'q k']", // 10
      'x = { y = 1 }', // 11
    ].join('\n');
    const lines = scanTomlLines(text);
    expect(lines.lineOf(['fake'])).toBeUndefined();
    expect(lines.lineOf(['not_a_table'])).toBeUndefined();
    expect(lines.lineOf(['list'])).toBe(5);
    expect(lines.keyAtLine(7)).toBe('list');
    expect(lines.lineOf(['a', 'b', 'c d'])).toBe(9);
    expect(lines.lineOf(['t', 'q k', 'x', 'y'])).toBe(11);
  });
});

describe('encoding (ADR-0005)', () => {
  const PS_FIX = /UTF-8 without a BOM.*WriteAllText/;

  // What Windows PowerShell 5.1 writes is read as it is (R11): UTF-8's BOM skipped, UTF-16 with its BOM decoded.
  it('reads a UTF-8 file with a BOM, skipping the BOM', async () => {
    const file = write(
      tempDir(),
      'brief.toml',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a = 1\r\n')]),
    );
    expect(await loadTomlFile(file, v.any())).toEqual({ a: 1 });
  });

  it('reads UTF-16 with its BOM, and refuses UTF-16 without one', async () => {
    const dir = tempDir();
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a = 1\r\n', 'utf16le')]);
    const be = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from('a = 1\n', 'utf16le').swap16(),
    ]);
    for (const [name, bytes] of [
      ['le.toml', le],
      ['be.toml', be],
    ] as const) {
      expect(await readTextFile(write(dir, name, bytes))).toBe('a = 1\n');
    }
    const bare = write(dir, 'bare.toml', Buffer.from('a = 1\n', 'utf16le'));
    const error = await fileError(() => readTextFile(bare));
    expect(error.message).toContain(bare);
    expect(error.detail).toMatch(/UTF-16/);
    expect(error.fix).toMatch(PS_FIX);
  });

  it('refuses text that is not UTF-8', () => {
    expect(() => decodeText(Buffer.from([0x61, 0xe9, 0x0a]), 'latin1.toml')).toThrow(
      /isn't valid UTF-8/,
    );
  });

  it('reads CRLF input as LF, with the same lines and errors', async () => {
    const dir = tempDir();
    const good = write(dir, 'good.toml', GOOD.replaceAll('\n', '\r\n'));
    expect(await readTextFile(good)).toBe(GOOD);
    expect((await loadTomlFile(good, SettingsSchema)).lanes).toHaveLength(2);
    const bad = write(
      dir,
      'bad.toml',
      GOOD.replace('max_parallel = 2', 'max_parallel = "2"').replaceAll('\n', '\r\n'),
    );
    expect(await fileError(() => loadTomlFile(bad, SettingsSchema))).toMatchObject({ line: 9 });
  });

  it('reports a missing file by name', async () => {
    const file = path.join(tempDir(), 'nope.toml');
    expect((await fileError(() => readTextFile(file))).message).toBe(
      `${file}: the file is missing`,
    );
  });
});

describe('the last valid version stays in use (ADR-0005)', () => {
  it('returns the last valid value with the error, until the file is fixed', async () => {
    const file = write(tempDir(), 'antctl.toml', GOOD);
    const settings = tomlFile(file, SettingsSchema);
    expect((await settings.read()).value?.quiet_minutes).toBe(10);

    writeFileSync(file, GOOD.replace('quiet_minutes = 10', 'quiet_minutes = = 5'));
    const broken = await settings.read();
    expect(broken.value?.quiet_minutes).toBe(10);
    expect(broken.error).toBeInstanceOf(FileError);
    expect(broken.error?.message).toContain('line 2, key quiet_minutes');

    writeFileSync(file, GOOD.replace('quiet_minutes = 10', 'quiet_minutes = 5'));
    expect(await settings.read()).toEqual({
      value: expect.objectContaining({ quiet_minutes: 5 }),
      error: undefined,
    });
  });

  it('has no value when the file was never valid', async () => {
    const settings = tomlFile(path.join(tempDir(), 'missing.toml'), SettingsSchema);
    const result = await settings.read();
    expect(result.value).toBeUndefined();
    expect(result.error?.message).toContain('the file is missing');
  });

  it('lets unexpected errors through', async () => {
    const loader = new LastValid(() => Promise.reject(new TypeError('bug')));
    await expect(loader.read()).rejects.toThrow(TypeError);
  });
});

describe('editing keeps your comments (ADR-0005)', () => {
  it('changes a value in place, keeping every comment and line', () => {
    const edited = setTomlValue(GOOD, ['quiet_minutes'], 15);
    expect(edited).toBe(GOOD.replace('quiet_minutes = 10   #', 'quiet_minutes = 15   #'));
  });

  it('changes a key in an array of tables', () => {
    const edited = setTomlValue(GOOD, ['lanes', 1, 'name'], 'deeper "one"');
    expect(edited).toBe(GOOD.replace('name = "deep"', 'name = "deeper \\"one\\""'));
  });

  it('replaces a value that runs over several lines', () => {
    const text = '# strengths\nstrengths = [\n  "a", # first\n  "b",\n] # learned\nnext = 1\n';
    expect(setTomlValue(text, ['strengths'], ['x', 'y'])).toBe(
      '# strengths\nstrengths = ["x", "y"] # learned\nnext = 1\n',
    );
  });

  it('adds a missing key at the end of its table', () => {
    const edited = setTomlValue(GOOD, ['ledger', 'snapshots'], 14);
    expect(edited).toBe(
      GOOD.replace('busy_timeout_ms = 15000\n', 'busy_timeout_ms = 15000\nsnapshots = 14\n'),
    );
  });

  it('adds a key to a root table with no keys, above the first table', () => {
    expect(setTomlValue('# note\n[t]\nx = 1\n', ['top'], true)).toBe(
      '# note\ntop = true\n\n[t]\nx = 1\n',
    );
    expect(setTomlValue('# only a comment\n', ['top'], 'a b')).toBe(
      '# only a comment\ntop = "a b"\n',
    );
  });

  it('adds a new table at the end', () => {
    expect(setTomlValue('a = 1\n', ['merge', 'rule key'], 'squash')).toBe(
      'a = 1\n\n[merge]\n"rule key" = "squash"\n',
    );
  });

  it('writes dates, floats and special numbers as TOML', () => {
    const at = new Date('2026-12-08T10:00:00Z');
    const edited = setTomlValue('a = 1\n', ['a'], at);
    expect(edited).toBe('a = 2026-12-08T10:00:00.000Z\n');
    expect(setTomlValue('a = 1\n', ['a'], 0.5)).toBe('a = 0.5\n');
    expect(setTomlValue('a = 1\n', ['a'], Infinity)).toBe('a = inf\n');
  });

  it('refuses keys inside inline tables, and broken files', async () => {
    expect(() => setTomlValue('p = { x = 1 }\n', ['p', 'x'], 2)).toThrow(/inside an inline table/);
    expect(() => setTomlValue('a = = 1\n', ['a'], 2)).toThrow(FileError);
  });

  it('edits a file on disk, reading CRLF and writing LF', async () => {
    const file = write(tempDir(), 'lanes.toml', GOOD.replaceAll('\n', '\r\n'));
    await editTomlFile(file, [
      { path: ['lanes', 0, 'max_parallel'], value: 3 },
      { path: ['quiet_minutes'], value: 20 },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(
      GOOD.replace('max_parallel = 2', 'max_parallel = 3').replace(
        'quiet_minutes = 10 ',
        'quiet_minutes = 20 ',
      ),
    );
  });
});

describe('Markdown with TOML front matter (ADR-0005)', () => {
  const LessonSchema = v.object({ status: v.string(), person: v.string() });
  const LESSON = '+++\nstatus = "new"\nperson = "coder"\n+++\n# Use the fast lane\n\nBody.\n';

  it('reads front matter and body', async () => {
    const file = write(tempDir(), 'lesson.md', LESSON);
    expect(await readMarkdownFile(file, LessonSchema)).toEqual({
      data: { status: 'new', person: 'coder' },
      body: '# Use the fast lane\n\nBody.\n',
    });
  });

  it('reads a file without front matter, and CRLF', () => {
    expect(parseMarkdown('# Title\n', 'a.md')).toEqual({ data: undefined, body: '# Title\n' });
    expect(
      parseMarkdown(decodeText(Buffer.from(LESSON.replaceAll('\n', '\r\n')), 'b.md'), 'b.md').data,
    ).toEqual({
      status: 'new',
      person: 'coder',
    });
  });

  it('gives errors the line in the whole file', () => {
    const error = (text: string) => {
      try {
        parseMarkdown(text, 'lesson.md', LessonSchema);
      } catch (e) {
        return e as FileError;
      }
      throw new Error('expected an error');
    };
    expect(error('+++\nstatus = "new"\nperson = 5\n+++\nbody\n')).toMatchObject({
      line: 3,
      key: 'person',
    });
    expect(error('+++\nstatus = "new"\nperson = = 5\n+++\n')).toMatchObject({
      line: 3,
      key: 'person',
    });
  });

  it('refuses YAML front matter and an unclosed header', () => {
    const yaml = (() => {
      try {
        parseMarkdown('---\nstatus: new\n---\n', 'l.md');
      } catch (e) {
        return e as FileError;
      }
    })();
    expect(yaml).toMatchObject({ line: 1, detail: expect.stringContaining('YAML') });
    expect(yaml?.fix).toBe('write it as TOML between +++ lines');
    expect(() => parseMarkdown('+++\nstatus = "new"\n', 'l.md')).toThrow(/no closing \+\+\+/);
  });

  it('writes front matter and body that read back the same', async () => {
    const file = path.join(tempDir(), 'lesson.md');
    const at = new Date('2026-12-08T10:00:00Z');
    await writeMarkdownFile(file, { status: 'new', person: 'coder', date: at }, '# Title\n');
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('+++\nstatus = "new"\n')).toBe(true);
    const back = await readMarkdownFile(file);
    expect(back.body).toBe('# Title\n');
    expect((back.data?.date as Date).toISOString()).toBe(at.toISOString());
    expect(formatMarkdown(undefined, 'plain\n')).toBe('plain\n');
  });
});

describe('safe writes (NFR-18, NFR-12)', () => {
  it('writes LF and leaves no temp file behind', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'sub', 'brief.md');
    await writeTextFile(file, 'a\r\nb\n');
    await writeTextFile(file, 'c\r\nd\n');
    expect(readFileSync(file, 'utf8')).toBe('c\nd\n');
    expect(readdirSync(path.dirname(file))).toEqual(['brief.md']);
  });

  it('retries a rename that Windows refuses while the file is held, then gives up', async () => {
    let calls = 0;
    const busy = (code: string) => async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error(code), { code });
    };
    await renameWithRetry('a', 'b', {
      rename: busy('EPERM'),
      platform: 'win32',
      delaysMs: [1, 1, 1],
    });
    expect(calls).toBe(3);

    calls = 0;
    await expect(
      renameWithRetry('a', 'b', { rename: busy('EBUSY'), platform: 'win32', delaysMs: [1] }),
    ).rejects.toThrow('EBUSY');
    expect(calls).toBe(2);

    calls = 0;
    await expect(
      renameWithRetry('a', 'b', { rename: busy('EPERM'), platform: 'linux' }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it.runIf(process.platform === 'win32')(
    'waits out a real lock held by another program (Windows)',
    async () => {
      const file = write(tempDir(), 'held.toml', 'a = 1\n');
      const script = `$f = [IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 800; $f.Close()`;
      const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      const released = new Promise((resolve) => holder.on('exit', resolve));
      // It says when it holds the file, then holds it 800 ms: however slow PowerShell is to start
      // under load, the write starts while the file is held.
      await new Promise<void>((resolve, reject) => {
        let out = '';
        holder.stdout.setEncoding('utf8');
        holder.stdout.on('data', (chunk: string) => {
          out += chunk;
          if (out.includes('locked')) resolve();
        });
        holder.on('exit', () => reject(new Error('the file was never locked')));
      });
      expect(() => closeSync(openSync(file, 'r'))).toThrow();
      await writeTextFile(file, 'a = 2\n');
      await released;
      expect(readFileSync(file, 'utf8')).toBe('a = 2\n');
    },
    30_000,
  );
});

describe('the app is read-only (FR-15.01, FR-04.07)', () => {
  it('refuses a write inside the installed package, with exit code 3', async () => {
    const target = path.join(APP_DIR, 'dist', 'written-by-a-test.txt');
    const error = await writeTextFile(target, 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RefusedError);
    expect((error as RefusedError).exitCode).toBe(EXIT.refused);
    expect((error as RefusedError).message).toContain('inside the installed app');
    expect(() => readFileSync(target)).toThrow();
  });

  it('refuses the app folder itself and paths that only look outside it', () => {
    const app = tempDir();
    expect(() => assertWritable(app, app)).toThrow(RefusedError);
    expect(() => assertWritable(path.join(app, 'a', '..', 'b.toml'), app)).toThrow(RefusedError);
    expect(() => assertWritable(`${app}-sibling/x.toml`, app)).not.toThrow();
    expect(() => assertWritable(path.join(app, '..', 'x.toml'), app)).not.toThrow();
  });

  it('refuses a path that reaches the app through a link', () => {
    const app = tempDir();
    mkdirSync(path.join(app, 'defaults'));
    const outside = tempDir();
    const link = path.join(outside, 'link');
    symlinkSync(path.join(app, 'defaults'), link, 'junction');
    expect(() => assertWritable(path.join(link, 'antctl.toml'), app)).toThrow(RefusedError);
  });
});
