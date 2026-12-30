// A review by a tool's own reviewer (`review = "built-in"`): what the reviewer is told, and the one
// form its answer takes, whoever looked: pass or fail, and the findings with file and line. A tool
// with no reviewer of its own gets antctl's review text instead, and the answer says which it was.
// Pure.
import { BUILT_IN, type Reviewer, type ReviewResult } from '../adapters/contract.js';
import { PRODUCT_NAME } from '../name.js';
import type { Report } from '../reports/report.js';
import type { Finding } from '../reports/types.js';
import { pathIn } from '../files/folders.js';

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
  /** The short id of the reviewed task, which a job's verdict names when there is no commit. */
  reviewed?: string;
}

/** antctl's own review text, for a tool that has no reviewer. */
const OWN_TEXT =
  'Review the change for what goes wrong: bugs, broken edge cases, wrong results, lost data, security holes, and places where it does not do what it says. Read the files it touches where you need to, to be sure; report only what you checked. Change no file.';

const RULES =
  'A finding is something that goes wrong, with its file and line; leave remarks about style out. The change passes only when there is none. Never pass what you did not look at.';

const LINES =
  'Write each finding as one line `- <file>:<line>: <what goes wrong>`, or `No findings.`';

/** The one form a job's reviewer answers in. */
const BLOCK = [
  'End your reply with this JSON block, and nothing after it:',
  '```json',
  '{"pass": false, "findings": [{"file": "src/a.js", "line": 12, "what": "what goes wrong"}]}',
  '```',
  'With nothing to find, answer `"pass": true` and `"findings": []`. Your reply is the answer: hand in no report.',
].join('\n');

/** Asked once more when a job's answer can't be read. */
export const BLOCK_AGAIN = `Your answer can't be read. Reply with the JSON block only, for the review you just did.\n${BLOCK}`;

/** What a slim run is told in place of the worker prompt, which asks for a report. */
export const JOB_REVIEW_PROMPT = `You are a reviewer run by ${PRODUCT_NAME}. Do only the review your brief asks for. Read what you need, change no file, and end your reply as the brief says.`;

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
    return input.form === 'job'
      ? 'There is no change to look at. Say so: nothing was reviewed.'
      : 'There is no change to look at. Answer blocked and say so: nothing was reviewed.';
  }
  const file = input.file.replaceAll('\\', '/');
  const own = input.reviewer;
  const change = `The change to review is the unified diff in the file ${file}. It is the whole change: review that and no other diff. ${PRODUCT_NAME} wrote that file for you; it may lie outside the project's folder, and reading it is part of this job.`;
  if (own?.reads) return `${change} Change no file.`;
  const how =
    own?.ask === undefined
      ? `${OWN_TEXT}\n${change}`
      : own.ask.replaceAll('{change}', file).replaceAll('{effort}', input.effort ?? 'medium');
  const form = input.form === 'script' ? [] : [input.form === 'job' ? BLOCK : LINES];
  return [how, RULES, ...form].join('\n');
}

/** `reply` with who looked at the top, where it is part of the findings. */
export function saying(reply: string, look: Look): string {
  return `${look.line}\n\n${reply}`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A path inside `cwd` as the flow's other steps would name it. */
function near(file: string, cwd: string): string {
  return file === '' ? '' : (pathIn(cwd, file) ?? file);
}

/** What a reviewer said: whether it passed the change, and what it found. */
export interface Said {
  pass: boolean;
  findings: { file: string; line?: number | undefined; what: string }[];
}

const NOTHING_LOOKED_AT = 'There was no change to look at, so nothing was reviewed.';
const UNREADABLE = "The reviewer's answer can't be read, so this is no pass.";

/** The end of the object that opens at `from`, braces inside its strings not counted. */
function closing(text: string, from: number): number | undefined {
  let depth = 0;
  let quoted = false;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (char === '\\') at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return at;
  }
  return undefined;
}

/** A finding as a reviewer wrote it, or undefined when it says nothing. */
function findingOf(value: unknown): Said['findings'][number] | undefined {
  const one = (value ?? {}) as Record<string, unknown>;
  const what = [one.what, one.text, one.message].find(
    (text): text is string => typeof text === 'string' && text.trim() !== '',
  );
  if (what === undefined) return undefined;
  // A range (`12-15`) is its first line.
  const line = Number.parseInt(String(one.line ?? ''), 10);
  return {
    file: typeof one.file === 'string' ? one.file : '',
    ...(line > 0 ? { line } : {}),
    what,
  };
}

