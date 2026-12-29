// Text for the Setup screen (P56): taken clean from files, wrapped, and drawn as lines whose parts a
// click finds.
import { fitLine, lineWidth, textWidth, wrapLine, wrapText } from '../lines.js';
import type { Line, Seg, Tone } from '../model.js';
import type { ClickArea, ClickTarget, DrawnLine, Piece } from './types.js';

/** The only way text from files reaches the screen: no escape sequences, no control characters. */
export const clean = (text: string): string =>
  text
    /* eslint-disable no-control-regex */
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[!-/]*[@-~]/g, '')
    .replace(/\u001b[!-/]*[0-~]/g, '')
    .replace(/\t/g, '  ')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
/* eslint-enable no-control-regex */

/** Cleaned text that must stay on one line. */
export const oneLine = (text: string): string => clean(text).replace(/\n+/g, ' ');

/** A rule without its Markdown marks; `snake_case`, `2 * 3`, paths and globs stay. */
export const plain = (rule: string): string => {
  const code: string[] = [];
  // Code is set aside first, so nothing in it is taken for a mark.
  const held = oneLine(rule).replace(/`([^`]+)`/g, (_, inner: string) => {
    code.push(inner);
    return `\u0000${code.length - 1}\u0000`;
  });
  return (
    held
      .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
      .replace(/(?<=^|[\s("'[])\*\*(?=\S)(.+?)(?<=\S)\*\*(?=$|[\s.,;:!?)"'\]])/g, '$1')
      .replace(/(?<=^|[\s("'[])\*(?=[^\s*])([^*]*?[^\s*])\*(?=$|[\s.,;:!?)"'\]])/g, '$1')
      // eslint-disable-next-line no-control-regex
      .replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)] ?? '')
  );
};

/** A piece of a line that leads somewhere: an underlined name, or a button. */
export type Span = Seg & { to?: ClickTarget };

/**
 * A line padded to `width`. Its spans with a target become areas; `target` is for all of it: before
 * them for the keys when it opens something itself (a step), after them when it is a `▸` line's.
 */
export const drawn = (line: Span[], width: number, target?: ClickTarget): DrawnLine => {
  const areas: ClickArea[] = [];
  let at = 0;
  for (const { t, to } of line) {
    const from = at;
    at += textWidth(t);
    const last = areas.at(-1);
    if (to === undefined || from >= width) continue;
    // One name in several pieces is one area.
    if (last && last.to === from && last.target === to) last.to = Math.min(at, width);
    else areas.push({ from, to: Math.min(at, width), target: to });
  }
  const whole = target ? [{ from: 0, to: width, target }] : [];
  return {
    line: fitLine(line, width),
    areas: target?.kind === 'step' ? [...whole, ...areas] : [...areas, ...whole],
  };
};

/** Pieces of text as spans, the names in them underlined. */
export const linked = (pieces: readonly Piece[], tone?: Tone): Span[] =>
  pieces.map(({ t, to }) => ({
    t: oneLine(t),
    ...(tone ? { tone } : {}),
    ...(to === undefined ? {} : { under: true, to: { kind: 'link', id: to } as const }),
  }));

/** The start of an item, its indent marked as no part of the text (P64). */
const started = (first: Line): Line =>
  first.map((seg, i) => (i === 0 && seg.t.trim() === '' ? { ...seg, deco: true } : seg));

/** Spans wrapped under `first`, the next lines indented as far as `first` is wide. */
export const hangSpans = (first: Line, spans: Span[], width: number): Span[][] => {
  const indent = lineWidth(first);
  return wrapLine(spans, Math.max(1, width - indent)).map((part, i) => [
    ...(i === 0 ? started(first) : [{ t: ' '.repeat(indent), deco: true }]),
    ...part,
  ]);
};

/** `text` wrapped under `first`, the next lines indented as far as `first` is wide. */
export const hang = (first: Line, text: string, width: number, tone?: Tone): Line[] =>
  wrapText(text, Math.max(1, width - lineWidth(first)), { first: started(first), tone });

/** A line that starts something of its own: a heading, a list item, a quote, a table row, a rule. */
const OWN_LINE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|[>|]|-{3,}$|\*{3,}$)/;

/**
 * A description wrapped to the width: the lines of one paragraph or list item run on, whatever
 * width the file has; code between fences keeps its lines. No two blanks.
 */
export const prose = (text: string, width: number): Line[] => {
  const blocks: { lead: number; text: string }[] = [];
  let fenced = false;
  // Whether the next line may go on where the last one ended.
  let runs = false;
  for (const raw of clean(text).trimEnd().split('\n')) {
    const line = raw.trim();
    const fence = /^(?:```|~~~)/.test(line);
    if (line === '') {
      if (blocks.length > 0 && blocks.at(-1)!.text !== '') blocks.push({ lead: 0, text: '' });
      runs = false;
      continue;
    }
    if (runs && !fence && !OWN_LINE.test(line)) {
      blocks.at(-1)!.text += ` ${line}`;
      continue;
    }
    const lead = Math.min(raw.length - raw.trimStart().length, Math.floor(width / 2));
    blocks.push({ lead, text: line });
    if (fence) fenced = !fenced;
    runs = !fenced && !fence && !/^(?:#{1,6}\s|\||-{3,}$|\*{3,}$)/.test(line);
  }
  return blocks.flatMap((one): Line[] => {
    if (one.text === '') return [[]];
    // The next lines of a list item stand under its words, not under its mark.
    const mark = /^(?:[-*+]|\d+[.)])\s+/.exec(one.text)?.[0] ?? '';
    const lead = ' '.repeat(one.lead) + mark;
    return hang(
      [{ t: '   ' }, ...(lead === '' ? [] : [{ t: lead }])],
      one.text.slice(mark.length),
      width,
    );
  });
};

export const numbered = (rules: string[], width: number): Line[] =>
  rules.flatMap((rule, i) => hang([{ t: '   ' }, { t: `${i + 1}. ` }], plain(rule), width));

/** Paragraphs wrapped to `width`; an empty one is a blank line. */
export const paragraphs = (texts: string[], width: number, tone?: Tone): DrawnLine[] =>
  texts.flatMap((text) =>
    wrapText(text, Math.max(1, width), { tone }).map((line) => drawn(line, width)),
  );
