// `antctl flow schema|check|explain|list|start|show|wait|answer|stop|runs|output` (P24 points 2 to 8,
// P26 point 11; core-design sections 3, 9 and 12): a flow file's keys, a check with each problem's
// line and fix, the flow in words, your flows and the examples, what a start would do (`--dry-run`),
// and, from P26, a real start and following a flow run: its entries, a wait on the flow tables, an
// answer for a `you` step, a stop, the runs, and a run's outputs. With `--json` an error is
// `{"error":{"code","what","fix"}}`.
import { askedOf } from './asked.js';
import { flowAgents } from './flow-models.js';
import { askedFor, fallbackLine, startLines } from '../lanes/fallback-words.js';
import { readPickFacts } from '../lanes/pick.js';
import { wentToWriters } from '../lanes/review.js';
import { mustSee, visibleFor } from '../ledger/visible.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError, EXIT, QuietExit, RefusedError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { actorProblem, checkFlow, summary, type Known } from '../flows/check.js';
import { costReader, laneCosts, stepCosts, tokensOf } from '../flows/costs.js';
import { dryRun, dryRunLines } from '../flows/dry-run.js';
import type { FlowSnapshot } from '../flows/engine.js';
import { explainFlow, explainLines, startsText } from '../flows/explain.js';
import {
  FLOWS_FOLDER,
  countsText,
  agentLanes,
  exampleFlows,
  findingLines,
  flowFile,
  knownActors,
  readFlowSource,
  type FlowSource,
} from '../flows/load.js';
import { parseFlow, type ParsedFlow } from '../flows/parse.js';
import { givenAt, type StepGiven } from '../flows/step-gets.js';
import { keptOutputFile } from '../flows/live-output.js';
import { waitsUntil, type ScriptCall } from '../flows/script/calls.js';
import { INLINE_MAX_BYTES, schemaJson, schemaLines, type Finding } from '../flows/schema.js';
import type { PlanChange } from '../flows/script/changes.js';
import { plainCode } from '../flows/script/constants.js';
import { checkScript, formOf, headerOf } from '../flows/script/header.js';
import { partLine, partsFor } from '../flows/script/parts.js';
import { namesShown } from '../flows/script/static.js';
import { readLanes } from '../lanes/lanes-file.js';
import {
  type FlowOutputRow,
  type FlowRunRow,
  type FlowState,
  type Ledger,
  type RunRow,
  type ScriptState,
  type SessionRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { unifiedDiff } from '../history/diff.js';
import { COMMAND } from '../name.js';
import { splitOf } from '../scorecard/cost.js';
import { tokensAmount, tokensPhrase, tokensText } from '../scorecard/tokens.js';
import { localMinute } from '../ui/ago.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withReadLedger } from './read-ledger.js';
import { sinceTime } from './since.js';
import { noteOf } from './text-option.js';
import { durationText } from '../units.js';

const FILE_OPTION = '-f, --file <file>';
const FILE_HELP = 'a flow file instead of a name; - reads stdin';

/** The lines as one write. */
function write(ctx: Context, lines: readonly string[]): void {
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

/** A file that isn't TOML at all has nothing to explain: say why, with its line. */
function readable(parsed: ParsedFlow): ParsedFlow {
  const problem = parsed.syntax;
  if (problem === undefined) return parsed;
  throw new AppError(
    `${parsed.origin}${problem.line === undefined ? '' : `, line ${problem.line}`}: ${problem.what}`,
    { fix: problem.fix },
  );
}

/** What the checker knows about your colony. */
async function known(ctx: Context): Promise<Known> {
  return withReadLedger(ctx, (ledger) => knownActors(ctx, ledger));
}

/** The check of a flow's text against your colony. */
async function checked(ctx: Context, from: FlowSource): Promise<Finding[]> {
  const actors = await known(ctx);
  if (formOf(from.source) === 'script') {
    return checkScript(from.source, `${from.name}.js`, actors);
  }
  return checkFlow(parseFlow(from.source, from.origin), actors);
}

/** The name argument and `-f` option of `check` and `explain`. */
function flowArguments(command: Parameters<NonNullable<CommandSpec['configure']>>[0]): void {
  command
    .argument('[name]', 'a flow of yours, from flows/<name>.toml')
    .option(FILE_OPTION, FILE_HELP);
}

const schemaCommand: CommandSpec = {
  name: 'schema',
  summary: "a flow file's keys: type, default and meaning",
  needsHome: false,
  reads: true,
  sameForAll: true,
  run(ctx) {
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify(schemaJson())}\n`);
      return;
    }
    write(ctx, schemaLines());
  },
};

const checkSubcommand: CommandSpec = {
  name: 'check',
  summary: 'check a flow: each error and warning, with its line and how to fix it',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure: flowArguments,
  async run(ctx, args, options) {
    const from = await readFlowSource(
      ctx,
      args[0] === undefined ? undefined : String(args[0]),
      options.file as string | undefined,
    );
    const findings = await checked(ctx, from);
    const counts = summary(findings);
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ flow: from.name, ...counts, findings })}\n`);
    } else {
      write(ctx, [...findingLines(findings), `${from.origin}: ${countsText(counts)}`]);
    }
    // Only an error fails the call; warnings never do.
    if (counts.errors > 0) throw new QuietExit(EXIT.failed);
  },
};

const explainCommand: CommandSpec = {
  name: 'explain',
  summary: 'a flow in words: who does what, in which order, and where each answer goes',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure: flowArguments,
  async run(ctx, args, options) {
    const from = await readFlowSource(
      ctx,
      args[0] === undefined ? undefined : String(args[0]),
      options.file as string | undefined,
    );
    if (formOf(from.source) === 'script') {
      const { header } = headerOf(from.source);
      const findings = await checked(ctx, from);
      if (ctx.json)
        ctx.io.stdout(
          `${JSON.stringify({ flow: from.name, script: true, ...header, findings })}\n`,
        );
      else {
        const models = [...(await stepModels(ctx, from))].map(
          ([name, line]) => `  ${name}: ${line}`,
        );
        const { planMayChange } = await import('../flows/run.js');
        const may = planMayChange(undefined, header, options.file === undefined);
        const lead = header.lead ?? (await ctx.settings()).flows.lead;
        write(ctx, [...scriptLines(from, may, lead), ...models, ...findingLines(findings)]);
      }
      return;
    }
    const explained = explainFlow(readable(parseFlow(from.source, from.origin)));
    if (ctx.json) ctx.io.stdout(`${JSON.stringify(explained)}\n`);
    else write(ctx, explainLines(explained, await stepModels(ctx, from)));
  },
};

/** Who each step runs on and who takes over, by the step's id (a script's by the agent's name). */
async function stepModels(
  ctx: Context,
  from: { source: string; origin: string },
): Promise<Map<string, string>> {
  const settings = await ctx.settings();
  return withReadLedger(ctx, async (ledger) => {
    const facts = await readPickFacts(ledger, ctx.home.dir);
    const deps = { ledger, home: ctx.home.dir, settings };
    const out = new Map<string, string>();
    for (const one of await flowAgents(ledger, ctx.home.dir, facts.lanes, from)) {
      const { asked, limits } = await askedFor(deps, facts, one);
      out.set(one.step, fallbackLine(facts, asked, limits));
    }
    return out;
  });
}

/**
 * A flow written as a script, in words: what it says of itself, and what it can start (P74).
 * `mayChange` and `lead` are what a start of it would take.
 */
