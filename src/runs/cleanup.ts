// A final task's cleanup (ADR-0020, ADR-0022; FR-11.25): its runs' sessions leave the agent tool
// where the tool allows (the adapter's `cleanup`: commands such as OpenCode's `session delete`, and
// files named after the session in the folders it names), then the task's folder goes, with a
// tool's whole home where it lives there. Nothing else in the tools' folders is touched.
import { ToolStepsSchema, type RunSpec } from '../adapters/contract.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import type { LoadedPart } from '../mods/loader.js';
import type { ResolvedProgram } from '../proc/resolve.js';
import { runProgram } from '../proc/run.js';
import { removeRunDir } from './folder.js';
import { findSessionFiles, removeSessionFiles } from './session-files.js';

/** One run of the task, as its cleanup needs it. */
export interface RunToClean {
  spec: RunSpec;
  /** The tool's own setting variables of the run's last turn. */
  toolEnv: Record<string, string>;
}

export interface CleanupDeps {
  home: string;
  host: ModHost;
  /** The allow-listed part of your environment, as the run had it. */
  env: Record<string, string>;
}

export interface Cleaned {
  /** Session files and folders removed from the tool's folders. */
  removed: string[];
  /** What couldn't be done, one line each. */
  problems: string[];
}

/** The first line of `text`, for a problem line. */
const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0] ?? '';

/** Removes a final task's sessions from its tool, then the task's folder. */
export async function cleanUpTask(
  deps: CleanupDeps,
  task: string,
  runs: readonly RunToClean[],
  part: LoadedPart,
  program: ResolvedProgram,
): Promise<Cleaned> {
  const cleaned = await removeSessions(deps, runs, part, program);
  await removeRunDir(deps.home, task);
  return cleaned;
}

/**
 * Removes runs' sessions from their tool (the adapter's `cleanup`), leaving their folder: a final
 * task's, or a desk session before the last (P11 point 0.4).
 */
export async function removeSessions(
  deps: CleanupDeps,
  runs: readonly RunToClean[],
  part: LoadedPart,
  program: ResolvedProgram,
): Promise<Cleaned> {
  const cleaned: Cleaned = { removed: [], problems: [] };
  for (const { spec, toolEnv } of runs) {
    if (spec.session === undefined) continue;
    let steps;
    try {
      steps = await callChecked(deps.host, part, 'cleanup', [spec], ToolStepsSchema);
    } catch (error) {
      if (!(error instanceof HostCallError)) throw error;
      cleaned.problems.push(`the adapter's cleanup failed: ${error.message}`);
      continue;
    }
    const env = { ...deps.env, ...toolEnv };
    // The commands run in the task's folder, which still holds the tool's own config for them.
    for (const command of steps.commands ?? []) {
      const output = await runProgram({
        program: program.program,
        args: [...program.prefix, ...command.args],
        env: { ...env, ...(command.env ?? {}) },
        cwd: spec.cwd,
        ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
        timeoutMs: Math.round((command.timeoutSeconds ?? 30) * 1000),
      });
      if (output.code !== 0) {
        const why = firstLine(output.stderr) || firstLine(output.stdout) || `exit ${output.code}`;
        cleaned.problems.push(`${command.id} for session ${spec.session} failed: ${why}`);
      }
    }
    try {
      cleaned.removed.push(
        ...removeSessionFiles(findSessionFiles(steps.files ?? [], spec.session, env)),
      );
    } catch (error) {
      cleaned.problems.push(
        `session ${spec.session}'s files: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return cleaned;
}
