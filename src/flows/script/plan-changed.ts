// What the changed plan of a script run did to its steps, read from the ledger, in words and as fields.
import { shortId } from '../../cli/ids.js';
import type { Ledger, ScriptState } from '../../ledger/ledger.js';
import { COMMAND } from '../../name.js';
import { changeText, planChange, type PlanChange } from './changes.js';

/** The command that prints the whole difference. */
export const diffCommand = (run: string): string =>
  `${COMMAND} flow output ${shortId(run)} --script --diff`;

/** The script a run was started with: the one its first change replaced; undefined when not kept. */
export async function firstScript(
  ledger: Ledger,
  script: ScriptState,
): Promise<string | undefined> {
  const from = script.edits.find((one) => one.patch.how !== undefined)?.patch.from;
  return typeof from === 'string' ? ledger.flowSource(script.run.flow, from) : script.source;
}

/** What a changed plan did to the steps; undefined when nobody changed it. */
export async function planOf(
  ledger: Ledger,
  script: ScriptState,
): Promise<{ text: string; fields: PlanChange & { command: string } } | undefined> {
  if (!script.edits.some((one) => one.patch.how !== undefined)) return undefined;
  const first = await firstScript(ledger, script);
  // A step that ran to an end, whatever it answered: leaving it out of a new script drops nothing.
  const done = script.calls
    .filter((one) => one.answer !== null && !['dropped', 'error', 'blocked'].includes(one.answer))
    .map((one) => one.call);
  // A script no longer kept is read as one that can't be read.
  const change = planChange(first ?? '`', script.source, done);
  return {
    text: first === script.source ? 'the script is as it was started' : changeText(change),
    fields: { ...change, command: diffCommand(script.run.id) },
  };
}
