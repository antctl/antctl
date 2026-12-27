// A flow step's brief (core-design sections 4 and 5, P26 point 4): the step's `does`, its `gets`
// inlined up to `inline_max` (else given as file paths, the step's tools raised to read), then only
// the answer lines that apply to the step. Pure; it follows P22's slim worker wording.
import type { FlowSnapshot, SnapStep } from './engine.js';
import { RESERVED_ANSWERS } from './schema.js';
import { replyAgain, repliesToScript, replyLines } from './script/reply.js';

export interface BriefInput {
  flow: FlowSnapshot;
  step: SnapStep;
  /** The step's `gets`, resolved: a `file` input's `value` is its path. */
  inputs: { name: string; kind: 'text' | 'file'; value: string; bytes: number }[];
  inlineMax: number;
  /** A script's agent that starts anew in a conversation: what was said in it so far (P74). */
  soFar?: { said: string; answer: string }[];
  /** Whether its agents may say that the flow's plan is wrong (P74). */
  doubts?: boolean;
  /** The inputs that were to come from another company than the writer's and didn't. */
  sameCompany?: string[];
  /** A built-in review: what the reviewer is told, and whether it writes an answer of its own. */
  review?: { ask: string; reads: boolean };
}

export interface Brief {
  text: string;
  /** True when some input is given as a file path, so the step's tools must reach to read. */
  raisedToRead: boolean;
  /** The paths the brief lists, in order. */
  files: string[];
}

/**
 * Which inputs are inlined: in order, a text input is inlined while the running total stays within
 * `inlineMax`; a file input and a text input past the limit are not. The caller stages a text input
 * that isn't inlined to a file and passes its path as `value` before calling `entryBrief`.
 */
export function inlineFlags(
  inputs: readonly { kind: 'text' | 'file'; bytes: number }[],
  inlineMax: number,
): boolean[] {
  let total = 0;
  return inputs.map((input) => {
    if (input.kind === 'file' || total + input.bytes > inlineMax) return false;
    total += input.bytes;
    return true;
  });
}

/** The answer lines that apply to the step: the answers, `OUTPUTS` when it gives, `UNSURE`, `ASK`. */
function answerLines(step: SnapStep): string[] {
  const allowed = [...new Set([...step.answers, ...RESERVED_ANSWERS])];
  const lines = [
    'End your reply with this block, last, once, nothing after it:',
    `ANSWER: <${allowed.join('|')}>`,
    'SUMMARY: <at most 3 lines>',
  ];
  if (step.gives.length > 0) lines.push('OUTPUTS: <name=path, ...> (files you wrote, or none)');
  lines.push('UNSURE: <or none>', 'ASK: <you, a person:<name> or a session:<id>> | <one question>');
  lines.push(
    `blocked = you cannot do the task (say what is missing). needs-decision = only for a choice that is hard to undo and that neither the task nor the code settles; put who and the question in ASK. Otherwise choose yourself and say what you chose in UNSURE.`,
    `Give exactly one answer.`,
  );
  if (step.gives.length === 1) {
    lines.push(`The text of your reply above the block is the "${step.gives[0]}" output.`);
  } else if (step.gives.length > 1) {
    lines.push(
      `Start each output of yours with a heading line "## <name>", the names being ${step.gives.join(', ')}.`,
    );
  }
  return lines;
}

/** The brief a flow step's first turn gets. */
export function entryBrief(input: BriefInput): Brief {
  const { step, inputs, inlineMax } = input;
  const flags = inlineFlags(inputs, inlineMax);
  const parts: string[] = [];
  const scripted = step.call !== undefined && repliesToScript(step);
  if (scripted && step.call!.does !== undefined) parts.push(step.call!.does);
  if (input.soFar !== undefined && input.soFar.length > 0) {
    parts.push(
      [
        '# Your conversation so far',
        ...input.soFar.flatMap((one) => [
          `You were told:\n${one.said}`,
          `You answered:\n${one.answer}`,
        ]),
        '# Now',
      ].join('\n\n'),
    );
  }
  if (input.review === undefined) {
    parts.push(step.does ?? `Do the step "${step.id}" of the flow "${input.flow.name}".`);
  } else {
    // A script's words are its `text`, which is the step's `does`.
    if (step.does !== undefined) parts.push(step.does);
    parts.push(input.review.ask);
  }
  const files: string[] = [];
  const inlined: string[] = [];
  const listed: string[] = [];
  inputs.forEach((one, at) => {
    if (flags[at]) {
      inlined.push(`## ${one.name}\n${one.value.trim()}`);
    } else {
      files.push(one.value);
      listed.push(`- ${one.name}: ${one.value}`);
    }
  });
  if (inlined.length > 0) parts.push(inlined.join('\n\n'));
  if (listed.length > 0) parts.push(['Read these files first:', ...listed].join('\n'));
  if (input.sameCompany !== undefined && input.sameCompany.length > 0) {
    parts.push(
      `Note: ${input.sameCompany.join(', ')} came from a model of the same company as the writer, as no other company had room.`,
    );
  }
  if (input.review?.reads !== true) {
    parts.push(
      (scripted
        ? replyLines(step.call!, { doubts: input.doubts === true })
        : answerLines(step)
      ).join('\n'),
    );
  }
  return { text: parts.join('\n\n'), raisedToRead: files.length > 0, files };
}

/**
 * The one follow-up when the reply's answer is missing or ambiguous, sent in the same session. It
 * says what was wrong, then asks for the whole block that applies to the step (P27 point 4).
 */
export function followUpPrompt(
  step: SnapStep,
  why: 'missing' | 'ambiguous' | 'unaskable' | 'shape',
  ambiguous?: string[],
  /** Why the question couldn't be asked, for `unaskable`. */
  detail?: string,
): string {
  if (step.call !== undefined && repliesToScript(step)) return replyAgain(step.call, detail);
  const problem =
    why === 'unaskable'
      ? `Your question couldn't be asked (${detail ?? 'no such addressee'}). Choose yourself and give your answer, or ask \`you\`.`
      : why === 'ambiguous'
        ? `Your reply names more than one answer${
            ambiguous !== undefined && ambiguous.length > 0 ? ` (${ambiguous.join(', ')})` : ''
          }.`
        : 'Your reply has no ANSWER line I can read.';
  return [problem, 'Reply again with the whole block.', ...answerLines(step)].join('\n');
}
