#!/usr/bin/env node
// The `antctl` entry. It checks the Node version before importing anything else, so an old Node
// gets a clear message instead of a crash in some module (FR-15.12, NFR-11).
import { COMMAND, ENV_PREFIX, RUN_TOKEN_ENV } from './name.js';
import { nodeVersionProblem } from './node-version.js';

// On Windows, no program this process starts by a bare name is taken from the folder it works in.
// Runs and commands don't get this: their environment is made from the allow-list.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath ??= '1';

const problem = nodeVersionProblem(process.versions.node);
if (problem !== undefined) {
  process.stderr.write(`error: ${problem}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);

/**
 * Help and unknown-command calls print from the build's help table without loading Commander or
 * any command (P20 phase 1, P21 part 3); false when the table doesn't cover the call or is missing.
 */
async function helpFromTable(): Promise<boolean> {
  const { helpFromTable: fromTable } = await import('./cli/help-table.js');
  const isTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const code = fromTable(args, isTerminal);
  if (code === undefined) return false;
  process.exitCode = code;
  return true;
}
/**
 * A module missing from the build (antctl being rebuilt right now) is waited out once: the command
 * runs again in a fresh process 3 s later, since a failed import stays failed in this one; still
 * missing, it says so plainly instead of a stack trace (issues 21, 23).
 */
function rebuilding(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
}

try {
  // Fast path for `--version` / `-V` (P18 phase 1, R06 B1): avoid loading Commander or subcommands.
  if (args.length === 1 && (args[0] === '-V' || args[0] === '--version')) {
    const { appVersion } = await import('./app.js');
    process.stdout.write(`${appVersion()}\n`);
  } else if (!(await helpFromTable())) {
    // A read the running daemon can answer goes through it, without loading any command or opening
    // the ledger (P25); otherwise the command runs here.
    const { tryThin } = await import('./cli/thin.js');
    const thin = await tryThin(args);
    if (thin !== undefined) {
      process.exitCode = thin.code;
      // What waits for the owner, for the session that calls: the daemon can't know which it is.
      // Its own catch: a module missing here must not run the command again.
      try {
        if (thin.waits) await (await import('./cli/banner.js')).bannerAfterRead(args);
      } catch {
        // No banner then.
      }
    } else {
      // Keep PID start times for 5 s within a single CLI invocation so repeated liveness checks
      // don't spawn multiple PowerShell CIM queries on Windows (P18 phase 1, R06 B1).
      const { keepStartTimes } = await import('./proc/start-time.js');
      keepStartTimes(5_000);
      const { dispatchMain } = await import('./cli/dispatch.js');
      process.exitCode = await dispatchMain(args);
    }
    // A newer antctl on npm, told once a day from the file the daemon keeps (P53); never throws.
    // Its own catch: a module missing here must not run the command again. Checked here first so
    // a piped or `--json` run loads none of it.
    try {
      if (process.stderr.isTTY === true && !args.includes('--json')) {
        const { printUpdateNotice } = await import('./update/notice.js');
        await printUpdateNotice(args);
      }
    } catch {
      // No line then.
    }
    // The check-up's line, once per session, when it has suggestions (`checkup/session.ts`); after
    // a read the daemon answered, only when it says so. Its own catch too.
    try {
      if ((thin === undefined || thin.checkup) && Number(process.exitCode ?? 0) === 0) {
        const { envValue } = await import('./proc/env.js');
        const { foundSession } = await import('./sessions/outside.js');
        if (
          !envValue(process.env, RUN_TOKEN_ENV) &&
          foundSession(process.env, process.ppid).tool !== 'shell'
        ) {
          const { checkupAtEnd } = await import('./checkup/session.js');
          await checkupAtEnd(args);
        }
      }
    } catch {
      // No line then.
    }
    // The first-run offer (`sync/offer.ts`), for an agent session outside every run; after a read
    // the daemon answered, only when it says the folder may still be offered. Its own catch too.
    try {
      if ((thin === undefined || thin.offer) && Number(process.exitCode ?? 0) === 0) {
        const { envValue } = await import('./proc/env.js');
        const { foundSession } = await import('./sessions/outside.js');
        if (
          !envValue(process.env, RUN_TOKEN_ENV) &&
          foundSession(process.env, process.ppid).tool !== 'shell'
        ) {
          const { offerAtEnd } = await import('./sync/offer.js');
          await offerAtEnd(args);
        }
      }
    } catch {
      // No offer then.
    }
  }
} catch (error) {
  if (!rebuilding(error)) throw error;
  if (process.env[`${ENV_PREFIX}REBUILD_RETRY`] === '1') {
    process.stderr.write(
      `error: ${COMMAND} is being rebuilt (part of it is missing); try again in a few seconds\n`,
    );
    process.exit(1);
  }
  const { spawnSync } = await import('node:child_process');
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const again = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, [`${ENV_PREFIX}REBUILD_RETRY`]: '1' },
  });
  process.exit(again.status ?? 1);
}
