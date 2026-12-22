// The UI's frame (P38 point 6; DESIGN A10 "The UI"; FR-17), drawn with Ink: a header, the tree on the
// left (every row carries its own history, P43), the selected item itself on the right (its terminal
// or log, a command's output, a question, a run), and a key bar. Below 100 columns the tree stacks
// above the right side. Everything shown comes from
// src/ui/model.ts as lines of coloured pieces; this file keeps the state, the keys and the mouse,
// and draws.
import { Box, render, Text, useApp, useInput, useWindowSize, type Instance } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { TreeData, TreeNode } from '../tree/build.js';
import type { Timeline } from '../tree/timeline.js';
import { shortId } from '../cli/ids.js';
import { LOGO_LINES } from '../logo.js';
import { COMMAND, WORDMARK } from '../name.js';
import { tokensText } from '../scorecard/tokens.js';
import { selectedToneColor, selectionColor, toneColor, type ColorDepth } from './color.js';
import { fitLine, lineWidth, pad, titleLine } from './lines.js';
import {
  HELP_LINES,
  GROUP_LABEL,
  askerOf,
  below,
  edgeSelect,
  clockText,
  durationText,
  spanClock,
  folderName,
  foldKey,
  geometry,
  headerFacts,
  hiddenScope,
  hideKey,
  isLive,
  keyHints,
  lookOf,
  answerIn,
  moveSelect,
  PAGE,
  pageSelect,
  rootSummary,
  rowName,
  rowsOf,
  rowTitle,
  startedBy,
  STATE_WORDS,
  stopScope,
  type Geometry,
  type Line,
  type Row,
  type Seg,
  type Tone,
} from './model.js';
import { arrowCol, layoutTree, lastTop, rowAtLine, topFor, treeLines } from './tree-lines.js';
import type { HiddenStore } from './hidden.js';
import { isWheel, type UiMouse, type TerminalEvent } from './mouse.js';
import type { UiSource, Watch } from './source.js';

export interface UiProps {
  source: UiSource;
  folder: string;
  depth: ColorDepth;
  mouse?: UiMouse | undefined;
  refreshMs: number;
  /** Called with the tree each time it is read (the status report to Herdr). */
  onData?: (data: TreeData) => void;
  /** Where the hidden rows are kept between runs (P40); without it they are forgotten at close. */
  hidden?: HiddenStore | undefined;
}

/** Whether a project holds the folder (P50 point 10): its name when it isn't the folder's own. */
function projectWords(data: TreeData | undefined, folder: string): Line {
  if (!data || data.project === undefined) return [];
  if (data.project === null) return [{ t: '  no project', tone: 'dim' }];
  if (data.project === folderName(folder)) return [];
  return [{ t: `  project ${data.project}`, tone: 'dim' }];
}

function headerLine(
  data: TreeData | undefined,
  folder: string,
  now: Date,
  width: number,
  daemon: boolean | undefined,
  update?: string,
): Line {
  const left: Line = [
    { t: WORDMARK[0], tone: 'text', bold: true },
    { t: WORDMARK[1], tone: 'brand', bold: true },
    { t: '  ' },
    { t: folderName(folder), bold: true },
    ...projectWords(data, folder),
    { t: `  ${folder}`, tone: 'dim' },
  ];
  if (!data) return fitLine(left, width);
  const f = headerFacts(data);
  // `N working` is what really runs; `N wait for you` what needs you now, answered in the session each
  // went to (P41 point 1, P42 point 3, P46 point 3).
  const right: Line = [
    f.open > 0
      ? { t: `◆ ${f.open} session${f.open === 1 ? '' : 's'} open`, tone: 'this' }
      : { t: '◇ no session open', tone: 'dim' },
    ...(daemon === false ? [{ t: '  ⚠ background helper stopped', tone: 'bad' as const }] : []),
    { t: '  ' },
    { t: `${f.working} working${f.queued > 0 ? ` · ${f.queued} queued` : ''}`, tone: 'run' },
    { t: '  ' },
    {
      t: `${f.waiting} wait for you${f.waiting > 0 ? ' · answer in the session named on each' : ''}`,
      tone: f.waiting > 0 ? 'wait' : 'muted',
    },
    { t: `  ${tokensText(f.tokens)} tokens`, tone: 'muted' },
    ...(update === undefined ? [] : [{ t: `  update: ${update}`, tone: 'muted' as const }]),
    { t: `  ${clockText(now.toISOString())}`, tone: 'dim' },
  ];
  const room = width - lineWidth(right) - 1;
  return fitLine([...fitLine(left, Math.max(0, room)), { t: ' ' }, ...right], width);
}

function keyLine(
  zoom: boolean,
  canStop: boolean,
  width: number,
  hiddenCount = 0,
  selectedHidden = false,
): Line {
  const hints = keyHints(zoom, canStop, hiddenCount, selectedHidden);
  const one = (h: { key: string; label: string }): Line => [
    { t: h.key, tone: 'accent', bold: true },
    { t: ` ${h.label}  `, tone: 'muted' },
  ];
  const left = hints.filter((h) => h.right !== true).flatMap(one);
  const right = hints.filter((h) => h.right === true).flatMap(one);
  const gap = Math.max(1, width - lineWidth(left) - lineWidth(right));
  return fitLine([...left, { t: ' '.repeat(gap) }, ...right], width);
}

/** A readable event line's tone: a tool call, a result, a failure, how the turn ended. */
function logTone(text: string): Tone | undefined {
  if (text.startsWith('→ ')) return 'accent';
  if (text.startsWith('  ✗ ') || text.startsWith('✗ ')) return 'bad';
  if (text.startsWith('  ← ') || text.startsWith('● ')) return 'dim';
  if (text.startsWith('✓ ')) return 'ok';
  return undefined;
}

/** The log of an agent's run as terminal lines: errors in red, tool calls and results marked. */
function logLines(lines: readonly string[], width: number): Line[] {
  return lines.flatMap((raw) => {
    const bad = raw.startsWith('! ');
    const text = bad ? raw.slice(2) : raw;
    const tone = bad ? 'bad' : logTone(text);
    // Wrapped, never cut (the owner reads the whole chat): the next lines keep the line's indent
    // and two more spaces, so a wrapped action still reads as one.
    const indent = /^\s*/.exec(text)![0];
    const body = text.slice(indent.length);
    // A tab takes more than one column, and a very deep indent leaves no room for the words.
    const lead = indent.replace(/\t/g, '  ').slice(0, Math.max(0, width - 10));
    if (body === '') return [[{ t: '' }]];
    return wrap(body, Math.max(10, width - lead.length), '  ').map((part): Line => [
      tone ? { t: lead + part, tone } : { t: lead + part },
    ]);
  });
}

