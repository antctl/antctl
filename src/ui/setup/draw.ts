// Draws the Setup screen (P56): the list, the short messages, the help, and both sides in their frame.
// Pure functions from facts to lines of coloured pieces, each with the columns a click finds. What
// the right side shows of a picked item is in pages.ts.
import { fit, fitLine, lineWidth, pad, splitLetters, textWidth as len } from '../lines.js';
import { NARROW, waitsText, type Line } from '../model.js';
import { othersOf, spotsOf } from './move.js';
import { clean, drawn, hang, oneLine, paragraphs } from './text.js';
import {
  MODELS,
  SUGGEST,
  type ButtonId,
  type ClickArea,
  type DrawnLine,
  type OthersId,
  type SetupGeometry,
  type SetupList,
  type SetupRow,
  type SetupView,
} from './types.js';

/** Where the two sides are. */
export function setupGeometry(cols: number, rows: number): SetupGeometry {
  const h = Math.max(0, rows - 4);
  if (cols < NARROW) {
    const area = { x: 2, y: 2, w: Math.max(0, cols - 4), h };
    return { narrow: true, list: area, right: area };
  }
  // The list's inside, between its borders: 32 columns at 100, up to 40.
  const inside = Math.min(40, Math.floor(cols * 0.32));
  return {
    narrow: false,
    list: { x: 2, y: 2, w: inside - 2, h },
    right: { x: inside + 3, y: 2, w: cols - inside - 5, h },
  };
}

/** The part of a line from column `from` up to `to` marked as picked. */
export const picked = (line: Line, from: number, to: number): Line => {
  const out: Line = [];
  let at = 0;
  for (const seg of line) {
    const w = len(seg.t);
    if (at >= to || at + w <= from) {
      if (seg.t !== '') out.push(seg);
    } else if (at >= from && at + w <= to) {
      if (seg.t !== '') out.push({ ...seg, selected: true });
    } else {
      let col = at;
      let before = '';
      let inside = '';
      let after = '';
      for (const segment of splitLetters(seg.t)) {
        const gw = len(segment);
        if (col + gw <= from) before += segment;
        else if (col < to) inside += segment;
        else after += segment;
        col += gw;
      }
      if (before !== '') out.push({ ...seg, t: before });
      if (inside !== '') out.push({ ...seg, t: inside, selected: true });
      if (after !== '') out.push({ ...seg, t: after });
    }
    at += w;
  }
  return out;
};
const selected = (line: Line): Line => line.map((s) => ({ ...s, selected: true }));

/** Every line of the list, `width` wide; `sel` is the picked row's id. */
export function listLines(
  list: SetupList,
  sel: string,
  othersOpen: ReadonlySet<OthersId>,
  width: number,
): DrawnLine[] {
  const all = [...list.byItself, ...list.agents, ...list.flows, ...list.jobs, ...list.others];
  const noteW = Math.min(13, Math.max(6, ...all.map((r) => len(oneLine(r.note)))));
  const longest = Math.max(0, ...all.map((r) => len(oneLine(r.name))));
  // The mark, the name's column, the note and ` !`: a long note narrows the name first.
  const nameW = Math.max(8, Math.min(width - 4 - noteW, Math.max(18, longest + 1)));

  const pick = (line: Line, id: string): DrawnLine => {
    const full = fitLine(line, width);
    return drawn(sel === id ? selected(full) : full, width, { kind: 'row', id });
  };
  const mark = (id: string): Line[number] => ({
    t: sel === id ? '› ' : '  ',
    tone: 'accent',
    bold: true,
  });
  const row = (r: SetupRow, indent: number): DrawnLine => {
    const space = Math.max(2, nameW - indent);
    return pick(
      [
        mark(r.id),
        { t: ' '.repeat(indent) },
        { t: pad(fit(oneLine(r.name), space - 1), space), bold: sel === r.id },
        { t: fit(oneLine(r.note), Math.max(1, width - 4 - indent - space)), tone: 'muted' },
        ...(r.wrong ? [{ t: ' !', tone: 'bad' as const, bold: true }] : []),
      ],
      r.id,
    );
  };
  /** The same kind in other projects, behind one line at the end of its group. */
  const more = (id: OthersId): DrawnLine[] => {
    const rows = othersOf(list, id);
    if (rows.length === 0) return [];
    const open = othersOpen.has(id);
    const text = `${open ? '▾' : '▸'} ${rows.length} more in other projects`;
    return [
      pick([mark(id), { t: text, tone: 'muted' }], id),
      ...(open ? rows.map((r) => row(r, 2)) : []),
    ];
  };
  const group = (title: string, rows: readonly SetupRow[], others?: OthersId): DrawnLine[] => [
    drawn([{ t: `${title} (${rows.length})`, tone: 'accent', bold: true }], width),
    ...rows.map((r) => row(r, 0)),
    ...(others === undefined ? [] : more(others)),
    drawn([], width),
  ];

  return [
    ...(list.byItself.length > 0 ? group('Runs by itself', list.byItself) : []),
    ...group('Agents', list.agents, 'others:agent'),
    ...group('Flows', list.flows),
    ...group('Standing jobs', list.jobs, 'others:job'),
    pick([mark(MODELS), { t: 'Models and plans', bold: sel === MODELS }], MODELS),
    pick([mark(SUGGEST), { t: 'Suggest flows', bold: sel === SUGGEST }], SUGGEST),
  ];
}

