// The one report format (ADR-0025, FR-10.07–FR-10.10): five labelled fields, checked at once so an
// agent can fix a mistake in the same turn. One parser for `antctl report` and for a report found
// in a run's last output (the fallback).
import { COMMAND } from '../name.js';
import { BUILT_IN_OUTPUT_TYPES, type Finding, type OutputTypes } from './types.js';
import { readSpan } from '../units.js';

export const STATUSES = ['done', 'partial', 'blocked', 'failed', 'needs-decision'] as const;
export type ReportStatus = (typeof STATUSES)[number];

export const LABELS = ['STATUS', 'SUMMARY', 'OUTPUTS', 'UNSURE', 'NEXT'] as const;
type Label = (typeof LABELS)[number];

export interface ReportOutput {
  /** A known type, or `unknown` with the entry's raw text as its value (FR-10.10). */
  type: string;
  value: string;
  /** Its type waits for an outcome (FR-09.29, P08 point 0.18). */
  outcome?: true;
}

export interface Report {
  status: ReportStatus;
  summary: string;
  outputs: ReportOutput[];
  /** What a review found, whole, each with its file and line (P92). */
  findings?: Finding[];
  unsure: string;
  next: string;
  /** A `blocked` report's `--waits-for` (ADR-0025 point 5): a task, a request, a message, a time. */
  waitsFor?: Waits;
  /** A `needs-decision` report's `--to`: who its request is for, `you` or a person's name. */
  to?: string;
  /**
   * For a flow step's report (P26 point 6): the answer it gave (`report --answer`, or read from the
   * reply's ANSWER line). The step's own answers are checked where the step is known.
   */
  answer?: string;
  /** `antctl` when the harness wrote this report from the run's work, not the agent (P19 point 10). */
  by?: typeof COMMAND;
  /** True when a one-answer step's reply named no answer and its only answer was taken (P27 point 4). */
  implied?: boolean;
  /** A flow step's outputs written as files (`report --outputs name=path`), by name. */
  flowOutputs?: { name: string; path: string }[];
  /** A flow step's `--ask "<to> | <question>"`: who is asked, and the one question. */
  ask?: { to: string; question: string };
}

export const WAIT_KINDS = ['task', 'request', 'message', 'time'] as const;

/** What a `blocked` report waits for; a time is an ISO time by the time it's stored. */
export interface Waits {
  kind: (typeof WAIT_KINDS)[number];
  value: string;
}

/** The `antctl report` call with every field, as the redo prompt and refusals show it. */
export const REPORT_USAGE =
  `${COMMAND} report --status <${STATUSES.join('|')}> --summary "<what was done>" ` +
  '--outputs "<type> <value>; …" (or none) --unsure "<what you weren\'t sure about>" (or none) ' +
  '--next "<what should happen next, and who>" (or none)';

/**
 * The fields as given, each possibly missing; `waits_for` and `to` come only with the command
 * (ADR-0025 point 5).
 */
export type ReportFields = Partial<
  Record<Lowercase<Label> | 'waits_for' | 'to' | 'answer' | 'ask', string>
>;

/** `name=path` entries (one per line, `;` or `, `): a flow step's file outputs. */
export function parseFlowOutputs(
  text: string,
): { name: string; path: string }[] | { problem: string } {
  const trimmed = text.trim();
  if (trimmed === '' || /^none\.?$/i.test(trimmed)) return [];
  const out: { name: string; path: string }[] = [];
  for (const entry of trimmed
    .split(/\r?\n|;|,\s+(?=[\w.-]+\s*=)/)
    .map((one) => one.trim().replace(/^[-*]\s+/, ''))
    .filter((one) => one !== '')) {
    const at = entry.indexOf('=');
    const name = at < 1 ? '' : entry.slice(0, at).trim();
    const file = at < 1 ? '' : entry.slice(at + 1).trim();
    if (!/^[\w.@-]+$/.test(name) || file === '') {
      return { problem: `the output "${entry}" isn't written as name=path` };
    }
    out.push({ name, path: file });
  }
  return out;
}

/**
 * A flow step's report, given with `--answer` (P26 point 6): the answer, and optionally its summary,
 * file outputs (`name=path`), what it was unsure of, and a question (`--ask "<to> | <question>"`). The
 * answer's own value is checked where the step is known; `blocked` and `needs-decision` map to the
 * report statuses of the same names.
 */
