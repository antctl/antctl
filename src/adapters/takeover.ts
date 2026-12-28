// A tool's own interactive mode (ADR-0017, ADR-0019; P07 points 0.8 and 0.9, P11 point 0.6): the
// adapter's `interactiveCommand(run, { session, contextFile })`, for a desk and for taking a
// terminal over by hand (which is the call on the run's session). It's returned as data and
// validated like `resumeCommand`, and runs in the tool's "don't ask" mode as every run does
// (FR-08.14). An adapter without the function, or one that returns none, has no interactive mode:
// `take` only stops the run, and no desk opens. The check of the "don't ask" flags is here too,
// for a run's turns and a take-over alike.
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { LoadedPart } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import {
  InteractiveCommandSchema,
  type InteractiveCommand,
  type InteractiveOptions,
  PermissionFlagsSchema,
  type RunSpec,
} from './contract.js';

/** The interactive command proper: not a first turn, not none. */
export type InteractiveRun = Exclude<NonNullable<InteractiveCommand>, { firstTurn: true }>;

/** A tool's interactive command, a first turn to open its session with, or why it has none. */
export type Interactive = { command: InteractiveRun } | { firstTurn: true } | { none: string };

/** Why a run can't take a second turn: there is no session to resume. */
export const NO_SESSION =
  'the tool gave no session id, so there is no second turn: its adapter must return `session` from startCommand, or read it in parseTurn';

/** True when `flags` appear in `args` in order, side by side; always for no flags. */
export function holds(args: readonly string[], flags: readonly string[]): boolean {
  return flags.length === 0 || args.some((_, i) => flags.every((flag, j) => args[i + j] === flag));
}

/**
 * Why arguments break the "don't ask" rule, or undefined: `own` are the adapter's
 * `permissionFlags()`, `set` the owner's flags for `tool` when they set them, and `full` whether
 * the tool level is `full`, where the flags in force must be there.
 */
export function dontAskFault(
  args: readonly string[],
  own: readonly string[],
  set: readonly string[] | undefined,
  tool: string,
  full: boolean,
): string | undefined {
  const command = `\`${COMMAND} lane flags ${tool}\``;
  const inForce = set ?? own;
  if (full && !holds(args, inForce)) {
    const why = `the turn's arguments lack the "don't ask" flags ${inForce.join(' ')}`;
    return set === undefined
      ? why
      : `${why}, which you set with ${command}: its adapter must use \`run.dontAskFlags\``;
  }
  if (set !== undefined && own.length > 0 && !holds(set, own) && holds(args, own)) {
    return `its adapter still passes its own flags ${own.join(' ')}, not the ones you set with ${command}`;
  }
  return undefined;
}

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
  // With the owner's own flags set, an interactive command that doesn't ask holds them.
  if (spec.dontAskFlags !== undefined && options.dontAsk !== false) {
    let own: string[];
    try {
      own = await callChecked(host, part, 'permissionFlags', [], PermissionFlagsSchema);
    } catch (error) {
      if (!(error instanceof HostCallError)) throw error;
      return { none: `its adapter's "don't ask" flags couldn't be read: ${error.message}` };
    }
    const tool = spec.lane.split('/')[0]!;
    const fault = dontAskFault(command.args, own, spec.dontAskFlags, tool, true);
    if (fault !== undefined) return { none: fault };
  }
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
