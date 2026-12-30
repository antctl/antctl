// What the UI shows, as plain data (P38 point 6; DESIGN A10): the tree's rows with their connectors
// and states, the history of a branch or of everything, a session's summary, the keys, and
// the status Herdr is told. Everything here is pure: the frame (src/ui/app.tsx) only draws it.
import { shortId } from '../cli/ids.js';
import { tokensText } from '../scorecard/tokens.js';
import {
  GROUP_LABEL,
  GROUP_STATES,
  groupOfBranch,
  modelOf,
  type GroupState,
} from '../tree/build.js';
export { GROUP_LABEL, GROUP_STATES, groupOfBranch, type GroupState };
import {
  TO_YOU,
  type NodeState,
  type TreeData,
  type TreeNode,
  type TreeRoot,
} from '../tree/build.js';
import { COMMAND, WORDMARK } from '../name.js';
import { fitLine, lineWidth, textWidth } from './lines.js';
import { shortDuration } from '../units.js';

/** The pager row's id, and how many older roots a page shows (P45). */
export const PAGER = 'pager:roots';
export const PAGE = 10;

/** The colour names the frame knows. */
export type Tone =
  | 'text'
  | 'muted'
  | 'dim'
  | 'accent'
  | 'ok'
  | 'run'
  | 'wait'
  | 'bad'
  | 'stopped'
  | 'this'
  | 'model'
  | 'you'
  | 'cmd'
  | 'brand';

/** A piece of a line, in one tone; `selected` draws it on the selection's one even background (P42). */
export interface Seg {
  t: string;
  tone?: Tone;
  bold?: boolean;
  selected?: boolean;
  /** Underlined: a name to click. */
  under?: boolean;
  /**
   * The first text of a line that goes on from the one before, which ended only because the side is
   * no wider: what stood between the two (P64).
   */
  join?: string;
  /** Drawn, but no part of the text: an indent, a mark before it. Copying leaves it out (P64). */
  deco?: boolean;
  /** Part of what is selected with the mouse (P64). */
  marked?: boolean;
}
export type Line = Seg[];

export const ENDED: readonly NodeState[] = ['done', 'failed', 'stopped'];

/** An agent that has not ended. */
export function isLive(node: TreeNode): boolean {
  return !ENDED.includes(node.state);
}

/**
 * One row of the tree: a root (the UI's own session first, then the other sessions, a process, or
 * `started without a session`), a state group under it, a flow group under that, an agent, a flow
 * run or step (P41 point 2).
 */
export interface Row {
  id: string;
  node?: TreeNode;
  /** A root row: who started the rows under it. */
  root?: TreeRoot;
  /** A state group row (`waits for you (6)`): `count` shows, `hiddenN` are hidden by the person. */
  group?: {
    root: string;
    state: GroupState;
    count: number;
    hiddenN: number;
    items: string[];
    /** Nothing in a `working` group runs yet: all of it waits for its turn. */
    queued?: true;
  };
  /** A flow group row (`flow showcase ×5`): the runs of one flow in a group. */
  flowGroup?: { name: string; count: number; items: string[] };
  /** The button that shows the hidden rows again. */
  section?: 'hidden';
  /** The button: what among the hidden rows is still counted. */
  owed?: { waits: number; decide: number };
  /** The button's rows are hidden: it draws as `▸ show`. */
  closed?: boolean;
  /** A line of words in the tree, not an agent. */
  note?: string;
  /** The pager row under the shown roots (P45): how many more it shows, how many are behind it. */
  pager?: { more: number; left: number; waits: number; working: number };
  /** The row was hidden by the person and is shown dim (P40). */
  hidden?: true;
  /** The row sits in the done group. */
  finished?: boolean;
  /** The row above it in the hierarchy (what ← goes to). */
  up: string | null;
  /** It starts folded the first time it shows (other roots, done, runs of a flow group). */
  foldByDefault?: true;
  depth: number;
  kids: number;
  /** All agents under it, folded or not. */
  below: number;
  folded: boolean;
}

/** A tree's nodes by id, and the children of each. */
interface NodeIndex {
  byId: ReadonlyMap<string, TreeNode>;
  kids: Map<string | null, TreeNode[]>;
}

// A tree never changes once read, so each is indexed once: every row asks for what is under it, and
// indexing again for each made a click on a fold arrow wait.
const indexes = new WeakMap<readonly TreeNode[], NodeIndex>();

function indexOf(data: TreeData): NodeIndex {
  const known = indexes.get(data.nodes);
  if (known) return known;
  const byId = new Map<string, TreeNode>();
  for (const node of data.nodes) if (!byId.has(node.id)) byId.set(node.id, node);
  const kids = new Map<string | null, TreeNode[]>();
  for (const node of data.nodes) {
    const up = node.parent !== null && byId.has(node.parent) ? node.parent : null;
    const list = kids.get(up);
    if (list) list.push(node);
    else kids.set(up, [node]);
  }
  const made = { byId, kids };
  indexes.set(data.nodes, made);
  return made;
}

/** Children of each node in the order the tree gives them; roots under `null`. */
export const childrenOf = (data: TreeData): Map<string | null, TreeNode[]> => indexOf(data).kids;

/** The node with this id. */
export const nodeOf = (data: TreeData, id: string | null): TreeNode | undefined =>
  id === null ? undefined : indexOf(data).byId.get(id);

const everyRow = new WeakMap<TreeData, Row[]>();

/** Every row of the tree with nothing folded or hidden, worked out once for each tree read. */
export function allRows(data: TreeData): readonly Row[] {
  const known = everyRow.get(data);
  if (known) return known;
  const rows = rowsOf(data, new Set());
  everyRow.set(data, rows);
  return rows;
}

/** The root a node hangs under; `known` is the roots that show. */
function rootIdOf(_known: ReadonlySet<string>, node: TreeNode): string {
  return node.root;
}

/** Every row under `id` (a node or a root), deepest last. */
export function below(data: TreeData, id: string): TreeNode[] {
  const kids = childrenOf(data);
  const known = new Set(data.roots.map((r) => r.id));
  const out: TreeNode[] = [];
  const walk = (at: string): void => {
    for (const kid of kids.get(at) ?? []) {
      out.push(kid);
      walk(kid.id);
    }
  };
  if (known.has(id)) {
    for (const top of kids.get(null) ?? []) {
      if (rootIdOf(known, top) !== id) continue;
      out.push(top);
      walk(top.id);
    }
  } else {
    walk(id);
  }
  return out;
}

/** The latest moment of each agent's branch: its own end (or now while live), or its start. */
function latestOf(data: TreeData, kids: Map<string | null, TreeNode[]>): Map<string, string> {
  const out = new Map<string, string>();
  const at = (node: TreeNode): string => {
    const known = out.get(node.id);
    if (known !== undefined) return known;
    const own = node.state === 'working' ? data.now : (node.ended ?? node.started ?? '');
    const latest = (kids.get(node.id) ?? []).map(at).reduce((a, b) => (b > a ? b : a), own);
    out.set(node.id, latest);
    return latest;
  };
  data.nodes.forEach(at);
  return out;
}

/**
 * The rows on screen (P41 point 2): per root (the UI's own session first), its state groups `waits
 * for you`, `working now` and `done`; in a group the flow runs gather by flow, and every run, step
 * and task hangs under what started it. Latest first at every level, a run's steps in the order
 * entered; folded branches closed. `working now (0)` shows under the UI's own session only.
 */
