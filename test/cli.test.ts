// Phase 2: the CLI skeleton (FR-15.02, FR-15.12, FR-15.22, NFR-11, NFR-12; ADR-0003, ADR-0004, ADR-0023).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import type { CommandSpec, Context, Io } from '../src/cli/context.js';
import { LOADERS } from '../src/cli/dispatch.js';
import { COMMANDS, main } from '../src/cli/main.js';
import { EXIT, RefusedError, UsageError } from '../src/errors.js';
import { homeIsSetUp, resolveHome } from '../src/home/home.js';
import {
  COMMAND,
  COLONIES_FOLDER,
  COLONY_ENV,
  DEFAULT_COLONY,
  NEST_FOLDER,
  PRODUCT_NAME,
  RUN_TOKEN_ENV,
  SETTINGS_FILE,
  TOKEN_PREFIX,
} from '../src/name.js';
import { MIN_NODE, RECOMMENDED_NODE, nodeVersionProblem } from '../src/node-version.js';
import { noStore } from './fake-store.js';
import { REPO_DIR, runNode, tempDir, TIMEOUT_SCALE } from './helpers.js';

const version = (
  JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as { version: string }
).version;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** The main colony in the nest under the home folder `homedir`. */
const mainColony = (homedir: string): string =>
  path.join(homedir, NEST_FOLDER, COLONIES_FOLDER, DEFAULT_COLONY);

/** Runs main() in this process with a fake home folder and environment. */
async function run(
  argv: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    homedir?: string;
    cwd?: string;
    commands?: CommandSpec[];
  } = {},
): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: options.env ?? {},
    cwd: options.cwd ?? tempDir(),
    homedir: options.homedir ?? tempDir(),
    credentialStore: noStore,
  };
  const code = await main(argv, io, options.commands ?? COMMANDS);
  return { code, stdout, stderr };
}

/** A command that needs your colony and records the context it got. */
function probe(): { spec: CommandSpec; seen: Context[] } {
  const seen: Context[] = [];
  const spec: CommandSpec = {
    name: 'probe',
    summary: 'test command',
    needsHome: true,
    run: (ctx) => void seen.push(ctx),
  };
  return { spec, seen };
}

/** The files and folders under `dir`, outside its ledger folder, as relative paths. */
function files(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => name.split(path.sep).join('/'))
    .filter((name) => name !== 'ledger' && !name.startsWith('ledger/'))
    .sort();
}

/** A folder that counts as set up. */
function setUpHome(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, SETTINGS_FILE), '');
  return dir;
}

describe('the two lists of commands', () => {
  it('are the same, so no command has to load every other one first', async () => {
    const byName = (specs: readonly CommandSpec[]) => new Map(specs.map((one) => [one.name, one]));
    const loaded = await Promise.all(Object.values(LOADERS).map((load) => load()));
    expect([...byName(loaded).keys()].sort()).toEqual([...byName(COMMANDS).keys()].sort());
    for (const [name, load] of Object.entries(LOADERS)) {
      expect(await load(), name).toBe(byName(COMMANDS).get(name));
    }
  });
});

