// What answering a proposal does (FR-14.16, ADR-0034 point 10; FR-02.07): `antctl answer` loads
// this for a lesson's or a sync's proposals. A lesson is answered share, keep or drop, which moves,
// leaves or deletes it with the answer. A sync's proposals are answered all, none or their numbers:
// the accepted ones are made here, as you, through the same entry as a typed command (the project,
// then persons, processes, setups, flows, settings and diffs; a setup in the folder it was proposed
// for); a diff is applied only while its file's hash is still the one it was made from, through the
// recorder, so file history has it as yours; one that no longer fits is named in the answer, for the
// analyzer to propose again. The answer, with what each did, then reaches the analyzer's task.
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { AppError, UsageError } from '../errors.js';
import type { Finding } from '../flows/schema.js';
import { readVersion, writeRecorded } from '../history/recorder.js';
import { LESSON_PROPOSAL } from '../ledger/ledger.js';
import { mustSee, visibleFor } from '../ledger/visible.js';
import { answerProposal } from '../lessons/propose.js';
import {
  acceptedIndexes,
  applyDiff,
  colonyFile,
  makingOrder,
  type Proposal,
  inProject,
  projectOfFolder,
} from '../sync/proposals.js';
import { SYNC_EVENTS } from '../sync/sources.js';
import type { Context } from './context.js';
import { shortId } from './ids.js';
import { redactionNotices, withLedger } from './open.js';

/** The last line a command printed, for the answer. */
function lastLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1) ?? ''
  );
}

/** Saves one accepted flow as you; a flow saved with errors says each, e.g. a person not accepted. */
async function makeFlow(ctx: Context, proposal: Proposal): Promise<string> {
  const { main } = await import('./main.js');
  const { findingLines, flowFile } = await import('../flows/load.js');
  const { blocking } = await import('../flows/check.js');
  const name = proposal.argv![2]!;
  // Made since the request was raised: `create flow` would replace it.
  if (existsSync(flowFile(ctx.home.dir, name))) {
    return `refused: the colony has a flow named ${name} by now; it stays as it is`;
  }
  let out = '';
  let err = '';
  const code = await main(['--colony', ctx.home.dir, ...proposal.argv!, '--json'], {
    ...ctx.io,
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
  });
  if (code !== 0) {
    const said = lastLine(err) || lastLine(out);
    return `refused or failed (exit ${code})${said ? `: ${said}` : ''}`;
  }
  const saved = JSON.parse(lastLine(out)) as {
    flow: string;
    findings: Finding[];
  };
  const errors = blocking(saved.findings);
  if (errors.length === 0) return `made: created flow ${saved.flow}`;
  return ['saved with errors', ...findingLines(errors).map((line) => `   ${line}`)].join('\n');
}

/** Makes one accepted command proposal as you; what it did, in a line. */
async function makeCommand(ctx: Context, proposal: Proposal): Promise<string> {
  const { main } = await import('./main.js');
  let output = '';
  const capture = (text: string): void => {
    output += text;
  };
  const code = await main(['--colony', ctx.home.dir, ...proposal.argv!], {
    ...ctx.io,
    stdout: capture,
    stderr: capture,
  });
  const said = lastLine(output);
  return code === 0
    ? `made${said ? `: ${said}` : ''}`
    : `refused or failed (exit ${code})${said ? `: ${said}` : ''}`;
}

/** What `setups use --json` printed; empty when it printed no object. */
interface Used {
  parts?: { kind: string; name: string; action: string }[];
  project?: { name: string; added: boolean } | null;
  findings?: { level: string; section: string; what: string; fix: string }[];
  start?: string;
  note?: string;
  message?: string;
  fix?: string;
  problems?: { what: string; fix: string }[];
}

function usedOf(out: string): Used {
  try {
    return JSON.parse(out) as Used;
  } catch {
    return {};
  }
}

/**
 * Makes one accepted setup as you, in the folder it was proposed for: what it made and how to
 * start it, or why not.
 */
async function makeSetup(ctx: Context, proposal: Proposal): Promise<string> {
  const { folder } = proposal;
  if (folder === undefined || !existsSync(folder)) {
    return `not made: the folder it was proposed for${folder === undefined ? '' : `, ${folder},`} is gone`;
  }
  const { main } = await import('./main.js');
  let out = '';
  let err = '';
  const code = await main(['--colony', ctx.home.dir, ...proposal.argv!, '--json'], {
    ...ctx.io,
    cwd: folder,
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
  });
  const used = usedOf(out);
  const under = (lines: readonly string[]): string[] => lines.map((line) => `   ${line}`);
  if (code !== 0) {
    const why = used.problems?.map((one) => `${one.what}; fix: ${one.fix}`) ?? [
      used.message === undefined
        ? lastLine(err)
        : `${used.message}${used.fix === undefined ? '' : `; fix: ${used.fix}`}`,
    ];
    return [`refused or failed (exit ${code})`, ...under(why)].join('\n');
  }
  const made = [
    ...(used.project?.added ? [`project ${used.project.name}`] : []),
    ...(used.parts ?? [])
      .filter((one) => one.action === 'add')
      .map((one) => `${one.kind} ${one.name}`),
  ];
  const warnings = (used.findings ?? []).map(
    (one) => `${one.level} (${one.section}): ${one.what}; ${one.fix}`,
  );
  return [
    `made: added ${made.join(', ')}`,
    ...under([
      `start it: ${used.start}`,
      ...(used.note === undefined ? [] : [used.note]),
      ...warnings,
    ]),
  ].join('\n');
}

