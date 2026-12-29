// A terminal's screen drawn in the main session's pane (FR-17.06; ADR-0033 point 8; P12 phase 5):
// the runs of styled cells the UI's copy of the screen gives, as text lines the renderer
// takes, coloured at the UI's depth (none with `NO_COLOR`: the renderer's level is set when
// the UI opens, src/UI/theme.ts), and the keys typed as the program asked for them.
import chalk, { type ChalkInstance } from 'chalk';
import type { CellColor, CellRun, CellStyle, ScreenCopy } from '../terminals/kit.js';
import { textWidth } from './lines.js';

function withColor(paint: ChalkInstance, color: CellColor, back: boolean): ChalkInstance {
  if (color.mode === 'default') return paint;
  if (color.mode === 'palette') return back ? paint.bgAnsi256(color.n) : paint.ansi256(color.n);
  const [r, g, b] = [(color.n >> 16) & 0xff, (color.n >> 8) & 0xff, color.n & 0xff];
  return back ? paint.bgRgb(r, g, b) : paint.rgb(r, g, b);
}

/** One run drawn: its colours and attributes, and the cursor shown on its first cell when asked. */
function drawRun(text: string, style: CellStyle, cursor: boolean): string {
  let paint: ChalkInstance = chalk;
  paint = withColor(paint, style.fg, false);
  paint = withColor(paint, style.bg, true);
  if (style.bold) paint = paint.bold;
  if (style.dim) paint = paint.dim;
  if (style.italic) paint = paint.italic;
  if (style.underline) paint = paint.underline;
  if (style.strike) paint = paint.strikethrough;
  // The cursor is the cell drawn the other way round.
  if (style.inverse !== cursor) paint = paint.inverse;
  const shown = style.invisible ? ' '.repeat(textWidth(text)) : text;
  return paint === chalk ? shown : paint(shown);
}

/**
 * One row of the screen as a line of exactly `cols` columns: its runs, then spaces; with `cursor`,
 * the cell in that column drawn as the cursor.
 */
export function screenLine(runs: readonly CellRun[], cols: number, cursor?: number): string {
  let out = '';
  let at = 0;
  for (const run of runs) {
    if (cursor !== undefined && cursor >= at && cursor < at + run.width) {
      // Split the run at the cursor's cell (cells of width 1 there; a wide one is kept whole).
      const chars = [...run.text];
      const one = run.width === chars.length;
      if (one) {
        const before = chars.slice(0, cursor - at).join('');
        const under = chars[cursor - at] ?? ' ';
        const after = chars.slice(cursor - at + 1).join('');
        if (before) out += drawRun(before, run.style, false);
        out += drawRun(under, run.style, true);
        if (after) out += drawRun(after, run.style, false);
      } else {
        out += drawRun(run.text, run.style, true);
      }
    } else {
      out += drawRun(run.text, run.style, false);
    }
    at += run.width;
  }
  if (at < cols) {
    const pad = cols - at;
    if (cursor !== undefined && cursor >= at && cursor < cols) {
      out += ' '.repeat(cursor - at) + chalk.inverse(' ') + ' '.repeat(pad - (cursor - at) - 1);
    } else {
      out += ' '.repeat(pad);
    }
  }
  return out;
}

/**
 * A screen drawn in a box: its lines, the cursor's cell when it's shown, and the copy's row on the
 * box's first line (below 0 when it's one of the lines kept above the screen).
 */
export interface DrawnScreen {
  lines: string[];
  cursor?: { x: number; y: number };
  start: number;
}

/**
 * The screen copy in `cols` × `rows`: its rows around the cursor when it's taller, its left
 * columns when it's wider, padded to `rows`; with `showCursor`, the cursor's cell drawn. With
 * `trim`, a cursor at the start of an empty last line isn't counted, so the rows end with the
 * last line printed (a run's terminal, which only prints lines). With `scroll`, the rows shown are
 * that many lines further up, into the lines kept above the screen, as far as there are any.
 */
export function drawScreen(
  copy: ScreenCopy | undefined,
  cols: number,
  rows: number,
  options: { showCursor?: boolean; trim?: boolean; scroll?: number } = {},
): DrawnScreen {
  const blank = ' '.repeat(Math.max(0, cols));
  if (!copy || cols < 1 || rows < 1) {
    return { lines: Array.from({ length: rows }, () => blank), start: 0 };
  }
  const cursor = copy.cursor();
  const height = copy.rows;
  const end = options.trim && cursor.x === 0 && cursor.y > 0 ? cursor.y - 1 : cursor.y;
  const bottom = height <= rows ? 0 : Math.min(Math.max(0, end - rows + 1), height - rows);
  const start = bottom - Math.min(Math.max(0, options.scroll ?? 0), bottom + copy.history());
  const shown = Math.min(rows, height - start);
  const runs: CellRun[][] = copy.rowsOf(start, shown, cols);
  const at = cursor.y - start;
  const showCursor = options.showCursor === true && at >= 0 && at < shown && cursor.x < cols;
  const lines = runs.map((row, y) =>
    screenLine(row, cols, showCursor && y === at ? cursor.x : undefined),
  );
  while (lines.length < rows) lines.push(blank);
  return showCursor ? { lines, cursor: { x: cursor.x, y: at }, start } : { lines, start };
}

const ESC = '\u001b';
const CURSOR_KEYS = new RegExp(`${ESC}\\[([ABCDHF])`, 'g');

/**
 * What a key typed in the pane sends to the program: your terminal's own bytes, but the cursor
 * keys in the form the program asked for (application cursor keys: `ESC O A` for ↑), since the
 * UI doesn't pass the program's modes on to your terminal.
 */
export function keysFor(typed: string, modes: { applicationCursorKeys: boolean }): string {
  return modes.applicationCursorKeys ? typed.replace(CURSOR_KEYS, '\u001bO$1') : typed;
}

/** Pasted text as the program takes it: marked as a paste when it asked for that. */
export function pasteFor(text: string, modes: { bracketedPaste: boolean }): string {
  return modes.bracketedPaste ? `\u001b[200~${text}\u001b[201~` : text;
}
