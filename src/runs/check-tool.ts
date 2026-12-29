// `antctl check --tool`: one agent tool's adapter, step by step, up to two turns of a real run, so
// whoever wrote it sees what works, what is missing and how to fix it. The run itself, its clean-up
// and what a pass or a failure does to lanes are the check's own (`testLane`).
import { detectTool, type ToolReport } from '../adapters/detect.js';
import {
  ADAPTER_FUNCTIONS,
  DetectPlanSchema,
  MOST_MISSED,
  PermissionFlagsSchema,
  REQUIRED_FUNCTIONS,
  TOOL_LEVELS,
  TestModelSchema,
  TurnCommandSchema,
} from '../adapters/contract.js';
import { holds, sampleSpec } from '../adapters/takeover.js';
import { redactionNotices } from '../cli/open.js';
import { HostCallError, callChecked } from '../host/client.js';
import type { Effort } from '../lanes/effort.js';
import { cheapestFirst } from '../lanes/pick.js';
import { laneName } from '../lanes/apply.js';
import { readLanes, type Lane } from '../lanes/lanes-file.js';
import { upkeepLanes } from '../lanes/upkeep.js';
import type { LaneStateRow, PoolStateRow } from '../ledger/ledger.js';
import { layerLabel, type LoadedPart } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { allowedEnvironment } from '../proc/env.js';
import { shellWord } from '../sync/proposals.js';
import {
  TOOL_CHECK_CONTEXT,
  TOOL_CHECK_NEXT,
  checkWord,
  toolCheckPassed,
  toolCheckPrompt,
} from './check-task.js';
import { localMinute } from '../ui/ago.js';
import { testLane, toolOf, type CheckDeps, type CheckResult } from './check.js';
import { readRunLog } from './logs.js';
import type { RunOutcome } from './runner.js';

export type StepResult = 'ok' | 'failed' | 'note' | 'warning' | 'not-tried';

/** One line of the check; `fix` may hold several lines. */
export interface ToolStep {
  step: string;
  result: StepResult;
  text: string;
  fix?: string;
}

export interface ToolCheck {
  tool: string;
  result: 'passed' | 'failed' | 'not-tried';
  steps: ToolStep[];
}

const DETECTED = ['found', 'logged in', 'models'];
const ASKED = ["don't ask"];
const TURNS = ['first turn', 'second turn', 'report'];

/** How many of the tool's last printed lines a failure shows, and how long each may be. */
const TAIL_LINES = 5;
const TAIL_CHARS = 200;

type Say = (step: string, result: StepResult, text: string, fix?: string) => void;

const slashed = (file: string): string => file.replaceAll('\\', '/');

/** Says each of `steps` wasn't tried. */
function skip(say: Say, steps: readonly string[], why: string): void {
  for (const step of steps) say(step, 'not-tried', why);
}

/** The adapter's functions; false when a step after them can't be tried. */
async function functions(deps: CheckDeps, part: LoadedPart, say: Say): Promise<boolean> {
  let has: Set<string>;
  try {
    has = new Set(await deps.host.functions(part));
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    say('functions', 'failed', error.message, `fix the code in ${slashed(part.dir)}`);
    return false;
  }
  const lacks = REQUIRED_FUNCTIONS.filter((fn) => !has.has(fn));
  if (lacks.length > 0) {
    say(
      'functions',
      'failed',
      `missing: ${lacks.join(', ')}`,
      `export ${lacks.length === 1 ? 'it' : 'them'} from the adapter's code in ${slashed(part.dir)}`,
    );
  } else {
    say('functions', 'ok', `all ${REQUIRED_FUNCTIONS.length} required`);
  }
  for (const fn of MOST_MISSED) {
    const one = ADAPTER_FUNCTIONS[fn];
    if ('without' in one && !has.has(fn)) say('functions', 'note', `without ${fn}: ${one.without}`);
  }
  return lacks.length === 0;
}