/** What the right side says for a row `▸ N more in other projects`. */
export function othersLines(
  list: SetupList,
  id: OthersId,
  open: boolean,
  width: number,
): DrawnLine[] {
  const count = othersOf(list, id).length;
  const one = count === 1;
  const kind = id === 'others:agent' ? 'agent' : 'standing job';
  return paragraphs(
    [
      `${count} ${kind}${one ? ' works' : 's work'} only in other projects.`,
      `enter or a click ${open ? 'hides' : 'shows'} ${one ? 'it' : 'them'}.`,
    ],
    width,
  );
}

/** What the right side says when nothing is set up. */
export function emptyLines(width: number): DrawnLine[] {
  return paragraphs(
    [
      'Nothing is set up for this project yet, and that is fine:',
      'you can give jobs to a model without any setup.',
      '',
      'To make an agent, tell your session, for example:',
      '"create a reviewer that checks every change I make"',
    ],
    width,
  );
}

/** One plain message: reading, or what went wrong. */
export function messageLines(text: string, bad: boolean, width: number): DrawnLine[] {
  return paragraphs(clean(text).split('\n'), width, bad ? 'bad' : 'dim');
}

/** The help: what the screen is, then every key, the mouse and the marks. */
export function helpLines(width: number): DrawnLine[] {
  const heading = (text: string): DrawnLine[] => [
    drawn([], width),
    drawn([{ t: text, tone: 'accent', bold: true }], width),
  ];
  const entries = (rows: [string, string][]): DrawnLine[] =>
    rows.flatMap(([key, means]) =>
      hang([{ t: pad(key, 18), tone: 'accent', bold: true }], means, width).map((line) =>
        drawn(line, width),
      ),
    );
  return [
    ...paragraphs(
      [
        'Setup shows the agents, flows and standing jobs you have, what each may do, and who uses which model.',
        'You change them by telling your session. Suggest flows looks at how you worked here before.',
      ],
      width,
    ),
    ...heading('Keys'),
    ...entries([
      ['↑ ↓', 'pick a row, or move on the right side'],
      ['enter', 'open the picked row, ▸ line, step or name'],
      ['← →', 'go between the names and buttons of one line'],
      ['esc', 'go back: to where you were, to the list, to Work'],
      ['tab', 'back to Work'],
      ['pgup pgdn', 'move a page'],
      ['home end', 'go to the first or the last line'],
      ['?', 'show or hide this help'],
      ['q', 'close'],
    ]),
    ...heading('Mouse'),
    ...entries([
      ['click a row', 'pick it'],
      ['click a ▸ line', 'open or close it'],
      ['click a name', 'an underlined one: go to that agent, flow or standing job'],
      ['click a step', 'open that step of the flow'],
      ['wheel', 'scroll'],
      ['click a key', 'in the last line: the same as pressing it'],
      ['drag', 'select text on one side; letting go copies it, ctrl+c copies it again'],
      ['double click', 'copy one word: a name, an id, a path'],
      ['click what waits', 'go to what waits for you, on Work'],
    ]),
    ...heading('Marks'),
    ...entries([
      ['!', "something is wrong: it can't run"],
      ['‖', 'it is paused'],
      ['▸', 'there is more to open (▾ when it is open)'],
    ]),
  ];
}

/** Line 0: the button back, where you are, and at the right end what works and waits. */
function header(view: SetupView, narrow: boolean): DrawnLine {
  const toList = narrow && view.side === 'right';
  const button = toList ? '[ ← List ]' : '[ ← Work ]';
  const picked = oneLine(view.picked);
  const title = toList && picked !== '' ? picked : `Setup · ${oneLine(view.name)}`;

  const { working, waiting } = view.facts;
  const busy: Line = working > 0 ? [{ t: `● ${working} working`, tone: 'run' }] : [];
  const waits: Line = waiting > 0 ? [{ t: waitsText(waiting), tone: 'wait', bold: true }] : [];
  let right: Line =
    working > 0 && waiting > 0
      ? [...busy, { t: ' · ', tone: 'dim' }, ...waits]
      : working > 0 || waiting > 0
        ? [...busy, ...waits]
        : [{ t: 'nothing runs', tone: 'muted' }];

  // The space before the button, the button and the three after it.
  const start = len(button) + 4;
  const room = (): number =>
    view.cols - start - (right.length > 0 ? lineWidth(right) + 3 : 0); /* gap and edge */
  if (len(title) > room() && working > 0) right = waits;
  const shown = fit(title, room());
  const gap = Math.max(0, view.cols - start - len(shown) - lineWidth(right) - 1);

  const area = (from: number, width: number, id: ButtonId): ClickArea => ({
    from,
    to: from + width,
    target: { kind: 'button', id },
  });
  const areas = [area(1, len(button), toList ? 'list' : 'work')];
  if (waiting > 0) {
    const w = lineWidth(waits);
    areas.push(area(view.cols - 1 - w, w, 'waiting'));
  }
  return {
    line: fitLine(
      [
        { t: ' ' },
        { t: button, tone: 'accent', bold: true },
        { t: '   ' },
        { t: shown, bold: true },
        { t: ' '.repeat(gap) },
        ...right,
      ],
      view.cols,
    ),
    areas,
  };
}

