// `antctl request [<person|you>] "<question>"` (FR-10.18, FR-10.24; ADR-0024; P06 point 0.11; P38
// point 3): asks a person or you for a decision or an answer; with no addressee it asks the agent
// that started the asker (the session at the top), and reaches that agent's live run as its
// next turn. From a run it goes through the pipe serving the run,
// like `antctl report`: the serving process records it as the run's, and the agent is told to end
// its turn now; the run ends `waiting`, and the answer comes with its task's next run. A request you
// raise from your terminal ends nothing; its answer lands in your inbox. `--proposals <file>` hands
// in a sync's proposals (FR-14.16, ADR-0034 point 9): a JSON list, each diff's file hash filled in
// from the colony's file now and the diff checked against it, each flow's file checked, and each
// ready setup checked for the folder synced, which is filled in here.
import { setupPath } from '../files/setup-path.js';
import { readTextFile } from '../files/text.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { EXIT, QuietExit, RefusedError, UsageError } from '../errors.js';
import { readVersion } from '../history/recorder.js';
import {
  applyDiff,
  colonyFile,
  flowCommandOf,
  parseProposals,
  setupCommandOf,
  type Proposal,
} from '../sync/proposals.js';
import { COMMAND, PIPE_ENV } from '../name.js';
import { sendToPipe } from '../pipe/client.js';
import type { Ledger, RequestRow } from '../ledger/ledger.js';
import type { Setup } from '../setups/read.js';
import type { SetupValues } from '../setups/plan.js';
import { PIPE_INTERFACE, type RaiseRequest } from '../pipe/protocol.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';

const END_TURN = 'end your turn now, without a report: the answer comes with your next run';

/** The persons and processes the proposals would make. */
interface Proposed {
  persons: string[];
  processes: string[];
}

/** The folder the calling run's task was fired to sync; else the folder of the call. */
async function syncedFolder(ctx: Context, ledger: Ledger): Promise<string> {
  const { SYNC_EVENTS } = await import('../sync/sources.js');
  const task = ledger.callerTask();
  const rows = task === undefined ? [] : await ledger.history({ type: SYNC_EVENTS.requested });
  const synced = rows
    .map((row) => row.body as Record<string, unknown>)
    .findLast((body) => body.task === task);
  return typeof synced?.folder === 'string' ? synced.folder : path.resolve(ctx.io.cwd);
}

/** A name a proposal would give. Flows have their own names; persons and processes share one set. */
interface Claim {
  at: number;
  kind: 'person' | 'process' | 'flow';
  name: string;
  /** For a setup's part, what the setup calls it. */
  part?: string;
}

/** A proposed setup that could be read, with the parts it would make. */
interface ProposedSetup {
  at: number;
  setup: Setup;
  values: SetupValues;
  parts: Claim[];
}

/** An error as one line, with what to do about it. */
function saidBy(error: unknown): string {
  const what = error instanceof Error ? error.message : String(error);
  const fix = error instanceof RefusedError || error instanceof UsageError ? error.fix : undefined;
  return fix === undefined ? what : `${what}; ${fix}`;
}

/**
 * Checks each proposed setup before you see it, as `setups use` would make it from the folder
 * synced, which is filled in here: its needs, models and answers, its flows, and that each part's
 * name is free. All that is wrong is refused at once. Returns the persons and processes proposed.
 */
