// What an agent called by a flow script is told, and how its reply is read (P74): the whole reply is
// its answer, of the shape the script asked for. Only an agent that can't do its part, needs you, or
// thinks the flow's plan is wrong ends with a line of its own. Pure.
import type { SnapStep } from '../engine.js';
import { ANSWER_OUTPUT, DOUBT_OUTPUT, type ScriptCall } from './calls.js';
import { readShape, shapeText, type Shape } from './shape.js';

/** Whether a step's reply is read this way: an agent a script calls, not a part, which has its flow's own answers. */
export function repliesToScript(step: SnapStep): boolean {
  const kind = step.call?.kind;
  return kind === 'agent' || kind === 'say' || kind === 'lead';
}

const shapeOf = (call: ScriptCall): Shape | undefined =>
  call.gives === undefined || call.gives === 'text' ? undefined : call.gives;

function shapeLines(shape: Shape): string[] {
  return ['Give it as one ```json block of this shape, with nothing after it:', shapeText(shape)];
}

/** How to answer, at the end of every message to it. */
export function replyLines(call: ScriptCall, options: { doubts?: boolean } = {}): string[] {
  const shape = shapeOf(call);
  return [
    'Your whole reply is your answer: it goes to the script that runs this flow, not to a person. No status lines, nothing about how you worked unless it matters.',
    ...(shape === undefined ? [] : shapeLines(shape)),
    "Only if you can't do it: say what is missing and end with the line `ANSWER: blocked`. Only for a choice that is hard to undo and that nothing here settles: end with the lines `ANSWER: needs-decision` and `ASK: you | <one question>`.",
    ...(options.doubts === true && call.kind !== 'lead'
      ? [
          'If the plan of this flow turns out wrong for the job, still do your part, then end with the line `DOUBT: <why, in one sentence>`.',
        ]
      : []),
  ];
}

/** The one follow-up when a reply gave no answer of the shape. */
export function replyAgain(call: ScriptCall, detail: string | undefined): string {
  const shape = shapeOf(call);
  return [
    `I can't use your reply: ${detail ?? 'it is empty'}.`,
    'Reply again with the whole answer.',
    ...(shape === undefined ? [] : shapeLines(shape)),
  ].join('\n');
}

/** A `say` as the agent gets it in its conversation: only the text and how to answer. */
export function sayText(call: ScriptCall, options: { doubts?: boolean } = {}): string {
  return [call.text, replyLines(call, options).join('\n')].join('\n\n');
}

const LABEL =
  /^\s*(?:[-*>]\s*|#{1,6}\s*)?(?:\*\*|__)?(ANSWER|SUMMARY|OUTPUTS|UNSURE|ASK|DOUBT|STATUS|FILES CHANGED)(?:\*\*|__)?\s*:(?:\*\*|__)?\s?(.*)$/i;

/** The lines with a label at the end of a reply, and the text above them. */
function endOf(text: string): { body: string; fields: Record<string, string> } {
  const lines = text.replace(/\r\n?/g, '\n').trimEnd().split('\n');
  const fields: Record<string, string> = {};
  let end = lines.length;
  while (end > 0) {
    const match = LABEL.exec(lines[end - 1]!);
    if (match !== null)
      fields[match[1]!.toLowerCase()] ??= match[2]!.replace(/(\*\*|__)$/, '').trim();
    else if (lines[end - 1]!.trim() !== '') break;
    end -= 1;
  }
  // `ANSWER:` lines written higher up with prose under them say nothing: the reply is the answer.
  return { body: lines.slice(0, end).join('\n').trim(), fields };
}

export interface ScriptReply {
  answer?: 'done' | 'blocked' | 'needs-decision';
  /** What it gives, as text; an answer of a shape as JSON. */
  outputs: { name: string; kind: 'text'; value: string }[];
  summary: string;
  ask?: { to: string; question: string };
  /** Why the reply can't be used, for the one follow-up. */
  problem?: string;
}

const summaryOf = (text: string): string => {
  const line = text
    .split('\n')
    .map((one) => one.trim())
    .find((one) => one !== '' && !one.startsWith('```') && !one.startsWith('#'));
  return (line ?? 'answered').slice(0, 200);
};

/** Reads an agent's reply to a script's call. */
export function readReply(text: string, call: ScriptCall): ScriptReply {
  const { body, fields } = endOf(text);
  const said = (fields.answer ?? '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '-')
    .replace(/^-|-$/g, '');
  const doubt = fields.doubt?.trim();
  const doubts =
    doubt === undefined || doubt === '' || /^(none|no|n\/a|-)\.?$/i.test(doubt)
      ? []
      : [{ name: DOUBT_OUTPUT, kind: 'text' as const, value: doubt }];
  if (said === 'blocked') {
    return { answer: 'blocked', outputs: doubts, summary: summaryOf(fields.summary ?? body) };
  }
  if (said === 'needs-decision') {
    const at = (fields.ask ?? '').indexOf('|');
    const question = at < 0 ? (fields.ask ?? '').trim() : fields.ask!.slice(at + 1).trim();
    const to = at < 0 ? 'you' : fields.ask!.slice(0, at).trim();
    if (question === '')
      return { outputs: [], summary: '', problem: 'it asks nothing: ASK: you | <question>' };
    return {
      answer: 'needs-decision',
      outputs: doubts,
      summary: summaryOf(body === '' ? question : body),
      ask: { to: to === '' ? 'you' : to, question },
    };
  }
  if (body === '') return { outputs: [], summary: '', problem: 'it is empty' };
  const shape = shapeOf(call);
  if (shape === undefined) {
    return {
      answer: 'done',
      outputs: [{ name: ANSWER_OUTPUT, kind: 'text', value: body }, ...doubts],
      summary: summaryOf(body),
    };
  }
  const read = readShape(body, shape);
  if ('problem' in read) return { outputs: [], summary: '', problem: read.problem };
  const value = JSON.stringify(read.value);
  return {
    answer: 'done',
    outputs: [{ name: ANSWER_OUTPUT, kind: 'text', value }, ...doubts],
    summary: value.slice(0, 200),
  };
}
