// Detecting agent tools through their adapters (ADR-0017, FR-15.09): the adapter's `detect()` says
// which program and commands; the harness finds the program and runs the commands (no shell, the
// allow-listed environment, a time limit each); the adapter's parser reads their output in the
// modification host; every result is checked against the contract before it's used. Nothing here
// calls a model or writes into a tool's folders: the commands are the adapter's read-only checks.
import { tmpdir } from 'node:os';
import type { ModHost } from '../host/client.js';
import { HostCallError, callChecked } from '../host/client.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { layerLabel } from '../mods/loader.js';
import { instructionFilesOf, webToolsOff } from '../mods/manifest.js';
import { allowedEnvironment } from '../proc/env.js';
import { COMMAND } from '../name.js';
import { resolveProgram } from '../proc/resolve.js';
import { runProgram } from '../proc/run.js';
import {
  ADAPTER_FUNCTIONS,
  DetectPlanSchema,
  DetectResultSchema,
  MOST_MISSED,
  REQUIRED_FUNCTIONS,
  SupportsSchema,
  type CommandOutput,
  type DetectInput,
  type DetectPlan,
  type ModelInfo,
  type PoolInfo,
  type ToolStatus,
} from './contract.js';
import { findToolHistory, type HistoryState } from '../tool-history/history.js';
import { sampleSpec, takeOverCommandOf } from './takeover.js';

/** A command's time limit when its adapter gives none (may change). */
export const DEFAULT_DETECT_TIMEOUT_MS = 30_000;

/** What doctor and init learn about one agent tool. */
export interface ToolReport {
  /** The adapter's name: a lane's `tool`. */
  tool: string;
  /** The agent tool's name, from the adapter's manifest. */
  label: string;
  /** Where the adapter comes from. */
  source: string;
  /** `error`: the adapter itself failed, or its answer broke the contract. */
  status: ToolStatus | 'error';
  version?: string;
  /** The program found, and what led to it. */
  program?: string;
  models: ModelInfo[];
  pools: PoolInfo[];
  fix?: string;
  skipped?: { count: number; note: string };
  /** Its adapter has no way to look whether it is logged in: `ready` says only that it's there. */
  loginUnchecked?: true;
  /** Why its models may be short: its model list didn't answer (R05 m4). */
  partial?: string;
  /** What went wrong, for `error`. */
  message?: string;
  /** The functions every adapter needs that this one lacks; then nothing of it was run. */
  lacks?: string[];
  /** The most missed optional functions its adapter lacks, and what the tool can't do without each. */
  without?: { fn: string; means: string }[];
  ms: number;
  /**
   * The repo instruction files its tool loads of its own accord, when its adapter can't turn that
   * off (FR-08.25): runs on it get their text twice.
   */
  loadsInstructionFiles?: string[];
  /**
   * For a ready tool: why its terminal can't be taken over by hand, when its adapter has no
   * take-over command (ADR-0019, P07 point 0.9).
   */
  noTakeOver?: string;
  /** For a ready tool: the kinds of ability need its adapter can turn on (FR-08.16). */
  supports?: string[];
  /** Its tool's own web tools can't be turned off (P08 point 0.4): its runs are `external`. */
  webAlwaysOn?: true;
  /** Its history source for the folder asked about (FR-08.26), as counts: no session's text. */
  history?: HistorySummary;
}

/** A tool's history source for one folder, for doctor (FR-08.26). */
export interface HistorySummary {
  state: HistoryState;
  note?: string;
  /** Where the tool keeps its history, the ones that exist. */
  roots: string[];
  folder: string;
  /** The folder's sessions in the window, and the tool's own files for it. */
  sessions: number;
  files: number;
  unreadable: number;
}

export interface DetectOptions {
  host: ModHost;
  /** Your environment; commands get only the allow-listed part of it, plus the adapter's own. */
  env: NodeJS.ProcessEnv;
  baseEnvironment: readonly string[];
  /** The folder the commands run in (default: the OS temp folder, so no project is involved). */
  cwd?: string;
  /**
   * Also find each tool's history source for this folder (FR-08.26), counting its sessions that
   * ended after `historyFrom`. Only reads.
   */
  historyFolder?: string;
  historyFrom?: Date;
  /** When aborted, the tool's commands are killed and no further call into the adapter is made. */
  signal?: AbortSignal;
}

/** The tool's history source for `options.historyFolder`, as counts. */
async function historySummary(
  name: string,
  part: LoadedPart,
  options: DetectOptions & { historyFolder: string },
): Promise<HistorySummary> {
  const history = await findToolHistory(name, part, {
    host: options.host,
    env: options.env,
    folder: options.historyFolder,
    ...(options.historyFrom ? { from: options.historyFrom } : {}),
  });
  return {
    state: history.state,
    ...(history.note !== undefined ? { note: history.note } : {}),
    roots: history.roots,
    folder: options.historyFolder,
    sessions: history.sessions.length,
    files: history.files.length,
    unreadable: history.unreadable.length,
  };
}

function withCwd(vars: Record<string, string> | undefined, cwd: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars ?? {}))
    out[name] = value.split('${cwd}').join(cwd);
  return out;
}