/** The last line: only the keys that work now; each can be clicked. */
function keys(view: SetupView, narrow: boolean): DrawnLine {
  const move = view.side === 'list' ? 'pick' : narrow ? 'scroll' : 'line';
  const spots = view.cursor === undefined ? [] : spotsOf(view.right[view.cursor]);
  const hints: [string, string, ButtonId?][] = view.help
    ? [
        ['esc', 'back', 'back'],
        ['↑↓', 'scroll'],
      ]
    : [
        ['↑↓', move],
        ...(spots.length > 1 ? ([['←→', 'name']] as [string, string][]) : []),
        ['enter', 'open', 'enter'],
        ['esc', 'back', 'back'],
        ['?', 'help', 'help'],
        ['q', 'close', 'close'],
      ];
  const line: Line = [{ t: ' ' }];
  const areas: ClickArea[] = [];
  for (const [key, label, id] of hints) {
    const from = lineWidth(line);
    line.push({ t: key, tone: 'accent', bold: true }, { t: ` ${label}`, tone: 'muted' });
    // The mouse does what the keys do: help opens, and everything goes back, by a click too.
    if (id) areas.push({ from, to: lineWidth(line), target: { kind: 'button', id } });
    const pair = ({ '↑↓': ['up', 'down'], '←→': ['left', 'right'] } as const)[key];
    pair?.forEach((one, i) =>
      areas.push({
        from: from + i,
        to: from + i + 1,
        target: { kind: 'button', id: one },
      }),
    );
    line.push({ t: '   ' });
  }
  return { line: fitLine(line, view.cols), areas };
}

/** The cursor's line: all of it, or only the name or button the keys are on. */
const marked = (content: Line, line: DrawnLine, spot: number): Line => {
  const area = spotsOf(line)[spot];
  if (!area || area.target.kind === 'fold') return selected(content);
  return picked(content, area.from, area.to);
};

/** The whole screen: exactly `rows` lines of `cols` columns, their areas counted in the screen. */
export function drawSetup(view: SetupView): DrawnLine[] {
  const g = setupGeometry(view.cols, view.rows);
  const listSide = { area: g.list, lines: view.list, top: view.listTop, cursor: undefined };
  const rightSide = { area: g.right, lines: view.right, top: view.rightTop, cursor: view.cursor };
  const sides = !g.narrow
    ? [listSide, rightSide]
    : [view.side === 'list' && !view.help ? listSide : rightSide];

  const border = (left: string, joint: string, right: string): DrawnLine => ({
    line: fitLine(
      [{ t: left + sides.map((s) => '─'.repeat(s.area.w + 2)).join(joint) + right, tone: 'dim' }],
      view.cols,
    ),
    areas: [],
  });

  /** The bottom border, with what was said just now under the right side. */
  const bottom = (): DrawnLine => {
    const plain = border('└', '┴', '┘');
    if (view.said === undefined) return plain;
    const { x, w } = (g.narrow ? sides[0]! : rightSide).area;
    const said = fit(` ${view.said} `, w);
    const chars = [...plain.line.map((seg) => seg.t).join('')];
    return {
      line: [
        { t: chars.slice(0, x).join(''), tone: 'dim' },
        { t: said, tone: 'ok' },
        { t: chars.slice(x + len(said)).join(''), tone: 'dim' },
      ],
      areas: [],
    };
  };

  const body = Array.from({ length: g.list.h }, (_, y): DrawnLine => {
    const line: Line = [{ t: '│', tone: 'dim' }];
    const areas: ClickArea[] = [];
    for (const side of sides) {
      const { x, w, h } = side.area;
      const at = side.top + y;
      const one = side.lines[at];
      const content = fitLine(one?.line ?? [], w);
      for (const a of one?.areas ?? [])
        areas.push({ from: x + a.from, to: x + Math.min(a.to, w), target: a.target });
      const more =
        y === 0 && side.top > 0
          ? '▴'
          : y === h - 1 && side.top + h < side.lines.length
            ? '▾'
            : undefined;
      line.push(
        { t: ' ' },
        ...(side.cursor === at && one ? marked(content, one, view.spot) : content),
        { t: ' ' },
        more ? { t: more, tone: 'muted' } : { t: '│', tone: 'dim' },
      );
    }
    return { line: fitLine(line, view.cols), areas };
  });

  const all = [
    header(view, g.narrow),
    border('┌', '┬', '┐'),
    ...body,
    bottom(),
    keys(view, g.narrow),
  ];
  return Array.from(
    { length: view.rows },
    (_, i) => all[i] ?? { line: fitLine([], view.cols), areas: [] },
  );
}
