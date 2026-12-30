// What a flow run needs from the runtime (P26 points 3, 6 and 11): `flow start` (the project, the
// check, the version, the first entry), an entry task's brief and inputs, the answer read from a
// step's turn (the reply's block, or `report --answer`, the command winning), and the worker's slim
// base for a flow step. The engine itself is the ledger's and `engine.ts`'s: nothing here decides
// where a run goes next.
import { wentToWriters } from '../lanes/review.js';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolLevel } from '../adapters/contract.js';
import { agentDir, SETTINGS_FILES } from '../agents/files.js';
import { coreCaller } from '../cli/caller.js';
import type { Context } from '../cli/context.js';
import { parseToml } from '../files/toml.js';
import { UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import {
  FLOW_EVENTS,
  setFlowLaneResolver,
  type FlowEntryRow,
  type FlowRunRow,
  type Ledger,
  type TaskRow,
} from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { ownSetupOf, ownSetupValue, staysWithin } from '../own/setting.js';
import { git as gitRun, type GitEnv } from '../worktrees/git.js';
import { choiceOf, handedFrom, worktreeDir } from '../worktrees/worktrees.js';
import { askAddressee, type Report } from '../reports/report.js';
import type { CreatorRef } from '../agents/names.js';
import {
  actorProblem,
  checkFlow,
  forceable,
  passedByHelper,
  summary,
  undoable,
  unknownModels,
  unreadTimes,
  type Known,
} from './check.js';
import { inlineValue } from './explain.js';
import { entryBrief, inlineFlags, type Brief } from './brief.js';
import type { FlowSnapshot, SnapStep } from './engine.js';
import { knownActors, readFlowSource } from './load.js';
import { parseFlow, type ParsedFlow } from './parse.js';
import { durationMs, INLINE_MAX_BYTES, type Finding } from './schema.js';
import { readAnswer, type ReadOutput } from './answer.js';
import { flowVersionHash } from './version.js';
import { inputHashes } from './resume.js';
import { changesBaseOf, changesSince } from './changes.js';
import { gitEnvOf } from '../worktrees/git.js';
import { ANSWER_OUTPUT } from './script/calls.js';
import { checkScript, codeOf, formOf, headerOf, type ScriptHeader } from './script/header.js';
import { readReply, repliesToScript } from './script/reply.js';

// ---------------------------------------------------------------------------------------------
// flow start

/** What `flow start` was asked. */
export interface FlowStartInput {
  name: string;
  /** The flow's text, for one that isn't saved (P74: `flow start -f`). */
  source?: { source: string; origin: string } | undefined;
  /** For a script (P74): what the start says of it; its header and the settings say the rest. */
  script?:
    | { atOnce?: number; check?: string; budget?: number; mayChange?: boolean; lead?: string }
    | undefined;
  /** A run that is a part of another: the entry it is, and who started that (P74). */
  parentEntry?: string | undefined;
  startedBy?: string | undefined;
  fromTask?: string | undefined;
  /** `--input`: the run's input as text. */
  input?: string | undefined;
  /** `--input-file`: the run's input from a file (read as text; a big one is passed as a path). */
  inputFile?: string | undefined;
  /** `--project`, or none to default as `assign` does. */
  project?: string | undefined;
  /** Start although the check found errors. */
  force?: boolean | undefined;
  /**
   * No person typed the start: the background helper, an agent or a script did, and must not be
   * stopped. A time limit that can't be read counts as 24 hours, and the owner is told once.
   */
  byItself?: boolean | undefined;
  /**
   * The background helper starts it, for a schedule or as a part of another flow. What ran by itself
   * goes on: a model that isn't there, and in a script an option too, is noted rather than refused.
   */
  byHelper?: boolean | undefined;
  /** The calling session, when the start comes from outside every run (P40 point 7, P46 point 1). */
  session?: string | undefined;
}

export interface FlowStarted {
  run: FlowRunRow;
  entry: FlowEntryRow | undefined;
  task: TaskRow | undefined;
  /** What the check found, but for time limits that count as 24 hours. */
  findings: Finding[];
  /**
   * What goes otherwise than the flow says, though it started: a step nobody can do, and, in a flow no
   * person started, a time limit that can't be read and counts as 24 hours.
   */
  notes?: string[];
  version: string;
}

/** What only a script takes is refused for a file of steps, by a start and by its dry run. */
export function refuseScriptOptions(
  name: string,
  given: { budget?: unknown; check?: unknown; atOnce?: unknown } | undefined,
): void {
  if (given?.budget !== undefined) {
    throw new UsageError(`flow ${name} is a file of steps, which takes no --budget`, {
      fix: 'write it as a script; its steps run one at a time, at most 100 of them',
    });
  }
  if (given?.check !== undefined || given?.atOnce !== undefined) {
    throw new UsageError(
      `flow ${name} is a file of steps, which takes no --check and no --at-once`,
      { fix: 'put the command in a step of it (`cmd = …`); its steps run one at a time' },
    );
  }
}

/** How many errors a refusal writes out; `flow check` lists the rest. */
const ERRORS_SHOWN = 3;

/** A flow that isn't started, or a script a run isn't given, for what its check found. */
export class FlowRefused extends UsageError {
  /** The refusal as a terminal shows it: an error to a line, then how to go on. */
  readonly text: string;

  constructor(headline: string, errors: readonly string[], fix: string) {
    // On one line, which is what a log, a notice and `--json` take.
    super(`${headline}: ${errors.join('; ')}`, { fix });
    this.text = [`error: ${headline}`, ...errors.map((one) => `  ${one}`), `  ${fix}`].join('\n');
  }
}

/**
 * The refusal for `errors`: the first few with their line and fix. `file` is what `flow check` takes
 * to list them (a flow's name, or `-f <file>`), none for stdin, which can't be read again; `force`
 * says whether --force would start it.
 */
export function refusedFor(
  headline: string,
  errors: readonly Finding[],
  { file, force }: { file: string | undefined; force: boolean },
): FlowRefused {
  const lines = errors.slice(0, ERRORS_SHOWN).map((one) => {
    const step = one.step === undefined ? undefined : `step ${one.step}`;
    const line = one.line === undefined ? undefined : `line ${one.line}`;
    const where = line === undefined ? step : `${line}${step === undefined ? '' : ` (${step})`}`;
    return `${where === undefined ? '' : `${where}: `}${one.what}: ${one.fix}`;
  });
  const more = errors.length - lines.length;
  const them = errors.length === 1 ? 'it' : 'them';
  const listed = file === undefined ? undefined : `\`${COMMAND} flow check ${file}\` lists ${them}`;
  const rest =
    more > 0
      ? [`and ${more} more`, listed].filter((part) => part !== undefined).join('; ')
      : listed;
  const fix = force ? `Fix ${them}, or start anyway with --force` : `Fix ${them}`;
  const last = rest === undefined ? fix : listed !== undefined && !force ? rest : `${rest}. ${fix}`;
  return new FlowRefused(headline, lines, last);
}

/** `-f <file>` as a command takes it again; none for stdin. */
export const fileArgument = (origin: string): string | undefined =>
  origin === '-' ? undefined : `-f ${/\s/.test(origin) ? `"${origin}"` : origin}`;

const errorsText = (count: number): string => `${count} error${count === 1 ? '' : 's'}`;

/**
 * Whether a script's plan may be changed while it runs: as its start says, else as its header does.
 * One written for this job may be; a saved one is yours, and only when you say so.
 */
export function planMayChange(
  asked: boolean | undefined,
  header: ScriptHeader,
  saved: boolean,
): boolean {
  return asked ?? header.mayChange ?? !saved;
}

/**
 * Starts a flow run: the flow's text is read and checked (errors refuse unless `force`), its
 * version recorded, and the ledger starts the run (the goal, the flow run, the first entry and its
 * task, in one transaction). `project` is already resolved by the caller.
 */
export async function startFlowRun(
  ctx: Context,
  ledger: Ledger,
  input: FlowStartInput,
  project: string | null,
): Promise<FlowStarted> {
  if (input.input !== undefined && input.inputFile !== undefined) {
    throw new UsageError('give --input or --input-file, not both');
  }
  const from = input.source ?? (await readFlowSource(ctx, input.name, undefined));
  const file = input.source === undefined ? input.name : fileArgument(input.source.origin);
  if (formOf(from.source) === 'script') {
    return startScriptRun(ctx, ledger, input, project, from, file);
  }
  refuseScriptOptions(input.name, input.script);
  const parsed = parseFlow(from.source, from.origin);
  if (parsed.syntax !== undefined) {
    throw new UsageError(
      `${from.origin}${parsed.syntax.line === undefined ? '' : `, line ${parsed.syntax.line}`}: ${parsed.syntax.what}`,
      { fix: parsed.syntax.fix },
    );
  }
  const actors = await knownActors(ctx, ledger);
  const found = checkFlow(parsed, actors);
  const times = input.byItself === true ? unreadTimes(found) : [];
  // Its step is noted below, as one nobody can do.
  const models = input.byHelper === true ? unknownModels(found) : [];
  const findings = found.filter((one) => !times.includes(one) && !models.includes(one));
  const counts = summary(findings);
  if (counts.errors > 0 && input.force !== true) {
    throw refusedFor(
      `flow ${input.name} has ${errorsText(counts.errors)}, so it doesn't start`,
      findings.filter((one) => one.level === 'error'),
      { file, force: true },
    );
  }
  const given = await startInput(ctx, input);
  let { text } = given;
  const { kind } = given;
  // No `--input` or `--input-file`: the flow's own `input` (a table is given as its TOML-like line).
  if (text === undefined) {
    const own = parsed.flow['input'];
    if (typeof own === 'string') text = own;
    else if (own !== undefined) text = inlineValue(own);
  }
  const needsInput = parsed.steps.some((step) => {
    const gets = step.raw['gets'];
    return (
      Array.isArray(gets) &&
      gets.some(
        (name) => name === 'input' || (typeof name === 'string' && name.startsWith('input@')),
      )
    );
  });
  if (needsInput && (text === undefined || text.trim() === '')) {
    throw new UsageError(
      `flow ${input.name} has no input, and a step gets it, so the run could only block`,
      { fix: `give --input or --input-file, or set \`input\` in the flow` },
    );
  }
  // A flow an agent writes for the job can't allow what is yours to allow.
  if (input.source !== undefined && ledger.callerRun() !== undefined) {
    await onlyWithinYours(ctx, ledger, parsed, actors, project);
  }
  const version = flowVersionHash(from.source);
  await ledger.recordFlowVersion(input.name, version, from.source, counts.errors === 0);
  const changesBase = await folderNow(ctx, ledger, project);
  const started = await ledger.startFlow({
    flow: input.name,
    source: from.source,
    ...(text === undefined ? {} : { input: text }),
    inputKind: kind,
    project,
    valid: counts.errors === 0,
    ...(input.session === undefined ? {} : { session: input.session }),
    ...(changesBase === undefined ? {} : { changesBase }),
    ...partOf(input),
  });
  const said = (of: readonly Finding[]): string =>
    of.map((one) => `step \`${one.step}\`: ${one.what}`).join('; ');
  const notes: string[] = [];
  if (times.length > 0) {
    const why = `flow ${input.name} runs with 24 hours for a time limit that can't be read (${said(times)}); ${times[0]!.fix}`;
    notes.push(why);
    await tellOnce(ledger, started.run, 'unread-time', why);
  }
  // It starts all the same: the agent may be made before a later step is reached. The first step has
  // no one for good, also when the agent is made afterwards.
  const nobody = undoable(parsed, found);
  if (nobody.length > 0) {
    const why = `flow ${input.name} stops where nobody can go on (${said(nobody)}); ${nobody[0]!.fix}${nobody.some((one) => one.step === started.entry?.step) ? ', then start the flow again' : ''}`;
    notes.push(why);
    if (input.byItself === true) await tellOnce(ledger, started.run, 'nobody', why);
  }
  return { ...started, findings, ...(notes.length === 0 ? {} : { notes }), version };
}

/** Why a time limit of one step taken from flow `name` counts as 24 hours; undefined when it can be read. */
export function unreadPart(
  name: string,
  step: string,
  raw: Record<string, unknown>,
): string | undefined {
  const timeout = raw['timeout'];
  const after =
    typeof timeout === 'object' && timeout !== null
      ? (timeout as { after?: unknown }).after
      : undefined;
  return typeof after !== 'string' || durationMs(after) !== undefined
    ? undefined
    : `step \`${step}\` of flow ${name} runs with 24 hours for a time limit that can't be read (${JSON.stringify(after)}); write a number and a unit, e.g. \`15m\` or \`24h\``;
}

/** Tells you `why` about a flow, unless it is what you were told of it last on this `matter`. */
export async function tellOnce(
  ledger: Ledger,
  run: Pick<FlowRunRow, 'id' | 'flow' | 'project' | 'goal'>,
  matter: 'unread-time' | 'nobody',
  why: string,
): Promise<void> {
  // As the harness: the start may be an agent's.
  const core = ledger.as(coreCaller());
  const told = `flow.${matter}:${run.flow}`;
  if ((await core.cursor(told)) === why) return;
  await core.recordHarness(
    FLOW_EVENTS.told,
    { flow: run.flow, run: run.id, why },
    { project: run.project, tell: 'you', kind: 'notice', goal: run.goal },
  );
  await core.setCursor(told, why);
}

/**
 * Refuses a flow whose steps spend money, or add to what a job gets of your own setup: both are yours
 * to allow. What the setting in force gives anyway, or less, passes.
 */
async function onlyWithinYours(
  ctx: Context,
  ledger: Ledger,
  parsed: ParsedFlow,
  actors: Known,
  project: string | null,
): Promise<void> {
  const everywhere = (await ctx.settings()).runs.ownSetup;
  for (const { raw } of parsed.steps) {
    if (raw['paid_use'] === true) ledger.onlyYou('flow start with paid_use');
    const own = ownSetupValue(raw['own_setup']);
    if (own === undefined) continue;
    const who = typeof raw['who'] === 'string' ? raw['who'].replace(/^(person|process):/, '') : '';
    const agent = actors.persons.includes(who)
      ? `person:${who}`
      : actors.processes.includes(who)
        ? `process:${who}`
        : undefined;
    const now = await ownSetupOf({ ledger, home: ctx.home.dir }, { agent, project, everywhere });
    if (!staysWithin(own, now)) ledger.onlyYou('flow start with own_setup');
  }
}

/** The run's input as its start gave it: text, or the path of a file too big to pass on. */
async function startInput(
  ctx: Context,
  input: FlowStartInput,
): Promise<{ text: string | undefined; kind: 'text' | 'file' }> {
  if (input.inputFile === undefined) return { text: input.input, kind: 'text' };
  const file = path.resolve(ctx.io.cwd, input.inputFile);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new UsageError(`--input-file ${input.inputFile} can't be read`, {
      fix: 'give a file that exists',
    });
  }
  // A big input is passed as a path, which the first step reads (raised to read).
  return size > INLINE_MAX_BYTES
    ? { text: file, kind: 'file' }
    : { text: await readTextFile(file), kind: 'text' };
}