function checkAnswerReport(fields: ReportFields): Checked {
  const problems: string[] = [];
  const answer = (fields.answer ?? '').trim();
  if (answer === '') problems.push("--answer is empty: give one of the step's answers");
  const summary = (fields.summary ?? '').trim();
  const unsure = (fields.unsure ?? '').trim();
  let flowOutputs: { name: string; path: string }[] = [];
  if (fields.outputs !== undefined) {
    const parsed = parseFlowOutputs(fields.outputs);
    if ('problem' in parsed) problems.push(`--outputs: ${parsed.problem}`);
    else flowOutputs = parsed;
  }
  let ask: Report['ask'];
  if (fields.ask !== undefined) {
    const at = fields.ask.indexOf('|');
    const to = at < 0 ? '' : fields.ask.slice(0, at).trim();
    const question = at < 0 ? '' : fields.ask.slice(at + 1).trim();
    if (to === '' || question === '') problems.push('--ask is written "<to> | <question>"');
    else if (/^session:/i.test(to)) {
      problems.push(`--ask names ${to}, which a flow can't ask yet: ask you or a person`);
    } else ask = { to, question };
  }
  if (problems.length > 0) return { ok: false, problems };
  const key = answer.toLowerCase().replace(/[\s_]+/g, '-');
  const status: ReportStatus =
    key === 'blocked' ? 'blocked' : key === 'needs-decision' ? 'needs-decision' : 'done';
  return {
    ok: true,
    report: {
      status,
      summary: summary === '' ? `answer: ${answer}` : summary,
      outputs: flowOutputs.map((one) => ({ type: 'file', value: one.path })),
      unsure: ask ? ask.question : unsure === '' ? 'none' : unsure,
      next: 'none',
      answer,
      ...(flowOutputs.length > 0 ? { flowOutputs } : {}),
      ...(ask ? { ask } : {}),
      // A request goes to `you` or `person:<name>`, however the person was written.
      ...(ask && status === 'needs-decision' ? { to: askAddressee(ask.to) } : {}),
    },
  };
}

/** An `ASK` target as a request's addressee: `you`, or `person:<name>` with or without the prefix. */
export function askAddressee(to: string): string {
  return to.toLowerCase() === 'you' ? 'you' : `person:${to.replace(/^person:/i, '')}`;
}

export type Checked = { ok: true; report: Report } | { ok: false; problems: string[] };

const isUrl = (text: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(text).protocol);
  } catch {
    return false;
  }
};

/**
 * The entries of OUTPUTS: one per line or `;`, and `, ` before another `<type> ` also starts one
 * (e.g. `file a.txt, url https://x`). A comma in brackets, as in
 * `file a.md (new, in the folder)`, starts no new one. `none` (or nothing at all) is no outputs. An entry of a type
 * not in `types` is kept as `unknown` with its raw text (FR-10.10).
 */
export function parseOutputs(
  text: string,
  types: OutputTypes = BUILT_IN_OUTPUT_TYPES,
): { outputs: ReportOutput[] } | { problem: string } {
  const trimmed = text.trim();
  if (trimmed === '' || /^none\.?$/i.test(trimmed)) return { outputs: [] };
  const entries = trimmed
    .split(/\r?\n|;/)
    .flatMap((part) => part.split(/,\s+(?=[a-z][a-z0-9-]*\s)(?![^()]*\))/))
    .map((entry) => entry.trim().replace(/^[-*]\s+/, ''))
    .filter((entry) => entry !== '');
  const outputs: ReportOutput[] = [];
  for (const entry of entries) {
    const match = /^([a-z][a-z0-9-]*)\s+(\S.*)$/.exec(entry);
    if (!match) {
      return {
        problem: `the output "${entry}" has no type: write it as "<type> <value>", e.g. "file notes.md", or "none"`,
      };
    }
    const [, type, value] = match as unknown as [string, string, string];
    const known = types.get(type);
    if (!known) {
      outputs.push({ type: 'unknown', value: entry });
      continue;
    }
    if (known.value === 'url' && !isUrl(value.split(/\s+/)[0]!)) {
      return {
        problem: `the ${type} output "${value}" isn't a link starting with http:// or https://`,
      };
    }
    if (known.pattern !== undefined && !new RegExp(known.pattern, 'u').test(value.trim())) {
      return {
        problem: `the ${type} output "${value}" isn't in its form: write it like "${known.example}"`,
      };
    }
    outputs.push({ type, value, ...(known.outcome ? { outcome: true as const } : {}) });
  }
  return { outputs };
}

