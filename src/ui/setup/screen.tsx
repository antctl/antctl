// The Setup screen (P56): keeps what you picked, opened and scrolled, reads the facts, and takes
// your keys and mouse. The lines come from draw.ts, the moving from move.ts. It only reads.
import { Box, Text, useApp, useInput, useWindowSize, type Key } from 'ink';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { copiedText } from '../clipboard.js';
import { Lines } from '../draw-lines.js';
import { isWheel, type TerminalEvent } from '../mouse.js';
import { charsAt, markedLine, plainText, Selection, type Side } from '../select.js';
import {
  drawSetup,
  emptyLines,
  helpLines,
  listLines,
  messageLines,
  othersLines,
  setupGeometry,
} from './draw.js';
import { itemLines } from './pages.js';
import {
  clampTop,
  follow as scrollTo,
  followCursor,
  foldLine,
  isOthers,
  nameOf,
  nearLine,
  rowIds,
  rowLine,
  spotsOf,
  startLine,
  targetAt,
} from './move.js';
import type { Line } from '../model.js';
import { MODELS, SUGGEST } from './types.js';
import type {
  ClickTarget,
  DrawnLine,
  FoldId,
  OthersId,
  SetupGeometry,
  SetupItem,
  SetupList,
  SetupProps,
} from './types.js';

/** A place on the right side that a name or a step led away from. */
interface Place {
  sel: string;
  step: number | undefined;
  open: ReadonlySet<FoldId>;
  cursor: number | undefined;
  spot: number;
  rightTop: number;
  /** It was left with a click from the list's side. */
  side: 'list' | 'right';
}

/** The most places `esc` goes back through. */
const PAST_KEPT = 50;

/** All the screen keeps. */
interface State {
  list: SetupList | undefined;
  listProblem: string | undefined;
  /** The picked row's id; empty for none. */
  sel: string;
  othersOpen: ReadonlySet<OthersId>;
  /** What is known of the picked row; never of another. */
  item: SetupItem | undefined;
  itemProblem: string | undefined;
  /** The picked one was read and there was none. */
  gone: boolean;
  /** The step of the picked flow that shows in its place. */
  step: number | undefined;
  /** Where `esc` goes back to, the latest last. */
  past: Place[];
  open: ReadonlySet<FoldId>;
  side: 'list' | 'right';
  cursor: number | undefined;
  /** Which name or button of the cursor's line the keys are on. */
  spot: number;
  listTop: number;
  rightTop: number;
  help: boolean;
  helpTop: number;
}

const START: State = {
  list: undefined,
  listProblem: undefined,
  sel: '',
  othersOpen: new Set(),
  item: undefined,
  itemProblem: undefined,
  gone: false,
  step: undefined,
  past: [],
  open: new Set(),
  side: 'list',
  cursor: undefined,
  spot: 0,
  listTop: 0,
  rightTop: 0,
  help: false,
  helpTop: 0,
};

/** What a step, or a flow gone back to, starts with. */
const STEP_START = {
  open: new Set<FoldId>(),
  cursor: undefined,
  spot: 0,
  rightTop: 0,
  help: false,
} satisfies Partial<State>;

/** What a newly picked row starts with on the right. */
const FRESH = {
  item: undefined,
  itemProblem: undefined,
  gone: false,
  step: undefined,
  past: [] as Place[],
  open: new Set<FoldId>(),
  cursor: undefined,
  spot: 0,
  rightTop: 0,
  help: false,
} satisfies Partial<State>;

const problemText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What is shown, by name, for the header of a narrow window. */
function titleOf(s: State): string {
  if (s.sel === MODELS) return 'Models and plans';
  if (s.sel === SUGGEST) return 'Suggest flows';
  if (s.sel === '' || isOthers(s.sel)) return '';
  const step =
    s.item?.kind === 'flow' && s.step !== undefined ? s.item.flow.steps[s.step] : undefined;
  return `${nameOf(s.sel)}${step ? ` › step ${s.step! + 1}, ${step.id}` : ''}`;
}