/** The folder as the run finds it, so `changes` works with no worktree (P42 point 7). */
async function folderNow(
  ctx: Context,
  ledger: Ledger,
  project: string | null,
): Promise<{ commit: string; files: string[] } | undefined> {
  const folder =
    project === null ? undefined : ((await ledger.project(project))?.path ?? undefined);
  return folder === undefined
    ? undefined
    : changesBaseOf(
        gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings: await ctx.settings() }),
        folder,
      );
}

const partOf = (
  input: FlowStartInput,
): { parentEntry?: string; startedBy?: CreatorRef; fromTask?: string } => ({
  ...(input.parentEntry === undefined ? {} : { parentEntry: input.parentEntry }),
  ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy as CreatorRef }),
  ...(input.fromTask === undefined ? {} : { fromTask: input.fromTask }),
});

/**
 * Starts the run of a flow written as a script (P74): the script is compiled, never run here, and
 * kept as the flow's version; the background helper makes its first calls.
 */
async function startScriptRun(
  ctx: Context,
  ledger: Ledger,
  input: FlowStartInput,
  project: string | null,
  from: { source: string; origin: string },
  file: string | undefined,
): Promise<FlowStarted> {
  const actors = await knownActors(ctx, ledger);
  const findings = checkScript(from.source, `${input.name}.js`, actors);
  const asked = input.script?.lead;
  const nobody = asked === undefined ? undefined : actorProblem(asked, actors);
  if (nobody !== undefined) throw new UsageError(`--lead ${nobody.what}`, { fix: nobody.fix });
  const errors = findings.filter((one) => one.level === 'error');
  // Only a model or an option that isn't there may be passed over: the rest can't run at all.
  const passable = forceable(findings);
  // Before there was a check for them, what the helper starts went on with these as well.
  const passed =
    input.byHelper === true ? passedByHelper(errors) : input.force === true ? passable : [];
  const blocking = errors.filter((one) => !passed.includes(one));
  if (blocking.length > 0) {
    const left = input.force === true ? " that --force doesn't pass over" : '';
    throw refusedFor(
      `flow ${input.name} has ${errorsText(blocking.length)}${left}, so it doesn't start`,
      blocking,
      { file, force: input.force !== true && passable.length === errors.length },
    );
  }
  const { header } = headerOf(from.source);
  const settings = (await ctx.settings()).flows;
  const { text = header.input, kind } = await startInput(ctx, input);
  if (kind === 'file') {
    throw new UsageError(
      `--input-file is over ${INLINE_MAX_BYTES / 1024} kB, more than a script is given as its input`,
      { fix: 'give its path as the input (--input "<path>"), for an agent of the flow to read' },
    );
  }
  // `{ input: … }` names something else; a script may also do with none, so this is only said.
  if (/(?<![.\w])input\b(?!\s*:)/.test(codeOf(from.source)) && (text ?? '').trim() === '') {
    ctx.io.stderr(`note: flow ${input.name} reads its input, and it was given none (--input)\n`);
  }
  const version = flowVersionHash(from.source);
  const { partsFor } = await import('./script/parts.js');
  const changesBase = await folderNow(ctx, ledger, project);
  const lead = input.script?.lead ?? header.lead;
  const started = await ledger.startFlow({
    flow: input.name,
    source: from.source,
    ...(text === undefined ? {} : { input: text }),
    inputKind: 'text',
    project,
    // What the helper passes over was no error before there was a check for it.
    valid: input.byHelper === true || errors.length === 0,
    ...(input.session === undefined ? {} : { session: input.session }),
    ...(changesBase === undefined ? {} : { changesBase }),
    ...partOf(input),
    script: {
      atOnce: input.script?.atOnce ?? header.atOnce ?? settings.atOnce,
      mayChange: planMayChange(input.script?.mayChange, header, input.source === undefined),
      ...(input.script?.check === undefined ? {} : { check: input.script.check }),
      ...(input.script?.budget === undefined ? {} : { budget: input.script.budget }),
      ...(lead === undefined ? {} : { lead }),
      ...(input.source !== undefined && ledger.callerRun() !== undefined
        ? { byAgent: true as const }
        : {}),
      parts: await partsFor(ctx.home.dir, project),
    },
  });
  // Nothing that runs by itself starts to stop for what was let pass before there was this check.
  const notes: string[] = [];
  if (input.byHelper === true && passed.length > 0) {
    const models = unknownModels(passed);
    const note = (of: readonly Finding[], what: string): void => {
      if (of.length === 0) return;
      const said = of.map((one) => `line ${one.line}: ${one.what}`).join('; ');
      notes.push(`flow ${input.name} ${what} (${said}); ${of[0]!.fix}`);
    };
    note(
      models.filter((one) => one.key !== 'lead'),
      'stops where nobody can go on',
    );
    note(
      models.filter((one) => one.key === 'lead'),
      'has a lead that is not there, so it is held when it breaks',
    );
    note(
      passed.filter((one) => !models.includes(one)),
      'breaks when it comes to what a script does not have',
    );
    await tellOnce(ledger, started.run, 'nobody', notes.join('. '));
  }
  return { ...started, findings, ...(notes.length === 0 ? {} : { notes }), version };
}

