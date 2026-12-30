// `antctl daemon [--detach]` (FR-11.07–FR-11.10; ADR-0026): runs the daemon in this terminal
// until Ctrl+C or a stop signal, which ends its runs `interrupted`; with `--detach` it starts the
// daemon as its own process with no console and returns once it holds the folder's lease. A second
// daemon for the same folder exits, naming the first. Its log is `ledger/logs/daemon/<date>.log`.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { openCredentialStore } from '../credentials/store.js';
import { CredentialValues } from '../credentials/values.js';
import { Daemon, daemonLog, daemonLogFile, traceOf } from '../daemon/daemon.js';
import { IDLE_FLAG } from '../daemon/idle.js';
import { daemonLine } from '../daemon/reconcile.js';
import { AppError } from '../errors.js';
import { COMMAND, ENV_PREFIX, PRODUCT_NAME } from '../name.js';
import { loadSettings } from '../settings/settings.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader, withLedger } from './open.js';
import { stopPipe } from '../pipe/client.js';
import { withoutControlVariables } from '../runtime/herdr/client.js';
import { killTree } from '../proc/kill.js';
import { systemProgram } from '../proc/env.js';

/** The app's own entry, which a detached daemon runs with this Node. */
const BIN = path.join(APP_DIR, 'dist', 'bin.js');

/** How long `--detach` waits for the daemon to take the lease. */
const DETACH_WAIT_MS = 30_000;

/** How long a helper started on Windows may take before an older one holding the folder counts as running. */
const ALREADY_WAIT_MS = 5_000;

/** Runs the daemon here until it's stopped. */
async function runHere(ctx: Context, idleStop = false): Promise<void> {
  const settings = await ctx.settings();
  const log = daemonLog(ctx.home.dir, (text) => ctx.io.stderr(text));
  await withLedger(
    ctx,
    (ledger) =>
      withHost(
        ctx,
        async (host) => {
          const core = ledger.as(coreCaller());
          const daemon = await Daemon.start({
            home: ctx.home.dir,
            homedir: ctx.io.homedir,
            env: ctx.io.env,
            ledger: core,
            // Opened only once a name is known (ADR-0012 §1).
            credentials: new CredentialValues(
              () => ctx.io.credentialStore?.() ?? openCredentialStore(ctx.io.env),
              core,
              ctx.home.dir,
              ctx.io.env,
            ),
            host,
            ...(ctx.io.browser ? { browser: ctx.io.browser } : {}),
            ...(ctx.io.browserDriver ? { browserDriver: ctx.io.browserDriver } : {}),
            loader: guardedLoader(ctx, ledger),
            settings: async () => {
              const loaded = await loadSettings(ctx.home.dir);
              if (loaded.error) log(`using the default settings: ${loaded.error.message}`);
              return loaded.settings;
            },
            log,
            startFlow: async (name, project, part) => {
              const { startFlowRun } = await import('../flows/run.js');
              const input = { name, byItself: true, byHelper: true, ...part };
              return (await startFlowRun(ctx, core, input, project)).run.id;
            },
            ...(idleStop ? { idleStop: true } : {}),
          });
          ctx.io.stdout(
            `${PRODUCT_NAME} background helper running (pid ${process.pid}); Ctrl+C stops it, its log is ${daemonLogFile(ctx.home.dir)}\n`,
          );
          const unhook = ctx.io.signals?.((signal) => void daemon.stop(signal));
          // The last net (P78 R6): an error nobody caught is written down and the helper lives on,
          // so the runs it serves do too.
          const caught = (error: unknown): void => {
            try {
              log(`an error nobody caught: ${traceOf(error)}`);
            } catch {
              // Nowhere to write it: still no reason to end.
            }
          };
          process.on('uncaughtException', caught);
          process.on('unhandledRejection', caught);
          try {
            await daemon.finished;
          } finally {
            process.off('uncaughtException', caught);
            process.off('unhandledRejection', caught);
            unhook?.();
          }
        },
        settings,
      ),
    { snapshot: false },
  );
}

