// The UI and your terminal (FR-17.06): what the first screen says while nothing has run, the colours
// picked from the terminal's answer to what its background is, and that such an answer, also split
// between reads, is never read as typed keys.
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { askBackground, isLight } from '../src/ui/background.js';
import { setLight, toneColor } from '../src/ui/color.js';
import { firstScreen, type ReadyHere } from '../src/ui/first-screen.js';
import type { Line } from '../src/ui/model.js';
import { InputFilter, UiMouse, type TerminalEvent } from '../src/ui/mouse.js';

const textOf = (lines: Line[]): string[] => lines.map((line) => line.map((one) => one.t).join(''));
const words = (lines: Line[]): string => textOf(lines).join(' ').replace(/\s+/g, ' ');

describe('the first screen (FR-17.06)', () => {
  const ready: ReadyHere = { tools: ['Claude Code', 'Codex', 'OpenCode'], family: 'Haiku' };

  it('says what to do first, with the tools and a small model ready here', () => {
    const lines = firstScreen(ready, 80, 30);
    const text = words(lines);
    expect(text).toContain('Nothing has run in this folder yet.');
    expect(text).toContain('1 Open Claude Code, Codex or your other agent tool here');
    expect(text).toContain('use antctl to let Haiku sum up README.md');
    expect(text).toContain('antctl assign "sum up README.md in SUMMARY.md"');
    expect(text).toContain('Ready here: Claude Code, Codex, OpenCode');
    for (const line of textOf(lines)) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it('says how to add a tool when none is ready', () => {
    const text = words(firstScreen({ tools: [] }, 80, 30));
    expect(text).toContain('No agent tool is ready on this computer yet.');
    expect(text).toContain('antctl doctor');
    expect(text).toContain('antctl create tool <name>');
    expect(text).not.toContain('antctl assign');
  });

  it('gives up blank lines, and no words, in a low window', () => {
    const tall = firstScreen(ready, 80, 30);
    const height = tall.length - 3;
    const low = firstScreen(ready, 80, height);
    expect(low).toHaveLength(height);
    expect(words(low).trim()).toBe(words(tall).trim());
  });
});

/** A terminal that answers the question with `reply`; what was left for the UI to read, too. */
async function asked(reply: string): Promise<{ answer: string | undefined; left: string }> {
  const input = Object.assign(new PassThrough(), { setRawMode: () => undefined });
  let wrote = '';
  const output = {
    write: (text: string) => {
      wrote += text;
      if (text.includes('\u001b]11;?') && reply !== '') input.write(reply);
    },
  };
  const mouse = new UiMouse(input, output);
  const answer = await askBackground(input as unknown as NodeJS.ReadStream, output, mouse, 200);
  expect(wrote).toContain('\u001b]11;?\u0007');
  const left = String(input.read() ?? '');
  mouse.dispose();
  return { answer, left };
}

describe('colours for a light or a dark terminal', () => {
  it('tells light from dark by the background’s colour', () => {
    expect(isLight('rgb:ffff/ffff/ffff')).toBe(true);
    expect(isLight('rgb:fa/f4/e8')).toBe(true);
    expect(isLight('rgb:0c0c/0c0c/0c0c')).toBe(false);
    expect(isLight('red')).toBeUndefined();
  });

  it('asks the terminal, keeps what was typed meanwhile, and says nothing without an answer', async () => {
    const device = '\u001b[?62;1c';
    expect(await asked(`j\u001b]11;rgb:ffff/ffff/ffff\u0007${device}k`)).toEqual({
      answer: 'light',
      left: 'jk',
    });
    expect(await asked(`\u001b]11;rgb:0000/0000/0000\u001b\\${device}`)).toEqual({
      answer: 'dark',
      left: '',
    });
    expect(await asked('')).toEqual({ answer: undefined, left: '' });
  });

  it('draws with other colours on a light background', () => {
    try {
      setLight(false);
      expect(toneColor('text', 'truecolor')).toBe('#e8dcc4');
      setLight(true);
      expect(toneColor('text', 'truecolor')).toBe('#2b2620');
      expect(toneColor('text', '16')).toBe('black');
      expect(toneColor('text', 'none')).toBeUndefined();
    } finally {
      setLight(false);
    }
  });
});

describe('an answer of the terminal split between reads', () => {
  const answer = '\u001b]11;rgb:ffff/ffff/ffff\u0007';

  it('is never typed, wherever it is cut while it is waited for, also right after ESC', () => {
    for (let cut = 1; cut < answer.length; cut++) {
      const events: TerminalEvent[] = [];
      const filter = new InputFilter((event) => events.push(event));
      filter.replies = true;
      filter.asking = true;
      const typed = filter.push(`a${answer.slice(0, cut)}`) + filter.push(`${answer.slice(cut)}b`);
      expect(typed, `cut at ${cut}`).toBe('ab');
      expect(events, `cut at ${cut}`).toEqual([
        { kind: 'background', color: 'rgb:ffff/ffff/ffff' },
      ]);
    }
  });

  it('leaves a lone ESC a key once the wait is over', () => {
    const filter = new InputFilter(() => undefined);
    filter.replies = true;
    expect(filter.push('\u001b')).toBe('\u001b');
  });
});