// ---------------------------------------------------------------------------------------------
// An entry task's brief

/** What the runtime needs to run an entry task: its run, step and brief. */
export interface EntryPlan {
  entry: FlowEntryRow;
  run: FlowRunRow;
  flow: FlowSnapshot;
  step: SnapStep;
  brief: Brief;
  /** The step's inputs, a long text one staged to a file as the brief gives it (P27 point 5). */
  inputs: StepInput[];
  /** A hash of each input's value by name, taken before staging, kept with the run so a loop back can tell what changed. */
  hashes: Record<string, string>;
  /** Whether a script's agents may say that the flow's plan is wrong (P74). */
  doubts: boolean;
  /** For a built-in review: true when there was no change to look at. */
  emptyChange?: boolean;
}

/** What a step's brief calls the note you gave with your answer. */
const NOTE_INPUT = 'What the owner said with the answer';

/** The levels from least to most a run may do. */
const LEVEL_RANK: readonly ToolLevel[] = ['none', 'read', 'edit', 'shell', 'full'];

/** `level`, raised to `read` when the step reads files it was given (P26 point 4). */
export function raisedToRead(level: ToolLevel): ToolLevel {
  return LEVEL_RANK.indexOf(level) < LEVEL_RANK.indexOf('read') ? 'read' : level;
}