async function checkSetups(ctx: Context, proposals: Proposal[]): Promise<Proposed> {
  const claims: Claim[] = [];
  for (const [at, { argv }] of proposals.entries()) {
    const [create, kind, name] = argv ?? [];
    if (create !== 'create' || name === undefined) continue;
    if (kind === 'person' || kind === 'process' || kind === 'flow') {
      claims.push({ at, kind, name });
    }
  }
  const proposed = (): Proposed => ({
    persons: claims.filter((one) => one.kind === 'person').map((one) => one.name),
    processes: claims.filter((one) => one.kind === 'process').map((one) => one.name),
  });
  if (!proposals.some((one) => one.kind === 'setup')) return proposed();

  const { badName } = await import('../agents/names.js');
  const { blocking, checkFlow } = await import('../flows/check.js');
  const { findingLines, flowFile, knownActors } = await import('../flows/load.js');
  const { parseFlowValue } = await import('../flows/parse.js');
  const { fillSetup, partNames } = await import('../setups/fill.js');
  const { answersOf, fitHere, setupOptions } = await import('../setups/plan.js');
  const { readSetup } = await import('../setups/read.js');
  const { withReadLedger } = await import('./read-ledger.js');
  const { placeOf, setupsDir } = await import('./setups.js');

  const problems: string[] = [];
  const say = (at: number, what: string): void => {
    problems.push(`- proposal ${at + 1}: ${what}`);
  };
  // Every setup's parts first: a flow or a name may meet a part of a later one.
  const setups: ProposedSetup[] = [];
  for (const [at, one] of proposals.entries()) {
    if (one.kind !== 'setup') continue;
    const command = setupCommandOf(one.argv!)!;
    try {
      const setup = await readSetup(command.name, setupsDir(ctx));
      const values = setupOptions(command.options);
      const before = partNames(setup);
      const after = partNames(setup, values.names);
      const kinds = { persons: 'person', processes: 'process', flows: 'flow' } as const;
      const parts = (['persons', 'processes', 'flows'] as const).flatMap((list) =>
        after[list].map((name, i) => ({ at, kind: kinds[list], name, part: before[list][i]! })),
      );
      claims.push(...parts);
      setups.push({ at, setup, values, parts });
    } catch (error) {
      say(at, saidBy(error));
    }
  }

  await withReadLedger(ctx, async (ledger) => {
    const folder = await syncedFolder(ctx, ledger);
    if (!existsSync(folder)) {
      throw new UsageError(`the synced folder ${folder} is gone, so no setup can be made for it`);
    }
    const place = await placeOf(ctx, ledger, folder);
    const known = await knownActors(ctx, ledger);
    known.persons.push(...proposed().persons);
    known.processes.push(...proposed().processes);

    for (const { at, setup, values, parts } of setups) {
      for (const claim of parts) {
        const { kind, name, part } = claim;
        const another = `give another with --name ${part}=<name>`;
        const bad = badName(name);
        if (bad !== undefined) {
          say(at, `"${name}" can't be a ${kind}'s name: ${bad}; ${another}`);
          continue;
        }
        if (kind === 'flow') {
          if (existsSync(flowFile(ctx.home.dir, name))) {
            say(at, `the colony has a flow named "${name}" already; ${another}`);
          }
        } else {
          const used = await ledger.agent(name);
          if (used) {
            const taken =
              used.retiredAt === null
                ? `the colony has a ${used.kind} named "${name}" already`
                : `the name "${name}" was used by the ${used.kind} created ${used.createdAt.slice(0, 10)}, since retired`;
            say(at, `${taken}; ${another}`);
          }
        }
        // Between two setups it is said once, at the later one.
        const other = claims.find(
          (one) =>
            one.at !== at &&
            (one.part === undefined || one.at < at) &&
            (one.kind === 'flow') === (kind === 'flow') &&
            one.name === name,
        );
        if (other) {
          say(at, `proposal ${other.at + 1} has a ${other.kind} named "${name}" too; ${another}`);
        }
      }
      try {
        const answers = answersOf(setup, values.blanks);
        const fit = await fitHere(ledger, setup, place, values.models);
        for (const [i, what] of fit.missing.entries()) say(at, `${what}; ${fit.fixes[i]}`);
        for (const one of answers.open) {
          say(at, `there's no answer for ${one.name}: ${one.ask}; --set ${one.name}="..."`);
        }
        if (fit.missing.length > 0 || answers.open.length > 0) continue;
        const { fleet } = fillSetup(setup, {
          models: fit.models,
          blanks: answers.blanks,
          names: values.names,
          ...(fit.project ? { project: fit.project.name } : {}),
        });
        for (const one of fleet.findings) {
          if (one.level === 'error') say(at, `${one.section}: ${one.what}; ${one.fix}`);
        }
        for (const flow of fleet.flows) {
          const parsed = parseFlowValue(flow.table, flow.section, flow.lines);
          const errors = blocking(checkFlow(parsed, known));
          if (errors.length === 0) continue;
          say(
            at,
            [`flow ${flow.name} can't run as filled in:`, ...findingLines(errors)].join('\n'),
          );
        }
      } catch (error) {
        say(at, saidBy(error));
      }
    }
    for (const { at } of setups) proposals[at] = { ...proposals[at]!, folder };
  });

  if (problems.length > 0) {
    const text = ["the proposed setups can't be made:", ...problems].join('\n');
    // An error is printed as one line; with `--json` the lines stay in its text.
    if (ctx.json) throw new UsageError(text);
    ctx.io.stderr(`error: ${text}\n`);
    throw new QuietExit(EXIT.usage);
  }
  return proposed();
}

