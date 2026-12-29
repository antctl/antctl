// `antctl check` and `init`'s step 3 (ADR-0017, ADR-0022, ADR-0025, ADR-0027; FR-04.17, FR-15.16,
// FR-08.19): the check task on one lane per agent tool, its cheapest testable lane as its adapter
// picks it, or on the lanes asked for, without the daemon. Each test is a task of kind `check`
// assigned by whoever ran the command, on its one lane, at `low` effort unless asked otherwise. The
// tests run side by side, at most `tool_start_rate` starts a minute on each tool, each to its end
// whatever another does. Each task is final right after its run (`done`, or given up as `failed`); its sessions then
// leave the tool and its folder goes. A passing test turns back on the tool's lanes an adapter
// failure paused. Stopped (Ctrl+C), no new test starts and each run ends `interrupted`.
import { addToolHint } from '../adapters/facts.js';
import { DetectPlanSchema, TestModelSchema } from '../adapters/contract.js';
import type { Caller } from '../cli/caller.js';
import { AppError, RefusedError } from '../errors.js';
import { HostCallError, callChecked } from '../host/client.js';
import { CHECK_EFFORT, type Effort } from '../lanes/effort.js';
import { clearAdapterPauses, pausedByAdapter } from '../lanes/healing.js';
import { readLanes, type Lane } from '../lanes/lanes-file.js';
import { cheapestFirst } from '../lanes/pick.js';
import { resolveLane } from '../lanes/resolve.js';
import {
  laneStateOf,
  type LaneStateRow,
  type Ledger,
  type PoolStateRow,
} from '../ledger/ledger.js';
import type { EndReason } from '../ledger/states.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { allowedEnvironment } from '../proc/env.js';
import { resolveProgram, type ResolvedProgram } from '../proc/resolve.js';
import { CHECK_CONTEXT, CHECK_PROMPT, checkPassed } from './check-task.js';
import { cleanUpTask } from './cleanup.js';
import { switchOff } from '../mods/upkeep.js';
import { localMinute } from '../ui/ago.js';
import { runTask, type RunOutcome, type RunnerDeps } from './runner.js';

const MINUTE = 60_000;

/** What the check needs: the runner's own, the adapters, and who asked for it. */
export interface CheckDeps extends RunnerDeps {
  loader: PartsLoader;
  /** Who ran the command, as the ledger verified it: the test tasks' assigner (ADR-0022). */
  caller: Caller;
  /** Waits `ms`; for tests of the start rate. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Why no test can start in the runtime asked for (a forced terminal manager that isn't running,
   * P07 point 0.3): each lane is skipped with it.
   */
  runtimeDown?: string | undefined;
}

export interface CheckOptions {
  /** Test only this lane. */
  lane?: string | undefined;
  /** Test every testable lane. */
  allLanes?: boolean | undefined;
  /** The effort asked for; `low` by default. */
  effort?: Effort | undefined;
  /** Test only these tools' lanes (init's test, on the tools you said you use: R05 M1). */
  tools?: readonly string[] | undefined;
  /**
   * The test task's prompt; the check prompt by default. It still passes only on the check's
   * report, so a prompt asks for that command last (a real-tool test asks for another first).
   */
  prompt?: string | undefined;
  /** Told which lanes are tested, before the first starts. */
  onPlan?: (lanes: readonly string[]) => void;
  /** Told each result as it comes. */
  onResult?: (result: CheckResult) => void;
}

export type Verdict = 'passed' | 'failed' | 'skipped';

/** One line of the check: a tested lane, or a tool none of whose lanes could be tested. */
export interface CheckResult {
  tool: string;
  /** The lane tested, or the one the skip is about; none when the tool has no lane at all. */
  lane: string | null;
  result: Verdict;
  why?: string;
  task?: string;
  run?: string;
  reason?: EndReason;
  ms?: number;
  effort?: Effort;
  effortUsed?: Effort | null;
  /** Lanes the pass turned back on (FR-08.19). */
  resumed?: string[];
  /** What the cleanup couldn't do. */
  leftovers?: string[];
}

