// `antctl request [<person|you>] "<question>"` (FR-10.18, FR-10.24; ADR-0024; P06 point 0.11; P38
// point 3): asks a person or you for a decision or an answer; with no addressee it asks the agent
// that started the asker (the session at the top), and reaches that agent's live run as its
// next turn. From a run it goes through the pipe serving the run,
// like `antctl report`: the serving process records it as the run's, and the agent is told to end
// its turn now; the run ends `waiting`, and the answer comes with its task's next run. A request you
// raise from your terminal ends nothing; its answer lands in your inbox. `--proposals <file>` hands
// in a sync's proposals (FR-14.16, ADR-0034 point 9): a JSON list, each diff's file hash filled in
// from the colony's file now and the diff checked against it, and each flow's file checked.
import { setupPath } from '../files/setup-path.js';
import { readTextFile } from '../files/text.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { RefusedError, UsageError } from '../errors.js';
import { readVersion } from '../history/recorder.js';
import {
  applyDiff,
  colonyFile,
  flowCommandOf,
  parseProposals,
  type Proposal,
} from '../sync/proposals.js';
import { COMMAND, PIPE_ENV } from '../name.js';
import { sendToPipe } from '../pipe/client.js';
import type { RequestRow } from '../ledger/ledger.js';
import { PIPE_INTERFACE, type RaiseRequest } from '../pipe/protocol.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';

const END_TURN = 'end your turn now, without a report: the answer comes with your next run';

/**
 * Checks each proposed flow before you see it: its file is setup (kept as an absolute path), its
 * name is new, and it has no error and names no one who doesn't exist, counting the persons and
 * processes proposed with it as known.
 */
async function checkFlows(ctx: Context, proposals: Proposal[]): Promise<void> {
  if (!proposals.some((one) => one.kind === 'flow')) return;
  const { findingLines, flowFile, flowName, knownActors } = await import('../flows/load.js');
  const { blocking, checkFlow } = await import('../flows/check.js');
  const { parseFlow } = await import('../flows/parse.js');
  const { withReadLedger } = await import('./read-ledger.js');
  const known = await withReadLedger(ctx, (ledger) => knownActors(ctx, ledger));
  for (const { argv } of proposals) {
    const [create, what, name] = argv ?? [];
    if (create !== 'create' || name === undefined) continue;
    if (what === 'person') known.persons.push(name);
    if (what === 'process') known.processes.push(name);
  }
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
  await checkFlows(ctx, proposals);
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