/** Every line of the right side, without the help. */
function sideLines(s: State, g: SetupGeometry): DrawnLine[] {
  const width = g.right.w;
  if (s.listProblem !== undefined) return messageLines(s.listProblem, true, width);
  if (!s.list) return messageLines('Reading…', false, width);
  if (isOthers(s.sel)) return othersLines(s.list, s.sel, s.othersOpen.has(s.sel), width);
  if (s.sel === '') return emptyLines(width);
  if (s.itemProblem !== undefined) return messageLines(s.itemProblem, true, width);
  if (s.item) {
    const lines = itemLines(s.item, s.step, s.open, width);
    // In a narrow window the header has the name already.
    return g.narrow ? lines.slice(nearLine(lines, 1, 1)) : lines;
  }
  if (s.gone) return messageLines(`${nameOf(s.sel)} is no longer there.`, false, width);
  return messageLines('Reading…', false, width);
}

/** Every line of the list; in a narrow window what the right side would say when it has no rows. */
function leftLines(s: State, g: SetupGeometry): DrawnLine[] {
  if (s.list && (!g.narrow || rowIds(s.list, s.othersOpen).length > 0)) {
    return listLines(s.list, s.sel, s.othersOpen, g.list.w);
  }
  return g.narrow ? sideLines(s, g) : [];
}

/** The state held to what there is to show: the cursor on a line with text, scrolls in bounds. */
function settle(s: State, g: SetupGeometry): State {
  const right = sideLines(s, g);
  let { cursor, rightTop } = s;
  if (s.side !== 'right') cursor = undefined;
  else if (s.item && s.itemProblem === undefined && s.listProblem === undefined) {
    if (cursor === undefined) {
      rightTop = clampTop(rightTop, right.length, g.right.h);
      cursor = startLine(right, rightTop, g.right.h);
    } else cursor = nearLine(right, cursor, -1);
  }
  // The keys stay on a name of the line only while it has that many.
  const spots = cursor === undefined ? 0 : spotsOf(right[cursor]).length;
  return {
    ...s,
    cursor,
    spot: Math.max(0, Math.min(s.spot, spots - 1)),
    rightTop: clampTop(rightTop, right.length, g.right.h),
    listTop: clampTop(s.listTop, leftLines(s, g).length, g.list.h),
    helpTop: clampTop(s.helpTop, helpLines(g.right.w).length, g.right.h),
  };
}

/** The list scrolled so that the picked row shows. */
function showPick(s: State, g: SetupGeometry): State {
  const lines = leftLines(s, g);
  const at = rowLine(lines, s.sel);
  if (at === undefined) return s;
  // On the first row, what stands above it shows too.
  const top = s.list && rowIds(s.list, s.othersOpen)[0] === s.sel && at < g.list.h ? 0 : s.listTop;
  return { ...s, listTop: scrollTo(top, at, lines.length, g.list.h) };
}