/** A lane that may be tested, with its adapter and program. */
export interface Pick {
  name: string;
  lane: Lane;
  part: LoadedPart;
  program: ResolvedProgram;
}

/** Why a lane can't be tested now, or null when it can (ADR-0017). */
async function notTestable(
  ledger: Ledger,
  name: string,
  lane: Lane,
  state: LaneStateRow | undefined,
  pool: PoolStateRow | undefined,
  now: number,
): Promise<string | null> {
  switch (state?.state) {
    case undefined:
      return `lane not ready: not checked yet; run \`${COMMAND} doctor\``;
    case 'ready':
      return null;
    case 'disabled':
      return `lane not ready: disabled: its tool isn't installed or logged in, or its adapter fails; \`${COMMAND} doctor\` says how to fix it`;
    case 'paused': {
      // Paused only after an adapter failure, a test may clear it: the lane is what its other
      // facts say (FR-08.19).
      const rest = { ...state, pauses: [] };
      return (await pausedByAdapter(ledger, state))
        ? notTestable(ledger, name, lane, { ...rest, state: laneStateOf(rest) }, pool, now)
        : `lane not ready: paused with \`${COMMAND} lane pause\`; \`${COMMAND} lane resume ${name}\` turns it back on`;
    }
    case 'out-of-quota': {
      // Past the reset, the test is the pool's check (ADR-0030 point 6).
      const until = (pool?.state === 'out' ? pool.until : null) ?? state.until ?? null;
      if (until === null || Date.parse(until) <= now) return null;
      return `lane not ready: pool ${lane.pool} is out of quota until ${localMinute(until)}`;
    }
    case 'capped':
      return `lane not ready: capped, above ${lane.tool}'s cap; \`${COMMAND} lane cap ${lane.tool} all\` lifts it`;
  }
}

/** Waits so that at most `rate` tests of one tool start in any minute (`tool_start_rate`). */
function pacer(
  rate: number,
  clock: () => number,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): () => Promise<void> {
  const starts: number[] = [];
  let queue = Promise.resolve();
  return () => {
    queue = queue.then(async () => {
      for (;;) {
        // Stopped: no test waits for its turn to start.
        if (signal?.aborted) return;
        const now = clock();
        while (starts.length > 0 && now - starts[0]! >= MINUTE) starts.shift();
        if (starts.length < Math.max(1, Math.floor(rate))) break;
        await sleep(starts[0]! + MINUTE - now);
      }
      starts.push(clock());
    });
    return queue;
  };
}

/** Gives a check task up: a check never moves to another lane, so it's `failed` (ADR-0022). */
async function giveUp(assigner: Ledger, task: string, why: string): Promise<void> {
  for (;;) {
    const state = (await assigner.task(task))?.state;
    if (state === 'queued' || state === 'running') {
      await assigner.moveTask(task, 'awaiting-assigner', why);
    } else if (state === 'awaiting-assigner') {
      await assigner.moveTask(task, 'failed', `the check gave it up: ${why}`);
      return;
    } else {
      return;
    }
  }
}

/** Why a run that ended didn't pass the check, in words. */
function failedWhy(outcome: RunOutcome): string {
  if (outcome.reason === 'report' && outcome.report) {
    const { report, via } = outcome.report;
    if (via === 'output') {
      return `the report was only printed, not handed in with \`${COMMAND} report\``;
    }
    return `reported ${report.status}: ${report.summary}`;
  }
  const why = outcome.why ? `${outcome.reason}: ${outcome.why}` : outcome.reason;
  return outcome.paused || outcome.reason === 'adapter-failure'
    ? `${why}; the lane is paused until a test on it or another lane of its tool passes, or \`${COMMAND} lane resume\``
    : why;
}

