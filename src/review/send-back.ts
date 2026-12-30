// Whether a review's findings can go back to the job's author as a new job (P92 phase 3), in one
// place for the card and the command that sends them. Read-only.
import { shortId } from '../cli/ids.js';
import type { Ledger } from '../ledger/ledger.js';
import { fixCommands, mergeStandings } from '../merge/state.js';
import { COMMAND } from '../name.js';
import { verdictOf, type ReviewVerdict } from './verdict.js';

export interface NewestVerdict {
  /** The review's task id. */
  review: string;
  verdict: NonNullable<ReviewVerdict['verdict']>;
  findings: ReviewVerdict['findings'];
}

/** The newest review of `task` that has a verdict. */
export async function newestVerdict(
  ledger: Ledger,
  task: string,
): Promise<NewestVerdict | undefined> {
  for (const review of await ledger.reviewsOf(task)) {
    const said = await verdictOf(ledger, review);
    if (said?.verdict) return { review, verdict: said.verdict, findings: said.findings };
  }
  return undefined;
}

/** Why `task`'s findings can't go back to its author, or undefined when they can. */
export async function whyNotSent(
  ledger: Ledger,
  task: string,
): Promise<{ why: string; fix?: string } | undefined> {
  const short = shortId(task);
  const row = await ledger.task(task);
  if (row?.state !== 'done') {
    return {
      why: `task ${short} isn't done`,
      fix: `see where it is: \`${COMMAND} task ${short}\``,
    };
  }
  const entry = row.flowEntry === null ? undefined : await ledger.flowEntry(row.flowEntry);
  const run = entry ? await ledger.flowRun(entry.run) : undefined;
  if (run && run.state !== 'ended') {
    return {
      why: `task ${short} is a step of a flow that still runs`,
      fix: `wait for the run: \`${COMMAND} wait ${shortId(run.id)}\``,
    };
  }
  const newest = await newestVerdict(ledger, task);
  if (!newest) {
    return {
      why: `no review of task ${short} has a verdict`,
      fix: `ask for one: \`${COMMAND} second-opinion ${short}\``,
    };
  }
  if (newest.verdict === 'approve')
    return { why: `the newest review of task ${short} approves it` };
  const { state, fixedBy } = await mergeStandings(ledger)(task);
  if (fixedBy) {
    const by = shortId(fixedBy.task);
    if (fixedBy.needs) {
      const { go, drop } = fixCommands(fixedBy);
      const answer = fixedBy.needs === 'answer';
      return {
        why: `task ${short} is being fixed by task ${by} already, which ${answer ? 'waits for an answer' : 'stopped short'}`,
        fix: answer
          ? `see what it asks: \`${go}\``
          : `\`${go}\`${drop ? `, or \`${drop}\` to be free of it` : ''}`,
      };
    }
    return fixedBy.done
      ? {
          why: `task ${short} was fixed by task ${by} already`,
          fix: `review the fix: \`${COMMAND} second-opinion ${by}\``,
        }
      : {
          why: `task ${short} is being fixed by task ${by} already`,
          fix: `wait for it: \`${COMMAND} wait ${by}\``,
        };
  }
  if (state === 'undone') {
    return {
      why: `the merge of task ${short} was taken back`,
      fix: `merge it again first: \`${COMMAND} merge ${short}\``,
    };
  }
  return undefined;
}
