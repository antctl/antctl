// Your terminal, faked, for the tests that attach it to one of the daemon's terminals (P12 phase
// 2): what's drawn on it, keys to press, and the screen as a terminal would show it.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import type { TtyInput, TtyOutput } from '../src/terminals/tty.js';

const require = createRequire(import.meta.url);
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');

/** Waits until `check` gives something; `what` says what was waited for when it times out. */
export async function until<T>(
  what: () => string,
  check: () => T | undefined | false,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The lines an emulator shows after `data`, each trimmed at its end, scrollback included. */
export function render(data: string, cols = 100, rows = 30): Promise<string[]> {
  const term = new Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
  return new Promise((resolve) =>
    term.write(data, () => {
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buffer.length; i++) {
        lines.push(buffer.getLine(i)?.translateToString(true).trimEnd() ?? '');
      }
      term.dispose();
      while (lines.length > 0 && lines.at(-1) === '') lines.pop();
      resolve(lines);
    }),
  );
}

/** A terminal of yours, faked: what's drawn on it, and keys to press. */
export function fakeTty(cols = 100, rows = 30) {
  const raw: boolean[] = [];
  let data = '';
  const input = Object.assign(new EventEmitter(), {
    isRaw: false,
    setRawMode(mode: boolean) {
      input.isRaw = mode;
      raw.push(mode);
      return input;
    },
    resume: () => input,
    pause: () => input,
  });
  const output = Object.assign(new EventEmitter(), {
    columns: cols,
    rows,
    write(text: string) {
      data += text;
      return true;
    },
  });
  return {
    tty: { input: input as TtyInput, output: output as TtyOutput },
    cols,
    rows,
    raw,
    get data() {
      return data;
    },
    /** What was drawn since the last screen began (after the last clear). */
    screen: () => data.slice(data.lastIndexOf('\u001b[2J')),
    press: (keys: string) => input.emit('data', Buffer.from(keys, 'utf8')),
    saw: (text: string, ms = 30_000) =>
      until(
        () => `"${text}" on your terminal; it shows ${JSON.stringify(data.slice(-600))}`,
        () => data.includes(text),
        ms,
      ),
  };
}

export type FakeTty = ReturnType<typeof fakeTty>;
