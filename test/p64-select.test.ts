// P64 (FR-17.56): selecting text in the UI with the mouse and copying it as it was written: wrapped
// lines joined again, marks and padding left out, a word by two clicks, the lines held still while
// something is selected. A click stays a click.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textLines } from '../src/ui/chat.js';
import { copiedText, copyText } from '../src/ui/clipboard.js';
import { wrap, wrapText } from '../src/ui/lines.js';
import type { Line } from '../src/ui/model.js';
import type { MouseEvent } from '../src/ui/mouse.js';
import {
  Selection,
  charsAt,
  markedLine,
  plainText,
  selectedText,
  wordAt,
  type DrawnText,
  type Side,
} from '../src/ui/select.js';

const event = (action: MouseEvent['action'], x: number, y: number): MouseEvent => ({
  ...{ button: 'left', action, x, y },
  ...{ shift: false, alt: false, ctrl: false },
});

/** A screen with one side of `lines` at column 5, line 3. */
function screen(lines: DrawnText[], extra: Partial<Side<string>> = {}) {
  const side: Side<string> = {
    ...{ id: 'right', x: 5, y: 3, w: 20, h: 4 },
    ...{ lines, from: 0, view: 'drawn' },
    ...extra,
  };
  // Each draw makes its sides anew.
  const now = { side };
  const copied: string[] = [];
  const clicked: string[] = [];
  const selection = new Selection<string>({
    sides: () => [now.side],
    click: (x, y) => () => void clicked.push(`${x},${y}`),
    copy: (text) => void copied.push(text),
    changed: () => undefined,
  });
  const drag = (from: [number, number], to: [number, number]): void => {
    selection.handle(event('press', ...from));
    selection.handle(event('move', ...to));
    selection.handle(event('release', ...to));
  };
  const click = (x: number, y: number): void => {
    selection.handle(event('press', x, y));
    selection.handle(event('release', x, y));
  };
  return { now, side, selection, copied, clicked, drag, click };
}

/** All of `lines`, as selected from the first cell to the last. */
const all = (lines: DrawnText[], columns = false): string =>
  selectedText({
    ...{ side: 'right', view: '', lines, columns },
    start: { row: 0, from: 0, to: 1 },
    end: { row: lines.length - 1, from: 0, to: 9999 },
  });

afterEach(() => vi.useRealTimers());

describe('what is copied (P64)', () => {
  it('is the text as written: wrapped lines joined, its own line breaks kept', () => {
    const text =
      'A sentence that is much too long for one line.\n\nC:/a/very/long/path/without/any/space/in/it.txt';
    for (const width of [10, 17, 80]) {
      const lines = wrapText(text, width);
      expect(lines.every((one) => [...plainText(one)].length <= width)).toBe(true);
      expect(all(lines)).toBe(text);
    }
  });

  it('leaves out marks, indents and the padding at the end', () => {
    const lines: Line[] = [
      ...wrapText('one two three four', 9, { first: [{ t: '● ', deco: true }] }),
      [{ t: 'five' }, { t: '     ' }],
    ];
    expect(plainText(lines[0]!)).toMatch(/^● /);
    expect(all(lines)).toBe('one two three four\nfive');
  });

  it('keeps emoji and letters outside English, and the indent of code', () => {
    const text = 'Բարև 🐜 日本語 end';
    expect(all(wrapText(text, 7))).toBe(text);
    expect(all(textLines('```\nif (a) {\n  b();\n}\n```', 40))).toContain('if (a) {\n  b();\n}');
  });

  it('puts two spaces between columns, and reads a terminal row without its colours', () => {
    expect(all([[{ t: 'ana' }, { t: '         ' }, { t: 'haiku' }]], true)).toBe('ana  haiku');
    expect(all(['\u001b[31mred\u001b[0m text   '])).toBe('red text');
  });

  it('keeps spaces inside a line when it wraps', () => {
    expect(wrap('a  b', 10)).toEqual(['a  b']);
  });
});

describe('where the mouse is (P64)', () => {
  it('counts a wide letter as two columns', () => {
    expect(charsAt('日x', 0)).toEqual({ from: 0, to: 1 });
    expect(charsAt('日x', 1)).toEqual({ from: 0, to: 1 });
    expect(charsAt('日x', 2)).toEqual({ from: 1, to: 2 });
    expect(charsAt('日x', 9)).toEqual({ from: 2, to: 2 });
  });

  it('finds a word without what stands around it, whole when it was cut', () => {
    const word = (lines: DrawnText[], row: number, from: number): string | undefined => {
      const found = wordAt(lines, { row, from, to: from + 1 });
      return found && selectedText({ side: '', view: '', lines, ...found });
    };
    expect(word(['see (id-8a1f33), now'], 0, 8)).toBe('id-8a1f33');
    const cut = wrapText('C:/a/very/long/path.txt', 10);
    expect(cut.length).toBe(3);
    expect(word(cut, 1, 2)).toBe('C:/a/very/long/path.txt');
    expect(word(['a → b'], 0, 2)).toBeUndefined();
    expect(word(['a   b'], 0, 2)).toBeUndefined();
  });

  it('marks what is selected, in pieces and in a terminal row', () => {
    const mark = {
      ...{ side: '', view: '', lines: [] },
      start: { row: 0, from: 1, to: 2 },
      end: { row: 0, from: 2, to: 3 },
    };
    const line = markedLine([{ t: 'abcd' }], 0, mark) as Line;
    expect(line.map((seg) => [seg.t, seg.marked === true])).toEqual([
      ['a', false],
      ['bc', true],
      ['d', false],
    ]);
    expect(markedLine('abcd', 0, mark)).toBe('a\u001b[7mbc\u001b[27md');
    expect(markedLine('abcd', 1, mark)).toBe('abcd');
  });
});

