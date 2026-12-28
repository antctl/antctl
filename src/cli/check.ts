import { AppError, EXIT, UsageError } from '../errors.js';
import type { ModHost } from '../host/client.js';
import { EFFORTS, isEffort, type Effort } from '../lanes/effort.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { PipeServer } from '../pipe/server.js';
import { runChecks, type CheckDeps, type CheckResult } from '../runs/check.js';
import { ModUpkeep } from '../mods/upkeep.js';
import { Runtimes } from '../runtime/select.js';
import type { Settings } from '../settings/settings.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { endLeftovers } from './leftovers.js';
import { guardedLoader, withLedger } from './open.js';

/** One result as a line, like doctor's: the verdict, then the lane and why. */
export function checkLine(result: CheckResult): string {
  const what = result.lane ?? result.tool;
  let text: string;
  if (result.result === 'passed') {
    const seconds = Math.max(1, Math.round((result.ms ?? 0) / 1000));
    const effort =
      result.effortUsed === undefined || result.effort === undefined
        ? ''
        : result.effortUsed === result.effort
          ? `, ${result.effort} effort`
          : `, ${result.effort} effort (used ${result.effortUsed ?? 'none'})`;
    text = `${what}: check passed in ${seconds} s${effort}`;
    if (result.resumed?.length) text += `; turned back on: ${result.resumed.join(', ')}`;
  } else {
    text = `${what}: ${result.why ?? result.result}`;
  }
  if (result.leftovers?.length) text += `; cleanup left: ${result.leftovers.join('; ')}`;
  return `${result.result.padEnd(7)}  ${text}`;
}

export interface CheckRequest {
  lane?: string | undefined;
  allLanes?: boolean | undefined;
  effort?: Effort | undefined;
  /** Only these tools' lanes. */
  tools?: readonly string[] | undefined;
}

/**
 * Starts the harness (settings, ledger, modification host, the local pipe for the runs' reports),
 * ends the runs a command that's gone left behind, and runs the check, printing a line per result
 * as it comes, or them all as JSON with `--json`. Ctrl+C or SIGTERM stops it: each run's turn is
 * killed with everything it started, the run ends `interrupted` with its token, and its task is
 * cleaned up (FR-11.11). Shared by `antctl check` and `init`'s step 3; without the daemon
 * (ADR-0027).
 */
export async function testLanes(
  ctx: Context,
  request: CheckRequest,
  settings?: Settings,
): Promise<CheckResult[]> {
  const use = settings ?? (await ctx.settings());
  return withCheckHarness(ctx, use, `${COMMAND} check`, (deps) => checkWith(ctx, request, deps));
}

/** Runs `run` with the harness started, stopped and cleaned up as a check is. */
export async function withCheckHarness<T>(
  ctx: Context,
  use: Settings,
  again: string,
  run: (deps: CheckDeps) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const unhook = ctx.io.signals?.((signal) => {
    ctx.io.stderr(`stopping (${signal}): ending the test tasks' runs and cleaning up\n`);
    stop.abort(signal);
  });
  try {
    const results = await withLedger(ctx, (ledger) =>
      withHost(
        ctx,
        async (host) => {
          await endLeftovers(ctx, ledger, 'check');
          return withDeps(ctx, use, ledger, host, stop.signal, run);
        },
        use,
      ),
    );
    if (stop.signal.aborted) {
      throw new AppError(`stopped (${String(stop.signal.reason)}) before the check finished`, {
        fix: `its runs ended interrupted; run \`${again}\` again`,
        exitCode: EXIT.interrupted,
      });
    }
    return results;
  } finally {
    unhook?.();
  }
}

/** What a test run needs, around `run`. */
async function withDeps<T>(
  ctx: Context,
  use: Settings,
  ledger: Ledger,
  host: ModHost,
  signal: AbortSignal,
  run: (deps: CheckDeps) => Promise<T>,
): Promise<T> {
  const core = ledger.as(coreCaller());
  const pipe = await PipeServer.start({ ledger: core });
  const loader = guardedLoader(ctx, ledger);
  // Every call to a part counted, and one that keeps failing switched off (ADR-0010 point 8).
  const upkeep = new ModUpkeep({
    ledger: core,
    home: ctx.home.dir,
    loader,
    rollbackAfter: () => use.modifications.rollbackAfter,
    log: (line) =>
      ctx.io.stderr(`note: ${line}
`),
  });
  upkeep.attach(host);
  // The test tasks' runtime, picked once for the check (ADR-0019, P07 point 0.3).
  const runtimes = new Runtimes({ env: ctx.io.env });
  try {
    const pick = await runtimes.pick(use);
    return await run({
      home: ctx.home.dir,
      homedir: ctx.io.homedir,
      env: ctx.io.env,
      settings: use,
      ledger: core,
      host,
      receiver: pipe,
      loader,
      // The assigner is who the ledger verified when it opened, not the environment's claim.
      caller: ledger.verifiedCaller,
      notice: (line) => ctx.io.stderr(`${line}\n`),
      signal,
      runtime: pick.runtime ?? undefined,
      runtimeDown: pick.runtime === null ? pick.why : undefined,
    });
  } finally {
    await upkeep.settled();
    host.observer = undefined;
    await pipe.stop();
    await runtimes.close();
  }
}

