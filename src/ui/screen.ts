// A terminal's screen drawn in the main session's pane (FR-17.06; ADR-0033 point 8; P12 phase 5):
// the runs of styled cells the UI's copy of the screen gives, as text lines the renderer
// takes, coloured at the UI's depth (none with `NO_COLOR`: the renderer's level is set when
// the UI opens, src/UI/theme.ts).
import chalk, { type ChalkInstance } from 'chalk';
import type { CellColor, CellRun, CellStyle, ScreenCopy } from '../terminals/kit.js';
import { textWidth } from './lines.js';

function withColor(paint: ChalkInstance, color: CellColor, back: boolean): ChalkInstance {
  if (color.mode === 'default') return paint;
  if (color.mode === 'palette') return back ? paint.bgAnsi256(color.n) : paint.ansi256(color.n);
  const [r, g, b] = [(color.n >> 16) & 0xff, (color.n >> 8) & 0xff, color.n & 0xff];
  return back ? paint.bgRgb(r, g, b) : paint.rgb(r, g, b);
}

/** One run drawn: its colours and attributes. */
function drawRun(text: string, style: CellStyle): string {
  let paint: ChalkInstance = chalk;
  paint = withColor(paint, style.fg, false);
  paint = withColor(paint, style.bg, true);
  if (style.bold) paint = paint.bold;
  if (style.dim) paint = paint.dim;
  if (style.italic) paint = paint.italic;
  if (style.underline) paint = paint.underline;
  if (style.strike) paint = paint.strikethrough;
  if (style.inverse) paint = paint.inverse;
  const shown = style.invisible ? ' '.repeat(textWidth(text)) : text;
  return paint === chalk ? shown : paint(shown);
}

/** One row of the screen as a line of exactly `cols` columns: its runs, then spaces. */
export function screenLine(runs: readonly CellRun[], cols: number): string {
  let out = '';
  let at = 0;
  for (const run of runs) {
    out += drawRun(run.text, run.style);
    at += run.width;
  }
  return at < cols ? out + ' '.repeat(cols - at) : out;
}

/** A screen drawn in a box: its lines. */
export interface DrawnScreen {
  lines: string[];
}

/**
 * The screen copy in `cols` × `rows`: its rows around the cursor when it's taller, its left
 * columns when it's wider, padded to `rows`. With `trim`, a cursor at the start of an empty last
 * line isn't counted, so the rows end with the last line printed (a run's terminal, which only
 * prints lines).
 */
export function drawScreen(
  copy: ScreenCopy | undefined,
  cols: number,
  rows: number,
  options: { trim?: boolean } = {},
): DrawnScreen {
  const blank = ' '.repeat(Math.max(0, cols));
  if (!copy || cols < 1 || rows < 1) {
    return { lines: Array.from({ length: rows }, () => blank) };
  }
  const cursor = copy.cursor();
  const height = copy.rows;
  const end = options.trim && cursor.x === 0 && cursor.y > 0 ? cursor.y - 1 : cursor.y;
  const start = height <= rows ? 0 : Math.min(Math.max(0, end - rows + 1), height - rows);
  const runs: CellRun[][] = copy.rowsOf(start, Math.min(rows, height - start), cols);
  const lines = runs.map((row) => screenLine(row, cols));
  while (lines.length < rows) lines.push(blank);
  return { lines };
}
