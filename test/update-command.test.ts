// `antctl update` (P67; FR-15.36; ADR-0039 point 6), with npm faked and a folder standing in for
// the installed app: nothing newer, agents working, a run calling it, a source folder, an install
// that works and one that fails. The helpers it stops are real (the built `antctl`); the fake app's
// `dist/bin.js` only notes how it was started.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import { readDaemonFile } from '../src/daemon/daemon-file.js';
import { EXIT } from '../src/errors.js';
import { coloniesFile, noteColonyOpened } from '../src/home/known.js';
import { NEST_ENV, RUN_TOKEN_ENV } from '../src/name.js';
import type { Npm } from '../src/update/install.js';
import { noStore } from './fake-store.js';
import { withCore } from './goal-helpers.js';
import { envWith, REPO_DIR, runNode, tempDir, TIMEOUT_SCALE } from './helpers.js';
import { folder } from './work-helpers.js';

/** Real helpers start and stop: longer than a test's usual limit on a busy machine. */
const HELPERS_MS = 90_000 * TIMEOUT_SCALE;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Kit {
  home: string;
  env: NodeJS.ProcessEnv;
  appDir: string;
  /** Every npm call. */
  asked: string[][];
  run: (
    argv?: string[],
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  version: () => string;
  /** How the fake app's helper was started, one entry per start. */
  starts: () => string[][];
}

/** antctl 1.0.0 in a fake global folder, and an npm whose latest is `latest`. */
async function kit(
  options: { latest?: string; fails?: string; appDir?: string } = {},
): Promise<Kit> {
  const latest = options.latest ?? '1.1.0';
  const work = realpathSync.native(tempDir());
  const root = path.join(work, 'node_modules');
  const appDir = options.appDir ?? path.join(root, 'antctl');
  const pkg = path.join(root, 'antctl', 'package.json');
  const started = path.join(work, 'starts.jsonl');
  if (options.appDir === undefined) {
    mkdirSync(path.join(appDir, 'dist'), { recursive: true });
    writeFileSync(pkg, JSON.stringify({ version: '1.0.0', type: 'module' }));
    writeFileSync(
      path.join(appDir, 'dist', 'bin.js'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(started)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    );
  } else {
    // What `npm link` leaves in the global folder.
    mkdirSync(root, { recursive: true });
    symlinkSync(options.appDir, path.join(root, 'antctl'), 'junction');
  }
  const asked: string[][] = [];
  const npm: Npm = {
    run: (args) => {
      asked.push([...args]);
      let code = 0;
      let stdout = '';
      let stderr = '';
      if (args[0] === 'root') stdout = `${root}\n`;
      else if (args[0] === 'view') stdout = `${latest}\n`;
      else if (options.fails !== undefined) {
        code = 1;
        stderr = `npm error ${options.fails}\n`;
      } else writeFileSync(pkg, JSON.stringify({ version: latest, type: 'module' }));
      return Promise.resolve({ code, signal: null, stdout, stderr, timedOut: false, ms: 1 });
    },
  };
  const home = await folder();
  const env = envWith({ [NEST_ENV]: path.join(work, 'nest'), [RUN_TOKEN_ENV]: '' });
  mkdirSync(path.join(work, 'nest'));
  const run: Kit['run'] = async (argv = [], more = {}) => {
    let stdout = '';
    let stderr = '';
    const io: Io = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      env: { ...env, ...more },
      cwd: home,
      homedir: work,
      credentialStore: noStore,
      updates: { npm, appDir },
    };
    const code = await main(['update', ...argv, '--colony', home], io);
    return { code, stdout, stderr };
  };
  return {
    home,
    env,
    appDir,
    asked,
    run,
    version: () => (JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version,
    starts: () =>
      existsSync(started)
        ? readFileSync(started, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as string[])
        : [],
  };
}

/** Starts the real helper of the colony in `home`, and waits for its file. */
async function helper(k: Kit, home: string, args: string[] = []): Promise<void> {
  cleanups.push(() => void runNode(['daemon', 'stop', '--colony', home], { env: k.env }));
  const up = runNode(['daemon', '--detach', ...args, '--colony', home], { env: k.env });
  expect(up.code, up.stderr).toBe(0);
  const end = Date.now() + 15_000;
  while (!readDaemonFile(home)) {
    if (Date.now() > end) throw new Error(`no daemon file in ${home}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A live run in `home`, held by this process. */
async function working(home: string): Promise<void> {
  await withCore(home, (ledger) =>
    ledger.startRun({
      kind: 'wake',
      agent: 'person:ana',
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
    }),
  );
}

const installs = (k: Kit): string[][] => k.asked.filter((args) => args[0] === 'install');

describe('antctl update (FR-15.36)', () => {
  it('with nothing newer it says so and installs nothing', async () => {
    const k = await kit({ latest: '1.0.0' });
    const same = await k.run();
    expect(same).toMatchObject({ code: 0, stderr: '' });
    expect(same.stdout).toContain('antctl 1.0.0 is the latest version');
    expect(JSON.parse((await k.run(['--json'])).stdout)).toEqual({
      updated: false,
      from: '1.0.0',
      to: '1.0.0',
      helpers: [],
    });
    expect(installs(k)).toEqual([]);
  });

  it('a prerelease on npm is not an update', async () => {
    const k = await kit({ latest: '1.1.0-beta.1' });
    expect((await k.run()).stdout).toContain('is the latest version');
    expect(installs(k)).toEqual([]);
  });

  it('while an agent works it is refused and names the run; --force installs', async () => {
    const k = await kit();
    await working(k.home);
    const refused = await k.run();
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain('1 agent run is going, and updating would interrupt it: ana');
    expect(refused.stderr).toContain('--force');
    expect([installs(k), k.version()]).toEqual([[], '1.0.0']);
    const forced = await k.run(['--force']);
    expect(forced.code, forced.stderr).toBe(0);
    expect(k.version()).toBe('1.1.0');
  });

  it('an agent working in another colony on your list counts too', async () => {
    const k = await kit();
    const other = await folder();
    await noteColonyOpened(coloniesFile(k.env, ''), other);
    await working(other);
    expect((await k.run()).code).toBe(EXIT.refused);
    expect(installs(k)).toEqual([]);
  });

  it('a run is refused before npm is asked anything', async () => {
    const k = await kit();
    const run = await k.run([], { [RUN_TOKEN_ENV]: 'token' });
    expect(run.code).toBe(EXIT.refused);
    expect(run.stderr).toContain('only you can run');
    expect(k.asked).toEqual([]);
  });

  it('from a source folder it installs nothing and says how to update there', async () => {
    const k = await kit({ appDir: REPO_DIR });
    const linked = await k.run();
    expect(linked.code).toBe(EXIT.failed);
    expect(linked.stderr).toContain('runs from a source folder');
    expect(linked.stderr).toContain('git pull');
    expect(installs(k)).toEqual([]);
  });

  it(
    'stops the helpers that run, installs that version, and starts the same ones the same way',
    { timeout: HELPERS_MS },
    async () => {
      const k = await kit();
      const [other, quiet] = [await folder(), await folder()];
      for (const dir of [other, quiet]) await noteColonyOpened(coloniesFile(k.env, ''), dir);
      await helper(k, k.home);
      await helper(k, other, ['--idle-stop']);
      const done = await k.run(['--json']);
      expect(done.code, done.stderr).toBe(0);
      const out = JSON.parse(done.stdout) as { helpers: string[] };
      expect(out).toMatchObject({ updated: true, from: '1.0.0', to: '1.1.0' });
      expect(out.helpers).toHaveLength(2);
      expect(installs(k).map((args) => args.slice(0, 3))).toEqual([
        ['install', '-g', 'antctl@1.1.0'],
      ]);
      // Both let go of their folder, and the installed app was told to start each again.
      expect([readDaemonFile(k.home), readDaemonFile(other)]).toEqual([undefined, undefined]);
      const starts = k.starts();
      expect(starts).toHaveLength(2);
      expect(starts.every((args) => args[0] === 'daemon' && args[1] === '--detach')).toBe(true);
      expect(starts.filter((args) => args.includes('--idle-stop'))).toHaveLength(1);
    },
  );

  it(
    'when npm fails it says why, keeps the version, starts the helper again and exits 1',
    { timeout: HELPERS_MS },
    async () => {
      const k = await kit({ fails: 'code ENOSPC' });
      await helper(k, k.home);
      const failed = await k.run();
      expect(failed.code).toBe(EXIT.failed);
      expect(failed.stderr).toContain("antctl wasn't updated to 1.1.0: code ENOSPC");
      expect(k.version()).toBe('1.0.0');
      expect(k.starts()).toHaveLength(1);
    },
  );
});
