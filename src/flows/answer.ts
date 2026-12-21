// Reading a flow step's answer block (core-design section 4, P26 point 4): tolerant of form, strict
// on meaning. The answer must name exactly one allowed answer and is never guessed between two.
// Pure.
import type { SnapStep } from './engine.js';
import { RESERVED_ANSWERS } from './schema.js';

export interface ReadOutput {
  name: string;
  kind: 'text' | 'file';
  value: string;
}

export interface ReadAnswer {
  /** The one allowed answer the block names. */
  answer?: string;
  /** Allowed answers it names more than one of, when there is no single answer. */
  ambiguous?: string[];
  /** True when the reply has an ANSWER line at all, readable or not (P27 point 4). */
  written: boolean;
  summary?: string;
  outputs: ReadOutput[];
  unsure?: string;
  ask?: { to: string; question: string };
}

/** Labels of the block. `RETRY` and `SIDE` are read as labels so they end a field, but not used. */
const LABELS = ['ANSWER', 'SUMMARY', 'OUTPUTS', 'UNSURE', 'ASK', 'RETRY', 'SIDE'] as const;

/**
 * A label at the start of a line, allowing Markdown around it (`**ANSWER:**`, `**ANSWER**:`,
 * `- ANSWER:`, `## ANSWER:`) (P27 point 4).
 */
const LABEL_LINE = new RegExp(
  `^\\s*(?:[-*>]\\s*|#{1,6}\\s*)?(?:\\*\\*|__)?(${LABELS.join('|')})(?:\\*\\*|__)?\\s*:(?:\\*\\*|__)?\\s?(.*)$`,
  'i',
);