/** The `found` and `logged in` steps; true when the tool is ready. */
async function ready(
  deps: CheckDeps,
  part: LoadedPart,
  report: ToolReport,
  say: Say,
): Promise<boolean> {
  const code = `fix detect or parseDetect in ${slashed(part.dir)}`;
  const found = report.program
    ? `${slashed(report.program)}${report.version ? `, version ${report.version}` : ''}`
    : undefined;
  if (report.status === 'ready') {
    say('found', 'ok', found!);
    if (report.loginUnchecked) {
      say('logged in', 'note', "its adapter doesn't look (LOGIN_ARGS): the first turn shows it");
    } else say('logged in', 'ok', '');
    return true;
  }
  if (report.status === 'not-logged-in') {
    say('found', 'ok', found ?? 'its program');
    say('logged in', 'failed', 'not logged in', report.fix ?? 'log in to it, then check again');
    skip(say, ['models'], 'it needs a login');
    return false;
  }
  if (report.status === 'not-installed') {
    let command = 'its program';
    try {
      const plan = await callChecked(deps.host, part, 'detect', [], DetectPlanSchema);
      command = plan.program.command;
    } catch (error) {
      if (!(error instanceof HostCallError)) throw error;
    }
    say(
      'found',
      'failed',
      report.program ? `not installed (${found})` : `${command} wasn't found`,
      [
        report.fix ?? `install it, or fix the program that detect() names in ${slashed(part.dir)}`,
        ...(process.platform === 'win32' && !report.program
          ? [
              `${COMMAND} starts programs without a shell: an .exe or a command that npm installed, not a .cmd or .ps1 written by hand`,
            ]
          : []),
      ].join('\n'),
    );
    skip(say, ['logged in', 'models'], "the program wasn't found");
    return false;
  }
  const why = report.message ?? 'no reason given';
  if (found) {
    say('found', 'ok', found);
    say('logged in', 'failed', why, code);
    skip(say, ['models'], 'the adapter failed');
  } else {
    say('found', 'failed', why, code);
    skip(say, ['logged in', 'models'], 'the adapter failed');
  }
  return false;
}

/** The `models` step: a lane for each in lanes.toml; the ones there, or none when it failed. */
async function models(
  deps: CheckDeps,
  part: LoadedPart,
  report: ToolReport,
  say: Say,
): Promise<[string, Lane][] | undefined> {
  if (report.models.length === 0) {
    say(
      'models',
      'failed',
      report.partial ?? 'parseDetect returned no model',
      report.partial === undefined
        ? `it must return at least one for a ready tool: fix it in ${slashed(part.dir)}`
        : `run \`${COMMAND} check --tool ${report.tool}\` again after that`,
    );
    return undefined;
  }
  const upkeep = await upkeepLanes(deps.ledger, deps.home, [report], { only: [report.tool] });
  for (const line of redactionNotices(upkeep.recorded)) deps.notice?.(line);
  if (upkeep.error) {
    say('models', 'failed', upkeep.error.message, upkeep.error.fix);
    return undefined;
  }
  const names = report.models.map((model) => laneName(report.tool, model.model));
  const added = upkeep.added.map((lane) => lane.name);
  const { file } = await readLanes(deps.home);
  const lanes = Object.entries(file.lanes).filter(
    ([, lane]) =>
      lane.tool === report.tool && report.models.some((model) => model.model === lane.model),
  );
  if (lanes.length === 0) {
    say(
      'models',
      'failed',
      `${names.join(', ')} couldn't be added to lanes.toml`,
      upkeep.busy
        ? 'another process is recording file history: check again in a moment'
        : undefined,
    );
    return undefined;
  }
  say(
    'models',
    'ok',
    `${names.length}: ${names.join(', ')}${added.length > 0 ? ` (added to lanes.toml: ${added.join(', ')})` : ''}`,
  );
  return lanes;
}

/** The "don't ask" flags in force, in words; undefined when the adapter couldn't say. */
async function flagsInForce(
  deps: CheckDeps,
  part: LoadedPart,
  tool: string,
  say: Say,
): Promise<string | undefined> {
  const yours = await deps.ledger.toolFlags(tool);
  let own: readonly string[];
  try {
    // Asked for also when yours hold: every turn asks for them.
    own = await callChecked(deps.host, part, 'permissionFlags', [], PermissionFlagsSchema);
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    say("don't ask", 'failed', error.message, `fix permissionFlags in ${slashed(part.dir)}`);
    return undefined;
  }
  const flags = yours ?? own;
  if (flags.length === 0) {
    return yours
      ? `none (yours, set with \`${COMMAND} lane flags\`): the tool may ask`
      : 'none in its adapter: fine for a tool that never asks; any other may ask';
  }
  const whose = yours ? `yours, set with \`${COMMAND} lane flags\`` : "its adapter's own";
  return `${flags.map(shellWord).join(' ')} (${whose})`;
}

