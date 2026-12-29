// The UI fits, pads, wraps and marks its lines by the columns a terminal draws them in: an emoji or a
// wide letter takes two, a combining mark none, and what a person sees as one letter is never cut.
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { textLines } from '../src/ui/chat.js';
import * as lines from '../src/ui/lines.js';
import type { Line } from '../src/ui/model.js';
import { charsInPart } from '../src/ui/select.js';
import { picked } from '../src/ui/setup/draw.js';

const { fit, fitLine, isOneColumn, lineWidth, nameSegs, pad, padLeft, wrapLine, wrapParts } = lines;
const text = (line: Line): string => line.map((s) => s.t).join('');
const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
const samples = [
  'plain words here',
  '日本語のテキスト',
  'done 🎉 and 🐜 more',
  `a ${family} b`,
  'cafe\u0301 noir',
];

describe('widths in columns', () => {
  it('fit leaves alone what fits, and never goes over', () => {
    for (const s of samples) {
      expect(fit(s, stringWidth(s))).toBe(s);
      for (let w = 0; w < stringWidth(s); w++) {
        const cut = fit(s, w);
        expect(stringWidth(cut)).toBeLessThanOrEqual(w);
        if (w > 0) expect(cut.endsWith('…')).toBe(true);
      }
    }
    expect(fit('日本語', 5)).toBe('日本…');
    expect(fit('日本語', 4)).toBe('日…');
    expect(fit('abcdef', 4)).toBe('abc…');
  });
  it('fit never cuts a seen letter in two', () => {
    expect(fit(`${family}abc`, 3)).toBe(`${family}…`);
    expect(fit(`${family}abc`, 2)).toBe('…');
    expect(fit('e\u0301abc', 2)).toBe('e\u0301…');
  });
  it('pad and padLeft fill up to columns', () => {
    for (const s of samples) {
      expect(stringWidth(pad(s, 40))).toBe(40);
      expect(stringWidth(padLeft(s, 40))).toBe(40);
    }
    expect(pad('日本', 5)).toBe('日本 ');
    expect(padLeft('日本', 3)).toBe('日本');
  });
  it('lineWidth and fitLine count columns, and fitLine is always exact', () => {
    const line: Line = [{ t: '日本', tone: 'accent' }, { t: ' 🐜 ants' }];
    expect(lineWidth(line)).toBe(12);
    expect(text(fitLine(line, 12))).toBe('日本 🐜 ants');
    for (let w = 1; w <= 20; w++) expect(stringWidth(text(fitLine(line, w)))).toBe(w);
  });
  it('wrapLine and wrapParts keep to the width and lose nothing', () => {
    for (const s of samples) {
      for (const w of [4, 7, 10]) {
        const wrapped = wrapLine([{ t: s }], w).map(text);
        for (const one of wrapped) expect(stringWidth(one)).toBeLessThanOrEqual(w);
        expect(wrapped.join('').replace(/ /g, '')).toBe(s.replace(/ /g, ''));
        const parts = wrapParts(s, w).map((p) => p.indent + p.text);
        for (const one of parts) expect(stringWidth(one)).toBeLessThanOrEqual(w);
        expect(parts.join('').replace(/ /g, '')).toBe(s.replace(/ /g, ''));
      }
    }
  });
  it('wrapping ends even when a letter is wider than the line', () => {
    expect(
      wrapLine([{ t: '日本' }], 1)
        .map(text)
        .join(''),
    ).toBe('日本');
    expect(
      wrapParts('日本', 1)
        .map((p) => p.text)
        .join(''),
    ).toBe('日本');
  });
  it('nameSegs fills its space exactly', () => {
    for (const name of ['haiku', '日本語の名前', 'ant 🐜 one']) {
      expect(stringWidth(text(nameSegs(name, '09d8d74d', ' +2', 24, 'accent', false)))).toBe(24);
    }
  });
  it('fitLine puts nothing after a cut: a column a wide letter leaves free stays free', () => {
    const cut = (texts: string[], width: number) =>
      text(
        fitLine(
          texts.map((t) => ({ t })),
          width,
        ),
      );
    expect(cut(['日本語', 'x'], 4)).toBe('日… ');
    expect(cut(['日本語', ' plan'], 4)).toBe('日… ');
    expect(cut(['日本', '語'], 5)).toBe('日本…');
    expect(cut(['plan', ' of today'], 6)).toBe('plan …');
    const pieces = ['日本', 'ab', ' ', '🎉', family, 'e\u0301', '한국', 'x · y'];
    for (let i = 0; i < 4_000; i++) {
      const of = (n: number) => pieces[Math.floor(i / n) % pieces.length]!;
      const line = [of(1) + of(8), of(64), of(3) + of(5)];
      const width = 1 + (i % 13);
      const out = cut(line, width);
      expect(stringWidth(out)).toBe(width);
      const at = out.indexOf('…');
      if (at >= 0) expect(out.slice(at + 1).trim(), JSON.stringify([line, width])).toBe('');
    }
  });
  it('the signs the UI draws with are measured the short way, and each really takes one column', () => {
    for (const s of [
      'a plain line',
      '── Tree · 12 ──',
      '▸ done ✓ – 3 min…',
      'é ü ñ Ж д Σ',
      '← ↑ │ ● ○',
    ]) {
      expect(isOneColumn(s), s).toBe(true);
    }
    for (const s of ['日', '🎉', '⚠️', 'e\u0301', '\u200b', '\t', '\u00ad', '▶️']) {
      expect(isOneColumn(s), JSON.stringify(s)).toBe(false);
    }
    const wrong: string[] = [];
    for (let code = 0; code < 0x10000; code++) {
      const sign = String.fromCharCode(code);
      if (isOneColumn(sign) && stringWidth(sign) !== 1) wrong.push(code.toString(16));
    }
    expect(wrong).toEqual([]);
  });
  it('a tab or a colour code counts, so nothing gets wider or is lost when it is cut or wrapped', () => {
    expect(lines.textWidth('a\tb')).toBe(3);
    const coloured = '\u001b[31mhello 日本 world\u001b[0m';
    for (const s of ['ab\tcd\tef 日本', coloured]) {
      const all = lines.textWidth(s);
      expect(fit(s, all)).toBe(s);
      for (let w = 2; w < all; w++) {
        expect(lines.textWidth(fit(s, w))).toBeLessThanOrEqual(w);
        expect(lineWidth(fitLine([{ t: s }], w))).toBe(w);
        const parts = wrapParts(s, w).map((one) => one.text);
        expect(parts.join('').replace(/\s/g, '')).toBe(s.replace(/\s/g, ''));
      }
    }
  });
  it('a selection in the right side of Setup is found also behind a wide name on its left', () => {
    const line = `${pad('日本語', 10)}alpha beta`;
    for (const [x, letter] of [
      [10, 'a'],
      [11, 'l'],
      [16, 'b'],
      [19, 'a'],
    ] as const) {
      const { from, to } = charsInPart(line, x, 10);
      expect('alpha beta'.slice(from, to), String(x)).toBe(letter);
    }
    expect(charsInPart('list      alpha', 12, 10)).toEqual({ from: 2, to: 3 });
    // An invisible character at the start of the right side is its own.
    expect(charsInPart(`${pad('日本語', 10)}\u200balpha`, 11, 10)).toEqual({ from: 2, to: 3 });
    expect(charsInPart('', 12, 10)).toEqual({ from: 0, to: 0 });
  });
  it('the text of a list item goes on under its first word, whatever stands after the mark', () => {
    for (const mark of ['- ', '-\t', '-\u3000', '12. ']) {
      const [first, second] = textLines(`${mark}alpha beta gamma delta`, 16).map(text);
      const word = /[a-z]+/.exec(second!)!;
      expect(word.index, JSON.stringify(mark)).toBe(first!.indexOf('alpha'));
    }
    // A mark with a very wide gap still leaves room for the words.
    const wide = textLines(`-${'\t'.repeat(8)}alpha beta`, 16);
    for (const line of wide) expect(lineWidth(line)).toBeLessThanOrEqual(16);
    expect(wide.map(text).join(' ')).toContain('alpha');
  });
  it('more letters than are kept are still measured right, and again after they were forgotten', () => {
    const all = Array.from({ length: 7_000 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    for (let round = 0; round < 2; round++) {
      expect(all.every((letter) => lines.textWidth(letter) === 2)).toBe(true);
      expect(lines.textWidth(`${family}e\u0301日`)).toBe(5);
    }
  });
  it('a click marks the part of a line by columns, also after a wide letter', () => {
    const marked = (line: Line, from: number, to: number) =>
      picked(line, from, to).map((s) => (s.selected ? `[${s.t}]` : s.t));
    expect(marked([{ t: '日本 plan ok' }], 5, 9)).toEqual(['日本 ', '[plan]', ' ok']);
    expect(marked([{ t: '日本 ' }, { t: 'plan' }, { t: ' ok' }], 5, 9)).toEqual([
      '日本 ',
      '[plan]',
      ' ok',
    ]);
    expect(marked([{ t: 'the plan ok' }], 4, 8)).toEqual(['the ', '[plan]', ' ok']);
  });
});
