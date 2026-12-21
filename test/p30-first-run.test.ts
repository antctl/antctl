// P30 point 4 (docs/plans/P30-r09-fixes.md): the first run, `doctor` and `--json`. The automatic first
// run writes its welcome to stderr, so `--json` leaves stdout holding only JSON on every call, the
// first included (FR-15.22, FR-15.29); `doctor` in a fresh folder sets it up and finds no "no colony"
// problem (FR-15.31); a warning you can't act on is a note, shown only with `--verbose` (FR-15.32); a
// failing command under `--json` prints only its JSON error (FR-15.29).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli/main.js';
import { noStore } from './fake-store.js';
import { fleet } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { withGit } from './p30-helpers.js';

/** The environment of a machine that has never run antctl: yours, with nothing of antctl's. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('ANTCTL_')) delete env[key];
  return env;
}

/** `antctl <argv>` on a machine with no nest at all (its own home folder), with no `--colony`. */
async function onNewMachine(
  argv: string[],
  homedir = tempDir(),
): Promise<{ code: number; stdout: string; stderr: string; homedir: string }> {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: cleanEnv(),
    cwd: tempDir(),
    homedir,
    credentialStore: noStore,
  });
  return { code, stdout, stderr, homedir };
}

/** First runs and doctor look at the real machine's tools, which takes a while. */
const SLOW = 180_000;

const mainColony = (homedir: string) => path.join(homedir, '.antctl', 'colonies', 'main');

describe('the first run puts its welcome on stderr (FR-15.22, FR-15.29, P30 point 4)', () => {
  it(
    'status --json on a new machine: stdout is only valid JSON, the welcome and next step are on stderr',
    async () => {
      const first = await onNewMachine(['status', '--json']);
      expect(first.code, first.stderr).toBe(0);
      expect(() => JSON.parse(first.stdout)).not.toThrow();
      expect(first.stdout.trimStart().startsWith('{')).toBe(true);
      expect(first.stderr).toMatch(/^welcome to antctl: set up in /);
      expect(first.stderr).toContain('next: antctl assign "<job>"');
      expect(existsSync(mainColony(first.homedir))).toBe(true);
      // One welcome line and the one next step: two lines, said once.
      expect(first.stderr.trimEnd().split('\n')).toHaveLength(2);
      const again = await onNewMachine(['status', '--json'], first.homedir);
      expect(JSON.parse(again.stdout)).toEqual(JSON.parse(first.stdout));
      expect(again.stderr).toBe('');
    },
    SLOW,
  );

  it(
    'without --json the welcome is on stderr too, never in what the command prints',
    async () => {
      const first = await onNewMachine(['status']);
      expect(first.code, first.stderr).toBe(0);
      expect(first.stdout).not.toContain('welcome');
      expect(first.stderr).toContain('welcome to antctl');
      expect(first.stderr.trimEnd().split('\n')).toHaveLength(2);
    },
    SLOW,
  );

  it(
    'a first call that fails under --json prints only its JSON error on stdout',
    async () => {
      const first = await onNewMachine(['wait', 'nonesuch', '--json']);
      expect(first.code).toBe(1);
      const error = JSON.parse(first.stdout) as { error: string; message: string; exit: number };
      expect(error).toMatchObject({ error: 'failed', exit: 1 });
      expect(error.message).toContain('nonesuch');
      expect(first.stderr).toContain('welcome to antctl');
    },
    SLOW,
  );

  it(
    '--help and --version set nothing up (FR-15.22)',
    async () => {
      for (const argv of [['--help'], ['--version']]) {
        const result = await onNewMachine(argv);
        expect(result.code).toBe(0);
        expect(result.stderr).toBe('');
        expect(existsSync(path.join(result.homedir, '.antctl'))).toBe(false);
      }
    },
    SLOW,
  );
});

describe('doctor in a fresh folder sets it up (FR-15.31, P30 point 4)', () => {
  it(
    'creates the main colony, finds no "no colony" problem, and exits 0',
    async () => {
      const result = await onNewMachine(['doctor']);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(existsSync(mainColony(result.homedir))).toBe(true);
      const everything = `${result.stdout}\n${result.stderr}`;
      expect(everything).not.toMatch(/no colony/i);
      // On a machine with no agent tool (CI), init has no lanes to add and doctor says so; that line
      // isn't about the colony.
      const aboutColony = everything.replace(/^warning {2}no lanes in lanes\.toml.*$/m, '');
      expect(aboutColony).not.toMatch(/run `?antctl init/i);
      expect(result.stdout).toMatch(/^ok {7}colony .*main, writable$/m);
      expect(result.stdout).not.toMatch(/^(problem|error)\b/m);
      expect(result.stderr).toContain('welcome to antctl');
    },
    SLOW,
  );
});

describe('doctor’s notes (FR-15.32, P30 point 4)', () => {
  let home = '';
  let plain = '';
  let verbose = '';
  beforeAll(async () => {
    home = await fleet(['ana']);
    plain = (await withGit(home, ['doctor'])).stdout;
    verbose = (await withGit(home, ['doctor', '--verbose'])).stdout;
  }, SLOW);

  it('a note shows only with --verbose, and the plain run counts them and says how to see them', async () => {
    expect(plain).not.toMatch(/^note /m);
    const notes = verbose.split('\n').filter((line) => line.startsWith('note '));
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) expect(plain).not.toContain(note);
    expect(plain).toMatch(
      new RegExp(
        `^${notes.length} notes? you can't act on: \`antctl doctor --verbose\` shows them$`,
        'm',
      ),
    );
    expect(verbose).not.toMatch(/notes? you can't act on/);
  });

  it('the details of what agents can reach are with --verbose only', async () => {
    expect(verbose).toMatch(/^note {5}agents act as you: /m);
    expect(plain).not.toContain('agents act as you');
  });

  it('no line shows ? where a version belongs, with or without --verbose', async () => {
    for (const text of [plain, verbose]) {
      expect(text).not.toMatch(/(^|[\s(@])\?(\s|[,;):]|$)/m);
      expect(text).not.toMatch(/\bv\?|@\?/);
    }
  });

  it('doctor and --help both name `antctl lane cap all cheap` (FR-15.30, FR-15.32)', async () => {
    expect(plain).toContain('`antctl lane cap all cheap`');
    expect((await withGit(home, ['--help'])).stdout).toContain('`antctl lane cap all cheap`');
  });
});

describe('a failing command under --json prints only its JSON error (FR-15.29, P30 point 7)', () => {
  it(
    'a bad id: stdout is the one JSON error, stderr is empty, exit 1',
    async () => {
      const home = await fleet(['ana']);
      for (const argv of [
        ['wait', 'nonesuch', '--json'],
        ['task', 'nonesuch', '--json'],
        ['merge', 'nonesuch', '--json'],
        ['outputs', 'nonesuch', '--json'],
      ]) {
        const result = await withGit(home, argv);
        expect(result.code, argv.join(' ')).toBe(1);
        expect(result.stderr, argv.join(' ')).toBe('');
        const error = JSON.parse(result.stdout) as { error: string; message: string; exit: number };
        expect(error.error, argv.join(' ')).toBeTruthy();
        expect(error.message, argv.join(' ')).toContain('nonesuch');
        expect(error.exit).toBe(1);
      }
    },
    SLOW,
  );
});
