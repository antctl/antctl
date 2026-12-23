// What the parts of the Setup screen share (P56; DESIGN A10 "Setup"): the facts it shows, where they
// come from, and what a drawn line holds. The facts come from src/setup/read.ts, the lines from
// draw.ts, and screen.tsx keeps the state.
import type { ColorDepth } from '../color.js';
import type { HeaderFacts, Line } from '../model.js';
import type { UiMouse } from '../mouse.js';

/** One agent in the list. */
export interface SetupRow {
  name: string;
  /** Its model in short (`Haiku`, `Gemini`); empty when its file can't be read. */
  model: string;
  /** It can't run: `!` on its row, and it comes first. */
  wrong: boolean;
}

export interface SetupList {
  /** The project that holds the folder; null when none does. */
  project: string | null;
  /** The agents that work here, in the order they are shown. */
  here: SetupRow[];
  /** Those that work only in other projects; always empty with no project. */
  others: SetupRow[];
}

/** Why an agent can't run, or that it is paused, and what to tell your session about it. */
export interface SetupNotice {
  kind: 'wrong' | 'paused';
  /** The whole sentence, without the mark: `It can't run: its model … doesn't exist.` */
  text: string;
  /** Only what goes between the quotes: `fix coder's model`. */
  tell: string;
}

/** One line of facts: `Uses`, `If busy`, `Works in`, `Limits` or `Used`. */
export interface SetupFact {
  label: string;
  value: string;
  /** The fact at fault. */
  bad?: boolean;
}

/** The agent on the right side. Text from files is as the file has it: drawing cleans it. */
export interface SetupAgent {
  name: string;
  /** The first sentence of its description; empty when there is none. */
  about: string;
  notices: SetupNotice[];
  /** At most five, in order. */
  facts: SetupFact[];
  /** Its own rules, as `rule list` numbers them. */
  rules: string[];
  /** The other rules that reach it here, by whose they are; no group is empty. */
  otherRules: { title: string; rules: string[] }[];
  /** Its abilities and logins: a name, and what it is for when that is known. */
  can: { name: string; what: string }[];
  /** Its whole description; empty when there is none. */
  description: string;
  /** The flows that name it, each with its steps as shown: `step 5, build`. */
  usedIn: { flow: string; steps: string[] }[];
  /** Only what goes between the quotes of the last line: `change worker's rules`. */
  change: string;
}

/** Where Setup's facts come from. Nothing here writes. */
export interface SetupSource {
  list(): Promise<SetupList>;
  /** Undefined when there is no such agent any more. */
  agent(name: string): Promise<SetupAgent | undefined>;
  /** Whether the ledger, or a file looked for by the last `list` or `agent`, changed since. */
  changed(): Promise<boolean>;
}

/** The `▸` lines of an agent: rules, other rules, what it can do, its description, its flows. */
export type FoldId = 'rules' | 'other' | 'can' | 'about' | 'used';

/** The buttons: `[ ← Work ]`, `[ ← List ]`, what waits for you, and two of the key bar's. */
export type ButtonId =
  'work' | 'list' | 'waiting' | 'back' | 'help' | 'up' | 'down' | 'enter' | 'close';

/** The list row `▸ N more in other projects`. */
export const OTHERS = 'others';
/** The id of an agent's row in the list. */
export const agentId = (name: string): string => `agent:${name}`;

/** What a click finds. */
export type ClickTarget =
  { kind: 'row'; id: string } | { kind: 'fold'; id: FoldId } | { kind: 'button'; id: ButtonId };

/** From column `from` up to, not including, `to`, counted from 0 in the line. */
export interface ClickArea {
  from: number;
  to: number;
  target: ClickTarget;
}

/** A line as drawn, and what each part of it belongs to. */
export interface DrawnLine {
  line: Line;
  areas: ClickArea[];
}

/** The inside of one side, without its border: from column `x` and line `y`, counted from 0. */
export interface SetupArea {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** In a narrow window (under `NARROW`) both sides have the same place, and one shows at a time. */
export interface SetupGeometry {
  narrow: boolean;
  list: SetupArea;
  right: SetupArea;
}

/** All that is needed to draw the whole screen. */
export interface SetupView {
  cols: number;
  rows: number;
  /** The project's name, else the folder's. */
  name: string;
  facts: HeaderFacts;
  /** The side the keys work on; in a narrow window the only one that shows. */
  side: 'list' | 'right';
  help: boolean;
  /** The picked agent's name, for the header of a narrow right side; empty for none. */
  picked: string;
  /** Every line of the list, and the first one shown. */
  list: DrawnLine[];
  listTop: number;
  /** Every line of the right side (or of the help), the first shown, and the one the keys are on. */
  right: DrawnLine[];
  rightTop: number;
  cursor: number | undefined;
}

export interface SetupProps {
  setup: SetupSource;
  /** The project's name, else the folder's. */
  name: string;
  /** The counts of the Work screen's tree, kept live. */
  facts: HeaderFacts;
  depth: ColorDepth;
  mouse?: UiMouse | undefined;
  refreshMs: number;
  /** Back to Work as it was left. */
  onWork(): void;
  /** Back to Work, on the first row that waits for you. */
  onWaiting(): void;
}