/** What a watch says while it is being read (P43). */
const READING = 'Reading…';
/** How long a selection rests before its terminal or log is read, so holding the arrows stays instant. */
const READ_DELAY_MS = 120;

interface LiveBody {
  /** Plain lines, or ANSI strings from the terminal's screen. */
  rows: (Line | string)[];
  /** Lines taller than the pane, scrolled with PgUp/PgDn from their top or their end (P43). */
  scroll?: { lines: Line[]; anchor: 'top' | 'bottom' };
  foot: Line;
  head: Line[];
}

const blank = (width: number): Line => [{ t: ' '.repeat(width) }];

/** A piece's colour: its tone, or on the selection the tone that reads on its background (P42). */
const segColor = (seg: Seg, depth: ColorDepth): string | undefined =>
  seg.selected
    ? selectedToneColor(seg.tone ?? 'text', depth)
    : toneColor(seg.tone ?? 'text', depth);

function Lines({ lines, depth }: { lines: readonly (Line | string)[]; depth: ColorDepth }) {
  return (
    <>
      {lines.map((line, i) =>
        typeof line === 'string' ? (
          <Text key={i} wrap="truncate">
            {line}
          </Text>
        ) : (
          <Text key={i} wrap="truncate">
            {line.map((seg, j) => (
              <Text
                key={j}
                {...(segColor(seg, depth) !== undefined ? { color: segColor(seg, depth)! } : {})}
                {...(seg.selected && selectionColor(depth) !== undefined
                  ? { backgroundColor: selectionColor(depth)! }
                  : {})}
                {...(seg.bold ? { bold: true } : {})}
              >
                {seg.t}
              </Text>
            ))}
          </Text>
        ),
      )}
    </>
  );
}

/** What fits in the box of a pane: exactly `height` lines. */
function fill<T>(lines: readonly T[], height: number, empty: T): T[] {
  const out = lines.slice(0, Math.max(0, height));
  while (out.length < height) out.push(empty);
  return out;
}

