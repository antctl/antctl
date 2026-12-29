// Selecting text with the mouse (P64; DESIGN A10; FR-17.56), for the Work and the Setup screen. The
// UI takes the mouse from the terminal, so it selects by itself: a drag marks text on the side it
// started on, letting go copies it. What is copied is the text as it was written: a line that was
// only wrapped is joined again, and padding, indents and borders stay out. While something is
// selected, its side keeps the lines it had, so nothing moves under the mouse.
import { textWidth } from './lines.js';
import type { Line, Seg } from './model.js';
import { isWheel, type MouseEvent } from './mouse.js';

/** A line as drawn: coloured pieces, or a row of a terminal with its colours in it. */
export type DrawnText = Line | string;

/** One cell of a side's text: its line, and the characters it covers, from `from` up to `to`. */
export interface Cell {
  row: number;
  from: number;
  to: number;
}

/** A part of the screen text can be selected in, as it was last drawn. */
export interface Side<V> {
  id: string;
  /** Its cells on the screen, counted from 1. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** All its lines, and the first one shown. */
  lines: readonly DrawnText[];
  from: number;
  /** What the screen draws it from: kept while something in it is selected. */
  view: V;
  /** The characters under a column, where the line drawn is more than this side's own. */
  columnAt?: (x: number, y: number) => { from: number; to: number };
  /** Its lines are rows of columns: the padding between them isn't copied. */
  columns?: boolean;
  /** Moves its lines by `by`; none when all of it shows. */
  scroll?: (by: number) => void;
}

/** What is selected: from one cell to the other, both in it, in the lines the side had then. */
export interface Mark<V> {
  side: string;
  view: V;
  lines: readonly DrawnText[];
  columns?: boolean | undefined;
  start: Cell;
  end: Cell;
}

