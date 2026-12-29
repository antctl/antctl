// FR-14.21 text on the command line (P39): `create person` takes its person.md as `--about <text|->`
// and its rules.md as `--rules <text|->`, `create process` takes its process.md as `--about <text|->`,
// and `-` reads stdin. AC: a person and a process are created with no file written outside the
// colony. The commands run in this process, with stdin given as a function; no model is called.
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { noStore } from './fake-store.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

/** A folder with the one lane these tests create people on. */
async function fleet(): Promise<string> {
  const home = await folder();
  appendFileSync(
    path.join(home, 'lanes.toml'),
    '[lanes."claude-code/haiku"]\ntool = "claude-code"\nmodel = "haiku"\nvendor = "anthropic"\npool = "claude-plan"\ntier = "cheap"\n',
  );
  return home;
}

/** The files and folders under `dir`, as relative paths, sorted. */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => name.split(path.sep).join('/'))
    .sort();
}

/**
 * Runs `antctl <argv> --colony <home>` in this process. `stdin` is what `-` reads; without it, reading
 * stdin fails the run, so a text taken from stdin by mistake shows.
 */
async function create(
  home: string,
  argv: string[],
  options: { cwd: string; homedir: string; stdin?: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd: options.cwd,
    homedir: options.homedir,
    credentialStore: noStore,
    readAll: () =>
      options.stdin === undefined
        ? Promise.reject(new Error('stdin was read, but no - was given'))
        : Promise.resolve(options.stdin),
  });
  return { code, stdout, stderr };
}

/** A folder outside the colony for the working folder and the home folder, as the command sees them. */
function outsideFolders(): { cwd: string; homedir: string } {
  return { cwd: tempDir(), homedir: tempDir() };
}

describe('text on the command line (FR-14.21)', () => {
  it('a person takes its person.md as --about, its rules.md as --rules, as given', async () => {
    const home = await fleet();
    const outside = outsideFolders();
    const before = [filesUnder(outside.cwd), filesUnder(outside.homedir)];
    const made = await create(
      home,
      [
        'create',
        'person',
        'ana',
        '--lane',
        'claude-code/haiku',
        '--about',
        'Ana writes the notes.\r\nShe is brief.',
        '--rules',
        'Never guess a date.',
      ],
      outside,
    );
    expect({ code: made.code, stderr: made.stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(path.join(home, 'persons', 'ana', 'person.md'), 'utf8')).toBe(
      'Ana writes the notes.\nShe is brief.\n',
    );
    expect(readFileSync(path.join(home, 'persons', 'ana', 'rules.md'), 'utf8')).toBe(
      'Never guess a date.\n',
    );
    expect([filesUnder(outside.cwd), filesUnder(outside.homedir)]).toEqual(before);
  });

  it('- as a person --about reads its person.md from stdin', async () => {
    const home = await fleet();
    const outside = outsideFolders();
    const made = await create(
      home,
      ['create', 'person', 'bo', '--lane', 'claude-code/haiku', '--about', '-'],
      { ...outside, stdin: 'Bo checks the build.\n' },
    );
    expect({ code: made.code, stderr: made.stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(path.join(home, 'persons', 'bo', 'person.md'), 'utf8')).toBe(
      'Bo checks the build.\n',
    );
  });

  it('- as a person --rules reads its rules.md from stdin', async () => {
    const home = await fleet();
    const outside = outsideFolders();
    const made = await create(
      home,
      ['create', 'person', 'cy', '--lane', 'claude-code/haiku', '--rules', '-'],
      { ...outside, stdin: 'Ask before you delete.\n' },
    );
    expect({ code: made.code, stderr: made.stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(path.join(home, 'persons', 'cy', 'rules.md'), 'utf8')).toBe(
      'Ask before you delete.\n',
    );
  });

  it('a process takes its process.md as --about, with no --files, and - reads it from stdin', async () => {
    const home = await fleet();
    const outside = outsideFolders();
    const before = [filesUnder(outside.cwd), filesUnder(outside.homedir)];
    const typed = await create(
      home,
      [
        'create',
        'process',
        'nightly',
        '--report-to',
        'you',
        '--schedule',
        '0 6 * * *',
        '--about',
        'Check the build; report what broke.',
      ],
      outside,
    );
    expect({ code: typed.code, stderr: typed.stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(path.join(home, 'processes', 'nightly', 'process.md'), 'utf8')).toBe(
      'Check the build; report what broke.\n',
    );
    const fromStdin = await create(
      home,
      [
        'create',
        'process',
        'weekly',
        '--report-to',
        'you',
        '--schedule',
        '0 6 * * 1',
        '--about',
        '-',
      ],
      { ...outside, stdin: 'Summarise the week.\n' },
    );
    expect({ code: fromStdin.code, stderr: fromStdin.stderr }).toEqual({ code: 0, stderr: '' });
    expect(readFileSync(path.join(home, 'processes', 'weekly', 'process.md'), 'utf8')).toBe(
      'Summarise the week.\n',
    );
    expect([filesUnder(outside.cwd), filesUnder(outside.homedir)]).toEqual(before);
  });
});