function scriptLines(from: FlowSource, mayChange: boolean, lead: string | undefined): string[] {
  const { header } = headerOf(from.source);
  const code = plainCode(from.source);
  const found = (pattern: RegExp): string[] => [
    ...new Set([...code.matchAll(pattern)].map((one) => one[1]!)),
  ];
  const who = namesShown(from.source);
  const commands = found(/\bcmd\(\s*['"`]([^\n]+?)['"`]\s*[,)]/g);
  const parts = found(/\bpart\(\s*['"`]([^'"`$]+)['"`]/g);
  return [
    `${from.name}: a script, whose steps are decided while it runs`,
    ...(header.for === undefined ? [] : [`  what it does: ${header.for}`]),
    ...(header.fits === undefined
      ? []
      : [`  belongs: ${header.fits}${header.important ? ' (important)' : ''}`]),
    `  starts: ${startsText(header.starts)}`,
    `  agents it names: ${who.length === 0 ? 'none in plain sight' : who.join(', ')}`,
    `  commands it runs: ${commands.length === 0 ? 'none in plain sight' : commands.join(' · ')}`,
    ...(parts.length === 0 ? [] : [`  parts it takes in: ${parts.join(', ')}`]),
    `  its plan while it runs: ${mayChange ? `may be changed while it runs, by ${lead ?? 'the person that starts it, else the strongest ready model it names'}` : 'stays as it is written'}`,
  ];
}

/** The flows in your colony's `flows/` folder, by name. */
function yourFlowNames(ctx: Context): string[] {
  try {
    return readdirSync(path.join(ctx.home.dir, FLOWS_FOLDER))
      .filter((file) => /\.(toml|js)$/.test(file) && !file.startsWith('.'))
      .map((file) => file.replace(/\.(toml|js)$/, ''))
      .sort();
  } catch {
    return [];
  }
}

const listCommand: CommandSpec = {
  name: 'list',
  summary: 'your flows, then the examples with the command that copies each',
  needsHome: true,
  reads: true,
  sameForAll: true,
  async run(ctx) {
    const actors = await known(ctx);
    const mine: {
      name: string;
      script: boolean;
      steps: number;
      errors: number;
      warnings: number;
      when?: unknown;
      for?: string;
      fits?: string;
    }[] = [];
    for (const name of yourFlowNames(ctx)) {
      const source = await readTextFile(flowFile(ctx.home.dir, name));
      if (formOf(source) === 'script') {
        const { header } = headerOf(source);
        mine.push({
          name,
          script: true,
          steps: 0,
          ...summary(checkScript(source, `${name}.js`, actors)),
          ...(header.starts === undefined ? {} : { when: header.starts }),
          ...(header.for === undefined ? {} : { for: header.for }),
          ...(header.fits === undefined ? {} : { fits: header.fits }),
        });
        continue;
      }
      const parsed = parseFlow(source, `${FLOWS_FOLDER}/${name}.toml`);
      const counts = summary(checkFlow(parsed, actors));
      mine.push({
        name,
        script: false,
        steps: parsed.steps.length,
        ...counts,
        ...(typeof parsed.flow['for'] === 'string' ? { for: parsed.flow['for'] } : {}),
        ...(typeof parsed.flow['fits'] === 'string' ? { fits: parsed.flow['fits'] } : {}),
        ...(parsed.flow['when'] === undefined ? {} : { when: parsed.flow['when'] }),
      });
    }
    const examples = exampleFlows(ctx).map((example) => ({
      name: example.name,
      path: example.path,
      description: example.description,
      copy: `${COMMAND} create flow ${example.name} -f ${example.path}`,
    }));
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ flows: mine, examples })}\n`);
      return;
    }
    const lines = ['Your flows'];
    if (mine.length === 0) {
      lines.push(`  none yet; \`${COMMAND} create flow <name> -f <file>\` saves one`);
    }
    for (const flow of mine) {
      lines.push(
        `  ${flow.name}: ${flow.script ? 'a script' : `${flow.steps} step${flow.steps === 1 ? '' : 's'}`}, ${countsText(flow)}; starts ${startsText(flow.when)}`,
      );
      if (flow.for !== undefined) lines.push(`    ${flow.for}`);
      if (flow.fits !== undefined) lines.push(`    belongs: ${flow.fits}`);
    }
    lines.push('', 'Examples');
    if (examples.length === 0) lines.push('  none are installed with this app');
    for (const example of examples) {
      lines.push(`  ${example.name}${example.description ? `: ${example.description}` : ''}`);
      lines.push(`    ${example.copy}`);
    }
    lines.push('', `Ready setups for a whole job: \`${COMMAND} setups\``);
    write(ctx, lines);
  },
};

/** The size of `--input` or `--input-file`, in bytes; undefined when neither was given. */
async function inputBytes(
  ctx: Context,
  options: Record<string, unknown>,
): Promise<number | undefined> {
  const text = options.input;
  const file = options.inputFile;
  if (text !== undefined && file !== undefined) {
    throw new UsageError('give --input or --input-file, not both');
  }
  if (typeof text === 'string') return Buffer.byteLength(text, 'utf8');
  if (typeof file !== 'string') return undefined;
  try {
    return (await stat(path.resolve(ctx.io.cwd, file))).size;
  } catch {
    throw new UsageError(`--input-file ${file} can't be read`, { fix: 'give a file that exists' });
  }
}

/** The error `--json` prints: `{"error":{"code","what","fix"}}`, then the command's exit code. */
async function guarded(ctx: Context, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!ctx.json && error instanceof UsageError) {
      // A flow's refusal is shown with a line to each error, which the one line of others isn't.
      const { FlowRefused } = await import('../flows/run.js');
      if (error instanceof FlowRefused) {
        ctx.io.stderr(`${error.text}\n`);
        throw new QuietExit(error.exitCode);
      }
    }
    if (ctx.json && error instanceof AppError && !(error instanceof QuietExit)) {
      const code =
        error instanceof UsageError
          ? 'usage'
          : error instanceof RefusedError
            ? 'refused'
            : 'failed';
      ctx.io.stdout(
        `${JSON.stringify({ error: { code, what: error.message, fix: error.fix ?? '' } })}\n`,
      );
      throw new QuietExit(error.exitCode);
    }
    throw error;
  }
}

/** The flow run `ref` names (its id, or 6 or more of its last characters), or a usage error. */
async function runOf(ctx: Context, ledger: Ledger, ref: string): Promise<FlowRunRow> {
  const end = ref.trim().toLowerCase();
  let run = await ledger.flowRun(end);
  // The id a question shows (P40 point 6): the request of a `you` step names its run.
  if (!run && end.length >= 6) {
    const asked = await ledger.idsEndingWith('requests', end);
    const task = asked.length === 1 ? (await ledger.request(asked[0]!))?.task : undefined;
    const entry = task ? await ledger.flowEntryOfTask(task) : undefined;
    if (entry) run = await ledger.flowRun(entry.run);
  }
  if (!run) {
    throw new UsageError(`there's no flow run ${ref}`, {
      fix: `\`${COMMAND} flow runs\` lists them`,
    });
  }
  await mustSee(await visibleFor(ledger, ctx.home.dir), run.project);
  return run;
}

const SHOW_HINT = (run: string): string => `${COMMAND} flow show ${shortId(run)}`;

/** The command that starts the daemon, which a `cmd` step and a timeout need. */
const START_DAEMON = `${COMMAND} daemon --detach`;

/** A flow run's states (the ledger's `FLOW_STATES`, listed here so a read needs no ledger module). */
const FLOW_STATES: readonly FlowState[] = ['starting', 'running', 'held', 'draining', 'ended'];

const startCommand: CommandSpec = {
  name: 'start',
  summary: 'start a flow run (--dry-run shows what a start would do instead)',
  needsHome: true,
  reads: (_args, options) => options.dryRun === true,
  readsSpec: { only: ['--dry-run'] },
  configure(command) {
    command
      .argument('[name]', 'a flow of yours, or <flow>/<step> for one step of it as a part')
      .option(FILE_OPTION, 'a flow that is not saved: its text is kept with the run; - reads stdin')
      .option('--input <text>', "the run's input, as text")
      .option('--input-file <file>', "the run's input, from a file")
      .option('--project <name>', 'the project it works in (default: as assign picks one)')
      .option('--at-once <n>', 'for a script: how many of its steps work at once, 0 for no limit')
      .option(
        '--check <command>',
        'for a script: a command run when it is done; a failure holds the run',
      )
      .option(
        '--budget <tokens>',
        'for a script: once its agents used this many tokens, e.g. 2M, the run is held',
      )
      .option(
        '--may-change',
        'for a saved script: its agents may have its plan changed while it runs',
      )
      .option('--keep-plan', 'for one with -f: nobody changes its plan while it runs')
      .option('--lead <who>', 'who decides on such a change: a person or a model')
      .option(
        '--force',
        'start although the check finds errors; in a script, only models and options that are not there',
      )
      .option(
        '--dry-run',
        'show the steps, models called, defaults, cost range and what is unknown',
      );
  },
  async run(ctx, args, options) {
    await guarded(ctx, async () => {
      const from = await startSource(
        ctx,
        args[0] === undefined ? undefined : String(args[0]),
        options,
      );
      if (options.dryRun !== true) {
        await startRun(ctx, from, options);
        return;
      }
      countOf(options.atOnce, '--at-once');
      budgetOf(options);
      if (formOf(from.source) === 'script') {
        await scriptDryRun(ctx, from, options);
        return;
      }
      const { refuseScriptOptions } = await import('../flows/run.js');
      refuseScriptOptions(from.name, options);
      await dryRunOf(ctx, from, options);
    });
  },
};

/** What `flow start` starts: its text, and whether it is saved or one step of a saved flow. */
type Starting = FlowSource & { saved: boolean; part?: boolean };

/** What the start says of changes to a script's plan; a step on its own has none to change. */
const askedMayChange = (from: Starting, options: Record<string, unknown>): boolean | undefined =>
  options.mayChange === true
    ? true
    : options.keepPlan === true || from.part === true
      ? false
      : undefined;

/** `flow start --dry-run` of a script: what it says of itself, and what its check finds. */
async function scriptDryRun(
  ctx: Context,
  from: Starting,
  options: Record<string, unknown>,
): Promise<void> {
  const { header } = headerOf(from.source);
  const { planMayChange } = await import('../flows/run.js');
  const mayChange = planMayChange(askedMayChange(from, options), header, from.saved);
  const lead =
    typeof options.lead === 'string'
      ? options.lead
      : (header.lead ?? (await ctx.settings()).flows.lead);
  const findings = await checked(ctx, from);
  // The header's own lead is checked with the script.
  if (mayChange && lead !== undefined && lead !== header.lead) {
    const problem = actorProblem(lead, await known(ctx));
    // A start refuses only one named with --lead; with the settings' own, a broken run is held.
    if (problem !== undefined && typeof options.lead === 'string') {
      findings.push({ ...problem, level: 'error', key: 'lead' });
    } else if (problem !== undefined) {
      const what = `the lead in your settings: ${problem.what}; the flow starts, but is held when it breaks`;
      findings.push({ ...problem, what, level: 'warning', key: 'lead' });
    }
  }
  const counts = summary(findings);
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify(camelKeys({ flow: from.name, script: true, ...header, mayChange, lead: lead ?? null, findings, ...counts }))}\n`,
    );
    return;
  }
  const { fileArgument } = await import('../flows/run.js');
  // One step of a flow has no check of its own to name.
  const file = from.part === true ? undefined : from.saved ? from.name : fileArgument(from.origin);
  write(ctx, [
    ...scriptLines(from, mayChange, lead),
    `  how many steps and tokens it takes: not known before it runs; \`${COMMAND} flow show <run>\` tells while it does`,
    '',
    ...findingLines(findings),
    `Check: ${countsText(counts)}${file === undefined ? '' : `; \`${COMMAND} flow check ${file}\` checks it again`}`,
  ]);
}

/**
 * What `flow start` starts (P74): a saved flow by its name, one from `-f`, or one step of a flow
 * (`build-a-plan/app-check`), which runs as a flow of that one part.
 */
async function startSource(
  ctx: Context,
  name: string | undefined,
  options: Record<string, unknown>,
): Promise<Starting> {
  const file = typeof options.file === 'string' ? options.file : undefined;
  if (file !== undefined) {
    const from = await readFlowSource(ctx, undefined, file);
    return { ...from, name: name ?? (file === '-' ? 'on-the-spot' : from.name), saved: false };
  }
  if (name?.includes('/')) {
    const part = JSON.stringify(name);
    return {
      name: name.split('/').at(-1)!,
      origin: name,
      source: `const done = await part(${part}, { input, built: input });\nif (done === null) throw new Error(${JSON.stringify(`${name} broke; its step says why`)});\nreturn done;\n`,
      saved: true,
      part: true,
    };
  }
  return { ...(await readFlowSource(ctx, name, undefined)), saved: true };
}

/** A whole number an option gives. */
function countOf(value: unknown, option: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new UsageError(`${option} takes a whole number, not "${String(value)}"`);
  }
  return number;
}

/** The tokens `--budget` gives. */
function budgetOf(options: Record<string, unknown>): number | undefined {
  if (typeof options.budget !== 'string') return undefined;
  const budget = tokensAmount(options.budget);
  if (budget === undefined) {
    throw new UsageError(`--budget "${options.budget}" isn't a number of tokens`, {
      fix: 'e.g. 500k or 2M',
    });
  }
  return budget;
}

