// What `antctl update` asks of npm (P67; FR-15.36; ADR-0039 point 6): how this antctl was installed,
// the latest version, and the install itself. npm's own script is run with node, never through a
// shell, and from your home folder, so a project's `.npmrc` doesn't count.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { AppError } from '../errors.js';
import { COMMAND, PACKAGE_NAME, PRODUCT_NAME } from '../name.js';
import { envValue } from '../proc/env.js';
import { resolveProgram, shimTarget, type ResolvedProgram } from '../proc/resolve.js';
import { runProgram, type RunResult } from '../proc/run.js';
import { parseVersion } from './update.js';
import { sameFolder } from '../files/folders.js';

/** How long npm may take to answer a question. */
const ASK_MS = 60_000;

/** How long an install may take. */
const INSTALL_MS = 15 * 60_000;

const isFile = (file: string): boolean =>
  statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/** The environment as `runProgram` takes it. */
export function wholeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((one): one is [string, string] => one[1] !== undefined),
  );
}

/**
 * npm on `env`'s PATH. On Windows node's own `npm.cmd` isn't the shim npm writes for a package, so
 * its script is looked for beside it first.
 */
export function findNpm(env: NodeJS.ProcessEnv): ResolvedProgram | undefined {
  if (process.platform !== 'win32') return resolveProgram({ command: 'npm' }, env);
  for (const dir of (envValue(env, 'PATH') ?? '').split(path.delimiter)) {
    const shim = path.join(dir, 'npm.cmd');
    if (dir === '' || !isFile(shim)) continue;
    const beside = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const script = isFile(beside) ? beside : shimTarget(shim);
    if (script === undefined || !isFile(script)) continue;
    const node = path.join(dir, 'node.exe');
    return { program: isFile(node) ? node : process.execPath, prefix: [script], via: shim };
  }
  return undefined;
}

/** npm, ready to be asked. */
export interface Npm {
  run: (args: readonly string[], timeoutMs: number) => Promise<RunResult>;
}

/** npm as `env` finds it; an error when there is none. */
export function npmOf(env: NodeJS.ProcessEnv, homedir: string): Npm {
  const npm = findNpm(env);
  if (!npm) {
    throw new AppError("npm isn't on your PATH", {
      fix: 'it comes with Node.js: install Node.js, open a new terminal and try again',
    });
  }
  return {
    run: (args, timeoutMs) =>
      runProgram({
        program: npm.program,
        args: [...npm.prefix, ...args],
        env: wholeEnv(env),
        cwd: homedir,
        timeoutMs,
      }),
  };
}

/** Why an npm call failed, in its own words: its error lines without their prefix, else its last ones. */
export function npmWhy(result: RunResult): string {
  if (result.error !== undefined) return result.error;
  if (result.timedOut) return `npm took longer than ${Math.round(result.ms / 1000)} s`;
  const lines = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/);
  const errors = lines
    .filter((line) => /^npm (error|ERR!)/.test(line))
    .map((line) => line.replace(/^npm (error|ERR!)\s*/, '').trim())
    .filter((line) => line !== '' && !line.startsWith('A complete log'));
  const said = errors.length > 0 ? errors.slice(0, 4) : lines.slice(-4);
  return said.join(' | ') || `npm ended with exit code ${String(result.code)}`;
}

const real = (file: string): string => {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
};

/** Throws, saying how to update it instead, unless this antctl is npm's global install. */
export async function mustBeNpmGlobal(npm: Npm, appDir: string = APP_DIR): Promise<void> {
  const app = real(appDir);
  const asked = await npm.run(['root', '-g'], ASK_MS);
  const root = asked.stdout.trim().split(/\r?\n/).at(-1) ?? '';
  if (asked.code !== 0 || root === '') {
    throw new AppError(`npm didn't say where it installs: ${npmWhy(asked)}`);
  }
  const installed = path.join(root, PACKAGE_NAME);
  const linked = lstatSync(installed, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  if (!linked && sameFolder(real(installed), app)) return;
  const parts = app.split(/[\\/]/);
  if (!parts.includes('node_modules')) {
    throw new AppError(`this ${PRODUCT_NAME} runs from a source folder, ${app}`, {
      fix: `update it there: \`git pull\`, \`pnpm install\` and \`pnpm build\`, then restart the background helper (\`${COMMAND} daemon stop\`, \`${COMMAND} daemon --detach\`)`,
    });
  }
  if (parts.includes('_npx')) {
    throw new AppError(`this ${PRODUCT_NAME} runs through npx, so nothing is installed to update`, {
      fix: `run the newest with \`npx ${PACKAGE_NAME}@latest\`, or install it with \`npm i -g ${PACKAGE_NAME}\``,
    });
  }
  throw new AppError(
    `this ${PRODUCT_NAME} isn't in npm's global folder (${root}); it runs from ${app}`,
    {
      fix: `update it with what installed it (e.g. \`pnpm add -g ${PACKAGE_NAME}@latest\`)`,
    },
  );
}

/** The latest version npm has. */
export async function latestVersion(npm: Npm): Promise<string> {
  // One quick retry: offline, npm's own patience is over a minute.
  const asked = await npm.run(
    [
      ...['view', `${PACKAGE_NAME}@latest`, 'version'],
      ...['--fetch-retries=1', '--fetch-retry-mintimeout=1000', '--fetch-timeout=15000'],
    ],
    ASK_MS,
  );
  const version = asked.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
  if (asked.code !== 0 || !parseVersion(version)) {
    throw new AppError(`couldn't get the latest version from npm: ${npmWhy(asked)}`, {
      fix: 'check your internet connection and try again',
    });
  }
  return version;
}

/** Installs exactly `version` globally; returns why it failed, or nothing. */
export async function installVersion(npm: Npm, version: string): Promise<string | undefined> {
  const done = await npm.run(
    ['install', '-g', `${PACKAGE_NAME}@${version}`, '--no-audit', '--no-fund', '--loglevel=error'],
    INSTALL_MS,
  );
  return done.code === 0 ? undefined : npmWhy(done);
}

/** What to do about an install that failed for `why`. */
export function installFix(why: string): string {
  if (/EBUSY|EPERM|EACCES/.test(why)) {
    return process.platform === 'win32'
      ? `a file of ${PRODUCT_NAME} is in use: close every open ${PRODUCT_NAME} UI, then run \`${COMMAND} update\` again`
      : `npm may not write to its global folder: see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally`;
  }
  return `try \`${COMMAND} update\` again, or \`npm i -g ${PACKAGE_NAME}\``;
}