/** The size of a file, or 0 when it can't be read. */
function fileBytes(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * The plan of an entry task: the step's brief with its `gets` found among the run's outputs
 * (`input`, `name`, or `name@step`), a text input over `inline_max` staged to a file under the
 * colony's `flows/<run>/<entry>/` folder. Undefined for a task that is no flow entry.
 */
export async function entryPlan(
  ledger: Ledger,
  home: string,
  task: TaskRow,
  options: {
    git?: GitEnv;
    /** For a built-in review step: what the reviewer is told of the change in `file`. */
    review?: (
      step: SnapStep,
      file: string,
      empty: boolean,
    ) => Promise<{ ask: string; reads: boolean }>;
  } = {},
): Promise<EntryPlan | undefined> {
  if (task.flowEntry === null) return undefined;
  const entry = await ledger.flowEntry(task.flowEntry);
  if (!entry) return undefined;
  const run = await ledger.flowRun(entry.run);
  if (!run) return undefined;
  const flow = await ledger.flowSnapshot(run.id);
  const step = flow.steps.find((one) => one.id === entry.step);
  if (!step) return undefined;
  const changes =
    step.gets.includes('changes') && options.git !== undefined
      ? await flowChanges(ledger, home, options.git, task)
      : NO_CHANGES;
  let inputs = await stepInputs(ledger, run, step, { changes });
  const dir = path.join(home, 'runs', 'flows', run.id, entry.id.slice(-8));
  // A built-in reviewer is given the change as a file of its own, not among the inputs.
  let review: { ask: string; reads: boolean } | undefined;
  const emptyChange = changes === NO_CHANGES;
  if (step.review !== undefined && options.review !== undefined) {
    const given = inputs.find((one) => one.name === 'changes')?.value ?? changes;
    const file = path.join(dir, 'changes.diff');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `${given}\n`, 'utf8');
    inputs = inputs.filter((one) => one.name !== 'changes');
    review = await options.review(step, file, given === NO_CHANGES);
  }
  // What you said with your answer, for the step it led to, whether its `gets` names it or not.
  const note = await ledger.flowNote(entry, flow);
  if (note !== undefined) {
    const bytes = Buffer.byteLength(note, 'utf8');
    inputs.unshift({ name: NOTE_INPUT, kind: 'text', value: note, bytes });
  }
  const hashes = inputHashes(inputs);
  // A text input that won't be inlined is given as a file the step reads.
  const flags = inlineFlags(inputs, INLINE_MAX_BYTES);
  inputs.forEach((one, at) => {
    if (flags[at] || one.kind === 'file') return;
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${one.name.replace(/[^\w.-]/g, '_')}.txt`);
    writeFileSync(file, one.value, 'utf8');
    inputs[at] = { name: one.name, kind: 'file', value: file, bytes: one.bytes };
  });
  const script = step.call === undefined ? undefined : (await ledger.scriptState(run.id))?.options;
  const brief = entryBrief({
    flow,
    step,
    inputs,
    inlineMax: INLINE_MAX_BYTES,
    soFar: await saidSoFar(ledger, run, flow, step),
    doubts: script?.mayChange === true,
    sameCompany: await fromWriters(ledger, run, step),
    ...(review === undefined ? {} : { review }),
  });
  return {
    entry,
    run,
    flow,
    step,
    brief,
    inputs,
    hashes,
    doubts: script?.mayChange === true,
    ...(step.review === undefined ? {} : { emptyChange }),
  };
}

/** The step's inputs that a look gave on the writer's own company. */
async function fromWriters(ledger: Ledger, run: FlowRunRow, step: SnapStep): Promise<string[]> {
  const tasks = new Map((await ledger.flowEntries(run.id)).map((one) => [one.id, one.task]));
  const out: string[] = [];
  for (const name of step.gets) {
    const [output, of] = name.split('@');
    const given = (await ledger.flowOutputs(run.id, { name: output! })).filter(
      (one) => of === undefined || tasks.has(one.entry),
    );
    const task = tasks.get(given.at(-1)?.entry ?? '');
    if (task && (await wentToWriters(ledger, task))) out.push(output!);
  }
  return out;
}

/** What was said in a script's conversation before this turn, for an agent that starts anew in it (P74). */
async function saidSoFar(
  ledger: Ledger,
  run: FlowRunRow,
  flow: FlowSnapshot,
  step: SnapStep,
): Promise<{ said: string; answer: string }[]> {
  const talk = step.call?.talk;
  if (talk === undefined) return [];
  const earlier = flow.steps.filter((one) => one.call?.talk === talk && one.index < step.index);
  if (earlier.length === 0) return [];
  const entries = await ledger.flowEntries(run.id);
  const outputs = await ledger.flowOutputs(run.id, { name: ANSWER_OUTPUT });
  return earlier.flatMap((one) => {
    const ids = new Set(entries.filter((entry) => entry.step === one.id).map((entry) => entry.id));
    const answer = outputs.filter((output) => ids.has(output.entry)).at(-1)?.value;
    return answer === undefined ? [] : [{ said: one.call!.text, answer }];
  });
}

/** What `changes` is when the run has no git worktree, no difference or git fails (P27 point 6). */
export const NO_CHANGES = 'no changes';

/**
 * The flow run's changes so far: `git diff <base>..HEAD` in its worktree, where `base` is the commit
 * the flow's branch was made from (P27 point 6). The worktree is the entry task's own, or the one
 * handed over from the entry before it. `no changes` for no worktree, an empty diff or a git failure.
 */
export async function flowChanges(
  ledger: Ledger,
  home: string,
  git: GitEnv,
  task: TaskRow,
): Promise<string> {
  try {
    const from = handedFrom(await choiceOf(ledger, task.id));
    const row =
      (await ledger.worktreeOf(task.id)) ??
      (from === undefined ? undefined : await ledger.worktreeOf(from));
    if (row === undefined || row.base === null)
      return await changesWithoutWorktree(ledger, git, task);
    const dir = worktreeDir(home, row.path);
    if (!existsSync(dir)) return NO_CHANGES;
    const result = await gitRun(git, dir, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      `${row.base}..HEAD`,
    ]);
    const diff = result.code === 0 ? result.stdout.trim() : '';
    return diff === '' ? NO_CHANGES : diff;
  } catch {
    return NO_CHANGES;
  }
}

/**
 * `changes` for a run with no worktree (P42 point 7): the diff since the commit and files recorded
 * at its start, in the run's project folder; `no changes` for a run with no record (older, or a
 * folder without git), a folder that is gone or nothing changed.
 */
async function changesWithoutWorktree(ledger: Ledger, git: GitEnv, task: TaskRow): Promise<string> {
  const entry = task.flowEntry === null ? undefined : await ledger.flowEntry(task.flowEntry);
  const run = entry ? await ledger.flowRun(entry.run) : undefined;
  if (!run || run.project === null) return NO_CHANGES;
  const base = await ledger.flowChangesBase(run.id);
  const folder = (await ledger.project(run.project))?.path ?? undefined;
  if (!base || folder === undefined || !existsSync(folder)) return NO_CHANGES;
  return (await changesSince(git, folder, base)) ?? NO_CHANGES;
}

/** One input of a step: a `gets` name found among the run's outputs. */
export interface StepInput {
  name: string;
  kind: 'text' | 'file';
  value: string;
  bytes: number;
}

/** A step's `gets` found: `input`, `name` (its latest), or `name@step`. A name nothing gave is left out. */
export async function stepInputs(
  ledger: Ledger,
  run: FlowRunRow,
  step: SnapStep,
  extras: { changes?: string } = {},
): Promise<StepInput[]> {
  const entries = await ledger.flowEntries(run.id);
  const stepOf = new Map(entries.map((one) => [one.id, one.step]));
  const inputs: StepInput[] = [];
  // A part gets what its script gave it, by name (P74).
  const given = step.call?.inputs;
  if (given !== undefined) {
    for (const [name, value] of Object.entries(given)) {
      inputs.push({ name, kind: 'text', value, bytes: Buffer.byteLength(value, 'utf8') });
    }
  }
  for (const get of step.gets) {
    if (given !== undefined && (get !== 'changes' || given[get] !== undefined)) continue;
    if (get === 'input') {
      inputs.push({
        name: 'input',
        kind: run.inputKind,
        value: run.input,
        bytes:
          run.inputKind === 'file' ? fileBytes(run.input) : Buffer.byteLength(run.input, 'utf8'),
      });
      continue;
    }
    if (get === 'side') continue;
    // The run's diff so far, found by the runtime (P27 point 6); nothing to give it.
    if (get === 'changes') {
      if (extras.changes !== undefined) {
        inputs.push({
          name: 'changes',
          kind: 'text',
          value: extras.changes,
          bytes: Buffer.byteLength(extras.changes, 'utf8'),
        });
      }
      continue;
    }
    const at = get.indexOf('@');
    const name = at < 0 ? get : get.slice(0, at);
    const from = at < 0 ? undefined : get.slice(at + 1);
    const found = (await ledger.flowOutputs(run.id, { name }))
      .filter((output) => from === undefined || stepOf.get(output.entry) === from)
      .at(-1);
    if (!found) continue;
    inputs.push({
      name,
      kind: found.kind,
      value: found.value,
      bytes: found.kind === 'file' ? fileBytes(found.value) : found.bytes,
    });
  }
  return inputs;
}

/** True when a task is what antctl does itself for a script: a flow as a part, or joining copies (P74). */
export async function isHarnessStep(ledger: Ledger, task: TaskRow): Promise<boolean> {
  if (task.flowEntry === null || task.lane !== 'cmd/local') return false;
  const entry = await ledger.flowEntry(task.flowEntry);
  if (!entry) return false;
  const flow = await ledger.flowSnapshot(entry.run);
  return flow.steps.find((one) => one.id === entry.step)?.actor.kind === 'harness';
}

/** True when a task is queued, waits for quota or runs that isn't antctl's own, such as a flow's `wait`. */
export async function workGoesOn(ledger: Ledger): Promise<boolean> {
  for (const task of await ledger.tasksIn(['queued', 'waiting-quota', 'running'])) {
    if (!(await isHarnessStep(ledger, task))) return true;
  }
  return false;
}

/** True when a task is a flow's `cmd` step: the daemon runs it itself, with no lane or model. */
export async function cmdStepOf(
  ledger: Ledger,
  task: TaskRow,
): Promise<{ entry: FlowEntryRow; run: FlowRunRow; step: SnapStep } | undefined> {
  if (task.flowEntry === null) return undefined;
  const entry = await ledger.flowEntry(task.flowEntry);
  const run = entry ? await ledger.flowRun(entry.run) : undefined;
  if (!entry || !run) return undefined;
  const step = (await ledger.flowSnapshot(run.id)).steps.find((one) => one.id === entry.step);
  return step?.actor.kind === 'cmd' ? { entry, run, step } : undefined;
}

// ---------------------------------------------------------------------------------------------
// The worker's prompt for a flow step

/**
 * The worker prompt of a flow step, on the slim base (P22): the same short text as the report's
 * slim base without its STATUS block, since the step's brief ends with the step's own answer block.
 */
export function flowSlimPrompt(level: ToolLevel, step?: SnapStep): string {
  const scripted = step !== undefined && repliesToScript(step);
  return [
    `You are a worker run by ${COMMAND} for one step of a flow. Do only that step.`,
    'Work from the brief and the files it names. If something you need is missing or unreadable, answer blocked and say what is missing.',
    'Tools: read a file before editing it; keep edits small; run only commands the step needs. Never invent files, results or test output; say what you did not run.',
    'Be short: at most 120 words besides what the step asks you to write.',
    ...(!scripted && (level === 'shell' || level === 'full')
      ? [
          `You can also hand your answer in by running \`${COMMAND} report --answer <answer> --summary "<up to 3 lines>"\`; it wins over the block.`,
        ]
      : []),
  ].join('\n');
}