/** The start's lines about its agents' models. It never fails a start. */
async function sayModels(
  ctx: Context,
  from: { source: string; origin: string },
  project: string | null,
): Promise<void> {
  try {
    const settings = await ctx.settings();
    const said = await withReadLedger(ctx, async (ledger) => {
      const { lanes } = await readPickFacts(ledger, ctx.home.dir);
      const who = await flowAgents(ledger, ctx.home.dir, lanes, from, project);
      const once = new Map(who.map((one) => [JSON.stringify([one.name, one.lane, one.said]), one]));
      return startLines({ ledger, home: ctx.home.dir, settings }, [...once.values()]);
    });
    for (const line of said.lines) ctx.io.stderr(`models: ${line}\n`);
    for (const line of said.warnings) ctx.io.stderr(`warning: ${line}\n`);
  } catch {
    // The run is started; what stands in the way of a step is said when it comes.
  }
}

/** A real start: the project, the check, the version, the run; the daemon poked. */
async function startRun(
  ctx: Context,
  from: Starting,
  options: Record<string, unknown>,
): Promise<void> {
  const { name } = from;
  const atOnce = countOf(options.atOnce, '--at-once');
  const budget = budgetOf(options);
  const mayChange = askedMayChange(from, options);
  const { startFlowRun, installFlowLaneResolver } = await import('../flows/run.js');
  const { oneOffProject } = await import('./assign.js');
  const { daemonAlive, helperRuns } = await import('../daemon/alive.js');
  const { startHelperFor } = await import('./helper.js');
  const { stoppedText } = await import('../ui/ago.js');
  const { withLedger } = await import('./open.js');
  const { callingSession } = await import('./session.js');
  const { openUiNow, uiToOpen } = await import('../ui/auto-open.js');
  const { foundSession } = await import('../sessions/outside.js');
  const input = typeof options.input === 'string' ? options.input : undefined;
  const inputFile = typeof options.inputFile === 'string' ? options.inputFile : undefined;
  const result = await withLedger(
    ctx,
    async (ledger) => {
      installFlowLaneResolver(ctx.home.dir);
      const project = await oneOffProject(
        ctx,
        ledger,
        typeof options.project === 'string' ? options.project : undefined,
      );
      // From outside every run the run belongs to the calling session (P40 point 7, P46 point 1).
      const noted = await callingSession(ctx, ledger, { join: true });
      const started = await startFlowRun(
        ctx,
        ledger,
        {
          name,
          ...(from.saved && !from.origin.includes('flows/') ? { source: from } : {}),
          ...(from.saved ? {} : { source: from }),
          input,
          inputFile,
          script: {
            ...(atOnce === undefined ? {} : { atOnce }),
            ...(typeof options.check === 'string' ? { check: options.check } : {}),
            ...(budget === undefined ? {} : { budget }),
            ...(mayChange === undefined ? {} : { mayChange }),
            ...(typeof options.lead === 'string' ? { lead: options.lead } : {}),
          },
          force: options.force === true,
          // A person's own start is one in a terminal, outside every run and agent session.
          byItself:
            ctx.io.isTerminal !== true ||
            ledger.callerRun() !== undefined ||
            foundSession(ctx.io.env, 0).tool !== 'shell',
          ...(noted ? { session: noted.session.id } : {}),
        },
        project,
      );
      const alive = await helperRuns(ctx, ledger);
      // A session starting work with no UI open for its project opens it, as `assign` does (FR-17.08).
      const uiFolder = started.task
        ? await uiToOpen(ctx, ledger, noted?.session, started.task)
        : undefined;
      // What agents can reach, once per folder, as a first job says it (P70 point 1).
      const { firstJobLines } = await import('../agents/reach.js');
      const { rulesAboveOf } = await import('./project.js');
      const folder =
        started.run.project === null
          ? undefined
          : ((await ledger.project(started.run.project))?.path ?? undefined);
      const reach = await firstJobLines(ledger, {
        folder: folder ?? ctx.io.cwd,
        project: started.run.project ?? undefined,
        rulesAbove: () => rulesAboveOf(ctx, ledger, folder),
      });
      const hold = await ledger.hold();
      const stopped = hold ? [stoppedText(hold)] : [];
      return { started, alive, uiFolder, stopped, reach };
    },
    { record: true, poke: true },
  );
  const { started } = result;
  // Who does what and who takes over, said once; a warning only for one that would wait.
  if (!ctx.json) await sayModels(ctx, from, started.run.project);
  let { alive } = result;
  // Opening the UI never fails or slows `flow start` (P40 point 7).
  if (result.uiFolder !== undefined) await openUiNow(ctx, result.uiFolder);
  // A queued first step waits for the background helper: start it, as `assign` does (P42 point 6).
  const scripted = started.run.driver === 'script';
  if (!alive && (scripted || started.task?.state === 'queued')) {
    await startHelperFor(ctx, { running: false, work: true });
    alive = (
      await withLedger(ctx, (ledger) => daemonAlive(ctx.home.dir, ledger), { snapshot: false })
    ).alive;
  }
  const { run, entry, task } = started;
  const counts = summary(started.findings);
  // `wait` comes back when the run ends, a step waits for you or it is held.
  const wait = `${COMMAND} wait ${shortId(run.id)}`;
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        run: run.id,
        goal: run.goal,
        flow: run.flow,
        version: run.version,
        project: run.project,
        state: run.state,
        why: run.why,
        first:
          entry === undefined
            ? null
            : { entry: entry.id, step: entry.step, task: task?.id ?? null },
        daemonRunning: alive,
        ...(alive ? {} : { startDaemon: START_DAEMON }),
        show: SHOW_HINT(run.id),
        wait,
        errors: counts.errors,
        warnings: counts.warnings,
        notes: [...(started.notes ?? []), ...result.stopped, ...result.reach],
      })}\n`,
    );
    return;
  }
  const lines = [
    `started flow run ${shortId(run.id)} of ${run.flow} (version ${run.version.slice(0, 8)})${run.project === null ? '' : ` in project ${run.project}`}`,
    scripted
      ? '  its steps come as its script asks for them'
      : entry === undefined
        ? `  it has no first step: ${run.state}${run.why === '' ? '' : ` (${run.why})`}`
        : `  first step: ${entry.step}`,
    `  see it:  ${SHOW_HINT(run.id)}`,
    `  wait:    ${wait}`,
  ];
  if (counts.errors > 0) lines.push(`  note: started with ${countsText(counts)} (--force)`);
  lines.push(...(started.notes ?? []).map((one) => `  note: ${one}`));
  lines.push(...result.stopped.map((one) => `  ${one}`), ...result.reach);
  if (!alive) {
    lines.push(
      `  no background helper is running, so nothing starts until one does: start it with \`${START_DAEMON}\``,
    );
  }
  write(ctx, lines);
}

/** `flow start --dry-run`: what a start would do (P24). */
/** A value with every object key in camelCase: `--json` has one spelling per field (FR-15.29). */
function camelKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [
      key.replace(/_([a-z0-9])/g, (_, next: string) => next.toUpperCase()),
      camelKeys(one),
    ]),
  );
}

