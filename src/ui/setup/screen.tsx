// The Setup screen (P56): keeps what you picked, opened and scrolled, reads the facts, and takes
// your keys and mouse. The lines come from draw.ts, the moving from move.ts. It only reads.
import { Box, Text, useApp, useInput, useWindowSize, type Key } from 'ink';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { Lines } from '../draw-lines.js';
import { isWheel, type TerminalEvent } from '../mouse.js';
import {
  agentLines,
  drawSetup,
  emptyLines,
  helpLines,
  listLines,
  messageLines,
  othersLines,
  setupGeometry,
} from './draw.js';
import {
  agentOf,
  clampTop,
  follow,
  followCursor,
  foldAt,
  foldLine,
  nearLine,
  rowIds,
  rowLine,
  startLine,
  targetAt,
} from './move.js';
import { agentId, OTHERS } from './types.js';
import type {
  DrawnLine,
  FoldId,
  SetupAgent,
  SetupGeometry,
  SetupList,
  SetupProps,
} from './types.js';

/** All the screen keeps. */
interface State {
  list: SetupList | undefined;
  listProblem: string | undefined;
  /** The picked row's id; empty for none. */
  sel: string;
  othersOpen: boolean;
  /** The picked agent's facts; never another's. */
  agent: SetupAgent | undefined;
  agentProblem: string | undefined;
  /** The picked agent was read and there was none. */
  gone: boolean;
  open: ReadonlySet<FoldId>;
  side: 'list' | 'right';
  cursor: number | undefined;
  listTop: number;
  rightTop: number;
  help: boolean;
  helpTop: number;
}

const START: State = {
  list: undefined,
  listProblem: undefined,
  sel: '',
  othersOpen: false,
  agent: undefined,
  agentProblem: undefined,
  gone: false,
  open: new Set(),
  side: 'list',
  cursor: undefined,
  listTop: 0,
  rightTop: 0,
  help: false,
  helpTop: 0,
};

/** What a newly picked row starts with on the right. */
const FRESH = {
  agent: undefined,
  agentProblem: undefined,
  gone: false,
  open: new Set<FoldId>(),
  cursor: undefined,
  rightTop: 0,
  help: false,
} satisfies Partial<State>;