/** What every first prompt of a flow step ends with besides the brief's own block. */
export function flowReportLines(level: ToolLevel, step?: SnapStep): string[] {
  // A script's agent answers with its reply (P74).
  if (step !== undefined && repliesToScript(step)) return [];
  return level === 'shell' || level === 'full'
    ? [
        `Or hand your answer in by running \`${COMMAND} report --answer <answer> --summary "<up to 3 lines>" [--outputs name=path] [--unsure "<text>"] [--ask "<you or person:<name>> | <question>"]\`.`,
      ]
    : [];
}

// ---------------------------------------------------------------------------------------------
// Reading a step's turn

/** A flow step's turn, read: the report to store and the outputs to give, or what went wrong. */
export interface FlowTurn {
  report?: Report;
  outputs: ReadOutput[];
  /** True when `report --answer` gave the answer (the command wins). */
  fromCommand: boolean;
  problem?: { why: 'missing' | 'ambiguous' | 'shape'; ambiguous?: string[]; detail?: string };
}

/**
 * Reads a turn of a flow step. The answer is the command's (`handed`, from `report --answer`) when
 * it names one of the step's answers, else the reply's ANSWER line. The text above the reply's
 * block gives the step's text outputs; the command's `name=path` files replace an output of the same
 * name. An answer the step doesn't allow, or two answers, is `problem` (one follow-up, then an error).
 * `blocked` reports `blocked`; `needs-decision` raises its ASK as a request, but `session:<id>` is an
 * error of the step until drivers exist.
 */