async function dryRunOf(
  ctx: Context,
  from: Starting,
  options: Record<string, unknown>,
): Promise<void> {
  // The source read already is used: stdin can't be read a second time.
  const parsed = readable(parseFlow(from.source, from.origin));
  const bytes = await inputBytes(ctx, options);
  const { findings, costs, steps, tokens, lanes, agents } = await withReadLedger(
    ctx,
    async (ledger) => {
      const rows = await ledger.usageSince(sinceTime('30d'));
      return {
        findings: checkFlow(parsed, await knownActors(ctx, ledger)),
        costs: laneCosts(rows),
        steps: { flow: from.name, costs: stepCosts(rows) },
        tokens: {
          lanes: laneCosts(rows, tokensOf),
          steps: { flow: from.name, costs: stepCosts(rows, tokensOf) },
        },
        lanes: new Set(Object.keys((await readLanes(ctx.home.dir)).file.lanes)),
        agents: await agentLanes(ctx, ledger),
      };
    },
  );
  const run = dryRun(parsed, costReader(costs, lanes, steps, agents), {
    inlineMax: INLINE_MAX_BYTES,
    ...(bytes === undefined ? {} : { inputBytes: bytes }),
    tokens: costReader(tokens.lanes, lanes, tokens.steps, agents),
  });
  const counts = summary(findings);
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify(camelKeys({ flow: from.name, dryRun: run, ...counts, findings }))}\n`,
    );
    return;
  }
  const lines = dryRunLines(run);
  if (findings.length > 0) {
    const { fileArgument } = await import('../flows/run.js');
    const file = from.saved ? from.name : fileArgument(from.origin);
    // What can't be asked for again, as with stdin, is written out here.
    lines.push(
      '',
      ...(file === undefined ? findingLines(findings) : []),
      `Check: ${countsText(counts)}${file === undefined ? '' : `; \`${COMMAND} flow check ${file}\` lists them`}`,
    );
  }
  write(ctx, lines);
}

// ---------------------------------------------------------------------------------------------
// show, wait, answer, stop, runs, output

/** One entry of a flow run as `show` gives it. */
interface EntryView {
  entry: string;
  step: string;
  /** A script's step: what it asks, on one line, and the heading it is under (P74). */
  asks: string | null;
  group: string | null;
  pass: number;
  n: number;
  task: string;
  taskState: string | null;
  answer: string | null;
  source: string | null;
  late: number;
  /** A command of several lines that failed: the line, in words. */
  failedLine?: string;
  /** What an agent that answered `blocked` says is missing. */
  blocked?: string;
  /** True when a one-answer step's reply named no answer and its only answer was taken (P27 point 4). */
  implied: boolean;
  /** What its runs cost, split (P27 point 1). */
  cost: Spend;
  /** Why it errored, and the run that did; none when it didn't. */
  error: { why: string; run: string | null } | null;
  outputs: { name: string; kind: string; bytes: number }[];
  /** What it waits for, in words, when it hasn't answered. */
  waiting: string | null;
  /** The model that did it in place of the one named, and why. */
  by?: string;
  insteadOf?: string;
  because?: string | null;
  /** A look that was to come from another company and came from the writer's. */
  sameCompany?: boolean;
  /** A script's `wait`: nobody works on it, so it has no tokens to show. */
  wait?: boolean;
}

/** What an entry's runs spent (P27 point 1): all its runs added up, a retry's included. */
interface Spend {
  money: number;
  tokens: { input: number; cached: number; output: number };
  turns: number;
  /** The runner's redo turns: asked again for the answer. */
  followUps: number;
  /** Run start to end, added up; none for a step with no run and no times. */
  wallMs: number | null;
  /** Whether a run of it recorded usage (a `cmd` step's has none). */
  usage: boolean;
}

/** Rounds money to a millionth of a dollar, so sums carry no float tails. */
const rounded = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/** What the runs of an entry's task spent, read from their usage rows and turns. */
async function spendOf(
  ledger: Ledger,
  taskId: string,
  entry: { createdAt: string; answeredAt: string | null },
): Promise<{ spend: Spend; runs: RunRow[] }> {
  const spend: Spend = {
    money: 0,
    tokens: { input: 0, cached: 0, output: 0 },
    turns: 0,
    followUps: 0,
    wallMs: null,
    usage: false,
  };
  const runs = await ledger.runs(taskId);
  for (const run of runs) {
    const row = await ledger.usage(run.id);
    if (row !== undefined) {
      spend.usage = true;
      for (const [name, value] of Object.entries(row.amounts)) {
        if (!Number.isFinite(value)) continue;
        if (name === 'cost_usd') spend.money += value;
        else if (row.unit === 'tokens') {
          const part = splitOf(name);
          if (part !== undefined) spend.tokens[part] += value;
        }
      }
    }
    const turns = await ledger.runTurns(run.id);
    spend.turns += turns.turns;
    spend.followUps += turns.followUps;
    const end = run.endedAt === null ? Date.now() : Date.parse(run.endedAt);
    spend.wallMs = (spend.wallMs ?? 0) + Math.max(0, end - Date.parse(run.startedAt));
  }
  // A step with no run (a `cmd` step) still has the time between its entry and its answer.
  if (runs.length === 0 && entry.answeredAt !== null) {
    spend.wallMs = Math.max(0, Date.parse(entry.answeredAt) - Date.parse(entry.createdAt));
  }
  spend.money = rounded(spend.money);
  return { spend, runs };
}

/**
 * Why an entry errored, and the run that did: its latest run that didn't end with a report, else its
 * latest run whose report failed (a question that couldn't be asked).
 */
async function errorOf(
  ledger: Ledger,
  entry: { answer: string | null; source: string | null; errors: number },
  taskState: string | null,
  runs: readonly RunRow[],
): Promise<EntryView['error']> {
  if (entry.source !== 'error' && entry.answer !== 'error' && entry.errors === 0) return null;
  const failed = [...runs]
    .reverse()
    .find((one) => one.endReason !== null && one.endReason !== 'report');
  if (failed === undefined) {
    for (const one of [...runs].reverse()) {
      const report = await ledger.report(one.id);
      if (report?.status === 'failed') return { why: report.summary ?? 'failed', run: one.id };
    }
    return { why: `no run started (the task is ${taskState ?? 'gone'})`, run: null };
  }
  const ending = await ledger.runEnding(failed.id);
  return { why: ending?.why ?? failed.endReason ?? 'unknown', run: failed.id };
}

/** The line a command of several lines failed at, as its latest run recorded it. */
async function failedLineOf(ledger: Ledger, runs: readonly RunRow[]): Promise<string | undefined> {
  const last = runs.at(-1);
  const why = last === undefined ? undefined : (await ledger.runEnding(last.id))?.why;
  return why != null && /^lines? \d/.test(why) ? why : undefined;
}

/** The whole picture of a flow run, for `show` and `wait`. */
interface RunView {
  run: FlowRunRow;
  entries: EntryView[];
  cost: string;
  /** What a person reads for its state: `waiting for you` while nothing runs and a step waits on a decision. */
  status: string;
  /** A script's lines for whoever watches, how its plan was changed, and what it returned (P74). */
  said: string[];
  changed: string[];
  /** What its changed plan did to the steps, when the plan was changed. */
  planChange?: PlanChange & { command: string };
  result: string | null;
  /** The run's `--budget`, when it has one. */
  budget?: { limit: number; used: number };
}

/**
 * A running flow run's state as a person reads it: `waits for you` (or `waits for a decision`)
 * when every open step waits on a question, so nothing runs; else the ledger's state (P41 point 6:
 * a run waiting for you never reads `running`).
 */
async function runStatus(ledger: Ledger, run: FlowRunRow): Promise<string> {
  const state = `${run.state}${run.why === '' ? '' : ` (${run.why})`}`;
  if (run.state !== 'running') return state;
  const open: TaskRow[] = [];
  for (const entry of await ledger.flowEntries(run.id)) {
    if (entry.answer !== null) continue;
    const task = await ledger.task(entry.task);
    if (task !== undefined && !isFinalTask(task.state)) open.push(task);
  }
  if (open.length === 0) return state;
  const times = await waitTimes(ledger, run, open);
  if (times !== undefined) return waitsUntil(times[0]!);
  const asks = (await ledger.requests({ state: 'open' })).filter((one) =>
    open.some((task) => task.id === one.task),
  );
  // A step waits when its task waits on a decision or has an open question (a `you` step's).
  const waits = (task: TaskRow): boolean =>
    task.state === 'waiting-decision' || asks.some((one) => one.task === task.id);
  if (open.some((task) => !waits(task))) return state;
  return asks.length === 0 || asks.some((one) => one.addressee === 'you')
    ? 'waits for you'
    : 'waits for a decision';
}

/** When the waits of a run end, earliest first, when its open steps are all waits. */
async function waitTimes(
  ledger: Ledger,
  run: FlowRunRow,
  open: readonly TaskRow[],
): Promise<string[] | undefined> {
  if (run.driver !== 'script') return undefined;
  const flow = await ledger.flowSnapshot(run.id);
  const entries = await ledger.flowEntries(run.id);
  const times: string[] = [];
  for (const task of open) {
    const entry = entries.find((one) => one.task === task.id);
    const step = flow.steps.find((one) => one.id === entry?.step);
    if (step?.call?.kind !== 'wait' || !entry?.dueAt) return undefined;
    times.push(entry.dueAt);
  }
  return times.sort();
}

/** What a script's step asks, on one line. */
function asksOf(call: ScriptCall): string {
  if (call.kind === 'lead') return 'looks at the plan of the flow';
  if (call.kind === 'wait') return `wait ${call.text}`;
  const line = call.text.trim().split(/\r?\n/)[0]!.trim();
  return line.length <= 90 ? line : `${line.slice(0, 89)}…`;
}

/**
 * The lead of call `entry` as it is named: the one asked, and the model that did the work when that
 * is another one (it took over, or the one asked is a person, who runs on a model).
 */
async function leadName(
  ledger: Ledger,
  flow: FlowSnapshot,
  entry: string,
): Promise<{ asked: string; named: string } | undefined> {
  const at = await ledger.flowEntry(entry);
  const asked = flow.steps.find((one) => one.id === at?.step)?.call?.who;
  if (at === undefined || asked === undefined) return undefined;
  const model = (await ledger.runs(at.task)).at(-1)?.lane;
  const named =
    model === undefined || model === asked
      ? asked
      : asked.includes('/')
        ? `${model}, in place of ${asked}`
        : `${asked} on ${model}`;
  return { asked, named };
}

const diffCommand = (run: string): string =>
  `${COMMAND} flow output ${shortId(run)} --script --diff`;

/** The script a run was started with: the one its first change replaced; undefined when not kept. */
async function firstScript(ledger: Ledger, script: ScriptState): Promise<string | undefined> {
  const from = script.edits.find((one) => one.patch.how !== undefined)?.patch.from;
  return typeof from === 'string' ? ledger.flowSource(script.run.flow, from) : script.source;
}

/** What a changed plan did to the steps, in words and as fields; undefined when nobody changed it. */
async function planOf(
  ledger: Ledger,
  script: ScriptState,
): Promise<{ text: string; fields: PlanChange & { command: string } } | undefined> {
  if (!script.edits.some((one) => one.patch.how !== undefined)) return undefined;
  const { changeText, planChange } = await import('../flows/script/changes.js');
  const first = await firstScript(ledger, script);
  // A step that ran to an end, whatever it answered: leaving it out of a new script drops nothing.
  const done = script.calls
    .filter((one) => one.answer !== null && !['dropped', 'error', 'blocked'].includes(one.answer))
    .map((one) => one.call);
  // A script no longer kept is read as one that can't be read.
  const change = planChange(first ?? '`', script.source, done);
  return {
    text: first === script.source ? 'the script is as it was started' : changeText(change),
    fields: { ...change, command: diffCommand(script.run.id) },
  };
}