export function Ui(props: UiProps) {
  const { source, depth } = props;
  const { exit } = useApp();
  const { columns, rows: screenRows } = useWindowSize();
  const [data, setData] = useState<TreeData | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [sel, setSel] = useState('');
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  // The rows hidden (P40), kept per folder; the button shows them again, dim.
  const [hide, setHide] = useState<ReadonlySet<string>>(() => new Set(props.hidden?.load() ?? []));
  const [showHidden, setShowHidden] = useState(false);
  // What a `cmd` step printed into a file, read when the step is selected (P40 point 4); no text
  // when it has no file.
  const [output, setOutput] = useState<{ id: string; text: string | undefined } | undefined>(
    undefined,
  );
  // What the selected `cmd` step has printed while it runs.
  const [printing, setPrinting] = useState<{ id: string; text: string } | undefined>(undefined);
  const [zoom, setZoom] = useState(false);
  const [confirm, setConfirm] = useState<string | undefined>(undefined);
  const [help, setHelp] = useState(false);
  // How many pages of older roots the tree shows besides the first (P45), per UI session.
  const [pages, setPages] = useState(0);
  const [note, setNote] = useState<string | undefined>(undefined);
  const [watched, setWatched] = useState<{ key: string; watch: Watch } | undefined>(undefined);
  const [top, setTop] = useState(0);
  const [now, setNow] = useState(new Date());
  // Whether the background helper runs (the header says so when it doesn't), and the timeline of the
  // selected item, read when it is selected (P41 points 5 to 7).
  const [daemon, setDaemon] = useState<boolean | undefined>(undefined);
  // A newer antctl on npm, shown muted in the header (P53).
  const [update, setUpdate] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<Timeline | undefined>(undefined);
  // How far the right side is scrolled from where it starts (its top, or the end of a log), and the
  // bounds that hold for what it shows now.
  const [scroll, setScroll] = useState(0);
  const bounds = useRef({ min: 0, max: 0, page: 1 });
  const screen = useSyncExternalStore(source.screen.subscribe, source.screen.get);

  const treeRows = useMemo(
    () => (data ? rowsOf(data, folded, hide, showHidden, PAGE * (1 + pages)) : []),
    [data, folded, hide, showHidden, pages],
  );
  const g: Geometry = useMemo(
    () => geometry(columns, screenRows, zoom),
    [columns, screenRows, zoom],
  );
  // Each row's lines at this width: a row that doesn't fit takes two (P41 point 3).
  const layout = useMemo(
    () => (data ? layoutTree(data, treeRows, g.tree.w) : undefined),
    [data, treeRows, g.tree.w],
  );
  const node: TreeNode | undefined = data?.nodes.find((n) => n.id === sel);
  const hiddenTops = useMemo(() => (data ? hiddenScope(data, hide).tops.length : 0), [data, hide]);

  // What starts folded does so the first time it shows: other roots, done groups, runs of a flow
  // group (P41 point 2). The person's folding after that is kept.
  const seenFold = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    const fresh = rowsOf(data, new Set())
      .filter((r) => r.foldByDefault === true && !seenFold.current.has(r.id))
      .map((r) => r.id);
    if (fresh.length === 0) return;
    fresh.forEach((id) => seenFold.current.add(id));
    setFolded((f) => new Set([...f, ...fresh]));
  }, [data]);

  // The tree is read again when the ledger moved, and every `refresh_seconds` either way.
  // A read asked for while one runs is done right after it, so no change is ever skipped.
  const reading = useRef(false);
  const again = useRef(false);
  const onData = useRef(props.onData);
  onData.current = props.onData;
  const readAgain = useCallback(async () => {
    if (reading.current) {
      again.current = true;
      return;
    }
    reading.current = true;
    try {
      do {
        again.current = false;
        const next = await source.read();
        void source.daemon?.().then(setDaemon, () => undefined);
        void source.update?.().then(setUpdate, () => undefined);
        setData(next);
        setProblem(undefined);
        onData.current?.(next);
      } while (again.current);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      reading.current = false;
    }
  }, [source]);
  useEffect(() => {
    const clock = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(clock);
  }, []);
  // The ledger's end is checked four times a second: a change shows within about a quarter second.
  useEffect(() => {
    let last = -1;
    let readAt = 0;
    let stopped = false;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const at = await source.signal();
        if (at !== last || Date.now() - readAt >= props.refreshMs) {
          last = at;
          readAt = Date.now();
          await readAgain();
        }
      } catch {
        // The next tick tries again.
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 250);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [source, readAgain, props.refreshMs]);

  // The selected agent's terminal or log (P43): read after the selection rests a moment and given
  // up when it moves on, so holding the arrows stays instant. The terminal follows beside the tree
  // and full size alike. A run, a `you` step and a `cmd` step have no terminal (P40 point 4).
  const watchKey = node ? `${node.id}|${node.run ?? ''}|${node.state}` : '';
  const followed = useRef('');
  useEffect(() => {
    if (followed.current !== watchKey) {
      source.screen.follow(undefined);
      followed.current = '';
    }
    if (!node || !hasTerminal(node)) return;
    let current = true;
    const timer = setTimeout(() => {
      void source.watch(node).then(
        (next) => {
          if (!current) return;
          setWatched({ key: watchKey, watch: next });
          source.screen.follow(next.kind === 'terminal' ? next.target : undefined);
          followed.current = watchKey;
        },
        (error: unknown) => {
          if (!current) return;
          source.screen.follow(undefined);
          setWatched({
            key: watchKey,
            watch: { kind: 'none', why: error instanceof Error ? error.message : String(error) },
          });
        },
      );
    }, READ_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // The agent's id, run and state decide what to show; a log is read again as the tree is.
  }, [watchKey, data?.now]);
  const watch: Watch = watched?.key === watchKey ? watched.watch : { kind: 'none', why: READING };

  // The detail of the selected item (inputs, answers, questions), read lazily and, like the
  // terminal, after the selection rests (P41 point 7, P43).
  const timelineId = node === undefined ? '' : node.id;
  useEffect(() => {
    setScroll(0);
  }, [sel]);
  useEffect(() => {
    let current = true;
    if (node === undefined || !source.timeline || data === undefined) {
      setDetail(undefined);
      return;
    }
    const kids = data.nodes.filter((n) => n.parent === node.id);
    const holdId = node.kind === 'flow-run' ? node.flow?.question : null;
    const hold = holdId ? (data.questions.find((q) => q.id === holdId)?.text ?? null) : null;
    const timer = setTimeout(() => {
      void source.timeline!(node, kids, hold).then(
        (next) => current && setDetail(next),
        () => current && setDetail(undefined),
      );
    }, READ_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [timelineId, data?.now, source]);

  // The file a `cmd` step's output is in, read once and again when the step's state changes: the
  // one kept for it, else its output that is a file.
  const outFile = node?.flow?.outputFile ?? null;
  const outPath = node?.path ?? '';
  const outState = node?.state;
  const cmdId = node?.flow?.command != null ? node.id : '';
  useEffect(() => {
    if (cmdId === '' || node === undefined || outState === 'working') {
      setOutput(undefined);
      return;
    }
    let current = true;
    const read = async (): Promise<string | undefined> => {
      const kept = await source.keptOutput?.(node).catch(() => undefined);
      if (kept !== undefined || outFile === null || !source.output) return kept;
      return source.output(outFile, outPath).catch(() => `can't read ${outFile}`);
    };
    void read().then(
      (text) => current && setOutput({ id: cmdId, text }),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [cmdId, outFile, outPath, outState, source]);

  // A running `cmd` step's output so far, read at once and then every second, from its own file.
  // The last text stays when the step ends, until its whole output is read.
  const runningCmd = node?.flow?.command != null && node.state === 'working' ? node.id : '';
  useEffect(() => {
    setPrinting(undefined);
  }, [sel]);
  useEffect(() => {
    if (runningCmd === '' || node === undefined || !source.liveOutput) return;
    let current = true;
    setPrinting(undefined);
    const read = (): void => {
      void source.liveOutput!(node).then(
        (text) => {
          // The file goes just before the step is seen to have ended: what was read stays.
          if (current && text !== undefined) setPrinting({ id: runningCmd, text });
        },
        () => undefined,
      );
    };
    read();
    const timer = setInterval(read, 1000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [runningCmd, source]);

  // Keeps the selection in the tree window and off a row that went (a folded branch).
  // A tree scrolled with the wheel stays where it is until the selection moves.
  const heights = layout?.heights ?? [];
  const shownSel = useRef(sel);
  useEffect(() => {
    if (!data) return;
    if (!treeRows.some((r) => r.id === sel)) setSel(treeRows[0]?.id ?? '');
    const moved = shownSel.current !== sel;
    shownSel.current = sel;
    setTop((t) =>
      moved
        ? topFor(
            heights,
            t,
            treeRows.findIndex((r) => r.id === sel),
            g.tree.h,
          )
        : Math.max(0, Math.min(t, lastTop(heights, g.tree.h))),
    );
  }, [data, treeRows, sel, g.tree.h, layout]);
  const scrollTree = useCallback(
    (by: number) => setTop((t) => Math.max(0, Math.min(t + by, lastTop(heights, g.tree.h)))),
    [heights, g.tree.h],
  );
  // PgUp and PgDn move the right side, never past its first or last line (P43).
  const scrollSide = useCallback(
    (by: number) =>
      setScroll((o) => {
        // What is shown may have changed its end since the last scroll: count from what is seen.
        const { min, max } = bounds.current;
        const within = (n: number): number => Math.max(min, Math.min(max, n));
        return within(within(o) + by);
      }),
    [],
  );

  // Shows the next page of older roots in place and selects the first one shown (P45).
  const showMore = useCallback(() => {
    if (!data) return;
    const have = new Set(treeRows.map((r) => r.id));
    const next = rowsOf(data, folded, hide, showHidden, PAGE * (2 + pages));
    const first = next.find((r) => r.root !== undefined && !have.has(r.id));
    setPages((p) => p + 1);
    if (first) setSel(first.id);
  }, [data, treeRows, folded, hide, showHidden, pages]);
  const select = useCallback((id: string) => {
    setSel(id);
    setConfirm(undefined);
    setNote(undefined);
  }, []);
  // Hides the row with all under it, or shows it again; the ids are kept for the next run.
  const toggleHide = useCallback(() => {
    if (!data) return;
    const next = hideKey(data, hide, sel);
    if (next.note !== undefined) return setNote(next.note);
    // Ids of rows that are gone are dropped.
    const known = new Set([...data.nodes.map((n) => n.id), ...data.roots.map((r) => r.id)]);
    const kept = new Set([...next.hidden].filter((id) => known.has(id)));
    setHide(kept);
    props.hidden?.save([...kept]);
    select(next.select);
  }, [data, hide, sel, select, props.hidden]);
  const askStop = useCallback(() => {
    if (data && stopScope(data, sel)) setConfirm(sel);
    else if (
      treeRows.find((r) => r.id === sel)?.group ||
      treeRows.find((r) => r.id === sel)?.flowGroup
    ) {
      setNote('Stop works on an agent or a flow run, not on a group: pick one under it.');
    }
  }, [data, sel, treeRows]);
  const doStop = useCallback(() => {
    const id = confirm;
    setConfirm(undefined);
    if (id === undefined) return;
    // A flow run stops as `${COMMAND} flow stop <run>` does (P41 point 6).
    const run = data?.nodes.find((n) => n.id === id);
    const stopping =
      run?.kind === 'flow-run' && source.stopFlow ? source.stopFlow(id) : source.stop(id);
    void stopping.then(
      () => {
        setNote('Stopped.');
        void readAgain();
      },
      (error: unknown) => setNote(error instanceof Error ? error.message : String(error)),
    );
  }, [confirm, source, readAgain, data]);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return exit();
    if (confirm !== undefined) {
      if (input === 'y') return doStop();
      if (input === 'n' || key.escape) return setConfirm(undefined);
      return;
    }
    if (help) {
      if (key.escape || input === '?' || input === 'q') setHelp(false);
      return;
    }
    if (key.downArrow) return select(moveSelect(treeRows, sel, 1));
    if (key.upArrow) return select(moveSelect(treeRows, sel, -1));
    // P45: PgUp and PgDn page the tree (the full-size view, once opened); [ and ] scroll the right side.
    if (key.pageUp || key.pageDown) {
      if (zoom) return scrollSide((key.pageUp ? -1 : 1) * bounds.current.page);
      return select(pageSelect(treeRows, heights, sel, g.tree.h, key.pageDown));
    }
    if (input === '[') return scrollSide(-bounds.current.page);
    if (input === ']') return scrollSide(bounds.current.page);
    if (key.home || input === 'g') return select(edgeSelect(treeRows, false));
    if (key.end || input === 'G') return select(edgeSelect(treeRows, true));
    if (key.rightArrow && treeRows.find((r) => r.id === sel)?.pager) return showMore();
    if (key.leftArrow || key.rightArrow) {
      const next = foldKey(treeRows, folded, sel, key.rightArrow);
      setFolded(next.folded);
      return select(next.select);
    }
    if (key.return) {
      if (treeRows.find((r) => r.id === sel)?.pager) return showMore();
      // A group row has nothing to show full size.
      const at = treeRows.find((r) => r.id === sel);
      if (at?.group || at?.flowGroup)
        return setNote('Pick an agent or a step to see its terminal.');
      // A run has nothing to show full size: its whole view is on the right already.
      if (at?.node?.kind === 'flow-run') return;
      return setZoom((z) => !z);
    }
    if (key.escape) return setZoom(false);
    if (input === 's') return askStop();
    if (input === 'x') return toggleHide();
    if (input === 'X') return setShowHidden((v) => !v);
    if (input === '?') return setHelp(true);
    if (input === 'q') return exit();
  });

  // The mouse: a click on a row selects it, on a group or an arrow folds it; on Stop asks to stop; the
  // wheel scrolls the tree or the right side, whichever is under it.
  const live = useRef({
    g,
    treeRows,
    top,
    sel,
    zoom,
    data,
    scrollTree,
    heights,
    scrollSide,
    showMore,
  });
  live.current = {
    g,
    treeRows,
    top,
    sel,
    zoom,
    data,
    scrollTree,
    heights,
    scrollSide,
    showMore,
  };
  const toggleFold = useCallback((id: string) => {
    setFolded((f) => {
      const next = new Set(f);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  useEffect(() => {
    const mouse = props.mouse;
    if (!mouse) return;
    const handle = (event: TerminalEvent): void => {
      if (event.kind !== 'mouse') return;
      const { x, y, button, action } = event.event;
      const c = live.current;
      if (isWheel(button)) {
        if (c.zoom) return;
        const by = button === 'wheelDown' ? 3 : -3;
        const onSide = c.g.stacked ? y >= c.g.live.y : x > c.g.tree.w;
        if (onSide) c.scrollSide(by);
        else c.scrollTree(by);
        return;
      }
      if (button !== 'left' || action !== 'press') return;
      if (!c.zoom && x >= c.g.tree.x && x < c.g.tree.x + c.g.tree.w) {
        const at = y - c.g.tree.y;
        if (at >= 0 && at < c.g.tree.h) {
          // A row may take two lines: the lines map to their row by the rows' heights.
          const found = rowAtLine(c.heights, c.top, at);
          const row = found === undefined ? undefined : c.treeRows[found];
          if (row?.section === 'hidden') setShowHidden((v) => !v);
          else if (row?.pager) c.showMore();
          else if (row && row.note === undefined) {
            const arrow = c.g.tree.x + arrowCol(row);
            if (row.group || row.flowGroup || (row.kids > 0 && x >= arrow && x <= arrow + 1)) {
              toggleFold(row.id);
            }
            select(row.id);
          }
          return;
        }
      }
      // The footer's Stop sits at the right of the terminal's last line.
      const footY = c.g.live.y + c.g.live.h - 1;
      if (y === footY && x >= c.g.live.x + c.g.live.w - 12) askStop();
    };
    return mouse.on((event) => queueMicrotask(() => handle(event)));
  }, [props.mouse, select, askStop, toggleFold]);

  if (columns < 60 || screenRows < 12) {
    return <Text>Make this window bigger (at least 60 × 12) to see the agents.</Text>;
  }
  if (!data) {
    return (
      <Box flexDirection="column">
        <Lines
          lines={[headerLine(undefined, props.folder, now, columns, undefined)]}
          depth={depth}
        />
        {/* The ant mark while the first read runs (P37), when the window has room for it. */}
        {screenRows >= 12 + LOGO_LINES.length ? (
          <Box flexDirection="column" marginY={1} marginLeft={2}>
            <Lines lines={LOGO_LINES.map((t) => [{ t, tone: 'brand' as const }])} depth={depth} />
          </Box>
        ) : null}
        <Text>{problem ?? 'Reading what the agents are doing…'}</Text>
      </Box>
    );
  }

  const stop = stopScope(data, sel);
  const body = zoom ? undefined : (
    <Box flexDirection="column" width={g.tree.w}>
      <Lines
        lines={[
          titleLine('Tree', '', g.tree.w),
          ...fill(
            treeLines(data, treeRows, sel, g.tree.w, g.tree.h, top, layout),
            g.tree.h,
            blank(g.tree.w),
          ),
        ]}
        depth={depth}
      />
    </Box>
  );

  const padLeft1 = !zoom && !g.stacked;
  const liveW = g.live.w - (padLeft1 ? 1 : 0);
  const liveBody = liveOf({
    data,
    node,
    row: treeRows.find((r) => r.id === sel),
    sel,
    watch,
    screen: source.screen,
    screenView: screen.view,
    confirm,
    stop,
    note,
    output: output !== undefined && output.id === node?.id ? output.text : undefined,
    reading:
      (outFile !== null || source.keptOutput !== undefined) &&
      (output === undefined || output.id !== node?.id),
    printing: printing !== undefined && printing.id === node?.id ? printing.text : undefined,
    now: now.toISOString(),
    detail,
    width: liveW,
    height: g.live.h,
    depth,
  });

  // The right side is the selected item itself (P43); Enter shows it full size. What is taller than
  // the pane scrolls from its top (a run, a question), or from its end (a log).
  const room = Math.max(1, g.live.h - liveBody.head.length - 1);
  let rows: (Line | string)[] = liveBody.rows;
  // A page keeps one line of the last one in view.
  const page = Math.max(1, room - 1);
  if (liveBody.scroll !== undefined) {
    const lines = liveBody.scroll.lines.map((line) => fitLine(line, liveW));
    const most = Math.max(0, lines.length - room);
    const base = liveBody.scroll.anchor === 'bottom' ? most : 0;
    bounds.current = { min: -base, max: most - base, page };
    const from = Math.max(0, Math.min(most, base + scroll));
    rows = fill(lines.slice(from, from + room), room, blank(liveW));
  } else {
    bounds.current = { min: 0, max: 0, page };
    rows = fill(rows, room, blank(liveW));
  }
  const shown: (Line | string)[] = [...liveBody.head, ...rows, liveBody.foot];
  const overlay = help ? helpLines(liveW, g.live.h) : undefined;
  const right = (
    <Box flexDirection="column" width={g.live.w} height={g.live.h} paddingLeft={padLeft1 ? 1 : 0}>
      <Lines lines={overlay ?? shown} depth={depth} />
    </Box>
  );

  const divider = (
    <Box flexDirection="column" width={1} height={g.live.h}>
      <Lines
        lines={Array.from({ length: g.live.h }, () => [{ t: '│', tone: 'dim' } as Seg])}
        depth={depth}
      />
    </Box>
  );

  return (
    <Box flexDirection="column" width={columns} height={screenRows}>
      <Lines lines={[headerLine(data, props.folder, now, columns, daemon, update)]} depth={depth} />
      {zoom ? (
        right
      ) : g.stacked ? (
        <Box flexDirection="column">
          {body}
          {right}
        </Box>
      ) : (
        <Box flexDirection="row">
          {body}
          {divider}
          {right}
        </Box>
      )}
      <Lines
        lines={[
          keyLine(
            zoom,
            stop !== undefined,
            columns,
            hiddenTops,
            treeRows.find((r) => r.id === sel)?.hidden === true,
          ),
        ]}
        depth={depth}
      />
    </Box>
  );
}

function helpLines(width: number, height: number): Line[] {
  const lines: Line[] = [
    [{ t: 'antctl UI', tone: 'accent', bold: true }],
    [
      {
        t: 'It shows who is working under your sessions, what each agent is doing, and what',
        tone: 'text',
      },
    ],
    [
      {
        t: 'has happened. You only watch here; you talk to agents through your sessions.',
        tone: 'text',
      },
    ],
    [{ t: ' ' }],
    ...STATE_WORDS.map(({ icon, word, tone, means }): Line => [
      { t: `${icon} `, tone, bold: tone === 'wait' },
      { t: pad(word, 8), tone },
      { t: means, tone: 'muted' },
    ]),
    [
      {
        t: '◆ ◇  a session: open (◆, green) or closed (◇); the one this UI was opened from is bold',
        tone: 'muted',
      },
    ],
    [{ t: ' ' }],
    ...HELP_LINES.map(([key, what]): Line => [
      { t: pad(key, 10), tone: 'accent', bold: true },
      { t: what },
    ]),
    [{ t: ' ' }],
    [
      {
        t: 'An agent with a question asks the one that started it. What nobody above can answer',
        tone: 'muted',
      },
    ],
    [{ t: 'reaches the session its work came from.', tone: 'muted' }],
    [{ t: ' ' }],
    [{ t: 'esc or ? closes this help', tone: 'dim' }],
  ];
  return fill(
    lines.map((l) => fitLine(l, width)),
    height,
    blank(width),
  );
}

interface LiveArgs {
  data: TreeData;
  node: TreeNode | undefined;
  /** The selected tree row: a group or a root has no node. */
  row: Row | undefined;
  sel: string;
  watch: Watch;
  screen: UiSource['screen'];
  screenView: ReturnType<UiSource['screen']['get']>['view'];
  confirm: string | undefined;
  stop: { node: TreeNode; under: number } | undefined;
  note: string | undefined;
  /** What a `cmd` step's output file holds, once read. */
  output: string | undefined;
  /** True until the selected `cmd` step's files were looked at. */
  reading: boolean;
  /** What a running `cmd` step has printed so far, once read. */
  printing: string | undefined;
  /** The ticking clock, which is ahead of the tree's between reads. */
  now: string;
  /** What the selected item's timeline read gave (P43): inputs, answers, questions. */
  detail: Timeline | undefined;
  width: number;
  height: number;
  depth: ColorDepth;
}

/** Whether selecting the row shows a terminal or log: a model step or an agent, not a run, `you` or `cmd` step. */
function hasTerminal(node: TreeNode): boolean {
  if (node.kind === 'flow-run') return false;
  return node.flow === null || (node.flow.command === null && node.flow.summary === null);
}

/** A text cut into lines of `width`; the next lines of an item start with `indent`. */
function wrap(text: string, width: number, indent = ''): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    // A word longer than a whole line (a path, an id) is broken where the line ends.
    const room = Math.max(1, width - [...indent].length);
    const words = para
      .split(/\s+/)
      .filter(Boolean)
      .flatMap((word) => {
        const chars = [...word];
        if (chars.length <= room) return [word];
        const parts: string[] = [];
        for (let i = 0; i < chars.length; i += room) parts.push(chars.slice(i, i + room).join(''));
        return parts;
      });
    for (const word of words) {
      const next = line === '' ? word : `${line} ${word}`;
      if (line !== '' && [...next].length > width) {
        out.push(line);
        line = indent + word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** A label and its value, the value wrapped under itself. */
function kvLines(label: string, value: string, width: number, tone?: Tone): Line[] {
  return wrap(value, Math.max(10, width - 13)).map((text, i): Line => [
    { t: i === 0 ? `${pad(label, 12)} ` : ' '.repeat(13), tone: 'muted' },
    tone === undefined ? { t: text } : { t: text, tone },
  ]);
}

/** What a waiting question says, how to answer it and when its session was told (P43, P46 point 3). */
function questionLines(data: TreeData, node: TreeNode, width: number): Line[] {
  const flow = node.flow!;
  if (flow.question === null) return [];
  const step =
    node.kind === 'flow-run'
      ? data.nodes.find((n) => n.flow?.run === flow.run && n.flow.question === flow.question)
      : node;
  const answers = step?.flow?.answers ?? null;
  const asked = data.questions.find((q) => q.id === flow.question)?.text;
  const lines: Line[] = [[{ t: ' ' }]];
  if (asked !== undefined) {
    for (const text of wrap(asked, width - 2)) lines.push([{ t: `? ${text}`, tone: 'wait' }]);
  }
  if (answers !== null && answers.length > 0) {
    lines.push([
      { t: `${pad('answers', 12)} `, tone: 'muted' },
      { t: answers.join(' · '), tone: 'wait' },
    ]);
  }
  lines.push([{ t: answerIn(data, flow.question), tone: 'wait', bold: true }]);
  if (flow.told != null) {
    lines.push([{ t: `told it at ${clockText(flow.told, data.now)}`, tone: 'muted' }]);
  }
  lines.push([{ t: `${COMMAND} answer ${shortId(flow.question)} "<answer>"`, tone: 'accent' }]);
  return lines;
}

/** A flow run (P43): its whole input, where it is or how it ended, its outputs by name, its branch. */
function runRows(
  data: TreeData,
  node: TreeNode,
  look: { word: string; tone: Tone; text: string },
  detail: Timeline | undefined,
  width: number,
): Line[] {
  const flow = node.flow!;
  const input = detail?.input ?? flow.input ?? node.title;
  const lines: Line[] = [[{ t: 'input', tone: 'muted' }]];
  for (const text of wrap(input === '' ? '(none)' : input, width)) lines.push([{ t: text }]);
  lines.push([{ t: ' ' }]);
  if (node.ended === null) {
    const now = flow.waitingFor ?? [look.word, look.text].join(' ').trim();
    lines.push(...kvLines('now', now, width, look.tone));
  } else {
    const how = [node.result ?? node.state, spanClock(node.started, node.ended, data.now)].join(
      ' · ',
    );
    lines.push(...kvLines('result', how, width, look.tone));
  }
  if (flow.waitingFor?.startsWith('held') === true && (detail?.hold ?? '') !== '') {
    lines.push(...kvLines('held because', detail!.hold!, width));
  }
  for (const kv of flow.summary ?? []) {
    if (kv.label === 'waits for' || kv.label === 'ended') continue;
    lines.push(...kvLines(kv.label, kv.value, width));
  }
  lines.push(...questionLines(data, node, width));
  return lines;
}

/** A `you` step (P43): its question, the answers, how to answer, then who answered what and when. */
function youRows(
  data: TreeData,
  node: TreeNode,
  detail: Timeline | undefined,
  width: number,
): Line[] {
  const flow = node.flow!;
  const lines: Line[] = questionLines(data, node, width).slice(1);
  const entry = detail?.entries.find((e) => e.task === node.id);
  if (flow.question === null) {
    const brief = entry?.brief ?? null;
    if (brief !== null) {
      for (const text of wrap(brief, width - 2)) lines.push([{ t: `? ${text}`, tone: 'muted' }]);
    }
    if (flow.answers != null && flow.answers.length > 0) {
      lines.push([
        { t: `${pad('answers', 12)} `, tone: 'muted' },
        { t: flow.answers.join(' · '), tone: 'muted' },
      ]);
    }
  }
  if (flow.answer !== null) {
    const at = entry?.answeredAt ?? node.ended;
    lines.push([{ t: ' ' }]);
    lines.push([
      {
        t: `answered ${flow.answer}${entry?.answeredBy ? ` by ${entry.answeredBy}` : ''}${at ? ` at ${clockText(at, data.now)}` : ''}`,
        tone: 'ok',
      },
    ]);
  }
  return lines;
}

/** The command in up to `most` lines, the first after `$ `, with `…` when there is more. */
function promptLines(command: string, width: number, most: number): Line[] {
  const room = Math.max(1, width - 2);
  const all = wrap(command, room);
  const kept = all.slice(0, most);
  if (all.length > most) {
    kept[most - 1] = `${[...kept[most - 1]!].slice(0, room - 1).join('')}…`;
  }
  return kept.map((text, i): Line => [{ t: `${i === 0 ? '$ ' : '  '}${text}`, tone: 'accent' }]);
}

/**
 * A `cmd` step (P43): the command, which stays in view, over what it printed: while it runs what
 * has come so far, followed at its end; then the whole output, from its top.
 */
function commandRows(
  a: LiveArgs,
  node: TreeNode,
  whole: string | null | undefined,
  bodyH: number,
): { head: Line[]; lines: Line[]; anchor: 'top' | 'bottom' } {
  const flow = node.flow!;
  const running = node.state === 'working';
  const final = running ? undefined : (a.output ?? whole ?? flow.output ?? undefined);
  // Between the end of the step and the read of its whole output, what it had printed stays.
  const soFar =
    running || (final === undefined && node.state !== 'queued' && Boolean(a.printing?.trim()));
  const text = soFar ? a.printing : final;
  const none = text === undefined || text.trim() === '';
  let why = 'No output was kept.';
  if (running) {
    const at = a.now > a.data.now ? a.now : a.data.now;
    const long = durationText(node.started, null, at);
    why = `Nothing printed yet${long === '' ? '' : `; it has been running for ${long}`}.`;
  } else if (node.state === 'queued') why = 'Not started yet.';
  else if (final === undefined && a.reading) why = 'Reading its output…';
  const printed: Line[] = none
    ? wrap(why, a.width).map((t): Line => [{ t, tone: 'dim' }])
    : text
        .replace(/\t/g, '  ')
        .trimEnd()
        .split(/\r?\n/)
        .map((t): Line => [{ t, tone: 'text' }]);
  const command = promptLines(flow.command ?? '', a.width, Math.max(1, Math.min(3, bodyH - 2)));
  const label: Line = [{ t: 'command', tone: 'muted' }];
  const heading: Line = [{ t: 'printed', tone: 'muted' }];
  // A small pane gives up the gap, then the label, to keep a line of the output.
  let head: Line[] = [label, ...command, [{ t: ' ' }], heading];
  if (head.length >= bodyH) head = [label, ...command, heading];
  if (head.length >= bodyH) head = [...command, heading];
  return {
    head: head.map((line) => fitLine(line, a.width)),
    lines: printed,
    anchor: soFar && !none ? 'bottom' : 'top',
  };
}

/** The questions an agent asked or got, open or answered, with their times (P43). */
function askLines(
  data: TreeData,
  node: TreeNode,
  detail: Timeline | undefined,
  width: number,
): Line[] {
  const lines: Line[] = [];
  for (const ask of detail?.asks ?? []) {
    const open = ask.answer === null;
    const what = ask.dir === 'asked' ? 'asked' : 'was asked';
    const told =
      node.flow?.told != null && open
        ? ` · told its session at ${clockText(node.flow.told, data.now)}`
        : '';
    lines.push([
      {
        t: `${what} at ${clockText(ask.asked, data.now)}${open ? ' · open' : ''}${told}`,
        tone: open ? 'wait' : 'muted',
      },
    ]);
    for (const text of wrap(ask.question, width - 2)) {
      lines.push([{ t: `? ${text}`, tone: open ? 'wait' : 'text' }]);
    }
    if (!open) {
      const when = ask.answered === null ? '' : ` at ${clockText(ask.answered, data.now)}`;
      lines.push([{ t: `answered${ask.by ? ` by ${ask.by}` : ''}${when}`, tone: 'ok' }]);
      for (const text of wrap(ask.answer ?? '', width - 2)) {
        lines.push([{ t: `  ${text}`, tone: 'text' }]);
      }
    }
    lines.push([{ t: ' ' }]);
  }
  return lines;
}

/** What an agent with no log or terminal to show has: its brief, why it waits, what it said (P43). */
function agentRows(data: TreeData, node: TreeNode, width: number): Line[] {
  const lines: Line[] = [];
  const after = data.nodes.find((n) => n.id === node.after);
  if (node.state === 'queued') {
    const starts = after ? ` It starts when ${rowName(after)} is done.` : '';
    lines.push([{ t: `Not started yet.${starts}`, tone: 'dim' }]);
    if (node.why !== null) lines.push(...kvLines('why', node.why, width, 'wait'));
  }
  if (node.title !== '') lines.push(...kvLines('brief', node.title, width));
  if (node.result !== null) lines.push(...kvLines('it said', node.result, width));
  if (node.state !== 'queued' && node.result === null) {
    lines.push([{ t: 'Nothing of its log is kept.', tone: 'dim' }]);
  }
  return lines;
}

/** A group of rows: what is in it and what waits (P43). */
function groupRows(data: TreeData, row: Row, width: number): { head: Line[]; lines: Line[] } {
  const ids = row.group?.items ?? row.flowGroup?.items ?? [];
  const items = ids
    .map((id) => data.nodes.find((n) => n.id === id))
    .filter((n): n is TreeNode => n !== undefined);
  const label = row.group
    ? `${GROUP_LABEL[row.group.state]} (${row.group.count})`
    : `flow ${row.flowGroup?.name ?? ''} ×${row.flowGroup?.count ?? 0}`;
  const all = rowsOf(data, new Set());
  const lines: Line[] = [[{ t: ' ' }]];
  for (const n of items) {
    const at = all.find((r) => r.id === n.id);
    const look = at ? lookOf(data, at) : undefined;
    const what = n.kind === 'flow-run' ? (n.flow?.name ?? 'flow') : rowName(n);
    lines.push(
      fitLine(
        [
          { t: pad(look?.word ?? '', 8), tone: look?.tone ?? 'muted', bold: look?.tone === 'wait' },
          { t: `${what}  ${n.title}` },
        ],
        width,
      ),
    );
  }
  const under = (n: TreeNode): string[] => [n.id, ...below(data, n.id).map((m) => m.id)];
  const waits = data.questions.filter((q) => items.some((n) => under(n).includes(q.from)));
  if (waits.length > 0) {
    lines.push([{ t: ' ' }]);
    for (const q of waits) {
      lines.push([
        { t: `? ${askerOf(data, q.from)}: ${q.text.split(/\r?\n/)[0] ?? ''}`, tone: 'wait' },
      ]);
    }
  }
  return {
    head: [
      fitLine([{ t: label, bold: true }], width),
      fitLine([{ t: `${items.length} here`, tone: 'muted' }], width),
    ],
    lines,
  };
}

/** The right side: the selected item's head, itself, and the foot with Stop (P43). */
function liveOf(a: LiveArgs): LiveBody {
  const { data, node, width, height } = a;
  const bodyH = Math.max(1, height - 3);
  const watchOnly = fitLine([{ t: 'watch only', tone: 'muted' }], width);
  const scrolled = (head: Line[], lines: Line[], foot: Line): LiveBody => ({
    head,
    rows: [],
    scroll: { lines, anchor: 'top' },
    foot,
  });
  const other = node ? undefined : data.roots.find((r) => r.id === a.sel);
  if (other) {
    // A root (P40 point 1, P46): a short summary of what is under it.
    const lines: Line[] = [
      [{ t: ' ' }],
      ...rootSummary(data, other).map((kv): Line => [
        { t: `${pad(kv.label, 10)} `, tone: 'muted' },
        { t: kv.value },
      ]),
      ...data.questions
        .filter((q) => data.nodes.some((n) => n.id === q.from && n.root === other.id))
        .map((q): Line => [
          { t: `  ? ${askerOf(data, q.from)}: ${q.text.split(/\r?\n/)[0] ?? ''}`, tone: 'wait' },
        ]),
    ];
    return scrolled(
      [
        fitLine(
          [
            { t: other.label, bold: true },
            ...(other.current ? [{ t: '  (this session)', tone: 'muted' as const }] : []),
          ],
          width,
        ),
        fitLine([{ t: other.folder ?? other.process ?? '', tone: 'muted' }], width),
      ],
      lines,
      watchOnly,
    );
  }
  if (a.row?.pager) {
    // P45: what the pager row stands for.
    const p = a.row.pager;
    const waits =
      p.waits > 0
        ? `${p.waits} of them have something waiting for you`
        : 'none has anything waiting for you';
    return scrolled(
      [
        fitLine([{ t: `${p.left} older sessions`, bold: true }], width),
        fitLine([{ t: 'not shown yet', tone: 'muted' }], width),
      ],
      [
        [{ t: ' ' }],
        [{ t: `${p.left} older roots are behind this row; ${waits}.` }],
        [{ t: `enter, → or a click shows ${p.more} more.`, tone: 'muted' }],
      ],
      watchOnly,
    );
  }
  if (!node && a.row && (a.row.group || a.row.flowGroup)) {
    const g = groupRows(data, a.row, width);
    return scrolled(g.head, g.lines, watchOnly);
  }
  if (!node) {
    // Nothing is selected: no session has started work in this project yet.
    return scrolled(
      [fitLine([{ t: 'no session yet', bold: true }], width)],
      [[{ t: ' ' }], [{ t: 'No session has started work in this project yet.' }]],
      watchOnly,
    );
  }
  const row = a.row;
  const look = row ? lookOf(data, row) : { word: '', tone: 'muted' as const, text: '' };
  const head: Line[] = [
    fitLine(
      [
        { t: look.word === '' ? '' : `${look.word}  `, tone: look.tone },
        { t: rowName(node), bold: true },
        { t: `  ${rowTitle(node)}`, tone: 'text' },
      ],
      width,
    ),
    fitLine(
      [
        {
          t: [
            node.model,
            `${spanClock(node.started, node.ended, data.now)} by ${startedBy(data, node)}`.trim(),
            node.path,
            node.guessed ? 'session guessed from the time it started' : '',
          ]
            .filter((one) => one !== '')
            .join(' · '),
          tone: 'muted',
        },
        {
          // An agent that ended reads `done`, not `done → done`.
          t: ` · ${[look.word, look.text === `→ ${look.word}` ? '' : look.text].filter((one) => one !== '').join(' ')}`,
          tone: look.tone,
        },
        { t: ` · ${tokensText(node.tokens)} tokens`, tone: 'muted' },
      ],
      width,
    ),
  ];
  let rows: (Line | string)[] = [];
  let lines: Line[] | undefined;
  let anchor: 'top' | 'bottom' = 'top';
  let ended = '';
  // Only a log or a terminal says in the foot that it is the whole terminal (P43).
  let isLog = false;
  const detail = a.detail?.id === node.id ? a.detail : undefined;
  if (node.kind === 'flow-run') {
    lines = runRows(data, node, look, detail, width);
  } else if (node.flow?.command != null) {
    const command = commandRows(a, node, detail?.stepOutput, bodyH);
    head.push(...command.head);
    lines = command.lines;
    anchor = command.anchor;
  } else if (node.flow?.summary != null) {
    lines = youRows(data, node, detail, width);
  } else {
    // A model step or an agent: its chat, with its questions above it.
    const asks = askLines(data, node, detail, width);
    let chat: Line[] | undefined;
    if (a.watch.kind === 'terminal' && a.screenView.kind === 'screen') {
      rows = a.screen.screen(width, bodyH).lines;
      isLog = true;
    } else if (a.watch.kind === 'terminal' && a.screenView.kind === 'ended') {
      rows = a.screen.screen(width, bodyH).lines;
      ended = a.screenView.text;
      isLog = true;
    } else if (a.watch.kind === 'terminal' && a.screenView.kind === 'attaching') {
      rows = [[{ t: 'Opening its terminal…', tone: 'dim' }]];
    } else if (a.watch.kind === 'terminal' && a.screenView.kind === 'error') {
      rows = [[{ t: `Its terminal can't be watched: ${a.screenView.text}`, tone: 'bad' }]];
    } else if (a.watch.kind === 'log' && a.watch.lines.length > 0) {
      chat = logLines(a.watch.lines, width);
      ended = a.watch.note;
      isLog = true;
      anchor = 'bottom';
    } else if (a.watch.kind === 'none' && a.watch.why === READING) {
      rows = [[{ t: 'Reading…', tone: 'dim' }]];
    } else {
      chat = agentRows(data, node, width);
    }
    if (chat !== undefined) lines = [...asks, ...chat];
    else if (asks.length > 0 && !isLog) {
      lines = [...asks, ...rows.map((r): Line => (typeof r === 'string' ? [{ t: r }] : r))];
    }
  }
  let foot: Line;
  if (a.confirm === node.id && a.stop) {
    const by = startedBy(data, node);
    foot = fitLine(
      [
        { t: 'Stop ', tone: 'text' },
        { t: node.agent, bold: true },
        ...(a.stop.under > 0 ? [{ t: ` and ${a.stop.under} under it` }] : []),
        { t: `? ${by} is told.  ` },
        { t: 'y', tone: 'accent', bold: true },
        { t: ' Stop  ' },
        { t: 'n', tone: 'accent', bold: true },
        { t: ' Keep running' },
      ],
      width,
    );
  } else {
    const live = isLive(node);
    const text =
      a.note ??
      (live
        ? isLog && ended !== ''
          ? ended
          : 'watch only · talk to agents through your sessions'
        : isLog
          ? `${spanClock(node.started, node.ended, data.now)} · ${ended || 'this is its whole terminal'}`
          : '');
    const button: Line =
      live && a.stop !== undefined ? [{ t: 's', tone: 'accent', bold: true }, { t: ' Stop' }] : [];
    const room = Math.max(0, width - lineWidth(button) - 1);
    foot = fitLine([...fitLine([{ t: text, tone: 'muted' }], room), { t: ' ' }, ...button], width);
  }
  if (lines !== undefined) return { head, rows: [], scroll: { lines, anchor }, foot };
  return { head, rows: fill(rows, bodyH, blank(width)), foot };
}

export interface UiShell {
  instance: Instance;
}

/** Draws the UI on the alternate screen until `q`. */
export function startUi(
  props: UiProps,
  streams: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream },
): UiShell {
  const instance = render(<Ui {...props} />, {
    stdout: streams.stdout,
    stdin: streams.stdin,
    exitOnCtrlC: false,
    patchConsole: true,
    alternateScreen: true,
  });
  return { instance };
}