/** True when `part` is an adapter of yours or a project's that takes a built-in adapter's place. */
async function overridesBuiltIn(loader: PartsLoader, part: LoadedPart): Promise<boolean> {
  if (part.layer.kind === 'built-in') return false;
  const name = part.manifest.overrides ?? part.manifest.name;
  const project = part.layer.kind === 'project' ? part.layer.project : undefined;
  const found = (await loader.effective('adapter', project)).get(name);
  return found?.part.dir === part.dir && found.shadows.some((one) => one.layer.kind === 'built-in');
}

/** What a test run asks and how it is judged, when not the check task's own. */
export interface LaneTest {
  prompt?: string | undefined;
  context?: string;
  nextMessage?: () => Promise<string | undefined>;
  passed?: (outcome: RunOutcome) => boolean;
  /** Told how the run ended, when there was one. */
  onOutcome?: (outcome: RunOutcome) => void;
  /** Told that the failure switched your override of a built-in adapter off. */
  onSwitchedOff?: (note: string) => void;
}

/** Runs the check task on `pick` and cleans up after it. */
export async function testLane(
  deps: CheckDeps,
  pick: Pick,
  effort: Effort,
  yours: Record<string, string>,
  test: LaneTest = {},
): Promise<CheckResult> {
  const { ledger, settings } = deps;
  const assigner = ledger.as(deps.caller);
  const result: CheckResult = { tool: pick.lane.tool, lane: pick.name, result: 'failed' };
  const task = await assigner.createTask({
    kind: 'check',
    title: `check ${pick.name}`,
    lane: pick.name,
  });
  result.task = task.id;
  const started = performance.now();
  let outcome: RunOutcome | undefined;
  try {
    outcome = await runTask(deps, {
      task,
      kind: 'check',
      lane: {
        name: pick.name,
        tool: pick.lane.tool,
        model: pick.lane.model,
        pool: pick.lane.pool,
        efforts: pick.lane.efforts,
      },
      effort,
      part: pick.part,
      program: pick.program,
      why: `${COMMAND} check`,
      prompt: test.prompt ?? CHECK_PROMPT,
      context: test.context ?? CHECK_CONTEXT,
      ...(test.nextMessage ? { nextMessage: test.nextMessage } : {}),
      goal: 'check',
      timeoutMs: settings.runs.checkTurnTimeoutMs,
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    // The pool's own check found it still out: the lane isn't ready after all.
    result.result = error instanceof RefusedError ? 'skipped' : 'failed';
    // Its words are the ledger's too, with the time in UTC; here it is on your own clock.
    const said = error.message.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, localMinute);
    result.why = error instanceof RefusedError ? `lane not ready: ${said}` : said;
  } finally {
    result.ms = Math.round(performance.now() - started);
    const why = outcome?.why ?? result.why ?? 'the check failed';
    if (outcome?.taskState !== 'done') await giveUp(assigner, task.id, why);
    // A run that ended after a throw is cleaned up too, its session included.
    const runs = outcome ? [{ spec: outcome.spec, toolEnv: outcome.toolEnv }] : [];
    const cleaned = await cleanUpTask(
      { home: deps.home, host: deps.host, env: yours },
      task.id,
      runs,
      pick.part,
      pick.program,
    );
    if (cleaned.problems.length > 0) result.leftovers = cleaned.problems;
  }
  if (!outcome) return result;
  // An error nobody planned for still fails the test, once its run ended and was cleaned up.
  if (outcome.error !== undefined && !(outcome.error instanceof AppError)) throw outcome.error;
  result.run = outcome.run.id;
  result.reason = outcome.reason;
  result.effort = effort;
  result.effortUsed = outcome.run.effortUsed;
  test.onOutcome?.(outcome);
  if (deps.signal?.aborted && outcome.reason === 'interrupted') {
    // Not tested: the check was stopped (FR-11.11).
    result.result = 'skipped';
    result.why = `the check was stopped; the run ended interrupted`;
  } else if ((test.passed ?? checkPassed)(outcome)) {
    result.result = 'passed';
    const resumed = await clearAdapterPauses(ledger, deps.home, pick.lane.tool, pick.name);
    if (resumed.length > 0) result.resumed = resumed;
  } else if (outcome.reason === 'out-of-quota') {
    // The tool works; its quota is used up, so the lane isn't ready until the reset.
    result.result = 'skipped';
    const pool = (await ledger.poolStates()).get(pick.lane.pool);
    const until = pool?.state === 'out' && pool.until ? ` until ${localMinute(pool.until)}` : '';
    result.why = `lane not ready: it hit its limit (${outcome.why ?? 'out of quota'}); pool ${pick.lane.pool} is out of quota${until}`;
  } else {
    result.why = failedWhy(outcome);
    // An adapter failure through your override of a built-in adapter switches it off at once, and
    // the built-in one is used again (FR-04.16, ADR-0010 point 8); a missing network, login or
    // quota counts against no part.
    if (outcome.reason === 'adapter-failure' && (await overridesBuiltIn(deps.loader, pick.part))) {
      const off = await switchOff(
        {
          ledger,
          home: deps.home,
          loader: deps.loader,
          log: (line) => deps.notice?.(`note: ${line}`),
        },
        pick.part,
        {
          why: `\`${COMMAND} check\` failed with an adapter failure through it: ${outcome.why ?? 'adapter-failure'}`,
          errors: [outcome.why ?? 'adapter-failure'],
        },
      );
      if (off) {
        const note = `your adapter ${pick.part.manifest.name} was switched off, and the built-in one is used again`;
        result.why += `; ${note}`;
        test.onSwitchedOff?.(note);
      }
    }
  }
  return result;
}

/** The program and adapter of `tool`, or why it can't be tested. */
export async function toolOf(
  deps: CheckDeps,
  tool: string,
  yours: Record<string, string>,
): Promise<{ part: LoadedPart; program: ResolvedProgram } | { why: string; failed: boolean }> {
  const resolution = await deps.loader.resolve('adapter', tool);
  if (!resolution) {
    return {
      why: `there's no adapter named "${tool}"; \`${COMMAND} mods\` lists them`,
      failed: true,
    };
  }
  try {
    const plan = await callChecked(deps.host, resolution.part, 'detect', [], DetectPlanSchema);
    const program = resolveProgram(plan.program, yours);
    if (!program) {
      return {
        why: `lane not ready: ${plan.program.command} isn't found; \`${COMMAND} doctor\` says how to fix it`,
        failed: false,
      };
    }
    return { part: resolution.part, program };
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    // A call cut off with the modification host, or one that lacks something outside the adapter,
    // isn't the adapter's failure (ADR-0010).
    return error.code === 'cut-off' || error.code === 'unavailable'
      ? { why: `lane not ready: ${error.message}`, failed: false }
      : { why: `its adapter failed: ${error.message}`, failed: true };
  }
}

/**
 * Picks the lanes to test and runs the check task on each (FR-04.17, FR-15.16): one per agent tool
 * by default, `lane` alone, or every testable lane with `allLanes`. Returns one result per tested
 * lane, and one per tool with nothing tested.
 */
export async function runChecks(
  deps: CheckDeps,
  options: CheckOptions = {},
): Promise<CheckResult[]> {
  const { ledger } = deps;
  const clock = deps.clock ?? Date.now;
  const { file } = await readLanes(deps.home);
  if (options.lane !== undefined)
    options = { ...options, lane: resolveLane(file.lanes, options.lane) };
  if (options.lane !== undefined && !(options.lane in file.lanes)) {
    throw new AppError(`there's no lane named "${options.lane}" in lanes.toml`, {
      fix: `see the lanes with \`${COMMAND} status\`${addToolHint(options.lane)}`,
    });
  }
  const states = await ledger.laneStates();
  const pools = await ledger.poolStates();
  const yours = allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env);
  const now = clock();

  // Each tool's lanes, in lanes.toml's order; tools by name.
  const byTool = new Map<string, [string, Lane][]>();
  for (const [name, lane] of Object.entries(file.lanes)) {
    if (options.lane !== undefined && name !== options.lane) continue;
    if (options.tools !== undefined && !options.tools.includes(lane.tool)) continue;
    byTool.set(lane.tool, [...(byTool.get(lane.tool) ?? []), [name, lane]]);
  }
  const results: CheckResult[] = [];
  const report = (result: CheckResult): void => {
    results.push(result);
    options.onResult?.(result);
  };
  const picks: Pick[] = [];
  for (const tool of [...byTool.keys()].sort()) {
    const lanes = byTool.get(tool)!;
    const testable: [string, Lane][] = [];
    const whys: { name: string; why: string }[] = [];
    for (const [name, lane] of lanes) {
      const why = await notTestable(
        ledger,
        name,
        lane,
        states.get(name),
        pools.get(lane.pool),
        now,
      );
      if (why === null) testable.push([name, lane]);
      else whys.push({ name, why });
    }
    if (testable.length === 0) {
      // The skip names a lane out of quota first, since it comes back by itself.
      const shown = whys.find((w) => w.why.includes('out of quota')) ?? whys[0]!;
      report({ tool, lane: shown.name, result: 'skipped', why: shown.why });
      continue;
    }
    const found = await toolOf(deps, tool, yours);
    if ('why' in found) {
      report({
        tool,
        lane: testable[0]![0],
        result: found.failed ? 'failed' : 'skipped',
        why: found.why,
      });
      continue;
    }
    let chosen = testable;
    if (!options.allLanes && options.lane === undefined) {
      const cheap = cheapestFirst(testable);
      let model: string | null = null;
      try {
        const models = cheap.map(([, lane]) => lane.model);
        model = await callChecked(deps.host, found.part, 'testModel', [models], TestModelSchema);
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
      }
      chosen = [cheap.find(([, lane]) => lane.model === model) ?? cheap[0]!];
    }
    for (const [name, lane] of chosen) picks.push({ name, lane, ...found });
  }

  options.onPlan?.(picks.map((pick) => pick.name));
  const pacers = new Map<string, () => Promise<void>>();
  const paced = (tool: string): Promise<void> => {
    let own = pacers.get(tool);
    if (!own) {
      own = pacer(
        deps.settings.runs.toolStartRate,
        clock,
        deps.sleep ?? stoppableSleep(deps),
        deps.signal,
      );
      pacers.set(tool, own);
    }
    return own();
  };
  const effort = options.effort ?? CHECK_EFFORT;
  // Every test runs to its end whatever another does: a throw is that lane's own failed line,
  // and never stops the others or the harness under them (FR-04.17).
  await Promise.allSettled(
    picks.map(async (pick) => {
      if (deps.runtimeDown !== undefined) {
        report({ tool: pick.lane.tool, lane: pick.name, result: 'skipped', why: deps.runtimeDown });
        return;
      }
      await paced(pick.lane.tool);
      if (deps.signal?.aborted) {
        report({
          tool: pick.lane.tool,
          lane: pick.name,
          result: 'skipped',
          why: 'the check was stopped before this test started',
        });
        return;
      }
      try {
        report(await testLane(deps, pick, effort, yours, { prompt: options.prompt }));
      } catch (error) {
        report({
          tool: pick.lane.tool,
          lane: pick.name,
          result: 'failed',
          why: `the test failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }),
  );
  return results;
}

/** Waits `ms`, or less when the check is stopped meanwhile. */
function stoppableSleep(deps: CheckDeps): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        deps.signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      deps.signal?.addEventListener('abort', done, { once: true });
      if (deps.signal?.aborted) done();
    });
}