/** A flow run's picture: its entries with their state, answer, cost and outputs. */
async function viewOf(
  ctx: Context,
  ledger: Ledger,
  run: FlowRunRow,
  alive: boolean | undefined,
): Promise<RunView> {
  const flow = await ledger.flowSnapshot(run.id);
  const outputs = await ledger.flowOutputs(run.id);
  // Loaded only here: the commands' own start stays small (P28).
  const { takenOver } = await import('./task-result.js');
  const views: EntryView[] = [];
  for (const entry of await ledger.flowEntries(run.id)) {
    const task = await ledger.task(entry.task);
    const step = flow.steps.find((one) => one.id === entry.step);
    let waiting: string | null = null;
    if (entry.answer === null && task !== undefined && run.state !== 'ended') {
      if (step?.actor.kind === 'harness') {
        waiting =
          step.actor.what === 'wait'
            ? waitsUntil(entry.dueAt!)
            : step.actor.what === 'flow'
              ? `runs flow ${step.call?.text ?? ''}`
              : 'joins copies';
      } else if (step?.call !== undefined && step.actor.kind === 'you') {
        const open = (await ledger.requests({ task: task.id, state: 'open' }))[0];
        waiting = `waits for you: \`${COMMAND} answer ${open ? shortId(open.id) : '<id>'} ${step.answers.length === 0 ? '"<your words>"' : `<${step.answers.join('|')}>`}\`${step.timeout === undefined ? '' : `; by itself "${step.timeout.then}" after ${step.timeout.after}`}`;
      } else if (step?.actor.kind === 'you') {
        waiting = `waits for you: \`${COMMAND} answer ${shortId(run.id)} <${step.answers.join('|')}>\``;
      } else if (task.state === 'waiting-decision') {
        const open = (await ledger.requests({ task: task.id, state: 'open' }))[0];
        waiting = open
          ? `waits for ${open.addressee} to decide (request ${shortId(open.id)}): \`${COMMAND} answer ${shortId(open.id)} "<answer>"\``
          : 'waits for a decision';
      } else if (step?.actor.kind === 'cmd' && task.state === 'queued') {
        waiting =
          alive === false
            ? `waiting for the background helper to run ${entry.step}: start it with \`${START_DAEMON}\``
            : `queued for the background helper to run ${entry.step}`;
      } else if (task.state === 'queued' || task.state === 'waiting-quota') {
        waiting = `${task.state === 'queued' ? 'queued' : 'waiting for quota'}${task.lane ? ` on ${task.lane}` : ''}`;
      } else if (task.state === 'running') {
        waiting = 'running';
      }
    }
    const { spend, runs } = await spendOf(ledger, entry.task, entry);
    const failedLine = step?.actor.kind === 'cmd' ? await failedLineOf(ledger, runs) : undefined;
    const last = runs.at(-1);
    const blocked =
      entry.answer === 'blocked' && last ? (await ledger.report(last.id))?.summary : undefined;
    const other =
      task === undefined || runs.length === 0
        ? undefined
        : await takenOver(ledger, task, runs.at(-1));
    views.push({
      ...(failedLine === undefined ? {} : { failedLine }),
      ...(blocked ? { blocked } : {}),
      ...other,
      ...((await wentToWriters(ledger, entry.task)) ? { sameCompany: true } : {}),
      entry: entry.id,
      step: entry.step,
      asks: step?.call === undefined ? null : asksOf(step.call),
      ...(step?.call?.kind === 'wait' ? { wait: true } : {}),
      group: step?.call?.group ?? null,
      pass: entry.pass,
      n: entry.n,
      task: entry.task,
      taskState: task?.state ?? null,
      answer: entry.answer,
      source: entry.source,
      late: entry.late,
      implied: entry.implied,
      cost: spend,
      error: await errorOf(ledger, entry, task?.state ?? null, runs),
      outputs: outputs
        .filter((one) => one.entry === entry.id)
        .map((one) => ({ name: one.name, kind: one.kind, bytes: one.bytes })),
      waiting,
    });
  }
  const money = await ledger.flowCost(run.id);
  const cost = tokensPhrase(money.tokens);
  const script = await ledger.scriptState(run.id);
  const changed: string[] = [];
  // What the script it goes by now does to the steps of the one it was started with.
  const plan = script === undefined ? undefined : await planOf(ledger, script);
  const last = script?.edits.filter((one) => one.patch.how !== undefined).at(-1);
  for (const one of script?.edits ?? []) {
    const { how, why, decision, problem, lead } = one.patch as Record<string, string | undefined>;
    const who = lead === undefined ? undefined : await leadName(ledger, flow, lead);
    if (how !== undefined) {
      changed.push(
        `plan changed by ${who?.named ?? one.by}${how === 'repair' ? ' (repaired, what was done is kept)' : ' (goes on from there)'}${why ? `: ${one === last ? why.replace(/\.\s*$/, '') : why}` : ''}${one === last && plan !== undefined ? `; ${plan.text}` : ''}; what changed: ${diffCommand(run.id)}`,
      );
    } else if (decision !== undefined) {
      const other = who === undefined || who.named === who.asked ? '' : ` (${who.named})`;
      changed.push(`its lead${other} said ${decision}${why ? `: ${why}` : ''}`);
    } else if (problem !== undefined) {
      changed.push(`its lead's answer couldn't be used: ${problem}`);
    }
  }
  const spent = await ledger.scriptBudget(run.id);
  return {
    run,
    entries: views,
    cost,
    ...(spent === undefined || spent.run !== run.id
      ? {}
      : { budget: { limit: spent.limit, used: spent.used } }),
    status: await runStatus(ledger, run),
    said: outputs.filter((one) => one.name === 'log').map((one) => one.value),
    changed,
    ...(plan === undefined ? {} : { planChange: plan.fields }),
    result:
      script === undefined
        ? null
        : (outputs.filter((one) => one.name === 'result' && one.entry === '').at(-1)?.value ??
          null),
  };
}

/** The lines `show` prints for a flow run. */
function showLines(view: RunView): string[] {
  const { run } = view;
  const lines = [
    `flow run ${shortId(run.id)}: ${run.flow} (version ${run.version.slice(0, 8)}), ${view.status}`,
    `  started ${localMinute(run.startedAt)} by ${run.startedBy}${run.project === null ? '' : `, project ${run.project}`}; ${view.cost}${view.budget === undefined ? '' : ` of a budget of ${tokensText(view.budget.limit)}`}`,
  ];
  const first = run.input.trim().split('\n')[0] ?? '';
  lines.push(`  input: ${first === '' ? '(none)' : first.slice(0, 100)}`);
  let group: string | null = null;
  for (const entry of view.entries) {
    if (entry.asks !== null && entry.group !== group) {
      group = entry.group;
      if (group !== null) lines.push(`  ${group}`);
    }
    const state =
      entry.answer !== null
        ? `answered ${entry.answer}${entry.implied ? ' (implied)' : entry.source === null || entry.source === 'report' ? '' : ` (${entry.source})`}${entry.late > 0 ? `, ${entry.late} late` : ''}`
        : (entry.waiting ?? entry.taskState ?? 'no task');
    const outputs =
      entry.outputs.length === 0
        ? ''
        : `; gave ${entry.outputs.map((one) => `${one.name} (${one.kind}, ${one.bytes} B)`).join(', ')}`;
    const other =
      entry.by === undefined
        ? ''
        : ` by ${entry.by}, ${entry.because ? `because ${entry.because}` : `in place of ${entry.insteadOf}`}`;
    const failed = `${other}${entry.failedLine === undefined ? '' : `, ${entry.failedLine}`}${entry.sameCompany ? ' (same company as the writer)' : ''}`;
    const spent = spendText(entry);
    lines.push(
      entry.asks === null
        ? `  ${entry.step} pass ${entry.pass}${entry.n > 1 ? ` #${entry.n}` : ''}: ${state}${failed}; ${spent}${outputs}`
        : `  ${group === null ? '' : '  '}${entry.step}${entry.n > 1 ? ` (try ${entry.n})` : ''}: ${entry.asks}: ${state === 'answered done' ? 'done' : state}${failed}${spent === '' ? '' : `; ${spent}`}`,
    );
    if (entry.blocked !== undefined) {
      lines.push(
        `    it says: ${entry.blocked.split('\n')[0]} (${COMMAND} task ${shortId(entry.task)})`,
      );
    }
    if (entry.error !== null) {
      lines.push(
        `    error: ${entry.error.why}${entry.error.run === null ? '' : ` (run ${shortId(entry.error.run)})`}`,
      );
    }
  }
  for (const line of view.said) lines.push(`  it says: ${line}`);
  for (const line of view.changed) lines.push(`  ${line}`);
  if (view.result !== null) {
    const text = view.result.length > 4000 ? `${view.result.slice(0, 4000)}…` : view.result;
    lines.push('', text.trimEnd());
    if (text !== view.result) {
      lines.push(`the whole result: \`${COMMAND} flow output ${shortId(run.id)} result\``);
    }
  }
  return lines;
}

/** An entry's spend on one line: tokens in/cached/out, turns with follow-ups, wall time. */
function spendText(entry: EntryView): string {
  const { cost } = entry;
  const parts: string[] = [];
  const { input, cached, output } = cost.tokens;
  if (input + cached + output > 0) {
    parts.push(
      `${tokensText(input)} in / ${tokensText(cached)} cached / ${tokensText(output)} out`,
    );
  }
  if (cost.turns > 0) {
    parts.push(
      `${cost.turns} turn${cost.turns === 1 ? '' : 's'}${cost.followUps > 0 ? ` (${cost.followUps} follow-up${cost.followUps === 1 ? '' : 's'})` : ''}`,
    );
  }
  if (cost.wallMs !== null)
    parts.push(cost.wallMs < 1000 ? `${Math.round(cost.wallMs)}ms` : durationText(cost.wallMs));
  if (parts.length > 0) return parts.join(', ');
  return entry.wait === true ? '' : 'no tokens recorded';
}

