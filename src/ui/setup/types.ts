// What the parts of the Setup screen share (P56; DESIGN A10 "Setup"): the facts it shows, where they
// come from, and what a drawn line holds. The facts come from src/setup/read.ts, the lines from
// draw.ts, and screen.tsx keeps the state.
import type { Copied } from '../clipboard.js';
import type { ColorDepth } from '../color.js';
import type { HeaderFacts, Line } from '../model.js';
import type { UiMouse } from '../mouse.js';

/** One row of the list: an agent, a flow or a job. */
export interface SetupRow {
  /** `agent:<name>`, `flow:<name>` or `job:<name>`. */
  id: ItemId;
  name: string;
  /** An agent's model in short, a flow's number of steps, how a job starts; empty when unknown. */
  note: string;
  /** It can't run: `!` on its row, and it comes first in its group. */
  wrong: boolean;
}

export interface SetupList {
  /** The project that holds the folder; null when none does. */
  project: string | null;
  /** The jobs that start on a schedule or an event, soonest next. */
  byItself: SetupRow[];
  /** The agents that work here, in the order they are shown. */
  agents: SetupRow[];
  flows: SetupRow[];
  /** The jobs that start only when asked. */
  jobs: SetupRow[];
  /** The agents and jobs that work only in other projects; always empty with no project. */
  others: SetupRow[];
}

/** An agent, a flow or a job, by kind and name. */
export type ItemId = `agent:${string}` | `flow:${string}` | `job:${string}`;

/** A piece of text; with `to` it is a name that leads there. */
export interface Piece {
  t: string;
  to?: ItemId;
}

/** Why an agent can't run, or that it is paused, and what to tell your session about it. */
export interface SetupNotice {
  kind: 'wrong' | 'paused';
  /** The whole sentence, without the mark: `It can't run: its model … doesn't exist.` */
  text: string;
  /** Only what goes between the quotes: `fix coder's model`. */
  tell: string;
}