/**
 * Says at which tool levels below `full` your flags don't reach the tool. That's no failure: an
 * adapter may keep the tool from asking by other means there, as Codex's does with its sandbox.
 */
async function flagsBelowFull(
  deps: CheckDeps,
  part: LoadedPart,
  tool: string,
  lane: Lane,
  say: Say,
): Promise<void> {
  const yours = await deps.ledger.toolFlags(tool);
  if (yours === undefined || yours.length === 0) return;
  const without: string[] = [];
  for (const level of TOOL_LEVELS) {
    if (level === 'full') continue;
    const spec = {
      ...sampleSpec(lane.model),
      lane: laneName(tool, lane.model),
      tools: level,
      dontAskFlags: yours,
    };
    try {
      const command = await callChecked(deps.host, part, 'startCommand', [spec], TurnCommandSchema);
      if (!holds(command.args, yours)) without.push(level);
    } catch (error) {
      // The turns show what is wrong with it.
      if (!(error instanceof HostCallError)) throw error;
      return;
    }
  }
  if (without.length === 0) return;
  say(
    "don't ask",
    'note',
    `your flags aren't passed at the tool level${without.length === 1 ? '' : 's'} ${without.join(', ')}: fine when the adapter keeps the tool from asking there in another way, such as a sandbox; else it must use \`run.dontAskFlags\` there too`,
  );
}

/** Why `lane` gets no turn now, with what lifts it; undefined when it may have one. */
function blocked(
  name: string,
  lane: Lane,
  state: LaneStateRow | undefined,
  pool: PoolStateRow | undefined,
  now: number,
): string | undefined {
  if (state?.pauses.includes('you')) {
    return `${name} is paused by you (\`${COMMAND} lane resume ${name}\` turns it on)`;
  }
  if (state?.capped) {
    return `${name} is capped (\`${COMMAND} lane cap ${lane.tool} all\` lifts it)`;
  }
  const until =
    (pool?.state === 'out' ? pool.until : null) ??
    (state?.quota === 'out' ? state.until : null) ??
    null;
  if (until !== null && Date.parse(until) > now) {
    return `${name}: pool ${lane.pool} is out of quota (it comes back at ${localMinute(until)})`;
  }
  return undefined;
}

/** The last lines the tool printed in a run, as the run's log keeps them: secrets hidden. */
function printedTail(deps: CheckDeps, run: string): string[] {
  return readRunLog(deps.home, 'check', run, 'full')
    .entries.map((entry) => String(entry.line ?? '').trim())
    .filter((line) => line !== '')
    .slice(-TAIL_LINES)
    .map((line) => (line.length > TAIL_CHARS ? `${line.slice(0, TAIL_CHARS)}...` : line));
}

/** How to look into a run that failed: what the tool printed last, and the command for more. */
function lookInto(
  deps: CheckDeps,
  result: CheckResult,
  outcome: RunOutcome | undefined,
  first?: string,
): string {
  const lines = first === undefined ? [] : [first];
  if (result.run !== undefined) {
    const tail = printedTail(deps, result.run);
    if (tail.length > 0) lines.push('the tool printed last:', ...tail.map((line) => `  ${line}`));
    else lines.push('the tool printed nothing');
  }
  if (result.task !== undefined) {
    lines.push(`\`${COMMAND} watch ${result.task} --full --last 50\` shows more`);
  }
  if (outcome?.paused) {
    lines.push(
      `its model is paused until a check of the tool passes, or \`${COMMAND} lane resume\``,
    );
  }
  return lines.join('\n');
}