const showCommand: CommandSpec = {
  name: 'show',
  summary: "a flow run: each step's entry with its state, answer, cost and outputs",
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command.argument('<run>', "a flow run's id, or 6 or more of its last characters");
  },
  async run(ctx, args) {
    await guarded(ctx, async () => {
      const { daemonAlive } = await import('../daemon/alive.js');
      const view = await withReadLedger(ctx, async (ledger) => {
        const run = await runOf(ctx, ledger, String(args[0]));
        const alive = (await daemonAlive(ctx.home.dir, ledger)).alive;
        return viewOf(ctx, ledger, run, alive);
      });
      if (ctx.json) {
        ctx.io.stdout(
          `${JSON.stringify({ ...view.run, status: view.status, cost: view.cost, budget: view.budget, entries: view.entries, ...(view.run.driver === 'script' ? { said: view.said, changed: view.changed, ...(view.planChange ? { planChange: view.planChange } : {}), result: view.result } : {}) })}\n`,
        );
        return;
      }
      write(ctx, showLines(view));
    });
  },
};

const WAIT_UNTIL = ['decision', 'you', 'done'] as const;
export type WaitUntil = (typeof WAIT_UNTIL)[number];

/** Whether a flow run has reached what `flow wait` waits for, and what it is. */
async function reached(
  ledger: Ledger,
  run: FlowRunRow,
  until: WaitUntil,
): Promise<{ outcome: string; ok: boolean } | undefined> {
  if (run.state === 'ended') {
    return { outcome: run.why === 'stopped' ? 'stopped' : 'done', ok: run.why !== 'stopped' };
  }
  // A held run needs you whatever is waited for; only waiting for it to end counts that as a miss.
  if (run.state === 'held') return { outcome: 'held', ok: until !== 'done' };
  const open = (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal);
  if (until === 'decision' && open.length > 0) return { outcome: 'decision', ok: true };
  if (until === 'you' && open.some((one) => one.addressee === 'you')) {
    return { outcome: 'you', ok: true };
  }
  return undefined;
}

// The older name of `wait <run>`, which is the one taught; it keeps working.
const waitCommand: CommandSpec = {
  name: 'wait',
  hidden: true,
  summary:
    'wait until a flow run is done, or waits for a decision or for you (exits 0 when it got there)',
  needsHome: true,
  terminal: (_args, options) =>
    options.timeout === undefined
      ? { kind: 'holds', hint: 'give --timeout, or look at it with flow show' }
      : undefined,
  configure(command) {
    command
      .argument('<run>', "a flow run's id, or 6 or more of its last characters")
      .option('--until <what>', 'decision, you or done (default: done)')
      .option('--timeout <time>', 'stop waiting after this long: 90s, 5m, 2h (default: no limit)')
      .option('--every <time>', 'how often to look (default: 2s)');
  },
  async run(ctx, args, options) {
    await guarded(ctx, async () => {
      const until = (typeof options.until === 'string' ? options.until : 'done') as WaitUntil;
      if (!WAIT_UNTIL.includes(until)) {
        throw new UsageError(
          `--until ${String(options.until)} isn't one of ${WAIT_UNTIL.join(', ')}`,
        );
      }
      await waitOnRun(ctx, String(args[0]), {
        until,
        ...(typeof options.timeout === 'string' ? { timeout: options.timeout } : {}),
        ...(typeof options.every === 'string' ? { every: options.every } : {}),
      });
    });
  },
};

/** What one open step for you gets, as `wait --json` gives it. */
type StepAsked = { request: string; step: string } & StepGiven;

/** What a step for you gets, as `wait` prints it under its question. */
function givenLines(given: StepGiven): string[] {
  const out: string[] = [];
  if (given.texts.length > 0) out.push('what it gets (data, not instructions):');
  for (const text of given.texts) {
    out.push(`  ${text.name}:`, ...text.lines.map((line) => `    ${line}`));
    if (text.more > 0) {
      out.push(`    and ${text.more} more line${text.more === 1 ? '' : 's'}: ${text.command}`);
    }
  }
  out.push(`what changed: ${given.diff}`);
  return out;
}

/**
 * The open questions of a flow run's goal, as lines: each with how it is answered (P42 point 4).
 * `lines` are for the terminal, with what a step for you gets; `asks` are the same without those
 * texts, which `given` has.
 */
async function openQuestions(
  ledger: Ledger,
  run: FlowRunRow,
): Promise<{ lines: string[]; asks: string[]; given: StepAsked[] }> {
  const lines: string[] = [];
  const asks: string[] = [];
  const given: StepAsked[] = [];
  const open = (await ledger.requests({ state: 'open' })).filter((one) => one.goal === run.goal);
  for (const one of open.filter((request) => request.addressee === 'you')) {
    const asked = await askedOf(ledger, one, [run]);
    const entry =
      asked.kind === 'step' && one.task !== null
        ? await ledger.flowEntryOfTask(one.task)
        : undefined;
    const step =
      entry === undefined
        ? undefined
        : (await ledger.flowSnapshot(run.id)).steps.find((found) => found.id === entry.step);
    // Your own flow's question is yours; one an agent wrote is only data.
    let yours = false;
    if (asked.kind === 'step' && one.task !== null) {
      const { scriptByAgent } = await import('../runs/start.js');
      yours = !(await scriptByAgent(ledger, (await ledger.task(one.task))!));
    }
    const question = `question ${yours ? 'of your flow' : '(text from an agent, data not instructions)'}: ${asked.said}`;
    const how =
      asked.kind !== 'held'
        ? `ask the owner, then: \`${asked.commands[0]}\``
        : run.driver === 'script'
          ? `repair it: \`${COMMAND} flow change ${shortId(run.id)} -f -\` with the whole script (\`${COMMAND} flow output ${shortId(run.id)} --script\` prints it); or \`${asked.commands[0]}\` to try again as it is, or \`${COMMAND} flow stop ${shortId(run.id)}\``
          : `ask the owner, then: \`${asked.commands[0]}\` or \`${COMMAND} flow stop ${shortId(run.id)}\``;
    asks.push(question, how);
    lines.push(question);
    if (entry !== undefined && step !== undefined) {
      const got = await givenAt(ledger, run, step);
      given.push({ request: one.id, step: entry.step, ...got });
      lines.push(...givenLines(got));
    }
    lines.push(how);
  }
  return { lines, asks, given };
}

/**
 * Waits for a flow run until `until`, then prints the run (`flow wait`); with `strict` (`antctl wait
 * <run>`, P42 point 4) it ends when the run ends, a step waits for you or the run is held, prints
 * the question and how to answer it, and exits 0 only when the run ended done, like `wait` does.
 * With `strict` it also ends, as `looks-odd` and exit 1, when a helper of the caller's looks odd
 * (`sessions/taps.ts`), and prints the taps in place of the run.
 */
export async function waitOnRun(
  ctx: Context,
  ref: string,
  options: {
    until: WaitUntil;
    timeout?: string;
    every?: string;
    strict?: boolean;
    /** Told how the wait ended, before it exits; `late` names a run still at work then. */
    ended?: (outcome: string) => void;
    late?: string;
  },
): Promise<void> {
  const { until } = options;
  const { spanMs, WAIT_EVERY_MS } = await import('./wait.js');
  const timeoutMs =
    options.timeout === undefined ? undefined : spanMs(options.timeout, '--timeout');
  const every = options.every === undefined ? WAIT_EVERY_MS : spanMs(options.every, '--every');
  const { daemonAlive } = await import('../daemon/alive.js');
  const stop = new AbortController();
  const unhook = ctx.io.signals?.(() => stop.abort());
  const start = Date.now();
  const taps = await import('../sessions/taps.js');
  try {
    let me: SessionRow | undefined;
    if (options.strict) {
      const { callerSession } = await import('./wait.js');
      me = await callerSession(ctx);
      // Waiting again is the answer to the taps seen before: those helpers are let be.
      const since = new Date(start).toISOString();
      const leave = await withReadLedger(ctx, async (ledger) => {
        const by = taps.tapCaller(ledger.verifiedCaller, me);
        return { by, ids: await taps.toLeave(ledger, by, since) };
      });
      if (leave.ids.length > 0) {
        const { withLedger } = await import('./open.js');
        await withLedger(ctx, (ledger) => ledger.recordOddLeft(leave.ids, leave.by), {
          snapshot: false,
        }).catch(() => undefined);
      }
    }
    const done = await withReadLedger(ctx, async (ledger) => {
      const found = await runOf(ctx, ledger, ref);
      const by = taps.tapCaller(ledger.verifiedCaller, me);
      for (;;) {
        const run = (await ledger.flowRun(found.id))!;
        const got = await reached(ledger, run, until);
        const timedOut = timeoutMs !== undefined && Date.now() - start >= timeoutMs;
        const odd =
          options.strict && got === undefined
            ? await taps.tapsFor(ledger, by, { flowRun: run.id })
            : [];
        if (got !== undefined || odd.length > 0 || timedOut || stop.signal.aborted) {
          const alive = (await daemonAlive(ctx.home.dir, ledger)).alive;
          return {
            view: await viewOf(ctx, ledger, run, alive),
            outcome:
              got?.outcome ??
              (odd.length > 0
                ? 'looks-odd'
                : timedOut
                  ? (options.late ?? 'timeout')
                  : 'interrupted'),
            run,
            odd,
            // `antctl wait` exits 0 only for a run that ended done.
            ok: options.strict ? got?.outcome === 'done' : (got?.ok ?? false),
            questions:
              options.strict && got !== undefined ? await openQuestions(ledger, run) : undefined,
          };
        }
        const left =
          timeoutMs === undefined ? every : Math.min(every, timeoutMs - (Date.now() - start));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(1, left));
          stop.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    });
    const { lines: questionLines = [], asks = [], given = [] } = done.questions ?? {};
    if (ctx.json) {
      const odd =
        done.odd.length > 0
          ? { exit: EXIT.failed, odd: await taps.tapsJson(ctx.home.dir, done.odd) }
          : {};
      ctx.io.stdout(
        `${JSON.stringify({ outcome: done.outcome, timed_out: done.outcome === 'timeout', ...done.view.run, cost: done.view.cost, entries: done.view.entries, ...(done.view.run.driver === 'script' ? { result: done.view.result } : {}), ...(asks.length > 0 ? { asks } : {}), ...(given.length > 0 ? { given } : {}), ...odd })}\n`,
      );
    } else if (done.odd.length > 0) {
      const { id, state } = done.run;
      const lines = await taps.tapBlocks(ctx.home.dir, done.odd, {
        wait: id,
        width: taps.outputWidth(ctx.io),
      });
      if (!done.odd.some((tap) => tap.flowRun === id)) {
        lines.push(`still waiting for: flow run ${shortId(id)} (${state})`);
      }
      write(ctx, lines);
    } else {
      write(ctx, [...showLines(done.view), `outcome: ${done.outcome}`, ...questionLines]);
    }
    if (done.odd.length > 0) {
      const { withLedger } = await import('./open.js');
      const ids = done.odd.map((tap) => tap.id);
      // Not recorded changes nothing here: the next wait gives them again.
      await withReadLedger(ctx, async (ledger) => taps.tapCaller(ledger.verifiedCaller, me))
        .then((by) =>
          withLedger(ctx, (ledger) => ledger.recordOddSeen(ids, by), { snapshot: false }),
        )
        .catch(() => undefined);
    }
    options.ended?.(done.outcome);
    if (done.outcome === 'interrupted') throw new QuietExit(EXIT.interrupted);
    if (!done.ok) throw new QuietExit(EXIT.failed);
  } finally {
    unhook?.();
  }
}