export function rowsOf(
  full: TreeData,
  folded: ReadonlySet<string>,
  hide: ReadonlySet<string> = new Set(),
  showHidden = false,
  limit = Infinity,
): Row[] {
  // What the person hid leaves the tree, or stays (dim) while the button shows it.
  const scope = hiddenScope(full, hide);
  const data = showHidden || scope.covered.size === 0 ? full : without(full, scope.covered);
  const kids = childrenOf(data);
  const latest = latestOf(data, kids);
  const known = new Set(data.roots.map((r) => r.id));
  const order = (list: readonly TreeNode[]): TreeNode[] =>
    [...list].sort((a, b) => (latest.get(b.id) ?? '').localeCompare(latest.get(a.id) ?? ''));
  const topOf = (root: string): TreeNode[] =>
    order((kids.get(null) ?? []).filter((n) => rootIdOf(known, n) === root));
  // The tops the person hid, by root and group, for the `+N hidden` on a group.
  const fullKids = data === full ? kids : childrenOf(full);
  const fullKnown = new Set(full.roots.map((r) => r.id));
  const hiddenIn = (root: string, state: GroupState): number =>
    data === full
      ? 0
      : (fullKids.get(null) ?? []).filter(
          (n) =>
            rootIdOf(fullKnown, n) === root &&
            scope.covered.has(n.id) &&
            groupOfBranch(n, fullKids) === state,
        ).length;
  const rows: Row[] = [];
  const walk = (
    list: readonly TreeNode[],
    depth: number,
    up: string,
    finished: boolean,
    grouped: boolean,
  ): void => {
    for (const node of list) {
      const own = kids.get(node.id) ?? [];
      const fold = node.kind === 'flow-run' && own.length > 0 && (grouped || finished);
      rows.push({
        id: node.id,
        node,
        depth,
        up,
        kids: own.length,
        below: below(data, node.id).length,
        folded: folded.has(node.id),
        finished,
        ...(fold ? { foldByDefault: true as const } : {}),
      });
      // A run's steps stay in the order entered; anything else goes latest first.
      const next = node.kind === 'flow-run' ? own : order(own);
      if (!folded.has(node.id)) walk(next, depth + 1, node.id, finished, false);
    }
  };
  // P45, P46 point 4: the open sessions first (the UI's own, then by last activity, as data gives
  // them), then every other root with something waiting for you or working, then the rest newest
  // first; `limit` of the rest show, a pager row stands for the others. A closed session or other
  // root with nothing under it is left out (P42 point 1).
  const open = (r: TreeRoot): boolean => r.current || r.session?.alive === true;
  const withTops = data.roots.filter((r) => open(r) || topOf(r.id).length > 0);
  const busy = (r: TreeRoot): boolean => {
    const b = rootBadges(data, r.id);
    return b.waits > 0 || b.working > 0 || b.queued > 0 || b.on > 0;
  };
  const rest = withTops.filter((r) => !open(r) && !busy(r));
  const ordered = [
    ...withTops.filter(open),
    ...withTops.filter((r) => !open(r) && busy(r)),
    ...rest.slice(0, limit),
  ];
  const left = rest.slice(limit);
  for (const root of ordered) {
    const tops = topOf(root.id);
    rows.push({
      id: root.id,
      root,
      depth: 0,
      up: null,
      kids: tops.length,
      below: below(data, root.id).length,
      folded: folded.has(root.id),
      ...(open(root) ? {} : { foldByDefault: true as const }),
    });
    if (folded.has(root.id)) continue;
    for (const state of GROUP_STATES) {
      const items = tops.filter((top) => groupOfBranch(top, kids) === state);
      const hiddenN = hiddenIn(root.id, state);
      if (items.length === 0 && hiddenN === 0 && !(root.current && state === 'working')) continue;
      const gid = `group:${root.id}:${state}`;
      rows.push({
        id: gid,
        group: {
          root: root.id,
          state,
          count: items.length,
          hiddenN,
          items: items.map((n) => n.id),
          ...(state === 'working' && items.every((n) => onlyQueued(data, n))
            ? { queued: true as const }
            : {}),
        },
        depth: 1,
        up: root.id,
        kids: items.length,
        below: items.reduce((sum, n) => sum + 1 + below(data, n.id).length, 0),
        folded: folded.has(gid),
        ...(state === 'done' ? { foldByDefault: true as const } : {}),
      });
      if (folded.has(gid)) continue;
      const finished = state === 'done';
      const named = new Set<string>();
      for (const top of items) {
        const same =
          top.kind === 'flow-run'
            ? items.filter((one) => one.kind === 'flow-run' && one.flow?.name === top.flow?.name)
            : [];
        if (same.length < 2) {
          walk([top], 2, gid, finished, false);
          continue;
        }
        const name = top.flow!.name;
        if (named.has(name)) continue;
        named.add(name);
        const fid = `fgroup:${root.id}:${state}:${name}`;
        rows.push({
          id: fid,
          flowGroup: { name, count: same.length, items: same.map((n) => n.id) },
          depth: 2,
          up: gid,
          kids: same.length,
          below: same.reduce((sum, n) => sum + 1 + below(data, n.id).length, 0),
          folded: folded.has(fid),
          finished,
        });
        if (!folded.has(fid)) walk(same, 3, fid, finished, true);
      }
    }
  }
  if (left.length > 0) {
    const badges = left.map((r) => rootBadges(data, r.id));
    rows.push({
      id: PAGER,
      pager: {
        more: Math.min(PAGE, left.length),
        left: left.length,
        waits: badges.filter((b) => b.waits > 0).length,
        working: badges.filter((b) => b.working + b.queued > 0).length,
      },
      depth: 0,
      up: null,
      kids: 0,
      below: 0,
      folded: false,
    });
  }
  // The button that shows what was hidden again (P40).
  if (scope.tops.length > 0) {
    rows.push({
      id: 'section:hidden',
      section: 'hidden',
      depth: 0,
      up: null,
      kids: 0,
      below: scope.tops.length,
      owed: owedIn(full, scope.covered),
      folded: false,
      ...(!showHidden ? { closed: true } : {}),
    });
  }
  if (!showHidden) return rows;
  return rows.map((row) =>
    (row.node !== undefined || row.root !== undefined) && scope.covered.has(row.id)
      ? { ...row, hidden: true as const }
      : row,
  );
}

/**
 * What the hidden ids cover (P40): every root and row under a hidden one, and the hidden ones that
 * no other hidden one covers (what the button counts). A hidden item with a question waiting under
 * it, or itself asking, is not hidden: a question is never hidden. The UI's own session can't be.
 */
export function hiddenScope(
  data: TreeData,
  hide: ReadonlySet<string>,
): { covered: Set<string>; tops: string[] } {
  const covered = new Set<string>();
  if (hide.size === 0) return { covered, tops: [] };
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const roots = new Set(data.roots.map((r) => r.id));
  const own = new Map<string, Set<string>>();
  for (const id of hide) {
    if (data.roots.some((r) => r.id === id && r.current) || (!byId.has(id) && !roots.has(id)))
      continue;
    const under = below(data, id);
    const mine = byId.get(id);
    if (under.some((n) => n.state === 'asking') || mine?.state === 'asking') continue;
    own.set(id, new Set([id, ...under.map((n) => n.id)]));
  }
  for (const ids of own.values()) ids.forEach((id) => covered.add(id));
  const tops = [...own.keys()].filter(
    (id) => ![...own].some(([other, ids]) => other !== id && ids.has(id)),
  );
  return { covered, tops };
}

