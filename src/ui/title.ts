// The UI's own terminal title (P46 point 5): `Antctl (N)` (capitalised there on the owner's word, as a label), N the open sessions of the project (the
// header's count), no names (a sidebar shows only a short title). It is set from the UI's process with the title escape (OSC 0),
// which a terminal manager shows in its sidebar for an unnamed tab and any terminal in its title bar;
// it is written only when it changes, and cleared as the UI closes.
import { PRODUCT_NAME } from '../name.js';
import type { TreeData } from '../tree/build.js';

const ESC = '\u001b';
const BEL = '\u0007';

/** The title for `data`: `Antctl (N)`, N the project's open sessions. */
export function uiTitle(data: TreeData): string {
  return `${PRODUCT_NAME[0]!.toUpperCase()}${PRODUCT_NAME.slice(1)} (${data.roots.filter((root) => root.session?.alive === true).length})`;
}

/** The bytes that set the terminal's title: OSC 0, the text without control characters, then BEL. */
export function titleSequence(title: string): string {
  return `${ESC}]0;${title.replace(/[\p{Cc}\p{Cf}]/gu, ' ')}${BEL}`;
}

export interface UiTitle {
  /** The tree as last read. */
  report: (data: TreeData) => void;
  /** Clears the title as the UI closes. */
  stop: () => void;
}

/** Keeps the terminal's title as `uiTitle` says until `stop()`. */
export function startUiTitle(deps: { write: (text: string) => void }): UiTitle {
  let last: string | undefined;
  let stopped = false;
  const send = (title: string): void => {
    if (title === last) return;
    last = title;
    try {
      deps.write(titleSequence(title));
    } catch {
      // A closed output has nobody to tell.
    }
  };
  return {
    report: (data) => {
      if (!stopped) send(uiTitle(data));
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      send('');
    },
  };
}
