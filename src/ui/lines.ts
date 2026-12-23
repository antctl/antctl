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
  const push = (part: typeof chars): void => {
    const segs: Seg[] = [];
    let last: Seg | undefined;
    for (const { c, seg } of part) {
      if (seg === last) segs.at(-1)!.t += c;
      else segs.push({ ...seg, t: c });
      last = seg;
    }
    out.push(segs);
  };
  while (chars.length > width) {
    // The last space that lets the line fit; a word longer than a line is cut where it ends.
    let at = width;
    while (at > 0 && chars[at]!.c !== ' ') at--;
    if (at === 0) at = width;
    push(chars.slice(0, at));
    while (chars[at]?.c === ' ') at++;
    chars = chars.slice(at);
  }
  if (chars.length > 0) push(chars);
  return out;
}

/** A text cut into lines of `width`; the next lines of an item start with `indent`. */
export function wrap(text: string, width: number, indent = ''): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    // A word longer than a whole line (a path, an id) is broken where the line ends.
    const room = Math.max(1, width - [...indent].length);
    const words = para
      .split(/\s+/)
      .filter(Boolean)
      .flatMap((word) => {
        const chars = [...word];
        if (chars.length <= room) return [word];
        const parts: string[] = [];
        for (let i = 0; i < chars.length; i += room) parts.push(chars.slice(i, i + room).join(''));
        return parts;
      });
    for (const word of words) {
      const next = line === '' ? word : `${line} ${word}`;
      if (line !== '' && [...next].length > width) {
        out.push(line);
        line = indent + word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}