/** What of the rows `ids` the counts still hold: waiting for you, and else to decide. */
function owedIn(data: TreeData, ids: ReadonlySet<string>): { waits: number; decide: number } {
  const hidden = data.nodes.filter((n) => ids.has(n.id));
  return {
    waits: hidden.filter(waitsNow).length,
    decide: toDecideIn(data, ids),
  };
}

/** The tree without the rows and roots in `gone`. */
function without(data: TreeData, gone: ReadonlySet<string>): TreeData {
  return {
    ...data,
    nodes: data.nodes.filter((n) => !gone.has(n.id)),
    roots: data.roots.filter((r) => !gone.has(r.id)),
    flows: data.flows.filter((f) => !gone.has(f.node)),
  };
}

/**
 * The hide key (P40): hides the row with everything under it, or shows it again when it is hidden
 * (or under a hidden one, then that one). The selection moves to what holds the row.
 */
export function hideKey(
  data: TreeData,
  hide: ReadonlySet<string>,
  id: string,
): { hidden: Set<string>; select: string; note?: string } {
  const next = new Set(hide);
  if (data.roots.some((r) => r.id === id && r.current)) {
    return { hidden: next, select: id, note: "This session can't be hidden." };
  }
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  // The hidden item that covers the row: itself, or the nearest one above it.
  const seen = new Set<string>();
  let at: TreeNode | undefined = byId.get(id);
  let cover = hide.has(id) ? id : undefined;
  while (cover === undefined && at !== undefined && !seen.has(at.id)) {
    seen.add(at.id);
    if (hide.has(at.id)) cover = at.id;
    else at = at.parent === null ? undefined : byId.get(at.parent);
  }
  const node = byId.get(id);
  if (cover === undefined && node !== undefined && hide.has(node.root)) cover = node.root;
  if (cover !== undefined) {
    next.delete(cover);
    return { hidden: next, select: id };
  }
  next.add(id);
  return { hidden: next, select: node === undefined ? id : (node.parent ?? node.root) };
}

/** The name a row goes by: the agent's, `flow <name>`, a step's number and id with `×2` for a repeat (P41 point 3). */
export const rowName = (node: TreeNode): string =>
  node.kind === 'flow-step'
    ? `${node.flow?.seq ?? ''} ${node.title.replace(/, (\d+)(?:st|nd|rd|th) time$/, ' ×$1')}`.trim()
    : node.agent;

/** Who does a step in plain words: `command`, `you`, a person's name; nothing for a model alone. */
export function rowWho(node: TreeNode): string {
  if (node.kind !== 'flow-step') return '';
  const actor = node.flow?.actor ?? node.agent;
  return actor === node.model ? '' : actor;
}

/** The model column of a row: plain words; none for a run, a command or a `you` step (P41 point 3). */
export const rowModel = (node: TreeNode): string =>
  node.kind === 'flow-step' ? node.model : modelOf(node);

/** The title column: a task's title; a run's input line; a step has none (its who is its own column). */
export const rowTitle = (node: TreeNode): string => (node.kind === 'flow-step' ? '' : node.title);

const nameOf = (data: TreeData, id: string | null): string => {
  const node = nodeOf(data, id);
  return node ? rowName(node) : 'an agent';
};

/** A span in one human unit: `16s`, `4m`, `5h`, `2d` (P42 point 1). */
export function durationText(from: string | null, to: string | null, now: string): string {
  if (from === null) return '';
  const ms = Date.parse(to ?? now) - Date.parse(from);
  if (!Number.isFinite(ms)) return '';
  return shortDuration(ms);
}

export { agoText } from './ago.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `HH:MM`, local time; with `now`, a time from another day also has its date: `Dec 18 19:17` (P42). */
export function clockText(iso: string, now?: string): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '';
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const today = now === undefined ? at : new Date(now);
  if (!Number.isFinite(today.getTime()) || at.toDateString() === today.toDateString()) return clock;
  return `${MONTHS[at.getMonth()]} ${at.getDate()} ${clock}`;
}

/**
 * Two times as one span, with no words (P43): `19:20–19:21`, an open one `16:48–`; the date comes
 * with a time that isn't today (`Dec 18 19:17–16:48`).
 */
export function spanClock(from: string | null, to: string | null, now: string): string {
  if (from === null) return '';
  const start = clockText(from, now);
  if (to === null) return `${start}–`;
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return `${start}–${clockText(to, sameDay ? undefined : now)}`;
}

export interface Look {
  /** The state's icon and its tone (P45); none for a root or a group. */
  icon: string;
  iconTone: Tone;
  /** The state in a word (P42 point 2); none for a root or a group, which have no state of their own. */
  word: string;
  tone: Tone;
  /** What goes with it: `at approve`, `→ pass`, `go or stop`, `held at plan`. */
  text: string;
}

/** The state icons, with what each means and its colour (P45); the help lists them. */
export const STATE_WORDS: { icon: string; word: string; tone: Tone; means: string }[] = [
  { icon: '●', word: 'working', tone: 'ok', means: 'an agent or a command runs now' },
  { icon: '○', word: 'queued', tone: 'muted', means: 'not started yet: it waits for its turn' },
  {
    icon: '?',
    word: 'waits',
    tone: 'wait',
    means: 'waits for your answer; it went to the session its work came from',
  },
  { icon: '!', word: 'held', tone: 'wait', means: 'a flow run held until you go on or stop it' },
  { icon: '◌', word: 'on', tone: 'accent', means: 'stays on: it waits, and nothing runs' },
  {
    icon: '◌',
    word: 'sleeping',
    tone: 'muted',
    means: 'stays on, but takes nothing until it is on again',
  },
  { icon: '✓', word: 'done', tone: 'ok', means: 'ended well' },
  { icon: '×', word: 'failed', tone: 'bad', means: 'ended short of its goal' },
  { icon: '■', word: 'stopped', tone: 'stopped', means: 'stopped by you or an agent' },
];

/** The width of a column of state words: the longest and a space. */
export const STATE_W = Math.max(...STATE_WORDS.map((one) => one.word.length)) + 1;

const ICON: Record<string, { icon: string; iconTone: Tone }> = Object.fromEntries(
  STATE_WORDS.map((w) => [w.word, { icon: w.icon, iconTone: w.tone }]),
);

/** How an ended row ended, as its answer column says it; none for a flow run's own row. */
function endText(n: TreeNode): string {
  // Only a check that passed is marked: most jobs have none, and that is said where one is opened (P71).
  const mark = n.state === 'done' && n.check?.state === 'passed' ? ', checked' : '';
  if (n.kind === 'task') return `→ ${n.blocked === true ? 'blocked' : n.state}${mark}`;
  if (n.kind !== 'flow-step') return '';
  if (n.flow?.answer) return `→ ${n.flow.answer}`;
  return n.state === 'failed' ? '→ error' : n.state === 'stopped' ? '→ stopped' : '';
}

/** A short word for what a task or step needs you to decide once it ended. */
const TO_DECIDE = 'to decide';

