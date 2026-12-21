// The check task (ADR-0025, FR-15.16, FR-04.17): one fixed prompt, the same for every tool, and its
// passing rule. It passes only on a `done` report with the summary `check passed` handed in through
// `antctl report`, so the tool started, ran a command in "don't ask" mode with only antctl's
// setup, used its run token, and its report was recorded. A report only printed fails it.
import { COMMAND } from '../name.js';
import type { RunOutcome } from './runner.js';

export const CHECK_SUMMARY = 'check passed';

/** The command the check task asks for, the same in every shell. */
export const CHECK_COMMAND = `${COMMAND} report --status done --summary "${CHECK_SUMMARY}" --outputs none --unsure none --next none`;

/** The check task's prompt. */
export const CHECK_PROMPT = [
  'This is a check run. There is nothing to do but hand in a report.',
  'Run this one shell command, exactly as written, then stop:',
  '',
  CHECK_COMMAND,
].join('\n');

/** Its start-up context (ADR-0008). */
export const CHECK_CONTEXT = `You are on an ${COMMAND} check run: it only tests that you can run a command and hand in a report.\n`;

/** True when a check task's run passed (ADR-0025's rule); case and a final full stop don't matter. */
export function checkPassed(outcome: Pick<RunOutcome, 'reason' | 'report'>): boolean {
  if (outcome.reason !== 'report' || outcome.report?.via !== 'command') return false;
  const { status, summary } = outcome.report.report;
  return status === 'done' && summary.trim().replace(/\.$/, '').toLowerCase() === CHECK_SUMMARY;
}