const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;:]*m`, 'g');

/** A line's characters, without colours. */
export const plainText = (line: DrawnText): string =>
  typeof line === 'string' ? line.replace(COLOURS, '') : line.map((seg) => seg.t).join('');

const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The characters drawn at column `x` (from 0) of `text`, columns counted as the terminal draws them,
 * so a wide letter or an emoji shifts nothing. Before the text it is its start, after it its end.
 */
export function charsAt(text: string, x: number): { from: number; to: number } {
  if (x < 0) return { from: 0, to: 0 };
  let column = 0;
  let from = 0;
  for (const { segment } of letters.segment(text)) {
    const to = from + [...segment].length;
    column += textWidth(segment);
    if (x < column) return { from, to };
    from = to;
  }
  return { from, to: from };
}

/**
 * `charsAt` for a part of `text` that starts at column `start`, counted from the part's own first
 * character: what stands before it may take more columns than it has characters.
 */
export function charsInPart(text: string, x: number, start: number): { from: number; to: number } {
  // Where the column before it ends, so an invisible character at its start belongs to the part.
  const before = start > 0 ? charsAt(text, start - 1).to : 0;
  const { from, to } = charsAt(text, x);
  return { from: from - before, to: to - before };
}

/** The piece a line's text starts with, when the line only goes on from the one before. */
const goesOn = (line: DrawnText | undefined): string | undefined =>
  typeof line === 'object' ? line.find((seg) => seg.deco !== true)?.join : undefined;

/** Where a line's own text is: after its indent or mark, and without the padding at its end. */
function textOf(line: DrawnText): { chars: string[]; own: boolean[]; end: number } {
  const chars: string[] = [];
  const own: boolean[] = [];
  for (const seg of typeof line === 'string' ? [{ t: plainText(line) } as Seg] : line) {
    for (const c of seg.t) {
      chars.push(c);
      own.push(seg.deco !== true);
    }
  }
  let end = chars.length;
  while (end > 0 && (/\s/.test(chars[end - 1]!) || !own[end - 1])) end--;
  return { chars, own, end };
}

const before = (a: Cell, b: Cell): boolean => a.row < b.row || (a.row === b.row && a.from < b.from);

/** The part of line `row` that is selected, from character `from` up to `to`. */
function partOf(
  mark: Pick<Mark<unknown>, 'start' | 'end'>,
  row: number,
): { from: number; to: number } | undefined {
  const [first, last] = before(mark.end, mark.start)
    ? [mark.end, mark.start]
    : [mark.start, mark.end];
  if (row < first.row || row > last.row) return undefined;
  return {
    from: row === first.row ? first.from : 0,
    to: row === last.row ? last.to : Infinity,
  };
}

/** The selected text as it was written; empty when only blank space is selected. */
export function selectedText(mark: Mark<unknown>): string {
  const out: string[] = [];
  mark.lines.forEach((line, row) => {
    const part = partOf(mark, row);
    if (!part) return;
    const { chars, own, end } = textOf(line);
    const text = chars.filter((_, i) => own[i] && i >= part.from && i < Math.min(part.to, end));
    const join = goesOn(line);
    if (join !== undefined && out.length > 0) {
      if (text.length > 0) out.push(out.pop()! + join + text.join(''));
    } else out.push(text.join(''));
  });
  while (out.length > 0 && out[0]!.trim() === '') out.shift();
  while (out.length > 0 && out.at(-1)!.trim() === '') out.pop();
  const text = out.join('\n');
  return mark.columns === true ? text.replace(/(?<=\S) {3,}/g, '  ') : text;
}

const REVERSE = '\u001b[7m';
const FORWARD = '\u001b[27m';

/** The other way round, also inside colours of its own, which may end it. */
export const reversed = (text: string): string =>
  `${REVERSE}${text.replace(COLOURS, (code) => code + REVERSE)}${FORWARD}`;

/** Line `row` with what is selected of it marked. */
export function markedLine(line: DrawnText, row: number, mark: Mark<unknown>): DrawnText {
  const part = partOf(mark, row);
  if (!part) return line;
  const { own, end } = textOf(line);
  const to = Math.min(part.to, end);
  if (to <= part.from) return line;
  if (typeof line === 'string') {
    // Cut between characters; the colours before and in it stay where they are.
    let at = 0;
    const cut = [0, 0, 0].map(() => '');
    for (const piece of line.split(new RegExp(`(${COLOURS.source})`))) {
      if (piece.startsWith('\u001b')) cut[at < part.from ? 0 : at < to ? 1 : 2] += piece;
      else for (const c of piece) cut[at < part.from ? 0 : at < to ? 1 : 2] += (at++, c);
    }
    return `${cut[0]}${reversed(cut[1]!)}${cut[2]}`;
  }
  let at = 0;
  return line.flatMap((seg): Line => {
    const pieces: Line = [];
    for (const c of seg.t) {
      const marked = own[at]! && at >= part.from && at < to;
      const last = pieces.at(-1);
      if (last && (last.marked === true) === marked) last.t += c;
      else pieces.push({ ...seg, t: c, ...(marked ? { marked: true } : {}) });
      at++;
    }
    return pieces;
  });
}

/** What may stand around a word without being part of it. */
const OPENING = /["'`([{<“‘«]/;
const CLOSING = /["'`)\]}>”’»,.;:!?…]/;

/** The word at a cell (an id, a path), whole also when it was cut to wrap it; none on blank space. */
export function wordAt(
  lines: readonly DrawnText[],
  at: Cell,
): { start: Cell; end: Cell } | undefined {
  const known = new Map<number, ReturnType<typeof textOf>>();
  const text = (row: number): ReturnType<typeof textOf> => {
    const found = known.get(row) ?? textOf(lines[row] ?? '');
    known.set(row, found);
    return found;
  };
  type At = [row: number, i: number];
  const char = ([row, i]: At): string | undefined => {
    const { chars, own, end } = text(row);
    return i >= 0 && i < end && own[i] && /\S/.test(chars[i]!) ? chars[i] : undefined;
  };
  const back = ([row, i]: At): At =>
    char([row, i - 1]) === undefined &&
    text(row).own.indexOf(true) === i &&
    goesOn(lines[row]) === ''
      ? [row - 1, text(row - 1).end - 1]
      : [row, i - 1];
  const on = ([row, i]: At): At =>
    i + 1 >= text(row).end && goesOn(lines[row + 1]) === ''
      ? [row + 1, text(row + 1).own.indexOf(true)]
      : [row, i + 1];
  let start: At = [at.row, at.from];
  let end: At = [at.row, at.from];
  if (char(start) === undefined) return undefined;
  while (char(back(start)) !== undefined) start = back(start);
  while (char(on(end)) !== undefined) end = on(end);
  const same = (): boolean => start[0] === end[0] && start[1] === end[1];
  while (!same() && OPENING.test(char(start)!)) start = on(start);
  while (!same() && CLOSING.test(char(end)!)) end = back(end);
  // A mark alone (an arrow, a dot) is no word: a click there is a click.
  let any = false;
  for (let one = start; ; one = on(one)) {
    any ||= /[\p{L}\p{N}]/u.test(char(one)!);
    if (any || (one[0] === end[0] && one[1] === end[1])) break;
  }
  if (!any) return undefined;
  const cell = ([row, i]: At): Cell => ({ row, from: i, to: i + 1 });
  return { start: cell(start), end: cell(end) };
}

/** Two clicks on one cell within this are a double click. */
const DOUBLE_MS = 400;
/** How often the lines move while the mouse is held above or below its side. */
const SCROLL_MS = 60;
/** The most lines moved at a time, after holding it there for a few seconds. */
const MOST_LINES = 8;

/** What a screen gives the selection. */
export interface SelectScreen<V> {
  /** The sides as last drawn. */
  sides(): readonly Side<V>[];
  /** What a click at a cell does, looked up when the button goes down; none for nothing. */
  click(x: number, y: number): (() => void) | undefined;
  copy(text: string): void;
  /** Something was selected, moved or let go: draw again. */
  changed(): void;
}

/** The mouse's left button on one screen: a click does what it did, a drag selects. */
export class Selection<V> {
  mark: Mark<V> | undefined;
  private down:
    | {
        x: number;
        y: number;
        side: Side<V> | undefined;
        start: Cell | undefined;
        click: (() => void) | undefined;
        word: boolean;
      }
    | undefined;
  private last: { x: number; y: number; at: number } | undefined;
  private pointer = { x: 0, y: 0 };
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly screen: SelectScreen<V>) {}

  /** Lets go of what is selected; whether anything was. */
  clear(): boolean {
    this.stop();
    this.down = undefined;
    if (!this.mark) return false;
    this.mark = undefined;
    this.screen.changed();
    return true;
  }

  /** Copies what is selected; whether anything is. */
  copy(): boolean {
    if (!this.mark) return false;
    const text = selectedText(this.mark);
    if (text !== '') this.screen.copy(text);
    return true;
  }

  /** Stops the scrolling; call it when the screen goes. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Takes a press, a move or a release of the left button. */
  handle(event: MouseEvent): void {
    const { x, y, action, button } = event;
    if (isWheel(button)) return;
    if (action === 'press') {
      if (button === 'left') this.press(x, y);
      return;
    }
    if (!this.down) return;
    if (action === 'move') {
      // No button held: the release was outside the window.
      if (button === 'none') this.release(false);
      else this.move(x, y);
      return;
    }
    // Some terminals report no moves: where the button went up tells it too.
    this.move(x, y);
    this.release(x === this.down.x && y === this.down.y);
  }

  private press(x: number, y: number): void {
    const now = Date.now();
    const twice =
      this.last !== undefined &&
      this.last.x === x &&
      this.last.y === y &&
      now - this.last.at <= DOUBLE_MS;
    this.last = twice ? undefined : { x, y, at: now };
    // Looked up in what is on the screen now, before a selection there is let go.
    // The blank column beside a side's text counts too: that is where a drag from its edge starts.
    const beside = (by: number) => (s: Side<V>) =>
      x >= s.x - by && x < s.x + s.w + by && y >= s.y && y < s.y + s.h;
    const sides = this.screen.sides();
    const side = sides.find(beside(0)) ?? sides.find(beside(1));
    const click = this.screen.click(x, y);
    const start = side && cellAt(side, side.from, x, y);
    const word = twice && side && start ? wordAt(side.lines, start) : undefined;
    this.clear();
    this.down = { x, y, side, start, click, word: word !== undefined };
    if (word && side) this.set(side, word.start, word.end);
  }

  private move(x: number, y: number): void {
    const { down } = this;
    if (!down?.side || !down.start || down.word) return;
    if (!this.mark && x === down.x && y === down.y) return;
    this.pointer = { x, y };
    this.follow();
    const { side } = down;
    const outside = y < side.y ? -1 : y >= side.y + side.h ? 1 : 0;
    if (outside === 0 || !side.scroll) return this.stop();
    let ticks = 0;
    this.timer ??= setInterval(() => {
      const shown = this.shown(side);
      // Faster the longer it is held, so a long chat doesn't take minutes.
      const lines = Math.min(MOST_LINES, 1 + Math.floor(ticks++ / 10));
      shown.scroll?.(this.pointer.y < side.y ? -lines : lines);
      // What it scrolled to is drawn first; then the selection goes on to its edge.
      setTimeout(() => this.timer && this.follow(), SCROLL_MS / 2);
    }, SCROLL_MS);
  }

  /** The side as it is drawn now, scrolled further maybe. */
  private shown(side: Side<V>): Side<V> {
    return this.screen.sides().find((one) => one.id === side.id) ?? side;
  }

  /** Takes the selection to where the mouse is. */
  private follow(): void {
    const { down } = this;
    if (!down?.side || !down.start) return;
    const { x, y } = this.pointer;
    const from = this.mark ? this.shown(down.side).from : down.side.from;
    this.set(down.side, down.start, cellAt(down.side, from, x, y));
  }

  private set(side: Side<V>, start: Cell, end: Cell): void {
    const { id, view, lines, columns } = side;
    this.mark = { side: id, view, lines, columns, start, end };
    this.screen.changed();
  }

  /** The button is up; `same` when it is where it went down, which is a click. */
  private release(same: boolean): void {
    const { down } = this;
    this.stop();
    this.down = undefined;
    if (same && down?.word !== true) {
      this.clear();
      down?.click?.();
    } else if (!this.mark) return;
    else if (selectedText(this.mark) === '') this.clear();
    else {
      this.last = undefined;
      this.copy();
    }
  }
}

/** The cell of a side's text under the mouse; beside, above or below it, the nearest end. */
function cellAt<V>(side: Side<V>, from: number, x: number, y: number): Cell {
  const rows = side.lines.length;
  if (rows === 0) return { row: 0, from: 0, to: 0 };
  if (y < side.y) return { row: Math.min(from, rows - 1), from: 0, to: 0 };
  const lastShown = Math.min(rows, from + side.h) - 1;
  const row = from + (y - side.y);
  const text = plainText(side.lines[Math.min(row, lastShown)]!);
  const length = [...text].length;
  if (row > lastShown) return { row: lastShown, from: length, to: length };
  const chars = side.columnAt?.(x, y) ?? charsAt(text, x - side.x);
  const within = (n: number): number => Math.max(0, Math.min(length, n));
  return { row, from: within(chars.from), to: within(chars.to) };
}