/** The state word, colour and words of a row (P42 points 1 to 3). */
export function lookOf(data: TreeData, row: Row): Look {
  const none = { icon: '', iconTone: 'dim' as Tone };
  const ic = (word: string): { icon: string; iconTone: Tone } => ICON[word] ?? none;
  if (row.root !== undefined) return { ...none, word: '', tone: 'accent', text: '' };
  if (row.group !== undefined) {
    const one = row.group.state;
    return {
      ...none,
      word: '',
      tone: one === 'waits' ? 'wait' : one === 'working' ? 'run' : 'ok',
      text: '',
    };
  }
  if (!row.node) return { ...none, word: '', tone: 'dim', text: '' };
  const n = row.node;
  const flow = n.flow;
  switch (n.state) {
    case 'working':
      return {
        ...ic('working'),
        word: 'working',
        tone: 'run',
        text: n.kind === 'flow-run' ? `at ${flow?.step ?? 'start'}` : '',
      };
    case 'on':
      return { ...ic('on'), word: 'on', tone: 'accent', text: 'on, waiting' };
    case 'sleeping':
      return { ...ic('sleeping'), word: 'sleeping', tone: 'dim', text: 'sleeping' };
    case 'asking': {
      if (n.waitsForYou) {
        if (n.kind === 'flow-run') {
          const held = flow?.waitingFor?.startsWith('held') === true;
          return {
            ...ic(held ? 'held' : 'waits'),
            word: held ? 'held' : 'waits',
            tone: 'wait',
            text: held ? `held at ${flow?.step ?? ''}` : `waits for you at ${flow?.step ?? ''}`,
          };
        }
        // P45: the words stay beside the icon, so a wait is never only an icon.
        const answers = flow?.answers?.join(' or ');
        return {
          ...ic('waits'),
          word: 'waits',
          tone: 'wait',
          text: `waits for you: ${answers ? answers : 'asks you'}`,
        };
      }
      if (n.kind === 'flow-run')
        return { ...ic('working'), word: 'working', tone: 'run', text: `at ${flow?.step ?? ''}` };
      return {
        ...ic('working'),
        word: 'working',
        tone: 'accent',
        text: `asks ${nameOf(data, n.asks?.to ?? null)}`,
      };
    }
    case 'queued':
      return {
        ...ic('queued'),
        word: 'queued',
        tone: n.why === null ? 'dim' : 'wait',
        text: n.why !== null ? n.why : n.after !== null ? `after ${nameOf(data, n.after)}` : '',
      };
    case 'done':
      return {
        ...ic('done'),
        word: 'done',
        tone: 'ok',
        text: endText(n),
      };
    case 'failed':
    case 'stopped':
      return { ...ic(n.state), word: n.state, tone: 'bad', text: endText(n) };
  }
}

/** Whether nothing of a row runs, and it or something under it waits for its turn. */
function onlyQueued(data: TreeData, top: TreeNode): boolean {
  const branch = [top, ...below(data, top.id)];
  return !branch.some((n) => n.running) && branch.some((n) => n.state === 'queued');
}

/** A state group's words; `queued` when nothing in `working now` runs yet. */
export function groupLabel(group: NonNullable<Row['group']>): string {
  return group.queued ? 'queued' : GROUP_LABEL[group.state];
}

/**
 * How a state reads in the panel's head, each word said once: `word` before the name, `text` among
 * the facts, and `whole` where one place says both.
 */
export function stateWords(look: { word: string; text: string }): {
  word: string;
  text: string;
  whole: string;
} {
  const { word, text } = look;
  const arrow = text.startsWith('→ ');
  const bare = arrow ? text.slice(2) : text;
  if (
    word === '' ||
    !(bare === word || bare.startsWith(`${word} `) || bare.startsWith(`${word},`))
  ) {
    return { word, text, whole: [word, text].filter((one) => one !== '').join(' ') };
  }
  // `→ done, checked` adds only `checked`; `waits for you` says the word itself.
  if (arrow || bare === word) {
    return { word, text: bare.slice(word.length).replace(/^,?\s*/, ''), whole: bare };
  }
  return { word: '', text: bare, whole: bare };
}

/** Who asked a question, in words: an agent, or a flow step with its flow (P40 point 5). */
export function askerOf(data: TreeData, id: string): string {
  const node = data.nodes.find((n) => n.id === id);
  if (!node) return 'an agent';
  return node.kind === 'flow-step' && node.flow
    ? `step ${node.title} of flow ${node.flow.name}`
    : rowName(node);
}

/** The tokens of the rows under a root (a flow run's row repeats its steps, so it adds none). */
export function rootTokens(data: TreeData, id: string): number {
  return below(data, id).reduce((sum, n) => sum + ownTokens(n), 0);
}

/** The tokens a row adds to a sum: a flow run repeats its steps', a person that is on its tasks'. */
export const ownTokens = (n: TreeNode): number =>
  n.kind === 'flow-run' ? 0 : (n.kept?.own ?? n.tokens);

/**
 * What a root has waiting for you, working, queued, and under it, counted by top row (P41 point 5).
 * Of the rows of `working now`, one that only waits for its turn is queued, as in the header.
 */
export function rootBadges(
  data: TreeData,
  id: string,
): { waits: number; working: number; queued: number; on: number; total: number } {
  const kids = childrenOf(data);
  const known = new Set(data.roots.map((r) => r.id));
  const tops = (kids.get(null) ?? []).filter((n) => rootIdOf(known, n) === id);
  const by = (state: GroupState): TreeNode[] =>
    tops.filter((top) => groupOfBranch(top, kids) === state);
  const live = by('working');
  const queued = live.filter((top) => onlyQueued(data, top)).length;
  return {
    waits: by('waits').length,
    working: live.length - queued,
    queued,
    on: by('on').length,
    total: tops.length,
  };
}

/** `1 waits for you`, `5 wait for you`. */
export const waitsText = (n: number): string => `${n} wait${n === 1 ? 's' : ''} for you`;

/**
 * A root's name as the tree shows it (P41 point 2, P46 point 4): a session by its name and whether
 * it is open or closed; the one the UI was opened from says `(this session)`.
 */
export function rootName(_data: TreeData, root: TreeRoot): string {
  if (root.kind === 'session' && root.session) {
    // A left session shows as a closed one, marked `(left)` (P48 point 6, 10).
    const state = root.session.left !== null ? 'left' : root.session.alive ? 'open' : 'closed';
    return `${root.label} (${root.current ? (state === 'left' ? 'left, this session' : 'this session') : state})`;
  }
  return root.label;
}

/** Where a question goes, as the UI says it: `answer in 'Antctl flows overview'` (P46 point 3). */
export function answerIn(data: TreeData, question: string | null | undefined): string {
  const session = data.questions.find((q) => q.id === question)?.session ?? null;
  const root = session === null ? undefined : data.roots.find((r) => r.session?.id === session);
  return root === undefined
    ? 'open a session in this folder to answer'
    : `answer in '${root.session?.name ?? root.label}'`;
}

/** A held flow run: it waits until you say how it goes on. */
export const isHeld = (node: TreeNode): boolean =>
  node.kind === 'flow-run' && node.flow?.waitingFor?.startsWith('held') === true;

/** The latest step a run entered. */
export function lastStep(data: TreeData, run: TreeNode): TreeNode | undefined {
  return (childrenOf(data).get(run.id) ?? []).reduce<TreeNode | undefined>(
    (a, b) => (a === undefined || (b.flow?.seq ?? 0) > (a.flow?.seq ?? 0) ? b : a),
    undefined,
  );
}