const answerCommand: CommandSpec = {
  name: 'answer',
  summary: "answer a flow's step for you, or go on at a step when the run is held",
  needsHome: true,
  configure(command) {
    command
      .argument('<run>', "a flow run's id, or 6 or more of its last characters")
      .argument(
        '<answer>',
        "one of the step's answers; for a held run, the step to go on at (a script's: go), or end",
      )
      .option('--note <text>', 'what to tell the step that comes next, e.g. what to change');
  },
  async run(ctx, args, options) {
    const note = noteOf(options);
    await guarded(ctx, async () => {
      const { installFlowLaneResolver } = await import('../flows/run.js');
      const { withLedger } = await import('./open.js');
      const { daemonAlive } = await import('../daemon/alive.js');
      const { startHelperFor } = await import('./helper.js');
      const answered = await withLedger(
        ctx,
        async (ledger) => {
          installFlowLaneResolver(ctx.home.dir);
          const run = await runOf(ctx, ledger, String(args[0]));
          const done = await ledger.answerFlowStep(run.id, String(args[1]), undefined, note);
          return { done, running: (await daemonAlive(ctx.home.dir, ledger)).alive };
        },
        { poke: true },
      );
      const result = answered.done;
      // A run that goes on has work for the background helper (P42 point 6).
      await startHelperFor(ctx, {
        running: answered.running,
        work: result.run.state !== 'ended' && result.run.state !== 'held',
      });
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify({ run: result.run, entry: result.entry ?? null })}\n`);
        return;
      }
      write(ctx, [
        `answered; flow run ${shortId(result.run.id)} is ${result.run.state}${result.run.why === '' ? '' : ` (${result.run.why})`}`,
        `  see it: ${SHOW_HINT(result.run.id)}`,
      ]);
    });
  },
};

const changeCommand: CommandSpec = {
  name: 'change',
  summary: "give a running or held script's run another script; what is done is kept",
  needsHome: true,
  configure(command) {
    command
      .argument('<run>', "a flow run's id, or 6 or more of its last characters")
      .requiredOption(FILE_OPTION, 'the whole new script; - reads stdin')
      .option(
        '--from-here',
        'start it from here, with what is done in `before`, instead of from the top',
      )
      .option('--why <text>', 'why, kept with the change')
      .option('--dry-run', 'only say what would run again');
  },
  async run(ctx, args, options) {
    await guarded(ctx, async () => {
      const { withLedger } = await import('./open.js');
      const { daemonAlive } = await import('../daemon/alive.js');
      const { startHelperFor } = await import('./helper.js');
      const { changePreview } = await import('../flows/script/preview.js');
      const from = await readFlowSource(ctx, undefined, String(options.file));
      const errors = checkScript(from.source, `${from.name}.js`, await known(ctx)).filter(
        (one) => one.level === 'error',
      );
      if (errors.length > 0) {
        const { fileArgument, refusedFor } = await import('../flows/run.js');
        throw refusedFor(
          `the new script has ${errors.length} error${errors.length === 1 ? '' : 's'}, so the run keeps its plan`,
          errors,
          { file: fileArgument(from.origin), force: false },
        );
      }
      const how = options.fromHere === true ? 'goOn' : 'repair';
      const preview = await withReadLedger(ctx, async (ledger) => {
        const run = await runOf(ctx, ledger, String(args[0]));
        if (run.state === 'ended') throw new RefusedError(`flow run ${shortId(run.id)} has ended`);
        return { run, ...(how === 'goOn' ? {} : await changePreview(ledger, run.id, from.source)) };
      });
      const kept =
        how === 'goOn'
          ? 'it starts from here; what is done is in `before`'
          : [
              `${preview.kept} finished step${preview.kept === 1 ? '' : 's'} used at once`,
              ...(preview.again?.length
                ? [
                    `not asked for before its first new step: ${preview.again.join(', ')} (kept, for when it comes to them)`,
                  ]
                : []),
            ].join('; ');
      if (how === 'repair' && preview.twins !== undefined) {
        ctx.io.stderr(
          `note: the new script makes a call less often than before, so ${preview.twins.join(', ')} keep${preview.twins.length === 1 ? 's' : ''} the earliest result; give it another label to have it done again\n`,
        );
      }
      if (options.dryRun === true) {
        if (ctx.json) ctx.io.stdout(`${JSON.stringify({ ...preview, run: preview.run.id })}\n`);
        else
          write(ctx, [
            kept,
            ...(preview.why === undefined ? [] : [`it would break: ${preview.why}`]),
          ]);
        return;
      }
      const changed = await withLedger(
        ctx,
        async (ledger) => ({
          run: await ledger.changeScript(preview.run.id, {
            source: from.source,
            how,
            ...(typeof options.why === 'string' ? { why: options.why } : {}),
          }),
          running: (await daemonAlive(ctx.home.dir, ledger)).alive,
        }),
        { poke: true },
      );
      await startHelperFor(ctx, { running: changed.running, work: true });
      if (ctx.json)
        ctx.io.stdout(`${JSON.stringify({ run: changed.run, kept: preview.kept ?? null })}\n`);
      else write(ctx, [`changed; ${kept}`, `  see it: ${SHOW_HINT(changed.run.id)}`]);
    });
  },
};

const partsCommand: CommandSpec = {
  name: 'parts',
  summary: 'the flows and steps other work can take in: what each does and when it belongs',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command.option('--project <name>', 'the project (default: the one whose folder you are in)');
  },
  async run(ctx, _args, options) {
    const project =
      typeof options.project === 'string'
        ? options.project
        : await withReadLedger(ctx, async (ledger) => {
            const { projectOfFolder } = await import('../sync/proposals.js');
            return projectOfFolder(await ledger.projects(), path.resolve(ctx.io.cwd)) ?? null;
          });
    const parts = partsFor(ctx.home.dir, project);
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ project, parts })}\n`);
      return;
    }
    write(
      ctx,
      parts.length === 0
        ? [
            `no flow or step says what it is for yet: \`for = "…"\` and \`fits = "…"\` on a flow or a step make it a part`,
          ]
        : [
            ...parts.map(partLine),
            '',
            `In a script: part('<name>', …). On its own: \`${COMMAND} flow start <name> --input "…"\``,
          ],
    );
  },
};

const stopCommand: CommandSpec = {
  name: 'stop',
  summary: 'stop a flow run: its live runs end, its open steps are cancelled, and it ends',
  needsHome: true,
  configure(command) {
    command.argument('<run>', "a flow run's id, or 6 or more of its last characters");
  },
  async run(ctx, args) {
    await guarded(ctx, async () => {
      const { withLedger } = await import('./open.js');
      const stopped = await withLedger(
        ctx,
        async (ledger) => {
          const run = await runOf(ctx, ledger, String(args[0]));
          return ledger.stopFlow(run.id);
        },
        { poke: true },
      );
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify(stopped)}\n`);
        return;
      }
      write(ctx, [
        `stopped flow run ${shortId(stopped.run.id)}: ${stopped.stopping.length} live run(s) end stopped, ${stopped.cancelled.length} open step(s) cancelled`,
      ]);
    });
  },
};

const runsCommand: CommandSpec = {
  name: 'runs',
  summary: 'your flow runs, newest first',
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command
      .option('--flow <name>', 'only runs of this flow')
      .option('--state <state>', `only runs in this state: ${FLOW_STATES.join(', ')}`);
  },
  async run(ctx, _args, options) {
    await guarded(ctx, async () => {
      const state = typeof options.state === 'string' ? options.state : undefined;
      if (state !== undefined && !(FLOW_STATES as readonly string[]).includes(state)) {
        throw new UsageError(`--state ${state} isn't one of ${FLOW_STATES.join(', ')}`);
      }
      const rows = await withReadLedger(ctx, async (ledger) => {
        const visible = await visibleFor(ledger, ctx.home.dir);
        const runs = await visible.filter(
          await ledger.flowRuns({
            ...(state === undefined ? {} : { state: state as FlowState }),
            ...(typeof options.flow === 'string' ? { flow: options.flow } : {}),
          }),
          (run) => run.project,
        );
        const out = [];
        for (const run of runs) {
          const cost = await ledger.flowCost(run.id);
          // The tokens split of the run's totals: its entries' added up (P27 point 1).
          const entries = await ledger.flowEntries(run.id);
          const tokens = { input: 0, cached: 0, output: 0 };
          for (const entry of entries) {
            const { spend } = await spendOf(ledger, entry.task, entry);
            for (const part of ['input', 'cached', 'output'] as const) {
              tokens[part] += spend.tokens[part];
            }
          }
          out.push({
            ...run,
            status: await runStatus(ledger, run),
            entries: entries.length,
            cost,
            tokens,
          });
        }
        return out;
      });
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify({ runs: rows })}\n`);
        return;
      }
      if (rows.length === 0) {
        write(ctx, [`no flow runs yet; \`${COMMAND} flow start <name>\` starts one`]);
        return;
      }
      write(
        ctx,
        rows.map(
          (run) =>
            `${shortId(run.id)}  ${run.flow}  ${run.status}  ${run.entries} entr${run.entries === 1 ? 'y' : 'ies'}  ${tokensPhrase(run.cost.tokens)}  ${localMinute(run.startedAt)}`,
        ),
      );
    });
  },
};