/** The one run of two turns, and its three steps with the `don't ask` one before them. */
async function turns(
  deps: CheckDeps,
  part: LoadedPart,
  name: string,
  lane: Lane,
  flags: string,
  effort: Effort,
  say: Say,
  unchecked: boolean,
): Promise<void> {
  const tool = lane.tool;
  const yours = allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env);
  const found = await toolOf(deps, tool, yours);
  if ('why' in found) {
    say("don't ask", 'ok', flags);
    say('first turn', 'failed', found.why);
    skip(say, ['second turn', 'report'], 'it needs the first turn');
    return;
  }
  const word = checkWord();
  const started = performance.now();
  let asked = false;
  let outcome: RunOutcome | undefined;
  let switchedOff: string | undefined;
  const opened = (): void => {
    say("don't ask", 'ok', flags);
    const seconds = Math.max(1, Math.round((performance.now() - started) / 1000));
    say('first turn', 'ok', `${name} answered in ${seconds} s`);
  };
  const result = await testLane(deps, { name, lane, ...found }, effort, yours, {
    prompt: toolCheckPrompt(word),
    context: TOOL_CHECK_CONTEXT,
    nextMessage: () => {
      if (asked) return Promise.resolve(undefined);
      asked = true;
      opened();
      return Promise.resolve(TOOL_CHECK_NEXT);
    },
    passed: (one) => toolCheckPassed(one, word),
    onOutcome: (one) => (outcome = one),
    onSwitchedOff: (note) => (switchedOff = note),
  });
  judge(deps, part, word, asked, outcome, result, flags, opened, say, unchecked);
  if (switchedOff !== undefined) say('adapter', 'note', switchedOff);
  if (result.resumed?.length) say('models', 'note', `turned back on: ${result.resumed.join(', ')}`);
  if (result.leftovers?.length) {
    say('cleanup', 'note', `left behind: ${result.leftovers.join('; ')}`);
  }
}

/** The turns' lines from how the run ended. */
function judge(
  deps: CheckDeps,
  part: LoadedPart,
  word: string,
  asked: boolean,
  outcome: RunOutcome | undefined,
  result: CheckResult,
  flags: string,
  opened: () => void,
  say: Say,
  unchecked: boolean,
): void {
  const code = slashed(part.dir);
  // No turn ran, or none that counts: the pool is out, the runtime is down, or it was stopped.
  if (result.result === 'skipped') {
    if (!asked) say("don't ask", 'ok', flags);
    skip(say, asked ? ['second turn', 'report'] : TURNS, result.why ?? 'it was skipped');
    return;
  }
  const why = outcome?.why ?? result.why ?? 'the run failed';
  if (/"don't ask" flags|still passes its own flags/.test(why)) {
    say("don't ask", 'failed', why, `put them in the arguments of each turn's command, in ${code}`);
    skip(say, asked ? ['second turn', 'report'] : TURNS, 'it needs the flags');
    return;
  }
  const report = outcome?.reason === 'report' ? outcome.report : undefined;
  // The report came before the second turn was asked for.
  const early = report !== undefined && outcome!.turns < 2;
  if (!asked) {
    if (early) opened();
    else {
      say("don't ask", 'ok', flags);
      const hint =
        unchecked && outcome?.failure !== 'login'
          ? 'nobody looked whether it is logged in: try it by hand, and log in if it asks'
          : undefined;
      say('first turn', 'failed', why, lookInto(deps, result, outcome, hint));
      skip(say, ['second turn', 'report'], 'it needs the first turn');
      return;
    }
  }
  if (!report) {
    say('second turn', 'failed', why, lookInto(deps, result, outcome));
    skip(say, ['report'], 'it needs the second turn');
    return;
  }
  const { status, summary } = report.report;
  const knew = summary.toLowerCase().includes(word);
  const said = status === 'done' ? '' : ` (it reported ${status}: ${summary})`;
  if (early) {
    say(
      'second turn',
      'failed',
      `the report came in the first turn, so the session wasn't proven${said}`,
      lookInto(deps, result, outcome, 'check again: the first turn asks for no report'),
    );
  } else if (!knew) {
    say(
      'second turn',
      'failed',
      `it didn't know the word from the first turn: resumeCommand started a new conversation${said}`,
      `resumeCommand in ${code} must go on in session ${outcome!.session ?? '(the one of the first turn)'}`,
    );
  } else {
    say('second turn', 'ok', 'the same session went on');
  }
  if (status !== 'done') {
    say('report', 'failed', `it reported ${status}: ${summary}`, lookInto(deps, result, outcome));
  } else if (report.via === 'command') {
    say('report', 'ok', `handed in with \`${COMMAND} report\``);
  } else {
    say(
      'report',
      'warning',
      `printed, not handed in: runs work, as a report in the reply is read, but it didn't run \`${COMMAND} report\`. If its shell can't run \`${COMMAND}\`, its agents can't ask or assign either`,
    );
  }
}