describe('--version and --help', () => {
  it('prints the version', async () => {
    const result = await run(['--version']);
    expect(result).toEqual({ code: EXIT.ok, stdout: `${version}\n`, stderr: '' });
  });

  it('prints help listing the commands and global flags', async () => {
    const result = await run(['--help']);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain(`Usage: ${COMMAND}`);
    for (const word of ['ui', 'assign', 'doctor', '--colony', '--safe', '--json', '--debug']) {
      expect(result.stdout).toContain(word);
    }
  });

  it('prints help per command, with the global flags', async () => {
    const result = await run(['init', '--help']);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain(`Usage: ${COMMAND} init`);
    expect(result.stdout).toContain('--colony');
    expect((await run(['help', 'doctor'])).stdout).toContain(`Usage: ${COMMAND} doctor`);
  });

  it('works without a folder, and the real entry prints them too', () => {
    const env = { ...process.env, [COLONY_ENV]: path.join(tempDir(), 'missing') };
    expect(runNode(['--version'], { env })).toMatchObject({ code: 0, stdout: `${version}\n` });
    expect(runNode(['--help'], { env })).toMatchObject({ code: 0 });
    expect(runNode(['init', '--help'], { env }).stdout).toContain('init');
  });

  it('shows help and exits 2 with no command', async () => {
    const result = await run([]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain(`Usage: ${COMMAND}`);
  });
});

describe('wrong usage exits 2 with one line and a suggestion', () => {
  it('rejects an unknown command, suggesting the nearest one', async () => {
    const result = await run(['ini']);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toBe(
      `error: unknown command 'ini' (Did you mean init?); see \`${COMMAND} --help\`\n`,
    );
  });

  it('rejects an unknown flag, suggesting the nearest one', async () => {
    const result = await run(['doctor', '--jsn']);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toMatch(/^error: unknown option '--jsn' \(Did you mean --json\?\).*\n$/);
  });

  it('rejects extra arguments', async () => {
    expect((await run(['init', 'extra'])).code).toBe(EXIT.usage);
  });

  it('answers a word that is none of a command-group subcommands as the top does, with the list', async () => {
    const homedir = tempDir();
    const result = await run(['person', 'list'], { homedir });
    expect(result.code).toBe(EXIT.usage);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(
      `error: 'list' isn't one of person's commands: show, set, add-project, remove-project, everywhere; see \`${COMMAND} person --help\`\n`,
    );
    expect(existsSync(mainColony(homedir))).toBe(false);
  });

  it('suggests the nearest subcommand when there is one', async () => {
    const result = await run(['flow', 'lst']);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(
      /^error: 'lst' isn't one of flow's commands \(Did you mean list\?\): schema, check, .*, list, .*; see `antctl flow --help`\n$/,
    );
  });

  it('answers a wrong word for a nested command group too, and leaves no colony made', async () => {
    const homedir = tempDir();
    const result = await run(['lane', 'zzz'], { homedir });
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toBe(
      `error: 'zzz' isn't one of lane's commands: pause, resume, tier, cap, flags, similar, other-companies; see \`${COMMAND} lane --help\`\n`,
    );
    expect(existsSync(mainColony(homedir))).toBe(false);
  });

  it('answers the same under --json, as one JSON error object', async () => {
    const result = await run(['process', 'nope', '--json']);
    expect(result.code).toBe(EXIT.usage);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: 'usage', exit: EXIT.usage });
  });
});

