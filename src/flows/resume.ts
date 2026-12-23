// The message a step gets when a loop back resumes its earlier session (P27 point 5): that the work
// came back to the step, only the inputs whose value changed since its last entry, and the answer
// lines again. Pure. The full brief isn't sent, since the session already holds it.
import { createHash } from 'node:crypto';
import { inlineFlags } from './brief.js';
import type { FlowSnapshot, SnapStep } from './engine.js';
import { RESERVED_ANSWERS } from './schema.js';

/** One input, as `stepInputs` resolves it (a text input over `inline_max` is already staged to a file). */
export interface ResumeInput {
  name: string;
  kind: 'text' | 'file';
  value: string;
  bytes: number;
}

/** A hash of an input's value, kept with the entry's run so the next entry can tell what changed. */
export function inputHash(input: { kind: 'text' | 'file'; value: string; bytes: number }): string {
  const text = input.kind === 'file' ? `${input.value}\n${input.bytes}` : input.value;
  return createHash('sha256').update(text).digest('hex');
}

/** The inputs' hashes by name, for the run's start-up row. */
export function inputHashes(inputs: readonly ResumeInput[]): Record<string, string> {
  return Object.fromEntries(inputs.map((input) => [input.name, inputHash(input)]));
}

/** The inputs whose hash differs from `before` (a name it lacks counts as changed). */
export function changedInputs<T extends ResumeInput>(
  inputs: readonly T[],
  now: Readonly<Record<string, string>>,
  before: Readonly<Record<string, string>>,
): T[] {
  return inputs.filter((input) => before[input.name] !== now[input.name]);
}

export interface ResumeBriefInput {
  step: SnapStep;
  /** Only the inputs that changed. */
  changed: readonly ResumeInput[];
  inlineMax: number;
  /** What changed in the files it was given, as text; empty for nothing. */
  files?: string;
  /** Lines to end with, e.g. how to hand the answer in by command. */
  reportLines?: readonly string[];
}

/** The resumed entry's first message. */
export function resumeBrief(input: ResumeBriefInput): string {
  const { step, changed, inlineMax } = input;
  const parts = [`The work came back to the step "${step.id}". Your session so far still applies.`];
  if (changed.length === 0) {
    parts.push('None of your inputs changed.');
  } else {
    const flags = inlineFlags(changed, inlineMax);
    const inlined: string[] = [];
    const listed: string[] = [];
    changed.forEach((one, at) => {
      if (flags[at]) inlined.push(`## ${one.name}\n${one.value.trim()}`);
      else listed.push(`- ${one.name}: ${one.value}`);
    });
    parts.push('These inputs changed since you last did the step:');
    if (inlined.length > 0) parts.push(inlined.join('\n\n'));
    if (listed.length > 0) parts.push(['Read these files:', ...listed].join('\n'));
  }
  if (input.files) parts.push(input.files);
  const allowed = [...new Set([...step.answers, ...RESERVED_ANSWERS])];
  parts.push(
    [
      'End your reply with the same ANSWER block as before.',
      `Answers: ${allowed.join(', ')}.`,
      ...(input.reportLines ?? []),
    ].join('\n'),
  );
  return parts.join('\n\n');
}

/** The parts of an entry row that say how it was entered. */
interface EntryRef {
  id: string;
  step: string;
  pass: number;
  seq: number;
  fromEntry: string;
  via: string;
}

/**
 * The earlier entry of the same step a loop back resumes: set only when `entry` was entered
 * through a back edge (the engine's rule: its step sits at or before the step it came from, and a
 * retry is no loop), and `step.resume` is on. It is the latest entry of that step in the same pass.
 */
export function resumedEntry<T extends EntryRef>(
  flow: FlowSnapshot,
  entries: readonly T[],
  entry: EntryRef,
): T | undefined {
  const own = flow.steps.find((one) => one.id === entry.step);
  if (own === undefined || !own.resume || entry.via === 'retry') return undefined;
  const source = entries.find((one) => one.id === entry.fromEntry);
  const before =
    source === undefined ? undefined : flow.steps.find((one) => one.id === source.step);
  if (before === undefined || own.index > before.index) return undefined;
  return entries
    .filter((one) => one.step === entry.step && one.pass === entry.pass && one.seq < entry.seq)
    .at(-1);
}