async function runCommands(
  plan: DetectPlan,
  program: { program: string; prefix: string[] },
  options: DetectOptions,
): Promise<Record<string, CommandOutput>> {
  const cwd = options.cwd ?? tmpdir();
  const base = allowedEnvironment(options.baseEnvironment, options.env);
  const outputs = await Promise.all(
    plan.commands.map(async (command) => {
      const env = { ...base, ...withCwd(plan.env, cwd), ...withCwd(command.env, cwd) };
      const once = () =>
        runProgram({
          program: program.program,
          args: [...program.prefix, ...command.args],
          env,
          cwd,
          ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
          timeoutMs:
            command.timeoutSeconds === undefined
              ? DEFAULT_DETECT_TIMEOUT_MS
              : Math.round(command.timeoutSeconds * 1000),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      // A command that timed out runs once more (R05 m4): a tool's first start after a reboot or
      // an update can be slow, and a missed model list would leave its lanes out.
      let result = await once();
      if (result.timedOut && !options.signal?.aborted) result = await once();
      return [command.id, result] as const;
    }),
  );
  return Object.fromEntries(outputs);
}

/** Detects the tool of one adapter part. Never throws: an adapter's failure is its report. */
export async function detectTool(
  name: string,
  part: LoadedPart,
  options: DetectOptions,
): Promise<ToolReport> {
  const started = performance.now();
  const label = String(
    (part.manifest.sections.adapter as { tool?: unknown } | undefined)?.tool ?? name,
  );
  const report: ToolReport = {
    tool: name,
    label,
    source: layerLabel(part.layer),
    status: 'error',
    models: [],
    pools: [],
    ms: 0,
  };
  const instructions = instructionFilesOf(part.manifest);
  if (!instructions.skipped && instructions.names.length > 0) {
    report.loadsInstructionFiles = instructions.names;
  }
  /** A call after an abort would start the host again. */
  const stopped = (): void => {
    if (!options.signal?.aborted) return;
    throw new HostCallError('cut-off', `${name}: it was stopped`, name);
  };
  /** The tool through its adapter's functions, filled into `report`. */
  const detect = async (): Promise<void> => {
    stopped();
    const has = new Set(await options.host.functions(part));
    const lacks = REQUIRED_FUNCTIONS.filter((fn) => !has.has(fn));
    if (lacks.length > 0) {
      report.lacks = lacks;
      report.message = `its adapter lacks ${lacks.join(', ')}, which every adapter needs`;
      report.fix = `\`${COMMAND} check --tool ${name}\` shows all that's missing`;
      return;
    }
    const without = MOST_MISSED.flatMap((fn) => {
      const one = ADAPTER_FUNCTIONS[fn];
      return 'without' in one && !has.has(fn) ? [{ fn, means: one.without }] : [];
    });
    if (without.length > 0) report.without = without;
    stopped();
    const plan = await callChecked(options.host, part, 'detect', [], DetectPlanSchema);
    const base = allowedEnvironment(options.baseEnvironment, options.env);
    const program = resolveProgram(plan.program, base);
    let input: DetectInput = { found: false };
    if (program) {
      // A tool started by node is its script, not node.
      report.program = program.prefix[0] ?? program.program;
      input = {
        found: true,
        program: program.program,
        outputs: await runCommands(plan, program, options),
      };
    }
    stopped();
    const result = await callChecked(
      options.host,
      part,
      'parseDetect',
      [input],
      DetectResultSchema,
    );
    report.status = result.status;
    report.models = result.models;
    report.pools = result.pools;
    if (result.version !== undefined) report.version = result.version;
    if (result.fix !== undefined) report.fix = result.fix;
    if (result.skipped !== undefined) report.skipped = result.skipped;
    if (result.partial !== undefined) report.partial = result.partial;
    if (result.status === 'ready' && result.loginUnchecked) report.loginUnchecked = true;
    if (!program && result.status !== 'not-installed') {
      report.status = 'error';
      report.message = `the adapter says ${result.status}, but its program wasn't found`;
    }
    if (report.status === 'ready') {
      stopped();
      const spec = sampleSpec(result.models[0]?.model ?? 'model');
      const takeOver = await takeOverCommandOf(options.host, part, spec, 'session');
      stopped();
      if ('none' in takeOver) report.noTakeOver = takeOver.none;
      report.supports = await callChecked(options.host, part, 'supports', [], SupportsSchema);
      if (!webToolsOff(part.manifest)) report.webAlwaysOn = true;
    }
  };
  try {
    await detect();
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    report.status = 'error';
    report.message = error.message;
  }
  // A tool's history is there whether or not the tool is installed now (ADR-0034 point 2).
  if (options.historyFolder !== undefined) {
    report.history = await historySummary(name, part, {
      ...options,
      historyFolder: options.historyFolder,
    });
  }
  report.ms = Math.round(performance.now() - started);
  return report;
}

/** Detects every agent tool that has an adapter, all at once, in adapter-name order. */
export async function detectTools(
  loader: PartsLoader,
  options: DetectOptions,
): Promise<ToolReport[]> {
  const adapters = [...(await loader.effective('adapter'))].sort(([a], [b]) => a.localeCompare(b));
  return Promise.all(
    adapters.map(([name, resolution]) => detectTool(name, resolution.part, options)),
  );
}
