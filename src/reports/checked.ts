// What is known about a job that says it's done (P71): whether antctl ran its check and how that
// went, the files its report names that aren't there, and whether its agent reported at all. antctl
// can't know that work is right, so the words never say "verified".
import { COMMAND } from '../name.js';

/** What a run's end and its report record of it. */
export interface Checked {
  /** `passed` or `failed` when antctl ran the job's check; `none` when it has none, or none ran. */
  state: 'passed' | 'failed' | 'none';
  /** The check's command, when it ran. */
  command: string | null;
  /** Why it failed: its exit code, or that it took too long. */
  why: string | null;
  /** The end of what a failed check printed. */
  tail: string | null;
  /** The files its report names that weren't there when it ended. */
  missing: string[];
  /** True when the agent handed in no report and antctl wrote it from the work it saw. */
  noReport: boolean;
}

/** `checked`, read from a run's end row and its report's writer. */
export function checkedOf(
  end: Readonly<Record<string, unknown>> | undefined,
  by: string | undefined,
): Checked {
  const text = (key: string): string | null =>
    typeof end?.[key] === 'string' ? (end[key] as string) : null;
  const state = end?.checked === 'passed' || end?.checked === 'failed' ? end.checked : 'none';
  return {
    state,
    command: text('check'),
    why: text('check_why'),
    tail: text('check_tail'),
    missing: Array.isArray(end?.missing)
      ? end.missing.filter((one): one is string => typeof one === 'string')
      : [],
    noReport: by === COMMAND,
  };
}

/** It in plain words, to go after "done": `check passed: npm test`, `not checked`. */
export function checkedWords(checked: Checked): string {
  const named = checked.command === null ? '' : `: \`${checked.command}\``;
  return [
    ...(checked.noReport ? ['no report from the agent'] : []),
    ...(checked.missing.length > 0 ? [`file missing: ${checked.missing.join(', ')}`] : []),
    checked.state === 'passed'
      ? `check passed${named}`
      : checked.state === 'failed'
        ? `check failed${named}${checked.why === null ? '' : ` (${checked.why})`}`
        : 'not checked',
  ].join(', ');
}
