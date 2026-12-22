// Where what a `cmd` step printed is kept: so far, while it runs, for the UI to read; and after it
// ended, when that isn't a named output of the flow run.
import path from 'node:path';

/** The file of the running command of `task`, a step of the flow run `flowRun`. */
export function liveOutputFile(home: string, flowRun: string, task: string): string {
  return path.join(home, 'runs', 'flows', flowRun, task.slice(-8), 'live.log');
}

/**
 * The file of what the command of the entry `entry` printed, kept after it ended when it gave no
 * named output. The `~` keeps it apart from every output's own file in that folder.
 */
export function keptOutputFile(home: string, flowRun: string, entry: string): string {
  return path.join(home, 'runs', 'flows', flowRun, entry.slice(-8), 'printed~.log');
}