export function flowTurn(text: string | null, step: SnapStep, handed?: Report): FlowTurn {
  if (repliesToScript(step)) return scriptTurn(text ?? '', step);
  const read = readAnswer(text ?? '', step);
  const named =
    handed?.answer === undefined ? undefined : readAnswer(`ANSWER: ${handed.answer}`, step).answer;
  const answer = named ?? read.answer;
  if (answer === undefined) {
    return {
      outputs: [],
      fromCommand: false,
      problem:
        read.ambiguous !== undefined
          ? { why: 'ambiguous', ambiguous: read.ambiguous }
          : { why: 'missing' },
    };
  }
  const fromCommand = named !== undefined;
  const files: ReadOutput[] = fromCommand
    ? (handed?.flowOutputs ?? []).map((one) => ({ name: one.name, kind: 'file', value: one.path }))
    : [];
  const replaced = new Set(files.map((file) => file.name));
  const outputs = [...read.outputs.filter((output) => !replaced.has(output.name)), ...files];
  const handedSummary =
    fromCommand && handed !== undefined && !handed.summary.startsWith('answer: ')
      ? handed.summary
      : undefined;
  const summaryText = handedSummary ?? read.summary ?? handed?.summary ?? `answer: ${answer}`;
  const ask = (fromCommand ? handed?.ask : undefined) ?? read.ask;
  const unsure =
    (fromCommand && handed?.unsure !== 'none' ? handed?.unsure : undefined) ?? read.unsure;
  const base = {
    summary: summaryText,
    outputs: outputs
      .filter((output) => output.kind === 'file')
      .map((output) => ({ type: 'file', value: output.value })),
    next: 'none',
    answer,
  };
  if (answer === 'needs-decision' && ask?.to.toLowerCase().startsWith('session:')) {
    return {
      outputs: [],
      fromCommand,
      report: {
        ...base,
        status: 'failed',
        answer,
        summary: `ASK names ${ask.to}, which a flow can't ask yet`,
        unsure: `ask you or a person instead: ASK: you | <question>`,
      },
    };
  }
  const status =
    answer === 'blocked' ? 'blocked' : answer === 'needs-decision' ? 'needs-decision' : 'done';
  const to = status === 'needs-decision' && ask !== undefined ? askAddressee(ask.to) : undefined;
  return {
    outputs,
    fromCommand,
    report: {
      ...base,
      status,
      unsure: status === 'needs-decision' && ask ? ask.question : (unsure ?? 'none'),
      ...(to === undefined ? {} : { to }),
      ...(ask ? { ask } : {}),
    },
  };
}