/** Checks the five fields; every problem at once, each saying what to fix (FR-10.13). */
export function checkReport(
  fields: ReportFields,
  now: number = Date.now(),
  types: OutputTypes = BUILT_IN_OUTPUT_TYPES,
): Checked {
  // A flow step's report (`--answer`) has its own fields (P26 point 6).
  if (fields.answer !== undefined) return checkAnswerReport(fields);
  const problems: string[] = [];
  const value = (label: Label): string | undefined => {
    const text = fields[label.toLowerCase() as Lowercase<Label>];
    return text === undefined ? undefined : text.trim();
  };
  for (const label of LABELS) {
    if (value(label) === undefined) problems.push(`${label} is missing`);
  }
  const status = value('STATUS')?.toLowerCase();
  if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) {
    problems.push(`STATUS "${value('STATUS')}" isn't one of ${STATUSES.join(', ')}`);
  }
  if (value('SUMMARY') === '') problems.push('SUMMARY is empty: say what was done in a few lines');
  for (const label of ['UNSURE', 'NEXT'] as const) {
    if (value(label) === '') problems.push(`${label} is empty: write "none" if there's nothing`);
  }
  let outputs: ReportOutput[] = [];
  const outputsText = value('OUTPUTS');
  if (outputsText !== undefined) {
    const parsed = parseOutputs(outputsText, types);
    if ('problem' in parsed) problems.push(`OUTPUTS: ${parsed.problem}`);
    else outputs = parsed.outputs;
  }
  let waitsFor: Waits | undefined;
  if (fields.waits_for !== undefined) {
    const parsed = parseWaits(fields.waits_for, now);
    if (typeof parsed === 'string') problems.push(`--waits-for: ${parsed}`);
    else waitsFor = parsed;
    if (status !== 'blocked') problems.push('--waits-for goes with STATUS blocked');
  }
  const to = fields.to?.trim();
  if (to !== undefined) {
    if (to === '') problems.push('--to is empty: name a person, or you');
    if (status !== 'needs-decision') problems.push('--to goes with STATUS needs-decision');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    report: {
      status: status as ReportStatus,
      summary: value('SUMMARY')!,
      outputs,
      unsure: value('UNSURE')!,
      next: value('NEXT')!,
      ...(waitsFor ? { waitsFor } : {}),
      ...(to ? { to } : {}),
    },
  };
}

/**
 * `--waits-for <kind> <value>` (ADR-0025 point 5): `task <id>`, `request <id>`, `message
 * <person|you>` or `time <when>`, `<when>` an ISO time or `+<span>` (`readSpan`) from `now`; or why not.
 */
export function parseWaits(text: string, now: number = Date.now()): Waits | string {
  const match = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(text);
  const kinds = WAIT_KINDS.join(', ');
  if (!match) return `write it as "<kind> <value>", the kind one of ${kinds}`;
  const kind = match[1]!.toLowerCase();
  const value = match[2]!;
  if (!(WAIT_KINDS as readonly string[]).includes(kind)) {
    return `"${kind}" isn't something to wait for: use one of ${kinds}`;
  }
  if (kind !== 'time') return { kind: kind as Waits['kind'], value };
  const ms = value.startsWith('+') ? readSpan(value.slice(1)) : undefined;
  // More than a date can hold is no time either.
  if (ms !== undefined && ms <= 3.2e13) {
    return { kind: 'time', value: new Date(now + ms).toISOString() };
  }
  const at = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || !Number.isFinite(at)) {
    return `"${value}" isn't a time: give an ISO time (e.g. 2026-12-24T09:00) or +<n> with ms, s, m, h, d or w (e.g. +30m)`;
  }
  return { kind: 'time', value: new Date(at).toISOString() };
}

/** A label at the start of a line, allowing Markdown around it (`**STATUS:**`, `- STATUS:`). */
const LABEL_LINE = new RegExp(
  `^\\s*(?:[-*>]\\s*)?(?:\\*\\*|__)?(${LABELS.join('|')})(?:\\*\\*|__)?\\s*:(?:\\*\\*|__)?\\s?(.*)$`,
  'i',
);

/**
 * The five fields from labelled text: the last report in it, when there's more than one. A field
 * runs until the next label. Returns the fields found, which `checkReport` then checks.
 */
export function fieldsFromText(text: string): ReportFields | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = LABEL_LINE.exec(lines[i]!);
    if (match && match[1]!.toUpperCase() === 'STATUS') start = i;
  }
  if (start < 0) return undefined;
  const fields: ReportFields = {};
  let current: Lowercase<Label> | undefined;
  for (const line of lines.slice(start)) {
    const match = LABEL_LINE.exec(line);
    if (match) {
      const label = match[1]!.toLowerCase() as Lowercase<Label>;
      if (fields[label] !== undefined) break;
      current = label;
      fields[label] = match[2]!.trimEnd();
    } else if (current !== undefined) {
      fields[current] = `${fields[current]}\n${line}`.replace(/^\n/, '');
    }
  }
  for (const key of Object.keys(fields) as Lowercase<Label>[]) {
    fields[key] = fields[key]!.replace(/\n```\s*$/, '').trim();
  }
  return fields;
}

/** The report in a run's last output, when it holds a valid one. */
export function reportFromText(
  text: string | null,
  types: OutputTypes = BUILT_IN_OUTPUT_TYPES,
): Report | undefined {
  if (!text) return undefined;
  const fields = fieldsFromText(text);
  if (!fields) return undefined;
  const checked = checkReport(fields, Date.now(), types);
  return checked.ok ? checked.report : undefined;
}
