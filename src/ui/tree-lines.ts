// The tree's lines (P42 point 1, after P41 points 2 and 3): every row of work (a run, a step, a task,
// a root) takes two lines, so all read alike. The first starts with the state as an icon (P45), then what
// it is, who, the model, the answer and the tokens; the second, dim under it, says when it started
// and ended and what started it. Group rows take one. A row's lines are one row to selection and to
// the mouse, so the layout hands out each row's height with its lines. The first line is drawn in
// full colour (names, who, model, answer by meaning); only the second is dim.
import { shortId } from '../cli/ids.js';
import type { TreeData } from '../tree/build.js';
import { fit, fitLine, pad, padLeft, ruleLine, textWidth } from './lines.js';
import {
  GROUP_LABEL,
  allRows,
  below,
  lookOf,
  nodeOf,
  ownTokens,
  rootName,
  rootBadges,
  rootTokens,
  rowModel,
  rowName,
  rowWho,
  secondLine,
  tokenText,
  waitsText,
  type Line,
  type Row,
  type Tone,
} from './model.js';

export interface TreeLayout {
  /** How many lines each row takes: two for work, one for a group. */
  heights: number[];
  /** Each row's lines, not yet marked as selected. */
  lines: Line[][];
}

const TOK_W = 6;
const WHO_MAX = 14;
const MODEL_MAX = 16;
const ANSWER_MAX = 26;
/** The name column keeps at least this room while the others give way, and takes at most the other. */
const MAIN_LEAST = 30;
const MAIN_MOST = 44;

interface Cols {
  whoW: number;
  modelW: number;
  answerW: number;
  /** The width of the name column: from the row's indent up to the who column. */
  mainW: number;
  /** What the other columns leave over, between the answer and the tokens. */
  spare: number;
}

/** An answer's tone by what it means: a pass is green, a failure red, the rest plain (P42). */
function answerToneOf(text: string, state: Tone): Tone {
  if (state === 'wait' || state === 'bad') return state;
  const word = text.replace(/^→\s*/, '').toLowerCase();
  if (/^(pass|approve|approved|done|done, checked)$/.test(word)) return 'ok';
  if (/^(error|fail|failed|blocked|stop|stopped|reject|rejected)$/.test(word)) return 'bad';
  return 'text';
}

/** Who does a step, in a colour of its own: `you`, a command, a person or a process (P42). */
const whoTone = (who: string): Tone =>
  who === 'you' ? 'you' : who === 'command' ? 'cmd' : 'accent';

/** The column a row's fold arrow is at, from the tree's left edge: a click on it folds the row (P45: the tree starts at the edge). */
export const arrowCol = (row: Row): number => row.depth * 2;

/** Every row's natural widths decide the columns; what doesn't fit is cut with `…`. */
function columnsOf(data: TreeData, width: number): Cols {
  const every = allRows(data).filter((r) => r.node !== undefined);
  const longest = (list: readonly number[], cap: number): number =>
    Math.min(cap, Math.max(0, ...list));
  let whoW = longest(
    every.map((r) => textWidth(rowWho(r.node!))),
    WHO_MAX,
  );
  let modelW = longest(
    every.map((r) => textWidth(rowModel(r.node!))),
    MODEL_MAX,
  );
  let answerW = longest(
    every.map((r) => textWidth(lookOf(data, r).text)),
    ANSWER_MAX,
  );
  const fixed = (): number =>
    1 +
    (whoW > 0 ? whoW + 1 : 0) +
    (modelW > 0 ? modelW + 1 : 0) +
    (answerW > 0 ? answerW + 1 : 0) +
    TOK_W +
    1;
  // Too wide: the columns give way down to a least width, in this order, so the name keeps room.
  const steps: [() => number, (n: number) => void, number][] = [
    [() => answerW, (n) => (answerW = n), 14],
    [() => modelW, (n) => (modelW = n), 10],
    [() => whoW, (n) => (whoW = n), 8],
    [() => answerW, (n) => (answerW = n), 10],
    [() => modelW, (n) => (modelW = n), 8],
    [() => whoW, (n) => (whoW = n), 5],
  ];
  for (const [get, set, least] of steps) {
    const over = MAIN_LEAST - (width - fixed());
    if (over <= 0) break;
    if (get() > least) set(Math.max(least, get() - over));
  }
  const room = Math.max(8, width - fixed());
  const mainW = Math.min(room, MAIN_MOST);
  return { whoW, modelW, answerW, mainW, spare: room - mainW };
}

