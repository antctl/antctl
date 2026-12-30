// The tree's lines (P42 point 1, after P41 points 2 and 3): every row of work (a run, a step, a task,
// a root) takes two lines, so all read alike. The first starts with the state as an icon (P45), then what
// it is, who, the model, the answer and the tokens; the second, dim under it, says when it started
// and ended and what started it. Group rows take one. A row's lines are one row to selection and to
// the mouse, so the layout hands out each row's height with its lines. The first line is drawn in
// full colour (names, who, model, answer by meaning); only the second is dim.
import { shortId } from '../cli/ids.js';
import type { TreeData } from '../tree/build.js';
import { fit, fitLine, lineWidth, padLeft, ruleLine, textWidth } from './lines.js';
import {
  groupLabel,
  allRows,
  below,
  decideText,
  idsUnder,
  lookOf,
  toDecideIn,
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
  type Seg,
  type Tone,
} from './model.js';

export interface TreeLayout {
  /** How many lines each row takes: two for work, one for a group. */
  heights: number[];
  /** Each row's lines, not yet marked as selected. */
  lines: Line[][];
}

const TOK_W = 6;
/** The answer column's widest; one row's longer answer takes the room beside it. */
const ANSWER_MAX = 26;
/** The room the words of a row keep while the other columns give way. */
const MAIN_LEAST = 30;
/** Where the columns start at least, in a window with the room, though every name is short. */
const MAIN_USUAL = 44;

