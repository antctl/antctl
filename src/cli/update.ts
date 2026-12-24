// `antctl update` (P67; FR-15.36; ADR-0039 point 6): installs the newest antctl from npm when you
// ask. The background helpers that run are stopped first, since a helper loads its files as it goes and
// would mix two versions, and started again after, on the new version, or on the old one when npm fails. Working agents are
// never interrupted without `--force`. Everything used after the install is imported here at the
// top: by then the files on disk are another version's.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR, appVersion } from '../app.js';
import { daemonAlive } from '../daemon/alive.js';
import { readDaemonFile } from '../daemon/daemon-file.js';
import { IDLE_FLAG } from '../daemon/idle.js';
import { AppError, RefusedError } from '../errors.js';
import { homeIsSetUp, ledgerFile, nestDir } from '../home/home.js';
import { coloniesFile, colonyKey, readKnownColonies } from '../home/known.js';
import { COMMAND, PRODUCT_NAME, RUN_TOKEN_ENV } from '../name.js';
import { envValue } from '../proc/env.js';
import { runProgram } from '../proc/run.js';
import { loadSettings } from '../settings/settings.js';
import {
  installFix,
  installVersion,
  latestVersion,
  mustBeNpmGlobal,
  npmOf,
  wholeEnv,
} from '../update/install.js';
import { newerVersion, writeUpdateState } from '../update/update.js';
import type { Context, CommandSpec } from './context.js';
import { stopHelper } from './daemon.js';
import { withLedger } from './open.js';

/** How long the new version's `daemon --detach` may take. */
const START_MS = 90_000;

/** After how long an install says it's still going. */
const SLOW_MS = 60_000;

/** One colony as the update sees it. */
interface ColonyState {
  dir: string;
  /** Its helper runs now. */
  helper: boolean;
  /** Its helper stops itself when quiet, so it's started that way again. */
  idleStop: boolean;
  /** What runs in it, one line each. */
  runs: string[];
}

/** The command's context for the colony in `dir`. */
function contextOf(ctx: Context, dir: string): Context {
  if (colonyKey(dir) === colonyKey(ctx.home.dir)) return ctx;
  return {
    ...ctx,
    home: { dir, source: 'flag', given: dir },
    settings: async () => (await loadSettings(dir)).settings,
  };
}

/** The colonies this antctl serves: the one named, and every one on your list that's still there. */
async function coloniesOf(ctx: Context): Promise<string[]> {
  const known = await readKnownColonies(coloniesFile(ctx.io.env, ctx.io.homedir));
  const byKey = new Map<string, string>();
  for (const dir of [ctx.home.dir, ...known.colonies.map((one) => one.path)]) {
    if (homeIsSetUp(dir) && existsSync(ledgerFile(dir))) byKey.set(colonyKey(dir), dir);
  }
  return [...byKey.values()];
}

/** What runs in the colony in `dir`. A run whose process is gone doesn't count. */
async function look(ctx: Context, dir: string): Promise<ColonyState> {
  return withLedger(
    contextOf(ctx, dir),
    async (ledger) => {
      ledger.onlyYou('update');
      const helper = (await daemonAlive(dir, ledger)).alive;
      const runs: string[] = [];
      for (const run of await ledger.runningRuns()) {
        if (run.holder === null ? !helper : !(await ledger.holderAlive(run.holder))) continue;
        const task = run.task === null ? undefined : await ledger.task(run.task);
        const title = task?.title.split(/\r?\n/)[0];
        // Its name without what it is (`person:ada`); a run with no agent of its own goes by its task.
        const name = run.agent?.split(':')[1];
        runs.push([name, title ?? (name ? undefined : run.kind)].filter(Boolean).join(': '));
      }
      return { dir, helper, idleStop: readDaemonFile(dir)?.idleStop === true, runs };
    },
    { snapshot: false },
  );
}

/** Starts the helper of `colony` with the installed version; returns why it didn't, or nothing. */
async function startHelper(
  ctx: Context,
  appDir: string,
  colony: ColonyState,
): Promise<string | undefined> {
  const done = await runProgram({
    program: process.execPath,
    args: [
      path.join(appDir, 'dist', 'bin.js'),
      ...['daemon', '--detach', '--colony', colony.dir],
      ...(colony.idleStop ? [IDLE_FLAG] : []),
    ],
    env: wholeEnv(ctx.io.env),
    cwd: colony.dir,
    timeoutMs: START_MS,
  });
  if (done.code === 0) return undefined;
  return done.error ?? (done.stderr.trim().split(/\r?\n/).at(-1) || `exit ${String(done.code)}`);
}

