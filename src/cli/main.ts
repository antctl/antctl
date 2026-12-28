import type { Command } from 'commander';
import type { ExitCode } from '../errors.js';
import type { CommandSpec, Io } from './context.js';
import { checkCommand } from './check.js';
import { createCommand } from './create.js';
import { credentialCommand } from './credential.js';
import { browserCommand } from './browser.js';
import { doctorCommand } from './doctor.js';
import { historyCommand } from './history.js';
import { initCommand } from './init.js';
import { laneCommand } from './lane.js';
import { grantCommand, revokeCommand } from './grant.js';
import { limitCommand } from './limit.js';
import { ledgerCommand } from './ledger.js';
import { modsCommand } from './mods.js';
import { projectCommand } from './project.js';
import { reportCommand } from './report.js';
import { retireCommand } from './retire.js';
import { assignCommand } from './assign.js';
import { decideCommand } from './decide.js';
import { answerCommand } from './answer.js';
import { hereCommand, takeoverCommand } from './here.js';
import { joinCommand, leaveCommand } from './leave.js';
import { treeCommand } from './tree.js';
import { escalateCommand } from './escalate.js';
import { inboxCommand } from './inbox.js';
import { messageCommand } from './message.js';
import { requestCommand } from './request.js';
import { goalCommand } from './goal.js';
import { planCommand } from './plan.js';
import { statusCommand } from './status.js';
import { checkupCommand } from './checkup.js';
import { taskCommand } from './task.js';
import { waitCommand } from './wait.js';
import { daemonCommand } from './daemon.js';
import { resumeCommand, stopCommand } from './stop.js';
import { askCommand } from './ask.js';
import { laterCommand } from './later.js';
import { offCommand, onCommand, sleepCommand } from './on.js';
import { pauseCommand } from './pause.js';
import { fireCommand } from './fire.js';
import { watchCommand } from './watch.js';
import { helpersCommand } from './helpers.js';
import { diffCommand } from './diff.js';
import { mergeCommand } from './merge.js';
import { worktreeCommand } from './worktree.js';
import { knowledgeCommand } from './knowledge.js';
import { lessonCommand } from './lesson.js';
import { reviewCommand } from './review.js';
import { rateCommand } from './rate.js';
import { statsCommand } from './stats.js';
import { analyzeCommand } from './analyze.js';
import { syncCommand } from './sync.js';
import { handoffCommand } from './handoff.js';
import { outputsCommand } from './outputs.js';
import { uiCommand } from './ui.js';
import { personCommand } from './person.js';
import { ruleCommand } from './rule.js';
import { processCommand } from './process.js';
import { flowCommand } from './flow.js';
import { guideCommand } from './guide.js';
import { fleetCommand } from './fleet.js';
import { setupCommand } from './setup-own.js';
import { setupsCommand } from './setups.js';
import { updateCommand } from './update.js';
import {
  HELP_GROUPS,
  START_HERE,
  buildProgram,
  isJsonText,
  namesNoCommand,
  processIo,
  quietIo,
  runMain,
} from './run.js';

export { HELP_GROUPS, START_HERE, isJsonText, namesNoCommand, processIo };

/** Every `antctl` subcommand. */
export const COMMANDS: CommandSpec[] = [
  initCommand,
  doctorCommand,
  ledgerCommand,
  historyCommand,
  modsCommand,
  statusCommand,
  checkupCommand,
  outputsCommand,
  laneCommand,
  reportCommand,
  checkCommand,
  projectCommand,
  uiCommand,
  createCommand,
  personCommand,
  ruleCommand,
  processCommand,
  limitCommand,
  grantCommand,
  revokeCommand,
  credentialCommand,
  browserCommand,
  retireCommand,
  handoffCommand,
  goalCommand,
  planCommand,
  assignCommand,
  taskCommand,
  waitCommand,
  messageCommand,
  inboxCommand,
  requestCommand,
  decideCommand,
  answerCommand,
  hereCommand,
  takeoverCommand,
  leaveCommand,
  joinCommand,
  treeCommand,
  escalateCommand,
  daemonCommand,
  stopCommand,
  resumeCommand,
  pauseCommand,
  onCommand,
  sleepCommand,
  laterCommand,
  askCommand,
  offCommand,
  fireCommand,
  watchCommand,
  helpersCommand,
  diffCommand,
  mergeCommand,
  worktreeCommand,
  knowledgeCommand,
  lessonCommand,
  reviewCommand,
  rateCommand,
  statsCommand,
  analyzeCommand,
  syncCommand,
  flowCommand,
  guideCommand,
  fleetCommand,
  setupCommand,
  setupsCommand,
  updateCommand,
];

/**
 * The `antctl` program's commands, options and arguments as the parser knows them, for
 * completing a typed command (the console's command line, P12 phase 6). Nothing runs from it.
 */
export function commandProgram(commands: CommandSpec[] = COMMANDS): Command {
  return buildProgram(quietIo(), commands);
}

/** A call parsed as `antctl` parses it, without running it. */
export interface ParsedCall {
  spec: CommandSpec;
  /** Its names, e.g. `['ledger', 'feed']`. */
  path: string[];
  /** Its arguments and options, as its `run` would get them. */
  args: unknown[];
  options: Record<string, unknown>;
}

/**
 * Parses `argv` (after `antctl`) with the same parser, options and arguments as a run of it, and
 * returns the command it names, without running it or setting anything up; undefined when it
 * doesn't parse (a wrong command or option, `--help`).
 */
export async function parseCall(
  argv: readonly string[],
  commands: CommandSpec[] = COMMANDS,
): Promise<ParsedCall | undefined> {
  let parsed: ParsedCall | undefined;
  const capture = (spec: CommandSpec, path: string[]): CommandSpec => ({
    ...spec,
    needsHome: false,
    ...(spec.subcommands
      ? {
          subcommands: spec.subcommands.map((child) => capture(child, [...path, child.name])),
        }
      : {}),
    run: (_ctx, args, options) => {
      parsed = { spec, path, args, options };
    },
  });
  const program = buildProgram(
    quietIo(),
    commands.map((spec) => capture(spec, [spec.name])),
  );
  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch {
    return undefined;
  }
  return parsed;
}

/** Runs one `antctl` call and returns its exit code. Never throws. */
export async function main(
  argv: string[],
  io: Io = processIo(),
  commands: CommandSpec[] = COMMANDS,
): Promise<ExitCode> {
  return runMain(argv, io, commands, () => Promise.resolve(initCommand));
}