/** The last JSON object in `reply` with `pass` and `findings`, fenced or not. */
function blockOf(reply: string): Said | undefined {
  let found: Said | undefined;
  for (let at = reply.indexOf('{'); at >= 0; at = reply.indexOf('{', at + 1)) {
    const end = closing(reply, at);
    if (end === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(reply.slice(at, end + 1));
    } catch {
      continue;
    }
    const { pass, findings } = (value ?? {}) as Record<string, unknown>;
    if (typeof pass !== 'boolean' && pass !== 'yes' && pass !== 'no') continue;
    if (!Array.isArray(findings)) continue;
    const read = findings.map(findingOf);
    // A finding that can't be read would be lost: then the block is no answer.
    found = read.every((one) => one !== undefined)
      ? { pass: pass === true || pass === 'yes', findings: read }
      : undefined;
    at = end;
  }
  return found;
}

/** A line `- <file>:<line>: <text>`; the file may be in backticks or start with a drive letter. */
const FINDING_LINE =
  /^[ \t]*[-*][ \t]+`?((?:[A-Za-z]:)?[^:`\n]+?)`?:(\d+)(?:[-–]\d+)?`?:[ \t]*(\S.*)$/gm;

/** The findings written as lines in `text`. */
export function findingLines(text: string): Finding[] {
  return [...text.replace(/\r/g, '').matchAll(FINDING_LINE)].map((match) => ({
    file: match[1]!.trim(),
    line: Number(match[2]),
    text: match[3]!.trim(),
  }));
}

/** A line that is only a verdict, `review <id> approve`, with Markdown or a label around it. */
const VERDICT_LINE =
  /^[ \t>*_-]*(?:verdict[*_]*[ \t]*:[*_]*[ \t]*)?[`*_]*(review[ \t]+[0-9a-f]{7,40}[ \t]+(?:approve|changes-requested))[`*_.]*[ \t]*$/gim;

/** `report` with the verdict and findings its agent wrote in `text` but not in the report's fields. */
export function withVerdict(report: Report, text: string): Report {
  const findings = report.findings ?? findingLines(text);
  const named = report.outputs.some((one) => one.type === 'review');
  const verdicts =
    named || report.status !== 'done'
      ? []
      : new Set(
          [...text.replace(/\r/g, '').matchAll(VERDICT_LINE)].map((match) =>
            match[1]!
              .toLowerCase()
              .replace(/^review\s+/, '')
              .replace(/\s+/, ' '),
          ),
        );
  return {
    ...report,
    outputs: [...report.outputs, ...[...verdicts].map((value) => ({ type: 'review', value }))],
    ...(findings.length > 0 ? { findings } : {}),
  };
}

/** A reviewer's reply read: its JSON block, else its finding lines. Null when it says neither. */
export function readReview(reply: string | null): Said | null {
  if (reply === null) return null;
  const block = blockOf(reply);
  if (block) return block;
  const lines = findingLines(reply).map(({ file, line, text }) => ({ file, line, what: text }));
  if (lines.length > 0) return { pass: false, findings: lines };
  return /^[ \t>*_]*No findings\.[ \t*_]*$/m.test(reply) ? { pass: true, findings: [] } : null;
}

/**
 * The report of a job's review, which antctl writes from what the reviewer said. An answer that
 * can't be read gives no verdict, but its words (`reply`) are kept.
 */
export function jobReview(
  said: Said | null,
  look: Look,
  cwd: string,
  reply: string | null = null,
): Report {
  const report = { outputs: [], unsure: 'none', next: 'none' };
  if (said === null || look.empty) {
    const words = (reply ?? '').trim();
    const unread = words === '' ? UNREADABLE : `${UNREADABLE} It said:\n${words}`;
    return { ...report, status: 'blocked', summary: look.empty ? NOTHING_LOOKED_AT : unread };
  }
  const findings = said.findings.map((one) => ({
    file: near(one.file, cwd),
    ...(one.line === undefined ? {} : { line: one.line }),
    text: oneLine(one.what),
  }));
  // It passes only when it says so and names nothing.
  const pass = said.pass && findings.length === 0;
  const verdict = pass ? 'approve' : 'changes-requested';
  return {
    ...report,
    status: 'done',
    summary: `${look.line} ${pass ? 'pass' : 'fail'}: ${counted(findings.length)}`,
    findings,
    outputs: (look.shas.length > 0 ? look.shas : [look.reviewed ?? '']).map((sha) => ({
      type: 'review',
      value: `${sha} ${verdict}`,
    })),
  };
}

const counted = (count: number): string => `${count} finding${count === 1 ? '' : 's'}`;

/**
 * The reply of a flow step's or script's review whose answer antctl read (`reads`), in the form the
 * rest of antctl reads. One that can't be read is `blocked` and says so: it never counts as a pass.
 */
export function reviewReply(result: ReviewResult, look: Look, cwd: string): string {
  if (result === null || look.empty) {
    const why = look.empty ? NOTHING_LOOKED_AT : UNREADABLE;
    return `${why}\n\nANSWER: blocked\nSUMMARY: ${why}`;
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
  return `${lines}\n\nANSWER: ${pass ? 'pass' : 'fail'}\nSUMMARY: ${counted(findings.length)}\nUNSURE: none`;
}