describe('the mouse (P64)', () => {
  it('copies what a drag covers, both ways, and clicks nothing', () => {
    const s = screen(['hello world', 'second line']);
    s.drag([11, 3], [10, 4]);
    s.drag([10, 4], [11, 3]);
    expect(s.copied).toEqual(['world\nsecond', 'world\nsecond']);
    expect(s.clicked).toEqual([]);
    expect(s.selection.copy()).toBe(true);
    expect(s.copied).toHaveLength(3);
    expect(s.selection.clear()).toBe(true);
    expect(s.selection.mark).toBeUndefined();
    expect(s.selection.copy()).toBe(false);
  });

  it('starts from the blank column beside the text too', () => {
    const s = screen(['hello world']);
    s.drag([4, 3], [9, 3]);
    expect(s.copied).toEqual(['hello']);
  });

  it('clicks when the button goes up where it went down, not before', () => {
    const s = screen(['hello world']);
    s.selection.handle(event('press', 7, 3));
    expect(s.clicked).toEqual([]);
    s.selection.handle(event('release', 7, 3));
    expect(s.clicked).toEqual(['7,3']);
    expect(s.copied).toEqual([]);
  });

  it('copies a word on a double click, and a slow second click is a click', () => {
    vi.useFakeTimers();
    const s = screen(['hello world']);
    s.click(12, 3);
    s.click(12, 3);
    expect(s.copied).toEqual(['world']);
    expect(s.clicked).toHaveLength(1);
    s.selection.clear();
    vi.advanceTimersByTime(1000);
    s.click(12, 3);
    vi.advanceTimersByTime(1000);
    s.click(12, 3);
    expect(s.copied).toHaveLength(1);
    expect(s.clicked).toHaveLength(3);
  });

  it('keeps the lines it had while they change under it', () => {
    const s = screen(['hello world']);
    s.selection.handle(event('press', 5, 3));
    s.selection.handle(event('move', 9, 3));
    s.now.side = { ...s.side, lines: ['something else'], view: 'later' };
    s.selection.handle(event('release', 9, 3));
    expect(s.copied).toEqual(['hello']);
    expect(s.selection.mark?.view).toBe('drawn');
  });

  it('scrolls while it is held below the side, and stops when let go', () => {
    vi.useFakeTimers();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const s = screen(lines);
    s.side.scroll = (by) => {
      s.side.from = Math.max(0, Math.min(lines.length - s.side.h, s.side.from + by));
    };
    s.selection.handle(event('press', 5, 3));
    s.selection.handle(event('move', 5, 20));
    vi.advanceTimersByTime(5000);
    expect(s.side.from).toBe(26);
    s.selection.handle(event('release', 5, 20));
    expect(s.copied).toEqual([lines.join('\n')]);
    s.side.from = 3;
    vi.advanceTimersByTime(1000);
    expect(s.side.from).toBe(3);
  });

  it('lets go when the button was released outside the window', () => {
    const s = screen(['hello world']);
    s.selection.handle(event('press', 5, 3));
    s.selection.handle(event('move', 9, 3));
    s.selection.handle({ ...event('move', 14, 3), button: 'none' });
    expect(s.copied).toEqual(['hello']);
  });
});

describe('the clipboard (P64)', () => {
  // Never a program of this machine here: that would replace what its owner had copied.
  const osc = (text: string): string =>
    `\u001b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`;

  it('asks the terminal over SSH, and when no program is there', async () => {
    const written: string[] = [];
    const write = (text: string): void => void written.push(text);
    expect(await copyText('Բարև 🐜', write, { SSH_TTY: '/dev/pts/1' }, 'win32')).toBe('asked');
    expect(await copyText('two', write, {}, 'linux')).toBe('refused');
    expect(written).toEqual([osc('Բարև 🐜'), osc('two')]);
  });

  it('says what it copied', () => {
    expect(copiedText('one', 'copied')).toBe('Copied 1 word');
    expect(copiedText('one two', 'copied')).toBe('Copied 1 line');
    expect(copiedText('one\ntwo', 'asked')).toBe('Asked your terminal to copy 2 lines');
    expect(copiedText('one', 'refused')).toContain('No clipboard');
  });
});