/** The last lines of `file`, or nothing. */
function tail(file: string, lines = 5): string {
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-lines).join('\n');
}

/**
 * Starts the daemon as its own process with no console (FR-11.08), what it would print going to
 * `ledger/logs/daemon/console.log`, and returns once it holds the lease; if it exits first, says
 * why. With `idleStop` (what `assign` passes, P30 point 6) the daemon stops itself
 * after `daemon_idle_stop` quiet minutes; a plain `daemon --detach` keeps running.
 */
export async function detach(ctx: Context, options: { idleStop?: boolean } = {}): Promise<void> {
  const file = path.join(path.dirname(daemonLogFile(ctx.home.dir)), 'console.log');
  mkdirSync(path.dirname(file), { recursive: true });
  const args = [BIN, 'daemon', '--colony', ctx.home.dir, ...(options.idleStop ? [IDLE_FLAG] : [])];
  // On Windows a detached child still ends with the job of the terminal that started it (e.g. a
  // terminal manager's pane), so the helper is started through Windows' own process service there.
  if (process.platform === 'win32') {
    const started = startOutsideJob(ctx, [process.execPath, ...args], file);
    if (started !== undefined) return await waitForHelper(ctx, file, started);
    // The process service refused: start it as a plain detached child instead.
    return await detachChild(ctx, args, file);
  }
  return await detachChild(ctx, args, file);
}

/**
 * Starts `argv` through Windows' process service (WMI's `Win32_Process.Create`), hidden, with its
 * output appended to `file`, so no terminal's job holds it (P42 point 6). The started program is a
 * `cmd` that runs the helper; the time it started is what identifies the helper's lease, as its pid
 * is `cmd`'s. Returns that time, or none when the service refused.
 */
function startOutsideJob(ctx: Context, argv: readonly string[], file: string): number | undefined {
  const quote = (word: string): string => `"${word.replace(/"/g, '""')}"`;
  const line = `cmd.exe /d /c "${argv.map(quote).join(' ')} >> ${quote(file)} 2>&1"`;
  const script = [
    // The service knows only the variables saved in Windows; the helper gets this terminal's, as on
    // the other systems.
    `$vars = [string[]]@(Get-ChildItem Env: | Where-Object { $_.Name -notlike '${ENV_PREFIX}DETACH_*' } | ForEach-Object { $_.Name + '=' + $_.Value })`,
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $vars }',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:${ENV_PREFIX}DETACH_LINE; CurrentDirectory = $env:${ENV_PREFIX}DETACH_CWD; ProcessStartupInformation = $si }`,
    'exit $r.ReturnValue',
  ].join('; ');
  const since = Date.now();
  const result = spawnSync(
    systemProgram('powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: {
        ...withoutControlVariables(ctx.io.env),
        [`${ENV_PREFIX}DETACH_LINE`]: line,
        [`${ENV_PREFIX}DETACH_CWD`]: ctx.home.dir,
      },
      windowsHide: true,
      timeout: DETACH_WAIT_MS,
    },
  );
  return result.status === 0 ? since : undefined;
}

