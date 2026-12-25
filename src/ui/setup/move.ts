// Moving, scrolling and finding a click on the Setup screen (P56): pure functions over drawn lines.
import { MODELS, SUGGEST } from './types.js';
import type {
  ClickArea,
  ClickTarget,
  DrawnLine,
  FoldId,
  OthersId,
  SetupList,
  SetupRow,
} from './types.js';

/** Whether a row's id is that of a `▸ N more in other projects` line. */
export const isOthers = (id: string): id is OthersId => id.startsWith('others:');

/** The rows behind a `▸ N more in other projects` line. */
export const othersOf = (list: SetupList, id: OthersId): SetupRow[] =>
  list.others.filter((row) => row.id.startsWith(id.slice('others:'.length)));

/** The ids of the list's rows, top to bottom. */
export function rowIds(list: SetupList, othersOpen: ReadonlySet<OthersId>): string[] {
  const { byItself, agents, flows, jobs } = list;
  const others = (id: OthersId): string[] => {
    const rows = othersOf(list, id);
    if (rows.length === 0) return [];
    return [id, ...(othersOpen.has(id) ? rows.map((row) => row.id) : [])];
  };
  const ids = (rows: readonly SetupRow[]): string[] => rows.map((row) => row.id);
  return [
    ...ids(byItself),
    ...ids(agents),
    ...others('others:agent'),
    ...ids(flows),
    ...ids(jobs),
    ...others('others:job'),
    MODELS,
    SUGGEST,
  ];
}

/** The name in a row's id: `flow:talk` is `talk`. */
export const nameOf = (id: string): string => id.slice(id.indexOf(':') + 1);

/** What the keys can open on a line, in the order `→` goes through it. */
export const spotsOf = (line: DrawnLine | undefined): ClickArea[] =>
  (line?.areas ?? []).filter((a) => a.target.kind !== 'row' && a.target.kind !== 'button');

/** The first line of the row `id`; undefined when it isn't drawn. */
export function rowLine(lines: readonly DrawnLine[], id: string): number | undefined {
  const at = lines.findIndex((l) =>
    l.areas.some((a) => a.target.kind === 'row' && a.target.id === id),
  );
  return at < 0 ? undefined : at;
}

/** The fold a line belongs to. */
export function foldAt(line: DrawnLine | undefined): FoldId | undefined {
  for (const area of line?.areas ?? []) {
    if (area.target.kind === 'fold') return area.target.id;
  }
  return undefined;
}

/** The `▸` line of a fold: the first line that belongs to it. */
export function foldLine(lines: readonly DrawnLine[], id: FoldId): number | undefined {
  const at = lines.findIndex((l) => foldAt(l) === id);
  return at < 0 ? undefined : at;
}

/** A scroll position held between the first line and the last page. */
export function clampTop(top: number, total: number, height: number): number {
  return Math.max(0, Math.min(top, total - height));
}

/** The scroll position nearest `top` that shows line `at`. */
export function follow(top: number, at: number, total: number, height: number): number {
  return clampTop(Math.max(at - height + 1, Math.min(top, at)), total, height);
}

/** Whether a line has no text, so the cursor passes it. */
const blank = (line: DrawnLine): boolean => line.line.every((seg) => seg.t.trim() === '');

/**
 * The line with text nearest `at`, looking first the way `dir` points and then the other way; `at`
 * itself when no line has text.
 */
export function nearLine(lines: readonly DrawnLine[], at: number, dir: 1 | -1): number {
  const from = Math.max(0, Math.min(at, lines.length - 1));
  for (const way of [dir, -dir]) {
    for (let i = from; i >= 0 && i < lines.length; i += way) {
      if (!blank(lines[i]!)) return i;
    }
  }
  return from;
}

/**
 * Where the cursor starts among the `height` lines shown from `top`: the first line there that
 * opens something, else the first line with text, so entering never scrolls the start of an agent out of view.
 */
export function startLine(lines: readonly DrawnLine[], top: number, height: number): number {
  const at = lines.findIndex((l, i) => i >= top && i < top + height && spotsOf(l).length > 0);
  return at < 0 ? nearLine(lines, top, 1) : at;
}

/**
 * The scroll position that shows the cursor. On the first or last line with text, the blank lines
 * beyond it show too, as far as the cursor stays in view.
 */
export function followCursor(
  lines: readonly DrawnLine[],
  top: number,
  at: number,
  height: number,
): number {
  if (nearLine(lines, 0, 1) === at && at < height) return 0;
  if (nearLine(lines, lines.length - 1, -1) === at) {
    return follow(follow(top, lines.length - 1, lines.length, height), at, lines.length, height);
  }
  return follow(top, at, lines.length, height);
}

/**
 * What is at column `x`, line `y` of the screen, both counted from 1 as the mouse does: the narrowest
 * area there, so a name in a line that opens something is still its own.
 */
export function targetAt(
  screen: readonly DrawnLine[],
  x: number,
  y: number,
): ClickTarget | undefined {
  return screen[y - 1]?.areas
    .filter((a) => x - 1 >= a.from && x - 1 < a.to)
    .reduce<ClickArea | undefined>(
      (best, a) => (best && best.to - best.from <= a.to - a.from ? best : a),
      undefined,
    )?.target;
}