async function update(ctx: Context, force: boolean): Promise<void> {
  const { env, homedir } = ctx.io;
  if (envValue(env, RUN_TOKEN_ENV)) {
    throw new RefusedError(`only you can run \`${COMMAND} update\`, not a run`, {
      fix: 'run it yourself, from your own terminal',
    });
  }
  const say = (line: string): void => {
    if (!ctx.json) ctx.io.stdout(`${line}\n`);
  };
  const { npm, appDir } = ctx.io.updates ?? { npm: npmOf(env, homedir), appDir: APP_DIR };
  await mustBeNpmGlobal(npm, appDir);
  const from = appVersion(appDir);
  const to = newerVersion(from, await latestVersion(npm));
  if (to === undefined) {
    if (ctx.json) {
      ctx.io.stdout(
        `${JSON.stringify({ updated: false, from, to: from, helpers: [] }, null, 2)}\n`,
      );
    } else say(`${PRODUCT_NAME} ${from} is the latest version: nothing to update`);
    return;
  }

  const colonies: ColonyState[] = [];
  for (const dir of await coloniesOf(ctx)) {
    try {
      colonies.push(await look(ctx, dir));
    } catch (error) {
      if (error instanceof RefusedError) throw error;
      // A colony that can't be read must not keep you from the version that may fix it, but whether
      // agents work in it is then unknown.
      const why = error instanceof Error ? error.message : String(error);
      if (!force) {
        throw new AppError(`couldn't see whether agents are working in ${dir}: ${why}`, {
          fix: `\`${COMMAND} update --force\` updates anyway`,
        });
      }
      ctx.io.stderr(`note: couldn't look into ${dir}, so it's left as it is: ${why}\n`);
    }
  }
  const runs = colonies.flatMap((one) => one.runs);
  if (runs.length > 0 && !force) {
    const shown = runs.slice(0, 5).join(', ');
    const more = runs.length > 5 ? ` and ${runs.length - 5} more` : '';
    throw new RefusedError(
      `${PRODUCT_NAME} ${to} is out, but ${runs.length} agent run${runs.length === 1 ? ' is' : 's are'} going, and updating would interrupt ${runs.length === 1 ? 'it' : 'them'}: ${shown}${more}`,
      { fix: `update when they're done, or now with \`${COMMAND} update --force\`` },
    );
  }

  // From the first stop to the last start, Ctrl+C waits: half an update leaves no helper running.
  const unhook = ctx.io.signals?.(() =>
    ctx.io.stderr('finishing the update first; Ctrl+C again stops it here\n'),
  );
  const stopped: ColonyState[] = [];
  const unstarted: string[] = [];
  let failed: string | undefined;
  try {
    try {
      for (const colony of colonies.filter((one) => one.helper)) {
        // Counted as stopped before it is: a stop that fails half way still gets its start.
        stopped.push(colony);
        await stopHelper(contextOf(ctx, colony.dir), `updating ${PRODUCT_NAME} to ${to}`);
      }
      say(`updating ${PRODUCT_NAME} ${from} to ${to}…`);
      // npm says nothing while it works, which can take minutes on a slow connection or disk.
      const slow = setTimeout(() => say('still installing…'), SLOW_MS);
      try {
        failed = await installVersion(npm, to);
      } finally {
        clearTimeout(slow);
      }
      if (failed === undefined && appVersion(appDir) !== to) {
        failed = `npm said it installed ${to}, but ${appVersion(appDir)} is there`;
      }
    } finally {
      for (const colony of stopped) {
        const why = await startHelper(ctx, appDir, colony);
        if (why !== undefined) unstarted.push(`${colony.dir}: ${why}`);
      }
    }
  } finally {
    unhook?.();
  }

  const startFix = `start it with \`${COMMAND} daemon --detach\``;
  if (failed !== undefined) {
    if (unstarted.length > 0) {
      ctx.io.stderr(
        `warning: the background helper didn't start again (${unstarted.join('; ')}); ${startFix}\n`,
      );
    }
    throw new AppError(`${PRODUCT_NAME} wasn't updated to ${to}: ${failed}`, {
      fix: installFix(failed),
    });
  }
  try {
    // The daily line has nothing to tell now.
    const now = new Date().toISOString();
    writeUpdateState(nestDir(env, homedir), { latest: to, checkedAt: now, shownAt: now });
  } catch {
    // Only the daily line's file.
  }
  if (unstarted.length > 0) {
    throw new AppError(
      `${PRODUCT_NAME} is updated to ${to}, but the background helper didn't start again (${unstarted.join('; ')})`,
      { fix: startFix },
    );
  }
  if (ctx.json) {
    const helpers = stopped.map((one) => one.dir);
    ctx.io.stdout(`${JSON.stringify({ updated: true, from, to, helpers }, null, 2)}\n`);
    return;
  }
  say(`${PRODUCT_NAME} is updated to ${to} (you had ${from})`);
  if (stopped.length > 0) {
    say(
      stopped.length === 1
        ? 'the background helper runs again, on the new version'
        : `the ${stopped.length} background helpers run again, on the new version`,
    );
  }
  say(
    `an ${PRODUCT_NAME} UI that is open shows the old version until you close it and open it again`,
  );
}

export const updateCommand: CommandSpec = {
  name: 'update',
  summary: `update ${PRODUCT_NAME} to the newest version on npm, and restart the background helper`,
  needsHome: false,
  yours: true,
  configure(command) {
    command
      .option('--force', 'update even while agents are working: their runs end interrupted')
      .addHelpText(
        'after',
        `\nWith nothing newer on npm, or with agents working, it changes nothing and says so.`,
      );
  },
  async run(ctx, _args, options) {
    await update(ctx, options.force === true);
  },
};