interface Cols {
  whoW: number;
  modelW: number;
  answerW: number;
  /** The width of the words' column: from the tree's edge up to the who column. */
  mainW: number;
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

/** The words of a row of work before the columns: its arrow and state, and what it is. */
interface Words {
  main: Line;
  /** The agent's id stands in them: it moves to the second line where the row has no room. */
  withId?: Line;
}

const indentOf = (row: Row): Line => [
  { t: '  '.repeat(row.depth) },
  { t: `${arrowOf(row)} `, tone: 'accent' },
];

/** What a row of work is: a step's number and name; a task's agent, id and title; a run's flow and input. */
function wordsOf(data: TreeData, row: Row): Words {
  const look = lookOf(data, row);
  const node = row.node!;
  // The state icon sits after a step's number, or first after the fold arrow (P45).
  const icon: Line =
    look.icon === ''
      ? []
      : [{ t: `${look.icon} `, tone: look.iconTone, bold: look.tone === 'wait' }];
  const indent = indentOf(row);
  if (node.kind === 'flow-step') {
    const seq = node.flow?.seq;
    return {
      main: [
        ...indent,
        ...(seq === undefined || seq === null
          ? [...icon, { t: rowName(node), tone: 'text' as const }]
          : [
              { t: `${seq} `, tone: 'text' as const },
              ...icon,
              { t: rowName(node).slice(String(seq).length).trimStart(), tone: 'text' as const },
            ]),
      ],
    };
  }
  if (node.kind === 'flow-run') {
    return {
      main: [
        ...indent,
        ...icon,
        // The flow's name only outside a flow group, which says it already.
        ...(row.up?.startsWith('fgroup:') === true && node.title !== ''
          ? []
          : [{ t: `${node.flow?.name ?? 'flow'}  `, tone: 'accent' as const, bold: true }]),
        // A run's number among its flow's runs, so runs with the same input read apart.
        ...(node.flow?.n != null
          ? [{ t: `#${node.flow.n}  `, tone: 'muted' as const, bold: true }]
          : []),
        { t: node.title, tone: 'text', bold: true },
      ],
    };
  }
  const title = node.title.replace(/^goal:\s*/i, '');
  const made = (id: boolean): Line => [
    ...indent,
    ...icon,
    { t: rowName(node), tone: 'text', bold: true },
    ...(id ? [{ t: ` ${shortId(node.id)}`, tone: 'dim' as const }] : []),
    ...(title === '' ? [] : [{ t: `  ${title}`, tone: 'muted' as const }]),
  ];
  return { main: made(false), withId: made(true) };
}

/** A row's columns after its words, only those it has something in. */
function cellsOf(data: TreeData, row: Row): { at: 'who' | 'model' | 'answer'; seg: Seg }[] {
  const node = row.node!;
  const look = lookOf(data, row);
  const who = rowWho(node);
  return [
    { at: 'who' as const, seg: { t: who, tone: whoTone(who) } },
    { at: 'model' as const, seg: { t: rowModel(node), tone: 'model' as const } },
    { at: 'answer' as const, seg: { t: look.text, tone: answerToneOf(look.text, look.tone) } },
  ].filter((one) => one.seg.t !== '');
}

/** The columns a column takes with the space after it; none when no row has it. */
const taken = (w: number): number => (w > 0 ? w + 1 : 0);

/**
 * Every row's natural widths decide the columns. Who and model stand under each other on the rows
 * that have them; the words of a row run up to the first column it really has something in, so the
 * columns go only as far to the right as some row's words need them to.
 */
function columnsOf(data: TreeData, width: number): Cols {
  const every = allRows(data).filter((r) => r.node !== undefined);
  const made = every.map((r) => ({ words: wordsOf(data, r), cells: cellsOf(data, r) }));
  const widest = (at: string): number =>
    Math.max(
      0,
      ...made.flatMap((r) => r.cells.filter((c) => c.at === at).map((c) => textWidth(c.seg.t))),
    );
  let whoW = widest('who');
  let modelW = widest('model');
  let answerW = Math.min(ANSWER_MAX, widest('answer'));
  /** What the other columns leave; below zero while they are wider than the pane. */
  const left = (): number => width - taken(whoW) - taken(modelW) - taken(answerW) - TOK_W - 2;
  const room = (): number => Math.max(8, left());
  /** What the words of the widest row need before the first column: less where a row lacks one. */
  const needed = (): number =>
    Math.max(
      0,
      ...made.map(({ words, cells }) => {
        const first = cells[0]?.at;
        const free =
          first === 'who'
            ? 0
            : first === 'model'
              ? taken(whoW)
              : taken(whoW) + taken(modelW) + (first === 'answer' ? 0 : taken(answerW));
        return lineWidth(words.withId ?? words.main) - free;
      }),
    );
  // Too wide: the columns give way down to a least width, in this order, so the words keep room.
  const steps: [() => number, (n: number) => void, number][] = [
    [() => answerW, (n) => (answerW = n), 14],
    [() => modelW, (n) => (modelW = n), 10],
    [() => whoW, (n) => (whoW = n), 8],
    [() => answerW, (n) => (answerW = n), 10],
    [() => modelW, (n) => (modelW = n), 8],
    [() => whoW, (n) => (whoW = n), 5],
  ];
  for (const [get, set, least] of steps) {
    const over = Math.min(MAIN_LEAST, Math.max(8, needed())) - left();
    if (over <= 0) break;
    if (get() > least) set(Math.max(least, get() - over));
  }
  const mainW = Math.min(room(), Math.max(MAIN_USUAL, needed()));
  return { whoW, modelW, answerW, mainW };
}

/**
 * The first line of a row of work: its words, then what it has of who, model, answer and tokens,
 * each in its column. A column the row has nothing in is room for what is before it; a text that
 * still doesn't fit starts earlier, where the row has room left.
 */
function firstLine(
  data: TreeData,
  row: Row,
  c: Cols,
  width: number,
): { line: Line; noId: boolean } {
  const words = wordsOf(data, row);
  const node = row.node!;
  const tokens = tokenText(node.tokens);
  const starts = {
    who: c.mainW + 1,
    model: c.mainW + 1 + taken(c.whoW),
    answer: c.mainW + 1 + taken(c.whoW) + taken(c.modelW),
  };
  const cells = cellsOf(data, row).map((one) => ({ ...one, from: starts[one.at] }));
  const tokensFrom = width - TOK_W - 1;
  // Where the next thing after the cell `i` starts, less the space before it.
  const endOf = (i: number): number =>
    i + 1 < cells.length ? cells[i + 1]!.from - 1 : tokens === '' ? width : tokensFrom - 1;
  const wordsEnd = (line: Line): number => lineWidth(line);
  // From the right: a text too long for its column takes the room left before it.
  for (let i = cells.length - 1; i >= 0; i--) {
    const cell = cells[i]!;
    const short = textWidth(cell.seg.t) - (endOf(i) - cell.from);
    if (short <= 0) continue;
    const before =
      i === 0 ? wordsEnd(words.main) + 2 : cells[i - 1]!.from + textWidth(cells[i - 1]!.seg.t) + 1;
    cell.from = Math.max(Math.min(cell.from, before), cell.from - short);
  }
  // Words still cut while room is left after the last column (no tokens, a short answer): the
  // columns move right into it, on this row alone.
  const last = cells.at(-1);
  if (last) {
    const short = lineWidth(words.withId ?? words.main) - (cells[0]!.from - 1);
    const free = endOf(cells.length - 1) - (last.from + textWidth(last.seg.t));
    const by = Math.max(0, Math.min(short, free));
    for (const cell of cells) cell.from += by;
  }
  const end = cells[0] ? cells[0].from - 1 : tokens === '' ? width : tokensFrom - 1;
  const noId = words.withId !== undefined && lineWidth(words.withId) > end;
  const line: Line = fitLine(noId ? words.main : (words.withId ?? words.main), end);
  let at = end;
  const gapTo = (col: number): void => {
    if (col > at) line.push({ t: ' '.repeat(col - at) });
    at = Math.max(at, col);
  };
  cells.forEach((cell, i) => {
    gapTo(cell.from);
    const text = fit(cell.seg.t, Math.max(0, endOf(i) - at));
    line.push({ ...cell.seg, t: text });
    at += textWidth(text);
  });
  if (tokens !== '') {
    gapTo(tokensFrom);
    line.push({ t: padLeft(tokens, TOK_W), tone: 'text' });
  }
  return { line: fitLine(line, width), noId };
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
  // The row is gone, e.g. just hidden: the window stays where it is.
  if (at < 0) return t;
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
    const { waits, decide } = row.owed ?? { waits: 0, decide: 0 };
    const owed = [
      ...(waits > 0 ? [waitsText(waits)] : []),
      ...(decide > 0 ? [decideText(decide)] : []),
    ].map((one) => `, ${one}`);
    const label = `${row.closed ? '▸ show' : '▾ hide'} ${row.below} hidden${owed.join('')}`;
    return [ruleLine([{ t: label, tone: 'accent', bold: true }], width, { center: true })];
  }
  if (row.note !== undefined) return [fitLine([{ t: `   ${row.note}`, tone: 'dim' }], width)];
  const indent = indentOf(row);
  // A root and a group have no state icon: their line runs from the left edge to the tokens.
  const span = (body: Line, tokens: number): Line => {
    const count = tokenText(tokens);
    if (count === '') return fitLine([...indent, ...body], width);
    return fitLine(
      [
        ...fitLine([...indent, ...body], width - TOK_W - 2),
        { t: ` ${padLeft(count, TOK_W)} `, tone: 'text' },
      ],
      width,
    );
  };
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
    // `2 wait for you` in its colour (a click goes there), `1 to decide` in a quiet one.
    const at = waits > 0 ? text.indexOf(waitText) : -1;
    const decide = toDecideIn(data, idsUnder(data, row.id));
    const marks = [
      ...(at < 0 ? [] : [{ at, text: waitText, tone: 'wait' as const }]),
      ...(decide > 0 && text.includes(decideText(decide))
        ? [
            {
              at: text.indexOf(decideText(decide)),
              text: decideText(decide),
              tone: 'muted' as const,
            },
          ]
        : []),
    ];
    const second: Line = [];
    let from = 0;
    for (const mark of marks) {
      second.push({ t: text.slice(from, mark.at), tone: 'dim' });
      second.push({ t: mark.text, tone: mark.tone });
      from = mark.at + mark.text.length;
    }
    second.push({ t: text.slice(from), tone: 'dim' });
    return [
      span(
        [
          { t: closed ? '◇ ' : '◆ ', tone, bold: main },
          { t: rootName(data, row.root), tone, bold: true },
          ...(row.root.about === undefined
            ? []
            : [{ t: `  ${row.root.about}`, tone: 'muted' as const }]),
        ],
        rootTokens(data, row.id),
      ),
      fitLine([{ t: ' '.repeat(row.depth * 2 + 4) }, ...second], width),
    ];
  }
  if (row.group !== undefined) {
    const g = row.group;
    const decide =
      g.state === 'done'
        ? toDecideIn(data, new Set(g.items.flatMap((id) => [id, ...idsUnder(data, id)])))
        : 0;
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
          { t: `${groupLabel(g)} (${g.count})`, tone: look.tone, bold: true },
          ...(decide > 0 ? [{ t: `  ${decideText(decide)}`, tone: 'muted' as const }] : []),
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
  const first = firstLine(data, row, c, width);
  const said = [secondLine(data, row), ...(first.noId ? [shortId(row.node!.id)] : [])].join(' · ');
  // Where the change is stands out from the rest of the line.
  const standing = row.node!.standing ?? '';
  const second: Line = [
    { t: ' '.repeat(row.depth * 2 + 4) },
    ...(standing === '' ? [] : [{ t: standing, tone: 'text' as const }]),
    { t: said.slice(standing.length), tone: 'dim' },
  ];
  return [first.line, fitLine(second, width)];
}
