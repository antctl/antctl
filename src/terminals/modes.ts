// Terminal modes a program may turn on, and the one list that turns them all off (P12 phase 2, P14
// phase 3): `antctl desk` writes it when it detaches, and the console when it closes, hands the
// terminal over or fails, so your terminal is given back as it was however either ends.

/** Turns off what a program may have turned on: mouse reports, focus, pasting, keyboard modes. */
export const RESET_MODES = [
  '\u001b[0m',
  '\u001b[?1000l',
  '\u001b[?1002l',
  '\u001b[?1003l',
  '\u001b[?1006l',
  '\u001b[?1004l',
  '\u001b[?2004l',
  '\u001b[<u',
  '\u001b[?9001l',
  '\u001b[?25h',
  '\u001b>',
].join('');

/** How much of the mouse a terminal reports: none, buttons and the wheel, drags too, or every move. */
export type MouseTracking = 'none' | 'buttons' | 'drag' | 'any';

/** The mode that asks for each level of reports (`?1000`, `?1002`, `?1003`). */
const TRACKING_MODE: Readonly<Record<Exclude<MouseTracking, 'none'>, string>> = {
  buttons: '1000',
  drag: '1002',
  any: '1003',
};

/** What the console asks your terminal for: a level of mouse reports, and focus events. */
export interface MouseModes {
  tracking: MouseTracking;
  focus: boolean;
}

export const MOUSE_OFF: MouseModes = { tracking: 'none', focus: false };

/**
 * The bytes that take your terminal from `from` to `to`: reports in the extended encoding
 * (`?1006`) whenever any are on, the level asked for, and focus events (`?1004`).
 */
export function modesChange(from: MouseModes, to: MouseModes): string {
  let out = '';
  if (from.tracking !== to.tracking) {
    if (from.tracking !== 'none') out += `\u001b[?${TRACKING_MODE[from.tracking]}l`;
    if (to.tracking === 'none') {
      out += '\u001b[?1006l';
    } else {
      if (from.tracking === 'none') out += '\u001b[?1006h';
      out += `\u001b[?${TRACKING_MODE[to.tracking]}h`;
    }
  }
  if (from.focus !== to.focus) out += `\u001b[?1004${to.focus ? 'h' : 'l'}`;
  return out;
}