/** A command step that didn't pass: what it printed matters at its end. */
export const failedCommand = (node: TreeNode): boolean =>
  node.flow?.command != null &&
  (node.state === 'failed' || node.flow.answer === 'error' || node.flow.answer === 'fail');

/**
 * Why a held run waits, in a few words, from the run's own facts (never from the stored question,
 * which may carry commands): `lint failed (exit 3)`.
 */
export function heldReason(data: TreeData, run: TreeNode): string {
  const flow = run.flow!;
  const step = lastStep(data, run);
  const name = step?.flow?.step ?? flow.step ?? 'the run';
  // `held: <why> at <step>`, as the run's row carries it.
  let why = (flow.waitingFor ?? '').replace(/^held:?\s*/, '');
  if (flow.step !== null && why.endsWith(` at ${flow.step}`)) {
    why = why.slice(0, -` at ${flow.step}`.length);
  } else if (why === `at ${flow.step ?? ''}`) why = '';
  const failure = step?.failure ?? '';
  const failed = step !== undefined && (step.state === 'failed' || step.flow?.answer === 'error');
  const exit = /\bexit (-?\d+)\b/.exec(failure)?.[1];
  if (step?.flow?.command != null && failed && exit !== undefined) {
    return `${name} failed (exit ${exit})`;
  }
  if (why === 'needs-decision') return `${name} needs a decision`;
  if (why === 'blocked') return `${name} is blocked`;
  if (why === 'timeout') return `${name} ran past its time`;
  if (why === 'step-missing') return `the step to go on at after ${name} is missing`;
  if (failed && failure !== '') return `${name} failed: ${failure}`;
  return why === '' ? `${name} is held` : `${name}: ${why}`;
}

/** A question in one line, who asks first, with no command in it; a held run's is its reason. */
export function questionWords(data: TreeData, question: { from: string; text: string }): string {
  const node = nodeOf(data, question.from);
  if (node && isHeld(node)) {
    const n = node.flow!.n == null ? '' : ` #${node.flow!.n}`;
    return `${node.flow!.name}${n}: ${heldReason(data, node)}`;
  }
  return `${askerOf(data, question.from)}: ${withoutCommand(question.text).split(/\r?\n/)[0] ?? ''}`;
}