/** The Setup screen, a second screen of the UI next to Work. */
export function Setup(props: SetupProps) {
  const { setup, refreshMs, mouse } = props;
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const g = setupGeometry(columns, rows);
  const small = columns < 60 || rows < 12;

  // The state lives in a ref, so keys, clicks and reads that come between two draws each see what
  // the one before did.
  const state = useRef<State>(
    props.pick === undefined ? START : { ...START, sel: props.pick, side: 'right' },
  );
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const geometry = useRef(g);
  geometry.current = g;
  const closed = useRef(false);
  /** Counts the picks: a read for an earlier one is dropped. */
  const picks = useRef(0);
  const busy = useRef(false);

  // What is selected with the mouse, and what was said when it was copied (P64).
  const said = useRef<string | undefined>(undefined);
  const sides = useRef<Side<DrawnLine[]>[]>([]);
  const clickAt = useRef<(x: number, y: number) => (() => void) | undefined>(() => undefined);
  const copyWith = useRef(props.copy);
  copyWith.current = props.copy;
  const [marking] = useState(
    () =>
      new Selection<DrawnLine[]>({
        sides: () => sides.current,
        click: (x, y) => clickAt.current(x, y),
        copy: (text) => {
          const { mark } = marking;
          void copyWith.current?.(text).then(
            (how) => {
              // Said only while it is still selected.
              if (closed.current || marking.mark !== mark) return;
              said.current = copiedText(text, how);
              redraw();
            },
            () => undefined,
          );
        },
        changed: () => {
          said.current = undefined;
          if (!closed.current) redraw();
        },
      }),
  );

  const update = useCallback((patch: Partial<State>, pick = false) => {
    if (closed.current) return;
    let next = { ...state.current, ...patch };
    if (pick) next = showPick(next, geometry.current);
    state.current = settle(next, geometry.current);
    redraw();
  }, []);

  /** Reads the picked row; the answer counts only while it is still the picked one. */
  const load = useCallback(
    async (id: string) => {
      const pick = picks.current;
      const current = (): boolean => !closed.current && pick === picks.current;
      try {
        const item = await setup.item(id);
        if (!current()) return;
        // Suggest flows counts first: once its buttons are there, the keys go to them.
        const was = state.current.item;
        const other =
          item?.kind === 'suggest' &&
          was?.kind === 'suggest' &&
          item.suggest.now.state !== was.suggest.now.state;
        update({
          item,
          itemProblem: undefined,
          gone: !item,
          ...(other ? { cursor: undefined, spot: 0 } : {}),
        });
      } catch (error) {
        if (current()) update({ itemProblem: problemText(error) });
      }
    },
    [setup, update],
  );

  /** Picks the row `id`: shown at once, folds closed, from the top. */
  const select = useCallback(
    (id: string, patch: Partial<State> = {}) => {
      const s = state.current;
      if (id === s.sel) {
        // Picked again while one of its steps shows: the flow itself.
        const top = s.step === undefined ? {} : { step: undefined, rightTop: 0, open: FRESH.open };
        return update({ past: [], ...top, ...patch }, true);
      }
      picks.current += 1;
      update({ ...FRESH, ...patch, sel: id }, true);
      if (id !== '' && !isOthers(id)) void load(id);
    },
    [load, update],
  );

  /** Goes to another item or step, and remembers where from. */
  const go = useCallback(
    (to: { id: string } | { step: number; beside: boolean }) => {
      const s = state.current;
      const { sel, step, open, cursor, spot, rightTop, side } = s;
      const here: Place = { sel, step, open, cursor, spot, rightTop, side };
      const past = [...s.past, here].slice(-PAST_KEPT);
      if ('step' in to) {
        // The buttons go beside: `esc` still leads to where the first step was opened.
        const kept = to.beside ? s.past : past;
        return update({ ...STEP_START, step: to.step, past: kept, side: 'right' });
      }
      if (to.id === sel && step === undefined) return;
      const behind: OthersId = to.id.startsWith('job:') ? 'others:job' : 'others:agent';
      const others = s.list?.others.some((row) => row.id === to.id)
        ? { othersOpen: new Set([...s.othersOpen, behind]) }
        : {};
      if (to.id === sel) return update({ ...STEP_START, step: undefined, past, side: 'right' });
      select(to.id, { past, side: 'right', ...others });
    },
    [select, update],
  );

  /** Back to the last place a name or a step led away from; false when there is none. */
  const goBack = useCallback((): boolean => {
    const s = state.current;
    const place = s.past.at(-1);
    if (!place) return false;
    const { sel, ...rest } = place;
    const past = s.past.slice(0, -1);
    if (sel === s.sel) update({ ...rest, past });
    else select(sel, { ...rest, past });
    return true;
  }, [select, update]);

  /** Reads the list and the picked row, in place. */
  const read = useCallback(async () => {
    let list: SetupList;
    try {
      list = await setup.list();
    } catch (error) {
      update({ listProblem: problemText(error) });
      return;
    }
    if (closed.current) return;
    const s = state.current;
    const ids = rowIds(list, s.othersOpen);
    const found = { list, listProblem: undefined };
    if (s.sel !== '' && ids.includes(s.sel)) {
      update(found);
      if (!isOthers(s.sel)) await load(s.sel);
      return;
    }
    // Nothing picked yet, or the picked row went: the one now in its place, else the first agent.
    const was = s.list ? rowIds(s.list, s.othersOpen).indexOf(s.sel) : -1;
    let next = was < 0 ? undefined : ids[Math.min(was, ids.length - 1)];
    const first = [...list.agents, ...list.byItself, ...list.flows, ...list.jobs][0];
    next ??= first ? first.id : '';
    select(next, found);
  }, [setup, load, select, update]);

  useEffect(() => {
    closed.current = false;
    const refresh = async (first: boolean): Promise<void> => {
      // While something is selected the screen holds still.
      if (busy.current || marking.mark) return;
      busy.current = true;
      try {
        const s = state.current;
        const failed = s.listProblem !== undefined || s.itemProblem !== undefined;
        const changed = first || (await setup.changed());
        if (!closed.current && (changed || failed)) await read();
      } catch (error) {
        update({ listProblem: problemText(error) });
      } finally {
        busy.current = false;
      }
    };
    void refresh(true);
    const timer = setInterval(() => void refresh(false), refreshMs);
    return () => {
      closed.current = true;
      marking.stop();
      clearInterval(timer);
    };
  }, [setup, refreshMs, read, update, marking]);

  // A new window size wraps the lines anew: the pick and the cursor stay in view.
  useEffect(() => {
    marking.clear();
    const s = state.current;
    const now = geometry.current;
    const right = sideLines(s, now);
    const rightTop =
      s.cursor === undefined ? s.rightTop : followCursor(right, s.rightTop, s.cursor, now.right.h);
    update({ rightTop }, true);
  }, [columns, rows, update, marking]);

  /** Opens or closes a fold; the cursor then stands on its `▸` line. */
  const toggleFold = useCallback(
    (id: FoldId) => {
      const s = state.current;
      const { right: area } = geometry.current;
      const open = new Set(s.open);
      if (!open.delete(id)) open.add(id);
      const lines = sideLines({ ...s, open }, geometry.current);
      const cursor = foldLine(lines, id) ?? 0;
      update({
        open,
        side: 'right',
        cursor,
        spot: 0,
        rightTop: followCursor(lines, s.rightTop, cursor, area.h),
      });
    },
    [update],
  );

  const toggleOthers = useCallback(
    (id: OthersId) => {
      const s = state.current;
      if (!s.list) return;
      const othersOpen = new Set(s.othersOpen);
      if (!othersOpen.delete(id)) othersOpen.add(id);
      select(id, { othersOpen, side: 'list', help: false });
    },
    [select],
  );

  /** Does what a `▸` line, a name or a step on the right side is for. */
  const follow = useCallback(
    (target: ClickTarget) => {
      if (target.kind === 'fold') toggleFold(target.id);
      else if (target.kind === 'link') go({ id: target.id });
      else if (target.kind === 'step') go({ step: target.index, beside: target.beside === true });
      else if (target.kind === 'suggest') {
        void setup.suggest(target.answer).then(
          () => load(SUGGEST),
          (error: unknown) => update({ itemProblem: problemText(error) }),
        );
      }
    },
    [toggleFold, go, setup, load, update],
  );

  /** One step back: help, where a name or step was opened, the right side, the list, Work. */
  const back = (): void => {
    const s = state.current;
    if (s.help) return update({ help: false });
    if (goBack()) return;
    if (s.side === 'right') return update({ side: 'list' }, true);
    props.onWork();
  };

  /** A key pressed, or clicked in the last line. */
  const press = (input: string, key: Partial<Key>): void => {
    if (key.ctrl && input === 'c') return exit();
    if (key.tab) return props.onWork();
    const s = state.current;
    if (key.escape) return back();
    if (key.ctrl || key.meta) return;
    if (input === 'q') return s.help ? update({ help: false }) : exit();
    if (small) return;
    if (input === '?') return update({ help: !s.help, helpTop: 0 });

    const { list: left, right: area } = geometry.current;
    const onList = !s.help && s.side === 'list';
    const height = onList ? left.h : area.h;
    const page = Math.max(1, height - 1);
    // How far the key goes, in rows or lines.
    let by: number;
    if (key.upArrow) by = -1;
    else if (key.downArrow) by = 1;
    else if (key.pageUp) by = -page;
    else if (key.pageDown) by = page;
    else if (key.home) by = -Infinity;
    else if (key.end) by = Infinity;
    else if (key.return && !s.help) {
      if (s.side === 'list') {
        if (isOthers(s.sel)) return toggleOthers(s.sel);
        // A narrow window opens the agent anew, so it starts at its top.
        const top = geometry.current.narrow ? { rightTop: 0 } : {};
        return s.sel === '' ? undefined : update({ side: 'right', ...top });
      }
      const line = s.cursor === undefined ? undefined : sideLines(s, geometry.current)[s.cursor];
      const spot = spotsOf(line)[s.spot];
      return spot ? follow(spot.target) : undefined;
    } else if ((key.leftArrow || key.rightArrow) && !s.help && s.side === 'right') {
      return update({ spot: s.spot + (key.rightArrow ? 1 : -1) });
    } else return;

    if (s.help) return update({ helpTop: s.helpTop + by });
    if (onList) {
      if (!s.list) return;
      const ids = rowIds(s.list, s.othersOpen);
      const at = ids.indexOf(s.sel);
      const next = ids[at < 0 ? 0 : Math.max(0, Math.min(at + by, ids.length - 1))];
      return next === undefined ? undefined : select(next);
    }
    const lines = sideLines(s, geometry.current);
    // With no cursor (a message only) the keys scroll.
    if (s.cursor === undefined) return update({ rightTop: s.rightTop + by });
    const dir = by < 0 ? -1 : 1;
    // After the wheel the cursor may be out of view: the keys go on from what shows.
    const from = Math.max(s.rightTop, Math.min(s.cursor, s.rightTop + area.h - 1));
    const cursor = nearLine(lines, from + by, dir);
    // Past the last line with text one way, the lines beyond it come into view.
    update({ cursor, spot: 0, rightTop: followCursor(lines, s.rightTop, cursor, area.h) });
  };
  // With text selected, `ctrl+c` copies it and `esc` only lets go of it; other keys do both (P64).
  useInput((input, key) => {
    if (marking.mark) {
      if (key.ctrl && input === 'c') return void marking.copy();
      marking.clear();
      if (key.escape) return;
    }
    press(input, key);
  });

  // The mouse listener reads what was drawn last from here.
  const screen = useRef<DrawnLine[]>([]);
  const live = useRef({ small, props, back, press });
  live.current = { small, props, back, press };
  useEffect(() => {
    if (!mouse) return;
    // What the button went down on, done when it goes up in the same place.
    clickAt.current = (x, y) => {
      const target = targetAt(screen.current, x, y);
      return target && (() => click(target));
    };
    const handle = (event: TerminalEvent): void => {
      if (event.kind !== 'mouse' || closed.current || live.current.small) return;
      const { x, button } = event.event;
      const s = state.current;
      const now = geometry.current;
      if (isWheel(button)) {
        if (button !== 'wheelUp' && button !== 'wheelDown') return;
        const by = button === 'wheelDown' ? 3 : -3;
        if (s.help) return update({ helpTop: s.helpTop + by });
        const onRight = now.narrow ? s.side === 'right' : x - 1 >= now.right.x - 1;
        return update(onRight ? { rightTop: s.rightTop + by } : { listTop: s.listTop + by });
      }
      marking.handle(event.event);
    };
    const click = (target: ClickTarget): void => {
      const now = geometry.current;
      if (target.kind !== 'row' && target.kind !== 'button') return follow(target);
      if (target.kind === 'row') {
        if (isOthers(target.id)) return toggleOthers(target.id);
        return select(target.id, {
          ...(now.narrow ? { side: 'right', rightTop: 0 } : { side: 'list' }),
          help: false,
        });
      }
      if (target.id === 'work') return live.current.props.onWork();
      if (target.id === 'waiting') return live.current.props.onWaiting();
      if (target.id === 'back') return live.current.back();
      if (target.id === 'help') return update({ help: true, helpTop: 0 });
      if (target.id === 'up') return live.current.press('', { upArrow: true });
      if (target.id === 'down') return live.current.press('', { downArrow: true });
      if (target.id === 'left') return live.current.press('', { leftArrow: true });
      if (target.id === 'right') return live.current.press('', { rightArrow: true });
      if (target.id === 'enter') return live.current.press('', { return: true });
      if (target.id === 'close') return live.current.press('q', {});
      update({ side: 'list', help: false, past: [] }, true);
    };
    return mouse.on((event) => queueMicrotask(() => handle(event)));
  }, [mouse, marking, select, follow, toggleOthers, update]);

  if (small) {
    screen.current = [];
    sides.current = [];
    return <Text>Make this window bigger (at least 60 × 12) to see your setup.</Text>;
  }

  const s = state.current;
  const { mark } = marking;
  const left = mark?.side === 'list' ? mark.view : leftLines(s, g);
  const right =
    mark?.side === 'right' ? mark.view : s.help ? helpLines(g.right.w) : sideLines(s, g);
  const marked = (lines: DrawnLine[], side: string): DrawnLine[] =>
    mark?.side !== side
      ? lines
      : lines.map((one, row) => ({ ...one, line: markedLine(one.line, row, mark) as Line }));
  const listTop = clampTop(s.listTop, left.length, g.list.h);
  const rightTop = clampTop(s.help ? s.helpTop : s.rightTop, right.length, g.right.h);
  screen.current = drawSetup({
    cols: columns,
    rows,
    name: props.name,
    facts: props.facts,
    side: s.side,
    help: s.help,
    picked: titleOf(s),
    list: marked(left, 'list'),
    listTop,
    right: marked(right, 'right'),
    rightTop,
    cursor: s.help ? undefined : s.cursor,
    spot: s.spot,
    said: said.current,
  });
  // Both sides are drawn in one line, so a column is looked up in all of it.
  const side = (id: 'list' | 'right', lines: DrawnLine[], from: number): Side<DrawnLine[]> => {
    const area = g[id];
    return {
      ...{ id, x: area.x + 1, y: area.y + 1, w: area.w, h: area.h },
      lines: lines.map((one) => one.line),
      from,
      view: lines,
      columns: id === 'list',
      columnAt: (x, y) => {
        const { from: a, to: b } = charsAt(plainText(screen.current[y - 1]?.line ?? []), x - 1);
        return { from: a - area.x, to: b - area.x };
      },
      scroll: (by) => {
        const now = state.current;
        if (id === 'list') update({ listTop: now.listTop + by });
        else if (now.help) update({ helpTop: now.helpTop + by });
        else update({ rightTop: now.rightTop + by });
      },
    };
  };
  sides.current = [
    ...(!g.narrow || (s.side === 'list' && !s.help) ? [side('list', left, listTop)] : []),
    ...(!g.narrow || s.side === 'right' || s.help ? [side('right', right, rightTop)] : []),
  ];
  return (
    <Box flexDirection="column">
      <Lines lines={screen.current.map((l) => l.line)} depth={props.depth} />
    </Box>
  );
}