describe('finding your colony (FR-15.02, ADR-0004)', () => {
  it('uses --colony, then the environment variable, then the main colony in ~/.antctl', () => {
    const base = { env: { [COLONY_ENV]: '/from/env' }, cwd: '/work', homedir: '/users/me' };
    expect(resolveHome({ ...base, flag: '/from/flag' })).toEqual({
      dir: path.resolve('/from/flag'),
      source: 'flag',
      given: '/from/flag',
    });
    expect(resolveHome(base)).toEqual({
      dir: path.resolve('/from/env'),
      source: 'env',
      given: '/from/env',
    });
    expect(resolveHome({ ...base, env: {} })).toEqual({
      dir: mainColony('/users/me'),
      source: 'default',
    });
    expect(resolveHome({ ...base, env: { [COLONY_ENV]: '' } }).source).toBe('default');
  });

  it('resolves a relative path against the working directory', () => {
    const home = resolveHome({ flag: './my-home', env: {}, cwd: '/work', homedir: '/users/me' });
    expect(home.dir).toBe(path.resolve('/work', 'my-home'));
    // A bare name is a colony in the nest.
    const named = resolveHome({ flag: 'shop', env: {}, cwd: '/work', homedir: '/users/me' });
    expect(named.dir).toBe(path.join('/users/me', NEST_FOLDER, COLONIES_FOLDER, 'shop'));
  });

  it(`counts a folder as set up once it has ${SETTINGS_FILE}`, () => {
    const dir = tempDir();
    expect(homeIsSetUp(dir)).toBe(false);
    setUpHome(dir);
    expect(homeIsSetUp(dir)).toBe(true);
  });

  it(
    'sets the default folder up on the first run, saying so, then runs the command (FR-15.22)',
    async () => {
      const { spec, seen } = probe();
      const homedir = tempDir();
      const cwd = tempDir();
      const result = await run(['probe'], { homedir, cwd, commands: [spec] });
      expect(result.code, result.stderr).toBe(EXIT.ok);
      const home = mainColony(homedir);
      expect(homeIsSetUp(home)).toBe(true);
      expect(seen.map((ctx) => ctx.home)).toEqual([{ dir: home, source: 'default' }]);
      // One welcome line and the one next step, on stderr (P30 point 4).
      expect(result.stderr).toContain(`welcome to ${COMMAND}: set up in ${home}\n`);
      expect(result.stderr).toContain(`next: ${COMMAND} assign "<job>"`);
      // No terminal to ask: no test task runs (R05 decision 4).
      expect(result.stderr).not.toMatch(/test task/);
      // Init's lines go to stderr, so the command's own output is as it would be.
      expect(result.stdout).toBe('');
      // The directory it ran in is unchanged.
      expect(readdirSync(cwd)).toEqual([]);
      // The same folder `init` makes.
      const made = path.join(tempDir(), 'by-init');
      expect((await run(['init', '--colony', made])).code).toBe(EXIT.ok);
      expect(files(home)).toEqual(files(made));
      // A second command sets nothing up again.
      const again = await run(['probe'], { homedir, commands: [spec] });
      expect(again.stderr).toBe('');
      expect(seen).toHaveLength(2);
    },
    60_000 * TIMEOUT_SCALE,
  );

  it('sets the default folder up before `status`, which then prints the status (FR-15.22)', async () => {
    const homedir = tempDir();
    const result = await run(['status', '--full', '--json'], { homedir });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(homeIsSetUp(mainColony(homedir))).toBe(true);
    expect(JSON.parse(result.stdout)).toHaveProperty('lanes');
  });

  it('never sets up a missing folder named by --colony or the environment (FR-15.22)', async () => {
    const { spec, seen } = probe();
    const homedir = tempDir();
    const missing = path.join(tempDir(), 'typo');
    const line = `error: no colony at ${missing}; set one up with \`${COMMAND} init --colony ${missing}\`\n`;
    const byFlag = await run(['probe', '--colony', missing], { homedir, commands: [spec] });
    expect(byFlag.code).toBe(EXIT.failed);
    expect(byFlag.stderr).toBe(line);
    const byEnv = await run(['probe'], {
      homedir,
      env: { [COLONY_ENV]: missing },
      commands: [spec],
    });
    expect(byEnv.code).toBe(EXIT.failed);
    expect(byEnv.stderr).toBe(line);
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(mainColony(homedir))).toBe(false);
    expect(seen).toHaveLength(0);
    // A colony named, not a path, is in the nest, and the fix names it as typed.
    const byName = await run(['probe', '--colony', 'typo'], { homedir, commands: [spec] });
    expect(byName.code).toBe(EXIT.failed);
    expect(byName.stderr).toBe(
      `error: no colony at ${path.join(homedir, NEST_FOLDER, COLONIES_FOLDER, 'typo')}; set one up with \`${COMMAND} init --colony typo\`\n`,
    );
  });

  it(
    'sets nothing up for --help or --version, but doctor sets a fresh folder up (FR-15.22, P30 point 4)',
    async () => {
      const homedir = tempDir();
      for (const argv of [['--help'], ['--version'], ['status', '--help']]) {
        await run(argv, { homedir });
        expect(existsSync(mainColony(homedir)), argv.join(' ')).toBe(false);
      }
      const doctor = await run(['doctor'], { homedir });
      expect(doctor.stderr).not.toContain('no colony');
      expect(existsSync(mainColony(homedir)), 'doctor').toBe(true);
    },
    60_000 * TIMEOUT_SCALE,
  );

  it('runs the command against the folder it found', async () => {
    const homedir = tempDir();
    const fromEnv = setUpHome(path.join(tempDir(), 'env-home'));
    const fromFlag = setUpHome(path.join(tempDir(), 'flag-home'));
    setUpHome(mainColony(homedir));
    const { spec, seen } = probe();
    const commands = [spec];

    await run(['probe'], { homedir, commands });
    await run(['probe'], { homedir, commands, env: { [COLONY_ENV]: fromEnv } });
    await run(['probe', '--colony', fromFlag], {
      homedir,
      commands,
      env: { [COLONY_ENV]: fromEnv },
    });
    expect(seen.map((ctx) => ctx.home)).toEqual([
      { dir: mainColony(homedir), source: 'default' },
      { dir: fromEnv, source: 'env', given: fromEnv },
      { dir: fromFlag, source: 'flag', given: fromFlag },
    ]);
  });

  it(
    'lets init and doctor run without a folder',
    async () => {
      for (const command of ['init', 'doctor']) {
        const result = await run([command]);
        expect(result.stderr).not.toContain(`no colony`);
      }
    },
    60_000 * TIMEOUT_SCALE,
  );
});

describe('global flags', () => {
  it('records --safe, --json and --debug, before or after the command', async () => {
    const home = setUpHome(tempDir());
    const { spec, seen } = probe();
    await run(['--colony', home, 'probe'], { commands: [spec] });
    await run(['--safe', 'probe', '--json', '--colony', home, '--debug'], { commands: [spec] });
    expect(seen.map(({ safe, json, debug }) => ({ safe, json, debug }))).toEqual([
      { safe: false, json: false, debug: false },
      { safe: true, json: true, debug: true },
    ]);
  });
});

