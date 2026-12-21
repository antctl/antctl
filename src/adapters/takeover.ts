// A tool's own interactive mode (ADR-0017, ADR-0019; P07 points 0.8 and 0.9, P11 point 0.6): the
// adapter's `interactiveCommand(run, { session, contextFile })`, for a desk and for taking a
// terminal over by hand (which is the call on the run's session). It's returned as data and
// validated like `resumeCommand`, and runs in the tool's "don't ask" mode as every run does
// (FR-08.14). An adapter without the function, or one that returns none, has no interactive mode:
// `take` only stops the run, and no desk opens.
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { LoadedPart } from '../mods/loader.js';
import {
  InteractiveCommandSchema,
  type InteractiveCommand,
  type InteractiveOptions,
  type RunSpec,
} from './contract.js';

/** The interactive command proper: not a first turn, not none. */
export type InteractiveRun = Exclude<NonNullable<InteractiveCommand>, { firstTurn: true }>;

/** A tool's interactive command, a first turn to open its session with, or why it has none. */
export type Interactive = { command: InteractiveRun } | { firstTurn: true } | { none: string };

/** The adapter's interactive command for `spec`, checked. */
export async function interactiveCommandOf(
  host: ModHost,
  part: LoadedPart,
  spec: RunSpec,
  options: InteractiveOptions,
): Promise<Interactive> {
  let command: InteractiveCommand;
  try {
    command = await callChecked(
      host,
      part,
      'interactiveCommand',
      [spec, options],
      InteractiveCommandSchema,
    );
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    if (error.code === 'not-found') return { none: 'its adapter has no interactive command' };
    return { none: `its adapter's interactive command failed: ${error.message}` };
  }
  if (command === null) return { none: 'its tool has no interactive mode' };
  if ('firstTurn' in command) return { firstTurn: true };
  return { command };
}

/** A tool's take-over command: its interactive command on the run's session, or why it has none. */
export type TakeOver = { command: InteractiveRun } | { none: string };

/** The adapter's take-over command for `spec`'s session `session` (P07 point 0.8). */
export async function takeOverCommandOf(
  host: ModHost,
  part: LoadedPart,
  spec: RunSpec,
  session: string,
): Promise<TakeOver> {
  const found = await interactiveCommandOf(host, part, spec, {
    session,
    contextFile: spec.context,
  });
  if ('firstTurn' in found) return { none: 'its adapter asked for a first turn on a session' };
  if ('none' in found) {
    return {
      none: found.none
        .replace('has no interactive command', 'has no take-over command')
        .replace('interactive mode', 'interactive mode to take over'),
    };
  }
  return found;
}

/** A run as `doctor` hands it to `interactiveCommand`, only to see whether the adapter has one. */
export function sampleSpec(model: string): RunSpec {
  const dir = process.platform === 'win32' ? 'C:\\runs\\task' : '/runs/task';
  const sep = process.platform === 'win32' ? '\\' : '/';
  return {
    run: 'doctor',
    task: 'doctor',
    kind: 'task',
    lane: `tool/${model}`,
    model,
    dir,
    cwd: `${dir}${sep}work`,
    context: `${dir}${sep}context.md`,
    contextText: '',
    prompt: '',
    uuid: '00000000-0000-4000-8000-000000000000',
    turn: 1,
    session: 'session',
    platform: process.platform,
  };
}