/** The lines of every row at `width` (P42 point 1). */
export function layoutTree(data: TreeData, rows: readonly Row[], width: number): TreeLayout {
  const cols = columnsOf(data, width);
  const lines = rows.map((row) => {
    const made = rowLines(data, row, cols, width);
    return row.hidden
      ? made.map((line) => line.map((seg) => ({ ...seg, tone: 'dim' as const, bold: false })))
      : made;
  });
  return { heights: lines.map((one) => one.length), lines };
}

/** The tree: the lines of the rows that fit, the selected row marked, `height` lines from row `top`. */
export function treeLines(
  data: TreeData,
  rows: readonly Row[],
  sel: string,
  width: number,
  height: number,
  top: number,
  layout: TreeLayout = layoutTree(data, rows, width),
): Line[] {
  const out: Line[] = [];
  for (let i = top; i < rows.length && out.length < height; i++) {
    for (const line of layout.lines[i]!) {
      if (out.length >= height) break;
      out.push(rows[i]!.id === sel ? line.map((seg) => ({ ...seg, selected: true })) : line);
    }
  }
  return out;
}

/** The row under line `at` of the tree window that starts at row `top`, by the rows' heights. */
export function rowAtLine(heights: readonly number[], top: number, at: number): number | undefined {
  let line = 0;
  for (let i = top; i < heights.length; i++) {
    line += heights[i]!;
    if (at < line) return i;
  }
  return undefined;
}

/** The first row to draw so that row `at` shows whole in `height` lines. */
export function topFor(
  heights: readonly number[],
  top: number,
  at: number,
  height: number,
): number {
  let t = Math.max(0, Math.min(top, Math.max(0, heights.length - 1)));
  if (at < t) return at;
  const used = (): number => heights.slice(t, at + 1).reduce((a, b) => a + b, 0);
  while (t < at && used() > height) t++;
  return t;
}

/** The last row to scroll to: the window still fills `height` lines from it. */
export function lastTop(heights: readonly number[], height: number): number {
  let used = 0;
  let t = heights.length;
  while (t > 0 && used + heights[t - 1]! <= height) {
    used += heights[t - 1]!;
    t--;
  }
  return Math.max(0, t);
}

const arrowOf = (row: Row): string => (row.kids > 0 ? (row.folded ? '▸' : '▾') : ' ');

