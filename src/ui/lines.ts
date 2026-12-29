// Small helpers the frame and the tree's layout share: text cut or padded to a width, and lines of
// coloured pieces cut or padded to a width (P38 point 6).
import stringWidth from 'string-width';
import type { Line, Seg, Tone } from './model.js';

/**
 * Text whose every sign is one letter in one column: Latin, Greek, Cyrillic, and the dashes, dots,
 * arrows and rules the UI draws with. Most lines are only that, so they are measured and cut without
 * looking at each letter. No sign that joins another or is wide may be in it.
 */
const ONE_COLUMN =
  /^[\x20-\x7e\u00a0-\u00ac\u00ae-\u02ff\u0370-\u0482\u048a-\u052f\u2010-\u2027\u2030-\u205e\u2190-\u21ff\u2500-\u25fc\u2713\u2717]*$/;
/** True when `text` is as many columns as it has characters. */
export const isOneColumn = (text: string): boolean => ONE_COLUMN.test(text);

const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** `text` in what a person sees as letters: a family emoji, or a letter with its accent, is one. */
export const splitLetters = (text: string): string[] =>
  isOneColumn(text) ? [...text] : [...letters.segment(text)].map((one) => one.segment);

// eslint-disable-next-line no-control-regex
const CONTROL = /^[\x00-\x1f\x7f]/;
/**
 * How wide each letter met so far is: working it out is slow, and a text has the same ones again and
 * again. Forgotten all at once when there are many.
 */
const widths = new Map<string, number>();
const WIDTHS_KEPT = 5_000;
function letterWidth(letter: string): number {
  const known = widths.get(letter);
  if (known !== undefined) return known;
  const width = CONTROL.test(letter) ? 1 : stringWidth(letter);
  if (widths.size >= WIDTHS_KEPT) widths.clear();
  widths.set(letter, width);
  return width;
}
/**
 * Columns `text` takes when drawn in a terminal: the sum of its letters', so what is cut or wrapped
 * letter by letter adds up. A tab or another control character counts as one, never as nothing.
 */
export function textWidth(text: string): number {
  if (isOneColumn(text)) return text.length;
  let columns = 0;
  for (const { segment } of letters.segment(text)) columns += letterWidth(segment);
  return columns;
}

/** Leading graphemes of `text` that fit within `cols` columns. */
export function takeCols(text: string, cols: number): string {
  if (cols <= 0) return '';
  if (isOneColumn(text)) return text.length <= cols ? text : text.slice(0, cols);
  let out = '';
  let used = 0;
  for (const { segment } of letters.segment(text)) {
    const w = letterWidth(segment);
    if (used + w > cols) break;
    out += segment;
    used += w;
  }
  return out;
}

/** A text cut to `width` columns, with `…` where it was cut. */
export const fit = (text: string, width: number): string => {
  if (width <= 0) return '';
  if (isOneColumn(text)) {
    if (text.length <= width) return text;
    return width === 1 ? '…' : `${text.slice(0, width - 1)}…`;
  }
  if (textWidth(text) <= width) return text;
  return width === 1 ? '…' : `${takeCols(text, width - 1)}…`;
};
export const pad = (text: string, width: number): string => {
  const n = textWidth(text);
  return n >= width ? text : text + ' '.repeat(width - n);
};
export const padLeft = (text: string, width: number): string => {
  const n = textWidth(text);
  return n >= width ? text : ' '.repeat(width - n) + text;
};
export const lineWidth = (line: Line): number => line.reduce((n, s) => n + textWidth(s.t), 0);

/** A line cut or padded to exactly `width` columns. */
export function fitLine(line: Line, width: number): Line {
  const out: Seg[] = [];
  let left = width;
  for (const seg of line) {
    if (left <= 0) break;
    const text = fit(seg.t, left);
    out.push({ ...seg, t: text });
    left -= textWidth(text);
    // A wide letter that didn't fit leaves a column free: nothing of the next piece goes there.
    if (text !== seg.t) break;
  }
  if (left > 0) out.push({ t: ' '.repeat(left) });
  return out;
}

/**
 * Every separator in the tree column has one look: a label in the accent colour on a dim rule,
 * `Title · note ────── hint`, or centred `────── label ──────` for a button.
 */
export function ruleLine(
  label: Line,
  width: number,
  opts: { center?: boolean; hint?: string } = {},
): Line {
  const hint: Line = opts.hint ? [{ t: ` ${opts.hint}`, tone: 'muted' }] : [];
  const room = Math.max(0, width - lineWidth(label) - lineWidth(hint) - 2);
  const before = opts.center ? Math.floor(room / 2) : 0;
  return fitLine(
    [
      ...(before > 0 ? [{ t: '─'.repeat(before), tone: 'dim' as const }] : []),
      ...(before > 0 ? [{ t: ' ' }] : []),
      ...label,
      { t: ' ' },
      { t: '─'.repeat(room - before + (before > 0 ? 0 : 1)), tone: 'dim' },
      ...hint,
    ],
    width,
  );
}

/** A section title: `Tree · 12 ────── hint`. */
export function titleLine(
  title: string,
  note: string,
  width: number,
  hint = '',
  tone: Tone = 'accent',
): Line {
  return ruleLine(
    [
      { t: title, tone, bold: true },
      ...(note === '' ? [] : [{ t: ` · ${note}`, tone: 'dim' as const }]),
    ],
    width,
    hint === '' ? { center: true } : { center: true, hint },
  );
}

