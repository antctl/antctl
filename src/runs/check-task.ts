// The check task (ADR-0025, FR-15.16, FR-04.17): one fixed prompt, the same for every tool, and its
// passing rule. It passes only on a `done` report with the summary `check passed` handed in through
// `antctl report`, so the tool started, ran a command in "don't ask" mode with only antctl's
// setup, used its run token, and its report was recorded. A report only printed fails it.
import { randomInt } from 'node:crypto';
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

// `check --tool`'s two turns: a word to remember, then the report that holds it, which only the
// same session knows.

/** Two syllables and two digits, e.g. `kavo42`. */
export function checkWord(): string {
  const pick = (from: string): string => from[randomInt(from.length)]!;
  const syllable = (): string => pick('bdfgklmnprstv') + pick('aeiou');
  return `${syllable()}${syllable()}${randomInt(10, 100)}`;
}

export const toolCheckPrompt = (word: string): string =>
  [
    'This is a check run in two steps.',
    `Remember this word: ${word}`,
    'Answer only "ok". Run no command and hand in no report: the next message says what to do.',
  ].join('\n');

/** The second turn's text: it doesn't hold the word. */
export const TOOL_CHECK_NEXT = [
  'Hand in the report now: run this one shell command, with the word I asked you to remember in place of <word>, then stop:',
  '',
  `${COMMAND} report --status done --summary "${CHECK_SUMMARY}: <word>" --outputs none --unsure none --next none`,
].join('\n');

export const TOOL_CHECK_CONTEXT = `You are on an ${COMMAND} check run: it only tests that you can remember a word from one message to the next, run a command and hand in a report. Do what each message says.\n`;

/** A done report that holds the word, after two turns or more; printed counts, with a warning. */
export function toolCheckPassed(
  outcome: Pick<RunOutcome, 'reason' | 'report' | 'turns'>,
  word: string,
): boolean {
  if (outcome.reason !== 'report' || !outcome.report || outcome.turns < 2) return false;
  const { status, summary } = outcome.report.report;
  return status === 'done' && summary.toLowerCase().includes(word);
}
