// A review by a tool's own reviewer (`review = "built-in"`): what the reviewer is told, and the one
// form its answer takes, whoever looked: pass or fail, and the findings with file and line. A tool
// with no reviewer of its own gets antctl's review text instead, and the answer says which it was.
// Pure.
import path from 'node:path';
import { BUILT_IN, type Reviewer, type ReviewResult } from '../adapters/contract.js';
import { PRODUCT_NAME } from '../name.js';

export { BUILT_IN };

/** How the answer is handed back: a flow step's block, a script's shape, or a job's report. */
export type ReviewForm = 'flow' | 'script' | 'job';

/** What one review run is: who looks, how its answer is read, and what it looked at. */
export interface Look {
  /** Said at the top of the result: who looked. */
  line: string;
  form: ReviewForm;
  /** The answer is read from what the tool kept, not written by the agent. */
  reads: boolean;
  /** There was no change to look at. */
  empty: boolean;
  /** The commits a job's verdict is given for. */
  shas: string[];
}

/** The shape a flow script gets back from a built-in review. */
export const REVIEW_SHAPE = {
  pass: 'yes/no',
  findings: [{ file: 'text', 'line?': 'number', what: 'text' }],
};

/** antctl's own review text, for a tool that has no reviewer. */
const OWN_TEXT =
  'Review the change for what goes wrong: bugs, broken edge cases, wrong results, lost data, security holes, and places where it does not do what it says. Read the files it touches where you need to, to be sure; report only what you checked. Change no file.';

const RULES =
  'A finding is something that goes wrong, with its file and line; leave remarks about style out. The change passes only when there is none. Never pass what you did not look at.';

const LINES =
  'Write each finding as one line `- <file>:<line>: <what goes wrong>`, or `No findings.`';

export function reviewLine(title: string, reviewer: Reviewer): string {
  return reviewer === null
    ? `Reviewed by: ${PRODUCT_NAME}'s review text (${title} has no reviewer of its own).`
    : `Reviewed by: ${title}'s built-in ${reviewer.name}.`;
}

/** What the reviewer is told besides the step's or job's own words. */
export function reviewAsk(input: {
  reviewer: Reviewer;
  /** The file holding the change, a unified diff. */
  file: string;
  empty: boolean;
  effort: string | undefined;
  form: ReviewForm;
}): string {
  if (input.empty) {
    return 'There is no change to look at. Answer blocked and say so: nothing was reviewed.';
  }
  const file = input.file.replaceAll('\\', '/');
  const own = input.reviewer;
  const change = `The change to review is the unified diff in the file ${file}. It is the whole change: review that and no other diff.`;
  if (own?.reads) return `${change} Change no file.`;
  const how =
    own?.ask === undefined
      ? `${OWN_TEXT}\n${change}`
      : own.ask.replaceAll('{change}', file).replaceAll('{effort}', input.effort ?? 'medium');
  return [how, RULES, ...(input.form === 'script' ? [] : [LINES])].join('\n');
}

/** `reply` with who looked: in a job's summary, else at the top, where it is part of the findings. */
export function saying(reply: string, look: Look): string {
  if (look.form !== 'job') return `${look.line}\n\n${reply}`;
  return reply.replace(
    /^([ \t>*_-]*SUMMARY[*_]*[ \t]*:[*_]*)[ \t]*/im,
    (_, label: string) => `${label} ${look.line} `,
  );
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A path inside `cwd` as the flow's other steps would name it. */
function near(file: string, cwd: string): string {
  const relative = path.relative(cwd, file);
  return relative === '' || relative.startsWith('..') || path.isAbsolute(relative)
    ? file
    : relative.replaceAll('\\', '/');
}

/** A job's report, as an agent would have written it. */
function jobReport(status: string, summary: string, outputs: string[]): string {
  return [
    `STATUS: ${status}`,
    `SUMMARY: ${summary}`,
    `OUTPUTS: ${outputs.length > 0 ? outputs.join('; ') : 'none'}`,
    'UNSURE: none',
    'NEXT: none',
  ].join('\n');
}

/**
 * The reply of a review whose answer antctl read (`reads`), in the form the rest of antctl reads.
 * One that can't be read is `blocked` and says so: it never counts as a pass.
 */
export function reviewReply(result: ReviewResult, look: Look, cwd: string): string {
  if (result === null || look.empty) {
    const why = look.empty
      ? 'There was no change to look at, so nothing was reviewed.'
      : "The reviewer's answer can't be read, so this is no pass.";
    return look.form === 'job'
      ? jobReport('blocked', why, [])
      : `${why}\n\nANSWER: blocked\nSUMMARY: ${why}`;
  }
  const pass = result.findings.length === 0;
  const findings = result.findings.map((one) => ({
    file: near(one.file, cwd),
    ...(one.line === undefined ? {} : { line: one.line }),
    what: oneLine(one.what),
  }));
  if (look.form === 'script') {
    return `\`\`\`json\n${JSON.stringify({ pass, findings })}\n\`\`\``;
  }
  const lines = pass
    ? 'No findings.'
    : findings.map((one) => `- ${one.file}:${one.line ?? 1}: ${one.what}`).join('\n');
  const count = `${findings.length} finding${findings.length === 1 ? '' : 's'}`;
  if (look.form === 'flow') {
    return `${lines}\n\nANSWER: ${pass ? 'pass' : 'fail'}\nSUMMARY: ${count}\nUNSURE: none`;
  }
  const verdict = pass ? 'approve' : 'changes-requested';
  return jobReport(
    'done',
    `${pass ? 'pass' : 'fail'}: ${count}${pass ? '' : `\n${lines}`}`,
    look.shas.map((sha) => `review ${sha} ${verdict}`),
  );
}