/** One line of facts, without a label one more of the line before: `Uses`, `Fallback`, `Works in`, `Limits` or `Used`. */
export interface SetupFact {
  label: string;
  value: string;
  /** Said beside the value, muted: how much of a model's plan is used. */
  side?: string;
  /** The value is the name of this one, and leads to it. */
  to?: ItemId;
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

/** A way on from a step: for which answers, and where to. */
export interface SetupWay {
  /** The answers that take it, as `fail` or `fine or suggest`; empty when every answer does. */
  when: string;
  /** Where to, in words: `step 6, try`, `back to step 2, plan, once, then asks you`, `ends`. */
  text: string;
  /** The step it goes to, from 0; none when it ends or asks you. */
  step?: number;
}

/** One step of a flow. */
export interface SetupStep {
  id: string;
  /** Who does it, short, for the flow's line: a name, a model, `runs a command`, `you decide`. */
  who: Piece;
  /** Who does it and on which model, for the step's own page. */
  whoLong: Piece[];
  /** `Uses` and `Fallback`, a line for each model; none for a step no model does. */
  models: SetupFact[];
  /** The ways other than going on, short: `fail → back to 5, once`. */
  ways: string;
  /** What it is told, the command it runs, or the question for you; whole. */
  does: string;
  /** `Does`, `Runs` or `Asks you`. */
  doesLabel: string;
  gets: string[];
  gives: string[];
  /** What it may use, in words; empty when there is nothing to say. */
  mayUse: string;
  then: SetupWay[];
  /** What happens when it takes too long or fails: a label and what is done. */
  trouble: { label: string; value: string }[];
}

export interface SetupFlow {
  name: string;
  /** The first comment line of its file; empty when there is none. */
  about: string;
  /** `started by hand`, or `starts every day at 07:00`. */
  starts: string;
  /** When it starts next and where it works, for one with a schedule. */
  facts: SetupFact[];
  /** The command that starts the helper its schedule needs, while that doesn't run. */
  helperOff: string | undefined;
  notices: SetupNotice[];
  steps: SetupStep[];
  used: string;
  /** What it starts from when a start gives nothing; empty when the file says nothing. */
  input: string;
}

export interface SetupJob {
  name: string;
  /** The first sentence of its steps; empty when there is none. */
  about: string;
  notices: SetupNotice[];
  facts: SetupFact[];
  /** How to turn the background helper on, when that is why it won't start. */
  helperOff: string | undefined;
  /** What it does, step by step; empty when its file is. */
  steps: string;
  /** The flows with a step it does. */
  usedIn: { flow: string; steps: string[] }[];
  change: string;
}

/** A plan with its models, and who uses each. */
export interface SetupPlan {
  name: string;
  /** `5 hours 10% · week 15%`; or why it can't be used. */
  state: string;
  /** `resets Tue Dec 29`; empty when not known. */
  resets: string;
  /** It is used up or off. */
  bad: boolean;
  models: { name: string; users: Piece[] }[];
}

export interface SetupModels {
  plans: SetupPlan[];
  /** The models no agent, job or flow step names, with their plan. */
  unused: { name: string; plan: string }[];
}

/** Suggest flows: what antctl would read of the folder's past work, and how far that is (P68). */
export interface SetupSuggest {
  folder: string;
  /** The answer to the folder's first-run question, `yes` or `no`; none yet when absent. */
  answer?: string;
  /** When it last looked: `Dec 24`. */
  last?: string;
  /** The open session the suggestions would go to. */
  session?: string;
  /** Why the last start failed. */
  problem?: string;
  now:
    | { state: 'counting' | 'nothing' | 'no-model' | 'starting' }
    | { state: 'failed'; why: string }
    | { state: 'ready'; sessions: number; commits: number; tokens: number; models: string[] }
    | { state: 'looking'; since: string }
    /** The suggestions wait for you, in `session` when one is open. */
    | { state: 'asks'; session?: string };
}

/** What the right side shows of a picked row. */
export type SetupItem =
  | { kind: 'agent'; agent: SetupAgent }
  | { kind: 'flow'; flow: SetupFlow }
  | { kind: 'job'; job: SetupJob }
  | { kind: 'models'; models: SetupModels }
  | { kind: 'suggest'; suggest: SetupSuggest };

/** Where Setup's facts come from. Only `suggest` starts something. */
export interface SetupSource {
  list(): Promise<SetupList>;
  /** What the row `id` stands for; undefined when it is no longer there. */
  item(id: string): Promise<SetupItem | undefined>;
  /** Whether the ledger, or a file looked for by the last `list` or `item`, changed since. */
  changed(): Promise<boolean>;
  /** The answer to Suggest flows: `yes` starts it, `no` is kept for the folder. */
  suggest(answer: 'yes' | 'no'): Promise<void>;
}

/** The `▸` lines: an agent's, a flow's, a step's, a job's and the models'. */
export type FoldId =
  'rules' | 'other' | 'can' | 'about' | 'used' | 'input' | 'whole' | 'steps' | 'unused';

/** The buttons: `[ ← Work ]`, `[ ← List ]`, what waits for you, and the key bar's. */
export type ButtonId =
  | 'work'
  | 'list'
  | 'waiting'
  | 'back'
  | 'help'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'close';

/** A list row `▸ N more in other projects`: one ends the agents, one the jobs. */
export type OthersId = 'others:agent' | 'others:job';
/** The list row `Models and plans`. */
export const MODELS = 'models';
/** The list row `Suggest flows`. */
export const SUGGEST = 'suggest';

/** What a click finds. */
export type ClickTarget =
  | { kind: 'row'; id: string }
  | { kind: 'fold'; id: FoldId }
  | { kind: 'button'; id: ButtonId }
  /** A name: goes to that agent, flow or job. */
  | { kind: 'link'; id: ItemId }
  /** Opens a step of the flow shown; `beside` from the step next to it. */
  | { kind: 'step'; index: number; beside?: boolean }
  /** Answers Suggest flows. */
  | { kind: 'suggest'; answer: 'yes' | 'no' };

/** From column `from` up to, not including, `to`, counted from 0 in the line. */
export interface ClickArea {
  from: number;
  to: number;
  target: ClickTarget;
}

/**
 * A line as drawn, and what each part of it belongs to. Where areas lie over each other the
 * narrowest is clicked; the keys go through them in the order they have here.
 */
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
  /** What is shown, for the header of a narrow right side; empty for none. */
  picked: string;
  /** Every line of the list, and the first one shown. */
  list: DrawnLine[];
  listTop: number;
  /** Every line of the right side (or of the help), the first shown, and the one the keys are on. */
  right: DrawnLine[];
  rightTop: number;
  cursor: number | undefined;
  /** Which of the cursor line's areas the keys are on. */
  spot: number;
  /** Said at the bottom of the right side: that something was copied (P64). */
  said?: string | undefined;
}

export interface SetupProps {
  setup: SetupSource;
  /** The project's name, else the folder's. */
  name: string;
  /** The counts of the Work screen's tree, kept live. */
  facts: HeaderFacts;
  depth: ColorDepth;
  mouse?: UiMouse | undefined;
  /** Puts selected text on the clipboard (P64). */
  copy?: ((text: string) => Promise<Copied>) | undefined;
  refreshMs: number;
  /** The row to open it on; the first agent when none is named. */
  pick?: string | undefined;
  /** Back to Work as it was left. */
  onWork(): void;
  /** Back to Work, on the first row that waits for you. */
  onWaiting(): void;
}