/** A question as stored, without the closing `Answer with …` some carry: you answer in your session. */
export const withoutCommand = (text: string): string =>
  text.replace(/\s*Answer with `[^`]*`\.?\s*$/, '');

/**
 * The ended work among `ids` that is to be accepted, retried or dropped and isn't counted as waiting
 * for you: an agent gave it, or you stopped it.
 */
export function toDecideIn(data: TreeData, ids: ReadonlySet<string>): number {
  return data.toDecide.filter((one) => ids.has(one.task) && nodeOf(data, one.task)?.yours !== true)
    .length;
}

/** `1 to decide`. */
export const decideText = (n: number): string => `${n} to decide`;

/** Every task or run under the root `id`, by id. */
export const idsUnder = (data: TreeData, id: string): Set<string> =>
  new Set(below(data, id).map((n) => n.id));

/** A folder written one way, to see whether two are the same. */
const folderKey = (folder: string): string => {
  const path = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(path) ? path.toLowerCase() : path;
};
export const sameFolder = (a: string, b: string): boolean => folderKey(a) === folderKey(b);

/**
 * A work row's second line, dim under the first (P42 point 1): when it started and ended, what
 * started it, and for a waiting row where to answer; a root says what waits under it in words.
 */
export function secondLine(data: TreeData, row: Row): string {
  const at = (iso: string | null): string => (iso === null ? '' : clockText(iso, data.now));
  if (row.root !== undefined) {
    const s = row.root.session;
    const badges = rootBadges(data, row.root.id);
    const decide = toDecideIn(data, idsUnder(data, row.root.id));
    const parts = [
      ...(s === null ? [] : [spanClock(s.started, s.alive ? null : s.ended, data.now)]),
      ...(s === null || s.alive
        ? []
        : s.ended === null
          ? [s.left === null ? 'closed' : `left ${at(s.left)}`]
          : []),
      ...(badges.waits > 0 ? [waitsText(badges.waits)] : []),
      ...(decide > 0 ? [decideText(decide)] : []),
      ...(badges.working > 0 ? [`${badges.working} working`] : []),
      ...(badges.queued > 0 ? [`${badges.queued} queued`] : []),
      ...(badges.on > 0 ? [`${badges.on} on`] : []),
      ...(row.folded || s === null || badges.waits + badges.working + badges.queued === 0
        ? [`${badges.total} in all`]
        : []),
    ];
    return parts.join(' · ');
  }
  const n = row.node;
  if (n === undefined) return '';
  const flow = n.flow;
  // Compact times (P43): `19:20–19:21 (38s)`, a running one `19:20– (4m)`, with the date when not today.
  const when = (): string => {
    if (n.started === null) return 'not started';
    const span = spanClock(n.started, n.ended, data.now);
    if (n.ended === null) {
      return n.state === 'working' ? `${span} (${durationText(n.started, null, data.now)})` : span;
    }
    return `${span} (${durationText(n.started, n.ended, data.now)})`;
  };
  // Who started it, only when that differs from the root it sits under.
  const rootOf = data.roots.find((r) => r.id === n.root);
  const rootStarter = rootOf === undefined ? 'your session' : rootOf.label;
  const by = (): string[] => {
    // A step stands under its run: that its flow started it needs no words.
    if (n.kind === 'flow-step') return [];
    const starter = startedBy(data, n);
    return starter === rootStarter ? [] : [`by ${starter}`];
  };
  if (n.kept) {
    return [
      `on since ${at(n.kept.since)}`,
      `${n.kept.turns} turn${n.kept.turns === 1 ? '' : 's'}`,
      ...(n.kept.next === null || n.state !== 'on' ? [] : [`next look ${at(n.kept.next)}`]),
      ...by(),
    ].join(' · ');
  }
  if (n.kind === 'flow-run') {
    // Most important first, so a narrow window cuts only the id or the result.
    return [
      when(),
      ...(n.started === null ? [] : by()),
      ...(flow?.of == null
        ? flow?.reached
          ? [
              `${flow.reached} step${flow.reached === 1 ? '' : 's'}${n.ended === null ? ' so far' : ''}`,
            ]
          : []
        : [`${flow.reached ?? 0} of ${flow.of} steps`]),
      shortId(n.id),
      ...(n.ended !== null && n.result !== null && n.result !== n.state ? [n.result] : []),
    ].join(' · ');
  }
  if (n.state === 'asking' && n.waitsForYou) {
    const asked = data.questions.find((q) => q.id === n.asks?.question)?.asked ?? n.started;
    return [
      asked === null
        ? 'waiting'
        : `${spanClock(asked, null, data.now)} waits (${durationText(asked, null, data.now)})`,
      answerIn(data, n.asks?.question),
      ...(flow?.told == null ? [] : [`told ${at(flow.told)}`]),
    ].join(' · ');
  }
  const after =
    n.kind === 'flow-step'
      ? flow?.via === 'retry'
        ? 'retried after an error'
        : flow?.after == null
          ? // A script's step says what it was asked; the order is the script's.
            [flow?.group, flow?.asks].filter((one) => one != null).join(': ') ||
            (flow?.asks === undefined ? 'first step' : null)
          : flow.via === 'answer'
            ? `moved here by an answer after ${flow.after.step}`
            : `after ${flow.after.step}: ${flow.after.answer ?? '…'}`
      : null;
  // The output preview goes last: it is what a narrow window cuts first (P43). Where the change is
  // goes first: no window cuts it.
  return [
    ...(n.standing === undefined ? [] : [n.standing]),
    when(),
    ...(n.toDecide ? [TO_DECIDE] : []),
    ...(n.failure == null ? [] : [n.failure]),
    ...(n.check == null ? [] : [n.check.words]),
    ...(after === null ? by() : [after]),
    ...(flow?.preview == null ? [] : [flow.preview]),
  ].join(' · ');
}

/** The text of a count of tokens: `41k`. */
export const tokenText = (n: number): string => (n > 0 ? tokensText(n) : '');

/** The folder's name as the header shows it. */
export function folderName(folder: string): string {
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? folder;
}

export interface HeaderFacts {
  /** How many sessions of the project are open. */
  open: number;
  /** Agent runs and commands in progress now. */
  working: number;
  /** Queued to run, not started. */
  queued: number;
  /** What waits on you: questions to you, `you` steps, held runs, and ended jobs of yours. */
  waiting: number;
  /** Done jobs whose change is not in your folder yet, but for those that wait on you already. */
  toMerge: number;
  tokens: number;
}

/** A wait on you: a question to you, a `you` step, a held flow run, or an ended job of yours. */
function waitsNow(n: TreeNode): boolean {
  // A flow run's row repeats its steps' state (P40): a run counts only when it is held itself.
  return (
    n.yours === true ||
    (n.waitsForYou && (n.kind !== 'flow-run' || n.flow?.waitingFor?.startsWith('held') === true))
  );
}

/**
 * What the header counts (P41 point 1), over every row, hidden ones too: what runs, what is queued,
 * and what waits on you, ended jobs of yours included.
 */
export function headerFacts(data: TreeData): HeaderFacts {
  // A flow run's row repeats its steps' state and tokens (P40): only agents and steps count.
  const parts = data.nodes.filter((n) => n.kind !== 'flow-run');
  return {
    open: data.roots.filter((r) => r.session?.alive === true).length,
    working: parts.filter((n) => n.running).length,
    queued: parts.filter((n) => n.state === 'queued').length,
    waiting: data.nodes.filter(waitsNow).length,
    toMerge: data.nodes.filter((n) => n.toMerge === true && !waitsNow(n)).length,
    tokens: parts.reduce((sum, n) => sum + ownTokens(n), 0),
  };
}

/** Whether a project holds the folder (P50 point 10): its name when it isn't the folder's own. */
function projectWords(data: TreeData | undefined, folder: string): Line {
  if (!data || data.project === undefined) return [];
  if (data.project === null) return [{ t: '  no project', tone: 'dim' }];
  if (data.project === folderName(folder)) return [];
  return [{ t: `  project ${data.project}`, tone: 'dim' }];
}

/** The header's button that opens the Setup screen. */
const SETUP_BUTTON = '[ Setup ]';
/** The one before it that opens Suggest flows, while the folder's question has no answer (P68). */
const SUGGEST_BUTTON = '[ Suggest flows ]';

/** The header line, and the columns of its Setup button, counted from 0, up to not including `to`. */
export interface Header {
  line: Line;
  /** The columns of `N wait for you`, when something does. */
  waits?: Area;
  button?: { from: number; to: number };
  /** The columns of its Suggest flows button. */
  suggest?: { from: number; to: number };
}

/**
 * The header: the names and the folder on the left, the counts and the clock on the right. With
 * `setup` the right side ends with the Setup button before the clock, and gives up its less needed
 * words in a narrow window so that the button, what waits and the warning always show.
 */
export function headerLine(
  data: TreeData | undefined,
  folder: string,
  now: Date,
  width: number,
  daemon: boolean | undefined,
  update?: string,
  setup = false,
  suggest = false,
  stopped = false,
  // Nothing runs, waits its turn or is scheduled: a stopped helper asks for nothing.
  idle = false,
): Header {
  const name: Line = [
    { t: WORDMARK[0], tone: 'text', bold: true },
    { t: WORDMARK[1], tone: 'brand', bold: true },
    { t: '  ' },
    { t: folderName(folder), bold: true },
  ];
  const short: Line = [...name, ...projectWords(data, folder)];
  // The folder's path only where all of it fits: a cut one says nothing.
  const withPath = (room: number): Line => {
    const long: Line = [...short, { t: `  ${folder}`, tone: 'dim' }];
    return lineWidth(long) <= room ? long : short;
  };
  if (!data) return { line: fitLine(withPath(width), width) };
  const f = headerFacts(data);
  // How many of the things a narrow window gives up are gone: in this order, the update notice, the
  // tokens, the clock, the session count, the long wait text, the long warning, the queued count,
  // the working count.
  // With nothing run in the folder there is nothing to count.
  const fresh = data.nodes.length === 0;
  const rightSide = (gone: number): Line => {
    const queued = f.queued > 0 && gone < 7 ? ` · ${f.queued} queued` : '';
    // Only a question is answered in a session; an ended job shows its command.
    const asked = data.nodes.some((n) => n.waitsForYou);
    const answer = asked && gone < 5 ? ' · answer in the session named on each' : '';
    // After `stop --all` nothing starts, the helper on or off: resuming comes first.
    const warning: Line = stopped
      ? [
          {
            t: gone < 6 ? `  ⚠ everything is stopped: ${COMMAND} resume` : '  ⚠ all stopped',
            tone: 'bad',
          },
        ]
      : daemon === false && !(idle && f.working === 0 && f.queued === 0)
        ? [{ t: `  ⚠ helper off${gone < 6 ? `: ${COMMAND} daemon --detach` : ''}`, tone: 'bad' }]
        : [];
    // `N working` is what really runs; `N wait for you` what needs you now, answered in the session
    // each went to (P41 point 1, P42 point 3, P46 point 3).
    const right: Line = [
      ...(gone >= 4 || (fresh && f.open === 0)
        ? []
        : [
            f.open > 0
              ? { t: `◆ ${f.open} session${f.open === 1 ? '' : 's'} open`, tone: 'this' as const }
              : { t: '◇ no session open', tone: 'dim' as const },
          ]),
      // With the session count gone, the warning moves behind what waits.
      ...(gone >= 4 ? [] : warning),
      ...(gone >= 8 || fresh
        ? []
        : [{ t: `  ${f.working} working${queued}`, tone: 'run' as const }]),
      ...(fresh
        ? []
        : [
            {
              t: `  ${waitsText(f.waiting)}${answer}`,
              tone: f.waiting > 0 ? ('wait' as const) : ('muted' as const),
            },
          ]),
      ...(f.toMerge > 0 && gone < 5
        ? [{ t: `  ${f.toMerge} to merge`, tone: 'wait' as const }]
        : []),
      ...(gone >= 4 ? warning : []),
      ...(gone >= 2 || fresh
        ? []
        : [{ t: `  ${tokensText(f.tokens)} tokens`, tone: 'muted' as const }]),
      ...(update === undefined || gone >= 1
        ? []
        : [{ t: `  update: ${update}`, tone: 'muted' as const }]),
      ...(suggest && setup && gone < 7
        ? [{ t: '  ' }, { t: SUGGEST_BUTTON, tone: 'accent' as const, bold: true }]
        : []),
      ...(setup ? [{ t: '  ' }, { t: SETUP_BUTTON, tone: 'accent' as const, bold: true }] : []),
      ...(gone >= 3 ? [] : [{ t: `  ${clockText(now.toISOString())}`, tone: 'dim' as const }]),
    ];
    // Whatever comes first starts without the gap before it.
    const [first, ...rest] = right;
    return first === undefined ? [] : [{ ...first, t: first.t.trimStart() }, ...rest];
  };
  let gone = 0;
  let right = rightSide(gone);
  while (setup && gone < 8 && lineWidth(name) + 1 + lineWidth(right) > width) {
    right = rightSide(++gone);
  }
  const room = Math.max(0, width - lineWidth(right) - 1);
  const line = fitLine([...fitLine(withPath(room), room), { t: ' ' }, ...right], width);
  const place = (text: string): Area | undefined => {
    const at = right.findIndex((s) => s.t === text);
    const from = room + 1 + lineWidth(right.slice(0, at));
    return at < 0 ? undefined : { from, to: from + textWidth(text) };
  };
  // Counted past the gap before the words, and without the hint after them.
  const counted = right.find((s) => s.t.trimStart().startsWith(waitsText(f.waiting)));
  const whole = f.waiting > 0 && counted ? place(counted.t) : undefined;
  const lead = counted ? textWidth(counted.t) - textWidth(counted.t.trimStart()) : 0;
  const waits = whole && {
    from: whole.from + lead,
    to: whole.from + lead + textWidth(waitsText(f.waiting)),
  };
  const found = waits ? { waits } : {};
  if (!setup) return { line, ...found };
  const first = place(SUGGEST_BUTTON);
  return { line, ...found, button: place(SETUP_BUTTON)!, ...(first ? { suggest: first } : {}) };
}

/** Where the header's `N wait for you` stands, from column `from` up to `to`, counted from 0. */
export interface Area {
  from: number;
  to: number;
}

/** Where a jump to what waits for you lands, and what has to open for it to show. */
export interface Jump {
  select: string;
  folded: Set<string>;
  /** The rows above it, which must stay open. */
  opened: string[];
  showHidden: boolean;
  pages: number;
}

/**
 * The next row that waits for you after the row `after` (the first, without one, and again after
 * the last), with the folds above it opened, the hidden rows shown when it is one of them, and as
 * many pages of older sessions as it takes. Undefined when nothing waits.
 */
export function nextWaiting(
  data: TreeData,
  folded: ReadonlySet<string>,
  hide: ReadonlySet<string>,
  showHidden: boolean,
  pages: number,
  after = '',
): Jump | undefined {
  // Hidden rows are looked at in their place too: the header counts them.
  const all = rowsOf(data, new Set(), hide, true);
  const from = all.findIndex((r) => r.id === after);
  const waits = (r: Row): boolean => r.node !== undefined && waitsNow(r.node);
  const row = all.find((r, i) => i > from && waits(r)) ?? all.find(waits);
  const found = row && { all, row, hidden: showHidden || row.hidden === true };
  if (!found) return undefined;
  const byId = new Map(found.all.map((r) => [r.id, r]));
  const opened: string[] = [];
  for (let up = found.row.up; up !== null; up = byId.get(up)?.up ?? null) opened.push(up);
  const open = new Set(folded);
  opened.forEach((id) => open.delete(id));
  const shows = (n: number): boolean =>
    rowsOf(data, open, hide, found.hidden, PAGE * (1 + n)).some((r) => r.id === found.row.id);
  let more = pages;
  while (!shows(more) && PAGE * (1 + more) < data.roots.length) more++;
  return { select: found.row.id, folded: open, opened, showHidden: found.hidden, pages: more };
}

/** `4 agents: 2 working, 2 done, 1 flow run` for the rows of a root. */
function underText(nodes: readonly TreeNode[]): string {
  const agents = nodes.filter((n) => n.kind !== 'flow-run');
  const runs = nodes.filter((n) => n.kind === 'flow-run').length;
  const by = (...states: NodeState[]): number =>
    agents.filter((n) => states.includes(n.state)).length;
  const parts = [
    ['working', by('working')],
    ['asking', by('asking')],
    ['queued', by('queued')],
    ['on', by('on', 'sleeping')],
    ['done', by('done')],
    ['ended early', by('failed', 'stopped')],
  ]
    .filter(([, n]) => (n as number) > 0)
    .map(([what, n]) => `${n} ${what}`);
  if (agents.length === 0 && runs === 0) return 'no agents yet';
  const flows = runs === 0 ? [] : [`${runs} flow run${runs === 1 ? '' : 's'}`];
  return `${agents.length} agent${agents.length === 1 ? '' : 's'}: ${[...parts, ...flows].join(', ')}`;
}

/** A root in three lines: since when, what is under it, what waits for you. */
export function rootSummary(data: TreeData, root: TreeRoot): { label: string; value: string }[] {
  const mine = data.nodes.filter((n) => n.root === root.id);
  const badges = rootBadges(data, root.id);
  const decide = toDecideIn(data, new Set(mine.map((n) => n.id)));
  const s = root.session;
  const since =
    s === null
      ? root.label
      : [
          spanClock(s.started, s.alive ? null : s.ended, data.now),
          s.tool.replace(/-(code|cli)$/, ''),
          s.left !== null ? 'left' : s.alive ? 'open' : 'closed',
        ].join(' · ');
  return [
    { label: s === null ? 'started by' : 'since', value: since },
    { label: 'under it', value: underText(mine) },
    {
      label: 'waits',
      value:
        [
          ...(badges.waits > 0 ? [`${badges.waits} for you`] : []),
          ...(decide > 0 ? [decideText(decide)] : []),
        ].join(' · ') || 'nothing',
    },
  ];
}

/**
 * What Stop would end: the agent and the live ones under it. A flow run stops as `antctl flow stop
 * <run>` does (P41 point 6): its steps end with it.
 */
export function stopScope(
  data: TreeData,
  id: string,
): { node: TreeNode; under: number } | undefined {
  const node = data.nodes.find((n) => n.id === id);
  if (!node || !isLive(node) || node.kind === 'kept') return undefined;
  return { node, under: below(data, id).filter(isLive).length };
}

/** The name of the agent that started `node`; its session's name for a top-level one. */
export function startedBy(data: TreeData, node: TreeNode): string {
  if (node.parent !== null) return nameOf(data, node.parent);
  const root = data.roots.find((r) => r.id === node.root);
  return root === undefined ? 'your session' : root.label;
}

/** The status Herdr is told (P35, P38 point 10). */
export type HerdrState = 'blocked' | 'working' | 'idle';

/**
 * `working` while any agent or command of the folder runs (a row waiting on you never counts);
 * `blocked` only while a question for you waits and no session of the project is open (P46
 * point 5); else `idle`.
 */
export function herdrStateOf(data: TreeData): HerdrState {
  const toYou = data.questions.some((q) => q.to === TO_YOU);
  if (toYou && !data.roots.some((r) => r.session?.alive === true)) return 'blocked';
  if (data.nodes.some((n) => n.kind !== 'flow-run' && n.running)) return 'working';
  return 'idle';
}

/** Where the selection goes after a key. */
export function moveSelect(rows: readonly Row[], current: string, by: number): string {
  const pick = rows.filter((r) => r.section === undefined && r.note === undefined);
  const at = Math.max(
    0,
    pick.findIndex((r) => r.id === current),
  );
  return pick[Math.max(0, Math.min(pick.length - 1, at + by))]?.id ?? current;
}

/** Where PgUp and PgDn go: a screen's worth of rows from the selection, by the rows' heights (P45). */
export function pageSelect(
  rows: readonly Row[],
  heights: readonly number[],
  current: string,
  lines: number,
  down: boolean,
): string {
  const at = Math.max(
    0,
    rows.findIndex((r) => r.id === current),
  );
  let i = at;
  let used = 0;
  for (;;) {
    const next = i + (down ? 1 : -1);
    if (next < 0 || next >= rows.length) break;
    if (used + (heights[next] ?? 1) > lines && i !== at) break;
    used += heights[next] ?? 1;
    i = next;
    if (used >= lines) break;
  }
  return rows[i]?.id ?? current;
}

/** The first or last row you can select (Home, End). */
export function edgeSelect(rows: readonly Row[], last: boolean): string {
  const pick = rows.filter((r) => r.section === undefined && r.note === undefined);
  return (last ? pick[pick.length - 1] : pick[0])?.id ?? '';
}

/**
 * ← and →: → opens a folded branch; ← folds an open one, and on a leaf (or a folded one) goes to
 * the row above it.
 */
export function foldKey(
  rows: readonly Row[],
  folded: ReadonlySet<string>,
  current: string,
  open: boolean,
): { folded: Set<string>; select: string } {
  const next = new Set(folded);
  const row = rows.find((r) => r.id === current);
  if (!row) return { folded: next, select: current };
  if (open) {
    next.delete(current);
    return { folded: next, select: current };
  }
  if (row.kids > 0 && !row.folded) {
    next.add(current);
    return { folded: next, select: current };
  }
  return { folded: next, select: row.up ?? current };
}

/** The keys in the bar, in order: key, what it does, and whether it sits at the right. */
export function keyHints(
  zoom: boolean,
  canStop: boolean,
  hiddenCount = 0,
  selectedHidden = false,
  setup = false,
  tools = false,
  acts: readonly { key: string; label: string }[] = [],
): { key: string; label: string; right?: boolean }[] {
  return [
    { key: '↑↓', label: 'select' },
    { key: '←→', label: 'fold' },
    { key: 'enter', label: zoom ? 'back' : 'full size' },
    ...(tools ? [{ key: 't', label: 'tools' }] : []),
    ...(canStop ? [{ key: 's', label: 'stop' }] : []),
    ...acts,
    { key: 'pgup/dn', label: 'page' },
    { key: '[ ]', label: 'side' },
    { key: 'x', label: selectedHidden ? 'unhide' : 'hide' },
    ...(hiddenCount > 0 ? [{ key: 'X', label: `${hiddenCount} hidden` }] : []),
    ...(setup ? [{ key: 'tab', label: 'setup', right: true }] : []),
    { key: '?', label: 'icons', right: true },
    { key: 'q', label: 'close', right: true },
  ];
}

/** The keys in the bar of the first screen, before anything has run in the folder. */
export function firstHints(setup: boolean): { key: string; label: string; right?: boolean }[] {
  return [
    ...(setup ? [{ key: 'tab', label: 'setup', right: true }] : []),
    { key: '?', label: 'help', right: true },
    { key: 'q', label: 'close', right: true },
  ];
}

/** The keys in the bar while the help is open. */
export function helpHints(setup: boolean): { key: string; label: string; right?: boolean }[] {
  return [
    { key: '↑↓', label: 'scroll' },
    { key: 'pgup/dn', label: 'page' },
    ...(setup ? [{ key: 'tab', label: 'setup', right: true }] : []),
    { key: '?', label: 'close help', right: true },
  ];
}

export const HELP_LINES: [string, string][] = [
  ['↑ ↓', 'pick a row; the right side shows the agent, step or run itself'],
  ['← →', 'fold or open a branch (← on a leaf goes to the row above)'],
  ['enter', "what it said and did, or a command step's output, full size; esc goes back"],
  ['t', 'open or close every `▸ N tool uses` of the agent; a click opens one'],
  ['s', 'stop the agent, or the flow run, and everything under it (not on a group row)'],
  ['m', 'put a finished change in your folder (merge); it asks first, and the undo command shows'],
  ['v', 'see what the job or the flow changed; esc goes back'],
  ['o', 'open a file of the job in its usual program; one that could run opens its folder instead'],
  ['r', 'try a job again that stopped short, with the same model; it asks first'],
  ['d', 'drop a job that stopped short or has not started; it asks first'],
  ['w', 'go to the next row that waits for you (or click `N wait for you`)'],
  ['pgup pgdn', 'page the tree by a screen (the full-size view after enter: scroll it)'],
  ['[ ]', 'scroll the right side (the wheel over it too)'],
  ['home end', 'the first and the last row (g and G do the same)'],
  ['more', 'the row `▸ show 10 more` opens the next older sessions (enter, → or a click)'],
  [
    'x',
    'hide the row and everything under it (a view choice; the work goes on); on a hidden row, show it',
  ],
  ['X', 'show or hide the hidden items (or click the N hidden button)'],
  [
    'click',
    'a row selects it; its arrow, or a group row, folds it; a key in the bottom line works too',
  ],
  ['drag', 'select text on one side; letting go copies it (ctrl+c copies again, esc lets go)'],
  ['2 clicks', 'copy one word: an id, a path'],
  ['tab', 'Setup: your agents and how each is set up (or click [ Setup ] at the top)'],
  ['f', 'Suggest flows from how you worked here before; it asks before it starts'],
  ['q', `close the UI; the work goes on (${COMMAND} ui opens it again)`],
];

/** The screen's geometry, shared by drawing and by clicks. */
export interface Geometry {
  cols: number;
  rows: number;
  stacked: boolean;
  /** The tree's area: first line (1-based) of its rows, how many rows fit, the width. */
  tree: { x: number; y: number; w: number; h: number; titleY: number };
  live: { x: number; y: number; w: number; h: number };
  zoom: boolean;
}

/** Below this width the tree stacks above the right side. */
export const NARROW = 100;

/** Splits the screen: a header line, the body (55% tree, 45% right side), a key line (P43). */
export function geometry(cols: number, rows: number, zoom: boolean): Geometry {
  const bodyY = 2;
  const bh = Math.max(3, rows - 2);
  const stacked = cols < NARROW;
  if (zoom) {
    const live = { x: 1, y: bodyY, w: cols, h: bh };
    const none = { x: 1, y: bodyY, w: 0, h: 0, titleY: bodyY };
    return { cols, rows, stacked, tree: none, live, zoom };
  }
  const leftW = stacked ? cols : Math.min(Math.max(50, Math.floor(cols * 0.55)), cols - 40);
  const leftH = stacked ? Math.max(8, Math.floor(bh * 0.5)) : bh;
  const tree = { x: 1, y: bodyY + 1, w: leftW, h: Math.max(1, leftH - 1), titleY: bodyY };
  const live = stacked
    ? { x: 1, y: bodyY + leftH, w: cols, h: bh - leftH }
    : { x: leftW + 2, y: bodyY, w: cols - leftW - 1, h: bh };
  return { cols, rows, stacked, tree, live, zoom };
}