/** The check of the lanes, printing each result as it comes. */
async function checkWith(
  ctx: Context,
  request: CheckRequest,
  deps: CheckDeps,
): Promise<CheckResult[]> {
  const print = !ctx.json;
  const results = await runChecks(deps, {
    lane: request.lane,
    allLanes: request.allLanes,
    effort: request.effort,
    tools: request.tools,
    onPlan: (lanes) => {
      if (print && lanes.length > 0) {
        ctx.io.stdout(
          `testing ${lanes.length} lane(s) with a tiny test task: ${lanes.join(', ')}\n`,
        );
      }
    },
    onResult: (result) => {
      if (print) ctx.io.stdout(`${checkLine(result)}\n`);
    },
  });
  if (ctx.json) ctx.io.stdout(`${JSON.stringify(results, null, 2)}\n`);
  return results;
}

/** `3 passed, 1 failed, 1 skipped`. */
export function verdictCounts(results: readonly CheckResult[]): string {
  return (['passed', 'failed', 'skipped'] as const)
    .map((verdict) => [verdict, results.filter((r) => r.result === verdict).length] as const)
    .filter(([, n]) => n > 0)
    .map(([verdict, n]) => `${n} ${verdict}`)
    .join(', ');
}

// `antctl check` (P04 phase 9; FR-04.17, FR-15.16, FR-08.19, FR-08.23): the harness starts and
// each agent tool's cheapest testable lane gets a tiny test task, or the lane asked for, or every
// testable lane; one line per result. A passing test turns back on the tool's lanes an adapter
// failure paused; a failed one exits non-zero.
export const checkCommand: CommandSpec = {
  name: 'check',
  summary: `run ${PRODUCT_NAME}'s own checks: a tiny test task on each agent tool's cheapest model`,
  needsHome: true,
  configure(command) {
    command
      .option('--lane <lane>', 'test this lane, e.g. claude-code/sonnet')
      .option('--all-lanes', 'test every lane that can be tested')
      .option(
        '--tool <name>',
        "check one tool's adapter step by step, with two short turns of its cheapest model",
      )
      .option(
        '--effort <level>',
        `the effort the test asks for: ${EFFORTS.join(', ')} (default low)`,
      )
      .addHelpText(
        'after',
        `\n--tool says what works in an adapter, what is missing and how to fix it. It uses two short turns\nof the tool's cheapest model.\n\nExample:\n  ${COMMAND} check --tool my-tool`,
      );
  },
  async run(ctx, _args, options) {
    const lane = options.lane === undefined ? undefined : String(options.lane);
    const allLanes = options.allLanes === true;
    if (lane !== undefined && allLanes) {
      throw new UsageError('--lane and --all-lanes go one at a time', {
        fix: `use \`${COMMAND} check --lane <lane>\` or \`${COMMAND} check --all-lanes\``,
      });
    }
    const effort = options.effort;
    if (effort !== undefined && !isEffort(effort)) {
      throw new UsageError(`--effort ${String(effort)} isn't a level`, {
        fix: `use one of ${EFFORTS.join(', ')}`,
      });
    }
    if (options.tool !== undefined) {
      if (lane !== undefined || allLanes) {
        throw new UsageError("--tool can't go with --lane or --all-lanes", {
          fix: `use \`${COMMAND} check --tool <name>\` alone, with --effort if you want`,
        });
      }
      const { checkOneTool } = await import('./check-tool.js');
      await checkOneTool(ctx, String(options.tool), effort);
      return;
    }
    const results = await testLanes(ctx, { lane, allLanes, effort });
    if (results.length === 0) {
      if (!ctx.json) ctx.io.stdout(`no lanes in lanes.toml; \`${COMMAND} init\` adds them\n`);
      return;
    }
    const failed = results.filter((result) => result.result === 'failed').length;
    if (failed > 0) {
      throw new AppError(`check: ${verdictCounts(results)}`, {
        fix: 'see why on each line; fix it, then run the check again',
      });
    }
  },
};