/** A code fence or a rule on a line of its own. */
const FENCE_LINE = /^\s*(```[\w-]*|---+|\*\*\*+)\s*$/;

/** Quotes, backticks, emphasis, angle brackets and a closing full stop around a word. */
function cleanWord(text: string): string {
  return text
    .trim()
    .replace(/^[\s"'`*_<[(]+|[\s"'`*_>\])]+$/g, '')
    .replace(/[.!]+$/, '')
    .trim();
}

/** `Needs Decision`, `needs_decision` and `needs-decision` are one answer. */
function normal(text: string): string {
  return cleanWord(text)
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

const isNone = (text: string): boolean => /^(none|n\/a|-)?\.?$/i.test(cleanWord(text));

/** The allowed answers: the step's own, then the reserved ones. */
function allowedOf(step: SnapStep): string[] {
  return [...new Set([...step.answers, ...RESERVED_ANSWERS])];
}

/**
 * The answer a value names. One allowed answer, written however it is quoted or capitalised, is it.
 * A list of several allowed answers (`pass | fail`, `pass or fail`) is ambiguous. Anything else,
 * words around an answer included, names none: it is not guessed.
 */
function answerOf(
  value: string,
  allowed: readonly string[],
): Pick<ReadAnswer, 'answer' | 'ambiguous'> {
  const whole = normal(value);
  const exact = allowed.find((name) => name.toLowerCase() === whole);
  if (exact !== undefined) return { answer: exact };
  const parts = value
    .split(/\||,|\/|;|\s+or\s+/i)
    .map(normal)
    .filter((part) => part !== '');
  if (parts.length < 2) return {};
  const named = parts.map((part) => allowed.find((name) => name.toLowerCase() === part));
  if (named.some((name) => name === undefined)) return {};
  const unique = [...new Set(named as string[])];
  return unique.length > 1
    ? { ambiguous: unique }
    : unique.length === 1
      ? { answer: unique[0]! }
      : {};
}

interface Block {
  /** The text above the block. */
  body: string;
  fields: Partial<Record<Lowercase<(typeof LABELS)[number]>, string>>;
}

/** Splits a reply into the text above its block and the block's fields (the last ANSWER's block). */
function blockOf(text: string): Block {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const isLabel = (line: string | undefined): boolean =>
    line !== undefined && LABEL_LINE.test(line);
  let last = -1;
  for (let at = 0; at < lines.length; at += 1) {
    const match = LABEL_LINE.exec(lines[at]!);
    if (match !== null && match[1]!.toUpperCase() === 'ANSWER') last = at;
  }
  if (last < 0) {
    // No ANSWER: the block's start is the first label line at the end of the reply, if any (a
    // closing fence and blank lines after it don't count).
    let tail = lines.length;
    while (tail > 0 && /^\s*(```)?\s*$/.test(lines[tail - 1] ?? '')) tail -= 1;
    let first = tail;
    while (first > 0 && isLabel(lines[first - 1])) first -= 1;
    last = first < tail ? first : -1;
    if (last < 0) return { body: lines.join('\n').trim(), fields: {} };
  }
  let start = last;
  while (start > 0 && isLabel(lines[start - 1])) start -= 1;
  let end = start;
  // A code fence or rule opening the block belongs to it, not to the output.
  while (
    end > 0 &&
    (FENCE_LINE.test(lines[end - 1] ?? '') || (lines[end - 1] ?? '').trim() === '')
  ) {
    end -= 1;
  }
  const body = lines.slice(0, end).join('\n').trim();
  const fields: Block['fields'] = {};
  let current: keyof Block['fields'] | undefined;
  for (const line of lines.slice(start)) {
    // A fence line is the block's closing one (the opening one is above `start`): the block ends.
    if (FENCE_LINE.test(line) && Object.keys(fields).length > 0) break;
    // A blank line after a field's text ends the field, so a closing sentence isn't part of it.
    if (line.trim() === '' && current !== undefined && fields[current]!.trim() !== '') {
      current = undefined;
      continue;
    }
    const match = LABEL_LINE.exec(line);
    if (match !== null) {
      const label = match[1]!.toLowerCase() as keyof Block['fields'];
      if (fields[label] !== undefined) {
        current = undefined;
        continue;
      }
      current = label;
      fields[label] = match[2]!.trimEnd();
    } else if (current !== undefined) {
      fields[current] = `${fields[current]}\n${line}`.replace(/^\n/, '');
    }
  }
  for (const key of Object.keys(fields) as (keyof Block['fields'])[]) {
    fields[key] = fields[key]!.replace(/\n?\s*```\s*$/, '').trim();
  }
  return { body, fields };
}

/** `## <name>` sections of the body whose heading is one of `gives`. */
function sectionsOf(body: string, gives: readonly string[]): ReadOutput[] {
  const wanted = new Map(gives.map((name) => [name.toLowerCase(), name]));
  const outputs: ReadOutput[] = [];
  let current: { name: string; lines: string[] } | undefined;
  const close = (): void => {
    if (current === undefined) return;
    outputs.push({ name: current.name, kind: 'text', value: current.lines.join('\n').trim() });
    current = undefined;
  };
  for (const line of body.split('\n')) {
    const heading = /^#{2}\s+(.*?)\s*#*\s*$/.exec(line);
    const name = heading === null ? undefined : wanted.get(cleanWord(heading[1]!).toLowerCase());
    if (name !== undefined) {
      close();
      current = { name, lines: [] };
    } else if (current !== undefined) {
      current.lines.push(line);
    }
  }
  close();
  return outputs.filter((output) => output.value !== '');
}

/** `name=path` entries, one per line, `;` or `, `. Entries without a name and a path are left out. */
function filesOf(text: string): ReadOutput[] {
  if (isNone(text)) return [];
  const out: ReadOutput[] = [];
  const entries = text
    .split(/\r?\n|;|,\s+(?=[\w.-]+\s*=)/)
    .map((entry) => entry.trim().replace(/^[-*]\s+/, ''))
    .filter((entry) => entry !== '');
  for (const entry of entries) {
    const at = entry.indexOf('=');
    if (at < 1) continue;
    const name = cleanWord(entry.slice(0, at));
    const path = cleanWord(entry.slice(at + 1));
    if (/^[\w.@-]+$/.test(name) && path !== '') out.push({ name, kind: 'file', value: path });
  }
  return out;
}

/** `to | question`: who to ask, then the one question. Both are needed. */
function askOf(text: string): ReadAnswer['ask'] {
  const at = text.indexOf('|');
  if (at < 0) return undefined;
  const to = cleanWord(text.slice(0, at));
  const question = text.slice(at + 1).trim();
  return to === '' || question === '' ? undefined : { to, question };
}

/**
 * Reads a step's reply. The answer is the ANSWER line's, when it names exactly one of the step's
 * answers or a reserved one (`blocked`, `needs-decision`). `## <name>` sections matching the step's
 * `gives` are its text outputs; with none, the text above the block is the one output when the step
 * gives exactly one name. `OUTPUTS: name=path` entries are file outputs, and replace a text output
 * of the same name.
 */
export function readAnswer(text: string, step: SnapStep): ReadAnswer {
  const { body, fields } = blockOf(text);
  const result: ReadAnswer = { outputs: [], written: fields.answer !== undefined };
  if (fields.answer !== undefined) {
    // The answer is one line: the first with text (a sentence under the block isn't part of it).
    const line = fields.answer.split('\n').find((one) => one.trim() !== '') ?? '';
    const read = answerOf(line, allowedOf(step));
    if (read.answer !== undefined) result.answer = read.answer;
    if (read.ambiguous !== undefined) result.ambiguous = read.ambiguous;
  }
  const summary = fields.summary?.trim();
  if (summary !== undefined && summary !== '') result.summary = summary;
  const unsure = fields.unsure?.trim();
  if (unsure !== undefined && !isNone(unsure)) result.unsure = unsure;
  if (fields.ask !== undefined) {
    const ask = askOf(fields.ask);
    if (ask !== undefined) result.ask = ask;
  }
  let outputs = step.gives.length > 0 ? sectionsOf(body, step.gives) : [];
  if (outputs.length === 0 && step.gives.length === 1 && body !== '') {
    outputs = [{ name: step.gives[0]!, kind: 'text', value: body }];
  }
  const files = fields.outputs === undefined ? [] : filesOf(fields.outputs);
  const named = new Set(files.map((file) => file.name));
  result.outputs = [...outputs.filter((output) => !named.has(output.name)), ...files];
  return result;
}
