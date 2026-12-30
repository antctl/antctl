// What a step where you decide gets, for whoever shows its question (`wait`, the UI): the question
// alone doesn't say what there is to judge. Each text comes cut to a screenful, with the command
// that prints all of it, and the change of the run as the command that shows it.
import { shortId } from '../cli/ids.js';
import { plainText } from '../files/text.js';
import type { FlowOutputRow, FlowRunRow, Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { SnapStep } from './engine.js';

export interface GivenText {
  /** The name as the step's `gets` has it: `input`, `plan`, `plan@draft`. */
  name: string;
  kind: 'text' | 'file';
  /** The lines to show: at most GIVEN_LINES of them; for a file its path. */
  lines: string[];
  /** How many lines were left out; 0 when it is whole. */
  more: number;
  /** The command that prints all of it. */
  command: string;
}

export interface StepGiven {
  texts: GivenText[];
  /** The command for the change of the whole run. */
  diff: string;
}

export const GIVEN_LINES = 40;
/** A line longer than this is cut: one very long line would fill many screens by itself. */
const GIVEN_CHARS = 2000;

/** The lines to show of a text, and how many were left out: at least 1 when anything was cut. */
function cut(value: string): { lines: string[]; more: number } {
  // The text is an agent's or a command's: no code of it may reach the terminal.
  const all = plainText(value).split('\n');
  while (all.length > 0 && all.at(-1)!.trim() === '') all.pop();
  let shortened = false;
  const lines = all.slice(0, GIVEN_LINES).map((line) => {
    if (line.length <= GIVEN_CHARS) return line;
    shortened = true;
    // Never half of a character that takes two code units.
    return line.slice(0, GIVEN_CHARS).replace(/[\ud800-\udbff]$/, '');
  });
  return { lines, more: Math.max(all.length - lines.length, shortened ? 1 : 0) };
}

/** What a step where you decide gets, for whoever shows the question. */
export async function givenAt(ledger: Ledger, run: FlowRunRow, step: SnapStep): Promise<StepGiven> {
  const id = shortId(run.id);
  const given: StepGiven = { texts: [], diff: `${COMMAND} diff ${id}` };
  // A script's `ask` gives its question only.
  if (step.call?.kind === 'ask') return given;
  const entries = await ledger.flowEntries(run.id);
  const stepOf = new Map(entries.map((one) => [one.id, one.step]));
  const add = (name: string, kind: 'text' | 'file', value: string, ref: string): void => {
    given.texts.push({
      name,
      kind,
      ...(kind === 'file' ? { lines: [plainText(value)], more: 0 } : cut(value)),
      command: `${COMMAND} flow output ${id} ${ref}`,
    });
  };
  // The names are found as `stepInputs` finds them, but here with the step that gave each.
  for (const get of step.gets) {
    if (get === 'changes' || get === 'side') continue;
    if (get === 'input') {
      // A run started with none has nothing to show, and no command would print it.
      if (run.input !== '') add(get, run.inputKind, run.input, get);
      continue;
    }
    const at = get.indexOf('@');
    const name = at < 0 ? get : get.slice(0, at);
    const from = at < 0 ? undefined : get.slice(at + 1);
    const found: FlowOutputRow | undefined = (await ledger.flowOutputs(run.id, { name }))
      .filter((output) => from === undefined || stepOf.get(output.entry) === from)
      .at(-1);
    if (!found) continue;
    // The command names the step too, so it can't show another step's text later.
    const by = stepOf.get(found.entry);
    add(get, found.kind, found.value, from === undefined && by ? `${get}@${by}` : get);
  }
  return given;
}
