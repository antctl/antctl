// Where what a running `cmd` step has printed so far is kept, for the UI to read. The file is there
// only while the command runs.
import path from 'node:path';

/** The file of the running command of `task`, a step of the flow run `flowRun`. */
export function liveOutputFile(home: string, flowRun: string, task: string): string {
  return path.join(home, 'runs', 'flows', flowRun, task.slice(-8), 'live.log');
}