function rowLines(data: TreeData, row: Row, c: Cols, width: number): Line[] {
  const look = lookOf(data, row);
  if (row.section === 'hidden') {
    const label = `${row.closed ? '▸ show' : '▾ hide'} ${row.below} hidden`;
    return [ruleLine([{ t: label, tone: 'accent', bold: true }], width, { center: true })];
  }
  if (row.note !== undefined) return [fitLine([{ t: `   ${row.note}`, tone: 'dim' }], width)];
  const indent: Line = [{ t: '  '.repeat(row.depth) }, { t: `${arrowOf(row)} `, tone: 'accent' }];
  // A root and a group have no state icon: their line runs from the left edge to the tokens.
  const span = (body: Line, tokens: number): Line =>
    fitLine(
      [
        ...fitLine([...indent, ...body], width - TOK_W - 2),
        { t: ` ${padLeft(tokenText(tokens), TOK_W)} `, tone: 'text' },
      ],
      width,
    );
  if (row.pager !== undefined) {
    return [
      fitLine(
        [
          { t: '▸ ', tone: 'accent' },
          {
            t: `show ${row.pager.more} more (${row.pager.left} older)`,
            tone: 'accent',
            bold: true,
          },
        ],
        width,
      ),
    ];
  }
  if (row.root !== undefined) {
    // P45, P46 fix: every open session is green, the one the UI was opened from also bold; a closed
    // one (and the work of earlier sessions antctl didn't record) muted.
    const closed =
      (row.root.kind === 'session' && row.root.session?.alive === false) ||
      row.root.id === 'earlier';
    const main = row.root.current && row.root.session?.left == null;
    const tone: Tone =
      main || row.root.session?.alive === true ? 'this' : closed ? 'muted' : 'accent';
    const text = secondLine(data, row);
    const waits = rootBadges(data, row.id).waits;
    const waitText = waitsText(waits);
    const at = closed && waits > 0 ? text.indexOf(waitText) : -1;
    return [
      span(
        [
          { t: closed ? '◇ ' : '◆ ', tone, bold: main },
          { t: rootName(data, row.root), tone, bold: true },
        ],
        rootTokens(data, row.id),
      ),
      fitLine(
        [
          { t: ' '.repeat(row.depth * 2 + 4) },
          ...(at < 0
            ? [{ t: text, tone: 'dim' as const }]
            : [
                { t: text.slice(0, at), tone: 'dim' as const },
                { t: waitText, tone: 'wait' as const },
                { t: text.slice(at + waitText.length), tone: 'dim' as const },
              ]),
        ],
        width,
      ),
    ];
  }
  if (row.group !== undefined) {
    const g = row.group;
    const tokens = g.items.reduce((sum, id) => {
      const own = nodeOf(data, id);
      return (
        sum +
        below(data, id).reduce((s, n) => s + ownTokens(n), 0) +
        (own === undefined ? 0 : ownTokens(own))
      );
    }, 0);
    return [
      span(
        [
          { t: `${GROUP_LABEL[g.state]} (${g.count})`, tone: look.tone, bold: true },
          ...(g.hiddenN > 0 ? [{ t: `  +${g.hiddenN} hidden`, tone: 'dim' as const }] : []),
        ],
        tokens,
      ),
    ];
  }
  if (row.flowGroup !== undefined) {
    return [
      span(
        [
          { t: `flow ${row.flowGroup.name}`, tone: 'text', bold: true },
          { t: `  ×${row.flowGroup.count}`, tone: 'muted' },
        ],
        0,
      ),
    ];
  }
  const node = row.node!;
  // What it is: a step's number and name; a task's agent, id and title; a run's flow and input (the
  // flow's name only outside a flow group, which says it already).
  // The state icon sits after a step's number, or first after the fold arrow (P45).
  const icon: Line =
    look.icon === ''
      ? []
      : [{ t: `${look.icon} `, tone: look.iconTone, bold: look.tone === 'wait' }];
  const seq = node.flow?.seq;
  // An agent's row has nothing in the who column: its name part takes that room too.
  const agent = node.kind === 'task' || node.kind === 'kept';
  const nameW = agent && c.whoW > 0 ? c.mainW + 1 + c.whoW : c.mainW;
  const title = node.title.replace(/^goal:\s*/i, '');
  const id = shortId(node.id);
  const named = `${rowName(node)} ${id}${title === '' ? '' : `  ${title}`}`;
  const lead = [...indent, ...icon].reduce((n, seg) => n + textWidth(seg.t), 0);
  const noId = agent && lead + textWidth(named) > nameW;
  const main: Line =
    node.kind === 'flow-step'
      ? seq === undefined || seq === null
        ? [...icon, { t: rowName(node), tone: 'text' }]
        : [
            { t: `${seq} `, tone: 'text' },
            ...icon,
            { t: rowName(node).slice(String(seq).length).trimStart(), tone: 'text' },
          ]
      : node.kind === 'flow-run'
        ? [
            ...icon,
            ...(row.up?.startsWith('fgroup:') === true && node.title !== ''
              ? []
              : [{ t: `${node.flow?.name ?? 'flow'}  `, tone: 'accent' as const, bold: true }]),
            // A run's number among its flow's runs, so runs with the same input read apart.
            ...(node.flow?.n != null
              ? [{ t: `#${node.flow.n}  `, tone: 'muted' as const, bold: true }]
              : []),
            { t: node.title, tone: 'text', bold: true },
          ]
        : [
            ...icon,
            { t: rowName(node), tone: 'text', bold: true },
            ...(noId ? [] : [{ t: ` ${id}`, tone: 'dim' as const }]),
            ...(title === '' ? [] : [{ t: `  ${title}`, tone: 'muted' as const }]),
          ];
  const who = rowWho(node);
  const first: Line = [
    ...fitLine([...indent, ...main], nameW),
    { t: ' ' },
    ...(c.whoW > 0 && !agent
      ? [{ t: `${pad(fit(who, c.whoW), c.whoW)} `, tone: whoTone(who) }]
      : []),
    ...(c.modelW > 0
      ? [{ t: `${pad(fit(rowModel(node), c.modelW), c.modelW)} `, tone: 'model' as const }]
      : []),
    ...(c.answerW > 0
      ? [
          {
            t: `${pad(fit(look.text, c.answerW), c.answerW)} `,
            tone: answerToneOf(look.text, look.tone),
          },
        ]
      : []),
    { t: `${' '.repeat(c.spare)}${padLeft(tokenText(node.tokens), TOK_W)} `, tone: 'text' },
  ];
  const second: Line = [
    { t: ' '.repeat(row.depth * 2 + 4) },
    { t: [secondLine(data, row), ...(noId ? [id] : [])].join(' · '), tone: 'dim' },
  ];
  return [fitLine(first, width), fitLine(second, width)];
}
