// The text a run's prompt is made of, about where it works and what reached it: helpers of
// `start.ts`.
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { itemText } from '../cli/inbox.js';
import { shortId } from '../cli/ids.js';
import type { InboxItem, Ledger } from '../ledger/ledger.js';
import { projectOfItem } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { filesLine } from '../history/project.js';
import type { PreparedWorktree } from '../worktrees/worktrees.js';
import type { InFolder, StartDeps } from './start.js';

/**
 * What a run is told about inputs its brief names (P19 point 6): a suggestion, not a limit. It
 * reports blocked rather than search the disk for what isn't in its folder.
 */
export const INPUTS_LINE =
  "If the files your brief names aren't in this folder, don't search elsewhere for them: hand in your report with STATUS blocked and say what is missing.";

/** The same for a step of a flow script, whose whole reply is its answer. */
export const SCRIPT_INPUTS_LINE =
  "If the files you were told of aren't in this folder, don't search elsewhere for them: say what is missing and end with the line `ANSWER: blocked`.";

/** What a step of a flow script is told of the copy it works in (P74). */
export function copyLines(worktree: PreparedWorktree): string[] {
  return [
    `You work in ${worktree.dir}, a copy of the project's folder as it was when the copy was made. Others may work in copies of their own; what you change here is joined with theirs later.`,
    "Change files only here, never in the project's own folder. Don't commit: what you leave here is taken as it is.",
    SCRIPT_INPUTS_LINE,
  ];
}

/** What a run's prompt says about working in its project's folder itself (DESIGN A3). */
export function folderLines(project: string, place: InFolder, inputs = INPUTS_LINE): string[] {
  return [
    `You work in project ${project}'s own folder, ${place.folder}${place.note ? ` (${place.note})` : ''}, alongside its owner and other agents, who may change files there at the same time.`,
    ...(place.versionControl
      ? [
          "It has version control, but there's no branch or worktree for you: don't commit unless your brief says so. Every file you change, add or remove is recorded in file history with its earlier content, so it can be undone, and the list is added to your report.",
        ]
      : [
          'It has no version control: work in place. Every file you change, add or remove is recorded in file history with its earlier content, so it can be undone, and the list is added to your report; hand in the files you changed.',
        ]),
    inputs,
  ];
}

/** The answers to a task's requests since its last run (FR-10.19), as prompt lines. */
export async function answerLines(deps: StartDeps, task: string): Promise<string[]> {
  return (await deps.ledger.answersFor(task)).map(
    (request) =>
      `- You asked ${request.addressee}: ${request.question}\n  The answer (from ${request.answeredBy ?? request.addressee}): ${request.answer ?? ''}`,
  );
}

/**
 * The items a run on `lane` may be handed. One about a project whose companies leave the lane out
 * fails, and its sender hears why; its text goes nowhere.
 */
export async function allowedItems(
  ledger: Ledger,
  lane: { name: string; vendor: string; run_by?: string | undefined },
  items: readonly InboxItem[],
): Promise<InboxItem[]> {
  const out: InboxItem[] = [];
  for (const item of items) {
    const project = await projectOfItem(ledger, item);
    const not = project ? outsiders(await allowedCompanies(ledger, project), lane) : [];
    if (not.length === 0) out.push(item);
    else {
      await ledger.failItem(
        item,
        `item ${shortId(item.id)} for ${item.recipient} is about project ${project}, which ${not.join(' and ')} may not see (model ${lane.name})`,
      );
    }
  }
  return out;
}

/** Items for the run as prompt lines, each with its sender. */
export async function itemLines(deps: StartDeps, items: readonly InboxItem[]): Promise<string[]> {
  const lines: string[] = [];
  for (const item of items) {
    // A message from a run shows it, so `message --run` can answer (P33 point 3).
    const run = item.kind === 'message' && item.byRun ? ` (run ${shortId(item.byRun)})` : '';
    // A question from an agent you started (P38 point 3): how to answer it comes with it.
    const asked = item.kind === 'request' && item.request !== null ? item.request : undefined;
    const how =
      asked === undefined
        ? ''
        : ` (question ${shortId(asked)}: answer it with \`${COMMAND} answer ${shortId(asked)} "<answer>"\`, or pass it up with \`${COMMAND} answer ${shortId(asked)} --up\`)`;
    lines.push(
      `- From ${item.sender}${run}${how}: ${await itemText(deps.ledger, item, deps.settings)}`,
    );
  }
  return lines;
}

/**
 * A summary of a task's earlier runs (FR-09.09, FR-13.10), built from the ledger with no model
 * call: each run's lane, effort, end reason and report, and the answers and messages it was given.
 */
export async function earlierRuns(deps: StartDeps, task: string): Promise<string[]> {
  const { ledger } = deps;
  const lines: string[] = [];
  for (const run of await ledger.runs(task)) {
    if (run.state !== 'ended') continue;
    const report = await ledger.report(run.id);
    const parts = [
      `- Run ${shortId(run.id)} on ${run.lane}${run.effortUsed ? ` at ${run.effortUsed}` : run.effort ? ` at ${run.effort}` : ''} ended ${run.endReason ?? 'without a reason'}`,
    ];
    if (report) {
      parts.push(`  It reported ${report.status ?? '?'}: ${report.summary ?? ''}`);
      if (report.unsure && report.unsure !== 'none') parts.push(`  Unsure: ${report.unsure}`);
      if (report.next && report.next !== 'none') parts.push(`  Next: ${report.next}`);
    }
    // The files it changed in its project's folder, as the harness listed them (P16 phase 2).
    const files = report?.files ?? (await ledger.runFiles(run.id));
    if (files) parts.push(`  Files it changed: ${filesLine(files)}`);
    lines.push(parts.join('\n'));
  }
  for (const request of (await ledger.requests({ task })).reverse()) {
    if (request.state !== 'answered') continue;
    lines.push(
      `- Asked ${request.addressee}: ${request.question}\n  Answer: ${request.answer ?? ''}`,
    );
  }
  return lines;
}