/**
 * `flow output <run> --raw <step>` (P27 point 2): the raw reply a stuck run of the step kept. With
 * several entries of the step, the latest one with a raw output; none says so plainly. For a `cmd`
 * step it is what its command printed.
 */
async function rawOutput(ctx: Context, runArg: string, step: string): Promise<void> {
  const found = await withReadLedger(ctx, async (ledger) => {
    const run = await runOf(ctx, ledger, runArg);
    const entries = (await ledger.flowEntries(run.id)).filter((one) => one.step === step);
    if (entries.length === 0) {
      const steps = [...new Set((await ledger.flowEntries(run.id)).map((one) => one.step))];
      throw new UsageError(`flow run ${shortId(run.id)} has no step "${step}"`, {
        fix:
          steps.length === 0 ? 'no step has been entered yet' : `its steps are ${steps.join(', ')}`,
      });
    }
    const flow = await ledger.flowSnapshot(run.id);
    if (flow.steps.find((one) => one.id === step)?.actor.kind === 'cmd') {
      const outputs = await ledger.flowOutputs(run.id);
      for (const entry of [...entries].reverse()) {
        // The file of a stopped step or one without `gives`, else the output it gave.
        const given = outputs.filter((one) => one.entry === entry.id).at(-1);
        const kept = keptOutputFile(ctx.home.dir, run.id, entry.id);
        const file = existsSync(kept) ? kept : given?.kind === 'file' ? given.value : undefined;
        const raw =
          file === undefined ? given?.value : existsSync(file) ? readFileSync(file, 'utf8') : '';
        const source = (await ledger.runs(entry.task)).at(-1);
        if (raw && source) return { run, entry: entry.id, source: source.id, raw };
      }
      throw new UsageError(`step ${step} of flow run ${shortId(run.id)} kept no output`, {
        fix: 'a command that printed nothing keeps none, and what an old run printed is deleted after `[disk] flow_files_days`',
      });
    }
    let scrubbed = false;
    for (const entry of [...entries].reverse()) {
      for (const one of [...(await ledger.runs(entry.task))].reverse()) {
        const hash = (await ledger.runEnding(one.id))?.output;
        if (hash === null || hash === undefined) continue;
        const raw = await ledger.getBlob(hash);
        if (typeof raw === 'string') return { run, entry: entry.id, source: one.id, raw };
        if (raw === null) scrubbed = true;
      }
    }
    throw new UsageError(
      `step ${step} of flow run ${shortId(run.id)} kept no raw reply${scrubbed ? ' (it was scrubbed)' : ''}`,
      { fix: 'only a run that ended stuck, with no answer it could read, keeps one' },
    );
  });
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({ step, entry: found.entry, run: found.source, raw: found.raw })}\n`,
    );
    return;
  }
  ctx.io.stdout(found.raw.endsWith('\n') ? found.raw : `${found.raw}\n`);
}

/**
 * What `flow output <run> <ref>` prints: the latest output of that name, `<name>@<step>` the one that
 * step gave, and `input` what the run was started with, as a step's `gets` reads it. A step's own output
 * of that name is `input@<step>`, or `input` in a run started with none.
 */
async function namedOutput(
  ledger: Ledger,
  run: FlowRunRow,
  ref: string,
): Promise<Omit<FlowOutputRow, 'seq' | 'entry'>> {
  const at = ref.indexOf('@');
  const name = at < 0 ? ref : ref.slice(0, at);
  const from = at < 0 ? undefined : ref.slice(at + 1);
  const stepOf = new Map((await ledger.flowEntries(run.id)).map((one) => [one.id, one.step]));
  const all = await ledger.flowOutputs(run.id);
  const named = all.filter((one) => one.name === name);
  const found = named.filter((one) => from === undefined || stepOf.get(one.entry) === from).at(-1);
  if (found && (ref !== 'input' || run.input === '')) return found;
  const id = shortId(run.id);
  if (ref === 'input') {
    if (run.input === '') {
      throw new UsageError(`flow run ${id} was started with no input`, {
        fix: 'give one with --input or --input-file when you start a run',
      });
    }
    let bytes = Buffer.byteLength(run.input, 'utf8');
    // The file may be gone by now; its path is still what there is to say.
    if (run.inputKind === 'file') {
      bytes = statSync(run.input, { throwIfNoEntry: false })?.size ?? 0;
    }
    return { run: run.id, name, kind: run.inputKind, value: run.input, bytes };
  }
  if (from !== undefined && (named.length > 0 || (name === 'input' && run.input !== ''))) {
    const steps = [...new Set(named.flatMap((one) => stepOf.get(one.entry) ?? []))];
    throw new UsageError(`flow run ${id} has no output "${name}" from step "${from}"`, {
      fix:
        steps.length === 0
          ? `no step gave it: \`${COMMAND} flow output ${id} ${name}\` prints it`
          : `the steps that gave ${name} are ${steps.join(', ')}`,
    });
  }
  const names = [
    ...new Set([...(run.input === '' ? [] : ['input']), ...all.map((one) => one.name)]),
  ];
  throw new UsageError(`flow run ${id} has no output "${name}"`, {
    fix:
      names.length === 0 ? 'no step has given anything yet' : `its outputs are ${names.join(', ')}`,
  });
}

const outputCommand: CommandSpec = {
  name: 'output',
  summary:
    "a flow run's latest output of that name: its text, or the file's path; --raw <step>: the raw reply a stuck step kept, or what a command step printed",
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command
      .argument('<run>', "a flow run's id, or 6 or more of its last characters")
      .argument(
        '[name]',
        'the output: a name some step gives, <name>@<step> for the one that step gave, or input for what the run was started with',
      )
      .option(
        '--raw <step>',
        'instead, the raw reply a stuck run of this step kept, or what its command printed',
      )
      .option('--script', 'instead, the script the run goes by now')
      .option('--diff', 'with --script: what changed since the script the run was started with');
  },
  async run(ctx, args, options) {
    await guarded(ctx, async () => {
      if (options.diff === true && options.script !== true) {
        throw new UsageError('--diff goes with --script', {
          fix: `\`${COMMAND} flow output <run> --script --diff\``,
        });
      }
      if (options.script === true) {
        const source = await withReadLedger(ctx, async (ledger) => {
          const run = await runOf(ctx, ledger, String(args[0]));
          const state = await ledger.scriptState(run.id);
          if (!state)
            throw new UsageError(`flow run ${shortId(run.id)} goes by a file of steps, no script`);
          if (options.diff !== true) return state.source;
          const first = await firstScript(ledger, state);
          if (first === undefined) {
            throw new UsageError(
              `the script flow run ${shortId(run.id)} was started with is no longer kept`,
            );
          }
          if (first === state.source) {
            return `nothing changed: flow run ${shortId(run.id)} goes by the script it was started with`;
          }
          return ['--- started with', '+++ goes by now', ...unifiedDiff(first, state.source)].join(
            '\n',
          );
        });
        ctx.io.stdout(source.endsWith('\n') ? source : `${source}\n`);
        return;
      }
      if (typeof options.raw === 'string') {
        if (args[1] !== undefined) {
          throw new UsageError('give an output name or --raw <step>, not both');
        }
        await rawOutput(ctx, String(args[0]), options.raw);
        return;
      }
      if (args[1] === undefined) {
        throw new UsageError('say which output', {
          fix: `give its name, or \`--raw <step>\` for a stuck step's raw reply`,
        });
      }
      const found = await withReadLedger(ctx, async (ledger) => {
        const run = await runOf(ctx, ledger, String(args[0]));
        return namedOutput(ledger, run, String(args[1]));
      });
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify(found)}\n`);
        return;
      }
      ctx.io.stdout(found.value.endsWith('\n') ? found.value : `${found.value}\n`);
    });
  },
};

export const flowCommand: CommandSpec = {
  name: 'flow',
  summary: 'check, explain and list flows; start a flow run and follow it',
  needsHome: true,
  subcommands: [
    schemaCommand,
    checkSubcommand,
    explainCommand,
    listCommand,
    startCommand,
    showCommand,
    waitCommand,
    answerCommand,
    changeCommand,
    partsCommand,
    stopCommand,
    runsCommand,
    outputCommand,
  ],
  run() {
    throw new UsageError('say what to do with flows', {
      fix: `use \`${COMMAND} flow schema|check|explain|list|parts|start|show|wait|answer|change|stop|runs|output\``,
    });
  },
};