/** An agent's name and short id, padded to `space`: `haiku 09d8d74d`. */
export function nameSegs(
  name: string,
  id: string,
  more: string,
  space: number,
  tone: Tone,
  bold: boolean,
): Line {
  const idText = id === '' ? '' : ` ${id}`;
  const nameRoom = Math.max(1, space - textWidth(idText) - textWidth(more));
  const shownName = fit(name, nameRoom);
  const used = textWidth(shownName) + textWidth(idText) + textWidth(more);
  return [
    { t: shownName, tone, bold },
    ...(idText === '' ? [] : [{ t: idText, tone: 'dim' as const }]),
    ...(more === '' ? [] : [{ t: more, tone }]),
    { t: ' '.repeat(Math.max(0, space - used)) },
  ];
}

/** A line of coloured pieces wrapped at its spaces into lines of at most `width` columns. */
export function wrapLine(line: Line, width: number): Line[] {
  if (lineWidth(line) <= width) return [line];
  let chars = line.flatMap((seg) =>
    isOneColumn(seg.t)
      ? [...seg.t].map((c) => ({ c, w: 1, seg }))
      : [...letters.segment(seg.t)].map(({ segment: c }) => ({ c, w: letterWidth(c), seg })),
  );
  while (chars.at(-1)?.c === ' ') chars.pop();
  const out: Line[] = [];
  // What stood between this line and the one before; none for the first.
  let join: string | undefined;
  const push = (part: typeof chars): void => {
    const segs: Seg[] = [];
    let last: Seg | undefined;
    for (const { c, seg } of part) {
      if (seg === last) segs.at(-1)!.t += c;
      else segs.push({ ...seg, t: c });
      last = seg;
    }
    if (join !== undefined && segs[0]) segs[0] = { ...segs[0], join };
    out.push(segs);
  };
  while (chars.length > 0) {
    let col = 0;
    let limit = 0;
    while (limit < chars.length && col + chars[limit]!.w <= width) {
      col += chars[limit]!.w;
      limit++;
    }
    if (limit === chars.length) break;
    // The last space that lets the line fit; a word longer than a line is cut where it ends.
    let at = limit;
    while (at > 0 && chars[at]!.c !== ' ') at--;
    if (at === 0) at = Math.max(1, limit);
    push(chars.slice(0, at));
    const end = at;
    while (chars[at]?.c === ' ') at++;
    join = ' '.repeat(at - end);
    chars = chars.slice(at);
  }
  if (chars.length > 0) push(chars);
  return out;
}

/** One line of a wrapped text: its indent, its words, and what stood before them when it goes on. */
export interface WrappedLine {
  indent: string;
  text: string;
  join?: string;
}

/** A text cut into lines of `width`; the next lines of an item start with `indent`. */
export function wrapParts(text: string, width: number, indent = ''): WrappedLine[] {
  const out: WrappedLine[] = [];
  // A word longer than a whole line (a path, an id) is broken where the line ends.
  const indentW = textWidth(indent);
  const room = Math.max(1, width - indentW);
  for (const para of text.split(/\r?\n/)) {
    let line: WrappedLine | undefined;
    let lineW = 0;
    const add = (word: string, gap: string, wordW: number): void => {
      const shown = gap.replace(/\t/g, '  ').replace(/\s/g, ' ');
      if (!line) {
        line = { indent: '', text: word };
        lineW = wordW;
      } else if (lineW + shown.length + wordW > width) {
        out.push(line);
        line = { indent, text: word, join: gap };
        lineW = indentW + wordW;
      } else {
        line.text += shown + word;
        lineW += shown.length + wordW;
      }
    };
    for (const [, gap = '', word = ''] of para.matchAll(/(\s*)(\S+)/g)) {
      if (isOneColumn(word)) {
        if (word.length <= room) add(word, gap, word.length);
        else {
          for (let i = 0; i < word.length; i += room) {
            const chunk = word.slice(i, i + room);
            add(chunk, i === 0 ? gap : '', chunk.length);
          }
        }
      } else {
        const w = textWidth(word);
        if (w <= room) add(word, gap, w);
        else {
          let chunk = '';
          let chunkW = 0;
          let first = true;
          for (const { segment } of letters.segment(word)) {
            const sw = letterWidth(segment);
            if (chunk !== '' && chunkW + sw > room) {
              add(chunk, first ? gap : '', chunkW);
              chunk = '';
              chunkW = 0;
              first = false;
            }
            chunk += segment;
            chunkW += sw;
          }
          if (chunk !== '') add(chunk, first ? gap : '', chunkW);
        }
      }
    }
    out.push(line ?? { indent: '', text: '' });
  }
  return out;
}

/** `wrapParts` as plain texts. */
export const wrap = (text: string, width: number, indent = ''): string[] =>
  wrapParts(text, width, indent).map((one) => one.indent + one.text);

/**
 * A text wrapped as coloured lines: the first after `first`, the next ones after `next` (an indent as
 * wide by default). A line that only goes on is marked so, and copying takes the text alone (P64).
 */
export function wrapText(
  text: string,
  width: number,
  opts: { tone?: Tone | undefined; indent?: string; first?: Line; next?: string } = {},
): Line[] {
  const { tone, indent = '', first = [] } = opts;
  const next = opts.next ?? ' '.repeat(lineWidth(first));
  return wrapParts(text, width, indent).map((one, i): Line => {
    const lead = (i === 0 ? '' : next) + one.indent;
    return [
      ...(i === 0 ? first : []),
      ...(lead === '' ? [] : [{ t: lead, deco: true }]),
      {
        t: one.text,
        ...(tone === undefined ? {} : { tone }),
        ...(one.join === undefined ? {} : { join: one.join }),
      },
    ];
  });
}