const problemText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Every line of the right side, without the help. */
function sideLines(s: State, g: SetupGeometry): DrawnLine[] {
  const width = g.right.w;
  if (s.listProblem !== undefined) return messageLines(s.listProblem, true, width);
  if (!s.list) return messageLines('Reading…', false, width);
  if (s.sel === OTHERS) return othersLines(s.list.others.length, s.othersOpen, width);
  if (s.sel === '') return emptyLines(width);
  if (s.agentProblem !== undefined) return messageLines(s.agentProblem, true, width);
  if (s.agent) {
    const lines = agentLines(s.agent, s.open, width);
    // In a narrow window the header has the name already.
    return g.narrow ? lines.slice(nearLine(lines, 1, 1)) : lines;
  }
  if (s.gone) return messageLines(`${agentOf(s.sel)!} is no longer there.`, false, width);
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
  else if (s.agent && s.agentProblem === undefined && s.listProblem === undefined) {
    if (cursor === undefined) {
      rightTop = clampTop(rightTop, right.length, g.right.h);
      cursor = startLine(right, rightTop, g.right.h);
    } else cursor = nearLine(right, cursor, -1);
  }
  return {
    ...s,
    cursor,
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
  return { ...s, listTop: follow(top, at, lines.length, g.list.h) };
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
  const state = useRef(START);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const geometry = useRef(g);
  geometry.current = g;
  const closed = useRef(false);
  /** Counts the picks: a read for an earlier one is dropped. */
  const picks = useRef(0);
  const busy = useRef(false);

  const update = useCallback((patch: Partial<State>, pick = false) => {
    if (closed.current) return;
    let next = { ...state.current, ...patch };
    if (pick) next = showPick(next, geometry.current);
    state.current = settle(next, geometry.current);
    redraw();
  }, []);

  /** Reads the picked agent; the answer counts only while it is still the picked one. */
  const load = useCallback(
    async (name: string) => {
      const pick = picks.current;
      const current = (): boolean => !closed.current && pick === picks.current;
      try {
        const agent = await setup.agent(name);
        if (current()) update({ agent, agentProblem: undefined, gone: !agent });
      } catch (error) {
        if (current()) update({ agentProblem: problemText(error) });
      }
    },
    [setup, update],
  );

  /** Picks the row `id`: shown at once, folds closed, from the top. */
  const select = useCallback(
    (id: string, patch: Partial<State> = {}) => {
      if (id === state.current.sel) return update(patch, true);
      picks.current += 1;
      update({ ...FRESH, ...patch, sel: id }, true);
      const name = agentOf(id);
      if (name !== undefined) void load(name);
    },
    [load, update],
  );

  /** Reads the list and the picked agent, in place. */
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
      const name = agentOf(s.sel);
      if (name !== undefined) await load(name);
      return;
    }
    // Nothing picked yet, or the picked row went: the one now in its place, else the first agent.
    const was = s.list ? rowIds(s.list, s.othersOpen).indexOf(s.sel) : -1;
    let next = was < 0 ? undefined : ids[Math.min(was, ids.length - 1)];
    next ??= list.here[0] ? agentId(list.here[0].name) : '';
    select(next, found);
  }, [setup, load, select, update]);

  useEffect(() => {
    closed.current = false;
    const refresh = async (first: boolean): Promise<void> => {
      if (busy.current) return;
      busy.current = true;
      try {
        const s = state.current;
        const failed = s.listProblem !== undefined || s.agentProblem !== undefined;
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
      clearInterval(timer);
    };
  }, [setup, refreshMs, read, update]);

  // A new window size wraps the lines anew: the pick and the cursor stay in view.
  useEffect(() => {
    const s = state.current;
    const now = geometry.current;
    const right = sideLines(s, now);
    const rightTop =
      s.cursor === undefined ? s.rightTop : followCursor(right, s.rightTop, s.cursor, now.right.h);
    update({ rightTop }, true);
  }, [columns, rows, update]);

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
        rightTop: followCursor(lines, s.rightTop, cursor, area.h),
      });
    },
    [update],
  );

  const toggleOthers = useCallback(() => {
    const s = state.current;
    if (!s.list) return;
    const othersOpen = !s.othersOpen;
    select(OTHERS, { othersOpen, side: 'list', help: false });
  }, [select]);

  /** One step back: help, the right side, the list, Work. */
  const back = (): void => {
    const s = state.current;
    if (s.help) return update({ help: false });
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
        if (s.sel === OTHERS) return toggleOthers();
        // A narrow window opens the agent anew, so it starts at its top.
        const top = geometry.current.narrow ? { rightTop: 0 } : {};
        return s.sel === '' ? undefined : update({ side: 'right', ...top });
      }
      const fold =
        s.cursor === undefined ? undefined : foldAt(sideLines(s, geometry.current)[s.cursor]);
      return fold === undefined ? undefined : toggleFold(fold);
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
    update({ cursor, rightTop: followCursor(lines, s.rightTop, cursor, area.h) });
  };
  useInput(press);

  // The mouse listener reads what was drawn last from here.
  const screen = useRef<DrawnLine[]>([]);
  const live = useRef({ small, props, back, press });
  live.current = { small, props, back, press };
  useEffect(() => {
    if (!mouse) return;
    const handle = (event: TerminalEvent): void => {
      if (event.kind !== 'mouse' || closed.current || live.current.small) return;
      const { x, y, button, action } = event.event;
      const s = state.current;
      const now = geometry.current;
      if (isWheel(button)) {
        if (button !== 'wheelUp' && button !== 'wheelDown') return;
        const by = button === 'wheelDown' ? 3 : -3;
        if (s.help) return update({ helpTop: s.helpTop + by });
        const onRight = now.narrow ? s.side === 'right' : x - 1 >= now.right.x - 1;
        return update(onRight ? { rightTop: s.rightTop + by } : { listTop: s.listTop + by });
      }
      if (button !== 'left' || action !== 'press') return;
      const target = targetAt(screen.current, x, y);
      if (!target) return;
      if (target.kind === 'fold') return toggleFold(target.id);
      if (target.kind === 'row') {
        if (target.id === OTHERS) return toggleOthers();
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
      if (target.id === 'enter') return live.current.press('', { return: true });
      if (target.id === 'close') return live.current.press('q', {});
      update({ side: 'list', help: false }, true);
    };
    return mouse.on((event) => queueMicrotask(() => handle(event)));
  }, [mouse, select, toggleFold, toggleOthers, update]);

  if (small) {
    screen.current = [];
    return <Text>Make this window bigger (at least 60 × 12) to see your setup.</Text>;
  }

  const s = state.current;
  const left = leftLines(s, g);
  const right = s.help ? helpLines(g.right.w) : sideLines(s, g);
  screen.current = drawSetup({
    cols: columns,
    rows,
    name: props.name,
    facts: props.facts,
    side: s.side,
    help: s.help,
    picked: agentOf(s.sel) ?? '',
    list: left,
    listTop: clampTop(s.listTop, left.length, g.list.h),
    right,
    rightTop: clampTop(s.help ? s.helpTop : s.rightTop, right.length, g.right.h),
    cursor: s.help ? undefined : s.cursor,
  });
  return (
    <Box flexDirection="column">
      <Lines lines={screen.current.map((l) => l.line)} depth={props.depth} />
    </Box>
  );
}
