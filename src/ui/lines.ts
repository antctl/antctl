// Small helpers the frame and the tree's layout share: text cut or padded to a width, and lines of
// coloured pieces cut or padded to a width (P38 point 6).
import type { Line, Seg, Tone } from './model.js';

/** A text cut to `width` columns, with `…` where it was cut. */
export const fit = (text: string, width: number): string => {
  if (width <= 0) return '';
  const chars = [...text];
  if (chars.length <= width) return text;
  return width === 1 ? '…' : `${chars.slice(0, width - 1).join('')}…`;
};
export const pad = (text: string, width: number): string => {
  const n = [...text].length;
  return n >= width ? text : text + ' '.repeat(width - n);
};
export const padLeft = (text: string, width: number): string => {
  const n = [...text].length;
  return n >= width ? text : ' '.repeat(width - n) + text;
};
export const lineWidth = (line: Line): number => line.reduce((n, s) => n + [...s.t].length, 0);

/** A line cut or padded to exactly `width` columns. */
export function fitLine(line: Line, width: number): Line {
  const out: Seg[] = [];
  let left = width;
  for (const seg of line) {
    if (left <= 0) break;
    const text = fit(seg.t, left);
    out.push({ ...seg, t: text });
    left -= [...text].length;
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
  const nameRoom = Math.max(1, space - [...idText].length - [...more].length);
  const shownName = fit(name, nameRoom);
  const used = [...shownName].length + [...idText].length + [...more].length;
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
  let chars = line.flatMap((seg) => [...seg.t].map((c) => ({ c, seg })));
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
  while (chars.length > width) {
    // The last space that lets the line fit; a word longer than a line is cut where it ends.
    let at = width;
    while (at > 0 && chars[at]!.c !== ' ') at--;
    if (at === 0) at = width;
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
  const room = Math.max(1, width - [...indent].length);
  for (const para of text.split(/\r?\n/)) {
    let line: WrappedLine | undefined;
    const add = (word: string, gap: string): void => {
      const shown = gap.replace(/\t/g, '  ').replace(/\s/g, ' ');
      if (!line) line = { indent: '', text: word };
      else if ([...line.indent, ...line.text, ...shown, ...word].length > width) {
        out.push(line);
        line = { indent, text: word, join: gap };
      } else line.text += shown + word;
    };
    for (const [, gap = '', word = ''] of para.matchAll(/(\s*)(\S+)/g)) {
      const chars = [...word];
      if (chars.length <= room) add(word, gap);
      else {
        for (let i = 0; i < chars.length; i += room) {
          add(chars.slice(i, i + room).join(''), i === 0 ? gap : '');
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