describe('exit codes and errors', () => {
  function failing(error: Error): CommandSpec {
    return {
      name: 'fail',
      summary: 'test command',
      needsHome: false,
      run: () => {
        throw error;
      },
    };
  }

  it('exits 3 when a rule refuses, with one line naming the fix', async () => {
    const result = await run(['fail'], {
      commands: [failing(new RefusedError('not allowed', { fix: 'ask the owner' }))],
    });
    expect(result).toEqual({
      code: EXIT.refused,
      stdout: '',
      stderr: 'error: not allowed; ask the owner\n',
    });
  });

  it('exits 2 for a usage error raised by a command', async () => {
    const result = await run(['fail'], { commands: [failing(new UsageError('bad argument'))] });
    expect(result.code).toBe(EXIT.usage);
  });

  it('exits 1 for an unexpected error, keeping it to one line without --debug', async () => {
    const result = await run(['fail'], { commands: [failing(new Error('boom\nsecond line'))] });
    expect(result.code).toBe(EXIT.failed);
    expect(result.stderr).toBe(
      'error: boom second line; run again with --debug to see where it failed\n',
    );
  });

  it('adds the stack with --debug', async () => {
    const result = await run(['fail', '--debug'], { commands: [failing(new Error('boom'))] });
    expect(result.stderr.split('\n')[0]).toBe('error: boom');
    expect(result.stderr).toContain('at ');
  });
});

describe('caller identity (ADR-0023)', () => {
  it('is local with no run token', () => {
    // Unchecked until the ledger looks for a run's agent among its parents (P05 point 0.2).
    expect(resolveCaller({})).toEqual({ kind: 'local', unchecked: true });
    expect(resolveCaller({ [RUN_TOKEN_ENV]: '' })).toEqual({ kind: 'local', unchecked: true });
  });

  it('is an unchecked token with a run token, never you: the ledger checks it (P04)', () => {
    expect(resolveCaller({ [RUN_TOKEN_ENV]: `${TOKEN_PREFIX}abc` })).toEqual({
      kind: 'token',
      token: `${TOKEN_PREFIX}abc`,
    });
  });

  it('is what commands get from their context', async () => {
    const home = setUpHome(tempDir());
    const { spec, seen } = probe();
    await run(['--colony', home, 'probe'], { commands: [spec] });
    expect(seen[0]?.caller()).toEqual({ kind: 'local', unchecked: true });
  });
});

describe('Node version guard (FR-15.12, NFR-11)', () => {
  it(`accepts Node ${MIN_NODE} and later`, () => {
    for (const v of ['24.0.0', 'v24.23.0', '26.14.0', '30.1.0']) {
      expect(nodeVersionProblem(v)).toBeUndefined();
    }
  });

  it('refuses an older Node, naming the minimum and the recommended version', () => {
    expect(nodeVersionProblem('22.19.0')).toBe(
      `${PRODUCT_NAME} needs Node ${MIN_NODE} or later (Node ${RECOMMENDED_NODE} recommended), but this is Node 22.19.0; install a newer Node from https://nodejs.org`,
    );
  });

  it('stops the real entry before loading anything else', () => {
    // Pretend to be Node 22: the guard answers before the router (which would print the version).
    const fakeOld =
      'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"22.1.0"})';
    const result = runNode(['--version'], { nodeArgs: ['--import', fakeOld] });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`error: ${nodeVersionProblem('22.1.0')}\n`);
  });

  // The portable Node 22 from the Phase 0 trials, when this machine has it.
  const oldNode = path.join(REPO_DIR, 'trials/foundation/tmp/nodes/node-v22.16.0-win-x64/node.exe');
  it.skipIf(!existsSync(oldNode))('is refused by a real Node 22', () => {
    const result = runNode(['--version'], { node: oldNode });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`error: ${nodeVersionProblem('22.16.0')}\n`);
  });
});

describe('`antctl guide` (FR-14.03)', () => {
  it('prints one page for agents, with no program to be found and nothing installed', () => {
    // The built command: its help table, which the everyday commands come from, is made by the build.
    const homedir = tempDir();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homedir, USERPROFILE: homedir };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
    const result = runNode(['guide'], { env });
    expect(result.code, result.stderr).toBe(0);
    for (const command of ['assign', 'wait', 'status', 'inbox', 'answer', 'sync']) {
      expect(result.stdout).toContain(`${COMMAND} ${command}`);
    }
    // The flow keys, the answer block, and where to look for a tool that isn't there yet.
    expect(result.stdout).toContain('Each [[step]] has these');
    expect(result.stdout).toContain('ANSWER: <a step answer, or blocked, or needs-decision>');
    expect(result.stdout).toContain(`${COMMAND} create tool --list`);
    for (const tool of ['.claude', '.codex', '.gemini']) {
      expect(existsSync(path.join(homedir, tool)), tool).toBe(false);
    }
  });
});