/** Applies one accepted diff through the recorder, or says why it no longer fits. */
async function applyProposal(ctx: Context, proposal: Proposal): Promise<string> {
  const file = proposal.file!;
  const abs = colonyFile(ctx.home.dir, file);
  if (!abs) return `not applied: ${file} isn't a file of the colony`;
  const version = await readVersion(abs);
  const stale = `stale: ${file} changed since the diff was made; propose it again from its current content`;
  if (!version || version.text === null || version.hash !== proposal.hash) return stale;
  const changed = applyDiff(version.text, proposal.diff!);
  if (changed === undefined) return stale;
  await withLedger(ctx, (ledger) =>
    writeRecorded(ledger, ctx.home.dir, async () => {
      await writeFile(abs, changed);
      return [file.replace(/\\/g, '/').replace(/^\.\//, '')];
    }),
  );
  return `applied to ${file}`;
}

/** Answers a sync's proposals request: makes the accepted ones, then records what each did. */
async function answerSync(
  ctx: Context,
  id: string,
  answer: string,
  why: string | undefined,
  note: string | undefined,
  as: 'decide' | 'answer',
): Promise<string[]> {
  const { proposals, folder } = await withLedger(ctx, async (ledger) => {
    await ledger.mayAnswer(id, as);
    // The folder synced: the sync that fired the task the request came from.
    const task = (await ledger.request(id))?.task;
    const synced = (await ledger.history({ type: SYNC_EVENTS.requested }))
      .map((row) => row.body as Record<string, unknown>)
      .findLast((body) => task !== null && task !== undefined && body.task === task);
    const from = typeof synced?.folder === 'string' ? synced.folder : undefined;
    if (from !== undefined) {
      // The folder may have become a project, or been closed to some, since it was synced.
      await mustSee(
        await visibleFor(ledger, ctx.home.dir),
        projectOfFolder(await ledger.projects(), from),
      );
    }
    return { proposals: (await ledger.requestProposals(id)) ?? [], folder: from };
  });
  let accepted: number[];
  try {
    accepted = acceptedIndexes(answer, proposals.length);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error), {
      fix: `answer all, none, or numbers from 1 to ${proposals.length} (e.g. 1,3)`,
    });
  }
  const lines: string[] = [];
  for (const at of makingOrder(proposals, accepted)) {
    const proposal = proposals[at]!;
    let did: string;
    try {
      // A person is hired into the synced folder's project, made by an earlier proposal or before.
      const project =
        folder === undefined
          ? undefined
          : await withLedger(ctx, async (ledger) =>
              projectOfFolder(await ledger.projects(), folder),
            );
      did =
        proposal.kind === 'diff'
          ? await applyProposal(ctx, proposal)
          : proposal.kind === 'flow'
            ? await makeFlow(ctx, proposal)
            : proposal.kind === 'setup'
              ? await makeSetup(ctx, proposal)
              : await makeCommand(ctx, { ...proposal, argv: inProject(proposal.argv!, project) });
    } catch (error) {
      did = `failed: ${error instanceof AppError || error instanceof Error ? error.message : String(error)}`;
    }
    lines.push(`${at + 1}. ${proposal.title}: ${did}`);
  }
  const said =
    accepted.length === 0
      ? 'none'
      : [`accepted ${accepted.map((at) => at + 1).join(',')}`, ...lines].join('\n');
  const summary = note === undefined ? said : `${said}\n\n${note}`;
  const request = await withLedger(
    ctx,
    (ledger) => ledger.answerRequest(id, summary, why, undefined, as),
    {
      poke: true,
    },
  );
  return [
    `request ${shortId(request.id)} is answered: ${accepted.length === 0 ? 'none' : `${accepted.length} accepted`}`,
    ...lines,
  ];
}

/**
 * Answers request `id`, which holds a lesson's or a sync's proposals, does what the answer accepts
 * and says what it did. `note` follows the answer to a sync's, and joins the `why` of a lesson's.
 */
export async function answerProposals(
  ctx: Context,
  id: string,
  answer: string,
  options: { why: string | undefined; note: string | undefined; as: 'decide' | 'answer' },
): Promise<void> {
  const { why, note, as } = options;
  const lesson = await withLedger(
    ctx,
    async (ledger) => (await ledger.requestPurpose(id)).purpose === LESSON_PROPOSAL,
  );
  if (!lesson) {
    const lines = await answerSync(ctx, id, answer, why, note, as);
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ request: id, answered: true, lines })}\n`
        : lines.map((line) => `${line}\n`).join(''),
    );
    return;
  }
  const done = await withLedger(
    ctx,
    async (ledger) => {
      const reason = [why, note].filter((one) => one !== undefined).join('\n\n') || undefined;
      return answerProposal(ledger, ctx.home.dir, id, answer, reason);
    },
    { poke: true },
  );
  const short = shortId(done.lesson?.id ?? '');
  const lines = [`request ${shortId(id)} is answered: ${done.answer}`];
  if (done.answer === 'share') lines.push(`lesson ${short} is shared: ${done.shared}`);
  if (done.answer === 'keep') lines.push(`lesson ${short} stays ${done.lesson?.person}'s`);
  if (done.answer === 'drop') lines.push(`lesson ${short} is deleted; file history keeps it`);
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify({ request: id, answer: done.answer, lesson: done.lesson?.id ?? null })}\n`
      : lines.map((line) => `${line}\n`).join(''),
  );
  for (const line of redactionNotices(done.recorded)) ctx.io.stderr(`${line}\n`);
}