/** Waits for a helper started at `since` through the process service to take the folder's lease. */
async function waitForHelper(ctx: Context, file: string, since: number): Promise<void> {
  await withLedger(
    ctx,
    async (ledger) => {
      for (;;) {
        const daemon = await ledger.daemon();
        // Its own lease: taken after the start (a second of slack for the clocks).
        if (daemon?.pipe && Date.parse(daemon.since) >= since - 1000) {
          ctx.io.stdout(
            ctx.json
              ? `${JSON.stringify({ started: true, pid: daemon.holder.pid, since: daemon.since, log: daemonLogFile(ctx.home.dir) }, null, 2)}\n`
              : `${PRODUCT_NAME} background helper started (${daemonLine(daemon)}); its log is ${daemonLogFile(ctx.home.dir)}\n`,
          );
          return;
        }
        // An older one still holds the folder: this one gave up, and the fleet is on.
        // One that was killed leaves its lease behind for a moment; the new one frees it.
        if (
          daemon?.pipe &&
          Date.now() - since > ALREADY_WAIT_MS &&
          (await ledger.holderAlive(daemon.holder))
        ) {
          ctx.io.stdout(
            ctx.json
              ? `${JSON.stringify({ started: false, running: true, pid: daemon.holder.pid, since: daemon.since, log: daemonLogFile(ctx.home.dir) }, null, 2)}
`
              : `${PRODUCT_NAME} background helper already running (${daemonLine(daemon)})
`,
          );
          return;
        }
        if (Date.now() - since > DETACH_WAIT_MS) {
          throw new AppError(
            `the background helper didn't take the lease within ${DETACH_WAIT_MS / 1000} s: ${tail(file)}`,
            { fix: `see ${file}` },
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    },
    { snapshot: false },
  );
}

/** Starts the helper as a detached child of this process, and waits for it to take the lease. */
async function detachChild(ctx: Context, args: readonly string[], file: string): Promise<void> {
  const out = openSync(file, 'a');
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    // Without the terminal manager's control variables (P42 point 6): the helper is no program of the
    // terminal that started it, so it never acts as that terminal.
    env: withoutControlVariables(ctx.io.env),
    cwd: ctx.home.dir,
  });
  closeSync(out);
  let exited: number | null | undefined;
  child.once('exit', (code) => (exited = code));
  child.once('error', () => (exited = -1));
  child.unref();
  const pid = child.pid;
  const since = Date.now();
  await withLedger(
    ctx,
    async (ledger) => {
      for (;;) {
        const daemon = await ledger.daemon();
        if (pid !== undefined && daemon?.holder.pid === pid && daemon.pipe !== null) {
          // Fields, not `lines`, with `--json` (P19 point 12).
          ctx.io.stdout(
            ctx.json
              ? `${JSON.stringify({ started: true, pid: daemon.holder.pid, since: daemon.since, log: daemonLogFile(ctx.home.dir) }, null, 2)}\n`
              : `${PRODUCT_NAME} background helper started (${daemonLine(daemon)}); its log is ${daemonLogFile(ctx.home.dir)}\n`,
          );
          return;
        }
        // Another one took the colony first (an assign): that's the fleet on, not a failure.
        if (exited !== undefined && daemon?.pipe && daemon.holder.pid !== pid) {
          ctx.io.stdout(
            ctx.json
              ? `${JSON.stringify({ started: false, running: true, pid: daemon.holder.pid, since: daemon.since, log: daemonLogFile(ctx.home.dir) }, null, 2)}\n`
              : `${PRODUCT_NAME} background helper already running (${daemonLine(daemon)})\n`,
          );
          return;
        }
        if (exited !== undefined) {
          throw new AppError(
            `the background helper didn't start (exit ${String(exited)}): ${tail(file)}`,
            {
              fix: `see ${file}`,
            },
          );
        }
        if (Date.now() - since > DETACH_WAIT_MS) {
          throw new AppError(
            `the background helper (pid ${String(pid)}) didn't take the lease within ${DETACH_WAIT_MS / 1000} s`,
            { fix: `see ${file}` },
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    },
    { snapshot: false },
  );
}

/** How long `daemon stop` waits for the daemon to end its runs and let go of the folder. */
export const STOP_WAIT_MS = 60_000;

/** How long `daemon stop` waits for a daemon it ended outright to be gone. */
const KILL_WAIT_MS = 10_000;

/**
 * `antctl daemon stop` (FR-11.31, FR-11.30, FR-11.11; ADR-0026, ADR-0032 point 5): writes who
 * asks (`daemon.stop-asked`), tells the daemon on its pipe, and waits until it has let go of the
 * folder's lease. The daemon stops as Ctrl+C stops it: its runs and main sessions end
 * `interrupted`, their terminals close, and it records `daemon.stopped` naming who asked. A
 * daemon that doesn't answer or doesn't stop within `STOP_WAIT_MS` is ended outright, as a crash
 * ends it: its launchers end their agents when its pipe closes, and the next daemon's startup
 * reconciliation ends its runs.
 */
export async function stopHelper(
  ctx: Context,
  why: string | undefined,
): Promise<{ text: string; data: Record<string, unknown> }> {
  return withLedger(
    ctx,
    async (ledger): Promise<{ text: string; data: Record<string, unknown> }> => {
      const daemon = await ledger.daemon();
      if (!daemon || !(await ledger.holderAlive(daemon.holder))) {
        return {
          text: `the background helper isn't running: nothing to stop`,
          data: { stopped: false, wasRunning: false },
        };
      }
      const pid = daemon.holder.pid;
      const served =
        daemon.pipe === null
          ? []
          : (await ledger.runningRuns()).filter((run) => run.pipe === daemon.pipe);
      await ledger.askDaemonStop(pid, why);
      const answered = daemon.pipe !== null && (await stopPipe(daemon.pipe));
      const gone = async (): Promise<boolean> => {
        const now = await ledger.daemon();
        return !now || now.holder.pid !== pid || !(await ledger.holderAlive(now.holder));
      };
      // Unanswered, its next cycle still finds the row; either way it gets the same time.
      const until = Date.now() + STOP_WAIT_MS;
      while (!(await gone()) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (await gone()) {
        const ended = served.length;
        return {
          text: `stopped the background helper (pid ${pid})${ended > 0 ? `: ${ended} run(s) it served ended interrupted` : ''}; \`${COMMAND} daemon --detach\` starts it again`,
          data: { stopped: true, wasRunning: true, pid, endedRuns: ended, endedOutright: false },
        };
      }
      await killTree(pid);
      const killUntil = Date.now() + KILL_WAIT_MS;
      while (!(await gone()) && Date.now() < killUntil) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!(await gone())) {
        throw new AppError(
          `the background helper (pid ${pid}) didn't stop, even when ended outright`,
          {
            fix: `end process ${pid} yourself; the next start of the background helper ends what it left`,
          },
        );
      }
      return {
        text: `the background helper (pid ${pid}) didn't ${answered ? 'stop in time' : 'answer'}: ended it outright; its runs end interrupted when the background helper starts again`,
        data: {
          stopped: true,
          wasRunning: true,
          pid,
          endedRuns: served.length,
          endedOutright: true,
        },
      };
    },
    { snapshot: false },
  );
}

/** `daemon stop`: stops it and says what happened. */
async function stopDaemon(ctx: Context, why: string | undefined): Promise<void> {
  const stopped = await stopHelper(ctx, why);
  // Fields, not `lines`, with `--json` (P19 point 12).
  ctx.io.stdout(ctx.json ? `${JSON.stringify(stopped.data, null, 2)}\n` : `${stopped.text}\n`);
}

const stopCommand: CommandSpec = {
  name: 'stop',
  summary: 'stop the background helper: its runs and main sessions end interrupted',
  needsHome: true,
  configure(command) {
    command
      .option('--why <text>', 'why, recorded with the stop')
      .addHelpText(
        'after',
        `\nExample:\n  ${COMMAND} daemon stop --why "updating the app"\n\nThe next \`${COMMAND} daemon --detach\` (or an \`assign\` that queues work) starts it again; the\ninterrupted runs get new runs then.`,
      );
  },
  async run(ctx, _args, options) {
    await stopDaemon(ctx, typeof options.why === 'string' ? options.why : undefined);
  },
};

export const daemonCommand: CommandSpec = {
  name: 'daemon',
  subcommands: [stopCommand],
  terminal: (_args, options) =>
    options.detach === true
      ? undefined
      : {
          kind: 'holds',
          hint: 'the background helper is started when it is off; `daemon --detach` starts it in the background',
        },
  summary: `run the background helper, which starts and watches the fleet's runs (${COMMAND} daemon --detach: in the background)`,
  needsHome: true,
  configure(command) {
    command
      .option('--detach', 'start it with no console, so closing the terminal leaves it running')
      .option(
        IDLE_FLAG,
        'stop it after daemon_idle_stop quiet minutes (what assign starts it with)',
      );
  },
  async run(ctx, _args, options) {
    const idleStop = options.idleStop === true;
    if (options.detach === true) await detach(ctx, { idleStop });
    else await runHere(ctx, idleStop);
  },
};
