// What an open request asks, as somebody who can act reads it, and the commands that answer it
// (P89 phase 1, P88 a): one place, for status, inbox, here, the reminder in a session and wait. A
// held flow run's question is stored without commands; a request stored by an earlier version has
// them inside, which are taken out here.
import {
  FLOW_HOLD_PURPOSE,
  FLOW_YOU_PURPOSE,
  type FlowRunRow,
  type Ledger,
  type RequestRow,
} from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { shortId } from './ids.js';

export interface Asked {
  purpose: string | undefined;
  /** A held flow run, a flow's step for you, or any other question. */
  kind: 'held' | 'step' | 'question';
  /** The question without any command of how to answer it. */
  text: string;
  /** The answers a step for you takes, when it takes a fixed few. */
  answers: string[];
  /** `text` with those answers after it, for a line that lists no answers of its own. */
  said: string;
  /** The exact commands that answer it, the usual one first. */
  commands: string[];
  /** The held run, or the step's run. */
  run: FlowRunRow | undefined;
}

/** A held run's question without the commands an earlier version stored after it. */
export function heldQuestion(question: string): string {
  return question.replace(new RegExp(`; \`${COMMAND} flow (?:change|answer) [\\s\\S]*$`), '');
}

/** A step's question without its "Answer with …" line, and the answers that line names. */
export function stepQuestion(question: string): { text: string; answers: string[] } {
  const match = /<([^<>]*\|[^<>]*|[^<>|]+)>`?\.?\s*$/.exec(question);
  return {
    // An earlier join leaves `?.` behind a question of the flow's author.
    text: question.replace(/\s*Answer with `[^`]*`\.?\s*$/, '').replace(/([?!.])\.$/, '$1'),
    answers: match ? match[1]!.split('|').map((one) => one.trim()) : [],
  };
}

/** The commands for a held run whose question is request `id` (short): go on, repair, end. */
function heldCommands(id: string, run: FlowRunRow | undefined): string[] {
  const at = run ? shortId(run.id) : '<run>';
  return [
    ...(run?.driver === 'script'
      ? [`${COMMAND} answer ${id} go`, `${COMMAND} flow change ${at} -f <script>`]
      : [`${COMMAND} answer ${id} "<step>"`]),
    `${COMMAND} flow stop ${at}`,
  ];
}

/** What `request` asks and how it is answered. `runs` are the flow runs, when the caller has them. */
export async function askedOf(
  ledger: Ledger,
  request: RequestRow,
  runs?: readonly FlowRunRow[],
): Promise<Asked> {
  const { purpose } = await ledger.requestPurpose(request.id);
  const id = shortId(request.id);
  if (purpose === FLOW_HOLD_PURPOSE || purpose === FLOW_YOU_PURPOSE) {
    const run = (runs ?? (await ledger.flowRuns())).find((one) => one.goal === request.goal);
    if (purpose === FLOW_HOLD_PURPOSE) {
      const text = heldQuestion(request.question);
      const commands = heldCommands(id, run);
      return { purpose, kind: 'held', text, answers: [], said: text, commands, run };
    }
    const { text, answers } = stepQuestion(request.question);
    const takes = answers.length > 0 ? '<answer>' : '<text>';
    const commands = [`${COMMAND} answer ${id} "${takes}"`];
    const said = answers.length > 0 ? `${text} (answers: ${answers.join(', ')})` : text;
    return { purpose, kind: 'step', text, answers, said, commands, run };
  }
  // A lesson or sync proposal of an earlier version names `decide` with a placeholder for the id.
  const text = request.question
    .replaceAll(`${COMMAND} decide <id>`, `${COMMAND} answer ${id}`)
    .replaceAll(`${COMMAND} answer <id>`, `${COMMAND} answer ${id}`);
  const commands = [`${COMMAND} answer ${id} "<answer>"`];
  return {
    purpose,
    kind: 'question',
    text,
    answers: [],
    said: text,
    commands,
    run: undefined,
  };
}

/** `askedOf` for a request's id; undefined when there is none. */
export async function askedById(ledger: Ledger, id: string): Promise<Asked | undefined> {
  const request = await ledger.request(id);
  return request ? askedOf(ledger, request) : undefined;
}
