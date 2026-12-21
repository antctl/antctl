// The UI's status for Herdr (P35, P38 point 10): inside Herdr (`HC_TERMINAL_ID` set), Herdr treats a
// terminal as an agent only when its program sends the agent status report (OSC 7501). The UI
// sends one for its folder: `working` while the folder's agents run, `blocked` only while a question
// for you waits and no session of the project is open (P46 point 5), else `idle`. It is written to the UI's
// output only when the state changes, and `idle` once as the UI closes.
import type { TreeData } from '../tree/build.js';
import { herdrStateOf, type HerdrState } from './model.js';
import { COMMAND } from '../name.js';

/** The program name Herdr's report carries. */
export const HERDR_APP = COMMAND;

const ESC = '\u001b';

/** The report's bytes: OSC 7501, the payload (printable ASCII), then the string terminator. */
export function herdrReport(state: HerdrState): string {
  return `${ESC}]7501;state=${state}:app=${HERDR_APP}${ESC}\\`;
}

export interface HerdrStatus {
  /** The tree as last read. */
  report: (data: TreeData) => void;
  stop: () => void;
}

/** Reports the UI's state to Herdr until `stop()`; nothing at all outside Herdr. */
export function startHerdrStatus(deps: {
  env: Record<string, string | undefined>;
  write: (text: string) => void;
}): HerdrStatus {
  if (!deps.env.HC_TERMINAL_ID) return { report: () => undefined, stop: () => undefined };
  let last: HerdrState | undefined;
  let stopped = false;
  const send = (state: HerdrState): void => {
    if (state === last) return;
    last = state;
    try {
      deps.write(herdrReport(state));
    } catch {
      // A closed output has nobody to tell.
    }
  };
  return {
    report: (data) => {
      if (!stopped) send(herdrStateOf(data));
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      send('idle');
    },
  };
}