/** A turn of an agent a script called (P74): its reply is its answer. */
function scriptTurn(text: string, step: SnapStep): FlowTurn {
  const read = readReply(text, step.call!);
  if (read.answer === undefined) {
    return {
      outputs: [],
      fromCommand: false,
      problem: { why: 'shape', detail: read.problem ?? 'it is empty' },
    };
  }
  const to = read.ask === undefined ? undefined : askAddressee(read.ask.to);
  return {
    outputs: read.outputs,
    fromCommand: false,
    report: {
      status: read.answer,
      summary: read.summary,
      outputs: [],
      unsure: read.ask?.question ?? 'none',
      next: 'none',
      answer: read.answer,
      ...(to === undefined ? {} : { to }),
      ...(read.ask === undefined ? {} : { ask: read.ask }),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The lane of a person's or process's step

/**
 * Tells the ledger which lane a person's or process's step runs on when the flow file names none:
 * the person's `default_lane`, or the process's `lane`, read from its settings file as dispatch
 * reads it today (P26 point 3). Call it in any process that may move a flow run on.
 */
export function installFlowLaneResolver(home: string): void {
  setFlowLaneResolver((owner) => {
    const kind = owner.startsWith('person:') ? 'person' : 'process';
    const name = owner.slice(owner.indexOf(':') + 1);
    try {
      const file = path.join(agentDir(home, kind, name), SETTINGS_FILES[kind]);
      const table = parseToml(readFileSync(file, 'utf8'), file);
      const lane = kind === 'person' ? table['default_lane'] : table['lane'];
      return typeof lane === 'string' && lane !== '' ? lane : null;
    } catch {
      return null;
    }
  });
}