/**
 * Checks each proposed flow before you see it: its file is setup (kept as an absolute path), its
 * name is new, and it has no error and names no one who doesn't exist, counting the persons and
 * processes proposed with it as known.
 */
async function checkFlows(ctx: Context, proposals: Proposal[], proposed: Proposed): Promise<void> {
  if (!proposals.some((one) => one.kind === 'flow')) return;
  const { findingLines, flowFile, flowName, knownActors } = await import('../flows/load.js');
  const { blocking, checkFlow } = await import('../flows/check.js');
  const { parseFlow } = await import('../flows/parse.js');
  const { withReadLedger } = await import('./read-ledger.js');
  const known = await withReadLedger(ctx, (ledger) => knownActors(ctx, ledger));
  known.persons.push(...proposed.persons);
  known.processes.push(...proposed.processes);
  for (const [i, one] of proposals.entries()) {
    if (one.kind !== 'flow') continue;
    const made = flowCommandOf(one.argv!)!;
    try {
      const name = flowName(made.name);
      if (existsSync(flowFile(ctx.home.dir, name))) {
        throw new UsageError(`the colony has a flow named "${name}" already; give it another name`);
      }
      const abs = setupPath(ctx, made.file, '-f');
      const errors = blocking(checkFlow(parseFlow(await readTextFile(abs), made.file), known));
      if (errors.length > 0) {
        throw new UsageError(
          [`flow ${name} can't run as it is:`, ...findingLines(errors)].join('\n'),
        );
      }
      proposals[i] = { ...one, argv: made.withFile(abs) };
    } catch (error) {
      const why = `proposal ${i + 1}: ${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof RefusedError) {
        throw new RefusedError(why, error.fix === undefined ? {} : { fix: error.fix });
      }
      throw new UsageError(why);
    }
  }
}

/** The proposals in `file`, checked, each diff's hash filled in from the colony's file now. */
async function readProposals(ctx: Context, file: string): Promise<Proposal[]> {
  let proposals: Proposal[];
  try {
    proposals = parseProposals(
      JSON.parse(await readFile(setupPath(ctx, file, `${COMMAND} request --proposals`), 'utf8')),
    );
  } catch (error) {
    throw new UsageError(
      `--proposals ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  for (const [i, one] of proposals.entries()) {
    if (one.kind !== 'diff') continue;
    const abs = colonyFile(ctx.home.dir, one.file!);
    const version = abs ? await readVersion(abs) : undefined;
    if (!abs || !version || version.text === null) {
      throw new UsageError(
        `proposal ${i + 1}: ${one.file} isn't a text file of the colony; a diff changes one that exists`,
      );
    }
    if (one.hash !== undefined && one.hash !== version.hash) {
      throw new UsageError(
        `proposal ${i + 1}: ${one.file} changed since the diff was made; make it again`,
      );
    }
    if (applyDiff(version.text, one.diff!) === undefined) {
      throw new UsageError(`proposal ${i + 1}: the diff doesn't fit ${one.file} as it is now`);
    }
    proposals[i] = { ...one, hash: version.hash };
  }
  await checkFlows(ctx, proposals, await checkSetups(ctx, proposals));
  return proposals;
}

async function run(
  ctx: Context,
  to: string | undefined,
  question: string,
  file?: string,
): Promise<void> {
  if (question.trim() === '') throw new UsageError('a request needs its question');
  const proposals = file === undefined ? undefined : await readProposals(ctx, file);
  const extra = proposals === undefined ? {} : { proposals };
  const caller = ctx.caller();
  let address: string | undefined;
  let call: RaiseRequest | undefined;
  if (caller.kind === 'token') {
    address = ctx.io.env[PIPE_ENV];
    if (!address) {
      throw new RefusedError(`nothing serves this run's calls: ${PIPE_ENV} isn't set`, {
        fix: `run \`${COMMAND} request\` from the run's own shell`,
      });
    }
    call = {
      v: PIPE_INTERFACE,
      type: 'request',
      token: caller.token,
      ...(to === undefined ? {} : { to }),
      question,
      ...extra,
    };
  } else {
    const raised = await withLedger<{ pipe: string; run: string } | { request: RequestRow }>(
      ctx,
      async (ledger) => {
        const verified = ledger.verifiedCaller;
        if (verified.kind === 'run') {
          // A call without a token from inside a run's tree is the run's: through its pipe.
          const pipe = (await ledger.run(verified.run))?.pipe;
          if (!pipe) {
            throw new RefusedError(`nothing serves run ${verified.run}'s calls: it has no pipe`);
          }
          return { pipe, run: verified.run };
        }
        return {
          request: await ledger.raiseRequest({
            ...(to === undefined ? {} : { to }),
            question,
            ...extra,
          }),
        };
      },
      { poke: true },
    );
    if ('request' in raised) {
      const { request } = raised;
      ctx.io.stdout(
        ctx.json
          ? `${JSON.stringify({ request: request.id, to: request.addressee, state: request.state })}\n`
          : `request ${shortId(request.id)} to ${request.addressee} is open; its answer comes to your inbox\n`,
      );
      return;
    }
    address = raised.pipe;
    call = {
      v: PIPE_INTERFACE,
      type: 'request',
      run: raised.run,
      pid: process.pid,
      ...(to === undefined ? {} : { to }),
      question,
      ...extra,
    };
  }
  const reply = await sendToPipe(address, call);
  if (!reply.ok) throw new RefusedError(reply.refused);
  const where = to ?? 'the agent that started yours';
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify({ request: reply.request ?? null, to: to ?? 'parent', state: 'open', endTurn: true })}\n`
      : `raised request ${shortId(reply.request ?? '')} to ${where}; ${END_TURN}\n`,
  );
}

/** `request you "q"`, `request <person> "q"` or `request "q"`: who it names, if anyone, and the question. */
function addressed(words: readonly string[]): { to: string | undefined; question: string } {
  const [head, ...rest] = words;
  const named =
    rest.length > 0 &&
    head !== undefined &&
    /^[a-z][a-z0-9-]*$/.test(head) &&
    (rest.length === 1 || head === 'you');
  return named
    ? { to: head, question: rest.join(' ') }
    : { to: undefined, question: words.join(' ') };
}

export const requestCommand: CommandSpec = {
  name: 'request',
  summary:
    'ask the agent that started you, a person, or you for a decision or an answer (a run: its turn ends on it)',
  needsHome: false,
  configure(command) {
    command
      .argument(
        '<words...>',
        'a person, or `you` for your session, then what you need decided or answered; with no person it goes to the agent that started you',
      )
      .option(
        '--proposals <file>',
        "a sync's proposals (a JSON list) to you, answered all, none or their numbers",
      );
  },
  async run(ctx, args, options) {
    const { to, question } = addressed((args[0] as string[]).map(String));
    await run(
      ctx,
      to,
      question,
      typeof options.proposals === 'string' ? options.proposals : undefined,
    );
  },
};