/** Checks `tool`'s adapter, telling `onStep` each line as soon as it is known. */
export async function checkAdapter(
  deps: CheckDeps,
  tool: string,
  effort: Effort,
  onStep: (step: ToolStep) => void,
): Promise<ToolCheck> {
  const steps: ToolStep[] = [];
  const say: Say = (step, result, text, fix) => {
    const one: ToolStep = { step, result, text, ...(fix ? { fix } : {}) };
    steps.push(one);
    onStep(one);
  };
  await walk(deps, tool, effort, say);
  const result = steps.some((one) => one.result === 'failed')
    ? 'failed'
    : steps.some((one) => one.result === 'not-tried')
      ? 'not-tried'
      : 'passed';
  return { tool, result, steps };
}

async function walk(deps: CheckDeps, tool: string, effort: Effort, say: Say): Promise<void> {
  const resolution = await deps.loader.resolve('adapter', tool);
  if (!resolution) {
    const there = [...(await deps.loader.effective('adapter')).keys()].sort();
    say(
      'adapter',
      'failed',
      `there's no adapter named "${tool}"`,
      `add one with \`${COMMAND} create tool ${shellWord(tool)}\`; there now: ${there.join(', ') || 'none'}`,
    );
    skip(say, ['functions', ...DETECTED, ...ASKED, ...TURNS], 'there is no adapter');
    return;
  }
  const { part } = resolution;
  const layer = layerLabel(part.layer);
  say(
    'adapter',
    'ok',
    `${tool}, ${layer === 'built-in' ? layer : `from ${layer}`} (${slashed(part.dir)})`,
  );
  if (!(await functions(deps, part, say))) {
    skip(say, [...DETECTED, ...ASKED, ...TURNS], 'the adapter lacks what every adapter needs');
    return;
  }
  const report = await detectTool(tool, part, {
    host: deps.host,
    env: deps.env,
    baseEnvironment: deps.settings.runs.baseEnvironment,
  });
  if (!(await ready(deps, part, report, say))) {
    skip(say, [...ASKED, ...TURNS], "the tool isn't ready");
    return;
  }
  const lanes = await models(deps, part, report, say);
  if (!lanes) {
    skip(say, [...ASKED, ...TURNS], 'it needs a model');
    return;
  }
  const flags = await flagsInForce(deps, part, tool, say);
  if (flags === undefined) {
    skip(say, TURNS, 'it needs the flags');
    return;
  }
  await flagsBelowFull(deps, part, tool, lanes[0]![1], say);
  const states = await deps.ledger.laneStates();
  const pools = await deps.ledger.poolStates();
  const now = (deps.clock ?? Date.now)();
  const whys: string[] = [];
  const open = cheapestFirst(lanes).filter(([name, lane]) => {
    const why = blocked(name, lane, states.get(name), pools.get(lane.pool), now);
    if (why !== undefined) whys.push(why);
    return why === undefined;
  });
  const stopped = deps.signal?.aborted ? 'the check was stopped' : deps.runtimeDown;
  if (open.length === 0 || stopped !== undefined) {
    say("don't ask", 'ok', flags);
    say('first turn', 'not-tried', stopped ?? whys.join('; '));
    skip(say, ['second turn', 'report'], 'it needs the first turn');
    return;
  }
  let model: string | null = null;
  try {
    const offered = open.map(([, lane]) => lane.model);
    model = await callChecked(deps.host, part, 'testModel', [offered], TestModelSchema);
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
  }
  const [name, lane] = open.find(([, one]) => one.model === model) ?? open[0]!;
  await turns(deps, part, name, lane, flags, effort, say, report.loginUnchecked === true);
}
